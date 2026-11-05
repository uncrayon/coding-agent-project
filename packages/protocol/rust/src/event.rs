use serde::de::{DeserializeOwned, Error as _};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::ids::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionState {
    Queued,
    Starting,
    Running,
    AwaitingApproval,
    Done,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum Actor {
    User { device: DeviceId },
    Agent { harness: HarnessId },
    Node { node: NodeId },
    ControlPlane,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "provider", rename_all = "snake_case")]
#[ts(export)]
pub enum RepoRef {
    NodeLocal { node: NodeId, name: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HarnessInfo {
    pub id: HarnessId,
    pub version: String,
    pub adapter_version: String,
    pub models: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct NodeCapabilities {
    pub os: String,
    pub harnesses: Vec<HarnessInfo>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct EpochMarker {
    pub epoch: Epoch,
    pub primary: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PromptPayload {
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CancelRequestPayload {}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Channel {
    Answer,
    Thought,
}

/// Consecutive ACP chunks of one channel, coalesced by the node.
/// `meta[i]` is the `_meta` of update `i` (null when absent), so `meta.len() == parts`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct MessageChunk {
    pub channel: Channel,
    pub text: String,
    #[ts(type = "number")]
    pub parts: u64,
    pub meta: Vec<Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ToolOp {
    Create,
    Patch,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ToolResultStatus {
    Completed,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ToolCallPatch {
    pub tool_call_id: ToolCallId,
    pub op: ToolOp,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status: Option<ToolStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub raw_input: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub content: Option<Value>,
    pub raw: Value,
}

/// A patch whose status is terminal.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ToolResult {
    pub tool_call_id: ToolCallId,
    pub op: ToolOp,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<String>,
    pub status: ToolResultStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub raw_input: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub content: Option<Value>,
    pub raw: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HarnessCost {
    pub amount: f64,
    pub currency: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Usage {
    #[ts(type = "number")]
    pub used: u64,
    #[ts(type = "number")]
    pub size: u64,
    pub served_model: Option<String>,
    /// Untrusted: Claude Code prices DeepSeek tokens at Claude rates (M0-3).
    pub harness_cost: Option<HarnessCost>,
    pub raw: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PermissionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PermissionOption {
    pub option_id: String,
    pub kind: PermissionKind,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ApprovalRequest {
    pub request_id: RequestId,
    pub tool_call_id: ToolCallId,
    pub options: Vec<PermissionOption>,
    pub raw: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ApprovalOutcome {
    Selected,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ApprovalDecision {
    pub request_id: RequestId,
    pub outcome: ApprovalOutcome,
    pub option_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CheckpointOp {
    Checkpoint,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Trailers {
    pub agent_session: SessionId,
    pub causation_id: EventId,
    pub harness: HarnessId,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Checkpoint {
    pub op: CheckpointOp,
    pub node: NodeId,
    pub repo: RepoRef,
    pub branch: String,
    #[serde(deserialize_with = "git_sha")]
    pub commit: String,
    #[serde(deserialize_with = "git_sha")]
    pub parent: String,
    #[ts(type = "number")]
    pub files_changed: u64,
    #[ts(type = "number")]
    pub agent_commits: u64,
    pub trailers: Trailers,
}

pub fn is_git_sha(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn git_sha<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if is_git_sha(&s) { Ok(s) } else { Err(D::Error::custom(format!("invalid git sha: {s:?}"))) }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum StatusState {
    Queued,
    Starting,
    Running,
    Done,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct StatusChange {
    pub state: StatusState,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HarnessUpdate {
    pub acp_kind: String,
    pub raw: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ErrorPayload {
    #[serde(rename = "where")]
    pub location: String,
    pub message: String,
    pub raw: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct UnknownPayload {
    pub original_type: String,
    pub original_payload: Value,
}

/// Serialized as adjacent `type` + `payload` keys of the envelope.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
#[ts(export)]
pub enum EventBody {
    Epoch(EpochMarker),
    Prompt(PromptPayload),
    CancelRequest(CancelRequestPayload),
    MessageChunk(MessageChunk),
    ToolCall(ToolCallPatch),
    ToolResult(ToolResult),
    Usage(Usage),
    ApprovalRequest(ApprovalRequest),
    Approval(ApprovalDecision),
    Workspace(Checkpoint),
    Status(StatusChange),
    HarnessUpdate(HarnessUpdate),
    Error(ErrorPayload),
    /// A type this reader does not know, or an envelope version above 1. Kept verbatim.
    Unknown(UnknownPayload),
}

pub const ENVELOPE_VERSION: u64 = 1;

fn decode<T: DeserializeOwned>(payload: Value) -> Result<T, String> {
    serde_json::from_value(payload).map_err(|e| e.to_string())
}

impl EventBody {
    /// The one table from wire `type` to body. Anything else, and any `v` above
    /// [`ENVELOPE_VERSION`], is `Unknown`. The literal type `"unknown"` is not a wire type.
    pub fn from_parts(v: u64, ty: String, payload: Value) -> Result<Self, String> {
        if v > ENVELOPE_VERSION {
            return Ok(Self::Unknown(UnknownPayload { original_type: ty, original_payload: payload }));
        }
        Ok(match ty.as_str() {
            "epoch" => Self::Epoch(decode(payload)?),
            "prompt" => Self::Prompt(decode(payload)?),
            "cancel_request" => Self::CancelRequest(decode(payload)?),
            "message_chunk" => {
                let m: MessageChunk = decode(payload)?;
                if m.parts < 1 || m.meta.len() as u64 != m.parts {
                    return Err(format!("message_chunk: parts={} but meta has {}", m.parts, m.meta.len()));
                }
                Self::MessageChunk(m)
            }
            "tool_call" => Self::ToolCall(decode(payload)?),
            "tool_result" => Self::ToolResult(decode(payload)?),
            "usage" => Self::Usage(decode(payload)?),
            "approval_request" => Self::ApprovalRequest(decode(payload)?),
            "approval" => Self::Approval(decode(payload)?),
            "workspace" => Self::Workspace(decode(payload)?),
            "status" => Self::Status(decode(payload)?),
            "harness_update" => Self::HarnessUpdate(decode(payload)?),
            "error" => Self::Error(decode(payload)?),
            _ => Self::Unknown(UnknownPayload { original_type: ty, original_payload: payload }),
        })
    }

    pub fn type_name(&self) -> &'static str {
        match self {
            Self::Epoch(_) => "epoch",
            Self::Prompt(_) => "prompt",
            Self::CancelRequest(_) => "cancel_request",
            Self::MessageChunk(_) => "message_chunk",
            Self::ToolCall(_) => "tool_call",
            Self::ToolResult(_) => "tool_result",
            Self::Usage(_) => "usage",
            Self::ApprovalRequest(_) => "approval_request",
            Self::Approval(_) => "approval",
            Self::Workspace(_) => "workspace",
            Self::Status(_) => "status",
            Self::HarnessUpdate(_) => "harness_update",
            Self::Error(_) => "error",
            Self::Unknown(_) => "unknown",
        }
    }

    pub const TYPE_NAMES: [&'static str; 14] = [
        "epoch",
        "prompt",
        "cancel_request",
        "message_chunk",
        "tool_call",
        "tool_result",
        "usage",
        "approval_request",
        "approval",
        "workspace",
        "status",
        "harness_update",
        "error",
        "unknown",
    ];
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct Event {
    #[ts(type = "number")]
    pub v: u64,
    pub seq: Seq,
    pub eid: EventId,
    pub ts: String,
    pub epoch: Epoch,
    pub session: SessionId,
    pub actor: Actor,
    pub causation_id: Option<EventId>,
    pub node_seq: Option<NodeSeq>,
    #[serde(flatten)]
    pub body: EventBody,
}

/// An event as a node sends it: the SessionDO assigns `seq`, `epoch` and `session`.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct NodeEvent {
    #[ts(type = "number")]
    pub v: u64,
    pub eid: EventId,
    pub ts: String,
    pub actor: Actor,
    pub causation_id: Option<EventId>,
    pub node_seq: Option<NodeSeq>,
    #[serde(flatten)]
    pub body: EventBody,
}

#[derive(Deserialize)]
struct EnvelopeWire {
    v: u64,
    eid: EventId,
    #[serde(deserialize_with = "rfc3339")]
    ts: String,
    actor: Actor,
    causation_id: Option<EventId>,
    node_seq: Option<NodeSeq>,
    #[serde(rename = "type")]
    ty: String,
    payload: Value,
}

#[derive(Deserialize)]
struct PlacedWire {
    seq: Seq,
    epoch: Epoch,
    session: SessionId,
}

fn split_envelope<E: serde::de::Error>(map: serde_json::Map<String, Value>) -> Result<(EnvelopeWire, EventBody, Value), E> {
    let value = Value::Object(map);
    let wire: EnvelopeWire = serde_json::from_value(value.clone()).map_err(E::custom)?;
    if wire.v < 1 {
        return Err(E::custom("v must be at least 1"));
    }
    let body = EventBody::from_parts(wire.v, wire.ty.clone(), wire.payload.clone()).map_err(E::custom)?;
    Ok((wire, body, value))
}

impl<'de> Deserialize<'de> for Event {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let (w, body, value) = split_envelope::<D::Error>(serde_json::Map::deserialize(d)?)?;
        let placed: PlacedWire = serde_json::from_value(value).map_err(D::Error::custom)?;
        Ok(Event {
            v: w.v,
            seq: placed.seq,
            eid: w.eid,
            ts: w.ts,
            epoch: placed.epoch,
            session: placed.session,
            actor: w.actor,
            causation_id: w.causation_id,
            node_seq: w.node_seq,
            body,
        })
    }
}

impl<'de> Deserialize<'de> for NodeEvent {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let (w, body, _) = split_envelope::<D::Error>(serde_json::Map::deserialize(d)?)?;
        Ok(NodeEvent { v: w.v, eid: w.eid, ts: w.ts, actor: w.actor, causation_id: w.causation_id, node_seq: w.node_seq, body })
    }
}

crate::object_only!(Actor, RepoRef, HarnessInfo, NodeCapabilities, EpochMarker, PromptPayload, CancelRequestPayload, MessageChunk, ToolCallPatch, ToolResult, HarnessCost, Usage, PermissionOption, ApprovalRequest, ApprovalDecision, Trailers, Checkpoint, StatusChange, HarnessUpdate, ErrorPayload, UnknownPayload);
