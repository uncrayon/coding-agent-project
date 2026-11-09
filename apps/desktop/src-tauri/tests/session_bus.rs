//! The shell never autolaunches a D-Bus session bus (e2e-m5 scenario Q): with no address at
//! launch it sets `session_bus::DISABLED`, and its own children see the address they started with.

use std::ffi::OsStr;
use std::process::Command;

use alethio_desktop::session_bus::{self, VAR};

#[test]
fn no_address_at_launch_becomes_the_disabled_address() {
    assert_eq!(session_bus::launch_value(None), Some("disabled:"));
    assert_eq!(session_bus::launch_value(Some(OsStr::new(""))), Some("disabled:"));
    assert_eq!(session_bus::launch_value(Some(OsStr::new("unix:path=/run/user/1000/bus"))), None);
    assert_eq!(session_bus::launch_value(Some(OsStr::new("disabled:"))), None);
}

fn child_sees(cmd: &mut Command) -> String {
    let out = cmd.args(["-c", "printf %s \"${DBUS_SESSION_BUS_ADDRESS-unset}\""]).output().unwrap();
    String::from_utf8(out.stdout).unwrap()
}

/// The one test in this binary that changes the environment.
#[test]
fn without_a_bus_the_shell_disables_it_for_itself_only() {
    // SAFETY: no other test in this binary reads or writes the environment.
    unsafe { std::env::remove_var(VAR) };
    session_bus::disable_autolaunch();
    assert_eq!(std::env::var(VAR).as_deref(), Ok("disabled:"));
    assert_eq!(child_sees(&mut Command::new("sh")), "disabled:");
    assert_eq!(child_sees(session_bus::as_launched(&mut Command::new("sh"))), "unset");
    #[cfg(target_os = "linux")]
    {
        let t0 = std::time::Instant::now();
        assert_eq!(alethio_desktop::secret_store::open().err().as_deref(), Some(alethio_desktop::secret_store::NO_BUS));
        assert!(t0.elapsed() < std::time::Duration::from_millis(100), "{:?}", t0.elapsed());
    }
}

/// Run alone, with `DISPLAY` on a running X server and `dbus-launch` installed (the e2e box):
/// `cargo test -p alethio-desktop --locked --test session_bus -- --ignored --exact no_client_autolaunches_a_bus_at_the_disabled_address`.
#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs an X server in DISPLAY and dbus-launch"]
fn no_client_autolaunches_a_bus_at_the_disabled_address() {
    use std::os::unix::fs::MetadataExt;
    let uid = std::fs::metadata("/proc/self").unwrap().uid();
    let mine = |prefix: &str, dir: &str| -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.metadata().is_ok_and(|m| m.uid() == uid))
            .filter(|e| prefix.is_empty() || e.file_name().to_string_lossy().starts_with(prefix))
            .map(|e| e.path().display().to_string())
            .collect()
    };
    let daemons = || -> Vec<String> { mine("", "/proc").into_iter().filter(|p| std::fs::read_to_string(format!("{p}/comm")).is_ok_and(|c| c.trim() == "dbus-daemon")).collect() };
    let home = tempfile::tempdir().unwrap();
    // SAFETY: run alone (`--exact`); nothing else in the process reads the environment.
    unsafe {
        std::env::set_var("HOME", home.path());
        std::env::remove_var(VAR);
    }
    session_bus::disable_autolaunch();
    let (before, sockets) = (daemons(), mine("dbus-", "/tmp"));
    let gdbus = ["call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.GetId"];
    let dbus_send = ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.GetId"];

    let crate_err = dbus_secret_service::SecretService::connect(dbus_secret_service::EncryptionType::Plain).err().map(|e| e.to_string());
    let glib = Command::new("gdbus").args(gdbus).output().unwrap();
    let libdbus = Command::new("dbus-send").args(dbus_send).output().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert!(crate_err.as_deref().is_some_and(|e| e.contains("address")), "the dbus crate: {crate_err:?}");
    assert!(!glib.status.success(), "gdbus: {}", String::from_utf8_lossy(&glib.stdout));
    assert!(!libdbus.status.success(), "dbus-send: {}", String::from_utf8_lossy(&libdbus.stdout));
    assert_eq!(daemons(), before, "no dbus-daemon started");
    assert_eq!(mine("dbus-", "/tmp"), sockets, "no /tmp/dbus-* socket");
    assert!(!home.path().join(".dbus").exists(), "no ~/.dbus");

    let launched = Command::new("dbus-send").args(dbus_send).env_remove(VAR).output().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(500));
    let started: Vec<String> = daemons().into_iter().filter(|p| !before.contains(p)).collect();
    for p in &started {
        let _ = Command::new("kill").arg(p.trim_start_matches("/proc/")).status();
    }
    assert!(launched.status.success() && !started.is_empty(), "without the address dbus-send autolaunches a bus, so the checks above can see one");
    assert!(home.path().join(".dbus/session-bus").is_dir());
}
