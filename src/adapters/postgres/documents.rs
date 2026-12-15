use std::{
    collections::{BTreeMap, HashMap, HashSet},
    time::Duration,
};

use chrono::{DateTime, Utc};
use planrs_api::{
    FolderPropertySchemaRecord, PropertySchemaEntry, folder_ancestors_chain,
    resolve_folder_property_schema, validate_properties_map_against_schema,
};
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
    crdt::{CrdtDocument, SearchTextUpdate},
    ports::repository::{
        AutomationSchedule, BlobKindFilter, DocumentActivity, DocumentCommand, DocumentComment,
        DocumentId, DocumentMention, DocumentRepository, DocumentSnapshotHistory,
        DocumentSnapshotHistorySummary, DocumentSummary, DocumentUpdate, DueAutomation,
        DuePollDeadline, DueRecurringTask, LoadedDocument, NextRun, PollDeadlineCandidate,
        RepoDocumentQuery, RepoDocumentSearchCandidate, RepoDocumentSearchQuery, RepositoryError,
        RepositoryResult, ScheduledAutomation, ScheduledRun, UpdateOutcome, UploadedBlobSummary,
        UploadedBlobsQuery, UserDocumentActivity, UserId,
    },
    services::{
        planning::{
            clone_properties, commented_members, learnt_schedule, next_scheduled_run,
            reread_schedule, tagged_members, whole_milliseconds,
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

fn push_search_predicates(
    qb: &mut QueryBuilder<sqlx::Postgres>,
    search: &planrs_api::ParsedSearchQuery,
) {
    for token in &search.tokens {
        let like_pattern = escape_like_pattern(token);
        if token.chars().count() >= 3 {
            qb.push(" AND (s.title_lower LIKE ")
                .push_bind(like_pattern.clone())
                .push(" ESCAPE '\\' OR ")
                .push_bind(token.clone())
                .push(" OPERATOR(public.<%) s.title_lower OR EXISTS (SELECT 1 FROM document_search_chunks c WHERE c.document_id = d.id AND (c.chunk_text_lower LIKE ")
                .push_bind(like_pattern)
                .push(" ESCAPE '\\' OR ")
                .push_bind(token.clone())
                .push(" OPERATOR(public.<%) c.chunk_text_lower)))");
        } else {
            qb.push(" AND (s.title_lower LIKE ")
                .push_bind(like_pattern.clone())
                .push(" ESCAPE '\\' OR EXISTS (SELECT 1 FROM document_search_chunks c WHERE c.document_id = d.id AND c.chunk_text_lower LIKE ")
                .push_bind(like_pattern)
                .push(" ESCAPE '\\'))");
        }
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
             updated_at = GREATEST(document_search_index.updated_at, EXCLUDED.updated_at)",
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
                    qb.push("lower(COALESCE(d.properties->>'title', '')) LIKE ")
                        .push_bind(escape_like_pattern(&val_lower));
                }
            }
            Op::NotContains => {
                if val_lower.is_empty() {
                    qb.push("TRUE");
                } else {
                    qb.push("lower(COALESCE(d.properties->>'title', '')) NOT LIKE ")
                        .push_bind(escape_like_pattern(&val_lower));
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
                    qb.push("COALESCE(d.properties->>'folder', '') = ")
                        .push_bind(expected);
                }
                Op::NotEquals => {
                    qb.push("COALESCE(d.properties->>'folder', '') <> ")
                        .push_bind(expected);
                }
                Op::Contains | Op::Includes => {
                    if expected.is_empty() {
                        qb.push("FALSE");
                    } else {
                        let prefix = escape_like_prefix_folder(&expected);
                        qb.push("(COALESCE(d.properties->>'folder', '') = ")
                            .push_bind(expected)
                            .push(" OR COALESCE(d.properties->>'folder', '') LIKE ")
                            .push_bind(prefix)
                            .push(")");
                    }
                }
                Op::NotContains | Op::NotIncludes => {
                    if expected.is_empty() {
                        qb.push("TRUE");
                    } else {
                        let prefix = escape_like_prefix_folder(&expected);
                        qb.push("NOT (COALESCE(d.properties->>'folder', '') = ")
                            .push_bind(expected)
                            .push(" OR COALESCE(d.properties->>'folder', '') LIKE ")
                            .push_bind(prefix)
                            .push(")");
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
                if rule.operator == Op::NotEquals {
                    qb.push("NOT ");
                }
                qb.push(
                    "EXISTS (SELECT 1 FROM document_property_values p \
                     WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                )
                .push_bind(key_lower)
                .push(" AND (");
                if val_lower == "true" || val_lower == "false" {
                    let bool_val = val_lower == "true";
                    qb.push("(p.bool_val IS NOT NULL AND p.bool_val = ")
                        .push_bind(bool_val)
                        .push(
                            ") OR (p.bool_val IS NULL AND p.num_val IS NULL AND p.date_val IS NULL AND (\
                             (p.ref_val IS NOT NULL AND (p.ref_val COLLATE \"C\" = ",
                        )
                        .push_bind(trimmed.to_string())
                        .push(" OR (p.text_val_lower IS NOT NULL AND p.text_val_lower COLLATE \"C\" = ")
                        .push_bind(val_lower.clone())
                        .push("))) OR (p.ref_val IS NULL AND p.text_val_lower IS NOT NULL AND p.text_val_lower COLLATE \"C\" = ")
                        .push_bind(val_lower)
                        .push(")))");
                } else if let Ok(num) = trimmed.parse::<f64>()
                    && num.is_finite()
                {
                    let lo = num - NUMERIC_EPSILON;
                    let hi = num + NUMERIC_EPSILON;
                    qb.push("(p.num_val IS NOT NULL AND p.num_val >= ")
                        .push_bind(lo)
                        .push(" AND p.num_val <= ")
                        .push_bind(hi)
                        .push(
                            ") OR (p.bool_val IS NULL AND p.num_val IS NULL AND (\
                             (p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" = ",
                        )
                        .push_bind(trimmed.to_string())
                        .push(") OR (p.date_val IS NULL AND p.ref_val IS NOT NULL AND (p.ref_val COLLATE \"C\" = ")
                        .push_bind(trimmed.to_string())
                        .push(" OR (p.text_val_lower IS NOT NULL AND p.text_val_lower COLLATE \"C\" = ")
                        .push_bind(val_lower.clone())
                        .push("))) OR (p.date_val IS NULL AND p.ref_val IS NULL AND p.text_val_lower IS NOT NULL AND p.text_val_lower COLLATE \"C\" = ")
                        .push_bind(val_lower)
                        .push(")))");
                } else {
                    qb.push(
                        "p.bool_val IS NULL AND p.num_val IS NULL AND (\
                         (p.date_val IS NOT NULL AND p.date_val COLLATE \"C\" = ",
                    )
                    .push_bind(trimmed.to_string())
                    .push(") OR (p.date_val IS NULL AND p.ref_val IS NOT NULL AND (p.ref_val COLLATE \"C\" = ")
                    .push_bind(trimmed.to_string())
                    .push(" OR (p.text_val_lower IS NOT NULL AND p.text_val_lower COLLATE \"C\" = ")
                    .push_bind(val_lower.clone())
                    .push("))) OR (p.date_val IS NULL AND p.ref_val IS NULL AND p.text_val_lower IS NOT NULL AND p.text_val_lower COLLATE \"C\" = ")
                    .push_bind(val_lower)
                    .push("))");
                }
                qb.push("))");
            }
            Op::Contains | Op::NotContains => {
                if val_lower.is_empty() {
                    qb.push(if rule.operator == Op::Contains {
                        "FALSE"
                    } else {
                        "TRUE"
                    });
                } else {
                    if rule.operator == Op::NotContains {
                        qb.push("NOT ");
                    }
                    let pattern = escape_like_pattern(&val_lower);
                    qb.push(
                        "EXISTS (SELECT 1 FROM document_property_values p \
                         WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                    )
                    .push_bind(key_lower)
                    .push(" AND ((p.text_val_lower IS NOT NULL AND p.text_val_lower LIKE ")
                    .push_bind(pattern.clone())
                    .push(") OR (p.list_vals IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(p.list_vals) AS item WHERE item LIKE ")
                    .push_bind(pattern)
                    .push("))))");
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
                    .push(" AND p.list_vals @> ARRAY[")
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
                        "EXISTS (SELECT 1 FROM document_property_values p \
                         WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                    )
                    .push_bind(key_lower)
                    .push(" AND ((p.num_val IS NOT NULL AND p.num_val ")
                    .push(sql_op)
                    .push(" ")
                    .push_bind(num)
                    .push(
                        ") OR (p.num_val IS NULL AND p.date_val IS NOT NULL AND p.date_val <> '' AND p.date_val COLLATE \"C\" ",
                    )
                    .push(sql_op)
                    .push(" ")
                    .push_bind(trimmed.to_string())
                    .push(")))");
                } else if !trimmed.is_empty() {
                    qb.push(
                        "EXISTS (SELECT 1 FROM document_property_values p \
                         WHERE p.document_id = d.id AND p.prop_name_lower COLLATE \"C\" = ",
                    )
                    .push_bind(key_lower)
                    .push(" AND p.date_val IS NOT NULL AND p.date_val <> '' AND p.date_val COLLATE \"C\" ")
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

pub(super) async fn load_folder_property_schemas_in_tx(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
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
    .fetch_all(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to load folder property schemas",
    ))?;
    rows.iter().map(folder_property_schema_from_row).collect()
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
    let prefixes: Vec<String> = folder_keys
        .iter()
        .map(|key| escape_like_prefix_folder(key))
        .collect();
    let row = sqlx::query(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM documents \
             WHERE deleted_at IS NULL \
               AND properties->>'content_type' = 'page' \
               AND NULLIF(properties->>'parent', '') IS NULL \
               AND ( \
                   properties->>'folder' = ANY($1) \
                   OR EXISTS ( \
                       SELECT 1 FROM unnest($2::text[]) AS prefix \
                       WHERE properties->>'folder' LIKE prefix ESCAPE '\\' \
                   ) \
               ) \
         ) AS has_pages",
    )
    .bind(folder_keys)
    .bind(&prefixes)
    .fetch_one(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to check folder subtree documents",
    ))?;
    column(&row, "has_pages")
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
        "plugin_triggers": automation.plugin_triggers,
        "plugin_trigger_subscriptions": automation.plugin_trigger_subscriptions,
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
            "->'parent')), ",
            $row,
            ")"
        )
    };
}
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
pub(super) async fn sync_recurring_dues(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    document_id: DocumentId,
    automations: &[ScheduledAutomation],
    now: DateTime<Utc>,
) -> RepositoryResult<()> {
    let mut auto_ids: Vec<String> = Vec::new();
    let mut trigger_block_ids: Vec<String> = Vec::new();
    let mut task_ids: Vec<String> = Vec::new();
    let mut due_ats: Vec<Option<DateTime<Utc>>> = Vec::new();
    for auto in automations {
        for item in &auto.recurring_dues {
            auto_ids.push(auto.id.clone());
            trigger_block_ids.push(item.trigger_block_id.clone());
            task_ids.push(item.task_id.clone());
            due_ats.push(item.due_at);
        }
    }
    sqlx::query(
        "DELETE FROM document_automation_recurring_due target \
         WHERE target.document_id = $1 \
           AND NOT EXISTS ( \
               SELECT 1 FROM unnest($2::text[], $3::text[], $4::text[]) \
                   AS keep(automation_id, trigger_block_id, task_id) \
               WHERE keep.automation_id = target.automation_id \
                 AND keep.trigger_block_id = target.trigger_block_id \
                 AND keep.task_id = target.task_id \
           )",
    )
    .bind(document_id.as_uuid())
    .bind(&auto_ids)
    .bind(&trigger_block_ids)
    .bind(&task_ids)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to remove stale recurring task due projections",
    ))?;
    if auto_ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO document_automation_recurring_due \
             (document_id, automation_id, trigger_block_id, task_id, due_at, fired_due_at) \
         SELECT $1, entry.automation_id, entry.trigger_block_id, entry.task_id, entry.due_at, \
                CASE WHEN entry.due_at IS NOT NULL AND entry.due_at <= $6 \
                     THEN entry.due_at ELSE NULL END \
         FROM unnest($2::text[], $3::text[], $4::text[], $5::timestamptz[]) \
              AS entry(automation_id, trigger_block_id, task_id, due_at) \
         ON CONFLICT (document_id, automation_id, trigger_block_id, task_id) DO UPDATE SET \
             due_at = EXCLUDED.due_at, \
             fired_due_at = CASE \
                 WHEN document_automation_recurring_due.due_at IS NOT DISTINCT FROM EXCLUDED.due_at \
                     THEN document_automation_recurring_due.fired_due_at \
                 WHEN EXCLUDED.due_at IS NOT NULL \
                      AND EXCLUDED.due_at <= $6 \
                      AND NOT (document_automation_recurring_due.due_at IS NOT NULL \
                               AND document_automation_recurring_due.fired_due_at IS NULL) \
                     THEN EXCLUDED.due_at \
                 ELSE NULL \
             END",
    )
    .bind(document_id.as_uuid())
    .bind(&auto_ids)
    .bind(&trigger_block_ids)
    .bind(&task_ids)
    .bind(&due_ats)
    .bind(now)
    .execute(&mut **transaction)
    .await
    .map_err(RepositoryError::storage(
        "Failed to upsert recurring task due projections",
    ))?;
    Ok(())
}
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
pub(super) const DEFAULT_HISTORY_ARCHIVE_INTERVAL: Duration = Duration::from_mins(10);

#[derive(Clone)]
pub(super) struct PgDocumentStore {
    pub(super) pool: PgPool,
    pub(super) pages_by_id: bool,
    pub(super) history_archive_interval: Duration,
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
        let needs_tx = append.automations.is_some()
            || append.properties.is_some()
            || append.search_update.is_some()
            || !append.moved_index_folders.is_empty()
            || append.expected_permission_generation.is_some();
        let row = if needs_tx {
            let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
                "Failed to begin document update transaction",
            ))?;
            if let Some(expected_generation) = append.expected_permission_generation {
                let current_generation: i64 = sqlx::query_scalar(
                    "SELECT generation FROM access_generation WHERE id = TRUE FOR SHARE",
                )
                .fetch_one(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to verify permission generation",
                ))?;
                if current_generation != expected_generation {
                    return Ok(Appended::PermissionChanged);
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
            if let Some(props) = append.properties {
                let meta_row = sqlx::query(
                    "SELECT properties->>'content_type' AS content_type, \
                            properties->>'folder' AS folder, \
                            properties->>'parent' AS parent \
                     FROM documents \
                     WHERE id = $1 AND deleted_at IS NULL \
                     FOR KEY SHARE",
                )
                .bind(append.id.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to inspect document folder for property schema validation",
                ))?;
                if let Some(meta_row) = meta_row {
                    let content_type: Option<String> = column(&meta_row, "content_type")?;
                    let folder: Option<String> = column(&meta_row, "folder")?;
                    let parent: Option<String> = column(&meta_row, "parent")?;
                    if content_type.as_deref() == Some("page")
                        && parent
                            .as_deref()
                            .is_none_or(|value| value.trim().is_empty())
                        && let Some(folder) =
                            folder.as_deref().filter(|value| !value.trim().is_empty())
                    {
                        let chain = folder_ancestors_chain(folder);
                        let records =
                            load_folder_property_schemas_in_tx(&mut transaction, &chain).await?;
                        let resolved = resolve_folder_property_schema(folder, &records);
                        let schema = resolved.custom_effective_entries();
                        if !schema.is_empty() {
                            validate_properties_map_against_schema(props, &schema)
                                .map_err(RepositoryError::InvalidUpdate)?;
                        }
                    }
                }
            }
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
                    sync_recurring_dues(&mut transaction, append.id, automations, stored_at)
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
                if let Some(search_update) = append.search_update {
                    apply_search_update_in_tx(
                        &mut transaction,
                        append.id,
                        search_update,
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
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn write_back(&self, write: WriteBack<'_>) -> RepositoryResult<WroteBack> {
        const CONTEXT: &str = "Failed to write back document state";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let current_row = sqlx::query(
            "SELECT snapshot, snapshot_event_id, updated_at, author_id FROM documents \
             WHERE id = $1 AND created_at = $2 FOR UPDATE",
        )
        .bind(write.id.as_uuid())
        .bind(write.created_at)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(current_row) = current_row else {
            return Ok(WroteBack::Gone);
        };
        let prev_snapshot: Vec<u8> = column(&current_row, "snapshot")?;
        let stored_event_id: i64 = column(&current_row, "snapshot_event_id")?;
        let prev_updated_at: DateTime<Utc> = column(&current_row, "updated_at")?;
        let prev_author_id = optional_user_id_from_row(&current_row, "author_id")?;
        if stored_event_id != write.snapshot_event_id {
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
        let mut merged_tail = false;
        for event in &events {
            event_id = column(event, "id")?;
            if let Some(update) = column::<Option<Vec<u8>>>(event, "update_data")? {
                write
                    .document
                    .merge_stored_update(&update)
                    .map_err(RepositoryError::corrupt(
                        "Stored document update is invalid",
                    ))?;
                merged_tail = true;
            }
        }
        let state = write.document.encode_state();
        if event_id > stored_event_id && !prev_snapshot.is_empty() {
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
                     VALUES ($1, $2, $3, $4, $5) \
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
        if merged_tail {
            let chunks = write.document.extract_search_chunks();
            replace_search_chunks_in_tx(
                &mut transaction,
                write.id,
                &chunks,
                write.newest_update_at.unwrap_or_else(Utc::now),
            )
            .await?;
        }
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
        mark_search_indexed_in_tx(&mut transaction, id, summary.updated_at).await?;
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
        let mut cloned_doc = loaded.into_document();
        let mentions = tagged_members(&cloned_doc);
        let commenters = commented_members(&cloned_doc);
        cloned_doc.clear_automation_traces();
        let search_chunks = cloned_doc.extract_search_chunks();
        let state = cloned_doc.encode_state();
        let state = state.as_slice();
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
        sqlx::query(
            "INSERT INTO document_automation_recurring_due \
                 (document_id, automation_id, trigger_block_id, task_id, due_at, fired_due_at) \
             SELECT $1, automation_id, trigger_block_id, task_id, due_at, \
                    CASE WHEN due_at IS NOT NULL AND due_at <= $3 \
                         THEN due_at ELSE NULL END \
             FROM document_automation_recurring_due \
             WHERE document_id = $2",
        )
        .bind(id.as_uuid())
        .bind(source.as_uuid())
        .bind(now)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to record cloned recurring task due projections",
        ))?;

        let summary = document_summary_from_row(&row)?;
        replace_search_chunks_in_tx(&mut transaction, id, &search_chunks, summary.updated_at)
            .await?;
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

        let mut qb = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties \
             FROM documents d ",
        );
        if query.search.is_some() {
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

        if let Some(search) = &query.search {
            push_search_predicates(&mut qb, search);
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

        let rows = if query.search.is_some() {
            let mut transaction = self
                .pool
                .begin_with("BEGIN READ ONLY")
                .await
                .map_err(RepositoryError::storage("Failed to query documents"))?;
            sqlx::query("SELECT set_config('pg_trgm.word_similarity_threshold', '0.4', true)")
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage("Failed to query documents"))?;
            let rows = qb
                .build()
                .fetch_all(&mut *transaction)
                .await
                .map_err(RepositoryError::storage("Failed to query documents"))?;
            transaction
                .commit()
                .await
                .map_err(RepositoryError::storage("Failed to query documents"))?;
            rows
        } else {
            qb.build()
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to query documents"))?
        };

        rows.into_iter()
            .map(|row| document_summary_from_row(&row))
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn search_documents(
        &self,
        query: &RepoDocumentSearchQuery,
    ) -> RepositoryResult<Vec<RepoDocumentSearchCandidate>> {
        if query.query.tokens.is_empty() || query.limit <= 0 {
            return Ok(Vec::new());
        }
        let mut transaction = self
            .pool
            .begin_with("BEGIN READ ONLY")
            .await
            .map_err(RepositoryError::storage("Failed to search documents"))?;
        sqlx::query("SELECT set_config('pg_trgm.word_similarity_threshold', '0.35', true)")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to search documents"))?;

        let mut qb = QueryBuilder::<sqlx::Postgres>::new(
            "SELECT d.id, d.created_at, d.updated_at, d.deleted_at, d.deleted_by, d.properties, \
                    s.title_text, COALESCE(mc.body_text, '') AS body_text \
             FROM documents d \
             JOIN document_search_index s ON s.document_id = d.id \
             LEFT JOIN LATERAL ( \
                 SELECT string_agg(sub.chunk_text, ' ' ORDER BY sub.chunk_rank DESC, sub.chunk_key ASC) AS body_text, \
                        MAX(sub.chunk_rank) AS max_chunk_rank \
                 FROM ( \
                     SELECT c.chunk_key, c.chunk_text, \
                            public.word_similarity(",
        );
        qb.push_bind(query.query.normalized.clone())
            .push(", c.chunk_text_lower) AS chunk_rank FROM document_search_chunks c WHERE c.document_id = d.id AND (");
        for (index, token) in query.query.tokens.iter().enumerate() {
            if index > 0 {
                qb.push(" OR ");
            }
            let like_pattern = escape_like_pattern(token);
            if token.chars().count() >= 3 {
                qb.push("(c.chunk_text_lower LIKE ")
                    .push_bind(like_pattern)
                    .push(" ESCAPE '\\' OR ")
                    .push_bind(token.clone())
                    .push(" OPERATOR(public.<%) c.chunk_text_lower)");
            } else {
                qb.push("c.chunk_text_lower LIKE ")
                    .push_bind(like_pattern)
                    .push(" ESCAPE '\\'");
            }
        }
        qb.push(
            ") ORDER BY chunk_rank DESC, c.chunk_key ASC LIMIT 12 \
                 ) AS sub \
             ) AS mc ON true \
             WHERE d.deleted_at IS NULL \
               AND d.properties->>'content_type' = 'page' \
               AND NULLIF(d.properties->>'parent', '') IS NULL",
        );

        if let Some(folder) = &query.folder {
            if query.include_subfolders {
                let prefix = escape_like_prefix_folder(folder);
                qb.push(" AND (d.properties->>'folder' = ")
                    .push_bind(folder)
                    .push(" OR d.properties->>'folder' LIKE ")
                    .push_bind(prefix)
                    .push(" ESCAPE '\\')");
            } else {
                qb.push(" AND d.properties->>'folder' = ").push_bind(folder);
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

        push_search_predicates(&mut qb, &query.query);

        let full_like = escape_like_pattern(&query.query.normalized);
        qb.push(" ORDER BY (CASE WHEN s.title_lower LIKE ")
            .push_bind(full_like)
            .push(" ESCAPE '\\' THEN 4.0 ELSE 0.0 END + public.word_similarity(")
            .push_bind(query.query.normalized.clone())
            .push(", s.title_lower) * 3.0 + COALESCE(mc.max_chunk_rank, 0.0)) DESC, d.updated_at DESC, d.id DESC LIMIT ")
            .push_bind(query.limit);

        let rows = qb
            .build()
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to search documents"))?;
        transaction
            .commit()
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
    async fn append_update_fenced(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
        expected_permission_generation: Option<i64>,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        self.documents
            .append_update_fenced(id, actor_id, update, expected_permission_generation)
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
    async fn list_snapshot_histories(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentSnapshotHistorySummary>>> {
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
            "SELECT id, event_id, actor_id, created_at, octet_length(snapshot)::bigint AS size_bytes \
             FROM document_snapshot_histories \
             WHERE document_id = $1 AND ($2::bigint IS NULL OR id < $2) \
             ORDER BY id DESC LIMIT $3",
        )
        .bind(id.as_uuid())
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list document snapshot histories",
        ))?;
        rows.into_iter()
            .map(|row| {
                Ok(DocumentSnapshotHistorySummary {
                    id: column(&row, "id")?,
                    document_id: id,
                    event_id: column(&row, "event_id")?,
                    actor_id: optional_user_id_from_row(&row, "actor_id")?,
                    created_at: column(&row, "created_at")?,
                    size_bytes: column(&row, "size_bytes")?,
                })
            })
            .collect::<RepositoryResult<Vec<_>>>()
            .map(Some)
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
             VALUES ($1, $2, $3, $4) \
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
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit snapshot history purge",
            ))?;
        Ok(result.rows_affected())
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
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage("Failed to start trash purge"))?;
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
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start the blob document purge",
        ))?;
        allow_long_statements(&mut transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to start the blob document purge",
            ))?;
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
    async fn claim_due_recurring_tasks(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueRecurringTask>> {
        let rows = sqlx::query(
            "WITH due AS ( \
                 SELECT rd.document_id, rd.automation_id, rd.trigger_block_id, rd.task_id, \
                        rd.due_at, automation.author_id, automation.definition, \
                        COALESCE(btrim(automation.definition->>'name'), '') AS name \
                 FROM document_automation_recurring_due rd \
                 JOIN document_automations automation \
                   ON automation.document_id = rd.document_id \
                  AND automation.automation_id = rd.automation_id \
                 JOIN documents document \
                   ON document.id = rd.document_id \
                 WHERE rd.due_at IS NOT NULL \
                   AND rd.due_at <= $1 \
                   AND (rd.fired_due_at IS NULL \
                        OR rd.fired_due_at IS DISTINCT FROM rd.due_at) \
                   AND document.deleted_at IS NULL \
                 ORDER BY rd.due_at, rd.document_id, rd.automation_id, rd.trigger_block_id, rd.task_id \
                 LIMIT $2 \
                 FOR UPDATE OF rd SKIP LOCKED \
             ), \
             marked AS ( \
                 UPDATE document_automation_recurring_due target \
                 SET fired_due_at = due.due_at \
                 FROM due \
                 WHERE target.document_id = due.document_id \
                   AND target.automation_id = due.automation_id \
                   AND target.trigger_block_id = due.trigger_block_id \
                   AND target.task_id = due.task_id \
                 RETURNING target.document_id, target.automation_id, \
                           target.trigger_block_id, target.task_id \
             ) \
             SELECT due.document_id, due.automation_id, due.trigger_block_id, due.task_id, \
                    due.due_at, due.author_id, due.definition, due.name \
             FROM due \
             JOIN marked \
               ON marked.document_id = due.document_id \
              AND marked.automation_id = due.automation_id \
              AND marked.trigger_block_id = due.trigger_block_id \
              AND marked.task_id = due.task_id \
             ORDER BY due.due_at, due.document_id, due.automation_id, due.trigger_block_id, due.task_id",
        )
        .bind(now)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to claim due recurring tasks",
        ))?;
        let mut claimed = Vec::with_capacity(rows.len());
        for row in &rows {
            let definition = column::<Json<Value>>(row, "definition")?.0;
            claimed.push(DueRecurringTask {
                due: DueAutomation {
                    document_id: DocumentId::from(column::<Uuid>(row, "document_id")?),
                    automation_id: column(row, "automation_id")?,
                    author_id: user_id_from_row(row, "author_id")?,
                    name: column(row, "name")?,
                    concurrency: planrs_automation::read_concurrency(&definition),
                },
                trigger_block_id: column(row, "trigger_block_id")?,
                task_id: column(row, "task_id")?,
                due_at: column(row, "due_at")?,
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
    async fn run_recurring_due_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        trigger_block_id: &str,
        task_id: &str,
        expected_due_at: DateTime<Utc>,
        writers: Option<&[String]>,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let Some((outcome, run)) = self
            .documents
            .run_recurring_due_automation(
                id,
                actor_id,
                automation_id,
                trigger_block_id,
                task_id,
                expected_due_at.timestamp_millis(),
                writers,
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
        let rd_rows = sqlx::query(
            "SELECT automation_id, due_at \
             FROM document_automation_recurring_due \
             WHERE document_id = $1 \
               AND due_at IS NOT NULL \
               AND (fired_due_at IS NULL OR fired_due_at IS DISTINCT FROM due_at)",
        )
        .bind(id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list a document's recurring task due projections",
        ))?;
        let mut recurring_by_auto: HashMap<String, Vec<DateTime<Utc>>> = HashMap::new();
        for rd in &rd_rows {
            let auto_id: String = column(rd, "automation_id")?;
            let due_at: DateTime<Utc> = column(rd, "due_at")?;
            recurring_by_auto.entry(auto_id).or_default().push(due_at);
        }
        rows.iter()
            .map(|row| {
                let automation: String = column(row, "automation_id")?;
                let poll_deadlines = by_auto.remove(&automation).unwrap_or_default();
                let recurring_dues = recurring_by_auto.remove(&automation).unwrap_or_default();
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
                    recurring_dues,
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
        transaction
            .commit()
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
        let prefix = escape_like_prefix_folder(folder_key);
        let rows = sqlx::query(
            "SELECT id, properties->>'folder' AS folder \
             FROM documents \
             WHERE deleted_at IS NULL \
               AND properties->>'content_type' = 'page' \
               AND NULLIF(properties->>'parent', '') IS NULL \
               AND (properties->>'folder' = $1 OR properties->>'folder' LIKE $2 ESCAPE '\\') \
             ORDER BY id ASC",
        )
        .bind(folder_key)
        .bind(&prefix)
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
