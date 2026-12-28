//! Control API for the app (CONTRACT.md): HTTP/1.1 over a Unix socket, or
//! HTTPS with client certificates.

use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex};

use crate::gate::Gate;
use crate::netenv::{self, Probe};
use crate::resolver::Resolver;
use crate::state::{State, Subject, TlsMode};
use crate::supervisor::EnvoyStatus;
use crate::xds::Writer;

pub struct App {
    pub gate: Arc<Gate>,
    pub rendezvous: Arc<crate::rendezvous::Rendezvous>,
    pub resolver: Arc<Resolver>,
    pub writer: Mutex<Writer>,
    pub dns: crate::dns::Pool,
    pub envoy: Arc<EnvoyStatus>,
    pub probe: Probe,
}

type Body = BoxBody<Bytes, Infallible>;

const MAX_STATE_BYTES: usize = 8 << 20;
/// CONTRACT.md version this gatekeeper serves (v2: link, Require TLS).
pub const CONTRACT: u32 = 2;
const KEEPALIVE: Duration = Duration::from_secs(15);

fn reply(code: StatusCode, v: serde_json::Value) -> Response<Body> {
    Response::builder()
        .status(code)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(v.to_string())).boxed())
        .unwrap()
}

fn error(code: StatusCode, msg: &str) -> Response<Body> {
    reply(code, json!({ "error": msg }))
}

impl App {
    pub fn health(&self) -> serde_json::Value {
        let running = self.envoy.running.load(Ordering::Relaxed);
        json!({
            "ok": running,
            "version": env!("CARGO_PKG_VERSION"),
            "envoy": {
                "running": running,
                "restarts": self.envoy.restarts.load(Ordering::Relaxed),
                "pid": self.envoy.pid.load(Ordering::Relaxed),
            },
            "stateRevision": self.gate.revision(),
            "streams": self.gate.live_streams(),
            "contract": CONTRACT,
            "rendezvous": self.rendezvous.health(),
        })
    }

    /// Validates, applies and compiles a new desired state.
    pub async fn put_state(&self, state: State) -> Result<u64, (StatusCode, String)> {
        state.validate().map_err(|e| (StatusCode::BAD_REQUEST, e))?;
        let mut w = self.writer.lock().await;
        let current = self.gate.revision();
        if state.revision < current {
            return Err((StatusCode::CONFLICT, format!("revision {} is older than {current}", state.revision)));
        }
        let env = netenv::build(&self.probe, &state, &self.resolver).await;
        let tls_drains = tls_drains(&self.gate.compiled().state, &state);
        self.gate.set_env(env);
        self.gate.apply(state.clone());
        self.rendezvous.sync(&state);
        for (ws, s) in &tls_drains {
            tracing::info!("draining {ws}/{}: Require TLS now covers more of its traffic", s.as_str());
            w.bump(ws, *s);
        }
        w.resolvers = self.dns.sync(&state).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
        w.sync(&state, true).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("writing xds: {e}")))?;
        drop(w);
        self.drain_revoked().await;
        Ok(state.revision)
    }

    /// Re-offers listeners Envoy may have rejected (address not attached yet).
    pub async fn retry_listeners(&self) {
        let state = self.gate.compiled().state.clone();
        if let Err(e) = self.writer.lock().await.sync(&state, true) {
            tracing::error!("writing xds: {e}");
        }
    }

    /// Drains listeners carrying streams the current state no longer allows.
    pub async fn drain_revoked(&self) {
        let drains = self.gate.revalidate();
        if drains.is_empty() {
            return;
        }
        let mut w = self.writer.lock().await;
        for (ws, s) in &drains {
            tracing::info!("draining {ws}/{}: a stream lost its authorization", s.as_str());
            w.bump(ws, *s);
        }
        let state = self.gate.compiled().state.clone();
        if let Err(e) = w.sync(&state, false) {
            tracing::error!("writing xds: {e}");
        }
    }

    async fn route(self: Arc<Self>, req: Request<Incoming>) -> Response<Body> {
        let path = req.uri().path().to_string();
        match (req.method(), path.as_str()) {
            (&Method::GET, "/v1/health") => reply(StatusCode::OK, self.health()),
            (&Method::PUT, "/v1/state") => {
                let body = match Limited::new(req.into_body(), MAX_STATE_BYTES).collect().await {
                    Ok(b) => b.to_bytes(),
                    Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "body too large"),
                };
                let state: State = match serde_json::from_slice(&body) {
                    Ok(s) => s,
                    Err(e) => return error(StatusCode::BAD_REQUEST, &format!("bad state: {e}")),
                };
                match self.put_state(state).await {
                    Ok(rev) => reply(StatusCode::OK, json!({ "stateRevision": rev })),
                    Err((code, msg)) => reply(code, json!({ "error": msg, "stateRevision": self.gate.revision() })),
                }
            }
            (&Method::GET, "/v1/events") => self.events(),
            (&Method::POST, p) if p.starts_with("/v1/asks/") => {
                let id = &p["/v1/asks/".len()..];
                let body = match Limited::new(req.into_body(), 4096).collect().await {
                    Ok(b) => b.to_bytes(),
                    Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "body too large"),
                };
                let allow = match serde_json::from_slice::<serde_json::Value>(&body)
                    .ok()
                    .and_then(|v| v["decision"].as_str().map(str::to_owned))
                    .as_deref()
                {
                    Some("allow") => true,
                    Some("deny") => false,
                    _ => return error(StatusCode::BAD_REQUEST, "decision must be allow or deny"),
                };
                if self.gate.answer(id, allow) {
                    reply(StatusCode::OK, json!({}))
                } else {
                    error(StatusCode::NOT_FOUND, "no pending ask with that id")
                }
            }
            _ => error(StatusCode::NOT_FOUND, "not found"),
        }
    }

    fn events(&self) -> Response<Body> {
        // Subscribe now so an ask raised before the first poll still counts this client.
        let mut rx = self.gate.subscribe();
        let (tx, out) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(256);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(KEEPALIVE);
            tick.tick().await;
            loop {
                let line = tokio::select! {
                    e = rx.recv() => match e {
                        Ok(e) => {
                            let mut s = serde_json::to_string(&e).expect("event json");
                            s.push('\n');
                            s
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                            tracing::warn!("events client lagged; dropped {n}");
                            continue;
                        }
                        Err(_) => return,
                    },
                    // Blank line: lets a dead client be noticed (and stop counting as a subscriber).
                    _ = tick.tick() => "\n".to_string(),
                };
                if tx.send(Ok(Frame::data(Bytes::from(line)))).await.is_err() {
                    return;
                }
            }
        });
        let body = StreamBody::new(tokio_stream::wrappers::ReceiverStream::new(out));
        Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/x-ndjson")
            .header("cache-control", "no-store")
            .body(BodyExt::boxed(body))
            .unwrap()
    }
}

/// Subjects whose open connections Require TLS no longer covers: switched
/// to `require`, or an exemption removed while on `require`.
fn tls_drains(old: &State, new: &State) -> Vec<(String, Subject)> {
    let mut out = Vec::new();
    for w in &new.workspaces {
        let Some(o) = old.workspace(&w.id) else { continue };
        for s in [Subject::Workspace, Subject::Containers] {
            let (a, b) = (o.policy.categories(s), w.policy.categories(s));
            if b.tls != TlsMode::Require {
                continue;
            }
            let removed = a.tls_exempt.iter().any(|p| !b.tls_exempt.contains(p));
            if a.tls != TlsMode::Require || removed {
                out.push((w.id.clone(), s));
            }
        }
    }
    out
}

async fn serve_conn<S>(app: Arc<App>, io: S)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let svc = hyper::service::service_fn(move |req| {
        let app = app.clone();
        async move { Ok::<_, Infallible>(app.route(req).await) }
    });
    if let Err(e) = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(io), svc).await {
        tracing::debug!("control connection: {e}");
    }
}

pub async fn serve_unix(app: Arc<App>, path: PathBuf) -> std::io::Result<()> {
    let _ = std::fs::remove_file(&path);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let l = tokio::net::UnixListener::bind(&path)?;
    // The directory is mounted only for the app; the host user's uid differs from ours.
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666))?;
    tracing::info!("control on unix:{}", path.display());
    loop {
        let (s, _) = l.accept().await?;
        tokio::spawn(serve_conn(app.clone(), s));
    }
}

fn load_certs(p: &Path) -> std::io::Result<Vec<rustls::pki_types::CertificateDer<'static>>> {
    let mut r = std::io::BufReader::new(std::fs::File::open(p)?);
    rustls_pemfile::certs(&mut r).collect()
}

pub fn tls_config(dir: &Path) -> Result<rustls::ServerConfig, String> {
    // ring: builds static on musl without cmake; this API offers no PQ key exchange.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let certs = load_certs(&dir.join("server.pem")).map_err(|e| format!("server.pem: {e}"))?;
    let key = rustls_pemfile::private_key(&mut std::io::BufReader::new(
        std::fs::File::open(dir.join("server-key.pem")).map_err(|e| format!("server-key.pem: {e}"))?,
    ))
    .map_err(|e| format!("server-key.pem: {e}"))?
    .ok_or("server-key.pem: no key")?;
    let mut roots = rustls::RootCertStore::empty();
    for c in load_certs(&dir.join("client-ca.pem")).map_err(|e| format!("client-ca.pem: {e}"))? {
        roots.add(c).map_err(|e| format!("client-ca.pem: {e}"))?;
    }
    let verifier = rustls::server::WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider.clone())
        .build()
        .map_err(|e| format!("client verifier: {e}"))?;
    rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_client_cert_verifier(verifier)
        .with_single_cert(certs, key)
        .map_err(|e| format!("server cert: {e}"))
}

pub async fn serve_tls(app: Arc<App>, addr: std::net::SocketAddr, cfg: rustls::ServerConfig) -> std::io::Result<()> {
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(cfg));
    let l = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("control on tls:{addr}");
    loop {
        let (s, peer) = l.accept().await?;
        let (acceptor, app) = (acceptor.clone(), app.clone());
        tokio::spawn(async move {
            match tokio::time::timeout(Duration::from_secs(10), acceptor.accept(s)).await {
                Ok(Ok(tls)) => serve_conn(app, tls).await,
                Ok(Err(e)) => tracing::debug!("control tls from {peer}: {e}"),
                Err(_) => tracing::debug!("control tls from {peer}: handshake timeout"),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gate::Timing;
    use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Pki {
        ca: rcgen::Certificate,
        ca_key: KeyPair,
    }

    impl Pki {
        fn new() -> Pki {
            let mut p = CertificateParams::new(vec![]).unwrap();
            p.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
            let ca_key = KeyPair::generate().unwrap();
            Pki { ca: p.self_signed(&ca_key).unwrap(), ca_key }
        }

        fn leaf(&self, name: &str) -> (String, String) {
            let key = KeyPair::generate().unwrap();
            let cert = CertificateParams::new(vec![name.to_string()])
                .unwrap()
                .signed_by(&key, &self.ca, &self.ca_key)
                .unwrap();
            (cert.pem(), key.serialize_pem())
        }
    }

    fn app() -> Arc<App> {
        let dir = std::env::temp_dir().join(format!("gk-ctl-{}", std::process::id()));
        let gate = Gate::new(Timing::default());
        let resolver = Arc::new(Resolver::fixed(Default::default()));
        let port = std::net::UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        Arc::new(App {
            rendezvous: crate::rendezvous::Rendezvous::new(Default::default()),
            dns: crate::dns::Pool::new(([127, 53, 1, 1], port).into(), gate.clone(), resolver.clone()).unwrap(),
            gate,
            resolver,
            writer: Mutex::new(Writer::new(crate::xds::Paths {
                xds_dir: dir,
                tls_dir: "/nonexistent".into(),
                authz: "127.0.0.1:9191".parse().unwrap(),
                admin: "127.0.0.1:9901".parse().unwrap(),
                rendezvous: "127.0.0.1:9192".parse().unwrap(),
            })),
            envoy: Arc::new(EnvoyStatus::default()),
            probe: Probe { interfaces: false },
        })
    }

    async fn health_over_tls(port: u16, server_ca: &str, client: Option<(&str, &str)>) -> Result<String, String> {
        let mut roots = rustls::RootCertStore::empty();
        for c in rustls_pemfile::certs(&mut server_ca.as_bytes()) {
            roots.add(c.unwrap()).unwrap();
        }
        #[allow(deprecated)]
        let b = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots);
        let cfg = match client {
            Some((cert, key)) => b
                .with_client_auth_cert(
                    rustls_pemfile::certs(&mut cert.as_bytes()).map(|c| c.unwrap()).collect(),
                    rustls_pemfile::private_key(&mut key.as_bytes()).unwrap().unwrap(),
                )
                .unwrap(),
            None => b.with_no_client_auth(),
        };
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| e.to_string())?;
        let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
        let mut tls =
            tokio_rustls::TlsConnector::from(Arc::new(cfg)).connect(name, tcp).await.map_err(|e| e.to_string())?;
        tls.write_all(b"GET /v1/health HTTP/1.1\r\nHost: gk\r\nConnection: close\r\n\r\n")
            .await
            .map_err(|e| e.to_string())?;
        let mut out = String::new();
        tls.read_to_string(&mut out).await.map_err(|e| e.to_string())?;
        Ok(out)
    }

    #[tokio::test]
    async fn tls_requires_a_client_cert_from_the_client_ca() {
        let server_pki = Pki::new();
        let client_pki = Pki::new();
        let other_pki = Pki::new();
        let dir = tempfile::tempdir().unwrap();
        let (cert, key) = server_pki.leaf("localhost");
        std::fs::write(dir.path().join("server.pem"), &cert).unwrap();
        std::fs::write(dir.path().join("server-key.pem"), &key).unwrap();
        std::fs::write(dir.path().join("client-ca.pem"), client_pki.ca.pem()).unwrap();
        let cfg = tls_config(dir.path()).unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        tokio::spawn(serve_tls(app(), ([127, 0, 0, 1], port).into(), cfg));
        tokio::time::sleep(Duration::from_millis(100)).await;

        let server_ca = server_pki.ca.pem();
        let (cc, ck) = client_pki.leaf("app");
        let ok = health_over_tls(port, &server_ca, Some((&cc, &ck))).await.unwrap();
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        assert!(ok.contains("\"stateRevision\":0"));

        assert!(health_over_tls(port, &server_ca, None).await.is_err(), "no client cert");
        let (oc, ok_) = other_pki.leaf("app");
        assert!(health_over_tls(port, &server_ca, Some((&oc, &ok_))).await.is_err(), "cert from another CA");
    }

    #[tokio::test]
    async fn state_revisions_and_validation() {
        let a = app();
        let st = |rev: u64, extra: serde_json::Value| -> State {
            let mut v = json!({ "revision": rev, "workspaces": [{ "id": "W1", "listeners": { "workspace": { "address": "10.9.0.2" } }, "proxyPort": 3128 }] });
            if let (Some(o), Some(e)) = (v["workspaces"][0].as_object_mut(), extra.as_object()) {
                o.extend(e.clone());
            }
            serde_json::from_value(v).unwrap()
        };
        assert_eq!(a.put_state(st(5, json!({}))).await.unwrap(), 5);
        assert_eq!(a.put_state(st(5, json!({}))).await.unwrap(), 5, "same revision re-applies");
        assert_eq!(a.put_state(st(4, json!({}))).await.unwrap_err().0, StatusCode::CONFLICT);
        let bad = [
            json!({ "policy": { "allow": [{ "pattern": "a b" }] } }),
            json!({ "policy": { "workspace": { "internet": "allow", "local": "allow" } } }),
            json!({ "services": [{ "port": 3128, "target": "10.9.1.5:80" }] }),
            json!({ "appEndpoints": [{ "port": 7071, "target": "nohostport" }] }),
            json!({ "id": "../x" }),
            json!({ "services": [{ "port": 3000, "target": "10.9.1.5:3000", "names": ["app.local"] }] }),
            json!({ "services": [{ "port": 3000, "target": "10.9.1.5:3000", "names": [""] }] }),
            json!({ "appEndpoints": [{ "port": 7071, "target": "10.9.1.5:7071", "names": ["mcp"] }] }),
            json!({ "link": { "san": "spiffe://fleet/ws/W1", "port": 7443 } }),
            json!({ "link": { "san": "spiffe://fleet/ws/w2", "port": 7443 } }),
            json!({ "link": { "san": "spiffe://fleet/ws/w1", "port": 3128 } }),
            json!({ "link": { "san": "spiffe://fleet/ws/w1", "port": 7443 }, "services": [{ "port": 7443, "target": "10.9.1.5:80" }] }),
            json!({ "link": { "san": "spiffe://fleet/ws/w1", "port": 7443 }, "brokerSni": { "target": "10.9.0.3:7070" } }),
            json!({ "appEndpoints": [{ "port": 7071, "target": "10.9.1.5:7075", "tls": true }] }),
            json!({ "appEndpoints": [{ "port": 7071, "target": "10.9.1.5:7075", "proxyTlv": true }] }),
            json!({ "policy": { "workspace": { "internet": "allow", "local": "deny", "tlsExempt": ["a b"] } } }),
            json!({ "policy": { "containers": { "internet": "allow", "local": "deny", "tlsExempt": ["x.com", "X.com"] } } }),
            json!({ "policy": { "containers": { "internet": "allow", "local": "deny", "tlsExempt": (0..51).map(|i| format!("h{i}.com")).collect::<Vec<_>>() } } }),
        ];
        for b in bad {
            assert_eq!(a.put_state(st(6, b.clone())).await.unwrap_err().0, StatusCode::BAD_REQUEST, "{b}");
        }
        assert_eq!(a.gate.revision(), 5);
        // An unknown tls mode doesn't parse.
        let bad = json!({ "revision": 6, "workspaces": [{ "id": "W1", "listeners": { "workspace": { "address": "10.9.0.2" } }, "proxyPort": 3128,
            "policy": { "workspace": { "internet": "allow", "local": "deny", "tls": "maybe" } } }] });
        assert!(serde_json::from_value::<State>(bad).is_err());
        let ok = st(
            6,
            json!({
                "link": { "san": "spiffe://fleet/ws/w1", "port": 7443 },
                "appEndpoints": [{ "port": 7071, "target": "host.docker.internal:7075", "tls": true, "proxyTlv": true }],
                "policy": { "workspace": { "internet": "allow", "local": "deny", "tls": "require", "tlsExempt": ["10.0.20.10:11434"] } }
            }),
        );
        assert_eq!(a.put_state(ok).await.unwrap(), 6);
        assert_eq!(a.health()["contract"], 2);
        assert_eq!(a.health()["rendezvous"]["W1"]["idle"], 0);
    }

    #[test]
    fn tls_changes_that_drain() {
        let mk = |tls: &str, exempt: Vec<&str>| -> State {
            serde_json::from_value(json!({ "revision": 1, "workspaces": [{ "id": "W1", "listeners": { "workspace": { "address": "10.9.0.2" } }, "proxyPort": 3128,
                "policy": { "containers": { "internet": "ask", "local": "deny", "tls": tls, "tlsExempt": exempt } } }] }))
            .unwrap()
        };
        let c = vec![("W1".to_string(), Subject::Containers)];
        assert_eq!(tls_drains(&mk("allow-plain", vec![]), &mk("require", vec![])), c, "switch to require");
        assert!(tls_drains(&mk("require", vec![]), &mk("allow-plain", vec![])).is_empty(), "switch to allow-plain");
        assert!(tls_drains(&mk("require", vec!["a.com"]), &mk("require", vec!["a.com", "b.com"])).is_empty(), "added");
        assert_eq!(tls_drains(&mk("require", vec!["a.com", "b.com"]), &mk("require", vec!["b.com"])), c, "removed");
        assert!(
            tls_drains(&mk("allow-plain", vec!["a.com"]), &mk("allow-plain", vec![])).is_empty(),
            "removed, not on require"
        );
        assert!(
            tls_drains(&State::default(), &mk("require", vec![])).is_empty(),
            "a new workspace has nothing to drain"
        );
    }
}
