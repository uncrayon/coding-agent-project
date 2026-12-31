//! macOS: a process holds the socket when one of its TCP fds, read with `proc_pidfdinfo`
//! (`PROC_PIDFDSOCKETINFO`), has the peer as its local end and us as its foreign end. Only the
//! pids the caller names are read, and it names only a session's own processes, so a socket is
//! never attributed by a global search. The `socket_fdinfo` layout is `sys/proc_info.h`'s, as libproc 0.14.11's bindings give it; `libc`
//! has the calls but not this struct. Any error reads as "does not hold".

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use super::ContainerPeer;

pub struct Socket {
    peer: SocketAddr,
    local: SocketAddr,
}

pub fn socket(peer: SocketAddr, local: SocketAddr) -> Option<Socket> {
    let canon = |a: SocketAddr| SocketAddr::new(a.ip().to_canonical(), a.port());
    Some(Socket { peer: canon(peer), local: canon(local) })
}

const PROC_PIDFDSOCKETINFO: i32 = 3;
const SOCKINFO_TCP: i32 = 2;
const INI_IPV4: u8 = 0x1;
const INI_IPV6: u8 = 0x2;
const PROC_ALL_PIDS: u32 = 1;

#[repr(C)]
struct ProcFileInfo {
    fi_openflags: u32,
    fi_status: u32,
    fi_offset: i64,
    fi_type: i32,
    fi_guardflags: u32,
}

#[repr(C)]
struct VinfoStat {
    vst_dev: u32,
    vst_mode: u16,
    vst_nlink: u16,
    vst_ino: u64,
    vst_uid: u32,
    vst_gid: u32,
    vst_times: [i64; 8],
    vst_size: i64,
    vst_blocks: i64,
    vst_blksize: i32,
    vst_flags: u32,
    vst_gen: u32,
    vst_rdev: u32,
    vst_qspare: [i64; 2],
}

#[repr(C)]
struct SockbufInfo {
    sbi: [u32; 5],
    sbi_flags: i16,
    sbi_timeo: i16,
}

/// `in4in6_addr` or `in6_addr`: 16 bytes in network order; an IPv4 address is the last four.
#[repr(C, align(4))]
#[derive(Clone, Copy)]
struct InAddr46([u8; 16]);

#[repr(C)]
#[derive(Clone, Copy)]
struct InSockInfo {
    insi_fport: i32,
    insi_lport: i32,
    insi_gencnt: u64,
    insi_flags: u32,
    insi_flow: u32,
    insi_vflag: u8,
    insi_ip_ttl: u8,
    rfu_1: u32,
    insi_faddr: InAddr46,
    insi_laddr: InAddr46,
    insi_v4: u8,
    insi_v6: [u32; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct TcpSockInfo {
    tcpsi_ini: InSockInfo,
    tcpsi_state: i32,
    tcpsi_timer: [i32; 4],
    tcpsi_mss: i32,
    tcpsi_flags: u32,
    rfu_1: u32,
    tcpsi_tp: u64,
}

/// `soi_proto`: the largest member is `un_sockinfo` (526 bytes, 8-aligned).
#[repr(C)]
union SoiProto {
    pri_tcp: TcpSockInfo,
    _size: [u64; 66],
}

#[repr(C)]
struct SocketInfo {
    soi_stat: VinfoStat,
    soi_so: u64,
    soi_pcb: u64,
    soi_type: i32,
    soi_protocol: i32,
    soi_family: i32,
    soi_shorts: [i16; 7],
    soi_error: u16,
    soi_oobmark: u32,
    soi_rcv: SockbufInfo,
    soi_snd: SockbufInfo,
    soi_kind: i32,
    rfu_1: u32,
    soi_proto: SoiProto,
}

#[repr(C)]
struct SocketFdInfo {
    pfi: ProcFileInfo,
    psi: SocketInfo,
}

const _: () = {
    assert!(std::mem::size_of::<VinfoStat>() == 136);
    assert!(std::mem::size_of::<InSockInfo>() == 80);
    assert!(std::mem::offset_of!(InSockInfo, insi_faddr) == 32);
    assert!(std::mem::offset_of!(InSockInfo, insi_laddr) == 48);
    assert!(std::mem::size_of::<TcpSockInfo>() == 120);
    assert!(std::mem::size_of::<SoiProto>() == 528);
    assert!(std::mem::offset_of!(SocketInfo, soi_kind) == 232);
    assert!(std::mem::offset_of!(SocketInfo, soi_proto) == 240);
    assert!(std::mem::size_of::<SocketFdInfo>() == 792);
};

fn addr(vflag: u8, a: &InAddr46, port: i32) -> Option<SocketAddr> {
    let port = u16::from_be(port as u16);
    let ip = if vflag & INI_IPV4 != 0 {
        IpAddr::V4(Ipv4Addr::new(a.0[12], a.0[13], a.0[14], a.0[15]))
    } else if vflag & INI_IPV6 != 0 {
        Ipv6Addr::from(a.0).to_canonical()
    } else {
        return None;
    };
    Some(SocketAddr::new(ip, port))
}

fn fds(pid: i32) -> Vec<libc::proc_fdinfo> {
    // SAFETY: a null buffer asks for the size the list needs, in bytes.
    let need = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    if need <= 0 {
        return vec![];
    }
    let each = std::mem::size_of::<libc::proc_fdinfo>();
    let mut list: Vec<libc::proc_fdinfo> = Vec::with_capacity(need as usize / each + 16);
    let bytes = (list.capacity() * each) as i32;
    // SAFETY: the buffer has room for `bytes` bytes; the kernel reports how many it wrote.
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, list.as_mut_ptr().cast(), bytes) };
    if n <= 0 {
        return vec![];
    }
    // SAFETY: the kernel wrote `n` bytes of whole proc_fdinfo records.
    unsafe { list.set_len(n as usize / each) };
    list
}

pub fn holds(pid: i32, s: &Socket) -> bool {
    fds(pid).into_iter().filter(|fd| fd.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32).any(|fd| {
        let mut info = std::mem::MaybeUninit::<SocketFdInfo>::zeroed();
        let size = std::mem::size_of::<SocketFdInfo>() as i32;
        // SAFETY: the buffer is a SocketFdInfo of the size passed.
        let n = unsafe { libc::proc_pidfdinfo(pid, fd.proc_fd, PROC_PIDFDSOCKETINFO, info.as_mut_ptr().cast(), size) };
        if n != size {
            return false;
        }
        // SAFETY: the kernel filled all `size` bytes.
        let info = unsafe { info.assume_init() };
        if info.psi.soi_kind != SOCKINFO_TCP {
            return false;
        }
        // SAFETY: soi_kind says the union holds tcp_sockinfo.
        let ini = unsafe { info.psi.soi_proto.pri_tcp.tcpsi_ini };
        // A wildcard listener ([::] or 0.0.0.0) names no address of its own: match its port.
        let foreign = addr(ini.insi_vflag, &ini.insi_faddr, ini.insi_fport);
        let local_ok = foreign == Some(s.local) || (s.local.ip().is_unspecified() && foreign.is_some_and(|f| f.port() == s.local.port() && f.ip().is_loopback()));
        addr(ini.insi_vflag, &ini.insi_laddr, ini.insi_lport) == Some(s.peer) && local_ok
    })
}

/// Every pid: for logs, `--unsafe-trust-peer-pid`, and the candidates `started_by` filters by
/// ancestry before reading any descriptor.
pub fn all_pids() -> Vec<i32> {
    // SAFETY: a null buffer asks for the size the list needs, in bytes.
    let need = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
    if need <= 0 {
        return vec![];
    }
    let mut pids = vec![0i32; need as usize / 4 + 64];
    let bytes = (pids.len() * 4) as i32;
    // SAFETY: the buffer holds `bytes` bytes.
    let n = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(n.max(0) as usize / 4);
    pids.retain(|&p| p > 0);
    pids
}

/// Containers are Linux only (the provider is never ready here), so nothing is bound by namespace.
pub fn pidns(_pid: i32) -> Option<u64> {
    None
}

pub fn in_container(_pid: i32, _c: &ContainerPeer) -> bool {
    false
}
