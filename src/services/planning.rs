use std::collections::{BTreeMap, BTreeSet, HashSet};

use chrono::{DateTime, Utc};
use planrs_api::{
    FolderPropertySchemaRecord, INTERNAL_NON_CUSTOM_PROPERTY_KEYS, PropertySchemaEntry,
    is_standalone_workspace_page, property_value_matches_schema, resolve_folder_property_schema,
};
use planrs_automation::{DocumentTriggerProjection, TriggerDerivationContext};
use serde_json::Value;

use crate::{
    crdt::{CrdtDocument, MAX_AUTOMATIONS},
    ports::repository::{
        ClientOwners, DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, NextRun,
        PlannedDocument, RepositoryError, RepositoryResult, ScheduledAutomation, UserId,
    },
};
#[must_use]
pub fn next_scheduled_run(
    definition: &Value,
    anchor: Option<DateTime<Utc>>,
    due: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> NextRun {
    let next = planrs_automation::contained(|| {
        planrs_automation::parse(definition).and_then(|automation| {
            planrs_automation::schedule::next_run(
                &automation,
                anchor.map(|anchor| anchor.timestamp_millis()),
                due.map(|due| due.timestamp_millis()),
                now.timestamp_millis(),
            )
        })
    })
    .and_then(|next| next);
    match next {
        Ok(at) => NextRun {
            at: at.and_then(DateTime::from_timestamp_millis),
            error: None,
        },
        Err(error) => NextRun {
            at: None,
            error: Some(error),
        },
    }
}
#[must_use]
pub fn projected_triggers(
    document: &CrdtDocument,
    document_id: Option<&str>,
) -> DocumentTriggerProjection {
    document.derive_triggers(&TriggerDerivationContext {
        now_ms: 0,
        document_id,
        writers: None,
        external_properties: None,
    })
}

#[must_use]
pub fn scheduled_automations(document: &CrdtDocument) -> Vec<ScheduledAutomation> {
    let catalog = planrs_automation::plugins::catalog();
    document
        .automations()
        .into_iter()
        .take(MAX_AUTOMATIONS)
        .filter_map(|(id, definition)| {
            let read = planrs_automation::contained(|| {
                let automation = document.parse_automation(&definition).ok()?;
                let analysis = planrs_automation::analyze_stored(&automation).ok()?;
                Some((automation, analysis))
            });
            let (automation, analysis) = match read {
                Ok(read) => read?,
                Err(message) => {
                    tracing::error!(automation = %id, "{message} while the server read it");
                    return None;
                }
            };
            if !automation.enabled {
                return None;
            }
            if !analysis.needs_server {
                return None;
            }
            let every_minutes = analysis.every_minutes;
            let trigger_subscriptions =
                document.automation_trigger_subscriptions(&automation, &catalog);
            Some(ScheduledAutomation {
                id,
                definition,
                every_minutes,
                trigger_subscriptions,
            })
        })
        .collect()
}
#[must_use]
pub fn learnt_schedule(definition: &Value, now: DateTime<Utc>) -> NextRun {
    let next = next_scheduled_run(definition, Some(now), None, now);
    if next.at.is_none() && next.error.is_none() {
        if !has_schedule_trigger(definition) {
            return NextRun {
                at: None,
                error: None,
            };
        }
        return NextRun {
            at: None,
            error: Some(no_time_left(definition)),
        };
    }
    next
}
fn has_schedule_trigger(definition: &Value) -> bool {
    planrs_automation::parse(definition).is_ok_and(|automation| {
        automation
            .when
            .iter()
            .any(|trigger| matches!(trigger, planrs_automation::Trigger::Schedule(_)))
    })
}
fn no_time_left(definition: &Value) -> String {
    let only_dates = planrs_automation::parse(definition).is_ok_and(|automation| {
        automation.when.iter().all(|trigger| match trigger {
            planrs_automation::Trigger::Schedule(schedule) => schedule.at.is_some(),
            _ => true,
        })
    });
    if only_dates {
        "its time had passed when the server learnt it".to_owned()
    } else {
        "none of its schedules has a time left".to_owned()
    }
}
#[must_use]
pub fn whole_milliseconds(now: DateTime<Utc>) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(now.timestamp_millis()).unwrap_or(now)
}
#[must_use]
pub fn reread_schedule(
    definition: &Value,
    anchor: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Option<NextRun> {
    let next = next_scheduled_run(definition, anchor, None, now);
    match (next.at, next.error) {
        (Some(at), _) => Some(NextRun {
            at: Some(at),
            error: None,
        }),
        (None, Some(_)) => None,
        (None, None) if !has_schedule_trigger(definition) => Some(NextRun {
            at: None,
            error: None,
        }),
        (None, None) => Some(NextRun {
            at: None,
            error: Some(no_time_left(definition)),
        }),
    }
}
#[must_use]
pub(crate) fn normalize_property_keys(properties: Value) -> Value {
    let Value::Object(object) = properties else {
        return properties;
    };
    let mut normalized = serde_json::Map::with_capacity(object.len());
    for (key, value) in object {
        let trimmed = crate::crdt::trim_property_name(&key);
        let target_key = if trimmed.is_empty() {
            key
        } else {
            trimmed.to_owned()
        };
        normalized.insert(target_key, value);
    }
    Value::Object(normalized)
}
#[must_use]
pub(crate) fn normalize_folder_property(mut properties: Value) -> Value {
    if let Some(object) = properties.as_object_mut()
        && let Some(normalized) = object
            .get("folder")
            .and_then(Value::as_str)
            .and_then(crate::auth::valid_folder_key)
    {
        object.insert("folder".to_string(), Value::from(normalized));
    }
    properties
}
pub fn clone_properties(source: &Value, requested: &Value) -> Value {
    let mut merged = source.clone();
    let requested_placement = requested.as_object().is_some_and(|overrides| {
        overrides
            .keys()
            .any(|key| matches!(crate::crdt::trim_property_name(key), "folder" | "parent"))
    });
    if let Some(target) = merged.as_object_mut() {
        if requested_placement {
            target.remove("folder");
            target.remove("parent");
        }
        target.remove("created_at");
        target.remove("updated_at");
        if let Some(overrides) = requested.as_object() {
            for (key, value) in overrides {
                let normalized = crate::crdt::trim_property_name(key);
                let target_key = if normalized.is_empty() {
                    key.as_str()
                } else {
                    normalized
                };
                if matches!(target_key, "created_at" | "updated_at") {
                    continue;
                }
                target.insert(target_key.to_string(), value.clone());
            }
        }
        let content_type = target
            .get("content_type")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !matches!(
            content_type,
            crate::auth::BLOB_CONTENT_TYPE | "workspace-index" | "access-index"
        ) && !target.contains_key(planrs_api::DOCUMENT_WIDTH_PROPERTY)
        {
            target.insert(
                planrs_api::DOCUMENT_WIDTH_PROPERTY.to_string(),
                Value::from(planrs_api::DEFAULT_DOCUMENT_WIDTH),
            );
        }
    }
    normalize_folder_property(merged)
}
pub fn apply_crdt_property_overrides(
    doc: &mut CrdtDocument,
    page_id: &str,
    overrides: &Value,
    now_ms: i64,
) -> Result<bool, crate::crdt::CrdtError> {
    apply_crdt_property_overrides_excluding(doc, page_id, overrides, now_ms, &HashSet::new())
}

pub(crate) fn has_applicable_crdt_property_overrides(
    overrides: &Value,
    skip_keys: &HashSet<String>,
) -> bool {
    let Some(object) = overrides.as_object() else {
        return false;
    };
    object.keys().any(|key| {
        let trimmed = crate::crdt::trim_property_name(key);
        !trimmed.is_empty()
            && !crate::crdt::STRUCTURAL_PROPERTY_KEYS.contains(&trimmed)
            && !matches!(trimmed, "created_at" | "updated_at")
            && !skip_keys.contains(trimmed)
    })
}

pub(crate) fn crdt_properties_uninitialized(doc: &CrdtDocument) -> bool {
    use yrs::{Map as _, ReadTxn as _, Transact as _};
    let txn = doc.yrs_doc().transact();
    let props_empty = txn
        .get_map(crate::crdt::PROPERTIES_ROOT)
        .is_none_or(|map| map.len(&txn) == 0);
    let names_empty = txn
        .get_map(crate::crdt::PROPERTY_NAMES_ROOT)
        .is_none_or(|map| map.len(&txn) == 0);
    props_empty && names_empty && doc.property_schema_versions().is_empty()
}

pub(crate) fn apply_crdt_property_updates_with_seed(
    doc: &mut CrdtDocument,
    page_id: &str,
    seed: Option<&Value>,
    updates: &Value,
    now_ms: i64,
) -> Result<bool, crate::crdt::CrdtError> {
    let mut changed = false;
    if let Some(seed_map) = seed.and_then(Value::as_object)
        && crdt_properties_uninitialized(doc)
    {
        let update_keys: HashSet<&str> = updates.as_object().map_or_default(|map| {
            map.keys()
                .map(|key| crate::crdt::trim_property_name(key))
                .collect()
        });
        let mut missing = serde_json::Map::new();
        for (key, value) in seed_map {
            let trimmed = crate::crdt::trim_property_name(key);
            if trimmed.is_empty()
                || crate::crdt::STRUCTURAL_PROPERTY_KEYS.contains(&trimmed)
                || matches!(trimmed, "created_at" | "updated_at")
                || update_keys.contains(trimmed)
            {
                continue;
            }
            missing.insert(trimmed.to_owned(), value.clone());
        }
        if !missing.is_empty() {
            changed |=
                apply_crdt_property_overrides(doc, page_id, &Value::Object(missing), now_ms)?;
        }
    }
    changed |= apply_crdt_property_overrides(doc, page_id, updates, now_ms)?;
    Ok(changed)
}

fn apply_crdt_property_overrides_excluding(
    doc: &mut CrdtDocument,
    page_id: &str,
    overrides: &Value,
    now_ms: i64,
    skip_keys: &HashSet<String>,
) -> Result<bool, crate::crdt::CrdtError> {
    let Some(object) = overrides.as_object() else {
        return Ok(false);
    };
    let mut changed = false;
    for (key, value) in object {
        let trimmed = crate::crdt::trim_property_name(key);
        if crate::crdt::STRUCTURAL_PROPERTY_KEYS.contains(&trimmed)
            || matches!(trimmed, "created_at" | "updated_at")
            || skip_keys.contains(trimmed)
        {
            continue;
        }
        if INTERNAL_NON_CUSTOM_PROPERTY_KEYS.contains(&trimmed) {
            doc.set_property(trimmed, value)?;
            changed = true;
        }
    }
    let by_id = doc.reads_properties_by_id();
    let mut existing_by_name: Option<std::collections::HashMap<String, String>> = None;
    for (key, value) in object {
        let trimmed = crate::crdt::trim_property_name(key);
        if crate::crdt::STRUCTURAL_PROPERTY_KEYS.contains(&trimmed)
            || INTERNAL_NON_CUSTOM_PROPERTY_KEYS.contains(&trimmed)
            || matches!(trimmed, "created_at" | "updated_at")
            || skip_keys.contains(trimmed)
        {
            continue;
        }
        if by_id {
            let map = if let Some(map) = existing_by_name.as_mut() {
                map
            } else {
                let mut map = std::collections::HashMap::new();
                for prop in doc.properties_by_id()? {
                    map.entry(crate::crdt::trim_property_name(&prop.name).to_owned())
                        .or_insert(prop.id);
                }
                existing_by_name.insert(map)
            };
            if let Some(prop_id) = map.get(trimmed) {
                doc.set_property_value(prop_id, value)?;
            } else {
                let id = doc.create_property(page_id, trimmed, value, now_ms)?;
                map.insert(trimmed.to_owned(), id);
            }
        } else {
            doc.set_property(trimmed, value)?;
        }
        changed = true;
    }
    Ok(changed)
}
pub fn plan_batch_document(
    index: usize,
    entry: &DocumentBatchEntry,
    actor_id: UserId,
    source: Option<DocumentBatchSource<'_>>,
    pages_by_id: bool,
) -> Result<PlannedDocument, DocumentBatchError> {
    plan_batch_document_with_schemas(index, entry, actor_id, source, pages_by_id, &[])
}

pub fn plan_batch_document_with_schemas(
    index: usize,
    entry: &DocumentBatchEntry,
    actor_id: UserId,
    source: Option<DocumentBatchSource<'_>>,
    pages_by_id: bool,
    folder_schemas: &[FolderPropertySchemaRecord],
) -> Result<PlannedDocument, DocumentBatchError> {
    let copied = source.is_some();
    let (mut planned, mut copied_doc) = match source {
        None => (
            PlannedDocument {
                state: CrdtDocument::new().encode_state(),
                properties: entry.properties.clone(),
                author_id: Some(actor_id),
                events: Vec::new(),
                updated: false,
                clients: ClientOwners::new(),
                mentions: Vec::new(),
                commenters: Vec::new(),
                automations: Vec::new(),
                triggers: DocumentTriggerProjection::default(),
                search_chunks: BTreeMap::new(),
            },
            None,
        ),
        Some(source) => {
            let mut doc = CrdtDocument::restore(source.state, &[])
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
            let page_id = entry.id.to_string();
            let merged = clone_properties(source.properties, &entry.properties);
            let is_blob = merged.get("content_type").and_then(Value::as_str)
                == Some(crate::auth::BLOB_CONTENT_TYPE);
            let prepared = match entry.source {
                Some(source_id) => doc
                    .prepare_for_clone(&source_id.to_string(), &page_id)
                    .map_err(RepositoryError::corrupt("Stored document is invalid"))?,
                None => doc.clear_automation_traces(),
            };
            let _ = doc.declare_from_row(
                pages_by_id,
                &page_id,
                merged.get("content_type").and_then(Value::as_str),
            );
            let overridden = if entry.update.is_none() && !is_blob {
                apply_crdt_property_overrides(
                    &mut doc,
                    &page_id,
                    &entry.properties,
                    Utc::now().timestamp_millis(),
                )
                .map_err(|error| DocumentBatchError::InvalidUpdate {
                    index,
                    message: error.to_string(),
                })?
            } else {
                false
            };
            let state = if prepared || overridden {
                doc.encode_state()
            } else {
                source.state.to_vec()
            };
            (
                PlannedDocument {
                    state: state.clone(),
                    properties: merged,
                    author_id: source.first_author,
                    events: source
                        .first_author
                        .map(|author| (author, state))
                        .into_iter()
                        .collect(),
                    updated: false,
                    clients: ClientOwners::new(),
                    mentions: Vec::new(),
                    commenters: Vec::new(),
                    automations: Vec::new(),
                    triggers: DocumentTriggerProjection::default(),
                    search_chunks: BTreeMap::new(),
                },
                Some(doc),
            )
        }
    };
    let resolved_schema = if is_standalone_workspace_page(&planned.properties) {
        planned
            .properties
            .get("folder")
            .and_then(Value::as_str)
            .map(|folder| resolve_folder_property_schema(folder, folder_schemas))
            .filter(|resolved| !resolved.custom_effective_entries().is_empty())
    } else {
        None
    };
    let schema_entries: Vec<PropertySchemaEntry> = resolved_schema
        .as_ref()
        .map_or_default(planrs_api::ResolvedFolderPropertySchema::custom_effective_entries);
    let invalid = |message: String| DocumentBatchError::InvalidUpdate { index, message };

    if !copied
        && !schema_entries.is_empty()
        && let Some(requested) = entry.properties.as_object()
    {
        for schema_entry in &schema_entries {
            if let Some(value) = requested.get(&schema_entry.name)
                && !property_value_matches_schema(value, schema_entry)
            {
                let message = if schema_entry.property_type == planrs_api::PropertyType::Enum
                    && let Some(options) = schema_entry.options.as_deref()
                {
                    format!(
                        "Property '{}' must be one of {} as required by the directory schema",
                        schema_entry.name,
                        planrs_api::format_enum_options(options)
                    )
                } else {
                    format!(
                        "Property '{}' must have type '{}' as required by the directory schema",
                        schema_entry.name,
                        schema_entry.property_type.as_str()
                    )
                };
                return Err(invalid(message));
            }
        }
    }

    let has_update = entry.update.is_some();
    let has_schema = !schema_entries.is_empty();
    let has_initial_custom_props = !copied
        && !has_update
        && is_standalone_workspace_page(&planned.properties)
        && entry.properties.as_object().is_some_and(|map| {
            map.keys()
                .any(|key| !INTERNAL_NON_CUSTOM_PROPERTY_KEYS.contains(&key.as_str()))
        });
    if !has_update && !has_schema && !has_initial_custom_props {
        if let Some(mut document) = copied_doc {
            let page_id = entry.id.to_string();
            let _ = document.declare_from_row(
                pages_by_id,
                &page_id,
                planned
                    .properties
                    .get("content_type")
                    .and_then(Value::as_str),
            );
            planned.mentions = tagged_members(&document);
            planned.commenters = commented_members(&document);
            planned.automations = scheduled_automations(&document);
            planned.triggers = projected_triggers(&document, Some(&page_id));
            planned.search_chunks = document.extract_search_chunks();
        }
        return Ok(planned);
    }

    let mut document = copied_doc.take().unwrap_or_default();
    document
        .declare_from_row(
            pages_by_id,
            &entry.id.to_string(),
            planned
                .properties
                .get("content_type")
                .and_then(Value::as_str),
        )
        .map_err(|error| invalid(error.to_string()))?;

    let is_blob = planned
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(crate::auth::BLOB_CONTENT_TYPE);
    let mut changed = false;
    let mut touched_by_update: HashSet<String> = HashSet::new();
    if let Some(update) = &entry.update {
        let props_before_update = if copied && !is_blob {
            document.get_properties().ok()
        } else {
            None
        };
        let decoded =
            crate::crdt::decode_update(update).map_err(|error| invalid(error.to_string()))?;
        let known = document.state_vector();
        document
            .check_update_with_state_vector(&decoded, &known)
            .map_err(|error| invalid(error.to_string()))?;
        let claims = claim_clients(
            &planned.clients,
            decoded.clients(),
            Some(actor_id),
            |client| known.get(&yrs::block::ClientID::new(client)),
        )
        .map_err(|error| invalid(error.to_string()))?;
        if let Some(delta) = document
            .apply_checked_update_and_encode_delta(decoded)
            .map_err(|error| invalid(error.to_string()))?
        {
            planned.events.push((actor_id, delta));
            planned.updated = true;
            planned
                .clients
                .extend(claims.into_iter().map(|client| (client, Some(actor_id))));
            changed = true;
        }
        if let Some(before) = props_before_update
            && let Ok(after) = document.get_properties()
        {
            for (key, value) in &after {
                if before.get(key) != Some(value) {
                    touched_by_update.insert(crate::crdt::trim_property_name(key).to_owned());
                }
            }
            for key in before.keys() {
                if !after.contains_key(key) {
                    touched_by_update.insert(crate::crdt::trim_property_name(key).to_owned());
                }
            }
        }
    }

    let has_copied_update_overrides = copied
        && has_update
        && !is_blob
        && has_applicable_crdt_property_overrides(&entry.properties, &touched_by_update);
    if resolved_schema.is_some() || has_initial_custom_props || has_copied_update_overrides {
        let now_ms = Utc::now().timestamp_millis();
        let page_id = entry.id.to_string();
        let (result, schema_delta) = document.edit_and_encode_delta(|doc| {
            if !copied && let Some(requested) = entry.properties.as_object() {
                for (key, value) in requested {
                    if crate::crdt::STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str()) {
                        continue;
                    }
                    if INTERNAL_NON_CUSTOM_PROPERTY_KEYS.contains(&key.as_str()) {
                        if key != "created_at" && key != "updated_at" && !has_update {
                            doc.set_property(key, value)?;
                        }
                        continue;
                    }
                    if doc.reads_properties_by_id() {
                        let existing = doc.get_properties()?;
                        if !existing.contains_key(key) {
                            doc.create_property(&page_id, key, value, now_ms)?;
                        }
                    } else {
                        doc.set_property(key, value)?;
                    }
                }
            }
            if has_copied_update_overrides {
                apply_crdt_property_overrides_excluding(
                    doc,
                    &page_id,
                    &entry.properties,
                    now_ms,
                    &touched_by_update,
                )?;
            }
            if let Some(resolved) = &resolved_schema {
                doc.reconcile_properties_with_schema(
                    &page_id,
                    &resolved.folder_key,
                    resolved.effective_version,
                    &schema_entries,
                    now_ms,
                )
                .map(drop)?;
            }
            Ok(())
        });
        result.map_err(|error| invalid(error.to_string()))?;
        if let Some(delta) = schema_delta {
            planned.events.push((actor_id, delta));
            planned.updated = true;
            planned.clients.entry(document.client_id()).or_insert(None);
            changed = true;
        }
    }

    if changed {
        if let Some(projected) = document
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)))
        {
            let mut next = serde_json::Map::new();
            for key in crate::crdt::STRUCTURAL_PROPERTY_KEYS {
                if let Some(value) = planned.properties.get(key).filter(|value| !value.is_null()) {
                    next.insert(key.to_string(), value.clone());
                }
            }
            if !has_update && let Some(title) = planned.properties.get("title") {
                next.insert("title".to_string(), title.clone());
            }
            for (key, value) in projected {
                next.insert(key, value);
            }
            planned.properties = Value::Object(next);
        }
        planned.state = document.encode_state();
        planned.author_id = planned.author_id.or(Some(actor_id));
    }
    let page_id = entry.id.to_string();
    planned.mentions = tagged_members(&document);
    planned.commenters = commented_members(&document);
    planned.automations = scheduled_automations(&document);
    planned.triggers = projected_triggers(&document, Some(&page_id));
    planned.search_chunks = document.extract_search_chunks();
    Ok(planned)
}
pub fn claim_clients(
    owners: &ClientOwners,
    clients: &[(u64, u32)],
    owner: Option<UserId>,
    held: impl Fn(u64) -> u32,
) -> RepositoryResult<Vec<u64>> {
    let mut claims = Vec::new();
    for &(client, end) in clients {
        let recorded = owners.get(&client);
        if recorded.is_some_and(|recorded| *recorded == owner) {
            continue;
        }
        let held = held(client);
        if end <= held {
            continue;
        }
        if recorded.is_some() || held > 0 {
            return Err(RepositoryError::ForeignClient);
        }
        claims.push(client);
    }
    Ok(claims)
}
#[must_use]
pub fn tagged_members(document: &CrdtDocument) -> Vec<UserId> {
    document
        .mentions()
        .iter()
        .filter_map(|id| UserId::parse(id).ok())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}
#[must_use]
pub fn commented_members(document: &CrdtDocument) -> Vec<UserId> {
    document
        .commenters()
        .iter()
        .filter_map(|id| UserId::parse(id).ok())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}
