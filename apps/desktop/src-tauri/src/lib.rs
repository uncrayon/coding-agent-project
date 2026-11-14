//! The desktop shell's logic, with no Tauri in it: `main.rs` owns the windows and calls in here.
//! Sidecars are spawned and reaped only by the supervisor thread (`supervisor.rs`); their state
//! changes only through `sidecar::step`.

pub mod app;
pub mod claude;
pub mod claude_sdk;
pub mod config;
pub mod cp;
pub mod credential;
pub mod dirs;
pub mod http;
pub mod keys;
pub mod lan;
pub mod logins;
pub mod qr;
pub mod scheme;
pub mod secret_store;
pub mod session_bus;
pub mod sidecar;
pub mod signals;
pub mod stack;
pub mod status;
pub mod supervisor;

/// RFC 3339 in UTC, the form every wall time in `DesktopStatus` and `RunState` takes.
pub fn rfc3339(t: std::time::SystemTime) -> String {
    time::OffsetDateTime::from(t).format(&time::format_description::well_known::Rfc3339).unwrap_or_default()
}

pub mod workspaces;
