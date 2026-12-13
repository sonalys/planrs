//! `planrs:theme@1` manifest data model, declarative options, preview swatch
//! extraction, and validation (DR-0105, `FR-THEME-003`, `FR-THEME-004`).

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::index::verifying_key;
use crate::tokens::{
    find_token_spec, validate_color, validate_icon_data_uri, validate_token_value,
};
use crate::version::SemVer;

/// Current theme package schema identifier.
pub const THEME_SCHEMA: &str = "planrs:theme@1";
/// Supported theme schemas.
pub const SUPPORTED_SCHEMAS: &[&str] = &[THEME_SCHEMA];
/// Largest accepted theme JSON artifact (512 KiB).
pub const MAX_THEME_BYTES: usize = 512 * 1024;

const MAX_OPTIONS: usize = 16;
const MAX_OPTION_CHOICES: usize = 16;
const MAX_TAGS: usize = 8;

/// Which color schemes a theme supports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeSchemes {
    Both,
    Light,
    Dark,
}

/// One concrete color scheme.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeScheme {
    Light,
    Dark,
}

/// Compact swatch palette rendered in Store and Gallery cards before
/// downloading the full artifact (`FR-THEME-012`, `FR-THEME-030`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemePreview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light: Option<ThemePreviewSwatches>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark: Option<ThemePreviewSwatches>,
}

/// Six representative swatch paints for one scheme preview card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemePreviewSwatches {
    pub shell: String,
    pub sidebar: String,
    pub page: String,
    pub text: String,
    pub accent: String,
    pub border: String,
}

/// Token map for one color-scheme variant.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeVariant {
    #[serde(default)]
    pub tokens: BTreeMap<String, String>,
}

/// Light and/or dark variant definitions inside a theme manifest.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeVariants {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light: Option<ThemeVariant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark: Option<ThemeVariant>,
}

/// Control kind for a declarative theme option (`FR-THEME-031`, `FR-THEME-035`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeOptionKind {
    Choice,
    Color,
    Boolean,
    Hue,
}

/// Parses a continuous hue option value (`"hue:<0..=360>"`, `FR-THEME-035`).
#[must_use]
pub fn parse_hue_option_value(raw: &str) -> Option<u16> {
    let rest = raw.strip_prefix("hue:")?;
    if rest.is_empty() || rest.len() > 3 || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if rest.len() > 1 && rest.starts_with('0') {
        return None;
    }
    let deg: u16 = rest.parse().ok()?;
    (deg <= 360).then_some(deg)
}

/// One choice of a `choice` theme option with per-scheme token overrides.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeOptionChoice {
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swatch: Option<String>,
    /// Token overrides applied regardless of scheme.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tokens: BTreeMap<String, String>,
    /// Token overrides applied only in Light mode.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub light_tokens: BTreeMap<String, String>,
    /// Token overrides applied only in Dark mode.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dark_tokens: BTreeMap<String, String>,
}

/// One declarative customization control offered by a theme (e.g. wallpaper
/// preset, accent tint, frost level, or floating vs docked layout).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeOption {
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub help: String,
    pub kind: ThemeOptionKind,
    pub default: Value,
    /// Choices for `choice` options.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub choices: Vec<ThemeOptionChoice>,
    /// Target color token(s) set by a `color` option (defaults to `["--accent"]`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub target_tokens: Vec<String>,
    /// Token overrides applied when a `boolean` option is `true`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub true_tokens: BTreeMap<String, String>,
    /// Token overrides applied when a `boolean` option is `false`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub false_tokens: BTreeMap<String, String>,
}

/// Complete `planrs:theme@1` package manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeManifest {
    pub schema: String,
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub publisher: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub homepage: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub license: String,
    /// Base64 ed25519 developer public key (required for signed store themes,
    /// optional for personal/admin-imported local themes).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub public_key: String,
    /// Optional bundled base64 data-URI icon (`<= 32 KiB`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    pub schemes: ThemeSchemes,
    pub variants: ThemeVariants,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ThemeOption>,
}

/// One validation error addressed by JSON field path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeProblem {
    pub field: String,
    pub message: String,
}

impl ThemeManifest {
    /// Schemes this theme supports, in canonical `[Light, Dark]` order.
    #[must_use]
    pub fn supported_schemes(&self) -> Vec<ThemeScheme> {
        match self.schemes {
            ThemeSchemes::Both => vec![ThemeScheme::Light, ThemeScheme::Dark],
            ThemeSchemes::Light => vec![ThemeScheme::Light],
            ThemeSchemes::Dark => vec![ThemeScheme::Dark],
        }
    }

    /// Returns the declared token variant for `scheme`, if present.
    #[must_use]
    pub const fn variant(&self, scheme: ThemeScheme) -> Option<&ThemeVariant> {
        match scheme {
            ThemeScheme::Light => self.variants.light.as_ref(),
            ThemeScheme::Dark => self.variants.dark.as_ref(),
        }
    }

    /// Extracts compact preview swatches for each supported variant so Store
    /// and Gallery cards render an accurate miniature preview without needing
    /// screenshots.
    #[must_use]
    pub fn preview(&self) -> ThemePreview {
        let extract = |scheme: ThemeScheme| -> Option<ThemePreviewSwatches> {
            if !self.supported_schemes().contains(&scheme) {
                return None;
            }
            let tokens = self.variant(scheme).map(|v| &v.tokens);
            let get = |key: &str, fallback_light: &str, fallback_dark: &str| -> String {
                tokens
                    .and_then(|map| map.get(key))
                    .cloned()
                    .unwrap_or_else(|| match scheme {
                        ThemeScheme::Light => fallback_light.to_owned(),
                        ThemeScheme::Dark => fallback_dark.to_owned(),
                    })
            };
            Some(ThemePreviewSwatches {
                shell: get("--shell-bg", "#f5f5f2", "#171717"),
                sidebar: get("--sidebar-bg-opaque", "#f7f7f5", "#1d1d1d"),
                page: get("--main-bg-opaque", "#ffffff", "#252525"),
                text: get("--text", "#37352f", "#e9e9e7"),
                accent: get("--accent", "#1a6fc7", "#6ea8ff"),
                border: get("--border", "#e5e5e1", "#363633"),
            })
        };
        ThemePreview {
            light: extract(ThemeScheme::Light),
            dark: extract(ThemeScheme::Dark),
        }
    }
}

/// Parses raw JSON bytes (`<= MAX_THEME_BYTES`) and runs full `planrs:theme@1`
/// validation (`FR-THEME-003`).
pub fn parse_and_validate_theme(
    bytes: &[u8],
    require_public_key: bool,
) -> Result<ThemeManifest, Vec<ThemeProblem>> {
    if bytes.len() > MAX_THEME_BYTES {
        return Err(vec![ThemeProblem {
            field: "theme".to_owned(),
            message: format!(
                "Theme file exceeds the {} KiB limit.",
                MAX_THEME_BYTES / 1024
            ),
        }]);
    }
    let manifest: ThemeManifest = serde_json::from_slice(bytes).map_err(|error| {
        vec![ThemeProblem {
            field: "theme".to_owned(),
            message: format!("Invalid theme JSON: {error}"),
        }]
    })?;
    let problems = validate_manifest(&manifest, require_public_key);
    if problems.is_empty() {
        Ok(manifest)
    } else {
        Err(problems)
    }
}

/// Validates a parsed [`ThemeManifest`] and returns every problem by field
/// (`FR-THEME-003`, `NFR-THEME-001`).
#[must_use]
pub fn validate_manifest(manifest: &ThemeManifest, require_public_key: bool) -> Vec<ThemeProblem> {
    let mut problems = Vec::new();
    let push = |list: &mut Vec<ThemeProblem>, field: &str, message: String| {
        list.push(ThemeProblem {
            field: field.to_owned(),
            message,
        });
    };

    if !SUPPORTED_SCHEMAS.contains(&manifest.schema.as_str()) {
        push(
            &mut problems,
            "schema",
            format!(
                "Unsupported schema `{}`; expected `{THEME_SCHEMA}`.",
                manifest.schema
            ),
        );
    }

    if !is_valid_theme_id(&manifest.id) {
        push(
            &mut problems,
            "id",
            "Theme id must be 3..=96 lowercase ASCII characters using letters, digits, `.`, `-`, or `_`."
                .to_owned(),
        );
    }

    let name = manifest.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        push(
            &mut problems,
            "name",
            "Theme name must be 1..=80 characters with no control characters.".to_owned(),
        );
    }

    if SemVer::parse(&manifest.version).is_none() {
        push(
            &mut problems,
            "version",
            "Theme version must be a valid SemVer 2.0.0 string (e.g. `1.0.0`).".to_owned(),
        );
    }

    if manifest.summary.chars().count() > 280 || manifest.summary.chars().any(char::is_control) {
        push(
            &mut problems,
            "summary",
            "Theme summary must be at most 280 characters with no control characters.".to_owned(),
        );
    }

    if manifest.publisher.chars().count() > 100 || manifest.publisher.chars().any(char::is_control)
    {
        push(
            &mut problems,
            "publisher",
            "Theme publisher must be at most 100 characters with no control characters.".to_owned(),
        );
    }

    if manifest.license.chars().count() > 80 || manifest.license.chars().any(char::is_control) {
        push(
            &mut problems,
            "license",
            "Theme license must be at most 80 characters with no control characters.".to_owned(),
        );
    }

    if !manifest.homepage.is_empty() {
        let valid_url = Url::parse(&manifest.homepage)
            .is_ok_and(|url| matches!(url.scheme(), "https" | "http"));
        if !valid_url {
            push(
                &mut problems,
                "homepage",
                "Homepage must be an `https://` or `http://` URL.".to_owned(),
            );
        }
    }

    if (require_public_key || !manifest.public_key.is_empty())
        && verifying_key(&manifest.public_key).is_err()
    {
        push(
            &mut problems,
            "public_key",
            "Developer public key must be the base64 of a 32-byte ed25519 verifying key."
                .to_owned(),
        );
    }

    if let Some(icon) = manifest.icon.as_deref()
        && let Err(why) = validate_icon_data_uri(icon)
    {
        push(&mut problems, "icon", why);
    }

    if manifest.tags.len() > MAX_TAGS {
        push(
            &mut problems,
            "tags",
            format!("A theme may declare at most {MAX_TAGS} tags."),
        );
    }
    for (idx, tag) in manifest.tags.iter().enumerate() {
        if !is_valid_tag(tag) {
            push(
                &mut problems,
                &format!("tags[{idx}]"),
                "Tags must be 1..=32 lowercase kebab-case ASCII characters.".to_owned(),
            );
        }
    }

    // Check variants match declared schemes.
    let needs_light = matches!(manifest.schemes, ThemeSchemes::Both | ThemeSchemes::Light);
    let needs_dark = matches!(manifest.schemes, ThemeSchemes::Both | ThemeSchemes::Dark);
    if needs_light && manifest.variants.light.is_none() {
        push(
            &mut problems,
            "variants.light",
            "A theme supporting light mode must define `variants.light`.".to_owned(),
        );
    }
    if needs_dark && manifest.variants.dark.is_none() {
        push(
            &mut problems,
            "variants.dark",
            "A theme supporting dark mode must define `variants.dark`.".to_owned(),
        );
    }
    if !needs_light && manifest.variants.light.is_some() {
        push(
            &mut problems,
            "variants.light",
            "Dark-only themes must not define `variants.light`.".to_owned(),
        );
    }
    if !needs_dark && manifest.variants.dark.is_some() {
        push(
            &mut problems,
            "variants.dark",
            "Light-only themes must not define `variants.dark`.".to_owned(),
        );
    }

    if let Some(light) = &manifest.variants.light {
        validate_token_map(&light.tokens, "variants.light.tokens", &mut problems);
    }
    if let Some(dark) = &manifest.variants.dark {
        validate_token_map(&dark.tokens, "variants.dark.tokens", &mut problems);
    }

    // Validate declarative customization options.
    if manifest.options.len() > MAX_OPTIONS {
        push(
            &mut problems,
            "options",
            format!("A theme may declare at most {MAX_OPTIONS} customization options."),
        );
    }
    let mut seen_keys = BTreeSet::new();
    for (idx, option) in manifest.options.iter().enumerate() {
        let prefix = format!("options[{idx}]");
        if !is_valid_option_key(&option.key) {
            push(
                &mut problems,
                &format!("{prefix}.key"),
                "Option key must be 1..=48 lowercase ASCII snake_case characters.".to_owned(),
            );
        } else if !seen_keys.insert(option.key.as_str()) {
            push(
                &mut problems,
                &format!("{prefix}.key"),
                format!("Duplicate option key `{}`.", option.key),
            );
        }
        if option.label.trim().is_empty()
            || option.label.chars().count() > 64
            || option.label.chars().any(char::is_control)
        {
            push(
                &mut problems,
                &format!("{prefix}.label"),
                "Option label must be 1..=64 printable characters.".to_owned(),
            );
        }
        if option.help.chars().count() > 240 || option.help.chars().any(char::is_control) {
            push(
                &mut problems,
                &format!("{prefix}.help"),
                "Option help text must be at most 240 printable characters.".to_owned(),
            );
        }
        match option.kind {
            ThemeOptionKind::Choice => {
                if option.choices.is_empty() || option.choices.len() > MAX_OPTION_CHOICES {
                    push(
                        &mut problems,
                        &format!("{prefix}.choices"),
                        format!("Choice option must list 1..={MAX_OPTION_CHOICES} choices."),
                    );
                }
                let mut choice_values = BTreeSet::new();
                for (c_idx, choice) in option.choices.iter().enumerate() {
                    let c_prefix = format!("{prefix}.choices[{c_idx}]");
                    if choice.value.trim().is_empty()
                        || choice.value.len() > 48
                        || choice.value.chars().any(char::is_control)
                    {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.value"),
                            "Choice value must be 1..=48 printable characters.".to_owned(),
                        );
                    } else if !choice_values.insert(choice.value.as_str()) {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.value"),
                            format!("Duplicate choice value `{}`.", choice.value),
                        );
                    }
                    if choice.label.trim().is_empty()
                        || choice.label.chars().count() > 80
                        || choice.label.chars().any(char::is_control)
                    {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.label"),
                            "Choice label must be 1..=80 printable characters.".to_owned(),
                        );
                    }
                    if let Some(swatch) = choice.swatch.as_deref()
                        && let Err(why) = validate_color(swatch)
                    {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.swatch"),
                            format!("Invalid swatch color: {why}"),
                        );
                    }
                    validate_token_map(
                        &choice.tokens,
                        &format!("{c_prefix}.tokens"),
                        &mut problems,
                    );
                    validate_token_map(
                        &choice.light_tokens,
                        &format!("{c_prefix}.light_tokens"),
                        &mut problems,
                    );
                    validate_token_map(
                        &choice.dark_tokens,
                        &format!("{c_prefix}.dark_tokens"),
                        &mut problems,
                    );
                }
                let valid_default = option
                    .default
                    .as_str()
                    .is_some_and(|val| choice_values.contains(val));
                if !valid_default {
                    push(
                        &mut problems,
                        &format!("{prefix}.default"),
                        "Choice option default must match one of its choices.".to_owned(),
                    );
                }
            }
            ThemeOptionKind::Color => {
                if let Some(color) = option.default.as_str() {
                    if let Err(why) = validate_color(color) {
                        push(
                            &mut problems,
                            &format!("{prefix}.default"),
                            format!("Color option default must be a valid color: {why}"),
                        );
                    }
                } else {
                    push(
                        &mut problems,
                        &format!("{prefix}.default"),
                        "Color option default must be a CSS color string.".to_owned(),
                    );
                }
                for (t_idx, token_name) in option.target_tokens.iter().enumerate() {
                    let ok = find_token_spec(token_name).is_some_and(|spec| {
                        matches!(
                            spec.kind,
                            crate::tokens::TokenKind::Color | crate::tokens::TokenKind::Paint
                        )
                    });
                    if !ok {
                        push(
                            &mut problems,
                            &format!("{prefix}.target_tokens[{t_idx}]"),
                            format!("`{token_name}` is not an allowlisted color or paint token."),
                        );
                    }
                }
            }
            ThemeOptionKind::Boolean => {
                if !option.default.is_boolean() {
                    push(
                        &mut problems,
                        &format!("{prefix}.default"),
                        "Boolean option default must be `true` or `false`.".to_owned(),
                    );
                }
                validate_token_map(
                    &option.true_tokens,
                    &format!("{prefix}.true_tokens"),
                    &mut problems,
                );
                validate_token_map(
                    &option.false_tokens,
                    &format!("{prefix}.false_tokens"),
                    &mut problems,
                );
            }
            ThemeOptionKind::Hue => {
                if option.choices.len() > MAX_OPTION_CHOICES {
                    push(
                        &mut problems,
                        &format!("{prefix}.choices"),
                        format!("Hue option may list at most {MAX_OPTION_CHOICES} preset choices."),
                    );
                }
                let mut choice_values = BTreeSet::new();
                for (c_idx, choice) in option.choices.iter().enumerate() {
                    let c_prefix = format!("{prefix}.choices[{c_idx}]");
                    if choice.value.trim().is_empty()
                        || choice.value.len() > 48
                        || choice.value.chars().any(char::is_control)
                    {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.value"),
                            "Choice value must be 1..=48 printable characters.".to_owned(),
                        );
                    } else if !choice_values.insert(choice.value.as_str()) {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.value"),
                            format!("Duplicate choice value `{}`.", choice.value),
                        );
                    }
                    if choice.label.trim().is_empty()
                        || choice.label.chars().count() > 80
                        || choice.label.chars().any(char::is_control)
                    {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.label"),
                            "Choice label must be 1..=80 printable characters.".to_owned(),
                        );
                    }
                    if let Some(swatch) = choice.swatch.as_deref()
                        && let Err(why) = validate_color(swatch)
                    {
                        push(
                            &mut problems,
                            &format!("{c_prefix}.swatch"),
                            format!("Invalid swatch color: {why}"),
                        );
                    }
                    validate_token_map(
                        &choice.tokens,
                        &format!("{c_prefix}.tokens"),
                        &mut problems,
                    );
                    validate_token_map(
                        &choice.light_tokens,
                        &format!("{c_prefix}.light_tokens"),
                        &mut problems,
                    );
                    validate_token_map(
                        &choice.dark_tokens,
                        &format!("{c_prefix}.dark_tokens"),
                        &mut problems,
                    );
                }
                for (t_idx, token_name) in option.target_tokens.iter().enumerate() {
                    let ok = find_token_spec(token_name).is_some_and(|spec| {
                        matches!(
                            spec.kind,
                            crate::tokens::TokenKind::Color | crate::tokens::TokenKind::Paint
                        )
                    });
                    if !ok {
                        push(
                            &mut problems,
                            &format!("{prefix}.target_tokens[{t_idx}]"),
                            format!("`{token_name}` is not an allowlisted color or paint token."),
                        );
                    }
                }
                let valid_default = option.default.as_str().is_some_and(|val| {
                    choice_values.contains(val) || parse_hue_option_value(val).is_some()
                });
                if !valid_default {
                    push(
                        &mut problems,
                        &format!("{prefix}.default"),
                        "Hue option default must match a preset choice or `hue:<0..360>`."
                            .to_owned(),
                    );
                }
            }
        }
    }

    problems
}

/// Validates user-supplied option overrides against a theme's declared options
/// (`FR-THEME-021`).
#[must_use]
pub fn validate_option_values(
    manifest: &ThemeManifest,
    values: &BTreeMap<String, Value>,
) -> Vec<ThemeProblem> {
    let mut problems = Vec::new();
    let by_key: BTreeMap<&str, &ThemeOption> = manifest
        .options
        .iter()
        .map(|opt| (opt.key.as_str(), opt))
        .collect();
    for (key, value) in values {
        let Some(option) = by_key.get(key.as_str()) else {
            problems.push(ThemeProblem {
                field: format!("theme_options.{key}"),
                message: format!("Unknown theme option `{key}`."),
            });
            continue;
        };
        match option.kind {
            ThemeOptionKind::Choice => {
                let valid = value.as_str().is_some_and(|selected| {
                    option.choices.iter().any(|choice| choice.value == selected)
                });
                if !valid {
                    problems.push(ThemeProblem {
                        field: format!("theme_options.{key}"),
                        message: format!("Value for `{key}` is not one of the allowed choices."),
                    });
                }
            }
            ThemeOptionKind::Color => {
                let valid = value
                    .as_str()
                    .is_some_and(|raw| validate_color(raw).is_ok());
                if !valid {
                    problems.push(ThemeProblem {
                        field: format!("theme_options.{key}"),
                        message: format!("Value for `{key}` must be a valid CSS color."),
                    });
                }
            }
            ThemeOptionKind::Boolean => {
                if !value.is_boolean() {
                    problems.push(ThemeProblem {
                        field: format!("theme_options.{key}"),
                        message: format!("Value for `{key}` must be a boolean."),
                    });
                }
            }
            ThemeOptionKind::Hue => {
                let valid = value.as_str().is_some_and(|selected| {
                    option.choices.iter().any(|choice| choice.value == selected)
                        || parse_hue_option_value(selected).is_some()
                });
                if !valid {
                    problems.push(ThemeProblem {
                        field: format!("theme_options.{key}"),
                        message: format!(
                            "Value for `{key}` must be an allowed preset or `hue:<0..360>`."
                        ),
                    });
                }
            }
        }
    }
    problems
}

fn validate_token_map(
    map: &BTreeMap<String, String>,
    prefix: &str,
    problems: &mut Vec<ThemeProblem>,
) {
    for (name, value) in map {
        if let Err(message) = validate_token_value(name, value) {
            problems.push(ThemeProblem {
                field: format!("{prefix}.{name}"),
                message,
            });
        }
    }
}

pub(crate) fn is_valid_theme_id(id: &str) -> bool {
    let len = id.len();
    if !(3..=96).contains(&len) {
        return false;
    }
    let bytes = id.as_bytes();
    if !bytes[0].is_ascii_lowercase() || !bytes[len - 1].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
}

fn is_valid_tag(tag: &str) -> bool {
    let len = tag.len();
    if !(1..=32).contains(&len) {
        return false;
    }
    let bytes = tag.as_bytes();
    bytes[0].is_ascii_lowercase()
        && bytes[len - 1] != b'-'
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn is_valid_option_key(key: &str) -> bool {
    let len = key.len();
    if !(1..=48).contains(&len) {
        return false;
    }
    let bytes = key.as_bytes();
    bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}
