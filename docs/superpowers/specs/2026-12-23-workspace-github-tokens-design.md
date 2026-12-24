# Workspace GitHub tokens (short-lived, per-operation App tokens) — design

Status: owner (Troy) chose option B on 2026-12-23. The direction: "workspaces should use tokens that are minted for as short of a length of time as possible and they should be replaced as needed." Decisions D207–D218. Sibling of the AWS roles design (`2026-12-22-workspace-aws-roles-design.md`, D194–D206), whose transport this reuses.

## Goal

- Container workspaces get GitHub access through GitHub App installation tokens, scoped per workspace to specific repositories and permissions.
- Each token is minted for one `git` or `gh` operation and revoked when that operation ends.
- No long-lived GitHub credential (PAT, OAuth token) enters a container that uses this feature.

## Today

- Workspaces mostly get a long-lived PAT as `GITHUB_TOKEN` or `GH_TOKEN` through the Vault (`fleetKeys.ts`). Each `gh auth login` inside a workspace also mints a non-expiring OAuth token and counts toward GitHub's 10-tokens-per-app cap.
- The remote host already mints repo-scoped installation tokens: `src/host/appToken.ts` (JWT signing, `createTokenMinter`, scope validation, permission ceiling, read-only clamp, rate-limit window) plus the `fleet-host-cred` git credential helper and `gh` shim (SPEC §7 *Remote host*, *GitHub App credentials*).
- The AWS roles feature added a per-workspace credential method on the MCP listener (`fleet/awsCredentials`) and host-written helpers in `/fleet/mcp`. This design follows the same pattern.

## Decisions

- **D207 — GitHub App installation tokens, not user tokens.** Commits, pushes and PRs made with them show the App (bot) as the actor. Git commit authorship stays whatever `user.name` and `user.email` say.
- **D208 — One token per operation, revoked at the end.** GitHub fixes installation token lifetime at 1 h and has no shorter option, so the effective lifetime comes from revocation (`DELETE /installation/token`). There is no token cache: every git credential `get` and every `gh` run mints a fresh token.
  - git: the token is revoked when git reports the operation's outcome (`store` or `erase`).
  - `gh`: the shim revokes the token after the child process exits.
  - A token that is never reported back (process killed) still expires at 1 h. The host also revokes any token it issued that is still outstanding after 15 minutes, its own operation timeout.
- **D209 — Container workspaces only**, for the same reason as D195. Local and remote workspaces are refused. Remote workspaces keep `fleet-host-cred`.
- **D210 — The desktop holds the App private key.** Settings → Account → GitHub App collects the App ID and the private key: paste the PEM or pick the file. The key goes into a host-only vault scope `identity:github-app` and never crosses IPC. Installations are discovered with `GET /app/installations`, and a repository is minted through its owner's installation.
- **D211 — Per-workspace access: repositories plus a permission level.** The workspace form gets **GitHub access**: a list of `owner/repo` entries (1–100) and a level.
  - **Read**: `contents`, `metadata`, `pull_requests` and `issues` read.
  - **Write** (default): Read plus `contents` write.
  - **Write + PRs/issues**: Write plus `pull_requests` and `issues` write, plus `checks`, `actions` and `statuses` read.

  The level is a ceiling. Each token asks only for the one repository in play, at that level. The manifest stores `githubAccess: { repositories: string[], level }`.
- **D212 — `owner/*` is not allowed.** Every repository is listed explicitly, so a token can never cover repositories the user didn't name.
- **D213 — Reuse `appToken.ts`.** The desktop mints through `createTokenMinter` with caching off, plus a new `revoke(token)`. Changes to the shared module keep fleet-host's behaviour unchanged (its cache stays on). The read-only clamp (D168) applies to the desktop as well.
- **D214 — Transport.** A new unlisted method `fleet/githubToken` on the per-workspace MCP listener, with the caller workspace identified from the listener as in D199. A second method, `fleet/githubRevoke`, takes a token and revokes it only if this workspace issued it and it is still outstanding.
- **D215 — Container wiring, with no image change.**
  - The host writes `/fleet/mcp/gh-cred.cjs` (credential helper and gh shim logic) and the `gh` shim, which sits in a host-only dir bind-mounted read-only at `/fleet/mcp/bin` (the container can write `/fleet/mcp`, so a subdirectory there could be swapped for a symlink the host would write through).
  - Env vars set at create:
    - `PATH=/fleet/mcp/bin:$PATH`
    - git config through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`: `credential.https://github.com.helper` = empty (resets inherited helpers), then `!node /fleet/mcp/gh-cred.cjs git-credential`, and `credential.https://github.com.useHttpPath=true`.

    No file is written into the container's home.
  - Containers created earlier get the recreate prompt, as with `AWS_CONFIG_FILE`.
- **D216 — PATs are stripped.** When a workspace has GitHub access configured, `GITHUB_TOKEN` and `GH_TOKEN` are removed from its container env. The shim sets `GH_TOKEN` only for its own child process. The workspace form says so next to the GitHub access section.
- **D217 — Resolving the repository.**
  - git: the `path` in the credential request (`owner/repo(.git)`).
  - gh: the same rules as `fleet-host-cred` (`-R`/`--repo`, `GH_REPO`, URL argument, `gh api repos/o/r/…`, cwd remotes).
  - A repository not in the workspace's list is refused with a message naming the workspace setting.
  - A `gh` command with no resolvable repository (for example `gh auth status`) runs with no token.
- **D218 — Observability.** The rail shows a **GitHub** section below AWS: the repositories, the level, tokens issued in the last hour, and the last use. The host keeps counts per workspace and repository and never stores tokens.

## Failures

The helper and shim write one line to stderr, then exit 1 (git helper) or with gh's own status.

| Case | Message |
|---|---|
| App not configured | `claude-fleet: GitHub App isn't set up. Add it in Settings → Account → GitHub App.` |
| Repository not in the workspace's list | `claude-fleet: <owner/repo> isn't in this workspace's GitHub access. Add it under Edit workspace → GitHub access.` |
| App not installed on the owner | `claude-fleet: the GitHub App isn't installed on <owner>.` |
| GitHub refused (403/404/422) | `claude-fleet: GitHub refused a token for <owner/repo>: <status>.` |
| App not running | `claude-fleet: can't reach claude-fleet. Is the app running?` |

## Testing

- **Unit tests:**
  - minting with no cache
  - revoke ownership: one workspace can't revoke another's token
  - the 15-minute sweep
  - level → permissions mapping and the ceiling
  - repository allow-list enforcement
  - read-only clamp
  - env assembly: `GIT_CONFIG_*`, PATH, PAT stripping
  - helper and shim against a fake listener on both transports, including git's `get`/`store`/`erase` and gh exit-code passthrough
  - no token in logs, IPC or errors
- **Contract tests:** `tools/list` is unchanged, and both methods are unlisted and refused for non-container callers.
- **e2e** (mock mode): the GitHub access section in the form, the Settings → Account → GitHub App section, and the rail section.
- **Host** (owner):
  - install the App on the owners in use
  - `git clone` and `git push` of an allowed repo
  - a refused repo
  - `gh pr create`
  - the token shows as revoked after the operation (`GET /installation/repositories` with it returns 401)

## Out of scope

- Local and remote workspaces (D209).
- Wildcard repositories (D212).
- Sub-hour token TTL from GitHub, which doesn't exist; revocation stands in for it (D208).
- Signing commits as the App.
