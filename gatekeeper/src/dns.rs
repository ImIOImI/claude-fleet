//! DNS for Envoy's dynamic forward proxies, on loopback only. Each
//! (workspace, subject) listener has its own forward-proxy cache and its own
//! resolver address here, so an answer is filtered for exactly that listener:
//! never the gateway's own networks; a name with any public address gets only
//! those; local addresses only when that listener's grant (or one-off allow)
//! covers the address itself (DNS rebinding).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};

use hickory_proto::op::{Message, MessageType, ResponseCode};
use hickory_proto::rr::rdata::A;
use hickory_proto::rr::{RData, Record, RecordType};
use tokio::net::UdpSocket;
use tokio::task::JoinHandle;

use crate::classify::Category;
use crate::events::now_ms;
use crate::gate::Gate;
use crate::policy::effective;
use crate::resolver::Resolver;
use crate::state::{State, Subject};
use crate::xds::listener_name;

pub fn filter(gate: &Gate, ws: &str, subject: Subject, addrs: &[IpAddr]) -> Vec<IpAddr> {
    let (cat, usable) = effective(&gate.env(), addrs);
    match cat {
        Category::Internet => usable,
        Category::Local => {
            let now = now_ms();
            let c = gate.compiled();
            usable
                .into_iter()
                .filter(|a| c.address_grant(ws, subject, *a, now) || gate.once_covers(ws, subject, *a, now))
                .collect()
        }
    }
}

pub async fn answer(gate: &Gate, resolver: &Resolver, ws: &str, subject: Subject, query: &[u8]) -> Option<Vec<u8>> {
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
                for ip in filter(gate, ws, subject, &addrs) {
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

async fn serve(sock: UdpSocket, gate: Arc<Gate>, resolver: Arc<Resolver>, ws: String, subject: Subject) {
    let sock = Arc::new(sock);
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
        let (sock, gate, resolver, ws) = (sock.clone(), gate.clone(), resolver.clone(), ws.clone());
        tokio::spawn(async move {
            if let Some(r) = answer(&gate, &resolver, &ws, subject, &q).await {
                let _ = sock.send_to(&r, peer).await;
            }
        });
    }
}

/// One resolver address per listener: `base + n` on loopback, `n` never
/// reused within a process, so a removed listener's cache can't reach a
/// newer listener's resolver.
pub struct Pool {
    base: Ipv4Addr,
    port: u16,
    gate: Arc<Gate>,
    resolver: Arc<Resolver>,
    inner: Mutex<PoolInner>,
}

#[derive(Default)]
struct PoolInner {
    next: u32,
    slots: HashMap<String, (SocketAddr, JoinHandle<()>)>,
}

const MAX_SLOTS: u32 = 1 << 16;

impl Pool {
    pub fn new(base: SocketAddr, gate: Arc<Gate>, resolver: Arc<Resolver>) -> Result<Pool, String> {
        let IpAddr::V4(b) = base.ip() else { return Err("dns base must be IPv4".into()) };
        if !b.is_loopback() {
            return Err(format!("dns base {b} must be on loopback"));
        }
        if u32::from(b) & 0xff00_0000 != u32::from(b).wrapping_add(MAX_SLOTS) & 0xff00_0000 {
            return Err(format!("dns base {b} leaves no room for {MAX_SLOTS} listeners in 127/8"));
        }
        Ok(Pool { base: b, port: base.port(), gate, resolver, inner: Mutex::new(PoolInner::default()) })
    }

    /// Binds a resolver for every listener in `state` and closes the rest.
    /// Returns resolver addresses by listener name.
    pub fn sync(&self, state: &State) -> Result<HashMap<String, SocketAddr>, String> {
        let mut inner = self.inner.lock().unwrap();
        let mut want = HashMap::new();
        for w in &state.workspaces {
            for s in [Subject::Workspace, Subject::Containers] {
                if w.listener(s).is_some() {
                    want.insert(listener_name(&w.id, s), (w.id.clone(), s));
                }
            }
        }
        inner.slots.retain(|name, (_, task)| {
            let keep = want.contains_key(name);
            if !keep {
                task.abort();
            }
            keep
        });
        for (name, (ws, s)) in want {
            if inner.slots.contains_key(&name) {
                continue;
            }
            if inner.next >= MAX_SLOTS {
                return Err("out of dns resolver addresses; restart the gateway".into());
            }
            let addr = SocketAddr::from((Ipv4Addr::from(u32::from(self.base) + inner.next), self.port));
            inner.next += 1;
            let std = std::net::UdpSocket::bind(addr).map_err(|e| format!("dns {addr}: {e}"))?;
            std.set_nonblocking(true).map_err(|e| format!("dns {addr}: {e}"))?;
            let sock = UdpSocket::from_std(std).map_err(|e| format!("dns {addr}: {e}"))?;
            tracing::debug!("dns for {name} on {addr}");
            let task = tokio::spawn(serve(sock, self.gate.clone(), self.resolver.clone(), ws, s));
            inner.slots.insert(name, (addr, task));
        }
        Ok(inner.slots.iter().map(|(k, (a, _))| (k.clone(), *a)).collect())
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
                link: None,
                policy: Policy { allow, ..Policy::default() },
            }],
        });
        g
    }

    async fn ask(g: &Gate, r: &Resolver, name: &str, t: RecordType) -> Message {
        let mut m = Message::new();
        m.set_id(7).add_query(Query::query(Name::from_str(name).unwrap(), t));
        Message::from_vec(&answer(g, r, "w1", Subject::Containers, &m.to_vec().unwrap()).await.unwrap()).unwrap()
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

    #[tokio::test]
    async fn answers_are_per_listener() {
        let r = Resolver::fixed(parse_hosts("10.0.20.10 corp.test"));
        let g = gate(vec![AllowEntry {
            pattern: "10.0.20.10".into(),
            subject: Some(Subject::Containers),
            expires_at: None,
        }]);
        let mut m = Message::new();
        m.add_query(Query::query(Name::from_str("corp.test.").unwrap(), RecordType::A));
        let q = m.to_vec().unwrap();
        let got = |ws: &'static str, s| {
            let (g, r, q) = (&g, &r, &q);
            async move { ips(&Message::from_vec(&answer(g, r, ws, s, q).await.unwrap()).unwrap()) }
        };
        assert_eq!(got("w1", Subject::Containers).await, vec!["10.0.20.10"]);
        assert!(got("w1", Subject::Workspace).await.is_empty(), "grant is for containers only");
        assert!(got("w2", Subject::Containers).await.is_empty(), "another workspace");
    }

    #[tokio::test]
    async fn pool_binds_one_resolver_per_listener() {
        let g = gate(vec![]);
        let r = Arc::new(Resolver::fixed(parse_hosts("93.184.216.34 pub.test")));
        let port = std::net::UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let pool = Pool::new(SocketAddr::from(([127, 53, 0, 1], port)), g.clone(), r).unwrap();
        let mut st = g.compiled().state.clone();
        st.workspaces[0].listeners.containers = Some(ListenerAddr { address: "172.29.4.2".parse().unwrap() });
        let a = pool.sync(&st).unwrap();
        assert_eq!(a.len(), 2);
        let ws_addr = a["proxy_w1_workspace"];
        assert_ne!(ws_addr, a["proxy_w1_containers"]);
        assert_eq!(pool.sync(&st).unwrap()["proxy_w1_workspace"], ws_addr, "stable across syncs");

        let c = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut m = Message::new();
        m.set_id(9).add_query(Query::query(Name::from_str("pub.test.").unwrap(), RecordType::A));
        c.send_to(&m.to_vec().unwrap(), ws_addr).await.unwrap();
        let mut buf = [0u8; 512];
        let n = tokio::time::timeout(std::time::Duration::from_secs(2), c.recv(&mut buf)).await.unwrap().unwrap();
        assert_eq!(ips(&Message::from_vec(&buf[..n]).unwrap()), vec!["93.184.216.34"]);

        st.workspaces[0].listeners.containers = None;
        let b = pool.sync(&st).unwrap();
        assert_eq!(b.len(), 1);
        st.workspaces[0].listeners.containers = Some(ListenerAddr { address: "172.29.4.2".parse().unwrap() });
        let c2 = pool.sync(&st).unwrap();
        assert_ne!(c2["proxy_w1_containers"], a["proxy_w1_containers"], "addresses aren't reused");
    }
}
