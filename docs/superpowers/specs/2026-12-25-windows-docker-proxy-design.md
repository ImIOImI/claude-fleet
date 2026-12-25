# Windows Docker proxy transport — design

Status: direction approved by the owner (Troy) 2026-12-25. Decisions D238–D244. Builds on D220–D228 (`2026-12-24-workspace-docker-shell-browser-design.md`).

## Goal

Give Docker-enabled container workspaces on a Windows host the same Docker proxy Linux/macOS got in v0.15.8: same policy, same ownership, same lifecycle. Only the transport between the workspace container and main changes.

## Today

- `src/main/dockerProxy/` runs one `DockerProxy` (HTTP/1.1) per workspace on `<userData>/docker/<id>/docker.sock`, bind-mounted at `/run/fleet-docker`; it forwards to the host daemon's Unix socket.
- `dockerProxySupported()` is false on win32. The form toggle is disabled, `workspace:create`/`writeManifest` refuse `docker.enabled` with "Docker access isn't available on Windows yet.", and `docker:status` reports `unavailable`.
- A Windows host can't listen on a Unix socket at a Windows path, and Docker Desktop's daemon is on the named pipe `\\.\pipe\docker_engine`.
- The MCP listener already solved the same reachability problem on win32 with one loopback-TCP listener on a fixed port reached through `host.docker.internal` (SPEC §7, `windows-broker-tcp.md`).

## Decisions

- **D238 — One shared mTLS listener on a fixed loopback port.** On win32 main runs one `tls.Server` on `127.0.0.1:7072` (`DOCKER_TCP_PORT`, override `CLAUDE_FLEET_DOCKER_TCP_PORT`) for every Docker-enabled workspace. Fixed, not ephemeral, because `DOCKER_HOST` is container env set at create and must survive app restarts (same reason as MCP's 7071). Rejected: a random port per run with an in-container relay or Docker context files (owner choice: squatting the fixed port is denial of service only, because clients verify the server cert, D240). Rejected: one port per workspace (no security gain; the cert is the identity).
- **D239 — Identity is the pinned client-cert fingerprint.** The listener requires a client cert chaining to the app CA (`requestCert`, `rejectUnauthorized`), then maps the peer cert's SHA-256 fingerprint to a workspace id. A match hands the TLS socket to that workspace's `DockerProxy` (`attach(socket)` → `server.emit('connection', socket)`). No match, or that workspace's proxy isn't running, destroys the socket before any HTTP is read. CN alone is not trusted, so a stolen CA key can't impersonate a workspace.
- **D240 — App CA, server cert, per-workspace client certs.** ECDSA P-256 via `@peculiar/x509` (exact version pinned, imported only in `dockerProxy/certs.ts`). The CA key and the server key/cert live in `<userData>/docker-ca/` and are never mounted. The server cert has SAN DNS `host.docker.internal` and IP `127.0.0.1`. Each workspace gets a client cert (CN `<id>`) written as `ca.pem`, `cert.pem`, `key.pem` into `<userData>/docker/<id>/`, the dir already bind-mounted at `/run/fleet-docker`. The CA is created once and kept; the server cert is reissued when missing or within 30 days of expiry.
- **D241 — Client certs rotate on every proxy start.** `ensureDockerProxy` on win32 issues a fresh client key and cert each time it starts a workspace's proxy (app start, opt-in turned on) and replaces the pinned fingerprint, so the previous cert stops working at once. Files land in running containers through the dir bind; the docker CLI reads them on each call. Bounds an exfiltrated `key.pem` to one app run.
- **D242 — Upstream is the named pipe.** On win32 the upstream is `DOCKER_HOST=npipe:////./pipe/<name>` → `\\.\pipe\<name>`, else `\\.\pipe\docker_engine`. A `tcp://` `DOCKER_HOST` is still refused. Node's `http` `socketPath` and `net.connect` take pipe paths, so request forwarding and the attach/exec hijack need no change.
- **D243 — Container env on win32.** `DOCKER_HOST=tcp://host.docker.internal:7072`, `DOCKER_TLS_VERIFY=1`, `DOCKER_CERT_PATH=/run/fleet-docker`, `DOCKER_BUILDKIT=0`, and the same `/run/fleet-docker` dir bind. Linux/macOS are unchanged. `docker:status.endpoint` reports the TCP URL on win32 and `unavailable` is never set.
- **D244 — Loud bind failure.** If the shared listener can't bind (port taken), `ensureDockerProxy` throws "Docker access couldn't start: port 7072 is in use (set CLAUDE_FLEET_DOCKER_TCP_PORT)." The error is handled like any Linux proxy failure: at app start it goes to the error log (`docker-proxy`), and `workspace:create`/`writeManifest` surface it to the caller.

## Architecture

```
workspace container                      main (win32)
docker CLI ──TLS(client cert)──► host.docker.internal:7072
                                   │ tls.Server 127.0.0.1:7072 (dockerProxy/tls.ts)
                                   │   verify chain → fingerprint → workspace id
                                   ▼
                                 DockerProxy(id).attach(socket)   (policy unchanged)
                                   ▼
                                 \\.\pipe\docker_engine
```

New and changed units:

- `dockerProxy/certs.ts` — `ensureCa(dir)`, `ensureServerCert(dir, ca)`, `issueClientCert(ca, id) → { certPem, keyPem, fingerprint }`, `fingerprintOf(pem)`. Only file that imports `@peculiar/x509` (and the `reflect-metadata` polyfill it requires), loaded with a dynamic import on the Windows transport only.
- `dockerProxy/tls.ts` — `DockerTlsListener` with `start({ host, port, server, caPem })`, `pin(id, fingerprint)`, `unpin(id)`, `close()`, and a `route(id) → DockerProxy | undefined` callback.
- `dockerProxy/server.ts` — `DockerProxy.attach(socket: Duplex)`.
- `dockerProxy/index.ts` — `dockerProxySupported()` and the Windows refusal go away; `dockerTransport()` picks `tcp` on win32; `upstreamDockerSocket` learns `npipe://`; `containerDockerEnv()` gives the D243 env; `ensureDockerProxy` picks the transport (Unix socket, or TLS listener + cert rotation); `stopDockerProxy` unpins; `stopAllDockerProxies` closes the listener; `dockerEndpoint()` returns the in-container `DOCKER_HOST`.
- `docker.ts`, `ipc.ts`, `WorkspaceForm.tsx` — drop the Windows refusal and set the env from D243.

The real-daemon test drives `DockerTlsListener` + `DockerProxy` directly on Linux, so no production switch is needed to exercise the TLS path.

## Security

What stays the same as Linux: the same-user threat already has Docker Desktop's pipe; each workspace's key is visible only through its own per-id bind; the listener binds loopback only, so nothing is exposed on the LAN.

Accepted residuals (added to SPEC §8):

- **Exfiltratable credential.** Unlike a Unix socket, `key.pem` can be copied out of the container. It only works against this host's loopback and dies at the next rotation (D241).
- **Any local process can reach the port**, including other Windows users and WSL distros in mirrored networking. Without a pinned client cert the connection ends after the TLS handshake; the pre-auth surface is Node's TLS stack.
- **Port squatting is denial of service.** A process that binds 7072 first can't impersonate the server (clients verify against `ca.pem`) and learns nothing; Docker access fails loudly (D244).
- **Child containers can reach the port.** Containers a workspace launches through the proxy can reach `host.docker.internal:7072`. A workspace can give its own key to a child it owns, which grants that child the workspace's own scoped access and nothing more.
- **New dependency in main.** `@peculiar/x509` and its transitive deps (`asn1js`, `pvtsutils`, `tsyringe`, `reflect-metadata`, the last of which patches global `Reflect`) run in the privileged process. Pinned, imported in one file.

## Testing

- `certs.test.ts` — the client cert chains to the CA; server SAN has `host.docker.internal` and `127.0.0.1`; CN is the id; reissue near expiry; rotation yields a new fingerprint.
- `tls.test.ts` — a pinned cert reaches its workspace's proxy; a foreign-CA cert, no cert, a valid-CA but unpinned cert (the rotated-out one), and a pinned cert whose proxy is stopped are all dropped; two workspaces route to their own proxies concurrently.
- `index.test.ts` — `upstreamDockerSocket` for `npipe://`, `unix://`, `tcp://`, unset, per platform; `dockerEndpoint` per transport.
- `server.test.ts` — requests and a hijacked exec over the mTLS listener against the fake daemon.
- `proxy.docker.test.ts` — a TLS variant running the docker CLI with `DOCKER_TLS_VERIFY` against the listener on Linux: `run` (attach), `build`, `exec`, and refusal after rotation.
- Not covered by CI: a real Windows + Docker Desktop run. The PR lists a manual smoke test.

## Out of scope

- Fixing the MCP listener's equivalent squatting exposure on 7071 (it sends a bearer token first, so a squatter would receive it). Filed as a separate issue.
- Remote workspaces (D236).
