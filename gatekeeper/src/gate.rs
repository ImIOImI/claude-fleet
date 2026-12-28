//! Shared runtime state: the current policy, pending asks, the deny cache and
//! the streams Envoy is carrying on gatekeeper's authority.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use tokio::sync::{broadcast, watch};
use tokio::time::Instant;

use crate::classify::Category;
use crate::events::{now_ms, Decision, Event};
use crate::policy::{decide, Compiled, NetEnv, OnceAllow, Source, Verdict};
use crate::state::{State, Subject};

#[derive(Debug, Clone)]
pub struct Timing {
    pub ask_hold: Duration,
    pub deny_ttl_ms: u64,
    pub once_ttl_ms: u64,
    /// After a grant expires, how long its streams may outlive it before
    /// gatekeeper drains their listener (Envoy's own timer normally closes
    /// them first).
    pub expiry_grace_ms: u64,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            ask_hold: Duration::from_secs(120),
            deny_ttl_ms: 10 * 60 * 1000,
            once_ttl_ms: 60 * 1000,
            expiry_grace_ms: 2000,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AskOutcome {
    Allow,
    Denied,
    Timeout,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Allow { sid: String, expires_at: Option<u64> },
    NotAllowed,
    UserDenied,
    Timeout,
}

type AskKey = (String, Subject, String);
/// (workspace, subject, destination, decision, source, reason)
type DecisionKey = (String, Subject, String, Decision, &'static str, Option<&'static str>);

struct Pending {
    key: AskKey,
    host: String,
    port: u16,
    addrs: Vec<IpAddr>,
    deadline: Instant,
    tx: watch::Sender<Option<AskOutcome>>,
}

#[derive(Debug, Clone)]
pub struct Stream {
    pub workspace: String,
    pub subject: Subject,
    pub host: String,
    pub port: u16,
    pub addrs: Vec<IpAddr>,
    pub source: Source,
    pub expires_at: Option<u64>,
    drain_requested: Option<u64>,
}

#[derive(Default)]
struct Inner {
    pending: HashMap<String, Pending>,
    by_key: HashMap<AskKey, String>,
    deny_cache: HashMap<AskKey, u64>,
    once: Vec<OnceAllow>,
    streams: HashMap<String, Stream>,
    recent: HashMap<DecisionKey, u64>,
}

pub struct Gate {
    compiled: RwLock<Arc<Compiled>>,
    env: RwLock<Arc<NetEnv>>,
    events: broadcast::Sender<Event>,
    inner: Mutex<Inner>,
    pub timing: Timing,
}

pub fn destination(host: &str, port: u16) -> String {
    let h = crate::pattern::normalize_host(host);
    if h.contains(':') {
        format!("[{h}]:{port}")
    } else {
        format!("{h}:{port}")
    }
}

fn random_id() -> String {
    let mut b = [0u8; 12];
    getrandom::getrandom(&mut b).expect("getrandom");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Repeated policy decisions for one destination are reported once per window.
const DECISION_DEDUPE_MS: u64 = 10_000;

impl Gate {
    pub fn new(timing: Timing) -> Arc<Gate> {
        let (events, _) = broadcast::channel(4096);
        Arc::new(Gate {
            compiled: RwLock::new(Compiled::new(State::default())),
            env: RwLock::new(Arc::new(NetEnv::default())),
            events,
            inner: Mutex::new(Inner::default()),
            timing,
        })
    }

    pub fn compiled(&self) -> Arc<Compiled> {
        self.compiled.read().unwrap().clone()
    }

    pub fn env(&self) -> Arc<NetEnv> {
        self.env.read().unwrap().clone()
    }

    pub fn set_env(&self, env: NetEnv) {
        *self.env.write().unwrap() = Arc::new(env);
    }

    pub fn revision(&self) -> u64 {
        self.compiled().state.revision
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.events.subscribe()
    }

    fn emit(&self, e: Event) {
        let _ = self.events.send(e);
    }

    fn emit_decision(
        &self,
        inner: &mut Inner,
        ask_id: Option<String>,
        key: &AskKey,
        decision: Decision,
        source: &'static str,
    ) {
        self.emit_decision_why(inner, ask_id, key, decision, source, None)
    }

    fn emit_decision_why(
        &self,
        inner: &mut Inner,
        ask_id: Option<String>,
        key: &AskKey,
        decision: Decision,
        source: &'static str,
        reason: Option<&'static str>,
    ) {
        let now = now_ms();
        if ask_id.is_none() {
            let k = (key.0.clone(), key.1, key.2.clone(), decision, source, reason);
            if inner.recent.get(&k).is_some_and(|t| now < t + DECISION_DEDUPE_MS) {
                return;
            }
            inner.recent.insert(k, now);
        }
        self.emit(Event::Decision {
            ask_id,
            workspace_id: key.0.clone(),
            subject: key.1,
            destination: key.2.clone(),
            decision,
            source,
            reason,
            at: now,
        });
    }

    /// A policy decision with a reason (`require-tls`, `tls-exempt`),
    /// de-duplicated like other policy decisions.
    pub fn reasoned_decision(&self, ws: &str, subject: Subject, dest: &str, decision: Decision, reason: &'static str) {
        let mut inner = self.inner.lock().unwrap();
        let key: AskKey = (ws.to_string(), subject, dest.to_string());
        self.emit_decision_why(&mut inner, None, &key, decision, "policy", Some(reason));
    }

    /// Replaces state. The caller has validated it and checked the revision.
    pub fn apply(&self, state: State) {
        *self.compiled.write().unwrap() = Compiled::new(state);
        self.settle_pending();
    }

    /// Pending asks the new state now answers are released.
    fn settle_pending(&self) {
        let c = self.compiled();
        let env = self.env();
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        let ids: Vec<String> = inner.pending.keys().cloned().collect();
        for id in ids {
            let p = &inner.pending[&id];
            let v = decide(&c, &env, &inner.once, &p.key.0, p.key.1, &p.host, p.port, &p.addrs, now);
            let (outcome, source) = match &v {
                Verdict::Allow { source, .. } => (AskOutcome::Allow, source.name()),
                Verdict::Deny => (AskOutcome::Denied, "policy"),
                Verdict::Ask { .. } => continue,
            };
            let p = inner.pending.remove(&id).unwrap();
            inner.by_key.remove(&p.key);
            let d = if outcome == AskOutcome::Allow { Decision::Allow } else { Decision::Deny };
            self.emit_decision(&mut inner, Some(id), &p.key, d, source);
            let _ = p.tx.send(Some(outcome));
        }
    }

    /// The full decision for one request, holding it while an ask is open.
    pub async fn check(&self, ws: &str, subject: Subject, host: &str, port: u16, addrs: &[IpAddr]) -> Outcome {
        let addrs: Vec<IpAddr> = addrs.iter().map(|a| crate::classify::normalize(*a)).collect();
        let addrs = addrs.as_slice();
        let c = self.compiled();
        let env = self.env();
        let dest = destination(host, port);
        let key: AskKey = (ws.to_string(), subject, dest);
        let v = {
            let inner = self.inner.lock().unwrap();
            decide(&c, &env, &inner.once, ws, subject, host, port, addrs, now_ms())
        };
        match v {
            Verdict::Allow { source, expires_at } => {
                let mut inner = self.inner.lock().unwrap();
                self.emit_decision(&mut inner, None, &key, Decision::Allow, source.name());
                Outcome::Allow {
                    sid: self.track(&mut inner, ws, subject, host, port, addrs, source, expires_at),
                    expires_at,
                }
            }
            Verdict::Deny => {
                let mut inner = self.inner.lock().unwrap();
                self.emit_decision(&mut inner, None, &key, Decision::Deny, "policy");
                Outcome::NotAllowed
            }
            Verdict::Ask { category } => match self.ask(key.clone(), host, port, addrs, category).await {
                AskOutcome::Allow => {
                    // Re-decide: the ask may have been settled by a new grant.
                    let c = self.compiled();
                    let mut inner = self.inner.lock().unwrap();
                    let (source, expires_at) =
                        match decide(&c, &self.env(), &inner.once, ws, subject, host, port, addrs, now_ms()) {
                            Verdict::Allow { source, expires_at } => (source, expires_at),
                            _ => (Source::App, None),
                        };
                    Outcome::Allow {
                        sid: self.track(&mut inner, ws, subject, host, port, addrs, source, expires_at),
                        expires_at,
                    }
                }
                AskOutcome::Denied => Outcome::UserDenied,
                AskOutcome::Timeout => Outcome::Timeout,
            },
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn track(
        &self,
        inner: &mut Inner,
        ws: &str,
        subject: Subject,
        host: &str,
        port: u16,
        addrs: &[IpAddr],
        source: Source,
        expires_at: Option<u64>,
    ) -> String {
        let sid = random_id();
        tracing::debug!("stream {sid}: {ws}/{} {host}:{port} by {}", subject.as_str(), source.name());
        inner.streams.insert(
            sid.clone(),
            Stream {
                workspace: ws.to_string(),
                subject,
                host: crate::pattern::normalize_host(host),
                port,
                addrs: addrs.to_vec(),
                source,
                expires_at,
                drain_requested: None,
            },
        );
        sid
    }

    pub async fn ask(&self, key: AskKey, host: &str, port: u16, addrs: &[IpAddr], category: Category) -> AskOutcome {
        let (id, mut rx, deadline) = {
            let mut inner = self.inner.lock().unwrap();
            let now = now_ms();
            if inner.deny_cache.get(&key).is_some_and(|t| *t > now) {
                self.emit_decision(&mut inner, None, &key, Decision::Deny, "app");
                return AskOutcome::Denied;
            }
            if let Some(id) = inner.by_key.get(&key).cloned() {
                let p = &inner.pending[&id];
                (id, p.tx.subscribe(), p.deadline)
            } else {
                if self.events.receiver_count() == 0 {
                    self.emit_decision(&mut inner, None, &key, Decision::Timeout, "app");
                    return AskOutcome::Timeout;
                }
                let id = random_id();
                let (tx, rx) = watch::channel(None);
                let deadline = Instant::now() + self.timing.ask_hold;
                inner.pending.insert(
                    id.clone(),
                    Pending {
                        key: key.clone(),
                        host: crate::pattern::normalize_host(host),
                        port,
                        addrs: addrs.to_vec(),
                        deadline,
                        tx,
                    },
                );
                inner.by_key.insert(key.clone(), id.clone());
                self.emit(Event::Ask {
                    ask_id: id.clone(),
                    workspace_id: key.0.clone(),
                    subject: key.1,
                    destination: key.2.clone(),
                    addresses: addrs.to_vec(),
                    category,
                    at: now,
                });
                (id, rx, deadline)
            }
        };
        let wait = async {
            loop {
                if let Some(o) = *rx.borrow_and_update() {
                    return o;
                }
                if rx.changed().await.is_err() {
                    return AskOutcome::Timeout;
                }
            }
        };
        match tokio::time::timeout_at(deadline, wait).await {
            Ok(o) => o,
            Err(_) => {
                let mut inner = self.inner.lock().unwrap();
                if let Some(p) = inner.pending.remove(&id) {
                    inner.by_key.remove(&p.key);
                    self.emit_decision(&mut inner, Some(id), &p.key, Decision::Timeout, "app");
                    let _ = p.tx.send(Some(AskOutcome::Timeout));
                }
                AskOutcome::Timeout
            }
        }
    }

    /// `POST /v1/asks/{id}`. False when the ask is unknown or already over.
    pub fn answer(&self, id: &str, allow: bool) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let Some(p) = inner.pending.remove(id) else { return false };
        inner.by_key.remove(&p.key);
        let now = now_ms();
        if allow {
            inner.once.push(OnceAllow {
                workspace: p.key.0.clone(),
                subject: p.key.1,
                host: p.host.clone(),
                port: p.port,
                addrs: p.addrs.clone(),
                until_ms: now + self.timing.once_ttl_ms,
            });
        } else {
            inner.deny_cache.insert(p.key.clone(), now + self.timing.deny_ttl_ms);
        }
        let d = if allow { Decision::Allow } else { Decision::Deny };
        self.emit_decision(&mut inner, Some(id.to_string()), &p.key, d, "app");
        let _ = p.tx.send(Some(if allow { AskOutcome::Allow } else { AskOutcome::Denied }));
        true
    }

    /// Envoy's access log reported the end of a stream.
    pub fn stream_ended(&self, sid: &str, bytes_up: u64, bytes_down: u64, duration_ms: u64) {
        let Some(s) = self.inner.lock().unwrap().streams.remove(sid) else { return };
        self.emit(Event::Connection {
            workspace_id: s.workspace,
            subject: s.subject,
            destination: destination(&s.host, s.port),
            bytes_up,
            bytes_down,
            duration_ms,
            at: now_ms(),
        });
    }

    pub fn once_covers(&self, ws: &str, subject: Subject, ip: IpAddr, now: u64) -> bool {
        let ip = crate::classify::normalize(ip);
        self.inner
            .lock()
            .unwrap()
            .once
            .iter()
            .any(|o| o.until_ms > now && o.workspace == ws && o.subject == subject && o.addrs.contains(&ip))
    }

    /// Envoy restarted: every stream it carried is gone.
    pub fn forget_streams(&self) {
        self.inner.lock().unwrap().streams.clear();
    }

    pub fn live_streams(&self) -> usize {
        self.inner.lock().unwrap().streams.len()
    }

    /// Streams the current state no longer authorizes. Returns the
    /// (workspace, subject) listeners whose connections must be drained.
    pub fn revalidate(&self) -> Vec<(String, Subject)> {
        let c = self.compiled();
        let env = self.env();
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        inner.once.retain(|o| o.until_ms > now);
        inner.deny_cache.retain(|_, t| *t > now);
        inner.recent.retain(|_, t| now < *t + DECISION_DEDUPE_MS);
        let once = inner.once.clone();
        let mut drains = Vec::new();
        for s in inner.streams.values_mut() {
            let v = decide(&c, &env, &once, &s.workspace, s.subject, &s.host, s.port, &s.addrs, now);
            match (v, &s.source) {
                (Verdict::Allow { source, expires_at }, _) => {
                    // One-off allows stay one-off; a grant covering them makes them revocable.
                    if !(s.source == Source::App && source == Source::App) {
                        s.source = source;
                        s.expires_at = expires_at;
                    }
                    s.drain_requested = None;
                }
                (_, Source::App) => {}
                _ => {
                    if s.expires_at.is_some_and(|t| now < t + self.timing.expiry_grace_ms) {
                        continue;
                    }
                    if s.drain_requested.is_some_and(|t| now < t + 10_000) {
                        continue;
                    }
                    s.drain_requested = Some(now);
                    let k = (s.workspace.clone(), s.subject);
                    if !drains.contains(&k) {
                        drains.push(k);
                    }
                }
            }
        }
        drains
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::*;

    fn st(rev: u64, internet: Mode, allow: Vec<AllowEntry>) -> State {
        State {
            revision: rev,
            egress: Egress::default(),
            broker: None,
            workspaces: vec![Workspace {
                id: "w1".into(),
                listeners: Listeners {
                    workspace: ListenerAddr { address: "172.29.3.2".parse().unwrap() },
                    containers: None,
                },
                proxy_port: 3128,
                app_endpoints: vec![],
                services: vec![],
                broker_sni: None,
                link: None,
                policy: Policy {
                    workspace: Categories::new(internet, Mode::Ask),
                    containers: Categories::new(internet, Mode::Ask),
                    allow,
                },
            }],
        }
    }

    fn fast() -> Timing {
        Timing { ask_hold: Duration::from_millis(300), deny_ttl_ms: 60_000, once_ttl_ms: 60_000, expiry_grace_ms: 0 }
    }

    fn pub_ip() -> Vec<IpAddr> {
        vec!["93.184.216.34".parse().unwrap()]
    }

    async fn next_ask(rx: &mut broadcast::Receiver<Event>) -> String {
        loop {
            if let Event::Ask { ask_id, .. } = rx.recv().await.unwrap() {
                return ask_id;
            }
        }
    }

    #[tokio::test]
    async fn no_subscriber_fails_fast() {
        let g = Gate::new(fast());
        g.apply(st(1, Mode::Ask, vec![]));
        let t = Instant::now();
        assert_eq!(g.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await, Outcome::Timeout);
        assert!(t.elapsed() < Duration::from_millis(100));
    }

    #[tokio::test]
    async fn ask_allow_dedupes_and_releases_all_waiters() {
        let g = Gate::new(fast());
        g.apply(st(1, Mode::Ask, vec![]));
        let mut rx = g.subscribe();
        let (a, b) = (g.clone(), g.clone());
        let h1 = tokio::spawn(async move { a.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await });
        let id = next_ask(&mut rx).await;
        let h2 = tokio::spawn(async move { b.check("w1", Subject::Workspace, "X.COM", 443, &pub_ip()).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(g.answer(&id, true));
        assert!(!g.answer(&id, true), "answered twice");
        assert!(matches!(h1.await.unwrap(), Outcome::Allow { .. }));
        assert!(matches!(h2.await.unwrap(), Outcome::Allow { .. }));
        // The one-off allow covers an immediate retry without a new ask.
        assert!(matches!(g.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await, Outcome::Allow { .. }));
        let mut asks = 0;
        while let Ok(e) = rx.try_recv() {
            if matches!(e, Event::Ask { .. }) {
                asks += 1;
            }
        }
        assert_eq!(asks, 0, "only one ask for the destination");
    }

    #[tokio::test]
    async fn deny_is_cached() {
        let g = Gate::new(fast());
        g.apply(st(1, Mode::Ask, vec![]));
        let mut rx = g.subscribe();
        let a = g.clone();
        let h = tokio::spawn(async move { a.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await });
        let id = next_ask(&mut rx).await;
        assert!(g.answer(&id, false));
        assert_eq!(h.await.unwrap(), Outcome::UserDenied);
        let t = Instant::now();
        assert_eq!(g.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await, Outcome::UserDenied);
        assert!(t.elapsed() < Duration::from_millis(50));
        // Another subject isn't covered by the cached deny.
        let a = g.clone();
        let h = tokio::spawn(async move { a.check("w1", Subject::Containers, "x.com", 443, &pub_ip()).await });
        next_ask(&mut rx).await;
        assert_eq!(h.await.unwrap(), Outcome::Timeout);
    }

    #[tokio::test]
    async fn ask_times_out() {
        let g = Gate::new(fast());
        g.apply(st(1, Mode::Ask, vec![]));
        let mut rx = g.subscribe();
        let t = Instant::now();
        assert_eq!(g.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await, Outcome::Timeout);
        assert!(t.elapsed() >= Duration::from_millis(300));
        let mut saw_timeout = false;
        while let Ok(e) = rx.try_recv() {
            if let Event::Decision { decision: Decision::Timeout, ask_id: Some(_), .. } = e {
                saw_timeout = true;
            }
        }
        assert!(saw_timeout);
    }

    #[tokio::test]
    async fn new_state_settles_pending_asks() {
        let g = Gate::new(fast());
        g.apply(st(1, Mode::Ask, vec![]));
        let mut rx = g.subscribe();
        let a = g.clone();
        let h = tokio::spawn(async move { a.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await });
        next_ask(&mut rx).await;
        g.apply(st(2, Mode::Ask, vec![AllowEntry { pattern: "x.com:443".into(), subject: None, expires_at: None }]));
        match h.await.unwrap() {
            Outcome::Allow { expires_at, .. } => assert_eq!(expires_at, None),
            o => panic!("{o:?}"),
        }
    }

    #[tokio::test]
    async fn revocation_and_expiry_drain() {
        let g = Gate::new(fast());
        let grant = |exp| AllowEntry { pattern: "x.com".into(), subject: None, expires_at: exp };
        g.apply(st(1, Mode::Deny, vec![grant(None)]));
        let Outcome::Allow { sid, .. } = g.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await else {
            panic!()
        };
        assert!(g.revalidate().is_empty());
        g.apply(st(2, Mode::Deny, vec![]));
        assert_eq!(g.revalidate(), vec![("w1".to_string(), Subject::Workspace)]);
        assert!(g.revalidate().is_empty(), "drain requested once");
        g.stream_ended(&sid, 1, 2, 3);
        assert_eq!(g.live_streams(), 0);

        let exp = now_ms() + 150;
        g.apply(st(3, Mode::Deny, vec![grant(Some(exp))]));
        let Outcome::Allow { expires_at, .. } = g.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await else {
            panic!()
        };
        assert_eq!(expires_at, Some(exp));
        assert!(g.revalidate().is_empty());
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(g.revalidate().len(), 1);
    }

    #[tokio::test]
    async fn policy_allowed_streams_close_when_policy_flips() {
        let g = Gate::new(fast());
        g.apply(st(1, Mode::Allow, vec![]));
        assert!(matches!(g.check("w1", Subject::Workspace, "x.com", 443, &pub_ip()).await, Outcome::Allow { .. }));
        g.apply(st(2, Mode::Allow, vec![]));
        assert!(g.revalidate().is_empty());
        g.apply(st(3, Mode::Deny, vec![]));
        assert_eq!(g.revalidate().len(), 1);
    }
}
