use serde_json::{Map, Value};

use crate::dsl::Type;
const PROPERTY_TYPES: [&str; 12] = [
    "string",
    "url",
    "reference",
    "user",
    "integer",
    "float",
    "boolean",
    "date",
    "list",
    "dict",
    "coordinates",
    "color",
];
const TITLE: &str = "title";
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

fn typed(stored: &Value) -> Option<(&str, &Map<String, Value>)> {
    let record = stored.as_object()?;
    let kind = record.get("type")?.as_str()?;
    PROPERTY_TYPES.contains(&kind).then_some((kind, record))
}
#[must_use]
pub(crate) fn script_value(stored: Option<&Value>) -> Value {
    match stored {
        None => Value::Null,
        Some(stored) => typed(stored).map_or_else(
            || match stored {
                Value::Object(entries) => Value::Object(
                    entries
                        .iter()
                        .map(|(key, entry)| (key.clone(), script_value(Some(entry))))
                        .collect(),
                ),
                other => other.clone(),
            },
            |(kind, record)| {
                let value = record.get("value").cloned().unwrap_or(Value::Null);
                let key = match kind {
                    "url" => "href",
                    "reference" => "$ref",
                    "user" => "$user",
                    "dict" => {
                        return match value {
                            Value::Object(entries) => Value::Object(
                                entries
                                    .iter()
                                    .map(|(key, entry)| (key.clone(), script_value(Some(entry))))
                                    .collect(),
                            ),
                            other => other,
                        };
                    }
                    _ => return value,
                };
                match value.get(key) {
                    Some(Value::String(text)) => Value::String(text.clone()),
                    _ => value,
                }
            },
        ),
    }
}
fn entries(stored: &Value) -> Option<&Map<String, Value>> {
    match typed(stored) {
        Some(("dict", record)) => record.get("value")?.as_object(),
        Some(_) => None,
        None => stored.as_object(),
    }
}
#[must_use]
pub(crate) fn value_at<'a>(stored: Option<&'a Value>, path: &[String]) -> Option<&'a Value> {
    path.iter()
        .try_fold(stored?, |value, key| entries(value)?.get(key))
}
pub(crate) fn with_value_at(
    current: Option<&Value>,
    path: &[String],
    entry: Option<Value>,
) -> Result<Option<Value>, String> {
    let Some((key, rest)) = path.split_first() else {
        return Ok(entry);
    };
    if entry.is_none() && value_at(current, path).is_none() {
        return Ok(current.cloned());
    }
    let mut held = match current {
        None => Map::new(),
        Some(current) => entries(current)
            .cloned()
            .ok_or_else(|| format!("holds no dictionary to hold '{key}'"))?,
    };
    match with_value_at(held.get(key), rest, entry)? {
        Some(value) => {
            held.insert(key.clone(), value);
        }
        None => {
            held.remove(key);
        }
    }
    Ok(Some(match current {
        Some(typed_dict @ Value::Object(record)) if typed(typed_dict).is_some() => {
            let mut record = record.clone();
            record.insert("value".into(), Value::Object(held));
            Value::Object(record)
        }
        Some(_) => Value::Object(held),
        None => typed_value("dict", Value::Object(held), None),
    }))
}
fn date_prefix(text: &str) -> Option<&str> {
    if text.len() <= 10
        || !matches!(text.as_bytes().get(10), Some(b'T' | b't'))
        || !is_date(&text[..10])
    {
        return None;
    }
    let rest = &text[11..];
    let valid_suffix = chrono::DateTime::parse_from_rfc3339(text).is_ok()
        || chrono::NaiveTime::parse_from_str(rest, "%H:%M").is_ok()
        || chrono::NaiveTime::parse_from_str(rest, "%H:%M:%S%.f").is_ok()
        || rest
            .strip_suffix(['Z', 'z'])
            .is_some_and(|time| chrono::NaiveTime::parse_from_str(time, "%H:%M").is_ok());
    valid_suffix.then_some(&text[..10])
}
fn coerce_typed_item(item_kind: &str, value: Value) -> Value {
    match (item_kind, value) {
        ("reference", Value::String(id)) if !id.is_empty() => keyed("$ref", id),
        ("user", Value::String(id)) if !id.is_empty() => keyed("$user", id),
        ("date", Value::String(text)) => match date_prefix(&text) {
            Some(day) => Value::String(day.to_owned()),
            None => Value::String(text),
        },
        (_, value) => value,
    }
}
fn coerce_typed_list_item(item_kind: &str, value: Value) -> Value {
    let item = coerce_typed_item(item_kind, value);
    if item_kind == "url" && fits("url", &item) {
        url_value(item)
    } else {
        item
    }
}
fn coerce_typed_list(kind: &str, item_type: Option<&str>, value: Value) -> Value {
    if kind != "list" || value.is_null() {
        return value;
    }
    let Some(item_kind) = item_type else {
        return value;
    };
    if let Value::Array(items) = value {
        let coerced: Vec<Value> = items
            .iter()
            .cloned()
            .map(|item| coerce_typed_list_item(item_kind, item))
            .collect();
        if PROPERTY_TYPES.contains(&item_kind) && !coerced.iter().all(|item| fits(item_kind, item))
        {
            return Value::Array(items);
        }
        return Value::Array(coerced);
    }
    let item = coerce_typed_list_item(item_kind, value);
    if !fits(item_kind, &item) {
        return item;
    }
    Value::Array(vec![item])
}

pub(crate) fn stored_value(
    property: Option<&str>,
    current: Option<&Value>,
    value: Value,
) -> Result<Option<Value>, String> {
    if property == Some(TITLE) {
        return match value {
            Value::String(title) => Ok(Some(Value::String(title))),
            _ => Err("is a page's title: text only".into()),
        };
    }
    if value.is_null() {
        return Ok(None);
    }
    check_integers(&value)?;
    let Some(current) = current else {
        return Ok(Some(typed_value(inferred_type(&value), value, None)));
    };
    let Some((kind, record)) = typed(current) else {
        return Ok(Some(if value.is_string() {
            value
        } else {
            typed_value(inferred_type(&value), value, None)
        }));
    };
    let item_type = record.get("item_type").and_then(Value::as_str);
    let value = coerce_typed_list(kind, item_type, value);
    let value = coerce_typed_item(kind, value);
    let (kind, item_type) = if fits_with_item(kind, item_type, &value) {
        (kind, item_type)
    } else {
        (inferred_type(&value), None)
    };
    let value = if kind == "url" {
        url_value(value)
    } else {
        value
    };
    Ok(Some(typed_value(kind, value, item_type)))
}
pub(crate) fn field_value(
    value_type: Option<crate::ValueType>,
    current: Option<&Value>,
    value: Value,
) -> Result<Value, String> {
    use crate::ValueType as Kind;
    if value.is_null() {
        return Err("is a field of a block, which () cannot remove".into());
    }
    check_integers(&value)?;
    let integer = |value: &Value| value.as_i64().is_some() || value.as_u64().is_some();
    let (fits, kind) = match value_type {
        Some(Kind::Boolean) => (value.is_boolean(), "a boolean"),
        Some(Kind::Integer) => (integer(&value), "a whole number"),
        Some(Kind::Float) => (value.is_number(), "a number"),
        Some(Kind::List) => (value.is_array(), "[]anything"),
        Some(Kind::Dict | Kind::Coordinates) => (value.is_object(), "a dictionary"),
        Some(_) => (value.is_string(), "text"),
        None => match current {
            None | Some(Value::Null) => (true, ""),
            Some(Value::Bool(_)) => (value.is_boolean(), "a boolean"),
            Some(current @ Value::Number(_)) if integer(current) => {
                (integer(&value), "a whole number")
            }
            Some(Value::Number(_)) => (value.is_number(), "a number"),
            Some(Value::String(_)) => (value.is_string(), "text"),
            Some(Value::Array(_)) => (value.is_array(), "[]anything"),
            Some(Value::Object(_)) => (value.is_object(), "a dictionary"),
        },
    };
    if fits {
        Ok(value)
    } else {
        Err(format!("holds {kind}, and {value} is not {kind}"))
    }
}
pub(crate) fn cell_value(
    value_type: Option<crate::ValueType>,
    item_type: Option<crate::ValueType>,
    current: Option<&Value>,
    value: Value,
) -> Result<Option<Value>, String> {
    if value.is_null() {
        return Ok(None);
    }
    check_integers(&value)?;
    let Some(expected) = value_type else {
        return stored_value(None, current, value);
    };
    let kind = expected.as_str();
    let declared_item_type = item_type.map(crate::ValueType::as_str);
    let value = coerce_typed_list(kind, declared_item_type, value);
    let value = coerce_typed_item(kind, value);
    if !fits_with_item(kind, declared_item_type, &value) {
        let ty = Type::of(expected, item_type);
        return Err(format!(
            "holds {}, and {value} is not {}",
            ty.name(),
            ty.name()
        ));
    }
    let value = if kind == "url" {
        url_value(value)
    } else {
        value
    };
    Ok(Some(typed_value(kind, value, declared_item_type)))
}
pub(crate) fn cell_appended_value(
    value_type: Option<crate::ValueType>,
    item_type: Option<crate::ValueType>,
    current: Option<&Value>,
    item: Value,
) -> Result<Value, String> {
    if value_type.is_some_and(|kind| kind != crate::ValueType::List) {
        return Err("holds no list".into());
    }
    if item.is_null() {
        return Err("adds nothing: the value is ()".into());
    }
    check_integers(&item)?;
    let (mut items, stored_item_type) = match current {
        Some(current) => {
            let Some(("list", record)) = typed(current) else {
                return Err("holds no list".into());
            };
            let items = match record.get("value") {
                Some(Value::Array(items)) => items.clone(),
                None | Some(Value::Null) => Vec::new(),
                Some(_) => return Err("holds no list".into()),
            };
            let stored_item_type = record.get("item_type").and_then(Value::as_str);
            (items, stored_item_type)
        }
        None => (Vec::new(), None),
    };
    let kind = stored_item_type.or_else(|| item_type.map(crate::ValueType::as_str));
    let item = match kind {
        Some(kind) => coerce_typed_item(kind, item),
        None => item,
    };
    if let Some(kind) = kind
        && PROPERTY_TYPES.contains(&kind)
        && !fits(kind, &item)
    {
        let item_ty = serde_json::from_value::<crate::ValueType>(Value::String(kind.into()))
            .map_or(Type::Any, |kind| Type::of(kind, None));
        let list = Type::list(Some(item_ty.clone()));
        return Err(format!(
            "holds {}, and {item} is not {}",
            list.name(),
            item_ty.name()
        ));
    }
    let item = if kind == Some("url") {
        url_value(item)
    } else {
        item
    };
    items.push(item);
    Ok(typed_value("list", Value::Array(items), kind))
}
pub(crate) fn reads_as(value_type: Option<crate::ValueType>, value: &Value) -> bool {
    use crate::ValueType as Kind;
    match value_type {
        _ if value.is_null() => true,
        None => true,
        Some(Kind::Boolean) => value.is_boolean(),
        Some(Kind::Integer) => value.as_i64().is_some() || value.as_u64().is_some(),
        Some(Kind::Float) => value.is_number(),
        Some(Kind::List) => value.is_array(),
        Some(Kind::Dict | Kind::Coordinates) => value.is_object(),
        Some(_) => value.is_string(),
    }
}
pub(crate) fn appended_value(current: Option<&Value>, item: Value) -> Result<Value, String> {
    if item.is_null() {
        return Err("adds nothing: the value is ()".into());
    }
    check_integers(&item)?;
    let Some(current) = current else {
        let item_type = item_type_of(&item);
        return Ok(typed_value(
            "list",
            Value::Array(vec![item]),
            Some(item_type),
        ));
    };
    let Some(("list", record)) = typed(current) else {
        return Err("holds no list".into());
    };
    let mut items = match record.get("value") {
        Some(Value::Array(items)) => items.clone(),
        None | Some(Value::Null) => Vec::new(),
        Some(_) => return Err("holds no list".into()),
    };
    let item_type = record.get("item_type").and_then(Value::as_str);
    let item = match item_type {
        Some(kind) => coerce_typed_item(kind, item),
        None => item,
    };
    if let Some(kind) = item_type
        && PROPERTY_TYPES.contains(&kind)
        && !fits(kind, &item)
    {
        let item_type = serde_json::from_value::<crate::ValueType>(Value::String(kind.into()))
            .map_or(Type::Any, |kind| Type::of(kind, None));
        let list = Type::list(Some(item_type.clone()));
        return Err(format!(
            "holds {}, and {item} is not {}",
            list.name(),
            item_type.name()
        ));
    }
    let item = match item_type {
        Some("url") => url_value(item),
        _ => item,
    };
    items.push(item);
    Ok(typed_value("list", Value::Array(items), item_type))
}

fn typed_value(kind: &str, value: Value, item_type: Option<&str>) -> Value {
    let item_type = (kind == "list").then(|| {
        item_type.unwrap_or_else(|| {
            value
                .as_array()
                .map_or("string", |items| inferred_list_item_type(items))
        })
    });
    let mut stored = Map::new();
    stored.insert("type".into(), Value::String(kind.into()));
    stored.insert("value".into(), value);
    if let Some(item_type) = item_type {
        stored.insert("item_type".into(), Value::String(item_type.into()));
    }
    Value::Object(stored)
}
fn inferred_list_item_type(items: &[Value]) -> &'static str {
    let Some((first, rest)) = items.split_first() else {
        return "string";
    };
    let kind = item_type_of(first);
    if rest.iter().all(|item| item_type_of(item) == kind) {
        kind
    } else {
        "string"
    }
}
fn item_type_of(item: &Value) -> &'static str {
    match inferred_type(item) {
        "list" | "dict" => "string",
        kind => kind,
    }
}

fn check_integers(value: &Value) -> Result<(), String> {
    match value {
        Value::Number(number) => match number.as_i64() {
            Some(integer) if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&integer) => {
                Err(format!("{integer} is larger than a document holds exactly"))
            }
            _ if number
                .as_u64()
                .is_some_and(|n| n > MAX_SAFE_INTEGER.unsigned_abs()) =>
            {
                Err(format!("{number} is larger than a document holds exactly"))
            }
            _ => Ok(()),
        },
        Value::Array(items) => items.iter().try_for_each(check_integers),
        Value::Object(entries) => entries.values().try_for_each(check_integers),
        _ => Ok(()),
    }
}
fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
        && chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").is_ok()
}

fn is_color(text: &str) -> bool {
    text == "transparent"
        || text.strip_prefix('#').is_some_and(|hex| {
            matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit())
        })
}

fn valid_port(port: &str) -> bool {
    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok()
}

fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.starts_with('.') || host.contains("..") {
        return false;
    }
    let trimmed = host.strip_suffix('.').unwrap_or(host);
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.chars().any(|c| {
        matches!(
            c,
            '!' | '"'
                | '#'
                | '$'
                | '%'
                | '&'
                | '\''
                | '('
                | ')'
                | '*'
                | '+'
                | ','
                | '/'
                | ':'
                | ';'
                | '<'
                | '='
                | '>'
                | '?'
                | '@'
                | '['
                | '\\'
                | ']'
                | '^'
                | '`'
                | '{'
                | '|'
                | '}'
                | '~'
        )
    }) {
        return false;
    }
    if trimmed
        .split('.')
        .any(|label| label.is_empty() || label.starts_with('-') || label.ends_with('-'))
    {
        return false;
    }
    if trimmed
        .rsplit('.')
        .next()
        .is_some_and(|last| !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()))
    {
        return trimmed.parse::<std::net::Ipv4Addr>().is_ok();
    }
    true
}

pub(crate) fn is_link(text: &str) -> bool {
    if text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some(sep) = text.find("://") else {
        return false;
    };
    let scheme = &text[..sep];
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let rest = &text[sep + 3..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('\\') {
        return false;
    }
    let hostport = if let Some((userinfo, after)) = authority.split_once('@') {
        if userinfo.is_empty() || after.contains('@') {
            return false;
        }
        after
    } else {
        authority
    };
    if hostport.is_empty() {
        return false;
    }
    if let Some(after_open) = hostport.strip_prefix('[') {
        let Some((addr, after_close)) = after_open.split_once(']') else {
            return false;
        };
        if addr.parse::<std::net::Ipv6Addr>().is_err() {
            return false;
        }
        return after_close.is_empty() || after_close.strip_prefix(':').is_some_and(valid_port);
    }
    if hostport.contains(['[', ']']) {
        return false;
    }
    match hostport.rsplit_once(':') {
        Some((host, port)) => !host.contains(':') && valid_port(port) && valid_host(host),
        None => valid_host(hostport),
    }
}
fn fits_with_item(kind: &str, item_type: Option<&str>, value: &Value) -> bool {
    match (kind, value) {
        ("list", Value::Array(items)) => match item_type {
            Some(item_kind) if PROPERTY_TYPES.contains(&item_kind) => {
                items.iter().all(|item| fits(item_kind, item))
            }
            _ => true,
        },
        _ => fits(kind, value),
    }
}
fn fits(kind: &str, value: &Value) -> bool {
    match (kind, value) {
        ("string", Value::String(_))
        | ("float", Value::Number(_))
        | ("boolean", Value::Bool(_))
        | ("list", Value::Array(_))
        | ("dict", Value::Object(_)) => true,
        ("integer", Value::Number(number)) => number.is_i64(),
        ("date", Value::String(text)) => is_date(text),
        ("color", Value::String(text)) => is_color(text),
        ("url", Value::String(text)) => is_link(text),
        ("url", Value::Object(record)) => record
            .get("href")
            .and_then(Value::as_str)
            .is_some_and(is_link),
        ("reference", Value::Object(record)) => record.get("$ref").is_some_and(Value::is_string),
        ("user", Value::Object(record)) => record.get("$user").is_some_and(Value::is_string),
        ("coordinates", Value::Object(record)) => {
            record.get("lat").is_some_and(Value::is_number)
                && record.get("lng").is_some_and(Value::is_number)
        }
        _ => false,
    }
}
fn inferred_type(value: &Value) -> &'static str {
    match value {
        Value::Bool(_) => "boolean",
        Value::Number(number) if number.is_i64() => "integer",
        Value::Number(_) => "float",
        Value::Array(_) => "list",
        Value::Object(record) if record.get("$user").is_some_and(Value::is_string) => "user",
        Value::Object(record) if record.get("$ref").is_some_and(Value::is_string) => "reference",
        Value::Object(record)
            if record
                .get("href")
                .and_then(Value::as_str)
                .is_some_and(is_link) =>
        {
            "url"
        }
        Value::Object(_) => "dict",
        Value::Null | Value::String(_) => "string",
    }
}

fn keyed(key: &str, text: String) -> Value {
    let mut object = Map::new();
    object.insert(key.into(), Value::String(text));
    Value::Object(object)
}
fn url_value(value: Value) -> Value {
    match value {
        Value::String(href) => {
            let mut link = Map::new();
            link.insert("href".into(), Value::String(href));
            Value::Object(link)
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_script_reads_the_bare_value() {
        assert_eq!(
            script_value(Some(&json!({ "type": "integer", "value": 7 }))),
            json!(7)
        );
        assert_eq!(
            script_value(Some(&json!("Plain title"))),
            json!("Plain title")
        );
        assert_eq!(script_value(None), Value::Null);
        assert_eq!(
            script_value(Some(&json!({ "type": "nonsense", "value": 1 }))),
            json!({ "type": "nonsense", "value": 1 })
        );
    }
    #[test]
    fn a_blocks_field_keeps_its_kind() {
        use crate::ValueType;
        let ok = |kind, current: Option<Value>, value: Value| {
            field_value(kind, current.as_ref(), value.clone()) == Ok(value)
        };
        assert!(ok(Some(ValueType::Boolean), None, json!(true)));
        assert!(ok(Some(ValueType::Integer), Some(json!("x")), json!(2)));
        assert!(ok(Some(ValueType::Float), None, json!(2.5)));
        assert!(ok(Some(ValueType::String), None, json!("<p>Hi</p>")));
        assert!(ok(None, Some(json!(1)), json!(2)));
        assert!(ok(None, Some(json!(1.5)), json!(2)));
        assert!(ok(None, None, json!([1])));
        assert!(ok(None, Some(Value::Null), json!("x")));
        for (kind, current, value) in [
            (Some(ValueType::Boolean), None, json!("yes")),
            (Some(ValueType::Integer), None, json!(2.5)),
            (Some(ValueType::String), Some(json!("a")), json!(1)),
            (Some(ValueType::List), None, json!({})),
            (None, Some(json!(true)), json!(1)),
            (None, Some(json!(1)), json!(1.5)),
            (None, Some(json!("a")), json!(false)),
            (None, Some(json!(true)), Value::Null),
            (None, None, json!(9_007_199_254_740_993_i64)),
        ] {
            assert!(
                field_value(kind, current.as_ref(), value.clone()).is_err(),
                "{kind:?} {current:?} {value}"
            );
        }
        for (kind, current) in [(Some(ValueType::List), None), (None, Some(json!([1])))] {
            assert_eq!(
                field_value(kind, current.as_ref(), json!(1)),
                Err("holds []anything, and 1 is not []anything".to_owned())
            );
        }
    }

    #[test]
    fn a_write_keeps_the_type_the_value_fits() {
        let date = json!({ "type": "date", "value": "2026-01-01" });
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("2026-12-03")).unwrap(),
            Some(json!({ "type": "date", "value": "2026-12-03" }))
        );
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("soon")).unwrap(),
            Some(json!({ "type": "string", "value": "soon" }))
        );
        let integer = json!({ "type": "integer", "value": 1 });
        assert_eq!(
            stored_value(Some("Count"), Some(&integer), json!(2.5)).unwrap(),
            Some(json!({ "type": "float", "value": 2.5 }))
        );
        assert_eq!(
            stored_value(Some("Label"), Some(&json!("label")), json!("New label")).unwrap(),
            Some(json!("New label"))
        );
        assert_eq!(
            stored_value(Some("Done"), None, json!(true)).unwrap(),
            Some(json!({ "type": "boolean", "value": true }))
        );
        assert_eq!(
            stored_value(Some("Count"), Some(&integer), Value::Null).unwrap(),
            None
        );
        let link = json!({ "type": "url", "value": { "href": "https://a.example" } });
        assert_eq!(
            stored_value(Some("Site"), Some(&link), json!("https://b.example")).unwrap(),
            Some(json!({ "type": "url", "value": { "href": "https://b.example" } }))
        );
    }
    #[test]
    fn links_pages_and_members_read_as_text() {
        let link = json!({ "type": "url", "value": { "href": "https://a.example", "display": "preview" } });
        assert_eq!(script_value(Some(&link)), json!("https://a.example"));
        let page = json!({ "type": "reference", "value": { "$ref": "p1" } });
        assert_eq!(script_value(Some(&page)), json!("p1"));
        assert_eq!(
            stored_value(Some("Owner page"), Some(&page), json!("p2")).unwrap(),
            Some(json!({ "type": "reference", "value": { "$ref": "p2" } }))
        );
        let member = json!({ "type": "user", "value": { "$user": "u1" } });
        assert_eq!(script_value(Some(&member)), json!("u1"));
        assert_eq!(
            stored_value(Some("Owner"), Some(&member), json!("u2")).unwrap(),
            Some(json!({ "type": "user", "value": { "$user": "u2" } }))
        );
        assert_eq!(
            script_value(Some(&json!({ "type": "url", "value": null }))),
            Value::Null
        );
    }

    #[test]
    fn a_title_stays_text_and_dates_are_strict() {
        assert_eq!(
            stored_value(Some("title"), Some(&json!("Old")), json!("New")).unwrap(),
            Some(json!("New"))
        );
        assert!(stored_value(Some("title"), Some(&json!("Old")), json!(3)).is_err());
        assert!(stored_value(Some("title"), Some(&json!("Old")), Value::Null).is_err());
        let date = json!({ "type": "date", "value": "2026-01-01" });
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("+2026-1-01")).unwrap(),
            Some(json!({ "type": "string", "value": "+2026-1-01" }))
        );
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("2026-01-01Tgarbage")).unwrap(),
            Some(json!({ "type": "string", "value": "2026-01-01Tgarbage" }))
        );
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("2026-01-01T12:30:00Z")).unwrap(),
            Some(json!({ "type": "date", "value": "2026-01-01" }))
        );
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("2026-01-01T10:00Z")).unwrap(),
            Some(json!({ "type": "date", "value": "2026-01-01" }))
        );
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("2026-01-01t12:30:00z")).unwrap(),
            Some(json!({ "type": "date", "value": "2026-01-01" }))
        );
        assert_eq!(
            stored_value(Some("Due"), Some(&date), json!("2026-01-01t10:00z")).unwrap(),
            Some(json!({ "type": "date", "value": "2026-01-01" }))
        );
        assert!(!is_link("http://"));
        assert!(!is_link("https://"));
        assert!(!is_link("https:///path"));
        assert!(is_link("https://example.com/path"));
    }

    #[test]
    fn an_append_follows_the_lists_item_type() {
        let links = json!({ "type": "list", "item_type": "url", "value": [] });
        assert_eq!(
            appended_value(Some(&links), json!("https://a.example")).unwrap(),
            json!({ "type": "list", "item_type": "url", "value": [{ "href": "https://a.example" }] })
        );
        assert!(appended_value(Some(&links), json!("http://")).is_err());
        assert!(appended_value(Some(&links), json!("not-a-url")).is_err());
        let refs = json!({ "type": "list", "item_type": "reference", "value": [] });
        assert_eq!(
            appended_value(Some(&refs), json!("p1")).unwrap(),
            json!({ "type": "list", "item_type": "reference", "value": [{ "$ref": "p1" }] })
        );
        let users = json!({ "type": "list", "item_type": "user", "value": [] });
        assert_eq!(
            appended_value(Some(&users), json!("u1")).unwrap(),
            json!({ "type": "list", "item_type": "user", "value": [{ "$user": "u1" }] })
        );
        let dates = json!({ "type": "list", "item_type": "date", "value": [] });
        assert_eq!(
            appended_value(Some(&dates), json!("2026-01-02T10:00")).unwrap(),
            json!({ "type": "list", "item_type": "date", "value": ["2026-01-02"] })
        );
        assert!(appended_value(Some(&dates), json!("2026-01-02Tgarbage")).is_err());
        let numbers = json!({ "type": "list", "item_type": "integer", "value": [1] });
        assert_eq!(
            appended_value(Some(&numbers), json!("two")),
            Err("holds []whole number, and \"two\" is not a whole number".to_owned())
        );
        let dates = json!({ "type": "list", "item_type": "date", "value": [] });
        assert_eq!(
            appended_value(Some(&dates), json!(1)),
            Err("holds []time, and 1 is not a time".to_owned())
        );
    }

    #[test]
    fn integers_no_reader_holds_are_refused() {
        assert!(stored_value(Some("Big"), None, json!(9_007_199_254_740_993_i64)).is_err());
        assert!(appended_value(None, json!([9_007_199_254_740_993_i64])).is_err());
    }

    #[test]
    fn an_append_adds_to_the_end_of_a_list() {
        let list = json!({ "type": "list", "item_type": "date", "value": ["2026-01-01"] });
        assert_eq!(
            appended_value(Some(&list), json!("2026-01-02")).unwrap(),
            json!({ "type": "list", "item_type": "date", "value": ["2026-01-01", "2026-01-02"] })
        );
        assert_eq!(
            appended_value(None, json!(3)).unwrap(),
            json!({ "type": "list", "item_type": "integer", "value": [3] })
        );
        assert!(appended_value(Some(&json!({ "type": "integer", "value": 1 })), json!(2)).is_err());
        assert!(appended_value(Some(&list), Value::Null).is_err());
    }
    #[test]
    fn a_value_inside_a_dictionary_is_read_and_replaced_by_its_keys() {
        let meta = json!({
            "type": "dict",
            "value": {
                "stage": "beta",
                "owner": { "type": "dict", "value": { "email": { "type": "string", "value": "a@x" } } }
            }
        });
        assert_eq!(
            script_value(Some(&meta)),
            json!({ "stage": "beta", "owner": { "email": "a@x" } })
        );
        let keys = |keys: &[&str]| keys.iter().map(|key| (*key).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            value_at(Some(&meta), &keys(&["owner", "email"])),
            Some(&json!({ "type": "string", "value": "a@x" }))
        );
        assert_eq!(value_at(Some(&meta), &keys(&["stage", "x"])), None);
        assert_eq!(value_at(Some(&meta), &keys(&["nope"])), None);
        assert_eq!(value_at(Some(&meta), &[]), Some(&meta));

        let email = stored_value(
            None,
            value_at(Some(&meta), &keys(&["owner", "email"])),
            json!("b@x"),
        )
        .unwrap();
        let written = with_value_at(Some(&meta), &keys(&["owner", "email"]), email)
            .unwrap()
            .unwrap();
        assert_eq!(
            written,
            json!({
                "type": "dict",
                "value": {
                    "stage": "beta",
                    "owner": { "type": "dict", "value": { "email": { "type": "string", "value": "b@x" } } }
                }
            })
        );
        let removed = with_value_at(Some(&meta), &keys(&["stage"]), None)
            .unwrap()
            .unwrap();
        assert_eq!(
            script_value(Some(&removed)),
            json!({ "owner": { "email": "a@x" } })
        );
        let made = with_value_at(None, &keys(&["a", "b"]), Some(json!(1)))
            .unwrap()
            .unwrap();
        assert_eq!(script_value(Some(&made)), json!({ "a": { "b": 1 } }));
        assert!(with_value_at(Some(&meta), &keys(&["stage", "x"]), Some(json!(1))).is_err());
        assert_eq!(with_value_at(None, &keys(&["a", "b"]), None).unwrap(), None);
        assert_eq!(
            with_value_at(Some(&meta), &keys(&["nope", "x"]), None).unwrap(),
            Some(meta.clone())
        );
        assert_eq!(
            script_value(Some(&json!({ "a": { "type": "string", "value": "x" } }))),
            json!({ "a": "x" })
        );
        assert_eq!(
            stored_value(None, Some(&json!("Old")), json!(3)).unwrap(),
            Some(json!({ "type": "integer", "value": 3 }))
        );
    }

    #[test]
    fn url_objects_require_a_valid_link_href() {
        let invalid = json!({ "href": "http://" });
        let valid = json!({ "href": "https://example.com" });
        assert!(!fits("url", &invalid));
        assert!(fits("url", &valid));
        assert_eq!(inferred_type(&invalid), "dict");
        assert_eq!(inferred_type(&valid), "url");

        let link = json!({ "type": "url", "value": { "href": "https://a.example" } });
        assert_eq!(
            stored_value(Some("Site"), Some(&link), json!("http://")).unwrap(),
            Some(json!({ "type": "string", "value": "http://" }))
        );
        assert_eq!(
            stored_value(Some("Site"), Some(&link), invalid).unwrap(),
            Some(json!({ "type": "dict", "value": { "href": "http://" } }))
        );
        assert_eq!(
            stored_value(Some("Site"), Some(&link), valid.clone()).unwrap(),
            Some(json!({ "type": "url", "value": valid }))
        );
    }

    #[test]
    fn links_reject_whitespace_controls_and_unsafe_schemes_and_lists_check_item_type() {
        for bad in [
            "http://a.com/x\ny",
            "https://a.com/x\ry",
            "https://a.com/x\ty",
            "https://a.com/x y",
            "https://a.com/x\0y",
            "https://a.com/x\x7fy",
            "javascript:alert(1)",
            "data:text/html,hi",
            "vbscript:msgbox(1)",
            "",
            "http://",
            "https:///path",
            "http://[invalid",
            "http://a:b",
            "http://:80",
            "http://@",
            "http://example.com:99999",
            "http://\\evil.com",
            "http://example.com\\evil",
            "http://999.999.999.999",
        ] {
            assert!(!is_link(bad), "{bad:?}");
        }
        for good in [
            "https://example.com/path?a=1&b=2#frag",
            "HTTP://example.com",
            "HTTPS://example.com/Path",
            "http://[::1]:8080",
            "https://[::1]/ok",
            "http://127.0.0.1:3000/test",
        ] {
            assert!(is_link(good), "{good:?}");
        }

        let link = json!({ "type": "url", "value": { "href": "https://ok.example" } });
        assert_eq!(
            stored_value(Some("Link"), Some(&link), json!("http://a.com/x\ny")).unwrap(),
            Some(json!({ "type": "string", "value": "http://a.com/x\ny" }))
        );
        assert_eq!(
            stored_value(Some("Link"), Some(&link), json!("javascript:alert(1)")).unwrap(),
            Some(json!({ "type": "string", "value": "javascript:alert(1)" }))
        );
        assert_eq!(
            stored_value(
                Some("Link"),
                Some(&link),
                json!({ "href": "javascript:alert(1)" })
            )
            .unwrap(),
            Some(json!({ "type": "dict", "value": { "href": "javascript:alert(1)" } }))
        );

        let ints = json!({ "type": "list", "item_type": "integer", "value": [1, 2] });
        assert_eq!(
            stored_value(Some("Ints"), Some(&ints), json!([3, 4])).unwrap(),
            Some(json!({ "type": "list", "item_type": "integer", "value": [3, 4] }))
        );
        assert_eq!(
            stored_value(Some("Ints"), Some(&ints), json!(["not-an-int", true])).unwrap(),
            Some(json!({ "type": "list", "item_type": "string", "value": ["not-an-int", true] }))
        );
        assert_eq!(
            stored_value(Some("Ints"), Some(&ints), json!([1, "bad"])).unwrap(),
            Some(json!({ "type": "list", "item_type": "string", "value": [1, "bad"] }))
        );

        let urls = json!({ "type": "list", "item_type": "url", "value": [] });
        assert_eq!(
            stored_value(Some("Urls"), Some(&urls), json!(["https://ok.example"])).unwrap(),
            Some(json!({
                "type": "list",
                "item_type": "url",
                "value": [{ "href": "https://ok.example" }]
            }))
        );
        assert_eq!(
            stored_value(Some("Urls"), Some(&urls), json!(["javascript:alert(1)"])).unwrap(),
            Some(json!({
                "type": "list",
                "item_type": "string",
                "value": ["javascript:alert(1)"]
            }))
        );
        assert_eq!(
            stored_value(
                Some("Urls"),
                Some(&urls),
                json!(["https://ok.example", "javascript:alert(1)"])
            )
            .unwrap(),
            Some(json!({
                "type": "list",
                "item_type": "string",
                "value": ["https://ok.example", "javascript:alert(1)"]
            }))
        );

        assert!(
            cell_value(
                Some(crate::ValueType::List),
                Some(crate::ValueType::Integer),
                None,
                json!(["not-an-int", true]),
            )
            .is_err()
        );
        assert!(
            cell_value(
                Some(crate::ValueType::List),
                Some(crate::ValueType::Url),
                None,
                json!(["javascript:alert(1)"]),
            )
            .is_err()
        );
        let untyped_first = cell_value(
            Some(crate::ValueType::List),
            None,
            None,
            json!([1, "mixed"]),
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            untyped_first,
            json!({ "type": "list", "item_type": "string", "value": [1, "mixed"] })
        );
        assert_eq!(
            cell_value(
                Some(crate::ValueType::List),
                None,
                Some(&untyped_first),
                json!([1, "mixed"]),
            )
            .unwrap(),
            Some(json!({ "type": "list", "item_type": "string", "value": [1, "mixed"] }))
        );
        let empty_list = cell_value(Some(crate::ValueType::List), None, None, json!([]))
            .unwrap()
            .unwrap();
        assert_eq!(
            cell_value(
                Some(crate::ValueType::List),
                None,
                Some(&empty_list),
                json!([1, 2]),
            )
            .unwrap(),
            Some(json!({ "type": "list", "item_type": "integer", "value": [1, 2] }))
        );
        let nested_list = cell_value(Some(crate::ValueType::List), None, None, json!([[1, 2]]))
            .unwrap()
            .unwrap();
        assert_eq!(
            cell_value(
                Some(crate::ValueType::List),
                None,
                Some(&nested_list),
                json!([[1, 2]]),
            )
            .unwrap(),
            Some(json!({ "type": "list", "item_type": "string", "value": [[1, 2]] }))
        );
    }
}
