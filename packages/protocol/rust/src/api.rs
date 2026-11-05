use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::event::*;
use crate::ids::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PairKind {
    Device,
    Node,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PairClaimRequest {
    pub code: String,
    pub kind: PairKind,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(untagged)]
#[ts(export)]
pub enum PairClaimResponse {
    Node { node: NodeId, token: String },
    Device { device: DeviceId },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PairCodesRequest {
    pub kind: PairKind,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PairCodesResponse {
    pub code: String,
    #[serde(deserialize_with = "rfc3339")]
    pub expires_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct MeResponse {
    pub device: DeviceId,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct NodeSummary {
    pub node: NodeId,
    pub name: String,
    pub online: bool,
    #[serde(deserialize_with = "rfc3339")]
    pub last_seen: String,
    pub capabilities: NodeCapabilities,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SessionSummary {
    pub session: SessionId,
    pub title: String,
    pub state: SessionState,
    pub node: NodeId,
    pub harness: HarnessId,
    pub model: String,
    #[serde(deserialize_with = "rfc3339")]
    pub created_at: String,
    #[serde(deserialize_with = "rfc3339")]
    pub updated_at: String,
    pub last_seq: Seq,
    #[ts(type = "number")]
    pub pending_approvals: u64,
    pub effort: Option<Effort>,
    pub registry_version: RegistryVersion,
    /// Gateway cost so far, from `model_call` events.
    #[ts(type = "number")]
    pub spend_nanousd: u64,
    /// The tree this session belongs to (M3); absent for an M2 summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tree: Option<TreeRef>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct TreeRef {
    pub root: SessionId,
    pub parent: Option<SessionId>,
    pub name: AgentName,
    #[ts(type = "number")]
    pub depth: u64,
    /// `human`, `spawn` or `a2a`.
    pub origin: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CreateSessionRequest {
    pub client_request_id: String,
    pub prompt: String,
    pub node: NodeId,
    pub harness: HarnessId,
    pub model: String,
    pub repo: RepoRef,
    /// Absent (an M1 body) parses as null: the harness's default.
    pub effort: Option<Effort>,
    /// Absent: the defaults (M3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limits: Option<crate::agents::TreeLimits>,
    /// Absent: `escalation`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval_floor: Option<crate::agents::ApprovalFloor>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CreateSessionResponse {
    pub session: SessionId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct EventsPage {
    pub events: Vec<Event>,
    pub last_seq: Seq,
}

/// `{ seq }`: by-eid lookups, approvals and cancel.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SeqResponse {
    pub seq: Seq,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum StreamFrame {
    Events { events: Vec<Event> },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct DecideRequest {
    pub request_id: RequestId,
    pub option_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CancelSessionRequest {
    pub client_request_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "error", rename_all = "snake_case")]
#[ts(export)]
pub enum ApiError {
    AlreadyDecided { decision: ApprovalDecision },
    UnknownRequest,
    SessionEnded,
    BadOption,
    BadRequest,
    Unauthorized,
    Forbidden,
    NotFound,
    RateLimited,
    BadItem { message: String },
    /// M3: a limit above the server's ceiling, a floor the harness cannot enforce.
    BadLimits { message: String },
    FloorUnenforceable,
    Busy,
    UnsupportedVerdict,
    TooLarge,
}

crate::object_only!(TreeRef);
crate::object_only!(PairClaimRequest, PairClaimResponse, PairCodesRequest, PairCodesResponse, MeResponse, NodeSummary, SessionSummary, CreateSessionRequest, CreateSessionResponse, EventsPage, SeqResponse, StreamFrame, DecideRequest, CancelSessionRequest, ApiError);
