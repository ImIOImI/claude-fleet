//! Allow-pattern grammar: `host:port`, `host`, `*.domain[:port]`,
//! `a.b.c.d[/n][:port]`, `[v6[/n]][:port]`. Hosts are case-insensitive;
//! `*.domain` matches subdomains only, not `domain` itself.

use std::net::IpAddr;

use ipnet::IpNet;

use crate::classify::normalize;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Name(String),
    /// Stored with its leading dot: `.example.com`.
    Suffix(String),
    Net(IpNet),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pattern {
    pub target: Target,
    pub port: Option<u16>,
}

pub fn normalize_host(h: &str) -> String {
    h.trim().trim_end_matches('.').to_ascii_lowercase()
}

fn valid_name(h: &str) -> bool {
    !h.is_empty()
        && h.len() <= 253
        && h.split('.').all(|l| {
            !l.is_empty() && l.len() <= 63 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        })
}

fn parse_net(s: &str) -> Option<IpNet> {
    if let Ok(n) = s.parse::<IpNet>() {
        return Some(n.trunc());
    }
    s.parse::<IpAddr>().ok().map(|ip| IpNet::from(normalize(ip)))
}

impl Pattern {
    pub fn parse(raw: &str) -> Result<Pattern, String> {
        let s = raw.trim();
        let bad = || format!("bad pattern {raw:?}");
        let (host, port) = if let Some(rest) = s.strip_prefix('[') {
            let (inner, after) = rest.split_once(']').ok_or_else(bad)?;
            let port = match after {
                "" => None,
                p => Some(p.strip_prefix(':').ok_or_else(bad)?),
            };
            (inner, port)
        } else if s.matches(':').count() > 1 {
            (s, None) // bare IPv6
        } else {
            match s.rsplit_once(':') {
                Some((h, p)) => (h, Some(p)),
                None => (s, None),
            }
        };
        let port = match port {
            None => None,
            Some(p) => match p.parse::<u16>() {
                Ok(n) if n > 0 => Some(n),
                _ => return Err(bad()),
            },
        };
        if let Some(net) = parse_net(host) {
            return Ok(Pattern { target: Target::Net(net), port });
        }
        let host = normalize_host(host);
        if let Some(d) = host.strip_prefix("*.") {
            if !valid_name(d) {
                return Err(bad());
            }
            return Ok(Pattern { target: Target::Suffix(format!(".{d}")), port });
        }
        if !valid_name(&host) || host.contains('/') {
            return Err(bad());
        }
        Ok(Pattern { target: Target::Name(host), port })
    }

    fn port_ok(&self, port: u16) -> bool {
        self.port.is_none_or(|p| p == port)
    }

    /// Matches a destination by the name the client asked for. An IP-literal
    /// host matches only address patterns.
    pub fn matches_host(&self, host: &str, port: u16) -> bool {
        if !self.port_ok(port) {
            return false;
        }
        let h = normalize_host(host);
        match &self.target {
            Target::Name(n) => *n == h,
            Target::Suffix(s) => h.ends_with(s.as_str()),
            Target::Net(net) => h.parse::<IpAddr>().is_ok_and(|ip| net.contains(&normalize(ip))),
        }
    }

    pub fn matches_addr(&self, ip: IpAddr, port: u16) -> bool {
        self.port_ok(port) && matches!(&self.target, Target::Net(n) if n.contains(&normalize(ip)))
    }

    pub fn is_address(&self) -> bool {
        matches!(self.target, Target::Net(_))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Pattern {
        Pattern::parse(s).unwrap()
    }

    #[test]
    fn grammar() {
        assert_eq!(p("PyPI.org:443"), Pattern { target: Target::Name("pypi.org".into()), port: Some(443) });
        assert_eq!(p("pypi.org"), Pattern { target: Target::Name("pypi.org".into()), port: None });
        assert_eq!(p("*.github.com"), Pattern { target: Target::Suffix(".github.com".into()), port: None });
        assert_eq!(p("*.github.com:22").port, Some(22));
        assert_eq!(p("10.0.20.10:11434").target, Target::Net("10.0.20.10/32".parse().unwrap()));
        assert_eq!(p("10.0.20.7/24").target, Target::Net("10.0.20.0/24".parse().unwrap()));
        assert_eq!(p("10.0.20.0/24:8080").port, Some(8080));
        assert_eq!(p("[fd00::/8]:443").target, Target::Net("fd00::/8".parse().unwrap()));
        assert_eq!(p("fd00::1").target, Target::Net("fd00::1/128".parse().unwrap()));
        assert_eq!(p("[::ffff:10.0.0.1]").target, Target::Net("10.0.0.1/32".parse().unwrap()));
        for bad in ["", ":443", "host:0", "host:99999", "a..b", "*.", "*.*.x", "a b", "host:", "[::1", "10.0.0.0/33"] {
            assert!(Pattern::parse(bad).is_err(), "{bad:?} parsed");
        }
    }

    #[test]
    fn matching() {
        assert!(p("pypi.org:443").matches_host("PYPI.org.", 443));
        assert!(!p("pypi.org:443").matches_host("pypi.org", 80));
        assert!(p("pypi.org").matches_host("pypi.org", 80));
        assert!(!p("pypi.org").matches_host("files.pypi.org", 443));
        assert!(p("*.pypi.org").matches_host("files.pypi.org", 443));
        assert!(!p("*.pypi.org").matches_host("pypi.org", 443));
        assert!(!p("*.pypi.org").matches_host("evilpypi.org", 443));
        let net = p("10.0.20.0/24:11434");
        assert!(net.matches_addr("10.0.20.10".parse().unwrap(), 11434));
        assert!(net.matches_addr("::ffff:10.0.20.10".parse().unwrap(), 11434));
        assert!(!net.matches_addr("10.0.21.10".parse().unwrap(), 11434));
        assert!(!net.matches_addr("10.0.20.10".parse().unwrap(), 80));
        assert!(net.matches_host("10.0.20.10", 11434));
        assert!(!p("pypi.org").matches_addr("1.2.3.4".parse().unwrap(), 443));
    }
}
