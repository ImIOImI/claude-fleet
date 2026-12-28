//! fleet-gatekeeper: control plane for the claude-fleet network gateway.
//! See README.md.

mod authz;
mod classify;
mod control;
mod dns;
mod events;
mod gate;
mod netenv;
mod pattern;
mod policy;
mod rendezvous;
mod resolver;
mod state;
mod supervisor;
mod xds;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::{watch, Mutex};

fn var(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.to_string())
}

fn addr(name: &str, default: &str) -> Result<SocketAddr, String> {
    var(name, default).parse().map_err(|e| format!("{name}: {e}"))
}

fn ms(name: &str) -> Option<u64> {
    std::env::var(name).ok().and_then(|v| v.parse().ok())
}

enum Control {
    Unix(PathBuf),
    Tls(SocketAddr),
}

async fn run() -> Result<(), String> {
    let control = match var("GATEKEEPER_CONTROL", "unix:/run/gatekeeper/control.sock") {
        v if v.starts_with("unix:") => Control::Unix(PathBuf::from(&v[5..])),
        v if v.starts_with("tls:") => Control::Tls(v[4..].parse().map_err(|e| format!("GATEKEEPER_CONTROL: {e}"))?),
        v => return Err(format!("GATEKEEPER_CONTROL: expected unix:<path> or tls:<addr>, got {v:?}")),
    };
    let tls_dir = PathBuf::from(var("GATEKEEPER_TLS_DIR", "/etc/gatekeeper/tls"));
    let state_dir = PathBuf::from(var("GATEKEEPER_STATE_DIR", "/var/lib/gatekeeper"));
    let paths = xds::Paths {
        xds_dir: state_dir.join("xds"),
        tls_dir: tls_dir.clone(),
        authz: addr("GATEKEEPER_AUTHZ", "127.0.0.1:9191")?,
        admin: addr("GATEKEEPER_ADMIN", "127.0.0.1:9901")?,
        rendezvous: addr("GATEKEEPER_RENDEZVOUS", "127.0.0.1:9192")?,
    };
    let mut timing = gate::Timing::default();
    if let Some(v) = ms("GATEKEEPER_ASK_HOLD_MS") {
        timing.ask_hold = Duration::from_millis(v);
    }
    if let Some(v) = ms("GATEKEEPER_EXPIRY_GRACE_MS") {
        timing.expiry_grace_ms = v;
    }
    let mut rdv_timing = rendezvous::Timing::default();
    if let Some(v) = ms("GATEKEEPER_RDV_WAIT_MS") {
        rdv_timing.wait = Duration::from_millis(v);
    }
    if let Some(v) = ms("GATEKEEPER_RDV_SHRINK_MS") {
        rdv_timing.shrink = Duration::from_millis(v);
    }
    let hosts = std::env::var_os("GATEKEEPER_HOSTS").map(PathBuf::from);
    let dns_base = addr("GATEKEEPER_DNS", "127.53.0.1:5353")?;

    let gate = gate::Gate::new(timing);
    let resolver = Arc::new(resolver::Resolver::system(hosts));
    let dns = dns::Pool::new(dns_base, gate.clone(), resolver.clone()).map_err(|e| format!("GATEKEEPER_DNS: {e}"))?;
    let probe = netenv::Probe { interfaces: var("GATEKEEPER_INTERFACES", "1") != "0" };
    gate.set_env(netenv::build(&probe, &state::State::default(), &resolver).await);

    let mut writer = xds::Writer::new(paths.clone());
    writer
        .sync(&state::State::default(), false)
        .map_err(|e| format!("writing xds to {}: {e}", paths.xds_dir.display()))?;
    let bootstrap = state_dir.join("envoy.json");
    xds::write_atomic(&bootstrap, &xds::pretty(&xds::bootstrap(&paths)))
        .map_err(|e| format!("writing bootstrap: {e}"))?;

    let envoy_status = Arc::new(supervisor::EnvoyStatus::default());
    let rendezvous = rendezvous::Rendezvous::new(rdv_timing);
    let app = Arc::new(control::App {
        rendezvous: rendezvous.clone(),
        gate: gate.clone(),
        resolver: resolver.clone(),
        writer: Mutex::new(writer),
        dns,
        envoy: envoy_status.clone(),
        probe,
    });

    let authz_addr = paths.authz;
    let authz = authz::server(authz::Authz { gate: gate.clone(), resolver: resolver.clone() });
    let authz_task = tokio::spawn(async move {
        tonic::transport::Server::builder()
            .add_service(authz)
            .serve(authz_addr)
            .await
            .map_err(|e| format!("authz {authz_addr}: {e}"))
    });
    let rdv_addr = paths.rendezvous;
    let rdv_task = tokio::spawn(async move {
        rendezvous::serve(rendezvous, rdv_addr).await.map_err(|e| format!("rendezvous {rdv_addr}: {e}"))
    });
    let control_task = tokio::spawn({
        let app = app.clone();
        async move {
            match control {
                Control::Unix(p) => control::serve_unix(app, p).await.map_err(|e| format!("control: {e}")),
                Control::Tls(a) => {
                    let cfg = control::tls_config(&tls_dir)?;
                    control::serve_tls(app, a, cfg).await.map_err(|e| format!("control: {e}"))
                }
            }
        }
    });
    let tick_task = tokio::spawn({
        let app = app.clone();
        async move {
            let mut t = tokio::time::interval(Duration::from_secs(1));
            for n in 1u64.. {
                t.tick().await;
                // The app attaches the gateway to new networks between PUTs.
                if n % 30 == 0 {
                    let state = app.gate.compiled().state.clone();
                    app.gate.set_env(netenv::build(&app.probe, &state, &app.resolver).await);
                    app.retry_listeners().await;
                }
                app.drain_revoked().await;
            }
        }
    });

    let (stop_tx, stop_rx) = watch::channel(false);
    let envoy_bin = var("GATEKEEPER_ENVOY", "envoy");
    let supervisor_task = tokio::spawn({
        let gate = gate.clone();
        async move {
            if envoy_bin == "none" {
                return Ok(());
            }
            let mut args: Vec<String> = [
                "-c",
                &bootstrap.to_string_lossy(),
                "--disable-hot-restart",
                // Revocation drains a listener; keep that close prompt.
                "--drain-time-s",
                "2",
                "--drain-strategy",
                "immediate",
                // The access log ends tracked streams; the default flush is 10 s.
                "--file-flush-interval-msec",
                "250",
                "--log-level",
                "warn",
                // Each listener and cluster is instantiated per worker; the
                // gateway's traffic needs few, and the machine may have many cores.
                "--concurrency",
                &var("GATEKEEPER_ENVOY_CONCURRENCY", "2"),
            ]
            .iter()
            .map(|s| s.to_string())
            .collect();
            args.extend(var("GATEKEEPER_ENVOY_ARGS", "").split_whitespace().map(str::to_owned));
            let s = supervisor::Supervisor { binary: envoy_bin.into(), args, status: envoy_status, gate };
            s.run(stop_rx).await
        }
    });

    let mut term = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    let mut int = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let flatten = |r: Result<Result<(), String>, tokio::task::JoinError>| r.map_err(|e| e.to_string()).and_then(|r| r);
    let result = tokio::select! {
        _ = term.recv() => Ok(()),
        _ = int.recv() => Ok(()),
        r = authz_task => flatten(r).and(Err("authz server stopped".into())),
        r = control_task => flatten(r).and(Err("control server stopped".into())),
        r = rdv_task => flatten(r).and(Err("rendezvous stopped".into())),
        r = supervisor_task => {
            let r = flatten(r);
            if r.is_ok() { std::future::pending::<()>().await; }
            r
        }
    };
    tick_task.abort();
    let _ = stop_tx.send(true);
    // Let the supervisor deliver SIGTERM and reap Envoy.
    tokio::time::sleep(Duration::from_millis(200)).await;
    for _ in 0..50 {
        if !app.envoy.running.load(std::sync::atomic::Ordering::Relaxed) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    result
}

fn main() -> ExitCode {
    if std::env::args().any(|a| a == "--version") {
        println!("fleet-gatekeeper {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("runtime");
    match rt.block_on(run()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            tracing::error!("{e}");
            ExitCode::FAILURE
        }
    }
}
