//! The real fleet-shim binary against the real gateway: fleet-gatekeeper v2 and
//! Envoy 1.40.2. Skipped unless `ENVOY_BIN` and `GATEKEEPER_BIN` are set
//! (CI: `.github/workflows/shim.yml`).

mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use common::Ca;
use serde_json::{json, Value};

const ID: &str = "01KWSHIM";
const SAN: &str = "spiffe://fleet/ws/01kwshim";
const LINK_IP: [u8; 4] = [127, 0, 0, 51];

fn bins() -> Option<(PathBuf, PathBuf)> {
    Some((std::env::var_os("ENVOY_BIN")?.into(), std::env::var_os("GATEKEEPER_BIN")?.into()))
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn free_ports(n: u16) -> u16 {
    loop {
        let base = free_port();
        if base < u16::MAX - n && (0..n).all(|o| TcpListener::bind(("127.0.0.1", base + o)).is_ok()) {
            return base;
        }
    }
}

/// Upstreams on a non-loopback address: the gateway never proxies to loopback.
fn primary_ip() -> IpAddr {
    let s = UdpSocket::bind("0.0.0.0:0").unwrap();
    if s.connect("192.0.2.1:9").is_ok() {
        let ip = s.local_addr().unwrap().ip();
        if !ip.is_loopback() && !ip.is_unspecified() {
            return ip;
        }
    }
    let out = Command::new("hostname").arg("-I").output().expect("hostname -I");
    String::from_utf8_lossy(&out.stdout).split_whitespace().find_map(|a| a.parse().ok()).expect("a non-loopback IPv4")
}

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(50));
    }
}

fn echo_server(ip: IpAddr) -> u16 {
    let l = TcpListener::bind((ip, 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while let Ok(n) = s.read(&mut buf) {
                    if n == 0 || s.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
            });
        }
    });
    port
}

fn http_server(ip: IpAddr) -> u16 {
    let l = TcpListener::bind((ip, 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            thread::spawn(move || {
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                while r.read_line(&mut line).is_ok_and(|n| n > 2) {
                    line.clear();
                }
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nhello\n");
            });
        }
    });
    port
}

struct Proc(Child);
impl Drop for Proc {
    fn drop(&mut self) {
        let _ = Command::new("kill").arg(self.0.id().to_string()).status();
        let _ = self.0.wait();
    }
}

fn unix_http(sock: &Path, method: &str, path: &str, body: Option<&Value>) -> (u16, Value) {
    let mut s = UnixStream::connect(sock).unwrap();
    let b = body.map(|v| v.to_string()).unwrap_or_default();
    write!(s, "{method} {path} HTTP/1.1\r\nHost: gk\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
        .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let code = out[9..12].parse().unwrap();
    (code, serde_json::from_str(out.split_once("\r\n\r\n").map(|x| x.1).unwrap_or("")).unwrap_or(Value::Null))
}

fn write_pem(dir: &Path, name: &str, (cert, key): (String, String)) {
    std::fs::write(dir.join(format!("{name}.pem")), cert).unwrap();
    std::fs::write(dir.join(format!("{name}-key.pem")), key).unwrap();
}

fn proxy_get(proxy: SocketAddr, url: &str) -> (u16, String) {
    let host = url.trim_start_matches("http://").split('/').next().unwrap();
    let mut s = TcpStream::connect(proxy).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(s, "GET {url} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").unwrap();
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out);
    let out = String::from_utf8_lossy(&out).to_string();
    let code = out.get(9..12).and_then(|c| c.parse().ok()).unwrap_or(0);
    (code, out.split_once("\r\n\r\n").map(|x| x.1.to_string()).unwrap_or_default())
}

fn echo_once(addr: SocketAddr, msg: &[u8]) -> Vec<u8> {
    let mut s = TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    s.write_all(msg).unwrap();
    let mut b = vec![0u8; msg.len()];
    s.read_exact(&mut b).unwrap();
    b
}

#[allow(deprecated)]
fn app_tls(ca_pem: &str, (cert, key): &(String, String)) -> Arc<rustls::ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut roots = rustls::RootCertStore::empty();
    for c in rustls_pemfile::certs(&mut ca_pem.as_bytes()) {
        roots.add(c.unwrap()).unwrap();
    }
    let chain = rustls_pemfile::certs(&mut cert.as_bytes()).map(|c| c.unwrap()).collect();
    let key = rustls_pemfile::private_key(&mut key.as_bytes()).unwrap().unwrap();
    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_client_auth_cert(chain, key)
        .unwrap();
    Arc::new(cfg)
}

/// The app's side of the broker hop: TLS to the broker listener with SNI `<id>.broker.fleet`.
fn broker_round_trip(port: u16, cfg: Arc<rustls::ClientConfig>, msg: &[u8], hold: Duration) -> Result<(), String> {
    let name = rustls::pki_types::ServerName::try_from(format!("{}.broker.fleet", ID.to_ascii_lowercase())).unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut conn = rustls::ClientConnection::new(cfg, name).map_err(|e| e.to_string())?;
    let mut tls = rustls::Stream::new(&mut conn, &mut s);
    tls.write_all(msg).map_err(|e| e.to_string())?;
    let mut b = vec![0u8; msg.len()];
    tls.read_exact(&mut b).map_err(|e| e.to_string())?;
    thread::sleep(hold);
    (b == msg).then_some(()).ok_or_else(|| "bad echo".into())
}

#[test]
fn real_shim_through_gatekeeper_and_envoy() {
    let Some((envoy, gatekeeper)) = bins() else {
        eprintln!("skipping: needs ENVOY_BIN and GATEKEEPER_BIN");
        return;
    };
    let ip = primary_ip();
    let http_port = http_server(ip);
    let denied_port = echo_server(ip);
    let app_echo = echo_server(IpAddr::from([127, 0, 0, 1]));
    let broker = echo_server(IpAddr::from([127, 0, 0, 1]));

    // The gateway's TLS dir (CONTRACT v2) and the workspace's /fleet/link.
    let link_ca = Ca::new("link-ca");
    let gateway_ca = Ca::new("gateway-ca");
    let tls = tempfile::tempdir().unwrap();
    // The shim names the gateway by FLEET_SHIM_GATEWAY's host, here the link address.
    write_pem(tls.path(), "link-server", link_ca.leaf_with(&["cf-gateway"], &[IpAddr::from(LINK_IP)], None));
    write_pem(tls.path(), "broker-server", gateway_ca.leaf_with(&["*.broker.fleet"], &[], None));
    write_pem(tls.path(), "gateway-client", gateway_ca.leaf_with(&[], &[], Some("spiffe://fleet/gateway")));
    std::fs::write(tls.path().join("link-ca.pem"), link_ca.pem()).unwrap();
    std::fs::write(tls.path().join("client-ca.pem"), gateway_ca.pem()).unwrap();
    std::fs::write(tls.path().join("app-ca.pem"), gateway_ca.pem()).unwrap();
    let link_dir = tempfile::tempdir().unwrap();
    common::write_link_dir(link_dir.path(), &link_ca, SAN);

    let gk_dir = tempfile::tempdir().unwrap();
    let sock = gk_dir.path().join("control.sock");
    let _gk = Proc(
        Command::new(&gatekeeper)
            .env("GATEKEEPER_CONTROL", format!("unix:{}", sock.display()))
            .env("GATEKEEPER_STATE_DIR", gk_dir.path().join("state"))
            .env("GATEKEEPER_TLS_DIR", tls.path())
            .env("GATEKEEPER_AUTHZ", format!("127.0.0.1:{}", free_port()))
            .env("GATEKEEPER_DNS", format!("127.53.0.1:{}", free_port()))
            .env("GATEKEEPER_ADMIN", format!("127.0.0.1:{}", free_port()))
            .env("GATEKEEPER_ENVOY", &envoy)
            .env("GATEKEEPER_INTERFACES", "0")
            .env("GATEKEEPER_RENDEZVOUS", format!("127.0.0.1:{}", free_ports(3)))
            .env("GATEKEEPER_RDV_SHRINK_MS", "1500")
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait_for("envoy", || sock.exists() && unix_http(&sock, "GET", "/v1/health", None).1["envoy"]["running"] == true);
    let health = unix_http(&sock, "GET", "/v1/health", None).1;
    assert_eq!(health["contract"], 2, "{health}");

    let (lp, pp, bp) = (free_port(), free_port(), free_port());
    let state = json!({ "revision": 1, "broker": { "port": bp }, "workspaces": [{
        "id": ID,
        "link": { "san": SAN, "port": lp },
        "listeners": { "workspace": { "address": "127.0.0.51" } },
        "proxyPort": pp,
        "appEndpoints": [
            { "port": 7071, "target": format!("127.0.0.1:{app_echo}") },
            { "port": 7072, "target": format!("127.0.0.1:{app_echo}") }
        ],
        "policy": {
            "workspace": { "internet": "allow", "local": "deny" },
            "allow": [{ "pattern": format!("{ip}:{http_port}") }]
        }
    }] });
    let (code, body) = unix_http(&sock, "PUT", "/v1/state", Some(&state));
    assert_eq!(code, 200, "{body}");
    let link_addr = SocketAddr::from((LINK_IP, lp));
    wait_for("link listener", || {
        TcpStream::connect(link_addr).is_ok() && TcpStream::connect(("127.0.0.1", bp)).is_ok()
    });

    let (proxy, mcp, docker) = (free_port(), free_port(), free_port());
    let _shim = Proc(
        Command::new(env!("CARGO_BIN_EXE_fleet-shim"))
            .env("FLEET_SHIM_GATEWAY", link_addr.to_string())
            .env("FLEET_SHIM_CERT_DIR", link_dir.path())
            .env("FLEET_SHIM_LISTEN", format!("proxy=127.0.0.1:{proxy},mcp=127.0.0.1:{mcp},docker=127.0.0.1:{docker}"))
            .env("FLEET_SHIM_BROKER", format!("127.0.0.1:{broker}"))
            .spawn()
            .unwrap(),
    );
    let rdv = |k: &str| unix_http(&sock, "GET", "/v1/health", None).1["rendezvous"][ID][k].as_u64().unwrap_or(0);

    // The pool's floor arrives through the link and the control stream.
    wait_for("floor", || rdv("idle") == 2);

    // Proxy stream: allowed by the grant, refused by policy, judged as this workspace.
    let proxy = SocketAddr::from(([127, 0, 0, 1], proxy));
    assert_eq!(proxy_get(proxy, &format!("http://{ip}:{http_port}/")), (200, "hello\n".to_string()));
    let (code, body) = proxy_get(proxy, &format!("http://{ip}:{denied_port}/"));
    assert_eq!((code, body), (403, format!("claude-fleet: {ip}:{denied_port} isn't allowed for this workspace\n")));

    // MCP and Docker streams reach their app endpoints.
    for port in [mcp, docker] {
        assert_eq!(echo_once(SocketAddr::from(([127, 0, 0, 1], port)), b"over the link"), b"over the link");
    }

    // Broker: app → 7073 → rendezvous → an idle shim stream → loopback broker.
    let app = app_tls(&gateway_ca.pem(), &gateway_ca.leaf_with(&["claude-fleet-app"], &[], None));
    broker_round_trip(bp, app.clone(), b"hello broker", Duration::ZERO).unwrap();

    // A burst of 10 against the floor-2 pool all pair after `want`.
    wait_for("floor again", || rdv("idle") == 2);
    let wants = rdv("wants");
    let t = Instant::now();
    let burst: Vec<_> = (0..10)
        .map(|i| {
            let app = app.clone();
            thread::spawn(move || {
                broker_round_trip(bp, app, format!("burst {i}").as_bytes(), Duration::from_millis(500))
            })
        })
        .collect();
    for h in burst {
        h.join().unwrap().expect("every burst connection paired");
    }
    assert!(t.elapsed() < Duration::from_secs(5), "burst took {:?}", t.elapsed());
    assert!(rdv("wants") > wants, "the burst asked for more streams");
    wait_for("shrink to floor", || rdv("idle") == 2 && rdv("active") == 0);
}
