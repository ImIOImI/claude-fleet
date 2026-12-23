# Workspace AWS roles (sign the app in, assume specific roles per workspace) — design

Status: approved by the owner (Troy) 2026-12-22. Decisions D194–D206.
Mockups: https://claude.ai/code/artifact/c5ab41af-7aa1-4bab-a4d1-fbd16f3689e1

## Goal

- Sign claude-fleet into AWS IAM Identity Center once. Identity Center federates to Microsoft Entra, so this is the Microsoft sign-in.
- Give each **container** workspace short-lived credentials for a chosen set of specific IAM roles and nothing else.
- Let the user see a workspace's roles in the observability rail and switch its default profile there.

## Today

- Workspaces get AWS access only by hand: copy an `[sso-session]` config into the container and run `aws sso login`. The CLI's default PKCE login redirects to `127.0.0.1` inside the container, which the host browser can't reach, so it needs `--use-device-code`. `~/.aws` is not bind-mounted, so both the config and the token cache are lost on recreate, and every workspace signs in separately.
- The AWS CLI ships only in the devops runner image (`docker/scripts/aws-cli.sh`, pinned in `docker/versions.yaml`).
- The desktop already runs a GitHub device flow (`src/main/identity/`, `DeviceCodePanel.tsx`) and keeps its tokens in the host-only vault scope `identity:github`.
- Each container already has an unspoofable channel to main: its per-workspace MCP listener (socket on Linux/macOS, `127.0.0.1:7071` plus per-workspace token on Windows; SPEC §11). Main writes `bridge.cjs` into `<userData>/mcp/<id>/`, which is mounted at `/fleet/mcp`.

## Decisions

- **D194 — Chained roles, not permission sets.** The app signs in through one base permission set and calls `sts:AssumeRole` into specific roles. Workspaces never receive the base set's credentials. Rejected: handing out permission-set credentials directly (too coarse; scoping would mean a permission set per purpose).
- **D195 — Container workspaces only.** Local workspaces (native, WSL) run as the host user and could read `~/.aws` or call for another workspace's roles, so pinning there is not a boundary. Remote workspaces keep Pod Identity. Both are refused by the credential method and get no config. Local is a possible convenience follow-up; remote would need its own trust path and is a separate project.
- **D196 — A role catalog in Settings, picked per workspace.** Settings → Account → AWS holds the sign-in settings and a catalog of named roles. The workspace form multi-selects from the catalog. Rejected: free-form ARNs per workspace.
- **D197 — The app ships no IAM.** The spec documents the IAM contract (below). Roles and the base permission set are created outside the app.
- **D198 — `credential_process` over the existing per-workspace channel.** Rejected: a container credentials endpoint (one role per container, new host HTTP listener) and writing credentials into the container on a timer (secrets on disk, refresh races, stale when the app is closed).
- **D199 — A separate, unlisted method on the MCP listener.** `fleet/awsCredentials` is handled before MCP routing and never appears in `tools/list`, so credentials never pass through Claude's tool results or transcripts.
- **D200 — Host-written helper and config; no runner image change.** `aws-cred.cjs` and `aws-config` live in `<userData>/mcp/<id>/`, the same way as `bridge.cjs`. The one container change is the env var `AWS_CONFIG_FILE=/fleet/mcp/aws-config`, set at create. Existing containers get it on their next recreate, offered through the same prompt as pending vault env.
- **D201 — Role edits apply live.** Assigning, removing or reordering roles, and editing a catalog entry, rewrite `aws-config` and take effect on the next helper call with no recreate.
- **D202 — The default profile is per workspace.** The first assigned role is also written as `[default]`. Switching the default (workspace form order, or the rail) rewrites `[default]`. New commands use the new role. A process that is already running keeps the role it started with, because its refresh re-runs the command line it read at start. Per-tab profiles (an `AWS_PROFILE` per PTY, which needs a session restart to change) are deferred.
- **D203 — Audit identity.** `SourceIdentity` is the Identity Center username, read from the base session's role session name. `RoleSessionName` is `fleet-<workspace name>`, cleaned to STS's `[\w+=,.@-]` and truncated to 64 characters.
- **D204 — Chained sessions last at most 1 hour.** AWS caps role chaining at 1 h, so the catalog's duration allows 15–60 minutes (default 60).
- **D205 — The rail can switch and add, not remove.** The observability rail switches the default and adds a role from the catalog. Removing and reordering stay in the workspace form, so a misclick can't take access away.
- **D206 — No revocation of issued credentials.** Removing a role, signing out, or deleting a workspace stops new credentials, but credentials already issued stay valid until they expire (≤ 1 h). That is how STS works. The emergency cutoff is IAM's "revoke active sessions" on the role.

## Architecture

```
 Settings → AWS                main                                   container
 Sign in ──device flow──►  AwsSsoService
                           · sso-oidc RegisterClient / StartDeviceAuthorization / CreateToken (+ refresh)
                           · vault scope identity:aws (host-only)
                           · sso GetRoleCredentials(base account, base permission set) → base creds (memory)
 Catalog ───────────────►  config.json aws.roles[]
 Workspace form / rail ──► manifest awsRoles: string[]   (order = default first)
                           │
                           ├─ AwsConfigWriter → <userData>/mcp/<id>/aws-config ──► /fleet/mcp/aws-config
                           │                     <userData>/mcp/<id>/aws-cred.cjs ──► /fleet/mcp/aws-cred.cjs
                           │
                           AwsCredBroker ◄── per-workspace MCP listener ◄── aws-cred.cjs <profile>
                           · caller = listener's workspace          (method fleet/awsCredentials)
                           · checks, cache, sts:AssumeRole
                           └──► credential_process JSON ──────────────────► AWS CLI / SDK
```

### Units

| Unit | Location | Job | Depends on |
|---|---|---|---|
| `AwsSsoService` | `src/main/aws/ssoService.ts` | Device flow, token refresh, base credentials, sign-out; one mutex and an epoch like `IdentityService` | `sso-oidc`, `sso`, `sts` clients (injected); vault scope `identity:aws` |
| `AwsCredBroker` | `src/main/aws/credBroker.ts` | Authorize a request, assume the role, cache and coalesce, record last use | `AwsSsoService`, manifest reader, catalog, `sts` client (injected) |
| `AwsConfigWriter` | `src/main/aws/configWriter.ts` | Pure renderer for `aws-config` plus a writer that refreshes the helper and config for a workspace | catalog, manifest |
| Helper script | `src/main/aws/credHelperScript.ts` → `aws-cred.cjs` | One request over the bridge transport, print the JSON, exit | none (plain Node, like `mcpContainerBridge.ts`) |
| `awsIpc` | `src/main/awsIpc.ts` | IPC surface below | the three above |
| UI | `AccountSettings.tsx` (AWS section), `AwsRolesCatalog.tsx`, `WorkspaceForm.tsx` (AWS roles), `ObservabilityPane.tsx` (`AwsSection`), `AwsSignedOutBanner.tsx` | Mockup frames 1–3 and 2b | `window.api.aws` |

`ssoService`, `credBroker` and `configWriter` import no Electron (`noElectron.test.ts`).

## Data

- **`config.json` → `aws`:** `{ startUrl, ssoRegion, baseAccountId, basePermissionSet, roles: [{ name, roleArn, region, durationSec }] }`. `name` matches `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`, is unique, and becomes the profile name. `durationSec` is 900–3600. A role that any manifest references can't be deleted. Renaming a role updates every manifest that references it in the same locked write.
- **Manifest → `awsRoles?: string[]`** (container kind only; dropped for other kinds on read, like `mounts`). The order is significant: index 0 is the default.
- **Vault scope `identity:aws`** (host-only, never crosses IPC): `CLIENT` (`clientId`, `clientSecret`, `clientSecretExpiresAt` from `RegisterClient`), `TOKEN` (`accessToken`, `expiresAt`, `refreshToken`), `PROFILE` (`username`, read from the base session's ARN; `expiresAt` of the Identity Center session when known).
- **Container env:** `AWS_CONFIG_FILE=/fleet/mcp/aws-config` on every new container. Without roles the file holds only a header comment.
- **`aws-config` format** (written by `AwsConfigWriter`, rewritten in place under a per-workspace lock):

```ini
# Written by claude-fleet. Edits are overwritten.
[default]
credential_process = node /fleet/mcp/aws-cred.cjs tf-plan-dev
region = us-east-1

[profile tf-plan-dev]
credential_process = node /fleet/mcp/aws-cred.cjs tf-plan-dev
region = us-east-1
```

## IPC

All handlers are `ipcMain.handle` and validate their arguments. No response carries a token, a secret, or a credential.

- `aws:status()` → `AwsStatus`: `{ configured, signedIn, username | null, sessionExpiresAt | null, notice | null }`.
- `aws:signInStart()` → `{ userCode, verificationUri, expiresAt, intervalMs }`. `aws:signInPoll()` and `aws:signInCancel()` have the same semantics as the `identity:*` equivalents. `aws:signOut()` purges `identity:aws`.
- `aws:getSettings()` / `aws:putSettings(settings)`: the sign-in settings and the catalog.
- `aws:setWorkspaceRoles(workspaceId, roles: string[])`: write the manifest's `awsRoles` and rewrite `aws-config`. The rail's switch moves the chosen role to index 0, and its add appends.
- `aws:workspaceRoles(workspaceId)` → `[{ name, accountId, roleName, isDefault, lastUsedAt | null, credsExpireAt | null }]`, for the rail.
- **Push** `aws:changed { cause: 'sign-in' | 'token-refreshed' | 'sign-out' | 'expired' | 'roles' }`, data-free apart from `cause`.

## Credential request

1. The helper reads the transport from the same environment the bridge uses, sends `{"jsonrpc":"2.0","id":1,"method":"fleet/awsCredentials","params":{"profile":"<name>"}}`, and waits up to 30 s.
2. The listener identifies the caller as the workspace whose listener (or token) accepted the connection. The request body cannot name a workspace.
3. `AwsCredBroker` refuses unless the workspace is a container, `profile` is in its manifest's `awsRoles` **at the time of the call**, and the catalog has an entry for it.
4. The cache is keyed on (workspace, profile, roleArn). A hit more than 5 minutes before expiry is returned as-is. Concurrent misses for one key share a single in-flight call.
5. Base credentials come from `AwsSsoService`, which caches them until 5 minutes before expiry and refreshes the access token when needed.
6. `sts:AssumeRole` is called with `RoleArn`, `RoleSessionName` (D203), `SourceIdentity` (D203) and `DurationSeconds` (D204), in the role's region.
7. The response is `{ Version: 1, AccessKeyId, SecretAccessKey, SessionToken, Expiration }`. The helper prints it to stdout and exits 0.

The log records workspace id, profile, outcome and expiry, never credentials. The last successful use per (workspace, profile) is kept in memory for the rail.

## Failures

The helper writes one line to stderr and exits 1. The AWS CLI shows that line unchanged.

| Case | Message | Also |
|---|---|---|
| Not signed in, or the Identity Center session ended | `claude-fleet: AWS sign-in needed. Sign in from Settings → Account → AWS, then retry.` | `aws:changed expired`; banner; the rail shows Sign in |
| Profile not assigned | `claude-fleet: role "<p>" isn't assigned to this workspace. Add it under Edit workspace → AWS roles.` | |
| Not a container workspace | `claude-fleet: AWS roles are only available in container workspaces.` | |
| `AssumeRole` denied | `claude-fleet: AWS refused role "<p>": <error code>. Check that the role trusts the <base permission set> permission set.` | `errors` row |
| App not running | `claude-fleet: can't reach claude-fleet. Is the app running?` | the helper retries for 2 s first |
| Throttling or network error | the AWS error | 3 retries with exponential backoff first |

The access token refreshes silently until the Identity Center session (its configured duration, typically 8–12 h) or the refresh token ends. After that, the user signs in again.

## IAM contract (D197)

The base permission set (example name `FleetWorkspaceBase`) is assigned to the user's group in Identity Center. Its only permission:

```json
{ "Effect": "Allow",
  "Action": ["sts:AssumeRole", "sts:SetSourceIdentity"],
  "Resource": "arn:aws:iam::*:role/fleet-ws-*" }
```

Each target role's trust policy:

```json
{ "Effect": "Allow",
  "Principal": { "AWS": "arn:aws:iam::<base-account>:root" },
  "Action": ["sts:AssumeRole", "sts:SetSourceIdentity"],
  "Condition": {
    "ArnLike": { "aws:PrincipalArn": "arn:aws:iam::<base-account>:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_FleetWorkspaceBase_*" },
    "StringLike": { "sts:RoleSessionName": "fleet-*" } } }
```

The `fleet-ws-*` prefix is a recommendation; the app accepts any ARN. The device authorization grant needs no Identity Center configuration beyond the assignment.

## UI

See the mockups linked at the top.

1. **Settings → Account → AWS**, below GitHub:
   - The signed-in card shows the username, "you signed in with Microsoft", the base permission set and account, and the time left in the session. It has a Sign out button.
   - The sign-in settings fields.
   - The **AWS roles** catalog table: profile name, role ARN, region, duration, usage count, and Edit/Delete. Delete is disabled while the role is in use.
   - Sign-in reuses the device-code panel, with **Open sign-in page**.
2. **Workspace form → AWS roles** (container workspaces only, below Env vars): chip multi-select from the catalog. The first chip is the default; drag to reorder.
3. **Observability rail → AWS** (below the Workspace card; hidden for non-container workspaces and when no roles are assigned):
   - The header shows the time left in the session, or "signed out".
   - One radio row per role: name, account · role name, `default` badge, last used or credential expiry.
   - Clicking a row makes it the default, with a toast.
   - **+ Add role** opens a catalog menu. **Manage…** opens the workspace form at AWS roles.
   - When signed out, an inline **Sign in** button.
4. **Signed-out banner**, shown when any workspace has roles and the AWS session has ended, with **Sign in**.

## Delivery

Three PRs. Each one updates `docs/SPEC.md` for what it adds.

1. **Sign-in:**
   - `AwsSsoService` and `identity:aws`
   - `aws:status`, `aws:signIn*`, `aws:signOut`, `aws:getSettings`/`putSettings` (sign-in fields only)
   - the Account → AWS card and settings
   - dependencies `@aws-sdk/client-sso-oidc`, `@aws-sdk/client-sso`, `@aws-sdk/client-sts`, pinned at `3.1162.0` like the existing SDK packages
2. **Credentials:**
   - the catalog
   - manifest `awsRoles`
   - `AwsConfigWriter`, the helper, and `AWS_CONFIG_FILE` at create
   - `fleet/awsCredentials` and `AwsCredBroker`
   - `aws:setWorkspaceRoles`
   - the catalog table in Settings
3. **UI:**
   - the workspace form picker
   - the rail `AwsSection` and `aws:workspaceRoles`
   - the signed-out banner
   - the recreate prompt for containers without `AWS_CONFIG_FILE`

## SPEC.md changes

- **§5:** the user flows and the rail section.
- **IPC:** the `aws:*` channels and the `aws:changed` push.
- **§7:** the `config.json` `aws` block, manifest `awsRoles`, the `identity:aws` vault keys, and `/fleet/mcp/aws-config` and `aws-cred.cjs`.
- **Container shape:** the `AWS_CONFIG_FILE` env var.
- **§9:**
  - credential scope per workspace
  - the base credentials and tokens never leave main
  - the unlisted method
  - the 1 h revocation window (D206)
  - local and remote are excluded (D195)
- **§11:** `fleet/awsCredentials` on the listener.

## Testing

- **Unit**, with fake `sso-oidc`, `sso` and `sts` clients:
  - the device flow, including `slow_down` and expiry
  - refresh
  - sign-out and cancel racing a refresh (the epoch)
  - base credential caching
  - the checks: wrong kind, unassigned profile, a role removed while cached, catalog ARN changed (new cache key)
  - coalescing
  - session name cleaning
  - `SourceIdentity` extraction
  - config rendering (default first, empty file)
  - every failure message
  - no credential or token in logs, errors, or IPC replies
- **Helper:** run `aws-cred.cjs` against a fake listener on both transports. Cover the 2 s retry and the stderr and exit code.
- **MCP contract** (`mcpServer.test.ts` and `tests/mcp-*.spec.ts`): `tools/list` is unchanged, and `fleet/awsCredentials` is unlisted and refused for local callers.
- **e2e** (`CLAUDE_FLEET_MOCK=1`): the Account → AWS section, the catalog table, the form picker, and the rail section switching the default.
- **Host** (owner, after release):
  - real sign-in through Entra
  - `aws sts get-caller-identity --profile <p>` in a container
  - `SourceIdentity` shows in CloudTrail
  - switching the default from the rail
  - signed-out messages
  - a recreate picks up `AWS_CONFIG_FILE`

## Out of scope

- Local and remote workspaces (D195).
- Per-tab profiles (D202).
- Creating IAM roles or permission sets (D197).
- Signing in to the app itself with Microsoft (the GitHub identity is unchanged).
