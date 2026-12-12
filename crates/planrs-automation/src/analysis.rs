//! What an automation reads, watches, and writes, and where it runs, known
//! without running it (DR-0062, FR-AUTO-004–FR-AUTO-007). The editor shows
//! it, the core refuses an automation with problems, and the server finds
//! scheduled automations through it.

use std::collections::BTreeSet;

use serde::Serialize;

use crate::dsl::{PluginUse, Plugins, Type};
use crate::engine::{self, Bindings};
use crate::model::{Action, Automation, Location, Part, Trigger, split_path};
use crate::plugins::PluginCatalog;

/// The most handles, triggers, conditions, and actions one automation holds.
pub const MAX_HANDLES: usize = 32;
pub const MAX_TRIGGERS: usize = 16;
pub const MAX_CONDITIONS: usize = 16;
pub const MAX_ACTIONS: usize = 16;
/// The longest name and expression, in bytes; a value written in place in
/// an expression counts as written (DR-0070).
pub const MAX_NAME_BYTES: usize = 200;
pub const MAX_EXPRESSION_BYTES: usize = 2_048;

/// Properties an automation may not touch: they are not content (FR-DOC-001).
const STRUCTURAL_PROPERTIES: [&str; 4] = ["content_type", "folder", "parent", "source"];

/// Words a handle may not be named: Rhai's keywords and the names every
/// expression already has.
pub(crate) const RESERVED_NAMES: [&str; 35] = [
    "time", "old", "true", "false", "let", "const", "if", "else", "switch", "do", "while", "loop",
    "until", "for", "in", "continue", "break", "return", "throw", "try", "catch", "fn", "private",
    "import", "export", "as", "global", "this", "Fn", "call", "curry", "eval", "now", "today",
    "trigger",
];

/// What an automation does, as far as can be told without running it.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Analysis {
    /// Every trigger runs on the writer's device: it works offline.
    pub runs_offline: bool,
    /// A trigger only the server runs.
    pub needs_server: bool,
    /// The shortest interval among its schedules, in minutes; `None` when
    /// none is an interval (DR-0064).
    pub every_minutes: Option<u32>,
    /// The values a change to which runs it.
    pub watches: BTreeSet<Location>,
    /// The values its expressions may read.
    pub reads: BTreeSet<Location>,
    /// The values it writes.
    pub writes: BTreeSet<Location>,
    /// The other documents whose values it uses. An automation that uses
    /// none runs inside the write that triggers it; one that does runs
    /// beside it, on the same device (DR-0063).
    pub documents: BTreeSet<String>,
    /// The blocks whose lists it uses (DR-0065): their members are
    /// documents of their own, looked up on the device when it runs, or
    /// blocks inside it in this document (DR-0066).
    pub lists: BTreeSet<String>,
    /// The blocks of this document whose fields it uses (DR-0066).
    pub blocks: BTreeSet<String>,
    /// The plugin functions it calls, each by its installation's alias and
    /// its name (DR-0073): it then runs only on the server, on a schedule or
    /// plugin trigger.
    pub plugins: BTreeSet<(String, String)>,
    /// The plugin triggers its rules listen to, each by `(alias, trigger)`
    /// (`FR-AUTO-275`, `DR-0093`): runs only on the server when the plugin
    /// emits that event.
    pub plugin_triggers: BTreeSet<(String, String)>,
    /// The own-page `poll` block IDs watched for server-side deadline expiry
    /// (`FR-AUTO-306`, `DR-0102`).
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub poll_deadlines: BTreeSet<String>,
    /// Per-rule write locations for shape-2 automations, indexed by rule
    /// position (`FR-AUTO-175`, `FR-AUTO-248`, DR-0079).
    #[serde(skip)]
    pub(crate) rule_writes: Vec<BTreeSet<Location>>,
}

/// One reason an automation cannot run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    #[serde(flatten)]
    pub part: Part,
    pub message: String,
    /// The rule it is in, of an automation stored with rules (DR-0071
    /// decision 5); none for one stored with WHEN, IF, and THEN.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<usize>,
    /// The helper function it is in, when stored with functions (DR-0078,
    /// `FR-AUTO-241`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    /// Where in the part's document a run's failure comes from, in its
    /// positions (DR-0074 decision 9, `FR-AUTO-174`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub positions: Option<std::ops::Range<usize>>,
}

impl Problem {
    pub(crate) fn new(part: Part, message: impl Into<String>) -> Self {
        Self {
            part,
            message: message.into(),
            rule: None,
            function: None,
            positions: None,
        }
    }

    /// A problem of `part` of the rule at `rule`.
    pub(crate) fn in_rule(rule: usize, part: Part, message: impl Into<String>) -> Self {
        Self {
            rule: Some(rule),
            ..Self::new(part, message)
        }
    }

    /// A problem of `part` of the helper function named `function` (DR-0078).
    pub(crate) fn in_function(
        function: impl Into<String>,
        part: Part,
        message: impl Into<String>,
    ) -> Self {
        Self {
            function: Some(function.into()),
            ..Self::new(part, message)
        }
    }
}

pub(crate) fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name.len() <= 64
}

fn rule_actions_hold_nul(actions: &[crate::model::RuleAction]) -> bool {
    let trace_nul = |trace: &Option<crate::model::TraceMeta>| {
        trace
            .as_ref()
            .is_some_and(crate::model::trace_meta_holds_nul)
    };
    actions.iter().any(|action| match action {
        crate::model::RuleAction::Set { trace, .. }
        | crate::model::RuleAction::Append { trace, .. } => trace_nul(trace),
        crate::model::RuleAction::ForEach {
            item, then, trace, ..
        } => item.contains('\0') || trace_nul(trace) || rule_actions_hold_nul(then),
        crate::model::RuleAction::Call { name, trace, .. } => {
            name.as_deref().is_some_and(|text| text.contains('\0')) || trace_nul(trace)
        }
        crate::model::RuleAction::Let { name, trace, .. } => {
            name.contains('\0') || trace_nul(trace)
        }
        crate::model::RuleAction::If {
            condition,
            then,
            else_then,
            trace,
        } => {
            condition.holds_nul()
                || trace_nul(trace)
                || rule_actions_hold_nul(then)
                || rule_actions_hold_nul(else_then)
        }
        crate::model::RuleAction::Invoke { function, trace } => {
            function.contains('\0') || trace_nul(trace)
        }
    })
}

/// Whether any text of `automation` holds a NUL character.
fn holds_nul(automation: &Automation) -> bool {
    let nul = |text: &str| text.contains('\0');
    nul(&automation.name)
        || automation.context.iter().any(|(name, handle)| {
            let list = match handle {
                crate::Handle::List { block, fields, .. } => {
                    nul(block)
                        || fields.iter().any(|(field, slot)| {
                            nul(field)
                                || nul(&slot.name)
                                || slot.document.as_deref().is_some_and(nul)
                                || slot.block.as_deref().is_some_and(nul)
                                || slot.path.iter().any(|key| nul(key))
                        })
                }
                _ => false,
            };
            list || nul(name)
                || handle.slots().iter().any(|(field, slot)| {
                    field.is_some_and(nul)
                        || nul(&slot.name)
                        || slot.document.as_deref().is_some_and(nul)
                        || slot.block.as_deref().is_some_and(nul)
                        || slot.path.iter().any(|key| nul(key))
                })
        })
        || automation.when.iter().any(|trigger| match trigger {
            Trigger::Changed { handle }
            | Trigger::Added { handle }
            | Trigger::Removed { handle }
            | Trigger::BlockEvent { handle, .. } => nul(handle),
            Trigger::PollDeadline { handle, block } => nul(handle) || nul(block),
            Trigger::Schedule(_) => false,
            Trigger::Plugin {
                installation_id,
                trigger,
                args,
            } => nul(installation_id) || nul(trigger) || args.iter().any(|arg| nul(arg)),
        })
        || automation.conditions.iter().any(|condition| nul(condition))
        || automation
            .then
            .iter()
            .any(|action| action.texts().into_iter().any(nul))
        || automation.rules.iter().any(|rule| {
            rule.conditions
                .iter()
                .any(crate::model::ConditionExpr::holds_nul)
                || rule
                    .trigger_nodes
                    .iter()
                    .any(crate::model::trace_meta_holds_nul)
                || rule
                    .condition_nodes
                    .iter()
                    .flatten()
                    .any(crate::model::trace_meta_holds_nul)
                || rule_actions_hold_nul(&rule.then)
        })
        || automation
            .functions
            .iter()
            .any(|func| nul(&func.name) || rule_actions_hold_nul(&func.then))
}

/// The list variable a For each goes through (DR-0065): its name and its
/// handle, when `list` is one, or what `filter` keeps of one.
fn each_list<'a>(automation: &'a Automation, list: &str) -> Option<(String, &'a crate::Handle)> {
    // FR-AUTO-124: nothing longer than an expression is read.
    if list.len() > MAX_EXPRESSION_BYTES {
        return None;
    }
    let root = crate::dsl::filtered_list(list)?;
    let handle = automation.context.get(&root)?;
    matches!(handle, crate::Handle::List { .. }).then_some((root, handle))
}

/// Where an action writes (DR-0065): its value, or, in a For each, each
/// item's field (as the list's) and each other value.
fn written(automation: &Automation, action: &Action) -> Vec<Location> {
    match action {
        Action::Set { handle, .. } | Action::Append { handle, .. } => automation
            .slot_at(handle)
            .map_or_default(|slot| vec![slot.location()]),
        Action::ForEach { list, item, then } => {
            let list = each_list(automation, list);
            then.iter()
                .flat_map(|inner| {
                    let Some(handle) = inner.handle() else {
                        return Vec::new();
                    };
                    match (split_path(handle), &list) {
                        ((name, Some(field)), Some((_, list))) if name == item => {
                            list.list_locations(Some(field)).unwrap_or_default()
                        }
                        _ => written(automation, inner),
                    }
                })
                .collect()
        }
        Action::Call { .. } => Vec::new(),
    }
}

/// Why an addition to a block's field is refused (DR-0066): the field holds
/// one value of its own kind.
pub(crate) fn block_append(handle: &str) -> String {
    format!("adds to '{handle}', a field of a block, which holds one value: set it instead")
}

/// What an action is called in a message: the value it writes, or the
/// list a For each goes through.
fn action_target(action: &Action) -> &str {
    match action {
        Action::Set { handle, .. } | Action::Append { handle, .. } => handle,
        Action::ForEach { list, .. } => list,
        Action::Call { value, .. } => value,
    }
}

/// What the value of a set or an addition to a value of type `ty` must
/// give: the type for a set, the type of its items for an addition; none
/// where the write decides (FR-AUTO-018). An addition to no list is an
/// error.
pub(crate) fn expected_value(append: bool, handle: &str, ty: Type) -> Result<Option<Type>, String> {
    Ok(match (append, ty) {
        // A link, a colour, a page, a member, a place, and a dictionary
        // are written as text or as an object: the write decides whether
        // the value fits (FR-AUTO-018), not the checker.
        (_, Type::Any)
        | (
            false,
            Type::Url | Type::Color | Type::Reference | Type::User | Type::Coordinates | Type::Dict,
        ) => None,
        (true, Type::List { item }) => item.map(|item| *item),
        (true, ty) => {
            return Err(format!(
                "adds to '{handle}', which holds {} and not a list",
                ty.name()
            ));
        }
        (_, ty) => Some(ty),
    })
}

/// How an analysis reads the plugin calls of an automation's expressions,
/// and the calls it found (DR-0073).
struct Reading<'a> {
    plugins: Plugins<'a>,
    calls: Vec<PluginUse>,
}

/// Problems of one expression: Rhai the engine compiles against
/// `bindings`, and, as far as the DSL's checker reads it, of the type its
/// place needs (DR-0063).
fn check_expression(
    bindings: &Bindings,
    env: &crate::dsl::Env,
    part: Part,
    expression: &str,
    expected: Option<&Type>,
    reading: &mut Reading<'_>,
) -> Vec<Problem> {
    read_expression(bindings, env, part, (expression, expected, false), reading)
}

/// [`check_expression`]; `action` when the expression is a Call action's
/// value, one call of a plugin's command (FR-AUTO-131).
fn read_expression(
    bindings: &Bindings,
    env: &crate::dsl::Env,
    part: Part,
    (expression, expected, action): (&str, Option<&Type>, bool),
    reading: &mut Reading<'_>,
) -> Vec<Problem> {
    if expression.trim().is_empty() {
        return vec![Problem::new(part, "is empty")];
    }
    // FR-AUTO-124 (DR-0070): measured as written, chips included, before
    // anything scans it.
    if expression.len() > MAX_EXPRESSION_BYTES {
        return vec![Problem::new(
            part,
            format!("an expression holds at most {MAX_EXPRESSION_BYTES} bytes"),
        )];
    }
    // Values written in place run once the automation's values are derived
    // from them (DR-0070, package 2, which replaces this refusal); until
    // then a chip would read nothing, so no automation holds a chip or a
    // call of `old`. The scanner's other calls (`added`, `removed`,
    // `edited`, `user`, DR-0074 package E1) are refused here no more than
    // before: the checker reads them.
    if crate::dsl::scan(expression).iter().any(|found| {
        matches!(
            found.what,
            crate::dsl::What::Value(_)
                | crate::dsl::What::Column { .. }
                | crate::dsl::What::Old { .. }
        )
    }) {
        return vec![Problem::new(
            part,
            "values written in place cannot be saved yet: pick the value under What \
             and use its name",
        )];
    }
    // What runs is compiled: each plugin call as the run makes it
    // (DR-0073), each value read for truth through `truthy` (FR-AUTO-189);
    // Rhai's refusal is placed on the expression as written (DR-0071
    // decision 11).
    let rewrite = crate::dsl::rewrite(expression, env, reading.plugins.catalog);
    if let Err(error) = engine::compile(bindings, &rewrite.text) {
        return vec![Problem::new(
            part,
            rewrite.written_message(expression, &error),
        )];
    }
    let read = crate::dsl::read(expression, env, expected, reading.plugins, action);
    reading.calls.extend(read.calls);
    read.checked
        .diagnostics
        .into_iter()
        .filter(|diagnostic| diagnostic.severity == crate::dsl::Severity::Error)
        .map(|diagnostic| Problem::new(part, diagnostic.message))
        .collect()
}

/// The values a trigger watches; none for a schedule or a handle the
/// context does not name.
fn watched(automation: &Automation, trigger: &Trigger) -> Vec<Location> {
    match trigger {
        Trigger::Changed { handle } => {
            let mut locations = automation.locations_at(handle).unwrap_or_default();
            let (name, field) = split_path(handle);
            if field.is_none()
                && let Some(list @ crate::Handle::List { in_page: true, .. }) =
                    automation.context.get(name)
            {
                locations.extend(list.members_location());
            }
            locations
        }
        // A list of the page's blocks gets and loses members, which no
        // write reaches (DR-0066).
        Trigger::Added { handle } | Trigger::Removed { handle } => automation
            .context
            .get(handle.trim())
            .and_then(crate::Handle::members_location)
            .map_or_else(
                || {
                    automation
                        .slot_at(handle)
                        .map_or_default(|slot| vec![slot.location()])
                },
                |location| vec![location],
            ),
        Trigger::BlockEvent { handle, event } => {
            let Some(found) = automation.context.get(handle.trim()) else {
                return Vec::new();
            };
            if event.is_comments_event() {
                let mut locs = Vec::new();
                match event {
                    crate::model::BlockEventKind::CommentAdded
                    | crate::model::BlockEventKind::ReplyAdded => {
                        if let Some(members_loc) = found.members_location() {
                            locs.push(members_loc);
                        }
                    }
                    crate::model::BlockEventKind::LikeAdded
                    | crate::model::BlockEventKind::LikeRemoved => {
                        if let Some(field_locs) = found.list_locations(Some("likes")) {
                            locs.extend(field_locs);
                        }
                    }
                    crate::model::BlockEventKind::DislikeAdded
                    | crate::model::BlockEventKind::DislikeRemoved => {
                        if let Some(field_locs) = found.list_locations(Some("dislikes")) {
                            locs.extend(field_locs);
                        }
                    }
                    crate::model::BlockEventKind::ReactionAdded
                    | crate::model::BlockEventKind::ReactionRemoved => {
                        for field in ["likes", "dislikes", "reactions"] {
                            if let Some(field_locs) = found.list_locations(Some(field)) {
                                locs.extend(field_locs);
                            }
                        }
                    }
                    _ => {}
                }
                locs
            } else if let Some(block) = found.poll_block() {
                let field = match event {
                    crate::model::BlockEventKind::Closed => "closed",
                    _ => "options",
                };
                vec![Location::field(block.to_owned(), field.to_owned())]
            } else {
                Vec::new()
            }
        }
        Trigger::Schedule(_) | Trigger::Plugin { .. } | Trigger::PollDeadline { .. } => Vec::new(),
    }
}

/// Problems of a field of a block of the automation's own document named
/// `called` (DR-0066): a block with an id, no document beside it, no path
/// inside it, and a name no block's own key has.
fn block_field_problems(part: Part, called: &str, slot: &crate::model::Slot) -> Vec<Problem> {
    let mut problems = Vec::new();
    let name = slot.name.trim();
    if slot.document.is_some() {
        problems.push(Problem::new(
            part,
            format!("{called} names a block and a document: a block is this page's"),
        ));
    }
    if slot
        .block
        .as_deref()
        .is_some_and(|block| block.trim().is_empty())
    {
        problems.push(Problem::new(
            part,
            format!("{called} names a block with no id"),
        ));
    }
    if !slot.path.is_empty() {
        if !slot.typed && crate::model::ENTRY_FIELDS.contains(&name) {
            problems.push(Problem::new(
                part,
                format!(
                    "{called} names an entry inside a block's field, which holds no dictionary"
                ),
            ));
        } else if slot.path.iter().any(String::is_empty) {
            problems.push(Problem::new(
                part,
                format!("{called} names an entry with no key"),
            ));
        }
    }
    if name.is_empty() {
        problems.push(Problem::new(part, format!("{called} names no field")));
    } else if crate::model::BLOCK_KEYS.contains(&name) {
        problems.push(Problem::new(
            part,
            format!("'{name}' is no field of a block an automation may touch"),
        ));
    }
    problems
}

fn trigger_handle(trigger: &Trigger) -> &str {
    match trigger {
        Trigger::Changed { handle }
        | Trigger::Added { handle }
        | Trigger::Removed { handle }
        | Trigger::BlockEvent { handle, .. }
        | Trigger::PollDeadline { handle, .. } => handle,
        Trigger::Schedule(_) | Trigger::Plugin { .. } => "",
    }
}

/// FR-AUTO-063, FR-AUTO-064: what keeps `automation` (stored under `id`)
/// from being saved beside the other automations of its document: a trigger
/// that watches a value it writes itself, or one another enabled automation
/// writes, or an action that writes a value another enabled automation
/// watches. A disabled automation, or one that cannot run, writes and
/// watches nothing, so it conflicts with none.
#[must_use]
pub fn conflicts(
    id: &str,
    automation: &Automation,
    others: &[(String, Automation)],
) -> Vec<Problem> {
    if !automation.enabled {
        return Vec::new();
    }
    let others: Vec<(&Automation, Analysis)> = others
        .iter()
        .filter(|(other_id, other)| other_id != id && other.enabled)
        .filter_map(|(_, other)| analyze(other).ok().map(|analysis| (other, analysis)))
        .collect();
    let name = |other: &Automation| {
        let name = other.name.trim();
        if name.is_empty() {
            "another automation".to_owned()
        } else {
            format!("“{name}”")
        }
    };
    let mut problems = Vec::new();
    // FR-AUTO-175, FR-AUTO-248 (DR-0079): same-rule in-place modification is
    // allowed because an automation's writes trigger nothing (FR-AUTO-013),
    // while cross-rule watch/write overlap inside one automation is refused so
    // one rule cannot trigger or cycle with another.
    if !automation.rules.is_empty()
        && let Ok(own) = analyze(automation)
    {
        for (rule_index, rule) in automation.rules.iter().enumerate() {
            for &trigger_index in &rule.triggers {
                let Some(trigger) = automation.when.get(trigger_index) else {
                    continue;
                };
                let watches = watched(automation, trigger);
                if let Some((other_rule, location)) =
                    own.rule_writes
                        .iter()
                        .enumerate()
                        .find_map(|(other_rule, writes)| {
                            if other_rule == rule_index {
                                return None;
                            }
                            watches
                                .iter()
                                .find(|location| {
                                    writes.iter().any(|written| written.overlaps(location))
                                })
                                .map(|location| (other_rule, location))
                        })
                {
                    problems.push(Problem::in_rule(
                        rule_index,
                        Part::Header,
                        format!(
                            "watches '{}', which rule {} writes: one rule would run another",
                            automation.location_label(location),
                            other_rule + 1
                        ),
                    ));
                    break;
                }
            }
        }
    }
    for (index, trigger) in automation.when.iter().enumerate() {
        let watches = watched(automation, trigger);
        if let Some((other, _)) = others.iter().find(|(_, analysis)| {
            watches.iter().any(|location| {
                analysis
                    .writes
                    .iter()
                    .any(|written| written.overlaps(location))
            })
        }) {
            problems.push(Problem::new(
                Part::Trigger(index),
                format!(
                    "watches '{}', which {} writes: one automation would run another",
                    trigger_handle(trigger),
                    name(other)
                ),
            ));
        }
    }
    // An automation stored with rules: each value its rules write.
    if !automation.rules.is_empty()
        && let Ok(own) = analyze(automation)
        && let Some((location, other)) = own.writes.iter().find_map(|location| {
            others
                .iter()
                .find(|(_, analysis)| {
                    analysis
                        .watches
                        .iter()
                        .any(|watched| watched.overlaps(location))
                })
                .map(|(other, _)| (location, other))
        })
    {
        problems.push(Problem::new(
            Part::Definition,
            format!(
                "writes '{}', which {} watches: one automation would run another",
                automation.location_label(location),
                name(other)
            ),
        ));
    }
    for (index, action) in automation.then.iter().enumerate() {
        // A For each's writes each by its target, in each item.
        let writes: Vec<(String, Vec<Location>)> = match action {
            Action::ForEach { list, item, then } => then
                .iter()
                .map(|inner| {
                    let only = Action::ForEach {
                        list: list.clone(),
                        item: item.clone(),
                        then: vec![inner.clone()],
                    };
                    (
                        format!("'{}' in each item", inner.handle().unwrap_or_default()),
                        written(automation, &only),
                    )
                })
                .collect(),
            _ => vec![(
                format!("'{}'", action_target(action)),
                written(automation, action),
            )],
        };
        for (target, locations) in writes {
            if let Some((other, _)) = others.iter().find(|(_, analysis)| {
                analysis
                    .watches
                    .iter()
                    .any(|watched| locations.iter().any(|location| watched.overlaps(location)))
            }) {
                problems.push(Problem::new(
                    Part::Action(index),
                    format!(
                        "writes {target}, which {} watches: one automation would run another",
                        name(other)
                    ),
                ));
                break;
            }
        }
    }
    problems
        .into_iter()
        .map(|problem| crate::rules::trigger_problem(automation, problem))
        .collect()
}

/// Checks `automation` and tells what it does, its plugin calls by the
/// catalog set last ([`crate::plugins::catalog`]); every problem found is
/// returned, not only the first.
pub fn analyze(automation: &Automation) -> Result<Analysis, Vec<Problem>> {
    analyze_with(automation, &crate::plugins::catalog())
}

/// [`analyze`], its plugin calls by `catalog` (FR-AUTO-130): an alias or a
/// function it lacks is a problem.
pub fn analyze_with(
    automation: &Automation,
    catalog: &PluginCatalog,
) -> Result<Analysis, Vec<Problem>> {
    analyze_in(
        automation,
        Plugins {
            catalog,
            lenient: false,
        },
    )
}

/// [`analyze`] as the server reads a stored automation (FR-AUTO-021):
/// whatever plugins are installed now, a plugin call is no problem by
/// itself and gives a value not known, so an automation is not forgotten
/// while its plugin is off; its run then fails at the call
/// (FR-AUTO-137). Every other problem is one, a plugin used with a
/// change trigger too (FR-AUTO-133).
pub fn analyze_stored(automation: &Automation) -> Result<Analysis, Vec<Problem>> {
    analyze_in(
        automation,
        Plugins {
            catalog: &PluginCatalog::default(),
            lenient: true,
        },
    )
}

/// [`analyze`], its plugin calls read as `plugins` says.
pub(crate) fn analyze_in(
    automation: &Automation,
    plugins: Plugins<'_>,
) -> Result<Analysis, Vec<Problem>> {
    let mut problems = Vec::new();
    let mut analysis = Analysis::default();

    let name = automation.name.trim();
    if name.is_empty() {
        problems.push(Problem::new(Part::Definition, "needs a name"));
    } else if name.len() > MAX_NAME_BYTES {
        problems.push(Problem::new(
            Part::Definition,
            format!("a name holds at most {MAX_NAME_BYTES} bytes"),
        ));
    }
    let rules = !automation.rules.is_empty() || !automation.functions.is_empty();
    for (count, limit, what) in [
        (
            automation.context.len() + automation.other_page_values.len(),
            MAX_HANDLES,
            "values",
        ),
        (automation.when.len(), MAX_TRIGGERS, "triggers"),
        (automation.conditions.len(), MAX_CONDITIONS, "conditions"),
        (automation.then.len(), MAX_ACTIONS, "actions"),
    ] {
        // An automation stored with rules counts its rules and their
        // events (FR-AUTO-152), and its derived values (MAX_HANDLES).
        if count > limit && (!rules || what == "values") {
            problems.push(Problem::new(
                Part::Definition,
                format!("holds at most {limit} {what}"),
            ));
        }
    }
    if holds_nul(automation) {
        // The server stores definitions as PostgreSQL `jsonb`, which holds
        // no NUL character; one would keep the update from being stored.
        problems.push(Problem::new(
            Part::Definition,
            "holds a NUL character, which no text may hold",
        ));
    }
    if automation.when.is_empty() && !rules {
        problems.push(Problem::new(Part::Definition, "needs a trigger: WHEN"));
    }
    if automation.then.is_empty() && !rules {
        problems.push(Problem::new(Part::Definition, "needs an action: THEN"));
    }

    for (index, (name, handle)) in automation.context.iter().enumerate() {
        let part = Part::Context(index);
        // A derived value's name is generated from its ids (DR-0070).
        if rules {
            // Nothing to check of its name.
        } else if !is_identifier(name) {
            problems.push(Problem::new(
                part,
                format!("'{name}' is no name: letters, digits, and _, not first a digit"),
            ));
        } else if RESERVED_NAMES.contains(&name.as_str())
            || name.starts_with("__")
            || !engine::usable_name(name)
        {
            problems.push(Problem::new(part, format!("'{name}' is a reserved word")));
        }
        // A list: its block, and each field's property, or a block's field,
        // in a member.
        if let crate::Handle::List {
            block,
            fields,
            in_page,
            ..
        } = handle
        {
            if block.trim().is_empty() {
                problems.push(Problem::new(part, format!("'{name}' names no block")));
            } else {
                analysis.lists.insert(block.trim().to_owned());
            }
            if fields.is_empty() {
                problems.push(Problem::new(part, format!("'{name}' holds no field")));
            }
            for (field, slot) in fields {
                let called = format!("'{name}.{field}'");
                if !is_identifier(field) {
                    problems.push(Problem::new(
                        part,
                        format!("{called} is no name: letters, digits, and _, not first a digit"),
                    ));
                }
                // Where each member keeps it is the member's: the list names
                // neither a document nor a block (DR-0066).
                if slot.document.is_some() || slot.block.is_some() {
                    problems.push(Problem::new(
                        part,
                        format!("{called} names a document or a block: each item is its own"),
                    ));
                }
                let property = slot.name.trim();
                if *in_page {
                    problems.extend(block_field_problems(
                        part,
                        &called,
                        &crate::model::Slot {
                            document: None,
                            block: None,
                            ..slot.clone()
                        },
                    ));
                } else if property.is_empty() {
                    problems.push(Problem::new(part, format!("{called} names no property")));
                } else if STRUCTURAL_PROPERTIES.contains(&property) {
                    problems.push(Problem::new(
                        part,
                        format!("'{property}' is not content an automation may touch"),
                    ));
                } else if slot.path.iter().any(String::is_empty) {
                    problems.push(Problem::new(
                        part,
                        format!("{called} names an entry with no key"),
                    ));
                }
            }
            if let Some(locations) = handle.list_locations(None) {
                analysis.reads.extend(locations);
            }
            continue;
        }
        let slots = handle.slots();
        if slots.is_empty() {
            problems.push(Problem::new(part, format!("'{name}' holds no value")));
        }
        for (field, slot) in slots {
            let called =
                field.map_or_else(|| format!("'{name}'"), |field| format!("'{name}.{field}'"));
            if field.is_some_and(|field| !is_identifier(field)) {
                problems.push(Problem::new(
                    part,
                    format!("{called} is no name: letters, digits, and _, not first a digit"),
                ));
            }
            let location = slot.location();
            if slot
                .document
                .as_deref()
                .is_some_and(|document| document.trim().is_empty())
            {
                problems.push(Problem::new(
                    part,
                    format!("{called} names a document with no id"),
                ));
            }
            // A field of a block of this page (DR-0066).
            if slot.is_block_field() {
                let found = block_field_problems(part, &called, &slot);
                if found.is_empty() {
                    if let Some(block) = &location.block {
                        analysis.blocks.insert(block.clone());
                    }
                    analysis.reads.insert(location);
                }
                problems.extend(found);
                continue;
            }
            if location.property.is_empty() {
                problems.push(Problem::new(part, format!("{called} names no property")));
            } else if location.path.iter().any(String::is_empty) {
                problems.push(Problem::new(
                    part,
                    format!("{called} names an entry with no key"),
                ));
            } else if STRUCTURAL_PROPERTIES.contains(&location.property.as_str()) {
                problems.push(Problem::new(
                    part,
                    format!(
                        "'{}' is not content an automation may touch",
                        location.property
                    ),
                ));
            } else {
                if let Some(document) = &location.document {
                    analysis.documents.insert(document.clone());
                }
                analysis.reads.insert(location);
            }
        }
    }
    for location in automation.other_page_values.values() {
        if let Some(document) = &location.document {
            analysis.documents.insert(document.clone());
        }
    }

    let mut on_device = 0;
    for (index, trigger) in automation.when.iter().enumerate() {
        let part = Part::Trigger(index);
        match trigger {
            Trigger::Changed { handle } => {
                on_device += 1;
                match automation.locations_at(handle) {
                    Some(locations) => {
                        analysis.watches.extend(locations);
                        let (name, field) = split_path(handle);
                        if field.is_none()
                            && let Some(list @ crate::Handle::List { in_page: true, .. }) =
                                automation.context.get(name)
                        {
                            analysis.watches.extend(list.members_location());
                        }
                    }
                    None => problems.push(Problem::new(
                        part,
                        format!("watches '{handle}', which the context does not name"),
                    )),
                }
            }
            Trigger::Added { handle } | Trigger::Removed { handle } => {
                on_device += 1;
                // A list of the page's blocks gets and loses members: the
                // device that changes it knows which (DR-0066). A list of
                // other documents does not.
                match automation.context.get(handle.trim()) {
                    Some(list @ crate::Handle::List { in_page: true, .. }) => {
                        analysis.watches.extend(list.members_location());
                        continue;
                    }
                    Some(crate::Handle::List { .. }) => {
                        problems.push(Problem::new(
                            part,
                            format!(
                                "'{handle}' is a list of other pages: only a list of this page's entries or rows gets and loses items"
                            ),
                        ));
                        continue;
                    }
                    _ => {}
                }
                // One list or dictionary: what was added or removed is
                // told from what it held before (FR-AUTO-056).
                match automation.slot_at(handle) {
                    Some(slot) => {
                        if !matches!(slot.ty(), Type::List { .. } | Type::Dict | Type::Any) {
                            problems.push(Problem::new(
                                part,
                                format!(
                                    "'{handle}' is {}: only a list or a dictionary gets and loses items",
                                    slot.ty().name()
                                ),
                            ));
                        }
                        analysis.watches.insert(slot.location());
                    }
                    None => problems.push(Problem::new(
                        part,
                        format!("watches '{handle}', which the context does not name as one value"),
                    )),
                }
            }
            Trigger::Schedule(schedule) => {
                analysis.needs_server = true;
                match schedule.rule() {
                    // FR-AUTO-069: a schedule the server could not read.
                    Err(problem) => problems.push(Problem::new(part, problem)),
                    Ok(crate::schedule::Rule::Every(minutes)) => {
                        analysis.every_minutes = Some(
                            analysis
                                .every_minutes
                                .map_or(minutes, |shortest| shortest.min(minutes)),
                        );
                    }
                    Ok(_) => {}
                }
            }
            Trigger::Plugin {
                installation_id,
                trigger,
                ..
            } => {
                analysis.needs_server = true;
                analysis
                    .plugin_triggers
                    .insert((installation_id.clone(), trigger.clone()));
                if !rules && !plugins.lenient {
                    match plugins.catalog.plugin(installation_id) {
                        None => problems.push(Problem::new(
                            part,
                            "This plugin is not installed or is turned off",
                        )),
                        Some(plugin) if plugin.triggers.iter().all(|t| t.name != *trigger) => {
                            problems.push(Problem::new(
                                part,
                                format!("plugin ‘{}’ has no trigger ‘{trigger}’", plugin.name),
                            ));
                        }
                        Some(_) => {}
                    }
                }
            }
            Trigger::BlockEvent { handle, event } => {
                on_device += 1;
                match automation.context.get(handle.trim()) {
                    Some(found) if event.is_comments_event() && found.is_comments_in_page() => {
                        analysis.watches.extend(watched(automation, trigger));
                    }
                    Some(found) if event.is_poll_event() && found.is_poll_in_page() => {
                        analysis.watches.extend(watched(automation, trigger));
                    }
                    Some(_) => problems.push(Problem::new(
                        part,
                        format!("'{handle}' does not support the .{} event", event.as_str()),
                    )),
                    None => problems.push(Problem::new(
                        part,
                        format!("watches '{handle}', which the context does not name"),
                    )),
                }
            }
            Trigger::PollDeadline { handle, block } => {
                analysis.needs_server = true;
                let resolved_block = automation
                    .context
                    .get(handle.trim())
                    .and_then(crate::Handle::poll_block)
                    .map(str::to_owned)
                    .or_else(|| (!block.trim().is_empty()).then(|| block.trim().to_owned()));
                if let Some(block_id) = resolved_block {
                    analysis.poll_deadlines.insert(block_id.clone());
                    analysis.blocks.insert(block_id);
                } else {
                    problems.push(Problem::new(
                        part,
                        format!("watches deadline of '{handle}', which names no poll block"),
                    ));
                }
                if let Some(found) = automation.context.get(handle.trim())
                    && !found.is_poll_in_page()
                {
                    problems.push(Problem::new(
                        part,
                        format!("'{handle}' is not a poll block"),
                    ));
                } else if !rules && !automation.context.contains_key(handle.trim()) {
                    problems.push(Problem::new(
                        part,
                        format!("watches '{handle}', which the context does not name"),
                    ));
                }
            }
        }
    }
    analysis.runs_offline = !automation.when.is_empty() && on_device == automation.when.len();
    // An automation stored with rules is told so rule by rule
    // (crate::rules::check_rules).
    if automation.uses_other_documents() && !rules {
        // The server runs a schedule or plugin trigger on the automation's own
        // document: its properties and its blocks' fields (DR-0066); values of
        // other documents are read and written on the device.
        for (index, trigger) in automation.when.iter().enumerate() {
            if matches!(trigger, Trigger::Schedule(_)) {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    "a schedule can use only this page's own values, not another page's",
                ));
            } else if matches!(trigger, Trigger::Plugin { .. }) {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    "a plugin trigger can use only this page's own values, not another page's",
                ));
            } else if matches!(trigger, Trigger::PollDeadline { .. }) {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    "a poll deadline can use only this page's own values, not another page's",
                ));
            }
        }
    }

    let mut bindings = Bindings::names(automation.context.keys().map(String::as_str));
    let mut env = automation.env();
    let mut reading = Reading {
        plugins,
        calls: Vec::new(),
    };
    if rules {
        crate::rules::check_rules(automation, plugins, &mut analysis, &mut problems);
    }
    // FR-AUTO-189 (DR-0071): a condition reads any value as true or false.
    for (index, condition) in automation.conditions.iter().enumerate() {
        problems.extend(check_expression(
            &bindings,
            &env,
            Part::Condition(index),
            condition,
            None,
            &mut reading,
        ));
    }
    for (index, action) in automation.then.iter().enumerate() {
        let part = Part::Action(index);
        let (handle, value) = match action {
            Action::Set { handle, value } | Action::Append { handle, value } => (handle, value),
            Action::ForEach { list, item, then } => {
                problems.extend(check_for_each(
                    automation,
                    &mut bindings,
                    &env,
                    part,
                    (list, item, then),
                    &mut reading,
                ));
                analysis.writes.extend(written(automation, action));
                continue;
            }
            // FR-AUTO-131, FR-AUTO-132: one call of a command; the actions
            // after it read its answer by its name.
            Action::Call { value, name } => {
                problems.extend(read_expression(
                    &bindings,
                    &env,
                    part,
                    (value, None, true),
                    &mut reading,
                ));
                if let Some(name) = name {
                    if let Some(problem) = answer_name_problem(name, &env, plugins) {
                        problems.push(Problem::new(part, problem));
                    } else {
                        let ty = crate::dsl::typed_with(value, &env, plugins.catalog);
                        bindings.bind(name, rhai::Dynamic::UNIT);
                        env.insert(name.clone(), ty);
                    }
                }
                continue;
            }
        };
        let Some(slot) = automation.slot_at(handle) else {
            problems.extend(check_expression(
                &bindings,
                &env,
                part,
                value,
                None,
                &mut reading,
            ));
            problems.push(Problem::new(
                part,
                format!(
                    "{} '{handle}', which the context does not name as one value",
                    if matches!(action, Action::Set { .. }) {
                        "sets"
                    } else {
                        "adds to"
                    },
                ),
            ));
            continue;
        };
        if matches!(action, Action::Append { .. }) && slot.is_entry_field() {
            problems.push(Problem::new(part, block_append(handle)));
        }
        let expected = expected_value(matches!(action, Action::Append { .. }), handle, slot.ty())
            .unwrap_or_else(|problem| {
                problems.push(Problem::new(part, problem));
                None
            });
        problems.extend(check_expression(
            &bindings,
            &env,
            part,
            value,
            expected.as_ref(),
            &mut reading,
        ));
        analysis.writes.insert(slot.location());
    }

    // FR-AUTO-133 (DR-0073, DR-0093, DR-0095): an automation that calls a
    // plugin runs on the server, on a schedule or plugin trigger only, so no
    // device meets a plugin call.
    analysis.plugins.extend(
        reading
            .calls
            .iter()
            .map(|call| (call.installation_id.clone(), call.function.clone())),
    );
    if let Some((installation_id, function)) = analysis.plugins.first() {
        analysis.needs_server = true;
        analysis.runs_offline = false;
        let plugin_label = plugins
            .catalog
            .plugin(installation_id)
            .map_or("a missing plugin", |plugin| plugin.name.as_str());
        for (index, trigger) in automation.when.iter().enumerate() {
            if trigger.runs_on_device() {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    format!(
                        "calls {plugin_label}.{function}: a plugin can only be used on a schedule or plugin trigger"
                    ),
                ));
            }
        }
    }

    if problems.is_empty() {
        Ok(analysis)
    } else {
        Err(problems
            .into_iter()
            .map(|problem| crate::rules::trigger_problem(automation, problem))
            .collect())
    }
}

/// Why a Call action's answer may not be called `name` (FR-AUTO-132): it
/// must be a name, none of the language's, none the automation's
/// expressions already read, and no plugin's alias.
pub(crate) fn answer_name_problem(
    name: &str,
    env: &crate::dsl::Env,
    _plugins: Plugins<'_>,
) -> Option<String> {
    if !is_identifier(name) {
        Some(format!(
            "'{name}' is no name for the answer: letters, digits, and _, not first a digit"
        ))
    } else if RESERVED_NAMES.contains(&name) || name.starts_with("__") || !engine::usable_name(name)
    {
        Some(format!("'{name}' is a reserved word"))
    } else if env.contains_key(name) {
        Some(format!(
            "'{name}' is a name this automation has; call the answer something else"
        ))
    } else {
        None
    }
}

/// FR-AUTO-083 (DR-0065): a For each goes through a list of the automation,
/// or what `filter` keeps of it; calls its item a name of its own; and
/// sets or adds to the item's fields or the context's single values, each
/// value typed with the item in scope. It holds no For each.
fn check_for_each(
    automation: &Automation,
    bindings: &mut Bindings,
    env: &crate::dsl::Env,
    part: Part,
    (list, item, then): (&str, &str, &[Action]),
    reading: &mut Reading<'_>,
) -> Vec<Problem> {
    // FR-AUTO-124: a list longer than an expression is told so, and
    // nothing more is read of it.
    if list.len() > MAX_EXPRESSION_BYTES {
        return check_expression(bindings, env, part, list, None, reading);
    }
    let mut problems = Vec::new();
    let Some((
        _,
        crate::Handle::List {
            fields, in_page, ..
        },
    )) = each_list(automation, list)
    else {
        problems.extend(check_expression(bindings, env, part, list, None, reading));
        problems.push(Problem::new(
            part,
            format!(
                "goes through '{}', which is no list of this automation or what filter keeps of one",
                list.trim()
            ),
        ));
        return problems;
    };
    problems.extend(check_expression(bindings, env, part, list, None, reading));
    if !is_identifier(item) {
        problems.push(Problem::new(
            part,
            format!("'{item}' is no name for the item: letters, digits, and _, not first a digit"),
        ));
        return problems;
    }
    if RESERVED_NAMES.contains(&item)
        || !engine::usable_name(item)
        || automation.context.contains_key(item)
    {
        problems.push(Problem::new(
            part,
            format!("'{item}' is a name this automation has; call the item something else"),
        ));
        return problems;
    }
    if then.is_empty() {
        problems.push(Problem::new(part, "writes nothing in each item"));
    } else if then.len() > MAX_ACTIONS {
        problems.push(Problem::new(
            part,
            format!("writes at most {MAX_ACTIONS} values in each item"),
        ));
    }
    let mut env = env.clone();
    env.insert(
        item.to_owned(),
        Type::Record {
            fields: fields
                .iter()
                .map(|(name, slot)| (name.clone(), slot.ty()))
                .collect(),
        },
    );
    for (step, inner) in then.iter().enumerate() {
        let at = |message: String| Problem::new(part, format!("in each item, {message}"));
        let (handle, value) = match inner {
            Action::Set { handle, value } | Action::Append { handle, value } => (handle, value),
            Action::ForEach { .. } => {
                problems.push(at(format!(
                    "write {} is a For each: one cannot hold another",
                    step + 1
                )));
                continue;
            }
            // DR-0073: a plugin is not called in each item yet.
            Action::Call { .. } => {
                problems.push(at(format!(
                    "write {} is a Call: a plugin's command is not made in each item yet",
                    step + 1
                )));
                continue;
            }
        };
        let target = match split_path(handle) {
            (name, field) if name == item => {
                field.and_then(|field| fields.get(field)).map(|slot| {
                    (
                        slot.ty(),
                        *in_page
                            && !slot.typed
                            && crate::model::ENTRY_FIELDS.contains(&slot.name.trim()),
                    )
                })
            }
            _ => automation
                .slot_at(handle)
                .map(|slot| (slot.ty(), slot.is_entry_field())),
        };
        let Some((ty, of_block)) = target else {
            problems.push(at(format!(
                "'{handle}' is neither a field of '{item}' nor one value of this automation"
            )));
            continue;
        };
        if of_block && matches!(inner, Action::Append { .. }) {
            problems.push(at(block_append(handle)));
        }
        let expected = match expected_value(matches!(inner, Action::Append { .. }), handle, ty) {
            Ok(expected) => expected,
            Err(problem) => {
                problems.push(at(problem));
                None
            }
        };
        let found = bindings.with_name(item, |bindings| {
            check_expression(bindings, &env, part, value, expected.as_ref(), reading)
        });
        problems.extend(found.into_iter().map(|problem| at(problem.message)));
    }
    problems
}
