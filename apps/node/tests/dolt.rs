//! The `dolt` provider (M4 §1.7) with the binary copied out of the pinned `dolthub/dolt` image:
//! the SHA-256 gate, the host binary on the session's `PATH` with no Docker at run time, Dolt
//! commits with trailers on `alethio/<ulid>`, and the commit visible to an independent `dolt`.
//! Needs Docker and the pinned image: `cargo test -p alethio-node --features docker --test dolt`.
#![cfg(target_os = "linux")]

mod common;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use alethio_node::outbox::{SessionRow, Store};
use alethio_node::workspace::TurnEnd;
use alethio_node::workspace::container::docker_bin;
use alethio_node::workspace::dolt::{DoltProvider, install};
use alethio_node::workspace::provider::{LaunchCmd, PrepareReq, WorkspaceProvider};
use alethio_protocol::*;
use common::temp_dir;

fn image() -> String {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../scripts/e2e/images.json")).unwrap();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
    v["images"].as_array().unwrap().iter().find(|i| i["id"] == "dolt").unwrap()["ref"].as_str().unwrap().to_string()
}

fn docker(args: &[&str]) -> (bool, String) {
    let out = std::process::Command::new(docker_bin()).args(args).output().unwrap();
    (out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout).trim(), String::from_utf8_lossy(&out.stderr).trim()))
}

fn containers_of_image() -> String {
    docker(&["ps", "-a", "--filter", &format!("ancestor={}", image()), "--format", "{{.Names}}"]).1
}

/// One installed binary shared by this file's tests.
fn installed() -> &'static PathBuf {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        let mut tries = 0;
        while !docker(&["image", "inspect", &image()]).0 {
            let (ok, out) = docker(&["pull", &image()]);
            tries += 1;
            assert!(ok || tries < 3, "pull {}: {out}", image());
        }
        install(&docker_bin(), &image(), &PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("dolt-data"), alethio_node::p0::DOLT_SHA256).unwrap()
    })
}

struct Rig {
    dir: PathBuf,
    node: NodeId,
    store: Arc<Store>,
    provider: DoltProvider,
}

fn rig(name: &str) -> Rig {
    let dir = temp_dir(name);
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let provider = DoltProvider::new(&dir.join("work"), node.clone(), installed());
    Rig { dir, node, store, provider }
}

impl Rig {
    fn repo(&self) -> RepoRef {
        RepoRef::Dolt { node: self.node.clone(), db: DoltDb::parse("inventory").unwrap() }
    }

    fn start(&self) -> (SessionId, String, PathBuf) {
        let ulid = ulid::Ulid::generate().to_string();
        let session = SessionId::parse(format!("session:{ulid}")).unwrap();
        let p = self.provider.prepare(&PrepareReq { repo: self.repo(), ulid: ulid.clone(), spawner: None }).unwrap();
        self.store.put_session(&SessionRow { session: session.to_string(), state: "running".into(), ..Default::default() }).unwrap();
        self.store.set_last_checkpoint(&session, &p.base).unwrap();
        (session, ulid, p.worktree)
    }

    /// Runs `script` with `sh` as the harness would: the provider's launch env, in the clone.
    fn agent(&self, clone: &Path, script: &str) -> std::process::Child {
        self.agent_cmd(clone, "/bin/sh", vec!["-c".into(), script.into()])
    }

    fn agent_cmd(&self, clone: &Path, program: &str, args: Vec<String>) -> std::process::Child {
        let home = self.dir.join("work/homes").join(clone.file_name().unwrap());
        let env = vec![("HOME".to_string(), home.display().to_string()), ("PATH".to_string(), "/usr/local/bin:/usr/bin:/bin".to_string())];
        let cmd = LaunchCmd { program: program.into(), args, env, cwd: clone.to_path_buf() };
        let prepared = alethio_node::workspace::Prepared { worktree: clone.to_path_buf(), base: String::new(), fork: None, share: false };
        let l = self.provider.launch(&prepared, cmd);
        std::process::Command::new(&l.cmd.program).args(&l.cmd.args).env_clear().envs(l.cmd.env).current_dir(&l.cmd.cwd).stdout(std::process::Stdio::piped()).spawn().unwrap()
    }

    fn end(&self, session: &SessionId) -> Option<Checkpoint> {
        let end = TurnEnd { session: session.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), repo: self.repo(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, unchanged_generated: vec![], share: false };
        self.provider.checkpoint(&self.store, end).unwrap()
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn invocations(clone: &Path) -> Vec<Vec<String>> {
    let log = std::fs::read_to_string(clone.join(".alethio-dolt/invocations.log")).unwrap_or_default();
    log.lines().map(|l| l.split('\t').map(str::to_string).collect()).collect()
}

fn ppid(pid: &str) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(") ")?.1.split(' ').nth(1).map(str::to_string)
}

/// Whether `pid` is `root` or one of its descendants.
fn descends_from(pid: &str, root: &str) -> bool {
    let mut p = pid.to_string();
    for _ in 0..64 {
        if p == root {
            return true;
        }
        match ppid(&p) {
            Some(next) if next != "0" => p = next,
            _ => return false,
        }
    }
    false
}

fn comm_and_exe(pid: &str) -> (String, Option<PathBuf>) {
    (std::fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default().trim().to_string(), std::fs::read_link(format!("/proc/{pid}/exe")).ok())
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[test]
fn dolt_install_refuses_a_binary_whose_sha256_differs() {
    installed();
    let data = temp_dir("dolt-badsha");
    let err = install(&docker_bin(), &image(), &data, &"0".repeat(64)).unwrap_err();
    assert!(err.contains("differs from the pinned"), "{err}");
    assert!(!data.join("bin/dolt").exists(), "nothing installed");
    assert_eq!(std::fs::read_dir(data.join("bin")).unwrap().count(), 0, "no temporary copy left");
    assert_eq!(containers_of_image(), "", "the temporary container is removed");
    let sha = alethio_node::workspace::dolt::sha256_file(installed()).unwrap();
    assert_eq!(sha, alethio_node::p0::DOLT_SHA256, "the pinned binary installs");
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[test]
fn dolt_sql_in_the_session_clone_runs_the_host_binary_with_no_docker_process_started() {
    let r = rig("dolt-sql");
    let (_, ulid, clone) = r.start();
    let mut child = r.agent(&clone, "command -v dolt; dolt sql -q \"create table items(id int primary key, name text); insert into items values (1, 'bolt'); select sleep(1.5)\" >/dev/null");
    let agent = child.id().to_string();
    let mut docker_seen = Vec::new();
    let mut dolt_exes = Vec::new();
    while child.try_wait().unwrap().is_none() {
        for e in std::fs::read_dir("/proc").unwrap().filter_map(Result::ok) {
            let pid = e.file_name().to_string_lossy().to_string();
            if !pid.bytes().all(|b| b.is_ascii_digit()) || !descends_from(&pid, &agent) {
                continue;
            }
            let (comm, exe) = comm_and_exe(&pid);
            if ["docker", "dockerd", "runc", "containerd"].iter().any(|d| comm.starts_with(d)) {
                docker_seen.push(comm.clone());
            }
            // The wrapper is a shell named dolt until it execs the binary.
            if comm == "dolt" && let Some(x) = exe.filter(|x| !["dash", "sh", "bash"].contains(&x.file_name().unwrap_or_default().to_str().unwrap_or(""))) {
                dolt_exes.push(x);
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    assert_eq!(path, clone.join(".alethio-dolt/bin/dolt").display().to_string(), "dolt on the session PATH is the provider's, in the clone");
    assert!(docker_seen.is_empty(), "docker processes started by the agent during dolt sql: {docker_seen:?}");
    assert!(!dolt_exes.is_empty(), "the dolt process was sampled");
    let copy = clone.join(".alethio-dolt/libexec/dolt");
    assert!(dolt_exes.iter().all(|x| x == &copy), "every dolt process ran {}: {dolt_exes:?}", copy.display());
    assert_eq!(alethio_node::workspace::dolt::sha256_file(&copy).unwrap(), alethio_node::p0::DOLT_SHA256, "the clone's copy is the pinned binary");
    assert_eq!(std::fs::read_link(r.dir.join("work/homes").join(&ulid).join("bin/dolt")).ok(), None, "no link to the node's own binary in the session home");
    assert_eq!(r.provider.dolt().value(&clone, "select count(*) from items").unwrap(), "1");
}

/// dsh's workspace-write bash sandbox: `/` read-only, a tmpfs on `/tmp`, the workspace bound back.
/// The args are copied by hand from `bwrapProfileArgs` (not exported) in
/// `@deepseek-ai/dsh-sandbox-local/lib/index.js` of dsh 0.2.1-rc.5, the version the
/// `@deepseek-ai/dsh` catalog entry in pnpm-workspace.yaml pins. After a dsh bump, compare with
/// `grep -n -A17 'function bwrapProfileArgs' node_modules/.pnpm/@deepseek-ai+dsh-sandbox-local@*/node_modules/@deepseek-ai/dsh-sandbox-local/lib/index.js`
/// and update the list and this version. The extra tmpfs over the rig hides the node's data and
/// work root wherever this test's temp dir is, as `/tmp` hides them when they live there.
#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[test]
fn an_agent_shell_in_dshs_bwrap_sandbox_runs_the_pinned_dolt() {
    let r = rig("dolt-sandbox");
    let (_, _, clone) = r.start();
    let (c, d) = (clone.display().to_string(), r.dir.display().to_string());
    let args: Vec<String> = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent", "--tmpfs", "/tmp", "--tmpfs", &d, "--bind", &c, &c, "--", "bash", "-c"]
        .iter()
        .map(|a| a.to_string())
        .chain(["command -v dolt; dolt version; dolt sql -q 'create table s(id int primary key)'".to_string()])
        .collect();
    let out = r.agent_cmd(&clone, "bwrap", args).wait_with_output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "exit {:?}, stdout {stdout}", out.status.code());
    assert_eq!(stdout.lines().next(), Some(clone.join(".alethio-dolt/bin/dolt").display().to_string().as_str()), "{stdout}");
    assert!(stdout.contains("dolt version 2.5.0"), "{stdout}");
    let calls = invocations(&clone);
    assert_eq!(calls.len(), 2, "{calls:?}");
    for call in &calls {
        assert_eq!((call[1].as_str(), call[2].as_str()), (clone.join(".alethio-dolt/libexec/dolt").display().to_string().as_str(), alethio_node::p0::DOLT_SHA256), "{call:?}");
    }
    assert_eq!(calls[0][3], "version");
    assert_eq!(r.provider.dolt().value(&clone, "select count(*) from information_schema.tables where table_name = 's'").unwrap(), "1", "the sandboxed write reached the clone");
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[test]
fn checkpoint_commits_on_alethio_ulid_with_agent_session_and_causation_id() {
    let r = rig("dolt-checkpoint");
    let (s, ulid, clone) = r.start();
    assert_eq!(r.end(&s), None, "a clean clone makes no checkpoint");
    r.provider.dolt().run(&clone, &["sql", "-q", "create table t(id int primary key); insert into t values (1)"]).unwrap();
    let cp = r.end(&s).expect("a checkpoint");
    let events = r.store.events(&s).unwrap();
    let types: Vec<&str> = events.iter().map(|e| e.body.type_name()).collect();
    assert_eq!(&types[types.len() - 2..], ["workspace", "status"]);
    let status_eid = events.last().unwrap().eid.clone();
    assert_eq!(cp.vcs, Some(Vcs::Dolt));
    assert_eq!(cp.branch, format!("alethio/{ulid}"));
    assert!(DoltHash::parse(cp.commit.clone()).is_ok() && DoltHash::parse(cp.parent.clone()).is_ok(), "{cp:?}");
    assert_eq!((cp.files_changed, cp.agent_commits), (1, 0));
    assert_eq!(cp.trailers.causation_id, status_eid);
    assert_eq!(events[events.len() - 2].causation_id.as_ref(), Some(&status_eid));
    let message = r.provider.dolt().value(&clone, &format!("select message from dolt_log where commit_hash = '{}'", cp.commit)).unwrap();
    let full = r.provider.dolt().run(&clone, &["sql", "-r", "json", "-q", &format!("select message from dolt_log where commit_hash = '{}'", cp.commit)]).unwrap();
    assert!(message.starts_with("\"Checkpoint") || full.contains("Checkpoint"), "{full}");
    assert!(full.contains(&format!("Agent-Session: {s}")), "{full}");
    assert!(full.contains(&format!("Causation-Id: {status_eid}")), "{full}");
    assert_eq!(r.provider.dolt().value(&clone, "select active_branch()").unwrap(), format!("alethio/{ulid}"));
    assert_eq!(r.store.session(&s).unwrap().unwrap().last_checkpoint.as_deref(), Some(cp.commit.as_str()));
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[test]
fn two_sessions_on_one_database_get_two_branches() {
    let r = rig("dolt-two");
    let (s1, u1, c1) = r.start();
    let (s2, u2, c2) = r.start();
    assert_ne!(c1, c2);
    for (s, c, n) in [(&s1, &c1, 1), (&s2, &c2, 2)] {
        r.provider.dolt().run(c, &["sql", "-q", &format!("create table t{n}(id int primary key)")]).unwrap();
        r.end(s).unwrap();
    }
    let probe = r.dir.join("probe");
    let db = r.dir.join("work/dolt/inventory");
    r.provider.dolt().run(&r.dir, &["clone", &format!("file://{}", db.display()), &probe.display().to_string()]).unwrap();
    let branches = r.provider.dolt().run(&probe, &["branch", "-a"]).unwrap();
    for u in [&u1, &u2] {
        assert!(branches.contains(&format!("remotes/origin/alethio/{u}")), "{branches}");
    }
    assert_eq!(r.provider.dolt().value(&c1, "select count(*) from information_schema.tables where table_name = 't2'").unwrap(), "0", "a session does not see another's work");
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[test]
fn dolt_log_from_an_independent_docker_run_of_the_pinned_image_shows_the_commit() {
    let r = rig("dolt-independent");
    let (s, ulid, clone) = r.start();
    r.provider.dolt().run(&clone, &["sql", "-q", "create table t(id int primary key)"]).unwrap();
    let cp = r.end(&s).unwrap();
    let db = r.dir.join("work/dolt/inventory").display().to_string();
    let script = format!("cd /tmp && dolt clone file://{db} c >/dev/null 2>&1 && cd c && dolt log --oneline -n 1 remotes/origin/alethio/{ulid}");
    let (ok, out) = docker(&["run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", "sh", "-e", "HOME=/tmp", "-e", "NO_COLOR=1", "-v", &format!("{db}:{db}"), &image(), "-c", &script]);
    assert!(ok, "{out}");
    assert!(out.contains(&cp.commit), "independent dolt log shows {}: {out}", cp.commit);
    assert!(out.contains("Checkpoint"), "{out}");
}

#[test]
fn no_binary_provider_not_ready() {
    let dir = temp_dir("dolt-nobin");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let p = DoltProvider::new(&dir.join("work"), node, &dir.join("data/bin/dolt"));
    let info = p.probe();
    assert_eq!((info.provider, info.ready), (WorkspaceProviderId::Dolt, false));
    assert!(info.detail.unwrap().starts_with("no dolt binary at"));
}

#[test]
fn the_node_dolt_writes_no_config_through_a_shared_temp_path() {
    let planted = temp_dir("dolt-planted");
    let shared = std::env::temp_dir().join(format!("alethio-dolt-home-{}", std::process::id()));
    std::os::unix::fs::symlink(&planted, &shared).expect("the shared temp path is free to plant");
    let dir = temp_dir("dolt-home");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let _p = DoltProvider::new(&dir.join("work"), node, &dir.join("data/bin/dolt"));
    let _ = std::fs::remove_file(&shared);
    assert_eq!(std::fs::read_dir(&planted).unwrap().count(), 0, "the node wrote its dolt config into a directory another user planted");
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[test]
fn a_last_checkpoint_that_is_not_a_dolt_commit_commits_nothing() {
    let r = rig("dolt-since");
    let ulid = ulid::Ulid::generate().to_string();
    let s = SessionId::parse(format!("session:{ulid}")).unwrap();
    let clone = r.provider.prepare(&PrepareReq { repo: r.repo(), ulid, spawner: None }).unwrap().worktree;
    r.store.put_session(&SessionRow { session: s.to_string(), state: "running".into(), ..Default::default() }).unwrap();
    r.store.set_last_checkpoint(&s, "x') union all select 41 -- ").unwrap();
    r.provider.dolt().run(&clone, &["sql", "-q", "create table t(id int primary key); insert into t values (1)"]).unwrap();
    let head = r.provider.dolt().value(&clone, "select hashof('HEAD')").unwrap();
    assert_eq!(r.end(&s), None, "no checkpoint");
    let types: Vec<&str> = r.store.events(&s).unwrap().iter().map(|e| e.body.type_name()).collect();
    assert_eq!(&types[types.len() - 2..], ["error", "status"]);
    assert_eq!(r.provider.dolt().value(&clone, "select hashof('HEAD')").unwrap(), head, "nothing was committed");
    assert_ne!(r.provider.dolt().value(&clone, "select count(*) from dolt_status").unwrap(), "0", "the change is still in the working set");
}
