use serde_json::{Map, Value};

use super::MAX_INPUT_BYTES;
use super::tree::{
    Expression, ItemNode, Part, Piece, ValueNode, canonical_parts, canonical_pieces, id_node,
    item_attrs, item_node, listed_attrs, value_attrs, value_node,
};
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct JsonError;

fn attrs_object(attrs: &[(&str, &str)]) -> Value {
    Value::Object(
        attrs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), Value::from(*value)))
            .collect(),
    )
}
fn tagged(kind: &str, body: Value) -> Value {
    let mut object = Map::new();
    object.insert(kind.to_owned(), body);
    Value::Object(object)
}

fn tree_pieces(pieces: &[Piece]) -> Value {
    Value::Array(
        pieces
            .iter()
            .map(|piece| match piece {
                Piece::Text(text) => tagged("text", Value::from(text.as_str())),
                Piece::Value(value) => tagged("value", attrs_object(&value_attrs(value))),
                Piece::Column(id) => tagged("column", attrs_object(&[("id", id)])),
                Piece::User(id) => tagged("user", attrs_object(&[("id", id)])),
                Piece::Plugin(id) => tagged("plugin", attrs_object(&[("id", id)])),
                Piece::Item(item) => tagged("item", attrs_object(&item_attrs(item))),
            })
            .collect(),
    )
}
#[must_use]
pub fn to_tree_json(expression: &Expression) -> Value {
    match expression {
        Expression::Code(pieces) => tagged("code", tree_pieces(pieces)),
        Expression::Template(parts) => tagged(
            "template",
            Value::Array(
                parts
                    .iter()
                    .map(|part| match part {
                        Part::Text(text) => tagged("text", Value::from(text.as_str())),
                        Part::Value(value) => tagged("value", attrs_object(&value_attrs(value))),
                        Part::Item(item) => tagged("item", attrs_object(&item_attrs(item))),
                        Part::Code(pieces) => tagged("code", tree_pieces(pieces)),
                    })
                    .collect(),
            ),
        ),
    }
}
fn untag(value: &Value) -> Result<(&str, &Value), JsonError> {
    let object = value.as_object().ok_or(JsonError)?;
    let mut entries = object.iter();
    match (entries.next(), entries.next()) {
        (Some((kind, body)), None) => Ok((kind, body)),
        _ => Err(JsonError),
    }
}
fn attrs_of(value: &Value, nulls: bool) -> Result<Vec<(&str, &str)>, JsonError> {
    let object = match value {
        Value::Object(object) => object,
        Value::Null if nulls => return Ok(Vec::new()),
        _ => return Err(JsonError),
    };
    let mut attrs = Vec::with_capacity(object.len());
    for (name, value) in object {
        match value {
            Value::String(text) => attrs.push((name.as_str(), text.as_str())),
            Value::Null if nulls => {}
            _ => return Err(JsonError),
        }
    }
    Ok(attrs)
}
fn node(kind: &str, attrs: &[(&str, &str)]) -> Result<Piece, JsonError> {
    match kind {
        "value" => value_node(attrs).map(Piece::Value),
        "column" => id_node(kind, attrs).map(Piece::Column),
        "user" => id_node(kind, attrs).map(Piece::User),
        "plugin" => id_node(kind, attrs).map(Piece::Plugin),
        "item" => item_node(attrs).map(Piece::Item),
        _ => return Err(JsonError),
    }
    .map_err(|_| JsonError)
}

fn pieces_of_tree(items: &Value) -> Result<Vec<Piece>, JsonError> {
    let items = items.as_array().ok_or(JsonError)?;
    let mut pieces = Vec::with_capacity(items.len());
    for item in items {
        let (kind, body) = untag(item)?;
        pieces.push(match kind {
            "text" => Piece::Text(body.as_str().ok_or(JsonError)?.to_owned()),
            _ => node(kind, &attrs_of(body, false)?)?,
        });
    }
    Ok(pieces)
}
pub fn from_tree_json(json: &Value) -> Result<Expression, JsonError> {
    let (kind, body) = untag(json)?;
    match kind {
        "code" => pieces_of_tree(body).map(Expression::Code),
        "template" => {
            let items = body.as_array().ok_or(JsonError)?;
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                let (kind, body) = untag(item)?;
                parts.push(match kind {
                    "text" => Part::Text(body.as_str().ok_or(JsonError)?.to_owned()),
                    "code" => Part::Code(pieces_of_tree(body)?),
                    "value" | "item" => match node(kind, &attrs_of(body, false)?)? {
                        Piece::Value(value) => Part::Value(value),
                        Piece::Item(item) => Part::Item(item),
                        _ => return Err(JsonError),
                    },
                    _ => return Err(JsonError),
                });
            }
            Ok(Expression::Template(parts))
        }
        _ => Err(JsonError),
    }
}
fn pm_node(kind: &str, attrs: Option<Value>, content: Vec<Value>) -> Value {
    let mut object = Map::new();
    object.insert("type".into(), Value::from(kind));
    if let Some(attrs) = attrs {
        object.insert("attrs".into(), attrs);
    }
    if !content.is_empty() {
        object.insert("content".into(), Value::Array(content));
    }
    Value::Object(object)
}
fn pm_attrs(kind: &str, attrs: &[(&str, &str)]) -> Value {
    let listed = listed_attrs(kind).unwrap_or(&[]);
    Value::Object(
        listed
            .iter()
            .map(|name| {
                let value = attrs
                    .iter()
                    .find_map(|(key, value)| (key == name).then(|| Value::from(*value)))
                    .unwrap_or(Value::Null);
                ((*name).to_owned(), value)
            })
            .collect(),
    )
}

fn pm_value(value: &ValueNode) -> Value {
    pm_node(
        "value",
        Some(pm_attrs("value", &value_attrs(value))),
        Vec::new(),
    )
}

fn pm_item(item: &ItemNode) -> Value {
    pm_node(
        "item",
        Some(pm_attrs("item", &item_attrs(item))),
        Vec::new(),
    )
}

fn pm_text(text: &str) -> Value {
    let mut object = Map::new();
    object.insert("type".into(), Value::from("text"));
    object.insert("text".into(), Value::from(text));
    Value::Object(object)
}

fn pm_pieces(pieces: &[Piece]) -> Vec<Value> {
    pieces
        .iter()
        .map(|piece| match piece {
            Piece::Text(text) => pm_text(text),
            Piece::Value(value) => pm_value(value),
            Piece::Column(id) => pm_node(
                "column",
                Some(pm_attrs("column", &[("id", id)])),
                Vec::new(),
            ),
            Piece::User(id) => pm_node("user", Some(pm_attrs("user", &[("id", id)])), Vec::new()),
            Piece::Plugin(id) => pm_node(
                "plugin",
                Some(pm_attrs("plugin", &[("id", id)])),
                Vec::new(),
            ),
            Piece::Item(item) => pm_item(item),
        })
        .collect()
}
#[must_use]
pub fn to_pm_json(expression: &Expression) -> Value {
    let block = match expression.canonical() {
        Expression::Code(pieces) => pm_node("paragraph", None, pm_pieces(&pieces)),
        Expression::Template(parts) => pm_node(
            "template",
            None,
            parts
                .iter()
                .map(|part| match part {
                    Part::Text(text) => pm_text(text),
                    Part::Value(value) => pm_value(value),
                    Part::Item(item) => pm_item(item),
                    Part::Code(pieces) => pm_node("code", None, pm_pieces(pieces)),
                })
                .collect(),
        ),
    };
    pm_node("doc", None, vec![block])
}
fn pm_type(value: &Value) -> Result<(&str, &Map<String, Value>), JsonError> {
    let object = value.as_object().ok_or(JsonError)?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or(JsonError)?;
    Ok((kind, object))
}
fn pm_content(object: &Map<String, Value>) -> Result<&[Value], JsonError> {
    match object.get("content") {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(JsonError),
    }
}
fn pm_text_of(object: &Map<String, Value>) -> Result<&str, JsonError> {
    match object.get("marks") {
        None | Some(Value::Null) => {}
        Some(Value::Array(marks)) if marks.is_empty() => {}
        Some(_) => return Err(JsonError),
    }
    object.get("text").and_then(Value::as_str).ok_or(JsonError)
}
fn pm_leaf(kind: &str, object: &Map<String, Value>) -> Result<Piece, JsonError> {
    if kind == "text" {
        return Ok(Piece::Text(pm_text_of(object)?.to_owned()));
    }
    if !pm_content(object)?.is_empty() {
        return Err(JsonError);
    }
    let attrs = match object.get("attrs") {
        None => Vec::new(),
        Some(attrs) => attrs_of(attrs, true)?,
    };
    node(kind, &attrs)
}

fn pm_code(items: &[Value]) -> Result<Vec<Piece>, JsonError> {
    items
        .iter()
        .map(|item| {
            let (kind, object) = pm_type(item)?;
            pm_leaf(kind, object)
        })
        .collect()
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PmError {
    TooLarge,
    Malformed,
}
pub fn from_pm_json(json: &str) -> Result<Expression, PmError> {
    if json.len() > MAX_INPUT_BYTES {
        return Err(PmError::TooLarge);
    }
    let value = crate::json::read(json).map_err(|_| PmError::Malformed)?;
    from_pm_value(&value).map_err(|JsonError| PmError::Malformed)
}
fn from_pm_value(json: &Value) -> Result<Expression, JsonError> {
    let (kind, doc) = pm_type(json)?;
    if kind != "doc" {
        return Err(JsonError);
    }
    let block = match pm_content(doc)? {
        [] => return Ok(Expression::default()),
        [block] => block,
        _ => return Err(JsonError),
    };
    let (kind, block) = pm_type(block)?;
    let items = pm_content(block)?;
    match kind {
        "paragraph" => Ok(Expression::Code(canonical_pieces(&pm_code(items)?))),
        "template" => {
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                let (kind, object) = pm_type(item)?;
                parts.push(match kind {
                    "code" => Part::Code(pm_code(pm_content(object)?)?),
                    "text" | "value" | "item" => match pm_leaf(kind, object)? {
                        Piece::Text(text) => Part::Text(text),
                        Piece::Value(value) => Part::Value(value),
                        Piece::Item(item) => Part::Item(item),
                        _ => return Err(JsonError),
                    },
                    _ => return Err(JsonError),
                });
            }
            Ok(Expression::Template(canonical_parts(&parts)))
        }
        _ => Err(JsonError),
    }
}
