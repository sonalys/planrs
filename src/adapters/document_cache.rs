use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use planrs_automation::{Answers, AutomationTrace, DocumentTriggerProjection};
use serde_json::{Map, Value};
use tracing::Instrument;

use crate::{
    crdt::{
        AutomationRun, ClientUpdate, CrdtDocument, SearchTextUpdate, TriggerInvocation,
        crdt_properties, decode_update,
    },
    ports::repository::{
        ClientOwners, DocumentCommand, DocumentId, DocumentSectionChange, DocumentUpdate,
        LoadedDocument, MAX_DOCUMENT_STATE_BYTES, RepoTriggerInvocation, RepositoryError,
        RepositoryResult, ScheduledAutomation, UpdateOutcome, UserId,
    },
    services::{
        planning::{
            claim_clients, commented_members, projected_triggers, scheduled_automations,
            tagged_members,
        },
        property_schemas::{MovedIndexFolder, diff_moved_index_folders, index_folder_snapshot},
        validation::ValidationPool,
    },
};
const SPLIT_GROWTH: usize = 32;
pub const DEFAULT_CAPACITY: usize = 256;
pub const DEFAULT_FLUSH_INTERVAL: Duration = Duration::from_secs(5);
pub const DEFAULT_IDLE_AFTER: Duration = Duration::from_mins(5);
pub(crate) struct StoredDocument {
    pub(crate) document: CrdtDocument,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) snapshot_event_id: i64,
    pub(crate) tail: Vec<i64>,
    pub(crate) snapshot_current: bool,
    pub(crate) newest_update_at: Option<DateTime<Utc>>,
    pub(crate) clients: ClientOwners,
    pub(crate) is_workspace_index: bool,
}
pub(crate) struct Append<'a> {
    pub(crate) id: DocumentId,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) actor_id: UserId,
    pub(crate) update: &'a [u8],
    pub(crate) after_event_id: i64,
    pub(crate) properties: Option<&'a Map<String, Value>>,
    pub(crate) mentions: Option<&'a [UserId]>,
    pub(crate) commenters: Option<&'a [UserId]>,
    pub(crate) automations: Option<&'a [ScheduledAutomation]>,
    pub(crate) triggers: Option<&'a DocumentTriggerProjection>,
    pub(crate) search_update: Option<&'a SearchTextUpdate>,
    pub(crate) claims: &'a [(u64, Option<UserId>)],
    pub(crate) moved_index_folders: &'a [MovedIndexFolder],
    pub(crate) expected_permission_generation: Option<i64>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Appended {
    Stored {
        event_id: i64,
        created_at: DateTime<Utc>,
    },
    Missing,
    Trashed,
    Stale,
    PermissionChanged,
}
pub(crate) struct WriteBack<'a> {
    pub(crate) id: DocumentId,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) document: &'a mut CrdtDocument,
    pub(crate) snapshot_event_id: i64,
    pub(crate) tail: &'a [i64],
    pub(crate) newest_update_at: Option<DateTime<Utc>>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WroteBack {
    Stored { event_id: i64, state_bytes: usize },
    Moved,
    Gone,
}
#[async_trait::async_trait]
pub(crate) trait DocumentStore: Send + Sync + 'static {
    async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>>;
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
    async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended>;
    async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack>;
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Flushed {
    pub written: usize,
    pub failed: usize,
}
enum WrittenBack {
    Clean,
    Written,
    Dropped,
}

struct Entry {
    document: CrdtDocument,
    created_at: DateTime<Utc>,
    snapshot_event_id: i64,
    tail: Vec<i64>,
    last_event_id: i64,
    dirty: bool,
    newest_update_at: Option<DateTime<Utc>>,
    encoded: Option<Arc<[u8]>>,
    clients: ClientOwners,
    state_bytes: Option<usize>,
    is_workspace_index: bool,
    notification_snapshot: Option<crate::crdt::NotificationSnapshot>,
    seen_notification_keys: HashSet<String>,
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
            is_workspace_index: stored.is_workspace_index,
            notification_snapshot: None,
            seen_notification_keys: HashSet::new(),
        }
    }
}
#[derive(Default)]
struct Slot {
    entry: tokio::sync::Mutex<Option<Entry>>,
}

struct Indexed {
    slot: Arc<Slot>,
    used: u64,
    used_at: Instant,
}

#[derive(Default)]
struct Index {
    slots: HashMap<DocumentId, Indexed>,
    order: BTreeMap<u64, DocumentId>,
    clock: u64,
}

impl Index {
    fn remove(&mut self, id: DocumentId) -> Option<Arc<Slot>> {
        let indexed = self.slots.remove(&id)?;
        self.order.remove(&indexed.used);
        Some(indexed.slot)
    }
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
    max_state_bytes: usize,
    index: Mutex<Index>,
}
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
struct Applied {
    delta: Vec<u8>,
    section_changes: Vec<DocumentSectionChange>,
    properties: Option<Map<String, Value>>,
    mentions: Option<Vec<UserId>>,
    commenters: Option<Vec<UserId>>,
    automations: Option<Vec<ScheduledAutomation>>,
    triggers: Option<DocumentTriggerProjection>,
    search_update: Option<SearchTextUpdate>,
    moved_index_folders: Vec<MovedIndexFolder>,
    detected_notifications: Vec<crate::crdt::DetectedDocumentNotification>,
    page_blocks_changed: bool,
}
#[derive(Clone, Copy)]
enum AutomationTrigger<'a> {
    Schedule,
    Trigger(RepoTriggerInvocation<'a>),
}
#[derive(Clone, Copy)]
enum Change<'a> {
    Update(&'a [u8]),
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
type AppendOutcome = (UpdateOutcome, Option<AutomationRun>);
type AppliedClientUpdate = (Applied, Vec<(u64, Option<UserId>)>);
enum Made {
    Changed(Box<Applied>),
    Unchanged,
    Refused(RepositoryError),
}
fn finalize_entry_size(entry: &mut Entry, applied: &Applied, limit: usize) -> RepositoryResult<()> {
    let known = entry
        .state_bytes
        .or_else(|| entry.encoded.as_ref().map(|encoded| encoded.len()));
    let mut encoded_now: Option<Vec<u8>> = None;
    let mut size = if let Some(before) = known {
        before.saturating_add(applied.delta.len().saturating_mul(SPLIT_GROWTH))
    } else {
        let bytes = entry.document.encode_state();
        let len = bytes.len();
        encoded_now = Some(bytes);
        len
    };
    if known.is_some() && size > limit {
        let bytes = entry.document.encode_state();
        size = bytes.len();
        encoded_now = Some(bytes);
    }
    if size > limit {
        return Err(RepositoryError::DocumentTooLarge);
    }
    entry.state_bytes = Some(size);
    entry.encoded = encoded_now.map(Into::into);
    Ok(())
}
fn prepare_notifications(entry: &mut Entry, id: DocumentId) {
    if !entry.is_workspace_index && entry.notification_snapshot.is_none() {
        let snap = entry.document.notification_snapshot();
        snap.seed_seen_keys(&id.to_string(), &mut entry.seen_notification_keys);
        entry.notification_snapshot = Some(snap);
    }
}

fn finish_notifications(
    entry: &mut Entry,
    id: DocumentId,
) -> Vec<crate::crdt::DetectedDocumentNotification> {
    if entry.is_workspace_index {
        return Vec::new();
    }
    let dirty = entry.document.take_notifications_dirty();
    let Some(before) = entry.notification_snapshot.as_ref() else {
        return Vec::new();
    };
    if !dirty.affects(before) {
        return Vec::new();
    }
    let mut after = before.clone();
    entry
        .document
        .refresh_notification_snapshot(&mut after, &dirty);
    let detected = crate::crdt::diff_notification_snapshots_incremental(
        before,
        &after,
        &id.to_string(),
        &mut entry.seen_notification_keys,
    );
    entry.notification_snapshot = Some(after);
    detected
}

fn apply_client_update_on_entry(
    id: DocumentId,
    mut entry: Entry,
    update: &[u8],
    actor_id: UserId,
    limit: usize,
) -> (Option<Entry>, RepositoryResult<Option<AppliedClientUpdate>>) {
    let decoded = match decode_update(update).map_err(RepositoryError::from_update_error) {
        Ok(decoded) => decoded,
        Err(error) => return (Some(entry), Err(error)),
    };
    let known = entry.document.state_vector();
    if let Err(error) = entry
        .document
        .check_update_with_state_vector(&decoded, &known)
        .map_err(RepositoryError::from_update_error)
    {
        return (Some(entry), Err(error));
    }
    let claims: Vec<(u64, Option<UserId>)> = match claim_clients(
        &entry.clients,
        decoded.clients(),
        Some(actor_id),
        |client| known.get(&yrs::block::ClientID::new(client)),
    ) {
        Ok(clients) => clients
            .into_iter()
            .map(|client| (client, Some(actor_id)))
            .collect(),
        Err(error) => return (Some(entry), Err(error)),
    };
    let before_index_folders = entry
        .is_workspace_index
        .then(|| index_folder_snapshot(&entry.document));
    prepare_notifications(&mut entry, id);
    let applied = match apply_checked(&mut entry.document, decoded) {
        Ok(Some(applied)) => applied,
        Ok(None) => return (Some(entry), Ok(None)),
        Err(error) => return (None, Err(error)),
    };
    let mut applied = applied;
    if let Some(before_folders) = before_index_folders
        && applied.page_blocks_changed
    {
        let after_folders = index_folder_snapshot(&entry.document);
        applied.moved_index_folders = diff_moved_index_folders(&before_folders, &after_folders);
    }
    applied.detected_notifications = finish_notifications(&mut entry, id);
    if let Err(error) = finalize_entry_size(&mut entry, &applied, limit) {
        return (None, Err(error));
    }
    (Some(entry), Ok(Some((applied, claims))))
}
fn apply_checked(
    document: &mut CrdtDocument,
    update: ClientUpdate,
) -> RepositoryResult<Option<Applied>> {
    let Some(delta) = document
        .apply_checked_update_and_encode_delta(update)
        .map_err(RepositoryError::from_update_error)?
    else {
        return Ok(None);
    };
    applied(document, delta).map(Some)
}
fn edit(document: &mut CrdtDocument, command: &DocumentCommand) -> RepositoryResult<Made> {
    match document.edit_and_encode_delta(|document| command.edit(document)) {
        (Ok(()), Some(delta)) => applied(document, delta).map(Box::new).map(Made::Changed),
        (Ok(()), None) => Ok(Made::Unchanged),
        (Err(error), None) => Ok(Made::Refused(RepositoryError::InvalidCommand(
            error.to_string(),
        ))),
        (Err(error), Some(_)) => Err(RepositoryError::InvalidCommand(error.to_string())),
    }
}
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
        AutomationTrigger::Trigger(invocation) => {
            let crdt_invocation = match invocation {
                RepoTriggerInvocation::BlockScheduled {
                    owner_kind,
                    owner_id,
                    trigger_kind,
                    slot_key,
                    expected_occurrence_key,
                    writers,
                    external_properties,
                } => TriggerInvocation::BlockScheduled {
                    owner_kind,
                    owner_id,
                    trigger_kind,
                    slot_key,
                    expected_occurrence_key,
                    writers,
                    external_properties,
                },
                RepoTriggerInvocation::Plugin {
                    installation_id,
                    trigger,
                    inputs_json,
                    payload,
                } => TriggerInvocation::Plugin {
                    installation_id,
                    trigger,
                    inputs_json,
                    payload,
                },
            };
            document.run_trigger_automation_with(id, crdt_invocation, Some(&actor), now, plugins)
        }
    });
    match outcome {
        (Ok(run), Some(delta)) => Ok((
            applied(document, delta).map(Box::new).map(Made::Changed)?,
            Some(run),
        )),
        (Ok(run), None) => Ok((Made::Unchanged, Some(run))),
        (Err(error), None) => Ok((
            Made::Refused(RepositoryError::InvalidCommand(error.to_string())),
            None,
        )),
        (Err(error), Some(_)) => Err(RepositoryError::InvalidCommand(error.to_string())),
    }
}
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
        (Ok(()), Some(delta)) => applied(document, delta).map(Box::new).map(Made::Changed),
        (Ok(()), None) => Ok(Made::Unchanged),
        (Err(error), None) => Ok(Made::Refused(RepositoryError::InvalidCommand(
            error.to_string(),
        ))),
        (Err(error), Some(_)) => Err(RepositoryError::InvalidCommand(error.to_string())),
    }
}
fn applied(document: &CrdtDocument, delta: Vec<u8>) -> RepositoryResult<Applied> {
    let section_changes = document
        .take_section_changes()
        .into_iter()
        .map(|section| {
            Ok(DocumentSectionChange {
                value: document
                    .get_section(&section)
                    .map_err(|error| RepositoryError::InvalidUpdate(error.to_string()))?,
                section,
            })
        })
        .collect::<RepositoryResult<Vec<_>>>()?;
    let properties = document
        .take_properties_changed()
        .then(|| document.get_properties().ok())
        .flatten()
        .and_then(|properties| crdt_properties(&Value::Object(properties)));
    let mentions = document
        .take_mentions_changed()
        .then(|| tagged_members(document));
    let commenters = document
        .take_commenters_changed()
        .then(|| commented_members(document));
    let page_blocks_changed = document.take_page_blocks_changed();
    let automations_changed = document.take_automations_changed();
    let should_project_automations = automations_changed
        || ((properties.is_some() || !section_changes.is_empty())
            && document.has_parameterized_plugin_triggers());
    let automations = should_project_automations.then(|| scheduled_automations(document));
    let triggers_dirty = document.take_triggers_dirty();
    let triggers = (triggers_dirty
        || (properties.is_some() && document.has_trigger_relevant_blocks()))
    .then(|| projected_triggers(document, document.declared_page()));
    let search_update = document.take_search_text_update();
    Ok(Applied {
        delta,
        section_changes,
        properties,
        mentions,
        commenters,
        automations,
        triggers,
        search_update,
        moved_index_folders: Vec::new(),
        detected_notifications: Vec::new(),
        page_blocks_changed,
    })
}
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
    entry.state_bytes.get_or_insert(state.len());
    LoadedDocument::new(state, entry.last_event_id, entry.document.declared_page())
}

impl<S: DocumentStore> DocumentCache<S> {
    pub(crate) fn new(store: S, capacity: usize) -> Self {
        Self::with_state_limit(store, capacity, MAX_DOCUMENT_STATE_BYTES)
    }
    pub(crate) fn capacity(&self) -> usize {
        self.inner.capacity
    }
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
    pub(crate) fn len(&self) -> usize {
        self.index().slots.len()
    }
    fn index(&self) -> MutexGuard<'_, Index> {
        self.inner
            .index
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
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
    fn finish(&self, id: DocumentId, slot: Arc<Slot>) {
        self.remove_if_empty(id, &slot);
        drop(slot);
        self.evict(Some(id));
    }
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
    pub(crate) async fn load_many(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        self.load_many_since(ids, &HashMap::new()).await
    }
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
    async fn load_slots(
        &self,
        slots: &[(DocumentId, Arc<Slot>)],
        known: &HashMap<DocumentId, yrs::StateVector>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = HashMap::with_capacity(slots.len());
        let mut missing = Vec::new();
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
                Some(Err(error)) => {
                    loaded.insert(id, Err(error));
                }
                None => {}
            }
        }
        Ok(loaded)
    }
    pub(crate) async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.append_update_fenced(id, actor_id, update, None).await
    }
    pub(crate) async fn append_update_fenced(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
        expected_permission_generation: Option<i64>,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.append_with_generation(
            id,
            actor_id,
            Change::Update(update),
            expected_permission_generation,
        )
        .await
        .map(|outcome| outcome.map(|(outcome, _)| outcome))
    }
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
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run_trigger_automation(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        invocation: RepoTriggerInvocation<'_>,
        now: i64,
        plugins: Answers<'_>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        self.append(
            id,
            actor_id,
            Change::Automation {
                id: automation_id,
                trigger: AutomationTrigger::Trigger(invocation),
                now,
                plugins,
            },
        )
        .await
    }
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
    async fn append(
        &self,
        id: DocumentId,
        actor_id: UserId,
        change: Change<'_>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        self.append_with_generation(id, actor_id, change, None)
            .await
    }
    async fn append_with_generation(
        &self,
        id: DocumentId,
        actor_id: UserId,
        change: Change<'_>,
        expected_permission_generation: Option<i64>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        let slot = self.touch(id);
        let result = async {
            let mut guard = slot.entry.lock().await;
            let mut reloaded = false;
            loop {
                match self
                    .append_once(
                        &mut guard,
                        id,
                        actor_id,
                        change,
                        expected_permission_generation,
                    )
                    .await?
                {
                    Ok(event) => return Ok(event),
                    Err(Appended::Missing) => return Ok(None),
                    Err(Appended::Trashed) => return Err(RepositoryError::DocumentTrashed),
                    Err(Appended::PermissionChanged) => {
                        return Err(RepositoryError::PermissionGenerationChanged);
                    }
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
    async fn append_once(
        &self,
        guard: &mut Option<Entry>,
        id: DocumentId,
        actor_id: UserId,
        change: Change<'_>,
        expected_permission_generation: Option<i64>,
    ) -> RepositoryResult<Result<Option<AppendOutcome>, Appended>> {
        let Some(_entry) = self.fill(guard, id).await? else {
            return Ok(Ok(None));
        };
        let mut claims: Vec<(u64, Option<UserId>)> = Vec::new();
        let mut run = None;
        let (mut entry, applied) = if let Change::Update(update) = change {
            let Some(entry) = guard.take() else {
                return Ok(Ok(None));
            };
            let bytes = update.to_vec();
            let limit = self.inner.max_state_bytes;
            let (restored, outcome) = ValidationPool::global()
                .run(move || apply_client_update_on_entry(id, entry, &bytes, actor_id, limit))
                .await
                .map_err(RepositoryError::from)?;
            match outcome {
                Ok(Some((applied, update_claims))) => {
                    let Some(entry) = restored else {
                        return Err(RepositoryError::storage(
                            "Document entry disappeared after update",
                        )("missing entry"));
                    };
                    claims = update_claims;
                    (entry, applied)
                }
                Ok(None) => {
                    let last_event_id = restored.as_ref().map_or(0, |entry| entry.last_event_id);
                    *guard = restored;
                    return Ok(Ok(Some((UpdateOutcome::Unchanged { last_event_id }, None))));
                }
                Err(error) => {
                    if let Some(entry) = restored {
                        *guard = Some(entry);
                    }
                    return Err(error);
                }
            }
        } else {
            let Some(entry) = guard.as_ref() else {
                return Ok(Ok(None));
            };
            let client = entry.document.client_id();
            match entry.clients.get(&client) {
                None => claims.push((client, None)),
                Some(None) => {}
                Some(Some(_)) => {
                    guard.take();
                    return Ok(Err(Appended::Stale));
                }
            }
            let Some(mut entry) = guard.take() else {
                return Ok(Ok(None));
            };
            let before_index_folders = entry
                .is_workspace_index
                .then(|| index_folder_snapshot(&entry.document));
            let detect_notifications = matches!(change, Change::Command(_));
            if detect_notifications {
                prepare_notifications(&mut entry, id);
            }
            let made = match change {
                Change::Update(_) => unreachable!(),
                Change::Command(command) => edit(&mut entry.document, command)?,
                Change::Automation {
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
                Change::RecordAutomationTrace {
                    automation_id,
                    trace,
                } => record_automation_trace(&mut entry.document, automation_id, trace)?,
            };
            match made {
                Made::Changed(mut applied) => {
                    if let Some(before_folders) = before_index_folders
                        && applied.page_blocks_changed
                    {
                        let after_folders = index_folder_snapshot(&entry.document);
                        applied.moved_index_folders =
                            diff_moved_index_folders(&before_folders, &after_folders);
                    }
                    if detect_notifications {
                        applied.detected_notifications = finish_notifications(&mut entry, id);
                    } else if entry.document.take_notifications_dirty().any_dirty() {
                        entry.notification_snapshot = None;
                    }
                    finalize_entry_size(&mut entry, &applied, self.inner.max_state_bytes)?;
                    (entry, *applied)
                }
                Made::Unchanged => {
                    let last_event_id = entry.last_event_id;
                    *guard = Some(entry);
                    return Ok(Ok(Some((UpdateOutcome::Unchanged { last_event_id }, run))));
                }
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
                triggers: applied.triggers.as_ref(),
                search_update: applied.search_update.as_ref(),
                claims: &claims,
                moved_index_folders: &applied.moved_index_folders,
                expected_permission_generation,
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
                detected_notifications: applied.detected_notifications,
            }),
            run,
        ))))
    }
    async fn write_back(
        &self,
        guard: &mut Option<Entry>,
        id: DocumentId,
    ) -> RepositoryResult<WrittenBack> {
        let Some(entry) = guard.as_mut().filter(|entry| entry.dirty) else {
            return Ok(WrittenBack::Clean);
        };
        entry.encoded = None;
        entry.state_bytes = None;
        let _ = entry.document.take_notifications_dirty();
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
                if entry.document.take_notifications_dirty().any_dirty() {
                    entry.notification_snapshot = None;
                }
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
    fn remove_if_empty(&self, id: DocumentId, slot: &Arc<Slot>) {
        let mut index = self.index();
        if index.only_caller_holds(id, slot)
            && slot.entry.try_lock().is_ok_and(|entry| entry.is_none())
        {
            index.remove(id);
        }
    }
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
    fn evict(&self, keep: Option<DocumentId>) {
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
    pub(crate) async fn maintain(&self, idle_after: Duration, now: Instant) -> Flushed {
        let flushed = self.flush().await;
        let released = self.release_idle(idle_after, now);
        if released > 0 {
            tracing::debug!(released, "Let go of idle documents");
        }
        flushed
    }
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
