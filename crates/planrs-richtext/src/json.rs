use serde::Deserialize as _;
use serde_json::Value;

use crate::MAX_TYPE_DEPTH;
pub const MAX_JSON_NESTING: usize = 2 * MAX_TYPE_DEPTH + 3 + MAX_VALUE_NESTING;
pub const MAX_VALUE_NESTING: usize = 127;
pub(crate) fn value_nests_deeper(value: &Value, most: usize) -> bool {
    let mut stack = vec![(value, 0_usize)];
    while let Some((value, depth)) = stack.pop() {
        let children: Box<dyn Iterator<Item = &Value>> = match value {
            Value::Array(items) => Box::new(items.iter()),
            Value::Object(object) => Box::new(object.values()),
            _ => continue,
        };
        if depth + 1 > most {
            return true;
        }
        stack.extend(children.map(|child| (child, depth + 1)));
    }
    false
}
pub(crate) enum JsonError {
    Malformed,
    TooDeep,
}
pub(crate) fn read(text: &str) -> Result<Value, JsonError> {
    if nests_deeper(text, MAX_JSON_NESTING) {
        return Err(JsonError::TooDeep);
    }
    let mut reader = serde_json::Deserializer::from_str(text);
    reader.disable_recursion_limit();
    let value = Value::deserialize(&mut reader).map_err(|_| JsonError::Malformed)?;
    reader.end().map_err(|_| JsonError::Malformed)?;
    Ok(value)
}
fn nests_deeper(text: &str, most: usize) -> bool {
    let mut depth = 0_usize;
    let mut in_string = false;
    let mut escaped = false;
    for &byte in text.as_bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                if depth > most {
                    return true;
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::nests_deeper;

    #[test]
    fn brackets_after_a_string_ending_in_an_escaped_backslash_count() {
        let text = r#"["a\\", [[["#;
        assert!(nests_deeper(text, 3));
        assert!(!nests_deeper(text, 4));
        assert!(!nests_deeper(r#"["a\" [[[ "]"#, 1));
    }
}
