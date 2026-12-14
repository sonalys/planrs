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
pub const MAX_FIELD_BYTES: usize = 256 * 1024;
pub const MAX_TYPE_DEPTH: usize = 100;
pub const MAX_EDITS: usize = 1_000;
pub(crate) const WALK_DEPTH: usize = MAX_TYPE_DEPTH + 8;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub max_bytes: usize,
    pub max_depth: usize,
}

impl Limits {
    pub const ROOT: Self = Self {
        max_bytes: MAX_FIELD_BYTES,
        max_depth: MAX_TYPE_DEPTH,
    };
    pub const BODY: Self = Self {
        max_bytes: MAX_FIELD_BYTES,
        max_depth: MAX_TYPE_DEPTH - 1,
    };
    pub const LABEL: Self = Self {
        max_bytes: MAX_FIELD_BYTES,
        max_depth: MAX_TYPE_DEPTH - 2,
    };
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "root" => Some(Self::ROOT),
            "body" => Some(Self::BODY),
            "label" => Some(Self::LABEL),
            _ => None,
        }
    }
}
