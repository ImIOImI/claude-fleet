# Workspace GitHub tokens from the desktop sign-in

Container workspaces get GitHub credentials for `git` and `gh` from the desktop's GitHub sign-in: short-lived (≤ 8 h) GitHub App user tokens, handed out per git/gh call by a credential server in main, never written to a workspace's env or disk. Opt-in per workspace. Replaces "publish a long-lived PAT to the workspace through the Vault" as the default way a workspace pushes and opens PRs.

## Background

- The desktop signs in with the GitHub device flow (`src/main/identity/`, §6 *Identity*). With a client id that belongs to a GitHub App with expiring user tokens, the token lasts 8 h and main refreshes it 10 min before expiry with a refresh token (~6 months). A classic OAuth app's token never expires and has only `read:org read:packages`.
- Remote hosts already give sessions short-lived credentials: the host holds a GitHub App key, mints installation tokens scoped to repositories, and serves them over `POST /token`; sessions reach it through `fleet-host-cred` (a git credential helper plus a `gh` shim that puts the token in gh's env only and never prints it). §7 *GitHub App credentials*.
- Desktop container workspaces get GitHub access only from Vault lines (`GH_TOKEN`/`GITHUB_TOKEN`, usually a PAT) baked into the container env at create.

## Decisions

- **D207 — The actor is the signed-in person.** Workspace tokens are the desktop sign-in's user-to-server token, not App installation tokens: no App private key on the desktop, and GitHub shows the person as the actor. GitHub can't narrow a user token to repositories; its reach is the person's access ∩ the repositories the App is installed on.
- **D208 — Only an expiring device-flow token is handed out.** `IdentityService.workspaceToken()` returns the device-flow token only when it has an `expiresAt` (a GitHub App client id), refreshing it first when due. A vault PAT is never handed out, even while it wins for Account sign-in; a non-expiring OAuth-app token is refused (`not-github-app`). The device token keeps refreshing while a PAT is active, so workspace tokens keep working.
- **D209 — Any repository, no allowlist (v1).** Requests name a repository (or none) for logging only; the token is the same either way.
- **D210 — Opt-in per workspace, checked per request.** `WorkspaceSpec.githubSignIn?: true`, container workspaces only. The credential server reads the manifest on every request, so turning it on or off applies to the next git/gh call with no recreate. A workspace that isn't opted in gets `204` and its git/gh calls run unauthenticated without a stderr line.
- **D211 — An explicit env token overrides.** When the workspace's resolved env (Vault lines, endpoint vars) contains a non-empty `GH_TOKEN` or `GITHUB_TOKEN`, container create sets no `FLEET_HOST_CRED_*` env, so nothing is ever requested; on every host an explicit `GH_TOKEN` (else `GITHUB_TOKEN`) wins for both the `gh` shim and `git-credential`, so git uses a workspace's own token from container start, surviving recreates without `gh auth setup-git`.
- **D212 — Transport reuses the MCP leaf dir.** Linux/macOS: a per-workspace Unix socket `<userData>/mcp/<id>/cred.sock`, visible in that container only at `/fleet/mcp/cred.sock` through the existing `/fleet/mcp` leaf bind; which listener accepted is the caller's identity. Windows: one listener on `127.0.0.1:7072` (`CRED_TCP_PORT`, override `CLAUDE_FLEET_CRED_TCP_PORT`), reached as `host.docker.internal:7072`; the caller sends its MCP token (`/fleet/mcp/token`) as `Authorization: Bearer`, mapped to a workspace id by the MCP server's token table. No new mount.
- **D213 — Local workspaces are a non-goal.** A local workspace runs on the host, where `gh auth` already works, and its MCP token is readable by any host process, so it can't identify a caller. `githubSignIn` is dropped for non-container kinds and the server refuses them.
- **D214 — Revocation is bounded by expiry.** Turning the opt-in off or signing out stops new tokens at once. A token already handed out stays valid at GitHub until it expires (≤ 8 h): revoking a user token needs the App's client secret, which the desktop doesn't ship. Tokens live only inside a single git or gh process.

## Components

### `IdentityService.workspaceToken()` (main, `identity/identityService.ts`)

`workspaceToken(): Promise<WorkspaceTokenResult>`, where `WorkspaceTokenResult = { ok: true; token; expiresAt } | { ok: false; reason: 'signed-out' | 'not-github-app' | 'unavailable' }`.

- Loads the **device** token (`device()`), ignoring any vault PAT. None ⇒ `signed-out`. No `grant.expiresAt` ⇒ `not-github-app`.
- Due for refresh (within `REFRESH_LEAD_MS`) ⇒ `refresh(s)` (shared with every other caller). A refresh that clears the token ⇒ `signed-out`. A refresh that returns the same, now-expired token (a transient failure past expiry) ⇒ `unavailable`.
- Otherwise `{ ok: true, token, expiresAt }`.

`workspaceTokenState(): Promise<'available' | 'signed-out' | 'not-github-app'>` summarizes it for the renderer (device token only, no refresh, no token) over a new IPC channel `identity:workspaceTokenState`. It is a separate channel, not an `AccountStatus` field, so existing status consumers are untouched.

### Credential server (main, `src/main/ghcred/`)

- `credBroker.ts` — pure decision, no Electron, no sockets: `handle(workspaceId, body) → { status, body }`. Steps: body is a JSON object ≤ 8 KiB whose optional `owner`/`repositories` are strings (else 400); manifest missing or not `kind: 'container'` ⇒ 403 `not a container workspace`; `githubSignIn !== true` ⇒ 204; rate limit ⇒ 429; `workspaceToken()` ⇒ 200 `{ token, expiresAt }` (`expiresAt` ISO 8601), or 403 `GitHub sign-in: <reason text>`, or 503 for `unavailable`. Per workspace at most 4 requests in flight and 30 per rolling minute.
- `credServer.ts` — the transports. `ensureWorkspaceCredSocket(id)` (Unix; listener at `<userData>/mcp/<id>/cred.sock`, 0600, stale file unlinked first) and `removeWorkspaceCredSocket(id)`; on win32 `startCredTcp()` binds `127.0.0.1:CRED_TCP_PORT` once. HTTP/1.1: `POST /token` only (else 404), `requestTimeout` 20 s. On TCP a missing or unknown bearer is answered 401 and closed before the body is read; the id comes from `mcpServer.workspaceIdForToken`. The log line records workspace id, repository, status and `expiresAt`, never a token.
- Wiring: `index.ts` calls `ensureWorkspaceCredSocket` next to `ensureWorkspaceSocket` for container manifests at boot, `ipc.ts` at `workspace:create`, and `removeWorkspaceCredSocket` at removal; `stopCredServer()` at quit.

### Container side

- **Runner base image** (`docker/Dockerfile`) ships the client: a `cred-build` stage runs `vite build --config vite.cred.config.ts` (entry `src/host/credClientMain.ts`, the client half of `credMain.ts`, one file, no `serve`), copied to `/usr/local/lib/fleet-host/fleet-host-cred.mjs` with the `/usr/local/bin/fleet-host-cred` wrapper, `docker/host/gitconfig` at `/etc/gitconfig`, and `docker/host/gh` at `/usr/local/lib/fleet-host/bin/gh` first on `PATH`. The host image keeps installing its own (full) bundle over the same paths. Images without the real `gh` get the shim's existing "gh is not installed in this image" (exit 127).
- **Container env at create** (`docker.ts`), container workspaces only and only when D211 doesn't apply: `FLEET_HOST_CRED_UNSCOPED=1` plus, on Linux/macOS, `FLEET_HOST_CRED_SOCKET=/fleet/mcp/cred.sock`; on win32 `FLEET_HOST_CRED_ADDR=host.docker.internal:7072` and `FLEET_HOST_CRED_TOKEN_FILE=/fleet/mcp/token`. Set regardless of the opt-in (D210 makes it live). An existing container picks it up on its next recreate; `envStale` doesn't cover it, so the workspace form says so when the box is first ticked.
- **`credCli.ts` changes** (shared with the remote host):
  - `FLEET_HOST_CRED_TOKEN_FILE`: its trimmed contents go as `Authorization: Bearer`; an unreadable file means no request (one stderr line for gh, silent for git).
  - `FLEET_HOST_CRED_UNSCOPED=1`: `gh` with no resolvable repository still asks, with `{}`. `git-credential` always has a repository.
  - `204` resolves to "no token" silently.
  - The `gh` shim lets a non-empty `GITHUB_TOKEN` win like `GH_TOKEN`.
  - A refusal's stderr line names the fix where there is one: `fleet-host-cred: GitHub sign-in: <reason>` (from the server's `error`).

### Renderer

- Workspace form (container only): checkbox **Use my GitHub sign-in for git and gh**, saved as `githubSignIn`. Hint under it: "Signed in as @login — short-lived tokens" when `workspaceTokenState()` is `available`; "Your sign-in can't mint workspace tokens (it isn't a GitHub App sign-in)" for `not-github-app`, and "Sign in with GitHub in Settings → Account" for `signed-out`, each with a link to Settings → Account; "Overridden: this workspace sets GH_TOKEN/GITHUB_TOKEN" when its Vault lines include either. A container created before this change shows "Recreate once to enable".
- Settings → Account: a **Workspace tokens** line — "Available to opted-in container workspaces (8-hour tokens)" or the reason.

## Error handling

| Situation | Server | git / gh in the workspace |
|---|---|---|
| Not opted in | 204 | unauthenticated, silent |
| Signed out | 403 `GitHub sign-in: not signed in` | unauthenticated, one stderr line |
| OAuth-app or PAT-only sign-in | 403 `GitHub sign-in: not a GitHub App sign-in` | same |
| Refresh failing past expiry | 503 `GitHub sign-in: token refresh failing` | same |
| Rate limited | 429 | same |
| App not running / socket gone | — (ENOENT/ECONNREFUSED) | unauthenticated, silent |
| Repo outside the App's installations | 200 | GitHub answers 403/404 |

## Security

- Caller identity comes from the transport, never the body (D212). A body naming another workspace is ignored.
- Tokens never cross IPC, never enter `process.env`, logs, errors or the container env; the client writes one only to git's protocol (refused on a TTY) or into gh's child env.
- The TCP listener binds loopback only; Docker Desktop NATs `host.docker.internal` through it, so the LAN can't reach it.
- A workspace with access to its own socket can get a token while opted in; that is the feature. D214 bounds the exposure after opt-out.

## Testing

- `identityService.test.ts`: `workspaceToken` — signed out; PAT active with and without a device token; non-expiring token; due-refresh success, definitive failure (cleared), transient failure before and after expiry.
- `ghcred/credBroker.test.ts`: the decision table (opt-in × kind × each `workspaceToken` result), live opt-in flip between two requests, malformed bodies, rate limit, and a sentinel token never appearing outside a 200 body (logs included).
- `ghcred/credServer.test.ts`: Unix listener per id answers as that id; TCP with unknown/missing bearer gets 401 before the body; 404 for other paths.
- `credCli.test.ts`: token-file header, unscoped ask, 204 silence, `GITHUB_TOKEN` precedence, refusal line; host behavior unchanged.
- `docker.test.ts`: cred env present per platform, absent with `GH_TOKEN`/`GITHUB_TOKEN` in the resolved env and for local kinds.
- `workspaces.test.ts`: `githubSignIn` survives a round trip for containers and is dropped otherwise.
- Image smoke (`test-runner-images.yml`): the base image has `fleet-host-cred`, `/etc/gitconfig`'s helper and the shim first on `PATH`; `git ls-remote` of a public repo works with no socket.
- Manual (SPEC checklist): GitHub App client id → opt in → recreate → `git push` and `gh pr create` as you; untick → next push unauthenticated; sign out → same; Vault `GH_TOKEN` line wins; repeat on Windows.

## Deferred

- Listing the App installations the token can see (`GET /user/installations`) and an "install on another org" link in Settings → Account.
- A per-workspace repository allowlist (D209).
- Local workspaces (D213).
