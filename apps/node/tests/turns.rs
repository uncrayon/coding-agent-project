//! Multi-turn sessions in a tree (M3 §1.12) against the scripted ACP agent: one harness process
//! and one token across turns, `result` then `status idle` at each turn end, and the session's
//! end only on a `close` job.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use alethio_node::launch::HarnessPaths;
use alethio_node::outbox::Store;
use alethio_node::supervisor::{Config, Policy, Start, Supervisor};
use alethio_protocol::*;
use common::{fake_harness_dir, node_bin, temp_dir};

struct Rig {
    sup: Arc<Supervisor>,
    store: Arc<Store>,
    node: NodeId,
}

async fn rig(name: &str) -> Rig {
    let dir = temp_dir(name);
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let paths = HarnessPaths { node_bin: node_bin(), harness_dir: fake_harness_dir(&dir), claude_bin: "/bin/false".into() };
    let local = common::local(&dir, &store).await;
    let cfg = Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser, local };
    Rig { sup: Supervisor::new(store.clone(), cfg), store, node }
}

fn setup(session: &SessionId) -> AgentSetup {
    AgentSetup {
        required_api_lease: None,
        root: session.clone(),
        parent: None,
        name: AgentName::parse("root").unwrap(),
        depth: 0,
        profile: None,
        role: None,
        skills: None,
        brief_md: None,
        checks: vec![],
        limits: SessionLimits::default(),
        floor: ApprovalFloor::Escalation,
        deny: vec![],
        tools: vec![],
    }
}

impl Rig {
    fn start(&self, prompt: &str) -> SessionId {
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let repo = RepoRef::NodeLocal { node: self.node.clone(), name: "scratch".into() };
        let start = Start { prompt: prompt.into(), harness: HarnessId::parse("claude-code").unwrap(), model: "deepseek-flash".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent: Some(setup(&session)), source: ModelSource::Gateway };
        self.sup.start(session.clone(), start).unwrap().unwrap();
        session
    }

    fn statuses(&self, s: &SessionId) -> Vec<(StatusState, Option<u64>)> {
        self.store.events(s).unwrap().into_iter().filter_map(|e| if let EventBody::Status(st) = e.body { Some((st.state, st.turn)) } else { None }).collect()
    }

    async fn until(&self, s: &SessionId, what: &str, ok: impl Fn(&[(StatusState, Option<u64>)]) -> bool) {
        let t = Instant::now();
        while !ok(&self.statuses(s)) {
            assert!(t.elapsed() < Duration::from_secs(20), "{what}: {:?}", self.statuses(s));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn results(&self, s: &SessionId) -> Vec<TurnResult> {
        self.store.events(s).unwrap().into_iter().filter_map(|e| if let EventBody::Result(r) = e.body { Some(r) } else { None }).collect()
    }

    async fn job(&self, s: &SessionId, job: Job) -> JobResult {
        self.sup.handle_job(s.clone(), job).await
    }
}

#[tokio::test]
async fn two_prompts_run_on_one_process_and_close_ends_the_session_done() {
    let r = rig("turns-two").await;
    let s = r.start("noperm first");
    r.until(&s, "idle after turn 1", |st| st.contains(&(StatusState::Idle, Some(1)))).await;
    let types: Vec<&str> = r.store.events(&s).unwrap().iter().map(|e| e.body.type_name()).collect();
    let (result_at, idle_at) = (types.iter().rposition(|t| *t == "result").unwrap(), types.iter().rposition(|t| *t == "status").unwrap());
    assert!(result_at < idle_at, "result before status idle: {types:?}");
    assert_eq!(r.job(&s, Job::Prompt { text: "noperm second".into(), turn: 2 }).await, JobResult::Ok);
    r.until(&s, "idle after turn 2", |st| st.contains(&(StatusState::Idle, Some(2)))).await;
    let results = r.results(&s);
    assert_eq!(results.iter().map(|x| x.turn).collect::<Vec<_>>(), vec![1, 2]);
    assert!(results[1].text.contains("heard: noperm second") && !results[1].text.contains("first"), "result is this turn's answer only: {:?}", results[1].text);
    let pid = |t: &str| t.split_whitespace().nth(1).unwrap().to_string();
    assert_eq!(pid(&results[0].text), pid(&results[1].text), "one harness process across turns");
    assert_eq!(r.job(&s, Job::Close { reason: CloseReason::Accepted }).await, JobResult::Ok);
    r.until(&s, "terminal done", |st| st.last().is_some_and(|x| x.0 == StatusState::Done)).await;
    assert_eq!(r.job(&s, Job::Close { reason: CloseReason::Accepted }).await, JobResult::Ok, "a repeated close is ok");
}

#[tokio::test]
async fn an_old_prompt_is_a_noop_and_a_prompt_while_running_is_refused() {
    let r = rig("turns-mismatch").await;
    let s = r.start("noperm slow first");
    r.until(&s, "running", |st| st.contains(&(StatusState::Running, Some(1)))).await;
    assert!(matches!(r.job(&s, Job::Prompt { text: "noperm x".into(), turn: 2 }).await, JobResult::Failed { .. }), "prompt while running");
    r.until(&s, "idle 1", |st| st.contains(&(StatusState::Idle, Some(1)))).await;
    assert_eq!(r.job(&s, Job::Prompt { text: "noperm again".into(), turn: 1 }).await, JobResult::Ok, "redelivered turn 1");
    assert!(matches!(r.job(&s, Job::Prompt { text: "noperm skip".into(), turn: 3 }).await, JobResult::Failed { .. }), "turn 3 after 1");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(r.results(&s).len(), 1, "neither started a turn");
    assert_eq!(r.job(&s, Job::Close { reason: CloseReason::Killed }).await, JobResult::Ok);
    r.until(&s, "terminal cancelled", |st| st.last().is_some_and(|x| x.0 == StatusState::Cancelled)).await;
}

#[tokio::test]
async fn close_while_running_cancels_the_turn_then_ends_cancelled() {
    let r = rig("turns-close-running").await;
    let s = r.start("create hello.txt containing hi");
    let t = Instant::now();
    while !r.store.events(&s).unwrap().iter().any(|e| e.body.type_name() == "approval_request") {
        assert!(t.elapsed() < Duration::from_secs(20), "no approval request");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(r.job(&s, Job::Close { reason: CloseReason::Killed }).await, JobResult::Ok);
    r.until(&s, "terminal cancelled", |st| st.last().is_some_and(|x| x.0 == StatusState::Cancelled)).await;
    assert_eq!(r.results(&s).len(), 1, "the cancelled turn still reports its result");
}

#[tokio::test]
async fn a_start_over_the_live_cap_fails_node_busy() {
    let r = rig("turns-busy").await;
    r.sup.set_max_live(1);
    let a = r.start("noperm a");
    let b = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let repo = RepoRef::NodeLocal { node: r.node.clone(), name: "scratch".into() };
    let start = Start { prompt: "noperm b".into(), harness: HarnessId::parse("claude-code").unwrap(), model: "deepseek-flash".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent: Some(setup(&b)), source: ModelSource::Gateway };
    assert!(r.sup.start(b.clone(), start).unwrap().is_none());
    let last = r.store.events(&b).unwrap().into_iter().filter_map(|e| if let EventBody::Status(st) = e.body { Some(st) } else { None }).last().unwrap();
    assert_eq!((last.state, last.detail.as_deref()), (StatusState::Failed, Some("node_busy")));
    r.until(&a, "a idles", |st| st.contains(&(StatusState::Idle, Some(1)))).await;
    r.job(&a, Job::Close { reason: CloseReason::Done }).await;
}
