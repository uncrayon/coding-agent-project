use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use ts_rs::TS;

use crate::event::*;
use crate::ids::*;

/// `{ ok: true }` or `{ ok: false, reason }`.
#[derive(Clone, Debug, PartialEq)]
pub enum JobResult {
    Ok,
    Failed { reason: String },
}

#[derive(Serialize, Deserialize)]
struct JobResultWire {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

impl Serialize for JobResult {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Ok => JobResultWire { ok: true, reason: None },
            Self::Failed { reason } => JobResultWire { ok: false, reason: Some(reason.clone()) },
        }
        .serialize(s)
    }
}

impl<'de> Deserialize<'de> for JobResult {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let map = serde_json::Map::<String, serde_json::Value>::deserialize(d)?;
        match serde_json::from_value::<JobResultWire>(serde_json::Value::Object(map)).map_err(D::Error::custom)? {
            JobResultWire { ok: true, .. } => Ok(Self::Ok),
            JobResultWire { ok: false, reason: Some(reason) } => Ok(Self::Failed { reason }),
            JobResultWire { ok: false, reason: None } => Err(D::Error::custom("job_ack ok:false needs a reason")),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum NodeToCp {
    Hello {
        #[ts(type = "number")]
        protocol: u64,
        node: NodeId,
        name: String,
        version: String,
        capabilities: NodeCapabilities,
        #[ts(type = "number")]
        pending_events: u64,
    },
    /// M5: the whole capability set, replacing the hello's. Sent only after a welcome with
    /// `capability_updates: true`.
    Capabilities { capabilities: NodeCapabilities },
    /// At most 256 events and 1 MiB.
    Events { session: SessionId, events: Vec<NodeEvent> },
    JobAck {
        session: SessionId,
        seq: Seq,
        #[ts(type = "{ ok: true } | { ok: false, reason: string }")]
        result: JobResult,
    },
    /// A native tool call from a harness, forwarded by the hub (M3). Idempotent by `call`.
    /// `fork` is set by the node for a repo-backed spawner's cross-node fork, never by the model.
    Coord {
        call: HubCallId,
        session: SessionId,
        tool: String,
        args: serde_json::Value,
        #[serde(default)]
        fork: Option<ForkRef>,
    },
    /// Ask for more of a tree's budget; report what this node holds and has spent (§1.13 (f)).
    BudgetLease { root: SessionId, want: LeaseAmount, held: LeaseAmount, spent: LeaseAmount },
    /// M5.2: the node's answer to one `SetLogin`, matched by `call`.
    SetLoginResult { call: LoginCallId, outcome: SetLoginOutcome },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum SetLoginOutcome {
    /// `revoke_failed`: a sign-out deleted the grant but its revocation failed or was not
    /// proven; the phone shows the provider's `revoke_failed` label. Absent is false.
    Ok {
        #[serde(default)]
        revoke_failed: bool,
    },
    Refused { why: crate::api::LoginRefusal },
}

/// Phase 2 adds `On { notice }` and `Off` for the Claude switch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum LoginAction {
    SignOut,
    /// `Logins::check` on the node.
    Check,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ForkRef {
    pub repo: RepoName,
    pub base: Sha1,
}

/// Tokens and nano-USD of a tree's budget lease.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct LeaseAmount {
    #[ts(type = "number")]
    pub tokens: u64,
    #[ts(type = "number")]
    pub nanousd: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct BudgetLease {
    pub grant: LeaseAmount,
    /// This node's granted amount less funds it has returned, including spent funds.
    pub total_granted: LeaseAmount,
    pub lease_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum MovedReason {
    Handoff,
    Force,
    Replica,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct AckEntry {
    pub eid: EventId,
    pub seq: Seq,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "reason", rename_all = "snake_case")]
#[ts(export)]
pub enum RejectReason {
    Gap { expected_node_seq: NodeSeq },
    Forbidden { eid: Option<EventId> },
    EidConflict { eid: Option<EventId> },
    TooLarge { eid: Option<EventId> },
    Malformed { eid: Option<EventId> },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum Job {
    StartSession {
        prompt: String,
        harness: HarnessId,
        model: String,
        /// Null is the harness's default.
        effort: Option<Effort>,
        repo: RepoRef,
        /// The registry as it was when the session was created.
        registry: crate::registry::RegistrySnapshot,
        /// Present only for a node whose hello names `agents`; absent runs the M2 one-turn path.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        agent: Option<crate::agents::AgentSetup>,
        /// M5.2: sent only for a login source, and only to a node whose hello names `logins`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        source: Option<ModelSource>,
    },
    ApprovalDecision { decision: ApprovalDecision },
    Cancel,
    /// A follow-up turn on the live ACP session.
    Prompt {
        text: String,
        #[ts(type = "number")]
        turn: u64,
    },
    /// End the session: tear down, checkpoint, terminal status.
    Close { reason: crate::agents::CloseReason },
    /// Push trunk's `commit` to the GitHub mirror; only to a node whose hello names `mirror`.
    MirrorPush {
        repo: RepoName,
        url: String,
        #[serde(rename = "ref")]
        git_ref: GitRef,
        commit: Sha1,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum CpToNode {
    Welcome {
        #[ts(type = "number")]
        protocol: u64,
        node: NodeId,
        #[serde(deserialize_with = "rfc3339")]
        server_time: String,
        /// Sent to a node whose hello names feature `endpoints`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        cp: Option<CpId>,
        /// The user's other deployments, public URLs only.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        endpoints: Option<Vec<crate::replication::CpEndpoint>>,
        /// M5: sent to a node whose hello names feature `capabilities`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        capability_updates: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        budget_leases: Option<bool>,
    },
    Ack { session: SessionId, acks: Vec<AckEntry> },
    Reject {
        session: SessionId,
        #[serde(flatten)]
        reason: RejectReason,
    },
    Job { session: SessionId, seq: Seq, eid: EventId, body: Job },
    CoordReply { call: HubCallId, reply: crate::agents::CoordReply },
    /// Then close 4409: reconnect to `to`.
    Moved {
        to: CpId,
        reason: MovedReason,
        /// `to`'s public URL, for a node that has not yet been welcomed with it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        url: Option<String>,
    },
    /// Only to a node whose hello names feature `leases`.
    BudgetGrant { root: SessionId, lease: BudgetLease },
    /// M5.2, node-level (no session, no seq): the phone signs out of ChatGPT or asks for a Check.
    /// Sent only to a node whose hello names `logins`.
    SetLogin { call: LoginCallId, provider: LoginProvider, action: LoginAction },
    /// M5.2: the providers turned off remotely. Replaces the last list. Sent after every welcome
    /// and on change. It can only narrow the login policy.
    LoginsOff { providers: Vec<LoginProvider> },
}

pub const PROTOCOL_VERSION: u64 = 1;
pub const MAX_FRAME_BYTES: usize = 1 << 20;
pub const MAX_EVENT_BYTES: usize = 256 << 10;
pub const MAX_BATCH_EVENTS: usize = 256;

/// The event types a node may write (§1.4). Everything else, `unknown` included, is forbidden.
pub fn node_may_write(body: &EventBody) -> bool {
    match body {
        EventBody::Status(s) => s.state != StatusState::Queued,
        EventBody::MessageChunk(_)
        | EventBody::ToolCall(_)
        | EventBody::ToolResult(_)
        | EventBody::Usage(_)
        | EventBody::ApprovalRequest(_)
        | EventBody::Workspace(_)
        | EventBody::HarnessUpdate(_)
        | EventBody::Error(_)
        | EventBody::ModelCall(_)
        | EventBody::McpCall(_)
        | EventBody::Compiled(_)
        | EventBody::Result(_) => true,
        EventBody::Spawn(_)
        | EventBody::AgentMessage(_)
        | EventBody::Ping(_)
        | EventBody::Validation(_)
        | EventBody::Board(_)
        | EventBody::Swarm(_)
        | EventBody::CloseRequest(_)
        | EventBody::Epoch(_)
        | EventBody::Prompt(_)
        | EventBody::CancelRequest(_)
        | EventBody::Approval(_)
        | EventBody::Placement(_)
        | EventBody::Unknown(_) => false,
    }
}

/// The context-free half of the node allow-list. The control plane still checks that the
/// node owns the session, that the `eid` prefix is the authenticated node, and the harness.
pub fn check_node_event(e: &NodeEvent) -> Result<(), String> {
    if !node_may_write(&e.body) {
        return Err(format!("node may not write {}", e.body.type_name()));
    }
    if !matches!(e.actor, Actor::Agent { .. } | Actor::Node { .. }) {
        return Err("node events need actor agent or node".into());
    }
    match (e.eid.origin(), &e.actor) {
        (EventOrigin::ControlPlane, _) => return Err("node eid with cp prefix".into()),
        (EventOrigin::Node(origin), Actor::Node { node }) if origin != node.as_str() => {
            return Err("actor node differs from eid origin".into());
        }
        _ => {}
    }
    if e.node_seq.is_none() {
        return Err("node events need node_seq".into());
    }
    Ok(())
}

crate::object_only!(NodeToCp, AckEntry, RejectReason, Job, CpToNode, ForkRef, LeaseAmount, BudgetLease, SetLoginOutcome, LoginAction);
