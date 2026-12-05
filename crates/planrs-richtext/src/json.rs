//! JSON text read as a tree, bounded before it is parsed (DR-0068 (b)).
//!
//! `serde_json`'s reader recurses once per array or object, and its default
//! limit of 127 levels refuses the deepest trees a value may hold (a tree
//! nests about two levels of JSON per level of its own). The text is first
//! scanned for its nesting, linearly and without recursion, and refused when
//! it nests deeper than any tree may; only then is it read with the limit
//! lifted, so nothing recursive (the reader, a `Value`'s clone or drop) ever
//! meets hostile nesting.

use serde::Deserialize as _;
use serde_json::Value;

use crate::MAX_TYPE_DEPTH;

/// How deeply JSON text read as a tree may nest arrays and objects: two
/// levels per level of the tree, up to [`MAX_TYPE_DEPTH`] (an element is an
/// object in its parent's list, and a text's runs are three levels more: its
/// list, a run, and the run's marks), and a mark's or an attribute's value
/// as deep as a `json` attribute may nest (127 levels, the JSON reader's
/// default limit). Deeper text is refused as too deep before it is parsed.
pub const MAX_JSON_NESTING: usize = 2 * MAX_TYPE_DEPTH + 3 + MAX_VALUE_NESTING;

/// How deeply a mark's or an attribute's value may nest arrays and objects:
/// the JSON reader's default limit, so a value a `json` attribute spells
/// always reads back. A stored value nested deeper is not read (DR-0068
/// (b)): the mark reads as no mark, the attribute as absent.
pub const MAX_VALUE_NESTING: usize = 127;

/// Whether a value nests more than `most` arrays and objects, walked with a
/// stack of its own.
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

/// Why JSON text is not read.
pub(crate) enum JsonError {
    /// Not JSON.
    Malformed,
    /// Nested deeper than [`MAX_JSON_NESTING`].
    TooDeep,
}

/// Reads JSON text that nests no deeper than [`MAX_JSON_NESTING`].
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

/// Whether text opens more than `most` arrays and objects at once, counted
/// outside strings. A byte of a multi-byte UTF-8 character is never ASCII,
/// so the bytes are scanned as they are. Up to the first error the reader
/// meets, it nests no deeper than this count.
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
        // `"a\\"` is a string ending in an escaped backslash: the quote
        // after it closes the string, so the brackets after it are counted.
        let text = r#"["a\\", [[["#;
        assert!(nests_deeper(text, 3));
        assert!(!nests_deeper(text, 4));
        // An escaped quote does not close the string: what follows is in it.
        assert!(!nests_deeper(r#"["a\" [[[ "]"#, 1));
    }
}
