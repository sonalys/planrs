use std::collections::BTreeMap;

use serde_json::{Map, Value};

use crate::json::{self, JsonError};
use crate::tree::{Attrs, Element, Marks, Node, Run, Text};
use crate::{MAX_TYPE_DEPTH, WALK_DEPTH};
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoredError {
    Malformed,
    TooDeep,
    Embed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Embeds {
    Skip,
    Refuse,
}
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
pub fn from_stored_json(value: &Value) -> Result<Vec<Node>, StoredError> {
    children(value, 0, Embeds::Skip)
}
pub fn from_stored_json_str(json: &str, embeds: Embeds) -> Result<Vec<Node>, StoredError> {
    let value = json::read(json).map_err(|error| match error {
        JsonError::Malformed => StoredError::Malformed,
        JsonError::TooDeep => StoredError::TooDeep,
    })?;
    children(&value, 0, embeds)
}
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
