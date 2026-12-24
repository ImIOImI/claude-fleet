# Workspace Docker, shell and browser — design

Status: direction approved by the owner (Troy) 2026-12-24. Decisions D219–D236.
Mockups: https://claude.ai/code/artifact/1aa0bd49-d92c-439b-897a-6134d57b979c

## Goal

From a container workspace, build and run the app under development in containers (`docker build`, `docker compose up`, Testcontainers) and run E2E tests against it, then look at it, all without any privileged container. Plus two UI pieces that make that loop usable:

- a **container shell** tab (bash in the workspace container, not a Claude session);
- an **in-app browser** tab that reaches only what the workspace can reach;
- any tab can be **popped out** into its own window.

## Today

- Workspace containers run as the host user with no capabilities (`CapEff 0`) and Docker's default seccomp profile, which blocks user namespaces (`unshare -U` → `EPERM`, verified in a workspace). Nothing container-like can run inside one.
- The Docker socket is never mounted into a container (§9). `validateExtraMounts` refuses the socket folder and `~/.docker`.
- Containers are created with no network config (`src/main/docker.ts`), so every workspace sits on Docker's default bridge and can reach every other workspace's ports by IP.
- The broker runs only `ClaudeExec` (`claude`) for PTY sessions (`broker/internal/session/manager.go`); script sessions have no PTY.
- Previews leave the app: `ports:open` binds an unauthenticated `127.0.0.1:0` `PortForward` and calls `shell.openExternal`. The broker's `DIAL` reaches `127.0.0.1:<port>` in its own container only.

## Decisions

- **D219 — No privileged containers.** Rejected: docker-in-docker (privileged), a privileged dind sidecar, mounting the host socket. Sysbox would work but needs Docker Business (ECI) on Docker Desktop; it stays a possible later runtime, not a dependency.
- **D220 — A Docker API proxy in main, per workspace.** The workspace gets a Docker endpoint served by main. Main forwards to the host daemon only what a deny-by-default policy allows (below). The real socket is never exposed. Rejected: rootless Podman in the workspace (needs a seccomp profile that allows user namespaces, unmasked `/proc`, `/dev/fuse`; weakens hardening for every such workspace and still needs a spike on Docker Desktop).
- **D221 — Opt-in per workspace.** Manifest `docker: { enabled: boolean }`, default off, toggled in the workspace form ("Docker access"). Turning it on or off is a container-level change (recreate prompt), because the endpoint env and mount are set at create.
- **D222 — Ownership by label.** Every container, network and volume created through the proxy gets `claude-fleet.owner=<workspace id>`. The proxy lets a workspace see, inspect, exec into, connect to or remove only objects it owns. Images built or pulled through the proxy are recorded per workspace in main; only those can be removed, and never a runner image.
- **D223 — Transport.** Linux/macOS: a Unix socket at `<userData>/state/<id>/docker/docker.sock`, mounted at `/run/fleet-docker`, with `DOCKER_HOST=unix:///run/fleet-docker/docker.sock`. Windows: the same transport as the MCP listener (§11): loopback TCP reached from the container through `host.docker.internal`, authenticated per workspace. Docker clients can't send a bearer token, so the Windows listener uses mutual TLS with a per-workspace client certificate written to `<userData>/state/<id>/docker/` and `DOCKER_TLS_VERIFY=1` / `DOCKER_CERT_PATH`.
- **D224 — One private network per workspace.** Main creates `fleet-<id>` (label-owned by the workspace) and attaches the workspace container to it. New containers get it in `NetworkingConfig` at create; existing ones get `network.connect` live, then join it at create on their next recreate.
- **D225 — Off the default bridge.** Once on `fleet-<id>`, container workspaces are created without the default bridge, so workspaces can no longer reach each other by IP. Egress and `host.docker.internal` keep working. Ships as its own PR because it changes existing behavior.
- **D226 — Launched containers stay on owned networks.** Containers created through the proxy default to `fleet-<id>`. A compose project's networks are allowed because they get the owner label, and the proxy connects the workspace container to each owned network on create, so compose service names resolve from the workspace.
- **D227 — No host port publishing.** `PortBindings` and `PublishAllPorts` are dropped and the create response carries a `Warnings` entry: "claude-fleet does not publish ports; reach this container by name from the workspace (e.g. http://app:3000)". Dropping instead of refusing keeps ordinary compose files working.
- **D228 — No host bind mounts in v1.** Bind mounts are refused; images `COPY` their source. Translating `/workspace/...` sources to the host path is an open question because of symlink races.
- **D229 — In-app browser.** A sandboxed `WebContentsView` per browser tab: no preload, no Node, `sandbox: true`, a persistent partition `persist:ws-<id>` per workspace (cleared on workspace delete), every permission request denied, `window.open` becomes a new browser tab in the same workspace, and non-`http(s)` navigation is blocked. "Open externally" keeps today's `PortForward` path as an explicit choice.
- **D230 — Browser transport: an authenticated loopback proxy.** Each workspace partition gets `session.setProxy` pointing at a main-process HTTP proxy on `127.0.0.1:0`. It accepts only requests carrying a random per-workspace `Proxy-Authorization` that main supplies through the `login` event. Rejected: `protocol.handle` interception (doesn't carry WebSockets, so HMR breaks). Unlike today's `PortForward`, no other local process can use it.
- **D231 — The browser egresses from the workspace container.** The proxy sends every connection over the broker: `DIAL {channel, host, port, allow}`. `host` is `localhost`, a name or an IP. The broker resolves it inside the container and dials only if the address is loopback, inside one of the `allow` CIDRs (the subnets of the workspace's owned networks, computed by main), or public. It refuses the Docker gateway and `host.docker.internal`, other private ranges, and link-local (`169.254.0.0/16`, `fe80::/10`). `DIAL {port}` without `host` keeps today's meaning. Needs a runner image republish; old brokers fail the new form, and the tab shows "recreate the workspace to use the browser".
- **D232 — Shell tabs.** `CREATE {shell: true}` starts `bash -l` (or `$SHELL` when set) in a PTY as the container user in `/workspace`. A shell tab is a broker session like a Claude tab: it survives detach and app restart and comes back as a tab. It is never mapped to a transcript and never counts toward cost or history. Ends when the shell exits.
- **D233 — The `+` menu.** The `+` in the top rail becomes a split button: click opens a Claude session (unchanged), the caret opens New Claude session / New shell / New browser tab. Tabs show a kind glyph: `$` for a shell and a globe for a browser. "open" in the Serving rail and "Open preview" in the toast open (or focus) a browser tab instead of the system browser.
- **D234 — Pop any tab out.** Drag a tab out of the top rail, or ⋮ → Open in new window. A popped-out window holds tabs from one workspace only, carries the workspace's name and colour, and has its own tab strip and `+` menu. Drag tabs between a window and the main top rail; ⇲ Back to main returns them. Closing the window returns its tabs; nothing is killed.
- **D235 — Main owns tab placement.** Main keeps `tabId → windowId` and routes each PTY's `OUTPUT` to the owning window only. Moving a tab detaches and reattaches its view (broker sessions replay scrollback; a browser tab moves its `WebContentsView` to the new window). The chip shows "N in a window", side-rail rows show ⧉ window and focus it on click. `list_tabs` aggregates across windows.
- **D236 — Scope.** Container workspaces only. Local workspaces already have a host shell and run servers on the host. Remote workspaces need a separate design (privileged pods aren't available and the host would need the proxy).

## Architecture

```
 workspace container                   main (Electron)                          host Docker daemon
 docker / compose / testcontainers
   DOCKER_HOST ── unix sock (mTLS tcp on Windows) ──► DockerProxy(ws)  ── policy ok ──► /var/run/docker.sock
                                                       · parse + rewrite create bodies
                                                       · label-scope every object
 broker ◄── DIAL{host,port,allow} ─────────────────── BrowserProxy(ws) ◄── setProxy + auth ── WebContentsView (persist:ws-<id>)
   └─ dials app:3000 on fleet-<id>
 broker ◄── CREATE{shell:true} ────────────────────── PTY attach ──────────► shell tab (any window)
```

### Docker API proxy

`src/main/dockerProxy/` — an HTTP/1.1 server per Docker-enabled workspace. Parses method, path (strips the `/v1.xx` prefix) and, for create endpoints, the JSON body; streams everything else. Hijacked connections (`attach`, `exec/start`, BuildKit `/session` and `/grpc`) are piped raw after the policy check.

**Allowed endpoints** (anything else → 403 `{"message":"claude-fleet: <endpoint> is not available from a workspace"}`):

| Area | Endpoints | Scope |
|---|---|---|
| System | `_ping`, `version`, `info` (host paths and swarm fields removed), `events` | events filtered to owned objects |
| Images | list, inspect, history, `create` (pull), `build`, tag, push, remove | remove only images this workspace built or pulled; runner images never |
| Build | `/session`, `/grpc` (BuildKit) | see open question on entitlements |
| Containers | create, list, inspect, start, stop, restart, kill, wait, logs, attach, top, stats, rename, remove, `archive` (cp), export, resize | owned only; list forced to `label=claude-fleet.owner=<id>` |
| Exec | create, start, inspect, resize | owned containers; `Privileged: true` refused |
| Networks | create, list, inspect, connect, disconnect, remove | owned only; `driver` must be `bridge`; custom `IPAM` refused |
| Volumes | create, list, inspect, remove | owned only; `local` driver with no `DriverOpts` |

**Container create** — refused (400 with the field name) when any of these is set: `Privileged`, `CapAdd`, `Devices`, `DeviceRequests`, `DeviceCgroupRules`, `SecurityOpt` other than `no-new-privileges`, `Sysctls`, `Runtime`, `CgroupParent`, `MaskedPaths`/`ReadonlyPaths`, `Isolation`, `UsernsMode`, `PidMode`/`IpcMode`/`UTSMode`/`CgroupnsMode` of `host` or `container:<not owned>`, `NetworkMode` of `host`, `bridge` or `container:<not owned>`, a non-owned network in `NetworkingConfig`, `Binds`, a `bind` mount, a `volume` mount with a driver or `DriverOpts` or a non-owned volume, `VolumesFrom` a non-owned container, a `LogConfig.Type` other than `json-file`/`local`. Rewritten: owner label added; `PortBindings`/`PublishAllPorts` dropped with a warning (D227); an unset `NetworkMode` becomes `fleet-<id>`. Then the workspace container is connected to every owned network the new container joins.

**Lifecycle.** Pausing or stopping the workspace stops its owned containers. Deleting it removes owned containers, networks, volumes and images it built (pulled images stay; they're shared cache). A workspace may own at most 32 containers.

### Browser

`src/main/browser/` owns views and per-workspace proxies. Renderer tabs of kind `browser` hold a placeholder element whose bounds the renderer reports (`browser:setBounds`); main positions the `WebContentsView` over it. The address bar is renderer UI; navigation goes through `browser:navigate`. The address dropdown lists the workspace's Serving ports and its compose services (owned containers' names and exposed ports). DevTools opens detached.

### Shell tabs

Broker: `CREATE {shell: true}` → `newSession(id, shell, ["-l"], …)` with `cwd /workspace`. Host: `sessions` inventory records `kind: 'shell'`; the transcript watcher and broker↔claude mapping skip shell sessions.

### Pop-out windows

`src/main/windows.ts` creates `BrowserWindow`s that load the renderer with `?popout=<workspaceId>`, rendering just a tab strip and stack for that workspace. Drag across windows: the renderer reports `dragend` screen coordinates; main hit-tests them against every window's reported tab-strip rect, then moves the tab or creates a window at that point. Window set, bounds and tab placement persist in `config.json` `uiPrefs.windows` and are restored at startup.

## IPC (new)

- `docker:status(workspaceId)` → `{ enabled, endpoint, owned: { containers, networks, volumes } }`
- `browser:open(workspaceId, url?)` → `{ tabId }`; `browser:navigate(tabId, url)`; `browser:back|forward|reload(tabId)`; `browser:setBounds(tabId, rect | null)`; `browser:devtools(tabId)`; `browser:close(tabId)`; push `browser:state(tabId, { url, title, loading, canGoBack, canGoForward })`
- `sessions:createShell(workspaceId)` → `{ id }`
- `windows:popOut(tabRef, at?)`; `windows:returnTab(tabRef)`; `windows:moveTab(tabRef, windowId)`; `windows:focus(windowId)`; `windows:list()`; push `windows:changed`
- `ports:open` gains `{ target: 'tab' | 'external' }` (default `tab`).

## Data model

- Manifest: `docker?: { enabled: boolean }`.
- Container: network `fleet-<id>`; when Docker is enabled, mount `<userData>/state/<id>/docker` → `/run/fleet-docker` (ro) and env `DOCKER_HOST` (+ `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` on Windows).
- Labels on proxy-created objects: `claude-fleet.owner=<id>`.
- `<userData>/state/<id>/docker/images.json` — image ids built or pulled by the workspace.
- Broker: `CREATE.shell`; `DIAL.host`, `DIAL.allow`.
- Runner image: `docker` CLI, compose and buildx plugins (pinned in `docker/versions.yaml`); Playwright system deps stay out of the base image (projects install them or use the devops image).
- `uiPrefs.windows: [{ workspaceId, bounds, tabs: TabRef[] }]`.

## Security

- The host socket is still never mounted (§9 invariant unchanged). The proxy is a new trust boundary and gets its own §9 entry: a workspace can create only unprivileged, label-owned containers on owned networks, with no host mounts and no published ports, and can't see or touch other workspaces' objects. Inspecting another workspace's container is refused (its env carries secrets).
- The proxy is deny-by-default on endpoints and on create fields; Docker API fields added in future daemon versions are refused until they are reviewed. Unknown top-level `HostConfig` keys are refused.
- Accepted residual: the host daemon is shared, so a workspace can exhaust disk with images and build cache. The container cap bounds containers only.
- The browser view has no Node and no preload, can't reach the host or other workspaces (D231), and its storage is isolated per workspace. The loopback proxy requires a secret only main holds.
- A shell tab grants nothing new: Claude in the same container already runs arbitrary commands as the same user.

## Testing

- Unit: a table of policy cases in `dockerProxy/policy.test.ts`, one per refused field and endpoint plus the known escapes (privileged, host bind, `/` volume via `DriverOpts`, `pid: host`, `network_mode: host`, `container:<foreign>`, foreign inspect/exec, runner image delete).
- Integration (Linux CI, real Docker): through the proxy, `docker compose up` a two-service stack, curl the app by name from a workspace-like container, run each escape and assert refusal, and assert cleanup on delete.
- Broker (`go test -race`): `CREATE{shell}`, `DIAL{host}` allow/deny (loopback, allowed CIDR, public, gateway, link-local, other private).
- e2e: shell tab opens and survives restart; browser tab loads a page served in the container; pop-out round trip keeps the session alive. Host eyeball on Windows for the mTLS transport and window drag.

## Delivery (separate PRs, in order)

1. Shell tabs and the `+` menu (broker `CREATE.shell`, runner republish).
2. Per-workspace networks (D224), then off the default bridge (D225) with the recreate prompt.
3. Docker API proxy, the toggle, and the runner image CLI (D220–D223, D226–D228).
4. In-app browser and `DIAL.host` (D229–D231).
5. Pop-out windows (D234, D235).

Each PR updates `docs/SPEC.md`.

## Open questions

- **BuildKit entitlements.** Confirm the daemon refuses `network.host` and `security.insecure` from a BuildKit client unless the daemon allows them. If it doesn't, the proxy has to inspect the gRPC `Solve` or route builds to the classic `/build` endpoint with `networkmode` checked.
- **Bind mounts of `/workspace`.** Translating to `<fleetRoot>/<id>/…` would let compose mount source for hot reload, but the workspace can swap a checked folder for a symlink before the daemon mounts it. Needs a race-free approach (e.g. mount by file descriptor is not available through the API) before it ships.
- **Image disk quota.** Whether to cap per-workspace image and build-cache size, and how to measure it.
- **Whole-workspace pop-out.** Dragging a workspace chip out to open all its tabs in one window reuses D234's window; not in v1.
