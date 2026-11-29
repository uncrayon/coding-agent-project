//! The Cloudflare credential's wrapping key (docs/CLOUDFLARE-COMPUTE.md §2.3): the ChatGPT grant's
//! [`KeyStore`] and [`Keychain`] with its own item, so signing out of one never touches the other,
//! and the AES-256-GCM seal of each secret under it.

use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use zeroize::Zeroizing;

pub use crate::logins::chatgpt::KeyError;
use crate::logins::chatgpt::{KeyStore, Keychain};

/// The wrapping key's store. Blocking; callers run it off the async runtime.
pub trait Keys: Send + Sync {
    /// The 32-byte key, made and stored first when none exists and `create` is set.
    fn key(&self, create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError>;
    /// Deletes the key; a missing key is not an error.
    fn forget(&self) -> Result<(), KeyError>;
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("os randomness");
    bytes
}

fn cipher(key: &[u8; 32]) -> LessSafeKey {
    LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).expect("a 32-byte AES-256 key"))
}

/// A fresh nonce, then the ciphertext and its tag. `aad` binds the blob to its row.
pub fn seal(key: &[u8; 32], aad: &[u8], plain: &[u8]) -> Vec<u8> {
    let nonce = random::<NONCE_LEN>();
    let mut out = Zeroizing::new(plain.to_vec());
    cipher(key).seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(aad), &mut *out).expect("AES-GCM seals");
    [&nonce[..], &out].concat()
}

pub fn open(key: &[u8; 32], aad: &[u8], sealed: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let (nonce, body) = sealed.split_at_checked(NONCE_LEN)?;
    let mut body = Zeroizing::new(body.to_vec());
    let nonce = Nonce::try_assume_unique_for_key(nonce).ok()?;
    let plain = cipher(key).open_in_place(nonce, Aad::from(aad), &mut body).ok()?;
    Some(Zeroizing::new(plain.to_vec()))
}

/// The Cloudflare key's own Keychain item, which only a non-test build of the node's `main` makes.
impl Keys for Keychain {
    fn key(&self, create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError> {
        KeyStore::key(self, create)
    }
    fn forget(&self) -> Result<(), KeyError> {
        Keychain::forget(self)
    }
}

/// Test builds only: the key in a file a hermetic e2e made, named by `ALETHIO_TEST_CF_KEY_FILE`.
#[cfg(any(feature = "test-auto-allow", feature = "test-fake-upstream"))]
pub struct FileKeys(pub std::path::PathBuf);

#[cfg(any(feature = "test-auto-allow", feature = "test-fake-upstream"))]
impl Keys for FileKeys {
    fn key(&self, create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError> {
        match std::fs::read(&self.0) {
            Ok(b) => <[u8; 32]>::try_from(b.as_slice()).map(Zeroizing::new).map_err(|_| KeyError::Gone),
            Err(_) if create => {
                let key = random::<32>();
                std::fs::write(&self.0, key).map_err(|_| KeyError::Locked)?;
                Ok(Zeroizing::new(key))
            }
            Err(_) => Err(KeyError::Gone),
        }
    }
    fn forget(&self) -> Result<(), KeyError> {
        let _ = std::fs::remove_file(&self.0);
        Ok(())
    }
}

/// A key store in memory, for tests and for the container node, which keeps nothing sealed.
#[derive(Default)]
pub struct MemoryKeys(std::sync::Mutex<Option<[u8; 32]>>);

impl Keys for MemoryKeys {
    fn key(&self, create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError> {
        let mut k = self.0.lock().unwrap();
        match (*k, create) {
            (Some(key), _) => Ok(Zeroizing::new(key)),
            (None, true) => {
                let key = random::<32>();
                *k = Some(key);
                Ok(Zeroizing::new(key))
            }
            (None, false) => Err(KeyError::Gone),
        }
    }

    fn forget(&self) -> Result<(), KeyError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seal_opens_only_with_its_key_and_its_row() {
        let key = random::<32>();
        let sealed = seal(&key, b"account\0token\x001", b"cf-secret");
        assert_eq!(&**open(&key, b"account\0token\x001", &sealed).unwrap(), b"cf-secret");
        assert!(open(&key, b"account\0token\x002", &sealed).is_none(), "another generation");
        assert!(open(&random::<32>(), b"account\0token\x001", &sealed).is_none(), "another key");
        let mut flipped = sealed.clone();
        *flipped.last_mut().unwrap() ^= 1;
        assert!(open(&key, b"account\0token\x001", &flipped).is_none(), "tampered");
        assert!(!sealed.windows(9).any(|w| w == b"cf-secret"), "no plaintext in the blob");
    }
}
