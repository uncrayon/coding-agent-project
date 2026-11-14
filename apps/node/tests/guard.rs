//! `alethio-node guard` (§1.7): the group dies with the guard's parent, whatever thread spawned
//! the guard; the child's status and stdio pass through untouched.

use std::io::{Read as _, Write as _};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use alethio_node::process::{group_members, is_alive};

mod common;

const BIN: &str = env!("CARGO_BIN_EXE_alethio-node");

fn guard(parent: u32, grace_ms: u64, program: &[&str]) -> Command {
    let mut c = Command::new(BIN);
    c.args(["guard", "--parent", &parent.to_string(), "--grace-ms", &grace_ms.to_string(), "--"]).args(program);
    c
}

fn wait_for(what: &str, limit: Duration, mut f: impl FnMut() -> bool) -> Duration {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < limit, "timed out after {limit:?} waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
    t.elapsed()
}

/// The guard's child: the member of its group that is not the guard.
fn guarded_child(guard_pid: i32) -> i32 {
    let mut child = 0;
    wait_for("the guard's child", Duration::from_secs(5), || {
        // The guard's own child, not a short-lived grandchild such as the script's `sleep`.
        child = group_members(guard_pid).into_iter().map(|m| m.0).find(|p| *p != guard_pid && ppid(*p) == Some(guard_pid)).unwrap_or(0);
        child != 0
    });
    child
}

fn ppid(pid: i32) -> Option<i32> {
    let out = Command::new("ps").args(["-o", "ppid=", "-p", &pid.to_string()]).output().ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

fn kill9(pid: i32) {
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), nix::sys::signal::Signal::SIGKILL).unwrap();
}

fn read_pid(file: &std::path::Path) -> i32 {
    let mut pid = 0;
    wait_for("the helper's guard pid", Duration::from_secs(10), || {
        pid = std::fs::read_to_string(file).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
        pid != 0
    });
    pid
}

#[test]
fn guarded_group_dies_within_3_s_of_sigkill_to_the_guards_parent() {
    let mut sh = Command::new("/bin/sh")
        .args(["-c", r#""$0" guard --parent $$ --grace-ms 500 -- sleep 600 & echo $!; wait"#, BIN])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    let mut out = sh.stdout.take().unwrap();
    let mut b = [0u8; 1];
    while out.read(&mut b).unwrap() == 1 && b[0] != b'\n' {
        line.push(b[0] as char);
    }
    let guard_pid: i32 = line.trim().parse().unwrap();
    let child = guarded_child(guard_pid);
    kill9(sh.id() as i32);
    sh.wait().unwrap();
    let took = wait_for("guard and child gone", Duration::from_secs(3), || !is_alive(guard_pid) && !is_alive(child));
    println!("OBSERVE guard_parent_sigkill_ms={}", took.as_millis());
}

/// Run by `guard_spawned_from_an_exited_thread_*` in its own process: spawns the guard from a
/// thread that then exits, records the guard's pid, and waits to be killed.
#[test]
#[ignore = "helper process"]
fn thread_spawn_helper() {
    let Ok(pid_file) = std::env::var("ALETHIO_GUARD_HELPER") else { return };
    let me = std::process::id();
    let guard_pid = std::thread::spawn(move || guard(me, 500, &["sleep", "600"]).spawn().unwrap().id()).join().unwrap();
    std::fs::write(&pid_file, guard_pid.to_string()).unwrap();
    std::thread::sleep(Duration::from_secs(600));
}

#[test]
fn guard_spawned_from_an_exited_thread_keeps_its_child_10_s_then_dies_within_3_s_of_its_parents_sigkill() {
    let pid_file = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("guard-helper-{}", ulid::Ulid::generate()));
    let mut helper = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "thread_spawn_helper", "--test-threads=1"])
        .env("ALETHIO_GUARD_HELPER", &pid_file)
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let guard_pid = read_pid(&pid_file);
    let child = guarded_child(guard_pid);
    std::thread::sleep(Duration::from_secs(10));
    assert!(is_alive(guard_pid) && is_alive(child), "guard {guard_pid} and child {child} outlive the thread that spawned them");
    helper.kill().unwrap();
    helper.wait().unwrap();
    let took = wait_for("guard and child gone", Duration::from_secs(3), || !is_alive(guard_pid) && !is_alive(child));
    println!("OBSERVE thread_exited_then_parent_sigkill_ms={}", took.as_millis());
}

#[test]
fn guard_whose_parent_is_already_gone_exits_at_once_without_running_the_program() {
    let mut gone = Command::new("true").spawn().unwrap();
    let gone_pid = gone.id();
    gone.wait().unwrap();
    let marker = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("guard-ran-{}", ulid::Ulid::generate()));
    let t = Instant::now();
    let out = guard(gone_pid, 500, &["/bin/sh", "-c", r#"touch "$0""#, marker.to_str().unwrap()]).output().unwrap();
    assert_eq!(out.status.code(), Some(alethio_node::process::guard::EXIT_GUARD_FAILED as i32), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(t.elapsed() < Duration::from_secs(1), "exited in {:?}", t.elapsed());
    assert!(String::from_utf8_lossy(&out.stderr).contains(&format!("parent {gone_pid} is gone")));
    assert!(!marker.exists(), "the program never ran");
}

#[test]
fn guard_exits_with_the_childs_status() {
    let me = std::process::id();
    assert_eq!(guard(me, 500, &["/bin/sh", "-c", "exit 7"]).status().unwrap().code(), Some(7));
    assert_eq!(guard(me, 500, &["/bin/sh", "-c", "exit 0"]).status().unwrap().code(), Some(0));
    assert_eq!(guard(me, 500, &["/bin/sh", "-c", "kill -9 $$"]).status().unwrap().code(), Some(128 + 9));
    assert_eq!(guard(me, 500, &["/nonexistent/program"]).status().unwrap().code(), Some(127));
}

#[test]
fn guard_passes_stdin_and_stdout_through_byte_for_byte() {
    let input: Vec<u8> = (0..256 * 1024u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
    let mut g = guard(std::process::id(), 500, &["cat"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let mut stdin = g.stdin.take().unwrap();
    let feed = input.clone();
    let writer = std::thread::spawn(move || stdin.write_all(&feed));
    let out = g.wait_with_output().unwrap();
    writer.join().unwrap().unwrap();
    assert!(out.status.success());
    assert_eq!(out.stdout.len(), input.len());
    assert!(out.stdout == input, "stdout differs from stdin");
    assert!(out.stderr.is_empty(), "the guard wrote nothing of its own: {}", String::from_utf8_lossy(&out.stderr));
}

/// The desktop's workerd serves the listener the shell holds, which reaches the guard as fd 3.
#[cfg(target_os = "macos")]
#[test]
fn guard_passes_on_only_the_descriptor_its_caller_keeps() {
    use std::os::fd::AsRawFd as _;
    use std::os::unix::process::CommandExt as _;
    let probe = "for fd in 3 4; do if { : <&$fd; } 2>/dev/null; then echo \"$fd open\"; else echo \"$fd closed\"; fi; done";
    let run = |keep: &[&str]| {
        let nulls = [std::fs::File::open("/dev/null").unwrap(), std::fs::File::open("/dev/null").unwrap()];
        let (a, b) = (nulls[0].as_raw_fd(), nulls[1].as_raw_fd());
        let mut c = Command::new(BIN);
        c.args(["guard", "--parent", &std::process::id().to_string(), "--grace-ms", "500"]).args(keep).args(["--", "/bin/sh", "-c", probe]);
        // SAFETY: dup2 and fcntl only, in the forked child. F_SETFD also covers a file already at 3 or 4.
        unsafe {
            c.pre_exec(move || {
                use nix::libc::{F_SETFD, dup2, fcntl};
                if dup2(a, 3) < 0 || dup2(b, 4) < 0 || fcntl(3, F_SETFD, 0) < 0 || fcntl(4, F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            })
        };
        let out = c.output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    };
    assert_eq!(run(&["--keep-fd", "3"]), "3 open\n4 closed\n");
    assert_eq!(run(&[]), "3 closed\n4 closed\n");
}

#[test]
fn guard_sends_sigterm_before_sigkill_after_grace_ms() {
    let marker = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("guard-term-{}", ulid::Ulid::generate()));
    let script = r#"trap 'echo TERM >> "$0"' TERM; echo up >> "$0"; while :; do sleep 0.05; done"#;
    let mut g = guard(std::process::id(), 1000, &["/bin/sh", "-c", script, marker.to_str().unwrap()]).spawn().unwrap();
    let guard_pid = g.id() as i32;
    wait_for("the child is up", Duration::from_secs(5), || std::fs::read_to_string(&marker).is_ok_and(|s| s.contains("up")));
    let child = guarded_child(guard_pid);
    let t = Instant::now();
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(guard_pid), nix::sys::signal::Signal::SIGTERM).unwrap();
    wait_for("the child got SIGTERM", Duration::from_millis(900), || std::fs::read_to_string(&marker).is_ok_and(|s| s.contains("TERM")));
    assert!(is_alive(child), "the child ignores SIGTERM and lives until the grace ends");
    let status = g.wait().unwrap();
    let took = t.elapsed();
    use std::os::unix::process::ExitStatusExt as _;
    assert_eq!(status.signal(), Some(9), "the guard ends with its group's SIGKILL");
    assert!(took >= Duration::from_millis(1000) && took < Duration::from_secs(3), "SIGKILL came {took:?} after SIGTERM");
    wait_for("the child is gone", Duration::from_secs(1), || !is_alive(child));
}

/// The guard under the supervisor's launch decision (M5.2 §1.9).
#[cfg(target_os = "macos")]
mod launch {
    use alethio_protocol::*;

    use super::common::sandboxed::{self, Rig, argv, start};

    /// The captured env with this rig's dir, loopback URL and session id, and secret values, made constant.
    fn normalized(r: &Rig, s: &SessionId) -> Vec<String> {
        let dir = r.dir.display().to_string();
        r.captured_env(s)
            .into_iter()
            .map(|kv| {
                let (k, v) = kv.split_once('=').unwrap();
                let v = if k.contains("TOKEN") || k.contains("KEY") { "<secret>".into() } else { v.replace(&dir, "<dir>").replace(Rig::ulid(s), "<ulid>").replace(&r.local.url, "<local>") };
                format!("{k}={v}")
            })
            .collect()
    }

    #[tokio::test]
    async fn no_login_on_the_guard_argv_has_no_sandbox_exec_and_the_env_equals_m5_1s() {
        let mut got = vec![];
        for on in [false, true] {
            let r = sandboxed::rig("guard-argv", on).await;
            let (s, h) = r.launch(start("noperm slow", r.scratch()));
            let guard = r.guard_pid(&s).await;
            let argv = argv(guard);
            h.await.unwrap();
            assert_eq!(r.last_status(&s).state, StatusState::Done, "{:?}", r.errors(&s));
            assert_eq!(r.logins.decisions.load(std::sync::atomic::Ordering::SeqCst), 1);
            got.push((argv, normalized(&r, &s)));
        }
        let (off, on) = (&got[0], &got[1]);
        assert!(off.0.contains(" guard --parent ") && !off.0.contains("sandbox-exec"), "{}", off.0);
        assert!(on.0.contains(" -- /usr/bin/sandbox-exec -p (version 1)"), "{}", on.0);
        let (added, same): (Vec<&String>, Vec<&String>) = on.1.iter().partition(|kv| kv.starts_with("PIP_USE_DEPRECATED=") || kv.starts_with("PYENV_ROOT=") || kv.starts_with("PYENV_VERSION="));
        assert_eq!(off.1.iter().collect::<Vec<_>>(), same, "the profile changes no other variable");
        assert!(added.iter().any(|kv| *kv == "PIP_USE_DEPRECATED=legacy-certs"), "{added:?}");
        assert!(off.1.iter().all(|kv| !kv.starts_with("PIP_USE_DEPRECATED=")));
        assert!(off.1.iter().any(|kv| kv == "HOME=<dir>/work/homes/<ulid>"), "{:?}", off.1);
    }

    #[tokio::test]
    async fn the_no_sandbox_control_launches_without_sandbox_exec_while_a_login_is_on_and_counts_as_unsandboxed() {
        let r = sandboxed::rig("guard-control", true).await;
        r.sup.set_confine(alethio_node::supervisor::Confine { logins: r.logins.clone(), sandbox: Ok(r.sandbox.clone()), no_sandbox: true, env_capture: None });
        let (s, h) = r.launch(start("noperm slow", r.scratch()));
        let argv = argv(r.guard_pid(&s).await);
        let live = r.sup.unsandboxed_live();
        h.await.unwrap();
        assert_eq!(r.last_status(&s).state, StatusState::Done, "{:?}", r.errors(&s));
        assert!(argv.contains(" guard --parent ") && !argv.contains("sandbox-exec"), "{argv}");
        assert_eq!(live, 1);
    }

    #[tokio::test]
    async fn a_container_provider_or_dolt_provider_launch_on_a_node_with_a_login_on_fails_with_its_reason() {
        let r = sandboxed::rig("guard-refuse", true).await;
        let db = DoltDb::parse("inventory").unwrap();
        for (repo, why) in [
            (RepoRef::Container { node: r.node.clone(), name: "scratch".into() }, "container provider is not sandboxed while a login is on"),
            (RepoRef::Dolt { node: r.node.clone(), db: db.clone() }, "dolt provider is not sandboxed while a login is on"),
        ] {
            let (s, h) = r.launch(start("noperm", repo));
            h.await.unwrap();
            let st = r.last_status(&s);
            assert_eq!((st.state, st.detail.as_deref(), st.login), (StatusState::Failed, Some(why), None));
            assert_eq!(r.errors(&s), [format!("sandbox: {why}")]);
            assert!(r.store.session(&s).unwrap().unwrap().adapter_pgid.is_none(), "no harness ran");
        }
        assert_eq!(r.sup.unsandboxed_live(), 0);
        let off = sandboxed::rig("guard-refuse-off", false).await;
        let (s, h) = off.launch(start("noperm", RepoRef::Dolt { node: off.node.clone(), db }));
        h.await.unwrap();
        let detail = off.last_status(&s).detail.unwrap();
        assert!(detail.starts_with("workspace: "), "with no login on the provider decides, as in M5.1: {detail}");
    }
}
