//! The allow/deny/ask decision for one destination. Pure: callers supply the
//! resolved addresses, the clock and the app's one-off allows.

use std::net::IpAddr;
use std::sync::Arc;

use ipnet::IpNet;

use crate::classify::{classify, normalize, Category};
use crate::pattern::{normalize_host, Pattern};
use crate::state::{AllowEntry, Categories, Mode, State, Subject};

/// Where an address sits from the gateway's point of view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// The gateway itself, fleet networks, other workspaces: never proxied.
    Never,
    Local,
    Internet,
}

/// Facts about the gateway's surroundings that refine classification.
#[derive(Debug, Clone, Default)]
pub struct NetEnv {
    /// Subnets the gateway is attached to (workspace, launched-container and
    /// egress networks) plus every listener address in state.
    pub never: Vec<IpNet>,
    /// Docker host ranges: `egress.denyCidrs`, default gateways,
    /// `host.docker.internal`.
    pub host: Vec<IpNet>,
}

impl NetEnv {
    /// Single addresses beat subnets: a listener address is never reachable,
    /// and a host address (e.g. a network's gateway, which is the Docker host)
    /// stays grantable even inside a subnet the gateway is attached to.
    pub fn class(&self, ip: IpAddr) -> Class {
        let ip = normalize(ip);
        let single = |n: &&IpNet| n.prefix_len() == n.max_prefix_len();
        if ip.is_loopback() || ip.is_unspecified() || self.never.iter().filter(single).any(|n| n.contains(&ip)) {
            return Class::Never;
        }
        if self.host.iter().filter(single).any(|n| n.contains(&ip)) {
            return Class::Local;
        }
        if self.never.iter().any(|n| n.contains(&ip)) {
            return Class::Never;
        }
        if self.host.iter().any(|n| n.contains(&ip)) {
            return Class::Local;
        }
        match classify(ip).category() {
            Category::Internet => Class::Internet,
            Category::Local => Class::Local,
        }
    }
}

/// A one-off allow from `POST /v1/asks/{id}`, kept briefly so the client's
/// immediate retries and parallel connections pass too.
#[derive(Debug, Clone)]
pub struct OnceAllow {
    pub workspace: String,
    pub subject: Subject,
    pub host: String,
    pub port: u16,
    pub addrs: Vec<IpAddr>,
    pub until_ms: u64,
}

/// Identifies the allow entry that authorized a stream, so revocation can
/// find the streams it covered.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct GrantKey {
    pub pattern: String,
    pub subject: Option<Subject>,
    pub expires_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    Policy,
    Grant(GrantKey),
    App,
}

impl Source {
    pub fn name(&self) -> &'static str {
        match self {
            Source::Policy => "policy",
            Source::Grant(_) => "grant",
            Source::App => "app",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Allow { source: Source, expires_at: Option<u64> },
    Deny,
    Ask { category: Category },
}

/// Allow entries with their parsed patterns, for one state revision.
pub struct Compiled {
    pub state: State,
    entries: Vec<(String, Vec<(Pattern, AllowEntry)>)>,
    /// `tlsExempt` per workspace: [workspace subject, containers subject].
    exempt: Vec<(String, [Vec<Pattern>; 2])>,
}

impl Compiled {
    pub fn new(state: State) -> Arc<Compiled> {
        let entries = state
            .workspaces
            .iter()
            .map(|w| {
                let list = w
                    .policy
                    .allow
                    .iter()
                    .filter_map(|e| Pattern::parse(&e.pattern).ok().map(|p| (p, e.clone())))
                    .collect();
                (w.id.clone(), list)
            })
            .collect();
        let parse = |c: &Categories| c.tls_exempt.iter().filter_map(|p| Pattern::parse(p).ok()).collect();
        let exempt = state
            .workspaces
            .iter()
            .map(|w| (w.id.clone(), [parse(&w.policy.workspace), parse(&w.policy.containers)]))
            .collect();
        Arc::new(Compiled { state, entries, exempt })
    }

    /// The subject's `tlsExempt` covers this destination, matched like an
    /// allow entry: a name pattern covers public addresses only, an address
    /// pattern the addresses it covers.
    pub fn tls_exempt(
        &self,
        env: &NetEnv,
        ws: &str,
        subject: Subject,
        host: &str,
        port: u16,
        addrs: &[IpAddr],
    ) -> bool {
        let Some((_, lists)) = self.exempt.iter().find(|(id, _)| id == ws) else { return false };
        let list = &lists[match subject {
            Subject::Workspace => 0,
            Subject::Containers => 1,
        }];
        let (category, usable) = effective(env, addrs);
        list.iter().any(|p| {
            (category == Category::Internet && !p.is_address() && p.matches_host(host, port))
                || usable.iter().any(|a| p.matches_addr(*a, port))
        })
    }

    fn entries(&self, ws: &str) -> &[(Pattern, AllowEntry)] {
        self.entries.iter().find(|(id, _)| id == ws).map(|(_, e)| e.as_slice()).unwrap_or(&[])
    }

    /// An unexpired address pattern of this workspace and subject covers
    /// `ip`: the local addresses its DNS answers may contain.
    pub fn address_grant(&self, ws: &str, subject: Subject, ip: IpAddr, now_ms: u64) -> bool {
        self.entries(ws).iter().any(|(p, e)| {
            live(e, now_ms)
                && e.subject.is_none_or(|s| s == subject)
                && matches!(&p.target, crate::pattern::Target::Net(n) if n.contains(&normalize(ip)))
        })
    }
}

fn live(e: &AllowEntry, now_ms: u64) -> bool {
    e.expires_at.is_none_or(|t| t > now_ms)
}

fn key(e: &AllowEntry) -> GrantKey {
    GrantKey { pattern: e.pattern.clone(), subject: e.subject, expires_at: e.expires_at }
}

/// Picks the longest-lived of several grants.
fn better(a: Option<GrantKey>, b: GrantKey) -> Option<GrantKey> {
    match a {
        None => Some(b),
        Some(a) => match (a.expires_at, b.expires_at) {
            (None, _) => Some(a),
            (_, None) => Some(b),
            (Some(x), Some(y)) => Some(if y > x { b } else { a }),
        },
    }
}

/// The addresses a destination may actually use: a name with any public
/// address is judged (and answered by DNS) on its public addresses alone, so
/// a grant for a local address can't ride on a mixed answer.
pub fn effective(env: &NetEnv, addrs: &[IpAddr]) -> (Category, Vec<IpAddr>) {
    let classed: Vec<(IpAddr, Class)> = addrs.iter().map(|a| (normalize(*a), env.class(*a))).collect();
    let internet: Vec<IpAddr> = classed.iter().filter(|(_, c)| *c == Class::Internet).map(|(a, _)| *a).collect();
    if !internet.is_empty() {
        return (Category::Internet, internet);
    }
    (Category::Local, classed.iter().filter(|(_, c)| *c == Class::Local).map(|(a, _)| *a).collect())
}

#[allow(clippy::too_many_arguments)]
pub fn decide(
    c: &Compiled,
    env: &NetEnv,
    once: &[OnceAllow],
    ws: &str,
    subject: Subject,
    host: &str,
    port: u16,
    addrs: &[IpAddr],
    now_ms: u64,
) -> Verdict {
    let Some(w) = c.state.workspace(ws) else { return Verdict::Deny };
    let (category, usable) = effective(env, addrs);
    if usable.is_empty() {
        return Verdict::Deny;
    }
    let cats = w.policy.categories(subject);
    if category == Category::Internet && cats.internet == Mode::Allow {
        return Verdict::Allow { source: Source::Policy, expires_at: None };
    }
    let entries = c.entries(ws).iter().filter(|(_, e)| live(e, now_ms) && e.subject.is_none_or(|s| s == subject));
    let mut grant: Option<GrantKey> = None;
    for (p, e) in entries {
        // A name pattern covers public addresses only (DNS rebinding).
        let by_name = category == Category::Internet && !p.is_address() && p.matches_host(host, port);
        let by_addr = usable.iter().any(|a| p.matches_addr(*a, port));
        if by_name || by_addr {
            grant = better(grant, key(e));
        }
    }
    if let Some(g) = grant {
        let expires_at = g.expires_at;
        return Verdict::Allow { source: Source::Grant(g), expires_at };
    }
    let h = normalize_host(host);
    let once_ok = once.iter().any(|o| {
        o.until_ms > now_ms
            && o.workspace == ws
            && o.subject == subject
            && o.port == port
            && o.host == h
            && usable.iter().all(|a| o.addrs.contains(a))
    });
    if once_ok {
        return Verdict::Allow { source: Source::App, expires_at: None };
    }
    match match category {
        Category::Internet => cats.internet,
        Category::Local => cats.local,
    } {
        Mode::Ask => Verdict::Ask { category },
        _ => Verdict::Deny,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::*;

    fn state(allow: Vec<AllowEntry>, ws: Categories, ct: Categories) -> Arc<Compiled> {
        Compiled::new(State {
            revision: 1,
            egress: Egress::default(),
            broker: None,
            workspaces: vec![Workspace {
                id: "w1".into(),
                listeners: Listeners {
                    workspace: ListenerAddr { address: "172.29.3.2".parse().unwrap() },
                    containers: Some(ListenerAddr { address: "172.29.4.2".parse().unwrap() }),
                },
                proxy_port: 3128,
                app_endpoints: vec![],
                services: vec![],
                broker_sni: None,
                link: None,
                policy: Policy { workspace: ws, containers: ct, allow },
            }],
        })
    }

    fn entry(p: &str, s: Option<Subject>, exp: Option<u64>) -> AllowEntry {
        AllowEntry { pattern: p.into(), subject: s, expires_at: exp }
    }

    fn ips(s: &[&str]) -> Vec<IpAddr> {
        s.iter().map(|a| a.parse().unwrap()).collect()
    }

    const ALLOW_DENY: Categories = Categories::new(Mode::Allow, Mode::Deny);
    const ASK_DENY: Categories = Categories::new(Mode::Ask, Mode::Deny);
    const DENY_ASK: Categories = Categories::new(Mode::Deny, Mode::Ask);

    fn env() -> NetEnv {
        NetEnv {
            never: vec!["172.29.3.0/24".parse().unwrap(), "172.29.4.0/24".parse().unwrap()],
            host: vec!["192.168.65.0/24".parse().unwrap()],
        }
    }

    #[test]
    fn categories() {
        let c = state(vec![], ALLOW_DENY, ASK_DENY);
        let d = |s, a: &[&str]| decide(&c, &env(), &[], "w1", s, "x.com", 443, &ips(a), 0);
        assert_eq!(d(Subject::Workspace, &["8.8.8.8"]), Verdict::Allow { source: Source::Policy, expires_at: None });
        assert_eq!(d(Subject::Containers, &["8.8.8.8"]), Verdict::Ask { category: Category::Internet });
        assert_eq!(d(Subject::Workspace, &["10.0.0.1"]), Verdict::Deny);
        assert_eq!(d(Subject::Workspace, &["127.0.0.1"]), Verdict::Deny);
        assert_eq!(d(Subject::Workspace, &["172.29.4.5"]), Verdict::Deny, "fleet network");
        assert_eq!(d(Subject::Workspace, &[]), Verdict::Deny);
        let c2 = state(vec![], DENY_ASK, DENY_ASK);
        let d2 = |a: &[&str]| decide(&c2, &env(), &[], "w1", Subject::Workspace, "x.com", 443, &ips(a), 0);
        assert_eq!(d2(&["192.168.65.254"]), Verdict::Ask { category: Category::Local }, "docker host is local");
        assert_eq!(d2(&["8.8.8.8"]), Verdict::Deny);
        assert_eq!(d2(&["8.8.8.8", "10.0.0.1"]), Verdict::Deny, "mixed answer judged as internet");
        assert_eq!(decide(&c2, &env(), &[], "nope", Subject::Workspace, "x", 1, &ips(&["8.8.8.8"]), 0), Verdict::Deny);
    }

    #[test]
    fn grants_subjects_and_expiry() {
        let c = state(
            vec![
                entry("pypi.org:443", Some(Subject::Containers), Some(1000)),
                entry("10.0.20.10:11434", None, None),
                entry("*.corp.example", None, None),
            ],
            ASK_DENY,
            ASK_DENY,
        );
        let d = |s, h: &str, port, a: &[&str], now| decide(&c, &env(), &[], "w1", s, h, port, &ips(a), now);
        let pypi =
            GrantKey { pattern: "pypi.org:443".into(), subject: Some(Subject::Containers), expires_at: Some(1000) };
        assert_eq!(
            d(Subject::Containers, "pypi.org", 443, &["151.101.0.223"], 999),
            Verdict::Allow { source: Source::Grant(pypi), expires_at: Some(1000) }
        );
        assert_eq!(
            d(Subject::Containers, "pypi.org", 443, &["151.101.0.223"], 1000),
            Verdict::Ask { category: Category::Internet },
            "expired"
        );
        assert_eq!(
            d(Subject::Workspace, "pypi.org", 443, &["151.101.0.223"], 0),
            Verdict::Ask { category: Category::Internet },
            "other subject"
        );
        assert!(matches!(d(Subject::Workspace, "10.0.20.10", 11434, &["10.0.20.10"], 0), Verdict::Allow { .. }));
        assert!(
            matches!(d(Subject::Containers, "ollama.corp", 11434, &["10.0.20.10"], 0), Verdict::Allow { .. }),
            "address grant covers a name"
        );
        assert_eq!(d(Subject::Workspace, "10.0.20.10", 80, &["10.0.20.10"], 0), Verdict::Deny, "port");
        // Rebinding: an allowed name resolving to a local address isn't allowed by the name.
        assert_eq!(d(Subject::Workspace, "a.corp.example", 443, &["10.9.9.9"], 0), Verdict::Deny);
        assert!(matches!(d(Subject::Workspace, "a.corp.example", 443, &["93.184.216.34"], 0), Verdict::Allow { .. }));
    }

    #[test]
    fn longest_grant_wins() {
        let c = state(
            vec![entry("x.com", None, Some(10)), entry("x.com:443", None, Some(50)), entry("*.x.com", None, None)],
            ASK_DENY,
            ASK_DENY,
        );
        let v = decide(&c, &env(), &[], "w1", Subject::Workspace, "x.com", 443, &ips(&["8.8.8.8"]), 0);
        assert_eq!(
            v,
            Verdict::Allow {
                source: Source::Grant(GrantKey { pattern: "x.com:443".into(), subject: None, expires_at: Some(50) }),
                expires_at: Some(50)
            }
        );
        let v = decide(&c, &env(), &[], "w1", Subject::Workspace, "a.x.com", 443, &ips(&["8.8.8.8"]), 0);
        assert!(matches!(v, Verdict::Allow { expires_at: None, .. }));
    }

    #[test]
    fn once_allow() {
        let c = state(vec![], ASK_DENY, ASK_DENY);
        let once = vec![OnceAllow {
            workspace: "w1".into(),
            subject: Subject::Workspace,
            host: "x.com".into(),
            port: 443,
            addrs: ips(&["8.8.8.8"]),
            until_ms: 100,
        }];
        let d = |h: &str, a: &[&str], now| decide(&c, &env(), &once, "w1", Subject::Workspace, h, 443, &ips(a), now);
        assert_eq!(d("X.com", &["8.8.8.8"], 50), Verdict::Allow { source: Source::App, expires_at: None });
        assert_eq!(d("x.com", &["8.8.8.8"], 100), Verdict::Ask { category: Category::Internet });
        assert_eq!(
            d("x.com", &["9.9.9.9"], 50),
            Verdict::Ask { category: Category::Internet },
            "re-resolved elsewhere"
        );
    }

    #[test]
    fn dns_grant_view() {
        let c =
            state(vec![entry("10.0.20.0/24", None, Some(10)), entry("corp.example", None, None)], ASK_DENY, ASK_DENY);
        let g = |ws, s, ip: &str, now| c.address_grant(ws, s, ip.parse().unwrap(), now);
        assert!(g("w1", Subject::Workspace, "10.0.20.10", 5));
        assert!(!g("w1", Subject::Workspace, "10.0.20.10", 10), "expired");
        assert!(!g("w1", Subject::Workspace, "10.0.21.1", 0));
        assert!(!g("other", Subject::Workspace, "10.0.20.10", 5), "another workspace");
        let c2 = state(vec![entry("10.0.20.10", Some(Subject::Containers), None)], ASK_DENY, ASK_DENY);
        assert!(c2.address_grant("w1", Subject::Containers, "10.0.20.10".parse().unwrap(), 0));
        assert!(!c2.address_grant("w1", Subject::Workspace, "10.0.20.10".parse().unwrap(), 0), "another subject");
    }

    #[test]
    fn tls_exemptions() {
        let mut ws = ASK_DENY;
        ws.tls_exempt = vec!["10.0.20.0/24:80".into(), "*.corp.example".into()];
        let c = state(vec![], ws, ASK_DENY);
        let e = |s, h: &str, port, a: &[&str]| c.tls_exempt(&env(), "w1", s, h, port, &ips(a));
        assert!(e(Subject::Workspace, "ollama", 80, &["10.0.20.10"]), "address pattern covers a name");
        assert!(!e(Subject::Workspace, "ollama", 81, &["10.0.20.10"]), "port");
        assert!(e(Subject::Workspace, "a.corp.example", 80, &["93.184.216.34"]));
        assert!(!e(Subject::Workspace, "a.corp.example", 80, &["10.9.9.9"]), "a name covers public addresses only");
        assert!(!e(Subject::Containers, "a.corp.example", 80, &["93.184.216.34"]), "other subject");
        assert!(!c.tls_exempt(&env(), "nope", Subject::Workspace, "a.corp.example", 80, &ips(&["93.184.216.34"])));
    }

    #[test]
    fn single_addresses_beat_subnets() {
        let env = NetEnv {
            never: vec!["172.29.9.0/24".parse().unwrap(), "172.29.9.2/32".parse().unwrap()],
            host: vec!["172.29.9.1/32".parse().unwrap(), "172.29.0.0/16".parse().unwrap()],
        };
        assert_eq!(env.class("172.29.9.1".parse().unwrap()), Class::Local, "host address inside an attached subnet");
        assert_eq!(env.class("172.29.9.2".parse().unwrap()), Class::Never, "listener address");
        assert_eq!(env.class("172.29.9.7".parse().unwrap()), Class::Never, "peer on an attached subnet");
        assert_eq!(env.class("172.29.8.7".parse().unwrap()), Class::Local);
    }
}
