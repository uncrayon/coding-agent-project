//! `alethio-node guard --parent <pid> --grace-ms <n> [--keep-fd <n>] -- <program> <args…>` (§1.7): runs the
//! program as its child in its own process group, with stdio passed through, and exits with the
//! child's status. When `parent` exits, or the guard gets SIGTERM, it sends SIGTERM to the group
//! and SIGKILL after the grace. It waits on the parent process itself (pidfd or kqueue) with a
//! 1 s `getppid` backstop, never PDEATHSIG, so the thread that spawned it does not matter.
//! The child gets no descriptor above 2 (M5.2 §1.9): a sandboxed launch's program is
//! `sandbox-exec`, and none of the node's open files may reach its tree. `--keep-fd <n>` is the
//! one exception, for the desktop, whose workerd serves the listener the shell passes as fd 3.

use std::ffi::OsString;
use std::time::Duration;

use nix::sys::signal::{Signal, killpg};
use nix::unistd::{Pid, getpgrp, getpid, setpgid};
use tokio::signal::unix::{SignalKind, signal};

/// The guard's own failures, as `timeout(1)` numbers them.
pub const EXIT_GUARD_FAILED: u8 = 125;
pub const EXIT_CANNOT_EXEC: u8 = 126;
pub const EXIT_NOT_FOUND: u8 = 127;

pub struct GuardArgs {
    pub parent: i32,
    pub grace: Duration,
    pub keep_fd: Option<i32>,
    pub program: OsString,
    pub args: Vec<OsString>,
}

impl GuardArgs {
    /// Parses what follows `guard`: options before `--`, the program and its arguments after.
    pub fn parse(argv: Vec<OsString>) -> Result<Self, String> {
        let split = argv.iter().position(|a| a == "--").ok_or("guard: missing -- before the program")?;
        let (opts, rest) = argv.split_at(split);
        let mut rest = rest[1..].iter().cloned();
        let program = rest.next().ok_or("guard: missing program after --")?;
        let opt = |name: &str| -> Result<Option<String>, String> {
            let Some(i) = opts.iter().position(|a| a == name) else { return Ok(None) };
            opts.get(i + 1).and_then(|v| v.to_str()).map(|v| Some(v.to_string())).ok_or(format!("guard: {name} needs a value"))
        };
        let need = |name: &str| opt(name)?.ok_or(format!("guard: missing {name}"));
        let parent: i32 = need("--parent")?.parse().map_err(|e| format!("guard: --parent: {e}"))?;
        let grace: u64 = need("--grace-ms")?.parse().map_err(|e| format!("guard: --grace-ms: {e}"))?;
        if parent <= 1 {
            return Err(format!("guard: --parent {parent} is not a parent to watch"));
        }
        let keep_fd = match opt("--keep-fd")? {
            None => None,
            Some(v) => match v.parse::<i32>() {
                Ok(fd) if fd > 2 => Some(fd),
                _ => return Err(format!("guard: --keep-fd {v} is not a descriptor above 2")),
            },
        };
        Ok(Self { parent, grace: Duration::from_millis(grace), keep_fd, program, args: rest.collect() })
    }
}

fn status_code(s: std::process::ExitStatus) -> u8 {
    use std::os::unix::process::ExitStatusExt as _;
    match (s.code(), s.signal()) {
        (Some(c), _) => c as u8,
        (None, Some(sig)) => 128u8.wrapping_add(sig as u8),
        _ => EXIT_GUARD_FAILED,
    }
}

pub async fn run(a: GuardArgs) -> u8 {
    let _ = setpgid(Pid::from_raw(0), Pid::from_raw(0));
    if getpgrp() != getpid() {
        eprintln!("guard: could not lead a process group of its own");
        return EXIT_GUARD_FAILED;
    }
    if super::parent_gone(a.parent) {
        eprintln!("guard: parent {} is gone", a.parent);
        return EXIT_GUARD_FAILED;
    }
    let Ok(mut term) = signal(SignalKind::terminate()) else {
        eprintln!("guard: cannot handle SIGTERM");
        return EXIT_GUARD_FAILED;
    };
    let mut cmd = std::process::Command::new(&a.program);
    cmd.args(&a.args);
    super::sandbox::close_fds_above_2(&mut cmd, a.keep_fd);
    let mut child = match tokio::process::Command::from(cmd).spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("guard: spawn {}: {e}", a.program.to_string_lossy());
            return if e.kind() == std::io::ErrorKind::NotFound { EXIT_NOT_FOUND } else { EXIT_CANNOT_EXEC };
        }
    };
    let parent = a.parent;
    let watch = tokio::task::spawn_blocking(move || super::sys::wait_parent_exit(parent, Duration::from_secs(1)));
    tokio::select! {
        status = child.wait() => return status.map(status_code).unwrap_or(EXIT_GUARD_FAILED),
        r = watch => {
            if let Ok(Err(e)) = r {
                eprintln!("guard: watching parent {parent}: {e}; stopping");
            }
        }
        _ = term.recv() => {}
    }
    let group = getpgrp();
    let _ = killpg(group, Signal::SIGTERM);
    if let Ok(Ok(status)) = tokio::time::timeout(a.grace, child.wait()).await {
        return status_code(status);
    }
    let _ = killpg(group, Signal::SIGKILL);
    EXIT_GUARD_FAILED
}
