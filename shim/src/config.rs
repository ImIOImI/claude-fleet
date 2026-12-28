use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

pub const BROKER_AUTHORITY: &str = "broker.fleet.internal:7070";
pub const CONTROL_AUTHORITY: &str = "control.fleet.internal:7069";
pub const DEFAULT_CERT_DIR: &str = "/fleet/link";

/// A loopback listener and the CONNECT authority its connections become.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Service {
    Proxy,
    Mcp,
    Docker,
}

impl Service {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "proxy" => Some(Self::Proxy),
            "mcp" => Some(Self::Mcp),
            "docker" => Some(Self::Docker),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Proxy => "proxy",
            Self::Mcp => "mcp",
            Self::Docker => "docker",
        }
    }

    pub fn authority(self) -> &'static str {
        match self {
            Self::Proxy => "proxy.fleet.internal:3128",
            Self::Mcp => "mcp.fleet.internal:7071",
            Self::Docker => "docker.fleet.internal:7072",
        }
    }

    pub fn default_addr(self) -> SocketAddr {
        let port = match self {
            Self::Proxy => 3128,
            Self::Mcp => 7071,
            Self::Docker => 7072,
        };
        SocketAddr::from(([127, 0, 0, 1], port))
    }
}

#[derive(Clone, Debug)]
pub struct Timing {
    /// How long a new local connection waits for the link (D289).
    pub link_wait: Duration,
    pub backoff_min: Duration,
    pub backoff_max: Duration,
    pub connect_timeout: Duration,
    pub ping_interval: Duration,
    pub ping_timeout: Duration,
    pub cert_poll: Duration,
    /// Minimum gap between `pool` frames (D292).
    pub pool_report: Duration,
    pub broker_dial_timeout: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            link_wait: Duration::from_secs(10),
            backoff_min: Duration::from_millis(250),
            backoff_max: Duration::from_secs(10),
            connect_timeout: Duration::from_secs(10),
            ping_interval: Duration::from_secs(30),
            ping_timeout: Duration::from_secs(10),
            cert_poll: Duration::from_secs(15),
            pool_report: Duration::from_millis(250),
            broker_dial_timeout: Duration::from_secs(5),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    /// `host:port` of the gateway's link listener.
    pub gateway: String,
    /// TLS server name the gateway certificate must carry (the host part of `gateway`).
    pub server_name: String,
    pub cert_dir: PathBuf,
    pub listeners: Vec<(Service, SocketAddr)>,
    /// The broker's loopback address; `None` disables the broker pool and control stream.
    pub broker: Option<SocketAddr>,
    pub timing: Timing,
}

impl Config {
    /// Reads `FLEET_SHIM_*`. `FLEET_SHIM_LISTEN` entries may carry `=addr` to override the bind address.
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let gateway = get("FLEET_SHIM_GATEWAY").filter(|s| !s.is_empty()).ok_or("FLEET_SHIM_GATEWAY is not set")?;
        let server_name =
            host_of(&gateway).ok_or_else(|| format!("FLEET_SHIM_GATEWAY must be host:port, got {gateway:?}"))?;
        let cert_dir = get("FLEET_SHIM_CERT_DIR").filter(|s| !s.is_empty()).unwrap_or_else(|| DEFAULT_CERT_DIR.into());
        let listeners = parse_listen(&get("FLEET_SHIM_LISTEN").unwrap_or_default())?;
        let broker = match get("FLEET_SHIM_BROKER").filter(|s| !s.is_empty()) {
            None => None,
            Some(s) => Some(s.parse().map_err(|_| format!("FLEET_SHIM_BROKER must be ip:port, got {s:?}"))?),
        };
        Ok(Self { gateway, server_name, cert_dir: cert_dir.into(), listeners, broker, timing: Timing::default() })
    }
}

fn host_of(hostport: &str) -> Option<String> {
    let (host, port) = hostport.rsplit_once(':')?;
    port.parse::<u16>().ok()?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    (!host.is_empty()).then(|| host.to_string())
}

/// `proxy,mcp,docker`; empty means `proxy`.
pub fn parse_listen(spec: &str) -> Result<Vec<(Service, SocketAddr)>, String> {
    let mut out: Vec<(Service, SocketAddr)> = Vec::new();
    for item in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (name, addr) = match item.split_once('=') {
            Some((n, a)) => (n, Some(a)),
            None => (item, None),
        };
        let svc = Service::parse(name).ok_or_else(|| format!("FLEET_SHIM_LISTEN: unknown service {name:?}"))?;
        if out.iter().any(|(s, _)| *s == svc) {
            return Err(format!("FLEET_SHIM_LISTEN: {name} listed twice"));
        }
        let addr = match addr {
            None => svc.default_addr(),
            Some(a) => a.parse().map_err(|_| format!("FLEET_SHIM_LISTEN: bad address {a:?} for {name}"))?,
        };
        out.push((svc, addr));
    }
    if out.is_empty() {
        out.push((Service::Proxy, Service::Proxy.default_addr()));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn service_mapping() {
        let want = [
            ("proxy", 3128, "proxy.fleet.internal:3128"),
            ("mcp", 7071, "mcp.fleet.internal:7071"),
            ("docker", 7072, "docker.fleet.internal:7072"),
        ];
        for (name, port, authority) in want {
            let s = Service::parse(name).unwrap();
            assert_eq!(s.name(), name);
            assert_eq!(s.authority(), authority);
            assert_eq!(s.default_addr(), SocketAddr::from(([127, 0, 0, 1], port)));
        }
        assert_eq!(Service::parse("broker"), None);
    }

    #[test]
    fn windows_env() {
        let c = Config::from_env(env(&[
            ("FLEET_SHIM_GATEWAY", "cf-gateway:7443"),
            ("FLEET_SHIM_CERT_DIR", "/fleet/link"),
            ("FLEET_SHIM_LISTEN", "proxy,mcp,docker"),
            ("FLEET_SHIM_BROKER", "127.0.0.1:7070"),
        ]))
        .unwrap();
        assert_eq!(c.server_name, "cf-gateway");
        assert_eq!(c.listeners.iter().map(|(s, _)| s.name()).collect::<Vec<_>>(), ["proxy", "mcp", "docker"]);
        assert!(c.listeners.iter().all(|(_, a)| a.ip().is_loopback()));
        assert_eq!(c.broker, Some("127.0.0.1:7070".parse().unwrap()));
    }

    #[test]
    fn linux_env_defaults() {
        let c = Config::from_env(env(&[("FLEET_SHIM_GATEWAY", "cf-gateway:7443")])).unwrap();
        assert_eq!(c.cert_dir, PathBuf::from("/fleet/link"));
        assert_eq!(c.listeners, vec![(Service::Proxy, "127.0.0.1:3128".parse().unwrap())]);
        assert_eq!(c.broker, None);
    }

    #[test]
    fn env_errors() {
        assert!(Config::from_env(env(&[])).is_err());
        assert!(Config::from_env(env(&[("FLEET_SHIM_GATEWAY", "cf-gateway")])).is_err());
        assert!(Config::from_env(env(&[("FLEET_SHIM_GATEWAY", "a:1"), ("FLEET_SHIM_LISTEN", "proxy,ftp")])).is_err());
        assert!(Config::from_env(env(&[("FLEET_SHIM_GATEWAY", "a:1"), ("FLEET_SHIM_LISTEN", "mcp,mcp")])).is_err());
        assert!(
            Config::from_env(env(&[("FLEET_SHIM_GATEWAY", "a:1"), ("FLEET_SHIM_BROKER", "localhost:7070")])).is_err()
        );
    }

    #[test]
    fn listen_override() {
        let l = parse_listen("proxy=127.0.0.1:13128, mcp").unwrap();
        assert_eq!(l[0], (Service::Proxy, "127.0.0.1:13128".parse().unwrap()));
        assert_eq!(l[1], (Service::Mcp, "127.0.0.1:7071".parse().unwrap()));
    }
}
