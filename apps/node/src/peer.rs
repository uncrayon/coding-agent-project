//! Peer binding (M3 §1.12, §3). A loopback connection is attributed to a session when a live
//! member of that session's process group holds the connecting socket.

use std::net::{IpAddr, SocketAddr};
use std::os::unix::fs::MetadataExt as _;
use std::sync::{Mutex, MutexGuard, PoisonError};

use alethio_protocol::SessionId;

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

/// The inode of `/proc/<pid>/ns/pid`: equal for every process of one pid namespace.
pub fn pidns(pid: i32) -> Option<u64> {
    std::fs::metadata(format!("/proc/{pid}/ns/pid")).ok().map(|m| m.ino())
}

/// Whether `pid` is a member of a container group: its pid namespace is the container's and,
/// when a cgroup id is known, its cgroup path names the container. No process-group test, so a
/// harness child that called `setsid` stays bound.
fn in_container(pid: i32, c: &ContainerPeer) -> bool {
    c.pidns != 0 && pidns(pid) == Some(c.pidns) && c.cgroup.as_ref().is_none_or(|id| std::fs::read_to_string(format!("/proc/{pid}/cgroup")).is_ok_and(|g| g.contains(id.as_str())))
}

fn container_holder(inode: u64) -> Option<SessionId> {
    let bound = containers().clone();
    if bound.is_empty() {
        return None;
    }
    let pids: Vec<i32> = std::fs::read_dir("/proc").ok()?.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok()).collect();
    bound.into_iter().find(|(_, g)| pids.iter().any(|&pid| in_container(pid, g) && holds(pid, inode))).map(|(s, _)| s)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Peer {
    Session(SessionId),
    Unknown,
}

/// `peer` is the connecting socket's address and `local` ours, as `accept` reports them.
/// `groups` are the live sessions' process groups.
pub fn resolve(peer: SocketAddr, local: SocketAddr, groups: &[(SessionId, i32)]) -> Peer {
    let Some(inode) = socket_inode(peer, local) else { return Peer::Unknown };
    groups
        .iter()
        .find(|(_, pgid)| crate::process::group_members(*pgid).into_iter().any(|(pid, _)| holds(pid, inode)))
        .map(|(session, _)| session.clone())
        .or_else(|| container_holder(inode))
        .map_or(Peer::Unknown, Peer::Session)
}

/// The pid holding the connecting socket, from every process the node can inspect. For logs and
/// `--unsafe-trust-peer-pid`, never for granting a session.
pub fn peer_pid(peer: SocketAddr, local: SocketAddr) -> Option<i32> {
    let inode = socket_inode(peer, local)?;
    std::fs::read_dir("/proc").ok()?.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok()).find(|&pid| holds(pid, inode))
}

/// The inode of the client end: the row whose local address is `peer` and remote is `local`.
fn socket_inode(peer: SocketAddr, local: SocketAddr) -> Option<u64> {
    let want = (proc_addr(peer), proc_addr(local));
    ["/proc/net/tcp", "/proc/net/tcp6"].iter().find_map(|file| {
        std::fs::read_to_string(file).ok()?.lines().skip(1).find_map(|line| {
            let f: Vec<&str> = line.split_whitespace().collect();
            let inode = f.get(9)?.parse::<u64>().ok().filter(|&i| i != 0)?;
            let hit = |(a, b): &(Vec<String>, Vec<String>)| a.iter().any(|x| x == f[1]) && b.iter().any(|x| x == f[2]);
            hit(&want).then_some(inode)
        })
    })
}

/// Every spelling of `addr` in /proc/net/tcp{,6}: the kernel prints each 32-bit word of the
/// address in host byte order and the port big-endian. IPv4 also appears v4-mapped in tcp6.
fn proc_addr(addr: SocketAddr) -> Vec<String> {
    let words = |bytes: &[u8]| bytes.chunks(4).map(|c| format!("{:08X}", u32::from_ne_bytes([c[0], c[1], c[2], c[3]]))).collect::<String>();
    let port = addr.port();
    match addr.ip() {
        IpAddr::V4(v4) => vec![format!("{}:{port:04X}", words(&v4.octets())), format!("{}:{port:04X}", words(&v4.to_ipv6_mapped().octets()))],
        IpAddr::V6(v6) => {
            let mut all = vec![format!("{}:{port:04X}", words(&v6.octets()))];
            if let Some(v4) = v6.to_ipv4_mapped() {
                all.push(format!("{}:{port:04X}", words(&v4.octets())));
            }
            all
        }
    }
}

fn holds(pid: i32, inode: u64) -> bool {
    let want = format!("socket:[{inode}]");
    std::fs::read_dir(format!("/proc/{pid}/fd")).is_ok_and(|fds| fds.filter_map(Result::ok).any(|fd| std::fs::read_link(fd.path()).is_ok_and(|l| l.as_os_str() == want.as_str())))
}
