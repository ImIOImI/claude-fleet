//! Runs fleet-gatekeeper with a real Envoy (`ENVOY_BIN`, else `envoy` on
//! PATH; skipped when neither exists) and drives traffic through the proxy.
//! Upstreams listen on this machine's primary non-loopback IPv4, which the
//! gateway classifies as local, so every allow comes from a grant or an ask.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

fn envoy_bin() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("ENVOY_BIN") {
        return Some(p.into());
    }
    std::env::var_os("PATH")?.to_str()?.split(':').map(|d| Path::new(d).join("envoy")).find(|p| p.exists())
}

fn primary_ip() -> Option<IpAddr> {
    let routed = || {
        let s = UdpSocket::bind("0.0.0.0:0").ok()?;
        s.connect("192.0.2.1:9").ok()?;
        let ip = s.local_addr().ok()?.ip();
        (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
    };
    // No default route (e.g. a workspace behind the gateway): any interface address.
    routed().or_else(|| {
        nix::ifaddrs::getifaddrs()
            .ok()?
            .filter_map(|a| a.address?.as_sockaddr_in().map(|s| IpAddr::V4(s.ip())))
            .find(|ip| !ip.is_loopback())
    })
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// The first of `n` consecutive free ports.
fn free_ports(n: u16) -> u16 {
    loop {
        let base = free_port();
        if base < u16::MAX - n && (0..n).all(|o| TcpListener::bind(("127.0.0.1", base + o)).is_ok()) {
            return base;
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}

fn http_server(ip: IpAddr) -> u16 {
    let l = TcpListener::bind((ip, 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        for s in l.incoming().flatten() {
            thread::spawn(move || {
                let mut s = s;
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                while r.read_line(&mut line).is_ok_and(|n| n > 0) {
                    if line == "\r\n" {
                        break;
                    }
                    line.clear();
                }
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nhello\n");
            });
        }
    });
    port
}

fn echo_server(ip: IpAddr) -> u16 {
    let l = TcpListener::bind((ip, 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        for s in l.incoming().flatten() {
            thread::spawn(move || {
                let mut s = s;
                let mut buf = [0u8; 256];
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

struct Gk {
    child: Child,
    sock: PathBuf,
    admin: u16,
    hosts: PathBuf,
    _dir: tempfile::TempDir,
}

/// Starts fleet-gatekeeper with Envoy and waits until both are up.
fn start(envoy: &Path, hosts_file: &str) -> Gk {
    start_with(envoy, hosts_file, &[])
}

fn start_with(envoy: &Path, hosts_file: &str, env: &[(&str, String)]) -> Gk {
    let dir = tempfile::tempdir().unwrap();
    let hosts = dir.path().join("hosts");
    std::fs::write(&hosts, hosts_file).unwrap();
    let sock = dir.path().join("control.sock");
    let admin = free_port();
    let child = Command::new(env!("CARGO_BIN_EXE_fleet-gatekeeper"))
        .env("GATEKEEPER_CONTROL", format!("unix:{}", sock.display()))
        .env("GATEKEEPER_STATE_DIR", dir.path().join("state"))
        .env("GATEKEEPER_AUTHZ", format!("127.0.0.1:{}", free_port()))
        .env("GATEKEEPER_DNS", format!("127.53.0.1:{}", free_port()))
        .env("GATEKEEPER_ADMIN", format!("127.0.0.1:{admin}"))
        .env("GATEKEEPER_ENVOY", envoy)
        .env("GATEKEEPER_HOSTS", &hosts)
        .env("GATEKEEPER_INTERFACES", "0")
        .env("GATEKEEPER_ASK_HOLD_MS", "2000")
        .env("GATEKEEPER_RENDEZVOUS", format!("127.0.0.1:{}", free_ports(3)))
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let gk = Gk { child, sock: sock.clone(), admin, hosts, _dir: dir };
    wait_for("envoy", || sock.exists() && unix_http(&sock, "GET", "/v1/health", None).1["envoy"]["running"] == true);
    wait_for("admin", || TcpStream::connect(("127.0.0.1", gk.admin)).is_ok());
    gk
}

impl Drop for Gk {
    fn drop(&mut self) {
        let _ = Command::new("kill").arg(self.child.id().to_string()).status();
        let _ = self.child.wait();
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
    let body = out.split_once("\r\n\r\n").map(|x| x.1).unwrap_or("");
    (code, serde_json::from_str(body).unwrap_or(Value::Null))
}

/// 0 when the admin can't answer (Envoy busy loading or restarting); callers poll.
fn admin_stat(port: u16, name: &str) -> u64 {
    let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) else { return 0 };
    let mut out = String::new();
    let asked = write!(s, "GET /stats?filter=^{name}$ HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n");
    if asked.is_err() || s.read_to_string(&mut out).is_err() {
        return 0;
    }
    out.lines().find_map(|l| l.strip_prefix(&format!("{name}: "))).and_then(|v| v.trim().parse().ok()).unwrap_or(0)
}

/// Envoy's live heap allocation (admin `/memory`).
fn admin_memory(port: u16) -> u64 {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(s, "GET /memory HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n").unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let (i, j) = (out.find('{').unwrap(), out.rfind('}').unwrap());
    let body: Value = serde_json::from_str(&out[i..=j]).unwrap();
    body["allocated"].as_str().unwrap().parse().unwrap()
}

/// Status line and body of one request through the proxy.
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

/// Opens a CONNECT tunnel; returns the stream and the proxy's status code.
fn connect(proxy: SocketAddr, target: &str) -> (TcpStream, u16, String) {
    let mut s = TcpStream::connect(proxy).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(s, "CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").unwrap();
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if s.read(&mut b).unwrap_or(0) == 0 {
            break;
        }
        head.push(b[0]);
    }
    let head = String::from_utf8_lossy(&head).to_string();
    let code = head.get(9..12).and_then(|c| c.parse().ok()).unwrap_or(0);
    let len = head
        .lines()
        .find_map(|l| {
            l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))
        })
        .unwrap_or(0);
    let mut body = vec![0u8; if code == 200 { 0 } else { len }];
    let _ = s.read_exact(&mut body);
    (s, code, String::from_utf8_lossy(&body).to_string())
}

/// Pings through a tunnel until it closes; returns how long it lived.
fn ping_until_closed(mut s: TcpStream, limit: Duration) -> Duration {
    let t = Instant::now();
    s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut b = [0u8; 4];
    while t.elapsed() < limit {
        if s.write_all(b"ping").is_err() {
            break;
        }
        match s.read(&mut b) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        thread::sleep(Duration::from_millis(100));
    }
    t.elapsed()
}

fn events(sock: &Path) -> mpsc::Receiver<Value> {
    let (tx, rx) = mpsc::channel();
    let mut s = UnixStream::connect(sock).unwrap();
    write!(s, "GET /v1/events HTTP/1.1\r\nHost: gk\r\n\r\n").unwrap();
    thread::spawn(move || {
        for line in BufReader::new(s).lines() {
            let Ok(line) = line else { return };
            if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
                if v.is_object() && tx.send(v).is_err() {
                    return;
                }
            }
        }
    });
    rx
}

fn next_event(rx: &mpsc::Receiver<Value>, ty: &str) -> Value {
    next_matching(rx, ty, |_| true)
}

fn next_matching(rx: &mpsc::Receiver<Value>, ty: &str, f: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let v = rx.recv_timeout(left).unwrap_or_else(|_| panic!("no matching {ty} event"));
        if v["type"] == ty && f(&v) {
            return v;
        }
    }
}

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < Duration::from_secs(20), "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn proxy_through_real_envoy() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let ip = primary_ip().expect("a non-loopback IPv4 for the upstreams");
    let http_port = http_server(ip);
    let echo_port = echo_server(ip);
    let gk = start(&envoy, &format!("{ip} svc.test\n"));
    let envoy_pid = unix_http(&gk.sock, "GET", "/v1/health", None).1["envoy"]["pid"].as_u64().unwrap();

    let proxy_port = free_port();
    let ws = SocketAddr::from(([127, 0, 0, 1], proxy_port));
    let ct = SocketAddr::from(([127, 0, 0, 2], proxy_port));
    let mut rev = 0;
    let mut put = |allow: Value, containers_local: &str| {
        rev += 1;
        let state = json!({
            "revision": rev,
            "workspaces": [{
                "id": "01KWTEST",
                "listeners": { "workspace": { "address": "127.0.0.1" }, "containers": { "address": "127.0.0.2" } },
                "proxyPort": proxy_port,
                "policy": {
                    "workspace": { "internet": "allow", "local": "deny" },
                    "containers": { "internet": "ask", "local": containers_local },
                    "allow": allow
                }
            }]
        });
        let (code, body) = unix_http(&gk.sock, "PUT", "/v1/state", Some(&state));
        assert_eq!(code, 200, "{body}");
        assert_eq!(body["stateRevision"], rev);
    };
    let base = json!([{ "pattern": format!("{ip}:{http_port}"), "subject": "workspace" }, { "pattern": format!("svc.test:{echo_port}") }]);
    put(base.clone(), "ask");
    wait_for("listeners", || TcpStream::connect(ws).is_ok() && TcpStream::connect(ct).is_ok());

    // Stale revisions are refused.
    let (code, _) = unix_http(&gk.sock, "PUT", "/v1/state", Some(&json!({ "revision": 0 })));
    assert_eq!(code, 409);

    // Allowed by an address grant; by name too, since the grant covers the address.
    assert_eq!(proxy_get(ws, &format!("http://{ip}:{http_port}/")), (200, "hello\n".to_string()));
    assert_eq!(proxy_get(ws, &format!("http://svc.test:{http_port}/")).0, 200);

    // Denied: local and not granted.
    let (code, body) = proxy_get(ws, &format!("http://{ip}:{echo_port}/"));
    assert_eq!(code, 403);
    assert_eq!(body, format!("claude-fleet: {ip}:{echo_port} isn't allowed for this workspace\n"));

    // DNS rebinding: a name grant doesn't cover the local address it resolves to.
    let (code, body) = proxy_get(ws, &format!("http://svc.test:{echo_port}/"));
    assert_eq!((code, body), (403, format!("claude-fleet: svc.test:{echo_port} isn't allowed for this workspace\n")));

    // The gateway itself is never reachable through the proxy.
    assert_eq!(proxy_get(ws, &format!("http://127.0.0.1:{}/stats", gk.admin)).0, 403);

    // Ask with no app listening fails fast.
    let t = Instant::now();
    let (code, body) = proxy_get(ct, &format!("http://{ip}:{http_port}/"));
    assert_eq!(code, 403);
    assert!(body.starts_with("claude-fleet: no answer for"), "{body}");
    assert!(t.elapsed() < Duration::from_secs(1));

    // With an app subscribed, asks raise events instead of failing fast.
    let ev = events(&gk.sock);
    thread::sleep(Duration::from_millis(300));

    // Ask, then allow.
    let h = thread::spawn(move || proxy_get(ct, &format!("http://{ip}:{http_port}/")));
    let ask = next_event(&ev, "ask");
    assert_eq!(ask["subject"], "containers");
    assert_eq!(ask["category"], "local");
    assert_eq!(ask["destination"], format!("{ip}:{http_port}"));
    assert_eq!(ask["addresses"], json!([ip.to_string()]));
    let id = ask["askId"].as_str().unwrap().to_string();
    assert_eq!(unix_http(&gk.sock, "POST", &format!("/v1/asks/{id}"), Some(&json!({ "decision": "allow" }))).0, 200);
    assert_eq!(h.join().unwrap(), (200, "hello\n".to_string()));
    assert_eq!(unix_http(&gk.sock, "POST", &format!("/v1/asks/{id}"), Some(&json!({ "decision": "allow" }))).0, 404);

    // Ask, then deny; the deny is remembered.
    let h = thread::spawn(move || connect(ct, &format!("{ip}:{echo_port}")));
    let id = next_event(&ev, "ask")["askId"].as_str().unwrap().to_string();
    unix_http(&gk.sock, "POST", &format!("/v1/asks/{id}"), Some(&json!({ "decision": "deny" })));
    let (_, code, body) = h.join().unwrap();
    assert_eq!((code, body.as_str()), (403, format!("claude-fleet: you denied access to {ip}:{echo_port}\n").as_str()));
    let t = Instant::now();
    assert_eq!(connect(ct, &format!("{ip}:{echo_port}")).1, 403);
    assert!(t.elapsed() < Duration::from_secs(1));

    // Ask times out (hold shortened to 2 s for the test).
    let t = Instant::now();
    let (code, body) = proxy_get(ct, &format!("http://svc.test:{}/", free_port()));
    assert_eq!(code, 403);
    assert!(body.starts_with("claude-fleet: no answer for svc.test:"), "{body}");
    assert!(t.elapsed() >= Duration::from_millis(1900));
    let d = next_matching(&ev, "decision", |d| d["decision"] == "timeout");
    assert!(d["askId"].is_string());

    // A policy change (local: ask -> deny) applies live without changing a listener.
    let listener_stats = || {
        ["listener_added", "listener_modified", "listener_removed", "listener_in_place_updated"]
            .map(|n| admin_stat(gk.admin, &format!("listener_manager.{n}")))
    };
    let before = listener_stats();
    let lds = admin_stat(gk.admin, "listener_manager.lds.update_success");
    put(base.clone(), "deny");
    let (code, body) = proxy_get(ct, &format!("http://svc.test:{http_port}/"));
    assert_eq!((code, body), (403, format!("claude-fleet: svc.test:{http_port} isn't allowed for this workspace\n")));
    wait_for("lds retry", || admin_stat(gk.admin, "listener_manager.lds.update_success") > lds);
    assert_eq!(listener_stats(), before, "policy change touched a listener");

    // A grant that expires closes its tunnel at expiry (Envoy max_stream_duration).
    let exp = now_ms() + 2500;
    put(json!([{ "pattern": ip.to_string(), "subject": "containers", "expiresAt": exp }]), "deny");
    let (s, code, body) = connect(ct, &format!("{ip}:{echo_port}"));
    assert_eq!(code, 200, "{body}");
    // Monotonic from here: WSL's wall clock can jump during the test.
    let remaining = Duration::from_millis(exp.saturating_sub(now_ms()));
    let lived = ping_until_closed(s, Duration::from_secs(15));
    // Envoy ends the stream at expiry, then waits delayed_close_timeout (1 s) for the client.
    assert!(
        lived + Duration::from_millis(300) >= remaining && lived < remaining + Duration::from_millis(2000),
        "tunnel lived {lived:?}; grant had {remaining:?} left"
    );
    let dest = format!("{ip}:{echo_port}");
    let c = next_matching(&ev, "connection", |c| c["destination"] == dest.as_str());
    assert!(c["bytesUp"].as_u64().unwrap() >= 4);
    assert_eq!(admin_stat(gk.admin, "http.proxy_01KWTEST_containers.downstream_rq_max_duration_reached"), 1);

    // Revoking a grant drains its tunnels.
    put(json!([{ "pattern": ip.to_string(), "subject": "containers" }]), "deny");
    let (s, code, _) = connect(ct, &format!("{ip}:{echo_port}"));
    assert_eq!(code, 200);
    let t = Instant::now();
    let h = thread::spawn(move || ping_until_closed(s, Duration::from_secs(20)));
    thread::sleep(Duration::from_millis(500));
    put(json!([]), "deny");
    h.join().unwrap();
    assert!(t.elapsed() < Duration::from_secs(8), "tunnel outlived revocation: {:?}", t.elapsed());
    assert_eq!(proxy_get(ws, &format!("http://{ip}:{http_port}/")).0, 403);

    // Throughout, the same Envoy process served every change.
    let h = unix_http(&gk.sock, "GET", "/v1/health", None).1;
    assert_eq!(h["envoy"]["pid"].as_u64().unwrap(), envoy_pid);
    assert_eq!(h["envoy"]["restarts"], 0);
}

/// Two workspaces with different local grants for the same name: each
/// reaches only its own, and an answer cached for one never serves the other.
#[test]
fn workspaces_dont_share_grants_or_dns() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let ip = primary_ip().expect("a non-loopback IPv4 for the upstreams");
    let http_port = http_server(ip);
    let echo_port = echo_server(ip);
    let gk = start(&envoy, &format!("{ip} svc.test\n"));
    let port = free_port();
    let a = SocketAddr::from(([127, 0, 0, 4], port));
    let b = SocketAddr::from(([127, 0, 0, 5], port));
    let ws = |id: &str, addr: &str, grant: String| {
        json!({
            "id": id,
            "listeners": { "workspace": { "address": addr } },
            "proxyPort": port,
            "policy": { "workspace": { "internet": "allow", "local": "deny" }, "allow": [{ "pattern": grant }] }
        })
    };
    let state = json!({ "revision": 1, "workspaces": [
        ws("WSA", "127.0.0.4", format!("{ip}:{echo_port}")),
        ws("WSB", "127.0.0.5", format!("{ip}:{http_port}")),
    ] });
    assert_eq!(unix_http(&gk.sock, "PUT", "/v1/state", Some(&state)).0, 200);
    wait_for("listeners", || TcpStream::connect(a).is_ok() && TcpStream::connect(b).is_ok());

    // Each workspace reaches only the address:port it was granted.
    let (s, code, body) = connect(a, &format!("svc.test:{echo_port}"));
    assert_eq!(code, 200, "{body}");
    drop(s);
    assert_eq!(proxy_get(a, &format!("http://svc.test:{http_port}/")).0, 403);
    assert_eq!(proxy_get(b, &format!("http://svc.test:{http_port}/")), (200, "hello\n".to_string()));
    assert_eq!(connect(b, &format!("svc.test:{echo_port}")).1, 403);

    // svc.test:<echo> is now in A's forward-proxy cache as the local address.
    // Flip the name to a public address B may use: B must connect to that,
    // not to the local address cached for A.
    std::fs::write(&gk.hosts, "192.0.2.1 svc.test\n").unwrap();
    let (s, code, _) = connect(b, &format!("svc.test:{echo_port}"));
    if code == 200 {
        let lived = ping_until_closed(s, Duration::from_secs(3));
        assert!(lived < Duration::from_millis(500), "B reached the echo server through A's cache");
    } else {
        assert_eq!(code, 503, "B's own cache resolves to the unreachable public address");
    }
}

/// Proxy requests for a launched container's service name route straight to
/// it from the workspace listener, and never from the containers listener.
#[test]
fn service_names_route_to_launched_containers() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let ip = primary_ip().expect("a non-loopback IPv4 for the upstreams");
    let http_port = http_server(ip);
    // The external "app" a grant allows; the service must win over it.
    let gk = start(&envoy, "93.184.216.34 app\n");
    let port = free_port();
    let svc_port = free_port();
    let ws = SocketAddr::from(([127, 0, 0, 6], port));
    let ct = SocketAddr::from(([127, 0, 0, 7], port));
    let state = |rev: u64, names: Value| {
        json!({ "revision": rev, "workspaces": [{
            "id": "WSVC",
            "listeners": { "workspace": { "address": "127.0.0.6" }, "containers": { "address": "127.0.0.7" } },
            "proxyPort": port,
            "services": [{ "port": svc_port, "target": format!("{ip}:{http_port}"), "names": names }],
            "policy": {
                "workspace": { "internet": "deny", "local": "deny" },
                "containers": { "internet": "deny", "local": "deny" },
                "allow": [{ "pattern": format!("app:{svc_port}") }]
            }
        }] })
    };
    assert_eq!(unix_http(&gk.sock, "PUT", "/v1/state", Some(&state(1, json!(["app"])))).0, 200);
    wait_for("listeners", || TcpStream::connect(ws).is_ok() && TcpStream::connect(ct).is_ok());

    assert_eq!(proxy_get(ws, &format!("http://app:{svc_port}/")), (200, "hello\n".to_string()));
    let (mut s, code, body) = connect(ws, &format!("app:{svc_port}"));
    assert_eq!(code, 200, "{body}");
    write!(s, "GET / HTTP/1.1\r\nHost: app\r\nConnection: close\r\n\r\n").unwrap();
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    assert!(out.starts_with("HTTP/1.1 200") && out.ends_with("hello\n"), "{out}");

    // Both went to the service's cluster, not the granted external app.
    assert_eq!(admin_stat(gk.admin, &format!("cluster.svc_WSVC_{svc_port}.upstream_cx_total")), 2);

    let (code, body) = proxy_get(ct, &format!("http://app:{svc_port}/"));
    assert_eq!((code, body), (403, format!("claude-fleet: app:{svc_port} isn't allowed for this workspace\n")));
    assert_eq!(connect(ct, &format!("app:{svc_port}")).1, 403);

    // Renaming the service is a route-only change: no listener touched.
    let listener_stats = || {
        ["listener_added", "listener_modified", "listener_removed", "listener_in_place_updated"]
            .map(|n| admin_stat(gk.admin, &format!("listener_manager.{n}")))
    };
    let before = listener_stats();
    assert_eq!(unix_http(&gk.sock, "PUT", "/v1/state", Some(&state(2, json!(["web"])))).0, 200);
    wait_for("rename", || proxy_get(ws, &format!("http://web:{svc_port}/")).0 == 200);
    assert_eq!(listener_stats(), before, "service rename touched a listener");
}

// ---- v2: the workspace mTLS link -------------------------------------------

mod link {
    use super::*;
    use bytes::Bytes;
    use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair, SanType};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    pub struct Ca {
        cert: rcgen::Certificate,
        key: KeyPair,
    }

    pub struct Leaf {
        pub cert: String,
        pub key: String,
    }

    impl Ca {
        pub fn new(cn: &str) -> Ca {
            let mut p = CertificateParams::new(vec![]).unwrap();
            p.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
            p.distinguished_name.push(rcgen::DnType::CommonName, cn);
            let key = KeyPair::generate().unwrap();
            Ca { cert: p.self_signed(&key).unwrap(), key }
        }

        pub fn pem(&self) -> String {
            self.cert.pem()
        }

        /// `dns`: DNS/IP SANs; `uri`: a URI SAN.
        pub fn leaf(&self, dns: &[&str], uri: Option<&str>) -> Leaf {
            let mut p = CertificateParams::new(dns.iter().map(|s| s.to_string()).collect::<Vec<_>>()).unwrap();
            if let Some(u) = uri {
                p.subject_alt_names.push(SanType::URI(u.try_into().unwrap()));
            }
            p.distinguished_name.push(rcgen::DnType::CommonName, dns.first().copied().unwrap_or("leaf"));
            let key = KeyPair::generate().unwrap();
            let cert = p.signed_by(&key, &self.cert, &self.key).unwrap();
            Leaf { cert: cert.pem(), key: key.serialize_pem() }
        }
    }

    pub fn san(id: &str) -> String {
        format!("spiffe://fleet/ws/{}", id.to_ascii_lowercase())
    }

    /// The gateway's TLS dir (CONTRACT v2 files) and the CAs behind it.
    pub struct Pki {
        pub link_ca: Ca,
        pub gateway_ca: Ca,
        pub dir: tempfile::TempDir,
    }

    impl Pki {
        pub fn new() -> Pki {
            let link_ca = Ca::new("link-ca");
            let gateway_ca = Ca::new("gateway-ca");
            let dir = tempfile::tempdir().unwrap();
            let put = |name: &str, l: &Leaf| {
                std::fs::write(dir.path().join(format!("{name}.pem")), &l.cert).unwrap();
                std::fs::write(dir.path().join(format!("{name}-key.pem")), &l.key).unwrap();
            };
            put("link-server", &link_ca.leaf(&["cf-gateway"], None));
            put("broker-server", &gateway_ca.leaf(&["*.broker.fleet"], None));
            put("gateway-client", &gateway_ca.leaf(&[], Some("spiffe://fleet/gateway")));
            std::fs::write(dir.path().join("link-ca.pem"), link_ca.pem()).unwrap();
            std::fs::write(dir.path().join("client-ca.pem"), gateway_ca.pem()).unwrap();
            std::fs::write(dir.path().join("app-ca.pem"), gateway_ca.pem()).unwrap();
            Pki { link_ca, gateway_ca, dir }
        }

        pub fn workspace(&self, id: &str) -> Leaf {
            self.link_ca.leaf(&[], Some(&san(id)))
        }

        pub fn env(&self) -> (&'static str, String) {
            ("GATEKEEPER_TLS_DIR", self.dir.path().display().to_string())
        }
    }

    #[allow(deprecated)]
    fn provider() -> Arc<rustls::crypto::CryptoProvider> {
        Arc::new(rustls::crypto::ring::default_provider())
    }

    fn roots(ca_pem: &str) -> rustls::RootCertStore {
        let mut r = rustls::RootCertStore::empty();
        for c in rustls_pemfile::certs(&mut ca_pem.as_bytes()) {
            r.add(c.unwrap()).unwrap();
        }
        r
    }

    fn chain(l: &Leaf) -> Vec<rustls::pki_types::CertificateDer<'static>> {
        rustls_pemfile::certs(&mut l.cert.as_bytes()).map(|c| c.unwrap()).collect()
    }

    fn key(l: &Leaf) -> rustls::pki_types::PrivateKeyDer<'static> {
        rustls_pemfile::private_key(&mut l.key.as_bytes()).unwrap().unwrap()
    }

    pub fn client_config(ca_pem: &str, cert: Option<&Leaf>, alpn: &[&[u8]]) -> rustls::ClientConfig {
        let b = rustls::ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots(ca_pem));
        let mut c = match cert {
            Some(l) => b.with_client_auth_cert(chain(l), key(l)).unwrap(),
            None => b.with_no_client_auth(),
        };
        c.alpn_protocols = alpn.iter().map(|a| a.to_vec()).collect();
        c
    }

    pub fn server_config(cert: &Leaf, client_ca: Option<&str>) -> rustls::ServerConfig {
        let b = rustls::ServerConfig::builder_with_provider(provider()).with_safe_default_protocol_versions().unwrap();
        let b = match client_ca {
            Some(ca) => b.with_client_cert_verifier(
                rustls::server::WebPkiClientVerifier::builder_with_provider(Arc::new(roots(ca)), provider())
                    .build()
                    .unwrap(),
            ),
            None => b.with_no_client_auth(),
        };
        b.with_single_cert(chain(cert), key(cert)).unwrap()
    }

    type Send = h2::SendStream<Bytes>;
    type Recv = h2::RecvStream;

    async fn open(h: &mut h2::client::SendRequest<Bytes>, authority: &str) -> Result<(Send, Recv), u16> {
        let req = http::Request::builder().method(http::Method::CONNECT).uri(authority).body(()).unwrap();
        let mut h = h.clone().ready().await.map_err(|_| 0u16)?;
        let (resp, send) = h.send_request(req, false).map_err(|_| 0u16)?;
        let resp = resp.await.map_err(|_| 0u16)?;
        if resp.status() != 200 {
            return Err(resp.status().as_u16());
        }
        Ok((send, resp.into_body()))
    }

    async fn splice(tcp: tokio::net::TcpStream, mut send: Send, mut recv: Recv, leftover: Bytes) {
        let (mut r, mut w) = tcp.into_split();
        let up = async move {
            let mut buf = vec![0u8; 16384];
            loop {
                match r.read(&mut buf).await {
                    Ok(0) | Err(_) => {
                        let _ = send.send_data(Bytes::new(), true);
                        return;
                    }
                    Ok(n) => {
                        if send.send_data(Bytes::copy_from_slice(&buf[..n]), false).is_err() {
                            return;
                        }
                    }
                }
            }
        };
        let down = async move {
            if !leftover.is_empty() && w.write_all(&leftover).await.is_err() {
                return;
            }
            while let Some(Ok(c)) = recv.data().await {
                let _ = recv.flow_control().release_capacity(c.len());
                if w.write_all(&c).await.is_err() {
                    return;
                }
            }
            let _ = w.shutdown().await;
        };
        tokio::join!(up, down);
    }

    /// A stand-in for fleet-shim: one mTLS HTTP/2 connection to `link_<id>`;
    /// local ports forward to CONNECT authorities; an optional broker pool.
    pub struct Shim {
        rt: tokio::runtime::Runtime,
        h: h2::client::SendRequest<Bytes>,
        pub idle: Arc<AtomicUsize>,
        pub active: Arc<AtomicUsize>,
    }

    impl Shim {
        /// Errs when the link refuses the cert (handshake, or RBAC closing it).
        pub fn connect(link: SocketAddr, ca_pem: &str, cert: &Leaf) -> Result<Shim, String> {
            let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
            let cfg = Arc::new(client_config(ca_pem, Some(cert), &[b"h2"]));
            let h = rt.block_on(async move {
                let tcp = tokio::net::TcpStream::connect(link).await.map_err(|e| e.to_string())?;
                let name = rustls::pki_types::ServerName::try_from("cf-gateway").unwrap();
                let tls = tokio_rustls::TlsConnector::from(cfg).connect(name, tcp).await.map_err(|e| e.to_string())?;
                let (h, conn) = h2::client::handshake(tls).await.map_err(|e| e.to_string())?;
                tokio::spawn(async move {
                    let _ = conn.await;
                });
                Ok::<_, String>(h)
            })?;
            let shim = Shim { rt, h, idle: Default::default(), active: Default::default() };
            // The routes answer (404 here) only once RBAC let the connection through.
            match shim.status("nothing.fleet.internal:1") {
                404 => Ok(shim),
                s => Err(format!("probe stream: {s}")),
            }
        }

        /// CONNECT status for `authority` (200, 404, or 0 when the stream failed).
        pub fn status(&self, authority: &str) -> u16 {
            let mut h = self.h.clone();
            let a = authority.to_string();
            self.rt.block_on(async move {
                match tokio::time::timeout(Duration::from_secs(5), open(&mut h, &a)).await {
                    Ok(Ok(_)) => 200,
                    Ok(Err(s)) => s,
                    Err(_) => 0,
                }
            })
        }

        /// A local port; each connection becomes one stream to `authority`.
        pub fn forward(&self, authority: &str) -> SocketAddr {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.set_nonblocking(true).unwrap();
            let addr = l.local_addr().unwrap();
            let (h, a) = (self.h.clone(), authority.to_string());
            self.rt.spawn(async move {
                let l = tokio::net::TcpListener::from_std(l).unwrap();
                while let Ok((tcp, _)) = l.accept().await {
                    let (mut h, a) = (h.clone(), a.clone());
                    tokio::spawn(async move {
                        if let Ok((send, recv)) = open(&mut h, &a).await {
                            splice(tcp, send, recv, Bytes::new()).await;
                        }
                    });
                }
            });
            addr
        }

        /// The broker pool (D292): a control stream, `floor` idle streams
        /// kept unasked, more on `want`; on `0x01` a stream dials `target`.
        pub fn broker_pool(&self, floor: usize, target: SocketAddr) {
            let (h, idle, active) = (self.h.clone(), self.idle.clone(), self.active.clone());
            self.rt.spawn(async move {
                let (notify_tx, mut notify) = tokio::sync::mpsc::unbounded_channel::<()>();
                let spawn_idle = {
                    let (h, idle, active) = (h.clone(), idle.clone(), active.clone());
                    move |n: usize| {
                        for _ in 0..n {
                            if idle.load(Ordering::SeqCst) >= 32 {
                                return;
                            }
                            idle.fetch_add(1, Ordering::SeqCst);
                            let (mut h, idle, active, notify) = (h.clone(), idle.clone(), active.clone(), notify_tx.clone());
                            tokio::spawn(async move {
                                let Ok((send, mut recv)) = open(&mut h, "broker.fleet.internal:7070").await else {
                                    idle.fetch_sub(1, Ordering::SeqCst);
                                    return;
                                };
                                let first = recv.data().await;
                                idle.fetch_sub(1, Ordering::SeqCst);
                                let _ = notify.send(());
                                let Some(Ok(mut first)) = first else { return };
                                let _ = recv.flow_control().release_capacity(first.len());
                                if first.is_empty() || first[0] != 1 {
                                    return;
                                }
                                let rest = first.split_off(1);
                                active.fetch_add(1, Ordering::SeqCst);
                                if let Ok(tcp) = tokio::net::TcpStream::connect(target).await {
                                    splice(tcp, send, recv, rest).await;
                                }
                                active.fetch_sub(1, Ordering::SeqCst);
                            });
                        }
                    }
                };
                spawn_idle(floor);
                let mut hc = h.clone();
                let Ok((mut ctl_send, mut ctl_recv)) = open(&mut hc, "control.fleet.internal:7069").await else { return };
                let hello = format!("{{\"t\":\"hello\",\"v\":1,\"idle\":{},\"active\":0}}\n", idle.load(Ordering::SeqCst));
                let _ = ctl_send.send_data(Bytes::from(hello), false);
                let mut buf = Vec::new();
                loop {
                    tokio::select! {
                        c = ctl_recv.data() => {
                            let Some(Ok(c)) = c else { return };
                            let _ = ctl_recv.flow_control().release_capacity(c.len());
                            buf.extend_from_slice(&c);
                            while let Some(i) = buf.iter().position(|b| *b == b'\n') {
                                let line: Vec<u8> = buf.drain(..=i).collect();
                                if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                                    if v["t"] == "want" {
                                        spawn_idle(v["broker"].as_u64().unwrap_or(0) as usize);
                                    }
                                }
                            }
                        }
                        _ = notify.recv() => {
                            let i = idle.load(Ordering::SeqCst);
                            if i < floor {
                                spawn_idle(floor - i);
                            }
                            let msg = format!("{{\"t\":\"pool\",\"idle\":{},\"active\":{}}}\n", idle.load(Ordering::SeqCst), active.load(Ordering::SeqCst));
                            let _ = ctl_send.send_data(Bytes::from(msg), false);
                        }
                    }
                }
            });
        }
    }
}

/// Answers every request with the request's header lines as the body.
fn headers_server(ip: IpAddr) -> u16 {
    let l = TcpListener::bind((ip, 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        for s in l.incoming().flatten() {
            thread::spawn(move || {
                let mut s = s;
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut head = String::new();
                let mut line = String::new();
                while r.read_line(&mut line).is_ok_and(|n| n > 0) {
                    if line == "\r\n" {
                        break;
                    }
                    head.push_str(&line.to_ascii_lowercase());
                    line.clear();
                }
                let _ =
                    write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{head}", head.len());
            });
        }
    });
    port
}

fn linked_ws(id: &str, addr: &str, link_port: u16, proxy_port: u16, extra: Value) -> Value {
    let mut w = json!({
        "id": id,
        "link": { "san": link::san(id), "port": link_port },
        "listeners": { "workspace": { "address": addr } },
        "proxyPort": proxy_port,
    });
    if let (Some(o), Some(e)) = (w.as_object_mut(), extra.as_object()) {
        o.extend(e.clone());
    }
    w
}

fn put_state(gk: &Gk, state: &Value) {
    let (code, body) = unix_http(&gk.sock, "PUT", "/v1/state", Some(state));
    assert_eq!(code, 200, "{body}");
}

/// The link accepts only its workspace's cert, on its workspace's address,
/// and carries proxy requests judged as that workspace (ext_authz sees the
/// cert identity in `x-fleet-peer`, which no client can supply).
#[test]
fn link_identity_and_proxy() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let ip = primary_ip().expect("a non-loopback IPv4 for the upstreams");
    let hdr_port = headers_server(ip);
    let echo_port = echo_server(ip);
    let pki = link::Pki::new();
    let gk = start_with(&envoy, "", &[pki.env()]);
    let (lp, pp) = (free_port(), free_port());
    let policy = json!({ "policy": {
        "workspace": { "internet": "allow", "local": "deny" },
        "allow": [{ "pattern": format!("{ip}:{hdr_port}") }]
    } });
    let state = json!({ "revision": 1, "workspaces": [
        linked_ws("01KWLINKA", "127.0.0.11", lp, pp, policy.clone()),
        linked_ws("01KWLINKB", "127.0.0.12", lp, pp, policy),
    ] });
    put_state(&gk, &state);
    let (a, b) = (SocketAddr::from(([127, 0, 0, 11], lp)), SocketAddr::from(([127, 0, 0, 12], lp)));
    wait_for("link listeners", || TcpStream::connect(a).is_ok() && TcpStream::connect(b).is_ok());
    assert!(TcpStream::connect(("127.0.0.11", pp)).is_err(), "no plain proxy listener for a linked workspace");

    let ca = pki.link_ca.pem();
    let shim = link::Shim::connect(a, &ca, &pki.workspace("01KWLINKA")).expect("right cert, right network");

    // Refused: another workspace's cert; a cert from another CA; the right cert on another network.
    assert!(link::Shim::connect(a, &ca, &pki.workspace("01KWLINKB")).is_err(), "wrong SAN");
    let other = link::Ca::new("other");
    assert!(link::Shim::connect(a, &ca, &other.leaf(&[], Some(&link::san("01KWLINKA")))).is_err(), "other CA");
    assert!(link::Shim::connect(b, &ca, &pki.workspace("01KWLINKA")).is_err(), "cert/network mismatch");
    assert!(
        admin_stat(gk.admin, "link_01KWLINKA.rbac.denied") >= 1
            || admin_stat(gk.admin, "link_01KWLINKArbac.denied") >= 1
    );

    // Unknown services get 404.
    assert_eq!(shim.status("evil.example:443"), 404);

    // Proxy over the link: allowed by the grant; a client-sent x-fleet-peer is
    // overwritten and never reaches the upstream.
    let proxy = shim.forward("proxy.fleet.internal:3128");
    let mut s = TcpStream::connect(proxy).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(
        s,
        "GET http://{ip}:{hdr_port}/ HTTP/1.1\r\nHost: {ip}:{hdr_port}\r\nx-fleet-peer: {}\r\nConnection: close\r\n\r\n",
        link::san("01KWLINKB")
    )
    .unwrap();
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    assert!(out.starts_with("HTTP/1.1 200"), "{out}");
    assert!(!out.contains("x-fleet"), "gatekeeper headers reached the upstream: {out}");

    // Denied by policy, and a CONNECT over the link.
    let (code, body) = proxy_get(proxy, &format!("http://{ip}:{echo_port}/"));
    assert_eq!((code, body), (403, format!("claude-fleet: {ip}:{echo_port} isn't allowed for this workspace\n")));
    let (mut t, code, body) = connect(proxy, &format!("{ip}:{hdr_port}"));
    assert_eq!(code, 200, "{body}");
    write!(t, "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").unwrap();
    let mut out = String::new();
    let _ = t.read_to_string(&mut out);
    assert!(out.starts_with("HTTP/1.1 200"), "{out}");

    let h = unix_http(&gk.sock, "GET", "/v1/health", None).1;
    assert_eq!(h["contract"], 2);
}

/// A TLS echo server (cert from `ca`, SAN = `ip`).
fn tls_echo_server(ip: IpAddr, ca: &link::Ca) -> u16 {
    let cfg = std::sync::Arc::new(link::server_config(&ca.leaf(&[&ip.to_string()], None), None));
    let l = TcpListener::bind((ip, 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        for s in l.incoming().flatten() {
            let cfg = cfg.clone();
            thread::spawn(move || {
                let mut s = s;
                let mut conn = rustls::ServerConnection::new(cfg).unwrap();
                let mut tls = rustls::Stream::new(&mut conn, &mut s);
                let mut buf = [0u8; 256];
                while let Ok(n) = tls.read(&mut buf) {
                    if n == 0 || tls.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
            });
        }
    });
    port
}

/// TLS through an open tunnel: handshake, then one echo round trip.
fn tls_ping(mut s: TcpStream, ip: IpAddr, ca: &link::Ca) -> Result<(), String> {
    let cfg = std::sync::Arc::new(link::client_config(&ca.pem(), None, &[]));
    let name = rustls::pki_types::ServerName::IpAddress(ip.into());
    let mut conn = rustls::ClientConnection::new(cfg, name).map_err(|e| e.to_string())?;
    let mut tls = rustls::Stream::new(&mut conn, &mut s);
    tls.write_all(b"ping").map_err(|e| e.to_string())?;
    let mut b = [0u8; 4];
    tls.read_exact(&mut b).map_err(|e| e.to_string())?;
    (&b == b"ping").then_some(()).ok_or_else(|| "bad echo".into())
}

/// A plain request inside an open tunnel; returns the raw reply.
fn plain_in_tunnel(mut s: TcpStream) -> String {
    write!(s, "GET / HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out);
    String::from_utf8_lossy(&out).to_string()
}

/// Require TLS (D284, D290): plain `http://` refused, a tunnel's first bytes
/// checked by tls_inspector on `tls_<id>_<subject>`, exemptions, and live
/// changes with no listener added or removed.
#[test]
fn require_tls() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let ip = primary_ip().expect("a non-loopback IPv4 for the upstreams");
    let http_port = http_server(ip);
    let echo_port = echo_server(ip);
    let up_ca = link::Ca::new("upstream");
    let tls_port = tls_echo_server(ip, &up_ca);
    let pki = link::Pki::new();
    let gk = start_with(&envoy, &format!("{ip} svc.test\n"), &[pki.env()]);
    let envoy_pid = unix_http(&gk.sock, "GET", "/v1/health", None).1["envoy"]["pid"].as_u64().unwrap();
    let (lp, pp) = (free_port(), free_port());
    let mut rev = 0;
    let mut put = |ws_tls: &str, exempt: Value, ct_tls: &str| {
        rev += 1;
        let extra = json!({
            "listeners": { "workspace": { "address": "127.0.0.21" }, "containers": { "address": "127.0.0.22" } },
            "policy": {
                "workspace": { "internet": "allow", "local": "deny", "tls": ws_tls, "tlsExempt": exempt },
                "containers": { "internet": "deny", "local": "deny", "tls": ct_tls },
                "allow": [{ "pattern": format!("{ip}:{http_port}") }, { "pattern": format!("{ip}:{echo_port}") }, { "pattern": format!("{ip}:{tls_port}") }]
            }
        });
        put_state(&gk, &json!({ "revision": rev, "workspaces": [linked_ws("01KWTLS", "127.0.0.21", lp, pp, extra)] }));
    };
    put("allow-plain", json!([]), "require");
    let link_addr = SocketAddr::from(([127, 0, 0, 21], lp));
    let ct = SocketAddr::from(([127, 0, 0, 22], pp));
    wait_for("listeners", || TcpStream::connect(link_addr).is_ok() && TcpStream::connect(ct).is_ok());
    let shim = link::Shim::connect(link_addr, &pki.link_ca.pem(), &pki.workspace("01KWTLS")).unwrap();
    let proxy = shim.forward("proxy.fleet.internal:3128");
    let ev = events(&gk.sock);

    // allow-plain: plain HTTP and plain tunnels pass.
    assert_eq!(proxy_get(proxy, &format!("http://{ip}:{http_port}/")).0, 200);

    // The containers subject (a v1 listener) is on require.
    let (code, body) = proxy_get(ct, &format!("http://{ip}:{http_port}/"));
    assert_eq!(code, 403);
    assert_eq!(
        body,
        format!("claude-fleet: containers launched by this workspace require TLS; use https:// for {ip}\n")
    );

    let listener_stats = || {
        ["listener_added", "listener_removed", "listener_modified", "listener_in_place_updated"]
            .map(|n| admin_stat(gk.admin, &format!("listener_manager.{n}")))
    };
    let before = listener_stats();

    // An open plain tunnel is drained when the subject switches to require.
    let (t, code, _) = connect(proxy, &format!("{ip}:{echo_port}"));
    assert_eq!(code, 200);
    let started = Instant::now();
    let h = thread::spawn(move || ping_until_closed(t, Duration::from_secs(20)));
    thread::sleep(Duration::from_millis(500));
    put("require", json!([]), "require");
    h.join().unwrap();
    assert!(started.elapsed() < Duration::from_secs(8), "plain tunnel outlived the switch: {:?}", started.elapsed());

    // require: http:// is refused with the message and a require-tls decision.
    let (code, body) = proxy_get(proxy, &format!("http://{ip}:{http_port}/"));
    assert_eq!((code, body), (403, format!("claude-fleet: this workspace requires TLS; use https:// for {ip}\n")));
    let d = next_matching(&ev, "decision", |d| d["reason"] == "require-tls" && d["subject"] == "workspace");
    assert_eq!(d["decision"], "deny");

    // A plain tunnel gets the 403 written inside it; a TLS tunnel passes.
    let (t, code, _) = connect(proxy, &format!("{ip}:{echo_port}"));
    assert_eq!(code, 200, "the CONNECT itself is allowed");
    let reply = plain_in_tunnel(t);
    assert!(reply.starts_with("HTTP/1.1 403"), "{reply}");
    assert!(
        reply.ends_with(&format!(
            "claude-fleet: this workspace requires TLS; the tunnel to {echo_port} carried plain text\n"
        )),
        "{reply}"
    );
    let dest = format!("{ip}:{echo_port}");
    next_matching(&ev, "decision", |d| d["reason"] == "require-tls" && d["destination"] == dest.as_str());
    let (t, code, _) = connect(proxy, &format!("{ip}:{tls_port}"));
    assert_eq!(code, 200);
    tls_ping(t, ip, &up_ca).expect("TLS through a checked tunnel");
    // Same over a v1 listener (containers subject) with a grant.
    let (t, code, _) = connect(ct, &format!("{ip}:{tls_port}"));
    assert_eq!(code, 200);
    tls_ping(t, ip, &up_ca).expect("TLS through the containers listener");
    let (t, _, _) = connect(ct, &format!("{ip}:{echo_port}"));
    assert!(plain_in_tunnel(t).contains("containers launched by this workspace require TLS; the tunnel to"));

    // Exemptions: an address pattern exempts; a name pattern doesn't cover the
    // local address it resolves to; an exemption never opens a denied destination.
    put("require", json!([format!("{ip}/32"), "svc.test"]), "require");
    assert_eq!(proxy_get(proxy, &format!("http://{ip}:{http_port}/")).0, 200);
    let d = next_matching(&ev, "decision", |d| d["reason"] == "tls-exempt");
    assert_eq!((d["decision"].as_str(), d["source"].as_str()), (Some("allow"), Some("policy")));
    let (code, body) = proxy_get(proxy, &format!("http://{ip}:{}/", free_port()));
    assert_eq!(code, 403);
    assert!(body.ends_with("isn't allowed for this workspace\n"), "{body}");
    put("require", json!(["svc.test"]), "require");
    assert_eq!(proxy_get(proxy, &format!("http://svc.test:{http_port}/")).0, 403);

    // Removing an exemption drains plain tunnels it allowed.
    put("require", json!([format!("{ip}/32")]), "require");
    let (t, code, _) = connect(proxy, &format!("{ip}:{echo_port}"));
    assert_eq!(code, 200);
    let started = Instant::now();
    let h = thread::spawn(move || ping_until_closed(t, Duration::from_secs(20)));
    thread::sleep(Duration::from_millis(500));
    put("require", json!([]), "require");
    let lived = h.join().unwrap();
    assert!(lived > Duration::from_millis(400), "the exempt tunnel carried plain bytes");
    assert!(started.elapsed() < Duration::from_secs(8), "exempt tunnel outlived the removal");

    // Each drain (the switch to require, three removed exemptions) was an
    // in-place filter-chain update; no listener was added, removed or replaced.
    let after = listener_stats();
    assert_eq!((after[0], after[1]), (before[0], before[1]), "a Require TLS change added or removed a listener");
    assert_eq!(after[2] - before[2], 4, "one in-place drain per tightening change");
    assert_eq!(after[3] - before[3], 4, "drains are in-place updates");

    // Back to allow-plain: nothing drains, plain passes again.
    let lds = admin_stat(gk.admin, "listener_manager.lds.update_success");
    put("allow-plain", json!([]), "require");
    assert_eq!(proxy_get(proxy, &format!("http://{ip}:{http_port}/")).0, 200);
    wait_for("lds retry", || admin_stat(gk.admin, "listener_manager.lds.update_success") > lds);
    assert_eq!(listener_stats(), after, "switching to allow-plain touched a listener");
    assert_eq!(unix_http(&gk.sock, "GET", "/v1/health", None).1["envoy"]["pid"].as_u64().unwrap(), envoy_pid);
}

/// An HTTPS server for `name` (cert from `ca`); answers every request with
/// a 200 whose body is `name`.
fn https_server(ip: IpAddr, ca: &link::Ca, name: &str) -> u16 {
    let cfg = std::sync::Arc::new(link::server_config(&ca.leaf(&[name], None), None));
    let l = TcpListener::bind((ip, 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    let name = name.to_string();
    thread::spawn(move || {
        for s in l.incoming().flatten() {
            let (cfg, name) = (cfg.clone(), name.clone());
            thread::spawn(move || {
                let mut s = s;
                let mut conn = rustls::ServerConnection::new(cfg).unwrap();
                let mut tls = rustls::Stream::new(&mut conn, &mut s);
                let mut head = Vec::new();
                let mut b = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    match tls.read(&mut b) {
                        Ok(1) => head.push(b[0]),
                        _ => return,
                    }
                }
                let _ =
                    write!(tls, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{name}", name.len());
                let _ = tls.flush();
                tls.conn.send_close_notify();
                let _ = tls.flush();
            });
        }
    });
    port
}

/// `GET /` over TLS to `name` (SNI and cert checked) through an open tunnel.
fn https_get(mut s: TcpStream, name: &str, ca: &link::Ca) -> Result<String, String> {
    let cfg = std::sync::Arc::new(link::client_config(&ca.pem(), None, &[]));
    let sn = rustls::pki_types::ServerName::try_from(name.to_string()).map_err(|e| e.to_string())?;
    let mut conn = rustls::ClientConnection::new(cfg, sn).map_err(|e| e.to_string())?;
    let mut tls = rustls::Stream::new(&mut conn, &mut s);
    write!(tls, "GET / HTTP/1.1\r\nHost: {name}\r\nConnection: close\r\n\r\n").map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    match tls.read_to_end(&mut out) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof && !out.is_empty() => {}
        Err(e) => return Err(e.to_string()),
    }
    let out = String::from_utf8_lossy(&out).to_string();
    out.starts_with("HTTP/1.1 200")
        .then(|| out.split_once("\r\n\r\n").map(|x| x.1.to_string()).unwrap_or_default())
        .ok_or(out)
}

/// Require TLS with a tunnel to a host name: the TLS session reaches the
/// upstream that name resolves to (per name, not one address for all), and
/// HTTP over it gets that upstream's reply. Over the link and a v1 listener.
#[test]
fn require_tls_by_name() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let ip = primary_ip().expect("a non-loopback IPv4 for the upstreams");
    let ca = link::Ca::new("upstream");
    let a_port = https_server(ip, &ca, "a.tls.test");
    let b_port = https_server(ip, &ca, "b.tls.test");
    let pki = link::Pki::new();
    let gk = start_with(&envoy, &format!("{ip} a.tls.test\n{ip} b.tls.test\n"), &[pki.env()]);
    let (lp, pp) = (free_port(), free_port());
    let grants = json!([{ "pattern": format!("{ip}:{a_port}") }, { "pattern": format!("{ip}:{b_port}") }]);
    let extra = json!({
        "listeners": { "workspace": { "address": "127.0.0.23" }, "containers": { "address": "127.0.0.24" } },
        "policy": {
            "workspace": { "internet": "allow", "local": "deny", "tls": "require" },
            "containers": { "internet": "deny", "local": "deny", "tls": "require" },
            "allow": grants
        }
    });
    put_state(&gk, &json!({ "revision": 1, "workspaces": [linked_ws("01KWTLSN", "127.0.0.23", lp, pp, extra)] }));
    let link_addr = SocketAddr::from(([127, 0, 0, 23], lp));
    let ct = SocketAddr::from(([127, 0, 0, 24], pp));
    wait_for("listeners", || TcpStream::connect(link_addr).is_ok() && TcpStream::connect(ct).is_ok());
    let shim = link::Shim::connect(link_addr, &pki.link_ca.pem(), &pki.workspace("01KWTLSN")).unwrap();
    let proxy = shim.forward("proxy.fleet.internal:3128");

    // A long-lived session to one name stays open while the others are made.
    let (mut held, code, _) = connect(proxy, &format!("a.tls.test:{a_port}"));
    assert_eq!(code, 200);
    let cfg = std::sync::Arc::new(link::client_config(&ca.pem(), None, &[]));
    let mut held_conn =
        rustls::ClientConnection::new(cfg, rustls::pki_types::ServerName::try_from("a.tls.test").unwrap()).unwrap();
    while held_conn.is_handshaking() {
        held_conn.complete_io(&mut held).unwrap();
    }
    for (via, listener) in [("link", proxy), ("containers", ct), ("link", proxy), ("containers", ct)] {
        for (name, port) in [("b.tls.test", b_port), ("a.tls.test", a_port), ("b.tls.test", b_port)] {
            let (t, code, body) = connect(listener, &format!("{name}:{port}"));
            assert_eq!(code, 200, "{via} CONNECT {name}: {body}");
            assert_eq!(https_get(t, name, &ca).as_deref(), Ok(name), "{via} https://{name}:{port}/");
        }
    }
}

/// The workspace id from a PROXY v2 header's TLV 0xE0.
fn read_proxy_tlv(s: &mut TcpStream) -> Option<String> {
    let mut head = [0u8; 16];
    s.read_exact(&mut head).ok()?;
    if &head[..12] != b"\r\n\r\n\0\r\nQUIT\n" {
        return None;
    }
    let mut body = vec![0u8; u16::from_be_bytes([head[14], head[15]]) as usize];
    s.read_exact(&mut body).ok()?;
    let mut b = &body[match head[13] >> 4 {
        1 => 12,
        2 => 36,
        _ => 0,
    }..];
    while b.len() >= 3 {
        let len = u16::from_be_bytes([b[1], b[2]]) as usize;
        if b[0] == 0xE0 {
            return String::from_utf8(b[3..3 + len].to_vec()).ok();
        }
        b = &b[3 + len..];
    }
    None
}

/// The app's MCP TLS listener stand-in: PROXY v2 header, then TLS requiring a
/// gateway client cert; reports each connection's TLV and echoes.
fn mcp_tls_server(cert: link::Leaf, client_ca: String) -> (u16, mpsc::Receiver<String>) {
    let cfg = std::sync::Arc::new(link::server_config(&cert, Some(&client_ca)));
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for s in l.incoming().flatten() {
            let (cfg, tx) = (cfg.clone(), tx.clone());
            thread::spawn(move || {
                let mut s = s;
                let Some(ws) = read_proxy_tlv(&mut s) else { return };
                let mut conn = rustls::ServerConnection::new(cfg).unwrap();
                let mut tls = rustls::Stream::new(&mut conn, &mut s);
                let mut buf = [0u8; 256];
                let mut first = true;
                while let Ok(n) = tls.read(&mut buf) {
                    if first {
                        let _ = tx.send(ws.clone());
                        first = false;
                    }
                    if n == 0 || tls.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
            });
        }
    });
    (port, rx)
}

fn echo_once(addr: SocketAddr, msg: &[u8]) -> Result<Vec<u8>, String> {
    let mut s = TcpStream::connect(addr).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    s.write_all(msg).map_err(|e| e.to_string())?;
    let mut b = vec![0u8; msg.len()];
    s.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(b)
}

/// MCP over the link reaches the app over mTLS behind a PROXY v2 header
/// naming the workspace (D280); Docker passes through as raw TCP (D281).
#[test]
fn link_app_endpoints() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let pki = link::Pki::new();
    let (mcp, tlvs) =
        mcp_tls_server(pki.gateway_ca.leaf(&["host.docker.internal", "127.0.0.1"], None), pki.gateway_ca.pem());
    // A listener whose cert doesn't name host.docker.internal gets nothing.
    let (rogue, rogue_tlvs) = mcp_tls_server(pki.gateway_ca.leaf(&["rogue.example"], None), pki.gateway_ca.pem());
    let docker = echo_server(IpAddr::from([127, 0, 0, 1]));
    let gk = start_with(&envoy, "", &[pki.env()]);
    let (lp, pp) = (free_port(), free_port());
    let ws = |id: &str, addr: &str, mcp_port: u16| {
        linked_ws(
            id,
            addr,
            lp,
            pp,
            json!({ "appEndpoints": [
                { "port": 7071, "target": format!("127.0.0.1:{mcp_port}"), "tls": true, "proxyTlv": true },
                { "port": 7072, "target": format!("127.0.0.1:{docker}") }
            ] }),
        )
    };
    put_state(
        &gk,
        &json!({ "revision": 1, "workspaces": [ws("01KWAPP", "127.0.0.31", mcp), ws("01KWROGUE", "127.0.0.32", rogue)] }),
    );
    let link_addr = SocketAddr::from(([127, 0, 0, 31], lp));
    wait_for("link listener", || TcpStream::connect(link_addr).is_ok());
    assert!(TcpStream::connect(("127.0.0.31", 7071)).is_err(), "no plain app endpoint forward for a linked workspace");
    let shim = link::Shim::connect(link_addr, &pki.link_ca.pem(), &pki.workspace("01KWAPP")).unwrap();

    let m = shim.forward("mcp.fleet.internal:7071");
    assert_eq!(echo_once(m, b"token-for-01KWAPP\n").unwrap(), b"token-for-01KWAPP\n");
    assert_eq!(tlvs.recv_timeout(Duration::from_secs(5)).unwrap(), "01KWAPP");
    let d = shim.forward("docker.fleet.internal:7072");
    assert_eq!(echo_once(d, b"docker").unwrap(), b"docker");

    let rogue_link = SocketAddr::from(([127, 0, 0, 32], lp));
    wait_for("rogue link listener", || TcpStream::connect(rogue_link).is_ok());
    let shim2 = link::Shim::connect(rogue_link, &pki.link_ca.pem(), &pki.workspace("01KWROGUE")).unwrap();
    assert!(echo_once(shim2.forward("mcp.fleet.internal:7071"), b"token\n").is_err(), "server cert not checked");
    assert!(rogue_tlvs.try_recv().is_err(), "the rogue listener read a request");
}

/// The app's BrokerClient stand-in: TLS to the broker listener with SNI
/// `<id>.broker.fleet` and the app's client cert, then one echo round trip.
fn broker_round_trip(port: u16, id: &str, pki: &link::Pki, client: &link::Leaf, msg: &[u8]) -> Result<(), String> {
    let cfg = std::sync::Arc::new(link::client_config(&pki.gateway_ca.pem(), Some(client), &[]));
    let name = rustls::pki_types::ServerName::try_from(format!("{}.broker.fleet", id.to_ascii_lowercase())).unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut conn = rustls::ClientConnection::new(cfg, name).map_err(|e| e.to_string())?;
    let mut tls = rustls::Stream::new(&mut conn, &mut s);
    tls.write_all(msg).map_err(|e| e.to_string())?;
    let mut b = vec![0u8; msg.len()];
    tls.read_exact(&mut b).map_err(|e| e.to_string())?;
    (b == msg).then_some(()).ok_or_else(|| "bad echo".into())
}

/// App → broker listener (7073) → rendezvous → an idle shim stream → the
/// workspace's loopback broker (`cat` here), with the demand-driven pool.
#[test]
fn broker_rendezvous() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let pki = link::Pki::new();
    let app_cert = pki.gateway_ca.leaf(&["claude-fleet-app"], None);
    let broker = echo_server(IpAddr::from([127, 0, 0, 1]));
    let gk = start_with(&envoy, "", &[pki.env(), ("GATEKEEPER_RDV_SHRINK_MS", "1500".into())]);
    let (lp, pp, bp) = (free_port(), free_port(), free_port());
    put_state(
        &gk,
        &json!({ "revision": 1, "broker": { "port": bp }, "workspaces": [linked_ws("01KWBRK", "127.0.0.41", lp, pp, json!({}))] }),
    );
    let link_addr = SocketAddr::from(([127, 0, 0, 41], lp));
    wait_for("listeners", || TcpStream::connect(link_addr).is_ok() && TcpStream::connect(("127.0.0.1", bp)).is_ok());
    let rdv = |k: &str| unix_http(&gk.sock, "GET", "/v1/health", None).1["rendezvous"]["01KWBRK"][k].as_u64().unwrap();

    // With no shim, an app connection gives up after 5 s.
    let t = Instant::now();
    assert!(broker_round_trip(bp, "01KWBRK", &pki, &app_cert, b"x").is_err());
    let waited = t.elapsed();
    assert!(waited >= Duration::from_millis(4500) && waited < Duration::from_secs(8), "gave up after {waited:?}");

    let shim = link::Shim::connect(link_addr, &pki.link_ca.pem(), &pki.workspace("01KWBRK")).unwrap();
    shim.broker_pool(2, SocketAddr::from(([127, 0, 0, 1], broker)));
    wait_for("floor", || rdv("idle") == 2);

    broker_round_trip(bp, "01KWBRK", &pki, &app_cert, b"hello broker").unwrap();
    // A cert from another CA never reaches the rendezvous.
    let other = link::Ca::new("other").leaf(&["claude-fleet-app"], None);
    assert!(broker_round_trip(bp, "01KWBRK", &pki, &other, b"x").is_err());

    // App start: a burst of 10 against the floor-2 pool all pair after `want`.
    wait_for("floor again", || rdv("idle") == 2);
    let wants = rdv("wants");
    let t = Instant::now();
    let handles: Vec<_> = (0..10)
        .map(|i| {
            let (ca, c) = (pki.gateway_ca.pem(), link::Leaf { cert: app_cert.cert.clone(), key: app_cert.key.clone() });
            thread::spawn(move || {
                let msg = format!("burst {i}");
                let cfg = std::sync::Arc::new(link::client_config(&ca, Some(&c), &[]));
                let name = rustls::pki_types::ServerName::try_from("01kwbrk.broker.fleet").unwrap();
                let mut s = TcpStream::connect(("127.0.0.1", bp)).map_err(|e| e.to_string())?;
                s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
                let mut conn = rustls::ClientConnection::new(cfg, name).unwrap();
                let mut tls = rustls::Stream::new(&mut conn, &mut s);
                tls.write_all(msg.as_bytes()).map_err(|e| e.to_string())?;
                let mut b = vec![0u8; msg.len()];
                tls.read_exact(&mut b).map_err(|e| e.to_string())?;
                // Hold the session open so all ten are active together.
                thread::sleep(Duration::from_millis(500));
                (b == msg.as_bytes()).then_some(()).ok_or_else(|| "bad echo".to_string())
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap().expect("every burst connection paired");
    }
    assert!(t.elapsed() < Duration::from_secs(5), "burst took {:?}", t.elapsed());
    assert!(rdv("wants") > wants, "the burst asked for more streams");

    // Idle streams above the floor close after the shrink delay (1.5 s here).
    wait_for("shrink to floor", || rdv("idle") == 2 && rdv("active") == 0);
    assert_eq!(rdv("waiting"), 0);

    // When the link goes, its idle streams leave the pool.
    drop(shim);
    wait_for("pool emptied", || rdv("idle") == 0);
}

/// Envoy's allocated heap (admin `/memory`) with `N` workspaces of one
/// shape, less the same gateway with none, per workspace.
fn memory_per_workspace(envoy: &Path, linked: bool) -> u64 {
    const N: usize = 20;
    let pki = link::Pki::new();
    let gk = start_with(envoy, "", &[pki.env()]);
    let (lp, pp, bp) = (free_port(), free_port(), free_port());
    let settle = |listeners: u64| {
        wait_for("listeners active", || admin_stat(gk.admin, "listener_manager.total_listeners_active") == listeners);
        thread::sleep(Duration::from_secs(1));
        admin_memory(gk.admin)
    };
    put_state(&gk, &json!({ "revision": 1, "broker": { "port": bp }, "workspaces": [] }));
    let base = settle(0);
    let workspaces: Vec<Value> = (0..N)
        .map(|i| {
            let extra = json!({
                "listeners": { "workspace": { "address": format!("127.0.3.{}", i + 1) }, "containers": { "address": format!("127.0.4.{}", i + 1) } },
                "appEndpoints": [
                    { "port": 7071, "target": "127.0.0.1:7075", "tls": linked, "proxyTlv": linked },
                    { "port": 7072, "target": "127.0.0.1:7072" }
                ],
                "services": [{ "port": 5432, "target": "127.0.5.1:5432" }]
            });
            let mut w = linked_ws(&format!("01KWMEM{i:02}"), &format!("127.0.3.{}", i + 1), lp, pp, extra);
            if !linked {
                w.as_object_mut().unwrap().remove("link");
            }
            w
        })
        .collect();
    put_state(&gk, &json!({ "revision": 2, "broker": { "port": bp }, "workspaces": workspaces }));
    // Linked: link, its internal proxy, two tls_*, the containers proxy and a
    // service forward, plus the shared broker listener. Unlinked: two proxies,
    // two tls_*, two app forwards, a service forward.
    let listeners = if linked { 6 * N as u64 + 1 } else { 7 * N as u64 };
    settle(listeners).saturating_sub(base) / N as u64
}

/// Envoy memory per linked workspace (D288: the link's own listener, its
/// internal listeners and clusters ≲ 0.5 MB), against an unlinked workspace
/// of the same shape.
#[test]
fn envoy_memory_per_linked_workspace() {
    let Some(envoy) = envoy_bin() else {
        eprintln!("skipping: needs ENVOY_BIN or envoy on PATH");
        return;
    };
    let linked = memory_per_workspace(&envoy, true);
    let unlinked = memory_per_workspace(&envoy, false);
    let link = linked.saturating_sub(unlinked);
    eprintln!("envoy memory per workspace: linked {linked} B, unlinked {unlinked} B; the link adds {link} B");
    assert!(link < 512 << 10, "the link adds {link} B of Envoy memory per workspace");
}
