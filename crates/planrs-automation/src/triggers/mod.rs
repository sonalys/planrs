pub mod descriptor;
pub mod providers;
pub mod reconcile;
pub mod registry;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use descriptor::{
    BlockTriggerCatalog, BlockTriggerDescriptor, PluginTriggerSourceDescriptor, SubscriptionScope,
    TriggerCatalog, TriggerConfigParam, TriggerKindDescriptor,
};
pub use providers::RECURRING_TASK_DUE_KIND;
pub use reconcile::{
    DependencyRefreshResult, ExistingTriggerState, ReconciledTriggerWrite, TriggerReconcilePlan,
    advance_after_fire, apply_missed_policy_on_restore, reconcile_dependency_refresh,
    reconcile_triggers,
};
pub use registry::{TriggerProvider, TriggerRegistry};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerOwnerKind {
    Block,
    Property,
    Automation,
    Plugin,
}

impl TriggerOwnerKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Block => "block",
            Self::Property => "property",
            Self::Automation => "automation",
            Self::Plugin => "plugin",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "block" => Some(Self::Block),
            "property" => Some(Self::Property),
            "automation" => Some(Self::Automation),
            "plugin" => Some(Self::Plugin),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct TriggerOwner {
    pub kind: TriggerOwnerKind,
    pub id: String,
    pub owner_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_block_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct TriggerKey {
    pub owner_kind: TriggerOwnerKind,
    pub owner_id: String,
    pub trigger_kind: String,
    #[serde(default)]
    pub slot_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerMode {
    Scheduled,
    Event,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TriggerRecurrence {
    OneShot,
    Interval { every_minutes: u32, anchor_ms: i64 },
    Cron { expr: String, time_zone: String },
    StateGated,
}

impl TriggerRecurrence {
    #[must_use]
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::OneShot => "one_shot",
            Self::Interval { .. } => "interval",
            Self::Cron { .. } => "cron",
            Self::StateGated => "state_gated",
        }
    }

    #[must_use]
    pub fn from_parts(kind: &str, json: Option<&Value>) -> Self {
        if let Some(value) = json
            && let Ok(parsed) = serde_json::from_value::<Self>(value.clone())
        {
            return parsed;
        }
        match kind {
            "state_gated" => Self::StateGated,
            "interval" => {
                let every_minutes = json
                    .and_then(|v| v.get("every_minutes"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .unwrap_or(60);
                let anchor_ms = json
                    .and_then(|v| v.get("anchor_ms"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                Self::Interval {
                    every_minutes,
                    anchor_ms,
                }
            }
            "cron" => {
                let expr = json
                    .and_then(|v| v.get("expr"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let time_zone = json
                    .and_then(|v| v.get("time_zone"))
                    .and_then(Value::as_str)
                    .unwrap_or("UTC")
                    .to_owned();
                Self::Cron { expr, time_zone }
            }
            _ => Self::OneShot,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MissedFirePolicy {
    SuppressPastOnLearn,
    FireIfMissed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_window_ms: Option<i64>,
    },
    SkipToNextFuture,
}

impl MissedFirePolicy {
    #[must_use]
    pub const fn kind_str(self) -> &'static str {
        match self {
            Self::SuppressPastOnLearn => "suppress_past_on_learn",
            Self::FireIfMissed { .. } => "fire_if_missed",
            Self::SkipToNextFuture => "skip_to_next_future",
        }
    }

    #[must_use]
    pub const fn window_ms(self) -> Option<i64> {
        match self {
            Self::FireIfMissed { max_window_ms } => max_window_ms,
            Self::SuppressPastOnLearn | Self::SkipToNextFuture => None,
        }
    }

    #[must_use]
    pub fn from_parts(kind: &str, window_ms: Option<i64>) -> Self {
        match kind {
            "fire_if_missed" => Self::FireIfMissed {
                max_window_ms: window_ms,
            },
            "skip_to_next_future" => Self::SkipToNextFuture,
            _ => Self::SuppressPastOnLearn,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum ExecutionLocality {
    #[serde(rename = "server_only")]
    ServerOnly,
    #[serde(rename = "device_event")]
    DeviceEvent,
}

impl ExecutionLocality {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ServerOnly => "server_only",
            Self::DeviceEvent => "device_event",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "server_only" | "any" => Some(Self::ServerOnly),
            "device_event" => Some(Self::DeviceEvent),
            _ => None,
        }
    }

    #[must_use]
    pub const fn runs_on_device(self) -> bool {
        matches!(self, Self::DeviceEvent)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TriggerDependency {
    DocumentProperty {
        document_id: String,
        property: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerNotificationSpec {
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recipient_user_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DerivedTrigger {
    pub owner: TriggerOwner,
    pub trigger_kind: String,
    #[serde(default)]
    pub slot_key: String,
    pub recurrence: TriggerRecurrence,
    pub missed_policy: MissedFirePolicy,
    pub locality: ExecutionLocality,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fire_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurrence_key: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dependencies: Vec<TriggerDependency>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification: Option<TriggerNotificationSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub spec_hash: String,
}

impl DerivedTrigger {
    #[must_use]
    pub fn key(&self) -> TriggerKey {
        TriggerKey {
            owner_kind: self.owner.kind,
            owner_id: self.owner.id.clone(),
            trigger_kind: self.trigger_kind.clone(),
            slot_key: self.slot_key.clone(),
        }
    }

    pub fn recompute_spec_hash(&mut self) {
        self.spec_hash = compute_spec_hash(
            &self.owner,
            &self.trigger_kind,
            &self.slot_key,
            &self.recurrence,
            self.missed_policy,
            self.locality,
            self.fire_at_ms,
            self.occurrence_key.as_deref(),
            &self.dependencies,
            self.notification.as_ref(),
            self.metadata.as_ref(),
        );
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "hashes the complete canonical trigger specification deterministically"
)]
#[must_use]
pub fn compute_spec_hash(
    owner: &TriggerOwner,
    trigger_kind: &str,
    slot_key: &str,
    recurrence: &TriggerRecurrence,
    missed_policy: MissedFirePolicy,
    locality: ExecutionLocality,
    fire_at_ms: Option<i64>,
    occurrence_key: Option<&str>,
    dependencies: &[TriggerDependency],
    notification: Option<&TriggerNotificationSpec>,
    metadata: Option<&Value>,
) -> String {
    let canonical = serde_json::json!({
        "owner": owner,
        "trigger_kind": trigger_kind,
        "slot_key": slot_key,
        "recurrence": recurrence,
        "missed_policy": missed_policy,
        "locality": locality,
        "fire_at_ms": fire_at_ms,
        "occurrence_key": occurrence_key,
        "dependencies": dependencies,
        "notification": notification,
        "metadata": metadata,
    });
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let mut hash: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    for byte in bytes {
        hash ^= u128::from(byte);
        hash = hash.wrapping_mul(0x0000_0000_0100_0000_0000_0000_0000_013b);
    }
    format!("{hash:032x}")
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentTriggerProjection {
    pub owners: Vec<TriggerOwner>,
    pub triggers: Vec<DerivedTrigger>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FiredTriggerPayload {
    pub trigger_kind: String,
    pub owner_kind: TriggerOwnerKind,
    pub owner_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_block_id: Option<String>,
    #[serde(default)]
    pub slot_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurrence_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fired_at_ms: Option<i64>,
    pub payload: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification: Option<TriggerNotificationSpec>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerMatchScope {
    Exact,
    Children,
}

impl TriggerMatchScope {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Children => "children",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "exact" => Some(Self::Exact),
            "children" => Some(Self::Children),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct AutomationTriggerSubscription {
    pub target_owner_kind: TriggerOwnerKind,
    pub target_owner_id: String,
    pub trigger_kind: String,
    pub match_scope: TriggerMatchScope,
    #[serde(default = "default_inputs_json")]
    pub inputs_json: String,
}

fn default_inputs_json() -> String {
    "{}".to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockRecord {
    pub id: String,
    pub block_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub data: Map<String, Value>,
    #[serde(default)]
    pub fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DocumentTriggerView {
    pub page_id: Option<String>,
    pub blocks: BTreeMap<String, BlockRecord>,
    pub children: BTreeMap<String, Vec<String>>,
    pub properties: Map<String, Value>,
}

impl DocumentTriggerView {
    #[must_use]
    pub fn block(&self, id: &str) -> Option<&BlockRecord> {
        self.blocks.get(id)
    }

    #[must_use]
    pub fn children_of(&self, parent_id: &str) -> Vec<&BlockRecord> {
        self.children.get(parent_id).map_or_else(Vec::new, |ids| {
            ids.iter().filter_map(|id| self.blocks.get(id)).collect()
        })
    }

    #[must_use]
    pub fn child_blocks_of_type(&self, parent_id: &str, block_type: &str) -> Vec<&BlockRecord> {
        self.children_of(parent_id)
            .into_iter()
            .filter(|block| block.block_type == block_type)
            .collect()
    }

    #[must_use]
    pub fn is_same_document(&self, document_id: &str, ctx_document_id: Option<&str>) -> bool {
        let current = ctx_document_id.or(self.page_id.as_deref());
        current.is_some_and(|page| !page.is_empty() && page.eq_ignore_ascii_case(document_id))
    }

    #[must_use]
    pub fn properties_for<'a>(
        &'a self,
        document_id: &str,
        ctx_document_id: Option<&str>,
        external: Option<&'a BTreeMap<String, Map<String, Value>>>,
    ) -> Option<&'a Map<String, Value>> {
        if self.is_same_document(document_id, ctx_document_id) {
            return Some(&self.properties);
        }
        external.and_then(|map| {
            map.get(document_id).or_else(|| {
                let lower = document_id.to_ascii_lowercase();
                map.get(&lower)
            })
        })
    }
}

#[derive(Default)]
pub struct TriggerDerivationContext<'a> {
    pub now_ms: i64,
    pub document_id: Option<&'a str>,
    pub writers: Option<&'a [String]>,
    pub group_members: Option<&'a BTreeMap<String, Vec<String>>>,
    pub external_properties: Option<&'a BTreeMap<String, Map<String, Value>>>,
}

#[derive(Default)]
pub struct TriggerFireContext<'a> {
    pub now_ms: i64,
    pub document_id: Option<&'a str>,
    pub writers: Option<&'a [String]>,
    pub group_members: Option<&'a BTreeMap<String, Vec<String>>>,
    pub external_properties: Option<&'a BTreeMap<String, Map<String, Value>>>,
    pub expected_occurrence_key: Option<&'a str>,
}

#[derive(Default)]
pub struct TriggerEventContext<'a> {
    pub now_ms: i64,
    pub document_id: Option<&'a str>,
    pub writers: Option<&'a [String]>,
}
