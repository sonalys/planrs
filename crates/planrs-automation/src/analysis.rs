use std::collections::BTreeSet;

use serde::Serialize;

use crate::dsl::{PluginUse, Plugins, Type};
use crate::engine::{self, Bindings};
use crate::model::{Action, Automation, BlockEventKind, Location, Part, Trigger, split_path};
use crate::plugins::PluginCatalog;
use crate::triggers::{AutomationTriggerSubscription, TriggerOwnerKind, TriggerRegistry};
pub const MAX_HANDLES: usize = 32;
pub const MAX_TRIGGERS: usize = 16;
pub const MAX_CONDITIONS: usize = 16;
pub const MAX_ACTIONS: usize = 16;
pub const MAX_NAME_BYTES: usize = 200;
pub const MAX_EXPRESSION_BYTES: usize = 2_048;
const STRUCTURAL_PROPERTIES: [&str; 6] = [
    "content_type",
    "folder",
    "parent",
    "owner_user_id",
    "source",
    "width",
];
pub(crate) const RESERVED_NAMES: [&str; 35] = [
    "time", "old", "true", "false", "let", "const", "if", "else", "switch", "do", "while", "loop",
    "until", "for", "in", "continue", "break", "return", "throw", "try", "catch", "fn", "private",
    "import", "export", "as", "global", "this", "Fn", "call", "curry", "eval", "now", "today",
    "trigger",
];
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Analysis {
    pub runs_offline: bool,
    pub needs_server: bool,
    pub every_minutes: Option<u32>,
    pub watches: BTreeSet<Location>,
    pub reads: BTreeSet<Location>,
    pub writes: BTreeSet<Location>,
    pub documents: BTreeSet<String>,
    pub lists: BTreeSet<String>,
    pub blocks: BTreeSet<String>,
    pub plugins: BTreeSet<(String, String)>,
    pub plugin_triggers: BTreeSet<(String, String)>,
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub trigger_subscriptions: BTreeSet<AutomationTriggerSubscription>,
    #[serde(skip)]
    pub(crate) rule_writes: Vec<BTreeSet<Location>>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    #[serde(flatten)]
    pub part: Part,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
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
    pub(crate) fn in_rule(rule: usize, part: Part, message: impl Into<String>) -> Self {
        Self {
            rule: Some(rule),
            ..Self::new(part, message)
        }
    }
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
        crate::model::RuleAction::Notify { link, trace, .. } => {
            let link_nul = matches!(
                link,
                Some(crate::model::NotificationLink::Target(target))
                    if target.document_id.contains('\0')
                        || target.section.as_deref().is_some_and(|s| s.contains('\0'))
                        || target.property.as_deref().is_some_and(|p| p.contains('\0'))
            );
            link_nul || trace_nul(trace)
        }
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
            | Trigger::Removed { handle } => nul(handle),
            Trigger::BlockTrigger {
                handle,
                block,
                trigger_kind,
                slot_key,
                args,
            } => {
                nul(handle)
                    || nul(block)
                    || nul(trigger_kind)
                    || nul(slot_key)
                    || args.iter().any(|arg| nul(arg))
            }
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
fn each_list<'a>(automation: &'a Automation, list: &str) -> Option<(String, &'a crate::Handle)> {
    if list.len() > MAX_EXPRESSION_BYTES {
        return None;
    }
    let root = crate::dsl::filtered_list(list)?;
    let handle = automation.context.get(&root)?;
    matches!(handle, crate::Handle::List { .. }).then_some((root, handle))
}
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
pub(crate) fn block_append(handle: &str) -> String {
    format!("adds to '{handle}', a field of a block, which holds one value: set it instead")
}
fn action_target(action: &Action) -> &str {
    match action {
        Action::Set { handle, .. } | Action::Append { handle, .. } => handle,
        Action::ForEach { list, .. } => list,
        Action::Call { value, .. } => value,
    }
}
pub(crate) fn expected_value(append: bool, handle: &str, ty: Type) -> Result<Option<Type>, String> {
    Ok(match (append, ty) {
        (_, Type::Any)
        | (
            false,
            Type::Url | Type::Color | Type::Reference | Type::User | Type::Coordinates | Type::Dict,
        ) => None,
        (true, Type::List { item, .. }) => item.map(|item| *item),
        (true, ty) => {
            return Err(format!(
                "adds to '{handle}', which holds {} and not a list",
                ty.name()
            ));
        }
        (_, ty) => Some(ty),
    })
}
struct Reading<'a> {
    plugins: Plugins<'a>,
    calls: Vec<PluginUse>,
}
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
    if expression.len() > MAX_EXPRESSION_BYTES {
        return vec![Problem::new(
            part,
            format!("an expression holds at most {MAX_EXPRESSION_BYTES} bytes"),
        )];
    }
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
        Trigger::BlockTrigger {
            handle,
            trigger_kind,
            ..
        } => {
            let Some(event) = BlockEventKind::from_trigger_kind(trigger_kind) else {
                return Vec::new();
            };
            let Some(found) = automation.context.get(handle.trim()) else {
                return Vec::new();
            };
            if event.is_comments_event() {
                let mut locs = Vec::new();
                match event {
                    BlockEventKind::CommentAdded | BlockEventKind::ReplyAdded => {
                        if let Some(members_loc) = found.members_location() {
                            locs.push(members_loc);
                        }
                    }
                    BlockEventKind::LikeAdded | BlockEventKind::LikeRemoved => {
                        if let Some(field_locs) = found.list_locations(Some("likes")) {
                            locs.extend(field_locs);
                        }
                    }
                    BlockEventKind::DislikeAdded | BlockEventKind::DislikeRemoved => {
                        if let Some(field_locs) = found.list_locations(Some("dislikes")) {
                            locs.extend(field_locs);
                        }
                    }
                    BlockEventKind::ReactionAdded | BlockEventKind::ReactionRemoved => {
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
                    BlockEventKind::Closed => "closed",
                    _ => "options",
                };
                vec![Location::field(block.to_owned(), field.to_owned())]
            } else if event.is_recurring_event() {
                if found.is_recurring_in_page() {
                    found
                        .list_locations(Some("completed_count"))
                        .unwrap_or_default()
                } else if let Some(task_id) = found.recurring_task_block() {
                    vec![Location::field(
                        task_id.to_owned(),
                        "completed_count".to_owned(),
                    )]
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        }
        Trigger::Schedule(_) | Trigger::Plugin { .. } => Vec::new(),
    }
}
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
        | Trigger::BlockTrigger { handle, .. } => handle,
        Trigger::Schedule(_) | Trigger::Plugin { .. } => "",
    }
}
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
pub fn analyze(automation: &Automation) -> Result<Analysis, Vec<Problem>> {
    analyze_with(automation, &crate::plugins::catalog())
}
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
pub fn analyze_stored(automation: &Automation) -> Result<Analysis, Vec<Problem>> {
    analyze_in(
        automation,
        Plugins {
            catalog: &PluginCatalog::default(),
            lenient: true,
        },
    )
}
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
        if count > limit && (!rules || what == "values") {
            problems.push(Problem::new(
                Part::Definition,
                format!("holds at most {limit} {what}"),
            ));
        }
    }
    if holds_nul(automation) {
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
        if rules {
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
            Trigger::BlockTrigger {
                handle,
                block,
                trigger_kind,
                ..
            } => {
                let registry = TriggerRegistry::global();
                let Some((_, desc)) = registry.find_by_trigger_kind(trigger_kind) else {
                    problems.push(Problem::new(
                        part,
                        format!("'{handle}' uses unknown trigger '{trigger_kind}'"),
                    ));
                    continue;
                };
                let found_handle = automation.context.get(handle.trim());
                let handle_supports_kind = found_handle.is_some_and(|found| {
                    found.trigger_block_type().is_some_and(|block_type| {
                        registry
                            .catalog()
                            .block(block_type)
                            .is_some_and(|block_desc| {
                                block_desc
                                    .triggers
                                    .iter()
                                    .any(|entry| entry.id == *trigger_kind)
                            })
                    })
                });
                if desc.locality.runs_on_device() {
                    on_device += 1;
                    match found_handle {
                        Some(_) if handle_supports_kind => {
                            analysis.watches.extend(watched(automation, trigger));
                        }
                        Some(_) => problems.push(Problem::new(
                            part,
                            format!("'{handle}' does not support the .{} event", desc.dsl_event),
                        )),
                        None => problems.push(Problem::new(
                            part,
                            format!("watches '{handle}', which the context does not name"),
                        )),
                    }
                } else {
                    analysis.needs_server = true;
                    let resolved_block = found_handle
                        .and_then(crate::Handle::trigger_block_id)
                        .map(str::to_owned)
                        .or_else(|| (!block.trim().is_empty()).then(|| block.trim().to_owned()));
                    let match_scope = found_handle.map_or(
                        crate::triggers::TriggerMatchScope::Exact,
                        crate::Handle::trigger_match_scope,
                    );
                    if let Some(block_id) = resolved_block {
                        analysis
                            .trigger_subscriptions
                            .insert(AutomationTriggerSubscription {
                                target_owner_kind: TriggerOwnerKind::Block,
                                target_owner_id: block_id.clone(),
                                trigger_kind: trigger_kind.clone(),
                                match_scope,
                                inputs_json: "{}".to_owned(),
                            });
                        analysis.blocks.insert(block_id);
                    } else {
                        problems.push(Problem::new(
                            part,
                            format!(
                                "watches '{}' of '{handle}', which names no block",
                                desc.dsl_event
                            ),
                        ));
                    }
                    if found_handle.is_some() && !handle_supports_kind {
                        problems.push(Problem::new(
                            part,
                            format!("'{handle}' does not support the .{} event", desc.dsl_event),
                        ));
                    } else if !rules && found_handle.is_none() {
                        problems.push(Problem::new(
                            part,
                            format!("watches '{handle}', which the context does not name"),
                        ));
                    }
                }
            }
        }
    }
    analysis.runs_offline = !automation.when.is_empty() && on_device == automation.when.len();
    if automation.uses_other_documents() && !rules {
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
            } else if !trigger.runs_on_device() {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    "a server block trigger can use only this page's own values, not another page's",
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
    analysis.plugins.extend(
        reading
            .calls
            .iter()
            .map(|call| (call.installation_id.clone(), call.function.clone())),
    );
    if !analysis.plugins.is_empty() {
        analysis.needs_server = true;
        analysis.runs_offline = false;
    }
    if let Some(call) = reading.calls.first() {
        let plugin_label = plugins
            .catalog
            .plugin(&call.installation_id)
            .map_or("a missing plugin", |plugin| plugin.name.as_str());
        for (index, trigger) in automation.when.iter().enumerate() {
            if trigger.runs_on_device() {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    format!(
                        "calls {plugin_label}.{}: a plugin can only be used on a schedule or plugin trigger",
                        call.function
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
fn check_for_each(
    automation: &Automation,
    bindings: &mut Bindings,
    env: &crate::dsl::Env,
    part: Part,
    (list, item, then): (&str, &str, &[Action]),
    reading: &mut Reading<'_>,
) -> Vec<Problem> {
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
