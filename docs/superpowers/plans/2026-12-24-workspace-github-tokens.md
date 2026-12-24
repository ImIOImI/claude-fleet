# Workspace GitHub Tokens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Opted-in container workspaces get short-lived GitHub App user tokens from the desktop sign-in for git and gh, via a credential server in main.

**Architecture:** `IdentityService.workspaceToken()` yields the expiring device-flow token. A pure `credBroker` decides per request (opt-in read live from the manifest); `credServer` serves it on a per-workspace Unix socket in the existing `/fleet/mcp` leaf dir (Windows: loopback TCP + MCP token bearer). The runner image ships the remote host's `fleet-host-cred` client, extended for bearer, unscoped asks and `204`.

**Tech Stack:** TypeScript, Node `http`/`net`, vitest, Electron main, React renderer, Docker multi-stage build, Vite SSR bundle.

Spec: `docs/superpowers/specs/2026-12-24-workspace-github-tokens-design.md` (D207–D214).

## Global Constraints

- Tokens never cross IPC, never enter `process.env`, logs, error messages or a container's `Env`.
- `githubSignIn` applies to `kind: 'container'` only; dropped on read for other kinds.
- Server statuses: 200 `{ token, expiresAt }`, 204 not opted in, 400 malformed, 401 TCP bad bearer, 403 `{ error }`, 404 other path, 429 rate limit, 503 refresh failing.
- Rate limit per workspace: 4 in flight, 30 per rolling 60 s.
- Windows TCP port `7072` (`CLAUDE_FLEET_CRED_TCP_PORT` override), bound to `127.0.0.1`.
- In-container paths: `/fleet/mcp/cred.sock`, `/fleet/mcp/token`.
- Env `GH_TOKEN`/`GITHUB_TOKEN` non-empty in the resolved env ⇒ no `FLEET_HOST_CRED_*` env.
- Remote-host behavior of `fleet-host-cred` is unchanged except the `GITHUB_TOKEN` precedence in the gh shim.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

---

### Task 1: `IdentityService.workspaceToken()` and `AccountStatus.workspaceTokens`

**Files:**
- Modify: `src/main/identity/identityService.ts` (add method near `bearerToken`, status field in `toStatus`)
- Modify: `src/preload/identityTypes.ts` (`AccountStatus.workspaceTokens`, `WorkspaceTokenState`)
- Test: `src/main/identity/identityService.workspaceToken.test.ts`

**Interfaces:**
- Produces: `type WorkspaceTokenResult = { ok: true; token: string; expiresAt: number } | { ok: false; reason: 'signed-out' | 'not-github-app' | 'unavailable' }`; `IdentityService.workspaceToken(): Promise<WorkspaceTokenResult>`; `AccountStatus.workspaceTokens: 'available' | 'signed-out' | 'not-github-app'`.

- [ ] Step 1: tests — signed out ⇒ `signed-out`; device token without `expiresAt` ⇒ `not-github-app`; PAT active + expiring device token ⇒ the device token (not the PAT); PAT only ⇒ `signed-out`; due token refreshes and returns the new token; definitive refresh failure past expiry ⇒ `signed-out`; transient failure past expiry ⇒ `unavailable`; transient before expiry ⇒ old token.
- [ ] Step 2: run `npx vitest run src/main/identity/identityService.workspaceToken.test.ts` — FAIL (no method).
- [ ] Step 3: implement:

```ts
async workspaceToken(): Promise<WorkspaceTokenResult> {
  let s = await this.device();
  if (!s) return { ok: false, reason: 'signed-out' };
  if (s.grant.expiresAt === undefined) return { ok: false, reason: 'not-github-app' };
  if (this.dueForRefresh(s)) {
    await this.refresh(s);
    s = await this.device();
    if (!s || s.grant.expiresAt === undefined) return { ok: false, reason: 'signed-out' };
  }
  if (this.now() >= s.grant.expiresAt) return { ok: false, reason: 'unavailable' };
  return { ok: true, token: s.token, expiresAt: s.grant.expiresAt };
}
```

  and in `toStatus`, `workspaceTokens` from the device token (loaded alongside): none ⇒ `signed-out`, no expiry ⇒ `not-github-app`, else `available`.
- [ ] Step 4: run the new test file and `npx vitest run src/main/identity src/main/identityIpc.test.ts` — PASS.
- [ ] Step 5: commit `feat(identity): workspaceToken — the expiring device-flow token only (D208)`.

### Task 2: `fleet-host-cred` client changes

**Files:**
- Modify: `src/host/credCli.ts` (`requestToken` bearer + 204, `runCredCli`)
- Test: `src/host/credCli.test.ts`

**Interfaces:**
- Produces: `requestToken(endpoint, body, bearer?: string): Promise<string | null>` (null on 204); env `FLEET_HOST_CRED_TOKEN_FILE`, `FLEET_HOST_CRED_UNSCOPED`.
- Consumes: `CredIo` gains `readFile(path: string): string` (throws on failure) — credMain passes `readFileSync(p, 'utf8')`.

- [ ] Step 1: tests against a local `http.createServer` on a temp Unix socket recording requests: TOKEN_FILE ⇒ `authorization: Bearer <contents>`; UNSCOPED + no repo ⇒ gh request body `{}`; 204 ⇒ git prints nothing, gh runs without `GH_TOKEN`, no stderr; `GITHUB_TOKEN=x` ⇒ gh makes no request; 403 `{error:'GitHub sign-in: not signed in'}` ⇒ stderr `fleet-host-cred: 403: GitHub sign-in: not signed in`; unreadable token file ⇒ no request.
- [ ] Step 2: run `npx vitest run src/host/credCli.test.ts` — new tests FAIL.
- [ ] Step 3: implement (see spec *credCli.ts changes*).
- [ ] Step 4: run `npx vitest run src/host` — PASS (host tests unchanged).
- [ ] Step 5: commit `feat(cred): bearer token file, unscoped asks, quiet 204, GITHUB_TOKEN wins in gh`.

### Task 3: `credBroker` decision

**Files:**
- Create: `src/main/ghcred/credBroker.ts`
- Test: `src/main/ghcred/credBroker.test.ts`

**Interfaces:**
- Consumes: `WorkspaceTokenResult` (Task 1).
- Produces:

```ts
export interface CredBrokerDeps {
  manifest(id: string): Promise<{ kind: string; githubSignIn?: boolean } | null>;
  workspaceToken(): Promise<WorkspaceTokenResult>;
  log(line: { workspaceId: string; repo: string | null; status: number; expiresAt?: string }): void;
  now?: () => number;
}
export interface CredReply { status: number; body?: Record<string, unknown> }
export class CredBroker { constructor(d: CredBrokerDeps); handle(workspaceId: string, rawBody: string): Promise<CredReply> }
export const RATE_PER_MIN = 30, MAX_INFLIGHT = 4, MAX_BODY = 8192;
```

- [ ] Step 1: tests — the decision table in the spec *Error handling*; opt-in flipped between two calls; body > 8 KiB / non-object / non-string `owner` ⇒ 400; 31st call in 60 s ⇒ 429 and recovers after 60 s (fake `now`); 5 concurrent with a held `workspaceToken` ⇒ one 429; sentinel token appears only in 200 bodies, never in `log` calls.
- [ ] Step 2: run — FAIL.
- [ ] Step 3: implement.
- [ ] Step 4: run — PASS.
- [ ] Step 5: commit `feat(ghcred): credential broker decision (D209, D210)`.

### Task 4: `credServer` transports and wiring

**Files:**
- Create: `src/main/ghcred/credServer.ts`
- Modify: `src/main/mcpServer.ts` (export `workspaceIdForToken(token): string | null`)
- Modify: `src/main/mcpSocket.ts` (`mcpWorkspaceCredSocketPath`, `CONTAINER_CRED_SOCKET`, `CRED_TCP_PORT`)
- Modify: `src/main/index.ts` (boot + quit), `src/main/ipc.ts` (create + remove + identity wiring)
- Test: `src/main/ghcred/credServer.test.ts`

**Interfaces:**
- Consumes: `CredBroker.handle` (Task 3).
- Produces: `startCredServer(opts: { userData: string; broker: CredBroker; resolveToken: (t: string) => string | null; tcp: boolean }): void`, `ensureWorkspaceCredSocket(id)`, `removeWorkspaceCredSocket(id)`, `stopCredServer(): Promise<void>`, `credTcpPort(): number`.

- [ ] Step 1: tests — two workspace sockets answer as their own ids (broker stub echoes id); GET ⇒ 404; TCP without/unknown bearer ⇒ 401 and broker never called; TCP with a known bearer ⇒ that id; socket file mode 0600.
- [ ] Step 2: run — FAIL.
- [ ] Step 3: implement; wire boot (container manifests only), `workspace:create`, removal, quit.
- [ ] Step 4: run plus `npx vitest run src/main/mcpServer` — PASS.
- [ ] Step 5: commit `feat(ghcred): per-workspace credential socket and Windows loopback listener (D212)`.

### Task 5: manifest field and container env

**Files:**
- Modify: `src/main/workspaces.ts` (`githubSignIn?: true` read/sanitize), `src/main/docker.ts` (env), preload/renderer workspace types where `WorkspaceSpec` is mirrored
- Test: `src/main/workspaces.test.ts`, `src/main/docker.test.ts`

**Interfaces:**
- Produces: `credEnv(resolvedEnv: Record<string,string>, platform: NodeJS.Platform): string[]` exported from `docker.ts`.

- [ ] Step 1: tests — round trip keeps `githubSignIn: true` for container, drops it for local/remote and for non-`true`; `credEnv` returns socket env on linux/darwin, addr+token-file env on win32, `[]` when `GH_TOKEN` or `GITHUB_TOKEN` is non-empty; always includes `FLEET_HOST_CRED_UNSCOPED=1` otherwise.
- [ ] Step 2–4: fail, implement, pass.
- [ ] Step 5: commit `feat(workspace): githubSignIn opt-in and container credential env (D210, D211, D213)`.

### Task 6: runner image ships the client

**Files:**
- Create: `src/host/credClientMain.ts`, `vite.cred.config.ts`
- Modify: `src/host/credMain.ts` (reuse a shared `processCredIo()` from `credClientMain.ts`'s module), `docker/Dockerfile`, `.dockerignore`, `src/host/importGraph.test.ts` (entry), `.github/workflows/test-runner-images.yml` + `publish-runner.yml` path filters if they lack `vite.cred.config.ts`, runner smoke test

- [ ] Step 1: add the entry to `importGraph.test.ts` ENTRIES and a check that `vite.cred.config.ts` is in the Docker context; run — FAIL.
- [ ] Step 2: implement; `npx vite build --config vite.cred.config.ts` produces one `out/cred/fleet-host-cred.mjs`; `node out/cred/fleet-host-cred.mjs bogus` exits 2.
- [ ] Step 3: run `npx vitest run src/host/importGraph.test.ts` — PASS.
- [ ] Step 4: commit `build(runner): ship fleet-host-cred, the git helper and gh shim in the base image`.

### Task 7: renderer opt-in and Account line

**Files:**
- Modify: the workspace form component holding container-only fields, Settings → Account component, their view-logic modules and tests.

- [ ] Step 1: view-logic test for the hint text from (`workspaceTokens`, env override, kind).
- [ ] Step 2–4: fail, implement checkbox + hint + Account line, pass.
- [ ] Step 5: commit `feat(ui): Use my GitHub sign-in for git and gh`.

### Task 8: SPEC.md

- [ ] §6 Identity: `workspaceToken`, `workspaceTokens`. §7: manifest field, credential server, runner-image client, container env. §9: boundaries + D214. §10 layout: `ghcred/`. §11/checklist: manual steps.
- [ ] Run `npm run test:unit` (full) and `npx tsc --noEmit -p tsconfig.json` (or the repo's typecheck script).
- [ ] Commit `docs(spec): workspace GitHub tokens (D207–D214)`.
