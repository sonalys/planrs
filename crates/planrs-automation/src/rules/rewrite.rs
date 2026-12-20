use std::collections::BTreeMap;

use serde_json::Value;

use crate::model::{Automation, Handle, RuleAction, Slot};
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
