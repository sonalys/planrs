//! Static WCAG 2.1 contrast auditing for `planrs:theme@1` packages
//! (DR-0105, `FR-THEME-004`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::manifest::{ThemeManifest, ThemeScheme};

/// Severity level for a WCAG contrast check.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContrastLevel {
    Pass,
    Warning,
    Fail,
}

/// One audited foreground/background pair in a theme variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContrastIssue {
    pub scheme: ThemeScheme,
    pub foreground_token: String,
    pub background_token: String,
    pub ratio: f64,
    pub minimum: f64,
    pub level: ContrastLevel,
    pub message: String,
}

/// Aggregate WCAG contrast audit across all declared variants of a theme.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContrastReport {
    pub passed: bool,
    pub issues: Vec<ContrastIssue>,
}

/// Linearized sRGB RGBA color with components in `0.0..=1.0`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    pub a: f64,
}

impl Rgba {
    /// Composites `self` over an opaque `backdrop` color (Porter-Duff `source-over`).
    #[must_use]
    pub fn over(self, backdrop: Self) -> Self {
        let inv = 1.0 - self.a;
        Self {
            r: self.r * self.a + backdrop.r * inv,
            g: self.g * self.a + backdrop.g * inv,
            b: self.b * self.a + backdrop.b * inv,
            a: 1.0,
        }
    }

    /// Relative luminance per WCAG 2.1 §1.4.3.
    #[must_use]
    pub fn relative_luminance(self) -> f64 {
        let lin = |c: f64| {
            if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * lin(self.r) + 0.7152 * lin(self.g) + 0.0722 * lin(self.b)
    }

    /// WCAG 2.1 contrast ratio between two opaque colors (`1.0..=21.0`).
    #[must_use]
    pub fn contrast_ratio(self, other: Self) -> f64 {
        let l1 = self.relative_luminance();
        let l2 = other.relative_luminance();
        let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
        (hi + 0.05) / (lo + 0.05)
    }
}

/// Parses `transparent`, `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, and `rgba(...)`.
#[must_use]
pub fn parse_rgba(raw: &str) -> Option<Rgba> {
    let s = raw.trim();
    if s.eq_ignore_ascii_case("transparent") {
        return Some(Rgba {
            r: 0.0,
            g: 0.0,
            b: 0.0,
            a: 0.0,
        });
    }
    if let Some(hex) = s.strip_prefix('#') {
        return parse_hex(hex);
    }
    let lower = s.to_ascii_lowercase();
    if let Some(inner) = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        return parse_rgb_func(inner);
    }
    None
}

fn parse_hex(hex: &str) -> Option<Rgba> {
    let nib = |c: u8| -> Option<f64> {
        let v = match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            b'A'..=b'F' => c - b'A' + 10,
            _ => return None,
        };
        Some(f64::from(v * 17) / 255.0)
    };
    let byte = |hi: u8, lo: u8| -> Option<f64> {
        let h = match hi {
            b'0'..=b'9' => hi - b'0',
            b'a'..=b'f' => hi - b'a' + 10,
            b'A'..=b'F' => hi - b'A' + 10,
            _ => return None,
        };
        let l = match lo {
            b'0'..=b'9' => lo - b'0',
            b'a'..=b'f' => lo - b'a' + 10,
            b'A'..=b'F' => lo - b'A' + 10,
            _ => return None,
        };
        Some(f64::from((h << 4) | l) / 255.0)
    };
    let b = hex.as_bytes();
    match b.len() {
        3 => Some(Rgba {
            r: nib(b[0])?,
            g: nib(b[1])?,
            b: nib(b[2])?,
            a: 1.0,
        }),
        4 => Some(Rgba {
            r: nib(b[0])?,
            g: nib(b[1])?,
            b: nib(b[2])?,
            a: nib(b[3])?,
        }),
        6 => Some(Rgba {
            r: byte(b[0], b[1])?,
            g: byte(b[2], b[3])?,
            b: byte(b[4], b[5])?,
            a: 1.0,
        }),
        8 => Some(Rgba {
            r: byte(b[0], b[1])?,
            g: byte(b[2], b[3])?,
            b: byte(b[4], b[5])?,
            a: byte(b[6], b[7])?,
        }),
        _ => None,
    }
}

fn parse_rgb_func(inner: &str) -> Option<Rgba> {
    let (rgb_part, alpha_part) = if let Some((l, r)) = inner.split_once('/') {
        (l.trim(), Some(r.trim()))
    } else {
        (inner.trim(), None)
    };
    let parts: Vec<&str> = if rgb_part.contains(',') {
        rgb_part.split(',').map(str::trim).collect()
    } else {
        rgb_part.split_whitespace().collect()
    };
    if parts.len() < 3 || parts.len() > 4 {
        return None;
    }
    let ch = |raw: &str| -> Option<f64> {
        if let Some(pct) = raw.strip_suffix('%') {
            let v = pct.trim().parse::<f64>().ok()?;
            v.is_finite().then(|| (v / 100.0).clamp(0.0, 1.0))
        } else {
            let v = raw.parse::<f64>().ok()?;
            v.is_finite().then(|| (v / 255.0).clamp(0.0, 1.0))
        }
    };
    let alpha_raw = alpha_part.or_else(|| parts.get(3).copied());
    let a = match alpha_raw {
        None => 1.0,
        Some(raw) => {
            if let Some(pct) = raw.strip_suffix('%') {
                let v = pct.trim().parse::<f64>().ok()?;
                if !v.is_finite() {
                    return None;
                }
                (v / 100.0).clamp(0.0, 1.0)
            } else {
                let v = raw.parse::<f64>().ok()?;
                if !v.is_finite() {
                    return None;
                }
                v.clamp(0.0, 1.0)
            }
        }
    };
    Some(Rgba {
        r: ch(parts[0])?,
        g: ch(parts[1])?,
        b: ch(parts[2])?,
        a,
    })
}

/// Built-in default token map for `scheme`, used to fill omitted tokens during
/// contrast verification so partial themes audit accurately against planrs's
/// defaults.
fn default_tokens(scheme: ThemeScheme) -> BTreeMap<&'static str, &'static str> {
    let mut map = BTreeMap::new();
    match scheme {
        ThemeScheme::Light => {
            map.insert("--bg", "#f5f5f2");
            map.insert("--sidebar", "#f7f7f5");
            map.insert("--page", "#ffffff");
            map.insert("--surface", "#fafaf8");
            map.insert("--code", "#efefec");
            map.insert("--text", "#37352f");
            map.insert("--muted", "#676662");
            map.insert("--on-text", "#ffffff");
            map.insert("--accent", "#1a6fc7");
            map.insert("--on-accent", "#ffffff");
            map.insert("--good", "#0f7b4f");
            map.insert("--good-bg", "#e5f5ec");
            map.insert("--warn", "#8c580a");
            map.insert("--warn-bg", "#fdf1d8");
            map.insert("--bad", "#b42318");
            map.insert("--on-bad", "#ffffff");
            map.insert("--bad-bg", "#fde8e7");
        }
        ThemeScheme::Dark => {
            map.insert("--bg", "#171717");
            map.insert("--sidebar", "#1d1d1d");
            map.insert("--page", "#252525");
            map.insert("--surface", "#2b2b29");
            map.insert("--code", "#2f2f2d");
            map.insert("--text", "#e9e9e7");
            map.insert("--muted", "#a1a19e");
            map.insert("--on-text", "#171717");
            map.insert("--accent", "#6ea8ff");
            map.insert("--on-accent", "#0b1f3a");
            map.insert("--good", "#7cd8a7");
            map.insert("--good-bg", "#123226");
            map.insert("--warn", "#f0c374");
            map.insert("--warn-bg", "#35290f");
            map.insert("--bad", "#ff9b91");
            map.insert("--on-bad", "#3a0d08");
            map.insert("--bad-bg", "#3a1511");
        }
    }
    map
}

fn split_top_level_commas(input: &str) -> Option<Vec<&str>> {
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (idx, ch) in input.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth = depth.checked_sub(1)?;
            }
            ',' if depth == 0 => {
                parts.push(input[start..idx].trim());
                start = idx + 1;
            }
            _ => {}
        }
    }
    if depth != 0 {
        return None;
    }
    parts.push(input[start..].trim());
    Some(parts)
}

fn parse_mix_component(arg: &str) -> Option<(&str, Option<f64>)> {
    let trimmed = arg.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Check trailing `<number>%` outside parentheses.
    let mut depth = 0usize;
    let mut last_ws = None;
    for (idx, ch) in trimmed.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.checked_sub(1)?,
            c if c.is_ascii_whitespace() && depth == 0 => last_ws = Some(idx),
            _ => {}
        }
    }
    if let Some(ws) = last_ws {
        let tail = trimmed[ws..].trim();
        if let Some(num) = tail.strip_suffix('%')
            && let Ok(pct) = num.parse::<f64>()
            && pct.is_finite()
            && (0.0..=100.0).contains(&pct)
        {
            return Some((trimmed[..ws].trim(), Some(pct)));
        }
    }
    // Check leading `<number>%` followed by whitespace.
    if let Some(ws) = trimmed.find(char::is_whitespace) {
        let head = trimmed[..ws].trim();
        if let Some(num) = head.strip_suffix('%')
            && let Ok(pct) = num.parse::<f64>()
            && pct.is_finite()
            && (0.0..=100.0).contains(&pct)
        {
            return Some((trimmed[ws..].trim(), Some(pct)));
        }
    }
    Some((trimmed, None))
}

fn resolve_color_expr(
    raw: &str,
    tokens: &BTreeMap<String, String>,
    defaults: &BTreeMap<&'static str, &'static str>,
    depth: usize,
) -> Option<Rgba> {
    if depth > 8 {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(inner) = trimmed
        .strip_prefix("var(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let parts = split_top_level_commas(inner)?;
        let target = parts.first()?.trim();
        if let Some(resolved) = resolve_color(tokens, defaults, target, depth + 1) {
            return Some(resolved);
        }
        if let Some(fallback) = parts.get(1) {
            return resolve_color_expr(fallback, tokens, defaults, depth + 1);
        }
        return None;
    }
    let lower_prefix = trimmed.get(..10).map(str::to_ascii_lowercase);
    if lower_prefix.as_deref() == Some("color-mix(")
        && let Some(inner) = trimmed.strip_suffix(')').map(|s| &s[10..])
    {
        let parts = split_top_level_commas(inner)?;
        if parts.len() != 3 {
            return None;
        }
        let space: Vec<String> = parts[0]
            .split_whitespace()
            .map(str::to_ascii_lowercase)
            .collect();
        if space.len() != 2 || space[0] != "in" || space[1] != "srgb" {
            return None;
        }
        let (c1_expr, p1_opt) = parse_mix_component(parts[1])?;
        let (c2_expr, p2_opt) = parse_mix_component(parts[2])?;
        let c1 = resolve_color_expr(c1_expr, tokens, defaults, depth + 1)?;
        let c2 = resolve_color_expr(c2_expr, tokens, defaults, depth + 1)?;
        let (p1, p2) = match (p1_opt, p2_opt) {
            (None, None) => (50.0, 50.0),
            (Some(a), None) => (a, 100.0 - a),
            (None, Some(b)) => (100.0 - b, b),
            (Some(a), Some(b)) => (a, b),
        };
        let sum = p1 + p2;
        if sum <= 0.0 {
            return None;
        }
        let alpha_mult = if sum < 100.0 { sum / 100.0 } else { 1.0 };
        let w1 = p1 / sum;
        let w2 = p2 / sum;
        let a = c1.a * w1 + c2.a * w2;
        if a <= 0.0 {
            return Some(Rgba {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            });
        }
        return Some(Rgba {
            r: ((c1.r * c1.a * w1 + c2.r * c2.a * w2) / a).clamp(0.0, 1.0),
            g: ((c1.g * c1.a * w1 + c2.g * c2.a * w2) / a).clamp(0.0, 1.0),
            b: ((c1.b * c1.a * w1 + c2.b * c2.a * w2) / a).clamp(0.0, 1.0),
            a: (a * alpha_mult).clamp(0.0, 1.0),
        });
    }
    parse_rgba(trimmed)
}

fn resolve_color(
    tokens: &BTreeMap<String, String>,
    defaults: &BTreeMap<&'static str, &'static str>,
    name: &str,
    depth: usize,
) -> Option<Rgba> {
    if depth > 8 {
        return None;
    }
    let raw = tokens
        .get(name)
        .map(String::as_str)
        .or_else(|| defaults.get(name).copied())?;
    resolve_color_expr(raw, tokens, defaults, depth)
}

/// Resolves a CSS color token (including `var(...)`, `transparent`, and nested
/// `color-mix(in srgb, ...)`) against `tokens` and the built-in `scheme`
/// defaults (`FR-THEME-004`, `FR-THEME-036`).
#[must_use]
pub fn resolve_color_token(
    tokens: &BTreeMap<String, String>,
    scheme: ThemeScheme,
    name: &str,
) -> Option<Rgba> {
    let defaults = default_tokens(scheme);
    resolve_color(tokens, &defaults, name, 0)
}

/// Audits WCAG 2.1 contrast across every variant supported by `manifest`
/// (`FR-THEME-004`).
#[must_use]
pub fn audit_theme_contrast(manifest: &ThemeManifest) -> ContrastReport {
    let mut issues = Vec::new();
    for scheme in manifest.supported_schemes() {
        let empty = BTreeMap::new();
        let variant_tokens = manifest
            .variant(scheme)
            .map_or(&empty, |variant| &variant.tokens);
        audit_variant_tokens(scheme, variant_tokens, &mut issues);
    }
    let passed = !issues
        .iter()
        .any(|issue| issue.level == ContrastLevel::Fail);
    ContrastReport { passed, issues }
}

fn audit_variant_tokens(
    scheme: ThemeScheme,
    tokens: &BTreeMap<String, String>,
    issues: &mut Vec<ContrastIssue>,
) {
    let defaults = default_tokens(scheme);
    let shell_base = resolve_color(tokens, &defaults, "--bg", 0).unwrap_or(match scheme {
        ThemeScheme::Light => Rgba {
            r: 0.96,
            g: 0.96,
            b: 0.95,
            a: 1.0,
        },
        ThemeScheme::Dark => Rgba {
            r: 0.09,
            g: 0.09,
            b: 0.09,
            a: 1.0,
        },
    });

    let pairs: &[(&str, &str, Option<&str>, f64)] = &[
        ("--text", "--page", None, 4.5),
        ("--text", "--main-bg", Some("--main-bg-opaque"), 4.5),
        ("--text", "--sidebar-bg", Some("--sidebar-bg-opaque"), 4.5),
        ("--text", "--card-bg", Some("--card-bg-opaque"), 4.5),
        ("--text", "--popover-bg", Some("--popover-bg-opaque"), 4.5),
        ("--text", "--dialog-bg", Some("--dialog-bg-opaque"), 4.5),
        ("--muted", "--page", None, 4.5),
        ("--muted", "--surface", None, 4.5),
        ("--muted", "--sidebar", None, 4.5),
        ("--on-accent", "--accent", None, 4.5),
        ("--on-bad", "--bad", None, 4.5),
        ("--good", "--good-bg", None, 4.5),
        ("--warn", "--warn-bg", None, 4.5),
        ("--bad", "--bad-bg", None, 4.5),
    ];

    for &(fg_name, bg_name, opaque_name, minimum) in pairs {
        let Some(fg_raw) = resolve_color(tokens, &defaults, fg_name, 0) else {
            if tokens.contains_key(fg_name) {
                issues.push(ContrastIssue {
                    scheme,
                    foreground_token: fg_name.to_owned(),
                    background_token: bg_name.to_owned(),
                    ratio: 0.0,
                    minimum,
                    level: ContrastLevel::Warning,
                    message: format!(
                        "{scheme:?} {fg_name} uses a CSS color syntax that cannot be statically audited for WCAG contrast."
                    ),
                });
            }
            continue;
        };
        let bg_raw = if tokens.contains_key(bg_name) {
            resolve_color(tokens, &defaults, bg_name, 0)
        } else {
            resolve_color(tokens, &defaults, bg_name, 0)
                .or_else(|| opaque_name.and_then(|op| resolve_color(tokens, &defaults, op, 0)))
                .or_else(|| match bg_name {
                    "--main-bg" | "--popover-bg" | "--dialog-bg" => {
                        resolve_color(tokens, &defaults, "--page", 0)
                    }
                    "--sidebar-bg" => resolve_color(tokens, &defaults, "--sidebar", 0),
                    "--card-bg" => resolve_color(tokens, &defaults, "--surface", 0),
                    _ => None,
                })
        };
        let Some(bg_raw) = bg_raw else {
            if tokens.contains_key(bg_name) {
                issues.push(ContrastIssue {
                    scheme,
                    foreground_token: fg_name.to_owned(),
                    background_token: bg_name.to_owned(),
                    ratio: 0.0,
                    minimum,
                    level: ContrastLevel::Warning,
                    message: format!(
                        "{scheme:?} {bg_name} uses a CSS color syntax that cannot be statically audited for WCAG contrast."
                    ),
                });
            }
            continue;
        };
        let bg_opaque = if bg_raw.a < 1.0 {
            let under = opaque_name
                .and_then(|op| resolve_color(tokens, &defaults, op, 0))
                .unwrap_or(shell_base);
            bg_raw.over(under.over(shell_base))
        } else {
            bg_raw
        };
        let fg_opaque = if fg_raw.a < 1.0 {
            fg_raw.over(bg_opaque)
        } else {
            fg_raw
        };
        let ratio = (fg_opaque.contrast_ratio(bg_opaque) * 100.0).round() / 100.0;
        if ratio < minimum {
            issues.push(ContrastIssue {
                scheme,
                foreground_token: fg_name.to_owned(),
                background_token: bg_name.to_owned(),
                ratio,
                minimum,
                level: ContrastLevel::Fail,
                message: format!(
                    "{scheme:?} {fg_name} on {bg_name} contrast is {ratio:.2}:1 (minimum {minimum:.1}:1)."
                ),
            });
        }
    }
}
