use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use h2::client::{Connection, SendRequest};
use h2::{Ping, RecvStream, SendStream};
use http::{Method, Request, StatusCode};
use rustls::pki_types::ServerName;
use rustls::ClientConfig;
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::time::{sleep, timeout, Instant};
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use crate::config::Config;
use crate::log;
use crate::tls::CertSet;

/// The current link. `gen` changes on every new TLS connection.
#[derive(Clone)]
pub struct LinkHandle {
    pub gen: u64,
    send: SendRequest<Bytes>,
}

pub type LinkRx = watch::Receiver<Option<LinkHandle>>;

#[derive(Debug)]
pub enum OpenError {
    /// The link broke while opening; another link may succeed.
    Link(String),
    /// The gateway answered the CONNECT with something other than 200.
    Status(StatusCode),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Link(e) => write!(f, "link: {e}"),
            Self::Status(s) => write!(f, "gateway answered {s}"),
        }
    }
}

/// Opens one CONNECT stream for `authority` on the link.
pub async fn open(link: &LinkHandle, authority: &str) -> Result<(SendStream<Bytes>, RecvStream), OpenError> {
    let send = link.send.clone().ready().await.map_err(|e| OpenError::Link(e.to_string()))?;
    let mut send = send;
    let req = Request::builder().method(Method::CONNECT).uri(authority).body(()).expect("static CONNECT request");
    let (resp, tx) = send.send_request(req, false).map_err(|e| OpenError::Link(e.to_string()))?;
    let resp = resp.await.map_err(|e| OpenError::Link(e.to_string()))?;
    if resp.status() != StatusCode::OK {
        return Err(OpenError::Status(resp.status()));
    }
    Ok((tx, resp.into_body()))
}

/// Waits until a link is up, or until `deadline`.
pub async fn wait_link(rx: &mut LinkRx, deadline: Instant) -> Option<LinkHandle> {
    wait_link_not(rx, None, deadline).await
}

/// Waits for a link whose generation isn't `not`.
pub async fn wait_link_not(rx: &mut LinkRx, not: Option<u64>, deadline: Instant) -> Option<LinkHandle> {
    let fut = rx.wait_for(|l| l.as_ref().is_some_and(|h| Some(h.gen) != not));
    match tokio::time::timeout_at(deadline, fut).await {
        Ok(Ok(l)) => l.clone(),
        _ => None,
    }
}

/// Resolves once the published link is no longer generation `gen`.
pub async fn superseded(rx: &mut LinkRx, gen: u64) {
    let _ = rx.wait_for(|l| l.as_ref().map(|h| h.gen) != Some(gen)).await;
}

/// Exponential backoff: `min`, doubling, capped at `max`.
pub struct Backoff {
    cur: Duration,
    min: Duration,
    max: Duration,
}

impl Backoff {
    pub fn new(min: Duration, max: Duration) -> Self {
        Self { cur: min, min, max }
    }

    pub fn next_delay(&mut self) -> Duration {
        let d = self.cur;
        self.cur = (self.cur * 2).min(self.max);
        d
    }

    pub fn reset(&mut self) {
        self.cur = self.min;
    }
}

type H2Conn = Connection<TlsStream<TcpStream>, Bytes>;

async fn connect(cfg: &Config, tls: Arc<ClientConfig>) -> Result<(SendRequest<Bytes>, H2Conn), String> {
    let t = cfg.timing.connect_timeout;
    let tcp = timeout(t, TcpStream::connect(&cfg.gateway))
        .await
        .map_err(|_| "connect timed out".to_string())?
        .map_err(|e| format!("connect: {e}"))?;
    let _ = tcp.set_nodelay(true);
    let name = ServerName::try_from(cfg.server_name.clone()).map_err(|e| format!("server name: {e}"))?;
    let tls = timeout(t, TlsConnector::from(tls).connect(name, tcp))
        .await
        .map_err(|_| "TLS handshake timed out".to_string())?
        .map_err(|e| format!("TLS: {e}"))?;
    if tls.get_ref().1.alpn_protocol() != Some(b"h2") {
        return Err("gateway did not negotiate h2".into());
    }
    let (send, conn) = h2::client::Builder::new()
        .initial_connection_window_size(1 << 20)
        .handshake(tls)
        .await
        .map_err(|e| format!("h2: {e}"))?;
    Ok((send, conn))
}

/// Drives the connection and PINGs it; returns why it ended.
async fn drive(mut conn: H2Conn, interval: Duration, ping_timeout: Duration) -> String {
    let Some(mut pp) = conn.ping_pong() else { return "no ping handle".into() };
    let keepalive = async move {
        loop {
            sleep(interval).await;
            match timeout(ping_timeout, pp.ping(Ping::opaque())).await {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => return format!("ping: {e}"),
                Err(_) => return "ping timed out".to_string(),
            }
        }
    };
    tokio::select! {
        r = conn => match r { Ok(()) => "closed by gateway".into(), Err(e) => e.to_string() },
        r = keepalive => r,
    }
}

/// Keeps one link up and publishes it on `tx`. Returns only when the cert dir can't be used.
pub async fn run(cfg: Arc<Config>, tx: watch::Sender<Option<LinkHandle>>) -> Result<(), String> {
    let mut backoff = Backoff::new(cfg.timing.backoff_min, cfg.timing.backoff_max);
    let mut gen = 0u64;
    let mut last_err = String::new();
    loop {
        let certs = CertSet::read(&cfg.cert_dir).map_err(|e| format!("cert dir: {e}"))?;
        let tls = certs.client_config()?;
        let (send, conn) = match connect(&cfg, tls).await {
            Ok(c) => c,
            Err(e) => {
                if e != last_err {
                    log!("link to {} failed: {e}; retrying", cfg.gateway);
                    last_err = e;
                }
                sleep(backoff.next_delay()).await;
                continue;
            }
        };
        last_err.clear();
        backoff.reset();
        gen += 1;
        tx.send_replace(Some(LinkHandle { gen, send }));
        log!("link up to {}", cfg.gateway);
        let mut certs = certs;
        let mut task = tokio::spawn(drive(conn, cfg.timing.ping_interval, cfg.timing.ping_timeout));
        loop {
            tokio::select! {
                r = &mut task => {
                    tx.send_if_modified(|l| {
                        let same = l.as_ref().is_some_and(|h| h.gen == gen);
                        if same { *l = None; }
                        same
                    });
                    log!("link down: {}", r.unwrap_or_else(|e| e.to_string()));
                    break;
                }
                _ = sleep(cfg.timing.cert_poll) => {
                    let Ok(new) = CertSet::read(&cfg.cert_dir) else { continue };
                    if new == certs {
                        continue;
                    }
                    // Open the new link before retiring the old one; streams on the old one finish there.
                    let swapped = match new.client_config() {
                        Ok(tls) => connect(&cfg, tls).await,
                        Err(e) => Err(e),
                    };
                    match swapped {
                        Ok((send, conn)) => {
                            gen += 1;
                            tx.send_replace(Some(LinkHandle { gen, send }));
                            log!("link cert rotated; new link up");
                            certs = new;
                            task = tokio::spawn(drive(conn, cfg.timing.ping_interval, cfg.timing.ping_timeout));
                        }
                        Err(e) => log!("link cert rotated but the new link failed: {e}; keeping the current one"),
                    }
                }
            }
        }
        sleep(backoff.next_delay()).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_cap_and_resets() {
        let mut b = Backoff::new(Duration::from_millis(250), Duration::from_secs(10));
        let got: Vec<u64> = (0..8).map(|_| b.next_delay().as_millis() as u64).collect();
        assert_eq!(got, [250, 500, 1000, 2000, 4000, 8000, 10000, 10000]);
        b.reset();
        assert_eq!(b.next_delay(), Duration::from_millis(250));
    }
}
