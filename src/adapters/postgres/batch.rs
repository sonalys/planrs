use std::collections::{BTreeSet, HashSet};

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{postgres::PgDatabaseError, types::Json};
use uuid::Uuid;

use super::{
    PostgresRepository, column, commit_transaction,
    copy::{BinaryCopy, CopyError},
    document_write_error,
    rows::client_owners_json,
};
use crate::{
    ports::repository::{
        DocumentBatchEntry, DocumentBatchError, DocumentBatchWriter, DocumentId, DocumentSummary,
        PlannedDocument, RepositoryError, RepositoryResult, SubjectId, UserId,
    },
    services::planning::{learnt_schedule, plan_batch_document_with_schemas},
};

impl From<CopyError> for RepositoryError {
    fn from(error: CopyError) -> Self {
        Self::storage("Failed to encode the batch rows")(error)
    }
}
async fn reserve_event_ids(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    count: usize,
    lock_access_generation: bool,
) -> Result<Vec<i64>, DocumentBatchError> {
    if count == 0 {
        if lock_access_generation {
            sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
                .execute(&mut **transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to lock access generation for batch",
                ))?;
        }
        return Ok(Vec::new());
    }
    let count_i64 =
        i64::try_from(count).map_err(RepositoryError::storage("A batch has too many events"))?;
    let mut ids: Vec<i64> = if lock_access_generation {
        sqlx::query_scalar(
            "WITH locked AS MATERIALIZED ( \
                 SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE \
             ) \
             SELECT nextval(pg_get_serial_sequence('document_updates', 'id')) \
             FROM locked, generate_series(1, $1)",
        )
        .bind(count_i64)
        .fetch_all(&mut **transaction)
        .await
    } else {
        sqlx::query_scalar(
            "SELECT nextval(pg_get_serial_sequence('document_updates', 'id')) \
             FROM generate_series(1, $1)",
        )
        .bind(count_i64)
        .fetch_all(&mut **transaction)
        .await
    }
    .map_err(RepositoryError::storage(
        "Failed to reserve batch event ids",
    ))?;
    ids.sort_unstable();
    Ok(ids)
}
pub(super) struct BatchRows {
    pub(super) documents: BinaryCopy,
    pub(super) updates: BinaryCopy,
    pub(super) activity: BinaryCopy,
    pub(super) relations: BinaryCopy,
    pub(super) mentions: BinaryCopy,
    pub(super) commenters: BinaryCopy,
    pub(super) uploaded_blobs: BinaryCopy,
    search_index_ids: Vec<Uuid>,
    search_index_updated_at: Vec<DateTime<Utc>>,
    search_chunk_doc_ids: Vec<Uuid>,
    search_chunk_keys: Vec<String>,
    search_chunk_texts: Vec<String>,
    automations: Vec<Value>,
    automation_subscription_docs: Vec<(
        DocumentId,
        Vec<crate::ports::repository::ScheduledAutomation>,
    )>,
    trigger_docs: Vec<(
        DocumentId,
        planrs_automation::DocumentTriggerProjection,
        DateTime<Utc>,
    )>,
    pub(super) summaries: Vec<DocumentSummary>,
}
const INSERT_BATCH_AUTOMATIONS: &str = "WITH inserted AS ( \
         INSERT INTO document_automations \
             (document_id, automation_id, author_id, definition, every_minutes, anchor_at) \
         SELECT entry.document_id, entry.id, $2, entry.definition, entry.every_minutes, \
                entry.anchor_at \
         FROM jsonb_to_recordset($1) AS entry(document_id uuid, id text, definition jsonb, \
                                              every_minutes integer, next_run_at timestamptz, \
                                              schedule_error text, anchor_at timestamptz) \
         RETURNING document_id, automation_id \
     ) \
     INSERT INTO active_automation_schedules \
         (document_id, automation_id, next_run_at, schedule_error) \
     SELECT entry.document_id, entry.id, entry.next_run_at, entry.schedule_error \
     FROM jsonb_to_recordset($1) AS entry(document_id uuid, id text, definition jsonb, \
                                          every_minutes integer, next_run_at timestamptz, \
                                          schedule_error text, anchor_at timestamptz) \
     JOIN inserted i \
       ON i.document_id = entry.document_id \
      AND i.automation_id = entry.id \
     WHERE entry.next_run_at IS NOT NULL \
        OR entry.schedule_error IS NOT NULL";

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
        search_index_ids: Vec::with_capacity(entries.len()),
        search_index_updated_at: Vec::with_capacity(entries.len()),
        search_chunk_doc_ids: Vec::new(),
        search_chunk_keys: Vec::new(),
        search_chunk_texts: Vec::new(),
        automations: Vec::new(),
        automation_subscription_docs: Vec::new(),
        trigger_docs: Vec::new(),
        summaries: Vec::with_capacity(entries.len()),
    };
    let mut event_ids = event_ids.iter().copied();
    for (entry, plan) in entries.iter().zip(planned) {
        let id = entry.id.as_uuid();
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
        for member in &plan.mentions {
            rows.mentions
                .row()?
                .uuid(id)?
                .uuid(member.as_uuid())?
                .timestamptz(updated_at)?;
        }
        for member in &plan.commenters {
            rows.commenters
                .row()?
                .uuid(id)?
                .uuid(member.as_uuid())?
                .timestamptz(updated_at)?;
        }
        let has_subscriptions = plan
            .automations
            .iter()
            .any(|automation| !automation.trigger_subscriptions.is_empty());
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
            }));
        }
        if has_subscriptions {
            rows.automation_subscription_docs
                .push((entry.id, plan.automations));
        }
        if !plan.triggers.owners.is_empty() || !plan.triggers.triggers.is_empty() {
            rows.trigger_docs
                .push((entry.id, plan.triggers, updated_at));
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

        let is_blob = plan.properties.get("content_type").and_then(Value::as_str)
            == Some(crate::auth::BLOB_CONTENT_TYPE);
        if !is_blob {
            rows.search_index_ids.push(id);
            rows.search_index_updated_at.push(updated_at);
            for (chunk_key, chunk_text) in plan.search_chunks {
                rows.search_chunk_doc_ids.push(id);
                rows.search_chunk_keys.push(chunk_key);
                rows.search_chunk_texts.push(chunk_text);
            }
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
        let mut schema_key_set = HashSet::new();
        for entry in entries {
            if let Some(folder) = entry.properties.as_object().and_then(|object| {
                object.iter().find_map(|(key, value)| {
                    (crate::crdt::trim_property_name(key) == "folder")
                        .then(|| value.as_str())
                        .flatten()
                })
            }) {
                for ancestor in planrs_api::folder_ancestors_chain(folder) {
                    schema_key_set.insert(ancestor);
                }
            }
        }
        let schema_keys: Vec<String> = schema_key_set.into_iter().collect();
        let ids = entries
            .iter()
            .map(|entry| entry.id.as_uuid())
            .collect::<Vec<_>>();
        let row = sqlx::query(
            "SELECT now() AS created_at, clock_timestamp() AS edited_at, \
                    set_config('planrs.skip_search_title_trigger', 'on', true), \
                    ARRAY(SELECT id FROM documents WHERE id = ANY($1)) AS taken, \
                    CASE WHEN cardinality($2::text[]) > 0 THEN COALESCE(( \
                        SELECT jsonb_agg( \
                            jsonb_build_object( \
                                'folder_key', s.folder_key, \
                                'schema', s.schema, \
                                'version', s.version, \
                                'updated_at', s.updated_at \
                            ) ORDER BY s.folder_key ASC \
                        ) \
                        FROM folder_property_schemas s \
                        WHERE s.folder_key = ANY($2::text[]) \
                    ), '[]'::jsonb) ELSE '[]'::jsonb END AS schemas",
        )
        .bind(&ids)
        .bind(&schema_keys)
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
        let raw_schemas = column::<Json<Value>>(&row, "schemas")?.0;
        let folder_schemas = super::documents::folder_property_schemas_from_json(&raw_schemas)?;

        let mut planned: Vec<PlannedDocument> = Vec::with_capacity(entries.len());
        let mut seen = HashSet::with_capacity(entries.len());
        for (index, entry) in entries.iter().enumerate() {
            let plan = plan_batch_document_with_schemas(
                index,
                entry,
                actor_id,
                self.pages_by_id,
                &folder_schemas,
            )?;
            if taken.contains(&entry.id.as_uuid()) || !seen.insert(entry.id) {
                return Err(DocumentBatchError::IdTaken(entry.id));
            }
            planned.push(plan);
        }

        let events = planned.iter().map(|plan| plan.events.len()).sum();
        let had_relations = entries.iter().any(|entry| !entry.relations.is_empty());
        let event_ids = reserve_event_ids(&mut transaction, events, had_relations).await?;
        let mut rows = batch_rows(entries, planned, &event_ids, created_at, edited_at)?;
        let batch_doc_ids: HashSet<Uuid> = ids.iter().copied().collect();
        let mut lock_source_ids: BTreeSet<Uuid> = BTreeSet::new();
        for (_, doc_triggers, _) in &rows.trigger_docs {
            for src_id in super::documents::unresolved_trigger_source_ids(doc_triggers) {
                if !batch_doc_ids.contains(&src_id) {
                    lock_source_ids.insert(src_id);
                }
            }
        }
        let lock_source_vec: Vec<Uuid> = lock_source_ids.into_iter().collect();
        let mut trigger_source_props = super::documents::load_trigger_source_properties_for_share(
            &mut transaction,
            &lock_source_vec,
        )
        .await?;
        for summary in &rows.summaries {
            trigger_source_props.insert(summary.id, summary.properties.clone());
        }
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
                    None => {
                        document_write_error("Failed to create the batch documents")(error).into()
                    }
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
        if !rows.search_index_ids.is_empty() {
            if rows.search_chunk_doc_ids.is_empty() {
                sqlx::query(
                    "WITH s_idx AS ( \
                         INSERT INTO document_search_index \
                             (document_id, title_text, content_indexed, updated_at) \
                         SELECT entry.document_id, COALESCE(d.properties->>'title', ''), \
                                true, entry.updated_at \
                         FROM unnest($1::uuid[], $2::timestamptz[]) \
                              AS entry(document_id, updated_at) \
                         JOIN documents d ON d.id = entry.document_id \
                         ON CONFLICT (document_id) DO UPDATE SET \
                             title_text = EXCLUDED.title_text, \
                             content_indexed = true, \
                             updated_at = GREATEST(document_search_index.updated_at, EXCLUDED.updated_at) \
                         WHERE NOT document_search_index.content_indexed \
                            OR document_search_index.title_text IS DISTINCT FROM EXCLUDED.title_text \
                     ) \
                     INSERT INTO document_trigger_index (document_id, indexed, updated_at) \
                     SELECT entry.document_id, true, entry.updated_at \
                     FROM unnest($1::uuid[], $2::timestamptz[]) \
                          AS entry(document_id, updated_at) \
                     ON CONFLICT (document_id) DO UPDATE SET \
                         indexed = true, \
                         updated_at = GREATEST(document_trigger_index.updated_at, EXCLUDED.updated_at) \
                     WHERE NOT document_trigger_index.indexed",
                )
                .bind(&rows.search_index_ids)
                .bind(&rows.search_index_updated_at)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to index the batch documents for search and triggers",
                ))?;
            } else {
                sqlx::query(
                    "WITH s_idx AS ( \
                         INSERT INTO document_search_index \
                             (document_id, title_text, content_indexed, updated_at) \
                         SELECT entry.document_id, COALESCE(d.properties->>'title', ''), \
                                true, entry.updated_at \
                         FROM unnest($1::uuid[], $2::timestamptz[]) \
                              AS entry(document_id, updated_at) \
                         JOIN documents d ON d.id = entry.document_id \
                         ON CONFLICT (document_id) DO UPDATE SET \
                             title_text = EXCLUDED.title_text, \
                             content_indexed = true, \
                             updated_at = GREATEST(document_search_index.updated_at, EXCLUDED.updated_at) \
                         WHERE NOT document_search_index.content_indexed \
                            OR document_search_index.title_text IS DISTINCT FROM EXCLUDED.title_text \
                     ), \
                     s_chunks AS ( \
                         INSERT INTO document_search_chunks (document_id, chunk_key, chunk_text) \
                         SELECT entry.document_id, entry.chunk_key, entry.chunk_text \
                         FROM unnest($3::uuid[], $4::text[], $5::text[]) \
                              AS entry(document_id, chunk_key, chunk_text) \
                         ON CONFLICT (document_id, chunk_key) DO UPDATE SET \
                             chunk_text = EXCLUDED.chunk_text \
                         WHERE document_search_chunks.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text \
                     ) \
                     INSERT INTO document_trigger_index (document_id, indexed, updated_at) \
                     SELECT entry.document_id, true, entry.updated_at \
                     FROM unnest($1::uuid[], $2::timestamptz[]) \
                          AS entry(document_id, updated_at) \
                     ON CONFLICT (document_id) DO UPDATE SET \
                         indexed = true, \
                         updated_at = GREATEST(document_trigger_index.updated_at, EXCLUDED.updated_at) \
                     WHERE NOT document_trigger_index.indexed",
                )
                .bind(&rows.search_index_ids)
                .bind(&rows.search_index_updated_at)
                .bind(&rows.search_chunk_doc_ids)
                .bind(&rows.search_chunk_keys)
                .bind(&rows.search_chunk_texts)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to index the batch documents for search and triggers",
                ))?;
            }
        }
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
        for (doc_id, doc_automations) in &rows.automation_subscription_docs {
            super::documents::sync_automation_trigger_subscriptions(
                &mut transaction,
                *doc_id,
                doc_automations,
            )
            .await?;
        }
        rows.trigger_docs
            .sort_by_key(|(doc_id, _, _)| doc_id.as_uuid());
        let trigger_sources: Vec<DocumentSummary> = rows
            .summaries
            .iter()
            .filter(|summary| {
                summary
                    .properties
                    .get("content_type")
                    .and_then(Value::as_str)
                    != Some(crate::auth::BLOB_CONTENT_TYPE)
            })
            .cloned()
            .collect();
        if !rows.trigger_docs.is_empty() && !trigger_sources.is_empty() {
            let lock_doc_ids: Vec<Uuid> = trigger_sources
                .iter()
                .map(|summary| summary.id.as_uuid())
                .collect();
            super::documents::lock_document_and_dependent_triggers(&mut transaction, &lock_doc_ids)
                .await?;
        }
        for (doc_id, doc_triggers, doc_updated_at) in &rows.trigger_docs {
            super::documents::sync_document_triggers(
                &mut transaction,
                *doc_id,
                doc_triggers,
                &trigger_source_props,
                *doc_updated_at,
                true,
                false,
            )
            .await?;
        }
        if !trigger_sources.is_empty() {
            super::documents::refresh_dependent_triggers_for_sources(
                &mut transaction,
                &trigger_sources,
            )
            .await?;
        }

        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the document batch",
            ))?;
        if had_relations {
            self.access_cache.note_local_access_change();
        }
        Ok(rows.summaries)
    }
}
