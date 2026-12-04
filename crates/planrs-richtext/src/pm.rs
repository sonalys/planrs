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
use crate::tree::{Attrs, Element, Marks, Node, Run, Text, depth};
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
    let mut content = Vec::new();
    nodes_json(&conform(nodes), &mut content);
    if !content.is_empty() {
        doc.insert("content".into(), Value::Array(content));
    }
    Value::Object(doc)
}

/// The JSON of nodes: an element as one node, a text as one text node per
/// run.
fn nodes_json(nodes: &[Node], out: &mut Vec<Value>) {
    for node in nodes {
        match node {
            Node::Text(text) => out.extend(text.runs.iter().map(run_json)),
            Node::Element(element) => out.push(element_json(element)),
        }
    }
}

fn run_json(run: &Run) -> Value {
    let mut object = Map::new();
    object.insert("type".into(), Value::from("text"));
    object.insert("text".into(), Value::from(run.text.clone()));
    let marks: Vec<Value> = MARK_ORDER
        .iter()
        .filter_map(|mark| {
            let value = run.marks.get(*mark)?;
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
    Value::Object(object)
}

fn element_json(element: &Element) -> Value {
    let mut object = Map::new();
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
        let mut content = Vec::new();
        nodes_json(&element.children, &mut content);
        object.insert("content".into(), Value::Array(content));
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
        Some(Value::Array(items)) => {
            // Adjacent text nodes are the runs of one text.
            let mut nodes: Vec<Node> = Vec::with_capacity(items.len());
            for item in items {
                match node(item, depth + 1, most)? {
                    Read::Run(run) => match nodes.last_mut() {
                        Some(Node::Text(text)) => text.runs.push(run),
                        _ => nodes.push(Node::Text(Text { runs: vec![run] })),
                    },
                    Read::Element(element) => nodes.push(element),
                }
            }
            Ok(nodes)
        }
        Some(_) => Err(PmError::Malformed),
    }
}

/// A node of the JSON: a run of text, or an element.
enum Read {
    Run(Run),
    Element(Node),
}

fn node(value: &Value, depth: usize, most: usize) -> Result<Read, PmError> {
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
        return Ok(Read::Run(Run {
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
    Ok(Read::Element(Node::Element(Element {
        name: kind.to_owned(),
        attrs,
        children: content(object, depth, most)?,
    })))
}
