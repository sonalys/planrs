use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::manifest::{ThemeManifest, ThemeScheme};
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContrastLevel {
    Pass,
    Warning,
    Fail,
}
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
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContrastReport {
    pub passed: bool,
    pub issues: Vec<ContrastIssue>,
}
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rgba {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    pub a: f64,
}

impl Rgba {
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
    #[must_use]
    pub fn contrast_ratio(self, other: Self) -> f64 {
        let l1 = self.relative_luminance();
        let l2 = other.relative_luminance();
        let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
        (hi + 0.05) / (lo + 0.05)
    }
}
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
#[must_use]
pub fn pick_readable_foreground(background_color: &str) -> String {
    let Some(parsed) = parse_rgba(background_color) else {
        return "#ffffff".to_owned();
    };
    let white = Rgba {
        r: 1.0,
        g: 1.0,
        b: 1.0,
        a: 1.0,
    };
    let dark = Rgba {
        r: 0.06,
        g: 0.09,
        b: 0.16,
        a: 1.0,
    };
    let opaque = if parsed.a < 1.0 {
        parsed.over(white)
    } else {
        parsed
    };
    if white.contrast_ratio(opaque) >= dark.contrast_ratio(opaque) {
        "#ffffff".to_owned()
    } else {
        "#0f172a".to_owned()
    }
}

fn srgb_to_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb(c: f64) -> f64 {
    let clamped = c.clamp(0.0, 1.0);
    if clamped <= 0.003_130_8 {
        clamped * 12.92
    } else {
        1.055 * clamped.powf(1.0 / 2.4) - 0.055
    }
}

fn rgba_to_oklab(color: Rgba) -> (f64, f64, f64) {
    let red = srgb_to_linear(color.r);
    let green = srgb_to_linear(color.g);
    let blue = srgb_to_linear(color.b);
    let l_root = (0.412_221_470_8 * red + 0.536_332_536_3 * green + 0.051_445_992_9 * blue).cbrt();
    let m_root = (0.211_903_498_2 * red + 0.680_699_545_1 * green + 0.107_396_956_6 * blue).cbrt();
    let s_root = (0.088_302_461_9 * red + 0.281_718_837_6 * green + 0.629_978_700_5 * blue).cbrt();
    (
        0.210_454_255_3 * l_root + 0.793_617_785 * m_root - 0.004_072_046_8 * s_root,
        1.977_998_495_1 * l_root - 2.428_592_205 * m_root + 0.450_593_709_9 * s_root,
        0.025_904_037_1 * l_root + 0.782_771_766_2 * m_root - 0.808_675_766 * s_root,
    )
}

fn oklab_to_rgba(l_ch: f64, a_ch: f64, b_ch: f64, alpha: f64) -> Rgba {
    let l_ = l_ch + 0.396_337_777_4 * a_ch + 0.215_803_757_3 * b_ch;
    let m_ = l_ch - 0.105_561_345_8 * a_ch - 0.063_854_172_8 * b_ch;
    let s_ = l_ch - 0.089_484_177_5 * a_ch - 1.291_485_548 * b_ch;
    let l = l_ * l_ * l_;
    let m = m_ * m_ * m_;
    let s = s_ * s_ * s_;
    Rgba {
        r: linear_to_srgb(4.076_741_662_1 * l - 3.307_711_591_3 * m + 0.230_969_929_2 * s),
        g: linear_to_srgb(-1.268_438_004_6 * l + 2.609_757_401_1 * m - 0.341_319_396_5 * s),
        b: linear_to_srgb(-0.004_196_086_3 * l - 0.703_418_614_7 * m + 1.707_614_701 * s),
        a: alpha.clamp(0.0, 1.0),
    }
}

pub(crate) fn rgba_to_hex(c: Rgba) -> String {
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "clamped channel in 0..=255 fits in u8"
    )]
    let byte = |v: f64| (v * 255.0).round().clamp(0.0, 255.0) as u8;
    format!("#{:02x}{:02x}{:02x}", byte(c.r), byte(c.g), byte(c.b))
}

fn parse_alpha_token(alpha_raw: Option<&str>) -> Option<f64> {
    let Some(raw) = alpha_raw else {
        return Some(1.0);
    };
    if let Some(pct) = raw.strip_suffix('%') {
        let v = pct.trim().parse::<f64>().ok()?;
        v.is_finite().then(|| (v / 100.0).clamp(0.0, 1.0))
    } else {
        let v = raw.parse::<f64>().ok()?;
        v.is_finite().then(|| v.clamp(0.0, 1.0))
    }
}

fn parse_angle_degrees(token: &str) -> Option<f64> {
    let lower = token.to_ascii_lowercase();
    if let Some(rest) = lower.strip_suffix("deg") {
        let v = rest.parse::<f64>().ok()?;
        return v.is_finite().then_some(v);
    }
    if let Some(rest) = lower.strip_suffix("rad") {
        let v = rest.parse::<f64>().ok()?;
        return v.is_finite().then(|| v * 180.0 / std::f64::consts::PI);
    }
    if let Some(rest) = lower.strip_suffix("grad") {
        let v = rest.parse::<f64>().ok()?;
        return v.is_finite().then_some(v * 0.9);
    }
    if let Some(rest) = lower.strip_suffix("turn") {
        let v = rest.parse::<f64>().ok()?;
        return v.is_finite().then_some(v * 360.0);
    }
    let v = lower.parse::<f64>().ok()?;
    v.is_finite().then_some(v)
}

fn parse_extended_rgba(raw: &str) -> Option<Rgba> {
    if let Some(base) = parse_rgba(raw) {
        return Some(base);
    }
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if let Some(inner) = lower
        .strip_prefix("hsla(")
        .or_else(|| lower.strip_prefix("hsl("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        let (hsl_part, slash_alpha) = match inner.split_once('/') {
            Some((left, right)) => (left.trim(), Some(right.trim())),
            None => (inner.trim(), None),
        };
        let parts: Vec<&str> = if hsl_part.contains(',') {
            hsl_part.split(',').map(str::trim).collect()
        } else {
            hsl_part.split_whitespace().collect()
        };
        if parts.len() < 3 || parts.len() > 4 {
            return None;
        }
        let h_deg = parse_angle_degrees(parts[0])?;
        let s_pct = parts[1].strip_suffix('%')?.parse::<f64>().ok()?;
        let l_pct = parts[2].strip_suffix('%')?.parse::<f64>().ok()?;
        if !s_pct.is_finite() || !l_pct.is_finite() {
            return None;
        }
        let alpha = parse_alpha_token(slash_alpha.or_else(|| parts.get(3).copied()))?;
        let hue = h_deg.rem_euclid(360.0);
        let sat = (s_pct / 100.0).clamp(0.0, 1.0);
        let lig = (l_pct / 100.0).clamp(0.0, 1.0);
        let chroma = (1.0 - (2.0 * lig - 1.0).abs()) * sat;
        let second = chroma * (1.0 - ((hue / 60.0) % 2.0 - 1.0).abs());
        let offset = lig - chroma / 2.0;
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
        return Some(Rgba {
            r: (red + offset).clamp(0.0, 1.0),
            g: (green + offset).clamp(0.0, 1.0),
            b: (blue + offset).clamp(0.0, 1.0),
            a: alpha,
        });
    }

    if let Some(inner) = lower
        .strip_prefix("oklab(")
        .and_then(|rest| rest.strip_suffix(')'))
    {
        let (lab_part, slash_alpha) = match inner.split_once('/') {
            Some((l, r)) => (l.trim(), Some(r.trim())),
            None => (inner.trim(), None),
        };
        let parts: Vec<&str> = lab_part.split_whitespace().collect();
        if parts.len() != 3 {
            return None;
        }
        let l = match parts[0].strip_suffix('%') {
            Some(p) => p.parse::<f64>().ok()? / 100.0,
            None => parts[0].parse::<f64>().ok()?,
        };
        let a_ch = match parts[1].strip_suffix('%') {
            Some(p) => (p.parse::<f64>().ok()? / 100.0) * 0.4,
            None => parts[1].parse::<f64>().ok()?,
        };
        let b_ch = match parts[2].strip_suffix('%') {
            Some(p) => (p.parse::<f64>().ok()? / 100.0) * 0.4,
            None => parts[2].parse::<f64>().ok()?,
        };
        if !l.is_finite() || !a_ch.is_finite() || !b_ch.is_finite() {
            return None;
        }
        let alpha = parse_alpha_token(slash_alpha)?;
        return Some(oklab_to_rgba(l.clamp(0.0, 1.0), a_ch, b_ch, alpha));
    }

    if let Some(inner) = lower
        .strip_prefix("oklch(")
        .and_then(|rest| rest.strip_suffix(')'))
    {
        let (lch_part, slash_alpha) = match inner.split_once('/') {
            Some((l, r)) => (l.trim(), Some(r.trim())),
            None => (inner.trim(), None),
        };
        let parts: Vec<&str> = lch_part.split_whitespace().collect();
        if parts.len() != 3 {
            return None;
        }
        let l = match parts[0].strip_suffix('%') {
            Some(p) => p.parse::<f64>().ok()? / 100.0,
            None => parts[0].parse::<f64>().ok()?,
        };
        let c = match parts[1].strip_suffix('%') {
            Some(p) => (p.parse::<f64>().ok()? / 100.0) * 0.4,
            None => parts[1].parse::<f64>().ok()?,
        };
        let h_deg = parse_angle_degrees(parts[2])?;
        if !l.is_finite() || !c.is_finite() {
            return None;
        }
        let alpha = parse_alpha_token(slash_alpha)?;
        let rad = h_deg.to_radians();
        return Some(oklab_to_rgba(
            l.clamp(0.0, 1.0),
            c * rad.cos(),
            c * rad.sin(),
            alpha,
        ));
    }

    None
}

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
    scheme: Option<ThemeScheme>,
    allow_extended: bool,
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
        if let Some(resolved) =
            resolve_color_with(tokens, defaults, target, depth + 1, scheme, allow_extended)
        {
            return Some(resolved);
        }
        if let Some(fallback) = parts.get(1) {
            return resolve_color_expr(
                fallback,
                tokens,
                defaults,
                depth + 1,
                scheme,
                allow_extended,
            );
        }
        return None;
    }
    let lower_ld = trimmed.get(..11).map(str::to_ascii_lowercase);
    if allow_extended
        && let Some(active_scheme) = scheme
        && lower_ld.as_deref() == Some("light-dark(")
        && let Some(inner) = trimmed.strip_suffix(')').map(|s| &s[11..])
    {
        let parts = split_top_level_commas(inner)?;
        if parts.len() != 2 {
            return None;
        }
        let picked = match active_scheme {
            ThemeScheme::Dark => parts[1],
            ThemeScheme::Light => parts[0],
        };
        return resolve_color_expr(picked, tokens, defaults, depth + 1, scheme, allow_extended);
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
        if space.len() < 2 || space[0] != "in" {
            return None;
        }
        let (c1_expr, p1_opt) = parse_mix_component(parts[1])?;
        let (c2_expr, p2_opt) = parse_mix_component(parts[2])?;
        let c1 = resolve_color_expr(c1_expr, tokens, defaults, depth + 1, scheme, allow_extended)?;
        let c2 = resolve_color_expr(c2_expr, tokens, defaults, depth + 1, scheme, allow_extended)?;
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
        if space[1] == "srgb" && space.len() == 2 {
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
        if space[1] == "oklab" && space.len() == 2 {
            let (l1, a1, b1) = rgba_to_oklab(c1);
            let (l2, a2, b2) = rgba_to_oklab(c2);
            return Some(oklab_to_rgba(
                l1 * w1 + l2 * w2,
                a1 * w1 + a2 * w2,
                b1 * w1 + b2 * w2,
                (c1.a * w1 + c2.a * w2) * alpha_mult,
            ));
        }
        if allow_extended && space[1] == "oklch" {
            let (l1, a1, b1) = rgba_to_oklab(c1);
            let (l2, a2, b2) = rgba_to_oklab(c2);
            let ch1 = a1.hypot(b1);
            let ch2 = a2.hypot(b2);
            let h1 = b1.atan2(a1).to_degrees();
            let h2 = b2.atan2(a2).to_degrees();
            let l_out = l1 * w1 + l2 * w2;
            let c_out = ch1 * w1 + ch2 * w2;
            let h_out = if ch1 < 1e-6 {
                h2
            } else if ch2 >= 1e-6 {
                let mut diff = h2 - h1;
                if diff > 180.0 {
                    diff -= 360.0;
                } else if diff < -180.0 {
                    diff += 360.0;
                }
                h1 + diff * w2
            } else {
                h1
            };
            let rad = h_out.to_radians();
            return Some(oklab_to_rgba(
                l_out,
                c_out * rad.cos(),
                c_out * rad.sin(),
                (c1.a * w1 + c2.a * w2) * alpha_mult,
            ));
        }
        return None;
    }
    if allow_extended {
        parse_extended_rgba(trimmed)
    } else {
        parse_rgba(trimmed)
    }
}

fn resolve_color_with(
    tokens: &BTreeMap<String, String>,
    defaults: &BTreeMap<&'static str, &'static str>,
    name: &str,
    depth: usize,
    scheme: Option<ThemeScheme>,
    allow_extended: bool,
) -> Option<Rgba> {
    if depth > 8 {
        return None;
    }
    let raw = tokens
        .get(name)
        .map(String::as_str)
        .or_else(|| defaults.get(name).copied())?;
    resolve_color_expr(raw, tokens, defaults, depth, scheme, allow_extended)
}

fn resolve_color(
    tokens: &BTreeMap<String, String>,
    defaults: &BTreeMap<&'static str, &'static str>,
    name: &str,
    depth: usize,
) -> Option<Rgba> {
    resolve_color_with(tokens, defaults, name, depth, None, false)
}
#[must_use]
pub fn resolve_color_token(
    tokens: &BTreeMap<String, String>,
    scheme: ThemeScheme,
    name: &str,
) -> Option<Rgba> {
    let defaults = default_tokens(scheme);
    resolve_color(tokens, &defaults, name, 0)
}
#[must_use]
pub fn resolve_opaque_theme_color_hex(
    tokens: &BTreeMap<String, String>,
    scheme: ThemeScheme,
    preferred_keys: &[&str],
    backdrop_keys: &[&str],
    fallback_hex: &str,
) -> String {
    let defaults = default_tokens(scheme);
    let mut candidate = None;
    for &key in preferred_keys {
        if !tokens.contains_key(key) {
            continue;
        }
        if let Some(resolved) = resolve_color_with(tokens, &defaults, key, 0, Some(scheme), true) {
            candidate = Some(resolved);
            break;
        }
    }
    let Some(candidate) = candidate else {
        return fallback_hex.to_owned();
    };
    if candidate.a >= 0.999 {
        return rgba_to_hex(candidate);
    }
    let fallback_rgba = parse_rgba(fallback_hex).unwrap_or(match scheme {
        ThemeScheme::Dark => Rgba {
            r: 37.0 / 255.0,
            g: 37.0 / 255.0,
            b: 37.0 / 255.0,
            a: 1.0,
        },
        ThemeScheme::Light => Rgba {
            r: 1.0,
            g: 1.0,
            b: 1.0,
            a: 1.0,
        },
    });
    let mut backdrop = fallback_rgba;
    for &key in backdrop_keys {
        if let Some(resolved) = resolve_color_with(tokens, &defaults, key, 0, Some(scheme), true) {
            backdrop = if resolved.a >= 0.999 {
                resolved
            } else {
                resolved.over(fallback_rgba)
            };
            break;
        }
    }
    rgba_to_hex(candidate.over(backdrop))
}
#[must_use]
pub fn resolve_static_color_mix_tokens(
    tokens: &BTreeMap<String, String>,
    scheme: ThemeScheme,
) -> BTreeMap<String, String> {
    let defaults = default_tokens(scheme);
    let mut out = tokens.clone();
    for (key, value) in tokens {
        if !value
            .trim()
            .get(..10)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("color-mix("))
        {
            continue;
        }
        if let Some(resolved) = resolve_color_expr(value, tokens, &defaults, 0, None, false)
            && resolved.a >= 0.999
        {
            out.insert(key.clone(), rgba_to_hex(resolved));
        }
    }
    out
}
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
