//! Numbers as JavaScript holds and spells them (DR-0068 (b)): a value Yjs
//! stores is a JavaScript value, so a number in a mark's value or in an
//! attribute the format does not list is a double. The core reads every
//! such number as the double nearest it, holds a whole one of magnitude at
//! most 2^53 − 1 as that integer, and spells any other as
//! `JSON.stringify` does, so a JavaScript implementation reads and spells
//! the same.
//!
//! `serde_json`'s `float_roundtrip` feature is load-bearing here: without
//! it a decimal does not read as the nearest double.

use serde_json::{Number, Value};

/// The largest integer a JavaScript number holds exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A number as JavaScript holds it: the double nearest it, and a whole one
/// of magnitude at most 2^53 − 1 as that integer (so `2.0` is 2, `-0` is 0,
/// and 9007199254740993 is the double 9007199254740992).
pub fn javascript_number(number: &Number) -> Value {
    let Some(float) = number.as_f64() else {
        return Value::Number(number.clone());
    };
    if float.fract() == 0.0 && float.abs() <= MAX_SAFE_INTEGER {
        // Whole and in range: the conversion is exact.
        #[allow(clippy::cast_possible_truncation)]
        return Value::from(float as i64);
    }
    Number::from_f64(float).map_or(Value::Null, Value::Number)
}

/// Holds every number of a value as JavaScript holds it
/// ([`javascript_number`]), however deep the value nests. The core applies
/// it to every value it reads from XML or the stored shape; a bridge from
/// Yrs must apply it to what it reads too, so that tree → canonical form →
/// tree is the identity for a mark's value (an attribute the format does
/// not list reads back as text).
pub fn javascript_numbers(value: &mut Value) {
    let mut stack = vec![value];
    while let Some(value) = stack.pop() {
        match value {
            Value::Number(number) => {
                let held = javascript_number(number);
                *value = held;
            }
            Value::Array(items) => stack.extend(items.iter_mut()),
            Value::Object(object) => stack.extend(object.values_mut()),
            _ => {}
        }
    }
}

/// A number as `JSON.stringify` spells it: a whole one of magnitude at most
/// 2^53 − 1 as that integer, any other as ECMAScript's `Number::toString`
/// spells the double nearest it.
pub fn javascript_number_text(number: &Number) -> String {
    match javascript_number(number) {
        Value::Number(held) if held.is_f64() => ecmascript_number(held.as_f64().unwrap_or(0.0)),
        held => held.to_string(),
    }
}

/// A double as ECMAScript's `Number::toString` spells it: its shortest
/// round-trip digits, plainly from 1e-6 to below 1e21 (`0.000001`,
/// `123456789012345680000`) and in exponent form otherwise (`1e+300`,
/// `1.5e-7`); zero as `0`.
fn ecmascript_number(float: f64) -> String {
    if float == 0.0 || !float.is_finite() {
        return "0".to_owned();
    }
    let sign = if float < 0.0 { "-" } else { "" };
    // Rust spells a double's shortest round-trip digits, the digits
    // ECMAScript picks: `d.ddd` and the exponent of the first digit.
    let scientific = format!("{:e}", float.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = i64::try_from(digits.len()).unwrap_or(i64::MAX);
    // The value is 0.digits × 10^n.
    let n = exponent.parse::<i64>().unwrap_or(0) + 1;
    let at = |count: i64| usize::try_from(count).unwrap_or(0);
    let split = |index: usize| digits.split_at(index.min(digits.len()));
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat(at(n - k)))
    } else if 0 < n && n <= 21 {
        let (whole, fraction) = split(at(n));
        format!("{whole}.{fraction}")
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(at(-n)))
    } else {
        let power = n - 1;
        let power = if power >= 0 {
            format!("+{power}")
        } else {
            power.to_string()
        };
        let (first, rest) = split(1);
        if rest.is_empty() {
            format!("{first}e{power}")
        } else {
            format!("{first}.{rest}e{power}")
        }
    };
    format!("{sign}{body}")
}
