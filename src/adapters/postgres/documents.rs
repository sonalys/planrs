use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use planrs_api::{
    FolderPropertySchemaRecord, PropertySchemaEntry, resolve_folder_property_schema,
    validate_properties_map_against_schema,
};
use planrs_automation::{
    DocumentTriggerProjection, ExecutionLocality, ExistingTriggerState, MissedFirePolicy,
    RECURRING_TASK_DUE_KIND, TriggerDependency, TriggerKey, TriggerNotificationSpec, TriggerOwner,
    TriggerOwnerKind, TriggerRecurrence, TriggerRegistry, advance_after_fire, compute_spec_hash,
    reconcile_dependency_refresh, reconcile_triggers,
};
use serde_json::Value;
use sqlx::{PgPool, QueryBuilder, postgres::PgRow, types::Json};
use uuid::Uuid;

use super::{
    PostgresRepository,
    access::AccessCache,
    allow_long_statements, column, commit_transaction, document_insert_error, document_write_error,
    rows::{
        RawStoredDocument, client_owners_json, document_summary_from_row, every_minutes_from_row,
        optional_user_id_from_row, raw_stored_document, restore_stored_document,
        tail_updates_from_row, user_id_from_row,
    },
    search_debounce::{PendingChunksGuard, SearchChunkDebouncer},
};
use crate::{
    adapters::document_cache::{
        Append, Appended, DocumentLiveness, DocumentStore, RestoreSnapshotWrite,
        RestoredSnapshotWrite, StoredDocument, WriteBack, WroteBack,
    },
    crdt::{CrdtDocument, SearchTextDelta, SearchTextUpdate},
    ports::repository::{
        AutomationSchedule, BlobKindFilter, ClaimedTrigger, ClaimedTriggerDependency,
        DeletedDocuments, DocumentActivity, DocumentCommand, DocumentComment, DocumentId,
        DocumentMention, DocumentRepository, DocumentSnapshot, DocumentSnapshotHistory,
        DocumentSnapshotHistorySummary, DocumentSnapshotSummary, DocumentSummary, DocumentUpdate,
        DueAutomation, FolderAccessChange, IndexedRecurringTaskTrigger, KnownDocumentState,
        LoadedDocument, NextRun, RepoDocumentQuery, RepoDocumentSearchCandidate,
        RepoDocumentSearchQuery, RepoTriggerInvocation, RepositoryError, RepositoryResult,
        RestoredDocumentSnapshot, ScheduledAutomation, ScheduledRun, ScheduledTriggerCandidate,
        UpdateOutcome, UploadedBlobSummary, UploadedBlobsQuery, UserDocumentActivity, UserId,
    },
    services::{
        planning::{
            apply_crdt_property_updates_with_seed, has_applicable_crdt_property_overrides,
            learnt_schedule, next_scheduled_run, projected_triggers, reread_schedule,
            scheduled_automations, whole_milliseconds,
        },
        property_schemas::validate_moved_index_folder,
    },
};
fn member_uuids(members: &[UserId]) -> Vec<Uuid> {
    members.iter().map(UserId::as_uuid).collect()
}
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

fn escape_like_prefix_folder(prefix: &str) -> String {
    let mut pattern = String::with_capacity(prefix.len() + 2);
    for character in prefix.chars() {
        if matches!(character, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push_str("/%");
    pattern
}

fn folder_subtree_range(prefix: &str) -> (String, String) {
    let mut lo = String::with_capacity(prefix.len() + 1);
    lo.push_str(prefix);
    lo.push('/');
    let mut hi = String::with_capacity(prefix.len() + 1);
    hi.push_str(prefix);
    hi.push('0');
    (lo, hi)
}

struct TrgmToken<'a> {
    token: &'a str,
    marker_alts: &'a [String],
}

struct ShortToken<'a> {
    token: &'a str,
    marker_alts: &'a [String],
}

struct SearchPlan<'a> {
    unresolvable: bool,
    trgm_tokens: Vec<TrgmToken<'a>>,
    short_tokens: Vec<ShortToken<'a>>,
    trgm_marker_groups: Vec<&'a [String]>,
    short_marker_groups: Vec<&'a [String]>,
}

impl<'a> SearchPlan<'a> {
    fn from_query(search: &'a planrs_api::ParsedSearchQuery) -> Self {
        let mut unresolvable = search.has_unresolvable_tag();
        let mut trgm_tokens = Vec::new();
        let mut short_tokens = Vec::new();
        for (idx, token) in search.tokens.iter().enumerate() {
            let marker_alts = search
                .token_marker_alts
                .get(idx)
                .map_or(&[][..], Vec::as_slice);
            if token.chars().count() >= 3 {
                trgm_tokens.push(TrgmToken {
                    token: token.as_str(),
                    marker_alts,
                });
            } else {
                short_tokens.push(ShortToken {
                    token: token.as_str(),
                    marker_alts,
                });
            }
        }
        let mut trgm_marker_groups = Vec::new();
        let mut short_marker_groups = Vec::new();
        for group in &search.marker_groups {
            if group.is_empty() {
                unresolvable = true;
                break;
            }
            if group.iter().all(|marker| marker.chars().count() >= 3) {
                trgm_marker_groups.push(group.as_slice());
            } else {
                short_marker_groups.push(group.as_slice());
            }
        }
        Self {
            unresolvable,
            trgm_tokens,
            short_tokens,
            trgm_marker_groups,
            short_marker_groups,
        }
    }

    fn has_cte(&self) -> bool {
        !self.trgm_tokens.is_empty() || !self.trgm_marker_groups.is_empty()
    }

    fn has_short_predicates(&self) -> bool {
        !self.short_tokens.is_empty() || !self.short_marker_groups.is_empty()
    }

    fn needs_search_index_join(&self) -> bool {
        !self.short_tokens.is_empty()
    }
}

fn push_search_candidate_cte_body(
    qb: &mut QueryBuilder<sqlx::Postgres>,
    plan: &SearchPlan<'_>,
    exact_body_only: bool,
) {
    let total = plan.trgm_tokens.len() + plan.trgm_marker_groups.len();
    qb.push("matched_docs AS MATERIALIZED (");
    let mut index = 0usize;
    for entry in &plan.trgm_tokens {
        if index > 0 {
            qb.push(" INTERSECT ");
        }
        if total > 1 {
            qb.push("(");
        }
        let union_kw = if total > 1 { " UNION ALL " } else { " UNION " };
        let like_pattern = escape_like_pattern(entry.token);
        qb.push("SELECT document_id FROM document_search_index WHERE title_lower LIKE ")
            .push_bind(like_pattern.clone())
            .push(" ESCAPE '\\' OR ")
            .push_bind(entry.token.to_string())
            .push(" OPERATOR(public.<%) title_lower")
            .push(union_kw)
            .push("SELECT document_id FROM document_search_chunks WHERE chunk_text_lower LIKE ")
            .push_bind(like_pattern)
            .push(" ESCAPE '\\'");
        if !exact_body_only {
            qb.push(" OR ")
                .push_bind(entry.token.to_string())
                .push(" OPERATOR(public.<%) chunk_text_lower");
        }
        for marker in entry.marker_alts {
            qb.push(" OR chunk_text_lower LIKE ")
                .push_bind(escape_like_pattern(marker))
                .push(" ESCAPE '\\'");
        }
        if total > 1 {
            qb.push(")");
        }
        index += 1;
    }
    for group in &plan.trgm_marker_groups {
        if index > 0 {
            qb.push(" INTERSECT ");
        }
        if total > 1 {
            qb.push("(");
        }
        qb.push("SELECT DISTINCT document_id FROM document_search_chunks WHERE ");
        for (idx, marker) in group.iter().enumerate() {
            if idx > 0 {
                qb.push(" OR ");
            }
            qb.push("chunk_text_lower LIKE ")
                .push_bind(escape_like_pattern(marker))
                .push(" ESCAPE '\\'");
        }
        if total > 1 {
            qb.push(")");
        }
        index += 1;
    }
    qb.push(")");
}

fn push_search_candidate_cte(
    qb: &mut QueryBuilder<sqlx::Postgres>,
    plan: &SearchPlan<'_>,
    exact_body_only: bool,
) {
    qb.push("WITH ");
    push_search_candidate_cte_body(qb, plan, exact_body_only);
    qb.push(" ");
}

fn push_search_doc_filters(
    qb: &mut QueryBuilder<sqlx::Postgres>,
    query: &RepoDocumentSearchQuery,
    search_plan: &SearchPlan<'_>,
) {
    qb.push(
        "WHERE d.deleted_at IS NULL \
           AND d.properties->>'content_type' = 'page' \
           AND NULLIF(d.properties->>'parent', '') IS NULL",
    );
    if let Some(folder) = &query.folder {
        if query.include_subfolders {
            let (lo, hi) = folder_subtree_range(folder);
            qb.push(" AND (d.folder_path COLLATE \"C\" = ")
                .push_bind(folder.clone())
                .push(" OR (d.folder_path COLLATE \"C\" >= ")
                .push_bind(lo)
                .push(" AND d.folder_path COLLATE \"C\" < ")
                .push_bind(hi)
                .push("))");
        } else {
            qb.push(" AND d.properties->>'folder' = ")
                .push_bind(folder.clone());
        }
    } else {
        qb.push(" AND NULLIF(d.properties->>'folder', '') IS NOT NULL");
    }
    if !query.exclude_ids.is_empty() {
        let excluded: Vec<Uuid> = query.exclude_ids.iter().map(DocumentId::as_uuid).collect();
        qb.push(" AND NOT (d.id = ANY(")
            .push_bind(excluded)
            .push("))");
    }
    if search_plan.has_short_predicates() {
        push_short_search_predicates(qb, search_plan);
    }
}

fn push_search_chunk_rank_expr(
    qb: &mut QueryBuilder<sqlx::Postgres>,
    normalized: &str,
    all_tag_markers: &[&str],
    column_expr: &str,
) {
    if all_tag_markers.is_empty() {
        qb.push("public.word_similarity(")
            .push_bind(normalized.to_string())
            .push(", ")
            .push(column_expr)
            .push(")");
    } else {
        qb.push("(CASE WHEN ");
        for (idx, marker) in all_tag_markers.iter().enumerate() {
            if idx > 0 {
                qb.push(" OR ");
            }
            qb.push(column_expr)
                .push(" LIKE ")
                .push_bind(escape_like_pattern(marker))
                .push(" ESCAPE '\\'");
        }
        qb.push(" THEN 1.0 ELSE 0.0 END + public.word_similarity(")
            .push_bind(normalized.to_string())
            .push(", ")
            .push(column_expr)
            .push("))");
    }
}

fn push_search_chunk_match_predicates(
    qb: &mut QueryBuilder<sqlx::Postgres>,
    tokens: &[String],
    all_tag_markers: &[&str],
    all_alt_markers: &[&str],
    column_expr: &str,
    exact_body_only: bool,
) {
    let mut clause_count = 0usize;
    for token in tokens {
        if clause_count > 0 {
            qb.push(" OR ");
        }
        clause_count += 1;
        let like_pattern = escape_like_pattern(token);
        if !exact_body_only && token.chars().count() >= 3 {
            qb.push("(")
                .push(column_expr)
                .push(" LIKE ")
                .push_bind(like_pattern)
                .push(" ESCAPE '\\' OR ")
                .push_bind(token.clone())
                .push(" OPERATOR(public.<%) ")
                .push(column_expr)
                .push(")");
        } else {
            qb.push(column_expr)
                .push(" LIKE ")
                .push_bind(like_pattern)
                .push(" ESCAPE '\\'");
        }
    }
    for marker in all_tag_markers.iter().chain(all_alt_markers.iter()) {
        if clause_count > 0 {
            qb.push(" OR ");
        }
        clause_count += 1;
        qb.push(column_expr)
            .push(" LIKE ")
            .push_bind(escape_like_pattern(marker))
            .push(" ESCAPE '\\'");
    }
    if clause_count == 0 {
        qb.push("false");
    }
}

fn push_short_search_predicates(qb: &mut QueryBuilder<sqlx::Postgres>, plan: &SearchPlan<'_>) {
    for entry in &plan.short_tokens {
        let like_pattern = escape_like_pattern(entry.token);
        qb.push(" AND (s.title_lower LIKE ")
            .push_bind(like_pattern.clone())
            .push(" ESCAPE '\\' OR EXISTS (SELECT 1 FROM document_search_chunks c WHERE c.document_id = d.id AND (c.chunk_text_lower LIKE ")
            .push_bind(like_pattern)
            .push(" ESCAPE '\\'");
        for marker in entry.marker_alts {
            qb.push(" OR c.chunk_text_lower LIKE ")
                .push_bind(escape_like_pattern(marker))
                .push(" ESCAPE '\\'");
        }
        qb.push(")))");
    }
    for group in &plan.short_marker_groups {
        qb.push(
            " AND EXISTS (SELECT 1 FROM document_search_chunks c WHERE c.document_id = d.id AND (",
        );
        for (idx, marker) in group.iter().enumerate() {
            if idx > 0 {
                qb.push(" OR ");
            }
            qb.push("c.chunk_text_lower LIKE ")
                .push_bind(escape_like_pattern(marker))
                .push(" ESCAPE '\\'");
        }
        qb.push("))");
    }
}

pub(super) async fn mark_search_indexed_in_tx(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    updated_at: DateTime<Utc>,
) -> RepositoryResult<()> {
    sqlx::query(
        "INSERT INTO document_search_index \
             (document_id, title_text, content_indexed, updated_at) \
         SELECT id, COALESCE(properties->>'title', ''), true, $2 \
         FROM documents WHERE id = $1 \
         ON CONFLICT (document_id) DO UPDATE SET \
             title_text = EXCLUDED.title_text, \
             content_indexed = true, \
             updated_at = GREATEST(document_search_index.updated_at, EXCLUDED.updated_at) \
         WHERE NOT document_search_index.content_indexed \
            OR document_search_index.title_text IS DISTINCT FROM EXCLUDED.title_text",
    )
    .bind(document_id.as_uuid())
    .bind(updated_at)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to mark document search index entry",
    ))?;
    Ok(())
}

pub(super) async fn replace_search_chunks_in_tx(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    chunks: &BTreeMap<String, String>,
    updated_at: DateTime<Utc>,
) -> RepositoryResult<()> {
    mark_search_indexed_in_tx(transaction, document_id, updated_at).await?;
    let keys: Vec<String> = chunks.keys().cloned().collect();
    let texts: Vec<String> = chunks.values().cloned().collect();
    if keys.is_empty() {
        sqlx::query("DELETE FROM document_search_chunks WHERE document_id = $1")
            .bind(document_id.as_uuid())
            .execute(&mut **transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to clear document search chunks",
            ))?;
        return Ok(());
    }
    sqlx::query(
        "DELETE FROM document_search_chunks \
         WHERE document_id = $1 AND NOT (chunk_key = ANY($2::text[]))",
    )
    .bind(document_id.as_uuid())
    .bind(&keys)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to prune removed document search chunks",
    ))?;
    sqlx::query(
        "INSERT INTO document_search_chunks (document_id, chunk_key, chunk_text) \
         SELECT $1, entry.chunk_key, entry.chunk_text \
         FROM unnest($2::text[], $3::text[]) AS entry(chunk_key, chunk_text) \
         ON CONFLICT (document_id, chunk_key) DO UPDATE SET \
             chunk_text = EXCLUDED.chunk_text \
         WHERE document_search_chunks.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text",
    )
    .bind(document_id.as_uuid())
    .bind(&keys)
    .bind(&texts)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to upsert document search chunks",
    ))?;
    Ok(())
}

pub(super) async fn apply_search_update_in_tx(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    update: &SearchTextUpdate,
    updated_at: DateTime<Utc>,
) -> RepositoryResult<()> {
    match update {
        SearchTextUpdate::Replace(chunks) => {
            replace_search_chunks_in_tx(transaction, document_id, chunks, updated_at).await
        }
        SearchTextUpdate::Patch(delta) => {
            if delta.deletes.is_empty() && !delta.upserts.is_empty() {
                let keys: Vec<String> = delta.upserts.iter().map(|(k, _)| k.clone()).collect();
                let texts: Vec<String> = delta.upserts.iter().map(|(_, v)| v.clone()).collect();
                sqlx::query(
                    "WITH idx AS ( \
                         INSERT INTO document_search_index \
                             (document_id, title_text, content_indexed, updated_at) \
                         SELECT id, COALESCE(properties->>'title', ''), true, $2 \
                         FROM documents WHERE id = $1 \
                         ON CONFLICT (document_id) DO UPDATE SET \
                             title_text = EXCLUDED.title_text, \
                             content_indexed = true, \
                             updated_at = GREATEST(document_search_index.updated_at, EXCLUDED.updated_at) \
                         WHERE NOT document_search_index.content_indexed \
                            OR document_search_index.title_text IS DISTINCT FROM EXCLUDED.title_text \
                     ) \
                     INSERT INTO document_search_chunks (document_id, chunk_key, chunk_text) \
                     SELECT $1, entry.chunk_key, entry.chunk_text \
                     FROM unnest($3::text[], $4::text[]) AS entry(chunk_key, chunk_text) \
                     ON CONFLICT (document_id, chunk_key) DO UPDATE SET \
                         chunk_text = EXCLUDED.chunk_text \
                     WHERE document_search_chunks.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text",
                )
                .bind(document_id.as_uuid())
                .bind(updated_at)
                .bind(&keys)
                .bind(&texts)
                .execute(&mut **transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to patch document search chunks",
                ))?;
                return Ok(());
            }
            mark_search_indexed_in_tx(transaction, document_id, updated_at).await?;
            if !delta.deletes.is_empty() {
                sqlx::query(
                    "DELETE FROM document_search_chunks \
                     WHERE document_id = $1 AND chunk_key = ANY($2::text[])",
                )
                .bind(document_id.as_uuid())
                .bind(&delta.deletes)
                .execute(&mut **transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to delete document search chunks",
                ))?;
            }
            if !delta.upserts.is_empty() {
                let keys: Vec<String> = delta.upserts.iter().map(|(k, _)| k.clone()).collect();
                let texts: Vec<String> = delta.upserts.iter().map(|(_, v)| v.clone()).collect();
                sqlx::query(
                    "INSERT INTO document_search_chunks (document_id, chunk_key, chunk_text) \
                     SELECT $1, entry.chunk_key, entry.chunk_text \
                     FROM unnest($2::text[], $3::text[]) AS entry(chunk_key, chunk_text) \
                     ON CONFLICT (document_id, chunk_key) DO UPDATE SET \
                         chunk_text = EXCLUDED.chunk_text \
                     WHERE document_search_chunks.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text",
                )
                .bind(document_id.as_uuid())
                .bind(&keys)
                .bind(&texts)
                .execute(&mut **transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to patch document search chunks",
                ))?;
            }
            Ok(())
        }
    }
}

fn filter_needs_search_index(filter: &planrs_api::CollectionFilterGroup) -> bool {
    use planrs_api::CollectionFilterOperator as Op;
    let rule_needs = |rule: &planrs_api::CollectionFilterRule| {
        rule.property.trim().eq_ignore_ascii_case("title")
            && matches!(rule.operator, Op::Contains | Op::NotContains)
            && !rule.value.as_deref().unwrap_or("").trim().is_empty()
    };
    filter.rules.iter().any(rule_needs) || filter.refine.iter().any(rule_needs)
}

fn push_collection_rule_sql(
    qb: &mut QueryBuilder<sqlx::Postgres>,
    rule: &planrs_api::CollectionFilterRule,
) {
    use planrs_api::{
        CollectionFilterOperator as Op, TimestampRuleTarget, parse_timestamp_rule_bounds,
    };

    const TRIM_WS: &str = "E' \\t\\n\\r\\f\\v\\u00A0'";
    const NUMERIC_EPSILON: f64 = 1e-12;

    let key_lower = rule.property.trim().to_lowercase();
    let raw_val = rule.value.as_deref().unwrap_or("");
    let trimmed = raw_val.trim();
    let val_lower = trimmed.to_lowercase();

    match key_lower.as_str() {
        "title" => match rule.operator {
            Op::Exists | Op::IsNotEmpty => {
                qb.push("btrim(COALESCE(d.properties->>'title', ''), ")
                    .push(TRIM_WS)
                    .push(") <> ''");
            }
            Op::NotExists | Op::IsEmpty => {
                qb.push("btrim(COALESCE(d.properties->>'title', ''), ")
                    .push(TRIM_WS)
                    .push(") = ''");
            }
            Op::Equals => {
                qb.push("lower(btrim(COALESCE(d.properties->>'title', ''), ")
                    .push(TRIM_WS)
                    .push(")) = ")
                    .push_bind(val_lower);
            }
            Op::NotEquals => {
                qb.push("lower(btrim(COALESCE(d.properties->>'title', ''), ")
                    .push(TRIM_WS)
                    .push(")) <> ")
                    .push_bind(val_lower);
            }
            Op::Contains => {
                if val_lower.is_empty() {
                    qb.push("FALSE");
                } else {
                    qb.push("s.title_lower LIKE ")
                        .push_bind(escape_like_pattern(&val_lower))
                        .push(" ESCAPE '\\'");
                }
            }
            Op::NotContains => {
                if val_lower.is_empty() {
                    qb.push("TRUE");
                } else {
                    qb.push("s.title_lower NOT LIKE ")
                        .push_bind(escape_like_pattern(&val_lower))
                        .push(" ESCAPE '\\'");
                }
            }
            _ => {
                qb.push("FALSE");
            }
        },
        "folder" => {
            let expected = trimmed.trim_matches('/').to_string();
            match rule.operator {
                Op::Exists | Op::IsNotEmpty => {
                    qb.push("btrim(COALESCE(d.properties->>'folder', ''), ")
                        .push(TRIM_WS)
                        .push(") <> ''");
                }
                Op::NotExists | Op::IsEmpty => {
                    qb.push("btrim(COALESCE(d.properties->>'folder', ''), ")
                        .push(TRIM_WS)
                        .push(") = ''");
                }
                Op::Equals => {
                    if expected.is_empty() {
                        qb.push("COALESCE(d.properties->>'folder', '') = ''");
                    } else {
                        qb.push("d.properties->>'folder' = ").push_bind(expected);
                    }
                }
                Op::NotEquals => {
                    if expected.is_empty() {
                        qb.push("COALESCE(d.properties->>'folder', '') <> ''");
                    } else {
                        qb.push("d.properties->>'folder' IS DISTINCT FROM ")
                            .push_bind(expected);
                    }
                }
                Op::Contains | Op::Includes => {
                    if expected.is_empty() {
                        qb.push("FALSE");
                    } else {
                        let (lo, hi) = folder_subtree_range(&expected);
                        qb.push("(d.folder_path COLLATE \"C\" = ")
                            .push_bind(expected)
                            .push(" OR (d.folder_path COLLATE \"C\" >= ")
                            .push_bind(lo)
                            .push(" AND d.folder_path COLLATE \"C\" < ")
                            .push_bind(hi)
                            .push("))");
                    }
                }
                Op::NotContains | Op::NotIncludes => {
                    if expected.is_empty() {
                        qb.push("TRUE");
                    } else {
                        let (lo, hi) = folder_subtree_range(&expected);
                        qb.push("NOT (d.folder_path COLLATE \"C\" = ")
                            .push_bind(expected)
                            .push(" OR (d.folder_path COLLATE \"C\" >= ")
                            .push_bind(lo)
                            .push(" AND d.folder_path COLLATE \"C\" < ")
                            .push_bind(hi)
                            .push("))");
                    }
                }
                _ => {
                    qb.push("FALSE");
                }
            }
        }
        "created_at" | "updated_at" => {
            let col = if key_lower == "created_at" {
                "d.created_at"
            } else {
                "d.updated_at"
            };
            match rule.operator {
                Op::Exists | Op::IsNotEmpty => {
                    qb.push("TRUE");
                }
                Op::NotExists | Op::IsEmpty => {
                    qb.push("FALSE");
                }
                _ => {
                    let Some(target) = parse_timestamp_rule_bounds(trimmed) else {
                        qb.push("FALSE");
                        return;
                    };
                    match target {
                        TimestampRuleTarget::DayRange {
                            start,
                            end_exclusive,
                        } => match rule.operator {
                            Op::Equals => {
                                qb.push("(")
                                    .push(col)
                                    .push(" >= ")
                                    .push_bind(start)
                                    .push(" AND ")
                                    .push(col)
                                    .push(" < ")
                                    .push_bind(end_exclusive)
                                    .push(")");
                            }
                            Op::NotEquals => {
                                qb.push("(")
                                    .push(col)
                                    .push(" < ")
                                    .push_bind(start)
                                    .push(" OR ")
                                    .push(col)
                                    .push(" >= ")
                                    .push_bind(end_exclusive)
                                    .push(")");
                            }
                            Op::Gt => {
                                qb.push(col).push(" >= ").push_bind(end_exclusive);
                            }
                            Op::Gte => {
                                qb.push(col).push(" >= ").push_bind(start);
                            }
                            Op::Lt => {
                                qb.push(col).push(" < ").push_bind(start);
                            }
                            Op::Lte => {
                                qb.push(col).push(" < ").push_bind(end_exclusive);
                            }
                            _ => {
                                qb.push("FALSE");
                            }
                        },
                        TimestampRuleTarget::Exact(ts) => match rule.operator {
                            Op::Equals => {
                                qb.push(col).push(" = ").push_bind(ts);
                            }
                            Op::NotEquals => {
                                qb.push(col).push(" <> ").push_bind(ts);
                            }
                            Op::Gt => {
                                qb.push(col).push(" > ").push_bind(ts);
                            }
                            Op::Gte => {
                                qb.push(col).push(" >= ").push_bind(ts);
                            }
                            Op::Lt => {
                                qb.push(col).push(" < ").push_bind(ts);
                            }
                            Op::Lte => {
                                qb.push(col).push(" <= ").push_bind(ts);
                            }
                            _ => {
                                qb.push("FALSE");
                            }
                        },
                    }
                }
            }
        }
        _ => match rule.operator {
            Op::Exists => {
                qb.push(
                    "EXISTS (SELECT 1 FROM document_property_values p \
                     WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                )
                .push_bind(key_lower)
                .push(")");
            }
            Op::NotExists => {
                qb.push(
                    "NOT EXISTS (SELECT 1 FROM document_property_values p \
                     WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                )
                .push_bind(key_lower)
                .push(")");
            }
            Op::IsNotEmpty => {
                qb.push(
                    "EXISTS (SELECT 1 FROM document_property_values p \
                     WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                )
                .push_bind(key_lower)
                .push(" AND NOT p.is_empty)");
            }
            Op::IsEmpty => {
                qb.push(
                    "NOT EXISTS (SELECT 1 FROM document_property_values p \
                     WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                )
                .push_bind(key_lower)
                .push(" AND NOT p.is_empty)");
            }
            Op::Equals | Op::NotEquals => {
                let negated = rule.operator == Op::NotEquals;
                let trimmed_owned = trimmed.to_string();
                let is_short_text = val_lower.chars().count() <= 255;
                let needs_ref_branch = !trimmed_owned.is_ascii();
                let is_short_ref = trimmed_owned.chars().count() <= 255;
                let push_text_select = |qb: &mut QueryBuilder<sqlx::Postgres>,
                                        key: &str,
                                        val: &str,
                                        correlated: bool| {
                    if correlated {
                        qb.push(
                            "NOT EXISTS (SELECT 1 FROM document_property_values p \
                             WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                        );
                    } else {
                        qb.push(
                            "SELECT p.document_id FROM document_property_values p \
                             WHERE p.prop_name_lower COLLATE \"C\" = ",
                        );
                    }
                    qb.push_bind(key.to_owned())
                        .push(" AND p.text_val_lower IS NOT NULL AND p.text_only");
                    if is_short_text {
                        qb.push(" AND left(p.text_val_lower, 256) COLLATE \"C\" = ")
                            .push_bind(val.to_owned());
                    } else {
                        qb.push(" AND left(p.text_val_lower, 256) COLLATE \"C\" = ")
                            .push_bind(dpv_prefix(val))
                            .push(" AND p.text_val_lower COLLATE \"C\" = ")
                            .push_bind(val.to_owned());
                    }
                    if correlated {
                        qb.push(")");
                    }
                    if needs_ref_branch {
                        if correlated {
                            qb.push(
                                " AND NOT EXISTS (SELECT 1 FROM document_property_values p \
                                 WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                            );
                        } else {
                            qb.push(
                                " UNION ALL SELECT p.document_id FROM document_property_values p \
                                 WHERE p.prop_name_lower COLLATE \"C\" = ",
                            );
                        }
                        qb.push_bind(key.to_owned())
                            .push(" AND p.ref_val IS NOT NULL");
                        if is_short_ref {
                            qb.push(" AND left(p.ref_val, 256) COLLATE \"C\" = ")
                                .push_bind(trimmed_owned.clone());
                        } else {
                            qb.push(" AND left(p.ref_val, 256) COLLATE \"C\" = ")
                                .push_bind(dpv_prefix(&trimmed_owned))
                                .push(" AND p.ref_val COLLATE \"C\" = ")
                                .push_bind(trimmed_owned.clone());
                        }
                        if correlated {
                            qb.push(")");
                        }
                    }
                };
                if negated {
                    qb.push("(");
                    if val_lower == "true" || val_lower == "false" {
                        let bool_val = val_lower == "true";
                        qb.push(
                            "NOT EXISTS (SELECT 1 FROM document_property_values p \
                             WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.bool_val IS NOT NULL AND p.bool_val = ")
                        .push_bind(bool_val)
                        .push(") AND ");
                        push_text_select(qb, &key_lower, &val_lower, true);
                    } else if let Ok(num) = trimmed.parse::<f64>()
                        && num.is_finite()
                    {
                        let lo = num - NUMERIC_EPSILON;
                        let hi = num + NUMERIC_EPSILON;
                        qb.push(
                            "NOT EXISTS (SELECT 1 FROM document_property_values p \
                             WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.num_val IS NOT NULL AND p.num_val >= ")
                        .push_bind(lo)
                        .push(" AND p.num_val <= ")
                        .push_bind(hi)
                        .push(
                            ") AND NOT EXISTS (SELECT 1 FROM document_property_values p \
                             WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" = ")
                        .push_bind(trimmed_owned.clone())
                        .push(") AND ");
                        push_text_select(qb, &key_lower, &val_lower, true);
                    } else {
                        qb.push(
                            "NOT EXISTS (SELECT 1 FROM document_property_values p \
                             WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" = ")
                        .push_bind(trimmed_owned.clone())
                        .push(") AND ");
                        push_text_select(qb, &key_lower, &val_lower, true);
                    }
                    qb.push(")");
                } else {
                    qb.push("d.id IN (");
                    if val_lower == "true" || val_lower == "false" {
                        let bool_val = val_lower == "true";
                        qb.push(
                            "SELECT p.document_id FROM document_property_values p \
                             WHERE p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.bool_val IS NOT NULL AND p.bool_val = ")
                        .push_bind(bool_val)
                        .push(" UNION ALL ");
                        push_text_select(qb, &key_lower, &val_lower, false);
                    } else if let Ok(num) = trimmed.parse::<f64>()
                        && num.is_finite()
                    {
                        let lo = num - NUMERIC_EPSILON;
                        let hi = num + NUMERIC_EPSILON;
                        qb.push(
                            "SELECT p.document_id FROM document_property_values p \
                             WHERE p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.num_val IS NOT NULL AND p.num_val >= ")
                        .push_bind(lo)
                        .push(" AND p.num_val <= ")
                        .push_bind(hi)
                        .push(
                            " UNION ALL SELECT p.document_id FROM document_property_values p \
                             WHERE p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" = ")
                        .push_bind(trimmed_owned.clone())
                        .push(" UNION ALL ");
                        push_text_select(qb, &key_lower, &val_lower, false);
                    } else {
                        qb.push(
                            "SELECT p.document_id FROM document_property_values p \
                             WHERE p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" = ")
                        .push_bind(trimmed_owned.clone())
                        .push(" UNION ALL ");
                        push_text_select(qb, &key_lower, &val_lower, false);
                    }
                    qb.push(")");
                }
            }
            Op::Contains | Op::NotContains => {
                if val_lower.is_empty() {
                    qb.push(if rule.operator == Op::Contains {
                        "FALSE"
                    } else {
                        "TRUE"
                    });
                } else {
                    let pattern = escape_like_pattern(&val_lower);
                    if rule.operator == Op::NotContains {
                        qb.push(
                            "(NOT EXISTS (SELECT 1 FROM document_property_values p \
                              WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.text_val_lower IS NOT NULL AND p.text_val_lower LIKE ")
                        .push_bind(pattern.clone())
                        .push(
                            " ESCAPE '\\') AND NOT EXISTS (SELECT 1 FROM document_property_values p \
                              WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower)
                        .push(" AND p.list_search IS NOT NULL AND p.list_search LIKE ")
                        .push_bind(pattern.clone())
                        .push(" ESCAPE '\\' AND EXISTS (SELECT 1 FROM unnest(p.list_vals) AS item WHERE item LIKE ")
                        .push_bind(pattern)
                        .push(" ESCAPE '\\')))");
                    } else {
                        qb.push(
                            "d.id IN (SELECT p.document_id FROM document_property_values p \
                              WHERE p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower.clone())
                        .push(" AND p.text_val_lower IS NOT NULL AND p.text_val_lower LIKE ")
                        .push_bind(pattern.clone())
                        .push(
                            " ESCAPE '\\' UNION ALL SELECT p.document_id FROM document_property_values p \
                              WHERE p.prop_name_lower COLLATE \"C\" = ",
                        )
                        .push_bind(key_lower)
                        .push(" AND p.list_search IS NOT NULL AND p.list_search LIKE ")
                        .push_bind(pattern.clone())
                        .push(" ESCAPE '\\' AND EXISTS (SELECT 1 FROM unnest(p.list_vals) AS item WHERE item LIKE ")
                        .push_bind(pattern)
                        .push(" ESCAPE '\\'))");
                    }
                }
            }
            Op::Includes | Op::NotIncludes => {
                if val_lower.is_empty() {
                    qb.push(if rule.operator == Op::Includes {
                        "FALSE"
                    } else {
                        "TRUE"
                    });
                } else {
                    if rule.operator == Op::NotIncludes {
                        qb.push("NOT ");
                    }
                    qb.push(
                        "EXISTS (SELECT 1 FROM document_property_values p \
                         WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                    )
                    .push_bind(key_lower)
                    .push(" AND p.list_vals IS NOT NULL AND p.list_vals @> ARRAY[")
                    .push_bind(val_lower)
                    .push("]::text[])");
                }
            }
            Op::Gt | Op::Gte | Op::Lt | Op::Lte => {
                let sql_op = match rule.operator {
                    Op::Gt => ">",
                    Op::Gte => ">=",
                    Op::Lt => "<",
                    Op::Lte => "<=",
                    _ => unreachable!(),
                };
                if let Ok(num) = trimmed.parse::<f64>()
                    && num.is_finite()
                {
                    qb.push(
                        "d.id IN (SELECT p.document_id FROM document_property_values p \
                          WHERE p.prop_name_lower COLLATE \"C\" = ",
                    )
                    .push_bind(key_lower.clone())
                    .push(" AND p.num_val IS NOT NULL AND p.num_val ")
                    .push(sql_op)
                    .push(" ")
                    .push_bind(num)
                    .push(
                        " UNION ALL SELECT p.document_id FROM document_property_values p \
                          WHERE p.prop_name_lower COLLATE \"C\" = ",
                    )
                    .push_bind(key_lower)
                    .push(" AND p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" ")
                    .push(sql_op)
                    .push(" ")
                    .push_bind(trimmed.to_string())
                    .push(")");
                } else if !trimmed.is_empty() {
                    qb.push(
                        "EXISTS (SELECT 1 FROM document_property_values p \
                         WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                    )
                    .push_bind(key_lower)
                    .push(" AND p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" ")
                    .push(sql_op)
                    .push(" ")
                    .push_bind(trimmed.to_string())
                    .push(")");
                } else {
                    qb.push("FALSE");
                }
            }
        },
    }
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

pub(super) fn folder_property_schema_from_row(
    row: &PgRow,
) -> RepositoryResult<FolderPropertySchemaRecord> {
    let raw_schema = column::<Json<Value>>(row, "schema")?.0;
    let entries: Vec<PropertySchemaEntry> = serde_json::from_value(raw_schema).map_err(
        RepositoryError::corrupt("Stored folder property schema is invalid"),
    )?;
    let version = u64::try_from(column::<i64>(row, "version")?).map_err(
        RepositoryError::corrupt("Stored folder property schema version is negative"),
    )?;
    let updated_at: DateTime<Utc> = column(row, "updated_at")?;
    Ok(FolderPropertySchemaRecord {
        folder_key: column(row, "folder_key")?,
        entries,
        version,
        updated_at: updated_at.to_rfc3339(),
    })
}

pub(super) fn folder_property_schemas_from_json(
    raw: &Value,
) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
    let items = raw.as_array().ok_or_else(|| {
        RepositoryError::corrupt("Stored folder property schema list is invalid")("expected array")
    })?;
    let mut records = Vec::with_capacity(items.len());
    for item in items {
        let folder_key = item
            .get("folder_key")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                RepositoryError::corrupt("Stored folder property schema is missing folder_key")(
                    "missing folder_key",
                )
            })?
            .to_owned();
        let raw_schema = item.get("schema").cloned().ok_or_else(|| {
            RepositoryError::corrupt("Stored folder property schema is missing schema")(
                "missing schema",
            )
        })?;
        let entries: Vec<PropertySchemaEntry> = serde_json::from_value(raw_schema).map_err(
            RepositoryError::corrupt("Stored folder property schema is invalid"),
        )?;
        let raw_version = item.get("version").and_then(Value::as_i64).ok_or_else(|| {
            RepositoryError::corrupt("Stored folder property schema version is missing")(
                "missing version",
            )
        })?;
        let version = u64::try_from(raw_version).map_err(RepositoryError::corrupt(
            "Stored folder property schema version is negative",
        ))?;
        let updated_at = item
            .get("updated_at")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        records.push(FolderPropertySchemaRecord {
            folder_key,
            entries,
            version,
            updated_at,
        });
    }
    Ok(records)
}

async fn load_all_folder_property_schemas_in_tx(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
    let rows = sqlx::query(
        "SELECT folder_key, schema, version, updated_at \
         FROM folder_property_schemas \
         ORDER BY folder_key ASC",
    )
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to load folder property schemas",
    ))?;
    rows.iter().map(folder_property_schema_from_row).collect()
}

async fn folder_subtrees_have_pages_in_tx(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    folder_keys: &[String],
) -> RepositoryResult<bool> {
    if folder_keys.is_empty() {
        return Ok(false);
    }
    let mut lo_keys = Vec::with_capacity(folder_keys.len());
    let mut hi_keys = Vec::with_capacity(folder_keys.len());
    for key in folder_keys {
        let (lo, hi) = folder_subtree_range(key);
        lo_keys.push(lo);
        hi_keys.push(hi);
    }
    let row = sqlx::query(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM unnest($1::text[], $2::text[], $3::text[]) AS target(exact_key, lo_key, hi_key) \
             WHERE EXISTS ( \
                 SELECT 1 \
                 FROM documents d \
                 WHERE d.deleted_at IS NULL \
                   AND d.properties->>'content_type' = 'page' \
                   AND NULLIF(d.properties->>'parent', '') IS NULL \
                   AND d.folder_path COLLATE \"C\" = target.exact_key \
             ) OR EXISTS ( \
                 SELECT 1 \
                 FROM documents d \
                 WHERE d.deleted_at IS NULL \
                   AND d.properties->>'content_type' = 'page' \
                   AND NULLIF(d.properties->>'parent', '') IS NULL \
                   AND d.folder_path COLLATE \"C\" >= target.lo_key \
                   AND d.folder_path COLLATE \"C\" < target.hi_key \
             ) \
         ) AS has_pages",
    )
    .bind(folder_keys)
    .bind(&lo_keys)
    .bind(&hi_keys)
    .fetch_one(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to check folder subtree documents",
    ))?;
    column(&row, "has_pages")
}
fn dpv_prefix(value: &str) -> String {
    value.chars().take(256).collect()
}
fn is_non_empty_yrs_snapshot(snapshot: &[u8]) -> bool {
    !snapshot.is_empty() && snapshot != [0, 0]
}
fn scheduled_automation_json(automation: &ScheduledAutomation, now: DateTime<Utc>) -> Value {
    let next = learnt_schedule(&automation.definition, now);
    serde_json::json!({
        "id": automation.id,
        "definition": automation.definition,
        "every_minutes": automation.every_minutes,
        "next_run_at": next.at,
        "schedule_error": next.error,
        "anchor_at": now,
    })
}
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
            "->'parent', 'owner_user_id', ",
            $row,
            "->'owner_user_id', 'width', ",
            $row,
            "->'width')), ",
            $row,
            ")"
        )
    };
}
const APPEND_UPDATE_TYPING: &str = "WITH perm_ok AS MATERIALIZED ( \
         SELECT 1 FROM access_generation \
         WHERE $7::bigint IS NOT NULL AND id = TRUE AND generation = $7 \
         FOR SHARE \
     ), \
     live AS ( \
         SELECT id, state_current, author_id IS NULL AS unauthored \
         FROM documents \
         WHERE id = $1 AND created_at = $5 AND deleted_at IS NULL \
           AND ($7::bigint IS NULL OR EXISTS (SELECT 1 FROM perm_ok)) \
           AND ($8::bigint IS NULL OR snapshot_epoch = $8) \
           AND snapshot_epoch = $9 \
           AND COALESCE(( \
               SELECT id FROM document_updates WHERE document_id = $1 ORDER BY id DESC LIMIT 1 \
           ), 0) <= $4 \
         FOR NO KEY UPDATE \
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
     row_update AS ( \
         UPDATE documents SET state_current = false, \
             author_id = COALESCE(documents.author_id, $2), \
             updated_at = now(), \
             crdt_clients = COALESCE($6::jsonb, '{}'::jsonb) || documents.crdt_clients \
         FROM live \
         WHERE documents.id = live.id AND EXISTS (SELECT 1 FROM event) \
           AND (live.state_current OR live.unauthored OR $6::jsonb IS NOT NULL) \
     ) \
     SELECT event.id, event.created_at FROM event";

const APPEND_UPDATE: &str = concat!(
    "WITH perm_ok AS MATERIALIZED ( \
         SELECT 1 FROM access_generation \
         WHERE $11::bigint IS NOT NULL AND id = TRUE AND generation = $11 \
         FOR SHARE \
     ), \
     live AS ( \
         SELECT id, state_current, author_id IS NULL AS unauthored, \
                properties AS old_properties \
         FROM documents \
         WHERE id = $1 AND created_at = $6 AND deleted_at IS NULL \
           AND ($11::bigint IS NULL OR EXISTS (SELECT 1 FROM perm_ok)) \
           AND ($12::bigint IS NULL OR snapshot_epoch = $12) \
           AND snapshot_epoch = $13 \
           AND COALESCE(( \
               SELECT id FROM document_updates WHERE document_id = $1 ORDER BY id DESC LIMIT 1 \
           ), 0) <= $4 \
         FOR NO KEY UPDATE \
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
             (document_id, automation_id, author_id, definition, every_minutes, anchor_at) \
         SELECT $1, entry->>'id', $2, entry->'definition', \
                (entry->>'every_minutes')::integer, \
                (entry->>'anchor_at')::timestamptz \
         FROM event, jsonb_array_elements($9::jsonb) AS entry \
         ON CONFLICT (document_id, automation_id) DO UPDATE SET \
             author_id = EXCLUDED.author_id, \
             definition = EXCLUDED.definition, \
             every_minutes = EXCLUDED.every_minutes, \
             anchor_at = EXCLUDED.anchor_at \
         WHERE document_automations.definition IS DISTINCT FROM EXCLUDED.definition \
         RETURNING automation_id \
     ), \
     cleared_schedules AS ( \
         DELETE FROM active_automation_schedules target \
         USING scheduled s, jsonb_array_elements($9::jsonb) AS entry \
         WHERE target.document_id = $1 \
           AND target.automation_id = s.automation_id \
           AND entry->>'id' = s.automation_id \
           AND (entry->>'next_run_at') IS NULL \
           AND (entry->>'schedule_error') IS NULL \
     ), \
     upserted_schedules AS ( \
         INSERT INTO active_automation_schedules \
             (document_id, automation_id, next_run_at, schedule_error) \
         SELECT $1, s.automation_id, \
                (entry->>'next_run_at')::timestamptz, \
                entry->>'schedule_error' \
         FROM scheduled s \
         JOIN jsonb_array_elements($9::jsonb) AS entry \
           ON entry->>'id' = s.automation_id \
         WHERE (entry->>'next_run_at') IS NOT NULL \
            OR (entry->>'schedule_error') IS NOT NULL \
         ON CONFLICT (document_id, automation_id) DO UPDATE SET \
             next_run_at = EXCLUDED.next_run_at, \
             schedule_error = EXCLUDED.schedule_error \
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
     SELECT event.id, event.created_at, \
            live.old_properties->>'content_type' AS content_type, \
            live.old_properties->>'folder' AS folder, \
            live.old_properties->>'parent' AS parent, \
            (live.old_properties IS DISTINCT FROM ",
    projected_properties!("live.old_properties"),
    ") AS properties_changed, \
            CASE WHEN $5::jsonb IS NOT NULL \
                  AND live.old_properties->>'content_type' = 'page' \
                  AND NULLIF(btrim(COALESCE(live.old_properties->>'parent', ''), E' \\t\\n\\r'), '') IS NULL \
                  AND NULLIF(btrim(COALESCE(live.old_properties->>'folder', ''), E' \\t\\n\\r'), '') IS NOT NULL \
                  AND EXISTS (SELECT 1 FROM folder_property_schemas) \
                 THEN COALESCE( \
                     (SELECT jsonb_agg( \
                          jsonb_build_object( \
                              'folder_key', s.folder_key, \
                              'schema', s.schema, \
                              'version', s.version, \
                              'updated_at', s.updated_at \
                          ) ORDER BY s.folder_key ASC \
                      ) \
                      FROM ( \
                          SELECT array_remove( \
                              string_to_array( \
                                  btrim(btrim(COALESCE(live.old_properties->>'folder', ''), E' \\t\\n\\r'), '/'), \
                                  '/' \
                              ), \
                              '' \
                          ) AS parts \
                      ) p \
                      CROSS JOIN LATERAL generate_subscripts(p.parts, 1) AS i \
                      JOIN folder_property_schemas s \
                        ON s.folder_key = array_to_string(p.parts[1:i], '/')), \
                     '[]'::jsonb \
                 ) \
                 ELSE '[]'::jsonb \
            END AS schemas \
     FROM event JOIN live ON TRUE"
);

pub(super) async fn mark_triggers_indexed_in_tx(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    updated_at: DateTime<Utc>,
) -> RepositoryResult<()> {
    sqlx::query(
        "INSERT INTO document_trigger_index (document_id, indexed, updated_at) \
         VALUES ($1, true, $2) \
         ON CONFLICT (document_id) DO UPDATE SET \
             indexed = true, \
             updated_at = GREATEST(document_trigger_index.updated_at, EXCLUDED.updated_at)",
    )
    .bind(document_id.as_uuid())
    .bind(updated_at)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to mark document trigger index",
    ))?;
    Ok(())
}

pub(super) async fn sync_automation_trigger_subscriptions(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    automations: &[ScheduledAutomation],
) -> RepositoryResult<()> {
    sqlx::query("DELETE FROM automation_trigger_subscriptions WHERE document_id = $1")
        .bind(document_id.as_uuid())
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to clear stale automation trigger subscriptions",
        ))?;
    let mut auto_ids: Vec<String> = Vec::new();
    let mut owner_kinds: Vec<String> = Vec::new();
    let mut owner_ids: Vec<String> = Vec::new();
    let mut trigger_kinds: Vec<String> = Vec::new();
    let mut match_scopes: Vec<String> = Vec::new();
    let mut inputs_jsons: Vec<String> = Vec::new();
    for auto in automations {
        for sub in &auto.trigger_subscriptions {
            auto_ids.push(auto.id.clone());
            owner_kinds.push(sub.target_owner_kind.as_str().to_owned());
            owner_ids.push(sub.target_owner_id.clone());
            trigger_kinds.push(sub.trigger_kind.clone());
            match_scopes.push(sub.match_scope.as_str().to_owned());
            inputs_jsons.push(sub.inputs_json.clone());
        }
    }
    if auto_ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO automation_trigger_subscriptions \
             (document_id, automation_id, target_owner_kind, target_owner_id, \
              trigger_kind, match_scope, inputs_json) \
         SELECT $1, entry.automation_id, entry.owner_kind, entry.owner_id, \
                entry.trigger_kind, entry.match_scope, entry.inputs_json \
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) \
              AS entry(automation_id, owner_kind, owner_id, trigger_kind, match_scope, inputs_json) \
         ON CONFLICT DO NOTHING",
    )
    .bind(document_id.as_uuid())
    .bind(&auto_ids)
    .bind(&owner_kinds)
    .bind(&owner_ids)
    .bind(&trigger_kinds)
    .bind(&match_scopes)
    .bind(&inputs_jsons)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to upsert automation trigger subscriptions",
    ))?;
    Ok(())
}

pub(super) fn unresolved_trigger_source_ids(projection: &DocumentTriggerProjection) -> Vec<Uuid> {
    let mut ids: BTreeSet<Uuid> = BTreeSet::new();
    for trig in &projection.triggers {
        if trig.fire_at_ms.is_some() {
            continue;
        }
        for dep in &trig.dependencies {
            let TriggerDependency::DocumentProperty {
                document_id: src_doc_str,
                ..
            } = dep;
            if let Ok(src_doc) = DocumentId::parse(src_doc_str) {
                ids.insert(src_doc.as_uuid());
            }
        }
    }
    ids.into_iter().collect()
}

pub(super) async fn load_trigger_source_properties_for_share(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    source_ids: &[Uuid],
) -> RepositoryResult<HashMap<DocumentId, Value>> {
    if source_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT id, properties FROM documents \
         WHERE id = ANY($1) AND deleted_at IS NULL \
         ORDER BY id \
         FOR SHARE",
    )
    .bind(source_ids)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to read trigger dependency source documents",
    ))?;
    let mut source_props = HashMap::with_capacity(rows.len());
    for row in &rows {
        let doc_id = DocumentId::from(column::<Uuid>(row, "id")?);
        let props = column::<Json<Value>>(row, "properties")?.0;
        source_props.insert(doc_id, props);
    }
    Ok(source_props)
}

pub(super) async fn lock_document_and_dependent_triggers(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_ids: &[Uuid],
) -> RepositoryResult<()> {
    if document_ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "WITH target_keys AS ( \
             SELECT document_id, owner_kind, owner_id, trigger_kind, slot_key \
             FROM document_triggers \
             WHERE document_id = ANY($1) \
             UNION \
             SELECT document_id, owner_kind, owner_id, trigger_kind, slot_key \
             FROM document_trigger_dependencies \
             WHERE source_document_id = ANY($1) \
         ) \
         SELECT t.document_id \
         FROM document_triggers t \
         JOIN target_keys k \
           ON k.document_id = t.document_id \
          AND k.owner_kind = t.owner_kind \
          AND k.owner_id = t.owner_id \
          AND k.trigger_kind = t.trigger_kind \
          AND k.slot_key = t.slot_key \
         ORDER BY t.document_id, t.owner_kind, t.owner_id, t.trigger_kind, t.slot_key \
         FOR UPDATE OF t",
    )
    .bind(document_ids)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to lock document and dependent triggers",
    ))?;
    Ok(())
}

pub(super) async fn sync_document_triggers(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    projection: &DocumentTriggerProjection,
    source_props: &HashMap<DocumentId, Value>,
    now: DateTime<Utc>,
    suppress_past_on_insert: bool,
    restore_from_firings: bool,
) -> RepositoryResult<()> {
    let mut resolved_projection = projection.clone();
    if !source_props.is_empty() {
        let registry = TriggerRegistry::global();
        for trig in &mut resolved_projection.triggers {
            if trig.fire_at_ms.is_some() {
                continue;
            }
            for dep in &trig.dependencies {
                let TriggerDependency::DocumentProperty {
                    document_id: src_doc_str,
                    property,
                } = dep;
                let Ok(src_doc) = DocumentId::parse(src_doc_str) else {
                    continue;
                };
                let Some(props) = source_props.get(&src_doc).and_then(Value::as_object) else {
                    continue;
                };
                if let Some((ms, occ)) =
                    registry.resolve_property_dependency(&trig.trigger_kind, props, property)
                {
                    trig.fire_at_ms = Some(ms);
                    trig.occurrence_key = Some(occ);
                    trig.recompute_spec_hash();
                    break;
                }
            }
        }
    }

    let trigger_rows = sqlx::query(
        "SELECT owner_kind, owner_id, trigger_kind, slot_key, \
                fire_at, occurrence_key, last_fired_occurrence_key, last_fired_at, spec_hash \
         FROM document_triggers \
         WHERE document_id = $1 \
         ORDER BY owner_kind, owner_id, trigger_kind, slot_key \
         FOR UPDATE",
    )
    .bind(document_id.as_uuid())
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to read existing document triggers",
    ))?;
    let mut existing_triggers: Vec<ExistingTriggerState> = Vec::with_capacity(trigger_rows.len());
    let mut seen_trigger_keys: HashSet<TriggerKey> = HashSet::with_capacity(trigger_rows.len());
    for row in &trigger_rows {
        let kind_str: String = column(row, "owner_kind")?;
        let Some(owner_kind) = TriggerOwnerKind::parse(&kind_str) else {
            continue;
        };
        let key = TriggerKey {
            owner_kind,
            owner_id: column(row, "owner_id")?,
            trigger_kind: column(row, "trigger_kind")?,
            slot_key: column(row, "slot_key")?,
        };
        seen_trigger_keys.insert(key.clone());
        existing_triggers.push(ExistingTriggerState {
            key,
            fire_at_ms: column::<Option<DateTime<Utc>>>(row, "fire_at")?
                .map(|at| at.timestamp_millis()),
            occurrence_key: column(row, "occurrence_key")?,
            last_fired_occurrence_key: column(row, "last_fired_occurrence_key")?,
            last_fired_at_ms: column::<Option<DateTime<Utc>>>(row, "last_fired_at")?
                .map(|at| at.timestamp_millis()),
            spec_hash: column(row, "spec_hash")?,
        });
    }
    if restore_from_firings {
        let firing_rows = sqlx::query(
            "SELECT owner_kind, owner_id, trigger_kind, slot_key, \
                    last_fired_occurrence_key, last_fired_at \
             FROM document_trigger_firings \
             WHERE document_id = $1 \
             ORDER BY owner_kind, owner_id, trigger_kind, slot_key",
        )
        .bind(document_id.as_uuid())
        .fetch_all(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read document trigger firing history",
        ))?;
        for row in &firing_rows {
            let kind_str: String = column(row, "owner_kind")?;
            let Some(owner_kind) = TriggerOwnerKind::parse(&kind_str) else {
                continue;
            };
            let key = TriggerKey {
                owner_kind,
                owner_id: column(row, "owner_id")?,
                trigger_kind: column(row, "trigger_kind")?,
                slot_key: column(row, "slot_key")?,
            };
            if !seen_trigger_keys.insert(key.clone()) {
                continue;
            }
            let last_fired_occ: Option<String> = column(row, "last_fired_occurrence_key")?;
            let last_fired_at_ms = column::<Option<DateTime<Utc>>>(row, "last_fired_at")?
                .map(|at| at.timestamp_millis());
            existing_triggers.push(ExistingTriggerState {
                key,
                fire_at_ms: None,
                occurrence_key: last_fired_occ.clone(),
                last_fired_occurrence_key: last_fired_occ,
                last_fired_at_ms,
                spec_hash: "\0restore".to_owned(),
            });
        }
    }

    let owner_rows = sqlx::query(
        "SELECT owner_kind, owner_id \
         FROM document_trigger_owners \
         WHERE document_id = $1 \
         ORDER BY owner_kind, owner_id \
         FOR UPDATE",
    )
    .bind(document_id.as_uuid())
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to read existing document trigger owners",
    ))?;
    let mut existing_owners: Vec<(TriggerOwnerKind, String)> = Vec::with_capacity(owner_rows.len());
    for row in &owner_rows {
        let kind_str: String = column(row, "owner_kind")?;
        let owner_id: String = column(row, "owner_id")?;
        if let Some(kind) = TriggerOwnerKind::parse(&kind_str) {
            existing_owners.push((kind, owner_id));
        }
    }

    let plan = reconcile_triggers(
        &existing_owners,
        &existing_triggers,
        &resolved_projection,
        now.timestamp_millis(),
        suppress_past_on_insert,
    );

    if !plan.remove_owners.is_empty() {
        let rm_kinds: Vec<String> = plan
            .remove_owners
            .iter()
            .map(|(kind, _)| kind.as_str().to_owned())
            .collect();
        let rm_ids: Vec<String> = plan
            .remove_owners
            .iter()
            .map(|(_, id)| id.clone())
            .collect();
        sqlx::query(
            "DELETE FROM document_trigger_owners target \
             USING unnest($2::text[], $3::text[]) AS rm(owner_kind, owner_id) \
             WHERE target.document_id = $1 \
               AND target.owner_kind = rm.owner_kind \
               AND target.owner_id = rm.owner_id",
        )
        .bind(document_id.as_uuid())
        .bind(&rm_kinds)
        .bind(&rm_ids)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete removed document trigger owners",
        ))?;
        sqlx::query(
            "DELETE FROM document_trigger_firings target \
             USING unnest($2::text[], $3::text[]) AS rm(owner_kind, owner_id) \
             WHERE target.document_id = $1 \
               AND target.owner_kind = rm.owner_kind \
               AND target.owner_id = rm.owner_id",
        )
        .bind(document_id.as_uuid())
        .bind(&rm_kinds)
        .bind(&rm_ids)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete firing history for removed trigger owners",
        ))?;
    }

    if !plan.remove_triggers.is_empty() {
        let rm_kinds: Vec<String> = plan
            .remove_triggers
            .iter()
            .map(|key| key.owner_kind.as_str().to_owned())
            .collect();
        let rm_ids: Vec<String> = plan
            .remove_triggers
            .iter()
            .map(|key| key.owner_id.clone())
            .collect();
        let rm_tks: Vec<String> = plan
            .remove_triggers
            .iter()
            .map(|key| key.trigger_kind.clone())
            .collect();
        let rm_slots: Vec<String> = plan
            .remove_triggers
            .iter()
            .map(|key| key.slot_key.clone())
            .collect();
        sqlx::query(
            "DELETE FROM document_triggers target \
             USING unnest($2::text[], $3::text[], $4::text[], $5::text[]) \
                   AS rm(owner_kind, owner_id, trigger_kind, slot_key) \
             WHERE target.document_id = $1 \
               AND target.owner_kind = rm.owner_kind \
               AND target.owner_id = rm.owner_id \
               AND target.trigger_kind = rm.trigger_kind \
               AND target.slot_key = rm.slot_key",
        )
        .bind(document_id.as_uuid())
        .bind(&rm_kinds)
        .bind(&rm_ids)
        .bind(&rm_tks)
        .bind(&rm_slots)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete removed document triggers",
        ))?;
        sqlx::query(
            "DELETE FROM document_trigger_firings target \
             USING unnest($2::text[], $3::text[], $4::text[], $5::text[]) \
                   AS rm(owner_kind, owner_id, trigger_kind, slot_key) \
             WHERE target.document_id = $1 \
               AND target.owner_kind = rm.owner_kind \
               AND target.owner_id = rm.owner_id \
               AND target.trigger_kind = rm.trigger_kind \
               AND target.slot_key = rm.slot_key",
        )
        .bind(document_id.as_uuid())
        .bind(&rm_kinds)
        .bind(&rm_ids)
        .bind(&rm_tks)
        .bind(&rm_slots)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete firing history for removed document triggers",
        ))?;
    }

    let removed_owners: HashSet<(TriggerOwnerKind, &str)> = plan
        .remove_owners
        .iter()
        .map(|(kind, id)| (*kind, id.as_str()))
        .collect();
    let removed_recurring_task_ids: Vec<String> = existing_triggers
        .iter()
        .filter(|trig| {
            trig.key.trigger_kind == RECURRING_TASK_DUE_KIND
                && (removed_owners.contains(&(trig.key.owner_kind, trig.key.owner_id.as_str()))
                    || plan.remove_triggers.contains(&trig.key))
        })
        .map(|trig| trig.key.owner_id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if !removed_recurring_task_ids.is_empty() {
        sqlx::query(
            "UPDATE user_notifications \
             SET read_at = COALESCE(read_at, $3) \
             WHERE document_id = $1 \
               AND kind = 'recurring_task_due' \
               AND read_at IS NULL \
               AND action_json->>'block_id' = ANY($2::text[])",
        )
        .bind(document_id.as_uuid())
        .bind(&removed_recurring_task_ids)
        .bind(now)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to dismiss notifications for removed recurring tasks",
        ))?;
    }

    if !plan.upsert_owners.is_empty() {
        let up_kinds: Vec<String> = plan
            .upsert_owners
            .iter()
            .map(|owner| owner.kind.as_str().to_owned())
            .collect();
        let up_ids: Vec<String> = plan
            .upsert_owners
            .iter()
            .map(|owner| owner.id.clone())
            .collect();
        let up_types: Vec<String> = plan
            .upsert_owners
            .iter()
            .map(|owner| owner.owner_type.clone())
            .collect();
        let up_parents: Vec<Option<String>> = plan
            .upsert_owners
            .iter()
            .map(|owner| owner.parent_block_id.clone())
            .collect();
        sqlx::query(
            "INSERT INTO document_trigger_owners \
                 (document_id, owner_kind, owner_id, owner_type, parent_block_id) \
             SELECT $1, entry.owner_kind, entry.owner_id, entry.owner_type, entry.parent_block_id \
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) \
                  AS entry(owner_kind, owner_id, owner_type, parent_block_id) \
             ON CONFLICT (document_id, owner_kind, owner_id) DO UPDATE SET \
                 owner_type = EXCLUDED.owner_type, \
                 parent_block_id = EXCLUDED.parent_block_id \
             WHERE document_trigger_owners.owner_type IS DISTINCT FROM EXCLUDED.owner_type \
                OR document_trigger_owners.parent_block_id IS DISTINCT FROM EXCLUDED.parent_block_id",
        )
        .bind(document_id.as_uuid())
        .bind(&up_kinds)
        .bind(&up_ids)
        .bind(&up_types)
        .bind(&up_parents)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to upsert document trigger owners",
        ))?;
    }

    if !plan.upsert_triggers.is_empty() {
        let len = plan.upsert_triggers.len();
        let mut owner_kinds = Vec::with_capacity(len);
        let mut owner_ids = Vec::with_capacity(len);
        let mut trigger_kinds = Vec::with_capacity(len);
        let mut slot_keys = Vec::with_capacity(len);
        let mut parent_block_ids: Vec<Option<String>> = Vec::with_capacity(len);
        let mut recurrence_kinds = Vec::with_capacity(len);
        let mut recurrence_jsons: Vec<Option<Value>> = Vec::with_capacity(len);
        let mut missed_policies = Vec::with_capacity(len);
        let mut missed_windows: Vec<Option<i64>> = Vec::with_capacity(len);
        let mut localities = Vec::with_capacity(len);
        let mut fire_ats: Vec<Option<DateTime<Utc>>> = Vec::with_capacity(len);
        let mut occ_keys: Vec<Option<String>> = Vec::with_capacity(len);
        let mut last_fired_occ_keys: Vec<Option<String>> = Vec::with_capacity(len);
        let mut last_fired_ats: Vec<Option<DateTime<Utc>>> = Vec::with_capacity(len);
        let mut notification_jsons: Vec<Option<Value>> = Vec::with_capacity(len);
        let mut metadata_jsons: Vec<Option<Value>> = Vec::with_capacity(len);
        let mut spec_hashes = Vec::with_capacity(len);

        let mut dep_owner_kinds = Vec::new();
        let mut dep_owner_ids = Vec::new();
        let mut dep_trigger_kinds = Vec::new();
        let mut dep_slot_keys = Vec::new();
        let mut dep_source_docs: Vec<Uuid> = Vec::new();
        let mut dep_source_props = Vec::new();

        for write in &plan.upsert_triggers {
            let trig = &write.trigger;
            owner_kinds.push(trig.owner.kind.as_str().to_owned());
            owner_ids.push(trig.owner.id.clone());
            trigger_kinds.push(trig.trigger_kind.clone());
            slot_keys.push(trig.slot_key.clone());
            parent_block_ids.push(trig.owner.parent_block_id.clone());
            recurrence_kinds.push(trig.recurrence.kind_str().to_owned());
            recurrence_jsons.push(serde_json::to_value(&trig.recurrence).ok());
            missed_policies.push(trig.missed_policy.kind_str().to_owned());
            missed_windows.push(trig.missed_policy.window_ms());
            localities.push(trig.locality.as_str().to_owned());
            fire_ats.push(trig.fire_at_ms.and_then(DateTime::from_timestamp_millis));
            occ_keys.push(trig.occurrence_key.clone());
            last_fired_occ_keys.push(write.last_fired_occurrence_key.clone());
            last_fired_ats.push(
                write
                    .last_fired_at_ms
                    .and_then(DateTime::from_timestamp_millis),
            );
            notification_jsons.push(
                trig.notification
                    .as_ref()
                    .and_then(|spec| serde_json::to_value(spec).ok()),
            );
            metadata_jsons.push(trig.metadata.clone());
            spec_hashes.push(trig.spec_hash.clone());
            for dep in &trig.dependencies {
                let TriggerDependency::DocumentProperty {
                    document_id: src_doc_str,
                    property,
                } = dep;
                if let Ok(src_doc) = DocumentId::parse(src_doc_str) {
                    dep_owner_kinds.push(trig.owner.kind.as_str().to_owned());
                    dep_owner_ids.push(trig.owner.id.clone());
                    dep_trigger_kinds.push(trig.trigger_kind.clone());
                    dep_slot_keys.push(trig.slot_key.clone());
                    dep_source_docs.push(src_doc.as_uuid());
                    dep_source_props.push(property.clone());
                }
            }
        }

        sqlx::query(
            "INSERT INTO document_triggers ( \
                 document_id, owner_kind, owner_id, trigger_kind, slot_key, parent_block_id, \
                 recurrence_kind, recurrence_json, missed_policy, missed_window_ms, locality, \
                 fire_at, occurrence_key, last_fired_occurrence_key, last_fired_at, \
                 notification_json, metadata_json, spec_hash, updated_at \
             ) \
             SELECT $1, entry.owner_kind, entry.owner_id, entry.trigger_kind, entry.slot_key, \
                    entry.parent_block_id, entry.recurrence_kind, entry.recurrence_json, \
                    entry.missed_policy, entry.missed_window_ms, entry.locality, \
                    entry.fire_at, entry.occurrence_key, entry.last_fired_occurrence_key, \
                    entry.last_fired_at, entry.notification_json, entry.metadata_json, \
                    entry.spec_hash, $19 \
             FROM unnest( \
                 $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], \
                 $7::text[], $8::jsonb[], $9::text[], $10::bigint[], $11::text[], \
                 $12::timestamptz[], $13::text[], $14::text[], $15::timestamptz[], \
                 $16::jsonb[], $17::jsonb[], $18::text[] \
             ) AS entry( \
                 owner_kind, owner_id, trigger_kind, slot_key, parent_block_id, \
                 recurrence_kind, recurrence_json, missed_policy, missed_window_ms, locality, \
                 fire_at, occurrence_key, last_fired_occurrence_key, last_fired_at, \
                 notification_json, metadata_json, spec_hash \
             ) \
             ON CONFLICT (document_id, owner_kind, owner_id, trigger_kind, slot_key) DO UPDATE SET \
                 parent_block_id = EXCLUDED.parent_block_id, \
                 recurrence_kind = EXCLUDED.recurrence_kind, \
                 recurrence_json = EXCLUDED.recurrence_json, \
                 missed_policy = EXCLUDED.missed_policy, \
                 missed_window_ms = EXCLUDED.missed_window_ms, \
                 locality = EXCLUDED.locality, \
                 fire_at = EXCLUDED.fire_at, \
                 occurrence_key = EXCLUDED.occurrence_key, \
                 last_fired_occurrence_key = EXCLUDED.last_fired_occurrence_key, \
                 last_fired_at = EXCLUDED.last_fired_at, \
                 notification_json = EXCLUDED.notification_json, \
                 metadata_json = EXCLUDED.metadata_json, \
                 spec_hash = EXCLUDED.spec_hash, \
                 updated_at = EXCLUDED.updated_at",
        )
        .bind(document_id.as_uuid())
        .bind(&owner_kinds)
        .bind(&owner_ids)
        .bind(&trigger_kinds)
        .bind(&slot_keys)
        .bind(&parent_block_ids)
        .bind(&recurrence_kinds)
        .bind(&recurrence_jsons)
        .bind(&missed_policies)
        .bind(&missed_windows)
        .bind(&localities)
        .bind(&fire_ats)
        .bind(&occ_keys)
        .bind(&last_fired_occ_keys)
        .bind(&last_fired_ats)
        .bind(&notification_jsons)
        .bind(&metadata_jsons)
        .bind(&spec_hashes)
        .bind(now)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to upsert document triggers",
        ))?;

        sqlx::query(
            "DELETE FROM document_trigger_dependencies target \
             USING unnest($2::text[], $3::text[], $4::text[], $5::text[]) \
                   AS touched(owner_kind, owner_id, trigger_kind, slot_key) \
             WHERE target.document_id = $1 \
               AND target.owner_kind = touched.owner_kind \
               AND target.owner_id = touched.owner_id \
               AND target.trigger_kind = touched.trigger_kind \
               AND target.slot_key = touched.slot_key",
        )
        .bind(document_id.as_uuid())
        .bind(&owner_kinds)
        .bind(&owner_ids)
        .bind(&trigger_kinds)
        .bind(&slot_keys)
        .execute(&mut **transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to clear old document trigger dependencies",
        ))?;

        if !dep_source_docs.is_empty() {
            sqlx::query(
                "INSERT INTO document_trigger_dependencies \
                     (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                      source_document_id, source_property) \
                 SELECT $1, entry.owner_kind, entry.owner_id, entry.trigger_kind, \
                        entry.slot_key, entry.source_document_id, entry.source_property \
                 FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[]) \
                      AS entry(owner_kind, owner_id, trigger_kind, slot_key, source_document_id, source_property) \
                 ON CONFLICT DO NOTHING",
            )
            .bind(document_id.as_uuid())
            .bind(&dep_owner_kinds)
            .bind(&dep_owner_ids)
            .bind(&dep_trigger_kinds)
            .bind(&dep_slot_keys)
            .bind(&dep_source_docs)
            .bind(&dep_source_props)
            .execute(&mut **transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to upsert document trigger dependencies",
            ))?;
        }
    }

    mark_triggers_indexed_in_tx(transaction, document_id, now).await?;
    Ok(())
}

async fn refresh_dependent_triggers_for_map(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    sources: &HashMap<Uuid, (Option<&Value>, DateTime<Utc>)>,
) -> RepositoryResult<()> {
    type DepKey = (Uuid, String, String, String, String);
    if sources.is_empty() {
        return Ok(());
    }
    let source_ids: Vec<Uuid> = sources.keys().copied().collect();
    let rows = sqlx::query(
        "WITH dep_keys AS ( \
             SELECT DISTINCT document_id, owner_kind, owner_id, trigger_kind, slot_key \
             FROM document_trigger_dependencies \
             WHERE source_document_id = ANY($1) \
         ) \
         SELECT t.document_id, t.owner_kind, t.owner_id, t.trigger_kind, t.slot_key, \
                t.parent_block_id, t.recurrence_kind, t.recurrence_json, \
                t.missed_policy, t.missed_window_ms, t.locality, \
                t.fire_at, t.occurrence_key, t.last_fired_occurrence_key, \
                t.notification_json, t.metadata_json, o.owner_type \
         FROM dep_keys k \
         JOIN document_triggers t \
           ON t.document_id = k.document_id \
          AND t.owner_kind = k.owner_kind \
          AND t.owner_id = k.owner_id \
          AND t.trigger_kind = k.trigger_kind \
          AND t.slot_key = k.slot_key \
         JOIN document_trigger_owners o \
           ON o.document_id = t.document_id \
          AND o.owner_kind = t.owner_kind \
          AND o.owner_id = t.owner_id \
         ORDER BY t.document_id, t.owner_kind, t.owner_id, t.trigger_kind, t.slot_key \
         FOR UPDATE OF t",
    )
    .bind(&source_ids)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to query triggers dependent on source documents",
    ))?;
    if rows.is_empty() {
        return Ok(());
    }
    let mut aff_doc_ids = Vec::with_capacity(rows.len());
    let mut aff_owner_kinds = Vec::with_capacity(rows.len());
    let mut aff_owner_ids = Vec::with_capacity(rows.len());
    let mut aff_trigger_kinds = Vec::with_capacity(rows.len());
    let mut aff_slot_keys = Vec::with_capacity(rows.len());
    for row in &rows {
        aff_doc_ids.push(column::<Uuid>(row, "document_id")?);
        aff_owner_kinds.push(column::<String>(row, "owner_kind")?);
        aff_owner_ids.push(column::<String>(row, "owner_id")?);
        aff_trigger_kinds.push(column::<String>(row, "trigger_kind")?);
        aff_slot_keys.push(column::<String>(row, "slot_key")?);
    }
    let dep_rows = sqlx::query(
        "SELECT d.document_id, d.owner_kind, d.owner_id, d.trigger_kind, d.slot_key, \
                d.source_document_id, d.source_property, \
                CASE WHEN s.deleted_at IS NULL THEN s.properties ELSE NULL END AS source_properties \
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[]) \
              AS affected(document_id, owner_kind, owner_id, trigger_kind, slot_key) \
         JOIN document_trigger_dependencies d \
           ON d.document_id = affected.document_id \
          AND d.owner_kind = affected.owner_kind \
          AND d.owner_id = affected.owner_id \
          AND d.trigger_kind = affected.trigger_kind \
          AND d.slot_key = affected.slot_key \
         LEFT JOIN documents s ON s.id = d.source_document_id \
         ORDER BY d.document_id, d.owner_kind, d.owner_id, d.trigger_kind, d.slot_key, \
                  d.source_document_id, d.source_property",
    )
    .bind(&aff_doc_ids)
    .bind(&aff_owner_kinds)
    .bind(&aff_owner_ids)
    .bind(&aff_trigger_kinds)
    .bind(&aff_slot_keys)
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to query full trigger dependency sets",
    ))?;
    let mut deps_by_trigger: HashMap<DepKey, Vec<(Uuid, String, Option<Value>)>> = HashMap::new();
    for dep_row in &dep_rows {
        let key = (
            column::<Uuid>(dep_row, "document_id")?,
            column::<String>(dep_row, "owner_kind")?,
            column::<String>(dep_row, "owner_id")?,
            column::<String>(dep_row, "trigger_kind")?,
            column::<String>(dep_row, "slot_key")?,
        );
        let src_uuid: Uuid = column(dep_row, "source_document_id")?;
        let source_property: String = column(dep_row, "source_property")?;
        let source_properties: Option<Value> =
            column::<Option<Json<Value>>>(dep_row, "source_properties")?.map(|Json(value)| value);
        deps_by_trigger.entry(key).or_default().push((
            src_uuid,
            source_property,
            source_properties,
        ));
    }

    let fallback_now = sources
        .values()
        .map(|(_, ts)| *ts)
        .max()
        .unwrap_or_else(Utc::now);
    let registry = TriggerRegistry::global();
    let mut doc_ids = Vec::new();
    let mut owner_kinds = Vec::new();
    let mut owner_ids = Vec::new();
    let mut trigger_kinds = Vec::new();
    let mut slot_keys = Vec::new();
    let mut fire_ats: Vec<Option<DateTime<Utc>>> = Vec::new();
    let mut occ_keys: Vec<Option<String>> = Vec::new();
    let mut last_fired_occs: Vec<Option<String>> = Vec::new();
    let mut spec_hashes = Vec::new();
    let mut updated_ats = Vec::new();

    for row in &rows {
        let doc_uuid: Uuid = column(row, "document_id")?;
        let owner_kind_str: String = column(row, "owner_kind")?;
        let Some(owner_kind) = TriggerOwnerKind::parse(&owner_kind_str) else {
            continue;
        };
        let owner_id: String = column(row, "owner_id")?;
        let owner_type: String = column(row, "owner_type")?;
        let parent_block_id: Option<String> = column(row, "parent_block_id")?;
        let trigger_kind: String = column(row, "trigger_kind")?;
        let slot_key: String = column(row, "slot_key")?;
        let key = (
            doc_uuid,
            owner_kind_str.clone(),
            owner_id.clone(),
            trigger_kind.clone(),
            slot_key.clone(),
        );
        let Some(trigger_deps) = deps_by_trigger.get(&key) else {
            continue;
        };
        let now = trigger_deps
            .iter()
            .filter_map(|(src_uuid, _, _)| sources.get(src_uuid).map(|(_, ts)| *ts))
            .max()
            .unwrap_or(fallback_now);
        let recurrence_kind: String = column(row, "recurrence_kind")?;
        let recurrence_json: Option<Value> =
            column::<Option<Json<Value>>>(row, "recurrence_json")?.map(|Json(value)| value);
        let recurrence = TriggerRecurrence::from_parts(&recurrence_kind, recurrence_json.as_ref());
        let missed_policy_str: String = column(row, "missed_policy")?;
        let missed_window_ms: Option<i64> = column(row, "missed_window_ms")?;
        let missed_policy = MissedFirePolicy::from_parts(&missed_policy_str, missed_window_ms);
        let locality_str: String = column(row, "locality")?;
        let locality =
            ExecutionLocality::parse(&locality_str).unwrap_or(ExecutionLocality::ServerOnly);
        let old_fire_at: Option<DateTime<Utc>> = column(row, "fire_at")?;
        let old_occ: Option<String> = column(row, "occurrence_key")?;
        let old_last_fired: Option<String> = column(row, "last_fired_occurrence_key")?;
        let notification: Option<TriggerNotificationSpec> =
            column::<Option<Json<Value>>>(row, "notification_json")?
                .and_then(|Json(value)| serde_json::from_value(value).ok());
        let metadata: Option<Value> =
            column::<Option<Json<Value>>>(row, "metadata_json")?.map(|Json(value)| value);

        let mut resolved = None;
        let mut deps = Vec::with_capacity(trigger_deps.len());
        for (src_uuid, source_property, db_props) in trigger_deps {
            deps.push(TriggerDependency::DocumentProperty {
                document_id: DocumentId::from(*src_uuid).to_string(),
                property: source_property.clone(),
            });
            if resolved.is_none() {
                let effective_props = match sources.get(src_uuid) {
                    Some(&(props, _)) => props,
                    None => db_props.as_ref(),
                };
                resolved = effective_props.and_then(Value::as_object).and_then(|map| {
                    registry.resolve_property_dependency(&trigger_kind, map, source_property)
                });
            }
        }
        let refreshed = reconcile_dependency_refresh(
            &recurrence,
            missed_policy,
            old_fire_at.map(|at| at.timestamp_millis()),
            old_occ.as_deref(),
            old_last_fired.as_deref(),
            resolved,
            now.timestamp_millis(),
        );
        if !refreshed.changed {
            continue;
        }
        let owner = TriggerOwner {
            kind: owner_kind,
            id: owner_id.clone(),
            owner_type,
            parent_block_id,
        };
        let spec_hash = compute_spec_hash(
            &owner,
            &trigger_kind,
            &slot_key,
            &recurrence,
            missed_policy,
            locality,
            refreshed.fire_at_ms,
            refreshed.occurrence_key.as_deref(),
            &deps,
            notification.as_ref(),
            metadata.as_ref(),
        );
        doc_ids.push(doc_uuid);
        owner_kinds.push(owner_kind_str);
        owner_ids.push(owner_id);
        trigger_kinds.push(trigger_kind);
        slot_keys.push(slot_key);
        fire_ats.push(
            refreshed
                .fire_at_ms
                .and_then(DateTime::from_timestamp_millis),
        );
        occ_keys.push(refreshed.occurrence_key);
        last_fired_occs.push(refreshed.last_fired_occurrence_key);
        spec_hashes.push(spec_hash);
        updated_ats.push(now);
    }

    if doc_ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "UPDATE document_triggers target \
         SET fire_at = updated.fire_at, \
             occurrence_key = updated.occurrence_key, \
             last_fired_occurrence_key = updated.last_fired_occurrence_key, \
             spec_hash = updated.spec_hash, \
             updated_at = updated.updated_at \
         FROM unnest( \
             $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], \
             $6::timestamptz[], $7::text[], $8::text[], $9::text[], $10::timestamptz[] \
         ) AS updated( \
             document_id, owner_kind, owner_id, trigger_kind, slot_key, \
             fire_at, occurrence_key, last_fired_occurrence_key, spec_hash, updated_at \
         ) \
         WHERE target.document_id = updated.document_id \
           AND target.owner_kind = updated.owner_kind \
           AND target.owner_id = updated.owner_id \
           AND target.trigger_kind = updated.trigger_kind \
           AND target.slot_key = updated.slot_key",
    )
    .bind(&doc_ids)
    .bind(&owner_kinds)
    .bind(&owner_ids)
    .bind(&trigger_kinds)
    .bind(&slot_keys)
    .bind(&fire_ats)
    .bind(&occ_keys)
    .bind(&last_fired_occs)
    .bind(&spec_hashes)
    .bind(&updated_ats)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to update triggers dependent on source documents",
    ))?;
    Ok(())
}

pub(super) async fn refresh_dependent_triggers_for_source(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    source_document_id: DocumentId,
    source_props: Option<&Value>,
    now: DateTime<Utc>,
) -> RepositoryResult<()> {
    let mut sources = HashMap::with_capacity(1);
    sources.insert(source_document_id.as_uuid(), (source_props, now));
    refresh_dependent_triggers_for_map(transaction, &sources).await
}

pub(super) async fn refresh_dependent_triggers_for_sources(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    summaries: &[DocumentSummary],
) -> RepositoryResult<()> {
    let mut sources = HashMap::with_capacity(summaries.len());
    for summary in summaries {
        sources.insert(
            summary.id.as_uuid(),
            (Some(&summary.properties), summary.updated_at),
        );
    }
    refresh_dependent_triggers_for_map(transaction, &sources).await
}
pub(super) const DEFAULT_HISTORY_ARCHIVE_INTERVAL: Duration = Duration::from_mins(10);

const MAX_BLOB_SUMMARY_CACHE_ENTRIES: usize = 512;
const BLOB_SUMMARY_CACHE_TTL: Duration = Duration::from_secs(30);
const BLOCKING_RESTORE_MIN_BYTES: usize = 4096;

fn run_cpu_in_place<R>(f: impl FnOnce() -> R) -> R {
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|handle| handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(f)
    } else {
        f()
    }
}

struct CachedBlobSummary {
    generation: i64,
    cached_at: Instant,
    summary: DocumentSummary,
}

#[derive(Default)]
pub(super) struct BlobSummaryCache {
    entries: Mutex<HashMap<DocumentId, CachedBlobSummary>>,
    mutation_seq: AtomicU64,
}

impl BlobSummaryCache {
    fn lock_entries(&self) -> std::sync::MutexGuard<'_, HashMap<DocumentId, CachedBlobSummary>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn is_cacheable_stored_blob(summary: &DocumentSummary) -> bool {
        summary.deleted_at.is_none()
            && summary
                .properties
                .get("content_type")
                .and_then(Value::as_str)
                == Some(crate::auth::BLOB_CONTENT_TYPE)
            && summary.properties.get("state").and_then(Value::as_str)
                == Some(crate::auth::BLOB_STORED)
    }

    pub(super) fn mutation_seq(&self) -> u64 {
        self.mutation_seq.load(Ordering::Acquire)
    }

    pub(super) fn get(&self, id: DocumentId, generation: i64) -> Option<DocumentSummary> {
        let mut entries = self.lock_entries();
        let valid = entries.get(&id).is_some_and(|entry| {
            entry.generation == generation && entry.cached_at.elapsed() < BLOB_SUMMARY_CACHE_TTL
        });
        if valid {
            return entries.get(&id).map(|entry| entry.summary.clone());
        }
        entries.remove(&id);
        None
    }

    pub(super) fn insert_if_unmodified(
        &self,
        observed_seq: u64,
        generation: i64,
        summary: &DocumentSummary,
    ) {
        if !Self::is_cacheable_stored_blob(summary) {
            return;
        }
        if self.mutation_seq.load(Ordering::Acquire) != observed_seq {
            return;
        }
        let mut entries = self.lock_entries();
        if self.mutation_seq.load(Ordering::Acquire) != observed_seq {
            return;
        }
        if entries.len() >= MAX_BLOB_SUMMARY_CACHE_ENTRIES && !entries.contains_key(&summary.id) {
            entries.retain(|_, entry| {
                entry.generation == generation && entry.cached_at.elapsed() < BLOB_SUMMARY_CACHE_TTL
            });
            if entries.len() >= MAX_BLOB_SUMMARY_CACHE_ENTRIES
                && let Some(evict) = entries.keys().next().copied()
            {
                entries.remove(&evict);
            }
        }
        entries.insert(
            summary.id,
            CachedBlobSummary {
                generation,
                cached_at: Instant::now(),
                summary: summary.clone(),
            },
        );
    }

    pub(super) fn invalidate(&self, id: DocumentId) {
        self.mutation_seq.fetch_add(1, Ordering::AcqRel);
        self.lock_entries().remove(&id);
    }

    pub(super) fn invalidate_many(&self, ids: impl IntoIterator<Item = DocumentId>) {
        let ids: Vec<DocumentId> = ids.into_iter().collect();
        if ids.is_empty() {
            return;
        }
        self.mutation_seq.fetch_add(1, Ordering::AcqRel);
        let mut entries = self.lock_entries();
        for id in ids {
            entries.remove(&id);
        }
    }
}

#[derive(Clone)]
pub(super) struct PgDocumentStore {
    pub(super) pool: PgPool,
    pub(super) pages_by_id: bool,
    pub(super) history_archive_interval: Duration,
    pub(super) search_debouncer: Arc<SearchChunkDebouncer>,
    pub(super) access_cache: Arc<AccessCache>,
}

#[async_trait::async_trait]
impl DocumentStore for PgDocumentStore {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn load(&self, id: DocumentId) -> RepositoryResult<Option<StoredDocument>> {
        const CONTEXT: &str = "Failed to load document";
        let row = sqlx::query(
            "SELECT d.snapshot, d.snapshot_event_id, d.snapshot_epoch, d.state_current, \
                    d.created_at, d.crdt_clients, d.properties, \
                    COALESCE(t.tail_ids, '{}'::bigint[]) AS tail_ids, \
                    COALESCE(t.tail_created_ats, '{}'::timestamptz[]) AS tail_created_ats, \
                    COALESCE(t.tail_updates, '{}'::bytea[]) AS tail_updates \
             FROM documents d \
             LEFT JOIN LATERAL ( \
                 SELECT array_agg(u.id ORDER BY u.id) AS tail_ids, \
                        array_agg(u.created_at ORDER BY u.id) AS tail_created_ats, \
                        array_agg(u.update_data ORDER BY u.id) AS tail_updates \
                 FROM document_updates u \
                 WHERE NOT d.state_current \
                   AND u.document_id = d.id \
                   AND u.id > d.snapshot_event_id \
             ) AS t ON true \
             WHERE d.id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let tail = tail_updates_from_row(&row)?;
        let raw = raw_stored_document(&row, id, tail, self.pages_by_id)?;
        let stored = if raw.snapshot.len() >= BLOCKING_RESTORE_MIN_BYTES || !raw.tail.is_empty() {
            tokio::task::spawn_blocking(move || restore_stored_document(raw))
                .await
                .map_err(RepositoryError::storage("Document restore task failed"))??
        } else {
            restore_stored_document(raw)?
        };
        Ok(Some(stored))
    }
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn check_live(&self, id: DocumentId) -> RepositoryResult<DocumentLiveness> {
        let trashed: Option<bool> =
            sqlx::query_scalar("SELECT deleted_at IS NOT NULL FROM documents WHERE id = $1")
                .bind(id.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to check document liveness",
                ))?;
        Ok(match trashed {
            Some(false) => DocumentLiveness::Live,
            Some(true) => DocumentLiveness::Trashed,
            None => DocumentLiveness::Missing,
        })
    }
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
        let rows = sqlx::query(
            "SELECT d.id, d.snapshot, d.snapshot_event_id, d.snapshot_epoch, d.state_current, \
                    d.created_at, d.crdt_clients, d.properties, \
                    COALESCE(t.tail_ids, '{}'::bigint[]) AS tail_ids, \
                    COALESCE(t.tail_created_ats, '{}'::timestamptz[]) AS tail_created_ats, \
                    COALESCE(t.tail_updates, '{}'::bytea[]) AS tail_updates \
             FROM documents d \
             LEFT JOIN LATERAL ( \
                 SELECT array_agg(u.id ORDER BY u.id) AS tail_ids, \
                        array_agg(u.created_at ORDER BY u.id) AS tail_created_ats, \
                        array_agg(u.update_data ORDER BY u.id) AS tail_updates \
                 FROM document_updates u \
                 WHERE NOT d.state_current \
                   AND u.document_id = d.id \
                   AND u.id > d.snapshot_event_id \
             ) AS t ON true \
             WHERE d.id = ANY($1)",
        )
        .bind(&uuids)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let mut raws: Vec<RawStoredDocument> = Vec::with_capacity(rows.len());
        let mut total_bytes: usize = 0;
        let mut any_tail = false;
        for row in &rows {
            let id: Uuid = column(row, "id")?;
            let tail = tail_updates_from_row(row)?;
            if !tail.is_empty() {
                any_tail = true;
            }
            let raw = raw_stored_document(row, DocumentId::from(id), tail, self.pages_by_id)?;
            total_bytes = total_bytes.saturating_add(raw.snapshot.len());
            raws.push(raw);
        }
        let restore_all = move |raws: Vec<RawStoredDocument>| {
            let mut loaded = HashMap::with_capacity(raws.len());
            for raw in raws {
                let id = raw.id;
                loaded.insert(id, restore_stored_document(raw));
            }
            loaded
        };
        if total_bytes >= BLOCKING_RESTORE_MIN_BYTES || raws.len() > 2 || any_tail {
            tokio::task::spawn_blocking(move || restore_all(raws))
                .await
                .map_err(RepositoryError::storage("Document restore task failed"))
        } else {
            Ok(restore_all(raws))
        }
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
        let now_inst = Instant::now();
        let defer_search = append.search_update.is_some_and(|update| {
            self.search_debouncer
                .should_defer(append.id, update, now_inst)
        });
        let sync_search = append.search_update.is_some() && !defer_search;
        let mut pending_guard = if sync_search {
            Some(
                self.search_debouncer
                    .take_and_wait_guard(&self.pool, append.id)
                    .await,
            )
        } else {
            None
        };
        let modifies_access_relations =
            !append.rekeyed_index_folders.is_empty() || !append.removed_index_folders.is_empty();
        let needs_tx = append.automations.is_some()
            || append.triggers.is_some()
            || append.properties.is_some()
            || sync_search
            || !append.moved_index_folders.is_empty()
            || modifies_access_relations;
        let mut folder_access_change = FolderAccessChange::None;
        let row = if needs_tx {
            let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
                "Failed to begin document update transaction",
            ))?;
            if modifies_access_relations {
                if let Some(expected_generation) = append.expected_permission_generation {
                    let current_generation: i64 = sqlx::query_scalar(
                        "SELECT generation FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE",
                    )
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to lock access generation for folder update",
                    ))?;
                    if current_generation != expected_generation {
                        return Ok(Appended::PermissionChanged);
                    }
                } else {
                    sqlx::query(
                        "SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE",
                    )
                    .execute(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to lock access generation for folder update",
                    ))?;
                }
            }
            if !append.moved_index_folders.is_empty() {
                let records = load_all_folder_property_schemas_in_tx(&mut transaction).await?;
                for moved in append.moved_index_folders {
                    let mut all_keys = Vec::with_capacity(1 + moved.subtree_folder_keys.len());
                    all_keys.push(moved.moving_folder_key.clone());
                    all_keys.extend(moved.subtree_folder_keys.iter().cloned());
                    let has_docs =
                        folder_subtrees_have_pages_in_tx(&mut transaction, &all_keys).await?;
                    validate_moved_index_folder(moved, has_docs, &records)
                        .map_err(RepositoryError::InvalidUpdate)?;
                }
            }
            let self_uuid = append.id.as_uuid();
            let trigger_sources = append
                .triggers
                .map_or_default(unresolved_trigger_source_ids);
            let needs_self_source = trigger_sources.binary_search(&self_uuid).is_ok();
            let (before_sources, after_sources): (Vec<Uuid>, Vec<Uuid>) = trigger_sources
                .into_iter()
                .filter(|&id| id != self_uuid)
                .partition(|&id| id < self_uuid);
            let locks_docs_before_append =
                !before_sources.is_empty() || !after_sources.is_empty() || needs_self_source;
            if !modifies_access_relations
                && locks_docs_before_append
                && let Some(expected_generation) = append.expected_permission_generation
            {
                let current_generation: i64 = sqlx::query_scalar(
                    "SELECT generation FROM access_generation WHERE id = TRUE FOR SHARE",
                )
                .fetch_one(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to check access generation",
                ))?;
                if current_generation != expected_generation {
                    return Ok(Appended::PermissionChanged);
                }
            }
            let mut source_props =
                load_trigger_source_properties_for_share(&mut transaction, &before_sources).await?;
            if !after_sources.is_empty() || needs_self_source {
                sqlx::query(
                    "SELECT 1 FROM documents WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE",
                )
                .bind(self_uuid)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to lock document for trigger dependency sync",
                ))?;
            }
            source_props.extend(
                load_trigger_source_properties_for_share(&mut transaction, &after_sources).await?,
            );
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
                .bind(append.expected_permission_generation)
                .bind(append.expected_snapshot_epoch)
                .bind(append.cached_snapshot_epoch)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(document_write_error("Failed to persist document update"))?;
            if let Some(ref row) = row {
                if let Some(props) = append.properties {
                    let content_type: Option<String> = column(row, "content_type")?;
                    let folder: Option<String> = column(row, "folder")?;
                    let parent: Option<String> = column(row, "parent")?;
                    if content_type.as_deref() == Some("page")
                        && parent
                            .as_deref()
                            .is_none_or(|value| value.trim().is_empty())
                        && let Some(folder) =
                            folder.as_deref().filter(|value| !value.trim().is_empty())
                    {
                        let raw_schemas = column::<Json<Value>>(row, "schemas")?.0;
                        let records = folder_property_schemas_from_json(&raw_schemas)?;
                        let resolved = resolve_folder_property_schema(folder, &records);
                        let schema = resolved.custom_effective_entries();
                        if !schema.is_empty() {
                            validate_properties_map_against_schema(props, &schema)
                                .map_err(RepositoryError::InvalidUpdate)?;
                        }
                    }
                }
                let properties_changed: bool = column(row, "properties_changed")?;
                let stored_at: DateTime<Utc> = column(row, "created_at")?;
                if needs_self_source
                    && let Some(self_props) = sqlx::query_scalar::<_, Json<Value>>(
                        "SELECT properties FROM documents WHERE id = $1 AND deleted_at IS NULL",
                    )
                    .bind(self_uuid)
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to read updated document properties for trigger sync",
                    ))?
                {
                    source_props.insert(append.id, self_props.0);
                }
                if !append.rekeyed_index_folders.is_empty() {
                    let old_keys: Vec<&str> = append
                        .rekeyed_index_folders
                        .iter()
                        .map(|(old, _)| old.as_str())
                        .collect();
                    let new_keys: Vec<&str> = append
                        .rekeyed_index_folders
                        .iter()
                        .map(|(_, new)| new.as_str())
                        .collect();
                    let moved_rows = sqlx::query(
                        "DELETE FROM access_relations r \
                         USING unnest($1::text[], $2::text[]) AS m(old_key, new_key) \
                         WHERE r.object_type = 'folder' \
                           AND r.object_id = m.old_key \
                         RETURNING r.subject_id, m.new_key, r.relation, r.created_at",
                    )
                    .bind(&old_keys)
                    .bind(&new_keys)
                    .fetch_all(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to move folder access relations",
                    ))?;
                    if !moved_rows.is_empty() {
                        let mut subject_ids = Vec::with_capacity(moved_rows.len());
                        let mut object_ids = Vec::with_capacity(moved_rows.len());
                        let mut relations = Vec::with_capacity(moved_rows.len());
                        let mut created_ats = Vec::with_capacity(moved_rows.len());
                        for moved in &moved_rows {
                            subject_ids.push(column::<String>(moved, "subject_id")?);
                            object_ids.push(column::<String>(moved, "new_key")?);
                            relations.push(column::<String>(moved, "relation")?);
                            created_ats.push(column::<DateTime<Utc>>(moved, "created_at")?);
                        }
                        sqlx::query(
                            "INSERT INTO access_relations \
                                 (subject_id, object_type, object_id, relation, created_at) \
                             SELECT subject_id, 'folder', object_id, relation, created_at \
                             FROM unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[]) \
                                  AS moved(subject_id, object_id, relation, created_at) \
                             ON CONFLICT DO NOTHING",
                        )
                        .bind(&subject_ids)
                        .bind(&object_ids)
                        .bind(&relations)
                        .bind(&created_ats)
                        .execute(&mut *transaction)
                        .await
                        .map_err(RepositoryError::storage(
                            "Failed to restore moved folder access relations",
                        ))?;
                        folder_access_change = FolderAccessChange::BroadcastAll;
                    }
                }
                if !append.removed_index_folders.is_empty() {
                    sqlx::query("DELETE FROM folder_property_schemas WHERE folder_key = ANY($1)")
                        .bind(append.removed_index_folders)
                        .execute(&mut *transaction)
                        .await
                        .map_err(RepositoryError::storage(
                            "Failed to delete removed folder property schemas",
                        ))?;
                    let deleted = sqlx::query(
                        "DELETE FROM access_relations \
                         WHERE object_type = 'folder' \
                           AND object_id = ANY($1)",
                    )
                    .bind(append.removed_index_folders)
                    .execute(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to delete removed folder access relations",
                    ))?;
                    if deleted.rows_affected() > 0 {
                        folder_access_change = FolderAccessChange::BroadcastAll;
                    }
                }
                if let Some(automations) = append.automations {
                    sync_automation_trigger_subscriptions(&mut transaction, append.id, automations)
                        .await?;
                }
                if append.triggers.is_some()
                    && (properties_changed || needs_self_source)
                    && append.properties.is_some()
                {
                    lock_document_and_dependent_triggers(&mut transaction, &[self_uuid]).await?;
                }
                if let Some(triggers) = append.triggers {
                    sync_document_triggers(
                        &mut transaction,
                        append.id,
                        triggers,
                        &source_props,
                        stored_at,
                        true,
                        false,
                    )
                    .await?;
                }
                if let Some(props) = append.properties
                    && (properties_changed || (append.triggers.is_some() && needs_self_source))
                {
                    refresh_dependent_triggers_for_source(
                        &mut transaction,
                        append.id,
                        Some(&Value::Object(props.clone())),
                        stored_at,
                    )
                    .await?;
                }
                if sync_search && let Some(search_update) = append.search_update {
                    if let SearchTextUpdate::Patch(delta) = search_update
                        && let Some(pending) =
                            pending_guard.as_ref().and_then(PendingChunksGuard::chunks)
                    {
                        let mut merged = pending.clone();
                        for deleted in &delta.deletes {
                            merged.remove(deleted);
                        }
                        for (key, text) in &delta.upserts {
                            merged.insert(key.clone(), text.clone());
                        }
                        let merged_update = SearchTextUpdate::Patch(SearchTextDelta {
                            upserts: merged.into_iter().collect(),
                            deletes: delta.deletes.clone(),
                        });
                        apply_search_update_in_tx(
                            &mut transaction,
                            append.id,
                            &merged_update,
                            stored_at,
                        )
                        .await?;
                    } else {
                        apply_search_update_in_tx(
                            &mut transaction,
                            append.id,
                            search_update,
                            stored_at,
                        )
                        .await?;
                    }
                }
                commit_transaction(transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to commit document update transaction",
                    ))?;
                if folder_access_change != FolderAccessChange::None {
                    self.access_cache.note_local_access_change();
                }
                if let Some(mut guard) = pending_guard.take() {
                    guard.disarm();
                }
                if sync_search && let Some(search_update) = append.search_update {
                    self.search_debouncer
                        .record_synced_update(append.id, search_update, now_inst);
                }
            }
            row
        } else if append.mentions.is_none() && append.commenters.is_none() {
            sqlx::query(APPEND_UPDATE_TYPING)
                .bind(append.id.as_uuid())
                .bind(append.actor_id.as_uuid())
                .bind(append.update)
                .bind(append.after_event_id)
                .bind(append.created_at)
                .bind(&claims_json)
                .bind(append.expected_permission_generation)
                .bind(append.expected_snapshot_epoch)
                .bind(append.cached_snapshot_epoch)
                .fetch_optional(&self.pool)
                .await
                .map_err(document_write_error("Failed to persist document update"))?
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
                .bind(append.expected_permission_generation)
                .bind(append.expected_snapshot_epoch)
                .bind(append.cached_snapshot_epoch)
                .fetch_optional(&self.pool)
                .await
                .map_err(document_write_error("Failed to persist document update"))?
        };
        if let Some(row) = row {
            if defer_search && let Some(SearchTextUpdate::Patch(delta)) = append.search_update {
                self.search_debouncer.enqueue_deferred(
                    &self.pool,
                    append.id,
                    &delta.upserts,
                    now_inst,
                );
            }
            return Ok(Appended::Stored {
                event_id: column(&row, "id")?,
                created_at: column(&row, "created_at")?,
                folder_access_change,
            });
        }
        let inspect = sqlx::query(
            "SELECT \
                 (SELECT generation FROM access_generation WHERE id = TRUE) AS generation, \
                 (SELECT deleted_at IS NOT NULL FROM documents WHERE id = $1 AND created_at = $2) AS trashed, \
                 (SELECT snapshot_epoch FROM documents WHERE id = $1 AND created_at = $2) AS snapshot_epoch",
        )
        .bind(append.id.as_uuid())
        .bind(append.created_at)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to inspect document"))?;
        if let Some(expected_generation) = append.expected_permission_generation {
            let current_generation: i64 = column(&inspect, "generation")?;
            if current_generation != expected_generation {
                return Ok(Appended::PermissionChanged);
            }
        }
        let trashed: Option<bool> = column(&inspect, "trashed")?;
        if trashed.is_none() {
            return Ok(Appended::Missing);
        }
        if trashed == Some(true) {
            return Ok(Appended::Trashed);
        }
        let current_epoch: Option<i64> = column(&inspect, "snapshot_epoch")?;
        if let Some(expected_epoch) = append.expected_snapshot_epoch
            && current_epoch.is_some_and(|epoch| epoch != expected_epoch)
        {
            return Ok(Appended::EpochMismatch);
        }
        if current_epoch.is_some_and(|epoch| epoch != append.cached_snapshot_epoch) {
            return Ok(Appended::Stale);
        }
        Ok(Appended::Stale)
    }
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn restore_snapshot(
        &self,
        restore: RestoreSnapshotWrite<'_>,
    ) -> RepositoryResult<RestoredSnapshotWrite> {
        const CONTEXT: &str = "Failed to restore document snapshot";
        let mut pending_guard = self
            .search_debouncer
            .take_and_wait_guard(&self.pool, restore.id)
            .await;
        let now = whole_milliseconds(Utc::now());
        let automations_json = Json(Value::Array(
            restore
                .automations
                .iter()
                .map(|automation| scheduled_automation_json(automation, now))
                .collect(),
        ));
        let self_uuid = restore.id.as_uuid();
        let trigger_sources = unresolved_trigger_source_ids(restore.triggers);
        let needs_self_source = trigger_sources.binary_search(&self_uuid).is_ok();
        let (before_sources, after_sources): (Vec<Uuid>, Vec<Uuid>) = trigger_sources
            .into_iter()
            .filter(|&id| id != self_uuid)
            .partition(|&id| id < self_uuid);
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let mut source_props =
            load_trigger_source_properties_for_share(&mut transaction, &before_sources).await?;
        let row = sqlx::query("SELECT deleted_at FROM documents WHERE id = $1 FOR UPDATE")
            .bind(self_uuid)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(row) = row else {
            pending_guard.disarm();
            return Ok(RestoredSnapshotWrite::Missing);
        };
        if column::<Option<DateTime<Utc>>>(&row, "deleted_at")?.is_some() {
            pending_guard.disarm();
            return Ok(RestoredSnapshotWrite::Trashed);
        }
        source_props.extend(
            load_trigger_source_properties_for_share(&mut transaction, &after_sources).await?,
        );
        let event_row = sqlx::query(
            "INSERT INTO document_updates (document_id, actor_id, update_data) \
             VALUES ($1, $2, $3) \
             RETURNING id, created_at",
        )
        .bind(restore.id.as_uuid())
        .bind(restore.actor_id.as_uuid())
        .bind(restore.state)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let event_id: i64 = column(&event_row, "id")?;
        let created_at: DateTime<Utc> = column(&event_row, "created_at")?;
        let updated_row = sqlx::query(
            "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true, \
                 snapshot_epoch = snapshot_epoch + 1, \
                 author_id = COALESCE(author_id, $4), \
                 updated_at = $6, \
                 properties = COALESCE($5::jsonb || jsonb_strip_nulls(jsonb_build_object( \
                     'content_type', documents.properties->'content_type', \
                     'folder', documents.properties->'folder', \
                     'parent', documents.properties->'parent', \
                     'owner_user_id', documents.properties->'owner_user_id', \
                     'width', documents.properties->'width', \
                     'title', CASE WHEN $7 THEN documents.properties->'title' ELSE NULL END \
                 )), documents.properties) \
             WHERE id = $1 RETURNING snapshot_epoch, properties",
        )
        .bind(restore.id.as_uuid())
        .bind(restore.state)
        .bind(event_id)
        .bind(restore.fallback_author_id.as_uuid())
        .bind(restore.properties.map(Json))
        .bind(created_at)
        .bind(restore.preserve_title)
        .fetch_one(&mut *transaction)
        .await
        .map_err(document_write_error(CONTEXT))?;
        let snapshot_epoch: i64 = column(&updated_row, "snapshot_epoch")?;
        let persisted_properties: Value = column::<Json<Value>>(&updated_row, "properties")?.0;
        sqlx::query(
            "INSERT INTO user_document_activity \
                 (actor_id, document_id, last_event_id, last_activity_at, activity_count) \
             VALUES ($1, $2, $3, $4, 1) \
             ON CONFLICT (actor_id, document_id) DO UPDATE SET \
                 last_event_id = GREATEST(user_document_activity.last_event_id, EXCLUDED.last_event_id), \
                 last_activity_at = GREATEST(user_document_activity.last_activity_at, EXCLUDED.last_activity_at), \
                 activity_count = user_document_activity.activity_count + 1",
        )
        .bind(restore.actor_id.as_uuid())
        .bind(restore.id.as_uuid())
        .bind(event_id)
        .bind(created_at)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let mention_uuids = member_uuids(restore.mentions);
        sqlx::query(
            "DELETE FROM document_mentions WHERE document_id = $1 AND user_id <> ALL($2::uuid[])",
        )
        .bind(restore.id.as_uuid())
        .bind(&mention_uuids)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if !mention_uuids.is_empty() {
            sqlx::query(
                "INSERT INTO document_mentions (document_id, user_id, mentioned_at) \
                 SELECT $1, member, $2 FROM unnest($3::uuid[]) AS member \
                 ON CONFLICT (document_id, user_id) DO NOTHING",
            )
            .bind(restore.id.as_uuid())
            .bind(created_at)
            .bind(&mention_uuids)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        let commenter_uuids = member_uuids(restore.commenters);
        sqlx::query(
            "DELETE FROM document_comments WHERE document_id = $1 AND user_id <> ALL($2::uuid[])",
        )
        .bind(restore.id.as_uuid())
        .bind(&commenter_uuids)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if !commenter_uuids.is_empty() {
            sqlx::query(
                "INSERT INTO document_comments (document_id, user_id, commented_at) \
                 SELECT $1, member, $2 FROM unnest($3::uuid[]) AS member \
                 ON CONFLICT (document_id, user_id) DO NOTHING",
            )
            .bind(restore.id.as_uuid())
            .bind(created_at)
            .bind(&commenter_uuids)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        sqlx::query(
            "DELETE FROM document_automations \
             WHERE document_id = $1 \
               AND automation_id NOT IN ( \
                   SELECT entry->>'id' FROM jsonb_array_elements($2::jsonb) AS entry \
               )",
        )
        .bind(restore.id.as_uuid())
        .bind(&automations_json)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if !restore.automations.is_empty() {
            sqlx::query(
                "WITH scheduled AS ( \
                     INSERT INTO document_automations \
                         (document_id, automation_id, author_id, definition, every_minutes, anchor_at) \
                     SELECT $1, entry->>'id', $2, entry->'definition', \
                            (entry->>'every_minutes')::integer, \
                            (entry->>'anchor_at')::timestamptz \
                     FROM jsonb_array_elements($3::jsonb) AS entry \
                     ON CONFLICT (document_id, automation_id) DO UPDATE SET \
                         author_id = EXCLUDED.author_id, \
                         definition = EXCLUDED.definition, \
                         every_minutes = EXCLUDED.every_minutes, \
                         anchor_at = EXCLUDED.anchor_at \
                     WHERE document_automations.definition IS DISTINCT FROM EXCLUDED.definition \
                     RETURNING automation_id \
                 ), \
                 cleared_schedules AS ( \
                     DELETE FROM active_automation_schedules target \
                     USING scheduled s, jsonb_array_elements($3::jsonb) AS entry \
                     WHERE target.document_id = $1 \
                       AND target.automation_id = s.automation_id \
                       AND entry->>'id' = s.automation_id \
                       AND (entry->>'next_run_at') IS NULL \
                       AND (entry->>'schedule_error') IS NULL \
                 ) \
                 INSERT INTO active_automation_schedules \
                     (document_id, automation_id, next_run_at, schedule_error) \
                 SELECT $1, s.automation_id, \
                        (entry->>'next_run_at')::timestamptz, \
                        entry->>'schedule_error' \
                 FROM scheduled s \
                 JOIN jsonb_array_elements($3::jsonb) AS entry \
                   ON entry->>'id' = s.automation_id \
                 WHERE (entry->>'next_run_at') IS NOT NULL \
                    OR (entry->>'schedule_error') IS NOT NULL \
                 ON CONFLICT (document_id, automation_id) DO UPDATE SET \
                     next_run_at = EXCLUDED.next_run_at, \
                     schedule_error = EXCLUDED.schedule_error",
            )
            .bind(restore.id.as_uuid())
            .bind(restore.actor_id.as_uuid())
            .bind(&automations_json)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        sync_automation_trigger_subscriptions(&mut transaction, restore.id, restore.automations)
            .await?;
        if needs_self_source {
            source_props.insert(restore.id, persisted_properties.clone());
        }
        lock_document_and_dependent_triggers(&mut transaction, &[self_uuid]).await?;
        sync_document_triggers(
            &mut transaction,
            restore.id,
            restore.triggers,
            &source_props,
            created_at,
            true,
            false,
        )
        .await?;
        refresh_dependent_triggers_for_source(
            &mut transaction,
            restore.id,
            Some(&persisted_properties),
            created_at,
        )
        .await?;
        replace_search_chunks_in_tx(
            &mut transaction,
            restore.id,
            restore.search_chunks,
            created_at,
        )
        .await?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        pending_guard.disarm();
        self.search_debouncer.drop_documents([restore.id]);
        Ok(RestoredSnapshotWrite::Stored {
            event_id,
            snapshot_epoch,
            created_at,
        })
    }
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
        const CONTEXT: &str = "Failed to write back document state";
        let mut pending_guard = self
            .search_debouncer
            .take_and_wait_guard(&self.pool, write.id)
            .await;
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let current_row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, snapshot_epoch, updated_at, author_id \
             FROM documents \
             WHERE id = $1 AND created_at = $2 FOR UPDATE",
        )
        .bind(write.id.as_uuid())
        .bind(write.created_at)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(current_row) = current_row else {
            pending_guard.disarm();
            return Ok(WroteBack::Gone);
        };
        let prev_snapshot: Vec<u8> = column(&current_row, "snapshot")?;
        let stored_event_id: i64 = column(&current_row, "snapshot_event_id")?;
        let stored_snapshot_epoch: i64 = column(&current_row, "snapshot_epoch")?;
        let prev_updated_at: DateTime<Utc> = column(&current_row, "updated_at")?;
        let prev_author_id = optional_user_id_from_row(&current_row, "author_id")?;
        if stored_event_id != write.snapshot_event_id
            || stored_snapshot_epoch != write.snapshot_epoch
        {
            if write
                .newest_update_at
                .is_some_and(|ts| ts > prev_updated_at)
            {
                sqlx::query("UPDATE documents SET updated_at = $2 WHERE id = $1")
                    .bind(write.id.as_uuid())
                    .bind(write.newest_update_at)
                    .execute(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(CONTEXT))?;
            }
            commit_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            return Ok(WroteBack::Moved);
        }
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
        let mut pending_updates: Vec<Vec<u8>> = Vec::new();
        for event in &events {
            event_id = column(event, "id")?;
            if let Some(update) = column::<Option<Vec<u8>>>(event, "update_data")? {
                pending_updates.push(update);
            }
        }
        let merged_tail = !pending_updates.is_empty();
        let (state, merged_chunks) =
            run_cpu_in_place(|| {
                for update in &pending_updates {
                    write.document.merge_stored_update(update).map_err(
                        RepositoryError::corrupt("Stored document update is invalid"),
                    )?;
                }
                let state = write.document.encode_state();
                let chunks = merged_tail.then(|| write.document.extract_search_chunks());
                Ok::<_, RepositoryError>((state, chunks))
            })?;
        if event_id > stored_event_id && is_non_empty_yrs_snapshot(&prev_snapshot) {
            let last_archived_at: Option<DateTime<Utc>> = sqlx::query_scalar(
                "SELECT created_at FROM document_snapshot_histories \
                 WHERE document_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
            )
            .bind(write.id.as_uuid())
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
            let min_gap = chrono::Duration::from_std(self.history_archive_interval)
                .unwrap_or_else(|_| chrono::Duration::minutes(10));
            let should_archive = last_archived_at
                .is_none_or(|last| prev_updated_at.signed_duration_since(last) >= min_gap);
            if should_archive {
                let history_actor: Option<Uuid> = if stored_event_id > 0 {
                    sqlx::query_scalar(
                        "SELECT actor_id FROM document_updates \
                         WHERE document_id = $1 AND id = $2",
                    )
                    .bind(write.id.as_uuid())
                    .bind(stored_event_id)
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(CONTEXT))?
                    .or_else(|| prev_author_id.map(|id| id.as_uuid()))
                } else {
                    prev_author_id.map(|id| id.as_uuid())
                };
                sqlx::query(
                    "INSERT INTO document_snapshot_histories \
                         (document_id, event_id, snapshot, actor_id, created_at) \
                     VALUES ($1, $2, $3, (SELECT id FROM users WHERE id = $4), $5) \
                     ON CONFLICT (document_id, event_id) DO NOTHING",
                )
                .bind(write.id.as_uuid())
                .bind(stored_event_id)
                .bind(&prev_snapshot)
                .bind(history_actor)
                .bind(prev_updated_at)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            }
        }
        if write
            .newest_update_at
            .is_some_and(|ts| ts > prev_updated_at)
        {
            sqlx::query(
                "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true, \
                 updated_at = $4 \
                 WHERE id = $1",
            )
            .bind(write.id.as_uuid())
            .bind(&state)
            .bind(event_id)
            .bind(write.newest_update_at)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        } else {
            sqlx::query(
                "UPDATE documents SET snapshot = $2, snapshot_event_id = $3, state_current = true \
                 WHERE id = $1",
            )
            .bind(write.id.as_uuid())
            .bind(&state)
            .bind(event_id)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        if let Some(chunks) = merged_chunks {
            replace_search_chunks_in_tx(
                &mut transaction,
                write.id,
                &chunks,
                write.newest_update_at.unwrap_or_else(Utc::now),
            )
            .await?;
        } else if let Some(chunks) = pending_guard.chunks() {
            SearchChunkDebouncer::flush_chunks_in_tx(&mut transaction, write.id, chunks).await?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        pending_guard.disarm();
        if merged_tail {
            self.search_debouncer.drop_documents([write.id]);
        }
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
        let is_blob = properties.get("content_type").and_then(Value::as_str)
            == Some(crate::auth::BLOB_CONTENT_TYPE);
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to begin document creation",
        ))?;
        if !is_blob {
            sqlx::query("SELECT set_config('planrs.skip_search_title_trigger', 'on', true)")
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to configure document search indexing",
                ))?;
        }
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
        if !is_blob {
            mark_search_indexed_in_tx(&mut transaction, id, summary.updated_at).await?;
            mark_triggers_indexed_in_tx(&mut transaction, id, summary.updated_at).await?;
            refresh_dependent_triggers_for_source(
                &mut transaction,
                id,
                Some(&summary.properties),
                summary.updated_at,
            )
            .await?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document creation",
            ))?;
        Ok(summary)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let mut qb = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties FROM documents WHERE ",
        );
        if trashed {
            qb.push("deleted_at IS NOT NULL");
        } else {
            qb.push("deleted_at IS NULL");
        }
        if let Some(before) = before {
            qb.push(" AND id < ").push_bind(before.as_uuid());
        }
        let mut remaining = serde_json::Map::new();
        for (key, value) in properties {
            if key == "content_type" && value == "page" {
                qb.push(" AND properties->>'content_type' = 'page'");
            } else if key == "content_type" && value == crate::auth::BLOB_CONTENT_TYPE {
                qb.push(" AND properties->>'content_type' = 'blob'");
            } else if key == "folder" {
                qb.push(" AND properties->>'folder' = ")
                    .push_bind(value.clone());
            } else {
                remaining.insert(key.clone(), Value::String(value.clone()));
            }
        }
        if !remaining.is_empty() {
            qb.push(" AND properties @> ")
                .push_bind(Json(Value::Object(remaining)))
                .push("::jsonb");
        }
        qb.push(" ORDER BY id DESC LIMIT ").push_bind(limit);
        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to list documents"))?;

        Ok(rows
            .into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect::<RepositoryResult<Vec<_>>>()?)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn query_documents(
        &self,
        query: &RepoDocumentQuery,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        use planrs_api::{
            CollectionMatchMode, DocumentQueryCursor as Cur, QueryOrdering as Ord,
            SortDirection as Dir,
        };

        if let Some(filter) = &query.filter
            && filter.rules.is_empty()
        {
            return Ok(Vec::new());
        }

        let search_plan = query.search.as_ref().map(SearchPlan::from_query);
        if search_plan.as_ref().is_some_and(|plan| plan.unresolvable) {
            return Ok(Vec::new());
        }
        if query.search.is_some() {
            self.search_debouncer.flush_all(&self.pool).await?;
        }
        let has_cte = search_plan.as_ref().is_some_and(SearchPlan::has_cte);
        let needs_search_index = search_plan
            .as_ref()
            .is_some_and(SearchPlan::needs_search_index_join)
            || query.filter.as_ref().is_some_and(filter_needs_search_index);
        let filter_has_dpv = query.filter.as_ref().is_some_and(|filter| {
            filter.rules.iter().chain(filter.refine.iter()).any(|rule| {
                !matches!(
                    rule.property.trim().to_lowercase().as_str(),
                    "title" | "folder" | "created_at" | "updated_at"
                )
            })
        });
        let use_ranked_cte = query.folder.is_none()
            && (has_cte || filter_has_dpv)
            && matches!(query.ordering, Ord::UpdatedAt(_) | Ord::CreatedAt(_));

        let mut qb = QueryBuilder::<sqlx::Postgres>::new("");
        if let Some(plan) = &search_plan
            && plan.has_cte()
        {
            push_search_candidate_cte(&mut qb, plan, false);
            if use_ranked_cte {
                qb.push(", ranked_docs AS (");
            }
        } else if use_ranked_cte {
            qb.push("WITH ranked_docs AS (");
        }
        if use_ranked_cte {
            match query.ordering {
                Ord::UpdatedAt(_) => qb.push("SELECT d.id, d.updated_at AS sort_at FROM "),
                Ord::CreatedAt(_) => qb.push("SELECT d.id, d.created_at AS sort_at FROM "),
                _ => unreachable!(),
            };
        } else {
            qb.push(
                "SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties FROM ",
            );
        }
        if has_cte {
            qb.push("matched_docs m JOIN documents d ON d.id = m.document_id ");
        } else {
            qb.push("documents d ");
        }
        if needs_search_index {
            qb.push("JOIN document_search_index s ON s.document_id = d.id ");
        }
        qb.push(
            "WHERE d.deleted_at IS NULL \
               AND d.properties->>'content_type' = 'page' \
               AND NULLIF(d.properties->>'parent', '') IS NULL",
        );

        if let Some(folder) = &query.folder {
            qb.push(" AND d.properties->>'folder' = ").push_bind(folder);
        } else {
            qb.push(" AND NULLIF(d.properties->>'folder', '') IS NOT NULL");
        }

        if let Some(plan) = &search_plan
            && plan.has_short_predicates()
        {
            push_short_search_predicates(&mut qb, plan);
        }

        if let Some(filter) = &query.filter {
            let joiner = match filter.match_mode {
                CollectionMatchMode::All => " AND ",
                CollectionMatchMode::Any => " OR ",
            };
            qb.push(" AND (");
            for (index, rule) in filter.rules.iter().enumerate() {
                if index > 0 {
                    qb.push(joiner);
                }
                push_collection_rule_sql(&mut qb, rule);
            }
            qb.push(")");
            for rule in &filter.refine {
                qb.push(" AND (");
                push_collection_rule_sql(&mut qb, rule);
                qb.push(")");
            }
        }

        if let Some(cursor) = &query.cursor {
            match (query.ordering, cursor) {
                (Ord::UpdatedAt(dir), Cur::Timestamp { at, id }) => {
                    let cmp = if dir == Dir::Asc { ">" } else { "<" };
                    qb.push(" AND (d.updated_at, d.id) ")
                        .push(cmp)
                        .push(" (")
                        .push_bind(*at)
                        .push(", ")
                        .push_bind(id.as_uuid())
                        .push(")");
                }
                (Ord::CreatedAt(dir), Cur::Timestamp { at, id }) => {
                    let cmp = if dir == Dir::Asc { ">" } else { "<" };
                    qb.push(" AND (d.created_at, d.id) ")
                        .push(cmp)
                        .push(" (")
                        .push_bind(*at)
                        .push(", ")
                        .push_bind(id.as_uuid())
                        .push(")");
                }
                (Ord::Name(dir), Cur::Name { sort_name, id }) => {
                    let cmp = if dir == Dir::Asc { ">" } else { "<" };
                    qb.push(" AND (d.sort_name COLLATE \"C\", d.id) ")
                        .push(cmp)
                        .push(" (")
                        .push_bind(sort_name)
                        .push(", ")
                        .push_bind(id.as_uuid())
                        .push(")");
                }
                (
                    Ord::NameGroupThenName(dir),
                    Cur::NameGroupName {
                        group,
                        sort_name,
                        id,
                    },
                ) => {
                    let cmp = if dir == Dir::Asc { ">" } else { "<" };
                    qb.push(
                        " AND (d.sort_name_group COLLATE \"C\", d.sort_name COLLATE \"C\", d.id) ",
                    )
                    .push(cmp)
                    .push(" (")
                    .push_bind(group)
                    .push(", ")
                    .push_bind(sort_name)
                    .push(", ")
                    .push_bind(id.as_uuid())
                    .push(")");
                }
                (Ord::NameGroupThenUpdatedAt(dir), Cur::NameGroupTimestamp { group, at, id }) => {
                    let cmp = if dir == Dir::Asc { ">" } else { "<" };
                    qb.push(" AND (d.sort_name_group COLLATE \"C\" > ")
                        .push_bind(group)
                        .push(" OR (d.sort_name_group COLLATE \"C\" = ")
                        .push_bind(group)
                        .push(" AND (d.updated_at, d.id) ")
                        .push(cmp)
                        .push(" (")
                        .push_bind(*at)
                        .push(", ")
                        .push_bind(id.as_uuid())
                        .push(")))");
                }
                (Ord::NameGroupThenCreatedAt(dir), Cur::NameGroupTimestamp { group, at, id }) => {
                    let cmp = if dir == Dir::Asc { ">" } else { "<" };
                    qb.push(" AND (d.sort_name_group COLLATE \"C\" > ")
                        .push_bind(group)
                        .push(" OR (d.sort_name_group COLLATE \"C\" = ")
                        .push_bind(group)
                        .push(" AND (d.created_at, d.id) ")
                        .push(cmp)
                        .push(" (")
                        .push_bind(*at)
                        .push(", ")
                        .push_bind(id.as_uuid())
                        .push(")))");
                }
                _ => {
                    return Ok(Vec::new());
                }
            }
        }

        match query.ordering {
            Ord::UpdatedAt(Dir::Desc) => qb.push(" ORDER BY d.updated_at DESC, d.id DESC"),
            Ord::UpdatedAt(Dir::Asc) => qb.push(" ORDER BY d.updated_at ASC, d.id ASC"),
            Ord::CreatedAt(Dir::Desc) => qb.push(" ORDER BY d.created_at DESC, d.id DESC"),
            Ord::CreatedAt(Dir::Asc) => qb.push(" ORDER BY d.created_at ASC, d.id ASC"),
            Ord::Name(Dir::Asc) => qb.push(" ORDER BY d.sort_name COLLATE \"C\" ASC, d.id ASC"),
            Ord::Name(Dir::Desc) => qb.push(" ORDER BY d.sort_name COLLATE \"C\" DESC, d.id DESC"),
            Ord::NameGroupThenName(Dir::Asc) => qb.push(
                " ORDER BY d.sort_name_group COLLATE \"C\" ASC, d.sort_name COLLATE \"C\" ASC, d.id ASC",
            ),
            Ord::NameGroupThenName(Dir::Desc) => qb.push(
                " ORDER BY d.sort_name_group COLLATE \"C\" DESC, d.sort_name COLLATE \"C\" DESC, d.id DESC",
            ),
            Ord::NameGroupThenUpdatedAt(Dir::Desc) => qb.push(
                " ORDER BY d.sort_name_group COLLATE \"C\" ASC, d.updated_at DESC, d.id DESC",
            ),
            Ord::NameGroupThenUpdatedAt(Dir::Asc) => qb.push(
                " ORDER BY d.sort_name_group COLLATE \"C\" ASC, d.updated_at ASC, d.id ASC",
            ),
            Ord::NameGroupThenCreatedAt(Dir::Desc) => qb.push(
                " ORDER BY d.sort_name_group COLLATE \"C\" ASC, d.created_at DESC, d.id DESC",
            ),
            Ord::NameGroupThenCreatedAt(Dir::Asc) => qb.push(
                " ORDER BY d.sort_name_group COLLATE \"C\" ASC, d.created_at ASC, d.id ASC",
            ),
        };

        qb.push(" LIMIT ").push_bind(query.limit.max(0));
        if use_ranked_cte {
            let dir_sql = match query.ordering {
                Ord::UpdatedAt(Dir::Asc) | Ord::CreatedAt(Dir::Asc) => "ASC",
                _ => "DESC",
            };
            qb.push(
                ") SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties \
                 FROM ranked_docs r \
                 JOIN documents d ON d.id = r.id \
                 ORDER BY r.sort_at ",
            )
            .push(dir_sql)
            .push(", r.id ")
            .push(dir_sql);
        }

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to query documents"))?;

        rows.into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn search_documents(
        &self,
        query: &RepoDocumentSearchQuery,
    ) -> RepositoryResult<Vec<RepoDocumentSearchCandidate>> {
        self.search_documents_inner(query, false).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn search_documents_exact(
        &self,
        query: &RepoDocumentSearchQuery,
    ) -> RepositoryResult<Vec<RepoDocumentSearchCandidate>> {
        self.search_documents_inner(query, true).await
    }

    #[tracing::instrument(
        skip_all,
        fields(db.system.name = "postgresql", otel.kind = "client", documents = document_ids.len())
    )]
    async fn load_search_snippets(
        &self,
        document_ids: &[DocumentId],
        query: &planrs_api::ParsedSearchQuery,
    ) -> RepositoryResult<HashMap<DocumentId, (String, String)>> {
        if document_ids.is_empty() || query.is_empty_search() || query.has_unresolvable_tag() {
            return Ok(HashMap::new());
        }
        let uuids: Vec<Uuid> = document_ids.iter().map(DocumentId::as_uuid).collect();
        let all_tag_markers: Vec<&str> = query
            .marker_groups
            .iter()
            .flat_map(|group| group.iter().map(String::as_str))
            .collect();
        let all_alt_markers: Vec<&str> = query
            .token_marker_alts
            .iter()
            .flat_map(|alts| alts.iter().map(String::as_str))
            .collect();
        let mut qb = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT target.id AS document_id, \
                    COALESCE(s.title_text, '') AS title_text, \
                    COALESCE(mc.body_text, '') AS body_text \
             FROM unnest(",
        );
        qb.push_bind(uuids).push(
            "::uuid[]) AS target(id) \
             LEFT JOIN document_search_index s ON s.document_id = target.id \
             LEFT JOIN LATERAL ( \
                 SELECT string_agg(sub.chunk_text, ' ' ORDER BY sub.chunk_rank DESC, sub.chunk_key ASC) AS body_text \
                 FROM ( \
                     SELECT c.chunk_key, c.chunk_text, ",
        );
        push_search_chunk_rank_expr(
            &mut qb,
            &query.normalized,
            &all_tag_markers,
            "c.chunk_text_lower",
        );
        qb.push(
            " AS chunk_rank FROM document_search_chunks c WHERE c.document_id = target.id AND (",
        );
        push_search_chunk_match_predicates(
            &mut qb,
            &query.tokens,
            &all_tag_markers,
            &all_alt_markers,
            "c.chunk_text_lower",
            false,
        );
        qb.push(") ORDER BY chunk_rank DESC, c.chunk_key ASC LIMIT 12) AS sub) AS mc ON true");
        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to load document search snippets",
            ))?;
        let mut snippets = HashMap::with_capacity(rows.len());
        for row in rows {
            let id = DocumentId::from(column::<Uuid>(&row, "document_id")?);
            let title_text: String = column(&row, "title_text")?;
            let body_text: String = column(&row, "body_text")?;
            snippets.insert(id, (title_text, body_text));
        }
        Ok(snippets)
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
        known: &HashMap<DocumentId, KnownDocumentState>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let known = known
            .iter()
            .filter_map(|(id, state)| {
                Some((
                    *id,
                    (
                        crate::crdt::decode_state_vector(&state.state_vector)?,
                        state.snapshot_epoch,
                    ),
                ))
            })
            .collect();
        self.documents.load_many_since(ids, &known).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let observed_seq = self.blob_summary_cache.mutation_seq();
        let cached_gen = self.access_cache.try_cached_generation();
        if let Some(generation) = cached_gen
            && let Some(cached) = self.blob_summary_cache.get(id, generation)
        {
            return Ok(Some(cached));
        }
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents WHERE id = $1",
        )
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load document summary"))?;
        let summary = row.map(|row| document_summary_from_row(&row)).transpose()?;
        if let Some(ref summary) = summary
            && let Some(generation) = cached_gen
            && self.access_cache.try_cached_generation() == Some(generation)
        {
            self.blob_summary_cache
                .insert_if_unmodified(observed_seq, generation, summary);
        }
        Ok(summary)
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
            "WITH RECURSIVE chain(id, created_at, updated_at, deleted_at, deleted_by, properties, parent_text, depth, visited) AS ( \
                 SELECT id, created_at, updated_at, deleted_at, deleted_by, properties, \
                        properties->>'parent', 0, ARRAY[id] \
                 FROM documents \
                 WHERE id = ANY($1) \
                 UNION ALL \
                 SELECT parent.id, parent.created_at, parent.updated_at, parent.deleted_at, \
                        parent.deleted_by, parent.properties, parent.properties->>'parent', \
                        chain.depth + 1, chain.visited || parent.id \
                 FROM chain \
                 JOIN documents parent \
                   ON parent.id = CASE \
                       WHEN length(chain.parent_text) = 36 \
                        AND substr(chain.parent_text, 9, 1) = '-' \
                        AND substr(chain.parent_text, 14, 1) = '-' \
                        AND substr(chain.parent_text, 19, 1) = '-' \
                        AND substr(chain.parent_text, 24, 1) = '-' \
                        AND pg_input_is_valid(chain.parent_text, 'uuid') \
                       THEN chain.parent_text::uuid \
                   END \
                 WHERE chain.depth < $2 \
                   AND NOT (parent.id = ANY(chain.visited)) \
             ) \
             SELECT DISTINCT ON (id) \
                    id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM chain \
             ORDER BY id",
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
    async fn append_update_fenced(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
        expected_permission_generation: Option<i64>,
        expected_snapshot_epoch: Option<i64>,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.documents
            .append_update_fenced(
                id,
                actor_id,
                update,
                expected_permission_generation,
                expected_snapshot_epoch,
            )
            .await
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
        let mut qb = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT u.id, u.actor_id, u.created_at, u.update_data \
             FROM documents d \
             LEFT JOIN LATERAL ( \
                 SELECT id, actor_id, created_at, update_data \
                 FROM document_updates \
                 WHERE document_id = d.id",
        );
        if let Some(before) = before {
            qb.push(" AND id < ").push_bind(before);
        }
        qb.push(" ORDER BY id DESC LIMIT ")
            .push_bind(limit)
            .push(") u ON true WHERE d.id = ")
            .push_bind(id.as_uuid())
            .push(" ORDER BY u.id DESC");
        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to list document updates"))?;
        if rows.is_empty() {
            return Ok(None);
        }
        let mut updates = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(event_id) = column::<Option<i64>>(&row, "id")? else {
                continue;
            };
            updates.push(DocumentUpdate {
                id: event_id,
                actor_id: user_id_from_row(&row, "actor_id")?,
                created_at: column(&row, "created_at")?,
                update: column(&row, "update_data")?,
                section_changes: Vec::new(),
                detected_notifications: Vec::new(),
                removed_recurring_task_ids: Vec::new(),
                recurring_tasks_changed: false,
                folder_access_change: FolderAccessChange::None,
            });
        }
        Ok(Some(updates))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_snapshot_histories(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentSnapshotHistorySummary>>> {
        let mut qb = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT h.id, h.event_id, h.actor_id, h.created_at, h.size_bytes \
             FROM documents d \
             LEFT JOIN LATERAL ( \
                 SELECT id, event_id, actor_id, created_at, size_bytes \
                 FROM document_snapshot_histories \
                 WHERE document_id = d.id",
        );
        if let Some(before) = before {
            qb.push(" AND id < ").push_bind(before);
        }
        qb.push(" ORDER BY id DESC LIMIT ")
            .push_bind(limit)
            .push(") h ON true WHERE d.id = ")
            .push_bind(id.as_uuid())
            .push(" ORDER BY h.id DESC");
        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to list document snapshot histories",
            ))?;
        if rows.is_empty() {
            return Ok(None);
        }
        let mut histories = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(history_id) = column::<Option<i64>>(&row, "id")? else {
                continue;
            };
            histories.push(DocumentSnapshotHistorySummary {
                id: history_id,
                document_id: id,
                event_id: column(&row, "event_id")?,
                actor_id: optional_user_id_from_row(&row, "actor_id")?,
                created_at: column(&row, "created_at")?,
                size_bytes: column(&row, "size_bytes")?,
            });
        }
        Ok(Some(histories))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_snapshot_history(
        &self,
        id: DocumentId,
        history_id: i64,
    ) -> RepositoryResult<Option<DocumentSnapshotHistory>> {
        let row = sqlx::query(
            "SELECT id, event_id, snapshot, actor_id, created_at \
             FROM document_snapshot_histories \
             WHERE document_id = $1 AND id = $2",
        )
        .bind(id.as_uuid())
        .bind(history_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load document snapshot history",
        ))?;
        row.map(|row| {
            Ok(DocumentSnapshotHistory {
                id: column(&row, "id")?,
                document_id: id,
                event_id: column(&row, "event_id")?,
                snapshot: column(&row, "snapshot")?,
                actor_id: optional_user_id_from_row(&row, "actor_id")?,
                created_at: column(&row, "created_at")?,
            })
        })
        .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn archive_document_snapshot(
        &self,
        id: DocumentId,
        actor_id: Option<UserId>,
    ) -> RepositoryResult<Option<DocumentSnapshotHistorySummary>> {
        let Some(loaded) = self.load_document(id).await? else {
            return Ok(None);
        };
        let snapshot = loaded.state().to_vec();
        let event_id = loaded.last_event_id;
        let size_bytes = i64::try_from(snapshot.len()).unwrap_or(i64::MAX);
        let row = sqlx::query(
            "INSERT INTO document_snapshot_histories (document_id, event_id, snapshot, actor_id) \
             VALUES ($1, $2, $3, (SELECT id FROM users WHERE id = $4)) \
             ON CONFLICT (document_id, event_id) DO UPDATE SET \
                 snapshot = EXCLUDED.snapshot \
             RETURNING id, event_id, actor_id, created_at",
        )
        .bind(id.as_uuid())
        .bind(event_id)
        .bind(&snapshot)
        .bind(actor_id.map(|id| id.as_uuid()))
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to archive document snapshot",
        ))?;
        Ok(Some(DocumentSnapshotHistorySummary {
            id: column(&row, "id")?,
            document_id: id,
            event_id: column(&row, "event_id")?,
            actor_id: optional_user_id_from_row(&row, "actor_id")?,
            created_at: column(&row, "created_at")?,
            size_bytes,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_snapshot_histories_before(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start snapshot history purge",
        ))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to start snapshot history purge",
            ))?;
        let result = sqlx::query(
            "WITH ranked AS ( \
                 SELECT id, row_number() OVER ( \
                     PARTITION BY document_id ORDER BY id DESC \
                 ) AS rn \
                 FROM document_snapshot_histories \
                 WHERE created_at < $1 \
             ) \
             DELETE FROM document_snapshot_histories \
             WHERE id IN (SELECT id FROM ranked WHERE rn > $2)",
        )
        .bind(before)
        .bind(keep_per_document.max(0))
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to purge expired snapshot histories",
        ))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit snapshot history purge",
            ))?;
        Ok(result.rows_affected())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_document_snapshot(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<Option<DocumentSnapshotSummary>> {
        let Some(loaded) = self.load_document(id).await? else {
            return Ok(None);
        };
        let snapshot = loaded.state().to_vec();
        let size_bytes = i64::try_from(snapshot.len()).unwrap_or(i64::MAX);
        let blob_ids: Vec<Uuid> = loaded
            .document()
            .referenced_blob_ids()
            .into_iter()
            .map(|blob| blob.as_uuid())
            .collect();
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start document snapshot creation",
        ))?;
        let counter_row = sqlx::query(
            "UPDATE documents \
             SET next_snapshot_counter = next_snapshot_counter + 1 \
             WHERE id = $1 AND deleted_at IS NULL \
             RETURNING next_snapshot_counter",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to reserve document snapshot counter",
        ))?;
        let Some(counter_row) = counter_row else {
            let trashed: Option<bool> =
                sqlx::query_scalar("SELECT deleted_at IS NOT NULL FROM documents WHERE id = $1")
                    .bind(id.as_uuid())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage("Failed to check document state"))?;
            return match trashed {
                Some(true) => Err(RepositoryError::DocumentTrashed),
                _ => Ok(None),
            };
        };
        let counter: i64 = column(&counter_row, "next_snapshot_counter")?;
        let row = sqlx::query(
            "INSERT INTO document_snapshots \
                 (document_id, counter, snapshot, size_bytes, actor_id) \
             VALUES ($1, $2, $3, $4, (SELECT id FROM users WHERE id = $5)) \
             RETURNING id, counter, actor_id, created_at, size_bytes",
        )
        .bind(id.as_uuid())
        .bind(counter)
        .bind(&snapshot)
        .bind(size_bytes)
        .bind(actor_id.as_uuid())
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to store document snapshot",
        ))?;
        let snapshot_id: i64 = column(&row, "id")?;
        if !blob_ids.is_empty() {
            sqlx::query(
                "INSERT INTO document_snapshot_blobs (snapshot_id, document_id, blob_id) \
                 SELECT $1, $2, blob_id FROM unnest($3::uuid[]) AS blob_id \
                 ON CONFLICT DO NOTHING",
            )
            .bind(snapshot_id)
            .bind(id.as_uuid())
            .bind(&blob_ids)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to record snapshot blob references",
            ))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document snapshot",
            ))?;
        Ok(Some(DocumentSnapshotSummary {
            id: snapshot_id,
            document_id: id,
            counter: column(&row, "counter")?,
            actor_id: optional_user_id_from_row(&row, "actor_id")?,
            created_at: column(&row, "created_at")?,
            size_bytes: column(&row, "size_bytes")?,
        }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_document_snapshots(
        &self,
        id: DocumentId,
        before_counter: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentSnapshotSummary>>> {
        let mut qb = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT s.id, s.counter, s.actor_id, s.created_at, s.size_bytes \
             FROM documents d \
             LEFT JOIN LATERAL ( \
                 SELECT id, counter, actor_id, created_at, size_bytes \
                 FROM document_snapshots \
                 WHERE document_id = d.id",
        );
        if let Some(before) = before_counter {
            qb.push(" AND counter < ").push_bind(before);
        }
        qb.push(" ORDER BY counter DESC LIMIT ")
            .push_bind(limit)
            .push(") s ON true WHERE d.id = ")
            .push_bind(id.as_uuid())
            .push(" ORDER BY s.counter DESC");
        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to list document snapshots",
            ))?;
        if rows.is_empty() {
            return Ok(None);
        }
        let mut snapshots = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(snapshot_id) = column::<Option<i64>>(&row, "id")? else {
                continue;
            };
            snapshots.push(DocumentSnapshotSummary {
                id: snapshot_id,
                document_id: id,
                counter: column(&row, "counter")?,
                actor_id: optional_user_id_from_row(&row, "actor_id")?,
                created_at: column(&row, "created_at")?,
                size_bytes: column(&row, "size_bytes")?,
            });
        }
        Ok(Some(snapshots))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_snapshot(
        &self,
        id: DocumentId,
        snapshot_id: i64,
    ) -> RepositoryResult<Option<DocumentSnapshot>> {
        let row = sqlx::query(
            "SELECT id, counter, snapshot, size_bytes, actor_id, created_at \
             FROM document_snapshots \
             WHERE document_id = $1 AND id = $2",
        )
        .bind(id.as_uuid())
        .bind(snapshot_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load document snapshot"))?;
        row.map(|row| {
            Ok(DocumentSnapshot {
                id: column(&row, "id")?,
                document_id: id,
                counter: column(&row, "counter")?,
                snapshot: column(&row, "snapshot")?,
                size_bytes: column(&row, "size_bytes")?,
                actor_id: optional_user_id_from_row(&row, "actor_id")?,
                created_at: column(&row, "created_at")?,
            })
        })
        .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn restore_document_snapshot(
        &self,
        id: DocumentId,
        snapshot_id: i64,
        actor_id: UserId,
    ) -> RepositoryResult<Option<RestoredDocumentSnapshot>> {
        let Some(target) = self.get_document_snapshot(id, snapshot_id).await? else {
            return Ok(None);
        };
        let summary = DocumentSnapshotSummary {
            id: target.id,
            document_id: target.document_id,
            counter: target.counter,
            actor_id: target.actor_id,
            created_at: target.created_at,
            size_bytes: target.size_bytes,
        };
        self.documents
            .restore_snapshot(id, actor_id, summary, target.snapshot)
            .await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_snapshot_referrer_document_ids(
        &self,
        blob_id: DocumentId,
    ) -> RepositoryResult<Vec<DocumentId>> {
        let rows = sqlx::query_scalar::<_, Uuid>(
            "SELECT DISTINCT document_id FROM document_snapshot_blobs WHERE blob_id = $1",
        )
        .bind(blob_id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list snapshot referrer documents",
        ))?;
        Ok(rows.into_iter().map(DocumentId::from).collect())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentActivity>> {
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
        let rows = match before {
            Some((before_created_at, before_id)) => {
                sqlx::query(
                    "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
                     FROM documents \
                     WHERE author_id = $1 \
                       AND (created_at, id) < ($2, $3) \
                       AND deleted_at IS NULL \
                       AND properties->>'content_type' = 'page' \
                       AND properties ? 'folder' \
                     ORDER BY created_at DESC, id DESC LIMIT $4",
                )
                .bind(actor_id.as_uuid())
                .bind(before_created_at)
                .bind(before_id.as_uuid())
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            None => {
                sqlx::query(
                    "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
                     FROM documents \
                     WHERE author_id = $1 \
                       AND deleted_at IS NULL \
                       AND properties->>'content_type' = 'page' \
                       AND properties ? 'folder' \
                     ORDER BY created_at DESC, id DESC LIMIT $2",
                )
                .bind(actor_id.as_uuid())
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
        }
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
        let rows = match before {
            Some((before_mentioned_at, before_id)) => {
                sqlx::query(
                    "SELECT document.id, document.created_at, document.updated_at, document.deleted_at, \
                            document.deleted_by, document.properties, mention.mentioned_at \
                     FROM document_mentions mention \
                     JOIN documents document ON document.id = mention.document_id \
                     WHERE mention.user_id = $1 \
                       AND (mention.mentioned_at, mention.document_id) < ($2, $3) \
                       AND document.deleted_at IS NULL \
                       AND document.properties->>'content_type' IS DISTINCT FROM 'user-profile' \
                     ORDER BY mention.mentioned_at DESC, mention.document_id DESC LIMIT $4",
                )
                .bind(member.as_uuid())
                .bind(before_mentioned_at)
                .bind(before_id.as_uuid())
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            None => {
                sqlx::query(
                    "SELECT document.id, document.created_at, document.updated_at, document.deleted_at, \
                            document.deleted_by, document.properties, mention.mentioned_at \
                     FROM document_mentions mention \
                     JOIN documents document ON document.id = mention.document_id \
                     WHERE mention.user_id = $1 \
                       AND document.deleted_at IS NULL \
                       AND document.properties->>'content_type' IS DISTINCT FROM 'user-profile' \
                     ORDER BY mention.mentioned_at DESC, mention.document_id DESC LIMIT $2",
                )
                .bind(member.as_uuid())
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
        }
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
        let rows = match before {
            Some((before_commented_at, before_id)) => {
                sqlx::query(
                    "SELECT document.id, document.created_at, document.updated_at, document.deleted_at, \
                            document.deleted_by, document.properties, comment.commented_at \
                     FROM document_comments comment \
                     JOIN documents document ON document.id = comment.document_id \
                     WHERE comment.user_id = $1 \
                       AND (comment.commented_at, comment.document_id) < ($2, $3) \
                       AND document.deleted_at IS NULL \
                       AND document.properties->>'content_type' IS DISTINCT FROM 'user-profile' \
                     ORDER BY comment.commented_at DESC, comment.document_id DESC LIMIT $4",
                )
                .bind(member.as_uuid())
                .bind(before_commented_at)
                .bind(before_id.as_uuid())
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            None => {
                sqlx::query(
                    "SELECT document.id, document.created_at, document.updated_at, document.deleted_at, \
                            document.deleted_by, document.properties, comment.commented_at \
                     FROM document_comments comment \
                     JOIN documents document ON document.id = comment.document_id \
                     WHERE comment.user_id = $1 \
                       AND document.deleted_at IS NULL \
                       AND document.properties->>'content_type' IS DISTINCT FROM 'user-profile' \
                     ORDER BY comment.commented_at DESC, comment.document_id DESC LIMIT $2",
                )
                .bind(member.as_uuid())
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
        }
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
    async fn get_user_profile_document(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let row = sqlx::query(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents \
             WHERE deleted_at IS NULL \
               AND properties->>'content_type' = 'user-profile' \
               AND properties->>'owner_user_id' = $1 \
             LIMIT 1",
        )
        .bind(user_id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load user profile document",
        ))?;

        row.as_ref().map(document_summary_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let Some(updates) = properties.as_object() else {
            return Err(RepositoryError::InvalidUpdate(
                "Document properties must be a JSON object".to_string(),
            ));
        };
        let has_access_change = updates.contains_key("folder")
            || updates.contains_key("parent")
            || updates.contains_key("content_type")
            || updates.contains_key("owner_user_id");
        let has_crdt_updates = has_applicable_crdt_property_overrides(properties);
        let content_type_changed = updates.contains_key("content_type");

        let execute_update = async || -> RepositoryResult<Option<DocumentSummary>> {
            let mut pending_guard = if has_crdt_updates {
                Some(
                    self.search_debouncer
                        .take_and_wait_guard(&self.pool, id)
                        .await,
                )
            } else {
                None
            };
            let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
                "Failed to start document property update",
            ))?;
            if has_access_change {
                sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
                    .execute(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to lock access generation for document property update",
                    ))?;
            }
            let summary = if has_crdt_updates {
                let current_row = sqlx::query(
                    "SELECT snapshot, snapshot_event_id, properties \
                     FROM documents \
                     WHERE id = $1 AND deleted_at IS NULL \
                     FOR UPDATE",
                )
                .bind(id.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to lock document for property update",
                ))?;
                let Some(current_row) = current_row else {
                    return Ok(None);
                };
                let current_props = column::<Json<Value>>(&current_row, "properties")?.0;
                let current_content_type =
                    current_props.get("content_type").and_then(Value::as_str);
                let next_content_type = updates
                    .get("content_type")
                    .and_then(Value::as_str)
                    .or(current_content_type);
                let is_blob = current_content_type == Some(crate::auth::BLOB_CONTENT_TYPE)
                    || next_content_type == Some(crate::auth::BLOB_CONTENT_TYPE);
                if is_blob {
                    let row = sqlx::query(
                        "UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
                         WHERE id = $1 AND deleted_at IS NULL \
                         RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
                    )
                    .bind(id.as_uuid())
                    .bind(Json(properties))
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(document_write_error("Failed to update document properties"))?;
                    row.map(|row| document_summary_from_row(&row)).transpose()?
                } else {
                    let snapshot: Vec<u8> = column(&current_row, "snapshot")?;
                    let snapshot_event_id: i64 = column(&current_row, "snapshot_event_id")?;
                    let tail_rows = sqlx::query(
                        "SELECT id, update_data FROM document_updates \
                         WHERE document_id = $1 AND id > $2 \
                         ORDER BY id ASC",
                    )
                    .bind(id.as_uuid())
                    .bind(snapshot_event_id)
                    .fetch_all(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to load document tail updates for property sync",
                    ))?;
                    let mut max_event_id = snapshot_event_id;
                    let mut tail = Vec::with_capacity(tail_rows.len());
                    for tail_row in &tail_rows {
                        let event_id: i64 = column(tail_row, "id")?;
                        if event_id > max_event_id {
                            max_event_id = event_id;
                        }
                        tail.push(column::<Vec<u8>>(tail_row, "update_data")?);
                    }
                    let pages_by_id = self.pages_by_id;
                    let doc_id_str = id.to_string();
                    let next_ct_owned = next_content_type.map(str::to_owned);
                    let props_clone = properties.clone();
                    let now_ms = Utc::now().timestamp_millis();
                    let (new_snapshot, search_chunks) = tokio::task::spawn_blocking(move || {
                        let mut doc = CrdtDocument::restore(&snapshot, &tail)
                            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
                        let _ = doc.declare_from_row(
                            pages_by_id,
                            &doc_id_str,
                            next_ct_owned.as_deref(),
                        );
                        apply_crdt_property_updates_with_seed(
                            &mut doc,
                            &doc_id_str,
                            Some(&current_props),
                            &props_clone,
                            now_ms,
                        )
                        .map_err(|error| RepositoryError::InvalidUpdate(error.to_string()))?;
                        let search_chunks = doc.extract_search_chunks();
                        Ok::<_, RepositoryError>((doc.encode_state(), search_chunks))
                    })
                    .await
                    .map_err(RepositoryError::storage(
                        "Document property sync task failed",
                    ))??;
                    let row = sqlx::query(
                        "UPDATE documents \
                         SET properties = properties || $2::jsonb, \
                             snapshot = $3, \
                             snapshot_event_id = $4, \
                             snapshot_epoch = snapshot_epoch + 1, \
                             state_current = true, \
                             updated_at = now() \
                         WHERE id = $1 AND deleted_at IS NULL \
                         RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
                    )
                    .bind(id.as_uuid())
                    .bind(Json(properties))
                    .bind(&new_snapshot)
                    .bind(max_event_id)
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(document_write_error("Failed to update document properties"))?;
                    let summary = row.map(|row| document_summary_from_row(&row)).transpose()?;
                    if let Some(ref summary) = summary {
                        replace_search_chunks_in_tx(
                            &mut transaction,
                            id,
                            &search_chunks,
                            summary.updated_at,
                        )
                        .await?;
                    }
                    summary
                }
            } else {
                let row = sqlx::query(
                    "UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
                     WHERE id = $1 AND deleted_at IS NULL \
                     RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
                )
                .bind(id.as_uuid())
                .bind(Json(properties))
                .fetch_optional(&mut *transaction)
                .await
                .map_err(document_write_error("Failed to update document properties"))?;
                row.map(|row| document_summary_from_row(&row)).transpose()?
            };
            if let Some(ref summary) = summary {
                refresh_dependent_triggers_for_source(
                    &mut transaction,
                    id,
                    Some(&summary.properties),
                    summary.updated_at,
                )
                .await?;
                commit_transaction(transaction)
                    .await
                    .map_err(RepositoryError::storage(
                        "Failed to commit document property update",
                    ))?;
                if let Some(mut guard) = pending_guard.take() {
                    guard.disarm();
                    self.search_debouncer.drop_documents([id]);
                }
                if has_access_change {
                    self.access_cache.note_local_access_change();
                }
                self.blob_summary_cache.invalidate(id);
            }
            Ok(summary)
        };

        let summary = if has_crdt_updates {
            self.documents
                .run_exclusive_evicted(id, execute_update)
                .await?
        } else {
            let summary = execute_update().await?;
            if content_type_changed {
                self.documents.discard([id]);
            }
            summary
        };

        Ok(summary)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn revert_document_properties_if_matching(
        &self,
        id: DocumentId,
        expected: &serde_json::Map<String, Value>,
        revert: &BTreeMap<String, Option<Value>>,
    ) -> RepositoryResult<bool> {
        if expected.is_empty() {
            return Ok(false);
        }
        let has_access_change = expected.contains_key("folder")
            || expected.contains_key("parent")
            || expected.contains_key("content_type")
            || expected.contains_key("owner_user_id");
        let content_type_changed = expected.contains_key("content_type");
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start document property revert",
        ))?;
        if has_access_change {
            sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to lock access generation for document property revert",
                ))?;
        }
        let current_row = sqlx::query(
            "SELECT properties FROM documents WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to lock document for property revert",
        ))?;
        let Some(current_row) = current_row else {
            return Ok(false);
        };
        let mut current_props = column::<Json<Value>>(&current_row, "properties")?.0;
        let Some(current_map) = current_props.as_object_mut() else {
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
            commit_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to close document property revert",
                ))?;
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
        let row = sqlx::query(
            "UPDATE documents SET properties = $2::jsonb, updated_at = now() \
             WHERE id = $1 AND deleted_at IS NULL \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(id.as_uuid())
        .bind(Json(&current_props))
        .fetch_optional(&mut *transaction)
        .await
        .map_err(document_write_error("Failed to revert document properties"))?;
        let summary = row.map(|row| document_summary_from_row(&row)).transpose()?;
        if let Some(ref summary) = summary {
            refresh_dependent_triggers_for_source(
                &mut transaction,
                id,
                Some(&summary.properties),
                summary.updated_at,
            )
            .await?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document property revert",
            ))?;
        if summary.is_some() {
            if has_access_change {
                self.access_cache.note_local_access_change();
            }
            self.blob_summary_cache.invalidate(id);
            if content_type_changed {
                self.documents.discard([id]);
            }
            Ok(true)
        } else {
            Ok(false)
        }
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_document_subtree(
        &self,
        id: DocumentId,
        actor_id: UserId,
    ) -> RepositoryResult<DeletedDocuments> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start document deletion",
        ))?;
        let subtree_ids = sqlx::query_scalar::<_, Uuid>(
            "WITH RECURSIVE subtree AS ( \
                 SELECT id FROM documents WHERE id = $1 AND deleted_at IS NULL \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             SELECT id FROM subtree ORDER BY id ASC",
        )
        .bind(id.as_uuid())
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to resolve document subtree for deletion",
        ))?;
        if subtree_ids.is_empty() {
            return Ok(DeletedDocuments::default());
        }
        sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to lock access generation for document deletion",
            ))?;
        let locked_rows = sqlx::query(
            "SELECT id, deleted_at FROM documents \
             WHERE id = ANY($1) \
             ORDER BY id ASC \
             FOR UPDATE",
        )
        .bind(&subtree_ids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock document subtree"))?;
        let mut root_live = false;
        let mut live_subtree_ids = Vec::with_capacity(locked_rows.len());
        for row in &locked_rows {
            let row_id: Uuid = column(row, "id")?;
            let deleted_at: Option<DateTime<Utc>> = column(row, "deleted_at")?;
            if deleted_at.is_none() {
                if row_id == id.as_uuid() {
                    root_live = true;
                }
                live_subtree_ids.push(row_id);
            }
        }
        if !root_live {
            return Ok(DeletedDocuments::default());
        }
        sqlx::query(
            "SELECT document_id FROM live_documents \
             WHERE document_id = ANY($1) \
             ORDER BY document_id ASC \
             FOR UPDATE",
        )
        .bind(&live_subtree_ids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to lock live documents for deletion",
        ))?;
        let notified_user_uuids = sqlx::query_scalar::<_, Uuid>(
            "SELECT DISTINCT user_id \
             FROM user_notifications \
             WHERE document_id = ANY($1) \
                OR target_document_id = ANY($1)",
        )
        .bind(&live_subtree_ids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to find users affected by deleted document notifications",
        ))?;
        lock_document_and_dependent_triggers(&mut transaction, &live_subtree_ids).await?;
        let affected = sqlx::query_scalar::<_, Uuid>(
            "UPDATE documents SET deleted_at = now(), deleted_by = $2, updated_at = now() \
             WHERE id = ANY($1) AND deleted_at IS NULL \
             RETURNING id",
        )
        .bind(&live_subtree_ids)
        .bind(actor_id.as_uuid())
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to move document subtree to trash",
        ))?;
        if !affected.is_empty() {
            let now = whole_milliseconds(Utc::now());
            let mut trashed_sources = HashMap::with_capacity(affected.len());
            for &uuid in &affected {
                trashed_sources.insert(uuid, (None, now));
            }
            refresh_dependent_triggers_for_map(&mut transaction, &trashed_sources).await?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document deletion",
            ))?;
        if !affected.is_empty() {
            self.access_cache.note_local_access_change();
        }
        let affected_ids: Vec<DocumentId> = affected.into_iter().map(DocumentId::from).collect();
        self.documents.discard(affected_ids.iter().copied());
        self.blob_summary_cache
            .invalidate_many(affected_ids.iter().copied());
        let notified_user_ids = notified_user_uuids.into_iter().map(UserId::from).collect();
        Ok(DeletedDocuments {
            document_ids: affected_ids,
            notified_user_ids,
        })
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
        let subtree_ids = sqlx::query_scalar::<_, Uuid>(
            "WITH RECURSIVE root AS ( \
                 SELECT id FROM documents WHERE id = $1 AND deleted_at IS NOT NULL \
             ), \
             subtree AS ( \
                 SELECT id FROM root \
                 UNION \
                 SELECT child.id FROM documents child \
                 JOIN subtree parent ON child.properties->>'parent' = parent.id::text \
             ) \
             SELECT id FROM subtree ORDER BY id ASC",
        )
        .bind(id.as_uuid())
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to resolve document subtree for restore",
        ))?;
        if subtree_ids.is_empty() {
            return Ok(None);
        }
        sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to lock access generation for document restore",
            ))?;
        let locked_rows = sqlx::query(
            "SELECT id, deleted_at FROM documents \
             WHERE id = ANY($1) \
             ORDER BY id ASC \
             FOR UPDATE",
        )
        .bind(&subtree_ids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock document subtree"))?;
        let mut deleted_at: Option<DateTime<Utc>> = None;
        for row in &locked_rows {
            if column::<Uuid>(row, "id")? == id.as_uuid() {
                deleted_at = column::<Option<DateTime<Utc>>>(row, "deleted_at")?;
                break;
            }
        }
        let Some(deleted_at) = deleted_at else {
            return Ok(None);
        };
        let rows = sqlx::query(
            "UPDATE documents SET deleted_at = NULL, deleted_by = NULL, updated_at = now() \
             WHERE id = ANY($1) AND deleted_at = $2 \
             RETURNING id, created_at, updated_at, deleted_at, deleted_by, properties",
        )
        .bind(&subtree_ids)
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
        let mut restored_page_uuids = Vec::new();
        let mut restored_non_page_non_blob_ids = Vec::new();
        let restored_now = whole_milliseconds(Utc::now());
        for row in &rows {
            let summary = document_summary_from_row(row)?;
            let content_type = summary
                .properties
                .get("content_type")
                .and_then(Value::as_str);
            if content_type == Some("page") {
                restored_page_uuids.push(summary.id.as_uuid());
            } else if content_type != Some(crate::auth::BLOB_CONTENT_TYPE) {
                restored_non_page_non_blob_ids.push(summary.id);
            }
            affected.push(summary.id);
            affected_uuids.push(summary.id.as_uuid());
            if summary.id == id {
                root = Some(summary.clone());
            }
            summaries.push(summary);
        }
        if !affected_uuids.is_empty() {
            let auto_rows = sqlx::query(
                "SELECT document_id, automation_id, definition, anchor_at \
                 FROM document_automations \
                 WHERE document_id = ANY($1) \
                 ORDER BY document_id, automation_id",
            )
            .bind(&affected_uuids)
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to read automations for restored documents",
            ))?;
            let mut sched_docs = Vec::new();
            let mut sched_autos = Vec::new();
            let mut sched_nexts: Vec<Option<DateTime<Utc>>> = Vec::new();
            let mut sched_errors: Vec<Option<String>> = Vec::new();
            for row in &auto_rows {
                let doc_uuid: Uuid = column(row, "document_id")?;
                let auto_id: String = column(row, "automation_id")?;
                let definition = column::<Json<Value>>(row, "definition")?.0;
                let anchor_at: Option<DateTime<Utc>> = column(row, "anchor_at")?;
                let next = next_scheduled_run(&definition, anchor_at, None, restored_now);
                if next.at.is_some() || next.error.is_some() {
                    sched_docs.push(doc_uuid);
                    sched_autos.push(auto_id);
                    sched_nexts.push(next.at);
                    sched_errors.push(next.error);
                }
            }
            if !sched_docs.is_empty() {
                sqlx::query(
                    "INSERT INTO active_automation_schedules \
                         (document_id, automation_id, next_run_at, schedule_error) \
                     SELECT entry.document_id, entry.automation_id, \
                            entry.next_run_at, entry.schedule_error \
                     FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::text[]) \
                          AS entry(document_id, automation_id, next_run_at, schedule_error) \
                     ON CONFLICT (document_id, automation_id) DO UPDATE SET \
                         next_run_at = EXCLUDED.next_run_at, \
                         schedule_error = EXCLUDED.schedule_error",
                )
                .bind(&sched_docs)
                .bind(&sched_autos)
                .bind(&sched_nexts)
                .bind(&sched_errors)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to restore active automation schedules",
                ))?;
            }

            let mut restored_pages: Vec<(
                DocumentId,
                Vec<ScheduledAutomation>,
                DocumentTriggerProjection,
            )> = Vec::new();
            if !restored_page_uuids.is_empty() {
                let page_rows = sqlx::query(
                    "SELECT d.id, d.snapshot, d.snapshot_event_id, d.snapshot_epoch, d.state_current, \
                            d.created_at, d.crdt_clients, d.properties, \
                            COALESCE(t.tail_ids, '{}'::bigint[]) AS tail_ids, \
                            COALESCE(t.tail_created_ats, '{}'::timestamptz[]) AS tail_created_ats, \
                            COALESCE(t.tail_updates, '{}'::bytea[]) AS tail_updates \
                     FROM documents d \
                     LEFT JOIN LATERAL ( \
                         SELECT array_agg(u.id ORDER BY u.id) AS tail_ids, \
                                array_agg(u.created_at ORDER BY u.id) AS tail_created_ats, \
                                array_agg(u.update_data ORDER BY u.id) AS tail_updates \
                         FROM document_updates u \
                         WHERE NOT d.state_current \
                           AND u.document_id = d.id \
                           AND u.id > d.snapshot_event_id \
                     ) AS t ON true \
                     WHERE d.id = ANY($1) \
                     ORDER BY d.id ASC",
                )
                .bind(&restored_page_uuids)
                .fetch_all(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to load restored page documents for trigger re-projection",
                ))?;
                let mut raws = Vec::with_capacity(page_rows.len());
                let mut total_bytes: usize = 0;
                let mut any_tail = false;
                for row in &page_rows {
                    let doc_uuid: Uuid = column(row, "id")?;
                    let tail = tail_updates_from_row(row)?;
                    if !tail.is_empty() {
                        any_tail = true;
                    }
                    let raw = raw_stored_document(
                        row,
                        DocumentId::from(doc_uuid),
                        tail,
                        self.pages_by_id,
                    )?;
                    total_bytes = total_bytes.saturating_add(raw.snapshot.len());
                    raws.push(raw);
                }
                let derive_all = move |raws: Vec<RawStoredDocument>| {
                    let mut derived = Vec::with_capacity(raws.len());
                    for raw in raws {
                        let doc_id = raw.id;
                        match restore_stored_document(raw) {
                            Ok(stored) => {
                                let doc_id_str = doc_id.to_string();
                                let automations = scheduled_automations(&stored.document);
                                let triggers =
                                    projected_triggers(&stored.document, Some(&doc_id_str));
                                derived.push((doc_id, automations, triggers));
                            }
                            Err(error) => {
                                tracing::warn!(
                                    error = &error as &dyn std::error::Error,
                                    document_id = %doc_id,
                                    "Skipped trigger re-projection for an unreadable restored page"
                                );
                            }
                        }
                    }
                    derived
                };
                restored_pages =
                    if total_bytes >= BLOCKING_RESTORE_MIN_BYTES || raws.len() > 2 || any_tail {
                        tokio::task::spawn_blocking(move || derive_all(raws))
                            .await
                            .map_err(RepositoryError::storage(
                                "Restored document trigger projection task failed",
                            ))?
                    } else {
                        derive_all(raws)
                    };
            }

            let affected_set: HashSet<Uuid> = affected_uuids.iter().copied().collect();
            let mut external_source_ids: BTreeSet<Uuid> = BTreeSet::new();
            for (_, _, projection) in &restored_pages {
                for src_id in unresolved_trigger_source_ids(projection) {
                    if !affected_set.contains(&src_id) {
                        external_source_ids.insert(src_id);
                    }
                }
            }
            let external_source_vec: Vec<Uuid> = external_source_ids.into_iter().collect();
            let mut source_props =
                load_trigger_source_properties_for_share(&mut transaction, &external_source_vec)
                    .await?;
            for summary in &summaries {
                source_props.insert(summary.id, summary.properties.clone());
            }
            lock_document_and_dependent_triggers(&mut transaction, &affected_uuids).await?;
            for (doc_id, automations, projection) in &restored_pages {
                sync_automation_trigger_subscriptions(&mut transaction, *doc_id, automations)
                    .await?;
                sync_document_triggers(
                    &mut transaction,
                    *doc_id,
                    projection,
                    &source_props,
                    restored_now,
                    true,
                    true,
                )
                .await?;
            }
            for doc_id in &restored_non_page_non_blob_ids {
                mark_triggers_indexed_in_tx(&mut transaction, *doc_id, restored_now).await?;
            }
            refresh_dependent_triggers_for_sources(&mut transaction, &summaries).await?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit document restore",
            ))?;
        if !affected.is_empty() {
            self.access_cache.note_local_access_change();
            self.blob_summary_cache
                .invalidate_many(affected.iter().copied());
        }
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
                 WHERE properties->>'content_type' = 'blob' \
                   AND properties @> jsonb_build_object( \
                       'referrers', jsonb_build_array(target.id) \
                   ) \
             ) AS blob",
        )
        .bind(&ids)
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
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit update compaction",
            ))?;
        Ok(result.rows_affected())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
        sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to lock access generation for trash purge",
            ))?;
        let ids: Vec<Uuid> = sqlx::query_scalar(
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
                 SELECT document.id FROM documents document \
                 JOIN subtree ON subtree.id = document.id \
                 ORDER BY document.id ASC \
                 FOR UPDATE",
        )
        .bind(before)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to lock trash purge targets",
        ))?;
        if ids.is_empty() {
            commit_transaction(transaction)
                .await
                .map_err(RepositoryError::storage("Failed to commit trash purge"))?;
            return Ok(0);
        }
        let purged = sqlx::query(
            "DELETE FROM documents \
             WHERE id = ANY($1) \
             RETURNING id",
        )
        .bind(&ids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to purge trash"))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to commit trash purge"))?;
        self.discard_purged(&purged)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>> {
        let rows = sqlx::query(
            "SELECT properties->>'path' AS path FROM documents \
             WHERE properties->>'content_type' = 'blob' \
               AND properties @> '{\"content_type\":\"blob\"}'::jsonb \
               AND properties->>'path' IS NOT NULL",
        )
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
        let result = sqlx::query(
            "UPDATE documents \
             SET properties = jsonb_set( \
                 properties, '{referrers}', \
                 COALESCE(properties->'referrers', '[]'::jsonb) || to_jsonb($2::text)) \
             WHERE id = $1 \
               AND properties->>'content_type' = 'blob' \
               AND jsonb_typeof(COALESCE(properties->'referrers', '[]'::jsonb)) = 'array' \
               AND NOT COALESCE(properties->'referrers', '[]'::jsonb) ? $2::text \
               AND jsonb_array_length(COALESCE(properties->'referrers', '[]'::jsonb)) < $3",
        )
        .bind(blob.as_uuid())
        .bind(referrer.to_string())
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to add a blob referrer"))?;
        let updated = result.rows_affected() > 0;
        if updated {
            self.blob_summary_cache.invalidate(blob);
        }
        Ok(updated)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn fill_pending_blob(
        &self,
        id: DocumentId,
        owner_id: UserId,
        stored: &Value,
    ) -> RepositoryResult<bool> {
        let updated: i64 = sqlx::query_scalar(
            "WITH updated AS ( \
                 UPDATE documents SET properties = properties || $2::jsonb, updated_at = now() \
                 WHERE id = $1 \
                   AND properties->>'content_type' = 'blob' \
                   AND properties @> $3::jsonb \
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
        let filled = updated > 0;
        if filled {
            self.blob_summary_cache.invalidate(id);
        }
        Ok(filled)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_uploaded_blobs(
        &self,
        query: &UploadedBlobsQuery,
    ) -> RepositoryResult<Vec<UploadedBlobSummary>> {
        if query.limit <= 0 {
            return Ok(Vec::new());
        }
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
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start pending blob purge",
        ))?;
        sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to lock access generation for pending blob purge",
            ))?;
        let pending_filter = serde_json::json!({
            "content_type": crate::auth::BLOB_CONTENT_TYPE,
            "state": crate::auth::BLOB_PENDING,
        });
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM documents \
             WHERE properties->>'content_type' = 'blob' \
               AND properties @> $2::jsonb \
               AND created_at < $1 \
               AND NOT EXISTS ( \
                   SELECT 1 FROM document_snapshot_blobs sb WHERE sb.blob_id = documents.id \
               ) \
             ORDER BY id ASC \
             FOR UPDATE SKIP LOCKED",
        )
        .bind(before)
        .bind(Json(&pending_filter))
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to lock stale pending blob documents",
        ))?;
        if ids.is_empty() {
            commit_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to commit pending blob purge",
                ))?;
            return Ok(0);
        }
        let purged = sqlx::query(
            "DELETE FROM documents \
             WHERE id = ANY($1) \
             RETURNING id",
        )
        .bind(&ids)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete stale pending blob documents",
        ))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit pending blob purge",
            ))?;
        self.discard_purged(&purged)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start the blob document purge",
        ))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to start the blob document purge",
            ))?;
        sqlx::query("SELECT 1 FROM access_generation WHERE id = TRUE FOR NO KEY UPDATE")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to lock access generation for blob document purge",
            ))?;
        let candidates = sqlx::query_scalar::<_, Uuid>(
            "WITH blobs AS MATERIALIZED ( \
                 SELECT id, created_at, \
                        CASE WHEN jsonb_typeof(properties->'referrers') = 'array' \
                             THEN properties->'referrers' \
                             ELSE '[]'::jsonb END AS referrers \
                 FROM documents \
                 WHERE properties->>'content_type' = 'blob' \
             ), \
             parsed_refs AS ( \
                 SELECT b.id AS blob_id, \
                        CASE \
                            WHEN length(r.val) = 36 \
                             AND substr(r.val, 9, 1) = '-' \
                             AND substr(r.val, 14, 1) = '-' \
                             AND substr(r.val, 19, 1) = '-' \
                             AND substr(r.val, 24, 1) = '-' \
                             AND pg_input_is_valid(r.val, 'uuid') \
                            THEN r.val::uuid \
                        END AS ref_uuid \
                 FROM blobs b \
                 CROSS JOIN LATERAL jsonb_array_elements_text(b.referrers) AS r(val) \
             ), \
             ref_stats AS ( \
                 SELECT pr.blob_id, count(*) AS total_refs, count(d.id) AS live_refs \
                 FROM parsed_refs pr \
                 LEFT JOIN documents d ON d.id = pr.ref_uuid \
                 GROUP BY pr.blob_id \
             ), \
             candidate_ids AS ( \
                 SELECT b.id \
                 FROM blobs b \
                 LEFT JOIN ref_stats rs ON rs.blob_id = b.id \
                 WHERE ( \
                     b.created_at < $1 \
                     AND COALESCE(rs.live_refs, 0) = 0 \
                     AND NOT EXISTS (SELECT 1 FROM document_snapshot_blobs sb WHERE sb.blob_id = b.id) \
                 ) OR ( \
                     COALESCE(rs.total_refs, 0) > COALESCE(rs.live_refs, 0) \
                 ) \
             ) \
             SELECT blob.id \
             FROM documents blob \
             WHERE blob.id IN (SELECT id FROM candidate_ids) \
             ORDER BY blob.id \
             FOR UPDATE SKIP LOCKED",
        )
        .bind(before)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to lock candidate blob documents"))?;
        if candidates.is_empty() {
            commit_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to commit the blob document purge",
                ))?;
            return Ok(0);
        }
        let purged = sqlx::query(
            "DELETE FROM documents blob \
             WHERE blob.id = ANY($2) \
               AND blob.properties->>'content_type' = 'blob' \
               AND blob.created_at < $1 \
               AND NOT EXISTS ( \
                   SELECT 1 FROM document_snapshot_blobs sb WHERE sb.blob_id = blob.id \
               ) \
               AND NOT EXISTS ( \
                   SELECT 1 \
                   FROM jsonb_array_elements_text( \
                       CASE WHEN jsonb_typeof(blob.properties->'referrers') = 'array' \
                            THEN blob.properties->'referrers' \
                            ELSE '[]'::jsonb END) AS referrer(id) \
                   JOIN documents document ON document.id = CASE \
                       WHEN length(referrer.id) = 36 \
                        AND substr(referrer.id, 9, 1) = '-' \
                        AND substr(referrer.id, 14, 1) = '-' \
                        AND substr(referrer.id, 19, 1) = '-' \
                        AND substr(referrer.id, 24, 1) = '-' \
                        AND pg_input_is_valid(referrer.id, 'uuid') \
                       THEN referrer.id::uuid END \
               ) \
             RETURNING blob.id",
        )
        .bind(before)
        .bind(&candidates)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete unreferenced blob documents",
        ))?;
        sqlx::query(
            "UPDATE documents blob \
             SET properties = jsonb_set(blob.properties, '{referrers}', COALESCE(( \
                 SELECT jsonb_agg(referrer.id ORDER BY referrer.position) \
                 FROM jsonb_array_elements_text(blob.properties->'referrers') \
                      WITH ORDINALITY AS referrer(id, position) \
                 JOIN documents document ON document.id = CASE \
                     WHEN length(referrer.id) = 36 \
                      AND substr(referrer.id, 9, 1) = '-' \
                      AND substr(referrer.id, 14, 1) = '-' \
                      AND substr(referrer.id, 19, 1) = '-' \
                      AND substr(referrer.id, 24, 1) = '-' \
                      AND pg_input_is_valid(referrer.id, 'uuid') \
                     THEN referrer.id::uuid END \
             ), '[]'::jsonb)) \
             WHERE blob.id = ANY($1) \
               AND blob.properties->>'content_type' = 'blob' \
               AND jsonb_typeof(blob.properties->'referrers') = 'array' \
               AND EXISTS ( \
                   SELECT 1 \
                   FROM jsonb_array_elements_text(blob.properties->'referrers') AS referrer(id) \
                   WHERE NOT EXISTS ( \
                       SELECT 1 FROM documents document WHERE document.id = CASE \
                           WHEN length(referrer.id) = 36 \
                            AND substr(referrer.id, 9, 1) = '-' \
                            AND substr(referrer.id, 14, 1) = '-' \
                            AND substr(referrer.id, 19, 1) = '-' \
                            AND substr(referrer.id, 24, 1) = '-' \
                            AND pg_input_is_valid(referrer.id, 'uuid') \
                           THEN referrer.id::uuid END \
                   ) \
               )",
        )
        .bind(&candidates)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to remove gone referrers from blob documents",
        ))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit the blob document purge",
            ))?;
        self.blob_summary_cache
            .invalidate_many(candidates.iter().copied().map(DocumentId::from));
        self.discard_purged(&purged)
    }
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
            "SELECT s.document_id, s.automation_id, a.author_id, \
                    a.definition, s.next_run_at, a.anchor_at, \
                    COALESCE(btrim(a.definition->>'name'), '') AS name \
             FROM active_automation_schedules s \
             JOIN document_automations a \
               ON a.document_id = s.document_id \
              AND a.automation_id = s.automation_id \
             WHERE s.next_run_at <= $1 \
             ORDER BY s.next_run_at, s.document_id, s.automation_id \
             LIMIT $2 \
             FOR UPDATE OF s SKIP LOCKED",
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
                    definition,
                },
                next,
            ))
        };
        let mut due = Vec::with_capacity(rows.len());
        let (mut u_docs, mut u_ids, mut u_nexts, mut u_errors) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let (mut d_docs, mut d_ids) = (Vec::new(), Vec::new());
        for row in &rows {
            match read(row) {
                Ok((claimed, next)) => {
                    if next.at.is_some() || next.error.is_some() {
                        u_docs.push(claimed.document_id.as_uuid());
                        u_ids.push(claimed.automation_id.clone());
                        u_nexts.push(next.at);
                        u_errors.push(next.error);
                    } else {
                        d_docs.push(claimed.document_id.as_uuid());
                        d_ids.push(claimed.automation_id.clone());
                    }
                    due.push(claimed);
                }
                Err(error) => tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Skipped a scheduled automation that could not be read"
                ),
            }
        }
        if !u_docs.is_empty() {
            sqlx::query(
                "UPDATE active_automation_schedules s \
                 SET next_run_at = claimed.next_run_at, schedule_error = claimed.schedule_error \
                 FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::text[]) \
                      AS claimed(document_id, automation_id, next_run_at, schedule_error) \
                 WHERE s.document_id = claimed.document_id \
                   AND s.automation_id = claimed.automation_id",
            )
            .bind(&u_docs)
            .bind(&u_ids)
            .bind(&u_nexts)
            .bind(&u_errors)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        }
        if !d_docs.is_empty() {
            sqlx::query(
                "DELETE FROM active_automation_schedules s \
                 USING unnest($1::uuid[], $2::text[]) AS claimed(document_id, automation_id) \
                 WHERE s.document_id = claimed.document_id \
                   AND s.automation_id = claimed.automation_id",
            )
            .bind(&d_docs)
            .bind(&d_ids)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to claim due automations"))?;
        Ok(due)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn claim_due_triggers(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<ClaimedTrigger>> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to claim due triggers"))?;
        let rows = sqlx::query(
            "SELECT t.document_id, t.owner_kind, t.owner_id, t.trigger_kind, t.slot_key, \
                    t.parent_block_id, t.recurrence_kind, t.recurrence_json, \
                    t.fire_at, t.occurrence_key, t.notification_json \
             FROM document_triggers t \
             WHERE t.fire_at IS NOT NULL \
               AND t.fire_at <= $1 \
               AND (t.last_fired_occurrence_key IS NULL \
                    OR t.last_fired_occurrence_key IS DISTINCT FROM t.occurrence_key) \
               AND (t.occurrence_key IS NOT NULL OR t.last_fired_at IS NULL) \
             ORDER BY t.fire_at, t.document_id, t.owner_kind, t.owner_id, t.trigger_kind, t.slot_key \
             LIMIT $2 \
             FOR UPDATE OF t SKIP LOCKED",
        )
        .bind(now)
        .bind(limit)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to claim due triggers"))?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }

        let now_ms = now.timestamp_millis();
        let mut u_docs = Vec::with_capacity(rows.len());
        let mut u_owner_kinds = Vec::with_capacity(rows.len());
        let mut u_owner_ids = Vec::with_capacity(rows.len());
        let mut u_trigger_kinds = Vec::with_capacity(rows.len());
        let mut u_slot_keys = Vec::with_capacity(rows.len());
        let mut u_next_fire_ats: Vec<Option<DateTime<Utc>>> = Vec::with_capacity(rows.len());
        let mut u_next_occs: Vec<Option<String>> = Vec::with_capacity(rows.len());
        let mut u_last_fired_occs: Vec<Option<String>> = Vec::with_capacity(rows.len());
        let mut u_parents: Vec<Option<String>> = Vec::with_capacity(rows.len());

        let mut claimed = Vec::with_capacity(rows.len());
        for row in &rows {
            let doc_uuid: Uuid = column(row, "document_id")?;
            let owner_kind_str: String = column(row, "owner_kind")?;
            let Some(owner_kind) = TriggerOwnerKind::parse(&owner_kind_str) else {
                continue;
            };
            let owner_id: String = column(row, "owner_id")?;
            let trigger_kind: String = column(row, "trigger_kind")?;
            let slot_key: String = column(row, "slot_key")?;
            let parent_block_id: Option<String> = column(row, "parent_block_id")?;
            let rec_kind: String = column(row, "recurrence_kind")?;
            let rec_json: Option<Value> =
                column::<Option<Json<Value>>>(row, "recurrence_json")?.map(|Json(value)| value);
            let recurrence = TriggerRecurrence::from_parts(&rec_kind, rec_json.as_ref());
            let fire_at: DateTime<Utc> = column(row, "fire_at")?;
            let occ: Option<String> = column(row, "occurrence_key")?;
            let notification: Option<TriggerNotificationSpec> =
                column::<Option<Json<Value>>>(row, "notification_json")?
                    .and_then(|Json(value)| serde_json::from_value(value).ok());

            let (next_fire_at, next_occ) =
                if let Some((next_ms, next_o)) = advance_after_fire(&recurrence, now_ms) {
                    (DateTime::from_timestamp_millis(next_ms), Some(next_o))
                } else if occ.is_none() {
                    (None, None)
                } else {
                    (Some(fire_at), occ.clone())
                };

            u_docs.push(doc_uuid);
            u_owner_kinds.push(owner_kind_str);
            u_owner_ids.push(owner_id.clone());
            u_trigger_kinds.push(trigger_kind.clone());
            u_slot_keys.push(slot_key.clone());
            u_next_fire_ats.push(next_fire_at);
            u_next_occs.push(next_occ);
            u_last_fired_occs.push(occ.clone());
            u_parents.push(parent_block_id.clone());

            claimed.push(ClaimedTrigger {
                document_id: DocumentId::from(doc_uuid),
                owner_kind,
                owner_id,
                trigger_kind,
                slot_key,
                parent_block_id,
                fire_at,
                occurrence_key: occ,
                dependencies: Vec::new(),
                notification,
                automations: Vec::new(),
            });
        }

        if u_docs.is_empty() {
            return Ok(Vec::new());
        }

        sqlx::query(
            "UPDATE document_triggers target \
             SET fire_at = claimed.fire_at, \
                 occurrence_key = claimed.occurrence_key, \
                 last_fired_occurrence_key = claimed.last_fired_occurrence_key, \
                 last_fired_at = $9, \
                 updated_at = $9 \
             FROM unnest( \
                 $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], \
                 $6::timestamptz[], $7::text[], $8::text[] \
             ) AS claimed( \
                 document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                 fire_at, occurrence_key, last_fired_occurrence_key \
             ) \
             WHERE target.document_id = claimed.document_id \
               AND target.owner_kind = claimed.owner_kind \
               AND target.owner_id = claimed.owner_id \
               AND target.trigger_kind = claimed.trigger_kind \
               AND target.slot_key = claimed.slot_key",
        )
        .bind(&u_docs)
        .bind(&u_owner_kinds)
        .bind(&u_owner_ids)
        .bind(&u_trigger_kinds)
        .bind(&u_slot_keys)
        .bind(&u_next_fire_ats)
        .bind(&u_next_occs)
        .bind(&u_last_fired_occs)
        .bind(now)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to mark claimed triggers fired",
        ))?;

        let dep_rows = sqlx::query(
            "SELECT d.document_id, d.owner_kind, d.owner_id, d.trigger_kind, d.slot_key, \
                    d.source_document_id, d.source_property \
             FROM document_trigger_dependencies d \
             JOIN unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[]) \
                  AS c(document_id, owner_kind, owner_id, trigger_kind, slot_key) \
               ON d.document_id = c.document_id \
              AND d.owner_kind = c.owner_kind \
              AND d.owner_id = c.owner_id \
              AND d.trigger_kind = c.trigger_kind \
              AND d.slot_key = c.slot_key",
        )
        .bind(&u_docs)
        .bind(&u_owner_kinds)
        .bind(&u_owner_ids)
        .bind(&u_trigger_kinds)
        .bind(&u_slot_keys)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load dependencies for claimed triggers",
        ))?;

        let mut deps_by_key: HashMap<
            (Uuid, String, String, String, String),
            Vec<ClaimedTriggerDependency>,
        > = HashMap::new();
        for row in &dep_rows {
            let key = (
                column::<Uuid>(row, "document_id")?,
                column::<String>(row, "owner_kind")?,
                column::<String>(row, "owner_id")?,
                column::<String>(row, "trigger_kind")?,
                column::<String>(row, "slot_key")?,
            );
            deps_by_key
                .entry(key)
                .or_default()
                .push(ClaimedTriggerDependency {
                    source_document_id: DocumentId::from(column::<Uuid>(
                        row,
                        "source_document_id",
                    )?),
                    source_property: column(row, "source_property")?,
                });
        }

        let sub_rows = sqlx::query(
            "WITH claimed AS MATERIALIZED ( \
                 SELECT document_id, owner_kind, owner_id, parent_block_id, trigger_kind, idx \
                 FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[]) \
                      WITH ORDINALITY AS c(document_id, owner_kind, owner_id, parent_block_id, trigger_kind, idx) \
             ), \
             matched AS ( \
                 SELECT c.idx, s.document_id, s.automation_id \
                 FROM claimed c \
                 JOIN automation_trigger_subscriptions s \
                   ON s.document_id = c.document_id \
                  AND s.target_owner_kind = c.owner_kind \
                  AND s.target_owner_id = c.owner_id \
                  AND s.trigger_kind = c.trigger_kind \
                  AND s.match_scope = 'exact' \
                 UNION ALL \
                 SELECT c.idx, s.document_id, s.automation_id \
                 FROM claimed c \
                 JOIN automation_trigger_subscriptions s \
                   ON s.document_id = c.document_id \
                  AND s.target_owner_kind = 'block' \
                  AND s.target_owner_id = c.parent_block_id \
                  AND s.trigger_kind = c.trigger_kind \
                  AND s.match_scope = 'children' \
                 WHERE c.parent_block_id IS NOT NULL \
             ) \
             SELECT DISTINCT ON (m.idx, a.automation_id) \
                    m.idx, a.document_id, a.automation_id, a.author_id, a.definition, \
                    COALESCE(btrim(a.definition->>'name'), '') AS name \
             FROM matched m \
             JOIN document_automations a \
               ON a.document_id = m.document_id \
              AND a.automation_id = m.automation_id \
             ORDER BY m.idx, a.automation_id",
        )
        .bind(&u_docs)
        .bind(&u_owner_kinds)
        .bind(&u_owner_ids)
        .bind(&u_parents)
        .bind(&u_trigger_kinds)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load subscribed automations for claimed triggers",
        ))?;

        let mut subs_by_idx: HashMap<usize, Vec<DueAutomation>> = HashMap::new();
        for row in &sub_rows {
            let idx_raw: i64 = column(row, "idx")?;
            let Ok(idx) = usize::try_from(idx_raw.saturating_sub(1)) else {
                continue;
            };
            let definition = column::<Json<Value>>(row, "definition")?.0;
            subs_by_idx.entry(idx).or_default().push(DueAutomation {
                document_id: DocumentId::from(column::<Uuid>(row, "document_id")?),
                automation_id: column(row, "automation_id")?,
                author_id: user_id_from_row(row, "author_id")?,
                name: column(row, "name")?,
                concurrency: planrs_automation::read_concurrency(&definition),
                definition,
            });
        }

        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit claimed triggers",
            ))?;

        for (idx, item) in claimed.iter_mut().enumerate() {
            let key = (
                item.document_id.as_uuid(),
                item.owner_kind.as_str().to_owned(),
                item.owner_id.clone(),
                item.trigger_kind.clone(),
                item.slot_key.clone(),
            );
            if let Some(deps) = deps_by_key.remove(&key) {
                item.dependencies = deps;
            }
            if let Some(autos) = subs_by_idx.remove(&idx) {
                item.automations = autos;
            }
        }
        Ok(claimed)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_recurring_task_triggers(
        &self,
        after: Option<(DateTime<Utc>, DocumentId, &str)>,
        limit: i64,
    ) -> RepositoryResult<Vec<IndexedRecurringTaskTrigger>> {
        let rows = match after {
            Some((after_fire_at, after_doc_id, after_owner_id)) => {
                sqlx::query(
                    "SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties, \
                            t.owner_id, t.parent_block_id, t.fire_at, t.occurrence_key, t.metadata_json \
                     FROM document_triggers t \
                     JOIN documents d ON d.id = t.document_id \
                     WHERE t.trigger_kind = 'recurring.task_due' \
                       AND t.fire_at IS NOT NULL \
                       AND (t.fire_at, t.document_id, t.owner_id) > ($2, $3, $4) \
                     ORDER BY t.fire_at ASC, t.document_id ASC, t.owner_id ASC \
                     LIMIT $1",
                )
                .bind(limit.max(0))
                .bind(after_fire_at)
                .bind(after_doc_id.as_uuid())
                .bind(after_owner_id)
                .fetch_all(&self.pool)
                .await
            }
            None => {
                sqlx::query(
                    "SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties, \
                            t.owner_id, t.parent_block_id, t.fire_at, t.occurrence_key, t.metadata_json \
                     FROM document_triggers t \
                     JOIN documents d ON d.id = t.document_id \
                     WHERE t.trigger_kind = 'recurring.task_due' \
                       AND t.fire_at IS NOT NULL \
                     ORDER BY t.fire_at ASC, t.document_id ASC, t.owner_id ASC \
                     LIMIT $1",
                )
                .bind(limit.max(0))
                .fetch_all(&self.pool)
                .await
            }
        }
        .map_err(RepositoryError::storage(
            "Failed to list indexed recurring task triggers",
        ))?;
        let mut entries = Vec::with_capacity(rows.len());
        for row in &rows {
            entries.push(IndexedRecurringTaskTrigger {
                document: document_summary_from_row(row)?,
                task_id: column(row, "owner_id")?,
                parent_block_id: column(row, "parent_block_id")?,
                fire_at: column(row, "fire_at")?,
                occurrence_key: column(row, "occurrence_key")?,
                metadata: column::<Option<Json<Value>>>(row, "metadata_json")?
                    .map(|Json(value)| value),
            });
        }
        Ok(entries)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64> {
        const BATCH_SIZE: i64 = 500;
        let mut rescheduled = 0;
        let mut cursor: Option<(Uuid, String)> = None;
        loop {
            let rows = match cursor.as_ref() {
                Some((after_doc, after_auto)) => {
                    sqlx::query(
                        "SELECT s.document_id, s.automation_id, a.definition, a.anchor_at \
                         FROM active_automation_schedules s \
                         JOIN document_automations a \
                           ON a.document_id = s.document_id \
                          AND a.automation_id = s.automation_id \
                         WHERE s.schedule_error IS NOT NULL \
                           AND (s.document_id, s.automation_id) > ($1, $2) \
                         ORDER BY s.document_id, s.automation_id \
                         LIMIT $3",
                    )
                    .bind(*after_doc)
                    .bind(after_auto.as_str())
                    .bind(BATCH_SIZE)
                    .fetch_all(&self.pool)
                    .await
                }
                None => {
                    sqlx::query(
                        "SELECT s.document_id, s.automation_id, a.definition, a.anchor_at \
                         FROM active_automation_schedules s \
                         JOIN document_automations a \
                           ON a.document_id = s.document_id \
                          AND a.automation_id = s.automation_id \
                         WHERE s.schedule_error IS NOT NULL \
                         ORDER BY s.document_id, s.automation_id \
                         LIMIT $1",
                    )
                    .bind(BATCH_SIZE)
                    .fetch_all(&self.pool)
                    .await
                }
            }
            .map_err(RepositoryError::storage(
                "Failed to read the automations the server could not schedule",
            ))?;
            if rows.is_empty() {
                break;
            }
            let batch_len = rows.len();
            let mut u_docs = Vec::new();
            let mut u_autos = Vec::new();
            let mut u_nexts: Vec<Option<DateTime<Utc>>> = Vec::new();
            let mut u_errors: Vec<Option<String>> = Vec::new();
            let mut d_docs = Vec::new();
            let mut d_autos = Vec::new();
            for row in &rows {
                let doc_id: Uuid = column(row, "document_id")?;
                let auto_id: String = column(row, "automation_id")?;
                cursor = Some((doc_id, auto_id.clone()));
                let definition = column::<Json<Value>>(row, "definition")?.0;
                let Some(next) = reread_schedule(&definition, column(row, "anchor_at")?, now)
                else {
                    continue;
                };
                if next.at.is_some() || next.error.is_some() {
                    u_docs.push(doc_id);
                    u_autos.push(auto_id);
                    u_nexts.push(next.at);
                    u_errors.push(next.error);
                } else {
                    d_docs.push(doc_id);
                    d_autos.push(auto_id);
                }
            }
            if !u_docs.is_empty() {
                let updated: i64 = sqlx::query_scalar(
                    "WITH updated AS ( \
                         UPDATE active_automation_schedules s \
                         SET next_run_at = u.next_run_at, schedule_error = u.schedule_error \
                         FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::text[]) \
                              AS u(document_id, automation_id, next_run_at, schedule_error) \
                         WHERE s.document_id = u.document_id \
                           AND s.automation_id = u.automation_id \
                           AND s.schedule_error IS NOT NULL \
                         RETURNING s.next_run_at IS NOT NULL AS has_next \
                     ) \
                     SELECT count(*) FILTER (WHERE has_next)::bigint FROM updated",
                )
                .bind(&u_docs)
                .bind(&u_autos)
                .bind(&u_nexts)
                .bind(&u_errors)
                .fetch_one(&self.pool)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to schedule an automation again",
                ))?;
                rescheduled += u64::try_from(updated).unwrap_or(0);
            }
            if !d_docs.is_empty() {
                sqlx::query(
                    "DELETE FROM active_automation_schedules s \
                     USING unnest($1::uuid[], $2::text[]) AS u(document_id, automation_id) \
                     WHERE s.document_id = u.document_id \
                       AND s.automation_id = u.automation_id \
                       AND s.schedule_error IS NOT NULL",
                )
                .bind(&d_docs)
                .bind(&d_autos)
                .execute(&self.pool)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to clear obsolete automation schedule errors",
                ))?;
            }
            if i64::try_from(batch_len).unwrap_or(BATCH_SIZE) < BATCH_SIZE {
                break;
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
        let run = run.ok_or_else(|| {
            RepositoryError::InvalidCommand(format!("automation '{automation_id}' did not run"))
        })?;
        Ok(Some(ScheduledRun { outcome, run }))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn run_trigger_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        invocation: RepoTriggerInvocation<'_>,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let Some((outcome, run)) = self
            .documents
            .run_trigger_automation(
                id,
                actor_id,
                automation_id,
                invocation,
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
        let rows = sqlx::query(
            "SELECT DISTINCT ON (automation.document_id, automation.automation_id) \
                    automation.document_id, automation.automation_id, automation.author_id, \
                    automation.definition, \
                    COALESCE(btrim(automation.definition->>'name'), '') AS name \
             FROM automation_trigger_subscriptions sub \
             JOIN document_automations automation \
               ON automation.document_id = sub.document_id \
              AND automation.automation_id = sub.automation_id \
             WHERE sub.target_owner_kind = 'plugin' \
               AND sub.target_owner_id = $1 \
               AND sub.trigger_kind = $2 \
               AND sub.inputs_json = $3 \
             ORDER BY automation.document_id, automation.automation_id \
             LIMIT $4",
        )
        .bind(installation_id)
        .bind(trigger)
        .bind(inputs_json)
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
                definition,
            });
        }
        Ok(results)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_plugin_trigger_subscriptions(
        &self,
        installation_id: &str,
    ) -> RepositoryResult<Vec<planrs_plugins::TriggerSubscription>> {
        let rows = sqlx::query(
            "SELECT DISTINCT sub.trigger_kind, sub.inputs_json \
             FROM automation_trigger_subscriptions sub \
             WHERE sub.target_owner_kind = 'plugin' \
               AND sub.target_owner_id = $1 \
             ORDER BY sub.trigger_kind, sub.inputs_json",
        )
        .bind(installation_id)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list active plugin trigger subscriptions",
        ))?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(planrs_plugins::TriggerSubscription {
                trigger: column(row, "trigger_kind")?,
                inputs_json: column(row, "inputs_json")?,
            });
        }
        Ok(out)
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
    async fn record_automation_run_if_unchanged(
        &self,
        id: DocumentId,
        automation_id: &str,
        expected_definition: Option<&Value>,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE document_automations a \
             SET last_run_at = $3, last_result = $4 \
             FROM live_documents ld \
             WHERE a.document_id = $1 \
               AND a.automation_id = $2 \
               AND ld.document_id = a.document_id \
               AND ($5::jsonb IS NULL OR a.definition = $5::jsonb) \
               AND (a.last_run_at IS NULL OR a.last_run_at <= $3)",
        )
        .bind(id.as_uuid())
        .bind(automation_id)
        .bind(at)
        .bind(Json(result))
        .bind(expected_definition.map(Json))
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
            "SELECT a.automation_id, a.every_minutes, \
                    s.next_run_at, s.schedule_error, \
                    a.anchor_at, a.last_run_at, a.last_result \
             FROM document_automations a \
             LEFT JOIN active_automation_schedules s \
               ON s.document_id = a.document_id \
              AND s.automation_id = a.automation_id \
             WHERE a.document_id = $1 \
             ORDER BY a.automation_id",
        )
        .bind(id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list a document's automations",
        ))?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let (plugin_rows, trigger_rows) = tokio::try_join!(
            async {
                sqlx::query(
                    "SELECT DISTINCT automation_id, target_owner_id || '.' || trigger_kind AS key \
                     FROM automation_trigger_subscriptions \
                     WHERE document_id = $1 AND target_owner_kind = 'plugin' \
                     ORDER BY automation_id, key",
                )
                .bind(id.as_uuid())
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to list a document's plugin trigger subscriptions",
                ))
            },
            async {
                sqlx::query(
                    "WITH active_triggers AS MATERIALIZED ( \
                         SELECT owner_kind, owner_id, parent_block_id, trigger_kind, slot_key, fire_at \
                         FROM document_triggers \
                         WHERE document_id = $1 \
                           AND fire_at IS NOT NULL \
                           AND (last_fired_occurrence_key IS NULL \
                                OR last_fired_occurrence_key IS DISTINCT FROM occurrence_key) \
                           AND (occurrence_key IS NOT NULL OR last_fired_at IS NULL) \
                     ), \
                     matched AS ( \
                         SELECT s.automation_id, t.owner_kind, t.owner_id, t.trigger_kind, \
                                t.slot_key, t.fire_at \
                         FROM active_triggers t \
                         JOIN automation_trigger_subscriptions s \
                           ON s.document_id = $1 \
                          AND s.target_owner_kind = t.owner_kind \
                          AND s.target_owner_id = t.owner_id \
                          AND s.trigger_kind = t.trigger_kind \
                          AND s.match_scope = 'exact' \
                         UNION \
                         SELECT s.automation_id, t.owner_kind, t.owner_id, t.trigger_kind, \
                                t.slot_key, t.fire_at \
                         FROM active_triggers t \
                         JOIN automation_trigger_subscriptions s \
                           ON s.document_id = $1 \
                          AND s.target_owner_kind = 'block' \
                          AND s.target_owner_id = t.parent_block_id \
                          AND s.trigger_kind = t.trigger_kind \
                          AND s.match_scope = 'children' \
                         WHERE t.parent_block_id IS NOT NULL \
                     ) \
                     SELECT m.automation_id, m.owner_kind, m.owner_id, m.trigger_kind, m.slot_key, \
                            m.fire_at, \
                            COALESCE(ARRAY_AGG(DISTINCT d.source_document_id) \
                                     FILTER (WHERE d.source_document_id IS NOT NULL), '{}'::uuid[]) AS source_docs \
                     FROM matched m \
                     LEFT JOIN document_trigger_dependencies d \
                       ON d.document_id = $1 \
                      AND d.owner_kind = m.owner_kind \
                      AND d.owner_id = m.owner_id \
                      AND d.trigger_kind = m.trigger_kind \
                      AND d.slot_key = m.slot_key \
                     GROUP BY m.automation_id, m.owner_kind, m.owner_id, m.trigger_kind, m.slot_key, m.fire_at",
                )
                .bind(id.as_uuid())
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to list a document's scheduled trigger projections",
                ))
            }
        )?;
        let mut plugins_by_auto: HashMap<String, Vec<String>> = HashMap::new();
        for row in &plugin_rows {
            let auto_id: String = column(row, "automation_id")?;
            let key: String = column(row, "key")?;
            plugins_by_auto.entry(auto_id).or_default().push(key);
        }
        let mut triggers_by_auto: HashMap<String, Vec<ScheduledTriggerCandidate>> = HashMap::new();
        for row in &trigger_rows {
            let auto_id: String = column(row, "automation_id")?;
            let fire_at: DateTime<Utc> = column(row, "fire_at")?;
            let source_docs: Vec<Uuid> = column(row, "source_docs")?;
            triggers_by_auto
                .entry(auto_id)
                .or_default()
                .push(ScheduledTriggerCandidate {
                    fire_at,
                    source_document_ids: source_docs.into_iter().map(DocumentId::from).collect(),
                });
        }
        rows.iter()
            .map(|row| {
                let automation: String = column(row, "automation_id")?;
                let plugin_triggers = plugins_by_auto
                    .remove(&automation)
                    .unwrap_or_default()
                    .into_iter()
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();
                let scheduled_triggers = triggers_by_auto.remove(&automation).unwrap_or_default();
                Ok(AutomationSchedule {
                    automation,
                    every_minutes: every_minutes_from_row(row)?,
                    next_run_at: column(row, "next_run_at")?,
                    schedule_error: column(row, "schedule_error")?,
                    anchor_at: column(row, "anchor_at")?,
                    last_run_at: column(row, "last_run_at")?,
                    last_result: column::<Option<Json<Value>>>(row, "last_result")?
                        .map(|Json(value)| value),
                    plugin_triggers,
                    scheduled_triggers,
                })
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_folder_property_schemas(
        &self,
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
        let rows = sqlx::query(
            "SELECT folder_key, schema, version, updated_at \
             FROM folder_property_schemas \
             ORDER BY folder_key ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list folder property schemas",
        ))?;
        rows.iter().map(folder_property_schema_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_folder_property_schemas(
        &self,
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
        if folder_keys.is_empty() {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "SELECT folder_key, schema, version, updated_at \
             FROM folder_property_schemas \
             WHERE folder_key = ANY($1) \
             ORDER BY folder_key ASC",
        )
        .bind(folder_keys)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to get folder property schemas",
        ))?;
        rows.iter().map(folder_property_schema_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_descendant_folder_property_schemas(
        &self,
        folder_key: &str,
    ) -> RepositoryResult<Vec<FolderPropertySchemaRecord>> {
        let prefix = escape_like_prefix_folder(folder_key);
        let rows = sqlx::query(
            "SELECT folder_key, schema, version, updated_at \
             FROM folder_property_schemas \
             WHERE folder_key LIKE $1 ESCAPE '\\' \
             ORDER BY folder_key ASC",
        )
        .bind(&prefix)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list descendant folder property schemas",
        ))?;
        rows.iter().map(folder_property_schema_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn upsert_folder_property_schema(
        &self,
        folder_key: &str,
        entries: &[PropertySchemaEntry],
        descendant_updates: &[(String, Vec<PropertySchemaEntry>)],
    ) -> RepositoryResult<FolderPropertySchemaRecord> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to begin folder property schema update",
        ))?;
        let next_version: i64 =
            sqlx::query_scalar("SELECT nextval('folder_property_schema_version_seq')")
                .fetch_one(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to allocate folder property schema version",
                ))?;
        let schema_value = serde_json::to_value(entries).map_err(RepositoryError::storage(
            "Failed to serialize folder property schema",
        ))?;
        let row = sqlx::query(
            "INSERT INTO folder_property_schemas (folder_key, schema, version, updated_at) \
             VALUES ($1, $2, $3, now()) \
             ON CONFLICT (folder_key) DO UPDATE SET \
                 schema = EXCLUDED.schema, \
                 version = EXCLUDED.version, \
                 updated_at = EXCLUDED.updated_at \
             RETURNING folder_key, schema, version, updated_at",
        )
        .bind(folder_key)
        .bind(Json(schema_value))
        .bind(next_version)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to save folder property schema",
        ))?;
        for (descendant_key, cleaned_entries) in descendant_updates {
            let cleaned_value = serde_json::to_value(cleaned_entries).map_err(
                RepositoryError::storage("Failed to serialize descendant folder property schema"),
            )?;
            sqlx::query(
                "UPDATE folder_property_schemas \
                 SET schema = $2, version = $3, updated_at = now() \
                 WHERE folder_key = $1",
            )
            .bind(descendant_key)
            .bind(Json(cleaned_value))
            .bind(next_version)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to update descendant folder property schema",
            ))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit folder property schema update",
            ))?;
        folder_property_schema_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_pages_in_folder_subtree(
        &self,
        folder_key: &str,
    ) -> RepositoryResult<Vec<(DocumentId, String)>> {
        let (lo, hi) = folder_subtree_range(folder_key);
        let rows = sqlx::query(
            "SELECT id, folder FROM ( \
                 SELECT id, folder_path AS folder \
                 FROM documents \
                 WHERE deleted_at IS NULL \
                   AND properties->>'content_type' = 'page' \
                   AND NULLIF(properties->>'parent', '') IS NULL \
                   AND folder_path COLLATE \"C\" = $1 \
                 UNION ALL \
                 SELECT id, folder_path AS folder \
                 FROM documents \
                 WHERE deleted_at IS NULL \
                   AND properties->>'content_type' = 'page' \
                   AND NULLIF(properties->>'parent', '') IS NULL \
                   AND folder_path COLLATE \"C\" >= $2 \
                   AND folder_path COLLATE \"C\" < $3 \
             ) AS s \
             ORDER BY id ASC",
        )
        .bind(folder_key)
        .bind(&lo)
        .bind(&hi)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list pages in folder subtree",
        ))?;
        rows.iter()
            .map(|row| {
                let id = DocumentId::from(column::<Uuid>(row, "id")?);
                let folder: String = column(row, "folder")?;
                Ok((id, folder))
            })
            .collect()
    }
}

impl PostgresRepository {
    async fn search_documents_inner(
        &self,
        query: &RepoDocumentSearchQuery,
        exact_body_only: bool,
    ) -> RepositoryResult<Vec<RepoDocumentSearchCandidate>> {
        if query.query.is_empty_search() || query.limit <= 0 {
            return Ok(Vec::new());
        }
        let search_plan = SearchPlan::from_query(&query.query);
        if search_plan.unresolvable {
            return Ok(Vec::new());
        }
        self.search_debouncer.flush_all(&self.pool).await?;

        let all_tag_markers: Vec<&str> = query
            .query
            .marker_groups
            .iter()
            .flat_map(|group| group.iter().map(String::as_str))
            .collect();
        let all_alt_markers: Vec<&str> = query
            .query
            .token_marker_alts
            .iter()
            .flat_map(|alts| alts.iter().map(String::as_str))
            .collect();

        let full_like = escape_like_pattern(&query.query.normalized);
        let single_pass_trgm = search_plan.trgm_tokens.len() == 1
            && search_plan.trgm_marker_groups.is_empty()
            && search_plan.short_tokens.is_empty()
            && search_plan.short_marker_groups.is_empty()
            && all_tag_markers.is_empty()
            && all_alt_markers.is_empty();

        let mut qb = QueryBuilder::<sqlx::Postgres>::new("");
        if single_pass_trgm {
            let token = search_plan.trgm_tokens[0].token;
            let token_like = escape_like_pattern(token);
            let exact_word_like = (token == query.query.normalized
                && !token.is_empty()
                && token.bytes().all(|b| b.is_ascii_alphanumeric()))
            .then(|| format!("% {token} %"));
            qb.push(
                "WITH title_hits AS ( \
                     SELECT document_id, (CASE WHEN title_lower LIKE ",
            )
            .push_bind(full_like)
            .push(" ESCAPE '\\' THEN 4.0 ELSE 0.0 END + ");
            if let Some(ref word_like) = exact_word_like {
                qb.push("CASE WHEN (' ' || title_lower || ' ') LIKE ")
                    .push_bind(word_like.clone())
                    .push(" ESCAPE '\\' THEN 1.0::real ELSE public.word_similarity(")
                    .push_bind(query.query.normalized.clone())
                    .push(", title_lower) END");
            } else {
                qb.push("public.word_similarity(")
                    .push_bind(query.query.normalized.clone())
                    .push(", title_lower)");
            }
            qb.push(
                " * 3.0) AS title_score \
                     FROM document_search_index \
                     WHERE title_lower LIKE ",
            )
            .push_bind(token_like.clone())
            .push(" ESCAPE '\\' OR ")
            .push_bind(token.to_string())
            .push(
                " OPERATOR(public.<%) title_lower \
                 ), \
                 chunk_hits AS ( \
                     SELECT document_id, MAX(",
            );
            if let Some(ref word_like) = exact_word_like {
                qb.push("CASE WHEN (' ' || chunk_text_lower || ' ') LIKE ")
                    .push_bind(word_like.clone())
                    .push(" ESCAPE '\\' THEN 1.0::real ELSE public.word_similarity(")
                    .push_bind(query.query.normalized.clone())
                    .push(", chunk_text_lower) END");
            } else {
                qb.push("public.word_similarity(")
                    .push_bind(query.query.normalized.clone())
                    .push(", chunk_text_lower)");
            }
            qb.push(
                ") AS max_chunk_rank \
                     FROM document_search_chunks \
                     WHERE chunk_text_lower LIKE ",
            )
            .push_bind(token_like)
            .push(" ESCAPE '\\'");
            if !exact_body_only {
                qb.push(" OR ")
                    .push_bind(token.to_string())
                    .push(" OPERATOR(public.<%) chunk_text_lower");
            }
            qb.push(
                " GROUP BY document_id \
                 ), \
                 matched_docs AS ( \
                     SELECT COALESCE(t.document_id, c.document_id) AS document_id, \
                            (COALESCE(t.title_score, 0.0) + COALESCE(c.max_chunk_rank, 0.0::real)) AS score \
                     FROM title_hits t \
                     FULL OUTER JOIN chunk_hits c ON c.document_id = t.document_id \
                 ), \
                 ranked_docs AS ( \
                     SELECT d.id, d.updated_at, m.score \
                     FROM matched_docs m \
                     JOIN documents d ON d.id = m.document_id ",
            );
            push_search_doc_filters(&mut qb, query, &search_plan);
            qb.push(" ORDER BY m.score DESC, d.updated_at DESC, d.id DESC LIMIT ")
                .push_bind(query.limit)
                .push(
                    ") \
                     SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties, \
                            s.title_text, COALESCE(mc.body_text, '') AS body_text \
                     FROM ranked_docs r \
                     JOIN documents d ON d.id = r.id \
                     JOIN document_search_index s ON s.document_id = r.id \
                     LEFT JOIN LATERAL ( \
                         SELECT string_agg(sub.chunk_text, ' ' ORDER BY sub.chunk_rank DESC, sub.chunk_key ASC) AS body_text \
                         FROM ( \
                             SELECT c.chunk_key, c.chunk_text, ",
                );
            if let Some(ref word_like) = exact_word_like {
                qb.push("CASE WHEN (' ' || c.chunk_text_lower || ' ') LIKE ")
                    .push_bind(word_like.clone())
                    .push(" ESCAPE '\\' THEN 1.0::real ELSE public.word_similarity(")
                    .push_bind(query.query.normalized.clone())
                    .push(", c.chunk_text_lower) END");
            } else {
                push_search_chunk_rank_expr(
                    &mut qb,
                    &query.query.normalized,
                    &all_tag_markers,
                    "c.chunk_text_lower",
                );
            }
            qb.push(
                " AS chunk_rank FROM document_search_chunks c WHERE c.document_id = r.id AND (",
            );
            push_search_chunk_match_predicates(
                &mut qb,
                &query.query.tokens,
                &all_tag_markers,
                &all_alt_markers,
                "c.chunk_text_lower",
                exact_body_only,
            );
            qb.push(
                ") ORDER BY chunk_rank DESC, c.chunk_key ASC LIMIT 12 \
                         ) AS sub \
                     ) AS mc ON true \
                     ORDER BY r.score DESC, r.updated_at DESC, r.id DESC",
            );
        } else {
            let has_title_any = !query.query.tokens.is_empty();
            let needs_search_index_in_rank = search_plan.has_short_predicates();
            qb.push("WITH ");
            if search_plan.has_cte() {
                push_search_candidate_cte_body(&mut qb, &search_plan, exact_body_only);
                qb.push(", ");
            }
            if has_title_any {
                qb.push(
                    "title_any AS MATERIALIZED (SELECT document_id, (CASE WHEN title_lower LIKE ",
                )
                .push_bind(full_like)
                .push(" ESCAPE '\\' THEN 4.0 ELSE 0.0 END + public.word_similarity(")
                .push_bind(query.query.normalized.clone())
                .push(", title_lower) * 3.0) AS title_score FROM document_search_index WHERE ");
                for (idx, token) in query.query.tokens.iter().enumerate() {
                    if idx > 0 {
                        qb.push(" OR ");
                    }
                    let pat = escape_like_pattern(token);
                    if token.chars().count() >= 3 {
                        qb.push("(title_lower LIKE ")
                            .push_bind(pat)
                            .push(" ESCAPE '\\' OR ")
                            .push_bind(token.clone())
                            .push(" OPERATOR(public.<%) title_lower)");
                    } else {
                        qb.push("title_lower LIKE ")
                            .push_bind(pat)
                            .push(" ESCAPE '\\'");
                    }
                }
                qb.push("), ");
            }
            qb.push("ranked_docs AS (SELECT d.id, d.updated_at, ");
            if has_title_any {
                qb.push("COALESCE(ta.title_score, 0.0)");
            } else {
                qb.push("0.0::double precision");
            }
            qb.push(" AS score FROM ");
            if search_plan.has_cte() {
                qb.push("matched_docs m JOIN documents d ON d.id = m.document_id ");
            } else {
                qb.push("documents d ");
            }
            if needs_search_index_in_rank {
                qb.push("JOIN document_search_index s ON s.document_id = d.id ");
            }
            if has_title_any {
                qb.push("LEFT JOIN title_any ta ON ta.document_id = d.id ");
            }
            push_search_doc_filters(&mut qb, query, &search_plan);
            qb.push(" ORDER BY score DESC, d.updated_at DESC, d.id DESC LIMIT ")
                .push_bind(query.limit)
                .push(
                    ") \
                     SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties, \
                            s.title_text, COALESCE(mc.body_text, '') AS body_text \
                     FROM ranked_docs r \
                     JOIN documents d ON d.id = r.id \
                     JOIN document_search_index s ON s.document_id = r.id \
                     LEFT JOIN LATERAL ( \
                         SELECT string_agg(sub.chunk_text, ' ' ORDER BY sub.chunk_rank DESC, sub.chunk_key ASC) AS body_text \
                         FROM ( \
                             SELECT c.chunk_key, c.chunk_text, ",
                );
            push_search_chunk_rank_expr(
                &mut qb,
                &query.query.normalized,
                &all_tag_markers,
                "c.chunk_text_lower",
            );
            qb.push(
                " AS chunk_rank FROM document_search_chunks c WHERE c.document_id = r.id AND (",
            );
            push_search_chunk_match_predicates(
                &mut qb,
                &query.query.tokens,
                &all_tag_markers,
                &all_alt_markers,
                "c.chunk_text_lower",
                exact_body_only,
            );
            qb.push(
                ") ORDER BY chunk_rank DESC, c.chunk_key ASC LIMIT 12 \
                         ) AS sub \
                     ) AS mc ON true \
                     ORDER BY r.score DESC, r.updated_at DESC, r.id DESC",
            );
        }

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to search documents"))?;

        rows.into_iter()
            .map(|row| {
                Ok(RepoDocumentSearchCandidate {
                    document: document_summary_from_row(&row)?,
                    title_text: column(&row, "title_text")?,
                    body_text: column(&row, "body_text")?,
                })
            })
            .collect()
    }
}
