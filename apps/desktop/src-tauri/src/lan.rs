//! The LAN address the phone reaches, and its re-detection while LAN listening is on.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::time::Duration;

/// How often the address is checked while LAN listening is on; also covers wake from sleep.
pub const REDETECT_EVERY: Duration = Duration::from_secs(15);

/// The local address the kernel would use toward the internet: a UDP `connect` sends no
/// packet. Loopback, unspecified or link-local means no LAN address.
pub fn detect() -> Option<IpAddr> {
    let s = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    s.connect(SocketAddr::from(([192, 0, 2, 1], 9))).ok()?;
    usable(s.local_addr().ok()?.ip())
}

pub fn usable(a: IpAddr) -> Option<IpAddr> {
    match a {
        IpAddr::V4(v) if v.is_loopback() || v.is_unspecified() || v.is_link_local() => None,
        IpAddr::V6(_) => None,
        a => Some(a),
    }
}

/// `<LocalHostName>.local` on macOS, so the phone's origin survives an address change.
pub fn local_host_name() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("/usr/sbin/scutil").args(["--get", "LocalHostName"]).env_clear().output().ok()?;
        let name = String::from_utf8(out.stdout).ok()?.trim().to_string();
        let ok = out.status.success() && !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        ok.then(|| format!("{name}.local"))
    }
    #[cfg(not(target_os = "macos"))]
    None
}

/// Runs `detect` every `every` and calls `changed` with the new address when it differs from
/// the last one seen. `enabled` is read each round; while it is false nothing is detected.
pub fn watch(
    every: Duration,
    start: Option<IpAddr>,
    enabled: impl Fn() -> bool + Send + 'static,
    detect: impl Fn() -> Option<IpAddr> + Send + 'static,
    changed: impl Fn(Option<IpAddr>) + Send + 'static,
) {
    std::thread::Builder::new()
        .name("lan".into())
        .spawn(move || {
            let mut last = start;
            loop {
                std::thread::sleep(every);
                if !enabled() {
                    continue;
                }
                let now = detect();
                if now != last {
                    last = now;
                    changed(now);
                }
            }
        })
        .expect("spawn the lan thread");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_and_link_local_are_no_address() {
        assert_eq!(usable("127.0.0.1".parse().unwrap()), None);
        assert_eq!(usable("0.0.0.0".parse().unwrap()), None);
        assert_eq!(usable("169.254.3.4".parse().unwrap()), None);
        assert_eq!(usable("192.0.2.2".parse().unwrap()), Some("192.0.2.2".parse().unwrap()));
        assert_eq!(usable("10.1.2.3".parse().unwrap()), Some("10.1.2.3".parse().unwrap()));
    }

    #[test]
    fn detect_never_answers_loopback() {
        assert!(detect().is_none_or(|a| !a.is_loopback()));
    }
}
