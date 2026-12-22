use std::collections::BTreeMap;

use planrs_themes::{
    Rgba, ThemeManifest, ThemeScheme, accent_tokens_for_hue, audit_theme_contrast,
    compile_theme_css, create_starter_custom_theme, default_dark_tokens, default_light_tokens,
    default_theme_manifest, has_custom_default_options, parse_hue_option_value, parse_rgba,
    parse_theme_manifest_json, pick_readable_foreground, resolve_color_token,
    resolve_default_preview, resolve_effective_scheme, resolve_opaque_theme_color_hex,
    resolve_static_color_mix_tokens, resolve_theme_tokens, resolve_widget_theme_colors,
    tokens::validate_color, validate_manifest_value, validate_token_value,
};
use serde_json::Value;
use wasm_bindgen::prelude::*;

use crate::js_error;

fn parse_scheme(scheme: &str) -> Result<ThemeScheme, JsValue> {
    match scheme {
        "light" => Ok(ThemeScheme::Light),
        "dark" => Ok(ThemeScheme::Dark),
        other => Err(JsValue::from_str(&format!("invalid theme scheme: {other}"))),
    }
}

fn parse_options(options_json: Option<&str>) -> Result<BTreeMap<String, Value>, JsValue> {
    match options_json {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "null" => {
            serde_json::from_str(raw).map_err(js_error)
        }
        _ => Ok(BTreeMap::new()),
    }
}

#[wasm_bindgen(js_name = defaultThemeManifest)]
pub fn default_theme_manifest_wasm() -> Result<String, JsValue> {
    serde_json::to_string(&default_theme_manifest()).map_err(js_error)
}

#[wasm_bindgen(js_name = defaultThemeTokens)]
pub fn default_theme_tokens_wasm(scheme: &str) -> Result<String, JsValue> {
    let tokens = match parse_scheme(scheme)? {
        ThemeScheme::Light => default_light_tokens(),
        ThemeScheme::Dark => default_dark_tokens(),
    };
    serde_json::to_string(&tokens).map_err(js_error)
}

#[wasm_bindgen(js_name = validateThemeTokenValue)]
#[must_use]
pub fn validate_theme_token_value_wasm(name: &str, value: &str) -> Option<String> {
    validate_token_value(name, value).err()
}

#[wasm_bindgen(js_name = validateThemeColor)]
#[must_use]
pub fn validate_theme_color_wasm(value: &str) -> Option<String> {
    validate_color(value).err()
}

#[wasm_bindgen(js_name = parseHueOptionValue)]
#[must_use]
pub fn parse_hue_option_value_wasm(raw: &str) -> Option<u16> {
    parse_hue_option_value(raw)
}

#[wasm_bindgen(js_name = validateThemeManifest)]
pub fn validate_theme_manifest_wasm(manifest_json: &str) -> Result<String, JsValue> {
    let value: Value = serde_json::from_str(manifest_json).map_err(js_error)?;
    serde_json::to_string(&validate_manifest_value(&value)).map_err(js_error)
}

#[wasm_bindgen(js_name = extractThemePreview)]
pub fn extract_theme_preview_wasm(manifest_json: &str) -> Result<String, JsValue> {
    let manifest: ThemeManifest = serde_json::from_str(manifest_json).map_err(js_error)?;
    serde_json::to_string(&manifest.preview()).map_err(js_error)
}

#[wasm_bindgen(js_name = parseThemeManifestJson)]
pub fn parse_theme_manifest_json_wasm(raw: &str) -> Result<String, JsValue> {
    serde_json::to_string(&parse_theme_manifest_json(raw)).map_err(js_error)
}

#[wasm_bindgen(js_name = parseRgba)]
pub fn parse_rgba_wasm(raw: &str) -> Result<String, JsValue> {
    serde_json::to_string(&parse_rgba(raw)).map_err(js_error)
}

#[wasm_bindgen(js_name = contrastRatio)]
pub fn contrast_ratio_wasm(a_json: &str, b_json: &str) -> Result<f64, JsValue> {
    let a: Rgba = serde_json::from_str(a_json).map_err(js_error)?;
    let b: Rgba = serde_json::from_str(b_json).map_err(js_error)?;
    Ok(a.contrast_ratio(b))
}

#[wasm_bindgen(js_name = pickReadableForeground)]
#[must_use]
pub fn pick_readable_foreground_wasm(background_color: &str) -> String {
    pick_readable_foreground(background_color)
}

#[wasm_bindgen(js_name = resolveThemeColor)]
pub fn resolve_theme_color_wasm(
    tokens_json: &str,
    scheme: &str,
    name: &str,
) -> Result<String, JsValue> {
    let tokens: BTreeMap<String, String> = serde_json::from_str(tokens_json).map_err(js_error)?;
    let resolved = resolve_color_token(&tokens, parse_scheme(scheme)?, name);
    serde_json::to_string(&resolved).map_err(js_error)
}

#[wasm_bindgen(js_name = resolveOpaqueThemeColorHex)]
pub fn resolve_opaque_theme_color_hex_wasm(
    tokens_json: &str,
    scheme: &str,
    preferred_keys_json: &str,
    backdrop_keys_json: &str,
    fallback_hex: &str,
) -> Result<String, JsValue> {
    let tokens: BTreeMap<String, String> = serde_json::from_str(tokens_json).map_err(js_error)?;
    let preferred: Vec<String> = serde_json::from_str(preferred_keys_json).map_err(js_error)?;
    let backdrop: Vec<String> = serde_json::from_str(backdrop_keys_json).map_err(js_error)?;
    let pref_refs: Vec<&str> = preferred.iter().map(String::as_str).collect();
    let back_refs: Vec<&str> = backdrop.iter().map(String::as_str).collect();
    Ok(resolve_opaque_theme_color_hex(
        &tokens,
        parse_scheme(scheme)?,
        &pref_refs,
        &back_refs,
        fallback_hex,
    ))
}

#[wasm_bindgen(js_name = resolveStaticColorMixTokens)]
pub fn resolve_static_color_mix_tokens_wasm(
    tokens_json: &str,
    scheme: &str,
) -> Result<String, JsValue> {
    let tokens: BTreeMap<String, String> = serde_json::from_str(tokens_json).map_err(js_error)?;
    let resolved = resolve_static_color_mix_tokens(&tokens, parse_scheme(scheme)?);
    serde_json::to_string(&resolved).map_err(js_error)
}

#[wasm_bindgen(js_name = auditThemeContrast)]
pub fn audit_theme_contrast_wasm(manifest_json: &str) -> Result<String, JsValue> {
    let manifest: ThemeManifest = serde_json::from_str(manifest_json).map_err(js_error)?;
    serde_json::to_string(&audit_theme_contrast(&manifest)).map_err(js_error)
}

#[wasm_bindgen(js_name = accentTokensForHue)]
pub fn accent_tokens_for_hue_wasm(hue_deg: f64, scheme: &str) -> Result<String, JsValue> {
    let tokens = accent_tokens_for_hue(hue_deg, parse_scheme(scheme)?);
    serde_json::to_string(&tokens).map_err(js_error)
}

#[wasm_bindgen(js_name = resolveEffectiveScheme)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands an optional string over by value"
)]
pub fn resolve_effective_scheme_wasm(
    manifest_json: Option<String>,
    user_resolved_scheme: &str,
) -> Result<String, JsValue> {
    let manifest: Option<ThemeManifest> = match manifest_json.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "null" => {
            Some(serde_json::from_str(raw).map_err(js_error)?)
        }
        _ => None,
    };
    let effective =
        resolve_effective_scheme(manifest.as_ref(), parse_scheme(user_resolved_scheme)?);
    Ok(match effective {
        ThemeScheme::Light => "light".to_owned(),
        ThemeScheme::Dark => "dark".to_owned(),
    })
}

#[wasm_bindgen(js_name = resolveThemeTokens)]
pub fn resolve_theme_tokens_wasm(
    manifest_json: &str,
    scheme: &str,
    options_json: &str,
    options_only: bool,
) -> Result<String, JsValue> {
    let manifest: ThemeManifest = serde_json::from_str(manifest_json).map_err(js_error)?;
    let options = parse_options(Some(options_json))?;
    let resolved = resolve_theme_tokens(&manifest, parse_scheme(scheme)?, &options, options_only);
    serde_json::to_string(&resolved).map_err(js_error)
}

#[wasm_bindgen(js_name = compileThemeCss)]
pub fn compile_theme_css_wasm(
    manifest_json: &str,
    user_resolved_scheme: &str,
    options_json: &str,
    options_only: Option<bool>,
) -> Result<String, JsValue> {
    let manifest: ThemeManifest = serde_json::from_str(manifest_json).map_err(js_error)?;
    let options = parse_options(Some(options_json))?;
    let compiled = compile_theme_css(
        &manifest,
        parse_scheme(user_resolved_scheme)?,
        &options,
        options_only,
    );
    serde_json::to_string(&compiled).map_err(js_error)
}

#[wasm_bindgen(js_name = resolveWidgetThemeColors)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands an optional string over by value"
)]
pub fn resolve_widget_theme_colors_wasm(
    manifest_json: Option<String>,
    scheme: &str,
    options_json: &str,
) -> Result<String, JsValue> {
    let manifest: Option<ThemeManifest> = match manifest_json.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "null" => {
            Some(serde_json::from_str(raw).map_err(js_error)?)
        }
        _ => None,
    };
    let options = parse_options(Some(options_json))?;
    let colors = resolve_widget_theme_colors(manifest.as_ref(), parse_scheme(scheme)?, &options);
    serde_json::to_string(&colors).map_err(js_error)
}

#[wasm_bindgen(js_name = hasCustomDefaultOptions)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands an optional string over by value"
)]
pub fn has_custom_default_options_wasm(options_json: Option<String>) -> Result<bool, JsValue> {
    let options = match options_json.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "null" => {
            Some(serde_json::from_str::<BTreeMap<String, Value>>(raw).map_err(js_error)?)
        }
        _ => None,
    };
    Ok(has_custom_default_options(options.as_ref()))
}

#[wasm_bindgen(js_name = resolveDefaultPreview)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands an optional string over by value"
)]
pub fn resolve_default_preview_wasm(options_json: Option<String>) -> Result<String, JsValue> {
    let options = match options_json.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "null" => {
            Some(serde_json::from_str::<BTreeMap<String, Value>>(raw).map_err(js_error)?)
        }
        _ => None,
    };
    serde_json::to_string(&resolve_default_preview(options.as_ref())).map_err(js_error)
}

#[wasm_bindgen(js_name = createStarterCustomTheme)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands optional strings over by value"
)]
pub fn create_starter_custom_theme_wasm(
    base_json: Option<String>,
    default_options_json: Option<String>,
) -> Result<String, JsValue> {
    let base: Option<ThemeManifest> = match base_json.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "null" => {
            Some(serde_json::from_str(raw).map_err(js_error)?)
        }
        _ => None,
    };
    let options = match default_options_json.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "null" => {
            Some(serde_json::from_str::<BTreeMap<String, Value>>(raw).map_err(js_error)?)
        }
        _ => None,
    };
    serde_json::to_string(&create_starter_custom_theme(
        base.as_ref(),
        options.as_ref(),
    ))
    .map_err(js_error)
}
