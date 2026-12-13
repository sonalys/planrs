//! Persistence port and DTOs for documents, CRDT updates, mentions, and
//! scheduled automation projections.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, OnceLock},
};

use chrono::{DateTime, Utc};
use planrs_automation::{AutomationTrace, ConcurrencyPolicy};
use serde_json::Value;

use super::{DocumentId, RepositoryResult, UserId};
use crate::crdt::{AutomationRun, CrdtDocument, CrdtError, SectionType, SetSection};

/// One emitted plugin trigger event dispatched to a document automation
/// (`FR-AUTO-277`, `FR-AUTO-280`, `DR-0095`).
#[derive(Debug, Clone, Copy)]
pub struct PluginTriggerInvocation<'a> {
    pub installation_id: &'a str,
    pub trigger: &'a str,
    pub inputs_json: &'a str,
    pub payload: &'a Value,
}

#[async_trait::async_trait]
pub trait DocumentRepository: Sync + Send {
    async fn create_document(&self, properties: &Value) -> RepositoryResult<DocumentSummary> {
        self.create_document_with_id(DocumentId::new(), properties)
            .await
    }
    /// Create a document under an id the caller chose. A client that created
    /// the document while offline replays the creation with the id it has
    /// been using since. Fails when the id is already taken.
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<DocumentSummary>;
    /// Copy a document's CRDT state under a new id without changing who
    /// authored it. The clone's first stored event belongs to the source's
    /// author, who stays the author after the source's log is compacted, so
    /// `created by` and `updated by` stay with the original author instead of
    /// the cloning user. `properties` override placement fields; listing
    /// fields come from the source summary.
    async fn clone_document(
        &self,
        source: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        self.clone_document_with_id(source, DocumentId::new(), properties)
            .await
    }
    /// `clone_document` under an id the caller chose.
    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>>;
    async fn load_document(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>>;
    /// `load_documents` for readers that hold part of some documents:
    /// `known` maps a document to the reader's encoded state vector, and
    /// such a document may be answered with only what that vector lacks
    /// ([`LoadedDocument::is_since`]). A whole state is always a valid
    /// answer, which the default gives (`FR-COLLAB-023`).
    async fn load_documents_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, Vec<u8>>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let _ = known;
        self.load_documents(ids).await
    }
    /// `load_document` for several documents at once, keyed by id; a
    /// document that does not exist has no entry. A document that exists
    /// but cannot be read, such as one whose stored state does not decode,
    /// has the error `load_document` gives for it, so it fails alone and the
    /// others are still served (`FR-WS-015`). The outer error is a failure
    /// of the read as a whole. The default loads one at a time; SQL
    /// repositories should override it so a batch of subscriptions reads
    /// storage a fixed number of times (`NFR-WS-005`).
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
    /// The summaries of the documents of `ids` that exist, in no particular
    /// order. The default reads one at a time; SQL repositories should
    /// override it with one query (`NFR-WS-005`).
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
    /// The summaries of the documents of `ids` that exist together with every
    /// ancestor reachable via `properties->>'parent'` within at most
    /// `max_depth` parent hops, in no particular order. SQL repositories
    /// override this with one bounded `WITH RECURSIVE` query.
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
    /// Applies a client's update to the document and appends what it added
    /// to the log; `None` when the document does not exist. An update that
    /// adds nothing is stored nowhere and answered with the newest event
    /// (`FR-COLLAB-020`). One that builds on changes the document lacks fails
    /// with [`super::RepositoryError::MissingPredecessors`], storing nothing
    /// (`FR-COLLAB-021`).
    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>>;
    /// Makes `command` on the document and appends what it changed to the
    /// log, as [`Self::append_update`] does for a client's update; `None`
    /// when the document does not exist. The stored update holds only this
    /// edit (`NFR-RELIABILITY-015`), and the edits made on one copy the
    /// repository holds in memory share one CRDT client
    /// (`NFR-RELIABILITY-018`). A command that changes nothing is stored
    /// nowhere and answered with the newest event. One the document refuses
    /// fails with [`super::RepositoryError::InvalidCommand`], storing nothing.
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
    /// Who created and who last edited a document; `None` when it does not
    /// exist. The author is whoever wrote its first update, at the time the
    /// document was created, and does not change when the update log is
    /// compacted.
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
    /// The documents not in trash that tag `member` (`FR-COLLAB-031`), most
    /// recently tagged first, each with when it tagged them; `before` is the
    /// `(mentioned_at, id)` of the last one of the previous page. Who may
    /// read them is the caller's to check.
    async fn list_documents_mentioning(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentMention>>;
    /// The documents not in trash where `member` has an active comment
    /// (`FR-COLLAB-089`), most recently commented first, each with when it
    /// registered them; `before` is the `(commented_at, id)` of the last one
    /// of the previous page. Who may read them is the caller's to check.
    async fn list_documents_commented_by(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentComment>>;
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    async fn delete_document(&self, id: DocumentId, actor_id: UserId) -> RepositoryResult<bool> {
        Ok(!self
            .delete_document_returning_ids(id, actor_id)
            .await?
            .is_empty())
    }
    /// Soft-deletes `id` and its live descendants in one statement and returns
    /// every affected document id (empty when `id` did not exist or was already
    /// in the trash).
    async fn delete_document_returning_ids(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<Vec<DocumentId>>;
    async fn restore_document(&self, id: DocumentId) -> RepositoryResult<Option<DocumentSummary>> {
        Ok(self
            .restore_document_returning_ids(id)
            .await?
            .map(|(summary, _)| summary))
    }
    /// Restores `id` and every descendant trashed in the same cascade,
    /// returning the restored root summary and all affected document ids.
    async fn restore_document_returning_ids(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<(DocumentSummary, Vec<DocumentId>)>>;
    /// All documents whose `parent` chain leads to `id`, including trashed
    /// descendants. Used to notify live subscriptions when a subtree moves or
    /// changes placement.
    async fn list_descendant_ids(&self, id: DocumentId) -> RepositoryResult<Vec<DocumentId>>;
    /// Blob documents whose `referrers` array includes any id in `referrers`.
    /// Used to revalidate live blob subscriptions when a referring document
    /// moves or changes trash state (`FR-ACCESS-006`).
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
    /// Hard-deletes every document trashed before `before`, together with
    /// its descendants that are in the trash themselves and their access
    /// relations. A live descendant is kept.
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    /// The `path` of every blob document: the blob store keys still in use
    /// (`FR-BLOB-030`).
    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>>;
    /// Appends `referrer` to the `referrers` of the blob document `blob`, as
    /// one step. Returns `false`, changing nothing, when `blob` is not a
    /// blob document, already names `referrer`, or names `limit` referrers
    /// (`FR-BLOB-015`).
    async fn add_blob_referrer(
        &self,
        blob: DocumentId,
        referrer: DocumentId,
        limit: usize,
    ) -> RepositoryResult<bool>;
    /// Hard-deletes, with their access relations, the blob documents created
    /// before `before` none of whose referrers exists any more; a trashed
    /// referrer still exists. The blob documents that stay lose the
    /// referrers that no longer exist. Returns how many were deleted
    /// (`FR-BLOB-031`, `FR-BLOB-016`).
    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    /// Merges `stored` into the properties of the pending blob document `id`
    /// (`state: "pending"`), as one step, and indexes the stored upload under
    /// `owner_id` (`FR-BLOB-018`, `FR-BLOB-053`). Returns `false`, changing
    /// nothing, when `id` is not a pending blob document.
    async fn fill_pending_blob(
        &self,
        id: DocumentId,
        owner_id: UserId,
        stored: &Value,
    ) -> RepositoryResult<bool>;
    /// Lists stored blobs explicitly uploaded by `query.owner_id`, newest
    /// first (`created_at DESC, id DESC`), optionally filtered by kind and
    /// case-insensitive substring tokens with keyset pagination
    /// (`FR-BLOB-050`–`054`, `NFR-BLOB-003`).
    async fn list_uploaded_blobs(
        &self,
        query: &UploadedBlobsQuery,
    ) -> RepositoryResult<Vec<UploadedBlobSummary>>;
    /// Hard-deletes, with their access relations, the pending blob documents
    /// created before `before`, whose bytes never arrived. Returns how many
    /// were deleted (`FR-BLOB-032`).
    async fn purge_pending_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    /// Claims at most `limit` scheduled automations due at `now`, of
    /// documents not in trash, earliest first, and in the same transaction
    /// moves each one's next run to its schedule's first time after the
    /// later of its due time and `now`
    /// ([`crate::services::planning::next_scheduled_run`]): a claim made
    /// meanwhile, by this server or another, does not return it again, and a
    /// schedule missed for many times is claimed once (`FR-AUTO-021`,
    /// `FR-AUTO-023`, `FR-AUTO-024`, DR-0064).
    async fn claim_due_automations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>>;
    /// Claims at most `limit` unfired poll deadlines due at or before `now`
    /// (`deadline_at <= now`) on live documents, atomically marking
    /// `fired_deadline_at = deadline_at` so two servers never fire the same
    /// deadline twice (`DR-0102`, `FR-AUTO-306`, `FR-AUTO-024`).
    async fn claim_due_poll_deadlines(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DuePollDeadline>>;
    /// Reads again, at `now`, the schedules the server could not turn into
    /// a next run (`schedule_error`), for when this version reads what an
    /// older one could not (a time zone its tz database did not know); a
    /// date that had passed stays as it was. Returns how many now run
    /// (`FR-AUTO-069`, DR-0064).
    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64>;
    /// Runs the document's automation `automation_id` because its schedule
    /// came due, as `actor_id`, and appends what it wrote to the log as
    /// [`Self::apply_command`] appends a command: the server's own edit,
    /// stored as one update, or none when it wrote nothing (`FR-AUTO-020`).
    /// `None` when the document does not exist. One the document cannot run
    /// (removed, disabled, or without a schedule) fails with
    /// [`super::RepositoryError::InvalidCommand`], storing nothing. Who may
    /// write the document is the caller's to check. No plugin call is
    /// answered: [`Self::run_scheduled_automation_with`] with none, by the
    /// catalog set last ([`planrs_automation::plugins::catalog`]).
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
    /// [`Self::run_scheduled_automation`], its plugin calls typed by
    /// `plugins.catalog` and answered from `plugins.answers` (DR-0073): a
    /// run that reaches a call it has no answer for
    /// stores nothing and reports the call
    /// ([`AutomationResult::NeedsCall`](crate::crdt::AutomationResult::NeedsCall)).
    /// The document is not held once it returns: the caller makes the call
    /// and runs it again with the answer (`FR-AUTO-135`).
    async fn run_scheduled_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>>;
    /// Runs the document's automation `automation_id` because a plugin
    /// background activity emitted `event`, as `actor_id`, appending what it
    /// wrote to the log (`FR-AUTO-277`).
    async fn run_plugin_triggered_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        event: PluginTriggerInvocation<'_>,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>>;
    /// Runs the document's automation `automation_id` because poll block
    /// `block_id`'s deadline expired at `deadline_iso`, as `actor_id`,
    /// appending what it wrote to the log (`DR-0102`, `FR-AUTO-306`).
    #[allow(clippy::too_many_arguments)]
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
    ) -> RepositoryResult<Option<ScheduledRun>>;
    /// Returns at most `limit` enabled automations of live (non-trashed)
    /// documents subscribed to `(installation_id, trigger, inputs_json)`,
    /// ordered deterministically (`FR-AUTO-277`, `FR-AUTO-280`, `DR-0095`).
    async fn list_plugin_triggered_automations(
        &self,
        installation_id: &str,
        trigger: &str,
        inputs_json: &str,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>>;
    /// Returns the deduplicated active trigger subscriptions across live
    /// (non-trashed) documents for the plugin installation `installation_id`
    /// (`FR-PLUGIN-099`, `FR-AUTO-280`, `DR-0095`).
    async fn list_plugin_trigger_subscriptions(
        &self,
        installation_id: &str,
    ) -> RepositoryResult<Vec<planrs_plugins::TriggerSubscription>>;
    /// Records an automation execution trace into the document's CRDT trace
    /// ledger (`map:automation-traces`) under the server's CRDT client as
    /// `actor_id` (`DR-0096`, `FR-AUTO-287`). Used for authorized server runs
    /// that fail outside `run_*_automation_with` (for example `PLUGINS_OFF`,
    /// `PAGE_CHANGED`, `MAX_PLUGIN_CALLS`, or caught panics). Returns `None`
    /// when the document does not exist, and `UpdateOutcome::Unchanged` when
    /// `automation_id` is no longer present on the document (`FR-AUTO-285`).
    async fn record_automation_trace(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        trace: &AutomationTrace,
    ) -> RepositoryResult<Option<UpdateOutcome>>;
    /// Records what the server's run of a scheduled automation at `at` came
    /// to; nothing when the document no longer schedules it
    /// (`FR-AUTO-022`, `FR-AUTO-025`).
    async fn record_automation_run(
        &self,
        id: DocumentId,
        automation_id: &str,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()>;
    /// The scheduled automations of a document the server runs, in
    /// ascending order of id, with how their runs went (`FR-AUTO-025`). Who
    /// may read them is the caller's to check.
    async fn list_document_automations(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Vec<AutomationSchedule>>;
}

/// One `#Poll.deadline` trigger projected from an enabled automation and its
/// page's poll block (`DR-0102`, `FR-AUTO-306`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectedPollDeadline {
    pub block_id: String,
    /// Resolved UTC expiry instant when known directly from the page itself
    /// (static `deadline` or same-page `deadlineRef`); `None` when closed,
    /// unconfigured, invalid, or awaiting cross-page resolution.
    pub deadline_at: Option<DateTime<Utc>>,
    /// Referenced document id when the open poll uses `poll.deadlineRef`.
    pub source_document_id: Option<DocumentId>,
    /// Dot-separated property path inside `source_document_id` when using
    /// `poll.deadlineRef`.
    pub source_property: Option<String>,
    /// Whether the poll is currently manually closed (`poll.closed == true`).
    pub closed: bool,
}

/// A poll-deadline trigger claimed due on the server (`DR-0102`, `FR-AUTO-306`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DuePollDeadline {
    pub due: DueAutomation,
    pub block_id: String,
    pub deadline_at: DateTime<Utc>,
    pub source_document_id: Option<DocumentId>,
    pub source_property: Option<String>,
}

/// Unfired poll-deadline candidate attached to an [`AutomationSchedule`],
/// withheld from `next_run_at` when the requester lacks read access to
/// `source_document_id` (`DR-0102`, `FR-AUTO-307`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PollDeadlineCandidate {
    pub deadline_at: DateTime<Utc>,
    pub source_document_id: Option<DocumentId>,
}

/// A server-run automation of a document, as the server projects it from the
/// document's register (`FR-AUTO-021`, `FR-AUTO-277`, `FR-AUTO-306`): an
/// enabled automation that can run and has a schedule, plugin trigger, or
/// poll-deadline trigger.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledAutomation {
    pub id: String,
    /// Its definition as the register stores it.
    pub definition: Value,
    /// Its shortest interval, when one of its schedules is an interval
    /// (DR-0064).
    pub every_minutes: Option<u32>,
    /// The `"<installation_id>.<trigger>"` plugin triggers it subscribes to (`FR-AUTO-277`, `DR-0095`).
    pub plugin_triggers: Vec<String>,
    /// Canonical encoded [`planrs_automation::plugins::PluginTriggerSubscriptionKey`]
    /// entries for exact per-input routing and `background.subscriptions()`
    /// (`FR-PLUGIN-099`, `FR-AUTO-280`).
    pub plugin_trigger_subscriptions: Vec<String>,
    /// Projected `#Poll.deadline` triggers on this automation (`DR-0102`, `FR-AUTO-306`).
    pub poll_deadlines: Vec<ProjectedPollDeadline>,
}

/// When a scheduled automation runs next, or why the server cannot run it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NextRun {
    /// `None` when no schedule has a time left, or one cannot be read.
    pub at: Option<DateTime<Utc>>,
    /// What keeps the server from running it, such as a time zone it does
    /// not know (`FR-AUTO-069`).
    pub error: Option<String>,
}

/// A scheduled automation a claim found due (`FR-AUTO-020`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DueAutomation {
    pub document_id: DocumentId,
    pub automation_id: String,
    /// The member whose update last changed it: the run writes with their
    /// access.
    pub author_id: UserId,
    /// Its name, for a run that fails before it starts.
    pub name: String,
    /// How overlapping executions of this automation coordinate (`FR-AUTO-274`).
    pub concurrency: ConcurrencyPolicy,
}

/// What the server's run of a scheduled automation stored and came to.
#[derive(Clone, Debug)]
pub struct ScheduledRun {
    /// The update it stored, or the newest event when it wrote nothing.
    pub outcome: UpdateOutcome,
    pub run: AutomationRun,
}

/// A scheduled automation the server runs, and how its last run went
/// (`FR-AUTO-025`).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct AutomationSchedule {
    /// The automation's id.
    pub automation: String,
    /// Its shortest interval, when it has one (DR-0064).
    pub every_minutes: Option<u32>,
    /// `None` when no schedule has a time left (`FR-AUTO-066`), or the
    /// server cannot run it.
    pub next_run_at: Option<DateTime<Utc>>,
    /// Why the server cannot run it, such as a time zone it does not know
    /// (`FR-AUTO-069`).
    pub schedule_error: Option<String>,
    /// When the server learnt it: its intervals count from it
    /// (`FR-AUTO-068`); `None` for one learnt before this was kept.
    pub anchor_at: Option<DateTime<Utc>>,
    /// When the server last ran it; `None` before the first run.
    pub last_run_at: Option<DateTime<Utc>>,
    /// What that run came to, as [`AutomationRun`] reports it.
    pub last_result: Option<Value>,
    /// The `"<installation_id>.<trigger>"` plugin triggers it subscribes to (`FR-AUTO-277`, `DR-0095`).
    pub plugin_triggers: Vec<String>,
    /// Active unfired poll-deadline candidates used by the controller to fold
    /// readable deadlines into `next_run_at` without leaking cross-page dates
    /// (`DR-0102`, `FR-AUTO-307`).
    #[serde(skip)]
    pub poll_deadlines: Vec<PollDeadlineCandidate>,
}

pub use planrs_api::BlobKindFilter;

/// One stored blob uploaded by a member (`FR-BLOB-050`).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct UploadedBlobSummary {
    pub id: DocumentId,
    pub name: Option<String>,
    pub media_type: String,
    pub size: u64,
    pub sha256: String,
    pub created_at: DateTime<Utc>,
}

/// Indexed query parameters for listing a member's uploaded blobs
/// (`FR-BLOB-050`–`052`, `NFR-BLOB-003`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedBlobsQuery {
    pub owner_id: UserId,
    pub kind: BlobKindFilter,
    /// Normalized lowercased search tokens; every token must match `name` or
    /// `media_type` as a literal substring.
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

/// A document that tags a member, and when the update that registered the
/// member was stored (`FR-COLLAB-031`).
pub struct DocumentMention {
    pub document: DocumentSummary,
    pub mentioned_at: DateTime<Utc>,
}

/// A document where a member has an active comment, and when the update that
/// registered the member was stored (`FR-COLLAB-089`).
pub struct DocumentComment {
    pub document: DocumentSummary,
    pub commented_at: DateTime<Utc>,
}

/// Who writes under each CRDT client id of a document: the member who
/// first wrote under it, or `None` for the server's own edits
/// (`FR-COLLAB-024`).
pub type ClientOwners = HashMap<u64, Option<UserId>>;

/// The largest encoded state a document may have (`FR-COLLAB-022`): what the
/// server can still send a subscriber as one update.
pub const MAX_DOCUMENT_STATE_BYTES: usize = 256 * 1024 * 1024;

/// A document as the repository holds it: its encoded state, encoded once
/// and shared by every read until the document changes, and the newest
/// event it holds. The document itself is built from the
/// state only when something reads it (`NFR-RELIABILITY-019`).
pub struct LoadedDocument {
    state: Arc<[u8]>,
    document: OnceLock<CrdtDocument>,
    pub last_event_id: i64,
    /// `state` holds only what a reader's state vector lacked
    /// (`FR-COLLAB-023`): an update to apply to what the reader holds, not
    /// a document.
    since: bool,
    /// The page the repository's copy was declared (DR-0068 (l)), so the
    /// document built from `state` reads its properties as that copy does.
    page: Option<String>,
}

impl LoadedDocument {
    /// The document whose encoded state is `state`, declared the page
    /// `page` when its copy was. `state` must be the state of a document
    /// the repository holds, valid already: it is not validated again.
    pub(crate) fn new(state: Arc<[u8]>, last_event_id: i64, page: Option<&str>) -> Self {
        Self {
            state,
            document: OnceLock::new(),
            last_event_id,
            since: false,
            page: page.map(str::to_owned),
        }
    }

    /// What the document holds beyond a reader's state vector, as an
    /// update for that reader (`FR-COLLAB-023`).
    pub(crate) fn since(update: Vec<u8>, last_event_id: i64) -> Self {
        Self {
            state: update.into(),
            document: OnceLock::new(),
            last_event_id,
            since: true,
            page: None,
        }
    }

    /// The document built from `state`, declared as its copy was.
    fn rebuilt(&self) -> CrdtDocument {
        let mut document = CrdtDocument::rebuild(&self.state);
        if let Some(page) = &self.page
            && let Err(error) = document.declare_page(page)
        {
            tracing::error!(%error, "could not declare a loaded page");
        }
        document
    }

    /// Whether [`Self::state`] is only what a reader's state vector lacked.
    pub fn is_since(&self) -> bool {
        self.since
    }

    /// `document`, built already, and its encoded state.
    #[cfg(test)]
    pub(crate) fn from_document(document: CrdtDocument, last_event_id: i64) -> Self {
        Self {
            state: document.encode_state().into(),
            page: document.declared_page().map(str::to_owned),
            document: OnceLock::from(document),
            last_event_id,
            since: false,
        }
    }

    /// The document's encoded state, as a subscriber receives it.
    pub fn state(&self) -> &[u8] {
        &self.state
    }

    /// The document, built from [`Self::state`] the first time it is read.
    pub fn document(&self) -> &CrdtDocument {
        debug_assert!(!self.since, "a partial state is not a document");
        self.document.get_or_init(|| self.rebuilt())
    }

    /// The document, to change as a copy of its own: the repository's
    /// state does not move with it.
    pub fn into_document(self) -> CrdtDocument {
        let mut loaded = self;
        loaded.document.take().unwrap_or_else(|| loaded.rebuilt())
    }
}

/// An edit the server makes to a document itself, on behalf of a client's
/// WebSocket command.
#[derive(Clone, Debug)]
pub enum DocumentCommand {
    DefineShape {
        name: String,
        sections: BTreeMap<String, SectionType>,
    },
    SetSection(SetSection),
}

impl DocumentCommand {
    /// Makes the command on `document`.
    pub(crate) fn edit(&self, document: &mut CrdtDocument) -> Result<(), CrdtError> {
        match self {
            Self::DefineShape { name, sections } => document
                .define_shape(name.clone(), sections.clone())
                .map(drop),
            Self::SetSection(operation) => document.set_section(operation),
        }
    }
}

#[derive(Clone, Debug)]
pub struct DocumentUpdate {
    pub id: i64,
    pub actor_id: UserId,
    pub created_at: DateTime<Utc>,
    pub update: Vec<u8>,
    pub section_changes: Vec<DocumentSectionChange>,
}

/// What [`DocumentRepository::append_update`] did with an update.
#[derive(Clone, Debug)]
pub enum UpdateOutcome {
    /// The update added to the document; this event holds what it added.
    Stored(DocumentUpdate),
    /// The document already held everything the update carries, so nothing
    /// was stored (`FR-COLLAB-020`). `last_event_id` is the document's
    /// newest event.
    Unchanged { last_event_id: i64 },
}

impl UpdateOutcome {
    /// The event that holds the update: the stored one, or the newest event
    /// of a document that already held it.
    pub fn event_id(&self) -> i64 {
        match self {
            Self::Stored(event) => event.id,
            Self::Unchanged { last_event_id } => *last_event_id,
        }
    }

    /// The stored event, if the update added anything.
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

    /// A page's state holding `Status` by id and `title` by name.
    fn page_state() -> Arc<[u8]> {
        let mut device = CrdtDocument::new();
        device.set_property("title", &json!("Plan")).unwrap();
        device.declare_page(PAGE).unwrap();
        device
            .create_property(PAGE, "Status", &json!("Open"), 10)
            .unwrap();
        device.encode_state().into()
    }

    // FR-PROP-094 (DR-0068 6a-3b): a document a reader builds from a loaded
    // state is declared as the repository's copy was, whether read in place
    // or taken as a copy of its own; one whose copy was not declared reads
    // its properties by stored key.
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
}
