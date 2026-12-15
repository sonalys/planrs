use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use planrs_api::{
    FolderPropertySchemaRecord, INTERNAL_NON_CUSTOM_PROPERTY_KEYS, PropertySchemaEntry,
    is_standalone_workspace_page, property_value_matches_schema, resolve_folder_property_schema,
};
use serde_json::Value;

use crate::{
    crdt::{CrdtDocument, MAX_AUTOMATIONS},
    ports::repository::{
        ClientOwners, DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, DocumentId,
        NextRun, PlannedDocument, ProjectedPollDeadline, ProjectedRecurringDue, RepositoryError,
        RepositoryResult, ScheduledAutomation, UserId,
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
pub fn scheduled_automations(document: &CrdtDocument) -> Vec<ScheduledAutomation> {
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
            let plugin_triggers = analysis
                .plugin_triggers
                .into_iter()
                .map(|(installation_id, trigger)| format!("{installation_id}.{trigger}"))
                .collect();
            let catalog = planrs_automation::plugins::catalog();
            let plugin_trigger_subscriptions = document
                .plugin_trigger_subscriptions(&automation, &catalog)
                .into_iter()
                .map(|sub| sub.encode())
                .collect();
            let poll_deadlines = if analysis.poll_deadlines.is_empty() {
                Vec::new()
            } else {
                let props = document.get_properties().ok();
                let this_page = document.declared_page().map(str::to_owned);
                analysis
                    .poll_deadlines
                    .into_iter()
                    .map(|block_id| {
                        let (source, closed) = document.poll_deadline_info(&block_id);
                        if closed {
                            return ProjectedPollDeadline {
                                block_id,
                                deadline_at: None,
                                source_document_id: None,
                                source_property: None,
                                closed: true,
                            };
                        }
                        match source {
                            planrs_automation::PollDeadlineSource::Static(ms) => {
                                ProjectedPollDeadline {
                                    block_id,
                                    deadline_at: DateTime::from_timestamp_millis(ms),
                                    source_document_id: None,
                                    source_property: None,
                                    closed: false,
                                }
                            }
                            planrs_automation::PollDeadlineSource::Ref {
                                document_id,
                                property,
                            } => {
                                let source_doc = DocumentId::parse(&document_id).ok();
                                let same_page = this_page
                                    .as_deref()
                                    .is_some_and(|p| p.eq_ignore_ascii_case(&document_id));
                                let deadline_at = if same_page {
                                    props.as_ref().and_then(|map| {
                                        planrs_automation::resolve_poll_deadline_from_properties(
                                            map, &property,
                                        )
                                        .and_then(DateTime::from_timestamp_millis)
                                    })
                                } else {
                                    None
                                };
                                ProjectedPollDeadline {
                                    block_id,
                                    deadline_at,
                                    source_document_id: source_doc,
                                    source_property: Some(property),
                                    closed: false,
                                }
                            }
                            planrs_automation::PollDeadlineSource::None => ProjectedPollDeadline {
                                block_id,
                                deadline_at: None,
                                source_document_id: None,
                                source_property: None,
                                closed: false,
                            },
                        }
                    })
                    .collect()
            };
            let recurring_dues = if analysis.recurring_dues.is_empty() {
                Vec::new()
            } else {
                analysis
                    .recurring_dues
                    .into_iter()
                    .flat_map(|trigger_block_id| {
                        document
                            .recurring_due_targets(&trigger_block_id, 0, None)
                            .into_iter()
                            .map(move |(task_id, due_ms)| ProjectedRecurringDue {
                                trigger_block_id: trigger_block_id.clone(),
                                task_id,
                                due_at: due_ms.and_then(DateTime::from_timestamp_millis),
                            })
                    })
                    .collect()
            };
            Some(ScheduledAutomation {
                id,
                definition,
                every_minutes,
                plugin_triggers,
                plugin_trigger_subscriptions,
                poll_deadlines,
                recurring_dues,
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
    let requested_placement =
        requested.get("folder").is_some() || requested.get("parent").is_some();
    if let Some(target) = merged.as_object_mut() {
        if requested_placement {
            target.remove("folder");
            target.remove("parent");
        }
        if let Some(overrides) = requested.as_object() {
            for (key, value) in overrides {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    normalize_folder_property(merged)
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
    let mut planned = match source {
        None => PlannedDocument {
            state: CrdtDocument::new().encode_state(),
            properties: entry.properties.clone(),
            author_id: None,
            events: Vec::new(),
            updated: false,
            clients: ClientOwners::new(),
            mentions: Vec::new(),
            commenters: Vec::new(),
            automations: Vec::new(),
            search_chunks: BTreeMap::new(),
        },
        Some(source) => {
            let mut copied_doc = CrdtDocument::restore(source.state, &[])
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
            let state = if copied_doc.clear_automation_traces() {
                copied_doc.encode_state()
            } else {
                source.state.to_vec()
            };
            PlannedDocument {
                state: state.clone(),
                properties: clone_properties(source.properties, &entry.properties),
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
                search_chunks: BTreeMap::new(),
            }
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
        if copied {
            let document = CrdtDocument::restore(&planned.state, &[])
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
            planned.mentions = tagged_members(&document);
            planned.commenters = commented_members(&document);
            planned.automations = scheduled_automations(&document);
            planned.search_chunks = document.extract_search_chunks();
        }
        return Ok(planned);
    }

    let mut document = CrdtDocument::restore(&planned.state, &[])
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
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

    let mut changed = false;
    if let Some(update) = &entry.update {
        let decoded =
            crate::crdt::decode_update(update).map_err(|error| invalid(error.to_string()))?;
        let claims = claim_clients(
            &planned.clients,
            decoded.clients(),
            Some(actor_id),
            document.held_clocks(),
        )
        .map_err(|error| invalid(error.to_string()))?;
        if let Some(delta) = document
            .apply_update_and_encode_delta(decoded)
            .map_err(|error| invalid(error.to_string()))?
        {
            planned.events.push((actor_id, delta));
            planned.updated = true;
            planned
                .clients
                .extend(claims.into_iter().map(|client| (client, Some(actor_id))));
            changed = true;
        }
    }

    if resolved_schema.is_some() || has_initial_custom_props {
        let now_ms = Utc::now().timestamp_millis();
        let page_id = entry.id.to_string();
        let (result, schema_delta) = document.edit_and_encode_delta(|doc| {
            if !copied && let Some(requested) = entry.properties.as_object() {
                for (key, value) in requested {
                    if crate::crdt::STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str()) {
                        continue;
                    }
                    if INTERNAL_NON_CUSTOM_PROPERTY_KEYS.contains(&key.as_str()) {
                        if !has_update {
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
            if copied
                && !has_update
                && let Some(title) = entry.properties.get("title")
            {
                doc.set_property("title", title)?;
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
    planned.mentions = tagged_members(&document);
    planned.commenters = commented_members(&document);
    planned.automations = scheduled_automations(&document);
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
