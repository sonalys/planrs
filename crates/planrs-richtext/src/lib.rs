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
//!   as literal text;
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

mod canonical;
mod cost;
mod diff;
mod pm;
mod read;
mod stored;
mod tree;
mod vocab;
mod xml;

pub use canonical::{Scope, conform, is_canonical_v1};
pub use cost::diff_work;
pub use diff::{ApplyError, Edit, MarkChanges, Path, align_bytes, apply, diff_plain, diff_rich};
pub use pm::{PmError, from_pm_json, from_pm_json_str, to_pm_json};
pub use read::{Reference, literal, mentions, plain_text, references};
pub use stored::{StoredError, from_stored_json, to_stored_json};
pub use tree::{Attrs, Element, Marks, Node, Text, depth, normalize, width};
pub use vocab::{MARK_ORDER, names_json};
pub use xml::{MARK_COPY_FACTOR, MARK_COPY_SLACK, Parsed, TooLarge, parse, parse_work, serialize};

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

/// How deep mark elements may nest around one text in the XML text form.
/// Marks are not levels of the stored tree, so they do not count toward
/// [`Limits::max_depth`]; this bound keeps parsing linear in the input.
pub const MAX_MARK_NESTING: usize = 64;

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
}
