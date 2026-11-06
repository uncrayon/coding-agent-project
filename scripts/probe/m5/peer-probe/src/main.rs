// macOS rows M2 and M3 of docs/M5-PLAN.md §5, and the API names of row 15.
//   peer-probe serve <node> <client.mjs>   a Rust child and a Node client in one new process group
//                                          connect to a listener here; each socket is looked up
//                                          with libproc among the group's members, lsof as oracle
//   peer-probe watch <pid>                 kqueue EVFILT_PROC NOTE_EXIT on a process that is not
//                                          our child; prints when it fires
//   peer-probe client <port>               the Rust child
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("client") => client(args[2].parse().expect("port")),
        Some("serve") => serve(&args[2], &args[3]),
        Some("watch") => watch(args[2].parse().expect("pid")),
        _ => {
            eprintln!("usage: peer-probe serve <node> <client.mjs> | watch <pid> | client <port>");
            std::process::exit(2);
        }
    }
}

fn client(port: u16) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    s.write_all(b"r").expect("write");
    let _ = s.read(&mut [0u8; 1]);
}

fn serve(node: &str, script: &str) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let local = listener.local_addr().expect("addr");
    let port = local.port().to_string();
    let exe = std::env::current_exe().expect("exe");
    let mut rust = Command::new(&exe).args(["client", &port]).process_group(0).spawn().expect("spawn rust child");
    let pgid = rust.id() as i32;
    let mut nodec = Command::new(node).args([script, &port]).process_group(pgid).spawn().expect("spawn node client");
    let mut conns = Vec::new();
    for _ in 0..2 {
        let (mut s, peer) = listener.accept().expect("accept");
        let mut tag = [0u8; 1];
        s.read_exact(&mut tag).expect("tag");
        conns.push((s, peer, tag[0]));
    }
    for (_, peer, tag) in &conns {
        let (who, pid) = if *tag == b'r' { ("rust", rust.id()) } else { ("node", nodec.id()) };
        let found = holders(pgid, *peer, local);
        let lsof = lsof_sees(pid, *peer);
        let ok = matches!(&found, Ok(v) if v == &[pid as i32]);
        println!("PEER {who} pid={pid} pgid={pgid} found={found:?} lsof={lsof} result={}", if ok { "found" } else { "not_found" });
    }
    let _foreign = TcpStream::connect(local).expect("foreign connect");
    let (_s, fpeer) = listener.accept().expect("accept foreign");
    let found = holders(pgid, fpeer, local);
    let refused = matches!(&found, Ok(v) if v.is_empty());
    println!("PEER foreign found={found:?} result={}", if refused { "refused" } else { "matched" });
    drop(conns);
    let _ = rust.wait();
    let _ = nodec.wait();
}

fn lsof_sees(pid: u32, peer: SocketAddr) -> bool {
    let out = Command::new("lsof").args(["-a", "-p", &pid.to_string(), "-iTCP", "-n", "-P"]).output();
    out.map(|o| String::from_utf8_lossy(&o.stdout).contains(&format!("{}->", peer))).unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn holders(pgid: i32, peer: SocketAddr, local: SocketAddr) -> Result<Vec<i32>, String> {
    use libproc::libproc::file_info::{ListFDs, ProcFDType, pidfdinfo};
    use libproc::libproc::net_info::{SocketFDInfo, SocketInfoKind};
    use libproc::libproc::proc_pid::listpidinfo;
    use libproc::processes::{ProcFilter, pids_by_type};
    use std::net::{IpAddr, Ipv4Addr};
    let pids = pids_by_type(ProcFilter::ByProgramGroup { pgrpid: pgid as u32 }).map_err(|e| format!("pids_by_type: {e}"))?;
    let mut out = Vec::new();
    for pid in pids {
        let pid = pid as i32;
        let fds = listpidinfo::<ListFDs>(pid, 4096).map_err(|e| format!("listpidinfo {pid}: {e}"))?;
        for fd in fds {
            if !matches!(ProcFDType::from(fd.proc_fdtype), ProcFDType::Socket) {
                continue;
            }
            let Ok(info) = pidfdinfo::<SocketFDInfo>(pid, fd.proc_fd) else { continue };
            if info.psi.soi_kind != SocketInfoKind::Tcp as i32 {
                continue;
            }
            let ini = unsafe { &info.psi.soi_proto.pri_tcp.tcpsi_ini };
            let v4 = |a: &libproc::libproc::net_info::InSIAddr| IpAddr::V4(Ipv4Addr::from(u32::from_be(unsafe { a.ina_46.i46a_addr4.s_addr })));
            let lport = u16::from_be(ini.insi_lport as u16);
            let fport = u16::from_be(ini.insi_fport as u16);
            let this_side = SocketAddr::new(v4(&ini.insi_laddr), lport);
            let other_side = SocketAddr::new(v4(&ini.insi_faddr), fport);
            if this_side == peer && other_side == local {
                out.push(pid);
            }
        }
    }
    Ok(out)
}

#[cfg(not(target_os = "macos"))]
fn holders(_pgid: i32, _peer: SocketAddr, _local: SocketAddr) -> Result<Vec<i32>, String> {
    Err("macOS only".into())
}

#[cfg(target_os = "macos")]
fn watch(pid: i32) {
    use nix::sys::event::{EvFlags, EventFilter, FilterFlag, KEvent, Kqueue};
    let kq = Kqueue::new().expect("kqueue");
    let ev = KEvent::new(pid as usize, EventFilter::EVFILT_PROC, EvFlags::EV_ADD | EvFlags::EV_ONESHOT, FilterFlag::NOTE_EXIT, 0, 0);
    let start = Instant::now();
    let mut out = [KEvent::new(0, EventFilter::EVFILT_PROC, EvFlags::empty(), FilterFlag::empty(), 0, 0)];
    let timeout = nix::libc::timespec { tv_sec: 20, tv_nsec: 0 };
    match kq.kevent(&[ev], &mut out, Some(timeout)) {
        Ok(1) => println!("KQUEUE fired ms={} ident={} ppid={}", start.elapsed().as_millis(), out[0].ident(), nix::unistd::getppid()),
        Ok(n) => println!("KQUEUE timeout n={n}"),
        Err(e) => println!("KQUEUE error {e}"),
    }
}

#[cfg(not(target_os = "macos"))]
fn watch(_pid: i32) {
    let _ = Instant::now();
    println!("KQUEUE unsupported");
}
