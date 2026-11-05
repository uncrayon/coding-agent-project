//! The supervisor against a scripted ACP agent (tests/fixtures/fake-agent.mjs): approvals
//! gate the write, reject and cancel end the turn, and every update lands in the outbox.

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use alethio_node::launch::HarnessPaths;
use alethio_node::outbox::Store;
use alethio_node::supervisor::{Config, Policy, Supervisor};
use alethio_protocol::*;
use common::{fake_harness_dir, node_bin, temp_dir};

pub struct Rig {
    pub dir: PathBuf,
    pub sup: Arc<Supervisor>,
    pub store: Arc<Store>,
    pub node: NodeId,
}

fn rig(name: &str) -> Rig {
    let dir = temp_dir(name);
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let paths = HarnessPaths { node_bin: node_bin(), harness_dir: fake_harness_dir(&dir), claude_bin: "/bin/false".into() };
    let cfg = Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser };
    Rig { sup: Supervisor::new(store.clone(), cfg), store, node, dir }
}

impl Rig {
    fn start(&self) -> (SessionId, tokio::task::JoinHandle<alethio_node::supervisor::TurnReport>) {
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let repo = RepoRef::NodeLocal { node: self.node.clone(), name: "scratch".into() };
        let h = self.sup.start(session.clone(), "create hello.txt containing hi".into(), HarnessId::parse("claude-code").unwrap(), "deepseek-flash".into(), repo);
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
async fn approval_gates_the_write_and_checkpoint_follows() {
    let r = rig("sup-allow");
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    assert!(!r.worktree(&s).join("hello.txt").exists(), "no file while the approval is pending");
    assert_eq!(r.decide(&s, request_id(&req), "allow").await, JobResult::Ok);
    let report = h.await.unwrap();
    assert_eq!(report.mode.as_deref(), Some("default"));
    assert_eq!(std::fs::read_to_string(r.worktree(&s).join("hello.txt")).unwrap(), "hi\n");
    let t = types(&r.store, &s);
    assert_eq!(&t[..2], ["status", "status"]);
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
    for line in wire.lines() {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        assert!(eids.contains(v["eid"].as_str().unwrap()), "wire line maps to a logged eid: {line}");
    }
    let frame = format!(r#"{{"t":"events","session":"{s}","events":{}}}"#, serde_json::to_string(&events).unwrap());
    alethio_protocol::parse_node_to_cp(&frame).expect("every logged event passes the control plane's node parser and allow-list");
    assert!(r.store.session(&s).unwrap().unwrap().adapter_pgid.is_none(), "group cleared after the turn");
}

#[tokio::test(flavor = "multi_thread")]
async fn reject_leaves_no_file_and_no_checkpoint() {
    let r = rig("sup-reject");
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
    let r = rig("sup-cancel");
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
    let r = rig("sup-bad");
    let (s, h) = r.start();
    let req = r.wait_for(&s, "approval_request").await;
    let other = RequestId::parse(format!("apr_{}", ulid::Ulid::generate())).unwrap();
    assert!(matches!(r.decide(&s, other, "allow").await, JobResult::Failed { .. }));
    assert!(matches!(r.decide(&s, request_id(&req), "allow_always").await, JobResult::Failed { .. }));
    assert_eq!(r.decide(&s, request_id(&req), "allow").await, JobResult::Ok);
    h.await.unwrap();
    assert!(r.sup.start(s, "again".into(), HarnessId::parse("claude-code").unwrap(), "m".into(), RepoRef::NodeLocal { node: r.node.clone(), name: "scratch".into() }).unwrap().is_none(), "a redelivered start is a no-op");
}
