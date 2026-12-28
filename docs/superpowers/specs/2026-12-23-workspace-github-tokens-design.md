# Workspace GitHub tokens (short-lived, per-operation App tokens) — design

Status: owner (Troy) chose option B on 2026-12-23. **Extended on 2026-12-26 by the addendum D263–D271 (rules with wildcards and visibility toggles, wiring in every container, agent access requests), which replaces D211's repository list and level and D212.** **Superseded in part on 2026-12-24 by the addendum below (D219–D230): workspaces now act as the signed-in user, not the App's bot.** D207, D210 and D213 are replaced; the Failures table is replaced by the addendum's. The direction: "workspaces should use tokens that are minted for as short of a length of time as possible and they should be replaced as needed." Decisions D207–D218. Sibling of the AWS roles design (`2026-12-22-workspace-aws-roles-design.md`, D194–D206), whose transport this reuses.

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

## Addendum 2026-12-24 — repo-scoped user tokens (D219–D230)

Owner requirement (Troy, 2026-12-24): "Users need to be logged in as users. They can't be bots. Everything needs to be auditable." The earlier requirement stands: tokens as short-lived as possible, replaced as needed. Issue #694.

Verified against the App `sumer-fleet-agent` (client ID `Iv23liAAZlpUnK5QwwCB`): the device-flow token is `ghu_` with an 8 h lifetime when the App has "Expire user authorization tokens" and Device Flow on. `POST /applications/{client_id}/token/scoped` (Basic `client_id:client_secret`, body `{ access_token, target, repositories, permissions }`) returns a token that acts as the user, reaches only the named repository, and expires with the base token. The base token stays valid and several scoped tokens can be live at once. `DELETE /applications/{client_id}/token` revokes exactly one token. Refreshing a user token invalidates the old access token, so per-op tokens are never minted by refreshing.

- **D219 — User tokens, not installation tokens (replaces D207).** Each `git`/`gh` operation gets the signed-in user's device-flow token scoped to the one repository. Pushes, PRs and comments are made by the user. GitHub's audit log records them as the user "via sumer-fleet-agent" (the App). There is no bot identity anywhere on the desktop.
- **D220 — Base token source.** `IdentityService.workspaceToken()` (ported from PR #699): the stored device-flow token, only when it expires (a GitHub App sign-in), refreshed first when due. It is never a Vault PAT, even while a PAT wins for remote hosts. Missing → "Sign in with GitHub in Settings → Account."; non-expiring (an OAuth App or older client ID) → refused with a sign-in-again message; expired and not renewable → refused.
- **D221 — Per-op scoping.** The broker scopes the base token with `target` = owner, `repositories` = [name], and the D211 permissions for the workspace's level. The read-only clamp for `SumerSports/claude-fleet-loadouts` (D168) still applies. Every request scopes a fresh token; there is no cache.
- **D222 — Revocation.** Revocation uses `DELETE /applications/{client_id}/token` on the scoped token only, never the base. The same triggers as D208 apply: git `store`/`erase` (detached revoker), gh exit, the 15-minute sweep, access change, workspace removal. Added triggers: sign-out, the sign-in being revoked or expiring, a new sign-in, a client ID change, and a client secret save or clear each revoke every outstanding scoped token. A base-token refresh does not: in-flight operations keep their token until they end. Each outstanding token carries a revoke closure bound to the client ID and secret it was minted with, so it is still revocable after those change. Outstanding tokens live in main memory only (superseded by D237: they are also journaled in the vault).
- **D223 — Client secret on the desktop.** Scoping and revoking need the App's client secret. Settings → Account gets a **Client secret** field under the client ID. It is write-only: status says "Saved" (or "saved for a different client ID"), never the value. It is stored in a **new host-only vault scope `identity:github-client`**, key `CLIENT_SECRET`, as JSON `{ clientId, secret }`.
  - *Why not `identity:github`:* sign-out and a revoked sign-in delete that whole scope, but tokens must still be revocable after sign-out.
  - *Why the client ID is stored with it:* a secret is used only with the client ID it was saved for, so switching IDs can't pair a new App with an old secret.

  Saving requires the vault: there is no memory fallback.
- **D224 — Client secret risk, accepted.** Anyone who can read this user's `secrets.enc` (the same OS-user boundary as every other vault secret) gets the App's client secret. With it plus a user token they could scope or revoke that user's tokens, or run the web OAuth flow as the App. It doesn't grant access to any repository by itself. Mitigations:
  - the secret never crosses IPC back, never reaches a container, log or error, and is sent only to `api.github.com` as Basic auth
  - rotate it on the App's settings page if a desktop is compromised

  The alternative, a server-side token exchange, needs a hosted service and was out of scope.
- **D225 — Client ID check.** A GitHub App client ID starts `Iv`; `Ov…` or 20 hex characters is an OAuth App. A non-`Iv` client ID still allows desktop sign-in (remote hosts, GHCR), but Settings → Account shows a notice and workspaces are refused.
- **D226 — Readiness.** `github:readiness` reports whether tokens can be issued now, and as whom. The checks run in this order, and the first that fails gives the message: client ID set → GitHub App client ID → secret storage available (D237) → secret saved for it → signed in → expiring sign-in. It never refreshes or calls GitHub. The workspace form, the rail and Settings → Account show it.
- **D227 — Refusals are user-facing.** A 403/404/422 from scoping becomes `claude-fleet: the GitHub App isn't installed on <owner>, or <login> doesn't have access to <owner/repo>.` A 401 becomes "GitHub refused the client secret or your sign-in (401) … Check the client secret in Settings → Account, or sign in again."
- **D228 — Audit.** Every issue, revoke, sweep, refusal, failed revoke and expiry writes a `github-token` row to the errors table. The row carries the workspace id, repo, level, the user's login, `issuedAt`/`revokedAt`/`expiresAt` (ISO), the revoke cause and GitHub's status or the refusal reason. It never carries the token. The rail's GitHub section shows "as @<login>" and the token counts.
- **D229 — The bot path is removed.** Removed: Settings → Account → GitHub App (App ID + private key), `githubApp:*` IPC, `config.json` `githubApp`, and the desktop's App client. A stored `identity:github-app` scope is purged at every start. fleet-host's `appToken.ts` installation-token minting is unchanged and stays fleet-host's own.
- **D230 — Container wiring unchanged.** The transport (`fleet/githubToken`/`fleet/githubRevoke`), helper, shim, env and mounts are as in D214–D217. The helper now revokes `ghu_` as well as `ghs_` passwords on `store`/`erase`. It is rewritten at app start, so no image change and no recreate are needed.

### D237 — Outstanding tokens survive a restart (2026-12-24, owner chose A)

Until now an app quit, restart or crash lost the outstanding list, so those tokens stayed live for up to 8 h.

- **Journal.** Each outstanding token is stored in a new host-only vault scope `identity:github-outstanding`, key `TOKENS`, as JSON `{ <sha256>: { token, clientId, workspaceId, repo, login, level, issuedAt, expiresAt } }`. The `identity:` prefix is already reserved, so no workspace can use the scope and `resolveWorkspaceEnv` refuses it.
  - The entry is written after GitHub returns the token and before the reply goes to the container. A crash right after issuing still leaves a record.
  - It is removed when the token is revoked, swept, refused or expired, or when GitHub answers a revoke with 401/404 (already invalid).
  - A revoke that fails otherwise (network, GitHub 5xx, no secret for its client ID) keeps the entry. The sweep tick retries it with backoff (1, 2, 4, 8, then every 15 min, at most 8 attempts per run), and the next start retries what is left. Every attempt writes an audit row with its number and retry state, never the token.
  - Reads and writes go through one mutex, so concurrent mints and revokes don't lose entries.
  - The token never appears in a log, an error, IPC or an audit row.
- **At start.** Before the MCP listeners answer `fleet/githubToken`, main reads the journal. Then, in the background, so a slow GitHub can't hold up start:
  - it revokes each unexpired entry with the client secret saved for that entry's client ID. With no secret for that ID, it writes a `revoke-failed` row with code `no-secret` and keeps the entry for retry;
  - it drops expired entries without calling GitHub and writes an `expired` row;
  - it writes every row with cause `restart`, then removes the entries that were revoked, expired or answered 401/404. Entries added by mints that started meanwhile are kept.
- **Quit.** Nothing is revoked on quit: containers keep running and may be mid-operation. The journal is what lets the next start revoke their tokens.
- **Degraded vault.** When `safeStorage` is unavailable or `secrets.enc` can't be decrypted, readiness is `no-vault` ("Secret storage isn't available on this computer, so workspace GitHub tokens can't be tracked for revocation and aren't issued."), checked after the client ID checks and before the client secret (which can't be saved without the vault anyway). If a journal write still fails, the token is revoked (cause `not-journaled`) and the request is refused.
- **Risk.** The journal puts live user tokens in `secrets.enc` for their lifetime. That is the same OS-user boundary as the client secret (D224), and the secret plus any user token already lets its holder scope tokens.

### Failures (replaces the table above)

| Case | Message |
|---|---|
| No client ID | `claude-fleet: GitHub sign-in isn't set up. Enter the GitHub App's client ID in Settings → Account.` |
| Client ID isn't a GitHub App's | `claude-fleet: The client ID in Settings → Account isn't a GitHub App's (Iv…), so workspaces can't use this sign-in.` |
| No secret storage (D237) | `claude-fleet: Secret storage isn't available on this computer, so workspace GitHub tokens can't be tracked for revocation and aren't issued.` |
| Journal write failed (D237) | `claude-fleet: the GitHub token couldn't be saved for revocation (secret storage failed), so it was revoked. Retry.` |
| No client secret | `claude-fleet: Add the GitHub App's client secret in Settings → Account.` |
| Signed out | `claude-fleet: Sign in with GitHub in Settings → Account.` |
| Sign-in doesn't expire | `claude-fleet: Your GitHub sign-in doesn't expire, so it isn't a GitHub App sign-in. Sign in with GitHub again in Settings → Account.` |
| Sign-in expired, not renewable | `claude-fleet: Your GitHub sign-in expired and couldn't be renewed. Check the connection, or sign in again in Settings → Account.` |
| Repository not in the list | unchanged |
| GitHub 403/404/422 | `claude-fleet: the GitHub App isn't installed on <owner>, or <login> doesn't have access to <owner/repo>.` |
| GitHub 401 | `claude-fleet: GitHub refused the client secret or your sign-in (401) for <owner/repo>. Check the client secret in Settings → Account, or sign in again.` |

### Host setup

1. In Settings → Account, set the client ID to `Iv23liAAZlpUnK5QwwCB`.
2. Paste a client secret generated on the App's settings page.
3. Sign in with GitHub again.
4. Install the App on every owner whose repositories workspaces use.

### Out of scope

- Revoking the base token on sign-out. It's possible now that the secret is on the desktop, but it isn't done here.
- A server-side exchange that keeps the secret off desktops.
- Distinguishing a Vault-PAT-driven `sign-in`/`sign-out` identity event from a device one: both revoke outstanding tokens.

## Addendum 2026-12-26 — rules, hooks in every container, agent access requests (D263–D271)

Owner requirements (Troy, 2026-12-26), issue #694: adding a repo must never need a recreate; wildcard patterns; agents ask for access in a popup with a duration; per-rule visibility toggles and level, shown as a rules table (mockups: access requests `1e64e2f7-41c4-4eba-bdfd-57525b240f60`, rules table `ac47aba7-9c3c-4225-8c30-923fce7af759`). D211's repository list and workspace-wide level and D212 are replaced; D215/D216 are amended.

- **D263 — git/gh wiring in every container (amends D215/D216).** Every container gets, at create and whatever its access: `PATH` with `/fleet/mcp/bin` first, the three `GIT_CONFIG_*` credential-helper entries, the read-only `github-bin` shim mount and the `CLAUDE_FLEET_GH_CRED` marker. `GITHUB_TOKEN`/`GH_TOKEN` are stripped whenever the desktop's client ID is a GitHub App's (`Iv…`, D225), with or without access; otherwise they are kept, so a PAT keeps working until the App sign-in is set up. Access is checked on every request, so rule changes, approvals and expiries apply at once. `githubEnvMissing` now means "the container lacks the marker": containers created before this get one last recreate through the existing prompt ("Recreate to use GitHub access"). A container with no access gets the helper's refusal or the request flow (D267).
- **D264 — Rules (replaces D211's list and level, and D212).** `githubAccess` is `{ rules: GithubRule[], requests? }`. A rule is `{ pattern, public, private, level, expiresAt | null }`; temporary rows also carry `id`, `grantedAt` and `login`.
  - Patterns: `owner/repo`, `owner/*` or `owner/prefix*`, lowercased; matching is case-insensitive. `*` only as the whole name or its last character, never in the owner.
  - The first live rule (`expiresAt` null or in the future) whose pattern matches and whose toggle for the repo's visibility is on wins, and supplies the level. `internal` follows Private. A rule with both toggles off is invalid; at most 100 rules.
  - Each token is still scoped to the one repository in use (D221), and a scoped user token never exceeds the user's own access, so `owner/*` reaches only what the user can reach.
  - Stored `{ repositories, level }` manifests migrate on read: a string entry becomes both toggles on, a `{ pattern, visibility }` entry maps any/public/private to the toggles, and the old level goes to every rule.
- **D265 — Visibility.** Only when a one-toggle rule matches the name before any both-on rule does main read the visibility: `GET /repos/{o}/{r}` with the user's base token, never a scoped token, never sent to the renderer. Results are cached per repo for 10 minutes, shared with the owner listings (D271); a failed lookup (any GitHub status or a network error) is replayed for 60 s per repo, so a looping agent can't spend the user's API quota. `fleet/githubAsk` checks the Deny policy and the denial memory before any lookup a rule doesn't need, and otherwise reads the visibility only for a popup it will show. A 403/404 is no access: the token is refused (`the GitHub App isn't installed on <owner>, or <login> doesn't have access to <repo>`). A repo no rule allows falls through to the policy (D266); a refusal names the reason: `claude-fleet: <repo> is private, and this workspace's <owner>/* rule allows public repos only.` When a refreshed lookup finds a different visibility, every workspace's outstanding token for that repo that no rule now allows is revoked (cause `visibility`).
- **D266 — Policy for repos no rule covers.** Per workspace: **Ask me** (default), **Deny**, **Allow read**. Deny refuses without asking. Allow read gives read without asking only to repos no rule's pattern names, and asks for more than read. A repo a rule names but whose toggles leave it out (`imioimi/*` public-only, repo private) is explicitly excluded (owner, 2026-12-26: "there's no reason for it to access my private ones"): Allow read never applies; under Ask me it raises the popup, under Deny or Allow read it is refused with the visibility reason. The form shows "Read for repos no rule names. Never for a repo a rule's Public or Private toggle leaves out." under Allow read.
- **D267 — Agent access requests.**
  - `fleet/githubToken { repo, level?, op?, session?, asked? }` replies `{ ask: true }` instead of refusing when the workspace doesn't cover the repo at the level the operation needs, the policy isn't Deny and the repo wasn't denied in the last 10 minutes. The helper guesses the level: `git push` writes; `gh` subcommands that change PRs, issues, releases and the like need Write + PRs (Write for `release`/`repo`); everything else reads. A wrong guess only changes whether the user is asked. Without `level` (older helpers) any coverage is enough.
  - The helper prints `claude-fleet: <repo> isn't in this workspace's access. Asking you in the app… (waits up to 5 min)` to stderr and calls the unlisted `fleet/githubAsk` with the same params (5.5-minute client timeout). After the answer it retries `fleet/githubToken` once with `asked: true`, which mints at whatever level the rules now give or refuses. A denial or timeout prints its own line.
  - One pending request per (workspace, repo); concurrent attempts join it (the level rises to the highest asked, the first reason is kept). At most 3 distinct repos wait per workspace; more are refused (`not asking for <repo>: this workspace already has 3 GitHub access requests waiting in the app`) so an agent can't flood the popup. The popup's Allow and Deny are disabled for 800 ms whenever the shown request or its level changes, and a joined request's higher level never changes the user's level pick. It times out after 5 minutes (`no answer in the app for <repo> within 5 min`). A denial is remembered for 10 minutes per (workspace, repo) and refuses at once (`you denied access to <repo>`).
  - The popup is a modal over every other modal (`ModalBackdrop`, no backdrop dismiss) plus an OS notification when no app window is focused. It shows the workspace, the tab (from `CLAUDE_FLEET_BROKER_SESSION_ID`), the repo and its visibility, the operation, the requested level and the agent's reason; the user picks a duration (15 min, 1 hour (default), 3 hours, 8 hours, 1 day, Forever), a level (Read / Write / Write + PRs) and a scope (the exact repo, or `owner/*`), then Allow or Deny. The footer counts down to the command's timeout.
- **D268 — Approvals are rows in the manifest's rules.** A timed approval adds a temporary row with `expiresAt`; Forever adds a permanent row. *Why the manifest, not a host-side store:* the manifest is already host-only (`<userData>/state/<id>/workspace.json`, never mounted into a container), is written under the one manifest lock with the rest of the rules, survives a restart so expiry still fires, is removed with the workspace, and is what `workspace:list` and the form already read.
  - New rows go first, so an approval wins over a broader rule that matched before it at a lower level.
  - `owner/*` approvals turn on only the repo's visibility when a rule's toggle left it out, otherwise both.
  - The form saves permanent rules and the policy only; main keeps the live temporary rows on every form save. A temporary row's × calls `github:revokeGrant` at once.
  - Expiry: one timer per temporary row, re-armed at every start (overdue rows expire at once). Expiry and revoke remove the row and revoke that workspace's outstanding tokens the remaining rules no longer allow.
  - A form save sends the permanent rules and policy it opened with; main keeps stored permanent rules in neither (Forever approvals made while the form was open) and the stored policy unless the form changed it.
- **D269 — MCP tool `request_github_access { repo, level?, reason? }`** → `{ granted: true, expiresAt? }` (ISO, absent when permanent) or `{ granted: false, message }`. It asks ahead of time through the same flow (D267), blocking until the answer or the timeout; a covered repo returns at once. Listed after `query`; desktop only (fleet-host doesn't expose it).
- **D270 — Audit.** A `github-access` errors row for every request, join, approval (duration, level, pattern, toggles), denial, timeout, policy or recent-denial refusal, expiry and manual revoke, with the user's login and the visibility checked. Agent-supplied text (op, reason) has anything shaped like `gh?_…` or `github_pat_…` masked. Never a token. `github-token` rows also carry the visibility when one was checked.
- **D271 — Coverage for the rules table.** `github:ruleCoverage(pattern)` returns the repos the signed-in user can see that match one pattern, with visibility (names only). Main lists the owner with the base token: `/user/repos?affiliation=owner` for the user's own login (includes private), else `/orgs/{o}/repos?type=all`, falling back to `/users/{o}/repos?type=all` on 404; paginated through `Link`, capped at 1000 (`truncated`, shown as `1000+`), cached per owner for 10 minutes and fed into the visibility cache. The form loads it lazily per row.

### Failures (additions)

| Case | Message |
|---|---|
| Asking | `claude-fleet: <repo> isn't in this workspace's access. Asking you in the app… (waits up to 5 min)` (not a failure; stderr) |
| Denied, or denied in the last 10 min | `claude-fleet: you denied access to <repo>.` |
| No answer in 5 min | `claude-fleet: no answer in the app for <repo> within 5 min.` |
| Policy Deny | `claude-fleet: <repo> isn't in this workspace's GitHub access, and this workspace doesn't ask for more. Add it under Edit workspace → GitHub access.` |
| Left out by a toggle | `claude-fleet: <repo> is <public\|private\|internal>, and this workspace's <pattern> rule allows <public\|private and internal> repos only.` |
| Visibility check 403/404 | `claude-fleet: the GitHub App isn't installed on <owner>, or <login> doesn't have access to <repo>.` |

### Testing (additions)

- Unit: pattern grammar and matching, first-match order, per-rule level, toggles and `internal`, both-off validation, migration of the old shapes; the request flow (dedupe, join, timeout, deny memory, Deny and Allow-read policies, expiry revoking tokens, Forever); visibility cache TTL, change revocation, 403/404 refusal, refusal text; owner listing pagination, cap and cache; the MCP tool and `fleet/githubAsk`; audit rows without tokens; the wiring in every container env and PAT stripping.
- e2e (mock mode): a refused request raises the popup and Allow grants it; the form shows rules and temporary rows.

## Addendum 2026-12-27 — CI level (D272)

- **D272 — `write-ci` level, opt-in only.** A fourth level above write-prs, labelled "Write + PRs + CI": write-prs plus `actions` and `workflows` write. It lets a workspace push `.github/workflows/*` changes and rerun or dispatch workflows. Workflows run with the repository's secrets, so it is never a default, the git/gh helpers never infer it, and the form and popup show it with a caution and the line "Lets this workspace change CI workflows, which run with the repository's secrets." Agents may ask for it through `request_github_access`. Read-only repos (D168) still clamp to read; `workflows` has no read level and is dropped there.

## Addendum 2026-12-28 — App changes and missing permissions (D273–D275)

- **D273 — The sign-in is bound to the client ID that issued it.** The device-flow grant is stored with its client ID (`identity:github` `CLIENT_ID`) and compared with the effective client ID (env override included) on every read. A mismatch reads as signed out, with "Sign in again: the GitHub App changed." Otherwise every scope request goes to the new App with the old App's user token, GitHub refuses each one, and readiness still says ready. Saving a different client ID clears the old sign-in and revokes its token best-effort with the old App's saved secret (the token, not the grant: revoking the grant would sign the user out on their other computers). A grant stored before the client ID was recorded counts as the current client ID's and is stamped on its next refresh, so upgrading signs no one out.
- **D274 — Warn ahead of time about missing App permissions.** When ready, readiness carries warnings for App installations whose `permissions` (from `GET /user/installations`, user token; `GET /app` would need the App's private key) lack what `levelPermissions` asks for at the highest live rule level for that installation's account across all workspaces. Per account rather than one global maximum, so an installation on an account no rule names doesn't warn. Settings → Account shows each warning with the fix ("Add <perm>: <level> to the App, then accept the change on the installation."). Cached 5 minutes (failures 60 s); readiness never waits on the fetch. Warnings never block a token.
- **D275 — A bare 422 from the scope request is a permissions refusal.** It, and any 403/422 whose message mentions permissions, gets the permissions line naming the level and the permissions asked for, plus GitHub's message when present. Only a 404, or a message saying "not installed", gets the not-installed line.
