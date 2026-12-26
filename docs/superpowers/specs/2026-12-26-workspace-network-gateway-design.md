# Workspace network gateway and on-demand network access — design

Status: direction approved by the owner (Troy) 2026-12-26. Decisions D245–D262.
Mockup: https://claude.ai/code/artifact/6eb1feac-aaa4-4c03-94ee-9a3cf759b16b
Builds on: `2026-12-24-workspace-docker-shell-browser-design.md` (networks, Docker proxy, browser), `2026-12-25-windows-docker-proxy-design.md`. Shares the request/grant/audit components with GitHub access requests (`/shared/access-requests/README.md`).

## Goal

- A workspace container, and every container it launches, reaches nothing on the user's machine, LAN or corporate network unless the user allows it.
- Launched containers expose no attack surface to the workspace that launched them.
- Internet access is a policy: allowed, asked for, or denied, separately for the workspace and for the containers it launches.
- Anything outside policy can be requested on demand, the same way as GitHub repos: a popup with duration and scope, a countdown list in the form, audit rows.
- **Policy and grant changes never need a container restart.**
- New code is Rust where it runs per connection; one shared gateway, not one per workspace.

## Today (measured 2026-12-26)

From a workspace container on Windows/Docker Desktop (connect-only probes):

| Destination | Reachable |
|---|---|
| `host.docker.internal:7071` (app MCP, bound to Windows 127.0.0.1) | yes — host loopback services are reachable |
| `host.docker.internal:445` (SMB), `:135` (RPC) | yes |
| `10.0.20.10:11434` (corporate, via Twingate) | yes |
| `192.168.1.1:80` (home router) | yes |

The Windows broker listens on `0.0.0.0:7070` with no auth (fixed separately: per-workspace token, `fix/broker-tcp-auth`). Launched containers share `fleet-<id>` and compose networks with the workspace (D226), so they can reach every port the workspace listens on.

## Spike results (Docker Desktop 29.10.2, Windows, 2026-12-26)

A container on a Docker `internal` network: no default route; `host.docker.internal` (7071, 445), the Docker Desktop host IP `192.168.65.254`, the network's own gateway `.1` (445, 53), Twingate corporate, home LAN and the internet are all blocked. Embedded DNS returns no external answers; direct DNS is unreachable. A peer on the same network is reachable by name. Through an Envoy container attached to the internal network and an ordinary bridge: allowed destination 200; others refused; direct (no proxy) refused.

Envoy 1.40.2 (run in-container): file-watched LDS/CDS replaced atomically applies live (same pid, `lds.update_success` increments). The gRPC external-authorization filter holds HTTP requests and CONNECT tunnels while the authorization service waits, then allows or denies. The HTTP flavour of ext_authz fails for CONNECT (re-sends the CONNECT method to the auth service → 503), so gRPC is required.

## Decisions

- **D245 — Envoy is the data plane; the app is the control plane.** Rejected: Istio/Linkerd (Kubernetes-only; sidecars need `NET_ADMIN`), Kuma/Consul universal mode (own control-plane servers; transparent mode needs `NET_ADMIN`; no "ask" step), Cilium/eBPF (privileged), Squid/Smokescreen (egress only; no ingress, no mTLS), Docker Desktop air-gapped containers (one global admin policy, Business tier).
- **D246 — One shared gateway container**, `cf-gateway`, app-managed, unprivileged (no capabilities beyond Docker's default, read-only root, runs as non-root). It joins every workspace's networks and an `fleet-egress` bridge. Footprint: one Envoy (~40 MB) for the whole fleet. Rejected: a gateway per workspace (memory × N).
- **D247 — `fleet-gatekeeper`, a Rust sidecar in the gateway image.** It serves Envoy's gRPC ext_authz, the filtering DNS resolver (D252), compiles policy into Envoy config (D250), and streams audit events to the app. Allow/deny from its policy cache is local; only "ask" goes to the app. The gateway image is built `FROM envoyproxy/envoy` (pinned) plus the gatekeeper binary, published with the runner images.
- **D248 — Every container is on internal networks only.** A workspace gets `ws-<id>` (internal, replacing `fleet-<id>` as its only network). Its launched containers get `back-<id>` (internal) plus any compose networks (internal, D226's auto-attach of the workspace is removed). Subnets come from the fleet pool (#706).
- **D249 — Identity is the network a connection arrives on.** The gateway has one address per attached network; Envoy listeners bind per address, so a connection on the gateway's `ws-<id>` address is "workspace `<id>`" and on `back-<id>` is "containers of `<id>`". No headers or tokens to forge; containers can't pick their network (the Docker proxy refuses it, D227/D256).
- **D250 — No restarts for policy changes.** Containers carry only the gateway's address (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, set at create). Grants, category switches and expiries change gatekeeper's cache and, where Envoy needs it, route config swapped atomically (RDS file per listener; route-only updates don't drain listeners). Expiry and revocation drain that grant's open connections. New workspaces add listeners via LDS. The one recreate is moving an existing workspace behind the gateway.
- **D251 — Policy model.** Per workspace, two subjects: *workspace* and *launched containers*. Each has categories: **Internet** (public unicast addresses) Allow/Ask/Deny — workspace default Allow, containers default Ask; **Your computer and local network** (host, RFC 1918, ULA, CGNAT, link-local, Twingate routes) Ask/Deny — default Deny for both; **claude-fleet endpoints** always (D255); **other workspaces** never. Allowed destinations are patterns: `host:port`, `*.domain`, CIDR (`10.0.20.0/24`), optionally restricted to a subject. Configured model endpoints are added automatically.
- **D252 — DNS through gatekeeper.** Envoy's dynamic forward proxy resolves through gatekeeper's resolver (`typed_dns_resolver_config` → c-ares at gatekeeper's address). It refuses answers in private or host ranges unless a grant covers that address, closing DNS rebinding (an allowed name resolving to `192.168.x`). Containers keep Docker's embedded DNS for peer names; external names never resolve inside internal networks (spike), so names only reach the outside through the proxy.
- **D253 — On-demand requests.** An unknown destination in an *Ask* category is held by ext_authz up to 120 s while the app shows the request. One popup per (subject, destination) while pending; later connections join it. Deny is remembered 10 min. Timeout → 403 with `claude-fleet: no answer for <dest>; ask again or use request_network_access`. Popup: duration 15 min / 1 h / 3 h / 8 h / 1 day / Forever (Forever disabled for local/corporate destinations), scope (exact `host:port`, a known host group, or the whole category where allowed), the agent's reason when it asked ahead, else "None given".
- **D254 — `request_network_access` MCP tool.** `{ destination, for: 'workspace' | 'containers', reason }` → `{ granted, expiresAt? }`, same handler shape as `request_github_access`. Read-only fleet-state MCP stays read-only otherwise; this is a host-mediated request, like the GitHub one.
- **D255 — claude-fleet endpoints are gateway-forwarded, nothing else on the host.** The gateway exposes, on each `ws-<id>` address, only the app's own host ports (Windows: MCP `7071`, Docker proxy `7072`) and forwards them to `host.docker.internal`. Container env points at `cf-gateway:<port>`. Linux/macOS keep Unix-socket mounts and need no forwarding.
- **D256 — Launched containers can't reach the workspace.** The workspace is not on `back-<id>` or compose networks. The gateway joins `ws-<id>` with network aliases for each launched service (`app`, `postgres`, …) and forwards workspace → service on declared/exposed ports only (TCP listeners). Alias changes reconnect the gateway on that network (live, no workspace restart). The Docker proxy refuses attaching anything to `ws-<id>` or the gateway, exec/cp/inspect into the gateway, and joining the workspace to `back-<id>`.
- **D257 — Windows broker through the gateway.** Docker doesn't publish ports for containers on internal networks only. The gateway publishes one loopback port (`127.0.0.1:7073`) with TLS; the host's `BrokerClient` connects with SNI `<id>.broker.fleet`; Envoy terminates TLS (app CA, as in the Windows Docker transport) and forwards to `<workspace>:7070` on `ws-<id>`, where the broker token (fix/broker-tcp-auth) still applies. Port-forward preview rides the broker as today.
- **D258 — Direct-network escape hatch, live.** A workspace setting "Network: filtered (default) / direct" attaches or detaches the workspace container to `fleet-egress` with `docker network connect/disconnect` — no restart. Direct gives full egress for tools that ignore proxy settings; the form warns it bypasses the gateway.
- **D259 — In-app browser.** Phase 1 unchanged (broker `DIAL {host}` with its own address policy). Phase 2 routes browser traffic through the gateway as the workspace subject, so one policy and one audit stream cover it.
- **D260 — Shared access-request components** with GitHub access requests: request queue in main, popup (with a caution variant), grant store with expiry hooks, audit rows, countdown list. Owned by whichever lands first; the other adopts it.
- **D261 — Container workspaces on the local Docker backend only.** Local (native/WSL) workspaces run on the host and can't be isolated this way; the form says so. Remote/EKS workspaces map the same policy vocabulary onto Kubernetes NetworkPolicy and Istio egress later (separate design).
- **D262 — Proxy-aware egress only.** Clients that ignore `HTTPS_PROXY` (raw sockets, SSH, QUIC/HTTP3, UDP) have no route and are blocked, not prompted. Browsers fall back from QUIC to TCP. git over SSH must use HTTPS (already true with the GitHub credential helper).

## Architecture

```
            ws-<id> (internal)                    cf-gateway (Envoy + fleet-gatekeeper)          fleet-egress (bridge)
 workspace ───────────────► listener ws-<id> ──┐  policy cache · ext_authz · DNS filter    ┌──► internet (public only)
 (Claude, shell)  HTTPS_PROXY=cf-gateway:3128   ├─ app endpoints :7071/:7072 ─────────────────┼──► host.docker.internal (those ports only)
                  app:3000 ──► alias on ws-<id> ┘  service forwards ──► back-<id>              └──✕ host, LAN, corporate, other workspaces
            back-<id> (internal)                    ▲                                          
 launched ─────────────────► listener back-<id> ───┘ (no route back to the workspace)
 app, postgres     HTTPS_PROXY=cf-gateway:3128
                                                     │ ask ─► app main: request queue → popup → grant store → policy push
 host BrokerClient ── 127.0.0.1:7073 TLS, SNI <id>.broker.fleet ──► gateway ──► workspace:7070 (Windows)
```

## Components

- **`docker/gateway/`** — `Dockerfile` (`FROM envoyproxy/envoy:<pinned>`, adds `fleet-gatekeeper`), bootstrap config, published as `…/claude-fleet/gateway`. Pin in `docker/versions.yaml`.
- **`gatekeeper/`** (Rust crate) — gRPC `envoy.service.auth.v3.Authorization/Check` (tonic), DNS resolver (hickory-dns), policy compiler writing LDS/CDS/RDS files atomically, control socket to the app (mTLS over the gateway's published control port, app CA), audit event stream. Unit tests for policy matching, address classification (shared table with the broker's `dialpolicy`), DNS filtering, config generation.
- **Main** — `src/main/gateway/`: gateway lifecycle (ensure image, create, attach/detach networks, restart on crash with state replay), policy store (manifest fields + grants), request handling via the shared access-request queue, IPC. Docker proxy changes for D248/D256.
- **Renderer** — Network access section in the workspace form; popup (shared component, caution variant); grants list with countdown; recreate prompt for moving behind the gateway.

## Data model

- Manifest: `network?: { mode: 'filtered' | 'direct', workspace: { internet: 'allow'|'ask'|'deny', local: 'ask'|'deny' }, containers: { internet, local }, allow: [{ pattern, subject?: 'workspace'|'containers', note? }] }`.
- Grants (shared store): `{ kind: 'network', workspaceId, subject, pattern, expiresAt | null, grantedBy }`.
- Container env: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (peer names, `.internal`, `localhost`), MCP/Docker endpoints → `cf-gateway:<port>` on Windows.
- Labels: networks `claude-fleet.owner=<id>`, `claude-fleet.role=ws|back|egress`; gateway `claude-fleet.role=gateway` (app-owned; the Docker proxy refuses it).

## Security

- Enforcement is Docker's internal networks (no route) plus one gateway that only forwards what policy allows. No container gets capabilities; the gateway runs unprivileged.
- The gateway is the one component with a route to the host and LAN; its egress is constrained by gatekeeper (address classification + DNS filtering) and it's app-owned (no workspace control).
- Identity by arrival network (D249); the Docker proxy prevents network spoofing.
- Residual: a compromised gateway image bypasses policy (pinned, published with runner images); proxy-ignoring traffic is blocked rather than prompted (D262).

## Testing

- gatekeeper: `cargo test` (policy, classification, DNS, config golden files).
- Integration (Linux CI, real Docker): internal networks + gateway; workspace stand-in reaches only allowed destinations; launched container can't reach the workspace; policy change applies live (same container ids, no restarts); ask flow holds then allows/denies via a test approver; DNS rebinding refused.
- Docker Desktop (Troy): rerun the spike script against the real gateway image; Windows broker via SNI.
- e2e (mock): form section, popup, countdown.

## Delivery (separate PRs)

1. gatekeeper crate + gateway image + CI publish.
2. Main: gateway lifecycle, internal networks, env, app-endpoint forwarding, Windows broker via SNI, recreate prompt.
3. Docker proxy: D248/D256 (back networks, service aliases, no workspace attach, gateway protection).
4. Policy + on-demand requests: shared queue/popup/grants (with the GitHub access work), `request_network_access`, form section.
5. Browser through the gateway (D259 phase 2).

## Open questions

- Native Linux Docker: confirm internal-network behaviour matches Docker Desktop (CI integration test covers it).
- IPv6: internal networks are IPv4-only today; confirm no IPv6 route leaks on hosts with IPv6 enabled.
- Gateway crash: connections drop; the app restarts it and replays state. Acceptable for v1?
- Known host groups for the popup's scope (package registries, GitHub, Anthropic API): ship a small built-in list, user-editable later.
