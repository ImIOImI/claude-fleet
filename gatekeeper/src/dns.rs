//! DNS for Envoy's dynamic forward proxy, on loopback only. Answers are
//! filtered: never the gateway's own networks; a name with any public
//! address gets only those; local addresses only when a grant covers the
//! address itself (DNS rebinding).

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use hickory_proto::op::{Message, MessageType, ResponseCode};
use hickory_proto::rr::rdata::A;
use hickory_proto::rr::{RData, Record, RecordType};
use tokio::net::UdpSocket;

use crate::classify::Category;
use crate::events::now_ms;
use crate::gate::Gate;
use crate::policy::effective;
use crate::resolver::Resolver;

pub fn filter(gate: &Gate, addrs: &[IpAddr]) -> Vec<IpAddr> {
    let (cat, usable) = effective(&gate.env(), addrs);
    match cat {
        Category::Internet => usable,
        Category::Local => {
            let now = now_ms();
            let c = gate.compiled();
            usable.into_iter().filter(|a| c.any_address_grant(*a, now) || gate.once_covers(*a, now)).collect()
        }
    }
}

pub async fn answer(gate: &Gate, resolver: &Resolver, query: &[u8]) -> Option<Vec<u8>> {
    let req = Message::from_vec(query).ok()?;
    let mut resp = Message::new();
    resp.set_id(req.id())
        .set_message_type(MessageType::Response)
        .set_op_code(req.op_code())
        .set_recursion_desired(req.recursion_desired())
        .set_recursion_available(true);
    let Some(q) = req.queries().first().cloned() else {
        resp.set_response_code(ResponseCode::FormErr);
        return resp.to_vec().ok();
    };
    resp.add_query(q.clone());
    let name = q.name().to_ascii();
    // Envoy asks V4_ONLY; anything else gets an empty answer.
    if q.query_type() == RecordType::A {
        let (r, ttl) = resolver.lookup(&name).await;
        match r {
            Ok(addrs) => {
                let ttl = ttl.as_secs().max(1) as u32;
                for ip in filter(gate, &addrs) {
                    if let IpAddr::V4(v4) = ip {
                        resp.add_answer(Record::from_rdata(q.name().clone(), ttl, RData::A(A(v4))));
                    }
                }
            }
            Err(_) => {
                resp.set_response_code(ResponseCode::NXDomain);
            }
        }
    }
    resp.to_vec().ok()
}

pub async fn serve(addr: SocketAddr, gate: Arc<Gate>, resolver: Arc<Resolver>) -> std::io::Result<()> {
    let sock = Arc::new(UdpSocket::bind(addr).await?);
    tracing::info!("dns on {addr}");
    let mut buf = vec![0u8; 4096];
    loop {
        let (n, peer) = match sock.recv_from(&mut buf).await {
            Ok(x) => x,
            Err(e) => {
                tracing::warn!("dns recv: {e}");
                continue;
            }
        };
        let q = buf[..n].to_vec();
        let (sock, gate, resolver) = (sock.clone(), gate.clone(), resolver.clone());
        tokio::spawn(async move {
            if let Some(r) = answer(&gate, &resolver, &q).await {
                let _ = sock.send_to(&r, peer).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gate::Timing;
    use crate::policy::NetEnv;
    use crate::resolver::parse_hosts;
    use crate::state::*;
    use hickory_proto::op::Query;
    use hickory_proto::rr::Name;
    use std::str::FromStr;

    fn gate(allow: Vec<AllowEntry>) -> Arc<Gate> {
        let g = Gate::new(Timing::default());
        g.set_env(NetEnv { never: vec!["172.29.0.0/16".parse().unwrap()], host: vec![] });
        g.apply(State {
            revision: 1,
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
                policy: Policy { allow, ..Policy::default() },
            }],
        });
        g
    }

    async fn ask(g: &Gate, r: &Resolver, name: &str, t: RecordType) -> Message {
        let mut m = Message::new();
        m.set_id(7).add_query(Query::query(Name::from_str(name).unwrap(), t));
        Message::from_vec(&answer(g, r, &m.to_vec().unwrap()).await.unwrap()).unwrap()
    }

    fn ips(m: &Message) -> Vec<String> {
        m.answers().iter().filter_map(|r| r.data().and_then(|d| d.as_a()).map(|a| a.0.to_string())).collect()
    }

    #[tokio::test]
    async fn filters_answers() {
        let r = Resolver::fixed(parse_hosts(
            "93.184.216.34 pub.test\n10.0.20.10 corp.test\n93.184.216.34 mixed.test\n10.0.0.9 mixed.test\n172.29.4.5 fleet.test\n127.0.0.1 lo.test\n10.0.30.1 other.test",
        ));
        let g = gate(vec![AllowEntry {
            pattern: "10.0.20.0/24".into(),
            subject: Some(Subject::Containers),
            expires_at: None,
        }]);
        let m = ask(&g, &r, "pub.test.", RecordType::A).await;
        assert_eq!(m.id(), 7);
        assert_eq!(ips(&m), vec!["93.184.216.34"]);
        assert_eq!(ips(&ask(&g, &r, "corp.test.", RecordType::A).await), vec!["10.0.20.10"], "address grant");
        assert_eq!(ips(&ask(&g, &r, "mixed.test.", RecordType::A).await), vec!["93.184.216.34"]);
        assert!(ips(&ask(&g, &r, "fleet.test.", RecordType::A).await).is_empty());
        assert!(ips(&ask(&g, &r, "lo.test.", RecordType::A).await).is_empty());
        let other = ask(&g, &r, "other.test.", RecordType::A).await;
        assert!(ips(&other).is_empty());
        assert_eq!(other.response_code(), ResponseCode::NoError);
        assert!(ask(&g, &r, "pub.test.", RecordType::AAAA).await.answers().is_empty());
        assert_eq!(ask(&g, &r, "missing.test.", RecordType::A).await.response_code(), ResponseCode::NXDomain);
    }
}
