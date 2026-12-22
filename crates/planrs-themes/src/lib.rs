pub mod compat;
pub mod compiler;
pub mod contrast;
pub mod default_theme;
#[cfg(feature = "signing")]
pub mod index;
pub mod manifest;
pub mod tokens;
pub mod version;

use sha2::{Digest, Sha256};

pub use compat::{
    ChangeCategory, ChangeSeverity, ThemeCompatibilityChange, ThemeCompatibilityReport,
    diff_theme_installation,
};
pub use compiler::{
    CompiledTheme, DEFAULT_DARK_SHELL_THEME_COLOR, DEFAULT_DARK_THEME_COLOR,
    DEFAULT_LIGHT_SHELL_THEME_COLOR, DEFAULT_LIGHT_THEME_COLOR, ResolvedThemeTokens,
    WidgetThemeColors, accent_tokens_for_hue, compile_theme_css, create_starter_custom_theme,
    has_custom_default_options, resolve_default_preview, resolve_effective_scheme,
    resolve_theme_tokens, resolve_widget_theme_colors,
};
pub use contrast::{
    ContrastIssue, ContrastLevel, ContrastReport, Rgba, audit_theme_contrast, parse_rgba,
    pick_readable_foreground, resolve_color_token, resolve_opaque_theme_color_hex,
    resolve_static_color_mix_tokens,
};
pub use default_theme::{
    DEFAULT_THEME_ID, default_dark_tokens, default_light_tokens, default_theme_manifest,
};
#[cfg(feature = "signing")]
pub use index::{
    INDEX_VERSION, IndexError, IndexTheme, IndexVersion, MAX_INDEX_BYTES, ThemeIndex,
    generate_keypair, key_fingerprint, public_key_of, resolve_artifact_url, sign_artifact,
    verify_artifact, verifying_key,
};
pub use manifest::{
    MAX_THEME_BYTES, ParsedThemeManifest, SUPPORTED_SCHEMAS, THEME_SCHEMA, ThemeManifest,
    ThemeOption, ThemeOptionChoice, ThemeOptionKind, ThemePreview, ThemePreviewSwatches,
    ThemeProblem, ThemeScheme, ThemeSchemes, ThemeVariant, ThemeVariants, parse_and_validate_theme,
    parse_hue_option_value, parse_theme_manifest_json, validate_manifest, validate_manifest_value,
    validate_option_values,
};
pub use tokens::{
    MAX_ICON_BYTES, MAX_WALLPAPER_BYTES, TokenKind, TokenSpec, find_token_spec,
    validate_icon_data_uri, validate_token_value, validate_wallpaper_data_uri,
};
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
