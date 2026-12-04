//! The editor's `ProseMirror` JSON, with the format's names (DR-0068 (a),
//! (c)): the mapping between the tree and the JSON is the identity on
//! names.
//!
//! - From the tree: what the value reads as ([`crate::conform`]), every
//!   attribute the element declares present (`null` when it holds no
//!   value), marks in the canonical order. So the JSON always fits the
//!   editor's schema.
//! - To the tree: as written, unknown types, attributes, and marks
//!   included; a `null` attribute is not stored. Writers conform it before
//!   anything is stored (FR-COLLAB-052).

use serde_json::{Map, Value};

use crate::Limits;
use crate::canonical::conform;
use crate::tree::depth;
use crate::tree::{Attrs, Element, Marks, Node, Text};
use crate::vocab::{self, MARK_ORDER};

/// Why `ProseMirror` JSON is not read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PmError {
    /// Not a `doc` of nodes, each an object with a string `type`.
    Malformed,
    /// Nested deeper than a stored tree may.
    TooDeep,
    /// Larger than the limit's bytes.
    TooLarge,
}

/// The `ProseMirror` JSON of a value: a `doc` holding what it reads as.
pub fn to_pm_json(nodes: &[Node]) -> Value {
    let mut doc = Map::new();
    doc.insert("type".into(), Value::from("doc"));
    let content: Vec<Value> = conform(nodes).iter().map(node_json).collect();
    if !content.is_empty() {
        doc.insert("content".into(), Value::Array(content));
    }
    Value::Object(doc)
}

fn node_json(node: &Node) -> Value {
    let mut object = Map::new();
    match node {
        Node::Text(text) => {
            object.insert("type".into(), Value::from("text"));
            object.insert("text".into(), Value::from(text.text.clone()));
            let marks: Vec<Value> = MARK_ORDER
                .iter()
                .filter_map(|mark| {
                    let value = text.marks.get(*mark)?;
                    let mut json = Map::new();
                    json.insert("type".into(), Value::from(*mark));
                    if !vocab::mark_keys(mark).is_empty() {
                        json.insert("attrs".into(), value.clone());
                    }
                    Some(Value::Object(json))
                })
                .collect();
            if !marks.is_empty() {
                object.insert("marks".into(), Value::Array(marks));
            }
        }
        Node::Element(element) => {
            object.insert("type".into(), Value::from(element.name.clone()));
            if let Some(spec) = vocab::spec(&element.name)
                && !spec.attrs.is_empty()
            {
                let attrs: Map<String, Value> = spec
                    .attrs
                    .iter()
                    .map(|attr| {
                        let value = element.attrs.get(attr.name).cloned().unwrap_or(Value::Null);
                        (attr.name.to_owned(), value)
                    })
                    .collect();
                object.insert("attrs".into(), Value::Object(attrs));
            }
            if !element.children.is_empty() {
                let content = element.children.iter().map(node_json).collect();
                object.insert("content".into(), Value::Array(content));
            }
        }
    }
    Value::Object(object)
}

/// Reads `ProseMirror` JSON text as a value; see [`from_pm_json`].
pub fn from_pm_json_str(json: &str, limits: Limits) -> Result<Vec<Node>, PmError> {
    if json.len() > limits.max_bytes {
        return Err(PmError::TooLarge);
    }
    let value: Value = serde_json::from_str(json).map_err(|_| PmError::Malformed)?;
    from_pm_json(&value, limits)
}

/// Reads a `ProseMirror` `doc` as a value, as written: a node's `type` is
/// its element's name, its `attrs` its attributes (a `null` one left out),
/// a text node's `marks` its marks (a mark's `attrs` its value, `{}`
/// without). A mark on a node that is not text is not read. A doc nested
/// deeper than `limits.max_depth`, as written or as it reads
/// ([`crate::conform`]), is refused.
pub fn from_pm_json(doc: &Value, limits: Limits) -> Result<Vec<Node>, PmError> {
    let object = doc.as_object().ok_or(PmError::Malformed)?;
    if object.get("type").and_then(Value::as_str) != Some("doc") {
        return Err(PmError::Malformed);
    }
    let nodes = content(object, 0, limits.max_depth)?;
    if depth(&conform(&nodes)) > limits.max_depth {
        return Err(PmError::TooDeep);
    }
    Ok(nodes)
}

fn content(object: &Map<String, Value>, depth: usize, most: usize) -> Result<Vec<Node>, PmError> {
    match object.get("content") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| node(item, depth + 1, most))
            .collect(),
        Some(_) => Err(PmError::Malformed),
    }
}

fn node(value: &Value, depth: usize, most: usize) -> Result<Node, PmError> {
    if depth > most {
        return Err(PmError::TooDeep);
    }
    let object = value.as_object().ok_or(PmError::Malformed)?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or(PmError::Malformed)?;
    if kind == "text" {
        let text = object
            .get("text")
            .and_then(Value::as_str)
            .ok_or(PmError::Malformed)?;
        let mut marks = Marks::new();
        match object.get("marks") {
            None | Some(Value::Null) => {}
            Some(Value::Array(items)) => {
                for item in items {
                    let mark = item.as_object().ok_or(PmError::Malformed)?;
                    let key = mark
                        .get("type")
                        .and_then(Value::as_str)
                        .ok_or(PmError::Malformed)?;
                    let attrs = match mark.get("attrs") {
                        Some(Value::Object(attrs)) => Value::Object(attrs.clone()),
                        _ => Value::Object(Map::new()),
                    };
                    marks.entry(key.to_owned()).or_insert(attrs);
                }
            }
            Some(_) => return Err(PmError::Malformed),
        }
        return Ok(Node::Text(Text {
            text: text.to_owned(),
            marks,
        }));
    }
    let attrs: Attrs = match object.get("attrs") {
        None | Some(Value::Null) => Attrs::new(),
        Some(Value::Object(attrs)) => attrs
            .iter()
            .filter(|(_, value)| !value.is_null())
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect(),
        Some(_) => return Err(PmError::Malformed),
    };
    Ok(Node::Element(Element {
        name: kind.to_owned(),
        attrs,
        children: content(object, depth, most)?,
    }))
}
