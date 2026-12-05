//! The tree as Yjs stores it (DR-0068 (i), `<name>.stored.json`): an
//! element is `{ "element", "attrs", "children" }`, and a text is
//! `{ "text": [{ "insert", "attributes" }] }`, whose formatting attributes
//! are its runs' marks. Each text of the tree is one Yjs text.

use std::collections::BTreeMap;

use serde_json::{Map, Value};

use crate::json::{self, JsonError};
use crate::tree::{Attrs, Element, Marks, Node, Run, Text};
use crate::{MAX_TYPE_DEPTH, WALK_DEPTH};

/// Why stored JSON is not read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoredError {
    Malformed,
    TooDeep,
    /// A text holds a Yjs embed, and the read refuses one ([`Embeds::Refuse`]).
    Embed,
}

/// What a read does with a Yjs embed: an insert of a text that is not a
/// string. A text holding one reads with offsets short of Yrs's (DR-0068
/// (b)), so a reader that checks a tree before it is bound or diffed
/// refuses it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Embeds {
    /// Leave it out, as [`from_stored_json`] does.
    Skip,
    /// Refuse the tree: [`StoredError::Embed`]. A strict read refuses a
    /// mark's or an attribute's value nested past
    /// [`crate::MAX_VALUE_NESTING`] too ([`StoredError::TooDeep`]), where a
    /// tolerant one leaves it out: the tree is not the format as stored.
    Refuse,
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
    for node in nodes {
        let mut object = Map::new();
        match node {
            Node::Text(text) => {
                let delta: Vec<Value> = text
                    .runs
                    .iter()
                    .filter(|run| !run.text.is_empty())
                    .map(|run| {
                        let mut insert = Map::new();
                        insert.insert("insert".into(), Value::from(run.text.clone()));
                        if !run.marks.is_empty() {
                            let attributes: Map<String, Value> = run
                                .marks
                                .iter()
                                .map(|(key, value)| (key.clone(), value.clone()))
                                .collect();
                            insert.insert("attributes".into(), Value::Object(attributes));
                        }
                        Value::Object(insert)
                    })
                    .collect();
                object.insert("text".into(), Value::Array(delta));
            }
            Node::Element(element) => {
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
            }
        }
        out.push(Value::Object(object));
    }
    out
}

/// Reads the stored shape back as a tree. An insert that is not a string
/// (an embed) is not read. Every number of an attribute or a mark's value
/// reads as JavaScript holds it ([`crate::javascript_numbers`]: `2.0` is 2,
/// 9007199254740993 the double 9007199254740992), as from XML, so that
/// tree → canonical form → tree is the identity for a mark's value (an
/// attribute the format does not list reads back as text); the bridge from
/// Yrs (`src/crdt/rich_text_bridge.rs`, package 4a) reads its values the
/// same way.
pub fn from_stored_json(value: &Value) -> Result<Vec<Node>, StoredError> {
    children(value, 0, Embeds::Skip)
}

/// Reads stored JSON text as a tree, as [`from_stored_json`] does, with
/// embeds as `embeds` says. The text is bounded before it is parsed: one
/// nested deeper than [`crate::MAX_JSON_NESTING`] is too deep, so no tree
/// a value may hold is refused and no nesting stops the reader. It takes
/// no size limit: a tree is what the core or a binding already holds.
pub fn from_stored_json_str(json: &str, embeds: Embeds) -> Result<Vec<Node>, StoredError> {
    let value = json::read(json).map_err(|error| match error {
        JsonError::Malformed => StoredError::Malformed,
        JsonError::TooDeep => StoredError::TooDeep,
    })?;
    children(&value, 0, embeds)
}

/// An element's attributes or a run's marks as read: each value with its
/// numbers as JavaScript holds them, and none that nests deeper than
/// [`crate::MAX_VALUE_NESTING`] (DR-0068 (b)): a tolerant read leaves it
/// out (such a mark reads as no mark, as one of the wrong type does, and
/// such an attribute as absent), so the tree never holds a value its
/// spelling could not read back; a strict read refuses the tree.
fn readable(
    entries: &Map<String, Value>,
    embeds: Embeds,
) -> Result<BTreeMap<String, Value>, StoredError> {
    let mut read = BTreeMap::new();
    for (key, value) in entries {
        if json::value_nests_deeper(value, crate::MAX_VALUE_NESTING) {
            if embeds == Embeds::Refuse {
                return Err(StoredError::TooDeep);
            }
            continue;
        }
        let mut value = value.clone();
        crate::javascript_numbers(&mut value);
        read.insert(key.clone(), value);
    }
    Ok(read)
}

/// The nodes of a list at `depth` (the top list at 0): each is a shared
/// type one level deeper, a Yjs text as much as an element, and none may
/// lie deeper than `MAX_TYPE_DEPTH`.
fn children(value: &Value, depth: usize, embeds: Embeds) -> Result<Vec<Node>, StoredError> {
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
                Some(Value::Object(attrs)) => readable(attrs, embeds)?,
                Some(_) => return Err(StoredError::Malformed),
            };
            let children = match object.get("children") {
                None => Vec::new(),
                Some(nested) => children(nested, depth + 1, embeds)?,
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
            let mut runs = Vec::with_capacity(delta.len());
            for insert in delta {
                let insert = insert.as_object().ok_or(StoredError::Malformed)?;
                let text = match insert.get("insert") {
                    Some(Value::String(text)) => text,
                    Some(_) if embeds == Embeds::Refuse => return Err(StoredError::Embed),
                    _ => continue,
                };
                let marks: Marks = match insert.get("attributes") {
                    None => Marks::new(),
                    Some(Value::Object(attributes)) => readable(attributes, embeds)?,
                    Some(_) => return Err(StoredError::Malformed),
                };
                runs.push(Run {
                    text: text.to_owned(),
                    marks,
                });
            }
            out.push(Node::Text(Text { runs }));
        }
    }
    Ok(out)
}
