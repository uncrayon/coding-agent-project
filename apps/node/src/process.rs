//! Harness processes: spawned in their own process group with an empty env plus the launch
//! profile's, `PR_SET_PDEATHSIG` SIGKILL, and the cwd set; killed as a group on a terminal
//! state; and reaped on node start when a recorded group outlived the node.
//!
//! PDEATHSIG fires when the spawning *thread* exits, so spawn only from tokio worker threads
//! (they live as long as the runtime), never from `spawn_blocking`.

use std::os::unix::process::CommandExt as _;
use std::path::PathBuf;
use std::process::Stdio;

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
    /// `/proc/<pid>/stat` field 22, so a reused pid is never mistaken for this group.
    pub start_time: String,
}

pub fn spawn(spec: &LaunchSpec, stderr: Stdio) -> std::io::Result<Spawned> {
    let mut cmd = std::process::Command::new(&spec.program);
    cmd.args(&spec.args)
        .current_dir(&spec.cwd)
        .env_clear()
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr);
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
    let mut child = tokio::process::Command::from(cmd);
    child.kill_on_drop(true);
    let child = child.spawn()?;
    let pid = child.id().ok_or_else(|| std::io::Error::other("child exited at spawn"))? as i32;
    let start_time = proc_start_time(pid).ok_or_else(|| std::io::Error::other("no /proc entry for child"))?;
    Ok(Spawned { child, pgid: pid, start_time })
}

pub fn kill_group(pgid: i32) {
    let _ = killpg(Pid::from_raw(pgid), Signal::SIGKILL);
}

fn stat_fields(pid: i32) -> Option<Vec<String>> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_comm = &stat[stat.rfind(')')? + 2..];
    Some(after_comm.split_whitespace().map(str::to_string).collect())
}

/// Field 22 of `/proc/<pid>/stat` (start time in clock ticks since boot).
pub fn proc_start_time(pid: i32) -> Option<String> {
    stat_fields(pid)?.get(19).cloned()
}

/// Alive and not a zombie.
pub fn is_alive(pid: i32) -> bool {
    stat_fields(pid).is_some_and(|f| f[0] != "Z")
}

/// Live members of process group `pgid`, with their start times.
fn group_members(pgid: i32) -> Vec<(i32, u64)> {
    let Ok(dir) = std::fs::read_dir("/proc") else { return vec![] };
    dir.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
        .filter_map(|pid| {
            let f = stat_fields(pid)?;
            (f[0] != "Z" && f[2].parse::<i32>().ok()? == pgid).then(|| Some((pid, f[19].parse().ok()?)))?
        })
        .collect()
}

/// Kills a group the node recorded before it stopped, when it is still ours: the leader is
/// alive with the recorded start time, or the leader is gone and members it started remain.
/// Returns whether it signalled the group.
pub fn reap_orphan(pgid: i32, start_time: &str) -> bool {
    let Ok(recorded) = start_time.parse::<u64>() else { return false };
    let ours = match proc_start_time(pgid) {
        Some(t) => t == start_time && is_alive(pgid),
        None => {
            let members = group_members(pgid);
            !members.is_empty() && members.iter().all(|(_, t)| *t >= recorded)
        }
    };
    if ours {
        kill_group(pgid);
    }
    ours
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
        let members = members_eventually(s.pgid, 3);
        assert_eq!(members.len(), 3, "sh and two sleeps share the group");
        kill_group(s.pgid);
        s.child.wait().await.unwrap();
        for (pid, _) in members {
            assert!(wait_dead(pid), "{pid} survived the group kill");
        }
    }

    #[tokio::test]
    async fn orphan_reaped_on_start() {
        let mut s = spawn(&sh("sleep 600 & sleep 600 & wait"), Stdio::null()).unwrap();
        let members = members_eventually(s.pgid, 3);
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
    async fn spawn_uses_cwd_and_only_the_given_env() {
        let mut spec = sh("pwd; env | sort");
        spec.cwd = "/".into();
        spec.env.push(("ONLY_THIS".into(), "1".into()));
        let s = spawn(&spec, Stdio::null()).unwrap();
        let out = s.child.wait_with_output().await.unwrap();
        let text = String::from_utf8(out.stdout).unwrap();
        let mut lines = text.lines();
        assert_eq!(lines.next(), Some("/"));
        let env: Vec<&str> = lines.filter(|l| !l.starts_with("PWD=") && !l.starts_with("SHLVL=") && !l.starts_with("_=")).collect();
        assert_eq!(env, vec!["ONLY_THIS=1", "PATH=/usr/bin:/bin"]);
    }
}
