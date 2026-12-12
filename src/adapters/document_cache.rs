//! An LRU write-back cache of decoded documents (DR-0050).
//!
//! Reads and updates of a cached document are served from memory
//! (`NFR-RELIABILITY-007`). An update still reaches the store's durable log
//! before it is acknowledged (`NFR-RELIABILITY-001`), together with the
//! listing projection and activity (`NFR-RELIABILITY-012`). What the cache
//! writes back later is the full snapshot and the modification time: every
//! flush interval (`NFR-RELIABILITY-010`), when an entry is evicted
//! (`NFR-RELIABILITY-008`, `NFR-RELIABILITY-009`) or released after sitting
//! idle (`NFR-RELIABILITY-014`), and on shutdown (`NFR-RELIABILITY-011`).
//!
//! Each document has a slot with an async lock, so the operations on one
//! document run one at a time and in the order of the log. The LRU index is a
//! short synchronous critical section that never spans an await.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use planrs_automation::{Answers, AutomationTrace};
use serde_json::{Map, Value};
use tracing::Instrument;

use crate::{
    crdt::{AutomationRun, ClientUpdate, CrdtDocument, crdt_properties, decode_update},
    ports::repository::{
        ClientOwners, DocumentCommand, DocumentId, DocumentSectionChange, DocumentUpdate,
        LoadedDocument, MAX_DOCUMENT_STATE_BYTES, RepositoryError, RepositoryResult,
        ScheduledAutomation, UpdateOutcome, UserId,
    },
    services::planning::{claim_clients, commented_members, scheduled_automations, tagged_members},
};

/// How many bytes a document's encoded state can grow by for each byte of
/// a change: a two-byte deletion can split an item into three, and each new
/// item's header names two neighbours by client and clock.
const SPLIT_GROWTH: usize = 32;

/// How many documents the cache holds by default.
pub const DEFAULT_CAPACITY: usize = 256;
/// How often dirty documents are written back by default.
pub const DEFAULT_FLUSH_INTERVAL: Duration = Duration::from_secs(5);
/// How long a document nobody reads or updates stays cached by default.
pub const DEFAULT_IDLE_AFTER: Duration = Duration::from_mins(5);

/// A document as the store holds it: its snapshot with the log after it
/// applied.
pub(crate) struct StoredDocument {
    pub(crate) document: CrdtDocument,
    /// When the row was created. A row with another `created_at` under the
    /// same id is another document (`NFR-RELIABILITY-013`).
    pub(crate) created_at: DateTime<Utc>,
    /// The event the stored snapshot `document` was built on holds.
    pub(crate) snapshot_event_id: i64,
    /// The events after `snapshot_event_id` that `document` holds, oldest
    /// first.
    pub(crate) tail: Vec<i64>,
    /// Whether the row says its snapshot is current.
    pub(crate) snapshot_current: bool,
    /// When the newest event the snapshot lacks was made, if it lacks any.
    pub(crate) newest_update_at: Option<DateTime<Utc>>,
    /// Who writes under each CRDT client id of the document
    /// (`FR-COLLAB-024`).
    pub(crate) clients: ClientOwners,
}

/// One update for the store's log.
pub(crate) struct Append<'a> {
    pub(crate) id: DocumentId,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) actor_id: UserId,
    pub(crate) update: &'a [u8],
    /// The newest event the cached state holds. The store refuses the append
    /// when the log has a newer one.
    pub(crate) after_event_id: i64,
    /// The listing projection of the CRDT properties, when the change
    /// touched them and they project; `None` leaves the stored one.
    pub(crate) properties: Option<&'a Map<String, Value>>,
    /// The members the document tags once the change is made, when the
    /// change touched the register; `None` leaves the stored ones
    /// (`FR-COLLAB-031`).
    pub(crate) mentions: Option<&'a [UserId]>,
    /// The members with an active comment on the document once the change is
    /// made, when the change touched the register; `None` leaves the stored
    /// ones (`FR-COLLAB-089`).
    pub(crate) commenters: Option<&'a [UserId]>,
    /// The document's scheduled automations once the change is made, when
    /// the change touched its automations; `None` leaves the stored ones
    /// (`FR-AUTO-021`). One whose definition the change made or changed is
    /// the actor's from now on, and runs next one interval after the
    /// change; one it left as it was keeps its author and its next run.
    pub(crate) automations: Option<&'a [ScheduledAutomation]>,
    /// The CRDT clients the change is the first to write under, and whose
    /// they are from now on: the actor's, or the server's (`None`). Stored
    /// with the update (`FR-COLLAB-024`).
    pub(crate) claims: &'a [(u64, Option<UserId>)],
}

/// What the store did with an [`Append`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Appended {
    Stored {
        event_id: i64,
        created_at: DateTime<Utc>,
    },
    /// No document with that id and `created_at` exists.
    Missing,
    Trashed,
    /// The log holds an event newer than `after_event_id`: something other
    /// than this cache wrote to it.
    Stale,
}

/// A cached document to store as its snapshot.
pub(crate) struct WriteBack<'a> {
    pub(crate) id: DocumentId,
    pub(crate) created_at: DateTime<Utc>,
    /// The cached state. The store merges into it every event of the log
    /// it lacks before storing it, so the snapshot never misses one,
    /// whoever wrote it.
    pub(crate) document: &'a mut CrdtDocument,
    /// The stored snapshot `document` was built on.
    pub(crate) snapshot_event_id: i64,
    /// The events after `snapshot_event_id` that `document` holds.
    pub(crate) tail: &'a [i64],
    /// The newest update the row's modification time may lack.
    pub(crate) newest_update_at: Option<DateTime<Utc>>,
}

/// What the store did with a [`WriteBack`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WroteBack {
    /// Stored as the snapshot of every event through `event_id`, all of
    /// which the document now holds; the snapshot is `state_bytes` long.
    Stored { event_id: i64, state_bytes: usize },
    /// Another snapshot than the one the document was built on is stored:
    /// someone else wrote it back. Nothing but the modification time was
    /// written.
    Moved,
    /// No document with that id and `created_at` exists.
    Gone,
}

/// The storage a [`DocumentCache`] reads and writes through.
#[async_trait::async_trait]
pub(crate) trait DocumentStore: Send + Sync + 'static {
    async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>>;
    /// `load` for several documents, keyed by id; a document that does not
    /// exist has no entry, and one that cannot be read has the error `load`
    /// gives for it. The outer error is a failure of the read as a whole.
    /// The default loads one at a time.
    async fn load_many(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<StoredDocument>>> {
        let mut loaded = HashMap::with_capacity(ids.len());
        for &id in ids {
            if let Some(document) = self.load(id).await.transpose() {
                loaded.insert(id, document);
            }
        }
        Ok(loaded)
    }
    /// Appends one update to the log, durably, with the listing projection,
    /// the members the document tags, and the actor's activity.
    async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended>;
    /// Stores the document as its snapshot and moves the modification time
    /// forward.
    async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack>;
}

/// What a flush did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Flushed {
    pub written: usize,
    pub failed: usize,
}

/// What writing back one entry did.
enum WrittenBack {
    /// Nothing to write.
    Clean,
    Written,
    /// The document no longer exists, or someone else wrote it back; its
    /// entry was dropped and the next use reloads it.
    Dropped,
}

struct Entry {
    document: CrdtDocument,
    created_at: DateTime<Utc>,
    /// The stored snapshot `document` was built on.
    snapshot_event_id: i64,
    /// The events after `snapshot_event_id` that `document` holds, oldest
    /// first.
    tail: Vec<i64>,
    /// The newest event `document` holds.
    last_event_id: i64,
    /// The stored snapshot or modification time lacks updates `document`
    /// holds.
    dirty: bool,
    newest_update_at: Option<DateTime<Utc>>,
    /// `document`'s encoded state, kept from one read to the next until the
    /// document changes, so the sessions that subscribe meanwhile share one
    /// encoding (`NFR-RELIABILITY-019`).
    encoded: Option<Arc<[u8]>>,
    /// Who writes under each CRDT client id of the document
    /// (`FR-COLLAB-024`).
    clients: ClientOwners,
    /// How large `document`'s encoded state is, or at most is: the size it
    /// was last measured at plus the changes stored since
    /// (`FR-COLLAB-022`). `None` until measured.
    state_bytes: Option<usize>,
}

impl From<StoredDocument> for Entry {
    fn from(stored: StoredDocument) -> Self {
        Self {
            document: stored.document,
            created_at: stored.created_at,
            snapshot_event_id: stored.snapshot_event_id,
            last_event_id: stored
                .tail
                .last()
                .copied()
                .unwrap_or(stored.snapshot_event_id),
            tail: stored.tail,
            dirty: !stored.snapshot_current,
            newest_update_at: stored.newest_update_at,
            encoded: None,
            state_bytes: None,
            clients: stored.clients,
        }
    }
}

/// One document's place in the cache. `None` until loaded, and again after
/// a failure or eviction, so the next use reloads it from the store.
#[derive(Default)]
struct Slot {
    entry: tokio::sync::Mutex<Option<Entry>>,
}

struct Indexed {
    slot: Arc<Slot>,
    /// The `clock` value of its last use; its key in `Index::order`.
    used: u64,
    /// When it was last used. Grows with `used`, so `Index::order` is also
    /// oldest first by this.
    used_at: Instant,
}

#[derive(Default)]
struct Index {
    slots: HashMap<DocumentId, Indexed>,
    /// Least recently used first.
    order: BTreeMap<u64, DocumentId>,
    clock: u64,
}

impl Index {
    fn remove(&mut self, id: DocumentId) -> Option<Arc<Slot>> {
        let indexed = self.slots.remove(&id)?;
        self.order.remove(&indexed.used);
        Some(indexed.slot)
    }

    /// Whether `slot` is the indexed slot of `id` and nothing but the index
    /// and the caller's one reference hold it. Under the index lock nobody
    /// can take another reference, so the answer stays true until released.
    fn only_caller_holds(&self, id: DocumentId, slot: &Arc<Slot>) -> bool {
        Arc::strong_count(slot) == 2
            && self
                .slots
                .get(&id)
                .is_some_and(|indexed| Arc::ptr_eq(&indexed.slot, slot))
    }
}

struct Inner<S> {
    store: S,
    capacity: usize,
    /// The largest encoded state a document may reach (`FR-COLLAB-022`).
    max_state_bytes: usize,
    index: Mutex<Index>,
}

/// The cache. Cloning it shares it.
pub(crate) struct DocumentCache<S> {
    inner: Arc<Inner<S>>,
}

impl<S> Clone for DocumentCache<S> {
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.clone(),
        }
    }
}

/// The CRDT effects of one applied update.
struct Applied {
    delta: Vec<u8>,
    section_changes: Vec<DocumentSectionChange>,
    properties: Option<Map<String, Value>>,
    /// The register of the members the document tags, when the change
    /// touched it (`FR-COLLAB-031`).
    mentions: Option<Vec<UserId>>,
    /// The register of the members with an active comment on the document,
    /// when the change touched it (`FR-COLLAB-089`).
    commenters: Option<Vec<UserId>>,
    /// The scheduled automations, when the change touched the document's
    /// automations (`FR-AUTO-021`).
    automations: Option<Vec<ScheduledAutomation>>,
}

/// Which server trigger caused an automation run on a cached document.
#[derive(Clone, Copy)]
enum AutomationTrigger<'a> {
    Schedule,
    Plugin {
        installation_id: &'a str,
        trigger: &'a str,
        inputs_json: &'a str,
        payload: &'a Value,
    },
    PollDeadline {
        block_id: &'a str,
        deadline_iso: &'a str,
        expected_source: Option<(DocumentId, &'a str)>,
    },
}

/// A change to append to a document's log.
#[derive(Clone, Copy)]
enum Change<'a> {
    /// A client's encoded update.
    Update(&'a [u8]),
    /// An edit the server makes itself (`NFR-RELIABILITY-018`).
    Command(&'a DocumentCommand),
    /// The run of a server automation (scheduled or plugin-triggered), an edit
    /// the server makes itself (`FR-AUTO-020`, `FR-AUTO-277`); `now` is
    /// milliseconds since the Unix epoch, and `plugins` the catalog it calls
    /// by and what its plugin calls answered so far (DR-0073).
    Automation {
        id: &'a str,
        trigger: AutomationTrigger<'a>,
        now: i64,
        plugins: Answers<'a>,
    },
    /// Recording an execution trace into `map:automation-traces` for an
    /// authorized server run that failed outside `run_*_automation_with`
    /// (`DR-0096`, `FR-AUTO-287`).
    RecordAutomationTrace {
        automation_id: &'a str,
        trace: &'a AutomationTrace,
    },
}

/// A [`Change`] ready to make: an update decoded and checked.
enum Checked<'a> {
    Update(ClientUpdate),
    Command(&'a DocumentCommand),
    Automation {
        id: &'a str,
        trigger: AutomationTrigger<'a>,
        now: i64,
        plugins: Answers<'a>,
    },
    RecordAutomationTrace {
        automation_id: &'a str,
        trace: &'a AutomationTrace,
    },
}

/// What [`DocumentCache::append`] did: the outcome, and what the automation
/// it ran came to when the change was the run of one.
type AppendOutcome = (UpdateOutcome, Option<AutomationRun>);

/// What making a change did to a document. An error instead means it
/// failed after changing the document, which must be dropped.
enum Made {
    Changed(Applied),
    /// It changed nothing (`FR-COLLAB-020`).
    Unchanged,
    /// Refused before changing anything.
    Refused(RepositoryError),
}

/// Applies a checked `update`; `None` when it added nothing
/// (`FR-COLLAB-020`), which leaves `document` as it was.
fn apply(document: &mut CrdtDocument, update: ClientUpdate) -> RepositoryResult<Option<Applied>> {
    let Some(delta) = document
        .apply_update_and_encode_delta(update)
        .map_err(RepositoryError::from_update_error)?
    else {
        return Ok(None);
    };
    applied(document, delta).map(Some)
}

/// Makes `command` on `document`, authored by the document's own CRDT
/// client, so every command made on one cached copy shares one client
/// (`NFR-RELIABILITY-018`); `delta` holds only this edit
/// (`NFR-RELIABILITY-015`).
fn edit(document: &mut CrdtDocument, command: &DocumentCommand) -> RepositoryResult<Made> {
    match document.edit_and_encode_delta(|document| command.edit(document)) {
        (Ok(()), Some(delta)) => applied(document, delta).map(Made::Changed),
        (Ok(()), None) => Ok(Made::Unchanged),
        (Err(error), None) => Ok(Made::Refused(RepositoryError::InvalidCommand(
            error.to_string(),
        ))),
        (Err(error), Some(_)) => Err(RepositoryError::InvalidCommand(error.to_string())),
    }
}

/// Runs the scheduled automation `id` on `document`, as [`edit`] makes a
/// command: under the document's own CRDT client, with `delta` holding only
/// what the run wrote (`FR-AUTO-020`, `FR-AUTO-287`). A terminal run records
/// its execution trace in `map:automation-traces` in the same delta; a run
/// that stopped at a plugin call it has no answer for leaves `document` as it
/// was (DR-0073).
fn run_automation(
    document: &mut CrdtDocument,
    id: &str,
    trigger: AutomationTrigger<'_>,
    actor_id: UserId,
    now: i64,
    plugins: Answers<'_>,
) -> RepositoryResult<(Made, Option<AutomationRun>)> {
    let actor = actor_id.to_string();
    let outcome = document.edit_and_encode_delta(|document| match trigger {
        AutomationTrigger::Schedule => {
            document.run_scheduled_automation_with_actor(id, Some(&actor), now, plugins)
        }
        AutomationTrigger::Plugin {
            installation_id,
            trigger,
            inputs_json,
            payload,
        } => document.run_plugin_triggered_automation_with_actor(
            id,
            installation_id,
            trigger,
            inputs_json,
            payload,
            Some(&actor),
            now,
            plugins,
        ),
        AutomationTrigger::PollDeadline {
            block_id,
            deadline_iso,
            expected_source,
        } => {
            let expected_doc_str = expected_source.map(|(doc, _)| doc.to_string());
            let expected = expected_doc_str
                .as_deref()
                .zip(expected_source.map(|(_, prop)| prop));
            document.run_poll_deadline_automation_with(
                id,
                block_id,
                deadline_iso,
                expected,
                Some(&actor),
                now,
                plugins,
            )
        }
    });
    match outcome {
        (Ok(run), Some(delta)) => Ok((applied(document, delta).map(Made::Changed)?, Some(run))),
        (Ok(run), None) => Ok((Made::Unchanged, Some(run))),
        (Err(error), None) => Ok((
            Made::Refused(RepositoryError::InvalidCommand(error.to_string())),
            None,
        )),
        (Err(error), Some(_)) => Err(RepositoryError::InvalidCommand(error.to_string())),
    }
}

/// Records `trace` into `map:automation-traces` for `automation_id` on
/// `document` under the server's CRDT client (`DR-0096`, `FR-AUTO-287`).
/// Writes nothing if `automation_id` was removed from the document
/// (`FR-AUTO-285`).
fn record_automation_trace(
    document: &mut CrdtDocument,
    automation_id: &str,
    trace: &AutomationTrace,
) -> RepositoryResult<Made> {
    if !document
        .automations()
        .iter()
        .any(|(id, _)| id == automation_id)
    {
        return Ok(Made::Unchanged);
    }
    match document.edit_and_encode_delta(|document| {
        document
            .record_automation_trace(automation_id, trace)
            .map(drop)
    }) {
        (Ok(()), Some(delta)) => applied(document, delta).map(Made::Changed),
        (Ok(()), None) => Ok(Made::Unchanged),
        (Err(error), None) => Ok(Made::Refused(RepositoryError::InvalidCommand(
            error.to_string(),
        ))),
        (Err(error), Some(_)) => Err(RepositoryError::InvalidCommand(error.to_string())),
    }
}

/// What a change that made `delta` did: the sections it changed, read
/// from `document`, the listing projection of its properties, and the
/// members it tags when it changed who they are.
fn applied(document: &CrdtDocument, delta: Vec<u8>) -> RepositoryResult<Applied> {
    let section_changes = document
        .take_section_changes()
        .into_iter()
        .map(|section| {
            Ok(DocumentSectionChange {
                value: document
                    .get_section(&section)
                    // The section was just written by this update.
                    .map_err(|error| RepositoryError::InvalidUpdate(error.to_string()))?,
                section,
            })
        })
        .collect::<RepositoryResult<Vec<_>>>()?;
    // The listing projection is rebuilt only when a property changed;
    // `None` leaves the stored one as it is. Typing changes none.
    let properties = document
        .take_properties_changed()
        .then(|| document.get_properties().ok())
        .flatten()
        .and_then(|properties| crdt_properties(&Value::Object(properties)));
    // FR-COLLAB-031: who the document tags is projected only when the
    // register changed; `None` leaves the stored members as they are.
    let mentions = document
        .take_mentions_changed()
        .then(|| tagged_members(document));
    // FR-COLLAB-089: who has commented on the document is projected only when
    // the register changed; `None` leaves the stored members as they are.
    let commenters = document
        .take_commenters_changed()
        .then(|| commented_members(document));
    // FR-AUTO-021, FR-AUTO-280, FR-AUTO-306: project automations whenever the
    // automations register changed, a page value changed on a document with
    // parameterized plugin triggers, OR a page property/block changed on a
    // document with `#Poll.deadline` triggers.
    let page_blocks_changed = document.take_page_blocks_changed();
    let automations_changed = document.take_automations_changed();
    let should_project_automations = automations_changed
        || ((properties.is_some() || !section_changes.is_empty())
            && document.has_parameterized_plugin_triggers())
        || ((properties.is_some() || page_blocks_changed) && document.has_poll_deadline_triggers());
    let automations = should_project_automations.then(|| scheduled_automations(document));
    Ok(Applied {
        delta,
        section_changes,
        properties,
        mentions,
        commenters,
        automations,
    })
}

/// A cached document's state and the newest event it holds. The state is
/// encoded once; the cached document was validated when it was loaded, so
/// nothing is built or validated here (`NFR-RELIABILITY-019`).
/// What a cached document holds beyond `known`, for a reader that holds
/// the rest (`FR-COLLAB-023`): encoded from the cached copy, without the
/// whole state. The whole state, shared by every reader, when the reader
/// named no vector, one that holds nothing of the document, or one that
/// holds what the document lacks.
fn loaded_for(entry: &mut Entry, known: Option<&yrs::StateVector>) -> LoadedDocument {
    match known.and_then(|known| entry.document.encode_rest(known)) {
        Some(rest) => LoadedDocument::since(rest, entry.last_event_id),
        None => loaded_copy(entry),
    }
}

fn loaded_copy(entry: &mut Entry) -> LoadedDocument {
    let state = entry
        .encoded
        .get_or_insert_with(|| entry.document.encode_state().into())
        .clone();
    LoadedDocument::new(state, entry.last_event_id, entry.document.declared_page())
}

impl<S: DocumentStore> DocumentCache<S> {
    /// A cache of at most `capacity` documents not in use; at least one.
    pub(crate) fn new(store: S, capacity: usize) -> Self {
        Self::with_state_limit(store, capacity, MAX_DOCUMENT_STATE_BYTES)
    }

    /// How many documents not in use it keeps at most.
    pub(crate) fn capacity(&self) -> usize {
        self.inner.capacity
    }

    /// [`Self::new`] with another limit to a document's encoded state.
    pub(crate) fn with_state_limit(store: S, capacity: usize, max_state_bytes: usize) -> Self {
        Self {
            inner: Arc::new(Inner {
                store,
                capacity: capacity.max(1),
                max_state_bytes,
                index: Mutex::new(Index::default()),
            }),
        }
    }

    #[cfg(test)]
    fn store(&self) -> &S {
        &self.inner.store
    }

    /// How many documents the cache holds, loaded or not.
    pub(crate) fn len(&self) -> usize {
        self.index().slots.len()
    }

    /// The index stays consistent through a panic: every change to it is a
    /// few map operations that cannot fail halfway.
    fn index(&self) -> MutexGuard<'_, Index> {
        self.inner
            .index
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// The slot of `id`, made the most recently used.
    fn touch(&self, id: DocumentId) -> Arc<Slot> {
        let mut index = self.index();
        index.clock += 1;
        let now = index.clock;
        let Index { slots, order, .. } = &mut *index;
        let indexed = slots.entry(id).or_insert_with(|| Indexed {
            slot: Arc::new(Slot::default()),
            used: now,
            used_at: Instant::now(),
        });
        order.remove(&indexed.used);
        indexed.used = now;
        indexed.used_at = Instant::now();
        order.insert(now, id);
        indexed.slot.clone()
    }

    /// Ends a use of `id`'s slot: drops a slot left empty that nobody else
    /// is using, then evicts down to the capacity. Nothing here waits on
    /// storage: eviction only lets go of documents with nothing to store.
    fn finish(&self, id: DocumentId, slot: Arc<Slot>) {
        self.remove_if_empty(id, &slot);
        drop(slot);
        self.evict(Some(id));
    }

    /// Loads `id` into its slot unless it is there already.
    async fn fill<'a>(
        &self,
        entry: &'a mut Option<Entry>,
        id: DocumentId,
    ) -> RepositoryResult<Option<&'a mut Entry>> {
        if entry.is_none() {
            *entry = self.inner.store.load(id).await?.map(Entry::from);
        }
        Ok(entry.as_mut())
    }

    /// A copy of the document's current state and the newest event it holds.
    pub(crate) async fn load(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>> {
        let slot = self.touch(id);
        let result = async {
            let mut guard = slot.entry.lock().await;
            let Some(entry) = self.fill(&mut guard, id).await? else {
                return Ok(None);
            };
            Ok(Some(loaded_copy(entry)))
        }
        .await;
        self.finish(id, slot);
        result
    }

    /// `load` for several documents, keyed by id; a document that does not
    /// exist has no entry. Cached documents are served from memory, and
    /// every other one is read with one store call (`NFR-WS-005`).
    ///
    /// A document that cannot be read has the error `load` gives for it and
    /// fails alone (`FR-WS-015`): like `load`, it leaves its slot empty, so
    /// the next use reads it again. The outer error is a failure of the
    /// store's read as a whole.
    ///
    /// The slots of the documents not cached stay locked while the store
    /// reads them, as `load` holds its one slot, so no update acknowledged
    /// before the read can be missing from what is filled in. Slots are
    /// taken in id order. Nothing else takes more than one slot at a time
    /// or waits for a slot while it holds a store connection, so two
    /// batches cannot wait on each other and a batch waits only for
    /// operations that finish without it.
    pub(crate) async fn load_many(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        self.load_many_since(ids, &HashMap::new()).await
    }

    /// [`Self::load_many`] for readers that hold part of some documents:
    /// a document in `known` is answered with what that state vector lacks.
    pub(crate) async fn load_many_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, yrs::StateVector>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut ids = ids.to_vec();
        ids.sort_unstable();
        ids.dedup();
        let slots: Vec<(DocumentId, Arc<Slot>)> =
            ids.into_iter().map(|id| (id, self.touch(id))).collect();
        let result = self.load_slots(&slots, known).await;
        for (id, slot) in slots {
            self.finish(id, slot);
        }
        result
    }

    /// The body of `load_many`, over slots sorted by id.
    async fn load_slots(
        &self,
        slots: &[(DocumentId, Arc<Slot>)],
        known: &HashMap<DocumentId, yrs::StateVector>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = HashMap::with_capacity(slots.len());
        let mut missing = Vec::new();
        // Lock order: slots are locked in ascending id order, and those of
        // the documents not cached stay locked until the store has read
        // them. Every other path (`load`, `append_update`, `flush`) holds at
        // most one slot at a time and the rest only try a lock, and another
        // batch locks in the same order, so no two can wait for each other.
        for (id, slot) in slots {
            let mut guard = slot.entry.lock().await;
            if let Some(entry) = guard.as_mut() {
                loaded.insert(*id, Ok(loaded_for(entry, known.get(id))));
            } else {
                missing.push((*id, guard));
            }
        }
        if missing.is_empty() {
            return Ok(loaded);
        }
        let ids: Vec<DocumentId> = missing.iter().map(|(id, _)| *id).collect();
        let mut stored = self.inner.store.load_many(&ids).await?;
        for (id, mut guard) in missing {
            match stored.remove(&id) {
                Some(Ok(document)) => {
                    let entry = guard.insert(Entry::from(document));
                    loaded.insert(id, Ok(loaded_for(entry, known.get(&id))));
                }
                // As in `load`, a document the store cannot read is not
                // cached: its slot stays empty and is dropped when done.
                Some(Err(error)) => {
                    loaded.insert(id, Err(error));
                }
                None => {}
            }
        }
        Ok(loaded)
    }

    /// Applies `update` and appends what it added to the store's log. On any
    /// failure after the update was applied in memory the cached state is
    /// dropped, so memory never holds an update the log lacks. An update
    /// refused before applying (`NFR-RELIABILITY-016`) or that adds nothing
    /// (`FR-COLLAB-020`) leaves the cached state where it is.
    pub(crate) async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.append(id, actor_id, Change::Update(update))
            .await
            .map(|outcome| outcome.map(|(outcome, _)| outcome))
    }

    /// Makes `command` on the cached document and appends what it changed
    /// to the store's log, as `append_update` does for an update. The edit
    /// is made on the cached copy itself, so every command made on it is
    /// authored by its one CRDT client (`NFR-RELIABILITY-018`). A command
    /// refused before it changed anything, or that changed nothing, leaves
    /// the cached state where it is; one that failed after changing it
    /// leaves the slot empty.
    pub(crate) async fn apply_command(
        &self,
        id: DocumentId,
        actor_id: UserId,
        command: &DocumentCommand,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.append(id, actor_id, Change::Command(command))
            .await
            .map(|outcome| outcome.map(|(outcome, _)| outcome))
    }

    /// Runs the scheduled automation `automation_id` on the cached document
    /// as `actor_id` and appends what it wrote to the store's log, as
    /// `apply_command` does for a command (`FR-AUTO-020`): the run is the
    /// server's own edit, under the cached copy's CRDT client, and the
    /// stored update is the actor's. A run that wrote nothing stores
    /// nothing. `now` is milliseconds since the Unix epoch. Plugin calls are
    /// typed by `plugins.catalog` and answered from `plugins.answers`: a run
    /// that reaches one it has no answer for
    /// stores nothing and reports the call, and the document is released
    /// once this returns (DR-0073, `FR-AUTO-135`).
    pub(crate) async fn run_automation(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        now: i64,
        plugins: Answers<'_>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        self.append(
            id,
            actor_id,
            Change::Automation {
                id: automation_id,
                trigger: AutomationTrigger::Schedule,
                now,
                plugins,
            },
        )
        .await
    }

    /// Runs the plugin-triggered automation `automation_id` on the cached
    /// document as `actor_id` with typed trigger payload (`FR-AUTO-277`).
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run_plugin_triggered_automation(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        event: crate::ports::repository::PluginTriggerInvocation<'_>,
        now: i64,
        plugins: Answers<'_>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        self.append(
            id,
            actor_id,
            Change::Automation {
                id: automation_id,
                trigger: AutomationTrigger::Plugin {
                    installation_id: event.installation_id,
                    trigger: event.trigger,
                    inputs_json: event.inputs_json,
                    payload: event.payload,
                },
                now,
                plugins,
            },
        )
        .await
    }

    /// Runs the poll-deadline automation `automation_id` on the cached document
    /// as `actor_id` (`DR-0102`, `FR-AUTO-306`).
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run_poll_deadline_automation(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        block_id: &str,
        deadline_iso: &str,
        expected_source: Option<(DocumentId, &str)>,
        now: i64,
        plugins: Answers<'_>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        self.append(
            id,
            actor_id,
            Change::Automation {
                id: automation_id,
                trigger: AutomationTrigger::PollDeadline {
                    block_id,
                    deadline_iso,
                    expected_source,
                },
                now,
                plugins,
            },
        )
        .await
    }

    /// Records `trace` into `map:automation-traces` on the cached document
    /// under the server's CRDT client as `actor_id` (`DR-0096`, `FR-AUTO-287`).
    pub(crate) async fn record_automation_trace(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        trace: &AutomationTrace,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.append(
            id,
            actor_id,
            Change::RecordAutomationTrace {
                automation_id,
                trace,
            },
        )
        .await
        .map(|outcome| outcome.map(|(outcome, _)| outcome))
    }

    /// The body of `append_update`, `apply_command`, `run_automation`, and
    /// `record_automation_trace`.
    async fn append(
        &self,
        id: DocumentId,
        actor_id: UserId,
        change: Change<'_>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        let slot = self.touch(id);
        let result = async {
            let mut guard = slot.entry.lock().await;
            let mut reloaded = false;
            loop {
                // A failed or refused attempt leaves the slot empty once the
                // change was made in memory.
                match self.append_once(&mut guard, id, actor_id, change).await? {
                    Ok(event) => return Ok(event),
                    Err(Appended::Missing) => return Ok(None),
                    Err(Appended::Trashed) => return Err(RepositoryError::DocumentTrashed),
                    // Written to by something else; start over from the log.
                    Err(Appended::Stale) if !reloaded => reloaded = true,
                    Err(Appended::Stale | Appended::Stored { .. }) => {
                        return Err(RepositoryError::storage(
                            "The document changed outside this server",
                        )(format!(
                            "document {id} is ahead of its cached state"
                        )));
                    }
                }
            }
        }
        .await;
        self.finish(id, slot);
        result
    }

    /// One attempt of `append`. `Ok(Err(_))` is the store's refusal.
    async fn append_once(
        &self,
        guard: &mut Option<Entry>,
        id: DocumentId,
        actor_id: UserId,
        change: Change<'_>,
    ) -> RepositoryResult<Result<Option<AppendOutcome>, Appended>> {
        let Some(entry) = self.fill(guard, id).await? else {
            return Ok(Ok(None));
        };
        let mut claims: Vec<(u64, Option<UserId>)> = Vec::new();
        let mut run = None;
        // A decoded update is not `Send`: it must not live across an await.
        let (mut entry, applied) = {
            let change = match change {
                Change::Update(update) => {
                    // Refused before anything is applied, the update leaves
                    // the cached document in its slot
                    // (`NFR-RELIABILITY-016`, `FR-COLLAB-021`).
                    let update =
                        decode_update(update).map_err(RepositoryError::from_update_error)?;
                    entry
                        .document
                        .check_update(&update)
                        .map_err(RepositoryError::from_update_error)?;
                    // FR-COLLAB-024: the update writes under the actor's
                    // own CRDT clients, or under ones nobody wrote under.
                    claims = claim_clients(
                        &entry.clients,
                        update.clients(),
                        Some(actor_id),
                        entry.document.held_clocks(),
                    )?
                    .into_iter()
                    .map(|client| (client, Some(actor_id)))
                    .collect();
                    Checked::Update(update)
                }
                Change::Command(command) => Checked::Command(command),
                Change::Automation {
                    id,
                    trigger,
                    now,
                    plugins,
                } => Checked::Automation {
                    id,
                    trigger,
                    now,
                    plugins,
                },
                Change::RecordAutomationTrace {
                    automation_id,
                    trace,
                } => Checked::RecordAutomationTrace {
                    automation_id,
                    trace,
                },
            };
            if !matches!(change, Checked::Update(_)) {
                // The server's own edit is made under the cached copy's
                // client, which is the server's.
                let client = entry.document.client_id();
                match entry.clients.get(&client) {
                    None => claims.push((client, None)),
                    Some(None) => {}
                    // The cached copy drew a client id a member wrote
                    // under. That is no fault of the caller's: the copy is
                    // let go, and the one loaded in its place draws
                    // another.
                    Some(Some(_)) => {
                        guard.take();
                        return Ok(Err(Appended::Stale));
                    }
                }
            }
            // Out of the slot until the log holds the change: an error, a
            // refusal, a panic, or a dropped future leaves the slot empty
            // rather than holding a change the log lacks.
            let Some(mut entry) = guard.take() else {
                return Ok(Ok(None));
            };
            let made = match change {
                Checked::Update(update) => {
                    apply(&mut entry.document, update)?.map_or(Made::Unchanged, Made::Changed)
                }
                Checked::Command(command) => edit(&mut entry.document, command)?,
                Checked::Automation {
                    id,
                    trigger,
                    now,
                    plugins,
                } => {
                    let (made, ran) =
                        run_automation(&mut entry.document, id, trigger, actor_id, now, plugins)?;
                    run = ran;
                    made
                }
                Checked::RecordAutomationTrace {
                    automation_id,
                    trace,
                } => record_automation_trace(&mut entry.document, automation_id, trace)?,
            };
            match made {
                Made::Changed(applied) => {
                    // FR-COLLAB-022: a state no subscriber could be sent is
                    // not stored. An item a change adds takes its bytes; a
                    // deletion of a few bytes can split one item in three,
                    // each with a header of its own. So the state is at
                    // most what it was plus `SPLIT_GROWTH` times the
                    // change; it is measured only when that crosses the
                    // limit, or was never known.
                    let limit = self.inner.max_state_bytes;
                    let known = entry
                        .state_bytes
                        .or_else(|| entry.encoded.as_ref().map(|encoded| encoded.len()));
                    let measure = |entry: &Entry| entry.document.encode_state().len();
                    let mut size = known.map_or_else(
                        || measure(&entry),
                        |before| {
                            before.saturating_add(applied.delta.len().saturating_mul(SPLIT_GROWTH))
                        },
                    );
                    if known.is_some() && size > limit {
                        size = measure(&entry);
                    }
                    if size > limit {
                        // The entry is dropped with the change it holds.
                        return Err(RepositoryError::DocumentTooLarge);
                    }
                    entry.state_bytes = Some(size);
                    // The document moved on: the next read encodes it again.
                    entry.encoded = None;
                    (entry, applied)
                }
                // The document already held all of it: nothing to store,
                // and the entry goes back as it was (`FR-COLLAB-020`).
                Made::Unchanged => {
                    let last_event_id = entry.last_event_id;
                    *guard = Some(entry);
                    return Ok(Ok(Some((UpdateOutcome::Unchanged { last_event_id }, run))));
                }
                // A command refused before it changed anything leaves the
                // entry as it was.
                Made::Refused(error) => {
                    *guard = Some(entry);
                    return Err(error);
                }
            }
        };
        let appended = self
            .inner
            .store
            .append(Append {
                id,
                created_at: entry.created_at,
                actor_id,
                update: &applied.delta,
                after_event_id: entry.last_event_id,
                properties: applied.properties.as_ref(),
                mentions: applied.mentions.as_deref(),
                commenters: applied.commenters.as_deref(),
                automations: applied.automations.as_deref(),
                claims: &claims,
            })
            .await?;
        let Appended::Stored {
            event_id,
            created_at,
        } = appended
        else {
            return Ok(Err(appended));
        };
        entry.last_event_id = event_id;
        entry.tail.push(event_id);
        entry.dirty = true;
        entry.newest_update_at = Some(created_at);
        entry.clients.extend(claims);
        *guard = Some(entry);
        Ok(Ok(Some((
            UpdateOutcome::Stored(DocumentUpdate {
                id: event_id,
                actor_id,
                created_at,
                update: applied.delta,
                section_changes: applied.section_changes,
            }),
            run,
        ))))
    }

    /// Writes back the entry in `guard` if it is dirty. An entry whose
    /// document is gone, or was written back by someone else, is dropped.
    async fn write_back(
        &self,
        guard: &mut Option<Entry>,
        id: DocumentId,
    ) -> RepositoryResult<WrittenBack> {
        let Some(entry) = guard.as_mut().filter(|entry| entry.dirty) else {
            return Ok(WrittenBack::Clean);
        };
        // The store may merge log events this copy lacks into it.
        entry.encoded = None;
        entry.state_bytes = None;
        let wrote = self
            .inner
            .store
            .write_back(WriteBack {
                id,
                created_at: entry.created_at,
                document: &mut entry.document,
                snapshot_event_id: entry.snapshot_event_id,
                tail: &entry.tail,
                newest_update_at: entry.newest_update_at,
            })
            .await?;
        match wrote {
            WroteBack::Stored {
                event_id,
                state_bytes,
            } => {
                // Measured for the snapshot: no need to measure it again.
                entry.state_bytes = Some(state_bytes);
                entry.snapshot_event_id = event_id;
                entry.last_event_id = entry.last_event_id.max(event_id);
                entry.tail.clear();
                entry.dirty = false;
                entry.newest_update_at = None;
                Ok(WrittenBack::Written)
            }
            WroteBack::Moved | WroteBack::Gone => {
                *guard = None;
                Ok(WrittenBack::Dropped)
            }
        }
    }

    /// Drops `id`'s slot if it is empty and only the caller holds it.
    fn remove_if_empty(&self, id: DocumentId, slot: &Arc<Slot>) {
        let mut index = self.index();
        if index.only_caller_holds(id, slot)
            && slot.entry.try_lock().is_ok_and(|entry| entry.is_none())
        {
            index.remove(id);
        }
    }

    /// Lets go of `id`, picked while nobody else held its `slot` and last
    /// used at `used`. Returns whether it is gone. It stays while a request
    /// has it or touched it since it was picked, and while it has updates
    /// to store: only a flush writes back (`NFR-RELIABILITY-009`).
    fn release(&self, id: DocumentId, slot: &Arc<Slot>, used: u64) -> bool {
        let Ok(mut guard) = slot.entry.try_lock() else {
            return false;
        };
        if guard.as_ref().is_some_and(|entry| entry.dirty) {
            return false;
        }
        let mut index = self.index();
        if index.only_caller_holds(id, slot)
            && index
                .slots
                .get(&id)
                .is_some_and(|indexed| indexed.used == used)
        {
            *guard = None;
            index.remove(id);
            true
        } else {
            false
        }
    }

    /// Lets go of the least recently used documents that can go, other
    /// than `keep`, until at most the capacity remain
    /// (`NFR-RELIABILITY-008`). One with updates to store stays until a
    /// flush has stored them.
    fn evict(&self, keep: Option<DocumentId>) {
        // One pass over the candidates, least recently used first: each is
        // tried once, however many cannot go.
        let (mut excess, candidates) = {
            let index = self.index();
            let excess = index.slots.len().saturating_sub(self.inner.capacity);
            if excess == 0 {
                return;
            }
            let candidates: Vec<(DocumentId, Arc<Slot>, u64)> = index
                .order
                .values()
                .filter(|id| Some(**id) != keep)
                .filter_map(|id| {
                    let indexed = index.slots.get(id)?;
                    (Arc::strong_count(&indexed.slot) == 1)
                        .then(|| (*id, indexed.slot.clone(), indexed.used))
                })
                .collect();
            (excess, candidates)
        };
        for (id, slot, used) in candidates {
            if excess == 0 {
                return;
            }
            if self.release(id, &slot, used) {
                excess -= 1;
            }
        }
    }

    /// Lets go of every document nobody is using that was last used
    /// `idle_after` or longer before `now` and has nothing to store
    /// (`NFR-RELIABILITY-014`). Returns how many went.
    pub(crate) fn release_idle(&self, idle_after: Duration, now: Instant) -> usize {
        let idle: Vec<(DocumentId, Arc<Slot>, u64)> = {
            let index = self.index();
            index
                .order
                .values()
                .map_while(|id| {
                    let indexed = index.slots.get(id)?;
                    (now.saturating_duration_since(indexed.used_at) >= idle_after)
                        .then_some((*id, indexed))
                })
                .filter(|(_, indexed)| Arc::strong_count(&indexed.slot) == 1)
                .map(|(id, indexed)| (id, indexed.slot.clone(), indexed.used))
                .collect()
        };
        idle.into_iter()
            .filter(|(id, slot, used)| self.release(*id, slot, *used))
            .count()
    }

    /// Writes back every dirty document, one at a time, waiting for each to
    /// be free, then evicts down to the capacity. A failure is logged and
    /// leaves the document cached and dirty for the next flush.
    pub(crate) async fn flush(&self) -> Flushed {
        let ids: Vec<DocumentId> = self.index().slots.keys().copied().collect();
        let mut flushed = Flushed::default();
        for id in ids {
            let Some(slot) = self
                .index()
                .slots
                .get(&id)
                .map(|indexed| indexed.slot.clone())
            else {
                continue;
            };
            let mut guard = slot.entry.lock().await;
            let written = self.write_back(&mut guard, id).await;
            drop(guard);
            match written {
                Ok(WrittenBack::Written) => flushed.written += 1,
                Ok(WrittenBack::Clean) => {}
                Ok(WrittenBack::Dropped) => self.remove_if_empty(id, &slot),
                Err(error) => {
                    flushed.failed += 1;
                    tracing::warn!(
                        error = &error as &dyn std::error::Error,
                        %id,
                        "Failed to write back a document; retrying at the next flush"
                    );
                }
            }
        }
        self.evict(None);
        flushed
    }

    /// Forgets documents without writing them back: purged ones
    /// (`NFR-RELIABILITY-013`), and one whose content type changed, which
    /// the next use loads and declares again (DR-0068 6a-3b); every update
    /// a cached copy holds is in the log already. A request still using one
    /// finds a purged one gone in the store; the store's `created_at` check
    /// keeps a stale copy off a new document that reuses the id.
    pub(crate) fn discard(&self, ids: impl IntoIterator<Item = DocumentId>) {
        let mut index = self.index();
        for id in ids {
            if let Some(slot) = index.remove(id)
                && let Ok(mut entry) = slot.entry.try_lock()
            {
                *entry = None;
            }
        }
    }

    /// One tick of the write-back task: flush, then let go of what has
    /// been idle for `idle_after` (`NFR-RELIABILITY-010`,
    /// `NFR-RELIABILITY-014`).
    pub(crate) async fn maintain(&self, idle_after: Duration, now: Instant) -> Flushed {
        let flushed = self.flush().await;
        let released = self.release_idle(idle_after, now);
        if released > 0 {
            tracing::debug!(released, "Let go of idle documents");
        }
        flushed
    }

    /// Runs [`Self::maintain`] every `interval`, starting one interval from
    /// now, until the runtime stops.
    pub(crate) fn spawn_flush(
        &self,
        interval: Duration,
        idle_after: Duration,
    ) -> tokio::task::JoinHandle<()> {
        let cache = self.clone();
        tokio::spawn(async move {
            let mut ticks =
                tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                // Each tick is a task of its own, so a panic in one is
                // reported and the next tick runs as usual: without the
                // flush nothing changed would be stored or let go again.
                let span = tracing::debug_span!(
                    "document_cache.flush",
                    written = tracing::field::Empty,
                    failed = tracing::field::Empty,
                );
                let tick = tokio::spawn({
                    let cache = cache.clone();
                    async move {
                        let flushed = cache.maintain(idle_after, Instant::now()).await;
                        tracing::Span::current().record("written", flushed.written);
                        tracing::Span::current().record("failed", flushed.failed);
                        flushed
                    }
                    .instrument(span)
                });
                match tick.await {
                    Ok(flushed) if flushed.failed > 0 => tracing::warn!(
                        written = flushed.written,
                        failed = flushed.failed,
                        "Some documents could not be written back"
                    ),
                    Ok(_) => {}
                    Err(error) => tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "A document write-back tick failed; the next one runs as usual"
                    ),
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
