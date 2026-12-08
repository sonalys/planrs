//! Every write is diffed into minimal edits (DR-0068 (f)), and the edits
//! performed on a tree.
//!
//! An [`Edit`] addresses a node as Yrs does: a [`Path`] of child indexes
//! from the value's top, where a Yjs text is one child of its element
//! however many runs it holds, and a UTF-8 byte offset inside a text, the
//! offset unit of the core's Yrs documents (`OffsetKind::Bytes`); no offset
//! falls inside a character. The edits of one diff are performed in order,
//! each addressed in the tree the edits before it left.
//!
//! Characters inserted where a text ends join that text; where a text
//! starts and none ends, they go at its start; anywhere else (between
//! elements, into an empty `p`) they make a new text. An element inserted
//! inside a text splits it: the text keeps what lies before, and what
//! follows moves to a new text after the inserted nodes.
//!
//! The diff works in flat positions (a text counts its bytes, an element
//! one); each flat change is translated into edits against the tree the
//! edits before it left.

mod align;
mod apply;
mod blocks;
mod inline;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::canonical::conform;
use crate::tree::{Marks, Node};
use crate::xml::without_forbidden;

#[doc(hidden)]
pub use align::align_bytes;
pub use apply::apply;

/// The child indexes of a node, from the value's top down, as Yjs counts
/// an element's children (a text is one child).
pub type Path = Vec<usize>;

/// Marks set (`Some`) or removed (`None`) by key.
pub type MarkChanges = BTreeMap<String, Option<Value>>;

/// One change of a stored value, addressed as Yrs addresses nodes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Edit {
    /// Inserts nodes among the children of the element at `parent` (the
    /// value's top when empty), before child `index`.
    InsertNodes {
        parent: Path,
        index: usize,
        nodes: Vec<Node>,
    },
    /// Removes `count` children of the element at `parent` from `index`.
    RemoveNodes {
        parent: Path,
        index: usize,
        count: usize,
    },
    /// Inserts characters with marks into the text at `text`, at byte `at`.
    InsertText {
        text: Path,
        at: usize,
        insert: String,
        marks: Marks,
    },
    /// Removes `len` bytes of the text at `text` from byte `at`.
    DeleteText { text: Path, at: usize, len: usize },
    /// Sets and removes marks on `len` bytes of the text at `text` from
    /// byte `at`.
    Format {
        text: Path,
        at: usize,
        len: usize,
        marks: MarkChanges,
    },
    /// Sets an attribute of the element at `node`.
    SetAttr {
        node: Path,
        name: String,
        value: Value,
    },
    /// Removes an attribute of the element at `node`.
    RemoveAttr { node: Path, name: String },
}

/// A change in flat positions: a path of flat positions to an element,
/// and a place among its children where a text counts its bytes and an
/// element one.
#[derive(Clone, Debug)]
enum Flat {
    Insert {
        parent: Path,
        at: usize,
        nodes: Vec<Node>,
    },
    Delete {
        parent: Path,
        at: usize,
        len: usize,
    },
    Format {
        parent: Path,
        at: usize,
        len: usize,
        marks: MarkChanges,
    },
    SetAttr {
        node: Path,
        name: String,
        value: Value,
    },
    RemoveAttr {
        node: Path,
        name: String,
    },
}

/// An edit does not fit the tree it is performed on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyError {
    /// No node of the kind the edit needs lies at a path.
    NoSuchNode,
    /// An index lies past the end of an element's children, or an offset
    /// past the end of a text or inside a character.
    OutOfRange,
}

/// The edits that make a stored value read as `new` (FR-COLLAB-048): `new`
/// as the format holds it ([`conform`]), and only what differs. Blocks are
/// aligned by a shortest edit script capped at [`crate::MAX_EDITS`]; paired blocks
/// of one name get the attributes that differ, a paired text block is
/// diffed by characters, a container recursively; a block of another name
/// is replaced. An element the format does not list is matched by its text
/// and kept (FR-COLLAB-050).
pub fn diff_rich(old: &[Node], new: &[Node]) -> Result<Vec<Edit>, ApplyError> {
    let new = conform(new);
    let mut edits = Vec::new();
    blocks::diff_blocks(old, &new, &[], false, 0, &mut edits);
    apply::addressed(old, edits)
}

/// The edits that make a stored value's plain text `new` (FR-COLLAB-049):
/// only the changed range is edited. Characters outside it keep their
/// marks and elements; inserted characters take the marks of the character
/// before them; a line break inserted in a block is a `br`; a range across
/// a block boundary removes the blocks it covers and joins the rest into
/// the first; a range that changes what a `mention` or a `ref` shows
/// removes it whole and stores the new characters as text (FR-COLLAB-060).
pub fn diff_plain(old: &[Node], new: &str) -> Result<Vec<Edit>, ApplyError> {
    apply::addressed(old, blocks::plain_edits(old, &without_forbidden(new)))
}

fn child_path(parent: &[usize], at: usize) -> Path {
    let mut path = parent.to_vec();
    path.push(at);
    path
}
