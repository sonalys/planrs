use serde_json::{Map, Value};

use crate::Limits;
use crate::canonical::conform;
use crate::json::{self, JsonError};
use crate::tree::{Attrs, Element, Marks, Node, Run, Text, depth};
use crate::vocab::{self, MARK_ORDER};
use crate::xml::{
    MARK_COPY_FACTOR, mark_cost_of, normalize_element_attrs, normalize_marks,
    serialized_len_exceeds, without_forbidden,
};
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PmError {
    Malformed,
    TooDeep,
    TooLarge,
}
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
pub fn from_pm_json_str(json: &str, limits: Limits) -> Result<Vec<Node>, PmError> {
    if json.len() > limits.max_bytes {
        return Err(PmError::TooLarge);
    }
    let value = json::read(json).map_err(|error| match error {
        JsonError::Malformed => PmError::Malformed,
        JsonError::TooDeep => PmError::TooDeep,
    })?;
    from_pm_json(&value, limits)
}
pub fn from_pm_json(doc: &Value, limits: Limits) -> Result<Vec<Node>, PmError> {
    let object = doc.as_object().ok_or(PmError::Malformed)?;
    if object.get("type").and_then(Value::as_str) != Some("doc") {
        return Err(PmError::Malformed);
    }
    let nodes = content(object, 0, limits.max_depth)?;
    let budget = limits.max_bytes.saturating_mul(MARK_COPY_FACTOR);
    if mark_copy_exceeds(&nodes, budget) || serialized_len_exceeds(&nodes, limits.max_bytes) {
        return Err(PmError::TooLarge);
    }
    if depth(&conform(&nodes)) > limits.max_depth {
        return Err(PmError::TooDeep);
    }
    Ok(nodes)
}

fn mark_copy_exceeds(nodes: &[Node], budget: usize) -> bool {
    let mut copied = 0usize;
    let mut stack = vec![nodes];
    while let Some(slice) = stack.pop() {
        for node in slice {
            match node {
                Node::Text(text) => {
                    for run in &text.runs {
                        copied = copied.saturating_add(mark_cost_of(&run.marks));
                        if copied > budget {
                            return true;
                        }
                    }
                }
                Node::Element(element) => {
                    if !element.children.is_empty() {
                        stack.push(&element.children);
                    }
                }
            }
        }
    }
    false
}

fn content(object: &Map<String, Value>, depth: usize, most: usize) -> Result<Vec<Node>, PmError> {
    match object.get("content") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut nodes: Vec<Node> = Vec::with_capacity(items.len());
            for item in items {
                match node(item, depth + 1, most)? {
                    Read::Empty => {}
                    Read::Run(run) => match nodes.last_mut() {
                        Some(Node::Text(text)) => match text.runs.last_mut() {
                            Some(last) if last.marks == run.marks => last.text.push_str(&run.text),
                            _ => text.runs.push(run),
                        },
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
enum Read {
    Empty,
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
                    if json::value_nests_deeper(&attrs, crate::MAX_VALUE_NESTING) {
                        continue;
                    }
                    marks.entry(key.to_owned()).or_insert(attrs);
                }
            }
            Some(_) => return Err(PmError::Malformed),
        }
        let clean = without_forbidden(text);
        if clean.is_empty() {
            return Ok(Read::Empty);
        }
        return Ok(Read::Run(Run {
            text: clean,
            marks: normalize_marks(marks),
        }));
    }
    let raw_attrs: Attrs = match object.get("attrs") {
        None | Some(Value::Null) => Attrs::new(),
        Some(Value::Object(attrs)) => attrs
            .iter()
            .filter(|(_, value)| {
                !value.is_null() && !json::value_nests_deeper(value, crate::MAX_VALUE_NESTING)
            })
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect(),
        Some(_) => return Err(PmError::Malformed),
    };
    let attrs = normalize_element_attrs(kind, raw_attrs);
    Ok(Read::Element(Node::Element(Element {
        name: kind.to_owned(),
        attrs,
        children: content(object, depth, most)?,
    })))
}
