use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::dsl::Type;
use crate::plugins::{CatalogPlugin, PluginCatalog, PluginParam, PluginTrigger};
use crate::{
    BlockRecord, BlockTriggerDescriptor, DerivedTrigger, DocumentTriggerProjection,
    DocumentTriggerView, ExecutionLocality, ExistingTriggerState, FiredTriggerPayload,
    MissedFirePolicy, SubscriptionScope, Trigger, TriggerCatalog, TriggerDerivationContext,
    TriggerFireContext, TriggerKey, TriggerKindDescriptor, TriggerMode, TriggerNotificationSpec,
    TriggerOwner, TriggerOwnerKind, TriggerProvider, TriggerRecurrence, TriggerRegistry,
    advance_after_fire, apply_missed_policy_on_restore, compute_spec_hash, reconcile_triggers,
};

struct CountdownProvider;

impl TriggerProvider for CountdownProvider {
    fn block_type(&self) -> &'static str {
        "countdown"
    }

    fn descriptor(&self) -> BlockTriggerDescriptor {
        let mut fields = BTreeMap::new();
        fields.insert("block_id".to_owned(), Type::String);
        fields.insert("label".to_owned(), Type::String);
        fields.insert("remaining_ms".to_owned(), Type::Integer);
        let payload = Type::Record { fields };
        BlockTriggerDescriptor {
            block_type: "countdown".to_owned(),
            display_name: "Countdown".to_owned(),
            subscription_scope: SubscriptionScope::Exact,
            child_block_types: Vec::new(),
            triggers: vec![
                TriggerKindDescriptor {
                    id: "countdown.finished".to_owned(),
                    dsl_event: "finished".to_owned(),
                    label: "Countdown finished".to_owned(),
                    summary_label: "finished".to_owned(),
                    hint: Some("Runs when the countdown reaches zero.".to_owned()),
                    mode: TriggerMode::Scheduled,
                    locality: ExecutionLocality::ServerOnly,
                    supports_plugin_calls: true,
                    default_for_block: true,
                    payload: payload.clone(),
                    payload_fields: BTreeMap::from([
                        ("block_id".to_owned(), "Countdown block ID".to_owned()),
                        ("label".to_owned(), "Countdown title".to_owned()),
                        (
                            "remaining_ms".to_owned(),
                            "Remaining milliseconds".to_owned(),
                        ),
                    ]),
                    payload_about: "Countdown finished details.".to_owned(),
                    config_params: Vec::new(),
                },
                TriggerKindDescriptor {
                    id: "countdown.milestone".to_owned(),
                    dsl_event: "milestone".to_owned(),
                    label: "Countdown milestone".to_owned(),
                    summary_label: "milestone reached".to_owned(),
                    hint: None,
                    mode: TriggerMode::Scheduled,
                    locality: ExecutionLocality::ServerOnly,
                    supports_plugin_calls: true,
                    default_for_block: false,
                    payload,
                    payload_fields: BTreeMap::new(),
                    payload_about: "Milestone reached.".to_owned(),
                    config_params: Vec::new(),
                },
            ],
        }
    }

    fn derive_scheduled(
        &self,
        block: &BlockRecord,
        _doc: &DocumentTriggerView,
        _ctx: &TriggerDerivationContext<'_>,
    ) -> Vec<DerivedTrigger> {
        let Some(cfg) = block.data.get("countdown").and_then(Value::as_object) else {
            return Vec::new();
        };
        if cfg.get("status").and_then(Value::as_str) != Some("running") {
            return Vec::new();
        }
        let Some(target_ms) = cfg.get("targetMs").and_then(Value::as_i64) else {
            return Vec::new();
        };
        let label = cfg
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("Timer")
            .to_owned();
        let owner = TriggerOwner {
            kind: TriggerOwnerKind::Block,
            id: block.id.clone(),
            owner_type: "countdown".to_owned(),
            parent_block_id: block.parent_id.clone(),
        };
        let notification = Some(TriggerNotificationSpec {
            title: format!("{label} finished"),
            body: "Countdown reached zero".to_owned(),
            recipient_user_ids: Vec::new(),
            urgency: Some("high".to_owned()),
            tag: Some(format!("countdown:{}", block.id)),
            sound: Some("chime".to_owned()),
        });
        let recurrence = TriggerRecurrence::OneShot;
        let missed_policy = MissedFirePolicy::FireIfMissed {
            max_window_ms: Some(900_000),
        };
        let locality = ExecutionLocality::ServerOnly;
        let occurrence_key = Some(format!("end:{target_ms}"));
        let spec_hash = compute_spec_hash(
            &owner,
            "countdown.finished",
            "",
            &recurrence,
            missed_policy,
            locality,
            Some(target_ms),
            occurrence_key.as_deref(),
            &[],
            notification.as_ref(),
            None,
        );
        let mut out = vec![DerivedTrigger {
            owner: owner.clone(),
            trigger_kind: "countdown.finished".to_owned(),
            slot_key: String::new(),
            recurrence: recurrence.clone(),
            missed_policy,
            locality,
            fire_at_ms: Some(target_ms),
            occurrence_key,
            dependencies: Vec::new(),
            notification,
            metadata: None,
            spec_hash,
        }];
        if let Some(offset_ms) = cfg.get("milestoneOffsetMs").and_then(Value::as_i64) {
            let fire_ms = target_ms - offset_ms;
            let slot_key = format!("offset:{offset_ms}");
            let occ = Some(format!("milestone:{fire_ms}"));
            let m_hash = compute_spec_hash(
                &owner,
                "countdown.milestone",
                &slot_key,
                &recurrence,
                MissedFirePolicy::SuppressPastOnLearn,
                locality,
                Some(fire_ms),
                occ.as_deref(),
                &[],
                None,
                None,
            );
            out.push(DerivedTrigger {
                owner,
                trigger_kind: "countdown.milestone".to_owned(),
                slot_key,
                recurrence,
                missed_policy: MissedFirePolicy::SuppressPastOnLearn,
                locality,
                fire_at_ms: Some(fire_ms),
                occurrence_key: occ,
                dependencies: Vec::new(),
                notification: None,
                metadata: None,
                spec_hash: m_hash,
            });
        }
        out
    }

    fn build_scheduled_firing(
        &self,
        block: &BlockRecord,
        trigger: &DerivedTrigger,
        _doc: &DocumentTriggerView,
        ctx: &TriggerFireContext<'_>,
    ) -> Option<FiredTriggerPayload> {
        let fire_at_ms = trigger.fire_at_ms?;
        if fire_at_ms > ctx.now_ms {
            return None;
        }
        let occ = trigger.occurrence_key.as_deref()?;
        if let Some(expected) = ctx.expected_occurrence_key
            && expected != occ
        {
            return None;
        }
        let label = block
            .data
            .get("countdown")
            .and_then(|c| c.get("label"))
            .and_then(Value::as_str)
            .unwrap_or("Timer");
        Some(FiredTriggerPayload {
            trigger_kind: trigger.trigger_kind.clone(),
            owner_kind: TriggerOwnerKind::Block,
            owner_id: block.id.clone(),
            parent_block_id: block.parent_id.clone(),
            slot_key: trigger.slot_key.clone(),
            occurrence_key: Some(occ.to_owned()),
            fired_at_ms: Some(fire_at_ms),
            payload: json!({
                "block_id": block.id,
                "label": label,
                "remaining_ms": 0,
            }),
            notification: trigger.notification.clone(),
        })
    }
}

#[test]
fn mock_provider_derives_reconciles_fires_and_cascades_without_core_edits() {
    let registry = TriggerRegistry::with_providers(vec![Box::new(CountdownProvider)]);
    let block_id = "cd-1";
    let mut data = Map::new();
    data.insert(
        "countdown".to_owned(),
        json!({
            "status": "running",
            "label": "Tea",
            "targetMs": 2_000_000_i64,
            "milestoneOffsetMs": 60_000_i64,
        }),
    );
    let mut doc = DocumentTriggerView::default();
    doc.blocks.insert(
        block_id.to_owned(),
        BlockRecord {
            id: block_id.to_owned(),
            block_type: "countdown".to_owned(),
            parent_id: None,
            data,
            fields: BTreeMap::new(),
        },
    );
    let ctx = TriggerDerivationContext {
        now_ms: 1_900_000,
        ..TriggerDerivationContext::default()
    };
    let proj_a = registry.derive_document_triggers(&doc, &ctx);
    let proj_b = registry.derive_document_triggers(&doc, &ctx);
    assert_eq!(proj_a, proj_b);
    assert_eq!(proj_a.owners.len(), 1);
    assert_eq!(proj_a.triggers.len(), 2);

    let insert_plan = reconcile_triggers(&[], &[], &proj_a, 1_900_000, true);
    assert_eq!(insert_plan.upsert_owners.len(), 1);
    assert_eq!(insert_plan.upsert_triggers.len(), 2);
    assert!(
        insert_plan
            .upsert_triggers
            .iter()
            .all(|t| t.last_fired_occurrence_key.is_none())
    );

    let existing_owners = vec![(TriggerOwnerKind::Block, block_id.to_owned())];
    let existing_triggers: Vec<ExistingTriggerState> = insert_plan
        .upsert_triggers
        .iter()
        .map(|w| ExistingTriggerState {
            key: w.trigger.key(),
            fire_at_ms: w.trigger.fire_at_ms,
            occurrence_key: w.trigger.occurrence_key.clone(),
            last_fired_occurrence_key: w.last_fired_occurrence_key.clone(),
            last_fired_at_ms: w.last_fired_at_ms,
            spec_hash: w.trigger.spec_hash.clone(),
        })
        .collect();
    let noop_plan = reconcile_triggers(
        &existing_owners,
        &existing_triggers,
        &proj_b,
        1_900_000,
        true,
    );
    assert!(noop_plan.upsert_triggers.is_empty());
    assert!(noop_plan.remove_triggers.is_empty());
    assert!(noop_plan.remove_owners.is_empty());

    let fired = registry
        .evaluate_due_trigger(
            &doc,
            &TriggerKey {
                owner_kind: TriggerOwnerKind::Block,
                owner_id: block_id.to_owned(),
                trigger_kind: "countdown.finished".to_owned(),
                slot_key: String::new(),
            },
            &TriggerFireContext {
                now_ms: 2_000_000,
                expected_occurrence_key: Some("end:2000000"),
                ..TriggerFireContext::default()
            },
        )
        .unwrap();
    assert_eq!(fired.payload["label"], "Tea");
    assert_eq!(
        fired.notification.as_ref().map(|n| n.title.as_str()),
        Some("Tea finished")
    );

    let empty = DocumentTriggerProjection::default();
    let delete_plan = reconcile_triggers(
        &existing_owners,
        &existing_triggers,
        &empty,
        2_100_000,
        true,
    );
    assert_eq!(
        delete_plan.remove_owners,
        vec![(TriggerOwnerKind::Block, block_id.to_owned())]
    );
    assert!(delete_plan.remove_triggers.is_empty());
}

#[test]
fn missed_fire_policies_and_recurrence_advancement() {
    let owner = TriggerOwner {
        kind: TriggerOwnerKind::Block,
        id: "alarm-1".to_owned(),
        owner_type: "alarm".to_owned(),
        parent_block_id: None,
    };
    let interval = TriggerRecurrence::Interval {
        every_minutes: 30,
        anchor_ms: 1_000_000,
    };
    let (next_ms, next_occ) = advance_after_fire(&interval, 1_000_000).unwrap();
    assert_eq!(next_ms, 1_000_000 + 30 * 60_000);
    assert_eq!(next_occ, format!("interval:{next_ms}"));

    let cron = TriggerRecurrence::Cron {
        expr: "0 9 * * *".to_owned(),
        time_zone: "UTC".to_owned(),
    };
    let (cron_next, cron_occ) = advance_after_fire(&cron, 1_700_000_000_000).unwrap();
    assert!(cron_next > 1_700_000_000_000);
    assert!(cron_occ.starts_with("cron:"));
    assert!(advance_after_fire(&TriggerRecurrence::OneShot, 100).is_none());
    assert!(advance_after_fire(&TriggerRecurrence::StateGated, 100).is_none());

    let mut within_window = DerivedTrigger {
        owner: owner.clone(),
        trigger_kind: "alarm.ring".to_owned(),
        slot_key: "main".to_owned(),
        recurrence: interval.clone(),
        missed_policy: MissedFirePolicy::FireIfMissed {
            max_window_ms: Some(300_000),
        },
        locality: ExecutionLocality::ServerOnly,
        fire_at_ms: Some(1_000_000),
        occurrence_key: Some("interval:1000000".to_owned()),
        dependencies: Vec::new(),
        notification: None,
        metadata: None,
        spec_hash: String::new(),
    };
    within_window.recompute_spec_hash();
    let proj_within = DocumentTriggerProjection {
        owners: vec![owner],
        triggers: vec![within_window.clone()],
    };
    let plan_within = reconcile_triggers(&[], &[], &proj_within, 1_200_000, true);
    assert_eq!(
        plan_within.upsert_triggers[0].last_fired_occurrence_key,
        None
    );
    assert_eq!(
        plan_within.upsert_triggers[0].trigger.fire_at_ms,
        Some(1_000_000)
    );

    let plan_expired = reconcile_triggers(&[], &[], &proj_within, 2_000_000, true);
    assert!(plan_expired.upsert_triggers[0].trigger.fire_at_ms.unwrap() > 2_000_000);
    assert_eq!(
        plan_expired.upsert_triggers[0].last_fired_occurrence_key,
        None
    );

    let mut fire_at = Some(1_000_000_i64);
    let mut occ = Some("interval:1000000".to_owned());
    let mut last_fired = None;
    let changed = apply_missed_policy_on_restore(
        &interval,
        MissedFirePolicy::SkipToNextFuture,
        &mut fire_at,
        &mut occ,
        &mut last_fired,
        2_000_000,
    );
    assert!(changed);
    assert!(fire_at.unwrap() > 2_000_000);
    assert_eq!(last_fired, None);
}

#[test]
fn legacy_trigger_variants_deserialize_to_generic_block_trigger() {
    let poll_dl: Trigger = serde_json::from_value(json!({
        "kind": "poll_deadline",
        "handle": "v_poll",
        "block": "poll-1"
    }))
    .unwrap();
    assert!(matches!(
        poll_dl,
        Trigger::BlockTrigger {
            ref handle,
            ref block,
            ref trigger_kind,
            ..
        } if handle == "v_poll" && block == "poll-1" && trigger_kind == "poll.deadline"
    ));
    assert!(!poll_dl.runs_on_device());

    let recurring_due: Trigger = serde_json::from_value(json!({
        "kind": "recurring_due",
        "handle": "v_rec",
        "block": "rec-1"
    }))
    .unwrap();
    assert!(matches!(
        recurring_due,
        Trigger::BlockTrigger {
            ref trigger_kind,
            ..
        } if trigger_kind == "recurring.task_due"
    ));
    assert!(!recurring_due.runs_on_device());

    let vote_added: Trigger = serde_json::from_value(json!({
        "kind": "block_event",
        "handle": "v_poll",
        "event": "vote_added"
    }))
    .unwrap();
    assert!(matches!(
        vote_added,
        Trigger::BlockTrigger {
            ref trigger_kind,
            ..
        } if trigger_kind == "poll.vote_added"
    ));
    assert!(vote_added.runs_on_device());
}

#[test]
fn unified_trigger_catalog_includes_blocks_and_wasm_plugins() {
    let plugin_catalog = PluginCatalog {
        plugins: vec![CatalogPlugin {
            id: "inst-1".to_owned(),
            name: "Healthcheck".to_owned(),
            summary: "Monitors endpoints".to_owned(),
            functions: Vec::new(),
            triggers: vec![PluginTrigger {
                name: "site_down".to_owned(),
                wit_name: "site-down".to_owned(),
                about: "Fires when a monitored URL fails".to_owned(),
                params: vec![PluginParam {
                    name: "url".to_owned(),
                    ty: Type::Url,
                    about: "Target URL".to_owned(),
                }],
                payload: Type::Record {
                    fields: BTreeMap::from([("status".to_owned(), Type::Integer)]),
                },
                fields: BTreeMap::from([("status".to_owned(), "HTTP status".to_owned())]),
            }],
        }],
    };
    let catalog =
        TriggerCatalog::from_parts(TriggerRegistry::global().catalog().clone(), &plugin_catalog);
    assert!(catalog.blocks.iter().any(|b| b.block_type == "poll"));
    assert!(catalog.blocks.iter().any(|b| b.block_type == "recurring"));
    assert!(catalog.blocks.iter().any(|b| b.block_type == "comments"));
    assert_eq!(catalog.plugins.len(), 1);
    let plugin_source = &catalog.plugins[0];
    assert_eq!(plugin_source.installation_id, "inst-1");
    assert_eq!(plugin_source.triggers.len(), 1);
    let trig = &plugin_source.triggers[0];
    assert_eq!(trig.id, "plugin.inst-1.site_down");
    assert_eq!(trig.locality, ExecutionLocality::ServerOnly);
    assert!(trig.supports_plugin_calls);
    assert_eq!(trig.config_params.len(), 1);
    assert_eq!(trig.config_params[0].name, "url");
}

#[test]
fn recurring_due_notification_spec_retained_for_writer_pool_when_writers_unknown() {
    use crate::RECURRING_TASK_DUE_KIND;

    let mut doc = DocumentTriggerView::default();
    let rec_id = "rec-container-1".to_owned();
    let all_editors_id = "task-all-editors".to_owned();
    let exclude_pool_id = "task-exclude-pool".to_owned();
    let alice = "0190a000-0000-7000-8000-000000000001".to_owned();
    let bob = "0190a000-0000-7000-8000-000000000002".to_owned();

    doc.blocks.insert(
        rec_id.clone(),
        BlockRecord {
            id: rec_id.clone(),
            block_type: "recurring".to_owned(),
            parent_id: None,
            data: Map::new(),
            fields: BTreeMap::new(),
        },
    );
    doc.children.insert(
        rec_id.clone(),
        vec![all_editors_id.clone(), exclude_pool_id.clone()],
    );
    let make_task_fields = |title: &str, rotation_mode: &str, pool_mode: &str, assignees: Value| {
        BTreeMap::from([
            ("title".to_owned(), json!(title)),
            ("schedule".to_owned(), json!({ "every_minutes": 60 })),
            ("scheduleMode".to_owned(), json!("fixed")),
            ("rotationMode".to_owned(), json!(rotation_mode)),
            ("poolMode".to_owned(), json!(pool_mode)),
            ("assignees".to_owned(), assignees),
            ("createdAt".to_owned(), json!("2026-12-17T08:00:00Z")),
        ])
    };
    doc.blocks.insert(
        all_editors_id.clone(),
        BlockRecord {
            id: all_editors_id.clone(),
            block_type: "recurring_task".to_owned(),
            parent_id: Some(rec_id.clone()),
            data: Map::new(),
            fields: make_task_fields("Water plants", "rotate", "include", json!([])),
        },
    );
    doc.blocks.insert(
        exclude_pool_id.clone(),
        BlockRecord {
            id: exclude_pool_id.clone(),
            block_type: "recurring_task".to_owned(),
            parent_id: Some(rec_id),
            data: Map::new(),
            fields: make_task_fields("Check mail", "random", "exclude", json!([alice])),
        },
    );

    let registry = TriggerRegistry::global();
    let unknown_writers = registry.derive_document_triggers(
        &doc,
        &TriggerDerivationContext {
            now_ms: 0,
            document_id: None,
            writers: None,
            group_members: None,
            external_properties: None,
        },
    );
    assert_eq!(unknown_writers.triggers.len(), 2);
    for trigger in &unknown_writers.triggers {
        assert_eq!(trigger.trigger_kind, RECURRING_TASK_DUE_KIND);
        let spec = trigger
            .notification
            .as_ref()
            .expect("writer-pool recurring trigger should retain notification spec");
        assert!(spec.recipient_user_ids.is_empty());
        assert_eq!(spec.title, crate::RECURRING_REMINDER_TITLE);
        assert!(spec.body.ends_with(" task is due"));
    }
    assert_eq!(
        crate::format_recurring_due_body("Cleaning"),
        "Cleaning task is due"
    );
    assert_eq!(
        crate::format_recurring_due_body("Legacy task"),
        "Legacy task is due"
    );
    assert_eq!(
        crate::format_recurring_due_body(""),
        "Recurring task is due"
    );

    let empty_writers: [String; 0] = [];
    let no_writers = registry.derive_document_triggers(
        &doc,
        &TriggerDerivationContext {
            now_ms: 0,
            document_id: None,
            writers: Some(&empty_writers),
            group_members: None,
            external_properties: None,
        },
    );
    assert_eq!(no_writers.triggers.len(), 2);
    assert!(
        no_writers
            .triggers
            .iter()
            .all(|trigger| trigger.notification.is_none())
    );

    let live_writers = [alice.clone(), bob.clone()];
    let resolved = registry.derive_document_triggers(
        &doc,
        &TriggerDerivationContext {
            now_ms: 0,
            document_id: None,
            writers: Some(&live_writers),
            group_members: None,
            external_properties: None,
        },
    );
    let all_editors_spec = resolved
        .triggers
        .iter()
        .find(|trigger| trigger.owner.id == all_editors_id)
        .and_then(|trigger| trigger.notification.as_ref())
        .unwrap();
    assert_eq!(all_editors_spec.recipient_user_ids, vec![alice]);
    let exclude_spec = resolved
        .triggers
        .iter()
        .find(|trigger| trigger.owner.id == exclude_pool_id)
        .and_then(|trigger| trigger.notification.as_ref())
        .unwrap();
    assert_eq!(exclude_spec.recipient_user_ids, vec![bob]);
}

#[test]
fn indexed_recurring_metadata_matches_full_evaluation() {
    use crate::recurring::{
        RecurringTaskIndexMetadata, evaluate_indexed_recurring_task_with_groups,
        evaluate_recurring_task_with_groups, parse_recurring_task_block,
    };

    let alice = "0190a000-0000-7000-8000-0000000000a1".to_owned();
    let bob = "0190a000-0000-7000-8000-0000000000b2".to_owned();
    let carol = "0190a000-0000-7000-8000-0000000000c3".to_owned();
    let writers = vec![alice.clone(), bob.clone(), carol.clone()];

    let cases = vec![
        (
            json!({
                "id": "t-unassigned",
                "type": "recurring_task",
                "title": "Water plants",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "assignees": [],
                "createdAt": "2026-12-16T08:00:00.000Z"
            }),
            vec![],
        ),
        (
            json!({
                "id": "t-rotate-out-of-order",
                "type": "recurring_task",
                "title": "Take out trash",
                "schedule": { "every_minutes": 1440 },
                "scheduleMode": "after_completion",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [alice, bob, carol],
                "rotateAfter": 2,
                "createdAt": "2026-12-15T08:00:00.000Z"
            }),
            vec![
                json!({
                    "id": "c-1",
                    "type": "recurring_completion",
                    "count": 1,
                    "completedBy": bob,
                    "completedAt": "2026-12-16T08:00:00.000Z"
                }),
                json!({
                    "id": "c-2",
                    "type": "recurring_completion",
                    "count": 2,
                    "completedBy": alice,
                    "completedAt": "2026-12-16T09:00:00.000Z"
                }),
            ],
        ),
        (
            json!({
                "id": "t-exclude-random",
                "type": "recurring_task",
                "title": "Clean kitchen",
                "schedule": { "every_minutes": 120 },
                "scheduleMode": "fixed",
                "rotationMode": "random",
                "poolMode": "exclude",
                "assignees": [alice],
                "rotationSeed": 42,
                "createdAt": "2026-12-16T08:00:00.000Z"
            }),
            vec![],
        ),
        (
            json!({
                "id": "t-after-completion-initial",
                "type": "recurring_task",
                "title": "Replace filter",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "after_completion",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [],
                "createdAt": "2026-12-16T08:00:00.000Z"
            }),
            vec![],
        ),
        (
            json!({
                "id": "t-custom-next-due",
                "type": "recurring_task",
                "title": "Change bedding",
                "schedule": { "every_minutes": 20_160 },
                "scheduleMode": "after_completion",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [alice, bob],
                "createdAt": "2026-12-16T08:00:00.000Z",
                "nextDueAt": "2026-12-16T09:00:00.000Z",
                "nextDueCount": 1
            }),
            vec![],
        ),
        (
            json!({
                "id": "t-custom-next-assignee",
                "type": "recurring_task",
                "title": "Clean cat bowl",
                "schedule": { "every_minutes": 1440 },
                "scheduleMode": "after_completion",
                "rotationMode": "rotate",
                "poolMode": "include",
                "assignees": [alice, bob, carol],
                "rotateAfter": 1,
                "createdAt": "2026-12-16T08:00:00.000Z",
                "nextAssignee": carol,
                "nextAssigneeCount": 2
            }),
            vec![json!({
                "id": "c-next-assignee-1",
                "type": "recurring_completion",
                "count": 1,
                "completedBy": alice,
                "completedAt": "2026-12-16T08:15:00.000Z"
            })],
        ),
        (
            json!({
                "id": "t-group-admin-shared",
                "type": "recurring_task",
                "title": "Audit access",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "unassigned",
                "poolMode": "include",
                "assignees": [],
                "assigneeGroups": ["admin"],
                "createdAt": "2026-12-16T08:00:00.000Z"
            }),
            vec![],
        ),
        (
            json!({
                "id": "t-group-exclude-admin",
                "type": "recurring_task",
                "title": "Take out bins",
                "schedule": { "every_minutes": 60 },
                "scheduleMode": "fixed",
                "rotationMode": "rotate",
                "poolMode": "exclude",
                "assignees": [],
                "assigneeGroups": ["admin"],
                "createdAt": "2026-12-16T08:00:00.000Z"
            }),
            vec![],
        ),
    ];

    let mut group_members = BTreeMap::new();
    group_members.insert("admin".to_owned(), vec![alice.clone()]);
    group_members.insert("member".to_owned(), vec![alice, bob, carol]);

    let probe_times = [
        chrono::DateTime::parse_from_rfc3339("2026-12-16T08:30:00Z")
            .unwrap()
            .timestamp_millis(),
        chrono::DateTime::parse_from_rfc3339("2026-12-16T09:00:30Z")
            .unwrap()
            .timestamp_millis(),
        chrono::DateTime::parse_from_rfc3339("2026-12-17T12:00:00Z")
            .unwrap()
            .timestamp_millis(),
    ];

    for (task_json, completions) in cases {
        let task = parse_recurring_task_block(&task_json, "rec-parent", &completions).unwrap();
        let derived_eval = evaluate_recurring_task_with_groups(&task, 0, None, None);
        let fire_at_ms = derived_eval.trigger_due_at_ms.unwrap();
        let meta = RecurringTaskIndexMetadata::from_task(&task, &derived_eval);
        let roundtrip: RecurringTaskIndexMetadata =
            serde_json::from_value(serde_json::to_value(&meta).unwrap()).unwrap();
        for now_ms in probe_times {
            let direct = evaluate_recurring_task_with_groups(
                &task,
                now_ms,
                Some(&writers),
                Some(&group_members),
            );
            let indexed = evaluate_indexed_recurring_task_with_groups(
                &task.id,
                &task.block_id,
                fire_at_ms,
                &roundtrip,
                now_ms,
                Some(&writers),
                Some(&group_members),
            );
            assert_eq!(indexed.title, direct.title);
            assert_eq!(indexed.status, direct.status);
            assert_eq!(indexed.assignee, direct.assignee);
            assert_eq!(indexed.next_assignee, direct.next_assignee);
            assert_eq!(indexed.turn_index, direct.turn_index);
            assert_eq!(indexed.turn_total, direct.turn_total);
            assert_eq!(indexed.eligible_assignees, direct.eligible_assignees);
            assert_eq!(indexed.ineligible_assignees, direct.ineligible_assignees);
            assert_eq!(indexed.assignee_groups, direct.assignee_groups);
            assert_eq!(indexed.schedule_summary, direct.schedule_summary);
            assert_eq!(indexed.due_at_ms, direct.due_at_ms);
            assert_eq!(indexed.due_at, direct.due_at);
            assert_eq!(indexed.trigger_due_at_ms, direct.trigger_due_at_ms);
            assert_eq!(indexed.completed_count, direct.completed_count);
            assert_eq!(indexed.next_count, direct.next_count);
        }
    }
}
