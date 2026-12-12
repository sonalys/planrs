//! Domain planning and scheduling algorithms shared across document storage
//! and batch writes (DR-0058, DR-0061, DR-0064, DR-0068, DR-0082).
//!
//! Kept outside `ports::repository` so persistence ports stay pure traits and
//! DTOs while every storage adapter computes identical schedules, client
//! claims, mention projections, and batch plans.

use std::collections::BTreeSet;

use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::{
    crdt::{CrdtDocument, MAX_AUTOMATIONS},
    ports::repository::{
        ClientOwners, DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, DocumentId,
        NextRun, PlannedDocument, ProjectedPollDeadline, RepositoryError, RepositoryResult,
        ScheduledAutomation, UserId,
    },
};

/// When the automation `definition` runs next (DR-0064, `FR-AUTO-020`,
/// `FR-AUTO-023`, `FR-AUTO-068`): the earliest of its schedules after the
/// later of `due`, when it was last due, and `now`, its intervals counted
/// from `anchor`, when the server learnt it; a time missed while no server
/// ran is run once. One function decides it for every store.
#[must_use]
pub fn next_scheduled_run(
    definition: &Value,
    anchor: Option<DateTime<Utc>>,
    due: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> NextRun {
    // NFR-AUTO-002: a panic reading it is its schedule's error.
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

/// The scheduled automations of `document` (`FR-AUTO-021`), in ascending
/// order of id: those enabled, that can run, and that have a schedule. One
/// removed, disabled, that cannot run, or without a schedule is not one.
/// One that calls a plugin is one whatever plugins are loaded now
/// (DR-0073): its run fails at a call of one that is off.
///
/// Only the first [`MAX_AUTOMATIONS`] of the register, in ascending order of
/// id, are the document's automations, as the core runs them
/// (`FR-AUTO-001`): an update made past the core's check cannot make the
/// server schedule more.
#[must_use]
pub fn scheduled_automations(document: &CrdtDocument) -> Vec<ScheduledAutomation> {
    document
        .automations()
        .into_iter()
        .take(MAX_AUTOMATIONS)
        .filter_map(|(id, definition)| {
            // NFR-AUTO-002: one that cannot be read, or stops reading it,
            // is not scheduled; the others are.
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
            Some(ScheduledAutomation {
                id,
                definition,
                every_minutes,
                plugin_triggers,
                plugin_trigger_subscriptions,
                poll_deadlines,
            })
        })
        .collect()
}

/// When a schedule the server learns at `now` runs first: its intervals
/// count from `now`. One with no time left already (a date that has passed)
/// is not run, and says so (`FR-AUTO-066`). A plugin-trigger-only automation
/// (with no schedule triggers) has neither a next run nor a schedule error
/// (`FR-AUTO-277`).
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

/// Whether `definition` declares at least one schedule trigger.
fn has_schedule_trigger(definition: &Value) -> bool {
    planrs_automation::parse(definition).is_ok_and(|automation| {
        automation
            .when
            .iter()
            .any(|trigger| matches!(trigger, planrs_automation::Trigger::Schedule(_)))
    })
}

/// Why a schedule with no time left does not run: a date that had passed
/// when every schedule is one, otherwise a pattern that names no time.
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

/// `now` in whole milliseconds, the precision run times are computed in:
/// an anchor stored with more would not be the one its first run was
/// counted from.
#[must_use]
pub fn whole_milliseconds(now: DateTime<Utc>) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(now.timestamp_millis()).unwrap_or(now)
}

/// What a schedule read again at `now` comes to: a next run, or why there
/// is none (`FR-AUTO-069`). `None` while it still cannot be read.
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

/// Normalizes a valid `"folder"` property to its canonical slash-free UUID path
/// (`FR-WORKSPACE-007`), leaving missing or invalid values unchanged so
/// placement validation still rejects malformed inputs.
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

/// Properties of a clone: the source's, with the requested keys on top.
/// Placement is either folder-based or parent-based, so a requested `folder`
/// or `parent` replaces both of the source's placement keys.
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

/// Resolve one batch entry to the document it stores: an empty document or a
/// copy of `source`, then the entry's update on top, with the same effects as
/// `create_document_with_id` or `clone_document_with_id` followed by
/// `append_update`. With `pages_by_id` ([`crate::crdt::PAGES_BY_ID`]), a
/// page's update is read as a declared page's (DR-0068 6a-3b).
pub fn plan_batch_document(
    index: usize,
    entry: &DocumentBatchEntry,
    actor_id: UserId,
    source: Option<DocumentBatchSource<'_>>,
    pages_by_id: bool,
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
        },
        // One synthetic event records the copied state as the source
        // author's work, so the clone's creator is not the cloning user.
        // FR-AUTO-285: cloned documents start with an empty automation trace
        // ledger.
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
            }
        }
    };
    let Some(update) = &entry.update else {
        // FR-COLLAB-031, FR-COLLAB-089, FR-AUTO-021: a copy tags whom its
        // source tags, keeps whom its source records as commented, and
        // schedules what its source schedules.
        if copied {
            let document = CrdtDocument::restore(&planned.state, &[])
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
            planned.mentions = tagged_members(&document);
            planned.commenters = commented_members(&document);
            planned.automations = scheduled_automations(&document);
        }
        return Ok(planned);
    };
    let mut document = CrdtDocument::restore(&planned.state, &[])
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    // DR-0068 6a-3b: a page is declared from the properties it is created
    // with, so its listing is the projection its update writes by id; a
    // copy keeps its source's state, so it keeps its properties' ids
    // (`FR-PROP-092`).
    document
        .declare_from_row(
            pages_by_id,
            &entry.id.to_string(),
            planned
                .properties
                .get("content_type")
                .and_then(Value::as_str),
        )
        .map_err(|error| DocumentBatchError::InvalidUpdate {
            index,
            message: error.to_string(),
        })?;
    planned.mentions = tagged_members(&document);
    planned.commenters = commented_members(&document);
    planned.automations = scheduled_automations(&document);
    // An update that builds on changes the new document lacks can never
    // apply to it, so it is refused like any other invalid update.
    let invalid = |message: String| DocumentBatchError::InvalidUpdate { index, message };
    let decoded = crate::crdt::decode_update(update).map_err(|error| invalid(error.to_string()))?;
    // FR-COLLAB-024: the entry's update writes under clients of its own,
    // never under one the copied source wrote under.
    let claims = claim_clients(
        &planned.clients,
        decoded.clients(),
        Some(actor_id),
        document.held_clocks(),
    )
    .map_err(|error| invalid(error.to_string()))?;
    let Some(delta) = document
        .apply_update_and_encode_delta(decoded)
        .map_err(|error| invalid(error.to_string()))?
    else {
        // It adds nothing, so there is nothing to store: the entry is
        // created as if it had no update (`FR-COLLAB-020`).
        return Ok(planned);
    };
    if let Some(projected) = document
        .get_properties()
        .ok()
        .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)))
    {
        // Structural keys live on the row, outside the CRDT.
        let mut next = serde_json::Map::new();
        for key in crate::crdt::STRUCTURAL_PROPERTY_KEYS {
            if let Some(value) = planned.properties.get(key).filter(|value| !value.is_null()) {
                next.insert(key.to_string(), value.clone());
            }
        }
        for (key, value) in projected {
            next.entry(key).or_insert(value);
        }
        planned.properties = Value::Object(next);
    }
    planned.state = document.encode_state();
    planned.mentions = tagged_members(&document);
    planned.commenters = commented_members(&document);
    planned.automations = scheduled_automations(&document);
    planned.author_id = planned.author_id.or(Some(actor_id));
    planned.events.push((actor_id, delta));
    planned.updated = true;
    planned
        .clients
        .extend(claims.into_iter().map(|client| (client, Some(actor_id))));
    Ok(planned)
}

/// The clients `owner` must claim for an update that holds items of
/// `clients`, each given with the clock its items end at. `held` is the
/// clock the document's items of a client end at, zero when it has none.
/// Only a client the update adds items under counts: items the document
/// already holds, of whoever, are not written again. A client the document
/// holds items of with nobody recorded (copied from another document) is
/// nobody's: nobody writes under it again.
///
/// # Errors
///
/// [`RepositoryError::ForeignClient`] when the update adds items under a
/// client that is another's, or nobody's.
pub fn claim_clients(
    owners: &ClientOwners,
    clients: &[(u64, u32)],
    owner: Option<UserId>,
    held: impl Fn(u64) -> u32,
) -> RepositoryResult<Vec<u64>> {
    let mut claims = Vec::new();
    for &(client, end) in clients {
        let recorded = owners.get(&client);
        // The owner's own client: the common case, and it needs no clock.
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

/// The members `document` tags, from its register (`FR-COLLAB-031`), each
/// once and in order. An entry that is not a member's id names nobody and
/// is left out.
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

/// The members with an active comment on `document`, from its register
/// (`FR-COLLAB-088`, `FR-COLLAB-089`), each once and in order. An entry that
/// is not a member's id names nobody and is left out.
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
