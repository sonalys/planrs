//! The tree as Yjs stores it (DR-0068 (i), `<name>.stored.json`): an
//! element is `{ "element", "attrs", "children" }`, and adjacent runs of
//! text are one Yjs text, `{ "text": [{ "insert", "attributes" }] }`,
//! whose formatting attributes are the runs' marks.

use serde_json::{Map, Value};

use crate::tree::{Attrs, Element, Marks, Node, Text};
use crate::{MAX_TYPE_DEPTH, WALK_DEPTH};

/// Why stored JSON is not read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoredError {
    Malformed,
    TooDeep,
}

/// The stored shape of a value. Empty runs are not stored.
pub fn to_stored_json(nodes: &[Node]) -> Value {
    Value::Array(stored_children(nodes, 0))
}

fn stored_children(nodes: &[Node], depth: usize) -> Vec<Value> {
    let mut out = Vec::new();
    if depth > WALK_DEPTH {
        return out;
    }
    let mut delta: Vec<Value> = Vec::new();
    let flush = |delta: &mut Vec<Value>, out: &mut Vec<Value>| {
        if !delta.is_empty() {
            let mut text = Map::new();
            text.insert("text".into(), Value::Array(std::mem::take(delta)));
            out.push(Value::Object(text));
        }
    };
    for node in nodes {
        match node {
            Node::Text(text) => {
                if text.text.is_empty() {
                    continue;
                }
                let mut insert = Map::new();
                insert.insert("insert".into(), Value::from(text.text.clone()));
                if !text.marks.is_empty() {
                    let attributes: Map<String, Value> = text
                        .marks
                        .iter()
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect();
                    insert.insert("attributes".into(), Value::Object(attributes));
                }
                delta.push(Value::Object(insert));
            }
            Node::Element(element) => {
                flush(&mut delta, &mut out);
                let mut object = Map::new();
                object.insert("element".into(), Value::from(element.name.clone()));
                if !element.attrs.is_empty() {
                    let attrs: Map<String, Value> = element
                        .attrs
                        .iter()
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect();
                    object.insert("attrs".into(), Value::Object(attrs));
                }
                let children = stored_children(&element.children, depth + 1);
                if !children.is_empty() {
                    object.insert("children".into(), Value::Array(children));
                }
                out.push(Value::Object(object));
            }
        }
    }
    flush(&mut delta, &mut out);
    out
}

/// Reads the stored shape back as a tree. An insert that is not a string
/// (an embed) is not read.
pub fn from_stored_json(value: &Value) -> Result<Vec<Node>, StoredError> {
    children(value, 0)
}

/// The nodes of a list at `depth` (the top list at 0): each is a shared
/// type one level deeper, a Yjs text as much as an element, and none may
/// lie deeper than `MAX_TYPE_DEPTH`.
fn children(value: &Value, depth: usize) -> Result<Vec<Node>, StoredError> {
    let items = value.as_array().ok_or(StoredError::Malformed)?;
    if !items.is_empty() && depth >= MAX_TYPE_DEPTH {
        return Err(StoredError::TooDeep);
    }
    let mut out = Vec::new();
    for item in items {
        let object = item.as_object().ok_or(StoredError::Malformed)?;
        if let Some(name) = object.get("element") {
            let name = name.as_str().ok_or(StoredError::Malformed)?;
            let attrs: Attrs = match object.get("attrs") {
                None => Attrs::new(),
                Some(Value::Object(attrs)) => attrs
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect(),
                Some(_) => return Err(StoredError::Malformed),
            };
            let children = match object.get("children") {
                None => Vec::new(),
                Some(nested) => children(nested, depth + 1)?,
            };
            out.push(Node::Element(Element {
                name: name.to_owned(),
                attrs,
                children,
            }));
        } else {
            let delta = object
                .get("text")
                .and_then(Value::as_array)
                .ok_or(StoredError::Malformed)?;
            for insert in delta {
                let insert = insert.as_object().ok_or(StoredError::Malformed)?;
                let Some(text) = insert.get("insert").and_then(Value::as_str) else {
                    continue;
                };
                let marks: Marks = match insert.get("attributes") {
                    None => Marks::new(),
                    Some(Value::Object(attributes)) => attributes
                        .iter()
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect(),
                    Some(_) => return Err(StoredError::Malformed),
                };
                out.push(Node::Text(Text {
                    text: text.to_owned(),
                    marks,
                }));
            }
        }
    }
    Ok(out)
}
