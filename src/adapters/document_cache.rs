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
use planrs_automation::Answers;
use serde_json::{Map, Value};
use tracing::Instrument;

use crate::{
    crdt::{AutomationRun, ClientUpdate, CrdtDocument, crdt_properties, decode_update},
    ports::repository::{
        ClientOwners, DocumentCommand, DocumentId, DocumentSectionChange, DocumentUpdate,
        LoadedDocument, MAX_DOCUMENT_STATE_BYTES, RepositoryError, RepositoryResult,
        ScheduledAutomation, UpdateOutcome, UserId, claim_clients, scheduled_automations,
        tagged_members,
    },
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
    /// The scheduled automations, when the change touched the document's
    /// automations (`FR-AUTO-021`).
    automations: Option<Vec<ScheduledAutomation>>,
}

/// A change to append to a document's log.
#[derive(Clone, Copy)]
enum Change<'a> {
    /// A client's encoded update.
    Update(&'a [u8]),
    /// An edit the server makes itself (`NFR-RELIABILITY-018`).
    Command(&'a DocumentCommand),
    /// The run of a scheduled automation, an edit the server makes itself
    /// (`FR-AUTO-020`); `now` is milliseconds since the Unix epoch, and
    /// `plugins` the catalog it calls by and what its plugin calls answered
    /// so far (DR-0073).
    Automation {
        id: &'a str,
        now: i64,
        plugins: Answers<'a>,
    },
}

/// A [`Change`] ready to make: an update decoded and checked.
enum Checked<'a> {
    Update(ClientUpdate),
    Command(&'a DocumentCommand),
    Automation {
        id: &'a str,
        now: i64,
        plugins: Answers<'a>,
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
/// what the run wrote (`FR-AUTO-020`). A run that wrote nothing, because a
/// condition did not hold, it failed, or every value was already there,
/// leaves `document` as it was, as does one that stopped at a plugin call
/// it has no answer for (DR-0073).
fn run_automation(
    document: &mut CrdtDocument,
    id: &str,
    now: i64,
    plugins: Answers<'_>,
) -> RepositoryResult<(Made, Option<AutomationRun>)> {
    match document
        .edit_and_encode_delta(|document| document.run_scheduled_automation_with(id, now, plugins))
    {
        (Ok(run), Some(delta)) => Ok((applied(document, delta).map(Made::Changed)?, Some(run))),
        (Ok(run), None) => Ok((Made::Unchanged, Some(run))),
        (Err(error), None) => Ok((
            Made::Refused(RepositoryError::InvalidCommand(error.to_string())),
            None,
        )),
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
    // FR-AUTO-021: the scheduled automations, likewise only when the
    // document's automations changed.
    let automations = document
        .take_automations_changed()
        .then(|| scheduled_automations(document));
    Ok(Applied {
        delta,
        section_changes,
        properties,
        mentions,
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
                now,
                plugins,
            },
        )
        .await
    }

    /// The body of `append_update`, `apply_command`, and `run_automation`.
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
                Change::Automation { id, now, plugins } => Checked::Automation { id, now, plugins },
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
                Checked::Automation { id, now, plugins } => {
                    let (made, ran) = run_automation(&mut entry.document, id, now, plugins)?;
                    run = ran;
                    made
                }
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
                let tick = tokio::spawn({
                    let cache = cache.clone();
                    async move { cache.maintain(idle_after, Instant::now()).await }
                        .instrument(tracing::debug_span!("document_cache.flush"))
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
mod tests {
    use std::{
        collections::{BTreeMap, BTreeSet},
        sync::atomic::{AtomicBool, Ordering},
    };

    use serde_json::json;

    use super::*;
    use crate::crdt::{SectionType, SetSection};
    use planrs_automation::plugins::{PluginAnswers, PluginCatalog};

    /// No plugin and no answer.
    fn no_plugins() -> Answers<'static> {
        static CATALOG: std::sync::LazyLock<PluginCatalog> =
            std::sync::LazyLock::new(PluginCatalog::default);
        static ANSWERS: std::sync::LazyLock<PluginAnswers> =
            std::sync::LazyLock::new(PluginAnswers::new);
        Answers {
            catalog: &CATALOG,
            answers: &ANSWERS,
        }
    }

    struct Row {
        created_at: DateTime<Utc>,
        snapshot: Vec<u8>,
        snapshot_event_id: i64,
        trashed: bool,
        updated_at: DateTime<Utc>,
        properties: Option<Map<String, Value>>,
        clients: ClientOwners,
        /// The members the document tags, as the last append that carried
        /// them said.
        mentions: Vec<UserId>,
        /// The scheduled automations `(id, every_minutes)`, as the last
        /// append that carried them said.
        automations: Vec<(String, Option<u32>)>,
    }

    #[derive(Default)]
    struct Tables {
        rows: HashMap<DocumentId, Row>,
        /// `(document, event id, update)` in event order.
        log: Vec<(DocumentId, i64, Vec<u8>)>,
        next_event: i64,
        loads: usize,
        /// How many appends carried a listing projection.
        projections: usize,
        /// How many appends carried the members a document tags.
        mention_projections: usize,
        /// How many appends carried a document's scheduled automations.
        automation_projections: usize,
        /// The ids of each `load_many` call, in call order.
        batch_loads: Vec<Vec<DocumentId>>,
        write_backs: Vec<DocumentId>,
    }

    impl Tables {
        /// The stored document of `id`, or the error a store gives for one
        /// whose snapshot does not decode.
        fn stored(&self, id: DocumentId) -> Option<RepositoryResult<StoredDocument>> {
            let row = self.rows.get(&id)?;
            let tail: Vec<(i64, Vec<u8>)> = self
                .log
                .iter()
                .filter(|(document, event, _)| *document == id && *event > row.snapshot_event_id)
                .map(|(_, event, update)| (*event, update.clone()))
                .collect();
            let updates: Vec<Vec<u8>> = tail.iter().map(|(_, update)| update.clone()).collect();
            let document = match CrdtDocument::restore(&row.snapshot, &updates) {
                Ok(document) => document,
                Err(error) => {
                    return Some(Err(RepositoryError::corrupt("Stored document is invalid")(
                        error,
                    )));
                }
            };
            Some(Ok(StoredDocument {
                document,
                created_at: row.created_at,
                snapshot_event_id: row.snapshot_event_id,
                snapshot_current: tail.is_empty(),
                tail: tail.into_iter().map(|(event, _)| event).collect(),
                newest_update_at: None,
                clients: row.clients.clone(),
            }))
        }
    }

    /// The store's rules over plain maps: the log is durable at once, a
    /// snapshot only when written back.
    #[derive(Default)]
    struct FakeStore {
        tables: Mutex<Tables>,
        fail_write_backs: AtomicBool,
        panic_write_backs: AtomicBool,
        /// While set, `load_many` says it started and waits to be released.
        hold_batches: AtomicBool,
        batch_started: tokio::sync::Notify,
        release_batch: tokio::sync::Notify,
    }

    impl FakeStore {
        fn tables(&self) -> MutexGuard<'_, Tables> {
            self.tables.lock().unwrap()
        }

        fn log_len(&self) -> usize {
            self.tables().log.len()
        }

        fn projections(&self) -> usize {
            self.tables().projections
        }

        fn properties(&self, id: DocumentId) -> Option<Map<String, Value>> {
            self.tables().rows[&id].properties.clone()
        }

        fn mention_projections(&self) -> usize {
            self.tables().mention_projections
        }

        fn mentions(&self, id: DocumentId) -> Vec<UserId> {
            self.tables().rows[&id].mentions.clone()
        }
    }

    #[async_trait::async_trait]
    impl DocumentStore for FakeStore {
        async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
            let mut tables = self.tables();
            tables.loads += 1;
            tables.stored(id).transpose()
        }

        async fn load_many(
            &self,
            ids: &[DocumentId],
        ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<StoredDocument>>> {
            if self.hold_batches.load(Ordering::Relaxed) {
                self.batch_started.notify_one();
                self.release_batch.notified().await;
            }
            let mut tables = self.tables();
            tables.batch_loads.push(ids.to_vec());
            Ok(ids
                .iter()
                .filter_map(|id| Some((*id, tables.stored(*id)?)))
                .collect())
        }

        async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended> {
            let mut tables = self.tables();
            let tables = &mut *tables;
            let Some(row) = tables
                .rows
                .get_mut(&append.id)
                .filter(|row| row.created_at == append.created_at)
            else {
                return Ok(Appended::Missing);
            };
            if row.trashed {
                return Ok(Appended::Trashed);
            }
            if tables.log.iter().any(|(document, event, _)| {
                *document == append.id && *event > append.after_event_id
            }) {
                return Ok(Appended::Stale);
            }
            tables.next_event += 1;
            let event_id = tables.next_event;
            tables
                .log
                .push((append.id, event_id, append.update.to_vec()));
            // As the SQL store: no projection leaves the stored one.
            if let Some(properties) = append.properties {
                row.properties = Some(properties.clone());
                tables.projections += 1;
            }
            if let Some(mentions) = append.mentions {
                row.mentions = mentions.to_vec();
                tables.mention_projections += 1;
            }
            if let Some(automations) = append.automations {
                row.automations = automations
                    .iter()
                    .map(|automation| (automation.id.clone(), automation.every_minutes))
                    .collect();
                tables.automation_projections += 1;
            }
            row.clients.extend(append.claims.iter().copied());
            Ok(Appended::Stored {
                event_id,
                created_at: Utc::now(),
            })
        }

        async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
            assert!(
                !self.panic_write_backs.load(Ordering::Relaxed),
                "write-back panicked"
            );
            if self.fail_write_backs.load(Ordering::Relaxed) {
                return Err(RepositoryError::storage("Failed to write back")(
                    "lock timeout".to_string(),
                ));
            }
            let mut tables = self.tables();
            let tables = &mut *tables;
            tables.write_backs.push(write.id);
            let Some(row) = tables
                .rows
                .get_mut(&write.id)
                .filter(|row| row.created_at == write.created_at)
            else {
                return Ok(WroteBack::Gone);
            };
            if let Some(at) = write.newest_update_at {
                row.updated_at = row.updated_at.max(at);
            }
            if row.snapshot_event_id != write.snapshot_event_id {
                return Ok(WroteBack::Moved);
            }
            let stored = row.snapshot_event_id;
            let mut event_id = stored;
            for (_, event, update) in tables
                .log
                .iter()
                .filter(|(document, event, _)| *document == write.id && *event > stored)
            {
                if !write.tail.contains(event) {
                    write.document.merge_stored_update(update).unwrap();
                }
                event_id = *event;
            }
            row.snapshot = write.document.encode_state();
            row.snapshot_event_id = event_id;
            Ok(WroteBack::Stored {
                event_id,
                state_bytes: row.snapshot.len(),
            })
        }
    }

    fn cache(capacity: usize) -> DocumentCache<FakeStore> {
        DocumentCache::new(FakeStore::default(), capacity)
    }

    /// A stored page with no properties, created at `created_at`.
    fn row(created_at: DateTime<Utc>) -> Row {
        let mut page = CrdtDocument::new();
        page.define_shape("page".into(), BTreeMap::new()).unwrap();
        Row {
            created_at,
            snapshot: page.encode_state(),
            snapshot_event_id: 0,
            trashed: false,
            updated_at: created_at,
            properties: None,
            clients: ClientOwners::new(),
            mentions: Vec::new(),
            automations: Vec::new(),
        }
    }

    fn create(cache: &DocumentCache<FakeStore>) -> DocumentId {
        let id = DocumentId::new();
        cache.store().tables().rows.insert(id, row(Utc::now()));
        id
    }

    /// Hard-deletes a document and its log, as a purge does.
    fn purge(cache: &DocumentCache<FakeStore>, id: DocumentId) {
        let mut tables = cache.store().tables();
        tables.rows.remove(&id);
        tables.log.retain(|(document, _, _)| *document != id);
    }

    /// An update that sets one property on top of `state`.
    fn edit(state: &CrdtDocument, name: &str, value: &Value) -> Vec<u8> {
        let mut document = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
        let before = state.state_vector();
        document.set_property(name, value).unwrap();
        document.encode_state_since(&before)
    }

    async fn set(
        cache: &DocumentCache<FakeStore>,
        id: DocumentId,
        name: &str,
        value: Value,
    ) -> i64 {
        let loaded = cache.load(id).await.unwrap().unwrap();
        cache
            .append_update(id, UserId::new(), &edit(loaded.document(), name, &value))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored")
            .id
    }

    async fn property(
        cache: &DocumentCache<FakeStore>,
        id: DocumentId,
        name: &str,
    ) -> Option<Value> {
        cache
            .load(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_properties()
            .unwrap()
            .get(name)
            .cloned()
    }

    fn loads(cache: &DocumentCache<FakeStore>) -> usize {
        cache.store().tables().loads
    }

    fn write_backs(cache: &DocumentCache<FakeStore>) -> Vec<DocumentId> {
        cache.store().tables().write_backs.clone()
    }

    // NFR-RELIABILITY-007
    #[tokio::test]
    async fn reads_and_writes_of_a_cached_document_do_not_load_it_again() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "title", json!("One")).await;
        set(&cache, id, "title", json!("Two")).await;
        assert_eq!(property(&cache, id, "title").await, Some(json!("Two")));
        assert_eq!(loads(&cache), 1);
    }

    /// The title of a document a batch served.
    fn title_of(loaded: &RepositoryResult<LoadedDocument>) -> Option<Value> {
        loaded
            .as_ref()
            .expect("the document is served")
            .document()
            .get_properties()
            .unwrap()
            .get("title")
            .cloned()
    }

    // NFR-WS-005: a batch serves the cached documents from memory and reads
    // every other one with one store call; a document that does not exist
    // is left out and takes no place in the cache.
    #[tokio::test]
    async fn a_batch_reads_only_what_is_not_cached_and_in_one_store_call() {
        let cache = cache(8);
        let cached = create(&cache);
        set(&cache, cached, "title", json!("Cached")).await;
        let first = create(&cache);
        let second = create(&cache);
        let missing = DocumentId::new();
        assert_eq!(loads(&cache), 1);

        let loaded = cache
            .load_many(&[second, cached, missing, first, second])
            .await
            .unwrap();
        assert_eq!(loaded.len(), 3);
        assert!(!loaded.contains_key(&missing));
        assert_eq!(title_of(&loaded[&cached]), Some(json!("Cached")));
        assert_eq!(title_of(&loaded[&first]), None);
        assert_eq!(loads(&cache), 1, "nothing was read one at a time");
        let mut read = vec![first, second, missing];
        read.sort_unstable();
        assert_eq!(cache.store().tables().batch_loads, vec![read]);
        assert_eq!(cache.len(), 3, "the missing document takes no place");

        // Read once, they are all served from memory.
        let again = cache.load_many(&[first, second, cached]).await.unwrap();
        assert_eq!(again.len(), 3);
        assert_eq!(cache.store().tables().batch_loads.len(), 1);
        assert_eq!(loads(&cache), 1);
    }

    // FR-WS-015: a document of a batch whose stored state does not decode
    // fails alone, with the error a load of it alone gives, and is not
    // cached; the other documents of the batch are served.
    #[tokio::test]
    async fn a_document_that_does_not_decode_fails_alone_in_a_batch() {
        let cache = cache(8);
        let cached = create(&cache);
        set(&cache, cached, "title", json!("Cached")).await;
        let stored = create(&cache);
        let corrupt = create(&cache);
        let snapshot = std::mem::replace(
            &mut cache
                .store()
                .tables()
                .rows
                .get_mut(&corrupt)
                .unwrap()
                .snapshot,
            vec![0xff, 0xff, 0xff, 0xff, 0xff],
        );
        let alone = cache.load(corrupt).await.err().expect("a lone load fails");

        let loaded = cache
            .load_many(&[corrupt, stored, cached])
            .await
            .expect("the batch is read");
        assert_eq!(loaded.len(), 3);
        assert_eq!(title_of(&loaded[&cached]), Some(json!("Cached")));
        assert_eq!(title_of(&loaded[&stored]), None);
        let Err(error) = &loaded[&corrupt] else {
            panic!("the corrupt document is served");
        };
        assert!(
            matches!(error, RepositoryError::Corrupt { .. }),
            "{error:?}"
        );
        assert_eq!(error.to_string(), alone.to_string());
        assert_eq!(cache.len(), 2, "the corrupt document is not cached");

        // Mended in the store, it is read again with the next batch.
        cache
            .store()
            .tables()
            .rows
            .get_mut(&corrupt)
            .unwrap()
            .snapshot = snapshot;
        let mended = cache.load_many(&[corrupt, stored]).await.unwrap();
        assert_eq!(title_of(&mended[&corrupt]), None);
        assert_eq!(
            cache.store().tables().batch_loads.last(),
            Some(&vec![corrupt])
        );
    }

    // NFR-WS-005: a batch keeps the slots of the documents it reads locked
    // until the store has read them. A load and an update of one of them
    // wait for it, then go through, and what is read afterwards holds the
    // update.
    #[tokio::test]
    async fn a_load_and_an_update_wait_for_a_batch_that_reads_their_document() {
        let cache = cache(8);
        let ids = [create(&cache), create(&cache), create(&cache)];
        let id = ids[1];
        let update = {
            let tables = cache.store().tables();
            let state = CrdtDocument::restore(&tables.rows[&id].snapshot, &[]).unwrap();
            edit(&state, "title", &json!("Concurrent"))
        };
        cache.store().hold_batches.store(true, Ordering::Relaxed);
        let batch = tokio::spawn({
            let cache = cache.clone();
            async move { cache.load_many(&ids).await }
        });
        cache.store().batch_started.notified().await;
        let load = tokio::spawn({
            let cache = cache.clone();
            async move { cache.load(id).await }
        });
        let append = tokio::spawn({
            let cache = cache.clone();
            async move { cache.append_update(id, UserId::new(), &update).await }
        });
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert!(!load.is_finished(), "the load waits for the batch");
        assert!(!append.is_finished(), "the update waits for the batch");

        cache.store().hold_batches.store(false, Ordering::Relaxed);
        cache.store().release_batch.notify_one();
        let within = Duration::from_secs(5);
        let batch = tokio::time::timeout(within, batch)
            .await
            .expect("the batch finishes")
            .unwrap()
            .unwrap();
        assert_eq!(batch.len(), 3);
        assert_eq!(title_of(&batch[&id]), None);
        tokio::time::timeout(within, load)
            .await
            .expect("the load finishes")
            .unwrap()
            .unwrap()
            .unwrap();
        let event = tokio::time::timeout(within, append)
            .await
            .expect("the update finishes")
            .unwrap()
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");

        let after = cache.load_many(&ids).await.unwrap();
        assert_eq!(after[&id].as_ref().unwrap().last_event_id, event.id);
        assert_eq!(title_of(&after[&id]), Some(json!("Concurrent")));
        // The batch filled the slot the load and the update then used.
        assert_eq!(loads(&cache), 0);
        assert_eq!(cache.store().tables().batch_loads.len(), 1);
    }

    // NFR-RELIABILITY-001, NFR-RELIABILITY-012
    #[tokio::test]
    async fn an_update_is_in_the_log_with_its_projection_before_it_returns() {
        let cache = cache(4);
        let id = create(&cache);
        let event = set(&cache, id, "title", json!("Logged")).await;
        let tables = cache.store().tables();
        assert!(
            tables
                .log
                .iter()
                .any(|(document, logged, _)| *document == id && *logged == event)
        );
        assert_eq!(
            tables.rows[&id]
                .properties
                .as_ref()
                .and_then(|properties| properties.get("title")),
            Some(&json!("Logged"))
        );
        // Nothing was written back yet: the snapshot is the empty one.
        assert_eq!(tables.rows[&id].snapshot_event_id, 0);
        assert!(tables.write_backs.is_empty());
    }

    // NFR-RELIABILITY-001: what the log holds is the document, also when the
    // cache is gone before any write-back, as after a crash.
    #[tokio::test]
    async fn a_new_cache_rebuilds_unflushed_updates_from_the_log() {
        let first = cache(4);
        let id = create(&first);
        set(&first, id, "title", json!("Unflushed")).await;
        let restarted = DocumentCache::new(
            FakeStore {
                tables: Mutex::new(std::mem::take(&mut *first.store().tables())),
                ..FakeStore::default()
            },
            4,
        );
        assert_eq!(
            property(&restarted, id, "title").await,
            Some(json!("Unflushed"))
        );
    }

    // NFR-RELIABILITY-008: past the capacity, a request lets go of the least
    // recently used document, and waits on no storage to do it.
    #[tokio::test]
    async fn a_request_lets_go_of_the_least_recently_used_document() {
        let cache = cache(2);
        let first = create(&cache);
        let second = create(&cache);
        let third = create(&cache);
        property(&cache, first, "title").await;
        property(&cache, second, "title").await;
        // Using the first makes the second the least recently used.
        property(&cache, first, "title").await;
        property(&cache, third, "title").await;

        assert_eq!(cache.len(), 2);
        assert!(write_backs(&cache).is_empty());
        let before = loads(&cache);
        property(&cache, first, "title").await;
        assert_eq!(loads(&cache), before, "the first stayed");
        property(&cache, second, "title").await;
        assert_eq!(loads(&cache), before + 1, "the second was let go");
    }

    // NFR-RELIABILITY-008, NFR-RELIABILITY-009: a document with updates to
    // store stays past the capacity until a flush stores them, then goes.
    #[tokio::test]
    async fn a_changed_document_goes_once_a_flush_has_stored_it() {
        let cache = cache(2);
        let first = create(&cache);
        let second = create(&cache);
        let third = create(&cache);
        set(&cache, first, "title", json!("First")).await;
        set(&cache, second, "title", json!("Second")).await;
        property(&cache, first, "title").await;
        set(&cache, third, "title", json!("Third")).await;
        assert_eq!(cache.len(), 3, "no changed document was let go unstored");
        assert!(write_backs(&cache).is_empty());

        assert_eq!(
            cache.flush().await,
            Flushed {
                written: 3,
                failed: 0
            }
        );
        assert_eq!(cache.len(), 2);
        let before = loads(&cache);
        assert_eq!(
            property(&cache, second, "title").await,
            Some(json!("Second"))
        );
        assert_eq!(loads(&cache), before + 1, "the least recently used went");
    }

    // NFR-RELIABILITY-008: a document a request is using stays.
    #[tokio::test]
    async fn a_document_in_use_is_not_evicted() {
        let cache = cache(1);
        let busy = create(&cache);
        let other = create(&cache);
        property(&cache, busy, "title").await;
        // A request in the middle of using `busy`.
        let in_use = cache.touch(busy);
        let guard = in_use.entry.lock().await;
        property(&cache, other, "title").await;
        assert_eq!(cache.len(), 2, "over capacity while the document is in use");
        drop(guard);
        cache.finish(busy, in_use);
        assert_eq!(cache.len(), 1);
        let before = loads(&cache);
        property(&cache, busy, "title").await;
        assert_eq!(loads(&cache), before, "the busy document stayed");
    }

    // NFR-RELIABILITY-009
    #[tokio::test]
    async fn a_document_whose_write_back_fails_stays_until_a_later_flush() {
        let cache = cache(1);
        let kept = create(&cache);
        let other = create(&cache);
        set(&cache, kept, "title", json!("Kept")).await;
        cache
            .store()
            .fail_write_backs
            .store(true, Ordering::Relaxed);
        property(&cache, other, "title").await;
        assert_eq!(cache.len(), 2, "the changed document was not let go");

        assert_eq!(
            cache.flush().await,
            Flushed {
                written: 0,
                failed: 1
            }
        );
        assert_eq!(cache.len(), 1, "only the unchanged one could go");
        cache
            .store()
            .fail_write_backs
            .store(false, Ordering::Relaxed);
        assert_eq!(
            cache.flush().await,
            Flushed {
                written: 1,
                failed: 0
            }
        );
        assert!(cache.store().tables().rows[&kept].snapshot_event_id > 0);
    }

    // NFR-RELIABILITY-010, NFR-RELIABILITY-011
    #[tokio::test]
    async fn a_flush_writes_back_each_changed_document_once() {
        let cache = cache(4);
        let first = create(&cache);
        let second = create(&cache);
        let unchanged = create(&cache);
        let event = set(&cache, first, "title", json!("First")).await;
        set(&cache, second, "title", json!("Second")).await;
        property(&cache, unchanged, "title").await;

        assert_eq!(
            cache.flush().await,
            Flushed {
                written: 2,
                failed: 0
            }
        );
        assert_eq!(cache.flush().await, Flushed::default());
        let tables = cache.store().tables();
        assert_eq!(tables.rows[&first].snapshot_event_id, event);
        let snapshot = CrdtDocument::restore(&tables.rows[&first].snapshot, &[]).unwrap();
        assert_eq!(
            snapshot.get_properties().unwrap().get("title"),
            Some(&json!("First"))
        );
    }

    // NFR-RELIABILITY-005: an event another writer appended, which the
    // cached copy never saw, is merged into the snapshot instead of being
    // skipped by it, and into the cached copy too.
    #[tokio::test]
    async fn a_write_back_merges_the_events_its_copy_lacks() {
        let cache = cache(4);
        let id = create(&cache);
        let loaded = cache.load(id).await.unwrap().unwrap();
        let foreign = {
            let foreign = edit(loaded.document(), "status", &json!("foreign"));
            let mut tables = cache.store().tables();
            tables.next_event += 1;
            let event = tables.next_event;
            tables.log.push((id, event, foreign));
            event
        };
        // Ours lands after the foreign one, without the copy having seen it.
        let ours = {
            let ours = edit(loaded.document(), "title", &json!("Ours"));
            let slot = cache.touch(id);
            let mut guard = slot.entry.lock().await;
            let entry = guard.as_mut().unwrap();
            entry.document.merge_stored_update(&ours).unwrap();
            let mut tables = cache.store().tables();
            tables.next_event += 1;
            let event = tables.next_event;
            tables.log.push((id, event, ours));
            entry.tail.push(event);
            entry.last_event_id = event;
            entry.dirty = true;
            event
        };
        assert!(ours > foreign);

        assert_eq!(
            cache.flush().await,
            Flushed {
                written: 1,
                failed: 0
            }
        );
        {
            let tables = cache.store().tables();
            assert_eq!(tables.rows[&id].snapshot_event_id, ours);
            let snapshot = CrdtDocument::restore(&tables.rows[&id].snapshot, &[]).unwrap();
            let properties = snapshot.get_properties().unwrap();
            assert_eq!(properties.get("status"), Some(&json!("foreign")));
            assert_eq!(properties.get("title"), Some(&json!("Ours")));
        }
        assert_eq!(property(&cache, id, "status").await, Some(json!("foreign")));
    }

    // NFR-RELIABILITY-010
    #[tokio::test]
    async fn the_flush_task_writes_back_every_interval() {
        let cache = cache(4);
        let id = create(&cache);
        let task = cache.spawn_flush(Duration::from_millis(100), DEFAULT_IDLE_AFTER);
        set(&cache, id, "title", json!("Timed")).await;
        assert!(
            write_backs(&cache).is_empty(),
            "nothing before the interval"
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while write_backs(&cache).is_empty() {
            assert!(Instant::now() < deadline, "the flush task never ran");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(write_backs(&cache), vec![id]);
        set(&cache, id, "title", json!("Again")).await;
        while write_backs(&cache).len() < 2 {
            assert!(Instant::now() < deadline, "the flush task stopped");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        task.abort();
    }

    // NFR-RELIABILITY-014, NFR-RELIABILITY-009: what nobody used for the
    // idle time is stored and let go; what was used since stays.
    #[tokio::test]
    async fn documents_idle_for_the_idle_time_are_stored_and_let_go() {
        let idle_after = Duration::from_mins(5);
        let cache = cache(8);
        let changed = create(&cache);
        let read = create(&cache);
        let recent = create(&cache);
        set(&cache, changed, "title", json!("Changed")).await;
        property(&cache, read, "title").await;
        let between = Instant::now();
        tokio::time::sleep(Duration::from_millis(2)).await;
        property(&cache, recent, "title").await;

        // Not idle long enough yet; the flush still stores the change.
        cache
            .maintain(idle_after, between + Duration::from_secs(299))
            .await;
        assert_eq!(cache.len(), 3);
        assert_eq!(write_backs(&cache), vec![changed]);

        cache.maintain(idle_after, between + idle_after).await;
        assert_eq!(cache.len(), 1, "only the recently used document stays");
        assert!(cache.store().tables().rows[&changed].snapshot_event_id > 0);

        let before = loads(&cache);
        assert_eq!(
            property(&cache, changed, "title").await,
            Some(json!("Changed"))
        );
        assert_eq!(property(&cache, recent, "title").await, None);
        assert_eq!(
            loads(&cache),
            before + 1,
            "only the released document is loaded again"
        );
    }

    // NFR-RELIABILITY-014: a document a request is using stays, however long
    // it has been since it was touched.
    #[tokio::test]
    async fn an_idle_document_in_use_is_not_let_go() {
        let cache = cache(8);
        let busy = create(&cache);
        property(&cache, busy, "title").await;
        let in_use = cache.touch(busy);
        let guard = in_use.entry.lock().await;
        let later = Instant::now() + Duration::from_hours(1);
        assert_eq!(cache.release_idle(DEFAULT_IDLE_AFTER, later), 0);
        assert_eq!(cache.len(), 1);
        drop(guard);
        drop(in_use);
        assert_eq!(cache.release_idle(DEFAULT_IDLE_AFTER, later), 1);
        assert_eq!(cache.len(), 0);
    }

    // NFR-RELIABILITY-014, NFR-RELIABILITY-009: an idle document with
    // updates the flush could not store stays, and goes once they are.
    #[tokio::test]
    async fn an_idle_document_whose_write_back_fails_stays() {
        let cache = cache(8);
        let id = create(&cache);
        set(&cache, id, "title", json!("Kept")).await;
        let later = Instant::now() + Duration::from_hours(1);
        cache
            .store()
            .fail_write_backs
            .store(true, Ordering::Relaxed);
        assert_eq!(cache.release_idle(DEFAULT_IDLE_AFTER, later), 0);
        cache.maintain(DEFAULT_IDLE_AFTER, later).await;
        assert_eq!(cache.len(), 1);
        cache
            .store()
            .fail_write_backs
            .store(false, Ordering::Relaxed);
        cache.maintain(DEFAULT_IDLE_AFTER, later).await;
        assert_eq!(cache.len(), 0);
        assert!(cache.store().tables().rows[&id].snapshot_event_id > 0);
    }

    // NFR-RELIABILITY-014: the flush task lets go of idle documents itself.
    #[tokio::test]
    async fn the_flush_task_lets_go_of_idle_documents() {
        let cache = cache(8);
        let id = create(&cache);
        set(&cache, id, "title", json!("Idle")).await;
        let task = cache.spawn_flush(Duration::from_millis(50), Duration::from_millis(100));
        let deadline = Instant::now() + Duration::from_secs(5);
        while cache.len() > 0 {
            assert!(Instant::now() < deadline, "the idle document stayed");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(write_backs(&cache), vec![id]);
        task.abort();
    }

    // A snapshot written by someone else since the copy was built may hold
    // events the copy lacks: the write-back stores nothing over it, and the
    // copy is dropped and loaded again.
    #[tokio::test]
    async fn a_write_back_over_someone_elses_snapshot_drops_the_copy() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "title", json!("Ours")).await;
        let theirs = {
            let mut tables = cache.store().tables();
            let event = tables.log.last().unwrap().1;
            let row = tables.rows.get_mut(&id).unwrap();
            let mut snapshot = CrdtDocument::restore(&row.snapshot, &[]).unwrap();
            snapshot.set_property("title", &json!("Theirs")).unwrap();
            row.snapshot = snapshot.encode_state();
            row.snapshot_event_id = event;
            row.snapshot.clone()
        };
        assert_eq!(cache.flush().await, Flushed::default());
        assert_eq!(cache.len(), 0, "the copy was dropped");
        assert_eq!(cache.store().tables().rows[&id].snapshot, theirs);
        assert_eq!(property(&cache, id, "title").await, Some(json!("Theirs")));
    }

    // NFR-RELIABILITY-010: a tick that panics is reported, and the next
    // one stores what it could not.
    #[tokio::test]
    async fn the_flush_task_outlives_a_panicking_tick() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "title", json!("Kept")).await;
        cache
            .store()
            .panic_write_backs
            .store(true, Ordering::Relaxed);
        let task = cache.spawn_flush(Duration::from_millis(30), DEFAULT_IDLE_AFTER);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!task.is_finished(), "the flush task died with the tick");
        cache
            .store()
            .panic_write_backs
            .store(false, Ordering::Relaxed);
        let deadline = Instant::now() + Duration::from_secs(5);
        while write_backs(&cache).is_empty() {
            assert!(Instant::now() < deadline, "no tick ran after the panic");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        task.abort();
    }

    /// An update that writes a structural key into the CRDT properties, as
    /// only a peer bypassing the validating API can: it decodes and passes
    /// `check_update`, and is refused once applied.
    fn structural_edit(state: &CrdtDocument) -> Vec<u8> {
        use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
        let peer = yrs::Doc::new();
        let properties = peer.get_or_insert_map(crate::crdt::PROPERTIES_ROOT);
        peer.transact_mut()
            .apply_update(yrs::Update::decode_v1(&state.encode_state()).unwrap())
            .unwrap();
        let before = peer.transact().state_vector();
        properties.insert(&mut peer.transact_mut(), "content_type", "folder");
        peer.transact().encode_state_as_update_v1(&before)
    }

    /// Two updates one client made in a row, each on top of the last.
    fn consecutive_edits(state: &CrdtDocument) -> (Vec<u8>, Vec<u8>) {
        let mut client = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
        let before = client.state_vector();
        client.set_property("title", &json!("First")).unwrap();
        let first = client.encode_state_since(&before);
        let before = client.state_vector();
        client.set_property("title", &json!("Second")).unwrap();
        (first, client.encode_state_since(&before))
    }

    // NFR-RELIABILITY-002: a refused update leaves no trace in memory. One
    // refused after it was applied takes the cached state with it, so the
    // next use reads the store again.
    #[tokio::test]
    async fn a_refused_update_leaves_the_cached_state_as_stored() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "title", json!("Stored")).await;
        let loaded = cache.load(id).await.unwrap().unwrap();
        let error = cache
            .append_update(id, UserId::new(), &structural_edit(loaded.document()))
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::InvalidUpdate(_)),
            "{error:?}"
        );
        assert_eq!(loads(&cache), 1);
        assert_eq!(property(&cache, id, "title").await, Some(json!("Stored")));
        assert_eq!(loads(&cache), 2, "the applied copy was let go");
        assert_eq!(cache.store().tables().log.len(), 1);
    }

    // NFR-RELIABILITY-016: bytes that are not an update are refused before
    // anything is applied, so the cached document stays in memory.
    #[tokio::test]
    async fn undecodable_bytes_keep_the_cached_document() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "title", json!("Stored")).await;
        let error = cache
            .append_update(id, UserId::new(), b"not an update")
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::InvalidUpdate(_)),
            "{error:?}"
        );
        assert_eq!(property(&cache, id, "title").await, Some(json!("Stored")));
        assert_eq!(loads(&cache), 1, "the cached document was kept");
        assert_eq!(cache.store().tables().log.len(), 1);
    }

    // FR-COLLAB-021, NFR-RELIABILITY-016: an update that skips a change of
    // its client is refused as missing predecessors before it is applied:
    // nothing is stored and the cached document stays in memory.
    #[tokio::test]
    async fn an_update_missing_its_predecessors_is_refused_and_keeps_the_cache() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "status", json!("Stored")).await;
        let loaded = cache.load(id).await.unwrap().unwrap();
        let (first, second) = consecutive_edits(loaded.document());
        let writer = UserId::new();

        let error = cache.append_update(id, writer, &second).await.unwrap_err();
        assert!(
            matches!(error, RepositoryError::MissingPredecessors),
            "{error:?}"
        );
        assert_eq!(cache.store().tables().log.len(), 1);
        assert_eq!(property(&cache, id, "title").await, None);
        assert_eq!(loads(&cache), 1, "the cached document was kept");

        // Once what it depends on arrives, it is stored.
        for update in [first, second] {
            let outcome = cache
                .append_update(id, writer, &update)
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(outcome, UpdateOutcome::Stored(_)), "{outcome:?}");
        }
        assert_eq!(property(&cache, id, "title").await, Some(json!("Second")));
        assert_eq!(loads(&cache), 1);
    }

    // FR-COLLAB-020: an update the document already holds is answered with
    // the newest event and stored nowhere: no event in the log, and nothing
    // for the cache to write back.
    #[tokio::test]
    async fn a_replayed_update_is_answered_without_storing_anything() {
        let cache = cache(4);
        let id = create(&cache);
        let loaded = cache.load(id).await.unwrap().unwrap();
        let update = edit(loaded.document(), "title", &json!("Once"));
        let writer = UserId::new();
        let stored = cache
            .append_update(id, writer, &update)
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert_eq!(cache.flush().await.written, 1);

        let replayed = cache
            .append_update(id, writer, &update)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(replayed, UpdateOutcome::Unchanged { last_event_id } if last_event_id == stored.id),
            "{replayed:?}"
        );
        assert_eq!(replayed.event_id(), stored.id);
        assert_eq!(cache.store().tables().log.len(), 1, "nothing was appended");
        assert_eq!(
            cache.flush().await,
            Flushed::default(),
            "nothing to write back"
        );
        assert_eq!(write_backs(&cache), vec![id]);
        assert_eq!(property(&cache, id, "title").await, Some(json!("Once")));
        assert_eq!(loads(&cache), 1);
    }

    /// The sections of a task: a string title and a boolean `done`.
    fn task_sections() -> BTreeMap<String, SectionType> {
        BTreeMap::from([
            ("title".to_string(), SectionType::String),
            ("done".to_string(), SectionType::Boolean),
        ])
    }

    /// A stored task with no section set.
    fn create_task(cache: &DocumentCache<FakeStore>) -> DocumentId {
        let mut task = CrdtDocument::new();
        task.define_shape("task".into(), task_sections()).unwrap();
        let id = DocumentId::new();
        let mut row = row(Utc::now());
        row.snapshot = task.encode_state();
        cache.store().tables().rows.insert(id, row);
        id
    }

    fn set_section(section: &str, value: Value) -> DocumentCommand {
        DocumentCommand::SetSection(SetSection {
            section: section.into(),
            value,
        })
    }

    async fn section(
        cache: &DocumentCache<FakeStore>,
        id: DocumentId,
        name: &str,
    ) -> Option<Value> {
        cache
            .load(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_section(name)
            .unwrap()
    }

    /// The CRDT clients whose items `update` inserts.
    fn inserting_clients(update: &[u8]) -> BTreeSet<u64> {
        decode_update(update)
            .unwrap()
            .insertions(true)
            .iter()
            .map(|(client, _)| client.get())
            .collect()
    }

    // NFR-RELIABILITY-018, NFR-RELIABILITY-015: commands made on one cached
    // document are authored by its one CRDT client, and each stored update
    // holds only its own edit, however many changes the document holds.
    #[tokio::test]
    async fn commands_on_a_cached_document_share_one_client_and_store_only_their_edit() {
        let cache = cache(4);
        let id = create_task(&cache);
        // Earlier edits by as many clients, each replacing the last: the
        // document's state holds every one of them and their deletions.
        for round in 0..40 {
            set(&cache, id, "status", json!(format!("draft {round}"))).await;
        }
        let state = cache.load(id).await.unwrap().unwrap().state().len();
        let earlier = cache.store().tables().log.len();

        for title in ["one", "two", "three"] {
            let outcome = cache
                .apply_command(id, UserId::new(), &set_section("title", json!(title)))
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(outcome, UpdateOutcome::Stored(_)), "{outcome:?}");
        }
        let stored: Vec<Vec<u8>> = cache.store().tables().log[earlier..]
            .iter()
            .map(|(_, _, update)| update.clone())
            .collect();
        assert_eq!(stored.len(), 3, "one log update per command");
        let clients: BTreeSet<u64> = stored
            .iter()
            .flat_map(|update| inserting_clients(update))
            .collect();
        assert_eq!(
            clients.len(),
            1,
            "one client made every command: {clients:?}"
        );
        for update in &stored {
            assert!(
                update.len() < 100 && update.len() * 10 < state,
                "an update of {} bytes next to a state of {state}",
                update.len()
            );
        }
        assert_eq!(section(&cache, id, "title").await, Some(json!("three")));
        assert_eq!(loads(&cache), 1);
    }

    // NFR-RELIABILITY-018: a command refused before it changes anything is
    // the caller's error; the cached document stays and nothing is stored.
    #[tokio::test]
    async fn a_refused_command_keeps_the_cached_document_and_stores_nothing() {
        let cache = cache(4);
        let id = create_task(&cache);
        cache
            .apply_command(id, UserId::new(), &set_section("title", json!("Kept")))
            .await
            .unwrap();

        let error = cache
            .apply_command(id, UserId::new(), &set_section("done", json!("yes")))
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::InvalidCommand(_)),
            "{error:?}"
        );
        assert_eq!(cache.store().tables().log.len(), 1, "nothing was appended");
        assert_eq!(section(&cache, id, "title").await, Some(json!("Kept")));
        assert_eq!(section(&cache, id, "done").await, None);
        assert_eq!(loads(&cache), 1, "the cached document was kept");
    }

    // NFR-RELIABILITY-018, FR-COLLAB-020: a command that changes nothing,
    // such as the shape the document already has, is answered with the
    // newest event and stores nothing.
    #[tokio::test]
    async fn a_command_that_changes_nothing_stores_nothing() {
        let cache = cache(4);
        let id = create_task(&cache);
        let stored = cache
            .apply_command(id, UserId::new(), &set_section("title", json!("Once")))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");

        let same_shape = DocumentCommand::DefineShape {
            name: "task".into(),
            sections: task_sections(),
        };
        for command in [same_shape, set_section("title", json!("Once"))] {
            let outcome = cache
                .apply_command(id, UserId::new(), &command)
                .await
                .unwrap()
                .unwrap();
            assert!(
                matches!(outcome, UpdateOutcome::Unchanged { last_event_id } if last_event_id == stored.id),
                "{command:?}: {outcome:?}"
            );
        }
        assert_eq!(cache.store().tables().log.len(), 1, "nothing was appended");
        assert_eq!(loads(&cache), 1);
    }

    // NFR-RELIABILITY-019: a load hands out the cached document's encoded
    // state, and the document read from it holds the same values; neither
    // reads the store again.
    #[tokio::test]
    async fn a_load_hands_out_the_cached_state_without_reading_the_store() {
        let cache = cache(4);
        let id = create_task(&cache);
        set(&cache, id, "status", json!("draft")).await;
        cache
            .apply_command(id, UserId::new(), &set_section("title", json!("Read")))
            .await
            .unwrap();
        assert_eq!(loads(&cache), 1);

        let loaded = cache.load(id).await.unwrap().unwrap();
        let slot = cache.index().slots[&id].slot.clone();
        {
            let entry = slot.entry.lock().await;
            let cached = &entry.as_ref().expect("cached").document;
            assert_eq!(loaded.state(), cached.encode_state().as_slice());
            assert_eq!(loaded.last_event_id, entry.as_ref().unwrap().last_event_id);
            for name in ["title", "done"] {
                assert_eq!(
                    loaded.document().get_section(name).unwrap(),
                    cached.get_section(name).unwrap(),
                    "{name}"
                );
            }
            assert_eq!(
                loaded.document().get_properties().unwrap(),
                cached.get_properties().unwrap()
            );
        }
        assert_eq!(
            loaded.document().get_section("title").unwrap(),
            Some(json!("Read"))
        );
        assert_eq!(
            loaded.document().get_properties().unwrap().get("status"),
            Some(&json!("draft"))
        );
        assert_eq!(loads(&cache), 1, "reading did not load from the store");
    }

    // FR-COLLAB-023: a reader that names what it holds gets the rest; one
    // that names nothing of the document, or more than the document holds,
    // gets the whole state every reader shares.
    #[tokio::test]
    async fn a_load_naming_what_the_reader_holds_returns_the_rest() {
        let cache = cache(4);
        let id = create_task(&cache);
        set(&cache, id, "status", json!("draft")).await;
        let whole = cache.load(id).await.unwrap().unwrap();
        let device = CrdtDocument::restore(whole.state(), &[]).unwrap();
        let held = device.state_vector();
        set(&cache, id, "status", json!("done")).await;
        let whole = cache.load(id).await.unwrap().unwrap();

        let since = |known: yrs::StateVector| {
            let cache = &cache;
            async move {
                let mut loaded = cache
                    .load_many_since(&[id], &HashMap::from([(id, known)]))
                    .await
                    .unwrap();
                loaded.remove(&id).unwrap().unwrap()
            }
        };
        let rest = since(held.clone()).await;
        assert!(rest.is_since());
        assert!(rest.state().len() < whole.state().len());
        assert_eq!(rest.last_event_id, whole.last_event_id);
        let mut merged = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        merged.apply_update(rest.state()).unwrap();
        assert_eq!(merged.state_vector(), whole.document().state_vector());
        assert_eq!(
            merged.get_properties().unwrap().get("status"),
            Some(&json!("done"))
        );

        let mut ahead = CrdtDocument::restore(whole.state(), &[]).unwrap();
        ahead.set_property("local", &json!("only")).unwrap();
        for known in [yrs::StateVector::default(), ahead.state_vector()] {
            let loaded = since(known).await;
            assert!(!loaded.is_since());
            // The bytes every reader shares, not a copy.
            assert_eq!(loaded.state().as_ptr(), whole.state().as_ptr());
        }
        assert_eq!(loads(&cache), 1);
    }

    /// An update that sets `name`, written under the CRDT client `client`
    /// on top of `state`.
    fn edit_as(client: u64, state: &[u8], name: &str, value: &str) -> Vec<u8> {
        use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
        let peer = yrs::Doc::with_client_id(client);
        let properties = peer.get_or_insert_map(crate::crdt::PROPERTIES_ROOT);
        peer.transact_mut()
            .apply_update(yrs::Update::decode_v1(state).unwrap())
            .unwrap();
        let before = peer.transact().state_vector();
        properties.insert(&mut peer.transact_mut(), name, value);
        peer.transact().encode_state_as_update_v1(&before)
    }

    // FR-COLLAB-024
    #[tokio::test]
    async fn a_crdt_client_is_the_member_who_first_wrote_under_it() {
        let cache = cache(4);
        let id = create_task(&cache);
        let (ann, bob) = (UserId::new(), UserId::new());
        let state = |loaded: &LoadedDocument| loaded.state().to_vec();
        let loaded = cache.load(id).await.unwrap().unwrap();

        // Ann writes under client 41: hers from now on.
        let first = edit_as(41, &state(&loaded), "one", "ann");
        cache.append_update(id, ann, &first).await.unwrap().unwrap();
        let stored = cache.store().log_len();
        let loaded = cache.load(id).await.unwrap().unwrap();

        // Bob cannot write her next clocks.
        let error = cache
            .append_update(id, bob, &edit_as(41, &state(&loaded), "two", "bob"))
            .await
            .unwrap_err();
        assert!(matches!(error, RepositoryError::ForeignClient), "{error}");
        assert!(error.is_caller_error(), "a final refusal");
        assert_eq!(loads(&cache), 1, "refused before the document was touched");
        // What the document already holds adds nothing under her client,
        // whoever sends it: the whole state, as a device may, is answered
        // and stores nothing.
        for update in [first.clone(), state(&loaded)] {
            assert!(matches!(
                cache
                    .append_update(id, bob, &update)
                    .await
                    .unwrap()
                    .unwrap(),
                UpdateOutcome::Unchanged { .. }
            ));
        }
        assert_eq!(cache.store().log_len(), stored);
        // Under a client of his own he writes, and Ann goes on under hers.
        for (member, client, name) in [(bob, 42, "bob"), (ann, 41, "more")] {
            let loaded = cache.load(id).await.unwrap().unwrap();
            let update = edit_as(client, &state(&loaded), name, "ok");
            cache
                .append_update(id, member, &update)
                .await
                .unwrap()
                .unwrap();
        }
        // A replay of her own update is still answered.
        assert!(matches!(
            cache.append_update(id, ann, &first).await.unwrap().unwrap(),
            UpdateOutcome::Unchanged { .. }
        ));

        // The server's own edits are the server's: nobody writes under the
        // client they were made under.
        cache
            .apply_command(id, ann, &set_section("title", json!("Read")))
            .await
            .unwrap();
        cache
            .apply_command(id, bob, &set_section("title", json!("Read on")))
            .await
            .unwrap();
        let server_client = {
            let slot = cache.index().slots[&id].slot.clone();
            let entry = slot.entry.lock().await;
            entry.as_ref().unwrap().document.client_id()
        };
        let loaded = cache.load(id).await.unwrap().unwrap();
        for member in [ann, bob] {
            let update = edit_as(server_client, &state(&loaded), "spoofed", "x");
            assert!(matches!(
                cache.append_update(id, member, &update).await,
                Err(RepositoryError::ForeignClient)
            ));
        }

        // Who owns what is stored with the updates: a server that loads the
        // document again still refuses.
        assert_eq!(
            cache.store().tables().rows[&id].clients,
            ClientOwners::from([(41, Some(ann)), (42, Some(bob)), (server_client, None)])
        );
        cache.flush().await;
        cache.discard([id]);
        let loaded = cache.load(id).await.unwrap().unwrap();
        assert!(matches!(
            cache
                .append_update(id, bob, &edit_as(41, &state(&loaded), "again", "bob"))
                .await,
            Err(RepositoryError::ForeignClient)
        ));
        // A client the stored state holds items of with nobody recorded
        // (a copy of another document) is nobody's.
        cache
            .store()
            .tables()
            .rows
            .get_mut(&id)
            .unwrap()
            .clients
            .clear();
        cache.discard([id]);
        let loaded = cache.load(id).await.unwrap().unwrap();
        assert!(matches!(
            cache
                .append_update(id, ann, &edit_as(41, &state(&loaded), "sealed", "ann"))
                .await,
            Err(RepositoryError::ForeignClient)
        ));
        let update = edit_as(43, &state(&loaded), "fresh", "ann");
        cache
            .append_update(id, ann, &update)
            .await
            .unwrap()
            .unwrap();

        // The cached copy draws its client id at random. When a member
        // wrote under that id, the server's own edit is not refused: the
        // copy is let go, and the one loaded in its place draws another.
        let server_client = {
            let slot = cache.index().slots[&id].slot.clone();
            let mut entry = slot.entry.lock().await;
            let entry = entry.as_mut().unwrap();
            let client = entry.document.client_id();
            entry.clients.insert(client, Some(bob));
            client
        };
        cache
            .apply_command(id, ann, &set_section("title", json!("Read again")))
            .await
            .unwrap()
            .unwrap();
        let slot = cache.index().slots[&id].slot.clone();
        let entry = slot.entry.lock().await;
        assert_ne!(entry.as_ref().unwrap().document.client_id(), server_client);
    }

    // FR-COLLAB-022
    #[tokio::test]
    async fn a_change_that_would_make_the_document_too_large_is_refused() {
        let cache = DocumentCache::with_state_limit(FakeStore::default(), 4, 2_000);
        let id = create_task(&cache);
        set(&cache, id, "note", json!("a".repeat(600))).await;
        set(&cache, id, "more", json!("b".repeat(600))).await;
        let stored = cache.store().log_len();
        let before = cache.load(id).await.unwrap().unwrap();

        // 900 bytes more would pass 2,000: measured, refused, nothing kept.
        let large = edit(before.document(), "last", &json!("c".repeat(900)));
        let error = cache
            .append_update(id, UserId::new(), &large)
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::DocumentTooLarge),
            "{error}"
        );
        assert!(error.is_caller_error(), "a final refusal");
        assert_eq!(cache.store().log_len(), stored);
        let after = cache.load(id).await.unwrap().unwrap();
        // The stored state is served (encoded anew: the same content).
        assert_eq!(
            after.document().state_vector(),
            before.document().state_vector()
        );
        assert!(
            after
                .document()
                .get_properties()
                .unwrap()
                .get("last")
                .is_none()
        );

        // A command is held to the same limit, and a change that fits is
        // still stored.
        let error = cache
            .apply_command(
                id,
                UserId::new(),
                &set_section("title", json!("d".repeat(900))),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::DocumentTooLarge),
            "{error}"
        );
        set(&cache, id, "last", json!("small")).await;
        assert_eq!(cache.store().log_len(), stored + 1);
    }

    // NFR-RELIABILITY-024
    #[tokio::test]
    async fn the_listing_projection_is_stored_only_when_a_property_changed() {
        let cache = cache(4);
        let id = create_task(&cache);
        set(&cache, id, "status", json!("draft")).await;
        let projected = cache.store().properties(id);
        assert_eq!(
            projected
                .as_ref()
                .and_then(|properties| properties.get("status")),
            Some(&json!("draft"))
        );
        assert_eq!(cache.store().projections(), 1);

        // A section edit and a command leave the projection alone.
        cache
            .apply_command(id, UserId::new(), &set_section("title", json!("Read")))
            .await
            .unwrap();
        assert_eq!(cache.store().projections(), 1);
        assert_eq!(cache.store().properties(id), projected);

        // A property whose value is a list or an object is still one
        // plain value: changing it is a property change.
        set(&cache, id, "tags", json!(["one", {"two": 2}])).await;
        assert_eq!(cache.store().projections(), 2);
        assert_eq!(
            cache.store().properties(id).unwrap().get("tags"),
            Some(&json!(["one", {"two": 2}]))
        );
    }

    // FR-COLLAB-031: an update that changes who a document tags carries
    // every member it then tags, in ascending order and each once; any other
    // update carries none, and an entry that is not a member's id is left
    // out.
    #[tokio::test]
    async fn who_a_document_tags_is_stored_only_when_the_register_changed() {
        let cache = cache(4);
        let id = create(&cache);
        let mut members = [UserId::new(), UserId::new()];
        members.sort();
        let [first, second] = members;

        let tag = |state: &CrdtDocument, tagged: &[String], untagged: &[String]| {
            let mut document = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
            let before = state.state_vector();
            for member in tagged {
                document.set_mention(member).unwrap();
            }
            for member in untagged {
                document.remove_mention(member);
            }
            document.encode_state_since(&before)
        };
        let loaded = cache.load(id).await.unwrap().unwrap();
        let update = tag(
            loaded.document(),
            &[second.to_string(), first.to_string(), "not-a-member".into()],
            &[],
        );
        cache
            .append_update(id, UserId::new(), &update)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cache.store().mention_projections(), 1);
        assert_eq!(cache.store().mentions(id), [first, second]);

        // A property change leaves the members alone.
        set(&cache, id, "status", json!("draft")).await;
        assert_eq!(cache.store().mention_projections(), 1);

        // Untagging one carries the one left.
        let loaded = cache.load(id).await.unwrap().unwrap();
        let update = tag(loaded.document(), &[], &[first.to_string()]);
        cache
            .append_update(id, UserId::new(), &update)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cache.store().mention_projections(), 2);
        assert_eq!(cache.store().mentions(id), [second]);
    }

    // FR-AUTO-021: an update that changes a document's automations carries
    // every scheduled one it then holds; any other update carries none. An
    // automation without a schedule, or disabled, is not scheduled.
    // FR-AUTO-020: a scheduled run is the server's edit, stored under the
    // cached copy's client as the author's, and a run that writes nothing
    // stores nothing.
    #[tokio::test]
    async fn scheduled_automations_are_stored_only_when_they_changed() {
        let cache = cache(4);
        let id = create(&cache);
        let author = UserId::new();
        let schedule = |every_minutes: u32, enabled: bool| {
            json!({
                "name": "Stamp",
                "enabled": enabled,
                "context": { "stamp": { "kind": "property", "name": "Stamp" } },
                "when": [{ "kind": "schedule", "every_minutes": every_minutes }],
                "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
            })
        };
        let save = |state: &CrdtDocument, automations: &[(&str, Value)]| {
            let mut document = CrdtDocument::restore(&state.encode_state(), &[]).unwrap();
            let before = state.state_vector();
            for (id, definition) in automations {
                document.set_automation(id, definition).unwrap();
            }
            document.encode_state_since(&before)
        };
        let on_change = json!({
            "name": "Copy",
            "context": {
                "a": { "kind": "property", "name": "A" },
                "b": { "kind": "property", "name": "B" }
            },
            "when": [{ "kind": "changed", "handle": "a" }],
            "then": [{ "kind": "set", "handle": "b", "value": "1" }]
        });
        let loaded = cache.load(id).await.unwrap().unwrap();
        let update = save(
            loaded.document(),
            &[
                ("b", schedule(60, true)),
                ("a", schedule(5, true)),
                ("off", schedule(5, false)),
                ("device", on_change),
            ],
        );
        cache.append_update(id, author, &update).await.unwrap();
        let projections = || cache.store().tables().automation_projections;
        let scheduled = || cache.store().tables().rows[&id].automations.clone();
        assert_eq!(projections(), 1);
        assert_eq!(
            scheduled(),
            [("a".to_string(), Some(5)), ("b".to_string(), Some(60))]
        );

        // A property change leaves them alone.
        set(&cache, id, "status", json!("draft")).await;
        assert_eq!(projections(), 1);

        // The run writes as the author, under the server's client.
        let (outcome, run) = cache
            .run_automation(id, author, "a", 1_796_299_200_000, no_plugins())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            run.unwrap().result,
            crate::crdt::AutomationResult::Ran {
                changed: vec!["Stamp".to_string()],
                made: vec![],
            }
        );
        let stored = outcome.stored().expect("the run stored its write");
        assert_eq!(stored.actor_id, author);
        assert_eq!(projections(), 1, "a run changes no automation");
        let server_client = cache.store().tables().rows[&id]
            .clients
            .iter()
            .find_map(|(client, owner)| owner.is_none().then_some(*client))
            .expect("the run claimed the server's client");
        let written: Vec<u64> = decode_update(&stored.update)
            .unwrap()
            .clients()
            .iter()
            .map(|(client, _)| *client)
            .collect();
        assert_eq!(written, [server_client]);

        // Run again: the value is already there, so nothing is stored.
        let (outcome, _) = cache
            .run_automation(id, author, "a", 1_796_299_200_000, no_plugins())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(outcome, UpdateOutcome::Unchanged { .. }));
        // One that is not scheduled is refused, storing nothing.
        assert!(matches!(
            cache
                .run_automation(id, author, "device", 0, no_plugins())
                .await,
            Err(RepositoryError::InvalidCommand(_))
        ));

        // Disabling one carries the one left.
        let loaded = cache.load(id).await.unwrap().unwrap();
        let update = save(loaded.document(), &[("b", schedule(60, false))]);
        cache.append_update(id, author, &update).await.unwrap();
        assert_eq!(projections(), 2);
        assert_eq!(scheduled(), [("a".to_string(), Some(5))]);
    }

    // FR-AUTO-020: a schedule runs on a document no one has open: the cache
    // loads it from the store, the core runs the automation, and the run is
    // stored as an update.
    #[tokio::test]
    async fn a_scheduled_run_loads_a_document_no_one_has_open() {
        let first = cache(4);
        let id = create(&first);
        let base = first.load(id).await.unwrap().unwrap();
        let mut document = CrdtDocument::restore(&base.document().encode_state(), &[]).unwrap();
        let before = base.document().state_vector();
        document
            .set_automation(
                "stamp",
                &json!({
                    "name": "Stamp",
                    "context": { "stamp": { "kind": "property", "name": "Stamp" } },
                    "when": [{ "kind": "schedule", "cron": "0 9 * * *", "time_zone": "UTC" }],
                    "then": [{ "kind": "set", "handle": "stamp", "value": "\"ran\"" }]
                }),
            )
            .unwrap();
        let author = UserId::new();
        first
            .append_update(id, author, &document.encode_state_since(&before))
            .await
            .unwrap();
        drop(base);
        first.flush().await;
        // A server that has loaded nothing.
        let restarted = DocumentCache::new(
            FakeStore {
                tables: Mutex::new(std::mem::take(&mut *first.store().tables())),
                ..FakeStore::default()
            },
            4,
        );
        assert_eq!(restarted.len(), 0);
        let outcome = restarted
            .run_automation(
                id,
                author,
                "stamp",
                Utc::now().timestamp_millis(),
                no_plugins(),
            )
            .await
            .unwrap();
        assert!(outcome.is_some());
        assert_eq!(restarted.len(), 1);
        assert_eq!(
            property(&restarted, id, "Stamp").await,
            Some(json!({ "type": "string", "value": "ran" }))
        );
    }

    // FR-AUTO-001, FR-AUTO-021: a register that holds more automations than
    // a document may, merged from two devices past the core's check,
    // schedules only the first `MAX_AUTOMATIONS` in ascending order of id.
    #[tokio::test]
    async fn no_more_automations_are_scheduled_than_a_document_holds() {
        let cache = cache(4);
        let id = create(&cache);
        let stamp = json!({
            "name": "Stamp",
            "context": { "stamp": { "kind": "property", "name": "Stamp" } },
            "when": [{ "kind": "schedule", "every_minutes": 60 }],
            "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
        });
        let base = cache.load(id).await.unwrap().unwrap();
        let save = |ids: &[String]| {
            let mut document = CrdtDocument::restore(&base.document().encode_state(), &[]).unwrap();
            let before = base.document().state_vector();
            for automation in ids {
                document.set_automation(automation, &stamp).unwrap();
            }
            document.encode_state_since(&before)
        };
        let first: Vec<String> = (0..crate::crdt::MAX_AUTOMATIONS)
            .map(|index| format!("a{index:02}"))
            .collect();
        let more: Vec<String> = (0..6).map(|index| format!("b{index}")).collect();
        // Each device stays within the bound; together they pass it.
        let (first_update, more_update) = (save(&first), save(&more));
        let author = UserId::new();
        cache
            .append_update(id, author, &first_update)
            .await
            .unwrap();
        cache.append_update(id, author, &more_update).await.unwrap();
        let loaded = cache.load(id).await.unwrap().unwrap();
        assert_eq!(
            loaded.document().automations().len(),
            crate::crdt::MAX_AUTOMATIONS + 6
        );
        let scheduled: Vec<String> = cache.store().tables().rows[&id]
            .automations
            .iter()
            .map(|(automation, _)| automation.clone())
            .collect();
        assert_eq!(scheduled, first);
    }

    // NFR-RELIABILITY-019
    #[tokio::test]
    async fn reads_share_one_encoding_until_the_document_changes() {
        let cache = cache(4);
        let id = create_task(&cache);
        set(&cache, id, "status", json!("draft")).await;

        // Sessions subscribing one after another, and a batch of them.
        let first = cache.load(id).await.unwrap().unwrap();
        let second = cache.load(id).await.unwrap().unwrap();
        let mut batch = cache.load_many(&[id]).await.unwrap();
        let third = batch.remove(&id).unwrap().unwrap();
        assert!(std::ptr::eq(first.state(), second.state()), "one encoding");
        assert!(std::ptr::eq(first.state(), third.state()), "one encoding");

        // A replay changes nothing, so the encoding stays.
        let replay = edit(first.document(), "status", &json!("draft"));
        let _ = cache.append_update(id, UserId::new(), &replay).await;
        let same = cache.load(id).await.unwrap().unwrap();
        assert!(std::ptr::eq(first.state(), same.state()));

        // A stored change is in the next read; the earlier readers keep
        // the state they were given.
        set(&cache, id, "status", json!("done")).await;
        let after = cache.load(id).await.unwrap().unwrap();
        assert!(!std::ptr::eq(first.state(), after.state()));
        assert_eq!(
            after.document().get_properties().unwrap().get("status"),
            Some(&json!("done"))
        );
        assert_eq!(
            first.document().get_properties().unwrap().get("status"),
            Some(&json!("draft"))
        );
    }

    #[tokio::test]
    async fn an_update_to_a_trashed_document_is_refused_and_not_kept() {
        let cache = cache(4);
        let id = create(&cache);
        let loaded = cache.load(id).await.unwrap().unwrap();
        cache.store().tables().rows.get_mut(&id).unwrap().trashed = true;
        let error = cache
            .append_update(
                id,
                UserId::new(),
                &edit(loaded.document(), "title", &json!("Late")),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::DocumentTrashed),
            "{error:?}"
        );
        assert_eq!(property(&cache, id, "title").await, None);
    }

    // The log is ahead of the cache: something else wrote to it. The cache
    // reloads and applies the update on top of what the log holds.
    #[tokio::test]
    async fn a_stale_copy_is_reloaded_before_the_update_is_stored() {
        let cache = cache(4);
        let id = create(&cache);
        let loaded = cache.load(id).await.unwrap().unwrap();
        {
            let foreign = edit(loaded.document(), "status", &json!("foreign"));
            let mut tables = cache.store().tables();
            tables.next_event += 1;
            let event = tables.next_event;
            tables.log.push((id, event, foreign));
        }
        set(&cache, id, "title", json!("Ours")).await;
        let properties = cache
            .load(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_properties()
            .unwrap();
        assert_eq!(properties.get("status"), Some(&json!("foreign")));
        assert_eq!(properties.get("title"), Some(&json!("Ours")));
    }

    // NFR-RELIABILITY-013
    #[tokio::test]
    async fn a_purged_document_is_forgotten_and_not_written_over_its_successor() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "title", json!("Purged")).await;
        purge(&cache, id);
        cache.discard([id]);
        assert_eq!(cache.len(), 0);

        // A new document takes the id.
        cache
            .store()
            .tables()
            .rows
            .insert(id, row(Utc::now() + chrono::Duration::seconds(1)));
        assert_eq!(cache.flush().await, Flushed::default());
        assert!(write_backs(&cache).is_empty());
        assert_eq!(property(&cache, id, "title").await, None);
    }

    // NFR-RELIABILITY-013: a copy that missed the purge cannot write to the
    // document that took the id.
    #[tokio::test]
    async fn a_copy_of_a_purged_document_cannot_reach_a_new_one() {
        let cache = cache(4);
        let id = create(&cache);
        set(&cache, id, "title", json!("Old")).await;
        // Purged and recreated behind the cache's back.
        purge(&cache, id);
        cache
            .store()
            .tables()
            .rows
            .insert(id, row(Utc::now() + chrono::Duration::seconds(1)));
        assert_eq!(cache.flush().await, Flushed::default());
        assert_eq!(cache.len(), 0, "the copy of the old document was dropped");
        assert_eq!(cache.store().tables().rows[&id].snapshot_event_id, 0);
        assert_eq!(property(&cache, id, "title").await, None);
    }

    #[tokio::test]
    async fn a_missing_document_takes_no_place_in_the_cache() {
        let cache = cache(4);
        assert!(cache.load(DocumentId::new()).await.unwrap().is_none());
        assert!(
            cache
                .append_update(DocumentId::new(), UserId::new(), &[])
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(cache.len(), 0);
    }
}
