mod common;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use common::*;
use fleet_shim::pool::Pool;
use fleet_shim::{Config, Service, Shim, Timing};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{sleep, timeout, Instant};

const S: Duration = Duration::from_secs(1);

fn timing() -> Timing {
    Timing {
        link_wait: Duration::from_millis(1500),
        backoff_min: Duration::from_millis(50),
        backoff_max: Duration::from_millis(200),
        cert_poll: Duration::from_millis(200),
        pool_report: Duration::from_millis(50),
        ..Timing::default()
    }
}

struct Running {
    addrs: Vec<(Service, SocketAddr)>,
    pool: Option<Arc<Pool>>,
    _task: tokio::task::JoinHandle<Result<(), String>>,
}

impl Running {
    fn addr(&self, svc: Service) -> SocketAddr {
        self.addrs.iter().find(|(s, _)| *s == svc).unwrap().1
    }
}

async fn shim(dir: &std::path::Path, gateway: SocketAddr, svcs: &[Service], broker: Option<SocketAddr>) -> Running {
    let cfg = Config {
        gateway: format!("localhost:{}", gateway.port()),
        server_name: "localhost".into(),
        cert_dir: dir.to_path_buf(),
        listeners: svcs.iter().map(|s| (*s, "127.0.0.1:0".parse().unwrap())).collect(),
        broker,
        timing: timing(),
    };
    let shim = Shim::bind(cfg).await.unwrap();
    let addrs = svcs.iter().map(|s| (*s, shim.local_addr(*s).unwrap())).collect();
    let pool = shim.pool();
    Running { addrs, pool, _task: tokio::spawn(shim.run()) }
}

async fn read_all(s: &mut TcpStream) -> Vec<u8> {
    let mut out = Vec::new();
    let _ = timeout(Duration::from_secs(10), s.read_to_end(&mut out)).await.expect("close");
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn each_port_maps_to_its_authority() {
    let ca = Ca::new("link ca");
    let dir = tempfile::tempdir().unwrap();
    write_link_dir(dir.path(), &ca, SAN);
    let mut gw = Gateway::start(ca.server(&ca), "127.0.0.1:0".parse().unwrap()).await;
    let r = shim(dir.path(), gw.addr, &[Service::Proxy, Service::Mcp, Service::Docker], None).await;

    for svc in [Service::Proxy, Service::Mcp, Service::Docker] {
        let (mut s, authority) = open_local(r.addr(svc)).await;
        assert_eq!(authority, svc.authority());
        echo_roundtrip(&mut s, format!("hello {}", svc.name()).as_bytes()).await;
        // 1 MiB each way exercises flow control on both sides.
        let big: Vec<u8> = (0..1 << 20).map(|i| (i % 251) as u8).collect();
        echo_roundtrip(&mut s, &big).await;
        s.shutdown().await.unwrap();
        assert!(read_all(&mut s).await.is_empty());
    }
    let Some(Event::Conn { san }) = gw.next_event(S, |e| matches!(e, Event::Conn { .. })).await else { panic!() };
    assert_eq!(san, SAN);
    // One TLS connection for every stream.
    assert!(gw.next_event(Duration::from_millis(200), |e| matches!(e, Event::Conn { .. })).await.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn broker_pool_floor_want_pairing_and_cap() {
    let ca = Ca::new("link ca");
    let dir = tempfile::tempdir().unwrap();
    write_link_dir(dir.path(), &ca, SAN);
    let mut gw = Gateway::start(ca.server(&ca), "127.0.0.1:0".parse().unwrap()).await;
    let broker = echo_server().await;
    let r = shim(dir.path(), gw.addr, &[Service::Proxy], Some(broker)).await;

    let hello = gw.control_frame(5 * S, |v| v["t"] == "hello").await;
    assert_eq!(hello["v"], 1);
    let mut idle = Vec::new();
    for _ in 0..2 {
        idle.push(gw.broker_stream(5 * S).await.expect("floor stream"));
    }
    assert!(gw.broker_stream(Duration::from_millis(300)).await.is_none(), "no more than the floor unasked");
    gw.wait_pool(5 * S, |i, a| i == 2 && a == 0).await;

    // Pair one: 0x01 then bytes for the broker; the shim dials it and splices.
    let (mut tx, mut rx) = idle.remove(0);
    tx.send_data(Bytes::from_static(b"\x01ping"), false).unwrap();
    let got = timeout(5 * S, rx.data()).await.unwrap().unwrap().unwrap();
    assert_eq!(&got[..], b"ping");
    let _ = rx.flow_control().release_capacity(got.len());
    // Used one replaced at once while below the floor.
    idle.push(gw.broker_stream(5 * S).await.expect("replacement"));
    gw.wait_pool(5 * S, |i, a| i == 2 && a == 1).await;

    gw.send_control(r#"{"t":"want","broker":3}"#);
    for _ in 0..3 {
        idle.push(gw.broker_stream(5 * S).await.expect("wanted stream"));
    }
    gw.wait_pool(5 * S, |i, _| i == 5).await;

    // Ending the paired stream ends the broker connection and the active count.
    tx.send_data(Bytes::new(), true).unwrap();
    let end = timeout(5 * S, async {
        loop {
            match rx.data().await {
                Some(Ok(b)) if b.is_empty() => continue,
                other => return other.map(|r| r.map_err(|e| e.to_string())),
            }
        }
    })
    .await
    .unwrap();
    assert!(end.is_none(), "{end:?}");
    gw.wait_pool(5 * S, |_, a| a == 0).await;

    // Unknown frames and keepalives are ignored; want never passes the idle cap.
    gw.send_control(r#"{"t":"later"}"#);
    gw.send_control("");
    gw.send_control(r#"{"t":"want","broker":100}"#);
    for _ in 5..32 {
        idle.push(gw.broker_stream(5 * S).await.expect("up to the cap"));
    }
    assert!(gw.broker_stream(Duration::from_millis(500)).await.is_none(), "cap 32 idle");
    gw.wait_pool(5 * S, |i, _| i == 32).await;
    assert_eq!(r.pool.as_ref().unwrap().counts().idle, 32);

    // Gatekeeper shrinking idle streams above the floor: not replaced.
    for _ in 0..30 {
        let (mut tx, _rx) = idle.pop().unwrap();
        tx.send_data(Bytes::new(), true).unwrap();
    }
    gw.wait_pool(5 * S, |i, _| i == 2).await;
    sleep(Duration::from_millis(300)).await;
    assert!(gw.broker_stream(Duration::from_millis(300)).await.is_none(), "shrink isn't refilled");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn broker_pool_survives_link_restart_and_control_reconnects() {
    let ca = Ca::new("link ca");
    let dir = tempfile::tempdir().unwrap();
    write_link_dir(dir.path(), &ca, SAN);
    let mut gw = Gateway::start(ca.server(&ca), "127.0.0.1:0".parse().unwrap()).await;
    let addr = gw.addr;
    let broker = echo_server().await;
    let r = shim(dir.path(), addr, &[Service::Proxy], Some(broker)).await;
    gw.control_frame(5 * S, |v| v["t"] == "hello").await;
    let _a = gw.broker_stream(5 * S).await.unwrap();
    let _b = gw.broker_stream(5 * S).await.unwrap();

    gw.stop();
    drop(gw);
    let mut gw = Gateway::start(ca.server(&ca), addr).await;
    gw.control_frame(10 * S, |v| v["t"] == "hello").await;
    let (mut tx, mut rx) = gw.broker_stream(10 * S).await.expect("floor after reconnect");
    let _b = gw.broker_stream(5 * S).await.expect("floor after reconnect");
    tx.send_data(Bytes::from_static(b"\x01again"), false).unwrap();
    let got = timeout(5 * S, rx.data()).await.unwrap().unwrap().unwrap();
    assert_eq!(&got[..], b"again");
    assert_eq!(r.pool.as_ref().unwrap().counts().active, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn link_down_502_wait_and_reconnect() {
    let ca = Ca::new("link ca");
    let dir = tempfile::tempdir().unwrap();
    write_link_dir(dir.path(), &ca, SAN);
    let addr = free_port();
    let r = shim(dir.path(), addr, &[Service::Proxy, Service::Mcp], None).await;

    // HTTP on the proxy port: 502 with the message after the link wait.
    let t0 = Instant::now();
    let mut s = TcpStream::connect(r.addr(Service::Proxy)).await.unwrap();
    s.write_all(b"GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n").await.unwrap();
    let body = String::from_utf8(read_all(&mut s).await).unwrap();
    assert!(t0.elapsed() >= timing().link_wait, "waited {:?}", t0.elapsed());
    assert!(body.starts_with("HTTP/1.1 502 Bad Gateway\r\n"), "{body}");
    assert!(body
        .ends_with("claude-fleet: the network gateway isn't reachable; it restarts on its own, try again shortly\n"));

    // Anything else, or another port: closed without a byte.
    let mut s = TcpStream::connect(r.addr(Service::Proxy)).await.unwrap();
    s.write_all(b"\x16\x03\x01\x00\x05hello").await.unwrap();
    assert!(read_all(&mut s).await.is_empty());
    let mut s = TcpStream::connect(r.addr(Service::Mcp)).await.unwrap();
    s.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
    assert!(read_all(&mut s).await.is_empty());

    // A connection made while the link is down is carried once it comes up within the wait.
    let waiting = tokio::spawn(open_local(r.addr(Service::Mcp)));
    sleep(Duration::from_millis(300)).await;
    let gw = Gateway::start(ca.server(&ca), addr).await;
    let (mut s, authority) = waiting.await.unwrap();
    assert_eq!(authority, "mcp.fleet.internal:7071");
    echo_roundtrip(&mut s, b"late").await;

    // A gateway restart drops open streams; new ones work after the reconnect.
    gw.stop();
    assert!(read_all(&mut s).await.is_empty());
    drop(gw);
    let _gw = Gateway::start(ca.server(&ca), addr).await;
    let (mut s, _) = open_local(r.addr(Service::Proxy)).await;
    echo_roundtrip(&mut s, b"back").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cert_rotation_opens_a_new_link_and_keeps_open_streams() {
    let ca = Ca::new("link ca");
    let dir = tempfile::tempdir().unwrap();
    write_link_dir(dir.path(), &ca, SAN);
    let mut gw = Gateway::start(ca.server(&ca), "127.0.0.1:0".parse().unwrap()).await;
    let r = shim(dir.path(), gw.addr, &[Service::Proxy], None).await;
    let (mut old, _) = open_local(r.addr(Service::Proxy)).await;
    gw.next_event(S, |e| matches!(e, Event::Conn { .. })).await.unwrap();

    write_link_dir(dir.path(), &ca, "spiffe://fleet/ws/01rotated");
    let Some(Event::Conn { san }) = gw.next_event(5 * S, |e| matches!(e, Event::Conn { .. })).await else {
        panic!("no new link after rotation")
    };
    assert_eq!(san, "spiffe://fleet/ws/01rotated");
    echo_roundtrip(&mut old, b"still here").await;
    let (mut new, _) = open_local(r.addr(Service::Proxy)).await;
    echo_roundtrip(&mut new, b"new link").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_from_another_ca_is_refused() {
    let link_ca = Ca::new("link ca");
    let other = Ca::new("other ca");
    let dir = tempfile::tempdir().unwrap();
    write_link_dir(dir.path(), &link_ca, SAN);
    let _gw = Gateway::start(other.server(&link_ca), "127.0.0.1:0".parse().unwrap()).await;
    let r = shim(dir.path(), _gw.addr, &[Service::Proxy], None).await;
    let mut s = TcpStream::connect(r.addr(Service::Proxy)).await.unwrap();
    s.write_all(b"CONNECT example.com:443 HTTP/1.1\r\n\r\n").await.unwrap();
    assert!(String::from_utf8(read_all(&mut s).await).unwrap().starts_with("HTTP/1.1 502"));
}

#[tokio::test]
async fn unreadable_cert_dir_ends_run() {
    let cfg = Config {
        gateway: "localhost:1".into(),
        server_name: "localhost".into(),
        cert_dir: "/nonexistent/fleet/link".into(),
        listeners: vec![(Service::Proxy, "127.0.0.1:0".parse().unwrap())],
        broker: None,
        timing: timing(),
    };
    let err = timeout(S, Shim::bind(cfg).await.unwrap().run()).await.unwrap().unwrap_err();
    assert!(err.contains("cert dir"), "{err}");
}
