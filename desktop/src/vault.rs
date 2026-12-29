//! The one file the app keeps: everything it stores, encrypted with a key
//! made from the app password.
//!
//! `magic ‖ salt (16) ‖ nonce (24) ‖ XChaCha20-Poly1305 ciphertext`. Magic and
//! salt are authenticated too. The key is Argon2id(password, salt); its cost
//! is part of the format (the version in `MAGIC`), so nobody can lower it by
//! editing the file.

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

const MAGIC: &[u8; 8] = b"VICARDT1";
const SALT: usize = 16;
const NONCE: usize = 24;
const HEAD: usize = MAGIC.len() + SALT;
/// Argon2id: 256 MiB, 3 passes. About a second per guess on a PC.
const MEMORY_KIB: u32 = if cfg!(test) { 64 } else { 256 * 1024 };
const PASSES: u32 = 3;

pub const MIN_PASSWORD: usize = 10;

/// What the vault holds. Wiped from memory when dropped.
#[derive(Clone, PartialEq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct State {
    /// The address and certificate the app was set up with: a changed file in
    /// `~/.config` cannot send you to another server unnoticed.
    pub url: String,
    pub cert: Option<String>,
    /// `Set-Cookie` lines: the sign-in.
    pub cookies: Vec<String>,
    /// The app's own token at Vicar, for a new session after a restart; empty without one.
    #[serde(default)]
    pub token: String,
    /// The page's storage as JSON: view settings and unsent drafts.
    pub storage: String,
}

pub struct Vault {
    path: PathBuf,
    salt: [u8; SALT],
    key: Zeroizing<[u8; 32]>,
}

#[derive(Debug)]
pub enum Error {
    /// Wrong password, or the file was changed: indistinguishable by design.
    Locked,
    Io(io::Error),
}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Error::Io(e)
    }
}

impl State {
    pub fn new(url: String, cert: Option<String>) -> State {
        State { url, cert, cookies: Vec::new(), token: String::new(), storage: String::new() }
    }
}

impl Vault {
    pub fn create(path: &Path, password: &str, state: &State) -> Result<Vault, Error> {
        let salt = random::<SALT>()?;
        let vault = Vault { path: path.to_owned(), salt, key: derive(password, &salt)? };
        vault.save(state)?;
        Ok(vault)
    }

    /// Takes about a second: call it off the main thread.
    pub fn open(path: &Path, password: &str) -> Result<(Vault, State), Error> {
        Vault::open_by(path, |salt| derive(password, salt))
    }

    /// With the key an unlocked app handed to its update (`Vault::key`).
    pub fn open_with_key(path: &Path, key: Zeroizing<[u8; 32]>) -> Result<(Vault, State), Error> {
        Vault::open_by(path, |_| Ok(key))
    }

    /// Opens the vault without the password: never to be written to disk.
    pub fn key(&self) -> Zeroizing<[u8; 32]> {
        self.key.clone()
    }

    fn open_by(path: &Path, key: impl FnOnce(&[u8]) -> Result<Zeroizing<[u8; 32]>, Error>) -> Result<(Vault, State), Error> {
        let file = fs::read(path)?;
        if file.len() < HEAD + NONCE || !file.starts_with(MAGIC) {
            return Err(Error::Locked);
        }
        let (head, rest) = file.split_at(HEAD);
        let (nonce, sealed) = rest.split_at(NONCE);
        let salt: [u8; SALT] = head[MAGIC.len()..].try_into().expect("length checked");
        let key = key(&salt)?;
        let plain = XChaCha20Poly1305::new(key.as_slice().into())
            .decrypt(XNonce::from_slice(nonce), Payload { msg: sealed, aad: head })
            .map(Zeroizing::new)
            .map_err(|_| Error::Locked)?;
        let state = serde_json::from_slice(&plain).map_err(|_| Error::Locked)?;
        Ok((Vault { path: path.to_owned(), salt, key }, state))
    }

    /// Encrypts with a fresh nonce and replaces the file in one step.
    pub fn save(&self, state: &State) -> Result<(), Error> {
        let plain = Zeroizing::new(serde_json::to_vec(state).map_err(io::Error::from)?);
        let mut file = [MAGIC.as_slice(), &self.salt].concat();
        let nonce = random::<NONCE>()?;
        let sealed = XChaCha20Poly1305::new(self.key.as_slice().into())
            .encrypt(XNonce::from_slice(&nonce), Payload { msg: &plain, aad: &file })
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?;
        file.extend_from_slice(&nonce);
        file.extend_from_slice(&sealed);

        let dir = self.path.parent().expect("the vault lies in a folder");
        private_dir(dir)?;
        let new = self.path.with_extension("new");
        let _ = fs::remove_file(&new);
        let mut out = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&new)?;
        out.write_all(&file)?;
        out.sync_all()?;
        fs::rename(&new, &self.path)?;
        Ok(())
    }
}

fn derive(password: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, Error> {
    let params = Params::new(MEMORY_KIB, PASSES, 1, Some(32)).expect("valid constants");
    let mut key = Zeroizing::new([0; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, key.as_mut_slice())
        .map_err(|e| io::Error::other(e.to_string()))?;
    Ok(key)
}

fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(bytes)
}

/// A folder closed to other users of this PC.
pub fn private_dir(dir: &Path) -> io::Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> State {
        State {
            url: "https://192.168.0.10:3077".into(),
            cert: Some("CERT".into()),
            cookies: vec!["vicar_session=SECRET-TOKEN".into()],
            token: "DEVICE-TOKEN".into(),
            storage: "{}".into(),
        }
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vicar-vault-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir.join("vault")
    }

    #[test]
    fn opens_with_the_password_only() {
        let path = temp("open");
        Vault::create(&path, "correct horse", &state()).unwrap();
        assert!(Vault::open(&path, "correct horse").unwrap().1 == state());
        assert!(matches!(Vault::open(&path, "correct horsf"), Err(Error::Locked)));
        assert!(matches!(Vault::open(&path, ""), Err(Error::Locked)));
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn opens_with_the_key_of_an_unlocked_app() {
        let path = temp("key");
        let vault = Vault::create(&path, "correct horse", &state()).unwrap();
        let (again, found) = Vault::open_with_key(&path, vault.key()).unwrap();
        assert!(found == state());
        again.save(&found).unwrap();
        assert!(Vault::open(&path, "correct horse").is_ok(), "the password still fits");
        assert!(matches!(Vault::open_with_key(&path, Zeroizing::new([7; 32])), Err(Error::Locked)));
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_vault_from_before_tokens_opens() {
        let old = r#"{"url":"https://192.168.0.10:3077","cert":null,"cookies":["a=b"],"storage":"{}"}"#;
        let state: State = serde_json::from_str(old).unwrap();
        assert!(state.token.is_empty() && state.cookies.len() == 1);
    }

    #[test]
    fn nothing_readable_on_disk_and_closed_to_others() {
        let path = temp("disk");
        let vault = Vault::create(&path, "correct horse", &state()).unwrap();
        let first = fs::read(&path).unwrap();
        for secret in ["SECRET", "DEVICE", "192.168", "CERT", "horse"] {
            assert!(!first.windows(secret.len()).any(|w| w == secret.as_bytes()), "{secret}");
        }
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        // The same content never looks the same twice.
        vault.save(&state()).unwrap();
        assert_ne!(first[HEAD..], fs::read(&path).unwrap()[HEAD..]);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn any_changed_byte_is_noticed() {
        let path = temp("tamper");
        Vault::create(&path, "correct horse", &state()).unwrap();
        let good = fs::read(&path).unwrap();
        for i in [0, 7, 8, HEAD - 1, HEAD, HEAD + NONCE, good.len() - 1] {
            let mut bad = good.clone();
            bad[i] ^= 1;
            fs::write(&path, &bad).unwrap();
            assert!(matches!(Vault::open(&path, "correct horse"), Err(Error::Locked)), "byte {i}");
        }
        for len in [0, 10, HEAD, HEAD + NONCE, good.len() - 1] {
            fs::write(&path, &good[..len]).unwrap();
            assert!(matches!(Vault::open(&path, "correct horse"), Err(Error::Locked)), "length {len}");
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
}
