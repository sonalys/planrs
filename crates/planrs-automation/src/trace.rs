//! Execution traces for document automations (`DR-0096`, `FR-AUTO-284`–`FR-AUTO-291`,
//! `NFR-AUTO-003`): versioned trace schema, deterministic bounded value truncation,
//! pure clock-injected trace collection, and per-automation summary projection.
//!
//! Pure and clock-free: callers inject a monotonic microsecond clock so native
//! server runs (`std::time::Instant`) and browser WASM runs (`performance.now()`)
//! share one tracing engine without panicking on `wasm32-unknown-unknown`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::model::Automation;
use crate::run::{Fired, Outcome};

/// Current JSON schema version of [`AutomationTrace`].
pub const TRACE_SCHEMA_VERSION: u32 = 1;

/// Maximum number of recent execution traces retained and projected per
/// automation (`FR-AUTO-284`, `DR-0096`).
pub const MAX_TRACES_PER_AUTOMATION: usize = 10;

/// Maximum number of traced steps recorded in a single run (`NFR-AUTO-003`).
pub const MAX_TRACE_STEPS: usize = 128;

/// Maximum nesting depth of a step's `input` or `output` preview (`NFR-AUTO-003`).
pub const MAX_TRACE_VALUE_DEPTH: usize = 4;

/// Maximum number of elements retained per array in a step preview (`NFR-AUTO-003`).
pub const MAX_TRACE_ARRAY_ITEMS: usize = 20;

/// Maximum number of entries retained per map/object in a step preview (`NFR-AUTO-003`).
pub const MAX_TRACE_MAP_KEYS: usize = 24;

/// Maximum UTF-8 byte length of any string inside a step preview (`NFR-AUTO-003`).
pub const MAX_TRACE_STRING_BYTES: usize = 512;

/// Maximum serialized JSON byte size of one [`AutomationTrace`] (`NFR-AUTO-003`).
pub const MAX_TRACE_BYTES: usize = 32 * 1024;

/// Maximum UTF-8 byte length of a trace or step error string.
pub const MAX_TRACE_ERROR_BYTES: usize = 2_048;

/// Maximum UTF-8 byte length of a step's human-readable label.
pub const MAX_TRACE_LABEL_BYTES: usize = 256;

/// Maximum UTF-8 byte length of a [`crate::TraceMeta`] `node_id`.
pub const MAX_TRACE_NODE_ID_BYTES: usize = 128;

/// Maximum UTF-8 byte length of a [`crate::TraceMeta`] `kind` hint.
pub const MAX_TRACE_KIND_BYTES: usize = 64;

/// Largest exact JavaScript IEEE-754 safe integer (`2^53 - 1`, `NFR-RELIABILITY-020`).
pub const MAX_JS_SAFE_INT: i64 = (1_i64 << 53) - 1;

/// Unsigned counterpart of [`MAX_JS_SAFE_INT`].
pub const MAX_JS_SAFE_UINT: u64 = (1_u64 << 53) - 1;

/// Where the traced execution ran (`FR-AUTO-286`, `FR-AUTO-287`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceOrigin {
    Client,
    Server,
}

/// What kind of trigger initiated the traced execution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceTriggerKind {
    Change,
    Schedule,
    Plugin,
    Formula,
    PollDeadline,
}

/// Terminal outcome of an execution trace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceStatus {
    Ran,
    Skipped,
    Failed,
}

/// Semantic block category of a [`TraceStep`] (`DR-0096`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceStepKind {
    Trigger,
    Read,
    Condition,
    LogicGate,
    Transform,
    PluginQuery,
    MapList,
    FilterList,
    Set,
    Append,
    Call,
    ForEach,
    Invoke,
    Write,
}

impl TraceStepKind {
    /// Parses an optional compiler `TraceMeta.kind` hint into a [`Self`].
    #[must_use]
    pub fn from_hint(hint: &str) -> Option<Self> {
        match hint {
            "trigger" => Some(Self::Trigger),
            "read" => Some(Self::Read),
            "condition" => Some(Self::Condition),
            "logic_gate" => Some(Self::LogicGate),
            "transform" => Some(Self::Transform),
            "plugin_query" => Some(Self::PluginQuery),
            "map_list" => Some(Self::MapList),
            "filter_list" => Some(Self::FilterList),
            "set" => Some(Self::Set),
            "append" => Some(Self::Append),
            "call" => Some(Self::Call),
            "for_each" => Some(Self::ForEach),
            "invoke" => Some(Self::Invoke),
            "write" => Some(Self::Write),
            _ => None,
        }
    }
}

/// Execution status of one [`TraceStep`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceStepStatus {
    Ok,
    Skipped,
    Error,
}

/// Taken branch annotation on conditional, logic-gate, or helper-invocation steps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceBranch {
    Then,
    Else,
    True,
    False,
    Ran,
    AlreadyRan,
}

/// One chronological step in an [`AutomationTrace`] timeline (`FR-AUTO-289`, `DR-0096`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceStep {
    pub index: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub kind: TraceStepKind,
    pub label: String,
    pub status: TraceStepStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<TraceBranch>,
    pub started_offset_us: u64,
    pub duration_us: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// One recorded automation execution trace (`v = 1`, `DR-0096`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationTrace {
    pub v: u32,
    pub run_id: String,
    pub automation_id: String,
    pub origin: TraceOrigin,
    pub trigger_kind: TraceTriggerKind,
    pub status: TraceStatus,
    pub started_at: i64,
    pub duration_us: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    #[serde(default)]
    pub steps: Vec<TraceStep>,
}

/// Deterministic CRDT projection for one automation's recent trace ledger
/// (`FR-AUTO-284`, `FR-AUTO-288`, `DR-0096`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AutomationTraceSummary {
    pub automation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<i64>,
    pub last_run_errored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<TraceStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub traces: Vec<AutomationTrace>,
}

impl AutomationTraceSummary {
    /// Builds the deterministic summary for `automation_id` from an unordered
    /// collection of traces: sorts by `(started_at DESC, run_id DESC)`,
    /// deduplicates by `run_id`, caps at [`MAX_TRACES_PER_AUTOMATION`], and
    /// projects `last_*` directly from `traces[0]`.
    #[must_use]
    pub fn from_traces(automation_id: String, mut traces: Vec<AutomationTrace>) -> Self {
        traces.sort_by(|a, b| {
            b.started_at
                .cmp(&a.started_at)
                .then_with(|| b.run_id.cmp(&a.run_id))
        });
        let mut seen = BTreeSet::new();
        traces.retain(|trace| seen.insert(trace.run_id.clone()));
        traces.truncate(MAX_TRACES_PER_AUTOMATION);
        let first = traces.first();
        Self {
            automation_id,
            last_run_at: first.map(|trace| trace.started_at),
            last_run_errored: first.is_some_and(|trace| trace.status == TraceStatus::Failed),
            last_status: first.map(|trace| trace.status),
            last_error: first.and_then(|trace| trace.error.clone()),
            traces,
        }
    }
}

/// Truncates `text` to at most `max_bytes` UTF-8 bytes without splitting a
/// character boundary, stripping NUL bytes and appending `…` when shortened.
#[must_use]
pub fn truncate_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    const ELLIPSIS: &str = "…";
    let cleaned: std::borrow::Cow<'_, str> = if text.contains('\0') {
        std::borrow::Cow::Owned(text.replace('\0', ""))
    } else {
        std::borrow::Cow::Borrowed(text)
    };
    if cleaned.len() <= max_bytes {
        return (cleaned.into_owned(), false);
    }
    if max_bytes < ELLIPSIS.len() {
        let mut end = max_bytes;
        while end > 0 && !cleaned.is_char_boundary(end) {
            end -= 1;
        }
        return (cleaned[..end].to_owned(), true);
    }
    let mut end = max_bytes - ELLIPSIS.len();
    while end > 0 && !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + ELLIPSIS.len());
    out.push_str(&cleaned[..end]);
    out.push_str(ELLIPSIS);
    (out, true)
}

/// Deterministically bounds a JSON value for trace storage (`NFR-AUTO-003`):
/// enforces maximum depth ([`MAX_TRACE_VALUE_DEPTH`]), array length
/// ([`MAX_TRACE_ARRAY_ITEMS`]), object keys ([`MAX_TRACE_MAP_KEYS`]), UTF-8
/// string length ([`MAX_TRACE_STRING_BYTES`]), and JS-safe integers
/// (`NFR-RELIABILITY-020`). Returns `(bounded_value, was_truncated)`.
#[must_use]
pub fn truncate_trace_value(value: &Value) -> (Value, bool) {
    truncate_value_with(
        value,
        0,
        MAX_TRACE_VALUE_DEPTH,
        MAX_TRACE_ARRAY_ITEMS,
        MAX_TRACE_MAP_KEYS,
        MAX_TRACE_STRING_BYTES,
    )
}

fn truncate_value_with(
    value: &Value,
    depth: usize,
    max_depth: usize,
    max_items: usize,
    max_keys: usize,
    max_str_bytes: usize,
) -> (Value, bool) {
    match value {
        Value::Null | Value::Bool(_) => (value.clone(), false),
        Value::Number(number) => {
            if let Some(i) = number.as_i64() {
                if (-MAX_JS_SAFE_INT..=MAX_JS_SAFE_INT).contains(&i) {
                    (value.clone(), false)
                } else {
                    (Value::String(i.to_string()), true)
                }
            } else if let Some(u) = number.as_u64() {
                if u <= MAX_JS_SAFE_UINT {
                    (value.clone(), false)
                } else {
                    (Value::String(u.to_string()), true)
                }
            } else if number.as_f64().is_some_and(f64::is_finite) {
                (value.clone(), false)
            } else {
                (Value::Null, true)
            }
        }
        Value::String(text) => {
            let (out, truncated) = truncate_utf8(text, max_str_bytes);
            (Value::String(out), truncated)
        }
        Value::Array(items) => {
            if depth >= max_depth {
                return (Value::String(format!("[… {} items]", items.len())), true);
            }
            let mut truncated = items.len() > max_items;
            let mut out = Vec::with_capacity(items.len().min(max_items));
            for item in items.iter().take(max_items) {
                let (bounded, child_trunc) = truncate_value_with(
                    item,
                    depth + 1,
                    max_depth,
                    max_items,
                    max_keys,
                    max_str_bytes,
                );
                truncated |= child_trunc;
                out.push(bounded);
            }
            (Value::Array(out), truncated)
        }
        Value::Object(map) => {
            if depth >= max_depth {
                return (Value::String(format!("{{… {} keys}}", map.len())), true);
            }
            let mut truncated = map.len() > max_keys;
            let mut out = serde_json::Map::new();
            for (key, val) in map.iter().take(max_keys) {
                let (bounded_key, key_trunc) = truncate_utf8(key, max_str_bytes);
                let (bounded_val, val_trunc) = truncate_value_with(
                    val,
                    depth + 1,
                    max_depth,
                    max_items,
                    max_keys,
                    max_str_bytes,
                );
                truncated |= key_trunc || val_trunc;
                out.insert(bounded_key, bounded_val);
            }
            (Value::Object(out), truncated)
        }
    }
}

fn serialized_len(trace: &AutomationTrace) -> usize {
    serde_json::to_vec(trace).map_or(usize::MAX, |bytes| bytes.len())
}

fn renumber_steps(steps: &mut [TraceStep]) {
    for (idx, step) in steps.iter_mut().enumerate() {
        step.index = u32::try_from(idx).unwrap_or(u32::MAX);
    }
}

/// Enforces all schema and size invariants on `trace` in place (`NFR-AUTO-003`,
/// `NFR-RELIABILITY-020`): stamps `v = 1`, clamps integer fields to JS-safe
/// ranges, bounds step count (`<= 128`), bounds step I/O previews, and
/// progressively sheds payloads if the serialized trace still exceeds
/// [`MAX_TRACE_BYTES`] (32 KiB).
pub fn normalize_trace(trace: &mut AutomationTrace) {
    trace.v = TRACE_SCHEMA_VERSION;
    let (bounded_auto, auto_trunc) = truncate_utf8(&trace.automation_id, MAX_TRACE_NODE_ID_BYTES);
    trace.automation_id = bounded_auto;
    trace.truncated |= auto_trunc;
    let (bounded_run, run_trunc) = truncate_utf8(&trace.run_id, MAX_TRACE_NODE_ID_BYTES);
    trace.run_id = bounded_run;
    trace.truncated |= run_trunc;
    trace.started_at = trace.started_at.clamp(-MAX_JS_SAFE_INT, MAX_JS_SAFE_INT);
    trace.duration_us = trace.duration_us.min(MAX_JS_SAFE_UINT);
    if let Some(error) = trace.error.take() {
        let (bounded, trunc) = truncate_utf8(&error, MAX_TRACE_ERROR_BYTES);
        trace.truncated |= trunc;
        trace.error = Some(bounded);
    }

    if trace.steps.len() > MAX_TRACE_STEPS {
        let keep_last_error = trace
            .steps
            .last()
            .is_some_and(|step| step.status == TraceStepStatus::Error);
        if keep_last_error {
            let last = trace.steps.pop();
            trace.steps.truncate(MAX_TRACE_STEPS.saturating_sub(1));
            if let Some(last) = last {
                trace.steps.push(last);
            }
        } else {
            trace.steps.truncate(MAX_TRACE_STEPS);
        }
        trace.truncated = true;
    }

    for step in &mut trace.steps {
        step.started_offset_us = step.started_offset_us.min(MAX_JS_SAFE_UINT);
        step.duration_us = step.duration_us.min(MAX_JS_SAFE_UINT);
        let (label, label_trunc) = truncate_utf8(&step.label, MAX_TRACE_LABEL_BYTES);
        step.label = label;
        trace.truncated |= label_trunc;
        if let Some(node_id) = step.node_id.take() {
            let (bounded, trunc) = truncate_utf8(&node_id, MAX_TRACE_NODE_ID_BYTES);
            trace.truncated |= trunc;
            step.node_id = (!bounded.is_empty()).then_some(bounded);
        }
        if let Some(error) = step.error.take() {
            let (bounded, trunc) = truncate_utf8(&error, MAX_TRACE_ERROR_BYTES);
            trace.truncated |= trunc;
            step.error = Some(bounded);
        }
        if let Some(input) = step.input.take() {
            let (bounded, trunc) = truncate_trace_value(&input);
            trace.truncated |= trunc;
            step.input = Some(bounded);
        }
        if let Some(output) = step.output.take() {
            let (bounded, trunc) = truncate_trace_value(&output);
            trace.truncated |= trunc;
            step.output = Some(bounded);
        }
    }
    renumber_steps(&mut trace.steps);

    if serialized_len(trace) <= MAX_TRACE_BYTES {
        return;
    }

    // Stage 1: tighten all step I/O previews.
    trace.truncated = true;
    for step in &mut trace.steps {
        if let Some(input) = step.input.take() {
            step.input = Some(truncate_value_with(&input, 0, 2, 6, 8, 128).0);
        }
        if let Some(output) = step.output.take() {
            step.output = Some(truncate_value_with(&output, 0, 2, 6, 8, 128).0);
        }
    }
    if serialized_len(trace) <= MAX_TRACE_BYTES {
        return;
    }

    // Stage 2: drop I/O previews from oldest non-error steps, then error steps.
    for drop_errors in [false, true] {
        for idx in 0..trace.steps.len() {
            let should_drop = {
                let step = &trace.steps[idx];
                (drop_errors || step.status != TraceStepStatus::Error)
                    && (step.input.is_some() || step.output.is_some())
            };
            if should_drop {
                trace.steps[idx].input = None;
                trace.steps[idx].output = None;
                if serialized_len(trace) <= MAX_TRACE_BYTES {
                    return;
                }
            }
        }
    }

    // Stage 3: shed middle steps while preserving the first and final/error step.
    while trace.steps.len() > 2 && serialized_len(trace) > MAX_TRACE_BYTES {
        let mid = trace.steps.len() / 2;
        trace.steps.remove(mid);
    }
    while !trace.steps.is_empty() && serialized_len(trace) > MAX_TRACE_BYTES {
        trace.steps.pop();
    }
    renumber_steps(&mut trace.steps);

    // Final backstop: shorten top-level error if the envelope itself was huge.
    if serialized_len(trace) > MAX_TRACE_BYTES
        && let Some(error) = trace.error.take()
    {
        trace.error = Some(truncate_utf8(&error, 256).0);
    }
}

/// Snapshot captured when beginning a traced execution step.
#[derive(Debug, Clone, Copy)]
pub(crate) struct StepStart {
    cpu_us: u64,
    pub(crate) started_offset_us: u64,
}

/// Arguments passed to [`TraceCollector::finish_step`].
pub(crate) struct StepRecord {
    pub(crate) node_id: Option<String>,
    pub(crate) kind: TraceStepKind,
    pub(crate) label: String,
    pub(crate) status: TraceStepStatus,
    pub(crate) branch: Option<TraceBranch>,
    pub(crate) input: Option<Value>,
    pub(crate) output: Option<Value>,
    pub(crate) error: Option<String>,
    pub(crate) extra_plugin_us: u64,
}

/// Pure, clock-injected collector for a single automation run (`DR-0096`).
pub(crate) struct TraceCollector<'a> {
    clock: Option<&'a dyn Fn() -> u64>,
    run_start_us: u64,
    overhead_us: u64,
    pending_anchor: bool,
    overhead_started_raw_us: Option<u64>,
    added_plugin_us: u64,
    labels: BTreeMap<String, String>,
    steps: Vec<TraceStep>,
    open_containers: Vec<usize>,
    recorded_reads: BTreeSet<String>,
    truncated: bool,
}

impl<'a> TraceCollector<'a> {
    pub(crate) fn new(
        clock: Option<&'a dyn Fn() -> u64>,
        labels: BTreeMap<String, String>,
    ) -> Self {
        let run_start_us = clock.map_or(0, |f| f());
        Self {
            clock,
            run_start_us,
            overhead_us: 0,
            pending_anchor: true,
            overhead_started_raw_us: None,
            added_plugin_us: 0,
            labels,
            steps: Vec::new(),
            open_containers: Vec::new(),
            recorded_reads: BTreeSet::new(),
            truncated: false,
        }
    }

    /// Raw monotonic clock reading in microseconds (`0` when no clock was injected).
    pub(crate) fn raw_clock_us(&self) -> u64 {
        self.clock.map_or(0, |f| f())
    }

    /// Marks `node_id` as having recorded its `Read` step for the active rule.
    /// Returns `true` the first time it is recorded.
    pub(crate) fn mark_read_node(&mut self, node_id: &str) -> bool {
        self.recorded_reads.insert(node_id.to_owned())
    }

    /// Resets per-rule recorded read-node deduplication before starting a rule.
    pub(crate) fn clear_recorded_reads(&mut self) {
        self.recorded_reads.clear();
    }

    /// Re-anchors the run start to the first execution step so pre-execution
    /// setup (`analyze_in`, Rhai engine cold-start, bindings) does not leave a
    /// leading void before `steps[0]` in the Gantt waterfall (`FR-AUTO-289`).
    pub(crate) fn reset_start(&mut self) {
        self.run_start_us = self.clock.map_or(0, |f| f());
        self.overhead_us = 0;
        self.overhead_started_raw_us = None;
        self.pending_anchor = self.steps.is_empty() && self.added_plugin_us == 0;
    }

    fn elapsed_cpu_us_at(&self, raw_us: u64) -> u64 {
        raw_us
            .saturating_sub(self.run_start_us)
            .saturating_sub(self.overhead_us)
            .min(MAX_JS_SAFE_UINT)
    }

    /// Runs pure trace-collection bookkeeping (such as value preview formatting
    /// or flow-read graph lookup) without counting its wall time as an
    /// unattributed gap between execution steps (`FR-AUTO-298`).
    pub(crate) fn exclude_overhead<T>(&mut self, f: impl FnOnce(&mut Self) -> T) -> T {
        if self.clock.is_none() || self.pending_anchor || self.overhead_started_raw_us.is_some() {
            return f(self);
        }
        let t0 = self.raw_clock_us();
        self.overhead_started_raw_us = Some(t0);
        let out = f(self);
        let t1 = self.raw_clock_us();
        self.overhead_started_raw_us = None;
        self.overhead_us = self.overhead_us.saturating_add(t1.saturating_sub(t0));
        out
    }

    /// Elapsed monotonic CPU microseconds since run start.
    pub(crate) fn elapsed_cpu_us(&self) -> u64 {
        let Some(clock) = self.clock else {
            return 0;
        };
        let raw = self.overhead_started_raw_us.unwrap_or_else(clock);
        self.elapsed_cpu_us_at(raw)
    }

    /// Current monotonic Gantt offset in microseconds (CPU + cached plugin latency).
    pub(crate) fn now_offset_us(&self) -> u64 {
        self.elapsed_cpu_us()
            .saturating_add(self.added_plugin_us)
            .min(MAX_JS_SAFE_UINT)
    }

    /// Advances the waterfall offset by `duration_us` for a cached server plugin call.
    pub(crate) fn add_plugin_latency(&mut self, duration_us: u64) {
        self.added_plugin_us = self
            .added_plugin_us
            .saturating_add(duration_us)
            .min(MAX_JS_SAFE_UINT);
    }

    /// Registers a human-readable display label for a synthetic binding (`_nX`).
    pub(crate) fn register_label(&mut self, name: String, label: String) {
        if !name.is_empty() && !label.is_empty() {
            self.labels.insert(name, label);
        }
    }

    /// Looks up the display label for a generated or synthetic binding name.
    pub(crate) fn label_for<'b>(&'b self, name: &'b str) -> &'b str {
        self.labels.get(name).map_or(name, String::as_str)
    }

    /// Replaces generated (`v_*`) and synthetic (`_nX`) names in `text` with
    /// human-readable labels.
    pub(crate) fn label_text(&self, text: &str) -> String {
        crate::dsl::document::labelled(text, &self.labels)
    }

    pub(crate) const fn labels(&self) -> &BTreeMap<String, String> {
        &self.labels
    }

    pub(crate) fn begin_step(&mut self) -> StepStart {
        let cpu_us = if self.pending_anchor {
            self.run_start_us = self.clock.map_or(0, |f| f());
            self.overhead_us = 0;
            self.pending_anchor = false;
            0
        } else {
            self.elapsed_cpu_us()
        };
        StepStart {
            cpu_us,
            started_offset_us: cpu_us
                .saturating_add(self.added_plugin_us)
                .min(MAX_JS_SAFE_UINT),
        }
    }

    fn push_bounded_step(
        &mut self,
        started_offset_us: u64,
        duration_us: u64,
        record: StepRecord,
    ) -> Option<usize> {
        let (label, label_trunc) = truncate_utf8(&record.label, MAX_TRACE_LABEL_BYTES);
        self.truncated |= label_trunc;
        let node_id = record.node_id.and_then(|id| {
            let (bounded, trunc) = truncate_utf8(&id, MAX_TRACE_NODE_ID_BYTES);
            self.truncated |= trunc;
            (!bounded.is_empty()).then_some(bounded)
        });
        let input = record.input.map(|val| {
            let (bounded, trunc) = truncate_trace_value(&val);
            self.truncated |= trunc;
            bounded
        });
        let output = record.output.map(|val| {
            let (bounded, trunc) = truncate_trace_value(&val);
            self.truncated |= trunc;
            bounded
        });
        let error = record.error.map(|msg| {
            let labelled = self.label_text(&msg);
            let (bounded, trunc) = truncate_utf8(&labelled, MAX_TRACE_ERROR_BYTES);
            self.truncated |= trunc;
            bounded
        });

        let step = TraceStep {
            index: u32::try_from(self.steps.len()).unwrap_or(u32::MAX),
            node_id,
            kind: record.kind,
            label,
            status: record.status,
            branch: record.branch,
            started_offset_us: started_offset_us.min(MAX_JS_SAFE_UINT),
            duration_us: duration_us.min(MAX_JS_SAFE_UINT),
            input,
            output,
            error,
        };

        if self.steps.len() < MAX_TRACE_STEPS {
            let idx = self.steps.len();
            self.steps.push(step);
            Some(idx)
        } else {
            self.truncated = true;
            if step.status == TraceStepStatus::Error {
                let last_idx = self.steps.len().saturating_sub(1);
                if !self.open_containers.contains(&last_idx)
                    && let Some(slot) = self.steps.get_mut(last_idx)
                {
                    *slot = TraceStep {
                        index: u32::try_from(last_idx).unwrap_or(u32::MAX),
                        ..step
                    };
                    return Some(last_idx);
                }
            }
            None
        }
    }

    /// Records a completed step and returns its index in `self.steps` if kept.
    pub(crate) fn finish_step(&mut self, start: StepStart, record: StepRecord) -> Option<usize> {
        let raw_end = self.clock.map(|f| f());
        let cpu_dur = raw_end
            .map_or(0, |t| self.elapsed_cpu_us_at(t))
            .saturating_sub(start.cpu_us);
        let duration_us = cpu_dur
            .saturating_add(record.extra_plugin_us)
            .min(MAX_JS_SAFE_UINT);
        self.add_plugin_latency(record.extra_plugin_us);

        let idx = self.push_bounded_step(start.started_offset_us, duration_us, record);
        if let Some(t0) = raw_end {
            let t1 = self.raw_clock_us();
            self.overhead_us = self.overhead_us.saturating_add(t1.saturating_sub(t0));
        }
        idx
    }

    /// Records an aggregated inner sub-step (such as a `Map List` or
    /// `Filter List` child block) at an explicit monotonic offset inside its
    /// parent container step's span without charging extra wall time
    /// (`FR-AUTO-299`).
    pub(crate) fn record_substep(
        &mut self,
        started_offset_us: u64,
        duration_us: u64,
        record: StepRecord,
    ) -> Option<usize> {
        self.exclude_overhead(|this| this.push_bounded_step(started_offset_us, duration_us, record))
    }

    /// Records an opening container step (`Invoke`, `MapList`, `FilterList`)
    /// and protects its slot from being overwritten while open (`NFR-AUTO-003`).
    pub(crate) fn open_container_step(
        &mut self,
        started_offset_us: u64,
        record: StepRecord,
    ) -> Option<usize> {
        let idx = self.record_substep(started_offset_us, 0, record);
        if let Some(i) = idx {
            self.open_containers.push(i);
        }
        idx
    }

    fn close_open_container(&mut self, index: usize) {
        if let Some(pos) = self.open_containers.iter().rposition(|&i| i == index) {
            self.open_containers.remove(pos);
        }
    }

    /// Updates a previously recorded container step (such as `Invoke`) with its
    /// final elapsed duration and status once its child steps complete.
    pub(crate) fn update_span(&mut self, index: usize, started_offset_us: u64, errored: bool) {
        self.close_open_container(index);
        let end = self.now_offset_us().max(started_offset_us);
        let elapsed = end.saturating_sub(started_offset_us).min(MAX_JS_SAFE_UINT);
        let is_matching_container = self.steps.get(index).is_some_and(|step| {
            step.started_offset_us == started_offset_us
                && matches!(
                    step.kind,
                    TraceStepKind::Invoke | TraceStepKind::MapList | TraceStepKind::FilterList
                )
        });
        if !is_matching_container {
            return;
        }
        // Attribute scope-teardown time after the final child step cleanly so
        // the last child reaches the enclosing container's end with zero gap
        // (and allows terminal write absorption in `attribute_crdt_write_timing`).
        if self.steps.len() > index + 1
            && let Some(last_child) = self.steps.last_mut()
            && last_child.status != TraceStepStatus::Skipped
            && last_child.started_offset_us <= end
        {
            let child_dur = end
                .saturating_sub(last_child.started_offset_us)
                .min(MAX_JS_SAFE_UINT);
            last_child.duration_us = last_child.duration_us.max(child_dur);
        }
        if let Some(step) = self.steps.get_mut(index) {
            step.duration_us = step.duration_us.max(elapsed);
            if errored {
                step.status = TraceStepStatus::Error;
            }
        }
    }

    /// Updates a previously recorded container step (such as `MapList` or
    /// `FilterList`) with its final span, status, output preview, and optional
    /// error once all inner sub-steps complete (`FR-AUTO-299`).
    pub(crate) fn finish_container_step(
        &mut self,
        index: usize,
        started_offset_us: u64,
        min_duration_us: u64,
        status: TraceStepStatus,
        output: Option<Value>,
        error: Option<String>,
    ) {
        self.close_open_container(index);
        let elapsed = self
            .now_offset_us()
            .saturating_sub(started_offset_us)
            .max(min_duration_us)
            .min(MAX_JS_SAFE_UINT);
        self.exclude_overhead(|this| {
            let bounded_output = output.map(|val| {
                let (bounded, trunc) = truncate_trace_value(&val);
                this.truncated |= trunc;
                bounded
            });
            let bounded_error = error.map(|msg| {
                let labelled = this.label_text(&msg);
                let (bounded, trunc) = truncate_utf8(&labelled, MAX_TRACE_ERROR_BYTES);
                this.truncated |= trunc;
                bounded
            });
            if let Some(step) = this.steps.get_mut(index)
                && step.started_offset_us == started_offset_us
                && matches!(
                    step.kind,
                    TraceStepKind::Invoke | TraceStepKind::MapList | TraceStepKind::FilterList
                )
            {
                step.duration_us = step.duration_us.max(elapsed);
                step.status = status;
                if bounded_output.is_some() {
                    step.output = bounded_output;
                }
                if bounded_error.is_some() {
                    step.error = bounded_error;
                }
            }
        });
    }

    /// Returns whether the most recently recorded step already holds an error.
    /// Whether any recorded trace step ended in `Error`.
    pub(crate) fn has_error_step(&self) -> bool {
        self.steps
            .iter()
            .any(|step| step.status == TraceStepStatus::Error)
    }

    /// Consumes the collector and yields `(steps, total_duration_us, truncated)`.
    ///
    /// For non-empty traces, total duration is the exact completion offset of
    /// the latest step so post-execution return-value assembly or mock-clock
    /// ticks never create a trailing void (`FR-AUTO-298`).
    pub(crate) fn into_parts(self) -> (Vec<TraceStep>, u64, bool) {
        let duration_us = if self.steps.is_empty() {
            self.now_offset_us()
        } else {
            self.steps
                .iter()
                .map(|step| step.started_offset_us.saturating_add(step.duration_us))
                .max()
                .unwrap_or(0)
                .min(MAX_JS_SAFE_UINT)
        };
        (self.steps, duration_us, self.truncated)
    }
}

/// Finalizes trace steps when a non-server run stops on a server-only plugin
/// call (`FR-AUTO-286`, `FR-AUTO-289`): preserves all prior steps and updates
/// the failing step's error message (retaining its `node_id`, `kind`, `label`,
/// and `input`), or appends a fallback error step when no step ended in error.
pub(crate) fn annotate_needs_call_failure_steps(
    steps: &mut Vec<TraceStep>,
    call_name: &str,
    message: &str,
    duration_us: u64,
    truncated: &mut bool,
) {
    let (bounded_msg, msg_trunc) = truncate_utf8(message, MAX_TRACE_ERROR_BYTES);
    *truncated |= msg_trunc;
    let mut updated_any = false;
    for step in steps.iter_mut() {
        if step.status == TraceStepStatus::Error {
            step.error = Some(bounded_msg.clone());
            updated_any = true;
        }
    }
    if updated_any {
        return;
    }
    let synthetic = TraceStep {
        index: u32::try_from(steps.len()).unwrap_or(u32::MAX),
        node_id: None,
        kind: TraceStepKind::Call,
        label: call_name.to_owned(),
        status: TraceStepStatus::Error,
        branch: None,
        started_offset_us: duration_us.min(MAX_JS_SAFE_UINT),
        duration_us: 0,
        input: None,
        output: None,
        error: Some(bounded_msg),
    };
    if steps.len() < MAX_TRACE_STEPS {
        steps.push(synthetic);
    } else {
        *truncated = true;
        let last_idx = steps.len().saturating_sub(1);
        if let Some(slot) = steps.get_mut(last_idx) {
            *slot = TraceStep {
                index: u32::try_from(last_idx).unwrap_or(u32::MAX),
                ..synthetic
            };
        }
    }
}

/// Derives [`TraceTriggerKind`] from `automation` and `fired` (`DR-0096`).
#[must_use]
pub fn trigger_kind_for(automation: &Automation, fired: &Fired) -> TraceTriggerKind {
    match fired {
        Fired::Schedule => TraceTriggerKind::Schedule,
        Fired::Plugin { .. } => TraceTriggerKind::Plugin,
        Fired::PollDeadline { .. } => TraceTriggerKind::PollDeadline,
        Fired::Rules { .. }
            if !automation.rules.is_empty()
                && automation.rules.iter().all(|rule| rule.on.is_none()) =>
        {
            TraceTriggerKind::Formula
        }
        _ => TraceTriggerKind::Change,
    }
}

/// Derives [`TraceStatus`] from a completed [`Outcome`] (`DR-0096`).
#[must_use]
pub fn status_for_outcome(outcome: &Outcome) -> TraceStatus {
    match outcome {
        Outcome::Skipped { .. } => TraceStatus::Skipped,
        Outcome::Ran { .. } => TraceStatus::Ran,
        Outcome::Rules { rules, .. } => {
            if rules.is_empty() || rules.iter().all(|r| r.skipped.is_some()) {
                TraceStatus::Skipped
            } else {
                TraceStatus::Ran
            }
        }
    }
}
