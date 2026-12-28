//! `/v1/events` records (CONTRACT.md).

use std::net::IpAddr;

use serde::Serialize;

use crate::classify::Category;
use crate::state::Subject;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Event {
    #[serde(rename_all = "camelCase")]
    Ask {
        ask_id: String,
        workspace_id: String,
        subject: Subject,
        destination: String,
        addresses: Vec<IpAddr>,
        category: Category,
        at: u64,
    },
    #[serde(rename_all = "camelCase")]
    Decision {
        #[serde(skip_serializing_if = "Option::is_none")]
        ask_id: Option<String>,
        workspace_id: String,
        subject: Subject,
        destination: String,
        decision: Decision,
        source: &'static str,
        /// `require-tls` or `tls-exempt` (v2).
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'static str>,
        at: u64,
    },
    #[serde(rename_all = "camelCase")]
    Connection {
        workspace_id: String,
        subject: Subject,
        destination: String,
        bytes_up: u64,
        bytes_down: u64,
        duration_ms: u64,
        at: u64,
    },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Allow,
    Deny,
    Timeout,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
