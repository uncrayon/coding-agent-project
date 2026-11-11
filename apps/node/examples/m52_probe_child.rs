//! A test-only child for P0-A rows 14 and 20 (docs/M5.2-PLAN.md §5), built and signed by
//! `scripts/probe/m52-probe.mjs`. Never shipped.
//!
//!   m52_probe_child build                       the build tag, so two builds differ
//!   m52_probe_child sleep <seconds>             row 14's target, signed with get-task-allow
//!   m52_probe_child keychain <create|write|read|delete> <keychain path> [<service>]
//!   m52_probe_child profile                     U4's `--generated`: the node's own spec and
//!                                               profile for the dirs on stdin
//!
//! The keychain verbs act only on the throwaway keychain file at the given path. Stdin carries
//! its password, then the item's random value, one per line; neither is ever printed. `read`
//! runs with user interaction disabled, so an item whose ACL would ask the user answers
//! `read=interaction_not_allowed` or `read=auth_failed` instead of raising a dialog.

#[cfg(target_os = "macos")]
fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["build"] => println!("build={}", option_env!("M52_PROBE_BUILD").unwrap_or("none")),
        ["sleep", s] => std::thread::sleep(std::time::Duration::from_secs(s.parse().unwrap_or(60))),
        ["keychain", verb, path, rest @ ..] => println!("{}", keychain::run(verb, path, rest.first().copied())),
        ["profile"] => match generated::run() {
            Ok(out) => println!("{out}"),
            Err(e) => {
                eprintln!("profile: {e}");
                return std::process::ExitCode::from(2);
            }
        },
        _ => {
            eprintln!("usage: m52_probe_child build | sleep <s> | keychain <create|write|read|delete> <path> [<service>] | profile");
            return std::process::ExitCode::from(3);
        }
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(not(target_os = "macos"))]
fn main() {}

/// The node's `spec()` over the bundled data files, and `profile()`, for dirs the probe laid
/// out. Stdin: `{home, data_dir, work_root, harness_dir, cp_storage, user_temp, user_cache,
/// credential_env, session, repo, network}`; `repo` names `<work_root>/repos/<repo>` for a git
/// worktree and is null for a clone. Stdout: `{argv, env}`, where `argv` is what follows
/// `sandbox-exec` before `--` and `env` is what the node's launch sets on top.
#[cfg(target_os = "macos")]
mod generated {
    use std::path::PathBuf;

    use alethio_node::process::sandbox::{Network, NodeDirs, SandboxData, SessionRef, SessionWorkspace, profile, spec};

    pub fn run() -> Result<String, String> {
        let mut text = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut text).map_err(|e| e.to_string())?;
        let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let path = |k: &str| v[k].as_str().map(PathBuf::from).ok_or(format!("missing {k}"));
        let node = NodeDirs {
            home: path("home")?,
            data_dir: path("data_dir")?,
            work_root: path("work_root")?,
            harness_dir: path("harness_dir")?,
            cp_storage: v["cp_storage"].as_str().map(PathBuf::from),
            user_temp: path("user_temp")?,
            user_cache: path("user_cache")?,
            credential_env: v["credential_env"].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(PathBuf::from)).collect(),
        };
        let workspace = match v["repo"].as_str() {
            Some(repo) => SessionWorkspace::GitWorktree { repo: repo.into() },
            None => SessionWorkspace::Repo,
        };
        let network = if v["network"] == "loopback_only" { Network::LoopbackOnly } else { Network::Any };
        let session = SessionRef { ulid: v["session"].as_str().ok_or("missing session")?.into(), workspace };
        let s = spec(&SandboxData::bundled(), &node, &session, network)?;
        let (text, params) = profile(&s);
        let mut argv = vec!["-p".to_string(), text];
        for (name, p) in params {
            argv.push("-D".into());
            argv.push(format!("{name}={}", p.to_str().ok_or("a parameter is not UTF-8")?));
        }
        Ok(serde_json::json!({ "argv": argv, "env": s.env }).to_string())
    }
}

#[cfg(target_os = "macos")]
mod keychain {
    use security_framework::os::macos::keychain::{CreateOptions, KeychainSettings, SecKeychain};

    const ACCOUNT: &str = "m52-probe";
    const ERR_INTERACTION_NOT_ALLOWED: i32 = -25308;
    const ERR_ITEM_NOT_FOUND: i32 = -25300;
    /// What the item's ACL answers an unlisted app when it may not ask the user (errSecAuthFailed).
    const ERR_AUTH_FAILED: i32 = -25293;

    fn stdin_lines() -> (String, String) {
        let mut text = String::new();
        let _ = std::io::Read::read_to_string(&mut std::io::stdin(), &mut text);
        let mut lines = text.lines();
        (lines.next().unwrap_or_default().to_string(), lines.next().unwrap_or_default().to_string())
    }

    fn open(path: &str, password: &str) -> Result<SecKeychain, i32> {
        let mut k = SecKeychain::open(path).map_err(|e| e.code())?;
        k.unlock(Some(password)).map_err(|e| e.code())?;
        Ok(k)
    }

    pub fn run(verb: &str, path: &str, service: Option<&str>) -> String {
        let (password, value) = stdin_lines();
        let service = service.unwrap_or("dev.alethio.m52-probe.row20");
        let r: Result<String, i32> = match verb {
            "create" => CreateOptions::new().password(&password).create(path).map_err(|e| e.code()).and_then(|mut k| {
                let mut s = KeychainSettings::new();
                s.set_lock_on_sleep(false);
                s.set_lock_interval(None);
                k.set_settings(&s).map_err(|e| e.code())?;
                Ok("created".into())
            }),
            "write" => open(path, &password).and_then(|k| k.add_generic_password(service, ACCOUNT, value.as_bytes()).map_err(|e| e.code())).map(|()| "written".into()),
            "read" => {
                let _no_ui = SecKeychain::disable_user_interaction();
                match open(path, &password) {
                    Err(code) => Ok(format!("unlock=error {code}")),
                    Ok(k) => match k.find_generic_password(service, ACCOUNT).map_err(|e| e.code()) {
                        Ok((data, _)) => Ok(if data.as_ref() == value.as_bytes() { "read=match" } else { "read=mismatch" }.into()),
                        Err(ERR_INTERACTION_NOT_ALLOWED) => Ok("read=interaction_not_allowed".into()),
                        Err(ERR_AUTH_FAILED) => Ok("read=auth_failed".into()),
                        Err(ERR_ITEM_NOT_FOUND) => Ok("read=not_found".into()),
                        Err(code) => Err(code),
                    },
                }
            }
            "delete" => open(path, &password).and_then(|k| k.find_generic_password(service, ACCOUNT).map_err(|e| e.code())).map(|(_, item)| {
                item.delete();
                "deleted".into()
            }),
            _ => Ok("usage".into()),
        };
        r.unwrap_or_else(|code| format!("error {code}"))
    }
}
