//! Automation values (JSON) to component values and back, by the shape of
//! the function's WIT types (DR-0072's table).
//!
//! Records are JSON objects with `snake_case` keys; `option`'s none is
//! `null`; an `enum` is the text of its case; `json` is the value its text
//! holds; a `time` is whole milliseconds since the Unix epoch; a `place` is
//! `{ "lat", "lng" }`. An answer is held to the automation language's limits
//! (the same as `planrs-automation`'s engine): texts of 16 KiB, lists of
//! 1,000 items, objects of 256 keys, 32 levels deep.

use std::collections::BTreeMap;

use planrs_automation::plugins::canonical_trigger_inputs;
use serde_json::{Map, Number, Value};
use wasmtime::component::Val;

use crate::manifest::SettingProblem;
use crate::shape::{Param, Returns, Shape};

/// The longest text an answer may hold, in bytes.
const MAX_STRING_BYTES: usize = 16 * 1024;
/// The most items a list of an answer may hold.
const MAX_LIST_ITEMS: usize = 1_000;
/// The most keys an object of an answer may hold.
const MAX_OBJECT_KEYS: usize = 256;
/// The deepest an answer may nest.
const MAX_DEPTH: usize = 32;
/// The longest `json` text an answer may hold, in bytes; a longer one is
/// refused before it is parsed (NFR-PLUGIN-001).
const MAX_JSON_BYTES: usize = 1024 * 1024;
/// The largest serialized JSON payload a single trigger emission may carry
/// (`FR-PLUGIN-095`): 64 KiB.
pub(crate) const MAX_TRIGGER_PAYLOAD_BYTES: usize = 64 * 1024;
/// Maximum number of problems returned by `validation.validate-settings`
/// (`FR-PLUGIN-035`).
const MAX_VALIDATION_PROBLEMS: usize = 32;
/// Maximum UTF-8 byte length of a validation problem key (`FR-PLUGIN-035`).
const MAX_VALIDATION_KEY_BYTES: usize = 128;
/// Maximum UTF-8 byte length of a validation problem message (`FR-PLUGIN-035`).
const MAX_VALIDATION_MESSAGE_BYTES: usize = 512;

/// The arguments of a call, checked against its parameters.
pub(crate) fn arguments(params: &[Param], args: &[Value]) -> Result<Vec<Val>, String> {
    if args.len() != params.len() {
        return Err(format!(
            "The function takes {} arguments, not {}.",
            params.len(),
            args.len()
        ));
    }
    params
        .iter()
        .zip(args)
        .map(|(param, arg)| to_val(&param.shape, arg, &param.name))
        .collect()
}

/// `value` as a component value of `shape`; `path` names it in an error.
fn to_val(shape: &Shape, value: &Value, path: &str) -> Result<Val, String> {
    let wrong = |what: &str| Err(format!("`{path}` must be {what}."));
    match shape {
        Shape::Bool => value
            .as_bool()
            .map_or_else(|| wrong("true or false"), |b| Ok(Val::Bool(b))),
        Shape::S8 => integer(value, path, i8::MIN.into(), i8::MAX.into())
            .map(|n| Val::S8(i8::try_from(n).unwrap_or_default())),
        Shape::S16 => integer(value, path, i16::MIN.into(), i16::MAX.into())
            .map(|n| Val::S16(i16::try_from(n).unwrap_or_default())),
        Shape::S32 => integer(value, path, i32::MIN.into(), i32::MAX.into())
            .map(|n| Val::S32(i32::try_from(n).unwrap_or_default())),
        Shape::S64 | Shape::Time => {
            let n = integer(value, path, i64::MIN.into(), i64::MAX.into())?;
            Ok(Val::S64(i64::try_from(n).unwrap_or_default()))
        }
        Shape::U8 => integer(value, path, 0, u8::MAX.into())
            .map(|n| Val::U8(u8::try_from(n).unwrap_or_default())),
        Shape::U16 => integer(value, path, 0, u16::MAX.into())
            .map(|n| Val::U16(u16::try_from(n).unwrap_or_default())),
        Shape::U32 => integer(value, path, 0, u32::MAX.into())
            .map(|n| Val::U32(u32::try_from(n).unwrap_or_default())),
        Shape::U64 => integer(value, path, 0, u64::MAX.into())
            .map(|n| Val::U64(u64::try_from(n).unwrap_or_default())),
        Shape::F32 => {
            let number = finite(value, path)?;
            #[expect(
                clippy::cast_possible_truncation,
                reason = "an `f32` parameter takes the nearest `f32`"
            )]
            let narrowed = number as f32;
            if narrowed.is_finite() {
                Ok(Val::Float32(narrowed))
            } else {
                wrong("a number within the range of an f32")
            }
        }
        Shape::F64 => finite(value, path).map(Val::Float64),
        Shape::Char => {
            let mut chars = value.as_str().unwrap_or_default().chars();
            match (value.is_string(), chars.next(), chars.next()) {
                (true, Some(c), None) => Ok(Val::Char(c)),
                _ => wrong("one character"),
            }
        }
        Shape::String => value
            .as_str()
            .map_or_else(|| wrong("text"), |text| Ok(Val::String(text.to_owned()))),
        Shape::Url => match value.as_str() {
            Some(text) if text.starts_with("https://") || text.starts_with("http://") => {
                Ok(Val::String(text.to_owned()))
            }
            _ => wrong("an http:// or https:// link"),
        },
        Shape::Enum(cases) => match value.as_str() {
            Some(text) if cases.iter().any(|case| case == text) => Ok(Val::Enum(text.to_owned())),
            _ => wrong(&format!("one of: {}", cases.join(", "))),
        },
        Shape::List(item) => {
            let Some(items) = value.as_array() else {
                return wrong("a list");
            };
            items
                .iter()
                .enumerate()
                .map(|(index, value)| to_val(item, value, &format!("{path}[{index}]")))
                .collect::<Result<Vec<_>, _>>()
                .map(Val::List)
        }
        Shape::Option(inner) => {
            if value.is_null() {
                Ok(Val::Option(None))
            } else {
                Ok(Val::Option(Some(Box::new(to_val(inner, value, path)?))))
            }
        }
        Shape::Record(fields) => {
            let Some(object) = value.as_object() else {
                return wrong("an object");
            };
            fields
                .iter()
                .map(|field| {
                    let path = format!("{path}.{}", field.name);
                    let value = object.get(&field.name).unwrap_or(&Value::Null);
                    if value.is_null() && !matches!(field.shape, Shape::Option(_)) {
                        return Err(format!("`{path}` is missing."));
                    }
                    Ok((field.wit_name.clone(), to_val(&field.shape, value, &path)?))
                })
                .collect::<Result<Vec<_>, _>>()
                .map(Val::Record)
        }
        Shape::Json => Ok(Val::String(value.to_string())),
        Shape::Place => {
            let coordinate = |name: &str| {
                let path = format!("{path}.{name}");
                value
                    .get(name)
                    .ok_or_else(|| format!("`{path}` is missing."))
                    .and_then(|value| finite(value, &path))
            };
            if !value.is_object() {
                return wrong("a place");
            }
            Ok(Val::Record(vec![
                ("lat".to_owned(), Val::Float64(coordinate("lat")?)),
                ("lng".to_owned(), Val::Float64(coordinate("lng")?)),
            ]))
        }
    }
}

/// A whole number from `min` to `max`.
fn integer(value: &Value, path: &str, min: i128, max: i128) -> Result<i128, String> {
    let number = value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from))
        .or_else(|| {
            value
                .as_f64()
                .filter(|number| number.fract() == 0.0 && number.abs() < 2_f64.powi(63))
                .map(|number| {
                    #[expect(
                        clippy::cast_possible_truncation,
                        reason = "a whole float below 2^63 converts exactly"
                    )]
                    let whole = number as i64;
                    i128::from(whole)
                })
        });
    match number {
        Some(number) if (min..=max).contains(&number) => Ok(number),
        _ => Err(format!(
            "`{path}` must be a whole number from {min} to {max}."
        )),
    }
}

fn finite(value: &Value, path: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|number| number.is_finite())
        .ok_or_else(|| format!("`{path}` must be a number."))
}

/// What a call answered, as an automation reads it, or why it failed: the
/// error a `result` gave (its text, or its JSON when it is not text), or why
/// the answer cannot be read.
pub(crate) fn answer(returns: &Returns, results: &[Val]) -> Result<Value, String> {
    let unreadable = |why: String| format!("The plugin's answer cannot be read: {why}");
    match (returns, results.first()) {
        (Returns::Nothing, _) => Ok(Value::Null),
        (Returns::Value(shape), Some(val)) => to_json(shape, val, 0).map_err(unreadable),
        (Returns::Result { ok, err }, Some(Val::Result(result))) => match result {
            Ok(value) => match (ok, value) {
                (Some(shape), Some(value)) => to_json(shape, value, 0).map_err(unreadable),
                _ => Ok(Value::Null),
            },
            Err(value) => Err(match (err, value) {
                (Some(shape), Some(value)) => match to_json(shape, value, 0) {
                    Ok(Value::String(text)) => text,
                    Ok(other) => other.to_string(),
                    Err(why) => unreadable(why),
                },
                _ => "The plugin's call failed.".to_owned(),
            }),
        },
        _ => Err(unreadable("it is not of the function's type".to_owned())),
    }
}

/// Decodes a trigger function's component parameters into canonical
/// `inputs_json` (leading input parameters, `FR-PLUGIN-099`) and bounded JSON
/// record payload (`FR-PLUGIN-090`, `FR-PLUGIN-095`).
pub(crate) fn trigger_emission(
    param_shapes: &[Param],
    payload_shape: Option<&Shape>,
    vals: &[Val],
) -> Result<(String, Value), String> {
    let expected = param_shapes.len() + usize::from(payload_shape.is_some());
    if vals.len() != expected {
        return Err(format!(
            "The trigger event passed {} value(s), expected {expected}.",
            vals.len()
        ));
    }
    let mut inputs = BTreeMap::new();
    for (param, val) in param_shapes.iter().zip(vals.iter()) {
        let decoded = to_json(&param.shape, val, 0)
            .map_err(|why| format!("The trigger input `{}` cannot be read: {why}", param.name))?;
        inputs.insert(param.name.clone(), decoded);
    }
    let inputs_json = canonical_trigger_inputs(&inputs);
    let payload = match payload_shape {
        None => Value::Object(Map::new()),
        Some(shape) => {
            let Some(val) = vals.last() else {
                return Err("The trigger event is missing its payload.".to_owned());
            };
            to_json(shape, val, 0)
                .map_err(|why| format!("The trigger event payload cannot be read: {why}"))?
        }
    };
    let payload_len = serde_json::to_string(&payload)
        .map_err(|_| "The trigger event payload cannot be serialized.".to_owned())?
        .len();
    let total_len = inputs_json.len().saturating_add(payload_len);
    if total_len > MAX_TRIGGER_PAYLOAD_BYTES {
        return Err(format!(
            "The trigger event payload is {total_len} bytes, larger than the {MAX_TRIGGER_PAYLOAD_BYTES}-byte limit."
        ));
    }
    Ok((inputs_json, payload))
}

/// Decodes the return value of `background.run: func() -> result<_, string>`.
pub(crate) fn background_result(results: &[Val]) -> Result<(), String> {
    let returns = Returns::Result {
        ok: None,
        err: Some(Shape::String),
    };
    answer(&returns, results).map(|_| ())
}

/// Decodes the return value of
/// `planrs:plugin/validation.validate-settings: func() -> list<setting-problem>`
/// (`FR-PLUGIN-035`).
pub(crate) fn validation_result(results: &[Val]) -> Result<Vec<SettingProblem>, String> {
    let [Val::List(items)] = results else {
        return Err("The plugin's validation answer is not a list of setting problems.".to_owned());
    };
    let mut problems = Vec::with_capacity(items.len().min(MAX_VALIDATION_PROBLEMS));
    for item in items.iter().take(MAX_VALIDATION_PROBLEMS) {
        let Val::Record(fields) = item else {
            return Err("A validation problem item is not a record.".to_owned());
        };
        let mut key: Option<&str> = None;
        let mut message: Option<&str> = None;
        for (name, val) in fields {
            match (name.as_str(), val) {
                ("key", Val::String(text)) => key = Some(text.as_str()),
                ("message", Val::String(text)) => message = Some(text.as_str()),
                _ => {}
            }
        }
        let (Some(key), Some(message)) = (key, message) else {
            return Err("A validation problem record is missing `key` or `message`.".to_owned());
        };
        let trimmed_key = truncate_utf8(key.trim(), MAX_VALIDATION_KEY_BYTES).to_owned();
        let trimmed_message = truncate_utf8(message.trim(), MAX_VALIDATION_MESSAGE_BYTES);
        let final_message = if trimmed_message.is_empty() {
            "Invalid setting value.".to_owned()
        } else {
            trimmed_message.to_owned()
        };
        problems.push(SettingProblem {
            key: trimmed_key,
            message: final_message,
        });
    }
    Ok(problems)
}

fn truncate_utf8(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// A component value of `shape` as JSON, within the language's limits.
fn to_json(shape: &Shape, val: &Val, depth: usize) -> Result<Value, String> {
    if depth > MAX_DEPTH {
        return Err(format!("it nests deeper than {MAX_DEPTH} levels"));
    }
    let mismatch = || Err("it is not of the function's type".to_owned());
    let number = |n: f64| {
        Number::from_f64(n)
            .map(Value::Number)
            .ok_or_else(|| "it holds a number that is not finite".to_owned())
    };
    match (shape, val) {
        (Shape::Bool, Val::Bool(b)) => Ok(Value::Bool(*b)),
        (Shape::S8, Val::S8(n)) => Ok(Value::from(*n)),
        (Shape::S16, Val::S16(n)) => Ok(Value::from(*n)),
        (Shape::S32, Val::S32(n)) => Ok(Value::from(*n)),
        (Shape::S64 | Shape::Time, Val::S64(n)) => Ok(Value::from(*n)),
        (Shape::U8, Val::U8(n)) => Ok(Value::from(*n)),
        (Shape::U16, Val::U16(n)) => Ok(Value::from(*n)),
        (Shape::U32, Val::U32(n)) => Ok(Value::from(*n)),
        (Shape::U64, Val::U64(n)) => i64::try_from(*n)
            .map(Value::from)
            .map_err(|_| "it holds a whole number too large for automations".to_owned()),
        (Shape::F32, Val::Float32(n)) => number(f64::from(*n)),
        (Shape::F64, Val::Float64(n)) => number(*n),
        (Shape::Char, Val::Char(c)) => Ok(Value::String(c.to_string())),
        (Shape::String | Shape::Url, Val::String(text)) | (Shape::Enum(_), Val::Enum(text)) => {
            text_value(text)
        }
        (Shape::List(item), Val::List(items)) => {
            if items.len() > MAX_LIST_ITEMS {
                return Err(format!(
                    "it holds a list of more than {MAX_LIST_ITEMS} items"
                ));
            }
            items
                .iter()
                .map(|val| to_json(item, val, depth + 1))
                .collect::<Result<Vec<_>, _>>()
                .map(Value::Array)
        }
        (Shape::Option(_), Val::Option(None)) => Ok(Value::Null),
        (Shape::Option(inner), Val::Option(Some(val))) => to_json(inner, val, depth),
        (Shape::Record(fields), Val::Record(values)) => {
            if fields.len() != values.len() {
                return mismatch();
            }
            if fields.len() > MAX_OBJECT_KEYS {
                return Err(format!(
                    "it holds an object of more than {MAX_OBJECT_KEYS} keys"
                ));
            }
            let mut object = Map::new();
            for (field, (_, val)) in fields.iter().zip(values) {
                object.insert(field.name.clone(), to_json(&field.shape, val, depth + 1)?);
            }
            Ok(Value::Object(object))
        }
        (Shape::Json, Val::String(text)) => {
            if text.len() > MAX_JSON_BYTES {
                return Err(format!(
                    "it holds `json` longer than {MAX_JSON_BYTES} bytes"
                ));
            }
            let value: Value = serde_json::from_str(text)
                .map_err(|_| "it holds `json` that is not JSON".to_owned())?;
            check_limits(&value, depth)?;
            Ok(value)
        }
        (Shape::Place, Val::Record(values)) => {
            let mut object = Map::new();
            for (name, val) in values {
                let Val::Float64(n) = val else {
                    return mismatch();
                };
                object.insert(name.clone(), number(*n)?);
            }
            if !(object.contains_key("lat") && object.contains_key("lng")) {
                return mismatch();
            }
            Ok(Value::Object(object))
        }
        _ => mismatch(),
    }
}

fn text_value(text: &str) -> Result<Value, String> {
    if text.len() > MAX_STRING_BYTES {
        return Err(format!(
            "it holds a text longer than {MAX_STRING_BYTES} bytes"
        ));
    }
    Ok(Value::String(text.to_owned()))
}

/// Whether parsed JSON keeps to the language's limits.
fn check_limits(value: &Value, depth: usize) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(format!("it nests deeper than {MAX_DEPTH} levels"));
    }
    match value {
        Value::String(text) => text_value(text).map(|_| ()),
        Value::Array(items) => {
            if items.len() > MAX_LIST_ITEMS {
                return Err(format!(
                    "it holds a list of more than {MAX_LIST_ITEMS} items"
                ));
            }
            items
                .iter()
                .try_for_each(|item| check_limits(item, depth + 1))
        }
        Value::Object(object) => {
            if object.len() > MAX_OBJECT_KEYS {
                return Err(format!(
                    "it holds an object of more than {MAX_OBJECT_KEYS} keys"
                ));
            }
            object.iter().try_for_each(|(key, item)| {
                text_value(key)?;
                check_limits(item, depth + 1)
            })
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // NFR-PLUGIN-001
    #[test]
    fn a_json_answer_longer_than_its_limit_is_refused_before_it_is_parsed() {
        let json = |text: String| answer(&Returns::Value(Shape::Json), &[Val::String(text)]);
        // Not JSON at all: refused for its length, so never parsed.
        assert_eq!(
            json("{".repeat(MAX_JSON_BYTES + 1)),
            Err(format!(
                "The plugin's answer cannot be read: it holds `json` longer than {MAX_JSON_BYTES} bytes"
            ))
        );
        // At the limit it is parsed.
        assert_eq!(
            json("{".repeat(MAX_JSON_BYTES)),
            Err("The plugin's answer cannot be read: it holds `json` that is not JSON".to_owned())
        );
        let list = format!("[{}0]", "0,".repeat(MAX_LIST_ITEMS - 1));
        assert_eq!(
            json(list).map(|value| value.as_array().map(Vec::len)),
            Ok(Some(MAX_LIST_ITEMS))
        );
    }
}
