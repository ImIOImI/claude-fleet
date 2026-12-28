//! Envoy ext_authz v3 (gRPC). The workspace and subject come from the
//! `context_extensions` each listener's route config sets
//! (`xds::route_config`), cross-checked against the listener address the
//! connection arrived on.

use std::collections::BTreeMap;
use std::net::IpAddr;
use std::sync::Arc;

use tonic::{Request, Response, Status};

use crate::events::Decision;
use crate::gate::{destination, Gate, Outcome};
use crate::resolver::Resolver;
use crate::state::{Subject, TlsMode};

pub mod pb {
    pub mod envoy {
        pub mod config {
            pub mod core {
                pub mod v3 {
                    tonic::include_proto!("envoy.config.core.v3");
                }
            }
        }
        pub mod r#type {
            pub mod v3 {
                tonic::include_proto!("envoy.r#type.v3");
            }
        }
        pub mod service {
            pub mod auth {
                pub mod v3 {
                    tonic::include_proto!("envoy.service.auth.v3");
                }
            }
        }
    }
    pub mod google {
        pub mod rpc {
            tonic::include_proto!("google.rpc");
        }
    }
}

use pb::envoy::config::core::v3 as core;
use pb::envoy::service::auth::v3::{
    authorization_server::{Authorization, AuthorizationServer},
    check_response::HttpResponse,
    CheckRequest, CheckResponse, DeniedHttpResponse, OkHttpResponse,
};

const PERMISSION_DENIED: i32 = 7;

pub struct Authz {
    pub gate: Arc<Gate>,
    pub resolver: Arc<Resolver>,
}

pub fn server(a: Authz) -> AuthorizationServer<Authz> {
    AuthorizationServer::new(a)
}

/// `host[:port]` from the request authority; the scheme supplies a default port.
pub fn split_authority(authority: &str, default_port: u16) -> Option<(String, u16)> {
    let a = authority.trim();
    if let Some(rest) = a.strip_prefix('[') {
        let (h, after) = rest.split_once(']')?;
        let port = match after.strip_prefix(':') {
            Some(p) => p.parse().ok()?,
            None if after.is_empty() => default_port,
            None => return None,
        };
        return Some((h.to_string(), port));
    }
    match a.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => Some((h.to_string(), p.parse().ok()?)),
        Some(_) => None,
        None => Some((a.to_string(), default_port)),
    }
    .filter(|(h, p)| !h.is_empty() && *p != 0)
}

/// grpc-timeout allows at most 8 digits.
pub fn grpc_timeout(ms: u64) -> String {
    let ms = ms.max(1);
    if ms <= 99_999_999 {
        format!("{ms}m")
    } else {
        format!("{}S", (ms / 1000).min(99_999_999))
    }
}

fn deny(msg: String) -> CheckResponse {
    CheckResponse {
        status: Some(pb::google::rpc::Status { code: PERMISSION_DENIED, message: msg.clone(), details: vec![] }),
        http_response: Some(HttpResponse::DeniedResponse(DeniedHttpResponse {
            status: Some(pb::envoy::r#type::v3::HttpStatus {
                code: pb::envoy::r#type::v3::StatusCode::Forbidden as i32,
            }),
            headers: vec![core::HeaderValueOption {
                header: Some(core::HeaderValue {
                    key: "content-type".into(),
                    value: "text/plain; charset=utf-8".into(),
                    raw_value: vec![],
                }),
                append: None,
            }],
            body: format!("{msg}\n"),
        })),
        dynamic_metadata: None,
    }
}

fn header(key: &str, value: String) -> core::HeaderValueOption {
    core::HeaderValueOption {
        header: Some(core::HeaderValue { key: key.into(), value, raw_value: vec![] }),
        append: Some(false),
    }
}

/// Request headers only gatekeeper sets; `xds::header_guard` strips them from clients.
pub const TLS_CHECK: &str = "x-fleet-tls-check";
pub const DEST_HOST: &str = "x-fleet-host";
pub const DEST_PORT: &str = "x-fleet-port";
pub const PEER: &str = "x-fleet-peer";

fn allow(sid: String, expires_at: Option<u64>, now: u64, extra: Vec<core::HeaderValueOption>) -> CheckResponse {
    let mut headers: Vec<core::HeaderValueOption> =
        expires_at.map(|t| header("grpc-timeout", grpc_timeout(t.saturating_sub(now)))).into_iter().collect();
    headers.extend(extra);
    let mut fields = BTreeMap::new();
    fields.insert("sid".to_string(), prost_types::Value { kind: Some(prost_types::value::Kind::StringValue(sid)) });
    CheckResponse {
        status: Some(pb::google::rpc::Status { code: 0, message: String::new(), details: vec![] }),
        http_response: Some(HttpResponse::OkResponse(OkHttpResponse { headers, headers_to_remove: vec![PEER.into()] })),
        dynamic_metadata: Some(prost_types::Struct { fields }),
    }
}

fn arrived_on(req: &CheckRequest) -> Option<IpAddr> {
    let a = req.attributes.as_ref()?.destination.as_ref()?.address.as_ref()?;
    match a.address.as_ref()? {
        core::address::Address::SocketAddress(s) => s.address.parse().ok(),
    }
}

impl Authz {
    pub async fn decide(&self, req: &CheckRequest) -> CheckResponse {
        let Some(attrs) = req.attributes.as_ref() else { return deny("claude-fleet: malformed request".into()) };
        let ext = &attrs.context_extensions;
        let (Some(ws), Some(subject)) = (ext.get("workspace"), ext.get("subject").and_then(|s| Subject::parse(s)))
        else {
            return deny("claude-fleet: unknown listener".into());
        };
        let Some(http) = attrs.request.as_ref().and_then(|r| r.http.as_ref()) else {
            return deny("claude-fleet: malformed request".into());
        };
        let c = self.gate.compiled();
        let Some(w) = c.state.workspace(ws) else { return deny("claude-fleet: unknown workspace".into()) };
        let via_link = ext.get("via").is_some_and(|v| v == "link");
        if via_link || (subject == Subject::Workspace && w.link.is_some()) {
            // The link listener's RBAC pinned the SAN; this pins it to the workspace.
            let ok = via_link
                && subject == Subject::Workspace
                && w.link.as_ref().is_some_and(|l| http.headers.get(PEER) == Some(&l.san));
            if !ok {
                return deny("claude-fleet: link identity mismatch".into());
            }
        } else {
            let expected = w.listener(subject);
            if let Some(got) = arrived_on(req) {
                if Some(crate::classify::normalize(got)) != expected.map(crate::classify::normalize) {
                    return deny("claude-fleet: unknown listener".into());
                }
            }
        }
        let connect = http.method.eq_ignore_ascii_case("CONNECT");
        let default_port = if connect {
            0
        } else if http.scheme.eq_ignore_ascii_case("https") {
            443
        } else {
            80
        };
        let Some((host, port)) = split_authority(&http.host, default_port) else {
            return deny(format!("claude-fleet: bad destination {:?}", http.host));
        };
        let dest = destination(&host, port);
        // Launched containers reach each other on back-<id>, never via the proxy.
        let h = crate::pattern::normalize_host(&host);
        if subject == Subject::Containers
            && w.services.iter().any(|f| f.names.iter().any(|n| n.eq_ignore_ascii_case(&h)))
        {
            return deny(format!("claude-fleet: {dest} isn't allowed for this workspace"));
        }
        let (addrs, _) = self.resolver.lookup(&host).await;
        let Ok(addrs) = addrs else { return deny(format!("claude-fleet: {host} didn't resolve")) };
        let require = w.policy.categories(subject).tls == TlsMode::Require;
        let exempt = require && c.tls_exempt(&self.gate.env(), ws, subject, &host, port, &addrs);
        if require && !exempt && !connect {
            self.gate.reasoned_decision(ws, subject, &dest, Decision::Deny, "require-tls");
            let who = match subject {
                Subject::Workspace => "this workspace requires",
                Subject::Containers => "containers launched by this workspace require",
            };
            return deny(format!("claude-fleet: {who} TLS; use https:// for {h}"));
        }
        match self.gate.check(ws, subject, &host, port, &addrs).await {
            Outcome::Allow { sid, expires_at } => {
                let mut extra = Vec::new();
                if exempt {
                    self.gate.reasoned_decision(ws, subject, &dest, Decision::Allow, "tls-exempt");
                } else if require {
                    // Re-routes the tunnel through tls_<id>_<subject> (tls_inspector).
                    extra.push(header(TLS_CHECK, "1".into()));
                    extra.push(header(DEST_HOST, h.clone()));
                    extra.push(header(DEST_PORT, port.to_string()));
                }
                allow(sid, expires_at, crate::events::now_ms(), extra)
            }
            Outcome::NotAllowed => deny(format!("claude-fleet: {dest} isn't allowed for this workspace")),
            Outcome::UserDenied => deny(format!("claude-fleet: you denied access to {dest}")),
            Outcome::Timeout => {
                deny(format!("claude-fleet: no answer for {dest}; ask again or use request_network_access"))
            }
        }
    }
}

#[tonic::async_trait]
impl Authorization for Authz {
    async fn check(&self, request: Request<CheckRequest>) -> Result<Response<CheckResponse>, Status> {
        Ok(Response::new(self.decide(request.get_ref()).await))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gate::Timing;
    use crate::policy::NetEnv;
    use crate::resolver::parse_hosts;
    use pb::envoy::service::auth::v3::{attribute_context, AttributeContext};
    use std::collections::HashMap;

    #[test]
    fn authority() {
        assert_eq!(split_authority("example.com:443", 0), Some(("example.com".into(), 443)));
        assert_eq!(split_authority("example.com", 80), Some(("example.com".into(), 80)));
        assert_eq!(split_authority("example.com", 0), None, "CONNECT needs a port");
        assert_eq!(split_authority("[::1]:8080", 0), Some(("::1".into(), 8080)));
        assert_eq!(split_authority("[::1]", 80), Some(("::1".into(), 80)));
        assert_eq!(split_authority("::1", 80), None);
        assert_eq!(split_authority("x:abc", 80), None);
        assert_eq!(split_authority(":443", 80), None);
    }

    #[test]
    fn timeouts() {
        assert_eq!(grpc_timeout(0), "1m");
        assert_eq!(grpc_timeout(1500), "1500m");
        assert_eq!(grpc_timeout(99_999_999), "99999999m");
        assert_eq!(grpc_timeout(100_000_000), "100000S");
    }

    fn req(ws: &str, subject: &str, dest_ip: &str, method: &str, host: &str) -> CheckRequest {
        CheckRequest {
            attributes: Some(AttributeContext {
                source: None,
                destination: Some(attribute_context::Peer {
                    address: Some(core::Address {
                        address: Some(core::address::Address::SocketAddress(core::SocketAddress {
                            protocol: 0,
                            address: dest_ip.into(),
                            port_specifier: Some(core::socket_address::PortSpecifier::PortValue(3128)),
                        })),
                    }),
                    service: String::new(),
                    labels: HashMap::new(),
                    principal: String::new(),
                    certificate: String::new(),
                }),
                request: Some(attribute_context::Request {
                    http: Some(attribute_context::HttpRequest {
                        method: method.into(),
                        host: host.into(),
                        scheme: "http".into(),
                        ..Default::default()
                    }),
                }),
                context_extensions: HashMap::from([
                    ("workspace".into(), ws.into()),
                    ("subject".into(), subject.into()),
                ]),
                metadata_context: None,
                route_metadata_context: None,
            }),
        }
    }

    fn with(mut r: CheckRequest, ext: &[(&str, &str)], headers: &[(&str, &str)]) -> CheckRequest {
        let a = r.attributes.as_mut().unwrap();
        for (k, v) in ext {
            a.context_extensions.insert(k.to_string(), v.to_string());
        }
        let http = a.request.as_mut().unwrap().http.as_mut().unwrap();
        for (k, v) in headers {
            http.headers.insert(k.to_string(), v.to_string());
        }
        r
    }

    fn ok_headers(r: &CheckResponse) -> Vec<(String, String)> {
        match r.http_response.as_ref() {
            Some(HttpResponse::OkResponse(ok)) => {
                ok.headers.iter().filter_map(|h| h.header.as_ref().map(|h| (h.key.clone(), h.value.clone()))).collect()
            }
            _ => panic!("not allowed: {:?}", body(r)),
        }
    }

    #[tokio::test]
    async fn link_identity_and_require_tls() {
        let gate = Gate::new(Timing::default());
        gate.set_env(NetEnv::default());
        // 01KWLNK: linked, workspace subject on require with one exemption.
        gate.apply(crate::xds::tests::sample());
        let resolver = Arc::new(Resolver::fixed(parse_hosts(
            "93.184.216.34 example.com
10.0.20.10 ollama",
        )));
        let a = Authz { gate: gate.clone(), resolver };
        let mut ev = gate.subscribe();
        let link = [("via", "link")];
        let peer = [(PEER, "spiffe://fleet/ws/01kwlnk")];
        let r = |m: &str, h: &str| req("01KWLNK", "workspace", "0.0.0.0", m, h);

        // Identity: the peer header must name this workspace, and only via the link.
        let d = a.decide(&with(r("CONNECT", "example.com:443"), &link, &[(PEER, "spiffe://fleet/ws/01kwabc")])).await;
        assert_eq!(body(&d).unwrap(), "claude-fleet: link identity mismatch\n");
        let d = a.decide(&with(r("CONNECT", "example.com:443"), &link, &[])).await;
        assert_eq!(body(&d).unwrap(), "claude-fleet: link identity mismatch\n", "no peer header");
        let d = a.decide(&with(r("CONNECT", "example.com:443"), &[], &peer)).await;
        assert_eq!(body(&d).unwrap(), "claude-fleet: link identity mismatch\n", "not via the link");
        let d = a.decide(&with(req("01KWABC", "workspace", "172.29.3.2", "GET", "example.com"), &link, &peer)).await;
        assert_eq!(body(&d).unwrap(), "claude-fleet: link identity mismatch\n", "an unlinked workspace");

        // Require TLS: plain refused, a tunnel marked for the check, an exemption passes plain.
        let d = a.decide(&with(r("GET", "example.com"), &link, &peer)).await;
        assert_eq!(body(&d).unwrap(), "claude-fleet: this workspace requires TLS; use https:// for example.com\n");
        let d = a.decide(&with(r("CONNECT", "Example.com:443"), &link, &peer)).await;
        let h = ok_headers(&d);
        assert!(h.contains(&(TLS_CHECK.into(), "1".into())));
        assert!(h.contains(&(DEST_HOST.into(), "example.com".into())));
        assert!(h.contains(&(DEST_PORT.into(), "443".into())));
        let Some(HttpResponse::OkResponse(ok)) = &d.http_response else { panic!() };
        assert_eq!(ok.headers_to_remove, vec![PEER.to_string()]);

        // 10.0.20.10:11434 is exempt but local, so policy (local: deny) still refuses it.
        let d = a.decide(&with(r("GET", "ollama:11434"), &link, &peer)).await;
        assert_eq!(body(&d).unwrap(), "claude-fleet: ollama:11434 isn't allowed for this workspace\n");

        let mut reasons = Vec::new();
        while let Ok(e) = ev.try_recv() {
            let v = serde_json::to_value(e).unwrap();
            if let Some(r) = v["reason"].as_str() {
                reasons.push((r.to_string(), v["decision"].as_str().unwrap().to_string()));
            }
        }
        assert_eq!(reasons, vec![("require-tls".to_string(), "deny".to_string())]);
        drop(ev);

        // Allow-plain on the containers subject of the same workspace: no check header.
        let d = a.decide(&req("01KWLNK", "containers", "172.29.7.2", "CONNECT", "example.com:443")).await;
        assert!(body(&d).unwrap().starts_with("claude-fleet: no answer"), "containers: internet ask");
    }

    #[tokio::test]
    async fn exempt_destinations_pass_plain() {
        let gate = Gate::new(Timing::default());
        gate.set_env(NetEnv::default());
        let mut s = crate::xds::tests::sample();
        let w = &mut s.workspaces[0];
        w.policy.workspace.tls = TlsMode::Require;
        w.policy.workspace.tls_exempt = vec!["*.example.com:80".into()];
        gate.apply(s);
        let resolver = Arc::new(Resolver::fixed(parse_hosts("93.184.216.34 a.example.com b.example.org")));
        let a = Authz { gate: gate.clone(), resolver };
        let mut ev = gate.subscribe();
        let d = a.decide(&req("01KWABC", "workspace", "172.29.3.2", "GET", "a.example.com")).await;
        assert!(ok_headers(&d).is_empty(), "exempt: no tls check");
        let e = std::iter::from_fn(|| ev.try_recv().ok())
            .map(|e| serde_json::to_value(e).unwrap())
            .find(|e| e["reason"].is_string())
            .unwrap();
        assert_eq!((e["reason"].as_str(), e["decision"].as_str()), (Some("tls-exempt"), Some("allow")));
        let d = a.decide(&req("01KWABC", "workspace", "172.29.3.2", "GET", "b.example.org")).await;
        assert!(body(&d).unwrap().contains("requires TLS"));
        let d = a.decide(&req("01KWABC", "workspace", "172.29.3.2", "CONNECT", "a.example.com:80")).await;
        assert!(!ok_headers(&d).iter().any(|(k, _)| k == TLS_CHECK), "an exempt tunnel isn't inspected");
    }

    fn body(r: &CheckResponse) -> Option<String> {
        match r.http_response.as_ref()? {
            HttpResponse::DeniedResponse(d) => Some(d.body.clone()),
            _ => None,
        }
    }

    #[tokio::test]
    async fn end_to_end_decisions() {
        let gate = Gate::new(Timing::default());
        gate.set_env(NetEnv::default());
        gate.apply(crate::xds::tests::sample());
        let resolver = Arc::new(Resolver::fixed(parse_hosts("93.184.216.34 pypi.org example.com\n10.1.1.1 corp.test")));
        let a = Authz { gate: gate.clone(), resolver };

        let r = a.decide(&req("01KWABC", "workspace", "172.29.3.2", "CONNECT", "example.com:443")).await;
        assert_eq!(r.status.as_ref().unwrap().code, 0);
        assert!(matches!(&r.dynamic_metadata, Some(s) if s.fields.contains_key("sid")));

        let r = a.decide(&req("01KWABC", "containers", "172.29.4.2", "CONNECT", "pypi.org:443")).await;
        assert_eq!(r.status.as_ref().unwrap().code, 0, "grant");
        let Some(HttpResponse::OkResponse(ok)) = &r.http_response else { panic!() };
        assert_eq!(ok.headers[0].header.as_ref().unwrap().key, "grpc-timeout");

        let r = a.decide(&req("01KWABC", "workspace", "172.29.3.2", "GET", "corp.test")).await;
        assert_eq!(body(&r).unwrap(), "claude-fleet: corp.test:80 isn't allowed for this workspace\n");

        let r = a.decide(&req("01KWABC", "workspace", "172.29.4.2", "CONNECT", "example.com:443")).await;
        assert_eq!(body(&r).unwrap(), "claude-fleet: unknown listener\n", "subject spoofed via the wrong listener");

        let r = a.decide(&req("01KWDEF", "containers", "172.29.5.2", "CONNECT", "example.com:443")).await;
        assert_eq!(body(&r).unwrap(), "claude-fleet: unknown listener\n", "no containers listener");

        let r = a.decide(&req("01KWABC", "containers", "172.29.4.2", "CONNECT", "example.com:443")).await;
        assert!(body(&r).unwrap().starts_with("claude-fleet: no answer for example.com:443"), "ask with no app");

        let r = a.decide(&req("01KWABC", "containers", "172.29.4.2", "GET", "App:3000")).await;
        assert_eq!(
            body(&r).unwrap(),
            "claude-fleet: app:3000 isn't allowed for this workspace\n",
            "service name from containers"
        );

        let r = a.decide(&req("01KWABC", "workspace", "172.29.3.2", "CONNECT", "nowhere.test:443")).await;
        assert_eq!(body(&r).unwrap(), "claude-fleet: nowhere.test didn't resolve\n");
    }
}
