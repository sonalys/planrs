use std::collections::BTreeMap;
#[cfg(feature = "server")]
use std::collections::BTreeSet;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use serde::Deserialize;
use serde_json::Value;
use yrs::types::Event;
use yrs::{Any, ArrayRef, DeepObservable, Doc, MapRef, Number, ReadTxn, Transact, WriteTxn};

mod automations;
mod blocks;
mod labels;
mod property_ids;
mod property_schema;
mod registers;
mod rich_text_bridge;
mod search_text;
mod shape;
mod sync;
mod traces;
pub mod update_skim;

#[cfg(test)]
mod tests;

pub use automations::{
    AUTOMATIONS_ROOT, AutomationResult, AutomationRun, EntryBlock, LocalChanges, MAX_AUTOMATIONS,
};
pub use blocks::{
    BLOCK_PARENTS_ROOT, FIELDS_ROOT, MAX_BLOCK_FIELDS, MAX_FIELD_BYTES, NewBlock,
    PAGE_BLOCK_ORDER_ROOT, PAGE_BLOCKS_ROOT, automation_field_value, keep_changed_labels,
};
pub use property_ids::{
    PAGES_BY_ID, PROPERTY_ID_NAMESPACE, PROPERTY_NAMES_ROOT, PropertyById, SYSTEM_PROPERTY_KEYS,
    created_from_js_clock, derived_property_id, is_property_id, trim_property_name,
};
pub use property_schema::PROPERTY_SCHEMA_ROOT;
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
pub use traces::{AUTOMATION_TRACES_ROOT, PreparedAutomationTrace, generate_trace_run_id};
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
    #[cfg(feature = "server")]
    mentions_changed: Arc<AtomicBool>,
    commenters: MapRef,
    #[cfg(feature = "server")]
    commenters_changed: Arc<AtomicBool>,
    automations: MapRef,
    #[cfg(feature = "server")]
    automations_changed: Arc<AtomicBool>,
    #[cfg(feature = "server")]
    page_blocks_changed: Arc<AtomicBool>,
    automation_traces: MapRef,
    traces_changed: Arc<AtomicBool>,
    tracked: Arc<Mutex<Tracked>>,
    local_changes: LocalChanges,
    automation_page: Option<String>,
    automation_actor: Option<String>,
    automation_labels: BTreeMap<String, String>,
    entries_view: Option<EntriesView>,
    structure_changed: Arc<AtomicBool>,
    shape_cache: Mutex<Option<ObjectShape>>,
    shape_stale: Arc<AtomicBool>,
    properties_changed: Arc<AtomicBool>,
    search_dirty: Arc<Mutex<search_text::SearchTextDirty>>,
    search_chunks: Mutex<Option<BTreeMap<String, String>>>,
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
        #[cfg(feature = "server")]
        let mentions_changed = Arc::new(AtomicBool::new(false));
        #[cfg(feature = "server")]
        {
            let observed_mentions = mentions_changed.clone();
            mentions.observe_deep("mentions_changed", move |_txn, _events| {
                observed_mentions.store(true, Ordering::Relaxed);
            });
        }
        let commenters = doc.get_or_insert_map(COMMENTERS_ROOT);
        #[cfg(feature = "server")]
        let commenters_changed = Arc::new(AtomicBool::new(false));
        #[cfg(feature = "server")]
        {
            let observed_commenters = commenters_changed.clone();
            commenters.observe_deep("commenters_changed", move |_txn, _events| {
                observed_commenters.store(true, Ordering::Relaxed);
            });
        }
        let automations = doc.get_or_insert_map(AUTOMATIONS_ROOT);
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
        for (root, key) in [
            (&shape, "shape_changes"),
            (&sections, "section_structure"),
            (&properties, "property_structure"),
            (&property_names, "property_names_structure"),
            (&property_schema, "property_schema_structure"),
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
            #[cfg(feature = "server")]
            mentions_changed,
            commenters,
            #[cfg(feature = "server")]
            commenters_changed,
            automations,
            #[cfg(feature = "server")]
            automations_changed,
            #[cfg(feature = "server")]
            page_blocks_changed,
            automation_traces,
            traces_changed,
            tracked,
            local_changes: LocalChanges::default(),
            entries_view: None,
            structure_changed,
            shape_cache: Mutex::new(None),
            shape_stale,
            properties_changed,
            search_dirty,
            search_chunks: Mutex::new(None),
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
        Self::rebuild_with_doc(Self::new(), state)
    }
    pub(crate) fn rebuild_with_client_id(state: &[u8], client_id: u64) -> Self {
        Self::rebuild_with_doc(Self::with_doc(Doc::with_client_id(client_id)), state)
    }

    fn rebuild_with_doc(mut document: Self, state: &[u8]) -> Self {
        let applied = document.apply_update_unchecked(state);
        #[cfg(feature = "server")]
        if let Err(error) = applied {
            tracing::error!(%error, "could not rebuild a document from its own state");
        }
        #[cfg(not(feature = "server"))]
        let _ = applied;
        document.structure_changed.store(false, Ordering::Relaxed);
        document.traces_changed.store(false, Ordering::Relaxed);
        lock(&document.search_dirty).clear();
        #[cfg(feature = "server")]
        document.page_blocks_changed.store(false, Ordering::Relaxed);
        #[cfg(feature = "server")]
        document.take_section_changes();
        document.forget_tracked();
        document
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
        let document = Self::new();
        {
            let mut txn = document.doc.transact_mut();
            for bytes in std::iter::once(snapshot).chain(updates.iter().map(Vec::as_slice)) {
                if bytes.is_empty() {
                    continue;
                }
                txn.apply_update(decode_stored(bytes)?)
                    .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
            }
        }
        if document.doc.transact().has_missing_updates() {
            let pruned = document.doc.transact_mut().prune_pending();
            #[cfg(feature = "server")]
            tracing::warn!(
                parked_from = ?pruned.map(|update| update.state_vector_lower()),
                "restored document held updates with missing predecessors; dropped them"
            );
            #[cfg(not(feature = "server"))]
            let _ = pruned;
        }
        let mut document = document;
        lock(&document.search_dirty).clear();
        document.forget_tracked();
        document.validate()?;
        Ok(document)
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
    match value {
        Any::Number(Number::Int(value)) => encodes_as_bigint(*value),
        Any::Array(values) => values.iter().any(holds_bigint),
        Any::Map(entries) => entries.values().any(holds_bigint),
        _ => false,
    }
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
