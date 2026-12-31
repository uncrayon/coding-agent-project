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
    /// M5: a device whose scope is `view` (the desktop's webview).
    Viewer,
    /// M5.1: the desktop shell's own credential; `device` stays the phone.
    Desktop,
}

/// What a device credential may do (docs/M5.1-PLAN.md §1.1). The route table names one per route.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Permission {
    Read,
    Act,
    Approve,
    Grant,
    Settings,
}

impl Permission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Act => "act",
            Self::Approve => "approve",
            Self::Grant => "grant",
            Self::Settings => "settings",
        }
    }
}

/// Derived on the server from the credential's kind, never chosen by a client.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DeviceScope {
    Full,
    View,
}

/// `locked`: the device bootstrap code is dead and no phone is live.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PhoneState {
    Unpaired,
    Paired,
    Locked,
}

/// `GET /api/pair/state`, answered on the loopback listener only.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PairStateResponse {
    pub phone: PhoneState,
    #[serde(default, deserialize_with = "rfc3339_opt")]
    pub code_expires_at: Option<String>,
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
    /// Kept for M5 clients: `view` exactly when `kind` is `viewer`.
    pub scope: DeviceScope,
    /// Never `node`: a node token is not a device credential.
    #[serde(deserialize_with = "device_kind")]
    pub kind: PairKind,
    /// Sorted by name, no duplicates.
    #[serde(deserialize_with = "permission_set")]
    pub permissions: Vec<Permission>,
}

fn device_kind<'de, D: serde::Deserializer<'de>>(d: D) -> Result<PairKind, D::Error> {
    match PairKind::deserialize(d)? {
        PairKind::Node => Err(serde::de::Error::custom("kind node is not a device")),
        k => Ok(k),
    }
}

fn permission_set<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Permission>, D::Error> {
    let v = Vec::<Permission>::deserialize(d)?;
    if v.windows(2).any(|w| w[0].as_str() >= w[1].as_str()) {
        return Err(serde::de::Error::custom("permissions must be sorted by name with no duplicates"));
    }
    Ok(v)
}

/// `GET` and `PUT /api/me/settings`. `GET` answers the effective value: an unset setting is on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct UserSettings {
    pub approvals_from_phone_only: bool,
}

/// A conversation root's turn count and limits; `ends_at` is the tree's start plus its `wall_ms`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ConversationInfo {
    pub turn: u32,
    pub max_turns: u32,
    #[serde(deserialize_with = "rfc3339")]
    pub ends_at: String,
}

/// The most UTF-8 bytes a follow-up may hold after trimming; more is `too_large`.
pub const MAX_MESSAGE_BYTES: usize = 32_768;

/// `POST /api/sessions/:id/messages` → `SeqResponse`. Parse with [`crate::parse::parse_send_message`],
/// which answers `too_large` past [`MAX_MESSAGE_BYTES`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SendMessageRequest {
    pub client_request_id: String,
    #[serde(deserialize_with = "message_text")]
    pub text: String,
}

/// `String.prototype.trim` as JavaScript sees it, so the Rust and TS parsers measure the same text:
/// Unicode White_Space without U+0085, plus U+FEFF.
pub fn trim_js(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn message_text<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if trim_js(&s).is_empty() { Err(serde::de::Error::custom("text is empty")) } else { Ok(s) }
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
    /// M5.1: absent unless the session is a conversation root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub conversation: Option<ConversationInfo>,
    /// M5.2. Absent (an M5.1 summary) is null: `gateway`.
    #[serde(default)]
    pub source: Option<ModelSource>,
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
    /// Null places by capability (§1.6); an M1 to M3 body always names one.
    pub node: Option<NodeId>,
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
    /// The tree's machine allow-list; null is [the root's node].
    #[serde(default)]
    pub nodes: Option<NodeAllow>,
    /// Null is `wait`.
    #[serde(default)]
    pub on_offline: Option<OnOffline>,
    /// 10 000 to 3 600 000; null is 60 000.
    #[serde(default, deserialize_with = "move_after_ms")]
    #[ts(type = "number | null")]
    pub move_after_ms: Option<u64>,
    /// M5.1: a root that stays open between turns. Absent or null is false (M1 to M5 bodies).
    #[serde(default)]
    pub conversation: Option<bool>,
    /// M5.2. Absent or null is `gateway`.
    #[serde(default)]
    pub source: Option<ModelSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub api_helpers: Option<crate::agents::ApiHelpers>,
}

fn move_after_ms<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    let v = Option::<u64>::deserialize(d)?;
    match v {
        Some(n) if !(10_000..=3_600_000).contains(&n) => Err(serde::de::Error::custom(format!("move_after_ms {n} is not 10000 to 3600000"))),
        v => Ok(v),
    }
}

/// `"any"`, or the nodes a tree may place agents on.
#[derive(Clone, Debug, PartialEq, TS)]
#[ts(export, type = "NodeId[] | \"any\"")]
pub enum NodeAllow {
    Any,
    List(Vec<NodeId>),
}

impl Serialize for NodeAllow {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Any => s.serialize_str("any"),
            Self::List(v) => v.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for NodeAllow {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        match serde_json::Value::deserialize(d)? {
            serde_json::Value::String(s) if s == "any" => Ok(Self::Any),
            v @ serde_json::Value::Array(_) => serde_json::from_value(v).map(Self::List).map_err(serde::de::Error::custom),
            _ => Err(serde::de::Error::custom("nodes is \"any\" or a list of node ids")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum OnOffline {
    Wait,
    Move,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct NodeAgent {
    pub session: SessionId,
    pub name: Option<AgentName>,
    pub root: Option<SessionId>,
    pub state: SessionState,
}

/// `GET /api/nodes` (§1.6): the M1 `NodeSummary` fields plus where the node is linked and what it runs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct NodeView {
    pub node: NodeId,
    pub name: String,
    pub online: bool,
    #[serde(deserialize_with = "rfc3339")]
    pub last_seen: String,
    pub capabilities: NodeCapabilities,
    /// The deployment the node is linked to.
    pub cp: Option<CpId>,
    #[ts(type = "number")]
    pub live_sessions: u64,
    #[ts(type = "number | null")]
    pub max_live_sessions: Option<u64>,
    pub agents: Vec<NodeAgent>,
    /// The one machine that may import and clone whole repos.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub home: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct MeLinksRequest {
    pub cp: CpId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct MeLinksResponse {
    /// `<member url>/#login=<ticket>`, single use, two minutes.
    pub link: String,
    #[serde(deserialize_with = "rfc3339")]
    pub expires_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct LoginRequest {
    pub ticket: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct MirrorSettings {
    /// `https://github.com/<owner>/<repo>.git` and nothing else; checked by the control plane and the node.
    pub url: String,
}

/// `PUT /api/repos/:name`. An absent `mirror` keeps the setting; null removes it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct RepoPutRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trunk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present_or_null")]
    #[ts(optional, type = "MirrorSettings | null")]
    pub mirror: Option<Option<MirrorSettings>>,
}

fn present_or_null<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<MirrorSettings>>, D::Error> {
    Option::<MirrorSettings>::deserialize(d).map(Some)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct RepoRefTip {
    pub name: GitRef,
    pub tip: Sha1,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct RepoPutResponse {
    pub repo: RepoName,
    pub trunk: String,
    pub refs: Vec<RepoRefTip>,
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
    /// 409. M5.1 conversations always say why; the replication routes' `busy` (M4) has no `why`.
    Busy {
        #[serde(default)]
        why: Option<BusyWhy>,
    },
    UnsupportedVerdict,
    TooLarge,
    /// 409 on any writing route of a deployment that is not primary.
    ReadOnly { primary: Option<crate::replication::CpEndpoint> },
    /// 503 while a hand-off fences this deployment.
    Draining {
        #[ts(type = "number")]
        retry_after_ms: u64,
    },
    /// 503: the write committed locally but the sync replica did not confirm it in time.
    UnknownOutcome,
    NoRoute,
    AlreadyMember,
    IndexTaken,
    IdentityMismatch,
    NotSync,
    PrimaryReachable,
    LagChanged,
    NameTaken,
    NoCapableNode,
    NotAllowed { message: String },
    Expired,
    Used,
    WrongDeployment,
    Revoked,
    /// 409 on a replication message whose set is not the receiver's: `set` is the receiver's, null
    /// when nothing attached it to a set yet. Nothing changes on the receiver.
    WrongSet { set: Option<crate::ids::SetId> },
    /// 409 on `replicate` (and `join`) to a deployment already bound to another replication set.
    InAnotherSet { set: crate::ids::SetId },
    /// 403: a view-scoped credential on a route that is not a read.
    ViewOnly,
    /// 403: a device credential without the route's permission (a viewer gets `view_only`).
    PermissionDenied { needs: Permission },
    /// 409: a message to a session that is not a conversation root.
    NotConversation,
    /// 409: a message to a conversation already at its `max_turns`.
    TurnLimit { max_turns: u32 },
    /// M5.2. 409 at create, or at the phone's `SetLogin` route. `why` names the first refusal.
    LoginUnavailable { provider: LoginProvider, why: LoginRefusal },
    /// M5.2. 503 at the `SetLogin` route: the node was not connected, or its socket closed
    /// before it answered. The control plane never retries.
    NodeOffline,
    /// M5.2. 504 at the `SetLogin` route: the node stayed connected but sent no `SetLoginResult`
    /// within 60 s. The action may still finish on the computer; Check shows the outcome.
    NodeTimeout,
}

/// Phase 2 adds `Off`, `UnofficialBinary`, `ExcludesOtherLogin` and `NoticeNotShown`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LoginRefusal {
    ForbiddenByPolicy,
    NodeTooOld,
    Busy,
    SignedOut,
    Expired,
    NotEligible,
    Unavailable,
    NoSandbox,
    SandboxFailed,
    /// A sign-in while sessions launched without the profile are live.
    UnsandboxedSessionsLive,
    /// A sign-in while signed in, not eligible or locked: sign out first.
    AlreadySignedIn,
    /// A sign-out while the grant's key in the login keychain cannot be read now. Only the
    /// setup window and the CLI offer "Sign out anyway".
    Locked,
    /// A Claude-plan session while a ChatGPT grant puts launches under the sandbox profile, which
    /// cannot hold Claude Code's own login (docs/CLAUDE-PLAN-LOGIN.md §7.7).
    ExcludesOtherLogin,
}

/// The phone's `SetLogin` route body, reused as the setup window's `set_login` IPC argument.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SetLoginRequest {
    pub provider: LoginProvider,
    pub action: crate::frames::LoginAction,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum BusyWhy {
    /// The root is running or awaiting an approval.
    Turn,
    /// The root is idle but agents it spawned are still live.
    Descendants,
}

crate::object_only!(TreeRef, NodeAgent, NodeView, MeLinksRequest, MeLinksResponse, LoginRequest, MirrorSettings, RepoPutRequest, RepoRefTip, RepoPutResponse);
crate::object_only!(UserSettings, ConversationInfo, SendMessageRequest, SetLoginRequest);
crate::object_only!(PairClaimRequest, PairClaimResponse, PairCodesRequest, PairCodesResponse, PairStateResponse, MeResponse, NodeSummary, SessionSummary, CreateSessionRequest, CreateSessionResponse, EventsPage, SeqResponse, StreamFrame, DecideRequest, CancelSessionRequest, ApiError);
