//! Finds the user's own Claude Code CLI. The bundle never carries one.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use alethio_protocol::{ClaudeCli, SdkState};

/// The install line from Anthropic's Claude Code docs.
pub const INSTALL: &str = "curl -fsSL https://claude.ai/install.sh | bash";
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);

/// `[floor, ceiling)` of `claude --version`, from the bundle manifest's `claude_cli`.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct Range {
    pub floor: String,
    pub ceiling: String,
}

pub fn parse_version(s: &str) -> Option<(u64, u64, u64)> {
    let mut it = s.trim().split('.').map(|p| p.parse::<u64>().ok());
    let v = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then_some(v)
}

impl Range {
    pub fn contains(&self, v: &str) -> bool {
        match (parse_version(v), parse_version(&self.floor), parse_version(&self.ceiling)) {
            (Some(v), Some(f), Some(c)) => f <= v && v < c,
            _ => false,
        }
    }
}

/// The fixed places to look, in order, before asking the login shell.
pub fn candidates(path_env: Option<&OsStr>, home: Option<&Path>) -> Vec<PathBuf> {
    let mut c: Vec<PathBuf> = path_env.map(|p| std::env::split_paths(p).filter(|d| d.is_absolute()).map(|d| d.join("claude")).collect()).unwrap_or_default();
    if let Some(h) = home {
        c.push(h.join(".claude/local/claude"));
        c.push(h.join(".local/bin/claude"));
    }
    c.push("/opt/homebrew/bin/claude".into());
    c.push("/usr/local/bin/claude".into());
    c
}

fn executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    p.is_file()
}

/// Runs `program args…` and returns its stdout, or None after `timeout` (the child is killed).
fn output_within(mut cmd: Command, timeout: Duration) -> Option<String> {
    crate::session_bus::as_launched(&mut cmd);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    // ETXTBSY: a file just written (an installer finishing, or a test stub) can be briefly held open
    // for writing by a process another thread forked; it clears once that child execs.
    let mut child = (0..20)
        .find_map(|_| match cmd.spawn() {
            Err(e) if e.raw_os_error() == Some(libc_etxtbsy()) => {
                std::thread::sleep(Duration::from_millis(25));
                None
            }
            r => Some(r),
        })?
        .ok()?;
    let end = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut s = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut s).ok()?;
    Some(s)
}

const fn libc_etxtbsy() -> i32 {
    26
}

/// `claude --version` prints `2.1.318 (Claude Code)`.
pub fn version_of(claude: &Path) -> Option<String> {
    let mut cmd = Command::new(claude);
    cmd.arg("--version");
    let out = output_within(cmd, LOOKUP_TIMEOUT)?;
    let v = out.split_whitespace().next()?.to_string();
    parse_version(&v).map(|_| v)
}

/// `$SHELL -lic 'command -v claude'`: a GUI app on macOS does not inherit the login PATH.
fn from_login_shell(shell: &Path) -> Option<PathBuf> {
    let mut cmd = Command::new(shell);
    cmd.args(["-lic", "command -v claude"]);
    let out = output_within(cmd, LOOKUP_TIMEOUT)?;
    out.lines().rev().map(str::trim).map(PathBuf::from).find(|p| p.is_absolute() && executable(p))
}

/// What the shell found, and the path `serve --claude-bin` gets (None: `none`).
pub fn resolve(candidates: &[PathBuf], shell: Option<&Path>, range: &Range) -> (ClaudeCli, Option<PathBuf>) {
    let mut searched: Vec<String> = candidates.iter().map(|p| p.display().to_string()).collect();
    let found = candidates.iter().find(|p| executable(p)).cloned().or_else(|| {
        let s = shell?;
        searched.push(format!("{} -lic 'command -v claude'", s.display()));
        from_login_shell(s)
    });
    let Some(path) = found else {
        return (ClaudeCli::Missing { searched, install: INSTALL.into() }, None);
    };
    let shown = path.display().to_string();
    match version_of(&path) {
        Some(v) if range.contains(&v) => (ClaudeCli::Found { path: shown, version: v, sdk: SdkState::Fetching }, Some(path)),
        v => (ClaudeCli::Unsupported { path: shown, version: v.unwrap_or_else(|| "unknown".into()), floor: range.floor.clone(), ceiling: range.ceiling.clone() }, None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stub(dir: &Path, name: &str, version: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, format!("#!/bin/sh\necho '{version} (Claude Code)'\n")).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&p, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        p
    }

    fn range() -> Range {
        Range { floor: "2.1.316".into(), ceiling: "3.0.0".into() }
    }

    #[test]
    fn range_is_floor_inclusive_ceiling_exclusive() {
        let r = range();
        assert!(r.contains("2.1.316") && r.contains("2.1.318") && r.contains("2.9.0"));
        assert!(!r.contains("2.1.315") && !r.contains("3.0.0") && !r.contains("2.1") && !r.contains("x"));
    }

    #[test]
    fn found_in_range_is_passed_to_serve() {
        let d = tempfile::tempdir().unwrap();
        let p = stub(d.path(), "claude", "2.1.318");
        let (cli, bin) = resolve(&[d.path().join("absent"), p.clone()], None, &range());
        assert_eq!(bin, Some(p));
        assert!(matches!(cli, ClaudeCli::Found { version, .. } if version == "2.1.318"));
    }

    #[test]
    fn out_of_range_is_unsupported_and_none() {
        let d = tempfile::tempdir().unwrap();
        let p = stub(d.path(), "claude", "2.0.1");
        let (cli, bin) = resolve(&[p], None, &range());
        assert_eq!(bin, None);
        assert!(matches!(cli, ClaudeCli::Unsupported { floor, .. } if floor == "2.1.316"));
    }

    #[test]
    fn missing_lists_what_was_searched_and_the_install_line() {
        let d = tempfile::tempdir().unwrap();
        let (cli, bin) = resolve(&[d.path().join("claude")], Some(Path::new("/bin/false")), &range());
        assert_eq!(bin, None);
        match cli {
            ClaudeCli::Missing { searched, install } => {
                assert_eq!(install, INSTALL);
                assert!(searched.iter().any(|s| s.contains("-lic")), "{searched:?}");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn candidates_skip_relative_path_entries() {
        let c = candidates(Some(OsStr::new("relative:/usr/bin")), Some(Path::new("/h")));
        assert_eq!(c[0], PathBuf::from("/usr/bin/claude"));
        assert!(c.contains(&PathBuf::from("/h/.claude/local/claude")));
    }
}
