//! `kill_all` is process-wide, so it is tested in a binary of its own.

use std::process::Stdio;
use std::time::{Duration, Instant};

use alethio_node::process::{LaunchSpec, is_alive, kill_all, spawn};

/// A harness's shell tool may run its command in a session of its own.
#[tokio::test]
async fn kill_all_takes_what_a_harness_started_outside_its_group() {
    let file = std::env::temp_dir().join(format!("alethio-kill-all-{}", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let script = format!("perl -MPOSIX -e 'if (fork) {{ wait; exit }} POSIX::setsid(); exec \"sh\", \"-c\", \"sleep 30 & echo \\$! >{}; wait\"'", file.display());
    let spec = LaunchSpec { program: "/bin/sh".into(), args: vec!["-c".into(), script], env: vec![("PATH".into(), "/usr/bin:/bin".into())], cwd: std::env::temp_dir() };
    let mut harness = spawn(&spec, Stdio::null()).unwrap();
    let t = Instant::now();
    let detached: i32 = loop {
        if let Ok(pid) = std::fs::read_to_string(&file).unwrap_or_default().trim().parse() {
            break pid;
        }
        assert!(t.elapsed() < Duration::from_secs(5), "the harness wrote no pid");
        std::thread::sleep(Duration::from_millis(20));
    };
    let _ = std::fs::remove_file(&file);
    assert_eq!(kill_all(Duration::from_secs(2)), vec![harness.pgid]);
    harness.child.wait().await.unwrap();
    let t = Instant::now();
    while is_alive(detached) {
        assert!(t.elapsed() < Duration::from_secs(5), "{detached} survived");
        std::thread::sleep(Duration::from_millis(20));
    }
}
