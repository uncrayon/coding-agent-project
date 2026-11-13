//! The agent graph (M3, ARCHITECTURE §8): what a node needs to run a session inside a tree, the
//! coordination frames between hub and control plane, and the events the control plane writes
//! about a tree. Shapes the node never reads (parties, A2A messages) travel as JSON values whose
//! TypeScript types live in `@alethio/protocol`'s `agents.ts`.

use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::event::Effort;
use crate::ids::*;
use crate::registry::ToolRule;

/// What a session may do without asking the phone, fixed per tree (strictest first).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ApprovalFloor {
    PerTool,
    Escalation,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WorkspaceMode {
    Fork,
    Share,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CloseReason {
    Done,
    Accepted,
    Escalated,
    Cancelled,
    Killed,
    Limit,
    Failed,
}

impl CloseReason {
    /// Every reason but a kill, a cancel or a limit ends the session `done`.
    pub fn is_cancel(self) -> bool {
        matches!(self, Self::Cancelled | Self::Killed | Self::Limit)
    }
}

/// A cap on a session's subtree. Null means no own cap in that dimension.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Budget {
    #[ts(type = "number | null")]
    pub tokens: Option<u64>,
    #[ts(type = "number | null")]
    pub nanousd: Option<u64>,
    #[ts(type = "number | null")]
    pub wall_ms: Option<u64>,
}

/// The gateway fence: the session's own caps at start, enforced by the node's gateway.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SessionLimits {
    #[ts(type = "number | null")]
    pub tokens: Option<u64>,
    #[ts(type = "number | null")]
    pub nanousd: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct TreeLimits {
    pub budget: Budget,
    #[ts(type = "number")]
    pub max_depth: u64,
    #[ts(type = "number")]
    pub max_fanout: u64,
    #[ts(type = "number")]
    pub max_agents: u64,
    #[ts(type = "number")]
    pub max_pair_rounds: u64,
    #[ts(type = "number")]
    pub max_turns: u64,
    #[ts(type = "number")]
    pub send_back_rounds: u64,
    #[ts(type = "number")]
    pub stuck_after_ms: u64,
    #[ts(type = "number")]
    pub coordination_budget_pct: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum FileCheckKind {
    FileExists,
    FileContains,
}

fn object<'de, D: Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
    let v = Value::deserialize(d)?;
    if v.is_object() { Ok(v) } else { Err(D::Error::custom("expected an object")) }
}

fn rel_path<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    match crate::registry::skill_path_problem(&s) {
        None => Ok(s),
        Some(why) => Err(D::Error::custom(format!("invalid path {s:?}: {why}"))),
    }
}

/// A brief criterion the node checks in the child's worktree at each turn end.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct FileCheck {
    pub criterion: String,
    pub kind: FileCheckKind,
    #[serde(deserialize_with = "rel_path")]
    pub path: String,
    pub text: Option<String>,
}

/// One native tool the hub serves for the control plane. The control plane owns its schema and
/// validates its arguments; the node lists it, applies the tool policy and forwards the call.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct NativeTool {
    pub server: McpServerName,
    pub tool: String,
    pub description: String,
    pub input_schema: Value,
}

/// Sent in `start_session` to a node whose hello names the `agents` feature.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct AgentSetup {
    pub root: SessionId,
    pub parent: Option<SessionId>,
    pub name: AgentName,
    #[ts(type = "number")]
    pub depth: u64,
    pub profile: Option<ProfileName>,
    /// The profile's persona text, compiled into the instruction file.
    pub role: Option<String>,
    /// Null: every registry skill; else only these.
    pub skills: Option<Vec<SkillName>>,
    /// Rendered by the control plane; the node writes it verbatim to `.agent/brief.md`.
    pub brief_md: Option<String>,
    pub checks: Vec<FileCheck>,
    pub limits: SessionLimits,
    pub floor: ApprovalFloor,
    /// Profile deny rules of this session and every ancestor, nearest first.
    pub deny: Vec<ToolRule>,
    pub tools: Vec<NativeTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub required_api_lease: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum ApiHelpers {
    Disabled,
    Enabled {
        #[ts(type = "number")]
        max_helper_nanousd: u64,
    },
}

/// The end of one turn, written by the node before `status idle`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct TurnResult {
    #[ts(type = "number")]
    pub turn: u64,
    /// The turn's final answer channel, its last 16 KiB.
    pub text: String,
    pub stop_reason: String,
    pub checks: Vec<CheckResult>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CheckResult {
    pub criterion: String,
    pub ok: bool,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Spawn {
    pub call_id: Option<HubCallId>,
    pub child: SessionId,
    pub name: AgentName,
    pub profile: Option<ProfileName>,
    pub harness: HarnessId,
    pub model: String,
    pub effort: Option<Effort>,
    pub workspace: WorkspaceMode,
    pub budget: Budget,
    #[ts(type = "number")]
    pub depth: u64,
    pub floor: ApprovalFloor,
    pub brief_sha256: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Direction {
    In,
    Out,
}

/// A message in A2A's data model (§8.7). `message` and the parties are JSON here; `agents.ts`
/// types them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct AgentMessage {
    pub direction: Direction,
    #[serde(deserialize_with = "object")]
    pub from: Value,
    pub to: String,
    #[serde(deserialize_with = "object")]
    pub message: Value,
    pub call_id: Option<HubCallId>,
    pub delivered_to: Vec<SessionId>,
    pub label: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PingReason {
    Agent,
    Stuck,
    Deadlock,
    Limit,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Ping {
    #[serde(deserialize_with = "object")]
    pub from: Value,
    pub note: String,
    pub reason: PingReason,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ValidatorName {
    Communication,
    Response,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ValidationVerdict {
    Pass,
    Flag,
    Reject,
    Accept,
    /// Every criterion was unchecked: nothing was verified.
    AcceptUnchecked,
    SendBack,
    Escalate,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ValidationCheck {
    pub name: String,
    pub ok: bool,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Validation {
    pub validator: ValidatorName,
    /// `{ message }`, `{ turn }` or `{ board }`.
    #[serde(deserialize_with = "object")]
    pub subject: Value,
    pub verdict: ValidationVerdict,
    #[ts(type = "number | null")]
    pub round: Option<u64>,
    pub checks: Vec<ValidationCheck>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct BoardOp {
    pub call_id: Option<HubCallId>,
    pub op: String,
    pub key: String,
    pub ok: bool,
    pub refusal: Option<String>,
    #[ts(type = "number")]
    pub version: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum SwarmNotice {
    Limit {
        limit: String,
        scope: SessionId,
        #[ts(type = "number")]
        spent: u64,
        #[ts(type = "number")]
        cap: u64,
        action: String,
    },
    Deadlock { cycle: Vec<AgentName> },
    Stuck {
        agent: AgentName,
        #[ts(type = "number")]
        idle_ms: u64,
        pinged: Option<AgentName>,
    },
    Killed {
        #[serde(deserialize_with = "object")]
        by: Value,
        subtree: Vec<SessionId>, reason: CloseReason },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CloseRequest {
    pub reason: CloseReason,
    #[serde(deserialize_with = "object")]
    pub by: Value,
}

/// The answer to one `coord` frame. `text` is what the harness reads (notices first);
/// `data` is the structured result, or the target of an outbound A2A call.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CoordReply {
    pub ok: bool,
    /// An error code (`invalid`, `not_found`, `not_allowed`, `limit`, `deadlock`, ...) when not ok.
    pub code: Option<String>,
    pub text: String,
    pub data: Value,
}

crate::object_only!(Budget, SessionLimits, TreeLimits, FileCheck, NativeTool, AgentSetup, TurnResult, CheckResult, Spawn, AgentMessage, Ping);
crate::object_only!(ValidationCheck, Validation, BoardOp, SwarmNotice, CloseRequest, CoordReply);
