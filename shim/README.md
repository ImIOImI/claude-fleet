# fleet-shim

The workspace end of the per-workspace mTLS link to the network gateway (design `docs/superpowers/specs/2026-12-28-workspace-tls-shim-design.md`, D276–D293; SPEC.md §7 *Workspace link*). It ships in the runner image at `/usr/local/bin/fleet-shim`, and the broker runs it as a supervised child when `FLEET_SHIM_GATEWAY` is set.

| Piece | Where | What |
|---|---|---|
| Config | `config.rs` | `FLEET_SHIM_*` env; listener → `CONNECT` authority mapping |
| TLS | `tls.rs` | reads `cert.pem`, `key.pem`, `ca.pem`; TLS 1.3, ALPN `h2`, client cert |
| Link | `link.rs` | one TLS + HTTP/2 connection to the gateway, PING keepalive, reconnect backoff, cert rotation |
| Listeners | `listener.rs` | loopback `:3128` / `:7071` / `:7072`; waits for the link, then the D289 502 |
| Splice | `splice.rs` | local socket ⇄ h2 stream with flow control |
| Broker pool | `pool.rs` | idle `broker.fleet.internal:7070` streams; `0x01` → dial the broker |
| Control | `control.rs` | `control.fleet.internal:7069`: `hello`/`pool` out, `want` in |

## Environment

| Variable | Default |
|---|---|
| `FLEET_SHIM_GATEWAY` | required, `host:port` (`cf-gateway:7443`); the host is the TLS server name |
| `FLEET_SHIM_CERT_DIR` | `/fleet/link` |
| `FLEET_SHIM_LISTEN` | `proxy`; comma list of `proxy`, `mcp`, `docker`, each optionally `name=ip:port` |
| `FLEET_SHIM_BROKER` | unset (no broker pool or control stream); Windows sets `127.0.0.1:7070` |

The broker also reads `FLEET_SHIM_BIN` (path of this binary). Logs go to stderr with a `fleet-shim:` prefix. Exit 2 on bad env, 1 on an unusable cert dir or a listener that can't bind.

## Build and test

```bash
cargo build --release
cargo test                                                    # unit + tests/link.rs (in-process h2 CONNECT gateway)
ENVOY_BIN=… GATEKEEPER_BIN=… cargo test --test envoy         # the real gateway: fleet-gatekeeper + Envoy 1.40.2
cargo test --release --test footprint -- --ignored --nocapture   # D288; FLEET_SHIM_BIN=<path> measures another build
cargo clippy --all-targets -- -D warnings
```

`tests/link.rs` runs the shim against a stand-in gateway (rustls with rcgen certs, `h2` server): each port's authority and a 1 MiB echo each way, one TLS connection for all streams; the broker pool floor, `want`, pairing and splice to a loopback echo "broker", the 32 idle cap, no refill after a shrink; pool and control stream after a gateway restart; the 502 and plain close while the link is down, a connection that waits for the link, a gateway restart; cert rotation opening a new link while an old stream keeps working; a gateway cert from another CA refused; an unreadable cert dir ending the run.

`tests/envoy.rs` runs this binary against a real `fleet-gatekeeper` and Envoy with a linked workspace: health `contract: 2`, the pool floor at the rendezvous, a granted and a refused request through the proxy stream, MCP and Docker streams to their app endpoints, an app connection through the broker listener to the loopback broker, and a burst of 10 that pairs after `want`. The link-server cert carries the link address as an IP SAN, because the shim takes the TLS server name from `FLEET_SHIM_GATEWAY`.
