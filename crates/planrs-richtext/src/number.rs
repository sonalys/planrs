use serde_json::{Number, Value};
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
pub fn javascript_number(number: &Number) -> Value {
    let Some(float) = number.as_f64() else {
        return Value::Number(number.clone());
    };
    if float.fract() == 0.0 && float.abs() <= MAX_SAFE_INTEGER {
        #[allow(clippy::cast_possible_truncation)]
        return Value::from(float as i64);
    }
    Number::from_f64(float).map_or(Value::Null, Value::Number)
}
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
pub fn javascript_number_text(number: &Number) -> String {
    match javascript_number(number) {
        Value::Number(held) if held.is_f64() => ecmascript_number(held.as_f64().unwrap_or(0.0)),
        held => held.to_string(),
    }
}
fn ecmascript_number(float: f64) -> String {
    if float == 0.0 || !float.is_finite() {
        return "0".to_owned();
    }
    let sign = if float < 0.0 { "-" } else { "" };
    let scientific = format!("{:e}", float.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = i64::try_from(digits.len()).unwrap_or(i64::MAX);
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
