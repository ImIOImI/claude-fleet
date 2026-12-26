//! Address classification. Mirrors `broker/internal/dialpolicy.Check`; both
//! are pinned by `testdata/address-classes.json`.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    Internet,
    Local,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Loopback,
    Unspecified,
    Multicast,
    LinkLocal,
    Private,
    Cgnat,
    ThisNetwork,
    IetfProtocol,
    Benchmark,
    Reserved,
    Broadcast,
    SixToFour,
    Public,
}

impl Kind {
    pub fn category(self) -> Category {
        if self == Kind::Public {
            Category::Internet
        } else {
            Category::Local
        }
    }

    #[cfg(test)]
    pub fn name(self) -> &'static str {
        match self {
            Kind::Loopback => "loopback",
            Kind::Unspecified => "unspecified",
            Kind::Multicast => "multicast",
            Kind::LinkLocal => "link-local",
            Kind::Private => "private",
            Kind::Cgnat => "cgnat",
            Kind::ThisNetwork => "this-network",
            Kind::IetfProtocol => "ietf-protocol",
            Kind::Benchmark => "benchmark",
            Kind::Reserved => "reserved",
            Kind::Broadcast => "broadcast",
            Kind::SixToFour => "6to4",
            Kind::Public => "public",
        }
    }
}

/// IPv4-mapped IPv6 is classified as IPv4.
pub fn normalize(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => ip,
        },
        v4 => v4,
    }
}

pub fn classify(ip: IpAddr) -> Kind {
    match normalize(ip) {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}

fn in_v4(ip: Ipv4Addr, net: [u8; 4], bits: u32) -> bool {
    let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
    (u32::from(ip) & mask) == (u32::from(Ipv4Addr::from(net)) & mask)
}

fn classify_v4(ip: Ipv4Addr) -> Kind {
    let o = ip.octets();
    if o[0] == 127 {
        return Kind::Loopback;
    }
    if ip.is_unspecified() {
        return Kind::Unspecified;
    }
    if ip.is_multicast() {
        return Kind::Multicast;
    }
    if o[0] == 169 && o[1] == 254 {
        return Kind::LinkLocal;
    }
    if ip.is_private() {
        return Kind::Private;
    }
    if ip.is_broadcast() {
        return Kind::Broadcast;
    }
    if in_v4(ip, [100, 64, 0, 0], 10) {
        return Kind::Cgnat;
    }
    if in_v4(ip, [0, 0, 0, 0], 8) {
        return Kind::ThisNetwork;
    }
    if in_v4(ip, [192, 0, 0, 0], 24) {
        return Kind::IetfProtocol;
    }
    if in_v4(ip, [198, 18, 0, 0], 15) {
        return Kind::Benchmark;
    }
    if in_v4(ip, [240, 0, 0, 0], 4) {
        return Kind::Reserved;
    }
    Kind::Public
}

fn classify_v6(ip: Ipv6Addr) -> Kind {
    let s = ip.segments();
    if ip.is_loopback() {
        return Kind::Loopback;
    }
    if ip.is_unspecified() {
        return Kind::Unspecified;
    }
    if s[0] & 0xff00 == 0xff00 {
        return Kind::Multicast;
    }
    if s[0] & 0xffc0 == 0xfe80 {
        return Kind::LinkLocal;
    }
    if s[0] & 0xfe00 == 0xfc00 {
        return Kind::Private;
    }
    let embedded = || {
        let b = ip.octets();
        Ipv4Addr::new(b[12], b[13], b[14], b[15])
    };
    // NAT64 64:ff9b::/96 and IPv4-compatible ::/96 carry an IPv4 address.
    let nat64 = s[0] == 0x64 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0];
    let compat = s[..6] == [0, 0, 0, 0, 0, 0];
    if nat64 || compat {
        return classify_v4(embedded());
    }
    if s[0] == 0x2002 {
        return Kind::SixToFour;
    }
    Kind::Public
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Doc {
        vectors: Vec<Vector>,
    }
    #[derive(serde::Deserialize)]
    struct Vector {
        addr: String,
        class: String,
        kind: String,
    }

    #[test]
    fn shared_vectors() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../testdata/address-classes.json");
        let doc: Doc = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(doc.vectors.len() > 20);
        for v in doc.vectors {
            let ip: IpAddr = v.addr.parse().unwrap();
            let k = classify(ip);
            assert_eq!(k.name(), v.kind, "{}", v.addr);
            let class = match k.category() {
                Category::Internet => "internet",
                Category::Local => "local",
            };
            assert_eq!(class, v.class, "{}", v.addr);
        }
    }
}
