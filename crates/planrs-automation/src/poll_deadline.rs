use std::collections::{BTreeMap, BTreeSet};

use chrono::{Datelike, NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
pub const MAX_POLL_DEADLINE_PROPERTY_LEN: usize = 256;
pub const POLL_OPTION_BLOCK_TYPE: &str = "poll_option";
pub const POLL_VOTE_FIELD_PREFIX: &str = "vote:";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollDeadlineReference {
    #[serde(rename = "$ref")]
    pub document_id: String,
    pub property: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollBlockConfig {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiple: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ref: Option<PollDeadlineReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollCalendarDate {
    pub year: i32,
    pub month: u32,
    pub day: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPollDeadline {
    pub ms: i64,
    pub date_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calendar_date: Option<PollCalendarDate>,
    pub iso: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollOptionState {
    pub id: String,
    pub label: String,
    pub voters: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollOptionTotals {
    pub votes: usize,
    pub percent: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollTotals {
    pub total_votes: usize,
    pub unique_voters: usize,
    pub by_option: BTreeMap<String, PollOptionTotals>,
}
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
pub fn parse_poll_deadline(raw: &str) -> Option<ParsedPollDeadline> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let ms = parse_poll_deadline_ms(trimmed)?;
    let iso = format_poll_deadline_utc(ms)?;
    let bytes = trimmed.as_bytes();
    if bytes.len() == 10 {
        let date = parse_iso_date(bytes)?;
        return Some(ParsedPollDeadline {
            ms,
            date_only: true,
            calendar_date: Some(PollCalendarDate {
                year: date.year(),
                month: date.month(),
                day: date.day(),
            }),
            iso,
        });
    }
    Some(ParsedPollDeadline {
        ms,
        date_only: false,
        calendar_date: None,
        iso,
    })
}
#[must_use]
pub fn parse_poll_deadline_reference(raw: &Value) -> Option<PollDeadlineReference> {
    let ref_obj = raw.as_object()?;
    let raw_ref = ref_obj.get("$ref").and_then(Value::as_str)?;
    let document_id = normalize_uuid(raw_ref)?;
    let raw_prop = ref_obj.get("property").and_then(Value::as_str)?;
    let property = raw_prop.trim();
    if property.is_empty()
        || property.chars().count() > MAX_POLL_DEADLINE_PROPERTY_LEN
        || property.chars().any(char::is_control)
    {
        return None;
    }
    Some(PollDeadlineReference {
        document_id,
        property: property.to_owned(),
    })
}
#[must_use]
pub fn parse_poll_config(raw: &Value) -> Option<PollBlockConfig> {
    let obj = raw.as_object()?;
    let question = obj
        .get("question")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let multiple = (obj.get("multiple").and_then(Value::as_bool) == Some(true)).then_some(true);
    let closed = (obj.get("closed").and_then(Value::as_bool) == Some(true)).then_some(true);
    let deadline_ref = obj
        .get("deadlineRef")
        .and_then(parse_poll_deadline_reference);
    let deadline = if deadline_ref.is_none() {
        obj.get("deadline")
            .and_then(Value::as_str)
            .filter(|s| parse_poll_deadline_ms(s).is_some())
            .map(|s| s.trim().to_owned())
    } else {
        None
    };
    Some(PollBlockConfig {
        question,
        multiple,
        deadline,
        deadline_ref,
        closed,
    })
}
#[must_use]
pub fn normalize_poll_option(block: &Map<String, Value>) -> PollOptionState {
    let mut voters = BTreeSet::new();
    for (key, value) in block {
        if value.as_bool() != Some(true) {
            continue;
        }
        if let Some(raw_voter) = key.strip_prefix(POLL_VOTE_FIELD_PREFIX)
            && raw_voter.len() == 36
            && let Some(voter) = normalize_uuid(raw_voter)
        {
            voters.insert(voter);
        }
    }
    PollOptionState {
        id: block
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        label: block
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        voters: voters.into_iter().collect(),
    }
}
#[must_use]
pub fn poll_options_from_blocks(blocks: &[Value]) -> Vec<PollOptionState> {
    let mut options = Vec::new();
    for block in blocks {
        if let Some(obj) = block.as_object()
            && obj.get("type").and_then(Value::as_str) == Some(POLL_OPTION_BLOCK_TYPE)
        {
            options.push(normalize_poll_option(obj));
        }
    }
    options
}
#[must_use]
pub fn effective_poll_deadline(
    poll: &PollBlockConfig,
    resolved_deadline: Option<&str>,
) -> Option<String> {
    if poll.deadline_ref.is_some() {
        return resolved_deadline
            .filter(|value| parse_poll_deadline_ms(value).is_some())
            .map(|value| value.trim().to_owned());
    }
    poll.deadline.clone()
}
#[must_use]
pub fn is_poll_closed(
    poll: &PollBlockConfig,
    now_ms: i64,
    resolved_deadline: Option<&str>,
) -> bool {
    if poll.closed == Some(true) {
        return true;
    }
    if let Some(deadline) = effective_poll_deadline(poll, resolved_deadline)
        && let Some(deadline_ms) = parse_poll_deadline_ms(&deadline)
        && deadline_ms <= now_ms
    {
        return true;
    }
    false
}
#[must_use]
pub fn poll_totals(options: &[PollOptionState]) -> PollTotals {
    let mut total_votes: usize = 0;
    let mut unique = BTreeSet::new();
    for option in options {
        total_votes += option.voters.len();
        for voter in &option.voters {
            unique.insert(voter.as_str());
        }
    }
    let mut by_option = BTreeMap::new();
    for option in options {
        let votes = option.voters.len();
        let percent = if total_votes > 0 {
            let num = (votes as u128) * 200 + (total_votes as u128);
            let den = (total_votes as u128) * 2;
            u32::try_from(num / den).unwrap_or(100)
        } else {
            0
        };
        by_option.insert(option.id.clone(), PollOptionTotals { votes, percent });
    }
    PollTotals {
        total_votes,
        unique_voters: unique.len(),
        by_option,
    }
}
#[must_use]
pub fn parse_poll_deadline_source(poll_config: &Value) -> (PollDeadlineSource, bool) {
    let Some(obj) = poll_config.as_object() else {
        return (PollDeadlineSource::None, false);
    };
    let closed = obj.get("closed").and_then(Value::as_bool).unwrap_or(false);
    if let Some(reference) = obj
        .get("deadlineRef")
        .and_then(parse_poll_deadline_reference)
    {
        return (
            PollDeadlineSource::Ref {
                document_id: reference.document_id,
                property: reference.property,
            },
            closed,
        );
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ALICE: &str = "0190a000-0000-7000-8000-000000000301";
    const BOB: &str = "0190a000-0000-7000-8000-000000000302";
    const CAROL: &str = "0190a000-0000-7000-8000-000000000303";
    const DOC_A: &str = "0190a000-0000-7000-8000-000000000401";

    #[test]
    fn parses_poll_deadlines_and_configs() {
        let parsed = parse_poll_deadline("2026-12-20").unwrap();
        assert!(parsed.date_only);
        assert_eq!(
            parsed.calendar_date,
            Some(PollCalendarDate {
                year: 2026,
                month: 12,
                day: 20,
            })
        );
        assert_eq!(parsed.iso, "2026-12-21T00:00:00.000Z");

        let dt = parse_poll_deadline("2026-12-20T18:00:00+02:00").unwrap();
        assert!(!dt.date_only);
        assert_eq!(dt.calendar_date, None);
        assert_eq!(dt.iso, "2026-12-20T16:00:00.000Z");

        assert!(parse_poll_deadline("2026-02-29").is_none());
        assert_eq!(
            parse_poll_deadline("2024-02-29").unwrap().iso,
            "2024-03-01T00:00:00.000Z"
        );

        assert!(parse_poll_config(&json!(null)).is_none());
        assert!(parse_poll_config(&json!([])).is_none());
        assert_eq!(
            parse_poll_config(&json!({
                "question": "Linked",
                "deadline": "2026-12-20T15:30:00.000Z",
                "deadlineRef": { "$ref": DOC_A, "property": "  due  " }
            })),
            Some(PollBlockConfig {
                question: "Linked".into(),
                multiple: None,
                deadline: None,
                deadline_ref: Some(PollDeadlineReference {
                    document_id: DOC_A.into(),
                    property: "due".into(),
                }),
                closed: None,
            })
        );
    }

    #[test]
    fn normalizes_options_evaluates_closure_and_aggregates_totals() {
        let options = poll_options_from_blocks(&[
            json!({ "id": "c1", "type": "comment", "body": "skip" }),
            json!({
                "id": "opt1",
                "type": "poll_option",
                "label": "Ramen",
                format!("vote:{BOB}"): true,
                format!("vote:{ALICE}"): true,
                format!("vote:{CAROL}"): false,
                "vote:not-a-uuid": true,
            }),
            json!({
                "id": "opt2",
                "type": "poll_option",
                "label": 99,
                format!("vote:{ALICE}"): true,
                format!("vote:{CAROL}"): true,
            }),
        ]);
        assert_eq!(options.len(), 2);
        assert_eq!(options[0].voters, vec![ALICE, BOB]);
        assert_eq!(options[1].label, "");
        assert_eq!(options[1].voters, vec![ALICE, CAROL]);

        let totals = poll_totals(&options);
        assert_eq!(totals.total_votes, 4);
        assert_eq!(totals.unique_voters, 3);
        assert_eq!(
            totals.by_option["opt1"],
            PollOptionTotals {
                votes: 2,
                percent: 50,
            }
        );

        let linked = PollBlockConfig {
            question: "Linked".into(),
            multiple: None,
            deadline: Some("2020-01-01T00:00:00.000Z".into()),
            deadline_ref: Some(PollDeadlineReference {
                document_id: DOC_A.into(),
                property: "due".into(),
            }),
            closed: None,
        };
        let before_end = parse_poll_deadline_ms("2026-12-20T23:59:59.999Z").unwrap();
        let at_end = parse_poll_deadline_ms("2026-12-21T00:00:00.000Z").unwrap();
        assert!(!is_poll_closed(&linked, before_end, Some("2026-12-20")));
        assert!(is_poll_closed(&linked, at_end, Some("2026-12-20")));
        assert!(!is_poll_closed(&linked, at_end, None));
        assert!(!is_poll_closed(&linked, at_end, Some("[Redacted]")));
    }
}
