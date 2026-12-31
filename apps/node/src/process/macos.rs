//! macOS: process facts from `libproc` (through `libc`), and parent death by kqueue. Harnesses
//! run under `alethio-node guard`, since macOS has no PDEATHSIG.

use std::path::PathBuf;
use std::time::Duration;

use super::ProcInfo;

/// `PROC_PGRP_ONLY` in `sys/proc_info.h`.
const PROC_PGRP_ONLY: u32 = 2;

/// `start` is the process's start time in microseconds since the epoch.
pub fn info(pid: i32) -> Option<ProcInfo> {
    let mut bsd = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: the buffer is a proc_bsdinfo of the size passed.
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, bsd.as_mut_ptr().cast(), size) };
    if n != size {
        return None;
    }
    // SAFETY: the kernel filled all `size` bytes.
    let bsd = unsafe { bsd.assume_init() };
    Some(ProcInfo { ppid: bsd.pbi_ppid as i32, pgid: bsd.pbi_pgid as i32, start: bsd.pbi_start_tvsec * 1_000_000 + bsd.pbi_start_tvusec, zombie: bsd.pbi_status == libc::SZOMB })
}

/// `PROC_ALL_PIDS` in `sys/proc_info.h`.
const PROC_ALL_PIDS: u32 = 1;

/// The kernel's list of pids of one kind.
fn list(kind: u32, arg: u32) -> Vec<i32> {
    // SAFETY: a null buffer asks for the size the list needs, in bytes.
    let need = unsafe { libc::proc_listpids(kind, arg, std::ptr::null_mut(), 0) };
    if need <= 0 {
        return vec![];
    }
    let mut pids = vec![0i32; need as usize / 4 + 64];
    let bytes = (pids.len() * 4) as i32;
    // SAFETY: the buffer holds `bytes` bytes.
    let n = unsafe { libc::proc_listpids(kind, arg, pids.as_mut_ptr().cast(), bytes) };
    if n <= 0 {
        return vec![];
    }
    pids.truncate(n as usize / 4);
    pids.retain(|&pid| pid > 0);
    pids
}

/// Every process's pid.
pub fn pids() -> Vec<i32> {
    list(PROC_ALL_PIDS, 0)
}

/// The group's pids, then each one's facts.
pub fn group_members(pgid: i32) -> Vec<(i32, u64)> {
    list(PROC_PGRP_ONLY, pgid as u32).into_iter()
        .filter_map(|pid| {
            let i = info(pid)?;
            (!i.zombie && i.pgid == pgid).then_some((pid, i.start))
        })
        .collect()
}

/// The guard binary: this executable when it is `alethio-node`, else (a test binary linking the
/// library) the `alethio-node` its build put beside it or one directory up.
fn guard_exe() -> std::io::Result<PathBuf> {
    let me = std::env::current_exe()?;
    if me.file_name().is_some_and(|n| n == "alethio-node") {
        return Ok(me);
    }
    me.ancestors()
        .skip(1)
        .take(2)
        .map(|d| d.join("alethio-node"))
        .find(|p| p.is_file())
        .ok_or_else(|| std::io::Error::other(format!("no alethio-node beside {} to guard the harness", me.display())))
}

/// `alethio-node guard --parent <this node> --grace-ms 2000 -- <program> <args>`: the guard is
/// the group leader and kills the group when the node dies (§1.7).
pub fn harness_command(spec: &super::LaunchSpec) -> std::io::Result<std::process::Command> {
    let mut cmd = std::process::Command::new(guard_exe()?);
    cmd.args(["guard", "--parent", &std::process::id().to_string(), "--grace-ms", "2000", "--"]).arg(&spec.program).args(&spec.args);
    Ok(cmd)
}

/// Blocks until `parent` exits: kqueue `EVFILT_PROC` `NOTE_EXIT`, which needs no child relation.
pub fn wait_parent_exit(parent: i32, backstop: Duration) -> std::io::Result<()> {
    // SAFETY: kqueue takes no arguments and returns a new fd or -1.
    let kq = unsafe { libc::kqueue() };
    if kq < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut ev: libc::kevent = unsafe { std::mem::zeroed() };
    ev.ident = parent as libc::uintptr_t;
    ev.filter = libc::EVFILT_PROC;
    ev.flags = libc::EV_ADD | libc::EV_ONESHOT;
    ev.fflags = libc::NOTE_EXIT;
    // SAFETY: one change, no events out.
    let added = unsafe { libc::kevent(kq, &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) };
    let result = if added < 0 {
        let e = std::io::Error::last_os_error();
        if e.raw_os_error() == Some(libc::ESRCH) { Ok(()) } else { Err(e) }
    } else {
        let timeout = libc::timespec { tv_sec: backstop.as_secs() as libc::time_t, tv_nsec: backstop.subsec_nanos() as libc::c_long };
        loop {
            if super::parent_gone(parent) {
                break Ok(());
            }
            let mut out: libc::kevent = unsafe { std::mem::zeroed() };
            // SAFETY: no changes, one event out.
            let n = unsafe { libc::kevent(kq, std::ptr::null(), 0, &mut out, 1, &timeout) };
            if n > 0 {
                break Ok(());
            }
            if n < 0 {
                let e = std::io::Error::last_os_error();
                if e.kind() != std::io::ErrorKind::Interrupted {
                    break Err(e);
                }
            }
        }
    };
    // SAFETY: kq is ours and closed once.
    unsafe { libc::close(kq) };
    result
}
