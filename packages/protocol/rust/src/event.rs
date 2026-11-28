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
    /// Between turns: the harness process and its token stay alive (M3).
    Idle,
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
    /// A worktree snapshotted from the parent session's worktree (M3 `workspace: fork`).
    SessionFork { node: NodeId, parent: SessionId },
    /// The worktree of `parent`, its owner (M3 `workspace: share`); no checkpoint of its own.
    SessionShare { node: NodeId, parent: SessionId },
    /// The repo provider: cloned from `RepoDO`, so it runs on any node. Carries no `node`.
    Remote { repo: RepoName, base: RepoBase },
    /// A `node_local` repo whose harness runs in its own container.
    Container { node: NodeId, name: String },
    /// A Dolt database on the node; the session works on branch `alethio/<ulid>`.
    Dolt { node: NodeId, db: DoltDb },
}

/// A branch or a commit of the repo remote.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[ts(export)]
pub enum RepoBase {
    Ref(GitRef),
    Commit(Sha1),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum WorkspaceProviderId {
    GitWorktree,
    Repo,
    Container,
    Dolt,
}

impl RepoRef {
    /// The node a workspace is bound to; `None` only for `remote`.
    pub fn node(&self) -> Option<&NodeId> {
        match self {
            Self::NodeLocal { node, .. } | Self::SessionFork { node, .. } | Self::SessionShare { node, .. } | Self::Container { node, .. } | Self::Dolt { node, .. } => Some(node),
            Self::Remote { .. } => None,
        }
    }

    /// `PROVIDER_OF` (§1.7): the one table from a workspace to its provider.
    pub fn provider(&self) -> WorkspaceProviderId {
        match self {
            Self::NodeLocal { .. } | Self::SessionFork { .. } | Self::SessionShare { .. } => WorkspaceProviderId::GitWorktree,
            Self::Remote { .. } => WorkspaceProviderId::Repo,
            Self::Container { .. } => WorkspaceProviderId::Container,
            Self::Dolt { .. } => WorkspaceProviderId::Dolt,
        }
    }
}

impl Serialize for RepoRef {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RepoRef::serialize(self, s)
    }
}

impl<'de> Deserialize<'de> for RepoRef {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let map = serde_json::Map::<String, Value>::deserialize(d)?;
        if map.get("provider").and_then(Value::as_str) == Some("remote") && map.contains_key("node") {
            return Err(D::Error::custom("a remote workspace names no node"));
        }
        RepoRef::deserialize(Value::Object(map)).map_err(D::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct WorkspaceInfo {
    pub provider: WorkspaceProviderId,
    pub ready: bool,
    /// The image digest, or why it is not ready.
    pub detail: Option<String>,
}

/// Ours, not a harness's: each launch profile maps it to the harness's own setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Effort {
    Low,
    Medium,
    High,
    Max,
}

impl Effort {
    pub const ALL: [Effort; 4] = [Effort::Low, Effort::Medium, Effort::High, Effort::Max];
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Max => "max",
        }
    }
}

/// The request formats the gateway passes through. P0 found no harness on `openai_chat`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Wire {
    AnthropicMessages,
    OpenaiResponses,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ApprovalModel {
    PerTool,
    EscalationOnly,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum HarnessState {
    Ready,
    NotInstalled,
    Broken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AuthMode {
    /// The harness's API key is its session token; every call goes through the gateway.
    GatewayApiKey,
    /// Unused since M5.2, and kept so a peer that still sends it parses. `HarnessInfo.auth` is
    /// frozen at `gateway_api_key`; both go at the next protocol version.
    HarnessLogin,
}

/// M5.2. Where a session's model calls go. Absent on the wire is `gateway`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum ModelSource {
    /// A provider key on the node, through the gateway, priced by it.
    #[default]
    Gateway,
    /// A plan login for `provider`. OpenAI: the node's broker holds it and the gateway adds it
    /// upstream. Anthropic: the user's own `claude` uses its own login; Alethio holds nothing.
    Login { provider: LoginProvider },
}

/// Closed set: a new login provider is a terms decision, not data (docs/CLAUDE-PLAN-LOGIN.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LoginProvider {
    Openai,
    /// The Claude plan, through Claude Code's own login. Claude Code only.
    Anthropic,
}

/// Phase 2 adds `Off` and `UnofficialBinary`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LoginState {
    SignedIn,
    SignedOut,
    /// Was signed in: a terminal refresh code. A 401 after a good refresh is not one.
    Expired,
    /// 403 `subscription_sharing_user_not_eligible`, or the plan scope was not granted.
    NotEligible,
    /// Signed in, but no model to offer: the broker's `/v1/models` failed, timed out or listed
    /// none, or the broker cannot use the grant now. Rechecked at the next check and by the
    /// node's recheck timer.
    Unavailable,
    /// No sandbox here (Linux in M5.2).
    NoSandbox,
    /// The sandbox self-test failed on this node.
    SandboxFailed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct LoginOffer {
    pub provider: LoginProvider,
    pub state: LoginState,
    /// The real slug of each model the broker's `/v1/models` lists with `visibility: "list"`,
    /// the same for every OpenAI harness. The source, not a prefix, tells a plan model from a
    /// keyed one. Non-empty exactly when `signed_in`.
    pub models: Vec<String>,
}

/// M5.2: why a login session's turn or session failed. On the `status` event as an optional
/// `login` field: the session's `failed` status and the status that ends a failed turn.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum LoginFailure {
    Expired,
    SignedOut,
    /// The provider was turned off by `LoginsOff`.
    Off,
    SandboxFailed,
    NotEligible,
    /// `until` (RFC 3339) only when the upstream sent `Retry-After`; never inferred.
    RateLimited {
        #[serde(default, deserialize_with = "crate::ids::rfc3339_opt")]
        until: Option<String>,
    },
    /// 503, a network error, a 401 after a good refresh, or a stream that ended without a
    /// terminal event.
    Unavailable,
    /// A plan call cap was reached. `turn` fails the turn. `hour` fails the turn, and later plan
    /// calls on the node get the same answer until the sliding hour frees a slot, which `until`
    /// names; it is a rate window, not the usage-limit pause.
    CallCap {
        scope: CapScope,
        #[serde(default, deserialize_with = "crate::ids::rfc3339_opt")]
        until: Option<String>,
    },
    /// The plan route refused the request. `param` is OpenAI's `error.param` or the gateway's
    /// own code (a field name or code, never a value).
    UnsupportedRequest { param: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CapScope {
    Turn,
    Hour,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HarnessInfo {
    pub id: HarnessId,
    /// `missing` when not installed.
    pub version: String,
    pub adapter_version: String,
    /// Gateway models whose wire this harness speaks.
    pub models: Vec<String>,
    /// Efforts whose wire field P0 observed.
    pub efforts: Vec<Effort>,
    /// `ready`: installed and an ACP `initialize` succeeded at node start.
    pub state: HarnessState,
    pub detail: Option<String>,
    pub approval_model: ApprovalModel,
    pub auth: AuthMode,
    /// M5: the node's probe of this harness. Absent in an M4 hello. A `broken` harness with
    /// `probe.next_at` set is retrying; with `probe.attempt` 0 it is still starting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub probe: Option<HarnessProbe>,
    /// M5.2: the logins this harness can run on here. Absent (an M5.1 hello) is none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional = nullable)]
    pub logins: Vec<LoginOffer>,
}

impl HarnessInfo {
    /// The rules a `LoginOffer` list must meet, the same in `parse.ts`: every pair is in the
    /// login policy, a provider is offered once, and `models` is empty exactly when the state
    /// is not `signed_in`.
    fn check_logins(&self) -> Result<(), String> {
        let policy = crate::login_policy::login_policy();
        for (i, offer) in self.logins.iter().enumerate() {
            if !policy.allows(offer.provider, self.id.as_str()) {
                return Err(format!("logins[{i}]: the login policy has no {:?} on {}", offer.provider, self.id));
            }
            if self.logins[..i].iter().any(|o| o.provider == offer.provider) {
                return Err(format!("logins[{i}]: {:?} is offered twice", offer.provider));
            }
            if (offer.state == LoginState::SignedIn) == offer.models.is_empty() {
                return Err(format!("logins[{i}]: models must be non-empty exactly when the state is signed_in"));
            }
        }
        Ok(())
    }
}

impl Serialize for HarnessInfo {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        HarnessInfo::serialize(self, s)
    }
}

impl<'de> Deserialize<'de> for HarnessInfo {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let map = serde_json::Map::<String, Value>::deserialize(d)?;
        let h = HarnessInfo::deserialize(Value::Object(map)).map_err(D::Error::custom)?;
        h.check_logins().map_err(D::Error::custom)?;
        Ok(h)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HarnessProbe {
    pub attempt: u32,
    #[serde(default, deserialize_with = "crate::ids::rfc3339_opt")]
    pub next_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct GatewayPrice {
    #[ts(type = "number")]
    pub input_cache_miss_nanousd_per_mtok: u64,
    #[ts(type = "number")]
    pub output_nanousd_per_mtok: u64,
    pub tiered: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct GatewayModel {
    pub id: String,
    pub provider: ProviderId,
    /// The provider's key is in the node's secrets.
    pub available: bool,
    pub price: Option<GatewayPrice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub upstream_model: Option<String>,
    /// Conservative dollars held before each required-lease request, not its expected charge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub required_request_reserve_nanousd: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct GatewayInfo {
    pub models: Vec<GatewayModel>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct NodeCapabilities {
    pub os: String,
    pub harnesses: Vec<HarnessInfo>,
    pub gateway: GatewayInfo,
    /// `agents`: the node runs multi-turn sessions in trees (M3). Absent in an M2 hello.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub features: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub max_live_sessions: Option<u64>,    /// Absent in an M3 hello: `[git-worktree ready]` is implied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspaces: Option<Vec<WorkspaceInfo>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct EpochMarker {
    pub epoch: Epoch,
    /// M4 writes the deployment's `CpId`.
    pub primary: String,
    /// Absent in M1 to M3 events, which read as `initial`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mode: Option<crate::replication::EpochMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "Epoch | null")]
    pub previous: Option<Epoch>,
    /// A force-promote's: the deposed primary and the tip this deployment held when it took over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub forced_from: Option<crate::replication::ForcedFrom>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PromptPayload {
    pub text: String,
    /// Absent is the human. Agents, validators and the swarm supervisor are never the human.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin: Option<PromptOrigin>,
    /// What the coordination digest in `text` delivered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub notices: Option<PromptNotices>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum PromptOrigin {
    Human,
    Brief { parent: SessionId },
    SendBack {
        #[ts(type = "number")]
        round: u64,
    },
    Wake { reason: String },
    A2a { endpoint: A2aName },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PromptNotices {
    pub pings: Vec<Seq>,
    pub messages: Vec<String>,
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
    /// The harness's own sub-agent (Claude Code `Agent`, Codex `spawnAgent`, dsh `subagent`):
    /// visible only as this tool call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub native_subagent: Option<bool>,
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
    /// A git sha, or a `DoltHash` when `vcs` is `dolt`.
    pub commit: String,
    pub parent: String,
    #[ts(type = "number")]
    pub files_changed: u64,
    #[ts(type = "number")]
    pub agent_commits: u64,
    pub trailers: Trailers,
    /// Absent is git.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub vcs: Option<Vcs>,
    /// The repo provider pushed this commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "PushedRef | null")]
    pub pushed: Option<PushedRef>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Vcs {
    Git,
    Dolt,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PushedRef {
    pub repo: RepoName,
    #[serde(rename = "ref")]
    pub git_ref: GitRef,
    pub commit: Sha1,
}

impl Serialize for Checkpoint {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        Checkpoint::serialize(self, s)
    }
}

impl<'de> Deserialize<'de> for Checkpoint {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let map = serde_json::Map::<String, Value>::deserialize(d)?;
        let c = Checkpoint::deserialize(Value::Object(map)).map_err(D::Error::custom)?;
        let valid: fn(&str) -> bool = match c.vcs {
            Some(Vcs::Dolt) => |s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'v').contains(&b)),
            _ => is_git_sha,
        };
        for (field, v) in [("commit", &c.commit), ("parent", &c.parent)] {
            if !valid(v) {
                return Err(D::Error::custom(format!("invalid {field} for vcs {:?}: {v:?}", c.vcs.unwrap_or(Vcs::Git))));
            }
        }
        Ok(c)
    }
}

pub fn is_git_sha(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum StatusState {
    Queued,
    Starting,
    Running,
    Idle,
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
    /// `running` and `idle` carry the turn (M3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub turn: Option<u64>,
    /// M5.2: why a login session's turn or session failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub login: Option<LoginFailure>,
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ModelCallOutcome {
    Ok,
    UpstreamError,
    ClientAborted,
    GatewayError,
    /// Never sent upstream, so never billed.
    RejectedRevoked,
    RejectedLimit,
    /// The session's own gateway fence was reached (M3).
    RejectedBudget,
    /// A model other than the session's own (carry-over g).
    RejectedScope,
    /// The token came from outside its session's process group.
    RejectedPeer,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct TokenCounts {
    #[ts(type = "number")]
    pub input_total: u64,
    #[ts(type = "number")]
    pub input_cache_hit: u64,
    #[ts(type = "number")]
    pub input_cache_miss: u64,
    /// Anthropic `cache_creation_input_tokens`; 0 elsewhere.
    #[ts(type = "number")]
    pub input_cache_write: u64,
    /// Reasoning included, as billed.
    #[ts(type = "number")]
    pub output: u64,
    #[ts(type = "number | null")]
    pub reasoning: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PriceTier {
    Peak,
    OffPeak,
    Flat,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Cost {
    /// Integer nano-USD, rounded half up once per call.
    #[ts(type = "number")]
    pub nanousd: u64,
    pub price_id: String,
    pub tier: PriceTier,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum UsageSource {
    Body,
    Sse,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct UsageObject {
    /// JSON path or SSE event type, e.g. `message_start.message.usage`.
    pub at: String,
    pub usage: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct UsageRaw {
    pub source: UsageSource,
    pub objects: Vec<UsageObject>,
}

/// One request that reached the gateway with a known session token.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ModelCall {
    pub call_id: ModelCallId,
    pub wire: Wire,
    pub provider: ProviderId,
    pub requested_model: String,
    pub upstream_model: String,
    pub served_model: Option<String>,
    pub stream: bool,
    pub request_effort: Option<String>,
    /// Names from the request's tools array, at most 256.
    pub request_tools: Vec<String>,
    /// HTTP status the harness got; 0 when the gateway closed the connection.
    #[ts(type = "number")]
    pub status: u64,
    pub outcome: ModelCallOutcome,
    /// The stream ended before its final usage.
    pub partial: bool,
    pub tokens: Option<TokenCounts>,
    pub cost: Option<Cost>,
    pub usage_raw: Option<UsageRaw>,
    #[serde(deserialize_with = "rfc3339")]
    pub started_at: String,
    #[ts(type = "number | null")]
    pub ttfb_ms: Option<u64>,
    #[ts(type = "number")]
    pub duration_ms: u64,
    #[ts(type = "number")]
    pub request_bytes: u64,
    #[ts(type = "number")]
    pub response_bytes: u64,
    pub error: Option<String>,
    /// M5.2: OpenAI's opaque request id on a failed plan call, for the person to quote to
    /// OpenAI. Never another header's value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub upstream_request_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum McpCallOutcome {
    Ok,
    ToolError,
    Denied,
    /// For `ask` in M3; M2 never emits it.
    Declined,
    ServerError,
    UnknownTool,
    Timeout,
    Cancelled,
    ResultTooLarge,
    /// Every call slot of the session was taken (carry-over f).
    Busy,
    /// The token came from outside its session's process group.
    DeniedPeer,
    /// A registered secret value was in a native call's arguments; nothing left the node.
    RejectedSecret,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct McpPolicy {
    pub registry_version: RegistryVersion,
    /// Null when the policy's `default_verdict` decided.
    pub rule_id: Option<RuleId>,
}

/// One `tools/call` the hub received.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct McpCall {
    pub call_id: HubCallId,
    /// Null when the call never resolved to a server (unknown tool, revoked token).
    pub server: Option<McpServerName>,
    /// The downstream tool name, or the requested name when it did not resolve.
    pub tool: String,
    pub exposed_as: String,
    pub arguments: Value,
    /// Null when no policy check ran.
    pub verdict: Option<crate::registry::Verdict>,
    pub policy: Option<McpPolicy>,
    pub outcome: McpCallOutcome,
    pub result: Value,
    #[ts(type = "number | null")]
    pub server_pid: Option<u64>,
    #[ts(type = "number")]
    pub duration_ms: u64,
    pub error: Option<String>,
}

fn relative_path<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if s.is_empty() || s.starts_with('/') || s.split('/').any(|c| c.is_empty() || c == "..") {
        Err(D::Error::custom(format!("expected a relative path: {s:?}")))
    } else {
        Ok(s)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CompiledFile {
    #[serde(deserialize_with = "relative_path")]
    pub path: String,
    pub sha256: String,
    /// `<kind>:<name>`, e.g. `skill:stamp`.
    pub item: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CompiledHomeFile {
    #[serde(deserialize_with = "relative_path")]
    pub path: String,
    pub sha256: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SkipReason {
    ExistsNotGenerated,
    SymlinkInPath,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SkippedFile {
    #[serde(deserialize_with = "relative_path")]
    pub path: String,
    pub reason: SkipReason,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum McpTransport {
    /// ACP `session/new` `mcpServers`, type `http`.
    Http,
    StdioBridge,
    /// One entry in the harness's home MCP config (Pi's `~/.pi/agent/mcp.json`).
    HomeConfig,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct UntrustedServer {
    pub server: McpServerName,
    pub launch_sha256: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DropReason {
    NameTooLong,
    BadName,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct DroppedTool {
    pub server: McpServerName,
    pub tool: String,
    pub reason: DropReason,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CompiledMcp {
    /// Always `alethio`: the one entry each harness gets.
    pub name: String,
    pub transport: McpTransport,
    pub tools: Vec<String>,
    pub untrusted: Vec<UntrustedServer>,
    pub dropped: Vec<DroppedTool>,
}

/// What the node rendered for one session before the harness started.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Compiled {
    pub harness: HarnessId,
    pub registry_version: RegistryVersion,
    pub registry_sha256: String,
    pub files: Vec<CompiledFile>,
    pub home_files: Vec<CompiledHomeFile>,
    pub skipped: Vec<SkippedFile>,
    pub mcp: CompiledMcp,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct UnknownPayload {
    pub original_type: String,
    pub original_payload: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PlacementReason {
    Requested,
    SameAsSpawner,
    Capability,
    MovedOffline,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum IneligibleWhy {
    HarnessMissing,
    HarnessNotReady,
    WorkspaceMissing,
    WorkspaceNotReady,
    Busy,
    NotAllowed,
    Offline,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PlacementNeed {
    pub harness: HarnessId,
    /// Recorded for the user; plays no part in eligibility.
    pub model: String,
    pub provider: WorkspaceProviderId,
    /// M5.2: absent (an M5.1 payload) is `gateway`.
    #[serde(default)]
    pub source: ModelSource,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PlacementCandidate {
    pub node: NodeId,
    pub name: String,
    pub eligible: bool,
    pub why: Option<IneligibleWhy>,
}

/// Event `placement`, written by the control plane only (§1.6).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PlacementPayload {
    pub node: NodeId,
    pub previous: Option<NodeId>,
    pub reason: PlacementReason,
    pub need: PlacementNeed,
    pub candidates: Vec<PlacementCandidate>,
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
    ModelCall(ModelCall),
    McpCall(McpCall),
    Compiled(Compiled),
    Spawn(crate::agents::Spawn),
    Result(crate::agents::TurnResult),
    AgentMessage(crate::agents::AgentMessage),
    Ping(crate::agents::Ping),
    Validation(crate::agents::Validation),
    Board(crate::agents::BoardOp),
    Swarm(crate::agents::SwarmNotice),
    CloseRequest(crate::agents::CloseRequest),
    Placement(PlacementPayload),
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
            "model_call" => Self::ModelCall(decode(payload)?),
            "mcp_call" => Self::McpCall(decode(payload)?),
            "compiled" => Self::Compiled(decode(payload)?),
            "spawn" => Self::Spawn(decode(payload)?),
            "result" => Self::Result(decode(payload)?),
            "agent_message" => Self::AgentMessage(decode(payload)?),
            "ping" => Self::Ping(decode(payload)?),
            "validation" => Self::Validation(decode(payload)?),
            "board" => Self::Board(decode(payload)?),
            "swarm" => Self::Swarm(decode(payload)?),
            "close_request" => Self::CloseRequest(decode(payload)?),
            "placement" => Self::Placement(decode(payload)?),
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
            Self::ModelCall(_) => "model_call",
            Self::McpCall(_) => "mcp_call",
            Self::Compiled(_) => "compiled",
            Self::Spawn(_) => "spawn",
            Self::Result(_) => "result",
            Self::AgentMessage(_) => "agent_message",
            Self::Ping(_) => "ping",
            Self::Validation(_) => "validation",
            Self::Board(_) => "board",
            Self::Swarm(_) => "swarm",
            Self::CloseRequest(_) => "close_request",
            Self::Placement(_) => "placement",
            Self::Unknown(_) => "unknown",
        }
    }

    pub const TYPE_NAMES: [&'static str; 26] = [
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
        "model_call",
        "mcp_call",
        "compiled",
        "spawn",
        "result",
        "agent_message",
        "ping",
        "validation",
        "board",
        "swarm",
        "close_request",
        "placement",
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

crate::object_only!(GatewayPrice, GatewayModel, GatewayInfo, TokenCounts, Cost, UsageObject, UsageRaw, ModelCall, McpPolicy, McpCall, CompiledFile, CompiledHomeFile, SkippedFile, UntrustedServer, DroppedTool, CompiledMcp, Compiled);
crate::object_only!(PromptOrigin, PromptNotices);
crate::object_only!(ModelSource, LoginOffer, LoginFailure);
crate::object_only!(WorkspaceInfo, PushedRef, PlacementNeed, PlacementCandidate, PlacementPayload);
crate::object_only!(Actor, HarnessProbe, NodeCapabilities, EpochMarker, PromptPayload, CancelRequestPayload, MessageChunk, ToolCallPatch, ToolResult, HarnessCost, Usage, PermissionOption, ApprovalRequest, ApprovalDecision, Trailers, StatusChange, HarnessUpdate, ErrorPayload, UnknownPayload);
