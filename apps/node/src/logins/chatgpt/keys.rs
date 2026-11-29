//! The grant's wrapping key (§1.7 Storage): `KeyStore`, its macOS Keychain implementation, the
//! deadline every read runs under, and the AES-256-GCM seal of the refresh token.

use std::sync::Arc;
use std::time::Duration;

use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use zeroize::Zeroizing;

use super::Secret;

/// The grant's wrapping key: the Keychain item `Alethio node grant key` on macOS, or a test
/// fake. Blocking: the broker calls it on a blocking task under `KEY_DEADLINE`, never under the
/// launch gate or its state mutex.
pub trait KeyStore: Send + Sync {
    /// The 32-byte key, made and stored first when none exists and `create` is set.
    fn key(&self, create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyError {
    /// Cannot be read now: locked, access denied, or a prompt dismissed (`Locked { gone: false }`).
    Locked,
    /// The item is confirmed missing (`Locked { gone: true }`).
    Gone,
}

const KEY_DEADLINE: Duration = Duration::from_secs(10);

/// Reads the key on a blocking task. A read past the deadline is `Locked`, so a locked keychain
/// or a prompt nobody answers stalls nothing.
pub(super) async fn read(keys: &Arc<dyn KeyStore>, create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError> {
    let keys = keys.clone();
    match tokio::time::timeout(KEY_DEADLINE, tokio::task::spawn_blocking(move || keys.key(create))).await {
        Ok(Ok(read)) => read,
        _ => Err(KeyError::Locked),
    }
}

/// The host id and the generation, so a ciphertext copied from another row or generation fails
/// to open.
fn aad(host_id: &str, generation: u64) -> Vec<u8> {
    [host_id.as_bytes(), &[0], &generation.to_be_bytes()].concat()
}

fn cipher(key: &[u8; 32]) -> LessSafeKey {
    LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).expect("a 32-byte AES-256 key"))
}

/// A fresh nonce, then the ciphertext and its tag.
pub(super) fn seal(key: &[u8; 32], host_id: &str, generation: u64, refresh: &Secret) -> Vec<u8> {
    let nonce = super::attempt::random::<NONCE_LEN>();
    let mut out = Zeroizing::new(refresh.expose().as_bytes().to_vec());
    cipher(key)
        .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(aad(host_id, generation)), &mut *out)
        .expect("AES-GCM seals");
    [&nonce[..], &out].concat()
}

pub(super) fn open(key: &[u8; 32], host_id: &str, generation: u64, sealed: &[u8]) -> Option<Secret> {
    let (nonce, body) = sealed.split_at_checked(NONCE_LEN)?;
    let mut body = Zeroizing::new(body.to_vec());
    let nonce = Nonce::try_assume_unique_for_key(nonce).ok()?;
    let plain = cipher(key).open_in_place(nonce, Aad::from(aad(host_id, generation)), &mut body).ok()?;
    std::str::from_utf8(plain).ok().map(|s| Secret::new(s.to_string()))
}

/// One item of the login keychain, or in tests of a keychain file the test made: the grant's key,
/// or the Cloudflare credential's (docs/CLOUDFLARE-COMPUTE.md §2.3), its own item so signing out
/// of one never touches the other.
#[cfg(target_os = "macos")]
pub struct Keychain {
    service: &'static str,
    file: Option<security_framework::os::macos::keychain::SecKeychain>,
}

#[cfg(target_os = "macos")]
impl Keychain {
    pub const GRANT: &str = "Alethio node grant key";
    pub const CLOUDFLARE: &str = "Alethio node Cloudflare key";
    pub const ACCOUNT: &str = "alethio-node";

    pub fn grant() -> Self {
        Self { service: Self::GRANT, file: None }
    }

    /// The Cloudflare key's item in the login keychain. Absent from every test build, so no test
    /// can reach it.
    #[cfg(not(any(test, feature = "test-auto-allow", feature = "test-fake-upstream")))]
    pub fn cloudflare() -> Self {
        Self { service: Self::CLOUDFLARE, file: None }
    }

    #[cfg(test)]
    pub(super) fn in_file(file: security_framework::os::macos::keychain::SecKeychain) -> Self {
        Self { service: Self::GRANT, file: Some(file) }
    }

    #[cfg(test)]
    pub(super) fn cloudflare_in_file(file: security_framework::os::macos::keychain::SecKeychain) -> Self {
        Self { service: Self::CLOUDFLARE, file: Some(file) }
    }

    /// Deletes the item; a missing item is not an error.
    pub fn forget(&self) -> Result<(), KeyError> {
        use security_framework::os::macos::passwords::find_generic_password;
        const ITEM_NOT_FOUND: i32 = -25300;
        match find_generic_password(self.file.as_ref().map(std::slice::from_ref), self.service, Self::ACCOUNT) {
            Ok((_, item)) => {
                item.delete();
                Ok(())
            }
            Err(e) if e.code() == ITEM_NOT_FOUND => Ok(()),
            Err(_) => Err(KeyError::Locked),
        }
    }
}

#[cfg(target_os = "macos")]
impl KeyStore for Keychain {
    fn key(&self, create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError> {
        use security_framework::os::macos::keychain::SecKeychain;
        use security_framework::os::macos::passwords::find_generic_password;
        const ITEM_NOT_FOUND: i32 = -25300;
        let search = self.file.as_ref().map(std::slice::from_ref);
        match find_generic_password(search, self.service, Self::ACCOUNT) {
            Ok((stored, _)) => <[u8; 32]>::try_from(&*stored).map(Zeroizing::new).map_err(|_| KeyError::Gone),
            Err(e) if e.code() == ITEM_NOT_FOUND && create => {
                let key = Zeroizing::new(super::attempt::random::<32>());
                let keychain = match &self.file {
                    Some(file) => file.clone(),
                    None => SecKeychain::default().map_err(|_| KeyError::Locked)?,
                };
                keychain.add_generic_password(self.service, Self::ACCOUNT, &*key).map_err(|_| KeyError::Locked)?;
                Ok(key)
            }
            Err(e) if e.code() == ITEM_NOT_FOUND => Err(KeyError::Gone),
            Err(_) => Err(KeyError::Locked),
        }
    }
}

/// No keychain off macOS, where sign-in and Cloudflare connect are refused anyway.
#[cfg(not(target_os = "macos"))]
pub struct Keychain;

#[cfg(not(target_os = "macos"))]
impl Keychain {
    pub fn grant() -> Self {
        Keychain
    }

    #[cfg(not(any(test, feature = "test-auto-allow", feature = "test-fake-upstream")))]
    pub fn cloudflare() -> Self {
        Keychain
    }

    pub fn forget(&self) -> Result<(), KeyError> {
        Ok(())
    }
}

#[cfg(not(target_os = "macos"))]
impl KeyStore for Keychain {
    fn key(&self, _create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError> {
        Err(KeyError::Locked)
    }
}
