//! Model provider keys: set through `alethio-node secrets set --stdin`, listed by name only.
//! A key travels setup page, IPC, this function and the child's stdin, and nothing else: no
//! argument, environment variable, log line or file the shell writes.

use std::io::Write;
use std::process::{Command, Stdio};

use alethio_protocol::{ProviderId, ProviderKeyView, SetProviderKeyReply, SetProviderKeyRequest};

use crate::dirs::AppDirs;
use crate::stack::{self, HostEnv, Paths};

const MAX_KEY_BYTES: usize = 4096;

/// Why a key is refused before it reaches the node, if it is.
pub fn refuse(req: &SetProviderKeyRequest, providers: &[ProviderId]) -> Option<String> {
    if !providers.contains(&req.provider) {
        return Some(format!("{} is not a provider this build takes keys for", req.provider.as_str()));
    }
    let k = req.key.trim();
    if k.is_empty() {
        return Some("the key is empty".into());
    }
    if k.len() > MAX_KEY_BYTES || k.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Some("that does not look like an API key (spaces, line breaks or over 4 KB)".into());
    }
    None
}

pub fn set(paths: &Paths, dirs: &AppDirs, host: &HostEnv, req: SetProviderKeyRequest, providers: &[ProviderId]) -> SetProviderKeyReply {
    if let Some(reason) = refuse(&req, providers) {
        return SetProviderKeyReply::Rejected { reason };
    }
    let provider = req.provider.clone();
    let name = format!("provider/{}", provider.as_str());
    let child = Command::new(&paths.alethio_node)
        .args(["secrets", "set", &name, "--stdin", "--data"])
        .arg(&dirs.node)
        .env_clear()
        .envs(stack::node_env(host, dirs, paths))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else {
        return SetProviderKeyReply::Rejected { reason: "could not start alethio-node".into() };
    };
    let wrote = child.stdin.take().map(|mut s| s.write_all(req.key.trim().as_bytes())).is_some_and(|r| r.is_ok());
    drop(req);
    match child.wait() {
        Ok(s) if s.success() && wrote => SetProviderKeyReply::Saved { provider },
        _ => SetProviderKeyReply::Rejected { reason: "the node did not store the key; see logs".into() },
    }
}

/// One view per provider this build takes keys for: set or not, never the value.
pub fn views(stored: &[String], providers: &[ProviderId]) -> Vec<ProviderKeyView> {
    providers.iter().map(|p| ProviderKeyView { provider: p.clone(), set: stored.iter().any(|s| s == p.as_str()) }).collect()
}
