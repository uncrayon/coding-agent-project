//! M5 desktop shapes (docs/M5-PLAN.md §1.5, §1.6): what the shell shares with its setup page
//! and what it reads from the node's STATUS lines. The shell parses them with serde.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{HarnessInfo, NodeId, ProviderId};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SidecarName {
    Workerd,
    Node,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LinkState {
    Connecting,
    Connected,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum SidecarState {
    Starting,
    Healthy,
    Backoff { attempt: u32, retry_at: String },
    Stopping,
    Stopped,
    Failed { reason: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ExitInfo {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    pub at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SidecarView {
    pub name: SidecarName,
    pub state: SidecarState,
    pub pid: Option<u32>,
    pub restarts: u32,
    pub last_exit: Option<ExitInfo>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct NodeLinkView {
    pub state: LinkState,
    pub node: Option<NodeId>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum SdkState {
    Fetching,
    Ready,
    Failed { reason: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum ClaudeCli {
    Found { path: String, version: String, sdk: SdkState },
    Unsupported { path: String, version: String, floor: String, ceiling: String },
    Missing { searched: Vec<String>, install: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum PhonePairing {
    NotStarted,
    Pairing { code: String, url: String, qr_svg: String, expires_at: String },
    NoNetwork { reason: String },
    Expired,
    Paired,
    Locked,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProviderKeyView {
    pub provider: ProviderId,
    pub set: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanView {
    pub enabled: bool,
    pub address: Option<String>,
    pub host: Option<String>,
    pub url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProductInfo {
    pub name: String,
    pub identifier: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DesktopStatus {
    pub product: ProductInfo,
    pub sidecars: Vec<SidecarView>,
    pub node: NodeLinkView,
    pub harnesses: Vec<HarnessInfo>,
    pub claude: ClaudeCli,
    pub phone: PhonePairing,
    pub keys: Vec<ProviderKeyView>,
    pub lan: LanView,
    pub data_dir: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SetProviderKeyRequest {
    pub provider: ProviderId,
    pub key: String,
}

impl std::fmt::Debug for SetProviderKeyRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SetProviderKeyRequest").field("provider", &self.provider).field("key", &"<redacted>").finish()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum SetProviderKeyReply {
    Saved { provider: ProviderId },
    Rejected { reason: String },
}

/// `<app-data>/run/state.json`. `phone` is a `PhoneState`, so a pairing code has no field here.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct RunState {
    pub pid: u32,
    pub port: u16,
    pub lan: LanView,
    pub sidecars: Vec<SidecarView>,
    pub node: NodeLinkView,
    pub harnesses: Vec<HarnessInfo>,
    pub phone: crate::PhoneState,
    pub claude: ClaudeCli,
}

/// One `STATUS <json>` line on `alethio-node serve --status-lines` stdout.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum NodeStatusLine {
    Link { state: LinkState, node: NodeId },
    Harnesses { harnesses: Vec<HarnessInfo> },
    Peer { verified: bool, detail: Option<String> },
}
