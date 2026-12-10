//! Expressions as documents (DR-0074 decisions 4–6): the Rhai a document
//! of the expression format stands for, generated with a map of where
//! each part of it comes from; the limits counted on the document; the
//! check that its nodes and the Rhai's chips and calls agree both ways;
//! and the import of pasted Rhai into a document.
//!
//! - **Generation** is a pure function of the document and of the name of
//!   the For each's item it is read in, one pass: code text is copied, a
//!   `value` is DR-0070's name of its ids (`v_<doc>_prop_<property>`, its
//!   hyphens `_`) or the change's call around it (`old(v_…)`), a `column`
//!   `v_col_<id>`, a `user` `user("<id>")`, an `item` `<item>.<field>`
//!   (`old(<item>.<field>)`); a template of text only is a string literal,
//!   any other a Rhai template with its text escaped.
//! - **The span map** pairs each range of the generated Rhai (UTF-16
//!   units, as the checker counts) with the positions of the document it
//!   stands for (decision 3), linear for text and whole for a node, an
//!   escape, or the syntax a template or a `code` adds.
//! - **The two-way check**: one walk of the scanner over the generated
//!   Rhai; each node must be exactly one chip or call it finds (or, an
//!   `item`, names in code joined to nothing), and each chip or call it
//!   finds exactly one node (`FR-AUTO-212`, `FR-AUTO-213`).
//! - **Import** reads pasted Rhai once with the scanner, lifting what
//!   spells a node into the node and leaving the rest as text; text
//!   holding a character XML forbids is refused (`FR-AUTO-209`,
//!   `FR-AUTO-220`). It serves a paste and the lifting of text as the
//!   writer types, nothing stored. Text past [`MAX_IMPORT_BYTES`] and an
//!   item name that is none ([`is_item_name`]) are refused before
//!   anything is read.
//! - **Checking, completing, and running a document** (DR-0074 decisions
//!   7 and 9, package E2): [`check_document`] (the limits, the two-way
//!   check, and the checker, every problem in positions, and the values
//!   the document reads, [`values`]), [`complete_document`] (where the
//!   caret is, and the completer's offers in positions), and
//!   [`run_document`] (a run's error placed through decision 9's four
//!   steps: [`rhai_index`], `to_run`'s edits, UTF-16 units, the span map).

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

/// How many bytes of text (code text and a template's text, in UTF-8) an
/// expression's document holds at most (DR-0074 decision 5); a node counts
/// none.
pub const MAX_TEXT_BYTES: usize = 2_048;

/// How many nodes (`value`, `column`, `user`, `item`, `code`) an
/// expression's document holds at most (DR-0074 decision 5).
pub const MAX_NODES: usize = 64;

/// A limit of DR-0074 decision 5 a document is past.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Limit {
    /// More than [`MAX_TEXT_BYTES`] bytes of text: how many.
    Text { bytes: usize },
    /// More than [`MAX_NODES`] nodes: how many.
    Nodes { count: usize },
}

impl Limit {
    /// How a writer is told (`FR-AUTO-211`).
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

/// Whether a document is within DR-0074 decision 5's limits, counted on
/// the document before anything else reads it.
///
/// # Errors
///
/// The first [`Limit`] it is past: its text, then its nodes.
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

// ------------------------------------------------------------ Names

fn underscored(id: &str) -> String {
    id.replace('-', "_")
}

/// DR-0070's name of a value's ids, which the checker, the runner's
/// bindings, and the header's grammar read: generated, never stored.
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

/// DR-0070's name of a row's field by its column's id.
#[must_use]
pub fn column_name(id: &str) -> String {
    format!("v_col_{}", underscored(id))
}

/// DR-0095's generated Rhai name of a plugin installation by its immutable UUID.
#[must_use]
pub fn plugin_name(id: &str) -> String {
    format!("v_plugin_{}", underscored(id))
}

/// Display labels (`v_plugin_<uuid>` -> current display `name`) derived from
/// `catalog` (`DR-0095`).
#[must_use]
pub fn catalog_labels(catalog: &PluginCatalog) -> Labels {
    catalog
        .plugins
        .iter()
        .map(|plugin| (plugin_name(&plugin.id), plugin.name.clone()))
        .collect()
}

/// Combines `catalog`'s live plugin display names with explicit `labels`
/// (explicit labels take precedence if present).
#[must_use]
pub fn with_catalog_labels(labels: &Labels, catalog: &PluginCatalog) -> Labels {
    let mut merged = catalog_labels(catalog);
    merged.extend(labels.iter().map(|(k, v)| (k.clone(), v.clone())));
    merged
}

/// Whether `name` can be a For each's item name in the Rhai generation
/// writes and import reads: an ASCII name the scanner reads as one
/// (`[A-Za-z_][A-Za-z0-9_]*`), at most 64 bytes, as a field's name. Any
/// other is refused: generation reads its `item` nodes as outside a For
/// each, and import refuses the text ([`ImportError::ItemName`]), so no
/// item name is ever written into the Rhai but one.
#[must_use]
pub fn is_item_name(name: &str) -> bool {
    is_field_name(name)
}

/// One entry of the span map: a range of the generated Rhai, in UTF-16
/// units, and the range of positions of the document it stands for.
/// `linear` when one unit is one position (code text, and a template's
/// text between escapes); whole otherwise (a node, an escape, the syntax a
/// template or a `code` adds).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Span {
    pub rhai: Range<usize>,
    pub positions: Range<usize>,
    pub linear: bool,
}

/// What a node is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeKind {
    Value,
    Column,
    User,
    Plugin,
    Item,
}

/// A node of the document: its position, and the range of the generated
/// Rhai that is its own (without a template's `${` and `}` around it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeAt {
    pub kind: NodeKind,
    pub position: usize,
    pub rhai: Range<usize>,
}

/// What the two-way check expects of a node's Rhai.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Expect {
    /// A value chip, or a change's call around one.
    Value(Option<Of>),
    Column,
    User,
    Plugin,
    /// The item's name (its UTF-16 length), a `.`, and the field.
    Item {
        name: usize,
        field: ItemField,
        old: bool,
    },
    /// An `item` outside a For each.
    Outside,
}

/// A template's `code`: its positions, from its opening edge past its
/// closing one, and its Rhai, from its `${` past its `}`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeAt {
    pub positions: Range<usize>,
    pub rhai: Range<usize>,
}

/// The Rhai a document stands for, its span map, and its nodes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Generated {
    pub rhai: String,
    /// In order, covering the Rhai from its start to its end.
    pub spans: Vec<Span>,
    /// In order.
    pub nodes: Vec<NodeAt>,
    /// A template's `code`s, in order.
    pub codes: Vec<CodeAt>,
    expects: Vec<Expect>,
    /// The edges of a template's interpolations and its closing backtick,
    /// as generation writes them (UTF-16 units of the Rhai), in order: the
    /// scanner must read exactly these at the template's own depth.
    edges: Vec<(Edge, usize)>,
    /// The For each's item it is generated in, when it is a name.
    item: Option<String>,
}

/// Runs `run` and counts the characters the scanner walks in it: for the
/// test that import and the two-way check walk their text once, not an
/// API.
#[doc(hidden)]
pub fn walked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    super::scan::walked(run)
}

/// Runs `run` and counts every step of work the scanner and what reads
/// its findings take in it, lookaheads and import's maps included: for
/// the test that import and the two-way check cost a bounded multiple of
/// their text, not an API.
#[doc(hidden)]
pub fn worked<R>(run: impl FnOnce() -> R) -> (R, usize) {
    super::scan::worked(run)
}

/// `diagnostics`, each message naming values and columns by `labels`
/// ([`labelled`]).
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

/// The names a writer knows values and columns by: each generated name
/// (DR-0070's, as [`value_name`] and [`column_name`] give it) to its
/// current name, which the app draws from the documents.
pub type Labels = BTreeMap<String, String>;

/// `text` (a problem's message, a completion's words) with each generated
/// name in it written as the writer knows it (DR-0074 decision 9): its
/// label, or, for a value or a column `labels` does not hold, "a missing
/// value" or "a missing column", never its ids. Only a generated name is
/// written so: a word of the message that is a key of `labels` but no
/// generated name (`is`, `value`) stays as it is. A generated name joined
/// to more name characters (`<name>_x`, as a hidden name of a run is
/// built) is written as its label and the rest, the rest left out when it
/// holds what may be an id (eight hex digits in a row). One pass over
/// `text`.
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

/// The lengths a generated name of ids may have: a cell's, a row's, a
/// property's, a block's, a plugin's (`v_plugin_<uuid>`), and a column's.
/// A block's field's name runs to the end of its word, so it is a word whole
/// or nothing.
const GENERATED_LENGTHS: [usize; 6] = [161, 120, 80, 79, 45, 42];

/// The generated name `word` is or starts with, and how a missing one is
/// told; none when it is no generated name and starts with none.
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

/// Whether `text` holds what may be an id: eight hex digits in a row.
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
