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
pub type Path = Vec<usize>;
pub type MarkChanges = BTreeMap<String, Option<Value>>;
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Edit {
    InsertNodes {
        parent: Path,
        index: usize,
        nodes: Vec<Node>,
    },
    RemoveNodes {
        parent: Path,
        index: usize,
        count: usize,
    },
    InsertText {
        text: Path,
        at: usize,
        insert: String,
        marks: Marks,
    },
    DeleteText {
        text: Path,
        at: usize,
        len: usize,
    },
    Format {
        text: Path,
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
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyError {
    NoSuchNode,
    OutOfRange,
}
pub fn diff_rich(old: &[Node], new: &[Node]) -> Result<Vec<Edit>, ApplyError> {
    let new = conform(new);
    let mut edits = Vec::new();
    blocks::diff_blocks(old, &new, &[], false, 0, &mut edits);
    apply::addressed(old, edits)
}
pub fn diff_plain(old: &[Node], new: &str) -> Result<Vec<Edit>, ApplyError> {
    apply::addressed(old, blocks::plain_edits(old, &without_forbidden(new)))
}

fn child_path(parent: &[usize], at: usize) -> Path {
    let mut path = parent.to_vec();
    path.push(at);
    path
}
