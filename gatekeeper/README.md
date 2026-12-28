# fleet-gatekeeper

Control plane of the claude-fleet network gateway (`docker/gateway/`, design `docs/superpowers/specs/2026-12-26-workspace-network-gateway-design.md`, control API `/shared/network-gateway/CONTRACT.md` until PR 2 moves it into SPEC.md). It is the gateway container's entrypoint and runs Envoy as its child.

| Piece | Where | What |
|---|---|---|
| Control API | `control.rs` | HTTP/1.1 on `GATEKEEPER_CONTROL` (`unix:<path>` or `tls:<addr>` with required client certs): `/v1/health`, `PUT /v1/state`, `/v1/events` (NDJSON), `POST /v1/asks/{id}` |
| Policy | `policy.rs`, `pattern.rs`, `classify.rs` | allow / deny / ask for one destination; pattern grammar; address classes (same vectors as the broker's `dialpolicy`: `testdata/address-classes.json`) |
| Asks, streams | `gate.rs` | 120 s holds, one ask per (workspace, subject, destination), 10 min deny cache, fast fail with no `/v1/events` client, 60 s one-off allows, live-stream tracking and revalidation |
| ext_authz | `authz.rs` | `envoy.service.auth.v3.Authorization/Check` (tonic) on `127.0.0.1:9191`; protos in `proto/`, trimmed from Envoy v1.40.2 |
| DNS | `dns.rs`, `resolver.rs` | one filtering resolver per proxy listener (`127.53.0.1 + n`, port 5353) for that listener's own forward-proxy cache |
| Broker rendezvous | `rendezvous.rs` | pairs app broker connections with idle shim streams of linked workspaces (`127.0.0.1:9192`/`9193`, PROXY v2 TLV), pool control stream on `9194` (`want` frames, 60 s shrink) |
| xDS | `xds.rs` | bootstrap + `lds.json`, `cds.json`, `route_<id>_<subject>.json`, `link_route_<id>.json`, written atomically when changed |
| Supervisor | `supervisor.rs` | runs Envoy, restarts with backoff (gives up after 5 exits in 60 s), forwards SIGTERM, reads its access log from stdout |

## How it fits together

- **Identity.** Each (workspace, subject) has its own listener on the gateway's address on that network. Its route config sets ext_authz `context_extensions` `{workspace, subject}`; gatekeeper also checks the connection's destination address is that listener's.
- **Policy never reaches Envoy.** Every request is checked by ext_authz against the in-memory state, so a policy or grant change alters no listener. Listener files change only when workspaces, ports or forwards change. `lds.json` is also rewritten, unchanged, on every PUT and every 30 s: Envoy rejects just the listener whose address isn't on the gateway yet and retries it only when the file is replaced.
- **DNS.** Each (workspace, subject) listener has its own forward-proxy cluster and DNS cache (`max_hosts` 256), whose resolver is a gatekeeper socket used by that listener only, so no answer or grant crosses listeners. ext_authz resolves the destination itself and the DNS server answers Envoy from the same cache, so the checked answer is the one used. Answers drop the gateway's own networks; a name with any public address is answered with those only; local addresses appear only when that listener's IP/CIDR grant or one-off allow covers them. Cost: ~0.24 MB of Envoy memory per listener.
- **Service names.** On the workspace listener only, proxy requests for `<name>:<port>` of a service with `names` route to that service's static cluster with ext_authz off (the workspace's own launched containers; no DNS, no ask). The containers listener refuses them.
- **Link (contract 2).** A workspace with `link` gets `link_<id>` on its own address: mTLS from the link CA, RBAC pinning the peer URI SAN to `spiffe://fleet/ws/<id>`, and an HTTP/2 HCM routing `CONNECT` by authority to its internal proxy listener (`lproxy_<id>`), its app endpoints (`mcp`/`docker`, optionally upstream mTLS + PROXY v2 TLV), or the rendezvous. The link HCM puts the peer SAN in filter state shared `TRANSITIVE`; on the internal listener a header-mutation filter writes it into `x-fleet-peer` ahead of ext_authz, which refuses a `via: link` request whose peer isn't that workspace.
- **Require TLS.** ext_authz refuses plain `http://` for a subject on `require` (unless `tlsExempt` covers it) and marks an allowed CONNECT with `x-fleet-tls-check`; the re-picked route sends the tunnel to the subject's internal `tls_<id>_<subject>` listener. There tls_inspector forwards a ClientHello to the checked destination (dynamic host/port in filter state, SNI dynamic forward proxy on the listener's own DNS cache; a hashable `fleet.dest` gives each destination its own upstream pool, since a pool's new connections carry the filter state of the stream that opened it) and answers anything else with a 403 inside the tunnel. Switching to `require`, or removing an exemption while on it, drains that subject's listener.
- **Grant expiry** closes tunnels exactly: ext_authz sets `grpc-timeout` to the grant's remaining time, and the route's `max_stream_duration.grpc_timeout_header_max: 0s` makes Envoy end the stream then. The route strips the header before it reaches an upstream.
- **Revocation** can't target one stream, since Envoy has no per-stream kill. Gatekeeper tracks each stream it allowed (an id in ext_authz dynamic metadata, ended by the access-log line) and re-checks them every second and on every PUT. When one is no longer allowed, it bumps a generation in that listener's filter-chain metadata. Envoy then drains the chain in place (`--drain-time-s 2`), closing every connection on that listener; clients reconnect and are re-checked. Expired-grant streams get the same treatment if they outlive expiry by 2 s.

## Environment

| Variable | Default |
|---|---|
| `GATEKEEPER_CONTROL` | `unix:/run/gatekeeper/control.sock` |
| `GATEKEEPER_TLS_DIR` | `/etc/gatekeeper/tls` |
| `GATEKEEPER_STATE_DIR` | `/var/lib/gatekeeper` (bootstrap + `xds/`) |
| `GATEKEEPER_AUTHZ`, `GATEKEEPER_DNS`, `GATEKEEPER_ADMIN` | `127.0.0.1:9191`, `127.53.0.1:5353` (first per-listener resolver; later ones count up the address), `127.0.0.1:9901` |
| `GATEKEEPER_ENVOY` | `envoy` (`none`: don't run Envoy) |
| `GATEKEEPER_ENVOY_ARGS` | extra Envoy arguments |
| `GATEKEEPER_ENVOY_CONCURRENCY` | `2` (Envoy workers; each listener and cluster costs memory per worker) |
| `GATEKEEPER_RENDEZVOUS` | `127.0.0.1:9192` (broker rendezvous shim side; app side and control stream on the next two ports) |

Test-only: `GATEKEEPER_HOSTS` (hosts-format overrides consulted before DNS, re-read when the file changes), `GATEKEEPER_INTERFACES=0` (don't treat this machine's networks as fleet networks), `GATEKEEPER_ASK_HOLD_MS`, `GATEKEEPER_EXPIRY_GRACE_MS`, `GATEKEEPER_RDV_WAIT_MS` (5 s), `GATEKEEPER_RDV_SHRINK_MS` (60 s). `RUST_LOG` sets log level (stderr).

## Build and test

```bash
cargo build --release
cargo test                                   # unit + golden files (UPDATE_GOLDEN=1 rewrites testdata/golden/)
ENVOY_BIN=/path/to/envoy-1.40.2 cargo test   # also tests/envoy.rs against real Envoy
cargo clippy --all-targets -- -D warnings
```

`tests/envoy.rs` runs the gatekeeper binary and Envoy, and puts upstreams on this machine's primary IPv4, which the gateway treats as local. It checks: allow, deny, DNS rebinding, ask then allow/deny/timeout, a live policy change (no listener changed), grant expiry closing a tunnel, revocation draining one, and that Envoy kept the same pid throughout. A third test routes `http://app:<port>/` and `CONNECT app:<port>` from the workspace listener to a service (over a granted external `app`), refuses them from the containers listener, and renames the service without touching a listener. A second test gives two workspaces different local grants for one name: each reaches only its own, and a name re-pointed after one workspace cached it doesn't reach that cached address from the other. The link tests use an in-test stand-in for `fleet-shim` (rustls + `h2`): the link identity matrix (right cert; another workspace's cert; another CA; the right cert on another workspace's address), proxy over the link with a spoofed `x-fleet-peer` overwritten and never reaching the upstream; Require TLS over the link and a v1 listener (plain refused, the 403 inside a plain tunnel, TLS through a checked tunnel, TLS by name to two upstreams while a session to one stays open, address and name exemptions, drains on the switch and on removal, no listener added or removed); MCP over the link reaching a fake TLS app with the PROXY TLV, a rogue server cert refused, Docker passthrough; a broker round trip through the `broker` listener and the rendezvous, a burst of 10 against a floor-2 pool, shrink back to the floor, and the 5 s give-up with no shim; and Envoy memory per linked workspace against an unlinked one of the same shape. The image (`docker/gateway/Dockerfile`) is a static musl build on `rust:1.91-alpine`, `FROM envoyproxy/envoy:v1.40.2`; `docker/gateway/smoke.test.sh` checks it runs read-only and as uid 101.
