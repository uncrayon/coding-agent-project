//! M5.2 §1.9: hub servers take their session's decision. A sandboxed session's servers run under
//! their own spec with their dir and log under `<work_root>/hub/<session>`; a session launched
//! before the sign-in keeps M5.1's servers, which die at its close.
#![cfg(target_os = "macos")]

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use alethio_node::hub::trust::{TrustTable, launch_sha256};
use alethio_node::process::is_alive;
use alethio_node::process::sandbox::{Network, SandboxHealth, SessionRef, SessionWorkspace};
use alethio_node::supervisor::Start;
use alethio_protocol::*;
use common::sandboxed::{self, Rig, argv, start};
use serde_json::json;

/// A stdio MCP server with no tools that first tries to read each path in its argv and logs
/// `read <path>` or `<code> <path>` to stderr, then its pid.
const PROBE_SERVER: &str = r#"import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
for (const p of process.argv.slice(2)) {
  try { readFileSync(p); console.error(`read ${p}`); } catch (e) { console.error(`${e.code} ${p}`); }
}
console.error(`pid ${process.pid}`);
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '0' } } });
  else if (m.method === 'tools/list') out({ id: m.id, result: { tools: [] } });
  else out({ id: m.id, error: { code: -32601, message: 'unknown' } });
});
"#;

/// The node's data-dir canary a server must not read.
fn plant(r: &Rig) -> PathBuf {
    let canary = r.sandbox.node.data_dir.join("node.sqlite");
    std::fs::write(&canary, format!("canary-{}", ulid::Ulid::generate())).unwrap();
    canary
}

/// A registry with the trusted probe server, whose script sits in the harness dir.
fn registry(r: &Rig, reads: &[&Path]) -> RegistrySnapshot {
    let script = r.sandbox.node.harness_dir.join("probe-server.mjs");
    std::fs::write(&script, PROBE_SERVER).unwrap();
    let mut args = vec![script.display().to_string()];
    args.extend(reads.iter().map(|p| p.display().to_string()));
    let items = json!([{"kind": "mcp_server", "name": "probe", "command": common::node_bin(), "args": args, "env": [], "secret_env": []}]);
    let snapshot: RegistrySnapshot = serde_json::from_value(json!({"version": 4, "sha256": "x", "items": items})).unwrap();
    TrustTable::new(&r.dir.join("node.sqlite")).trust(&McpServerName::parse("probe").unwrap(), &launch_sha256(&snapshot.items[0]).unwrap()).unwrap();
    snapshot
}

fn with_registry(prompt: &str, repo: RepoRef, registry: RegistrySnapshot) -> Start {
    Start { registry, ..start(prompt, repo) }
}


/// The probe server's log once it has written its pid.
async fn server_log(log: &Path) -> (String, i32) {
    let t = Instant::now();
    loop {
        let text = std::fs::read_to_string(log).unwrap_or_default();
        if let Some(pid) = text.lines().find_map(|l| l.strip_prefix("pid ")).and_then(|p| p.parse().ok()) {
            return (text, pid);
        }
        assert!(t.elapsed() < Duration::from_secs(20), "no server log at {}", log.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

unsafe extern "C" {
    fn sandbox_check(pid: libc::pid_t, operation: *const libc::c_char, filter: libc::c_int, ...) -> libc::c_int;
}

/// Whether `pid` runs under a sandbox profile.
fn sandboxed(pid: i32) -> bool {
    // SAFETY: a null operation asks only whether the process is sandboxed.
    unsafe { sandbox_check(pid, std::ptr::null(), 0) == 1 }
}

#[tokio::test]
async fn every_session_launch_and_its_hub_servers_are_sandboxed_while_a_login_is_on_and_only_the_node_children_1_9_lists_are_not() {
    let mut got = vec![];
    for on in [true, false] {
        let r = sandboxed::rig("hub-every", on).await;
        let (s, h) = r.launch(with_registry("noperm slow", r.scratch(), registry(&r, &[])));
        let guard = r.guard_pid(&s).await;
        let t = Instant::now();
        let tree: Vec<i32> = loop {
            let tree: Vec<i32> = alethio_node::process::group_members(guard).into_iter().map(|m| m.0).filter(|p| *p != guard).collect();
            if tree.iter().any(|p| argv(*p).contains("dist/index.js")) {
                break tree;
            }
            assert!(t.elapsed() < Duration::from_secs(10), "the agent never started under the guard");
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let base = if on { r.dir.join("work/hub").join(Rig::ulid(&s)) } else { r.dir.join("work/homes").join(Rig::ulid(&s)).join("mcp") };
        let (_, server) = server_log(&base.join("probe.stderr")).await;
        got.push((on, sandboxed(guard), !tree.is_empty() && tree.iter().all(|p| sandboxed(*p)), sandboxed(server), argv(guard).contains("sandbox-exec")));
        h.await.unwrap();
        assert_eq!(r.last_status(&s).state, StatusState::Done, "{:?}", r.errors(&s));
    }
    assert_eq!(got, [(true, false, true, true, true), (false, false, false, false, false)], "(login on, guard, harness tree, hub server, guard argv names sandbox-exec)");
}

#[tokio::test]
async fn a_hub_server_cannot_open_node_sqlite_while_a_login_is_on() {
    let mut got = vec![];
    for on in [true, false] {
        let r = sandboxed::rig("hub-sqlite", on).await;
        let canary = plant(&r);
        let (s, h) = r.launch(with_registry("noperm", r.scratch(), registry(&r, &[&canary])));
        let base = if on { r.dir.join("work/hub").join(Rig::ulid(&s)) } else { r.dir.join("work/homes").join(Rig::ulid(&s)).join("mcp") };
        let (log, _) = server_log(&base.join("probe.stderr")).await;
        h.await.unwrap();
        got.push(log.lines().next().unwrap().replace(&canary.display().to_string(), "node.sqlite"));
    }
    assert_eq!(got, ["EPERM node.sqlite", "read node.sqlite"]);
}

#[tokio::test]
async fn hub_session_is_made_at_a_sandboxed_launch_removed_with_the_session_home_and_a_node_kill_leaves_none_after_the_next_boot() {
    let r = sandboxed::rig("hub-dir", true).await;
    let (s, h) = r.launch(with_registry("noperm slow", r.scratch(), registry(&r, &[])));
    let dir = r.dir.join("work/hub").join(Rig::ulid(&s));
    server_log(&dir.join("probe.stderr")).await;
    assert!(dir.join("probe").is_dir(), "the server's working dir");
    assert!(!r.dir.join("work/homes").join(Rig::ulid(&s)).join("mcp").exists(), "nothing in the session home");
    h.await.unwrap();
    assert!(!dir.exists(), "removed when the session ends");

    let left = r.dir.join("work/hub/01KILLEDNODESESSION/probe");
    std::fs::create_dir_all(&left).unwrap();
    std::fs::write(left.with_extension("stderr"), "log").unwrap();
    alethio_node::supervisor::recover(&r.store, &r.dir.join("work")).unwrap();
    assert!(!r.dir.join("work/hub").exists(), "a killed node's hub dirs are gone after the next boot");
}

#[tokio::test]
async fn a_hub_servers_working_dir_and_log_are_under_the_work_root_and_an_agent_can_neither_read_nor_write_them() {
    let r = sandboxed::rig("hub-agent", true).await;
    let (s, h) = r.launch(with_registry("noperm slow", r.scratch(), registry(&r, &[])));
    let dir = r.dir.join("work/hub").join(Rig::ulid(&s));
    let log = dir.join("probe.stderr");
    server_log(&log).await;
    let agent = r.sandbox.session_spec(&SessionRef { ulid: Rig::ulid(&s).into(), workspace: SessionWorkspace::GitWorktree { repo: "scratch".into() } }, Network::Any).unwrap();
    let mut tried = vec![];
    for (how, script) in [
        ("read log", "cat \"$1/probe.stderr\""),
        ("list dir", "ls \"$1/probe\""),
        ("plant file", "printf x > \"$1/probe/planted.js\""),
        ("write log", "printf x >> \"$1/probe.stderr\""),
    ] {
        let out = alethio_node::process::sandbox::command(&agent, Path::new("/bin/sh"), &["-c".into(), script.into(), "sh".into(), dir.display().to_string()])
            .env_clear()
            .output()
            .unwrap();
        tried.push((how, out.status.success(), String::from_utf8_lossy(&out.stderr).contains("Operation not permitted")));
    }
    h.await.unwrap();
    assert!(dir.starts_with(r.dir.join("work")));
    assert_eq!(tried, ["read log", "list dir", "plant file", "write log"].map(|h| (h, false, true)));
}

#[tokio::test]
async fn a_hub_server_of_a_session_launched_before_the_sign_in_is_killed_at_its_sessions_close_before_the_session_leaves_unsandboxed_live() {
    let r = sandboxed::rig("hub-before", false).await;
    let (s, h) = r.launch(with_registry("noperm slow", r.scratch(), registry(&r, &[])));
    let (_, server) = server_log(&r.dir.join("work/homes").join(Rig::ulid(&s)).join("mcp/probe.stderr")).await;
    assert_eq!(r.sup.unsandboxed_live(), 1);
    r.logins.on.store(true, Ordering::SeqCst);
    let mut samples = vec![];
    while !h.is_finished() {
        samples.push((r.sup.unsandboxed_live(), is_alive(server)));
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    h.await.unwrap();
    samples.push((r.sup.unsandboxed_live(), is_alive(server)));
    assert!(!sandboxed(server) || !is_alive(server));
    assert_eq!(samples.first(), Some(&(1, true)));
    assert_eq!(samples.last(), Some(&(0, false)));
    assert!(!samples.contains(&(0, true)), "the server outlived the session's count: {samples:?}");
}

#[tokio::test]
async fn a_failed_self_test_refuses_every_sandboxed_launch() {
    let r = sandboxed::rig_with("hub-failed", true, |sb| sb.exec = "/usr/bin/false".into()).await;
    for _ in 0..2 {
        let (s, h) = r.launch(start("noperm", r.scratch()));
        h.await.unwrap();
        let st = r.last_status(&s);
        assert_eq!((st.state, st.login), (StatusState::Failed, Some(LoginFailure::SandboxFailed)));
        assert_eq!(st.detail.as_deref(), Some("sandbox_failed: self-test exited 1"), "{:?}", r.errors(&s));
        assert!(r.store.session(&s).unwrap().unwrap().adapter_pgid.is_none(), "no harness ran");
    }
    assert!(matches!(r.sandbox.health(), SandboxHealth::Failed(_)));
    assert_eq!(r.sup.unsandboxed_live(), 0);
    r.logins.on.store(false, Ordering::SeqCst);
    let (s, h) = r.launch(start("noperm", r.scratch()));
    h.await.unwrap();
    assert_eq!(r.last_status(&s).state, StatusState::Done, "with no login on nothing runs the self-test");
}

#[tokio::test]
async fn sandbox_exec_missing_or_non_zero_refuses_the_launch() {
    let mut got = vec![];
    for exec in ["/nonexistent/sandbox-exec", "/usr/bin/false"] {
        let r = sandboxed::rig_with("hub-exec", true, |sb| sb.exec = exec.into()).await;
        let (s, h) = r.launch(start("noperm", r.scratch()));
        h.await.unwrap();
        let st = r.last_status(&s);
        got.push((st.login, st.detail.unwrap_or_default().split(": ").take(3).collect::<Vec<_>>().join(": ")));
    }
    assert_eq!(
        got,
        [
            (Some(LoginFailure::SandboxFailed), "sandbox_failed: self-test exited 127: guard".to_string()),
            (Some(LoginFailure::SandboxFailed), "sandbox_failed: self-test exited 1".to_string()),
        ]
    );
}
