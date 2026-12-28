//! Desired state, as `PUT /v1/state` sends it (CONTRACT.md).

use std::collections::HashSet;
use std::net::IpAddr;

use serde::{Deserialize, Serialize};

use crate::pattern::Pattern;

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub revision: u64,
    #[serde(default)]
    pub egress: Egress,
    #[serde(default)]
    pub workspaces: Vec<Workspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broker: Option<Broker>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Egress {
    #[serde(default)]
    pub deny_cidrs: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub listeners: Listeners,
    pub proxy_port: u16,
    #[serde(default)]
    pub app_endpoints: Vec<Forward>,
    #[serde(default)]
    pub services: Vec<Forward>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broker_sni: Option<BrokerSni>,
    #[serde(default)]
    pub policy: Policy,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Listeners {
    pub workspace: ListenerAddr,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub containers: Option<ListenerAddr>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ListenerAddr {
    pub address: IpAddr,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Forward {
    pub port: u16,
    pub target: String,
    /// Services only: single-label names the gateway is aliased under on
    /// `ws-<id>`; proxy requests for `<name>:<port>` route to `target`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub names: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct BrokerSni {
    pub target: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Broker {
    pub port: u16,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Subject {
    Workspace,
    Containers,
}

impl Subject {
    pub fn as_str(self) -> &'static str {
        match self {
            Subject::Workspace => "workspace",
            Subject::Containers => "containers",
        }
    }

    pub fn parse(s: &str) -> Option<Subject> {
        match s {
            "workspace" => Some(Subject::Workspace),
            "containers" => Some(Subject::Containers),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Allow,
    Ask,
    Deny,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
pub struct Categories {
    pub internet: Mode,
    pub local: Mode,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Policy {
    #[serde(default = "Policy::workspace_default")]
    pub workspace: Categories,
    #[serde(default = "Policy::containers_default")]
    pub containers: Categories,
    #[serde(default)]
    pub allow: Vec<AllowEntry>,
}

impl Default for Policy {
    fn default() -> Self {
        Policy { workspace: Policy::workspace_default(), containers: Policy::containers_default(), allow: Vec::new() }
    }
}

impl Policy {
    // D251 defaults.
    fn workspace_default() -> Categories {
        Categories { internet: Mode::Allow, local: Mode::Deny }
    }
    fn containers_default() -> Categories {
        Categories { internet: Mode::Ask, local: Mode::Deny }
    }

    pub fn categories(&self, s: Subject) -> Categories {
        match s {
            Subject::Workspace => self.workspace,
            Subject::Containers => self.containers,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AllowEntry {
    pub pattern: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<Subject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

impl State {
    /// Rejects what would otherwise produce an Envoy config it can't load.
    pub fn validate(&self) -> Result<(), String> {
        let mut ids = HashSet::new();
        let mut binds = HashSet::new();
        let mut addrs = HashSet::new();
        for c in &self.egress.deny_cidrs {
            c.parse::<ipnet::IpNet>().map_err(|_| format!("bad denyCidr {c:?}"))?;
        }
        for w in &self.workspaces {
            if w.id.is_empty() || !w.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                return Err(format!("bad workspace id {:?}", w.id));
            }
            if !ids.insert(w.id.clone()) {
                return Err(format!("duplicate workspace {}", w.id));
            }
            if w.proxy_port == 0 {
                return Err(format!("{}: proxyPort 0", w.id));
            }
            let mut listener_addrs = vec![w.listeners.workspace.address];
            if let Some(c) = &w.listeners.containers {
                listener_addrs.push(c.address);
            }
            for a in &listener_addrs {
                if !addrs.insert(*a) {
                    return Err(format!("{}: listener address {a} used twice", w.id));
                }
                if !binds.insert((*a, w.proxy_port)) {
                    return Err(format!("{}: {a}:{} used twice", w.id, w.proxy_port));
                }
            }
            for f in w.app_endpoints.iter().chain(&w.services) {
                if f.port == 0 {
                    return Err(format!("{}: forward port 0", w.id));
                }
                parse_target(&f.target).ok_or_else(|| format!("{}: bad target {:?}", w.id, f.target))?;
                if !binds.insert((w.listeners.workspace.address, f.port)) {
                    return Err(format!("{}: port {} used twice", w.id, f.port));
                }
            }
            for f in &w.app_endpoints {
                if !f.names.is_empty() {
                    return Err(format!("{}: appEndpoints take no names", w.id));
                }
            }
            let mut names = HashSet::new();
            for f in &w.services {
                for n in &f.names {
                    let ok = !n.is_empty()
                        && n.len() <= 63
                        && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
                    if !ok {
                        return Err(format!("{}: bad service name {n:?} (single label, no dots)", w.id));
                    }
                    if !names.insert((n.to_ascii_lowercase(), f.port)) {
                        return Err(format!("{}: service name {n}:{} used twice", w.id, f.port));
                    }
                }
            }
            if let Some(b) = &w.broker_sni {
                parse_target(&b.target).ok_or_else(|| format!("{}: bad brokerSni target", w.id))?;
            }
            for e in &w.policy.allow {
                Pattern::parse(&e.pattern).map_err(|err| format!("{}: {err}", w.id))?;
            }
            for m in [w.policy.workspace.local, w.policy.containers.local] {
                if m == Mode::Allow {
                    return Err(format!("{}: local can only be ask or deny", w.id));
                }
            }
        }
        Ok(())
    }

    pub fn workspace(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.iter().find(|w| w.id == id)
    }
}

impl Workspace {
    pub fn listener(&self, s: Subject) -> Option<IpAddr> {
        match s {
            Subject::Workspace => Some(self.listeners.workspace.address),
            Subject::Containers => self.listeners.containers.as_ref().map(|c| c.address),
        }
    }
}

/// `host:port` with a non-empty host and a non-zero port.
pub fn parse_target(t: &str) -> Option<(String, u16)> {
    let (h, p) = t.rsplit_once(':')?;
    let h = h.trim_start_matches('[').trim_end_matches(']');
    let p: u16 = p.parse().ok()?;
    if h.is_empty() || p == 0 {
        return None;
    }
    Some((h.to_string(), p))
}
