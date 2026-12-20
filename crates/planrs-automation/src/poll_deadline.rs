use chrono::{NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat};
use serde_json::{Map, Value};
pub const MAX_POLL_DEADLINE_PROPERTY_LEN: usize = 256;
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollDeadlineSource {
    Static(i64),
    Ref {
        document_id: String,
        property: String,
    },
    None,
}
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
#[must_use]
pub fn parse_poll_deadline_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let date = parse_iso_date(&bytes[0..10])?;
    if bytes.len() == 10 {
        let next_day = date.succ_opt()?;
        let dt = next_day.and_hms_opt(0, 0, 0)?.and_utc();
        return Some(dt.timestamp_millis());
    }
    if !matches!(bytes[10], b'T' | b't' | b' ') {
        return None;
    }
    let rest = &bytes[11..];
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
#[must_use]
pub fn format_poll_deadline_utc(ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}
#[must_use]
pub fn parse_poll_deadline_source(poll_config: &Value) -> (PollDeadlineSource, bool) {
    let Some(obj) = poll_config.as_object() else {
        return (PollDeadlineSource::None, false);
    };
    let closed = obj.get("closed").and_then(Value::as_bool).unwrap_or(false);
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
#[must_use]
pub fn resolve_poll_deadline_from_properties(
    properties: &Map<String, Value>,
    path: &str,
) -> Option<i64> {
    property_value_at_path(properties, path).and_then(resolve_poll_deadline_from_value)
}
fn is_tag_name_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b':')
}

fn is_attr_name_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || matches!(byte, b'_' | b':')
}

fn is_attr_name_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'.' | b'-')
}

fn skip_ws(bytes: &[u8], mut idx: usize) -> usize {
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    idx
}

fn html_tag_end(bytes: &[u8], start: usize, no_comment_close: &mut bool) -> Option<usize> {
    if bytes.get(start) != Some(&b'<') {
        return None;
    }
    if bytes
        .get(start..)
        .is_some_and(|rest| rest.starts_with(b"<!--"))
    {
        if *no_comment_close {
            return None;
        }
        let mut idx = start + 4;
        while idx + 2 < bytes.len() {
            if &bytes[idx..idx + 3] == b"-->" {
                return Some(idx + 3);
            }
            idx += 1;
        }
        *no_comment_close = true;
        return None;
    }
    let mut idx = start + 1;
    let closing = bytes.get(idx) == Some(&b'/');
    if closing {
        idx += 1;
    }
    if !bytes.get(idx).is_some_and(u8::is_ascii_alphabetic) {
        return None;
    }
    while bytes.get(idx).is_some_and(|b| is_tag_name_char(*b)) {
        idx += 1;
    }
    if closing {
        idx = skip_ws(bytes, idx);
        return (bytes.get(idx) == Some(&b'>')).then_some(idx + 1);
    }
    loop {
        let ws_end = skip_ws(bytes, idx);
        if bytes.get(ws_end) == Some(&b'>') {
            return Some(ws_end + 1);
        }
        if bytes.get(ws_end) == Some(&b'/') && bytes.get(skip_ws(bytes, ws_end + 1)) == Some(&b'>')
        {
            return Some(skip_ws(bytes, ws_end + 1) + 1);
        }
        if ws_end == idx || !bytes.get(ws_end).is_some_and(|b| is_attr_name_start(*b)) {
            return None;
        }
        idx = ws_end + 1;
        while bytes.get(idx).is_some_and(|b| is_attr_name_char(*b)) {
            idx += 1;
        }
        idx = skip_ws(bytes, idx);
        if bytes.get(idx) != Some(&b'=') {
            return None;
        }
        idx = skip_ws(bytes, idx + 1);
        match bytes.get(idx) {
            Some(quote @ (b'"' | b'\'')) => {
                idx += 1;
                while idx < bytes.len() && bytes[idx] != *quote {
                    idx += 1;
                }
                if idx >= bytes.len() {
                    return None;
                }
                idx += 1;
            }
            Some(b) if !b.is_ascii_whitespace() && !matches!(b, b'<' | b'>' | b'=') => {
                while idx < bytes.len()
                    && !bytes[idx].is_ascii_whitespace()
                    && !matches!(bytes[idx], b'<' | b'>' | b'=')
                {
                    idx += 1;
                }
            }
            _ => return None,
        }
    }
}

#[must_use]
pub fn comment_body_plain_text(body: &str) -> String {
    let bytes = body.as_bytes();
    let mut stripped = String::with_capacity(body.len());
    let mut saw_tag = false;
    let mut no_comment_close = false;
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'<'
            && let Some(end) = html_tag_end(bytes, idx, &mut no_comment_close)
        {
            saw_tag = true;
            idx = end;
            continue;
        }
        let ch = body[idx..].chars().next().unwrap_or('\0');
        stripped.push(ch);
        idx += ch.len_utf8();
    }
    if !saw_tag {
        return body.trim().to_owned();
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
