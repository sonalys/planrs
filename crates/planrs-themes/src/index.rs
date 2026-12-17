use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};
use rand::Rng as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::manifest::{ThemePreview, ThemePreviewSwatches, ThemeSchemes};
use crate::tokens::{validate_icon_data_uri, validate_token_value};
pub const INDEX_VERSION: u32 = 1;
pub const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeIndex {
    pub version: u32,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugins: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub themes: Vec<IndexTheme>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexTheme {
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
    pub public_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub schemes: ThemeSchemes,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<ThemePreview>,
    #[serde(default)]
    pub versions: Vec<IndexVersion>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexVersion {
    pub version: String,
    pub url: String,
    pub sha256: String,
    pub size: u64,
    pub schema: String,
    pub signature: String,
}
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IndexError {
    #[error("The public key is not the base64 of an ed25519 public key.")]
    PublicKey,
    #[error("The secret key is not the base64 of 32 bytes.")]
    SecretKey,
    #[error("The signature is not the base64 of 64 bytes.")]
    Signature,
    #[error("The signature does not verify with this developer's public key.")]
    NotVerified,
    #[error("The repository is larger than {MAX_INDEX_BYTES} bytes.")]
    TooLarge,
    #[error("The repository cannot be read: {0}")]
    Json(String),
    #[error("The repository is in format {0}; this server reads format {INDEX_VERSION}.")]
    Version(u32),
    #[error("The repository entry for `{0}` is not valid: {1}")]
    InvalidTheme(String, String),
    #[error("The URL `{0}` cannot be used: {1}")]
    Url(String, &'static str),
}

impl ThemeIndex {
    pub fn from_json(bytes: &[u8]) -> Result<Self, IndexError> {
        if bytes.len() > MAX_INDEX_BYTES {
            return Err(IndexError::TooLarge);
        }
        let index: Self =
            serde_json::from_slice(bytes).map_err(|error| IndexError::Json(error.to_string()))?;
        if index.version != INDEX_VERSION {
            return Err(IndexError::Version(index.version));
        }
        let mut seen_ids = std::collections::BTreeSet::new();
        for theme in &index.themes {
            if !crate::manifest::is_valid_theme_id(&theme.id) {
                return Err(IndexError::InvalidTheme(
                    theme.id.clone(),
                    "Theme ID is not valid.".to_owned(),
                ));
            }
            if !seen_ids.insert(theme.id.as_str()) {
                return Err(IndexError::InvalidTheme(
                    theme.id.clone(),
                    "Duplicate theme ID in repository.".to_owned(),
                ));
            }
            if !theme.homepage.trim().is_empty() {
                let ok_url = Url::parse(theme.homepage.trim())
                    .is_ok_and(|u| matches!(u.scheme(), "http" | "https"));
                if !ok_url {
                    return Err(IndexError::InvalidTheme(
                        theme.id.clone(),
                        "Theme homepage must be an http:// or https:// URL.".to_owned(),
                    ));
                }
            }
            if verifying_key(&theme.public_key).is_err() {
                return Err(IndexError::InvalidTheme(
                    theme.id.clone(),
                    IndexError::PublicKey.to_string(),
                ));
            }
            if let Some(icon) = theme.icon.as_deref()
                && let Err(why) = validate_icon_data_uri(icon)
            {
                return Err(IndexError::InvalidTheme(theme.id.clone(), why));
            }
            if let Some(preview) = &theme.preview {
                validate_preview_swatches(preview, &theme.id)?;
            }
            let mut seen_versions = std::collections::BTreeSet::new();
            for version in &theme.versions {
                if !seen_versions.insert(version.version.as_str()) {
                    return Err(IndexError::InvalidTheme(
                        theme.id.clone(),
                        format!("duplicate version {}", version.version),
                    ));
                }
                if decode_signature(&version.signature).is_err() {
                    return Err(IndexError::InvalidTheme(
                        theme.id.clone(),
                        format!("version {}: {}", version.version, IndexError::Signature),
                    ));
                }
            }
        }
        Ok(index)
    }
    #[must_use]
    pub fn to_json(&self) -> Vec<u8> {
        let mut bytes = serde_json::to_vec_pretty(self).unwrap_or_default();
        bytes.push(b'\n');
        bytes
    }
    #[must_use]
    pub fn version(&self, id: &str, version: &str) -> Option<(&IndexTheme, &IndexVersion)> {
        let theme = self.themes.iter().find(|entry| entry.id == id)?;
        let found = theme
            .versions
            .iter()
            .find(|entry| entry.version == version)?;
        Some((theme, found))
    }
}

fn validate_preview_swatches(preview: &ThemePreview, theme_id: &str) -> Result<(), IndexError> {
    let check_set = |swatches: &ThemePreviewSwatches| -> Result<(), IndexError> {
        let pairs = [
            ("--shell-bg", swatches.shell.as_str()),
            ("--sidebar", swatches.sidebar.as_str()),
            ("--page", swatches.page.as_str()),
            ("--text", swatches.text.as_str()),
            ("--accent", swatches.accent.as_str()),
            ("--border", swatches.border.as_str()),
        ];
        for (token, val) in pairs {
            if let Err(why) = validate_token_value(token, val) {
                return Err(IndexError::InvalidTheme(
                    theme_id.to_owned(),
                    format!("invalid preview swatch: {why}"),
                ));
            }
        }
        Ok(())
    };
    if let Some(light) = &preview.light {
        check_set(light)?;
    }
    if let Some(dark) = &preview.dark {
        check_set(dark)?;
    }
    Ok(())
}

fn decode_signature(signature_text: &str) -> Result<Signature, IndexError> {
    BASE64
        .decode(signature_text.trim())
        .ok()
        .and_then(|bytes| <[u8; 64]>::try_from(bytes).ok())
        .map(|bytes| Signature::from_bytes(&bytes))
        .ok_or(IndexError::Signature)
}
pub fn verify_artifact(
    artifact_bytes: &[u8],
    signature_text: &str,
    public_key: &str,
) -> Result<(), IndexError> {
    let key = verifying_key(public_key)?;
    let signature = decode_signature(signature_text)?;
    key.verify_strict(artifact_bytes, &signature)
        .map_err(|_| IndexError::NotVerified)
}
pub fn sign_artifact(artifact_bytes: &[u8], secret_key: &str) -> Result<String, IndexError> {
    let signature = signing_key(secret_key)?.sign(artifact_bytes);
    Ok(BASE64.encode(signature.to_bytes()))
}
pub fn verifying_key(text: &str) -> Result<VerifyingKey, IndexError> {
    BASE64
        .decode(text.trim())
        .ok()
        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
        .and_then(|bytes| VerifyingKey::from_bytes(&bytes).ok())
        .ok_or(IndexError::PublicKey)
}
pub fn key_fingerprint(public_key: &str) -> Result<String, IndexError> {
    let key = verifying_key(public_key)?;
    let digest = Sha256::digest(key.to_bytes());
    Ok(format!(
        "{:02x}{:02x}:{:02x}{:02x}:{:02x}{:02x}:{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7]
    ))
}

fn signing_key(secret_key: &str) -> Result<SigningKey, IndexError> {
    BASE64
        .decode(secret_key.trim())
        .ok()
        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
        .map(|bytes| SigningKey::from_bytes(&bytes))
        .ok_or(IndexError::SecretKey)
}
pub fn public_key_of(secret_key: &str) -> Result<String, IndexError> {
    Ok(BASE64.encode(signing_key(secret_key)?.verifying_key().to_bytes()))
}
#[must_use]
pub fn generate_keypair() -> (String, String) {
    let mut seed = [0_u8; 32];
    rand::rng().fill_bytes(&mut seed);
    let key = SigningKey::from_bytes(&seed);
    (
        BASE64.encode(key.to_bytes()),
        BASE64.encode(key.verifying_key().to_bytes()),
    )
}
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
            "only a repository read from a file may name a file.",
        )),
        _ => Err(IndexError::Url(
            version_url.to_owned(),
            "a theme file is downloaded over https.",
        )),
    }
}
