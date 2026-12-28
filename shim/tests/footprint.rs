//! D288 footprint check against the real binary:
//! `cargo test --release --test footprint -- --ignored --nocapture`.
//! `FLEET_SHIM_BIN` measures another build (e.g. the static musl one from the runner image).

mod common;

use std::process::{Child, Command, Stdio};
use std::time::Duration;

use common::*;
use tokio::time::{sleep, Instant};

struct Kill(Child);
impl Drop for Kill {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn rss_kib(pid: u32) -> u64 {
    let s = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let line = s.lines().find(|l| l.starts_with("VmRSS:")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

fn cpu_ticks(pid: u32) -> u64 {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let rest = &s[s.rfind(')').unwrap() + 2..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    // utime and stime are fields 14 and 15 of /proc/pid/stat; `rest` starts at field 3.
    f[11].parse::<u64>().unwrap() + f[12].parse::<u64>().unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn footprint() {
    let bin = std::env::var("FLEET_SHIM_BIN").unwrap_or_else(|_| env!("CARGO_BIN_EXE_fleet-shim").to_string());
    let size = std::fs::metadata(&bin).unwrap().len();

    let ca = Ca::new("link ca");
    let dir = tempfile::tempdir().unwrap();
    write_link_dir(dir.path(), &ca, SAN);
    let mut gw = Gateway::start(ca.server(&ca), "127.0.0.1:0".parse().unwrap()).await;
    let broker = echo_server().await;
    let proxy = free_port();
    let child = Command::new(&bin)
        .env("FLEET_SHIM_GATEWAY", format!("localhost:{}", gw.addr.port()))
        .env("FLEET_SHIM_CERT_DIR", dir.path())
        .env("FLEET_SHIM_LISTEN", format!("proxy={proxy}"))
        .env("FLEET_SHIM_BROKER", broker.to_string())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    let _child = Kill(child);

    gw.control_frame(Duration::from_secs(10), |v| v["t"] == "hello").await;
    let _floor = [
        gw.broker_stream(Duration::from_secs(5)).await.unwrap(),
        gw.broker_stream(Duration::from_secs(5)).await.unwrap(),
    ];
    sleep(Duration::from_secs(2)).await;
    let idle_rss = rss_kib(pid);

    let t0 = cpu_ticks(pid);
    sleep(Duration::from_secs(5)).await;
    let tps = 100.0; // USER_HZ on Linux
    let idle_cpu = (cpu_ticks(pid) - t0) as f64 / tps / 5.0 * 100.0;

    let mut opens = Vec::new();
    for _ in 0..100 {
        let t = Instant::now();
        let (s, _) = open_local(proxy).await;
        opens.push(t.elapsed());
        drop(s);
    }
    opens.sort();
    let p50 = opens[50];
    let p99 = opens[99];

    let mut held = Vec::new();
    for i in 0..200 {
        let (mut s, _) = open_local(proxy).await;
        echo_roundtrip(&mut s, format!("stream {i}").as_bytes()).await;
        held.push(s);
    }
    sleep(Duration::from_secs(1)).await;
    let busy_rss = rss_kib(pid);

    println!("fleet-shim footprint ({bin}):");
    println!("  binary          {:.2} MiB (D288 <= 4 MB)", size as f64 / 1048576.0);
    println!("  RSS idle        {:.2} MiB (D288 <= 4 MB)", idle_rss as f64 / 1024.0);
    println!("  RSS 200 streams {:.2} MiB (D288 <= 10 MB)", busy_rss as f64 / 1024.0);
    println!("  CPU idle        {idle_cpu:.2} % over 5 s");
    println!("  stream open     p50 {p50:?}, p99 {p99:?} (D288 <= 1 ms)");

    if !cfg!(debug_assertions) {
        assert!(size <= 4_000_000, "binary {size} bytes");
        assert!(idle_rss <= 4 * 1024, "idle RSS {idle_rss} KiB");
        assert!(busy_rss <= 10 * 1024, "200-stream RSS {busy_rss} KiB");
        assert!(p50 <= Duration::from_millis(1), "stream open p50 {p50:?}");
    }
}
