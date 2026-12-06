//! planrs's rich-text format, version 1 (DR-0068).
//!
//! The stored tree is planrs's own: a closed vocabulary of elements,
//! attributes, and marks that no editor library names. This crate owns it:
//!
//! - [`Node`], the tree as stored, which also holds what another client may
//!   have stored outside the vocabulary (an unknown element, attribute, or
//!   mark key), so nothing read is ever dropped by reading it (DR-0068 (g));
//! - [`parse`] and [`serialize`], the XML text form
//!   `<rich-text v="1">…</rich-text>`, a 1:1 spelling of the tree. The
//!   parser is total, bounded, all-or-nothing, and never recurses: anything
//!   that is not such a document, or is malformed or too deep, reads whole
//!   as literal text, and a well-formed one past the mark budget or whose
//!   canonical form is past the size limit is refused; what it reads spells
//!   back as itself;
//! - [`conform`], what an input reads as in the format (an unknown element
//!   becomes its text, an unknown attribute or mark is dropped, a value of
//!   the wrong type reads as its default), and [`is_canonical_v1`], the
//!   strict validator of a stored tree;
//! - the readers [`plain_text`], [`mentions`], and [`references`];
//! - [`to_pm_json`] and [`from_pm_json`], the editor's `ProseMirror` JSON,
//!   with the format's names;
//! - [`diff_rich`] and [`diff_plain`], which turn a whole value handed by a
//!   writer into a short list of [`Edit`]s on the stored tree, and
//!   [`apply`], which performs them on a tree.
//!
//! Nothing here panics on any input, and no walk is driven deeper than the
//! nesting a stored tree may have.
//!
//! The crate also owns a second vocabulary with the same XML conventions,
//! the expression format of automations (DR-0074), in [`expression`].

mod canonical;
mod cost;
mod diff;
pub mod expression;
mod json;
mod number;
mod pm;
mod read;
mod stored;
mod tree;
mod vocab;
mod xml;
mod xml_layer;

pub use canonical::{Scope, conform, is_canonical_v1};
pub use cost::diff_work;
pub use diff::{ApplyError, Edit, MarkChanges, Path, align_bytes, apply, diff_plain, diff_rich};
pub use json::{MAX_JSON_NESTING, MAX_VALUE_NESTING};
pub use number::{javascript_number, javascript_number_text, javascript_numbers};
pub use pm::{PmError, from_pm_json, from_pm_json_str, to_pm_json};
pub use read::{Reference, literal, mentions, plain_text, references};
pub use stored::{Embeds, StoredError, from_stored_json, from_stored_json_str, to_stored_json};
pub use tree::{Attrs, Element, Marks, Node, Run, Text, depth, normalize};
pub use vocab::{MARK_ORDER, MAX_PATH_SEGMENTS, names_json};
pub use xml::{MARK_COPY_FACTOR, MARK_OVERHEAD, Parsed, TooLarge, parse, parse_work, serialize};

/// How large a value written as text may be (`MAX_FIELD_BYTES` in
/// `src/crdt.rs`): larger input is refused, never stored.
pub const MAX_FIELD_BYTES: usize = 256 * 1024;

/// How deep shared types may nest in a document (`MAX_TYPE_DEPTH` in
/// `src/update_skim.rs`).
pub const MAX_TYPE_DEPTH: usize = 100;

/// How many edits a diff aligns before it stops looking and writes the part
/// between the common start and end as one removal and one insertion
/// (NFR-RELIABILITY-039).
pub const MAX_EDITS: usize = 1_000;

/// How deep the core walks a tree. A stored or parsed tree never nests
/// deeper than [`MAX_TYPE_DEPTH`], and what it reads as at most two levels
/// deeper; anything below this reads as empty.
pub(crate) const WALK_DEPTH: usize = MAX_TYPE_DEPTH + 8;

/// What a parsed value may be: its size, and how deep it may nest where it
/// is written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// The largest input, in bytes, the parser reads.
    pub max_bytes: usize,
    /// How deep the value's own shared types may nest: an element at the
    /// top is at depth 1, and the text inside it at depth 2.
    pub max_depth: usize,
}

impl Limits {
    /// A root's own tree, with nothing above it: a page's body or labels
    /// root.
    pub const ROOT: Self = Self {
        max_bytes: MAX_FIELD_BYTES,
        max_depth: MAX_TYPE_DEPTH,
    };

    /// A value held by a body's `section` (one container above it).
    pub const BODY: Self = Self {
        max_bytes: MAX_FIELD_BYTES,
        max_depth: MAX_TYPE_DEPTH - 1,
    };

    /// A value held by a label's `label` and `doc` (two containers above).
    pub const LABEL: Self = Self {
        max_bytes: MAX_FIELD_BYTES,
        max_depth: MAX_TYPE_DEPTH - 2,
    };

    /// The limits a key of `names.json`'s `depth` names (DR-0068 (i)):
    /// `root`, `body`, or `label`; any other name names none.
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "root" => Some(Self::ROOT),
            "body" => Some(Self::BODY),
            "label" => Some(Self::LABEL),
            _ => None,
        }
    }
}
