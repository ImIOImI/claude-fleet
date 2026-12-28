use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use tokio::net::TcpStream;
use tokio::sync::{watch, Notify};
use tokio::time::{sleep, timeout, Instant};

use crate::config::{Timing, BROKER_AUTHORITY};
use crate::link::{self, Backoff, LinkHandle, LinkRx};
use crate::log;
use crate::splice::splice;

pub const FLOOR: u32 = 2;
pub const IDLE_CAP: u32 = 32;
pub const ACTIVE_CAP: u32 = 64;
/// The byte gatekeeper writes on an idle stream when it pairs an app connection with it.
pub const PAIR: u8 = 0x01;
/// An idle stream that ends sooner than this without pairing counts as a failure for backoff.
const QUICK_END: Duration = Duration::from_secs(1);

/// Broker stream counts. `opening` streams count against the floor and the idle cap but aren't reported.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub idle: u32,
    pub opening: u32,
    pub active: u32,
}

impl Counts {
    /// Streams to open to get back to the floor.
    pub fn floor_deficit(&self) -> u32 {
        FLOOR.saturating_sub(self.idle + self.opening)
    }

    /// How many of `want` more idle streams fit under the idle cap.
    pub fn grant(&self, want: u32) -> u32 {
        want.min(IDLE_CAP.saturating_sub(self.idle + self.opening))
    }

    /// Reported as `{idle, active}` in control frames.
    pub fn reported(&self) -> (u32, u32) {
        (self.idle, self.active)
    }
}

/// The demand-driven pool of idle `CONNECT broker.fleet.internal:7070` streams (D278, D292).
pub struct Pool {
    counts: Mutex<Counts>,
    report: watch::Sender<(u32, u32)>,
    kick: Notify,
    backoff: Mutex<Backoff>,
    logged: AtomicBool,
    link: LinkRx,
    broker: SocketAddr,
    timing: Timing,
}

impl Pool {
    pub fn new(link: LinkRx, broker: SocketAddr, timing: Timing) -> Arc<Self> {
        Arc::new(Self {
            counts: Mutex::new(Counts::default()),
            report: watch::channel((0, 0)).0,
            kick: Notify::new(),
            backoff: Mutex::new(Backoff::new(timing.backoff_min, timing.backoff_max)),
            logged: AtomicBool::new(false),
            link,
            broker,
            timing,
        })
    }

    pub fn counts(&self) -> Counts {
        *self.counts.lock().unwrap()
    }

    /// Changes whenever the reported `(idle, active)` changes.
    pub fn subscribe(&self) -> watch::Receiver<(u32, u32)> {
        self.report.subscribe()
    }

    fn update<T>(&self, f: impl FnOnce(&mut Counts) -> T) -> T {
        let mut c = self.counts.lock().unwrap();
        let out = f(&mut c);
        let reported = c.reported();
        // Published under the lock so concurrent updates can't land out of order.
        self.report.send_if_modified(|r| std::mem::replace(r, reported) != reported);
        drop(c);
        out
    }

    /// A `want` frame: open up to `n` more idle streams, within the cap.
    pub fn want(self: &Arc<Self>, n: u32) {
        let Some(h) = self.link.borrow().clone() else { return };
        let granted = self.update(|c| {
            let g = c.grant(n);
            c.opening += g;
            g
        });
        for _ in 0..granted {
            tokio::spawn(self.clone().stream(h.clone()));
        }
    }

    /// Keeps the floor on whatever link is current.
    pub async fn run(self: Arc<Self>) {
        let mut link = self.link.clone();
        self.kick.notify_one();
        loop {
            tokio::select! {
                _ = self.kick.notified() => {}
                r = link.changed() => if r.is_err() { return },
            }
            let Some(h) = link.borrow().clone() else { continue };
            let n = self.update(|c| {
                let n = c.floor_deficit();
                c.opening += n;
                n
            });
            for _ in 0..n {
                tokio::spawn(self.clone().stream(h.clone()));
            }
        }
    }

    fn failed(&self) -> Duration {
        self.backoff.lock().unwrap().next_delay()
    }

    async fn stream(self: Arc<Self>, h: LinkHandle) {
        let (tx, mut rx) = match link::open(&h, BROKER_AUTHORITY).await {
            Ok(s) => {
                self.update(|c| {
                    c.opening -= 1;
                    c.idle += 1;
                });
                s
            }
            Err(e) => {
                let delay = self.failed();
                if delay >= self.timing.backoff_max && !self.logged.swap(true, Ordering::Relaxed) {
                    log!("broker streams failing: {e}");
                }
                // Holding the opening slot through the delay is what throttles the floor refill.
                sleep(delay).await;
                self.update(|c| c.opening -= 1);
                self.kick.notify_one();
                return;
            }
        };
        let opened = Instant::now();
        let mut link = self.link.clone();
        let first = tokio::select! {
            d = first_data(&mut rx) => d,
            _ = link::superseded(&mut link, h.gen) => None,
        };
        let Some(first) = first.filter(|b| b[0] == PAIR) else {
            if opened.elapsed() < QUICK_END {
                self.update(|c| {
                    c.idle -= 1;
                    c.opening += 1;
                });
                sleep(self.failed()).await;
                self.update(|c| c.opening -= 1);
            } else {
                self.update(|c| c.idle -= 1);
            }
            self.kick.notify_one();
            return;
        };
        self.backoff.lock().unwrap().reset();
        self.logged.store(false, Ordering::Relaxed);
        let accepted = self.update(|c| {
            c.idle -= 1;
            let ok = c.active < ACTIVE_CAP;
            if ok {
                c.active += 1;
            }
            ok
        });
        self.kick.notify_one();
        if !accepted {
            log!("broker stream refused: {ACTIVE_CAP} already active");
            return;
        }
        let _ = rx.flow_control().release_capacity(first.len());
        match timeout(self.timing.broker_dial_timeout, TcpStream::connect(self.broker)).await {
            Ok(Ok(sock)) => {
                let _ = sock.set_nodelay(true);
                let _ = splice(sock, first.slice(1..), tx, rx).await;
            }
            Ok(Err(e)) => log!("broker dial {}: {e}", self.broker),
            Err(_) => log!("broker dial {}: timed out", self.broker),
        }
        self.update(|c| c.active -= 1);
    }
}

async fn first_data(rx: &mut h2::RecvStream) -> Option<Bytes> {
    loop {
        match rx.data().await {
            Some(Ok(b)) if b.is_empty() => continue,
            Some(Ok(b)) => return Some(b),
            _ => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floor_counts_opening_streams() {
        let c = |idle, opening, active| Counts { idle, opening, active };
        assert_eq!(c(0, 0, 0).floor_deficit(), 2);
        assert_eq!(c(1, 0, 5).floor_deficit(), 1);
        assert_eq!(c(1, 1, 0).floor_deficit(), 0);
        assert_eq!(c(7, 0, 0).floor_deficit(), 0);
    }

    #[test]
    fn grant_clamps_to_idle_cap() {
        let c = |idle, opening| Counts { idle, opening, active: 0 };
        assert_eq!(c(2, 0).grant(3), 3);
        assert_eq!(c(2, 0).grant(100), 30);
        assert_eq!(c(20, 10).grant(5), 2);
        assert_eq!(c(32, 0).grant(1), 0);
        assert_eq!(c(40, 0).grant(1), 0);
    }

    #[test]
    fn reported_hides_opening() {
        assert_eq!(Counts { idle: 2, opening: 3, active: 4 }.reported(), (2, 4));
    }
}
