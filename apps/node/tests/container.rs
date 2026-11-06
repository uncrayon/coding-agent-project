//! The `container` provider (M4 §1.7, §1.12) against real Docker and the pinned node image:
//! the harness in its own mount and pid namespace, its loopback connections bound to its session
//! by pid namespace (a `setsid` child too), no Docker inside, and cleanup on discard and recover.
//! Needs Docker: `cargo test -p alethio-node --features docker --test container`.
#![cfg(target_os = "linux")]

mod common;

use std::os::unix::fs::MetadataExt as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::launch::HarnessPaths;
use alethio_node::local_http::{self, PeerCheck};
use alethio_node::outbox::{SessionRow, Store};
use alethio_node::supervisor::{Config, Policy, Start, Supervisor};
use alethio_node::tokens::{Grant, Tokens};
use alethio_node::workspace::Prepared;
use alethio_node::workspace::container::{ContainerProvider, container_name, docker_bin};
use alethio_node::workspace::provider::{LaunchCmd, PrepareReq, WorkspaceProvider};
use alethio_protocol::*;
use common::{fake_harness_dir, node_bin, temp_dir};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn image() -> String {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../scripts/e2e/images.json")).unwrap();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
    v["images"].as_array().unwrap().iter().find(|i| i["id"] == "node").unwrap()["ref"].as_str().unwrap().to_string()
}

fn docker(args: &[&str]) -> (bool, String) {
    let out = std::process::Command::new(docker_bin()).args(args).output().unwrap();
    (out.status.success(), String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn ns(pid: i32, kind: &str) -> u64 {
    std::fs::metadata(format!("/proc/{pid}/ns/{kind}")).unwrap().ino()
}

fn session() -> (SessionId, String) {
    let ulid = ulid::Ulid::generate().to_string();
    (SessionId::parse(format!("session:{ulid}")).unwrap(), ulid)
}

struct Rig {
    dir: PathBuf,
    node: NodeId,
    store: Arc<Store>,
    provider: Arc<ContainerProvider>,
}

fn rig(name: &str) -> Rig {
    let dir = temp_dir(name);
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let harness = fake_harness_dir(&dir);
    let provider = Arc::new(ContainerProvider::new(&dir.join("work"), node.clone(), &image(), &harness));
    Rig { dir, node, store, provider }
}

impl Rig {
    fn prepare(&self, ulid: &str) -> Prepared {
        let repo = RepoRef::Container { node: self.node.clone(), name: "scratch".into() };
        self.provider.prepare(&PrepareReq { repo, ulid: ulid.into(), spawner: None }).unwrap()
    }

    /// `node -e <script>` in the session's container, its env holding `extra`.
    fn launch(&self, prepared: &Prepared, script: &str, extra: &[(&str, &str)]) -> (LaunchCmd, alethio_node::workspace::provider::PeerGroup) {
        let home = self.dir.join("homes").join(prepared.worktree.file_name().unwrap());
        std::fs::create_dir_all(&home).unwrap();
        let mut env: Vec<(String, String)> = vec![("HOME".into(), home.display().to_string()), ("PATH".into(), "/usr/bin:/bin".into())];
        env.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let cmd = LaunchCmd { program: node_bin(), args: vec!["-e".into(), script.into()], env, cwd: prepared.worktree.clone() };
        let l = self.provider.launch(prepared, cmd);
        (l.cmd, l.group)
    }
}

/// Runs a launched container to completion and returns its stdout.
async fn run(cmd: &LaunchCmd, stdin: &str) -> String {
    let mut child = tokio::process::Command::new(&cmd.program)
        .args(&cmd.args)
        .env_clear()
        .envs(cmd.env.iter().cloned())
        .current_dir(&cmd.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(stdin.as_bytes()).await.unwrap();
    let out = tokio::time::timeout(Duration::from_secs(60), child.wait_with_output()).await.unwrap().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

const GATED_FETCH: &str = r#"
const get = async () => (await fetch(process.env.URL + '/anthropic/v1/models', { headers: { authorization: 'Bearer ' + process.env.TOK } })).status;
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.once('line', async () => {
  const own = await get();
  const child = require('node:child_process').execFileSync('setsid', ['node', '-e', `(async () => { console.log((await fetch(process.env.URL + '/anthropic/v1/models', { headers: { authorization: 'Bearer ' + process.env.TOK } })).status) })()`], { env: process.env }).toString().trim();
  const sid = require('node:fs').readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[3];
  console.log(JSON.stringify({ own, child, sid }));
  process.exit(0);
});
"#;

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[tokio::test(flavor = "multi_thread")]
async fn gateway_connections_are_bound_by_pid_namespace_and_a_setsid_child_stays_bound() {
    let r = rig("ctr-bind");
    let tokens = Arc::new(Tokens::default());
    let (providers, _) = alethio_node::secrets::open(&r.dir.join("node.sqlite")).unwrap();
    let gateway = Gateway::new(r.store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let (_, mcp) = alethio_node::secrets::open(&r.dir.join("node.sqlite")).unwrap();
    let hub = alethio_node::hub::Hub::new(r.store.clone(), mcp, alethio_node::hub::trust::TrustTable::new(&r.dir.join("node.sqlite")));
    let check = PeerCheck { groups: Arc::new(Vec::new), trusted_pid: None };
    let server = local_http::bind(0, tokens.clone(), gateway, hub, Some(check)).await.unwrap();
    let url = format!("http://{}", server.addr);
    let (a, a_ulid) = session();
    let (b, b_ulid) = session();
    let tok_a = tokens.mint(Grant { session: a.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into() });
    tokens.mint(Grant { session: b.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into() });

    let pa = r.prepare(&a_ulid);
    let (cmd_a, group_a) = r.launch(&pa, GATED_FETCH, &[("URL", &url), ("TOK", tok_a.expose())]);
    assert!(!cmd_a.args.iter().any(|x| x.contains(tok_a.expose())), "the token is never on docker's command line");
    let pb = r.prepare(&b_ulid);
    let (cmd_b, group_b) = r.launch(&pb, GATED_FETCH, &[("URL", &url), ("TOK", tok_a.expose())]);

    let mut outs = Vec::new();
    for (s, cmd, group) in [(&a, &cmd_a, &group_a), (&b, &cmd_b, &group_b)] {
        let mut child = tokio::process::Command::new(&cmd.program).args(&cmd.args).env_clear().envs(cmd.env.iter().cloned()).current_dir(&cmd.cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let bound = alethio_node::workspace::container::bind_peer(s, group).await.unwrap();
        let alethio_node::workspace::provider::PeerGroup::Container { name, pidns, cgroup } = &bound else { panic!("not a container group") };
        let (_, pid) = docker(&["inspect", "-f", "{{.State.Pid}}", name]);
        let pid: i32 = pid.parse().unwrap();
        assert_eq!(*pidns, ns(pid, "pid"));
        assert_ne!(ns(pid, "pid"), ns(std::process::id() as i32, "pid"), "the harness runs in its own pid namespace");
        assert_ne!(ns(pid, "mnt"), ns(std::process::id() as i32, "mnt"), "the harness runs in its own mount namespace");
        assert!(cgroup.is_some(), "P0 row 10: the cgroup cross-check is on");
        child.stdin.as_mut().unwrap().write_all(b"go\n").await.unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).await.unwrap();
        let _ = child.wait().await;
        alethio_node::workspace::container::stop(s);
        outs.push(serde_json::from_str::<serde_json::Value>(line.trim()).unwrap());
    }
    assert_eq!(outs[0]["own"], 200, "its gateway connection is bound to its session: {}", outs[0]);
    assert_eq!(outs[0]["child"], "200", "a harness child that calls setsid is still bound: {}", outs[0]);
    assert_eq!(outs[1]["own"], 403, "another container's token is 403 peer_mismatch: {}", outs[1]);
    assert_eq!(outs[1]["child"], "403");
    for u in [&a_ulid, &b_ulid] {
        assert!(!docker(&["ps", "-a", "--format", "{{.Names}}"]).1.lines().any(|n| n == container_name(u)), "container gone after stop");
    }
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[tokio::test(flavor = "multi_thread")]
async fn inside_the_container_there_is_no_docker_cli_and_no_docker_socket() {
    let r = rig("ctr-nodocker");
    let (_, ulid) = session();
    let p = r.prepare(&ulid);
    let script = r#"
const cp = require('node:child_process');
const fs = require('node:fs');
let docker;
try { docker = cp.execSync("sh -c 'command -v docker'").toString().trim() || 'empty'; } catch (e) { docker = 'absent'; }
const socks = ['/docker.sock', '/var/run/docker.sock', '/run/docker.sock'].filter((f) => fs.existsSync(f));
const found = cp.execSync("find / -xdev -name docker.sock 2>/dev/null || true").toString().trim();
const dirs = ['/var/run', '/run'].map((d) => cp.execSync(`find ${d} -name 'docker.sock' 2>/dev/null || true`).toString().trim()).filter(Boolean);
console.log(JSON.stringify({ docker, socks, found, dirs, uid: process.getuid() }));
"#;
    let (cmd, _) = r.launch(&p, script, &[]);
    let out: serde_json::Value = serde_json::from_str(&run(&cmd, "").await).unwrap();
    assert_eq!(out["docker"], "absent", "command -v docker fails inside: {out}");
    assert_eq!(out["socks"], serde_json::json!([]), "{out}");
    assert_eq!(out["found"], "", "{out}");
    assert_eq!(out["dirs"], serde_json::json!([]), "{out}");
    assert_eq!(out["uid"].as_u64(), Some(unsafe { libc::getuid() } as u64), "runs as the node's uid");
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[tokio::test(flavor = "multi_thread")]
async fn a_file_written_in_the_container_is_in_the_host_worktree_and_the_checkpoint() {
    let r = rig("ctr-turn");
    let paths = HarnessPaths { node_bin: node_bin(), harness_dir: r.dir.join("harness"), claude_bin: "/bin/false".into() };
    let local = common::local(&r.dir, &r.store).await;
    let sup = Supervisor::new(r.store.clone(), Config { data_dir: r.dir.join("data"), work_root: r.dir.join("work"), paths, policy: Policy::AskUser, local });
    sup.add_providers(vec![r.provider.clone()]);
    let (s, ulid) = session();
    let repo = RepoRef::Container { node: r.node.clone(), name: "scratch".into() };
    let start = Start { prompt: "create hello.txt containing hi".into(), harness: HarnessId::parse("claude-code").unwrap(), model: "deepseek-flash".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent: None };
    let h = sup.start(s.clone(), start).unwrap().unwrap();
    let t = Instant::now();
    let req = loop {
        if let Some(e) = r.store.events(&s).unwrap().into_iter().find(|e| e.body.type_name() == "approval_request") {
            break e;
        }
        assert!(t.elapsed() < Duration::from_secs(60), "no approval_request");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let (running, pid) = docker(&["inspect", "-f", "{{.State.Pid}}", &container_name(&ulid)]);
    assert!(running, "the harness runs in container {}", container_name(&ulid));
    let pid: i32 = pid.parse().unwrap();
    assert_ne!(ns(pid, "pid"), ns(std::process::id() as i32, "pid"));
    assert_ne!(ns(pid, "mnt"), ns(std::process::id() as i32, "mnt"));
    let EventBody::ApprovalRequest(a) = &req.body else { unreachable!() };
    let decision = ApprovalDecision { request_id: a.request_id.clone(), outcome: ApprovalOutcome::Selected, option_id: "allow".into() };
    assert_eq!(sup.handle_job(s.clone(), Job::ApprovalDecision { decision }).await, JobResult::Ok);
    let report = h.await.unwrap();
    assert_eq!(report.state, "done");
    let wt = r.dir.join("work/worktrees").join(&ulid);
    assert_eq!(std::fs::read_to_string(wt.join("hello.txt")).unwrap(), "hi\n");
    let events = r.store.events(&s).unwrap();
    let cp = events.iter().find_map(|e| if let EventBody::Workspace(c) = &e.body { Some(c.clone()) } else { None }).expect("a checkpoint");
    let git = alethio_node::workspace::Git::new();
    assert_eq!(git.run(&wt, &["show", "--name-only", "--format=", &cp.commit]).unwrap(), "hello.txt");
    assert_eq!(cp.repo, RepoRef::Container { node: r.node.clone(), name: "scratch".into() });
    assert!(!docker(&["ps", "-a", "--format", "{{.Names}}"]).1.lines().any(|n| n == container_name(&ulid)), "the container is gone after the session");
}

fn spawn_detached(cmd: &LaunchCmd) -> tokio::process::Child {
    tokio::process::Command::new(&cmd.program).args(&cmd.args).env_clear().envs(cmd.env.iter().cloned()).current_dir(&cmd.cwd).stdin(Stdio::piped()).stdout(Stdio::null()).kill_on_drop(true).spawn().unwrap()
}

async fn wait_running(name: &str) {
    let t = Instant::now();
    while docker(&["inspect", "-f", "{{.State.Running}}", name]).1 != "true" {
        assert!(t.elapsed() < Duration::from_secs(30), "{name} never ran");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn exists(name: &str) -> bool {
    docker(&["ps", "-a", "--format", "{{.Names}}"]).1.lines().any(|n| n == name)
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[tokio::test(flavor = "multi_thread")]
async fn discard_removes_the_container() {
    let r = rig("ctr-discard");
    let (_, ulid) = session();
    let p = r.prepare(&ulid);
    let (cmd, _) = r.launch(&p, "setTimeout(() => {}, 60000)", &[]);
    let _child = spawn_detached(&cmd);
    wait_running(&container_name(&ulid)).await;
    r.provider.discard(&p).unwrap();
    assert!(!exists(&container_name(&ulid)));
    assert!(!p.worktree.exists(), "the worktree is removed too");
    r.provider.discard(&p).unwrap();
}

#[cfg_attr(not(feature = "docker"), ignore = "needs Docker; run with --features docker")]
#[tokio::test(flavor = "multi_thread")]
async fn recover_removes_containers_of_sessions_the_store_calls_terminal() {
    let r = rig("ctr-recover");
    let mut kids = Vec::new();
    let mut names = Vec::new();
    for state in ["done", "running"] {
        let (s, ulid) = session();
        r.store.put_session(&SessionRow { session: s.to_string(), state: state.into(), ..Default::default() }).unwrap();
        let p = r.prepare(&ulid);
        let (cmd, _) = r.launch(&p, "setTimeout(() => {}, 60000)", &[]);
        kids.push(spawn_detached(&cmd));
        wait_running(&container_name(&ulid)).await;
        names.push(container_name(&ulid));
    }
    let removed = r.provider.recover(&r.store).unwrap();
    assert_eq!(removed, vec![names[0].clone()]);
    assert!(!exists(&names[0]), "the terminal session's container is gone");
    assert!(exists(&names[1]), "a live session's container stays");
    alethio_node::workspace::container::remove(&docker_bin(), &names[1]).unwrap();
}

#[test]
fn no_image_provider_not_ready_with_detail() {
    let dir = temp_dir("ctr-noimage");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let p = ContainerProvider::new(&dir.join("work"), node, "alethio-test/absent:0", Path::new("/nonexistent"));
    let info = p.probe();
    assert_eq!(info.provider, WorkspaceProviderId::Container);
    assert!(!info.ready);
    let detail = info.detail.unwrap();
    assert!(detail == "image alethio-test/absent:0 is not present locally" || detail.starts_with("docker"), "{detail}");
}
