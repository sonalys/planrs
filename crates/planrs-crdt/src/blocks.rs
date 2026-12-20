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
pub const PAGE_BLOCKS_ROOT: &str = "map:blocks";
pub const PAGE_BLOCK_ORDER_ROOT: &str = "list:display-order";
pub const BLOCK_PARENTS_ROOT: &str = "map:parents";
pub const FIELDS_ROOT: &str = "map:fields";
pub(crate) const FIELD_KEY_SEPARATOR: char = '|';
pub const MAX_BLOCK_FIELDS: usize = 1_000;
pub const MAX_FIELD_BYTES: usize = 256 * 1024;
const BLOCK_PARENT_KEY: &str = "parent";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FieldKind {
    Bool,
    String,
    Integer,
}

impl FieldKind {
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
    fn zero(self) -> Value {
        match self {
            Self::Bool => Value::Bool(false),
            Self::String => Value::String(String::new()),
            Self::Integer => Value::from(0),
        }
    }
}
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
pub(crate) fn field_kind(block_type: &str, name: &str) -> Option<FieldKind> {
    block_fields(block_type)
        .iter()
        .find(|(field, _)| *field == name)
        .map(|(_, kind)| *kind)
}
const CANVAS_HEIGHT_FIELD: &str = "height";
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
fn all_fields_in_map(block_type: &str) -> bool {
    matches!(
        block_type,
        "row"
            | "canvas_object"
            | "map_object"
            | "poll_option"
            | "comment"
            | "recurring_task"
            | "recurring_completion"
    )
}
fn is_optional_routed_field(block_type: &str, name: &str) -> bool {
    match block_type {
        "canvas" => name == CANVAS_HEIGHT_FIELD,
        "map" => name == CANVAS_HEIGHT_FIELD || MAP_DISPLAY_FIELDS.contains(&name),
        "checklist" | "table" => CANVAS_OBJECT_FIELDS.contains(&name),
        _ => false,
    }
}
fn is_routed_field(block_type: &str, name: &str) -> bool {
    if matches!(name, "id" | "type" | BLOCK_PARENT_KEY) {
        return false;
    }
    all_fields_in_map(block_type)
        || field_kind(block_type, name).is_some()
        || is_optional_routed_field(block_type, name)
}
fn record_names(block_type: &str) -> &'static [&'static str] {
    match block_type {
        "entry" => &["page"],
        "column"
        | "row"
        | "canvas_object"
        | "map_object"
        | "poll_option"
        | "comment"
        | "recurring_task"
        | "recurring_completion" => &[],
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
            "recurring",
        ],
    }
}
pub(crate) fn field_key(id: &str, name: &str) -> String {
    format!("{id}{FIELD_KEY_SEPARATOR}{name}")
}
pub(crate) fn split_field_key(key: &str) -> Option<(&str, &str)> {
    key.split_once(FIELD_KEY_SEPARATOR)
        .filter(|(id, name)| !id.is_empty() && !name.is_empty())
}
pub(crate) type FieldWrite = (String, Option<Any>);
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
pub(crate) fn value_size(value: &Any) -> usize {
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
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct NewBlock {
    pub block: Value,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub before: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}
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
type BlockFields = std::collections::HashMap<String, Vec<(String, Any)>>;
pub(crate) struct BlockWrite {
    pub(crate) id: String,
    pub(crate) record: Any,
    pub(crate) block_type: String,
    pub(crate) fields: Vec<FieldWrite>,
    pub(crate) label: Option<planrs_richtext::Parsed>,
}

impl BlockWrite {
    fn may_write_label(&self) -> bool {
        self.block_type == "entry"
    }
    fn names_label(&self) -> bool {
        self.label.is_some() || self.fields.iter().any(|(name, _)| name == LABEL_FIELD)
    }
}
pub(crate) struct ShownBlocks {
    pub(crate) blocks: Vec<(u32, Value)>,
    pub(crate) parents: BTreeMap<String, String>,
}

impl ShownBlocks {
    pub(crate) fn top(&self) -> impl Iterator<Item = &(u32, Value)> {
        self.blocks.iter().filter(|(_, block)| {
            page_block_id(block).is_none_or(|id| !self.parents.contains_key(id))
        })
    }
}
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
        object.retain(|name, _| matches!(name.as_str(), "id" | "type"));
    } else if block_type == "canvas" {
        object.remove(CANVAS_HEIGHT_FIELD);
    } else if block_type == "map" {
        object.remove(CANVAS_HEIGHT_FIELD);
        for name in MAP_DISPLAY_FIELDS {
            object.remove(*name);
        }
    } else if matches!(block_type.as_str(), "checklist" | "table") {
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
    pub(crate) fn stored_block_type(stored: &yrs::Out) -> &str {
        match stored {
            yrs::Out::Any(Any::Map(entries)) => match entries.get("type") {
                Some(Any::String(kind)) => kind.as_ref(),
                _ => "",
            },
            _ => "",
        }
    }
    pub(crate) fn shown_block_type<T: ReadTxn>(&self, txn: &T, id: &str) -> Option<String> {
        let record = self.page_blocks.get(txn, id)?;
        let listed = self
            .page_block_order
            .iter(txn)
            .any(|value| matches!(value, yrs::Out::Any(Any::String(other)) if &*other == id));
        listed.then(|| Self::stored_block_type(&record).to_owned())
    }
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
    pub(crate) fn stored_block_order<T: ReadTxn>(&self, txn: &T) -> Vec<String> {
        self.page_block_order
            .iter(txn)
            .map(|value| match value {
                yrs::Out::Any(Any::String(id)) => id.to_string(),
                _ => String::new(),
            })
            .collect()
    }
    pub(crate) fn shown_blocks<T: ReadTxn>(&self, txn: &T) -> ShownBlocks {
        let mut seen = std::collections::HashSet::new();
        let mut blocks = Vec::new();
        for (place, id) in (0u32..).zip(self.stored_block_order(txn)) {
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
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
    fn remove_from_order(&self, txn: &mut yrs::TransactionMut<'_>, id: &str) -> Option<u32> {
        let places: Vec<u32> = (0u32..)
            .zip(self.stored_block_order(txn))
            .filter(|(_, stored)| stored == id)
            .map(|(place, _)| place)
            .collect();
        for place in places.iter().rev() {
            self.page_block_order.remove(txn, *place);
        }
        places.first().copied()
    }
    fn order_place<T: ReadTxn>(&self, txn: &T, index: u32) -> u32 {
        self.shown_blocks(txn)
            .top()
            .nth(index as usize)
            .map_or_else(|| self.page_block_order.len(txn), |(place, _)| *place)
    }
    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.get_page_blocks", skip_all)
    )]
    pub fn get_page_blocks(&self) -> Result<Vec<Value>, CrdtError> {
        let txn = self.doc.transact();
        Ok(self.page_blocks_value(&txn))
    }
    fn shown_block_record<T: ReadTxn>(&self, txn: &T, id: &str) -> Option<Value> {
        if id.is_empty() {
            return None;
        }
        let Some(yrs::Out::Any(record)) = self.page_blocks.get(txn, id) else {
            return None;
        };
        let Any::Map(entries) = &record else {
            return None;
        };
        if !matches!(entries.get("id"), Some(Any::String(stored)) if stored.as_ref() == id) {
            return None;
        }
        if holds_bigint(&record) {
            return None;
        }
        let listed = self.page_block_order.iter(txn).any(
            |value| matches!(value, yrs::Out::Any(Any::String(other)) if other.as_ref() == id),
        );
        if !listed {
            return None;
        }
        let block = any_to_json(record).ok()?;
        (page_block_id(&block) == Some(id)).then_some(block)
    }
    fn is_shown_block<T: ReadTxn>(&self, txn: &T, id: &str) -> bool {
        if id.is_empty() {
            return false;
        }
        let Some(yrs::Out::Any(record)) = self.page_blocks.get(txn, id) else {
            return false;
        };
        let Any::Map(entries) = &record else {
            return false;
        };
        if !matches!(entries.get("id"), Some(Any::String(stored)) if stored.as_ref() == id) {
            return false;
        }
        if holds_bigint(&record) {
            return false;
        }
        self.page_block_order
            .iter(txn)
            .any(|value| matches!(value, yrs::Out::Any(Any::String(other)) if other.as_ref() == id))
    }
    fn shown_parent_of<T: ReadTxn>(&self, txn: &T, id: &str) -> Option<String> {
        let Some(yrs::Out::Any(Any::String(direct_parent))) = self.block_parents.get(txn, id)
        else {
            return None;
        };
        if direct_parent.as_ref() == id || !self.is_shown_block(txn, direct_parent.as_ref()) {
            return None;
        }
        let mut path = vec![id.to_owned()];
        let mut current = direct_parent.to_string();
        loop {
            if let Some(pos) = path.iter().position(|seen| seen == &current) {
                if pos == 0 && path.iter().min().map(String::as_str) == Some(id) {
                    return None;
                }
                return Some(direct_parent.to_string());
            }
            path.push(current.clone());
            let Some(yrs::Out::Any(Any::String(next))) = self.block_parents.get(txn, &current)
            else {
                return Some(direct_parent.to_string());
            };
            if next.as_ref() == current.as_str() || !self.is_shown_block(txn, next.as_ref()) {
                return Some(direct_parent.to_string());
            }
            current = next.to_string();
        }
    }
    pub fn block(&self, id: &str) -> Result<Option<Value>, CrdtError> {
        let txn = self.doc.transact();
        let Some(block) = self.shown_block_record(&txn, id) else {
            return Ok(None);
        };
        let fields = self.fields_of(&txn, id);
        let label = if block.get("type").and_then(Value::as_str) == Some("entry") {
            label_element(&txn, id).map(|label| label_plain_text(&txn, &label))
        } else {
            None
        };
        let parent = self.shown_parent_of(&txn, id);
        Ok(Some(whole_block(
            &block,
            Some(&fields),
            label.as_ref(),
            parent.as_ref(),
        )))
    }
    pub fn folder_blocks(&self) -> Vec<(String, String, Option<String>)> {
        let txn = self.doc.transact();
        let mut seen = std::collections::HashSet::new();
        let mut shown = std::collections::HashSet::new();
        let mut folders: Vec<(String, String)> = Vec::new();
        for value in self.page_block_order.iter(&txn) {
            let yrs::Out::Any(Any::String(id)) = value else {
                continue;
            };
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            let Some(yrs::Out::Any(record)) = self.page_blocks.get(&txn, &id) else {
                continue;
            };
            let Any::Map(entries) = &record else {
                continue;
            };
            if !matches!(entries.get("id"), Some(Any::String(stored)) if stored.as_ref() == id.as_ref())
            {
                continue;
            }
            if holds_bigint(&record) {
                continue;
            }
            shown.insert(id.to_string());
            if !matches!(entries.get("type"), Some(Any::String(kind)) if kind.as_ref() == "folder")
            {
                continue;
            }
            let filter_folder = entries
                .get("filter")
                .and_then(|value| match value {
                    Any::Map(filter) => match filter.get("folder") {
                        Some(Any::String(folder)) => Some(folder.to_string()),
                        _ => None,
                    },
                    _ => None,
                })
                .or_else(|| {
                    if entries.contains_key("filter") {
                        return None;
                    }
                    match self.fields.get(&txn, &field_key(&id, "filter")) {
                        Some(yrs::Out::Any(Any::Map(filter))) => match filter.get("folder") {
                            Some(Any::String(folder)) => Some(folder.to_string()),
                            _ => None,
                        },
                        _ => None,
                    }
                });
            if let Some(folder) = filter_folder {
                folders.push((id.to_string(), folder));
            }
        }
        if folders.is_empty() {
            return Vec::new();
        }
        let shown_refs: std::collections::HashSet<&str> =
            shown.iter().map(String::as_str).collect();
        let parents = self.shown_block_parents(&txn, &shown_refs);
        folders
            .into_iter()
            .map(|(id, folder)| {
                let parent = parents.get(&id).cloned();
                (id, folder, parent)
            })
            .collect()
    }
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
    fn fields_of<T: ReadTxn>(&self, txn: &T, id: &str) -> Vec<(String, Any)> {
        let mut out = Vec::new();
        for key in self.fields.keys(txn) {
            if let Some((block, name)) = split_field_key(key)
                && block == id
                && let Some(yrs::Out::Any(value)) = self.fields.get(txn, key)
            {
                out.push((name.to_owned(), value));
            }
        }
        out
    }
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
    pub(crate) fn stored_page_block(value: &Value) -> Result<BlockWrite, CrdtError> {
        validate_page_blocks(std::slice::from_ref(value))?;
        let id = page_block_id(value).unwrap_or_default().to_owned();
        if id.contains(FIELD_KEY_SEPARATOR) {
            return Err(CrdtError::InvalidSnapshot(format!(
                "a block's id may not hold '{FIELD_KEY_SEPARATOR}'"
            )));
        }
        let mut record = value.as_object().cloned().unwrap_or_default();
        record.remove(BLOCK_PARENT_KEY);
        let block_type = record
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let mut fields = Vec::new();
        if all_fields_in_map(&block_type) {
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
            self.remove_from_order(&mut txn, &write.id);
            let replaced = self.with_insides(&txn, std::slice::from_ref(&shown));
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
        self.store_block(
            &mut txn,
            &write.id,
            write.record,
            &write.block_type,
            write.fields,
        );
        Ok(())
    }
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
        self.remove_from_order(&mut txn, &write.id);
        let place = self.order_place(&txn, index);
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
    pub fn remove_page_block(&mut self, index: u32) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        let id = self.shown_block_id(&txn, index)?;
        let doomed = self.with_insides(&txn, &[id]);
        self.remove_in(&mut txn, &doomed);
        Ok(())
    }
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
    pub fn set_block(&mut self, value: &Value, before: Option<&str>) -> Result<(), CrdtError> {
        let write = Self::stored_page_block(value)?;
        let guarded = self.adds_labels([&write])?;
        self.transact_guarded(guarded, |this, txn| this.write_block(txn, write, before))
    }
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
            Some(None) if !shown || retyped_to_entry => {
                ensure_label_doc(txn, &id);
            }
            _ => {}
        }
        if !shown {
            self.remove_from_order(txn, &id);
            let place = self.place_before(txn, before);
            self.page_block_order.insert(txn, place, id);
        }
        Ok(())
    }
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
                let removals = self.existing_field_removals(txn, id, &incoming);
                written |= self.write_fields(txn, id, removals);
            } else {
                let removals: Vec<FieldWrite> = retyped_fields(&old_type, block_type)
                    .into_iter()
                    .filter(|(name, _)| !incoming.contains(name.as_str()))
                    .collect();
                written |= self.write_fields(txn, id, removals);
                if old_type == "entry" {
                    remove_labels(txn, &std::iter::once(id).collect());
                }
            }
        }
        self.write_fields(txn, id, fields) || written
    }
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
    #[must_use]
    pub fn label_rich_text(&self, id: &str) -> Option<String> {
        label_xml(&self.doc.transact(), id)
    }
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
    pub(crate) fn remove_in(&self, txn: &mut yrs::TransactionMut<'_>, ids: &[String]) -> usize {
        let doomed: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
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
    pub fn remove_block_trees(&mut self, ids: &[String]) -> Result<usize, CrdtError> {
        let mut txn = self.doc.transact_mut();
        let doomed = self.with_insides(&txn, ids);
        Ok(self.remove_in(&mut txn, &doomed))
    }
    pub fn patch_block(&mut self, id: &str, patch: &Value) -> Result<bool, CrdtError> {
        let Some(patch) = patch.as_object() else {
            return Err(CrdtError::InvalidSnapshot(
                "a block is changed by an object of its fields".to_string(),
            ));
        };
        let mut fields = Vec::new();
        let (record, old_type, block_type, label, needs_empty_label) = {
            let txn = self.doc.transact();
            let Some(mut block) = self.shown_block_record(&txn, id) else {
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
            let label = label_write(&block_type, &mut fields);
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
        let label = label_write(&block_type, &mut writes);
        self.transact_guarded(label.is_some(), |this, txn| {
            this.write_fields(txn, id, writes);
            if let Some(text) = label {
                write_label_plain(txn, id, &text)?;
            }
            Ok(true)
        })
    }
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
    pub fn remove_blocks(&mut self, ids: &[String]) -> Result<usize, CrdtError> {
        let mut txn = self.doc.transact_mut();
        Ok(self.remove_in(&mut txn, ids))
    }
    pub fn remove_block(&mut self, id: &str) -> Result<bool, CrdtError> {
        let mut txn = self.doc.transact_mut();
        Ok(self.remove_in(&mut txn, &[id.to_owned()]) > 0)
    }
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
    fn place_before<T: ReadTxn>(&self, txn: &T, before: Option<&str>) -> u32 {
        let order = self.stored_block_order(txn);
        let place = before
            .filter(|before| self.page_blocks.get(txn, before).is_some())
            .and_then(|before| order.iter().position(|id| id == before));
        place.map_or_else(
            || self.page_block_order.len(txn),
            |place| u32::try_from(place).unwrap_or(u32::MAX),
        )
    }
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
    pub fn list_ids(&self, name: &str) -> Result<Vec<String>, CrdtError> {
        let list = self.id_list(name)?;
        let txn = self.doc.transact();
        Ok(Self::ids_of(&list, &txn))
    }
    pub fn move_in_list(
        &mut self,
        name: &str,
        id: &str,
        before: Option<&str>,
    ) -> Result<(), CrdtError> {
        self.place_in_list(name, &[id.to_owned()], before)
    }
    pub fn place_in_list(
        &mut self,
        name: &str,
        ids: &[String],
        before: Option<&str>,
    ) -> Result<(), CrdtError> {
        let before = before.filter(|before| !ids.iter().any(|id| id == before));
        let list = self.id_list(name)?;
        let mut txn = self.doc.transact_mut();
        let held = Self::stored_ids(&list, &txn);
        let moved: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let target = before
            .and_then(|before| {
                held.iter()
                    .position(|other| other.as_deref() == Some(before))
            })
            .unwrap_or(held.len());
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
    fn id_list(&self, name: &str) -> Result<ArrayRef, CrdtError> {
        let root = format!("{}{name}", update_skim::LIST_ROOT_PREFIX);
        if name.is_empty() || root.len() > update_skim::MAX_ROOT_NAME_BYTES {
            return Err(CrdtError::InvalidSnapshot(format!(
                "'{name}' does not name a list"
            )));
        }
        Ok(self.doc.get_or_insert_array(root))
    }
    fn ids_of<T: ReadTxn>(list: &ArrayRef, txn: &T) -> Vec<String> {
        Self::stored_ids(list, txn).into_iter().flatten().collect()
    }
    fn stored_ids<T: ReadTxn>(list: &ArrayRef, txn: &T) -> Vec<Option<String>> {
        list.iter(txn)
            .map(|value| match value {
                yrs::Out::Any(Any::String(id)) => Some(id.to_string()),
                _ => None,
            })
            .collect()
    }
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
            self.block_parents.remove(&mut txn, &write.id);
            self.store_block(
                &mut txn,
                &write.id,
                write.record,
                &write.block_type,
                write.fields,
            );
        }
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
            self.page_block_order.insert_range(&mut txn, 0, order);
        }
        Ok(())
    }
    pub(crate) fn check_blocks<T: ReadTxn>(&self, txn: &T) -> Result<(), CrdtError> {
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
        Ok(())
    }
    pub(crate) fn check_fields<T: ReadTxn>(&self, txn: &T) -> Result<(), CrdtError> {
        let mut counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for (key, value) in self.fields.iter(txn) {
            let Some((id, _)) = split_field_key(key) else {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "a field's key names a block and a field, as '<block>{FIELD_KEY_SEPARATOR}<name>'"
                )));
            };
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
    pub(crate) fn check_dirty_fields<T: ReadTxn>(
        &self,
        txn: &T,
        updated: &[String],
        inserted: &[String],
    ) -> Result<(), CrdtError> {
        for key in updated.iter().chain(inserted) {
            let Some(value) = self.fields.get(txn, key) else {
                continue;
            };
            let yrs::Out::Any(value) = value else {
                return Err(CrdtError::InvalidSnapshot(
                    "a block's field must be a plain value, not a shared type".into(),
                ));
            };
            if split_field_key(key).is_none() {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "a field's key names a block and a field, as '<block>{FIELD_KEY_SEPARATOR}<name>'"
                )));
            }
            check_js_integers(&value, "a block's field")?;
            if value_size(&value) > MAX_FIELD_BYTES {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "a block's field holds at most {MAX_FIELD_BYTES} bytes"
                )));
            }
        }
        if !inserted.is_empty() && (self.fields.len(txn) as usize) > MAX_BLOCK_FIELDS {
            let mut touched_blocks: std::collections::HashMap<&str, usize> =
                std::collections::HashMap::new();
            for key in inserted {
                if let Some((id, _)) = split_field_key(key) {
                    touched_blocks.insert(id, 0);
                }
            }
            if !touched_blocks.is_empty() {
                for key in self.fields.keys(txn) {
                    if let Some((id, _)) = split_field_key(key)
                        && let Some(count) = touched_blocks.get_mut(id)
                    {
                        *count += 1;
                        if *count > MAX_BLOCK_FIELDS {
                            return Err(CrdtError::InvalidSnapshot(format!(
                                "a block has at most {MAX_BLOCK_FIELDS} fields"
                            )));
                        }
                    }
                }
            }
        }
        Ok(())
    }
    pub(crate) fn check_blocks_and_fields<T: ReadTxn>(&self, txn: &T) -> Result<(), CrdtError> {
        self.check_blocks(txn)?;
        self.check_fields(txn)
    }
    fn shown_top_level_ids<T: ReadTxn>(&self, txn: &T) -> Vec<String> {
        let ShownBlocks { blocks, parents } = self.shown_blocks(txn);
        blocks
            .iter()
            .filter_map(|(_, block)| page_block_id(block))
            .filter(|id| !parents.contains_key(*id))
            .map(str::to_owned)
            .collect()
    }
    fn repair_order_in(&self, txn: &mut yrs::TransactionMut<'_>) {
        let order = self.stored_block_order(txn);
        let mut seen = std::collections::HashSet::with_capacity(order.len());
        let mut stale: Vec<u32> = Vec::new();
        for (place, id) in (0u32..).zip(&order) {
            let valid = !id.is_empty()
                && seen.insert(id.as_str())
                && self.page_blocks.get(txn, id).is_some();
            if !valid {
                stale.push(place);
            }
        }
        if !stale.is_empty() {
            self.remove_order_places(txn, &stale);
        }
    }
    fn move_top_blocks_in(
        &self,
        txn: &mut yrs::TransactionMut<'_>,
        ids: &[String],
        before: Option<&str>,
    ) -> bool {
        let ShownBlocks { blocks, .. } = self.shown_blocks(txn);
        let shown: std::collections::HashSet<&str> = blocks
            .iter()
            .filter_map(|(_, block)| page_block_id(block))
            .collect();
        let moving: Vec<&String> = ids
            .iter()
            .filter(|id| shown.contains(id.as_str()))
            .collect();
        if moving.is_empty() {
            return false;
        }
        for id in &moving {
            self.write_parent(txn, id, None);
        }
        let before = before.filter(|target| !moving.iter().any(|id| id.as_str() == *target));
        let order = self.stored_block_order(txn);
        let target = before
            .filter(|target| shown.contains(target))
            .and_then(|target| order.iter().position(|other| other == target))
            .unwrap_or(order.len());
        let moved: std::collections::HashSet<&str> = moving.iter().map(|id| id.as_str()).collect();
        let places: Vec<usize> = order
            .iter()
            .enumerate()
            .filter(|(_, other)| moved.contains(other.as_str()))
            .map(|(place, _)| place)
            .collect();
        let in_place = places.len() == moving.len()
            && places.last().is_none_or(|last| last + 1 == target)
            && places.windows(2).all(|pair| pair[0] + 1 == pair[1])
            && places
                .iter()
                .zip(&moving)
                .all(|(place, id)| &order[*place] == *id);
        if in_place {
            return false;
        }
        let removed_before = places.iter().filter(|place| **place < target).count();
        for place in places.iter().rev() {
            self.page_block_order
                .remove(txn, u32::try_from(*place).unwrap_or(u32::MAX));
        }
        let place = u32::try_from(target - removed_before).unwrap_or(u32::MAX);
        self.page_block_order
            .insert_range(txn, place, moving.iter().map(|id| id.as_str()));
        true
    }
    pub fn apply_editor_block_ops(
        &mut self,
        ops: &[EditorBlockOp],
        origin: Option<&[u8]>,
    ) -> Result<bool, CrdtError> {
        if ops.is_empty() {
            return Ok(false);
        }
        let mut txn = match origin {
            Some(bytes) => self.doc.transact_mut_with(bytes),
            None => self.doc.transact_mut(),
        };
        let mut changed = false;
        for op in ops {
            match op {
                EditorBlockOp::RemoveTrees { ids } => {
                    if !ids.is_empty() {
                        let doomed = self.with_insides(&txn, ids);
                        if self.remove_in(&mut txn, &doomed) > 0 {
                            changed = true;
                        }
                    }
                }
                EditorBlockOp::InsertBlocks {
                    blocks,
                    before,
                    after,
                    index,
                } => {
                    if blocks.is_empty() {
                        continue;
                    }
                    let top_ids = self.shown_top_level_ids(&txn);
                    let target_before = if let Some(b) = before {
                        if !top_ids.iter().any(|id| id == b) {
                            continue;
                        }
                        Some(b.clone())
                    } else if let Some(a) = after {
                        let Some(pos) = top_ids.iter().position(|id| id == a) else {
                            continue;
                        };
                        top_ids.get(pos + 1).cloned()
                    } else if let Some(idx) = index {
                        top_ids.get(*idx).cloned()
                    } else {
                        None
                    };
                    for raw in blocks {
                        let write = Self::stored_page_block(raw)?;
                        let id = write.id.clone();
                        self.write_parent(&mut txn, &id, None);
                        self.write_block(&mut txn, write, target_before.as_deref())
                            .map_err(|_| {
                                CrdtError::InvalidSnapshot(
                                    "an entry's label could not be written".into(),
                                )
                            })?;
                        changed = true;
                    }
                }
                EditorBlockOp::AddInside { items } => {
                    if items.is_empty() {
                        continue;
                    }
                    let mut shown: std::collections::HashSet<String> = self
                        .shown_blocks(&txn)
                        .blocks
                        .iter()
                        .filter_map(|(_, block)| page_block_id(block))
                        .map(str::to_owned)
                        .collect();
                    for item in items {
                        let mut write = Self::stored_page_block(&item.block)?;
                        write.label = item.label.as_deref().map(parsed_label).transpose()?;
                        let parent = item.parent.as_deref();
                        if parent == Some(write.id.as_str())
                            || parent.is_some_and(|p| !shown.contains(p))
                        {
                            continue;
                        }
                        let id = write.id.clone();
                        self.write_parent(&mut txn, &id, parent);
                        self.write_block(&mut txn, write, item.before.as_deref())
                            .map_err(|_| {
                                CrdtError::InvalidSnapshot(
                                    "an entry's label could not be written".into(),
                                )
                            })?;
                        shown.insert(id);
                        changed = true;
                    }
                }
                EditorBlockOp::SetBlock { block, previous } => {
                    let Some(id) = page_block_id(block).map(str::to_owned) else {
                        return Err(CrdtError::InvalidSnapshot(
                            "a page block needs an id".into(),
                        ));
                    };
                    let Some(existing) = self.shown_block_record(&txn, &id) else {
                        continue;
                    };
                    let effective = if let Some(prev_obj) =
                        previous.as_ref().and_then(Value::as_object)
                        && let Some(next_obj) = block.as_object()
                    {
                        let mut merged = existing.as_object().cloned().unwrap_or_default();
                        merged.insert("id".to_owned(), Value::String(id));
                        let keys: std::collections::BTreeSet<&str> = next_obj
                            .keys()
                            .chain(prev_obj.keys())
                            .map(String::as_str)
                            .collect();
                        for key in keys {
                            if key == "id" {
                                continue;
                            }
                            let next_val = next_obj.get(key);
                            let prev_val = prev_obj.get(key);
                            if next_val == prev_val {
                                continue;
                            }
                            match next_val {
                                Some(v) => {
                                    merged.insert(key.to_owned(), v.clone());
                                }
                                None => {
                                    merged.remove(key);
                                }
                            }
                        }
                        Value::Object(merged)
                    } else {
                        block.clone()
                    };
                    let write = Self::stored_page_block(&effective)?;
                    self.write_block(&mut txn, write, None).map_err(|_| {
                        CrdtError::InvalidSnapshot("an entry's label could not be written".into())
                    })?;
                    changed = true;
                }
                EditorBlockOp::MoveBlocksAfter { ids, after } => {
                    if ids.is_empty() {
                        continue;
                    }
                    let top_ids = self.shown_top_level_ids(&txn);
                    let moved_set: std::collections::HashSet<&str> =
                        ids.iter().map(String::as_str).collect();
                    let target_before = match after.as_deref() {
                        None => top_ids
                            .iter()
                            .find(|id| !moved_set.contains(id.as_str()))
                            .cloned(),
                        Some(anchor) => {
                            top_ids.iter().position(|id| id == anchor).and_then(|pos| {
                                top_ids
                                    .iter()
                                    .skip(pos + 1)
                                    .find(|id| !moved_set.contains(id.as_str()))
                                    .cloned()
                            })
                        }
                    };
                    if self.move_top_blocks_in(&mut txn, ids, target_before.as_deref()) {
                        changed = true;
                    }
                }
                EditorBlockOp::MoveBlocksBefore { ids, before } => {
                    if !ids.is_empty() && self.move_top_blocks_in(&mut txn, ids, before.as_deref())
                    {
                        changed = true;
                    }
                }
                EditorBlockOp::MoveBlockToIndex { id, index } => {
                    let top_ids = self.shown_top_level_ids(&txn);
                    if !top_ids.iter().any(|item| item == id) {
                        continue;
                    }
                    let remaining: Vec<&str> = top_ids
                        .iter()
                        .map(String::as_str)
                        .filter(|item| *item != id.as_str())
                        .collect();
                    let target_before = remaining.get(*index).copied();
                    if self.move_top_blocks_in(&mut txn, std::slice::from_ref(id), target_before) {
                        changed = true;
                    }
                }
            }
        }
        if changed {
            self.repair_order_in(&mut txn);
        }
        Ok(changed)
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum EditorBlockOp {
    RemoveTrees {
        ids: Vec<String>,
    },
    InsertBlocks {
        blocks: Vec<Value>,
        #[serde(default)]
        before: Option<String>,
        #[serde(default)]
        after: Option<String>,
        #[serde(default)]
        index: Option<usize>,
    },
    AddInside {
        items: Vec<NewBlock>,
    },
    SetBlock {
        block: Value,
        #[serde(default)]
        previous: Option<Value>,
    },
    MoveBlocksAfter {
        ids: Vec<String>,
        #[serde(default)]
        after: Option<String>,
    },
    MoveBlocksBefore {
        ids: Vec<String>,
        #[serde(default)]
        before: Option<String>,
    },
    MoveBlockToIndex {
        id: String,
        index: usize,
    },
}
