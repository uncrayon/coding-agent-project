mod common;

use std::time::{Duration, Instant};

use common::{FakeCp, temp_dir};
use serde_json::Value;

const TOKEN: &str = "node-token-for-tests";

/// A node enrolled on `cp`, and `serve` for it with a clean environment.
fn enrolled(dir: &std::path::Path, cp: &FakeCp) -> tokio::process::Command {
    let bin = env!("CARGO_BIN_EXE_alethio-node");
    let harness = common::fake_harness_dir(dir);
    let (data, work) = (dir.join("data"), dir.join("work"));
    let claude = common::fake_claude(dir, "2.1.318");
    let enroll = std::process::Command::new(bin)
        .args(["enroll", "--cp", &cp.url(), "--code", "1", "--claude-bin", claude.to_str().unwrap()])
        .arg("--data").arg(&data).arg("--work-root").arg(&work).arg("--harness-dir").arg(&harness).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(enroll.status.success(), "{}", String::from_utf8_lossy(&enroll.stderr));
    let mut serve = tokio::process::Command::new(bin);
    serve.arg("serve").arg("--data").arg(&data).env_clear().env("PATH", std::env::var("PATH").unwrap()).kill_on_drop(true);
    serve
}

async fn hello_of(self_test: Option<&str>) -> Value {
    let dir = temp_dir("features");
    let cp = FakeCp::start(TOKEN).await;
    let mut serve = enrolled(&dir, &cp);
    if let Some(v) = self_test {
        serve.env("ALETHIO_TEST_PEER_SELF_TEST", v);
    }
    let mut serve = serve.spawn().unwrap();
    let t = Instant::now();
    let hello = loop {
        if let Some(h) = cp.log.lock().unwrap().last_hello.clone() {
            break h;
        }
        assert!(t.elapsed() < Duration::from_secs(30), "no hello");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    serve.kill().await.unwrap();
    hello
}

fn features(hello: &Value) -> Vec<&str> {
    hello["capabilities"]["features"].as_array().unwrap().iter().map(|f| f.as_str().unwrap()).collect()
}

fn claude(hello: &Value) -> &Value {
    hello["capabilities"]["harnesses"].as_array().unwrap().iter().find(|h| h["id"] == "claude-code").unwrap()
}

#[tokio::test(flavor = "multi_thread")]
#[cfg(feature = "test-auto-allow")]
async fn a_node_whose_peer_self_test_fails_advertises_neither_agents_nor_leases_and_its_harnesses_are_broken() {
    let hello = hello_of(Some("fail")).await;
    assert_eq!(features(&hello), ["capabilities", "endpoints", "logins", "logins_anthropic"]);
    let h = claude(&hello);
    assert_eq!(h["state"], "broken");
    assert_eq!(h["detail"], "peer binding unavailable: forced by ALETHIO_TEST_PEER_SELF_TEST");
    let codex = hello["capabilities"]["harnesses"].as_array().unwrap().iter().find(|h| h["id"] == "codex").unwrap();
    assert_eq!(codex["state"], "not_installed", "a harness that is not installed stays not_installed");
}

/// The check `ci-mac-check.sh` makes on the release binary, made here on the test build's own.
#[test]
fn a_build_without_test_fake_upstream_carries_no_test_only_switch_name() {
    let bin = std::fs::read(env!("CARGO_BIN_EXE_alethio-node")).unwrap();
    let names = ["--gateway-profile", "--no-sandbox", "--registration", "--plan-data", "ALETHIO_TEST_OPENAI", "ALETHIO_TEST_REDACT_OFF", "ALETHIO_TEST_PLANT_TOKEN"];
    let found: Vec<&str> = names.into_iter().filter(|n| bin.windows(n.len()).any(|w| w == n.as_bytes())).collect();
    if cfg!(feature = "test-fake-upstream") {
        assert_eq!(found, names);
    } else {
        assert_eq!(found, Vec::<&str>::new());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_node_whose_peer_self_test_passes_advertises_agents_and_leases() {
    let hello = hello_of(None).await;
    assert_eq!(features(&hello), ["agents", "capabilities", "endpoints", "leases", "logins", "logins_anthropic", "mixed_funding_v1"]);
    assert_eq!(claude(&hello)["state"], "ready");
}

/// A test build's `serve` never reaches the login keychain: its Cloudflare key store is the key
/// file an e2e names, or else a key in memory.
#[cfg(any(feature = "test-auto-allow", feature = "test-fake-upstream"))]
#[tokio::test(flavor = "multi_thread")]
async fn a_test_builds_serve_keeps_the_cloudflare_key_out_of_the_keychain() {
    use tokio::io::AsyncBufReadExt;
    let dir = temp_dir("features-cf-keys");
    let cp = FakeCp::start(TOKEN).await;
    let mut serve = enrolled(&dir, &cp);
    let key_file = dir.join("cf-test-key");
    for (file, store) in [(None, "memory"), (Some(&key_file), "key file")] {
        if let Some(f) = file {
            serve.env("ALETHIO_TEST_CF_KEY_FILE", f);
        }
        let mut child = serve.stderr(std::process::Stdio::piped()).spawn().unwrap();
        let mut lines = tokio::io::BufReader::new(child.stderr.take().unwrap()).lines();
        let reported = tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(l) = lines.next_line().await.unwrap() {
                if let Some(kind) = l.strip_prefix("serve: cloudflare key store ") {
                    return kind.to_string();
                }
            }
            panic!("serve exited without naming its Cloudflare key store");
        })
        .await
        .expect("serve names its Cloudflare key store");
        assert_eq!(reported, store);
        child.kill().await.unwrap();
    }
}
