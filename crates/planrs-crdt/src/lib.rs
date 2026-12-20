use std::collections::BTreeMap;
#[cfg(feature = "server")]
use std::collections::BTreeSet;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU8, Ordering},
};

use serde::Deserialize;
use serde_json::Value;
use yrs::types::Event;
use yrs::{Any, ArrayRef, DeepObservable, Doc, MapRef, Number, ReadTxn, Transact, WriteTxn};

mod automations;
mod blocks;
mod labels;
mod notifications;
mod property_ids;
mod property_schema;
mod recurring;
mod registers;
mod rich_text_bridge;
mod search_text;
mod shape;
mod sync;
mod traces;
mod triggers;
pub mod update_skim;

#[cfg(test)]
mod tests;

pub use automations::{
    AUTOMATIONS_ROOT, AutomationResult, AutomationRun, EntryBlock, LocalChanges,
    MAX_AUTOMATION_ENTRY_BYTES, MAX_AUTOMATION_KEY_BYTES, MAX_AUTOMATIONS, TriggerInvocation,
};
pub use blocks::{
    BLOCK_PARENTS_ROOT, EditorBlockOp, FIELDS_ROOT, MAX_BLOCK_FIELDS, MAX_FIELD_BYTES, NewBlock,
    PAGE_BLOCK_ORDER_ROOT, PAGE_BLOCKS_ROOT, automation_field_value, keep_changed_labels,
};
pub use labels::{ensure_label_doc, label_doc, label_element, write_label_content};
pub use notifications::{
    CommentSnapshot, DetectedDocumentNotification, MentionTarget, NotificationSnapshot,
    diff_notification_snapshots, diff_notification_snapshots_with_seen,
};
#[cfg(feature = "server")]
pub use notifications::{NotificationDirty, diff_notification_snapshots_incremental};
pub use property_ids::{
    PAGES_BY_ID, PROPERTY_ID_NAMESPACE, PROPERTY_NAMES_ROOT, PropertyById, SYSTEM_PROPERTY_KEYS,
    created_from_js_clock, derived_property_id, is_property_id, trim_property_name,
};
pub use property_schema::PROPERTY_SCHEMA_ROOT;
pub use recurring::{
    RECURRING_COMPLETION_BLOCK_TYPE, RECURRING_TASK_BLOCK_TYPE, RecurringCompletion,
    resolve_recurring_completions,
};
pub use registers::{
    COMMENTERS_ROOT, MAX_REFERENCES, MENTIONS_ROOT, REFERENCES_ROOT, ReferenceNeed,
};
pub use search_text::{
    MAX_SEARCH_CHUNK_BYTES, MAX_SEARCH_TEXT_BYTES, SearchTextDelta, SearchTextUpdate,
};
pub use shape::{
    CrdtSnapshot, ObjectShape, PAGE_KEYS_BY_NAME, PROPERTIES_ROOT, PROPERTIES_SECTION,
    SECTIONS_ROOT, SHAPE_ROOT, STRUCTURAL_PROPERTY_KEYS, SectionType, SetSection, ViewSection,
    crdt_properties,
};
#[cfg(feature = "server")]
pub use sync::{ClientUpdate, decode_state_vector, decode_update};
pub use sync::{MAX_ROOTS, update_hash_id, update_id};
pub use traces::{
    AUTOMATION_TRACES_ROOT, MAX_AUTOMATION_TRACE_ENTRY_BYTES, PreparedAutomationTrace,
    generate_trace_run_id,
};
pub use triggers::TriggerCapableBlock;
pub use update_skim::skim_property_schema_versions;

use automations::{EntriesView, Tracked, value_before};
use blocks::split_field_key;
#[cfg(test)]
pub(crate) use sync::EMPTY_UPDATE;
pub(crate) use sync::UpdateRecorder;
use sync::decode_stored;
const MENTION_NODE: &str = "mention";
const MENTION_USER_ATTR: &str = "user";
pub const LABELS_ROOT: &str = "text:labels";
pub const BODY_ROOT: &str = "text:body";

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
    #[error("update depends on changes the document does not have")]
    MissingPredecessors,
    #[error("invalid CRDT snapshot: {0}")]
    InvalidSnapshot(String),
    #[error("failed to serialize CRDT data: {0}")]
    Serialization(String),
    #[error("invalid automation: {0}")]
    InvalidAutomation(String),
    #[error("property name '{0}' is reserved")]
    ReservedPropertyName(String),
    #[error("a property named '{0}' already exists")]
    PropertyNameTaken(String),
    #[error("no property has the id '{0}'")]
    UnknownProperty(String),
    #[error("the page's property '{0}' is written by its id, not its name")]
    PropertyById(String),
    #[error("'{0}' is no page id")]
    InvalidPageId(String),
    #[error("no free property id could be drawn")]
    NoPropertyId,
    #[error("property schema violation: {0}")]
    SchemaViolation(String),
}

#[derive(Default)]
pub(crate) struct StructureDirty {
    roots: u16,
    pub(crate) fields_updated: Vec<String>,
    pub(crate) fields_inserted: Vec<String>,
    pub(crate) automations_touched: Vec<String>,
    pub(crate) traces_touched: Vec<String>,
}

impl StructureDirty {
    pub(crate) const SHAPE: u16 = 1 << 0;
    pub(crate) const SECTIONS: u16 = 1 << 1;
    pub(crate) const PROPERTIES: u16 = 1 << 2;
    pub(crate) const PROPERTY_SCHEMA: u16 = 1 << 3;
    pub(crate) const PAGE_BLOCKS: u16 = 1 << 4;
    pub(crate) const PAGE_BLOCK_ORDER: u16 = 1 << 5;
    pub(crate) const BLOCK_PARENTS: u16 = 1 << 6;
    pub(crate) const FIELDS_FULL: u16 = 1 << 7;
    pub(crate) const AUTOMATIONS_FULL: u16 = 1 << 8;
    pub(crate) const AUTOMATION_TRACES_FULL: u16 = 1 << 9;
    pub(crate) const REFERENCES: u16 = 1 << 10;
    pub(crate) const MENTIONS: u16 = 1 << 11;
    pub(crate) const COMMENTERS: u16 = 1 << 12;

    pub(crate) fn mark(&mut self, bit: u16) {
        self.roots |= bit;
    }

    pub(crate) fn has(&self, bit: u16) -> bool {
        self.roots & bit != 0
    }

    pub(crate) fn clear(&mut self) {
        self.roots = 0;
        self.fields_updated.clear();
        self.fields_inserted.clear();
        self.automations_touched.clear();
        self.traces_touched.clear();
    }
}

pub struct CrdtDocument {
    doc: Doc,
    shape: MapRef,
    sections: MapRef,
    properties: MapRef,
    property_names: MapRef,
    property_schema: MapRef,
    property_schema_context: Option<(String, u64)>,
    page_blocks: MapRef,
    page_block_order: ArrayRef,
    block_parents: MapRef,
    fields: MapRef,
    references: MapRef,
    #[cfg(feature = "server")]
    references_changed: Arc<AtomicBool>,
    mentions: MapRef,
    mentions_changed: Arc<AtomicBool>,
    commenters: MapRef,
    commenters_changed: Arc<AtomicBool>,
    automations: MapRef,
    block_dependent_plugin_trigger_cache: Arc<AtomicU8>,
    #[cfg(feature = "server")]
    automations_changed: Arc<AtomicBool>,
    #[cfg(feature = "server")]
    page_blocks_changed: Arc<AtomicBool>,
    #[cfg(feature = "server")]
    notifications_dirty: Arc<Mutex<NotificationDirty>>,
    automation_traces: MapRef,
    traces_changed: Arc<AtomicBool>,
    tracked: Arc<Mutex<Tracked>>,
    local_changes: LocalChanges,
    automation_page: Option<String>,
    automation_actor: Option<String>,
    automation_labels: BTreeMap<String, String>,
    automation_users: BTreeMap<String, String>,
    automation_groups: BTreeMap<String, Vec<String>>,
    document_writers: Option<Vec<String>>,
    entries_view: Option<EntriesView>,
    structure_changed: Arc<AtomicBool>,
    automation_storage_changed: Arc<AtomicBool>,
    track_structure_dirty: Arc<AtomicBool>,
    structure_dirty: Arc<Mutex<StructureDirty>>,
    shape_cache: Mutex<Option<Arc<ObjectShape>>>,
    shape_stale: Arc<AtomicBool>,
    properties_changed: Arc<AtomicBool>,
    search_dirty: Arc<Mutex<search_text::SearchTextDirty>>,
    search_chunks: Mutex<Option<BTreeMap<String, String>>>,
    triggers_dirty: Arc<Mutex<triggers::TriggerDirty>>,
    #[cfg(feature = "server")]
    section_changes: Arc<Mutex<BTreeSet<String>>>,
    update_recorder: Option<UpdateRecorder>,
    #[cfg(feature = "server")]
    edit_recorder: Option<UpdateRecorder>,
    page: Option<String>,
    property_view: Option<serde_json::Map<String, Value>>,
    label_view: Option<std::collections::HashMap<String, String>>,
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
    #[must_use]
    pub fn yrs_doc(&self) -> &Doc {
        &self.doc
    }
    #[cfg(test)]
    pub fn with_client_id(client: u64) -> Self {
        Self::with_doc(Doc::with_client_id(client))
    }

    fn with_doc(doc: Doc) -> Self {
        let shape = doc.get_or_insert_map(SHAPE_ROOT);
        let sections = doc.get_or_insert_map(SECTIONS_ROOT);
        let properties = doc.get_or_insert_map(PROPERTIES_ROOT);
        let property_names = doc.get_or_insert_map(PROPERTY_NAMES_ROOT);
        let property_schema = doc.get_or_insert_map(PROPERTY_SCHEMA_ROOT);
        let page_blocks = doc.get_or_insert_map(PAGE_BLOCKS_ROOT);
        let page_block_order = doc.get_or_insert_array(PAGE_BLOCK_ORDER_ROOT);
        let block_parents = doc.get_or_insert_map(BLOCK_PARENTS_ROOT);
        let fields = doc.get_or_insert_map(FIELDS_ROOT);
        let references = doc.get_or_insert_map(REFERENCES_ROOT);
        #[cfg(feature = "server")]
        let references_changed = Arc::new(AtomicBool::new(false));
        #[cfg(feature = "server")]
        {
            let observed_references = references_changed.clone();
            references.observe_deep("references_changed", move |_txn, _events| {
                observed_references.store(true, Ordering::Relaxed);
            });
        }
        let mentions = doc.get_or_insert_map(MENTIONS_ROOT);
        let mentions_changed = Arc::new(AtomicBool::new(false));
        {
            let observed_mentions = mentions_changed.clone();
            mentions.observe_deep("mentions_changed", move |_txn, _events| {
                observed_mentions.store(true, Ordering::Relaxed);
            });
        }
        let commenters = doc.get_or_insert_map(COMMENTERS_ROOT);
        let commenters_changed = Arc::new(AtomicBool::new(false));
        {
            let observed_commenters = commenters_changed.clone();
            commenters.observe_deep("commenters_changed", move |_txn, _events| {
                observed_commenters.store(true, Ordering::Relaxed);
            });
        }
        let automations = doc.get_or_insert_map(AUTOMATIONS_ROOT);
        let block_dependent_plugin_trigger_cache =
            Arc::new(AtomicU8::new(automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN));
        {
            let observed_block_plugin_trigger = block_dependent_plugin_trigger_cache.clone();
            automations.observe_deep(
                "block_dependent_plugin_trigger_cache",
                move |_txn, _events| {
                    observed_block_plugin_trigger
                        .store(automations::BLOCK_PLUGIN_TRIGGER_UNKNOWN, Ordering::Relaxed);
                },
            );
        }
        #[cfg(feature = "server")]
        let automations_changed = Arc::new(AtomicBool::new(false));
        #[cfg(feature = "server")]
        {
            let observed_automations = automations_changed.clone();
            automations.observe_deep("automations_changed", move |_txn, _events| {
                observed_automations.store(true, Ordering::Relaxed);
            });
        }
        #[cfg(feature = "server")]
        let page_blocks_changed = Arc::new(AtomicBool::new(false));
        #[cfg(feature = "server")]
        {
            let observed_page_blocks = page_blocks_changed.clone();
            page_blocks.observe_deep("page_blocks_changed", move |_txn, _events| {
                observed_page_blocks.store(true, Ordering::Relaxed);
            });
            let observed_block_order = page_blocks_changed.clone();
            page_block_order.observe_deep("page_block_order_changed", move |_txn, _events| {
                observed_block_order.store(true, Ordering::Relaxed);
            });
            let observed_block_parents = page_blocks_changed.clone();
            block_parents.observe_deep("block_parents_changed", move |_txn, _events| {
                observed_block_parents.store(true, Ordering::Relaxed);
            });
            let observed_fields = page_blocks_changed.clone();
            fields.observe_deep("fields_changed", move |_txn, _events| {
                observed_fields.store(true, Ordering::Relaxed);
            });
            let observed_labels = page_blocks_changed.clone();
            doc.get_or_insert_xml_fragment(LABELS_ROOT).observe_deep(
                "labels_page_blocks_changed",
                move |_txn, _events| {
                    observed_labels.store(true, Ordering::Relaxed);
                },
            );
        }
        #[cfg(feature = "server")]
        let notifications_dirty = Arc::new(Mutex::new(NotificationDirty::default()));
        #[cfg(feature = "server")]
        {
            fn block_type_of_out(out: &yrs::Out) -> Result<&str, ()> {
                match out {
                    yrs::Out::Any(Any::Map(entries)) => match entries.get("type") {
                        Some(Any::String(kind)) => Ok(kind.as_ref()),
                        _ => Ok(""),
                    },
                    _ => Err(()),
                }
            }
            fn out_has_user(out: &yrs::Out) -> bool {
                !matches!(out, yrs::Out::Any(any) if !notifications::any_has_user(any))
            }
            fn has_comment_blocks(blocks: &MapRef, txn: &yrs::TransactionMut<'_>) -> bool {
                yrs::Map::iter(blocks, txn).any(|(_, stored)| {
                    matches!(
                        CrdtDocument::stored_block_type(&stored),
                        "comments" | "comment"
                    )
                })
            }

            let observed = notifications_dirty.clone();
            doc.get_or_insert_xml_fragment(BODY_ROOT).observe_deep(
                "notifications_body",
                move |_txn, _events| {
                    lock(&observed).mark(NotificationDirty::BODY);
                },
            );

            let observed = notifications_dirty.clone();
            doc.get_or_insert_xml_fragment(LABELS_ROOT).observe_deep(
                "notifications_labels",
                move |_txn, _events| {
                    lock(&observed).mark(NotificationDirty::LABELS);
                },
            );

            for (root, key) in [
                (&properties, "notifications_properties"),
                (&property_names, "notifications_property_names"),
            ] {
                let observed = notifications_dirty.clone();
                root.observe_deep(key, move |_txn, _events| {
                    lock(&observed).mark(NotificationDirty::PROPERTIES);
                });
            }

            let observed = notifications_dirty.clone();
            let blocks_ref = page_blocks.clone();
            page_blocks.observe_deep("notifications_page_blocks", move |txn, events| {
                let mut dirty = lock(&observed);
                let mut check_comments = false;
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        dirty.mark(NotificationDirty::COMMENTS | NotificationDirty::FIELDS_ALL);
                        return;
                    };
                    if !ev.path().is_empty() {
                        dirty.mark(NotificationDirty::COMMENTS | NotificationDirty::FIELDS_ALL);
                        return;
                    }
                    for change in ev.keys(txn).values() {
                        let (old_type, new_type) = match change {
                            yrs::types::EntryChange::Inserted(new) => {
                                (None, Some(block_type_of_out(new)))
                            }
                            yrs::types::EntryChange::Updated(old, new) => {
                                (Some(block_type_of_out(old)), Some(block_type_of_out(new)))
                            }
                            yrs::types::EntryChange::Removed(old) => {
                                (Some(block_type_of_out(old)), None)
                            }
                        };
                        let is_comment = |kind: Option<Result<&str, ()>>| {
                            matches!(kind, Some(Ok("comment" | "comments") | Err(())))
                        };
                        if is_comment(old_type) || is_comment(new_type) {
                            dirty.mark(NotificationDirty::COMMENTS);
                        }
                        if old_type != new_type {
                            dirty.mark(NotificationDirty::FIELDS_ALL);
                            check_comments = true;
                        }
                    }
                }
                if check_comments && has_comment_blocks(&blocks_ref, txn) {
                    dirty.mark(NotificationDirty::COMMENTS);
                }
            });

            let observed = notifications_dirty.clone();
            let blocks_ref = page_blocks.clone();
            page_block_order.observe_deep("notifications_order", move |txn, _events| {
                if has_comment_blocks(&blocks_ref, txn) {
                    lock(&observed).mark(NotificationDirty::COMMENTS);
                }
            });

            let observed = notifications_dirty.clone();
            let blocks_ref = page_blocks.clone();
            block_parents.observe_deep("notifications_parents", move |txn, _events| {
                if has_comment_blocks(&blocks_ref, txn) {
                    lock(&observed).mark(NotificationDirty::COMMENTS);
                }
            });

            let observed = notifications_dirty.clone();
            let blocks_ref = page_blocks.clone();
            fields.observe_deep("notifications_fields", move |txn, events| {
                let mut dirty = lock(&observed);
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        dirty.mark(NotificationDirty::COMMENTS | NotificationDirty::FIELDS_ALL);
                        return;
                    };
                    if !ev.path().is_empty() {
                        dirty.mark(NotificationDirty::COMMENTS | NotificationDirty::FIELDS_ALL);
                        return;
                    }
                    for (key, change) in ev.keys(txn) {
                        let Some((block_id, field_name)) = split_field_key(key) else {
                            continue;
                        };
                        if let Some(stored) = yrs::Map::get(&blocks_ref, txn, block_id) {
                            match Self::stored_block_type(&stored) {
                                "comment" => {
                                    if matches!(
                                        field_name,
                                        "author" | "body" | "createdAt" | "replyTo"
                                    ) {
                                        dirty.mark(NotificationDirty::COMMENTS);
                                    }
                                    continue;
                                }
                                "recurring_task" => continue,
                                _ => {}
                            }
                        }
                        let touches_user = match change {
                            yrs::types::EntryChange::Inserted(new) => out_has_user(new),
                            yrs::types::EntryChange::Updated(old, new) => {
                                out_has_user(old) || out_has_user(new)
                            }
                            yrs::types::EntryChange::Removed(old) => out_has_user(old),
                        };
                        if touches_user {
                            dirty.mark(NotificationDirty::FIELDS_ALL);
                        } else {
                            dirty.mark_field_block(block_id);
                        }
                    }
                }
            });
        }
        let automation_traces = doc.get_or_insert_map(AUTOMATION_TRACES_ROOT);
        let traces_changed = Arc::new(AtomicBool::new(false));
        {
            let observed_traces = traces_changed.clone();
            automation_traces.observe_deep("traces_changed", move |_txn, _events| {
                observed_traces.store(true, Ordering::Relaxed);
            });
        }
        let structure_changed = Arc::new(AtomicBool::new(false));
        let automation_storage_changed = Arc::new(AtomicBool::new(false));
        let track_structure_dirty = Arc::new(AtomicBool::new(false));
        let structure_dirty = Arc::new(Mutex::new(StructureDirty::default()));
        {
            let observed_storage = automation_storage_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            automations.observe_deep("automations_structure", move |txn, events| {
                if !tracking.load(Ordering::Relaxed) {
                    return;
                }
                let mut dirty = lock(&dirty);
                if dirty.has(StructureDirty::AUTOMATIONS_FULL) {
                    observed_storage.store(true, Ordering::Relaxed);
                    return;
                }
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        dirty.mark(StructureDirty::AUTOMATIONS_FULL);
                        observed_storage.store(true, Ordering::Relaxed);
                        return;
                    };
                    if !ev.path().is_empty() {
                        dirty.mark(StructureDirty::AUTOMATIONS_FULL);
                        observed_storage.store(true, Ordering::Relaxed);
                        return;
                    }
                    for (key, change) in ev.keys(txn) {
                        if matches!(
                            change,
                            yrs::types::EntryChange::Inserted(_)
                                | yrs::types::EntryChange::Updated(_, _)
                        ) {
                            dirty.automations_touched.push(key.to_string());
                            observed_storage.store(true, Ordering::Relaxed);
                        }
                    }
                }
            });
        }
        {
            let observed_storage = automation_storage_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            automation_traces.observe_deep("automation_traces_structure", move |txn, events| {
                if !tracking.load(Ordering::Relaxed) {
                    return;
                }
                let mut dirty = lock(&dirty);
                if dirty.has(StructureDirty::AUTOMATION_TRACES_FULL) {
                    observed_storage.store(true, Ordering::Relaxed);
                    return;
                }
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        dirty.mark(StructureDirty::AUTOMATION_TRACES_FULL);
                        observed_storage.store(true, Ordering::Relaxed);
                        return;
                    };
                    if !ev.path().is_empty() {
                        dirty.mark(StructureDirty::AUTOMATION_TRACES_FULL);
                        observed_storage.store(true, Ordering::Relaxed);
                        return;
                    }
                    for (key, change) in ev.keys(txn) {
                        if matches!(
                            change,
                            yrs::types::EntryChange::Inserted(_)
                                | yrs::types::EntryChange::Updated(_, _)
                        ) {
                            dirty.traces_touched.push(key.to_string());
                            observed_storage.store(true, Ordering::Relaxed);
                        }
                    }
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            shape.observe_deep("shape_changes", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
                if tracking.load(Ordering::Relaxed) {
                    lock(&dirty).mark(StructureDirty::SHAPE);
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            sections.observe_deep("section_structure", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
                if tracking.load(Ordering::Relaxed) {
                    lock(&dirty).mark(StructureDirty::SECTIONS);
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            properties.observe_deep("property_structure", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
                if tracking.load(Ordering::Relaxed) {
                    lock(&dirty).mark(StructureDirty::PROPERTIES);
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            property_names.observe_deep("property_names_structure", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            property_schema.observe_deep("property_schema_structure", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
                if tracking.load(Ordering::Relaxed) {
                    lock(&dirty).mark(StructureDirty::PROPERTY_SCHEMA);
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            block_parents.observe_deep("block_parents_structure", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
                if tracking.load(Ordering::Relaxed) {
                    lock(&dirty).mark(StructureDirty::BLOCK_PARENTS);
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            fields.observe_deep("fields_structure", move |txn, events| {
                observed_structure.store(true, Ordering::Relaxed);
                if !tracking.load(Ordering::Relaxed) {
                    return;
                }
                let mut dirty = lock(&dirty);
                if dirty.has(StructureDirty::FIELDS_FULL) {
                    return;
                }
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        dirty.mark(StructureDirty::FIELDS_FULL);
                        return;
                    };
                    if !ev.path().is_empty() {
                        dirty.mark(StructureDirty::FIELDS_FULL);
                        return;
                    }
                    for (key, change) in ev.keys(txn) {
                        match change {
                            yrs::types::EntryChange::Inserted(_) => {
                                dirty.fields_inserted.push(key.to_string());
                            }
                            yrs::types::EntryChange::Updated(_, _) => {
                                dirty.fields_updated.push(key.to_string());
                            }
                            yrs::types::EntryChange::Removed(_) => {}
                        }
                    }
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            page_blocks.observe_deep("page_blocks_structure", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
                if tracking.load(Ordering::Relaxed) {
                    lock(&dirty).mark(StructureDirty::PAGE_BLOCKS);
                }
            });
        }
        {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            page_block_order.observe_deep("page_block_order_structure", move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
                if tracking.load(Ordering::Relaxed) {
                    lock(&dirty).mark(StructureDirty::PAGE_BLOCK_ORDER);
                }
            });
        }
        for (root, key, bit) in [
            (
                &references,
                "references_structure",
                StructureDirty::REFERENCES,
            ),
            (&mentions, "mentions_structure", StructureDirty::MENTIONS),
            (
                &commenters,
                "commenters_structure",
                StructureDirty::COMMENTERS,
            ),
        ] {
            let observed_structure = structure_changed.clone();
            let tracking = track_structure_dirty.clone();
            let dirty = structure_dirty.clone();
            root.observe_deep(key, move |_txn, _events| {
                if tracking.load(Ordering::Relaxed) {
                    observed_structure.store(true, Ordering::Relaxed);
                    lock(&dirty).mark(bit);
                }
            });
        }
        let shape_stale = Arc::new(AtomicBool::new(true));
        let observed_shape = shape_stale.clone();
        shape.observe_deep("shape_cache", move |_txn, _events| {
            observed_shape.store(true, Ordering::Relaxed);
        });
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
        let observed = tracked.clone();
        page_blocks.observe_deep("tracked_blocks", move |txn, events| {
            let mut tracked = lock(&observed);
            tracked.moved = true;
            for event in events.iter() {
                let Event::Map(event) = event else {
                    continue;
                };
                if !event.path().is_empty() {
                    continue;
                }
                for (block_id, change) in event.keys(txn) {
                    let before = value_before(change);
                    let after = match change {
                        yrs::types::EntryChange::Inserted(yrs::Out::Any(value))
                        | yrs::types::EntryChange::Updated(_, yrs::Out::Any(value)) => {
                            any_to_json(value.clone()).ok()
                        }
                        _ => None,
                    };
                    let is_poll = |v: Option<&Value>| {
                        v.and_then(|val| val.get("type")).and_then(Value::as_str) == Some("poll")
                    };
                    if is_poll(before.as_ref()) || is_poll(after.as_ref()) {
                        tracked.blocks.entry(block_id.to_string()).or_insert(before);
                    }
                }
            }
        });
        let observed = tracked.clone();
        block_parents.observe_deep("tracked_parents", move |_txn, _events| {
            lock(&observed).moved = true;
        });
        let observed = tracked.clone();
        page_block_order.observe_deep("tracked_order", move |_txn, _events| {
            lock(&observed).moved = true;
        });
        let observed = tracked.clone();
        property_names.observe_deep("tracked_property_names", move |_txn, _events| {
            lock(&observed).renamed = true;
        });
        let observed = tracked.clone();
        doc.get_or_insert_xml_fragment(LABELS_ROOT).observe_deep(
            "tracked_labels",
            move |_txn, _events| {
                lock(&observed).labels = true;
            },
        );
        #[cfg(feature = "server")]
        let section_changes = Arc::new(Mutex::new(BTreeSet::new()));
        #[cfg(feature = "server")]
        let observed_section_changes = section_changes.clone();
        #[cfg(feature = "server")]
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
        let search_dirty = Arc::new(Mutex::new(search_text::SearchTextDirty::default()));
        {
            let observed_search = search_dirty.clone();
            page_blocks.observe_deep("search_page_blocks", move |txn, events| {
                let mut dirty = lock(&observed_search);
                for event in events.iter() {
                    if let Event::Map(ev) = event
                        && ev.path().is_empty()
                    {
                        dirty
                            .blocks
                            .extend(ev.keys(txn).keys().map(ToString::to_string));
                    } else {
                        dirty.mark_block_order();
                    }
                }
            });
        }
        {
            let observed_search = search_dirty.clone();
            fields.observe_deep("search_fields", move |txn, events| {
                let mut dirty = lock(&observed_search);
                for event in events.iter() {
                    if let Event::Map(ev) = event
                        && ev.path().is_empty()
                    {
                        for key in ev.keys(txn).keys() {
                            if let Some((block_id, _)) = split_field_key(key) {
                                dirty.blocks.insert(block_id.to_owned());
                            }
                        }
                    } else {
                        dirty.mark_full();
                    }
                }
            });
        }
        {
            let observed_search = search_dirty.clone();
            page_block_order.observe_deep("search_page_block_order", move |_txn, _events| {
                lock(&observed_search).mark_block_order();
            });
        }
        {
            let observed_search = search_dirty.clone();
            sections.observe_deep("search_sections", move |txn, events| {
                let mut dirty = lock(&observed_search);
                for event in events.iter() {
                    if let Event::Map(ev) = event
                        && ev.path().is_empty()
                    {
                        dirty
                            .sections
                            .extend(ev.keys(txn).keys().map(ToString::to_string));
                    } else {
                        dirty.mark_full();
                    }
                }
            });
        }
        for (root, key) in [
            (&properties, "search_properties"),
            (&property_names, "search_property_names"),
        ] {
            let observed_search = search_dirty.clone();
            root.observe_deep(key, move |_txn, _events| {
                lock(&observed_search).mark_props();
            });
        }
        {
            let observed_search = search_dirty.clone();
            doc.get_or_insert_xml_fragment(LABELS_ROOT).observe_deep(
                "search_labels",
                move |txn, events| {
                    let mut dirty = lock(&observed_search);
                    for event in events.iter() {
                        search_text::observe_label_event(&mut dirty, txn, event);
                    }
                },
            );
        }
        {
            let observed_search = search_dirty.clone();
            doc.get_or_insert_xml_fragment(BODY_ROOT).observe_deep(
                "search_body",
                move |_txn, events| {
                    let mut dirty = lock(&observed_search);
                    for event in events.iter() {
                        search_text::observe_body_event(&mut dirty, event);
                    }
                },
            );
        }
        let triggers_dirty = Arc::new(Mutex::new(triggers::TriggerDirty::default()));
        {
            let observed_triggers = triggers_dirty.clone();
            page_blocks.observe_deep("triggers_page_blocks", move |txn, events| {
                let registry = planrs_automation::TriggerRegistry::global();
                let mut dirty = lock(&observed_triggers);
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        continue;
                    };
                    if !ev.path().is_empty() {
                        dirty.mark_blocks();
                        continue;
                    }
                    for change in ev.keys(txn).values() {
                        let before = value_before(change);
                        let after = match change {
                            yrs::types::EntryChange::Inserted(yrs::Out::Any(value))
                            | yrs::types::EntryChange::Updated(_, yrs::Out::Any(value)) => {
                                any_to_json(value.clone()).ok()
                            }
                            _ => None,
                        };
                        let relevant = triggers::block_type_from_json(before.as_ref())
                            .is_some_and(|kind| registry.is_trigger_relevant_block_type(kind))
                            || triggers::block_type_from_json(after.as_ref())
                                .is_some_and(|kind| registry.is_trigger_relevant_block_type(kind));
                        if relevant {
                            dirty.mark_blocks();
                        }
                    }
                }
            });
        }
        {
            let observed_triggers = triggers_dirty.clone();
            let blocks_ref = page_blocks.clone();
            fields.observe_deep("triggers_fields", move |txn, events| {
                let registry = planrs_automation::TriggerRegistry::global();
                let mut dirty = lock(&observed_triggers);
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        continue;
                    };
                    if !ev.path().is_empty() {
                        dirty.mark_blocks();
                        continue;
                    }
                    for key in ev.keys(txn).keys() {
                        if let Some((block_id, _)) = split_field_key(key)
                            && let Some(yrs::Out::Any(raw)) =
                                yrs::Map::get(&blocks_ref, txn, block_id)
                            && triggers::block_type_from_any(&raw)
                                .is_some_and(|kind| registry.is_trigger_relevant_block_type(kind))
                        {
                            dirty.mark_blocks();
                        }
                    }
                }
            });
        }
        {
            let observed_triggers = triggers_dirty.clone();
            let blocks_ref = page_blocks.clone();
            block_parents.observe_deep("triggers_parents", move |txn, events| {
                let registry = planrs_automation::TriggerRegistry::global();
                let mut dirty = lock(&observed_triggers);
                for event in events.iter() {
                    let Event::Map(ev) = event else {
                        continue;
                    };
                    for block_id in ev.keys(txn).keys() {
                        let relevant = match yrs::Map::get(&blocks_ref, txn, block_id) {
                            Some(yrs::Out::Any(raw)) => triggers::block_type_from_any(&raw)
                                .is_some_and(|kind| registry.is_trigger_relevant_block_type(kind)),
                            None => true,
                            _ => false,
                        };
                        if relevant {
                            dirty.mark_blocks();
                        }
                    }
                }
            });
        }
        {
            let observed_triggers = triggers_dirty.clone();
            let blocks_ref = page_blocks.clone();
            page_block_order.observe_deep("triggers_order", move |txn, _events| {
                let registry = planrs_automation::TriggerRegistry::global();
                for (_, value) in yrs::Map::iter(&blocks_ref, txn) {
                    if let yrs::Out::Any(raw) = value
                        && triggers::block_type_from_any(&raw)
                            .is_some_and(|kind| registry.is_trigger_relevant_block_type(kind))
                    {
                        lock(&observed_triggers).mark_blocks();
                        break;
                    }
                }
            });
        }
        for (root, key) in [
            (&properties, "triggers_properties"),
            (&property_names, "triggers_property_names"),
        ] {
            let observed_triggers = triggers_dirty.clone();
            root.observe_deep(key, move |_txn, _events| {
                lock(&observed_triggers).mark_properties();
            });
        }
        let properties_changed = Arc::new(AtomicBool::new(false));
        for (root, key) in [
            (&properties, "property_changes"),
            (&property_names, "property_name_changes"),
        ] {
            let observed_properties = properties_changed.clone();
            #[cfg(feature = "server")]
            let observed_property_changes = section_changes.clone();
            root.observe_deep(key, move |_txn, events| {
                observed_properties.store(true, Ordering::Relaxed);
                #[cfg(feature = "server")]
                if events.iter().any(|event| matches!(event, Event::Map(_))) {
                    lock(&observed_property_changes).insert(PROPERTIES_SECTION.to_string());
                }
                #[cfg(not(feature = "server"))]
                let _ = events;
            });
        }
        Self {
            automation_page: None,
            automation_actor: None,
            automation_labels: BTreeMap::new(),
            automation_users: BTreeMap::new(),
            automation_groups: BTreeMap::new(),
            document_writers: None,
            doc,
            shape,
            sections,
            properties,
            property_names,
            property_schema,
            property_schema_context: None,
            page_blocks,
            page_block_order,
            block_parents,
            fields,
            references,
            #[cfg(feature = "server")]
            references_changed,
            mentions,
            mentions_changed,
            commenters,
            commenters_changed,
            automations,
            block_dependent_plugin_trigger_cache,
            #[cfg(feature = "server")]
            automations_changed,
            #[cfg(feature = "server")]
            page_blocks_changed,
            #[cfg(feature = "server")]
            notifications_dirty,
            automation_traces,
            traces_changed,
            tracked,
            local_changes: LocalChanges::default(),
            entries_view: None,
            structure_changed,
            automation_storage_changed,
            track_structure_dirty,
            structure_dirty,
            shape_cache: Mutex::new(None),
            shape_stale,
            properties_changed,
            search_dirty,
            search_chunks: Mutex::new(None),
            triggers_dirty,
            #[cfg(feature = "server")]
            section_changes,
            update_recorder: None,
            #[cfg(feature = "server")]
            edit_recorder: None,
            page: None,
            property_view: None,
            label_view: None,
        }
    }
    pub fn rebuild(state: &[u8]) -> Self {
        Self::rebuild_with_doc(Doc::new(), state)
    }
    pub(crate) fn rebuild_with_client_id(state: &[u8], client_id: u64) -> Self {
        Self::rebuild_with_doc(Doc::with_client_id(client_id), state)
    }

    fn rebuild_with_doc(doc: Doc, state: &[u8]) -> Self {
        let applied = decode_stored(state).and_then(|update| {
            doc.transact_mut()
                .apply_update(update)
                .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
        });
        #[cfg(feature = "server")]
        if let Err(error) = applied {
            tracing::error!(%error, "could not rebuild a document from its own state");
        }
        #[cfg(not(feature = "server"))]
        let _ = applied;
        Self::with_doc(doc)
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(
            name = "crdt.restore",
            skip_all,
            fields(snapshot_bytes = snapshot.len(), updates = updates.len())
        )
    )]
    pub fn restore(snapshot: &[u8], updates: &[Vec<u8>]) -> Result<Self, CrdtError> {
        let doc = Doc::new();
        {
            let mut txn = doc.transact_mut();
            for bytes in std::iter::once(snapshot).chain(updates.iter().map(Vec::as_slice)) {
                if bytes.is_empty() {
                    continue;
                }
                txn.apply_update(decode_stored(bytes)?)
                    .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
            }
        }
        if doc.transact().has_missing_updates() {
            let pruned = doc.transact_mut().prune_pending();
            #[cfg(feature = "server")]
            tracing::warn!(
                parked_from = ?pruned.map(|update| update.state_vector_lower()),
                "restored document held updates with missing predecessors; dropped them"
            );
            #[cfg(not(feature = "server"))]
            let _ = pruned;
        }
        let document = Self::with_doc(doc);
        document.validate()?;
        Ok(document)
    }

    pub fn restore_content_from(&mut self, snapshot: &[u8]) -> Result<(), CrdtError> {
        use std::collections::BTreeSet;
        use yrs::{Array as _, Map as _, Out, ReadTxn as _};

        let target = Self::restore(snapshot, &[])?;
        let mut root_names = BTreeSet::new();
        {
            let txn = self.doc.transact();
            for (name, _) in txn.root_refs() {
                root_names.insert(name.to_owned());
            }
        }
        {
            let txn = target.doc.transact();
            for (name, _) in txn.root_refs() {
                root_names.insert(name.to_owned());
            }
        }
        let target_txn = target.doc.transact();
        for name in root_names {
            if name == SHAPE_ROOT || name == AUTOMATION_TRACES_ROOT {
                continue;
            }
            if name.starts_with(update_skim::MAP_ROOT_PREFIX) {
                let target_entries: Vec<(String, Any)> =
                    target_txn.get_map(name.as_str()).map_or_default(|map| {
                        map.iter(&target_txn)
                            .filter_map(|(key, value)| match value {
                                Out::Any(any) => Some((key.to_owned(), any)),
                                _ => None,
                            })
                            .collect()
                    });
                let target_keys: BTreeSet<&str> =
                    target_entries.iter().map(|(key, _)| key.as_str()).collect();
                let map = self.doc.get_or_insert_map(name.as_str());
                let mut txn = self.doc.transact_mut();
                let stale_keys: Vec<String> = map
                    .keys(&txn)
                    .filter(|key| !target_keys.contains(*key))
                    .map(str::to_owned)
                    .collect();
                for key in stale_keys {
                    map.remove(&mut txn, key.as_str());
                }
                for (key, any) in target_entries {
                    map.try_update(&mut txn, key, any);
                }
            } else if name.starts_with(update_skim::LIST_ROOT_PREFIX) {
                let target_items: Vec<Any> =
                    target_txn.get_array(name.as_str()).map_or_default(|list| {
                        list.iter(&target_txn)
                            .filter_map(|value| match value {
                                Out::Any(any) => Some(any),
                                _ => None,
                            })
                            .collect()
                    });
                let list = self.doc.get_or_insert_array(name.as_str());
                let mut txn = self.doc.transact_mut();
                let current_items: Vec<Any> = list
                    .iter(&txn)
                    .filter_map(|value| match value {
                        Out::Any(any) => Some(any),
                        _ => None,
                    })
                    .collect();
                if current_items != target_items {
                    let len = list.len(&txn);
                    if len > 0 {
                        list.remove_range(&mut txn, 0, len);
                    }
                    if !target_items.is_empty() {
                        list.insert_range(&mut txn, 0, target_items);
                    }
                }
            } else if name.starts_with(update_skim::TEXT_ROOT_PREFIX) {
                let fragment = self.doc.get_or_insert_xml_fragment(name.as_str());
                let target_fragment = target_txn.get_xml_fragment(name.as_str());
                let mut txn = self.doc.transact_mut();
                if name == LABELS_ROOT {
                    sync_labels_fragment(
                        &target_txn,
                        target_fragment.as_ref(),
                        &mut txn,
                        &fragment,
                    );
                } else {
                    sync_xml_fragment(&target_txn, target_fragment.as_ref(), &mut txn, &fragment);
                }
            }
        }
        drop(target_txn);
        lock(&self.search_dirty).mark_full();
        lock(&self.triggers_dirty).mark_blocks();
        #[cfg(feature = "server")]
        lock(&self.notifications_dirty).mark_all();
        self.validate()?;
        Ok(())
    }
}

fn xml_text_chunks<T: ReadTxn>(
    txn: &T,
    text: &yrs::XmlTextRef,
) -> Vec<(yrs::Out, Option<Box<yrs::types::Attrs>>)> {
    use yrs::Text as _;
    text.diff(txn, yrs::types::text::YChange::identity)
        .into_iter()
        .map(|chunk| (chunk.insert, chunk.attributes))
        .collect()
}

fn xml_attrs_eq<T1: ReadTxn, T2: ReadTxn>(
    a_txn: &T1,
    a: &yrs::XmlElementRef,
    b_txn: &T2,
    b: &yrs::XmlElementRef,
) -> bool {
    use yrs::Xml as _;
    let a_attrs: BTreeMap<String, Any> = a
        .attributes(a_txn)
        .filter_map(|(key, value)| match value {
            yrs::Out::Any(any) => Some((key.to_owned(), any)),
            _ => None,
        })
        .collect();
    let b_attrs: BTreeMap<String, Any> = b
        .attributes(b_txn)
        .filter_map(|(key, value)| match value {
            yrs::Out::Any(any) => Some((key.to_owned(), any)),
            _ => None,
        })
        .collect();
    a_attrs == b_attrs
}

fn xml_out_eq<T1: ReadTxn, T2: ReadTxn>(
    a_txn: &T1,
    a: &yrs::Out,
    b_txn: &T2,
    b: &yrs::Out,
) -> bool {
    match (a, b) {
        (yrs::Out::YXmlElement(a_el), yrs::Out::YXmlElement(b_el)) => {
            a_el.tag().as_ref() == b_el.tag().as_ref()
                && xml_attrs_eq(a_txn, a_el, b_txn, b_el)
                && xml_fragment_eq(
                    a_txn,
                    AsRef::<yrs::XmlFragmentRef>::as_ref(a_el),
                    b_txn,
                    AsRef::<yrs::XmlFragmentRef>::as_ref(b_el),
                )
        }
        (yrs::Out::YXmlText(a_text), yrs::Out::YXmlText(b_text)) => {
            let a_chunks = xml_text_chunks(a_txn, a_text);
            let b_chunks = xml_text_chunks(b_txn, b_text);
            a_chunks.len() == b_chunks.len()
                && a_chunks.iter().zip(b_chunks.iter()).all(
                    |((a_ins, a_attrs), (b_ins, b_attrs))| {
                        a_attrs == b_attrs && xml_out_eq(a_txn, a_ins, b_txn, b_ins)
                    },
                )
        }
        (yrs::Out::Any(a_any), yrs::Out::Any(b_any)) => a_any == b_any,
        _ => false,
    }
}

fn xml_fragment_eq<T1: ReadTxn, T2: ReadTxn>(
    a_txn: &T1,
    a: &yrs::XmlFragmentRef,
    b_txn: &T2,
    b: &yrs::XmlFragmentRef,
) -> bool {
    let a_children = rich_text_bridge::children_of(a, a_txn);
    let b_children = rich_text_bridge::children_of(b, b_txn);
    a_children.len() == b_children.len()
        && a_children
            .iter()
            .zip(b_children.iter())
            .all(|(a_child, b_child)| xml_out_eq(a_txn, a_child, b_txn, b_child))
}

fn clone_xml_child<T: ReadTxn>(
    target_txn: &T,
    child: &yrs::Out,
    dest_txn: &mut yrs::TransactionMut<'_>,
    dest_holder: &yrs::XmlFragmentRef,
    index: u32,
) {
    use yrs::{Text as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlTextPrelim};
    match child {
        yrs::Out::YXmlElement(src_el) => {
            let dst_el = dest_holder.insert(
                dest_txn,
                index,
                XmlElementPrelim::empty(src_el.tag().as_ref()),
            );
            for (key, value) in src_el.attributes(target_txn) {
                if let yrs::Out::Any(any) = value {
                    dst_el.insert_attribute(dest_txn, key, any);
                }
            }
            let src_inner = AsRef::<yrs::XmlFragmentRef>::as_ref(src_el);
            let dst_inner = AsRef::<yrs::XmlFragmentRef>::as_ref(&dst_el);
            for (child_index, nested) in rich_text_bridge::children_of(src_inner, target_txn)
                .iter()
                .enumerate()
            {
                let at = u32::try_from(child_index).unwrap_or(u32::MAX);
                clone_xml_child(target_txn, nested, dest_txn, dst_inner, at);
            }
        }
        yrs::Out::YXmlText(src_text) => {
            let dst_text = dest_holder.insert(dest_txn, index, XmlTextPrelim::new(""));
            let mut pos = 0_u32;
            for (insert, attrs) in xml_text_chunks(target_txn, src_text) {
                let attrs_map = attrs.map_or_default(|boxed| *boxed);
                match insert {
                    yrs::Out::Any(Any::String(text)) => {
                        if text.is_empty() {
                            continue;
                        }
                        if attrs_map.is_empty() {
                            dst_text.insert(dest_txn, pos, text.as_ref());
                        } else {
                            dst_text.insert_with_attributes(
                                dest_txn,
                                pos,
                                text.as_ref(),
                                attrs_map,
                            );
                        }
                        pos = pos.saturating_add(u32::try_from(text.len()).unwrap_or(u32::MAX));
                    }
                    yrs::Out::Any(embed) => {
                        if attrs_map.is_empty() {
                            dst_text.insert_embed(dest_txn, pos, embed);
                        } else {
                            dst_text.insert_embed_with_attributes(dest_txn, pos, embed, attrs_map);
                        }
                        pos = pos.saturating_add(1);
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn sync_xml_fragment<T: ReadTxn>(
    target_txn: &T,
    target_fragment: Option<&yrs::XmlFragmentRef>,
    dest_txn: &mut yrs::TransactionMut<'_>,
    dest_fragment: &yrs::XmlFragmentRef,
) {
    use yrs::XmlFragment as _;
    let Some(target) = target_fragment else {
        let len = dest_fragment.len(&*dest_txn);
        if len > 0 {
            dest_fragment.remove_range(dest_txn, 0, len);
        }
        return;
    };
    if xml_fragment_eq(target_txn, target, &*dest_txn, dest_fragment) {
        return;
    }
    let len = dest_fragment.len(&*dest_txn);
    if len > 0 {
        dest_fragment.remove_range(dest_txn, 0, len);
    }
    for (index, child) in rich_text_bridge::children_of(target, target_txn)
        .iter()
        .enumerate()
    {
        let at = u32::try_from(index).unwrap_or(u32::MAX);
        clone_xml_child(target_txn, child, dest_txn, dest_fragment, at);
    }
}

fn sync_labels_fragment<T: ReadTxn>(
    target_txn: &T,
    target_fragment: Option<&yrs::XmlFragmentRef>,
    dest_txn: &mut yrs::TransactionMut<'_>,
    dest_fragment: &yrs::XmlFragmentRef,
) {
    use yrs::XmlFragment as _;
    let Some(target) = target_fragment else {
        let len = dest_fragment.len(&*dest_txn);
        if len > 0 {
            dest_fragment.remove_range(dest_txn, 0, len);
        }
        return;
    };
    if xml_fragment_eq(target_txn, target, &*dest_txn, dest_fragment) {
        return;
    }
    let target_labels = labels::label_elements(target_txn);
    let target_children = rich_text_bridge::children_of(target, target_txn);
    if target_labels.len() != target_children.len() {
        sync_xml_fragment(target_txn, Some(target), dest_txn, dest_fragment);
        return;
    }
    let target_by_id: std::collections::HashMap<&str, &yrs::XmlElementRef> = target_labels
        .iter()
        .map(|(id, el)| (id.as_str(), el))
        .collect();
    let current_labels = labels::label_elements(&*dest_txn);
    let stale_ids: std::collections::HashSet<&str> = current_labels
        .iter()
        .map(|(id, _)| id.as_str())
        .filter(|id| !target_by_id.contains_key(id))
        .collect();
    if !stale_ids.is_empty() {
        labels::remove_labels(dest_txn, &stale_ids);
    }
    let existing_by_id: std::collections::HashMap<String, yrs::XmlElementRef> =
        labels::label_elements(&*dest_txn).into_iter().collect();
    for (id, target_label) in &target_labels {
        if let Some(existing_label) = existing_by_id.get(id) {
            if let (Some(target_doc), Some(existing_doc)) = (
                label_doc(target_txn, target_label),
                label_doc(&*dest_txn, existing_label),
            ) {
                sync_xml_fragment(
                    target_txn,
                    Some(AsRef::<yrs::XmlFragmentRef>::as_ref(&target_doc)),
                    dest_txn,
                    AsRef::<yrs::XmlFragmentRef>::as_ref(&existing_doc),
                );
            } else {
                sync_xml_fragment(
                    target_txn,
                    Some(AsRef::<yrs::XmlFragmentRef>::as_ref(target_label)),
                    dest_txn,
                    AsRef::<yrs::XmlFragmentRef>::as_ref(existing_label),
                );
            }
        } else {
            let at = dest_fragment.len(&*dest_txn);
            clone_xml_child(
                target_txn,
                &yrs::Out::YXmlElement(target_label.clone()),
                dest_txn,
                dest_fragment,
                at,
            );
        }
    }
}
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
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
fn holds_bigint(value: &Any) -> bool {
    let mut pending = vec![value];
    while let Some(node) = pending.pop() {
        match node {
            Any::Number(Number::Int(n)) if encodes_as_bigint(*n) => return true,
            Any::Array(values) => pending.extend(values.iter()),
            Any::Map(entries) => pending.extend(entries.values()),
            _ => {}
        }
    }
    false
}
pub(crate) fn check_bounded_any(
    value: &Any,
    what: &str,
    max_bytes: usize,
    check_integers: bool,
) -> Result<(), CrdtError> {
    let mut size = 0usize;
    let mut pending = vec![(value, 0usize)];
    while let Some((node, container_depth)) = pending.pop() {
        let own = match node {
            Any::String(text) => text.len(),
            Any::Buffer(bytes) => bytes.len(),
            Any::Array(items) => {
                if container_depth == update_skim::MAX_VALUE_DEPTH {
                    return Err(CrdtError::InvalidSnapshot(format!(
                        "{what} nests deeper than a document may hold"
                    )));
                }
                let next_depth = container_depth + 1;
                for item in items.iter() {
                    pending.push((item, next_depth));
                }
                8
            }
            Any::Map(entries) => {
                if container_depth == update_skim::MAX_VALUE_DEPTH {
                    return Err(CrdtError::InvalidSnapshot(format!(
                        "{what} nests deeper than a document may hold"
                    )));
                }
                let next_depth = container_depth + 1;
                for (key, item) in entries.iter() {
                    size = size.saturating_add(key.len());
                    if size > max_bytes {
                        return Err(CrdtError::InvalidSnapshot(format!(
                            "{what} holds at most {max_bytes} bytes"
                        )));
                    }
                    pending.push((item, next_depth));
                }
                8
            }
            Any::Number(Number::Int(n)) => {
                if check_integers && encodes_as_bigint(*n) {
                    return Err(CrdtError::InvalidSnapshot(format!(
                        "{what} holds an integer no JavaScript number holds exactly"
                    )));
                }
                8
            }
            Any::Number(Number::Float(number)) => {
                if !number.is_finite() {
                    return Err(CrdtError::InvalidSnapshot(format!(
                        "{what} holds a non-finite number"
                    )));
                }
                8
            }
            _ => 8,
        };
        size = size.saturating_add(own);
        if size > max_bytes {
            return Err(CrdtError::InvalidSnapshot(format!(
                "{what} holds at most {max_bytes} bytes"
            )));
        }
    }
    Ok(())
}
fn check_js_integers(value: &Any, what: &str) -> Result<(), CrdtError> {
    if holds_bigint(value) {
        return Err(CrdtError::InvalidSnapshot(format!(
            "{what} holds an integer no JavaScript number holds exactly"
        )));
    }
    Ok(())
}
fn json_to_any(value: &Value) -> Result<Any, CrdtError> {
    Any::deserialize(value).map_err(|error| CrdtError::Serialization(error.to_string()))
}

fn any_to_json(value: Any) -> Result<Value, CrdtError> {
    serde_json::to_value(value).map_err(|error| CrdtError::Serialization(error.to_string()))
}
