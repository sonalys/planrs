use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::atomic::{AtomicUsize, Ordering},
};

use chrono::{DateTime, Utc};
use planrs_api::{
    FolderPropertySchemaRecord, PropertySchemaEntry, is_standalone_workspace_page,
    resolve_folder_property_schema, validate_properties_map_against_schema,
};
use planrs_automation::{
    AutomationTriggerSubscription, DocumentTriggerProjection, ExecutionLocality,
    ExistingTriggerState, MissedFirePolicy, RECURRING_TASK_DUE_KIND, TriggerDependency, TriggerKey,
    TriggerMatchScope, TriggerNotificationSpec, TriggerOwner, TriggerOwnerKind, TriggerRecurrence,
    TriggerRegistry, advance_after_fire, compute_spec_hash, reconcile_dependency_refresh,
    reconcile_triggers,
};
use serde_json::Value;
use tokio::sync::Mutex;

use super::{
    InMemoryAccessRepository, InMemoryUserRepository, LiveDocumentSet, NotificationStore,
    RelationStore, rejected,
};
use crate::{
    crdt::{CrdtDocument, PAGES_BY_ID, SearchTextUpdate, TriggerInvocation},
    ports::repository::{
        AutomationSchedule, BlobKindFilter, ClaimedTrigger, ClaimedTriggerDependency, ClientOwners,
        DeletedDocuments, DocumentActivity, DocumentBatchEntry, DocumentBatchError,
        DocumentBatchWriter, DocumentCommand, DocumentComment, DocumentId, DocumentMention,
        DocumentRepository, DocumentSectionChange, DocumentSnapshot, DocumentSnapshotHistory,
        DocumentSnapshotHistorySummary, DocumentSnapshotSummary, DocumentSummary, DocumentUpdate,
        DueAutomation, FolderAccessChange, IndexedRecurringTaskTrigger, KnownDocumentState,
        LoadedDocument, NotificationAction, PlannedDocument, RepoDocumentSearchCandidate,
        RepoDocumentSearchQuery, RepoTriggerInvocation, RepositoryError, RepositoryResult,
        RestoredDocumentSnapshot, ScheduledRun, ScheduledTriggerCandidate, UpdateOutcome,
        UploadedBlobIndex, UploadedBlobSummary, UploadedBlobsQuery, UserDocumentActivity, UserId,
    },
    services::{
        planning::{
            apply_crdt_property_updates_with_seed, claim_clients, commented_members,
            has_applicable_crdt_property_overrides, learnt_schedule, next_scheduled_run,
            plan_batch_document_with_schemas, projected_triggers, reread_schedule,
            scheduled_automations, tagged_members,
        },
        property_schemas::{
            MovedIndexFolder, diff_moved_index_folders, diff_rekeyed_index_folders,
            diff_removed_index_folders, index_folder_snapshot, validate_moved_index_folder,
        },
    },
};
fn row_limit(limit: i64) -> usize {
    usize::try_from(limit).unwrap_or(0)
}

#[derive(Clone)]
struct MemoryDocumentSnapshot {
    id: i64,
    document_id: DocumentId,
    counter: i64,
    snapshot: Vec<u8>,
    size_bytes: i64,
    actor_id: Option<UserId>,
    created_at: DateTime<Utc>,
    blob_ids: BTreeSet<DocumentId>,
}

pub(super) struct MemoryDocument {
    snapshot: Vec<u8>,
    pub(super) snapshot_event_id: i64,
    snapshot_epoch: i64,
    next_snapshot_counter: i64,
    events: Vec<DocumentUpdate>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    deleted_at: Option<DateTime<Utc>>,
    deleted_by: Option<UserId>,
    properties: Value,
    author_id: Option<UserId>,
    live: Option<CrdtDocument>,
    clients: ClientOwners,
    mentions: BTreeMap<UserId, DateTime<Utc>>,
    commenters: BTreeMap<UserId, DateTime<Utc>>,
    automations: BTreeMap<String, MemoryAutomation>,
    trigger_owners: BTreeMap<(TriggerOwnerKind, String), TriggerOwner>,
    triggers: BTreeMap<TriggerKey, MemoryTrigger>,
    trigger_firings: BTreeMap<TriggerKey, (Option<String>, Option<DateTime<Utc>>)>,
    uploaded_blob: Option<UploadedBlobIndex>,
    search_chunks: BTreeMap<String, String>,
    histories: Vec<DocumentSnapshotHistory>,
    snapshots: Vec<MemoryDocumentSnapshot>,
    seen_notification_keys: HashSet<String>,
}
#[derive(Clone, Debug)]
struct MemoryTrigger {
    parent_block_id: Option<String>,
    recurrence: TriggerRecurrence,
    missed_policy: MissedFirePolicy,
    locality: ExecutionLocality,
    fire_at: Option<DateTime<Utc>>,
    occurrence_key: Option<String>,
    last_fired_occurrence_key: Option<String>,
    last_fired_at: Option<DateTime<Utc>>,
    dependencies: Vec<TriggerDependency>,
    notification: Option<TriggerNotificationSpec>,
    metadata: Option<Value>,
    spec_hash: String,
}
#[derive(Clone)]
struct MemoryAutomation {
    author_id: UserId,
    definition: Value,
    every_minutes: Option<u32>,
    next_run_at: Option<DateTime<Utc>>,
    schedule_error: Option<String>,
    anchor_at: Option<DateTime<Utc>>,
    last_run_at: Option<DateTime<Utc>>,
    last_result: Option<Value>,
    trigger_subscriptions: Vec<AutomationTriggerSubscription>,
}

fn resolve_external_trigger_dependencies(
    projection: &mut DocumentTriggerProjection,
    source_props: &HashMap<DocumentId, Value>,
) {
    let registry = TriggerRegistry::global();
    for trigger in &mut projection.triggers {
        if trigger.fire_at_ms.is_some() {
            continue;
        }
        for dep in &trigger.dependencies {
            let TriggerDependency::DocumentProperty {
                document_id,
                property,
            } = dep;
            let Ok(src_id) = DocumentId::parse(document_id) else {
                continue;
            };
            let Some(props) = source_props.get(&src_id).and_then(Value::as_object) else {
                continue;
            };
            if let Some((ms, occ)) =
                registry.resolve_property_dependency(&trigger.trigger_kind, props, property)
            {
                trigger.fire_at_ms = Some(ms);
                trigger.occurrence_key = Some(occ);
                trigger.recompute_spec_hash();
                break;
            }
        }
    }
}

fn sync_memory_triggers(
    owners: &mut BTreeMap<(TriggerOwnerKind, String), TriggerOwner>,
    triggers: &mut BTreeMap<TriggerKey, MemoryTrigger>,
    firings: &mut BTreeMap<TriggerKey, (Option<String>, Option<DateTime<Utc>>)>,
    projection: &DocumentTriggerProjection,
    now: DateTime<Utc>,
    suppress_past_on_insert: bool,
    restore_from_firings: bool,
) {
    let existing_owners: Vec<(TriggerOwnerKind, String)> = owners.keys().cloned().collect();
    let mut existing_triggers: Vec<ExistingTriggerState> = triggers
        .iter()
        .map(|(key, trig)| ExistingTriggerState {
            key: key.clone(),
            fire_at_ms: trig.fire_at.map(|at| at.timestamp_millis()),
            occurrence_key: trig.occurrence_key.clone(),
            last_fired_occurrence_key: trig.last_fired_occurrence_key.clone(),
            last_fired_at_ms: trig.last_fired_at.map(|at| at.timestamp_millis()),
            spec_hash: trig.spec_hash.clone(),
        })
        .collect();
    if restore_from_firings {
        for (key, (last_occ, last_at)) in firings.iter() {
            if triggers.contains_key(key) {
                continue;
            }
            existing_triggers.push(ExistingTriggerState {
                key: key.clone(),
                fire_at_ms: None,
                occurrence_key: last_occ.clone(),
                last_fired_occurrence_key: last_occ.clone(),
                last_fired_at_ms: last_at.map(|at| at.timestamp_millis()),
                spec_hash: "\0restore".to_owned(),
            });
        }
    }
    let plan = reconcile_triggers(
        &existing_owners,
        &existing_triggers,
        projection,
        now.timestamp_millis(),
        suppress_past_on_insert,
    );
    for removed in &plan.remove_owners {
        owners.remove(removed);
        triggers.retain(|key, _| !(key.owner_kind == removed.0 && key.owner_id == removed.1));
        firings.retain(|key, _| !(key.owner_kind == removed.0 && key.owner_id == removed.1));
    }
    for removed_key in &plan.remove_triggers {
        triggers.remove(removed_key);
        firings.remove(removed_key);
    }
    for owner in plan.upsert_owners {
        owners.insert((owner.kind, owner.id.clone()), owner);
    }
    for write in plan.upsert_triggers {
        let key = write.trigger.key();
        let last_fired_at = write
            .last_fired_at_ms
            .and_then(DateTime::from_timestamp_millis);
        if write.last_fired_occurrence_key.is_some() || last_fired_at.is_some() {
            firings.insert(
                key.clone(),
                (write.last_fired_occurrence_key.clone(), last_fired_at),
            );
        } else {
            firings.remove(&key);
        }
        let entry = MemoryTrigger {
            parent_block_id: write.trigger.owner.parent_block_id,
            recurrence: write.trigger.recurrence,
            missed_policy: write.trigger.missed_policy,
            locality: write.trigger.locality,
            fire_at: write
                .trigger
                .fire_at_ms
                .and_then(DateTime::from_timestamp_millis),
            occurrence_key: write.trigger.occurrence_key,
            last_fired_occurrence_key: write.last_fired_occurrence_key,
            last_fired_at,
            dependencies: write.trigger.dependencies,
            notification: write.trigger.notification,
            metadata: write.trigger.metadata,
            spec_hash: write.trigger.spec_hash,
        };
        triggers.insert(key, entry);
    }
}

fn collect_live_source_props(
    documents: &HashMap<DocumentId, MemoryDocument>,
    override_doc: Option<(DocumentId, &Value)>,
) -> HashMap<DocumentId, Value> {
    let mut map = HashMap::with_capacity(documents.len());
    for (doc_id, doc) in documents {
        if doc.deleted_at.is_none() {
            map.insert(*doc_id, doc.properties.clone());
        }
    }
    if let Some((doc_id, props)) = override_doc {
        map.insert(doc_id, props.clone());
    }
    map
}

fn refresh_memory_dependent_triggers_for_source(
    documents: &mut HashMap<DocumentId, MemoryDocument>,
    source_id: DocumentId,
    source_props: Option<&Value>,
    now: DateTime<Utc>,
) {
    let registry = TriggerRegistry::global();
    let mut live_props: HashMap<DocumentId, Value> = documents
        .iter()
        .filter(|(doc_id, doc)| **doc_id != source_id && doc.deleted_at.is_none())
        .map(|(doc_id, doc)| (*doc_id, doc.properties.clone()))
        .collect();
    if let Some(props) = source_props {
        live_props.insert(source_id, props.clone());
    }
    for document in documents.values_mut() {
        for (key, trig) in &mut document.triggers {
            let references_source = trig.dependencies.iter().any(|dep| {
                let TriggerDependency::DocumentProperty { document_id, .. } = dep;
                DocumentId::parse(document_id).ok() == Some(source_id)
            });
            if !references_source {
                continue;
            }
            let mut resolved = None;
            for dep in &trig.dependencies {
                let TriggerDependency::DocumentProperty {
                    document_id,
                    property,
                } = dep;
                let Ok(dep_doc_id) = DocumentId::parse(document_id) else {
                    continue;
                };
                if let Some(found) = live_props
                    .get(&dep_doc_id)
                    .and_then(Value::as_object)
                    .and_then(|props| {
                        registry.resolve_property_dependency(&key.trigger_kind, props, property)
                    })
                {
                    resolved = Some(found);
                    break;
                }
            }
            let refreshed = reconcile_dependency_refresh(
                &trig.recurrence,
                trig.missed_policy,
                trig.fire_at.map(|at| at.timestamp_millis()),
                trig.occurrence_key.as_deref(),
                trig.last_fired_occurrence_key.as_deref(),
                resolved,
                now.timestamp_millis(),
            );
            if refreshed.changed {
                trig.fire_at = refreshed
                    .fire_at_ms
                    .and_then(DateTime::from_timestamp_millis);
                trig.occurrence_key = refreshed.occurrence_key;
                trig.last_fired_occurrence_key = refreshed.last_fired_occurrence_key;
                if let Some(owner) = document
                    .trigger_owners
                    .get(&(key.owner_kind, key.owner_id.clone()))
                {
                    trig.spec_hash = compute_spec_hash(
                        owner,
                        &key.trigger_kind,
                        &key.slot_key,
                        &trig.recurrence,
                        trig.missed_policy,
                        trig.locality,
                        trig.fire_at.map(|at| at.timestamp_millis()),
                        trig.occurrence_key.as_deref(),
                        &trig.dependencies,
                        trig.notification.as_ref(),
                        trig.metadata.as_ref(),
                    );
                }
            }
        }
    }
}

fn subscription_matches_trigger(
    sub: &AutomationTriggerSubscription,
    key: &TriggerKey,
    parent_block_id: Option<&str>,
) -> bool {
    if sub.trigger_kind != key.trigger_kind {
        return false;
    }
    match sub.match_scope {
        TriggerMatchScope::Exact => {
            sub.target_owner_kind == key.owner_kind && sub.target_owner_id == key.owner_id
        }
        TriggerMatchScope::Children => {
            sub.target_owner_kind == TriggerOwnerKind::Block
                && parent_block_id.is_some_and(|parent| parent == sub.target_owner_id)
        }
    }
}

impl MemoryAutomation {
    fn new(
        author_id: UserId,
        definition: Value,
        every_minutes: Option<u32>,
        trigger_subscriptions: Vec<AutomationTriggerSubscription>,
        now: DateTime<Utc>,
    ) -> Self {
        let next = learnt_schedule(&definition, now);
        Self {
            author_id,
            definition,
            every_minutes,
            next_run_at: next.at,
            schedule_error: next.error,
            anchor_at: Some(now),
            last_run_at: None,
            last_result: None,
            trigger_subscriptions,
        }
    }
}
fn automations_since(
    document: &CrdtDocument,
    before: &BTreeMap<String, MemoryAutomation>,
    actor_id: UserId,
    now: DateTime<Utc>,
) -> BTreeMap<String, MemoryAutomation> {
    scheduled_automations(document)
        .into_iter()
        .map(|scheduled| {
            let previous = before.get(&scheduled.id);
            let automation = match previous {
                Some(kept) if kept.definition == scheduled.definition => MemoryAutomation {
                    trigger_subscriptions: scheduled.trigger_subscriptions,
                    ..kept.clone()
                },
                _ => MemoryAutomation {
                    last_run_at: previous.and_then(|previous| previous.last_run_at),
                    last_result: previous.and_then(|previous| previous.last_result.clone()),
                    ..MemoryAutomation::new(
                        actor_id,
                        scheduled.definition,
                        scheduled.every_minutes,
                        scheduled.trigger_subscriptions,
                        now,
                    )
                },
            };
            (scheduled.id, automation)
        })
        .collect()
}
fn mentions_since(
    document: &CrdtDocument,
    before: &BTreeMap<UserId, DateTime<Utc>>,
    now: DateTime<Utc>,
) -> BTreeMap<UserId, DateTime<Utc>> {
    tagged_members(document)
        .into_iter()
        .map(|member| (member, before.get(&member).copied().unwrap_or(now)))
        .collect()
}
fn commenters_since(
    document: &CrdtDocument,
    before: &BTreeMap<UserId, DateTime<Utc>>,
    now: DateTime<Utc>,
) -> BTreeMap<UserId, DateTime<Utc>> {
    commented_members(document)
        .into_iter()
        .map(|member| (member, before.get(&member).copied().unwrap_or(now)))
        .collect()
}

impl MemoryDocument {
    fn joined_search_text(&self) -> String {
        let mut out = String::new();
        for text in self.search_chunks.values() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(text);
        }
        out
    }

    fn apply_search_update(&mut self, update: SearchTextUpdate) {
        match update {
            SearchTextUpdate::Replace(chunks) => {
                self.search_chunks = chunks;
            }
            SearchTextUpdate::Patch(delta) => {
                for key in delta.deletes {
                    self.search_chunks.remove(&key);
                }
                for (key, text) in delta.upserts {
                    self.search_chunks.insert(key, text);
                }
            }
        }
    }

    fn summary(&self, id: DocumentId) -> DocumentSummary {
        DocumentSummary {
            id,
            created_at: self.created_at,
            updated_at: self.updated_at,
            deleted_at: self.deleted_at,
            deleted_by: self.deleted_by,
            properties: self.properties.clone(),
        }
    }
    fn last_event_id(&self) -> i64 {
        self.events
            .last()
            .map_or(self.snapshot_event_id, |event| event.id)
    }

    fn loaded(&self, id: DocumentId, pages_by_id: bool) -> RepositoryResult<LoadedDocument> {
        let document = CrdtDocument::restore(&self.snapshot, &[])
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        Ok(LoadedDocument::from_document(
            self.declared(document, id, pages_by_id)?,
            self.last_event_id(),
            self.snapshot_epoch,
        ))
    }
    fn restored(&self, id: DocumentId, pages_by_id: bool) -> RepositoryResult<CrdtDocument> {
        let updates = self
            .events
            .iter()
            .filter(|event| event.id > self.snapshot_event_id)
            .map(|event| event.update.clone())
            .collect::<Vec<_>>();
        let document = CrdtDocument::restore(&self.snapshot, &updates)
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        self.declared(document, id, pages_by_id)
    }
    fn declared(
        &self,
        mut document: CrdtDocument,
        id: DocumentId,
        pages_by_id: bool,
    ) -> RepositoryResult<CrdtDocument> {
        document
            .declare_from_row(
                pages_by_id,
                &id.to_string(),
                self.properties.get("content_type").and_then(Value::as_str),
            )
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        Ok(document)
    }
}
#[derive(Default)]
struct DocumentReads {
    summaries: AtomicUsize,
    document_loads: AtomicUsize,
}

#[derive(Default)]
struct MemoryPropertySchemas {
    next_version: u64,
    schemas: HashMap<String, FolderPropertySchemaRecord>,
}

pub struct InMemoryDocumentRepository {
    pub(super) documents: Mutex<HashMap<DocumentId, MemoryDocument>>,
    property_schemas: Mutex<MemoryPropertySchemas>,
    next_event_id: Mutex<i64>,
    next_history_id: Mutex<i64>,
    next_snapshot_id: Mutex<i64>,
    reads: DocumentReads,
    panicking_runs: std::sync::Mutex<HashSet<String>>,
    #[cfg(test)]
    remove_block_before_command: std::sync::Mutex<Option<String>>,
    #[cfg(test)]
    apply_command_barrier: std::sync::Mutex<Option<std::sync::Arc<tokio::sync::Barrier>>>,
    #[cfg(test)]
    fail_next_apply_command: std::sync::Mutex<Option<RepositoryError>>,
    pages_by_id: bool,
    permission_generation: std::sync::OnceLock<std::sync::Arc<std::sync::atomic::AtomicI64>>,
    relations: std::sync::OnceLock<RelationStore>,
    notifications: std::sync::OnceLock<NotificationStore>,
    live_documents: std::sync::OnceLock<LiveDocumentSet>,
}

impl Default for InMemoryDocumentRepository {
    fn default() -> Self {
        Self {
            documents: Mutex::default(),
            property_schemas: Mutex::default(),
            next_event_id: Mutex::default(),
            next_history_id: Mutex::default(),
            next_snapshot_id: Mutex::default(),
            reads: DocumentReads::default(),
            panicking_runs: std::sync::Mutex::default(),
            #[cfg(test)]
            remove_block_before_command: std::sync::Mutex::default(),
            #[cfg(test)]
            apply_command_barrier: std::sync::Mutex::default(),
            #[cfg(test)]
            fail_next_apply_command: std::sync::Mutex::default(),
            pages_by_id: PAGES_BY_ID,
            permission_generation: std::sync::OnceLock::new(),
            relations: std::sync::OnceLock::new(),
            notifications: std::sync::OnceLock::new(),
            live_documents: std::sync::OnceLock::new(),
        }
    }
}

impl InMemoryDocumentRepository {
    pub fn with_pages_by_id(pages_by_id: bool) -> Self {
        Self {
            pages_by_id,
            ..Self::default()
        }
    }
    #[must_use]
    pub fn with_permission_generation(
        self,
        permission_generation: std::sync::Arc<std::sync::atomic::AtomicI64>,
    ) -> Self {
        let _ = self.permission_generation.set(permission_generation);
        self
    }

    pub fn attach_permission_generation(
        &self,
        permission_generation: std::sync::Arc<std::sync::atomic::AtomicI64>,
    ) {
        let _ = self.permission_generation.set(permission_generation);
    }

    #[must_use]
    pub fn with_users(self, users: &InMemoryUserRepository) -> Self {
        self.attach_users(users);
        self
    }

    pub fn attach_users(&self, users: &InMemoryUserRepository) {
        let _ = self.relations.set(users.relations.clone());
        let _ = self
            .permission_generation
            .set(users.permission_generation.clone());
        let _ = self.notifications.set(users.notifications.clone());
        let _ = self.live_documents.set(users.live_documents.clone());
        let mut live_guard = users.live_documents.lock().unwrap();
        let live_set = live_guard.get_or_insert_with(HashSet::new);
        if let Ok(documents) = self.documents.try_lock() {
            for (doc_id, doc) in documents.iter() {
                if doc.deleted_at.is_none() {
                    live_set.insert(*doc_id);
                }
            }
        }
    }

    async fn apply_memory_index_folder_access(
        &self,
        rekeyed: &[(String, String)],
        removed: &[String],
    ) -> FolderAccessChange {
        if rekeyed.is_empty() && removed.is_empty() {
            return FolderAccessChange::None;
        }
        let Some(relations_store) = self.relations.get() else {
            return FolderAccessChange::None;
        };
        let mut relations = relations_store.lock().await;
        let mut change = FolderAccessChange::None;
        if !rekeyed.is_empty() {
            let rekey_map: HashMap<&str, &str> = rekeyed
                .iter()
                .map(|(old, new)| (old.as_str(), new.as_str()))
                .collect();
            let mut moved: Vec<((String, String, String), String)> = Vec::new();
            relations.retain(|(subject, object_type, object_id), relation| {
                if object_type == "folder"
                    && let Some(&new_key) = rekey_map.get(object_id.as_str())
                {
                    moved.push((
                        (subject.clone(), object_type.clone(), new_key.to_string()),
                        relation.clone(),
                    ));
                    false
                } else {
                    true
                }
            });
            if !moved.is_empty() {
                for ((subject, object_type, object_id), relation) in moved {
                    if relation == "owner"
                        && relations.iter().any(
                            |((_, existing_type, existing_id), existing_rel)| {
                                existing_type == "folder"
                                    && existing_id == &object_id
                                    && existing_rel == "owner"
                            },
                        )
                    {
                        continue;
                    }
                    relations
                        .entry((subject, object_type, object_id))
                        .or_insert(relation);
                }
                change = FolderAccessChange::BroadcastAll;
            }
        }
        if !removed.is_empty() {
            let removed_set: HashSet<&str> = removed.iter().map(String::as_str).collect();
            let before_len = relations.len();
            relations.retain(|(_, object_type, object_id), _| {
                !(object_type == "folder" && removed_set.contains(object_id.as_str()))
            });
            if relations.len() != before_len {
                change = FolderAccessChange::BroadcastAll;
            }
        }
        if change != FolderAccessChange::None
            && let Some(generation) = self.permission_generation.get()
        {
            generation.fetch_add(1, Ordering::AcqRel);
        }
        change
    }

    fn mark_live(&self, ids: impl IntoIterator<Item = DocumentId>) {
        if let Some(live_documents) = self.live_documents.get() {
            let mut guard = live_documents.lock().unwrap();
            let set = guard.get_or_insert_with(HashSet::new);
            for id in ids {
                set.insert(id);
            }
        }
    }

    fn mark_dead(&self, ids: &[DocumentId]) {
        if let Some(live_documents) = self.live_documents.get() {
            let mut guard = live_documents.lock().unwrap();
            if let Some(set) = guard.as_mut() {
                for id in ids {
                    set.remove(id);
                }
            }
        }
    }

    fn cascade_delete_notifications(&self, trashed: &[DocumentId]) -> Vec<UserId> {
        self.mark_dead(trashed);
        let Some(notifications) = self.notifications.get() else {
            return Vec::new();
        };
        let trashed_set: HashSet<DocumentId> = trashed.iter().copied().collect();
        let mut guard = notifications.lock().unwrap();
        let mut affected_users = BTreeSet::new();
        for (&user_id, bucket) in guard.iter_mut() {
            let before = bucket.len();
            bucket.retain(|(_, _, record)| {
                !record
                    .document_id
                    .is_some_and(|doc_id| trashed_set.contains(&doc_id))
            });
            if bucket.len() != before {
                affected_users.insert(user_id);
            }
            for (_, _, record) in bucket.iter_mut() {
                let NotificationAction::Redirect {
                    document_id: ref target_str,
                    ..
                } = record.action;
                if let Ok(target_doc) = DocumentId::parse(target_str)
                    && Some(target_doc) != record.document_id
                    && trashed_set.contains(&target_doc)
                    && let Some(owner_doc) = record.document_id
                {
                    record.action = NotificationAction::Redirect {
                        document_id: owner_doc.to_string(),
                        block_id: None,
                        property: None,
                        label: None,
                    };
                    affected_users.insert(user_id);
                }
            }
        }
        affected_users.into_iter().collect()
    }

    fn bump_permission_generation(&self) {
        if let Some(generation) = self.permission_generation.get() {
            generation.fetch_add(1, Ordering::SeqCst);
        }
    }
    pub fn summary_reads(&self) -> usize {
        self.reads.summaries.load(Ordering::Relaxed)
    }
    pub fn document_loads(&self) -> usize {
        self.reads.document_loads.load(Ordering::Relaxed)
    }
    pub fn panic_when_running(&self, automation_id: &str) {
        self.panicking_runs
            .lock()
            .unwrap()
            .insert(automation_id.to_string());
    }
    pub async fn corrupt_document(&self, id: DocumentId) {
        let mut documents = self.documents.lock().await;
        let document = documents.get_mut(&id).expect("the document exists");
        document.snapshot = vec![0xff, 0xff, 0xff, 0xff, 0xff];
        document.live = None;
    }

    #[cfg(test)]
    pub async fn mark_automation_unreadable(
        &self,
        id: DocumentId,
        automation_id: &str,
        error: &str,
    ) {
        let mut documents = self.documents.lock().await;
        let document = documents.get_mut(&id).expect("the document exists");
        if document.deleted_at.is_some() {
            return;
        }
        let automation = document
            .automations
            .get_mut(automation_id)
            .expect("the automation exists");
        automation.next_run_at = None;
        automation.schedule_error = Some(error.to_owned());
    }

    #[cfg(test)]
    pub async fn set_automation_next_run_at(
        &self,
        id: DocumentId,
        automation_id: &str,
        next_run_at: DateTime<Utc>,
    ) {
        let mut documents = self.documents.lock().await;
        let document = documents.get_mut(&id).expect("the document exists");
        let automation = document
            .automations
            .get_mut(automation_id)
            .expect("the automation exists");
        automation.next_run_at = Some(next_run_at);
        automation.schedule_error = None;
    }

    #[cfg(test)]
    pub fn remove_block_before_next_command(&self, block_id: &str) {
        *self.remove_block_before_command.lock().unwrap() = Some(block_id.to_owned());
    }

    #[cfg(test)]
    pub fn set_apply_command_barrier(&self, barrier: Option<std::sync::Arc<tokio::sync::Barrier>>) {
        *self.apply_command_barrier.lock().unwrap() = barrier;
    }

    #[cfg(test)]
    pub fn fail_next_apply_command_with(&self, error: RepositoryError) {
        *self.fail_next_apply_command.lock().unwrap() = Some(error);
    }

    fn is_workspace_page(document: &MemoryDocument) -> bool {
        document.deleted_at.is_none()
            && document
                .properties
                .get("content_type")
                .and_then(Value::as_str)
                == Some("page")
            && document
                .properties
                .get("folder")
                .and_then(Value::as_str)
                .is_some()
    }

    async fn validate_moved_workspace_index_folders(
        &self,
        documents: &HashMap<DocumentId, MemoryDocument>,
        moved_folders: &[MovedIndexFolder],
    ) -> RepositoryResult<()> {
        if moved_folders.is_empty() {
            return Ok(());
        }
        let records: Vec<FolderPropertySchemaRecord> = self
            .property_schemas
            .lock()
            .await
            .schemas
            .values()
            .cloned()
            .collect();
        for moved in moved_folders {
            let mut all_keys = Vec::with_capacity(1 + moved.subtree_folder_keys.len());
            all_keys.push(moved.moving_folder_key.trim().trim_matches('/').to_string());
            for key in &moved.subtree_folder_keys {
                let normalized = key.trim().trim_matches('/').to_string();
                if !normalized.is_empty() && !all_keys.contains(&normalized) {
                    all_keys.push(normalized);
                }
            }
            let has_docs = documents.values().any(|doc| {
                doc.deleted_at.is_none()
                    && is_standalone_workspace_page(&doc.properties)
                    && doc
                        .properties
                        .get("folder")
                        .and_then(Value::as_str)
                        .map(|raw| raw.trim().trim_matches('/'))
                        .is_some_and(|folder| {
                            all_keys.iter().any(|key| {
                                folder == key
                                    || folder
                                        .strip_prefix(key.as_str())
                                        .is_some_and(|rest| rest.starts_with('/'))
                            })
                        })
            });
            validate_moved_index_folder(moved, has_docs, &records)
                .map_err(RepositoryError::InvalidUpdate)?;
        }
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    async fn store_change(
        &self,
        id: DocumentId,
        document: &mut MemoryDocument,
        crdt: &CrdtDocument,
        source_props: &HashMap<DocumentId, Value>,
        actor_id: UserId,
        delta: Vec<u8>,
        detected_notifications: Vec<crate::crdt::DetectedDocumentNotification>,
    ) -> RepositoryResult<(UpdateOutcome, DateTime<Utc>, Value)> {
        let properties_changed = crdt.take_properties_changed();
        let projected = crdt
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)));
        if properties_changed
            && let Some(projected_map) = &projected
            && is_standalone_workspace_page(&document.properties)
            && let Some(folder) = document
                .properties
                .get("folder")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        {
            let records: Vec<FolderPropertySchemaRecord> = self
                .property_schemas
                .lock()
                .await
                .schemas
                .values()
                .cloned()
                .collect();
            let resolved = resolve_folder_property_schema(folder, &records);
            let schema = resolved.custom_effective_entries();
            if !schema.is_empty() {
                validate_properties_map_against_schema(projected_map, &schema)
                    .map_err(RepositoryError::InvalidUpdate)?;
            }
        }
        let section_changes = crdt
            .take_section_changes()
            .into_iter()
            .map(|section| {
                Ok(DocumentSectionChange {
                    value: crdt
                        .get_section(&section)
                        .map_err(|error| RepositoryError::InvalidUpdate(error.to_string()))?,
                    section,
                })
            })
            .collect::<RepositoryResult<Vec<_>>>()?;
        if let Some(projected) = projected {
            let mut next = serde_json::Map::new();
            if let Value::Object(current) = &document.properties {
                for key in crate::crdt::STRUCTURAL_PROPERTY_KEYS {
                    if let Some(value) = current.get(key) {
                        next.insert(key.to_string(), value.clone());
                    }
                }
            }
            next.extend(projected);
            document.properties = Value::Object(next);
        }
        let mut next_event_id = self.next_event_id.lock().await;
        *next_event_id += 1;
        let event = DocumentUpdate {
            id: *next_event_id,
            actor_id,
            created_at: Utc::now(),
            update: delta,
            section_changes,
            detected_notifications,
            removed_recurring_task_ids: Vec::new(),
            recurring_tasks_changed: false,
            folder_access_change: FolderAccessChange::None,
        };
        document.mentions = mentions_since(crdt, &document.mentions, event.created_at);
        document.commenters = commenters_since(crdt, &document.commenters, event.created_at);
        document.automations =
            automations_since(crdt, &document.automations, actor_id, event.created_at);
        let before_recurring_tasks: Vec<String> = document
            .triggers
            .keys()
            .filter(|key| key.trigger_kind == RECURRING_TASK_DUE_KIND)
            .map(|key| key.owner_id.clone())
            .collect();
        let mut props_with_self = source_props.clone();
        props_with_self.insert(id, document.properties.clone());
        let doc_id_str = id.to_string();
        let mut projection = projected_triggers(crdt, Some(&doc_id_str));
        resolve_external_trigger_dependencies(&mut projection, &props_with_self);
        sync_memory_triggers(
            &mut document.trigger_owners,
            &mut document.triggers,
            &mut document.trigger_firings,
            &projection,
            event.created_at,
            true,
            false,
        );
        let after_has_recurring = document
            .triggers
            .keys()
            .any(|key| key.trigger_kind == RECURRING_TASK_DUE_KIND);
        let recurring_tasks_changed = !before_recurring_tasks.is_empty() || after_has_recurring;
        let mut removed_recurring_task_ids = Vec::new();
        if !before_recurring_tasks.is_empty() {
            let after_present: HashSet<&str> = document
                .triggers
                .keys()
                .filter(|key| key.trigger_kind == RECURRING_TASK_DUE_KIND)
                .map(|key| key.owner_id.as_str())
                .collect();
            let mut seen = HashSet::new();
            for task_id in before_recurring_tasks {
                if !after_present.contains(task_id.as_str()) && seen.insert(task_id.clone()) {
                    removed_recurring_task_ids.push(task_id);
                }
            }
        }
        let mut event = event;
        event.removed_recurring_task_ids = removed_recurring_task_ids;
        event.recurring_tasks_changed = recurring_tasks_changed;
        document.events.push(event.clone());
        document.author_id.get_or_insert(actor_id);
        document.updated_at = event.created_at;
        document.snapshot = crdt.encode_state();
        document.snapshot_event_id = event.id;
        document.live = None;
        if let Some(search_update) = crdt.take_search_text_update() {
            document.apply_search_update(search_update);
        }
        let created_at = event.created_at;
        let updated_props = document.properties.clone();
        Ok((UpdateOutcome::Stored(event), created_at, updated_props))
    }
}

#[async_trait::async_trait]
impl DocumentRepository for InMemoryDocumentRepository {
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<DocumentSummary> {
        let now = Utc::now();
        let mut documents = self.documents.lock().await;
        if documents.contains_key(&id) {
            return Err(RepositoryError::DocumentIdTaken(id));
        }
        documents.insert(
            id,
            MemoryDocument {
                snapshot: CrdtDocument::new().encode_state(),
                snapshot_event_id: 0,
                snapshot_epoch: 0,
                next_snapshot_counter: 0,
                events: Vec::new(),
                created_at: now,
                updated_at: now,
                deleted_at: None,
                deleted_by: None,
                properties: properties.clone(),
                author_id: None,
                live: None,
                clients: ClientOwners::new(),
                mentions: BTreeMap::new(),
                commenters: BTreeMap::new(),
                automations: BTreeMap::new(),
                trigger_owners: BTreeMap::new(),
                triggers: BTreeMap::new(),
                trigger_firings: BTreeMap::new(),
                uploaded_blob: None,
                search_chunks: BTreeMap::new(),
                histories: Vec::new(),
                snapshots: Vec::new(),
                seen_notification_keys: HashSet::new(),
            },
        );
        self.mark_live([id]);
        refresh_memory_dependent_triggers_for_source(&mut documents, id, Some(properties), now);
        Ok(DocumentSummary {
            id,
            created_at: now,
            updated_at: now,
            deleted_at: None,
            deleted_by: None,
            properties: properties.clone(),
        })
    }

    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(id, _)| before.is_none_or(|before| **id < before))
            .filter(|(_, document)| document.deleted_at.is_some() == trashed)
            .filter(|(_, document)| {
                properties.iter().all(|(key, value)| {
                    document.properties.get(key).and_then(Value::as_str) == Some(value.as_str())
                })
            })
            .map(|(id, document)| DocumentSummary {
                id: *id,
                created_at: document.created_at,
                updated_at: document.updated_at,
                deleted_at: document.deleted_at,
                deleted_by: document.deleted_by,
                properties: document.properties.clone(),
            })
            .collect::<Vec<_>>();
        results.sort_by_key(|left| std::cmp::Reverse(left.id));
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn query_documents(
        &self,
        query: &crate::ports::repository::RepoDocumentQuery,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        if let Some(filter) = &query.filter
            && filter.rules.is_empty()
        {
            return Ok(Vec::new());
        }
        let documents = self.documents.lock().await;
        let mut results: Vec<DocumentSummary> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .filter(|(_, document)| is_standalone_workspace_page(&document.properties))
            .filter(|(_, document)| {
                query.folder.as_deref().is_none_or(|folder| {
                    document.properties.get("folder").and_then(Value::as_str) == Some(folder)
                })
            })
            .filter(|(_, document)| {
                query.filter.as_ref().is_none_or(|filter| {
                    planrs_api::matches_collection_filter(
                        &document.properties,
                        document.created_at,
                        document.updated_at,
                        filter,
                    )
                })
            })
            .filter(|(_, document)| {
                query.search.as_ref().is_none_or(|search| {
                    let title = document
                        .properties
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let body = document.joined_search_text();
                    planrs_api::score_document_search(search, title, &body).is_some()
                })
            })
            .filter(|(id, document)| {
                query.cursor.as_ref().is_none_or(|cursor| {
                    let title = document.properties.get("title").and_then(Value::as_str);
                    planrs_api::is_after_cursor(
                        query.ordering,
                        cursor,
                        **id,
                        document.created_at,
                        document.updated_at,
                        title,
                    )
                })
            })
            .map(|(id, document)| document.summary(*id))
            .collect();
        results.sort_by(|left, right| {
            let left_title = left.properties.get("title").and_then(Value::as_str);
            let right_title = right.properties.get("title").and_then(Value::as_str);
            planrs_api::compare_documents(
                query.ordering,
                left.id,
                left.created_at,
                left.updated_at,
                left_title,
                right.id,
                right.created_at,
                right.updated_at,
                right_title,
            )
        });
        results.truncate(row_limit(query.limit));
        Ok(results)
    }

    async fn search_documents(
        &self,
        query: &RepoDocumentSearchQuery,
    ) -> RepositoryResult<Vec<RepoDocumentSearchCandidate>> {
        if query.query.is_empty_search() || query.query.has_unresolvable_tag() || query.limit <= 0 {
            return Ok(Vec::new());
        }
        let excluded: HashSet<DocumentId> = query.exclude_ids.iter().copied().collect();
        let documents = self.documents.lock().await;
        let mut scored: Vec<(i32, RepoDocumentSearchCandidate)> = Vec::new();
        for (id, document) in documents.iter() {
            if excluded.contains(id)
                || document.deleted_at.is_some()
                || !is_standalone_workspace_page(&document.properties)
            {
                continue;
            }
            let doc_folder = document
                .properties
                .get("folder")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if let Some(expected_folder) = query.folder.as_deref() {
                let in_scope = if query.include_subfolders {
                    doc_folder == expected_folder
                        || doc_folder
                            .strip_prefix(expected_folder)
                            .is_some_and(|rest| rest.starts_with('/'))
                } else {
                    doc_folder == expected_folder
                };
                if !in_scope {
                    continue;
                }
            } else if doc_folder.is_empty() {
                continue;
            }
            let title_text = document
                .properties
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let body_text = document.joined_search_text();
            if let Some(score) =
                planrs_api::score_document_search(&query.query, &title_text, &body_text)
            {
                scored.push((
                    score.score,
                    RepoDocumentSearchCandidate {
                        document: document.summary(*id),
                        title_text,
                        body_text,
                    },
                ));
            }
        }
        scored.sort_by(|left, right| {
            right
                .0
                .cmp(&left.0)
                .then_with(|| right.1.document.updated_at.cmp(&left.1.document.updated_at))
                .then_with(|| right.1.document.id.cmp(&left.1.document.id))
        });
        scored.truncate(row_limit(query.limit));
        Ok(scored.into_iter().map(|(_, candidate)| candidate).collect())
    }

    async fn load_search_snippets(
        &self,
        document_ids: &[DocumentId],
        query: &planrs_api::ParsedSearchQuery,
    ) -> RepositoryResult<HashMap<DocumentId, (String, String)>> {
        if document_ids.is_empty() || query.is_empty_search() || query.has_unresolvable_tag() {
            return Ok(HashMap::new());
        }
        let documents = self.documents.lock().await;
        let mut snippets = HashMap::with_capacity(document_ids.len());
        for &id in document_ids {
            if let Some(document) = documents.get(&id) {
                let title_text = document
                    .properties
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let body_text = document.joined_search_text();
                snippets.insert(id, (title_text, body_text));
            }
        }
        Ok(snippets)
    }

    async fn load_document(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>> {
        self.reads.document_loads.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        documents
            .get(&id)
            .map(|document| document.loaded(id, self.pages_by_id))
            .transpose()
    }

    async fn load_documents(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        self.reads.document_loads.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        Ok(ids
            .iter()
            .filter_map(|id| Some((*id, documents.get(id)?.loaded(*id, self.pages_by_id))))
            .collect())
    }

    async fn load_documents_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, KnownDocumentState>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = self.load_documents(ids).await?;
        for (id, state) in known {
            let Some(vector) = crate::crdt::decode_state_vector(&state.state_vector) else {
                continue;
            };
            if let Some(Ok(document)) = loaded.get(id)
                && document.snapshot_epoch == state.snapshot_epoch
                && let Some(rest) = document.document().encode_rest(&vector)
            {
                let since =
                    LoadedDocument::since(rest, document.last_event_id, document.snapshot_epoch);
                loaded.insert(*id, Ok(since));
            }
        }
        Ok(loaded)
    }

    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        self.reads.summaries.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        Ok(documents.get(&id).map(|document| document.summary(id)))
    }

    async fn get_document_summaries(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        self.reads.summaries.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        let ids: HashSet<DocumentId> = ids.iter().copied().collect();
        Ok(ids
            .into_iter()
            .filter_map(|id| documents.get(&id).map(|document| document.summary(id)))
            .collect())
    }

    async fn get_document_summaries_with_ancestors(
        &self,
        ids: &[DocumentId],
        max_depth: usize,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        self.reads.summaries.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        let mut results: HashMap<DocumentId, DocumentSummary> = HashMap::new();
        let mut best_remaining: HashMap<DocumentId, usize> = HashMap::new();
        let mut queue: Vec<(DocumentId, usize)> = ids.iter().map(|id| (*id, max_depth)).collect();
        while let Some((id, remaining)) = queue.pop() {
            if best_remaining
                .get(&id)
                .is_some_and(|seen| *seen >= remaining)
            {
                continue;
            }
            best_remaining.insert(id, remaining);
            let Some(document) = documents.get(&id) else {
                continue;
            };
            results.entry(id).or_insert_with(|| document.summary(id));
            if remaining > 0
                && let Some(parent) = document
                    .properties
                    .get("parent")
                    .and_then(Value::as_str)
                    .and_then(|parent| DocumentId::parse(parent).ok())
            {
                queue.push((parent, remaining - 1));
            }
        }
        Ok(results.into_values().collect())
    }

    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.append_update_fenced(id, actor_id, update, None, None)
            .await
    }

    async fn append_update_fenced(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
        expected_permission_generation: Option<i64>,
        expected_snapshot_epoch: Option<i64>,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        if let (Some(expected), Some(counter)) = (
            expected_permission_generation,
            self.permission_generation.get(),
        ) && counter.load(Ordering::SeqCst) != expected
        {
            return Err(RepositoryError::PermissionGenerationChanged);
        }
        let mut documents = self.documents.lock().await;
        if let (Some(expected), Some(counter)) = (
            expected_permission_generation,
            self.permission_generation.get(),
        ) && counter.load(Ordering::SeqCst) != expected
        {
            return Err(RepositoryError::PermissionGenerationChanged);
        }
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        if expected_snapshot_epoch.is_some_and(|epoch| epoch != document.snapshot_epoch) {
            return Err(RepositoryError::SnapshotEpochMismatch);
        }
        let content_type = document
            .properties
            .get("content_type")
            .and_then(Value::as_str);
        let is_workspace_index = content_type == Some("workspace-index");
        let skip_notifications =
            is_workspace_index || content_type == Some(crate::auth::USER_PROFILE_CONTENT_TYPE);
        let mut crdt = document.restored(id, self.pages_by_id)?;
        let before_index_folders = is_workspace_index.then(|| index_folder_snapshot(&crdt));
        let before_notifications = (!skip_notifications).then(|| crdt.notification_snapshot());
        let (claims, delta) = {
            crate::services::validation::ValidationPool::global()
                .validate_update(update.to_vec())
                .await?;
            let decoded =
                crate::crdt::decode_update(update).map_err(RepositoryError::from_update_error)?;
            let claims = claim_clients(
                &document.clients,
                decoded.clients(),
                Some(actor_id),
                crdt.held_clocks(),
            )?;
            let delta = crdt
                .apply_update_and_encode_delta(decoded)
                .map_err(RepositoryError::from_update_error)?;
            (claims, delta)
        };
        let Some(delta) = delta else {
            return Ok(Some(UpdateOutcome::Unchanged {
                last_event_id: document.last_event_id(),
            }));
        };
        let mut rekeyed_index_folders = Vec::new();
        let mut removed_index_folders = Vec::new();
        if let Some(before_folders) = before_index_folders {
            let after_folders = index_folder_snapshot(&crdt);
            let moved = diff_moved_index_folders(&before_folders, &after_folders);
            self.validate_moved_workspace_index_folders(&documents, &moved)
                .await?;
            rekeyed_index_folders = diff_rekeyed_index_folders(&before_folders, &after_folders);
            removed_index_folders = diff_removed_index_folders(&before_folders, &after_folders);
        }
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let detected_notifications = before_notifications.map_or_else(Vec::new, |before| {
            let after = crdt.notification_snapshot();
            crate::crdt::diff_notification_snapshots_with_seen(
                &before,
                &after,
                &id.to_string(),
                &mut document.seen_notification_keys,
            )
        });
        let (mut outcome, stored_at, updated_props) = self
            .store_change(
                id,
                document,
                &crdt,
                &source_props,
                actor_id,
                delta,
                detected_notifications,
            )
            .await?;
        document
            .clients
            .extend(claims.into_iter().map(|client| (client, Some(actor_id))));
        if !removed_index_folders.is_empty() {
            let mut store = self.property_schemas.lock().await;
            for key in &removed_index_folders {
                store.schemas.remove(key);
            }
        }
        let folder_access_change = self
            .apply_memory_index_folder_access(&rekeyed_index_folders, &removed_index_folders)
            .await;
        if let UpdateOutcome::Stored(ref mut update) = outcome {
            update.folder_access_change = folder_access_change;
        }
        refresh_memory_dependent_triggers_for_source(
            &mut documents,
            id,
            Some(&updated_props),
            stored_at,
        );
        Ok(Some(outcome))
    }

    async fn apply_command(
        &self,
        id: DocumentId,
        actor_id: UserId,
        command: DocumentCommand,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        #[cfg(test)]
        let barrier = self.apply_command_barrier.lock().unwrap().clone();
        #[cfg(test)]
        if let Some(barrier) = barrier {
            barrier.wait().await;
        }
        #[cfg(test)]
        if let Some(error) = self.fail_next_apply_command.lock().unwrap().take() {
            return Err(error);
        }
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let content_type = document
            .properties
            .get("content_type")
            .and_then(Value::as_str);
        let is_workspace_index = content_type == Some("workspace-index");
        let skip_notifications =
            is_workspace_index || content_type == Some(crate::auth::USER_PROFILE_CONTENT_TYPE);
        let mut crdt = match document.live.take() {
            Some(crdt) => crdt,
            None => document.restored(id, self.pages_by_id)?,
        };
        #[cfg(test)]
        if let Some(block_id) = self.remove_block_before_command.lock().unwrap().take() {
            let _ = crdt.remove_block(&block_id);
            document.snapshot = crdt.encode_state();
        }
        let before_index_folders = is_workspace_index.then(|| index_folder_snapshot(&crdt));
        let before_notifications = (!skip_notifications).then(|| crdt.notification_snapshot());
        let delta = match crdt
            .edit_and_encode_delta(|crdt| command.edit_with_seed(crdt, Some(&document.properties)))
        {
            (Ok(()), Some(delta)) => delta,
            (Ok(()), None) => {
                document.live = Some(crdt);
                return Ok(Some(UpdateOutcome::Unchanged {
                    last_event_id: document.last_event_id(),
                }));
            }
            (Err(error), None) => {
                document.live = Some(crdt);
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
            (Err(error), Some(_)) => {
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
        };
        let mut rekeyed_index_folders = Vec::new();
        let mut removed_index_folders = Vec::new();
        if let Some(before_folders) = before_index_folders {
            let after_folders = index_folder_snapshot(&crdt);
            let moved = diff_moved_index_folders(&before_folders, &after_folders);
            self.validate_moved_workspace_index_folders(&documents, &moved)
                .await?;
            rekeyed_index_folders = diff_rekeyed_index_folders(&before_folders, &after_folders);
            removed_index_folders = diff_removed_index_folders(&before_folders, &after_folders);
        }
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let detected_notifications = before_notifications.map_or_else(Vec::new, |before| {
            let after = crdt.notification_snapshot();
            crate::crdt::diff_notification_snapshots_with_seen(
                &before,
                &after,
                &id.to_string(),
                &mut document.seen_notification_keys,
            )
        });
        let (mut outcome, stored_at, updated_props) = self
            .store_change(
                id,
                document,
                &crdt,
                &source_props,
                actor_id,
                delta,
                detected_notifications,
            )
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        if !removed_index_folders.is_empty() {
            let mut store = self.property_schemas.lock().await;
            for key in &removed_index_folders {
                store.schemas.remove(key);
            }
        }
        let folder_access_change = self
            .apply_memory_index_folder_access(&rekeyed_index_folders, &removed_index_folders)
            .await;
        if let UpdateOutcome::Stored(ref mut update) = outcome {
            update.folder_access_change = folder_access_change;
        }
        refresh_memory_dependent_triggers_for_source(
            &mut documents,
            id,
            Some(&updated_props),
            stored_at,
        );
        Ok(Some(outcome))
    }

    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentUpdate>>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        let events = document
            .events
            .iter()
            .rev()
            .filter(|event| before.is_none_or(|before| event.id < before))
            .take(row_limit(limit))
            .cloned()
            .map(|mut event| {
                event.section_changes.clear();
                event
            })
            .collect();
        Ok(Some(events))
    }

    async fn list_snapshot_histories(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentSnapshotHistorySummary>>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        let items = document
            .histories
            .iter()
            .rev()
            .filter(|history| before.is_none_or(|before| history.id < before))
            .take(row_limit(limit))
            .map(|history| DocumentSnapshotHistorySummary {
                id: history.id,
                document_id: history.document_id,
                event_id: history.event_id,
                actor_id: history.actor_id,
                created_at: history.created_at,
                size_bytes: i64::try_from(history.snapshot.len()).unwrap_or(i64::MAX),
            })
            .collect();
        Ok(Some(items))
    }

    async fn get_snapshot_history(
        &self,
        id: DocumentId,
        history_id: i64,
    ) -> RepositoryResult<Option<DocumentSnapshotHistory>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        Ok(document
            .histories
            .iter()
            .find(|history| history.id == history_id)
            .cloned())
    }

    async fn archive_document_snapshot(
        &self,
        id: DocumentId,
        actor_id: Option<UserId>,
    ) -> RepositoryResult<Option<DocumentSnapshotHistorySummary>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let crdt = match &document.live {
            Some(live) => live.encode_state(),
            None => document.restored(id, self.pages_by_id)?.encode_state(),
        };
        let event_id = document.last_event_id();
        let size_bytes = i64::try_from(crdt.len()).unwrap_or(i64::MAX);
        if let Some(existing) = document
            .histories
            .iter_mut()
            .find(|history| history.event_id == event_id)
        {
            existing.snapshot = crdt;
            return Ok(Some(DocumentSnapshotHistorySummary {
                id: existing.id,
                document_id: id,
                event_id: existing.event_id,
                actor_id: existing.actor_id,
                created_at: existing.created_at,
                size_bytes,
            }));
        }
        let mut next = self.next_history_id.lock().await;
        *next += 1;
        let history_id = *next;
        let now = Utc::now();
        document.histories.push(DocumentSnapshotHistory {
            id: history_id,
            document_id: id,
            event_id,
            snapshot: crdt,
            actor_id,
            created_at: now,
        });
        Ok(Some(DocumentSnapshotHistorySummary {
            id: history_id,
            document_id: id,
            event_id,
            actor_id,
            created_at: now,
            size_bytes,
        }))
    }

    async fn purge_snapshot_histories_before(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64> {
        let keep = usize::try_from(keep_per_document.max(0)).unwrap_or(0);
        let mut documents = self.documents.lock().await;
        let mut removed = 0u64;
        for document in documents.values_mut() {
            let mut old_ids: Vec<i64> = document
                .histories
                .iter()
                .filter(|history| history.created_at < before)
                .map(|history| history.id)
                .collect();
            old_ids.sort_unstable_by(|left, right| right.cmp(left));
            let drop_ids: HashSet<i64> = old_ids.into_iter().skip(keep).collect();
            if drop_ids.is_empty() {
                continue;
            }
            let before_len = document.histories.len();
            document
                .histories
                .retain(|history| !drop_ids.contains(&history.id));
            removed += u64::try_from(before_len - document.histories.len()).unwrap_or(0);
        }
        Ok(removed)
    }

    async fn create_document_snapshot(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<Option<DocumentSnapshotSummary>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let crdt = match &document.live {
            Some(live) => {
                let bytes = live.encode_state();
                let restored = CrdtDocument::restore(&bytes, &[])
                    .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
                document.declared(restored, id, self.pages_by_id)?
            }
            None => document.restored(id, self.pages_by_id)?,
        };
        let snapshot = crdt.encode_state();
        let size_bytes = i64::try_from(snapshot.len()).unwrap_or(i64::MAX);
        let blob_ids = crdt.referenced_blob_ids();
        document.next_snapshot_counter += 1;
        let counter = document.next_snapshot_counter;
        let mut next = self.next_snapshot_id.lock().await;
        *next += 1;
        let snapshot_id = *next;
        let now = Utc::now();
        document.snapshots.push(MemoryDocumentSnapshot {
            id: snapshot_id,
            document_id: id,
            counter,
            snapshot,
            size_bytes,
            actor_id: Some(actor_id),
            created_at: now,
            blob_ids,
        });
        Ok(Some(DocumentSnapshotSummary {
            id: snapshot_id,
            document_id: id,
            counter,
            actor_id: Some(actor_id),
            created_at: now,
            size_bytes,
        }))
    }

    async fn list_document_snapshots(
        &self,
        id: DocumentId,
        before_counter: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentSnapshotSummary>>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        let items = document
            .snapshots
            .iter()
            .rev()
            .filter(|snapshot| before_counter.is_none_or(|before| snapshot.counter < before))
            .take(row_limit(limit))
            .map(|snapshot| DocumentSnapshotSummary {
                id: snapshot.id,
                document_id: snapshot.document_id,
                counter: snapshot.counter,
                actor_id: snapshot.actor_id,
                created_at: snapshot.created_at,
                size_bytes: snapshot.size_bytes,
            })
            .collect();
        Ok(Some(items))
    }

    async fn get_document_snapshot(
        &self,
        id: DocumentId,
        snapshot_id: i64,
    ) -> RepositoryResult<Option<DocumentSnapshot>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        Ok(document
            .snapshots
            .iter()
            .find(|snapshot| snapshot.id == snapshot_id)
            .map(|snapshot| DocumentSnapshot {
                id: snapshot.id,
                document_id: snapshot.document_id,
                counter: snapshot.counter,
                snapshot: snapshot.snapshot.clone(),
                size_bytes: snapshot.size_bytes,
                actor_id: snapshot.actor_id,
                created_at: snapshot.created_at,
            }))
    }

    async fn restore_document_snapshot(
        &self,
        id: DocumentId,
        snapshot_id: i64,
        actor_id: UserId,
    ) -> RepositoryResult<Option<RestoredDocumentSnapshot>> {
        let mut documents = self.documents.lock().await;
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let Some(target) = document
            .snapshots
            .iter()
            .find(|snapshot| snapshot.id == snapshot_id)
            .cloned()
        else {
            return Ok(None);
        };
        let prev_crdt = document.restored(id, self.pages_by_id)?;
        let prev_sections = prev_crdt.snapshot_sections().unwrap_or_default();
        let prev_properties = prev_crdt
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)));
        let restored = CrdtDocument::restore(&target.snapshot, &[]).map_err(
            RepositoryError::corrupt("Stored document snapshot is invalid"),
        )?;
        let crdt = document.declared(restored, id, self.pages_by_id)?;
        let state = crdt.encode_state();
        let next_sections = crdt.snapshot_sections().unwrap_or_default();
        let mut section_keys: BTreeSet<String> = prev_sections.keys().cloned().collect();
        section_keys.extend(next_sections.keys().cloned());
        let section_changes = section_keys
            .into_iter()
            .map(|section| DocumentSectionChange {
                value: next_sections.get(&section).cloned(),
                section,
            })
            .collect::<Vec<_>>();
        let prev_empty = prev_properties
            .as_ref()
            .is_none_or(serde_json::Map::is_empty);
        let prev_had_title = prev_properties
            .as_ref()
            .is_some_and(|properties| properties.contains_key("title"));
        let raw_projected = crdt
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)));
        let preserve_title = !prev_had_title
            && !raw_projected
                .as_ref()
                .is_some_and(|properties| properties.contains_key("title"));
        let projected = match raw_projected {
            Some(next) if next.is_empty() && prev_empty => None,
            other => other,
        };
        if let Some(projected) = projected {
            let mut next = serde_json::Map::new();
            if let Value::Object(current) = &document.properties {
                for key in crate::crdt::STRUCTURAL_PROPERTY_KEYS {
                    if let Some(value) = current.get(key) {
                        next.insert(key.to_string(), value.clone());
                    }
                }
                if preserve_title && let Some(title) = current.get("title") {
                    next.insert("title".to_string(), title.clone());
                }
            }
            next.extend(projected);
            document.properties = Value::Object(next);
        }
        let mut next_event_id = self.next_event_id.lock().await;
        *next_event_id += 1;
        let event_id = *next_event_id;
        let now = Utc::now();
        document.snapshot_epoch += 1;
        let snapshot_epoch = document.snapshot_epoch;
        document.events.push(DocumentUpdate {
            id: event_id,
            actor_id,
            created_at: now,
            update: state.clone(),
            section_changes: section_changes.clone(),
            detected_notifications: Vec::new(),
            removed_recurring_task_ids: Vec::new(),
            recurring_tasks_changed: false,
            folder_access_change: FolderAccessChange::None,
        });
        document.mentions = mentions_since(&crdt, &document.mentions, now);
        document.commenters = commenters_since(&crdt, &document.commenters, now);
        document.automations = automations_since(&crdt, &document.automations, actor_id, now);
        let mut props_with_self = source_props;
        props_with_self.insert(id, document.properties.clone());
        let doc_id_str = id.to_string();
        let mut projection = projected_triggers(&crdt, Some(&doc_id_str));
        resolve_external_trigger_dependencies(&mut projection, &props_with_self);
        sync_memory_triggers(
            &mut document.trigger_owners,
            &mut document.triggers,
            &mut document.trigger_firings,
            &projection,
            now,
            true,
            false,
        );
        document
            .author_id
            .get_or_insert_with(|| target.actor_id.unwrap_or(actor_id));
        document.updated_at = now;
        document.snapshot = state.clone();
        document.snapshot_event_id = event_id;
        document.live = None;
        document.search_chunks = crdt.extract_search_chunks();
        document.seen_notification_keys.clear();
        let updated_props = document.properties.clone();
        refresh_memory_dependent_triggers_for_source(&mut documents, id, Some(&updated_props), now);
        Ok(Some(RestoredDocumentSnapshot {
            snapshot: DocumentSnapshotSummary {
                id: target.id,
                document_id: target.document_id,
                counter: target.counter,
                actor_id: target.actor_id,
                created_at: target.created_at,
                size_bytes: target.size_bytes,
            },
            event_id,
            snapshot_epoch,
            actor_id,
            created_at: now,
            state,
            section_changes,
        }))
    }

    async fn list_snapshot_referrer_document_ids(
        &self,
        blob_id: DocumentId,
    ) -> RepositoryResult<Vec<DocumentId>> {
        let documents = self.documents.lock().await;
        Ok(documents
            .iter()
            .filter_map(|(&doc_id, document)| {
                document
                    .snapshots
                    .iter()
                    .any(|snapshot| snapshot.blob_ids.contains(&blob_id))
                    .then_some(doc_id)
            })
            .collect())
    }

    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentActivity>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        let last_editor = document.events.last();
        Ok(Some(DocumentActivity {
            author_id: document.author_id,
            author_at: document.author_id.map(|_| document.created_at),
            last_editor_id: last_editor.map(|event| event.actor_id),
            last_editor_at: last_editor.map(|event| event.created_at),
        }))
    }

    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Vec<UserDocumentActivity>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(_, document)| Self::is_workspace_page(document))
            .filter_map(|(id, document)| {
                let events = document
                    .events
                    .iter()
                    .filter(|event| event.actor_id == actor_id)
                    .collect::<Vec<_>>();
                let latest = events.iter().max_by_key(|event| event.id)?;
                if before.is_some_and(|before| latest.id >= before) {
                    return None;
                }
                Some(UserDocumentActivity {
                    document: DocumentSummary {
                        id: *id,
                        created_at: document.created_at,
                        updated_at: document.updated_at,
                        deleted_at: document.deleted_at,
                        deleted_by: document.deleted_by,
                        properties: document.properties.clone(),
                    },
                    last_activity_at: latest.created_at,
                    activity_count: i64::try_from(events.len()).unwrap_or(i64::MAX),
                    last_event_id: latest.id,
                })
            })
            .collect::<Vec<_>>();
        results.sort_by_key(|left| std::cmp::Reverse(left.last_event_id));
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(_, document)| Self::is_workspace_page(document))
            .filter(|(_, document)| document.author_id == Some(actor_id))
            .filter(|(id, document)| {
                before.is_none_or(|(created_at, before_id)| {
                    (document.created_at, **id) < (created_at, before_id)
                })
            })
            .map(|(id, document)| DocumentSummary {
                id: *id,
                created_at: document.created_at,
                updated_at: document.updated_at,
                deleted_at: document.deleted_at,
                deleted_by: document.deleted_by,
                properties: document.properties.clone(),
            })
            .collect::<Vec<_>>();
        results.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn list_documents_mentioning(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentMention>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(_, document)| {
                document.deleted_at.is_none()
                    && document
                        .properties
                        .get("content_type")
                        .and_then(Value::as_str)
                        != Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
            })
            .filter_map(|(id, document)| {
                let mentioned_at = *document.mentions.get(&member)?;
                before
                    .is_none_or(|before| (mentioned_at, *id) < before)
                    .then(|| DocumentMention {
                        document: document.summary(*id),
                        mentioned_at,
                    })
            })
            .collect::<Vec<_>>();
        results.sort_by(|left, right| {
            (right.mentioned_at, right.document.id).cmp(&(left.mentioned_at, left.document.id))
        });
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn list_documents_commented_by(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentComment>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(_, document)| {
                document.deleted_at.is_none()
                    && document
                        .properties
                        .get("content_type")
                        .and_then(Value::as_str)
                        != Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
            })
            .filter_map(|(id, document)| {
                let commented_at = *document.commenters.get(&member)?;
                before
                    .is_none_or(|before| (commented_at, *id) < before)
                    .then(|| DocumentComment {
                        document: document.summary(*id),
                        commented_at,
                    })
            })
            .collect::<Vec<_>>();
        results.sort_by(|left, right| {
            (right.commented_at, right.document.id).cmp(&(left.commented_at, left.document.id))
        });
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn get_user_profile_document(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let owner = user_id.to_string();
        let documents = self.documents.lock().await;
        Ok(documents.iter().find_map(|(id, document)| {
            (document.deleted_at.is_none()
                && document
                    .properties
                    .get("content_type")
                    .and_then(Value::as_str)
                    == Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
                && document
                    .properties
                    .get("owner_user_id")
                    .and_then(Value::as_str)
                    == Some(owner.as_str()))
            .then(|| document.summary(*id))
        }))
    }

    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Ok(None);
        }
        let Value::Object(updates) = properties else {
            return Err(rejected("Document properties must be a JSON object"));
        };
        let previous_properties = document.properties.clone();
        let current_content_type = previous_properties
            .get("content_type")
            .and_then(Value::as_str);
        let next_content_type = updates
            .get("content_type")
            .and_then(Value::as_str)
            .or(current_content_type);
        let is_blob = current_content_type == Some(crate::auth::BLOB_CONTENT_TYPE)
            || next_content_type == Some(crate::auth::BLOB_CONTENT_TYPE);
        let has_crdt_updates = has_applicable_crdt_property_overrides(properties);
        let now = Utc::now();
        if has_crdt_updates && !is_blob {
            let mut crdt = CrdtDocument::restore(&document.snapshot, &[])
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
            let doc_id_str = id.to_string();
            let _ = crdt.declare_from_row(self.pages_by_id, &doc_id_str, next_content_type);
            apply_crdt_property_updates_with_seed(
                &mut crdt,
                &doc_id_str,
                Some(&previous_properties),
                properties,
                now.timestamp_millis(),
            )
            .map_err(|error| RepositoryError::InvalidUpdate(error.to_string()))?;
            document.snapshot = crdt.encode_state();
            document.snapshot_epoch += 1;
            document.search_chunks = crdt.extract_search_chunks();
            document.live = None;
        }
        let mut merged = match &document.properties {
            Value::Object(current) => current.clone(),
            _ => serde_json::Map::new(),
        };
        for (key, value) in updates {
            merged.insert(key.clone(), value.clone());
        }
        document.properties = Value::Object(merged);
        document.updated_at = now;
        if updates.contains_key("content_type") {
            document.live = None;
        }
        if updates.contains_key("folder")
            || updates.contains_key("parent")
            || updates.contains_key("content_type")
            || updates.contains_key("owner_user_id")
        {
            self.bump_permission_generation();
        }
        let summary = DocumentSummary {
            id,
            created_at: document.created_at,
            updated_at: document.updated_at,
            deleted_at: document.deleted_at,
            deleted_by: document.deleted_by,
            properties: document.properties.clone(),
        };
        refresh_memory_dependent_triggers_for_source(
            &mut documents,
            id,
            Some(&summary.properties),
            summary.updated_at,
        );
        Ok(Some(summary))
    }

    async fn revert_document_properties_if_matching(
        &self,
        id: DocumentId,
        expected: &serde_json::Map<String, Value>,
        revert: &BTreeMap<String, Option<Value>>,
    ) -> RepositoryResult<bool> {
        if expected.is_empty() {
            return Ok(false);
        }
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(false);
        };
        if document.deleted_at.is_some() {
            return Ok(false);
        }
        let Some(current_map) = document.properties.as_object_mut() else {
            return Ok(false);
        };
        let matches = expected.iter().all(|(key, expected_val)| {
            if expected_val.is_null() {
                current_map.get(key).is_none_or(Value::is_null)
            } else {
                current_map.get(key) == Some(expected_val)
            }
        });
        if !matches {
            return Ok(false);
        }
        for (key, previous) in revert {
            match previous {
                Some(value) => {
                    current_map.insert(key.clone(), value.clone());
                }
                None => {
                    current_map.remove(key);
                }
            }
        }
        let now = Utc::now();
        document.updated_at = now;
        if expected.contains_key("content_type") {
            document.live = None;
        }
        if expected.contains_key("folder")
            || expected.contains_key("parent")
            || expected.contains_key("content_type")
            || expected.contains_key("owner_user_id")
        {
            self.bump_permission_generation();
        }
        let updated_props = document.properties.clone();
        refresh_memory_dependent_triggers_for_source(&mut documents, id, Some(&updated_props), now);
        Ok(true)
    }

    async fn delete_document_subtree(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<DeletedDocuments> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(DeletedDocuments::default());
        };
        if document.deleted_at.is_some() {
            return Ok(DeletedDocuments::default());
        }
        let now = Utc::now();
        let descendants = descendant_ids(&documents, id);
        let mut affected = vec![id];
        if let Some(document) = documents.get_mut(&id) {
            document.deleted_at = Some(now);
            document.deleted_by = Some(actor_id);
            document.updated_at = now;
        }
        for child_id in descendants {
            if let Some(child) = documents.get_mut(&child_id)
                && child.deleted_at.is_none()
            {
                child.deleted_at = Some(now);
                child.deleted_by = Some(actor_id);
                child.updated_at = now;
                affected.push(child_id);
            }
        }
        for &trashed_id in &affected {
            if let Some(doc) = documents.get_mut(&trashed_id) {
                for automation in doc.automations.values_mut() {
                    automation.next_run_at = None;
                    automation.schedule_error = None;
                    automation.trigger_subscriptions.clear();
                }
                for (key, trig) in &doc.triggers {
                    if trig.last_fired_occurrence_key.is_some() || trig.last_fired_at.is_some() {
                        doc.trigger_firings.insert(
                            key.clone(),
                            (trig.last_fired_occurrence_key.clone(), trig.last_fired_at),
                        );
                    }
                }
                doc.trigger_owners.clear();
                doc.triggers.clear();
            }
        }
        for trashed_id in &affected {
            refresh_memory_dependent_triggers_for_source(&mut documents, *trashed_id, None, now);
        }
        let notified_user_ids = self.cascade_delete_notifications(&affected);
        self.bump_permission_generation();
        Ok(DeletedDocuments {
            document_ids: affected,
            notified_user_ids,
        })
    }

    async fn restore_document_returning_ids(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<(DocumentSummary, Vec<DocumentId>)>> {
        let mut documents = self.documents.lock().await;
        let Some(deleted_at) = documents.get(&id).and_then(|document| document.deleted_at) else {
            return Ok(None);
        };
        let now = Utc::now();
        let descendants = descendant_ids(&documents, id);
        let mut affected = vec![id];
        for child_id in descendants {
            if let Some(child) = documents.get_mut(&child_id)
                && child.deleted_at == Some(deleted_at)
            {
                child.deleted_at = None;
                child.deleted_by = None;
                child.updated_at = now;
                affected.push(child_id);
            }
        }
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        document.deleted_at = None;
        document.deleted_by = None;
        document.updated_at = now;
        let summary = DocumentSummary {
            id,
            created_at: document.created_at,
            updated_at: document.updated_at,
            deleted_at: None,
            deleted_by: None,
            properties: document.properties.clone(),
        };
        self.mark_live(affected.iter().copied());
        let source_props = collect_live_source_props(&documents, None);
        for &doc_id in &affected {
            if let Some(doc) = documents.get_mut(&doc_id) {
                for automation in doc.automations.values_mut() {
                    let next =
                        next_scheduled_run(&automation.definition, automation.anchor_at, None, now);
                    automation.next_run_at = next.at;
                    automation.schedule_error = next.error;
                }
                let is_page =
                    doc.properties.get("content_type").and_then(Value::as_str) == Some("page");
                if is_page {
                    let was_live = doc.live.is_some();
                    let crdt = match doc.live.take() {
                        Some(crdt) => Ok(crdt),
                        None => doc.restored(doc_id, self.pages_by_id),
                    };
                    if let Ok(crdt) = crdt {
                        let projected_autos = scheduled_automations(&crdt);
                        let subs_by_id: HashMap<String, Vec<AutomationTriggerSubscription>> =
                            projected_autos
                                .into_iter()
                                .map(|auto| (auto.id, auto.trigger_subscriptions))
                                .collect();
                        for (auto_id, automation) in &mut doc.automations {
                            automation.trigger_subscriptions =
                                subs_by_id.get(auto_id).cloned().unwrap_or_default();
                        }
                        let doc_id_str = doc_id.to_string();
                        let mut projection = projected_triggers(&crdt, Some(&doc_id_str));
                        resolve_external_trigger_dependencies(&mut projection, &source_props);
                        sync_memory_triggers(
                            &mut doc.trigger_owners,
                            &mut doc.triggers,
                            &mut doc.trigger_firings,
                            &projection,
                            now,
                            true,
                            true,
                        );
                        if was_live {
                            doc.live = Some(crdt);
                        }
                    }
                }
            }
        }
        let restored_props: Vec<(DocumentId, Value)> = affected
            .iter()
            .filter_map(|doc_id| {
                documents
                    .get(doc_id)
                    .map(|doc| (*doc_id, doc.properties.clone()))
            })
            .collect();
        for (doc_id, props) in &restored_props {
            refresh_memory_dependent_triggers_for_source(&mut documents, *doc_id, Some(props), now);
        }
        self.bump_permission_generation();
        Ok(Some((summary, affected)))
    }

    async fn list_descendant_ids(&self, id: DocumentId) -> RepositoryResult<Vec<DocumentId>> {
        let documents = self.documents.lock().await;
        Ok(descendant_ids(&documents, id))
    }

    async fn list_referencing_blob_ids(
        &self,
        referrers: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentId>> {
        if referrers.is_empty() {
            return Ok(Vec::new());
        }
        let targets: HashSet<DocumentId> = referrers.iter().copied().collect();
        let documents = self.documents.lock().await;
        Ok(documents
            .iter()
            .filter_map(|(id, document)| {
                (document
                    .properties
                    .get("content_type")
                    .and_then(Value::as_str)
                    == Some(crate::auth::BLOB_CONTENT_TYPE)
                    && crate::auth::blob_referrers(&document.properties)
                        .iter()
                        .any(|referrer| targets.contains(referrer)))
                .then_some(*id)
            })
            .collect())
    }

    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let keep = row_limit(keep_per_document);
        let mut removed = 0_u64;
        for document in documents.values_mut() {
            let snapshot_event_id = document.snapshot_event_id;
            let mut stale = document
                .events
                .iter()
                .filter(|event| event.created_at < before && event.id <= snapshot_event_id)
                .map(|event| event.id)
                .collect::<Vec<_>>();
            stale.sort_unstable();
            if stale.len() <= keep {
                continue;
            }
            let remove_count = stale.len() - keep;
            let stale = stale.into_iter().take(remove_count).collect::<HashSet<_>>();
            let before_count = document.events.len();
            document.events.retain(|event| !stale.contains(&event.id));
            removed += (before_count - document.events.len()) as u64;
        }
        Ok(removed)
    }

    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let roots = documents
            .iter()
            .filter(|(_, document)| {
                document
                    .deleted_at
                    .is_some_and(|deleted_at| deleted_at < before)
            })
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        let mut purged = roots.iter().copied().collect::<HashSet<DocumentId>>();
        let mut queue = roots;
        while let Some(current) = queue.pop() {
            let current_id = current.to_string();
            for (child_id, child) in documents.iter() {
                if child.deleted_at.is_some()
                    && child.properties.get("parent").and_then(Value::as_str)
                        == Some(current_id.as_str())
                    && purged.insert(*child_id)
                {
                    queue.push(*child_id);
                }
            }
        }
        let before_count = documents.len();
        documents.retain(|id, _| !purged.contains(id));
        let removed = (before_count - documents.len()) as u64;
        if removed > 0 {
            self.bump_permission_generation();
        }
        Ok(removed)
    }

    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>> {
        let documents = self.documents.lock().await;
        Ok(documents
            .values()
            .filter(|document| is_blob_document(document))
            .filter_map(|document| document.properties.get("path").and_then(Value::as_str))
            .map(ToString::to_string)
            .collect())
    }

    async fn add_blob_referrer(
        &self,
        blob: DocumentId,
        referrer: DocumentId,
        limit: usize,
    ) -> RepositoryResult<bool> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents
            .get_mut(&blob)
            .filter(|document| is_blob_document(document))
        else {
            return Ok(false);
        };
        let Some(properties) = document.properties.as_object_mut() else {
            return Ok(false);
        };
        let referrers = properties
            .entry("referrers")
            .or_insert_with(|| Value::Array(Vec::new()));
        let Some(referrers) = referrers.as_array_mut() else {
            return Ok(false);
        };
        let id = Value::String(referrer.to_string());
        if referrers.contains(&id) || referrers.len() >= limit {
            return Ok(false);
        }
        referrers.push(id);
        Ok(true)
    }

    async fn fill_pending_blob(
        &self,
        id: DocumentId,
        owner_id: UserId,
        stored: &Value,
    ) -> RepositoryResult<bool> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents
            .get_mut(&id)
            .filter(|document| is_pending_blob(document))
        else {
            return Ok(false);
        };
        if let (Some(properties), Some(stored)) =
            (document.properties.as_object_mut(), stored.as_object())
        {
            for (key, value) in stored {
                properties.insert(key.clone(), value.clone());
            }
        }
        document.updated_at = Utc::now();
        document.uploaded_blob = Some(UploadedBlobIndex {
            owner_id,
            name: document
                .properties
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            media_type: document
                .properties
                .get("media_type")
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream")
                .to_string(),
            size: document
                .properties
                .get("size")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            sha256: document
                .properties
                .get("sha256")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        });
        Ok(true)
    }

    async fn list_uploaded_blobs(
        &self,
        query: &UploadedBlobsQuery,
    ) -> RepositoryResult<Vec<UploadedBlobSummary>> {
        let limit = row_limit(query.limit);
        if limit == 0 {
            return Ok(Vec::new());
        }
        let documents = self.documents.lock().await;
        let mut items: Vec<UploadedBlobSummary> = documents
            .iter()
            .filter_map(|(&id, document)| {
                let indexed = document.uploaded_blob.as_ref()?;
                if indexed.owner_id != query.owner_id {
                    return None;
                }
                if query.kind == BlobKindFilter::Image && !indexed.media_type.starts_with("image/")
                {
                    return None;
                }
                if let Some(before) = query.before
                    && (document.created_at, id) >= before
                {
                    return None;
                }
                if !planrs_api::matches_blob_search(
                    &indexed.name,
                    &indexed.media_type,
                    &query.search_tokens,
                ) {
                    return None;
                }
                Some(UploadedBlobSummary {
                    id,
                    name: (!indexed.name.is_empty()).then(|| indexed.name.clone()),
                    media_type: indexed.media_type.clone(),
                    size: indexed.size,
                    sha256: indexed.sha256.clone(),
                    created_at: document.created_at,
                })
            })
            .collect();
        items.sort_by_key(|item| std::cmp::Reverse((item.created_at, item.id)));
        items.truncate(limit);
        Ok(items)
    }

    async fn purge_pending_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let protected_blobs: HashSet<DocumentId> = documents
            .values()
            .flat_map(|document| document.snapshots.iter())
            .flat_map(|snapshot| snapshot.blob_ids.iter().copied())
            .collect();
        let stale = documents
            .iter()
            .filter(|(id, document)| {
                is_pending_blob(document)
                    && document.created_at < before
                    && !protected_blobs.contains(id)
            })
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        for id in &stale {
            documents.remove(id);
        }
        self.mark_dead(&stale);
        Ok(stale.len() as u64)
    }

    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let protected_blobs: HashSet<DocumentId> = documents
            .values()
            .flat_map(|document| document.snapshots.iter())
            .flat_map(|snapshot| snapshot.blob_ids.iter().copied())
            .collect();
        let unreferenced = documents
            .iter()
            .filter(|(id, document)| {
                is_blob_document(document)
                    && document.created_at < before
                    && !protected_blobs.contains(id)
            })
            .filter(|(_, document)| {
                !crate::auth::blob_referrers(&document.properties)
                    .iter()
                    .any(|referrer| documents.contains_key(referrer))
            })
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        for id in &unreferenced {
            documents.remove(id);
        }
        self.mark_dead(&unreferenced);
        let existing = documents.keys().copied().collect::<HashSet<_>>();
        for document in documents.values_mut() {
            if !is_blob_document(document) {
                continue;
            }
            let Some(referrers) = document
                .properties
                .get_mut("referrers")
                .and_then(Value::as_array_mut)
            else {
                continue;
            };
            referrers.retain(|referrer| {
                referrer
                    .as_str()
                    .and_then(|id| DocumentId::parse(id).ok())
                    .is_some_and(|id| existing.contains(&id))
            });
        }
        Ok(unreferenced.len() as u64)
    }

    async fn claim_due_automations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>> {
        let mut documents = self.documents.lock().await;
        let mut due: Vec<(DateTime<Utc>, DocumentId, String)> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .flat_map(|(id, document)| {
                document
                    .automations
                    .iter()
                    .filter_map(|(automation_id, automation)| {
                        let due = automation.next_run_at.filter(|due| *due <= now)?;
                        Some((due, *id, automation_id.clone()))
                    })
            })
            .collect();
        due.sort();
        due.truncate(row_limit(limit));
        Ok(due
            .into_iter()
            .filter_map(|(due_at, document_id, automation_id)| {
                let automation = documents
                    .get_mut(&document_id)?
                    .automations
                    .get_mut(&automation_id)?;
                let next = next_scheduled_run(
                    &automation.definition,
                    automation.anchor_at,
                    Some(due_at),
                    now,
                );
                automation.next_run_at = next.at;
                automation.schedule_error = next.error;
                Some(DueAutomation {
                    document_id,
                    name: automation
                        .definition
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                    author_id: automation.author_id,
                    concurrency: planrs_automation::read_concurrency(&automation.definition),
                    definition: automation.definition.clone(),
                    automation_id,
                })
            })
            .collect())
    }

    async fn claim_due_triggers(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<ClaimedTrigger>> {
        let mut documents = self.documents.lock().await;
        let mut due: Vec<(DateTime<Utc>, DocumentId, TriggerKey)> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .flat_map(|(id, document)| {
                document.triggers.iter().filter_map(move |(key, trig)| {
                    let at = trig.fire_at.filter(|at| *at <= now)?;
                    if trig.occurrence_key.is_some() {
                        if trig.last_fired_occurrence_key == trig.occurrence_key {
                            return None;
                        }
                    } else if trig.last_fired_at.is_some() {
                        return None;
                    }
                    Some((at, *id, key.clone()))
                })
            })
            .collect();
        due.sort();
        due.truncate(row_limit(limit));
        let now_ms = now.timestamp_millis();
        Ok(due
            .into_iter()
            .filter_map(|(fire_at, document_id, key)| {
                let document = documents.get_mut(&document_id)?;
                let trig = document.triggers.get_mut(&key)?;
                let claimed_occ = trig.occurrence_key.clone();
                let parent_block_id = trig.parent_block_id.clone();
                let notification = trig.notification.clone();
                let dependencies: Vec<ClaimedTriggerDependency> = trig
                    .dependencies
                    .iter()
                    .filter_map(|dep| {
                        let TriggerDependency::DocumentProperty {
                            document_id,
                            property,
                        } = dep;
                        Some(ClaimedTriggerDependency {
                            source_document_id: DocumentId::parse(document_id).ok()?,
                            source_property: property.clone(),
                        })
                    })
                    .collect();
                if let Some((next_ms, next_occ)) = advance_after_fire(&trig.recurrence, now_ms) {
                    trig.fire_at = DateTime::from_timestamp_millis(next_ms);
                    trig.occurrence_key = Some(next_occ);
                } else if claimed_occ.is_none() {
                    trig.fire_at = None;
                }
                trig.last_fired_occurrence_key.clone_from(&claimed_occ);
                trig.last_fired_at = Some(now);
                document
                    .trigger_firings
                    .insert(key.clone(), (claimed_occ.clone(), Some(now)));
                let automations: Vec<DueAutomation> = document
                    .automations
                    .iter()
                    .filter(|(_, automation)| {
                        automation.trigger_subscriptions.iter().any(|sub| {
                            subscription_matches_trigger(sub, &key, parent_block_id.as_deref())
                        })
                    })
                    .map(|(automation_id, automation)| DueAutomation {
                        document_id,
                        automation_id: automation_id.clone(),
                        author_id: automation.author_id,
                        name: automation
                            .definition
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .trim()
                            .to_string(),
                        concurrency: planrs_automation::read_concurrency(&automation.definition),
                        definition: automation.definition.clone(),
                    })
                    .collect();
                Some(ClaimedTrigger {
                    document_id,
                    owner_kind: key.owner_kind,
                    owner_id: key.owner_id,
                    trigger_kind: key.trigger_kind,
                    slot_key: key.slot_key,
                    parent_block_id,
                    fire_at,
                    occurrence_key: claimed_occ,
                    dependencies,
                    notification,
                    automations,
                })
            })
            .collect())
    }

    async fn list_recurring_task_triggers(
        &self,
        after: Option<(DateTime<Utc>, DocumentId, &str)>,
        limit: i64,
    ) -> RepositoryResult<Vec<IndexedRecurringTaskTrigger>> {
        let documents = self.documents.lock().await;
        let mut entries: Vec<IndexedRecurringTaskTrigger> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .flat_map(|(id, document)| {
                let summary = document.summary(*id);
                document.triggers.iter().filter_map(move |(key, trig)| {
                    if key.trigger_kind != RECURRING_TASK_DUE_KIND {
                        return None;
                    }
                    let fire_at = trig.fire_at?;
                    if let Some((after_at, after_doc, after_task)) = after
                        && (fire_at, *id, key.owner_id.as_str())
                            <= (after_at, after_doc, after_task)
                    {
                        return None;
                    }
                    Some(IndexedRecurringTaskTrigger {
                        document: summary.clone(),
                        task_id: key.owner_id.clone(),
                        parent_block_id: trig.parent_block_id.clone(),
                        fire_at,
                        occurrence_key: trig.occurrence_key.clone(),
                        metadata: trig.metadata.clone(),
                    })
                })
            })
            .collect();
        entries.sort_by(|left, right| {
            left.fire_at
                .cmp(&right.fire_at)
                .then_with(|| left.document.id.cmp(&right.document.id))
                .then_with(|| left.task_id.cmp(&right.task_id))
        });
        entries.truncate(row_limit(limit));
        Ok(entries)
    }

    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let mut rescheduled = 0;
        for automation in documents
            .values_mut()
            .filter(|document| document.deleted_at.is_none())
            .flat_map(|document| document.automations.values_mut())
            .filter(|automation| automation.schedule_error.is_some())
        {
            if let Some(next) = reread_schedule(&automation.definition, automation.anchor_at, now) {
                if next.at.is_some() {
                    rescheduled += 1;
                }
                automation.next_run_at = next.at;
                automation.schedule_error = next.error;
            }
        }
        Ok(rescheduled)
    }

    async fn run_scheduled_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let panics = self.panicking_runs.lock().unwrap().contains(automation_id);
        assert!(!panics, "the run of '{automation_id}' panicked");
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let mut crdt = match document.live.take() {
            Some(crdt) => crdt,
            None => document.restored(id, self.pages_by_id)?,
        };
        let actor_str = actor_id.to_string();
        let (run, delta) = match crdt.edit_and_encode_delta(|crdt| {
            crdt.run_scheduled_automation_with_actor(
                automation_id,
                Some(&actor_str),
                now.timestamp_millis(),
                plugins,
            )
        }) {
            (Ok(run), Some(delta)) => (run, delta),
            (Ok(run), None) => {
                document.live = Some(crdt);
                return Ok(Some(ScheduledRun {
                    outcome: UpdateOutcome::Unchanged {
                        last_event_id: document.last_event_id(),
                    },
                    run,
                }));
            }
            (Err(error), None) => {
                document.live = Some(crdt);
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
            (Err(error), Some(_)) => {
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
        };
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let (outcome, stored_at, updated_props) = self
            .store_change(
                id,
                document,
                &crdt,
                &source_props,
                actor_id,
                delta,
                Vec::new(),
            )
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        refresh_memory_dependent_triggers_for_source(
            &mut documents,
            id,
            Some(&updated_props),
            stored_at,
        );
        Ok(Some(ScheduledRun { outcome, run }))
    }

    async fn run_trigger_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        invocation: RepoTriggerInvocation<'_>,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let panics = self.panicking_runs.lock().unwrap().contains(automation_id);
        assert!(!panics, "the run of '{automation_id}' panicked");
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let mut crdt = match document.live.take() {
            Some(crdt) => crdt,
            None => document.restored(id, self.pages_by_id)?,
        };
        let actor_str = actor_id.to_string();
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
        let (run, delta) = match crdt.edit_and_encode_delta(|crdt| {
            crdt.run_trigger_automation_with(
                automation_id,
                crdt_invocation,
                Some(&actor_str),
                now.timestamp_millis(),
                plugins,
            )
        }) {
            (Ok(run), Some(delta)) => (run, delta),
            (Ok(run), None) => {
                document.live = Some(crdt);
                return Ok(Some(ScheduledRun {
                    outcome: UpdateOutcome::Unchanged {
                        last_event_id: document.last_event_id(),
                    },
                    run,
                }));
            }
            (Err(error), None) => {
                document.live = Some(crdt);
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
            (Err(error), Some(_)) => {
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
        };
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let (outcome, stored_at, updated_props) = self
            .store_change(
                id,
                document,
                &crdt,
                &source_props,
                actor_id,
                delta,
                Vec::new(),
            )
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        refresh_memory_dependent_triggers_for_source(
            &mut documents,
            id,
            Some(&updated_props),
            stored_at,
        );
        Ok(Some(ScheduledRun { outcome, run }))
    }

    async fn list_plugin_triggered_automations(
        &self,
        installation_id: &str,
        trigger: &str,
        inputs_json: &str,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>> {
        let documents = self.documents.lock().await;
        let mut matched: Vec<DueAutomation> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .flat_map(|(document_id, document)| {
                document
                    .automations
                    .iter()
                    .filter(|(_, automation)| {
                        automation.trigger_subscriptions.iter().any(|sub| {
                            sub.target_owner_kind == TriggerOwnerKind::Plugin
                                && sub.target_owner_id == installation_id
                                && sub.trigger_kind == trigger
                                && sub.inputs_json == inputs_json
                        })
                    })
                    .map(|(automation_id, automation)| DueAutomation {
                        document_id: *document_id,
                        automation_id: automation_id.clone(),
                        author_id: automation.author_id,
                        name: automation
                            .definition
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .trim()
                            .to_string(),
                        concurrency: planrs_automation::read_concurrency(&automation.definition),
                        definition: automation.definition.clone(),
                    })
            })
            .collect();
        matched.sort_by(|left, right| {
            left.document_id
                .cmp(&right.document_id)
                .then_with(|| left.automation_id.cmp(&right.automation_id))
        });
        matched.truncate(row_limit(limit));
        Ok(matched)
    }

    async fn list_plugin_trigger_subscriptions(
        &self,
        installation_id: &str,
    ) -> RepositoryResult<Vec<planrs_plugins::TriggerSubscription>> {
        let documents = self.documents.lock().await;
        let mut dedup = BTreeSet::new();
        for document in documents.values() {
            if document.deleted_at.is_some() {
                continue;
            }
            for automation in document.automations.values() {
                for sub in &automation.trigger_subscriptions {
                    if sub.target_owner_kind == TriggerOwnerKind::Plugin
                        && sub.target_owner_id == installation_id
                    {
                        dedup.insert(planrs_plugins::TriggerSubscription {
                            trigger: sub.trigger_kind.clone(),
                            inputs_json: sub.inputs_json.clone(),
                        });
                    }
                }
            }
        }
        Ok(dedup.into_iter().collect())
    }

    async fn record_automation_trace(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        trace: &planrs_automation::AutomationTrace,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let mut crdt = match document.live.take() {
            Some(crdt) => crdt,
            None => document.restored(id, self.pages_by_id)?,
        };
        if !crdt.automations().iter().any(|(id, _)| id == automation_id) {
            document.live = Some(crdt);
            return Ok(Some(UpdateOutcome::Unchanged {
                last_event_id: document.last_event_id(),
            }));
        }
        let delta = match crdt.edit_and_encode_delta(|crdt| {
            crdt.record_automation_trace(automation_id, trace).map(drop)
        }) {
            (Ok(()), Some(delta)) => delta,
            (Ok(()), None) => {
                document.live = Some(crdt);
                return Ok(Some(UpdateOutcome::Unchanged {
                    last_event_id: document.last_event_id(),
                }));
            }
            (Err(error), None) => {
                document.live = Some(crdt);
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
            (Err(error), Some(_)) => {
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
        };
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let (outcome, _, _) = self
            .store_change(
                id,
                document,
                &crdt,
                &source_props,
                actor_id,
                delta,
                Vec::new(),
            )
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        Ok(Some(outcome))
    }

    async fn record_automation_run_if_unchanged(
        &self,
        id: DocumentId,
        automation_id: &str,
        expected_definition: Option<&Value>,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()> {
        let mut documents = self.documents.lock().await;
        if let Some(document) = documents.get_mut(&id)
            && document.deleted_at.is_none()
            && let Some(automation) = document.automations.get_mut(automation_id)
            && expected_definition.is_none_or(|expected| automation.definition == *expected)
            && automation.last_run_at.is_none_or(|prev| prev <= at)
        {
            automation.last_run_at = Some(at);
            automation.last_result = Some(result.clone());
        }
        Ok(())
    }

    async fn list_document_automations(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Vec<AutomationSchedule>> {
        let documents = self.documents.lock().await;
        Ok(documents
            .get(&id)
            .into_iter()
            .flat_map(|document| {
                let trashed = document.deleted_at.is_some();
                document
                    .automations
                    .iter()
                    .map(move |(automation_id, automation)| {
                        let plugin_triggers: Vec<String> = automation
                            .trigger_subscriptions
                            .iter()
                            .filter(|sub| sub.target_owner_kind == TriggerOwnerKind::Plugin)
                            .map(|sub| format!("{}.{}", sub.target_owner_id, sub.trigger_kind))
                            .collect::<BTreeSet<_>>()
                            .into_iter()
                            .collect();
                        let scheduled_triggers: Vec<ScheduledTriggerCandidate> = if trashed {
                            Vec::new()
                        } else {
                            document
                                .triggers
                                .iter()
                                .filter_map(|(key, trig)| {
                                    let fire_at = trig.fire_at?;
                                    if trig.occurrence_key.is_some() {
                                        if trig.last_fired_occurrence_key == trig.occurrence_key {
                                            return None;
                                        }
                                    } else if trig.last_fired_at.is_some() {
                                        return None;
                                    }
                                    let subscribed =
                                        automation.trigger_subscriptions.iter().any(|sub| {
                                            subscription_matches_trigger(
                                                sub,
                                                key,
                                                trig.parent_block_id.as_deref(),
                                            )
                                        });
                                    if !subscribed {
                                        return None;
                                    }
                                    let source_document_ids = trig
                                        .dependencies
                                        .iter()
                                        .filter_map(|dep| {
                                            let TriggerDependency::DocumentProperty {
                                                document_id,
                                                ..
                                            } = dep;
                                            DocumentId::parse(document_id).ok()
                                        })
                                        .collect();
                                    Some(ScheduledTriggerCandidate {
                                        fire_at,
                                        source_document_ids,
                                    })
                                })
                                .collect()
                        };
                        AutomationSchedule {
                            automation: automation_id.clone(),
                            every_minutes: automation.every_minutes,
                            next_run_at: if trashed {
                                None
                            } else {
                                automation.next_run_at
                            },
                            schedule_error: automation.schedule_error.clone(),
                            anchor_at: automation.anchor_at,
                            last_run_at: automation.last_run_at,
                            last_result: automation.last_result.clone(),
                            plugin_triggers,
                            scheduled_triggers,
                        }
                    })
            })
            .collect())
    }

    async fn list_folder_property_schemas(
        &self,
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
        let store = self.property_schemas.lock().await;
        let mut records: Vec<FolderPropertySchemaRecord> =
            store.schemas.values().cloned().collect();
        records.sort_by(|left, right| left.folder_key.cmp(&right.folder_key));
        Ok(records)
    }

    async fn get_folder_property_schemas(
        &self,
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
        let store = self.property_schemas.lock().await;
        let mut records: Vec<FolderPropertySchemaRecord> = folder_keys
            .iter()
            .filter_map(|key| store.schemas.get(key).cloned())
            .collect();
        records.sort_by(|left, right| left.folder_key.cmp(&right.folder_key));
        Ok(records)
    }

    async fn list_descendant_folder_property_schemas(
        &self,
        folder_key: &str,
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
        let prefix = format!("{folder_key}/");
        let store = self.property_schemas.lock().await;
        let mut records: Vec<FolderPropertySchemaRecord> = store
            .schemas
            .values()
            .filter(|record| record.folder_key.starts_with(&prefix))
            .cloned()
            .collect();
        records.sort_by(|left, right| left.folder_key.cmp(&right.folder_key));
        Ok(records)
    }

    async fn upsert_folder_property_schema(
        &self,
        folder_key: &str,
        entries: &[PropertySchemaEntry],
        descendant_updates: &[(String, Vec<PropertySchemaEntry>)],
    ) -> RepositoryResult<FolderPropertySchemaRecord> {
        let mut store = self.property_schemas.lock().await;
        store.next_version += 1;
        let version = store.next_version;
        let updated_at = Utc::now().to_rfc3339();
        let saved = FolderPropertySchemaRecord {
            folder_key: folder_key.to_string(),
            entries: entries.to_vec(),
            version,
            updated_at: updated_at.clone(),
        };
        store.schemas.insert(folder_key.to_string(), saved.clone());
        for (descendant_key, cleaned) in descendant_updates {
            if let Some(existing) = store.schemas.get_mut(descendant_key) {
                existing.entries.clone_from(cleaned);
                existing.version = version;
                existing.updated_at.clone_from(&updated_at);
            }
        }
        Ok(saved)
    }

    async fn list_pages_in_folder_subtree(
        &self,
        folder_key: &str,
    ) -> RepositoryResult<Vec<(DocumentId, String)>> {
        let prefix = format!("{folder_key}/");
        let documents = self.documents.lock().await;
        let mut pages: Vec<(DocumentId, String)> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .filter(|(_, document)| is_standalone_workspace_page(&document.properties))
            .filter_map(|(id, document)| {
                let folder = document.properties.get("folder").and_then(Value::as_str)?;
                (folder == folder_key || folder.starts_with(&prefix))
                    .then(|| (*id, folder.to_string()))
            })
            .collect();
        pages.sort_by_key(|(id, _)| *id);
        Ok(pages)
    }
}

fn is_pending_blob(document: &MemoryDocument) -> bool {
    is_blob_document(document)
        && document.properties.get("state").and_then(Value::as_str)
            == Some(crate::auth::BLOB_PENDING)
}

fn is_blob_document(document: &MemoryDocument) -> bool {
    document
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(crate::auth::BLOB_CONTENT_TYPE)
}
pub struct InMemoryDocumentBatchWriter {
    documents: std::sync::Arc<InMemoryDocumentRepository>,
    access: std::sync::Arc<InMemoryAccessRepository>,
}

impl InMemoryDocumentBatchWriter {
    pub fn new(
        documents: std::sync::Arc<InMemoryDocumentRepository>,
        access: std::sync::Arc<InMemoryAccessRepository>,
    ) -> Self {
        Self { documents, access }
    }
}

#[async_trait::async_trait]
impl DocumentBatchWriter for InMemoryDocumentBatchWriter {
    async fn apply_document_batch(
        &self,
        actor_id: UserId,
        entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError> {
        let mut documents = self.documents.documents.lock().await;
        let folder_schemas: Vec<FolderPropertySchemaRecord> = self
            .documents
            .property_schemas
            .lock()
            .await
            .schemas
            .values()
            .cloned()
            .collect();
        let mut planned: Vec<PlannedDocument> = Vec::with_capacity(entries.len());
        let mut seen = HashSet::with_capacity(entries.len());
        let mut claimed_profile_owners: HashSet<String> = HashSet::new();
        for (index, entry) in entries.iter().enumerate() {
            if documents.contains_key(&entry.id) || !seen.insert(entry.id) {
                return Err(DocumentBatchError::IdTaken(entry.id));
            }
            if entry.properties.get("content_type").and_then(Value::as_str)
                == Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
                && let Some(owner) = entry
                    .properties
                    .get("owner_user_id")
                    .and_then(Value::as_str)
            {
                let already_exists = !claimed_profile_owners.insert(owner.to_string())
                    || documents.values().any(|doc| {
                        doc.deleted_at.is_none()
                            && doc.properties.get("content_type").and_then(Value::as_str)
                                == Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
                            && doc.properties.get("owner_user_id").and_then(Value::as_str)
                                == Some(owner)
                    });
                if already_exists {
                    return Err(DocumentBatchError::IdTaken(entry.id));
                }
            }
            let plan = plan_batch_document_with_schemas(
                index,
                entry,
                actor_id,
                self.documents.pages_by_id,
                &folder_schemas,
            )?;
            planned.push(plan);
        }
        let mut next_event_id = self.documents.next_event_id.lock().await;
        let mut relations = self.access.relations.lock().await;
        let created_at = Utc::now();
        let mut summaries = Vec::with_capacity(entries.len());
        for (entry, plan) in entries.iter().zip(planned) {
            let updated_at = if plan.updated { Utc::now() } else { created_at };
            let own_update = plan.events.len().saturating_sub(1);
            let events = plan
                .events
                .into_iter()
                .enumerate()
                .map(|(position, (actor_id, update))| {
                    *next_event_id += 1;
                    DocumentUpdate {
                        id: *next_event_id,
                        actor_id,
                        created_at: if plan.updated && position == own_update {
                            updated_at
                        } else {
                            created_at
                        },
                        update,
                        section_changes: Vec::new(),
                        detected_notifications: Vec::new(),
                        removed_recurring_task_ids: Vec::new(),
                        recurring_tasks_changed: false,
                        folder_access_change: FolderAccessChange::None,
                    }
                })
                .collect::<Vec<_>>();
            let source_props =
                collect_live_source_props(&documents, Some((entry.id, &plan.properties)));
            let batch_automations = plan
                .automations
                .into_iter()
                .map(|scheduled| {
                    (
                        scheduled.id,
                        MemoryAutomation::new(
                            actor_id,
                            scheduled.definition,
                            scheduled.every_minutes,
                            scheduled.trigger_subscriptions,
                            updated_at,
                        ),
                    )
                })
                .collect();
            let mut batch_projection = plan.triggers;
            resolve_external_trigger_dependencies(&mut batch_projection, &source_props);
            let mut trigger_owners = BTreeMap::new();
            let mut triggers = BTreeMap::new();
            let mut trigger_firings = BTreeMap::new();
            sync_memory_triggers(
                &mut trigger_owners,
                &mut triggers,
                &mut trigger_firings,
                &batch_projection,
                updated_at,
                true,
                false,
            );
            documents.insert(
                entry.id,
                MemoryDocument {
                    snapshot: plan.state,
                    snapshot_event_id: events.last().map_or(0, |event| event.id),
                    snapshot_epoch: 0,
                    next_snapshot_counter: 0,
                    events,
                    created_at,
                    updated_at,
                    deleted_at: None,
                    deleted_by: None,
                    properties: plan.properties.clone(),
                    author_id: plan.author_id,
                    live: None,
                    clients: plan.clients,
                    mentions: plan
                        .mentions
                        .iter()
                        .map(|member| (*member, updated_at))
                        .collect(),
                    commenters: plan
                        .commenters
                        .iter()
                        .map(|member| (*member, updated_at))
                        .collect(),
                    automations: batch_automations,
                    trigger_owners,
                    triggers,
                    trigger_firings,
                    uploaded_blob: entry.uploaded_blob.clone(),
                    search_chunks: plan.search_chunks,
                    histories: Vec::new(),
                    snapshots: Vec::new(),
                    seen_notification_keys: HashSet::new(),
                },
            );
            self.documents.mark_live([entry.id]);
            refresh_memory_dependent_triggers_for_source(
                &mut documents,
                entry.id,
                Some(&plan.properties),
                updated_at,
            );
            let entry_id = entry.id.to_string();
            relations.retain(|(_, object_type, object_id), _| {
                !(object_type == "document" && object_id == &entry_id)
            });
            for (subject_id, relation) in &entry.relations {
                relations.insert(
                    (
                        subject_id.to_string(),
                        "document".to_string(),
                        entry_id.clone(),
                    ),
                    relation.clone(),
                );
            }
            if !entry.relations.is_empty() {
                self.access.bump_permission_generation();
            }
            summaries.push(DocumentSummary {
                id: entry.id,
                created_at,
                updated_at,
                deleted_at: None,
                deleted_by: None,
                properties: plan.properties,
            });
        }
        Ok(summaries)
    }
}
fn descendant_ids(
    documents: &HashMap<DocumentId, MemoryDocument>,
    id: DocumentId,
) -> Vec<DocumentId> {
    let mut found = Vec::new();
    let mut visited = HashSet::new();
    visited.insert(id);
    let mut queue = vec![id];
    while let Some(current) = queue.pop() {
        let current_id = current.to_string();
        for (child_id, child) in documents {
            if visited.contains(child_id)
                || child.properties.get("parent").and_then(Value::as_str)
                    != Some(current_id.as_str())
            {
                continue;
            }
            visited.insert(*child_id);
            found.push(*child_id);
            queue.push(*child_id);
        }
    }
    found
}
