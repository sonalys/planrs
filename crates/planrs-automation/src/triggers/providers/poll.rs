use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};

use crate::dsl::Type;
use crate::model::poll_deadline_payload_type;
use crate::poll_deadline::{
    PollDeadlineSource, format_poll_deadline_utc, parse_poll_deadline_source,
    resolve_poll_deadline_from_properties,
};
use crate::triggers::descriptor::{
    BlockTriggerDescriptor, SubscriptionScope, TriggerKindDescriptor,
};
use crate::triggers::registry::TriggerProvider;
use crate::triggers::{
    BlockRecord, DerivedTrigger, DocumentTriggerView, ExecutionLocality, FiredTriggerPayload,
    MissedFirePolicy, TriggerDependency, TriggerDerivationContext, TriggerFireContext, TriggerMode,
    TriggerOwner, TriggerOwnerKind, TriggerRecurrence, compute_spec_hash,
};

pub const POLL_DEADLINE_KIND: &str = "poll.deadline";
pub const POLL_VOTE_ADDED_KIND: &str = "poll.vote_added";
pub const POLL_VOTE_REMOVED_KIND: &str = "poll.vote_removed";
pub const POLL_CLOSED_KIND: &str = "poll.closed";

pub struct PollTriggerProvider;

fn poll_vote_payload_type() -> Type {
    let mut fields = BTreeMap::new();
    fields.insert("kind".to_owned(), Type::String);
    fields.insert("action".to_owned(), Type::String);
    fields.insert("block_id".to_owned(), Type::String);
    fields.insert("question".to_owned(), Type::String);
    fields.insert("option_id".to_owned(), Type::String);
    fields.insert("option_label".to_owned(), Type::String);
    fields.insert("voter".to_owned(), Type::User);
    fields.insert("option_votes".to_owned(), Type::Integer);
    fields.insert("total_votes".to_owned(), Type::Integer);
    fields.insert("voter_count".to_owned(), Type::Integer);
    Type::Record { fields }
}

fn poll_vote_payload_fields() -> BTreeMap<String, String> {
    BTreeMap::from([
        (
            "kind".to_owned(),
            "\"vote_added\" or \"vote_removed\"".to_owned(),
        ),
        ("action".to_owned(), "\"added\" or \"removed\"".to_owned()),
        ("block_id".to_owned(), "Poll block ID".to_owned()),
        ("question".to_owned(), "Poll question".to_owned()),
        ("option_id".to_owned(), "Voted option ID".to_owned()),
        ("option_label".to_owned(), "Voted option text".to_owned()),
        ("voter".to_owned(), "Member who voted".to_owned()),
        (
            "option_votes".to_owned(),
            "Votes for this option".to_owned(),
        ),
        (
            "total_votes".to_owned(),
            "Total votes across options".to_owned(),
        ),
        ("voter_count".to_owned(), "Distinct voter count".to_owned()),
    ])
}

fn poll_status_payload_fields() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("kind".to_owned(), "\"closed\" or \"deadline\"".to_owned()),
        ("block_id".to_owned(), "Poll block ID".to_owned()),
        ("question".to_owned(), "Poll question".to_owned()),
        ("closed".to_owned(), "Whether poll is closed".to_owned()),
        ("deadline".to_owned(), "UTC deadline (if set)".to_owned()),
        ("total_votes".to_owned(), "Total votes cast".to_owned()),
        ("voter_count".to_owned(), "Distinct voter count".to_owned()),
        ("voters".to_owned(), "Distinct voters".to_owned()),
        ("options".to_owned(), "Options with vote counts".to_owned()),
    ])
}

fn build_poll_options(block_id: &str, doc: &DocumentTriggerView) -> (Value, i64, Vec<String>) {
    let option_blocks = doc.child_blocks_of_type(block_id, "poll_option");
    let mut opts = Vec::with_capacity(option_blocks.len());
    let mut total_votes: i64 = 0;
    let mut unique_voters: BTreeSet<String> = BTreeSet::new();
    for opt in option_blocks {
        let label = opt
            .fields
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let mut votes: BTreeSet<String> = BTreeSet::new();
        for (key, value) in &opt.fields {
            if value == &Value::Bool(true)
                && let Some(uid) = key.strip_prefix("vote:")
                && !uid.is_empty()
            {
                votes.insert(uid.to_owned());
            }
        }
        let vote_count = i64::try_from(votes.len()).unwrap_or(i64::MAX);
        total_votes = total_votes.saturating_add(vote_count);
        unique_voters.extend(votes.iter().cloned());
        opts.push(json!({
            "id": opt.id,
            "label": label,
            "votes": votes.into_iter().collect::<Vec<_>>(),
            "vote_count": vote_count,
        }));
    }
    (
        Value::Array(opts),
        total_votes,
        unique_voters.into_iter().collect(),
    )
}

impl TriggerProvider for PollTriggerProvider {
    fn block_type(&self) -> &'static str {
        "poll"
    }

    fn watched_child_block_types(&self) -> &'static [&'static str] {
        &["poll_option"]
    }

    fn descriptor(&self) -> BlockTriggerDescriptor {
        let vote_payload = poll_vote_payload_type();
        let vote_fields = poll_vote_payload_fields();
        let status_payload = poll_deadline_payload_type();
        let status_fields = poll_status_payload_fields();
        BlockTriggerDescriptor {
            block_type: "poll".to_owned(),
            display_name: "Poll".to_owned(),
            subscription_scope: SubscriptionScope::Exact,
            child_block_types: vec!["poll_option".to_owned()],
            triggers: vec![
                TriggerKindDescriptor {
                    id: POLL_VOTE_ADDED_KIND.to_owned(),
                    dsl_event: "vote_added".to_owned(),
                    label: "Vote added".to_owned(),
                    summary_label: "vote added".to_owned(),
                    hint: None,
                    mode: TriggerMode::Event,
                    locality: ExecutionLocality::DeviceEvent,
                    supports_plugin_calls: false,
                    default_for_block: true,
                    payload: vote_payload.clone(),
                    payload_fields: vote_fields.clone(),
                    payload_about: "Details of the poll vote that was added or removed.".to_owned(),
                    config_params: Vec::new(),
                },
                TriggerKindDescriptor {
                    id: POLL_VOTE_REMOVED_KIND.to_owned(),
                    dsl_event: "vote_removed".to_owned(),
                    label: "Vote removed".to_owned(),
                    summary_label: "vote removed".to_owned(),
                    hint: None,
                    mode: TriggerMode::Event,
                    locality: ExecutionLocality::DeviceEvent,
                    supports_plugin_calls: false,
                    default_for_block: false,
                    payload: vote_payload,
                    payload_fields: vote_fields,
                    payload_about: "Details of the poll vote that was added or removed.".to_owned(),
                    config_params: Vec::new(),
                },
                TriggerKindDescriptor {
                    id: POLL_CLOSED_KIND.to_owned(),
                    dsl_event: "closed".to_owned(),
                    label: "Poll closed".to_owned(),
                    summary_label: "closed".to_owned(),
                    hint: None,
                    mode: TriggerMode::Event,
                    locality: ExecutionLocality::DeviceEvent,
                    supports_plugin_calls: false,
                    default_for_block: false,
                    payload: status_payload.clone(),
                    payload_fields: status_fields.clone(),
                    payload_about:
                        "Final poll state and vote tallies when closed or when the deadline arrives."
                            .to_owned(),
                    config_params: Vec::new(),
                },
                TriggerKindDescriptor {
                    id: POLL_DEADLINE_KIND.to_owned(),
                    dsl_event: "deadline".to_owned(),
                    label: "Poll deadline reached (server)".to_owned(),
                    summary_label: "deadline reached".to_owned(),
                    hint: Some(
                        "Runs once on the server when the poll’s deadline arrives (supports static dates and linked page properties)."
                            .to_owned(),
                    ),
                    mode: TriggerMode::Scheduled,
                    locality: ExecutionLocality::ServerOnly,
                    supports_plugin_calls: true,
                    default_for_block: false,
                    payload: status_payload,
                    payload_fields: status_fields,
                    payload_about:
                        "Final poll state and vote tallies when closed or when the deadline arrives."
                            .to_owned(),
                    config_params: Vec::new(),
                },
            ],
        }
    }

    fn derive_scheduled(
        &self,
        block: &BlockRecord,
        doc: &DocumentTriggerView,
        ctx: &TriggerDerivationContext<'_>,
    ) -> Vec<DerivedTrigger> {
        let Some(poll_cfg) = block.data.get("poll") else {
            return Vec::new();
        };
        let (source, closed) = parse_poll_deadline_source(poll_cfg);
        if closed {
            return Vec::new();
        }
        let (fire_at_ms, dependencies) = match source {
            PollDeadlineSource::None => return Vec::new(),
            PollDeadlineSource::Static(ms) => (Some(ms), Vec::new()),
            PollDeadlineSource::Ref {
                document_id,
                property,
            } => {
                let resolved = doc
                    .properties_for(&document_id, ctx.document_id, ctx.external_properties)
                    .and_then(|props| resolve_poll_deadline_from_properties(props, &property));
                (
                    resolved,
                    vec![TriggerDependency::DocumentProperty {
                        document_id,
                        property,
                    }],
                )
            }
        };
        let owner = TriggerOwner {
            kind: TriggerOwnerKind::Block,
            id: block.id.clone(),
            owner_type: "poll".to_owned(),
            parent_block_id: block.parent_id.clone(),
        };
        let occurrence_key = fire_at_ms.map(|ms| format!("deadline:{ms}"));
        let recurrence = TriggerRecurrence::OneShot;
        let missed_policy = MissedFirePolicy::SuppressPastOnLearn;
        let locality = ExecutionLocality::ServerOnly;
        let spec_hash = compute_spec_hash(
            &owner,
            POLL_DEADLINE_KIND,
            "",
            &recurrence,
            missed_policy,
            locality,
            fire_at_ms,
            occurrence_key.as_deref(),
            &dependencies,
            None,
            None,
        );
        vec![DerivedTrigger {
            owner,
            trigger_kind: POLL_DEADLINE_KIND.to_owned(),
            slot_key: String::new(),
            recurrence,
            missed_policy,
            locality,
            fire_at_ms,
            occurrence_key,
            dependencies,
            notification: None,
            metadata: None,
            spec_hash,
        }]
    }

    fn build_scheduled_firing(
        &self,
        block: &BlockRecord,
        trigger: &DerivedTrigger,
        doc: &DocumentTriggerView,
        ctx: &TriggerFireContext<'_>,
    ) -> Option<FiredTriggerPayload> {
        let fire_at_ms = trigger.fire_at_ms?;
        if fire_at_ms > ctx.now_ms {
            return None;
        }
        let occurrence_key = trigger.occurrence_key.as_deref()?;
        if let Some(expected) = ctx.expected_occurrence_key
            && expected != occurrence_key
        {
            return None;
        }
        let poll_cfg = block.data.get("poll")?;
        let closed = poll_cfg
            .get("closed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if closed {
            return None;
        }
        let question = poll_cfg
            .get("question")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let deadline_iso = format_poll_deadline_utc(fire_at_ms).unwrap_or_default();
        let (options, total_votes, voters) = build_poll_options(&block.id, doc);
        let voter_count = i64::try_from(voters.len()).unwrap_or(i64::MAX);
        Some(FiredTriggerPayload {
            trigger_kind: POLL_DEADLINE_KIND.to_owned(),
            owner_kind: TriggerOwnerKind::Block,
            owner_id: block.id.clone(),
            parent_block_id: block.parent_id.clone(),
            slot_key: trigger.slot_key.clone(),
            occurrence_key: Some(occurrence_key.to_owned()),
            fired_at_ms: Some(fire_at_ms),
            payload: json!({
                "kind": "deadline",
                "block_id": block.id,
                "question": question,
                "closed": false,
                "deadline": deadline_iso,
                "total_votes": total_votes,
                "voter_count": voter_count,
                "voters": voters,
                "options": options,
            }),
            notification: None,
        })
    }

    fn resolve_property_dependency(
        &self,
        trigger_kind: &str,
        source_properties: &Map<String, Value>,
        source_property: &str,
    ) -> Option<(i64, String)> {
        if trigger_kind != POLL_DEADLINE_KIND {
            return None;
        }
        let ms = resolve_poll_deadline_from_properties(source_properties, source_property)?;
        Some((ms, format!("deadline:{ms}")))
    }
}
