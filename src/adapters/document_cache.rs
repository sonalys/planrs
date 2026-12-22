use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use planrs_automation::{
    Answers, AutomationTrace, DocumentTriggerProjection, TriggerOwnerKind,
    plugins::{PluginAnswers, PluginCatalog},
};
use serde_json::{Map, Value};
use tracing::Instrument;

use crate::{
    crdt::{
        AutomationRun, ClientUpdate, CrdtDocument, SearchTextUpdate, TriggerInvocation,
        crdt_properties, decode_update,
    },
    ports::repository::{
        ClientOwners, DocumentCommand, DocumentId, DocumentSectionChange, DocumentSnapshotSummary,
        DocumentUpdate, FolderAccessChange, LoadedDocument, MAX_DOCUMENT_STATE_BYTES,
        RepoTriggerInvocation, RepositoryError, RepositoryResult, RestoredDocumentSnapshot,
        ScheduledAutomation, UpdateOutcome, UserId,
    },
    services::{
        planning::{
            claim_clients, commented_members, projected_triggers, scheduled_automations,
            tagged_members,
        },
        property_schemas::{
            MovedIndexFolder, diff_moved_index_folders, diff_rekeyed_index_folders,
            diff_removed_index_folders, index_folder_snapshot,
        },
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
    pub(crate) snapshot_epoch: i64,
    pub(crate) tail: Vec<i64>,
    pub(crate) snapshot_current: bool,
    pub(crate) newest_update_at: Option<DateTime<Utc>>,
    pub(crate) clients: ClientOwners,
    pub(crate) is_workspace_index: bool,
    pub(crate) skip_notifications: bool,
    pub(crate) initial_sql_properties: Option<Value>,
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
    pub(crate) rekeyed_index_folders: &'a [(String, String)],
    pub(crate) removed_index_folders: &'a [String],
    pub(crate) expected_permission_generation: Option<i64>,
    pub(crate) expected_snapshot_epoch: Option<i64>,
    pub(crate) cached_snapshot_epoch: i64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Appended {
    Stored {
        event_id: i64,
        created_at: DateTime<Utc>,
        folder_access_change: FolderAccessChange,
    },
    Missing,
    Trashed,
    Stale,
    PermissionChanged,
    EpochMismatch,
}
pub(crate) struct RestoreSnapshotWrite<'a> {
    pub(crate) id: DocumentId,
    pub(crate) actor_id: UserId,
    pub(crate) fallback_author_id: UserId,
    pub(crate) state: &'a [u8],
    pub(crate) properties: Option<&'a Map<String, Value>>,
    pub(crate) preserve_title: bool,
    pub(crate) mentions: &'a [UserId],
    pub(crate) commenters: &'a [UserId],
    pub(crate) automations: &'a [ScheduledAutomation],
    pub(crate) triggers: &'a DocumentTriggerProjection,
    pub(crate) search_chunks: &'a BTreeMap<String, String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RestoredSnapshotWrite {
    Stored {
        event_id: i64,
        snapshot_epoch: i64,
        created_at: DateTime<Utc>,
    },
    Missing,
    Trashed,
}
pub(crate) struct WriteBack<'a> {
    pub(crate) id: DocumentId,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) document: &'a mut CrdtDocument,
    pub(crate) snapshot_event_id: i64,
    pub(crate) snapshot_epoch: i64,
    pub(crate) tail: &'a [i64],
    pub(crate) newest_update_at: Option<DateTime<Utc>>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WroteBack {
    Stored { event_id: i64, state_bytes: usize },
    Moved,
    Gone,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DocumentLiveness {
    Live,
    Trashed,
    Missing,
}

#[async_trait::async_trait]
pub(crate) trait DocumentStore: Send + Sync + 'static {
    async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>>;
    async fn check_live(&self, id: DocumentId) -> RepositoryResult<DocumentLiveness> {
        let _ = id;
        Ok(DocumentLiveness::Live)
    }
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
    async fn restore_snapshot(
        &self,
        restore: RestoreSnapshotWrite<'_>,
    ) -> RepositoryResult<RestoredSnapshotWrite> {
        let _ = restore;
        Ok(RestoredSnapshotWrite::Missing)
    }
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

enum SectionsCache {
    Stale,
    Ready(Arc<HashMap<String, Value>>),
    Uncacheable,
}

struct Entry {
    document: CrdtDocument,
    created_at: DateTime<Utc>,
    snapshot_event_id: i64,
    snapshot_epoch: i64,
    tail: Vec<i64>,
    last_event_id: i64,
    dirty: bool,
    newest_update_at: Option<DateTime<Utc>>,
    encoded: Option<Arc<[u8]>>,
    cached_sections: SectionsCache,
    clients: ClientOwners,
    state_bytes: Option<usize>,
    is_workspace_index: bool,
    skip_notifications: bool,
    initial_sql_properties: Option<Value>,
    recurring_task_owner_ids: Option<Vec<String>>,
    notification_snapshot: Option<crate::crdt::NotificationSnapshot>,
    seen_notification_keys: HashSet<String>,
}

impl Entry {
    fn is_loaded_copy_ready(&self) -> bool {
        self.encoded.is_some() && !matches!(self.cached_sections, SectionsCache::Stale)
    }
}

impl From<StoredDocument> for Entry {
    fn from(stored: StoredDocument) -> Self {
        Self {
            document: stored.document,
            created_at: stored.created_at,
            snapshot_event_id: stored.snapshot_event_id,
            snapshot_epoch: stored.snapshot_epoch,
            last_event_id: stored
                .tail
                .last()
                .copied()
                .unwrap_or(stored.snapshot_event_id),
            tail: stored.tail,
            dirty: !stored.snapshot_current,
            newest_update_at: stored.newest_update_at,
            encoded: None,
            cached_sections: SectionsCache::Stale,
            state_bytes: None,
            clients: stored.clients,
            is_workspace_index: stored.is_workspace_index,
            skip_notifications: stored.skip_notifications,
            initial_sql_properties: stored.initial_sql_properties,
            recurring_task_owner_ids: None,
            notification_snapshot: None,
            seen_notification_keys: HashSet::new(),
        }
    }
}
struct SlotFinishGuard<'a, S: DocumentStore> {
    cache: &'a DocumentCache<S>,
    id: DocumentId,
    slot: Option<Arc<Slot>>,
}

impl<S: DocumentStore> Drop for SlotFinishGuard<'_, S> {
    fn drop(&mut self) {
        if let Some(slot) = self.slot.take() {
            self.cache.finish(self.id, slot);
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
    rekeyed_index_folders: Vec<(String, String)>,
    removed_index_folders: Vec<String>,
    detected_notifications: Vec<crate::crdt::DetectedDocumentNotification>,
    removed_recurring_task_ids: Vec<String>,
    recurring_tasks_changed: bool,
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
enum OwnedTrigger {
    Schedule,
    BlockScheduled {
        owner_kind: TriggerOwnerKind,
        owner_id: String,
        trigger_kind: String,
        slot_key: String,
        expected_occurrence_key: Option<String>,
        writers: Option<Vec<String>>,
        external_properties: Option<BTreeMap<String, Map<String, Value>>>,
    },
    Plugin {
        installation_id: String,
        trigger: String,
        inputs_json: String,
        payload: Value,
    },
}

impl OwnedTrigger {
    fn from_borrowed(trigger: AutomationTrigger<'_>) -> Self {
        match trigger {
            AutomationTrigger::Schedule => Self::Schedule,
            AutomationTrigger::Trigger(RepoTriggerInvocation::BlockScheduled {
                owner_kind,
                owner_id,
                trigger_kind,
                slot_key,
                expected_occurrence_key,
                writers,
                external_properties,
            }) => Self::BlockScheduled {
                owner_kind,
                owner_id: owner_id.to_owned(),
                trigger_kind: trigger_kind.to_owned(),
                slot_key: slot_key.to_owned(),
                expected_occurrence_key: expected_occurrence_key.map(str::to_owned),
                writers: writers.map(ToOwned::to_owned),
                external_properties: external_properties.cloned(),
            },
            AutomationTrigger::Trigger(RepoTriggerInvocation::Plugin {
                installation_id,
                trigger,
                inputs_json,
                payload,
            }) => Self::Plugin {
                installation_id: installation_id.to_owned(),
                trigger: trigger.to_owned(),
                inputs_json: inputs_json.to_owned(),
                payload: payload.clone(),
            },
        }
    }

    fn as_borrowed(&self) -> AutomationTrigger<'_> {
        match self {
            Self::Schedule => AutomationTrigger::Schedule,
            Self::BlockScheduled {
                owner_kind,
                owner_id,
                trigger_kind,
                slot_key,
                expected_occurrence_key,
                writers,
                external_properties,
            } => AutomationTrigger::Trigger(RepoTriggerInvocation::BlockScheduled {
                owner_kind: *owner_kind,
                owner_id,
                trigger_kind,
                slot_key,
                expected_occurrence_key: expected_occurrence_key.as_deref(),
                writers: writers.as_deref(),
                external_properties: external_properties.as_ref(),
            }),
            Self::Plugin {
                installation_id,
                trigger,
                inputs_json,
                payload,
            } => AutomationTrigger::Trigger(RepoTriggerInvocation::Plugin {
                installation_id,
                trigger,
                inputs_json,
                payload,
            }),
        }
    }
}

enum OwnedChange {
    Command(DocumentCommand),
    Automation {
        id: String,
        trigger: OwnedTrigger,
        now: i64,
        catalog: PluginCatalog,
        answers: PluginAnswers,
    },
    RecordAutomationTrace {
        automation_id: String,
        trace: AutomationTrace,
    },
}

impl OwnedChange {
    fn from_local(change: Change<'_>) -> Self {
        match change {
            Change::Update(_) => unreachable!(),
            Change::Command(command) => Self::Command(command.clone()),
            Change::Automation {
                id,
                trigger,
                now,
                plugins,
            } => Self::Automation {
                id: id.to_owned(),
                trigger: OwnedTrigger::from_borrowed(trigger),
                now,
                catalog: plugins.catalog.clone(),
                answers: plugins.answers.clone(),
            },
            Change::RecordAutomationTrace {
                automation_id,
                trace,
            } => Self::RecordAutomationTrace {
                automation_id: automation_id.to_owned(),
                trace: trace.clone(),
            },
        }
    }
}

enum OwnedAppendChange {
    Update(Arc<[u8]>),
    Local(Arc<OwnedChange>),
}

impl OwnedAppendChange {
    fn from_borrowed(change: Change<'_>) -> Self {
        match change {
            Change::Update(update) => Self::Update(Arc::from(update)),
            local => Self::Local(Arc::new(OwnedChange::from_local(local))),
        }
    }
}

enum LocalChangeOutcome {
    Changed(Box<Applied>, Option<AutomationRun>),
    Unchanged(Option<AutomationRun>),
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
    if !entry.skip_notifications && entry.notification_snapshot.is_none() {
        let snap = entry.document.notification_snapshot();
        snap.seed_seen_keys(&id.to_string(), &mut entry.seen_notification_keys);
        entry.notification_snapshot = Some(snap);
    }
}

fn finish_notifications(
    entry: &mut Entry,
    id: DocumentId,
) -> Vec<crate::crdt::DetectedDocumentNotification> {
    if entry.skip_notifications {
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

fn recurring_task_owner_ids(document: &CrdtDocument) -> Vec<String> {
    if !document.has_trigger_relevant_blocks() {
        return Vec::new();
    }
    projected_triggers(document, document.declared_page())
        .triggers
        .into_iter()
        .filter(|trig| trig.trigger_kind == planrs_automation::RECURRING_TASK_DUE_KIND)
        .map(|trig| trig.owner.id)
        .collect()
}

fn ensure_recurring_task_owner_ids(entry: &mut Entry) {
    entry
        .recurring_task_owner_ids
        .get_or_insert_with(|| recurring_task_owner_ids(&entry.document));
}

fn update_recurring_task_owner_ids(
    entry: &mut Entry,
    after_triggers: Option<&DocumentTriggerProjection>,
) -> (Vec<String>, bool) {
    let Some(after) = after_triggers else {
        return (Vec::new(), false);
    };
    let after_ids: Vec<String> = after
        .triggers
        .iter()
        .filter(|trig| trig.trigger_kind == planrs_automation::RECURRING_TASK_DUE_KIND)
        .map(|trig| trig.owner.id.clone())
        .collect();
    let Some(before) = entry.recurring_task_owner_ids.replace(after_ids.clone()) else {
        return (Vec::new(), !after_ids.is_empty());
    };
    let changed = !before.is_empty() || !after_ids.is_empty();
    if before.is_empty() {
        return (Vec::new(), changed);
    }
    let present: HashSet<&str> = after_ids.iter().map(String::as_str).collect();
    let mut removed = Vec::new();
    let mut seen = HashSet::new();
    for id in before {
        if !present.contains(id.as_str()) && seen.insert(id.clone()) {
            removed.push(id);
        }
    }
    (removed, changed)
}

fn apply_client_update_on_entry(
    id: DocumentId,
    mut entry: Entry,
    update: &[u8],
    actor_id: UserId,
    limit: usize,
    expected_snapshot_epoch: Option<i64>,
) -> (Option<Entry>, RepositoryResult<Option<AppliedClientUpdate>>) {
    if expected_snapshot_epoch.is_some_and(|epoch| epoch != entry.snapshot_epoch) {
        return (Some(entry), Err(RepositoryError::SnapshotEpochMismatch));
    }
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
    ensure_recurring_task_owner_ids(&mut entry);
    prepare_notifications(&mut entry, id);
    let applied = match apply_checked(&mut entry.document, decoded) {
        Ok(Some(applied)) => applied,
        Ok(None) => return (Some(entry), Ok(None)),
        Err(error) => return (None, Err(error)),
    };
    let mut applied = applied;
    if applied.properties.is_some() {
        entry.initial_sql_properties = None;
    }
    let (removed_recurring_task_ids, recurring_tasks_changed) =
        update_recurring_task_owner_ids(&mut entry, applied.triggers.as_ref());
    applied.removed_recurring_task_ids = removed_recurring_task_ids;
    applied.recurring_tasks_changed = recurring_tasks_changed;
    if let Some(before_folders) = before_index_folders
        && applied.page_blocks_changed
    {
        let after_folders = index_folder_snapshot(&entry.document);
        applied.moved_index_folders = diff_moved_index_folders(&before_folders, &after_folders);
        applied.rekeyed_index_folders = diff_rekeyed_index_folders(&before_folders, &after_folders);
        applied.removed_index_folders = diff_removed_index_folders(&before_folders, &after_folders);
    }
    applied.detected_notifications = finish_notifications(&mut entry, id);
    if !applied.section_changes.is_empty() || applied.properties.is_some() {
        entry.cached_sections = SectionsCache::Stale;
    }
    if let Err(error) = finalize_entry_size(&mut entry, &applied, limit) {
        return (None, Err(error));
    }
    (Some(entry), Ok(Some((applied, claims))))
}

fn apply_local_change_on_entry(
    id: DocumentId,
    mut entry: Entry,
    change: &OwnedChange,
    actor_id: UserId,
    limit: usize,
) -> (Option<Entry>, RepositoryResult<LocalChangeOutcome>) {
    let before_index_folders = entry
        .is_workspace_index
        .then(|| index_folder_snapshot(&entry.document));
    ensure_recurring_task_owner_ids(&mut entry);
    let detect_notifications = matches!(change, OwnedChange::Command(_));
    let force_section_invalidation = matches!(
        change,
        OwnedChange::Command(
            DocumentCommand::RestoreSnapshot { .. }
                | DocumentCommand::ReconcilePropertySchema { .. }
        )
    );
    if detect_notifications {
        prepare_notifications(&mut entry, id);
    }
    let mut run = None;
    let seed = entry.initial_sql_properties.clone();
    let made = match change {
        OwnedChange::Command(command) => edit(&mut entry.document, command, seed.as_ref()),
        OwnedChange::Automation {
            id: automation_id,
            trigger,
            now,
            catalog,
            answers,
        } => {
            let plugins = Answers { catalog, answers };
            match run_automation(
                &mut entry.document,
                automation_id,
                trigger.as_borrowed(),
                actor_id,
                *now,
                plugins,
            ) {
                Ok((made, ran)) => {
                    run = ran;
                    Ok(made)
                }
                Err(error) => Err(error),
            }
        }
        OwnedChange::RecordAutomationTrace {
            automation_id,
            trace,
        } => record_automation_trace(&mut entry.document, automation_id, trace),
    };
    let made = match made {
        Ok(made) => made,
        Err(error) => return (None, Err(error)),
    };
    match made {
        Made::Changed(mut applied) => {
            if applied.properties.is_some() {
                entry.initial_sql_properties = None;
            }
            let (removed_recurring_task_ids, recurring_tasks_changed) =
                update_recurring_task_owner_ids(&mut entry, applied.triggers.as_ref());
            applied.removed_recurring_task_ids = removed_recurring_task_ids;
            applied.recurring_tasks_changed = recurring_tasks_changed;
            if let Some(before_folders) = before_index_folders
                && applied.page_blocks_changed
            {
                let after_folders = index_folder_snapshot(&entry.document);
                applied.moved_index_folders =
                    diff_moved_index_folders(&before_folders, &after_folders);
                applied.rekeyed_index_folders =
                    diff_rekeyed_index_folders(&before_folders, &after_folders);
                applied.removed_index_folders =
                    diff_removed_index_folders(&before_folders, &after_folders);
            }
            if detect_notifications {
                applied.detected_notifications = finish_notifications(&mut entry, id);
            } else if entry.document.take_notifications_dirty().any_dirty() {
                entry.notification_snapshot = None;
            }
            if force_section_invalidation
                || !applied.section_changes.is_empty()
                || applied.properties.is_some()
            {
                entry.cached_sections = SectionsCache::Stale;
            }
            if let Err(error) = finalize_entry_size(&mut entry, &applied, limit) {
                return (None, Err(error));
            }
            (Some(entry), Ok(LocalChangeOutcome::Changed(applied, run)))
        }
        Made::Unchanged => (Some(entry), Ok(LocalChangeOutcome::Unchanged(run))),
        Made::Refused(error) => (Some(entry), Err(error)),
    }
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
fn edit(
    document: &mut CrdtDocument,
    command: &DocumentCommand,
    seed: Option<&Value>,
) -> RepositoryResult<Made> {
    match document.edit_and_encode_delta(|document| command.edit_with_seed(document, seed)) {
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
            && document.has_parameterized_plugin_triggers())
        || (page_blocks_changed && document.has_block_dependent_plugin_trigger());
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
        rekeyed_index_folders: Vec::new(),
        removed_index_folders: Vec::new(),
        detected_notifications: Vec::new(),
        removed_recurring_task_ids: Vec::new(),
        recurring_tasks_changed: false,
        page_blocks_changed,
    })
}
fn ensure_sections(entry: &mut Entry) -> Option<Arc<HashMap<String, Value>>> {
    match &entry.cached_sections {
        SectionsCache::Ready(sections) => Some(sections.clone()),
        SectionsCache::Uncacheable => None,
        SectionsCache::Stale => {
            if let Ok(sections) = entry.document.snapshot_sections() {
                let shared = Arc::new(sections);
                entry.cached_sections = SectionsCache::Ready(shared.clone());
                Some(shared)
            } else {
                entry.cached_sections = SectionsCache::Uncacheable;
                None
            }
        }
    }
}

fn loaded_for(entry: &mut Entry, known: Option<&(yrs::StateVector, i64)>) -> LoadedDocument {
    match known.and_then(|(sv, epoch)| {
        (*epoch == entry.snapshot_epoch)
            .then(|| entry.document.encode_rest(sv))
            .flatten()
    }) {
        Some(rest) => LoadedDocument::since(rest, entry.last_event_id, entry.snapshot_epoch),
        None => loaded_copy(entry),
    }
}

fn loaded_copy(entry: &mut Entry) -> LoadedDocument {
    let state = entry
        .encoded
        .get_or_insert_with(|| entry.document.encode_state().into())
        .clone();
    entry.state_bytes.get_or_insert(state.len());
    let sections = ensure_sections(entry);
    LoadedDocument::new_with_sections(
        state,
        entry.last_event_id,
        entry.snapshot_epoch,
        entry.document.declared_page(),
        sections,
    )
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
            tracing::debug!(document_id = %id, "document_cache.miss");
            *entry = self.inner.store.load(id).await?.map(Entry::from);
        } else {
            tracing::debug!(document_id = %id, "document_cache.hit");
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
            if entry.is_loaded_copy_ready() {
                return Ok(Some(loaded_copy(entry)));
            }
            let Some(mut entry) = guard.take() else {
                return Ok(None);
            };
            let (entry, loaded) = tokio::task::spawn_blocking(move || {
                let loaded = loaded_copy(&mut entry);
                (entry, loaded)
            })
            .await
            .map_err(RepositoryError::storage("Document encoding task failed"))?;
            *guard = Some(entry);
            Ok(Some(loaded))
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
        known: &HashMap<DocumentId, (yrs::StateVector, i64)>,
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
        known: &HashMap<DocumentId, (yrs::StateVector, i64)>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = HashMap::with_capacity(slots.len());
        let mut missing = Vec::new();
        let mut cached_guards = Vec::new();
        let mut cached_work = Vec::new();
        for (id, slot) in slots {
            let mut guard = slot.entry.lock().await;
            if let Some(entry) = guard.as_mut() {
                let sv = known.get(id);
                if sv.is_none() && entry.is_loaded_copy_ready() {
                    loaded.insert(*id, Ok(loaded_copy(entry)));
                } else if let Some(entry) = guard.take() {
                    cached_guards.push((*id, guard));
                    cached_work.push((entry, sv.cloned()));
                }
            } else {
                missing.push((*id, guard));
            }
        }
        tracing::debug!(
            hits = slots.len().saturating_sub(missing.len()),
            misses = missing.len(),
            "document_cache.load_many"
        );
        if !cached_work.is_empty() {
            let encoded = tokio::task::spawn_blocking(move || {
                cached_work
                    .into_iter()
                    .map(|(mut entry, sv)| {
                        let doc = loaded_for(&mut entry, sv.as_ref());
                        (entry, doc)
                    })
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(RepositoryError::storage("Document encoding task failed"))?;
            for ((id, mut guard), (entry, doc)) in cached_guards.into_iter().zip(encoded) {
                *guard = Some(entry);
                loaded.insert(id, Ok(doc));
            }
        }
        if missing.is_empty() {
            return Ok(loaded);
        }
        let ids: Vec<DocumentId> = missing.iter().map(|(id, _)| *id).collect();
        let mut stored = self.inner.store.load_many(&ids).await?;
        let mut loaded_guards = Vec::new();
        let mut loaded_work = Vec::new();
        for (id, guard) in missing {
            match stored.remove(&id) {
                Some(Ok(document)) => {
                    loaded_guards.push((id, guard));
                    loaded_work.push((Entry::from(document), known.get(&id).cloned()));
                }
                Some(Err(error)) => {
                    loaded.insert(id, Err(error));
                }
                None => {}
            }
        }
        if !loaded_work.is_empty() {
            let encoded = tokio::task::spawn_blocking(move || {
                loaded_work
                    .into_iter()
                    .map(|(mut entry, sv)| {
                        let doc = loaded_for(&mut entry, sv.as_ref());
                        (entry, doc)
                    })
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(RepositoryError::storage("Document encoding task failed"))?;
            for ((id, mut guard), (entry, doc)) in loaded_guards.into_iter().zip(encoded) {
                *guard = Some(entry);
                loaded.insert(id, Ok(doc));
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
        self.append_update_fenced(id, actor_id, update, None, None)
            .await
    }
    pub(crate) async fn append_update_fenced(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
        expected_permission_generation: Option<i64>,
        expected_snapshot_epoch: Option<i64>,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.append_with_generation(
            id,
            actor_id,
            Change::Update(update),
            expected_permission_generation,
            expected_snapshot_epoch,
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
        self.append_with_generation(id, actor_id, change, None, None)
            .await
    }
    async fn append_with_generation(
        &self,
        id: DocumentId,
        actor_id: UserId,
        change: Change<'_>,
        expected_permission_generation: Option<i64>,
        expected_snapshot_epoch: Option<i64>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        let cache = self.clone();
        let owned = OwnedAppendChange::from_borrowed(change);
        tokio::spawn(
            async move {
                cache
                    .append_with_generation_owned(
                        id,
                        actor_id,
                        owned,
                        expected_permission_generation,
                        expected_snapshot_epoch,
                    )
                    .await
            }
            .in_current_span(),
        )
        .await
        .map_err(RepositoryError::storage("Document update task failed"))?
    }
    async fn append_with_generation_owned(
        &self,
        id: DocumentId,
        actor_id: UserId,
        change: OwnedAppendChange,
        expected_permission_generation: Option<i64>,
        expected_snapshot_epoch: Option<i64>,
    ) -> RepositoryResult<Option<AppendOutcome>> {
        let finish_guard = SlotFinishGuard {
            cache: self,
            id,
            slot: Some(self.touch(id)),
        };
        let result = async {
            let Some(slot) = finish_guard.slot.as_deref() else {
                return Ok(None);
            };
            let mut guard = slot.entry.lock().await;
            let mut reloaded = false;
            loop {
                match self
                    .append_once(
                        &mut guard,
                        id,
                        actor_id,
                        &change,
                        expected_permission_generation,
                        expected_snapshot_epoch,
                    )
                    .await?
                {
                    Ok(event) => return Ok(event),
                    Err(Appended::Missing) => return Ok(None),
                    Err(Appended::Trashed) => return Err(RepositoryError::DocumentTrashed),
                    Err(Appended::PermissionChanged) => {
                        return Err(RepositoryError::PermissionGenerationChanged);
                    }
                    Err(Appended::EpochMismatch) => {
                        *guard = None;
                        return Err(RepositoryError::SnapshotEpochMismatch);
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
        drop(finish_guard);
        result
    }
    async fn append_once(
        &self,
        guard: &mut Option<Entry>,
        id: DocumentId,
        actor_id: UserId,
        change: &OwnedAppendChange,
        expected_permission_generation: Option<i64>,
        expected_snapshot_epoch: Option<i64>,
    ) -> RepositoryResult<Result<Option<AppendOutcome>, Appended>> {
        let Some(_entry) = self.fill(guard, id).await? else {
            return Ok(Ok(None));
        };
        let mut claims: Vec<(u64, Option<UserId>)> = Vec::new();
        let mut run = None;
        let (mut entry, applied) = match change {
            OwnedAppendChange::Update(update) => {
                let Some(entry) = guard.take() else {
                    return Ok(Ok(None));
                };
                let bytes = Arc::clone(update);
                let limit = self.inner.max_state_bytes;
                let (restored, outcome) = ValidationPool::global()
                    .run(move || {
                        apply_client_update_on_entry(
                            id,
                            entry,
                            &bytes,
                            actor_id,
                            limit,
                            expected_snapshot_epoch,
                        )
                    })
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
                        let last_event_id =
                            restored.as_ref().map_or(0, |entry| entry.last_event_id);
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
            }
            OwnedAppendChange::Local(owned) => {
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
                let Some(entry) = guard.take() else {
                    return Ok(Ok(None));
                };
                let owned = Arc::clone(owned);
                let limit = self.inner.max_state_bytes;
                let (restored, outcome) = tokio::task::spawn_blocking(move || {
                    apply_local_change_on_entry(id, entry, &owned, actor_id, limit)
                })
                .await
                .map_err(RepositoryError::storage("Document update task failed"))?;
                match outcome {
                    Ok(LocalChangeOutcome::Changed(applied, ran)) => {
                        let Some(entry) = restored else {
                            return Err(RepositoryError::storage(
                                "Document entry disappeared after update",
                            )("missing entry"));
                        };
                        run = ran;
                        (entry, *applied)
                    }
                    Ok(LocalChangeOutcome::Unchanged(ran)) => {
                        if ran.is_some() {
                            match self.inner.store.check_live(id).await? {
                                DocumentLiveness::Live => {}
                                DocumentLiveness::Trashed => {
                                    *guard = None;
                                    return Ok(Err(Appended::Trashed));
                                }
                                DocumentLiveness::Missing => {
                                    *guard = None;
                                    return Ok(Err(Appended::Missing));
                                }
                            }
                        }
                        let last_event_id =
                            restored.as_ref().map_or(0, |entry| entry.last_event_id);
                        *guard = restored;
                        return Ok(Ok(Some((UpdateOutcome::Unchanged { last_event_id }, ran))));
                    }
                    Err(error) => {
                        if let Some(entry) = restored {
                            *guard = Some(entry);
                        }
                        return Err(error);
                    }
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
                rekeyed_index_folders: &applied.rekeyed_index_folders,
                removed_index_folders: &applied.removed_index_folders,
                expected_permission_generation,
                expected_snapshot_epoch,
                cached_snapshot_epoch: entry.snapshot_epoch,
            })
            .await?;
        let Appended::Stored {
            event_id,
            created_at,
            folder_access_change,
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
                removed_recurring_task_ids: applied.removed_recurring_task_ids,
                recurring_tasks_changed: applied.recurring_tasks_changed,
                folder_access_change,
            }),
            run,
        ))))
    }
    pub(crate) async fn restore_snapshot(
        &self,
        id: DocumentId,
        actor_id: UserId,
        snapshot: DocumentSnapshotSummary,
        snapshot_bytes: Vec<u8>,
    ) -> RepositoryResult<Option<RestoredDocumentSnapshot>> {
        let slot = self.touch(id);
        let result = async {
            let mut guard = slot.entry.lock().await;
            let Some(entry) = self.fill(&mut guard, id).await? else {
                return Ok(None);
            };
            let declared_page = entry.document.declared_page().map(str::to_owned);
            let prev_sections = entry.document.snapshot_sections().unwrap_or_default();
            let prev_properties = entry
                .document
                .get_properties()
                .ok()
                .and_then(|props| crdt_properties(&Value::Object(props)));
            let limit = self.inner.max_state_bytes;
            let id_str = id.to_string();
            let built = tokio::task::spawn_blocking(move || {
                let mut document = CrdtDocument::restore(&snapshot_bytes, &[]).map_err(
                    RepositoryError::corrupt("Stored document snapshot is invalid"),
                )?;
                if let Some(page) = declared_page.as_deref() {
                    document
                        .declare_page(page)
                        .map_err(RepositoryError::corrupt(
                            "Stored document snapshot is invalid",
                        ))?;
                }
                document.set_page_id(&id_str.to_ascii_lowercase());
                let state = document.encode_state();
                if state.len() > limit {
                    return Err(RepositoryError::DocumentTooLarge);
                }
                let prev_empty = prev_properties.as_ref().is_none_or(Map::is_empty);
                let prev_had_title = prev_properties
                    .as_ref()
                    .is_some_and(|props| props.contains_key("title"));
                let raw_properties = document
                    .get_properties()
                    .ok()
                    .and_then(|props| crdt_properties(&Value::Object(props)));
                let preserve_title = !prev_had_title
                    && !raw_properties
                        .as_ref()
                        .is_some_and(|props| props.contains_key("title"));
                let properties = match raw_properties {
                    Some(next) if next.is_empty() && prev_empty => None,
                    other => other,
                };
                let mentions = tagged_members(&document);
                let commenters = commented_members(&document);
                let automations = scheduled_automations(&document);
                let triggers =
                    projected_triggers(&document, document.declared_page().or(Some(&id_str)));
                let search_chunks = document.extract_search_chunks();
                let next_sections_result = document.snapshot_sections().ok();
                let section_changes = {
                    let empty = HashMap::new();
                    let next_map = next_sections_result.as_ref().unwrap_or(&empty);
                    let mut section_keys: BTreeSet<String> =
                        prev_sections.keys().cloned().collect();
                    section_keys.extend(next_map.keys().cloned());
                    section_keys
                        .into_iter()
                        .map(|section| DocumentSectionChange {
                            value: next_map.get(&section).cloned(),
                            section,
                        })
                        .collect::<Vec<_>>()
                };
                Ok::<_, RepositoryError>((
                    document,
                    state,
                    properties,
                    preserve_title,
                    mentions,
                    commenters,
                    automations,
                    triggers,
                    search_chunks,
                    next_sections_result,
                    section_changes,
                ))
            })
            .await
            .map_err(RepositoryError::storage(
                "Document snapshot restore task failed",
            ))??;
            let (
                document,
                state,
                properties,
                preserve_title,
                mentions,
                commenters,
                automations,
                triggers,
                search_chunks,
                next_sections,
                section_changes,
            ) = built;
            let stored = self
                .inner
                .store
                .restore_snapshot(RestoreSnapshotWrite {
                    id,
                    actor_id,
                    fallback_author_id: snapshot.actor_id.unwrap_or(actor_id),
                    state: &state,
                    properties: properties.as_ref(),
                    preserve_title,
                    mentions: &mentions,
                    commenters: &commenters,
                    automations: &automations,
                    triggers: &triggers,
                    search_chunks: &search_chunks,
                })
                .await?;
            match stored {
                RestoredSnapshotWrite::Stored {
                    event_id,
                    snapshot_epoch,
                    created_at,
                } => {
                    if let Some(entry) = guard.as_mut() {
                        let encoded: Arc<[u8]> = state.clone().into();
                        entry.document = document;
                        entry.snapshot_event_id = event_id;
                        entry.last_event_id = event_id;
                        entry.snapshot_epoch = snapshot_epoch;
                        entry.tail.clear();
                        entry.dirty = false;
                        entry.newest_update_at = None;
                        entry.state_bytes = Some(encoded.len());
                        entry.encoded = Some(encoded);
                        entry.cached_sections = match next_sections {
                            Some(sections) => SectionsCache::Ready(Arc::new(sections)),
                            None => SectionsCache::Uncacheable,
                        };
                        entry.initial_sql_properties = None;
                        entry.recurring_task_owner_ids = None;
                        entry.notification_snapshot = None;
                        entry.seen_notification_keys.clear();
                    }
                    Ok(Some(RestoredDocumentSnapshot {
                        snapshot,
                        event_id,
                        snapshot_epoch,
                        actor_id,
                        created_at,
                        state,
                        section_changes,
                    }))
                }
                RestoredSnapshotWrite::Trashed => Err(RepositoryError::DocumentTrashed),
                RestoredSnapshotWrite::Missing => {
                    *guard = None;
                    Ok(None)
                }
            }
        }
        .await;
        self.finish(id, slot);
        result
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
        entry.cached_sections = SectionsCache::Stale;
        entry.state_bytes = None;
        let prev_last_event_id = entry.last_event_id;
        let _ = entry.document.take_notifications_dirty();
        let wrote = self
            .inner
            .store
            .write_back(WriteBack {
                id,
                created_at: entry.created_at,
                document: &mut entry.document,
                snapshot_event_id: entry.snapshot_event_id,
                snapshot_epoch: entry.snapshot_epoch,
                tail: &entry.tail,
                newest_update_at: entry.newest_update_at,
            })
            .await;
        let notifications_dirty = entry.document.take_notifications_dirty().any_dirty();
        if notifications_dirty || wrote.is_err() {
            entry.notification_snapshot = None;
        }
        if wrote.is_err() {
            entry.recurring_task_owner_ids = None;
            entry.initial_sql_properties = None;
        }
        match wrote? {
            WroteBack::Stored {
                event_id,
                state_bytes,
            } => {
                if event_id > prev_last_event_id {
                    entry.recurring_task_owner_ids = None;
                    entry.initial_sql_properties = None;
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
    pub(crate) async fn run_exclusive_evicted<F, Fut, T>(&self, id: DocumentId, op: F) -> T
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = T>,
    {
        let finish_guard = SlotFinishGuard {
            cache: self,
            id,
            slot: Some(self.touch(id)),
        };
        let result = if let Some(slot) = finish_guard.slot.as_deref() {
            let mut guard = slot.entry.lock().await;
            *guard = None;
            op().await
        } else {
            op().await
        };
        drop(finish_guard);
        result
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

#[cfg(test)]
mod section_cache_tests {
    use std::collections::BTreeMap;

    use serde_json::json;

    use super::*;
    use crate::crdt::{SectionType, SetSection};

    struct OneDocStore {
        state: Mutex<Vec<u8>>,
        created_at: DateTime<Utc>,
        next_event: Mutex<i64>,
        fail_write_back_with_update: Mutex<Option<Vec<u8>>>,
    }

    impl OneDocStore {
        fn new(document: &CrdtDocument) -> Self {
            Self {
                state: Mutex::new(document.encode_state()),
                created_at: Utc::now(),
                next_event: Mutex::new(0),
                fail_write_back_with_update: Mutex::new(None),
            }
        }
    }

    #[async_trait::async_trait]
    impl DocumentStore for OneDocStore {
        async fn load(&self, _id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
            let state = self.state.lock().unwrap().clone();
            let event_id = *self.next_event.lock().unwrap();
            let document = CrdtDocument::restore(&state, &[]).unwrap();
            Ok(Some(StoredDocument {
                document,
                created_at: self.created_at,
                snapshot_event_id: event_id,
                snapshot_epoch: 0,
                tail: Vec::new(),
                snapshot_current: true,
                newest_update_at: None,
                clients: HashMap::new(),
                is_workspace_index: false,
                skip_notifications: false,
                initial_sql_properties: None,
            }))
        }

        async fn append(&self, _append: Append<'_>) -> RepositoryResult<Appended> {
            let mut next = self.next_event.lock().unwrap();
            *next += 1;
            Ok(Appended::Stored {
                event_id: *next,
                created_at: Utc::now(),
                folder_access_change: FolderAccessChange::None,
            })
        }

        async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
            if let Some(remote_update) = self.fail_write_back_with_update.lock().unwrap().take() {
                write.document.merge_stored_update(&remote_update).unwrap();
                return Err(RepositoryError::storage("simulated write_back error")(
                    "boom",
                ));
            }
            let bytes = write.document.encode_state();
            let len = bytes.len();
            *self.state.lock().unwrap() = bytes;
            let event_id = write
                .tail
                .last()
                .copied()
                .unwrap_or(write.snapshot_event_id);
            Ok(WroteBack::Stored {
                event_id,
                state_bytes: len,
            })
        }
    }

    #[tokio::test]
    async fn document_cache_serves_cached_sections_without_rebuild_and_invalidates_on_change() {
        let mut initial = CrdtDocument::new();
        initial.set_property("title", &json!("Alpha")).unwrap();
        initial
            .define_shape(
                "note".to_string(),
                BTreeMap::from([("summary".to_string(), SectionType::String)]),
            )
            .unwrap();
        initial
            .set_section(&SetSection {
                section: "summary".to_string(),
                value: json!("v1"),
            })
            .unwrap();
        let snapshot_v1 = initial.encode_state();
        let id = DocumentId::new();
        let cache = DocumentCache::new(OneDocStore::new(&initial), 4);

        let loaded = cache.load(id).await.unwrap().unwrap();
        assert_eq!(loaded.get_section("summary").unwrap(), Some(json!("v1")));
        assert_eq!(
            loaded.get_section("properties").unwrap(),
            Some(json!({"title": "Alpha"}))
        );
        assert!(!loaded.has_rebuilt_document());

        cache
            .apply_command(
                id,
                UserId::new(),
                &DocumentCommand::SetSection(SetSection {
                    section: "summary".to_string(),
                    value: json!("v2"),
                }),
            )
            .await
            .unwrap();
        let batch = cache.load_many(&[id]).await.unwrap();
        let updated = batch.get(&id).unwrap().as_ref().unwrap();
        assert_eq!(updated.get_section("summary").unwrap(), Some(json!("v2")));
        assert!(!updated.has_rebuilt_document());

        cache
            .apply_command(
                id,
                UserId::new(),
                &DocumentCommand::RestoreSnapshot {
                    snapshot: snapshot_v1,
                },
            )
            .await
            .unwrap();
        let restored = cache.load(id).await.unwrap().unwrap();
        assert_eq!(restored.get_section("summary").unwrap(), Some(json!("v1")));
        assert!(!restored.has_rebuilt_document());
    }

    #[tokio::test]
    async fn failing_write_back_invalidates_cached_notification_snapshot() {
        let mut initial = CrdtDocument::new();
        initial.set_property("title", &json!("Alpha")).unwrap();
        let id = DocumentId::new();
        let store = OneDocStore::new(&initial);

        let mut peer = CrdtDocument::restore(&initial.encode_state(), &[]).unwrap();
        let sv = peer.state_vector();
        peer.set_property("owner", &json!({ "$user": "u-remote" }))
            .unwrap();
        let remote_update = peer.encode_rest(&sv).unwrap();
        *store.fail_write_back_with_update.lock().unwrap() = Some(remote_update);

        let actor = UserId::new();
        let cache = DocumentCache::new(store, 4);
        let mut local = CrdtDocument::restore(&initial.encode_state(), &[]).unwrap();
        let sv2 = local.state_vector();
        local.set_property("title", &json!("Beta")).unwrap();
        let local_update = local.encode_rest(&sv2).unwrap();
        cache.append_update(id, actor, &local_update).await.unwrap();

        let flushed = cache.flush().await;
        assert_eq!(flushed.failed, 1);

        let sv3 = local.state_vector();
        local.set_property("title", &json!("Gamma")).unwrap();
        let follow_up = local.encode_rest(&sv3).unwrap();
        let outcome = cache
            .append_update(id, actor, &follow_up)
            .await
            .unwrap()
            .unwrap();
        let stored = outcome.stored().unwrap();
        assert!(stored.detected_notifications.is_empty());
    }

    #[tokio::test]
    async fn cancelled_append_completes_store_and_preserves_cache_entry() {
        struct DelayedStore {
            inner: OneDocStore,
            entered: Arc<tokio::sync::Notify>,
            release: Arc<tokio::sync::Notify>,
            appended: Arc<std::sync::atomic::AtomicUsize>,
        }

        #[async_trait::async_trait]
        impl DocumentStore for DelayedStore {
            async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
                self.inner.load(id).await
            }

            async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended> {
                self.entered.notify_waiters();
                self.release.notified().await;
                let res = self.inner.append(append).await?;
                self.appended
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(res)
            }

            async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
                self.inner.write_back(write).await
            }
        }

        let mut initial = CrdtDocument::new();
        initial.set_property("title", &json!("Before")).unwrap();
        let id = DocumentId::new();
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let appended = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let store = DelayedStore {
            inner: OneDocStore::new(&initial),
            entered: Arc::clone(&entered),
            release: Arc::clone(&release),
            appended: Arc::clone(&appended),
        };
        let cache = DocumentCache::new(store, 4);

        let mut peer = CrdtDocument::restore(&initial.encode_state(), &[]).unwrap();
        let sv = peer.state_vector();
        peer.set_property("title", &json!("After")).unwrap();
        let delta = peer.encode_rest(&sv).unwrap();

        let entered_fut = entered.notified();
        {
            let append_fut = cache.append_update(id, UserId::new(), &delta);
            tokio::select! {
                biased;
                () = entered_fut => {}
                _ = append_fut => panic!("append should wait on release"),
            }
        }
        release.notify_waiters();
        let loaded = cache.load(id).await.unwrap().unwrap();
        assert_eq!(appended.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(loaded.last_event_id, 1);
        assert_eq!(
            loaded.document().get_properties().unwrap()["title"],
            json!("After")
        );
    }

    #[tokio::test]
    async fn panicking_append_releases_slot_via_finish_guard() {
        struct PanicOnceStore {
            inner: OneDocStore,
            panicked: std::sync::atomic::AtomicBool,
        }

        #[async_trait::async_trait]
        impl DocumentStore for PanicOnceStore {
            async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
                self.inner.load(id).await
            }

            async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended> {
                if !self
                    .panicked
                    .swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    panic!("simulated append panic");
                }
                self.inner.append(append).await
            }

            async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
                self.inner.write_back(write).await
            }
        }

        let mut initial = CrdtDocument::new();
        initial.set_property("title", &json!("Before")).unwrap();
        let id = DocumentId::new();
        let cache = DocumentCache::new(
            PanicOnceStore {
                inner: OneDocStore::new(&initial),
                panicked: std::sync::atomic::AtomicBool::new(false),
            },
            1,
        );
        let mut peer = CrdtDocument::restore(&initial.encode_state(), &[]).unwrap();
        let sv = peer.state_vector();
        peer.set_property("title", &json!("After")).unwrap();
        let delta = peer.encode_rest(&sv).unwrap();

        let err = cache
            .append_update(id, UserId::new(), &delta)
            .await
            .unwrap_err();
        assert!(matches!(err, RepositoryError::Storage { .. }));

        let loaded = cache.load(id).await.unwrap().unwrap();
        assert_eq!(
            loaded.document().get_properties().unwrap()["title"],
            json!("Before")
        );
        cache
            .append_update(id, UserId::new(), &delta)
            .await
            .unwrap()
            .unwrap();
        let after = cache.load(id).await.unwrap().unwrap();
        assert_eq!(
            after.document().get_properties().unwrap()["title"],
            json!("After")
        );
    }
}
