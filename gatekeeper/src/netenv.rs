//! Builds `policy::NetEnv` from the container's interfaces and routes.

use std::net::IpAddr;

use ipnet::IpNet;

use crate::policy::NetEnv;
use crate::resolver::Resolver;
use crate::state::State;

/// Subnets of every non-loopback interface: the networks the gateway joins.
pub fn interface_subnets() -> Vec<IpNet> {
    let Ok(addrs) = nix::ifaddrs::getifaddrs() else { return Vec::new() };
    let mut out = Vec::new();
    for a in addrs {
        let (Some(addr), Some(mask)) = (a.address, a.netmask) else { continue };
        let pair = match (addr.as_sockaddr_in(), mask.as_sockaddr_in(), addr.as_sockaddr_in6(), mask.as_sockaddr_in6())
        {
            (Some(a), Some(m), _, _) => Some((IpAddr::V4(a.ip()), IpAddr::V4(m.ip()))),
            (_, _, Some(a), Some(m)) => Some((IpAddr::V6(a.ip()), IpAddr::V6(m.ip()))),
            _ => None,
        };
        let Some((ip, m)) = pair else { continue };
        if ip.is_loopback() {
            continue;
        }
        if let Ok(n) = IpNet::with_netmask(ip, m) {
            out.push(n.trunc());
        }
    }
    out
}

/// Non-zero gateways from /proc/net/route (little-endian hex).
pub fn parse_route_gateways(content: &str) -> Vec<IpAddr> {
    content
        .lines()
        .skip(1)
        .filter_map(|l| {
            let gw = l.split_whitespace().nth(2)?;
            let v = u32::from_str_radix(gw, 16).ok()?;
            let ip = std::net::Ipv4Addr::from(v.swap_bytes());
            (!ip.is_unspecified()).then_some(IpAddr::V4(ip))
        })
        .collect()
}

#[derive(Debug, Clone)]
pub struct Probe {
    /// Off in tests that run on a developer machine, where the host's own
    /// networks aren't fleet networks.
    pub interfaces: bool,
}

pub async fn build(probe: &Probe, state: &State, resolver: &Resolver) -> NetEnv {
    let mut never = if probe.interfaces { interface_subnets() } else { Vec::new() };
    for w in &state.workspaces {
        for a in [Some(w.listeners.workspace.address), w.listeners.containers.as_ref().map(|c| c.address)]
            .into_iter()
            .flatten()
        {
            never.push(IpNet::from(a));
        }
    }
    let mut host: Vec<IpNet> =
        state.egress.deny_cidrs.iter().filter_map(|c| c.parse::<IpNet>().ok()).map(|n| n.trunc()).collect();
    if let Ok(r) = std::fs::read_to_string("/proc/net/route") {
        host.extend(parse_route_gateways(&r).into_iter().map(IpNet::from));
    }
    for name in ["host.docker.internal", "gateway.docker.internal"] {
        if let (Ok(addrs), _) = resolver.lookup(name).await {
            host.extend(addrs.into_iter().map(IpNet::from));
        }
    }
    NetEnv { never, host }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_gateways() {
        let t = "Iface\tDestination\tGateway \tFlags\nIface\n eth0\t00000000\t0103A8C0\t0003\neth0\t0003A8C0\t00000000\t0001\n";
        assert_eq!(parse_route_gateways(t), vec!["192.168.3.1".parse::<IpAddr>().unwrap()]);
    }

    #[test]
    fn interfaces_exclude_loopback() {
        assert!(interface_subnets().iter().all(|n| !n.addr().is_loopback()));
    }
}
