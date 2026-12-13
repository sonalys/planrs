//! Declarative `planrs:theme@1` packages, strict CSS token/SVG validation,
//! WCAG 2.1 contrast auditing, format-v1 signed theme store indexes, and
//! upgrade compatibility diffing (DR-0105, `FR-THEME-003`, `FR-THEME-004`,
//! `FR-THEME-011`, `FR-THEME-013`, `FR-THEME-015`, `NFR-THEME-001`).

pub mod compat;
pub mod contrast;
pub mod default_theme;
pub mod index;
pub mod manifest;
pub mod tokens;
pub mod version;

use sha2::{Digest, Sha256};

pub use compat::{
    ChangeCategory, ChangeSeverity, ThemeCompatibilityChange, ThemeCompatibilityReport,
    diff_theme_installation,
};
pub use contrast::{
    ContrastIssue, ContrastLevel, ContrastReport, Rgba, audit_theme_contrast, resolve_color_token,
};
pub use default_theme::{DEFAULT_THEME_ID, default_theme_manifest};
pub use index::{
    INDEX_VERSION, IndexError, IndexTheme, IndexVersion, MAX_INDEX_BYTES, ThemeIndex,
    generate_keypair, key_fingerprint, public_key_of, resolve_artifact_url, sign_artifact,
    verify_artifact, verifying_key,
};
pub use manifest::{
    MAX_THEME_BYTES, SUPPORTED_SCHEMAS, THEME_SCHEMA, ThemeManifest, ThemeOption,
    ThemeOptionChoice, ThemeOptionKind, ThemePreview, ThemeProblem, ThemeScheme, ThemeSchemes,
    ThemeVariant, ThemeVariants, parse_and_validate_theme, parse_hue_option_value,
    validate_manifest, validate_option_values,
};
pub use tokens::{
    MAX_ICON_BYTES, MAX_WALLPAPER_BYTES, TokenKind, TokenSpec, find_token_spec,
    validate_icon_data_uri, validate_token_value, validate_wallpaper_data_uri,
};

/// Lower-case hex SHA-256 digest of `bytes`.
#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}
