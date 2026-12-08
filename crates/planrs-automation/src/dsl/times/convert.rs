//! Value conversion between stored JSON, Rhai [`Dynamic`], and plugins
//! (DR-0063, DR-0072, DR-0073).

use rhai::{Array, Dynamic, ImmutableString, Map};
use serde_json::Value;

use super::{Duration, Package, Time, parse_time, some};
use crate::dsl::Type;

/// A time, as a script holds it; nothing for a moment chrono cannot hold.
pub fn time_value(millis: i64) -> Dynamic {
    some(Time::new(millis))
}

/// The value of the name `time`: Go's `time` package, whose `now()` is
/// `now_millis`.
pub fn time_package(now_millis: i64) -> Dynamic {
    some(Time::new(now_millis).map(|now| Package { now }))
}

/// A stored value as a script reads it, by its type: text that reads as a
/// time becomes one where a time is the type (in an object's fields and a
/// list of dates too); everything else as JSON reads.
pub fn to_script(value: &Value, ty: &Type) -> Result<Dynamic, String> {
    match (value, ty) {
        (Value::String(text), Type::Time) => {
            if let Some(time) = parse_time(text) {
                return Ok(Dynamic::from(time));
            }
        }
        (Value::Object(entries), Type::Record { fields }) => {
            let mut map = Map::new();
            for (name, value) in entries {
                let ty = fields.get(name).unwrap_or(&Type::Any);
                map.insert(name.as_str().into(), to_script(value, ty)?);
            }
            return Ok(Dynamic::from_map(map));
        }
        // Each item as its type: dates as times, an object's fields as
        // theirs (DR-0065).
        (Value::Array(items), Type::List { item: Some(item) }) => {
            let items = items
                .iter()
                .map(|value| to_script(value, item))
                .collect::<Result<Array, _>>()?;
            return Ok(Dynamic::from_array(items));
        }
        _ => {}
    }
    rhai::serde::to_dynamic(value).map_err(|error| error.to_string())
}

/// What a script gave, as it is stored: a time as its text (`2026-12-04`
/// at midnight, else RFC 3339), through lists and objects; a duration, a
/// number that is not finite, and the `time` package cannot be stored.
pub fn from_script(value: &Dynamic) -> Result<Value, String> {
    if value.is_unit() {
        return Ok(Value::Null);
    }
    if let Some(time) = value.read_lock::<Time>() {
        return Ok(Value::String(time.written()));
    }
    if value.is::<Duration>() {
        return Err(
            "a duration cannot be stored: write its .hours(), .minutes(), or .seconds()".into(),
        );
    }
    if value.is::<Package>() {
        return Err("the time package cannot be stored".into());
    }
    if let Ok(float) = value.as_float()
        && !float.is_finite()
    {
        return Err("is not a finite number".into());
    }
    if let Ok(items) = value.as_array_ref() {
        return items
            .iter()
            .map(from_script)
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array);
    }
    if let Ok(entries) = value.as_map_ref() {
        return entries
            .iter()
            .map(|(name, value)| Ok((name.to_string(), from_script(value)?)))
            .collect::<Result<serde_json::Map<_, _>, String>>()
            .map(Value::Object);
    }
    rhai::serde::from_dynamic(value).map_err(|error| error.to_string())
}

/// What a script holds as a plugin is given it (DR-0072, DR-0073), for a
/// parameter of type `ty`: a time as milliseconds since the Unix epoch
/// (text where a time is taken, if it reads as one), a place as its `lat`
/// and `lng`, lists and objects item by item and field by field; nothing
/// as `null`. A duration, the `time` package, and a number that is not
/// finite are given to no plugin.
pub(crate) fn to_plugin(value: &Dynamic, ty: &Type) -> Result<Value, String> {
    if value.is_unit() {
        return Ok(Value::Null);
    }
    if let Some(time) = value.read_lock::<Time>() {
        return Ok(Value::from(time.millis()));
    }
    if *ty == Type::Time
        && let Some(text) = value.read_lock::<ImmutableString>()
        && let Some(time) = parse_time(&text)
    {
        return Ok(Value::from(time.millis()));
    }
    if value.is::<Duration>() {
        return Err(
            "a duration is given to no plugin: write its .hours(), .minutes(), or .seconds()"
                .into(),
        );
    }
    if value.is::<Package>() {
        return Err("the time package is given to no plugin".into());
    }
    if let Ok(items) = value.as_array_ref() {
        let item = match ty {
            Type::List { item: Some(item) } => item,
            _ => &Type::Any,
        };
        return items
            .iter()
            .map(|value| to_plugin(value, item))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array);
    }
    if let Ok(entries) = value.as_map_ref() {
        let fields = match ty {
            Type::Record { fields } => Some(fields),
            _ => None,
        };
        return entries
            .iter()
            // A place is its `lat` and `lng`, as a place property holds it.
            .filter(|(name, _)| *ty != Type::Coordinates || matches!(name.as_str(), "lat" | "lng"))
            .map(|(name, value)| {
                let ty = fields
                    .and_then(|fields| fields.get(name.as_str()))
                    .unwrap_or(&Type::Any);
                Ok((name.to_string(), to_plugin(value, ty)?))
            })
            .collect::<Result<serde_json::Map<_, _>, String>>()
            .map(Value::Object);
    }
    from_script(value)
}

/// A plugin's answer as a script reads it (DR-0072, DR-0073), typed `ty`:
/// a time from milliseconds since the Unix epoch (or text that reads as
/// one), objects and lists field by field and item by item, anything else
/// as JSON reads; refused when it holds more than an expression may build.
pub(crate) fn from_plugin(value: &Value, ty: &Type) -> Result<Dynamic, String> {
    within_limits(value, 0)?;
    Ok(answered(value, ty))
}

/// Whether `value` holds no more than an expression may build: text, lists,
/// and objects within the engine's limits, nested no deeper than an
/// expression.
fn within_limits(value: &Value, depth: usize) -> Result<(), String> {
    use crate::engine::{MAX_ARRAY_LENGTH, MAX_EXPRESSION_DEPTH, MAX_MAP_KEYS, MAX_STRING_BYTES};
    if depth > MAX_EXPRESSION_DEPTH {
        return Err(format!("is nested more than {MAX_EXPRESSION_DEPTH} deep"));
    }
    match value {
        Value::String(text) if text.len() > MAX_STRING_BYTES => {
            Err(format!("holds text of more than {MAX_STRING_BYTES} bytes"))
        }
        Value::Array(items) if items.len() > MAX_ARRAY_LENGTH => Err(format!(
            "holds a list of more than {MAX_ARRAY_LENGTH} items"
        )),
        Value::Array(items) => items
            .iter()
            .try_for_each(|item| within_limits(item, depth + 1)),
        Value::Object(entries) if entries.len() > MAX_MAP_KEYS => Err(format!(
            "holds an object of more than {MAX_MAP_KEYS} fields"
        )),
        Value::Object(entries) => entries.iter().try_for_each(|(key, entry)| {
            if key.len() > MAX_STRING_BYTES {
                return Err(format!(
                    "holds a field's name of more than {MAX_STRING_BYTES} bytes"
                ));
            }
            within_limits(entry, depth + 1)
        }),
        _ => Ok(()),
    }
}

/// [`from_plugin`] once `value` is known to be within the limits.
fn answered(value: &Value, ty: &Type) -> Dynamic {
    match (value, ty) {
        (Value::Null, _) => Dynamic::UNIT,
        (Value::Number(number), Type::Time) => number.as_i64().map_or(Dynamic::UNIT, time_value),
        (Value::String(text), Type::Time) => parse_time(text).map_or(Dynamic::UNIT, Dynamic::from),
        (Value::Object(entries), _) => {
            let fields = match ty {
                Type::Record { fields } => Some(fields),
                _ => None,
            };
            let mut map = Map::new();
            for (name, entry) in entries {
                let ty = fields
                    .and_then(|fields| fields.get(name))
                    .unwrap_or(&Type::Any);
                map.insert(name.as_str().into(), answered(entry, ty));
            }
            Dynamic::from_map(map)
        }
        (Value::Array(items), _) => {
            let item = match ty {
                Type::List { item: Some(item) } => item,
                _ => &Type::Any,
            };
            Dynamic::from_array(items.iter().map(|value| answered(value, item)).collect())
        }
        (Value::Bool(yes), _) => Dynamic::from_bool(*yes),
        (Value::Number(number), _) => match number.as_i64() {
            Some(whole) if *ty != Type::Float => Dynamic::from_int(whole),
            _ => number.as_f64().map_or(Dynamic::UNIT, Dynamic::from_float),
        },
        (Value::String(text), _) => Dynamic::from(text.clone()),
    }
}

/// A time or a duration written out, for `text`.
pub(in crate::dsl) fn written(value: &Dynamic) -> Option<String> {
    if let Some(time) = value.read_lock::<Time>() {
        return Some(time.written());
    }
    value
        .read_lock::<Duration>()
        .map(|duration| duration.written())
}
