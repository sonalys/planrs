//! Running one automation against the values it reads (DR-0062,
//! FR-AUTO-010–FR-AUTO-014). Pure: the caller reads the document, passes the
//! stored values and the time, and writes what comes back.

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::analysis::{Problem, analyze_in};
use crate::dsl::Plugins;
use crate::engine::{self, Bindings, dynamic_preview};
use crate::model::{
    Action, Automation, Handle, Location, MAX_MEMBERS, Members, Part, Slot, Trigger, split_path,
};
use crate::plugins::{PluginAnswers, PluginCall, PluginCatalog, Stop};
use crate::trace::{
    StepRecord, TraceBranch, TraceCollector, TraceStep, TraceStepKind, TraceStepStatus,
};
use crate::values;

/// Why an automation ran.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fired {
    /// A change to the value a handle names.
    Changed { handle: String },
    /// A change that left a list with these items it did not hold, or a
    /// dictionary with these keys.
    Added { handle: String, items: Vec<Value> },
    /// A change that took these items, or keys, away.
    Removed { handle: String, items: Vec<Value> },
    /// Its schedule came due.
    Schedule,
    /// The rules of an automation stored with rules a change starts, by
    /// their index, in order (DR-0071 decision 5, `FR-AUTO-171`).
    Rules { rules: Vec<usize> },
    /// A plugin's persistent background activity emitted a typed trigger event
    /// (`FR-AUTO-275`, `FR-AUTO-276`, `FR-AUTO-280`, DR-0093, DR-0095).
    Plugin {
        installation_id: String,
        trigger: String,
        /// Canonical JSON object of the emitted trigger's input parameters
        /// (`"{}"` for 0-input triggers).
        inputs_json: String,
        payload: Value,
    },
}

impl Fired {
    /// What expressions read as `trigger`: its kind, the path that fired,
    /// and what was added and removed (empty for other kinds), or the plugin
    /// trigger's typed payload object.
    pub(crate) fn script_value(&self) -> Value {
        if let Self::Plugin { payload, .. } = self {
            return payload.clone();
        }
        let (kind, handle, added, removed): (&str, &str, &[Value], &[Value]) = match self {
            Self::Changed { handle } => ("changed", handle, &[], &[]),
            Self::Added { handle, items } => ("added", handle, items, &[]),
            Self::Removed { handle, items } => ("removed", handle, &[], items),
            Self::Schedule => ("schedule", "", &[], &[]),
            Self::Rules { .. } => ("rules", "", &[], &[]),
            Self::Plugin { .. } => unreachable!(),
        };
        json!({ "kind": kind, "handle": handle, "added": added, "removed": removed })
    }
}

/// The items of a list, or the keys of a dictionary, as an expression
/// reads them; nothing for any other value.
pub(crate) fn items_of(value: &Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items.clone(),
        Value::Object(entries) => entries.keys().cloned().map(Value::String).collect(),
        _ => Vec::new(),
    }
}

/// What `after` holds that `before` does not, counting an item as often
/// as it is there: `[a, a]` after `[a]` has one `a` more.
pub(crate) fn gained(before: &[Value], after: &[Value]) -> Vec<Value> {
    let mut left: Vec<&Value> = before.iter().collect();
    after
        .iter()
        .filter(|item| {
            left.iter()
                .position(|held| held == item)
                .map(|at| left.swap_remove(at))
                .is_none()
        })
        .cloned()
        .collect()
}

/// The values a run reads: each as stored now, and, for each a change
/// replaced, what it held before (`None`: nothing).
pub(crate) struct Values<'a> {
    pub(crate) stored: &'a BTreeMap<Location, Value>,
    pub(crate) previous: &'a BTreeMap<Location, Option<Value>>,
}

impl Values<'_> {
    /// What an expression reads at `location` now, `()` for nothing.
    fn now(&self, location: &Location) -> Value {
        values::script_value(values::value_at(
            self.stored.get(&location.whole()),
            &location.path,
        ))
    }

    /// What an expression reads at `location` as it was before the change:
    /// the value itself where the change left it alone (FR-AUTO-053).
    fn before(&self, location: &Location) -> Value {
        let whole = location.whole();
        let before = match self.previous.get(&whole) {
            Some(before) => before.as_ref(),
            None => self.stored.get(&whole),
        };
        values::script_value(values::value_at(before, &location.path))
    }

    /// What `slot` holds, as it is or as it was: a checklist entry's bare
    /// field as stored (DR-0066), never unwrapped as a typed property; a
    /// table row's cell field unwrapped as a typed property (`FR-AUTO-224`);
    /// a field of a block, and a list's member's value (`member`), that is
    /// not of the type the automation gives it, nothing (FR-AUTO-091).
    fn value(&self, slot: &Slot, old: bool, member: bool) -> Value {
        let location = slot.location();
        let value = if location.block.is_some() {
            let whole = location.whole();
            let held = match self.previous.get(&whole) {
                Some(before) if old => before.as_ref(),
                _ => self.stored.get(&whole),
            };
            if slot.is_entry_field() {
                held.cloned().unwrap_or(Value::Null)
            } else {
                values::script_value(values::value_at(held, &location.path))
            }
        } else if old {
            self.before(&location)
        } else {
            self.now(&location)
        };
        if (member || location.block.is_some()) && !values::reads_as(slot.value_type, &value) {
            Value::Null
        } else {
            value
        }
    }

    /// What an expression reads of `slot`: [`Self::value`], a boolean
    /// value that is not there false (FR-AUTO-046).
    pub(crate) fn read(&self, slot: &Slot, old: bool, member: bool) -> Value {
        present(slot, self.value(slot, old, member))
    }

    /// One member of a list as an object of its fields (DR-0065), as it is
    /// or as it was.
    pub(crate) fn member(&self, member: &BTreeMap<String, Slot>, old: bool) -> Value {
        Value::Object(
            member
                .iter()
                .map(|(field, slot)| (field.clone(), self.read(slot, old, true)))
                .collect(),
        )
    }
}

/// A boolean that is not there is false: `&&`, `||`, and `!` then
/// never fail on it (FR-AUTO-046).
fn present(slot: &Slot, value: Value) -> Value {
    if value.is_null() && slot.value_type == Some(crate::ValueType::Boolean) {
        Value::Bool(false)
    } else {
        value
    }
}

/// Whether a list reads otherwise after a change (FR-AUTO-082, DR-0066):
/// whole, when a member's field, the members, or their order differ; one
/// field of it, when a member's value of that field does, a member that
/// was not there, or is no longer, reading nothing there.
fn list_changed(
    values: &Values<'_>,
    now: &[BTreeMap<String, Slot>],
    was: &[BTreeMap<String, Slot>],
    field: Option<&str>,
) -> bool {
    match field {
        None => {
            now.len() != was.len()
                || now
                    .iter()
                    .zip(was)
                    .any(|(now, was)| values.member(now, false) != values.member(was, true))
        }
        Some(field) => {
            let read = |members: &[BTreeMap<String, Slot>], old: bool| {
                members
                    .iter()
                    .filter_map(|member| member.get(field))
                    .map(|slot| (slot.location(), values.value(slot, old, true)))
                    .collect::<BTreeMap<Location, Value>>()
            };
            let (after, before) = (read(now, false), read(was, true));
            // A member that is not there reads nothing, as a field it lacks.
            let at = |values: &BTreeMap<Location, Value>, location: &Location| {
                values.get(location).cloned().unwrap_or(Value::Null)
            };
            after
                .keys()
                .chain(before.keys())
                .any(|location| at(&after, location) != at(&before, location))
        }
    }
}

/// Which of `automation`'s triggers a change fires, the first in its order
/// (FR-AUTO-010, FR-AUTO-056): `previous` holds each changed value as it
/// was stored before (`None`: nothing), `stored` the values now. None when
/// the change fires none; a schedule is never fired by a change.
#[must_use]
pub fn fired(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
) -> Option<Fired> {
    fired_with(automation, stored, previous, &Members::new())
}

/// [`fired`], with the members of its lists (DR-0065): a change to a field
/// of any member is a change to the list.
#[must_use]
pub fn fired_with(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
) -> Option<Fired> {
    fired_in(automation, stored, previous, members, members)
}

/// Evaluates whether a single `Trigger` is fired by the given change snapshot.
fn eval_trigger_fires(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    trigger: &Trigger,
) -> Option<Fired> {
    let values = Values { stored, previous };
    let changed = |location: &Location| {
        previous.get(&location.whole()).is_some_and(|before| {
            location.path.is_empty()
                || values::value_at(before.as_ref(), &location.path)
                    != values::value_at(stored.get(&location.whole()), &location.path)
        })
    };
    let lists = |name: &str| {
        let now = members.get(name).map_or(&[][..], Vec::as_slice);
        let was = before.get(name).map_or(now, Vec::as_slice);
        (now, was)
    };
    match trigger {
        Trigger::Changed { handle } => {
            let (name, field) = split_path(handle);
            let fires = match automation.context.get(name)? {
                Handle::List { fields, .. } => {
                    if field.is_some_and(|field| !fields.contains_key(field)) {
                        return None;
                    }
                    let (now, was) = lists(name);
                    if now.len() > MAX_MEMBERS || was.len() > MAX_MEMBERS {
                        now != was
                            || now
                                .iter()
                                .chain(was)
                                .flat_map(BTreeMap::values)
                                .any(|slot| previous.contains_key(&slot.location().whole()))
                    } else {
                        list_changed(&values, now, was, field)
                    }
                }
                _ => automation
                    .slots_at(handle)?
                    .iter()
                    .any(|slot| changed(&slot.location())),
            };
            fires.then(|| Fired::Changed {
                handle: handle.clone(),
            })
        }
        Trigger::Added { handle } | Trigger::Removed { handle }
            if matches!(
                automation.context.get(handle.trim()),
                Some(Handle::List { .. })
            ) =>
        {
            let (now, was) = lists(handle.trim());
            if now == was {
                return None;
            }
            let added = matches!(trigger, Trigger::Added { .. });
            let items: Vec<Value> = if now.len() > MAX_MEMBERS || was.len() > MAX_MEMBERS {
                Vec::new()
            } else if added {
                let held: BTreeSet<&BTreeMap<String, Slot>> = was.iter().collect();
                now.iter()
                    .filter(|member| !held.contains(member))
                    .map(|member| values.member(member, false))
                    .collect()
            } else {
                let held: BTreeSet<&BTreeMap<String, Slot>> = now.iter().collect();
                was.iter()
                    .filter(|member| !held.contains(member))
                    .map(|member| values.member(member, true))
                    .collect()
            };
            if now.len() > MAX_MEMBERS || was.len() > MAX_MEMBERS {
                let handle = handle.clone();
                return Some(if added {
                    Fired::Added { handle, items }
                } else {
                    Fired::Removed { handle, items }
                });
            }
            (!items.is_empty()).then(|| {
                let handle = handle.clone();
                if added {
                    Fired::Added { handle, items }
                } else {
                    Fired::Removed { handle, items }
                }
            })
        }
        Trigger::Added { handle } | Trigger::Removed { handle } => {
            let location = automation.slot_at(handle)?.location();
            let before = items_of(&values::script_value(values::value_at(
                previous.get(&location.whole())?.as_ref(),
                &location.path,
            )));
            let after = items_of(&values::script_value(values::value_at(
                stored.get(&location.whole()),
                &location.path,
            )));
            let (items, added) = match trigger {
                Trigger::Added { .. } => (gained(&before, &after), true),
                _ => (gained(&after, &before), false),
            };
            (!items.is_empty()).then(|| {
                let handle = handle.clone();
                if added {
                    Fired::Added { handle, items }
                } else {
                    Fired::Removed { handle, items }
                }
            })
        }
        Trigger::Schedule(_) | Trigger::Plugin { .. } => None,
    }
}

/// Whether `trigger` matched the given change snapshot (used by execution
/// tracing to attribute multi-trigger flow rules to the firing trigger block).
pub(crate) fn trigger_matches_change(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    trigger: &Trigger,
) -> bool {
    eval_trigger_fires(automation, stored, previous, members, before, trigger).is_some()
}

/// [`fired_with`], with the members each list held before the change
/// (`before`; a list not given held what it holds now): a list fires when
/// it reads otherwise, and gets and loses the members one holds that the
/// other does not, by where their values are (DR-0066).
#[must_use]
pub fn fired_in(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
) -> Option<Fired> {
    let trigger_fires = |trigger: &Trigger| {
        eval_trigger_fires(automation, stored, previous, members, before, trigger)
    };
    if automation.rules.is_empty() {
        return automation.when.iter().find_map(trigger_fires);
    }
    // DR-0071 decision 5: each rule whose header holds an event the change
    // makes true, once, in the order of the rules (FR-AUTO-171).
    let fired: BTreeSet<usize> = automation
        .when
        .iter()
        .enumerate()
        .filter(|(_, trigger)| trigger_fires(trigger).is_some())
        .map(|(index, _)| index)
        .collect();
    let rules: Vec<usize> = automation
        .rules
        .iter()
        .enumerate()
        .filter(|(_, rule)| rule.triggers.iter().any(|trigger| fired.contains(trigger)))
        .map(|(index, _)| index)
        .collect();
    (!rules.is_empty()).then_some(Fired::Rules { rules })
}

/// One write the automation asks for: where, and what it stores there,
/// `None` to remove it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct Write {
    /// Another document; none for the automation's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
    /// A block of the automation's own document, whose field `property` is
    /// (DR-0066); when `append_entry` is true, `block` is a checklist of the
    /// automation's own document and `value` is the new entry object to append
    /// (`FR-AUTO-238`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    pub property: String,
    pub value: Option<Value>,
    /// When true, appends a new checklist entry (`{ label, checked }`) to the
    /// checklist named by `block` (`FR-AUTO-238`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub append_entry: bool,
    /// When true, replaces the entries of the checklist named by `block` with
    /// the array of `{ label, checked }` objects in `value` (`FR-AUTO-248`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replace_checklist: bool,
    /// When true, replaces the rows of the table named by `block` with the
    /// array of `{ "<column_id>": <typed cell> }` objects in `value`
    /// (`FR-AUTO-264`, DR-0087).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replace_table: bool,
}

/// What running an automation came to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum Outcome {
    /// A condition did not hold; nothing is written.
    Skipped { condition: usize },
    /// Every condition held; these writes, in order (none when every value
    /// is already what the actions write is still a run).
    Ran { writes: Vec<Write> },
    /// An automation stored with rules (DR-0071 decision 5,
    /// `FR-AUTO-202`): each matching rule, in order, skipped at a condition
    /// or run with what it wrote; `writes` every rule's, in order, to make.
    Rules {
        rules: Vec<RuleRun>,
        writes: Vec<Write>,
    },
}

/// What one rule of a run came to (`FR-AUTO-202`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuleRun {
    pub rule: usize,
    /// The condition that did not hold; none when it ran.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<usize>,
    /// What it wrote: each value it wrote as the run leaves it after it.
    pub writes: Vec<Write>,
}

/// What one round of a run came to (DR-0073): a run evaluates until it
/// reaches a plugin call it has no answer for; the server makes that call
/// without holding the document and runs it again with every answer so far
/// (FR-AUTO-135).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Round {
    /// The run ended as `outcome`. `made` holds the commands among the
    /// answers it was given, each made for it (FR-AUTO-138): a run skipped
    /// in a later round names the commands made before.
    Done {
        outcome: Outcome,
        made: Vec<PluginCall>,
    },
    /// It reached `call`, in `part`, with no answer for it, and stopped
    /// there, writing nothing (FR-AUTO-135).
    Needs { call: PluginCall, part: Part },
}

/// What a run knows of plugins (DR-0073): the catalog it calls by, and the
/// answers to the calls made for it so far.
#[derive(Debug, Clone, Copy)]
pub struct Answers<'a> {
    pub catalog: &'a PluginCatalog,
    pub answers: &'a PluginAnswers,
}

/// Where a planned write lands: a property/field/cell slot, a new entry
/// appended to an own-page checklist block (`FR-AUTO-238`), or a full entry
/// list replacing an own-page checklist block (`FR-AUTO-248`).
pub(crate) enum PlannedTarget {
    Slot(Slot),
    ChecklistEntry {
        block: String,
        location: Location,
    },
    ChecklistReplace {
        block: String,
        location: Location,
    },
    TableReplace {
        block: String,
        location: Location,
        fields: BTreeMap<String, Slot>,
    },
}

/// Pure monotonic microsecond clock injected by native or WASM callers
/// (`DR-0096`).
pub type TraceClock<'a> = &'a dyn Fn() -> u64;

/// A completed or intermediate execution round paired with its captured trace
/// steps (`DR-0096`, `FR-AUTO-289`). Intermediate [`Round::Needs`] rounds carry
/// empty steps because only terminal rounds are persisted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TracedRound {
    pub round: Round,
    pub steps: Vec<TraceStep>,
    pub duration_us: u64,
    pub truncated: bool,
}

/// A completed client-side execution paired with its captured trace steps
/// (`DR-0096`, `FR-AUTO-289`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TracedOutcome {
    pub outcome: Outcome,
    pub steps: Vec<TraceStep>,
    pub duration_us: u64,
    pub truncated: bool,
}

/// A failed execution paired with the trace steps collected up to and
/// including the failing step (`DR-0096`, `FR-AUTO-289`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TracedFailure {
    pub failure: Failure,
    pub steps: Vec<TraceStep>,
    pub duration_us: u64,
    pub truncated: bool,
}

/// One write a run asks for: where, whether it adds to a list, the value,
/// and the trace step index that produced it (if recorded).
pub(crate) struct Planned {
    pub(crate) part: Part,
    pub(crate) target: PlannedTarget,
    pub(crate) append: bool,
    pub(crate) value: Value,
    pub(crate) step_index: Option<usize>,
}

/// Why an automation could not run. Nothing is written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Failure {
    pub problems: Vec<Problem>,
}

/// An expression compiled for a run, with what it was compiled from.
struct Compiled {
    ast: rhai::AST,
    rewrite: crate::dsl::Rewrite,
    /// The expression as written.
    written: String,
}

impl Compiled {
    /// `error`, at its place in the expression as written.
    fn error(&self, error: &str) -> String {
        self.rewrite.written_message(&self.written, error)
    }

    /// Runs it, its error at its place in the expression as written.
    fn evaluate(&self, bindings: &mut Bindings) -> Result<Value, String> {
        engine::evaluate(bindings, &self.ast).map_err(|error| self.error(&error))
    }
}

impl Failure {
    pub(crate) fn one(part: Part, message: impl Into<String>) -> Self {
        Self {
            problems: vec![Problem::new(part, message)],
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for (index, problem) in self.problems.iter().enumerate() {
            if index > 0 {
                f.write_str("; ")?;
            }
            if let Some(rule) = problem.rule {
                write!(f, "rule {}, ", rule + 1)?;
            }
            write!(f, "{:?}: {}", problem.part, problem.message)?;
        }
        Ok(())
    }
}

/// Runs `automation`: every expression reads `stored` (each value the
/// context names, by where it is, as stored; a value that is not there is
/// `()`) as it was when the run started; the writes build on each other, so
/// two appends to one list add two items.
///
/// `previous` holds, for each value the change that fired the automation
/// changed, what was stored before it (`None`: nothing); expressions read
/// it as `old.<name>`, which for a value the change left alone is the
/// value itself (FR-AUTO-053).
///
/// `now` is milliseconds since the Unix epoch; expressions read it as `now`
/// and the UTC date as `today` (`YYYY-MM-DD`).
pub fn run(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    fired: &Fired,
    now: i64,
) -> Result<Outcome, Failure> {
    run_with(automation, stored, previous, &Members::new(), fired, now)
}

/// [`run`], with the members of its lists (DR-0065): each list reads as its
/// members' objects, in order; a list not given is empty. Members that are
/// not the list's fields, or too many, fail the run, which writes nothing.
pub fn run_with(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    fired: &Fired,
    now: i64,
) -> Result<Outcome, Failure> {
    run_in(automation, stored, previous, members, members, fired, now)
}

/// [`run_with`], with the members each list held before the change
/// (`before`; a list not given held what it holds now), which `old` reads
/// (FR-AUTO-053, DR-0066).
///
/// Plugins are called by the catalog set last ([`crate::plugins::catalog`])
/// with no answer known: a run that reaches a plugin call fails, as only
/// the server calls one ([`run_answered`], DR-0073).
pub fn run_in(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
) -> Result<Outcome, Failure> {
    let catalog = crate::plugins::catalog();
    let answers = PluginAnswers::new();
    let plugins = Answers {
        catalog: &catalog,
        answers: &answers,
    };
    match run_answered(
        automation, stored, previous, members, before, fired, now, plugins,
    )? {
        Round::Done { outcome, .. } => Ok(outcome),
        Round::Needs { call, part } => Err(Failure::one(
            part,
            format!(
                "{}: a plugin is called only by the server, on a schedule or plugin trigger",
                call.name()
            ),
        )),
    }
}

/// [`run_in`] with execution tracing (`DR-0096`, `FR-AUTO-289`).
#[expect(
    clippy::too_many_arguments,
    reason = "run_in inputs plus optional monotonic clock and display labels"
)]
pub fn run_in_traced(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
) -> Result<TracedOutcome, TracedFailure> {
    let catalog = crate::plugins::catalog();
    run_in_traced_with(
        automation, stored, previous, members, before, fired, now, &catalog, clock, labels,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal helper sharing run_in_traced implementation with an explicit catalog"
)]
pub(crate) fn run_in_traced_with(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    catalog: &PluginCatalog,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
) -> Result<TracedOutcome, TracedFailure> {
    let answers = PluginAnswers::new();
    let plugins = Answers {
        catalog,
        answers: &answers,
    };
    let traced = run_traced_inner(
        automation, stored, previous, members, before, fired, now, plugins, clock, labels, false,
    )?;
    match traced.round {
        Round::Done { outcome, .. } => Ok(TracedOutcome {
            outcome,
            steps: traced.steps,
            duration_us: traced.duration_us,
            truncated: traced.truncated,
        }),
        Round::Needs { call, part } => {
            let message = format!(
                "{}: a plugin is called only by the server, on a schedule or plugin trigger",
                call.name()
            );
            let mut steps = traced.steps;
            crate::trace::annotate_needs_call_failure_steps(
                &mut steps,
                &call.name(),
                &message,
                traced.duration_us,
            );
            Err(TracedFailure {
                failure: Failure::one(part, message),
                steps,
                duration_us: traced.duration_us,
                truncated: traced.truncated,
            })
        }
    }
}

/// [`run_in`], one round of it (DR-0073): each plugin call is answered from
/// `plugins.answers`, by the alias, the function, and the arguments; one
/// with no answer stops the run there, writing nothing ([`Round::Needs`]).
/// A known failed answer, an installation `plugins.catalog` lacks, or more
/// than [`crate::plugins::MAX_PLUGIN_CALLS`] distinct calls fail it
/// (FR-AUTO-136, FR-AUTO-137). A plugin call the catalog lacks is no
/// problem of the automation here: the run fails when it reaches it.
#[expect(
    clippy::too_many_arguments,
    reason = "run_in's inputs and the plugins' answers, as the server gives them"
)]
pub fn run_answered(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    plugins: Answers<'_>,
) -> Result<Round, Failure> {
    run_answered_traced(
        automation, stored, previous, members, before, fired, now, plugins, None, None,
    )
    .map(|traced| traced.round)
    .map_err(|traced| traced.failure)
}

/// [`run_answered`] with per-block execution tracing (`DR-0096`, `FR-AUTO-289`).
#[expect(
    clippy::too_many_arguments,
    reason = "run_answered inputs plus optional monotonic clock and display labels"
)]
pub fn run_answered_traced(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    plugins: Answers<'_>,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
) -> Result<TracedRound, TracedFailure> {
    run_traced_inner(
        automation, stored, previous, members, before, fired, now, plugins, clock, labels, true,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "shared traced execution engine for server multi-round (allow_needs = true) and client single-round (allow_needs = false) runs"
)]
fn run_traced_inner(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    plugins: Answers<'_>,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
    allow_needs: bool,
) -> Result<TracedRound, TracedFailure> {
    let Answers { catalog, answers } = plugins;
    let mut merged_labels = crate::rules::labels_of(automation);
    merged_labels.extend(crate::dsl::document::catalog_labels(catalog));
    if let Some(extra) = labels {
        merged_labels.extend(extra.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
    let mut collector = TraceCollector::new(clock, merged_labels);
    let pre_start = collector.begin_step();
    if let Err(problems) = analyze_in(
        automation,
        Plugins {
            catalog,
            lenient: true,
        },
    ) {
        let msg = problems.first().map_or_else(
            || "automation has validation errors".to_owned(),
            |p| p.message.clone(),
        );
        collector.finish_step(
            pre_start,
            StepRecord {
                node_id: None,
                kind: TraceStepKind::Trigger,
                label: "Validation".to_owned(),
                status: TraceStepStatus::Error,
                branch: None,
                input: None,
                output: None,
                error: Some(msg),
                extra_plugin_us: 0,
            },
        );
        let (steps, duration_us, truncated) = collector.into_parts();
        return Err(TracedFailure {
            failure: Failure { problems },
            steps,
            duration_us,
            truncated,
        });
    }
    if let Err(failure) =
        check_members(automation, members).and_then(|()| check_members(automation, before))
    {
        let msg = failure
            .problems
            .first()
            .map_or_else(|| failure.to_string(), |p| p.message.clone());
        collector.finish_step(
            pre_start,
            StepRecord {
                node_id: None,
                kind: TraceStepKind::Trigger,
                label: "List check".to_owned(),
                status: TraceStepStatus::Error,
                branch: None,
                input: None,
                output: None,
                error: Some(msg),
                extra_plugin_us: 0,
            },
        );
        let (steps, duration_us, truncated) = collector.into_parts();
        return Err(TracedFailure {
            failure,
            steps,
            duration_us,
            truncated,
        });
    }
    let lists = Lists { members, before };
    let (ran, stop) = engine::run_budget(|| {
        crate::plugins::with_answers(catalog, answers, || {
            if automation.rules.is_empty() {
                run_checked(
                    automation,
                    stored,
                    previous,
                    &lists,
                    fired,
                    now,
                    catalog,
                    &mut collector,
                )
            } else {
                crate::rules::run_rules(
                    automation,
                    (stored, previous),
                    (lists.members, lists.before),
                    fired,
                    now,
                    catalog,
                    &mut collector,
                )
            }
        })
    });
    let part = |failure: &Failure| {
        failure
            .problems
            .first()
            .map_or(Part::Definition, |problem| problem.part)
    };
    match (stop, ran) {
        (Some(Stop::Needs(call)), ran) if allow_needs => Ok(TracedRound {
            round: Round::Needs {
                part: ran.err().as_ref().map_or(Part::Definition, part),
                call,
            },
            steps: Vec::new(),
            duration_us: 0,
            truncated: false,
        }),
        (Some(Stop::Needs(call)), ran) => {
            let message = format!(
                "{}: a plugin is called only by the server, on a schedule or plugin trigger",
                call.name()
            );
            let (mut steps, duration_us, truncated) = collector.into_parts();
            crate::trace::annotate_needs_call_failure_steps(
                &mut steps,
                &call.name(),
                &message,
                duration_us,
            );
            Err(TracedFailure {
                failure: Failure::one(ran.err().as_ref().map_or(Part::Definition, part), message),
                steps,
                duration_us,
                truncated,
            })
        }
        (Some(Stop::Failed(why)), ran) => {
            if !collector.last_step_errored() {
                let err_start = collector.begin_step();
                collector.finish_step(
                    err_start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Call,
                        label: "Plugin".to_owned(),
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(why.clone()),
                        extra_plugin_us: 0,
                    },
                );
            }
            let (steps, duration_us, truncated) = collector.into_parts();
            Err(TracedFailure {
                failure: Failure::one(ran.err().as_ref().map_or(Part::Definition, part), why),
                steps,
                duration_us,
                truncated,
            })
        }
        (None, Ok(outcome)) => {
            let (steps, duration_us, truncated) = collector.into_parts();
            Ok(TracedRound {
                round: Round::Done {
                    outcome,
                    made: answers.commands(catalog),
                },
                steps,
                duration_us,
                truncated,
            })
        }
        (None, Err(failure)) => {
            if !collector.last_step_errored() {
                let msg = failure
                    .problems
                    .first()
                    .map_or_else(|| failure.to_string(), |p| p.message.clone());
                let err_start = collector.begin_step();
                collector.finish_step(
                    err_start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Write,
                        label: "Execution".to_owned(),
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(msg),
                        extra_plugin_us: 0,
                    },
                );
            }
            let (steps, duration_us, truncated) = collector.into_parts();
            Err(TracedFailure {
                failure,
                steps,
                duration_us,
                truncated,
            })
        }
    }
}

/// The members of an automation's lists, as they are and as they were.
struct Lists<'a> {
    members: &'a Members,
    before: &'a Members,
}

/// [`run_in`] once the automation and its members are known to be sound.
#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "executes legacy shape-1 automations with per-step tracing"
)]
fn run_checked(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    lists: &Lists<'_>,
    fired: &Fired,
    now: i64,
    catalog: &PluginCatalog,
    collector: &mut TraceCollector<'_>,
) -> Result<Outcome, Failure> {
    let members = lists.members;
    // A property reads as its bare value; an object as a map of its fields,
    // so `task.checked` navigates it. A value inside a property is read
    // from where its keys lead (DR-0065).
    let values = Values { stored, previous };
    let read = |slot: &Slot| values.read(slot, false, false);
    let read_old = |slot: &Slot| values.read(slot, true, false);
    // A list's member's value of another type is not there (FR-AUTO-091).
    let read_member = |slot: &Slot| values.read(slot, false, true);
    let read_member_old = |slot: &Slot| values.read(slot, true, true);
    let object = |fields: &BTreeMap<String, Slot>, read: &dyn Fn(&Slot) -> Value| {
        Value::Object(
            fields
                .iter()
                .map(|(field, slot)| (field.clone(), read(slot)))
                .collect(),
        )
    };
    let variable = |name: &str, handle: &Handle, old: bool| {
        let read: &dyn Fn(&Slot) -> Value = if old { &read_old } else { &read };
        match handle {
            Handle::Property { .. } => handle.slot(None).map_or(Value::Null, |slot| read(&slot)),
            Handle::Object { fields, .. } => object(fields, read),
            // Each member an object of its fields (DR-0065); `old` reads the
            // members the list held before the change (DR-0066).
            Handle::List { .. } => {
                let now = members.get(name);
                let (held, read): (_, &dyn Fn(&Slot) -> Value) = if old {
                    (lists.before.get(name).or(now), &read_member_old)
                } else {
                    (now, &read_member)
                };
                Value::Array(
                    held.into_iter()
                        .flatten()
                        .map(|member| object(member, read))
                        .collect(),
                )
            }
        }
    };
    let old = Value::Object(
        automation
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), variable(name, handle, true)))
            .collect(),
    );
    let handles = automation
        .context
        .iter()
        .map(|(name, handle)| (name.clone(), variable(name, handle, false), handle.ty()));
    let old_type = crate::dsl::Type::Record {
        fields: automation
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), handle.ty()))
            .collect(),
    };
    let mut bindings = Bindings::values(handles, now, &fired.script_value(), (old, old_type))
        .map_err(|error| Failure::one(Part::Definition, error))?;
    // Warm the thread-local Rhai engine and re-anchor trace start right before
    // execution so setup/cold-start time does not distort `steps[0]` or the
    // first expression step (`FR-AUTO-289`, `FR-AUTO-296`).
    engine::warm_engine();
    collector.reset_start();
    // Record trigger step for legacy shape-1 execution (`DR-0096`).
    let trig_start = collector.begin_step();
    let trig_label = match fired {
        Fired::Changed { handle } => format!("When {handle} changes"),
        Fired::Added { handle, .. } => format!("When {handle} gains items"),
        Fired::Removed { handle, .. } => format!("When {handle} loses items"),
        Fired::Schedule => "Schedule".to_owned(),
        Fired::Plugin { trigger, .. } => format!("Plugin {trigger}"),
        Fired::Rules { .. } => "Trigger".to_owned(),
    };
    collector.finish_step(
        trig_start,
        StepRecord {
            node_id: None,
            kind: TraceStepKind::Trigger,
            label: trig_label,
            status: TraceStepStatus::Ok,
            branch: None,
            input: None,
            output: Some(fired.script_value()),
            error: None,
            extra_plugin_us: 0,
        },
    );
    // What runs is what the checker typed: a typed `sum` is given the zero
    // of its type (FR-AUTO-102).
    // A plugin call runs as the call the run answers (DR-0073).
    let mut env = automation.env();
    // A run's error names its place in the expression as written (DR-0071
    // decision 11), not in what runs.
    let compile = |bindings: &Bindings, env: &crate::dsl::Env, part: Part, expression: &str| {
        let rewrite = crate::dsl::rewrite(expression, env, catalog);
        let ast = engine::compile(bindings, &rewrite.text)
            .map_err(|error| Failure::one(part, rewrite.written_message(expression, &error)))?;
        Ok::<_, Failure>(Compiled {
            ast,
            rewrite,
            written: expression.to_owned(),
        })
    };

    for (index, condition) in automation.conditions.iter().enumerate() {
        let part = Part::Condition(index);
        let start = collector.begin_step();
        let label = condition.trim().to_owned();
        crate::plugins::clear_step_calls();
        let compiled = match compile(&bindings, &env, part, condition) {
            Ok(c) => c,
            Err(failure) => {
                let msg = failure
                    .problems
                    .first()
                    .map_or_else(|| failure.to_string(), |p| p.message.clone());
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Condition,
                        label,
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(msg),
                        extra_plugin_us: 0,
                    },
                );
                return Err(failure);
            }
        };
        let evaluated = engine::evaluate_value(&mut bindings, &compiled.ast)
            .map_err(|error| compiled.error(&error));
        let calls = crate::plugins::take_step_calls();
        let plugin_us = calls
            .iter()
            .map(|c| c.duration_us)
            .fold(0_u64, u64::saturating_add);
        let value = match evaluated {
            Ok(val) => val,
            Err(error) => {
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Condition,
                        label,
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(error.clone()),
                        extra_plugin_us: plugin_us,
                    },
                );
                return Err(Failure::one(part, error));
            }
        };
        // FR-AUTO-011: a number that is not finite fails the run.
        if value.as_float().is_ok_and(|number| !number.is_finite()) {
            collector.finish_step(
                start,
                StepRecord {
                    node_id: None,
                    kind: TraceStepKind::Condition,
                    label,
                    status: TraceStepStatus::Error,
                    branch: None,
                    input: None,
                    output: Some(dynamic_preview(&value)),
                    error: Some("is not a finite number".to_owned()),
                    extra_plugin_us: plugin_us,
                },
            );
            return Err(Failure::one(part, "is not a finite number"));
        }
        let held = crate::dsl::truthy(&value);
        collector.finish_step(
            start,
            StepRecord {
                node_id: None,
                kind: TraceStepKind::Condition,
                label,
                status: TraceStepStatus::Ok,
                branch: Some(if held {
                    TraceBranch::True
                } else {
                    TraceBranch::False
                }),
                input: None,
                output: Some(Value::Bool(held)),
                error: None,
                extra_plugin_us: plugin_us,
            },
        );
        // FR-AUTO-189, FR-AUTO-191: any value is read as true or false at
        // the root, Rhai the checker does not read and `to_run` cannot
        // rewrite too.
        if !held {
            return Ok(Outcome::Skipped { condition: index });
        }
    }

    // Every write the actions ask for, in order, each value read from what
    // was stored when the run started; a For each asks for its writes item
    // by item (DR-0065).
    let mut planned: Vec<Planned> = Vec::new();
    for (index, action) in automation.then.iter().enumerate() {
        let part = Part::Action(index);
        match action {
            Action::Set { handle, value } | Action::Append { handle, value } => {
                let append = matches!(action, Action::Append { .. });
                let kind = if append {
                    TraceStepKind::Append
                } else {
                    TraceStepKind::Set
                };
                let label = if append {
                    format!("Append to {handle}")
                } else {
                    format!("Set {handle}")
                };
                let start = collector.begin_step();
                crate::plugins::clear_step_calls();
                let compiled = match compile(&bindings, &env, part, value) {
                    Ok(c) => c,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let evaluated = engine::evaluate(&mut bindings, &compiled.ast)
                    .map_err(|error| compiled.error(&error));
                let calls = crate::plugins::take_step_calls();
                let plugin_us = calls
                    .iter()
                    .map(|c| c.duration_us)
                    .fold(0_u64, u64::saturating_add);
                let value = match evaluated {
                    Ok(val) => val,
                    Err(error) => {
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(error.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(Failure::one(part, error));
                    }
                };
                let Some(slot) = automation.slot_at(handle) else {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: Some(value),
                            error: Some("names no value".to_owned()),
                            extra_plugin_us: plugin_us,
                        },
                    );
                    return Err(Failure::one(part, "names no value"));
                };
                let step_index = collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: None,
                        input: None,
                        output: Some(json!({ "target": handle, "value": &value })),
                        error: None,
                        extra_plugin_us: plugin_us,
                    },
                );
                planned.push(Planned {
                    part,
                    target: PlannedTarget::Slot(slot),
                    append,
                    value,
                    step_index,
                });
            }
            Action::ForEach { list, item, then } => {
                let start = collector.begin_step();
                let fail = |error: String| Failure::one(part, error);
                let Some(root) = crate::dsl::filtered_list(list) else {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind: TraceStepKind::ForEach,
                            label: "For each".to_owned(),
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some("goes through no list".to_owned()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(fail("goes through no list".to_owned()));
                };
                let label = format!("For each in {root}");
                let Some(Handle::List { fields, .. }) = automation.context.get(&root) else {
                    let msg = format!("'{root}' is no list");
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind: TraceStepKind::ForEach,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some(msg.clone()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(fail(msg));
                };
                let item_type = crate::dsl::Type::Record {
                    fields: fields
                        .iter()
                        .map(|(name, slot)| (name.clone(), slot.ty()))
                        .collect(),
                };
                let list_type = crate::dsl::Type::List {
                    item: Some(Box::new(item_type.clone())),
                };
                let kept = match compile(&bindings, &env, part, list) {
                    Ok(compiled) => compiled,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::ForEach,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: Some(json!({ "list": root })),
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let mut item_env = env.clone();
                item_env.insert(item.clone(), item_type.clone());
                let asts = match bindings.with_name(item, |bindings| {
                    then.iter()
                        .map(|inner| {
                            compile(bindings, &item_env, part, inner.value().unwrap_or_default())
                        })
                        .collect::<Result<Vec<_>, _>>()
                }) {
                    Ok(compiled) => compiled,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::ForEach,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: Some(json!({ "list": root })),
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let list_members = members.get(&root).map_or(&[][..], Vec::as_slice);
                let item_count = list_members.len();
                let mut matched_count: usize = 0;
                let mut write_count: usize = 0;
                let mut loop_plugin_us: u64 = 0;
                let planned_start = planned.len();
                for (number, member) in list_members.iter().enumerate() {
                    let at = |error: String| fail(format!("item {}: {error}", number + 1));
                    let entry = object(member, &read_member);
                    crate::plugins::clear_step_calls();
                    let narrowed = bindings
                        .with(
                            &root,
                            &Value::Array(vec![entry.clone()]),
                            &list_type,
                            |bindings| kept.evaluate(bindings),
                        )
                        .map_err(at);
                    let calls = crate::plugins::take_step_calls();
                    loop_plugin_us = loop_plugin_us.saturating_add(
                        calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add),
                    );
                    let narrowed = match narrowed {
                        Ok(val) => val,
                        Err(failure) => {
                            let msg = failure
                                .problems
                                .first()
                                .map_or_else(|| failure.to_string(), |p| p.message.clone());
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id: None,
                                    kind: TraceStepKind::ForEach,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: Some(json!({ "list": root, "item_count": item_count })),
                                    output: None,
                                    error: Some(msg),
                                    extra_plugin_us: loop_plugin_us,
                                },
                            );
                            return Err(failure);
                        }
                    };
                    if !matches!(&narrowed, Value::Array(items) if !items.is_empty()) {
                        continue;
                    }
                    matched_count += 1;
                    crate::plugins::clear_step_calls();
                    let values = bindings
                        .with(item, &entry, &item_type, |bindings| {
                            asts.iter()
                                .map(|compiled| compiled.evaluate(bindings))
                                .collect::<Result<Vec<_>, _>>()
                        })
                        .map_err(at);
                    let calls = crate::plugins::take_step_calls();
                    loop_plugin_us = loop_plugin_us.saturating_add(
                        calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add),
                    );
                    let values = match values {
                        Ok(val) => val,
                        Err(failure) => {
                            let msg = failure
                                .problems
                                .first()
                                .map_or_else(|| failure.to_string(), |p| p.message.clone());
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id: None,
                                    kind: TraceStepKind::ForEach,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: Some(json!({ "list": root, "item_count": item_count })),
                                    output: None,
                                    error: Some(msg),
                                    extra_plugin_us: loop_plugin_us,
                                },
                            );
                            return Err(failure);
                        }
                    };
                    for (inner, value) in then.iter().zip(values) {
                        let handle = inner.handle().unwrap_or_default();
                        let Some(slot) = (match split_path(handle) {
                            (name, Some(field)) if name == item => member.get(field).cloned(),
                            _ => automation.slot_at(handle),
                        }) else {
                            let failure = at(format!("'{handle}' names no value"));
                            let msg = failure
                                .problems
                                .first()
                                .map_or_else(|| failure.to_string(), |p| p.message.clone());
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id: None,
                                    kind: TraceStepKind::ForEach,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: Some(json!({ "list": root, "item_count": item_count })),
                                    output: None,
                                    error: Some(msg),
                                    extra_plugin_us: loop_plugin_us,
                                },
                            );
                            return Err(failure);
                        };
                        write_count += 1;
                        planned.push(Planned {
                            part,
                            target: PlannedTarget::Slot(slot),
                            append: matches!(inner, Action::Append { .. }),
                            value,
                            step_index: None,
                        });
                    }
                }
                let step_index = collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::ForEach,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: None,
                        input: Some(json!({ "list": root, "item_count": item_count })),
                        output: Some(json!({
                            "matched_count": matched_count,
                            "write_count": write_count,
                        })),
                        error: None,
                        extra_plugin_us: loop_plugin_us,
                    },
                );
                for entry in &mut planned[planned_start..] {
                    entry.step_index = step_index;
                }
            }
            // FR-AUTO-132 (DR-0073): the command is made once its turn
            // comes; the actions after it read its answer by its name.
            Action::Call { value, name } => {
                let start = collector.begin_step();
                crate::plugins::clear_step_calls();
                let compiled = match compile(&bindings, &env, part, value) {
                    Ok(compiled) => compiled,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::Call,
                                label: value.trim().to_owned(),
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let evaluated = crate::plugins::in_call_action(|| {
                    engine::evaluate_value(&mut bindings, &compiled.ast)
                })
                .map_err(|error| compiled.error(&error));
                let calls = crate::plugins::take_step_calls();
                let plugin_us = calls
                    .iter()
                    .map(|c| c.duration_us)
                    .fold(0_u64, u64::saturating_add);
                let label = calls
                    .first()
                    .map_or_else(|| value.trim().to_owned(), |c| c.display_name.clone());
                let step_input = calls
                    .first()
                    .filter(|c| !c.params.is_empty())
                    .map(|c| Value::Object(c.params.clone().into_iter().collect()));
                match evaluated {
                    Err(error) => {
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::Call,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: step_input,
                                output: None,
                                error: Some(error.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(Failure::one(part, error));
                    }
                    Ok(answer) => {
                        let output_preview = calls
                            .first()
                            .and_then(|c| c.output.clone())
                            .unwrap_or_else(|| dynamic_preview(&answer));
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::Call,
                                label,
                                status: TraceStepStatus::Ok,
                                branch: None,
                                input: step_input,
                                output: Some(output_preview),
                                error: None,
                                extra_plugin_us: plugin_us,
                            },
                        );
                        if let Some(name) = name {
                            let ty = crate::dsl::typed_with(value, &env, catalog);
                            bindings.bind(name, answer);
                            env.insert(name.clone(), ty);
                        }
                    }
                }
            }
        }
    }

    let mut combined = Combined::default();
    combine(automation, stored, planned, &mut combined, Some(collector))?;
    Ok(Outcome::Ran {
        writes: combined.writes(None, None),
    })
}

/// Validates and normalizes an entry object (`{ label, checked }`) appended
/// to a checklist block (`FR-AUTO-238`).
fn validate_table_row(value: Value, fields: &BTreeMap<String, Slot>) -> Result<Value, String> {
    let Value::Object(mut map) = value else {
        return Err("needs an object matching a table row".to_owned());
    };
    let mut normalized = serde_json::Map::new();
    for (dsl_key, slot) in fields {
        let col_id = slot.name.trim();
        if col_id.is_empty() {
            continue;
        }
        let raw = map.remove(dsl_key).or_else(|| map.remove(col_id));
        if let Some(raw_val) = raw
            && let Some(typed_cell) =
                values::cell_value(slot.value_type, slot.item_type, None, raw_val)?
        {
            normalized.insert(col_id.to_owned(), typed_cell);
        }
    }
    if let Some(unknown) = map.keys().next() {
        return Err(format!("has no column '{unknown}'"));
    }
    Ok(Value::Object(normalized))
}

fn validate_checklist_entry(value: Value) -> Result<Value, String> {
    let Value::Object(map) = value else {
        return Err("needs an object matching a checklist entry ({ label, checked })".to_owned());
    };
    let mut label = String::new();
    let mut checked = false;
    for (key, field_val) in map {
        match key.as_str() {
            "label" => match field_val {
                Value::String(text) => label = text,
                Value::Null => {}
                _ => return Err("needs 'label' to be text".to_owned()),
            },
            "checked" => match field_val {
                Value::Bool(tick) => checked = tick,
                Value::Null => {}
                _ => return Err("needs 'checked' to be true or false".to_owned()),
            },
            other => {
                return Err(format!(
                    "has no field '{other}' (a checklist entry has 'label' and 'checked')"
                ));
            }
        }
    }
    Ok(serde_json::json!({ "label": label, "checked": checked }))
}

/// The writes of a run so far: each value written whole, as the writes so
/// far leave it, in the order first written, plus any checklist entries
/// appended in order (`FR-AUTO-238`).
#[derive(Default)]
pub(crate) struct Combined {
    working: BTreeMap<Location, Option<Value>>,
    order: Vec<Location>,
    // The locations in `order`, so adding one stays O(log n) (FR-AUTO-092).
    ordered: BTreeSet<Location>,
    appended_entries: Vec<Write>,
}

impl Combined {
    /// The writes to make, of the values in `only` and appended checklist
    /// entries in `entries` when given.
    pub(crate) fn writes(
        &self,
        only: Option<&BTreeSet<Location>>,
        entries: Option<std::ops::Range<usize>>,
    ) -> Vec<Write> {
        let mut out: Vec<Write> = self
            .order
            .iter()
            .filter(|location| only.is_none_or(|only| only.contains(*location)))
            .filter_map(|location| {
                Some(Write {
                    document: location.document.clone(),
                    block: location.block.clone(),
                    property: location.property.clone(),
                    value: self.working.get(location)?.clone(),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                })
            })
            .collect();
        match entries {
            Some(range) => out.extend(self.appended_entries[range].iter().cloned()),
            None => out.extend(self.appended_entries.iter().cloned()),
        }
        out
    }
}

/// Makes `planned` on what `combined` and `stored` hold: the writes build
/// on each other, so the second append to a list adds to what the first
/// left. Gives the values written, whole, and the index range of checklist
/// entries appended by this batch.
#[expect(
    clippy::too_many_lines,
    reason = "validates and merges every PlannedTarget variant"
)]
pub(crate) fn combine(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    planned: Vec<Planned>,
    combined: &mut Combined,
    mut collector: Option<&mut TraceCollector<'_>>,
) -> Result<(BTreeSet<Location>, std::ops::Range<usize>), Failure> {
    let mut touched = BTreeSet::new();
    let entry_start = combined.appended_entries.len();
    for Planned {
        part,
        target,
        append,
        value,
        step_index,
    } in planned
    {
        let mut record_err = |msg: &str| {
            if let Some(collector) = collector.as_deref_mut() {
                if let Some(idx) = step_index {
                    collector.mark_step_error(idx, msg);
                } else {
                    let start = collector.begin_step();
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind: TraceStepKind::Write,
                            label: "Write".to_owned(),
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some(msg.to_owned()),
                            extra_plugin_us: 0,
                        },
                    );
                }
            }
        };
        let slot = match target {
            PlannedTarget::ChecklistEntry { block, location } => {
                if combined.appended_entries.len() >= MAX_MEMBERS {
                    let msg = format!(
                        "'{}' cannot add more than {MAX_MEMBERS} entries in one run",
                        automation.location_label(&location)
                    );
                    record_err(&msg);
                    return Err(Failure::one(part, msg));
                }
                let entry = match validate_checklist_entry(value) {
                    Ok(entry) => entry,
                    Err(error) => {
                        let msg = format!("'{}' {error}", automation.location_label(&location));
                        record_err(&msg);
                        return Err(Failure::one(part, msg));
                    }
                };
                combined.appended_entries.push(Write {
                    document: None,
                    block: Some(block),
                    property: String::new(),
                    value: Some(entry),
                    append_entry: true,
                    replace_checklist: false,
                    replace_table: false,
                });
                continue;
            }
            PlannedTarget::ChecklistReplace { block, location } => {
                let raw_items = match value {
                    Value::Array(items) => items,
                    Value::Null => Vec::new(),
                    _ => {
                        let msg = format!(
                            "'{}' needs a list of checklist entries ({{ label, checked }})",
                            automation.location_label(&location)
                        );
                        record_err(&msg);
                        return Err(Failure::one(part, msg));
                    }
                };
                if raw_items.len() > MAX_MEMBERS {
                    let msg = format!(
                        "'{}' cannot hold more than {MAX_MEMBERS} entries",
                        automation.location_label(&location)
                    );
                    record_err(&msg);
                    return Err(Failure::one(part, msg));
                }
                let mut entries = Vec::with_capacity(raw_items.len());
                for item in raw_items {
                    match validate_checklist_entry(item) {
                        Ok(entry) => entries.push(entry),
                        Err(error) => {
                            let msg = format!("'{}' {error}", automation.location_label(&location));
                            record_err(&msg);
                            return Err(Failure::one(part, msg));
                        }
                    }
                }
                combined.appended_entries.push(Write {
                    document: None,
                    block: Some(block),
                    property: String::new(),
                    value: Some(Value::Array(entries)),
                    append_entry: false,
                    replace_checklist: true,
                    replace_table: false,
                });
                continue;
            }
            PlannedTarget::TableReplace {
                block,
                location,
                fields,
            } => {
                let raw_items = match value {
                    Value::Array(items) => items,
                    Value::Null => Vec::new(),
                    _ => {
                        let msg = format!(
                            "'{}' needs a list of table rows",
                            automation.location_label(&location)
                        );
                        record_err(&msg);
                        return Err(Failure::one(part, msg));
                    }
                };
                if raw_items.len() > MAX_MEMBERS {
                    let msg = format!(
                        "'{}' cannot hold more than {MAX_MEMBERS} rows",
                        automation.location_label(&location)
                    );
                    record_err(&msg);
                    return Err(Failure::one(part, msg));
                }
                let mut rows = Vec::with_capacity(raw_items.len());
                for item in raw_items {
                    match validate_table_row(item, &fields) {
                        Ok(row) => rows.push(row),
                        Err(error) => {
                            let msg = format!("'{}' {error}", automation.location_label(&location));
                            record_err(&msg);
                            return Err(Failure::one(part, msg));
                        }
                    }
                }
                combined.appended_entries.push(Write {
                    document: None,
                    block: Some(block),
                    property: String::new(),
                    value: Some(Value::Array(rows)),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: true,
                });
                continue;
            }
            PlannedTarget::Slot(slot) => slot,
        };
        // The property is written whole: a value inside it is replaced
        // there, the dictionaries on the way kept (DR-0065).
        let location = slot.location();
        let whole = location.whole();
        let current = combined
            .working
            .get(&whole)
            .cloned()
            .unwrap_or_else(|| stored.get(&whole).cloned());
        let at = values::value_at(current.as_ref(), &location.path);
        let property = location
            .path
            .is_empty()
            .then_some(location.property.as_str());
        let next = if slot.is_entry_field() {
            // A checklist entry's bare field keeps its kind: it is set, never
            // removed or added to (DR-0066).
            if append {
                Err("is a field of a block: it is set, not added to".to_owned())
            } else {
                values::field_value(slot.value_type, current.as_ref(), value).map(Some)
            }
        } else if slot.is_typed_cell() && location.path.is_empty() {
            // A table row's cell field stores a typed property object, may be
            // cleared by `()`, and may be appended to when list-typed
            // (DR-0060 stage 3, FR-AUTO-224). Nested writes into a `dict` cell
            // (`!location.path.is_empty()`) fall through to `appended_value` /
            // `stored_value` and update the dict via `with_value_at`.
            if append {
                values::cell_appended_value(slot.value_type, slot.item_type, at, value).map(Some)
            } else {
                values::cell_value(slot.value_type, slot.item_type, at, value)
            }
        } else if append {
            values::appended_value(at, value).map(Some)
        } else {
            values::stored_value(property, at, value)
        }
        .and_then(|entry| values::with_value_at(current.as_ref(), &location.path, entry))
        .map_err(|error| {
            let msg = format!("'{}' {error}", automation.location_label(&location));
            record_err(&msg);
            Failure::one(part, msg)
        })?;
        if combined.ordered.insert(whole.clone()) {
            combined.order.push(whole.clone());
        }
        touched.insert(whole.clone());
        combined.working.insert(whole, next);
    }
    Ok((touched, entry_start..combined.appended_entries.len()))
}

/// Refuses members that are not the lists' (DR-0065): a list the context
/// does not hold, a member without the list's fields or with others, or
/// more than [`MAX_MEMBERS`].
fn check_members(automation: &Automation, members: &Members) -> Result<(), Failure> {
    for (name, list) in members {
        let Some((index, (_, handle))) = automation
            .context
            .iter()
            .enumerate()
            .find(|(_, (handle_name, _))| *handle_name == name)
        else {
            return Err(Failure::one(
                Part::Definition,
                format!("'{name}' is no list of this automation"),
            ));
        };
        let Handle::List { fields, .. } = handle else {
            return Err(Failure::one(
                Part::Context(index),
                format!("'{name}' is no list"),
            ));
        };
        if list.len() > MAX_MEMBERS {
            return Err(Failure::one(
                Part::Context(index),
                format!("'{name}' holds more than {MAX_MEMBERS} items"),
            ));
        }
        for member in list {
            if member.len() != fields.len()
                || fields.keys().any(|field| !member.contains_key(field))
            {
                return Err(Failure::one(
                    Part::Context(index),
                    format!("an item of '{name}' has not the list's fields"),
                ));
            }
        }
    }
    Ok(())
}
