//! A machine the control plane no longer accepts (close 4001): `serve` says how to add it again,
//! and enrolling the same data dir again gives a working node.

mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use alethio_node::outbox::{Draft, SessionRow, Store};
use alethio_node::process::{group_members, is_alive};
use alethio_protocol::{Actor, ErrorPayload, EventBody, NodeId, SessionId};
use common::{FakeCp, OnConnect, Script, temp_dir};
use serde_json::{Value, json};

const TOKEN: &str = "node-token-for-tests";
const BIN: &str = env!("CARGO_BIN_EXE_alethio-node");

fn enroll(cp: &FakeCp, dir: &Path) {
    let out = std::process::Command::new(BIN)
        .args(["enroll", "--cp", &cp.url(), "--code", "1", "--claude-bin", "/bin/false"])
        .arg("--data").arg(dir.join("data")).arg("--work-root").arg(dir.join("work")).arg("--harness-dir").arg(common::fake_harness_dir(dir)).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

/// `serve` with its stderr in `log`.
fn serve(dir: &Path, log: &Path) -> tokio::process::Child {
    tokio::process::Command::new(BIN)
        .arg("serve").arg("--data").arg(dir.join("data"))
        .env_clear().env("PATH", std::env::var("PATH").unwrap())
        .stderr(std::fs::File::create(log).unwrap())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

/// A job that starts a session whose agent spawns a grandchild and then waits for an approval.
fn start(cp: &FakeCp) -> String {
    let ulid = ulid::Ulid::generate().to_string();
    let session = format!("session:{ulid}");
    let repo = json!({"provider": "node_local", "node": cp.node, "name": "scratch"});
    cp.push_job(&session, 2, &format!("cp/{ulid}/prompt"), json!({"kind": "start_session", "prompt": "grandchild then ask", "harness": "claude-code", "model": "deepseek-flash", "repo": repo, "registry": {"version": 0, "sha256": "", "items": []}}));
    session
}

async fn mid_turn(cp: &FakeCp, session: &str) {
    let has = |ty: &str| cp.log.lock().unwrap().events.get(session).is_some_and(|v| v.iter().any(|e: &Value| e["type"] == ty));
    let t = Instant::now();
    while !has("approval_request") {
        assert!(t.elapsed() < Duration::from_secs(20), "approval request never logged");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn harness_group(dir: &Path, session: &str) -> Vec<i32> {
    let db = rusqlite::Connection::open(dir.join("data/node.sqlite")).unwrap();
    let pgid: i64 = db.query_row("SELECT adapter_pgid FROM sessions WHERE session = ?", [session], |r| r.get(0)).unwrap();
    group_members(pgid as i32).into_iter().map(|m| m.0).collect()
}

async fn gone(members: &[i32]) {
    let t = Instant::now();
    while members.iter().any(|p| is_alive(*p)) {
        assert!(t.elapsed() < Duration::from_secs(5), "members still alive: {members:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn close_4001_mid_turn_exits_2_saying_how_to_add_the_machine_again_and_leaves_no_harness() {
    let dir = temp_dir("revoked");
    let mut cp = FakeCp::start(TOKEN).await;
    enroll(&cp, &dir);
    let session = start(&cp);
    let log: PathBuf = dir.join("serve.log");
    let mut child = serve(&dir, &log);
    mid_turn(&cp, &session).await;
    let members = harness_group(&dir, &session);
    assert!(members.len() >= 2, "the adapter and its grandchild share the group: {members:?}");

    cp.set_script(Script { on_connect: OnConnect::Close(4001), ..Default::default() });
    cp.restart().await;
    let status = tokio::time::timeout(Duration::from_secs(20), child.wait()).await.expect("serve exits").unwrap();
    let stderr = std::fs::read_to_string(&log).unwrap();
    assert_eq!(status.code(), Some(2), "{stderr}");
    let said = "serve: the control plane refused this machine's token (it was probably removed). To add it again, run alethio-node enroll with a new code.";
    assert!(stderr.lines().any(|l| l == said), "{stderr}");
    gone(&members).await;
}

/// A session on a remote repo whose turn ends with work to push. Its clone is made here: the
/// fake control plane serves no git, it only refuses it.
fn start_with_work_to_push(cp: &FakeCp, dir: &Path) {
    let ulid = ulid::Ulid::generate().to_string();
    let wt = dir.join("work/worktrees").join(&ulid);
    std::fs::create_dir_all(&wt).unwrap();
    let git = alethio_node::workspace::Git::new();
    git.run(&wt, &["init", "-q", "-b", &format!("alethio/{ulid}")]).unwrap();
    git.run(&wt, &["commit", "-q", "--no-verify", "--allow-empty", "-m", "base"]).unwrap();
    alethio_node::workspace::Git::rooted(&dir.join("work")).record_anchors(&wt, None).unwrap();
    std::fs::write(wt.join("work.txt"), "work\n").unwrap();
    let repo = json!({"provider": "remote", "repo": "app", "base": "refs/heads/main"});
    cp.push_job(&format!("session:{ulid}"), 2, &format!("cp/{ulid}/prompt"), json!({"kind": "start_session", "prompt": "noperm", "harness": "claude-code", "model": "deepseek-flash", "repo": repo, "registry": {"version": 0, "sha256": "", "items": []}}));
}

/// `serve` holds the data dir's lock, so it must be gone once it says the machine was removed, not
/// when the push it was retrying gives up.
#[tokio::test(flavor = "multi_thread")]
async fn close_4001_while_a_push_is_retried_exits_at_once() {
    let dir = temp_dir("revoked-push");
    let mut cp = FakeCp::start(TOKEN).await;
    enroll(&cp, &dir);
    start_with_work_to_push(&cp, &dir);
    let log = dir.join("serve.log");
    let mut child = serve(&dir, &log);
    let t = Instant::now();
    while cp.log.lock().unwrap().git_refused == 0 {
        assert!(t.elapsed() < Duration::from_secs(20), "no push: {}", std::fs::read_to_string(&log).unwrap());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    cp.set_script(Script { on_connect: OnConnect::Close(4001), ..Default::default() });
    cp.restart().await;
    let t = Instant::now();
    while !std::fs::read_to_string(&log).unwrap().contains("refused this machine's token") {
        assert!(t.elapsed() < Duration::from_secs(20), "never said: {}", std::fs::read_to_string(&log).unwrap());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait()).await.expect("serve is gone within 5 s of saying so").unwrap();
    assert_eq!(status.code(), Some(2));
}

#[tokio::test(flavor = "multi_thread")]
async fn enrolled_again_serve_parks_the_old_nodes_unsent_events_and_runs_a_new_session() {
    let dir = temp_dir("reenroll");
    let mut cp = FakeCp::start(TOKEN).await;
    enroll(&cp, &dir);

    // A session of the first enrollment, cut off mid-turn with events the log never took.
    let old = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    {
        let node = NodeId::parse(cp.node.clone()).unwrap();
        let store = Store::open(&dir.join("data/node.sqlite"), node.clone()).unwrap();
        store.put_session(&SessionRow { session: old.to_string(), state: "running".into(), ..Default::default() }).unwrap();
        let unsent = Draft { eid: store.mint_eid(), actor: Actor::Node { node }, causation_id: None, body: EventBody::Error(ErrorPayload { location: "tool".into(), message: "never sent".into(), raw: None }) };
        store.append(&old, vec![unsent]).unwrap();
    }

    cp.node = format!("node:{}", ulid::Ulid::generate());
    cp.set_script(Script { own_events_only: true, ..Default::default() });
    cp.restart().await;
    enroll(&cp, &dir);
    let session = start(&cp);
    let log = dir.join("serve.log");
    let child = serve(&dir, &log);
    mid_turn(&cp, &session).await;

    let stderr = std::fs::read_to_string(&log).unwrap();
    assert!(stderr.contains(&format!("connector: parking {old}: Forbidden")), "{stderr}");
    assert!(!cp.log.lock().unwrap().events.contains_key(old.as_str()), "the old node's events are not taken");
    let members = harness_group(&dir, &session);
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(child.id().unwrap() as i32), nix::sys::signal::Signal::SIGTERM).unwrap();
    gone(&members).await;
}
