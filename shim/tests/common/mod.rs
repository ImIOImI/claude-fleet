//! A stand-in gateway: TLS 1.3 + client certs + an h2 server that answers CONNECT the way the
//! link listener does (CONTRACT v2), with test certs from rcgen.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use h2::{RecvStream, SendStream};
use http::{Method, Response, StatusCode};
use rcgen::{BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, KeyPair, SanType};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::server::WebPkiClientVerifier;
use rustls::{RootCertStore, ServerConfig};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::timeout;

pub const SAN: &str = "spiffe://fleet/ws/01test";

#[allow(deprecated)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

pub struct Ca {
    cert: rcgen::Certificate,
    key: KeyPair,
}

impl Ca {
    pub fn new(name: &str) -> Self {
        let mut p = CertificateParams::new(Vec::<String>::new()).unwrap();
        p.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        p.distinguished_name.push(rcgen::DnType::CommonName, name);
        let key = KeyPair::generate().unwrap();
        let cert = p.self_signed(&key).unwrap();
        Self { cert, key }
    }

    pub fn pem(&self) -> String {
        self.cert.pem()
    }

    fn leaf(&self, p: CertificateParams) -> (String, String) {
        let key = KeyPair::generate().unwrap();
        let cert = p.signed_by(&key, &self.cert, &self.key).unwrap();
        (cert.pem(), key.serialize_pem())
    }

    /// A leaf with any mix of DNS, IP and URI SANs and no EKU.
    pub fn leaf_with(&self, dns: &[&str], ips: &[std::net::IpAddr], uri: Option<&str>) -> (String, String) {
        let mut p = CertificateParams::new(dns.iter().map(|d| d.to_string()).collect::<Vec<_>>()).unwrap();
        p.subject_alt_names.extend(ips.iter().map(|ip| SanType::IpAddress(*ip)));
        if let Some(u) = uri {
            p.subject_alt_names.push(SanType::URI(u.try_into().unwrap()));
        }
        self.leaf(p)
    }

    pub fn client(&self, san: &str) -> (String, String) {
        let mut p = CertificateParams::new(Vec::<String>::new()).unwrap();
        p.subject_alt_names = vec![SanType::URI(san.try_into().unwrap())];
        p.extended_key_usages = vec![ExtendedKeyUsagePurpose::ClientAuth];
        self.leaf(p)
    }

    /// A server config for `localhost` signed by this CA that requires client certs from `client_ca`.
    pub fn server(&self, client_ca: &Ca) -> Arc<ServerConfig> {
        let mut p = CertificateParams::new(vec!["localhost".to_string()]).unwrap();
        p.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        let (cert, key) = self.leaf(p);
        let chain: Vec<CertificateDer<'static>> =
            rustls_pemfile::certs(&mut cert.as_bytes()).collect::<Result<_, _>>().unwrap();
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
            rustls_pemfile::pkcs8_private_keys(&mut key.as_bytes())
                .next()
                .unwrap()
                .unwrap()
                .secret_pkcs8_der()
                .to_vec(),
        ));
        let mut roots = RootCertStore::empty();
        roots.add(client_ca.cert.der().clone()).unwrap();
        let verifier = WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider()).build().unwrap();
        let mut cfg = ServerConfig::builder_with_provider(provider())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_client_cert_verifier(verifier)
            .with_single_cert(chain, key)
            .unwrap();
        cfg.alpn_protocols = vec![b"h2".to_vec()];
        Arc::new(cfg)
    }
}

/// Writes `cert.pem`, `key.pem`, `ca.pem` as the app does into `/fleet/link`.
pub fn write_link_dir(dir: &Path, ca: &Ca, san: &str) {
    let (cert, key) = ca.client(san);
    for (name, body) in [("cert.pem", cert), ("key.pem", key), ("ca.pem", ca.pem())] {
        let tmp = dir.join(format!("{name}.tmp"));
        std::fs::write(&tmp, body).unwrap();
        std::fs::rename(tmp, dir.join(name)).unwrap();
    }
}

#[derive(Debug)]
pub enum Event {
    Conn { san: String },
    Stream { authority: String },
    Control(String),
}

pub type BrokerStream = (SendStream<Bytes>, RecvStream);

pub struct Gateway {
    pub addr: SocketAddr,
    pub events: mpsc::UnboundedReceiver<Event>,
    pub broker: mpsc::UnboundedReceiver<BrokerStream>,
    control: Arc<Mutex<Option<SendStream<Bytes>>>>,
    tasks: Arc<Mutex<Vec<JoinHandle<()>>>>,
    pool: Option<(u64, u64)>,
}

impl Gateway {
    pub async fn start(cfg: Arc<ServerConfig>, addr: SocketAddr) -> Self {
        // An aborted previous instance drops its listener asynchronously.
        let mut tries = 0;
        let listener = loop {
            match TcpListener::bind(addr).await {
                Ok(l) => break l,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < 100 => {
                    tries += 1;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(e) => panic!("bind {addr}: {e}"),
            }
        };
        let addr = listener.local_addr().unwrap();
        let (ev_tx, events) = mpsc::unbounded_channel();
        let (br_tx, broker) = mpsc::unbounded_channel();
        let control = Arc::new(Mutex::new(None));
        let tasks: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::default();
        let acceptor = tokio_rustls::TlsAcceptor::from(cfg);
        let (t2, c2) = (tasks.clone(), control.clone());
        let accept = tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else { return };
                // As Envoy does; without it Nagle holds the DATA after the 200 HEADERS.
                let _ = tcp.set_nodelay(true);
                let (acceptor, ev_tx, br_tx, c2) = (acceptor.clone(), ev_tx.clone(), br_tx.clone(), c2.clone());
                let t3 = t2.clone();
                let h = tokio::spawn(async move {
                    let Ok(tls) = acceptor.accept(tcp).await else { return };
                    let san = tls
                        .get_ref()
                        .1
                        .peer_certificates()
                        .and_then(|c| c.first())
                        .map(|c| spiffe_of(c.as_ref()))
                        .unwrap_or_default();
                    let _ = ev_tx.send(Event::Conn { san });
                    let Ok(mut conn) = h2::server::handshake(tls).await else { return };
                    while let Some(Ok((req, respond))) = conn.accept().await {
                        let h = tokio::spawn(serve_stream(req, respond, ev_tx.clone(), br_tx.clone(), c2.clone()));
                        t3.lock().unwrap().push(h);
                    }
                });
                t2.lock().unwrap().push(h);
            }
        });
        tasks.lock().unwrap().push(accept);
        Self { addr, events, broker, control, tasks, pool: None }
    }

    /// Drops the listener and every connection, like a gateway restart.
    pub fn stop(&self) {
        for t in self.tasks.lock().unwrap().drain(..) {
            t.abort();
        }
    }

    pub fn send_control(&self, line: &str) {
        let mut c = self.control.lock().unwrap();
        c.as_mut().expect("control stream open").send_data(Bytes::from(format!("{line}\n")), false).unwrap();
    }

    pub async fn next_event(&mut self, wait: Duration, mut pred: impl FnMut(&Event) -> bool) -> Option<Event> {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            match tokio::time::timeout_at(deadline, self.events.recv()).await {
                Ok(Some(e)) if pred(&e) => return Some(e),
                Ok(Some(_)) => continue,
                _ => return None,
            }
        }
    }

    /// The next `pool` or `hello` frame matching `pred`.
    pub async fn control_frame(
        &mut self,
        wait: Duration,
        pred: impl Fn(&serde_json::Value) -> bool,
    ) -> serde_json::Value {
        let e = self
            .next_event(wait, |e| match e {
                Event::Control(l) => serde_json::from_str(l).map(|v| pred(&v)).unwrap_or(false),
                _ => false,
            })
            .await
            .expect("control frame");
        let Event::Control(l) = e else { unreachable!() };
        let v: serde_json::Value = serde_json::from_str(&l).unwrap();
        if let (Some(i), Some(a)) = (v["idle"].as_u64(), v["active"].as_u64()) {
            self.pool = Some((i, a));
        }
        v
    }

    /// Waits until the last `{idle, active}` the shim reported (hello or pool) satisfies `pred`.
    pub async fn wait_pool(&mut self, wait: Duration, pred: impl Fn(u64, u64) -> bool) {
        if self.pool.is_some_and(|(i, a)| pred(i, a)) {
            return;
        }
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            self.control_frame(left, |v| v["t"] == "pool" || v["t"] == "hello").await;
            if self.pool.is_some_and(|(i, a)| pred(i, a)) {
                return;
            }
        }
    }

    pub async fn broker_stream(&mut self, wait: Duration) -> Option<BrokerStream> {
        timeout(wait, self.broker.recv()).await.ok().flatten()
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The SAN URI in a DER certificate, found by its prefix (enough for test certs).
fn spiffe_of(der: &[u8]) -> String {
    let p = b"spiffe://";
    // The byte before an IA5String value is its (short-form) length.
    der.windows(p.len())
        .position(|w| w == p)
        .map(|i| String::from_utf8_lossy(&der[i..i + der[i - 1] as usize]).into_owned())
        .unwrap_or_default()
}

async fn serve_stream(
    req: http::Request<RecvStream>,
    mut respond: h2::server::SendResponse<Bytes>,
    ev: mpsc::UnboundedSender<Event>,
    broker: mpsc::UnboundedSender<BrokerStream>,
    control: Arc<Mutex<Option<SendStream<Bytes>>>>,
) {
    let authority = req.uri().authority().map(|a| a.to_string()).unwrap_or_default();
    if req.method() != Method::CONNECT {
        let _ = respond.send_response(Response::builder().status(405).body(()).unwrap(), true);
        return;
    }
    let ok = || Response::builder().status(StatusCode::OK).body(()).unwrap();
    let _ = ev.send(Event::Stream { authority: authority.clone() });
    let mut rx = req.into_body();
    match authority.as_str() {
        "proxy.fleet.internal:3128" | "mcp.fleet.internal:7071" | "docker.fleet.internal:7072" => {
            let Ok(mut tx) = respond.send_response(ok(), false) else { return };
            let _ = tx.send_data(Bytes::from(format!("{authority}\n")), false);
            while let Some(Ok(b)) = rx.data().await {
                let _ = rx.flow_control().release_capacity(b.len());
                if tx.send_data(b, false).is_err() {
                    return;
                }
            }
            let _ = tx.send_data(Bytes::new(), true);
        }
        "broker.fleet.internal:7070" => {
            let Ok(tx) = respond.send_response(ok(), false) else { return };
            let _ = broker.send((tx, rx));
        }
        "control.fleet.internal:7069" => {
            let Ok(tx) = respond.send_response(ok(), false) else { return };
            *control.lock().unwrap() = Some(tx);
            let mut buf = Vec::new();
            while let Some(Ok(b)) = rx.data().await {
                let _ = rx.flow_control().release_capacity(b.len());
                buf.extend_from_slice(&b);
                while let Some(i) = buf.iter().position(|&c| c == b'\n') {
                    let line: Vec<u8> = buf.drain(..=i).collect();
                    let _ = ev.send(Event::Control(String::from_utf8_lossy(&line[..i]).into_owned()));
                }
            }
        }
        _ => {
            let _ = respond.send_response(Response::builder().status(404).body(()).unwrap(), true);
        }
    }
}

/// A loopback echo server standing in for the broker.
pub async fn echo_server() -> SocketAddr {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    addr
}

pub fn free_port() -> SocketAddr {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap()
}

/// Connects to a shim listener and reads the authority line the stand-in gateway writes first.
pub async fn open_local(addr: SocketAddr) -> (TcpStream, String) {
    let mut s = TcpStream::connect(addr).await.unwrap();
    let _ = s.set_nodelay(true);
    let mut line = Vec::new();
    let mut b = [0u8; 1];
    timeout(Duration::from_secs(10), async {
        while s.read_exact(&mut b).await.is_ok() && b[0] != b'\n' {
            line.push(b[0]);
        }
    })
    .await
    .expect("authority line");
    (s, String::from_utf8(line).unwrap())
}

pub async fn echo_roundtrip(s: &mut TcpStream, msg: &[u8]) {
    s.write_all(msg).await.unwrap();
    let mut got = vec![0u8; msg.len()];
    timeout(Duration::from_secs(5), s.read_exact(&mut got)).await.expect("echo").unwrap();
    assert_eq!(got, msg);
}
