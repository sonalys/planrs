//! Poll deadline parsing, property-reference resolution, and comment plain-text
//! extraction shared between `planrs-automation`, `planrs-crdt`, `planrs-wasm`,
//! and the server scheduler (`DR-0099`, `DR-0102`, `FR-AUTO-300`, `FR-AUTO-306`).

use chrono::{NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat};
use serde_json::{Map, Value};

/// Maximum UTF-8/character length of a `poll.deadlineRef.property` path,
/// matching `MapLocationReference` and `PollBlock` (`DR-0099`, `DR-0102`).
pub const MAX_POLL_DEADLINE_PROPERTY_LEN: usize = 256;

/// Where a poll block's effective deadline comes from (`DR-0099`, `DR-0102`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollDeadlineSource {
    /// A static `poll.deadline` timestamp in UTC milliseconds.
    Static(i64),
    /// A linked property reference `poll.deadlineRef = { $ref, property }`.
    /// Takes strict precedence over `poll.deadline` when valid.
    Ref {
        document_id: String,
        property: String,
    },
    /// No valid deadline configured.
    None,
}

/// Validates a canonical hyphenated UUID string and returns its lowercase form.
#[must_use]
pub fn normalize_uuid(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() != 36 {
        return None;
    }
    let bytes = trimmed.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        let is_hyphen = matches!(idx, 8 | 13 | 18 | 23);
        if is_hyphen {
            if b != b'-' {
                return None;
            }
        } else if !b.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(trimmed.to_ascii_lowercase())
}

fn parse_ascii_u32(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let mut acc: u32 = 0;
    for &b in bytes {
        acc = acc.checked_mul(10)?.checked_add(u32::from(b - b'0'))?;
    }
    Some(acc)
}

fn parse_iso_date(bytes: &[u8]) -> Option<NaiveDate> {
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = i32::try_from(parse_ascii_u32(&bytes[0..4])?).ok()?;
    let month = parse_ascii_u32(&bytes[5..7])?;
    let day = parse_ascii_u32(&bytes[8..10])?;
    NaiveDate::from_ymd_opt(year, month, day)
}

/// Parses a poll deadline string into its exact UTC expiry instant in
/// milliseconds (`DR-0099`, `DR-0102`, `FR-AUTO-306`):
///
/// - **Date-only** (`YYYY-MM-DD`, valid Gregorian date): expires at end of that
///   UTC day, i.e. `(YYYY-MM-DD + 1 day)T00:00:00.000Z`.
/// - **Timezone-aware ISO-8601 / RFC 3339 datetime**
///   (`YYYY-MM-DD[T|t| ]HH:MM[:SS[.frac]](Z|z|[+-]HH:MM)`): expires at that
///   exact UTC millisecond instant (fractional seconds truncated to ms).
/// - **Timezone-naive ISO-8601 datetime** (`YYYY-MM-DD[T|t| ]HH:MM[:SS[.frac]]`):
///   interpreted deterministically as UTC.
/// - Any malformed or invalid calendar date returns `None`.
#[must_use]
pub fn parse_poll_deadline_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let date = parse_iso_date(&bytes[0..10])?;
    if bytes.len() == 10 {
        // Date-only: expires at end of that UTC day = (date + 1 day) 00:00:00.000Z.
        let next_day = date.succ_opt()?;
        let dt = next_day.and_hms_opt(0, 0, 0)?.and_utc();
        return Some(dt.timestamp_millis());
    }
    // Datetime separator: 'T', 't', or ' '.
    if !matches!(bytes[10], b'T' | b't' | b' ') {
        return None;
    }
    let rest = &bytes[11..];
    // Minimum HH:MM = 5 bytes.
    if rest.len() < 5 || rest[2] != b':' {
        return None;
    }
    let hour = parse_ascii_u32(&rest[0..2])?;
    let minute = parse_ascii_u32(&rest[3..5])?;
    let mut pos = 5usize;
    let mut second = 0u32;
    let mut millis = 0u32;
    if pos < rest.len() && rest[pos] == b':' {
        if rest.len() < pos + 3 {
            return None;
        }
        second = parse_ascii_u32(&rest[pos + 1..pos + 3])?;
        pos += 3;
        if pos < rest.len() && rest[pos] == b'.' {
            pos += 1;
            let frac_start = pos;
            while pos < rest.len() && rest[pos].is_ascii_digit() {
                pos += 1;
            }
            let frac = &rest[frac_start..pos];
            if frac.is_empty() || frac.len() > 9 {
                return None;
            }
            // Truncate fractional seconds to whole milliseconds.
            let mut m = 0u32;
            for i in 0..3 {
                m *= 10;
                if let Some(&digit) = frac.get(i) {
                    m += u32::from(digit - b'0');
                }
            }
            millis = m;
        }
    }
    let time = NaiveTime::from_hms_milli_opt(hour, minute, second, millis)?;
    let naive = NaiveDateTime::new(date, time);
    let tz = &rest[pos..];
    let offset_ms: i64 = if tz.is_empty() || tz == b"Z" || tz == b"z" {
        0
    } else if tz.len() == 6 && matches!(tz[0], b'+' | b'-') && tz[3] == b':' {
        let oh = i64::from(parse_ascii_u32(&tz[1..3])?);
        let om = i64::from(parse_ascii_u32(&tz[4..6])?);
        if oh > 23 || om > 59 {
            return None;
        }
        let sign = if tz[0] == b'-' { -1_i64 } else { 1_i64 };
        sign.checked_mul(oh * 3_600_000 + om * 60_000)?
    } else {
        return None;
    };
    naive.and_utc().timestamp_millis().checked_sub(offset_ms)
}

/// Formats a UTC millisecond instant as canonical RFC 3339 / ISO-8601 UTC
/// (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
#[must_use]
pub fn format_poll_deadline_utc(ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}

/// Extracts `(source, closed)` from a poll block's `poll` configuration object
/// (`map:blocks[pollId].poll`), matching `PollBlock` tolerant parsing
/// (`DR-0067`, `DR-0099`, `DR-0102`).
#[must_use]
pub fn parse_poll_deadline_source(poll_config: &Value) -> (PollDeadlineSource, bool) {
    let Some(obj) = poll_config.as_object() else {
        return (PollDeadlineSource::None, false);
    };
    let closed = obj.get("closed").and_then(Value::as_bool).unwrap_or(false);
    // Strict precedence: valid `deadlineRef` wins over static `deadline`.
    if let Some(ref_obj) = obj.get("deadlineRef").and_then(Value::as_object)
        && let Some(raw_ref) = ref_obj.get("$ref").and_then(Value::as_str)
        && let Some(document_id) = normalize_uuid(raw_ref)
        && let Some(raw_prop) = ref_obj.get("property").and_then(Value::as_str)
    {
        let property = raw_prop.trim();
        if !property.is_empty()
            && property.chars().count() <= MAX_POLL_DEADLINE_PROPERTY_LEN
            && !property.chars().any(char::is_control)
        {
            return (
                PollDeadlineSource::Ref {
                    document_id,
                    property: property.to_owned(),
                },
                closed,
            );
        }
    }
    if let Some(raw_deadline) = obj.get("deadline").and_then(Value::as_str)
        && let Some(ms) = parse_poll_deadline_ms(raw_deadline)
    {
        return (PollDeadlineSource::Static(ms), closed);
    }
    (PollDeadlineSource::None, closed)
}

/// Walks a dot-separated property path through a document's projected
/// `properties` map (unwrapping `{ type: "dict", value: { … } }` wrappers at
/// intermediate hops), matching `propertyValueAtPath` in `properties.ts`.
#[must_use]
pub fn property_value_at_path<'a>(
    properties: &'a Map<String, Value>,
    path: &str,
) -> Option<&'a Value> {
    let mut segments = path.split('.').filter(|segment| !segment.is_empty());
    let first = segments.next()?;
    let mut current = properties.get(first)?;
    for segment in segments {
        let container = current.as_object().and_then(|obj| {
            if let Some(kind) = obj.get("type").and_then(Value::as_str)
                && obj.contains_key("value")
                && matches!(
                    kind,
                    "dict"
                        | "date"
                        | "datetime"
                        | "datetime_tz"
                        | "string"
                        | "integer"
                        | "float"
                        | "boolean"
                        | "url"
                        | "color"
                        | "user"
                        | "reference"
                        | "coordinates"
                        | "list"
                )
            {
                if kind == "dict" {
                    obj.get("value").and_then(Value::as_object)
                } else {
                    None
                }
            } else {
                Some(obj)
            }
        })?;
        current = container.get(segment)?;
    }
    Some(current)
}

/// Resolves a poll deadline millisecond instant from a single stored property
/// value (either a typed `{ type, value }` wrapper for `date`/`datetime`/
/// `datetime_tz`/`string`, or a bare string).
#[must_use]
pub fn resolve_poll_deadline_from_value(value: &Value) -> Option<i64> {
    match value {
        Value::String(text) => parse_poll_deadline_ms(text),
        Value::Object(obj) => {
            let kind = obj.get("type").and_then(Value::as_str)?;
            if !matches!(kind, "date" | "datetime" | "datetime_tz" | "string") {
                return None;
            }
            let inner = obj.get("value").and_then(Value::as_str)?;
            parse_poll_deadline_ms(inner)
        }
        _ => None,
    }
}

/// Resolves a poll deadline millisecond instant from a document's projected
/// `properties` map at `path` (supporting dot-separated nested dict paths).
#[must_use]
pub fn resolve_poll_deadline_from_properties(
    properties: &Map<String, Value>,
    path: &str,
) -> Option<i64> {
    property_value_at_path(properties, path).and_then(resolve_poll_deadline_from_value)
}

/// Extracts plain text from either a plain-text or rich-text HTML comment body,
/// matching `commentBodyPlainText` in `web/src/lib/models/page/comments.ts`
/// (`DR-0099`, `FR-AUTO-300`).
#[must_use]
pub fn comment_body_plain_text(body: &str) -> String {
    let looks_like_html = body
        .as_bytes()
        .windows(2)
        .any(|w| w[0] == b'<' && w[1].is_ascii_alphabetic())
        && body.contains('>');
    if !looks_like_html {
        return body.trim().to_owned();
    }
    let mut stripped = String::with_capacity(body.len());
    let mut in_tag = false;
    for ch in body.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => stripped.push(ch),
            _ => {}
        }
    }
    decode_html_entities(&stripped).trim().to_owned()
}

fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        let Some(semi) = rest.find(';') else {
            out.push_str(rest);
            return out;
        };
        let entity = &rest[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some('\u{00a0}'),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => {
                entity[1..].parse::<u32>().ok().and_then(char::from_u32)
            }
            _ => None,
        };
        if let Some(ch) = decoded {
            out.push(ch);
            rest = &rest[semi + 1..];
        } else {
            out.push('&');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}
