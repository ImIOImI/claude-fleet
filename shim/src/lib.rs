//! fleet-shim: the workspace end of the mTLS link to the network gateway (README.md).

pub mod config;
pub mod control;
pub mod link;
pub mod listener;
pub mod pool;
pub mod splice;
pub mod tls;

use std::io;
use std::net::SocketAddr;
use std::sync::Arc;

use tokio::net::TcpListener;
use tokio::sync::watch;

pub use config::{Config, Service, Timing};

#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => { eprintln!("fleet-shim: {}", format_args!($($arg)*)) };
}

pub struct Shim {
    cfg: Arc<Config>,
    listeners: Vec<(Service, TcpListener)>,
    pool: Option<Arc<pool::Pool>>,
    link_tx: watch::Sender<Option<link::LinkHandle>>,
}

impl Shim {
    /// Binds the loopback listeners; they stay bound whether or not the link is up (D289).
    pub async fn bind(cfg: Config) -> io::Result<Self> {
        let mut listeners = Vec::new();
        for (svc, addr) in &cfg.listeners {
            let l = TcpListener::bind(addr)
                .await
                .map_err(|e| io::Error::new(e.kind(), format!("bind {} {addr}: {e}", svc.name())))?;
            listeners.push((*svc, l));
        }
        let (link_tx, link_rx) = watch::channel(None);
        let pool = cfg.broker.map(|b| pool::Pool::new(link_rx, b, cfg.timing.clone()));
        Ok(Self { cfg: Arc::new(cfg), listeners, pool, link_tx })
    }

    pub fn local_addr(&self, svc: Service) -> Option<SocketAddr> {
        self.listeners.iter().find(|(s, _)| *s == svc).and_then(|(_, l)| l.local_addr().ok())
    }

    pub fn pool(&self) -> Option<Arc<pool::Pool>> {
        self.pool.clone()
    }

    /// Runs until the cert dir can't be used.
    pub async fn run(self) -> Result<(), String> {
        let rx = self.link_tx.subscribe();
        for (svc, l) in self.listeners {
            tokio::spawn(listener::serve(l, svc, rx.clone(), self.cfg.timing.clone()));
        }
        if let Some(pool) = self.pool {
            tokio::spawn(pool.clone().run());
            tokio::spawn(control::run(pool, rx.clone(), self.cfg.timing.clone()));
        }
        link::run(self.cfg, self.link_tx).await
    }
}
