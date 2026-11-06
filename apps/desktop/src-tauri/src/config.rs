//! `<app-data>/desktop.json`. The shell is its only writer.

use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DesktopConfig {
    /// Chosen free at first launch, then kept, so the webview's origin and cookie stay valid.
    pub port: u16,
    /// LAN listening. Off until "Pair a phone"; the LAN switch turns it off.
    #[serde(default)]
    pub lan: bool,
    /// Raised only by "Reset pairing"; workerd revokes every phone and viewer when it grows.
    #[serde(default)]
    pub pairing_epoch: u32,
}

impl DesktopConfig {
    /// Reads the file, or creates it with a port from `pick_port` when it is absent. A file that
    /// does not parse is an error, never silently replaced: its port names the webview's origin.
    pub fn load_or_create(path: &Path, pick_port: impl FnOnce() -> io::Result<u16>) -> io::Result<Self> {
        match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{}: {e}", path.display()))),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let c = DesktopConfig { port: pick_port()?, lan: false, pairing_epoch: 0 };
                c.save(path)?;
                Ok(c)
            }
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        crate::dirs::write_atomic(path, &serde_json::to_vec_pretty(self).expect("config serializes"))
    }
}

/// A port nothing listens on now, from the kernel.
pub fn free_port() -> io::Result<u16> {
    Ok(std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_load_picks_a_port_and_later_loads_keep_it() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("desktop.json");
        let a = DesktopConfig::load_or_create(&p, || Ok(41234)).unwrap();
        assert_eq!(a, DesktopConfig { port: 41234, lan: false, pairing_epoch: 0 });
        let b = DesktopConfig::load_or_create(&p, || panic!("port picked twice")).unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn a_corrupt_file_is_an_error_not_a_new_port() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("desktop.json");
        std::fs::write(&p, "{not json").unwrap();
        assert!(DesktopConfig::load_or_create(&p, || Ok(1)).is_err());
    }
}
