//! Claude Code at run time (docs/M5-PLAN.md §1.8). The bundle carries the claude-code adapter
//! without the Claude Agent SDK; when the user's `claude` is supported, the shell fetches the pinned
//! SDK tarball from the npm registry once, checks its sha512 before unpacking, and assembles
//! `<app-data>/harness/claude-code`. Nothing else is installed: the SDK's platform packages, which
//! carry a Claude Code binary, are never fetched, and the node points the adapter at the user's CLI.

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use sha2::{Digest, Sha512};

/// `bundle-manifest.json`'s `claude_sdk`: the tarball, its `sha512-<base64>` integrity from
/// pnpm-lock.yaml, and the directory of the base tree the package unpacks into.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct Sdk {
    pub tarball: String,
    pub integrity: String,
    pub dir: String,
}

const STAMP: &str = ".alethio-sdk-integrity";

pub fn integrity_of(bytes: &[u8]) -> String {
    format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes)))
}

/// Assembles `dest` from `base` and the fetched SDK. An existing tree whose stamp names the same
/// integrity is kept. On any failure `dest` is left as it was and the reason is returned.
pub fn assemble(base: &Path, dest: &Path, tmp: &Path, sdk: &Sdk, fetch: &dyn Fn(&str) -> Result<Vec<u8>, String>) -> Result<(), String> {
    if std::fs::read_to_string(dest.join(STAMP)).is_ok_and(|s| s == sdk.integrity) && dest.join(&sdk.dir).join("package.json").is_file() {
        return Ok(());
    }
    let bytes = fetch(&sdk.tarball)?;
    let got = integrity_of(&bytes);
    if got != sdk.integrity {
        return Err(format!("the Claude Agent SDK from {} has integrity {got}, expected {}; refused", sdk.tarball, sdk.integrity));
    }
    let staging = dest.with_extension("tmp");
    let io = |what: &str, e: io::Error| format!("{what}: {e}");
    let _ = std::fs::remove_dir_all(&staging);
    copy_tree(base, &staging).map_err(|e| io("copying the claude-code base", e))?;
    let tgz = tmp.join(format!("claude-agent-sdk-{}.tgz", std::process::id()));
    std::fs::write(&tgz, &bytes).map_err(|e| io("writing the SDK tarball", e))?;
    let into = staging.join(&sdk.dir);
    std::fs::create_dir_all(&into).map_err(|e| io("creating the SDK directory", e))?;
    let out = crate::session_bus::as_launched(std::process::Command::new("tar").arg("-xzf").arg(&tgz).arg("-C").arg(&into).arg("--strip-components=1")).output();
    let _ = std::fs::remove_file(&tgz);
    match out {
        Ok(o) if o.status.success() => {}
        Ok(o) => return Err(format!("unpacking the SDK: tar exited {}: {}", o.status, String::from_utf8_lossy(&o.stderr).trim())),
        Err(e) => return Err(io("running tar", e)),
    }
    std::fs::write(staging.join(STAMP), &sdk.integrity).map_err(|e| io("writing the stamp", e))?;
    let _ = std::fs::remove_dir_all(dest);
    std::fs::rename(&staging, dest).map_err(|e| io("moving the assembled tree into place", e))
}

fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let (src, dst) = (e.path(), to.join(e.file_name()));
        let ft = e.file_type()?;
        if ft.is_dir() {
            copy_tree(&src, &dst)?;
        } else if ft.is_symlink() {
            #[cfg(unix)]
            std::os::unix::fs::symlink(std::fs::read_link(&src)?, &dst)?;
        } else {
            std::fs::copy(&src, &dst)?;
            // The bundle's files are read-only; the copy must stay writable so a later launch can replace it.
            let mut perm = std::fs::metadata(&dst)?.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perm.set_readonly(false);
            std::fs::set_permissions(&dst, perm)?;
        }
    }
    Ok(())
}

/// GET over HTTPS through the shell's proxy settings, trusting `SSL_CERT_FILE` as well as the
/// platform's roots. Runs on its own thread so it never blocks inside an async runtime.
pub fn fetch(url: &str) -> Result<Vec<u8>, String> {
    let url = url.to_string();
    std::thread::spawn(move || -> Result<Vec<u8>, String> {
        let mut b = reqwest::blocking::Client::builder().connect_timeout(Duration::from_secs(20)).timeout(Duration::from_secs(180));
        if let Ok(path) = std::env::var("SSL_CERT_FILE")
            && let Ok(pem) = std::fs::read(&path)
            && let Ok(certs) = reqwest::Certificate::from_pem_bundle(&pem)
        {
            b = b.tls_certs_merge(certs);
        }
        let client = b.build().map_err(|e| format!("http client: {e}"))?;
        let r = client.get(&url).send().map_err(|e| format!("GET {url}: {e}"))?;
        if !r.status().is_success() {
            return Err(format!("GET {url}: {}", r.status()));
        }
        Ok(r.bytes().map_err(|e| format!("GET {url}: {e}"))?.to_vec())
    })
    .join()
    .unwrap_or_else(|_| Err("the fetch thread panicked".into()))
}

/// Where the base tree sits in the bundle, if this build has one (a dev build may not).
pub fn base(resources: &Path, manifest: &serde_json::Value) -> Option<PathBuf> {
    let rel = manifest["claude_code_base"].as_str().unwrap_or("harness-base/claude-code");
    let p = resources.join(rel);
    p.is_dir().then_some(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tarball(dir: &Path) -> Vec<u8> {
        let pkg = dir.join("package");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(pkg.join("package.json"), r#"{"name":"@anthropic-ai/claude-agent-sdk","version":"0.0.1"}"#).unwrap();
        let out = dir.join("sdk.tgz");
        assert!(std::process::Command::new("tar").arg("-czf").arg(&out).arg("-C").arg(dir).arg("package").status().unwrap().success());
        std::fs::read(out).unwrap()
    }

    fn rig() -> (tempfile::TempDir, PathBuf, PathBuf, Sdk, Vec<u8>) {
        let d = tempfile::tempdir().unwrap();
        let base = d.path().join("base");
        std::fs::create_dir_all(base.join("node_modules/@agentclientprotocol/claude-agent-acp")).unwrap();
        std::fs::write(base.join("node_modules/@agentclientprotocol/claude-agent-acp/index.js"), "x").unwrap();
        let bytes = tarball(d.path());
        let sdk = Sdk { tarball: "https://registry.example/sdk.tgz".into(), integrity: integrity_of(&bytes), dir: "node_modules/@anthropic-ai/claude-agent-sdk".into() };
        (d, base.clone(), base.parent().unwrap().join("harness/claude-code"), sdk, bytes)
    }

    #[test]
    fn a_fetched_sdk_whose_integrity_matches_is_unpacked_into_its_slot_and_reused_after() {
        let (d, base, dest, sdk, bytes) = rig();
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        let calls = std::cell::Cell::new(0);
        let fetch = |_: &str| {
            calls.set(calls.get() + 1);
            Ok(bytes.clone())
        };
        assemble(&base, &dest, d.path(), &sdk, &fetch).unwrap();
        assert!(dest.join("node_modules/@anthropic-ai/claude-agent-sdk/package.json").is_file());
        assert!(dest.join("node_modules/@agentclientprotocol/claude-agent-acp/index.js").is_file());
        assemble(&base, &dest, d.path(), &sdk, &fetch).unwrap();
        assert_eq!(calls.get(), 1, "the second launch reuses the tree");
    }

    #[test]
    fn a_tampered_tarball_is_refused_and_nothing_is_assembled() {
        let (d, base, dest, sdk, mut bytes) = rig();
        bytes[20] ^= 1;
        let err = assemble(&base, &dest, d.path(), &sdk, &|_| Ok(bytes.clone())).unwrap_err();
        assert!(err.contains("refused"), "{err}");
        assert!(!dest.exists() && !dest.with_extension("tmp").exists());
    }
}
