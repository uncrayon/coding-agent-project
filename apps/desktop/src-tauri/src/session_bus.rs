//! The shell never autolaunches a D-Bus session bus. With `DBUS_SESSION_BUS_ADDRESS` unset or
//! empty and `DISPLAY` set, GLib (GTK, WebKitGTK) and libdbus start one through `dbus-launch`,
//! and its daemon, `~/.dbus/session-bus/` file and `/tmp/dbus-*` socket outlive the app.

use std::ffi::OsStr;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

pub const VAR: &str = "DBUS_SESSION_BUS_ADDRESS";

/// An address GLib, libdbus and so the `dbus` crate all refuse to parse, so they fail at once
/// instead of autolaunching.
pub const DISABLED: &str = "disabled:";

static SET_BY_SHELL: AtomicBool = AtomicBool::new(false);

/// What the shell sets the variable to, given its value at launch.
pub fn launch_value(at_launch: Option<&OsStr>) -> Option<&'static str> {
    at_launch.is_none_or(OsStr::is_empty).then_some(DISABLED)
}

/// Whether the process has no bus to connect to.
pub fn absent() -> bool {
    std::env::var_os(VAR).is_none_or(|v| v.is_empty() || v == DISABLED)
}

/// First thing in `main`, before GTK, WebKit or any D-Bus client starts.
pub fn disable_autolaunch() {
    if let Some(v) = launch_value(std::env::var_os(VAR).as_deref()) {
        // SAFETY: `main` calls this before it starts a thread.
        unsafe { std::env::set_var(VAR, v) };
        SET_BY_SHELL.store(true, Ordering::SeqCst);
    }
}

/// A child that inherits the shell's environment gets the user's own: without the address the
/// shell set for itself.
pub fn as_launched(cmd: &mut Command) -> &mut Command {
    if SET_BY_SHELL.load(Ordering::SeqCst) {
        cmd.env_remove(VAR);
    }
    cmd
}
