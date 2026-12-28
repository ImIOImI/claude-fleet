//! Upstream name resolution through the container's resolver. ext_authz and
//! the DNS server share one cache, so Envoy connects to the answer that was
//! checked.

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use hickory_resolver::TokioAsyncResolver;

use crate::pattern::normalize_host;

const MIN_TTL: Duration = Duration::from_secs(5);
const MAX_TTL: Duration = Duration::from_secs(60);
const NEGATIVE_TTL: Duration = Duration::from_secs(5);

type Lookup = Result<Vec<IpAddr>, String>;

pub struct Resolver {
    upstream: Option<TokioAsyncResolver>,
    /// `GATEKEEPER_HOSTS`: hosts-format overrides consulted first, re-read
    /// when the file changes.
    hosts: Mutex<Hosts>,
    cache: Mutex<HashMap<String, (Lookup, Instant)>>,
}

pub fn parse_hosts(text: &str) -> HashMap<String, Vec<IpAddr>> {
    let mut out: HashMap<String, Vec<IpAddr>> = HashMap::new();
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or("");
        let mut f = line.split_whitespace();
        let Some(ip) = f.next().and_then(|s| s.parse::<IpAddr>().ok()) else { continue };
        for name in f {
            out.entry(normalize_host(name)).or_default().push(ip);
        }
    }
    out
}

#[derive(Default)]
struct Hosts {
    path: Option<PathBuf>,
    mtime: Option<SystemTime>,
    map: HashMap<String, Vec<IpAddr>>,
}

impl Hosts {
    fn get(&mut self, h: &str) -> Option<Vec<IpAddr>> {
        if let Some(p) = &self.path {
            let m = std::fs::metadata(p).and_then(|m| m.modified()).ok();
            if m != self.mtime {
                self.mtime = m;
                self.map = std::fs::read_to_string(p).map(|t| parse_hosts(&t)).unwrap_or_default();
            }
        }
        self.map.get(h).cloned()
    }
}

impl Resolver {
    pub fn system(hosts: Option<PathBuf>) -> Resolver {
        let upstream = match TokioAsyncResolver::tokio_from_system_conf() {
            Ok(r) => Some(r),
            Err(e) => {
                tracing::error!("no system resolver: {e}");
                None
            }
        };
        let hosts = Mutex::new(Hosts { path: hosts, ..Hosts::default() });
        Resolver { upstream, hosts, cache: Mutex::new(HashMap::new()) }
    }

    #[cfg(test)]
    pub fn fixed(map: HashMap<String, Vec<IpAddr>>) -> Resolver {
        let hosts = Mutex::new(Hosts { map, ..Hosts::default() });
        Resolver { upstream: None, hosts, cache: Mutex::new(HashMap::new()) }
    }

    /// Addresses for `host` (an IP literal resolves to itself) and how long
    /// the answer stays valid.
    pub async fn lookup(&self, host: &str) -> (Lookup, Duration) {
        let h = normalize_host(host.trim_start_matches('[').trim_end_matches(']'));
        if let Ok(ip) = h.parse::<IpAddr>() {
            return (Ok(vec![ip]), MAX_TTL);
        }
        if let Some(a) = self.hosts.lock().unwrap().get(&h) {
            return (Ok(a), MIN_TTL);
        }
        let now = Instant::now();
        if let Some((r, exp)) = self.cache.lock().unwrap().get(&h) {
            if *exp > now {
                return (r.clone(), *exp - now);
            }
        }
        let (r, ttl) = match &self.upstream {
            None => (Err(format!("{h} didn't resolve")), NEGATIVE_TTL),
            Some(up) => match up.lookup_ip(format!("{h}.")).await {
                Ok(l) => {
                    let ttl = l.valid_until().saturating_duration_since(now).clamp(MIN_TTL, MAX_TTL);
                    let addrs: Vec<IpAddr> = l.iter().collect();
                    if addrs.is_empty() {
                        (Err(format!("{h} didn't resolve")), NEGATIVE_TTL)
                    } else {
                        (Ok(addrs), ttl)
                    }
                }
                Err(_) => (Err(format!("{h} didn't resolve")), NEGATIVE_TTL),
            },
        };
        let mut cache = self.cache.lock().unwrap();
        if cache.len() > 10_000 {
            cache.retain(|_, (_, exp)| *exp > now);
        }
        cache.insert(h, (r.clone(), now + ttl));
        (r, ttl)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_format() {
        let h = parse_hosts("# c\n10.0.0.5 svc.test Alias.Test.\n::1 six # trailing\nbogus line\n");
        assert_eq!(h["svc.test"], vec!["10.0.0.5".parse::<IpAddr>().unwrap()]);
        assert_eq!(h["alias.test"], vec!["10.0.0.5".parse::<IpAddr>().unwrap()]);
        assert_eq!(h["six"], vec!["::1".parse::<IpAddr>().unwrap()]);
        assert_eq!(h.len(), 3);
    }

    #[tokio::test]
    async fn literals_and_overrides() {
        let r = Resolver::fixed(parse_hosts("10.0.0.5 svc.test"));
        assert_eq!(r.lookup("[::1]").await.0.unwrap(), vec!["::1".parse::<IpAddr>().unwrap()]);
        assert_eq!(r.lookup("SVC.test.").await.0.unwrap(), vec!["10.0.0.5".parse::<IpAddr>().unwrap()]);
        assert!(r.lookup("nope.test").await.0.is_err());
    }
}
