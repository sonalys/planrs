use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::dsl::Type;
use crate::model::recurring_due_payload_type;
use crate::recurring::{
    RecurringTaskEvaluation, RecurringTaskIndexMetadata, RecurringTaskRecord,
    evaluate_recurring_task_with_groups, format_recurring_history, parse_recurring_task_block,
};
use crate::triggers::descriptor::{
    BlockTriggerDescriptor, SubscriptionScope, TriggerKindDescriptor,
};
use crate::triggers::registry::TriggerProvider;
use crate::triggers::{
    BlockRecord, DerivedTrigger, DocumentTriggerView, ExecutionLocality, FiredTriggerPayload,
    MissedFirePolicy, TriggerDerivationContext, TriggerFireContext, TriggerMode,
    TriggerNotificationSpec, TriggerOwner, TriggerOwnerKind, TriggerRecurrence, compute_spec_hash,
};

pub const RECURRING_TASK_DUE_KIND: &str = "recurring.task_due";
pub const RECURRING_TASK_COMPLETED_KIND: &str = "recurring.task_completed";

pub struct RecurringContainerTriggerProvider;
pub struct RecurringTaskTriggerProvider;

fn task_completed_payload_type() -> Type {
    let mut fields = BTreeMap::new();
    fields.insert("kind".to_owned(), Type::String);
    fields.insert("block_id".to_owned(), Type::String);
    fields.insert("task_id".to_owned(), Type::String);
    fields.insert("task_title".to_owned(), Type::String);
    fields.insert("count".to_owned(), Type::Integer);
    fields.insert("completed_by".to_owned(), Type::User);
    fields.insert("completed_at".to_owned(), Type::String);
    fields.insert("was_assigned_to".to_owned(), Type::User);
    fields.insert("assignee".to_owned(), Type::User);
    fields.insert("next_assignee".to_owned(), Type::User);
    fields.insert("due_at".to_owned(), Type::String);
    fields.insert("status".to_owned(), Type::String);
    fields.insert("history".to_owned(), Type::list(Some(Type::Dict)));
    Type::Record { fields }
}

fn task_completed_payload_fields() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("kind".to_owned(), "\"task_completed\"".to_owned()),
        ("block_id".to_owned(), "Recurring tasks block ID".to_owned()),
        ("task_id".to_owned(), "Completed task block ID".to_owned()),
        ("task_title".to_owned(), "Task title".to_owned()),
        ("count".to_owned(), "Completion number (1-based)".to_owned()),
        (
            "completed_by".to_owned(),
            "Member who completed the task".to_owned(),
        ),
        (
            "completed_at".to_owned(),
            "Completion timestamp (UTC ISO)".to_owned(),
        ),
        (
            "was_assigned_to".to_owned(),
            "Member assigned when completed".to_owned(),
        ),
        (
            "assignee".to_owned(),
            "Current assignee after completion".to_owned(),
        ),
        (
            "next_assignee".to_owned(),
            "Assignee after the next completion".to_owned(),
        ),
        (
            "due_at".to_owned(),
            "Next due timestamp (UTC ISO)".to_owned(),
        ),
        (
            "status".to_owned(),
            "Task status after completion".to_owned(),
        ),
        (
            "history".to_owned(),
            "Task completion history entries".to_owned(),
        ),
    ])
}

fn task_due_payload_fields() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("kind".to_owned(), "\"task_due\"".to_owned()),
        ("block_id".to_owned(), "Recurring tasks block ID".to_owned()),
        ("task_id".to_owned(), "Due task block ID".to_owned()),
        ("task_title".to_owned(), "Task title".to_owned()),
        (
            "assignee".to_owned(),
            "Member the task is due to".to_owned(),
        ),
        (
            "next_assignee".to_owned(),
            "Member assigned after completion".to_owned(),
        ),
        ("due_at".to_owned(), "Due timestamp (UTC ISO)".to_owned()),
        ("status".to_owned(), "Current task status".to_owned()),
        (
            "completed_count".to_owned(),
            "Total completions so far".to_owned(),
        ),
        (
            "last_completed_by".to_owned(),
            "Member who last completed it".to_owned(),
        ),
        (
            "last_completed_at".to_owned(),
            "Last completion timestamp (UTC ISO)".to_owned(),
        ),
        (
            "history".to_owned(),
            "Task completion history entries".to_owned(),
        ),
    ])
}

fn recurring_triggers() -> Vec<TriggerKindDescriptor> {
    vec![
        TriggerKindDescriptor {
            id: RECURRING_TASK_COMPLETED_KIND.to_owned(),
            dsl_event: "task_completed".to_owned(),
            label: "Task completed".to_owned(),
            summary_label: "task completed".to_owned(),
            hint: None,
            mode: TriggerMode::Event,
            locality: ExecutionLocality::DeviceEvent,
            supports_plugin_calls: false,
            default_for_block: true,
            payload: task_completed_payload_type(),
            payload_fields: task_completed_payload_fields(),
            payload_about:
                "Details about a recurring task completion, including who completed it and who is assigned next."
                    .to_owned(),
            config_params: Vec::new(),
        },
        TriggerKindDescriptor {
            id: RECURRING_TASK_DUE_KIND.to_owned(),
            dsl_event: "task_due".to_owned(),
            label: "Task becomes due (server)".to_owned(),
            summary_label: "task becomes due".to_owned(),
            hint: Some(
                "Runs on the server whenever a watched recurring task reaches its due time, including who it is assigned to."
                    .to_owned(),
            ),
            mode: TriggerMode::Scheduled,
            locality: ExecutionLocality::ServerOnly,
            supports_plugin_calls: true,
            default_for_block: false,
            payload: recurring_due_payload_type(),
            payload_fields: task_due_payload_fields(),
            payload_about:
                "Runs on the server when a recurring task becomes due, including who it is assigned to."
                    .to_owned(),
            config_params: Vec::new(),
        },
    ]
}

fn parse_task_from_view(
    block: &BlockRecord,
    doc: &DocumentTriggerView,
) -> Option<(String, RecurringTaskRecord)> {
    let parent_id = block.parent_id.as_deref()?;
    let parent = doc.block(parent_id)?;
    if parent.block_type != "recurring" {
        return None;
    }
    let completions: Vec<Value> = doc
        .child_blocks_of_type(&block.id, "recurring_completion")
        .into_iter()
        .map(|comp| {
            let mut map = Map::new();
            map.insert("id".to_owned(), Value::String(comp.id.clone()));
            map.insert(
                "type".to_owned(),
                Value::String("recurring_completion".to_owned()),
            );
            for (k, v) in &comp.fields {
                map.insert(k.clone(), v.clone());
            }
            Value::Object(map)
        })
        .collect();
    let mut task_map = Map::new();
    task_map.insert("id".to_owned(), Value::String(block.id.clone()));
    task_map.insert(
        "type".to_owned(),
        Value::String("recurring_task".to_owned()),
    );
    for (k, v) in &block.fields {
        task_map.insert(k.clone(), v.clone());
    }
    let task = parse_recurring_task_block(&Value::Object(task_map), parent_id, &completions)?;
    Some((parent_id.to_owned(), task))
}

impl TriggerProvider for RecurringContainerTriggerProvider {
    fn block_type(&self) -> &'static str {
        "recurring"
    }

    fn watched_child_block_types(&self) -> &'static [&'static str] {
        &["recurring_task"]
    }

    fn descriptor(&self) -> BlockTriggerDescriptor {
        BlockTriggerDescriptor {
            block_type: "recurring".to_owned(),
            display_name: "Recurring tasks".to_owned(),
            subscription_scope: SubscriptionScope::Children {
                child_block_type: "recurring_task".to_owned(),
            },
            child_block_types: vec!["recurring_task".to_owned()],
            triggers: recurring_triggers(),
        }
    }

    fn derive_scheduled(
        &self,
        _block: &BlockRecord,
        _doc: &DocumentTriggerView,
        _ctx: &TriggerDerivationContext<'_>,
    ) -> Vec<DerivedTrigger> {
        Vec::new()
    }

    fn build_scheduled_firing(
        &self,
        _block: &BlockRecord,
        _trigger: &DerivedTrigger,
        _doc: &DocumentTriggerView,
        _ctx: &TriggerFireContext<'_>,
    ) -> Option<FiredTriggerPayload> {
        None
    }
}

fn recurring_due_notification_spec(
    block_id: &str,
    task: &RecurringTaskRecord,
    eval: &RecurringTaskEvaluation,
    writers_known: bool,
    groups_known: bool,
) -> Option<TriggerNotificationSpec> {
    let recipient_user_ids = if let Some(assignee) = eval.assignee.as_ref() {
        vec![assignee.clone()]
    } else if task.rotation_mode == "unassigned" {
        if task.assignee_groups.is_empty() || !groups_known {
            Vec::new()
        } else if eval.eligible_assignees.is_empty() {
            return None;
        } else {
            eval.eligible_assignees.clone()
        }
    } else if (!writers_known
        && (task.pool_mode == "exclude"
            || (task.assignees.is_empty() && task.assignee_groups.is_empty())))
        || (!groups_known && !task.assignee_groups.is_empty())
    {
        Vec::new()
    } else {
        return None;
    };
    Some(TriggerNotificationSpec {
        title: crate::recurring::RECURRING_REMINDER_TITLE.to_owned(),
        body: crate::recurring::format_recurring_due_body(&task.title),
        recipient_user_ids,
        urgency: Some("high".to_owned()),
        tag: Some(format!("recurring:{block_id}")),
        sound: None,
    })
}

impl TriggerProvider for RecurringTaskTriggerProvider {
    fn block_type(&self) -> &'static str {
        "recurring_task"
    }

    fn watched_child_block_types(&self) -> &'static [&'static str] {
        &["recurring_completion"]
    }

    fn needs_document_writers(&self, trigger_kind: &str) -> bool {
        trigger_kind == RECURRING_TASK_DUE_KIND
    }

    fn descriptor(&self) -> BlockTriggerDescriptor {
        BlockTriggerDescriptor {
            block_type: "recurring_task".to_owned(),
            display_name: "Recurring task".to_owned(),
            subscription_scope: SubscriptionScope::Exact,
            child_block_types: vec!["recurring_completion".to_owned()],
            triggers: recurring_triggers(),
        }
    }

    fn derive_scheduled(
        &self,
        block: &BlockRecord,
        doc: &DocumentTriggerView,
        ctx: &TriggerDerivationContext<'_>,
    ) -> Vec<DerivedTrigger> {
        let Some((parent_id, task)) = parse_task_from_view(block, doc) else {
            return Vec::new();
        };
        let eval =
            evaluate_recurring_task_with_groups(&task, ctx.now_ms, ctx.writers, ctx.group_members);
        let Some(due_ms) = eval.trigger_due_at_ms else {
            return Vec::new();
        };
        let owner = TriggerOwner {
            kind: TriggerOwnerKind::Block,
            id: block.id.clone(),
            owner_type: "recurring_task".to_owned(),
            parent_block_id: Some(parent_id),
        };
        let occurrence_key = Some(format!("count:{}@{due_ms}", eval.next_count));
        let recurrence = TriggerRecurrence::StateGated;
        let missed_policy = MissedFirePolicy::SuppressPastOnLearn;
        let locality = ExecutionLocality::ServerOnly;
        let notification = recurring_due_notification_spec(
            &block.id,
            &task,
            &eval,
            ctx.writers.is_some(),
            ctx.group_members.is_some(),
        );
        let metadata =
            serde_json::to_value(RecurringTaskIndexMetadata::from_task(&task, &eval)).ok();
        let spec_hash = compute_spec_hash(
            &owner,
            RECURRING_TASK_DUE_KIND,
            "",
            &recurrence,
            missed_policy,
            locality,
            Some(due_ms),
            occurrence_key.as_deref(),
            &[],
            notification.as_ref(),
            metadata.as_ref(),
        );
        vec![DerivedTrigger {
            owner,
            trigger_kind: RECURRING_TASK_DUE_KIND.to_owned(),
            slot_key: String::new(),
            recurrence,
            missed_policy,
            locality,
            fire_at_ms: Some(due_ms),
            occurrence_key,
            dependencies: Vec::new(),
            notification,
            metadata,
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
        let (parent_id, task) = parse_task_from_view(block, doc)?;
        let eval =
            evaluate_recurring_task_with_groups(&task, ctx.now_ms, ctx.writers, ctx.group_members);
        let due_ms = eval.trigger_due_at_ms?;
        if due_ms > ctx.now_ms {
            return None;
        }
        let occurrence_key = format!("count:{}@{due_ms}", eval.next_count);
        if let Some(expected) = ctx.expected_occurrence_key
            && expected != occurrence_key
        {
            return None;
        }
        let notification = recurring_due_notification_spec(
            &block.id,
            &task,
            &eval,
            ctx.writers.is_some(),
            ctx.group_members.is_some(),
        );
        Some(FiredTriggerPayload {
            trigger_kind: RECURRING_TASK_DUE_KIND.to_owned(),
            owner_kind: TriggerOwnerKind::Block,
            owner_id: block.id.clone(),
            parent_block_id: Some(parent_id.clone()),
            slot_key: trigger.slot_key.clone(),
            occurrence_key: Some(occurrence_key),
            fired_at_ms: Some(due_ms),
            payload: json!({
                "kind": "task_due",
                "block_id": parent_id,
                "task_id": task.id,
                "task_title": task.title,
                "assignee": eval.assignee.unwrap_or_default(),
                "next_assignee": eval.next_assignee.unwrap_or_default(),
                "due_at": eval.due_at,
                "status": eval.status,
                "completed_count": eval.completed_count,
                "last_completed_by": eval.last_completed_by.unwrap_or_default(),
                "last_completed_at": eval.last_completed_at,
                "history": format_recurring_history(&task.completions),
            }),
            notification,
        })
    }
}
