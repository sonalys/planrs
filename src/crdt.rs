use std::collections::{BTreeMap, BTreeSet};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use chrono::{DateTime, NaiveDate};

use crate::update_skim;
#[cfg(not(target_arch = "wasm32"))]
use crate::update_skim::{MAX_TYPE_DEPTH, SkimError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use yrs::types::{EntryChange, Event};
use yrs::{
    Any, Array, ArrayRef, DeepObservable, Doc, Map, MapRef, Number, ReadTxn, StateVector, Transact,
    Update, WriteTxn, types::ToJson, updates::decoder::Decode,
};

const SHAPE_DEFINITION: &str = "definition";

/// Reserved Yrs root map for document properties. It is intentionally outside
/// the shaped content sections so properties can be edited per key and merge
/// while offline.
pub const PROPERTIES_SECTION: &str = "properties";

/// Structural properties remain REST-only so permission checks and folder
/// moves stay server-authoritative. Every other property comes from the CRDT
/// `properties` section.
pub const STRUCTURAL_PROPERTY_KEYS: [&str; 3] = ["content_type", "folder", "parent"];

/// The keys a writer sets by name on a page read by id (DR-0068 (l)): the
/// system keys that are not structural. Every other property of the page
/// is written by its id.
pub const PAGE_KEYS_BY_NAME: [&str; 3] = ["title", "source", "path"];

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
const FIELD_KEY_SEPARATOR: char = '|';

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
enum FieldKind {
    Bool,
    String,
    Integer,
}

impl FieldKind {
    /// Whether `value` is of this kind: an integer one a JavaScript number
    /// holds exactly.
    fn accepts(self, value: &Value) -> bool {
        match self {
            Self::Bool => value.is_boolean(),
            Self::String => value.is_string(),
            Self::Integer => value
                .as_i64()
                .is_some_and(|integer| !encodes_as_bigint(integer)),
        }
    }

    const fn name(self) -> &'static str {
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
fn field_kind(block_type: &str, name: &str) -> Option<FieldKind> {
    block_fields(block_type)
        .iter()
        .find(|(field, _)| *field == name)
        .map(|(_, kind)| *kind)
}

/// The names a block of `block_type` keeps in its record, never in a
/// field of the same name (FR-COLLAB-041, DR-0067): an entry's `page`,
/// which is read from neither (FR-CHECK-092), none for a table column or
/// row (`FR-COLLAB-080`, `FR-COLLAB-081`), and the value of every other
/// block.
fn record_names(block_type: &str) -> &'static [&'static str] {
    match block_type {
        "entry" => &["page"],
        "column" | "row" => &[],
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
        ],
    }
}

/// The key of a block's field in [`FIELDS_ROOT`].
fn field_key(id: &str, name: &str) -> String {
    format!("{id}{FIELD_KEY_SEPARATOR}{name}")
}

/// The block and the field a key of [`FIELDS_ROOT`] names; `None` for a
/// key that names no block or no field.
fn split_field_key(key: &str) -> Option<(&str, &str)> {
    key.split_once(FIELD_KEY_SEPARATOR)
        .filter(|(id, name)| !id.is_empty() && !name.is_empty())
}

/// What a write does to one field of a block: its value as stored, or
/// `None` to remove it.
type FieldWrite = (String, Option<Any>);

/// The write of the field `name` of a block (FR-COLLAB-038, DR-0067):
/// `null` removes it, and any other plain value is stored whatever its
/// kind, when it holds no integer a JavaScript number cannot and fits
/// [`MAX_FIELD_BYTES`]. A field has a name.
fn field_write(name: &str, value: &Value) -> Result<FieldWrite, CrdtError> {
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

/// The writes that remove the fields a block of `old_type` declares and
/// one of `new_type` does not: what a change of its type drops
/// (FR-COLLAB-042).
fn retyped_fields(old_type: &str, new_type: &str) -> Vec<FieldWrite> {
    block_fields(old_type)
        .iter()
        .filter(|(name, _)| field_kind(new_type, name).is_none())
        .map(|(name, _)| ((*name).to_owned(), None))
        .collect()
}

/// Whether the field `name` of a block holds rich text (HTML): an entry's
/// label, the only such field ([`block_fields`]). Automations read it as
/// plain text and write plain text to it (FR-AUTO-040, DR-0066).
fn is_rich_text_field(name: &str) -> bool {
    name == "label"
}

/// A block's field as an automation reads it (FR-AUTO-040, FR-AUTO-091,
/// FR-AUTO-224): for a checklist entry, a field holding another kind than its
/// type declares is not there (`None`) and its label is the plain text it
/// shows; for a table row (`block_type == Some("row")`) or any other block,
/// the field is read as stored without applying entry-field rules.
///
/// A label in the labels root is read as its plain text already
/// ([`label_plain_text`]) and does not come through here; this reads the
/// field a label is stored in until its first edit (DR-0068 (h)). Package
/// 5's step 5d reads that field as literal text (FR-CHECK-081), after which
/// the label read by the wasm `runAutomation`, `whole_block`'s, is plain
/// whichever source it came from.
fn automation_field_value(block_type: Option<&str>, name: &str, value: Value) -> Option<Value> {
    if block_type == Some("row") {
        return Some(value);
    }
    if block_type.is_none_or(|kind| kind == "entry") {
        if field_kind("entry", name).is_some_and(|kind| !kind.accepts(&value)) {
            return None;
        }
        if is_rich_text_field(name)
            && let Value::String(html) = value
        {
            return Some(Value::String(rich_text_to_plain(&html)));
        }
    }
    Some(value)
}

/// Drops from `previous` each entry's label a change left showing the same
/// text (its formatting alone changed): what a run reads of it did not
/// change (DR-0066). `stored` holds a label as read, from the labels root
/// when it has one there; a change of the field of a label read from the
/// root is no change of what a run reads and is left out before this
/// (`automation_inputs`). Row cells are never treated as entry labels.
fn keep_changed_labels(
    stored: &BTreeMap<planrs_automation::Location, Value>,
    previous: &mut BTreeMap<planrs_automation::Location, Option<Value>>,
    block_types: &std::collections::HashMap<String, String>,
) {
    previous.retain(|location, before| {
        let Some(block) = location.block.as_deref() else {
            return true;
        };
        block_types.get(block).map(String::as_str) == Some("row")
            || !is_rich_text_field(&location.property)
            || before.as_ref() != stored.get(location)
    });
}

/// The text rich text (HTML) shows: its tags and comments dropped and its
/// character references unescaped, so a mention or a reference reads as
/// its visible text; trimmed, as the editor's plain text is. A `<` that
/// opens no tag and an `&` that names no character are text.
fn rich_text_to_plain(html: &str) -> String {
    let mut text = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find(['<', '&']) {
        text.push_str(&rest[..start]);
        rest = &rest[start..];
        if let Some(comment) = rest.strip_prefix("<!--") {
            rest = comment.find("-->").map_or("", |end| &comment[end + 3..]);
        } else if rest.starts_with('<') {
            let opens_tag = rest[1..]
                .chars()
                .next()
                .is_some_and(|next| next.is_ascii_alphabetic() || matches!(next, '/' | '!' | '?'));
            if opens_tag {
                let end = tag_end(rest);
                // A line break, and the end of a block between content, is
                // a new line, so the words on either side stay apart.
                match line_break(end.map_or(rest, |end| &rest[..end])) {
                    Some(LineBreak::Always) => text.push('\n'),
                    Some(LineBreak::BetweenContent)
                        if !text.is_empty() && !text.ends_with('\n') =>
                    {
                        text.push('\n');
                    }
                    _ => {}
                }
                rest = end.map_or("", |end| &rest[end..]);
            } else {
                text.push('<');
                rest = &rest[1..];
            }
        } else if let Some((character, length)) = character_reference(rest) {
            text.push(character);
            rest = &rest[length..];
        } else {
            text.push('&');
            rest = &rest[1..];
        }
    }
    text.push_str(rest);
    text.trim().to_owned()
}

/// How a tag of rich text breaks the line it is in.
enum LineBreak {
    /// A `<br>`: a new line, wherever it is.
    Always,
    /// The end of a block (`</p>`, `</li>`, ...): a new line when content
    /// came before it.
    BetweenContent,
}

/// How the tag `tag` (from its `<` to its `>`) breaks the line, if it does.
fn line_break(tag: &str) -> Option<LineBreak> {
    let closing = tag[1..].starts_with('/');
    let name: String = tag[1..]
        .trim_start_matches('/')
        .chars()
        .take_while(char::is_ascii_alphanumeric)
        .map(|character| character.to_ascii_lowercase())
        .collect();
    match name.as_str() {
        "br" => Some(LineBreak::Always),
        "p" | "div" | "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "pre"
        | "tr" => closing.then_some(LineBreak::BetweenContent),
        _ => None,
    }
}

/// Where the tag `html` starts with ends: past its `>`, a `>` inside a
/// quoted attribute value not counting; `None` when it never ends.
fn tag_end(html: &str) -> Option<usize> {
    let mut quote: Option<char> = None;
    for (index, character) in html.char_indices() {
        match quote {
            Some(open) => {
                if character == open {
                    quote = None;
                }
            }
            None if matches!(character, '"' | '\'') => quote = Some(character),
            None if character == '>' => return Some(index + 1),
            None => {}
        }
    }
    None
}

/// The character the reference `html` starts with names (`&amp;`,
/// `&#38;`, `&#x26;`), and its length; `None` for one it does not know.
fn character_reference(html: &str) -> Option<(char, usize)> {
    let (end, _) = html
        .char_indices()
        .take(34)
        .find(|(_, character)| *character == ';')?;
    let name = &html[1..end];
    let character = if let Some(hex) = name.strip_prefix("#x").or_else(|| name.strip_prefix("#X")) {
        u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
    } else if let Some(decimal) = name.strip_prefix('#') {
        decimal.parse::<u32>().ok().and_then(char::from_u32)
    } else {
        match name {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some('\u{a0}'),
            _ => None,
        }
    }?;
    (character != '\0').then_some((character, end + 1))
}

/// Plain text as rich text that shows it (FR-AUTO-040): `&`, `<`, `>`, `"`,
/// and `'` escaped, so it is text wherever it is put.
fn plain_to_rich_text(text: &str) -> String {
    let mut html = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => html.push_str("&amp;"),
            '<' => html.push_str("&lt;"),
            '>' => html.push_str("&gt;"),
            '"' => html.push_str("&quot;"),
            '\'' => html.push_str("&#39;"),
            _ => html.push(character),
        }
    }
    html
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

/// The documents a document depends on (DR-0060): the target's id to how
/// much of it a reader needs. The key is the target's id, so two people
/// registering one target leave one entry. A subscription that follows the
/// document is given what this names.
pub const REFERENCES_ROOT: &str = "map:references";

/// The members a document tags (DR-0060): the member's id, as the register
/// of references holds a target's. Whoever writes a mention of a member
/// writes the member here too, so who is tagged is known without reading
/// the document's text.
pub const MENTIONS_ROOT: &str = "map:mentions";

/// A document's automations (DR-0062): an automation's id to its
/// definition, a plain value. Whoever may write the document may write
/// them; the device that changes a watched property runs the automations
/// that watch it, and the server runs scheduled ones.
pub const AUTOMATIONS_ROOT: &str = "map:automations";

/// How many automations a document holds: every change a device makes to a
/// watched property reads them all.
pub const MAX_AUTOMATIONS: usize = 64;

/// The rich-text element that mentions a member: the editor's mention node
/// as its binding stores it (FR-COLLAB-032), named as `MENTION_NODE` in
/// `web/src/lib/editor/storedNames.ts`. It still holds the name stored
/// today; DR-0068 package 5's rename (step 5d) makes it `mention`.
const MENTION_NODE: &str = "userMention";

/// The attribute of a mention naming the member by id, as
/// `MENTION_USER_ATTR` in `storedNames.ts`. Becomes `user` in step 5d.
const MENTION_USER_ATTR: &str = "userId";

/// The key of a plain value that names a member by id: a `user` property's
/// value is `{ "$user": "<id>" }` (FR-COLLAB-032).
const USER_VALUE_KEY: &str = "$user";

/// How much of a document it depends on a reader needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ReferenceNeed {
    /// Its properties.
    Properties,
    /// The whole document, and what that one depends on.
    All,
}

impl ReferenceNeed {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Properties => "properties",
            Self::All => "all",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "properties" => Some(Self::Properties),
            "all" => Some(Self::All),
            _ => None,
        }
    }
}

/// How many entries of a document's register are read: a document that
/// names more is followed for these, the smallest ids.
pub const MAX_REFERENCES: usize = 10_000;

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
    /// entry's label in [`LABELS_ROOT`] when the add shows the entry and
    /// [`LABELS_IN_ROOT`] holds, in place of the text its `label` names:
    /// how the undo of a removal puts a label back with its formatting
    /// (DR-0068 5d-1). Text that is no such document is plain text.
    #[serde(default)]
    pub label: Option<String>,
}

/// The root that holds a document's shape. The name of every root starts
/// with its kind (`map:`, `list:`, `text:`; DR-0058); these are the roots
/// the core reads, and the only ones it knows by name.
pub const SHAPE_ROOT: &str = "map:shape";

/// The root that holds a document's sections, by name.
pub const SECTIONS_ROOT: &str = "map:sections";

/// The root that holds a document's properties, by name; a page's user
/// properties by id from DR-0068 package 6a ([`property_ids`]).
pub const PROPERTIES_ROOT: &str = "map:properties";

/// The root that holds every entry's label (DR-0068 (h), FR-CHECK-079): a
/// rich-text root of `label` elements, each naming its entry by its `id`
/// attribute and holding the label's rich text in one `doc` element. Like
/// every `text:` root it is typing, not structure: the update skim takes
/// it by its kind, and a change inside it sets no structure flag.
pub const LABELS_ROOT: &str = "text:labels";

/// The bridge between Yrs and the rich-text format's tree (DR-0068 (b),
/// package 4a).
mod rich_text_bridge;

mod property_ids;
pub use property_ids::{
    PAGES_BY_ID, PROPERTY_ID_NAMESPACE, PROPERTY_NAMES_ROOT, PropertyById, SYSTEM_PROPERTY_KEYS,
    created_from_js_clock, derived_property_id, is_property_id, trim_property_name,
};

/// How many roots a document may have (NFR-RELIABILITY-029). Every root
/// stays in memory for as long as the document does, whatever became of
/// its content.
pub const MAX_ROOTS: usize = 65_536;

/// The v1 encoding of an update that adds and deletes nothing.
const EMPTY_UPDATE: [u8; 2] = [0, 0];

/// Locks a mutex whose data stays consistent even if a holder panicked: the
/// guarded collections are only ever appended to, truncated, or drained.
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Whether Yrs encodes the integer `value` as a lib0 big integer: it
/// mirrors `Any::encode`, which writes an integer outside 31 bits as a
/// 32-bit or a 64-bit float when one holds it exactly and as a big integer
/// otherwise. A Yjs peer reads a big integer as a JavaScript `bigint`,
/// which `JSON.stringify` refuses (NFR-RELIABILITY-020).
#[expect(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    reason = "the round trips are the encoder's own exactness tests"
)]
fn encodes_as_bigint(value: i64) -> bool {
    !(-0x7FFF_FFFF..=0x7FFF_FFFF).contains(&value)
        && (value as f32) as i64 != value
        && (value as f64) as i64 != value
}

/// Whether `value`, or a value nested in it, is an integer no JavaScript
/// number holds exactly (NFR-RELIABILITY-020).
///
/// `undefined`, NaN, the infinities and bytes are not refused: existing
/// clients may hold them, and they keep projecting to JSON `null` (bytes
/// to an array) as before.
fn holds_bigint(value: &Any) -> bool {
    match value {
        Any::Number(Number::Int(value)) => encodes_as_bigint(*value),
        Any::Array(values) => values.iter().any(holds_bigint),
        Any::Map(entries) => entries.values().any(holds_bigint),
        _ => false,
    }
}

/// Refuses `value` when it holds an integer no JavaScript number holds
/// exactly; `what` names it in the error (NFR-RELIABILITY-020).
fn check_js_integers(value: &Any, what: &str) -> Result<(), CrdtError> {
    if holds_bigint(value) {
        return Err(CrdtError::InvalidSnapshot(format!(
            "{what} holds an integer no JavaScript number holds exactly"
        )));
    }
    Ok(())
}

/// The Yrs value of a JSON value, read straight from it: an integer stays
/// an integer and a float a float.
fn json_to_any(value: &Value) -> Result<Any, CrdtError> {
    Any::deserialize(value).map_err(|error| CrdtError::Serialization(error.to_string()))
}

/// A page block's id, when it has one.
fn page_block_id(block: &Value) -> Option<&str> {
    block.get("id").and_then(Value::as_str)
}

fn validate_page_blocks(blocks: &[Value]) -> Result<(), CrdtError> {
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
struct BlockWrite {
    id: String,
    record: Any,
    block_type: String,
    fields: Vec<FieldWrite>,
    /// The label an added entry takes in place of its `label` field's
    /// text ([`NewBlock::label`]), read from its XML text form.
    label: Option<planrs_richtext::Parsed>,
}

impl BlockWrite {
    /// Whether writing it, when the document does not show it yet, makes
    /// its label (FR-CHECK-085): an entry, while [`LABELS_IN_ROOT`] holds.
    fn may_add_label(&self) -> bool {
        self.block_type == "entry" && labels_in_root()
    }
}

/// The blocks a document shows, as stored, in display order, each with
/// its first place in the order list, and the block each lies inside as
/// a reader takes it (FR-COLLAB-026).
struct ShownBlocks {
    blocks: Vec<(u32, Value)>,
    parents: BTreeMap<String, String>,
}

impl ShownBlocks {
    /// The shown blocks at the top, in display order: the page's blocks
    /// (FR-COLLAB-036).
    fn top(&self) -> impl Iterator<Item = &(u32, Value)> {
        self.blocks.iter().filter(|(_, block)| {
            page_block_id(block).is_none_or(|id| !self.parents.contains_key(id))
        })
    }
}

/// The field of an entry that holds its label, and the name a reader of the
/// entry reads it by, wherever it is stored.
const LABEL_FIELD: &str = "label";

/// A label in [`LABELS_ROOT`] (DR-0068 (h)).
const LABEL_ELEMENT: &str = "label";

/// The attribute of a label naming its entry by id.
const LABEL_ID_ATTR: &str = "id";

/// The element of a label that holds its rich text: the unit a label
/// editor binds and the bridge reads and writes.
const LABEL_DOC_ELEMENT: &str = "doc";

/// The labels [`LABELS_ROOT`] holds, in order, each with the id of its
/// entry: a `label` element whose `id` is a non-empty string. Nothing when
/// the document has no labels root.
fn label_elements<T: ReadTxn>(txn: &T) -> Vec<(String, yrs::XmlElementRef)> {
    let Some(root) = txn.get_xml_fragment(LABELS_ROOT) else {
        return Vec::new();
    };
    rich_text_bridge::children_of(&root, txn)
        .into_iter()
        .filter_map(|node| label_named(txn, node))
        .collect()
}

/// A child of the labels root as a label: the id of the entry it names
/// and the element, when it is a `label` whose `id` is a non-empty string.
/// Any other child, a foreign client's value or type among them, is none.
fn label_named<T: ReadTxn>(txn: &T, node: yrs::Out) -> Option<(String, yrs::XmlElementRef)> {
    use yrs::Xml as _;
    let yrs::Out::YXmlElement(label) = node else {
        return None;
    };
    if label.tag().as_ref() != LABEL_ELEMENT {
        return None;
    }
    match label.get_attribute(txn, LABEL_ID_ATTR) {
        Some(yrs::Out::Any(Any::String(id))) if !id.is_empty() => Some((id.to_string(), label)),
        _ => None,
    }
}

/// The label of the entry `id`: the first label in [`LABELS_ROOT`] that
/// names it (FR-CHECK-086).
fn label_element<T: ReadTxn>(txn: &T, id: &str) -> Option<yrs::XmlElementRef> {
    let root = txn.get_xml_fragment(LABELS_ROOT)?;
    rich_text_bridge::children_of(&root, txn)
        .into_iter()
        .find_map(|node| {
            label_named(txn, node)
                .filter(|(named, _)| named == id)
                .map(|(_, label)| label)
        })
}

/// The `doc` of a label: its first child of that name, whatever lies
/// before it.
fn label_doc<T: ReadTxn>(txn: &T, label: &yrs::XmlElementRef) -> Option<yrs::XmlElementRef> {
    rich_text_bridge::children_of(AsRef::<yrs::XmlFragmentRef>::as_ref(label), txn)
        .into_iter()
        .find_map(|node| match node {
            yrs::Out::YXmlElement(doc) if doc.tag().as_ref() == LABEL_DOC_ELEMENT => Some(doc),
            _ => None,
        })
}

/// The plain text a label shows (FR-AUTO-040, FR-COLLAB-045): its `doc`
/// read tolerantly by the bridge, what the format cannot hold left out. A
/// label with no `doc`, or one too deep to read, shows no text; reading
/// never fails (NFR-RELIABILITY-030).
fn label_plain_text<T: ReadTxn>(txn: &T, label: &yrs::XmlElementRef) -> String {
    label_doc(txn, label)
        .and_then(|doc| {
            rich_text_bridge::read(
                txn,
                &rich_text_bridge::Unit::element(&doc),
                planrs_richtext::Embeds::Skip,
            )
            .ok()
        })
        .map_or_else(String::new, |nodes| planrs_richtext::plain_text(&nodes))
}

/// Whether the core writes an entry's label into [`LABELS_ROOT`]: an
/// automation's plain text over the label, and the label an added entry
/// carries (DR-0068 (h), FR-CHECK-085). Off until package 5's step 5d
/// flips it with the label editor; until then nothing writes the root, and
/// its readers, which take a label from it whenever it has one, read as
/// before. Removing an entry removes its label whatever this says.
const LABELS_IN_ROOT: bool = false;

#[cfg(test)]
thread_local! {
    /// Turns [`LABELS_IN_ROOT`] on for the test running on this thread.
    static LABELS_IN_ROOT_FOR_TEST: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Turns [`LABELS_IN_ROOT`] on in the browser's core, for the web's tests
/// only (`setLabelsInRootForTests`, DR-0068 5d-1): the browser runs one
/// thread, and nothing but a test sets it.
#[cfg(target_arch = "wasm32")]
static LABELS_IN_ROOT_FOR_WEB_TESTS: AtomicBool = AtomicBool::new(false);

/// [`LABELS_IN_ROOT`], or a test's override of it.
fn labels_in_root() -> bool {
    #[cfg(test)]
    if LABELS_IN_ROOT_FOR_TEST.with(std::cell::Cell::get) {
        return true;
    }
    #[cfg(target_arch = "wasm32")]
    if LABELS_IN_ROOT_FOR_WEB_TESTS.load(Ordering::Relaxed) {
        return true;
    }
    LABELS_IN_ROOT
}

/// The `doc` of the entry `id`'s label, made when there is none: a label
/// naming the entry with an empty `doc`, appended to [`LABELS_ROOT`] (the
/// shape of the `labels-label` fixture), or a `doc` appended to a label
/// that has none.
fn ensure_label_doc(txn: &mut yrs::TransactionMut<'_>, id: &str) -> yrs::XmlElementRef {
    use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
    if let Some(label) = label_element(&*txn, id) {
        if let Some(doc) = label_doc(&*txn, &label) {
            return doc;
        }
        let at = label.len(&*txn);
        return label.insert(txn, at, XmlElementPrelim::empty(LABEL_DOC_ELEMENT));
    }
    let root = txn.get_or_insert_xml_fragment(LABELS_ROOT);
    let at = root.len(&*txn);
    let label = root.insert(txn, at, XmlElementPrelim::empty(LABEL_ELEMENT));
    label.insert_attribute(txn, LABEL_ID_ATTR, id);
    label.insert(txn, 0, XmlElementPrelim::empty(LABEL_DOC_ELEMENT))
}

/// Writes `text` as plain text over the label of the entry `id` (made
/// when it has none) in the caller's transaction, through the bridge's
/// `write_plain`: only the changed range is touched, and what lies
/// outside it keeps its marks and elements (FR-AUTO-040).
///
/// On an error or a panic the transaction may be part written: the caller
/// runs it guarded ([`CrdtDocument::transact_guarded`]), which leaves the
/// transaction behind and rebuilds the document, as `apply_update` does
/// (DR-0068, settled with package 4a).
fn write_label_plain(
    txn: &mut yrs::TransactionMut<'_>,
    id: &str,
    text: &str,
) -> Result<(), rich_text_bridge::WriteError> {
    let doc = ensure_label_doc(txn, id);
    let written = rich_text_bridge::write_plain(txn, &rich_text_bridge::Unit::element(&doc), text);
    #[cfg(test)]
    assert!(
        !tests::PANIC_WHILE_WRITING_LABEL.with(std::cell::Cell::get),
        "a panic inside Yrs, for the test"
    );
    written
}

/// Reads an entry's label handed as its XML text form ([`NewBlock::label`],
/// [`CrdtDocument::write_entry_label`]): a `<rich-text v="1">` document as
/// its tree, made what the format reads it as (`conform`), and anything
/// else as plain text. One past a label's size refuses the write before
/// anything is written.
fn parsed_label(text: &str) -> Result<planrs_richtext::Parsed, CrdtError> {
    match planrs_richtext::parse(text, planrs_richtext::Limits::LABEL) {
        Ok(planrs_richtext::Parsed::RichText(tree)) => Ok(planrs_richtext::Parsed::RichText(
            planrs_richtext::conform(&tree),
        )),
        Ok(literal) => Ok(literal),
        Err(planrs_richtext::TooLarge) => Err(CrdtError::InvalidSnapshot(
            "an entry's label is larger than a label may be".into(),
        )),
    }
}

/// Writes `label` over the label of the entry `id` (made when it has none)
/// in the caller's transaction: a tree through the bridge's `write_tree`,
/// which writes only what differs from the label as stored, and plain text
/// as [`write_label_plain`] writes it. An error leaves the transaction part
/// written, as [`write_label_plain`]'s does.
fn write_label(
    txn: &mut yrs::TransactionMut<'_>,
    id: &str,
    label: &planrs_richtext::Parsed,
) -> Result<(), rich_text_bridge::WriteError> {
    match label {
        planrs_richtext::Parsed::Literal(text) => write_label_plain(txn, id, text),
        planrs_richtext::Parsed::RichText(tree) => {
            let doc = ensure_label_doc(txn, id);
            rich_text_bridge::write_tree(txn, &rich_text_bridge::Unit::element(&doc), tree)
        }
    }
}

/// The XML text form of the entry `id`'s label (`<rich-text v="1">…`):
/// its `doc` read tolerantly, what the format cannot hold left out, as a
/// reader shows it. `None` when [`LABELS_ROOT`] holds no label naming it.
fn label_xml<T: ReadTxn>(txn: &T, id: &str) -> Option<String> {
    let label = label_element(txn, id)?;
    let tree = label_doc(txn, &label)
        .and_then(|doc| {
            rich_text_bridge::read(
                txn,
                &rich_text_bridge::Unit::element(&doc),
                planrs_richtext::Embeds::Skip,
            )
            .ok()
        })
        .unwrap_or_default();
    Some(planrs_richtext::serialize(&tree))
}

/// Removes from [`LABELS_ROOT`] every label naming one of `ids`, in the
/// caller's transaction (FR-CHECK-080). Nothing when the document has no
/// labels root.
fn remove_labels(txn: &mut yrs::TransactionMut<'_>, ids: &std::collections::HashSet<&str>) {
    use yrs::XmlFragment as _;
    let Some(root) = txn.get_xml_fragment(LABELS_ROOT) else {
        return;
    };
    // Every child is counted, an element or not, as the root's places are.
    let places: Vec<u32> = (0u32..)
        .zip(rich_text_bridge::children_of(&root, &*txn))
        .filter_map(|(place, node)| {
            let (id, _) = label_named(&*txn, node)?;
            ids.contains(id.as_str()).then_some(place)
        })
        .collect();
    // Each run of adjacent places at once, from the end, so earlier places
    // stay what they were.
    let mut end = places.len();
    while end > 0 {
        let mut start = end - 1;
        while start > 0 && places[start - 1] + 1 == places[start] {
            start -= 1;
        }
        root.remove_range(txn, places[start], places[end - 1] - places[start] + 1);
        end = start;
    }
}

/// The plain text of every entry's label in [`LABELS_ROOT`], by the
/// entry's id: the first label naming an entry is its label
/// (FR-CHECK-086). Empty when the document has no labels root.
fn root_labels<T: ReadTxn>(txn: &T) -> std::collections::HashMap<String, String> {
    let mut labels = std::collections::HashMap::new();
    for (id, label) in label_elements(txn) {
        if let std::collections::hash_map::Entry::Vacant(vacant) = labels.entry(id) {
            vacant.insert(label_plain_text(txn, &label));
        }
    }
    labels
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
/// [`LABELS_ROOT`], when it has one (FR-CHECK-079), and its field
/// otherwise (DR-0068 (h)).
/// Reading never fails for a value (NFR-RELIABILITY-030).
fn whole_block(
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
    if block_type == "row" {
        // FR-COLLAB-081: `map:fields` is the single source of truth for a
        // table row's cells; extra keys in the block record are ignored.
        object.retain(|name, _| matches!(name.as_str(), "id" | "type"));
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
    if block_type == "entry"
        && let Some(label) = label
    {
        object.insert(LABEL_FIELD.to_owned(), Value::String(label.clone()));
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

pub fn crdt_properties(value: &Value) -> Option<serde_json::Map<String, Value>> {
    let object = value.as_object()?;
    let mut properties = serde_json::Map::new();
    for (key, value) in object {
        if STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str()) {
            continue;
        }
        properties.insert(key.clone(), value.clone());
    }
    Some(properties)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewSection {
    pub name: String,
    #[serde(rename = "type")]
    pub section_type: SectionType,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SectionType {
    String,
    Number,
    Boolean,
    Array,
    Reference,
    Date,
    DateTimeTz,
    View {
        content_type: String,
        sections: BTreeMap<String, ViewSection>,
    },
}

impl SectionType {
    fn accepts(&self, value: &Value) -> bool {
        match (self, value) {
            (Self::String, Value::String(_))
            | (Self::Number, Value::Number(_))
            | (Self::Boolean, Value::Bool(_)) => true,
            (Self::Array, Value::Array(values)) => values.iter().all(|value| {
                matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_))
                    || is_reference_annotation(value)
            }),
            (Self::Reference, value) => is_reference_annotation(value),
            (Self::View { .. }, Value::Array(values)) => {
                values.iter().all(is_view_reference_annotation)
            }
            (Self::View { .. }, value) => {
                is_reference_annotation(value) && value.get("section").is_some()
            }
            (Self::Date, Value::String(value)) => NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .is_ok_and(|date| date.format("%Y-%m-%d").to_string() == *value),
            (Self::DateTimeTz, Value::String(value)) => DateTime::parse_from_rfc3339(value).is_ok(),
            _ => false,
        }
    }
}

impl Serialize for SectionType {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;

        match self {
            Self::String => serializer.serialize_str("string"),
            Self::Number => serializer.serialize_str("number"),
            Self::Boolean => serializer.serialize_str("boolean"),
            Self::Array => serializer.serialize_str("array"),
            Self::Reference => serializer.serialize_str("reference"),
            Self::Date => serializer.serialize_str("date"),
            Self::DateTimeTz => serializer.serialize_str("datetime_tz"),
            Self::View {
                content_type,
                sections,
            } => {
                let mut state = serializer.serialize_struct("ViewSectionType", 3)?;
                state.serialize_field("type", "view")?;
                state.serialize_field("content_type", content_type)?;
                state.serialize_field("sections", sections)?;
                state.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for SectionType {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Repr {
            Name(String),
            View(ViewRepr),
        }

        #[derive(Deserialize)]
        struct ViewRepr {
            #[serde(rename = "type")]
            kind: String,
            content_type: String,
            sections: BTreeMap<String, ViewSection>,
        }

        match Repr::deserialize(deserializer)? {
            Repr::Name(name) => match name.as_str() {
                "string" => Ok(Self::String),
                "number" => Ok(Self::Number),
                "boolean" => Ok(Self::Boolean),
                "array" => Ok(Self::Array),
                "reference" => Ok(Self::Reference),
                "date" => Ok(Self::Date),
                "datetime_tz" => Ok(Self::DateTimeTz),
                other => Err(serde::de::Error::custom(format!(
                    "unknown section type '{other}'"
                ))),
            },
            Repr::View(repr) => {
                if repr.kind != "view" {
                    return Err(serde::de::Error::custom(format!(
                        "unknown section type '{}'",
                        repr.kind
                    )));
                }
                if repr.content_type.trim().is_empty() {
                    return Err(serde::de::Error::custom(
                        "view content type must not be empty",
                    ));
                }
                if repr.sections.is_empty() {
                    return Err(serde::de::Error::custom(
                        "view must select at least one section",
                    ));
                }
                for (role, section) in &repr.sections {
                    if role.trim().is_empty() {
                        return Err(serde::de::Error::custom(
                            "view section roles must not be empty",
                        ));
                    }
                    if section.name.trim().is_empty() {
                        return Err(serde::de::Error::custom(
                            "view section names must not be empty",
                        ));
                    }
                    if section.target.trim().is_empty() {
                        return Err(serde::de::Error::custom(
                            "view section targets must not be empty",
                        ));
                    }
                    if matches!(section.section_type, Self::View { .. }) {
                        return Err(serde::de::Error::custom(
                            "view sections cannot reference another view",
                        ));
                    }
                }
                Ok(Self::View {
                    content_type: repr.content_type,
                    sections: repr.sections,
                })
            }
        }
    }
}

fn is_reference_annotation(value: &Value) -> bool {
    const MAX_INDENT: u64 = 3;
    let Some(annotation) = value.as_object() else {
        return false;
    };
    let Some(reference) = annotation.get("$ref").and_then(Value::as_str) else {
        return false;
    };
    if reference.trim().is_empty() {
        return false;
    }
    let allowed = [
        "$ref",
        "section",
        "sections",
        "property",
        "properties",
        "indent",
    ];
    if annotation
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
    {
        return false;
    }
    if let Some(indent) = annotation.get("indent") {
        let Some(indent) = indent.as_u64() else {
            return false;
        };
        if indent > MAX_INDENT {
            return false;
        }
        if annotation.contains_key("section")
            || annotation.contains_key("sections")
            || annotation.contains_key("property")
        {
            return false;
        }
    }
    let mapping: Vec<&String> = annotation
        .keys()
        .filter(|key| key.as_str() != "$ref" && key.as_str() != "indent")
        .collect();
    if mapping.is_empty() {
        return true;
    }
    if mapping.len() != 1 {
        return false;
    }
    if let Some(Value::String(section)) = annotation.get("section") {
        return !section.trim().is_empty();
    }
    if let Some(Value::String(property)) = annotation.get("property") {
        return !property.trim().is_empty();
    }
    if let Some(Value::Array(sections)) = annotation.get("sections") {
        return !sections.is_empty()
            && sections.iter().all(|section| {
                section
                    .as_str()
                    .is_some_and(|section| !section.trim().is_empty())
            });
    }
    if let Some(Value::Object(properties)) = annotation.get("properties") {
        return !properties.is_empty()
            && properties.values().all(|property| {
                property
                    .as_str()
                    .is_some_and(|property| !property.trim().is_empty())
            });
    }
    if let Some(Value::Array(properties)) = annotation.get("properties") {
        return !properties.is_empty()
            && properties.iter().all(|property| {
                property
                    .as_str()
                    .is_some_and(|property| !property.trim().is_empty())
            });
    }
    false
}

fn is_view_reference_annotation(value: &Value) -> bool {
    is_reference_annotation(value)
        && value.get("section").is_none()
        && value.get("property").is_none()
        && value.get("indent").is_none()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectShape {
    pub name: String,
    pub sections: BTreeMap<String, SectionType>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrdtSnapshot {
    pub shape: Option<ObjectShape>,
    pub sections: BTreeMap<String, Value>,
    /// The properties by name: on a page read by id, the projection
    /// (DR-0068 (l)); otherwise as stored.
    #[serde(default)]
    pub properties: serde_json::Map<String, Value>,
    /// On a page read by id, its properties by id, oldest first (DR-0068
    /// (l)); empty otherwise.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub properties_by_id: Vec<PropertyById>,
    /// The page's blocks: the shown blocks at the top, in display order,
    /// each read whole (FR-COLLAB-034, FR-COLLAB-036).
    #[serde(default)]
    pub blocks: Vec<Value>,
    /// The parent of each shown block that lies inside another (DR-0060).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub parents: BTreeMap<String, String>,
    /// The shown blocks that lie inside another, by the block they lie
    /// inside, each in display order and read whole (FR-COLLAB-035).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inside: BTreeMap<String, Vec<Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSection {
    pub section: String,
    pub value: Value,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CrdtError {
    #[error("{0} must not be empty")]
    EmptyName(&'static str),
    #[error("shape '{0}' is already defined differently")]
    ShapeConflict(String),
    #[error("shape '{0}' is not defined")]
    UnknownShape(String),
    #[error("section '{section}' is not defined on shape '{shape}'")]
    UnknownSection { shape: String, section: String },
    #[error("property '{0}' is structural and managed by the document API")]
    StructuralProperty(String),
    #[error("value for section '{section}' must be {expected:?}")]
    InvalidValue {
        section: String,
        expected: SectionType,
    },
    #[error("invalid CRDT update: {0}")]
    InvalidUpdate(String),
    /// The update builds on changes the document does not have: it skips
    /// clocks of a client, deletes items the document never received, or
    /// its items refer to such items (FR-COLLAB-021).
    #[error("update depends on changes the document does not have")]
    MissingPredecessors,
    #[error("invalid CRDT snapshot: {0}")]
    InvalidSnapshot(String),
    #[error("failed to serialize CRDT data: {0}")]
    Serialization(String),
    /// An automation that cannot run, or none by that id (FR-AUTO-007).
    #[error("invalid automation: {0}")]
    InvalidAutomation(String),
    /// A name no property may be given: a system key's (FR-PROP-100).
    #[error("property name '{0}' is reserved")]
    ReservedPropertyName(String),
    /// A name a property of the page already shows (FR-PROP-100).
    #[error("a property named '{0}' already exists")]
    PropertyNameTaken(String),
    /// No property is read under this id (DR-0068 (l)).
    #[error("no property has the id '{0}'")]
    UnknownProperty(String),
    /// A user property of a page read by id, written by its name: only the
    /// system keys a writer sets are written by name there (DR-0068 (l)).
    #[error("the page's property '{0}' is written by its id, not its name")]
    PropertyById(String),
    /// A page id that is no UUID, which no property id is derived from.
    #[error("'{0}' is no page id")]
    InvalidPageId(String),
    /// No random id could be drawn for a create: the source of randomness
    /// failed, or every id drawn was taken.
    #[error("no free property id could be drawn")]
    NoPropertyId,
}

/// One run of an automation, as the core reports it (FR-AUTO-015).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutomationRun {
    /// The automation's id.
    pub automation: String,
    /// Its name when it ran.
    pub name: String,
    /// What it came to.
    #[serde(flatten)]
    pub result: AutomationResult,
}

/// What a run of an automation came to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum AutomationResult {
    /// Every condition held; it wrote these properties (none when each
    /// already held what it writes). `made`: the plugin commands made for
    /// it (FR-AUTO-138).
    Ran {
        changed: Vec<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    /// The condition at this index did not hold; nothing was written.
    /// `made`: the plugin commands made for it in an earlier round, before
    /// the condition stopped holding (FR-AUTO-138).
    Skipped {
        condition: usize,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    /// An automation stored with rules ran (DR-0071 decision 5,
    /// `FR-AUTO-202`): each matching rule's outcome, and the properties
    /// all of them wrote (none when each already held what it writes).
    Rules {
        rules: Vec<planrs_automation::RuleRun>,
        changed: Vec<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    /// It could not run; nothing was written.
    Failed { message: String },
    /// A scheduled run reached `call`, in `part`, with no answer for it,
    /// and wrote nothing: the server makes the call without holding the
    /// document and runs it again with every answer so far (DR-0073,
    /// FR-AUTO-135). Never the result of a run on a device.
    NeedsCall {
        call: planrs_automation::plugins::PluginCall,
        #[serde(flatten)]
        part: planrs_automation::Part,
    },
}

/// A block inside another, as a list of the page reads it (DR-0066): its
/// id and its type. A block that is no entry is no member of its list
/// (FR-AUTO-091); an entry's `page` is not read (FR-CHECK-092).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EntryBlock {
    pub id: String,
    #[serde(rename = "type")]
    pub block_type: String,
}

/// The entry blocks inside each shown block that holds any, in display
/// order (DR-0066).
type EntriesView = BTreeMap<String, Vec<EntryBlock>>;

/// What a device's own writes changed (DR-0066, FR-AUTO-087): each property
/// and each field of a block with its value before the first change (`None`:
/// there was none), and, for each block whose entries changed (an entry
/// added, removed, moved in or out, or reordered), the entries it held
/// before. What an update from elsewhere changed, and what
/// an automation wrote, is never here.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct LocalChanges {
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub properties: BTreeMap<String, Option<Value>>,
    /// By block, then field.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, BTreeMap<String, Option<Value>>>,
    /// Each entry whose label in [`LABELS_ROOT`] changed, by the entry's
    /// id, with the plain text it showed before (`None`: it had no label
    /// there, and showed its field's). A change of an entry's `label` as a
    /// field's change is, told apart because it is plain text already
    /// (DR-0068 (h)).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, Option<String>>,
    /// By the block the entries lie inside.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub inside: BTreeMap<String, Vec<EntryBlock>>,
    /// The automations of the document these changes may fire that the core
    /// left to the device: they use another document (FR-AUTO-044).
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub automations: BTreeSet<String>,
}

impl LocalChanges {
    /// Whether no value and no block's entries changed.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.properties.is_empty()
            && self.fields.is_empty()
            && self.labels.is_empty()
            && self.inside.is_empty()
    }

    /// Adds `later`, keeping for each value, and each block's entries, what
    /// it was before the first change.
    pub fn merge(&mut self, later: Self) {
        for (name, before) in later.properties {
            self.properties.entry(name).or_insert(before);
        }
        for (block, fields) in later.fields {
            let held = self.fields.entry(block).or_default();
            for (field, before) in fields {
                held.entry(field).or_insert(before);
            }
        }
        for (entry, before) in later.labels {
            self.labels.entry(entry).or_insert(before);
        }
        for (block, before) in later.inside {
            self.inside.entry(block).or_insert(before);
        }
        self.automations.extend(later.automations);
    }

    /// Whether these changes reach the value `slot` names: a property of
    /// the document or a field of one of its blocks.
    fn touch(&self, slot: &planrs_automation::Slot) -> bool {
        let location = slot.location();
        match (&location.document, &location.block) {
            (None, None) => self.properties.contains_key(&location.property),
            (None, Some(block)) => {
                self.fields
                    .get(block)
                    .is_some_and(|fields| fields.contains_key(&location.property))
                    || (location.property == LABEL_FIELD && self.labels.contains_key(block))
            }
            (Some(_), _) => false,
        }
    }
}

/// What the transactions since it was last read changed (DR-0066), as the
/// document's observers saw each: a property's and a block's field's first
/// value before, and whether a block was added, removed, changed, or moved.
#[derive(Debug, Default)]
struct Tracked {
    /// By stored key: a name, or on a declared page an id, which only says
    /// the properties were touched (DR-0068 (l)).
    properties: BTreeMap<String, Option<Value>>,
    fields: BTreeMap<String, BTreeMap<String, Option<Value>>>,
    moved: bool,
    /// Whether the names root changed: a rename, a create, or a removal
    /// (DR-0068 (l)).
    renamed: bool,
    /// Whether anything in [`LABELS_ROOT`] changed: what changed is read
    /// from its projection, the labels' plain text (DR-0068 (h)).
    labels: bool,
}

impl Tracked {
    /// Whether a property's value or name may have changed.
    fn touched_properties(&self) -> bool {
        self.renamed || !self.properties.is_empty()
    }
}

/// Each name whose value differs between two views of the properties by
/// name, with its value in `before` (`None`: it had none): a rename, a
/// removal, and a name moving to another property among them (DR-0068 (l)).
fn changed_names(
    before: &serde_json::Map<String, Value>,
    after: &serde_json::Map<String, Value>,
) -> BTreeMap<String, Option<Value>> {
    before
        .keys()
        .chain(after.keys())
        .filter(|name| before.get(*name) != after.get(*name))
        .map(|name| (name.clone(), before.get(name).cloned()))
        .collect()
}

/// The value a map entry held before a change, as JSON; `None` when it
/// was added.
fn value_before(change: &EntryChange) -> Option<Value> {
    match change {
        EntryChange::Inserted(_) => None,
        EntryChange::Updated(old, _) | EntryChange::Removed(old) => match old {
            yrs::Out::Any(value) => any_to_json(value.clone()).ok(),
            _ => None,
        },
    }
}

/// Where the field a list names is in `entry` (DR-0066): a field of the
/// entry's block. An entry stored pointing at a page is the page's own
/// too (FR-CHECK-092).
fn entry_slot(slot: &planrs_automation::Slot, entry: &EntryBlock) -> planrs_automation::Slot {
    planrs_automation::Slot {
        name: slot.name.trim().to_owned(),
        document: None,
        block: Some(entry.id.clone()),
        path: Vec::new(),
        ..slot.clone()
    }
}

/// The members of `automation`'s lists of the page (DR-0066, `FR-AUTO-223`):
/// now, the entries (`"entry"` inside `"checklist"`) or rows (`"row"` inside
/// `"table"`, ignoring `"column"` blocks) `view` holds inside each list's
/// block (a view, or a block of another type, holds none: FR-AUTO-090), and
/// before the change, those `inside` says the block held, or those it holds
/// now.
fn page_list_members(
    automation: &planrs_automation::Automation,
    view: &EntriesView,
    inside: &BTreeMap<String, Vec<EntryBlock>>,
    block_types: &std::collections::HashMap<String, String>,
) -> (planrs_automation::Members, planrs_automation::Members) {
    let mut now = planrs_automation::Members::new();
    let mut before = planrs_automation::Members::new();
    for (name, handle) in &automation.context {
        let planrs_automation::Handle::List {
            block,
            in_page: true,
            fields,
            ..
        } = handle
        else {
            continue;
        };
        let block = block.trim();
        let (expected_parent, expected_member) = if handle.source_kind() == Some("table") {
            ("table", "row")
        } else {
            ("checklist", "entry")
        };
        let held = view
            .get(block)
            .filter(|_| block_types.get(block).map(String::as_str) == Some(expected_parent))
            .map_or(&[][..], Vec::as_slice);
        let was = inside.get(block).map_or(held, Vec::as_slice);
        // Only entries (for checklists) or rows (for tables) are members,
        // never columns or other children (FR-AUTO-091, FR-AUTO-054, FR-AUTO-223).
        let members = |entries: &[EntryBlock]| {
            entries
                .iter()
                .filter(|entry| entry.block_type == expected_member)
                .map(|entry| {
                    fields
                        .iter()
                        .map(|(field, slot)| (field.clone(), entry_slot(slot, entry)))
                        .collect()
                })
                .collect()
        };
        now.insert(name.clone(), members(held));
        before.insert(name.clone(), members(was));
    }
    (now, before)
}

/// Whether `changes` reach a value a trigger of `automation` watches,
/// `members` and `before` holding its lists of the page now and before:
/// for an automation the core leaves to the device (FR-AUTO-044).
fn touched_by(
    automation: &planrs_automation::Automation,
    changes: &LocalChanges,
    members: &planrs_automation::Members,
    before: &planrs_automation::Members,
) -> bool {
    use planrs_automation::{Handle, Trigger};
    automation.when.iter().any(|trigger| {
        let (Trigger::Changed { handle } | Trigger::Added { handle } | Trigger::Removed { handle }) =
            trigger
        else {
            return false;
        };
        let (name, field) = planrs_automation::split_path(handle);
        match automation.context.get(name) {
            Some(Handle::List { in_page: true, .. }) => {
                members.get(name) != before.get(name)
                    || [members, before]
                        .iter()
                        .filter_map(|lists| lists.get(name))
                        .flatten()
                        .flat_map(|member| {
                            member
                                .iter()
                                .filter(|(key, _)| field.is_none_or(|field| field == *key))
                        })
                        .any(|(_, slot)| changes.touch(slot))
            }
            Some(Handle::List { .. }) | None => false,
            Some(_) => automation
                .slots_at(handle)
                .is_some_and(|slots| slots.iter().any(|slot| changes.touch(slot))),
        }
    })
}

/// How a run's write is told (FR-AUTO-015, FR-AUTO-054, FR-AUTO-225): a
/// property by its name; a field of a block by the variable that names it,
/// or the list, the entry's or row's place, and the field, never by what it
/// holds.
fn written_label(
    automation: &planrs_automation::Automation,
    members: &planrs_automation::Members,
    write: &planrs_automation::Write,
) -> String {
    use planrs_automation::Handle;
    let Some(block) = write.block.as_deref() else {
        return write.property.clone();
    };
    if write.append_entry || write.replace_checklist {
        for (name, handle) in &automation.context {
            if handle.checklist_block() == Some(block) {
                return handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name)
                    .to_owned();
            }
        }
        return "Checklist".to_owned();
    }
    let source = |handle: &Handle| {
        let (Handle::Property { source, .. }
        | Handle::Object { source, .. }
        | Handle::List { source, .. }) = handle;
        source.clone()
    };
    let field_label = |handle: &Handle, field: &str| {
        source(handle)
            .and_then(|source| {
                source
                    .get("fields")?
                    .get(field)?
                    .as_str()
                    .filter(|label| !label.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| {
                if field.starts_with("v_col_")
                    || matches!(handle.source_kind(), Some("table" | "row"))
                {
                    "Column".to_owned()
                } else {
                    field.to_owned()
                }
            })
    };
    let names = |slot: &planrs_automation::Slot| {
        slot.location().block.as_deref() == Some(block) && slot.name.trim() == write.property
    };
    for (name, list) in members {
        let Some(handle) = automation.context.get(name) else {
            continue;
        };
        for (index, member) in list.iter().enumerate() {
            if let Some((field, _)) = member.iter().find(|(_, slot)| names(slot)) {
                // A value derived from a rule's nodes has no label, and
                // its generated name is no name (DR-0074 decision 9).
                let label = handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name);
                let item_word = if handle.source_kind() == Some("table") {
                    "Row"
                } else {
                    "Entry"
                };
                return format!(
                    "{label} › {item_word} {} › {}",
                    index + 1,
                    field_label(handle, field)
                );
            }
        }
    }
    for (name, handle) in &automation.context {
        for (field, slot) in handle.slots() {
            if names(&slot) {
                let label = handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or_else(|| {
                        if handle.source_kind() == Some("cell") {
                            "Column"
                        } else {
                            name
                        }
                    });
                return field.map_or_else(
                    || label.to_owned(),
                    |field| format!("{label} › {}", field_label(handle, field)),
                );
            }
        }
    }
    write.property.clone()
}

/// What a run reads and the members of its lists, as they are and as they
/// were before the change that fired it.
struct RunInputs {
    stored: BTreeMap<planrs_automation::Location, Value>,
    previous: BTreeMap<planrs_automation::Location, Option<Value>>,
    members: planrs_automation::Members,
    before: planrs_automation::Members,
}

pub struct CrdtDocument {
    doc: Doc,
    shape: MapRef,
    sections: MapRef,
    properties: MapRef,
    /// The names of a page's properties, by id (DR-0068 (l)).
    property_names: MapRef,
    page_blocks: MapRef,
    page_block_order: ArrayRef,
    block_parents: MapRef,
    fields: MapRef,
    references: MapRef,
    /// Set whenever the register of what the document depends on changes.
    #[cfg(not(target_arch = "wasm32"))]
    references_changed: Arc<AtomicBool>,
    mentions: MapRef,
    /// Set whenever the register of the members the document tags changes.
    #[cfg(not(target_arch = "wasm32"))]
    mentions_changed: Arc<AtomicBool>,
    automations: MapRef,
    /// Set whenever the document's automations change: the server projects
    /// the scheduled ones (DR-0062).
    #[cfg(not(target_arch = "wasm32"))]
    automations_changed: Arc<AtomicBool>,
    /// What the transactions since it was last read changed, as the
    /// observers of the properties, the blocks' fields, and the blocks saw
    /// it (DR-0066). A local write leaves it there to be taken in as this
    /// copy's own ([`Self::absorb_local_changes`]); an update merged from
    /// elsewhere, and what an automation writes, is forgotten
    /// ([`Self::forget_tracked`]).
    tracked: Arc<Mutex<Tracked>>,
    /// What this copy's own writes changed since it was last taken
    /// (FR-AUTO-010, FR-AUTO-087): the device that made a change runs what
    /// it fires; an update merged from elsewhere runs nothing here.
    local_changes: LocalChanges,
    /// The id of the page this document is, which its automations stored
    /// with rules name their own values by (DR-0074 package E4a): set by
    /// whoever loads it ([`Self::set_page_id`]); none, and such an
    /// automation's values of the page are missing.
    automation_page: Option<String>,
    /// The names the app knows its values by, each generated name to its
    /// current name (DR-0074 decision 9, decision 7 of its delivery
    /// plan), which runs' messages give ([`Self::set_automation_labels`]);
    /// what the core knows of them where the app gave none.
    automation_labels: BTreeMap<String, String>,
    /// The entries inside each block when the local changes were last
    /// taken in, which a local write's are compared to (DR-0066); `None`
    /// on a copy that does not record its own edits (the server's).
    entries_view: Option<EntriesView>,
    /// Set whenever a structural root (shape, sections, properties, page
    /// layout, blocks' fields) changes. Rich-text fragments are separate roots, so ordinary
    /// typing does not set it. Used to skip full snapshot validation on the
    /// collaborative hot path.
    structure_changed: Arc<AtomicBool>,
    /// The decoded shape, read from Yrs again only once the `shape` root
    /// changed: every update reads it to refuse a shape change, typing
    /// included.
    shape_cache: Mutex<Option<ObjectShape>>,
    /// Set by the `shape` root's deep observer: the cached shape must be
    /// read again. Starts set, so a new document reads it once.
    shape_stale: Arc<AtomicBool>,
    /// Set whenever anything below the `properties` root changes, a value
    /// nested in a property included: the listing projection is rebuilt
    /// only then, on the server and in the browser's workspace core.
    properties_changed: Arc<AtomicBool>,
    #[cfg(not(target_arch = "wasm32"))]
    section_changes: Arc<Mutex<BTreeSet<String>>>,
    /// Records local edits as the updates their transactions made. Off
    /// unless [`CrdtDocument::enable_update_recording`] turns it on, so the
    /// server never pays for it.
    update_recorder: Option<UpdateRecorder>,
    /// The page this document is, lower-cased, once
    /// [`CrdtDocument::declare_page`] said so (DR-0068 (l)): its properties
    /// are read by id while it holds no `source`
    /// ([`CrdtDocument::reads_properties_by_id`]). `None`: a document read by
    /// name.
    page: Option<String>,
    /// The properties by name as [`CrdtDocument::get_properties`] read them
    /// when the local changes were last taken in, which a local write's are
    /// compared to (DR-0066, DR-0068 (l)); kept on a declared page that
    /// records its own edits only (a device's, as `entries_view`), whose
    /// stored keys are ids, not the names automations watch.
    property_view: Option<serde_json::Map<String, Value>>,
    /// The plain text of each entry's label in [`LABELS_ROOT`] when the
    /// local changes were last taken in, which a local write's are
    /// compared to (DR-0068 (h)); kept on a copy that records its own
    /// edits, as `entries_view`.
    label_view: Option<std::collections::HashMap<String, String>>,
}

/// Records the update each committed transaction on a document makes: the
/// items it added and only the deletions it made (NFR-RELIABILITY-015).
/// Encoding the state since a state vector instead would carry every
/// deletion the document holds, since a delete set has no clock.
#[derive(Clone, Default)]
struct UpdateRecorder {
    updates: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl UpdateRecorder {
    const KEY: &'static str = "update_recorder";
    /// The key of the recorder that lives for one server edit; it may run
    /// next to the long-lived one.
    #[cfg(not(target_arch = "wasm32"))]
    const EDIT_KEY: &'static str = "edit_recorder";

    /// Records every transaction committed on `doc` from now on.
    fn subscribe(&self, doc: &Doc) {
        self.subscribe_as(doc, Self::KEY);
    }

    fn subscribe_as(&self, doc: &Doc, key: &'static str) {
        let updates = self.updates.clone();
        // A transaction that changes nothing raises no update, so opening
        // one only to subscribe records nothing.
        doc.transact_mut()
            .observe_update_v1(key, move |_txn, event| {
                lock(&updates).push(event.update.clone());
            });
    }

    /// Stops the recording `subscribe_as` started under `key`.
    #[cfg(not(target_arch = "wasm32"))]
    fn unsubscribe(doc: &Doc, key: &'static str) {
        // No transaction is open here (exclusive access is the contract),
        // so the document's observers can always be reached.
        let _ = doc.unobserve_update_v1(key);
    }

    fn len(&self) -> usize {
        lock(&self.updates).len()
    }

    fn truncate(&self, len: usize) {
        lock(&self.updates).truncate(len);
    }

    fn clear(&self) {
        lock(&self.updates).clear();
    }

    /// The recorded updates merged into one, or the empty update when
    /// nothing was recorded. Recording starts over.
    fn take(&self) -> Result<Vec<u8>, CrdtError> {
        let updates = std::mem::take(&mut *lock(&self.updates));
        if updates.is_empty() {
            return Ok(EMPTY_UPDATE.to_vec());
        }
        yrs::merge_updates_v1(&updates).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
    }
}

impl Default for CrdtDocument {
    fn default() -> Self {
        Self::new()
    }
}

impl CrdtDocument {
    pub fn new() -> Self {
        Self::with_doc(Doc::new())
    }

    /// A document whose writes carry the client id `client`, which fixes
    /// the order Yjs gives its concurrent writes against another's.
    #[cfg(test)]
    pub(crate) fn with_client_id(client: u64) -> Self {
        Self::with_doc(Doc::with_client_id(client))
    }

    fn with_doc(doc: Doc) -> Self {
        let shape = doc.get_or_insert_map(SHAPE_ROOT);
        let sections = doc.get_or_insert_map(SECTIONS_ROOT);
        let properties = doc.get_or_insert_map(PROPERTIES_ROOT);
        let property_names = doc.get_or_insert_map(PROPERTY_NAMES_ROOT);
        let page_blocks = doc.get_or_insert_map(PAGE_BLOCKS_ROOT);
        let page_block_order = doc.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
        let block_parents = doc.get_or_insert_map(BLOCK_PARENTS_ROOT);
        let fields = doc.get_or_insert_map(FIELDS_ROOT);
        let references = doc.get_or_insert_map(REFERENCES_ROOT);
        #[cfg(not(target_arch = "wasm32"))]
        let references_changed = Arc::new(AtomicBool::new(false));
        #[cfg(not(target_arch = "wasm32"))]
        {
            let observed_references = references_changed.clone();
            references.observe_deep("references_changed", move |_txn, _events| {
                observed_references.store(true, Ordering::Relaxed);
            });
        }
        let mentions = doc.get_or_insert_map(MENTIONS_ROOT);
        #[cfg(not(target_arch = "wasm32"))]
        let mentions_changed = Arc::new(AtomicBool::new(false));
        #[cfg(not(target_arch = "wasm32"))]
        {
            let observed_mentions = mentions_changed.clone();
            mentions.observe_deep("mentions_changed", move |_txn, _events| {
                observed_mentions.store(true, Ordering::Relaxed);
            });
        }
        let automations = doc.get_or_insert_map(AUTOMATIONS_ROOT);
        #[cfg(not(target_arch = "wasm32"))]
        let automations_changed = Arc::new(AtomicBool::new(false));
        #[cfg(not(target_arch = "wasm32"))]
        {
            let observed_automations = automations_changed.clone();
            automations.observe_deep("automations_changed", move |_txn, _events| {
                observed_automations.store(true, Ordering::Relaxed);
            });
        }
        let structure_changed = Arc::new(AtomicBool::new(false));
        // Any event below a structural root counts, whatever shared type
        // raised it. A value in these roots may itself be a shared type, and
        // an edit inside it changes the JSON the root projects to without
        // raising an event on the root itself.
        for (root, key) in [
            (&shape, "shape_changes"),
            (&sections, "section_structure"),
            (&properties, "property_structure"),
            (&property_names, "property_names_structure"),
            (&block_parents, "block_parents_structure"),
            (&fields, "fields_structure"),
        ] {
            let observed_structure = structure_changed.clone();
            root.observe_deep(key, move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
            });
        }
        let observed_structure = structure_changed.clone();
        page_blocks.observe_deep("page_blocks_structure", move |_txn, _events| {
            observed_structure.store(true, Ordering::Relaxed);
        });
        let observed_structure = structure_changed.clone();
        page_block_order.observe_deep("page_block_order_structure", move |_txn, _events| {
            observed_structure.store(true, Ordering::Relaxed);
        });
        let shape_stale = Arc::new(AtomicBool::new(true));
        let observed_shape = shape_stale.clone();
        shape.observe_deep("shape_cache", move |_txn, _events| {
            observed_shape.store(true, Ordering::Relaxed);
        });
        // DR-0066: every value a transaction changes in the properties and
        // the blocks' fields, with its first value before, and whether a
        // block came, went, changed, or moved.
        let tracked = Arc::new(Mutex::new(Tracked::default()));
        let observed = tracked.clone();
        properties.observe_deep("tracked_properties", move |txn, events| {
            let mut tracked = lock(&observed);
            for event in events.iter() {
                let Event::Map(event) = event else {
                    continue;
                };
                if !event.path().is_empty() {
                    continue;
                }
                for (name, change) in event.keys(txn) {
                    tracked
                        .properties
                        .entry(name.to_string())
                        .or_insert_with(|| value_before(change));
                }
            }
        });
        let observed = tracked.clone();
        fields.observe_deep("tracked_fields", move |txn, events| {
            let mut tracked = lock(&observed);
            for event in events.iter() {
                let Event::Map(event) = event else {
                    continue;
                };
                if !event.path().is_empty() {
                    continue;
                }
                for (key, change) in event.keys(txn) {
                    let Some((block, field)) = split_field_key(key) else {
                        continue;
                    };
                    tracked
                        .fields
                        .entry(block.to_owned())
                        .or_default()
                        .entry(field.to_owned())
                        .or_insert_with(|| value_before(change));
                }
            }
        });
        for (root, key) in [
            (&page_blocks, "tracked_blocks"),
            (&block_parents, "tracked_parents"),
        ] {
            let observed = tracked.clone();
            root.observe_deep(key, move |_txn, _events| {
                lock(&observed).moved = true;
            });
        }
        let observed = tracked.clone();
        page_block_order.observe_deep("tracked_order", move |_txn, _events| {
            lock(&observed).moved = true;
        });
        // A declared page tells what changed by name from its projection
        // (DR-0068 (l)); a change of the names root only marks it touched.
        let observed = tracked.clone();
        property_names.observe_deep("tracked_property_names", move |_txn, _events| {
            lock(&observed).renamed = true;
        });
        // A label's change is told from the labels' projection, as a
        // declared page's properties are (DR-0068 (h)).
        let observed = tracked.clone();
        doc.get_or_insert_xml_fragment(LABELS_ROOT).observe_deep(
            "tracked_labels",
            move |_txn, _events| {
                lock(&observed).labels = true;
            },
        );
        #[cfg(not(target_arch = "wasm32"))]
        let section_changes = Arc::new(Mutex::new(BTreeSet::new()));
        #[cfg(not(target_arch = "wasm32"))]
        let observed_section_changes = section_changes.clone();
        #[cfg(not(target_arch = "wasm32"))]
        sections.observe_deep("section_changes", move |txn, events| {
            let mut section_changes = lock(&observed_section_changes);
            for event in events.iter() {
                let Event::Map(event) = event else {
                    continue;
                };
                if event.path().is_empty() {
                    section_changes.extend(event.keys(txn).keys().map(ToString::to_string));
                }
            }
        });
        // The flag is read on the server and by the browser's workspace core
        // (DR-0068 6a-3a); the section change only on the server.
        let properties_changed = Arc::new(AtomicBool::new(false));
        // A rename is a change of its property (DR-0068 (e), (l)).
        for (root, key) in [
            (&properties, "property_changes"),
            (&property_names, "property_name_changes"),
        ] {
            let observed_properties = properties_changed.clone();
            #[cfg(not(target_arch = "wasm32"))]
            let observed_property_changes = section_changes.clone();
            root.observe_deep(key, move |_txn, events| {
                observed_properties.store(true, Ordering::Relaxed);
                #[cfg(not(target_arch = "wasm32"))]
                if events.iter().any(|event| matches!(event, Event::Map(_))) {
                    lock(&observed_property_changes).insert(PROPERTIES_SECTION.to_string());
                }
                #[cfg(target_arch = "wasm32")]
                let _ = events;
            });
        }
        Self {
            automation_page: None,
            automation_labels: BTreeMap::new(),
            doc,
            shape,
            sections,
            properties,
            property_names,
            page_blocks,
            page_block_order,
            block_parents,
            fields,
            references,
            #[cfg(not(target_arch = "wasm32"))]
            references_changed,
            mentions,
            #[cfg(not(target_arch = "wasm32"))]
            mentions_changed,
            automations,
            #[cfg(not(target_arch = "wasm32"))]
            automations_changed,
            tracked,
            local_changes: LocalChanges::default(),
            entries_view: None,
            structure_changed,
            shape_cache: Mutex::new(None),
            shape_stale,
            properties_changed,
            #[cfg(not(target_arch = "wasm32"))]
            section_changes,
            update_recorder: None,
            page: None,
            property_view: None,
            label_view: None,
        }
    }

    /// A document holding `state`, applied without validation. `state` is a
    /// document's own encoded state, so it integrates as it did there,
    /// pending data included.
    pub(crate) fn rebuild(state: &[u8]) -> Self {
        let mut document = Self::new();
        let applied = document.apply_update_unchecked(state);
        #[cfg(not(target_arch = "wasm32"))]
        if let Err(error) = applied {
            tracing::error!(%error, "could not rebuild a document from its own state");
        }
        #[cfg(target_arch = "wasm32")]
        let _ = applied;
        document.structure_changed.store(false, Ordering::Relaxed);
        #[cfg(not(target_arch = "wasm32"))]
        document.take_section_changes();
        // Its state is no write of this copy's.
        document.forget_tracked();
        document
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "crdt.restore",
            skip_all,
            fields(snapshot_bytes = snapshot.len(), updates = updates.len())
        )
    )]
    pub fn restore(snapshot: &[u8], updates: &[Vec<u8>]) -> Result<Self, CrdtError> {
        let document = Self::new();
        {
            // One transaction for the snapshot and the whole tail: observers,
            // squashing and garbage collection run once, at its commit.
            let mut txn = document.doc.transact_mut();
            for bytes in std::iter::once(snapshot).chain(updates.iter().map(Vec::as_slice)) {
                if bytes.is_empty() {
                    continue;
                }
                txn.apply_update(decode_stored(bytes)?)
                    .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
            }
        }
        // Data Yrs parked for missing predecessors is not part of the
        // document: it cannot be validated, and every later encoded state
        // would carry it. A state stored before updates were checked may
        // still hold some; drop it (NFR-RELIABILITY-017).
        if document.doc.transact().has_missing_updates() {
            let pruned = document.doc.transact_mut().prune_pending();
            #[cfg(not(target_arch = "wasm32"))]
            tracing::warn!(
                parked_from = ?pruned.map(|update| update.state_vector_lower()),
                "restored document held updates with missing predecessors; dropped them"
            );
            #[cfg(target_arch = "wasm32")]
            let _ = pruned;
        }
        // The stored updates are no write of this copy's (FR-AUTO-055).
        let mut document = document;
        document.forget_tracked();
        document.validate()?;
        Ok(document)
    }

    /// Starts recording local edits: from now on, the update each committed
    /// transaction makes is kept until [`Self::take_recorded_update`] (NFR-RELIABILITY-015).
    /// A copy that records its own edits is a device's: from now on it also
    /// tells how they change the entries inside a block (DR-0066).
    /// Doing it again changes nothing.
    pub fn enable_update_recording(&mut self) {
        if self.update_recorder.is_none() {
            let recorder = UpdateRecorder::default();
            recorder.subscribe(&self.doc);
            self.update_recorder = Some(recorder);
        }
        if self.entries_view.is_none() {
            self.absorb_local_changes();
            self.entries_view = Some(self.read_entries_view());
            // And its labels' changes from their plain text (DR-0068 (h)).
            self.label_view = Some(root_labels(&self.doc.transact()));
            // A declared page tells its properties' changes by name from
            // here on (DR-0068 (l)).
            if self.page.is_some() {
                self.property_view = self.get_properties().ok();
            }
        }
    }

    /// Takes in what the transactions since the last time changed as this
    /// copy's own (FR-AUTO-087): each value's first value before, and, on a
    /// copy that tells it, each block whose entries are not what they were,
    /// with those it held.
    fn absorb_local_changes(&mut self) {
        let tracked = std::mem::take(&mut *lock(&self.tracked));
        let touched = tracked.touched_properties();
        // A declared page's stored keys are ids: what changed by name is
        // read from its projection, before and now (DR-0068 (l)).
        let properties = match self.property_view.take() {
            Some(before) if touched => {
                // Unreadable now: the view stays, and nothing is told.
                let (view, changed) = if let Ok(after) = self.get_properties() {
                    let changed = changed_names(&before, &after);
                    (after, changed)
                } else {
                    (before, BTreeMap::new())
                };
                self.property_view = Some(view);
                changed
            }
            Some(before) => {
                self.property_view = Some(before);
                BTreeMap::new()
            }
            // A declared copy keeps no view unless it records its own
            // edits, as the server's does not: it tells no property change.
            // A device's copy whose view could not be read takes it now.
            None if self.page.is_some() => {
                if self.entries_view.is_some() {
                    self.property_view = self.get_properties().ok();
                }
                BTreeMap::new()
            }
            None => tracked.properties,
        };
        let mut later = LocalChanges {
            properties,
            fields: tracked.fields,
            ..LocalChanges::default()
        };
        if tracked.moved
            && let Some(before) = self.entries_view.take()
        {
            let after = self.read_entries_view();
            for block in before.keys().chain(after.keys()) {
                let was = before.get(block);
                if was != after.get(block) {
                    later
                        .inside
                        .entry(block.clone())
                        .or_insert_with(|| was.cloned().unwrap_or_default());
                }
            }
            self.entries_view = Some(after);
        }
        if tracked.labels
            && let Some(before) = self.label_view.take()
        {
            let after = root_labels(&self.doc.transact());
            for entry in before.keys().chain(after.keys()) {
                if before.get(entry) != after.get(entry) {
                    later
                        .labels
                        .entry(entry.clone())
                        .or_insert_with(|| before.get(entry).cloned());
                }
            }
            self.label_view = Some(after);
        }
        self.local_changes.merge(later);
    }

    /// Forgets what the transactions since the last time changed: an update
    /// from elsewhere, or what an automation wrote, which runs nothing here
    /// (FR-AUTO-012, FR-AUTO-013). The entries each block holds are read
    /// again when blocks moved, so a later local write is compared to them.
    fn forget_tracked(&mut self) {
        let tracked = std::mem::take(&mut *lock(&self.tracked));
        if tracked.moved && self.entries_view.is_some() {
            self.entries_view = Some(self.read_entries_view());
        }
        if tracked.labels && self.label_view.is_some() {
            self.label_view = Some(root_labels(&self.doc.transact()));
        }
        // A view that cannot be read again stays as it was.
        if tracked.touched_properties()
            && self.property_view.is_some()
            && let Ok(view) = self.get_properties()
        {
            self.property_view = Some(view);
        }
    }

    /// What this copy's own writes changed since this was last asked
    /// (FR-AUTO-087): each property and field of a block with its value
    /// before, and each block whose entries changed with those it held. A
    /// value written back to what it was, and entries put back as they
    /// were, changed nothing (FR-AUTO-010).
    pub fn take_local_changes(&mut self) -> LocalChanges {
        self.absorb_local_changes();
        let mut changes = std::mem::take(&mut self.local_changes);
        self.prune_local_changes(&mut changes);
        changes
    }

    /// Drops from `changes` what the document holds again as it was.
    pub fn prune_local_changes(&self, changes: &mut LocalChanges) {
        // A declared page's properties are compared by name, with its
        // projection now (DR-0068 (l)).
        // Unreadable, they are left as they were told.
        if self.page.is_some()
            && !changes.properties.is_empty()
            && let Ok(view) = self.get_properties()
        {
            changes
                .properties
                .retain(|name, before| view.get(name) != before.as_ref());
        }
        let txn = self.doc.transact();
        let plain = |value: Option<yrs::Out>| match value {
            Some(yrs::Out::Any(value)) => any_to_json(value).ok(),
            _ => None,
        };
        if self.page.is_none() {
            changes
                .properties
                .retain(|name, before| plain(self.properties.get(&txn, name)) != *before);
        }
        changes.fields.retain(|block, fields| {
            fields.retain(|field, before| {
                plain(self.fields.get(&txn, &field_key(block, field))) != *before
            });
            !fields.is_empty()
        });
        if !changes.labels.is_empty() {
            let labels = root_labels(&txn);
            changes
                .labels
                .retain(|entry, before| labels.get(entry) != before.as_ref());
        }
        if let Some(view) = &self.entries_view {
            changes.inside.retain(|block, before| {
                view.get(block)
                    .map_or(!before.is_empty(), |now| now != before)
            });
        }
    }

    /// The entry blocks inside each shown block that holds any, in display
    /// order (DR-0066): read from the order, the blocks, and where each
    /// lies, without reading a block whole.
    fn read_entries_view(&self) -> EntriesView {
        let txn = self.doc.transact();
        let mut seen = std::collections::HashSet::new();
        let shown: Vec<String> = self
            .page_block_order
            .iter(&txn)
            .filter_map(|value| match value {
                yrs::Out::Any(Any::String(id)) => Some(id.to_string()),
                _ => None,
            })
            .filter(|id| self.page_blocks.get(&txn, id).is_some() && seen.insert(id.clone()))
            .collect();
        let parents = {
            let ids: std::collections::HashSet<&str> = shown.iter().map(String::as_str).collect();
            self.shown_block_parents(&txn, &ids)
        };
        let mut view = EntriesView::new();
        for id in shown {
            let Some(parent) = parents.get(&id) else {
                continue;
            };
            let Some(yrs::Out::Any(Any::Map(record))) = self.page_blocks.get(&txn, &id) else {
                continue;
            };
            if !matches!(record.get("id"), Some(Any::String(stored)) if **stored == *id) {
                continue;
            }
            let block_type = match record.get("type") {
                Some(Any::String(kind)) => kind.to_string(),
                _ => String::new(),
            };
            view.entry(parent.clone())
                .or_default()
                .push(EntryBlock { id, block_type });
        }
        view
    }

    /// The type of the block `id` when the document shows it.
    fn shown_block_type<T: ReadTxn>(&self, txn: &T, id: &str) -> Option<String> {
        let yrs::Out::Any(record) = self.page_blocks.get(txn, id)? else {
            return None;
        };
        let listed = self
            .page_block_order
            .iter(txn)
            .any(|value| matches!(value, yrs::Out::Any(Any::String(other)) if &*other == id));
        listed.then(|| match &record {
            Any::Map(entries) => match entries.get("type") {
                Some(Any::String(kind)) => kind.to_string(),
                _ => String::new(),
            },
            _ => String::new(),
        })
    }

    /// One-pass map of every shown block's id to its `"type"` string.
    fn shown_block_types<T: ReadTxn>(&self, txn: &T) -> std::collections::HashMap<String, String> {
        let mut types = std::collections::HashMap::new();
        for value in self.page_block_order.iter(txn) {
            let yrs::Out::Any(Any::String(id)) = value else {
                continue;
            };
            if types.contains_key(id.as_ref()) {
                continue;
            }
            let Some(yrs::Out::Any(record)) = self.page_blocks.get(txn, &id) else {
                continue;
            };
            let block_type = match &record {
                Any::Map(entries) => match entries.get("type") {
                    Some(Any::String(kind)) => kind.to_string(),
                    _ => String::new(),
                },
                _ => String::new(),
            };
            types.insert(id.to_string(), block_type);
        }
        types
    }

    /// The updates recorded since recording started or was last taken or
    /// cleared, merged into one: the items those transactions added and only
    /// the deletions they made. The empty update when nothing was recorded.
    pub fn take_recorded_update(&mut self) -> Result<Vec<u8>, CrdtError> {
        self.update_recorder
            .as_ref()
            .map_or_else(|| Ok(EMPTY_UPDATE.to_vec()), UpdateRecorder::take)
    }

    /// Forgets the updates recorded so far, as after applying remote state.
    pub fn clear_recorded_updates(&mut self) {
        if let Some(recorder) = &self.update_recorder {
            recorder.clear();
        }
    }

    /// Runs `edit` on this document and returns its result with what its
    /// transactions changed, as [`Self::apply_update_and_encode_delta`]
    /// returns for a client's update: `None` when they changed nothing, also
    /// when `edit` failed before changing anything. The edit is authored by
    /// this copy's own CRDT client, so every edit made on one copy shares
    /// one client identity (NFR-RELIABILITY-018).
    ///
    /// An `Err` next to `Some` means the edit failed after changing the
    /// document: the caller must not keep this copy.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn edit_and_encode_delta<T>(
        &mut self,
        edit: impl FnOnce(&mut Self) -> Result<T, CrdtError>,
    ) -> (Result<T, CrdtError>, Option<Vec<u8>>) {
        self.take_section_changes();
        self.properties_changed.store(false, Ordering::Relaxed);
        self.references_changed.store(false, Ordering::Relaxed);
        self.mentions_changed.store(false, Ordering::Relaxed);
        self.automations_changed.store(false, Ordering::Relaxed);
        let recorder = UpdateRecorder::default();
        recorder.subscribe_as(&self.doc, UpdateRecorder::EDIT_KEY);
        let result = edit(self);
        UpdateRecorder::unsubscribe(&self.doc, UpdateRecorder::EDIT_KEY);
        // A server edit is no device's change: it runs no automation, and
        // nothing of it is kept for one (DR-0066).
        self.forget_tracked();
        self.local_changes = LocalChanges::default();
        self.structure_changed.store(false, Ordering::Relaxed);
        if recorder.len() == 0 {
            return (result, None);
        }
        match recorder.take() {
            Ok(delta) => (result, Some(delta)),
            // The transactions' own updates always merge; if they did not,
            // the copy holds changes that cannot be stored.
            Err(error) => (Err(error), Some(Vec::new())),
        }
    }

    pub fn define_shape(
        &mut self,
        name: String,
        sections: BTreeMap<String, SectionType>,
    ) -> Result<ObjectShape, CrdtError> {
        if name.trim().is_empty() {
            return Err(CrdtError::EmptyName("shape name"));
        }
        if sections.keys().any(|section| section.trim().is_empty()) {
            return Err(CrdtError::EmptyName("section name"));
        }

        let shape = ObjectShape { name, sections };
        if let Some(existing) = self.shape_snapshot()? {
            return if existing == shape {
                Ok(existing)
            } else {
                Err(CrdtError::ShapeConflict(shape.name))
            };
        }

        let value = yrs::encoding::serde::to_any(&shape)
            .map_err(|error| CrdtError::Serialization(error.to_string()))?;
        check_js_integers(&value, "the shape")?;
        // An unchanged value makes no update (NFR-RELIABILITY-021).
        self.shape
            .try_update(&mut self.doc.transact_mut(), SHAPE_DEFINITION, value);
        Ok(shape)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "crdt.set_section",
            skip_all,
            fields(section = %operation.section)
        )
    )]
    pub fn set_section(&mut self, operation: &SetSection) -> Result<(), CrdtError> {
        let shape = self
            .shape_snapshot()?
            .ok_or_else(|| CrdtError::UnknownShape("document".to_string()))?;
        let expected =
            shape
                .sections
                .get(&operation.section)
                .ok_or_else(|| CrdtError::UnknownSection {
                    shape: shape.name.clone(),
                    section: operation.section.clone(),
                })?;
        if !expected.accepts(&operation.value) {
            return Err(CrdtError::InvalidValue {
                section: operation.section.clone(),
                expected: expected.clone(),
            });
        }

        let value = json_to_any(&operation.value)?;
        check_js_integers(&value, &format!("section '{}'", operation.section))?;
        // An unchanged value makes no update (NFR-RELIABILITY-021).
        self.sections.try_update(
            &mut self.doc.transact_mut(),
            operation.section.as_str(),
            value,
        );
        Ok(())
    }

    pub fn get_section(&self, section: &str) -> Result<Option<Value>, CrdtError> {
        if section == PROPERTIES_SECTION {
            return Ok(Some(Value::Object(self.get_properties()?)));
        }
        let txn = self.doc.transact();
        self.sections
            .get(&txn, section)
            .map(|value| any_to_json(value.to_json(&txn)))
            .transpose()
    }

    /// Properties live in a reserved Yrs map outside the shaped sections so
    /// they can be edited per key and merged offline.
    /// On a page read by id, only the system keys a writer sets
    /// ([`PAGE_KEYS_BY_NAME`]) are written here; a user property is written
    /// by its id (DR-0068 (l)).
    pub fn set_property(&mut self, name: &str, value: &Value) -> Result<(), CrdtError> {
        let name = self.writable_property_name(name)?;
        let value = json_to_any(value)?;
        check_js_integers(&value, &format!("property '{name}'"))?;
        // An unchanged value makes no update (NFR-RELIABILITY-021), and
        // runs no automation (FR-AUTO-010). A change is this copy's own,
        // with the value before it (FR-AUTO-053).
        self.properties
            .try_update(&mut self.doc.transact_mut(), name, value);
        Ok(())
    }

    /// On a page read by id, as [`Self::set_property`], only a system key
    /// a writer sets.
    pub fn remove_property(&mut self, name: &str) -> Result<(), CrdtError> {
        let name = self.writable_property_name(name)?;
        self.properties.remove(&mut self.doc.transact_mut(), name);
        Ok(())
    }

    /// `name` trimmed, as a key [`Self::set_property`] and
    /// [`Self::remove_property`] write: refused when empty or structural,
    /// and, on a page read by id, when it is no key of
    /// [`PAGE_KEYS_BY_NAME`], so a writer still naming a user property by
    /// its name fails loudly (DR-0068 (l)).
    fn writable_property_name<'a>(&self, name: &'a str) -> Result<&'a str, CrdtError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CrdtError::EmptyName("property name"));
        }
        if STRUCTURAL_PROPERTY_KEYS.contains(&name) {
            return Err(CrdtError::StructuralProperty(name.to_string()));
        }
        if !PAGE_KEYS_BY_NAME.contains(&name) && self.reads_properties_by_id() {
            return Err(CrdtError::PropertyById(name.to_string()));
        }
        Ok(name)
    }

    /// The properties by name: on a page read by id, the projection
    /// ([`Self::project_by_name`], DR-0068 (l)); otherwise as stored.
    pub fn get_properties(&self) -> Result<serde_json::Map<String, Value>, CrdtError> {
        if self.reads_properties_by_id() {
            return self.project_by_name();
        }
        let txn = self.doc.transact();
        let value = any_to_json(self.properties.to_json(&txn))?;
        Ok(value.as_object().cloned().unwrap_or_default())
    }

    /// The ids in the order list, as stored: an id two people moved at once
    /// is there twice. An element that is no id reads as the empty id,
    /// which names no block, so every other keeps its place (DR-0067); an
    /// update that adds one is refused ([`Self::check_blocks_and_fields`]).
    fn stored_block_order<T: ReadTxn>(&self, txn: &T) -> Vec<String> {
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
    fn shown_blocks<T: ReadTxn>(&self, txn: &T) -> ShownBlocks {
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
        not(target_arch = "wasm32"),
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
    fn stored_fields<T: ReadTxn>(&self, txn: &T) -> BlockFields {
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
    fn write_fields(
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
    fn stored_page_block(value: &Value) -> Result<BlockWrite, CrdtError> {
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
        if block_type == "row" {
            // FR-COLLAB-081: every cell key on a row routes into `map:fields`
            // so `add_blocks` writes rows and their cells in one update.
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

    /// Whether writing `writes` adds an entry the document does not show
    /// yet, and so its label, while [`LABELS_IN_ROOT`] holds: such a write
    /// is guarded ([`Self::transact_guarded`]), and no other is. An added
    /// entry naming a label over one the root already holds, whose content
    /// the format does not list, refuses the write before anything is
    /// written (FR-CHECK-083).
    fn adds_labels<'a>(
        &self,
        writes: impl IntoIterator<Item = &'a BlockWrite>,
    ) -> Result<bool, CrdtError> {
        if !labels_in_root() {
            return Ok(false);
        }
        let txn = self.doc.transact();
        let order: std::collections::HashSet<String> =
            self.stored_block_order(&txn).into_iter().collect();
        let mut adds = false;
        for write in writes {
            if !write.may_add_label()
                || (order.contains(&write.id) && self.page_blocks.get(&txn, &write.id).is_some())
            {
                continue;
            }
            adds = true;
            let names_label =
                write.label.is_some() || write.fields.iter().any(|(name, _)| name == LABEL_FIELD);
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
        Ok(adds)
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
    fn write_parent(&self, txn: &mut yrs::TransactionMut<'_>, id: &str, parent: Option<&str>) {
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
    /// in the order before `before` or last. An entry added while
    /// [`LABELS_IN_ROOT`] holds gets its label in [`LABELS_ROOT`] in the
    /// same transaction (FR-CHECK-085): the text its `label` names, as
    /// plain text, in place of the field, which is removed, so a label
    /// lives in one place (FR-CHECK-079). An error leaves the transaction
    /// part written ([`write_label_plain`]).
    fn write_block(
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
        let shown = order.contains(&id) && self.page_blocks.get(txn, &id).is_some();
        // The label the added entry is given, or else the text it names,
        // when it names one (any other value of its `label` reads as no
        // text).
        let label = (!shown && block_type == "entry" && labels_in_root()).then(|| {
            let text = fields
                .iter()
                .find(|(name, _)| name == LABEL_FIELD)
                .map(|(_, value)| match value {
                    Some(Any::String(text)) => text.to_string(),
                    _ => String::new(),
                });
            fields.retain(|(name, _)| name != LABEL_FIELD);
            fields.push((LABEL_FIELD.to_owned(), None));
            given.or_else(|| text.map(planrs_richtext::Parsed::Literal))
        });
        self.store_block(txn, &id, record, &block_type, fields);
        #[cfg(test)]
        assert!(
            !tests::PANIC_WHILE_WRITING_BLOCK.with(std::cell::Cell::get),
            "a panic inside Yrs, for the test"
        );
        match label {
            Some(Some(label)) => write_label(txn, &id, &label)?,
            // No text named: its label as it is, made empty when missing.
            Some(None) => {
                ensure_label_doc(txn, &id);
            }
            None => {}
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
    /// declares and the new one does not (FR-COLLAB-042). Whether anything
    /// was written.
    fn store_block(
        &self,
        txn: &mut yrs::TransactionMut<'_>,
        id: &str,
        record: Any,
        block_type: &str,
        fields: Vec<FieldWrite>,
    ) -> bool {
        let old_type = self.page_blocks.get(txn, id).map(|stored| match stored {
            yrs::Out::Any(Any::Map(entries)) => match entries.get("type") {
                Some(Any::String(old)) => old.to_string(),
                _ => String::new(),
            },
            _ => String::new(),
        });
        let mut written = self.page_blocks.try_update(txn, id, record);
        if let Some(old_type) = old_type
            && old_type != block_type
        {
            if old_type == "row" {
                // FR-COLLAB-082: retyping a row drops every existing field of
                // its block in `map:fields` in the same transaction.
                let incoming: std::collections::HashSet<&str> =
                    fields.iter().map(|(name, _)| name.as_str()).collect();
                let removals = self.existing_field_removals(txn, id, &incoming);
                written |= self.write_fields(txn, id, removals);
            } else {
                written |= self.write_fields(txn, id, retyped_fields(&old_type, block_type));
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

    /// The entry `id`'s label in [`LABELS_ROOT`] as its XML text form
    /// (`<rich-text v="1">…`), read tolerantly, what an add hands back to
    /// put the label back with its formatting ([`NewBlock::label`]).
    /// `None` when the root holds no label naming it.
    #[must_use]
    pub fn label_rich_text(&self, id: &str) -> Option<String> {
        label_xml(&self.doc.transact(), id)
    }

    /// Writes the label of the shown entry `id` into [`LABELS_ROOT`], made
    /// when it has none, and removes its `label` field, in one update
    /// (FR-CHECK-081): `label` is its XML text form when `rich`, plain text
    /// otherwise, written as an add writes one ([`NewBlock::label`]), so
    /// only what differs is written. Whether the entry is shown: one that
    /// is not, or a block that is no entry, is left alone and nothing is
    /// written. Refused while [`LABELS_IN_ROOT`] does not hold, and, with
    /// nothing written, when the label holds what the format does not list
    /// (FR-CHECK-083).
    pub fn write_entry_label(
        &mut self,
        id: &str,
        label: &str,
        rich: bool,
    ) -> Result<bool, CrdtError> {
        if !labels_in_root() {
            return Err(CrdtError::InvalidSnapshot(
                "entries' labels are not written to the labels root yet".into(),
            ));
        }
        let label = if rich {
            parsed_label(label)?
        } else {
            planrs_richtext::Parsed::Literal(label.to_owned())
        };
        {
            let txn = self.doc.transact();
            let shown = self
                .stored_block_order(&txn)
                .iter()
                .any(|shown| shown == id);
            let is_entry = match self.page_blocks.get(&txn, id) {
                Some(yrs::Out::Any(Any::Map(block))) => {
                    matches!(block.get("type"), Some(Any::String(kind)) if kind.as_ref() == "entry")
                }
                _ => false,
            };
            if !shown || !is_entry {
                return Ok(false);
            }
        }
        self.transact_guarded(true, |this, txn| {
            write_label(txn, id, &label)?;
            this.write_fields(txn, id, vec![(LABEL_FIELD.to_owned(), None)]);
            Ok(true)
        })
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
    /// where they lay, their fields, their labels in [`LABELS_ROOT`]
    /// (FR-CHECK-080), and, for every removed `column` block whose parent
    /// table stays, the corresponding `<siblingRowId>|<colId>` cell fields on
    /// every sibling `row` block in that same parent table (FR-COLLAB-083).
    /// Returns how many blocks the document held or listed.
    fn remove_in(&self, txn: &mut yrs::TransactionMut<'_>, ids: &[String]) -> usize {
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
        let mut txn = self.doc.transact_mut();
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
        let mut fields = Vec::new();
        if let Some(stored) = block.as_object_mut() {
            for (name, value) in patch {
                if name == "id" || name == BLOCK_PARENT_KEY {
                    continue;
                }
                if (block_type == "row" && name != "type")
                    || field_kind(&block_type, name).is_some()
                {
                    fields.push(field_write(name, value)?);
                } else if value.is_null() {
                    stored.remove(name);
                } else {
                    stored.insert(name.clone(), value.clone());
                }
            }
        }
        // A change of type drops the old type's fields (FR-COLLAB-042,
        // FR-COLLAB-082).
        let old_type = before
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if old_type != block_type {
            if old_type == "row" {
                let keep: std::collections::HashSet<&str> =
                    fields.iter().map(|(name, _)| name.as_str()).collect();
                fields.extend(self.existing_field_removals(&txn, id, &keep));
            } else {
                fields.extend(
                    retyped_fields(old_type, &block_type)
                        .into_iter()
                        .filter(|(name, _)| !patch.contains_key(name)),
                );
            }
        }
        let mut changed = false;
        if block != before {
            let record = json_to_any(&block)?;
            check_js_integers(&record, "a page block")?;
            changed |= self.page_blocks.try_update(&mut txn, id, record);
        }
        changed |= self.write_fields(&mut txn, id, fields);
        Ok(changed)
    }

    /// Changes fields of a shown block one by one (FR-COLLAB-033): each
    /// entry of `fields` replaces the field of its name, and `null` removes
    /// it; the block itself, and its other fields, are not written, so a
    /// change someone else makes to them meanwhile stays. A field may hold
    /// any plain value within the document's limits, whatever its kind
    /// (FR-COLLAB-038). `false`, and nothing written, when the document
    /// does not show the block.
    pub fn set_block_fields(&mut self, id: &str, fields: &Value) -> Result<bool, CrdtError> {
        let Some(fields) = fields.as_object() else {
            return Err(CrdtError::InvalidSnapshot(
                "a block's fields are changed by an object of them".to_string(),
            ));
        };
        let mut txn = self.doc.transact_mut();
        if self.page_blocks.get(&txn, id).is_none()
            || !self
                .stored_block_order(&txn)
                .iter()
                .any(|other| other == id)
        {
            return Ok(false);
        }
        let writes = fields
            .iter()
            .map(|(name, value)| field_write(name, value))
            .collect::<Result<Vec<_>, _>>()?;
        self.write_fields(&mut txn, id, writes);
        Ok(true)
    }

    /// Changes fields across several shown blocks in one transaction
    /// (FR-COLLAB-084): every field write is validated against `FR-COLLAB-038`
    /// (and `MAX_BLOCK_FIELDS`) before anything is written, so an error
    /// leaves the document untouched. Unshown blocks are skipped; returns how
    /// many shown block entries were processed.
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
        let mut txn = self.doc.transact_mut();
        let order: std::collections::HashSet<String> =
            self.stored_block_order(&txn).into_iter().collect();
        let shown: Vec<(&str, Vec<FieldWrite>)> = validated
            .into_iter()
            .filter(|(id, _)| order.contains(*id) && self.page_blocks.get(&txn, id).is_some())
            .collect();
        let adding_ids: std::collections::HashSet<&str> = shown
            .iter()
            .filter(|(_, writes)| writes.iter().any(|(_, value)| value.is_some()))
            .map(|(id, _)| *id)
            .collect();
        if !adding_ids.is_empty() {
            let mut per_block: std::collections::HashMap<&str, std::collections::HashSet<String>> =
                std::collections::HashMap::with_capacity(adding_ids.len());
            for key in self.fields.keys(&txn) {
                if let Some((block, name)) = split_field_key(key)
                    && adding_ids.contains(block)
                {
                    per_block.entry(block).or_default().insert(name.to_owned());
                }
            }
            for (id, writes) in &shown {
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
        let count = shown.len();
        for (id, writes) in shown {
            self.write_fields(&mut txn, id, writes);
        }
        Ok(count)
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
    fn shown_block_parents<T: ReadTxn>(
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

    /// The documents this one depends on, by id, and how much of each a
    /// reader needs: the register as stored, in ascending order of id, at
    /// most [`MAX_REFERENCES`]. An entry whose value is no need is skipped.
    #[must_use]
    pub fn references(&self) -> Vec<(String, ReferenceNeed)> {
        let txn = self.doc.transact();
        let mut references: Vec<(String, ReferenceNeed)> = self
            .references
            .iter(&txn)
            .filter_map(|(id, value)| match value {
                yrs::Out::Any(Any::String(need)) => {
                    ReferenceNeed::parse(&need).map(|need| (id.to_owned(), need))
                }
                _ => None,
            })
            .collect();
        references.sort_unstable();
        references.truncate(MAX_REFERENCES);
        references
    }

    /// Registers a document this one depends on, or changes how much of it
    /// a reader needs. The need it already has writes nothing.
    pub fn set_reference(&mut self, id: &str, need: ReferenceNeed) -> Result<(), CrdtError> {
        if id.is_empty() {
            return Err(CrdtError::EmptyName("reference"));
        }
        self.references.try_update(
            &mut self.doc.transact_mut(),
            id,
            Any::String(need.as_str().into()),
        );
        Ok(())
    }

    /// Takes a document out of the register. `false` when it was not there.
    pub fn remove_reference(&mut self, id: &str) -> bool {
        self.references
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }

    /// The members this document tags, by id: the register as stored, in
    /// ascending order, at most [`MAX_REFERENCES`]. An entry whose value is
    /// not `true` is skipped.
    #[must_use]
    pub fn mentions(&self) -> Vec<String> {
        let txn = self.doc.transact();
        let mut mentions: Vec<String> = self
            .mentions
            .iter(&txn)
            .filter(|(_, value)| matches!(value, yrs::Out::Any(Any::Bool(true))))
            .map(|(id, _)| id.to_owned())
            .collect();
        mentions.sort_unstable();
        mentions.truncate(MAX_REFERENCES);
        mentions
    }

    /// Registers a member this document tags. A member it already tags
    /// writes nothing.
    pub fn set_mention(&mut self, id: &str) -> Result<(), CrdtError> {
        if id.is_empty() {
            return Err(CrdtError::EmptyName("mention"));
        }
        self.mentions
            .try_update(&mut self.doc.transact_mut(), id, Any::Bool(true));
        Ok(())
    }

    /// Takes a member out of the register. `false` when the member was not
    /// there.
    pub fn remove_mention(&mut self, id: &str) -> bool {
        self.mentions
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }

    /// The members this document mentions, by id, read from what it holds
    /// rather than from its register (FR-COLLAB-032): a `userMention`
    /// element of rich text names one by its `userId` attribute, a plain
    /// value of a map root by an object's `$user` string, however deep in
    /// the value (a property, a block, a field, or a section), and a field
    /// of a block the document holds also by a mention in its HTML (an
    /// entry's label, FR-COLLAB-039). Every rich-text root is read, so a
    /// label in [`LABELS_ROOT`] names its mentions as the body does, beside
    /// a label still stored in its field (DR-0068 (h)).
    #[must_use]
    pub fn mentioned_members(&self) -> BTreeSet<String> {
        use yrs::{Xml as _, XmlFragment as _};
        let names: Vec<String> = self
            .doc
            .transact()
            .root_refs()
            .map(|(name, _)| name.to_owned())
            .collect();
        let mut members = BTreeSet::new();
        for name in names {
            if update_skim::is_text_root(&name) {
                let fragment = self.doc.get_or_insert_xml_fragment(name.as_str());
                let txn = self.doc.transact();
                for node in fragment.successors(&txn) {
                    let yrs::XmlOut::Element(element) = node else {
                        continue;
                    };
                    if element.tag().as_ref() != MENTION_NODE {
                        continue;
                    }
                    if let Some(yrs::Out::Any(Any::String(id))) =
                        element.get_attribute(&txn, MENTION_USER_ATTR)
                        && !id.is_empty()
                    {
                        members.insert(id.to_string());
                    }
                }
            } else if name == FIELDS_ROOT {
                // A field of a block the document holds; its text is HTML,
                // as an entry's label is (FR-COLLAB-039).
                let txn = self.doc.transact();
                for (key, value) in self.fields.iter(&txn) {
                    let yrs::Out::Any(value) = value else {
                        continue;
                    };
                    if split_field_key(key)
                        .is_some_and(|(id, _)| self.page_blocks.get(&txn, id).is_some())
                    {
                        mentioned_in_value(&value, &mut members);
                        mentioned_in_text(&value, &mut members);
                    }
                }
            } else if name.starts_with(update_skim::MAP_ROOT_PREFIX) && name != MENTIONS_ROOT {
                let map = self.doc.get_or_insert_map(name.as_str());
                let txn = self.doc.transact();
                for (_, value) in map.iter(&txn) {
                    if let yrs::Out::Any(value) = value {
                        mentioned_in_value(&value, &mut members);
                    }
                }
            }
        }
        members
    }

    /// Brings the register in line with the members the document mentions
    /// (FR-COLLAB-032): registers each member it mentions and takes out each
    /// it no longer does, in one transaction, keeping at most
    /// [`MAX_REFERENCES`]. A register already in line writes nothing.
    /// Returns whether it changed.
    pub fn reconcile_mentions(&mut self) -> bool {
        let mentioned: BTreeSet<String> = self
            .mentioned_members()
            .into_iter()
            .take(MAX_REFERENCES)
            .collect();
        let mut txn = self.doc.transact_mut();
        // An entry whose value is not `true` tags nobody (`mentions`).
        let registered: BTreeSet<String> = self
            .mentions
            .iter(&txn)
            .filter(|(_, value)| matches!(value, yrs::Out::Any(Any::Bool(true))))
            .map(|(id, _)| id.to_owned())
            .collect();
        let mut changed = false;
        for id in registered.difference(&mentioned) {
            self.mentions.remove(&mut txn, id);
            changed = true;
        }
        for id in mentioned.difference(&registered) {
            self.mentions.insert(&mut txn, id.as_str(), Any::Bool(true));
            changed = true;
        }
        changed
    }

    /// The document's automations, by id, as stored, in ascending order of
    /// id (DR-0062). Whether each can run is for [`planrs_automation`] to
    /// say.
    #[must_use]
    pub fn automations(&self) -> Vec<(String, Value)> {
        let txn = self.doc.transact();
        let mut automations: Vec<(String, Value)> = self
            .automations
            .iter(&txn)
            .filter_map(|(id, value)| match value {
                yrs::Out::Any(value) => any_to_json(value).ok().map(|value| (id.to_owned(), value)),
                _ => None,
            })
            .collect();
        automations.sort_unstable_by(|left, right| left.0.cmp(&right.0));
        automations
    }

    /// Writes an automation under its id; one that cannot run is refused
    /// with every problem found (FR-AUTO-007). Writing what it already is
    /// writes nothing.
    pub fn set_automation(&mut self, id: &str, value: &Value) -> Result<(), CrdtError> {
        self.set_automation_with(id, value, &planrs_automation::plugins::catalog())
    }

    /// [`Self::set_automation`], its plugin calls checked by `catalog`
    /// (FR-AUTO-130) rather than the catalog set last.
    pub fn set_automation_with(
        &mut self,
        id: &str,
        value: &Value,
        catalog: &planrs_automation::plugins::PluginCatalog,
    ) -> Result<(), CrdtError> {
        if id.trim().is_empty() {
            return Err(CrdtError::EmptyName("automation id"));
        }
        let automation = self
            .parse_automation(value)
            .map_err(CrdtError::InvalidAutomation)?;
        // Values named as the page names them, never by their ids (DR-0074
        // decision 9).
        let labels = self.labels_for(&automation);
        planrs_automation::analyze_with(&automation, catalog).map_err(|problems| {
            CrdtError::InvalidAutomation(
                planrs_automation::labelled_problems(problems, &labels)
                    .iter()
                    .map(|problem| problem.message.as_str())
                    .collect::<Vec<_>>()
                    .join("; "),
            )
        })?;
        // FR-AUTO-064: no automation of the page watches what another writes.
        let conflicts = self.automation_conflicts(id, &automation);
        if !conflicts.is_empty() {
            return Err(CrdtError::InvalidAutomation(
                planrs_automation::labelled_problems(conflicts, &labels)
                    .iter()
                    .map(|problem| problem.message.as_str())
                    .collect::<Vec<_>>()
                    .join("; "),
            ));
        }
        let value = json_to_any(value)?;
        check_js_integers(&value, &format!("automation '{id}'"))?;
        let mut txn = self.doc.transact_mut();
        if self.automations.get(&txn, id).is_none()
            && self.automations.len(&txn) as usize >= MAX_AUTOMATIONS
        {
            return Err(CrdtError::InvalidAutomation(format!(
                "a document holds at most {MAX_AUTOMATIONS} automations"
            )));
        }
        self.automations.try_update(&mut txn, id, value);
        Ok(())
    }

    /// FR-AUTO-064: what keeps `automation`, stored under `id`, from sitting
    /// beside the document's other automations.
    pub fn automation_conflicts(
        &self,
        id: &str,
        automation: &planrs_automation::Automation,
    ) -> Vec<planrs_automation::Problem> {
        let others: Vec<(String, planrs_automation::Automation)> = self
            .automations()
            .into_iter()
            .filter_map(|(other, value)| {
                self.parse_automation(&value)
                    .ok()
                    .map(|parsed| (other, parsed))
            })
            .collect();
        planrs_automation::conflicts(id, automation, &others)
    }

    /// Removes an automation. `false` when there was none by that id.
    pub fn remove_automation(&mut self, id: &str) -> bool {
        self.automations
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }

    /// Runs the automations that watch a value this copy's own writes
    /// changed since they last ran (FR-AUTO-010, FR-AUTO-087): each enabled
    /// automation, in ascending order of id, once however many of its
    /// watched values changed, reading the document as the ones before it
    /// left it. What they write runs no automation (FR-AUTO-013). `now` is
    /// milliseconds since the Unix epoch.
    pub fn run_triggered_automations(&mut self, now: i64) -> Vec<AutomationRun> {
        let mut changes = self.take_local_changes();
        self.run_automations_for(&mut changes, now)
    }

    /// Runs, inside the write, the automations of this document that
    /// `changes` fire and that use only this document (DR-0066): its
    /// properties, its blocks' fields, and its checklists. The others it may
    /// fire use another document and run beside the write, on the device
    /// (FR-AUTO-044): their ids are added to `changes.automations`.
    pub fn run_automations_for(
        &mut self,
        changes: &mut LocalChanges,
        now: i64,
    ) -> Vec<AutomationRun> {
        if changes.is_empty() || self.automations.len(&self.doc.transact()) == 0 {
            return Vec::new();
        }
        // What is tracked from here on is what the automations write.
        self.absorb_local_changes();
        let mut view: Option<EntriesView> = None;
        let mut shown_types: Option<std::collections::HashMap<String, String>> = None;
        let mut runs = Vec::new();
        for (id, value) in self.automations().into_iter().take(MAX_AUTOMATIONS) {
            let Ok(automation) = self.parse_automation(&value) else {
                continue;
            };
            if !automation.enabled {
                continue;
            }
            let has_page_lists = automation
                .context
                .values()
                .any(planrs_automation::Handle::is_list_in_page);
            let (members, before) = if has_page_lists {
                let view = view.get_or_insert_with(|| self.read_entries_view());
                let types =
                    shown_types.get_or_insert_with(|| self.shown_block_types(&self.doc.transact()));
                page_list_members(&automation, view, &changes.inside, types)
            } else {
                Default::default()
            };
            if automation.uses_other_documents() {
                if touched_by(&automation, changes, &members, &before) {
                    changes.automations.insert(id);
                }
                continue;
            }
            // Each reads the document as the ones before it left it.
            let Ok((stored, previous)) =
                self.automation_inputs(&automation, changes, [&members, &before])
            else {
                continue;
            };
            let fired = planrs_automation::contained(|| {
                planrs_automation::fired_in(&automation, &stored, &previous, &members, &before)
            });
            if let Ok(Some(fired)) = fired {
                let inputs = RunInputs {
                    stored,
                    previous,
                    members,
                    before,
                };
                runs.push(self.run_automation(id, &automation, &fired, &inputs, now, None));
            }
        }
        runs
    }

    /// Runs one automation because its schedule came due (FR-AUTO-020): the
    /// server's run, over the page's properties and its own blocks
    /// (FR-AUTO-042). A list or an entry naming a block that is no
    /// checklist or entry of the page, a view among them, fails it, writing
    /// nothing (FR-AUTO-090). What it writes runs no other
    /// automation (FR-AUTO-013).
    ///
    /// Plugin calls are answered from `answers`, by the catalog set last
    /// ([`planrs_automation::plugins::catalog`]): a run that reaches one it
    /// has no answer for writes nothing and says which
    /// ([`AutomationResult::NeedsCall`], DR-0073). It holds nothing once it
    /// returns: the caller makes the call, then runs it again with the
    /// answer (FR-AUTO-135).
    pub fn run_scheduled_automation(
        &mut self,
        id: &str,
        now: i64,
        answers: &planrs_automation::plugins::PluginAnswers,
    ) -> Result<AutomationRun, CrdtError> {
        let catalog = planrs_automation::plugins::catalog();
        self.run_scheduled_automation_with(
            id,
            now,
            planrs_automation::Answers {
                catalog: &catalog,
                answers,
            },
        )
    }

    /// [`Self::run_scheduled_automation`], plugins called by
    /// `plugins.catalog`.
    pub fn run_scheduled_automation_with(
        &mut self,
        id: &str,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        let value = self
            .automations()
            .into_iter()
            .find_map(|(key, value)| (key == id).then_some(value))
            .ok_or_else(|| CrdtError::InvalidAutomation(format!("no automation '{id}'")))?;
        let automation = self
            .parse_automation(&value)
            .map_err(CrdtError::InvalidAutomation)?;
        if !automation.enabled {
            return Err(CrdtError::InvalidAutomation(format!(
                "automation '{id}' is disabled"
            )));
        }
        if !automation
            .when
            .iter()
            .any(|trigger| matches!(trigger, planrs_automation::Trigger::Schedule(_)))
        {
            return Err(CrdtError::InvalidAutomation(format!(
                "automation '{id}' has no schedule"
            )));
        }
        // What this copy's own writes changed stays theirs.
        self.absorb_local_changes();
        let shown_types = self.shown_block_types(&self.doc.transact());
        let (members, _) = page_list_members(
            &automation,
            &self.read_entries_view(),
            &BTreeMap::new(),
            &shown_types,
        );
        let (stored, previous) =
            self.automation_inputs(&automation, &LocalChanges::default(), [&members, &members])?;
        let inputs = RunInputs {
            stored,
            previous,
            before: members.clone(),
            members,
        };
        Ok(self.run_automation(
            id.to_owned(),
            &automation,
            &planrs_automation::Fired::Schedule,
            &inputs,
            now,
            Some(plugins),
        ))
    }

    /// What a run reads (DR-0066): the document's properties, and the
    /// fields of every block the automation names and of every member its
    /// lists hold or held before the change (an entry moved to another
    /// checklist keeps its fields), as stored, an entry's label as the plain
    /// text it shows (FR-AUTO-040); with each property and field `changes`
    /// touched as it was before.
    #[expect(
        clippy::type_complexity,
        reason = "the two maps a run takes, built in one place"
    )]
    fn automation_inputs(
        &self,
        automation: &planrs_automation::Automation,
        changes: &LocalChanges,
        lists: [&planrs_automation::Members; 2],
    ) -> Result<
        (
            BTreeMap<planrs_automation::Location, Value>,
            BTreeMap<planrs_automation::Location, Option<Value>>,
        ),
        CrdtError,
    > {
        use planrs_automation::Location;
        let mut stored: BTreeMap<Location, Value> = self
            .get_properties()?
            .into_iter()
            .map(|(property, value)| (Location::property(None, property), value))
            .collect();
        let blocks: BTreeSet<String> = automation
            .context
            .values()
            .flat_map(|handle| handle.slots().into_iter().map(|(_, slot)| slot))
            .chain(
                lists
                    .into_iter()
                    .flat_map(BTreeMap::values)
                    .flatten()
                    .flat_map(|member| member.values().cloned()),
            )
            .filter_map(|slot| slot.location().block)
            .collect();
        // The entries whose label is read from the labels root, as
        // `whole_block` reads it (DR-0068 (h)): its field is no longer what
        // a run reads.
        let mut labelled = BTreeSet::new();
        let mut block_types = if blocks.is_empty() && changes.fields.is_empty() {
            std::collections::HashMap::new()
        } else {
            self.shown_block_types(&self.doc.transact())
        };
        for entry in changes.inside.values().flatten() {
            block_types
                .entry(entry.id.clone())
                .or_insert_with(|| entry.block_type.clone());
        }
        if !blocks.is_empty() {
            let txn = self.doc.transact();
            for (key, value) in self.fields.iter(&txn) {
                let (Some((block, field)), yrs::Out::Any(value)) = (split_field_key(key), value)
                else {
                    continue;
                };
                // A field of another kind than its block's type declares
                // is not there (FR-AUTO-091).
                let block_type = block_types.get(block).map(String::as_str);
                if blocks.contains(block)
                    && let Some(value) = any_to_json(value)
                        .ok()
                        .and_then(|value| automation_field_value(block_type, field, value))
                {
                    stored.insert(Location::field(block.to_owned(), field.to_owned()), value);
                }
            }
            for (block, label) in root_labels(&txn) {
                if blocks.contains(&block)
                    && block_types.get(&block).map(String::as_str) == Some("entry")
                {
                    stored.insert(
                        Location::field(block.clone(), LABEL_FIELD.to_owned()),
                        Value::String(label),
                    );
                    labelled.insert(block);
                }
            }
        }
        let mut previous: BTreeMap<Location, Option<Value>> = changes
            .properties
            .iter()
            .map(|(property, before)| (Location::property(None, property.clone()), before.clone()))
            .collect();
        // A label in the labels root changed: what it showed before, plain
        // text already, or, when it had no label there, its field's text.
        for (block, before) in &changes.labels {
            let before = match before {
                Some(text) => Some(Value::String(text.clone())),
                None => changes
                    .fields
                    .get(block)
                    .and_then(|fields| fields.get(LABEL_FIELD))
                    .cloned()
                    .flatten()
                    .and_then(|value| automation_field_value(Some("entry"), LABEL_FIELD, value)),
            };
            previous.insert(
                Location::field(block.clone(), LABEL_FIELD.to_owned()),
                before,
            );
        }
        for (block, fields) in &changes.fields {
            let block_type = block_types.get(block).map(String::as_str);
            for (field, before) in fields {
                // The label's field is not what a run reads of an entry
                // labelled in the root, and a change of the root's label
                // was told above.
                if block_type != Some("row")
                    && is_rich_text_field(field)
                    && (labelled.contains(block) || changes.labels.contains_key(block))
                {
                    continue;
                }
                previous.insert(
                    Location::field(block.clone(), field.clone()),
                    before
                        .clone()
                        .and_then(|value| automation_field_value(block_type, field, value)),
                );
            }
        }
        keep_changed_labels(&stored, &mut previous, &block_types);
        Ok((stored, previous))
    }

    /// Moves the ids its automations stored with rules name by `ids` (each
    /// original's id to its copy's), as a copy of a page holds them
    /// (`FR-AUTO-129`): written as they are, each was sound in its page.
    pub fn rewrite_automation_ids(
        &mut self,
        ids: &BTreeMap<String, String>,
    ) -> Result<bool, CrdtError> {
        let mut moved_any = false;
        for (id, value) in self.automations() {
            let moved = planrs_automation::rewrite_ids(&value, ids);
            if moved == value {
                continue;
            }
            let moved = json_to_any(&moved)?;
            let mut txn = self.doc.transact_mut();
            self.automations.try_update(&mut txn, id.as_str(), moved);
            moved_any = true;
        }
        Ok(moved_any)
    }

    /// Tells this document which page it is, so its automations stored with
    /// rules read their own page's values (DR-0074 package E4a).
    pub fn set_page_id(&mut self, id: &str) {
        self.automation_page = Some(id.to_owned());
    }

    /// The names the app knows the values of its automations by, each
    /// generated name to its current name: every message of a run names
    /// values so (DR-0074 decision 9).
    pub fn set_automation_labels(&mut self, labels: BTreeMap<String, String>) {
        self.automation_labels = labels;
    }

    /// The names a message of `automation` gives its values: the app's,
    /// over what the core knows of them.
    fn labels_for(&self, automation: &planrs_automation::Automation) -> BTreeMap<String, String> {
        let mut labels = planrs_automation::labels_of(automation);
        labels.extend(
            self.automation_labels
                .iter()
                .map(|(name, label)| (name.clone(), label.clone())),
        );
        labels
    }

    /// The handles this document, the page `this`, resolves for the values
    /// an automation of the page `page` names (DR-0074 package E4a), by
    /// their generated names: what a device hands a run beside the write.
    pub fn automation_handles(
        &self,
        value: &Value,
        this: &str,
        page: &str,
    ) -> Result<BTreeMap<String, planrs_automation::Handle>, String> {
        let mut automation = planrs_automation::parse(value)?;
        planrs_automation::resolve(&mut automation, page, &|node| {
            self.automation_lookup(this, page, node)
        });
        Ok(automation.context)
    }

    /// Reads a stored automation (DR-0062): one stored with rules resolved
    /// against this page's values ([`Self::automation_lookup`]).
    pub fn parse_automation(&self, value: &Value) -> Result<planrs_automation::Automation, String> {
        if !planrs_automation::has_rules(value) {
            return planrs_automation::parse(value);
        }
        let mut automation = planrs_automation::parse(value)?;
        // The page its loader declared, never one its nodes name: a copy
        // whose page is not known finds none of its own values, so such an
        // automation is refused and never runs on another page.
        let page = self
            .automation_page
            .clone()
            .or_else(|| self.declared_page().map(str::to_owned))
            .unwrap_or_default();
        planrs_automation::resolve(&mut automation, &page, &|node| {
            self.automation_lookup(&page, &page, node)
        });
        Ok(automation)
    }

    /// Extracts a table's columns from its shown children (`blocks_inside`),
    /// inferring `item_type` for `list` columns from `preferred_row` (if any)
    /// or the first row cell that carries one (`FR-AUTO-223`).
    fn columns_from_inside(
        inside: &[Value],
        preferred_row: Option<&str>,
    ) -> Vec<planrs_automation::TableColumn> {
        let rows: Vec<&serde_json::Map<String, Value>> = inside
            .iter()
            .filter_map(Value::as_object)
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("row"))
            .collect();
        let preferred = preferred_row.and_then(|row_id| {
            rows.iter()
                .copied()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(row_id))
        });
        let cell_item_type = |row: &serde_json::Map<String, Value>, col_id: &str| {
            row.get(col_id)
                .filter(|cell| cell.get("type").and_then(Value::as_str) == Some("list"))
                .and_then(|cell| cell.get("item_type"))
                .and_then(|kind| {
                    serde_json::from_value::<planrs_automation::ValueType>(kind.clone()).ok()
                })
        };
        inside
            .iter()
            .filter_map(Value::as_object)
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("column"))
            .filter_map(|col| {
                let id = col.get("id").and_then(Value::as_str)?.to_owned();
                let name = col
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let col_type = col
                    .get("columnType")
                    .and_then(Value::as_str)
                    .unwrap_or("string");
                let value_type = serde_json::from_value::<planrs_automation::ValueType>(
                    Value::String(col_type.to_owned()),
                )
                .unwrap_or(planrs_automation::ValueType::String);
                let item_type = if value_type == planrs_automation::ValueType::List {
                    preferred
                        .and_then(|row| cell_item_type(row, &id))
                        .or_else(|| rows.iter().find_map(|row| cell_item_type(row, &id)))
                } else {
                    None
                };
                Some(planrs_automation::TableColumn {
                    id,
                    name,
                    value_type,
                    item_type,
                })
            })
            .collect()
    }

    /// What this document, the page `this`, holds of a value node of an
    /// automation of the page `page` (DR-0070 decision 4, DR-0074 package
    /// E4a, DR-0060 stage 3, `FR-AUTO-223`): a property by its id, typed
    /// from what it holds; on the automation's own page also a checklist,
    /// an entry, an entry's field (DR-0066), or a table, a row, or a cell
    /// resolved natively from the page's shown `column` and `row` blocks.
    /// Another page's property on the automation's own page is
    /// [`planrs_automation::Lookup::Unloaded`] (`FR-AUTO-222`); another
    /// page's blocks, entries, rows, or cells are never read here
    /// (`FR-AUTO-044`, [`planrs_automation::Lookup::Gone`]).
    pub fn automation_lookup(
        &self,
        this: &str,
        page: &str,
        value: &planrs_richtext::expression::ValueNode,
    ) -> planrs_automation::Lookup {
        use planrs_automation::Lookup;
        use planrs_richtext::expression::ValueAt;
        if value.doc != this {
            return if this == page
                && !page.is_empty()
                && matches!(value.at, ValueAt::Property { .. })
            {
                Lookup::Unloaded
            } else {
                Lookup::Gone
            };
        }
        let own = this == page;
        match &value.at {
            ValueAt::Property { property } => self
                .properties_by_id()
                .ok()
                .and_then(|properties| properties.into_iter().find(|held| held.id == *property))
                .map_or(Lookup::Gone, |held| {
                    Lookup::Found(planrs_automation::property_handle(
                        &held.name,
                        (!own).then_some(this),
                        &held.value,
                    ))
                }),
            ValueAt::Block { block } if own => {
                let kind = self.shown_block_type(&self.doc.transact(), block);
                match kind.as_deref() {
                    Some("checklist") => Lookup::Found(planrs_automation::checklist_handle(block)),
                    Some("entry") => Lookup::Found(planrs_automation::entry_handle(block)),
                    Some("table") => {
                        let inside = self.blocks_inside(block).unwrap_or_default();
                        let columns = Self::columns_from_inside(&inside, None);
                        Lookup::Found(planrs_automation::table_handle(block, &columns))
                    }
                    _ => Lookup::Gone,
                }
            }
            ValueAt::Field { block, field } if own => {
                let txn = self.doc.transact();
                if self.shown_block_type(&txn, block).as_deref() == Some("entry") {
                    planrs_automation::entry_field_handle(block, field)
                        .map_or(Lookup::Gone, Lookup::Found)
                } else {
                    Lookup::Gone
                }
            }
            ValueAt::Row { block, row } if own => {
                if self
                    .shown_block_type(&self.doc.transact(), block)
                    .as_deref()
                    != Some("table")
                {
                    return Lookup::Gone;
                }
                let inside = self.blocks_inside(block).unwrap_or_default();
                let has_row = inside.iter().any(|child| {
                    page_block_id(child) == Some(row.as_str())
                        && child.get("type").and_then(Value::as_str) == Some("row")
                });
                if !has_row {
                    return Lookup::Gone;
                }
                let columns = Self::columns_from_inside(&inside, Some(row));
                Lookup::Found(planrs_automation::table_row_handle(row, &columns))
            }
            ValueAt::Cell { block, row, column } if own => {
                if self
                    .shown_block_type(&self.doc.transact(), block)
                    .as_deref()
                    != Some("table")
                {
                    return Lookup::Gone;
                }
                let inside = self.blocks_inside(block).unwrap_or_default();
                let has_row = inside.iter().any(|child| {
                    page_block_id(child) == Some(row.as_str())
                        && child.get("type").and_then(Value::as_str) == Some("row")
                });
                if !has_row {
                    return Lookup::Gone;
                }
                let columns = Self::columns_from_inside(&inside, Some(row));
                columns
                    .into_iter()
                    .find(|col| col.id == *column)
                    .map_or(Lookup::Gone, |col| {
                        Lookup::Found(planrs_automation::table_cell_handle(row, &col))
                    })
            }
            ValueAt::Block { .. }
            | ValueAt::Field { .. }
            | ValueAt::Row { .. }
            | ValueAt::Cell { .. } => Lookup::Gone,
        }
    }

    /// Why `automation` cannot read a block of the page it names, or `None`
    /// (FR-AUTO-081, FR-AUTO-090, FR-AUTO-223): a list of the page whose
    /// block the page no longer shows or is neither the checklist nor table
    /// expected, or an entry/row whose block is gone or not inside a
    /// checklist/table of the page. A view only points at a block of another
    /// page: nothing reads or writes through it.
    fn misnamed_block(&self, automation: &planrs_automation::Automation) -> Option<String> {
        use planrs_automation::Handle;
        // A variable of one stored with WHEN, IF, and THEN is named as
        // written; a value of one with rules by its label.
        let labels = if automation.rules.is_empty() {
            BTreeMap::new()
        } else {
            self.labels_for(automation)
        };
        let label = |variable: &str, handle: &Handle| {
            handle
                .label()
                .or_else(|| labels.get(variable).map(String::as_str))
                .unwrap_or(variable)
                .to_owned()
        };
        let shown_types = self.shown_block_types(&self.doc.transact());
        for (variable, handle) in &automation.context {
            let Handle::List {
                block,
                in_page: true,
                ..
            } = handle
            else {
                continue;
            };
            let is_table = handle.source_kind() == Some("table");
            let expected = if is_table { "table" } else { "checklist" };
            match shown_types.get(block.trim()).map(String::as_str) {
                Some(kind) if kind == expected => {}
                None => {
                    let list = label(variable, handle);
                    return Some(format!("its list ‘{list}’ is no longer on this page"));
                }
                Some(_) => {
                    let list = label(variable, handle);
                    return Some(format!(
                        "its list ‘{list}’ names no {expected} of this page"
                    ));
                }
            }
        }
        let entries: Vec<(&str, &Handle, bool, String)> = automation
            .context
            .iter()
            .flat_map(|(variable, handle)| {
                let row_handle = matches!(handle.source_kind(), Some("row" | "cell"));
                handle.slots().into_iter().filter_map(move |(_, slot)| {
                    let is_row = row_handle || slot.is_typed_cell();
                    slot.location()
                        .block
                        .map(|block| (variable.as_str(), handle, is_row, block))
                })
            })
            .collect();
        if entries.is_empty() {
            return None;
        }
        let view = self.read_entries_view();
        let in_checklists: BTreeSet<&str> = view
            .iter()
            .filter(|(parent, _)| {
                shown_types.get(parent.as_str()).map(String::as_str) == Some("checklist")
            })
            .flat_map(|(_, entries)| {
                entries
                    .iter()
                    .filter(|entry| entry.block_type == "entry")
                    .map(|entry| entry.id.as_str())
            })
            .collect();
        let in_tables: BTreeSet<&str> = view
            .iter()
            .filter(|(parent, _)| {
                shown_types.get(parent.as_str()).map(String::as_str) == Some("table")
            })
            .flat_map(|(_, entries)| {
                entries
                    .iter()
                    .filter(|entry| entry.block_type == "row")
                    .map(|entry| entry.id.as_str())
            })
            .collect();
        let (variable, handle, is_row, block) =
            entries.into_iter().find(|(_, _, is_row, block)| {
                if *is_row {
                    !in_tables.contains(block.as_str())
                } else {
                    !in_checklists.contains(block.as_str())
                }
            })?;
        let entry = label(variable, handle);
        Some(if !shown_types.contains_key(&block) {
            if is_row {
                format!("its row ‘{entry}’ is no longer on this page")
            } else {
                format!("its entry ‘{entry}’ is no longer on this page")
            }
        } else if is_row {
            format!("its row ‘{entry}’ names no row of a table of this page")
        } else {
            format!("its entry ‘{entry}’ names no entry of a checklist of this page")
        })
    }

    /// Runs `automation` and writes what it returns in one transaction; a
    /// write that cannot be made writes nothing of the run. A list or an
    /// entry naming a block that is not the page's own checklist or entry
    /// (gone, a view, or a block of another type) fails it (FR-AUTO-081,
    /// FR-AUTO-090).
    ///
    /// `plugins` holds the catalog and the answers of a scheduled run on
    /// the server (DR-0073); a device's run has none, and fails at a plugin
    /// call, as only the server makes one.
    fn run_automation(
        &mut self,
        id: String,
        automation: &planrs_automation::Automation,
        fired: &planrs_automation::Fired,
        inputs: &RunInputs,
        now: i64,
        plugins: Option<planrs_automation::Answers<'_>>,
    ) -> AutomationRun {
        let name = automation.name.trim().to_owned();
        let failed = |message: String| AutomationResult::Failed { message };
        if let Some(message) = self.misnamed_block(automation) {
            return AutomationRun {
                automation: id,
                name,
                result: failed(message),
            };
        }
        // NFR-AUTO-002: a panic computing it is a failed run; nothing was
        // written yet, so the document is as it was.
        let catalog = planrs_automation::plugins::catalog();
        let none = planrs_automation::plugins::PluginAnswers::new();
        let scheduled = plugins.is_some();
        let plugins = plugins.unwrap_or(planrs_automation::Answers {
            catalog: &catalog,
            answers: &none,
        });
        let outcome = planrs_automation::contained(|| {
            planrs_automation::run_answered(
                automation,
                &inputs.stored,
                &inputs.previous,
                &inputs.members,
                &inputs.before,
                fired,
                now,
                plugins,
            )
        })
        .and_then(|outcome| {
            outcome.map_err(|failure| {
                // Values named as the page names them, never by their ids
                // (DR-0074 decision 9).
                let labels = self.labels_for(automation);
                planrs_automation::Failure {
                    problems: planrs_automation::labelled_problems(failure.problems, &labels),
                }
                .to_string()
            })
        });
        let result = match outcome {
            Err(message) => failed(message),
            Ok(planrs_automation::Round::Needs { call, part }) if scheduled => {
                AutomationResult::NeedsCall { call, part }
            }
            Ok(planrs_automation::Round::Needs { call, .. }) => failed(format!(
                "{}: a plugin is called only by the server, on a schedule",
                call.name()
            )),
            Ok(planrs_automation::Round::Done {
                outcome: planrs_automation::Outcome::Skipped { condition },
                made,
            }) => AutomationResult::Skipped { condition, made },
            Ok(planrs_automation::Round::Done {
                outcome: planrs_automation::Outcome::Ran { writes },
                made,
            }) => match self.write_automation_properties(&writes, now) {
                Ok(written) => AutomationResult::Ran {
                    changed: written
                        .into_iter()
                        .filter_map(|index| writes.get(index))
                        .map(|write| written_label(automation, &inputs.members, write))
                        .collect(),
                    made,
                },
                Err(error) => failed(error.to_string()),
            },
            // DR-0071 decision 5 (FR-AUTO-202): by rule, the writes made
            // all together.
            Ok(planrs_automation::Round::Done {
                outcome: planrs_automation::Outcome::Rules { rules, writes },
                made,
            }) => match self.write_automation_properties(&writes, now) {
                Ok(written) => {
                    // Each value named as the app names it (DR-0074
                    // decision 9).
                    let labels = self.labels_for(automation);
                    AutomationResult::Rules {
                        rules,
                        changed: written
                            .into_iter()
                            .filter_map(|index| writes.get(index))
                            .map(|write| {
                                planrs_automation::dsl::document::labelled(
                                    &written_label(automation, &inputs.members, write),
                                    &labels,
                                )
                            })
                            .collect(),
                        made,
                    }
                }
                Err(error) => failed(error.to_string()),
            },
        };
        AutomationRun {
            automation: id,
            name,
            result,
        }
    }

    /// Writes what an automation run returned for this document, all or
    /// nothing, in one transaction, and returns the index of each write
    /// that changed a value (FR-AUTO-084). Every write is checked first: one
    /// that names another document, or a document and a block, a field of
    /// a block the document does not show, a field its block's type does
    /// not have or a value not of the field's kind, or that removes a
    /// field, writes nothing. An entry's label is written as the plain text
    /// given, escaped, in place of its formatting; text it already shows
    /// writes nothing (FR-AUTO-040). The writes run no automation
    /// (FR-AUTO-013). On a page read by id, a property's name is resolved
    /// to the oldest property carrying it, which is set or removed, or, for
    /// a value, created, `now` its creation time (DR-0068 (l)).
    /// Allocates a fresh `UUIDv7` block id that is neither in `page_blocks` nor
    /// already reserved in `used`, without panicking if randomness fails
    /// (`FR-AUTO-238`).
    fn next_entry_id(
        &self,
        txn: &yrs::Transaction<'_>,
        now: i64,
        used: &mut std::collections::HashSet<String>,
    ) -> Result<String, CrdtError> {
        let millis = u64::try_from(now.max(0)).unwrap_or(0);
        for _ in 0..8 {
            let mut rand_bytes = [0u8; 10];
            getrandom::getrandom(&mut rand_bytes).map_err(|_| {
                CrdtError::InvalidAutomation("could not allocate a checklist entry id".to_owned())
            })?;
            let id = uuid::Builder::from_unix_timestamp_millis(millis, &rand_bytes)
                .into_uuid()
                .to_string();
            if !self.page_blocks.contains_key(txn, &id) && used.insert(id.clone()) {
                return Ok(id);
            }
        }
        Err(CrdtError::InvalidAutomation(
            "could not allocate a checklist entry id".to_owned(),
        ))
    }

    pub fn write_automation_properties(
        &mut self,
        writes: &[planrs_automation::Write],
        now: i64,
    ) -> Result<Vec<usize>, CrdtError> {
        struct EntryUpdate {
            id: String,
            checked: bool,
            label: Option<String>,
        }
        enum Planned<'a> {
            Property(&'a str, Option<Any>),
            ById(property_ids::WriteById, Option<Any>),
            Field(String, Any),
            RemoveField(String),
            /// Plain text over an entry's label in the labels root: the
            /// entry's id and the text.
            Label(String, String),
            /// A new checklist entry appended inside a shown checklist block
            /// (`FR-AUTO-238`).
            AppendEntry {
                parent: String,
                block: BlockWrite,
            },
            /// Full entry list replacement inside a shown checklist block
            /// (`FR-AUTO-248`).
            ReplaceChecklist {
                parent: String,
                updates: Vec<EntryUpdate>,
                appends: Vec<BlockWrite>,
                removals: Vec<String>,
            },
            Unchanged,
        }
        let refused = |message: String| CrdtError::InvalidAutomation(message);
        let parse_entry = |val: &Value| -> Result<(String, bool), CrdtError> {
            let Value::Object(map) = val else {
                return Err(refused(
                    "a checklist entry write needs an object ({ label, checked })".into(),
                ));
            };
            let mut label = String::new();
            let mut checked = false;
            for (key, field_val) in map {
                match key.as_str() {
                    "label" => match field_val {
                        Value::String(text) => label.clone_from(text),
                        Value::Null => {}
                        _ => {
                            return Err(refused("a checklist entry's 'label' must be text".into()));
                        }
                    },
                    "checked" => match field_val {
                        Value::Bool(tick) => checked = *tick,
                        Value::Null => {}
                        _ => {
                            return Err(refused(
                                "a checklist entry's 'checked' must be true or false".into(),
                            ));
                        }
                    },
                    other => {
                        return Err(refused(format!(
                            "'{other}' is no field of a checklist entry"
                        )));
                    }
                }
            }
            Ok((label, checked))
        };
        let mut planned = Vec::with_capacity(writes.len());
        let mut allocated_entries = std::collections::HashSet::new();
        let mut checklist_entries: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        let mut mutated_entry_labels = std::collections::HashSet::new();
        let by_id = self.reads_properties_by_id();
        // What the run's earlier writes create and remove, so a later write
        // of a name lands where they left it.
        let mut run = property_ids::ByIdRun::default();
        {
            let txn = self.doc.transact();
            let shown_types = if writes.iter().any(|write| write.block.is_some()) {
                self.shown_block_types(&txn)
            } else {
                std::collections::HashMap::new()
            };
            let mut cached_shown: Option<ShownBlocks> = None;
            let mut row_tables = None;
            for write in writes {
                let name = write.property.trim();
                match (&write.document, &write.block) {
                    (Some(_), Some(_)) => {
                        return Err(refused(format!(
                            "the write of '{name}' names a document and a block"
                        )));
                    }
                    (Some(_), None) => {
                        return Err(refused(
                            "a write of another document's value reached this one".into(),
                        ));
                    }
                    (None, Some(block)) => {
                        let Some(block_type) = shown_types.get(block.as_str()).map(String::as_str)
                        else {
                            return Err(refused(format!(
                                "'{name}' is a field of a block the page no longer shows"
                            )));
                        };
                        if write.append_entry && write.replace_checklist {
                            return Err(refused(
                                "a checklist write cannot both append and replace".into(),
                            ));
                        }
                        if write.append_entry {
                            if block_type != "checklist" {
                                return Err(refused(format!(
                                    "'{block}' is not a checklist of this page"
                                )));
                            }
                            let Some(val) = &write.value else {
                                return Err(refused(
                                    "a checklist entry write needs an object ({ label, checked })"
                                        .into(),
                                ));
                            };
                            let (label, checked) = parse_entry(val)?;
                            let entry_id = self.next_entry_id(&txn, now, &mut allocated_entries)?;
                            let entry_json = serde_json::json!({
                                "id": entry_id,
                                "type": "entry",
                                "checked": checked,
                                "label": label,
                                "indent": 0,
                            });
                            let block_write = Self::stored_page_block(&entry_json)?;
                            if let Some(entries) = checklist_entries.get_mut(block.as_str()) {
                                entries.push(entry_id.clone());
                            }
                            mutated_entry_labels.insert(entry_id);
                            planned.push(Planned::AppendEntry {
                                parent: block.clone(),
                                block: block_write,
                            });
                            continue;
                        }
                        if write.replace_checklist {
                            if block_type != "checklist" {
                                return Err(refused(format!(
                                    "'{block}' is not a checklist of this page"
                                )));
                            }
                            let raw_items: &[Value] = match &write.value {
                                Some(Value::Array(items)) => items.as_slice(),
                                None | Some(Value::Null) => &[],
                                _ => {
                                    return Err(refused(
                                        "a checklist replacement needs a list of entries ({ label, checked })"
                                            .into(),
                                    ));
                                }
                            };
                            if raw_items.len() > planrs_automation::MAX_MEMBERS {
                                return Err(refused(format!(
                                    "a checklist cannot hold more than {} entries",
                                    planrs_automation::MAX_MEMBERS
                                )));
                            }
                            let mut parsed = Vec::with_capacity(raw_items.len());
                            for item in raw_items {
                                parsed.push(parse_entry(item)?);
                            }
                            let existing =
                                checklist_entries.entry(block.clone()).or_insert_with(|| {
                                    let shown =
                                        cached_shown.get_or_insert_with(|| self.shown_blocks(&txn));
                                    shown
                                        .blocks
                                        .iter()
                                        .filter_map(|(_, blk)| {
                                            let id = page_block_id(blk)?;
                                            let kind = blk.get("type").and_then(Value::as_str)?;
                                            (kind == "entry"
                                                && shown.parents.get(id).map(String::as_str)
                                                    == Some(block.as_str()))
                                            .then(|| id.to_owned())
                                        })
                                        .collect()
                                });
                            let keep = existing.len().min(parsed.len());
                            let mut updates = Vec::with_capacity(keep);
                            let mut next_ids = Vec::with_capacity(parsed.len());
                            for (existing_id, (label, checked)) in
                                existing.iter().zip(parsed.iter())
                            {
                                let label_write = if mutated_entry_labels.contains(existing_id) {
                                    Some(label.clone())
                                } else if labels_in_root() {
                                    if self.planned_label_unchanged(&txn, existing_id, label)? {
                                        None
                                    } else {
                                        Some(label.clone())
                                    }
                                } else {
                                    let shown_label = match self
                                        .fields
                                        .get(&txn, &field_key(existing_id, LABEL_FIELD))
                                    {
                                        Some(yrs::Out::Any(Any::String(html))) => {
                                            Some(rich_text_to_plain(&html))
                                        }
                                        _ => None,
                                    };
                                    if shown_label.as_deref() == Some(label.as_str()) {
                                        None
                                    } else {
                                        Some(label.clone())
                                    }
                                };
                                if label_write.is_some() {
                                    mutated_entry_labels.insert(existing_id.clone());
                                }
                                updates.push(EntryUpdate {
                                    id: existing_id.clone(),
                                    checked: *checked,
                                    label: label_write,
                                });
                                next_ids.push(existing_id.clone());
                            }
                            let mut appends = Vec::with_capacity(parsed.len().saturating_sub(keep));
                            for (label, checked) in parsed.iter().skip(keep) {
                                let entry_id =
                                    self.next_entry_id(&txn, now, &mut allocated_entries)?;
                                let entry_json = serde_json::json!({
                                    "id": entry_id,
                                    "type": "entry",
                                    "checked": checked,
                                    "label": label,
                                    "indent": 0,
                                });
                                let block_write = Self::stored_page_block(&entry_json)?;
                                mutated_entry_labels.insert(entry_id.clone());
                                next_ids.push(entry_id);
                                appends.push(block_write);
                            }
                            let removals: Vec<String> =
                                existing.iter().skip(keep).cloned().collect();
                            *existing = next_ids;
                            planned.push(Planned::ReplaceChecklist {
                                parent: block.clone(),
                                updates,
                                appends,
                                removals,
                            });
                            continue;
                        }
                        if block_type == "row" {
                            // FR-AUTO-224: verify the row lies inside a shown
                            // table and `name` is a shown column inside that
                            // same table; allow clearing via `None`/`null`.
                            let (parents, table_columns) = row_tables.get_or_insert_with(|| {
                                let ids: std::collections::HashSet<&str> =
                                    shown_types.keys().map(String::as_str).collect();
                                let parents = self.shown_block_parents(&txn, &ids);
                                let mut columns: std::collections::HashMap<
                                    String,
                                    std::collections::HashSet<String>,
                                > = std::collections::HashMap::new();
                                for (child, parent) in &parents {
                                    if shown_types.get(child.as_str()).map(String::as_str)
                                        == Some("column")
                                        && shown_types.get(parent.as_str()).map(String::as_str)
                                            == Some("table")
                                    {
                                        columns
                                            .entry(parent.clone())
                                            .or_default()
                                            .insert(child.clone());
                                    }
                                }
                                (parents, columns)
                            });
                            let Some(table_id) = parents.get(block.as_str()).filter(|parent| {
                                shown_types.get(parent.as_str()).map(String::as_str)
                                    == Some("table")
                            }) else {
                                return Err(refused(format!(
                                    "'{name}' is a field of a row not in a table of this page"
                                )));
                            };
                            let has_column = table_columns
                                .get(table_id.as_str())
                                .is_some_and(|columns| columns.contains(name));
                            if !has_column {
                                return Err(refused(format!(
                                    "'{name}' is no column of this row's table"
                                )));
                            }
                            match &write.value {
                                None => {
                                    planned.push(Planned::RemoveField(field_key(block, name)));
                                }
                                Some(value) => match field_write(name, value)? {
                                    (field, Some(any)) => {
                                        planned.push(Planned::Field(field_key(block, &field), any));
                                    }
                                    (field, None) => {
                                        planned
                                            .push(Planned::RemoveField(field_key(block, &field)));
                                    }
                                },
                            }
                            continue;
                        }
                        let Some(value) = &write.value else {
                            return Err(refused(format!(
                                "'{name}' is a field of a block, which is set, never removed"
                            )));
                        };
                        let rich = match value {
                            Value::String(text)
                                if block_type == "entry"
                                    && is_rich_text_field(name)
                                    && labels_in_root() =>
                            {
                                if self.planned_label_unchanged(&txn, block, text)? {
                                    planned.push(Planned::Unchanged);
                                } else {
                                    planned.push(Planned::Label(block.clone(), text.clone()));
                                }
                                continue;
                            }
                            Value::String(text)
                                if block_type == "entry" && is_rich_text_field(name) =>
                            {
                                let shown = match self.fields.get(&txn, &field_key(block, name)) {
                                    Some(yrs::Out::Any(Any::String(html))) => {
                                        Some(rich_text_to_plain(&html))
                                    }
                                    _ => None,
                                };
                                if shown.as_deref() == Some(text.as_str()) {
                                    planned.push(Planned::Unchanged);
                                    continue;
                                }
                                Some(Value::String(plain_to_rich_text(text)))
                            }
                            _ => None,
                        };
                        let value = rich.as_ref().unwrap_or(value);
                        // The kind the block's type declares is the
                        // automation's to keep (FR-AUTO-084); the document
                        // takes any (FR-COLLAB-038).
                        let Some(kind) = field_kind(block_type, name) else {
                            return Err(CrdtError::InvalidSnapshot(format!(
                                "'{name}' is no field of a block of type '{block_type}'"
                            )));
                        };
                        if !kind.accepts(value) {
                            return Err(CrdtError::InvalidSnapshot(format!(
                                "the field '{name}' of a block of type '{block_type}' must be {}",
                                kind.name()
                            )));
                        }
                        let (field, Some(value)) = field_write(name, value)? else {
                            return Err(refused(format!(
                                "'{name}' is a field of a block, which is set, never removed"
                            )));
                        };
                        planned.push(Planned::Field(field_key(block, &field), value));
                    }
                    (None, None) => {
                        if write.append_entry || write.replace_checklist {
                            return Err(refused(
                                "a checklist entry write needs a checklist block".into(),
                            ));
                        }
                        // On a page read by id a name is trimmed as a
                        // property's name is, the system keys' included
                        // (DR-0068 (l)).
                        let name = if by_id {
                            trim_property_name(&write.property)
                        } else {
                            name
                        };
                        if name.is_empty() {
                            return Err(CrdtError::EmptyName("property name"));
                        }
                        if STRUCTURAL_PROPERTY_KEYS.contains(&name) {
                            return Err(CrdtError::StructuralProperty(name.to_string()));
                        }
                        let value = write.value.as_ref().map(json_to_any).transpose()?;
                        if let Some(value) = &value {
                            check_js_integers(value, &format!("property '{name}'"))?;
                        }
                        if by_id && !PAGE_KEYS_BY_NAME.contains(&name) {
                            let write =
                                self.plan_write_by_id(&txn, name, value.is_none(), &mut run, now)?;
                            planned.push(Planned::ById(write, value));
                        } else {
                            planned.push(Planned::Property(name, value));
                        }
                    }
                }
            }
        }
        // What this copy's own writes changed before stays theirs; what the
        // automation writes is forgotten below.
        self.absorb_local_changes();
        // A label written through the bridge is written as `apply_update`
        // applies an update: an error or a panic discards the whole run's
        // write. With none, the run writes in a plain transaction.
        let guarded = planned.iter().any(|planned| {
            matches!(
                planned,
                Planned::Label(..) | Planned::AppendEntry { .. } | Planned::ReplaceChecklist { .. }
            )
        });
        let write = |txn: &mut yrs::TransactionMut<'_>| {
            let mut changed = Vec::new();
            for (index, planned) in planned.into_iter().enumerate() {
                let wrote = match planned {
                    Planned::Property(name, Some(value)) => {
                        self.properties.try_update(txn, name, value)
                    }
                    Planned::Property(name, None) => self.properties.remove(txn, name).is_some(),
                    Planned::ById(write, value) => self.write_by_id(txn, write, value),
                    Planned::Field(key, value) => self.fields.try_update(txn, key, value),
                    Planned::RemoveField(key) => self.fields.remove(txn, &key).is_some(),
                    Planned::Label(block, text) => {
                        write_label_plain(txn, &block, &text)?;
                        // The label lives in one place (FR-CHECK-081).
                        self.fields.remove(txn, &field_key(&block, LABEL_FIELD));
                        true
                    }
                    Planned::AppendEntry { parent, block } => {
                        let id = block.id.clone();
                        self.write_parent(txn, &id, Some(&parent));
                        self.write_block(txn, block, None)?;
                        true
                    }
                    Planned::ReplaceChecklist {
                        parent,
                        updates,
                        appends,
                        removals,
                    } => {
                        let mut any = false;
                        for update in updates {
                            if self.fields.try_update(
                                txn,
                                field_key(&update.id, "checked"),
                                Any::Bool(update.checked),
                            ) {
                                any = true;
                            }
                            if let Some(text) = update.label {
                                if labels_in_root() {
                                    write_label_plain(txn, &update.id, &text)?;
                                    self.fields.remove(txn, &field_key(&update.id, LABEL_FIELD));
                                    any = true;
                                } else if self.fields.try_update(
                                    txn,
                                    field_key(&update.id, LABEL_FIELD),
                                    Any::String(plain_to_rich_text(&text).into()),
                                ) {
                                    any = true;
                                }
                            }
                        }
                        for block in appends {
                            let id = block.id.clone();
                            self.write_parent(txn, &id, Some(&parent));
                            self.write_block(txn, block, None)?;
                            any = true;
                        }
                        if !removals.is_empty() && self.remove_in(txn, &removals) > 0 {
                            any = true;
                        }
                        any
                    }
                    Planned::Unchanged => false,
                };
                if wrote {
                    changed.push(index);
                }
            }
            Ok::<_, rich_text_bridge::WriteError>(changed)
        };
        let changed = if guarded {
            let backup = self.write_backup();
            let mut txn = std::mem::ManuallyDrop::new(self.doc.transact_mut());
            let written =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| write(&mut txn)));
            if let Ok(Ok(changed)) = written {
                drop(std::mem::ManuallyDrop::into_inner(txn));
                changed
            } else {
                std::mem::forget(std::mem::ManuallyDrop::into_inner(txn));
                self.discard_failed_write(backup);
                return Err(refused("an entry's label could not be written".to_owned()));
            }
        } else {
            let mut txn = self.doc.transact_mut();
            write(&mut txn).map_err(|_| refused("an entry's label could not be written".into()))?
        };
        self.forget_tracked();
        Ok(changed)
    }

    /// Whether an automation's plain `text` is what the label of the entry
    /// `block` already shows, so writing it writes nothing (FR-AUTO-040):
    /// its label in the labels root, or, when it has none there, its field
    /// read as today. A label holding what the format does not list is
    /// refused before anything is written (FR-CHECK-083).
    fn planned_label_unchanged<T: ReadTxn>(
        &self,
        txn: &T,
        block: &str,
        text: &str,
    ) -> Result<bool, CrdtError> {
        let shown = match label_element(txn, block) {
            Some(label) => match label_doc(txn, &label) {
                Some(doc) => rich_text_bridge::read(
                    txn,
                    &rich_text_bridge::Unit::element(&doc),
                    planrs_richtext::Embeds::Refuse,
                )
                .map(|nodes| planrs_richtext::plain_text(&nodes))
                .map_err(|_| {
                    CrdtError::InvalidAutomation(format!(
                        "the label of '{block}' holds what the format does not list"
                    ))
                })?,
                None => String::new(),
            },
            None => match self.fields.get(txn, &field_key(block, LABEL_FIELD)) {
                Some(yrs::Out::Any(Any::String(html))) => rich_text_to_plain(&html),
                _ => return Ok(false),
            },
        };
        Ok(shown == text)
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
        not(target_arch = "wasm32"),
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

    /// The document's shape, decoded from Yrs only when the `shape` root
    /// changed since it was last read.
    fn shape_snapshot(&self) -> Result<Option<ObjectShape>, CrdtError> {
        let mut cached = lock(&self.shape_cache);
        if self.shape_stale.swap(false, Ordering::Relaxed) {
            match self.read_shape() {
                Ok(shape) => *cached = shape,
                Err(error) => {
                    self.shape_stale.store(true, Ordering::Relaxed);
                    return Err(error);
                }
            }
        }
        Ok(cached.clone())
    }

    fn read_shape(&self) -> Result<Option<ObjectShape>, CrdtError> {
        let txn = self.doc.transact();
        self.shape
            .get(&txn, SHAPE_DEFINITION)
            .map(|value| any_to_json(value.to_json(&txn)))
            .transpose()?
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| CrdtError::InvalidSnapshot(error.to_string()))
    }

    pub fn section_type(&self, section: &str) -> Result<SectionType, CrdtError> {
        let shape = self
            .shape_snapshot()?
            .ok_or_else(|| CrdtError::UnknownShape("document".to_string()))?;
        shape
            .sections
            .get(section)
            .cloned()
            .ok_or_else(|| CrdtError::UnknownSection {
                shape: shape.name,
                section: section.to_string(),
            })
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.snapshot", skip_all)
    )]
    pub fn snapshot(&self) -> Result<CrdtSnapshot, CrdtError> {
        self.read_snapshot(false)
    }

    /// The snapshot of an update's result, refused when the `shape`,
    /// `sections` or `properties` root holds an integer no JavaScript
    /// number holds exactly (NFR-RELIABILITY-020). A stored document is
    /// not refused for one when it is loaded.
    fn checked_snapshot(&self) -> Result<CrdtSnapshot, CrdtError> {
        self.read_snapshot(true)
    }

    fn read_snapshot(&self, check_integers: bool) -> Result<CrdtSnapshot, CrdtError> {
        let shape = self.shape_snapshot()?;
        // A page read by id gives the projection and its properties by id
        // (DR-0068 (l)); what is checked below is the stored map, whose
        // system keys the projection keeps under their names.
        let by_id = self
            .reads_properties_by_id()
            .then(|| Ok::<_, CrdtError>((self.project_by_name()?, self.properties_by_id()?)))
            .transpose()?;
        let txn = self.doc.transact();
        // Maps hold plain values: a shared type is never an entry (DR-0058).
        // Read entry by entry, so nothing is serialized by recursion first.
        for (map, what) in [
            (&self.shape, "the shape"),
            (&self.sections, "a section"),
            (&self.properties, "a property"),
            (&self.page_blocks, "a page block"),
            (&self.block_parents, "a block's parent"),
            (&self.fields, "a block's field"),
        ] {
            if map
                .iter(&txn)
                .any(|(_, value)| !matches!(value, yrs::Out::Any(_)))
            {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "{what} must be a plain value, not a shared type"
                )));
            }
        }
        let sections_any = self.sections.to_json(&txn);
        let properties_any = self.properties.to_json(&txn);
        if check_integers {
            check_js_integers(&self.shape.to_json(&txn), "the shape")?;
            check_js_integers(&sections_any, "a section")?;
            check_js_integers(&properties_any, "a property")?;
            self.check_blocks_and_fields(&txn)?;
        }
        let sections_value = any_to_json(sections_any)?;
        let sections = serde_json::from_value(sections_value)
            .map_err(|error| CrdtError::InvalidSnapshot(error.to_string()))?;
        let properties_value = any_to_json(properties_any)?;
        let stored = properties_value
            .as_object()
            .cloned()
            .ok_or_else(|| CrdtError::InvalidSnapshot("properties must be a map".to_string()))?;
        let (properties, properties_by_id) = by_id.unwrap_or((stored, Vec::new()));
        let ShownBlocks {
            blocks: shown,
            parents,
        } = self.shown_blocks(&txn);
        let fields = self.stored_fields(&txn);
        let labels = root_labels(&txn);
        let mut blocks = Vec::new();
        let mut inside: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for (_, block) in &shown {
            let id = page_block_id(block).unwrap_or_default();
            let parent = parents.get(id);
            let whole = whole_block(block, fields.get(id), labels.get(id), parent);
            match parent {
                Some(parent) => inside.entry(parent.clone()).or_default().push(whole),
                None => blocks.push(whole),
            }
        }
        Ok(CrdtSnapshot {
            shape,
            sections,
            properties,
            properties_by_id,
            blocks,
            parents,
            inside,
        })
    }

    /// Refuses what a document's blocks and fields may not hold
    /// (FR-COLLAB-038): a block whose id holds `|`, a field's key that
    /// names no block and field (`<block>|<name>`), a field's value larger
    /// than [`MAX_FIELD_BYTES`] or holding an integer no JavaScript number
    /// holds exactly, and more than [`MAX_BLOCK_FIELDS`] fields of one
    /// block. Read when an update changed the document's structure; a
    /// stored document is not refused for it when it is loaded.
    fn check_blocks_and_fields<T: ReadTxn>(&self, txn: &T) -> Result<(), CrdtError> {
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

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.validate", skip_all)
    )]
    pub fn validate(&self) -> Result<(), CrdtError> {
        self.snapshot()?.validate()
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.encode_state", skip_all)
    )]
    pub fn encode_state(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    /// The clock the document's items of a client end at, zero when it
    /// holds none. The state vector is read on the first call only.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn held_clocks(&self) -> impl Fn(u64) -> u32 + '_ {
        let held = std::cell::OnceCell::new();
        move |client| {
            held.get_or_init(|| self.doc.transact().state_vector())
                .get(&yrs::block::ClientID::new(client))
        }
    }

    /// The CRDT client this copy's own edits are made under.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn client_id(&self) -> u64 {
        self.doc.client_id().get()
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.state_vector", skip_all)
    )]
    pub fn state_vector(&self) -> StateVector {
        self.doc.transact().state_vector()
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.encode_state_since", skip_all)
    )]
    pub fn encode_state_since(&self, state_vector: &StateVector) -> Vec<u8> {
        self.doc.transact().encode_state_as_update_v1(state_vector)
    }

    /// What the document holds beyond `known`, for a reader that holds the
    /// rest (`FR-COLLAB-023`). `None` when the reader is to get the whole
    /// state instead: `known` names nothing of this document, so the rest
    /// is all of it, or it names clocks this document lacks, so the reader
    /// holds something that was never stored here and a difference would
    /// leave it there unnoticed.
    #[cfg(not(target_arch = "wasm32"))]
    #[tracing::instrument(name = "crdt.encode_rest", skip_all)]
    pub(crate) fn encode_rest(&self, known: &StateVector) -> Option<Vec<u8>> {
        let txn = self.doc.transact();
        let held = txn.state_vector();
        let mut shared = false;
        for (client, clock) in known.iter() {
            let ours = held.get(client);
            if *clock > ours {
                return None;
            }
            shared |= *clock > 0 && ours > 0;
        }
        shared.then(|| txn.encode_state_as_update_v1(known))
    }

    /// The sections changed since this was last asked.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn take_section_changes(&self) -> Vec<String> {
        std::mem::take(&mut *lock(&self.section_changes))
            .into_iter()
            .collect()
    }

    /// Whether the register of what the document depends on changed since
    /// this was last asked.
    #[cfg(not(target_arch = "wasm32"))]
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "read by the subscription controller once it follows registers (DR-0060)"
        )
    )]
    pub(crate) fn take_references_changed(&self) -> bool {
        self.references_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether the register of the members the document tags changed since
    /// this was last asked. The server projects the register when it did
    /// (FR-COLLAB-031, DR-0061).
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn take_mentions_changed(&self) -> bool {
        self.mentions_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether the document's automations changed since this was last
    /// asked. The server projects the scheduled ones when they did
    /// (FR-AUTO-021, DR-0062).
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn take_automations_changed(&self) -> bool {
        self.automations_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether anything below the `properties` root changed since this was
    /// last asked, a value nested in a property included, or the names
    /// root (DR-0068 (l)).
    pub(crate) fn take_properties_changed(&self) -> bool {
        self.properties_changed.swap(false, Ordering::Relaxed)
    }

    /// Refuses, before anything is applied, an update that skips changes
    /// this document does not have (FR-COLLAB-021): its items start past a
    /// client's clock or leave a gap in it, or it deletes items beyond what
    /// the document and the update itself hold. An item whose origin is
    /// another client's missing item only shows once applied.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn check_update(&self, update: &ClientUpdate) -> Result<(), CrdtError> {
        self.check_type_places(&update.type_anchors)?;
        let known = self.state_vector();
        // A client's clock once the update's items are integrated. Items
        // and garbage-collected ranges count; skipped ranges do not.
        let mut reached: BTreeMap<u64, u32> = BTreeMap::new();
        for (client, ranges) in update.insertions(true).iter() {
            let mut ranges = ranges.iter().cloned().collect::<Vec<_>>();
            ranges.sort_unstable_by_key(|range| range.start);
            let mut clock = known.get(client);
            for range in ranges {
                if range.start > clock {
                    return Err(CrdtError::MissingPredecessors);
                }
                clock = clock.max(range.end);
            }
            reached.insert(client.get(), clock);
        }
        for (client, ranges) in update.delete_set().iter() {
            let clock = reached
                .get(&client.get())
                .copied()
                .unwrap_or_else(|| known.get(client));
            if ranges.iter().any(|range| range.end > clock) {
                return Err(CrdtError::MissingPredecessors);
            }
        }
        Ok(())
    }

    /// Refuses an update that places a shared type next to an item of a
    /// root of plain values, where it would become an entry of that root
    /// (NFR-RELIABILITY-025). Such an item names no root: only the document
    /// tells where the item beside it lies. Shared types lie in rich text
    /// only, so an item that lies in a type lies in rich text.
    #[cfg(not(target_arch = "wasm32"))]
    fn check_type_places(&self, anchors: &[update_skim::Id]) -> Result<(), CrdtError> {
        if anchors.is_empty() {
            return Ok(());
        }
        let txn = self.doc.transact();
        for &(client, clock) in anchors {
            let beside = yrs::ID::new(yrs::block::ClientID::new(client), clock);
            // No place: the item is missing, which is refused as such, or
            // was collected, and what is placed next to it is dropped.
            let Some(place) = yrs::StickyIndex::from_id(beside, yrs::Assoc::After).get_offset(&txn)
            else {
                continue;
            };
            if let yrs::branch::BranchID::Root(name) = place.branch.id()
                && !update_skim::is_text_root(&name)
            {
                return Err(CrdtError::InvalidUpdate(
                    "a shared type is placed in a root of plain values".to_string(),
                ));
            }
        }
        Ok(())
    }

    /// How many roots the document has.
    #[cfg(not(target_arch = "wasm32"))]
    fn root_count(&self) -> usize {
        self.doc.transact().root_refs().count()
    }

    /// Applies a client's update and returns what it added to this document:
    /// `None` when it added nothing (FR-COLLAB-020), otherwise the update its
    /// transaction made, carrying only its own deletions
    /// (NFR-RELIABILITY-015).
    ///
    /// # Errors
    ///
    /// [`CrdtError::MissingPredecessors`] when the update builds on changes
    /// the document does not have. Caught before applying when it skips
    /// clocks; after applying, leaving this document changed, when an item's
    /// origin is missing. Validation errors also leave it changed.
    #[cfg(not(target_arch = "wasm32"))]
    #[tracing::instrument(name = "crdt.apply_update_delta", skip_all)]
    pub(crate) fn apply_update_and_encode_delta(
        &mut self,
        update: ClientUpdate,
    ) -> Result<Option<Vec<u8>>, CrdtError> {
        self.take_section_changes();
        self.properties_changed.store(false, Ordering::Relaxed);
        self.references_changed.store(false, Ordering::Relaxed);
        self.mentions_changed.store(false, Ordering::Relaxed);
        self.automations_changed.store(false, Ordering::Relaxed);
        self.check_update(&update)?;
        let before_shape = self.shape_snapshot()?;
        self.structure_changed.store(false, Ordering::Relaxed);
        let roots_before = update.names_root.then(|| self.root_count());
        let ClientUpdate {
            update,
            new_type_depth,
            ..
        } = update;
        // The transaction is dropped by hand: its drop commits, and after a
        // panic inside Yrs that would run on a half-changed document.
        let mut txn = std::mem::ManuallyDrop::new(self.doc.transact_mut());
        let applied = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            txn.apply_update(update)
                .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
            #[cfg(test)]
            assert!(
                !tests::PANIC_WHILE_APPLYING.with(std::cell::Cell::get),
                "a panic inside Yrs, for the test"
            );
            // Committing runs the observers and squashes the transaction's
            // blocks and deletions; it happens once, so dropping the
            // transaction does not commit again. The update it encodes is
            // the one an update observer receives.
            txn.commit();
            // The types the update adds hang below types the document held,
            // which the commit lists with their ancestors
            // (NFR-RELIABILITY-022).
            if new_type_depth > 0
                && deepest_changed_type(txn.changed_parent_types()) + new_type_depth
                    > MAX_TYPE_DEPTH
            {
                return Err(CrdtError::InvalidUpdate(
                    SkimError::TypesTooDeep.to_string(),
                ));
            }
            let added = !txn.delete_set().is_empty() || txn.after_state() != txn.before_state();
            Ok(added.then(|| txn.encode_update_v1()))
        }));
        let Ok(applied) = applied else {
            // Yrs panicked on the update (NFR-RELIABILITY-023). Its
            // transaction still holds the document and nothing may touch
            // either again: both are left behind, never dropped, and the
            // caller, who must not keep this document after an error, gets
            // an empty one in its place.
            tracing::error!("Yrs panicked applying an update; the update is refused");
            // The empty document in its place is still the page it was
            // declared (DR-0068 (l)).
            let page = self.page.take();
            std::mem::forget(std::mem::take(self));
            // It records nothing, so it keeps no view of its properties.
            self.page = page;
            return Err(CrdtError::InvalidUpdate(
                "the update cannot be applied".to_string(),
            ));
        };
        drop(std::mem::ManuallyDrop::into_inner(txn));
        // A client's update is no change of this copy's (FR-AUTO-012).
        self.forget_tracked();
        let delta = applied?;
        // An update that depends on changes this document has never seen
        // cannot be integrated or validated. Yrs would park it and carry it
        // in every later encoded state, so refuse it instead of storing it.
        if self.doc.transact().has_missing_updates() {
            return Err(CrdtError::MissingPredecessors);
        }
        // NFR-RELIABILITY-029: only an item placed in a root by name makes
        // a root, so the roots are counted only then.
        if let Some(before) = roots_before {
            let after = self.root_count();
            if after > before && after > MAX_ROOTS {
                return Err(CrdtError::InvalidUpdate(format!(
                    "a document holds at most {MAX_ROOTS} roots"
                )));
            }
        }
        // Rich-text fragments live in their own roots, so a typing update
        // leaves every structural root untouched. Skip the full JSON snapshot
        // and transition validation in that (dominant) case.
        if self.structure_changed.swap(false, Ordering::Relaxed) {
            let after_snapshot = self.checked_snapshot()?;
            after_snapshot.validate()?;
            if let Some(shape) = &before_shape
                && after_snapshot.shape.as_ref() != Some(shape)
            {
                return Err(CrdtError::ShapeConflict(shape.name.clone()));
            }
        }
        Ok(delta)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.apply_update", skip_all, fields(bytes = update_bytes.len()))
    )]
    pub fn apply_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        // The optimistic path avoids copying the whole document. Keep a
        // binary backup so a rejected structural update still leaves the
        // caller's document intact.
        // What this copy's own writes changed so far stays theirs; what the
        // update changes is no change of this copy's (FR-AUTO-012).
        self.absorb_local_changes();
        let backup = self.encode_state();
        let before_shape = self.shape_snapshot()?;
        let recorded_count = self.update_recorder.as_ref().map(UpdateRecorder::len);
        self.structure_changed.store(false, Ordering::Relaxed);
        let result = (|| {
            self.apply_update_unchecked(update_bytes)?;
            if self.structure_changed.swap(false, Ordering::Relaxed) {
                let after = self.checked_snapshot()?;
                after.validate()?;
                if let Some(shape) = &before_shape
                    && after.shape.as_ref() != Some(shape)
                {
                    return Err(CrdtError::ShapeConflict(shape.name.clone()));
                }
            }
            Ok(())
        })();
        #[cfg(not(target_arch = "wasm32"))]
        self.take_section_changes();
        if let Err(error) = result {
            // A refused update leaves the document as it was. The backup is
            // its own state, so it needs no validation; rebuilding never
            // fails, and parked data stays parked as before.
            self.rebuild_keeping(&backup, recorded_count, false);
            return Err(error);
        }
        self.forget_tracked();
        Ok(())
    }

    /// Puts the document back to `backup`, its own state before a change
    /// that is not kept, keeping what this copy holds beside its Yrs
    /// document. With `leak`, the document replaced is left behind, never
    /// dropped: a transaction left part written still holds it, and
    /// nothing may touch either again.
    fn rebuild_keeping(&mut self, backup: &[u8], recorded_count: Option<usize>, leak: bool) {
        let recorder = self.update_recorder.take();
        let local_changes = std::mem::take(&mut self.local_changes);
        let entries_view = self.entries_view.take();
        let page = self.page.take();
        let property_view = self.property_view.take();
        let label_view = self.label_view.take();
        if leak {
            std::mem::forget(std::mem::take(self));
        }
        *self = Self::rebuild(backup);
        // The backup is the document the changes and the views were of,
        // and the page it was declared (DR-0068 (l)).
        self.local_changes = local_changes;
        self.entries_view = entries_view;
        self.page = page;
        self.property_view = property_view;
        self.label_view = label_view;
        if let Some(recorder) = recorder {
            // What was not kept is not a local edit: forget it, and record
            // the rebuilt document's later edits.
            if let Some(recorded_count) = recorded_count {
                recorder.truncate(recorded_count);
            }
            recorder.subscribe(&self.doc);
            self.update_recorder = Some(recorder);
        }
    }

    /// What a write that may write a label through the bridge keeps to
    /// fall back to: the document's state and how many updates it had
    /// recorded ([`Self::discard_failed_write`]).
    fn write_backup(&self) -> (Vec<u8>, Option<usize>) {
        (
            self.encode_state(),
            self.update_recorder.as_ref().map(UpdateRecorder::len),
        )
    }

    /// Discards a guarded write that failed or panicked part way (DR-0068,
    /// settled with package 4a): its transaction was left behind, never
    /// committed, and the document is rebuilt from `backup`, its state
    /// before the write. The caller reports the write refused: nothing of
    /// it is kept.
    fn discard_failed_write(&mut self, backup: (Vec<u8>, Option<usize>)) {
        #[cfg(not(target_arch = "wasm32"))]
        tracing::error!("an entry's label could not be written; the write is discarded");
        let (state, recorded_count) = backup;
        self.rebuild_keeping(&state, recorded_count, true);
    }

    /// Runs `write` in one transaction. When `guarded`, because it may
    /// write a label through the bridge, it runs as `apply_update` applies
    /// an update: what this copy's own writes changed so far taken in, the
    /// transaction in `ManuallyDrop` and the write in `catch_unwind`, so
    /// neither an error nor a panic commits it, and either discards the
    /// write ([`Self::discard_failed_write`]). A write that is not guarded
    /// writes no label and runs in a plain transaction, which a panic
    /// commits as it unwinds, as every other write does.
    fn transact_guarded<R>(
        &mut self,
        guarded: bool,
        write: impl FnOnce(
            &Self,
            &mut yrs::TransactionMut<'_>,
        ) -> Result<R, rich_text_bridge::WriteError>,
    ) -> Result<R, CrdtError> {
        let unwritten =
            || CrdtError::InvalidSnapshot("an entry's label could not be written".into());
        if !guarded {
            let mut txn = self.doc.transact_mut();
            return write(self, &mut txn).map_err(|_| unwritten());
        }
        // What this copy's own writes changed before stays theirs, kept
        // through a discard (as `apply_update` keeps it).
        self.absorb_local_changes();
        let backup = self.write_backup();
        let mut txn = std::mem::ManuallyDrop::new(self.doc.transact_mut());
        let written =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| write(self, &mut txn)));
        if let Ok(Ok(written)) = written {
            drop(std::mem::ManuallyDrop::into_inner(txn));
            return Ok(written);
        }
        std::mem::forget(std::mem::ManuallyDrop::into_inner(txn));
        self.discard_failed_write(backup);
        Err(unwritten())
    }

    /// Merges an update the log already holds, as `restore` replays a tail:
    /// it was validated when it was accepted. Merging one the document
    /// already holds changes nothing, and it runs no automation
    /// (FR-AUTO-055).
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn merge_stored_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        self.absorb_local_changes();
        let merged = self.apply_update_unchecked(update_bytes);
        self.forget_tracked();
        merged
    }

    /// Merges an update that is part of the document whatever this copy
    /// makes of it: one the server stored, or one another device made.
    /// Unlike [`Self::apply_update`] it keeps no copy of the document to
    /// fall back to and validates nothing, so its cost is the update's, not
    /// the document's (on a device's copy, an update that moves blocks also
    /// has the entries inside each block read again, DR-0066). It is no
    /// change of this copy's and runs no automation (FR-AUTO-012). Returns
    /// whether the update changed anything outside rich text (the shape,
    /// sections, properties, or page blocks), which is when a reader of the
    /// snapshot has to read it again.
    pub fn merge_trusted_update(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.absorb_local_changes();
        let merged = self.merge_unchecked(update_bytes);
        self.forget_tracked();
        merged
    }

    /// Merges an update this device's page editor made and already holds
    /// (DR-0066): a change of its own, its undo and redo included, as
    /// [`Self::merge_trusted_update`] merges one, but kept as this copy's
    /// own change, so the automations it fires run here (FR-AUTO-087).
    pub fn merge_local_update(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.merge_unchecked(update_bytes)
    }

    /// Merges an update without checking it; whether it changed anything
    /// outside rich text.
    fn merge_unchecked(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.structure_changed.store(false, Ordering::Relaxed);
        let merged = self.apply_update_unchecked(update_bytes);
        #[cfg(not(target_arch = "wasm32"))]
        self.take_section_changes();
        let changed = self.structure_changed.swap(false, Ordering::Relaxed);
        merged.map(|()| changed)
    }

    // Yrs documents use interior mutability, so nothing here needs `&mut`.
    // Exclusive access is still the contract: a second transaction on the
    // same document would panic.
    #[expect(
        clippy::needless_pass_by_ref_mut,
        reason = "exclusive access is the contract"
    )]
    fn apply_update_unchecked(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        let update = decode_stored(update_bytes)?;
        self.doc
            .transact_mut()
            .apply_update(update)
            .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
    }
}

impl CrdtSnapshot {
    pub fn validate(&self) -> Result<(), CrdtError> {
        for key in self.properties.keys() {
            if STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str()) {
                return Err(CrdtError::StructuralProperty(key.clone()));
            }
        }
        if !self.blocks.is_empty() {
            validate_page_blocks(&self.blocks)?;
        }
        for blocks in self.inside.values() {
            validate_page_blocks(blocks)?;
        }
        let Some(shape) = &self.shape else {
            if self.sections.is_empty() {
                return Ok(());
            }
            return Err(CrdtError::InvalidSnapshot(
                "document sections exist without a shape".to_string(),
            ));
        };
        if shape.name.trim().is_empty()
            || shape
                .sections
                .keys()
                .any(|section| section.trim().is_empty())
        {
            return Err(CrdtError::InvalidSnapshot(
                "invalid document shape".to_string(),
            ));
        }

        for (section, value) in &self.sections {
            let expected =
                shape
                    .sections
                    .get(section)
                    .ok_or_else(|| CrdtError::UnknownSection {
                        shape: shape.name.clone(),
                        section: section.clone(),
                    })?;
            if !expected.accepts(value) {
                return Err(CrdtError::InvalidValue {
                    section: section.clone(),
                    expected: expected.clone(),
                });
            }
        }
        Ok(())
    }
}

/// The id of an update (FR-COLLAB-018, DR-0051), computed from its bytes the
/// same way on the server and, through WASM, on the device: the CRDT ids of
/// the items it adds, as `client:from-to` (the client's lowest clock and the
/// end of its highest block, exclusive) for each client in ascending order,
/// joined by commas. These are the ranges `Y.parseUpdateMeta` reports.
///
/// An update that adds no items (it only deletes) has no CRDT id of its own;
/// it is named by its content instead: see [`update_hash_id`].
///
/// # Errors
///
/// [`CrdtError::InvalidUpdate`] when the bytes are not a v1 update.
pub fn update_id(update: &[u8]) -> Result<String, CrdtError> {
    // Read without the Yrs decoder: these may be bytes from a connection
    // nobody is signed in on (NFR-RELIABILITY-022).
    let ranges =
        update_skim::ranges(update).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
    Ok(update_skim::id_of(&ranges).unwrap_or_else(|| update_hash_id(update)))
}

/// A client's update: read and bounded before the Yrs decoder saw it
/// (NFR-RELIABILITY-022), then decoded.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct ClientUpdate {
    update: Update,
    /// How deep the shared types it adds nest among themselves.
    new_type_depth: u32,
    /// The CRDT clients it holds items of, ascending, each with the clock
    /// its items end at.
    clients: Vec<(u64, u32)>,
    /// Whether an item of it is placed in a root by name.
    names_root: bool,
    /// The items of the document its new shared types are placed next to.
    type_anchors: Vec<update_skim::Id>,
}

#[cfg(not(target_arch = "wasm32"))]
impl ClientUpdate {
    /// The CRDT clients the update holds items of, each with the clock its
    /// items end at (`FR-COLLAB-024`). One that only deletes names none.
    pub(crate) fn clients(&self) -> &[(u64, u32)] {
        &self.clients
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl std::ops::Deref for ClientUpdate {
    type Target = Update;

    fn deref(&self) -> &Update {
        &self.update
    }
}

/// Decodes a v1 update a client sent.
///
/// # Errors
///
/// [`CrdtError::InvalidUpdate`] when the bytes are not a v1 update the
/// product could have written, nest values or shared types too deep, or
/// make Yrs panic.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn decode_update(update: &[u8]) -> Result<ClientUpdate, CrdtError> {
    let invalid = |reason: &dyn std::fmt::Display| CrdtError::InvalidUpdate(reason.to_string());
    let skim = update_skim::skim(update).map_err(|error| invalid(&error))?;
    let decoded = std::panic::catch_unwind(|| Update::decode_v1(update))
        .map_err(|_| invalid(&"the update cannot be read"))?
        .map_err(|error| invalid(&error))?;
    // The checks above hold only if both readers saw the same update.
    let ranges: update_skim::Ranges = decoded
        .insertions(true)
        .iter()
        .filter_map(|(client, ranges)| {
            let from = ranges.iter().map(|range| range.start).min()?;
            let to = ranges.iter().map(|range| range.end).max()?;
            Some((client.get(), (from, to)))
        })
        .collect();
    if ranges != skim.ranges {
        tracing::error!("an update reads differently before and after decoding; refused");
        return Err(invalid(&"the update cannot be read"));
    }
    Ok(ClientUpdate {
        update: decoded,
        new_type_depth: skim.new_type_depth,
        clients: skim
            .ranges
            .iter()
            .map(|(client, (_, end))| (*client, *end))
            .collect(),
        names_root: skim.names_root,
        type_anchors: skim.type_anchors,
    })
}

/// The longest state vector a subscription may name: one entry for each of
/// some thousands of editing sessions.
#[cfg(not(target_arch = "wasm32"))]
const MAX_STATE_VECTOR_BYTES: usize = 64 * 1024;

/// A state vector a client sent, or `None` when it has none, or the bytes
/// are not one: the caller then answers with the whole state.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn decode_state_vector(bytes: &[u8]) -> Option<StateVector> {
    if bytes.is_empty() || bytes.len() > MAX_STATE_VECTOR_BYTES {
        return None;
    }
    std::panic::catch_unwind(|| StateVector::decode_v1(bytes))
        .ok()?
        .ok()
}

/// Decodes a v1 update this side stored or made itself: it was checked
/// when it was accepted.
fn decode_stored(update: &[u8]) -> Result<Update, CrdtError> {
    Update::decode_v1(update).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
}

/// How deep the deepest of `changed` lies below its root. A commit lists
/// each type it changed followed by its ancestors, up to the root.
#[cfg(not(target_arch = "wasm32"))]
fn deepest_changed_type(changed: &[yrs::branch::BranchPtr]) -> u32 {
    let mut deepest = 0u32;
    let mut below_root = 0u32;
    for branch in changed {
        match branch.id() {
            yrs::branch::BranchID::Root(_) => {
                deepest = deepest.max(below_root);
                below_root = 0;
            }
            yrs::branch::BranchID::Nested(_) => below_root += 1,
        }
    }
    deepest.max(below_root)
}

/// The id of an update named by its content: `h:` and the first 16 lowercase
/// hex digits of the SHA-256 of its bytes. Used for an update that adds no
/// items, and for bytes that are not an update at all.
#[must_use]
pub fn update_hash_id(update: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;
    let digest = Sha256::digest(update);
    let mut id = String::with_capacity(18);
    id.push_str("h:");
    for byte in digest.iter().take(8) {
        let _ = write!(id, "{byte:02x}");
    }
    id
}

/// Adds to `members` every member a plain value names: an object's `$user`
/// string, at any depth. Walked with a stack, so a deep value cannot
/// exhaust the call stack.
fn mentioned_in_value(value: &Any, members: &mut BTreeSet<String>) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Any::Map(entries) => {
                if let Some(Any::String(id)) = entries.get(USER_VALUE_KEY)
                    && !id.is_empty()
                {
                    members.insert(id.to_string());
                }
                pending.extend(entries.values());
            }
            Any::Array(items) => pending.extend(items.iter()),
            _ => {}
        }
    }
}

/// Adds to `members` every member a mention in the HTML strings of a plain
/// value names: the `data-user-id` attribute of the editor's mention
/// (`<span data-user-id="<id>" class="user-mention">`), as an entry's
/// label holds it (FR-COLLAB-039). Walked with a stack, as
/// [`mentioned_in_value`] is.
fn mentioned_in_text(value: &Any, members: &mut BTreeSet<String>) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Any::String(text) => mentioned_in_html(text, members),
            Any::Map(entries) => pending.extend(entries.values()),
            Any::Array(items) => pending.extend(items.iter()),
            _ => {}
        }
    }
}

/// The attribute an HTML mention names a member by.
const USER_MENTION_HTML_ATTRIBUTE: &str = "data-user-id=";

/// Adds to `members` the id of every `data-user-id` attribute of a tag of
/// `html`, quoted with `"` or `'`; the same characters in its text, or in a
/// comment, mention nobody (FR-COLLAB-039).
fn mentioned_in_html(html: &str, members: &mut BTreeSet<String>) {
    let mut rest = html;
    while let Some(start) = rest.find('<') {
        rest = &rest[start..];
        if let Some(comment) = rest.strip_prefix("<!--") {
            rest = comment.find("-->").map_or("", |end| &comment[end + 3..]);
            continue;
        }
        if !rest[1..]
            .chars()
            .next()
            .is_some_and(|next| next.is_ascii_alphabetic())
        {
            rest = &rest[1..];
            continue;
        }
        let Some(end) = tag_end(rest) else {
            break;
        };
        mentioned_in_tag(&rest[..end], members);
        rest = &rest[end..];
    }
}

/// Adds to `members` the id of every `data-user-id` attribute of the tag
/// `tag`: one that follows a space, its value quoted.
fn mentioned_in_tag(tag: &str, members: &mut BTreeSet<String>) {
    let mut from = 0;
    while let Some(at) = tag[from..].find(USER_MENTION_HTML_ATTRIBUTE) {
        let at = from + at;
        from = at + USER_MENTION_HTML_ATTRIBUTE.len();
        if !tag[..at].ends_with(char::is_whitespace) {
            continue;
        }
        let Some(quote) = tag[from..]
            .chars()
            .next()
            .filter(|quote| matches!(quote, '"' | '\''))
        else {
            continue;
        };
        let value = &tag[from + 1..];
        let Some(end) = value.find(quote) else {
            break;
        };
        if end > 0 {
            members.insert(value[..end].to_owned());
        }
        from += end + 2;
    }
}

fn any_to_json(value: Any) -> Result<Value, CrdtError> {
    serde_json::to_value(value).map_err(|error| CrdtError::Serialization(error.to_string()))
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{CrdtDocument, SetSection, automation_field_value, keep_changed_labels};
    use std::collections::{BTreeMap, HashMap};
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct WasmCrdtDocument {
        document: CrdtDocument,
        /// The automation runs since `takeAutomationRuns` was last called.
        automation_runs: Vec<super::AutomationRun>,
        /// What this copy's own writes changed since `takeLocalChanges` was
        /// last called, with the automations left to the device
        /// (FR-AUTO-044, FR-AUTO-087).
        local_changes: super::LocalChanges,
    }

    #[wasm_bindgen]
    impl WasmCrdtDocument {
        #[wasm_bindgen(constructor)]
        pub fn new() -> Self {
            let mut document = CrdtDocument::new();
            document.enable_update_recording();
            Self {
                document,
                automation_runs: Vec::new(),
                local_changes: super::LocalChanges::default(),
            }
        }

        /// The local edits since the last call: the items they added and
        /// only the deletions they made (NFR-RELIABILITY-015), with what the
        /// automations they triggered wrote, in the same update
        /// (FR-AUTO-010, FR-AUTO-014).
        fn take_update(&mut self) -> Result<Vec<u8>, JsValue> {
            let mut changes = self.document.take_local_changes();
            let runs = self
                .document
                .run_automations_for(&mut changes, chrono::Utc::now().timestamp_millis());
            self.automation_runs.extend(runs);
            self.local_changes.merge(changes);
            // A writer that never asks keeps only the latest runs.
            let excess = self
                .automation_runs
                .len()
                .saturating_sub(super::MAX_AUTOMATIONS);
            self.automation_runs.drain(..excess);
            self.document.take_recorded_update().map_err(js_error)
        }

        /// The automations this document holds, as a JSON object from id to
        /// definition (DR-0062).
        #[wasm_bindgen(js_name = automations)]
        pub fn automations(&self) -> Result<String, JsValue> {
            let automations: serde_json::Map<String, serde_json::Value> =
                self.document.automations().into_iter().collect();
            serde_json::to_string(&automations).map_err(js_error)
        }

        /// Writes an automation under its id; one that cannot run is
        /// refused (FR-AUTO-007).
        #[wasm_bindgen(js_name = setAutomation)]
        pub fn set_automation(&mut self, id: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_automation(id, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        /// Moves the ids its automations stored with rules name, as a
        /// copy of its page holds them (`FR-AUTO-129`): `ids_json` maps
        /// each original's id to its copy's. Returns the update.
        #[wasm_bindgen(js_name = rewriteAutomationIds)]
        pub fn rewrite_automation_ids(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
            let ids: BTreeMap<String, String> = serde_json::from_str(ids_json).map_err(js_error)?;
            // Nothing moved writes nothing (NFR-RELIABILITY-021).
            if !self
                .document
                .rewrite_automation_ids(&ids)
                .map_err(js_error)?
            {
                return Ok(Vec::new());
            }
            self.take_update()
        }

        /// The names the app knows the values of its automations by, as
        /// JSON `{ <generated name>: <current name> }`: every message of a
        /// run names values so (DR-0074 decision 9).
        #[wasm_bindgen(js_name = setAutomationLabels)]
        pub fn set_automation_labels(&mut self, labels_json: &str) -> Result<(), JsValue> {
            self.document
                .set_automation_labels(serde_json::from_str(labels_json).map_err(js_error)?);
            Ok(())
        }

        /// The handles this document, the page `this`, resolves for the
        /// values an automation stored with rules of the page `page`
        /// names, as JSON `{ <generated name>: <handle> }` (DR-0074
        /// package E4a): what the device hands a run beside the write.
        #[wasm_bindgen(js_name = automationHandles)]
        pub fn automation_handles(
            &self,
            value_json: &str,
            this: &str,
            page: &str,
        ) -> Result<String, JsValue> {
            let value: serde_json::Value = serde_json::from_str(value_json).map_err(js_error)?;
            let handles = self
                .document
                .automation_handles(&value, this, page)
                .map_err(|error| JsValue::from_str(&error))?;
            serde_json::to_string(&handles).map_err(js_error)
        }

        /// Tells the document which page it is, so its automations stored
        /// with rules read their own page's values (DR-0074 package E4a).
        #[wasm_bindgen(js_name = setPageId)]
        pub fn set_page_id(&mut self, id: &str) {
            self.document.set_page_id(id);
        }

        /// FR-AUTO-064: the problems `{ part, index?, message }` that keep
        /// an automation from sitting beside the page's others, as JSON;
        /// none for a value that is no automation (its own analysis says why).
        #[wasm_bindgen(js_name = automationConflicts)]
        pub fn automation_conflicts(&self, id: &str, value_json: &str) -> Result<String, JsValue> {
            let value: serde_json::Value = serde_json::from_str(value_json).map_err(js_error)?;
            let problems = self
                .document
                .parse_automation(&value)
                .map_or_default(|automation| self.document.automation_conflicts(id, &automation));
            serde_json::to_string(&problems).map_err(js_error)
        }

        /// Removes an automation.
        #[wasm_bindgen(js_name = removeAutomation)]
        pub fn remove_automation(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_automation(id);
            self.take_update()
        }

        /// The automation runs since the last call, as a JSON array of
        /// `{ automation, name, result, ... }` (FR-AUTO-015).
        #[wasm_bindgen(js_name = takeAutomationRuns)]
        pub fn take_automation_runs(&mut self) -> Result<String, JsValue> {
            serde_json::to_string(&std::mem::take(&mut self.automation_runs)).map_err(js_error)
        }

        /// What this copy's own writes changed since the last call, as JSON
        /// (FR-AUTO-044, FR-AUTO-053, FR-AUTO-087): `{ properties?: { name:
        /// before }, fields?: { block: { field: before } }, inside?: {
        /// block: [{ id, page? }] }, automations?: [id] }`, each value before
        /// the first change (`null`: none), `inside` the entries a block held
        /// before its entries changed, `automations` those of this document
        /// the changes may fire that use another document, left to the
        /// device; `{}` when nothing changed. A value written back to what it
        /// was is not there.
        #[wasm_bindgen(js_name = takeLocalChanges)]
        pub fn take_local_changes(&mut self) -> Result<String, JsValue> {
            let mut changes = std::mem::take(&mut self.local_changes);
            self.document.prune_local_changes(&mut changes);
            serde_json::to_string(&changes).map_err(js_error)
        }

        /// Merges an update the page's editor made and already holds, its
        /// undo and redo included, as this copy's own change (DR-0066): the
        /// automations it fires run, and the update of what they wrote is
        /// returned for the caller to send after the editor's (the empty
        /// update when they wrote nothing). Their runs and the change are
        /// taken with `takeAutomationRuns` and `takeLocalChanges`.
        #[wasm_bindgen(js_name = mergeLocalUpdate)]
        pub fn merge_local_update(&mut self, update: &[u8]) -> Result<Vec<u8>, JsValue> {
            self.document.merge_local_update(update).map_err(js_error)?;
            // The editor holds the update and sends it.
            self.document.clear_recorded_updates();
            self.take_update()
        }

        /// Writes what an automation run returned for this document
        /// (`[{ property, value }]`, `null` removing it; `{ block, property,
        /// value }` a field of a block of the page, DR-0066), all or
        /// nothing, running no automation (FR-AUTO-013, FR-AUTO-041,
        /// FR-AUTO-084).
        #[wasm_bindgen(js_name = applyAutomationWrites)]
        pub fn apply_automation_writes(&mut self, writes_json: &str) -> Result<Vec<u8>, JsValue> {
            let writes: Vec<planrs_automation::Write> =
                serde_json::from_str(writes_json).map_err(js_error)?;
            self.document
                .write_automation_properties(&writes, chrono::Utc::now().timestamp_millis())
                .map_err(js_error)?;
            self.document.take_recorded_update().map_err(js_error)
        }

        #[wasm_bindgen(js_name = defineShape)]
        pub fn define_shape(
            &mut self,
            name: &str,
            sections_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            let sections = serde_json::from_str(sections_json).map_err(js_error)?;
            self.document
                .define_shape(name.to_string(), sections)
                .map_err(js_error)?;
            self.take_update()
        }

        #[wasm_bindgen(js_name = setSection)]
        pub fn set_section(&mut self, section: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
            let operation = SetSection {
                section: section.to_string(),
                value: serde_json::from_str(value_json).map_err(js_error)?,
            };
            self.document.set_section(&operation).map_err(js_error)?;
            self.take_update()
        }

        #[wasm_bindgen(js_name = setProperty)]
        pub fn set_property(&mut self, name: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_property(name, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        #[wasm_bindgen(js_name = removeProperty)]
        pub fn remove_property(&mut self, name: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_property(name).map_err(js_error)?;
            self.take_update()
        }

        /// Declares this document the page `page_id` (DR-0068 (l)): while
        /// it holds no `source`, its properties are read through the
        /// projection and its user properties written by id. Writes
        /// nothing.
        #[wasm_bindgen(js_name = declarePage)]
        pub fn declare_page(&mut self, page_id: &str) -> Result<(), JsValue> {
            self.document.declare_page(page_id).map_err(js_error)?;
            // The changes of properties told before, by stored key, are
            // dropped, as the core drops its own.
            self.local_changes.properties.clear();
            Ok(())
        }

        /// Whether this document's properties are read and written by id
        /// (DR-0068 (l)): it was declared a page and holds no `source`.
        #[wasm_bindgen(js_name = readsPropertiesById)]
        #[must_use]
        pub fn reads_properties_by_id(&self) -> bool {
            self.document.reads_properties_by_id()
        }

        /// Creates the property `name` on the page `page_id` (DR-0068 (l)):
        /// its id and the update that writes it.
        #[wasm_bindgen(js_name = createProperty)]
        pub fn create_property(
            &mut self,
            page_id: &str,
            name: &str,
            value_json: &str,
            now: f64,
        ) -> Result<CreatedProperty, JsValue> {
            // NaN, an infinity, or a negative stores no `created`.
            let now = super::created_from_js_clock(now);
            let id = self
                .document
                .create_property(
                    page_id,
                    name,
                    &serde_json::from_str(value_json).map_err(js_error)?,
                    now,
                )
                .map_err(js_error)?;
            Ok(CreatedProperty {
                id,
                update: self.take_update()?,
            })
        }

        /// Renames the property `id`, writing only its names entry
        /// (DR-0068 (l)).
        #[wasm_bindgen(js_name = renameProperty)]
        pub fn rename_property(&mut self, id: &str, name: &str) -> Result<Vec<u8>, JsValue> {
            self.document.rename_property(id, name).map_err(js_error)?;
            self.take_update()
        }

        /// Writes the value of the property `id` (DR-0068 (l)).
        #[wasm_bindgen(js_name = setPropertyValue)]
        pub fn set_property_value(
            &mut self,
            id: &str,
            value_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_property_value(id, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        /// Removes the property `id`, leaving a tombstone (DR-0068 (l)).
        #[wasm_bindgen(js_name = removePropertyById)]
        pub fn remove_property_by_id(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_property_by_id(id).map_err(js_error)?;
            self.take_update()
        }

        /// The page's properties by id, as a JSON array of `{ id, name,
        /// created?, value }`, oldest first (DR-0068 (l)).
        #[wasm_bindgen(js_name = propertiesById)]
        pub fn properties_by_id(&self) -> Result<String, JsValue> {
            serde_json::to_string(&self.document.properties_by_id().map_err(js_error)?)
                .map_err(js_error)
        }

        /// The page's properties by name, as a JSON object: the system keys
        /// and, for each name, the oldest property carrying it (DR-0068 (l)).
        #[wasm_bindgen(js_name = projectPropertiesByName)]
        pub fn project_properties_by_name(&self) -> Result<String, JsValue> {
            serde_json::to_string(&self.document.project_by_name().map_err(js_error)?)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = setPageBlocks)]
        pub fn set_page_blocks(&mut self, blocks_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_page_blocks(&serde_json::from_str(blocks_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        #[wasm_bindgen(js_name = setPageBlock)]
        pub fn set_page_block(&mut self, index: u32, value_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_page_block(index, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        #[wasm_bindgen(js_name = insertPageBlock)]
        pub fn insert_page_block(
            &mut self,
            index: u32,
            value_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .insert_page_block(index, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        #[wasm_bindgen(js_name = removePageBlock)]
        pub fn remove_page_block(&mut self, index: u32) -> Result<Vec<u8>, JsValue> {
            self.document.remove_page_block(index).map_err(js_error)?;
            self.take_update()
        }

        /// Writes a block under its id; one the document does not show is
        /// placed before the block `before`, or last (DR-0060).
        #[wasm_bindgen(js_name = setBlock)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn set_block(
            &mut self,
            value_json: &str,
            before: Option<String>,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_block(
                    &serde_json::from_str(value_json).map_err(js_error)?,
                    before.as_deref(),
                )
                .map_err(js_error)?;
            self.take_update()
        }

        /// Adds a block inside the block `parent`, or at the top, before
        /// the block `before` or last, in one update.
        #[wasm_bindgen(js_name = addBlock)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn add_block(
            &mut self,
            value_json: &str,
            before: Option<String>,
            parent: Option<String>,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .add_block(
                    &serde_json::from_str(value_json).map_err(js_error)?,
                    before.as_deref(),
                    parent.as_deref(),
                )
                .map_err(js_error)?;
            self.take_update()
        }

        /// Adds the blocks `blocks_json` lists (`{ block, parent?, before? }`
        /// each), in one update.
        #[wasm_bindgen(js_name = addBlocks)]
        pub fn add_blocks(&mut self, blocks_json: &str) -> Result<Vec<u8>, JsValue> {
            let blocks: Vec<super::NewBlock> =
                serde_json::from_str(blocks_json).map_err(js_error)?;
            self.document.add_blocks(&blocks).map_err(js_error)?;
            self.take_update()
        }

        /// The entry `id`'s label in `text:labels` as its XML text form,
        /// or `undefined` when the root holds none naming it: see
        /// [`super::CrdtDocument::label_rich_text`].
        #[wasm_bindgen(js_name = labelRichText)]
        #[must_use]
        pub fn label_rich_text(&self, id: &str) -> Option<String> {
            self.document.label_rich_text(id)
        }

        /// Writes the shown entry `id`'s label into `text:labels` and
        /// removes its field, in one update (FR-CHECK-081): see
        /// [`super::CrdtDocument::write_entry_label`]. The update is empty
        /// when the entry is not shown.
        #[wasm_bindgen(js_name = writeEntryLabel)]
        pub fn write_entry_label(
            &mut self,
            id: &str,
            label: &str,
            rich: bool,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .write_entry_label(id, label, rich)
                .map_err(js_error)?;
            self.take_update()
        }

        /// Moves the shown blocks `ids_json` lists inside the block
        /// `parent`, or to the top, before the block `before` or last, in
        /// one update. Nothing moves into itself or into what lies in it.
        #[wasm_bindgen(js_name = moveBlocks)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn move_blocks(
            &mut self,
            ids_json: &str,
            parent: Option<String>,
            before: Option<String>,
        ) -> Result<Vec<u8>, JsValue> {
            let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
            self.document
                .move_blocks(&ids, parent.as_deref(), before.as_deref())
                .map_err(js_error)?;
            self.take_update()
        }

        /// Removes the blocks `ids_json` lists and every block inside
        /// them, in one update.
        #[wasm_bindgen(js_name = removeBlockTrees)]
        pub fn remove_block_trees(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
            let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
            self.document.remove_block_trees(&ids).map_err(js_error)?;
            self.take_update()
        }

        /// Changes fields of a shown block (`null` removes a field); a
        /// block that is not shown is left alone.
        #[wasm_bindgen(js_name = patchBlock)]
        pub fn patch_block(&mut self, id: &str, patch_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .patch_block(id, &serde_json::from_str(patch_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        /// Sets fields of a shown block one by one, in one update
        /// (FR-COLLAB-033): `fields_json` is an object from a field's name
        /// to its value, `null` removing it. A block the document does not
        /// show is left alone, and the update is empty.
        #[wasm_bindgen(js_name = setBlockFields)]
        pub fn set_block_fields(
            &mut self,
            id: &str,
            fields_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_block_fields(id, &serde_json::from_str(fields_json).map_err(js_error)?)
                .map_err(js_error)?;
            self.take_update()
        }

        /// Sets fields across several shown blocks in one update
        /// (FR-COLLAB-084): `updates_json` is a JSON array of
        /// `{ id, fields }` objects (`null` removes a field). Every field
        /// write is validated before anything is written; unshown blocks are
        /// skipped.
        #[wasm_bindgen(js_name = setBlocksFields)]
        pub fn set_blocks_fields(&mut self, updates_json: &str) -> Result<Vec<u8>, JsValue> {
            #[derive(serde::Deserialize)]
            struct BlockFieldsUpdate {
                id: String,
                fields: BTreeMap<String, serde_json::Value>,
            }
            let updates: Vec<(String, BTreeMap<String, serde_json::Value>)> =
                serde_json::from_str::<Vec<BlockFieldsUpdate>>(updates_json)
                    .map_err(js_error)?
                    .into_iter()
                    .map(|update| (update.id, update.fields))
                    .collect();
            self.document
                .set_blocks_fields(&updates)
                .map_err(js_error)?;
            self.take_update()
        }

        /// The shown blocks inside the block `parent`, in display order,
        /// each read whole, as a JSON array (FR-COLLAB-035).
        #[wasm_bindgen(js_name = blocksInside)]
        pub fn blocks_inside(&self, parent: &str) -> Result<String, JsValue> {
            serde_json::to_string(&self.document.blocks_inside(parent).map_err(js_error)?)
                .map_err(js_error)
        }

        /// The shown block `id` read whole as JSON, or `null` when the
        /// document does not show it (FR-COLLAB-034).
        #[wasm_bindgen(js_name = block)]
        pub fn block(&self, id: &str) -> Result<String, JsValue> {
            serde_json::to_string(&self.document.block(id).map_err(js_error)?).map_err(js_error)
        }

        /// Removes the blocks whose ids `ids_json` lists, in one update.
        #[wasm_bindgen(js_name = removeBlocks)]
        pub fn remove_blocks(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
            let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
            self.document.remove_blocks(&ids).map_err(js_error)?;
            self.take_update()
        }

        /// Puts the ids `ids_json` lists, in their order, in the list root
        /// `list:<name>` before `before`, or last, in one update.
        #[wasm_bindgen(js_name = placeInList)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn place_in_list(
            &mut self,
            name: &str,
            ids_json: &str,
            before: Option<String>,
        ) -> Result<Vec<u8>, JsValue> {
            let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
            self.document
                .place_in_list(name, &ids, before.as_deref())
                .map_err(js_error)?;
            self.take_update()
        }

        /// Removes a block, its place, where it lay, and its fields.
        #[wasm_bindgen(js_name = removeBlock)]
        pub fn remove_block(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_block(id).map_err(js_error)?;
            self.take_update()
        }

        /// Moves a shown block before the block `before`, or last.
        #[wasm_bindgen(js_name = moveBlock)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn move_block(&mut self, id: &str, before: Option<String>) -> Result<Vec<u8>, JsValue> {
            self.document
                .move_block(id, before.as_deref())
                .map_err(js_error)?;
            self.take_update()
        }

        /// Puts a block inside another, or at the top.
        #[wasm_bindgen(js_name = setBlockParent)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn set_block_parent(
            &mut self,
            id: &str,
            parent: Option<String>,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_block_parent(id, parent.as_deref())
                .map_err(js_error)?;
            self.take_update()
        }

        /// The register of the documents this one depends on, as a JSON
        /// object from the target's id to `all` or `properties`.
        #[wasm_bindgen(js_name = references)]
        pub fn references(&self) -> Result<String, JsValue> {
            let references: BTreeMap<String, &'static str> = self
                .document
                .references()
                .into_iter()
                .map(|(id, need)| (id, need.as_str()))
                .collect();
            serde_json::to_string(&references).map_err(js_error)
        }

        /// Registers a document this one depends on, with `all` or
        /// `properties`; `null` takes it out of the register.
        #[wasm_bindgen(js_name = setReference)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn set_reference(
            &mut self,
            id: &str,
            need: Option<String>,
        ) -> Result<Vec<u8>, JsValue> {
            match need.as_deref() {
                None => {
                    self.document.remove_reference(id);
                }
                Some(need) => {
                    let need = super::ReferenceNeed::parse(need)
                        .ok_or_else(|| js_error(format!("'{need}' is no need of a reference")))?;
                    self.document.set_reference(id, need).map_err(js_error)?;
                }
            }
            self.take_update()
        }

        /// The ids of the members this document tags, as a JSON array.
        #[wasm_bindgen(js_name = mentions)]
        pub fn mentions(&self) -> Result<String, JsValue> {
            serde_json::to_string(&self.document.mentions()).map_err(js_error)
        }

        /// Registers a member this document tags, or with `tagged` false
        /// takes the member out of the register.
        #[wasm_bindgen(js_name = setMention)]
        pub fn set_mention(&mut self, id: &str, tagged: bool) -> Result<Vec<u8>, JsValue> {
            if tagged {
                self.document.set_mention(id).map_err(js_error)?;
            } else {
                self.document.remove_mention(id);
            }
            self.take_update()
        }

        /// Brings the register of the members this document tags in line
        /// with the members it mentions (FR-COLLAB-032); the update is empty
        /// when the register already was.
        #[wasm_bindgen(js_name = reconcileMentions)]
        pub fn reconcile_mentions(&mut self) -> Result<Vec<u8>, JsValue> {
            self.document.reconcile_mentions();
            self.take_update()
        }

        /// The ids the list root `list:<name>` holds, as a JSON array.
        #[wasm_bindgen(js_name = listIds)]
        pub fn list_ids(&self, name: &str) -> Result<String, JsValue> {
            let ids = self.document.list_ids(name).map_err(js_error)?;
            serde_json::to_string(&ids).map_err(js_error)
        }

        /// Moves an id in the list root `list:<name>` before `before`, or
        /// last, adding it when the list does not hold it.
        #[wasm_bindgen(js_name = moveInList)]
        #[expect(
            clippy::needless_pass_by_value,
            reason = "wasm-bindgen hands an optional string over by value"
        )]
        pub fn move_in_list(
            &mut self,
            name: &str,
            id: &str,
            before: Option<String>,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .move_in_list(name, id, before.as_deref())
                .map_err(js_error)?;
            self.take_update()
        }

        /// Removes an id from the list root `list:<name>`.
        #[wasm_bindgen(js_name = removeFromList)]
        pub fn remove_from_list(&mut self, name: &str, id: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_from_list(name, id).map_err(js_error)?;
            self.take_update()
        }

        #[wasm_bindgen(js_name = applyUpdate)]
        pub fn apply_update(&mut self, update: &[u8]) -> Result<(), JsValue> {
            self.document.apply_update(update).map_err(js_error)?;
            self.document.clear_recorded_updates();
            Ok(())
        }

        /// Merges an update the server stored, or one the editor bound to
        /// this copy already holds, without the copy of the whole document
        /// `applyUpdate` keeps to fall back to. Returns whether anything
        /// outside rich text changed.
        #[wasm_bindgen(js_name = mergeTrustedUpdate)]
        pub fn merge_trusted_update(&mut self, update: &[u8]) -> Result<bool, JsValue> {
            let changed = self
                .document
                .merge_trusted_update(update)
                .map_err(js_error)?;
            self.document.clear_recorded_updates();
            Ok(changed)
        }

        #[wasm_bindgen(js_name = loadSnapshot)]
        pub fn load_snapshot(&mut self, snapshot: &[u8]) -> Result<(), JsValue> {
            self.document.apply_update(snapshot).map_err(js_error)?;
            self.document.clear_recorded_updates();
            Ok(())
        }

        /// Encodes the complete merged CRDT state. The offline cache stores this
        /// so a document can be reopened without the server.
        #[wasm_bindgen(js_name = encodeState)]
        pub fn encode_state(&self) -> Vec<u8> {
            self.document.encode_state()
        }

        #[wasm_bindgen(js_name = getSection)]
        pub fn get_section(&self, section: &str) -> Result<String, JsValue> {
            serde_json::to_string(&self.document.get_section(section).map_err(js_error)?)
                .map_err(js_error)
        }

        pub fn snapshot(&self) -> Result<String, JsValue> {
            serde_json::to_string(&self.document.snapshot().map_err(js_error)?).map_err(js_error)
        }
    }

    /// A property created through `createProperty`: its id, and the update
    /// that writes it.
    #[wasm_bindgen]
    pub struct CreatedProperty {
        id: String,
        update: Vec<u8>,
    }

    #[wasm_bindgen]
    impl CreatedProperty {
        #[wasm_bindgen(getter)]
        pub fn id(&self) -> String {
            self.id.clone()
        }

        #[wasm_bindgen(getter)]
        pub fn update(&self) -> Vec<u8> {
            self.update.clone()
        }
    }

    /// A property name trimmed as the core trims it (DR-0068 (l)): see
    /// [`super::trim_property_name`].
    #[wasm_bindgen(js_name = trimPropertyName)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn trim_property_name(name: &str) -> String {
        super::trim_property_name(name).to_owned()
    }

    /// Whether the loaders declare a page's document the page it is
    /// (DR-0068 6a-3b): [`super::PAGES_BY_ID`], so a page the browser
    /// builds is declared as the server will read it.
    #[wasm_bindgen(js_name = pagesById)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn pages_by_id() -> bool {
        super::PAGES_BY_ID
    }

    /// Whether entries' labels live in `text:labels` (DR-0068 5d-1):
    /// [`super::LABELS_IN_ROOT`], off until 5d-2. While it holds, the
    /// web's label editor binds a label's `doc` and the page's history
    /// holds the labels root; until then, both stay as they were.
    #[wasm_bindgen(js_name = labelsInRoot)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn labels_in_root() -> bool {
        super::labels_in_root()
    }

    /// Turns [`super::LABELS_IN_ROOT`] on (or back to its value) in this
    /// module, for the web's tests of 5d-1 only: nothing else calls it.
    #[wasm_bindgen(js_name = setLabelsInRootForTests)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn set_labels_in_root_for_tests(on: bool) {
        super::LABELS_IN_ROOT_FOR_WEB_TESTS.store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// The id a create of `name` on the page `page_id` derives (DR-0068
    /// (l)): see [`super::derived_property_id`].
    #[wasm_bindgen(js_name = derivedPropertyId)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn derived_property_id(page_id: &str, name: &str) -> Result<String, JsValue> {
        super::derived_property_id(page_id, name).map_err(js_error)
    }

    /// The id of an update (FR-COLLAB-018): see [`super::update_id`]. Bytes
    /// that are not an update are named by their hash, as the server does.
    #[wasm_bindgen(js_name = updateId)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn update_id(update: &[u8]) -> String {
        super::update_id(update).unwrap_or_else(|_| super::update_hash_id(update))
    }

    /// FR-AUTO-070 (DR-0064): the next `count` times a schedule trigger runs
    /// after `now` (ms), as `{ next: [ms…] }`, or why it cannot as
    /// `{ error }`: the same function the server runs it by, offline too.
    #[wasm_bindgen(js_name = scheduleNextRuns)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn schedule_next_runs(trigger_json: &str, now: f64, count: u32) -> String {
        #[allow(
            clippy::cast_possible_truncation,
            reason = "Date.now() is a whole number of ms"
        )]
        let now = now as i64;
        let result = serde_json::from_str::<planrs_automation::Trigger>(trigger_json)
            .map_err(|error| error.to_string())
            .and_then(|trigger| match trigger {
                planrs_automation::Trigger::Schedule(schedule) => {
                    planrs_automation::schedule::next_runs(
                        &schedule,
                        now,
                        count.clamp(1, 20) as usize,
                    )
                }
                _ => Err("is not a schedule".to_owned()),
            });
        match result {
            Ok(next) => serde_json::json!({ "next": next }),
            Err(error) => serde_json::json!({ "error": error }),
        }
        .to_string()
    }

    /// FR-AUTO-025, FR-AUTO-071 (DR-0064): when the server runs an
    /// automation next after `now`, its intervals counted from `anchor`,
    /// when the server learnt it, after `due`, when it was last due (ms), by
    /// the server's own function: `{ next: ms | null }`, or `{ error }`. The
    /// list shows it once the time the server last said has passed, until
    /// the server says again.
    #[wasm_bindgen(js_name = automationNextRun)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn automation_next_run(
        automation_json: &str,
        anchor: Option<f64>,
        due: Option<f64>,
        now: f64,
    ) -> String {
        #[allow(clippy::cast_possible_truncation, reason = "times are whole ms")]
        let ms = |value: f64| value as i64;
        let result = serde_json::from_str::<serde_json::Value>(automation_json)
            .map_err(|error| error.to_string())
            .and_then(|value| planrs_automation::parse(&value))
            .and_then(|automation| {
                planrs_automation::schedule::next_run(
                    &automation,
                    anchor.map(ms),
                    due.map(ms),
                    ms(now),
                )
            });
        match result {
            Ok(next) => serde_json::json!({ "next": next }),
            Err(error) => serde_json::json!({ "error": error }),
        }
        .to_string()
    }

    /// What an automation does and whether it can run, without a document
    /// (FR-AUTO-004–FR-AUTO-008): `{ analysis, problems, listing }`, where
    /// `analysis` is `null` when there are problems and `listing` is `null`
    /// when the value is no automation at all.
    #[wasm_bindgen(js_name = analyzeAutomation)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn analyze_automation(
        value_json: &str,
        page: &str,
        handles_json: &str,
        labels_json: &str,
        checked_json: Option<String>,
    ) -> Result<String, JsValue> {
        let value: serde_json::Value = serde_json::from_str(value_json).map_err(js_error)?;
        let labels: BTreeMap<String, String> =
            serde_json::from_str(labels_json).map_err(js_error)?;
        let checked: std::collections::BTreeSet<String> = match checked_json.as_deref() {
            Some(json) if !json.is_empty() => serde_json::from_str(json).map_err(js_error)?,
            _ => std::collections::BTreeSet::new(),
        };
        // FR-AUTO-208, FR-AUTO-215: one stored with rules not read is newer
        // or damaged, kept as stored and never run.
        if let Some(unread) = planrs_automation::unread(&value) {
            let why = match unread.why {
                planrs_richtext::expression::NotUnderstood::Newer => "newer",
                planrs_richtext::expression::NotUnderstood::Damaged => "damaged",
            };
            let report = serde_json::json!({
                "analysis": null,
                "problems": [{ "part": "definition", "message": unread.message }],
                "listing": null,
                "unread": why,
            });
            return serde_json::to_string(&report).map_err(js_error);
        }
        let report = match handed_automation(&value, page, handles_json, Some(&checked)) {
            Err(error) => serde_json::json!({
                "analysis": null,
                "problems": [{ "part": "definition", "message": error }],
                "listing": null,
            }),
            Ok(automation) => {
                let mut names = planrs_automation::labels_of(&automation);
                names.extend(labels);
                let labels = names;
                let listing = planrs_automation::listing_with(&automation, &labels);
                match planrs_automation::analyze(&automation) {
                    Ok(analysis) => serde_json::json!({
                        "analysis": analysis,
                        "problems": [],
                        "listing": listing,
                    }),
                    Err(problems) => serde_json::json!({
                        "analysis": null,
                        "problems": planrs_automation::labelled_problems(problems, &labels),
                        "listing": listing,
                    }),
                }
            }
        };
        serde_json::to_string(&report).map_err(js_error)
    }

    /// Runs an automation against values gathered from the documents it
    /// names (FR-AUTO-044): `stored_json` is `[{ document?, block?, property,
    /// value, changed?, old? }]` (`block` with `property` a field of a block
    /// of the automation's document, DR-0066; `changed` with `old`, the value before the change
    /// that fired it, `null` for none: FR-AUTO-053),
    /// `members_json` the members of its lists by the list's name, each a
    /// member's fields (`{ tasks: [{ checked: { name, document, type } }] }`,
    /// DR-0065; `{}` for none), `members_before_json` the members each list
    /// held before the change, which a list gets and loses members by and
    /// `old` reads (DR-0066; a list it does not name held what it holds
    /// now, `{}` for all),
    /// `fired_json` `{ kind: "schedule" }` for a schedule; for a change
    /// anything else, and the trigger it fires is told from the changed
    /// values (FR-AUTO-056). An entry's label (a block's `label`, rich
    /// text) is read as the plain text it shows, as inside the write
    /// (FR-AUTO-040). Returns `{ outcome: "ran", writes }`,
    /// `{ outcome: "skipped", condition }`, `{ outcome: "failed", problems }`,
    /// or `{ outcome: "idle" }` when the change fires none of its triggers;
    /// nothing is written.
    #[wasm_bindgen(js_name = runAutomation)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    #[expect(
        clippy::too_many_arguments,
        reason = "a WASM export takes each input as its own JSON string or number"
    )]
    pub fn run_automation(
        definition_json: &str,
        stored_json: &str,
        members_json: &str,
        members_before_json: &str,
        fired_json: &str,
        now: f64,
        page: &str,
        handles_json: &str,
        labels_json: &str,
    ) -> Result<String, JsValue> {
        #[derive(serde::Deserialize)]
        struct Stored {
            #[serde(default)]
            document: Option<String>,
            /// A block of the automation's document whose field `property`
            /// is (DR-0066).
            #[serde(default)]
            block: Option<String>,
            property: String,
            value: serde_json::Value,
            #[serde(default)]
            changed: bool,
            #[serde(default)]
            old: serde_json::Value,
        }
        let definition: serde_json::Value =
            serde_json::from_str(definition_json).map_err(js_error)?;
        let automation = handed_automation(&definition, page, handles_json, None)
            .map_err(|error| JsValue::from_str(&error))?;
        let labels: BTreeMap<String, String> =
            serde_json::from_str(labels_json).map_err(js_error)?;
        let members: planrs_automation::Members =
            serde_json::from_str(members_json).map_err(js_error)?;
        let before: planrs_automation::Members =
            serde_json::from_str(members_before_json).map_err(js_error)?;
        let mut block_types: HashMap<String, String> = HashMap::new();
        for (handle_name, handle) in &automation.context {
            match handle {
                planrs_automation::Handle::Property {
                    block: Some(id), ..
                } if handle.source_kind() == Some("cell") => {
                    block_types.insert(id.clone(), "row".to_owned());
                }
                planrs_automation::Handle::Object { fields, .. }
                    if handle.source_kind() == Some("row") =>
                {
                    for slot in fields.values() {
                        if let Some(id) = &slot.block {
                            block_types.insert(id.clone(), "row".to_owned());
                        }
                    }
                }
                planrs_automation::Handle::List { .. } if handle.source_kind() == Some("table") => {
                    for list in [members.get(handle_name), before.get(handle_name)]
                        .into_iter()
                        .flatten()
                    {
                        for row in list {
                            for slot in row.values() {
                                if let Some(id) = &slot.block {
                                    block_types.insert(id.clone(), "row".to_owned());
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        let stored: Vec<Stored> = serde_json::from_str(stored_json).map_err(js_error)?;
        let mut values = BTreeMap::new();
        let mut previous = BTreeMap::new();
        for entry in stored {
            // A block's field as a run reads it: an entry's label as text;
            // a table row's typed cell untouched.
            let block_type = entry
                .block
                .as_deref()
                .and_then(|id| block_types.get(id).map(String::as_str));
            let read = |value: serde_json::Value| match &entry.block {
                Some(_) => automation_field_value(block_type, &entry.property, value)
                    .unwrap_or(serde_json::Value::Null),
                None => value,
            };
            let old = read(entry.old);
            let value = read(entry.value);
            let location = match entry.block {
                Some(block) => planrs_automation::Location::field(block, entry.property),
                None => planrs_automation::Location::property(entry.document, entry.property),
            };
            if entry.changed {
                previous.insert(location.clone(), (!old.is_null()).then_some(old));
            }
            if !value.is_null() {
                values.insert(location, value);
            }
        }
        keep_changed_labels(&values, &mut previous, &block_types);
        let fired: serde_json::Value = serde_json::from_str(fired_json).map_err(js_error)?;
        let scheduled = fired.get("kind").and_then(serde_json::Value::as_str) == Some("schedule");
        let fired = if scheduled {
            planrs_automation::Fired::Schedule
        } else if let Some(fired) =
            planrs_automation::fired_in(&automation, &values, &previous, &members, &before)
        {
            fired
        } else {
            return Ok(r#"{"outcome":"idle"}"#.to_owned());
        };
        #[expect(
            clippy::cast_possible_truncation,
            reason = "milliseconds since the epoch fit an i64 for millions of years"
        )]
        let now = now as i64;
        let report = match planrs_automation::run_in(
            &automation,
            &values,
            &previous,
            &members,
            &before,
            &fired,
            now,
        ) {
            Ok(outcome) => serde_json::to_value(outcome).map_err(js_error)?,
            Err(failure) => {
                let mut names = planrs_automation::labels_of(&automation);
                names.extend(labels);
                serde_json::json!({
                    "outcome": "failed",
                    "problems": planrs_automation::labelled_problems(failure.problems, &names),
                })
            }
        };
        serde_json::to_string(&report).map_err(js_error)
    }

    /// An automation read for a device's analysis or run (DR-0074 package
    /// E4a, P2d): one stored with rules resolved against `handles_json`, the
    /// handles the device found for its values by their generated names
    /// (`automationHandles` of each document it holds), on the page `page`.
    /// When `checked_other` is `Some`, an other-page property absent from
    /// `handles_json` is missing (`Lookup::Gone`, `FR-AUTO-123`) once its
    /// name was asked of that page (`checked_other`), and unloaded
    /// (`Lookup::Unloaded`, `FR-AUTO-222`) until then; when `None` (a run),
    /// every absent value is missing.
    fn handed_automation(
        value: &serde_json::Value,
        page: &str,
        handles_json: &str,
        checked_other: Option<&std::collections::BTreeSet<String>>,
    ) -> Result<planrs_automation::Automation, String> {
        let handles: BTreeMap<String, planrs_automation::Handle> =
            serde_json::from_str(handles_json).map_err(|error| error.to_string())?;
        let mut automation = planrs_automation::parse(value)?;
        planrs_automation::resolve(&mut automation, page, &|node| {
            let name = planrs_automation::dsl::document::value_name(node);
            if let Some(handle) = handles.get(&name) {
                return planrs_automation::Lookup::Found(handle.clone());
            }
            if let Some(checked) = checked_other
                && !page.is_empty()
                && node.doc != page
                && !node.doc.is_empty()
                && matches!(
                    node.at,
                    planrs_richtext::expression::ValueAt::Property { .. }
                )
                && !checked.contains(&name)
            {
                planrs_automation::Lookup::Unloaded
            } else {
                planrs_automation::Lookup::Gone
            }
        });
        Ok(automation)
    }

    /// An automation as a device's run gathers its values (DR-0074 package
    /// E4a): its values (`context`) and WHEN, derived from its rules and
    /// the handles the device found (`handles_json`), as JSON in the shape
    /// of one stored with WHEN, IF, and THEN; one stored so as it is.
    #[wasm_bindgen(js_name = resolveAutomation)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn resolve_automation(
        definition_json: &str,
        page: &str,
        handles_json: &str,
    ) -> Result<String, JsValue> {
        let definition: serde_json::Value =
            serde_json::from_str(definition_json).map_err(js_error)?;
        let automation = handed_automation(&definition, page, handles_json, None)
            .map_err(|error| JsValue::from_str(&error))?;
        serde_json::to_string(&automation).map_err(js_error)
    }

    /// DR-0074 package P2d (`FR-AUTO-222`): the pages other than `page` an
    /// automation's rules name values of, each with those values' generated
    /// names, as JSON `{ <page>: [<name>, …] }`; the device resolves each
    /// from that page's own document (`automationHandles`).
    #[wasm_bindgen(js_name = automationOtherPages)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn automation_other_pages(definition_json: &str, page: &str) -> Result<String, JsValue> {
        crate::expression::other_pages(definition_json, page)
            .map(|pages| pages.to_string())
            .map_err(|error| JsValue::from_str(&error))
    }

    /// DR-0070's name of a table row's field by its column's id
    /// (`v_col_<id>`), which a row's stored handle keys its fields by.
    #[wasm_bindgen(js_name = automationColumnName)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    #[must_use]
    pub fn automation_column_name(id: &str) -> String {
        planrs_automation::dsl::document::column_name(id)
    }

    /// The DSL's functions and operators, each `[types in] -> name ->
    /// [type out]`, as a JSON array (FR-AUTO-046).
    #[wasm_bindgen(js_name = automationFunctions)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn automation_functions() -> Result<String, JsValue> {
        serde_json::to_string(planrs_automation::dsl::functions()).map_err(js_error)
    }

    fn dsl_env(env_json: &str) -> Result<planrs_automation::dsl::Env, JsValue> {
        serde_json::from_str(env_json).map_err(js_error)
    }

    fn dsl_expected(expected_json: &str) -> Result<Option<planrs_automation::dsl::Type>, JsValue> {
        if expected_json.is_empty() || expected_json == "null" {
            return Ok(None);
        }
        serde_json::from_str(expected_json)
            .map(Some)
            .map_err(js_error)
    }

    /// Makes `catalog_json`, the plugins' catalog (`GET
    /// /api/plugins/catalog`: `{ plugins: [{ alias, name, summary?,
    /// functions }] }`), the one every check, completion, and analysis of
    /// this page reads, offline too (DR-0073, FR-AUTO-134).
    #[wasm_bindgen(js_name = setPluginCatalog)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn set_plugin_catalog(catalog_json: &str) -> Result<(), JsValue> {
        let catalog: planrs_automation::plugins::PluginCatalog =
            serde_json::from_str(catalog_json).map_err(js_error)?;
        planrs_automation::plugins::set_catalog(catalog);
        Ok(())
    }

    /// Checks an expression against the types of the names it may use
    /// (`env_json`: name to type) and the type it must give (`expected_json`,
    /// `null` for any): `{ type, type_name, understood, diagnostics }`,
    /// positions in UTF-16 code units (FR-AUTO-047). With `call` true, it is
    /// a Call action's value, one call of a plugin's command, and
    /// `expected_json` is not read (FR-AUTO-131).
    #[wasm_bindgen(js_name = checkExpression)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn check_expression(
        expression: &str,
        env_json: &str,
        expected_json: &str,
        call: Option<bool>,
    ) -> Result<String, JsValue> {
        let env = dsl_env(env_json)?;
        let checked = if call == Some(true) {
            planrs_automation::dsl::check_call(expression, &env)
        } else {
            planrs_automation::dsl::check(expression, &env, dsl_expected(expected_json)?.as_ref())
        };
        let type_name = checked.ty.name();
        let mut report = serde_json::to_value(&checked).map_err(js_error)?;
        if let Some(report) = report.as_object_mut() {
            report.insert("type_name".to_owned(), type_name.into());
        }
        serde_json::to_string(&report).map_err(js_error)
    }

    /// What can be written at `cursor` (a UTF-16 offset) of an expression:
    /// names, the fields of an object, and the functions that take the type
    /// before a `.`, as a JSON array (FR-AUTO-048).
    #[wasm_bindgen(js_name = completeExpression)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn complete_expression(
        expression: &str,
        cursor: usize,
        env_json: &str,
        expected_json: &str,
    ) -> Result<String, JsValue> {
        let completions = planrs_automation::dsl::complete(
            expression,
            cursor,
            &dsl_env(env_json)?,
            dsl_expected(expected_json)?.as_ref(),
        );
        serde_json::to_string(&completions).map_err(js_error)
    }

    /// DR-0074 decision 7: the expression field's `ProseMirror` JSON read
    /// as a document, `{ xml, canonical }` (the canonical JSON when it
    /// differs from the field's, `null` when not), or `{ error }`: see
    /// [`crate::expression::from_pm`]. Input past 32 KiB is refused unread.
    #[wasm_bindgen(js_name = expressionFromPm)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn expression_from_pm(pm_json: &str) -> String {
        crate::expression::from_pm(pm_json).to_string()
    }

    /// DR-0074 decision 7: a stored expression's XML as the field's JSON,
    /// `{ doc }`, or `{ error }` (`tooLarge`, `newer`, `damaged`): see
    /// [`crate::expression::to_pm`]. Input past 32 KiB is refused unread.
    #[wasm_bindgen(js_name = expressionToPm)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn expression_to_pm(xml: &str) -> String {
        crate::expression::to_pm(xml).to_string()
    }

    /// DR-0074 decision 9: the field's document checked in the For each
    /// whose item is named `item` (empty outside one) against the names'
    /// types and the type expected, every problem in positions and each
    /// message naming values by the labels handed (each generated name to
    /// its current name): see [`crate::expression::check`]. A document
    /// past 32 KiB is refused unread; types or labels that are not JSON of
    /// the language's types or of names throw.
    #[wasm_bindgen(js_name = checkExpressionDocument)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn check_expression_document(
        pm_json: &str,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::check(
            pm_json,
            env_json,
            expected_json,
            item_named(item),
            labels_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 decision 7: what can be written at `position` of the
    /// field's document, read in the For each whose item is named `item`
    /// (empty outside one), and where the caret is, each completion's words
    /// naming values by the labels handed: see
    /// [`crate::expression::complete`].
    #[wasm_bindgen(js_name = completeExpressionDocument)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn complete_expression_document(
        pm_json: &str,
        position: usize,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::complete(
            pm_json,
            position,
            env_json,
            expected_json,
            item_named(item),
            labels_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 package P3: a field of a rule checked as its rule reads it
    /// (`rule_json`: `{ header: true }` for the rule's header, `{ formula:
    /// true }`, or `{ on }`, the header's stored XML, for the rest; each
    /// with the automation's `page` and the clock `now`): see
    /// [`crate::expression::check_rule`]. The same answer as
    /// `checkExpressionDocument`'s.
    #[wasm_bindgen(js_name = checkRuleExpressionDocument)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn check_rule_expression_document(
        pm_json: &str,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
        rule_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::check_rule(
            pm_json,
            (env_json, expected_json),
            item_named(item),
            labels_json,
            rule_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 package P3 (`FR-AUTO-170`): what can be written at
    /// `position` of a rule's field, as `checkRuleExpressionDocument` reads
    /// `rule_json`: see [`crate::expression::complete_rule`].
    #[wasm_bindgen(js_name = completeRuleExpressionDocument)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn complete_rule_expression_document(
        pm_json: &str,
        position: usize,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
        rule_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::complete_rule(
            pm_json,
            position,
            (env_json, expected_json),
            item_named(item),
            labels_json,
            rule_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 decision 6: pasted Rhai read into a document, as code or,
    /// with `template` true, as a text value; or why nothing is pasted:
    /// see [`crate::expression::import`]. Text past 32 KiB is refused
    /// unread.
    #[wasm_bindgen(js_name = importExpression)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn import_expression(text: &str, item: &str, template: bool) -> String {
        crate::expression::import(text, item_named(item), template).to_string()
    }

    /// DR-0074 decisions 4 and 7: the Rhai the field's document generates,
    /// in the For each whose item is named `item` (empty outside one), what
    /// copying writes as plain text: see [`crate::expression::rhai`].
    #[wasm_bindgen(js_name = expressionRhai)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn expression_rhai(pm_json: &str, item: &str) -> String {
        crate::expression::rhai(pm_json, item_named(item)).to_string()
    }

    /// A For each's item name as JavaScript hands it: empty outside one.
    fn item_named(item: &str) -> Option<&str> {
        (!item.is_empty()).then_some(item)
    }

    /// DR-0068 (b): what a string a writer hands reads as under the limits
    /// `limits` (`root`, `body`, or `label`), as JSON: see
    /// [`crate::rich_text::parse`]. Throws only for a name of no limits.
    #[wasm_bindgen(js_name = richTextParse)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_parse(input: &str, limits: &str) -> Result<String, JsValue> {
        crate::rich_text::parse(input, limits)
            .map(|answer| answer.to_string())
            .map_err(js_error)
    }

    /// DR-0068 (b): a tree's XML text form, or why its JSON is not read,
    /// as JSON: see [`crate::rich_text::serialize_tree`].
    #[wasm_bindgen(js_name = richTextSerialize)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_serialize(tree_json: &str) -> String {
        crate::rich_text::serialize_tree(tree_json).to_string()
    }

    /// DR-0068 (b): what a tree reads as in the format, or why its JSON is
    /// not read, as JSON: see [`crate::rich_text::conform`].
    #[wasm_bindgen(js_name = richTextConform)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_conform(tree_json: &str) -> String {
        crate::rich_text::conform(tree_json).to_string()
    }

    /// DR-0068 (b): whether a tree lying where `scope` says (`value`,
    /// `body`, or `labels`) is the format exactly: see
    /// [`crate::rich_text::is_canonical_v1`]. Throws only for a name of no
    /// scope.
    #[wasm_bindgen(js_name = richTextIsCanonicalV1)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_is_canonical_v1(tree_json: &str, scope: &str) -> Result<bool, JsValue> {
        crate::rich_text::is_canonical_v1(tree_json, scope).map_err(js_error)
    }

    /// DR-0068 (b): a tree's plain text, or why its JSON is not read, as
    /// JSON: see [`crate::rich_text::plain`].
    #[wasm_bindgen(js_name = richTextPlain)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_plain(tree_json: &str) -> String {
        crate::rich_text::plain(tree_json).to_string()
    }

    /// DR-0068 (b), (c): a tree's `ProseMirror` JSON, or why its JSON is
    /// not read, as JSON: see [`crate::rich_text::to_pm`].
    #[wasm_bindgen(js_name = richTextToPmJson)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_to_pm_json(tree_json: &str) -> String {
        crate::rich_text::to_pm(tree_json).to_string()
    }

    /// DR-0068 (b), (c): `ProseMirror` JSON read as a tree under the limits
    /// `limits`, or why it is not, as JSON: see
    /// [`crate::rich_text::from_pm`]. Throws only for a name of no limits.
    #[wasm_bindgen(js_name = richTextFromPmJson)]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_from_pm_json(json: &str, limits: &str) -> Result<String, JsValue> {
        crate::rich_text::from_pm(json, limits)
            .map(|answer| answer.to_string())
            .map_err(js_error)
    }

    /// DR-0068 (i): the vocabulary, as `names.json` freezes it, as JSON.
    #[wasm_bindgen(js_name = richTextNames)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn rich_text_names() -> String {
        crate::rich_text::names().to_string()
    }

    fn js_error(error: impl std::fmt::Display) -> JsValue {
        JsValue::from_str(&error.to_string())
    }
}

#[cfg(test)]
mod tests {
    //! CRDT document requirements.
    //!
    //! - Page title and custom properties live in the reserved `properties`
    //!   map, outside shaped sections. Each property is its own map entry, so
    //!   concurrent/offline edits merge per key. Structural keys
    //!   (`content_type`, `folder`, `parent`) are rejected and never enter the
    //!   CRDT.
    //! - A page body is a map of opaque blocks by id and a list of ids that
    //!   orders them (DR-0058). Snapshot order is the list's, each id at its
    //!   first place. The server does not interpret block contents.
    //! - Section types are `string`, `number`, `boolean`, `array`, `reference`,
    //!   `date`, `datetime_tz`, and `view`; `null` is not a type. Dates use
    //!   `YYYY-MM-DD`, timezone-aware datetimes use RFC 3339.
    //! - References use `{"$ref":"<document-uuid>"}` with an optional
    //!   `section`/`sections`; the latest state is always referenced. A
    //!   checklist annotation may also carry a small `indent` depth. Arrays
    //!   contain scalars or reference annotations, not nested objects/arrays.
    //!   Shape definitions are immutable.
    //! - A `view` section declares a content type and the child sections it
    //!   renders; its value is an array of reference annotations.
    //! - Outgoing rich-text references are computed at runtime, not persisted as
    //!   a page property.

    use super::*;
    use planrs_automation::plugins::PluginAnswers;
    use serde_json::json;

    fn note_document() -> CrdtDocument {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "note".into(),
                BTreeMap::from([("title".into(), SectionType::String)]),
            )
            .unwrap();
        document
    }

    #[test]
    fn concurrent_yrs_updates_converge() {
        let seed = note_document().encode_state();
        let mut left = CrdtDocument::new();
        let mut right = CrdtDocument::new();
        left.apply_update(&seed).unwrap();
        right.apply_update(&seed).unwrap();

        left.set_section(&SetSection {
            section: "title".into(),
            value: Value::String("left".into()),
        })
        .unwrap();
        right
            .set_section(&SetSection {
                section: "title".into(),
                value: Value::String("right".into()),
            })
            .unwrap();

        let left_update = left.encode_state();
        let right_update = right.encode_state();
        left.apply_update(&right_update).unwrap();
        right.apply_update(&left_update).unwrap();

        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    }

    #[test]
    fn inline_reference_label_updates_reach_snapshot_and_upstream_replica() {
        let section_id = planrs_api::PageSectionId::new().to_string();
        let target_id = planrs_api::DocumentId::new().to_string();
        let reference_section = |label: &str| {
            json!({
                "id": section_id,
                "type": "text",
                "value": format!(
                    "<p>See <span data-doc-ref=\"{target_id}\" data-doc-property=\"title\" class=\"document-reference\">{label}</span></p>"
                ),
            })
        };

        let mut source = CrdtDocument::new();
        source
            .define_shape(
                "page".into(),
                BTreeMap::from([
                    ("checklist".into(), SectionType::Array),
                    ("scratch".into(), SectionType::String),
                ]),
            )
            .unwrap();
        source
            .set_page_blocks(&Value::Array(vec![reference_section("Cached title")]))
            .unwrap();

        let mut upstream = CrdtDocument::new();
        upstream.apply_update(&source.encode_state()).unwrap();

        source
            .set_page_block(0, &reference_section("Resolved title"))
            .unwrap();

        let snapshot = source.snapshot().unwrap();
        assert_eq!(
            snapshot.blocks[0]["value"],
            reference_section("Resolved title")["value"]
        );
        assert!(
            snapshot.blocks[0]["value"]
                .as_str()
                .unwrap()
                .contains("Resolved title")
        );

        upstream.apply_update(&source.encode_state()).unwrap();
        let upstream_snapshot = upstream.snapshot().unwrap();
        assert_eq!(
            upstream_snapshot.blocks[0]["value"],
            reference_section("Resolved title")["value"]
        );
        assert_eq!(
            upstream_snapshot.blocks[0]["value"],
            snapshot.blocks[0]["value"]
        );
    }

    #[test]
    fn section_changes_are_reported_without_scanning_the_document() {
        let mut document = note_document();
        document.take_section_changes();
        document
            .set_section(&SetSection {
                section: "title".into(),
                value: Value::String("updated".into()),
            })
            .unwrap();

        assert_eq!(document.take_section_changes(), vec!["title"]);
        assert_eq!(
            document.get_section("title").unwrap(),
            Some(Value::String("updated".into()))
        );
    }

    #[test]
    fn properties_are_not_shaped_sections_and_merge_per_key() {
        let mut left = CrdtDocument::new();
        let mut right = CrdtDocument::new();
        left.set_property("status", &serde_json::json!("Draft"))
            .unwrap();
        right
            .set_property("title", &serde_json::json!("Notes"))
            .unwrap();

        let left_update = left.encode_state();
        let right_update = right.encode_state();
        left.apply_update(&right_update).unwrap();
        right.apply_update(&left_update).unwrap();

        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
        assert_eq!(
            left.get_properties().unwrap().get("status"),
            Some(&serde_json::json!("Draft"))
        );
        assert_eq!(
            left.get_properties().unwrap().get("title"),
            Some(&serde_json::json!("Notes"))
        );

        let mut shaped = CrdtDocument::new();
        shaped
            .define_shape(
                "page".into(),
                BTreeMap::from([("title".into(), SectionType::String)]),
            )
            .unwrap();
        assert!(matches!(
            shaped.set_section(&SetSection {
                section: PROPERTIES_SECTION.into(),
                value: serde_json::json!({"status": "Draft"}),
            }),
            Err(CrdtError::UnknownSection { .. })
        ));
    }

    #[test]
    fn property_changes_are_reported_as_the_reserved_section() {
        let mut document = CrdtDocument::new();
        document.take_section_changes();
        document
            .set_property("status", &serde_json::json!("Draft"))
            .unwrap();

        assert_eq!(
            document.take_section_changes(),
            vec![PROPERTIES_SECTION.to_string()]
        );
        assert_eq!(
            document.get_section(PROPERTIES_SECTION).unwrap(),
            Some(serde_json::json!({"status": "Draft"}))
        );
    }

    // Requirement: structural metadata (`content_type`, `folder`, `parent`) is
    // deliberately not part of the CRDT properties map, so folder moves and
    // permission checks stay server-authoritative.
    #[test]
    fn structural_properties_are_rejected_by_the_crdt() {
        let mut document = CrdtDocument::new();
        assert!(matches!(
            document.set_property("   ", &serde_json::json!("value")),
            Err(CrdtError::EmptyName(_))
        ));
        for key in STRUCTURAL_PROPERTY_KEYS {
            assert!(matches!(
                document.set_property(key, &serde_json::json!("value")),
                Err(CrdtError::StructuralProperty(_))
            ));
            assert!(matches!(
                document.remove_property(key),
                Err(CrdtError::StructuralProperty(_))
            ));
        }
    }

    // Requirement: a reference points at the latest state of a document. It
    // may select one section or several; the server preserves the annotation
    // without fetching or verifying the target.
    #[test]
    fn reference_sections_allow_a_document_or_section_target_only() {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "article".into(),
                BTreeMap::from([("related".into(), SectionType::Reference)]),
            )
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "section": "displayName"
                }),
            })
            .unwrap();
        assert_eq!(
            document.get_section("related").unwrap(),
            Some(serde_json::json!({
                "$ref": "document-uuid",
                "section": "displayName"
            }))
        );
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "sections": ["done", "label"]
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "property": "status"
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "properties": ["status", "owner"]
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "properties": {"label": "title", "done": "completed"}
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "properties": {"label": "title", "done": "completed"},
                    "indent": 2
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "indent": 0
                }),
            })
            .unwrap();

        for value in [
            serde_json::json!({}),
            serde_json::json!({"$ref": ""}),
            serde_json::json!({"$ref": "document-uuid", "section": ""}),
            serde_json::json!({"$ref": "document-uuid", "sections": []}),
            serde_json::json!({"$ref": "document-uuid", "sections": ["done", ""]}),
            serde_json::json!({"$ref": "document-uuid", "sections": "done"}),
            serde_json::json!({"$ref": "document-uuid", "property": ""}),
            serde_json::json!({"$ref": "document-uuid", "properties": []}),
            serde_json::json!({"$ref": "document-uuid", "properties": ["status", ""]}),
            serde_json::json!({"$ref": "document-uuid", "properties": "status"}),
            serde_json::json!({"$ref": "document-uuid", "properties": {}}),
            serde_json::json!({"$ref": "document-uuid", "properties": {"label": ""}}),
            serde_json::json!({"$ref": "document-uuid", "properties": {"label": 1}}),
            serde_json::json!({"$ref": "document-uuid", "section": "done", "sections": ["label"]}),
            serde_json::json!({"$ref": "document-uuid", "object_id": "old-model"}),
            serde_json::json!({"$ref": "document-uuid", "version": 1}),
            serde_json::json!({"$ref": "document-uuid", "section": "name", "extra": true}),
            serde_json::json!({"$ref": "document-uuid", "indent": -1}),
            serde_json::json!({"$ref": "document-uuid", "indent": 1.5}),
            serde_json::json!({"$ref": "document-uuid", "indent": "2"}),
            serde_json::json!({"$ref": "document-uuid", "indent": 4}),
            serde_json::json!({"$ref": "document-uuid", "indent": 1, "section": "name"}),
            serde_json::json!({"$ref": "document-uuid", "indent": 1, "extra": true}),
        ] {
            let result = document.set_section(&SetSection {
                section: "related".into(),
                value,
            });
            assert!(matches!(result, Err(CrdtError::InvalidValue { .. })));
        }
    }

    // Requirement: arrays contain scalar values or reference annotations, not
    // nested objects or arrays.
    #[test]
    fn arrays_do_not_embed_objects_or_nested_arrays() {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "table".into(),
                BTreeMap::from([("refs".into(), SectionType::Array)]),
            )
            .unwrap();
        document
            .set_section(&SetSection {
                section: "refs".into(),
                value: serde_json::json!([
                    {"$ref":"document-uuid","section":"title"},
                    {"$ref":"other-document","sections":["title","body"]}
                ]),
            })
            .unwrap();
        assert!(matches!(
            document.set_section(&SetSection {
                section: "refs".into(),
                value: serde_json::json!([{"embedded": true}]),
            }),
            Err(CrdtError::InvalidValue { .. })
        ));
    }

    /// A peer that writes Yrs directly, without the validating API.
    #[cfg(not(target_arch = "wasm32"))]
    /// The text of a rich-text root of `peer`, made when there is none.
    fn body_text(peer: &Doc) -> yrs::XmlTextRef {
        use yrs::XmlFragment as _;
        let fragment = peer.get_or_insert_xml_fragment("text:body");
        let existing = fragment.get(&peer.transact(), 0);
        match existing {
            Some(yrs::XmlOut::Text(text)) => text,
            _ => fragment.insert(&mut peer.transact_mut(), 0, yrs::XmlTextPrelim::new("")),
        }
    }

    fn raw_peer(server: &CrdtDocument) -> (Doc, MapRef) {
        let peer = Doc::new();
        let sections = peer.get_or_insert_map(SECTIONS_ROOT);
        peer.transact_mut()
            .apply_update(Update::decode_v1(&server.encode_state()).unwrap())
            .unwrap();
        (peer, sections)
    }

    // NFR-RELIABILITY-025: maps hold plain values. A shared type is refused
    // as an entry of one, whether the update names the map or puts the type
    // in the place of an entry the map already has.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_shared_type_is_never_an_entry_of_a_map() {
        let mut server = CrdtDocument::new();
        server
            .define_shape(
                "table".into(),
                BTreeMap::from([("refs".into(), SectionType::Array)]),
            )
            .unwrap();
        server
            .set_section(&SetSection {
                section: "refs".into(),
                value: json!([]),
            })
            .unwrap();
        server.set_property("status", &json!("draft")).unwrap();
        server
            .set_page_blocks(&json!([{ "id": "b", "type": "text", "value": "" }]))
            .unwrap();
        // Roots the core knows nothing of, as a browser makes them: a map
        // and a list, each holding a plain value.
        let (peer, _) = raw_peer(&server);
        let before = peer.transact().state_vector();
        peer.get_or_insert_map("map:anything")
            .insert(&mut peer.transact_mut(), "k", "plain");
        peer.get_or_insert_array("list:anything")
            .push_back(&mut peer.transact_mut(), "plain");
        let plain = peer.transact().encode_state_as_update_v1(&before);
        apply_delta(&mut server, &plain).unwrap();
        let state = server.encode_state();

        // A new entry: its update names the map, and is refused unread.
        let (peer, sections) = raw_peer(&server);
        let before = peer.transact().state_vector();
        sections.insert(
            &mut peer.transact_mut(),
            "more",
            yrs::ArrayPrelim::default(),
        );
        let named = peer.transact().encode_state_as_update_v1(&before);
        assert!(matches!(
            apply_delta(&mut server, &named),
            Err(CrdtError::InvalidUpdate(_))
        ));
        assert_eq!(server.encode_state(), state);

        // In the place of an entry, or next to an element: the update names
        // only the item it follows, so the document tells where that lies.
        // Refused before anything is applied, whatever the root is called.
        let beside = |root: &str, key: Option<&str>| {
            let (peer, _) = raw_peer(&server);
            let before = peer.transact().state_vector();
            let text = yrs::XmlTextPrelim::new("text");
            match key {
                Some(key) => {
                    peer.get_or_insert_map(root)
                        .insert(&mut peer.transact_mut(), key, text);
                }
                None => {
                    peer.get_or_insert_array(root)
                        .insert(&mut peer.transact_mut(), 1, text);
                }
            }
            peer.transact().encode_state_as_update_v1(&before)
        };
        for (root, key) in [
            (SECTIONS_ROOT, Some("refs")),
            (PROPERTIES_ROOT, Some("status")),
            (PAGE_BLOCKS_ROOT, Some("b")),
            ("map:anything", Some("k")),
            (PAGE_BLOCK_ORDER_ROOT, None),
            ("list:anything", None),
        ] {
            let replaced = beside(root, key);
            let mut copy = CrdtDocument::restore(&state, &[]).unwrap();
            assert!(
                matches!(
                    copy.check_update(&decode_update(&replaced).unwrap()),
                    Err(CrdtError::InvalidUpdate(message)) if message.contains("plain values")
                ),
                "{root}"
            );
            assert!(apply_delta(&mut copy, &replaced).is_err(), "{root}");
            assert_eq!(held(&copy), held(&server), "{root}");
        }
        // A device, which reads no update before Yrs does, still refuses
        // one in the roots its snapshot reads.
        for (root, key) in [(SECTIONS_ROOT, "refs"), (PROPERTIES_ROOT, "status")] {
            let mut device = CrdtDocument::restore(&state, &[]).unwrap();
            assert!(
                device.apply_update(&beside(root, Some(key))).is_err(),
                "{root}"
            );
            assert_eq!(held(&device), held(&server), "{root}");
        }

        // Next to an element of rich text, a type is where types belong.
        let (peer, _) = raw_peer(&server);
        body_text(&peer);
        let first = peer
            .transact()
            .encode_state_as_update_v1(&server.state_vector());
        apply_delta(&mut server, &first).unwrap();
        let before = peer.transact().state_vector();
        {
            use yrs::XmlFragment as _;
            peer.get_or_insert_xml_fragment("text:body").insert(
                &mut peer.transact_mut(),
                1,
                yrs::XmlTextPrelim::new("second"),
            );
        }
        let second = peer.transact().encode_state_as_update_v1(&before);
        assert!(!decode_update(&second).unwrap().type_anchors.is_empty());
        apply_delta(&mut server, &second).unwrap();
    }

    // NFR-RELIABILITY-029
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_document_holds_a_bounded_number_of_roots() {
        let mut server = CrdtDocument::new();
        let peer = Doc::new();
        let held = server.root_count();
        // As many roots as fit, each holding one value.
        {
            let mut txn = peer.transact_mut();
            for index in held..MAX_ROOTS {
                txn.get_or_insert_map(format!("map:{index}"))
                    .insert(&mut txn, "k", 1);
            }
        }
        let full = peer
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        apply_delta(&mut server, &full).unwrap();
        assert_eq!(server.root_count(), MAX_ROOTS);

        // One more is refused; a value in a root it has is not.
        let before = peer.transact().state_vector();
        peer.get_or_insert_map("map:one-more")
            .insert(&mut peer.transact_mut(), "k", 1);
        let more = peer.transact().encode_state_as_update_v1(&before);
        assert!(matches!(
            apply_delta(&mut server, &more),
            Err(CrdtError::InvalidUpdate(message)) if message.contains("roots")
        ));
    }

    /// Applies update bytes as the server does and returns the delta.
    #[cfg(not(target_arch = "wasm32"))]
    fn apply_delta(server: &mut CrdtDocument, update: &[u8]) -> Result<Option<Vec<u8>>, CrdtError> {
        server.apply_update_and_encode_delta(decode_update(update)?)
    }

    /// The clock ranges of an id set per client, merged and in order, so
    /// sets built differently compare equal.
    fn id_ranges(set: &yrs::IdSet) -> BTreeMap<u64, Vec<std::ops::Range<u32>>> {
        set.iter()
            .map(|(client, ranges)| {
                let mut sorted = ranges.iter().cloned().collect::<Vec<_>>();
                sorted.sort_unstable_by_key(|range| range.start);
                let mut merged: Vec<std::ops::Range<u32>> = Vec::new();
                for range in sorted {
                    match merged.last_mut() {
                        Some(last) if range.start <= last.end => last.end = last.end.max(range.end),
                        _ => merged.push(range),
                    }
                }
                (client.get(), merged)
            })
            .filter(|(_, ranges)| !ranges.is_empty())
            .collect()
    }

    type Held = (
        StateVector,
        BTreeMap<u64, Vec<std::ops::Range<u32>>>,
        CrdtSnapshot,
    );

    /// What a document holds, comparable across documents: the entries of a
    /// JSON map inside an encoded state are in no fixed order.
    fn held(document: &CrdtDocument) -> Held {
        (
            document.state_vector(),
            id_ranges(
                decode_update(&document.encode_state())
                    .unwrap()
                    .delete_set(),
            ),
            document.snapshot().unwrap(),
        )
    }

    // NFR-RELIABILITY-015: the stored delta is the update the client's
    // update made on the server: the items it added and only its own
    // deletions, however many deletions the document already holds.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_delta_carries_only_the_deletions_its_update_made() {
        use yrs::Text as _;

        let mut server = note_document();
        let (peer, _) = raw_peer(&server);
        let text = body_text(&peer);
        text.push(&mut peer.transact_mut(), &"x".repeat(200));
        for index in (0..100).rev() {
            text.remove_range(&mut peer.transact_mut(), index * 2, 1);
        }
        let history = peer
            .transact()
            .encode_state_as_update_v1(&server.state_vector());
        apply_delta(&mut server, &history).unwrap().unwrap();

        // An insert, sent as the state since the client's last one: its
        // bytes carry every deletion the document holds.
        let before = peer.transact().state_vector();
        text.push(&mut peer.transact_mut(), "tail");
        let insert = peer.transact().encode_state_as_update_v1(&before);
        assert!(!decode_update(&insert).unwrap().delete_set().is_empty());
        let delta = apply_delta(&mut server, &insert).unwrap().unwrap();
        assert!(decode_update(&delta).unwrap().delete_set().is_empty());
        assert!(
            delta.len() <= insert.len(),
            "{} > {}",
            delta.len(),
            insert.len()
        );

        // An insert and a deletion in one transaction: the delta carries
        // exactly that deletion.
        let before = peer.transact().state_vector();
        let own = {
            let mut txn = peer.transact_mut();
            text.push(&mut txn, "more");
            text.remove_range(&mut txn, 0, 1);
            txn.commit();
            txn.encode_update_v1()
        };
        let both = peer.transact().encode_state_as_update_v1(&before);
        let delta = apply_delta(&mut server, &both).unwrap().unwrap();
        let deleted = id_ranges(decode_update(&delta).unwrap().delete_set());
        assert_eq!(
            deleted,
            id_ranges(decode_update(&own).unwrap().delete_set())
        );
        assert_eq!(deleted.values().map(Vec::len).sum::<usize>(), 1);
        assert_eq!(server.state_vector(), peer.transact().state_vector());
    }

    // FR-COLLAB-020: an update that adds nothing the document lacks, a
    // replay or the empty update, is a no-op: there is nothing to store.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn an_update_that_adds_nothing_is_a_no_op() {
        use yrs::Text as _;

        let mut server = note_document();
        let (peer, _) = raw_peer(&server);
        let before = peer.transact().state_vector();
        let text = body_text(&peer);
        text.push(&mut peer.transact_mut(), "hello");
        text.remove_range(&mut peer.transact_mut(), 0, 1);
        let update = peer.transact().encode_state_as_update_v1(&before);
        assert!(apply_delta(&mut server, &update).unwrap().is_some());

        let state = server.encode_state();
        let vector = server.state_vector();
        assert_eq!(apply_delta(&mut server, &update), Ok(None));
        assert_eq!(apply_delta(&mut server, &EMPTY_UPDATE), Ok(None));
        assert_eq!(server.state_vector(), vector);
        assert_eq!(server.encode_state(), state);
    }

    // FR-COLLAB-021, NFR-RELIABILITY-016: an update that skips changes the
    // document does not have is refused before it is applied, leaving the
    // document untouched: items past a client's clock, or deletions of
    // items the document never received. Deleting its own items is no gap.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn an_update_that_skips_clocks_is_refused_without_changing_the_document() {
        use yrs::Text as _;

        let mut server = note_document();
        let (peer, _) = raw_peer(&server);
        let text = body_text(&peer);
        text.push(&mut peer.transact_mut(), "first");
        let before = peer.transact().state_vector();
        text.push(&mut peer.transact_mut(), " second");
        let gapped = peer.transact().encode_state_as_update_v1(&before);
        let before = peer.transact().state_vector();
        text.remove_range(&mut peer.transact_mut(), 0, 2);
        let unknown_deletion = peer.transact().encode_state_as_update_v1(&before);

        let state = server.encode_state();
        let vector = server.state_vector();
        for update in [&gapped, &unknown_deletion] {
            assert_eq!(
                server.check_update(&decode_update(update).unwrap()),
                Err(CrdtError::MissingPredecessors)
            );
            assert_eq!(
                apply_delta(&mut server, update),
                Err(CrdtError::MissingPredecessors)
            );
            assert_eq!(server.state_vector(), vector);
            assert_eq!(server.encode_state(), state);
        }

        let (other, _) = raw_peer(&server);
        let before = other.transact().state_vector();
        let text = body_text(&other);
        {
            let mut txn = other.transact_mut();
            text.push(&mut txn, "abc");
            text.remove_range(&mut txn, 1, 1);
        }
        let self_contained = other.transact().encode_state_as_update_v1(&before);
        assert_eq!(
            server.check_update(&decode_update(&self_contained).unwrap()),
            Ok(())
        );
        assert!(apply_delta(&mut server, &self_contained).unwrap().is_some());
    }

    // FR-COLLAB-021, NFR-RELIABILITY-016: an update whose items build on
    // another client's item the document lacks skips no clock of its own;
    // it is refused once applied.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn an_update_built_on_another_clients_missing_item_is_refused() {
        use yrs::Text as _;

        let mut server = note_document();
        let (author, _) = raw_peer(&server);
        let (editor, _) = raw_peer(&server);
        body_text(&author).push(&mut author.transact_mut(), "first");
        let typed = author
            .transact()
            .encode_state_as_update_v1(&server.state_vector());
        editor
            .transact_mut()
            .apply_update(Update::decode_v1(&typed).unwrap())
            .unwrap();
        let text = body_text(&editor);
        let before = editor.transact().state_vector();
        text.push(&mut editor.transact_mut(), " second");
        let built_on =
            decode_update(&editor.transact().encode_state_as_update_v1(&before)).unwrap();

        assert_eq!(server.check_update(&built_on), Ok(()));
        assert_eq!(
            server.apply_update_and_encode_delta(built_on),
            Err(CrdtError::MissingPredecessors)
        );
    }

    // NFR-RELIABILITY-017: a stored state may still carry data parked for
    // missing predecessors. Restoring drops it, so the document holds no
    // missing updates, and a later gapped update is still refused.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn restoring_drops_updates_parked_for_missing_predecessors() {
        use yrs::Text as _;

        let mut server = note_document();
        let base = server.encode_state();
        let base_held = held(&server);
        let (peer, _) = raw_peer(&server);
        let text = body_text(&peer);
        text.push(&mut peer.transact_mut(), "first");
        let before = peer.transact().state_vector();
        text.push(&mut peer.transact_mut(), " second");
        let gapped = peer.transact().encode_state_as_update_v1(&before);
        server.apply_update_unchecked(&gapped).unwrap();
        assert!(server.doc.transact().has_missing_updates());

        let before = peer.transact().state_vector();
        text.push(&mut peer.transact_mut(), " third");
        let later = peer.transact().encode_state_as_update_v1(&before);
        for mut restored in [
            CrdtDocument::restore(&server.encode_state(), &[]).unwrap(),
            CrdtDocument::restore(&base, std::slice::from_ref(&gapped)).unwrap(),
        ] {
            assert!(!restored.doc.transact().has_missing_updates());
            assert_eq!(restored.state_vector(), server.state_vector());
            assert_eq!(held(&restored), base_held);
            assert_eq!(
                apply_delta(&mut restored, &later),
                Err(CrdtError::MissingPredecessors)
            );
        }
    }

    // NFR-RELIABILITY-015: recorded local edits carry only the deletions
    // they made, not the document's earlier ones, and bring a peer holding
    // the earlier state to the same state.
    #[test]
    fn recorded_edits_carry_only_their_own_deletions() {
        let mut source = CrdtDocument::new();
        source
            .set_page_blocks(&json!([
                { "id": "a", "type": "text", "value": "a" },
                { "id": "b", "type": "text", "value": "b" },
                { "id": "c", "type": "text", "value": "c" },
                { "id": "d", "type": "text", "value": "d" }
            ]))
            .unwrap();
        source.remove_page_block(1).unwrap();
        source.remove_page_block(2).unwrap();
        assert!(
            !decode_update(&source.encode_state())
                .unwrap()
                .delete_set()
                .is_empty()
        );
        let mut peer = CrdtDocument::restore(&source.encode_state(), &[]).unwrap();

        source.enable_update_recording();
        assert_eq!(source.take_recorded_update().unwrap(), EMPTY_UPDATE);
        source
            .insert_page_block(1, &json!({ "id": "x", "type": "text", "value": "x" }))
            .unwrap();
        source.remove_page_block(1).unwrap();
        let taken = source.take_recorded_update().unwrap();
        let decoded = decode_update(&taken).unwrap();
        let deleted = id_ranges(decoded.delete_set());
        assert!(!deleted.is_empty());
        assert_eq!(deleted, id_ranges(&decoded.insertions(true)));
        assert_eq!(source.take_recorded_update().unwrap(), EMPTY_UPDATE);

        peer.apply_update(&taken).unwrap();
        assert_eq!(held(&peer), held(&source));
    }

    // A refused update leaves the document as it was (E7), and leaves the
    // recorded edits as they were: it is no local edit. Later edits are
    // still recorded.
    #[test]
    fn a_refused_update_leaves_the_document_and_its_recorded_edits() {
        let mut document = note_document();
        let mut peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        document.enable_update_recording();
        document
            .set_section(&SetSection {
                section: "title".into(),
                value: json!("first"),
            })
            .unwrap();

        // A peer overwrites the title with a value of the wrong type.
        let (writer, sections) = raw_peer(&document);
        let before = writer.transact().state_vector();
        sections.insert(&mut writer.transact_mut(), "title", true);
        let invalid = writer.transact().encode_state_as_update_v1(&before);
        let state = held(&document);
        assert!(matches!(
            document.apply_update(&invalid),
            Err(CrdtError::InvalidValue { .. })
        ));
        assert_eq!(held(&document), state);

        document.set_property("status", &json!("draft")).unwrap();
        let taken = document.take_recorded_update().unwrap();
        let inserted = id_ranges(&decode_update(&taken).unwrap().insertions(true));
        assert!(!inserted.contains_key(&writer.client_id().get()));
        peer.apply_update(&taken).unwrap();
        assert_eq!(held(&peer), held(&document));
        assert_eq!(peer.get_properties().unwrap()["status"], json!("draft"));
    }

    // FR-COLLAB-021: the server stores only updates it can integrate. An
    // update whose predecessors are missing would be parked by Yrs and
    // carried, unvalidated, in every later state.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn an_update_with_missing_predecessors_is_refused() {
        use yrs::Text as _;

        let mut server = note_document();
        let (peer, _) = raw_peer(&server);
        let text = body_text(&peer);

        text.push(&mut peer.transact_mut(), "first");
        let before = peer.transact().state_vector();
        text.push(&mut peer.transact_mut(), " second");
        let gapped = peer.transact().encode_state_as_update_v1(&before);

        assert_eq!(
            apply_delta(&mut server, &gapped),
            Err(CrdtError::MissingPredecessors)
        );
    }

    // Requirement: a `view` section renders a list of referenced documents. It
    // declares a content type for the front end and the child sections the view
    // needs. A missing child section is treated as its zero value (`false` for
    // booleans, `""` for strings) and may be set later.
    #[test]
    fn view_sections_reference_documents_with_selected_sections() {
        let view = SectionType::View {
            content_type: "checklist".into(),
            sections: BTreeMap::from([
                (
                    "done".into(),
                    ViewSection {
                        name: "Done".into(),
                        section_type: SectionType::Boolean,
                        target: "done".into(),
                    },
                ),
                (
                    "label".into(),
                    ViewSection {
                        name: "Label".into(),
                        section_type: SectionType::String,
                        target: "label".into(),
                    },
                ),
            ]),
        };
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "page".into(),
                BTreeMap::from([("items".into(), view.clone())]),
            )
            .unwrap();
        document
            .set_section(&SetSection {
                section: "items".into(),
                value: serde_json::json!([
                    {"$ref": "first-item"},
                    {"$ref": "second-item", "sections": ["done", "label"]}
                ]),
            })
            .unwrap();
        assert_eq!(document.section_type("items").unwrap(), view);
        document
            .set_section(&SetSection {
                section: "items".into(),
                value: serde_json::json!({
                    "$ref": "source-page",
                    "section": "checklist"
                }),
            })
            .unwrap();

        for value in [
            serde_json::json!(["first-item"]),
            serde_json::json!([{"$ref": "first-item", "section": "label"}]),
            serde_json::json!([{"$ref": "first-item", "extra": true}]),
        ] {
            assert!(matches!(
                document.set_section(&SetSection {
                    section: "items".into(),
                    value,
                }),
                Err(CrdtError::InvalidValue { .. })
            ));
        }

        let encoded = serde_json::json!({
            "type": "view",
            "content_type": "checklist",
            "sections": {
                "done": {"name": "Done", "type": "boolean", "target": "done"},
                "label": {"name": "Label", "type": "string", "target": "label"}
            }
        });
        assert_eq!(serde_json::to_value(&view).unwrap(), encoded);
        assert_eq!(
            serde_json::from_value::<SectionType>(encoded).unwrap(),
            view
        );
        for invalid in [
            serde_json::json!({"type": "view", "content_type": "", "sections": {"label": {"name": "Label", "type": "string", "target": "label"}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"": {"name": "Label", "type": "string", "target": "label"}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "", "type": "string", "target": "label"}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "string", "target": ""}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "view", "target": "label"}}}),
            serde_json::json!({"type": "other", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "string", "target": "label"}}}),
        ] {
            assert!(serde_json::from_value::<SectionType>(invalid).is_err());
        }
    }

    // Requirement: dates use `YYYY-MM-DD`; timezone-aware datetimes use RFC
    // 3339 (for example `2026-11-24T21:00:00+01:00`). `null` is not a section
    // type.
    #[test]
    fn dates_require_calendar_dates_and_timezone_aware_datetimes() {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "event".into(),
                BTreeMap::from([
                    ("day".into(), SectionType::Date),
                    ("starts_at".into(), SectionType::DateTimeTz),
                ]),
            )
            .unwrap();
        for (section, value) in [
            ("day", "2026-11-24"),
            ("starts_at", "2026-11-24T21:00:00+01:00"),
        ] {
            document
                .set_section(&SetSection {
                    section: section.into(),
                    value: Value::String(value.into()),
                })
                .unwrap();
        }

        for (section, value) in [("day", "2026-02-30"), ("starts_at", "2026-11-24T21:00:00")] {
            assert!(matches!(
                document.set_section(&SetSection {
                    section: section.into(),
                    value: Value::String(value.into()),
                }),
                Err(CrdtError::InvalidValue { .. })
            ));
        }
        assert!(serde_json::from_value::<SectionType>(Value::String("null".into())).is_err());
    }

    #[test]
    fn rejects_invalid_values_and_invalid_remote_updates_without_mutating_state() {
        let mut document = note_document();
        let before = document.snapshot().unwrap();
        let invalid = SetSection {
            section: "title".into(),
            value: Value::Bool(true),
        };

        assert!(matches!(
            document.set_section(&invalid),
            Err(CrdtError::InvalidValue { .. })
        ));
        assert!(document.apply_update(b"invalid").is_err());
        assert_eq!(document.snapshot().unwrap(), before);
    }

    /// Two copies of one document that each hold what the other wrote.
    fn synced_pair(blocks: &Value) -> (CrdtDocument, CrdtDocument) {
        let mut left = CrdtDocument::new();
        left.set_page_blocks(blocks).unwrap();
        let right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        (left, right)
    }

    /// Hands each copy what the other holds.
    fn sync(left: &mut CrdtDocument, right: &mut CrdtDocument) {
        let (from_left, from_right) = (left.encode_state(), right.encode_state());
        left.apply_update(&from_right).unwrap();
        right.apply_update(&from_left).unwrap();
    }

    /// Every block the document shows, at the top or inside another, in
    /// display order.
    fn all_shown_ids(document: &CrdtDocument) -> Vec<String> {
        let txn = document.doc.transact();
        document
            .shown_blocks(&txn)
            .blocks
            .iter()
            .map(|(_, block)| block["id"].as_str().unwrap().to_owned())
            .collect()
    }

    fn shown_ids(document: &CrdtDocument) -> Vec<String> {
        document
            .get_page_blocks()
            .unwrap()
            .iter()
            .map(|block| block["id"].as_str().unwrap().to_owned())
            .collect()
    }

    // FR-COLLAB-025: blocks are written by id, and what two people do to
    // different blocks, or to one block's content and its place, all stays.
    #[test]
    fn blocks_written_by_id_merge() {
        let block = |id: &str, name: &str| json!({ "id": id, "type": "folder", "name": name });
        let (mut left, mut right) = synced_pair(&json!([block("a", "A"), block("b", "B")]));

        // Each adds a block; one renames `a` while the other moves it last.
        left.set_block(&block("c", "C"), Some("b")).unwrap();
        left.set_block(&block("a", "Renamed"), None).unwrap();
        right.set_block(&block("d", "D"), None).unwrap();
        assert!(right.move_block("a", None).unwrap());
        sync(&mut left, &mut right);
        assert_eq!(shown_ids(&left), shown_ids(&right));
        let mut ids = shown_ids(&left);
        ids.sort();
        assert_eq!(ids, ["a", "b", "c", "d"]);
        let renamed = left.get_page_blocks().unwrap();
        let a = renamed.iter().find(|block| block["id"] == "a").unwrap();
        assert_eq!(a["name"], json!("Renamed"));
        // Moved last among the blocks its mover knew.
        let place = |id: &str| shown_ids(&left).iter().position(|other| other == id);
        assert!(place("a") > place("b"));

        // Writing the block it already is, or where it already is, makes no
        // update (NFR-RELIABILITY-021).
        let vector = left.state_vector();
        left.set_block(&block("b", "B"), Some("a")).unwrap();
        let last = shown_ids(&left).pop().unwrap();
        assert!(left.move_block(&last, None).unwrap());
        let ids = shown_ids(&left);
        assert!(left.move_block(&ids[0], Some(&ids[1])).unwrap());
        assert_eq!(left.state_vector(), vector);

        // One removes a block the other changes: it stays removed, and its
        // id can be written again.
        assert!(left.remove_block("b").unwrap());
        right.set_block(&block("b", "Changed"), None).unwrap();
        sync(&mut left, &mut right);
        assert!(!shown_ids(&left).contains(&"b".to_owned()));
        assert_eq!(shown_ids(&left), shown_ids(&right));
        assert!(!left.remove_block("missing").unwrap());
        assert!(!left.move_block("b", None).unwrap());
        assert!(!left.move_block("b", Some("b")).unwrap());
        // Before a block that is not shown is last.
        let first = shown_ids(&left)[0].clone();
        assert!(left.move_block(&first, Some("b")).unwrap());
        assert_eq!(shown_ids(&left).last(), Some(&first));

        // A block one device removed comes back only when another both
        // changed it and moved it meanwhile: it wrote the block and its
        // place anew, as adding it would.
        let (mut here, mut there) = synced_pair(&json!([block("x", "X"), block("y", "Y")]));
        assert!(here.remove_block("x").unwrap());
        there.set_block(&block("x", "Kept"), None).unwrap();
        assert!(there.move_block("x", None).unwrap());
        sync(&mut here, &mut there);
        assert_eq!(shown_ids(&here), shown_ids(&there));
        assert_eq!(shown_ids(&here), ["y", "x"]);
        left.set_block(&block("b", "Again"), Some("a")).unwrap();
        let place = |id: &str| shown_ids(&left).iter().position(|other| other == id);
        assert!(place("b") < place("a"));
    }

    // FR-COLLAB-026: where a block lies is kept apart from the block, and a
    // reader opens a loop two people's moves closed, the same way on every
    // device.
    #[test]
    fn a_block_lies_inside_another_and_loops_are_opened() {
        let block = |id: &str| json!({ "id": id, "type": "folder", "name": id });
        let (mut left, mut right) = synced_pair(&json!([block("a"), block("b"), block("c")]));
        let parents = |document: &CrdtDocument| document.snapshot().unwrap().parents;

        // A move and a rename of one block both stay.
        left.set_block_parent("c", Some("a")).unwrap();
        right
            .set_block(&json!({ "id": "c", "type": "folder", "name": "C" }), None)
            .unwrap();
        sync(&mut left, &mut right);
        assert_eq!(parents(&left), BTreeMap::from([("c".into(), "a".into())]));
        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
        assert_eq!(left.block("c").unwrap().unwrap()["name"], json!("C"));

        // Each moves one of two blocks into the other.
        left.set_block_parent("a", Some("b")).unwrap();
        right.set_block_parent("b", Some("a")).unwrap();
        sync(&mut left, &mut right);
        assert_eq!(parents(&left), parents(&right));
        // The loop is opened at its smallest id; nothing else changes.
        assert_eq!(
            parents(&left),
            BTreeMap::from([("b".into(), "a".into()), ("c".into(), "a".into())])
        );

        // A block is added inside another in one update, and several are
        // removed in one.
        left.enable_update_recording();
        left.add_block(&block("d"), Some("c"), Some("a")).unwrap();
        let added = left.take_recorded_update().unwrap();
        right.apply_update(&added).unwrap();
        assert_eq!(parents(&right).get("d"), Some(&"a".to_owned()));
        assert_eq!(all_shown_ids(&right), ["a", "b", "d", "c"]);
        assert_eq!(
            left.remove_blocks(&["d".into(), "missing".into()]).unwrap(),
            1
        );
        assert_eq!(all_shown_ids(&left), ["a", "b", "c"]);
        sync(&mut left, &mut right);

        // A loop of three with blocks hanging below it: opened once, at
        // its smallest id, and what hangs below stays where it was.
        let (mut ring, _) = synced_pair(&json!([
            block("p"),
            block("q"),
            block("r"),
            block("s"),
            block("t"),
        ]));
        for (id, parent) in [("p", "r"), ("q", "p"), ("r", "q"), ("s", "q"), ("t", "s")] {
            ring.set_block_parent(id, Some(parent)).unwrap();
        }
        assert_eq!(
            parents(&ring),
            BTreeMap::from([
                ("q".into(), "p".into()),
                ("r".into(), "q".into()),
                ("s".into(), "q".into()),
                ("t".into(), "s".into()),
            ])
        );

        // A parent that is gone, and a block inside itself, are no parent.
        assert!(left.set_block_parent("a", Some("a")).is_err());
        left.remove_block("a").unwrap();
        assert!(parents(&left).is_empty());
        assert_eq!(all_shown_ids(&left), ["b", "c"]);
        left.set_block_parent("c", None).unwrap();
        let vector = left.state_vector();
        left.set_block_parent("c", None).unwrap();
        assert_eq!(left.state_vector(), vector);
    }

    // FR-COLLAB-029: a tree of blocks is changed by operations that are one
    // update each and refuse what would leave the tree unsound.
    #[test]
    fn blocks_are_added_moved_and_removed_as_trees() {
        let block = |id: &str| json!({ "id": id, "type": "folder", "name": id });
        let new = |id: &str, parent: Option<&str>, before: Option<&str>| NewBlock {
            block: block(id),
            parent: parent.map(str::to_owned),
            before: before.map(str::to_owned),
            label: None,
        };
        let ids = |ids: &[&str]| ids.iter().map(ToString::to_string).collect::<Vec<_>>();
        let parents = |document: &CrdtDocument| document.snapshot().unwrap().parents;
        let mut document = CrdtDocument::new();
        document.enable_update_recording();

        // Several blocks and where they lie are one update; a block whose
        // parent is neither shown nor added before it is left out.
        let added = document
            .add_blocks(&[
                new("root", None, None),
                new("a", Some("root"), None),
                new("b", Some("root"), None),
                new("a1", Some("a"), None),
                new("lost", Some("nowhere"), None),
            ])
            .unwrap();
        assert_eq!(added, 4);
        let seeded = document.take_recorded_update().unwrap();
        let mut peer = CrdtDocument::new();
        peer.apply_update(&seeded).unwrap();
        assert_eq!(all_shown_ids(&peer), ["root", "a", "b", "a1"]);
        assert_eq!(parents(&peer).get("a1"), Some(&"a".to_owned()));

        // A move is one update: where the blocks lie and their place.
        assert_eq!(
            document
                .move_blocks(&ids(&["a1", "b"]), None, Some("root"))
                .unwrap(),
            2
        );
        let moved = document.take_recorded_update().unwrap();
        peer.apply_update(&moved).unwrap();
        assert_eq!(all_shown_ids(&peer), ["a1", "b", "root", "a"]);
        assert_eq!(
            parents(&peer),
            BTreeMap::from([("a".into(), "root".into())])
        );
        // Where they are already: nothing is written.
        let vector = document.state_vector();
        document
            .move_blocks(&ids(&["a1", "b"]), None, Some("root"))
            .unwrap();
        assert_eq!(document.state_vector(), vector);

        // Nothing moves into itself, into what lies inside it, into a
        // block that is not shown, or when it is not shown itself.
        assert_eq!(
            document
                .move_blocks(&ids(&["root"]), Some("a"), None)
                .unwrap(),
            0
        );
        assert_eq!(
            document.move_blocks(&ids(&["a"]), Some("a"), None).unwrap(),
            0
        );
        assert_eq!(
            document
                .move_blocks(&ids(&["a"]), Some("gone"), None)
                .unwrap(),
            0
        );
        assert_eq!(
            document
                .move_blocks(&ids(&["gone"]), Some("a"), None)
                .unwrap(),
            0
        );
        assert_eq!(document.state_vector(), vector);
        // Of several, the ones that can move do.
        assert_eq!(
            document
                .move_blocks(&ids(&["root", "b"]), Some("a"), None)
                .unwrap(),
            1
        );
        assert_eq!(parents(&document).get("b"), Some(&"a".to_owned()));

        // A field is changed only on a block that is shown, and a block's
        // id never is.
        assert!(
            document
                .patch_block("a", &json!({ "name": "A", "icon": "x", "id": "other" }))
                .unwrap()
        );
        assert!(!document.patch_block("a", &json!({ "name": "A" })).unwrap());
        assert!(document.patch_block("a", &json!({ "icon": null })).unwrap());
        // Read whole, it names the block it lies inside (FR-COLLAB-034).
        assert_eq!(
            document.block("a").unwrap(),
            Some(json!({ "id": "a", "type": "folder", "name": "A", "parent": "root" }))
        );
        assert!(
            !document
                .patch_block("gone", &json!({ "name": "x" }))
                .unwrap()
        );
        assert!(document.patch_block("a", &json!("name")).is_err());

        // A block goes with everything inside it, in one update.
        document.take_recorded_update().unwrap();
        assert_eq!(document.remove_block_trees(&ids(&["root"])).unwrap(), 3);
        let removed = document.take_recorded_update().unwrap();
        assert_eq!(all_shown_ids(&document), ["a1"]);
        assert!(parents(&document).is_empty());
        let mut peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        peer.apply_update(&removed).unwrap();
        assert_eq!(all_shown_ids(&peer), ["a1"]);
    }

    /// A checklist entry as the browser writes it, with its fields.
    fn entry(id: &str, label: &str, checked: bool) -> Value {
        json!({ "id": id, "type": "entry", "checked": checked, "label": label, "indent": 0 })
    }

    /// A page with a text block, a checklist of the entries `entries`, and
    /// another text block, and a second copy of it.
    fn checklist_pair(entries: &[Value]) -> (CrdtDocument, CrdtDocument) {
        let (mut left, _) = synced_pair(&json!([
            { "id": "a", "type": "text", "value": "" },
            { "id": "list", "type": "checklist" },
            { "id": "b", "type": "text", "value": "" },
        ]));
        let added = left
            .add_blocks(
                &entries
                    .iter()
                    .map(|block| NewBlock {
                        block: block.clone(),
                        parent: Some("list".into()),
                        before: None,
                        label: None,
                    })
                    .collect::<Vec<_>>(),
            )
            .unwrap();
        assert_eq!(added, entries.len());
        let right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        (left, right)
    }

    fn inside_ids(document: &CrdtDocument, parent: &str) -> Vec<String> {
        document
            .blocks_inside(parent)
            .unwrap()
            .iter()
            .map(|block| block["id"].as_str().unwrap().to_owned())
            .collect()
    }

    /// The checklist block of a canvas checklist object, written with its
    /// first entry as the browser writes it (FR-CANVAS-182): the block under
    /// the object's id inside the canvas, then the entry inside it.
    fn first_canvas_entry(object: &str, entry_block: Value) -> Vec<NewBlock> {
        vec![
            NewBlock {
                block: json!({ "id": object, "type": "checklist" }),
                parent: Some("canvas".into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: entry_block,
                parent: Some(object.into()),
                before: None,
                label: None,
            },
        ]
    }

    // FR-CANVAS-182, FR-CANVAS-203: a canvas checklist object's checklist
    // block lies inside the canvas block and holds the object's entries; it
    // is no block of the page, and removing the canvas removes it with its
    // entries.
    #[test]
    fn a_canvas_checklist_holds_entries_and_is_no_page_block() {
        let (mut document, _) = synced_pair(&json!([
            { "id": "a", "type": "text", "value": "" },
            { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
        ]));
        let added = document
            .add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
            .unwrap();
        assert_eq!(added, 2);
        assert_eq!(shown_ids(&document), ["a", "canvas"]);
        assert_eq!(inside_ids(&document, "canvas"), ["object"]);
        assert_eq!(inside_ids(&document, "object"), ["e1"]);
        let snapshot = document.snapshot().unwrap();
        assert_eq!(snapshot.inside["object"][0]["label"], "One");
        assert!(snapshot.blocks.iter().all(|block| block["id"] != "object"));

        // The page's blocks written without the canvas take its tree too.
        document
            .set_page_blocks(&json!([{ "id": "a", "type": "text", "value": "" }]))
            .unwrap();
        assert_eq!(all_shown_ids(&document), ["a"]);
        assert!(document.snapshot().unwrap().parents.is_empty());
    }

    // FR-CANVAS-205: two people who each add the first entry of one canvas
    // checklist object write its checklist block under the same id; once
    // each has the other's, both show one checklist holding both entries.
    #[test]
    fn two_first_entries_of_a_canvas_checklist_show_one_checklist() {
        let (mut left, mut right) = synced_pair(&json!([
            { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
        ]));
        left.add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
            .unwrap();
        right
            .add_blocks(&first_canvas_entry("object", entry("e2", "Two", true)))
            .unwrap();
        sync(&mut left, &mut right);
        for document in [&left, &right] {
            assert_eq!(shown_ids(document), ["canvas"]);
            assert_eq!(inside_ids(document, "canvas"), ["object"]);
            let mut entries = inside_ids(document, "object");
            entries.sort();
            assert_eq!(entries, ["e1", "e2"]);
        }
        assert_eq!(inside_ids(&left, "object"), inside_ids(&right, "object"));
    }

    /// A page whose canvas holds checklist object `object` with entry `e1`,
    /// on two devices.
    fn canvas_checklist_pair() -> (CrdtDocument, CrdtDocument) {
        let (mut left, _) = synced_pair(&json!([
            { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
        ]));
        left.add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
            .unwrap();
        let right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        (left, right)
    }

    // FR-CANVAS-203: one person removes a checklist object while another
    // adds an entry to it. Both writes are kept: the added entry, whose
    // checklist is gone, is shown at the top of the page until an undo of
    // the removal puts the checklist back, and the entry with it.
    #[test]
    fn an_entry_added_to_a_removed_canvas_checklist_surfaces_until_undo() {
        let (mut left, mut right) = canvas_checklist_pair();
        let removed = left.blocks_inside("object").unwrap();
        left.remove_block_trees(&["object".into()]).unwrap();
        right
            .add_blocks(&[NewBlock {
                block: entry("e2", "Two", false),
                parent: Some("object".into()),
                before: None,
                label: None,
            }])
            .unwrap();
        sync(&mut left, &mut right);
        for document in [&left, &right] {
            assert_eq!(shown_ids(document), ["canvas", "e2"]);
            assert!(inside_ids(document, "canvas").is_empty());
        }

        // The undo adds the checklist block and its entry back, as
        // `attachObjects` does: the added entry lies inside it again.
        let mut back = first_canvas_entry("object", entry("e1", "One", false));
        back[1].block = removed[0].clone();
        left.add_blocks(&back).unwrap();
        sync(&mut left, &mut right);
        for document in [&left, &right] {
            assert_eq!(shown_ids(document), ["canvas"]);
            let mut entries = inside_ids(document, "object");
            entries.sort();
            assert_eq!(entries, ["e1", "e2"]);
        }
    }

    // FR-CANVAS-205: one person removes the canvas while another adds the
    // first entry of one of its checklist objects. Both writes are kept:
    // the checklist, whose canvas is gone, is a checklist of the page.
    #[test]
    fn a_first_entry_into_a_removed_canvas_surfaces_as_a_page_checklist() {
        let (mut left, mut right) = synced_pair(&json!([
            { "id": "a", "type": "text", "value": "" },
            { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
        ]));
        left.set_page_blocks(&json!([{ "id": "a", "type": "text", "value": "" }]))
            .unwrap();
        right
            .add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
            .unwrap();
        sync(&mut left, &mut right);
        // Where it surfaces is the same on both devices.
        assert_eq!(shown_ids(&left), shown_ids(&right));
        for document in [&left, &right] {
            let mut top = shown_ids(document);
            top.sort();
            assert_eq!(top, ["a", "object"]);
            assert_eq!(
                document.block("object").unwrap().unwrap()["type"],
                "checklist"
            );
            assert_eq!(inside_ids(document, "object"), ["e1"]);
        }
    }

    // FR-CANVAS-203: one person removes a checklist object before its
    // checklist block reaches them (another person made it with the
    // object's first entry, offline or not yet heard). Both writes are kept:
    // the checklist stays inside the canvas, which no longer lists the
    // object, so nothing draws it; automations of the page still read it.
    #[test]
    fn a_checklist_made_while_its_object_is_removed_stays_unlisted_in_the_canvas() {
        let (mut left, mut right) = synced_pair(&json!([
            { "id": "canvas", "type": "canvas", "canvas": { "objects": [] } },
        ]));
        // The removal finds no checklist block on this device: nothing of
        // the page's blocks is written (the canvas's list is the overlay's).
        assert_eq!(left.remove_block_trees(&[]).unwrap(), 0);
        right
            .add_blocks(&first_canvas_entry("object", entry("e1", "One", false)))
            .unwrap();
        sync(&mut left, &mut right);
        for document in [&left, &right] {
            assert_eq!(shown_ids(document), ["canvas"]);
            assert_eq!(inside_ids(document, "canvas"), ["object"]);
            assert_eq!(inside_ids(document, "object"), ["e1"]);
            let view = document.read_entries_view();
            assert_eq!(
                view.get("object").map(|entries| entries[0].id.as_str()),
                Some("e1")
            );
        }
    }

    // FR-COLLAB-033: a block's fields are stored one by one, apart from the
    // block, so what two people change in different fields of one block,
    // or in a field and in the block, all stays.
    #[test]
    fn fields_of_one_block_are_written_one_by_one_and_merge() {
        let (mut left, mut right) = checklist_pair(&[entry("e1", "One", false)]);
        // The block as stored holds none of its fields.
        {
            let txn = left.doc.transact();
            let Some(yrs::Out::Any(Any::Map(stored))) = left.page_blocks.get(&txn, "e1") else {
                panic!("the entry is stored as a plain object");
            };
            let mut names: Vec<&String> = stored.keys().collect();
            names.sort();
            assert_eq!(names, ["id", "type"]);
            assert_eq!(left.fields.len(&txn), 3);
        }

        // One ticks the entry while the other relabels it: both stay.
        assert!(
            left.set_block_fields("e1", &json!({ "checked": true }))
                .unwrap()
        );
        assert!(
            right
                .set_block_fields("e1", &json!({ "label": "<p>Renamed</p>" }))
                .unwrap()
        );
        sync(&mut left, &mut right);
        let merged = json!({
            "id": "e1", "type": "entry", "checked": true,
            "label": "<p>Renamed</p>", "indent": 0, "parent": "list",
        });
        assert_eq!(left.block("e1").unwrap(), Some(merged.clone()));
        assert_eq!(right.block("e1").unwrap(), Some(merged));

        // One changes the block while the other changes a field: both stay.
        left.set_block(
            &json!({ "id": "e1", "type": "entry", "note": "kept" }),
            None,
        )
        .unwrap();
        right
            .set_block_fields("e1", &json!({ "indent": 2 }))
            .unwrap();
        sync(&mut left, &mut right);
        let block = left.block("e1").unwrap().unwrap();
        assert_eq!(
            (block["note"].clone(), block["indent"].clone()),
            (json!("kept"), json!(2))
        );
        assert_eq!(block["checked"], json!(true));
        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());

        // Both add an entry at once: both are kept, in one order everywhere.
        left.add_block(&entry("e2", "Two", false), None, Some("list"))
            .unwrap();
        right
            .add_block(&entry("e3", "Three", true), None, Some("list"))
            .unwrap();
        sync(&mut left, &mut right);
        assert_eq!(inside_ids(&left, "list"), inside_ids(&right, "list"));
        let mut ids = inside_ids(&left, "list");
        ids.sort();
        assert_eq!(ids, ["e1", "e2", "e3"]);

        // A patch writes a field as a field and the rest as the block, and
        // never where the block lies.
        assert!(
            left.patch_block(
                "e2",
                &json!({ "checked": true, "parent": "a", "note": "x" })
            )
            .unwrap()
        );
        let e2 = left.block("e2").unwrap().unwrap();
        assert_eq!(
            (
                e2["checked"].clone(),
                e2["parent"].clone(),
                e2["note"].clone()
            ),
            (json!(true), json!("list"), json!("x"))
        );

        // The values the fields already hold write nothing; `null` removes
        // a field.
        let vector = left.state_vector();
        assert!(
            left.set_block_fields("e2", &json!({ "checked": true, "label": "Two" }))
                .unwrap()
        );
        assert!(!left.patch_block("e2", &json!({ "checked": true })).unwrap());
        assert_eq!(left.state_vector(), vector);
        left.set_block_fields("e2", &json!({ "indent": null }))
            .unwrap();
        assert!(left.fields.get(&left.doc.transact(), "e2|indent").is_none());
        // FR-COLLAB-040: a declared field that is missing reads as zero.
        assert_eq!(left.block("e2").unwrap().unwrap()["indent"], json!(0));

        // A block that is not shown is left alone; fields that are not an
        // object, and a block's id holding the separator, are refused,
        // writing nothing (FR-COLLAB-038).
        let vector = left.state_vector();
        assert!(
            !left
                .set_block_fields("missing", &json!({ "checked": true }))
                .unwrap()
        );
        assert!(left.set_block_fields("e2", &json!(["checked"])).is_err());
        assert!(left.set_block_fields("e2", &json!({ "": true })).is_err());
        assert!(
            left.add_block(&entry("x|y", "bad", false), None, Some("list"))
                .is_err()
        );
        assert_eq!(left.state_vector(), vector);
    }

    // FR-COLLAB-034: a block is read whole, and a field one person sets on
    // a block another removes is not read: the block stays removed.
    #[test]
    fn a_block_removed_while_another_changes_its_fields_stays_removed() {
        let (mut left, mut right) =
            checklist_pair(&[entry("e1", "One", false), entry("e2", "Two", false)]);
        assert_eq!(left.remove_block_trees(&["e1".into()]).unwrap(), 1);
        right
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        right
            .set_block_fields("e2", &json!({ "label": "Kept" }))
            .unwrap();
        sync(&mut left, &mut right);
        for document in [&left, &right] {
            assert_eq!(document.block("e1").unwrap(), None);
            assert_eq!(inside_ids(document, "list"), ["e2"]);
            assert_eq!(document.block("e2").unwrap().unwrap()["label"], "Kept");
            assert!(
                !document
                    .snapshot()
                    .unwrap()
                    .blocks
                    .iter()
                    .any(|block| block["id"] == "e1")
            );
        }
        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
        // The tick is left behind under the removed block, and not read.
        let txn = left.doc.transact();
        assert!(left.fields.get(&txn, "e1|checked").is_some());
    }

    // FR-COLLAB-035, FR-COLLAB-036: the page's blocks are the blocks at
    // the top; the blocks inside a block are read in their order, whole,
    // and writes by place count the blocks at the top only.
    #[test]
    fn the_page_blocks_are_the_blocks_at_the_top() {
        let (mut document, _) =
            checklist_pair(&[entry("e1", "One", true), entry("e2", "Two", false)]);
        assert_eq!(shown_ids(&document), ["a", "list", "b"]);
        let snapshot = document.snapshot().unwrap();
        assert_eq!(
            snapshot
                .blocks
                .iter()
                .map(|block| block["id"].clone())
                .collect::<Vec<_>>(),
            [json!("a"), json!("list"), json!("b")]
        );
        assert_eq!(
            snapshot.inside,
            BTreeMap::from([(
                "list".to_owned(),
                vec![
                    json!({ "id": "e1", "type": "entry", "checked": true, "label": "One", "indent": 0, "parent": "list" }),
                    json!({ "id": "e2", "type": "entry", "checked": false, "label": "Two", "indent": 0, "parent": "list" }),
                ]
            )])
        );
        assert_eq!(
            document.blocks_inside("list").unwrap(),
            snapshot.inside["list"]
        );
        assert!(document.blocks_inside("a").unwrap().is_empty());
        assert_eq!(
            document.block("list").unwrap(),
            Some(json!({ "id": "list", "type": "checklist" }))
        );

        // Inserting, moving, and replacing by place count the page's blocks.
        document
            .insert_page_block(2, &json!({ "id": "c", "type": "text", "value": "" }))
            .unwrap();
        assert_eq!(shown_ids(&document), ["a", "list", "c", "b"]);
        document.move_page_block(0, 3).unwrap();
        assert_eq!(shown_ids(&document), ["list", "c", "b", "a"]);
        assert!(document.remove_page_block(4).is_err());
        assert_eq!(inside_ids(&document, "list"), ["e1", "e2"]);
        document.move_block("e2", Some("e1")).unwrap();
        assert_eq!(inside_ids(&document, "list"), ["e2", "e1"]);

        // Setting the page's blocks keeps what lies inside a listed block,
        // its fields, and its order, and writes nothing when they already
        // are the page's blocks.
        document
            .set_page_blocks(&json!([
                { "id": "b", "type": "text", "value": "" },
                { "id": "list", "type": "checklist" },
            ]))
            .unwrap();
        assert_eq!(shown_ids(&document), ["b", "list"]);
        assert_eq!(inside_ids(&document, "list"), ["e2", "e1"]);
        assert_eq!(document.block("e1").unwrap().unwrap()["checked"], true);
        let vector = document.state_vector();
        document
            .set_page_blocks(&json!([
                { "id": "b", "type": "text", "value": "" },
                { "id": "list", "type": "checklist" },
            ]))
            .unwrap();
        assert_eq!(document.state_vector(), vector);

        // A block left out goes with what lies inside it and their fields.
        document
            .set_page_blocks(&json!([{ "id": "b", "type": "text", "value": "" }]))
            .unwrap();
        assert_eq!(all_shown_ids(&document), ["b"]);
        let txn = document.doc.transact();
        assert_eq!(document.fields.len(&txn), 0);
        assert_eq!(document.block_parents.len(&txn), 0);
        assert_eq!(document.page_blocks.len(&txn), 1);
    }

    // FR-COLLAB-037: removing a block removes what lies inside it, where
    // each lay, and their fields, in one update.
    #[test]
    fn removing_a_block_removes_what_lies_inside_it_with_their_fields() {
        let (mut document, mut peer) =
            checklist_pair(&[entry("e1", "One", true), entry("e2", "Two", false)]);
        document.enable_update_recording();
        assert_eq!(document.remove_block_trees(&["list".into()]).unwrap(), 3);
        let removed = document.take_recorded_update().unwrap();
        peer.apply_update(&removed).unwrap();
        for copy in [&document, &peer] {
            assert_eq!(all_shown_ids(copy), ["a", "b"]);
            let txn = copy.doc.transact();
            assert_eq!(copy.fields.len(&txn), 0);
            assert_eq!(copy.block_parents.len(&txn), 0);
            assert_eq!(copy.page_blocks.len(&txn), 2);
        }

        // By place, and when a block of another id takes its place.
        let (mut by_place, _) = checklist_pair(&[entry("e1", "One", true)]);
        by_place.remove_page_block(1).unwrap();
        assert_eq!(all_shown_ids(&by_place), ["a", "b"]);
        assert_eq!(by_place.fields.len(&by_place.doc.transact()), 0);
        let (mut replaced, _) = checklist_pair(&[entry("e1", "One", true)]);
        // Its entry listed before it does not move where the new block goes.
        assert!(replaced.move_block("e1", Some("a")).unwrap());
        replaced
            .set_page_block(1, &json!({ "id": "c", "type": "text", "value": "" }))
            .unwrap();
        assert_eq!(all_shown_ids(&replaced), ["a", "c", "b"]);
        assert_eq!(replaced.fields.len(&replaced.doc.transact()), 0);

        // One block by itself takes its fields with it; what lies inside it
        // is then at the top.
        let (mut single, _) = checklist_pair(&[entry("e1", "One", true)]);
        assert!(single.remove_block("e1").unwrap());
        assert_eq!(single.fields.len(&single.doc.transact()), 0);
        assert!(single.remove_block("list").unwrap());
        assert_eq!(shown_ids(&single), ["a", "b"]);
    }

    // FR-COLLAB-038: the server accepts fields within their limits and
    // refuses an update that leaves the document holding more.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn the_server_accepts_fields_within_their_limits() {
        let (document, _) = checklist_pair(&[entry("e1", "One", false)]);
        let state = document.encode_state();
        // An update a peer makes by writing `entries` into a root.
        let written = |root: &str, entries: &[(String, Any)]| {
            let (peer, _) = raw_peer(&document);
            let before = peer.transact().state_vector();
            {
                let mut txn = peer.transact_mut();
                let map = txn.get_or_insert_map(root);
                for (key, value) in entries {
                    map.insert(&mut txn, key.as_str(), value.clone());
                }
            }
            peer.transact().encode_state_as_update_v1(&before)
        };
        let field = |key: &str, value: Any| vec![(key.to_owned(), value)];
        let text = |bytes: usize| Any::String("x".repeat(bytes).into());
        let accepted = [
            field("e1|label", Any::String("<p>Two</p>".into())),
            field("e1|checked", Any::Bool(true)),
            field("e1|label", text(MAX_FIELD_BYTES)),
            // FR-COLLAB-038 (DR-0067): a field of another kind than its
            // block's type declares is any client's to store.
            field("e1|checked", Any::String("yes".into())),
            field("e1|indent", Any::String("deep".into())),
            field("e1|label", json_to_any(&json!({ "html": [1, 2] })).unwrap()),
            // A field of a block the document does not hold is kept, and
            // not read.
            field("gone|checked", Any::Bool(true)),
            (0..MAX_BLOCK_FIELDS - 3)
                .map(|index| (format!("e1|f{index}"), Any::Bool(true)))
                .collect(),
        ];
        for update in &accepted {
            let mut server = CrdtDocument::restore(&state, &[]).unwrap();
            let update = written(FIELDS_ROOT, update);
            assert!(apply_delta(&mut server, &update).unwrap().is_some());
        }
        let refused = [
            (FIELDS_ROOT, field("label", Any::String("no block".into()))),
            (FIELDS_ROOT, field("|label", Any::String("no block".into()))),
            (FIELDS_ROOT, field("e1|", Any::String("no name".into()))),
            (FIELDS_ROOT, field("e1|label", text(MAX_FIELD_BYTES + 1))),
            (
                FIELDS_ROOT,
                field("e1|indent", Any::Number(Number::Int(9_007_199_254_740_993))),
            ),
            (
                FIELDS_ROOT,
                (0..=MAX_BLOCK_FIELDS - 3)
                    .map(|index| (format!("e1|f{index}"), Any::Bool(true)))
                    .collect(),
            ),
            (
                PAGE_BLOCKS_ROOT,
                field(
                    "x|y",
                    json_to_any(&json!({ "id": "x|y", "type": "text" })).unwrap(),
                ),
            ),
        ];
        for (root, entries) in &refused {
            let update = written(root, entries);
            let mut server = CrdtDocument::restore(&state, &[]).unwrap();
            assert!(
                matches!(
                    apply_delta(&mut server, &update),
                    Err(CrdtError::InvalidSnapshot(_))
                ),
                "{root} {:?}",
                entries.first().map(|(key, _)| key)
            );
            // A device refuses it too, and keeps what it held.
            let mut device = CrdtDocument::restore(&state, &[]).unwrap();
            assert!(device.apply_update(&update).is_err());
            assert_eq!(device.snapshot().unwrap(), document.snapshot().unwrap());
            assert_eq!(device.fields.len(&device.doc.transact()), 3);
        }
    }

    // FR-COLLAB-039: a member mentioned in a block's field, as an entry's
    // label holds a mention, is a member the document tags.
    #[test]
    fn a_mention_in_a_blocks_field_tags_the_member() {
        let mention = |id: &str| {
            format!(r#"<p>Ask <span data-user-id="{id}" class="user-mention">@{id}</span></p>"#)
        };
        let (mut document, _) = checklist_pair(&[
            entry("e1", &mention("ann"), false),
            entry("e2", "<p>nobody</p>", false),
        ]);
        document
            .set_block_fields(
                "e2",
                &json!({ "label": "<span data-user-id='bob'>@bob</span>" }),
            )
            .unwrap();
        assert_eq!(
            document.mentioned_members(),
            BTreeSet::from(["ann".to_owned(), "bob".to_owned()])
        );
        assert!(document.reconcile_mentions());
        assert_eq!(document.mentions(), ["ann", "bob"]);

        // The entry goes: so does its mention. A mention left in a field of
        // a block that is gone is not read.
        document.remove_block_trees(&["e1".into()]).unwrap();
        {
            let mut txn = document.doc.transact_mut();
            document
                .fields
                .insert(&mut txn, "gone|label", mention("cid"));
        }
        assert!(document.reconcile_mentions());
        assert_eq!(document.mentions(), ["bob"]);
    }

    // FR-COLLAB-028: a document registers what it depends on by the
    // target's id, so two people registering one target leave one entry.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_document_registers_what_it_depends_on_once() {
        let (mut left, mut right) = synced_pair(&json!([]));
        assert!(left.references().is_empty());
        left.set_reference("list", ReferenceNeed::All).unwrap();
        right.set_reference("list", ReferenceNeed::All).unwrap();
        right
            .set_reference("row", ReferenceNeed::Properties)
            .unwrap();
        sync(&mut left, &mut right);
        assert_eq!(left.references(), right.references());
        assert_eq!(
            left.references(),
            [
                ("list".to_owned(), ReferenceNeed::All),
                ("row".to_owned(), ReferenceNeed::Properties),
            ]
        );

        // The need it has writes nothing; a change of the register is told.
        let vector = left.state_vector();
        left.set_reference("list", ReferenceNeed::All).unwrap();
        assert_eq!(left.state_vector(), vector);
        assert!(left.set_reference("", ReferenceNeed::All).is_err());

        let mut server = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        right.enable_update_recording();
        right.set_property("status", &json!("draft")).unwrap();
        let typing = right.take_recorded_update().unwrap();
        apply_delta(&mut server, &typing).unwrap();
        assert!(!server.take_references_changed());
        assert!(right.remove_reference("row"));
        assert!(!right.remove_reference("row"));
        let unregistered = right.take_recorded_update().unwrap();
        apply_delta(&mut server, &unregistered).unwrap();
        assert!(server.take_references_changed());
        assert_eq!(
            server.references(),
            [("list".to_owned(), ReferenceNeed::All)]
        );

        // A value that is no need is not followed.
        let (peer, _) = raw_peer(&server);
        let before = peer.transact().state_vector();
        peer.get_or_insert_map(REFERENCES_ROOT).insert(
            &mut peer.transact_mut(),
            "odd",
            "everything",
        );
        let odd = peer.transact().encode_state_as_update_v1(&before);
        apply_delta(&mut server, &odd).unwrap();
        assert_eq!(server.references().len(), 1);
    }

    // FR-COLLAB-030: a document registers the members it tags by the
    // member's id, and the server knows when an update changed who they are.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_document_registers_the_members_it_tags_once() {
        let (mut left, mut right) = synced_pair(&json!([]));
        assert!(left.mentions().is_empty());
        left.set_mention("ann").unwrap();
        right.set_mention("ann").unwrap();
        right.set_mention("bob").unwrap();
        sync(&mut left, &mut right);
        assert_eq!(left.mentions(), right.mentions());
        assert_eq!(left.mentions(), ["ann", "bob"]);

        // A member it tags already writes nothing.
        let vector = left.state_vector();
        left.set_mention("ann").unwrap();
        assert_eq!(left.state_vector(), vector);
        assert!(left.set_mention("").is_err());

        // The server is told by an update that changes who is tagged, and
        // by no other: not one that registers a reference.
        let mut server = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        right.enable_update_recording();
        right.set_reference("page", ReferenceNeed::All).unwrap();
        let referenced = right.take_recorded_update().unwrap();
        apply_delta(&mut server, &referenced).unwrap();
        assert!(!server.take_mentions_changed());
        assert!(server.take_references_changed());
        right.set_mention("cid").unwrap();
        assert!(right.remove_mention("bob"));
        assert!(!right.remove_mention("bob"));
        let retagged = right.take_recorded_update().unwrap();
        apply_delta(&mut server, &retagged).unwrap();
        assert!(server.take_mentions_changed());
        assert!(!server.take_references_changed());
        assert_eq!(server.mentions(), ["ann", "cid"]);

        // A value that is not a tag is no mention.
        let (peer, _) = raw_peer(&server);
        let before = peer.transact().state_vector();
        peer.get_or_insert_map(MENTIONS_ROOT)
            .insert(&mut peer.transact_mut(), "odd", "yes");
        let odd = peer.transact().encode_state_as_update_v1(&before);
        apply_delta(&mut server, &odd).unwrap();
        assert_eq!(server.mentions(), ["ann", "cid"]);
    }

    // FR-COLLAB-032: the register follows the members a document mentions,
    // in rich text and in plain values at any depth, and a register already
    // in line writes nothing.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn the_register_follows_the_members_a_document_mentions() {
        use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
        let mut document = CrdtDocument::new();
        document.enable_update_recording();
        assert!(!document.reconcile_mentions());

        // A peer's editor mentions ann in a paragraph of a rich-text root,
        // and the document holds bob as a property's value, nested.
        let (peer, _) = raw_peer(&document);
        let body = peer.get_or_insert_xml_fragment("text:body");
        let before = peer.transact().state_vector();
        let paragraph = {
            let mut txn = peer.transact_mut();
            let paragraph = body.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            let mention = paragraph.insert(&mut txn, 0, XmlElementPrelim::empty(MENTION_NODE));
            mention.insert_attribute(&mut txn, MENTION_USER_ATTR, "ann");
            mention.insert_attribute(&mut txn, "label", "ann");
            paragraph
        };
        let mentioned = peer.transact().encode_state_as_update_v1(&before);
        apply_delta(&mut document, &mentioned).unwrap();
        document
            .set_property(
                "owners",
                &json!({ "type": "list", "value": [{ "type": "user", "value": { "$user": "bob" } }] }),
            )
            .unwrap();
        assert_eq!(
            document.mentioned_members(),
            BTreeSet::from(["ann".to_string(), "bob".to_string()])
        );
        document.take_recorded_update().unwrap();
        assert!(document.reconcile_mentions());
        assert_eq!(document.mentions(), ["ann", "bob"]);

        // In line already: nothing is written.
        let vector = document.state_vector();
        assert!(!document.reconcile_mentions());
        assert_eq!(document.state_vector(), vector);

        // The server learns who is tagged from the reconciling update.
        let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        assert_eq!(server.mentions(), ["ann", "bob"]);

        // The peer deletes the mention: ann leaves the register, bob stays,
        // and the server is told the register changed.
        let before = peer.transact().state_vector();
        paragraph.remove_range(&mut peer.transact_mut(), 0, 1);
        let unmentioned = peer.transact().encode_state_as_update_v1(&before);
        apply_delta(&mut document, &unmentioned).unwrap();
        apply_delta(&mut server, &unmentioned).unwrap();
        assert!(!server.take_mentions_changed());
        document.take_recorded_update().unwrap();
        assert!(document.reconcile_mentions());
        assert_eq!(document.mentions(), ["bob"]);
        let reconciled = document.take_recorded_update().unwrap();
        apply_delta(&mut server, &reconciled).unwrap();
        assert!(server.take_mentions_changed());
        assert_eq!(server.mentions(), ["bob"]);
    }

    // FR-COLLAB-027: a list of ids is changed one id at a time.
    #[test]
    fn ids_move_in_a_list_one_at_a_time() {
        let mut left = CrdtDocument::new();
        for id in ["a", "b", "c"] {
            left.move_in_list("page-order", id, None).unwrap();
        }
        let mut right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        assert_eq!(left.list_ids("page-order").unwrap(), ["a", "b", "c"]);

        left.move_in_list("page-order", "c", Some("a")).unwrap();
        right.move_in_list("page-order", "d", Some("b")).unwrap();
        assert!(right.remove_from_list("page-order", "a").unwrap());
        sync(&mut left, &mut right);
        assert_eq!(
            left.list_ids("page-order").unwrap(),
            right.list_ids("page-order").unwrap()
        );
        assert_eq!(left.list_ids("page-order").unwrap(), ["c", "d", "b"]);

        // Where it already is: nothing is written.
        let vector = left.state_vector();
        left.move_in_list("page-order", "c", Some("d")).unwrap();
        left.move_in_list("page-order", "b", None).unwrap();
        assert_eq!(left.state_vector(), vector);
        assert!(!left.remove_from_list("page-order", "missing").unwrap());
        assert!(left.move_in_list("", "a", None).is_err());

        // What is no id in the list keeps its place and is never taken for
        // one: ids are found where the list stores them.
        {
            let list = left.doc.get_or_insert_array("list:page-order");
            list.insert(&mut left.doc.transact_mut(), 0, 7_i64);
        }
        left.move_in_list("page-order", "b", Some("c")).unwrap();
        assert_eq!(left.list_ids("page-order").unwrap(), ["b", "c", "d"]);
        assert!(left.remove_from_list("page-order", "b").unwrap());
        left.move_in_list("page-order", "b", None).unwrap();
        assert_eq!(left.list_ids("page-order").unwrap(), ["c", "d", "b"]);
        {
            let list = left.doc.get_or_insert_array("list:page-order");
            assert_eq!(list.len(&left.doc.transact()), 4);
            list.remove(&mut left.doc.transact_mut(), 0);
        }
        left.move_in_list("page-order", "c", Some("b")).unwrap();
        left.move_in_list("page-order", "d", Some("b")).unwrap();
        left.move_in_list("page-order", "c", Some("d")).unwrap();
        assert_eq!(left.list_ids("page-order").unwrap(), ["c", "d", "b"]);

        // Several at once keep their order and leave the rest alone.
        let ids = |ids: &[&str]| ids.iter().map(ToString::to_string).collect::<Vec<_>>();
        left.place_in_list("page-order", &ids(&["b", "e", "c"]), Some("d"))
            .unwrap();
        assert_eq!(left.list_ids("page-order").unwrap(), ["b", "e", "c", "d"]);
        let vector = left.state_vector();
        left.place_in_list("page-order", &ids(&["b", "e", "c"]), Some("d"))
            .unwrap();
        left.place_in_list("page-order", &ids(&["d"]), Some("d"))
            .unwrap();
        assert_eq!(left.state_vector(), vector);
    }

    // FR-SECTION-112: a place the order list kept for a block that is gone
    // is not where a new block of that id goes.
    #[test]
    fn a_block_written_under_a_listed_id_without_a_block_goes_where_asked() {
        let block = |id: &str| json!({ "id": id, "type": "text", "value": "" });
        let mut document = CrdtDocument::new();
        document
            .set_page_blocks(&json!([block("a"), block("b")]))
            .unwrap();
        // The list names `x` last, and no block: one person removed it
        // while another moved it.
        document
            .page_block_order
            .push_back(&mut document.doc.transact_mut(), "x");
        let ids = |document: &CrdtDocument| {
            document
                .get_page_blocks()
                .unwrap()
                .iter()
                .map(|block| block["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&document), ["a", "b"]);

        document.insert_page_block(0, &block("x")).unwrap();
        assert_eq!(ids(&document), ["x", "a", "b"]);
        assert_eq!(
            document.stored_block_order(&document.doc.transact()),
            ["x", "a", "b"]
        );

        document
            .page_block_order
            .push_back(&mut document.doc.transact_mut(), "y");
        document.set_page_block(1, &block("y")).unwrap();
        assert_eq!(
            document.stored_block_order(&document.doc.transact()),
            ["x", "y", "b"]
        );
    }

    #[test]
    fn page_blocks_keep_array_order_and_allow_an_empty_page() {
        let mut document = CrdtDocument::new();

        document.set_page_blocks(&Value::Array(Vec::new())).unwrap();
        assert!(document.get_page_blocks().unwrap().is_empty());

        document
            .set_page_blocks(&json!([
                { "id": "a", "type": "text", "value": "first" },
                { "id": "b", "type": "checklist" }
            ]))
            .unwrap();
        assert_eq!(document.get_page_blocks().unwrap().len(), 2);

        document.remove_page_block(1).unwrap();
        document
            .insert_page_block(1, &json!({ "id": "c", "type": "text", "value": "third" }))
            .unwrap();
        document
            .set_page_block(0, &json!({ "id": "a", "type": "text", "value": "edited" }))
            .unwrap();

        let blocks = document.get_page_blocks().unwrap();
        assert_eq!(blocks[0]["value"], json!("edited"));
        assert_eq!(blocks[1]["id"], json!("c"));
        assert!(matches!(
            document.remove_page_block(9),
            Err(CrdtError::InvalidSnapshot(_))
        ));
    }

    /// Inserts `text` at `at` and returns the update that made it.
    fn typed(doc: &Doc, at: u32, text: &str) -> Vec<u8> {
        // One clock a character, as typing takes.
        let root = doc.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
        let before = doc.transact().state_vector();
        let mut txn = doc.transact_mut();
        root.insert_range(&mut txn, at, text.chars().map(String::from));
        drop(txn);
        doc.transact().encode_state_as_update_v1(&before)
    }

    // NFR-RELIABILITY-028: merging a trusted update says whether anything
    // outside rich text changed, so typing does not make a reader read the
    // snapshot again.
    #[test]
    fn a_trusted_merge_tells_typing_from_a_change_of_structure() {
        use yrs::Text as _;
        let mut source = CrdtDocument::new();
        let mut mirror = CrdtDocument::new();

        let peer = Doc::with_client_id(21);
        let text = body_text(&peer);
        text.insert(&mut peer.transact_mut(), 0, "typed");
        let typing = peer
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        assert!(!mirror.merge_trusted_update(&typing).unwrap());

        source.enable_update_recording();
        source.set_property("status", &json!("draft")).unwrap();
        let property = source.take_recorded_update().unwrap();
        assert!(mirror.merge_trusted_update(&property).unwrap());
        assert_eq!(mirror.get_properties().unwrap()["status"], json!("draft"));
        // The same update again changes nothing.
        assert!(!mirror.merge_trusted_update(&property).unwrap());

        source
            .set_page_blocks(&json!([{ "id": "a", "type": "text", "value": "" }]))
            .unwrap();
        let blocks = source.take_recorded_update().unwrap();
        assert!(mirror.merge_trusted_update(&blocks).unwrap());

        assert!(mirror.merge_trusted_update(b"invalid").is_err());
        assert_eq!(mirror.get_page_blocks().unwrap().len(), 1);
    }

    // FR-COLLAB-018: an update is named by the CRDT ids of the items it adds.
    #[test]
    fn an_update_is_named_by_the_clock_range_it_adds() {
        let doc = Doc::with_client_id(7);
        assert_eq!(update_id(&typed(&doc, 0, "hello")).unwrap(), "7:0-5");
        // A later update starts where the earlier one ended.
        assert_eq!(update_id(&typed(&doc, 5, "abc")).unwrap(), "7:5-8");
    }

    // FR-COLLAB-018: a merged update names every client, in ascending order.
    #[test]
    fn a_merged_update_names_each_client_in_order() {
        let late = Doc::with_client_id(900);
        let early = Doc::with_client_id(3);
        let merged = yrs::merge_updates_v1([
            typed(&late, 0, "xyz").as_slice(),
            typed(&early, 0, "ab").as_slice(),
        ])
        .unwrap();
        assert_eq!(update_id(&merged).unwrap(), "3:0-2,900:0-3");
    }

    // FR-COLLAB-018: an update that only deletes is named by its content,
    // the same on every call.
    #[test]
    fn a_delete_only_update_is_named_by_its_hash() {
        let doc = Doc::with_client_id(5);
        let root = doc.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
        typed(&doc, 0, "hello");
        let before = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            root.remove_range(&mut txn, 1, 2);
        }
        let deleted = doc.transact().encode_state_as_update_v1(&before);
        let id = update_id(&deleted).unwrap();
        assert!(id.starts_with("h:"), "{id}");
        assert_eq!(id.len(), 18);
        assert!(
            id[2..]
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
        assert_eq!(update_id(&deleted).unwrap(), id);
        assert_eq!(update_hash_id(&deleted), id);
        assert_ne!(update_hash_id(&[0, 0]), id);
    }

    #[test]
    fn bytes_that_are_not_an_update_have_no_crdt_id() {
        assert!(matches!(
            update_id(&[0xff, 0xff, 0xff]),
            Err(CrdtError::InvalidUpdate(_))
        ));
    }

    thread_local! {
        /// Makes the next applied update panic where Yrs would.
        pub(super) static PANIC_WHILE_APPLYING: std::cell::Cell<bool> =
            const { std::cell::Cell::new(false) };
        /// Makes the next label written through the bridge panic where
        /// Yrs would, after its changes are made (DR-0068 5c).
        pub(super) static PANIC_WHILE_WRITING_LABEL: std::cell::Cell<bool> =
            const { std::cell::Cell::new(false) };
        /// Makes the next block written panic where Yrs would, after its
        /// record and fields are written (DR-0068 5c).
        pub(super) static PANIC_WHILE_WRITING_BLOCK: std::cell::Cell<bool> =
            const { std::cell::Cell::new(false) };
    }

    /// Adds `count` elements to `peer`'s rich text, each inside the one
    /// before, starting inside `top` (the root when there is none); returns
    /// the update and the innermost element.
    fn nest_elements(
        peer: &Doc,
        top: Option<&yrs::XmlElementRef>,
        count: u32,
    ) -> (Vec<u8>, yrs::XmlElementRef) {
        use yrs::XmlFragment as _;
        let root = peer.get_or_insert_xml_fragment("text:body");
        let before = peer.transact().state_vector();
        let mut txn = peer.transact_mut();
        let element = || yrs::XmlElementPrelim::empty("list");
        let mut current = match top {
            Some(top) => top.insert(&mut txn, 0, element()),
            None => root.insert(&mut txn, 0, element()),
        };
        for _ in 1..count {
            current = current.insert(&mut txn, 0, element());
        }
        drop(txn);
        (peer.transact().encode_state_as_update_v1(&before), current)
    }

    // NFR-RELIABILITY-022
    #[test]
    fn shared_types_nest_no_deeper_than_the_limit_across_updates() {
        let mut server = CrdtDocument::new();
        let peer = Doc::new();
        let (first, innermost) = nest_elements(&peer, None, 60);
        assert!(
            server
                .apply_update_and_encode_delta(decode_update(&first).unwrap())
                .unwrap()
                .is_some(),
            "60 deep is stored"
        );
        // 30 more below the innermost: 90 deep in all.
        let (second, innermost) = nest_elements(&peer, Some(&innermost), 30);
        server
            .apply_update_and_encode_delta(decode_update(&second).unwrap())
            .unwrap();
        assert!(server.validate().is_ok());

        // 20 more would make it 110 deep: counted with what the document
        // holds, and refused.
        let (third, _) = nest_elements(&peer, Some(&innermost), 20);
        let mut copy = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();
        let refused = copy.apply_update_and_encode_delta(decode_update(&third).unwrap());
        assert_eq!(
            refused,
            Err(CrdtError::InvalidUpdate(
                "content nests deeper than a document may hold".into()
            ))
        );

        // Too deep in one update: refused before the Yrs decoder reads it.
        let (deep, _) = nest_elements(&Doc::new(), None, MAX_TYPE_DEPTH + 1);
        assert!(matches!(
            decode_update(&deep),
            Err(CrdtError::InvalidUpdate(_))
        ));
        // Naming it keeps nothing per item, so it does not count the depth
        // of types: the refusal names the update by its clocks.
        assert!(update_id(&deep).is_ok());
    }

    // NFR-RELIABILITY-022
    #[test]
    fn updates_yrs_cannot_read_safely_are_refused_before_it_reads_them() {
        // A value of 100,000 nested lists: Yrs would decode it by recursion.
        let mut deep = vec![1, 1, 1, 0, 8, 1, 1, b'r', 1];
        deep.extend(std::iter::repeat_n([117, 1], 100_000).flatten());
        deep.extend([126, 0]);
        // An item placed beside itself (y-crdt #720), and a clock that
        // wraps past the largest one (y-crdt #787).
        let beside_itself = [1, 1, 0, 0, 0x52, 0, 0, 0, 0, 0];
        let wrapping = [
            1, 2, 1, 0xff, 0xff, 0xff, 0xff, 0x0f, 4, 1, 1, b'r', 1, b'a', 4, 1, 1, b'r', 1, b'b',
            0,
        ];
        for bytes in [&deep[..], &beside_itself, &wrapping] {
            assert!(matches!(
                decode_update(bytes),
                Err(CrdtError::InvalidUpdate(_))
            ));
            assert!(update_id(bytes).is_err(), "named by its hash instead");
        }
        let mut server = note_document();
        let before = server.encode_state();
        assert!(decode_update(&deep).is_err());
        assert_eq!(server.encode_state(), before);
        // What the product writes still reads: a value nested as deep as
        // one may be.
        let peer = Doc::new();
        let properties = peer.get_or_insert_map(PROPERTIES_ROOT);
        let mut value = Any::Null;
        for _ in 0..update_skim::MAX_VALUE_DEPTH {
            value = Any::Array(vec![value].into());
        }
        properties.insert(&mut peer.transact_mut(), "deep", value);
        let update = peer
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        server
            .apply_update_and_encode_delta(decode_update(&update).unwrap())
            .unwrap();
    }

    // NFR-RELIABILITY-023
    #[test]
    fn a_panic_inside_yrs_refuses_the_update_and_leaves_nothing_to_wait_on() {
        let mut server = note_document();
        let mut client = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();
        client.enable_update_recording();
        client
            .set_section(&SetSection {
                section: "title".into(),
                value: json!("typed"),
            })
            .unwrap();
        let update = client.take_recorded_update().unwrap();

        PANIC_WHILE_APPLYING.with(|panic| panic.set(true));
        let refused = server.apply_update_and_encode_delta(decode_update(&update).unwrap());
        PANIC_WHILE_APPLYING.with(|panic| panic.set(false));
        assert_eq!(
            refused,
            Err(CrdtError::InvalidUpdate(
                "the update cannot be applied".into()
            ))
        );
        // The caller lets go of the document; until then it is an empty
        // one that answers, not one a broken transaction still holds.
        assert_eq!(server.state_vector(), StateVector::default());
        assert!(server.get_properties().unwrap().is_empty());
        drop(server);
    }

    // FR-SECTION-112
    #[test]
    fn a_block_two_people_changed_or_moved_at_once_is_shown_once() {
        let block = |id: &str, v: &str| json!({"id": id, "type": "text", "v": v});
        let ids = |document: &CrdtDocument| -> Vec<String> {
            document
                .get_page_blocks()
                .unwrap()
                .iter()
                .map(|block| block["id"].as_str().unwrap().to_owned())
                .collect()
        };
        let mut origin = CrdtDocument::new();
        origin
            .set_page_blocks(&json!([block("a", ""), block("b", ""), block("c", "")]))
            .unwrap();
        let state = origin.encode_state();
        let sync = |left: &mut CrdtDocument, right: &mut CrdtDocument| {
            let (left_state, right_state) = (left.encode_state(), right.encode_state());
            left.apply_update(&right_state).unwrap();
            right.apply_update(&left_state).unwrap();
        };

        // Two people change one block: one value, one block.
        let mut left = CrdtDocument::restore(&state, &[]).unwrap();
        let mut right = CrdtDocument::restore(&state, &[]).unwrap();
        left.set_page_block(1, &block("b", "left")).unwrap();
        right.set_page_block(1, &block("b", "right")).unwrap();
        sync(&mut left, &mut right);
        assert_eq!(
            left.get_page_blocks().unwrap(),
            right.get_page_blocks().unwrap()
        );
        assert_eq!(ids(&left), ["a", "b", "c"]);
        assert_eq!(left.page_block_order.len(&left.doc.transact()), 3);

        // Two people move one block: its id is in the list twice, and shown
        // once, at the same place.
        left.move_page_block(0, 1).unwrap();
        right.move_page_block(0, 2).unwrap();
        sync(&mut left, &mut right);
        assert_eq!(left.page_block_order.len(&left.doc.transact()), 4);
        assert_eq!(ids(&left), ids(&right));
        assert_eq!(ids(&left).iter().filter(|id| *id == "a").count(), 1);
        assert_eq!(ids(&left).len(), 3);

        // A change to a block and a move of it both stay.
        let mut editor = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        let at = ids(&left).iter().position(|id| id == "c").unwrap();
        editor
            .set_page_block(u32::try_from(at).unwrap(), &block("c", "edited"))
            .unwrap();
        left.move_page_block(u32::try_from(at).unwrap(), 0).unwrap();
        sync(&mut left, &mut editor);
        assert_eq!(ids(&left)[0], "c");
        assert_eq!(left.get_page_blocks().unwrap()[0]["v"], "edited");
        assert_eq!(
            left.get_page_blocks().unwrap(),
            editor.get_page_blocks().unwrap()
        );

        // A write removes the ids the list holds twice; writing a block
        // what it already is changes nothing.
        let at = ids(&left).iter().position(|id| id == "a").unwrap();
        left.remove_page_block(u32::try_from(at).unwrap()).unwrap();
        assert_eq!(left.page_block_order.len(&left.doc.transact()), 2);
        let before = left.encode_state();
        left.set_page_block(0, &block("c", "edited")).unwrap();
        assert_eq!(left.encode_state(), before);

        // Every block has an id of its own.
        assert!(left.insert_page_block(0, &json!({"type": "text"})).is_err());
        assert!(left.insert_page_block(0, &block("c", "again")).is_err());
        assert!(left.remove_page_block(9).is_err());
        assert!(
            left.set_page_blocks(&json!([block("x", ""), block("x", "")]))
                .is_err()
        );
        // Seeding the same body again changes nothing.
        let body = Value::Array(left.get_page_blocks().unwrap());
        let before = left.encode_state();
        left.set_page_blocks(&body).unwrap();
        assert_eq!(left.encode_state(), before);
    }

    // NFR-RELIABILITY-018, NFR-RELIABILITY-015
    #[test]
    fn edits_made_on_one_copy_share_one_client_and_carry_only_their_change() {
        let mut document = note_document();
        let set = |title: &str| SetSection {
            section: "title".into(),
            value: json!(title),
        };
        let mut clients = BTreeSet::new();
        let mut peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        for title in ["one", "two", "three"] {
            let (result, delta) =
                document.edit_and_encode_delta(|document| document.set_section(&set(title)));
            result.unwrap();
            let delta = delta.expect("the edit changed the document");
            let decoded = decode_update(&delta).unwrap();
            clients.extend(
                decoded
                    .insertions(true)
                    .iter()
                    .map(|(client, _)| client.get()),
            );
            // The delta alone brings a peer to the same value.
            peer.apply_update(&delta).unwrap();
            assert_eq!(peer.get_section("title").unwrap(), Some(json!(title)));
        }
        assert_eq!(clients.len(), 1, "one client authored every edit");
        // The shape's author and the edits' author are the same copy.
        assert_eq!(document.state_vector().len(), 1);

        // An edit refused before it changes anything records nothing, so
        // the copy can be kept.
        let before = document.encode_state();
        let (result, delta) = document.edit_and_encode_delta(|document| {
            document.set_section(&SetSection {
                section: "title".into(),
                value: json!(7),
            })
        });
        assert!(matches!(result, Err(CrdtError::InvalidValue { .. })));
        assert!(delta.is_none());
        assert_eq!(document.encode_state(), before);

        // Later recording is not left subscribed: a plain edit afterwards
        // is not captured by the next call.
        document.set_section(&set("four")).unwrap();
        let (result, delta) = document.edit_and_encode_delta(|_| Ok(()));
        result.unwrap();
        assert!(delta.is_none());
    }

    fn title(value: &str) -> SetSection {
        SetSection {
            section: "title".into(),
            value: json!(value),
        }
    }

    fn count(value: Value) -> SetSection {
        SetSection {
            section: "count".into(),
            value,
        }
    }

    fn counter_document() -> CrdtDocument {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "counter".into(),
                BTreeMap::from([("count".into(), SectionType::Number)]),
            )
            .unwrap();
        document
    }

    // NFR-RELIABILITY-021: writing the value a key already holds, locally
    // or received from a peer, makes no update: nothing to record, store or
    // relay. A different value still does.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn writing_the_value_a_key_holds_makes_no_update() {
        let status = json!({ "stage": "draft", "tags": ["a", 1, 2.5], "done": false });
        let mut author = note_document();
        author
            .set_property("owner", &json!({ "n": 5, "x": 5.5 }))
            .unwrap();
        let mut document = CrdtDocument::restore(&author.encode_state(), &[]).unwrap();
        document.set_section(&title("same")).unwrap();
        document.set_property("status", &status).unwrap();
        document.enable_update_recording();
        let state = document.encode_state();

        document.set_section(&title("same")).unwrap();
        document.set_property("status", &status).unwrap();
        document
            .set_property("owner", &json!({ "x": 5.5, "n": 5 }))
            .unwrap();
        let shape = document
            .define_shape(
                "note".into(),
                BTreeMap::from([("title".into(), SectionType::String)]),
            )
            .unwrap();
        assert_eq!(shape.name, "note");
        assert_eq!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
        assert_eq!(document.encode_state(), state);
        let (result, delta) =
            document.edit_and_encode_delta(|document| document.set_section(&title("same")));
        result.unwrap();
        assert_eq!(delta, None);

        document.set_section(&title("other")).unwrap();
        assert_ne!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
        document.set_property("status", &json!("done")).unwrap();
        assert_ne!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
        assert_eq!(document.get_section("title").unwrap(), Some(json!("other")));
    }

    // NFR-RELIABILITY-020: an integer Yrs would encode as a big integer,
    // which a Yjs peer reads as a JavaScript `bigint`, is refused: written
    // locally (before anything is written) or carried by a peer's update.
    // Integers a float holds exactly, floats, `undefined` and NaN are not.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn integers_no_javascript_number_holds_are_refused() {
        const UNSAFE: i64 = 9_007_199_254_740_993; // 2^53 + 1

        let mut document = counter_document();
        document.enable_update_recording();
        let state = document.encode_state();
        for value in [
            json!(UNSAFE),
            json!(-UNSAFE),
            json!(i64::MAX - 1),
            json!({ "nested": [1, { "deep": UNSAFE }] }),
        ] {
            assert!(
                matches!(
                    document.set_property("big", &value),
                    Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
                ),
                "{value}"
            );
        }
        assert!(matches!(
            document.set_section(&count(json!(UNSAFE))),
            Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
        ));
        assert_eq!(document.take_recorded_update().unwrap(), EMPTY_UPDATE);
        assert_eq!(document.encode_state(), state);

        for value in [
            json!(1_i64 << 53),
            json!(-(1_i64 << 60)),
            json!(1_000_000_000_000_000_000_i64),
            json!(i64::MIN),
            json!(u32::MAX),
            json!(1e18),
            json!(2.5),
            json!([1, 2.5, 1_i64 << 53]),
        ] {
            document.set_property("big", &value).unwrap();
        }
        for value in [json!(1_i64 << 53), json!(1e18), json!(-7)] {
            document.set_section(&count(value)).unwrap();
        }

        // A peer writing Yrs directly.
        let peer_update = |document: &CrdtDocument, key: &str, value: Any| {
            let (peer, _) = raw_peer(document);
            let properties = peer.get_or_insert_map(PROPERTIES_ROOT);
            let before = peer.transact().state_vector();
            properties.insert(&mut peer.transact_mut(), key, value);
            peer.transact().encode_state_as_update_v1(&before)
        };
        let nested = |value: Any| {
            Any::from(std::collections::HashMap::from([(
                "deep".to_string(),
                value,
            )]))
        };
        for value in [
            Any::Number(Number::Int(UNSAFE)),
            Any::from(vec![Any::Number(Number::Int(UNSAFE))]),
            nested(Any::Number(Number::Int(-UNSAFE))),
        ] {
            let update = peer_update(&document, "big", value);
            let held_before = held(&document);
            assert!(matches!(
                document.apply_update(&update),
                Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
            ));
            assert_eq!(held(&document), held_before);
            let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
            assert!(matches!(
                apply_delta(&mut server, &update),
                Err(CrdtError::InvalidSnapshot(message)) if message.contains("JavaScript")
            ));
        }
        for (key, value) in [
            ("safe", Any::Number(Number::Int(1 << 53))),
            ("min", Any::Number(Number::Int(i64::MIN))),
            ("float", Any::Number(Number::Float(0.1))),
            ("nan", Any::Number(Number::Float(f64::NAN))),
            ("infinite", Any::Number(Number::Float(f64::INFINITY))),
            ("undefined", Any::Undefined),
        ] {
            let update = peer_update(&document, key, value);
            let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
            assert!(
                apply_delta(&mut server, &update).unwrap().is_some(),
                "{key}"
            );
            document.apply_update(&update).unwrap();
        }
        let properties = document.get_properties().unwrap();
        assert_eq!(properties["safe"], json!(1_i64 << 53));
        assert_eq!(properties["min"], json!(i64::MIN));
        assert_eq!(properties["nan"], Value::Null);
        assert_eq!(properties["undefined"], Value::Null);
    }

    // Restoring applies the snapshot and the whole tail in one transaction;
    // the result is the one applying them one by one gives, deletions
    // included.
    #[test]
    fn restoring_in_one_transaction_matches_applying_updates_one_by_one() {
        let mut source = note_document();
        let snapshot = source.encode_state();
        source.enable_update_recording();
        let mut tail = Vec::new();
        let mut record = |source: &mut CrdtDocument| {
            tail.push(source.take_recorded_update().unwrap());
        };
        source.set_section(&title("one")).unwrap();
        record(&mut source);
        source
            .set_page_blocks(&json!([
                { "id": "a", "type": "text", "value": "a" },
                { "id": "b", "type": "text", "value": "b" },
                { "id": "c", "type": "text", "value": "c" }
            ]))
            .unwrap();
        record(&mut source);
        source.set_property("status", &json!("draft")).unwrap();
        record(&mut source);
        source.remove_page_block(1).unwrap();
        record(&mut source);
        source.set_section(&title("two")).unwrap();
        record(&mut source);
        source.remove_property("status").unwrap();
        record(&mut source);
        assert_eq!(tail.len(), 6);

        let restored = CrdtDocument::restore(&snapshot, &tail).unwrap();
        let mut one_by_one = CrdtDocument::new();
        one_by_one.apply_update_unchecked(&snapshot).unwrap();
        for update in &tail {
            one_by_one.apply_update_unchecked(update).unwrap();
        }
        assert_eq!(held(&restored), held(&one_by_one));
        assert_eq!(held(&restored), held(&source));
        assert_eq!(
            restored.get_page_blocks().unwrap(),
            source.get_page_blocks().unwrap()
        );
        assert_eq!(restored.get_section("title").unwrap(), Some(json!("two")));
        assert!(restored.get_properties().unwrap().is_empty());

        assert!(CrdtDocument::restore(&snapshot, &[tail[0].clone(), b"invalid".to_vec()]).is_err());
    }

    #[test]
    fn page_blocks_round_trip_in_order_whatever_their_number() {
        let block = |id: usize| json!({ "id": format!("b{id}"), "type": "text", "value": id });
        let mut document = CrdtDocument::new();
        for len in [0, 1, 50, 3, 0] {
            let blocks: Vec<Value> = (0..len).map(block).collect();
            document
                .set_page_blocks(&Value::Array(blocks.clone()))
                .unwrap();
            assert_eq!(document.get_page_blocks().unwrap(), blocks);
            let peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
            assert_eq!(peer.get_page_blocks().unwrap(), blocks);
        }
        assert!(matches!(
            document.set_page_blocks(&json!([{ "id": "a" }, "not an object"])),
            Err(CrdtError::InvalidSnapshot(_))
        ));
        assert!(document.get_page_blocks().unwrap().is_empty());
    }

    // The shape is decoded once and read again only after the `shape` root
    // changes: a shape a peer defines is seen, a conflicting one is still
    // refused, and other updates leave the answers as they were.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn the_cached_shape_follows_updates_to_the_shape() {
        let author = note_document();
        let mut server = CrdtDocument::new();
        let mut device = CrdtDocument::new();
        for document in [&server, &device] {
            assert!(matches!(
                document.section_type("title"),
                Err(CrdtError::UnknownShape(_))
            ));
        }
        apply_delta(&mut server, &author.encode_state())
            .unwrap()
            .unwrap();
        device.apply_update(&author.encode_state()).unwrap();
        for document in [&mut server, &mut device] {
            assert_eq!(document.section_type("title").unwrap(), SectionType::String);
            document.set_section(&title("hello")).unwrap();
            assert!(matches!(
                document.set_section(&title_number()),
                Err(CrdtError::InvalidValue { .. })
            ));
        }

        // Typing and a property leave the shape root alone.
        let (peer, _) = raw_peer(&server);
        let properties = peer.get_or_insert_map(PROPERTIES_ROOT);
        let before = peer.transact().state_vector();
        let body = body_text(&peer);
        {
            let mut txn = peer.transact_mut();
            yrs::Text::push(&body, &mut txn, "typing");
            properties.insert(&mut txn, "status", "draft");
        }
        let unrelated = peer.transact().encode_state_as_update_v1(&before);
        apply_delta(&mut server, &unrelated).unwrap().unwrap();
        device.apply_update(&unrelated).unwrap();
        for document in [&server, &device] {
            assert_eq!(document.section_type("title").unwrap(), SectionType::String);
            assert!(matches!(
                document.section_type("body"),
                Err(CrdtError::UnknownSection { .. })
            ));
        }

        // A peer redefining the shape is refused, even when the sections
        // still fit the new one.
        let (rival, _) = raw_peer(&server);
        let shape_root = rival.get_or_insert_map(SHAPE_ROOT);
        let before = rival.transact().state_vector();
        let redefined = ObjectShape {
            name: "note".into(),
            sections: BTreeMap::from([
                ("title".into(), SectionType::String),
                ("extra".into(), SectionType::Boolean),
            ]),
        };
        shape_root.insert(
            &mut rival.transact_mut(),
            SHAPE_DEFINITION,
            yrs::encoding::serde::to_any(&redefined).unwrap(),
        );
        let conflict = rival.transact().encode_state_as_update_v1(&before);
        assert_eq!(
            apply_delta(&mut server, &conflict),
            Err(CrdtError::ShapeConflict("note".into()))
        );
        assert_eq!(
            device.apply_update(&conflict),
            Err(CrdtError::ShapeConflict("note".into()))
        );
        assert_eq!(device.section_type("title").unwrap(), SectionType::String);
        assert!(matches!(
            device.section_type("extra"),
            Err(CrdtError::UnknownSection { .. })
        ));
        device.set_section(&title("still a string")).unwrap();
    }

    fn title_number() -> SetSection {
        SetSection {
            section: "title".into(),
            value: json!(7),
        }
    }

    // JSON values become Yrs values without a detour through text: an
    // integer stays an integer, a float a float, nesting is kept.
    #[test]
    fn json_values_keep_integers_floats_and_nesting() {
        let mut document = counter_document();
        for value in [
            json!(5),
            json!(-5),
            json!(0),
            json!(5.5),
            json!(1_u64 << 40),
        ] {
            document.set_section(&count(value.clone())).unwrap();
            let read = document.get_section("count").unwrap().unwrap();
            assert_eq!(read, value);
            assert_eq!(read.is_f64(), value.is_f64(), "{read}");
        }
        let nested = json!({
            "list": [1, 2.5, "x", true, null, [3, { "deep": -4 }]],
            "map": { "a": 1, "b": { "c": [0.25] } }
        });
        document.set_property("nested", &nested).unwrap();
        assert_eq!(document.get_properties().unwrap()["nested"], nested);
        let peer = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        assert_eq!(peer.get_properties().unwrap()["nested"], nested);
        assert_eq!(peer.get_section("count").unwrap(), Some(json!(1_u64 << 40)));
    }

    /// A document holding automations: `mark_done` watches Progress and
    /// sets Status; `flag_status` watches Status and sets Flag. One device
    /// refuses the second beside the first (FR-AUTO-064), so each is saved on
    /// a device of its own, offline, and the two merge: what one automation
    /// writes must still run no other (FR-AUTO-013).
    fn automated_document() -> CrdtDocument {
        let mut document = CrdtDocument::new();
        document.enable_update_recording();
        let mut mine = CrdtDocument::new();
        mine.set_automation(
            "a1",
            &json!({
                "name": "Mark done",
                "context": {
                    "progress": { "kind": "property", "name": "Progress" },
                    "status": { "kind": "property", "name": "Status" }
                },
                "when": [{ "kind": "changed", "handle": "progress" }],
                "if": ["progress >= 100"],
                "then": [{ "kind": "set", "handle": "status", "value": "\"Done\"" }]
            }),
        )
        .unwrap();
        let mut elsewhere = CrdtDocument::new();
        elsewhere.set_automation("a2", &flag_status()).unwrap();
        document.apply_update(&mine.encode_state()).unwrap();
        document.apply_update(&elsewhere.encode_state()).unwrap();
        document.take_recorded_update().unwrap();
        document
    }

    fn flag_status() -> Value {
        json!({
            "name": "Flag status",
            "context": {
                "status": { "kind": "property", "name": "Status" },
                "flag": { "kind": "property", "name": "Flag" }
            },
            "when": [{ "kind": "changed", "handle": "status" }],
            "then": [{ "kind": "set", "handle": "flag", "value": "true" }]
        })
    }

    // FR-AUTO-063, FR-AUTO-248 (DR-0079): a single-rule automation that
    // modifies and writes back to a value it watches is accepted, runs once
    // per user edit, its own write runs nothing (FR-AUTO-013), and it can be
    // turned off.
    #[test]
    fn a_stored_automation_that_watches_what_it_writes_still_runs() {
        let mut document = CrdtDocument::new();
        let in_place = json!({
            "name": "Count",
            "context": { "n": { "kind": "property", "name": "N", "type": "integer" } },
            "when": [{ "kind": "changed", "handle": "n" }],
            "then": [{ "kind": "set", "handle": "n", "value": "n + 1" }]
        });
        document.set_automation("a1", &in_place).unwrap();
        document
            .set_property("N", &json!({ "type": "integer", "value": 1 }))
            .unwrap();
        let runs = document.run_triggered_automations(NOW);
        assert_eq!(runs.len(), 1);
        assert!(matches!(runs[0].result, AutomationResult::Ran { .. }));
        assert_eq!(
            property(&document, "N"),
            Some(json!({ "type": "integer", "value": 2 }))
        );
        assert!(document.run_triggered_automations(NOW).is_empty());
        let mut off = in_place;
        off["enabled"] = json!(false);
        document.set_automation("a1", &off).unwrap();
    }

    // FR-AUTO-064, FR-AUTO-248: the document refuses an automation that
    // watches what another enabled one writes (and a disabled one is kept,
    // enabling refused while the other is on), while single-rule in-place
    // modification on an independent property is accepted.
    #[test]
    fn an_automation_that_would_run_another_is_refused() {
        let mut document = CrdtDocument::new();
        document
            .set_automation(
                "a1",
                &json!({
                    "name": "Mark done",
                    "context": {
                        "progress": { "kind": "property", "name": "Progress" },
                        "status": { "kind": "property", "name": "Status" }
                    },
                    "when": [{ "kind": "changed", "handle": "progress" }],
                    "then": [{ "kind": "set", "handle": "status", "value": "\"Done\"" }]
                }),
            )
            .unwrap();
        let refused = document.set_automation("a2", &flag_status()).unwrap_err();
        assert!(
            refused.to_string().contains("“Mark done” writes"),
            "{refused}"
        );
        assert_eq!(document.automations().len(), 1);

        let mut off = flag_status();
        off["enabled"] = json!(false);
        document.set_automation("a2", &off).unwrap();
        assert!(document.set_automation("a2", &flag_status()).is_err());

        // Single-rule in-place update on an unrelated property is allowed (FR-AUTO-248).
        let self_trim = json!({
            "name": "Trim note",
            "context": { "note": { "kind": "property", "name": "Note", "type": "string" } },
            "when": [{ "kind": "changed", "handle": "note" }],
            "then": [{ "kind": "set", "handle": "note", "value": "note.trim()" }]
        });
        document.set_automation("a3", &self_trim).unwrap();
    }

    fn property(document: &CrdtDocument, name: &str) -> Option<Value> {
        document.get_properties().unwrap().get(name).cloned()
    }

    const NOW: i64 = 1_796_299_200_000;

    // FR-AUTO-010, FR-AUTO-013, FR-AUTO-014: a change the device makes runs
    // the automations that watch it, in the same update, and what they
    // write runs nothing more.
    #[test]
    fn a_change_the_device_makes_runs_the_automations_that_watch_it() {
        let mut document = automated_document();
        document
            .set_property("Progress", &json!({ "type": "integer", "value": 100 }))
            .unwrap();
        let runs = document.run_triggered_automations(NOW);
        assert_eq!(
            runs,
            [AutomationRun {
                automation: "a1".into(),
                name: "Mark done".into(),
                result: AutomationResult::Ran {
                    changed: vec!["Status".into()],
                    made: vec![],
                },
            }]
        );
        assert_eq!(
            property(&document, "Status"),
            Some(json!({ "type": "string", "value": "Done" }))
        );
        // The automation that watches Status did not run: what an
        // automation writes triggers nothing.
        assert_eq!(property(&document, "Flag"), None);

        // One update carries the change and what it ran.
        let update = document.take_recorded_update().unwrap();
        let mut peer = CrdtDocument::new();
        peer.apply_update(&document.encode_state()).unwrap();
        let mut from_update = automated_document();
        from_update.apply_update(&update).unwrap();
        assert_eq!(property(&from_update, "Status"), property(&peer, "Status"));
        assert_eq!(
            property(&from_update, "Progress"),
            property(&peer, "Progress")
        );

        // Nothing is left to run.
        assert!(document.run_triggered_automations(NOW).is_empty());
    }

    // FR-AUTO-010: a condition that does not hold writes nothing; an
    // unchanged value runs nothing; a disabled automation never runs.
    #[test]
    fn only_a_change_that_meets_the_conditions_writes() {
        let mut document = automated_document();
        document
            .set_property("Progress", &json!({ "type": "integer", "value": 40 }))
            .unwrap();
        let runs = document.run_triggered_automations(NOW);
        assert_eq!(
            runs[0].result,
            AutomationResult::Skipped {
                condition: 0,
                made: vec![]
            }
        );
        assert_eq!(property(&document, "Status"), None);

        document
            .set_property("Progress", &json!({ "type": "integer", "value": 40 }))
            .unwrap();
        assert!(document.run_triggered_automations(NOW).is_empty());

        let mut disabled = document.automations()[0].1.clone();
        disabled["enabled"] = json!(false);
        document.set_automation("a1", &disabled).unwrap();
        document
            .set_property("Progress", &json!({ "type": "integer", "value": 100 }))
            .unwrap();
        assert!(document.run_triggered_automations(NOW).is_empty());
        assert_eq!(property(&document, "Status"), None);
    }

    // FR-AUTO-012: an update merged from another device runs nothing here;
    // the device that made it already did.
    #[test]
    fn an_update_from_elsewhere_runs_no_automation() {
        let mut device = automated_document();
        let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        other.enable_update_recording();
        other
            .set_property("Progress", &json!({ "type": "integer", "value": 100 }))
            .unwrap();
        // The other copy never ran its automations: its update holds the
        // change alone.
        let update = other.take_recorded_update().unwrap();
        device.apply_update(&update).unwrap();
        assert!(device.run_triggered_automations(NOW).is_empty());
        assert_eq!(property(&device, "Status"), None);
    }

    // FR-AUTO-016: two devices that change one document offline, each
    // running its automations, end at the same document once each holds
    // the other's updates; nothing runs again on the merge.
    #[test]
    fn automations_run_offline_on_two_devices_converge() {
        let mut left = automated_document();
        let mut right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        right.enable_update_recording();
        left.set_property("Progress", &json!({ "type": "integer", "value": 100 }))
            .unwrap();
        assert_eq!(left.run_triggered_automations(NOW).len(), 1);
        right
            .set_property("Status", &json!({ "type": "string", "value": "Blocked" }))
            .unwrap();
        // The right device's own change to Status runs `a2` there.
        assert_eq!(right.run_triggered_automations(NOW).len(), 1);
        sync(&mut left, &mut right);
        assert!(left.run_triggered_automations(NOW).is_empty());
        assert!(right.run_triggered_automations(NOW).is_empty());
        assert_eq!(
            left.get_properties().unwrap(),
            right.get_properties().unwrap()
        );
        assert_eq!(
            property(&left, "Flag"),
            Some(json!({ "type": "boolean", "value": true }))
        );
    }

    // FR-AUTO-007: an automation that cannot run is refused when written.
    #[test]
    fn an_automation_that_cannot_run_is_refused() {
        let mut document = CrdtDocument::new();
        let refused = document.set_automation(
            "bad",
            &json!({
                "name": "Loops",
                "context": { "x": { "kind": "property", "name": "X" } },
                "when": [{ "kind": "changed", "handle": "x" }],
                "if": ["loop { }"],
                "then": [{ "kind": "set", "handle": "x", "value": "1" }]
            }),
        );
        assert!(matches!(refused, Err(CrdtError::InvalidAutomation(_))));
        assert!(matches!(
            document.set_automation(
                "bad",
                &json!({ "name": "?", "when": [{ "kind": "webhook" }] })
            ),
            Err(CrdtError::InvalidAutomation(_))
        ));
        assert!(document.automations().is_empty());
    }

    // FR-AUTO-053: an automation reads the value its trigger's change
    // replaced as `old`, the first of several changes before it runs.
    #[test]
    fn the_core_hands_on_the_value_before_a_change() {
        let mut document = CrdtDocument::new();
        document
            .set_property("Status", &json!({ "type": "string", "value": "Draft" }))
            .unwrap();
        document.take_local_changes();
        document
            .set_automation(
                "a1",
                &json!({
                    "name": "Note the step",
                    "context": {
                        "status": { "kind": "property", "name": "Status", "type": "string" },
                        "note": { "kind": "property", "name": "Note", "type": "string" }
                    },
                    "when": [{ "kind": "changed", "handle": "status" }],
                    "if": ["old.status != status"],
                    "then": [{ "kind": "set", "handle": "note", "value": "old.status + \" → \" + status" }]
                }),
            )
            .unwrap();
        for value in ["Review", "Ready"] {
            document
                .set_property("Status", &json!({ "type": "string", "value": value }))
                .unwrap();
        }
        let runs = document.run_triggered_automations(NOW);
        assert!(matches!(runs[0].result, AutomationResult::Ran { .. }));
        assert_eq!(
            property(&document, "Note"),
            Some(json!({ "type": "string", "value": "Draft → Ready" }))
        );
    }

    // FR-AUTO-055: what an automation wrote is data. Replaying the stored
    // updates, at any later time, gives the same document and runs nothing:
    // `today` and `now` are when the change was made, never when it is read.
    #[test]
    fn replaying_the_updates_gives_what_the_automation_wrote_then() {
        let mut device = CrdtDocument::new();
        device.enable_update_recording();
        device
            .set_automation(
                "a1",
                &json!({
                    "name": "Stamp",
                    "context": {
                        "status": { "kind": "property", "name": "Status", "type": "string" },
                        "stamp": { "kind": "property", "name": "Stamp" }
                    },
                    "when": [{ "kind": "changed", "handle": "status" }],
                    "then": [{ "kind": "set", "handle": "stamp", "value": "today" }]
                }),
            )
            .unwrap();
        let saved = device.take_recorded_update().unwrap();
        device
            .set_property("Status", &json!({ "type": "string", "value": "Ready" }))
            .unwrap();
        assert_eq!(device.run_triggered_automations(NOW).len(), 1);
        let changed = device.take_recorded_update().unwrap();
        let stamp = property(&device, "Stamp");
        assert_eq!(
            stamp,
            Some(json!({ "type": "string", "value": "2026-12-03" }))
        );

        // The server's log, read back a year later, on another copy.
        let a_year_later = NOW + 365 * 24 * 60 * 60 * 1000;
        let mut replayed = CrdtDocument::restore(&[], &[saved.clone(), changed.clone()]).unwrap();
        assert_eq!(property(&replayed, "Stamp"), stamp);
        assert!(replayed.run_triggered_automations(a_year_later).is_empty());
        assert_eq!(property(&replayed, "Stamp"), stamp);
        // In any order of arrival, and again: the same document.
        let mut merged = CrdtDocument::new();
        for update in [&changed, &saved, &changed] {
            let _ = merged.apply_update(update);
        }
        let _ = merged.apply_update(&saved);
        let _ = merged.apply_update(&changed);
        assert!(merged.run_triggered_automations(a_year_later).is_empty());
        assert_eq!(
            merged.get_properties().unwrap(),
            replayed.get_properties().unwrap()
        );
    }

    // FR-AUTO-001: two writers who change two automations offline both
    // keep their change; a document holds a bounded number of them.
    #[test]
    fn two_writers_change_two_automations_and_both_stay() {
        let mut left = automated_document();
        let mut right = CrdtDocument::restore(&left.encode_state(), &[]).unwrap();
        // Each turns its own off, which the other being on does not refuse
        // (FR-AUTO-064).
        let mut renamed = left.automations()[0].1.clone();
        renamed["name"] = json!("Mark done, renamed");
        renamed["enabled"] = json!(false);
        left.set_automation("a1", &renamed).unwrap();
        let mut disabled = right.automations()[1].1.clone();
        disabled["enabled"] = json!(false);
        right.set_automation("a2", &disabled).unwrap();
        sync(&mut left, &mut right);
        assert_eq!(left.automations(), right.automations());
        assert_eq!(left.automations()[0].1["name"], json!("Mark done, renamed"));
        assert_eq!(left.automations()[1].1["enabled"], json!(false));

        let template = left.automations()[0].1.clone();
        for index in left.automations().len()..MAX_AUTOMATIONS {
            left.set_automation(&format!("more-{index}"), &template)
                .unwrap();
        }
        assert!(matches!(
            left.set_automation("one-too-many", &template),
            Err(CrdtError::InvalidAutomation(_))
        ));
        // Changing one it holds is still allowed.
        left.set_automation("a1", &template).unwrap();
    }

    // FR-AUTO-011: a run that cannot store one of its writes writes none.
    #[test]
    fn a_failed_run_writes_nothing() {
        let mut document = CrdtDocument::new();
        document
            .set_automation(
                "a1",
                &json!({
                    "name": "Half",
                    "context": {
                        "x": { "kind": "property", "name": "X" },
                        "y": { "kind": "property", "name": "Y" },
                        "title": { "kind": "property", "name": "title" }
                    },
                    "when": [{ "kind": "changed", "handle": "y" }],
                    "then": [
                        { "kind": "set", "handle": "x", "value": "y + 1" },
                        { "kind": "set", "handle": "title", "value": "3" }
                    ]
                }),
            )
            .unwrap();
        document
            .set_property("Y", &json!({ "type": "integer", "value": 1 }))
            .unwrap();
        let runs = document.run_triggered_automations(NOW);
        assert!(matches!(runs[0].result, AutomationResult::Failed { .. }));
        assert_eq!(property(&document, "X"), None);
    }

    // FR-AUTO-020: a scheduled run writes once, under the copy that runs
    // it, and triggers nothing; one without a schedule is refused.
    #[test]
    fn a_scheduled_run_writes_and_triggers_nothing() {
        let mut document = automated_document();
        // `a2` watches the Status this writes: saved on a device of its own
        // and merged, as `automated_document` does (FR-AUTO-064).
        let mut elsewhere = CrdtDocument::new();
        elsewhere
            .set_automation(
                "a3",
                &json!({
                    "name": "Log every hour",
                    "context": {
                        "log": { "kind": "property", "name": "Log" },
                        "status": { "kind": "property", "name": "Status" }
                    },
                    "when": [{ "kind": "schedule", "every_minutes": 60 }],
                    "then": [
                        { "kind": "append", "handle": "log", "value": "today" },
                        { "kind": "set", "handle": "status", "value": "\"Checked\"" }
                    ]
                }),
            )
            .unwrap();
        document.apply_update(&elsewhere.encode_state()).unwrap();
        let run = document
            .run_scheduled_automation("a3", NOW, &PluginAnswers::new())
            .unwrap();
        assert_eq!(
            run.result,
            AutomationResult::Ran {
                changed: vec!["Log".into(), "Status".into()],
                made: vec![],
            }
        );
        assert_eq!(
            property(&document, "Log"),
            Some(json!({ "type": "list", "item_type": "string", "value": ["2026-12-03"] }))
        );
        // `a2` watches Status, but a scheduled write triggers nothing.
        assert!(document.run_triggered_automations(NOW).is_empty());
        assert_eq!(property(&document, "Flag"), None);
        assert!(matches!(
            document.run_scheduled_automation("a1", NOW, &PluginAnswers::new()),
            Err(CrdtError::InvalidAutomation(_))
        ));
        assert!(matches!(
            document.run_scheduled_automation("missing", NOW, &PluginAnswers::new()),
            Err(CrdtError::InvalidAutomation(_))
        ));
    }

    /// A catalog of one plugin, `weather`, whose query is `current(at:
    /// place) -> { temperature: number, summary: text }` (DR-0073).
    fn weather_catalog() -> planrs_automation::plugins::PluginCatalog {
        serde_json::from_value(json!({ "plugins": [{
            "alias": "weather",
            "name": "Weather",
            "functions": [{
                "name": "current",
                "wit_name": "current",
                "kind": "query",
                "params": [{ "name": "at", "type": { "type": "coordinates" } }],
                "returns": { "type": "record", "fields": {
                    "temperature": { "type": "float" },
                    "summary": { "type": "string" }
                } }
            }]
        }] }))
        .unwrap()
    }

    // FR-AUTO-021, FR-AUTO-133, FR-AUTO-135: the server schedules an
    // automation that calls a plugin whatever plugins it loaded; its run
    // stops at the call, writing nothing, then writes with the answer.
    #[test]
    fn a_scheduled_run_stops_at_a_plugin_call_then_writes_with_its_answer() {
        use planrs_automation::plugins::PluginCall;
        let catalog = weather_catalog();
        let mut document = CrdtDocument::new();
        document
            .set_property(
                "Home",
                &json!({ "type": "coordinates", "value": { "lat": 1.5, "lng": 2.5 } }),
            )
            .unwrap();
        document
            .set_automation_with(
                "w",
                &json!({
                    "name": "Weather report",
                    "context": {
                        "home": { "kind": "property", "name": "Home", "type": "coordinates" },
                        "report": { "kind": "property", "name": "Report", "type": "string" }
                    },
                    "when": [{ "kind": "schedule", "every_minutes": 60 }],
                    "if": ["weather.current(home).temperature > 20"],
                    "then": [{ "kind": "set", "handle": "report", "value": "weather.current(home).summary" }]
                }),
                &catalog,
            )
            .unwrap();
        let scheduled = crate::ports::repository::scheduled_automations(&document);
        assert_eq!(
            scheduled
                .iter()
                .map(|automation| automation.id.as_str())
                .collect::<Vec<_>>(),
            ["w"]
        );
        let call = PluginCall {
            alias: "weather".into(),
            function: "current".into(),
            args: vec![json!({ "lat": 1.5, "lng": 2.5 })],
        };
        let mut answers = PluginAnswers::new();
        let run = document
            .run_scheduled_automation_with(
                "w",
                NOW,
                planrs_automation::Answers {
                    catalog: &catalog,
                    answers: &answers,
                },
            )
            .unwrap();
        assert_eq!(
            run.result,
            AutomationResult::NeedsCall {
                call: call.clone(),
                part: planrs_automation::Part::Condition(0),
            }
        );
        assert_eq!(property(&document, "Report"), None);
        answers.insert(call, Ok(json!({ "temperature": 25.0, "summary": "Sunny" })));
        let run = document
            .run_scheduled_automation_with(
                "w",
                NOW,
                planrs_automation::Answers {
                    catalog: &catalog,
                    answers: &answers,
                },
            )
            .unwrap();
        assert_eq!(
            run.result,
            AutomationResult::Ran {
                changed: vec!["Report".into()],
                made: vec![],
            }
        );
        assert_eq!(
            property(&document, "Report"),
            Some(json!({ "type": "string", "value": "Sunny" }))
        );
    }

    // -----------------------------------------------------------------------
    // The page's own blocks (DR-0066): an entry of the page is a field of a
    // block, a checklist of the page a list of its blocks, both read and
    // written inside the page's own update, by the device's own changes.
    // -----------------------------------------------------------------------

    /// The checklist `list` of the page whole, as an automation's list.
    fn tasks_list() -> Value {
        json!({
            "kind": "list",
            "block": "list",
            "in_page": true,
            "fields": {
                "checked": { "name": "checked", "type": "boolean" },
                "label": { "name": "label", "type": "string" }
            },
            "source": { "kind": "checklist", "label": "Tasks" }
        })
    }

    /// Sets Progress to the share of ticked entries when a tick changes.
    fn progress() -> Value {
        json!({
            "name": "Progress",
            "context": {
                "tasks": tasks_list(),
                "progress": { "kind": "property", "name": "Progress", "type": "integer" }
            },
            "when": [{ "kind": "changed", "handle": "tasks.checked" }],
            "then": [{
                "kind": "set",
                "handle": "progress",
                "value": "tasks.count(|t| t.checked) * 100 / max(tasks.count(), 1)"
            }]
        })
    }

    /// Ticks every entry when Done becomes true.
    fn close_all() -> Value {
        json!({
            "name": "Close all",
            "context": {
                "tasks": tasks_list(),
                "done": { "kind": "property", "name": "Done", "type": "boolean" }
            },
            "when": [{ "kind": "changed", "handle": "done" }],
            "if": ["done"],
            "then": [{
                "kind": "for_each", "list": "tasks", "item": "task",
                "then": [{ "kind": "set", "handle": "task.checked", "value": "true" }]
            }]
        })
    }

    const RULES_PAGE: &str = "0190a000-0000-7000-8000-00000000d0c1";
    const RULES_LIST: &str = "0190a000-0000-7000-8000-0000000b10c1";

    /// A device's copy of a page, `RULES_PAGE`, with the checklist
    /// `RULES_LIST` of two entries and `automations` stored with rules.
    fn rules_device(automations: &[(&str, Value)]) -> CrdtDocument {
        let (mut device, _) = synced_pair(&json!([{ "id": RULES_LIST, "type": "checklist" }]));
        let entries = [
            entry("0190a000-0000-7000-8000-0000000e0001", "Plan", false),
            entry("0190a000-0000-7000-8000-0000000e0002", "Ship", true),
        ];
        device
            .add_blocks(
                &entries
                    .iter()
                    .map(|block| NewBlock {
                        block: block.clone(),
                        parent: Some(RULES_LIST.into()),
                        before: None,
                        label: None,
                    })
                    .collect::<Vec<_>>(),
            )
            .unwrap();
        device.set_page_id(RULES_PAGE);
        for (id, automation) in automations {
            device.set_automation(id, automation).unwrap();
        }
        let mut device = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        device.set_page_id(RULES_PAGE);
        device.enable_update_recording();
        device
    }

    /// A rule of `on`, the condition `condition`, renaming every entry.
    fn rename_all(on: &str, condition: &str) -> Value {
        let list = format!("<value block=\"{RULES_LIST}\" doc=\"{RULES_PAGE}\"/>");
        let document = |text: &str| {
            format!(
                "<expression v=\"1\">{}</expression>",
                text.replace("#Tasks", &list)
            )
        };
        json!({
            "name": "Rename all",
            "rules": [{
                "on": document(on),
                "if": [document(condition)],
                "then": [{
                    "kind": "for_each",
                    "list": document("#Tasks"),
                    "item": "t",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "field": "label" } },
                        "value": document("&quot;Done&quot;")
                    }]
                }]
            }]
        })
    }

    // DR-0074 package E4a (FR-AUTO-010, FR-AUTO-158, FR-AUTO-202): a rule
    // on a checklist of the page runs inside the tick, its members read
    // through the derived values, reported by rule; on a schedule the
    // server's run reads the page the same way.
    #[test]
    fn rules_run_on_a_change_and_on_a_schedule() {
        let mut device = rules_device(&[(
            "r1",
            rename_all("#Tasks.checked.changed", "#Tasks.all(|t| t.checked)"),
        )]);
        device
            .set_block_fields(
                "0190a000-0000-7000-8000-0000000e0001",
                &json!({ "checked": true }),
            )
            .unwrap();
        let mut changes = device.take_local_changes();
        let runs = device.run_automations_for(&mut changes, NOW);
        assert_eq!(runs.len(), 1, "{runs:?}");
        let AutomationResult::Rules { rules, changed, .. } = &runs[0].result else {
            panic!("{runs:?}");
        };
        assert_eq!((rules.len(), rules[0].skipped), (1, None));
        assert_eq!(changed.len(), 2, "{changed:?}");
        assert!(
            changed.iter().all(|label| !label.contains("v_")),
            "{changed:?}"
        );

        let mut server =
            rules_device(&[("s1", rename_all("schedule(&quot;0 9 * * *&quot;)", "true"))]);
        let run = server
            .run_scheduled_automation("s1", NOW, &PluginAnswers::new())
            .unwrap();
        assert!(
            matches!(run.result, AutomationResult::Rules { .. }),
            "{run:?}"
        );
    }

    // FR-AUTO-044, FR-AUTO-222 (DR-0074 package P2d): a rule reading a
    // value of another page is left to the device, which reads that page,
    // however this page's document finds the value: never run inside the
    // write, where it would fail as reading a missing value.
    #[test]
    fn a_rule_reading_another_pages_value_is_left_to_the_device() {
        let theirs = "<value doc=\"0190a000-0000-7000-8000-00000000f001\" \
                      property=\"0190a000-0000-7000-8000-00000000f0a1\"/>";
        let mut device = rules_device(&[(
            "o1",
            rename_all("#Tasks.checked.changed", &format!("{theirs} == 1")),
        )]);
        device
            .set_block_fields(
                "0190a000-0000-7000-8000-0000000e0001",
                &json!({ "checked": true }),
            )
            .unwrap();
        let mut changes = device.take_local_changes();
        let runs = device.run_automations_for(&mut changes, NOW);
        assert!(runs.is_empty(), "{runs:?}");
        assert_eq!(changes.automations, BTreeSet::from(["o1".to_owned()]));
        // FR-AUTO-042: the server, which runs a schedule, reads none of
        // another page's values, found here or not.
        let refused = device.set_automation(
            "s1",
            &rename_all("schedule(&quot;0 9 * * *&quot;)", &format!("{theirs} == 1")),
        );
        assert!(
            matches!(&refused, Err(CrdtError::InvalidAutomation(message))
                if message.contains("a schedule can use only")),
            "{refused:?}"
        );
    }

    // FR-AUTO-044, FR-AUTO-222, FR-AUTO-042, FR-AUTO-198 (DR-0074 package P2d):
    // a rule writing another page's property is saved and left to the device;
    // duplicate writes across rules, schedules touching it, and another page's
    // blocks/entries are refused on save.
    #[test]
    fn a_rule_writing_another_pages_property_is_saved_and_left_to_the_device() {
        let other = "0190a000-0000-7000-8000-00000000f001";
        let theirs = "0190a000-0000-7000-8000-00000000f0a1";
        let list = format!("<value block=\"{RULES_LIST}\" doc=\"{RULES_PAGE}\"/>");
        let write_other = json!({
            "name": "Mark ready",
            "rules": [{
                "on": format!("<expression v=\"1\">{list}.checked.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": other, "property": theirs } },
                    "value": "<expression v=\"1\">true</expression>",
                }],
            }],
        });
        let mut device = rules_device(&[("w1", write_other)]);
        device
            .set_block_fields(
                "0190a000-0000-7000-8000-0000000e0001",
                &json!({ "checked": true }),
            )
            .unwrap();
        let mut changes = device.take_local_changes();
        let runs = device.run_automations_for(&mut changes, NOW);
        assert!(runs.is_empty(), "{runs:?}");
        assert_eq!(changes.automations, BTreeSet::from(["w1".to_owned()]));

        // Two rules setting the same property on another page are refused (FR-AUTO-198).
        let duplicate = json!({
            "name": "Duplicate write",
            "rules": [
                {
                    "on": format!("<expression v=\"1\">{list}.checked.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": other, "property": theirs } },
                        "value": "<expression v=\"1\">true</expression>",
                    }],
                },
                {
                    "on": format!("<expression v=\"1\">{list}.checked.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": other, "property": theirs } },
                        "value": "<expression v=\"1\">false</expression>",
                    }],
                },
            ],
        });
        let dup = device.set_automation("d1", &duplicate);
        assert!(
            matches!(&dup, Err(CrdtError::InvalidAutomation(message))
                if message.contains("rule 1 writes")),
            "{dup:?}"
        );

        // A rule reading another page's block is refused on save (FR-AUTO-044).
        let other_block =
            format!("<value block=\"0190a000-0000-7000-8000-00000000b001\" doc=\"{other}\"/>");
        let refused_block = device.set_automation(
            "b1",
            &rename_all(
                "#Tasks.checked.changed",
                &format!("{other_block}.count() > 0"),
            ),
        );
        assert!(
            matches!(&refused_block, Err(CrdtError::InvalidAutomation(_))),
            "{refused_block:?}"
        );
    }

    // FR-AUTO-222 (DR-0074 package P2d): querying another page with
    // automation_handles resolves only that page's own properties and never
    // leaks table handles stored beside the automation, even when that page is
    // also a table row.
    #[test]
    fn automation_handles_for_another_page_returns_only_its_properties() {
        let other_id = "0190a000-0000-7000-8000-00000000f002";
        let mut other = CrdtDocument::new();
        other.declare_page(other_id).unwrap();
        let ready_id = other
            .create_property(
                other_id,
                "Ready",
                &json!({ "type": "boolean", "value": true }),
                NOW,
            )
            .unwrap();
        let table = "0190a000-0000-7000-8000-00000000b009";
        let column = "0190a000-0000-7000-8000-00000000c009";
        let cell_name = format!(
            "v_{}_cell_{}_{}_{}",
            RULES_PAGE.replace('-', "_"),
            table.replace('-', "_"),
            other_id.replace('-', "_"),
            column.replace('-', "_"),
        );
        let ready_name = format!(
            "v_{}_prop_{}",
            other_id.replace('-', "_"),
            ready_id.replace('-', "_"),
        );
        let definition = json!({
            "name": "Mixed",
            "rules": [{
                "on": format!("<expression v=\"1\"><value block=\"{RULES_LIST}\" doc=\"{RULES_PAGE}\"/>.changed</expression>"),
                "if": [format!(
                    "<expression v=\"1\"><value doc=\"{other_id}\" property=\"{ready_id}\"/> &amp;&amp; <value block=\"{table}\" column=\"{column}\" doc=\"{RULES_PAGE}\" row=\"{other_id}\"/> == 1</expression>"
                )],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": other_id, "property": ready_id } },
                    "value": "<expression v=\"1\">false</expression>",
                }],
            }],
            "tables": {
                cell_name: {
                    "kind": "property",
                    "name": "Score",
                    "document": other_id,
                    "type": "integer",
                },
            },
        });
        let handles = other
            .automation_handles(&definition, other_id, RULES_PAGE)
            .unwrap();
        assert_eq!(
            handles.keys().cloned().collect::<Vec<_>>(),
            vec![ready_name.clone()]
        );
        assert_eq!(
            handles[&ready_name],
            planrs_automation::property_handle(
                "Ready",
                Some(other_id),
                &json!({ "type": "boolean" })
            )
        );
    }

    /// Plan, Build (ticked), and Ship.
    fn three_entries() -> Vec<Value> {
        vec![
            entry("e1", "Plan", false),
            entry("e2", "Build", true),
            entry("e3", "Ship", false),
        ]
    }

    /// A device's copy of a page with the checklist `list` of `entries` and
    /// `automations`, as it is once loaded: nothing of it left to run.
    fn checklist_device(entries: &[Value], automations: &[(&str, Value)]) -> CrdtDocument {
        let (mut device, _) = checklist_pair(entries);
        for (id, automation) in automations {
            device.set_automation(id, automation).unwrap();
        }
        let mut device = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        device.enable_update_recording();
        device
    }

    /// The field `field` of the block `id` as the document reads it.
    fn field_of(document: &CrdtDocument, id: &str, field: &str) -> Option<Value> {
        document
            .block(id)
            .unwrap()
            .and_then(|block| block.get(field).cloned())
    }

    fn integer(value: i64) -> Value {
        json!({ "type": "integer", "value": value })
    }

    fn ran(automation: &str, name: &str, changed: &[&str]) -> AutomationRun {
        AutomationRun {
            automation: automation.into(),
            name: name.into(),
            result: AutomationResult::Ran {
                changed: changed.iter().map(|label| (*label).to_owned()).collect(),
                made: vec![],
            },
        }
    }

    // FR-AUTO-010, FR-AUTO-014, FR-AUTO-041, FR-AUTO-082, FR-AUTO-087
    // (DR-0066): ticking an entry of the page is this device's change of a
    // field of its block; the automation counting the checklist's ticks runs
    // inside the write, and one update carries the tick and what it wrote.
    #[test]
    fn a_tick_and_what_its_automation_writes_are_one_update() {
        let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
        assert_eq!(device.take_local_changes(), LocalChanges::default());
        let before = device.encode_state();
        device
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(
            changes.fields,
            BTreeMap::from([(
                "e1".to_owned(),
                BTreeMap::from([("checked".to_owned(), Some(json!(false)))])
            )])
        );
        assert!(changes.properties.is_empty() && changes.inside.is_empty());
        let runs = device.run_automations_for(&mut changes, NOW);
        assert_eq!(runs, [ran("a1", "Progress", &["Progress"])]);
        assert!(changes.automations.is_empty());
        assert_eq!(property(&device, "Progress"), Some(integer(66)));

        // One update: another copy that applies it holds both.
        let update = device.take_recorded_update().unwrap();
        let mut other = CrdtDocument::restore(&before, &[]).unwrap();
        other.apply_update(&update).unwrap();
        assert_eq!(field_of(&other, "e1", "checked"), Some(json!(true)));
        assert_eq!(property(&other, "Progress"), Some(integer(66)));
        // What the automation wrote is no change of the device's.
        assert_eq!(device.take_local_changes(), LocalChanges::default());
        assert!(device.run_triggered_automations(NOW).is_empty());

        // The indent is none of the list's values, and a tick written back
        // to what it was changed nothing: neither runs it.
        device
            .set_block_fields("e2", &json!({ "indent": 1 }))
            .unwrap();
        device
            .set_block_fields("e3", &json!({ "checked": true }))
            .unwrap();
        device
            .set_block_fields("e3", &json!({ "checked": false }))
            .unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(changes.fields.keys().collect::<Vec<_>>(), ["e2"]);
        assert!(device.run_automations_for(&mut changes, NOW).is_empty());
    }

    // FR-AUTO-083, FR-AUTO-084 (DR-0066): a For each over a checklist of the
    // page writes each entry it keeps as a field of its block, in the
    // change's own update, told by the entry's place; a write to a block
    // the page no longer shows, of another kind, or that removes a field,
    // fails the run, which writes nothing.
    #[test]
    fn for_each_writes_the_pages_entries_in_the_changes_update() {
        let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
        let before = device.encode_state();
        device
            .set_property("Done", &json!({ "type": "boolean", "value": true }))
            .unwrap();
        let runs = device.run_triggered_automations(NOW);
        // Build was ticked already: only what changed is told.
        assert_eq!(
            runs,
            [ran(
                "a1",
                "Close all",
                &["Tasks › Entry 1 › checked", "Tasks › Entry 3 › checked"]
            )]
        );
        let update = device.take_recorded_update().unwrap();
        let mut other = CrdtDocument::restore(&before, &[]).unwrap();
        other.apply_update(&update).unwrap();
        for id in ["e1", "e2", "e3"] {
            assert_eq!(field_of(&other, id, "checked"), Some(json!(true)), "{id}");
        }
        assert_eq!(
            property(&other, "Done"),
            Some(json!({ "type": "boolean", "value": true }))
        );

        // Every write is checked before any is made.
        let write =
            |block: Option<&str>, property: &str, value: Option<Value>| planrs_automation::Write {
                document: None,
                block: block.map(str::to_owned),
                property: property.into(),
                value,
                append_entry: false,
                replace_checklist: false,
            };
        let note = write(
            None,
            "Note",
            Some(json!({ "type": "string", "value": "x" })),
        );
        let mut named_document = write(Some("e1"), "checked", Some(json!(false)));
        named_document.document = Some("other".into());
        for (refused, says) in [
            (
                write(Some("gone"), "checked", Some(json!(false))),
                "no longer shows",
            ),
            (write(Some("e1"), "checked", Some(json!("no"))), "a boolean"),
            (write(Some("e1"), "checked", None), "never removed"),
            (
                write(Some("list"), "checked", Some(json!(false))),
                "no field",
            ),
            (named_document, "a document and a block"),
        ] {
            let error = device
                .write_automation_properties(&[note.clone(), refused], 0)
                .unwrap_err()
                .to_string();
            assert!(error.contains(says), "{error}");
            assert_eq!(property(&device, "Note"), None);
        }
        assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
        assert!(adds_nothing(&device.take_recorded_update().unwrap()));
    }

    fn adds_nothing(update: &[u8]) -> bool {
        update == EMPTY_UPDATE
    }

    // FR-AUTO-084, FR-AUTO-090 (DR-0066): an automation whose entry the page
    // no longer shows fails, writing nothing and saying why, as a list whose
    // checklist is gone does.
    #[test]
    fn a_write_to_an_entry_the_page_no_longer_shows_fails_the_run() {
        let label_e1 = json!({
            "name": "Label",
            "context": {
                "task": { "kind": "object", "fields": {
                    "label": { "name": "label", "block": "e1", "type": "string" }
                } },
                "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
                "note": { "kind": "property", "name": "Note", "type": "string" }
            },
            "when": [{ "kind": "changed", "handle": "flag" }],
            "then": [
                { "kind": "set", "handle": "note", "value": "\"labelled\"" },
                { "kind": "set", "handle": "task.label", "value": "\"Flagged\"" }
            ]
        });
        let mut device = checklist_device(&three_entries(), &[("a1", label_e1)]);
        device.remove_block_trees(&["e1".to_owned()]).unwrap();
        device.run_triggered_automations(NOW);
        device
            .set_property("Flag", &json!({ "type": "boolean", "value": true }))
            .unwrap();
        let runs = device.run_triggered_automations(NOW);
        let AutomationResult::Failed { message } = &runs[0].result else {
            panic!("{runs:?}");
        };
        assert!(
            message.contains("‘task’ is no longer on this page"),
            "{message}"
        );
        assert_eq!(property(&device, "Note"), None);
    }

    /// A view, of id `id`, of the checklist `list` of the page `source`: a
    /// pointer to a block of another page.
    fn view_block(id: &str) -> Value {
        json!({ "id": id, "type": "view", "view": { "$ref": "source", "block": "list" } })
    }

    /// Sets Count to how many entries the checklist holds when Flag
    /// changes, or, `scheduled`, every hour.
    fn count_tasks(scheduled: bool) -> Value {
        json!({
            "name": "Count",
            "context": {
                "tasks": tasks_list(),
                "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
                "count": { "kind": "property", "name": "Count", "type": "integer" }
            },
            "when": [if scheduled {
                json!({ "kind": "schedule", "every_minutes": 60 })
            } else {
                json!({ "kind": "changed", "handle": "flag" })
            }],
            "then": [{ "kind": "set", "handle": "count", "value": "tasks.count()" }]
        })
    }

    fn flag(value: bool) -> Value {
        json!({ "type": "boolean", "value": value })
    }

    // FR-AUTO-090 (DR-0066): a view only points at a block of another page
    // and is never a value of this one. The checklist `list` turned back
    // into a view of the same id (an unlink undone) is no list an automation
    // reads, its entries still inside it or not: a run over it fails,
    // writing nothing and saying why, on a change and on a schedule.
    #[test]
    fn a_list_whose_checklist_became_a_view_fails_on_a_change_and_on_a_schedule() {
        let mut device = checklist_device(
            &three_entries(),
            &[("a1", count_tasks(false)), ("s1", count_tasks(true))],
        );
        device.set_property("Flag", &flag(true)).unwrap();
        assert_eq!(
            device.run_triggered_automations(NOW),
            [ran("a1", "Count", &["Count"])]
        );
        assert_eq!(property(&device, "Count"), Some(integer(3)));

        device.set_block(&view_block("list"), None).unwrap();
        assert_eq!(inside_ids(&device, "list"), ["e1", "e2", "e3"]);
        assert!(device.run_triggered_automations(NOW).is_empty());
        device.set_property("Flag", &flag(false)).unwrap();
        let runs = device.run_triggered_automations(NOW);
        let AutomationResult::Failed { message } = &runs[0].result else {
            panic!("{runs:?}");
        };
        assert!(
            message.contains("‘Tasks’ names no checklist of this page"),
            "{message}"
        );
        assert_eq!(property(&device, "Count"), Some(integer(3)));

        // Empty, as an undone unlink leaves it: still no list of the page.
        device
            .remove_block_trees(&["e1".to_owned(), "e2".to_owned(), "e3".to_owned()])
            .unwrap();
        assert!(device.run_triggered_automations(NOW).is_empty());
        let (run, delta) = device.edit_and_encode_delta(|document| {
            document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
        });
        let AutomationResult::Failed { message } = run.unwrap().result else {
            panic!("ran");
        };
        assert!(
            message.contains("‘Tasks’ names no checklist of this page"),
            "{message}"
        );
        assert_eq!(delta, None);
        assert_eq!(property(&device, "Count"), Some(integer(3)));
    }

    /// Sets Note when Flag changes, or, `scheduled`, every hour, naming the
    /// tick of the block `block` as the entry Task.
    fn note_with_entry(block: &str, scheduled: bool) -> Value {
        json!({
            "name": "Mark",
            "context": {
                "task": {
                    "kind": "object",
                    "fields": {
                        "checked": { "name": "checked", "block": block, "type": "boolean" }
                    },
                    "source": { "kind": "entry", "label": "Task" }
                },
                "flag": { "kind": "property", "name": "Flag", "type": "boolean" },
                "note": { "kind": "property", "name": "Note", "type": "string" }
            },
            "when": [if scheduled {
                json!({ "kind": "schedule", "every_minutes": 60 })
            } else {
                json!({ "kind": "changed", "handle": "flag" })
            }],
            "then": [{ "kind": "set", "handle": "note", "value": "\"marked\"" }]
        })
    }

    // FR-AUTO-090 (DR-0066): an entry that names a view of the page, or an
    // entry no longer inside a checklist (its checklist turned into a view),
    // is no entry of the page: the run fails, writing nothing and saying
    // why, on a change and on a schedule; an entry of a checklist runs.
    #[test]
    fn an_entry_naming_a_view_fails_the_run() {
        let mut device = checklist_device(
            &three_entries(),
            &[
                ("a1", note_with_entry("v1", false)),
                ("a2", note_with_entry("e1", false)),
                ("s1", note_with_entry("v1", true)),
                ("s2", note_with_entry("e1", true)),
            ],
        );
        device.add_block(&view_block("v1"), None, None).unwrap();
        assert!(device.run_triggered_automations(NOW).is_empty());
        device.set_property("Flag", &flag(true)).unwrap();
        let runs = device.run_triggered_automations(NOW);
        assert_eq!(fired(&runs), ["a1", "a2"]);
        let AutomationResult::Failed { message } = &runs[0].result else {
            panic!("{runs:?}");
        };
        assert!(
            message.contains("‘Task’ names no entry of a checklist of this page"),
            "{message}"
        );
        assert_eq!(runs[1], ran("a2", "Mark", &["Note"]));
        let (run, delta) = device.edit_and_encode_delta(|document| {
            document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
        });
        let AutomationResult::Failed { message } = run.unwrap().result else {
            panic!("ran");
        };
        assert!(
            message.contains("‘Task’ names no entry of a checklist of this page"),
            "{message}"
        );
        assert_eq!(delta, None);

        // Its checklist turned into a view: the entry is in no checklist.
        device.remove_property("Note").unwrap();
        device.set_block(&view_block("list"), None).unwrap();
        assert!(device.run_triggered_automations(NOW).is_empty());
        device.set_property("Flag", &flag(false)).unwrap();
        let runs = device.run_triggered_automations(NOW);
        assert_eq!(fired(&runs), ["a1", "a2"]);
        for run in runs {
            let AutomationResult::Failed { message } = &run.result else {
                panic!("{run:?}");
            };
            assert!(
                message.contains("names no entry of a checklist"),
                "{message}"
            );
        }
        let (run, delta) = device.edit_and_encode_delta(|document| {
            document.run_scheduled_automation("s2", NOW, &PluginAnswers::new())
        });
        let AutomationResult::Failed { message } = run.unwrap().result else {
            panic!("ran");
        };
        assert!(
            message.contains("‘Task’ names no entry of a checklist of this page"),
            "{message}"
        );
        assert_eq!(delta, None);
        assert_eq!(property(&device, "Note"), None);
    }

    // FR-AUTO-012, FR-AUTO-087: a tick, an entry added, and an entry
    // removed on another device reach this one and run nothing here, by
    // whichever way they are merged.
    #[test]
    fn a_change_of_the_pages_blocks_from_elsewhere_runs_nothing() {
        let welcome = json!({
            "name": "Welcome",
            "context": {
                "tasks": tasks_list(),
                "note": { "kind": "property", "name": "Note", "type": "string" }
            },
            "when": [
                { "kind": "added", "handle": "tasks" },
                { "kind": "removed", "handle": "tasks" }
            ],
            "then": [{ "kind": "set", "handle": "note", "value": "trigger.kind" }]
        });
        let mut device = checklist_device(&three_entries(), &[("a1", progress()), ("a2", welcome)]);
        let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        other.enable_update_recording();
        other
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        other
            .add_block(&entry("e4", "Review", false), None, Some("list"))
            .unwrap();
        other.remove_block_trees(&["e2".to_owned()]).unwrap();
        let update = other.take_recorded_update().unwrap();
        let mut trusted = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        trusted.enable_update_recording();
        device.apply_update(&update).unwrap();
        trusted.merge_trusted_update(&update).unwrap();
        for copy in [&mut device, &mut trusted] {
            assert_eq!(copy.take_local_changes(), LocalChanges::default());
            assert!(copy.run_triggered_automations(NOW).is_empty());
            assert_eq!(property(copy, "Progress"), None);
            assert_eq!(property(copy, "Note"), None);
            assert_eq!(inside_ids(copy, "list"), ["e1", "e3", "e4"]);
        }
        // A change of the device's own after them is compared to them.
        device.remove_block_trees(&["e4".to_owned()]).unwrap();
        let changes = device.take_local_changes();
        assert_eq!(
            changes.inside["list"]
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            ["e1", "e3", "e4"]
        );
    }

    // FR-AUTO-013 (DR-0066): what an automation writes in the page's blocks
    // runs no other automation: a For each ticking every entry does not run
    // the one counting ticks, each saved on a device of its own and merged
    // (FR-AUTO-064 refuses the two side by side).
    #[test]
    fn what_an_automation_writes_in_the_pages_blocks_runs_nothing() {
        let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
        let mut elsewhere = CrdtDocument::new();
        elsewhere.set_automation("a2", &progress()).unwrap();
        device.apply_update(&elsewhere.encode_state()).unwrap();
        device
            .set_property("Done", &json!({ "type": "boolean", "value": true }))
            .unwrap();
        let runs = device.run_triggered_automations(NOW);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert_eq!(runs[0].automation, "a1");
        assert_eq!(field_of(&device, "e3", "checked"), Some(json!(true)));
        assert_eq!(property(&device, "Progress"), None);
        assert_eq!(device.take_local_changes(), LocalChanges::default());
    }

    /// An entry stored before FR-CHECK-091 that points at the page `page`,
    /// ticked as a field of its own block, with no label of its own.
    fn pointing_entry(id: &str, page: &str) -> Value {
        json!({
            "id": id,
            "type": "entry",
            "page": { "$ref": page, "label": "title", "done": "done" },
            "checked": true,
            "indent": 0
        })
    }

    // FR-CHECK-092, FR-AUTO-044 (DR-0068): a checklist of the page holding
    // an entry stored pointing at a page is the page's own: a scheduled run
    // over it counts the stored entry's own tick and writes this page only,
    // and a tick of another entry runs its automation inside the write,
    // handing nothing to the device. Nothing reads the page it pointed at.
    #[test]
    fn an_entry_that_pointed_at_a_page_runs_inside_the_write() {
        let mut scheduled = progress();
        scheduled["name"] = json!("Hourly progress");
        scheduled["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
        let mut device = checklist_device(
            &[entry("e1", "Plan", false), pointing_entry("e2", "page-q")],
            &[("a1", progress())],
        );
        let mut elsewhere = CrdtDocument::new();
        elsewhere.set_automation("s1", &scheduled).unwrap();
        device.apply_update(&elsewhere.encode_state()).unwrap();
        assert_eq!(device.block("e2").unwrap().unwrap().get("page"), None);
        assert_eq!(field_of(&device, "e2", "checked"), Some(json!(true)));

        let (run, delta) = device.edit_and_encode_delta(|document| {
            document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
        });
        assert_eq!(run.unwrap(), ran("s1", "Hourly progress", &["Progress"]));
        assert!(delta.is_some());
        assert_eq!(property(&device, "Progress"), Some(integer(50)));

        device
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        let mut changes = device.take_local_changes();
        let runs = device.run_automations_for(&mut changes, NOW);
        assert_eq!(runs, [ran("a1", "Progress", &["Progress"])]);
        assert!(changes.automations.is_empty());
        assert_eq!(property(&device, "Progress"), Some(integer(100)));
    }

    // FR-AUTO-042, FR-AUTO-020 (DR-0066): a scheduled run reads and writes
    // the page's own checklist: it counts its ticks, and a For each unticks
    // them, each in one update.
    #[test]
    fn a_scheduled_run_over_the_pages_checklist_writes_one_update() {
        let mut hourly = progress();
        hourly["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
        let mut reset = close_all();
        reset["name"] = json!("Reset");
        reset["when"] = json!([{ "kind": "schedule", "every_minutes": 1440 }]);
        reset["if"] = json!([]);
        reset["then"][0]["then"][0]["value"] = json!("false");
        let (mut server, _) = checklist_pair(&three_entries());
        server.set_automation("s1", &hourly).unwrap();
        server.set_automation("s2", &reset).unwrap();
        let mut reader = CrdtDocument::restore(&server.encode_state(), &[]).unwrap();

        let (run, delta) = server.edit_and_encode_delta(|document| {
            document.run_scheduled_automation("s1", NOW, &PluginAnswers::new())
        });
        assert_eq!(run.unwrap(), ran("s1", "Progress", &["Progress"]));
        reader.apply_update(&delta.unwrap()).unwrap();
        assert_eq!(property(&reader, "Progress"), Some(integer(33)));

        let (run, delta) = server.edit_and_encode_delta(|document| {
            document.run_scheduled_automation("s2", NOW, &PluginAnswers::new())
        });
        assert_eq!(
            run.unwrap(),
            ran("s2", "Reset", &["Tasks › Entry 2 › checked"])
        );
        reader.apply_update(&delta.unwrap()).unwrap();
        for id in ["e1", "e2", "e3"] {
            assert_eq!(field_of(&reader, id, "checked"), Some(json!(false)), "{id}");
        }
    }

    // FR-AUTO-040: an entry's label is rich text; an automation reads the
    // text it shows and writes plain text, escaped.
    #[test]
    fn rich_text_reads_as_the_text_it_shows() {
        for (html, text) in [
            ("<p>Ship &amp; <strong>go</strong></p>", "Ship & go"),
            (
                r#"<p>Ask <span data-user-id="bob" class="mention" title="a > b">@bob</span></p>"#,
                "Ask @bob",
            ),
            (
                "<p><a data-ref='d1' href=\"/d1\">Spec</a> &lt;draft&gt; &#38;&#x26;&quot;</p>",
                "Spec <draft> &&\"",
            ),
            ("Plain & simple; a < b", "Plain & simple; a < b"),
            ("<!-- note --><p> x&nbsp;</p>", "x"),
            ("&unknown; &#0; &#xZZ;", "&unknown; &#0; &#xZZ;"),
            ("<p>cut", "cut"),
            ("<span", ""),
        ] {
            assert_eq!(rich_text_to_plain(html), text, "{html}");
        }
        assert_eq!(
            plain_to_rich_text(r#"Ship & go <now> "x""#),
            "Ship &amp; go &lt;now&gt; &quot;x&quot;"
        );
        for text in ["Ship & go", "a < b > c", "\"quoted\"", "é ✓"] {
            assert_eq!(rich_text_to_plain(&plain_to_rich_text(text)), text);
        }
        assert_eq!(
            automation_field_value(Some("entry"), "label", json!("<b>x</b>")),
            Some(json!("x"))
        );
        // FR-AUTO-091: a tick holding text is not there; a field no entry
        // declares is read as stored; a row block never applies entry rules.
        assert_eq!(
            automation_field_value(Some("entry"), "checked", json!("<b>x</b>")),
            None
        );
        assert_eq!(
            automation_field_value(Some("entry"), "label", json!(3)),
            None
        );
        assert_eq!(
            automation_field_value(Some("entry"), "note", json!("<b>x</b>")),
            Some(json!("<b>x</b>"))
        );
        assert_eq!(
            automation_field_value(
                Some("row"),
                "label",
                json!({ "type": "string", "value": "<b>x</b>" })
            ),
            Some(json!({ "type": "string", "value": "<b>x</b>" }))
        );
    }

    // FR-AUTO-040, FR-COLLAB-039 (DR-0067): a line break and the end of a
    // block between content read as a new line; plain text written back is
    // escaped, `'` too; a mention is read only from a tag, never from text
    // that spells one; arbitrary text never stops either.
    #[test]
    fn rich_text_breaks_lines_and_mentions_only_in_tags() {
        for (html, text) in [
            ("<p>Plan</p><p>Ship</p>", "Plan\nShip"),
            ("Plan<br>Ship<br/>", "Plan\nShip"),
            ("<ul><li>a</li><li>b</li></ul>", "a\nb"),
            ("a<br><br>b", "a\n\nb"),
            ("<p></p><p>x</p>", "x"),
        ] {
            assert_eq!(rich_text_to_plain(html), text, "{html}");
        }
        assert_eq!(plain_to_rich_text("it's"), "it&#39;s");
        for text in ["it's", "a\nb", "<'\"&>"] {
            assert_eq!(rich_text_to_plain(&plain_to_rich_text(text)), text);
        }
        let mentioned = |html: &str| {
            let mut members = BTreeSet::new();
            mentioned_in_html(html, &mut members);
            members.into_iter().collect::<Vec<_>>()
        };
        assert_eq!(
            mentioned(r#"<span data-type="mention" data-user-id='u1'>@A</span>"#),
            ["u1"]
        );
        assert!(mentioned("data-user-id='x' as text").is_empty());
        assert!(mentioned(&plain_to_rich_text("<b data-user-id='x'>")).is_empty());
        assert!(mentioned("<!-- <b data-user-id='x'> -->").is_empty());
        assert!(mentioned(r#"<b title="data-user-id='x'">"#).is_empty());
        let mut seed = 0x2545_f491_4f6c_dd1d_u64;
        let pieces = [
            "<",
            ">",
            "</p>",
            "<br>",
            "'",
            "\"",
            "&",
            "&#",
            ";",
            "data-user-id=",
            "é",
            "✓",
            "\u{0}",
            "<!--",
            "-->",
            " ",
            "a",
        ];
        for _ in 0..2_000 {
            let mut html = String::new();
            for _ in 0..(seed % 24) {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                let piece = pieces[usize::try_from(seed % pieces.len() as u64).unwrap()];
                html.push_str(piece);
                if seed.is_multiple_of(5) {
                    html.push(
                        char::from_u32(u32::try_from(seed % 0x11_0000).unwrap()).unwrap_or('x'),
                    );
                }
            }
            let _ = rich_text_to_plain(&html);
            let _ = mentioned(&html);
            assert_eq!(rich_text_to_plain(&plain_to_rich_text(&html)), html.trim());
        }
    }

    // FR-AUTO-040, FR-AUTO-085 (DR-0066): a run reads an entry's label as the
    // text it shows, so a change of its formatting alone fires nothing, and
    // writes plain text, escaped, in place of the label's formatting; the
    // text the label already shows writes nothing.
    #[test]
    fn an_entrys_label_is_read_and_written_as_plain_text() {
        let labels = json!({
            "name": "Labels",
            "context": {
                "tasks": tasks_list(),
                "note": { "kind": "property", "name": "Note", "type": "string" }
            },
            "when": [{ "kind": "changed", "handle": "tasks.label" }],
            "then": [{
                "kind": "set",
                "handle": "note",
                "value": "tasks.reduce(|all, t| all + t.label + \";\", \"\")"
            }]
        });
        let entries = [
            entry("e1", "<p>Ship &amp; <strong>go</strong></p>", false),
            entry(
                "e2",
                r#"<p>Ask <span data-user-id="bob" class="mention">@bob</span></p>"#,
                false,
            ),
        ];
        let mut device = checklist_device(&entries, &[("a1", labels)]);
        let note = |document: &CrdtDocument| {
            property(document, "Note").and_then(|note| note.get("value").cloned())
        };
        // Its formatting alone: the label reads the same.
        device
            .set_block_fields("e1", &json!({ "label": "<p>Ship &amp; go</p>" }))
            .unwrap();
        assert!(device.run_triggered_automations(NOW).is_empty());
        assert_eq!(note(&device), None);
        // Its text: the list reads every label as text.
        device
            .set_block_fields("e1", &json!({ "label": "<p>Ship <em>now</em></p>" }))
            .unwrap();
        assert_eq!(
            device.run_triggered_automations(NOW),
            [ran("a1", "Labels", &["Note"])]
        );
        assert_eq!(note(&device), Some(json!("Ship now;Ask @bob;")));

        let write = |block: &str, text: &str| planrs_automation::Write {
            document: None,
            block: Some(block.into()),
            property: "label".into(),
            value: Some(json!(text)),
            append_entry: false,
            replace_checklist: false,
        };
        // The text it shows: nothing written, its formatting kept.
        assert_eq!(
            device
                .write_automation_properties(&[write("e2", "Ask @bob")], 0)
                .unwrap(),
            Vec::<usize>::new()
        );
        assert_eq!(
            field_of(&device, "e2", "label"),
            Some(json!(
                r#"<p>Ask <span data-user-id="bob" class="mention">@bob</span></p>"#
            ))
        );
        // Other text: escaped, in place of the label's formatting.
        assert_eq!(
            device
                .write_automation_properties(&[write("e2", "Ask <bob> & \"ann\"")], 0)
                .unwrap(),
            [0]
        );
        assert_eq!(
            field_of(&device, "e2", "label"),
            Some(json!("Ask &lt;bob&gt; &amp; &quot;ann&quot;"))
        );
        // What an automation writes runs nothing (FR-AUTO-013).
        assert!(device.run_triggered_automations(NOW).is_empty());
    }

    /// Adds or removes an entry: sets Note to what it was and its label.
    fn welcome() -> Value {
        json!({
            "name": "Welcome",
            "context": {
                "tasks": tasks_list(),
                "note": { "kind": "property", "name": "Note", "type": "string" }
            },
            "when": [
                { "kind": "added", "handle": "tasks" },
                { "kind": "removed", "handle": "tasks" }
            ],
            "then": [{
                "kind": "set",
                "handle": "note",
                "value": "`${trigger.kind} ${(trigger.added + trigger.removed)[0].label}`"
            }]
        })
    }

    /// Counts its runs in `property` when the checklist, or its ticks,
    /// read otherwise.
    fn counter(property: &str, handle: &str) -> Value {
        json!({
            "name": property,
            "context": {
                "tasks": tasks_list(),
                "n": { "kind": "property", "name": property, "type": "integer" }
            },
            "when": [{ "kind": "changed", "handle": handle }],
            "then": [{ "kind": "set", "handle": "n", "value": "(n ?? 0) + 1" }]
        })
    }

    fn note(document: &CrdtDocument) -> Option<String> {
        property(document, "Note").and_then(|note| note["value"].as_str().map(str::to_owned))
    }

    fn fired(runs: &[AutomationRun]) -> Vec<&str> {
        runs.iter().map(|run| run.automation.as_str()).collect()
    }

    // FR-AUTO-085, FR-AUTO-086, FR-AUTO-087 (DR-0066): the device's own
    // entries added, removed with their fields, moved to another checklist,
    // and reordered: added and removed give each entry as an object, a
    // removed one as it was; a reorder fires the list whole only; the
    // changes name each checklist whose entries changed with those it held.
    #[test]
    fn entries_added_removed_moved_and_reordered_fire_as_they_read() {
        let mut device = checklist_device(
            &three_entries(),
            &[
                ("a1", welcome()),
                ("a2", counter("Whole", "tasks")),
                ("a3", counter("Ticks", "tasks.checked")),
            ],
        );
        device
            .add_block(&entry("e4", "Review", false), None, Some("list"))
            .unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(changes.inside["list"].len(), 3);
        assert_eq!(
            changes.fields["e4"],
            BTreeMap::from([
                ("checked".to_owned(), None),
                ("indent".to_owned(), None),
                ("label".to_owned(), None),
            ])
        );
        let runs = device.run_automations_for(&mut changes, NOW);
        assert_eq!(fired(&runs), ["a1", "a2", "a3"]);
        assert_eq!(note(&device).as_deref(), Some("added Review"));

        // Removed with its fields: read as it was.
        device.remove_block_trees(&["e2".to_owned()]).unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(
            changes.fields["e2"]["label"],
            Some(json!("Build")),
            "{changes:?}"
        );
        assert_eq!(
            fired(&device.run_automations_for(&mut changes, NOW)),
            ["a1", "a2", "a3"]
        );
        assert_eq!(note(&device).as_deref(), Some("removed Build"));

        // Reordered: the list whole only.
        device
            .move_blocks(&["e3".to_owned()], Some("list"), Some("e1"))
            .unwrap();
        let runs = device.run_triggered_automations(NOW);
        assert_eq!(fired(&runs), ["a2"]);
        assert_eq!(inside_ids(&device, "list"), ["e3", "e1", "e4"]);

        // Moved to another checklist: removed from this one, and both
        // checklists' entries before are named.
        device
            .add_block(&json!({ "id": "later", "type": "checklist" }), None, None)
            .unwrap();
        device.run_triggered_automations(NOW);
        device
            .move_blocks(&["e1".to_owned()], Some("later"), None)
            .unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(changes.inside.keys().collect::<Vec<_>>(), ["later", "list"]);
        assert!(changes.inside["later"].is_empty());
        assert!(changes.fields.is_empty());
        device.run_automations_for(&mut changes, NOW);
        assert_eq!(note(&device).as_deref(), Some("removed Plan"));

        // Removing the checklist whole: its list is no longer on the page,
        // and the run says so.
        device.remove_block_trees(&["list".to_owned()]).unwrap();
        let runs = device.run_triggered_automations(NOW);
        let AutomationResult::Failed { message } = &runs[0].result else {
            panic!("{runs:?}");
        };
        assert!(
            message.contains("‘Tasks’ is no longer on this page"),
            "{message}"
        );
    }

    /// The page's editor bound to `device`: a Y document holding what the
    /// device holds, the page's blocks in the scope of its history.
    fn editor_of(device: &CrdtDocument) -> (Doc, yrs::UndoManager) {
        let editor = Doc::new();
        let blocks = editor.get_or_insert_map(PAGE_BLOCKS_ROOT);
        let order = editor.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
        let parents = editor.get_or_insert_map(BLOCK_PARENTS_ROOT);
        let fields = editor.get_or_insert_map(FIELDS_ROOT);
        editor
            .transact_mut()
            .apply_update(Update::decode_v1(&device.encode_state()).unwrap())
            .unwrap();
        let mut history = yrs::UndoManager::new();
        history.expand_scope(&editor, &blocks);
        history.expand_scope(&editor, &order);
        history.expand_scope(&editor, &parents);
        history.expand_scope(&editor, &fields);
        (editor, history)
    }

    /// What `edit` does to the editor's document, as the update it makes.
    fn edited(editor: &Doc, edit: impl FnOnce()) -> Vec<u8> {
        let known = editor.transact().state_vector();
        edit();
        editor.transact().encode_state_as_update_v1(&known)
    }

    // FR-AUTO-087 (DR-0066): the page editor's own change, merged into the
    // core as this device's (a deletion across sections taking an entry
    // with it), runs what it fires, its undo too; the same update merged as
    // another device's runs nothing.
    #[test]
    fn the_editors_own_change_and_its_undo_are_the_devices_own() {
        let mut device = checklist_device(&three_entries(), &[("a1", welcome())]);
        let mut twin = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        twin.enable_update_recording();
        let (editor, mut history) = editor_of(&device);
        let removal = edited(&editor, || {
            let blocks = editor.get_or_insert_map(PAGE_BLOCKS_ROOT);
            let order = editor.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
            let parents = editor.get_or_insert_map(BLOCK_PARENTS_ROOT);
            let fields = editor.get_or_insert_map(FIELDS_ROOT);
            let mut txn = editor.transact_mut();
            let place = order
                .iter(&txn)
                .position(|id| matches!(id, yrs::Out::Any(Any::String(id)) if &*id == "e3"))
                .unwrap();
            order.remove(&mut txn, u32::try_from(place).unwrap());
            blocks.remove(&mut txn, "e3");
            parents.remove(&mut txn, "e3");
            for field in ["checked", "label", "indent"] {
                fields.remove(&mut txn, &field_key("e3", field));
            }
        });
        device.merge_local_update(&removal).unwrap();
        // The editor holds it and sends it: only what the run writes is
        // this copy's to send.
        device.clear_recorded_updates();
        let runs = device.run_triggered_automations(NOW);
        assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
        assert_eq!(note(&device).as_deref(), Some("removed Ship"));
        let written = device.take_recorded_update().unwrap();
        assert!(!adds_nothing(&written));

        twin.merge_trusted_update(&removal).unwrap();
        assert!(twin.run_triggered_automations(NOW).is_empty());
        assert_eq!(inside_ids(&twin, "list"), ["e1", "e2"]);

        // The editor's undo puts the entry back as it was: added.
        let undo = edited(&editor, || {
            assert!(history.undo_blocking());
        });
        device.merge_local_update(&undo).unwrap();
        assert_eq!(inside_ids(&device, "list"), ["e1", "e2", "e3"]);
        let runs = device.run_triggered_automations(NOW);
        assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
        assert_eq!(note(&device).as_deref(), Some("added Ship"));
    }

    // FR-AUTO-016, FR-AUTO-055 (DR-0066): two devices that change one
    // checklist of the page offline, each running its automations inside
    // its writes, end at one document once each holds the other's updates,
    // running nothing on the merge; the stored updates replayed in another
    // order, and twice, give that document and run nothing.
    #[test]
    fn entries_changed_offline_on_two_devices_converge_and_replay() {
        let mut left = checklist_device(&three_entries(), &[("a1", progress())]);
        let saved = left.encode_state();
        let mut right = CrdtDocument::restore(&saved, &[]).unwrap();
        right.enable_update_recording();
        left.set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        assert_eq!(left.run_triggered_automations(NOW).len(), 1);
        let from_left = left.take_recorded_update().unwrap();
        right
            .add_block(&entry("e4", "Review", false), None, Some("list"))
            .unwrap();
        right.remove_block_trees(&["e2".to_owned()]).unwrap();
        assert_eq!(right.run_triggered_automations(NOW).len(), 1);
        let from_right = right.take_recorded_update().unwrap();

        left.apply_update(&from_right).unwrap();
        right.apply_update(&from_left).unwrap();
        for copy in [&mut left, &mut right] {
            assert_eq!(copy.take_local_changes(), LocalChanges::default());
            assert!(copy.run_triggered_automations(NOW).is_empty());
        }
        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
        assert_eq!(inside_ids(&left, "list"), ["e1", "e3", "e4"]);

        let a_year_later = NOW + 365 * 24 * 60 * 60 * 1000;
        let mut replayed = CrdtDocument::restore(
            &saved,
            &[from_right.clone(), from_left.clone(), from_right.clone()],
        )
        .unwrap();
        replayed.enable_update_recording();
        let mut merged = CrdtDocument::new();
        merged.enable_update_recording();
        for update in [&from_left, &saved, &from_right, &from_left] {
            merged.apply_update(update).unwrap();
        }
        for copy in [&mut replayed, &mut merged] {
            assert_eq!(copy.take_local_changes(), LocalChanges::default());
            assert!(copy.run_triggered_automations(a_year_later).is_empty());
            assert_eq!(copy.snapshot().unwrap(), left.snapshot().unwrap());
        }
    }

    /// The update a peer makes by writing `entries` into the map `root` of
    /// its copy of `document`, as any client may (DR-0067).
    fn peer_writes(document: &CrdtDocument, root: &str, entries: &[(&str, Any)]) -> Vec<u8> {
        let (peer, _) = raw_peer(document);
        let before = peer.transact().state_vector();
        {
            let mut txn = peer.transact_mut();
            let map = txn.get_or_insert_map(root);
            for (key, value) in entries {
                map.insert(&mut txn, *key, value.clone());
            }
        }
        peer.transact().encode_state_as_update_v1(&before)
    }

    fn any(value: &Value) -> Any {
        json_to_any(value).unwrap()
    }

    /// Whether the field `key` of `document` holds the text `text`, as
    /// stored.
    fn stores_text(document: &CrdtDocument, key: &str, text: &str) -> bool {
        matches!(
            document.fields.get(&document.doc.transact(), key),
            Some(yrs::Out::Any(Any::String(stored))) if &*stored == text
        )
    }

    // FR-COLLAB-038, FR-COLLAB-040, NFR-RELIABILITY-030 (DR-0067): a tick, a
    // label, and an indent of another kind written by a peer are accepted by
    // the server and a device, read as false, empty, and 0, and left as
    // stored; a custom field is read as stored; the block read whole is
    // written back, and re-added, without a refusal, and a tick then stores
    // the right kind.
    #[test]
    fn a_number_a_writer_stores_reads_back_as_written() {
        // NFR-RELIABILITY-030: a value is read as it was stored. JSON text
        // comes from the browser, so its numbers are parsed to the nearest
        // f64, the very number the browser meant.
        let (mut document, _) = checklist_pair(&[entry("e1", "One", true)]);
        for text in [
            "111394710605.96407",
            "0.1",
            "-2.5e-300",
            "1.7976931348623157e308",
        ] {
            let fields: Value = serde_json::from_str(&format!(r#"{{"note": {text}}}"#)).unwrap();
            document.set_block_fields("e1", &fields).unwrap();
            let read = document.block("e1").unwrap().unwrap();
            let meant = text.parse::<f64>().unwrap().to_bits();
            assert_eq!(
                read["note"].as_f64().map(f64::to_bits),
                Some(meant),
                "{text}"
            );
        }
    }

    #[test]
    fn a_field_of_another_kind_reads_as_its_zero_value() {
        let (document, _) = checklist_pair(&[entry("e1", "One", true)]);
        let update = peer_writes(
            &document,
            FIELDS_ROOT,
            &[
                ("e1|checked", any(&json!("yes"))),
                ("e1|label", any(&json!({ "html": "<b>x</b>" }))),
                ("e1|indent", any(&json!(1.5))),
                ("e1|note", any(&json!([1, "two"]))),
            ],
        );
        let mut server = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        assert!(apply_delta(&mut server, &update).unwrap().is_some());
        let mut device = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        device.merge_trusted_update(&update).unwrap();
        let read = json!({
            "id": "e1", "type": "entry", "checked": false, "label": "", "indent": 0,
            "note": [1, "two"], "parent": "list",
        });
        for reader in [&server, &device] {
            assert_eq!(reader.block("e1").unwrap(), Some(read.clone()));
            assert_eq!(
                reader.blocks_inside("list").unwrap(),
                std::slice::from_ref(&read)
            );
            assert_eq!(
                reader.snapshot().unwrap().inside["list"],
                std::slice::from_ref(&read)
            );
            assert!(stores_text(reader, "e1|checked", "yes"));
        }
        // The block as read is written back and re-added without a refusal.
        device.set_block(&read, None).unwrap();
        assert!(matches!(
            device.fields.get(&device.doc.transact(), "e1|checked"),
            Some(yrs::Out::Any(Any::Bool(false)))
        ));
        device
            .add_blocks(&[NewBlock {
                block: read,
                parent: Some("list".into()),
                before: None,
                label: None,
            }])
            .unwrap();
        device
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
    }

    // FR-COLLAB-041 (DR-0067, scenario A): a field never hides what the
    // block holds: `a|value` does not hide a text block's text, nor `a|type`
    // its type, nor `e1|id` an entry's id, and a declared field in the
    // record is ignored; writing the block shows the edit.
    #[test]
    fn a_field_never_hides_what_the_block_holds() {
        let (document, _) = checklist_pair(&[entry("e1", "One", false)]);
        let mut device = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        device
            .merge_trusted_update(&peer_writes(
                &document,
                FIELDS_ROOT,
                &[
                    ("a|value", any(&json!("hidden"))),
                    ("a|type", any(&json!("entry"))),
                    ("a|level", any(&json!(9))),
                    ("a|extra", any(&json!(true))),
                    ("e1|id", any(&json!("other"))),
                ],
            ))
            .unwrap();
        device
            .merge_trusted_update(&peer_writes(
                &device,
                PAGE_BLOCKS_ROOT,
                &[(
                    "e1",
                    any(
                        &json!({ "id": "e1", "type": "entry", "checked": true, "label": "Record" }),
                    ),
                )],
            ))
            .unwrap();
        assert_eq!(
            device.block("a").unwrap(),
            Some(json!({ "id": "a", "type": "text", "value": "", "extra": true }))
        );
        let e1 = device.block("e1").unwrap().unwrap();
        assert_eq!(
            (e1["id"].clone(), e1["checked"].clone(), e1["label"].clone()),
            (json!("e1"), json!(false), json!("One"))
        );
        device
            .set_block(
                &json!({ "id": "a", "type": "text", "value": "Edited" }),
                None,
            )
            .unwrap();
        assert_eq!(
            device.block("a").unwrap().unwrap()["value"],
            json!("Edited")
        );
        assert_eq!(
            device.get_page_blocks().unwrap()[0]["value"],
            json!("Edited")
        );
    }

    // FR-CHECK-092, FR-COLLAB-040, FR-COLLAB-041 (DR-0068, DR-0067): an
    // entry's `page` is never read, whatever it holds and wherever it is
    // stored: a field named `page`, and a `page` in the record that is no
    // object, names no page, or names one. Each entry reads as a plain
    // entry in `block`, `blocks_inside`, and the entries a list reads, with
    // its own tick and label, or empty; the stored `page` is left as it is.
    #[test]
    fn an_entrys_page_is_never_read() {
        let pointing = |id: &str, page: Value| json!({ "id": id, "type": "entry", "page": page });
        let ids = ["e1", "e2", "e3", "e4", "e5", "e6", "e7"];
        let (document, _) = checklist_pair(&[
            entry("e1", "One", false),
            pointing("e2", json!({ "$ref": "" })),
            pointing("e3", json!({ "$ref": "   " })),
            pointing("e4", json!("p4")),
            pointing("e5", json!({ "$ref": 5 })),
            pointing("e6", json!({ "$ref": "p6" })),
            json!({
                "id": "e7",
                "type": "entry",
                "page": { "$ref": "p7", "label": "title", "done": "done" },
                "checked": true,
                "label": "<p>Own</p>"
            }),
        ]);
        let mut device = CrdtDocument::restore(&document.encode_state(), &[]).unwrap();
        device
            .merge_trusted_update(&peer_writes(
                &document,
                FIELDS_ROOT,
                &[("e1|page", any(&json!({ "$ref": "p9" })))],
            ))
            .unwrap();
        for id in ids {
            assert!(
                device.block(id).unwrap().unwrap().get("page").is_none(),
                "{id}"
            );
        }
        assert_eq!(
            device.block("e6").unwrap(),
            Some(json!({
                "id": "e6", "type": "entry", "checked": false, "label": "",
                "indent": 0, "parent": "list",
            }))
        );
        assert_eq!(
            (
                field_of(&device, "e7", "checked"),
                field_of(&device, "e7", "label")
            ),
            (Some(json!(true)), Some(json!("<p>Own</p>")))
        );
        let inside = device.blocks_inside("list").unwrap();
        assert_eq!(
            inside
                .iter()
                .map(|block| block["id"].clone())
                .collect::<Vec<_>>(),
            ids.map(|id| json!(id))
        );
        assert!(inside.iter().all(|block| block.get("page").is_none()));
        let view = device.read_entries_view();
        assert_eq!(
            view["list"]
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            ids
        );
        let txn = device.doc.transact();
        let Some(yrs::Out::Any(stored)) = device.page_blocks.get(&txn, "e6") else {
            panic!("e6 is stored");
        };
        assert_eq!(
            any_to_json(stored).unwrap()["page"],
            json!({ "$ref": "p6" })
        );
    }

    // FR-COLLAB-042 (DR-0067, scenario C): a write that changes a block's
    // type drops the fields its old type declares, by `patch_block`,
    // `set_block`, and `set_page_block`; one that keeps it keeps them, and a
    // block turned back reads them as zero.
    #[test]
    fn retyping_a_block_drops_its_old_fields() {
        let (mut device, _) = checklist_pair(&[
            entry("e1", "One", true),
            entry("e2", "Two", true),
            entry("e3", "Three", true),
        ]);
        assert!(
            device
                .patch_block("e1", &json!({ "type": "view", "view": { "$ref": "p" } }))
                .unwrap()
        );
        device
            .set_block(&json!({ "id": "e2", "type": "view" }), None)
            .unwrap();
        device
            .set_block(&json!({ "id": "e3", "type": "entry" }), None)
            .unwrap();
        device
            .insert_page_block(
                0,
                &json!({ "id": "t", "type": "entry", "checked": true, "label": "Top" }),
            )
            .unwrap();
        device
            .set_page_block(0, &json!({ "id": "t", "type": "text", "value": "x" }))
            .unwrap();
        {
            let txn = device.doc.transact();
            for id in ["e1", "e2", "t"] {
                for name in ["checked", "label", "indent"] {
                    assert!(
                        device.fields.get(&txn, &field_key(id, name)).is_none(),
                        "{id}|{name}"
                    );
                }
            }
        }
        assert_eq!(field_of(&device, "e3", "checked"), Some(json!(true)));
        device
            .patch_block("e1", &json!({ "type": "entry" }))
            .unwrap();
        let e1 = device.block("e1").unwrap().unwrap();
        assert_eq!(
            (
                e1["checked"].clone(),
                e1["label"].clone(),
                e1["indent"].clone()
            ),
            (json!(false), json!(""), json!(0))
        );
    }

    /// A small seeded generator (xorshift), as `tests/robustness.rs` uses.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        fn below(&mut self, bound: usize) -> usize {
            usize::try_from(self.next() % bound as u64).unwrap()
        }
    }

    /// An arbitrary JSON value: texts that look like HTML, mentions, and
    /// ids, integers no JavaScript number holds, floats, lists, and objects
    /// with the names a block uses.
    fn random_json(rng: &mut Rng, depth: u32) -> Value {
        const TEXTS: [&str; 12] = [
            "",
            "   ",
            "yes",
            "entry",
            "checklist",
            "view",
            "list",
            "e1",
            "<p>a</p><br>b",
            "<b data-user-id='u1'>@A</b>",
            "data-user-id='u2'",
            "é✓\u{0}&amp;<",
        ];
        const KEYS: [&str; 12] = [
            "id", "type", "$ref", "page", "label", "done", "checked", "value", "objects", "view",
            "$user", "x",
        ];
        match rng.below(if depth == 0 { 6 } else { 8 }) {
            0 => Value::Null,
            1 => json!(rng.next().is_multiple_of(2)),
            2 => json!([0i64, -1, 7, 9_007_199_254_740_993, i64::MAX, i64::MIN][rng.below(6)]),
            3 => json!([0.5f64, -2.25, 1e300][rng.below(3)]),
            4 => json!(TEXTS[rng.below(TEXTS.len())]),
            5 => Value::String(
                (0..rng.below(8))
                    .map(|_| {
                        char::from_u32(u32::try_from(rng.next() % 0x11_0000).unwrap())
                            .unwrap_or('<')
                    })
                    .collect(),
            ),
            6 => Value::Array(
                (0..rng.below(4))
                    .map(|_| random_json(rng, depth - 1))
                    .collect(),
            ),
            _ => Value::Object(
                (0..rng.below(4))
                    .map(|_| {
                        (
                            KEYS[rng.below(KEYS.len())].to_owned(),
                            random_json(rng, depth - 1),
                        )
                    })
                    .collect(),
            ),
        }
    }

    // NFR-RELIABILITY-030, FR-COLLAB-040 (DR-0067): arbitrary values in
    // every field and record of entry, checklist, view, and text blocks, in
    // where they lie, and in the order list, written by a peer, never stop a
    // read, a merge, encoding and restoring, a run inside the write or on a
    // schedule, or reading who is mentioned. `PLANRS_FUZZ_ITERATIONS` raises
    // the rounds.
    #[test]
    fn no_field_value_stops_a_read_or_a_merge() {
        let rounds = std::env::var("PLANRS_FUZZ_ITERATIONS")
            .ok()
            .and_then(|rounds| rounds.parse().ok())
            .unwrap_or(400);
        let base = {
            let mut device = checklist_device(
                &[
                    entry("e1", "One", false),
                    entry("e2", "Two", true),
                    json!({ "id": "e3", "type": "entry", "page": { "$ref": "p3" } }),
                ],
                &[("a1", progress()), ("a2", welcome())],
            );
            device
                .set_block(
                    &json!({ "id": "v", "type": "view", "view": { "$ref": "other" } }),
                    None,
                )
                .unwrap();
            let mut hourly = progress();
            hourly["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
            device.remove_automation("a1");
            device.set_automation("s1", &hourly).unwrap();
            device.set_automation("a1", &progress()).ok();
            device.encode_state()
        };
        let fields = [
            "e1|checked",
            "e1|label",
            "e1|indent",
            "e1|page",
            "e2|checked",
            "e3|label",
            "list|checked",
            "list|value",
            "v|view",
            "a|value",
            "a|type",
            "b|x",
        ];
        let blocks = ["e1", "e2", "e3", "list", "v", "a"];
        let types = ["entry", "checklist", "view", "text", "", "table"];
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        for round in 0..rounds {
            let mut device = CrdtDocument::restore(&base, &[]).unwrap();
            device.enable_update_recording();
            let update = {
                let (peer, _) = raw_peer(&device);
                let before = peer.transact().state_vector();
                {
                    let mut txn = peer.transact_mut();
                    for _ in 0..=rng.below(3) {
                        match rng.below(4) {
                            0 => {
                                let map = txn.get_or_insert_map(FIELDS_ROOT);
                                let key = fields[rng.below(fields.len())];
                                map.insert(&mut txn, key, any(&random_json(&mut rng, 3)));
                            }
                            1 => {
                                let map = txn.get_or_insert_map(PAGE_BLOCKS_ROOT);
                                let id = blocks[rng.below(blocks.len())];
                                let mut record = random_json(&mut rng, 2);
                                if rng.below(2) == 0 {
                                    let stored_id = if rng.below(4) == 0 {
                                        random_json(&mut rng, 0)
                                    } else {
                                        json!(id)
                                    };
                                    record = json!({
                                        "id": stored_id,
                                        "type": types[rng.below(types.len())],
                                        "page": random_json(&mut rng, 2),
                                        "value": random_json(&mut rng, 1),
                                    });
                                }
                                map.insert(&mut txn, id, any(&record));
                            }
                            2 => {
                                let order = txn.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
                                order.push_back(&mut txn, any(&random_json(&mut rng, 1)));
                            }
                            _ => {
                                let map = txn.get_or_insert_map(BLOCK_PARENTS_ROOT);
                                let id = blocks[rng.below(blocks.len())];
                                map.insert(&mut txn, id, any(&random_json(&mut rng, 0)));
                            }
                        }
                    }
                }
                peer.transact().encode_state_as_update_v1(&before)
            };
            // The server may refuse it for the document's limits, never
            // fail otherwise; what it takes it reads.
            let mut server = CrdtDocument::restore(&base, &[]).unwrap();
            if apply_delta(&mut server, &update).is_ok() {
                server.snapshot().unwrap();
            }
            device.merge_trusted_update(&update).unwrap();
            device
                .snapshot()
                .unwrap_or_else(|error| panic!("round {round}: {error}"));
            device.get_page_blocks().unwrap();
            for id in blocks {
                device.block(id).unwrap();
                device.blocks_inside(id).unwrap();
            }
            let restored = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
            restored.snapshot().unwrap();
            let mut other = CrdtDocument::restore(&base, &[]).unwrap();
            other.merge_trusted_update(&update).unwrap();
            assert_eq!(other.snapshot().unwrap(), device.snapshot().unwrap());
            let _ = device.set_block_fields("e1", &json!({ "checked": true }));
            let _ = device.add_block(&entry("n", "New", false), None, Some("list"));
            let _ = device.run_triggered_automations(NOW);
            let _ = device.run_scheduled_automation("s1", NOW, &PluginAnswers::new());
            let _ = device.mentioned_members();
            let _ = device.reconcile_mentions();
            device.snapshot().unwrap();
        }
    }

    // FR-AUTO-084, FR-COLLAB-038 (DR-0067): a tick holding text, which the
    // document accepts from a peer, is written by an automation as true or
    // false, never as text: the kind its block's type declares, whatever the
    // editor saw or the field holds.
    #[test]
    fn an_automation_write_keeps_the_declared_kind_of_a_field() {
        let with_text = |automations: &[(&str, Value)]| {
            let mut device = checklist_device(&three_entries(), automations);
            let update = peer_writes(&device, FIELDS_ROOT, &[("e1|checked", any(&json!("yes")))]);
            device.merge_trusted_update(&update).unwrap();
            device
                .set_property("Done", &json!({ "type": "boolean", "value": true }))
                .unwrap();
            device
        };
        let mut device = with_text(&[("a1", close_all())]);
        let runs = device.run_triggered_automations(NOW);
        assert!(
            matches!(&runs[0].result, AutomationResult::Ran { .. }),
            "{runs:?}"
        );
        assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
        let untyped = |value: &str| {
            json!({
                "name": "Untyped",
                "context": {
                    "first": { "kind": "property", "name": "checked", "block": "e1" },
                    "done": { "kind": "property", "name": "Done", "type": "boolean" }
                },
                "when": [{ "kind": "changed", "handle": "done" }],
                "then": [{ "kind": "set", "handle": "first", "value": value }]
            })
        };
        let mut device = with_text(&[("a1", untyped("true"))]);
        let runs = device.run_triggered_automations(NOW);
        assert!(
            matches!(&runs[0].result, AutomationResult::Ran { .. }),
            "{runs:?}"
        );
        assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
        let mut device = with_text(&[("a1", untyped("\"no\""))]);
        let runs = device.run_triggered_automations(NOW);
        assert!(
            matches!(&runs[0].result, AutomationResult::Failed { message } if message.contains("a boolean")),
            "{runs:?}"
        );
        assert!(stores_text(&device, "e1|checked", "yes"));
    }

    // FR-AUTO-087 (DR-0067): undoing what an automation wrote is the
    // device's own change: the editor's undo, merged as local, runs what
    // watches the values it restores.
    #[test]
    fn undoing_an_automations_write_fires_what_watches_it() {
        let mut device = checklist_device(&three_entries(), &[("a1", close_all())]);
        device
            .set_property("Done", &json!({ "type": "boolean", "value": true }))
            .unwrap();
        assert_eq!(device.run_triggered_automations(NOW).len(), 1);
        assert_eq!(field_of(&device, "e1", "checked"), Some(json!(true)));
        // The automation is replaced by one that counts the ticks.
        assert!(device.remove_automation("a1"));
        device.set_automation("a2", &progress()).unwrap();
        assert!(device.run_triggered_automations(NOW).is_empty());
        // The editor's undo of the tick the automation wrote.
        let mut editor = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        editor.enable_update_recording();
        editor
            .set_block_fields("e1", &json!({ "checked": false }))
            .unwrap();
        let undo = editor.take_recorded_update().unwrap();
        device.merge_local_update(&undo).unwrap();
        assert_eq!(
            device.run_triggered_automations(NOW),
            [ran("a2", "Progress", &["Progress"])]
        );
        assert_eq!(property(&device, "Progress"), Some(integer(66)));
    }

    // FR-AUTO-013, FR-AUTO-087 (DR-0067): the core's own update merged back
    // as local (the editor echoing it) changes nothing, runs nothing, and
    // keeps what the device recorded since.
    #[test]
    fn the_cores_own_write_echoed_runs_nothing() {
        let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
        let start = device.encode_state();
        device
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        assert_eq!(device.run_triggered_automations(NOW).len(), 1);
        let own = device.take_recorded_update().unwrap();
        device
            .set_block_fields("e3", &json!({ "checked": true }))
            .unwrap();
        assert!(!device.merge_local_update(&own).unwrap());
        let changes = device.take_local_changes();
        assert_eq!(changes.fields.keys().collect::<Vec<_>>(), ["e3"]);
        assert!(changes.properties.is_empty() && changes.inside.is_empty());
        let pending = device.take_recorded_update().unwrap();
        let mut other = CrdtDocument::restore(&start, &[]).unwrap();
        other.apply_update(&own).unwrap();
        other.apply_update(&pending).unwrap();
        assert_eq!(field_of(&other, "e3", "checked"), Some(json!(true)));
        assert!(device.merge_local_update(&own).is_ok());
        assert!(device.run_triggered_automations(NOW).is_empty());
    }

    // FR-AUTO-086, FR-AUTO-087 (DR-0067): an update the device refuses
    // rebuilds its copy with the changes its own writes made and the
    // entries a list held before them, so a local add and remove still
    // fire.
    #[test]
    fn a_refused_update_rebuilds_with_the_devices_pending_changes() {
        let mut device = checklist_device(&three_entries(), &[("a1", welcome())]);
        device
            .add_block(&entry("e4", "Four", false), None, Some("list"))
            .unwrap();
        let refused = peer_writes(
            &device,
            FIELDS_ROOT,
            &[(
                "e1|label",
                Any::String("x".repeat(MAX_FIELD_BYTES + 1).into()),
            )],
        );
        assert!(device.apply_update(&refused).is_err());
        device.remove_block_trees(&["e2".into()]).unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(
            changes.inside["list"]
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            ["e1", "e2", "e3"]
        );
        let runs = device.run_automations_for(&mut changes, NOW);
        assert_eq!(runs, [ran("a1", "Welcome", &["Note"])]);
        assert_eq!(
            property(&device, "Note").unwrap()["value"],
            json!("added Four")
        );
    }

    // FR-AUTO-010, FR-AUTO-044 (DR-0067): an automation that uses only the
    // page runs inside the write and leaves nothing to the device.
    #[test]
    fn a_page_only_run_leaves_nothing_to_the_device() {
        let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
        device
            .set_block_fields("e3", &json!({ "checked": true }))
            .unwrap();
        let mut changes = device.take_local_changes();
        let runs = device.run_automations_for(&mut changes, NOW);
        assert_eq!(runs, [ran("a1", "Progress", &["Progress"])]);
        assert!(changes.automations.is_empty());
    }

    // FR-AUTO-091 (DR-0067): one entry whose tick holds text is no tick, and
    // does not fail the run over its list, inside the write and on a
    // schedule.
    #[test]
    fn a_malformed_entry_does_not_fail_a_run_over_its_list() {
        let mut device = checklist_device(&three_entries(), &[("a1", progress())]);
        let update = peer_writes(&device, FIELDS_ROOT, &[("e2|checked", any(&json!("yes")))]);
        device.merge_trusted_update(&update).unwrap();
        device
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        assert_eq!(
            device.run_triggered_automations(NOW),
            [ran("a1", "Progress", &["Progress"])]
        );
        assert_eq!(property(&device, "Progress"), Some(integer(33)));
        let mut server = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        assert!(server.remove_automation("a1"));
        let mut hourly = progress();
        hourly["when"] = json!([{ "kind": "schedule", "every_minutes": 60 }]);
        server.set_automation("s1", &hourly).unwrap();
        server
            .set_block_fields("e3", &json!({ "checked": true }))
            .unwrap();
        let run = server
            .run_scheduled_automation("s1", NOW, &PluginAnswers::new())
            .unwrap();
        assert!(
            matches!(run.result, AutomationResult::Ran { .. }),
            "{run:?}"
        );
        assert_eq!(property(&server, "Progress"), Some(integer(66)));
    }

    // FR-AUTO-092 (DR-0067): a checklist of more than 1,000 entries that
    // gets or loses one fails its added or removed trigger with the run's
    // reason, without comparing its members.
    #[test]
    fn a_list_above_the_cap_fails_without_comparing_members() {
        let entries: Vec<Value> = (0..=1_000)
            .map(|index| entry(&format!("e{index}"), "Task", false))
            .collect();
        let mut device = checklist_device(&entries, &[("a1", welcome())]);
        device
            .add_block(&entry("new", "New", false), None, Some("list"))
            .unwrap();
        let fails = |runs: &[AutomationRun]| matches!(runs, [run] if matches!(&run.result, AutomationResult::Failed { message } if message.contains("more than 1000")));
        let runs = device.run_triggered_automations(NOW);
        assert!(fails(&runs), "{runs:?}");
        device.remove_block_trees(&["e0".into()]).unwrap();
        let runs = device.run_triggered_automations(NOW);
        assert!(fails(&runs), "{runs:?}");
        assert_eq!(property(&device, "Note"), None);
    }

    // FR-AUTO-091, FR-AUTO-054 (DR-0067): the entries a checklist held
    // before a change name each block's type; a block inside it that is no
    // entry is no member, so adding or removing one fires nothing, and an
    // entry's place counts entries only.
    #[test]
    fn a_block_inside_a_checklist_that_is_no_entry_is_no_member() {
        let mut device = checklist_device(&three_entries(), &[("a1", welcome())]);
        device
            .add_block(
                &json!({ "id": "x", "type": "text", "value": "t" }),
                Some("e1"),
                Some("list"),
            )
            .unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(
            changes.inside["list"]
                .iter()
                .map(|block| (block.id.as_str(), block.block_type.as_str()))
                .collect::<Vec<_>>(),
            [("e1", "entry"), ("e2", "entry"), ("e3", "entry")]
        );
        assert!(device.run_automations_for(&mut changes, NOW).is_empty());
        assert!(device.remove_automation("a1"));
        device.set_automation("a2", &close_all()).unwrap();
        device
            .set_property("Done", &json!({ "type": "boolean", "value": true }))
            .unwrap();
        assert_eq!(
            device.run_triggered_automations(NOW),
            [ran(
                "a2",
                "Close all",
                &["Tasks › Entry 1 › checked", "Tasks › Entry 3 › checked"]
            )]
        );
        device.remove_block_trees(&["x".into()]).unwrap();
        let changes = device.take_local_changes();
        assert!(
            changes.inside["list"]
                .iter()
                .any(|block| block.id == "x" && block.block_type == "text")
        );
    }

    // FR-AUTO-041 (DR-0067): an entry whose id has spaces around it is read
    // and written by the id the page holds, never a trimmed one.
    #[test]
    fn an_entry_whose_id_has_spaces_is_read_by_that_id() {
        let mut device = checklist_device(
            &[entry(" e1 ", "Spaced", false), entry("e2", "Two", true)],
            &[("a1", progress())],
        );
        device
            .set_block_fields(" e1 ", &json!({ "checked": true }))
            .unwrap();
        assert_eq!(
            device.run_triggered_automations(NOW),
            [ran("a1", "Progress", &["Progress"])]
        );
        assert_eq!(property(&device, "Progress"), Some(integer(100)));
    }

    // -----------------------------------------------------------------------
    // DR-0068 package 5 step 5c: labels in `text:labels`, read whenever the
    // root holds one and written behind `LABELS_IN_ROOT`.
    // -----------------------------------------------------------------------

    /// Turns `LABELS_IN_ROOT` on for this test's thread until dropped.
    struct LabelsInRoot;

    impl LabelsInRoot {
        fn on() -> Self {
            LABELS_IN_ROOT_FOR_TEST.with(|on| on.set(true));
            Self
        }
    }

    impl Drop for LabelsInRoot {
        fn drop(&mut self) {
            LABELS_IN_ROOT_FOR_TEST.with(|on| on.set(false));
        }
    }

    /// A run of a label: its text and whether it is bold.
    type LabelRun<'a> = (&'a str, bool);

    /// Appends to `root` a label naming `id` whose `doc` holds one
    /// paragraph of `runs`.
    fn push_label(
        txn: &mut yrs::TransactionMut<'_>,
        root: &yrs::XmlFragmentRef,
        id: &str,
        runs: &[LabelRun<'_>],
    ) {
        use yrs::{Text as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlTextPrelim};
        let at = root.len(&*txn);
        let label = root.insert(txn, at, XmlElementPrelim::empty(LABEL_ELEMENT));
        label.insert_attribute(txn, LABEL_ID_ATTR, id);
        let doc = label.insert(txn, 0, XmlElementPrelim::empty(LABEL_DOC_ELEMENT));
        let paragraph = doc.insert(txn, 0, XmlElementPrelim::empty("p"));
        let text = paragraph.insert(txn, 0, XmlTextPrelim::new(""));
        let mut at = 0;
        for (run, bold) in runs {
            let marks: yrs::types::Attrs = if *bold {
                [(Arc::from("b"), any(&json!({})))].into_iter().collect()
            } else {
                yrs::types::Attrs::new()
            };
            text.insert_with_attributes(txn, at, run, marks);
            at += u32::try_from(run.len()).unwrap();
        }
    }

    /// The update a peer holding `document` makes when `edit` changes its
    /// labels root.
    fn peer_labels(
        document: &CrdtDocument,
        edit: impl FnOnce(&mut yrs::TransactionMut<'_>, &yrs::XmlFragmentRef),
    ) -> Vec<u8> {
        let (peer, _) = raw_peer(document);
        let before = peer.transact().state_vector();
        {
            let mut txn = peer.transact_mut();
            let root = txn.get_or_insert_xml_fragment(LABELS_ROOT);
            edit(&mut txn, &root);
        }
        peer.transact().encode_state_as_update_v1(&before)
    }

    /// The labels root of `document` as the bridge reads it, what the
    /// format cannot hold left out.
    fn labels_tree(document: &CrdtDocument) -> Vec<planrs_richtext::Node> {
        let txn = document.doc.transact();
        txn.get_xml_fragment(LABELS_ROOT)
            .map_or_else(Vec::new, |root| {
                rich_text_bridge::read(
                    &txn,
                    &rich_text_bridge::Unit::root(root),
                    planrs_richtext::Embeds::Skip,
                )
                .unwrap()
            })
    }

    /// A tree from its stored shape.
    fn stored_tree(shape: &Value) -> Vec<planrs_richtext::Node> {
        planrs_richtext::from_stored_json_str(&shape.to_string(), planrs_richtext::Embeds::Refuse)
            .unwrap()
    }

    /// How many updates `document` has recorded.
    fn recorded(document: &CrdtDocument) -> usize {
        document
            .update_recorder
            .as_ref()
            .map_or(0, UpdateRecorder::len)
    }

    // FR-CHECK-079, FR-CHECK-086 (DR-0068 (h)): an entry's label is the
    // first label naming it in the labels root, read as its plain text; an
    // entry with none there reads its field as before.
    #[test]
    fn a_label_is_read_from_the_labels_root_and_the_field_otherwise() {
        let mut device = checklist_device(
            &[entry("e1", "<p>Old</p>", false), entry("e2", "Two", false)],
            &[],
        );
        let update = peer_labels(&device, |txn, root| {
            push_label(txn, root, "e1", &[("Buy ", false), ("milk", true)]);
            push_label(txn, root, "e1", &[("Other", false)]);
        });
        // A validated update: the labels root is taken.
        device.apply_update(&update).unwrap();
        device.validate().unwrap();
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("Buy milk")));
        assert_eq!(field_of(&device, "e2", "label"), Some(json!("Two")));
        let inside = device.blocks_inside("list").unwrap();
        assert_eq!(inside[0]["label"], json!("Buy milk"));
        assert_eq!(inside[1]["label"], json!("Two"));
        let snapshot = device.snapshot().unwrap();
        assert_eq!(snapshot.inside["list"][0]["label"], json!("Buy milk"));
    }

    // FR-AUTO-040 (DR-0068 (h)): a label in the root is plain text already
    // and is read as it is, never through the HTML reader; a local edit of
    // it is a change of the entry's label, with what it showed before, and
    // a change of its formatting alone is none.
    #[test]
    fn a_root_label_is_read_as_its_text_and_its_changes_are_tracked() {
        let labels = json!({
            "name": "Labels",
            "context": {
                "tasks": tasks_list(),
                "note": { "kind": "property", "name": "Note", "type": "string" }
            },
            "when": [{ "kind": "changed", "handle": "tasks.label" }],
            "then": [{
                "kind": "set",
                "handle": "note",
                "value": "tasks.reduce(|all, t| all + t.label + \";\", \"\")"
            }]
        });
        let mut device = checklist_device(
            &[entry("e1", "<p>Old</p>", false), entry("e2", "Two", false)],
            &[("a1", labels)],
        );
        // Another device's label: no change of this one's.
        let update = peer_labels(&device, |txn, root| {
            push_label(txn, root, "e1", &[("a &amp; <b>", false)]);
        });
        device.merge_trusted_update(&update).unwrap();
        assert!(device.take_local_changes().is_empty());
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("a &amp; <b>")));

        // This device's typing in it: a change of the label, plain before.
        let typing = peer_labels(&device, |txn, _| {
            use yrs::{Text as _, XmlFragment as _};
            let label = label_element(&*txn, "e1").unwrap();
            let doc = label_doc(&*txn, &label).unwrap();
            let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
                panic!("the label holds a paragraph");
            };
            let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
                panic!("the paragraph holds text");
            };
            text.push(txn, " now");
        });
        device.merge_local_update(&typing).unwrap();
        let mut changes = device.take_local_changes();
        assert_eq!(
            changes.labels,
            BTreeMap::from([("e1".to_owned(), Some("a &amp; <b>".to_owned()))])
        );
        assert_eq!(
            device.run_automations_for(&mut changes, NOW),
            [ran("a1", "Labels", &["Note"])]
        );
        // Exactly its characters, markup included: no HTML reader.
        assert_eq!(
            property(&device, "Note").unwrap()["value"],
            json!("a &amp; <b> now;Two;")
        );

        // Its formatting alone: what a run reads is the same.
        let bold = peer_labels(&device, |txn, _| {
            use yrs::{Text as _, XmlFragment as _};
            let label = label_element(&*txn, "e1").unwrap();
            let doc = label_doc(&*txn, &label).unwrap();
            let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
                panic!("the label holds a paragraph");
            };
            let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
                panic!("the paragraph holds text");
            };
            let marks: yrs::types::Attrs =
                [(Arc::from("b"), any(&json!({})))].into_iter().collect();
            text.format(txn, 0, 1, marks);
        });
        device.merge_local_update(&bold).unwrap();
        assert!(device.run_triggered_automations(NOW).is_empty());
    }

    // FR-AUTO-040, FR-CHECK-081 (DR-0068 (h)): an automation writes plain
    // text over a rich label, so the bold outside the change stays; the
    // text it already shows writes nothing; a label still in its field is
    // moved into the root and the field removed, in one update.
    #[test]
    fn an_automation_writes_plain_text_over_a_rich_label() {
        let mut device = checklist_device(
            &[
                entry("e1", "<p>Old</p>", false),
                entry("e2", "<p>Two</p>", false),
            ],
            &[],
        );
        let _on = LabelsInRoot::on();
        let update = peer_labels(&device, |txn, root| {
            push_label(txn, root, "e1", &[("Buy ", false), ("milk", true)]);
        });
        device.merge_trusted_update(&update).unwrap();
        let write = |block: &str, text: &str| planrs_automation::Write {
            document: None,
            block: Some(block.into()),
            property: "label".into(),
            value: Some(json!(text)),
            append_entry: false,
            replace_checklist: false,
        };
        assert_eq!(
            device
                .write_automation_properties(&[write("e1", "Buy milk")], 0)
                .unwrap(),
            Vec::<usize>::new()
        );
        let before = recorded(&device);
        assert_eq!(
            device
                .write_automation_properties(
                    &[write("e1", "Please buy milk"), write("e2", "Two & <three>")],
                    0
                )
                .unwrap(),
            [0, 1]
        );
        assert_eq!(recorded(&device), before + 1, "one update");
        assert_eq!(
            labels_tree(&device),
            stored_tree(&json!([
                {
                    "element": "label",
                    "attrs": { "id": "e1" },
                    "children": [{ "element": "doc", "children": [{
                        "element": "p",
                        "children": [{ "text": [
                            { "insert": "Please buy " },
                            { "insert": "milk", "attributes": { "b": {} } }
                        ] }]
                    }] }]
                },
                {
                    "element": "label",
                    "attrs": { "id": "e2" },
                    "children": [{ "element": "doc", "children": [{
                        "element": "p",
                        "children": [{ "text": [{ "insert": "Two & <three>" }] }]
                    }] }]
                }
            ]))
        );
        assert_eq!(
            field_of(&device, "e2", "label"),
            Some(json!("Two & <three>"))
        );
        let txn = device.doc.transact();
        assert!(device.fields.get(&txn, "e2|label").is_none());
        drop(txn);

        // FR-CHECK-083: a label holding what the format does not list (an
        // embed) is written nothing, and the run's write refused whole.
        let misfit = peer_labels(&device, |txn, _| {
            use yrs::{Text as _, XmlFragment as _};
            let label = label_element(&*txn, "e1").unwrap();
            let doc = label_doc(&*txn, &label).unwrap();
            let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
                panic!("the label holds a paragraph");
            };
            let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
                panic!("the paragraph holds text");
            };
            text.insert_embed(txn, 1, Any::Bool(true));
        });
        device.merge_trusted_update(&misfit).unwrap();
        let state = device.state_vector();
        assert!(matches!(
            device.write_automation_properties(&[write("e2", "Deux"), write("e1", "Other")], 0),
            Err(CrdtError::InvalidAutomation(_))
        ));
        assert_eq!(device.state_vector(), state);
        assert_eq!(
            field_of(&device, "e2", "label"),
            Some(json!("Two & <three>"))
        );
    }

    // DR-0068 (settled with package 4a): a bridge write that fails part way
    // discards the whole write, the run's other writes included, and the
    // document stays usable.
    #[test]
    fn a_label_write_that_fails_part_way_is_discarded() {
        let _on = LabelsInRoot::on();
        let mut device = checklist_device(&[entry("e1", "One", false)], &[]);
        let state = device.state_vector();
        let writes = [
            planrs_automation::Write {
                document: None,
                block: None,
                property: "Note".into(),
                value: Some(json!("x")),
                append_entry: false,
                replace_checklist: false,
            },
            planrs_automation::Write {
                document: None,
                block: Some("e1".into()),
                property: "label".into(),
                value: Some(json!("Two")),
                append_entry: false,
                replace_checklist: false,
            },
        ];
        PANIC_WHILE_WRITING_LABEL.with(|panic| panic.set(true));
        let failed = device.write_automation_properties(&writes, 0);
        PANIC_WHILE_WRITING_LABEL.with(|panic| panic.set(false));
        assert!(matches!(failed, Err(CrdtError::InvalidAutomation(_))));
        assert_eq!(device.state_vector(), state);
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("One")));
        assert_eq!(property(&device, "Note"), None);
        assert_eq!(
            device.write_automation_properties(&writes, 0).unwrap(),
            [0, 1]
        );
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("Two")));
    }

    // DR-0068 (g): a child of the labels root, or of a label, that is no
    // element (a foreign client's value or map) hides no label and no
    // `doc` after it, and a removal counts it among the root's places.
    #[test]
    fn a_foreign_child_hides_no_label() {
        let mut device =
            checklist_device(&[entry("e1", "One", false), entry("e2", "Two", false)], &[]);
        let update = peer_labels(&device, |txn, root| {
            AsRef::<ArrayRef>::as_ref(root).insert(txn, 0, Any::Bool(true));
            push_label(txn, root, "e1", &[("Uno", false)]);
            push_label(txn, root, "e2", &[("Dos", false)]);
            let label = label_element(&*txn, "e2").unwrap();
            AsRef::<ArrayRef>::as_ref(AsRef::<yrs::XmlFragmentRef>::as_ref(&label)).insert(
                txn,
                0,
                yrs::MapPrelim::from([("k", 1)]),
            );
        });
        device.merge_trusted_update(&update).unwrap();
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("Uno")));
        assert_eq!(field_of(&device, "e2", "label"), Some(json!("Dos")));
        device.remove_block_trees(&["e1".into()]).unwrap();
        let txn = device.doc.transact();
        let root = txn.get_xml_fragment(LABELS_ROOT).unwrap();
        let children = rich_text_bridge::children_of(&root, &txn);
        assert_eq!(children.len(), 2);
        assert!(matches!(children[0], yrs::Out::Any(Any::Bool(true))));
        assert_eq!(
            label_elements(&txn)
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            ["e2"]
        );
    }

    // DR-0068 5c: a write that writes no label runs in a plain transaction,
    // which a panic commits as it unwinds: the document stays usable.
    #[test]
    fn a_panic_in_an_unguarded_write_leaves_the_document_usable() {
        let mut device = checklist_device(&three_entries(), &[]);
        PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(true));
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            device.add_block(&entry("e4", "Four", false), None, Some("list"))
        }));
        PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(false));
        assert!(panicked.is_err());
        // The next transaction is not blocked by one left open.
        device
            .add_block(&entry("e5", "Five", false), None, Some("list"))
            .unwrap();
        assert_eq!(field_of(&device, "e5", "label"), Some(json!("Five")));
    }

    // DR-0068 (settled with package 4a): a guarded write that panics part
    // way, outside the bridge too, is discarded whole and the document
    // stays usable.
    #[test]
    fn a_panic_in_a_guarded_add_discards_it() {
        let mut device = checklist_device(&three_entries(), &[]);
        let _on = LabelsInRoot::on();
        let state = device.state_vector();
        PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(true));
        let failed = device.add_block(&entry("e4", "Four", false), None, Some("list"));
        PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(false));
        assert!(failed.is_err());
        assert_eq!(device.state_vector(), state);
        assert_eq!(device.block("e4").unwrap(), None);
        assert!(labels_tree(&device).is_empty());
        device
            .add_block(&entry("e4", "Four", false), None, Some("list"))
            .unwrap();
        assert_eq!(field_of(&device, "e4", "label"), Some(json!("Four")));
    }

    // DR-0068 (settled with package 4a), FR-AUTO-087: a discarded write
    // keeps what the copy held beside its document: its own changes made
    // before (taken in first), the entries it compares to, its labels'
    // projection, the page it was declared, and its recording.
    #[test]
    fn a_discarded_write_keeps_the_copys_own_state() {
        let mut device = checklist_device(&three_entries(), &[]);
        let page = "01a24223-0aeb-76e9-8b37-c011d5f64fcc";
        device.declare_page(page).unwrap();
        let _on = LabelsInRoot::on();
        device
            .set_block_fields("e1", &json!({ "checked": true }))
            .unwrap();
        let recorded_before = recorded(&device);
        PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(true));
        let failed = device.add_block(&entry("e4", "Four", false), None, Some("list"));
        PANIC_WHILE_WRITING_BLOCK.with(|panic| panic.set(false));
        assert!(failed.is_err());
        assert_eq!(recorded(&device), recorded_before);
        assert_eq!(device.page.as_deref(), Some(page));
        device
            .add_block(&entry("e4", "Four", false), None, Some("list"))
            .unwrap();
        assert_eq!(recorded(&device), recorded_before + 1);
        let changes = device.take_local_changes();
        // The change made before the discarded write.
        assert!(changes.fields["e1"].contains_key("checked"));
        // The entries before, from the view kept through the discard.
        assert_eq!(
            changes.inside["list"]
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            ["e1", "e2", "e3"]
        );
        // The label made, from the projection kept through the discard.
        assert_eq!(changes.labels, BTreeMap::from([("e4".to_owned(), None)]));
    }

    // DR-0068 (h): a `label` with no `id` names no entry; one with no `doc`
    // shows no text, and a write over it adds its `doc`.
    #[test]
    fn a_label_without_an_id_or_a_doc() {
        use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
        let mut device =
            checklist_device(&[entry("e1", "One", false), entry("e2", "Two", false)], &[]);
        let update = peer_labels(&device, |txn, root| {
            let nameless = root.insert(txn, 0, XmlElementPrelim::empty(LABEL_ELEMENT));
            nameless.insert(txn, 0, XmlElementPrelim::empty(LABEL_DOC_ELEMENT));
            let bare = root.insert(txn, 1, XmlElementPrelim::empty(LABEL_ELEMENT));
            bare.insert_attribute(txn, LABEL_ID_ATTR, "e1");
        });
        device.merge_trusted_update(&update).unwrap();
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("")));
        assert_eq!(field_of(&device, "e2", "label"), Some(json!("Two")));
        let _on = LabelsInRoot::on();
        let write = planrs_automation::Write {
            document: None,
            block: Some("e1".into()),
            property: "label".into(),
            value: Some(json!("Uno")),
            append_entry: false,
            replace_checklist: false,
        };
        assert_eq!(
            device.write_automation_properties(&[write], 0).unwrap(),
            [0]
        );
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("Uno")));
        let txn = device.doc.transact();
        let label = label_element(&txn, "e1").unwrap();
        let docs =
            rich_text_bridge::children_of(AsRef::<yrs::XmlFragmentRef>::as_ref(&label), &txn);
        assert_eq!(docs.len(), 1);
    }

    // FR-CHECK-085, FR-CHECK-086, FR-CHECK-083 (DR-0068 (h)): an entry
    // added under an id the root already has a label for takes that label:
    // its text written over it when it names one, kept when it names
    // none, and no second label made; a label the format does not list
    // refuses the add before anything is written.
    #[test]
    fn an_entry_added_under_an_id_with_a_label_takes_it() {
        let mut device = checklist_device(&[], &[]);
        let update = peer_labels(&device, |txn, root| {
            use yrs::{Text as _, XmlFragment as _};
            push_label(txn, root, "e4", &[("Old ", false), ("bold", true)]);
            push_label(txn, root, "e5", &[("Keep", false)]);
            push_label(txn, root, "e6", &[("Odd", false)]);
            let label = label_element(&*txn, "e6").unwrap();
            let doc = label_doc(&*txn, &label).unwrap();
            let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
                panic!("the label holds a paragraph");
            };
            let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
                panic!("the paragraph holds text");
            };
            text.insert_embed(txn, 1, Any::Bool(true));
        });
        device.merge_trusted_update(&update).unwrap();
        let _on = LabelsInRoot::on();
        device
            .add_blocks(&[
                NewBlock {
                    block: entry("e4", "New bold", false),
                    parent: Some("list".into()),
                    before: None,
                    label: None,
                },
                NewBlock {
                    block: json!({ "id": "e5", "type": "entry", "checked": false }),
                    parent: Some("list".into()),
                    before: None,
                    label: None,
                },
            ])
            .unwrap();
        assert_eq!(field_of(&device, "e4", "label"), Some(json!("New bold")));
        assert_eq!(field_of(&device, "e5", "label"), Some(json!("Keep")));
        let ids: Vec<String> = label_elements(&device.doc.transact())
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(ids, ["e4", "e5", "e6"]);
        // Only the changed range was written: the bold stays.
        assert_eq!(
            labels_tree(&device)[..1],
            stored_tree(&json!([{
                "element": "label",
                "attrs": { "id": "e4" },
                "children": [{ "element": "doc", "children": [{
                    "element": "p",
                    "children": [{ "text": [
                        { "insert": "New " },
                        { "insert": "bold", "attributes": { "b": {} } }
                    ] }]
                }] }]
            }]))[..]
        );
        // A misfit label refuses the add whole, before anything is written.
        let state = device.state_vector();
        assert!(matches!(
            device.add_block(&entry("e6", "X", false), None, Some("list")),
            Err(CrdtError::InvalidSnapshot(_))
        ));
        assert_eq!(device.state_vector(), state);
        assert_eq!(device.block("e6").unwrap(), None);
    }

    // FR-CHECK-085 (DR-0068 (h)): adding an entry makes its label in the
    // same update: empty, as the `labels-label` fixture's second label,
    // when it names no text, and holding its text otherwise, with no field.
    #[test]
    fn an_added_entry_holds_its_label_in_the_same_update() {
        let _on = LabelsInRoot::on();
        let mut device = checklist_device(&[], &[]);
        let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        let before = recorded(&device);
        device
            .add_blocks(&[
                NewBlock {
                    block: json!({ "id": "e1", "type": "entry", "checked": false }),
                    parent: Some("list".into()),
                    before: None,
                    label: None,
                },
                NewBlock {
                    block: entry("e2", "Two", false),
                    parent: Some("list".into()),
                    before: None,
                    label: None,
                },
            ])
            .unwrap();
        assert_eq!(recorded(&device), before + 1, "one update");
        let fixture: Value = serde_json::from_str(
            &std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("fixtures/rich-text/v1/labels-label.stored.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let mut empty = fixture[1].clone();
        empty["attrs"]["id"] = json!("e1");
        let tree = labels_tree(&device);
        assert_eq!(tree[..1], stored_tree(&json!([empty]))[..]);
        assert_eq!(field_of(&device, "e2", "label"), Some(json!("Two")));
        let txn = device.doc.transact();
        assert!(device.fields.get(&txn, "e2|label").is_none());
        drop(txn);
        // Another copy that takes the one update holds both labels.
        let update = device.take_recorded_update().unwrap();
        other.apply_update(&update).unwrap();
        assert_eq!(labels_tree(&other), tree);
        assert_eq!(field_of(&other, "e1", "label"), Some(json!("")));
    }

    // DR-0068 5d-1: the switch stays off until 5d-2 flips it; the web reads
    // it through `labelsInRoot`.
    #[test]
    fn the_labels_switch_is_off_until_5d_2() {
        assert!(!labels_in_root());
        let _on = LabelsInRoot::on();
        assert!(labels_in_root());
    }

    // FR-CHECK-080 (DR-0068 5d-1): the undo of a removal adds the entry
    // back with its label's rich text, read before the removal, in one
    // update: the label comes back as it was, bold included.
    #[test]
    fn an_entry_put_back_takes_its_label_s_rich_text() {
        let mut device =
            checklist_device(&[entry("e1", "One", false), entry("e2", "Two", false)], &[]);
        let _on = LabelsInRoot::on();
        let update = peer_labels(&device, |txn, root| {
            push_label(txn, root, "e1", &[("Buy ", false), ("milk", true)]);
            push_label(txn, root, "e2", &[("Two", false)]);
        });
        device.merge_trusted_update(&update).unwrap();
        let before = labels_tree(&device);
        let read = device.block("e1").unwrap().unwrap();
        let xml = device.label_rich_text("e1").unwrap();
        assert!(xml.starts_with("<rich-text v=\"1\">"), "{xml}");
        assert_eq!(device.label_rich_text("gone"), None, "no label in the root");
        device.remove_block_trees(&["e1".into()]).unwrap();
        assert_eq!(device.label_rich_text("e1"), None);

        let recorded_before = recorded(&device);
        device
            .add_blocks(&[NewBlock {
                block: read,
                parent: Some("list".into()),
                before: Some("e2".into()),
                label: Some(xml.clone()),
            }])
            .unwrap();
        assert_eq!(recorded(&device), recorded_before + 1, "one update");
        // The label comes back last in the root, where its place means
        // nothing to a reader, as it was.
        let mut after = labels_tree(&device);
        after.rotate_left(1);
        assert_eq!(after, before);
        assert_eq!(device.label_rich_text("e1"), Some(xml));
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("Buy milk")));
        let txn = device.doc.transact();
        assert!(device.fields.get(&txn, "e1|label").is_none());
    }

    // DR-0068 5d-1: a label handed with an add is plain text when it is no
    // `<rich-text v="1">` document, and is not written while the switch is
    // off, when the entry keeps the text its field names.
    #[test]
    fn an_entry_added_with_a_label_writes_it_only_while_the_switch_holds() {
        let mut device = checklist_device(&[], &[]);
        let add = |device: &mut CrdtDocument, id: &str, label: &str| {
            device
                .add_blocks(&[NewBlock {
                    block: entry(id, "Field", false),
                    parent: Some("list".into()),
                    before: None,
                    label: Some(label.into()),
                }])
                .unwrap();
        };
        add(
            &mut device,
            "e1",
            "<rich-text v=\"1\"><p>Rich</p></rich-text>",
        );
        assert!(labels_tree(&device).is_empty());
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("Field")));

        let _on = LabelsInRoot::on();
        add(&mut device, "e2", "<b>not markup</b>");
        assert_eq!(
            field_of(&device, "e2", "label"),
            Some(json!("<b>not markup</b>"))
        );
        assert_eq!(
            device
                .label_rich_text("e2")
                .map(|xml| xml.contains("&lt;b&gt;")),
            Some(true)
        );
    }

    // FR-CHECK-081 (DR-0068 5d-1): the first edit of a label still in its
    // field writes the label into the root and removes the field in one
    // update; plain text is written as it reads, markup included.
    #[test]
    fn writing_an_entry_label_moves_it_from_its_field_in_one_update() {
        let mut device = checklist_device(
            &[entry("e1", "<b>Old</b>", false), entry("e2", "Two", false)],
            &[],
        );
        assert!(
            device.write_entry_label("e1", "x", false).is_err(),
            "switch off"
        );
        let _on = LabelsInRoot::on();
        let before = recorded(&device);
        assert!(
            device
                .write_entry_label("e1", "<b>Old</b>!", false)
                .unwrap()
        );
        assert_eq!(recorded(&device), before + 1, "one update");
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("<b>Old</b>!")));
        {
            let txn = device.doc.transact();
            assert!(device.fields.get(&txn, "e1|label").is_none());
        }
        // Rich text is written over it, only what differs.
        let rich = "<rich-text v=\"1\"><p>Old <b>news</b></p></rich-text>";
        assert!(device.write_entry_label("e1", rich, true).unwrap());
        assert_eq!(device.label_rich_text("e1").as_deref(), Some(rich));
        assert_eq!(field_of(&device, "e1", "label"), Some(json!("Old news")));

        // An entry that is not shown, or a block that is no entry, takes
        // nothing.
        let before = recorded(&device);
        assert!(!device.write_entry_label("gone", "x", false).unwrap());
        assert!(!device.write_entry_label("list", "x", false).unwrap());
        assert_eq!(recorded(&device), before);
        assert_eq!(device.label_rich_text("gone"), None);

        // FR-CHECK-083: a label holding what the format does not list is
        // written nothing, and its field stays.
        let misfit = peer_labels(&device, |txn, root| {
            use yrs::{Text as _, XmlFragment as _};
            push_label(txn, root, "e2", &[("Two", false)]);
            let label = label_element(&*txn, "e2").unwrap();
            let doc = label_doc(&*txn, &label).unwrap();
            let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
                panic!("the label holds a paragraph");
            };
            let Some(yrs::XmlOut::Text(text)) = paragraph.get(&*txn, 0) else {
                panic!("the paragraph holds text");
            };
            text.insert_embed(txn, 1, Any::Bool(true));
        });
        device.merge_trusted_update(&misfit).unwrap();
        let state = device.state_vector();
        assert!(device.write_entry_label("e2", "Deux", false).is_err());
        assert_eq!(device.state_vector(), state);
        let txn = device.doc.transact();
        assert!(device.fields.get(&txn, "e2|label").is_some());
    }

    // FR-CHECK-080 (DR-0068 (h)): removing entries removes every label
    // naming them in the same update, with no flag needed; a removed
    // checklist takes its entries' labels.
    #[test]
    fn removing_an_entry_removes_its_label_in_the_same_update() {
        let mut device =
            checklist_device(&[entry("e1", "One", false), entry("e2", "Two", false)], &[]);
        let update = peer_labels(&device, |txn, root| {
            push_label(txn, root, "e1", &[("One", false)]);
            push_label(txn, root, "e2", &[("Two", false)]);
            push_label(txn, root, "e1", &[("Copy", false)]);
        });
        device.merge_trusted_update(&update).unwrap();
        let before = recorded(&device);
        assert_eq!(device.remove_block_trees(&["e1".into()]).unwrap(), 1);
        assert_eq!(recorded(&device), before + 1, "one update");
        assert_eq!(
            label_elements(&device.doc.transact())
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            ["e2"]
        );
        device.remove_block_trees(&["list".into()]).unwrap();
        assert!(label_elements(&device.doc.transact()).is_empty());
    }

    // DR-0068 5c: with the flag off, nothing writes the labels root: an
    // added entry and an automation keep the label in its field.
    #[test]
    fn with_the_flag_off_labels_stay_in_their_fields() {
        let mut device = checklist_device(&[entry("e1", "<p>One</p>", false)], &[]);
        device
            .add_block(&entry("e2", "Two", false), None, Some("list"))
            .unwrap();
        let write = planrs_automation::Write {
            document: None,
            block: Some("e1".into()),
            property: "label".into(),
            value: Some(json!("Uno")),
            append_entry: false,
            replace_checklist: false,
        };
        assert_eq!(
            device.write_automation_properties(&[write], 0).unwrap(),
            [0]
        );
        assert!(labels_tree(&device).is_empty());
        assert!(stores_text(&device, "e1|label", "Uno"));
        assert!(stores_text(&device, "e2|label", "Two"));
    }

    // FR-COLLAB-039 (DR-0068 (h)): a mention in a label in the root names
    // its member, as one in a field's HTML does.
    #[test]
    fn a_mention_in_a_root_label_is_found() {
        use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
        let mut device = checklist_device(&[entry("e1", "One", false)], &[]);
        let update = peer_labels(&device, |txn, root| {
            push_label(txn, root, "e1", &[("Ask ", false)]);
            let label = label_element(&*txn, "e1").unwrap();
            let doc = label_doc(&*txn, &label).unwrap();
            let Some(yrs::XmlOut::Element(paragraph)) = doc.get(&*txn, 0) else {
                panic!("the label holds a paragraph");
            };
            let mention = paragraph.insert(txn, 1, XmlElementPrelim::empty(MENTION_NODE));
            mention.insert_attribute(txn, MENTION_USER_ATTR, "ann");
        });
        device.merge_trusted_update(&update).unwrap();
        assert!(device.mentioned_members().contains("ann"));
    }

    /// Helper: builds a page with one table block, given columns `(id, name,
    /// column_type)`, and given rows `(id, cells_object)`.
    fn table_device(
        page_id: &str,
        table_id: &str,
        columns: &[(&str, &str, &str)],
        rows: &[(&str, serde_json::Map<String, Value>)],
    ) -> CrdtDocument {
        let mut doc = CrdtDocument::new();
        doc.set_page_id(page_id);
        doc.declare_page(page_id).unwrap();
        let mut blocks = vec![NewBlock {
            block: json!({ "id": table_id, "type": "table" }),
            parent: None,
            before: None,
            label: None,
        }];
        for (id, name, col_type) in columns {
            blocks.push(NewBlock {
                block: json!({
                    "id": id,
                    "type": "column",
                    "name": name,
                    "columnType": col_type,
                }),
                parent: Some(table_id.to_owned()),
                before: None,
                label: None,
            });
        }
        for (id, cells) in rows {
            let mut obj = serde_json::Map::new();
            obj.insert("id".to_owned(), json!(id));
            obj.insert("type".to_owned(), json!("row"));
            for (k, v) in cells {
                obj.insert(k.clone(), v.clone());
            }
            blocks.push(NewBlock {
                block: Value::Object(obj),
                parent: Some(table_id.to_owned()),
                before: None,
                label: None,
            });
        }
        doc.add_blocks(&blocks).unwrap();
        doc.enable_update_recording();
        let _ = doc.take_recorded_update();
        let _ = doc.take_local_changes();
        doc
    }

    // FR-COLLAB-080: `column` blocks declare `name` and `columnType` string
    // fields (zero `""`, never `type`); malformed values read tolerantly,
    // record copies are ignored, retyping drops them, and concurrent rename +
    // retype + reorder merge cleanly.
    #[test]
    fn table_column_blocks_declare_name_and_column_type_and_merge_concurrent_edits() {
        const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
        let mut a = table_device(
            PAGE,
            "t1",
            &[("c1", "Title", "string"), ("c2", "Count", "integer")],
            &[],
        );
        // Declared fields live in `map:fields`, not in `map:blocks`.
        {
            let txn = a.doc.transact();
            let Some(yrs::Out::Any(Any::Map(rec))) = a.page_blocks.get(&txn, "c1") else {
                panic!("column record missing");
            };
            assert_eq!(rec.get("type"), Some(&Any::String("column".into())));
            assert!(rec.get("name").is_none());
            assert!(rec.get("columnType").is_none());
            assert_eq!(
                a.fields.get(&txn, "c1|name"),
                Some(yrs::Out::Any(Any::String("Title".into())))
            );
            assert_eq!(
                a.fields.get(&txn, "c1|columnType"),
                Some(yrs::Out::Any(Any::String("string".into())))
            );
        }

        // Concurrent rename (A) + columnType change (B) + column reorder (C) all merge.
        let base_state = a.encode_state();
        let mut b = CrdtDocument::restore(&base_state, &[]).unwrap();
        b.enable_update_recording();
        let mut c = CrdtDocument::restore(&base_state, &[]).unwrap();
        c.enable_update_recording();

        a.set_block_fields("c1", &json!({ "name": "Summary" }))
            .unwrap();
        let up_a = a.take_recorded_update().unwrap();

        b.set_block_fields("c1", &json!({ "columnType": "url" }))
            .unwrap();
        let up_b = b.take_recorded_update().unwrap();

        c.move_blocks(&["c2".to_owned()], Some("t1"), Some("c1"))
            .unwrap();
        let up_c = c.take_recorded_update().unwrap();

        a.merge_trusted_update(&up_b).unwrap();
        a.merge_trusted_update(&up_c).unwrap();
        b.merge_trusted_update(&up_a).unwrap();
        b.merge_trusted_update(&up_c).unwrap();
        c.merge_trusted_update(&up_a).unwrap();
        c.merge_trusted_update(&up_b).unwrap();
        let inside = a.blocks_inside("t1").unwrap();
        assert_eq!(inside, b.blocks_inside("t1").unwrap());
        assert_eq!(inside, c.blocks_inside("t1").unwrap());
        assert_eq!(inside.len(), 2);
        assert_eq!(inside[0]["id"], "c2");
        assert_eq!(inside[1]["id"], "c1");
        assert_eq!(inside[1]["type"], "column");
        assert_eq!(inside[1]["name"], "Summary");
        assert_eq!(inside[1]["columnType"], "url");

        // Tolerant reading (FR-COLLAB-040, FR-COLLAB-041): malformed field
        // kinds zero to `""` and record copies of `name`/`columnType` are ignored.
        {
            let mut txn = a.doc.transact_mut();
            a.fields.insert(&mut txn, "c1|name", Any::from(123_i64));
            a.fields.insert(&mut txn, "c1|columnType", Any::Bool(true));
            a.page_blocks.insert(
                &mut txn,
                "c1",
                json_to_any(&json!({
                    "id": "c1",
                    "type": "column",
                    "name": "Shadow",
                    "columnType": "integer"
                }))
                .unwrap(),
            );
        }
        let col = a.block("c1").unwrap().unwrap();
        assert_eq!(col["type"], "column");
        assert_eq!(col["name"], "");
        assert_eq!(col["columnType"], "");

        // Retyping a column drops `name` and `columnType` (FR-COLLAB-042).
        a.patch_block("c2", &json!({ "type": "text", "value": "hi" }))
            .unwrap();
        let txn = a.doc.transact();
        assert!(a.fields.get(&txn, "c2|name").is_none());
        assert!(a.fields.get(&txn, "c2|columnType").is_none());
    }

    // FR-COLLAB-081: `row` blocks store cell values solely in `map:fields`
    // (add_blocks & patch_block route non-id/type/parent keys into map:fields,
    // skipping null on add and removing on patch; extra record keys are stripped).
    #[test]
    fn table_row_blocks_keep_cells_solely_in_fields() {
        const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
        let mut cells = serde_json::Map::new();
        cells.insert(
            "c1".to_owned(),
            json!({ "type": "string", "value": "Alpha" }),
        );
        cells.insert("c2".to_owned(), Value::Null);
        let mut a = table_device(
            PAGE,
            "t1",
            &[("c1", "Name", "string"), ("c2", "Qty", "integer")],
            &[("r1", cells)],
        );

        // `map:blocks` holds ONLY `id` and `type`; `c2: null` wrote no field.
        {
            let txn = a.doc.transact();
            let Some(yrs::Out::Any(Any::Map(rec))) = a.page_blocks.get(&txn, "r1") else {
                panic!("row record missing");
            };
            assert_eq!(rec.len(), 2, "{rec:?}");
            assert_eq!(rec.get("id"), Some(&Any::String("r1".into())));
            assert_eq!(rec.get("type"), Some(&Any::String("row".into())));
            assert!(a.fields.get(&txn, "r1|c1").is_some());
            assert!(a.fields.get(&txn, "r1|c2").is_none());
        }

        // `patch_block` routes cell writes into `map:fields` and removes on `null`.
        assert!(
            a.patch_block(
                "r1",
                &json!({
                    "c1": null,
                    "c2": { "type": "integer", "value": 9 }
                })
            )
            .unwrap()
        );
        let row = a.block("r1").unwrap().unwrap();
        assert!(row.get("c1").is_none());
        assert_eq!(row["c2"], json!({ "type": "integer", "value": 9 }));

        // Extra keys stuffed directly in `map:blocks` (even `value` or `c2`)
        // are ignored; `map:fields` is the single source of truth (FR-COLLAB-041).
        {
            let mut txn = a.doc.transact_mut();
            a.page_blocks.insert(
                &mut txn,
                "r1",
                json_to_any(&json!({
                    "id": "r1",
                    "type": "row",
                    "value": "bogus",
                    "table": "bogus",
                    "c2": "shadow"
                }))
                .unwrap(),
            );
        }
        let row = a.block("r1").unwrap().unwrap();
        assert!(row.get("value").is_none());
        assert!(row.get("table").is_none());
        assert_eq!(row["c2"], json!({ "type": "integer", "value": 9 }));
        assert_eq!(row["parent"], "t1");

        // Concurrent edits to two columns of one row merge cleanly.
        let mut b = CrdtDocument::restore(&a.encode_state(), &[]).unwrap();
        b.enable_update_recording();
        let _ = a.take_recorded_update();
        a.set_block_fields(
            "r1",
            &json!({ "c1": { "type": "string", "value": "Beta" } }),
        )
        .unwrap();
        let up_a = a.take_recorded_update().unwrap();
        b.set_block_fields("r1", &json!({ "c2": { "type": "integer", "value": 42 } }))
            .unwrap();
        let up_b = b.take_recorded_update().unwrap();
        a.merge_trusted_update(&up_b).unwrap();
        b.merge_trusted_update(&up_a).unwrap();
        assert_eq!(a.block("r1").unwrap(), b.block("r1").unwrap());
        let merged = a.block("r1").unwrap().unwrap();
        assert_eq!(merged["c1"], json!({ "type": "string", "value": "Beta" }));
        assert_eq!(merged["c2"], json!({ "type": "integer", "value": 42 }));
    }

    // FR-COLLAB-082: retyping a `row` block removes all its existing fields
    // in `map:fields` in the same transaction (both via `patch_block` and
    // `set_block`/`store_block`).
    #[test]
    fn retyping_a_row_block_drops_all_existing_fields() {
        const PAGE: &str = "0190a000-0000-7000-8000-000000000002";
        let mut r1_cells = serde_json::Map::new();
        r1_cells.insert("c1".to_owned(), json!({ "type": "string", "value": "A" }));
        r1_cells.insert("name".to_owned(), json!({ "type": "string", "value": "B" }));
        let mut r2_cells = serde_json::Map::new();
        r2_cells.insert("c1".to_owned(), json!({ "type": "integer", "value": 7 }));
        r2_cells.insert(
            "value".to_owned(),
            json!({ "type": "string", "value": "Z" }),
        );
        let mut doc = table_device(
            PAGE,
            "t1",
            &[("c1", "Col", "string")],
            &[("r1", r1_cells), ("r2", r2_cells)],
        );

        // Retype r1 via `patch_block` to `column` (without specifying `name`).
        doc.patch_block("r1", &json!({ "type": "column" })).unwrap();
        {
            let txn = doc.doc.transact();
            assert!(doc.fields.get(&txn, "r1|c1").is_none());
            assert!(doc.fields.get(&txn, "r1|name").is_none());
        }

        // Retype r2 via `patch_block` to `text` specifying `value` (record key,
        // NOT a field in `map:fields`) — old `r2|value` field must still be dropped.
        doc.patch_block("r2", &json!({ "type": "text", "value": "plain" }))
            .unwrap();
        {
            let txn = doc.doc.transact();
            assert!(doc.fields.get(&txn, "r2|c1").is_none());
            assert!(doc.fields.get(&txn, "r2|value").is_none());
        }
        let r2 = doc.block("r2").unwrap().unwrap();
        assert_eq!(r2["type"], "text");
        assert_eq!(r2["value"], "plain");

        // Also retype a row via `set_block` (`store_block`).
        doc.add_block(
            &json!({ "id": "r3", "type": "row", "c1": { "type": "string", "value": "C" } }),
            None,
            Some("t1"),
        )
        .unwrap();
        doc.set_block(
            &json!({ "id": "r3", "type": "entry", "checked": true }),
            None,
        )
        .unwrap();
        let txn = doc.doc.transact();
        assert!(doc.fields.get(&txn, "r3|c1").is_none());
        assert_eq!(
            doc.fields.get(&txn, "r3|checked"),
            Some(yrs::Out::Any(Any::Bool(true)))
        );
    }

    // FR-COLLAB-083: removing a `column` block whose parent table remains
    // atomically deletes `<siblingRowId>|<colId>` across every sibling `row` in
    // that parent table (cleaning mentions), while leaving other tables untouched.
    #[test]
    fn removing_a_column_block_cleans_sibling_row_cells_and_mentions_atomically() {
        const PAGE: &str = "0190a000-0000-7000-8000-000000000002";
        let mut r1 = serde_json::Map::new();
        r1.insert(
            "c1".to_owned(),
            json!({ "type": "string", "value": "Keep" }),
        );
        r1.insert(
            "c2".to_owned(),
            json!({ "type": "user", "value": { "$user": "user-ann" } }),
        );
        let mut r2 = serde_json::Map::new();
        r2.insert(
            "c1".to_owned(),
            json!({ "type": "string", "value": "Keep2" }),
        );
        r2.insert(
            "c2".to_owned(),
            json!({ "type": "user", "value": { "$user": "user-bob" } }),
        );
        let mut doc = table_device(
            PAGE,
            "t1",
            &[("c1", "Name", "string"), ("c2", "Owner", "user")],
            &[("r1", r1), ("r2", r2)],
        );
        // Add a second table `t2` with a row carrying a field also named `c2`.
        doc.add_blocks(&[
            NewBlock {
                block: json!({ "id": "t2", "type": "table" }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": "t2r1", "type": "row", "c2": { "type": "user", "value": { "$user": "user-keep" } } }),
                parent: Some("t2".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        assert!(doc.mentioned_members().contains("user-ann"));
        assert!(doc.mentioned_members().contains("user-bob"));
        assert!(doc.mentioned_members().contains("user-keep"));

        let _ = doc.take_recorded_update();
        let before = recorded(&doc);
        assert_eq!(doc.remove_block_trees(&["c2".to_owned()]).unwrap(), 1);
        assert_eq!(recorded(&doc), before + 1, "one atomic update");

        {
            let txn = doc.doc.transact();
            assert!(doc.fields.get(&txn, "c2|name").is_none());
            assert!(doc.fields.get(&txn, "r1|c2").is_none());
            assert!(doc.fields.get(&txn, "r2|c2").is_none());
            assert!(doc.fields.get(&txn, "r1|c1").is_some());
            assert!(doc.fields.get(&txn, "r2|c1").is_some());
            // Other table's row is completely untouched!
            assert!(doc.fields.get(&txn, "t2r1|c2").is_some());
        }
        let mentions = doc.mentioned_members();
        assert!(!mentions.contains("user-ann"));
        assert!(!mentions.contains("user-bob"));
        assert!(mentions.contains("user-keep"));

        // Deleting the whole table removes all columns, rows, and fields cleanly.
        doc.remove_block_trees(&["t1".to_owned()]).unwrap();
        let txn = doc.doc.transact();
        assert!(doc.fields.get(&txn, "r1|c1").is_none());
        assert!(doc.fields.get(&txn, "r2|c1").is_none());
        assert!(doc.fields.get(&txn, "t2r1|c2").is_some());
    }

    // FR-COLLAB-084: `set_blocks_fields` validates every field write upfront
    // (writing nothing on any error) and applies all changes across shown
    // blocks in one single transaction/update.
    #[test]
    fn set_blocks_fields_updates_multiple_blocks_atomically_and_rejects_invalid_writes() {
        const PAGE: &str = "0190a000-0000-7000-8000-000000000003";
        let mut r1 = serde_json::Map::new();
        r1.insert("c1".to_owned(), json!({ "type": "string", "value": "10" }));
        let mut r2 = serde_json::Map::new();
        r2.insert("c1".to_owned(), json!({ "type": "string", "value": "bad" }));
        let mut doc = table_device(
            PAGE,
            "t1",
            &[("c1", "Amount", "string")],
            &[("r1", r1), ("r2", r2)],
        );

        // Invalid write on the second block leaves the first block untouched.
        let state_before = doc.state_vector();
        let bad_updates = vec![
            (
                "r1".to_owned(),
                BTreeMap::from([("c1".to_owned(), json!({ "type": "integer", "value": 10 }))]),
            ),
            (
                "r2".to_owned(),
                BTreeMap::from([(String::new(), json!({ "type": "integer", "value": 1 }))]),
            ),
        ];
        assert!(doc.set_blocks_fields(&bad_updates).is_err());
        assert_eq!(doc.state_vector(), state_before);

        // Unsafe JS integer is rejected with nothing written.
        let unsafe_int = vec![
            (
                "r1".to_owned(),
                BTreeMap::from([("c1".to_owned(), json!({ "type": "integer", "value": 10 }))]),
            ),
            (
                "r2".to_owned(),
                BTreeMap::from([(
                    "c1".to_owned(),
                    json!({ "type": "integer", "value": 9_007_199_254_740_993_i64 }),
                )]),
            ),
        ];
        assert!(doc.set_blocks_fields(&unsafe_int).is_err());
        assert_eq!(doc.state_vector(), state_before);

        // Exceeding `MAX_FIELD_BYTES` is rejected with nothing written.
        let oversized = vec![(
            "r1".to_owned(),
            BTreeMap::from([("c1".to_owned(), json!("x".repeat(MAX_FIELD_BYTES + 1)))]),
        )];
        assert!(doc.set_blocks_fields(&oversized).is_err());
        assert_eq!(doc.state_vector(), state_before);

        // Exceeding `MAX_BLOCK_FIELDS` is rejected with nothing written.
        let too_many: BTreeMap<String, Value> = (0..=MAX_BLOCK_FIELDS)
            .map(|i| (format!("f{i}"), json!(1)))
            .collect();
        assert!(
            doc.set_blocks_fields(&[("r1".to_owned(), too_many)])
                .is_err()
        );
        assert_eq!(doc.state_vector(), state_before);

        // Valid batch (including an unshown block skipped and a `null` clear)
        // lands in ONE recorded update.
        let before_updates = recorded(&doc);
        let ok_updates = vec![
            (
                "c1".to_owned(),
                BTreeMap::from([("columnType".to_owned(), json!("integer"))]),
            ),
            (
                "r1".to_owned(),
                BTreeMap::from([("c1".to_owned(), json!({ "type": "integer", "value": 10 }))]),
            ),
            (
                "r2".to_owned(),
                BTreeMap::from([("c1".to_owned(), Value::Null)]),
            ),
            (
                "missing-row".to_owned(),
                BTreeMap::from([("c1".to_owned(), json!(1))]),
            ),
        ];
        assert_eq!(doc.set_blocks_fields(&ok_updates).unwrap(), 3);
        assert_eq!(recorded(&doc), before_updates + 1, "one atomic update");
        assert_eq!(doc.block("c1").unwrap().unwrap()["columnType"], "integer");
        assert_eq!(
            doc.block("r1").unwrap().unwrap()["c1"],
            json!({ "type": "integer", "value": 10 })
        );
        assert!(doc.block("r2").unwrap().unwrap().get("c1").is_none());

        // Re-applying identical values writes nothing (NFR-RELIABILITY-021).
        let _ = doc.take_recorded_update();
        assert_eq!(doc.set_blocks_fields(&ok_updates).unwrap(), 3);
        assert_eq!(doc.take_recorded_update().unwrap(), EMPTY_UPDATE);
    }

    // FR-AUTO-223: own-page tables (`Block`/`Row`/`Cell`) resolve natively
    // without a `tables` sidecar (other-page tables/rows/cells return `Gone`),
    // run inside the write (`FR-AUTO-010`/`014`) and on server schedules
    // (`FR-AUTO-042`), and fail cleanly if the table or row is removed/retyped.
    #[test]
    fn native_table_automations_resolve_run_in_write_and_on_schedule() {
        use planrs_automation::plugins::PluginAnswers;
        use planrs_richtext::expression::{ValueAt, ValueNode};

        const PAGE: &str = "0190a000-0000-7000-8000-00000000d101";
        const OTHER: &str = "0190a000-0000-7000-8000-00000000d102";
        const TABLE: &str = "0190a000-0000-7000-8000-00000000b101";
        const COL_AMT: &str = "0190a000-0000-7000-8000-00000000c101";
        const ROW1: &str = "0190a000-0000-7000-8000-00000000f101";
        const ROW2: &str = "0190a000-0000-7000-8000-00000000f102";
        const TOTAL_PROP: &str = "0190a000-0000-7000-8000-00000000a101";

        let mut r1 = serde_json::Map::new();
        r1.insert(
            COL_AMT.to_owned(),
            json!({ "type": "integer", "value": 10 }),
        );
        let mut r2 = serde_json::Map::new();
        r2.insert(
            COL_AMT.to_owned(),
            json!({ "type": "integer", "value": 25 }),
        );
        let mut doc = table_device(
            PAGE,
            TABLE,
            &[(COL_AMT, "Amount", "integer")],
            &[(ROW1, r1), (ROW2, r2)],
        );
        doc.create_property(PAGE, "Total", &json!({ "type": "integer", "value": 0 }), 1)
            .unwrap();
        let total_id = doc
            .properties_by_id()
            .unwrap()
            .into_iter()
            .find(|p| p.name == "Total")
            .unwrap()
            .id;

        // Native lookup for own page resolves Block, Row, and Cell; `!own`
        // returns `Gone`.
        let node = |doc_id: &str, at: ValueAt| ValueNode {
            doc: doc_id.to_owned(),
            at,
            of: None,
        };
        assert!(matches!(
            doc.automation_lookup(
                PAGE,
                PAGE,
                &node(
                    PAGE,
                    ValueAt::Block {
                        block: TABLE.into()
                    }
                )
            ),
            planrs_automation::Lookup::Found(planrs_automation::Handle::List { in_page: true, .. })
        ));
        assert!(matches!(
            doc.automation_lookup(
                PAGE,
                PAGE,
                &node(
                    PAGE,
                    ValueAt::Row {
                        block: TABLE.into(),
                        row: ROW1.into()
                    }
                )
            ),
            planrs_automation::Lookup::Found(planrs_automation::Handle::Object { .. })
        ));
        assert!(matches!(
            doc.automation_lookup(
                PAGE,
                PAGE,
                &node(
                    PAGE,
                    ValueAt::Cell {
                        block: TABLE.into(),
                        row: ROW1.into(),
                        column: COL_AMT.into()
                    }
                )
            ),
            planrs_automation::Lookup::Found(planrs_automation::Handle::Property {
                block: Some(_),
                ..
            })
        ));
        // Other-page lookup (`this != page`) never resolves tables, rows, or cells.
        for at in [
            ValueAt::Block {
                block: TABLE.into(),
            },
            ValueAt::Row {
                block: TABLE.into(),
                row: ROW1.into(),
            },
            ValueAt::Cell {
                block: TABLE.into(),
                row: ROW1.into(),
                column: COL_AMT.into(),
            },
        ] {
            assert_eq!(
                doc.automation_lookup(PAGE, OTHER, &node(PAGE, at)),
                planrs_automation::Lookup::Gone
            );
        }

        // In-write formula using `#Table.#Amount.sum()` runs without sidecar.
        let formula = json!({
            "name": "Sum amounts",
            "rules": [{
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": total_id } },
                    "value": format!(
                        "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{COL_AMT}\"/>.sum()</expression>"
                    )
                }]
            }]
        });
        doc.set_automation("sum", &formula).unwrap();
        let _ = doc.take_local_changes();
        doc.set_block_fields(
            ROW1,
            &json!({ COL_AMT: { "type": "integer", "value": 15 } }),
        )
        .unwrap();
        let mut changes = doc.take_local_changes();
        let runs = doc.run_automations_for(&mut changes, NOW);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert!(
            changes.automations.is_empty(),
            "runs in-write, not on device"
        );
        assert!(matches!(runs[0].result, AutomationResult::Rules { .. }));
        assert_eq!(
            doc.get_properties().unwrap()["Total"],
            json!({ "type": "integer", "value": 40 })
        );

        // Scheduled table automation runs natively on the server (FR-AUTO-042).
        let scheduled = json!({
            "name": "Scheduled double",
            "rules": [{
                "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;)</expression>",
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "block": TABLE, "row": ROW2, "column": COL_AMT } },
                    "value": format!(
                        "<expression v=\"1\"><value block=\"{TABLE}\" column=\"{COL_AMT}\" doc=\"{PAGE}\" row=\"{ROW2}\"/> * 2</expression>"
                    )
                }]
            }]
        });
        // Overlap check against "Sum amounts" refuses writing Amount and names
        // the cell by its display label, never the raw column UUID (FR-AUTO-225).
        let overlap_err = doc.set_automation("sched", &scheduled).unwrap_err();
        let overlap_msg = overlap_err.to_string();
        assert!(
            overlap_msg.contains("Amount") && !overlap_msg.contains(COL_AMT),
            "{overlap_msg}"
        );
        assert!(doc.remove_automation("sum"));
        doc.set_automation("sched", &scheduled).unwrap();
        let sched_run = doc
            .run_scheduled_automation("sched", NOW, &PluginAnswers::new())
            .unwrap();
        assert!(
            matches!(sched_run.result, AutomationResult::Rules { .. }),
            "{sched_run:?}"
        );
        assert_eq!(
            doc.block(ROW2).unwrap().unwrap()[COL_AMT],
            json!({ "type": "integer", "value": 50 })
        );

        // Schedule referencing another page's property still refused with updated
        // wording (no stale "(a table's cells, a linked entry)" text).
        let cross_sched = json!({
            "name": "Bad sched",
            "rules": [{
                "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;)</expression>",
                "if": [format!("<expression v=\"1\"><value doc=\"{OTHER}\" property=\"{TOTAL_PROP}\"/> == 1</expression>")],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": total_id } },
                    "value": "<expression v=\"1\">1</expression>"
                }]
            }]
        });
        let err = doc.set_automation("bad_sched", &cross_sched).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("a schedule can use only this page's own values"),
            "{msg}"
        );
        assert!(!msg.contains("a table's cells"), "{msg}");
    }

    // FR-AUTO-224: table row cells read/write/clear/append typed values,
    // validate column membership in the row's parent table, and leave checklist
    // `checked`/`label` fields bare & non-nullable.
    #[test]
    fn table_row_cells_read_write_clear_append_typed_and_validate_table_membership() {
        const PAGE: &str = "0190a000-0000-7000-8000-00000000d201";
        const TABLE: &str = "0190a000-0000-7000-8000-00000000b201";
        const OTHER_TABLE: &str = "0190a000-0000-7000-8000-00000000b202";
        const COL_STATUS: &str = "0190a000-0000-7000-8000-00000000c201";
        const COL_TAGS: &str = "0190a000-0000-7000-8000-00000000c202";
        const COL_NOTE: &str = "0190a000-0000-7000-8000-00000000c203";
        const OTHER_COL: &str = "0190a000-0000-7000-8000-00000000c299";
        const ROW1: &str = "0190a000-0000-7000-8000-00000000f201";

        let mut r1 = serde_json::Map::new();
        r1.insert(
            COL_STATUS.to_owned(),
            json!({ "type": "string", "value": "Open" }),
        );
        r1.insert(
            COL_NOTE.to_owned(),
            json!({ "type": "string", "value": "Temporary" }),
        );
        let mut doc = table_device(
            PAGE,
            TABLE,
            &[
                (COL_STATUS, "Status", "string"),
                (COL_TAGS, "Tags", "list"),
                (COL_NOTE, "Note", "string"),
            ],
            &[(ROW1, r1)],
        );
        // Second table with its own column `OTHER_COL`.
        doc.add_blocks(&[
            NewBlock {
                block: json!({ "id": OTHER_TABLE, "type": "table" }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({
                    "id": OTHER_COL,
                    "type": "column",
                    "name": "Foreign",
                    "columnType": "string"
                }),
                parent: Some(OTHER_TABLE.to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();

        // Automation: when Status becomes Done, append `"done"` to Tags (empty
        // list cell!) and clear Note with `()`.
        let auto = json!({
            "name": "Finish row",
            "rules": [{
                "on": format!(
                    "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{COL_STATUS}\"/>.changed</expression>"
                ),
                "if": [],
                "then": [{
                    "kind": "for_each",
                    "list": format!(
                        "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.filter(|r| r.<column id=\"{COL_STATUS}\"/> == &quot;Done&quot;)</expression>"
                    ),
                    "item": "r",
                    "then": [
                        {
                            "kind": "append",
                            "target": { "item": { "column": COL_TAGS } },
                            "value": "<expression v=\"1\">&quot;done&quot;</expression>"
                        },
                        {
                            "kind": "set",
                            "target": { "item": { "column": COL_NOTE } },
                            "value": "<expression v=\"1\">()</expression>"
                        }
                    ]
                }]
            }]
        });
        doc.set_automation("finish", &auto).unwrap();
        let _ = doc.take_local_changes();
        doc.set_block_fields(
            ROW1,
            &json!({ COL_STATUS: { "type": "string", "value": "Done" } }),
        )
        .unwrap();
        let runs = doc.run_triggered_automations(NOW);
        assert_eq!(runs.len(), 1, "{runs:?}");
        let AutomationResult::Rules { changed, .. } = &runs[0].result else {
            panic!("{runs:?}");
        };
        assert_eq!(
            changed,
            &["Table › Row 1 › Tags", "Table › Row 1 › Note"],
            "{changed:?}"
        );
        let row = doc.block(ROW1).unwrap().unwrap();
        assert_eq!(
            row[COL_TAGS],
            json!({ "type": "list", "item_type": "string", "value": ["done"] })
        );
        assert!(row.get(COL_NOTE).is_none(), "Note cell cleared by ()");

        // `write_automation_properties` refuses writing a column belonging to a
        // DIFFERENT table or a nonexistent column (all-or-nothing!).
        let bad_col = planrs_automation::Write {
            document: None,
            block: Some(ROW1.to_owned()),
            property: OTHER_COL.to_owned(),
            value: Some(json!({ "type": "string", "value": "x" })),
            append_entry: false,
            replace_checklist: false,
        };
        assert!(
            doc.write_automation_properties(&[bad_col], NOW).is_err(),
            "column from another table must be refused"
        );
        // And removing an entry's bare field via `None` is still refused.
        doc.add_blocks(&[
            NewBlock {
                block: json!({ "id": "chk1", "type": "checklist" }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": "ent1", "type": "entry", "checked": false, "label": "Hi" }),
                parent: Some("chk1".to_owned()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        let clear_entry = planrs_automation::Write {
            document: None,
            block: Some("ent1".to_owned()),
            property: "checked".to_owned(),
            value: None,
            append_entry: false,
            replace_checklist: false,
        };
        assert!(
            doc.write_automation_properties(&[clear_entry], NOW)
                .is_err()
        );
    }

    // FR-AUTO-225: table `.added` / `.removed` fire on row add/remove (never on
    // column add/remove/reorder), and `labels_of` / `written_label` use `"Row N"`
    // and column display names rather than column UUIDs.
    #[test]
    fn table_added_removed_and_row_labels_never_leak_column_uuids() {
        const PAGE: &str = "0190a000-0000-7000-8000-00000000d301";
        const TABLE: &str = "0190a000-0000-7000-8000-00000000b301";
        const COL_TITLE: &str = "0190a000-0000-7000-8000-00000000c301";
        const COL_EXTRA: &str = "0190a000-0000-7000-8000-00000000c302";
        const COL_UNNAMED: &str = "0190a000-0000-7000-8000-00000000c303";
        const ROW1: &str = "0190a000-0000-7000-8000-00000000f301";
        const ROW2: &str = "0190a000-0000-7000-8000-00000000f302";

        let mut r1 = serde_json::Map::new();
        r1.insert(
            COL_TITLE.to_owned(),
            json!({ "type": "string", "value": "First" }),
        );
        let mut doc = table_device(
            PAGE,
            TABLE,
            &[
                (COL_TITLE, "Title", "string"),
                (COL_EXTRA, "Extra", "string"),
                (COL_UNNAMED, "", "string"),
            ],
            &[(ROW1, r1)],
        );
        doc.create_property(PAGE, "Log", &json!({ "type": "string", "value": "" }), 1)
            .unwrap();
        let log_id = doc
            .properties_by_id()
            .unwrap()
            .into_iter()
            .find(|p| p.name == "Log")
            .unwrap()
            .id;

        let auto = json!({
            "name": "Track rows",
            "rules": [
                {
                    "on": format!("<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.added, <value block=\"{TABLE}\" doc=\"{PAGE}\"/>.removed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": log_id } },
                        "value": format!(
                            "<expression v=\"1\">&quot;+&quot; + <value block=\"{TABLE}\" doc=\"{PAGE}\" of=\"added\"/>.<column id=\"{COL_TITLE}\"/>.join(&quot;,&quot;) + &quot; -&quot; + <value block=\"{TABLE}\" doc=\"{PAGE}\" of=\"removed\"/>.<column id=\"{COL_TITLE}\"/>.join(&quot;,&quot;)</expression>"
                        )
                    }]
                }
            ]
        });
        let parsed = doc.parse_automation(&auto).unwrap();
        let labels = planrs_automation::labels_of(&parsed);
        let title_col_key = planrs_automation::dsl::document::column_name(COL_TITLE);
        let unnamed_col_key = planrs_automation::dsl::document::column_name(COL_UNNAMED);
        assert_eq!(
            labels.get(&title_col_key).map(String::as_str),
            Some("Title")
        );
        assert_eq!(
            labels.get(&unnamed_col_key).map(String::as_str),
            Some("Column")
        );
        assert!(
            !labels
                .values()
                .any(|v| v.contains(COL_TITLE) || v.contains(COL_UNNAMED)),
            "{labels:?}"
        );
        // `location_label` also falls back to `"Column"` for an unnamed column
        // instead of leaking its raw UUID.
        assert_eq!(
            parsed.location_label(&planrs_automation::Location::field(
                ROW1.to_owned(),
                COL_UNNAMED.to_owned(),
            )),
            "Column"
        );
        // `written_label` uses `"Row N › Column"` for an unnamed column (never UUID or `v_col_`).
        let shown_types = doc.shown_block_types(&doc.doc.transact());
        let members = page_list_members(
            &parsed,
            &doc.read_entries_view(),
            &BTreeMap::new(),
            &shown_types,
        )
        .0;
        let unnamed_write = planrs_automation::Write {
            document: None,
            block: Some(ROW1.to_owned()),
            property: COL_UNNAMED.to_owned(),
            value: Some(json!({ "type": "string", "value": "x" })),
            append_entry: false,
            replace_checklist: false,
        };
        let label = written_label(&parsed, &members, &unnamed_write);
        assert_eq!(label, "Table › Row 1 › Column");
        assert!(!label.contains(COL_UNNAMED) && !label.contains("v_col_"));

        doc.set_automation("track", &auto).unwrap();
        let _ = doc.take_local_changes();

        // Reordering columns must NOT fire `.added` or `.removed`.
        doc.move_blocks(&[COL_EXTRA.to_owned()], Some(TABLE), Some(COL_TITLE))
            .unwrap();
        assert!(doc.run_triggered_automations(NOW).is_empty());

        // Adding a row fires `.added`.
        doc.add_block(
            &json!({ "id": ROW2, "type": "row", COL_TITLE: { "type": "string", "value": "Second" } }),
            None,
            Some(TABLE),
        )
        .unwrap();
        let runs = doc.run_triggered_automations(NOW);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert_eq!(
            doc.get_properties().unwrap()["Log"],
            json!({ "type": "string", "value": "+Second -" })
        );

        // Removing a row fires `.removed`.
        doc.remove_block_trees(&[ROW1.to_owned()]).unwrap();
        let runs = doc.run_triggered_automations(NOW);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert_eq!(
            doc.get_properties().unwrap()["Log"],
            json!({ "type": "string", "value": "+ -First" })
        );
    }

    // FR-AUTO-226: `#Table.#Col.changed` fires in-write on cell edit, row add
    // with non-null cell, and row remove with non-null cell; does NOT fire when
    // another column changes, a row is added with an empty cell, or columns
    // are reordered.
    #[test]
    fn table_column_changed_trigger_fires_only_for_its_column() {
        const PAGE: &str = "0190a000-0000-7000-8000-00000000d401";
        const TABLE: &str = "0190a000-0000-7000-8000-00000000b401";
        const COL_STATUS: &str = "0190a000-0000-7000-8000-00000000c401";
        const COL_NOTES: &str = "0190a000-0000-7000-8000-00000000c402";
        const ROW1: &str = "0190a000-0000-7000-8000-00000000f401";
        const ROW2: &str = "0190a000-0000-7000-8000-00000000f402";
        const ROW3: &str = "0190a000-0000-7000-8000-00000000f403";

        let mut r1 = serde_json::Map::new();
        r1.insert(
            COL_STATUS.to_owned(),
            json!({ "type": "string", "value": "Open" }),
        );
        r1.insert(
            COL_NOTES.to_owned(),
            json!({ "type": "string", "value": "Initial" }),
        );
        let mut doc = table_device(
            PAGE,
            TABLE,
            &[
                (COL_STATUS, "Status", "string"),
                (COL_NOTES, "Notes", "string"),
            ],
            &[(ROW1, r1)],
        );
        doc.create_property(PAGE, "Hits", &json!({ "type": "integer", "value": 0 }), 1)
            .unwrap();
        let hits_id = doc
            .properties_by_id()
            .unwrap()
            .into_iter()
            .find(|p| p.name == "Hits")
            .unwrap()
            .id;

        let auto = json!({
            "name": "Watch status",
            "rules": [{
                "on": format!(
                    "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{COL_STATUS}\"/>.changed</expression>"
                ),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": hits_id } },
                    "value": format!(
                        "<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{hits_id}\"/> + 1</expression>"
                    )
                }]
            }]
        });
        doc.set_automation("watch", &auto).unwrap();
        let _ = doc.take_local_changes();

        // 1. Editing another column (`Notes`) does NOT fire.
        doc.set_block_fields(
            ROW1,
            &json!({ COL_NOTES: { "type": "string", "value": "Edited" } }),
        )
        .unwrap();
        assert!(doc.run_triggered_automations(NOW).is_empty());

        // 2. Reordering columns does NOT fire.
        doc.move_blocks(&[COL_NOTES.to_owned()], Some(TABLE), Some(COL_STATUS))
            .unwrap();
        assert!(doc.run_triggered_automations(NOW).is_empty());

        // 3. Adding a row with an empty `Status` cell does NOT fire.
        doc.add_block(
            &json!({ "id": ROW2, "type": "row", COL_NOTES: { "type": "string", "value": "Blank status" } }),
            None,
            Some(TABLE),
        )
        .unwrap();
        assert!(doc.run_triggered_automations(NOW).is_empty());

        // 4. Editing `Status` cell DOES fire (hits -> 1).
        doc.set_block_fields(
            ROW1,
            &json!({ COL_STATUS: { "type": "string", "value": "Done" } }),
        )
        .unwrap();
        assert_eq!(doc.run_triggered_automations(NOW).len(), 1);
        assert_eq!(
            doc.get_properties().unwrap()["Hits"],
            json!({ "type": "integer", "value": 1 })
        );

        // 5. Adding a row with non-null `Status` DOES fire (hits -> 2).
        doc.add_block(
            &json!({ "id": ROW3, "type": "row", COL_STATUS: { "type": "string", "value": "Blocked" } }),
            None,
            Some(TABLE),
        )
        .unwrap();
        assert_eq!(doc.run_triggered_automations(NOW).len(), 1);
        assert_eq!(
            doc.get_properties().unwrap()["Hits"],
            json!({ "type": "integer", "value": 2 })
        );

        // 6. Removing a row holding non-null `Status` DOES fire (hits -> 3).
        doc.remove_block_trees(&[ROW3.to_owned()]).unwrap();
        assert_eq!(doc.run_triggered_automations(NOW).len(), 1);
        assert_eq!(
            doc.get_properties().unwrap()["Hits"],
            json!({ "type": "integer", "value": 3 })
        );
    }

    // NFR-RELIABILITY-042, FR-AUTO-226, FR-AUTO-227 (DR-0068 (k)): a 100-row ×
    // 10-column mixed-type table produces small proportional CRDT updates for
    // single-cell edits and row add/remove/reorder, stays bounded across 100
    // repeated edits of one cell, and runs in-write column-projection
    // aggregations (`sum`, `avg`) and `#Table.#Status.changed` cleanly.
    #[test]
    fn hundred_by_ten_mixed_type_table_scales_with_proportional_updates_and_bounded_growth() {
        const PAGE: &str = "0190a000-0000-7000-8000-00000000d501";
        const TABLE: &str = "0190a000-0000-7000-8000-00000000b501";
        const COLS: [(&str, &str, &str); 10] = [
            ("0190a000-0000-7000-8000-00000000c501", "Status", "string"),
            ("0190a000-0000-7000-8000-00000000c502", "Amount", "integer"),
            ("0190a000-0000-7000-8000-00000000c503", "Score", "float"),
            ("0190a000-0000-7000-8000-00000000c504", "Active", "boolean"),
            ("0190a000-0000-7000-8000-00000000c505", "Due", "date"),
            ("0190a000-0000-7000-8000-00000000c506", "Owner", "user"),
            (
                "0190a000-0000-7000-8000-00000000c507",
                "LinkPage",
                "reference",
            ),
            ("0190a000-0000-7000-8000-00000000c508", "Website", "url"),
            ("0190a000-0000-7000-8000-00000000c509", "Tags", "list"),
            ("0190a000-0000-7000-8000-00000000c510", "Meta", "dict"),
        ];
        let row_id = |i: usize| format!("0190a000-0000-7000-8000-00000000f{:03}", i + 1);
        let row_cells = |i: usize| {
            let n = u32::try_from(i).expect("small test row index");
            let mut cells = serde_json::Map::new();
            cells.insert(
                COLS[0].0.to_owned(),
                json!({ "type": "string", "value": if i.is_multiple_of(2) { "Open" } else { "Done" } }),
            );
            cells.insert(
                COLS[1].0.to_owned(),
                json!({ "type": "integer", "value": i64::from(n) + 1 }),
            );
            cells.insert(
                COLS[2].0.to_owned(),
                json!({ "type": "float", "value": f64::from(n) + 0.5 }),
            );
            cells.insert(
                COLS[3].0.to_owned(),
                json!({ "type": "boolean", "value": i.is_multiple_of(2) }),
            );
            cells.insert(
                COLS[4].0.to_owned(),
                json!({ "type": "date", "value": format!("2026-12-{:02}", (i % 28) + 1) }),
            );
            cells.insert(
                COLS[5].0.to_owned(),
                json!({ "type": "user", "value": { "$user": format!("user-{}", i % 5) } }),
            );
            cells.insert(
                COLS[6].0.to_owned(),
                json!({ "type": "reference", "value": { "$ref": format!("page-{}", i % 10) } }),
            );
            cells.insert(
                COLS[7].0.to_owned(),
                json!({ "type": "url", "value": { "href": format!("https://example.com/{i}") } }),
            );
            cells.insert(
                COLS[8].0.to_owned(),
                json!({ "type": "list", "item_type": "string", "value": [format!("tag-{i}")] }),
            );
            cells.insert(
                COLS[9].0.to_owned(),
                json!({ "type": "dict", "value": { "k": i } }),
            );
            cells
        };

        let mut doc = CrdtDocument::new();
        doc.set_page_id(PAGE);
        doc.declare_page(PAGE).unwrap();
        let mut blocks = vec![NewBlock {
            block: json!({ "id": TABLE, "type": "table" }),
            parent: None,
            before: None,
            label: None,
        }];
        for (id, name, col_type) in COLS {
            blocks.push(NewBlock {
                block: json!({
                    "id": id,
                    "type": "column",
                    "name": name,
                    "columnType": col_type
                }),
                parent: Some(TABLE.to_owned()),
                before: None,
                label: None,
            });
        }
        for i in 0..100 {
            let mut obj = row_cells(i);
            obj.insert("id".to_owned(), json!(row_id(i)));
            obj.insert("type".to_owned(), json!("row"));
            blocks.push(NewBlock {
                block: Value::Object(obj),
                parent: Some(TABLE.to_owned()),
                before: None,
                label: None,
            });
        }
        assert_eq!(doc.add_blocks(&blocks).unwrap(), 111);
        doc.validate().unwrap();
        assert_eq!(doc.blocks_inside(TABLE).unwrap().len(), 110);

        let initial_state_bytes = doc.encode_state().len();
        assert!(
            initial_state_bytes > 10_000,
            "100x10 table should be non-trivial ({initial_state_bytes} bytes)"
        );

        doc.enable_update_recording();
        let _ = doc.take_recorded_update();

        // 1. Single cell edit update is small and proportional to 1 cell.
        doc.set_block_fields(
            &row_id(50),
            &json!({ COLS[1].0: { "type": "integer", "value": 51 } }),
        )
        .unwrap();
        let _ = doc.take_recorded_update();
        doc.set_block_fields(
            &row_id(50),
            &json!({ COLS[1].0: { "type": "integer", "value": 999 } }),
        )
        .unwrap();
        let cell_edit_bytes = doc.take_recorded_update().unwrap().len();
        assert!(
            cell_edit_bytes < 512 && cell_edit_bytes * 20 < initial_state_bytes,
            "single cell edit should be tiny: {cell_edit_bytes} bytes vs {initial_state_bytes} full state"
        );
        // Restore row 50 amount to 51 for exact sum assertions below.
        doc.set_block_fields(
            &row_id(50),
            &json!({ COLS[1].0: { "type": "integer", "value": 51 } }),
        )
        .unwrap();
        let _ = doc.take_recorded_update();

        // 2. Row add, reorder, and remove updates are small and proportional.
        let extra_row = "0190a000-0000-7000-8000-00000000f999";
        let mut extra_obj = row_cells(100);
        extra_obj.insert("id".to_owned(), json!(extra_row));
        extra_obj.insert("type".to_owned(), json!("row"));
        doc.add_block(&Value::Object(extra_obj), None, Some(TABLE))
            .unwrap();
        let add_row_bytes = doc.take_recorded_update().unwrap().len();
        assert!(
            add_row_bytes < 2048,
            "single row add should be proportional to 1 row: {add_row_bytes} bytes"
        );

        doc.move_blocks(&[extra_row.to_owned()], Some(TABLE), Some(&row_id(0)))
            .unwrap();
        let reorder_row_bytes = doc.take_recorded_update().unwrap().len();
        assert!(
            reorder_row_bytes < 512,
            "single row reorder should be tiny: {reorder_row_bytes} bytes"
        );

        doc.remove_block_trees(&[extra_row.to_owned()]).unwrap();
        let remove_row_bytes = doc.take_recorded_update().unwrap().len();
        assert!(
            remove_row_bytes < 1024,
            "single row remove should be tiny: {remove_row_bytes} bytes"
        );

        // 3. 100 repeated edits of one cell stay tightly bounded in encoded doc size.
        let before_100 = doc.encode_state().len();
        for n in 0..100 {
            doc.set_block_fields(
                &row_id(0),
                &json!({ COLS[0].0: { "type": "string", "value": format!("State-{n}") } }),
            )
            .unwrap();
        }
        let after_100 = doc.encode_state().len();
        let growth = after_100.saturating_sub(before_100);
        assert!(
            growth < 8 * 1024,
            "100 repeated edits of one cell grew state by {growth} bytes (before={before_100}, after={after_100})"
        );

        // 4. Native automation aggregating all 100 rows (`sum`, `avg`) on
        // `#Table.#Status.changed` runs cleanly in-write.
        doc.create_property(PAGE, "SumAmt", &json!({ "type": "integer", "value": 0 }), 1)
            .unwrap();
        doc.create_property(PAGE, "AvgAmt", &json!({ "type": "float", "value": 0.0 }), 2)
            .unwrap();
        let props = doc.properties_by_id().unwrap();
        let sum_id = props
            .iter()
            .find(|p| p.name == "SumAmt")
            .unwrap()
            .id
            .clone();
        let avg_id = props
            .iter()
            .find(|p| p.name == "AvgAmt")
            .unwrap()
            .id
            .clone();

        let auto = json!({
            "name": "Aggregate 100 rows",
            "rules": [{
                "on": format!(
                    "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{}\"/>.changed</expression>",
                    COLS[0].0
                ),
                "if": [],
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": sum_id } },
                        "value": format!(
                            "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{}\"/>.sum()</expression>",
                            COLS[1].0
                        )
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": avg_id } },
                        "value": format!(
                            "<expression v=\"1\"><value block=\"{TABLE}\" doc=\"{PAGE}\"/>.<column id=\"{}\"/>.avg()</expression>",
                            COLS[1].0
                        )
                    }
                ]
            }]
        });
        doc.set_automation("agg100", &auto).unwrap();
        let _ = doc.take_local_changes();
        doc.set_block_fields(
            &row_id(0),
            &json!({ COLS[0].0: { "type": "string", "value": "Updated" } }),
        )
        .unwrap();
        let runs = doc.run_triggered_automations(NOW);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert!(
            matches!(runs[0].result, AutomationResult::Rules { .. }),
            "{runs:?}"
        );
        // Sum of 1..=100 is 5050; average is 50.5.
        let props_after = doc.get_properties().unwrap();
        assert_eq!(
            props_after["SumAmt"],
            json!({ "type": "integer", "value": 5050 })
        );
        assert_eq!(
            props_after["AvgAmt"],
            json!({ "type": "float", "value": 50.5 })
        );
    }

    // FR-AUTO-238: appending an entry matching the checklist entry shape
    // (`#{ label, checked }`) to an own-page checklist creates a new entry
    // block at the end of that checklist with its label in LABELS_ROOT,
    // without triggering another automation run (FR-AUTO-013).
    #[test]
    fn automation_appends_entry_to_page_checklist() {
        const PAGE: &str = "0190a000-0000-7000-8000-0000000000a1";
        const LIST: &str = "0190a000-0000-7000-8000-0000000000c1";
        const NOW: i64 = 1_760_000_000_000;

        let mut doc = CrdtDocument::new();
        doc.set_page_id(PAGE);
        doc.declare_page(PAGE).unwrap();
        doc.enable_update_recording();
        doc.add_blocks(&[
            NewBlock {
                block: json!({ "id": LIST, "type": "checklist", "title": "Tasks" }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": "e1", "type": "entry", "checked": false, "label": "Existing", "indent": 0 }),
                parent: Some(LIST.into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();
        doc.create_property(
            PAGE,
            "Status",
            &json!({ "type": "string", "value": "Open" }),
            NOW,
        )
        .unwrap();
        let status_id = doc
            .properties_by_id()
            .unwrap()
            .into_iter()
            .find(|p| p.name == "Status")
            .unwrap()
            .id;
        let auto = json!({
            "name": "Add checklist follow-up",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{status_id}\"/>.changed</expression>"),
                "if": [],
                "then": [
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": LIST } },
                        "value": format!("<expression v=\"1\">#{{ label: <value doc=\"{PAGE}\" property=\"{status_id}\"/>, checked: false }}</expression>")
                    },
                    {
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": LIST } },
                        "value": "<expression v=\"1\">#{ label: &quot;Already done&quot;, checked: true }</expression>"
                    }
                ]
            }]
        });
        doc.set_automation("add-task", &auto).unwrap();
        let _ = doc.take_local_changes();
        doc.set_property_value(
            &status_id,
            &json!({ "type": "string", "value": "Ship release" }),
        )
        .unwrap();

        let runs = doc.run_triggered_automations(NOW + 2000);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert!(
            matches!(runs[0].result, AutomationResult::Rules { .. }),
            "{runs:?}"
        );
        let inside = doc.blocks_inside(LIST).unwrap();
        assert_eq!(inside.len(), 3, "{inside:?}");
        assert_eq!(inside[0]["label"], "Existing");
        assert_eq!(inside[1]["label"], "Ship release");
        assert_eq!(inside[1]["checked"], false);
        assert_eq!(inside[1]["indent"], 0);
        assert_eq!(inside[1]["type"], "entry");
        assert_eq!(inside[2]["label"], "Already done");
        assert_eq!(inside[2]["checked"], true);

        // FR-AUTO-248 (DR-0079): cross-rule watch/write cycle between two rules
        // in the same automation is refused, while a single rule modifying and
        // saving back to its own checklist (`#Checklist = #Checklist.map(...)`)
        // runs once without re-triggering, preserves existing entry IDs/indent,
        // and also handles growing, shrinking, and clearing entries cleanly.
        let cross_cycle = json!({
            "name": "Cross-rule checklist cycle",
            "rules": [
                {
                    "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.added</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": status_id } },
                        "value": "<expression v=\"1\">&quot;Added&quot;</expression>"
                    }]
                },
                {
                    "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{status_id}\"/>.changed</expression>"),
                    "if": [],
                    "then": [{
                        "kind": "append",
                        "target": { "value": { "doc": PAGE, "block": LIST } },
                        "value": "<expression v=\"1\">#{ label: &quot;Loop&quot;, checked: false }</expression>"
                    }]
                }
            ]
        });
        assert!(
            doc.set_automation("loop-task", &cross_cycle).is_err(),
            "expected cross-rule checklist cycle to be refused"
        );
    }

    // FR-AUTO-248 (DR-0079): modify all entries in a checklist and check them
    // all by writing the mapped list back to the same checklist block — both
    // when triggered by that checklist itself (runs once, no loop under
    // FR-AUTO-013) and when growing/shrinking/clearing the entry list.
    #[test]
    fn automation_replaces_page_checklist_in_place_and_without_looping() {
        const PAGE: &str = "0190a000-0000-7000-8000-00000000a248";
        const LIST: &str = "0190a000-0000-7000-8000-000000000248";
        const E1: &str = "e-one";
        const E2: &str = "e-two";
        const E3: &str = "e-three";

        let mut doc = CrdtDocument::new();
        doc.set_page_id(PAGE);
        doc.declare_page(PAGE).unwrap();
        doc.enable_update_recording();
        doc.add_blocks(&[
            NewBlock {
                block: json!({ "id": LIST, "type": "checklist", "title": "Tasks" }),
                parent: None,
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": E1, "type": "entry", "checked": false, "label": "First", "indent": 0 }),
                parent: Some(LIST.into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": E2, "type": "entry", "checked": false, "label": "Second", "indent": 1 }),
                parent: Some(LIST.into()),
                before: None,
                label: None,
            },
            NewBlock {
                block: json!({ "id": E3, "type": "entry", "checked": false, "label": "Third", "indent": 0 }),
                parent: Some(LIST.into()),
                before: None,
                label: None,
            },
        ])
        .unwrap();

        let check_all = json!({
            "name": "Check all checklist entries",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.map(|entry| (entry + #{{ checked: true }}))</expression>")
                }]
            }]
        });
        doc.set_automation("check-all", &check_all).unwrap();
        let _ = doc.take_local_changes();

        // User ticks the first entry -> automation runs ONCE and checks every entry
        // in place (preserving IDs, labels, and indent) with zero re-triggering.
        doc.set_block_fields(E1, &json!({ "checked": true }))
            .unwrap();
        let runs = doc.run_triggered_automations(NOW + 1000);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert!(
            matches!(runs[0].result, AutomationResult::Rules { .. }),
            "{runs:?}"
        );
        assert!(
            doc.run_triggered_automations(NOW + 2000).is_empty(),
            "in-place checklist write must never re-trigger itself (FR-AUTO-013)"
        );

        let inside = doc.blocks_inside(LIST).unwrap();
        assert_eq!(inside.len(), 3, "{inside:?}");
        assert_eq!(inside[0]["id"], E1);
        assert_eq!(inside[0]["checked"], true);
        assert_eq!(inside[0]["label"], "First");
        assert_eq!(inside[1]["id"], E2);
        assert_eq!(inside[1]["checked"], true);
        assert_eq!(inside[1]["label"], "Second");
        assert_eq!(inside[1]["indent"], 1);
        assert_eq!(inside[2]["id"], E3);
        assert_eq!(inside[2]["checked"], true);
        assert_eq!(inside[2]["label"], "Third");

        // Shrinking removes surplus entries while preserving kept IDs; growing
        // appends new entries; clearing (`[]`) empties the checklist.
        let shrink = planrs_automation::Write {
            document: None,
            block: Some(LIST.into()),
            property: String::new(),
            value: Some(json!([
                { "label": "First updated", "checked": false }
            ])),
            append_entry: false,
            replace_checklist: true,
        };
        assert_eq!(
            doc.write_automation_properties(&[shrink], NOW + 3000)
                .unwrap(),
            vec![0]
        );
        let after_shrink = doc.blocks_inside(LIST).unwrap();
        assert_eq!(after_shrink.len(), 1, "{after_shrink:?}");
        assert_eq!(after_shrink[0]["id"], E1);
        assert_eq!(after_shrink[0]["label"], "First updated");
        assert_eq!(after_shrink[0]["checked"], false);

        let grow = planrs_automation::Write {
            document: None,
            block: Some(LIST.into()),
            property: String::new(),
            value: Some(json!([
                { "label": "First updated", "checked": false },
                { "label": "Added item", "checked": true }
            ])),
            append_entry: false,
            replace_checklist: true,
        };
        assert_eq!(
            doc.write_automation_properties(&[grow], NOW + 4000)
                .unwrap(),
            vec![0]
        );
        let after_grow = doc.blocks_inside(LIST).unwrap();
        assert_eq!(after_grow.len(), 2, "{after_grow:?}");
        assert_eq!(after_grow[0]["id"], E1);
        assert_eq!(after_grow[1]["label"], "Added item");
        assert_eq!(after_grow[1]["checked"], true);

        let clear = planrs_automation::Write {
            document: None,
            block: Some(LIST.into()),
            property: String::new(),
            value: Some(json!([])),
            append_entry: false,
            replace_checklist: true,
        };
        assert_eq!(
            doc.write_automation_properties(&[clear], NOW + 5000)
                .unwrap(),
            vec![0]
        );
        assert!(doc.blocks_inside(LIST).unwrap().is_empty());
    }
}
