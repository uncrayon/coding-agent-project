//! Per-harness launch profiles (M0-3). The env starts empty: a short allowlist passes through
//! from the node's own env, and the profile adds the rest. The node token is never in it.

use std::path::{Path, PathBuf};

use alethio_protocol::{HarnessId, HarnessInfo};

use crate::process::LaunchSpec;

/// Passed through from the node's env to every harness, when set.
const BASE_ALLOW: [&str; 12] = [
    "PATH",
    "LANG",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "NODE_OPTIONS",
    "NODE_USE_ENV_PROXY",
];

/// Where the node finds harness binaries; recorded in `identity` at enroll.
#[derive(Clone, Debug)]
pub struct HarnessPaths {
    pub node_bin: PathBuf,
    pub harness_dir: PathBuf,
    pub claude_bin: PathBuf,
}

/// Program, args and the profile's own env.
type Built = (PathBuf, Vec<String>, Vec<(String, String)>);

struct Profile {
    /// Passed through from the node's env on top of [`BASE_ALLOW`].
    allow: &'static [&'static str],
    build: fn(&HarnessPaths, &str, &Path) -> Built,
}

fn claude_code(paths: &HarnessPaths, model: &str, home: &Path) -> Built {
    let h = |p: &str| home.join(p).display().to_string();
    let env = [
        ("HOME", home.display().to_string()),
        ("CLAUDE_CONFIG_DIR", h(".claude")),
        ("CLAUDE_CODE_EXECUTABLE", paths.claude_bin.display().to_string()),
        ("ANTHROPIC_MODEL", model.into()),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL", model.into()),
        ("ANTHROPIC_DEFAULT_SONNET_MODEL", model.into()),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", model.into()),
        ("ANTHROPIC_SMALL_FAST_MODEL", model.into()),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
        ("DISABLE_AUTOUPDATER", "1".into()),
        ("CLAUDE_AGENT_LOGS", h("adapter-logs")),
        ("TERM", "dumb".into()),
    ];
    (paths.node_bin.clone(), vec![adapter_entry(paths).display().to_string()], env.into_iter().map(|(k, v)| (k.into(), v)).collect())
}

/// The Claude profile under a shell that leaves a background `sleep` in the harness group,
/// so a test can see whether the whole group dies.
#[cfg(feature = "test-auto-allow")]
fn test_panic(paths: &HarnessPaths, model: &str, home: &Path) -> Built {
    let (program, args, env) = claude_code(paths, model, home);
    let script = r#"sleep 600 & exec "$0" "$@""#.to_string();
    let args = ["-c".to_string(), script, program.display().to_string()].into_iter().chain(args).collect();
    ("/bin/sh".into(), args, env)
}

fn adapter_dir(paths: &HarnessPaths) -> PathBuf {
    paths.harness_dir.join("claude-code/node_modules/@agentclientprotocol/claude-agent-acp")
}

fn adapter_entry(paths: &HarnessPaths) -> PathBuf {
    adapter_dir(paths).join("dist/index.js")
}

/// The profile table. M1 knows one harness.
fn profile(harness: &HarnessId) -> Option<Profile> {
    match harness.as_str() {
        "claude-code" => Some(Profile { allow: &["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"], build: claude_code }),
        #[cfg(feature = "test-auto-allow")]
        "test-panic" => Some(Profile { allow: &[], build: test_panic }),
        _ => None,
    }
}

/// The full launch: program, args, env and cwd. `node_env` reads the node's own env.
pub fn launch(
    harness: &HarnessId,
    model: &str,
    paths: &HarnessPaths,
    home: &Path,
    cwd: &Path,
    node_env: impl Fn(&str) -> Option<String>,
) -> Result<LaunchSpec, String> {
    let p = profile(harness).ok_or_else(|| format!("unsupported harness {harness}"))?;
    let (program, args, extra) = (p.build)(paths, model, home);
    let mut env: Vec<(String, String)> =
        BASE_ALLOW.iter().chain(p.allow).filter_map(|k| node_env(k).map(|v| (k.to_string(), v))).collect();
    env.extend(extra);
    Ok(LaunchSpec { program, args, env, cwd: cwd.to_path_buf() })
}

/// What `hello` reports for each harness the node can run.
pub fn harness_infos(paths: &HarnessPaths, models: &[String]) -> Vec<HarnessInfo> {
    let adapter_version = std::fs::read_to_string(adapter_dir(paths).join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v["version"].as_str().map(str::to_string))
        .unwrap_or_else(|| "missing".into());
    vec![HarnessInfo {
        id: HarnessId::parse("claude-code").expect("valid"),
        version: claude_version(&paths.claude_bin).unwrap_or_else(|| "missing".into()),
        adapter_version,
        models: models.to_vec(),
    }]
}

pub fn claude_version(claude_bin: &Path) -> Option<String> {
    let home = std::env::temp_dir().join(format!("alethio-version-{}", std::process::id()));
    std::fs::create_dir_all(&home).ok()?;
    let out = std::process::Command::new(claude_bin)
        .arg("--version")
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", &home)
        .env("CLAUDE_CONFIG_DIR", home.join(".claude"))
        .output()
        .ok()?;
    let _ = std::fs::remove_dir_all(&home);
    String::from_utf8(out.stdout).ok()?.split_whitespace().next().map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths() -> HarnessPaths {
        HarnessPaths { node_bin: "/usr/bin/node".into(), harness_dir: "/h".into(), claude_bin: "/opt/claude".into() }
    }

    #[test]
    fn env_is_allowlist_plus_profile_only() {
        let node_env = |k: &str| match k {
            "PATH" => Some("/bin".to_string()),
            "ANTHROPIC_AUTH_TOKEN" => Some("proxy-injected".to_string()),
            "ALETHIO_NODE_TOKEN" | "CLAUDE_CODE_SESSION" | "SECRET" => Some("leak".to_string()),
            _ => None,
        };
        let spec = launch(&HarnessId::parse("claude-code").unwrap(), "deepseek-flash", &paths(), Path::new("/home/x"), Path::new("/wt"), node_env).unwrap();
        assert!(spec.env.iter().all(|(_, v)| v != "leak"));
        assert!(spec.env.contains(&("ANTHROPIC_MODEL".into(), "deepseek-flash".into())));
        assert!(spec.env.contains(&("ANTHROPIC_AUTH_TOKEN".into(), "proxy-injected".into())));
        assert!(spec.env.contains(&("HOME".into(), "/home/x".into())));
        assert_eq!(spec.args, vec!["/h/claude-code/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"]);
        assert_eq!(spec.cwd, PathBuf::from("/wt"));
    }

    #[test]
    fn unknown_harness_is_refused() {
        assert!(launch(&HarnessId::parse("dsh").unwrap(), "m", &paths(), Path::new("/"), Path::new("/"), |_| None).is_err());
    }
}
