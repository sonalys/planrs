//! Allowlisted `planrs:theme@1` token registry and strict CSS / SVG value
//! validators (DR-0105, `FR-THEME-003`, `NFR-THEME-001`).

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;

/// Largest decoded bundled theme icon (`FR-THEME-003`): 32 KiB.
pub const MAX_ICON_BYTES: usize = 32 * 1024;
/// Largest decoded bundled wallpaper data URI (`FR-THEME-003`): 64 KiB.
pub const MAX_WALLPAPER_BYTES: usize = 64 * 1024;
/// Longest token value in bytes (excluding data-URI wallpaper).
const MAX_TOKEN_VALUE_BYTES: usize = 1024;
/// Longest allowed `backdrop-filter` blur radius in CSS pixels.
const MAX_BLUR_PX: f64 = 48.0;

/// Allowlisted built-in `OpenFreeMap` vector styles (`FR-THEME-034`, `NFR-THEME-001`).
pub const ALLOWED_MAP_STYLES: &[&str] = &["bright", "liberty", "positron", "dark", "fiord"];

/// Value grammar enforced for each allowlisted CSS custom property.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenKind {
    Color,
    Paint,
    Length { max_px: u16 },
    Shadow,
    Backdrop,
    FontStack,
    DataUriImage,
    MapStyle,
}

/// One allowlisted CSS custom property in `planrs:theme@1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenSpec {
    pub name: &'static str,
    pub kind: TokenKind,
    /// Whether this token applies to `.canvas-root` / `.map-card` in addition
    /// to `:root`.
    pub canvas_scope: bool,
}

/// Complete allowlisted token registry for `planrs:theme@1`.
pub const ALLOWED_TOKENS: &[TokenSpec] = &[
    // Core semantic palette
    spec("--bg", TokenKind::Color, false),
    spec("--sidebar", TokenKind::Color, false),
    spec("--page", TokenKind::Color, false),
    spec("--surface", TokenKind::Color, false),
    spec("--code", TokenKind::Color, false),
    spec("--text", TokenKind::Color, false),
    spec("--muted", TokenKind::Color, false),
    spec("--on-text", TokenKind::Color, false),
    spec("--border", TokenKind::Color, false),
    spec("--border-strong", TokenKind::Color, false),
    spec("--accent", TokenKind::Color, false),
    spec("--on-accent", TokenKind::Color, false),
    spec("--accent-soft", TokenKind::Color, false),
    spec("--hover", TokenKind::Color, false),
    spec("--good", TokenKind::Color, false),
    spec("--good-bg", TokenKind::Color, false),
    spec("--warn", TokenKind::Color, false),
    spec("--warn-bg", TokenKind::Color, false),
    spec("--bad", TokenKind::Color, false),
    spec("--on-bad", TokenKind::Color, false),
    spec("--bad-bg", TokenKind::Color, false),
    spec("--scrim", TokenKind::Color, false),
    spec("--skeleton", TokenKind::Color, false),
    spec("--skeleton-shine", TokenKind::Color, false),
    // Shell & layout geometry
    spec("--shell-bg", TokenKind::Paint, false),
    spec("--shell-bg-image", TokenKind::DataUriImage, false),
    spec("--shell-padding", TokenKind::Length { max_px: 20 }, false),
    spec("--shell-gap", TokenKind::Length { max_px: 20 }, false),
    spec(
        "--shell-pane-radius",
        TokenKind::Length { max_px: 32 },
        false,
    ),
    // Sidebar material
    spec("--sidebar-bg", TokenKind::Paint, false),
    spec("--sidebar-bg-opaque", TokenKind::Color, false),
    spec("--sidebar-border", TokenKind::Color, false),
    spec("--sidebar-backdrop", TokenKind::Backdrop, false),
    spec("--sidebar-shadow", TokenKind::Shadow, false),
    spec("--sidebar-radius", TokenKind::Length { max_px: 32 }, false),
    // Topbar material
    spec("--topbar-bg", TokenKind::Paint, false),
    spec("--topbar-bg-opaque", TokenKind::Color, false),
    spec("--topbar-border", TokenKind::Color, false),
    spec("--topbar-backdrop", TokenKind::Backdrop, false),
    spec("--topbar-shadow", TokenKind::Shadow, false),
    spec("--topbar-radius", TokenKind::Length { max_px: 32 }, false),
    spec("--topbar-margin", TokenKind::Length { max_px: 16 }, false),
    // Main reading sheet material
    spec("--main-bg", TokenKind::Paint, false),
    spec("--main-bg-opaque", TokenKind::Color, false),
    spec("--main-border", TokenKind::Color, false),
    spec("--main-backdrop", TokenKind::Backdrop, false),
    spec("--main-shadow", TokenKind::Shadow, false),
    spec("--main-radius", TokenKind::Length { max_px: 32 }, false),
    // Card material
    spec("--card-bg", TokenKind::Paint, false),
    spec("--card-bg-opaque", TokenKind::Color, false),
    spec("--card-border", TokenKind::Color, false),
    spec("--card-backdrop", TokenKind::Backdrop, false),
    spec("--card-shadow", TokenKind::Shadow, false),
    // Popover / menu / notice / floating toolbar material
    spec("--popover-bg", TokenKind::Paint, false),
    spec("--popover-bg-opaque", TokenKind::Color, false),
    spec("--popover-border", TokenKind::Color, false),
    spec("--popover-backdrop", TokenKind::Backdrop, false),
    spec("--popover-shadow", TokenKind::Shadow, false),
    // Dialog material
    spec("--dialog-bg", TokenKind::Paint, false),
    spec("--dialog-bg-opaque", TokenKind::Color, false),
    spec("--dialog-border", TokenKind::Color, false),
    spec("--dialog-backdrop", TokenKind::Backdrop, false),
    spec("--dialog-shadow", TokenKind::Shadow, false),
    // Controls, inputs, buttons, pills
    spec("--input-bg", TokenKind::Paint, false),
    spec("--input-bg-opaque", TokenKind::Color, false),
    spec("--input-border", TokenKind::Color, false),
    spec("--input-backdrop", TokenKind::Backdrop, false),
    spec("--btn-primary-bg", TokenKind::Paint, false),
    spec("--btn-primary-border", TokenKind::Color, false),
    spec("--btn-primary-shadow", TokenKind::Shadow, false),
    spec("--btn-secondary-bg", TokenKind::Paint, false),
    spec("--btn-secondary-border", TokenKind::Color, false),
    spec("--btn-secondary-backdrop", TokenKind::Backdrop, false),
    spec("--pill-bg", TokenKind::Paint, false),
    spec("--pill-bg-opaque", TokenKind::Color, false),
    spec("--pill-border", TokenKind::Color, false),
    spec("--pill-backdrop", TokenKind::Backdrop, false),
    spec("--pill-active-bg", TokenKind::Paint, false),
    spec("--pill-active-shadow", TokenKind::Shadow, false),
    // Elevation, focus, radii, typography, scrollbars
    spec("--shadow", TokenKind::Shadow, false),
    spec("--shadow-xs", TokenKind::Shadow, false),
    spec("--shadow-sm", TokenKind::Shadow, false),
    spec("--shadow-md", TokenKind::Shadow, false),
    spec("--shadow-lg", TokenKind::Shadow, false),
    spec("--shadow-island", TokenKind::Shadow, false),
    spec("--focus-ring-color", TokenKind::Color, false),
    spec("--focus-ring-width", TokenKind::Length { max_px: 4 }, false),
    spec(
        "--focus-ring-offset",
        TokenKind::Length { max_px: 4 },
        false,
    ),
    spec("--radius-xs", TokenKind::Length { max_px: 16 }, false),
    spec("--radius-sm", TokenKind::Length { max_px: 20 }, false),
    spec("--radius-md", TokenKind::Length { max_px: 24 }, false),
    spec("--radius-lg", TokenKind::Length { max_px: 28 }, false),
    spec("--radius-xl", TokenKind::Length { max_px: 32 }, false),
    spec("--radius-pill", TokenKind::Length { max_px: 999 }, false),
    spec("--radius-control", TokenKind::Length { max_px: 24 }, false),
    spec("--radius-card", TokenKind::Length { max_px: 32 }, false),
    spec("--radius-dialog", TokenKind::Length { max_px: 32 }, false),
    spec("--sans", TokenKind::FontStack, false),
    spec("--mono", TokenKind::FontStack, false),
    spec("--font-display", TokenKind::FontStack, false),
    spec("--scrollbar-thumb", TokenKind::Color, false),
    spec("--scrollbar-track", TokenKind::Color, false),
    // Optional canvas & map chrome overrides
    spec("--canvas-paper", TokenKind::Color, true),
    spec("--canvas-ink", TokenKind::Color, true),
    spec("--canvas-muted", TokenKind::Color, true),
    spec("--canvas-line", TokenKind::Color, true),
    spec("--canvas-island", TokenKind::Color, true),
    spec("--canvas-chip", TokenKind::Color, true),
    spec("--canvas-grid-line", TokenKind::Color, true),
    spec("--canvas-island-shadow", TokenKind::Shadow, true),
    // Optional interactive map basemap & vector palette overrides (FR-THEME-034)
    spec("--map-style", TokenKind::MapStyle, true),
    spec("--map-bg", TokenKind::Color, true),
    spec("--map-water", TokenKind::Color, true),
    spec("--map-park", TokenKind::Color, true),
    spec("--map-building", TokenKind::Color, true),
    spec("--map-road", TokenKind::Color, true),
    spec("--map-label", TokenKind::Color, true),
    // Optional automation flow chrome overrides
    spec("--flow-canvas-bg", TokenKind::Paint, false),
    spec("--flow-grid-dot", TokenKind::Color, false),
    spec("--flow-card-bg", TokenKind::Paint, false),
    spec("--flow-card-shadow", TokenKind::Shadow, false),
    spec("--flow-card-shadow-hover", TokenKind::Shadow, false),
    spec("--flow-port-bg", TokenKind::Color, false),
];

const fn spec(name: &'static str, kind: TokenKind, canvas_scope: bool) -> TokenSpec {
    TokenSpec {
        name,
        kind,
        canvas_scope,
    }
}

/// Looks up an allowlisted token specification by CSS custom property name.
#[must_use]
pub fn find_token_spec(name: &str) -> Option<&'static TokenSpec> {
    ALLOWED_TOKENS.iter().find(|entry| entry.name == name)
}

/// Validates a CSS token name and value against the `planrs:theme@1` grammar
/// (`FR-THEME-003`, `NFR-THEME-001`).
pub fn validate_token_value(name: &str, raw_value: &str) -> Result<(), String> {
    let Some(token) = find_token_spec(name) else {
        return Err(format!("`{name}` is not an allowlisted theme token."));
    };
    if raw_value.chars().any(char::is_control) {
        return Err(format!("`{name}` cannot contain control characters."));
    }
    let value = raw_value.trim();
    if value.is_empty() {
        return Err(format!("`{name}` cannot be empty."));
    }
    if token.kind != TokenKind::DataUriImage && value.len() > MAX_TOKEN_VALUE_BYTES {
        return Err(format!(
            "`{name}` is longer than {MAX_TOKEN_VALUE_BYTES} bytes."
        ));
    }
    if token.kind != TokenKind::DataUriImage {
        reject_dangerous_css_syntax(name, value)?;
    }

    match token.kind {
        TokenKind::Color => validate_color(value)
            .map_err(|why| format!("`{name}` must be a valid CSS color: {why}")),
        TokenKind::Paint => validate_paint(value)
            .map_err(|why| format!("`{name}` must be a valid color or CSS gradient: {why}")),
        TokenKind::Length { max_px } => validate_length(value, f64::from(max_px))
            .map_err(|why| format!("`{name}` must be a valid CSS length: {why}")),
        TokenKind::Shadow => validate_shadow(value)
            .map_err(|why| format!("`{name}` must be a valid CSS box-shadow: {why}")),
        TokenKind::Backdrop => validate_backdrop(value)
            .map_err(|why| format!("`{name}` must be a valid backdrop-filter: {why}")),
        TokenKind::FontStack => validate_font_stack(value)
            .map_err(|why| format!("`{name}` must be a safe font family stack: {why}")),
        TokenKind::DataUriImage => {
            if value == "none" {
                Ok(())
            } else {
                validate_wallpaper_data_uri(value)
            }
        }
        TokenKind::MapStyle => {
            if ALLOWED_MAP_STYLES.contains(&value) {
                Ok(())
            } else {
                Err(format!(
                    "`{name}` must be one of: {}.",
                    ALLOWED_MAP_STYLES.join(", ")
                ))
            }
        }
    }
}

/// Rejects CSS injection syntax, control characters, comments, escapes,
/// directives, and `url(...)` on non-image token values (`NFR-THEME-001`).
fn reject_dangerous_css_syntax(name: &str, value: &str) -> Result<(), String> {
    if value.chars().any(char::is_control) {
        return Err(format!("`{name}` cannot contain control characters."));
    }
    for forbidden in [';', '{', '}', '\\', '<', '>'] {
        if value.contains(forbidden) {
            return Err(format!(
                "`{name}` contains disallowed CSS character `{forbidden}`."
            ));
        }
    }
    let lower = value.to_ascii_lowercase();
    for needle in [
        "/*",
        "*/",
        "@import",
        "@charset",
        "@layer",
        "expression(",
        "javascript:",
        "url(",
        "image-set(",
        "image(",
        "src(",
        "cross-fade(",
        "element(",
        "-moz-binding",
        "behavior:",
    ] {
        if lower.contains(needle) {
            return Err(format!(
                "`{name}` contains disallowed CSS construct `{needle}`."
            ));
        }
    }
    if !balanced_parens(value) {
        return Err(format!("`{name}` has unbalanced parentheses."));
    }
    Ok(())
}

fn balanced_parens(text: &str) -> bool {
    let mut depth = 0_i32;
    let mut quote: Option<char> = None;
    for ch in text.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' => quote = Some(ch),
            '(' => {
                depth += 1;
                if depth > 6 {
                    return false;
                }
            }
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
            }
            _ => {}
        }
    }
    depth == 0 && quote.is_none()
}

fn is_single_function_call(value: &str, prefix_len: usize) -> bool {
    let bytes = value.as_bytes();
    if prefix_len == 0 || bytes.len() <= prefix_len || bytes[prefix_len - 1] != b'(' {
        return false;
    }
    let mut depth = 1_usize;
    for (idx, &b) in bytes.iter().enumerate().skip(prefix_len) {
        match b {
            b'(' => {
                depth += 1;
                if depth > 6 {
                    return false;
                }
            }
            b')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return idx + 1 == bytes.len();
                }
            }
            _ => {}
        }
    }
    false
}

fn kind_compatible(expected: TokenKind, actual: TokenKind) -> bool {
    match (expected, actual) {
        (TokenKind::Color, TokenKind::Color)
        | (TokenKind::Paint, TokenKind::Color | TokenKind::Paint)
        | (TokenKind::Shadow, TokenKind::Shadow)
        | (TokenKind::Backdrop, TokenKind::Backdrop)
        | (TokenKind::FontStack, TokenKind::FontStack) => true,
        (TokenKind::Length { max_px: want }, TokenKind::Length { max_px: have }) => have <= want,
        _ => false,
    }
}

fn validate_var_ref(value: &str, expected: TokenKind, depth: usize) -> Result<(), String> {
    if depth > 2 {
        return Err("nested `var()` fallback depth exceeded.".to_owned());
    }
    if !value.starts_with("var(") || !is_single_function_call(value, 4) {
        return Err("expected a single `var(--token)` call.".to_owned());
    }
    let inner = &value[4..value.len() - 1];
    let parts = split_top_level(inner, ',');
    if parts.is_empty() || parts.len() > 2 {
        return Err("expected `var(--token)` or `var(--token, fallback)`.".to_owned());
    }
    let target = parts[0].trim();
    let Some(spec) = find_token_spec(target) else {
        return Err(format!("referenced token `{target}` is not allowlisted."));
    };
    if !kind_compatible(expected, spec.kind) {
        return Err(format!(
            "referenced token `{target}` has incompatible type."
        ));
    }
    if let Some(fallback_raw) = parts.get(1) {
        let fallback = fallback_raw.trim();
        if fallback.is_empty() {
            return Err("`var()` fallback cannot be empty.".to_owned());
        }
        validate_kind_inner(fallback, expected, depth + 1)?;
    }
    Ok(())
}

fn validate_kind_inner(value: &str, kind: TokenKind, depth: usize) -> Result<(), String> {
    match kind {
        TokenKind::Color => validate_color_inner(value, depth),
        TokenKind::Paint => validate_paint_inner(value, depth),
        TokenKind::Length { max_px } => validate_length_inner(value, f64::from(max_px), depth),
        TokenKind::Shadow => validate_shadow_inner(value, depth),
        TokenKind::Backdrop => validate_backdrop(value),
        TokenKind::FontStack => validate_font_stack_inner(value, depth),
        TokenKind::DataUriImage => Err("data-URI images cannot use `var()` fallbacks.".to_owned()),
        TokenKind::MapStyle => Err("map styles cannot use `var()` fallbacks.".to_owned()),
    }
}

fn contains_non_finite_word(lower: &str) -> bool {
    lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|word| matches!(word, "nan" | "inf" | "infinity"))
}

/// Validates CSS color values (`#hex`, `rgb/rgba`, `hsl/hsla`, `oklab/oklch`,
/// `color-mix`, `transparent`, `currentColor`, or `var(--allowed)`), enforcing
/// full CSS-injection safety even when called standalone (e.g. swatch or color
/// option values).
pub fn validate_color(value: &str) -> Result<(), String> {
    let v = value.trim();
    if v.is_empty() {
        return Err("color value cannot be empty.".to_owned());
    }
    if v.len() > MAX_TOKEN_VALUE_BYTES {
        return Err(format!("color exceeds {MAX_TOKEN_VALUE_BYTES} bytes."));
    }
    reject_dangerous_css_syntax("color", v)?;
    validate_color_inner(v, 0)
}

fn validate_color_inner(value: &str, depth: usize) -> Result<(), String> {
    let v = value.trim();
    if v.eq_ignore_ascii_case("transparent") || v.eq_ignore_ascii_case("currentColor") {
        return Ok(());
    }
    if v.starts_with("var(") {
        return validate_var_ref(v, TokenKind::Color, depth);
    }
    if let Some(hex) = v.strip_prefix('#') {
        if matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(());
        }
        return Err("invalid hex color.".to_owned());
    }
    let lower = v.to_ascii_lowercase();
    if contains_non_finite_word(&lower) {
        return Err("non-finite color components are not allowed.".to_owned());
    }
    for prefix in [
        "rgb(",
        "rgba(",
        "hsl(",
        "hsla(",
        "oklch(",
        "oklab(",
        "color-mix(",
    ] {
        if lower.starts_with(prefix) && is_single_function_call(v, prefix.len()) {
            let inner = &v[prefix.len()..v.len() - 1];
            if inner.trim().is_empty() {
                return Err("empty color function.".to_owned());
            }
            if !inner.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(c, ' ' | ',' | '.' | '%' | '/' | '-' | '+' | '(' | ')' | '#')
            }) {
                return Err("unsupported characters in color function.".to_owned());
            }
            return Ok(());
        }
    }
    Err("expected hex, rgb/rgba, hsl/hsla, oklab/oklch, color-mix, or transparent.".to_owned())
}

/// Validates a color or one or more comma-separated CSS gradients without URLs.
fn validate_paint(value: &str) -> Result<(), String> {
    validate_paint_inner(value, 0)
}

fn validate_paint_inner(value: &str, depth: usize) -> Result<(), String> {
    let v = value.trim();
    if v.starts_with("var(") {
        return validate_var_ref(v, TokenKind::Paint, depth);
    }
    if validate_color_inner(v, depth).is_ok() {
        return Ok(());
    }
    let layers = split_top_level(v, ',');
    if layers.is_empty() || layers.len() > 8 {
        return Err("expected 1 to 8 gradient layers.".to_owned());
    }
    let mut saw_gradient = false;
    for (idx, layer) in layers.iter().enumerate() {
        let trimmed = layer.trim();
        let lower = trimmed.to_ascii_lowercase();
        let is_gradient = [
            "linear-gradient(",
            "radial-gradient(",
            "conic-gradient(",
            "repeating-linear-gradient(",
            "repeating-radial-gradient(",
        ]
        .iter()
        .any(|prefix| lower.starts_with(prefix) && is_single_function_call(trimmed, prefix.len()));

        if is_gradient {
            saw_gradient = true;
            if contains_non_finite_word(&lower) {
                return Err("non-finite values in CSS gradient.".to_owned());
            }
            if !trimmed.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(c, ' ' | ',' | '.' | '%' | '/' | '-' | '+' | '(' | ')' | '#')
            }) {
                return Err("unsupported characters in CSS gradient.".to_owned());
            }
        } else if idx + 1 == layers.len() && validate_color_inner(trimmed, depth).is_ok() {
            // Trailing fallback solid color in a multi-layer background.
        } else {
            return Err(
                "layer is neither a valid gradient nor a trailing fallback color.".to_owned(),
            );
        }
    }
    if saw_gradient {
        Ok(())
    } else {
        Err("expected a color or CSS gradient.".to_owned())
    }
}

fn validate_length(value: &str, max_px: f64) -> Result<(), String> {
    validate_length_inner(value, max_px, 0)
}

fn validate_length_inner(value: &str, max_px: f64, depth: usize) -> Result<(), String> {
    let v = value.trim();
    if v == "0" {
        return Ok(());
    }
    if v.starts_with("var(") {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let max_u16 = max_px.clamp(0.0, f64::from(u16::MAX)) as u16;
        return validate_var_ref(v, TokenKind::Length { max_px: max_u16 }, depth);
    }
    let (num_str, multiplier) = if let Some(n) = v.strip_suffix("px") {
        (n, 1.0)
    } else if let Some(n) = v.strip_suffix("rem") {
        (n, 16.0)
    } else if let Some(n) = v.strip_suffix("em") {
        (n, 16.0)
    } else {
        return Err("expected a `px`, `rem`, or `em` length.".to_owned());
    };
    let parsed: f64 = num_str
        .parse()
        .map_err(|_| "invalid numeric length.".to_owned())?;
    if !parsed.is_finite() || parsed < 0.0 {
        return Err("length must be non-negative.".to_owned());
    }
    let approx_px = parsed * multiplier;
    if approx_px > max_px {
        return Err(format!("length exceeds maximum of {max_px}px."));
    }
    Ok(())
}

fn validate_shadow(value: &str) -> Result<(), String> {
    validate_shadow_inner(value, 0)
}

fn validate_shadow_inner(value: &str, depth: usize) -> Result<(), String> {
    let v = value.trim();
    if v == "none" {
        return Ok(());
    }
    if v.starts_with("var(") {
        return validate_var_ref(v, TokenKind::Shadow, depth);
    }
    let layers = split_top_level(v, ',');
    if layers.is_empty() || layers.len() > 6 {
        return Err("expected 1 to 6 box-shadow layers.".to_owned());
    }
    for layer in layers {
        let tokens = split_whitespace_outside_parens(layer.trim());
        if tokens.len() < 2 || tokens.len() > 6 {
            return Err(
                "box-shadow layer must have offsets and optional blur/spread/color.".to_owned(),
            );
        }
        let mut lengths = 0_usize;
        for part in tokens {
            if part == "inset" {
                continue;
            }
            if is_signed_length(part) {
                lengths += 1;
                continue;
            }
            if validate_color_inner(part, depth).is_ok() {
                continue;
            }
            return Err(format!("invalid box-shadow component `{part}`."));
        }
        if !(2..=4).contains(&lengths) {
            return Err("box-shadow layer must specify 2 to 4 lengths.".to_owned());
        }
    }
    Ok(())
}

fn is_signed_length(part: &str) -> bool {
    if part == "0" {
        return true;
    }
    let Some(num_str) = part
        .strip_suffix("px")
        .or_else(|| part.strip_suffix("rem"))
        .or_else(|| part.strip_suffix("em"))
    else {
        return false;
    };
    num_str
        .parse::<f64>()
        .is_ok_and(|n| n.is_finite() && n.abs() <= 200.0)
}

fn validate_backdrop(value: &str) -> Result<(), String> {
    let v = value.trim();
    if v == "none" {
        return Ok(());
    }
    let funcs = split_whitespace_outside_parens(v);
    if funcs.is_empty() || funcs.len() > 4 {
        return Err("expected 1 to 4 backdrop-filter functions.".to_owned());
    }
    for func in funcs {
        let lower = func.to_ascii_lowercase();
        if let Some(arg) = lower
            .strip_prefix("blur(")
            .and_then(|s| s.strip_suffix(')'))
        {
            let trimmed = arg.trim();
            if trimmed == "0" {
                continue;
            }
            let px = trimmed
                .strip_suffix("px")
                .and_then(|n| n.parse::<f64>().ok())
                .ok_or_else(|| "blur() must take a `px` radius.".to_owned())?;
            if !px.is_finite() || !(0.0..=MAX_BLUR_PX).contains(&px) {
                return Err(format!(
                    "blur() radius must be between 0px and {MAX_BLUR_PX}px."
                ));
            }
        } else if let Some(arg) = lower
            .strip_prefix("saturate(")
            .and_then(|s| s.strip_suffix(')'))
        {
            let val = parse_factor_or_percent(arg.trim())?;
            if !(0.0..=3.0).contains(&val) {
                return Err("saturate() must be between 0% and 300%.".to_owned());
            }
        } else if let Some(arg) = lower
            .strip_prefix("brightness(")
            .and_then(|s| s.strip_suffix(')'))
        {
            let val = parse_factor_or_percent(arg.trim())?;
            if !(0.5..=1.5).contains(&val) {
                return Err("brightness() must be between 50% and 150%.".to_owned());
            }
        } else if let Some(arg) = lower
            .strip_prefix("contrast(")
            .and_then(|s| s.strip_suffix(')'))
        {
            let val = parse_factor_or_percent(arg.trim())?;
            if !(0.5..=1.5).contains(&val) {
                return Err("contrast() must be between 50% and 150%.".to_owned());
            }
        } else {
            return Err(format!(
                "backdrop-filter function `{func}` is not allowed (allowed: blur, saturate, brightness, contrast)."
            ));
        }
    }
    Ok(())
}

fn parse_factor_or_percent(raw: &str) -> Result<f64, String> {
    if let Some(pct) = raw.strip_suffix('%') {
        let n = pct
            .parse::<f64>()
            .map_err(|_| "invalid percentage value.".to_owned())?;
        if !n.is_finite() {
            return Err("invalid percentage value.".to_owned());
        }
        Ok(n / 100.0)
    } else {
        let n = raw
            .parse::<f64>()
            .map_err(|_| "invalid numeric factor.".to_owned())?;
        if !n.is_finite() {
            return Err("invalid numeric factor.".to_owned());
        }
        Ok(n)
    }
}

fn validate_font_stack(value: &str) -> Result<(), String> {
    validate_font_stack_inner(value, 0)
}

fn validate_font_stack_inner(value: &str, depth: usize) -> Result<(), String> {
    if value.len() > 256 {
        return Err("font stack is at most 256 characters.".to_owned());
    }
    if value.starts_with("var(") {
        return validate_var_ref(value, TokenKind::FontStack, depth);
    }
    let families: Vec<&str> = value.split(',').collect();
    if families.is_empty() || families.len() > 12 {
        return Err("font stack must list 1 to 12 font families.".to_owned());
    }
    for fam in families {
        let trimmed = fam.trim();
        if trimmed.is_empty() {
            return Err("font family name cannot be empty.".to_owned());
        }
        let inner = if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
        {
            &trimmed[1..trimmed.len() - 1]
        } else {
            trimmed
        };
        if inner.is_empty()
            || !inner
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_'))
        {
            return Err(format!(
                "font family `{trimmed}` contains invalid characters."
            ));
        }
    }
    Ok(())
}

/// Validates a bundled theme icon data URI (`<= 32 KiB`, zero external URLs,
/// active SVG content rejected; mirrors `FR-PLUGIN-081` and `FR-THEME-003`).
pub fn validate_icon_data_uri(uri: &str) -> Result<(), String> {
    validate_image_data_uri(uri, MAX_ICON_BYTES, "icon")
}

/// Validates a bundled theme wallpaper image data URI (`<= 64 KiB`, zero
/// external URLs, active SVG content rejected; `FR-THEME-003`, `NFR-THEME-001`).
pub fn validate_wallpaper_data_uri(uri: &str) -> Result<(), String> {
    validate_image_data_uri(uri, MAX_WALLPAPER_BYTES, "wallpaper")
}

fn validate_image_data_uri(uri: &str, max_bytes: usize, label: &str) -> Result<(), String> {
    if uri.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err(format!(
            "theme {label} data URI cannot contain whitespace or control characters."
        ));
    }
    let lower_prefix = uri.get(..40).unwrap_or(uri).to_ascii_lowercase();
    if lower_prefix.starts_with("http://")
        || lower_prefix.starts_with("https://")
        || lower_prefix.starts_with("file:")
    {
        return Err(format!(
            "a theme {label} must be a bundled base64 data URI, not an external URL."
        ));
    }
    let Some((header, payload)) = uri.split_once(',') else {
        return Err(format!(
            "a theme {label} must be a base64 image data URI (png, svg+xml, webp, or jpeg)."
        ));
    };
    let mime = match header {
        "data:image/svg+xml;base64" => "image/svg+xml",
        "data:image/png;base64" => "image/png",
        "data:image/webp;base64" => "image/webp",
        "data:image/jpeg;base64" => "image/jpeg",
        _ => {
            return Err(format!(
                "unsupported theme {label} media type; use base64 svg+xml, png, webp, or jpeg."
            ));
        }
    };
    let decoded = BASE64
        .decode(payload)
        .map_err(|_| format!("theme {label} base64 payload could not be decoded."))?;
    if decoded.is_empty() {
        return Err(format!("theme {label} is empty."));
    }
    if decoded.len() > max_bytes {
        return Err(format!(
            "theme {label} is larger than {} KiB.",
            max_bytes / 1024
        ));
    }
    match mime {
        "image/png" => {
            if !decoded.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
                return Err(format!("theme {label} is not a valid PNG image."));
            }
        }
        "image/jpeg" => {
            if !decoded.starts_with(&[0xff, 0xd8, 0xff]) {
                return Err(format!("theme {label} is not a valid JPEG image."));
            }
        }
        "image/webp" => {
            if decoded.len() < 12 || &decoded[0..4] != b"RIFF" || &decoded[8..12] != b"WEBP" {
                return Err(format!("theme {label} is not a valid WebP image."));
            }
        }
        "image/svg+xml" => {
            let text = std::str::from_utf8(&decoded)
                .map_err(|_| format!("SVG theme {label} must be valid UTF-8."))?;
            validate_safe_svg(text, label)?;
        }
        _ => {}
    }
    Ok(())
}

/// Structural SVG sanitizer (`FR-THEME-003`, `NFR-THEME-001`): rejects active
/// elements, XML processing directives/entities, event handlers with arbitrary
/// whitespace, and non-fragment external references.
fn validate_safe_svg(text: &str, label: &str) -> Result<(), String> {
    let lower = text.to_ascii_lowercase();
    if !lower.contains("<svg") || !lower.contains("</svg>") {
        return Err(format!("SVG theme {label} must contain an <svg> element."));
    }
    for forbidden in [
        "<!doctype",
        "<!entity",
        "<?xml-stylesheet",
        "&#",
        "javascript:",
        "vbscript:",
        "data:",
        "@import",
        "expression(",
    ] {
        if lower.contains(forbidden) {
            return Err(format!(
                "SVG theme {label} contains disallowed active or external content (`{forbidden}`)."
            ));
        }
    }

    // Check every tag name (stripping optional XML namespace prefixes like `svg:script`).
    let mut rest = lower.as_str();
    while let Some(pos) = rest.find('<') {
        rest = &rest[pos + 1..];
        let tag_raw = rest.trim_start();
        if tag_raw.starts_with('!') || tag_raw.starts_with('?') {
            continue;
        }
        let after_slash = tag_raw.strip_prefix('/').unwrap_or(tag_raw);
        let name_end = after_slash
            .find(|c: char| c.is_ascii_whitespace() || matches!(c, '>' | '/'))
            .unwrap_or(after_slash.len());
        let full_name = &after_slash[..name_end];
        let local_name = full_name.rsplit(':').next().unwrap_or(full_name);
        if matches!(
            local_name,
            "script"
                | "foreignobject"
                | "iframe"
                | "object"
                | "embed"
                | "style"
                | "animate"
                | "animatetransform"
                | "animatemotion"
                | "set"
                | "handler"
                | "audio"
                | "video"
                | "a"
        ) {
            return Err(format!(
                "SVG theme {label} cannot contain `<{local_name}>` elements."
            ));
        }
    }

    // Reject any `on*=` event handler attribute (even with spaces around `=`).
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'o'
            && bytes.get(i + 1) == Some(&b'n')
            && (i == 0 || bytes[i - 1].is_ascii_whitespace() || bytes[i - 1] == b'<')
        {
            let mut j = i + 2;
            while j < bytes.len()
                && (bytes[j].is_ascii_lowercase() || bytes[j].is_ascii_digit() || bytes[j] == b'-')
            {
                j += 1;
            }
            if j > i + 2 {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if bytes.get(j) == Some(&b'=') {
                    return Err(format!(
                        "SVG theme {label} cannot contain inline event handler attributes."
                    ));
                }
            }
        }
    }

    // Require every `url(...)` inside SVG to target only a local `#id` fragment.
    let mut scan = lower.as_str();
    while let Some(pos) = scan.find("url(") {
        let after = &scan[pos + 4..];
        let Some(end) = after.find(')') else {
            return Err(format!("SVG theme {label} has malformed url()."));
        };
        let target = after[..end]
            .trim()
            .trim_matches(|c| c == '"' || c == '\'')
            .trim();
        if !target.starts_with('#') {
            return Err(format!(
                "SVG theme {label} url() must reference only a local #fragment."
            ));
        }
        scan = &after[end + 1..];
    }

    // Reject any `href` or `xlink:href` pointing outside local `#fragment`.
    let mut href_scan = lower.as_str();
    while let Some(pos) = href_scan.find("href") {
        let before_ok = pos == 0
            || href_scan.as_bytes()[pos - 1].is_ascii_whitespace()
            || href_scan.as_bytes()[pos - 1] == b':';
        let after = href_scan[pos + 4..].trim_start();
        if before_ok && let Some(after_eq) = after.strip_prefix('=') {
            let val_start = after_eq.trim_start();
            let val = if let Some(q) = val_start.strip_prefix('"') {
                q.split('"').next().unwrap_or("")
            } else if let Some(q) = val_start.strip_prefix('\'') {
                q.split('\'').next().unwrap_or("")
            } else {
                val_start.split_whitespace().next().unwrap_or("")
            };
            if !val.trim().starts_with('#') {
                return Err(format!(
                    "SVG theme {label} href must reference only a local #fragment."
                ));
            }
        }
        href_scan = &href_scan[pos + 4..];
    }

    // Reject stray http://, https://, or // URLs outside exact SVG/XLink XML namespaces.
    let without_ns = lower
        .replace("http://www.w3.org/2000/svg", "")
        .replace("http://www.w3.org/1999/xlink", "");
    if without_ns.contains("http://")
        || without_ns.contains("https://")
        || without_ns.contains("//")
    {
        return Err(format!("SVG theme {label} cannot contain external URLs."));
    }

    Ok(())
}

fn split_top_level(input: &str, sep: char) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut depth = 0_usize;
    let mut start = 0_usize;
    for (idx, ch) in input.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            c if c == sep && depth == 0 => {
                parts.push(&input[start..idx]);
                start = idx + c.len_utf8();
            }
            _ => {}
        }
    }
    parts.push(&input[start..]);
    parts
}

fn split_whitespace_outside_parens(input: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut depth = 0_usize;
    let mut start: Option<usize> = None;
    for (idx, ch) in input.char_indices() {
        match ch {
            '(' => {
                if start.is_none() {
                    start = Some(idx);
                }
                depth += 1;
            }
            ')' => depth = depth.saturating_sub(1),
            c if c.is_ascii_whitespace() && depth == 0 => {
                if let Some(s) = start.take() {
                    parts.push(&input[s..idx]);
                }
            }
            _ => {
                if start.is_none() {
                    start = Some(idx);
                }
            }
        }
    }
    if let Some(s) = start {
        parts.push(&input[s..]);
    }
    parts
}
