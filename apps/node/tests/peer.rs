//! Peer binding against real processes and real loopback sockets.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::os::unix::process::CommandExt as _;
use std::process::{Child, Command};
use std::time::Instant;

use alethio_protocol::SessionId;
use alethio_node::peer::{Peer, PeerSupport, peer_pid, resolve, self_test};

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
