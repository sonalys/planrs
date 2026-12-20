use std::collections::BTreeMap;

use planrs_richtext::expression::{
    Expression, Part as TemplatePart, Piece, ValueAt, ValueNode, read, write,
};
use serde_json::Value;

use crate::model::{
    Automation, FLOW_FIELD, FUNCTIONS_FIELD, Handle, RULES_FIELD, RuleAction, Slot, has_rules,
};
const UNNAMED_COLUMN: &str = "Column";
fn insert_column_labels(
    labels: &mut BTreeMap<String, String>,
    fields: &BTreeMap<String, Slot>,
    source: Option<&Value>,
) {
    let names = source
        .and_then(|source| source.get("fields"))
        .and_then(Value::as_object);
    for field in fields.keys() {
        if field.starts_with("v_col_") {
            let label = names
                .and_then(|map| map.get(field))
                .and_then(Value::as_str)
                .filter(|label| !label.is_empty())
                .unwrap_or(UNNAMED_COLUMN);
            labels.insert(field.clone(), label.to_owned());
        }
    }
}

fn collect_let_labels(actions: &[RuleAction], labels: &mut BTreeMap<String, String>) {
    for action in actions {
        match action {
            RuleAction::Let { name, trace, .. } if name.starts_with('_') => {
                if let Some(label) = trace
                    .as_ref()
                    .and_then(|meta| meta.label.as_deref())
                    .filter(|label| !label.is_empty())
                {
                    labels.insert(name.clone(), label.to_owned());
                }
            }
            RuleAction::ForEach { then, .. } => collect_let_labels(then, labels),
            RuleAction::If {
                then, else_then, ..
            } => {
                collect_let_labels(then, labels);
                collect_let_labels(else_then, labels);
            }
            _ => {}
        }
    }
}
#[must_use]
pub fn labels_of(automation: &Automation) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::new();
    for (name, handle) in &automation.context {
        let label = match handle {
            Handle::Property {
                name,
                path,
                block,
                typed,
                ..
            } => {
                if block.is_some() {
                    if let Some(label) = handle.label().filter(|label| !label.is_empty()) {
                        label.to_owned()
                    } else if *typed || handle.source_kind() == Some("cell") {
                        UNNAMED_COLUMN.to_owned()
                    } else {
                        std::iter::once(name.as_str())
                            .chain(path.iter().map(String::as_str))
                            .collect::<Vec<_>>()
                            .join(" › ")
                    }
                } else {
                    std::iter::once(name.as_str())
                        .chain(path.iter().map(String::as_str))
                        .collect::<Vec<_>>()
                        .join(" › ")
                }
            }
            Handle::Object { fields, source, .. } => {
                insert_column_labels(&mut labels, fields, source.as_ref());
                let fallback = if handle.source_kind() == Some("row") {
                    "a row"
                } else {
                    "an entry"
                };
                handle.label().unwrap_or(fallback).to_owned()
            }
            Handle::List { fields, source, .. } => {
                insert_column_labels(&mut labels, fields, source.as_ref());
                let fallback = if handle.source_kind() == Some("table") {
                    "the table"
                } else {
                    "the checklist"
                };
                handle.label().unwrap_or(fallback).to_owned()
            }
        };
        labels.insert(name.clone(), label);
    }
    labels.extend(crate::dsl::document::catalog_labels(
        &crate::plugins::catalog(),
    ));
    for rule in &automation.rules {
        collect_let_labels(&rule.then, &mut labels);
    }
    for func in &automation.functions {
        collect_let_labels(&func.then, &mut labels);
    }
    labels
}
fn mapped<'a>(ids: &'a BTreeMap<String, String>, id: &str) -> Option<&'a str> {
    if let Some(to) = ids.get(id) {
        return Some(to.as_str());
    }
    let lower = id.to_ascii_lowercase();
    if lower != id
        && let Some(to) = ids.get(&lower)
    {
        return Some(to.as_str());
    }
    ids.iter()
        .find(|(from, _)| from.eq_ignore_ascii_case(id))
        .map(|(_, to)| to.as_str())
}

fn moved(value: &mut ValueNode, ids: &BTreeMap<String, String>) -> bool {
    let mut changed = false;
    if let Some(to) = mapped(ids, &value.doc)
        && value.doc != to
    {
        to.clone_into(&mut value.doc);
        changed = true;
    }
    if let ValueAt::Row { row, .. } | ValueAt::Cell { row, .. } = &mut value.at
        && let Some(to) = mapped(ids, row.as_str())
        && row.as_str() != to
    {
        to.clone_into(row);
        changed = true;
    }
    changed
}
fn moved_document(text: &str, ids: &BTreeMap<String, String>) -> String {
    let Ok(mut document) = read(text) else {
        return text.to_owned();
    };
    let pieces = |pieces: &mut Vec<Piece>| -> bool {
        let mut changed = false;
        for piece in pieces {
            if let Piece::Value(value) = piece {
                changed |= moved(value, ids);
            }
        }
        changed
    };
    let changed = match &mut document {
        Expression::Code(code) => pieces(code),
        Expression::Template(parts) => {
            let mut changed = false;
            for part in parts {
                match part {
                    TemplatePart::Value(value) => changed |= moved(value, ids),
                    TemplatePart::Code(code) => changed |= pieces(code),
                    TemplatePart::Text(_) | TemplatePart::Item(_) => {}
                }
            }
            changed
        }
    };
    if changed {
        write(&document)
    } else {
        text.to_owned()
    }
}

fn rewrite_handle(handle: &mut Value, ids: &BTreeMap<String, String>) {
    let Some(map) = handle.as_object_mut() else {
        return;
    };
    if let Some(Value::String(doc)) = map.get_mut("document")
        && let Some(to) = mapped(ids, doc)
    {
        to.clone_into(doc);
    }
    if let Some(Value::Object(fields)) = map.get_mut("fields") {
        for slot in fields.values_mut() {
            if let Some(Value::String(doc)) = slot.get_mut("document")
                && let Some(to) = mapped(ids, doc)
            {
                to.clone_into(doc);
            }
        }
    }
}

#[must_use]
pub fn rewrite_document_id(stored: &Value, old_doc_id: &str, new_doc_id: &str) -> Value {
    if old_doc_id == new_doc_id || old_doc_id.is_empty() || new_doc_id.is_empty() {
        return stored.clone();
    }
    let ids = BTreeMap::from([(old_doc_id.to_owned(), new_doc_id.to_owned())]);
    rewrite_ids(stored, &ids)
}

#[must_use]
pub fn rewrite_ids(stored: &Value, ids: &BTreeMap<String, String>) -> Value {
    fn rewrite_condition(condition: &mut Value, ids: &BTreeMap<String, String>) {
        match condition {
            Value::String(text) => {
                *text = moved_document(text, ids);
            }
            Value::Object(map) => {
                if let Some(Value::String(expr)) = map.get_mut("expr") {
                    *expr = moved_document(expr, ids);
                }
                if let Some(item) = map.get_mut("item") {
                    rewrite_condition(item, ids);
                }
                if let Some(Value::Array(items)) = map.get_mut("items") {
                    for child in items {
                        rewrite_condition(child, ids);
                    }
                }
            }
            _ => {}
        }
    }
    fn actions(then: &mut Value, ids: &BTreeMap<String, String>) {
        let Some(then) = then.as_array_mut() else {
            return;
        };
        for action in then {
            for key in [
                "value",
                "list",
                "title",
                "body",
                "recipient",
                "action_label",
                "link",
            ] {
                if let Some(Value::String(text)) = action.get_mut(key) {
                    *text = moved_document(text, ids);
                }
            }
            if let Some(Value::Object(link)) = action.get_mut("link") {
                for key in ["$ref", "section"] {
                    if let Some(Value::String(id)) = link.get_mut(key)
                        && let Some(to) = mapped(ids, id.trim())
                    {
                        to.clone_into(id);
                    }
                }
            }
            if let Some(condition) = action.get_mut("condition") {
                rewrite_condition(condition, ids);
            }
            if let Some(target) = action
                .get_mut("target")
                .and_then(|target| target.get_mut("value"))
            {
                for key in ["doc", "row"] {
                    if let Some(Value::String(id)) = target.get_mut(key)
                        && let Some(to) = mapped(ids, id)
                    {
                        to.clone_into(id);
                    }
                }
            }
            if let Some(inner) = action.get_mut("then") {
                actions(inner, ids);
            }
            if let Some(inner) = action.get_mut("else") {
                actions(inner, ids);
            }
        }
    }
    fn rewrite_flow_value(val: &mut Value, ids: &BTreeMap<String, String>) {
        match val {
            Value::String(text) => {
                if text.trim_start().starts_with("<expression") {
                    *text = moved_document(text, ids);
                }
            }
            Value::Array(items) => {
                for item in items {
                    rewrite_flow_value(item, ids);
                }
            }
            Value::Object(map) => {
                let has_ref = map.contains_key("$ref");
                for key in ["doc", "row"] {
                    if let Some(Value::String(id)) = map.get_mut(key)
                        && let Some(to) = mapped(ids, id)
                    {
                        to.clone_into(id);
                    }
                }
                if has_ref {
                    for key in ["$ref", "section"] {
                        if let Some(Value::String(id)) = map.get_mut(key)
                            && let Some(to) = mapped(ids, id.trim())
                        {
                            to.clone_into(id);
                        }
                    }
                }
                for child in map.values_mut() {
                    rewrite_flow_value(child, ids);
                }
            }
            _ => {}
        }
    }
    let mut stored = stored.clone();
    if ids.is_empty() || crate::parse(&stored).is_err() {
        return stored;
    }
    if !has_rules(&stored) {
        if let Some(context) = stored.get_mut("context").and_then(Value::as_object_mut) {
            for handle in context.values_mut() {
                rewrite_handle(handle, ids);
            }
        }
        return stored;
    }
    if let Some(rules) = stored.get_mut(RULES_FIELD).and_then(Value::as_array_mut) {
        for rule in rules {
            if let Some(Value::String(on)) = rule.get_mut("on") {
                *on = moved_document(on, ids);
            }
            if let Some(conditions) = rule.get_mut("if").and_then(Value::as_array_mut) {
                for condition in conditions {
                    rewrite_condition(condition, ids);
                }
            }
            if let Some(then) = rule.get_mut("then") {
                actions(then, ids);
            }
        }
    }
    if let Some(functions) = stored
        .get_mut(FUNCTIONS_FIELD)
        .and_then(Value::as_array_mut)
    {
        for func in functions {
            if let Some(then) = func.get_mut("then") {
                actions(then, ids);
            }
        }
    }
    if let Some(flow) = stored.get_mut(FLOW_FIELD) {
        rewrite_flow_value(flow, ids);
    }
    stored
}
