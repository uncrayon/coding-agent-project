//! Harness probes (§1.4, carry-over a) against real processes: the probe agent fixture in each
//! harness's place, real timeouts, and a shortened schedule where the default would take minutes.

mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use alethio_node::launch::HarnessPaths;
use alethio_node::launch::probe::{ProbeSchedule, Prober};
use alethio_protocol::{HarnessInfo, HarnessState};
use common::{FakeCp, fake_claude, probe_entry_dir, probe_tree, temp_dir};
use serde_json::Value;

const ALL: [&str; 4] = ["claude-code", "codex", "dsh", "pi"];
const MS: fn(u64) -> Duration = Duration::from_millis;

fn sched(timeouts: &[u64], backoff: &[u64], max_attempts: u32, hold: u64) -> ProbeSchedule {
    ProbeSchedule { timeouts: timeouts.iter().map(|t| MS(*t)).collect(), backoff: backoff.iter().map(|t| MS(*t)).collect(), max_attempts, hello_hold: MS(hold) }
}

struct Rig {
    dir: PathBuf,
    tree: PathBuf,
    paths: HarnessPaths,
}

fn rig(name: &str, modes: &[(&str, &str)], claude_version: &str) -> Rig {
    let dir = temp_dir(name);
    let tree = probe_tree(&dir, modes);
    let paths = HarnessPaths { node_bin: common::node_bin(), harness_dir: tree.clone(), claude_bin: fake_claude(&dir, claude_version) };
    Rig { dir, tree, paths }
}

impl Rig {
    fn start(&self, s: ProbeSchedule) -> Prober {
        Prober::start(self.paths.clone(), &["deepseek-flash".to_string()], s, &self.dir.join("tmp"), &[])
    }
    fn spawns(&self, id: &str) -> Vec<u64> {
        std::fs::read_to_string(probe_entry_dir(&self.tree, id).join("spawns.log")).unwrap_or_default().lines().map(|l| l.parse().unwrap()).collect()
    }
    fn calls(&self, id: &str) -> Vec<String> {
        std::fs::read_to_string(probe_entry_dir(&self.tree, id).join("calls.log")).unwrap_or_default().lines().map(str::to_string).collect()
    }
    fn probe_dirs(&self) -> Vec<String> {
        std::fs::read_dir(self.dir.join("tmp")).unwrap().filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n.starts_with("probe-")).collect()
    }
}

fn get<'a>(hs: &'a [HarnessInfo], id: &str) -> &'a HarnessInfo {
    hs.iter().find(|h| h.id.as_str() == id).unwrap()
}

async fn until(p: &Prober, what: &str, limit: Duration, f: impl Fn(&[HarnessInfo]) -> bool) -> Vec<HarnessInfo> {
    let t = Instant::now();
    loop {
        let hs = p.infos();
        if f(&hs) {
            return hs;
        }
        assert!(t.elapsed() < limit, "timed out waiting for {what}: {hs:#?}");
        tokio::time::sleep(MS(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn warm_four_fast_harnesses_are_all_ready_when_the_hold_ends() {
    let r = rig("probe-warm", &ALL.map(|h| (h, "ok")), "2.1.318");
    let p = r.start(ProbeSchedule::default());
    let t = Instant::now();
    p.hold(Duration::from_secs(15)).await;
    let held = t.elapsed();
    let hs = p.infos();
    assert!(hs.iter().all(|h| h.state == HarnessState::Ready), "{hs:#?}");
    assert!(held < Duration::from_secs(10), "the hold ends when the last first attempt does, not at 15 s: {held:?}");
    assert!(r.calls("claude-code").contains(&"session/new".to_string()), "claude-code's probe opens a throwaway session");
    assert_eq!(r.calls("codex"), ["initialize"], "the others answer initialize only");
    println!("OBSERVE warm_hold_ms={}", held.as_millis());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_first_initialize_is_broken_attempt_1_then_ready_on_attempt_2() {
    let r = rig("probe-slow", &[("dsh", "slow-first:1500"), ("pi", "ok")], "2.1.318");
    let p = r.start(sched(&[300, 5000], &[100], 8, 15_000));
    p.hold(Duration::from_secs(15)).await;
    let first = p.infos();
    let dsh = get(&first, "dsh");
    assert_eq!(dsh.state, HarnessState::Broken);
    assert!(dsh.detail.as_deref().unwrap().starts_with("probe attempt 1 failed: initialize timed out after 300 ms; retrying in 0.1 s"), "{:?}", dsh.detail);
    let mut rx = p.subscribe();
    let hs = until(&p, "dsh ready", Duration::from_secs(10), |hs| get(hs, "dsh").state == HarnessState::Ready).await;
    assert!(rx.has_changed().unwrap(), "the change was published");
    assert_eq!(get(&hs, "dsh").detail, None);
    assert_eq!(r.spawns("dsh").len(), 2, "ready on the second attempt");
    assert!(r.probe_dirs().is_empty(), "no probe-* directory survives its attempt");
    let _ = rx.borrow_and_update();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_hold_waits_at_most_hello_hold_for_a_hanging_harness() {
    let r = rig("probe-hang", &[("pi", "hang"), ("codex", "ok")], "2.1.318");
    let p = r.start(sched(&[60_000], &[100], 8, 1000));
    let t = Instant::now();
    p.hold(MS(1000)).await;
    let held = t.elapsed();
    assert!(held >= MS(1000) && held < MS(2000), "held {held:?}");
    let hs = p.infos();
    assert_eq!((get(&hs, "pi").state, get(&hs, "pi").detail.as_deref()), (HarnessState::Broken, Some("starting")));
    assert_eq!(get(&hs, "codex").state, HarnessState::Ready);
}

#[tokio::test(flavor = "multi_thread")]
async fn four_slow_first_harnesses_at_once_all_become_ready() {
    let r = rig("probe-four", &ALL.map(|h| (h, "slow-first:1500")), "2.1.318");
    let p = r.start(sched(&[400, 5000], &[200], 8, 15_000));
    p.hold(Duration::from_secs(15)).await;
    assert!(p.infos().iter().all(|h| h.state == HarnessState::Broken), "every first attempt timed out");
    until(&p, "all four ready", Duration::from_secs(15), |hs| hs.iter().all(|h| h.state == HarnessState::Ready)).await;
    for h in ALL {
        assert_eq!(r.spawns(h).len(), 2, "{h}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_harness_that_exits_1_is_spawned_exactly_max_attempts_times_on_the_backoff_schedule_then_gives_up() {
    let r = rig("probe-exit", &[("codex", "exit1")], "2.1.318");
    let backoff = [150u64, 300, 450];
    let p = r.start(sched(&[5000], &backoff, 4, 15_000));
    let hs = until(&p, "gave up", Duration::from_secs(20), |hs| get(hs, "codex").detail.as_deref().is_some_and(|d| d.starts_with("gave up"))).await;
    assert_eq!(get(&hs, "codex").detail.as_deref(), Some("gave up after 4 attempts: adapter exited before answering initialize; restart the node to retry"));
    tokio::time::sleep(MS(1500)).await;
    let spawns = r.spawns("codex");
    assert_eq!(spawns.len(), 4, "never spawned again after giving up");
    let gaps: Vec<u64> = spawns.windows(2).map(|w| w[1] - w[0]).collect();
    for (gap, want) in gaps.iter().zip(backoff) {
        assert!(*gap >= want && *gap < want + 1000, "gaps {gaps:?} follow backoff {backoff:?}");
    }
    assert!(r.probe_dirs().is_empty());
    println!("OBSERVE exit1_gaps_ms={gaps:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn claude_code_below_the_floor_is_broken_unsupported_and_never_retried() {
    let r = rig("probe-floor", &[("claude-code", "ok")], "2.1.0");
    let p = r.start(sched(&[5000], &[50], 8, 15_000));
    p.hold(Duration::from_secs(15)).await;
    let hs = p.infos();
    let c = get(&hs, "claude-code");
    assert_eq!(c.state, HarnessState::Broken);
    assert_eq!(c.version, "2.1.0");
    assert_eq!(c.detail.as_deref(), Some("Claude Code 2.1.0 is not supported by this build (needs >= 2.1.316, < 3.0.0)"));
    tokio::time::sleep(MS(500)).await;
    assert!(r.spawns("claude-code").is_empty(), "the adapter is never started for an unsupported CLI");
    assert_eq!(p.infos(), hs, "final");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_claude_cli_is_not_installed_with_the_detail_and_leftover_probe_homes_are_removed() {
    let r = rig("probe-missing", &[("claude-code", "ok"), ("pi", "ok")], "2.1.318");
    std::fs::create_dir_all(r.dir.join("tmp/probe-pi-3/stale")).unwrap();
    let p = Prober::start(r.paths.clone(), &[], ProbeSchedule::default(), &r.dir.join("tmp"), &[("claude-code", "Claude Code CLI not found".into())]);
    let hs = p.settled().await;
    let c = get(&hs, "claude-code");
    assert_eq!((c.state, c.detail.as_deref()), (HarnessState::NotInstalled, Some("Claude Code CLI not found")));
    assert_eq!(get(&hs, "pi").state, HarnessState::Ready);
    assert!(r.probe_dirs().is_empty(), "a probe home left by an earlier run is gone");
}

async fn enroll(dir: &Path, cp: &FakeCp, tree: &Path, claude: &str) -> PathBuf {
    let data = dir.join("data");
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
        .args(["enroll", "--cp", &cp.url(), "--code", "1", "--claude-bin", claude])
        .arg("--data").arg(&data).arg("--work-root").arg(dir.join("work")).arg("--harness-dir").arg(tree).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    data
}

fn harness<'a>(hello: &'a Value, id: &str) -> &'a Value {
    hello["capabilities"]["harnesses"].as_array().unwrap().iter().find(|h| h["id"] == id).unwrap()
}

/// An M4 control plane's welcome has no `capability_updates`, so the node reports a probe
/// transition by reconnecting once, 2 s after it, with the new state in the next hello. The
/// serve also runs with its system temp dir pointed at an empty directory that must stay empty.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_welcome_without_capability_updates_a_transition_makes_serve_reconnect_once_and_the_new_hello_carries_ready() {
    let dir = temp_dir("probe-serve");
    let cp = FakeCp::start("node-token-for-tests").await;
    let tree = probe_tree(&dir, &[("claude-code", "ok"), ("dsh", "slow-first:1500"), ("pi", "ok")]);
    let data = enroll(&dir, &cp, &tree, &fake_claude(&dir, "2.1.318").display().to_string()).await;
    let systmp = dir.join("systmp");
    std::fs::create_dir_all(&systmp).unwrap();
    let mut serve = tokio::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
        .arg("serve").arg("--data").arg(&data).args(["--probe-timeouts", "300,5000", "--claude-bin", "none"])
        .env_clear().env("PATH", std::env::var("PATH").unwrap()).env("TMPDIR", &systmp)
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let t = Instant::now();
    let hellos = || cp.log.lock().unwrap().hellos;
    while hellos() < 2 {
        assert!(t.elapsed() < Duration::from_secs(20), "no second hello");
        tokio::time::sleep(MS(20)).await;
    }
    let second = cp.log.lock().unwrap().last_hello.clone().unwrap();
    tokio::time::sleep(Duration::from_secs(4)).await;
    serve.start_kill().unwrap();
    let out = serve.wait_with_output().await.unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(hellos(), 2, "exactly one reconnect for one transition: {stderr}");
    assert_eq!(harness(&second, "dsh")["state"], "ready");
    assert_eq!(harness(&second, "pi")["state"], "ready");
    assert_eq!((harness(&second, "claude-code")["state"].as_str(), harness(&second, "claude-code")["detail"].as_str()), (Some("not_installed"), Some("Claude Code CLI not found")));
    let leftovers: Vec<_> = std::fs::read_dir(&systmp).unwrap().filter_map(Result::ok).map(|e| e.file_name()).collect();
    assert!(leftovers.is_empty(), "serve wrote under the system temp dir: {leftovers:?}");
    let probe_dirs: Vec<_> = std::fs::read_dir(data.join("tmp")).unwrap().filter_map(Result::ok).map(|e| e.file_name()).filter(|n| n.to_string_lossy().starts_with("probe-")).collect();
    assert!(probe_dirs.is_empty(), "{probe_dirs:?}");
    assert!(stderr.contains("serve: harness dsh Broken probe attempt 1 failed: initialize timed out after 300 ms"), "{stderr}");
    assert_eq!(stderr.matches("connector: reconnecting to report harness state: control plane does not accept capabilities").count(), 1, "{stderr}");
    println!("OBSERVE reconnect_hello_after_ms={}", t.elapsed().as_millis());
}

/// With an M5 control plane (welcome carries `capability_updates`), the same transition is
/// reported in a `capabilities` frame on the open link: one hello, no reconnect. `--status-lines`
/// puts only `STATUS` lines on stdout, each a `NodeStatusLine`.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_welcome_with_capability_updates_a_transition_is_one_capabilities_frame_and_status_lines_are_the_only_stdout() {
    let dir = temp_dir("probe-caps");
    let cp = FakeCp::start("node-token-for-tests").await;
    cp.set_script(common::Script { capability_updates: true, ..Default::default() });
    let tree = probe_tree(&dir, &[("dsh", "slow-first:1500"), ("pi", "ok")]);
    let data = enroll(&dir, &cp, &tree, "none").await;
    let mut serve = tokio::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
        .arg("serve").arg("--data").arg(&data).args(["--probe-timeouts", "300,5000", "--claude-bin", "none", "--status-lines"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let t = Instant::now();
    let frames = || cp.log.lock().unwrap().capabilities.clone();
    while frames().is_empty() {
        assert!(t.elapsed() < Duration::from_secs(20), "no capabilities frame");
        tokio::time::sleep(MS(20)).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    serve.start_kill().unwrap();
    let out = serve.wait_with_output().await.unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    let hello = cp.log.lock().unwrap().last_hello.clone().unwrap();
    assert_eq!(cp.log.lock().unwrap().hellos, 1, "no reconnect: {stderr}");
    assert_eq!(harness(&hello, "dsh")["state"], "broken");
    assert_eq!(harness(&hello, "dsh")["probe"]["attempt"], 1, "{hello}");
    assert!(harness(&hello, "dsh")["probe"]["next_at"].is_string(), "{hello}");
    let frames = frames();
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert!(alethio_protocol::parse_node_to_cp(&frames[0].to_string()).is_ok());
    assert_eq!(harness(&frames[0], "dsh")["state"], "ready", "{}", frames[0]);
    let stdout = String::from_utf8(out.stdout).unwrap();
    let mut kinds = Vec::new();
    for line in stdout.lines() {
        let json = line.strip_prefix("STATUS ").unwrap_or_else(|| panic!("non-STATUS stdout line {line:?}"));
        let parsed: alethio_protocol::NodeStatusLine = serde_json::from_str(json).unwrap();
        kinds.push(match parsed {
            alethio_protocol::NodeStatusLine::Peer { verified, .. } => format!("peer:{verified}"),
            alethio_protocol::NodeStatusLine::Link { state, .. } => format!("link:{state:?}"),
            alethio_protocol::NodeStatusLine::Harnesses { harnesses } => format!("harnesses:{}", harnesses.iter().find(|h| h.id.as_str() == "dsh").map(|h| format!("{:?}", h.state)).unwrap_or_default()),
        });
    }
    assert_eq!(kinds.first().map(String::as_str), Some("peer:true"), "{kinds:?}");
    assert!(kinds.contains(&"link:Connected".to_string()), "{kinds:?}");
    assert_eq!(kinds.last().map(String::as_str), Some("harnesses:Ready"), "{kinds:?}");
    println!("OBSERVE status_lines={kinds:?}");
}

/// A provider key stored with `secrets set` while serving (the desktop's setup window does this)
/// makes that provider's models available in a `capabilities` frame, with no restart: before it,
/// every client's New task offered them disabled until the node restarted.
#[tokio::test(flavor = "multi_thread")]
async fn a_provider_key_set_while_serving_reports_its_models_available_in_a_capabilities_frame() {
    let dir = temp_dir("probe-key");
    let cp = FakeCp::start("node-token-for-tests").await;
    cp.set_script(common::Script { capability_updates: true, ..Default::default() });
    let tree = probe_tree(&dir, &[("pi", "ok")]);
    let data = enroll(&dir, &cp, &tree, "none").await;
    let mut serve = tokio::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
        .arg("serve").arg("--data").arg(&data).args(["--claude-bin", "none"])
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let t = Instant::now();
    while cp.log.lock().unwrap().last_hello.is_none() {
        assert!(t.elapsed() < Duration::from_secs(20), "no hello");
        tokio::time::sleep(MS(20)).await;
    }
    let hello = cp.log.lock().unwrap().last_hello.clone().unwrap();
    let deepseek = |caps: &Value| -> Vec<bool> {
        caps["capabilities"]["gateway"]["models"].as_array().unwrap().iter().filter(|m| m["provider"] == "deepseek").map(|m| m["available"].as_bool().unwrap()).collect()
    };
    assert!(!deepseek(&hello).is_empty() && deepseek(&hello).iter().all(|a| !a), "{hello}");
    let mut set = std::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
        .args(["secrets", "set", "provider/deepseek", "--stdin"]).arg("--data").arg(&data)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    std::io::Write::write_all(&mut set.stdin.take().unwrap(), b"sk-test-deepseek").unwrap();
    assert!(set.wait().unwrap().success());
    let set_at = Instant::now();
    let frame = loop {
        if let Some(f) = cp.log.lock().unwrap().capabilities.iter().find(|f| deepseek(f).iter().any(|a| *a)).cloned() {
            break f;
        }
        assert!(set_at.elapsed() < Duration::from_secs(10), "no capabilities frame with deepseek available");
        tokio::time::sleep(MS(50)).await;
    };
    assert!(alethio_protocol::parse_node_to_cp(&frame.to_string()).is_ok());
    assert!(deepseek(&frame).iter().all(|a| *a), "{frame}");
    assert_eq!(cp.log.lock().unwrap().hellos, 1, "no reconnect");
    serve.start_kill().unwrap();
    println!("OBSERVE key_to_frame_ms={}", set_at.elapsed().as_millis());
}
