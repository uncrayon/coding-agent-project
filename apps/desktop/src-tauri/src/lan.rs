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
/// `current`, the address workerd serves now: "Pair a phone" sets that address too, so turning
/// LAN listening on is not seen as a change. `enabled` is read each round; while it is false
/// nothing is detected.
pub fn watch(
    every: Duration,
    current: impl Fn() -> Option<IpAddr> + Send + 'static,
    enabled: impl Fn() -> bool + Send + 'static,
    detect: impl Fn() -> Option<IpAddr> + Send + 'static,
    changed: impl Fn(Option<IpAddr>) + Send + 'static,
) {
    std::thread::Builder::new()
        .name("lan".into())
        .spawn(move || {
            loop {
                std::thread::sleep(every);
                if !enabled() {
                    continue;
                }
                let now = detect();
                if now != current() {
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
    fn only_an_address_other_than_the_served_one_is_a_change() {
        use std::sync::{Arc, Mutex};
        let a: IpAddr = "192.0.2.2".parse().unwrap();
        let b: IpAddr = "192.0.2.3".parse().unwrap();
        // Off at launch (None), then "Pair a phone" serves `a`: the watcher must not report `a`.
        let served = Arc::new(Mutex::new(Some(a)));
        let seen = Arc::new(Mutex::new(vec![]));
        let on_net = Arc::new(Mutex::new(Some(a)));
        let (s1, s2, n) = (served.clone(), served.clone(), on_net.clone());
        let log = seen.clone();
        watch(
            Duration::from_millis(5),
            move || *s1.lock().unwrap(),
            || true,
            move || *n.lock().unwrap(),
            move |addr| {
                log.lock().unwrap().push(addr);
                *s2.lock().unwrap() = addr;
            },
        );
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(*seen.lock().unwrap(), vec![]);
        *on_net.lock().unwrap() = Some(b);
        for _ in 0..400 {
            if !seen.lock().unwrap().is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(*seen.lock().unwrap(), vec![Some(b)]);
    }

    #[test]
    fn detect_never_answers_loopback() {
        assert!(detect().is_none_or(|a| !a.is_loopback()));
    }
}
