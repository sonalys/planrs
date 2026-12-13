//! [`PgDocumentStore`] and [`DocumentRepository`] on PostgreSQL.

use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgPool, QueryBuilder, postgres::PgRow, types::Json};
use uuid::Uuid;

use super::{
    PostgresRepository, allow_long_statements, column, document_insert_error,
    rows::{
        TailUpdate, client_owners_json, document_summary_from_row, every_minutes_from_row,
        optional_user_id_from_row, stored_document, tail_update_from_row, user_id_from_row,
    },
};
use crate::{
    adapters::document_cache::{
        Append, Appended, DocumentStore, StoredDocument, WriteBack, WroteBack,
    },
    crdt::CrdtDocument,
    ports::repository::{
        AutomationSchedule, BlobKindFilter, DocumentActivity, DocumentCommand, DocumentComment,
        DocumentId, DocumentMention, DocumentRepository, DocumentSummary, DocumentUpdate,
        DueAutomation, DuePollDeadline, LoadedDocument, NextRun, PollDeadlineCandidate,
        RepositoryError, RepositoryResult, ScheduledAutomation, ScheduledRun, UpdateOutcome,
        UploadedBlobSummary, UploadedBlobsQuery, UserDocumentActivity, UserId,
    },
    services::planning::{
        clone_properties, commented_members, learnt_schedule, next_scheduled_run, reread_schedule,
        tagged_members, whole_milliseconds,
    },
};

/// Members' ids as PostgreSQL binds a `uuid[]`.
fn member_uuids(members: &[UserId]) -> Vec<Uuid> {
    members.iter().map(UserId::as_uuid).collect()
}

/// Escapes `LIKE` metacharacters (`\`, `%`, `_`) with PostgreSQL's default
/// backslash escape so `search_text LIKE $pattern` uses the native `~~`
/// operator and matches `gin_trgm_ops` (`FR-BLOB-052`, `NFR-BLOB-003`).
fn escape_like_pattern(token: &str) -> String {
    let mut pattern = String::with_capacity(token.len() + 2);
    pattern.push('%');
    for character in token.chars() {
        if matches!(character, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('%');
    pattern
}

fn uploaded_blob_from_row(row: &PgRow) -> RepositoryResult<UploadedBlobSummary> {
    let name = column::<String>(row, "name")?;
    let size = column::<i64>(row, "size")?;
    Ok(UploadedBlobSummary {
        id: DocumentId::from(column::<Uuid>(row, "document_id")?),
        name: (!name.is_empty()).then_some(name),
        media_type: column(row, "media_type")?,
        size: u64::try_from(size).unwrap_or(0),
        sha256: column(row, "sha256")?,
        created_at: column(row, "created_at")?,
    })
}

/// A scheduled automation as `APPEND_UPDATE` reads it from `$9`, learnt at
/// `now`: its next run and the anchor its intervals count from (DR-0064).
fn scheduled_automation_json(automation: &ScheduledAutomation, now: DateTime<Utc>) -> Value {
    let next = learnt_schedule(&automation.definition, now);
    serde_json::json!({
        "id": automation.id,
        "definition": automation.definition,
        "every_minutes": automation.every_minutes,
        "next_run_at": next.at,
        "schedule_error": next.error,
        "anchor_at": now,
        "plugin_triggers": automation.plugin_triggers,
        "plugin_trigger_subscriptions": automation.plugin_trigger_subscriptions,
    })
}

/// The listing projection an update stores: the CRDT properties (`$5`) with
/// the structural keys of the row's `properties` (`$row`) on top, or the
/// row's properties unchanged when the CRDT properties do not project.
/// Structural keys change only through `update_document_properties`
/// (`FR-DOC-001`).
macro_rules! projected_properties {
    ($row:literal) => {
        concat!(
            "COALESCE($5::jsonb || jsonb_strip_nulls(jsonb_build_object(",
            "'content_type', ",
            $row,
            "->'content_type', 'folder', ",
            $row,
            "->'folder', 'parent', ",
            $row,
            "->'parent')), ",
            $row,
            ")"
        )
    };
}

/// One cached update, in one statement and one commit (DR-0050): the event,
/// the editor's activity, and, only when one of them changes, the row's
/// `state_current`, author, listing projection, and modification time.
///
/// `live` takes the row's `KEY SHARE` lock before anything else, as the
/// event's foreign key would, so a write-back holding `FOR UPDATE` is
/// waited for. It must come before the insert draws the event's id: a
/// write-back reads every event above the stored snapshot once it holds the
/// row, and an id drawn before the lock could commit below a snapshot stored
/// meanwhile and be skipped for good. A plain `INSERT`, which locks only in
/// its foreign-key check after drawing the id, must not append to a
/// document that may be cached. A locking read returns the row as that write-back committed
/// it, so `live.state_current` is never older than the write-back that set
/// it; a condition on the statement's own snapshot of the row could be, and
/// would leave the row current behind this event.
///
/// The clients the change claims (`$7`, `FR-COLLAB-024`) are merged under
/// the ones the row records, read as the row is locked for the update: a
/// client another server process claimed meanwhile stays its first
/// owner's.
///
/// When the change touched the register of the members the document tags,
/// `$8` is every member it tags now (`FR-COLLAB-031`): the members it no
/// longer tags are deleted, and the new ones recorded with the event's
/// time; a member still tagged keeps when it was first. A null `$8` leaves
/// the members as they are.
///
/// When the change touched the document's automations, `$9` is every
/// scheduled automation it holds now, as `[{id, definition,
/// every_minutes, next_run_at, schedule_error, anchor_at}]` (`FR-AUTO-021`,
/// DR-0064):
/// the ones it no longer schedules are deleted; one new or whose definition
/// changed is the actor's and runs when its schedule says, counted from the
/// change; one whose definition is as it was keeps its author, its next run,
/// and its last result. A null `$9` leaves them.
///
/// When the change touched the register of the members with an active comment
/// on the document, `$10` is every member it records now (`FR-COLLAB-089`):
/// the members no longer registered are deleted, and the new ones recorded
/// with the event's time; a member still registered keeps when they were
/// first. A null `$10` leaves the members as they are.
const APPEND_UPDATE: &str = concat!(
    "WITH live AS ( \
         SELECT id, state_current, author_id IS NULL AS unauthored FROM documents \
         WHERE id = $1 AND created_at = $6 AND deleted_at IS NULL \
           AND NOT EXISTS ( \
               SELECT 1 FROM document_updates WHERE document_id = $1 AND id > $4 \
           ) \
         FOR KEY SHARE \
     ), \
     event AS ( \
         INSERT INTO document_updates (document_id, actor_id, update_data) \
         SELECT id, $2, $3 FROM live \
         RETURNING id, created_at \
     ), \
     activity AS ( \
         INSERT INTO user_document_activity \
             (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
         SELECT $2, $1, id, created_at, 1 FROM event \
         ON CONFLICT (actor_id, document_id) DO UPDATE SET \
             last_event_id = GREATEST(user_document_activity.last_event_id, EXCLUDED.last_event_id), \
             last_activity_at = GREATEST(user_document_activity.last_activity_at, EXCLUDED.last_activity_at), \
             activity_count = user_document_activity.activity_count + 1 \
     ), \
     untagged AS ( \
         DELETE FROM document_mentions \
         WHERE document_id = $1 AND $8::uuid[] IS NOT NULL \
           AND user_id <> ALL ($8::uuid[]) AND EXISTS (SELECT 1 FROM event) \
     ), \
     tagged AS ( \
         INSERT INTO document_mentions (document_id, user_id, mentioned_at) \
         SELECT $1, member, event.created_at FROM event, unnest($8::uuid[]) AS member \
         ON CONFLICT (document_id, user_id) DO NOTHING \
     ), \
     uncommented AS ( \
         DELETE FROM document_comments \
         WHERE document_id = $1 AND $10::uuid[] IS NOT NULL \
           AND user_id <> ALL ($10::uuid[]) AND EXISTS (SELECT 1 FROM event) \
     ), \
     commented AS ( \
         INSERT INTO document_comments (document_id, user_id, commented_at) \
         SELECT $1, member, event.created_at FROM event, unnest($10::uuid[]) AS member \
         ON CONFLICT (document_id, user_id) DO NOTHING \
     ), \
     unscheduled AS ( \
         DELETE FROM document_automations \
         WHERE document_id = $1 AND $9::jsonb IS NOT NULL AND EXISTS (SELECT 1 FROM event) \
           AND automation_id NOT IN ( \
               SELECT entry->>'id' FROM jsonb_array_elements($9::jsonb) AS entry \
           ) \
     ), \
     scheduled AS ( \
         INSERT INTO document_automations \
             (document_id, automation_id, author_id, definition, every_minutes, next_run_at, \
              schedule_error, anchor_at, plugin_triggers, plugin_trigger_subscriptions) \
         SELECT $1, entry->>'id', $2, entry->'definition', \
                (entry->>'every_minutes')::integer, \
                (entry->>'next_run_at')::timestamptz, entry->>'schedule_error', \
                (entry->>'anchor_at')::timestamptz, \
                COALESCE(ARRAY(SELECT jsonb_array_elements_text(entry->'plugin_triggers')), '{}'::text[]), \
                COALESCE(ARRAY(SELECT jsonb_array_elements_text(entry->'plugin_trigger_subscriptions')), '{}'::text[]) \
         FROM event, jsonb_array_elements($9::jsonb) AS entry \
         ON CONFLICT (document_id, automation_id) DO UPDATE SET \
             author_id = CASE WHEN document_automations.definition IS DISTINCT FROM EXCLUDED.definition THEN EXCLUDED.author_id ELSE document_automations.author_id END, \
             definition = EXCLUDED.definition, \
             every_minutes = CASE WHEN document_automations.definition IS DISTINCT FROM EXCLUDED.definition THEN EXCLUDED.every_minutes ELSE document_automations.every_minutes END, \
             next_run_at = CASE WHEN document_automations.definition IS DISTINCT FROM EXCLUDED.definition THEN EXCLUDED.next_run_at ELSE document_automations.next_run_at END, \
             schedule_error = CASE WHEN document_automations.definition IS DISTINCT FROM EXCLUDED.definition THEN EXCLUDED.schedule_error ELSE document_automations.schedule_error END, \
             anchor_at = CASE WHEN document_automations.definition IS DISTINCT FROM EXCLUDED.definition THEN EXCLUDED.anchor_at ELSE document_automations.anchor_at END, \
             plugin_triggers = EXCLUDED.plugin_triggers, \
             plugin_trigger_subscriptions = EXCLUDED.plugin_trigger_subscriptions \
         WHERE document_automations.definition IS DISTINCT FROM EXCLUDED.definition \
            OR document_automations.plugin_triggers IS DISTINCT FROM EXCLUDED.plugin_triggers \
            OR document_automations.plugin_trigger_subscriptions IS DISTINCT FROM EXCLUDED.plugin_trigger_subscriptions \
     ), \
     row_update AS ( \
         UPDATE documents SET state_current = false, \
             author_id = COALESCE(documents.author_id, $2), \
             updated_at = now(), \
             crdt_clients = COALESCE($7::jsonb, '{}'::jsonb) || documents.crdt_clients, \
             properties = ",
    projected_properties!("documents.properties"),
    " FROM live \
         WHERE documents.id = live.id AND EXISTS (SELECT 1 FROM event) \
           AND (live.state_current OR live.unauthored OR $7::jsonb IS NOT NULL \
                OR documents.properties IS DISTINCT FROM ",
    projected_properties!("documents.properties"),
    ") \
     ) \
     SELECT id, created_at FROM event"
);

/// Synchronizes `document_automation_poll_deadlines` for `document_id` inside
/// an open transaction (`DR-0102`, `FR-AUTO-306`).
pub(super) async fn sync_poll_deadlines(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    automations: &[ScheduledAutomation],
    now: DateTime<Utc>,
) -> RepositoryResult<()> {
    let mut source_ids: Vec<Uuid> = Vec::new();
    for auto in automations {
        for dl in &auto.poll_deadlines {
            if !dl.closed
                && dl.deadline_at.is_none()
                && let Some(src) = dl.source_document_id
            {
                let uuid = src.as_uuid();
                if !source_ids.contains(&uuid) {
                    source_ids.push(uuid);
                }
            }
        }
    }
    let mut source_props: HashMap<DocumentId, Value> = HashMap::new();
    if !source_ids.is_empty() {
        let rows = sqlx::query(
            "SELECT id, properties FROM documents \
             WHERE id = ANY($1) AND deleted_at IS NULL \
             ORDER BY id \
             FOR SHARE",
        )
        .bind(&source_ids)
        .fetch_all(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read poll deadline source documents",
        ))?;
        for row in &rows {
            let doc_id = DocumentId::from(column::<Uuid>(row, "id")?);
            let props = column::<Json<Value>>(row, "properties")?.0;
            source_props.insert(doc_id, props);
        }
    }
    let mut auto_ids: Vec<String> = Vec::new();
    let mut block_ids: Vec<String> = Vec::new();
    let mut deadlines: Vec<Option<DateTime<Utc>>> = Vec::new();
    let mut src_docs: Vec<Option<Uuid>> = Vec::new();
    let mut src_props: Vec<Option<String>> = Vec::new();
    for auto in automations {
        for dl in &auto.poll_deadlines {
            let resolved = if dl.closed {
                None
            } else if let Some(at) = dl.deadline_at {
                Some(at)
            } else if let (Some(src), Some(prop)) =
                (dl.source_document_id, dl.source_property.as_deref())
            {
                source_props.get(&src).and_then(|props| {
                    planrs_automation::resolve_poll_deadline_from_properties(
                        props.as_object()?,
                        prop,
                    )
                    .and_then(DateTime::from_timestamp_millis)
                })
            } else {
                None
            };
            auto_ids.push(auto.id.clone());
            block_ids.push(dl.block_id.clone());
            deadlines.push(resolved);
            src_docs.push(if dl.closed {
                None
            } else {
                dl.source_document_id.map(|id| id.as_uuid())
            });
            src_props.push(if dl.closed {
                None
            } else {
                dl.source_property.clone()
            });
        }
    }
    sqlx::query(
        "DELETE FROM document_automation_poll_deadlines target \
         WHERE target.document_id = $1 \
           AND NOT EXISTS ( \
               SELECT 1 FROM unnest($2::text[], $3::text[]) AS keep(automation_id, block_id) \
               WHERE keep.automation_id = target.automation_id \
                 AND keep.block_id = target.block_id \
           )",
    )
    .bind(document_id.as_uuid())
    .bind(&auto_ids)
    .bind(&block_ids)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to remove stale poll deadline projections",
    ))?;
    if auto_ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO document_automation_poll_deadlines \
             (document_id, automation_id, block_id, deadline_at, source_document_id, \
              source_property, fired_deadline_at) \
         SELECT $1, entry.automation_id, entry.block_id, entry.deadline_at, \
                entry.source_document_id, entry.source_property, \
                CASE WHEN entry.deadline_at IS NOT NULL AND entry.deadline_at <= $7 \
                     THEN entry.deadline_at ELSE NULL END \
         FROM unnest($2::text[], $3::text[], $4::timestamptz[], $5::uuid[], $6::text[]) \
              AS entry(automation_id, block_id, deadline_at, source_document_id, source_property) \
         ON CONFLICT (document_id, automation_id, block_id) DO UPDATE SET \
             deadline_at = EXCLUDED.deadline_at, \
             source_document_id = EXCLUDED.source_document_id, \
             source_property = EXCLUDED.source_property, \
             fired_deadline_at = CASE \
                 WHEN document_automation_poll_deadlines.deadline_at IS NOT DISTINCT FROM EXCLUDED.deadline_at \
                     THEN document_automation_poll_deadlines.fired_deadline_at \
                 WHEN EXCLUDED.deadline_at IS NOT NULL \
                      AND EXCLUDED.deadline_at <= $7 \
                      AND NOT (document_automation_poll_deadlines.deadline_at IS NOT NULL \
                               AND document_automation_poll_deadlines.fired_deadline_at IS NULL) \
                     THEN EXCLUDED.deadline_at \
                 ELSE NULL \
             END",
    )
    .bind(document_id.as_uuid())
    .bind(&auto_ids)
    .bind(&block_ids)
    .bind(&deadlines)
    .bind(&src_docs)
    .bind(&src_props)
    .bind(now)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to upsert poll deadline projections",
    ))?;
    Ok(())
}

/// Re-resolves `document_automation_poll_deadlines` rows referencing
/// `source_document_id` when its properties change, or when it is created,
/// restored, or soft-deleted (`DR-0102`, `FR-AUTO-306`).
pub(super) async fn refresh_poll_deadlines_for_source(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    source_document_id: DocumentId,
    source_props: Option<&Value>,
    now: DateTime<Utc>,
) -> RepositoryResult<()> {
    let Some(props) = source_props else {
        sqlx::query(
            "WITH locked AS ( \
                 SELECT document_id, automation_id, block_id \
                 FROM document_automation_poll_deadlines \
                 WHERE source_document_id = $1 \
                 ORDER BY document_id, automation_id, block_id \
                 FOR UPDATE \
             ) \
             UPDATE document_automation_poll_deadlines target \
             SET deadline_at = NULL, fired_deadline_at = NULL \
             FROM locked \
             WHERE target.document_id = locked.document_id \
               AND target.automation_id = locked.automation_id \
               AND target.block_id = locked.block_id",
        )
        .bind(source_document_id.as_uuid())
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to clear poll deadlines for trashed source document",
        ))?;
        return Ok(());
    };
    let rows = sqlx::query(
        "SELECT document_id, automation_id, block_id, source_property \
         FROM document_automation_poll_deadlines \
         WHERE source_document_id = $1 \
         ORDER BY document_id, automation_id, block_id \
         FOR UPDATE",
    )
    .bind(source_document_id.as_uuid())
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to query poll deadlines referencing source document",
    ))?;
    if rows.is_empty() {
        return Ok(());
    }
    let mut doc_ids = Vec::with_capacity(rows.len());
    let mut auto_ids = Vec::with_capacity(rows.len());
    let mut block_ids = Vec::with_capacity(rows.len());
    let mut deadlines: Vec<Option<DateTime<Utc>>> = Vec::with_capacity(rows.len());
    for row in &rows {
        let prop: Option<String> = column(row, "source_property")?;
        let resolved = prop.as_deref().and_then(|path| {
            planrs_automation::resolve_poll_deadline_from_properties(props.as_object()?, path)
                .and_then(DateTime::from_timestamp_millis)
        });
        doc_ids.push(column::<Uuid>(row, "document_id")?);
        auto_ids.push(column::<String>(row, "automation_id")?);
        block_ids.push(column::<String>(row, "block_id")?);
        deadlines.push(resolved);
    }
    sqlx::query(
        "UPDATE document_automation_poll_deadlines target \
         SET deadline_at = updated.deadline_at, \
             fired_deadline_at = CASE \
                 WHEN target.deadline_at IS NOT DISTINCT FROM updated.deadline_at \
                     THEN target.fired_deadline_at \
                 WHEN updated.deadline_at IS NOT NULL \
                      AND updated.deadline_at <= $5 \
                      AND NOT (target.deadline_at IS NOT NULL \
                               AND target.fired_deadline_at IS NULL) \
                     THEN updated.deadline_at \
                 ELSE NULL \
             END \
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[]) \
              AS updated(document_id, automation_id, block_id, deadline_at) \
         WHERE target.document_id = updated.document_id \
           AND target.automation_id = updated.automation_id \
           AND target.block_id = updated.block_id",
    )
    .bind(&doc_ids)
    .bind(&auto_ids)
    .bind(&block_ids)
    .bind(&deadlines)
    .bind(now)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to refresh poll deadlines for updated source document",
    ))?;
    Ok(())
}

/// Batch version of [`refresh_poll_deadlines_for_source`]: probes the partial
/// `source_document_id` index once for all documents created in a batch
/// (`DR-0102`, `FR-AUTO-306`).
pub(super) async fn refresh_poll_deadlines_for_sources(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    summaries: &[DocumentSummary],
) -> RepositoryResult<()> {
    if summaries.is_empty() {
        return Ok(());
    }
    let source_ids: Vec<Uuid> = summaries.iter().map(|s| s.id.as_uuid()).collect();
    let rows = sqlx::query(
        "SELECT document_id, automation_id, block_id, source_document_id, source_property \
         FROM document_automation_poll_deadlines \
         WHERE source_document_id = ANY($1) \
         ORDER BY document_id, automation_id, block_id \
         FOR UPDATE",
    )
    .bind(&source_ids)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to query poll deadlines referencing batch documents",
    ))?;
    if rows.is_empty() {
        return Ok(());
    }
    let by_source: HashMap<Uuid, &DocumentSummary> =
        summaries.iter().map(|s| (s.id.as_uuid(), s)).collect();
    let mut doc_ids = Vec::with_capacity(rows.len());
    let mut auto_ids = Vec::with_capacity(rows.len());
    let mut block_ids = Vec::with_capacity(rows.len());
    let mut deadlines: Vec<Option<DateTime<Utc>>> = Vec::with_capacity(rows.len());
    let mut nows: Vec<DateTime<Utc>> = Vec::with_capacity(rows.len());
    for row in &rows {
        let src_id: Uuid = column(row, "source_document_id")?;
        let prop: Option<String> = column(row, "source_property")?;
        let Some(summary) = by_source.get(&src_id) else {
            continue;
        };
        let resolved = prop.as_deref().and_then(|path| {
            planrs_automation::resolve_poll_deadline_from_properties(
                summary.properties.as_object()?,
                path,
            )
            .and_then(DateTime::from_timestamp_millis)
        });
        doc_ids.push(column::<Uuid>(row, "document_id")?);
        auto_ids.push(column::<String>(row, "automation_id")?);
        block_ids.push(column::<String>(row, "block_id")?);
        deadlines.push(resolved);
        nows.push(summary.updated_at);
    }
    if doc_ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "UPDATE document_automation_poll_deadlines target \
         SET deadline_at = updated.deadline_at, \
             fired_deadline_at = CASE \
                 WHEN target.deadline_at IS NOT DISTINCT FROM updated.deadline_at \
                     THEN target.fired_deadline_at \
                 WHEN updated.deadline_at IS NOT NULL \
                      AND updated.deadline_at <= updated.now_at \
                      AND NOT (target.deadline_at IS NOT NULL \
                               AND target.fired_deadline_at IS NULL) \
                     THEN updated.deadline_at \
                 ELSE NULL \
             END \
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[], $5::timestamptz[]) \
              AS updated(document_id, automation_id, block_id, deadline_at, now_at) \
         WHERE target.document_id = updated.document_id \
           AND target.automation_id = updated.automation_id \
           AND target.block_id = updated.block_id",
    )
    .bind(&doc_ids)
    .bind(&auto_ids)
    .bind(&block_ids)
    .bind(&deadlines)
    .bind(&nows)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to refresh poll deadlines for batch source documents",
    ))?;
    Ok(())
}

/// The PostgreSQL side of the document cache.
#[derive(Clone)]
pub(super) struct PgDocumentStore {
    pub(super) pool: PgPool,
    /// Whether a load declares a page's document the page it is
    /// ([`crate::crdt::PAGES_BY_ID`], DR-0068 6a-3b).
    pub(super) pages_by_id: bool,
}

async fn load_updates_after<'e, E>(
    executor: E,
    id: DocumentId,
    event_id: i64,
) -> RepositoryResult<Vec<TailUpdate>>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows = sqlx::query(
        "SELECT id, created_at, update_data FROM document_updates \
         WHERE document_id = $1 AND id > $2 ORDER BY id",
    )
    .bind(id.as_uuid())
    .bind(event_id)
    .fetch_all(executor)
    .await
    .map_err(RepositoryError::storage("Failed to load document updates"))?;
    rows.iter().map(tail_update_from_row).collect()
}

#[async_trait::async_trait]
impl DocumentStore for PgDocumentStore {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
        const CONTEXT: &str = "Failed to load document";
        // The row and its tail are read from one snapshot. Read apart, a
        // write-back followed by a compaction could delete tail rows between
        // the two reads, and the state would miss those updates.
        let mut transaction = self
            .pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, state_current, created_at, crdt_clients, \
                    properties->>'content_type' AS content_type \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let tail = if column(&row, "state_current")? {
            Vec::new()
        } else {
            load_updates_after(&mut *transaction, id, column(&row, "snapshot_event_id")?).await?
        };
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        stored_document(&row, id, tail, self.pages_by_id).map(Some)
    }

    /// `load` for several documents in one read-only snapshot: one query for
    /// the rows and one for the tails of those behind their log
    /// (`NFR-WS-005`). A document whose state does not decode has the error
    /// `load` gives for it; the others are still returned.
    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = ids.len())
    )]
    async fn load_many(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<StoredDocument>>> {
        const CONTEXT: &str = "Failed to load documents";
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let uuids: Vec<Uuid> = ids.iter().map(DocumentId::as_uuid).collect();
        // One snapshot for every row and tail, for the reason `load` gives.
        let mut transaction = self
            .pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let rows = sqlx::query(
            "SELECT id, snapshot, snapshot_event_id, state_current, created_at, crdt_clients, \
                    properties->>'content_type' AS content_type \
             FROM documents WHERE id = ANY($1)",
        )
        .bind(&uuids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let mut behind_ids: Vec<Uuid> = Vec::new();
        let mut behind_event_ids: Vec<i64> = Vec::new();
        for row in &rows {
            if !column::<bool>(row, "state_current")? {
                behind_ids.push(column(row, "id")?);
                behind_event_ids.push(column(row, "snapshot_event_id")?);
            }
        }
        let mut tails: HashMap<Uuid, Vec<TailUpdate>> = HashMap::new();
        if !behind_ids.is_empty() {
            let updates = sqlx::query(
                "SELECT event.document_id, event.id, event.created_at, event.update_data \
                 FROM unnest($1::uuid[], $2::bigint[]) AS behind(id, snapshot_event_id) \
                 JOIN document_updates event \
                   ON event.document_id = behind.id AND event.id > behind.snapshot_event_id \
                 ORDER BY event.document_id, event.id",
            )
            .bind(&behind_ids)
            .bind(&behind_event_ids)
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to load document updates"))?;
            for row in &updates {
                tails
                    .entry(column(row, "document_id")?)
                    .or_default()
                    .push(tail_update_from_row(row)?);
            }
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let mut loaded = HashMap::with_capacity(rows.len());
        for row in &rows {
            let id: Uuid = column(row, "id")?;
            let tail = tails.remove(&id).unwrap_or_default();
            let id = DocumentId::from(id);
            loaded.insert(id, stored_document(row, id, tail, self.pages_by_id));
        }
        Ok(loaded)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn append(&self, append: Append<'_>) -> RepositoryResult<Appended> {
        let now = whole_milliseconds(Utc::now());
        let automations_json = append.automations.map(|automations| {
            Json(Value::Array(
                automations
                    .iter()
                    .map(|automation| scheduled_automation_json(automation, now))
                    .collect(),
            ))
        });
        let claims_json = (!append.claims.is_empty()).then(|| {
            Json(client_owners_json(
                append.claims.iter().map(|(client, owner)| (client, owner)),
            ))
        });
        let needs_tx = append.automations.is_some() || append.properties.is_some();
        let row = if needs_tx {
            let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
                "Failed to begin document update transaction",
            ))?;
            let row = sqlx::query(APPEND_UPDATE)
                .bind(append.id.as_uuid())
                .bind(append.actor_id.as_uuid())
                .bind(append.update)
                .bind(append.after_event_id)
                .bind(append.properties.map(Json))
                .bind(append.created_at)
                .bind(&claims_json)
                .bind(append.mentions.map(member_uuids))
                .bind(&automations_json)
                .bind(append.commenters.map(member_uuids))
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to persist document update",
                ))?;
            if let Some(ref row) = row {
                let stored_at: DateTime<Utc> = column(row, "created_at")?;
                if let Some(automations) = append.automations {
                    sync_poll_deadlines(&mut transaction, append.id, automations, stored_at)
                        .await?;
                }
                if let Some(props) = append.properties {
                    refresh_poll_deadlines_for_source(
                        &mut transaction,
                        append.id,
                        Some(&Value::Object(props.clone())),
                        stored_at,
                    )
                    .await?;
                }
                transaction
                    .commit()
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to commit document update transaction",
                    ))?;
            }
            row
        } else {
            sqlx::query(APPEND_UPDATE)
                .bind(append.id.as_uuid())
                .bind(append.actor_id.as_uuid())
                .bind(append.update)
                .bind(append.after_event_id)
                .bind(append.properties.map(Json))
                .bind(append.created_at)
                .bind(&claims_json)
                .bind(append.mentions.map(member_uuids))
                .bind(&automations_json)
                .bind(append.commenters.map(member_uuids))
                .fetch_optional(&self.pool)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to persist document update",
                ))?
        };
        if let Some(row) = row {
            return Ok(Appended::Stored {
                event_id: column(&row, "id")?,
                created_at: column(&row, "created_at")?,
            });
        }
        // Refused: find out why.
        let trashed: Option<bool> = sqlx::query_scalar(
            "SELECT deleted_at IS NOT NULL FROM documents WHERE id = $1 AND created_at = $2",
        )
        .bind(append.id.as_uuid())
        .bind(append.created_at)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to inspect document"))?;
        Ok(match trashed {
            None => Appended::Missing,
            Some(true) => Appended::Trashed,
            Some(false) => Appended::Stale,
        })
    }

    /// Locks the row, then reads and writes in statements of their own.
    /// Every log insert holds the row's `KEY SHARE` lock until it commits,
    /// which `FOR UPDATE` waits for, so the later statements see every event
    /// committed before the lock and none can be added until this commits.
    /// The snapshot stored is the cached state with every event after the
    /// stored snapshot merged in, so it misses none, also one another
    /// process appended that the cache never saw.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
        const CONTEXT: &str = "Failed to write back document state";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Another `created_at` is another document under a reused id.
        let stored_event_id: Option<i64> = sqlx::query_scalar(
            "SELECT snapshot_event_id FROM documents \
             WHERE id = $1 AND created_at = $2 FOR UPDATE",
        )
        .bind(write.id.as_uuid())
        .bind(write.created_at)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(stored_event_id) = stored_event_id else {
            return Ok(WroteBack::Gone);
        };
        if stored_event_id != write.snapshot_event_id {
            // Someone else wrote a snapshot the cached state may not hold.
            sqlx::query(
                "UPDATE documents SET updated_at = GREATEST(updated_at, COALESCE($2, updated_at)) \
                 WHERE id = $1",
            )
            .bind(write.id.as_uuid())
            .bind(write.newest_update_at)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
            transaction
                .commit()
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            return Ok(WroteBack::Moved);
        }
        // Every event after the snapshot; the bytes only of those the cached
        // state lacks.
        let events = sqlx::query(
            "SELECT id, CASE WHEN id = ANY($3) THEN NULL ELSE update_data END AS update_data \
             FROM document_updates WHERE document_id = $1 AND id > $2 ORDER BY id",
        )
        .bind(write.id.as_uuid())
        .bind(stored_event_id)
        .bind(write.tail)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let mut event_id = stored_event_id;
        for event in &events {
            event_id = column(event, "id")?;
            if let Some(update) = column::<Option<Vec<u8>>>(event, "update_data")? {
                write
                    .document
                    .merge_stored_update(&update)
                    .map_err(RepositoryError::corrupt(
                        "Stored document update is invalid",
                    ))?;
            }
        }
        let state = write.document.encode_state();
        sqlx::query(
            "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true, \
             updated_at = GREATEST(updated_at, COALESCE($4, updated_at)) \
             WHERE id = $1",
        )
        .bind(write.id.as_uuid())
        .bind(&state)
        .bind(event_id)
        .bind(write.newest_update_at)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(WroteBack::Stored {
            event_id,
            state_bytes: state.len(),
        })
    }
}

#[async_trait::async_trait]
impl DocumentRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<DocumentSummary> {
        let snapshot = CrdtDocument::new().encode_state();
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to begin document creation",
        ))?;
        let row = sqlx::query(
            "INSERT INTO documents (id, snapshot, state_current, properties) \
             VALUES ($1, $2, true, $3) \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(snapshot)
        .bind(Json(properties))
        .fetch_one(&mut *transaction)
        .await
        .map_err(document_insert_error(id, "Failed to create document"))?;
        let summary = document_summary_from_row(&row)?;
        refresh_poll_deadlines_for_source(
            &mut transaction,
            id,
            Some(&summary.properties),
            summary.updated_at,
        )
        .await?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document creation",
            ))?;
        Ok(summary)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let Some(source_summary) = self.get_document_summary(source).await? else {
            return Ok(None);
        };
        let Some(loaded) = self.load_document(source).await? else {
            return Ok(None);
        };
        // FR-AUTO-285: cloned documents start with an empty automation trace ledger.
        let mut cloned_doc = loaded.into_document();
        let mentions = tagged_members(&cloned_doc);
        let commenters = commented_members(&cloned_doc);
        cloned_doc.clear_automation_traces();
        let state = cloned_doc.encode_state();
        let state = state.as_slice();
        // `created by` stays with the source author instead of the cloning
        // user. The author is read from the row: the source's first event
        // may have been compacted away.
        let author_row = sqlx::query("SELECT author_id FROM documents WHERE id = $1")
            .bind(source.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to load the source author"))?;
        let author = author_row
            .as_ref()
            .map(|row| optional_user_id_from_row(row, "author_id"))
            .transpose()?
            .flatten();

        let merged = clone_properties(&source_summary.properties, properties);

        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to begin document clone"))?;
        let row = sqlx::query(
            "INSERT INTO documents (id, snapshot, snapshot_event_id, state_current, properties, author_id) \
             VALUES ($1, $2, 0, true, $3, $4) \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(state)
        .bind(Json(merged))
        .bind(author.map(|id| id.as_uuid()))
        .fetch_one(&mut *transaction)
        .await
        .map_err(document_insert_error(
            id,
            "Failed to create the cloned document",
        ))?;

        if let Some(author) = author {
            // One synthetic event records the copied state as the source
            // author's work, so `updated by` matches `created by` when the
            // clone is created.
            let event_row = sqlx::query(
                "INSERT INTO document_updates (document_id, actor_id, update_data) \
                 VALUES ($1, $2, $3) RETURNING id, created_at",
            )
            .bind(id.as_uuid())
            .bind(author.as_uuid())
            .bind(state)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record the cloned document state",
            ))?;
            let event_id: i64 = column(&event_row, "id")?;
            let created_at: DateTime<Utc> = column(&event_row, "created_at")?;
            sqlx::query("UPDATE documents SET snapshot_event_id = $2 WHERE id = $1")
                .bind(id.as_uuid())
                .bind(event_id)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to point the clone at its state event",
                ))?;
            sqlx::query(
                "INSERT INTO user_document_activity \
                     (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
                 VALUES ($1, $2, $3, $4, 1) \
                 ON CONFLICT (actor_id, document_id) DO UPDATE SET \
                     last_event_id = GREATEST(user_document_activity.last_event_id, EXCLUDED.last_event_id), \
                     last_activity_at = GREATEST(user_document_activity.last_activity_at, EXCLUDED.last_activity_at), \
                     activity_count = user_document_activity.activity_count + 1",
            )
            .bind(author.as_uuid())
            .bind(id.as_uuid())
            .bind(event_id)
            .bind(created_at)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to update the clone author activity"))?;
        }
        // FR-COLLAB-031: a copy tags whom its source tags.
        if !mentions.is_empty() {
            sqlx::query(
                "INSERT INTO document_mentions (document_id, user_id, mentioned_at) \
                 SELECT $1, member, now() FROM unnest($2::uuid[]) AS member",
            )
            .bind(id.as_uuid())
            .bind(member_uuids(&mentions))
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record whom the cloned document tags",
            ))?;
        }
        // FR-COLLAB-089: a copy carries its source's commenter projection.
        if !commenters.is_empty() {
            sqlx::query(
                "INSERT INTO document_comments (document_id, user_id, commented_at) \
                 SELECT $1, member, now() FROM unnest($2::uuid[]) AS member",
            )
            .bind(id.as_uuid())
            .bind(member_uuids(&commenters))
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record who commented on the cloned document",
            ))?;
        }
        // FR-AUTO-021: a copy schedules what its source schedules, each
        // still its author's, as the copy keeps the source's grants; each
        // runs when its schedule says, counted from now (DR-0064).
        let scheduled = sqlx::query(
            "SELECT automation_id, author_id, definition, every_minutes, \
                    plugin_triggers, plugin_trigger_subscriptions \
             FROM document_automations WHERE document_id = $1",
        )
        .bind(source.as_uuid())
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read what the cloned document schedules",
        ))?;
        let now = whole_milliseconds(Utc::now());
        for row in &scheduled {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            let next = learnt_schedule(&definition, now);
            sqlx::query(
                "INSERT INTO document_automations \
                     (document_id, automation_id, author_id, definition, every_minutes, \
                      next_run_at, schedule_error, anchor_at, plugin_triggers, \
                      plugin_trigger_subscriptions) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
            )
            .bind(id.as_uuid())
            .bind(column::<String>(row, "automation_id")?)
            .bind(column::<Uuid>(row, "author_id")?)
            .bind(Json(&definition))
            .bind(column::<Option<i32>>(row, "every_minutes")?)
            .bind(next.at)
            .bind(next.error)
            .bind(now)
            .bind(column::<Vec<String>>(row, "plugin_triggers")?)
            .bind(column::<Vec<String>>(row, "plugin_trigger_subscriptions")?)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record what the cloned document schedules",
            ))?;
        }
        // DR-0102 (`FR-AUTO-306`): copy projected poll deadlines, marking any
        // already-past deadlines as fired so clones do not fire retroactively.
        sqlx::query(
            "INSERT INTO document_automation_poll_deadlines \
                 (document_id, automation_id, block_id, deadline_at, source_document_id, \
                  source_property, fired_deadline_at) \
             SELECT $1, automation_id, block_id, deadline_at, source_document_id, source_property, \
                    CASE WHEN deadline_at IS NOT NULL AND deadline_at <= $3 \
                         THEN deadline_at ELSE NULL END \
             FROM document_automation_poll_deadlines \
             WHERE document_id = $2",
        )
        .bind(id.as_uuid())
        .bind(source.as_uuid())
        .bind(now)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to record cloned poll deadline projections",
        ))?;

        let summary = document_summary_from_row(&row)?;
        refresh_poll_deadlines_for_source(&mut transaction, id, Some(&summary.properties), now)
            .await?;

        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the document clone",
            ))?;
        Ok(Some(summary))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let filter = if properties.is_empty() {
            None
        } else {
            Some(Json(Value::Object(
                properties
                    .iter()
                    .map(|(key, value)| (key.clone(), Value::String(value.clone())))
                    .collect(),
            )))
        };
        let rows = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties FROM documents \
             WHERE ($1::uuid IS NULL OR id < $1) \
               AND ($2::jsonb IS NULL OR properties @> $2::jsonb) \
               AND (($4::boolean AND deleted_at IS NOT NULL) \
                    OR (NOT $4::boolean AND deleted_at IS NULL)) \
             ORDER BY id DESC LIMIT $3",
        )
        .bind(before.map(|id| id.as_uuid()))
        .bind(filter)
        .bind(limit)
        .bind(trashed)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list documents"))?;

        Ok(rows
            .into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect::<RepositoryResult<Vec<_>>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn load_document(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>> {
        self.documents.load(id).await
    }

    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = ids.len())
    )]
    async fn load_documents(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        self.documents.load_many(ids).await
    }

    async fn load_documents_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, Vec<u8>>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        // A state vector that does not decode is answered the whole state.
        let known = known
            .iter()
            .filter_map(|(id, bytes)| Some((*id, crate::crdt::decode_state_vector(bytes)?)))
            .collect();
        self.documents.load_many_since(ids, &known).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load document summary"))?;
        row.map(|row| document_summary_from_row(&row)).transpose()
    }

    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = ids.len())
    )]
    async fn get_document_summaries(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let uuids: Vec<Uuid> = ids.iter().map(DocumentId::as_uuid).collect();
        let rows = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = ANY($1)",
        )
        .bind(&uuids)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load document summaries",
        ))?;
        rows.iter().map(document_summary_from_row).collect()
    }

    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = ids.len())
    )]
    async fn get_document_summaries_with_ancestors(
        &self,
        ids: &[DocumentId],
        max_depth: usize,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let uuids: Vec<Uuid> = ids.iter().map(DocumentId::as_uuid).collect();
        let max_depth = i32::try_from(max_depth).unwrap_or(i32::MAX);
        let rows = sqlx::query(
            "WITH RECURSIVE chain(id, parent_text, depth) AS ( \
                 SELECT id, properties->>'parent', 0 \
                 FROM documents \
                 WHERE id = ANY($1) \
                 UNION \
                 SELECT parent.id, parent.properties->>'parent', chain.depth + 1 \
                 FROM chain \
                 JOIN documents parent \
                   ON parent.id = CASE \
                       WHEN chain.parent_text ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                       THEN chain.parent_text::uuid \
                   END \
                 WHERE chain.depth < $2 \
             ) \
             SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties \
             FROM documents d \
             WHERE d.id IN (SELECT id FROM chain)",
        )
        .bind(&uuids)
        .bind(max_depth)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load document ancestor summaries",
        ))?;
        rows.iter().map(document_summary_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.documents.append_update(id, actor_id, update).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn apply_command(
        &self,
        id: DocumentId,
        actor_id: UserId,
        command: DocumentCommand,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.documents.apply_command(id, actor_id, &command).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentUpdate>>> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1)")
                .bind(id.as_uuid())
                .fetch_one(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to check document"))?;
        if !exists {
            return Ok(None);
        }
        let rows = sqlx::query(
            "SELECT id, actor_id, created_at, update_data FROM document_updates \
             WHERE document_id = $1 AND ($2::bigint IS NULL OR id < $2) \
             ORDER BY id DESC LIMIT $3",
        )
        .bind(id.as_uuid())
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list document updates"))?;

        Ok(Some(
            rows.into_iter()
                .map(|row| -> RepositoryResult<DocumentUpdate> {
                    Ok(DocumentUpdate {
                        id: column(&row, "id")?,
                        actor_id: user_id_from_row(&row, "actor_id")?,
                        created_at: column(&row, "created_at")?,
                        update: column(&row, "update_data")?,
                        section_changes: Vec::new(),
                    })
                })
                .collect::<RepositoryResult<Vec<_>>>()?,
        ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentActivity>> {
        // The author lives on the row, set when the first event is stored:
        // compaction deletes the oldest events, so the log cannot say who
        // wrote first. It always keeps the newest event, which names the last
        // editor.
        let row = sqlx::query(
            "SELECT document.author_id, \
                    CASE WHEN document.author_id IS NOT NULL \
                         THEN document.created_at END AS author_at, \
                    last_event.actor_id AS last_editor_id, \
                    last_event.created_at AS last_editor_at \
             FROM documents document \
             LEFT JOIN LATERAL ( \
                 SELECT actor_id, created_at FROM document_updates \
                 WHERE document_id = document.id ORDER BY id DESC LIMIT 1 \
             ) AS last_event ON true \
             WHERE document.id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load document activity"))?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(DocumentActivity {
            author_id: optional_user_id_from_row(&row, "author_id")?,
            author_at: column(&row, "author_at")?,
            last_editor_id: optional_user_id_from_row(&row, "last_editor_id")?,
            last_editor_at: column(&row, "last_editor_at")?,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Vec<UserDocumentActivity>> {
        // One row per (member, document) is maintained by `append_update`, so
        // the profile only scans summary rows. The cursor is the document's
        // `last_event_id`; applying it here (not to individual updates) keeps
        // pages stable. Filtering to workspace pages happens before the limit,
        // so table rows and checklist items can neither consume a page nor
        // hide later pages.
        let rows = sqlx::query(
            "SELECT ua.last_event_id, ua.last_activity_at, ua.activity_count, \
                    d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, \
                    d.properties \
             FROM user_document_activity ua \
             JOIN documents d ON d.id = ua.document_id \
                 AND d.deleted_at IS NULL \
                 AND d.properties->>'content_type' = 'page' \
                 AND d.properties ? 'folder' \
             WHERE ua.actor_id = $1 \
               AND ua.last_event_id < COALESCE($2::bigint, 9223372036854775807) \
             ORDER BY ua.last_event_id DESC \
             LIMIT $3",
        )
        .bind(actor_id.as_uuid())
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list member activity"))?;

        Ok(rows
            .into_iter()
            .map(|row| -> RepositoryResult<UserDocumentActivity> {
                Ok(UserDocumentActivity {
                    document: document_summary_from_row(&row)?,
                    last_activity_at: column(&row, "last_activity_at")?,
                    activity_count: column(&row, "activity_count")?,
                    last_event_id: column(&row, "last_event_id")?,
                })
            })
            .collect::<RepositoryResult<Vec<_>>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let (before_created_at, before_id) = match before {
            Some((created_at, id)) => (Some(created_at), Some(id.as_uuid())),
            None => (None, None),
        };
        let rows = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents \
             WHERE author_id = $1 \
               AND ($2::timestamptz IS NULL \
                    OR (created_at, id) < ($2::timestamptz, $3::uuid)) \
               AND deleted_at IS NULL \
               AND properties->>'content_type' = 'page' \
               AND properties ? 'folder' \
             ORDER BY created_at DESC, id DESC LIMIT $4",
        )
        .bind(actor_id.as_uuid())
        .bind(before_created_at)
        .bind(before_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list documents created by member",
        ))?;

        Ok(rows
            .into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect::<RepositoryResult<Vec<_>>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents_mentioning(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentMention>> {
        let (before_mentioned_at, before_id) = match before {
            Some((mentioned_at, id)) => (Some(mentioned_at), Some(id.as_uuid())),
            None => (None, None),
        };
        let rows = sqlx::query(
            "SELECT document.id, document.created_at, document.updated_at, document.deleted_at, \
                    document.deleted_by, document.properties, mention.mentioned_at \
             FROM document_mentions mention \
             JOIN documents document ON document.id = mention.document_id \
             WHERE mention.user_id = $1 \
               AND ($2::timestamptz IS NULL \
                    OR (mention.mentioned_at, mention.document_id) < ($2::timestamptz, $3::uuid)) \
               AND document.deleted_at IS NULL \
             ORDER BY mention.mentioned_at DESC, mention.document_id DESC LIMIT $4",
        )
        .bind(member.as_uuid())
        .bind(before_mentioned_at)
        .bind(before_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list documents that tag a member",
        ))?;

        rows.iter()
            .map(|row| {
                Ok(DocumentMention {
                    document: document_summary_from_row(row)?,
                    mentioned_at: column(row, "mentioned_at")?,
                })
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents_commented_by(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentComment>> {
        let (before_commented_at, before_id) = match before {
            Some((commented_at, id)) => (Some(commented_at), Some(id.as_uuid())),
            None => (None, None),
        };
        let rows = sqlx::query(
            "SELECT document.id, document.created_at, document.updated_at, document.deleted_at, \
                    document.deleted_by, document.properties, comment.commented_at \
             FROM document_comments comment \
             JOIN documents document ON document.id = comment.document_id \
             WHERE comment.user_id = $1 \
               AND ($2::timestamptz IS NULL \
                    OR (comment.commented_at, comment.document_id) < ($2::timestamptz, $3::uuid)) \
               AND document.deleted_at IS NULL \
             ORDER BY comment.commented_at DESC, comment.document_id DESC LIMIT $4",
        )
        .bind(member.as_uuid())
        .bind(before_commented_at)
        .bind(before_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list documents where a member has commented",
        ))?;

        rows.iter()
            .map(|row| {
                Ok(DocumentComment {
                    document: document_summary_from_row(row)?,
                    commented_at: column(row, "commented_at")?,
                })
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start document property update",
        ))?;
        let row = sqlx::query(
            "UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
             WHERE id = $1 AND deleted_at IS NULL \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(Json(properties))
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to update document properties",
        ))?;
        let summary = row.map(|row| document_summary_from_row(&row)).transpose()?;
        if let Some(ref summary) = summary {
            refresh_poll_deadlines_for_source(
                &mut transaction,
                id,
                Some(&summary.properties),
                summary.updated_at,
            )
            .await?;
            transaction
                .commit()
                .await
                .map_err(RepositoryError::storage(
                    "Failed to commit document property update",
                ))?;
        }
        // DR-0068 6a-3b: a cached copy was declared from the content type
        // it was loaded with; one that changed makes the next use load the
        // document again and declare it from its row as it is now.
        if properties.get("content_type").is_some() {
            self.documents.discard([id]);
        }

        Ok(summary)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_document_returning_ids(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<Vec<DocumentId>> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start document deletion",
        ))?;
        let exists = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM documents WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock document"))?;
        if exists.is_none() {
            return Ok(Vec::new());
        }
        // Child rows and checklist pages inherit the page's access. Trash the
        // whole subtree in one statement so every row shares the same
        // `deleted_at`; restore uses that timestamp to revive exactly the
        // documents that were trashed together. Descendants already in the
        // trash keep their own deletion time.
        let affected = sqlx::query_scalar::<_, Uuid>(
            "WITH RECURSIVE subtree AS ( \
                 SELECT id FROM documents WHERE id = $1 \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             UPDATE documents SET deleted_at = now(), deleted_by = $2, updated_at = now() \
             WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NULL \
             RETURNING id",
        )
        .bind(id.as_uuid())
        .bind(actor_id.as_uuid())
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to move document subtree to trash",
        ))?;
        if !affected.is_empty() {
            sqlx::query(
                "WITH locked AS ( \
                     SELECT document_id, automation_id, block_id \
                     FROM document_automation_poll_deadlines \
                     WHERE source_document_id = ANY($1) \
                     ORDER BY document_id, automation_id, block_id \
                     FOR UPDATE \
                 ) \
                 UPDATE document_automation_poll_deadlines target \
                 SET deadline_at = NULL, fired_deadline_at = NULL \
                 FROM locked \
                 WHERE target.document_id = locked.document_id \
                   AND target.automation_id = locked.automation_id \
                   AND target.block_id = locked.block_id",
            )
            .bind(&affected)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to clear poll deadlines referencing trashed documents",
            ))?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document deletion",
            ))?;
        Ok(affected.into_iter().map(DocumentId::from).collect())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn restore_document_returning_ids(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<(DocumentSummary, Vec<DocumentId>)>> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start document restore"))?;
        let deleted_at = sqlx::query_scalar::<_, DateTime<Utc>>(
            "SELECT deleted_at FROM documents WHERE id = $1 AND deleted_at IS NOT NULL FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock document"))?;
        let Some(deleted_at) = deleted_at else {
            return Ok(None);
        };
        // Only descendants that were trashed in the same cascade carry this
        // exact timestamp. Items trashed separately stay in the trash.
        let rows = sqlx::query(
            "WITH RECURSIVE subtree AS ( \
                 SELECT id FROM documents WHERE id = $1 \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             UPDATE documents SET deleted_at = NULL, deleted_by = NULL, updated_at = now() \
             WHERE id IN (SELECT id FROM subtree) AND deleted_at = $2 \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(deleted_at)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to restore document subtree",
        ))?;
        let mut root = None;
        let mut summaries = Vec::with_capacity(rows.len());
        let mut affected = Vec::with_capacity(rows.len());
        let mut affected_uuids = Vec::with_capacity(rows.len());
        let restored_now = whole_milliseconds(Utc::now());
        for row in &rows {
            let summary = document_summary_from_row(row)?;
            affected.push(summary.id);
            affected_uuids.push(summary.id.as_uuid());
            if summary.id == id {
                root = Some(summary.clone());
            }
            summaries.push(summary);
        }
        // Refresh polls referencing any restored document in a single batched query,
        // then suppress retroactive fires for past deadlines owned by restored documents
        // (`DR-0102`, `FR-AUTO-066`, `FR-AUTO-306`).
        refresh_poll_deadlines_for_sources(&mut transaction, &summaries).await?;
        if !affected_uuids.is_empty() {
            sqlx::query(
                "WITH locked AS ( \
                     SELECT document_id, automation_id, block_id \
                     FROM document_automation_poll_deadlines \
                     WHERE document_id = ANY($1) \
                       AND deadline_at IS NOT NULL \
                       AND deadline_at <= $2 \
                       AND fired_deadline_at IS NULL \
                     ORDER BY document_id, automation_id, block_id \
                     FOR UPDATE \
                 ) \
                 UPDATE document_automation_poll_deadlines target \
                 SET fired_deadline_at = target.deadline_at \
                 FROM locked \
                 WHERE target.document_id = locked.document_id \
                   AND target.automation_id = locked.automation_id \
                   AND target.block_id = locked.block_id",
            )
            .bind(&affected_uuids)
            .bind(restored_now)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to suppress past poll deadlines for restored documents",
            ))?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document restore",
            ))?;
        Ok(root.map(|summary| (summary, affected)))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_descendant_ids(&self, id: DocumentId) -> RepositoryResult<Vec<DocumentId>> {
        let rows = sqlx::query(
            "WITH RECURSIVE subtree AS ( \
                 SELECT id FROM documents WHERE properties->>'parent' = $1 \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             SELECT id FROM subtree",
        )
        .bind(id.to_string())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list document descendants",
        ))?;
        rows.iter()
            .map(|row| Ok(DocumentId::from(column::<Uuid>(row, "id")?)))
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_referencing_blob_ids(
        &self,
        referrers: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentId>> {
        if referrers.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<String> = referrers.iter().map(ToString::to_string).collect();
        let rows = sqlx::query_scalar::<_, Uuid>(
            "SELECT DISTINCT blob.id \
             FROM unnest($1::text[]) AS target(id) \
             CROSS JOIN LATERAL ( \
                 SELECT id FROM documents \
                 WHERE properties @> jsonb_build_object( \
                     'content_type', $2::text, \
                     'referrers', jsonb_build_array(target.id) \
                 ) \
             ) AS blob",
        )
        .bind(&ids)
        .bind(crate::auth::BLOB_CONTENT_TYPE)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list referencing blob documents",
        ))?;
        Ok(rows.into_iter().map(DocumentId::from).collect())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64> {
        // Yrs garbage-collects deleted CRDT blocks when a transaction commits
        // (`skip_gc` is false by default), so `documents.snapshot` is already
        // compacted. This only bounds the app-level update log used for recent
        // history and diagnostics.
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start update compaction",
        ))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to start update compaction",
            ))?;
        let result = sqlx::query(
            "WITH compactable AS ( \
                 SELECT u.id, row_number() OVER ( \
                     PARTITION BY u.document_id ORDER BY u.id DESC \
                 ) AS rn \
                 FROM document_updates u \
                 JOIN documents d ON d.id = u.document_id \
                 WHERE u.created_at < $1 \
                   AND d.state_current \
                   AND u.id <= d.snapshot_event_id \
             ) \
             DELETE FROM document_updates \
             WHERE id IN (SELECT id FROM compactable WHERE rn > $2)",
        )
        .bind(before)
        .bind(keep_per_document.max(0))
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to compact document updates",
        ))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit update compaction",
            ))?;
        Ok(result.rows_affected())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        // Purge every expired trashed document with the descendants that are
        // in the trash themselves, and remove the access relations that point
        // at those documents in the same statement. Relations live in a
        // separate table keyed by text, so there is no foreign key to cascade
        // this for us. A live descendant (restored on its own, or moved under
        // a trashed parent) stays, and so does everything the walk would only
        // reach through it.
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
        // The `documents_remove_access_relations` AFTER DELETE trigger removes
        // access_relations rows for every deleted document, so no duplicate CTE
        // delete is needed here.
        let purged = sqlx::query(
            "WITH RECURSIVE roots AS ( \
                     SELECT id FROM documents \
                     WHERE deleted_at IS NOT NULL AND deleted_at < $1 \
                 ), \
                 subtree AS ( \
                     SELECT id FROM roots \
                     UNION \
                     SELECT child.id FROM documents child \
                     JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
                     WHERE child.deleted_at IS NOT NULL \
                 ) \
                 DELETE FROM documents document \
                 USING subtree \
                 WHERE document.id = subtree.id \
                 RETURNING document.id",
        )
        .bind(before)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to purge trash"))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit trash purge"))?;
        self.discard_purged(&purged)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>> {
        // Containment is served by the properties GIN index.
        let rows = sqlx::query(
            "SELECT properties->>'path' AS path FROM documents \
             WHERE properties @> $1::jsonb AND properties->>'path' IS NOT NULL",
        )
        .bind(Json(
            serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE }),
        ))
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list blob paths"))?;
        rows.iter()
            .map(|row| column::<String>(row, "path"))
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn add_blob_referrer(
        &self,
        blob: DocumentId,
        referrer: DocumentId,
        limit: usize,
    ) -> RepositoryResult<bool> {
        // One statement: a concurrent request for the same blob waits for the
        // row and then re-checks the conditions, so a referrer is never added
        // twice and the limit holds.
        let result = sqlx::query(
            "UPDATE documents \
             SET properties = jsonb_set( \
                 properties, '{referrers}', \
                 COALESCE(properties->'referrers', '[]'::jsonb) || to_jsonb($2::text)) \
             WHERE id = $1 \
               AND properties @> $3::jsonb \
               AND jsonb_typeof(COALESCE(properties->'referrers', '[]'::jsonb)) = 'array' \
               AND NOT COALESCE(properties->'referrers', '[]'::jsonb) ? $2::text \
               AND jsonb_array_length(COALESCE(properties->'referrers', '[]'::jsonb)) < $4",
        )
        .bind(blob.as_uuid())
        .bind(referrer.to_string())
        .bind(Json(
            serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE }),
        ))
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to add a blob referrer"))?;
        Ok(result.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn fill_pending_blob(
        &self,
        id: DocumentId,
        owner_id: UserId,
        stored: &Value,
    ) -> RepositoryResult<bool> {
        // One atomic statement: of two uploads into the same pending document,
        // the second finds it stored and changes nothing, while the winning
        // upload indexes the blob in `uploaded_blobs` (`FR-BLOB-018`,
        // `FR-BLOB-053`).
        let updated: i64 = sqlx::query_scalar(
            "WITH updated AS ( \
                 UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
                 WHERE id = $1 AND properties @> $3::jsonb \
                 RETURNING id, created_at, properties \
             ), \
             indexed AS ( \
                 INSERT INTO uploaded_blobs \
                     (document_id, owner_id, name, media_type, size, sha256, created_at) \
                 SELECT updated.id, \
                        $4, \
                        COALESCE(updated.properties->>'name', ''), \
                        COALESCE(updated.properties->>'media_type', 'application/octet-stream'), \
                        COALESCE(NULLIF(updated.properties->>'size', '')::bigint, 0), \
                        COALESCE(updated.properties->>'sha256', ''), \
                        updated.created_at \
                 FROM updated \
                 ON CONFLICT (document_id) DO NOTHING \
             ) \
             SELECT count(*)::bigint FROM updated",
        )
        .bind(id.as_uuid())
        .bind(Json(stored))
        .bind(Json(serde_json::json!({
            "content_type": crate::auth::BLOB_CONTENT_TYPE,
            "state": crate::auth::BLOB_PENDING,
        })))
        .bind(owner_id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to store a pending blob"))?;
        Ok(updated > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_uploaded_blobs(
        &self,
        query: &UploadedBlobsQuery,
    ) -> RepositoryResult<Vec<UploadedBlobSummary>> {
        if query.limit <= 0 {
            return Ok(Vec::new());
        }
        // Uses `uploaded_blobs_owner_recent_idx` / `uploaded_blobs_owner_images_recent_idx`
        // (covering index-only scans for unfiltered pages) and `uploaded_blobs_search_trgm_idx`
        // (`public.gin_trgm_ops`) for multi-token substring search (`FR-BLOB-050`–052,
        // `NFR-BLOB-003`).
        let mut builder = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT document_id, name, media_type, size, sha256, created_at \
             FROM uploaded_blobs \
             WHERE owner_id = ",
        );
        builder.push_bind(query.owner_id.as_uuid());
        if query.kind == BlobKindFilter::Image {
            builder.push(" AND is_image");
        }
        for token in &query.search_tokens {
            builder.push(" AND search_text LIKE ");
            builder.push_bind(escape_like_pattern(token));
        }
        if let Some((before_created_at, before_id)) = query.before {
            builder.push(" AND (created_at, document_id) < (");
            builder.push_bind(before_created_at);
            builder.push(", ");
            builder.push_bind(before_id.as_uuid());
            builder.push(")");
        }
        builder.push(" ORDER BY created_at DESC, document_id DESC LIMIT ");
        builder.push_bind(query.limit);
        let rows = builder
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to list uploaded blobs"))?;
        rows.iter().map(uploaded_blob_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_pending_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        // The delete trigger removes the access relations.
        let purged = sqlx::query(
            "DELETE FROM documents WHERE properties @> $2::jsonb AND created_at < $1 \
             RETURNING id",
        )
        .bind(before)
        .bind(Json(serde_json::json!({
            "content_type": crate::auth::BLOB_CONTENT_TYPE,
            "state": crate::auth::BLOB_PENDING,
        })))
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete stale pending blob documents",
        ))?;
        self.discard_purged(&purged)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        // A referrer that is not a UUID names no document. The `CASE` keeps
        // the cast from ever seeing one, and lets the primary key serve the
        // lookup. The delete trigger removes the access relations.
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start the blob document purge",
        ))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to start the blob document purge",
            ))?;
        // Lock only candidate blob rows (unreferenced past the grace window or
        // holding a stale referrer), skipping any row currently locked by an
        // in-flight upload or reference addition (`SKIP LOCKED`), so healthy
        // blobs are never blocked. The statements below run with fresh
        // read-committed snapshots after the locks are held, so they re-verify
        // every referrer committed before the lock.
        let blob_filter = serde_json::json!({ "content_type": crate::auth::BLOB_CONTENT_TYPE });
        let candidates = sqlx::query_scalar::<_, Uuid>(
            "SELECT blob.id \
             FROM documents blob \
             WHERE blob.properties @> $2::jsonb \
               AND ( \
                   (blob.created_at < $1 \
                    AND NOT EXISTS ( \
                        SELECT 1 \
                        FROM jsonb_array_elements_text( \
                            CASE WHEN jsonb_typeof(blob.properties->'referrers') = 'array' \
                                 THEN blob.properties->'referrers' \
                                 ELSE '[]'::jsonb END) AS referrer(id) \
                        JOIN documents document ON document.id = CASE \
                            WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                            THEN referrer.id::uuid END \
                    )) \
                   OR (jsonb_typeof(blob.properties->'referrers') = 'array' \
                       AND EXISTS ( \
                           SELECT 1 \
                           FROM jsonb_array_elements_text(blob.properties->'referrers') AS referrer(id) \
                           WHERE NOT EXISTS ( \
                               SELECT 1 FROM documents document WHERE document.id = CASE \
                                   WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                                   THEN referrer.id::uuid END \
                           ) \
                       )) \
               ) \
             ORDER BY blob.id \
             FOR UPDATE SKIP LOCKED",
        )
        .bind(before)
        .bind(Json(&blob_filter))
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock candidate blob documents"))?;
        if candidates.is_empty() {
            transaction
                .commit()
                .await
                .map_err(RepositoryError::storage(
                    "Failed to commit the blob document purge",
                ))?;
            return Ok(0);
        }
        let purged = sqlx::query(
            "DELETE FROM documents blob \
             WHERE blob.id = ANY($3) \
               AND blob.properties @> $2::jsonb \
               AND blob.created_at < $1 \
               AND NOT EXISTS ( \
                   SELECT 1 \
                   FROM jsonb_array_elements_text( \
                       CASE WHEN jsonb_typeof(blob.properties->'referrers') = 'array' \
                            THEN blob.properties->'referrers' \
                            ELSE '[]'::jsonb END) AS referrer(id) \
                   JOIN documents document ON document.id = CASE \
                       WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                       THEN referrer.id::uuid END \
               ) \
             RETURNING blob.id",
        )
        .bind(before)
        .bind(Json(&blob_filter))
        .bind(&candidates)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete unreferenced blob documents",
        ))?;
        // The blobs that stay forget referrers that are gone, so ids of
        // purged documents neither count towards the referrer limit nor cost
        // a lookup in every access check (`FR-BLOB-016`, `FR-BLOB-031`).
        sqlx::query(
            "UPDATE documents blob \
             SET properties = jsonb_set(blob.properties, '{referrers}', COALESCE(( \
                 SELECT jsonb_agg(referrer.id ORDER BY referrer.position) \
                 FROM jsonb_array_elements_text(blob.properties->'referrers') \
                      WITH ORDINALITY AS referrer(id, position) \
                 JOIN documents document ON document.id = CASE \
                     WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                     THEN referrer.id::uuid END \
             ), '[]'::jsonb)) \
             WHERE blob.id = ANY($2) \
               AND blob.properties @> $1::jsonb \
               AND jsonb_typeof(blob.properties->'referrers') = 'array' \
               AND EXISTS ( \
                   SELECT 1 \
                   FROM jsonb_array_elements_text(blob.properties->'referrers') AS referrer(id) \
                   WHERE NOT EXISTS ( \
                       SELECT 1 FROM documents document WHERE document.id = CASE \
                           WHEN referrer.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' \
                           THEN referrer.id::uuid END \
                   ) \
               )",
        )
        .bind(Json(&blob_filter))
        .bind(&candidates)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to remove gone referrers from blob documents",
        ))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the blob document purge",
            ))?;
        self.discard_purged(&purged)
    }

    /// One transaction: the rows are locked as they are picked, skipping
    /// any another claim holds, and moved on to their next run (computed in
    /// Rust, DR-0064) in one statement before the lock is let go, so a row is
    /// claimed once until its next run comes due (`FR-AUTO-024`). A row
    /// that cannot be read is left out, so it holds up no other.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn claim_due_automations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        let rows = sqlx::query(
            "SELECT automation.document_id, automation.automation_id, automation.author_id, \
                    automation.definition, automation.next_run_at, automation.anchor_at, \
                    COALESCE(btrim(automation.definition->>'name'), '') AS name \
             FROM document_automations automation \
             JOIN documents document ON document.id = automation.document_id \
             WHERE automation.next_run_at <= $1 AND document.deleted_at IS NULL \
             ORDER BY automation.next_run_at, automation.document_id, automation.automation_id \
             LIMIT $2 \
             FOR UPDATE OF automation SKIP LOCKED",
        )
        .bind(now)
        .bind(limit)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let read = |row: &PgRow| -> RepositoryResult<(DueAutomation, NextRun)> {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            // FR-AUTO-023, FR-AUTO-068: from the time it was due; a missed
            // time is run once; intervals keep their anchor.
            let next = next_scheduled_run(
                &definition,
                column(row, "anchor_at")?,
                Some(column(row, "next_run_at")?),
                now,
            );
            Ok((
                DueAutomation {
                    document_id: DocumentId::from(column::<Uuid>(row, "document_id")?),
                    automation_id: column(row, "automation_id")?,
                    author_id: user_id_from_row(row, "author_id")?,
                    name: column(row, "name")?,
                    concurrency: planrs_automation::read_concurrency(&definition),
                },
                next,
            ))
        };
        let mut due = Vec::with_capacity(rows.len());
        let (mut documents, mut ids, mut nexts, mut errors) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for row in &rows {
            match read(row) {
                Ok((claimed, next)) => {
                    documents.push(claimed.document_id.as_uuid());
                    ids.push(claimed.automation_id.clone());
                    nexts.push(next.at);
                    errors.push(next.error);
                    due.push(claimed);
                }
                Err(error) => tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Skipped a scheduled automation that could not be read"
                ),
            }
        }
        sqlx::query(
            "UPDATE document_automations automation \
             SET next_run_at = claimed.next_run_at, schedule_error = claimed.schedule_error \
             FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::text[]) \
                  AS claimed(document_id, automation_id, next_run_at, schedule_error) \
             WHERE automation.document_id = claimed.document_id \
               AND automation.automation_id = claimed.automation_id",
        )
        .bind(&documents)
        .bind(&ids)
        .bind(&nexts)
        .bind(&errors)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        Ok(due)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn claim_due_poll_deadlines(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DuePollDeadline>> {
        let rows = sqlx::query(
            "WITH due AS ( \
                 SELECT dl.document_id, dl.automation_id, dl.block_id, dl.deadline_at, \
                        dl.source_document_id, dl.source_property, \
                        automation.author_id, automation.definition, \
                        COALESCE(btrim(automation.definition->>'name'), '') AS name \
                 FROM document_automation_poll_deadlines dl \
                 JOIN document_automations automation \
                   ON automation.document_id = dl.document_id \
                  AND automation.automation_id = dl.automation_id \
                 JOIN documents document \
                   ON document.id = dl.document_id \
                 WHERE dl.deadline_at IS NOT NULL \
                   AND dl.deadline_at <= $1 \
                   AND (dl.fired_deadline_at IS NULL \
                        OR dl.fired_deadline_at IS DISTINCT FROM dl.deadline_at) \
                   AND document.deleted_at IS NULL \
                 ORDER BY dl.deadline_at, dl.document_id, dl.automation_id, dl.block_id \
                 LIMIT $2 \
                 FOR UPDATE OF dl SKIP LOCKED \
             ), \
             marked AS ( \
                 UPDATE document_automation_poll_deadlines target \
                 SET fired_deadline_at = due.deadline_at \
                 FROM due \
                 WHERE target.document_id = due.document_id \
                   AND target.automation_id = due.automation_id \
                   AND target.block_id = due.block_id \
                 RETURNING target.document_id, target.automation_id, target.block_id \
             ) \
             SELECT due.document_id, due.automation_id, due.block_id, due.deadline_at, \
                    due.source_document_id, due.source_property, due.author_id, \
                    due.definition, due.name \
             FROM due \
             JOIN marked \
               ON marked.document_id = due.document_id \
              AND marked.automation_id = due.automation_id \
              AND marked.block_id = due.block_id \
             ORDER BY due.deadline_at, due.document_id, due.automation_id, due.block_id",
        )
        .bind(now)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to claim due poll deadlines",
        ))?;
        let mut claimed = Vec::with_capacity(rows.len());
        for row in &rows {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            claimed.push(DuePollDeadline {
                due: DueAutomation {
                    document_id: DocumentId::from(column::<Uuid>(row, "document_id")?),
                    automation_id: column(row, "automation_id")?,
                    author_id: user_id_from_row(row, "author_id")?,
                    name: column(row, "name")?,
                    concurrency: planrs_automation::read_concurrency(&definition),
                },
                block_id: column(row, "block_id")?,
                deadline_at: column(row, "deadline_at")?,
                source_document_id: column::<Option<Uuid>>(row, "source_document_id")?
                    .map(DocumentId::from),
                source_property: column(row, "source_property")?,
            });
        }
        Ok(claimed)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64> {
        let rows = sqlx::query(
            "SELECT document_id, automation_id, definition, anchor_at \
             FROM document_automations WHERE schedule_error IS NOT NULL",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read the automations the server could not schedule",
        ))?;
        let mut rescheduled = 0;
        for row in &rows {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            // Still unreadable: as it was.
            let Some(next) = reread_schedule(&definition, column(row, "anchor_at")?, now) else {
                continue;
            };
            let runs = next.at.is_some();
            let updated = sqlx::query(
                "UPDATE document_automations SET next_run_at = $3, schedule_error = $4 \
                 WHERE document_id = $1 AND automation_id = $2 AND schedule_error IS NOT NULL",
            )
            .bind(column::<Uuid>(row, "document_id")?)
            .bind(column::<String>(row, "automation_id")?)
            .bind(next.at)
            .bind(next.error)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to schedule an automation again",
            ))?
            .rows_affected();
            if runs {
                rescheduled += updated;
            }
        }
        Ok(rescheduled)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn run_scheduled_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let Some((outcome, run)) = self
            .documents
            .run_automation(id, actor_id, automation_id, now.timestamp_millis(), plugins)
            .await?
        else {
            return Ok(None);
        };
        // A run that went through always reports itself.
        let run = run.ok_or_else(|| {
            RepositoryError::InvalidCommand(format!("automation '{automation_id}' did not run"))
        })?;
        Ok(Some(ScheduledRun { outcome, run }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn run_plugin_triggered_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        event: crate::ports::repository::PluginTriggerInvocation<'_>,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let Some((outcome, run)) = self
            .documents
            .run_plugin_triggered_automation(
                id,
                actor_id,
                automation_id,
                event,
                now.timestamp_millis(),
                plugins,
            )
            .await?
        else {
            return Ok(None);
        };
        let run = run.ok_or_else(|| {
            RepositoryError::InvalidCommand(format!("automation '{automation_id}' did not run"))
        })?;
        Ok(Some(ScheduledRun { outcome, run }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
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
        let Some((outcome, run)) = self
            .documents
            .run_poll_deadline_automation(
                id,
                actor_id,
                automation_id,
                block_id,
                deadline_iso,
                expected_source,
                now.timestamp_millis(),
                plugins,
            )
            .await?
        else {
            return Ok(None);
        };
        let run = run.ok_or_else(|| {
            RepositoryError::InvalidCommand(format!("automation '{automation_id}' did not run"))
        })?;
        Ok(Some(ScheduledRun { outcome, run }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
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
        let rows = sqlx::query(
            "SELECT automation.document_id, automation.automation_id, automation.author_id, \
                    automation.definition, \
                    COALESCE(btrim(automation.definition->>'name'), '') AS name \
             FROM document_automations automation \
             JOIN documents document ON document.id = automation.document_id \
             WHERE automation.plugin_trigger_subscriptions @> ARRAY[$1::text] \
               AND document.deleted_at IS NULL \
             ORDER BY automation.document_id, automation.automation_id \
             LIMIT $2",
        )
        .bind(&subscription_key)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list plugin-triggered automations",
        ))?;
        let mut results = Vec::with_capacity(rows.len());
        for row in &rows {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            results.push(DueAutomation {
                document_id: DocumentId::from(column::<Uuid>(row, "document_id")?),
                automation_id: column(row, "automation_id")?,
                author_id: user_id_from_row(row, "author_id")?,
                name: column(row, "name")?,
                concurrency: planrs_automation::read_concurrency(&definition),
            });
        }
        Ok(results)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_plugin_trigger_subscriptions(
        &self,
        installation_id: &str,
    ) -> RepositoryResult<Vec<planrs_plugins::TriggerSubscription>> {
        let prefix = format!("{installation_id}.%");
        let rows = sqlx::query(
            "SELECT DISTINCT sub \
             FROM document_automations automation \
             JOIN documents document ON document.id = automation.document_id \
               AND document.deleted_at IS NULL, \
             unnest(automation.plugin_trigger_subscriptions) AS sub \
             WHERE EXISTS ( \
                 SELECT 1 FROM unnest(automation.plugin_triggers) AS trig \
                 WHERE trig LIKE $1 \
             )",
        )
        .bind(&prefix)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list active plugin trigger subscriptions",
        ))?;
        let mut dedup = std::collections::BTreeSet::new();
        for row in &rows {
            let raw: String = column(row, "sub")?;
            if let Some(key) =
                planrs_automation::plugins::PluginTriggerSubscriptionKey::decode(&raw)
                && key.installation_id == installation_id
            {
                dedup.insert(planrs_plugins::TriggerSubscription {
                    trigger: key.trigger,
                    inputs_json: key.inputs_json,
                });
            }
        }
        Ok(dedup.into_iter().collect())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn record_automation_trace(
        &self,
        id: DocumentId,
        actor_id: UserId,
        automation_id: &str,
        trace: &planrs_automation::AutomationTrace,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.documents
            .record_automation_trace(id, actor_id, automation_id, trace)
            .await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn record_automation_run(
        &self,
        id: DocumentId,
        automation_id: &str,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE document_automations SET last_run_at = $3, last_result = $4 \
             WHERE document_id = $1 AND automation_id = $2",
        )
        .bind(id.as_uuid())
        .bind(automation_id)
        .bind(at)
        .bind(Json(result))
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to record an automation run",
        ))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_document_automations(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Vec<AutomationSchedule>> {
        let rows = sqlx::query(
            "SELECT automation_id, every_minutes, next_run_at, schedule_error, anchor_at, \
                    last_run_at, last_result, plugin_triggers \
             FROM document_automations WHERE document_id = $1 ORDER BY automation_id",
        )
        .bind(id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list a document's automations",
        ))?;
        let dl_rows = sqlx::query(
            "SELECT automation_id, deadline_at, source_document_id \
             FROM document_automation_poll_deadlines \
             WHERE document_id = $1 \
               AND deadline_at IS NOT NULL \
               AND (fired_deadline_at IS NULL OR fired_deadline_at IS DISTINCT FROM deadline_at)",
        )
        .bind(id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list a document's poll deadline projections",
        ))?;
        let mut by_auto: HashMap<String, Vec<PollDeadlineCandidate>> = HashMap::new();
        for dl in &dl_rows {
            let auto_id: String = column(dl, "automation_id")?;
            let deadline_at: DateTime<Utc> = column(dl, "deadline_at")?;
            let source_document_id =
                column::<Option<Uuid>>(dl, "source_document_id")?.map(DocumentId::from);
            by_auto
                .entry(auto_id)
                .or_default()
                .push(PollDeadlineCandidate {
                    deadline_at,
                    source_document_id,
                });
        }
        rows.iter()
            .map(|row| {
                let automation: String = column(row, "automation_id")?;
                let poll_deadlines = by_auto.remove(&automation).unwrap_or_default();
                Ok(AutomationSchedule {
                    automation,
                    every_minutes: every_minutes_from_row(row)?,
                    next_run_at: column(row, "next_run_at")?,
                    schedule_error: column(row, "schedule_error")?,
                    anchor_at: column(row, "anchor_at")?,
                    last_run_at: column(row, "last_run_at")?,
                    last_result: column::<Option<Json<Value>>>(row, "last_result")?
                        .map(|Json(value)| value),
                    plugin_triggers: column(row, "plugin_triggers")?,
                    poll_deadlines,
                })
            })
            .collect()
    }
}
