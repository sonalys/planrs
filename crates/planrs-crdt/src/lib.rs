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
mod registers;
/// The bridge between Yrs and the rich-text format's tree (DR-0068 (b),
/// package 4a).
mod rich_text_bridge;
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
pub use registers::{
    COMMENTERS_ROOT, MAX_REFERENCES, MENTIONS_ROOT, REFERENCES_ROOT, ReferenceNeed,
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

use automations::{EntriesView, Tracked, value_before};
use blocks::split_field_key;
#[cfg(test)]
pub(crate) use sync::EMPTY_UPDATE;
pub(crate) use sync::UpdateRecorder;
use sync::decode_stored;

/// The rich-text element that mentions a member (FR-COLLAB-032): the
/// format's `mention` (DR-0068 (a)), as the editor stores it, named as
/// `MENTION_NODE` in `web/src/lib/editor/storedNames.ts`, which
/// `storedNames.test.ts` holds to this value.
const MENTION_NODE: &str = "mention";

/// The attribute of a mention naming the member by id, as
/// `MENTION_USER_ATTR` in `storedNames.ts`.
const MENTION_USER_ATTR: &str = "user";

/// The root that holds every entry's label (DR-0068 (h), FR-CHECK-079): a
/// rich-text root of `label` elements, each naming its entry by its `id`
/// attribute and holding the label's rich text in one `doc` element. Like
/// every `text:` root it is typing, not structure: the update skim takes
/// it by its kind, and a change inside it sets no structure flag.
pub const LABELS_ROOT: &str = "text:labels";

/// The root that holds a page's body (DR-0068 (d), FR-COLLAB-044): one
/// `section` per text or heading block and one `widget` per other block,
/// in page order, as `richTextRoot(PAGE_BODY_ROOT)` names it in the web
/// (`storedNames.ts`). A body stored before package 5 lies in
/// `text:page-body`, which nothing reads (DR-0068 (h)).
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
    #[cfg(feature = "server")]
    references_changed: Arc<AtomicBool>,
    mentions: MapRef,
    /// Set whenever the register of the members the document tags changes.
    #[cfg(feature = "server")]
    mentions_changed: Arc<AtomicBool>,
    commenters: MapRef,
    /// Set whenever the register of the members who commented on the document
    /// changes (`FR-COLLAB-088`, DR-0100).
    #[cfg(feature = "server")]
    commenters_changed: Arc<AtomicBool>,
    automations: MapRef,
    /// Set whenever the document's automations change: the server projects
    /// the scheduled ones (DR-0062).
    #[cfg(feature = "server")]
    automations_changed: Arc<AtomicBool>,
    /// Set whenever `map:blocks` changes: the server re-projects poll-deadline
    /// automations when the document holds any (`DR-0102`, `FR-AUTO-306`).
    #[cfg(feature = "server")]
    page_blocks_changed: Arc<AtomicBool>,
    /// Dedicated CRDT root holding per-run automation execution traces
    /// (`DR-0096`, `FR-AUTO-284`). Isolated from `structure_changed`,
    /// `properties_changed`, `automations_changed`, `tracked`, and mentions.
    automation_traces: MapRef,
    /// Set whenever `map:automation-traces` changes (`DR-0096`, `NFR-AUTO-004`).
    traces_changed: Arc<AtomicBool>,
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
    /// The member UUID attributed as `author` when an automation posts a
    /// comment (`DR-0102`, `FR-AUTO-300`): the acting user on device runs or
    /// the automation's author on server runs.
    automation_actor: Option<String>,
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
    #[cfg(feature = "server")]
    section_changes: Arc<Mutex<BTreeSet<String>>>,
    /// Records local edits as the updates their transactions made. Off
    /// unless [`CrdtDocument::enable_update_recording`] turns it on, so the
    /// server never pays for it.
    update_recorder: Option<UpdateRecorder>,
    /// Temporary per-call recorder active during [`Self::edit_and_encode_delta`],
    /// preserved across [`Self::rebuild_keeping`] so a failed guarded write
    /// followed by a failed trace write still captures the trace delta (`DR-0096`).
    #[cfg(feature = "server")]
    edit_recorder: Option<UpdateRecorder>,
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
    pub fn with_client_id(client: u64) -> Self {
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
        // The flag is read on the server and by the browser's workspace core
        // (DR-0068 6a-3a); the section change only on the server.
        let properties_changed = Arc::new(AtomicBool::new(false));
        // A rename is a change of its property (DR-0068 (e), (l)).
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

    /// A document holding `state`, applied without validation. `state` is a
    /// document's own encoded state, so it integrates as it did there,
    /// pending data included.
    pub fn rebuild(state: &[u8]) -> Self {
        Self::rebuild_with_doc(Self::new(), state)
    }

    /// Rebuilds a document from `state` while preserving `client_id` so an
    /// in-place rollback (`rebuild_keeping` / `discard_failed_write`) never
    /// changes the document's Yrs client identity mid-edit (`NFR-RELIABILITY-018`,
    /// `FR-COLLAB-024`).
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
        #[cfg(feature = "server")]
        document.page_blocks_changed.store(false, Ordering::Relaxed);
        #[cfg(feature = "server")]
        document.take_section_changes();
        // Its state is no write of this copy's.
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
            #[cfg(feature = "server")]
            tracing::warn!(
                parked_from = ?pruned.map(|update| update.state_vector_lower()),
                "restored document held updates with missing predecessors; dropped them"
            );
            #[cfg(not(feature = "server"))]
            let _ = pruned;
        }
        // The stored updates are no write of this copy's (FR-AUTO-055).
        let mut document = document;
        document.forget_tracked();
        document.validate()?;
        Ok(document)
    }
}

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

fn any_to_json(value: Any) -> Result<Value, CrdtError> {
    serde_json::to_value(value).map_err(|error| CrdtError::Serialization(error.to_string()))
}
