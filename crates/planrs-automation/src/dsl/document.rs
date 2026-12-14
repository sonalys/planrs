use std::collections::BTreeMap;
use std::ops::Range;

use planrs_richtext::expression::{Expression, ItemField, Of, ValueAt, ValueNode, is_field_name};

use super::scan::{Edge, column_chip, plugin_chip, value_chip};
use super::tokens::is_name_char;
use crate::dsl::Diagnostic;
use crate::plugins::PluginCatalog;

mod generate;
mod import;
mod service;
#[cfg(test)]
mod tests;

pub use super::places::rhai_index;
pub use generate::{Problem, ProblemKind, Spelled, generate};
pub use import::{Forbidden, ImportError, MAX_IMPORT_BYTES, import, import_template};
pub(crate) use service::check_rule_document_in;
pub use service::{
    CaretPlace, DocumentCheck, DocumentCompletions, RunError, check_document,
    check_rule_call_document_with, check_rule_document, check_rule_document_with,
    complete_document, complete_document_with, complete_header_document, complete_rule_document,
    complete_rule_document_with, run_document, values,
};
pub const MAX_TEXT_BYTES: usize = 2_048;
pub const MAX_NODES: usize = 64;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Limit {
    Text { bytes: usize },
    Nodes { count: usize },
}

impl Limit {
    #[must_use]
    pub fn message(self) -> String {
        match self {
            Self::Text { .. } => {
                format!("an expression holds at most {MAX_TEXT_BYTES} bytes of text")
            }
            Self::Nodes { .. } => {
                format!(
                    "an expression holds at most {MAX_NODES} values, users, fields, and pieces of code"
                )
            }
        }
    }
}
pub fn within_limits(document: &Expression) -> Result<(), Limit> {
    let bytes = document.text_bytes();
    if bytes > MAX_TEXT_BYTES {
        return Err(Limit::Text { bytes });
    }
    let count = document.nodes();
    if count > MAX_NODES {
        return Err(Limit::Nodes { count });
    }
    Ok(())
}

fn underscored(id: &str) -> String {
    id.replace('-', "_")
}
#[must_use]
pub fn value_name(value: &ValueNode) -> String {
    let doc = underscored(&value.doc);
    match &value.at {
        ValueAt::Property { property } => format!("v_{doc}_prop_{}", underscored(property)),
        ValueAt::Block { block } => format!("v_{doc}_blk_{}", underscored(block)),
        ValueAt::Field { block, field } => format!("v_{doc}_blk_{}_f_{field}", underscored(block)),
        ValueAt::Row { block, row } => {
            format!(
                "v_{doc}_blk_{}_row_{}",
                underscored(block),
                underscored(row)
            )
        }
        ValueAt::Cell { block, row, column } => format!(
            "v_{doc}_blk_{}_row_{}_col_{}",
            underscored(block),
            underscored(row),
            underscored(column)
        ),
    }
}
#[must_use]
pub fn column_name(id: &str) -> String {
    format!("v_col_{}", underscored(id))
}
#[must_use]
pub fn plugin_name(id: &str) -> String {
    format!("v_plugin_{}", underscored(id))
}
#[must_use]
pub fn catalog_labels(catalog: &PluginCatalog) -> Labels {
    catalog
        .plugins
        .iter()
        .map(|plugin| (plugin_name(&plugin.id), plugin.name.clone()))
        .collect()
}
#[must_use]
pub fn with_catalog_labels(labels: &Labels, catalog: &PluginCatalog) -> Labels {
    let mut merged = catalog_labels(catalog);
    merged.extend(labels.iter().map(|(k, v)| (k.clone(), v.clone())));
    merged
}
#[must_use]
pub fn is_item_name(name: &str) -> bool {
    is_field_name(name)
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Span {
    pub rhai: Range<usize>,
    pub positions: Range<usize>,
    pub linear: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeKind {
    Value,
    Column,
    User,
    Plugin,
    Item,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeAt {
    pub kind: NodeKind,
    pub position: usize,
    pub rhai: Range<usize>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
enum Expect {
    Value(Option<Of>),
    Column,
    User,
    Plugin,
    Item {
        name: usize,
        field: ItemField,
        old: bool,
    },
    Outside,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeAt {
    pub positions: Range<usize>,
    pub rhai: Range<usize>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Generated {
    pub rhai: String,
    pub spans: Vec<Span>,
    pub nodes: Vec<NodeAt>,
    pub codes: Vec<CodeAt>,
    expects: Vec<Expect>,
    edges: Vec<(Edge, usize)>,
    item: Option<String>,
}
#[doc(hidden)]
pub fn walked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    super::scan::walked(run)
}
#[doc(hidden)]
pub fn worked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    super::scan::worked(run)
}
#[must_use]
pub fn labelled_diagnostics(diagnostics: Vec<Diagnostic>, labels: &Labels) -> Vec<Diagnostic> {
    diagnostics
        .into_iter()
        .map(|diagnostic| Diagnostic {
            message: labelled(&diagnostic.message, labels),
            ..diagnostic
        })
        .collect()
}
pub type Labels = BTreeMap<String, String>;
#[must_use]
pub fn labelled(text: &str, labels: &Labels) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(is_name_char) {
        let (before, from) = rest.split_at(start);
        out.push_str(before);
        let end = from.find(|c: char| !is_name_char(c)).unwrap_or(from.len());
        let (word, after) = from.split_at(end);
        match generated_prefix(word) {
            Some((name, missing)) => {
                out.push_str(labels.get(name).map_or(missing, String::as_str));
                let suffix = &word[name.len()..];
                if !holds_id(suffix) {
                    out.push_str(suffix);
                }
            }
            None if word.starts_with('_') && !word.starts_with("__") => {
                out.push_str(labels.get(word).map_or(word, String::as_str));
            }
            None => out.push_str(word),
        }
        rest = after;
    }
    out.push_str(rest);
    out
}
const GENERATED_LENGTHS: [usize; 6] = [161, 120, 80, 79, 45, 42];
fn generated_prefix(word: &str) -> Option<(&str, &'static str)> {
    let told = |name: &str| {
        if value_chip(name).is_some() {
            Some("a missing value")
        } else if plugin_chip(name).is_some() {
            Some("a missing plugin")
        } else if column_chip(name).is_some() {
            Some("a missing column")
        } else {
            None
        }
    };
    if !word.starts_with("v_") {
        return None;
    }
    if let Some(missing) = told(word) {
        return Some((word, missing));
    }
    GENERATED_LENGTHS.into_iter().find_map(|length| {
        let name = word.get(..length)?;
        told(name).map(|missing| (name, missing))
    })
}
fn holds_id(text: &str) -> bool {
    let mut run = 0;
    for c in text.chars() {
        run = if c.is_ascii_hexdigit() { run + 1 } else { 0 };
        if run >= 8 {
            return true;
        }
    }
    false
}
