//! Runs Envoy as a child: restarts it with backoff, forwards SIGTERM, reads
//! its access log (stdout) for stream ends.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::Instant;

use crate::events::Decision;
use crate::gate::{destination, Gate};
use crate::state::Subject;

#[derive(Default)]
pub struct EnvoyStatus {
    pub running: AtomicBool,
    pub restarts: AtomicU32,
    pub pid: AtomicU64,
}

pub struct Supervisor {
    pub binary: PathBuf,
    pub args: Vec<String>,
    pub status: Arc<EnvoyStatus>,
    pub gate: Arc<Gate>,
}

const MAX_FAILURES: usize = 5;
const FAILURE_WINDOW: Duration = Duration::from_secs(60);

#[derive(serde::Deserialize)]
struct AccessLine {
    sid: Option<String>,
    up: Option<u64>,
    down: Option<u64>,
    ms: Option<u64>,
    /// A `tls_<id>_<subject>` listener refused a plain tunnel.
    refused: Option<String>,
    ws: Option<String>,
    subject: Option<String>,
    host: Option<String>,
    port: Option<String>,
}

pub fn handle_access_line(gate: &Gate, line: &str) {
    tracing::debug!("access log: {line}");
    let Ok(l) = serde_json::from_str::<AccessLine>(line) else { return };
    if l.refused.as_deref() == Some("require-tls") {
        let subject = l.subject.as_deref().and_then(Subject::parse);
        let port = l.port.as_deref().and_then(|p| p.parse::<u16>().ok());
        if let (Some(ws), Some(subject), Some(host), Some(port)) = (l.ws, subject, l.host, port) {
            gate.reasoned_decision(&ws, subject, &destination(&host, port), Decision::Deny, "require-tls");
        }
        return;
    }
    if let Some(sid) = l.sid.filter(|s| !s.is_empty()) {
        gate.stream_ended(&sid, l.up.unwrap_or(0), l.down.unwrap_or(0), l.ms.unwrap_or(0));
    }
}

impl Supervisor {
    /// Returns when `stop` flips (after Envoy exits) or when Envoy keeps
    /// failing to start.
    pub async fn run(&self, mut stop: watch::Receiver<bool>) -> Result<(), String> {
        let mut exits: VecDeque<Instant> = VecDeque::new();
        let mut backoff = Duration::from_millis(250);
        loop {
            if *stop.borrow() {
                return Ok(());
            }
            let started = Instant::now();
            let mut child = match Command::new(&self.binary)
                .args(&self.args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .kill_on_drop(true)
                .spawn()
            {
                Ok(c) => c,
                Err(e) => {
                    tracing::error!("envoy spawn {:?}: {e}", self.binary);
                    exits.push_back(Instant::now());
                    if too_many(&mut exits) {
                        return Err(format!("envoy can't start: {e}"));
                    }
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(10));
                    continue;
                }
            };
            let pid = child.id().unwrap_or(0);
            self.status.pid.store(pid as u64, Ordering::Relaxed);
            self.status.running.store(true, Ordering::Relaxed);
            tracing::info!("envoy started (pid {pid})");
            if let Some(out) = child.stdout.take() {
                let gate = self.gate.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(out).lines();
                    while let Ok(Some(l)) = lines.next_line().await {
                        handle_access_line(&gate, &l);
                    }
                });
            }
            let status = tokio::select! {
                s = child.wait() => s,
                _ = stop.changed() => {
                    if pid != 0 {
                        let _ = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid as i32), nix::sys::signal::Signal::SIGTERM);
                    }
                    let s = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
                    if s.is_err() {
                        let _ = child.kill().await;
                    }
                    self.status.running.store(false, Ordering::Relaxed);
                    return Ok(());
                }
            };
            self.status.running.store(false, Ordering::Relaxed);
            self.gate.forget_streams();
            tracing::error!("envoy exited: {status:?}");
            if started.elapsed() > FAILURE_WINDOW {
                exits.clear();
                backoff = Duration::from_millis(250);
            }
            exits.push_back(Instant::now());
            if too_many(&mut exits) {
                return Err(format!("envoy exited {MAX_FAILURES} times in {}s", FAILURE_WINDOW.as_secs()));
            }
            self.status.restarts.fetch_add(1, Ordering::Relaxed);
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(10));
        }
    }
}

fn too_many(exits: &mut VecDeque<Instant>) -> bool {
    let now = Instant::now();
    while exits.front().is_some_and(|t| now.duration_since(*t) > FAILURE_WINDOW) {
        exits.pop_front();
    }
    exits.len() >= MAX_FAILURES
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gate::Timing;

    #[tokio::test]
    async fn gives_up_after_repeated_failures() {
        let s = Supervisor {
            binary: "/bin/false".into(),
            args: vec![],
            status: Arc::new(EnvoyStatus::default()),
            gate: Gate::new(Timing::default()),
        };
        let (_tx, rx) = watch::channel(false);
        tokio::time::pause();
        let r = s.run(rx).await;
        assert!(r.unwrap_err().contains("5 times"));
        assert_eq!(s.status.restarts.load(Ordering::Relaxed), 4);
    }

    #[tokio::test]
    async fn stop_terminates_child() {
        let s = Supervisor {
            binary: "/bin/sleep".into(),
            args: vec!["30".into()],
            status: Arc::new(EnvoyStatus::default()),
            gate: Gate::new(Timing::default()),
        };
        let (tx, rx) = watch::channel(false);
        let status = s.status.clone();
        let h = tokio::spawn(async move { s.run(rx).await });
        while !status.running.load(Ordering::Relaxed) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tx.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(5), h).await.unwrap().unwrap().unwrap();
        assert!(!status.running.load(Ordering::Relaxed));
    }

    #[test]
    fn access_lines() {
        let g = Gate::new(Timing::default());
        let mut rx = g.subscribe();
        handle_access_line(&g, "not json");
        handle_access_line(&g, r#"{"sid":null,"up":1,"down":2,"ms":3}"#);
        handle_access_line(&g, r#"{"sid":"abc","up":1,"down":2,"ms":3}"#);
        let refused = r#"{"refused":"require-tls","ws":"W1","subject":"containers","host":"Example.com","port":"80"}"#;
        handle_access_line(&g, refused);
        handle_access_line(&g, refused);
        let e = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
        assert_eq!(e["type"], "decision");
        assert_eq!(e["destination"], "example.com:80");
        assert_eq!(e["subject"], "containers");
        assert_eq!(e["reason"], "require-tls");
        assert_eq!(e["decision"], "deny");
        assert!(rx.try_recv().is_err(), "de-duplicated");
    }
}
