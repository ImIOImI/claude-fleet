use fleet_shim::{log, Config, Shim};
use tokio::signal::unix::{signal, SignalKind};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--version" | "-V") => {
            println!("fleet-shim {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Some(arg) => {
            eprintln!("usage: fleet-shim [--version]  (configured by FLEET_SHIM_* env; unknown argument {arg:?})");
            std::process::exit(2);
        }
        None => {}
    }
    let cfg = match Config::from_env(|k| std::env::var(k).ok()) {
        Ok(c) => c,
        Err(e) => {
            log!("{e}");
            std::process::exit(2);
        }
    };
    let names: Vec<_> = cfg.listeners.iter().map(|(s, a)| format!("{}={a}", s.name())).collect();
    let shim = match Shim::bind(cfg.clone()).await {
        Ok(s) => s,
        Err(e) => {
            log!("{e}");
            std::process::exit(1);
        }
    };
    log!(
        "listening on {}; link {} (certs {}){}",
        names.join(" "),
        cfg.gateway,
        cfg.cert_dir.display(),
        cfg.broker.map(|b| format!("; broker pool -> {b}")).unwrap_or_default()
    );
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    let mut int = signal(SignalKind::interrupt()).expect("SIGINT handler");
    tokio::select! {
        r = shim.run() => {
            if let Err(e) = r {
                log!("{e}; exiting");
                std::process::exit(1);
            }
        }
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
}
