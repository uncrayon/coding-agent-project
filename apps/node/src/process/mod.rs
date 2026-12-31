//! Harness processes: spawned in their own session and process group with an empty env plus the
//! launch profile's, and the cwd set; killed as a group on a terminal state or at shutdown; and reaped on
//! node start when a recorded group outlived the node. The group dies with the node: on Linux by
//! `PR_SET_PDEATHSIG` on the harness, on macOS by `alethio-node guard` as the group leader (§1.7).
//! Process facts come from the OS module (`linux.rs` or `macos.rs`).

pub mod guard;
pub mod sandbox;
#[cfg_attr(target_os = "linux", path = "linux.rs")]
#[cfg_attr(target_os = "macos", path = "macos.rs")]
mod sys;

use std::os::unix::process::CommandExt as _;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;

#[derive(Clone, Debug, PartialEq)]
pub struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
}

pub struct Spawned {
    pub child: tokio::process::Child,
    pub pgid: i32,
    /// The leader's start time as the OS reports it (Linux: ticks since boot; macOS: microseconds
    /// since the epoch), so a reused pid is never mistaken for this group.
    pub start_time: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct ProcInfo {
    ppid: i32,
    pgid: i32,
    start: u64,
    zombie: bool,
}

/// Groups this process spawned and has not killed, with their leaders' start times.
static LIVE: Mutex<Vec<(i32, String)>> = Mutex::new(Vec::new());

fn live() -> std::sync::MutexGuard<'static, Vec<(i32, String)>> {
    LIVE.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn spawn(spec: &LaunchSpec, stderr: Stdio) -> std::io::Result<Spawned> {
    let mut cmd = sys::harness_command(spec)?;
    cmd.current_dir(&spec.cwd)
        .env_clear()
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr);
    // A kernel session of its own, not only a group: setpgid cannot join a group in another
    // session, so no process outside this harness can enter the group its token is bound to.
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        cmd.pre_exec(|| nix::unistd::setsid().map(|_| ()).map_err(std::io::Error::from));
    }
    let mut child = tokio::process::Command::from(cmd);
    child.kill_on_drop(true);
    let child = child.spawn()?;
    let pid = child.id().ok_or_else(|| std::io::Error::other("child exited at spawn"))? as i32;
    let start_time = proc_start_time(pid).ok_or_else(|| std::io::Error::other("no process entry for child"))?;
    track(pid);
    Ok(Spawned { child, pgid: pid, start_time })
}

/// Copies a child's piped stderr into `log`. The child gets a pipe, not the file: under the
/// profile the log's dir is denied, and a program that checks its stdio (node aborts when
/// `fstat` of fd 2 fails) would not start.
pub fn copy_stderr(child: &mut tokio::process::Child, log: std::fs::File) {
    if let Some(mut err) = child.stderr.take() {
        tokio::spawn(async move {
            let _ = tokio::io::copy(&mut err, &mut tokio::fs::File::from_std(log)).await;
        });
    }
}

/// Records a group spawned elsewhere (the hub's MCP servers) so `kill_all` covers it.
pub fn track(pgid: i32) {
    if let Some(start) = proc_start_time(pgid) {
        live().push((pgid, start));
    }
}

pub fn kill_group(pgid: i32) {
    live().retain(|(g, _)| *g != pgid);
    let _ = killpg(Pid::from_raw(pgid), Signal::SIGKILL);
}

/// Kills every group this process spawned and still owns, and whatever else those started, then
/// waits up to `wait` for them to be gone. Returns the groups it signalled.
pub fn kill_all(wait: Duration) -> Vec<i32> {
    let groups: Vec<(i32, String)> = std::mem::take(&mut *live());
    // Read before the kill, while each still has its parent: a harness's shell tool may start a
    // group of its own.
    let ours: Vec<i32> = groups.iter().filter(|(g, start)| proc_start_time(*g).as_ref() == Some(start)).map(|(g, _)| *g).collect();
    let below: Vec<i32> = sys::pids().into_iter().filter(|p| ours.iter().any(|g| started_by(*p, *g))).collect();
    let killed: Vec<i32> = groups.into_iter().filter(|(g, start)| reap_orphan(*g, start)).map(|(g, _)| g).collect();
    for pid in &below {
        let _ = nix::sys::signal::kill(Pid::from_raw(*pid), Signal::SIGKILL);
    }
    let t = Instant::now();
    while t.elapsed() < wait && (killed.iter().any(|g| !group_members(*g).is_empty()) || below.iter().any(|p| is_alive(*p))) {
        std::thread::sleep(Duration::from_millis(20));
    }
    killed
}

/// The leader's start time, as `Spawned::start_time` records it.
pub fn proc_start_time(pid: i32) -> Option<String> {
    sys::info(pid).map(|i| i.start.to_string())
}

/// More steps than any harness's process tree has.
const MAX_ANCESTORS: usize = 64;

/// Whether the group leader `leader` started `pid`: `pid` or a process above it is `leader` or in
/// its group. The walk refuses at init, at this node (every harness's parent) and on any read
/// error. A child's ppid read again after its parent's facts proves they were that parent's: the
/// kernel reparents children before it frees the parent's pid.
pub fn started_by(pid: i32, leader: i32) -> bool {
    let me = std::process::id() as i32;
    if leader <= 1 || leader == me {
        return false;
    }
    let Some(mut info) = sys::info(pid) else { return false };
    let mut at = pid;
    for _ in 0..MAX_ANCESTORS {
        if at <= 1 || at == me {
            return false;
        }
        if at == leader || info.pgid == leader {
            return true;
        }
        let Some(parent) = sys::info(info.ppid) else { return false };
        if sys::info(at).is_none_or(|i| i.ppid != info.ppid) {
            return false;
        }
        (at, info) = (info.ppid, parent);
    }
    false
}

/// Alive and not a zombie.
pub fn is_alive(pid: i32) -> bool {
    sys::info(pid).is_some_and(|i| !i.zombie)
}

/// Live members of process group `pgid`, with their start times.
pub fn group_members(pgid: i32) -> Vec<(i32, u64)> {
    sys::group_members(pgid)
}

/// Kills a group the node recorded, when it is still ours: the leader (alive or a zombie, which
/// holds its pid) has the recorded start time, or the leader is gone and members it started
/// remain. Returns whether it signalled the group.
pub fn reap_orphan(pgid: i32, start_time: &str) -> bool {
    let Ok(recorded) = start_time.parse::<u64>() else { return false };
    let ours = match proc_start_time(pgid) {
        Some(t) => t == start_time,
        None => {
            let members = group_members(pgid);
            !members.is_empty() && members.iter().all(|(_, t)| *t >= recorded)
        }
    };
    if ours {
        let _ = killpg(Pid::from_raw(pgid), Signal::SIGKILL);
    }
    ours
}

/// Whether `parent` is no longer this process's parent: it exited and this one was reparented.
fn parent_gone(parent: i32) -> bool {
    nix::unistd::getppid().as_raw() != parent
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn sh(script: &str) -> LaunchSpec {
        LaunchSpec {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            env: vec![("PATH".into(), "/usr/bin:/bin".into())],
            cwd: std::env::temp_dir(),
        }
    }

    fn wait_dead(pid: i32) -> bool {
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(5) {
            if !is_alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    fn members_eventually(pgid: i32, n: usize) -> Vec<(i32, u64)> {
        let t = Instant::now();
        loop {
            let m = group_members(pgid);
            if m.len() >= n || t.elapsed() > Duration::from_secs(5) {
                return m;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Run by `child_dies_with_parent` in a separate process: spawns a child and waits.
    #[test]
    #[ignore = "helper process for child_dies_with_parent"]
    fn spawn_helper() {
        let Ok(pid_file) = std::env::var("ALETHIO_SPAWN_HELPER") else { return };
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let s = spawn(&sh("exec sleep 600"), Stdio::null()).unwrap();
            std::fs::write(&pid_file, s.pgid.to_string()).unwrap();
            std::mem::forget(s);
            tokio::time::sleep(Duration::from_secs(600)).await;
        });
    }

    #[test]
    fn child_dies_with_parent() {
        let pid_file = std::env::temp_dir().join(format!("alethio-helper-{}", std::process::id()));
        let _ = std::fs::remove_file(&pid_file);
        let mut helper = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "process::tests::spawn_helper", "--test-threads=1"])
            .env("ALETHIO_SPAWN_HELPER", &pid_file)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let t = Instant::now();
        let pid: i32 = loop {
            if let Ok(p) = std::fs::read_to_string(&pid_file).map(|s| s.trim().parse()) {
                break p.unwrap();
            }
            assert!(t.elapsed() < Duration::from_secs(10), "helper never wrote its child pid");
            std::thread::sleep(Duration::from_millis(20));
        };
        let _ = std::fs::remove_file(&pid_file);
        assert!(is_alive(pid));
        helper.kill().unwrap();
        helper.wait().unwrap();
        assert!(wait_dead(pid), "child {pid} outlived its parent");
    }

    #[tokio::test]
    async fn group_killed_on_terminal() {
        let mut s = spawn(&sh("sleep 600 & sleep 600 & wait"), Stdio::null()).unwrap();
        let expect = if cfg!(target_os = "macos") { 4 } else { 3 };
        let members = members_eventually(s.pgid, expect);
        assert_eq!(members.len(), expect, "sh and two sleeps (and on macOS the guard) share the group");
        kill_group(s.pgid);
        s.child.wait().await.unwrap();
        for (pid, _) in members {
            assert!(wait_dead(pid), "{pid} survived the group kill");
        }
    }

    #[tokio::test]
    async fn orphan_reaped_on_start() {
        let mut s = spawn(&sh("sleep 600 & sleep 600 & wait"), Stdio::null()).unwrap();
        let members = members_eventually(s.pgid, if cfg!(target_os = "macos") { 4 } else { 3 });
        assert!(!reap_orphan(s.pgid, "1"), "a live leader with another start time is not ours");
        nix::sys::signal::kill(Pid::from_raw(s.pgid), Signal::SIGKILL).unwrap();
        s.child.wait().await.unwrap();
        let orphans: Vec<i32> = members.iter().map(|m| m.0).filter(|p| *p != s.pgid).collect();
        assert!(orphans.iter().all(|p| is_alive(*p)), "the leader died alone, its group lives on");
        assert!(reap_orphan(s.pgid, &s.start_time));
        for pid in orphans {
            assert!(wait_dead(pid), "orphan {pid} survived reaping");
        }
    }

    #[tokio::test]
    async fn a_harness_leads_its_own_kernel_session_and_an_outsider_cannot_join_its_group() {
        let s = spawn(&sh("sleep 30"), Stdio::null()).unwrap();
        let leader = Pid::from_raw(s.pgid);
        assert_eq!(nix::unistd::getsid(Some(leader)).unwrap(), leader);
        let mut outsider = std::process::Command::new("sleep");
        outsider.arg("30");
        // SAFETY: setpgid is async-signal-safe.
        unsafe {
            outsider.pre_exec(move || nix::unistd::setpgid(Pid::from_raw(0), leader).map_err(std::io::Error::from));
        }
        let joined = outsider.spawn().map(|mut c| {
            let _ = c.kill();
            let _ = c.wait();
        });
        kill_group(s.pgid);
        assert_eq!(joined.unwrap_err().raw_os_error(), Some(nix::errno::Errno::EPERM as i32));
    }

    #[tokio::test]
    async fn started_by_is_true_for_a_harnesss_processes_in_any_group_and_false_for_others() {
        let file = std::env::temp_dir().join(format!("alethio-walk-{}", std::process::id()));
        let _ = std::fs::remove_file(&file);
        // A member of the group, then a shell in a session of its own and that shell's child.
        let script = format!(
            "sleep 30 & echo $! >>{f}; perl -MPOSIX -e 'if (fork) {{ wait; exit }} POSIX::setsid(); exec \"sh\", \"-c\", \"echo \\$\\$ >>{f}; sleep 30 & echo \\$! >>{f}; wait\"'",
            f = file.display()
        );
        let mut harness = spawn(&sh(&script), Stdio::null()).unwrap();
        let sibling = spawn(&sh("sleep 30"), Stdio::null()).unwrap();
        let t = Instant::now();
        let pids: Vec<i32> = loop {
            let read: Vec<i32> = std::fs::read_to_string(&file).unwrap_or_default().lines().filter_map(|l| l.parse().ok()).collect();
            if read.len() == 3 {
                break read;
            }
            assert!(t.elapsed() < Duration::from_secs(5), "{read:?}");
            std::thread::sleep(Duration::from_millis(20));
        };
        let _ = std::fs::remove_file(&file);
        let [member, detached, grandchild] = pids[..] else { unreachable!() };
        for pid in [harness.pgid, member, detached, grandchild] {
            assert!(started_by(pid, harness.pgid), "{pid} of {}", harness.pgid);
        }
        assert_ne!(sys::info(grandchild).unwrap().pgid, harness.pgid, "the walk, not the group, found it");
        for pid in [std::process::id() as i32, 1, sibling.pgid] {
            assert!(!started_by(pid, harness.pgid), "{pid}");
        }
        assert!(!started_by(member, 0) && !started_by(member, 1) && !started_by(member, sibling.pgid));
        // The detached shell's group outlives the harness's: kill it on its own.
        let _ = killpg(Pid::from_raw(detached), Signal::SIGKILL);
        kill_group(harness.pgid);
        kill_group(sibling.pgid);
        harness.child.wait().await.unwrap();
    }

    #[tokio::test]
    async fn spawn_uses_cwd_and_only_the_given_env() {
        let mut spec = sh("pwd; env | sort");
        spec.cwd = "/".into();
        spec.env.push(("ONLY_THIS".into(), "1".into()));
        let s = spawn(&spec, Stdio::null()).unwrap();
        let out = s.child.wait_with_output().await.unwrap();
        let text = String::from_utf8(out.stdout).unwrap();
        let mut lines = text.lines();
        assert_eq!(lines.next(), Some("/"));
        // The shell adds PWD, SHLVL and _ itself, and macOS's /bin/sh adds __CF_USER_TEXT_ENCODING.
        let env: Vec<&str> = lines.filter(|l| !["PWD=", "SHLVL=", "_=", "__CF_USER_TEXT_ENCODING="].iter().any(|p| l.starts_with(p))).collect();
        assert_eq!(env, vec!["ONLY_THIS=1", "PATH=/usr/bin:/bin"]);
    }
}
