//! CRDT-projected automation trace ledger (`DR-0096`, `FR-AUTO-284`–`FR-AUTO-288`,
//! `NFR-AUTO-003`–`NFR-AUTO-004`).
//!
//! Each run is stored under `map:automation-traces` as one plain `yrs::Any`
//! object keyed by `<automation_id>|<run_id>` (`UUIDv7` from `started_at` epoch
//! ms + random bytes), ensuring concurrent offline client and server runs merge
//! cleanly without LWW clobbering. Writers prune older entries beyond
//! [`MAX_TRACES_PER_AUTOMATION`] (10) per automation, and readers project a
//! deterministic newest-first ledger and `last_run_at`/`last_run_errored`
//! status from `traces[0]`.

use std::collections::BTreeMap;

use planrs_automation::{
    AutomationTrace, AutomationTraceSummary, MAX_TRACE_NODE_ID_BYTES, MAX_TRACES_PER_AUTOMATION,
    TRACE_SCHEMA_VERSION, normalize_trace,
};
use yrs::{Map, Transact, TransactionMut};

use crate::{CrdtDocument, CrdtError, any_to_json, check_js_integers, json_to_any};

/// Dedicated Yrs map root storing automation execution traces (`DR-0096`,
/// `FR-AUTO-284`), valid under DR-0058 (`map:` prefix, plain `yrs::Any`
/// values only, JS-safe integers).
pub const AUTOMATION_TRACES_ROOT: &str = "map:automation-traces";

/// Builds the flat map key `<automation_id>|<run_id>`.
fn trace_key(automation_id: &str, run_id: &str) -> String {
    format!("{automation_id}|{run_id}")
}

/// Splits a trace key into `(automation_id, run_id)` using the trailing `|`.
fn split_trace_key(key: &str) -> Option<(&str, &str)> {
    let (automation_id, run_id) = key.rsplit_once('|')?;
    if automation_id.is_empty() || run_id.is_empty() {
        return None;
    }
    Some((automation_id, run_id))
}

/// Generates a `UUIDv7` `run_id` from `started_at` epoch milliseconds and random
/// bytes (`DR-0096`), safe on both native and `wasm32`.
pub fn generate_trace_run_id(started_at_ms: i64) -> Result<String, CrdtError> {
    let millis = u64::try_from(started_at_ms.max(0)).unwrap_or(0);
    let mut rand_bytes = [0u8; 10];
    getrandom::getrandom(&mut rand_bytes).map_err(|_| {
        CrdtError::InvalidAutomation("could not allocate an automation trace id".to_owned())
    })?;
    Ok(
        uuid::Builder::from_unix_timestamp_millis(millis, &rand_bytes)
            .into_uuid()
            .to_string(),
    )
}

/// Tolerantly decodes one `yrs::Out` entry from `map:automation-traces`
/// (`DR-0067`): malformed or unknown-version entries return `None`.
fn decode_trace_entry(key: &str, value: yrs::Out) -> Option<AutomationTrace> {
    let (key_auto, key_run) = split_trace_key(key)?;
    let yrs::Out::Any(any) = value else {
        return None;
    };
    let json = any_to_json(any).ok()?;
    let trace: AutomationTrace = serde_json::from_value(json).ok()?;
    if trace.v != TRACE_SCHEMA_VERSION || trace.automation_id != key_auto || trace.run_id != key_run
    {
        return None;
    }
    Some(trace)
}

/// A validated, normalized, and JS-safe-checked automation trace ready for
/// infallible insertion into `map:automation-traces`.
pub struct PreparedAutomationTrace {
    automation_id: String,
    run_id: String,
    any: yrs::Any,
}

impl CrdtDocument {
    /// Validates and normalizes `trace` for `automation_id` without mutating
    /// any document (`NFR-AUTO-003`). Callers performing atomic writes + trace
    /// recording can prepare first so validation errors never leave half-applied
    /// document mutations.
    pub fn prepare_automation_trace(
        automation_id: &str,
        trace: &AutomationTrace,
    ) -> Result<PreparedAutomationTrace, CrdtError> {
        let automation_id = automation_id.trim();
        if automation_id.is_empty() {
            return Err(CrdtError::EmptyName("automation id"));
        }
        if automation_id.contains('\0')
            || automation_id.contains('|')
            || automation_id.len() > MAX_TRACE_NODE_ID_BYTES
        {
            return Err(CrdtError::InvalidAutomation(
                "automation id is invalid for trace storage".to_owned(),
            ));
        }
        let mut normalized = trace.clone();
        automation_id.clone_into(&mut normalized.automation_id);
        if normalized.run_id.trim().is_empty()
            || normalized.run_id != normalized.run_id.trim()
            || normalized.run_id.contains('|')
            || normalized.run_id.contains('\0')
            || normalized.run_id.len() > MAX_TRACE_NODE_ID_BYTES
        {
            normalized.run_id = generate_trace_run_id(normalized.started_at)?;
        }
        normalize_trace(&mut normalized);

        let json = serde_json::to_value(&normalized)
            .map_err(|error| CrdtError::Serialization(error.to_string()))?;
        let any = json_to_any(&json)?;
        check_js_integers(&any, "automation trace")?;

        Ok(PreparedAutomationTrace {
            automation_id: automation_id.to_owned(),
            run_id: normalized.run_id,
            any,
        })
    }

    /// Inserts a previously validated [`PreparedAutomationTrace`] into
    /// `map:automation-traces` and prunes older runs beyond
    /// [`MAX_TRACES_PER_AUTOMATION`] (10) in one transaction.
    pub fn record_prepared_automation_trace(
        &mut self,
        prepared: PreparedAutomationTrace,
    ) -> String {
        let key = trace_key(&prepared.automation_id, &prepared.run_id);
        let mut txn = self.doc.transact_mut();
        self.automation_traces
            .insert(&mut txn, key.as_str(), prepared.any);

        // Collect all live keys belonging to `automation_id` and prune beyond 10.
        let mut entries: Vec<(String, i64, String)> = self
            .automation_traces
            .iter(&txn)
            .filter_map(|(k, v)| {
                let (k_auto, k_run) = split_trace_key(k)?;
                if k_auto != prepared.automation_id {
                    return None;
                }
                let sort_key = decode_trace_entry(k, v)
                    .map_or((i64::MIN, String::new()), |t| (t.started_at, t.run_id));
                Some((k.to_owned(), sort_key.0, sort_key.1.max(k_run.to_owned())))
            })
            .collect();
        if entries.len() > MAX_TRACES_PER_AUTOMATION {
            entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
            for (old_key, _, _) in entries.into_iter().skip(MAX_TRACES_PER_AUTOMATION) {
                self.automation_traces.remove(&mut txn, old_key.as_str());
            }
        }
        prepared.run_id
    }

    /// Records one execution `trace` for `automation_id` into
    /// `map:automation-traces` and prunes older runs for that automation beyond
    /// [`MAX_TRACES_PER_AUTOMATION`] (10) in one transaction (`FR-AUTO-284`,
    /// `FR-AUTO-286`, `FR-AUTO-287`, `NFR-AUTO-003`).
    ///
    /// Enforces all schema and size budgets (`normalize_trace`, JS-safe
    /// integers) before writing. Does not touch `tracked`, `local_changes`,
    /// `structure_changed`, `properties_changed`, or `automations_changed`
    /// (`NFR-AUTO-004`). Returns the stored `run_id`.
    pub fn record_automation_trace(
        &mut self,
        automation_id: &str,
        trace: &AutomationTrace,
    ) -> Result<String, CrdtError> {
        let prepared = Self::prepare_automation_trace(automation_id, trace)?;
        Ok(self.record_prepared_automation_trace(prepared))
    }

    /// Removes every trace key belonging to `automation_id` inside an existing
    /// mutable transaction (`FR-AUTO-285`). Returns whether any key was removed.
    pub(crate) fn remove_automation_traces_in_txn(
        &self,
        txn: &mut TransactionMut<'_>,
        automation_id: &str,
    ) -> bool {
        let keys: Vec<String> = self
            .automation_traces
            .iter(txn)
            .filter_map(|(k, _)| {
                split_trace_key(k)
                    .filter(|(auto_id, _)| *auto_id == automation_id)
                    .map(|_| k.to_owned())
            })
            .collect();
        let removed_any = !keys.is_empty();
        for key in keys {
            self.automation_traces.remove(txn, key.as_str());
        }
        removed_any
    }

    /// Removes every trace key belonging to `automation_id` (`FR-AUTO-285`).
    pub fn remove_automation_traces(&mut self, automation_id: &str) -> bool {
        let mut txn = self.doc.transact_mut();
        self.remove_automation_traces_in_txn(&mut txn, automation_id)
    }

    /// Clears all entries in `map:automation-traces`, used when cloning a
    /// document so clones start with an empty trace ledger (`FR-AUTO-285`).
    /// Returns whether any trace entry was removed.
    pub fn clear_automation_traces(&mut self) -> bool {
        let mut txn = self.doc.transact_mut();
        let keys: Vec<String> = self
            .automation_traces
            .iter(&txn)
            .map(|(k, _)| k.to_owned())
            .collect();
        if keys.is_empty() {
            return false;
        }
        for key in keys {
            self.automation_traces.remove(&mut txn, key.as_str());
        }
        true
    }

    /// Projects the deterministic trace ledger per automation from
    /// `map:automation-traces` (`FR-AUTO-284`, `FR-AUTO-288`, `DR-0067`):
    /// ignores malformed entries, groups by `automation_id`, sorts each group
    /// by `(started_at DESC, run_id DESC)`, caps at 10 entries, and derives
    /// `last_run_at`, `last_run_errored`, `last_status`, and `last_error` from
    /// `traces[0]`.
    #[must_use]
    pub fn automation_traces(&self) -> BTreeMap<String, AutomationTraceSummary> {
        let txn = self.doc.transact();
        let mut grouped: BTreeMap<String, Vec<AutomationTrace>> = BTreeMap::new();
        for (key, value) in self.automation_traces.iter(&txn) {
            if let Some(trace) = decode_trace_entry(key, value) {
                grouped
                    .entry(trace.automation_id.clone())
                    .or_default()
                    .push(trace);
            }
        }
        grouped
            .into_iter()
            .map(|(automation_id, traces)| {
                let summary = AutomationTraceSummary::from_traces(automation_id.clone(), traces);
                (automation_id, summary)
            })
            .collect()
    }

    /// Projects the deterministic trace summary for one `automation_id`, or an
    /// empty summary if no valid traces exist yet (`FR-AUTO-284`, `FR-AUTO-288`).
    #[must_use]
    pub fn automation_trace_summary(&self, automation_id: &str) -> AutomationTraceSummary {
        self.automation_traces()
            .remove(automation_id)
            .unwrap_or_else(|| AutomationTraceSummary {
                automation_id: automation_id.to_owned(),
                ..AutomationTraceSummary::default()
            })
    }
}
