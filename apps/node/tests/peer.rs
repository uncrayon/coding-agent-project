//! Peer binding against real processes and real loopback sockets.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::os::unix::process::CommandExt as _;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use alethio_protocol::SessionId;
use alethio_node::outbox::SessionRow;
use alethio_node::peer::{Peer, PeerSupport, live_leaders, peer_pid, resolve, self_test, started_by};

fn session() -> SessionId {
    SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
}

/// A process leading its own group that holds a connection to `addr`. Also returns the connecting
/// socket's address and ours, both as `accept` reports them: a wildcard listener's own address
/// (`[::]:port`) is not the connection's.
fn connected_group(listener: &TcpListener, addr: &str) -> (Child, SocketAddr, SocketAddr) {
    let port = listener.local_addr().unwrap().port();
    let child = Command::new("bash").args(["-c", &format!("exec 3<>/dev/tcp/{addr}/{port}; sleep 30")]).process_group(0).spawn().unwrap();
    let (conn, peer) = listener.accept().unwrap();
    let local = conn.local_addr().unwrap();
    std::mem::forget(conn);
    (child, peer, local)
}

fn stop(mut c: Child) {
    let _ = c.kill();
    let _ = c.wait();
}

/// A process in its own group that holds no socket.
fn idle_group() -> Child {
    Command::new("sleep").arg("30").process_group(0).spawn().unwrap()
}

fn row(session: &SessionId, pid: u32, start: Option<String>) -> SessionRow {
    SessionRow {
        session: session.as_str().into(),
        acp_session_id: None,
        worktree: String::new(),
        branch: String::new(),
        harness: String::new(),
        model: String::new(),
        state: "running".into(),
        adapter_pgid: Some(pid.into()),
        adapter_start_time: start,
        last_checkpoint: None,
    }
}

#[test]
fn only_a_leader_that_is_still_the_recorded_process_is_listed() {
    let leader = idle_group();
    let pid = leader.id();
    let start = alethio_node::process::proc_start_time(pid as i32).unwrap();
    let mut gone = idle_group();
    let gone_pid = gone.id();
    let gone_start = alethio_node::process::proc_start_time(gone_pid as i32);
    gone.kill().unwrap();
    gone.wait().unwrap();

    let ours = session();
    let rows = vec![
        row(&ours, pid, Some(start.clone())),
        row(&session(), pid, Some(format!("{start}0"))),
        row(&session(), gone_pid, gone_start),
        row(&session(), gone_pid, None),
    ];
    assert_eq!(live_leaders(rows), [(ours, pid as i32)]);
    stop(leader);
}

#[test]
fn a_connection_from_its_own_group_resolves_to_that_session() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let (child, peer, local) = connected_group(&l, "127.0.0.1");
    let other = idle_group();
    let (mine, theirs) = (session(), session());
    let groups = [(theirs, other.id() as i32), (mine.clone(), child.id() as i32)];
    let t = Instant::now();
    let got = resolve(peer, local, &groups);
    println!("OBSERVE peer_resolve_us {}", t.elapsed().as_micros());
    assert_eq!(got, Peer::Session(mine));
    // peer_pid is for logs only; on macOS the test process may still hold its copy of the fd.
    #[cfg(target_os = "linux")]
    assert_eq!(peer_pid(peer, local), Some(child.id() as i32), "the peer pid is the connecting process");
    stop(child);
    stop(other);
}

#[test]
fn a_connection_from_another_sessions_group_is_unknown_to_this_one() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let (child, peer, local) = connected_group(&l, "127.0.0.1");
    let other = idle_group();
    let groups = [(session(), other.id() as i32)];
    assert_eq!(resolve(peer, local, &groups), Peer::Unknown);
    stop(child);
    stop(other);
}

#[test]
fn a_connection_from_a_process_in_no_session_group_is_unknown() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let _client = TcpStream::connect(l.local_addr().unwrap()).unwrap();
    let (conn, peer) = l.accept().unwrap();
    let local = conn.local_addr().unwrap();
    let other = idle_group();
    assert_eq!(resolve(peer, local, &[(session(), other.id() as i32)]), Peer::Unknown);
    // peer_pid is for logs only; on macOS a child another test forked while the socket was not yet
    // close-on-exec can hold a copy of it (x64 run 42383408573).
    #[cfg(target_os = "linux")]
    assert_eq!(peer_pid(peer, local), Some(std::process::id() as i32), "found as this test process, which no session owns");
    stop(other);
}

#[test]
fn a_dual_stack_listener_resolves_a_v4_client() {
    let Ok(l) = TcpListener::bind("[::]:0") else {
        println!("OBSERVE dual_stack: skipped, no IPv6 socket");
        return;
    };
    let (child, peer, local) = connected_group(&l, "127.0.0.1");
    let mapped = IpAddr::from(Ipv4Addr::LOCALHOST.to_ipv6_mapped());
    assert_eq!((peer.ip(), local), (mapped, SocketAddr::new(mapped, l.local_addr().unwrap().port())), "a dual-stack listener reports a v4 client as v4-mapped v6");
    let mine = session();
    assert_eq!(resolve(peer, local, &[(mine.clone(), child.id() as i32)]), Peer::Session(mine));
    stop(child);
}

#[test]
fn a_socket_held_by_a_process_outside_every_candidate_group_is_unknown() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let (holder, peer, local) = connected_group(&l, "127.0.0.1");
    let (a, b) = (idle_group(), idle_group());
    let groups = [(session(), a.id() as i32), (session(), b.id() as i32)];
    assert_eq!(resolve(peer, local, &groups), Peer::Unknown, "only the candidate groups' members are searched");
    let mine = session();
    assert_eq!(resolve(peer, local, &[(mine.clone(), holder.id() as i32)]), Peer::Session(mine), "the same socket resolves once its holder's group is a candidate");
    stop(holder);
    stop(a);
    stop(b);
}

#[test]
fn the_self_test_passes_on_this_machine() {
    assert_eq!(self_test(), PeerSupport::Verified);
}

/// A group leader as the node starts one, in a kernel session of its own.
fn harness(script: &str) -> Child {
    let mut cmd = Command::new("bash");
    cmd.args(["-c", script]).stdin(Stdio::null());
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        cmd.pre_exec(|| nix::unistd::setsid().map(|_| ()).map_err(std::io::Error::from));
    }
    cmd.spawn().unwrap()
}

fn id(c: &Child) -> i32 {
    c.id() as i32
}

/// A shell's script that connects to `l` and holds the socket.
fn hold(l: &TcpListener) -> String {
    format!("exec 3<>/dev/tcp/127.0.0.1/{}; sleep 30", l.local_addr().unwrap().port())
}

fn accept(l: &TcpListener) -> (TcpStream, SocketAddr, SocketAddr) {
    let (conn, peer) = l.accept().unwrap();
    let local = conn.local_addr().unwrap();
    (conn, peer, local)
}

/// `script` as `perl` runs it after `setsid`: the parent `waits` for it, or exits at once.
fn setsid_shell(script: &str, waits: bool) -> String {
    let parent = if waits { "wait; exit" } else { "exit" };
    format!("perl -MPOSIX -e 'if (fork) {{ {parent} }} POSIX::setsid(); exec \"bash\", \"-c\", $ARGV[0]' -- '{script}'")
}

/// Kills the group of whoever holds the socket, which the harness's group does not reach.
fn stop_holder(peer: SocketAddr, local: SocketAddr) {
    if let Some(pid) = peer_pid(peer, local)
        && let Ok(group) = nix::unistd::getpgid(Some(nix::unistd::Pid::from_raw(pid)))
    {
        let _ = nix::sys::signal::killpg(group, nix::sys::signal::Signal::SIGKILL);
    }
}

#[test]
fn a_connection_from_a_detached_shell_is_started_by_its_session_and_by_no_other() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let a = harness(&format!("{}; :", setsid_shell(&hold(&l), true)));
    let b = harness("sleep 30");
    let (_conn, peer, local) = accept(&l);
    assert!(started_by(peer, local, id(&a)));
    assert!(!started_by(peer, local, id(&b)));
    assert_eq!(resolve(peer, local, &[(session(), id(&a))]), Peer::Unknown, "it is outside the group");
    stop_holder(peer, local);
    stop(a);
    stop(b);
}

#[test]
fn an_orphan_of_a_detached_shell_is_started_by_no_session() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    // The harness lives on; the setsid shell backgrounds the client and exits.
    let client = format!("exec 3<>/dev/tcp/127.0.0.1/{}; sleep 30 & exit", l.local_addr().unwrap().port());
    let a = harness(&format!("{}; sleep 30", setsid_shell(&client, true)));
    let (_conn, peer, local) = accept(&l);
    // Until its shell is gone the holder is still the session's.
    let t = Instant::now();
    while started_by(peer, local, id(&a)) {
        assert!(t.elapsed() < Duration::from_secs(5), "an orphan stays attributed to its session");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(peer_pid(peer, local).is_some() || cfg!(target_os = "macos"), "something still holds the socket");
    stop_holder(peer, local);
    stop(a);
}

#[test]
fn the_nodes_own_socket_is_started_by_no_session() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let _client = TcpStream::connect(l.local_addr().unwrap()).unwrap();
    let (_conn, peer, local) = accept(&l);
    let a = harness("sleep 30");
    assert!(!started_by(peer, local, id(&a)));
    stop(a);
}

/// dsh runs its shell in `bwrap` with a pid namespace of its own, after `setsid`.
#[cfg(target_os = "linux")]
#[test]
fn a_connection_from_dshs_sandbox_is_started_by_its_session() {
    let works = Command::new("bwrap").args(["--ro-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "true"]).status();
    if !works.is_ok_and(|s| s.success()) {
        println!("OBSERVE bwrap: skipped, no usable bwrap");
        return;
    }
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let shell = format!("bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent bash -c \"exec 3<>/dev/tcp/127.0.0.1/{port}; sleep 30\"; :");
    let a = harness(&format!("{}; :", setsid_shell(&shell, true)));
    let (_conn, peer, local) = accept(&l);
    assert!(started_by(peer, local, id(&a)));
    stop_holder(peer, local);
    stop(a);
}
