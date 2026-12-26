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
use crate::state::State;
use crate::supervisor::EnvoyStatus;
use crate::xds::Writer;

pub struct App {
    pub gate: Arc<Gate>,
    pub resolver: Arc<Resolver>,
    pub writer: Mutex<Writer>,
    pub envoy: Arc<EnvoyStatus>,
    pub probe: Probe,
}

type Body = BoxBody<Bytes, Infallible>;

const MAX_STATE_BYTES: usize = 8 << 20;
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
        self.gate.set_env(env);
        self.gate.apply(state.clone());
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
