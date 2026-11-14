//! The workspace provider registry (M4 §1.12): `PROVIDER_OF` picks the provider, `hello`
//! advertises each provider's probe, and a job naming a provider this node lacks fails cleanly.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use alethio_node::launch::HarnessPaths;
use alethio_node::outbox::Store;
use alethio_node::supervisor::{Config, Policy, Start, Supervisor};
use alethio_node::workspace::provider::{Launch, LaunchCmd, PeerGroup, PrepareReq, Providers, WorkspaceProvider, WsError};
use alethio_node::workspace::{Prepared, TurnEnd};
use alethio_protocol::*;
use common::{FakeCp, fake_harness_dir, node_bin, temp_dir};

struct Named(WorkspaceProviderId);

impl WorkspaceProvider for Named {
    fn id(&self) -> WorkspaceProviderId {
        self.0
    }
    fn probe(&self) -> WorkspaceInfo {
        WorkspaceInfo { provider: self.0, ready: false, detail: Some("test".into()) }
    }
    fn prepare(&self, _req: &PrepareReq) -> Result<Prepared, WsError> {
        Err(WsError::Unimplemented)
    }
    fn launch(&self, _prepared: &Prepared, cmd: LaunchCmd) -> Launch {
        Launch { cmd, group: PeerGroup::OwnPgid }
    }
    fn checkpoint(&self, _store: &Store, _end: TurnEnd) -> Result<Option<Checkpoint>, WsError> {
        Ok(None)
    }
    fn discard(&self, _prepared: &Prepared) -> Result<(), WsError> {
        Ok(())
    }
}

fn node() -> NodeId {
    NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()
}

fn session() -> SessionId {
    SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
}

fn every_ref() -> Vec<(RepoRef, &'static str)> {
    let n = node();
    vec![
        (RepoRef::NodeLocal { node: n.clone(), name: "scratch".into() }, "git-worktree"),
        (RepoRef::SessionFork { node: n.clone(), parent: session() }, "git-worktree"),
        (RepoRef::SessionShare { node: n.clone(), parent: session() }, "git-worktree"),
        (RepoRef::Remote { repo: RepoName::parse("app").unwrap(), base: RepoBase::Ref(GitRef::parse("refs/heads/main").unwrap()) }, "repo"),
        (RepoRef::Container { node: n.clone(), name: "scratch".into() }, "container"),
        (RepoRef::Dolt { node: n, db: DoltDb::parse("inventory").unwrap() }, "dolt"),
    ]
}

fn id_str(id: WorkspaceProviderId) -> String {
    serde_json::to_value(id).unwrap().as_str().unwrap().to_string()
}

#[test]
fn repo_ref_maps_to_its_provider_by_provider_of() {
    let all = Providers::new([WorkspaceProviderId::GitWorktree, WorkspaceProviderId::Repo, WorkspaceProviderId::Container, WorkspaceProviderId::Dolt].map(|id| Arc::new(Named(id)) as Arc<dyn WorkspaceProvider>));
    for (r, want) in every_ref() {
        assert_eq!(id_str(all.for_ref(&r).unwrap().id()), want, "{r:?}");
    }
    let only_git = Providers::new([Arc::new(Named(WorkspaceProviderId::GitWorktree)) as Arc<dyn WorkspaceProvider>]);
    for (r, want) in every_ref() {
        match want {
            "git-worktree" => assert!(only_git.for_ref(&r).is_ok()),
            other => assert_eq!(only_git.for_ref(&r).err(), Some(WsError::UnknownProvider(other.into()))),
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unknown_provider_in_a_job_is_a_failed_status_not_a_panic() {
    let dir = temp_dir("providers-unknown");
    let node = node();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let paths = HarnessPaths { node_bin: node_bin(), harness_dir: fake_harness_dir(&dir), claude_bin: "/bin/false".into() };
    let local = common::local(&dir, &store).await;
    let sup = Supervisor::new(store.clone(), Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser, local });
    let s = session();
    let repo = RepoRef::Dolt { node, db: DoltDb::parse("inventory").unwrap() };
    let start = Start { prompt: "hi".into(), harness: HarnessId::parse("claude-code").unwrap(), model: "deepseek-flash".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent: None, source: ModelSource::Gateway };
    let report = sup.start(s.clone(), start).unwrap().unwrap().await.expect("the session task did not panic");
    assert_eq!(report.state, "failed");
    let events = store.events(&s).unwrap();
    let last = events.last().unwrap();
    let EventBody::Status(st) = &last.body else { panic!("last event is {}", last.body.type_name()) };
    assert_eq!(st.state, StatusState::Failed);
    assert_eq!(st.detail.as_deref(), Some("workspace: workspace provider dolt is not available on this node"));
    assert!(events.iter().any(|e| matches!(&e.body, EventBody::Error(x) if x.location == "workspace")));
}

#[tokio::test(flavor = "multi_thread")]
async fn hello_lists_git_worktree_ready() {
    let cp = FakeCp::start("tok-providers").await;
    let dir = temp_dir("providers-hello");
    let harness = fake_harness_dir(&dir);
    let bin = env!("CARGO_BIN_EXE_alethio-node");
    let data = dir.join("data").display().to_string();
    let enroll = std::process::Command::new(bin)
        .args(["enroll", "--cp", &cp.url(), "--data", &data, "--work-root", &dir.join("work").display().to_string(), "--code", "ABCD-EFGH"])
        .args(["--node-bin", &node_bin().display().to_string(), "--claude-bin", "/bin/false", "--harness-dir", &harness.display().to_string()])
        .output()
        .unwrap();
    assert!(enroll.status.success(), "{}", String::from_utf8_lossy(&enroll.stderr));
    let mut serve = tokio::process::Command::new(bin).args(["serve", "--data", &data]).kill_on_drop(true).stderr(std::process::Stdio::null()).spawn().unwrap();
    let t = Instant::now();
    let hello = loop {
        if let Some(h) = cp.log.lock().unwrap().last_hello.clone() {
            break h;
        }
        assert!(t.elapsed() < Duration::from_secs(30), "no hello");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let _ = serve.kill().await;
    let workspaces = hello["capabilities"]["workspaces"].as_array().expect("hello names workspaces");
    let git = workspaces.iter().find(|w| w["provider"] == "git-worktree").expect("git-worktree advertised");
    assert_eq!(git["ready"], true);
    let parsed: NodeCapabilities = serde_json::from_value(hello["capabilities"].clone()).unwrap();
    assert!(parsed.workspaces.unwrap().iter().any(|w| w.provider == WorkspaceProviderId::GitWorktree && w.ready));
}
