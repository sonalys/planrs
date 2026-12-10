//! Display labels (`labels_of`) and copy-time document/row ID rewriting
//! (`rewrite_ids`) for automations stored with rules (`FR-AUTO-129`,
//! `FR-AUTO-225`, `DR-0074`).

use std::collections::BTreeMap;

use planrs_richtext::expression::{
    Expression, Part as TemplatePart, Piece, ValueAt, ValueNode, read, write,
};
use serde_json::Value;

use crate::model::{
    Automation, FLOW_FIELD, FUNCTIONS_FIELD, Handle, RULES_FIELD, RuleAction, Slot, has_rules,
};

/// Display name used when a table column has an empty or missing `name`
/// (DR-0067 zero value), so labels and diagnostics never leak raw column IDs.
const UNNAMED_COLUMN: &str = "Column";

/// Inserts display names for `v_col_<id>` fields from `source.fields`,
/// falling back to `"Column"` when `source.fields` carries no non-empty label
/// so raw column UUIDs are never exposed (`FR-AUTO-225`).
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

/// The names a run's messages give the values of `automation`, by their
/// generated names (DR-0074 decision 9, `FR-AUTO-225`): a property's own
/// name, a list's or an entry's or a row's label, a table column's display
/// name (never its raw id); what the core knows of them where the app hands
/// it no names.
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

/// The value node `value` with its ids moved by `ids`: its page's, and a
/// table's row's.
fn moved(value: &mut ValueNode, ids: &BTreeMap<String, String>) {
    if let Some(to) = ids.get(&value.doc) {
        to.clone_into(&mut value.doc);
    }
    if let ValueAt::Row { row, .. } | ValueAt::Cell { row, .. } = &mut value.at
        && let Some(to) = ids.get(row.as_str())
    {
        to.clone_into(row);
    }
}

/// A stored document with its value nodes' ids moved by `ids`, written
/// back in its canonical form; one not read is left as it is.
fn moved_document(text: &str, ids: &BTreeMap<String, String>) -> String {
    let Ok(mut document) = read(text) else {
        return text.to_owned();
    };
    let pieces = |pieces: &mut Vec<Piece>| {
        for piece in pieces {
            if let Piece::Value(value) = piece {
                moved(value, ids);
            }
        }
    };
    match &mut document {
        Expression::Code(code) => pieces(code),
        Expression::Template(parts) => {
            for part in parts {
                match part {
                    TemplatePart::Value(value) => moved(value, ids),
                    TemplatePart::Code(code) => pieces(code),
                    TemplatePart::Text(_) | TemplatePart::Item(_) => {}
                }
            }
        }
    }
    write(&document)
}

/// An automation stored with rules as a copy of its page holds it
/// (`FR-AUTO-129`, DR-0074 decision 8): each value node's and target's
/// `doc` and `row` attributes moved by `ids` (each original's id to its
/// copy's); never its text. A page's blocks (rows, columns, entries) keep
/// their ids in its copy. One stored with WHEN, IF, and THEN, or not read,
/// is given back as it is.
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
            for key in ["value", "list"] {
                if let Some(Value::String(text)) = action.get_mut(key) {
                    *text = moved_document(text, ids);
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
                        && let Some(to) = ids.get(id.as_str())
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
                if text.starts_with("<expression ") {
                    *text = moved_document(text, ids);
                }
            }
            Value::Array(items) => {
                for item in items {
                    rewrite_flow_value(item, ids);
                }
            }
            Value::Object(map) => {
                for key in ["doc", "row"] {
                    if let Some(Value::String(id)) = map.get_mut(key)
                        && let Some(to) = ids.get(id.as_str())
                    {
                        to.clone_into(id);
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
    if !has_rules(&stored) || crate::parse(&stored).is_err() {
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
