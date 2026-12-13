//! In-memory fakes for [`DocumentRepository`] and [`DocumentBatchWriter`].

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::atomic::{AtomicUsize, Ordering},
};

use chrono::{DateTime, Utc};
use serde_json::Value;
use tokio::sync::Mutex;

use super::{InMemoryAccessRepository, rejected};
use crate::{
    crdt::{CrdtDocument, PAGES_BY_ID},
    ports::repository::{
        AutomationSchedule, BlobKindFilter, ClientOwners, DocumentActivity, DocumentBatchEntry,
        DocumentBatchError, DocumentBatchSource, DocumentBatchWriter, DocumentCommand,
        DocumentComment, DocumentId, DocumentMention, DocumentRepository, DocumentSectionChange,
        DocumentSummary, DocumentUpdate, DueAutomation, DuePollDeadline, LoadedDocument,
        PlannedDocument, PollDeadlineCandidate, ProjectedPollDeadline, RepositoryError,
        RepositoryResult, ScheduledRun, UpdateOutcome, UploadedBlobIndex, UploadedBlobSummary,
        UploadedBlobsQuery, UserDocumentActivity, UserId,
    },
    services::planning::{
        claim_clients, clone_properties, commented_members, learnt_schedule, next_scheduled_run,
        plan_batch_document, reread_schedule, scheduled_automations, tagged_members,
    },
};

/// A SQL `LIMIT` as a number of items; a negative limit keeps none.
fn row_limit(limit: i64) -> usize {
    usize::try_from(limit).unwrap_or(0)
}

pub(super) struct MemoryDocument {
    snapshot: Vec<u8>,
    pub(super) snapshot_event_id: i64,
    events: Vec<DocumentUpdate>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    deleted_at: Option<DateTime<Utc>>,
    deleted_by: Option<UserId>,
    properties: Value,
    /// Who wrote the first update. Kept apart from `events`, which compaction
    /// trims, like `documents.author_id` in PostgreSQL.
    author_id: Option<UserId>,
    /// The copy commands are made on, kept from one command to the next so
    /// they share one CRDT client, as on the server's document cache
    /// (`NFR-RELIABILITY-018`). `None` until a command, and again once
    /// anything else changes the stored state.
    live: Option<CrdtDocument>,
    /// Who writes under each CRDT client id (`FR-COLLAB-024`).
    clients: ClientOwners,
    /// The members the document tags, each with when the change that
    /// registered them was stored, like `document_mentions` in PostgreSQL
    /// (`FR-COLLAB-031`).
    mentions: BTreeMap<UserId, DateTime<Utc>>,
    /// The members with an active comment on the document, each with when the
    /// change that registered them was stored, like `document_comments` in
    /// PostgreSQL (`FR-COLLAB-089`).
    commenters: BTreeMap<UserId, DateTime<Utc>>,
    /// The scheduled automations by id, like `document_automations` in
    /// PostgreSQL (`FR-AUTO-021`).
    automations: BTreeMap<String, MemoryAutomation>,
    /// Indexed uploaded-blob projection, like `uploaded_blobs` in PostgreSQL
    /// (`FR-BLOB-050`, `FR-BLOB-053`). Removed automatically when the document
    /// is purged (`FR-BLOB-054`).
    uploaded_blob: Option<UploadedBlobIndex>,
}

/// One projected `#Poll.deadline` trigger in memory, mirroring
/// `document_automation_poll_deadlines` (`DR-0102`, `FR-AUTO-306`).
#[derive(Clone, Debug)]
struct MemoryPollDeadline {
    deadline_at: Option<DateTime<Utc>>,
    source_document_id: Option<DocumentId>,
    source_property: Option<String>,
    fired_deadline_at: Option<DateTime<Utc>>,
}

/// A scheduled automation of a document, as the server runs it
/// (`FR-AUTO-020`).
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
    plugin_triggers: Vec<String>,
    plugin_trigger_subscriptions: Vec<String>,
    poll_deadlines: BTreeMap<String, MemoryPollDeadline>,
}

fn resolve_projected_deadline(
    projected: &ProjectedPollDeadline,
    source_props: &HashMap<DocumentId, Value>,
) -> Option<DateTime<Utc>> {
    if projected.closed {
        return None;
    }
    if let Some(at) = projected.deadline_at {
        return Some(at);
    }
    let (Some(src_id), Some(prop)) = (
        projected.source_document_id,
        projected.source_property.as_deref(),
    ) else {
        return None;
    };
    let props = source_props.get(&src_id)?.as_object()?;
    planrs_automation::resolve_poll_deadline_from_properties(props, prop)
        .and_then(DateTime::from_timestamp_millis)
}

fn merge_poll_deadlines(
    previous: Option<&BTreeMap<String, MemoryPollDeadline>>,
    projected: &[ProjectedPollDeadline],
    source_props: &HashMap<DocumentId, Value>,
    now: DateTime<Utc>,
) -> BTreeMap<String, MemoryPollDeadline> {
    let mut out = BTreeMap::new();
    for item in projected {
        let deadline_at = resolve_projected_deadline(item, source_props);
        let prev = previous.and_then(|map| map.get(&item.block_id));
        let fired_deadline_at = match prev {
            Some(old) if old.deadline_at == deadline_at => old.fired_deadline_at,
            Some(old) if old.deadline_at.is_some() && old.fired_deadline_at.is_none() => None,
            _ => deadline_at.filter(|at| *at <= now),
        };
        out.insert(
            item.block_id.clone(),
            MemoryPollDeadline {
                deadline_at,
                source_document_id: if item.closed {
                    None
                } else {
                    item.source_document_id
                },
                source_property: if item.closed {
                    None
                } else {
                    item.source_property.clone()
                },
                fired_deadline_at,
            },
        );
    }
    out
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

fn refresh_memory_poll_deadlines_for_source(
    documents: &mut HashMap<DocumentId, MemoryDocument>,
    source_id: DocumentId,
    source_props: Option<&Value>,
    now: DateTime<Utc>,
) {
    for document in documents.values_mut() {
        for automation in document.automations.values_mut() {
            for deadline in automation.poll_deadlines.values_mut() {
                if deadline.source_document_id != Some(source_id) {
                    continue;
                }
                let next_deadline = source_props.and_then(|props| {
                    let prop = deadline.source_property.as_deref()?;
                    planrs_automation::resolve_poll_deadline_from_properties(
                        props.as_object()?,
                        prop,
                    )
                    .and_then(DateTime::from_timestamp_millis)
                });
                if next_deadline != deadline.deadline_at {
                    let was_armed_unfired =
                        deadline.deadline_at.is_some() && deadline.fired_deadline_at.is_none();
                    deadline.deadline_at = next_deadline;
                    deadline.fired_deadline_at = if was_armed_unfired {
                        None
                    } else {
                        next_deadline.filter(|at| *at <= now)
                    };
                }
            }
        }
    }
}

impl MemoryAutomation {
    /// A server automation `author_id` saved at `now`: it runs first when
    /// its schedule says, counted from `now` (DR-0064), or when any of its
    /// subscribed `plugin_triggers` or `poll_deadlines` fire (DR-0093, DR-0102).
    fn new(
        author_id: UserId,
        definition: Value,
        every_minutes: Option<u32>,
        plugin_triggers: Vec<String>,
        plugin_trigger_subscriptions: Vec<String>,
        poll_deadlines: BTreeMap<String, MemoryPollDeadline>,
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
            plugin_triggers,
            plugin_trigger_subscriptions,
            poll_deadlines,
        }
    }
}

/// The scheduled automations `document` holds once `actor_id`'s change is
/// stored at `now` (`FR-AUTO-021`): one whose definition is new or changed
/// is the actor's and runs when its schedule says after `now`; one left as it was
/// keeps its author and its next run (while refreshing live trigger
/// subscriptions and poll deadlines, `FR-AUTO-280`, `FR-AUTO-306`). Either
/// keeps its last result.
fn automations_since(
    document: &CrdtDocument,
    before: &BTreeMap<String, MemoryAutomation>,
    source_props: &HashMap<DocumentId, Value>,
    actor_id: UserId,
    now: DateTime<Utc>,
) -> BTreeMap<String, MemoryAutomation> {
    scheduled_automations(document)
        .into_iter()
        .map(|scheduled| {
            let previous = before.get(&scheduled.id);
            let poll_deadlines = merge_poll_deadlines(
                previous.map(|p| &p.poll_deadlines),
                &scheduled.poll_deadlines,
                source_props,
                now,
            );
            let automation = match previous {
                Some(kept) if kept.definition == scheduled.definition => MemoryAutomation {
                    plugin_triggers: scheduled.plugin_triggers,
                    plugin_trigger_subscriptions: scheduled.plugin_trigger_subscriptions,
                    poll_deadlines,
                    ..kept.clone()
                },
                _ => MemoryAutomation {
                    last_run_at: previous.and_then(|previous| previous.last_run_at),
                    last_result: previous.and_then(|previous| previous.last_result.clone()),
                    ..MemoryAutomation::new(
                        actor_id,
                        scheduled.definition,
                        scheduled.every_minutes,
                        scheduled.plugin_triggers,
                        scheduled.plugin_trigger_subscriptions,
                        poll_deadlines,
                        now,
                    )
                },
            };
            (scheduled.id, automation)
        })
        .collect()
}

/// Whom `document` tags, each since `now` unless `before` already had them.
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

/// Who has an active comment on `document`, each since `now` unless `before`
/// already had them (`FR-COLLAB-089`).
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

    /// The newest event the document holds.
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
        ))
    }

    /// The document with every event after its snapshot applied.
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

    /// `document`, declared the page `id` when `pages_by_id` and the row is
    /// a page's, as PostgreSQL's loads declare it (DR-0068 6a-3b).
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

/// How many reads the document repository served, each counted as the one
/// query it is in PostgreSQL, for tests that bound what a request reads
/// (`NFR-WS-005`).
#[derive(Default)]
struct DocumentReads {
    /// `get_document_summary` and `get_document_summaries` calls.
    summaries: AtomicUsize,
    /// `load_document` and `load_documents` calls.
    document_loads: AtomicUsize,
}

pub struct InMemoryDocumentRepository {
    pub(super) documents: Mutex<HashMap<DocumentId, MemoryDocument>>,
    next_event_id: Mutex<i64>,
    reads: DocumentReads,
    /// The automations whose scheduled run panics, as a bug would.
    panicking_runs: std::sync::Mutex<HashSet<String>>,
    /// Whether a load and a batch declare a page's document the page it
    /// is ([`PAGES_BY_ID`], DR-0068 6a-3b).
    pages_by_id: bool,
}

impl Default for InMemoryDocumentRepository {
    fn default() -> Self {
        Self {
            documents: Mutex::default(),
            next_event_id: Mutex::default(),
            reads: DocumentReads::default(),
            panicking_runs: std::sync::Mutex::default(),
            pages_by_id: PAGES_BY_ID,
        }
    }
}

impl InMemoryDocumentRepository {
    /// A repository that reads pages by id or not, whatever
    /// [`PAGES_BY_ID`] says, as `PostgresRepository::with_pages_by_id`.
    pub fn with_pages_by_id(pages_by_id: bool) -> Self {
        Self {
            pages_by_id,
            ..Self::default()
        }
    }

    /// How many summary reads were served, one per call.
    pub fn summary_reads(&self) -> usize {
        self.reads.summaries.load(Ordering::Relaxed)
    }

    /// How many document loads were served, one per call.
    pub fn document_loads(&self) -> usize {
        self.reads.document_loads.load(Ordering::Relaxed)
    }

    /// Makes every scheduled run of the automation `automation_id` panic, as
    /// a bug would, for tests that one run's panic is contained.
    pub fn panic_when_running(&self, automation_id: &str) {
        self.panicking_runs
            .lock()
            .unwrap()
            .insert(automation_id.to_string());
    }

    /// Replaces a document's stored state with bytes that do not decode, as
    /// corruption would: loading it fails, while its summary still reads.
    pub async fn corrupt_document(&self, id: DocumentId) {
        let mut documents = self.documents.lock().await;
        let document = documents.get_mut(&id).expect("the document exists");
        document.snapshot = vec![0xff, 0xff, 0xff, 0xff, 0xff];
        document.live = None;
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

    /// Stores `delta`, a change `crdt`, restored from `document`, made, as
    /// the document's next event, with what it did to the sections and the
    /// listing properties.
    async fn store_change(
        &self,
        id: DocumentId,
        document: &mut MemoryDocument,
        crdt: &CrdtDocument,
        source_props: &HashMap<DocumentId, Value>,
        actor_id: UserId,
        delta: Vec<u8>,
    ) -> RepositoryResult<(UpdateOutcome, DateTime<Utc>, Value)> {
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
        if let Some(projected) = crdt
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)))
        {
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
        };
        // FR-COLLAB-031: who the document tags once the change is stored.
        document.mentions = mentions_since(crdt, &document.mentions, event.created_at);
        // FR-COLLAB-089: who has an active comment once the change is stored.
        document.commenters = commenters_since(crdt, &document.commenters, event.created_at);
        // FR-AUTO-021, FR-AUTO-306: what the document schedules once the change
        // is stored (including resolved poll deadlines).
        let mut props_with_self = source_props.clone();
        props_with_self.insert(id, document.properties.clone());
        document.automations = automations_since(
            crdt,
            &document.automations,
            &props_with_self,
            actor_id,
            event.created_at,
        );
        document.events.push(event.clone());
        document.author_id.get_or_insert(actor_id);
        document.updated_at = event.created_at;
        document.snapshot = crdt.encode_state();
        document.snapshot_event_id = event.id;
        document.live = None;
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
                uploaded_blob: None,
            },
        );
        refresh_memory_poll_deadlines_for_source(&mut documents, id, Some(properties), now);
        Ok(DocumentSummary {
            id,
            created_at: now,
            updated_at: now,
            deleted_at: None,
            deleted_by: None,
            properties: properties.clone(),
        })
    }

    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let (mut state, author, source_properties, source_automations) = {
            let documents = self.documents.lock().await;
            let Some(document) = documents.get(&source) else {
                return Ok(None);
            };
            (
                document.snapshot.clone(),
                document.author_id,
                document.properties.clone(),
                document.automations.clone(),
            )
        };
        let merged = clone_properties(&source_properties, properties);
        if self.documents.lock().await.contains_key(&id) {
            return Err(RepositoryError::DocumentIdTaken(id));
        }
        // FR-COLLAB-031: a copy tags whom its source tags.
        // FR-AUTO-285: cloned documents start with an empty automation trace ledger.
        let mut copied = CrdtDocument::restore(&state, &[])
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        if copied.clear_automation_traces() {
            state = copied.encode_state();
        }
        let now = Utc::now();
        let event = if let Some(author) = author {
            let mut next_event_id = self.next_event_id.lock().await;
            *next_event_id += 1;
            Some(DocumentUpdate {
                id: *next_event_id,
                actor_id: author,
                created_at: now,
                update: state.clone(),
                section_changes: Vec::new(),
            })
        } else {
            None
        };
        let mentions = mentions_since(&copied, &BTreeMap::new(), now);
        let commenters = commenters_since(&copied, &BTreeMap::new(), now);
        // FR-AUTO-021: a copy schedules what its source schedules, each
        // still its author's, from now on.
        let automations = source_automations
            .into_iter()
            .map(|(automation_id, automation)| {
                let poll_deadlines = automation
                    .poll_deadlines
                    .into_iter()
                    .map(|(block_id, dl)| {
                        let fired_deadline_at = dl.deadline_at.filter(|at| *at <= now);
                        (
                            block_id,
                            MemoryPollDeadline {
                                fired_deadline_at,
                                ..dl
                            },
                        )
                    })
                    .collect();
                (
                    automation_id,
                    MemoryAutomation::new(
                        automation.author_id,
                        automation.definition,
                        automation.every_minutes,
                        automation.plugin_triggers,
                        automation.plugin_trigger_subscriptions,
                        poll_deadlines,
                        now,
                    ),
                )
            })
            .collect();
        let mut documents = self.documents.lock().await;
        documents.insert(
            id,
            MemoryDocument {
                mentions,
                commenters,
                automations,
                snapshot: state,
                snapshot_event_id: event.as_ref().map_or(0, |event| event.id),
                events: event.into_iter().collect(),
                created_at: now,
                updated_at: now,
                deleted_at: None,
                deleted_by: None,
                properties: merged.clone(),
                author_id: author,
                live: None,
                clients: ClientOwners::new(),
                uploaded_blob: None,
            },
        );
        refresh_memory_poll_deadlines_for_source(&mut documents, id, Some(&merged), now);
        Ok(Some(DocumentSummary {
            id,
            created_at: now,
            updated_at: now,
            deleted_at: None,
            deleted_by: None,
            properties: merged,
        }))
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
        known: &HashMap<DocumentId, Vec<u8>>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = self.load_documents(ids).await?;
        for (id, bytes) in known {
            let Some(vector) = crate::crdt::decode_state_vector(bytes) else {
                continue;
            };
            if let Some(Ok(document)) = loaded.get(id)
                && let Some(rest) = document.document().encode_rest(&vector)
            {
                let since = LoadedDocument::since(rest, document.last_event_id);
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
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let mut crdt = document.restored(id, self.pages_by_id)?;
        // A decoded update is not `Send`: it must not live across an await.
        let (claims, delta) = {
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
            // The document already holds all of it: no event, no activity
            // (`FR-COLLAB-020`).
            return Ok(Some(UpdateOutcome::Unchanged {
                last_event_id: document.last_event_id(),
            }));
        };
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let (outcome, stored_at, updated_props) = self
            .store_change(id, document, &crdt, &source_props, actor_id, delta)
            .await?;
        document
            .clients
            .extend(claims.into_iter().map(|client| (client, Some(actor_id))));
        refresh_memory_poll_deadlines_for_source(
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
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        // The copy the last command was made on, so commands share one
        // client (`NFR-RELIABILITY-018`); only the edit's own update is
        // stored (`NFR-RELIABILITY-015`).
        let mut crdt = match document.live.take() {
            Some(crdt) => crdt,
            None => document.restored(id, self.pages_by_id)?,
        };
        let delta = match crdt.edit_and_encode_delta(|crdt| command.edit(crdt)) {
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
            // Changed before it failed: the copy is dropped.
            (Err(error), Some(_)) => {
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
        };
        let source_props = collect_live_source_props(&documents, None);
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let (outcome, stored_at, updated_props) = self
            .store_change(id, document, &crdt, &source_props, actor_id, delta)
            .await?;
        // The copy's client is the server's.
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        refresh_memory_poll_deadlines_for_source(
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
            .filter(|(_, document)| document.deleted_at.is_none())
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
            .filter(|(_, document)| document.deleted_at.is_none())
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
        let mut merged = match &document.properties {
            Value::Object(current) => current.clone(),
            _ => serde_json::Map::new(),
        };
        for (key, value) in updates {
            merged.insert(key.clone(), value.clone());
        }
        document.properties = Value::Object(merged);
        document.updated_at = Utc::now();
        // DR-0068 6a-3b: the copy commands share was declared from the
        // content type before; the next command restores one declared from
        // the row as it is now.
        if updates.contains_key("content_type") {
            document.live = None;
        }
        let summary = DocumentSummary {
            id,
            created_at: document.created_at,
            updated_at: document.updated_at,
            deleted_at: document.deleted_at,
            deleted_by: document.deleted_by,
            properties: document.properties.clone(),
        };
        refresh_memory_poll_deadlines_for_source(
            &mut documents,
            id,
            Some(&summary.properties),
            summary.updated_at,
        );
        Ok(Some(summary))
    }

    async fn delete_document_returning_ids(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<Vec<DocumentId>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(Vec::new());
        };
        if document.deleted_at.is_some() {
            return Ok(Vec::new());
        }
        let now = Utc::now();
        // Trashing a page must also trash the row/checklist documents that
        // inherit its access, otherwise they stay writable while their parent
        // is in the trash. Descendants already in the trash keep their own
        // deletion time so a restore does not revive them.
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
        for trashed_id in &affected {
            refresh_memory_poll_deadlines_for_source(&mut documents, *trashed_id, None, now);
        }
        Ok(affected)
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
        let restored_props: Vec<(DocumentId, Value)> = affected
            .iter()
            .filter_map(|doc_id| {
                documents
                    .get(doc_id)
                    .map(|doc| (*doc_id, doc.properties.clone()))
            })
            .collect();
        for (doc_id, props) in &restored_props {
            refresh_memory_poll_deadlines_for_source(&mut documents, *doc_id, Some(props), now);
        }
        // Suppress retroactive fires for past deadlines owned by restored documents
        // (`DR-0102`, `FR-AUTO-066`, `FR-AUTO-306`).
        for doc_id in &affected {
            if let Some(doc) = documents.get_mut(doc_id) {
                for auto in doc.automations.values_mut() {
                    for row in auto.poll_deadlines.values_mut() {
                        if let Some(deadline_at) = row.deadline_at
                            && deadline_at <= now
                            && row.fired_deadline_at.is_none()
                        {
                            row.fired_deadline_at = Some(deadline_at);
                        }
                    }
                }
            }
        }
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
        // Descendants go with an expired document only while they are in the
        // trash themselves. A live child stays, with everything below it that
        // has not expired on its own.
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
        Ok((before_count - documents.len()) as u64)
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
        let stale = documents
            .iter()
            .filter(|(_, document)| is_pending_blob(document) && document.created_at < before)
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        for id in &stale {
            documents.remove(id);
        }
        Ok(stale.len() as u64)
    }

    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let unreferenced = documents
            .iter()
            .filter(|(_, document)| is_blob_document(document) && document.created_at < before)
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
        // The blobs that stay forget referrers that are gone.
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
        // Claimed under the lock: moved on before anyone else can claim it.
        Ok(due
            .into_iter()
            .filter_map(|(due_at, document_id, automation_id)| {
                let automation = documents
                    .get_mut(&document_id)?
                    .automations
                    .get_mut(&automation_id)?;
                // FR-AUTO-023, FR-AUTO-068: from the time it was due.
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
                    automation_id,
                })
            })
            .collect())
    }

    async fn claim_due_poll_deadlines(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DuePollDeadline>> {
        let mut documents = self.documents.lock().await;
        let mut due: Vec<(DateTime<Utc>, DocumentId, String, String)> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .flat_map(|(id, document)| {
                document
                    .automations
                    .iter()
                    .flat_map(move |(automation_id, automation)| {
                        automation
                            .poll_deadlines
                            .iter()
                            .filter_map(move |(block_id, dl)| {
                                let at = dl.deadline_at.filter(|at| *at <= now)?;
                                if dl.fired_deadline_at == Some(at) {
                                    return None;
                                }
                                Some((at, *id, automation_id.clone(), block_id.clone()))
                            })
                    })
            })
            .collect();
        due.sort();
        due.truncate(row_limit(limit));
        Ok(due
            .into_iter()
            .filter_map(|(deadline_at, document_id, automation_id, block_id)| {
                let automation = documents
                    .get_mut(&document_id)?
                    .automations
                    .get_mut(&automation_id)?;
                let dl = automation.poll_deadlines.get_mut(&block_id)?;
                dl.fired_deadline_at = Some(deadline_at);
                Some(DuePollDeadline {
                    due: DueAutomation {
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
                        automation_id,
                    },
                    block_id,
                    deadline_at,
                    source_document_id: dl.source_document_id,
                    source_property: dl.source_property.clone(),
                })
            })
            .collect())
    }

    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let mut rescheduled = 0;
        for automation in documents
            .values_mut()
            .flat_map(|document| document.automations.values_mut())
            .filter(|automation| automation.schedule_error.is_some())
        {
            // Still unreadable: as it was.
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
        // Made like a command: on the copy commands share
        // (`NFR-RELIABILITY-018`), storing only what the run wrote.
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
            .store_change(id, document, &crdt, &source_props, actor_id, delta)
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        refresh_memory_poll_deadlines_for_source(
            &mut documents,
            id,
            Some(&updated_props),
            stored_at,
        );
        Ok(Some(ScheduledRun { outcome, run }))
    }

    async fn run_plugin_triggered_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        event: crate::ports::repository::PluginTriggerInvocation<'_>,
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
            crdt.run_plugin_triggered_automation_with_actor(
                automation_id,
                event.installation_id,
                event.trigger,
                event.inputs_json,
                event.payload,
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
            .store_change(id, document, &crdt, &source_props, actor_id, delta)
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        refresh_memory_poll_deadlines_for_source(
            &mut documents,
            id,
            Some(&updated_props),
            stored_at,
        );
        Ok(Some(ScheduledRun { outcome, run }))
    }

    async fn run_poll_deadline_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        block_id: &str,
        deadline_iso: &str,
        expected_source: Option<(DocumentId, &str)>,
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
        let expected_doc_str = expected_source.map(|(doc, _)| doc.to_string());
        let expected = expected_doc_str
            .as_deref()
            .zip(expected_source.map(|(_, prop)| prop));
        let (run, delta) = match crdt.edit_and_encode_delta(|crdt| {
            crdt.run_poll_deadline_automation_with(
                automation_id,
                block_id,
                deadline_iso,
                expected,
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
            .store_change(id, document, &crdt, &source_props, actor_id, delta)
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        refresh_memory_poll_deadlines_for_source(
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
        let subscription_key = planrs_automation::plugins::PluginTriggerSubscriptionKey {
            installation_id: installation_id.to_owned(),
            trigger: trigger.to_owned(),
            inputs_json: inputs_json.to_owned(),
        }
        .encode();
        let documents = self.documents.lock().await;
        let mut matched: Vec<DueAutomation> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .flat_map(|(document_id, document)| {
                document
                    .automations
                    .iter()
                    .filter(|(_, automation)| {
                        automation
                            .plugin_trigger_subscriptions
                            .iter()
                            .any(|key| key == &subscription_key)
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
        let mut dedup = std::collections::BTreeSet::new();
        for document in documents.values() {
            if document.deleted_at.is_some() {
                continue;
            }
            for automation in document.automations.values() {
                for raw in &automation.plugin_trigger_subscriptions {
                    if let Some(key) =
                        planrs_automation::plugins::PluginTriggerSubscriptionKey::decode(raw)
                        && key.installation_id == installation_id
                    {
                        dedup.insert(planrs_plugins::TriggerSubscription {
                            trigger: key.trigger,
                            inputs_json: key.inputs_json,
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
            .store_change(id, document, &crdt, &source_props, actor_id, delta)
            .await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        Ok(Some(outcome))
    }

    async fn record_automation_run(
        &self,
        id: DocumentId,
        automation_id: &str,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()> {
        let mut documents = self.documents.lock().await;
        if let Some(automation) = documents
            .get_mut(&id)
            .and_then(|document| document.automations.get_mut(automation_id))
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
            .flat_map(|document| &document.automations)
            .map(|(automation_id, automation)| AutomationSchedule {
                automation: automation_id.clone(),
                every_minutes: automation.every_minutes,
                next_run_at: automation.next_run_at,
                schedule_error: automation.schedule_error.clone(),
                anchor_at: automation.anchor_at,
                last_run_at: automation.last_run_at,
                last_result: automation.last_result.clone(),
                plugin_triggers: automation.plugin_triggers.clone(),
                poll_deadlines: automation
                    .poll_deadlines
                    .values()
                    .filter_map(|dl| {
                        let deadline_at = dl.deadline_at?;
                        if dl.fired_deadline_at == Some(deadline_at) {
                            return None;
                        }
                        Some(PollDeadlineCandidate {
                            deadline_at,
                            source_document_id: dl.source_document_id,
                        })
                    })
                    .collect(),
            })
            .collect())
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

/// Applies a document batch to the two in-memory repositories as one unit.
/// Everything that can fail is resolved before the first write, and the writes
/// happen under both repositories' locks.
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
        let mut planned: Vec<PlannedDocument> = Vec::with_capacity(entries.len());
        let mut positions = HashMap::new();
        for (index, entry) in entries.iter().enumerate() {
            if documents.contains_key(&entry.id) || positions.contains_key(&entry.id) {
                return Err(DocumentBatchError::IdTaken(entry.id));
            }
            let plan = match entry.source {
                None => {
                    plan_batch_document(index, entry, actor_id, None, self.documents.pages_by_id)?
                }
                Some(source) => {
                    if let Some(position) = positions.get(&source) {
                        let earlier: &PlannedDocument = &planned[*position];
                        plan_batch_document(
                            index,
                            entry,
                            actor_id,
                            Some(earlier.as_source()),
                            self.documents.pages_by_id,
                        )?
                    } else if let Some(stored) = documents.get(&source) {
                        plan_batch_document(
                            index,
                            entry,
                            actor_id,
                            Some(DocumentBatchSource {
                                state: &stored.snapshot,
                                properties: &stored.properties,
                                first_author: stored.author_id,
                            }),
                            self.documents.pages_by_id,
                        )?
                    } else {
                        return Err(DocumentBatchError::SourceMissing(source));
                    }
                }
            };
            positions.insert(entry.id, index);
            planned.push(plan);
        }

        // Nothing below can fail, so the batch is stored whole.
        let mut next_event_id = self.documents.next_event_id.lock().await;
        let mut relations = self.access.relations.lock().await;
        let created_at = Utc::now();
        let mut summaries = Vec::with_capacity(entries.len());
        for (entry, plan) in entries.iter().zip(planned) {
            // The entry's own update is a later edit, as it would be over the
            // WebSocket; a clone's synthetic event is part of its creation.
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
                    }
                })
                .collect::<Vec<_>>();
            let source_props =
                collect_live_source_props(&documents, Some((entry.id, &plan.properties)));
            let batch_automations = plan
                .automations
                .into_iter()
                .map(|scheduled| {
                    let poll_deadlines = merge_poll_deadlines(
                        None,
                        &scheduled.poll_deadlines,
                        &source_props,
                        updated_at,
                    );
                    (
                        scheduled.id,
                        MemoryAutomation::new(
                            actor_id,
                            scheduled.definition,
                            scheduled.every_minutes,
                            scheduled.plugin_triggers,
                            scheduled.plugin_trigger_subscriptions,
                            poll_deadlines,
                            updated_at,
                        ),
                    )
                })
                .collect();
            documents.insert(
                entry.id,
                MemoryDocument {
                    snapshot: plan.state,
                    snapshot_event_id: events.last().map_or(0, |event| event.id),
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
                    uploaded_blob: entry.uploaded_blob.clone(),
                },
            );
            refresh_memory_poll_deadlines_for_source(
                &mut documents,
                entry.id,
                Some(&plan.properties),
                updated_at,
            );
            // Match PostgreSQL's `documents_remove_access_relations` trigger: a
            // previously hard-deleted document id recreated later starts with
            // no stale access relations from its prior life (`FR-BLOB-033`).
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

/// Every document whose parent chain reaches `id`, breadth-first so cycles and
/// self-parenting cannot loop forever.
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
