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

fn admin_stat(port: u16, name: &str) -> u64 {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(s, "GET /stats?filter=^{name}$ HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n").unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    out.lines().find_map(|l| l.strip_prefix(&format!("{name}: "))).and_then(|v| v.trim().parse().ok()).unwrap_or(0)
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
