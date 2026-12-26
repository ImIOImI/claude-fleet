//! Envoy bootstrap and the LDS/CDS/RDS files gatekeeper compiles from state.
//! Policy never reaches these files: ext_authz decides per request, so a
//! policy or grant change rewrites nothing. Listeners change only when
//! workspaces, ports or forwards do, or when a listener's `generation` is
//! bumped to drain the connections a revoked grant authorized.

use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::state::{parse_target, State, Subject, Workspace};

#[derive(Debug, Clone)]
pub struct Paths {
    pub xds_dir: PathBuf,
    pub tls_dir: PathBuf,
    pub authz: SocketAddr,
    pub admin: SocketAddr,
}

/// Envoy holds a request this long for ext_authz; asks give up first.
pub const AUTHZ_TIMEOUT: &str = "125s";

pub fn listener_name(ws: &str, s: Subject) -> String {
    format!("proxy_{ws}_{}", s.as_str())
}

fn route_name(ws: &str, s: Subject) -> String {
    format!("route_{ws}_{}", s.as_str())
}

fn sock(addr: &str, port: u16) -> Value {
    json!({ "socket_address": { "address": addr, "port_value": port } })
}

fn file_source(dir: &Path, file: &str) -> Value {
    json!({
        "resource_api_version": "V3",
        "path_config_source": {
            "path": dir.join(file).to_string_lossy(),
            "watched_directory": { "path": dir.to_string_lossy() }
        }
    })
}

fn dfp_name(ws: &str, s: Subject) -> String {
    format!("dfp_{ws}_{}", s.as_str())
}

/// One cache per listener, resolving through that listener's own filtering
/// resolver (`dns::Pool`), so no answer or grant crosses listeners. Shared
/// by the listener's DFP filter and cluster; Envoy requires them identical.
fn dns_cache(ws: &str, s: Subject, resolver: SocketAddr) -> Value {
    json!({
        "name": dfp_name(ws, s),
        "dns_lookup_family": "V4_ONLY",
        "dns_refresh_rate": "10s",
        "host_ttl": "60s",
        "max_hosts": MAX_HOSTS,
        "typed_dns_resolver_config": {
            "name": "envoy.network.dns_resolver.cares",
            "typed_config": {
                "@type": "type.googleapis.com/envoy.extensions.network.dns_resolver.cares.v3.CaresDnsResolverConfig",
                "resolvers": [sock(&resolver.ip().to_string(), resolver.port())],
                "dns_resolver_options": { "no_default_search_domain": true }
            }
        }
    })
}

pub fn bootstrap(p: &Paths) -> Value {
    json!({
        "node": { "id": "fleet-gateway", "cluster": "fleet-gateway" },
        "admin": { "address": sock(&p.admin.ip().to_string(), p.admin.port()) },
        "dynamic_resources": {
            "lds_config": file_source(&p.xds_dir, "lds.json"),
            "cds_config": file_source(&p.xds_dir, "cds.json")
        },
        "static_resources": {
            "clusters": [
                {
                    "name": "gatekeeper_authz",
                    "type": "STATIC",
                    "connect_timeout": "1s",
                    "typed_extension_protocol_options": {
                        "envoy.extensions.upstreams.http.v3.HttpProtocolOptions": {
                            "@type": "type.googleapis.com/envoy.extensions.upstreams.http.v3.HttpProtocolOptions",
                            "explicit_http_config": { "http2_protocol_options": {} }
                        }
                    },
                    "load_assignment": {
                        "cluster_name": "gatekeeper_authz",
                        "endpoints": [{ "lb_endpoints": [{ "endpoint": { "address": sock(&p.authz.ip().to_string(), p.authz.port()) } }] }]
                    }
                }
            ]
        }
    })
}

/// Distinct destinations one listener's cache holds; beyond it, new names fail
/// with 503 until entries idle out (`host_ttl`).
pub const MAX_HOSTS: u32 = 256;

fn dfp_cluster(ws: &str, s: Subject, resolver: SocketAddr) -> Value {
    json!({
        "@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
        "name": dfp_name(ws, s),
        "connect_timeout": "10s",
        "lb_policy": "CLUSTER_PROVIDED",
        "cluster_type": {
            "name": "envoy.clusters.dynamic_forward_proxy",
            "typed_config": {
                "@type": "type.googleapis.com/envoy.extensions.clusters.dynamic_forward_proxy.v3.ClusterConfig",
                "dns_cache_config": dns_cache(ws, s, resolver)
            }
        }
    })
}

fn proxy_listener(p: &Paths, w: &Workspace, s: Subject, addr: IpAddr, resolver: SocketAddr, generation: u64) -> Value {
    let name = listener_name(&w.id, s);
    json!({
        "@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
        "name": name,
        "address": sock(&addr.to_string(), w.proxy_port),
        "filter_chains": [{
            // Bumping generation makes Envoy drain this chain's connections.
            "metadata": { "filter_metadata": { "fleet": { "generation": generation } } },
            "filters": [{
                "name": "envoy.filters.network.http_connection_manager",
                "typed_config": {
                    "@type": "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
                    "stat_prefix": name,
                    "stream_idle_timeout": "3600s",
                    "upgrade_configs": [{ "upgrade_type": "CONNECT" }],
                    "rds": {
                        "route_config_name": route_name(&w.id, s),
                        "config_source": file_source(&p.xds_dir, &format!("{}.json", route_name(&w.id, s)))
                    },
                    "http_filters": [
                        {
                            "name": "envoy.filters.http.ext_authz",
                            "typed_config": {
                                "@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthz",
                                "transport_api_version": "V3",
                                "failure_mode_allow": false,
                                "clear_route_cache": true,
                                "grpc_service": { "envoy_grpc": { "cluster_name": "gatekeeper_authz" }, "timeout": AUTHZ_TIMEOUT }
                            }
                        },
                        {
                            "name": "envoy.filters.http.dynamic_forward_proxy",
                            "typed_config": {
                                "@type": "type.googleapis.com/envoy.extensions.filters.http.dynamic_forward_proxy.v3.FilterConfig",
                                "dns_cache_config": dns_cache(&w.id, s, resolver)
                            }
                        },
                        {
                            "name": "envoy.filters.http.router",
                            "typed_config": { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" }
                        }
                    ],
                    // gatekeeper reads these lines from Envoy's stdout.
                    "access_log": [{
                        "name": "envoy.access_loggers.stdout",
                        "typed_config": {
                            "@type": "type.googleapis.com/envoy.extensions.access_loggers.stream.v3.StdoutAccessLog",
                            "log_format": { "json_format": {
                                "sid": "%DYNAMIC_METADATA(envoy.filters.http.ext_authz:sid)%",
                                "up": "%BYTES_RECEIVED%",
                                "down": "%BYTES_SENT%",
                                "ms": "%DURATION%"
                            } }
                        }
                    }]
                }
            }]
        }]
    })
}

pub fn route_config(w: &Workspace, s: Subject) -> Value {
    // grpc_timeout_header_max 0: ext_authz sets grpc-timeout to a grant's
    // remaining lifetime and Envoy ends the stream (tunnel included) then.
    let route = |extra: Value| {
        let mut r = json!({ "cluster": dfp_name(&w.id, s), "timeout": "0s", "max_stream_duration": { "grpc_timeout_header_max": "0s" } });
        if let (Some(r), Some(e)) = (r.as_object_mut(), extra.as_object()) {
            r.extend(e.clone());
        }
        r
    };
    let mut vhosts = service_vhosts(w, s);
    vhosts.push(json!({
                "name": "egress",
                "domains": ["*"],
                "typed_per_filter_config": {
                    "envoy.filters.http.ext_authz": {
                        "@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthzPerRoute",
                        "check_settings": { "context_extensions": { "workspace": w.id, "subject": s.as_str() } }
                    }
                },
                "routes": [
                    {
                        "match": { "connect_matcher": {} },
                        "route": route(json!({ "upgrade_configs": [{ "upgrade_type": "CONNECT", "connect_config": {} }] }))
                    },
                    {
                        "match": { "prefix": "/" },
                        "route": route(json!({})),
                        "request_headers_to_remove": ["grpc-timeout"]
                    }
                ]
    }));
    json!({
        "resources": [{
            "@type": "type.googleapis.com/envoy.config.route.v3.RouteConfiguration",
            "name": route_name(&w.id, s),
            "virtual_hosts": vhosts
        }]
    })
}

/// `<name>:<port>` of the workspace's own launched containers, on the
/// workspace listener only: routed to the service's static cluster with no
/// ext_authz and no DNS. An exact domain beats the egress `*`, so a service
/// name wins over a granted external host of the same name.
fn service_vhosts(w: &Workspace, s: Subject) -> Vec<Value> {
    if s != Subject::Workspace {
        return Vec::new();
    }
    w.services
        .iter()
        .filter(|f| !f.names.is_empty())
        .map(|f| {
            let cluster = service_cluster(&w.id, f.port);
            let mut domains: Vec<String> = f.names.iter().map(|n| format!("{}:{}", n.to_ascii_lowercase(), f.port)).collect();
            if f.port == 80 {
                domains.extend(f.names.iter().map(|n| n.to_ascii_lowercase()));
            }
            json!({
                "name": cluster,
                "domains": domains,
                "typed_per_filter_config": {
                    "envoy.filters.http.ext_authz": {
                        "@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthzPerRoute",
                        "disabled": true
                    }
                },
                "routes": [
                    {
                        "match": { "connect_matcher": {} },
                        "route": { "cluster": cluster, "timeout": "0s", "upgrade_configs": [{ "upgrade_type": "CONNECT", "connect_config": {} }] }
                    },
                    { "match": { "prefix": "/" }, "route": { "cluster": cluster, "timeout": "0s" } }
                ]
            })
        })
        .collect()
}

fn cluster_name(target: &str) -> String {
    let safe: String =
        target.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' }).collect();
    format!("t_{safe}")
}

/// Stable per service, so a changed target is a cluster-only update.
fn service_cluster(ws: &str, port: u16) -> String {
    format!("svc_{ws}_{port}")
}

fn cluster(name: &str, target: &str) -> Value {
    let (host, port) = parse_target(target).expect("validated");
    let ty = if host.parse::<IpAddr>().is_ok() { "STATIC" } else { "STRICT_DNS" };
    json!({
        "@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
        "name": name,
        "type": ty,
        "dns_lookup_family": "V4_ONLY",
        "connect_timeout": "5s",
        "load_assignment": {
            "cluster_name": name,
            "endpoints": [{ "lb_endpoints": [{ "endpoint": { "address": sock(&host, port) } }] }]
        }
    })
}

fn tcp_proxy(stat: &str, cluster: &str) -> Value {
    json!({
        "name": "envoy.filters.network.tcp_proxy",
        "typed_config": {
            "@type": "type.googleapis.com/envoy.extensions.filters.network.tcp_proxy.v3.TcpProxy",
            "stat_prefix": stat,
            "cluster": cluster
        }
    })
}

fn forward_listener(w: &Workspace, kind: &str, port: u16, cluster: &str) -> Value {
    let name = format!("{kind}_{}_{port}", w.id);
    json!({
        "@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
        "name": name,
        "address": sock(&w.listeners.workspace.address.to_string(), port),
        "filter_chains": [{ "filters": [tcp_proxy(&name, cluster)] }]
    })
}

fn broker_listener(p: &Paths, state: &State, port: u16) -> Option<Value> {
    let tls = |f: &str| json!({ "filename": p.tls_dir.join(f).to_string_lossy() });
    let chains: Vec<Value> = state
        .workspaces
        .iter()
        .filter_map(|w| {
            let b = w.broker_sni.as_ref()?;
            Some(json!({
                "filter_chain_match": { "server_names": [format!("{}.broker.fleet", w.id.to_ascii_lowercase())] },
                "transport_socket": {
                    "name": "envoy.transport_sockets.tls",
                    "typed_config": {
                        "@type": "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext",
                        "require_client_certificate": true,
                        "common_tls_context": {
                            "tls_certificates": [{ "certificate_chain": tls("broker-server.pem"), "private_key": tls("broker-server-key.pem") }],
                            "validation_context": { "trusted_ca": tls("client-ca.pem") }
                        }
                    }
                },
                "filters": [tcp_proxy(&format!("broker_{}", w.id), &cluster_name(&b.target))]
            }))
        })
        .collect();
    if chains.is_empty() {
        return None;
    }
    Some(json!({
        "@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
        "name": "broker",
        "address": sock("0.0.0.0", port),
        "listener_filters": [{
            "name": "envoy.filters.listener.tls_inspector",
            "typed_config": { "@type": "type.googleapis.com/envoy.extensions.filters.listener.tls_inspector.v3.TlsInspector" }
        }],
        "filter_chains": chains
    }))
}

/// Every xDS file for `state`, by file name.
/// `resolvers`: each proxy listener's DNS address, by listener name; a
/// listener without one is left out.
pub fn render(
    p: &Paths,
    state: &State,
    generations: &HashMap<String, u64>,
    resolvers: &HashMap<String, SocketAddr>,
) -> BTreeMap<String, String> {
    let mut listeners = Vec::new();
    let mut clusters = BTreeMap::new();
    let mut files = BTreeMap::new();
    for w in &state.workspaces {
        for s in [Subject::Workspace, Subject::Containers] {
            let Some(addr) = w.listener(s) else { continue };
            let name = listener_name(&w.id, s);
            let Some(resolver) = resolvers.get(&name).copied() else {
                tracing::error!("{name}: no dns resolver; listener left out");
                continue;
            };
            let g = generations.get(&name).copied().unwrap_or(0);
            listeners.push(proxy_listener(p, w, s, addr, resolver, g));
            clusters.insert(dfp_name(&w.id, s), dfp_cluster(&w.id, s, resolver));
            files.insert(format!("{}.json", route_name(&w.id, s)), pretty(&route_config(w, s)));
        }
        for f in &w.app_endpoints {
            listeners.push(forward_listener(w, "app", f.port, &cluster_name(&f.target)));
            clusters.insert(cluster_name(&f.target), cluster(&cluster_name(&f.target), &f.target));
        }
        for f in &w.services {
            let name = service_cluster(&w.id, f.port);
            listeners.push(forward_listener(w, "svc", f.port, &name));
            clusters.insert(name.clone(), cluster(&name, &f.target));
        }
        if let (Some(b), Some(_)) = (&w.broker_sni, &state.broker) {
            clusters.insert(cluster_name(&b.target), cluster(&cluster_name(&b.target), &b.target));
        }
    }
    if let Some(l) = state.broker.as_ref().and_then(|b| broker_listener(p, state, b.port)) {
        listeners.push(l);
    }
    files.insert("cds.json".into(), pretty(&json!({ "resources": clusters.into_values().collect::<Vec<_>>() })));
    files.insert("lds.json".into(), pretty(&json!({ "resources": listeners })));
    files
}

pub fn pretty(v: &Value) -> String {
    let mut s = serde_json::to_string_pretty(v).expect("json");
    s.push('\n');
    s
}

pub fn write_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

/// Writes only files whose content changed. Route files go first and LDS
/// last, so a listener never references a route or cluster Envoy hasn't seen.
pub struct Writer {
    pub paths: Paths,
    written: HashMap<String, String>,
    pub generations: HashMap<String, u64>,
    pub resolvers: HashMap<String, SocketAddr>,
}

impl Writer {
    pub fn new(paths: Paths) -> Writer {
        Writer { paths, written: HashMap::new(), generations: HashMap::new(), resolvers: HashMap::new() }
    }

    pub fn bump(&mut self, ws: &str, s: Subject) {
        *self.generations.entry(listener_name(ws, s)).or_default() += 1;
    }

    /// Writes changed files. `retry_lds` rewrites lds.json even when unchanged:
    /// Envoy rejects a listener whose address isn't on the gateway yet and
    /// only retries it when the file is replaced.
    pub fn sync(&mut self, state: &State, retry_lds: bool) -> std::io::Result<usize> {
        std::fs::create_dir_all(&self.paths.xds_dir)?;
        let files = render(&self.paths, state, &self.generations, &self.resolvers);
        let mut names: Vec<&String> = files.keys().filter(|k| k.starts_with("route_")).collect();
        names.extend(files.keys().filter(|k| *k == "cds.json"));
        names.extend(files.keys().filter(|k| *k == "lds.json"));
        let mut n = 0;
        for name in names {
            let content = &files[name];
            if self.written.get(name) == Some(content) && !(retry_lds && name == "lds.json") {
                continue;
            }
            write_atomic(&self.paths.xds_dir.join(name), content)?;
            self.written.insert(name.clone(), content.clone());
            n += 1;
        }
        let stale: Vec<String> = self.written.keys().filter(|k| !files.contains_key(*k)).cloned().collect();
        for name in stale {
            let _ = std::fs::remove_file(self.paths.xds_dir.join(&name));
            self.written.remove(&name);
        }
        Ok(n)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::state::*;

    fn paths() -> Paths {
        Paths {
            xds_dir: "/var/lib/gatekeeper/xds".into(),
            tls_dir: "/etc/gatekeeper/tls".into(),
            authz: "127.0.0.1:9191".parse().unwrap(),
            admin: "127.0.0.1:9901".parse().unwrap(),
        }
    }

    fn resolvers() -> HashMap<String, SocketAddr> {
        ["proxy_01KWABC_workspace", "proxy_01KWABC_containers", "proxy_01KWDEF_workspace"]
            .iter()
            .enumerate()
            .map(|(i, n)| (n.to_string(), SocketAddr::from(([127, 53, 0, 1 + i as u8], 5353))))
            .collect()
    }

    #[test]
    fn each_listener_has_its_own_cache() {
        let files = render(&paths(), &sample(), &HashMap::new(), &resolvers());
        let cds: Value = serde_json::from_str(&files["cds.json"]).unwrap();
        let caches: Vec<(String, String)> = cds["resources"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| {
                let cache = &c["cluster_type"]["typed_config"]["dns_cache_config"];
                let r = &cache["typed_dns_resolver_config"]["typed_config"]["resolvers"][0]["socket_address"];
                Some((cache["name"].as_str()?.to_string(), r["address"].as_str()?.to_string()))
            })
            .collect();
        assert_eq!(
            caches,
            vec![
                ("dfp_01KWABC_containers".into(), "127.53.0.2".into()),
                ("dfp_01KWABC_workspace".into(), "127.53.0.1".into()),
                ("dfp_01KWDEF_workspace".into(), "127.53.0.3".into()),
            ]
        );
        let route: Value = serde_json::from_str(&files["route_01KWDEF_workspace.json"]).unwrap();
        assert_eq!(route["resources"][0]["virtual_hosts"][0]["routes"][0]["route"]["cluster"], "dfp_01KWDEF_workspace");
        // A listener with no resolver is left out rather than sharing one.
        let mut r = resolvers();
        r.remove("proxy_01KWDEF_workspace");
        let lds = &render(&paths(), &sample(), &HashMap::new(), &r)["lds.json"];
        assert!(!lds.contains("proxy_01KWDEF_workspace"));
    }

    pub fn sample() -> State {
        serde_json::from_value(json!({
            "revision": 42,
            "egress": { "denyCidrs": ["192.168.65.0/24"] },
            "workspaces": [{
                "id": "01KWABC",
                "listeners": { "workspace": { "address": "172.29.3.2" }, "containers": { "address": "172.29.4.2" } },
                "proxyPort": 3128,
                "appEndpoints": [{ "port": 7071, "target": "host.docker.internal:7071" }],
                "services": [{ "port": 3000, "target": "172.29.4.5:3000", "names": ["app", "proj-app-1"] }, { "port": 80, "target": "172.29.4.6:80", "names": ["web"] }],
                "brokerSni": { "target": "172.29.3.3:7070" },
                "policy": {
                    "workspace": { "internet": "allow", "local": "deny" },
                    "containers": { "internet": "ask", "local": "deny" },
                    "allow": [{ "pattern": "pypi.org:443", "subject": "containers", "expiresAt": 4102444800000u64 }]
                }
            }, {
                "id": "01KWDEF",
                "listeners": { "workspace": { "address": "172.29.5.2" } },
                "proxyPort": 3128
            }],
            "broker": { "port": 7073 }
        }))
        .unwrap()
    }

    fn golden(name: &str, actual: &str) {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata/golden").join(name);
        if std::env::var_os("UPDATE_GOLDEN").is_some() {
            std::fs::write(&path, actual).unwrap();
        }
        let want =
            std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("missing {path:?}; run with UPDATE_GOLDEN=1"));
        assert_eq!(actual, want, "{name} differs from golden; UPDATE_GOLDEN=1 to accept");
    }

    #[test]
    fn golden_files() {
        let s = sample();
        s.validate().unwrap();
        golden("bootstrap.json", &pretty(&bootstrap(&paths())));
        let files = render(&paths(), &s, &HashMap::new(), &resolvers());
        assert_eq!(
            files.keys().cloned().collect::<Vec<_>>(),
            vec![
                "cds.json",
                "lds.json",
                "route_01KWABC_containers.json",
                "route_01KWABC_workspace.json",
                "route_01KWDEF_workspace.json"
            ]
        );
        for (k, v) in &files {
            golden(k, v);
        }
    }

    #[test]
    fn service_names_route_on_the_workspace_listener_only() {
        let s = sample();
        let ws: Value =
            serde_json::from_str(&render(&paths(), &s, &HashMap::new(), &resolvers())["route_01KWABC_workspace.json"])
                .unwrap();
        let vh = ws["resources"][0]["virtual_hosts"].as_array().unwrap();
        assert_eq!(vh[0]["domains"], json!(["app:3000", "proj-app-1:3000"]));
        assert_eq!(vh[0]["routes"][0]["route"]["cluster"], "svc_01KWABC_3000");
        assert_eq!(vh[1]["domains"], json!(["web:80", "web"]), "port 80: Host may omit the port");
        assert_eq!(vh.last().unwrap()["domains"], json!(["*"]));
        let ct: Value =
            serde_json::from_str(&render(&paths(), &s, &HashMap::new(), &resolvers())["route_01KWABC_containers.json"])
                .unwrap();
        assert_eq!(
            ct["resources"][0]["virtual_hosts"].as_array().unwrap().len(),
            1,
            "containers get no service routes"
        );
    }

    #[test]
    fn service_changes_touch_no_listener() {
        let a = sample();
        let mut b = sample();
        b.workspaces[0].services[0].names = vec!["api".into()];
        b.workspaces[0].services[0].target = "172.29.4.9:3000".into();
        let (fa, fb) =
            (render(&paths(), &a, &HashMap::new(), &resolvers()), render(&paths(), &b, &HashMap::new(), &resolvers()));
        assert_eq!(fa["lds.json"], fb["lds.json"]);
        assert_ne!(fa["cds.json"], fb["cds.json"]);
        assert_ne!(fa["route_01KWABC_workspace.json"], fb["route_01KWABC_workspace.json"]);
        assert_eq!(fa["route_01KWABC_containers.json"], fb["route_01KWABC_containers.json"]);
    }

    #[test]
    fn policy_changes_touch_no_files() {
        let a = sample();
        let mut b = sample();
        b.revision = 43;
        b.workspaces[0].policy.containers.internet = Mode::Deny;
        b.workspaces[0].policy.allow.clear();
        assert_eq!(
            render(&paths(), &a, &HashMap::new(), &resolvers()),
            render(&paths(), &b, &HashMap::new(), &resolvers())
        );
    }

    #[test]
    fn generation_changes_only_that_listener() {
        let s = sample();
        let g0 = HashMap::new();
        let g1 = HashMap::from([(listener_name("01KWABC", Subject::Containers), 1)]);
        let l0: Value = serde_json::from_str(&render(&paths(), &s, &g0, &resolvers())["lds.json"]).unwrap();
        let l1: Value = serde_json::from_str(&render(&paths(), &s, &g1, &resolvers())["lds.json"]).unwrap();
        let changed: Vec<&str> = l0["resources"]
            .as_array()
            .unwrap()
            .iter()
            .zip(l1["resources"].as_array().unwrap())
            .filter(|(a, b)| a != b)
            .map(|(a, _)| a["name"].as_str().unwrap())
            .collect();
        assert_eq!(changed, vec!["proxy_01KWABC_containers"]);
    }

    #[test]
    fn writer_is_atomic_and_incremental() {
        let dir = tempfile::tempdir().unwrap();
        let mut p = paths();
        p.xds_dir = dir.path().join("xds");
        let mut w = Writer::new(p.clone());
        w.resolvers = resolvers();
        let s = sample();
        assert_eq!(w.sync(&s, false).unwrap(), 5);
        assert_eq!(w.sync(&s, false).unwrap(), 0, "unchanged state writes nothing");
        assert_eq!(w.sync(&s, true).unwrap(), 1, "retry rewrites lds.json");
        w.bump("01KWABC", Subject::Workspace);
        assert_eq!(w.sync(&s, false).unwrap(), 1, "only lds.json");
        let mut s2 = s.clone();
        s2.workspaces.pop();
        w.sync(&s2, false).unwrap();
        assert!(!p.xds_dir.join("route_01KWDEF_workspace.json").exists());
        let leftovers: Vec<_> = std::fs::read_dir(&p.xds_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().is_some_and(|x| x == "tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }
}
