//! Signed indexes of plugins (DR-0072, FR-PLUGIN-002, FR-PLUGIN-011).
//!
//! An index is a JSON file:
//!
//! ```json
//! { "version": 1, "name": "planrs examples", "plugins": [
//!   { "id": "planrs-examples.weather", "name": "Weather", "summary": "…",
//!     "publisher": "…", "homepage": "…", "license": "MIT",
//!     "versions": [{ "version": "0.1.0", "url": "weather-0.1.0.wasm",
//!                    "sha256": "…", "size": 123456,
//!                    "host": "planrs:plugin@0.1.0" }] } ] }
//! ```
//!
//! Its signature, at `<url>.sig`, is the base64 of the 64-byte ed25519
//! signature of the index's exact bytes. An administrator pins the base64 of
//! the 32-byte public key. A version's `url` is absolute or relative to the
//! index.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use chacha20poly1305::aead::OsRng;
use chacha20poly1305::aead::rand_core::RngCore as _;
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};
use planrs_link_preview::Url;
use serde::{Deserialize, Serialize};

/// The only index format this server reads.
pub const INDEX_VERSION: u32 = 1;
/// The largest index read.
pub const MAX_INDEX_BYTES: usize = 1024 * 1024;

/// A list of plugins and their versions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Index {
    pub version: u32,
    pub name: String,
    #[serde(default)]
    pub plugins: Vec<IndexPlugin>,
}

/// One plugin of an index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexPlugin {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub publisher: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub versions: Vec<IndexVersion>,
}

/// One version of a plugin: where its file is and what it must be.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexVersion {
    pub version: String,
    /// Absolute, or relative to the index.
    pub url: String,
    /// The file's SHA-256, lower-case hex (FR-PLUGIN-011).
    pub sha256: String,
    /// The file's size in bytes.
    pub size: u64,
    /// The host interface it needs.
    pub host: String,
}

/// Why an index cannot be trusted or read.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IndexError {
    #[error("The public key is not the base64 of an ed25519 public key.")]
    PublicKey,
    #[error("The secret key is not the base64 of 32 bytes.")]
    SecretKey,
    #[error("The signature is not the base64 of 64 bytes.")]
    Signature,
    #[error("The signature does not verify with this public key.")]
    NotVerified,
    #[error("The index is larger than {MAX_INDEX_BYTES} bytes.")]
    TooLarge,
    #[error("The index cannot be read: {0}")]
    Json(String),
    #[error("The index is in format {0}; this server reads format {INDEX_VERSION}.")]
    Version(u32),
    #[error("The URL `{0}` cannot be used: {1}")]
    Url(String, &'static str),
}

impl Index {
    /// Reads an index's JSON, without checking its signature.
    pub fn from_json(bytes: &[u8]) -> Result<Self, IndexError> {
        if bytes.len() > MAX_INDEX_BYTES {
            return Err(IndexError::TooLarge);
        }
        let index: Self =
            serde_json::from_slice(bytes).map_err(|error| IndexError::Json(error.to_string()))?;
        if index.version != INDEX_VERSION {
            return Err(IndexError::Version(index.version));
        }
        Ok(index)
    }

    /// The index as written to a file: indented JSON and a newline.
    pub fn to_json(&self) -> Vec<u8> {
        // An index holds only strings, numbers, and lists.
        let mut bytes = serde_json::to_vec_pretty(self).unwrap_or_default();
        bytes.push(b'\n');
        bytes
    }

    /// The version `version` of the plugin `id`.
    pub fn version(&self, id: &str, version: &str) -> Option<(&IndexPlugin, &IndexVersion)> {
        let plugin = self.plugins.iter().find(|plugin| plugin.id == id)?;
        let found = plugin
            .versions
            .iter()
            .find(|entry| entry.version == version)?;
        Some((plugin, found))
    }
}

/// The index in `index_bytes`, when `signature_text` (the base64 of its
/// signature, surrounding whitespace ignored) verifies with the base64
/// ed25519 `public_key` (FR-PLUGIN-002).
pub fn verify_index(
    index_bytes: &[u8],
    signature_text: &str,
    public_key: &str,
) -> Result<Index, IndexError> {
    let key = verifying_key(public_key)?;
    let signature = BASE64
        .decode(signature_text.trim())
        .ok()
        .and_then(|bytes| <[u8; 64]>::try_from(bytes).ok())
        .map(|bytes| Signature::from_bytes(&bytes))
        .ok_or(IndexError::Signature)?;
    key.verify_strict(index_bytes, &signature)
        .map_err(|_| IndexError::NotVerified)?;
    Index::from_json(index_bytes)
}

/// The base64 ed25519 public key in `text`.
pub fn verifying_key(text: &str) -> Result<VerifyingKey, IndexError> {
    BASE64
        .decode(text.trim())
        .ok()
        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
        .and_then(|bytes| VerifyingKey::from_bytes(&bytes).ok())
        .ok_or(IndexError::PublicKey)
}

fn signing_key(secret_key: &str) -> Result<SigningKey, IndexError> {
    BASE64
        .decode(secret_key.trim())
        .ok()
        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
        .map(|bytes| SigningKey::from_bytes(&bytes))
        .ok_or(IndexError::SecretKey)
}

/// The base64 signature of `index_bytes` with the base64 secret key.
pub fn sign_index(index_bytes: &[u8], secret_key: &str) -> Result<String, IndexError> {
    let signature = signing_key(secret_key)?.sign(index_bytes);
    Ok(BASE64.encode(signature.to_bytes()))
}

/// The base64 public key of a base64 secret key.
pub fn public_key_of(secret_key: &str) -> Result<String, IndexError> {
    Ok(BASE64.encode(signing_key(secret_key)?.verifying_key().to_bytes()))
}

/// A new key pair: the base64 secret key and the base64 public key.
pub fn generate_keypair() -> (String, String) {
    let mut seed = [0_u8; 32];
    OsRng.fill_bytes(&mut seed);
    let key = SigningKey::from_bytes(&seed);
    (
        BASE64.encode(key.to_bytes()),
        BASE64.encode(key.verifying_key().to_bytes()),
    )
}

/// Where a version's file is: its `url` read relative to the index's. A
/// file is fetched over `https`, or read from disk only when the index
/// itself was (`file:`).
pub fn resolve_artifact_url(index_url: &str, version_url: &str) -> Result<Url, IndexError> {
    let index = Url::parse(index_url)
        .map_err(|_| IndexError::Url(index_url.to_owned(), "it is not a URL."))?;
    let artifact = index
        .join(version_url)
        .map_err(|_| IndexError::Url(version_url.to_owned(), "it is not a URL."))?;
    match (index.scheme(), artifact.scheme()) {
        (_, "https") | ("file", "file") => Ok(artifact),
        (_, "file") => Err(IndexError::Url(
            version_url.to_owned(),
            "only an index read from a file may name a file.",
        )),
        _ => Err(IndexError::Url(
            version_url.to_owned(),
            "a plugin file is downloaded over https.",
        )),
    }
}
