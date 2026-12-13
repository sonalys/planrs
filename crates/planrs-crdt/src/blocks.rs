//! Page blocks, parent relationships, per-block fields, and list roots.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::Value;
use yrs::{Any, Array, ArrayRef, Map, ReadTxn, Transact};

use crate::labels::{
    LABEL_FIELD, ensure_label_doc, label_doc, label_element, label_plain_text, label_xml,
    parsed_label, remove_labels, root_labels, write_label, write_label_plain,
};
use crate::{
    CrdtDocument, CrdtError, any_to_json, check_js_integers, encodes_as_bigint, holds_bigint,
    json_to_any, rich_text_bridge, update_skim,
};

/// A page's blocks: a flat map from a block's id to the block, a plain
/// object the server never interprets (text, headings, checklists, tables,
/// and views alike). Two people changing one block resolve to one value;
/// there is never a second block with its id (DR-0058).
pub const PAGE_BLOCKS_ROOT: &str = "map:blocks";

/// The order of a page's blocks: a list of their ids. Only this list
/// changes when a block is inserted, removed, or moved.
pub const PAGE_BLOCK_ORDER_ROOT: &str = "list:display-order";

/// Where a block lies when it lies inside another: the block's id to its
/// parent's (DR-0060). A block with no entry is at the top. Kept apart
/// from the block itself, so moving a block and changing it both stay.
pub const BLOCK_PARENTS_ROOT: &str = "map:parents";

/// The values of a block that change by themselves (DR-0060): one entry a
/// value, keyed by the block's id and the value's name
/// (`<block>|<name>`), so two people who change two fields of one block
/// both keep theirs. A block is read whole with its fields; a field whose
/// block the document does not hold is not read.
pub const FIELDS_ROOT: &str = "map:fields";

/// What separates a block's id from a field's name in a key of
/// [`FIELDS_ROOT`]. A block's id never holds it.
pub(crate) const FIELD_KEY_SEPARATOR: char = '|';

/// How many fields one block may have (FR-COLLAB-038).
pub const MAX_BLOCK_FIELDS: usize = 1_000;

/// How large one field's value may be, as [`value_size`] counts it
/// (FR-COLLAB-038).
pub const MAX_FIELD_BYTES: usize = 256 * 1024;

/// The name under which a block read whole carries the block it lies
/// inside (DR-0060). It is the block's entry of [`BLOCK_PARENTS_ROOT`],
/// never part of the block as stored.
const BLOCK_PARENT_KEY: &str = "parent";

/// What a field of a block holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FieldKind {
    Bool,
    String,
    Integer,
}

impl FieldKind {
    /// Whether `value` is of this kind: an integer one a JavaScript number
    /// holds exactly.
    pub(crate) fn accepts(self, value: &Value) -> bool {
        match self {
            Self::Bool => value.is_boolean(),
            Self::String => value.is_string(),
            Self::Integer => value
                .as_i64()
                .is_some_and(|integer| !encodes_as_bigint(integer)),
        }
    }

    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Bool => "a boolean",
            Self::String => "a string",
            Self::Integer => "an integer",
        }
    }

    /// What a field of this kind reads as when it holds another kind, or
    /// nothing (FR-COLLAB-040): false, empty text, 0.
    fn zero(self) -> Value {
        match self {
            Self::Bool => Value::Bool(false),
            Self::String => Value::String(String::new()),
            Self::Integer => Value::from(0),
        }
    }
}

/// The fields a block of `block_type` has, stored apart from the block
/// (DR-0060): a checklist entry's tick, its label (HTML), and its indent,
/// which readers clamp; a table column's name and data type (`columnType`,
/// never `type`, FR-COLLAB-080). A block of any other type declares none
/// (a table row holds dynamic cell fields in `map:fields`, FR-COLLAB-081).
fn block_fields(block_type: &str) -> &'static [(&'static str, FieldKind)] {
    match block_type {
        "entry" => &[
            ("checked", FieldKind::Bool),
            ("label", FieldKind::String),
            ("indent", FieldKind::Integer),
        ],
        "column" => &[
            ("name", FieldKind::String),
            ("columnType", FieldKind::String),
        ],
        _ => &[],
    }
}

/// What the field `name` of a block of `block_type` holds, when the type
/// has such a field.
pub(crate) fn field_kind(block_type: &str, name: &str) -> Option<FieldKind> {
    block_fields(block_type)
        .iter()
        .find(|(field, _)| *field == name)
        .map(|(_, kind)| *kind)
}

/// The optional field a `canvas` or `map` block keeps in [`FIELDS_ROOT`]
/// (DR-0060 stage 4, `FR-COLLAB-085`; DR-0104, `FR-COLLAB-091`). Unlike
/// declared fields in [`block_fields`], an absent `height` is omitted rather
/// than filled with a zero value.
const CANVAS_HEIGHT_FIELD: &str = "height";

/// Optional display configuration fields a `map` block keeps in
/// [`FIELDS_ROOT`] (DR-0107, `FR-COLLAB-091`, `FR-MAP-041`–`046`).
const MAP_DISPLAY_FIELDS: &[&str] = &[
    "basemap",
    "mapTheme",
    "projection",
    "labels",
    "buildings3d",
    "terrain",
    "tilt3d",
    "pinLabels",
    "scale",
];

/// The 25 fields a canvas object carries in [`FIELDS_ROOT`] (DR-0060 stage 4,
/// FR-COLLAB-086, FR-COLLAB-087). Stored in `map:fields` for `canvas_object`
/// blocks (alongside any other non-identity field) and for canvas-hosted
/// `checklist` and `table` blocks; absent fields are omitted on read so
/// page-level checklists and tables emit no extra keys.
pub(crate) const CANVAS_OBJECT_FIELDS: &[&str] = &[
    "shape",
    "x",
    "y",
    "width",
    "height",
    "text",
    "fill",
    "stroke",
    "text_color",
    "font_size",
    "stroke_width",
    "stroke_style",
    "arrow_style",
    "corner",
    "text_align",
    "text_valign",
    "scale",
    "block",
    "title",
    "group",
    "start",
    "end",
    "start_anchor",
    "end_anchor",
    "points",
];

/// Whether `block_type` stores every non-identity field exclusively in
/// [`FIELDS_ROOT`] (`row` per FR-COLLAB-081, `canvas_object` per FR-COLLAB-086,
/// `poll_option` and `comment` per DR-0099, `map_object` per DR-0104 /
/// FR-COLLAB-092).
fn all_fields_in_map(block_type: &str) -> bool {
    matches!(
        block_type,
        "row" | "canvas_object" | "map_object" | "poll_option" | "comment"
    )
}

/// Whether `name` on a block of `block_type` is an optional field routed to
/// [`FIELDS_ROOT`] without fabricating a zero value when absent
/// (`FR-COLLAB-085`, `FR-COLLAB-087`, `FR-COLLAB-091`).
fn is_optional_routed_field(block_type: &str, name: &str) -> bool {
    match block_type {
        "canvas" => name == CANVAS_HEIGHT_FIELD,
        "map" => name == CANVAS_HEIGHT_FIELD || MAP_DISPLAY_FIELDS.contains(&name),
        "checklist" | "table" => CANVAS_OBJECT_FIELDS.contains(&name),
        _ => false,
    }
}

/// Whether `name` on a block of `block_type` is routed to [`FIELDS_ROOT`]
/// when writing or patching a block.
fn is_routed_field(block_type: &str, name: &str) -> bool {
    if matches!(name, "id" | "type" | BLOCK_PARENT_KEY) {
        return false;
    }
    all_fields_in_map(block_type)
        || field_kind(block_type, name).is_some()
        || is_optional_routed_field(block_type, name)
}

/// The names a block of `block_type` keeps in its record, never in a
/// field of the same name (FR-COLLAB-041, DR-0067): an entry's `page`,
/// which is read from neither (FR-CHECK-092), none for a table column, table
/// row, canvas object, poll option, or comment (`FR-COLLAB-080`,
/// `FR-COLLAB-081`, `FR-COLLAB-086`, DR-0099), and the value of every other
/// block.
fn record_names(block_type: &str) -> &'static [&'static str] {
    match block_type {
        "entry" => &["page"],
        "column" | "row" | "canvas_object" | "map_object" | "poll_option" | "comment" => &[],
        _ => &[
            "value",
            "level",
            "checklist",
            "view",
            "draft",
            "table",
            "canvas",
            "image",
            "link",
            "poll",
            "map",
            "file",
            "math",
            "embed",
            "comments",
        ],
    }
}

/// The key of a block's field in [`FIELDS_ROOT`].
pub(crate) fn field_key(id: &str, name: &str) -> String {
    format!("{id}{FIELD_KEY_SEPARATOR}{name}")
}

/// The block and the field a key of [`FIELDS_ROOT`] names; `None` for a
/// key that names no block or no field.
pub(crate) fn split_field_key(key: &str) -> Option<(&str, &str)> {
    key.split_once(FIELD_KEY_SEPARATOR)
        .filter(|(id, name)| !id.is_empty() && !name.is_empty())
}

/// What a write does to one field of a block: its value as stored, or
/// `None` to remove it.
pub(crate) type FieldWrite = (String, Option<Any>);

/// The write of the field `name` of a block (FR-COLLAB-038, DR-0067):
/// `null` removes it, and any other plain value is stored whatever its
/// kind, when it holds no integer a JavaScript number cannot and fits
/// [`MAX_FIELD_BYTES`]. A field has a name.
pub(crate) fn field_write(name: &str, value: &Value) -> Result<FieldWrite, CrdtError> {
    if name.is_empty() {
        return Err(CrdtError::InvalidSnapshot(
            "a block's field has a name".to_owned(),
        ));
    }
    if value.is_null() {
        return Ok((name.to_owned(), None));
    }
    let stored = json_to_any(value)?;
    check_js_integers(&stored, &format!("the field '{name}'"))?;
    if value_size(&stored) > MAX_FIELD_BYTES {
        return Err(CrdtError::InvalidSnapshot(format!(
            "a block's field holds at most {MAX_FIELD_BYTES} bytes"
        )));
    }
    Ok((name.to_owned(), Some(stored)))
}

/// The writes that remove the fields a block of `old_type` declares (or
/// optionally routes for `canvas`, `map`, `checklist`, and `table`) that
/// `new_type` does not keep: what a change of its type drops (`FR-COLLAB-042`,
/// `FR-COLLAB-085`, `FR-COLLAB-087`, `FR-COLLAB-091`).
fn retyped_fields(old_type: &str, new_type: &str) -> Vec<FieldWrite> {
    let mut removals: Vec<FieldWrite> = block_fields(old_type)
        .iter()
        .filter(|(name, _)| field_kind(new_type, name).is_none())
        .map(|(name, _)| ((*name).to_owned(), None))
        .collect();
    if matches!(old_type, "canvas" | "map") && !matches!(new_type, "canvas" | "map") {
        removals.push((CANVAS_HEIGHT_FIELD.to_owned(), None));
    }
    if old_type == "map" && new_type != "map" {
        for name in MAP_DISPLAY_FIELDS {
            removals.push(((*name).to_owned(), None));
        }
    } else if matches!(old_type, "checklist" | "table")
        && !matches!(new_type, "canvas_object" | "checklist" | "table")
    {
        for name in CANVAS_OBJECT_FIELDS {
            removals.push(((*name).to_owned(), None));
        }
    }
    removals
}

/// The text a write of fields names for an entry's label, taken out of
/// `fields`: an entry's label lives in [`crate::LABELS_ROOT`] and is written there
/// as plain text, never stored as a field (DR-0068 (d)); `null` writes it
/// empty. `None` when the write names no label or the block is no entry,
/// and for a label of another kind than text, which writes nothing: the
/// label reads as it did.
fn label_write(block_type: &str, fields: &mut Vec<FieldWrite>) -> Option<String> {
    if block_type != "entry" {
        return None;
    }
    let at = fields.iter().position(|(name, _)| name == LABEL_FIELD)?;
    match fields.remove(at).1 {
        Some(Any::String(text)) => Some(text.to_string()),
        None => Some(String::new()),
        Some(_) => None,
    }
}

/// A block's field as an automation reads it (FR-AUTO-091, FR-AUTO-224): for
/// a checklist entry (or unannotated non-row block), a field holding another
/// kind than `entry` declares is not there (`None`), and any other field as
/// stored; for a table row (`block_type == Some("row")`) or any other block,
/// the field is read as stored without applying entry-field rules. An
/// entry's label is read from [`crate::LABELS_ROOT`] ([`label_plain_text`],
/// DR-0068 (d)).
pub fn automation_field_value(block_type: Option<&str>, name: &str, value: Value) -> Option<Value> {
    if block_type == Some("row") {
        return Some(value);
    }
    if block_type.is_none_or(|kind| kind == "entry")
        && field_kind("entry", name).is_some_and(|kind| !kind.accepts(&value))
    {
        return None;
    }
    Some(value)
}

/// Drops from `previous` each entry's label a change left showing the same
/// text (its formatting alone changed): what a run reads of it did not
/// change (DR-0066). `stored` holds each label as a run reads it, the plain
/// text of its label in the labels root. Row cells are never treated as
/// entry labels.
pub fn keep_changed_labels<S: std::hash::BuildHasher>(
    stored: &BTreeMap<planrs_automation::Location, Value>,
    previous: &mut BTreeMap<planrs_automation::Location, Option<Value>>,
    block_types: &std::collections::HashMap<String, String, S>,
) {
    previous.retain(|location, before| {
        let Some(block) = location.block.as_deref() else {
            return true;
        };
        block_types.get(block).map(String::as_str) == Some("row")
            || location.property != LABEL_FIELD
            || before.as_ref() != stored.get(location)
    });
}

/// The size of a plain value: the bytes of its strings, keys, and
/// buffers, and 8 for every other value it holds. Walked with a stack, so
/// a deep value cannot exhaust the call stack.
fn value_size(value: &Any) -> usize {
    let mut size = 0usize;
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        let own = match value {
            Any::String(text) => text.len(),
            Any::Buffer(bytes) => bytes.len(),
            Any::Array(items) => {
                pending.extend(items.iter());
                8
            }
            Any::Map(entries) => {
                for (key, item) in entries.iter() {
                    size = size.saturating_add(key.len());
                    pending.push(item);
                }
                8
            }
            _ => 8,
        };
        size = size.saturating_add(own);
    }
    size
}

/// A block to add, with where it goes ([`CrdtDocument::add_blocks`]).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct NewBlock {
    pub block: Value,
    /// The block it lies inside; none for the top.
    #[serde(default)]
    pub parent: Option<String>,
    /// The block it is shown before; none for last.
    #[serde(default)]
    pub before: Option<String>,
    /// An entry's label as its XML text form (`<rich-text v="1">…`, as
    /// [`CrdtDocument::label_rich_text`] gives it), written over the
    /// entry's label in [`crate::LABELS_ROOT`], in place of the text its `label`
    /// names:
    /// how the undo of a removal puts a label back with its formatting
    /// (DR-0068 5d-1). Text that is no such document is plain text.
    #[serde(default)]
    pub label: Option<String>,
}

/// A page block's id, when it has one.
pub(crate) fn page_block_id(block: &Value) -> Option<&str> {
    block.get("id").and_then(Value::as_str)
}

pub(crate) fn validate_page_blocks(blocks: &[Value]) -> Result<(), CrdtError> {
    let mut ids = std::collections::HashSet::new();
    for block in blocks {
        if !block.is_object() {
            return Err(CrdtError::InvalidSnapshot(
                "page blocks must be objects".into(),
            ));
        }
        let Some(id) = page_block_id(block).filter(|id| !id.is_empty()) else {
            return Err(CrdtError::InvalidSnapshot(
                "a page block must have an id".into(),
            ));
        };
        if !ids.insert(id) {
            return Err(CrdtError::InvalidSnapshot(format!(
                "two page blocks have the id '{id}'"
            )));
        }
    }
    Ok(())
}

/// The fields a document holds, by the id of their block: each field's
/// name and value.
type BlockFields = std::collections::HashMap<String, Vec<(String, Any)>>;

/// A block to write: its id, the block as the map stores it, and what to
/// do to each field the written value names.
pub(crate) struct BlockWrite {
    pub(crate) id: String,
    pub(crate) record: Any,
    pub(crate) block_type: String,
    pub(crate) fields: Vec<FieldWrite>,
    /// The label an added entry takes in place of its `label` field's
    /// text ([`NewBlock::label`]), read from its XML text form.
    pub(crate) label: Option<planrs_richtext::Parsed>,
}

impl BlockWrite {
    /// Whether writing it may write a label in [`crate::LABELS_ROOT`]: an
    /// entry's, made with the entry when the document does not show it yet
    /// (FR-CHECK-085), or written over when the write names one.
    fn may_write_label(&self) -> bool {
        self.block_type == "entry"
    }

    /// Whether it names a label to write: given whole, or as the text of
    /// its `label`.
    fn names_label(&self) -> bool {
        self.label.is_some() || self.fields.iter().any(|(name, _)| name == LABEL_FIELD)
    }
}

/// The blocks a document shows, as stored, in display order, each with
/// its first place in the order list, and the block each lies inside as
/// a reader takes it (FR-COLLAB-026).
pub(crate) struct ShownBlocks {
    pub(crate) blocks: Vec<(u32, Value)>,
    pub(crate) parents: BTreeMap<String, String>,
}

impl ShownBlocks {
    /// The shown blocks at the top, in display order: the page's blocks
    /// (FR-COLLAB-036).
    pub(crate) fn top(&self) -> impl Iterator<Item = &(u32, Value)> {
        self.blocks.iter().filter(|(_, block)| {
            page_block_id(block).is_none_or(|id| !self.parents.contains_key(id))
        })
    }
}

/// A block read whole (FR-COLLAB-034, FR-COLLAB-040, FR-COLLAB-041): each
/// name from one source. `id` and `type` from the record, `parent` from
/// where the block lies; the fields its type declares from its fields
/// alone, a copy in the record ignored, each holding another kind, or
/// missing, read as its kind's zero value; the names its type keeps in its
/// record, and any other name the record holds, from the record; any other
/// field as stored. An entry's `page` is never read: one stored before
/// FR-CHECK-091 that points at a page reads as a plain entry (FR-CHECK-092).
/// An entry's `label` is `label`, the plain text of its label in
/// [`crate::LABELS_ROOT`] (FR-CHECK-079), and empty when it has none there: a
/// field of that name is not read (DR-0068 (d)).
/// Reading never fails for a value (NFR-RELIABILITY-030).
pub(crate) fn whole_block(
    block: &Value,
    fields: Option<&Vec<(String, Any)>>,
    label: Option<&String>,
    parent: Option<&String>,
) -> Value {
    let mut whole = block.clone();
    let Some(object) = whole.as_object_mut() else {
        return whole;
    };
    object.remove(BLOCK_PARENT_KEY);
    let block_type = object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let declared = block_fields(&block_type);
    for (name, _) in declared {
        object.remove(*name);
    }
    if block_type == "entry" {
        object.remove("page");
    }
    if all_fields_in_map(&block_type) {
        // FR-COLLAB-081, FR-COLLAB-086, DR-0099: `map:fields` is the single
        // source of truth for table rows, canvas objects, poll options, and
        // comments; extra keys in the block record are ignored.
        object.retain(|name, _| matches!(name.as_str(), "id" | "type"));
    } else if block_type == "canvas" {
        // FR-COLLAB-085: a canvas block's `height` is read only from
        // `map:fields`.
        object.remove(CANVAS_HEIGHT_FIELD);
    } else if block_type == "map" {
        // FR-COLLAB-091 (DR-0104, DR-0107): a map block's `height` and display
        // configuration fields are read only from `map:fields`.
        object.remove(CANVAS_HEIGHT_FIELD);
        for name in MAP_DISPLAY_FIELDS {
            object.remove(*name);
        }
    } else if matches!(block_type.as_str(), "checklist" | "table") {
        // FR-COLLAB-087: canvas object fields on canvas-hosted checklists and
        // tables are read only from `map:fields`.
        for name in CANVAS_OBJECT_FIELDS {
            object.remove(*name);
        }
    }
    let owned = record_names(&block_type);
    let mut read = Vec::new();
    for (name, value) in fields.into_iter().flatten() {
        let name = name.as_str();
        if matches!(name, "id" | "type" | BLOCK_PARENT_KEY)
            || owned.contains(&name)
            || object.contains_key(name)
        {
            continue;
        }
        let Ok(value) = any_to_json(value.clone()) else {
            continue;
        };
        if field_kind(&block_type, name).is_some_and(|kind| !kind.accepts(&value)) {
            continue;
        }
        read.push((name.to_owned(), value));
    }
    object.extend(read);
    if block_type == "entry" {
        object.insert(
            LABEL_FIELD.to_owned(),
            Value::String(label.cloned().unwrap_or_default()),
        );
    }
    for (name, kind) in declared {
        object
            .entry((*name).to_owned())
            .or_insert_with(|| kind.zero());
    }
    if let Some(parent) = parent {
        object.insert(BLOCK_PARENT_KEY.to_owned(), Value::String(parent.clone()));
    }
    whole
}

impl CrdtDocument {
    /// Reads the `"type"` string of a stored page block record, or `""`.
    pub(crate) fn stored_block_type(stored: &yrs::Out) -> &str {
        match stored {
            yrs::Out::Any(Any::Map(entries)) => match entries.get("type") {
                Some(Any::String(kind)) => kind.as_ref(),
                _ => "",
            },
            _ => "",
        }
    }

    /// The type of the block `id` when the document shows it.
    pub(crate) fn shown_block_type<T: ReadTxn>(&self, txn: &T, id: &str) -> Option<String> {
        let record = self.page_blocks.get(txn, id)?;
        let listed = self
            .page_block_order
            .iter(txn)
            .any(|value| matches!(value, yrs::Out::Any(Any::String(other)) if &*other == id));
        listed.then(|| Self::stored_block_type(&record).to_owned())
    }

    /// One-pass map of every shown block's id to its `"type"` string.
    pub(crate) fn shown_block_types<T: ReadTxn>(
        &self,
        txn: &T,
    ) -> std::collections::HashMap<String, String> {
        let mut types = std::collections::HashMap::new();
        for value in self.page_block_order.iter(txn) {
            let yrs::Out::Any(Any::String(id)) = value else {
                continue;
            };
            if types.contains_key(id.as_ref()) {
                continue;
            }
            let Some(record) = self.page_blocks.get(txn, &id) else {
                continue;
            };
            types.insert(id.to_string(), Self::stored_block_type(&record).to_owned());
        }
        types
    }

    /// The ids in the order list, as stored: an id two people moved at once
    /// is there twice. An element that is no id reads as the empty id,
    /// which names no block, so every other keeps its place (DR-0067); an
    /// update that adds one is refused ([`Self::check_blocks_and_fields`]).
    pub(crate) fn stored_block_order<T: ReadTxn>(&self, txn: &T) -> Vec<String> {
        self.page_block_order
            .iter(txn)
            .map(|value| match value {
                yrs::Out::Any(Any::String(id)) => id.to_string(),
                _ => String::new(),
            })
            .collect()
    }

    /// Every block the document shows, in order, as stored: each id of the
    /// order list once, at its first place (FR-SECTION-112), with the block
    /// the map holds under it and that place. An id without a block is
    /// skipped; a block whose id is not in the list is not shown. With
    /// them, the block each lies inside, as a reader takes it
    /// (FR-COLLAB-026).
    pub(crate) fn shown_blocks<T: ReadTxn>(&self, txn: &T) -> ShownBlocks {
        let mut seen = std::collections::HashSet::new();
        let mut blocks = Vec::new();
        for (place, id) in (0u32..).zip(self.stored_block_order(txn)) {
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            // A block is a plain object under its own id, holding no
            // integer a JavaScript number cannot (DR-0058): a read skips
            // any other record, which an update is refused for
            // (NFR-RELIABILITY-030, [`Self::check_blocks_and_fields`]).
            let Some(yrs::Out::Any(record @ Any::Map(_))) = self.page_blocks.get(txn, &id) else {
                continue;
            };
            if holds_bigint(&record) {
                continue;
            }
            let Ok(block) = any_to_json(record) else {
                continue;
            };
            if page_block_id(&block) != Some(id.as_str()) {
                continue;
            }
            blocks.push((place, block));
        }
        let parents = {
            let shown: std::collections::HashSet<&str> = blocks
                .iter()
                .filter_map(|(_, block)| page_block_id(block))
                .collect();
            self.shown_block_parents(txn, &shown)
        };
        ShownBlocks { blocks, parents }
    }

    /// The page's blocks: the shown blocks at the top, in order, each read
    /// whole (FR-COLLAB-034, FR-COLLAB-036). What lies inside a block is
    /// read with [`Self::blocks_inside`].
    fn page_blocks_value<T: ReadTxn>(&self, txn: &T) -> Vec<Value> {
        let shown = self.shown_blocks(txn);
        let fields = self.stored_fields(txn);
        let labels = root_labels(txn);
        shown
            .top()
            .map(|(_, block)| {
                let id = page_block_id(block);
                whole_block(
                    block,
                    id.and_then(|id| fields.get(id)),
                    id.and_then(|id| labels.get(id)),
                    None,
                )
            })
            .collect()
    }

    /// The id of the page block shown at `index`: the `index`th block at
    /// the top.
    fn shown_block_id<T: ReadTxn>(&self, txn: &T, index: u32) -> Result<String, CrdtError> {
        self.shown_blocks(txn)
            .top()
            .nth(index as usize)
            .and_then(|(_, block)| page_block_id(block))
            .map(str::to_owned)
            .ok_or_else(|| {
                CrdtError::InvalidSnapshot(format!("page block index {index} is out of range"))
            })
    }

    /// Takes every place of `id` out of the order list and returns the
    /// first, if it had one.
    fn remove_from_order(&self, txn: &mut yrs::TransactionMut<'_>, id: &str) -> Option<u32> {
        let places: Vec<u32> = (0u32..)
            .zip(self.stored_block_order(txn))
            .filter(|(_, stored)| stored == id)
            .map(|(place, _)| place)
            .collect();
        // From the end, so earlier places stay what they were.
        for place in places.iter().rev() {
            self.page_block_order.remove(txn, *place);
        }
        places.first().copied()
    }

    /// Where in the stored order list the page block shown at `index` is;
    /// the end of the list when fewer are shown at the top.
    fn order_place<T: ReadTxn>(&self, txn: &T, index: u32) -> u32 {
        self.shown_blocks(txn)
            .top()
            .nth(index as usize)
            .map_or_else(|| self.page_block_order.len(txn), |(place, _)| *place)
    }

    /// Returns the page's blocks: the shown blocks at the top, in order,
    /// each read whole (FR-COLLAB-036).
    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.get_page_blocks", skip_all)
    )]
    pub fn get_page_blocks(&self) -> Result<Vec<Value>, CrdtError> {
        let txn = self.doc.transact();
        Ok(self.page_blocks_value(&txn))
    }

    /// A shown block read whole (FR-COLLAB-034): the block as stored, its
    /// fields, and, when it lies inside another shown block, that block's
    /// id as `parent`. `None` when the document does not show it.
    pub fn block(&self, id: &str) -> Result<Option<Value>, CrdtError> {
        let txn = self.doc.transact();
        let shown = self.shown_blocks(&txn);
        let Some((_, block)) = shown
            .blocks
            .iter()
            .find(|(_, block)| page_block_id(block) == Some(id))
        else {
            return Ok(None);
        };
        let fields = self.fields_of(&txn, id);
        let label = label_element(&txn, id).map(|label| label_plain_text(&txn, &label));
        Ok(Some(whole_block(
            block,
            Some(&fields),
            label.as_ref(),
            shown.parents.get(id),
        )))
    }

    /// The shown blocks that lie inside the block `parent`, in display
    /// order, each read whole (FR-COLLAB-035): a checklist's entries. A
    /// block whose parent a reader does not take (FR-COLLAB-026) is at the
    /// top, not here.
    pub fn blocks_inside(&self, parent: &str) -> Result<Vec<Value>, CrdtError> {
        let txn = self.doc.transact();
        let shown = self.shown_blocks(&txn);
        let fields = self.stored_fields(&txn);
        let labels = root_labels(&txn);
        let parent = parent.to_owned();
        Ok(shown
            .blocks
            .iter()
            .filter_map(|(_, block)| {
                let id = page_block_id(block)?;
                (shown.parents.get(id) == Some(&parent)).then_some((id, block))
            })
            .map(|(id, block)| whole_block(block, fields.get(id), labels.get(id), Some(&parent)))
            .collect())
    }

    /// The fields the document holds, by the id of their block, from one
    /// pass over [`FIELDS_ROOT`]. A key that names no block and field, and
    /// a value that is no plain value, is no field.
    pub(crate) fn stored_fields<T: ReadTxn>(&self, txn: &T) -> BlockFields {
        let mut fields = BlockFields::new();
        for (key, value) in self.fields.iter(txn) {
            let (Some((id, name)), yrs::Out::Any(value)) = (split_field_key(key), value) else {
                continue;
            };
            fields
                .entry(id.to_owned())
                .or_default()
                .push((name.to_owned(), value));
        }
        fields
    }

    /// The fields of the block `id`.
    fn fields_of<T: ReadTxn>(&self, txn: &T, id: &str) -> Vec<(String, Any)> {
        self.fields
            .iter(txn)
            .filter_map(|(key, value)| match (split_field_key(key), value) {
                (Some((block, name)), yrs::Out::Any(value)) if block == id => {
                    Some((name.to_owned(), value))
                }
                _ => None,
            })
            .collect()
    }

    /// Writes fields of the block `id`, one entry each: a value replaces
    /// the field's, and `None` removes it. Returns whether anything was
    /// written; the value a field already holds writes nothing
    /// (NFR-RELIABILITY-021).
    pub(crate) fn write_fields(
        &self,
        txn: &mut yrs::TransactionMut<'_>,
        id: &str,
        fields: Vec<FieldWrite>,
    ) -> bool {
        let mut written = false;
        for (name, value) in fields {
            let key = field_key(id, &name);
            written |= match value {
                Some(value) => self.fields.try_update(txn, key, value),
                None => self.fields.remove(txn, &key).is_some(),
            };
        }
        written
    }

    /// Removes every field of the blocks `ids`.
    fn remove_fields(
        &self,
        txn: &mut yrs::TransactionMut<'_>,
        ids: &std::collections::HashSet<&str>,
    ) {
        if ids.is_empty() {
            return;
        }
        let keys: Vec<String> = self
            .fields
            .keys(txn)
            .filter(|key| {
                key.split_once(FIELD_KEY_SEPARATOR)
                    .is_some_and(|(id, _)| ids.contains(id))
            })
            .map(str::to_owned)
            .collect();
        for key in keys {
            self.fields.remove(txn, &key);
        }
    }

    /// A block as written: the block as the map stores it, without
    /// `parent` and without its fields, and the writes of the fields the
    /// value names (`null` removing one). Its id may not hold `|`, which
    /// separates a block from a field's name (FR-COLLAB-033).
    pub(crate) fn stored_page_block(value: &Value) -> Result<BlockWrite, CrdtError> {
        validate_page_blocks(std::slice::from_ref(value))?;
        // Checked above: the block is an object with an id.
        let id = page_block_id(value).unwrap_or_default().to_owned();
        if id.contains(FIELD_KEY_SEPARATOR) {
            return Err(CrdtError::InvalidSnapshot(format!(
                "a block's id may not hold '{FIELD_KEY_SEPARATOR}'"
            )));
        }
        let mut record = value.as_object().cloned().unwrap_or_default();
        // Where a block lies is its entry of `map:parents`, not the block's.
        record.remove(BLOCK_PARENT_KEY);
        let block_type = record
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let mut fields = Vec::new();
        if all_fields_in_map(&block_type) {
            // FR-COLLAB-081, FR-COLLAB-086, DR-0099: every non-identity key on
            // a row, canvas_object, poll_option, or comment routes into
            // `map:fields` so `add_blocks` writes the block and its fields in
            // one update.
            let extra: Vec<String> = record
                .keys()
                .filter(|name| !matches!(name.as_str(), "id" | "type"))
                .cloned()
                .collect();
            for name in extra {
                if let Some(value) = record.remove(&name) {
                    fields.push(field_write(&name, &value)?);
                }
            }
        } else {
            for (name, _) in block_fields(&block_type) {
                if let Some(value) = record.remove(*name) {
                    fields.push(field_write(name, &value)?);
                }
            }
            if block_type == "canvas" {
                if let Some(value) = record.remove(CANVAS_HEIGHT_FIELD) {
                    fields.push(field_write(CANVAS_HEIGHT_FIELD, &value)?);
                }
            } else if block_type == "map" {
                if let Some(value) = record.remove(CANVAS_HEIGHT_FIELD) {
                    fields.push(field_write(CANVAS_HEIGHT_FIELD, &value)?);
                }
                for name in MAP_DISPLAY_FIELDS {
                    if let Some(value) = record.remove(*name) {
                        fields.push(field_write(name, &value)?);
                    }
                }
            } else if matches!(block_type.as_str(), "checklist" | "table") {
                for name in CANVAS_OBJECT_FIELDS {
                    if let Some(value) = record.remove(*name) {
                        fields.push(field_write(name, &value)?);
                    }
                }
            }
        }
        let record = json_to_any(&Value::Object(record))?;
        check_js_integers(&record, "a page block")?;
        Ok(BlockWrite {
            id,
            record,
            block_type,
            fields,
            label: None,
        })
    }

    /// Replaces the page block shown at `index`, in its place. A block of
    /// another id takes that place under its own id, and the block it
    /// replaces goes with what lies inside it (FR-COLLAB-037).
    pub fn set_page_block(&mut self, index: u32, value: &Value) -> Result<(), CrdtError> {
        let write = Self::stored_page_block(value)?;
        let mut txn = self.doc.transact_mut();
        let shown = self.shown_block_id(&txn, index)?;
        if shown != write.id {
            if self.page_blocks.get(&txn, &write.id).is_some() {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "two page blocks have the id '{}'",
                    write.id
                )));
            }
            // A place the list kept for a block that is gone.
            self.remove_from_order(&mut txn, &write.id);
            let replaced = self.with_insides(&txn, std::slice::from_ref(&shown));
            // Its place, once the places of what goes with it are out.
            let order = self.stored_block_order(&txn);
            let first = order.iter().position(|id| *id == shown).unwrap_or(0);
            let doomed: std::collections::HashSet<&str> =
                replaced.iter().map(String::as_str).collect();
            let earlier = order[..first]
                .iter()
                .filter(|id| doomed.contains(id.as_str()))
                .count();
            let place = u32::try_from(first - earlier).unwrap_or(u32::MAX);
            self.remove_in(&mut txn, &replaced);
            self.page_block_order
                .insert(&mut txn, place, write.id.clone());
        }
        // Writing the block it already is changes nothing
        // (NFR-RELIABILITY-021).
        self.store_block(
            &mut txn,
            &write.id,
            write.record,
            &write.block_type,
            write.fields,
        );
        Ok(())
    }

    /// Inserts a block at the top, before the page block shown at `index`,
    /// or at the end.
    pub fn insert_page_block(&mut self, index: u32, value: &Value) -> Result<(), CrdtError> {
        let write = Self::stored_page_block(value)?;
        let mut txn = self.doc.transact_mut();
        if self.page_blocks.get(&txn, &write.id).is_some()
            && self.stored_block_order(&txn).contains(&write.id)
        {
            return Err(CrdtError::InvalidSnapshot(format!(
                "two page blocks have the id '{}'",
                write.id
            )));
        }
        // A place the list kept for a block that is gone is not this
        // block's: it goes where it was asked to.
        self.remove_from_order(&mut txn, &write.id);
        let place = self.order_place(&txn, index);
        // A page block lies at the top.
        self.block_parents.remove(&mut txn, &write.id);
        self.store_block(
            &mut txn,
            &write.id,
            write.record,
            &write.block_type,
            write.fields,
        );
        self.page_block_order.insert(&mut txn, place, write.id);
        Ok(())
    }

    /// Removes the page block shown at `index` with what lies inside it
    /// (FR-COLLAB-037).
    pub fn remove_page_block(&mut self, index: u32) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        let id = self.shown_block_id(&txn, index)?;
        let doomed = self.with_insides(&txn, &[id]);
        self.remove_in(&mut txn, &doomed);
        Ok(())
    }

    /// Moves the page block shown at `index` to be the one shown at `to`.
    /// Only the order list changes, so a change someone else makes to the
    /// block meanwhile stays (FR-SECTION-114).
    pub fn move_page_block(&mut self, index: u32, to: u32) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        let id = self.shown_block_id(&txn, index)?;
        if index == to {
            return Ok(());
        }
        self.remove_from_order(&mut txn, &id);
        let place = self.order_place(&txn, to);
        self.page_block_order.insert(&mut txn, place, id);
        Ok(())
    }

    /// Writes a block under its id (DR-0060): the block it already is
    /// changes nothing, another value replaces it, and a block the document
    /// does not show is placed before the block `before` or, when that is
    /// none or not shown, last. Its place is otherwise left as it is. The
    /// fields the value names are written one by one; the others stay.
    pub fn set_block(&mut self, value: &Value, before: Option<&str>) -> Result<(), CrdtError> {
        let write = Self::stored_page_block(value)?;
        let guarded = self.adds_labels([&write])?;
        self.transact_guarded(guarded, |this, txn| this.write_block(txn, write, before))
    }

    /// Whether writing `writes` writes an entry's label in [`crate::LABELS_ROOT`]:
    /// it adds an entry the document does not show yet, whose label is made
    /// with it (FR-CHECK-085), retypes a shown block to an entry (ensuring
    /// its label doc exists), or names the label of an entry it shows.
    /// Such a write is guarded ([`Self::transact_guarded`]), and no other
    /// is. A write naming a label over one the root already holds, whose
    /// content the format does not list, refuses the write before anything
    /// is written (FR-CHECK-083).
    fn adds_labels<'a>(
        &self,
        writes: impl IntoIterator<Item = &'a BlockWrite>,
    ) -> Result<bool, CrdtError> {
        let txn = self.doc.transact();
        let order: std::collections::HashSet<String> =
            self.stored_block_order(&txn).into_iter().collect();
        let mut guarded = false;
        for write in writes {
            if !write.may_write_label() {
                continue;
            }
            let existing = order
                .contains(&write.id)
                .then(|| self.page_blocks.get(&txn, &write.id))
                .flatten();
            let shown = existing.is_some();
            let names_label = write.names_label();
            let retyped_to_entry = existing
                .as_ref()
                .is_some_and(|stored| Self::stored_block_type(stored) != "entry");
            if shown && !names_label && !retyped_to_entry {
                continue;
            }
            guarded = true;
            if names_label
                && let Some(label) = label_element(&txn, &write.id)
                && let Some(doc) = label_doc(&txn, &label)
                && rich_text_bridge::read(
                    &txn,
                    &rich_text_bridge::Unit::element(&doc),
                    planrs_richtext::Embeds::Refuse,
                )
                .is_err()
            {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "the label of '{}' holds what the format does not list",
                    write.id
                )));
            }
        }
        Ok(guarded)
    }

    /// Adds a block inside the block `parent`, or at the top, in one
    /// transaction: the block, its fields, where it lies, and its place
    /// before the block `before` or last. A block the document already
    /// shows is changed and put there, keeping its place in the order.
    pub fn add_block(
        &mut self,
        value: &Value,
        before: Option<&str>,
        parent: Option<&str>,
    ) -> Result<(), CrdtError> {
        let write = Self::stored_page_block(value)?;
        if parent == Some(write.id.as_str()) {
            return Err(CrdtError::InvalidSnapshot(
                "a block cannot lie inside itself".to_string(),
            ));
        }
        let guarded = self.adds_labels([&write])?;
        self.transact_guarded(guarded, |this, txn| {
            this.write_parent(txn, &write.id, parent);
            this.write_block(txn, write, before)
        })
    }

    /// Writes where the block `id` lies: inside `parent`, or at the top.
    pub(crate) fn write_parent(
        &self,
        txn: &mut yrs::TransactionMut<'_>,
        id: &str,
        parent: Option<&str>,
    ) {
        match parent {
            Some(parent) => {
                self.block_parents
                    .try_update(txn, id, Any::String(parent.into()));
            }
            None => {
                self.block_parents.remove(txn, id);
            }
        }
    }

    /// Writes a block and, when the document does not show it yet, puts it
    /// in the order before `before` or last. An entry's label lives only in
    /// [`crate::LABELS_ROOT`] (FR-CHECK-079), never in a field: an added entry gets
    /// its label there in the same transaction (FR-CHECK-085), the label it
    /// is given, or the text its `label` names as plain text, or else an
    /// empty one; a write of an entry it shows that names a label writes it
    /// over that entry's label. An error leaves the transaction part written
    /// ([`write_label_plain`]).
    pub(crate) fn write_block(
        &self,
        txn: &mut yrs::TransactionMut<'_>,
        write: BlockWrite,
        before: Option<&str>,
    ) -> Result<(), rich_text_bridge::WriteError> {
        let BlockWrite {
            id,
            record,
            block_type,
            mut fields,
            label: given,
        } = write;
        let order = self.stored_block_order(txn);
        let old_type = self
            .page_blocks
            .get(txn, &id)
            .map(|stored| Self::stored_block_type(&stored).to_owned());
        let shown = order.contains(&id) && old_type.is_some();
        let retyped_to_entry = block_type == "entry" && old_type.as_deref() != Some("entry");
        // The label the entry is given, or else the text it names, when it
        // names one (any other value of its `label` reads as no text); the
        // field itself is never stored.
        let label = (block_type == "entry").then(|| {
            let text = fields
                .iter()
                .find(|(name, _)| name == LABEL_FIELD)
                .map(|(_, value)| match value {
                    Some(Any::String(text)) => text.to_string(),
                    _ => String::new(),
                });
            fields.retain(|(name, _)| name != LABEL_FIELD);
            given.or_else(|| text.map(planrs_richtext::Parsed::Literal))
        });
        self.store_block(txn, &id, record, &block_type, fields);
        #[cfg(test)]
        assert!(
            !crate::tests::PANIC_WHILE_WRITING_BLOCK.with(std::cell::Cell::get),
            "a panic inside Yrs, for the test"
        );
        match label {
            Some(Some(label)) => write_label(txn, &id, &label)?,
            // An added entry (or a shown block retyped to one) naming no text:
            // its label as it is, made empty when missing.
            Some(None) if !shown || retyped_to_entry => {
                ensure_label_doc(txn, &id);
            }
            _ => {}
        }
        if !shown {
            // A place the list kept for a block that was gone is not its.
            self.remove_from_order(txn, &id);
            let place = self.place_before(txn, before);
            self.page_block_order.insert(txn, place, id);
        }
        Ok(())
    }

    /// Writes a block's record and the fields `fields` names; a write that
    /// changes the block's type removes, in it, the fields its old type
    /// declares and the new one does not (FR-COLLAB-042), and an entry's
    /// label when it is no entry any more. An entry's `label` is never
    /// stored as a field: [`Self::write_block`] writes it in
    /// [`crate::LABELS_ROOT`], and the page-level writers, which hold no entries
    /// (an entry lies inside its checklist), drop it. Whether anything was
    /// written.
    pub(crate) fn store_block(
        &self,
        txn: &mut yrs::TransactionMut<'_>,
        id: &str,
        record: Any,
        block_type: &str,
        mut fields: Vec<FieldWrite>,
    ) -> bool {
        if block_type == "entry" {
            fields.retain(|(name, _)| name != LABEL_FIELD);
        }
        let old_type = self
            .page_blocks
            .get(txn, id)
            .map(|stored| Self::stored_block_type(&stored).to_owned());
        let mut written = self.page_blocks.try_update(txn, id, record);
        if let Some(old_type) = old_type
            && old_type != block_type
        {
            let incoming: std::collections::HashSet<&str> =
                fields.iter().map(|(name, _)| name.as_str()).collect();
            if all_fields_in_map(&old_type) {
                // FR-COLLAB-082, FR-COLLAB-086, DR-0099: retyping a row,
                // canvas_object, poll_option, or comment drops every existing
                // field of its block in `map:fields` in the same transaction.
                let removals = self.existing_field_removals(txn, id, &incoming);
                written |= self.write_fields(txn, id, removals);
            } else {
                let removals: Vec<FieldWrite> = retyped_fields(&old_type, block_type)
                    .into_iter()
                    .filter(|(name, _)| !incoming.contains(name.as_str()))
                    .collect();
                written |= self.write_fields(txn, id, removals);
                // An entry's label goes with its type, as its fields do.
                if old_type == "entry" {
                    remove_labels(txn, &std::iter::once(id).collect());
                }
            }
        }
        self.write_fields(txn, id, fields) || written
    }

    /// Writes that remove every existing field of `id` in [`FIELDS_ROOT`]
    /// whose name is not in `keep` (`FR-COLLAB-082`).
    fn existing_field_removals<T: ReadTxn>(
        &self,
        txn: &T,
        id: &str,
        keep: &std::collections::HashSet<&str>,
    ) -> Vec<FieldWrite> {
        self.fields
            .keys(txn)
            .filter_map(|key| {
                let (block, name) = split_field_key(key)?;
                (block == id && !keep.contains(name)).then(|| (name.to_owned(), None))
            })
            .collect()
    }

    /// Adds several blocks in one transaction, each with its fields, inside
    /// the block it names or at the top, before the block it names or last,
    /// in the order given: what seeds a document, copies a tree of blocks,
    /// or adds a checklist with its entries, is one update. A block whose
    /// parent is neither shown nor added before it is not added. Returns how
    /// many were.
    pub fn add_blocks(&mut self, blocks: &[NewBlock]) -> Result<usize, CrdtError> {
        let stored = blocks
            .iter()
            .map(|new| {
                let mut write = Self::stored_page_block(&new.block)?;
                write.label = new.label.as_deref().map(parsed_label).transpose()?;
                Ok(write)
            })
            .collect::<Result<Vec<_>, CrdtError>>()?;
        let guarded = self.adds_labels(&stored)?;
        self.transact_guarded(guarded, |this, txn| {
            let mut shown: std::collections::HashSet<String> = this
                .shown_blocks(&*txn)
                .blocks
                .iter()
                .filter_map(|(_, block)| page_block_id(block))
                .map(str::to_owned)
                .collect();
            let mut added = 0;
            for (new, write) in blocks.iter().zip(stored) {
                let parent = new.parent.as_deref();
                if parent == Some(write.id.as_str())
                    || parent.is_some_and(|parent| !shown.contains(parent))
                {
                    continue;
                }
                let id = write.id.clone();
                this.write_parent(txn, &id, parent);
                this.write_block(txn, write, new.before.as_deref())?;
                shown.insert(id);
                added += 1;
            }
            Ok(added)
        })
    }

    /// The entry `id`'s label in [`crate::LABELS_ROOT`] as its XML text form
    /// (`<rich-text v="1">…`), read tolerantly, what an add hands back to
    /// put the label back with its formatting ([`NewBlock::label`]).
    /// `None` when the root holds no label naming it.
    #[must_use]
    pub fn label_rich_text(&self, id: &str) -> Option<String> {
        label_xml(&self.doc.transact(), id)
    }

    /// Moves shown blocks inside the block `parent`, or to the top, before
    /// the block `before` or last, keeping their order, in one transaction.
    /// A block is left where it is when it is not shown, when `parent` is
    /// not shown, and when `parent` is the block itself or lies inside it.
    /// Returns how many were moved.
    pub fn move_blocks(
        &mut self,
        ids: &[String],
        parent: Option<&str>,
        before: Option<&str>,
    ) -> Result<usize, CrdtError> {
        let mut txn = self.doc.transact_mut();
        let ShownBlocks { blocks, parents } = self.shown_blocks(&txn);
        let shown: std::collections::HashSet<&str> = blocks
            .iter()
            .filter_map(|(_, block)| page_block_id(block))
            .collect();
        if parent.is_some_and(|parent| !shown.contains(parent)) {
            return Ok(0);
        }
        // The blocks `parent` lies inside, itself included.
        let mut above = std::collections::HashSet::new();
        let mut at = parent;
        while let Some(id) = at {
            if !above.insert(id) {
                break;
            }
            at = parents.get(id).map(String::as_str);
        }
        let moving: Vec<&String> = ids
            .iter()
            .filter(|id| shown.contains(id.as_str()) && !above.contains(id.as_str()))
            .collect();
        if moving.is_empty() {
            return Ok(0);
        }
        for id in &moving {
            self.write_parent(&mut txn, id, parent);
        }
        // Their place: before `before`, unless that is one of them.
        let before = before.filter(|before| !moving.iter().any(|id| id.as_str() == *before));
        let order = self.stored_block_order(&txn);
        let target = before
            .filter(|before| shown.contains(before))
            .and_then(|before| order.iter().position(|other| other == before))
            .unwrap_or(order.len());
        let moved: std::collections::HashSet<&str> = moving.iter().map(|id| id.as_str()).collect();
        let places: Vec<usize> = order
            .iter()
            .enumerate()
            .filter(|(_, other)| moved.contains(other.as_str()))
            .map(|(place, _)| place)
            .collect();
        // Already there, in this order, each once: the order is not written.
        let in_place = places.len() == moving.len()
            && places.last().is_none_or(|last| last + 1 == target)
            && places.windows(2).all(|pair| pair[0] + 1 == pair[1])
            && places
                .iter()
                .zip(&moving)
                .all(|(place, id)| &order[*place] == *id);
        if !in_place {
            let removed_before = places.iter().filter(|place| **place < target).count();
            for place in places.iter().rev() {
                self.page_block_order
                    .remove(&mut txn, u32::try_from(*place).unwrap_or(u32::MAX));
            }
            let place = u32::try_from(target - removed_before).unwrap_or(u32::MAX);
            self.page_block_order.insert_range(
                &mut txn,
                place,
                moving.iter().map(|id| id.as_str()),
            );
        }
        Ok(moving.len())
    }

    /// `ids` and every block that lies inside one of them, by what the
    /// document stores, shown or not: nothing that lay inside a removed
    /// block is left pointing at it.
    fn with_insides<T: ReadTxn>(&self, txn: &T, ids: &[String]) -> Vec<String> {
        let mut inside: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        for (id, value) in self.block_parents.iter(txn) {
            if let yrs::Out::Any(Any::String(parent)) = value {
                inside
                    .entry(parent.to_string())
                    .or_default()
                    .push(id.to_owned());
            }
        }
        let mut seen = std::collections::HashSet::new();
        let mut doomed = Vec::new();
        let mut stack: Vec<String> = ids.to_vec();
        while let Some(id) = stack.pop() {
            if !seen.insert(id.clone()) {
                continue;
            }
            if let Some(children) = inside.get(&id) {
                stack.extend(children.iter().cloned());
            }
            doomed.push(id);
        }
        doomed
    }

    /// Removes `places`, in ascending order, from the order list: each run
    /// of adjacent places at once, from the end, so earlier places stay
    /// what they were.
    fn remove_order_places(&self, txn: &mut yrs::TransactionMut<'_>, places: &[u32]) {
        let mut end = places.len();
        while end > 0 {
            let mut start = end - 1;
            while start > 0 && places[start - 1] + 1 == places[start] {
                start -= 1;
            }
            self.page_block_order.remove_range(
                txn,
                places[start],
                places[end - 1] - places[start] + 1,
            );
            end = start;
        }
    }

    /// Removes blocks: every place of theirs in the order list, the blocks,
    /// where they lay, their fields, their labels in [`crate::LABELS_ROOT`]
    /// (FR-CHECK-080), and, for every removed `column` block whose parent
    /// table stays, the corresponding `<siblingRowId>|<colId>` cell fields on
    /// every sibling `row` block in that same parent table (FR-COLLAB-083).
    /// Returns how many blocks the document held or listed.
    pub(crate) fn remove_in(&self, txn: &mut yrs::TransactionMut<'_>, ids: &[String]) -> usize {
        let doomed: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        // FR-COLLAB-083: collect doomed `column` blocks whose parent table is
        // not also being removed so their sibling rows' cell fields are
        // cleaned in the same transaction.
        let mut deleted_columns: std::collections::HashMap<String, Vec<&str>> =
            std::collections::HashMap::new();
        for id in &doomed {
            let is_column = matches!(
                self.page_blocks.get(txn, id),
                Some(yrs::Out::Any(Any::Map(entries)))
                    if matches!(entries.get("type"), Some(Any::String(kind)) if kind.as_ref() == "column")
            );
            if !is_column {
                continue;
            }
            if let Some(yrs::Out::Any(Any::String(parent))) = self.block_parents.get(txn, id)
                && !doomed.contains(parent.as_ref())
            {
                deleted_columns
                    .entry(parent.to_string())
                    .or_default()
                    .push(*id);
            }
        }
        let orphan_cell_keys: Vec<String> = if deleted_columns.is_empty() {
            Vec::new()
        } else {
            let mut keys = Vec::new();
            for (sibling, parent) in self.block_parents.iter(txn) {
                let yrs::Out::Any(Any::String(parent)) = parent else {
                    continue;
                };
                if doomed.contains(sibling) {
                    continue;
                }
                let Some(col_ids) = deleted_columns.get(parent.as_ref()) else {
                    continue;
                };
                let is_row = matches!(
                    self.page_blocks.get(txn, sibling),
                    Some(yrs::Out::Any(Any::Map(entries)))
                        if matches!(entries.get("type"), Some(Any::String(kind)) if kind.as_ref() == "row")
                );
                if is_row {
                    for col_id in col_ids {
                        keys.push(field_key(sibling, col_id));
                    }
                }
            }
            keys
        };
        // The order list is read once, and its places removed from the
        // end, so earlier places stay what they were.
        let order = self.stored_block_order(txn);
        let places: Vec<u32> = (0u32..)
            .zip(&order)
            .filter(|(_, id)| doomed.contains(id.as_str()))
            .map(|(place, _)| place)
            .collect();
        let listed: std::collections::HashSet<&str> = places
            .iter()
            .map(|place| order[*place as usize].as_str())
            .collect();
        self.remove_order_places(txn, &places);
        let mut removed = 0;
        for id in &doomed {
            let held = self.page_blocks.remove(txn, id).is_some();
            self.block_parents.remove(txn, id);
            removed += usize::from(held || listed.contains(id));
        }
        self.remove_fields(txn, &doomed);
        for key in orphan_cell_keys {
            self.fields.remove(txn, &key);
        }
        remove_labels(txn, &doomed);
        removed
    }

    /// Removes blocks and every block inside them, with their fields, in
    /// one transaction (FR-COLLAB-037). Returns how many blocks were
    /// removed.
    pub fn remove_block_trees(&mut self, ids: &[String]) -> Result<usize, CrdtError> {
        let mut txn = self.doc.transact_mut();
        let doomed = self.with_insides(&txn, ids);
        Ok(self.remove_in(&mut txn, &doomed))
    }

    /// Changes a shown block: each entry of `patch` replaces the value of
    /// its name, and `null` removes it. A name that is a field of the
    /// block's type is written as that field (FR-COLLAB-033); any other
    /// changes the block as stored. `false`, and nothing written, when the
    /// block is not shown or already has these values; its `id` and where
    /// it lies (`parent`) are never changed here.
    pub fn patch_block(&mut self, id: &str, patch: &Value) -> Result<bool, CrdtError> {
        let Some(patch) = patch.as_object() else {
            return Err(CrdtError::InvalidSnapshot(
                "a block is changed by an object of its fields".to_string(),
            ));
        };
        let mut fields = Vec::new();
        let (record, old_type, block_type, label, needs_empty_label) = {
            let txn = self.doc.transact();
            let Some((_, mut block)) = self
                .shown_blocks(&txn)
                .blocks
                .into_iter()
                .find(|(_, block)| page_block_id(block) == Some(id))
            else {
                return Ok(false);
            };
            let before = block.clone();
            let block_type = patch
                .get("type")
                .or_else(|| block.get("type"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if let Some(stored) = block.as_object_mut() {
                for (name, value) in patch {
                    if name == "id" || name == BLOCK_PARENT_KEY {
                        continue;
                    }
                    if is_routed_field(&block_type, name) {
                        fields.push(field_write(name, value)?);
                    } else if value.is_null() {
                        stored.remove(name);
                    } else {
                        stored.insert(name.clone(), value.clone());
                    }
                }
            }
            // An entry's label is plain text over its label (DR-0068 (d)):
            // strip it before computing `keep` / retype removals so a
            // `canvas_object`/`row` -> `entry` retype always drops `<id>|label`
            // from `map:fields` (FR-COLLAB-082, FR-COLLAB-086).
            let label = label_write(&block_type, &mut fields);
            // A change of type drops the old type's fields (FR-COLLAB-042,
            // FR-COLLAB-082, FR-COLLAB-085, FR-COLLAB-086, FR-COLLAB-087).
            let old_type = before
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if old_type != block_type {
                let keep: std::collections::HashSet<&str> =
                    fields.iter().map(|(name, _)| name.as_str()).collect();
                if all_fields_in_map(&old_type) {
                    fields.extend(self.existing_field_removals(&txn, id, &keep));
                } else {
                    let removals: Vec<FieldWrite> = retyped_fields(&old_type, &block_type)
                        .into_iter()
                        .filter(|(name, _)| !keep.contains(name.as_str()))
                        .collect();
                    fields.extend(removals);
                }
            }
            let record = if block == before {
                None
            } else {
                let record = json_to_any(&block)?;
                check_js_integers(&record, "a page block")?;
                Some(record)
            };
            let retyped_to_entry = old_type != "entry" && block_type == "entry" && label.is_none();
            let needs_empty_label = retyped_to_entry
                && label_element(&txn, id)
                    .and_then(|el| label_doc(&txn, &el))
                    .is_none();
            (record, old_type, block_type, label, needs_empty_label)
        };
        let retyped_from_entry = old_type == "entry" && block_type != "entry";
        self.transact_guarded(label.is_some() || needs_empty_label, |this, txn| {
            let mut changed = false;
            if let Some(record) = record {
                changed |= this.page_blocks.try_update(txn, id, record);
            }
            changed |= this.write_fields(txn, id, fields);
            // An entry's label goes with its type, as its fields do.
            if retyped_from_entry {
                remove_labels(txn, &std::iter::once(id).collect());
            }
            if let Some(text) = label {
                let before = label_element(&*txn, id).map(|label| label_plain_text(&*txn, &label));
                write_label_plain(txn, id, &text)?;
                changed |= before.as_deref() != Some(text.as_str());
            } else if needs_empty_label {
                ensure_label_doc(txn, id);
                changed = true;
            }
            Ok(changed)
        })
    }

    /// Changes fields of a shown block one by one (FR-COLLAB-033): each
    /// entry of `fields` replaces the field of its name, and `null` removes
    /// it; the block itself, and its other fields, are not written, so a
    /// change someone else makes to them meanwhile stays. A field may hold
    /// any plain value within the document's limits, whatever its kind
    /// (FR-COLLAB-038). An entry's `label` is written as plain text over
    /// its label in [`crate::LABELS_ROOT`], only what differs (DR-0068 (d)).
    /// `false`, and nothing written, when the document does not show the
    /// block.
    pub fn set_block_fields(&mut self, id: &str, fields: &Value) -> Result<bool, CrdtError> {
        let Some(fields) = fields.as_object() else {
            return Err(CrdtError::InvalidSnapshot(
                "a block's fields are changed by an object of them".to_string(),
            ));
        };
        let Some(block_type) = self.shown_block_type(&self.doc.transact(), id) else {
            return Ok(false);
        };
        let mut writes = fields
            .iter()
            .map(|(name, value)| field_write(name, value))
            .collect::<Result<Vec<_>, _>>()?;
        // An entry's label is plain text over its label (DR-0068 (d)).
        let label = label_write(&block_type, &mut writes);
        self.transact_guarded(label.is_some(), |this, txn| {
            this.write_fields(txn, id, writes);
            if let Some(text) = label {
                write_label_plain(txn, id, &text)?;
            }
            Ok(true)
        })
    }

    /// Changes fields across several shown blocks in one transaction
    /// (FR-COLLAB-084): every field write is validated against `FR-COLLAB-038`
    /// (and `MAX_BLOCK_FIELDS`) before anything is written, so an error
    /// leaves the document untouched. An entry's `label` is written as plain
    /// text over its label in [`crate::LABELS_ROOT`], never in `map:fields`
    /// (DR-0068 (d)). Unshown blocks are skipped; returns how many shown
    /// block entries were processed.
    pub fn set_blocks_fields(
        &mut self,
        updates: &[(String, BTreeMap<String, Value>)],
    ) -> Result<usize, CrdtError> {
        let mut validated: Vec<(&str, Vec<FieldWrite>)> = Vec::with_capacity(updates.len());
        for (id, fields) in updates {
            let writes = fields
                .iter()
                .map(|(name, value)| field_write(name, value))
                .collect::<Result<Vec<_>, _>>()?;
            validated.push((id.as_str(), writes));
        }
        let (shown, guarded) = {
            let txn = self.doc.transact();
            let shown_types = self.shown_block_types(&txn);
            let shown: Vec<(&str, Vec<FieldWrite>, Option<String>)> = validated
                .into_iter()
                .filter_map(|(id, mut writes)| {
                    let block_type = shown_types.get(id)?;
                    let label = label_write(block_type, &mut writes);
                    Some((id, writes, label))
                })
                .collect();
            let adding_ids: std::collections::HashSet<&str> = shown
                .iter()
                .filter(|(_, writes, _)| writes.iter().any(|(_, value)| value.is_some()))
                .map(|(id, _, _)| *id)
                .collect();
            if !adding_ids.is_empty() {
                let mut per_block: std::collections::HashMap<
                    &str,
                    std::collections::HashSet<String>,
                > = std::collections::HashMap::with_capacity(adding_ids.len());
                for key in self.fields.keys(&txn) {
                    if let Some((block, name)) = split_field_key(key)
                        && adding_ids.contains(block)
                    {
                        per_block.entry(block).or_default().insert(name.to_owned());
                    }
                }
                for (id, writes, _) in &shown {
                    if !adding_ids.contains(id) {
                        continue;
                    }
                    let names = per_block.entry(id).or_default();
                    for (name, value) in writes {
                        match value {
                            Some(_) => {
                                names.insert(name.clone());
                            }
                            None => {
                                names.remove(name);
                            }
                        }
                    }
                }
                if per_block
                    .values()
                    .any(|names| names.len() > MAX_BLOCK_FIELDS)
                {
                    return Err(CrdtError::InvalidSnapshot(format!(
                        "a block has at most {MAX_BLOCK_FIELDS} fields"
                    )));
                }
            }
            let guarded = shown.iter().any(|(_, _, label)| label.is_some());
            (shown, guarded)
        };
        let count = shown.len();
        self.transact_guarded(guarded, |this, txn| {
            for (id, writes, label) in shown {
                this.write_fields(txn, id, writes);
                if let Some(text) = label {
                    write_label_plain(txn, id, &text)?;
                }
            }
            Ok(count)
        })
    }

    /// Removes several blocks in one transaction, as [`Self::remove_block`]
    /// removes one. Returns how many the document held.
    pub fn remove_blocks(&mut self, ids: &[String]) -> Result<usize, CrdtError> {
        let mut txn = self.doc.transact_mut();
        Ok(self.remove_in(&mut txn, ids))
    }

    /// Removes a block, its place, where it lay, and its fields. `false`
    /// when the document holds no such block. Blocks inside it are left: a
    /// reader shows them at the top, and whoever removes a block removes
    /// them too when they are to go ([`Self::remove_block_trees`]).
    pub fn remove_block(&mut self, id: &str) -> Result<bool, CrdtError> {
        let mut txn = self.doc.transact_mut();
        Ok(self.remove_in(&mut txn, &[id.to_owned()]) > 0)
    }

    /// Moves a shown block before the block `before`, or last. Only the
    /// order list changes, so a change someone else makes to the block
    /// meanwhile stays. `false` when the block is not shown.
    pub fn move_block(&mut self, id: &str, before: Option<&str>) -> Result<bool, CrdtError> {
        let mut txn = self.doc.transact_mut();
        if self.page_blocks.get(&txn, id).is_none() {
            return Ok(false);
        }
        let order = self.stored_block_order(&txn);
        if before == Some(id) {
            return Ok(order.iter().any(|other| other == id));
        }
        let places: Vec<usize> = order
            .iter()
            .enumerate()
            .filter(|(_, other)| other.as_str() == id)
            .map(|(place, _)| place)
            .collect();
        let Some(first) = places.first().copied() else {
            return Ok(false);
        };
        // Where it already is, once: nothing to write
        // (NFR-RELIABILITY-021).
        let target = before
            .filter(|before| self.page_blocks.get(&txn, before).is_some())
            .and_then(|before| order.iter().position(|other| other == before))
            .unwrap_or(order.len());
        if places.len() == 1 && first + 1 == target {
            return Ok(true);
        }
        self.remove_from_order(&mut txn, id);
        let place = self.place_before(&txn, before);
        self.page_block_order.insert(&mut txn, place, id);
        Ok(true)
    }

    /// Puts a block inside another, or at the top with `None`. Only where
    /// it lies changes: the block and its place in the order stay.
    pub fn set_block_parent(&mut self, id: &str, parent: Option<&str>) -> Result<(), CrdtError> {
        if parent == Some(id) {
            return Err(CrdtError::InvalidSnapshot(
                "a block cannot lie inside itself".to_string(),
            ));
        }
        let mut txn = self.doc.transact_mut();
        self.write_parent(&mut txn, id, parent);
        Ok(())
    }

    /// Where in the stored order list a block goes to be shown before
    /// `before`: that block's first place, or the end.
    fn place_before<T: ReadTxn>(&self, txn: &T, before: Option<&str>) -> u32 {
        let order = self.stored_block_order(txn);
        // A block that is not shown has no place to go before.
        let place = before
            .filter(|before| self.page_blocks.get(txn, before).is_some())
            .and_then(|before| order.iter().position(|id| id == before));
        place.map_or_else(
            || self.page_block_order.len(txn),
            |place| u32::try_from(place).unwrap_or(u32::MAX),
        )
    }

    /// The parent of each `shown` block that lies inside another shown
    /// block, as a reader is to take it: a parent that is not shown, and one
    /// that closes a loop, is left out, so that block is at the top.
    pub(crate) fn shown_block_parents<T: ReadTxn>(
        &self,
        txn: &T,
        shown: &std::collections::HashSet<&str>,
    ) -> BTreeMap<String, String> {
        let mut parents = BTreeMap::new();
        for (id, value) in self.block_parents.iter(txn) {
            if let yrs::Out::Any(Any::String(parent)) = value
                && shown.contains(id)
                && shown.contains(parent.as_ref())
                && id != parent.as_ref()
            {
                parents.insert(id.to_owned(), parent.to_string());
            }
        }
        // Two people moved two blocks into each other. Every block is
        // walked once: a walk that comes back to a block of its own path
        // found a loop, which is opened at its smallest id, the same on
        // every device.
        // By id: `false` while the block is on the path being walked,
        // `true` once its walk has ended.
        let mut seen: std::collections::HashMap<String, bool> =
            std::collections::HashMap::with_capacity(parents.len());
        let mut opened: Vec<String> = Vec::new();
        let starts: Vec<String> = parents.keys().cloned().collect();
        for start in starts {
            if seen.contains_key(&start) {
                continue;
            }
            let mut path: Vec<String> = Vec::new();
            let mut at = Some(start);
            while let Some(id) = at {
                match seen.get(&id) {
                    Some(true) => break,
                    Some(false) => {
                        // The loop is the path from `id` on.
                        let from = path.iter().position(|other| *other == id).unwrap_or(0);
                        if let Some(first) = path[from..].iter().min() {
                            opened.push(first.clone());
                        }
                        break;
                    }
                    None => {
                        seen.insert(id.clone(), false);
                        at = parents.get(&id).cloned();
                        path.push(id);
                    }
                }
            }
            for id in path {
                seen.insert(id, true);
            }
        }
        for id in opened {
            parents.remove(&id);
        }
        parents
    }

    /// The ids a list root holds, in order, as stored. `name` is the name
    /// after `list:`.
    pub fn list_ids(&self, name: &str) -> Result<Vec<String>, CrdtError> {
        let list = self.id_list(name)?;
        let txn = self.doc.transact();
        Ok(Self::ids_of(&list, &txn))
    }

    /// Moves `id` in a list root before `before`, or last; an id the list
    /// does not hold is added there. Every other place of it is removed.
    pub fn move_in_list(
        &mut self,
        name: &str,
        id: &str,
        before: Option<&str>,
    ) -> Result<(), CrdtError> {
        self.place_in_list(name, &[id.to_owned()], before)
    }

    /// Puts `ids`, in their order, in a list root before `before`, or last,
    /// in one transaction: each is taken from wherever the list held it.
    /// Nothing else in the list is touched.
    pub fn place_in_list(
        &mut self,
        name: &str,
        ids: &[String],
        before: Option<&str>,
    ) -> Result<(), CrdtError> {
        // An id cannot be placed before itself.
        let before = before.filter(|before| !ids.iter().any(|id| id == before));
        let list = self.id_list(name)?;
        let mut txn = self.doc.transact_mut();
        // Places are those of the list as stored: what is no id in it
        // takes a place too.
        let held = Self::stored_ids(&list, &txn);
        let moved: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let target = before
            .and_then(|before| {
                held.iter()
                    .position(|other| other.as_deref() == Some(before))
            })
            .unwrap_or(held.len());
        // Already there, in this order, and nowhere else: nothing to write.
        let places: Vec<usize> = held
            .iter()
            .enumerate()
            .filter(|(_, other)| other.as_deref().is_some_and(|other| moved.contains(other)))
            .map(|(place, _)| place)
            .collect();
        let in_place = places.len() == ids.len()
            && places.last().is_none_or(|last| last + 1 == target)
            && places.windows(2).all(|pair| pair[0] + 1 == pair[1])
            && places
                .iter()
                .zip(ids)
                .all(|(place, id)| held[*place].as_deref() == Some(id.as_str()));
        if in_place {
            return Ok(());
        }
        let removed_before = places.iter().filter(|place| **place < target).count();
        for place in places.iter().rev() {
            list.remove(&mut txn, u32::try_from(*place).unwrap_or(u32::MAX));
        }
        let place = u32::try_from(target - removed_before).unwrap_or(u32::MAX);
        list.insert_range(&mut txn, place, ids.iter().map(String::as_str));
        Ok(())
    }

    /// Removes every place of `id` from a list root. `false` when it held
    /// none.
    pub fn remove_from_list(&mut self, name: &str, id: &str) -> Result<bool, CrdtError> {
        let list = self.id_list(name)?;
        let mut txn = self.doc.transact_mut();
        let places: Vec<usize> = Self::stored_ids(&list, &txn)
            .iter()
            .enumerate()
            .filter(|(_, other)| other.as_deref() == Some(id))
            .map(|(place, _)| place)
            .collect();
        for place in places.iter().rev() {
            list.remove(&mut txn, u32::try_from(*place).unwrap_or(u32::MAX));
        }
        Ok(!places.is_empty())
    }

    /// The list root `list:<name>`.
    fn id_list(&self, name: &str) -> Result<ArrayRef, CrdtError> {
        let root = format!("{}{name}", update_skim::LIST_ROOT_PREFIX);
        if name.is_empty() || root.len() > update_skim::MAX_ROOT_NAME_BYTES {
            return Err(CrdtError::InvalidSnapshot(format!(
                "'{name}' does not name a list"
            )));
        }
        Ok(self.doc.get_or_insert_array(root))
    }

    /// The strings a list holds; anything else in it is skipped.
    fn ids_of<T: ReadTxn>(list: &ArrayRef, txn: &T) -> Vec<String> {
        Self::stored_ids(list, txn).into_iter().flatten().collect()
    }

    /// What a list holds, place by place: an id, or `None` for anything
    /// that is no string.
    fn stored_ids<T: ReadTxn>(list: &ArrayRef, txn: &T) -> Vec<Option<String>> {
        list.iter(txn)
            .map(|value| match value {
                yrs::Out::Any(Any::String(id)) => Some(id.to_string()),
                _ => None,
            })
            .collect()
    }

    /// Makes `blocks` the page's blocks, at the top, changing only what
    /// differs: a block is written when it is new or changed, and the order
    /// of the blocks at the top is rewritten only when it differs. What lies
    /// inside a listed block stays, with its fields and its place among its
    /// siblings (FR-COLLAB-036); every other block goes, with its fields.
    /// Used to seed a new page.
    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.set_page_blocks", skip_all)
    )]
    pub fn set_page_blocks(&mut self, blocks: &Value) -> Result<(), CrdtError> {
        let blocks = blocks.as_array().ok_or_else(|| {
            CrdtError::InvalidSnapshot("page blocks must be an array".to_string())
        })?;
        validate_page_blocks(blocks)?;
        let stored = blocks
            .iter()
            .map(Self::stored_page_block)
            .collect::<Result<Vec<_>, _>>()?;
        let mut txn = self.doc.transact_mut();
        let order: Vec<String> = stored.iter().map(|write| write.id.clone()).collect();
        let listed: std::collections::HashSet<&str> = order.iter().map(String::as_str).collect();
        // What lies inside a listed block, by what the document stores.
        let inside: std::collections::HashSet<String> = self
            .with_insides(&txn, &order)
            .into_iter()
            .filter(|id| !listed.contains(id.as_str()))
            .collect();
        let gone: Vec<String> = self
            .page_blocks
            .keys(&txn)
            .filter(|id| !listed.contains(id) && !inside.contains(*id))
            .map(str::to_owned)
            .collect();
        for id in &gone {
            self.page_blocks.remove(&mut txn, id);
            self.block_parents.remove(&mut txn, id);
        }
        // Fields of blocks that are gone, or were before, are not kept.
        let orphaned: Vec<String> = self
            .fields
            .keys(&txn)
            .filter(|key| {
                key.split_once(FIELD_KEY_SEPARATOR)
                    .is_none_or(|(id, _)| !listed.contains(id) && !inside.contains(id))
            })
            .map(str::to_owned)
            .collect();
        for key in orphaned {
            self.fields.remove(&mut txn, &key);
        }
        for write in stored {
            // The page's blocks lie at the top.
            self.block_parents.remove(&mut txn, &write.id);
            self.store_block(
                &mut txn,
                &write.id,
                write.record,
                &write.block_type,
                write.fields,
            );
        }
        // The order list, without the places of what lies inside a listed
        // block, is to be the order given.
        let stored_order = self.stored_block_order(&txn);
        let at_top: Vec<&String> = stored_order
            .iter()
            .filter(|id| !inside.contains(*id))
            .collect();
        if !at_top.iter().copied().eq(order.iter()) {
            let places: Vec<u32> = (0u32..)
                .zip(&stored_order)
                .filter(|(_, id)| !inside.contains(*id))
                .map(|(place, _)| place)
                .collect();
            self.remove_order_places(&mut txn, &places);
            // One insertion for the whole order; an empty one inserts
            // nothing.
            self.page_block_order.insert_range(&mut txn, 0, order);
        }
        Ok(())
    }

    /// Refuses what a document's blocks and fields may not hold
    /// (FR-COLLAB-038): a block whose id holds `|`, a field's key that
    /// names no block and field (`<block>|<name>`), a field's value larger
    /// than [`MAX_FIELD_BYTES`] or holding an integer no JavaScript number
    /// holds exactly, and more than [`MAX_BLOCK_FIELDS`] fields of one
    /// block. Read when an update changed the document's structure; a
    /// stored document is not refused for it when it is loaded.
    pub(crate) fn check_blocks_and_fields<T: ReadTxn>(&self, txn: &T) -> Result<(), CrdtError> {
        // A read skips an element of the order that is no id and a listed
        // block that is no plain object under its own id or holds an
        // integer no JavaScript number holds (NFR-RELIABILITY-030); an
        // update that makes one is refused here.
        let mut listed = std::collections::HashSet::new();
        for value in self.page_block_order.iter(txn) {
            let yrs::Out::Any(Any::String(id)) = value else {
                return Err(CrdtError::InvalidSnapshot(
                    "the block order must be a list of ids".into(),
                ));
            };
            if !listed.insert(id.clone()) {
                continue;
            }
            let Some(yrs::Out::Any(record)) = self.page_blocks.get(txn, &id) else {
                continue;
            };
            let Any::Map(entries) = &record else {
                return Err(CrdtError::InvalidSnapshot(
                    "a page block must be a plain object".into(),
                ));
            };
            if !matches!(entries.get("id"), Some(Any::String(stored)) if **stored == *id) {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "the page block stored under '{id}' has another id"
                )));
            }
            check_js_integers(&record, "a page block")?;
        }
        if self
            .page_blocks
            .keys(txn)
            .any(|id| id.contains(FIELD_KEY_SEPARATOR))
        {
            return Err(CrdtError::InvalidSnapshot(format!(
                "a block's id may not hold '{FIELD_KEY_SEPARATOR}'"
            )));
        }
        let mut counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for (key, value) in self.fields.iter(txn) {
            let Some((id, _)) = split_field_key(key) else {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "a field's key names a block and a field, as '<block>{FIELD_KEY_SEPARATOR}<name>'"
                )));
            };
            // Shared types are refused before this is read.
            if let yrs::Out::Any(value) = value {
                check_js_integers(&value, "a block's field")?;
                if value_size(&value) > MAX_FIELD_BYTES {
                    return Err(CrdtError::InvalidSnapshot(format!(
                        "a block's field holds at most {MAX_FIELD_BYTES} bytes"
                    )));
                }
            }
            let count = counts.entry(id).or_default();
            *count += 1;
            if *count > MAX_BLOCK_FIELDS {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "a block has at most {MAX_BLOCK_FIELDS} fields"
                )));
            }
        }
        Ok(())
    }
}
