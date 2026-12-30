//! Linux: process facts from `/proc`, parent death by `PR_SET_PDEATHSIG` for harness spawns and
//! by a pidfd for the guard.

use std::os::unix::process::CommandExt as _;
use std::time::Duration;

use nix::sys::signal::Signal;

use super::ProcInfo;

fn stat_fields(pid: i32) -> Option<Vec<String>> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_comm = &stat[stat.rfind(')')? + 2..];
    Some(after_comm.split_whitespace().map(str::to_string).collect())
}

fn parse(fields: &[String]) -> Option<ProcInfo> {
    Some(ProcInfo { ppid: fields.get(1)?.parse().ok()?, pgid: fields.get(2)?.parse().ok()?, start: fields.get(19)?.parse().ok()?, zombie: fields.first()? == "Z" })
}

/// `start` is field 22 of `/proc/<pid>/stat`: clock ticks since boot.
pub fn info(pid: i32) -> Option<ProcInfo> {
    parse(&stat_fields(pid)?)
}

/// Every process's pid.
pub fn pids() -> Vec<i32> {
    let Ok(dir) = std::fs::read_dir("/proc") else { return vec![] };
    dir.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok()).collect()
}

pub fn group_members(pgid: i32) -> Vec<(i32, u64)> {
    pids().into_iter()
        .filter_map(|pid| {
            let i = info(pid)?;
            (!i.zombie && i.pgid == pgid).then_some((pid, i.start))
        })
        .collect()
}

/// PDEATHSIG fires when the spawning *thread* exits, so harnesses are spawned only from tokio
/// worker threads (they live as long as the runtime), never from `spawn_blocking`.
pub fn harness_command(spec: &super::LaunchSpec) -> std::io::Result<std::process::Command> {
    let mut cmd = std::process::Command::new(&spec.program);
    cmd.args(&spec.args);
    let parent = std::process::id() as i32;
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        cmd.pre_exec(move || {
            nix::sys::prctl::set_pdeathsig(Signal::SIGKILL).map_err(std::io::Error::from)?;
            if nix::unistd::getppid().as_raw() != parent {
                return Err(std::io::Error::other("parent died before exec"));
            }
            Ok(())
        });
    }
    Ok(cmd)
}

/// Blocks until `parent` exits, by a pidfd, which watches the process and not one of its threads.
pub fn wait_parent_exit(parent: i32, backstop: Duration) -> std::io::Result<()> {
    // SAFETY: pidfd_open takes a pid and flags and returns a new fd or -1.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, parent, 0) };
    if fd < 0 {
        let e = std::io::Error::last_os_error();
        return if e.raw_os_error() == Some(libc::ESRCH) { Ok(()) } else { Err(e) };
    }
    let fd = fd as i32;
    let result = loop {
        if super::parent_gone(parent) {
            break Ok(());
        }
        let mut p = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        // SAFETY: one valid pollfd.
        let n = unsafe { libc::poll(&mut p, 1, backstop.as_millis() as i32) };
        if n > 0 {
            break Ok(());
        }
        if n < 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() != std::io::ErrorKind::Interrupted {
                break Err(e);
            }
        }
    };
    // SAFETY: fd is ours and closed once.
    unsafe { libc::close(fd) };
    result
}
