//! The node commands the desktop shell reads (§1.6): `identity` and `secrets list`.

mod common;

use std::process::{Command, Stdio};

use common::{FakeCp, temp_dir};

const BIN: &str = env!("CARGO_BIN_EXE_alethio-node");

fn run(args: &[&str], data: &std::path::Path, stdin: Option<&str>) -> String {
    let mut c = Command::new(BIN).args(args).arg("--data").arg(data).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    if let Some(s) = stdin {
        use std::io::Write as _;
        c.stdin.take().unwrap().write_all(s.as_bytes()).unwrap();
    }
    let out = c.wait_with_output().unwrap();
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn identity_prints_not_enrolled_then_identity_after_enroll() {
    let dir = temp_dir("identity");
    let data = dir.join("data");
    assert_eq!(run(&["identity"], &data, None), "NOT_ENROLLED\n");
    assert!(!data.join("node.sqlite").exists(), "identity creates no database");
    let cp = FakeCp::start("node-token-for-tests").await;
    let enroll = Command::new(BIN)
        .args(["enroll", "--cp", &cp.url(), "--code", "1", "--claude-bin", "none", "--name", "desk"])
        .arg("--data").arg(&data).arg("--work-root").arg(dir.join("work")).arg("--harness-dir").arg(dir.join("h")).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(enroll.status.success(), "{}", String::from_utf8_lossy(&enroll.stderr));
    assert_eq!(run(&["identity"], &data, None), format!("IDENTITY {} cp={} name=desk\n", cp.node, cp.url()));
}

#[test]
fn secrets_list_prints_names_and_never_values() {
    let data = temp_dir("secrets-list").join("data");
    assert_eq!(run(&["secrets", "list"], &data, None), "");
    run(&["secrets", "set", "provider/deepseek", "--stdin"], &data, Some("sk-deepseek-value-1\n"));
    run(&["secrets", "set", "provider/openrouter", "--stdin"], &data, Some("sk-or-value-2"));
    run(&["secrets", "set", "a2a/helper/token", "--stdin"], &data, Some("a2a-value-3"));
    let out = run(&["secrets", "list"], &data, None);
    assert_eq!(out, "SECRET a2a/helper/token\nSECRET provider/deepseek\nSECRET provider/openrouter\n");
    for v in ["sk-deepseek-value-1", "sk-or-value-2", "a2a-value-3"] {
        assert!(!out.contains(v));
    }
}
