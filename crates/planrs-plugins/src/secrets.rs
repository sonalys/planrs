//! Secret settings (DR-0072, FR-PLUGIN-032, FR-PLUGIN-034): encrypted with
//! XChaCha20-Poly1305 under the server's 32-byte `PLANRS_SECRET_KEY`, with
//! the installation and the setting as associated data, so a ciphertext
//! moved to another installation or setting does not decrypt; and kept out
//! of every log line and failure.

use std::fmt;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use chacha20poly1305::aead::{Aead as _, AeadCore as _, KeyInit as _, OsRng, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

/// What replaces a secret's value in logs and failures.
pub const REDACTED: &str = "[secret]";
/// Shorter values are not replaced: they would hide ordinary words.
pub const MIN_REDACTED_CHARS: usize = 4;

/// The server's key for secret settings. Its `Debug` never shows it.
#[derive(Clone)]
pub struct SecretKey(XChaCha20Poly1305);

impl fmt::Debug for SecretKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("SecretKey(..)")
    }
}

/// A secret as stored: a random 24-byte nonce and the ciphertext with its
/// tag.
#[derive(Clone, PartialEq, Eq)]
pub struct Sealed {
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
}

impl fmt::Debug for Sealed {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Sealed")
            .field("nonce", &self.nonce.len())
            .field("ciphertext", &self.ciphertext.len())
            .finish()
    }
}

/// Why a secret could not be sealed or opened. Says nothing of the secret.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SecretError {
    #[error("The secret key is not the base64 of 32 bytes.")]
    Key,
    #[error("The secret cannot be encrypted.")]
    Encrypt,
    #[error("The secret cannot be decrypted with this key.")]
    Decrypt,
}

impl SecretKey {
    /// The key in `text`: the base64 of 32 bytes, surrounding whitespace
    /// ignored.
    pub fn from_base64(text: &str) -> Result<Self, SecretError> {
        let bytes = BASE64
            .decode(text.trim())
            .ok()
            .filter(|bytes| bytes.len() == 32)
            .ok_or(SecretError::Key)?;
        XChaCha20Poly1305::new_from_slice(&bytes)
            .map(Self)
            .map_err(|_| SecretError::Key)
    }

    /// The key in `PLANRS_SECRET_KEY`: 64 hexadecimal digits (what the
    /// installer writes) or the base64 of 32 bytes, surrounding whitespace
    /// ignored.
    pub fn parse(text: &str) -> Result<Self, SecretError> {
        let text = text.trim();
        if text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            let bytes = (0..32)
                .map(|index| u8::from_str_radix(&text[index * 2..index * 2 + 2], 16))
                .collect::<Result<Vec<u8>, _>>()
                .map_err(|_| SecretError::Key)?;
            return XChaCha20Poly1305::new_from_slice(&bytes)
                .map(Self)
                .map_err(|_| SecretError::Key);
        }
        Self::from_base64(text)
    }

    /// A new random key, as base64.
    pub fn generate_base64() -> String {
        BASE64.encode(XChaCha20Poly1305::generate_key(&mut OsRng))
    }

    /// Encrypts the value of the secret setting `key` of an installation.
    pub fn encrypt(
        &self,
        installation_id: &str,
        key: &str,
        plaintext: &str,
    ) -> Result<Sealed, SecretError> {
        let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
        let aad = associated_data(installation_id, key);
        let ciphertext = self
            .0
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| SecretError::Encrypt)?;
        Ok(Sealed {
            nonce: nonce.to_vec(),
            ciphertext,
        })
    }

    /// Decrypts the value of the secret setting `key` of an installation.
    /// Fails for another key, installation, or setting, and for anything
    /// changed.
    pub fn decrypt(
        &self,
        installation_id: &str,
        key: &str,
        sealed: &Sealed,
    ) -> Result<String, SecretError> {
        if sealed.nonce.len() != 24 {
            return Err(SecretError::Decrypt);
        }
        let nonce = XNonce::from_slice(&sealed.nonce);
        let aad = associated_data(installation_id, key);
        let plaintext = self
            .0
            .decrypt(
                nonce,
                Payload {
                    msg: &sealed.ciphertext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| SecretError::Decrypt)?;
        String::from_utf8(plaintext).map_err(|_| SecretError::Decrypt)
    }
}

fn associated_data(installation_id: &str, key: &str) -> String {
    format!("planrs-plugin-secret:{installation_id}:{key}")
}

/// `text` with each of `secrets` of at least [`MIN_REDACTED_CHARS`]
/// characters replaced with [`REDACTED`] (FR-PLUGIN-034). Longer secrets go
/// first, so one that contains another is replaced whole.
pub fn redact(text: &str, secrets: &[String]) -> String {
    let mut secrets = secrets
        .iter()
        .filter(|secret| secret.chars().count() >= MIN_REDACTED_CHARS)
        .collect::<Vec<_>>();
    secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
    let mut redacted = text.to_owned();
    for secret in secrets {
        if redacted.contains(secret.as_str()) {
            redacted = redacted.replace(secret.as_str(), REDACTED);
        }
    }
    redacted
}
