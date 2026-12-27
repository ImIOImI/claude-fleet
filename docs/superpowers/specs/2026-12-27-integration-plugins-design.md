# Integration plugins (one interface for everything that reaches into a workspace) — design

Status: **draft for the owner's review (2026-12-27); decisions are proposed unless marked as the owner's.** Decisions D272–D289; D276, D283, D284 and D286–D289 decided by the owner 2026-12-27.
Builds on: workspace AWS roles (`2026-12-22-workspace-aws-roles-design.md`, D194–D206), workspace GitHub tokens (`2026-12-23-workspace-github-tokens-design.md`, D207–D271), workspace network gateway (`2026-12-26-workspace-network-gateway-design.md`, D245–D262).

## Goal

- Every integration that gives a workspace access to something outside it (GitHub, AWS, GCP, Azure, Kubernetes, Doppler, Twingate, wrapped MCP servers) goes through **one interface** with one set of safety rules, one grant/approval flow and one audit stream.
- Workspaces get the narrowest, shortest-lived access that works: never a plugin's root secret, never a long-lived token.
- Adding an integration means implementing the interface, not inventing a new path into containers.
- First-party only. The interface is kept organized enough that opening it to third parties stays possible, but that is not a goal here.

## Today

Integrations exist as parallel, hand-built features that share a shape but no code contract:

| | GitHub (D207–D271) | AWS (D194–D206) | Network gateway (D245–D262, not built) |
|---|---|---|---|
| Desktop sign-in | device flow, `identity:github` vault scope | Identity Center device flow, `identity:aws` | — |
| Per-workspace policy | `githubAccess.rules`, grants, visibility toggles | `awsRoles` from a catalog | `network` policy, grants |
| On-demand ask | access-request queue, `request_github_access` | — | ext_authz hold, `request_network_access` |
| Into the container | `gh-cred.cjs` + `bin/gh` + `GIT_CONFIG_*` env | `aws-cred.cjs` + `aws-config`, `AWS_CONFIG_FILE` | `HTTPS_PROXY` env |
| Channel to main | unlisted `fleet/githubToken` on the MCP listener | unlisted `fleet/awsCredentials` | gatekeeper control socket |
| Audit | `github-token` error rows | — | gatekeeper event stream |
| Remote (fleet-host) | separate TS credential server (`src/host/appToken.ts`, `credServer.ts`) | Pod Identity | later (NetworkPolicy) |

Separately, MCP servers reach workspaces two ways: `claude-fleet-state` runs once in main and serves every workspace with per-workspace scoping (`allowedReadWorkspaces`), while loadouts merge MCP server entries (credentials included) into each workspace's own config, one process per workspace.

Gaps that motivated this: GitHub App tokens can't comment on repos the App isn't installed on; each new cloud would add a third and fourth copy of the sign-in/policy/helper/audit pattern; remote and desktop credential logic are separate implementations.

## Capability shapes

Every integration is a combination of four shapes. A plugin declares which it provides.

1. **Credentials** — short-lived, scoped tokens minted on demand through the ecosystem's own credential hook (git credential helper, `credential_process`, kubeconfig `exec`, …). The workspace holds a token only for the operation's lifetime.
2. **Secrets** — values (API keys, config) delivered at create time or fetched on demand.
3. **Network** — reachability: destinations, routes, connectors. Lands in the gateway's policy.
4. **Tools** — MCP tools and API routes the plugin serves, including wrapped third-party MCP servers.

Shared services every plugin gets from the host: plugin-scoped vault storage, the workspace manifest section `plugins.<id>`, the grant store and access-request queue (D260), audit, fleet events, and UI slots (Settings panel, workspace-form section, banner, rail entry).

## Decisions (proposed)

- **D272 — One plugin interface, first-party, in main first.** A plugin is a TypeScript module in `src/main/plugins/<id>/` implementing `IntegrationPlugin` (below), registered at build time. A plugin may own out-of-process parts (a Rust sidecar, gatekeeper contributions); main stays the control plane. No dynamic loading, no third-party plugins. Rejected for now: out-of-process-only plugins with an RPC host API (sandboxing cost with no third party to sandbox).
- **D273 — Four shapes plus shared services** (above). A plugin is reviewed by the shapes it declares; a new shape needs a design change, not a one-off.
- **D274 — Credentials reach containers only through native hooks and unlisted listener methods.** Generalizes D198/D199: each plugin registers `fleet/<plugin>/<method>` on the per-workspace MCP listener (handled before MCP routing, never in `tools/list`), plus host-written helper files in `<userData>/mcp/<id>/` and env set at create. Credentials never pass through MCP tool results or transcripts.
- **D275 — Policy and asks use the shared grant store.** Plugins describe their resources (repo, role, project/config, destination, MCP tool) and levels; the host owns rules, temporary grants, the popup, deny memory, the countdown list and audit rows. GitHub's `accessRequests.ts` becomes the first implementation of the shared queue; the network gateway's requests use the same one (D260).
- **D276 — Network and API-proxy routes are gateway contributions, not a new proxy; interception is narrow and deferred** (owner accepted 2026-12-27). A plugin contributes destinations and host groups to `cf-gateway` / `fleet-gatekeeper` (D245–D247). Credential-injecting API routes, which need the gateway to terminate TLS, are allowed only under these rules:
  - a **dedicated interception CA**, separate from the app CA, with X.509 name constraints limited to the hosts plugins claim, so a leaked key can't impersonate anything else;
  - only hosts a plugin explicitly claims are intercepted; every other host stays a CONNECT tunnel, untouched;
  - request and response bodies are never logged;
  - built only when a real need appears that minted tokens and MCP tools can't cover (unmodified tools needing an unscopable credential, e.g. the Terraform GitHub provider across orgs, or a high-value static key).

  Ecosystems with a native credential hook (AWS, GCP, Azure, Kubernetes) never need it. Rejected: a separate GitHub proxy service (a second egress path beside the gateway); interception of every host.
- **D277 — MCP gateway: plugins can host MCP servers for workspaces.** Tools reach workspaces through one entry, `claude-fleet-plugins`, namespaced `<plugin>__<tool>`, served over Streamable HTTP at a gateway endpoint (D285) instead of a per-container stdio bridge. Per-workspace tool allowlists, per-tool approval and audit come from D275. Where the upstream runs:
  - **remote servers** (Streamable HTTP, OAuth done on the desktop) are proxied by main, which holds the OAuth token;
  - **local stdio servers run in plugin-owned containers, never as desktop processes** — third-party server code must not run as the user with full disk access. The container is unprivileged, on its own internal network, reached through the gateway, with egress limited to the hosts the plugin declares (D285); credentials come from the plugin's vault scope as container env at create.

  Each server declares a session mode:
  - **per-workspace session** (default) — one upstream session (for local servers, one container) per workspace, nothing a server remembers crosses workspaces;
  - **shared** — one session for all workspaces, only for servers declared stateless;
  - **container-only** — not hostable (filesystem, browser automation, language servers); stays in the workspace as today.
- **D278 — Plugins can depend on plugins.** A plugin asks another for credentials through the host, never directly: Kubernetes needs EKS tokens from AWS, GKE from GCP, AKS from Azure. The dependency is declared in the manifest and the grant check runs on both plugins.
- **D279 — Workspace kinds are declared, remote is explicit.** Each plugin declares `container | local | remote` support per shape. A plugin without remote support refuses remote workspaces with its own message instead of silently diverging. fleet-host support for a plugin is part of that plugin's delivery, not an afterthought.
- **D280 — A shared Rust crate for minting, policy matching and audit records.** Used by gatekeeper's routes (D276) and, in a later phase, by a Rust rewrite of fleet-host's credential server behind its current socket protocol (`docker/host/smoke.test.sh` and `split.test.sh` unchanged as the conformance suite). TypeScript keeps sign-in, refresh, vault and UI.
- **D281 — Migration preserves behavior.** GitHub moves onto the interface first with no user-visible change; AWS second, as the test that the interface is right (if AWS needs special cases, the interface changes before any new plugin). New integrations start only after both.
- **D282 — Loadouts can require plugins** (cross-repo; needs the loadouts side in the same change). `loadout.md` frontmatter gains optional `requires: [{ plugin: <id>, mcp?: <server> }]`. Installing a loadout whose requirement isn't set up shows what's missing instead of merging credentials into `.mcp.json`. Loadouts stop carrying MCP credentials.
- **D285 — The gateway is the plugins' network surface.** Built on the gateway's existing pieces (in progress on `feat/gatekeeper` → `feat/gateway-main` → `feat/gateway-proxy`): per-workspace listeners with identity by arrival network (D249), `appEndpoints` forwarding to the host, `services` published by name, egress policy, and the pluggable ask handler. A plugin can contribute:
  - **Plugin endpoints** — an endpoint the workspace's tools reach at `127.0.0.1:<port>` through the broker's loopback forwarder (D289), which carries it over TLS to the gateway; Envoy forwards it to main or a plugin container over mTLS (D288). Envoy strips any incoming `x-claude-fleet-workspace` header and sets it from the listener, so the endpoint knows the caller without a token; the receiver trusts the header only from the gateway's cert. Uses: GCP metadata emulation (`GCE_METADATA_HOST`), Azure managed identity (`IDENTITY_ENDPOINT` + `IDENTITY_HEADER`), AWS container credentials (`AWS_CONTAINER_CREDENTIALS_FULL_URI`, which the AWS SDKs accept over plain HTTP only on loopback, hence D289), the `claude-fleet-plugins` MCP endpoint (D277).
  - **Plugin containers** — unprivileged, app-owned containers (D277's local MCP servers, future sidecars) on a plugin network the gateway joins; published to a workspace as gateway services only when the workspace has a grant, and never able to reach the workspace (D256 rules).
  - **Destinations and host groups** — named resources added to workspace policy (Twingate resources, the Terraform group).
  - **Plugin egress** — each plugin declares the hosts it needs (`api.linear.app`, `api.doppler.com`, …); its containers get exactly that allowlist, audited like workspace egress.
  - **Asks** — network-shaped requests use the gateway's ask flow; the D275 queue is its handler, so one popup serves both.
- **D286 — Azure scopes through assumable identities, not user tokens** (owner, 2026-12-27). Settings → Integrations → Azure holds a catalog of narrower identities (service principals or user-assigned managed identities with federated credentials for the app), picked per workspace like AWS roles (D196). The desktop signs in once and exchanges for the chosen identity's token; a workspace never gets a token carrying the user's own RBAC. The identities are created outside the app, as D197 does for IAM. No "act as me" mode.
- **D287 — Plugins require the workspace to be behind the gateway** (owner, 2026-12-27). A container workspace not on `ws-<id>` gets no plugin shape; it shows the existing recreate banner (the one that offers pending vault env, D200) with the reason "<plugin> needs this workspace behind the network gateway", and the plugin's listener methods, endpoints and tools refuse with `claude-fleet: recreate this workspace to use <plugin>.` until it is recreated. There is no fallback path. Consequence: once GitHub and AWS move onto the interface, their credential channel can move from listener methods (D274) to plugin endpoints (D285); whether to is decided in their migration PRs.
- **D288 — The internal plane is HTTPS with mTLS on every hop** (owner, 2026-12-27). Gateway ↔ plugin, gateway ↔ desktop and plugin ↔ desktop are always HTTPS with mutual TLS, terminated and originated by Envoy where the gateway is involved; plaintext never crosses a network between fleet components. That plane is ours; how a plugin works externally (its upstream service, protocol, SDK) is the plugin's business.
  - **Certificates** come from the gateway CA (`<userData>/gateway/ca/`, already used for the control socket and the broker SNI listener): one client/server cert per plugin (SAN `<plugin>.plugin.fleet`) and per plugin container, and the app's existing client cert. Renewed on the gateway's schedule (within 30 days of expiry). The D276 interception CA stays separate.
  - **Identity:** a plugin trusts `x-claude-fleet-workspace` only on a connection whose peer cert is the gateway's, so the header can't be forged by anything that reaches the plugin some other way (replaces D285's reliance on the host port being unreachable).
  - **A component that can only speak plain HTTP** stays inside the plugin's own process or container, behind the plugin's TLS termination (the plugin takes HTTPS and emits HTTP to it). Example: an off-the-shelf MCP server in a plugin container listens on loopback; the container's TLS front end is what the gateway connects to.
  - **The workspace-facing leg** is encrypted too (D289): a tool that needs plain HTTP (GCP metadata, Azure managed identity, AWS container credentials) speaks it only to loopback inside its own container.
  - Only HTTP(S) is carried: no TCP or UDP plugin endpoints, no PROXY protocol, no per-workspace ports.
- **D289 — A loopback forwarder in the broker encrypts the workspace leg** (owner, 2026-12-27). The broker (PID 1 in every runner container) listens on `127.0.0.1:<port>` for each plugin endpoint the workspace is granted and forwards each connection over TLS to the gateway's listener on `ws-<id>`, so plaintext never leaves the container's loopback.
  - **Config** comes from the desktop over the existing broker channel: `{ port, gatewayPort, plugin }` mappings, applied live (a grant or plugin change adds or removes listeners without a restart). The env each plugin needs (`GCE_METADATA_HOST=127.0.0.1:<port>`, `IDENTITY_ENDPOINT=http://127.0.0.1:<port>/…`, `AWS_CONTAINER_CREDENTIALS_FULL_URI=http://127.0.0.1:<port>/…`, the MCP entry's URL) is set at create from stable per-plugin ports, so a later grant doesn't need a recreate.
  - **Trust:** the forwarder verifies the gateway's server cert against the gateway CA, shipped as a file in `/fleet/mcp`; the container's system trust store is untouched. No workspace client cert: identity stays the arrival network (D249), and a key stored in the workspace would be readable by every process in it.
  - **Why the broker:** it is already running, supervised and reachable from the desktop in every runner container. Rejected: an Envoy per workspace (memory × N, as D246), a separate forwarder binary (needs its own start and supervision).
  - **Cost:** a runner image update. The owner accepts this as defense in depth: `ws-<id>` holds only the workspace and the gateway, so the leg had no eavesdropper today; the value is no exceptions to "encrypted between components", and AWS joining the plugin-endpoint pattern.
- **D283 — Plugins declare a settings schema; the host renders it** (owner, 2026-12-27). Each plugin declares typed settings (`boolean`, `enum`, `integer` with min/max, `string` with a pattern, `duration`), each with a default, a label, help text and a scope: **global** (Settings → Integrations → `<plugin>`, stored under `config.json` `plugins.<id>`), **per workspace** (Edit workspace → `<plugin>`, stored in the manifest `plugins.<id>`), or **both** (a workspace value overrides the global one; the form shows "Using the global value: …" until overridden). The host renders the form, validates in main and the renderer from the same schema, and passes the plugin resolved values. Custom panels (D272 `ui`) stay for what a schema can't express (sign-in flows, catalogs, rule editors). Secrets are never schema settings; they go through the plugin's vault scope.
- **D284 — `github_comment`, the first plugin-style tool, ships ahead of the interface** (owner, 2026-12-27). Built in `src/main/github/` on the D275/D283 shapes so phase 2 moves it, not rewrites it.
  - **Tool:** `github_comment({ repo, number, body })` → `{ url }` on `claude-fleet-state` as a host-mediated tool (like `request_github_access`); moves to `claude-fleet-plugins` with D277. Issue and PR conversation comments (one endpoint). Review (line) comments, edits and deletes are later. Container workspaces only (D209).
  - **Credential: the App sign-in first, a commenting token second.** When the App can reach the repo, the comment uses the user's token scoped to that repo, as today. Otherwise a classic `public_repo` PAT from Settings → Account → GitHub → **Commenting token**, stored in its own vault key (not the root `GITHUB_TOKEN`, which signs the desktop in and would outrank the App sign-in). Neither ever reaches the container.
  - **Approval is configurable** (D283 settings, global and per workspace), separately for **your repos** (owners you belong to) and **other repos**: *each comment* or *per repo for a duration* (15 min / 1 h / 3 h / 8 h / 1 day). Defaults: other repos = each comment; your repos = per repo for a duration. *Never* (refuse) is also offered.
  - **The popup shows the comment rendered as GitHub-flavored Markdown** with `MarkdownRender` (GFM, raw HTML dropped, http(s) links only, images shown as `[alt]` and never fetched, so a remote image can't track or leak on display), a **Raw** toggle showing the exact text that will be posted, the target (`owner/repo#number` and the issue/PR title), the workspace and tab, and the agent's reason when given. Approve / Deny; per-repo mode adds the duration picker.
  - **Rate cap**, a D283 setting (global and per workspace): comments per workspace per hour, default 20, 1–500. Over the cap the tool refuses with `claude-fleet: this workspace reached its comment limit (<n>/hour). Change it under Edit workspace → GitHub.`
  - **Attribution footer** setting, off by default: when on, appends `\n\n---\n<sub>Posted from claude-fleet workspace <name></sub>` (shown in the popup preview).
  - **Audit:** every post, refusal and error with workspace, tab, repo, number, credential used (App or token), and the comment URL.

## Interface sketch

```ts
interface IntegrationPlugin {
  manifest: {
    id: string;                       // 'github', 'aws', 'doppler', …
    shapes: Array<'credentials' | 'secrets' | 'network' | 'tools'>;
    kinds: Partial<Record<'container' | 'local' | 'remote', Shape[]>>;
    dependsOn?: string[];             // D278
    vaultScopes: string[];            // plugin-prefixed, host-only
    settings?: SettingsSchema;        // D283: typed, scoped global | workspace | both
  };
  activate(host: PluginHost): PluginContributions;
}

interface PluginHost {
  vault(scope: string): ScopedVault;
  workspace(id: string): { manifest: PluginManifestSection; kind: WorkspaceKind };
  settings(workspaceId?: string): ResolvedSettings;           // D283: workspace value over global over default
  grants: GrantStore;                 // rules, temporary grants, check(resource, level)
  requests: AccessRequestQueue;       // popup, deny memory, waits
  audit(event: AuditEvent): void;
  credentialsFrom(plugin: string, req: unknown): Promise<unknown>;   // D278
  events: FleetEvents;
}

interface PluginContributions {
  listenerMethods?: Record<string, ListenerHandler>;          // D274, unlisted
  containerFiles?(ws: string): Promise<Record<string, string>>; // into <userData>/mcp/<id>/
  containerEnv?(ws: string): Promise<Record<string, string>>;
  gateway?: { destinations?(ws: string): Destination[]; routes?: ApiRoute[] };  // D276
  mcp?: HostedMcpServer[];                                     // D277
  ui?: { settings?: PanelId; workspaceForm?: PanelId; banner?: BannerSpec; rail?: RailSpec };
  onRevoke?(ws: string, grant: Grant): Promise<void>;
}
```

Renderer panels stay ordinary React components, registered by id; IPC stays typed channels namespaced `plugin:<id>:…`.

## How each integration fits

| Integration | Shapes | Into the workspace | Scoping unit | Notes / risk |
|---|---|---|---|---|
| **GitHub** | credentials, tools, network | git helper + `gh` wrapper (today); comments via the host-side `github_comment` tool (D284) | repo + level | Reference implementation. Comments use a classic PAT on the desktop only. |
| **AWS** | credentials | `credential_process` (today); container credentials at a loopback plugin endpoint (D289) is open to its migration PR (D287) | role from catalog | Validation plugin (D281). No revocation of issued creds (D206). |
| **GCP** | credentials | metadata emulation at a plugin endpoint (`GCE_METADATA_HOST=127.0.0.1:<port>`, D285, D289) or `external_account` executable source | service account from a catalog, via impersonation (`iamcredentials.generateAccessToken`) | Mirrors AWS chained roles. Metadata emulation covers most client libraries; pick in the plugin's design. |
| **Azure** | credentials | managed-identity emulation at a plugin endpoint (`IDENTITY_ENDPOINT` + `IDENTITY_HEADER`, D285, D289) | assumable identity from a catalog (D286) | User tokens carry the user's full RBAC, so workspaces only ever get a catalog identity's token. |
| **Kubernetes** | credentials | kubeconfig `exec` plugin → helper | cluster + identity | Depends on AWS/GCP/Azure (D278) for managed clusters; OIDC/static for others. |
| **Doppler** | secrets | `fleet-secrets run -- <cmd>` helper (fetch via listener, exec with env, nothing on disk); create-time env as an opt-in | project/config | Secret values never go through MCP. Create-time mode goes stale and needs recreate; on-demand is the default. |
| **Twingate** | network | gateway destinations / host groups | resource (from the Twingate API) | v1: relies on the host's Twingate client (corporate routes are already the gateway's "local" category, D251); the plugin names and groups the resources. A per-workspace connector needs `NET_ADMIN` and is out of scope. |
| **Terraform** | credentials, network, secrets | provider credentials through the cloud plugins' hooks (AWS `credential_process`, GCP ADC, azurerm MSI/OIDC endpoint, Kubernetes/Helm `exec`); GitHub-sourced modules through the existing credential helper (`git::https://…` sources; public repos clone anonymously); static-key providers via `fleet-secrets run -- terraform …` | per plugin | `init` needs gateway policy for registry.terraform.io, releases.hashicorp.com, github.com, objects/release-assets.githubusercontent.com: a built-in **Terraform host group**. Gaps: the GitHub provider needs a multi-repo token minted for the run (try before interception); private registries need `TF_TOKEN_<host>`; SSH and tarball module sources bypass the helper. |
| **Hosted MCP (e.g. Linear)** | tools | `claude-fleet-plugins` tools | tool allowlist per workspace | OAuth once on the desktop; per-workspace session. |
| **Local stdio MCP (stateless API client)** | tools | same, upstream in a plugin container (D277, D285) | same | Egress limited to the plugin's declared hosts. `shared` only if declared stateless. |

## Security

- **Root secrets stay on the desktop.** Plugin vault scopes are host-only like `identity:*`; no IPC returns them.
- **Workspaces get short-lived, scoped credentials or proxied calls**, never the plugin's credential. Where a credential can't be scoped (a classic PAT, an Azure user token), the plugin must either use a narrower identity or keep the credential on the desktop behind a host-side tool, or a gateway route once D276's bar is met.
- **Identity of the caller** comes from the channel (per-workspace listener, gateway arrival network, D249), never from a request body.
- **Encrypted everywhere between components:** gateway, plugins and the desktop talk HTTPS with mTLS only (D288); the identity header is trusted only from the gateway's cert.
- **Cross-workspace isolation for hosted MCP** is the default (per-workspace sessions). `shared` mode is an explicit, reviewed declaration.
- **Prompt-injection boundary:** tool results from hosted MCP servers are untrusted content; credentials and secrets never travel as tool results (D274).
- **Revocation** is the host's job: grant removal stops new issuance immediately; plugins implement `onRevoke` where the ecosystem supports revoking issued tokens (GitHub yes, STS no).
- **Audit** attributes every issuance, refusal, proxied call and tool call to a workspace and tab. Upstream services see one user; the audit log is the only per-workspace record, so it must not be best-effort.

## Delivery (separate PRs)

0. **`github_comment`** (D284), with the settings schema renderer (D283) it needs. Independent of the gateway.
1. **Interface + shared services in main:** `IntegrationPlugin`, `PluginHost`, grant store and access-request queue extracted from `github/accessRequests.ts`, audit sink. No behavior change.
2. **GitHub onto the interface** (D281), unchanged behavior.
3. **AWS onto the interface** — the validation step; fix the interface if it needs special cases.
4. **Shared Rust crate and gateway host groups** (needs the gateway's delivery steps 1–2): minting, policy matching and audit records (D280); plugin-contributed destinations and host groups, starting with a Terraform group; mTLS certs per plugin (D288); the broker's loopback forwarder (D289) in the runner image. Interception routes (D276) only when a need meets its bar.
5. **MCP gateway** (D277): `claude-fleet-plugins` entry, hosting modes, one hosted remote server and one stdio server as reference.
6. **Loadout `requires`** (D282) in both repos.
7. **fleet-host credential server on the Rust crate** (D280).
8. New integrations, each with its own short design against this interface: GCP, Kubernetes, Doppler, Azure, Twingate.

## Open questions

Each has options and a recommendation; none is decided.

1. **When an interception route needs to allow only some GraphQL writes, how does gatekeeper decide?** Only matters once a D276 route exists; `gh` sends most writes as GraphQL to one endpoint.
   - (a) Allow REST only on intercepted routes; GraphQL calls get a 403 explaining which REST call to use.
   - (b) Parse each GraphQL document and allow named mutations (e.g. `addComment`) per route.
   - (c) Allow GraphQL wholesale on a route whose credential is already narrow.
   - *Recommendation:* (a) for the first route, (b) if a real tool needs GraphQL writes.
2. **Which plugins must support remote (fleet-host) workspaces when they ship?**
   - (a) None at first; every plugin declares remote unsupported and refuses with its own message (D279).
   - (b) GitHub and AWS only, since remote already has equivalents (`fleet-host-cred`, Pod Identity).
   - (c) All, each plugin's delivery includes its fleet-host side.
   - *Recommendation:* (b): migrate the two that remote already covers, so the interface is proven on both sides early; others start as (a).
3. **Should hosted MCP servers appear in a workspace as one MCP entry or one entry per server?**
   - (a) One `claude-fleet-plugins` entry, tools namespaced `<plugin>__<tool>`: one endpoint, one place for policy.
   - (b) One entry per hosted server (`linear`, `sentry`, …): Claude's tool list and `/mcp` read naturally; more endpoints.
   - *Recommendation:* (b), all served by the same gateway endpoint under different paths, so policy stays in one place either way.
4. **What do plugins do for local workspaces?** They run on the host, so they can't be behind the gateway or be recreated into it (network gateway D261), and D287 leaves no fallback.
   - (a) Plugins don't support local workspaces; the workspace form says so per plugin.
   - (b) A plugin may opt in to local workspaces through listener methods (D274) only, with a warning that local isn't a boundary (as D195 says for AWS).
   - *Recommendation:* (a). Local workspaces already run as you, so a plugin there protects nothing the user's own credentials don't already expose.

## Out of scope

- Third-party plugins, dynamic loading, plugin signing or a plugin marketplace.
- A Twingate client or any `NET_ADMIN` component inside workspaces.
- Rewriting the desktop app or its main process in another language.
- Moving git push/fetch onto the proxy; per-operation minted tokens (D208) stay.
