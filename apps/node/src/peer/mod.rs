//! Peer binding (M3 §1.12, §3). A loopback connection is attributed to a session when a live
//! member of that session's process group holds the connecting socket. How a socket and its
//! holder are found is the OS module's (`linux.rs` or `macos.rs`); `self_test` proves it works
//! here before the node advertises anything that relies on it (§1.7). Git alone also takes a holder
//! that the session's harness started in another group (`started_by`).

#[cfg_attr(target_os = "linux", path = "linux.rs")]
#[cfg_attr(target_os = "macos", path = "macos.rs")]
mod sys;

use std::net::SocketAddr;
use std::sync::{Mutex, MutexGuard, PoisonError};

use alethio_protocol::SessionId;

use crate::outbox::SessionRow;

/// A container harness's binding (M4 §1.12): its init's pid namespace and, when known, the
/// container id its cgroup path names.
#[derive(Clone, Debug, PartialEq)]
pub struct ContainerPeer {
    pub name: String,
    pub pidns: u64,
    pub cgroup: Option<String>,
}

/// Sessions whose harness runs in a container: bound by the container's pid namespace, since its
/// processes are in no process group the node made.
static CONTAINERS: Mutex<Vec<(SessionId, ContainerPeer)>> = Mutex::new(Vec::new());

fn containers() -> MutexGuard<'static, Vec<(SessionId, ContainerPeer)>> {
    CONTAINERS.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn bind_container(session: &SessionId, peer: ContainerPeer) {
    let mut c = containers();
    c.retain(|(s, _)| s != session);
    c.push((session.clone(), peer));
}

pub fn unbind_container(session: &SessionId) -> Option<ContainerPeer> {
    let mut c = containers();
    let i = c.iter().position(|(s, _)| s == session)?;
    Some(c.remove(i).1)
}

/// The pid namespace id of `pid` (Linux only; `None` elsewhere).
pub fn pidns(pid: i32) -> Option<u64> {
    sys::pidns(pid)
}

fn container_holder(sock: &sys::Socket) -> Option<SessionId> {
    let bound = containers().clone();
    if bound.is_empty() {
        return None;
    }
    let pids = sys::all_pids();
    bound.into_iter().find(|(_, g)| pids.iter().any(|&pid| sys::in_container(pid, g) && sys::holds(pid, sock))).map(|(s, _)| s)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Peer {
    Session(SessionId),
    Unknown,
}

/// The sessions whose recorded leader is still that process, as `resolve` takes them.
pub fn live_leaders(rows: Vec<SessionRow>) -> Vec<(SessionId, i32)> {
    rows.into_iter()
        .filter_map(|r| {
            let (leader, start) = (r.adapter_pgid? as i32, r.adapter_start_time?);
            // A reused pid is never the root of a session's process tree.
            (crate::process::proc_start_time(leader) == Some(start)).then_some(())?;
            Some((SessionId::parse(r.session).ok()?, leader))
        })
        .collect()
}

/// `peer` is the connecting socket's address and `local` ours, as `accept` reports them.
/// `groups` are the live sessions' process groups. Only their members are searched.
pub fn resolve(peer: SocketAddr, local: SocketAddr, groups: &[(SessionId, i32)]) -> Peer {
    let Some(sock) = sys::socket(peer, local) else { return Peer::Unknown };
    groups
        .iter()
        .find(|(_, pgid)| crate::process::group_members(*pgid).into_iter().any(|(pid, _)| sys::holds(pid, &sock)))
        .map(|(session, _)| session.clone())
        .or_else(|| container_holder(&sock))
        .map_or(Peer::Unknown, Peer::Session)
}

/// Whether a process that `leader`'s harness started holds the connecting socket, in whatever
/// group it runs: agents' shells call `setsid`. For git only; the gateway and the hub take
/// `resolve`. The start time read on both sides of the fd check proves one process passed both.
pub fn started_by(peer: SocketAddr, local: SocketAddr, leader: i32) -> bool {
    let Some(sock) = sys::socket(peer, local) else { return false };
    sys::all_pids().into_iter().any(|pid| {
        let start = crate::process::proc_start_time(pid);
        start.is_some() && crate::process::started_by(pid, leader) && sys::holds(pid, &sock) && crate::process::proc_start_time(pid) == start
    })
}

/// The pid holding the connecting socket, from every process the node can inspect. For logs and
/// `--unsafe-trust-peer-pid`, never for granting a session.
pub fn peer_pid(peer: SocketAddr, local: SocketAddr) -> Option<i32> {
    let sock = sys::socket(peer, local)?;
    sys::all_pids().into_iter().find(|&pid| sys::holds(pid, &sock))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PeerSupport {
    Verified,
    Unavailable(String),
}

/// Proves peer binding on this machine with real sockets: a connection handed to a child in a
/// group of its own must resolve to that group's session, and one this process keeps must not.
pub fn self_test() -> PeerSupport {
    match run_self_test() {
        Ok(()) => PeerSupport::Verified,
        Err(e) => PeerSupport::Unavailable(e),
    }
}

fn run_self_test() -> Result<(), String> {
    use std::os::unix::process::CommandExt as _;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind: {e}"))?;
    let local = listener.local_addr().map_err(|e| e.to_string())?;
    let given = std::net::TcpStream::connect(local).map_err(|e| format!("connect: {e}"))?;
    let (_given_srv, given_peer) = listener.accept().map_err(|e| format!("accept: {e}"))?;
    let kept = std::net::TcpStream::connect(local).map_err(|e| format!("connect: {e}"))?;
    let (_kept_srv, kept_peer) = listener.accept().map_err(|e| format!("accept: {e}"))?;
    let mut child = std::process::Command::new("/bin/sleep")
        .arg("30")
        .stdin(std::process::Stdio::from(std::os::fd::OwnedFd::from(given)))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("spawn /bin/sleep: {e}"))?;
    let pgid = child.id() as i32;
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).expect("valid");
    let groups = [(session.clone(), pgid)];
    let t = std::time::Instant::now();
    let mut found = resolve(given_peer, local, &groups);
    while found == Peer::Unknown && t.elapsed() < std::time::Duration::from_secs(2) {
        std::thread::sleep(std::time::Duration::from_millis(10));
        found = resolve(given_peer, local, &groups);
    }
    let stranger = resolve(kept_peer, local, &groups);
    drop(kept);
    crate::process::kill_group(pgid);
    let _ = child.wait();
    match (found == Peer::Session(session), stranger == Peer::Unknown) {
        (true, true) => Ok(()),
        (false, _) => Err("a socket held by a session's group did not resolve to that session".into()),
        (_, false) => Err("a socket held outside every session group resolved to a session".into()),
    }
}
