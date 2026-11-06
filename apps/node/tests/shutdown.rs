mod common;

use std::time::{Duration, Instant};

use alethio_node::process::{group_members, is_alive};
use common::{FakeCp, temp_dir};
use serde_json::json;

const TOKEN: &str = "node-token-for-tests";

/// SIGTERM to `serve` mid-turn: the harness group, a grandchild included, is killed and the node
/// exits 0, all within 3 s. Members are read from the OS process table.
#[tokio::test(flavor = "multi_thread")]
async fn sigterm_to_serve_kills_every_live_harness_group_and_exits_0_within_3_s() {
    let dir = temp_dir("shutdown");
    let cp = FakeCp::start(TOKEN).await;
    let bin = env!("CARGO_BIN_EXE_alethio-node");
    let harness = common::fake_harness_dir(&dir);
    let (data, work) = (dir.join("data"), dir.join("work"));
    let enroll = std::process::Command::new(bin)
        .args(["enroll", "--cp", &cp.url(), "--code", "1", "--claude-bin", "/bin/false"])
        .arg("--data").arg(&data).arg("--work-root").arg(&work).arg("--harness-dir").arg(&harness).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(enroll.status.success(), "{}", String::from_utf8_lossy(&enroll.stderr));
    let ulid = ulid::Ulid::generate().to_string();
    let session = format!("session:{ulid}");
    let repo = json!({"provider": "node_local", "node": cp.node, "name": "scratch"});
    cp.push_job(&session, 2, &format!("cp/{ulid}/prompt"), json!({"kind": "start_session", "prompt": "grandchild then ask", "harness": "claude-code", "model": "deepseek-flash", "repo": repo, "registry": {"version": 0, "sha256": "", "items": []}}));
    let mut serve = tokio::process::Command::new(bin).arg("serve").arg("--data").arg(&data).env_clear().env("PATH", std::env::var("PATH").unwrap()).kill_on_drop(true).spawn().unwrap();
    let has = |ty: &str| cp.log.lock().unwrap().events.get(&session).is_some_and(|v| v.iter().any(|e| e["type"] == ty));
    let t = Instant::now();
    while !has("approval_request") {
        assert!(t.elapsed() < Duration::from_secs(20), "approval request never logged");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let db = rusqlite::Connection::open(data.join("node.sqlite")).unwrap();
    let pgid: i64 = db.query_row("SELECT adapter_pgid FROM sessions WHERE session = ?", [&session], |r| r.get(0)).unwrap();
    let members: Vec<i32> = group_members(pgid as i32).into_iter().map(|m| m.0).collect();
    assert!(members.len() >= 2, "the adapter and its grandchild share the group: {members:?}");

    let t = Instant::now();
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(serve.id().unwrap() as i32), nix::sys::signal::Signal::SIGTERM).unwrap();
    let status = tokio::time::timeout(Duration::from_secs(3), serve.wait()).await.expect("serve exits within 3 s").unwrap();
    assert_eq!(status.code(), Some(0), "serve exits 0 on SIGTERM");
    while members.iter().any(|p| is_alive(*p)) {
        assert!(t.elapsed() < Duration::from_secs(3), "members still alive: {:?}", members.iter().filter(|p| is_alive(**p)).collect::<Vec<_>>());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(group_members(pgid as i32).is_empty(), "the harness group is empty");
    println!("OBSERVE sigterm_to_exit_ms={} members_killed={}", t.elapsed().as_millis(), members.len());
}
