//! A supervisor whose launches read `any_on` from a `LoginsOn` stub and take the real profile
//! when it is on (M5.2 §1.9), running the scripted fake agent as Claude Code. Off macOS the rig
//! has no sandbox, as `serve` has none there.
#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use alethio_node::launch::HarnessPaths;
use alethio_node::outbox::Store;
#[cfg(target_os = "macos")]
use alethio_node::process::sandbox::{NodeDirs, Sandbox, SandboxData};
use alethio_node::supervisor::{Config, Confine, Policy, Start, Supervisor, TurnReport};
use alethio_protocol::*;

use super::seams::LoginsOn;

pub struct Rig {
    pub dir: PathBuf,
    pub sup: Arc<Supervisor>,
    pub store: Arc<Store>,
    pub node: NodeId,
    pub logins: Arc<LoginsOn>,
    #[cfg(target_os = "macos")]
    pub sandbox: Arc<Sandbox>,
    pub local: alethio_node::supervisor::Local,
}

pub async fn rig(name: &str, on: bool) -> Rig {
    let (dir, node) = fresh(name);
    rig_in(dir, node, on).await
}

/// A rig whose `Sandbox` `edit` changes before the supervisor takes it.
#[cfg(target_os = "macos")]
pub async fn rig_with(name: &str, on: bool, edit: impl FnOnce(&mut Sandbox)) -> Rig {
    let (dir, node) = fresh(name);
    build(dir, node, on, edit).await
}

/// A rig on `dir` as `node`, as a node restarted on the same data dir would be.
pub async fn rig_in(dir: PathBuf, node: NodeId, on: bool) -> Rig {
    #[cfg(target_os = "macos")]
    return build(dir, node, on, |_| {}).await;
    #[cfg(not(target_os = "macos"))]
    return build(dir, node, on).await;
}

fn fresh(name: &str) -> (PathBuf, NodeId) {
    let dir = std::fs::canonicalize(super::temp_dir(name)).unwrap();
    (dir, NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap())
}

async fn build(dir: PathBuf, node: NodeId, on: bool, #[cfg(target_os = "macos")] edit: impl FnOnce(&mut Sandbox)) -> Rig {
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let paths = HarnessPaths { node_bin: super::node_bin(), harness_dir: super::fake_harness_dir(&dir), claude_bin: "/bin/false".into() };
    let local = super::local(&dir, &store).await;
    let (data, work) = (dir.join("data"), dir.join("work"));
    std::fs::create_dir_all(&data).unwrap();
    #[cfg(target_os = "macos")]
    let sandbox = {
        let sandbox_data = SandboxData::bundled();
        let node_dirs = NodeDirs::from_env(&sandbox_data, &data, &work, &paths.harness_dir, None).unwrap();
        let mut sandbox = Sandbox::new(sandbox_data, node_dirs, PathBuf::from(env!("CARGO_BIN_EXE_alethio-node")));
        edit(&mut sandbox);
        Arc::new(sandbox)
    };
    let logins = LoginsOn::new(on);
    let cfg = Config { data_dir: data, work_root: work, paths, policy: Policy::AskUser, local: local.clone() };
    let sup = Supervisor::new(store.clone(), cfg);
    #[cfg(target_os = "macos")]
    let confined = Ok(sandbox.clone());
    #[cfg(not(target_os = "macos"))]
    let confined = Err("no sandbox on this OS".into());
    sup.set_confine(Confine { logins: logins.clone(), sandbox: confined, no_sandbox: false, env_capture: Some(dir.join("env")) });
    Rig {
        dir,
        sup,
        store,
        node,
        logins,
        #[cfg(target_os = "macos")]
        sandbox,
        local,
    }
}

pub fn start(prompt: &str, repo: RepoRef) -> Start {
    Start {
        prompt: prompt.into(),
        harness: HarnessId::parse("claude-code").unwrap(),
        model: "deepseek-flash".into(),
        effort: None,
        repo,
        registry: RegistrySnapshot::empty(),
        agent: None,
        source: ModelSource::Gateway,
    }
}

impl Rig {
    pub fn scratch(&self) -> RepoRef {
        RepoRef::NodeLocal { node: self.node.clone(), name: "scratch".into() }
    }

    pub fn launch(&self, s: Start) -> (SessionId, tokio::task::JoinHandle<TurnReport>) {
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let h = self.sup.start(session.clone(), s).unwrap().unwrap();
        (session, h)
    }

    pub fn ulid(session: &SessionId) -> &str {
        &session.as_str()["session:".len()..]
    }

    /// The session's last `status` once it is terminal.
    pub fn last_status(&self, session: &SessionId) -> StatusChange {
        self.store
            .events(session)
            .unwrap()
            .into_iter()
            .rev()
            .find_map(|e| match e.body {
                EventBody::Status(s) => Some(s),
                _ => None,
            })
            .expect("a status")
    }

    pub fn errors(&self, session: &SessionId) -> Vec<String> {
        self.store
            .events(session)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e.body {
                EventBody::Error(x) => Some(format!("{}: {}", x.location, x.message)),
                _ => None,
            })
            .collect()
    }

    /// The harness's group leader (the guard) once it is recorded.
    pub async fn guard_pid(&self, session: &SessionId) -> i32 {
        let t = Instant::now();
        loop {
            if let Some(pgid) = self.store.session(session).unwrap().and_then(|r| r.adapter_pgid) {
                return pgid as i32;
            }
            assert!(t.elapsed() < Duration::from_secs(20), "no harness group for {session}: {:?}", self.errors(session));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// The env the env-capture leaf recorded for the session, as sorted `NAME=value` lines.
    pub fn captured_env(&self, session: &SessionId) -> Vec<String> {
        let raw = std::fs::read(self.dir.join("env").join(format!("{}.env", Rig::ulid(session)))).unwrap();
        let mut env: Vec<String> = raw.split(|b| *b == 0).filter(|e| !e.is_empty()).map(|e| String::from_utf8_lossy(e).into_owned()).collect();
        env.sort();
        env
    }
}

/// `ps -o command=` of `pid`, unsandboxed.
pub fn argv(pid: i32) -> String {
    let out = std::process::Command::new("/bin/ps").args(["-ww", "-o", "command=", "-p", &pid.to_string()]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// The pids whose parent is `pid`.
pub fn children(pid: i32) -> Vec<i32> {
    let out = std::process::Command::new("/usr/bin/pgrep").args(["-P", &pid.to_string()]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).collect()
}
