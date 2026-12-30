//! The supervisor against a scripted ACP agent (tests/fixtures/fake-agent.mjs): approvals
//! gate the write, reject and cancel end the turn, and every update lands in the outbox.

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use alethio_node::launch::HarnessPaths;
use alethio_node::outbox::Store;
use alethio_node::supervisor::{Config, Policy, Start, Supervisor};
use alethio_node::workspace::provider::{Launch, LaunchCmd, PrepareReq, WorkspaceProvider, WsError};
use alethio_node::workspace::{Prepared, TurnEnd};
use alethio_protocol::*;
use common::{fake_harness_dir, node_bin, temp_dir};

pub struct Rig {
    pub dir: PathBuf,
    pub sup: Arc<Supervisor>,
    pub store: Arc<Store>,
    pub node: NodeId,
}

async fn rig(name: &str) -> Rig {
    let dir = temp_dir(name);
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let paths = HarnessPaths { node_bin: node_bin(), harness_dir: fake_harness_dir(&dir), claude_bin: "/bin/false".into() };
    let local = common::local(&dir, &store).await;
    let cfg = Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser, local };
    Rig { sup: Supervisor::new(store.clone(), cfg), store, node, dir }
}

fn start(prompt: &str, harness: &str, repo: RepoRef) -> Start {
    Start { prompt: prompt.into(), harness: HarnessId::parse(harness).unwrap(), model: "deepseek-flash".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent: None, source: ModelSource::Gateway }
}

impl Rig {
    fn start(&self) -> (SessionId, tokio::task::JoinHandle<alethio_node::supervisor::TurnReport>) {
        self.start_as("claude-code")
    }

    fn start_as(&self, harness: &str) -> (SessionId, tokio::task::JoinHandle<alethio_node::supervisor::TurnReport>) {
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let repo = RepoRef::NodeLocal { node: self.node.clone(), name: "scratch".into() };
        let h = self.sup.start(session.clone(), start("create hello.txt containing hi", harness, repo));
        (session, h.unwrap().unwrap())
    }

    async fn wait_for(&self, session: &SessionId, ty: &str) -> NodeEvent {
        let t = Instant::now();
        loop {
            if let Some(e) = self.store.events(session).unwrap().into_iter().find(|e| e.body.type_name() == ty) {
                return e;
            }
            assert!(t.elapsed() < Duration::from_secs(20), "no {ty} event");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn worktree(&self, session: &SessionId) -> PathBuf {
        self.dir.join("work/worktrees").join(&session.as_str()[8..])
    }

    async fn decide(&self, session: &SessionId, request_id: RequestId, option: &str) -> JobResult {
        let decision = ApprovalDecision { request_id, outcome: ApprovalOutcome::Selected, option_id: option.into() };
        self.sup.handle_job(session.clone(), Job::ApprovalDecision { decision }).await
    }
}

fn request_id(e: &NodeEvent) -> RequestId {
    let EventBody::ApprovalRequest(r) = &e.body else { panic!("not an approval request") };
    r.request_id.clone()
}

fn types(store: &Store, s: &SessionId) -> Vec<&'static str> {
    store.events(s).unwrap().iter().map(|e| e.body.type_name()).collect()
}

fn last_status(store: &Store, s: &SessionId) -> StatusChange {
    let events = store.events(s).unwrap();
    let EventBody::Status(st) = &events.last().unwrap().body else { panic!("last event is not a status") };
    st.clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn selected_project_instructions_distinguish_original_branch_from_working_copy() {
    let r = rig("sup-project-branches").await;
    let selected = r.dir.join("work/selected-projects");
    std::fs::create_dir_all(&selected).unwrap();
    std::fs::write(selected.join("scratch.json"), serde_json::to_vec(&serde_json::json!({
        "source": "/projects/name-that-llm",
        "status": "## main...origin/main\n M README.md\n?? notes.txt",
        "source_head": "original-source-commit",
        "source_branch": "main",
        "source_root": "/projects"
    })).unwrap()).unwrap();
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let repo = RepoRef::NodeLocal { node: r.node.clone(), name: "scratch".into() };
    let mut input = start("noperm check project status", "claude-code", repo);
    input.agent = Some(AgentSetup {
        required_api_lease: None,
        root: session.clone(), parent: None, name: AgentName::parse("root").unwrap(), depth: 0,
        profile: None, role: None, skills: None, brief_md: None, checks: vec![],
        limits: SessionLimits::default(), floor: ApprovalFloor::Escalation, deny: vec![], tools: vec![],
    });
    let task = r.sup.start(session.clone(), input).unwrap().unwrap();
    r.wait_for(&session, "result").await;
    assert_eq!(r.sup.handle_job(session.clone(), Job::Close { reason: CloseReason::Done }).await, JobResult::Ok);
    task.await.unwrap();
    assert_eq!(last_status(&r.store, &session).state, StatusState::Done);
    let instructions = std::fs::read_to_string(r.worktree(&session).join("CLAUDE.md")).unwrap();
    for expected in [
        "\"source_branch\": \"main\"",
        " M README.md",
        "Project branch",
        "Alethio working copy branch",
        "did not move, switch, commit or push",
        "I made no additional commits",
    ] {
        assert!(instructions.contains(expected), "missing {expected:?} in compiled instructions: {instructions}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn selected_project_facts_follow_cross_harness_forks_after_parents_end() {
    let r = rig("sup-project-fork-context").await;
    let codex = r.dir.join("harness/codex/node_modules/@agentclientprotocol/codex-acp");
    std::fs::create_dir_all(codex.join("dist")).unwrap();
    let fake = include_str!("fixtures/fake-agent.mjs").replace("if (text.includes('noperm'))", "if (text.startsWith('/rename ') || text.includes('noperm'))");
    std::fs::write(codex.join("dist/index.js"), fake).unwrap();
    std::fs::write(codex.join("package.json"), r#"{"version":"0.0.0-fake","type":"module"}"#).unwrap();
    let selected = r.dir.join("work/selected-projects");
    std::fs::create_dir_all(&selected).unwrap();
    let source = serde_json::json!({
        "source": "/unavailable-original/name-that-llm",
        "status": "## main...origin/main [ahead 2]\n M README.md\n?? notes.txt",
        "source_head": "original-source-commit",
        "source_branch": "main",
        "source_root": "/unavailable-original"
    });
    std::fs::write(selected.join("scratch.json"), serde_json::to_vec(&source).unwrap()).unwrap();
    std::fs::write(selected.join("unrelated.json"), serde_json::to_vec(&serde_json::json!({
        "source": "/other-project", "status": "## unrelated", "source_branch": "unrelated"
    })).unwrap()).unwrap();
    let root = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let mut parent: Option<SessionId> = None;
    for (depth, (harness, instructions)) in [("codex", "AGENTS.md"), ("claude-code", "CLAUDE.md"), ("codex", "AGENTS.md")].into_iter().enumerate() {
        let session = if depth == 0 { root.clone() } else { SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap() };
        let repo = match &parent {
            None => RepoRef::NodeLocal { node: r.node.clone(), name: "scratch".into() },
            Some(parent) => RepoRef::SessionFork { node: r.node.clone(), parent: parent.clone() },
        };
        let mut input = start("noperm check project status", harness, repo);
        input.agent = Some(AgentSetup {
            required_api_lease: None,
            root: root.clone(), parent: parent.clone(), name: AgentName::parse(format!("agent-{depth}")).unwrap(), depth: depth as u64,
            profile: None, role: None, skills: None, brief_md: None, checks: vec![],
            limits: SessionLimits::default(), floor: ApprovalFloor::Escalation, deny: vec![], tools: vec![],
        });
        let task = r.sup.start(session.clone(), input).unwrap().unwrap();
        r.wait_for(&session, "result").await;
        assert_eq!(r.sup.handle_job(session.clone(), Job::Close { reason: CloseReason::Done }).await, JobResult::Ok);
        task.await.unwrap();
        assert_eq!(last_status(&r.store, &session).state, StatusState::Done);
        let text = std::fs::read_to_string(r.worktree(&session).join(instructions)).unwrap();
        let recorded = text.split_once("```json\n").expect("source facts in this harness's own instructions").1.split_once("\n```").unwrap().0;
        assert_eq!(serde_json::from_str::<serde_json::Value>(recorded).unwrap(), source);
        assert!(text.contains("Do not search application data, other sessions, or the original source folder"));
        assert!(text.contains("Alethio working copy branch"));
        assert!(text.contains("no pending push at capture time; this is not verification of the current remote"));
        assert!(text.contains("If the recorded status or tracking information is missing, pending-push status is unknown"));
        assert!(text.contains("Do not fetch unless the user asks"));
        if depth == 1 {
            assert!(!r.worktree(&session).join("AGENTS.md").exists(), "the child receives fresh instructions, not its parent's generated file");
        }
        parent = Some(session);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn approval_gates_the_write_and_checkpoint_follows() {
    let r = rig("sup-allow").await;
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    assert!(!r.worktree(&s).join("hello.txt").exists(), "no file while the approval is pending");
    assert_eq!(r.decide(&s, request_id(&req), "allow").await, JobResult::Ok);
    let report = h.await.unwrap();
    assert_eq!(report.mode.as_deref(), Some("default"));
    assert_eq!(std::fs::read_to_string(r.worktree(&s).join("hello.txt")).unwrap(), "hi\n");
    let t = types(&r.store, &s);
    assert_eq!(&t[..3], ["status", "compiled", "status"]);
    assert_eq!(&t[t.len() - 2..], ["workspace", "status"]);
    for want in ["message_chunk", "tool_call", "approval_request", "tool_result", "usage"] {
        assert!(t.contains(&want), "{want} missing from {t:?}");
    }
    let st = last_status(&r.store, &s);
    assert_eq!((st.state, st.stop_reason.as_deref()), (StatusState::Done, Some("end_turn")));

    let events = r.store.events(&s).unwrap();
    let ns: Vec<u64> = events.iter().map(|e| e.node_seq.unwrap().0).collect();
    assert_eq!(ns, (1..=events.len() as u64).collect::<Vec<_>>());
    let wire = std::fs::read_to_string(r.dir.join("data/wire").join(format!("{}.jsonl", &s.as_str()[8..]))).unwrap();
    let eids: std::collections::HashSet<String> = events.iter().map(|e| e.eid.to_string()).collect();
    let mut outbound = vec![];
    for line in wire.lines() {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        if v["direction"] == "out" {
            outbound.push(v);
            continue;
        }
        assert!(eids.contains(v["eid"].as_str().unwrap()), "wire line maps to a logged eid: {line}");
    }
    let new_session = outbound.iter().find(|v| v["method"] == "session/new").expect("session/new logged");
    let servers = new_session["params"]["mcpServers"].as_array().unwrap();
    assert_eq!(servers.len(), 1, "exactly one MCP entry");
    assert_eq!((servers[0]["name"].as_str(), servers[0]["headers"][0]["value"].as_str()), (Some("alethio"), Some("<redacted>")));
    assert_eq!(new_session["params"]["_meta"]["claudeCode"]["options"]["strictMcpConfig"], true);
    let frame = format!(r#"{{"t":"events","session":"{s}","events":{}}}"#, serde_json::to_string(&events).unwrap());
    alethio_protocol::parse_node_to_cp(&frame).expect("every logged event passes the control plane's node parser and allow-list");
    assert!(r.store.session(&s).unwrap().unwrap().adapter_pgid.is_none(), "group cleared after the turn");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_wire_log_masks_a_secret_the_harness_prints_as_the_events_do() {
    let r = rig("sup-wire-redact").await;
    let secret = "wire-secret-0123456789";
    r.store.redactor.add(secret);
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let repo = RepoRef::NodeLocal { node: r.node.clone(), name: "scratch".into() };
    let h = r.sup.start(session.clone(), start(&format!("noperm {secret}"), "claude-code", repo)).unwrap().unwrap();
    h.await.unwrap();
    let answer: String = r.store.events(&session).unwrap().iter().filter_map(|e| if let EventBody::MessageChunk(c) = &e.body { Some(c.text.clone()) } else { None }).collect();
    assert!(answer.ends_with("heard: noperm <redacted:secret>"), "{answer}");
    let wire = std::fs::read_to_string(r.dir.join("data/wire").join(format!("{}.jsonl", &session.as_str()[8..]))).unwrap();
    assert!(!wire.contains(secret), "the wire log holds the secret");
    assert_eq!(wire.matches("noperm <redacted:secret>").count(), 2, "the prompt out and the answer in, both masked: {wire}");
}

#[tokio::test(flavor = "multi_thread")]
async fn reject_leaves_no_file_and_no_checkpoint() {
    let r = rig("sup-reject").await;
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    assert_eq!(r.decide(&s, request_id(&req), "reject").await, JobResult::Ok);
    h.await.unwrap();
    assert!(!r.worktree(&s).join("hello.txt").exists());
    assert!(!types(&r.store, &s).contains(&"workspace"));
    assert_eq!(last_status(&r.store, &s).state, StatusState::Done);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_while_approval_pending_ends_cancelled() {
    let r = rig("sup-cancel").await;
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    let pgid = r.store.session(&s).unwrap().unwrap().adapter_pgid.unwrap() as i32;
    assert_eq!(r.sup.handle_job(s.clone(), Job::Cancel).await, JobResult::Ok);
    h.await.unwrap();
    let st = last_status(&r.store, &s);
    assert_eq!((st.state, st.stop_reason.as_deref()), (StatusState::Cancelled, Some("cancelled")));
    assert!(!r.worktree(&s).join("hello.txt").exists());
    assert!(!alethio_node::process::is_alive(pgid), "adapter group is gone");
    assert!(matches!(r.decide(&s, request_id(&req), "allow").await, JobResult::Failed { .. }), "decision after the end is not ok");
}

#[tokio::test(flavor = "multi_thread")]
async fn unknown_request_and_unoffered_option_are_not_ok() {
    let r = rig("sup-bad").await;
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    let other = RequestId::parse(format!("apr_{}", ulid::Ulid::generate())).unwrap();
    assert!(matches!(r.decide(&s, other, "allow").await, JobResult::Failed { .. }));
    assert!(matches!(r.decide(&s, request_id(&req), "allow_always").await, JobResult::Failed { .. }));
    assert_eq!(r.decide(&s, request_id(&req), "allow").await, JobResult::Ok);
    h.await.unwrap();
    assert!(r.sup.start(s, start("again", "claude-code", RepoRef::NodeLocal { node: r.node.clone(), name: "scratch".into() })).unwrap().is_none(), "a redelivered start is a no-op");
}

#[cfg(feature = "test-auto-allow")]
mod panic {
    use super::*;

    struct Panicked {
        r: Rig,
        s: SessionId,
        req: RequestId,
        pgid: i32,
        members: Vec<i32>,
        report: alethio_node::supervisor::TurnReport,
        first_decision: JobResult,
    }

    async fn panicked(name: &str) -> Panicked {
        let r = rig(name).await;
        let (s, h) = r.start_as("test-panic");
        let req = request_id(&r.wait_for(&s, "approval_request").await);
        let pgid = r.store.session(&s).unwrap().unwrap().adapter_pgid.unwrap() as i32;
        let members: Vec<i32> = alethio_node::process::group_members(pgid).into_iter().map(|m| m.0).collect();
        assert!(members.len() >= 2, "harness group has a leader and a member before the panic: {members:?}");
        let first_decision = r.decide(&s, req.clone(), "allow").await;
        let report = tokio::time::timeout(Duration::from_secs(20), h).await.expect("supervising task ends").expect("supervising task does not panic");
        Panicked { r, s, req, pgid, members, report, first_decision }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn panic_logs_failed_and_frees_the_live_entry() {
        let p = panicked("sup-panic-failed").await;
        assert_eq!(p.report.state, "failed");
        assert!(matches!(p.first_decision, JobResult::Failed { .. }), "the decision that hit the panic is not ok");
        let st = last_status(&p.r.store, &p.s);
        assert_eq!((st.state, st.detail.as_deref()), (StatusState::Failed, Some("session task panicked")));
        let events = p.r.store.events(&p.s).unwrap();
        let error = events.iter().find_map(|e| if let EventBody::Error(x) = &e.body { Some(x) } else { None }).expect("an error event");
        assert_eq!(error.location, "supervisor");
        assert!(error.message.contains("test-panic harness got a decision"), "panic message logged: {}", error.message);
        let t = types(&p.r.store, &p.s);
        assert_eq!(&t[t.len() - 2..], ["error", "status"]);
        assert_eq!(p.r.store.session(&p.s).unwrap().unwrap().state, "failed");
        assert!(p.r.store.session(&p.s).unwrap().unwrap().adapter_pgid.is_none(), "group cleared");
        let frame = format!(r#"{{"t":"events","session":"{}","events":{}}}"#, p.s, serde_json::to_string(&events).unwrap());
        alethio_protocol::parse_node_to_cp(&frame).expect("panic events pass the control plane's parser");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn panic_kills_the_harness_group() {
        let p = panicked("sup-panic-group").await;
        let alive = || p.members.iter().copied().filter(|m| alethio_node::process::is_alive(*m)).collect::<Vec<_>>();
        let t = Instant::now();
        while !alive().is_empty() && t.elapsed() < Duration::from_secs(5) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(alive().is_empty(), "members {:?} of harness group {} outlived the panic", alive(), p.pgid);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn decision_for_a_panicked_session_is_answered_not_running() {
        let p = panicked("sup-panic-decision").await;
        let again = p.r.decide(&p.s, p.req.clone(), "allow").await;
        assert_eq!(again, JobResult::Failed { reason: "session is not running on this node".into() });
        assert_eq!(p.r.sup.handle_job(p.s.clone(), Job::Cancel).await, JobResult::Failed { reason: "session is not running on this node".into() });
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_end_of_turn_leaves_no_pending_checkpoint_to_end_the_session_twice() {
    let r = rig("sup-index-lock").await;
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    std::fs::write(r.dir.join("work/repos/scratch/.git/worktrees").join(&s.as_str()[8..]).join("index.lock"), "").unwrap();
    assert_eq!(r.decide(&s, request_id(&req), "allow").await, JobResult::Ok);
    assert_eq!(h.await.unwrap().state, "failed");
    assert!(r.store.pending_checkpoints().unwrap().is_empty());
    let before = types(&r.store, &s);
    alethio_node::supervisor::recover(&r.store, &r.dir.join("work")).unwrap();
    assert_eq!(types(&r.store, &s), before);
}

/// The git-worktree provider with a checkpoint that needs the runtime to make progress meanwhile,
/// as a slow push needs the node link and the gateway to.
struct NeedsTheRuntime(Arc<dyn WorkspaceProvider>, tokio::runtime::Handle);

impl WorkspaceProvider for NeedsTheRuntime {
    fn id(&self) -> WorkspaceProviderId {
        self.0.id()
    }
    fn probe(&self) -> WorkspaceInfo {
        self.0.probe()
    }
    fn prepare(&self, req: &PrepareReq) -> Result<Prepared, WsError> {
        self.0.prepare(req)
    }
    fn launch(&self, prepared: &Prepared, cmd: LaunchCmd) -> Launch {
        self.0.launch(prepared, cmd)
    }
    fn checkpoint(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, WsError> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.1.spawn(async move { tx.send(()) });
        rx.recv_timeout(Duration::from_secs(5)).map_err(|_| WsError::Failed("the checkpoint held the runtime".into()))?;
        self.0.checkpoint(store, end)
    }
    fn discard(&self, prepared: &Prepared) -> Result<(), WsError> {
        self.0.discard(prepared)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn the_checkpoint_runs_off_the_async_workers() {
    let r = rig("sup-blocking-checkpoint").await;
    let git = r.sup.providers().0[&WorkspaceProviderId::GitWorktree].clone();
    r.sup.add_providers(vec![Arc::new(NeedsTheRuntime(git, tokio::runtime::Handle::current()))]);
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    assert_eq!(r.decide(&s, request_id(&req), "allow").await, JobResult::Ok);
    assert_eq!(h.await.unwrap().state, "done", "{:?}", types(&r.store, &s));
}
