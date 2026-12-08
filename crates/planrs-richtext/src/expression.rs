//! planrs's expression format, version 1 (DR-0074): an automation's
//! expression as a document of Rhai text beside planrs's nodes, a
//! vocabulary separate from the rich-text format's, with the same XML
//! conventions (DR-0068 (b), (c), (i)).
//!
//! ```xml
//! <expression v="1"><value doc="…" property="…"/> != &quot;Done&quot;</expression>
//! ```
//!
//! - [`Expression`], the tree: code ([`Piece`]s: Rhai text, `value`,
//!   `column`, `user`, `item`), or exactly one `template` ([`Part`]s:
//!   literal text, `value`, `item`, `code`);
//! - [`read`], the reader: total, bounded, linear, never recursing; a
//!   string that is not a version 1 document fitting the format is
//!   [`NotUnderstood`], as written by a newer app or as damaged, and none
//!   of it is read; and [`write`], the canonical writer;
//! - [`to_tree_json`] and [`from_tree_json`], the tree's JSON, whose nodes
//!   are their attributes (the shape a target is stored in);
//! - [`to_pm_json`] and [`from_pm_json`], the field's `ProseMirror` JSON
//!   with the format's names, whose positions are the document's;
//! - [`names_json`], the format as `fixtures/expression/v1/names.json`
//!   states it.
//!
//! The crate stays free of Rhai: generating the Rhai to run, the span map,
//! and importing Rhai text are `planrs-automation`'s.

mod json;
mod names;
mod tree;
mod xml;

pub use json::{JsonError, PmError, from_pm_json, from_tree_json, to_pm_json, to_tree_json};
pub use names::names_json;
pub use tree::{
    Expression, ItemField, ItemNode, MAX_FIELD_BYTES, Of, Part, Piece, ValueAt, ValueNode,
    is_field_name, is_forbidden, is_id, item_attrs, value_attrs,
};
pub use xml::{MAX_INPUT_BYTES, NotUnderstood, ReadError, read, read_work, write};
