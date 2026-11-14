//! `<app-data>/desktop.json`. The shell is its only writer.

use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Theme { #[default] Dark, Light, System }

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Appearance { pub theme: Theme }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DesktopConfig {
    /// Chosen free at first launch, then kept, so the webview's origin and cookie stay valid.
    pub port: u16,
    /// LAN listening. Off until "Pair a phone"; the LAN switch turns it off.
    #[serde(default)]
    pub lan: bool,
    /// Raised only by "Reset pairing"; workerd revokes every phone, desktop and viewer when it grows.
    #[serde(default)]
    pub pairing_epoch: u32,
    /// The setup window's **View only on this computer** (docs/M5.1-PLAN.md §1.4).
    #[serde(default)]
    pub view_only: bool,
    /// 32 random hex characters, written once: names the desktop credential's store item.
    #[serde(default)]
    pub install_id: String,
    #[serde(default = "completed_before_onboarding")]
    pub onboarding_complete: bool,
    #[serde(default)]
    pub appearance: Appearance,
}

fn completed_before_onboarding() -> bool { true }

impl DesktopConfig {
    /// Reads the file, or creates it with a port from `pick_port` when it is absent. A file that
    /// does not parse is an error, never silently replaced: its port names the webview's origin.
    /// A file without an `install_id` (M5) gets one, saved at once.
    pub fn load_or_create(path: &Path, pick_port: impl FnOnce() -> io::Result<u16>) -> io::Result<Self> {
        let mut c = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{}: {e}", path.display())))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => DesktopConfig { port: pick_port()?, lan: false, pairing_epoch: 0, view_only: false, install_id: String::new(), onboarding_complete: false, appearance: Appearance::default() },
            Err(e) => return Err(e),
        };
        if c.install_id.is_empty() || !path.exists() {
            if c.install_id.is_empty() {
                c.install_id = new_install_id()?;
            }
            c.save(path)?;
        }
        Ok(c)
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        crate::dirs::write_atomic(path, &serde_json::to_vec_pretty(self).expect("config serializes"))
    }
}

fn new_install_id() -> io::Result<String> {
    let mut b = [0u8; 16];
    io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut b)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_load_picks_a_port_and_later_loads_keep_it() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("desktop.json");
        let a = DesktopConfig::load_or_create(&p, || Ok(41234)).unwrap();
        assert_eq!((a.port, a.lan, a.pairing_epoch, a.view_only), (41234, false, 0, false));
        assert!(!a.onboarding_complete);
        assert!(a.install_id.len() == 32 && a.install_id.bytes().all(|b| b.is_ascii_hexdigit()), "{}", a.install_id);
        let b = DesktopConfig::load_or_create(&p, || panic!("port picked twice")).unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn an_m5_file_gets_an_install_id_once() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("desktop.json");
        std::fs::write(&p, r#"{"port":4000,"lan":true,"pairing_epoch":2}"#).unwrap();
        let a = DesktopConfig::load_or_create(&p, || panic!("no port pick")).unwrap();
        assert_eq!((a.port, a.lan, a.pairing_epoch, a.view_only), (4000, true, 2, false));
        assert!(a.onboarding_complete, "existing installations do not repeat first run");
        assert_eq!(a.install_id.len(), 32);
        assert_eq!(DesktopConfig::load_or_create(&p, || panic!()).unwrap().install_id, a.install_id);
    }

    #[test]
    fn a_corrupt_file_is_an_error_not_a_new_port() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("desktop.json");
        std::fs::write(&p, "{not json").unwrap();
        assert!(DesktopConfig::load_or_create(&p, || Ok(1)).is_err());
    }

    #[test]
    fn appearance_defaults_to_dark_and_round_trips_only_supported_preferences() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("desktop.json");
        std::fs::write(&p, r#"{"port":4000,"install_id":"existing"}"#).unwrap();
        let mut config = DesktopConfig::load_or_create(&p, || panic!()).unwrap();
        assert_eq!(config.appearance, Appearance { theme: Theme::Dark });
        for theme in [Theme::Light, Theme::System, Theme::Dark] {
            config.appearance = Appearance { theme };
            config.save(&p).unwrap();
            assert_eq!(DesktopConfig::load_or_create(&p, || panic!()).unwrap().appearance, Appearance { theme });
        }
        for invalid in [r#"{"theme":"sepia"}"#, r#"{"theme":"dark","command":"set_lan"}"#, r#"{}"#] {
            assert!(serde_json::from_str::<Appearance>(invalid).is_err(), "{invalid}");
        }
    }
}
