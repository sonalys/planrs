use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::contrast::{
    Rgba, parse_rgba, pick_readable_foreground, resolve_opaque_theme_color_hex,
    resolve_static_color_mix_tokens,
};
use crate::default_theme::{
    DEFAULT_THEME_ID, default_dark_tokens, default_light_tokens, default_theme_manifest,
};
use crate::manifest::{
    THEME_SCHEMA, ThemeManifest, ThemeOptionKind, ThemePreview, ThemePreviewSwatches, ThemeScheme,
    ThemeSchemes, ThemeVariant, ThemeVariants, parse_hue_option_value,
};
use crate::tokens::{TokenKind, find_token_spec, is_unitless_zero, validate_token_value};

pub const DEFAULT_LIGHT_THEME_COLOR: &str = "#ffffff";
pub const DEFAULT_DARK_THEME_COLOR: &str = "#252525";
pub const DEFAULT_LIGHT_SHELL_THEME_COLOR: &str = "#f5f5f2";
pub const DEFAULT_DARK_SHELL_THEME_COLOR: &str = "#171717";

const LIGHT_CONSTRAINING_BG: Rgba = Rgba {
    r: 245.0 / 255.0,
    g: 245.0 / 255.0,
    b: 242.0 / 255.0,
    a: 1.0,
};
const DARK_CONSTRAINING_BG: Rgba = Rgba {
    r: 43.0 / 255.0,
    g: 43.0 / 255.0,
    b: 41.0 / 255.0,
    a: 1.0,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedThemeTokens {
    pub root_tokens: BTreeMap<String, String>,
    pub canvas_tokens: BTreeMap<String, String>,
    pub theme_color: String,
    pub shell_theme_color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledTheme {
    pub css: String,
    pub theme_color: String,
    pub shell_theme_color: String,
    pub effective_scheme: ThemeScheme,
    pub root_tokens: BTreeMap<String, String>,
    pub canvas_tokens: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetThemeColors {
    pub surface: String,
    pub row_surface: String,
    pub text: String,
    pub muted: String,
    pub border: String,
    pub accent: String,
    pub accent_bg: String,
    pub good: String,
    pub good_bg: String,
    pub warn: String,
    pub warn_bg: String,
    pub bad: String,
    pub bad_bg: String,
}

fn default_widget_light() -> WidgetThemeColors {
    WidgetThemeColors {
        surface: "#ffffff".to_owned(),
        row_surface: "#f6f6f3".to_owned(),
        text: "#37352f".to_owned(),
        muted: "#676662".to_owned(),
        border: "#e5e5e1".to_owned(),
        accent: "#1a6fc7".to_owned(),
        accent_bg: "#e7f0fb".to_owned(),
        good: "#0f7b4f".to_owned(),
        good_bg: "#e5f5ec".to_owned(),
        warn: "#8c580a".to_owned(),
        warn_bg: "#fdf1d8".to_owned(),
        bad: "#b42318".to_owned(),
        bad_bg: "#fde8e7".to_owned(),
    }
}

fn default_widget_dark() -> WidgetThemeColors {
    WidgetThemeColors {
        surface: "#252525".to_owned(),
        row_surface: "#2b2b29".to_owned(),
        text: "#e9e9e7".to_owned(),
        muted: "#a1a19e".to_owned(),
        border: "#363633".to_owned(),
        accent: "#6ea8ff".to_owned(),
        accent_bg: "#1f2d40".to_owned(),
        good: "#7cd8a7".to_owned(),
        good_bg: "#123226".to_owned(),
        warn: "#f0c374".to_owned(),
        warn_bg: "#35290f".to_owned(),
        bad: "#ff9b91".to_owned(),
        bad_bg: "#3a1511".to_owned(),
    }
}

fn hsl_to_rgb(hue_deg: f64, saturation: f64, lightness: f64) -> (u8, u8, u8) {
    let hue = hue_deg.rem_euclid(360.0);
    let chroma = (1.0 - (2.0 * lightness - 1.0).abs()) * saturation;
    let second = chroma * (1.0 - ((hue / 60.0) % 2.0 - 1.0).abs());
    let offset = lightness - chroma / 2.0;
    let (red, green, blue) = if hue < 60.0 {
        (chroma, second, 0.0)
    } else if hue < 120.0 {
        (second, chroma, 0.0)
    } else if hue < 180.0 {
        (0.0, chroma, second)
    } else if hue < 240.0 {
        (0.0, second, chroma)
    } else if hue < 300.0 {
        (second, 0.0, chroma)
    } else {
        (chroma, 0.0, second)
    };
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "clamped channel in 0..=255 fits in u8"
    )]
    let byte = |val: f64| ((val + offset) * 255.0).round().clamp(0.0, 255.0) as u8;
    (byte(red), byte(green), byte(blue))
}

#[must_use]
pub fn accent_tokens_for_hue(hue_deg: f64, scheme: ThemeScheme) -> BTreeMap<String, String> {
    let hue = hue_deg.round().rem_euclid(360.0);
    let surface_bg = match scheme {
        ThemeScheme::Dark => DARK_CONSTRAINING_BG,
        ThemeScheme::Light => LIGHT_CONSTRAINING_BG,
    };
    let sat = match scheme {
        ThemeScheme::Dark => 0.84,
        ThemeScheme::Light => 0.78,
    };
    let mut l = match scheme {
        ThemeScheme::Dark => 0.68,
        ThemeScheme::Light => 0.44,
    };
    let mut rgb = hsl_to_rgb(hue, sat, l);
    let mut hex = format!("#{:02x}{:02x}{:02x}", rgb.0, rgb.1, rgb.2);
    let mut fg = pick_readable_foreground(&hex);

    let meets_contrast = |candidate_hex: &str, candidate_fg: &str| -> bool {
        let (Some(accent_rgba), Some(fg_rgba)) =
            (parse_rgba(candidate_hex), parse_rgba(candidate_fg))
        else {
            return false;
        };
        accent_rgba.contrast_ratio(surface_bg) >= 4.9 && accent_rgba.contrast_ratio(fg_rgba) >= 4.7
    };

    for _ in 0..36 {
        if meets_contrast(&hex, &fg) {
            break;
        }
        l = match scheme {
            ThemeScheme::Dark => (l + 0.015).min(0.9),
            ThemeScheme::Light => (l - 0.015).max(0.16),
        };
        rgb = hsl_to_rgb(hue, sat, l);
        hex = format!("#{:02x}{:02x}{:02x}", rgb.0, rgb.1, rgb.2);
        fg = pick_readable_foreground(&hex);
    }

    let (r, g, b) = rgb;
    let soft_alpha = match scheme {
        ThemeScheme::Dark => "0.18",
        ThemeScheme::Light => "0.11",
    };
    BTreeMap::from([
        ("--accent".to_owned(), hex.clone()),
        ("--on-accent".to_owned(), fg),
        (
            "--accent-soft".to_owned(),
            format!("rgba({r}, {g}, {b}, {soft_alpha})"),
        ),
        ("--btn-primary-bg".to_owned(), hex.clone()),
        ("--btn-primary-border".to_owned(), hex.clone()),
        ("--focus-ring-color".to_owned(), hex),
    ])
}

#[must_use]
pub const fn resolve_effective_scheme(
    manifest: Option<&ThemeManifest>,
    user_resolved_scheme: ThemeScheme,
) -> ThemeScheme {
    let Some(manifest) = manifest else {
        return user_resolved_scheme;
    };
    match manifest.schemes {
        ThemeSchemes::Light => ThemeScheme::Light,
        ThemeSchemes::Dark => ThemeScheme::Dark,
        ThemeSchemes::Both => user_resolved_scheme,
    }
}

fn value_as_option_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Null => "null".to_owned(),
        other => other.to_string(),
    }
}

struct TokenMergeState {
    merged: BTreeMap<String, String>,
    accent_set_by_option: bool,
    topbar_opaque_set_after_accent: bool,
    topbar_bg_set_after_accent: bool,
}

impl TokenMergeState {
    const fn new() -> Self {
        Self {
            merged: BTreeMap::new(),
            accent_set_by_option: false,
            topbar_opaque_set_after_accent: false,
            topbar_bg_set_after_accent: false,
        }
    }

    fn apply_entry(&mut self, key: &str, value: &str, from_option: bool) {
        let trimmed = value.trim();
        if validate_token_value(key, trimmed).is_ok() {
            self.merged.insert(key.to_owned(), trimmed.to_owned());
            if from_option {
                if key == "--accent" {
                    self.accent_set_by_option = true;
                    self.topbar_opaque_set_after_accent = false;
                    self.topbar_bg_set_after_accent = false;
                } else if self.accent_set_by_option && key == "--topbar-bg-opaque" {
                    self.topbar_opaque_set_after_accent = true;
                } else if self.accent_set_by_option && key == "--topbar-bg" {
                    self.topbar_bg_set_after_accent = true;
                }
            }
        }
    }

    fn apply_map(&mut self, source: &BTreeMap<String, String>, from_option: bool) {
        for (key, value) in source {
            self.apply_entry(key, value, from_option);
        }
    }
}

#[must_use]
pub fn resolve_theme_tokens(
    manifest: &ThemeManifest,
    scheme: ThemeScheme,
    option_values: &BTreeMap<String, Value>,
    options_only: bool,
) -> ResolvedThemeTokens {
    let mut state = TokenMergeState::new();

    if !options_only && let Some(variant) = manifest.variant(scheme) {
        state.apply_map(&variant.tokens, false);
    }

    for opt in &manifest.options {
        let raw = option_values.get(&opt.key).unwrap_or(&opt.default);
        match opt.kind {
            ThemeOptionKind::Choice => {
                let value = raw
                    .as_str()
                    .map_or_else(|| value_as_option_string(&opt.default), str::to_owned);
                let default_str = opt.default.as_str();
                let choice = opt
                    .choices
                    .iter()
                    .find(|entry| entry.value == value)
                    .or_else(|| {
                        default_str.and_then(|d| opt.choices.iter().find(|entry| entry.value == d))
                    });
                if let Some(choice) = choice {
                    state.apply_map(&choice.tokens, true);
                    let scheme_tokens = match scheme {
                        ThemeScheme::Light => &choice.light_tokens,
                        ThemeScheme::Dark => &choice.dark_tokens,
                    };
                    state.apply_map(scheme_tokens, true);
                }
            }
            ThemeOptionKind::Hue => {
                let value = raw.as_str().map_or_else(
                    || value_as_option_string(&opt.default),
                    |s| s.trim().to_owned(),
                );
                if let Some(preset) = opt.choices.iter().find(|entry| entry.value == value) {
                    state.apply_map(&preset.tokens, true);
                    let scheme_tokens = match scheme {
                        ThemeScheme::Light => &preset.light_tokens,
                        ThemeScheme::Dark => &preset.dark_tokens,
                    };
                    state.apply_map(scheme_tokens, true);
                } else if let Some(deg) = parse_hue_option_value(&value) {
                    let hue_tokens = accent_tokens_for_hue(f64::from(deg), scheme);
                    state.apply_map(&hue_tokens, true);
                } else if let Some(default_str) = opt.default.as_str() {
                    if let Some(fallback_preset) =
                        opt.choices.iter().find(|entry| entry.value == default_str)
                    {
                        state.apply_map(&fallback_preset.tokens, true);
                        let scheme_tokens = match scheme {
                            ThemeScheme::Light => &fallback_preset.light_tokens,
                            ThemeScheme::Dark => &fallback_preset.dark_tokens,
                        };
                        state.apply_map(scheme_tokens, true);
                    } else if let Some(fallback_deg) = parse_hue_option_value(default_str) {
                        let hue_tokens = accent_tokens_for_hue(f64::from(fallback_deg), scheme);
                        state.apply_map(&hue_tokens, true);
                    }
                }
            }
            ThemeOptionKind::Boolean => {
                let value = raw
                    .as_bool()
                    .unwrap_or_else(|| opt.default.as_bool().unwrap_or(false));
                let chosen = if value {
                    &opt.true_tokens
                } else {
                    &opt.false_tokens
                };
                state.apply_map(chosen, true);
            }
            ThemeOptionKind::Color => {
                let color = raw.as_str().map_or_else(
                    || value_as_option_string(&opt.default),
                    |s| s.trim().to_owned(),
                );
                let fallback_targets = ["--accent".to_owned()];
                let targets: &[String] = if opt.target_tokens.is_empty() {
                    &fallback_targets
                } else {
                    &opt.target_tokens
                };
                for target in targets {
                    state.apply_entry(target, &color, true);
                }
                if targets.iter().any(|t| t == "--accent")
                    && !targets.iter().any(|t| t == "--on-accent")
                {
                    state
                        .merged
                        .insert("--on-accent".to_owned(), pick_readable_foreground(&color));
                }
            }
        }
    }

    let TokenMergeState {
        mut merged,
        accent_set_by_option,
        topbar_opaque_set_after_accent,
        topbar_bg_set_after_accent,
    } = state;

    let default_workspace_hex = match scheme {
        ThemeScheme::Dark => DEFAULT_DARK_THEME_COLOR,
        ThemeScheme::Light => DEFAULT_LIGHT_THEME_COLOR,
    };
    let default_shell_hex = match scheme {
        ThemeScheme::Dark => DEFAULT_DARK_SHELL_THEME_COLOR,
        ThemeScheme::Light => DEFAULT_LIGHT_SHELL_THEME_COLOR,
    };

    let has_explicit_topbar = merged.contains_key("--topbar-bg-opaque");
    if accent_set_by_option
        && !topbar_opaque_set_after_accent
        && (options_only || has_explicit_topbar)
    {
        let tint_pct = match scheme {
            ThemeScheme::Dark => 8,
            ThemeScheme::Light => 6,
        };
        let base_opaque = merged
            .get("--topbar-bg-opaque")
            .cloned()
            .unwrap_or_else(|| default_workspace_hex.to_owned());
        if !base_opaque.contains("var(--accent)") {
            let tinted_opaque =
                format!("color-mix(in oklab, var(--accent) {tint_pct}%, {base_opaque})");
            merged.insert("--topbar-bg-opaque".to_owned(), tinted_opaque.clone());
            if !topbar_bg_set_after_accent {
                match merged.get("--topbar-bg").cloned() {
                    None => {
                        merged.insert("--topbar-bg".to_owned(), tinted_opaque);
                    }
                    Some(existing_topbar_bg)
                        if !existing_topbar_bg.contains("var(--topbar-bg-opaque)")
                            && !existing_topbar_bg.contains("var(--accent)") =>
                    {
                        merged.insert(
                            "--topbar-bg".to_owned(),
                            format!(
                                "color-mix(in oklab, var(--accent) {tint_pct}%, {existing_topbar_bg})"
                            ),
                        );
                    }
                    Some(_) => {}
                }
            }
        }
    }

    let mut root_tokens = BTreeMap::new();
    let mut canvas_tokens = BTreeMap::new();
    for (key, value) in merged {
        let Some(spec) = find_token_spec(&key) else {
            continue;
        };
        if spec.canvas_scope {
            canvas_tokens.insert(key, value);
        } else {
            root_tokens.insert(key, value);
        }
    }

    let workspace_keys: &[&str] = if options_only {
        &[
            "--topbar-bg-opaque",
            "--topbar-bg",
            "--page",
            "--main-bg-opaque",
            "--main-bg",
        ]
    } else {
        &[
            "--topbar-bg-opaque",
            "--topbar-bg",
            "--page",
            "--main-bg-opaque",
            "--main-bg",
            "--shell-bg",
            "--bg",
        ]
    };
    let theme_color = resolve_opaque_theme_color_hex(
        &root_tokens,
        scheme,
        workspace_keys,
        &["--main-bg-opaque", "--page", "--shell-bg", "--bg"],
        default_workspace_hex,
    );
    let shell_theme_color = resolve_opaque_theme_color_hex(
        &root_tokens,
        scheme,
        &["--shell-bg", "--bg"],
        &["--bg"],
        default_shell_hex,
    );

    ResolvedThemeTokens {
        root_tokens,
        canvas_tokens,
        theme_color,
        shell_theme_color,
    }
}

fn format_css_value(key: &str, value: &str) -> String {
    if key == "--shell-bg-image" && value != "none" {
        return format!("url(\"{value}\")");
    }
    if matches!(
        find_token_spec(key).map(|spec| spec.kind),
        Some(TokenKind::Length { .. })
    ) && is_unitless_zero(value)
    {
        return "0px".to_owned();
    }
    value.to_owned()
}

#[must_use]
pub fn compile_theme_css(
    manifest: &ThemeManifest,
    user_resolved_scheme: ThemeScheme,
    option_values: &BTreeMap<String, Value>,
    options_only: Option<bool>,
) -> CompiledTheme {
    let effective_scheme = resolve_effective_scheme(Some(manifest), user_resolved_scheme);
    let only_options = options_only.unwrap_or_else(|| manifest.id == DEFAULT_THEME_ID);
    let ResolvedThemeTokens {
        root_tokens,
        canvas_tokens,
        theme_color,
        shell_theme_color,
    } = resolve_theme_tokens(manifest, effective_scheme, option_values, only_options);

    let mut blocks = Vec::new();
    let has_themed_scrollbar = root_tokens.contains_key("--scrollbar-thumb")
        || root_tokens.contains_key("--scrollbar-track");

    if !root_tokens.is_empty() {
        let mut declarations: Vec<String> = root_tokens
            .iter()
            .map(|(k, v)| format!("    {k}: {};", format_css_value(k, v)))
            .collect();
        if has_themed_scrollbar {
            declarations.push(
                "    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);".to_owned(),
            );
        }
        blocks.push(format!("  :root {{\n{}\n  }}", declarations.join("\n")));
    }

    if has_themed_scrollbar {
        blocks.push(
            [
                "  .main,",
                "  .main-scrollbar-proxy {",
                "    scrollbar-width: thin;",
                "    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);",
                "  }",
                "  @supports not (scrollbar-color: auto) {",
                "    .main,",
                "    .main-scrollbar-proxy {",
                "      scrollbar-width: auto;",
                "    }",
                "    .main::-webkit-scrollbar,",
                "    .main-scrollbar-proxy::-webkit-scrollbar {",
                "      width: 8px;",
                "      height: 8px;",
                "    }",
                "    .main::-webkit-scrollbar-thumb,",
                "    .main-scrollbar-proxy::-webkit-scrollbar-thumb {",
                "      border-radius: 999px;",
                "      background: var(--scrollbar-thumb);",
                "    }",
                "    .main::-webkit-scrollbar-track,",
                "    .main-scrollbar-proxy::-webkit-scrollbar-track {",
                "      background: var(--scrollbar-track);",
                "    }",
                "  }",
            ]
            .join("\n"),
        );
    }

    if !canvas_tokens.is_empty() {
        let body = canvas_tokens
            .iter()
            .map(|(k, v)| format!("    {k}: {};", format_css_value(k, v)))
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!(
            "  .canvas-root, .map-card, .access-graph-viewport {{\n{body}\n  }}"
        ));
    }

    let css = if blocks.is_empty() {
        String::new()
    } else {
        format!(
            "@layer tokens, theme;\n@layer theme {{\n{}\n}}\n",
            blocks.join("\n")
        )
    };

    CompiledTheme {
        css,
        theme_color,
        shell_theme_color,
        effective_scheme,
        root_tokens,
        canvas_tokens,
    }
}

#[must_use]
pub fn resolve_widget_theme_colors(
    manifest: Option<&ThemeManifest>,
    scheme: ThemeScheme,
    options: &BTreeMap<String, Value>,
) -> WidgetThemeColors {
    let effective_scheme = resolve_effective_scheme(manifest, scheme);
    let fallback = match effective_scheme {
        ThemeScheme::Dark => default_widget_dark(),
        ThemeScheme::Light => default_widget_light(),
    };
    let Some(manifest) = manifest else {
        return fallback;
    };
    let resolved = resolve_theme_tokens(manifest, effective_scheme, options, false);
    let surface = resolve_opaque_theme_color_hex(
        &resolved.root_tokens,
        effective_scheme,
        &["--main-bg-opaque", "--page", "--bg"],
        &["--page", "--bg"],
        &fallback.surface,
    );
    let mut tokens_with_surface = BTreeMap::from([("--page".to_owned(), surface.clone())]);
    tokens_with_surface.extend(resolved.root_tokens);
    let backdrop = ["--page", "--bg"];
    WidgetThemeColors {
        surface,
        row_surface: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--card-bg-opaque", "--surface", "--sidebar"],
            &backdrop,
            &fallback.row_surface,
        ),
        text: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--text"],
            &backdrop,
            &fallback.text,
        ),
        muted: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--muted"],
            &backdrop,
            &fallback.muted,
        ),
        border: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--border"],
            &backdrop,
            &fallback.border,
        ),
        accent: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--accent"],
            &backdrop,
            &fallback.accent,
        ),
        accent_bg: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--accent-soft"],
            &backdrop,
            &fallback.accent_bg,
        ),
        good: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--good"],
            &backdrop,
            &fallback.good,
        ),
        good_bg: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--good-bg"],
            &backdrop,
            &fallback.good_bg,
        ),
        warn: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--warn"],
            &backdrop,
            &fallback.warn,
        ),
        warn_bg: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--warn-bg"],
            &backdrop,
            &fallback.warn_bg,
        ),
        bad: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--bad"],
            &backdrop,
            &fallback.bad,
        ),
        bad_bg: resolve_opaque_theme_color_hex(
            &tokens_with_surface,
            effective_scheme,
            &["--bad-bg"],
            &backdrop,
            &fallback.bad_bg,
        ),
    }
}

#[must_use]
pub fn has_custom_default_options(options: Option<&BTreeMap<String, Value>>) -> bool {
    let Some(options) = options else {
        return false;
    };
    if options.is_empty() {
        return false;
    }
    let manifest = default_theme_manifest();
    manifest
        .options
        .iter()
        .any(|opt| options.get(&opt.key).is_some_and(|val| val != &opt.default))
}

#[must_use]
pub fn resolve_default_preview(options: Option<&BTreeMap<String, Value>>) -> ThemePreview {
    let manifest = default_theme_manifest();
    let default_preview = manifest.preview();
    if !has_custom_default_options(options) {
        return default_preview;
    }
    let empty = BTreeMap::new();
    let opts = options.unwrap_or(&empty);
    let build = |scheme: ThemeScheme, base: ThemePreviewSwatches| -> ThemePreviewSwatches {
        let resolved = resolve_theme_tokens(&manifest, scheme, opts, true);
        let root = &resolved.root_tokens;
        let accent = root
            .get("--accent")
            .cloned()
            .unwrap_or_else(|| base.accent.clone());
        let substitute = |value: Option<&String>, fallback: String| -> String {
            match value {
                Some(raw) => raw.replace("var(--accent)", &accent),
                None => fallback,
            }
        };
        let border = substitute(root.get("--border"), base.border);
        ThemePreviewSwatches {
            shell: substitute(
                root.get("--shell-bg").or_else(|| root.get("--bg")),
                base.shell,
            ),
            sidebar: substitute(
                root.get("--sidebar-bg-opaque")
                    .or_else(|| root.get("--sidebar")),
                base.sidebar,
            ),
            page: substitute(
                root.get("--main-bg-opaque").or_else(|| root.get("--page")),
                base.page,
            ),
            text: substitute(root.get("--text"), base.text),
            accent,
            border,
        }
    };
    ThemePreview {
        light: default_preview
            .light
            .map(|base| build(ThemeScheme::Light, base)),
        dark: default_preview
            .dark
            .map(|base| build(ThemeScheme::Dark, base)),
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

#[must_use]
pub fn create_starter_custom_theme(
    base: Option<&ThemeManifest>,
    default_options: Option<&BTreeMap<String, Value>>,
) -> ThemeManifest {
    if let Some(base) = base
        && base.id != DEFAULT_THEME_ID
    {
        let mut clone = base.clone();
        let stripped = clone.id.strip_prefix("custom.").unwrap_or(&clone.id);
        let next_id = format!("custom.{}", truncate_chars(stripped, 60));
        let next_name = if clone.name.ends_with(" (Custom)") {
            clone.name.clone()
        } else {
            format!("{} (Custom)", truncate_chars(&clone.name, 68))
        };
        THEME_SCHEMA.clone_into(&mut clone.schema);
        clone.id = next_id;
        clone.name = next_name;
        "1.0.0".clone_into(&mut clone.version);
        clone.public_key = String::new();
        return clone;
    }

    let default_manifest = default_theme_manifest();
    let custom = has_custom_default_options(default_options);
    let empty = BTreeMap::new();
    let opts = default_options.unwrap_or(&empty);
    let mut light_merged = default_light_tokens();
    let mut dark_merged = default_dark_tokens();
    if custom {
        let light_over = resolve_theme_tokens(&default_manifest, ThemeScheme::Light, opts, true);
        light_merged.extend(light_over.root_tokens);
        light_merged.extend(light_over.canvas_tokens);
        let dark_over = resolve_theme_tokens(&default_manifest, ThemeScheme::Dark, opts, true);
        dark_merged.extend(dark_over.root_tokens);
        dark_merged.extend(dark_over.canvas_tokens);
    }

    ThemeManifest {
        schema: THEME_SCHEMA.to_owned(),
        id: "custom.my-theme".to_owned(),
        name: "My Custom Theme".to_owned(),
        version: "1.0.0".to_owned(),
        summary: "Personal customized theme".to_owned(),
        publisher: "Personal".to_owned(),
        homepage: String::new(),
        license: "MIT".to_owned(),
        public_key: String::new(),
        icon: None,
        tags: vec!["custom".to_owned()],
        schemes: ThemeSchemes::Both,
        variants: ThemeVariants {
            light: Some(ThemeVariant {
                tokens: resolve_static_color_mix_tokens(&light_merged, ThemeScheme::Light),
            }),
            dark: Some(ThemeVariant {
                tokens: resolve_static_color_mix_tokens(&dark_merged, ThemeScheme::Dark),
            }),
        },
        options: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contrast::audit_theme_contrast;
    use crate::manifest::validate_manifest;
    use serde_json::json;

    #[test]
    fn guarantees_wcag_contrast_for_all_361_hues_and_default_overrides() {
        let manifest = default_theme_manifest();
        assert_eq!(validate_manifest(&manifest, false), Vec::new());
        assert!(audit_theme_contrast(&manifest).passed);
        assert!(!has_custom_default_options(None));
        assert!(!has_custom_default_options(Some(&BTreeMap::new())));
        assert_eq!(
            compile_theme_css(&manifest, ThemeScheme::Light, &BTreeMap::new(), None).css,
            ""
        );

        let light_page = parse_rgba("#ffffff").unwrap();
        let dark_page = parse_rgba("#252525").unwrap();
        for deg in 0..=360_u16 {
            for scheme in [ThemeScheme::Light, ThemeScheme::Dark] {
                let tokens = accent_tokens_for_hue(f64::from(deg), scheme);
                let accent = parse_rgba(&tokens["--accent"]).unwrap();
                let on_accent = parse_rgba(&tokens["--on-accent"]).unwrap();
                let page = match scheme {
                    ThemeScheme::Light => light_page,
                    ThemeScheme::Dark => dark_page,
                };
                assert!(accent.contrast_ratio(page) >= 4.5);
                assert!(accent.contrast_ratio(on_accent) >= 4.5);
                assert!(
                    !tokens.contains_key("--canvas-chip"),
                    "hue accent should not override neutral --canvas-chip"
                );
            }
        }

        let accent_option = manifest
            .options
            .iter()
            .find(|opt| opt.key == "accent")
            .unwrap();
        for choice in &accent_option.choices {
            assert!(
                !choice.tokens.contains_key("--canvas-chip")
                    && !choice.light_tokens.contains_key("--canvas-chip")
                    && !choice.dark_tokens.contains_key("--canvas-chip"),
                "accent preset `{}` should not override neutral --canvas-chip",
                choice.value
            );
        }

        let custom_opts = BTreeMap::from([
            ("accent".to_owned(), json!("hue:285")),
            ("surface_tint".to_owned(), json!("rich")),
            ("corners".to_owned(), json!("rounded")),
            ("layout".to_owned(), json!("floating")),
        ]);
        assert!(has_custom_default_options(Some(&custom_opts)));
        let forked = create_starter_custom_theme(None, Some(&custom_opts));
        assert_eq!(validate_manifest(&forked, false), Vec::new());
        assert!(audit_theme_contrast(&forked).passed);
        assert!(forked.variants.light.as_ref().unwrap().tokens["--bg"].starts_with('#'));
        assert!(forked.variants.dark.as_ref().unwrap().tokens["--surface"].starts_with('#'));
    }

    #[test]
    fn compiles_modern_css_colors_and_opaque_theme_colors() {
        let manifest = ThemeManifest {
            schema: THEME_SCHEMA.to_owned(),
            id: "planrs-test.modern-colors".to_owned(),
            name: "Modern Colors".to_owned(),
            version: "1.0.0".to_owned(),
            summary: String::new(),
            publisher: String::new(),
            homepage: String::new(),
            license: String::new(),
            public_key: String::new(),
            icon: None,
            tags: Vec::new(),
            schemes: ThemeSchemes::Both,
            variants: ThemeVariants {
                light: Some(ThemeVariant {
                    tokens: BTreeMap::from([
                        ("--bg".to_owned(), "hsl(210 40% 92%)".to_owned()),
                        (
                            "--topbar-bg-opaque".to_owned(),
                            "oklch(0.95 0.03 240)".to_owned(),
                        ),
                    ]),
                }),
                dark: Some(ThemeVariant {
                    tokens: BTreeMap::from([
                        ("--bg".to_owned(), "light-dark(#f0f4fa, #0f172a)".to_owned()),
                        (
                            "--topbar-bg-opaque".to_owned(),
                            "color-mix(in oklch, oklch(0.28 0.04 260) 80%, #0f172a)".to_owned(),
                        ),
                    ]),
                }),
            },
            options: Vec::new(),
        };
        assert_eq!(validate_manifest(&manifest, false), Vec::new());
        let light = compile_theme_css(&manifest, ThemeScheme::Light, &BTreeMap::new(), None);
        assert_ne!(light.theme_color, "#ffffff");
        assert_ne!(light.shell_theme_color, "#f5f5f2");
        let dark = compile_theme_css(&manifest, ThemeScheme::Dark, &BTreeMap::new(), None);
        assert_ne!(dark.theme_color, "#252525");
        assert_eq!(dark.shell_theme_color, "#0f172a");
    }
}
