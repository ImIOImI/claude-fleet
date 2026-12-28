//! Broker rendezvous (D278, D292). A linked workspace's shim keeps idle
//! `CONNECT broker.fleet.internal:7070` streams open; Envoy delivers each one
//! here (`base`) behind a PROXY v2 header naming the workspace. The app's
//! broker connections arrive the same way on `base + 1`. Each app connection
//! is paired with one idle stream: gatekeeper writes `0x01` on the stream (the
//! shim then dials the broker) and copies bytes both ways. The shim's pool
//! control stream (`base + 2`) carries `want` frames asking for more idle
//! streams.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use crate::state::State;

/// Idle streams the shim keeps unasked.
pub const FLOOR: usize = 2;
pub const CAP_IDLE: usize = 32;
pub const CAP_ACTIVE: usize = 64;
const KEEPALIVE: Duration = Duration::from_secs(15);
const HEADER_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub struct Timing {
    /// How long an app connection waits for an idle stream.
    pub wait: Duration,
    /// Idle streams above the floor unused this long are closed.
    pub shrink: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing { wait: Duration::from_secs(5), shrink: Duration::from_secs(60) }
    }
}

/// Hands an app connection to an idle stream's task.
type IdleHandle = oneshot::Sender<TcpStream>;

struct Idle {
    id: u64,
    since: Instant,
    handle: IdleHandle,
}

#[derive(Default)]
struct Pool {
    idle: VecDeque<Idle>,
    active: usize,
    waiting: VecDeque<(u64, oneshot::Sender<IdleHandle>)>,
    /// `want` frames sent.
    wants: u64,
    /// Streams asked for that haven't arrived.
    pending: usize,
    pending_since: Option<Instant>,
    control: Option<(u64, mpsc::UnboundedSender<String>)>,
}

impl Pool {
    /// Asks the shim for enough idle streams to cover the waiting app
    /// connections plus the floor, minus what it has or was already asked for.
    fn demand(&mut self) {
        if self.pending_since.is_some_and(|t| t.elapsed() > Duration::from_secs(5)) {
            self.pending = 0;
            self.pending_since = None;
        }
        let Some((_, tx)) = &self.control else { return };
        let need = self.waiting.len() + FLOOR;
        let have = self.idle.len() + self.pending;
        let room = CAP_IDLE.saturating_sub(have);
        let n = need.saturating_sub(have).min(room);
        if n == 0 {
            return;
        }
        if tx.send(json!({ "t": "want", "broker": n }).to_string()).is_ok() {
            self.wants += 1;
            self.pending += n;
            self.pending_since = Some(Instant::now());
        }
    }
}

#[derive(Default)]
struct Inner {
    linked: HashSet<String>,
    pools: HashMap<String, Pool>,
    next: u64,
}

pub struct Rendezvous {
    inner: Mutex<Inner>,
    timing: Timing,
}

/// PROXY v2: the workspace id from TLV 0xE0. Reads exactly the header.
pub async fn read_proxy_tlv(s: &mut TcpStream) -> Result<String, String> {
    const SIG: &[u8; 12] = b"\r\n\r\n\0\r\nQUIT\n";
    let mut head = [0u8; 16];
    s.read_exact(&mut head).await.map_err(|e| format!("proxy header: {e}"))?;
    if &head[..12] != SIG || head[12] >> 4 != 2 {
        return Err("not a PROXY v2 header".into());
    }
    let len = u16::from_be_bytes([head[14], head[15]]) as usize;
    let mut body = vec![0u8; len];
    s.read_exact(&mut body).await.map_err(|e| format!("proxy header: {e}"))?;
    let skip = match head[13] >> 4 {
        0 => 0,
        1 => 12,
        2 => 36,
        3 => 216,
        f => return Err(format!("proxy header: family {f}")),
    };
    parse_tlvs(body.get(skip..).ok_or("proxy header: short address block")?)
}

fn parse_tlvs(mut b: &[u8]) -> Result<String, String> {
    while b.len() >= 3 {
        let (ty, len) = (b[0], u16::from_be_bytes([b[1], b[2]]) as usize);
        let v = b.get(3..3 + len).ok_or("proxy header: short TLV")?;
        if u32::from(ty) == crate::xds::TLV_WORKSPACE {
            return String::from_utf8(v.to_vec()).map_err(|_| "proxy header: bad workspace TLV".into());
        }
        b = &b[3 + len..];
    }
    Err("proxy header: no workspace TLV".into())
}

impl Rendezvous {
    pub fn new(timing: Timing) -> Arc<Rendezvous> {
        Arc::new(Rendezvous { inner: Mutex::new(Inner::default()), timing })
    }

    /// Only linked workspaces have pools; others' streams are refused.
    pub fn sync(&self, state: &State) {
        let mut inner = self.inner.lock().unwrap();
        inner.linked = state.workspaces.iter().filter(|w| w.link.is_some()).map(|w| w.id.clone()).collect();
        let linked = inner.linked.clone();
        inner.pools.retain(|id, _| linked.contains(id));
    }

    pub fn health(&self) -> serde_json::Value {
        let inner = self.inner.lock().unwrap();
        let mut out = serde_json::Map::new();
        for id in &inner.linked {
            let p = inner.pools.get(id);
            out.insert(
                id.clone(),
                json!({
                    "idle": p.map_or(0, |p| p.idle.len()),
                    "active": p.map_or(0, |p| p.active),
                    "waiting": p.map_or(0, |p| p.waiting.len()),
                    "wants": p.map_or(0, |p| p.wants),
                }),
            );
        }
        serde_json::Value::Object(out)
    }

    fn next_id(inner: &mut Inner) -> u64 {
        inner.next += 1;
        inner.next
    }

    /// A shim's idle broker stream. Held until an app connection takes it,
    /// the shim closes it, or it's shrunk away.
    async fn shim_stream(self: Arc<Self>, mut s: TcpStream, ws: String) {
        let (tx, rx) = oneshot::channel::<TcpStream>();
        let id = {
            let mut inner = self.inner.lock().unwrap();
            if !inner.linked.contains(&ws) {
                return;
            }
            let id = Self::next_id(&mut inner);
            let pool = inner.pools.entry(ws.clone()).or_default();
            pool.pending = pool.pending.saturating_sub(1);
            let mut handle = Some(tx);
            // A waiting app connection takes the stream straight away.
            while let Some((_, w)) = pool.waiting.pop_front() {
                match w.send(handle.take().unwrap()) {
                    Ok(()) => {
                        pool.active += 1;
                        break;
                    }
                    Err(h) => handle = Some(h),
                }
            }
            if let Some(h) = handle {
                if pool.idle.len() >= CAP_IDLE {
                    return;
                }
                pool.idle.push_back(Idle { id, since: Instant::now(), handle: h });
            } else {
                pool.demand();
            }
            id
        };
        let mut rx = rx;
        let mut probe = [0u8; 1];
        let app = tokio::select! {
            r = &mut rx => r.ok(),
            // EOF (the link closed) or unexpected bytes: drop the stream.
            _ = s.read(&mut probe) => None,
        };
        let Some(mut app) = app else {
            let mut inner = self.inner.lock().unwrap();
            if let Some(p) = inner.pools.get_mut(&ws) {
                p.idle.retain(|i| i.id != id);
            }
            return;
        };
        if s.write_all(&[1]).await.is_ok() {
            let _ = tokio::io::copy_bidirectional(&mut app, &mut s).await;
        }
        let mut inner = self.inner.lock().unwrap();
        if let Some(p) = inner.pools.get_mut(&ws) {
            p.active = p.active.saturating_sub(1);
        }
    }

    /// An app broker connection: paired with an idle stream, or closed when
    /// none arrives in time.
    async fn app_conn(self: Arc<Self>, mut app: TcpStream, ws: String) {
        let deadline = Instant::now() + self.timing.wait;
        loop {
            let (wait_id, rx) = {
                let mut inner = self.inner.lock().unwrap();
                if !inner.linked.contains(&ws) {
                    return;
                }
                let id = Self::next_id(&mut inner);
                let pool = inner.pools.entry(ws.clone()).or_default();
                if pool.active < CAP_ACTIVE {
                    if let Some(i) = pool.idle.pop_back() {
                        pool.active += 1;
                        pool.demand();
                        drop(inner);
                        match i.handle.send(app) {
                            Ok(()) => return,
                            Err(back) => {
                                // That stream's task already ended.
                                app = back;
                                let mut inner = self.inner.lock().unwrap();
                                if let Some(p) = inner.pools.get_mut(&ws) {
                                    p.active = p.active.saturating_sub(1);
                                }
                                continue;
                            }
                        }
                    }
                }
                let (tx, rx) = oneshot::channel();
                pool.waiting.push_back((id, tx));
                pool.demand();
                (id, rx)
            };
            match tokio::time::timeout_at(deadline, rx).await {
                Ok(Ok(handle)) => match handle.send(app) {
                    Ok(()) => return,
                    Err(back) => {
                        app = back;
                        let mut inner = self.inner.lock().unwrap();
                        if let Some(p) = inner.pools.get_mut(&ws) {
                            p.active = p.active.saturating_sub(1);
                        }
                    }
                },
                _ => {
                    let mut inner = self.inner.lock().unwrap();
                    if let Some(p) = inner.pools.get_mut(&ws) {
                        p.waiting.retain(|(i, _)| *i != wait_id);
                    }
                    if Instant::now() >= deadline {
                        tracing::info!("broker rendezvous {ws}: no idle stream in {:?}", self.timing.wait);
                        return;
                    }
                }
            }
        }
    }

    /// The shim's pool control stream; a newer one replaces the older.
    async fn control(self: Arc<Self>, s: TcpStream, ws: String) {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let id = {
            let mut inner = self.inner.lock().unwrap();
            if !inner.linked.contains(&ws) {
                return;
            }
            let id = Self::next_id(&mut inner);
            let pool = inner.pools.entry(ws.clone()).or_default();
            pool.control = Some((id, tx));
            pool.pending = 0;
            pool.pending_since = None;
            id
        };
        let (r, mut w) = s.into_split();
        let writer = tokio::spawn(async move {
            let mut tick = tokio::time::interval(KEEPALIVE);
            tick.tick().await;
            loop {
                let line = tokio::select! {
                    m = rx.recv() => match m { Some(m) => m, None => return },
                    _ = tick.tick() => String::new(),
                };
                if w.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                    return;
                }
            }
        });
        let mut lines = BufReader::new(r).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            if v["t"] == "hello" || v["t"] == "pool" {
                tracing::debug!("broker pool {ws}: shim reports idle {} active {}", v["idle"], v["active"]);
                let mut inner = self.inner.lock().unwrap();
                if let Some(p) = inner.pools.get_mut(&ws) {
                    p.demand();
                }
            }
        }
        writer.abort();
        let mut inner = self.inner.lock().unwrap();
        if let Some(p) = inner.pools.get_mut(&ws) {
            if p.control.as_ref().is_some_and(|(i, _)| *i == id) {
                p.control = None;
            }
        }
    }

    /// Closes idle streams above the floor that went unused for `shrink`.
    pub fn shrink(&self) {
        let mut inner = self.inner.lock().unwrap();
        for p in inner.pools.values_mut() {
            while p.idle.len() > FLOOR && p.idle.front().is_some_and(|i| i.since.elapsed() >= self.timing.shrink) {
                p.idle.pop_front();
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Shim,
    App,
    Control,
}

async fn accept_loop(r: Arc<Rendezvous>, l: TcpListener, kind: Kind) {
    loop {
        let Ok((mut s, _)) = l.accept().await else { continue };
        let r = r.clone();
        tokio::spawn(async move {
            let ws = match tokio::time::timeout(HEADER_TIMEOUT, read_proxy_tlv(&mut s)).await {
                Ok(Ok(ws)) => ws,
                Ok(Err(e)) => return tracing::debug!("rendezvous: {e}"),
                Err(_) => return,
            };
            let _ = s.set_nodelay(true);
            match kind {
                Kind::Shim => r.shim_stream(s, ws).await,
                Kind::App => r.app_conn(s, ws).await,
                Kind::Control => r.control(s, ws).await,
            }
        });
    }
}

/// Binds `base` (shim streams), `base + 1` (app) and `base + 2` (control).
pub async fn serve(r: Arc<Rendezvous>, base: SocketAddr) -> std::io::Result<()> {
    let at = |o: u16| SocketAddr::new(base.ip(), base.port() + o);
    let shim = TcpListener::bind(at(0)).await?;
    let app = TcpListener::bind(at(1)).await?;
    let ctl = TcpListener::bind(at(2)).await?;
    tracing::info!("broker rendezvous on {}..{}", at(0), at(2).port());
    let shrink = {
        let r = r.clone();
        async move {
            let every = (r.timing.shrink / 4).clamp(Duration::from_millis(100), Duration::from_secs(5));
            let mut t = tokio::time::interval(every);
            loop {
                t.tick().await;
                r.shrink();
            }
        }
    };
    tokio::join!(
        accept_loop(r.clone(), shim, Kind::Shim),
        accept_loop(r.clone(), app, Kind::App),
        accept_loop(r.clone(), ctl, Kind::Control),
        shrink
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use tokio::io::AsyncBufReadExt;

    fn header(ws: &str) -> Vec<u8> {
        let mut tlv = vec![0xE0u8];
        tlv.extend((ws.len() as u16).to_be_bytes());
        tlv.extend(ws.as_bytes());
        let mut b = b"\r\n\r\n\0\r\nQUIT\n".to_vec();
        b.extend([0x21, 0x11]);
        b.extend(((12 + tlv.len()) as u16).to_be_bytes());
        b.extend([127, 0, 0, 1, 127, 0, 0, 1, 0, 1, 0, 2]);
        b.extend(tlv);
        b
    }

    fn state(ids: &[&str]) -> State {
        let ws: Vec<Value> = ids
            .iter()
            .enumerate()
            .map(|(i, id)| {
                json!({
                    "id": id,
                    "link": { "san": format!("spiffe://fleet/ws/{}", id.to_ascii_lowercase()), "port": 7443 },
                    "listeners": { "workspace": { "address": format!("10.0.{i}.2") } },
                    "proxyPort": 3128
                })
            })
            .collect();
        serde_json::from_value(json!({ "revision": 1, "workspaces": ws })).unwrap()
    }

    async fn start(timing: Timing) -> (Arc<Rendezvous>, SocketAddr) {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        // Three consecutive free ports, probed.
        let mut base = port;
        loop {
            let ok = (0..3).all(|o| std::net::TcpListener::bind(("127.0.0.1", base + o)).is_ok());
            if ok {
                break;
            }
            base += 3;
        }
        let r = Rendezvous::new(timing);
        r.sync(&state(&["WSA"]));
        let addr: SocketAddr = ([127, 0, 0, 1], base).into();
        tokio::spawn(serve(r.clone(), addr));
        tokio::time::sleep(Duration::from_millis(50)).await;
        (r, addr)
    }

    async fn dial(addr: SocketAddr, offset: u16, ws: &str) -> TcpStream {
        let mut s = TcpStream::connect(SocketAddr::new(addr.ip(), addr.port() + offset)).await.unwrap();
        s.write_all(&header(ws)).await.unwrap();
        s
    }

    #[test]
    fn tlv_parsing() {
        assert_eq!(parse_tlvs(&[0x01, 0, 1, 9, 0xE0, 0, 2, b'w', b'1']).unwrap(), "w1");
        assert!(parse_tlvs(&[0x01, 0, 1, 9]).is_err());
        assert!(parse_tlvs(&[0xE0, 0, 9, b'w']).is_err(), "short");
    }

    async fn wait_until(mut f: impl FnMut() -> bool) {
        for _ in 0..200 {
            if f() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("condition never held");
    }

    #[tokio::test]
    async fn pairs_wants_and_shrinks() {
        let (r, addr) = start(Timing { wait: Duration::from_millis(500), shrink: Duration::from_millis(300) }).await;
        let h = |k: &str| r.health()["WSA"][k].as_u64().unwrap();

        // Control stream first; an app connection with no idle stream gets a want.
        let ctl = dial(addr, 2, "WSA").await;
        let mut ctl = BufReader::new(ctl);
        ctl.get_mut().write_all(b"{\"t\":\"hello\",\"v\":1,\"idle\":0,\"active\":0}\n").await.unwrap();
        let mut line = String::new();
        ctl.read_line(&mut line).await.unwrap();
        assert_eq!(line.trim(), r#"{"broker":2,"t":"want"}"#, "floor");

        let mut app = dial(addr, 1, "WSA").await;
        line.clear();
        ctl.read_line(&mut line).await.unwrap();
        assert_eq!(line.trim(), r#"{"broker":1,"t":"want"}"#, "waiting + floor - idle - pending");

        // A shim stream arrives: the waiting app takes it, the shim sees 0x01.
        let mut shim = dial(addr, 0, "WSA").await;
        let mut b = [0u8; 1];
        shim.read_exact(&mut b).await.unwrap();
        assert_eq!(b, [1]);
        app.write_all(b"ping").await.unwrap();
        let mut got = [0u8; 4];
        shim.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"ping");
        shim.write_all(b"pong").await.unwrap();
        app.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"pong");
        assert_eq!(h("active"), 1);
        drop((app, shim));
        wait_until(|| r.health()["WSA"]["active"] == 0).await;

        // Idle streams above the floor are closed after `shrink`.
        let mut idle = Vec::new();
        for _ in 0..4 {
            idle.push(dial(addr, 0, "WSA").await);
        }
        wait_until(|| r.health()["WSA"]["idle"] == 4).await;
        wait_until(|| r.health()["WSA"]["idle"] == 2).await;
        let mut closed = 0;
        for s in &mut idle {
            let mut b = [0u8; 1];
            if let Ok(Ok(0)) = tokio::time::timeout(Duration::from_millis(100), s.read(&mut b)).await {
                closed += 1;
            }
        }
        assert_eq!(closed, 2);

        // A stream whose link closes leaves the pool.
        drop(idle);
        wait_until(|| r.health()["WSA"]["idle"] == 0).await;
        assert!(h("wants") >= 2);
    }

    #[tokio::test]
    async fn waits_then_gives_up_and_refuses_unknown() {
        let (r, addr) = start(Timing { wait: Duration::from_millis(300), shrink: Duration::from_secs(60) }).await;
        let t = Instant::now();
        let mut app = dial(addr, 1, "WSA").await;
        let mut b = [0u8; 1];
        assert_eq!(app.read(&mut b).await.unwrap(), 0);
        assert!(t.elapsed() >= Duration::from_millis(250));
        assert_eq!(r.health()["WSA"]["waiting"], 0);

        // Not a linked workspace: closed at once.
        let mut s = dial(addr, 0, "OTHER").await;
        assert_eq!(s.read(&mut b).await.unwrap(), 0);
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(b"GET / HTTP/1.1\r\n\r\n\r\n\r\n\r\n").await.unwrap();
        assert_eq!(s.read(&mut b).await.unwrap_or(0), 0, "no PROXY header");

        // Cap: idle streams beyond 32 are refused.
        let mut keep = Vec::new();
        for _ in 0..CAP_IDLE {
            keep.push(dial(addr, 0, "WSA").await);
        }
        wait_until(|| r.health()["WSA"]["idle"] == CAP_IDLE as u64).await;
        let mut extra = dial(addr, 0, "WSA").await;
        assert_eq!(extra.read(&mut b).await.unwrap(), 0);

        // Leaving state drops the pool.
        r.sync(&state(&[]));
        assert!(r.health().as_object().unwrap().is_empty());
    }
}
