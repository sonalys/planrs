use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::{
    DerivedTrigger, DocumentTriggerProjection, MissedFirePolicy, TriggerKey, TriggerOwner,
    TriggerOwnerKind, TriggerRecurrence,
};
use crate::schedule::{Schedule, next_occurrence};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExistingTriggerState {
    pub key: TriggerKey,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fire_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurrence_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fired_occurrence_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fired_at_ms: Option<i64>,
    pub spec_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconciledTriggerWrite {
    pub trigger: DerivedTrigger,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fired_occurrence_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fired_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerReconcilePlan {
    pub upsert_owners: Vec<TriggerOwner>,
    pub remove_owners: Vec<(TriggerOwnerKind, String)>,
    pub upsert_triggers: Vec<ReconciledTriggerWrite>,
    pub remove_triggers: Vec<TriggerKey>,
}

#[must_use]
pub fn advance_after_fire(
    recurrence: &TriggerRecurrence,
    fired_at_ms: i64,
) -> Option<(i64, String)> {
    match recurrence {
        TriggerRecurrence::OneShot | TriggerRecurrence::StateGated => None,
        TriggerRecurrence::Interval {
            every_minutes,
            anchor_ms,
        } => {
            let schedule = Schedule::every(*every_minutes);
            let next_ms = next_occurrence(&schedule, *anchor_ms, fired_at_ms).ok()??;
            Some((next_ms, format!("interval:{next_ms}")))
        }
        TriggerRecurrence::Cron { expr, time_zone } => {
            let schedule = Schedule {
                cron: Some(expr.clone()),
                time_zone: Some(time_zone.clone()),
                ..Schedule::default()
            };
            let next_ms = next_occurrence(&schedule, fired_at_ms, fired_at_ms).ok()??;
            Some((next_ms, format!("cron:{next_ms}")))
        }
    }
}

fn apply_past_policy(
    trigger: &mut DerivedTrigger,
    now_ms: i64,
    suppress_past: bool,
    was_unfired: bool,
) -> Option<String> {
    let fire_at_ms = trigger.fire_at_ms?;
    if fire_at_ms > now_ms {
        return None;
    }
    match trigger.missed_policy {
        MissedFirePolicy::SuppressPastOnLearn => {
            if suppress_past && !was_unfired {
                trigger.occurrence_key.clone()
            } else {
                None
            }
        }
        MissedFirePolicy::FireIfMissed { max_window_ms } => {
            let within_window =
                max_window_ms.is_none_or(|window| now_ms.saturating_sub(fire_at_ms) <= window);
            if within_window {
                None
            } else if let Some((next_ms, next_occ)) =
                advance_after_fire(&trigger.recurrence, now_ms)
            {
                trigger.fire_at_ms = Some(next_ms);
                trigger.occurrence_key = Some(next_occ);
                trigger.recompute_spec_hash();
                None
            } else {
                trigger.occurrence_key.clone()
            }
        }
        MissedFirePolicy::SkipToNextFuture => {
            if let Some((next_ms, next_occ)) = advance_after_fire(&trigger.recurrence, now_ms) {
                trigger.fire_at_ms = Some(next_ms);
                trigger.occurrence_key = Some(next_occ);
                trigger.recompute_spec_hash();
                None
            } else {
                trigger.occurrence_key.clone()
            }
        }
    }
}

pub fn apply_missed_policy_on_restore(
    recurrence: &TriggerRecurrence,
    missed_policy: MissedFirePolicy,
    fire_at_ms: &mut Option<i64>,
    occurrence_key: &mut Option<String>,
    last_fired_occurrence_key: &mut Option<String>,
    now_ms: i64,
) -> bool {
    let Some(current_fire_at) = *fire_at_ms else {
        return false;
    };
    if current_fire_at > now_ms {
        return false;
    }
    if occurrence_key.is_some() && *last_fired_occurrence_key == *occurrence_key {
        return false;
    }
    match missed_policy {
        MissedFirePolicy::SuppressPastOnLearn => {
            last_fired_occurrence_key.clone_from(occurrence_key);
            true
        }
        MissedFirePolicy::FireIfMissed { max_window_ms } => {
            let within_window =
                max_window_ms.is_none_or(|window| now_ms.saturating_sub(current_fire_at) <= window);
            if within_window {
                false
            } else if let Some((next_ms, next_occ)) = advance_after_fire(recurrence, now_ms) {
                *fire_at_ms = Some(next_ms);
                *occurrence_key = Some(next_occ);
                *last_fired_occurrence_key = None;
                true
            } else {
                last_fired_occurrence_key.clone_from(occurrence_key);
                true
            }
        }
        MissedFirePolicy::SkipToNextFuture => {
            if let Some((next_ms, next_occ)) = advance_after_fire(recurrence, now_ms) {
                *fire_at_ms = Some(next_ms);
                *occurrence_key = Some(next_occ);
                *last_fired_occurrence_key = None;
                true
            } else {
                last_fired_occurrence_key.clone_from(occurrence_key);
                true
            }
        }
    }
}

#[must_use]
pub fn reconcile_triggers(
    existing_owners: &[(TriggerOwnerKind, String)],
    existing_triggers: &[ExistingTriggerState],
    derived: &DocumentTriggerProjection,
    now_ms: i64,
    suppress_past_on_insert: bool,
) -> TriggerReconcilePlan {
    let existing_by_key: BTreeMap<&TriggerKey, &ExistingTriggerState> = existing_triggers
        .iter()
        .map(|state| (&state.key, state))
        .collect();
    let mut derived_owner_keys: BTreeSet<(TriggerOwnerKind, String)> = BTreeSet::new();
    let mut upsert_owners = Vec::new();
    for owner in &derived.owners {
        if derived_owner_keys.insert((owner.kind, owner.id.clone())) {
            upsert_owners.push(owner.clone());
        }
    }
    let mut derived_trigger_keys: BTreeSet<TriggerKey> = BTreeSet::new();
    let mut upsert_triggers = Vec::new();
    for item in &derived.triggers {
        let mut trigger = item.clone();
        let key = trigger.key();
        if !derived_trigger_keys.insert(key.clone()) {
            continue;
        }
        if derived_owner_keys.insert((trigger.owner.kind, trigger.owner.id.clone())) {
            upsert_owners.push(trigger.owner.clone());
        }
        if let Some(existing) = existing_by_key.get(&key) {
            if existing.occurrence_key == trigger.occurrence_key {
                if existing.spec_hash == trigger.spec_hash
                    && existing.fire_at_ms == trigger.fire_at_ms
                {
                    continue;
                }
                upsert_triggers.push(ReconciledTriggerWrite {
                    trigger,
                    last_fired_occurrence_key: existing.last_fired_occurrence_key.clone(),
                    last_fired_at_ms: existing.last_fired_at_ms,
                });
            } else {
                let was_unfired = existing.occurrence_key.is_some()
                    && existing.last_fired_occurrence_key != existing.occurrence_key;
                let suppressed = apply_past_policy(&mut trigger, now_ms, true, was_unfired);
                upsert_triggers.push(ReconciledTriggerWrite {
                    trigger,
                    last_fired_occurrence_key: suppressed,
                    last_fired_at_ms: existing.last_fired_at_ms,
                });
            }
        } else {
            let suppressed =
                apply_past_policy(&mut trigger, now_ms, suppress_past_on_insert, false);
            upsert_triggers.push(ReconciledTriggerWrite {
                trigger,
                last_fired_occurrence_key: suppressed,
                last_fired_at_ms: None,
            });
        }
    }

    let remove_owners: Vec<(TriggerOwnerKind, String)> = existing_owners
        .iter()
        .filter(|owner| !derived_owner_keys.contains(*owner))
        .cloned()
        .collect();
    let removed_owner_set: BTreeSet<&(TriggerOwnerKind, String)> = remove_owners.iter().collect();
    let remove_triggers: Vec<TriggerKey> = existing_triggers
        .iter()
        .filter(|state| {
            !derived_trigger_keys.contains(&state.key)
                && !removed_owner_set.contains(&(state.key.owner_kind, state.key.owner_id.clone()))
        })
        .map(|state| state.key.clone())
        .collect();

    TriggerReconcilePlan {
        upsert_owners,
        remove_owners,
        upsert_triggers,
        remove_triggers,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DependencyRefreshResult {
    pub fire_at_ms: Option<i64>,
    pub occurrence_key: Option<String>,
    pub last_fired_occurrence_key: Option<String>,
    pub changed: bool,
}

#[must_use]
#[allow(clippy::too_many_arguments)]
pub fn reconcile_dependency_refresh(
    recurrence: &TriggerRecurrence,
    missed_policy: MissedFirePolicy,
    old_fire_at_ms: Option<i64>,
    old_occurrence_key: Option<&str>,
    old_last_fired_occurrence_key: Option<&str>,
    resolved: Option<(i64, String)>,
    now_ms: i64,
) -> DependencyRefreshResult {
    let Some((mut next_fire_at_ms, mut next_occurrence_key)) = resolved else {
        let changed = old_fire_at_ms.is_some()
            || old_occurrence_key.is_some()
            || old_last_fired_occurrence_key.is_some();
        return DependencyRefreshResult {
            fire_at_ms: None,
            occurrence_key: None,
            last_fired_occurrence_key: None,
            changed,
        };
    };
    if old_fire_at_ms == Some(next_fire_at_ms)
        && old_occurrence_key == Some(next_occurrence_key.as_str())
    {
        return DependencyRefreshResult {
            fire_at_ms: old_fire_at_ms,
            occurrence_key: Some(next_occurrence_key),
            last_fired_occurrence_key: old_last_fired_occurrence_key.map(str::to_owned),
            changed: false,
        };
    }
    let was_unfired =
        old_occurrence_key.is_some() && old_last_fired_occurrence_key != old_occurrence_key;
    let last_fired = if next_fire_at_ms > now_ms {
        None
    } else {
        match missed_policy {
            MissedFirePolicy::SuppressPastOnLearn => {
                if was_unfired {
                    None
                } else {
                    Some(next_occurrence_key.clone())
                }
            }
            MissedFirePolicy::FireIfMissed { max_window_ms } => {
                let within_window = max_window_ms
                    .is_none_or(|window| now_ms.saturating_sub(next_fire_at_ms) <= window);
                if within_window {
                    None
                } else if let Some((adv_ms, adv_occ)) = advance_after_fire(recurrence, now_ms) {
                    next_fire_at_ms = adv_ms;
                    next_occurrence_key = adv_occ;
                    None
                } else {
                    Some(next_occurrence_key.clone())
                }
            }
            MissedFirePolicy::SkipToNextFuture => {
                if let Some((adv_ms, adv_occ)) = advance_after_fire(recurrence, now_ms) {
                    next_fire_at_ms = adv_ms;
                    next_occurrence_key = adv_occ;
                    None
                } else {
                    Some(next_occurrence_key.clone())
                }
            }
        }
    };
    DependencyRefreshResult {
        fire_at_ms: Some(next_fire_at_ms),
        occurrence_key: Some(next_occurrence_key),
        last_fired_occurrence_key: last_fired,
        changed: true,
    }
}
