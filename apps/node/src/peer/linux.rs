//! Linux: a socket is its inode in `/proc/net/tcp{,6}`, and a process holds it when one of its
//! `/proc/<pid>/fd` links names that inode.

use std::net::{IpAddr, SocketAddr};
use std::os::unix::fs::MetadataExt as _;

use super::ContainerPeer;

pub struct Socket(u64);

/// The client end: the row whose local address is `peer` and remote is `local`.
pub fn socket(peer: SocketAddr, local: SocketAddr) -> Option<Socket> {
    let want = (proc_addr(peer), proc_addr(local));
    ["/proc/net/tcp", "/proc/net/tcp6"].iter().find_map(|file| {
        std::fs::read_to_string(file).ok()?.lines().skip(1).find_map(|line| {
            let f: Vec<&str> = line.split_whitespace().collect();
            let inode = f.get(9)?.parse::<u64>().ok().filter(|&i| i != 0)?;
            let hit = |(a, b): &(Vec<String>, Vec<String>)| a.iter().any(|x| x == f[1]) && b.iter().any(|x| x == f[2]);
            hit(&want).then_some(Socket(inode))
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

pub fn holds(pid: i32, s: &Socket) -> bool {
    let want = format!("socket:[{}]", s.0);
    std::fs::read_dir(format!("/proc/{pid}/fd")).is_ok_and(|fds| fds.filter_map(Result::ok).any(|fd| std::fs::read_link(fd.path()).is_ok_and(|l| l.as_os_str() == want.as_str())))
}

pub fn all_pids() -> Vec<i32> {
    std::fs::read_dir("/proc").map(|d| d.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok()).collect()).unwrap_or_default()
}

/// The inode of `/proc/<pid>/ns/pid`: equal for every process of one pid namespace.
pub fn pidns(pid: i32) -> Option<u64> {
    std::fs::metadata(format!("/proc/{pid}/ns/pid")).ok().map(|m| m.ino())
}

/// Whether `pid` is a member of a container group: its pid namespace is the container's and,
/// when a cgroup id is known, its cgroup path names the container. No process-group test, so a
/// harness child that called `setsid` stays bound.
pub fn in_container(pid: i32, c: &ContainerPeer) -> bool {
    c.pidns != 0 && pidns(pid) == Some(c.pidns) && c.cgroup.as_ref().is_none_or(|id| std::fs::read_to_string(format!("/proc/{pid}/cgroup")).is_ok_and(|g| g.contains(id.as_str())))
}
