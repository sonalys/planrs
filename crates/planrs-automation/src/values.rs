//! Property values as an automation reads and writes them (DR-0062).
//!
//! A property is stored typed, `{ "type": .., "value": .., "item_type"?: .. }`
//! (FR-PROP), or untyped as a bare value. An expression sees the bare value:
//! `100`, `"Done"`, `true`, a list of items. A write keeps the property's
//! type when the new value fits it and otherwise takes the type the value
//! has, so the page shows it as any other property of that type.

use serde_json::{Map, Value};

use crate::dsl::Type;

/// The property types a typed value may name (FR-PROP).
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

/// The property that holds a page's title, a bare string (FR-PROP).
const TITLE: &str = "title";

/// The largest integer every reader of a document holds exactly
/// (NFR-RELIABILITY-020): JavaScript's safe integers.
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

fn typed(stored: &Value) -> Option<(&str, &Map<String, Value>)> {
    let record = stored.as_object()?;
    let kind = record.get("type")?.as_str()?;
    PROPERTY_TYPES.contains(&kind).then_some((kind, record))
}

/// What an expression reads for a property: the bare value of a typed one,
/// an untyped one as stored, and `()` (JSON `null`) for none.
#[must_use]
pub(crate) fn script_value(stored: Option<&Value>) -> Value {
    match stored {
        None => Value::Null,
        Some(stored) => typed(stored).map_or_else(
            // An untyped object is a dictionary: its entries as values.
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
                // A link, a page, and a member read as text: the address
                // and the id, which is what a write of text gives back.
                let key = match kind {
                    "url" => "href",
                    "reference" => "$ref",
                    "user" => "$user",
                    // A dictionary's entries read as their values, at any
                    // depth (DR-0065).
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

/// The entries of a dictionary as stored: a typed one's value, or an
/// untyped object.
fn entries(stored: &Value) -> Option<&Map<String, Value>> {
    match typed(stored) {
        Some(("dict", record)) => record.get("value")?.as_object(),
        Some(_) => None,
        None => stored.as_object(),
    }
}

/// The value stored at `path` inside `stored` (DR-0065): the entry of each
/// dictionary in turn; `stored` itself for none. None when a key is not
/// there or a value on the way is no dictionary.
#[must_use]
pub(crate) fn value_at<'a>(stored: Option<&'a Value>, path: &[String]) -> Option<&'a Value> {
    path.iter()
        .try_fold(stored?, |value, key| entries(value)?.get(key))
}

/// `current` with the value at `path` replaced by `entry` (`None` removes
/// it): each dictionary on the way rebuilt with its type, one not there
/// made. Fails where a value on the way is not a dictionary.
pub(crate) fn with_value_at(
    current: Option<&Value>,
    path: &[String],
    entry: Option<Value>,
) -> Result<Option<Value>, String> {
    let Some((key, rest)) = path.split_first() else {
        return Ok(entry);
    };
    // Removing what is not there changes nothing: no dictionary is made.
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
    // A typed dictionary keeps its other fields; an untyped one stays so.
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

/// What is stored when an expression writes `value` over `current`: `None`
/// removes the property. `property` is the property's name, or none for a
/// value inside one.
pub(crate) fn stored_value(
    property: Option<&str>,
    current: Option<&Value>,
    value: Value,
) -> Result<Option<Value>, String> {
    if property == Some(TITLE) {
        // A page's title is a bare string, which the page always has.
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
        // An untyped property (a title, a label) stays untyped for a string.
        return Ok(Some(if value.is_string() {
            value
        } else {
            typed_value(inferred_type(&value), value, None)
        }));
    };
    let item_type = record.get("item_type").and_then(Value::as_str);
    // A page and a member written as text are their id.
    let value = match (kind, value) {
        ("reference", Value::String(id)) if !id.is_empty() => keyed("$ref", id),
        ("user", Value::String(id)) if !id.is_empty() => keyed("$user", id),
        (_, value) => value,
    };
    // A time written to a date keeps its day.
    let value = match (kind, value) {
        ("date", Value::String(text))
            if text.len() > 10 && text.as_bytes()[10] == b'T' && is_date(&text[..10]) =>
        {
            Value::String(text[..10].to_owned())
        }
        (_, value) => value,
    };
    let kind = if fits(kind, &value) {
        kind
    } else {
        inferred_type(&value)
    };
    let value = if kind == "url" {
        url_value(value)
    } else {
        value
    };
    Ok(Some(typed_value(kind, value, item_type)))
}

/// What a field of a block stores when an expression writes `value` over
/// `current` (DR-0066): the bare value, of the kind the editor saw the
/// field as (`value_type`) or, without one, of the kind it holds. `()`
/// and a value of another kind are refused: a block's field keeps its kind.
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
            // A field never written takes any kind.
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

/// What a table row cell field stores when an expression writes `value` over
/// `current` (DR-0060 stage 3, `FR-AUTO-224`): `None` clears the cell; a
/// non-null value is wrapped as `{ "type": …, "value": …, "item_type"?: … }`
/// matching the column's `value_type` (or inferred when untyped), converting
/// text ids, links, and dates as [`stored_value`] does. A value that does not
/// fit the column's declared type is refused.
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
    let item_type = item_type.map(crate::ValueType::as_str).or_else(|| {
        current
            .and_then(typed)
            .and_then(|(_, record)| record.get("item_type").and_then(Value::as_str))
    });
    // A page and a member written as text are their id.
    let value = match (kind, value) {
        ("reference", Value::String(id)) if !id.is_empty() => keyed("$ref", id),
        ("user", Value::String(id)) if !id.is_empty() => keyed("$user", id),
        (_, value) => value,
    };
    // A time written to a date keeps its day.
    let value = match (kind, value) {
        ("date", Value::String(text))
            if text.len() > 10 && text.as_bytes()[10] == b'T' && is_date(&text[..10]) =>
        {
            Value::String(text[..10].to_owned())
        }
        (_, value) => value,
    };
    if !fits(kind, &value) {
        let ty = Type::of(expected, None);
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
    Ok(Some(typed_value(kind, value, item_type)))
}

/// What a table row cell field stores when an expression appends `item` to
/// `current` (DR-0060 stage 3, `FR-AUTO-224`): only valid for a list column
/// (or an untyped cell holding a list or empty), creating a typed list when
/// the cell is empty and coercing `reference`/`user`/`date`/`url` items
/// consistently on both empty and non-empty lists (validating links before
/// wrapping).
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
    let item = match (kind, item) {
        (Some("reference"), Value::String(id)) if !id.is_empty() => keyed("$ref", id),
        (Some("user"), Value::String(id)) if !id.is_empty() => keyed("$user", id),
        (Some("date"), Value::String(text))
            if text.len() > 10 && text.as_bytes()[10] == b'T' && is_date(&text[..10]) =>
        {
            Value::String(text[..10].to_owned())
        }
        (_, item) => item,
    };
    if let Some(kind) = kind
        && PROPERTY_TYPES.contains(&kind)
        && !fits(kind, &item)
    {
        let item_ty = serde_json::from_value::<crate::ValueType>(Value::String(kind.into()))
            .map_or(Type::Any, |kind| Type::of(kind, None));
        let list = Type::List {
            item: Some(Box::new(item_ty.clone())),
        };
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

/// Whether an expression reads `value` as the type `value_type` gives it
/// (FR-AUTO-091, DR-0067): nothing, and any value when the type is not
/// known, always; otherwise a value of that type as an expression reads
/// one (a page, a member, a link, a date, and a color as text).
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

/// What is stored when an expression adds `item` at the end of the list
/// `current` holds.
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
        Some("url") => url_value(item),
        _ => item,
    };
    if let Some(kind) = item_type
        && PROPERTY_TYPES.contains(&kind)
        && !fits(kind, &item)
    {
        // Named as the checker names types (FR-AUTO-100): `[]whole number`.
        let item_type = serde_json::from_value::<crate::ValueType>(Value::String(kind.into()))
            .map_or(Type::Any, |kind| Type::of(kind, None));
        let list = Type::List {
            item: Some(Box::new(item_type.clone())),
        };
        return Err(format!(
            "holds {}, and {item} is not {}",
            list.name(),
            item_type.name()
        ));
    }
    items.push(item);
    Ok(typed_value("list", Value::Array(items), item_type))
}

fn typed_value(kind: &str, value: Value, item_type: Option<&str>) -> Value {
    let item_type = (kind == "list").then(|| {
        item_type.unwrap_or_else(|| {
            value
                .as_array()
                .and_then(|items| items.first())
                .map_or("string", item_type_of)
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

/// The item type of a list that starts with `item`: a list holds no lists
/// or dictionaries, so those are strings.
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

/// A calendar date as the page writes one: `YYYY-MM-DD`, digits only.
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

pub(crate) fn is_link(text: &str) -> bool {
    text.starts_with("https://") || text.starts_with("http://")
}

/// Whether `value` is a value of the property type `kind`.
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
        ("url", Value::Object(record)) => record.get("href").is_some_and(Value::is_string),
        ("reference", Value::Object(record)) => record.get("$ref").is_some_and(Value::is_string),
        ("user", Value::Object(record)) => record.get("$user").is_some_and(Value::is_string),
        ("coordinates", Value::Object(record)) => {
            record.get("lat").is_some_and(Value::is_number)
                && record.get("lng").is_some_and(Value::is_number)
        }
        _ => false,
    }
}

/// The property type a value has when nothing says otherwise.
fn inferred_type(value: &Value) -> &'static str {
    match value {
        Value::Bool(_) => "boolean",
        Value::Number(number) if number.is_i64() => "integer",
        Value::Number(_) => "float",
        Value::Array(_) => "list",
        Value::Object(record) if record.get("$user").is_some_and(Value::is_string) => "user",
        Value::Object(record) if record.get("$ref").is_some_and(Value::is_string) => "reference",
        Value::Object(record) if record.get("href").is_some_and(Value::is_string) => "url",
        Value::Object(_) => "dict",
        Value::Null | Value::String(_) => "string",
    }
}

fn keyed(key: &str, text: String) -> Value {
    let mut object = Map::new();
    object.insert(key.into(), Value::String(text));
    Value::Object(object)
}

/// A link written as its address is stored as a link value (FR-PROP-064).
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

    // FR-AUTO-084 (DR-0066): a block's field keeps its kind, the editor's
    // first and else what it holds; it stores the bare value and is never
    // removed.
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
        // FR-AUTO-100: a list a field holds is named `[]anything`.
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

    // A link, a page, and a member read as text and are written back as
    // what they are.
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
    }

    #[test]
    fn an_append_follows_the_lists_item_type() {
        let links = json!({ "type": "list", "item_type": "url", "value": [] });
        assert_eq!(
            appended_value(Some(&links), json!("https://a.example")).unwrap(),
            json!({ "type": "list", "item_type": "url", "value": [{ "href": "https://a.example" }] })
        );
        let numbers = json!({ "type": "list", "item_type": "integer", "value": [1] });
        // FR-AUTO-100: the list is named as the checker names its type.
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

    // FR-AUTO-076, FR-AUTO-078 (DR-0065): a dictionary reads as its
    // entries' values at any depth; a value inside it is found by its keys
    // and replaced there, the rest kept, the dictionaries on the way made.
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
        // Removed with nothing; made where it was not.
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
        // Through a value that is no dictionary, nothing is written.
        assert!(with_value_at(Some(&meta), &keys(&["stage", "x"]), Some(json!(1))).is_err());
        // Removing what is not there writes nothing (no dictionaries made).
        assert_eq!(with_value_at(None, &keys(&["a", "b"]), None).unwrap(), None);
        assert_eq!(
            with_value_at(Some(&meta), &keys(&["nope", "x"]), None).unwrap(),
            Some(meta.clone())
        );
        // An untyped dictionary reads its typed entries as values too.
        assert_eq!(
            script_value(Some(&json!({ "a": { "type": "string", "value": "x" } }))),
            json!({ "a": "x" })
        );
        // A key called title is no page's title.
        assert_eq!(
            stored_value(None, Some(&json!("Old")), json!(3)).unwrap(),
            Some(json!({ "type": "integer", "value": 3 }))
        );
    }
}
