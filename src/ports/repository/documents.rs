use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, OnceLock},
};

use chrono::{DateTime, Utc};
use planrs_api::{FolderPropertySchemaRecord, PropertySchemaEntry};
use planrs_automation::{
    AutomationTrace, AutomationTriggerSubscription, ConcurrencyPolicy, TriggerNotificationSpec,
    TriggerOwnerKind,
    recurring::{
        RecurringTaskEvaluation, evaluate_recurring_task_with_groups, format_utc_millis,
        parse_completion_block, parse_recurring_task_block,
    },
};
use serde_json::{Map, Value};

use super::{DocumentId, RepositoryResult, UserId};
use crate::crdt::{AutomationRun, CrdtDocument, CrdtError, SectionType, SetSection};

#[derive(Debug, Clone, Copy)]
pub enum RepoTriggerInvocation<'a> {
    BlockScheduled {
        owner_kind: TriggerOwnerKind,
        owner_id: &'a str,
        trigger_kind: &'a str,
        slot_key: &'a str,
        expected_occurrence_key: Option<&'a str>,
        writers: Option<&'a [String]>,
        external_properties: Option<&'a BTreeMap<String, Map<String, Value>>>,
    },
    Plugin {
        installation_id: &'a str,
        trigger: &'a str,
        inputs_json: &'a str,
        payload: &'a Value,
    },
}

#[async_trait::async_trait]
pub trait DocumentRepository: Sync + Send {
    async fn create_document(&self, properties: &Value) -> RepositoryResult<DocumentSummary> {
        self.create_document_with_id(DocumentId::new(), properties)
            .await
    }
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<DocumentSummary>;
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>>;
    async fn query_documents(
        &self,
        query: &RepoDocumentQuery,
    ) -> RepositoryResult<Vec<DocumentSummary>>;
    async fn search_documents(
        &self,
        query: &RepoDocumentSearchQuery,
    ) -> RepositoryResult<Vec<RepoDocumentSearchCandidate>>;
    async fn search_documents_exact(
        &self,
        query: &RepoDocumentSearchQuery,
    ) -> RepositoryResult<Vec<RepoDocumentSearchCandidate>> {
        self.search_documents(query).await
    }
    async fn load_search_snippets(
        &self,
        document_ids: &[DocumentId],
        query: &planrs_api::ParsedSearchQuery,
    ) -> RepositoryResult<HashMap<DocumentId, (String, String)>> {
        let _ = (document_ids, query);
        Ok(HashMap::new())
    }
    async fn load_document(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>>;
    async fn load_documents_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, KnownDocumentState>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let _ = known;
        self.load_documents(ids).await
    }
    async fn load_documents(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = HashMap::with_capacity(ids.len());
        for &id in ids {
            if loaded.contains_key(&id) {
                continue;
            }
            if let Some(document) = self.load_document(id).await.transpose() {
                loaded.insert(id, document);
            }
        }
        Ok(loaded)
    }
    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    async fn get_document_summaries(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let mut seen = HashSet::with_capacity(ids.len());
        let mut summaries = Vec::with_capacity(ids.len());
        for &id in ids {
            if !seen.insert(id) {
                continue;
            }
            if let Some(summary) = self.get_document_summary(id).await? {
                summaries.push(summary);
            }
        }
        Ok(summaries)
    }
    async fn get_document_summaries_with_ancestors(
        &self,
        ids: &[DocumentId],
        max_depth: usize,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let mut known: HashMap<DocumentId, DocumentSummary> = HashMap::new();
        let mut seen: HashSet<DocumentId> = HashSet::new();
        let mut frontier: Vec<DocumentId> = ids.to_vec();
        for depth in 0..=max_depth {
            let unread: Vec<DocumentId> =
                frontier.into_iter().filter(|id| seen.insert(*id)).collect();
            if unread.is_empty() {
                break;
            }
            let summaries = self.get_document_summaries(&unread).await?;
            let mut next = Vec::new();
            for summary in summaries {
                if depth < max_depth
                    && let Some(parent) = summary
                        .properties
                        .get("parent")
                        .and_then(Value::as_str)
                        .and_then(|parent| DocumentId::parse(parent).ok())
                    && !seen.contains(&parent)
                {
                    next.push(parent);
                }
                known.insert(summary.id, summary);
            }
            frontier = next;
        }
        Ok(known.into_values().collect())
    }
    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>>;
    async fn append_update_fenced(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
        expected_permission_generation: Option<i64>,
        expected_snapshot_epoch: Option<i64>,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        let _ = (expected_permission_generation, expected_snapshot_epoch);
        self.append_update(id, actor_id, update).await
    }
    async fn apply_command(
        &self,
        id: DocumentId,
        actor_id: UserId,
        command: DocumentCommand,
    ) -> RepositoryResult<Option<UpdateOutcome>>;
    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentUpdate>>>;
    async fn list_snapshot_histories(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentSnapshotHistorySummary>>> {
        let _ = (id, before, limit);
        Ok(Some(Vec::new()))
    }
    async fn get_snapshot_history(
        &self,
        id: DocumentId,
        history_id: i64,
    ) -> RepositoryResult<Option<DocumentSnapshotHistory>> {
        let _ = (id, history_id);
        Ok(None)
    }
    async fn archive_document_snapshot(
        &self,
        id: DocumentId,
        actor_id: Option<UserId>,
    ) -> RepositoryResult<Option<DocumentSnapshotHistorySummary>> {
        let _ = (id, actor_id);
        Ok(None)
    }
    async fn purge_snapshot_histories_before(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64> {
        let _ = (before, keep_per_document);
        Ok(0)
    }
    async fn create_document_snapshot(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<Option<DocumentSnapshotSummary>> {
        let _ = (id, actor_id);
        Ok(None)
    }
    async fn list_document_snapshots(
        &self,
        id: DocumentId,
        before_counter: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentSnapshotSummary>>> {
        let _ = (id, before_counter, limit);
        Ok(Some(Vec::new()))
    }
    async fn get_document_snapshot(
        &self,
        id: DocumentId,
        snapshot_id: i64,
    ) -> RepositoryResult<Option<DocumentSnapshot>> {
        let _ = (id, snapshot_id);
        Ok(None)
    }
    async fn restore_document_snapshot(
        &self,
        id: DocumentId,
        snapshot_id: i64,
        actor_id: UserId,
    ) -> RepositoryResult<Option<RestoredDocumentSnapshot>> {
        let _ = (id, snapshot_id, actor_id);
        Ok(None)
    }
    async fn list_snapshot_referrer_document_ids(
        &self,
        blob_id: DocumentId,
    ) -> RepositoryResult<Vec<DocumentId>> {
        let _ = blob_id;
        Ok(Vec::new())
    }
    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentActivity>>;
    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Vec<UserDocumentActivity>>;
    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentSummary>>;
    async fn list_documents_mentioning(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentMention>>;
    async fn list_documents_commented_by(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentComment>>;
    async fn get_user_profile_document(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    async fn revert_document_properties_if_matching(
        &self,
        id: DocumentId,
        expected: &Map<String, Value>,
        revert: &BTreeMap<String, Option<Value>>,
    ) -> RepositoryResult<bool>;
    async fn delete_document(&self, id: DocumentId, actor_id: UserId) -> RepositoryResult<bool> {
        Ok(!self
            .delete_document_returning_ids(id, actor_id)
            .await?
            .is_empty())
    }
    async fn delete_document_returning_ids(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<Vec<DocumentId>> {
        Ok(self
            .delete_document_subtree(id, actor_id)
            .await?
            .document_ids)
    }
    async fn delete_document_subtree(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<DeletedDocuments>;
    async fn restore_document(&self, id: DocumentId) -> RepositoryResult<Option<DocumentSummary>> {
        Ok(self
            .restore_document_returning_ids(id)
            .await?
            .map(|(summary, _)| summary))
    }
    async fn restore_document_returning_ids(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<(DocumentSummary, Vec<DocumentId>)>>;
    async fn list_descendant_ids(&self, id: DocumentId) -> RepositoryResult<Vec<DocumentId>>;
    async fn list_referencing_blob_ids(
        &self,
        referrers: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentId>> {
        let _ = referrers;
        Ok(Vec::new())
    }
    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64>;
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>>;
    async fn add_blob_referrer(
        &self,
        blob: DocumentId,
        referrer: DocumentId,
        limit: usize,
    ) -> RepositoryResult<bool>;
    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    async fn fill_pending_blob(
        &self,
        id: DocumentId,
        owner_id: UserId,
        stored: &Value,
    ) -> RepositoryResult<bool>;
    async fn list_uploaded_blobs(
        &self,
        query: &UploadedBlobsQuery,
    ) -> RepositoryResult<Vec<UploadedBlobSummary>>;
    async fn purge_pending_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    async fn claim_due_automations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>>;
    async fn claim_due_triggers(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<ClaimedTrigger>>;
    async fn list_recurring_task_triggers(
        &self,
        after: Option<(DateTime<Utc>, DocumentId, &str)>,
        limit: i64,
    ) -> RepositoryResult<Vec<IndexedRecurringTaskTrigger>> {
        let _ = (after, limit);
        Ok(Vec::new())
    }
    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64>;
    async fn run_scheduled_automation(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let catalog = planrs_automation::plugins::catalog();
        let answers = planrs_automation::plugins::PluginAnswers::new();
        self.run_scheduled_automation_with(
            id,
            automation_id,
            actor_id,
            now,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .await
    }
    async fn run_scheduled_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>>;
    async fn run_trigger_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        invocation: RepoTriggerInvocation<'_>,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>>;
    async fn list_plugin_triggered_automations(
        &self,
        installation_id: &str,
        trigger: &str,
        inputs_json: &str,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>>;
    async fn list_plugin_trigger_subscriptions(
        &self,
        installation_id: &str,
    ) -> RepositoryResult<Vec<planrs_plugins::TriggerSubscription>>;
    async fn record_automation_trace(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        trace: &AutomationTrace,
    ) -> RepositoryResult<Option<UpdateOutcome>>;
    async fn record_automation_run(
        &self,
        id: DocumentId,
        automation_id: &str,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()> {
        self.record_automation_run_if_unchanged(id, automation_id, None, at, result)
            .await
    }
    async fn record_automation_run_if_unchanged(
        &self,
        id: DocumentId,
        automation_id: &str,
        expected_definition: Option<&Value>,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()>;
    async fn list_document_automations(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Vec<AutomationSchedule>>;
    async fn list_folder_property_schemas(
        &self,
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>>;
    async fn get_folder_property_schemas(
        &self,
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>>;
    async fn list_descendant_folder_property_schemas(
        &self,
        folder_key: &str,
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>>;
    async fn upsert_folder_property_schema(
        &self,
        folder_key: &str,
        entries: &[PropertySchemaEntry],
        descendant_updates: &[(String, Vec<PropertySchemaEntry>)],
    ) -> RepositoryResult<FolderPropertySchemaRecord>;
    async fn list_pages_in_folder_subtree(
        &self,
        folder_key: &str,
    ) -> RepositoryResult<Vec<(DocumentId, String)>>;
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DeletedDocuments {
    pub document_ids: Vec<DocumentId>,
    pub notified_user_ids: Vec<UserId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaimedTriggerDependency {
    pub source_document_id: DocumentId,
    pub source_property: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaimedTrigger {
    pub document_id: DocumentId,
    pub owner_kind: TriggerOwnerKind,
    pub owner_id: String,
    pub trigger_kind: String,
    pub slot_key: String,
    pub parent_block_id: Option<String>,
    pub fire_at: DateTime<Utc>,
    pub occurrence_key: Option<String>,
    pub dependencies: Vec<ClaimedTriggerDependency>,
    pub notification: Option<TriggerNotificationSpec>,
    pub automations: Vec<DueAutomation>,
}

#[derive(Clone, Debug)]
pub struct IndexedRecurringTaskTrigger {
    pub document: DocumentSummary,
    pub task_id: String,
    pub parent_block_id: Option<String>,
    pub fire_at: DateTime<Utc>,
    pub occurrence_key: Option<String>,
    pub metadata: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledTriggerCandidate {
    pub fire_at: DateTime<Utc>,
    pub source_document_ids: Vec<DocumentId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledAutomation {
    pub id: String,
    pub definition: Value,
    pub every_minutes: Option<u32>,
    pub trigger_subscriptions: Vec<AutomationTriggerSubscription>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NextRun {
    pub at: Option<DateTime<Utc>>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DueAutomation {
    pub document_id: DocumentId,
    pub automation_id: String,
    pub author_id: UserId,
    pub name: String,
    pub concurrency: ConcurrencyPolicy,
    pub definition: Value,
}

#[derive(Clone, Debug)]
pub struct ScheduledRun {
    pub outcome: UpdateOutcome,
    pub run: AutomationRun,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct AutomationSchedule {
    pub automation: String,
    pub every_minutes: Option<u32>,
    pub next_run_at: Option<DateTime<Utc>>,
    pub schedule_error: Option<String>,
    pub anchor_at: Option<DateTime<Utc>>,
    pub last_run_at: Option<DateTime<Utc>>,
    pub last_result: Option<Value>,
    pub plugin_triggers: Vec<String>,
    #[serde(skip)]
    pub scheduled_triggers: Vec<ScheduledTriggerCandidate>,
}

pub use planrs_api::{BlobKindFilter, CollectionFilterGroup, DocumentQueryCursor, QueryOrdering};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoDocumentQuery {
    pub folder: Option<String>,
    pub filter: Option<CollectionFilterGroup>,
    pub search: Option<planrs_api::ParsedSearchQuery>,
    pub ordering: QueryOrdering,
    pub cursor: Option<DocumentQueryCursor>,
    pub limit: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoDocumentSearchQuery {
    pub query: planrs_api::ParsedSearchQuery,
    pub folder: Option<String>,
    pub include_subfolders: bool,
    pub exclude_ids: Vec<DocumentId>,
    pub limit: i64,
}

#[derive(Clone, Debug)]
pub struct RepoDocumentSearchCandidate {
    pub document: DocumentSummary,
    pub title_text: String,
    pub body_text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct UploadedBlobSummary {
    pub id: DocumentId,
    pub name: Option<String>,
    pub media_type: String,
    pub size: u64,
    pub sha256: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedBlobsQuery {
    pub owner_id: UserId,
    pub kind: BlobKindFilter,
    pub search_tokens: Vec<String>,
    pub before: Option<(DateTime<Utc>, DocumentId)>,
    pub limit: i64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct DocumentSummary {
    pub id: DocumentId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub deleted_by: Option<UserId>,
    pub properties: Value,
}

pub struct DocumentActivity {
    pub author_id: Option<UserId>,
    pub author_at: Option<DateTime<Utc>>,
    pub last_editor_id: Option<UserId>,
    pub last_editor_at: Option<DateTime<Utc>>,
}

pub struct UserDocumentActivity {
    pub document: DocumentSummary,
    pub last_activity_at: DateTime<Utc>,
    pub activity_count: i64,
    pub last_event_id: i64,
}

pub struct DocumentMention {
    pub document: DocumentSummary,
    pub mentioned_at: DateTime<Utc>,
}

pub struct DocumentComment {
    pub document: DocumentSummary,
    pub commented_at: DateTime<Utc>,
}

pub type ClientOwners = HashMap<u64, Option<UserId>>;

pub const MAX_DOCUMENT_STATE_BYTES: usize = 256 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KnownDocumentState {
    pub state_vector: Vec<u8>,
    pub snapshot_epoch: i64,
}

pub struct LoadedDocument {
    state: Arc<[u8]>,
    document: OnceLock<CrdtDocument>,
    sections: Option<Arc<HashMap<String, Value>>>,
    pub last_event_id: i64,
    pub snapshot_epoch: i64,
    since: bool,
    page: Option<String>,
}

impl LoadedDocument {
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn new(state: Arc<[u8]>, last_event_id: i64, page: Option<&str>) -> Self {
        Self::new_with_sections(state, last_event_id, 0, page, None)
    }

    pub(crate) fn new_with_sections(
        state: Arc<[u8]>,
        last_event_id: i64,
        snapshot_epoch: i64,
        page: Option<&str>,
        sections: Option<Arc<HashMap<String, Value>>>,
    ) -> Self {
        Self {
            state,
            document: OnceLock::new(),
            sections,
            last_event_id,
            snapshot_epoch,
            since: false,
            page: page.map(str::to_owned),
        }
    }

    pub(crate) fn since(update: Vec<u8>, last_event_id: i64, snapshot_epoch: i64) -> Self {
        Self {
            state: update.into(),
            document: OnceLock::new(),
            sections: None,
            last_event_id,
            snapshot_epoch,
            since: true,
            page: None,
        }
    }

    fn rebuilt(&self) -> CrdtDocument {
        let mut document = CrdtDocument::rebuild(&self.state);
        if let Some(page) = &self.page
            && let Err(error) = document.declare_page(page)
        {
            tracing::error!(%error, "could not declare a loaded page");
        }
        document
    }

    pub fn is_since(&self) -> bool {
        self.since
    }

    #[cfg(test)]
    pub(crate) fn has_rebuilt_document(&self) -> bool {
        self.document.get().is_some()
    }

    #[cfg(test)]
    pub(crate) fn from_document(
        document: CrdtDocument,
        last_event_id: i64,
        snapshot_epoch: i64,
    ) -> Self {
        Self {
            state: document.encode_state().into(),
            page: document.declared_page().map(str::to_owned),
            document: OnceLock::from(document),
            sections: None,
            last_event_id,
            snapshot_epoch,
            since: false,
        }
    }

    pub fn state(&self) -> &[u8] {
        &self.state
    }

    pub fn get_section(&self, section: &str) -> Result<Option<Value>, CrdtError> {
        debug_assert!(!self.since, "a partial state is not a document");
        if let Some(sections) = &self.sections {
            return Ok(sections.get(section).cloned());
        }
        self.document().get_section(section)
    }

    pub fn document(&self) -> &CrdtDocument {
        debug_assert!(!self.since, "a partial state is not a document");
        self.document.get_or_init(|| self.rebuilt())
    }

    pub fn into_document(self) -> CrdtDocument {
        let mut loaded = self;
        loaded.document.take().unwrap_or_else(|| loaded.rebuilt())
    }
}

#[derive(Clone, Debug)]
pub struct ReconcileSchemaArgs {
    pub folder_key: String,
    pub schema_version: u64,
    pub schema: Vec<PropertySchemaEntry>,
}

#[derive(Clone, Debug)]
pub enum DocumentCommand {
    DefineShape {
        name: String,
        sections: BTreeMap<String, SectionType>,
    },
    SetSection(SetSection),
    ReconcilePropertySchema {
        page_id: String,
        folder_key: String,
        schema_version: u64,
        schema: Vec<PropertySchemaEntry>,
        now: i64,
    },
    ApplyPropertyUpdates {
        page_id: String,
        updates: Value,
        now_ms: i64,
        reconcile: Option<ReconcileSchemaArgs>,
    },
    RestoreSnapshot {
        snapshot: Vec<u8>,
    },
    CompleteRecurringTask {
        task_id: String,
        requested_occurrence_key: Option<String>,
        completion_id: String,
        completed_by: String,
        completed_at_ms: i64,
        now_ms: i64,
        writer_ids: Vec<String>,
    },
    UndoRecurringTask {
        task_id: String,
        completion_id: Option<String>,
        completed_count: Option<u64>,
        actor_id: String,
        now_ms: i64,
        writer_ids: Vec<String>,
    },
}

pub fn find_and_evaluate_task(
    snapshot: &crate::crdt::CrdtSnapshot,
    task_id: &str,
    now_ms: i64,
    writer_ids: &[String],
) -> Option<(String, RecurringTaskEvaluation)> {
    find_and_evaluate_task_with_groups(snapshot, task_id, now_ms, writer_ids, None)
}

pub fn find_and_evaluate_task_with_groups(
    snapshot: &crate::crdt::CrdtSnapshot,
    task_id: &str,
    now_ms: i64,
    writer_ids: &[String],
    group_members: Option<&BTreeMap<String, Vec<String>>>,
) -> Option<(String, RecurringTaskEvaluation)> {
    for block in &snapshot.blocks {
        if block.get("type").and_then(Value::as_str) != Some("recurring") {
            continue;
        }
        let Some(parent_id) = block.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(children) = snapshot.inside.get(parent_id) else {
            continue;
        };
        for child in children {
            if child.get("type").and_then(Value::as_str) != Some("recurring_task") {
                continue;
            }
            if child.get("id").and_then(Value::as_str) != Some(task_id) {
                continue;
            }
            let completions = snapshot.inside.get(task_id).map_or(&[][..], Vec::as_slice);
            let task = parse_recurring_task_block(child, parent_id, completions)?;
            let eval =
                evaluate_recurring_task_with_groups(&task, now_ms, Some(writer_ids), group_members);
            return Some((task.rotation_mode, eval));
        }
    }
    None
}

impl DocumentCommand {
    pub(crate) fn edit_with_seed(
        &self,
        document: &mut CrdtDocument,
        seed: Option<&Value>,
    ) -> Result<(), CrdtError> {
        match self {
            Self::DefineShape { name, sections } => document
                .define_shape(name.clone(), sections.clone())
                .map(drop),
            Self::SetSection(operation) => document.set_section(operation),
            Self::ReconcilePropertySchema {
                page_id,
                folder_key,
                schema_version,
                schema,
                now,
            } => document
                .reconcile_properties_with_schema(
                    page_id,
                    folder_key,
                    *schema_version,
                    schema,
                    *now,
                )
                .map(drop),
            Self::ApplyPropertyUpdates {
                page_id,
                updates,
                now_ms,
                reconcile,
            } => {
                crate::services::planning::apply_crdt_property_updates_with_seed(
                    document, page_id, seed, updates, *now_ms,
                )?;
                if let Some(reconcile) = reconcile {
                    document
                        .reconcile_properties_with_schema(
                            page_id,
                            &reconcile.folder_key,
                            reconcile.schema_version,
                            &reconcile.schema,
                            *now_ms,
                        )
                        .map(drop)?;
                }
                Ok(())
            }
            Self::RestoreSnapshot { snapshot } => document.restore_content_from(snapshot),
            Self::CompleteRecurringTask {
                task_id,
                requested_occurrence_key,
                completion_id,
                completed_by,
                completed_at_ms,
                now_ms,
                writer_ids,
            } => {
                let snapshot = document.snapshot()?;
                let Some((_, current_eval)) =
                    find_and_evaluate_task(&snapshot, task_id, *now_ms, writer_ids)
                else {
                    return Ok(());
                };
                let current_occurrence_key = current_eval
                    .trigger_due_at_ms
                    .map(|ms| format!("count:{}@{ms}", current_eval.next_count));
                if let Some(requested_key) = requested_occurrence_key.as_deref()
                    && current_occurrence_key.as_deref() != Some(requested_key)
                {
                    return Ok(());
                }
                let mut completion_block = serde_json::json!({
                    "id": completion_id,
                    "type": "recurring_completion",
                    "count": current_eval.next_count,
                    "completedBy": completed_by,
                    "completedAt": format_utc_millis(*completed_at_ms),
                });
                if current_eval.schedule_mode == "fixed"
                    && let Some(due_ms) = current_eval.due_at_ms
                    && let Some(map) = completion_block.as_object_mut()
                {
                    map.insert(
                        "scheduledFor".to_owned(),
                        Value::String(format_utc_millis(due_ms)),
                    );
                }
                document
                    .add_blocks(&[crate::crdt::NewBlock {
                        block: completion_block,
                        parent: Some(task_id.clone()),
                        before: None,
                        label: None,
                    }])
                    .map(drop)
            }
            Self::UndoRecurringTask {
                task_id,
                completion_id,
                completed_count,
                actor_id,
                now_ms,
                writer_ids,
            } => {
                let snapshot = document.snapshot()?;
                let Some((_, current_eval)) =
                    find_and_evaluate_task(&snapshot, task_id, *now_ms, writer_ids)
                else {
                    return Ok(());
                };
                let raw_completions = snapshot.inside.get(task_id).map_or(&[][..], Vec::as_slice);
                let parsed_completions: Vec<_> = raw_completions
                    .iter()
                    .filter_map(parse_completion_block)
                    .collect();
                let latest_count = current_eval.completed_count;
                let id_to_remove = if latest_count == 0 {
                    None
                } else if let Some(target_id) = completion_id.as_deref() {
                    parsed_completions
                        .iter()
                        .find(|entry| entry.id == target_id && entry.count == latest_count)
                        .map(|entry| entry.id.clone())
                } else if let Some(count) = *completed_count {
                    if count == 0 || count != latest_count {
                        None
                    } else {
                        parsed_completions
                            .iter()
                            .rev()
                            .find(|entry| entry.count == count && entry.completed_by == *actor_id)
                            .or_else(|| {
                                parsed_completions
                                    .iter()
                                    .rev()
                                    .find(|entry| entry.count == count)
                            })
                            .map(|entry| entry.id.clone())
                    }
                } else {
                    None
                };
                if let Some(id_to_remove) = id_to_remove {
                    document.remove_block_trees(&[id_to_remove])?;
                }
                Ok(())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSnapshotHistorySummary {
    pub id: i64,
    pub document_id: DocumentId,
    pub event_id: i64,
    pub actor_id: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub size_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSnapshotHistory {
    pub id: i64,
    pub document_id: DocumentId,
    pub event_id: i64,
    pub snapshot: Vec<u8>,
    pub actor_id: Option<UserId>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSnapshotSummary {
    pub id: i64,
    pub document_id: DocumentId,
    pub counter: i64,
    pub actor_id: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub size_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSnapshot {
    pub id: i64,
    pub document_id: DocumentId,
    pub counter: i64,
    pub snapshot: Vec<u8>,
    pub size_bytes: i64,
    pub actor_id: Option<UserId>,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct RestoredDocumentSnapshot {
    pub snapshot: DocumentSnapshotSummary,
    pub event_id: i64,
    pub snapshot_epoch: i64,
    pub actor_id: UserId,
    pub created_at: DateTime<Utc>,
    pub state: Vec<u8>,
    pub section_changes: Vec<DocumentSectionChange>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum FolderAccessChange {
    #[default]
    None,
    BroadcastAll,
}

#[derive(Clone, Debug)]
pub struct DocumentUpdate {
    pub id: i64,
    pub actor_id: UserId,
    pub created_at: DateTime<Utc>,
    pub update: Vec<u8>,
    pub section_changes: Vec<DocumentSectionChange>,
    pub detected_notifications: Vec<crate::crdt::DetectedDocumentNotification>,
    pub removed_recurring_task_ids: Vec<String>,
    pub recurring_tasks_changed: bool,
    pub folder_access_change: FolderAccessChange,
}

#[derive(Clone, Debug)]
pub enum UpdateOutcome {
    Stored(DocumentUpdate),
    Unchanged { last_event_id: i64 },
}

impl UpdateOutcome {
    pub fn event_id(&self) -> i64 {
        match self {
            Self::Stored(event) => event.id,
            Self::Unchanged { last_event_id } => *last_event_id,
        }
    }

    pub fn stored(self) -> Option<DocumentUpdate> {
        match self {
            Self::Stored(event) => Some(event),
            Self::Unchanged { .. } => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct DocumentSectionChange {
    pub section: String,
    pub value: Option<Value>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const PAGE: &str = "01a24223-0aeb-76e9-8b37-c011d5f64fcc";

    fn page_state() -> Arc<[u8]> {
        let mut device = CrdtDocument::new();
        device.set_property("title", &json!("Plan")).unwrap();
        device.declare_page(PAGE).unwrap();
        device
            .create_property(PAGE, "Status", &json!("Open"), 10)
            .unwrap();
        device.encode_state().into()
    }

    #[test]
    fn a_loaded_document_is_declared_as_its_copy_was() {
        let declared = LoadedDocument::new(page_state(), 1, Some(PAGE));
        assert_eq!(
            declared.document().get_properties().unwrap()["Status"],
            json!("Open")
        );
        let taken = LoadedDocument::new(page_state(), 1, Some(PAGE)).into_document();
        assert_eq!(taken.declared_page(), Some(PAGE));
        assert_eq!(taken.get_properties().unwrap()["Status"], json!("Open"));

        let undeclared = LoadedDocument::new(page_state(), 1, None);
        let properties = undeclared.document().get_properties().unwrap();
        assert!(!properties.contains_key("Status"));
        assert_eq!(properties["title"], json!("Plan"));
        assert_eq!(undeclared.into_document().declared_page(), None);
    }

    #[test]
    fn loaded_document_get_section_uses_cached_projection_without_rebuilding() {
        let mut device = CrdtDocument::new();
        device.set_property("title", &json!("Plan")).unwrap();
        device
            .define_shape(
                "note".to_string(),
                BTreeMap::from([("summary".to_string(), SectionType::String)]),
            )
            .unwrap();
        device
            .set_section(&SetSection {
                section: "summary".to_string(),
                value: json!("Fast"),
            })
            .unwrap();
        let sections = Arc::new(device.snapshot_sections().unwrap());
        let loaded = LoadedDocument::new_with_sections(
            device.encode_state().into(),
            1,
            0,
            None,
            Some(sections),
        );
        assert_eq!(loaded.get_section("summary").unwrap(), Some(json!("Fast")));
        assert_eq!(
            loaded.get_section("properties").unwrap(),
            Some(json!({"title": "Plan"}))
        );
        assert_eq!(loaded.get_section("missing").unwrap(), None);
        assert!(!loaded.has_rebuilt_document());
        assert_eq!(
            loaded.get_section("summary").unwrap(),
            loaded.document().get_section("summary").unwrap()
        );
        assert!(loaded.has_rebuilt_document());
    }
}
