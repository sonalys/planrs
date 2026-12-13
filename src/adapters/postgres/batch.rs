//! [`DocumentBatchWriter`] and binary `COPY` batching on PostgreSQL.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{postgres::PgDatabaseError, types::Json};
use uuid::Uuid;

use super::{
    PostgresRepository, column,
    copy::{BinaryCopy, CopyError},
    rows::{client_owners_json, optional_user_id_from_row},
};
use crate::{
    crdt::CrdtDocument,
    ports::repository::{
        DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, DocumentBatchWriter,
        DocumentId, DocumentSummary, PlannedDocument, RepositoryError, RepositoryResult, SubjectId,
        UserId,
    },
    services::planning::{learnt_schedule, plan_batch_document},
};

impl From<CopyError> for RepositoryError {
    fn from(error: CopyError) -> Self {
        Self::storage("Failed to encode the batch rows")(error)
    }
}

/// A stored clone source, read inside the batch transaction.
struct StoredBatchSource {
    state: Vec<u8>,
    properties: Value,
    first_author: Option<UserId>,
}

impl StoredBatchSource {
    fn as_source(&self) -> DocumentBatchSource<'_> {
        DocumentBatchSource {
            state: &self.state,
            properties: &self.properties,
            first_author: self.first_author,
        }
    }
}

/// Current state, properties, and author of the stored clone sources of a
/// batch, in two statements however many sources there are. The rows are
/// share-locked so no write-back can move a snapshot between reading it and
/// its tail, and so a source cannot be purged before the batch commits. An
/// update can still append to the log meanwhile (it takes only the row's
/// `KEY SHARE` lock); the tail is read in a later statement, so it holds
/// every event committed by then and the copy is a state the log passed
/// through. A missing source is absent from the result.
async fn load_batch_sources(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    ids: &[Uuid],
) -> Result<HashMap<DocumentId, StoredBatchSource>, DocumentBatchError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT id, snapshot, snapshot_event_id, state_current, properties, author_id \
         FROM documents WHERE id = ANY($1) FOR SHARE",
    )
    .bind(ids)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage("Failed to load the clone sources"))?;

    // Updates newer than a snapshot are replayed on top of it. Read after the
    // locks are held, so no write-back can have moved the snapshot.
    let mut behind_ids: Vec<Uuid> = Vec::new();
    let mut behind_event_ids: Vec<i64> = Vec::new();
    for row in &rows {
        if !column::<bool>(row, "state_current")? {
            behind_ids.push(column(row, "id")?);
            behind_event_ids.push(column(row, "snapshot_event_id")?);
        }
    }
    let mut tails: HashMap<Uuid, Vec<Vec<u8>>> = HashMap::new();
    if !behind_ids.is_empty() {
        let updates = sqlx::query(
            "SELECT event.document_id, event.update_data \
             FROM unnest($1::uuid[], $2::bigint[]) AS source(id, snapshot_event_id) \
             JOIN document_updates event \
               ON event.document_id = source.id AND event.id > source.snapshot_event_id \
             ORDER BY event.document_id, event.id",
        )
        .bind(&behind_ids)
        .bind(&behind_event_ids)
        .fetch_all(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load the source updates",
        ))?;
        for row in updates {
            tails
                .entry(column(&row, "document_id")?)
                .or_default()
                .push(column(&row, "update_data")?);
        }
    }

    let mut sources = HashMap::with_capacity(rows.len());
    for row in rows {
        let id: Uuid = column(&row, "id")?;
        let snapshot: Vec<u8> = column(&row, "snapshot")?;
        let state = if column(&row, "state_current")? {
            snapshot
        } else {
            CrdtDocument::restore(&snapshot, &tails.remove(&id).unwrap_or_default())
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?
                .encode_state()
        };
        sources.insert(
            DocumentId::from(id),
            StoredBatchSource {
                state,
                properties: column::<Json<Value>>(&row, "properties")?.0,
                // From the row, not the log: compaction deletes old events.
                first_author: optional_user_id_from_row(&row, "author_id")?,
            },
        );
    }
    Ok(sources)
}

/// `count` ids for new `document_updates` rows, ascending. `COPY` has no
/// `RETURNING`, so the ids are taken from the sequence first and the rows that
/// refer to them are written with their final values.
async fn reserve_event_ids(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    count: usize,
) -> Result<Vec<i64>, DocumentBatchError> {
    if count == 0 {
        return Ok(Vec::new());
    }
    let mut ids: Vec<i64> = sqlx::query_scalar(
        "SELECT nextval(pg_get_serial_sequence('document_updates', 'id')) \
         FROM generate_series(1, $1)",
    )
    .bind(i64::try_from(count).map_err(RepositoryError::storage("A batch has too many events"))?)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to reserve batch event ids",
    ))?;
    ids.sort_unstable();
    Ok(ids)
}

/// The rows a batch stores, one `COPY` per table, and the summaries it
/// returns.
pub(super) struct BatchRows {
    pub(super) documents: BinaryCopy,
    pub(super) updates: BinaryCopy,
    pub(super) activity: BinaryCopy,
    pub(super) relations: BinaryCopy,
    pub(super) mentions: BinaryCopy,
    pub(super) commenters: BinaryCopy,
    pub(super) uploaded_blobs: BinaryCopy,
    /// The scheduled automations of the batch documents, as
    /// [`INSERT_BATCH_AUTOMATIONS`] reads them (`FR-AUTO-021`).
    automations: Vec<Value>,
    /// Per-document projected automations carrying `#Poll.deadline` triggers
    /// (`DR-0102`, `FR-AUTO-306`).
    poll_deadline_docs: Vec<(
        DocumentId,
        Vec<crate::ports::repository::ScheduledAutomation>,
        DateTime<Utc>,
    )>,
    pub(super) summaries: Vec<DocumentSummary>,
}

/// The scheduled automations of a batch's documents, the batch actor's
/// (`$2`), from one JSON array (`$1`) of `{document_id, id, definition,
/// every_minutes, next_run_at, schedule_error, anchor_at}`: one statement
/// however large the batch.
const INSERT_BATCH_AUTOMATIONS: &str = "INSERT INTO document_automations \
     (document_id, automation_id, author_id, definition, every_minutes, next_run_at, \
      schedule_error, anchor_at, plugin_triggers, plugin_trigger_subscriptions) \
     SELECT entry.document_id, entry.id, $2, entry.definition, entry.every_minutes, \
            entry.next_run_at, entry.schedule_error, entry.anchor_at, \
            COALESCE(entry.plugin_triggers, '{}'::text[]), \
            COALESCE(entry.plugin_trigger_subscriptions, '{}'::text[]) \
     FROM jsonb_to_recordset($1) AS entry(document_id uuid, id text, definition jsonb, \
                                          every_minutes integer, next_run_at timestamptz, \
                                          schedule_error text, anchor_at timestamptz, \
                                          plugin_triggers text[], \
                                          plugin_trigger_subscriptions text[])";

const COPY_DOCUMENTS: &str = "COPY documents \
     (id, snapshot, snapshot_event_id, state_current, properties, created_at, updated_at, \
      author_id, crdt_clients) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_DOCUMENT_UPDATES: &str = "COPY document_updates \
     (id, document_id, actor_id, update_data, created_at) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_USER_DOCUMENT_ACTIVITY: &str = "COPY user_document_activity \
     (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_ACCESS_RELATIONS: &str = "COPY access_relations \
     (subject_id, object_type, object_id, relation, created_at) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_DOCUMENT_MENTIONS: &str = "COPY document_mentions \
     (document_id, user_id, mentioned_at) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_DOCUMENT_COMMENTS: &str = "COPY document_comments \
     (document_id, user_id, commented_at) \
     FROM STDIN WITH (FORMAT binary)";
const COPY_UPLOADED_BLOBS: &str = "COPY uploaded_blobs \
     (document_id, owner_id, name, media_type, size, sha256, created_at) \
     FROM STDIN WITH (FORMAT binary)";

/// Every row of a batch with its final values, so nothing is updated after
/// it is copied. `event_ids` are the reserved `document_updates` ids,
/// ascending; they are handed out in entry order. All rows are created at
/// `created_at`; a document whose entry carried an update was edited at
/// `edited_at`.
///
/// `COPY` cannot resolve conflicts, so rows that share a key are merged
/// here: the events one member has on one document make one activity
/// summary, and the last relation given for a subject wins.
pub(super) fn batch_rows(
    entries: &[DocumentBatchEntry],
    planned: Vec<PlannedDocument>,
    event_ids: &[i64],
    created_at: DateTime<Utc>,
    edited_at: DateTime<Utc>,
) -> RepositoryResult<BatchRows> {
    let mut rows = BatchRows {
        documents: BinaryCopy::new(9),
        updates: BinaryCopy::new(5),
        activity: BinaryCopy::new(5),
        relations: BinaryCopy::new(5),
        mentions: BinaryCopy::new(3),
        commenters: BinaryCopy::new(3),
        uploaded_blobs: BinaryCopy::new(7),
        automations: Vec::new(),
        poll_deadline_docs: Vec::new(),
        summaries: Vec::with_capacity(entries.len()),
    };
    let mut event_ids = event_ids.iter().copied();
    for (entry, plan) in entries.iter().zip(planned) {
        let id = entry.id.as_uuid();

        // `(member, last_event_id, activity_count)`.
        let mut members: Vec<(UserId, i64, i64)> = Vec::new();
        let mut snapshot_event_id = 0;
        for (event_actor, update) in &plan.events {
            let event_id = event_ids.next().ok_or_else(|| RepositoryError::Storage {
                context: "A batch has more events than reserved ids",
                source: "the reserved event ids ran out".into(),
            })?;
            rows.updates
                .row()?
                .int8(event_id)?
                .uuid(id)?
                .uuid(event_actor.as_uuid())?
                .bytea(update)?
                .timestamptz(created_at)?;
            match members
                .iter_mut()
                .find(|(member, ..)| member == event_actor)
            {
                Some((_, last_event_id, activity_count)) => {
                    *last_event_id = event_id;
                    *activity_count += 1;
                }
                None => members.push((*event_actor, event_id, 1)),
            }
            // The stored snapshot already contains every event.
            snapshot_event_id = event_id;
        }
        for (member, last_event_id, activity_count) in members {
            rows.activity
                .row()?
                .uuid(member.as_uuid())?
                .uuid(id)?
                .int8(last_event_id)?
                .timestamptz(created_at)?
                .int8(activity_count)?;
        }

        let updated_at = if plan.updated { edited_at } else { created_at };
        let document = rows
            .documents
            .row()?
            .uuid(id)?
            .bytea(&plan.state)?
            .int8(snapshot_event_id)?
            .bool(true)?
            .jsonb(&plan.properties)?
            .timestamptz(created_at)?
            .timestamptz(updated_at)?;
        match plan.author_id {
            Some(author) => document.uuid(author.as_uuid())?,
            None => document.null()?,
        }
        .jsonb(&client_owners_json(&plan.clients))?;
        // FR-COLLAB-031: whom the new document tags, as of its last write.
        for member in &plan.mentions {
            rows.mentions
                .row()?
                .uuid(id)?
                .uuid(member.as_uuid())?
                .timestamptz(updated_at)?;
        }
        // FR-COLLAB-089: who has an active comment on the new document, as of
        // its last write.
        for member in &plan.commenters {
            rows.commenters
                .row()?
                .uuid(id)?
                .uuid(member.as_uuid())?
                .timestamptz(updated_at)?;
        }
        // FR-AUTO-021: what the new document schedules, each running when
        // its schedule says, counted from its last write (DR-0064).
        let has_poll_deadlines = plan
            .automations
            .iter()
            .any(|automation| !automation.poll_deadlines.is_empty());
        for automation in &plan.automations {
            let next = learnt_schedule(&automation.definition, updated_at);
            rows.automations.push(serde_json::json!({
                "document_id": entry.id,
                "id": automation.id,
                "definition": automation.definition,
                "every_minutes": automation.every_minutes,
                "next_run_at": next.at,
                "schedule_error": next.error,
                "anchor_at": updated_at,
                "plugin_triggers": automation.plugin_triggers,
                "plugin_trigger_subscriptions": automation.plugin_trigger_subscriptions,
            }));
        }
        if has_poll_deadlines {
            rows.poll_deadline_docs
                .push((entry.id, plan.automations, updated_at));
        }

        let object_id = entry.id.to_string();
        let mut granted: Vec<(&SubjectId, &str)> = Vec::with_capacity(entry.relations.len());
        for (subject, relation) in &entry.relations {
            match granted.iter_mut().find(|(granted, _)| *granted == subject) {
                Some((_, granted)) => *granted = relation,
                None => granted.push((subject, relation)),
            }
        }
        for (subject, relation) in granted {
            rows.relations
                .row()?
                .text(subject.as_str())?
                .text("document")?
                .text(&object_id)?
                .text(relation)?
                .timestamptz(created_at)?;
        }
        if let Some(blob) = &entry.uploaded_blob {
            let size = i64::try_from(blob.size).map_err(RepositoryError::storage(
                "Uploaded blob size exceeds BIGINT",
            ))?;
            rows.uploaded_blobs
                .row()?
                .uuid(id)?
                .uuid(blob.owner_id.as_uuid())?
                .text(&blob.name)?
                .text(&blob.media_type)?
                .int8(size)?
                .text(&blob.sha256)?
                .timestamptz(created_at)?;
        }

        rows.summaries.push(DocumentSummary {
            id: entry.id,
            created_at,
            updated_at,
            deleted_at: None,
            deleted_by: None,
            properties: plan.properties,
        });
    }
    Ok(rows)
}

/// Sends `rows` through one `COPY` on the transaction's connection.
async fn copy_batch_rows(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    statement: &str,
    rows: BinaryCopy,
) -> Result<(), sqlx::Error> {
    let expected = rows.rows();
    if expected == 0 {
        return Ok(());
    }
    let data = rows
        .finish()
        .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
    let mut copy = transaction.copy_in_raw(statement).await?;
    // An error here or in `finish` leaves the copy closed and the transaction
    // failed; the caller returns and the transaction rolls back.
    copy.send(data).await?;
    let copied = copy.finish().await?;
    if copied == expected {
        Ok(())
    } else {
        Err(sqlx::Error::Protocol(format!(
            "COPY stored {copied} of {expected} rows"
        )))
    }
}

/// The entry a unique violation on `documents` is about, given the error's
/// detail. Ids are checked when the batch begins, so a violation is a
/// concurrent request that took an id since, which PostgreSQL names in the
/// detail, or else a second workspace index.
pub(super) fn conflicting_entry(
    detail: &str,
    entries: &[DocumentBatchEntry],
    summaries: &[DocumentSummary],
) -> Option<DocumentId> {
    entries
        .iter()
        .map(|entry| entry.id)
        .find(|id| detail.contains(&id.to_string()))
        .or_else(|| {
            summaries
                .iter()
                .rev()
                .find(|summary| {
                    summary
                        .properties
                        .get("content_type")
                        .and_then(Value::as_str)
                        == Some("workspace-index")
                })
                .map(|summary| summary.id)
        })
        .or_else(|| entries.first().map(|entry| entry.id))
}

#[async_trait::async_trait]
impl DocumentBatchWriter for PostgresRepository {
    /// One transaction covers `documents`, `document_updates`,
    /// `user_document_activity`, and `access_relations`: returning early
    /// drops the transaction, which rolls everything back. Each table is
    /// written with one `COPY`, so the number of statements does not grow
    /// with the batch.
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn apply_document_batch(
        &self,
        actor_id: UserId,
        entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to begin the document batch",
        ))?;

        // A source that is not an earlier entry is a stored document.
        let mut earlier = HashSet::with_capacity(entries.len());
        let mut stored_source_ids = Vec::new();
        for entry in entries {
            if let Some(source) = entry.source
                && !earlier.contains(&source)
            {
                stored_source_ids.push(source.as_uuid());
            }
            earlier.insert(entry.id);
        }
        // A pasted list often clones one template many times.
        stored_source_ids.sort_unstable();
        stored_source_ids.dedup();
        let stored_sources = load_batch_sources(&mut transaction, &stored_source_ids).await?;

        // `COPY` takes explicit timestamps and cannot say which id it
        // collided with, so both are read first. `now()` is the transaction
        // start for every row of the batch. An update is a later edit, so it
        // takes the wall clock, which moves `updated_at` past `created_at`.
        let ids = entries
            .iter()
            .map(|entry| entry.id.as_uuid())
            .collect::<Vec<_>>();
        let row = sqlx::query(
            "SELECT now() AS created_at, clock_timestamp() AS edited_at, \
                    ARRAY(SELECT id FROM documents WHERE id = ANY($1)) AS taken",
        )
        .bind(&ids)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to begin the document batch",
        ))?;
        let created_at: DateTime<Utc> = column(&row, "created_at")?;
        let edited_at = column::<DateTime<Utc>>(&row, "edited_at")?
            .max(created_at + chrono::Duration::microseconds(1));
        let taken = column::<Vec<Uuid>>(&row, "taken")?
            .into_iter()
            .collect::<HashSet<_>>();

        let mut planned: Vec<PlannedDocument> = Vec::with_capacity(entries.len());
        let mut positions = HashMap::new();
        for (index, entry) in entries.iter().enumerate() {
            let plan = match entry.source {
                None => plan_batch_document(index, entry, actor_id, None, self.pages_by_id)?,
                Some(source) => {
                    let source = match positions.get(&source) {
                        Some(position) => {
                            let earlier: &PlannedDocument = &planned[*position];
                            earlier.as_source()
                        }
                        None => stored_sources
                            .get(&source)
                            .ok_or(DocumentBatchError::SourceMissing(source))?
                            .as_source(),
                    };
                    plan_batch_document(index, entry, actor_id, Some(source), self.pages_by_id)?
                }
            };
            // Checked per entry, so the first entry at fault decides the
            // error whatever its fault is.
            if taken.contains(&entry.id.as_uuid()) || positions.contains_key(&entry.id) {
                return Err(DocumentBatchError::IdTaken(entry.id));
            }
            positions.insert(entry.id, index);
            planned.push(plan);
        }

        let events = planned.iter().map(|plan| plan.events.len()).sum();
        let event_ids = reserve_event_ids(&mut transaction, events).await?;
        let rows = batch_rows(entries, planned, &event_ids, created_at, edited_at)?;

        // Documents first: the other tables refer to them.
        copy_batch_rows(&mut transaction, COPY_DOCUMENTS, rows.documents)
            .await
            .map_err(|error| {
                let conflict = error
                    .as_database_error()
                    .filter(|error| error.is_unique_violation())
                    .and_then(|error| {
                        let detail = error
                            .try_downcast_ref::<PgDatabaseError>()
                            .and_then(PgDatabaseError::detail)
                            .unwrap_or_default();
                        conflicting_entry(detail, entries, &rows.summaries)
                    });
                match conflict {
                    Some(id) => DocumentBatchError::IdTaken(id),
                    None => RepositoryError::storage("Failed to create the batch documents")(error)
                        .into(),
                }
            })?;
        copy_batch_rows(&mut transaction, COPY_DOCUMENT_UPDATES, rows.updates)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record the batch document events",
            ))?;
        copy_batch_rows(&mut transaction, COPY_USER_DOCUMENT_ACTIVITY, rows.activity)
            .await
            .map_err(RepositoryError::storage(
                "Failed to update member activity summaries",
            ))?;
        copy_batch_rows(&mut transaction, COPY_ACCESS_RELATIONS, rows.relations)
            .await
            .map_err(RepositoryError::storage(
                "Failed to set the batch access relations",
            ))?;
        copy_batch_rows(&mut transaction, COPY_DOCUMENT_MENTIONS, rows.mentions)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record whom the batch documents tag",
            ))?;
        copy_batch_rows(&mut transaction, COPY_DOCUMENT_COMMENTS, rows.commenters)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record who commented on the batch documents",
            ))?;
        copy_batch_rows(&mut transaction, COPY_UPLOADED_BLOBS, rows.uploaded_blobs)
            .await
            .map_err(RepositoryError::storage(
                "Failed to index the uploaded blobs",
            ))?;
        if !rows.automations.is_empty() {
            sqlx::query(INSERT_BATCH_AUTOMATIONS)
                .bind(Json(Value::Array(rows.automations)))
                .bind(actor_id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to record what the batch documents schedule",
                ))?;
        }
        for (doc_id, doc_automations, doc_updated_at) in &rows.poll_deadline_docs {
            super::documents::sync_poll_deadlines(
                &mut transaction,
                *doc_id,
                doc_automations,
                *doc_updated_at,
            )
            .await?;
        }
        super::documents::refresh_poll_deadlines_for_sources(&mut transaction, &rows.summaries)
            .await?;

        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the document batch",
            ))?;
        Ok(rows.summaries)
    }
}
