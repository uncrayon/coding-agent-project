//! Where the desktop credential rests (docs/M5.1-PLAN.md §1.4): the macOS Keychain, the Linux
//! Secret Service, or `MemoryStore` in tests. Nothing here writes a file.

use alethio_protocol::SecretStoreKind;
use zeroize::Zeroizing;

/// A full-scope cookie value. It has no `Serialize`, and `Debug` and `Display` print `<redacted>`.
#[derive(Clone, PartialEq, Eq)]
pub struct Credential(Zeroizing<String>);

impl Credential {
    pub fn new(value: String) -> Self {
        Self(Zeroizing::new(value))
    }

    /// The cookie value, for the one header the scheme handler builds.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

impl std::fmt::Display for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

/// The store item: `service` is the product identifier, `account` is `desktop:<install_id>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoreKey {
    pub service: String,
    pub account: String,
}

impl StoreKey {
    pub fn desktop(service: &str, install_id: &str) -> Self {
        StoreKey { service: service.into(), account: format!("desktop:{install_id}") }
    }
}

/// Keychain items stay resident (their access list names the app); a Secret Service item is
/// checked out while the app runs (§3), because any same-user process can read it over D-Bus.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Residence {
    Resident,
    CheckedOut,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StoreError {
    Locked,
    Unavailable(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Locked => f.write_str("the keyring is locked"),
            Self::Unavailable(why) => write!(f, "the secret store is unavailable: {why}"),
        }
    }
}

pub trait SecretStore: Send + Sync {
    fn kind(&self) -> SecretStoreKind;
    fn residence(&self) -> Residence;
    fn get(&self, k: &StoreKey) -> Result<Option<Credential>, StoreError>;
    /// Replaces any item under `k`.
    fn put(&self, k: &StoreKey, c: &Credential) -> Result<(), StoreError>;
    fn delete(&self, k: &StoreKey) -> Result<(), StoreError>;
}

/// The text a cookie value is stored as; anything else in the store is not ours.
fn credential_of(bytes: Vec<u8>) -> Result<Credential, StoreError> {
    let bytes = Zeroizing::new(bytes);
    std::str::from_utf8(&bytes).map(|s| Credential::new(s.to_string())).map_err(|_| StoreError::Unavailable("the stored item is not text".into()))
}

/// The `ViewReason::NoSecretStore` detail on Linux when the shell has no session bus.
pub const NO_BUS: &str = "no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is not set)";

/// The platform store, or the `ViewReason::NoSecretStore` detail.
pub fn open() -> Result<Box<dyn SecretStore>, String> {
    platform::open()
}

#[cfg(target_os = "macos")]
mod platform {
    pub use super::keychain::open;
}

#[cfg(target_os = "linux")]
mod platform {
    pub use super::secret_service::open;
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    pub fn open() -> Result<Box<dyn super::SecretStore>, String> {
        Err("no secret store on this platform".into())
    }
}

/// What a Keychain status code means for the shell, on every platform so it is tested here.
pub fn keychain_status(code: i32, message: Option<String>) -> StoreError {
    match code {
        // errSecUserCanceled, errSecAuthFailed, errSecInteractionNotAllowed: the person said no or
        // could not be asked; retrying after they unlock can work.
        -128 | -25293 | -25308 => StoreError::Locked,
        _ => StoreError::Unavailable(message.unwrap_or_else(|| format!("Keychain status {code}"))),
    }
}

/// errSecItemNotFound.
pub const KEYCHAIN_NOT_FOUND: i32 = -25300;

#[cfg(target_os = "macos")]
mod keychain {
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    use super::*;

    /// A generic password in the login keychain; its default access list names this app.
    pub struct Keychain;

    pub fn open() -> Result<Box<dyn SecretStore>, String> {
        Ok(Box::new(Keychain))
    }

    fn err(e: security_framework::base::Error) -> StoreError {
        keychain_status(e.code(), e.message())
    }

    impl SecretStore for Keychain {
        fn kind(&self) -> SecretStoreKind {
            SecretStoreKind::Keychain
        }

        fn residence(&self) -> Residence {
            Residence::Resident
        }

        fn get(&self, k: &StoreKey) -> Result<Option<Credential>, StoreError> {
            match get_generic_password(&k.service, &k.account) {
                Ok(bytes) => credential_of(bytes).map(Some),
                Err(e) if e.code() == KEYCHAIN_NOT_FOUND => Ok(None),
                Err(e) => Err(err(e)),
            }
        }

        fn put(&self, k: &StoreKey, c: &Credential) -> Result<(), StoreError> {
            set_generic_password(&k.service, &k.account, c.expose().as_bytes()).map_err(err)
        }

        fn delete(&self, k: &StoreKey) -> Result<(), StoreError> {
            match delete_generic_password(&k.service, &k.account) {
                Ok(()) => Ok(()),
                Err(e) if e.code() == KEYCHAIN_NOT_FOUND => Ok(()),
                Err(e) => Err(err(e)),
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn key() -> StoreKey {
            let mut id = [0u8; 8];
            std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom").unwrap(), &mut id).unwrap();
            StoreKey::desktop("dev.alethio.desktop.test", &id.iter().map(|b| format!("{b:02x}")).collect::<String>())
        }

        #[test]
        fn keychain_round_trip() {
            let (s, k) = (Keychain, key());
            assert_eq!(s.get(&k).unwrap(), None);
            s.put(&k, &Credential::new("one".into())).unwrap();
            s.put(&k, &Credential::new("two".into())).unwrap();
            assert_eq!(s.get(&k).unwrap().unwrap().expose(), "two");
            s.delete(&k).unwrap();
            assert_eq!(s.get(&k).unwrap(), None);
            s.delete(&k).unwrap();
        }

        #[test]
        fn keychain_items_stay_resident() {
            assert_eq!(Keychain.residence(), Residence::Resident);
            assert_eq!(Keychain.kind(), SecretStoreKind::Keychain);
        }
    }
}

#[cfg(target_os = "linux")]
mod secret_service {
    use std::collections::HashMap;
    use std::time::Duration;

    use dbus_secret_service::{EncryptionType, Error, SecretService};

    use super::*;

    /// How long an unlock prompt of the service may take before the call gives up.
    const PROMPT_S: u64 = 30;
    const CONNECT: Duration = Duration::from_secs(3);

    /// The default collection of the session's Secret Service. A connection is opened per call:
    /// libdbus connections are not `Sync`, and the shell calls a few times per run.
    pub struct Service;

    /// Only with a bus address: the shell sets `session_bus::DISABLED` when it has none, and
    /// connecting to that fails with a parse error. Connecting is bounded by 3 s.
    pub fn open() -> Result<Box<dyn SecretStore>, String> {
        if crate::session_bus::absent() {
            return Err(NO_BUS.into());
        }
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let r = SecretService::connect(EncryptionType::Plain).and_then(|ss| ss.get_default_collection().map(|_| ())).map_err(|e| match e {
                Error::NoResult => "the Secret Service has no default collection".to_string(),
                e => format!("Secret Service: {e}"),
            });
            let _ = tx.send(r);
        });
        match rx.recv_timeout(CONNECT) {
            Ok(Ok(())) => Ok(Box::new(Service)),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(format!("the Secret Service did not answer within {} s", CONNECT.as_secs())),
        }
    }

    fn err(e: Error) -> StoreError {
        match e {
            Error::Locked | Error::Prompt => StoreError::Locked,
            e => StoreError::Unavailable(e.to_string()),
        }
    }

    fn attrs(k: &StoreKey) -> HashMap<&str, &str> {
        HashMap::from([("service", k.service.as_str()), ("account", k.account.as_str())])
    }

    fn connect() -> Result<SecretService, StoreError> {
        SecretService::connect_with_max_prompt_timeout(EncryptionType::Plain, PROMPT_S).map_err(err)
    }

    impl SecretStore for Service {
        fn kind(&self) -> SecretStoreKind {
            SecretStoreKind::SecretService
        }

        fn residence(&self) -> Residence {
            Residence::CheckedOut
        }

        fn get(&self, k: &StoreKey) -> Result<Option<Credential>, StoreError> {
            let ss = connect()?;
            let found = ss.search_items(attrs(k)).map_err(err)?;
            if found.unlocked.is_empty() && !found.locked.is_empty() {
                ss.unlock_all(&found.locked.iter().collect::<Vec<_>>()).map_err(err)?;
            }
            let Some(item) = found.unlocked.first().or(found.locked.first()) else { return Ok(None) };
            credential_of(item.get_secret().map_err(err)?).map(Some)
        }

        fn put(&self, k: &StoreKey, c: &Credential) -> Result<(), StoreError> {
            let ss = connect()?;
            let col = ss.get_default_collection().map_err(err)?;
            col.ensure_unlocked().map_err(err)?;
            let label = format!("{} desktop credential", k.service);
            col.create_item(&label, attrs(k), c.expose().as_bytes(), true, "text/plain").map(|_| ()).map_err(err)
        }

        fn delete(&self, k: &StoreKey) -> Result<(), StoreError> {
            let ss = connect()?;
            let found = ss.search_items(attrs(k)).map_err(err)?;
            if !found.locked.is_empty() {
                ss.unlock_all(&found.locked.iter().collect::<Vec<_>>()).map_err(err)?;
            }
            for item in found.unlocked.iter().chain(&found.locked) {
                item.delete().map_err(err)?;
            }
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Run inside `dbus-run-session` with an unlocked gnome-keyring (M5.1 P0 row 7):
        /// `cargo test -p alethio-desktop --locked -- --ignored secret_service_round_trip`.
        #[test]
        #[ignore = "needs a session bus with an unlocked Secret Service"]
        fn secret_service_round_trip() {
            let s = open().expect("a Secret Service");
            assert_eq!(s.residence(), Residence::CheckedOut);
            let k = StoreKey::desktop("dev.alethio.desktop.test", &format!("{:x}", std::process::id()));
            s.delete(&k).unwrap();
            assert_eq!(s.get(&k).unwrap(), None);
            s.put(&k, &Credential::new("one".into())).unwrap();
            s.put(&k, &Credential::new("two".into())).unwrap();
            assert_eq!(s.get(&k).unwrap().unwrap().expose(), "two", "put replaces");
            s.delete(&k).unwrap();
            assert_eq!(s.get(&k).unwrap(), None, "deleted items are gone");
        }

        #[test]
        fn no_bus_address_means_no_store_and_no_autolaunch() {
            if !crate::session_bus::absent() {
                return;
            }
            let t0 = std::time::Instant::now();
            assert_eq!(open().err().as_deref(), Some("no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is not set)"), "P0 row 9's detail");
            assert!(t0.elapsed() < Duration::from_millis(100));
        }
    }
}

/// A store in memory, in either residence, for tests.
pub struct MemoryStore {
    pub residence: Residence,
    items: std::sync::Mutex<std::collections::HashMap<(String, String), Credential>>,
}

impl MemoryStore {
    pub fn new(residence: Residence) -> Self {
        Self { residence, items: Default::default() }
    }

    pub fn len(&self) -> usize {
        self.items.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl SecretStore for MemoryStore {
    fn kind(&self) -> SecretStoreKind {
        match self.residence {
            Residence::Resident => SecretStoreKind::Keychain,
            Residence::CheckedOut => SecretStoreKind::SecretService,
        }
    }

    fn residence(&self) -> Residence {
        self.residence
    }

    fn get(&self, k: &StoreKey) -> Result<Option<Credential>, StoreError> {
        Ok(self.items.lock().unwrap().get(&(k.service.clone(), k.account.clone())).cloned())
    }

    fn put(&self, k: &StoreKey, c: &Credential) -> Result<(), StoreError> {
        self.items.lock().unwrap().insert((k.service.clone(), k.account.clone()), c.clone());
        Ok(())
    }

    fn delete(&self, k: &StoreKey) -> Result<(), StoreError> {
        self.items.lock().unwrap().remove(&(k.service.clone(), k.account.clone()));
        Ok(())
    }
}

/// Lets a test keep a handle on the store it hands the app.
impl<S: SecretStore> SecretStore for std::sync::Arc<S> {
    fn kind(&self) -> SecretStoreKind {
        (**self).kind()
    }
    fn residence(&self) -> Residence {
        (**self).residence()
    }
    fn get(&self, k: &StoreKey) -> Result<Option<Credential>, StoreError> {
        (**self).get(k)
    }
    fn put(&self, k: &StoreKey, c: &Credential) -> Result<(), StoreError> {
        (**self).put(k, c)
    }
    fn delete(&self, k: &StoreKey) -> Result<(), StoreError> {
        (**self).delete(k)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_prints_redacted() {
        let c = Credential::new("s3cr3t-cookie-value-0123456789".into());
        for shown in [format!("{c:?}"), format!("{c}"), format!("{:?}", Some(c.clone())), format!("{:#?}", (1, &c))] {
            assert!(shown.contains("<redacted>") && !shown.contains("s3cr3t"), "{shown}");
        }
    }

    #[test]
    fn keychain_statuses_map_to_locked_or_unavailable() {
        assert_eq!(keychain_status(-128, None), StoreError::Locked);
        assert_eq!(keychain_status(-25308, Some("x".into())), StoreError::Locked);
        assert_eq!(keychain_status(-25293, None), StoreError::Locked);
        assert_eq!(keychain_status(-34018, Some("missing entitlement".into())), StoreError::Unavailable("missing entitlement".into()));
        assert!(matches!(keychain_status(-1, None), StoreError::Unavailable(m) if m.contains("-1")));
    }

    #[test]
    fn memory_store_replaces_and_deletes_in_both_residences() {
        for r in [Residence::Resident, Residence::CheckedOut] {
            let s = MemoryStore::new(r);
            let k = StoreKey::desktop("svc", "abc");
            assert_eq!(k.account, "desktop:abc");
            s.put(&k, &Credential::new("a".into())).unwrap();
            s.put(&k, &Credential::new("b".into())).unwrap();
            assert_eq!(s.get(&k).unwrap().unwrap().expose(), "b");
            assert_eq!(s.len(), 1);
            s.delete(&k).unwrap();
            assert!(s.get(&k).unwrap().is_none() && s.is_empty());
        }
    }
}
