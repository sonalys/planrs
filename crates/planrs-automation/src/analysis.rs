//! What an automation reads, watches, and writes, and where it runs, known
//! without running it (DR-0062, FR-AUTO-004–FR-AUTO-007). The editor shows
//! it, the core refuses an automation with problems, and the server finds
//! scheduled automations through it.

use std::collections::BTreeSet;

use serde::Serialize;

use crate::dsl::Type;
use crate::engine::{self, Bindings};
use crate::model::{Action, Automation, Location, Part, Trigger};

/// The most handles, triggers, conditions, and actions one automation holds.
pub const MAX_HANDLES: usize = 32;
pub const MAX_TRIGGERS: usize = 16;
pub const MAX_CONDITIONS: usize = 16;
pub const MAX_ACTIONS: usize = 16;
/// The longest name and expression, in bytes.
pub const MAX_NAME_BYTES: usize = 200;
pub const MAX_EXPRESSION_BYTES: usize = 2_048;

/// Properties an automation may not touch: they are not content (FR-DOC-001).
const STRUCTURAL_PROPERTIES: [&str; 4] = ["content_type", "folder", "parent", "source"];

/// Words a handle may not be named: Rhai's keywords and the names every
/// expression already has.
const RESERVED_NAMES: [&str; 35] = [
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
    /// documents of their own, looked up on the device when it runs.
    pub lists: BTreeSet<String>,
}

/// One reason an automation cannot run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    #[serde(flatten)]
    pub part: Part,
    pub message: String,
}

impl Problem {
    fn new(part: Part, message: impl Into<String>) -> Self {
        Self {
            part,
            message: message.into(),
        }
    }
}

fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name.len() <= 64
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
                            nul(field) || nul(&slot.name) || slot.path.iter().any(|key| nul(key))
                        })
                }
                _ => false,
            };
            list || nul(name)
                || handle.slots().iter().any(|(field, slot)| {
                    field.is_some_and(nul)
                        || nul(&slot.name)
                        || slot.document.as_deref().is_some_and(nul)
                        || slot.path.iter().any(|key| nul(key))
                })
        })
        || automation.when.iter().any(|trigger| match trigger {
            Trigger::Changed { handle }
            | Trigger::Added { handle }
            | Trigger::Removed { handle } => nul(handle),
            Trigger::Schedule(_) => false,
        })
        || automation.conditions.iter().any(|condition| nul(condition))
        || automation
            .then
            .iter()
            .any(|action| nul(action.handle()) || nul(action.value()))
}

/// The values a trigger watches; none for a schedule or a handle the
/// context does not name.
fn watched(automation: &Automation, trigger: &Trigger) -> Vec<Location> {
    match trigger {
        Trigger::Changed { handle } => automation.locations_at(handle).unwrap_or_default(),
        Trigger::Added { handle } | Trigger::Removed { handle } => automation
            .slot_at(handle)
            .map_or_default(|slot| vec![slot.location()]),
        Trigger::Schedule(_) => Vec::new(),
    }
}

fn trigger_handle(trigger: &Trigger) -> &str {
    match trigger {
        Trigger::Changed { handle } | Trigger::Added { handle } | Trigger::Removed { handle } => {
            handle
        }
        Trigger::Schedule(_) => "",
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
    // FR-AUTO-063: it never watches a value it writes itself. Checked when
    // it is saved, not when it runs: one stored before keeps running, and
    // what it writes triggers nothing (FR-AUTO-013).
    if let Ok(own) = analyze(automation) {
        for (index, trigger) in automation.when.iter().enumerate() {
            if watched(automation, trigger)
                .iter()
                .any(|location| own.writes.iter().any(|written| written.overlaps(location)))
            {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    format!(
                        "watches '{}', which this automation writes: it would run itself",
                        trigger_handle(trigger)
                    ),
                ));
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
    for (index, action) in automation.then.iter().enumerate() {
        let Some(location) = automation
            .slot_at(action.handle())
            .map(|slot| slot.location())
        else {
            continue;
        };
        if let Some((other, _)) = others.iter().find(|(_, analysis)| {
            analysis
                .watches
                .iter()
                .any(|watched| watched.overlaps(&location))
        }) {
            problems.push(Problem::new(
                Part::Action(index),
                format!(
                    "writes '{}', which {} watches: one automation would run another",
                    action.handle(),
                    name(other)
                ),
            ));
        }
    }
    problems
}

/// Checks `automation` and tells what it does; every problem found is
/// returned, not only the first.
pub fn analyze(automation: &Automation) -> Result<Analysis, Vec<Problem>> {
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
    for (count, limit, what) in [
        (automation.context.len(), MAX_HANDLES, "values"),
        (automation.when.len(), MAX_TRIGGERS, "triggers"),
        (automation.conditions.len(), MAX_CONDITIONS, "conditions"),
        (automation.then.len(), MAX_ACTIONS, "actions"),
    ] {
        if count > limit {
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
    if automation.when.is_empty() {
        problems.push(Problem::new(Part::Definition, "needs a trigger: WHEN"));
    }
    if automation.then.is_empty() {
        problems.push(Problem::new(Part::Definition, "needs an action: THEN"));
    }

    for (index, (name, handle)) in automation.context.iter().enumerate() {
        let part = Part::Context(index);
        if !is_identifier(name) {
            problems.push(Problem::new(
                part,
                format!("'{name}' is no name: letters, digits, and _, not first a digit"),
            ));
        } else if RESERVED_NAMES.contains(&name.as_str()) || !engine::usable_name(name) {
            problems.push(Problem::new(part, format!("'{name}' is a reserved word")));
        }
        // A list: its block, and each field's property in a member.
        if let crate::Handle::List { block, fields, .. } = handle {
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
                let property = slot.name.trim();
                if property.is_empty() {
                    problems.push(Problem::new(part, format!("{called} names no property")));
                } else if STRUCTURAL_PROPERTIES.contains(&property) {
                    problems.push(Problem::new(
                        part,
                        format!("'{property}' is not content an automation may touch"),
                    ));
                } else if slot.path.iter().any(|key| key.trim().is_empty()) {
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

    let mut on_device = 0;
    for (index, trigger) in automation.when.iter().enumerate() {
        let part = Part::Trigger(index);
        match trigger {
            Trigger::Changed { handle } => {
                on_device += 1;
                match automation.locations_at(handle) {
                    Some(locations) => analysis.watches.extend(locations),
                    None => problems.push(Problem::new(
                        part,
                        format!("watches '{handle}', which the context does not name"),
                    )),
                }
            }
            Trigger::Added { handle } | Trigger::Removed { handle } => {
                on_device += 1;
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
        }
    }
    analysis.runs_offline = !automation.when.is_empty() && on_device == automation.when.len();
    if !analysis.documents.is_empty() || !analysis.lists.is_empty() {
        // The server runs a schedule on the automation's own document;
        // values of other documents are read and written on the device.
        for (index, trigger) in automation.when.iter().enumerate() {
            if matches!(trigger, Trigger::Schedule(_)) {
                problems.push(Problem::new(
                    Part::Trigger(index),
                    "a schedule can use only this page's properties, not table cells or checklist entries",
                ));
            }
        }
    }

    let bindings = Bindings::names(automation.context.keys().map(String::as_str));
    let env = automation.env();
    // An expression must be Rhai the engine compiles, and, as far as the
    // DSL's checker reads it, give the type its place needs (DR-0063).
    let check_expression = |part: Part, expression: &str, expected: Option<&Type>| {
        if expression.trim().is_empty() {
            return vec![Problem::new(part, "is empty")];
        }
        if expression.len() > MAX_EXPRESSION_BYTES {
            return vec![Problem::new(
                part,
                format!("an expression holds at most {MAX_EXPRESSION_BYTES} bytes"),
            )];
        }
        if let Err(error) = engine::compile(&bindings, expression) {
            return vec![Problem::new(part, error)];
        }
        crate::dsl::check(expression, &env, expected)
            .diagnostics
            .into_iter()
            .filter(|diagnostic| diagnostic.severity == crate::dsl::Severity::Error)
            .map(|diagnostic| Problem::new(part, diagnostic.message))
            .collect()
    };
    for (index, condition) in automation.conditions.iter().enumerate() {
        problems.extend(check_expression(
            Part::Condition(index),
            condition,
            Some(&Type::Boolean),
        ));
    }
    for (index, action) in automation.then.iter().enumerate() {
        let part = Part::Action(index);
        let Some(slot) = automation.slot_at(action.handle()) else {
            problems.extend(check_expression(part, action.value(), None));
            problems.push(Problem::new(
                part,
                format!(
                    "{} '{}', which the context does not name as one value",
                    match action {
                        Action::Set { .. } => "sets",
                        Action::Append { .. } => "adds to",
                    },
                    action.handle()
                ),
            ));
            continue;
        };
        // What the value must be: the target's type for a set, the type of
        // its items for an addition to a list.
        let expected = match (action, slot.ty()) {
            // A link, a colour, a page, a member, a place, and a dictionary
            // are written as text or as an object: the write decides
            // whether the value fits (FR-AUTO-018), not the checker.
            (Action::Set { .. } | Action::Append { .. }, Type::Any)
            | (
                Action::Set { .. },
                Type::Url
                | Type::Color
                | Type::Reference
                | Type::User
                | Type::Coordinates
                | Type::Dict,
            ) => None,
            (Action::Set { .. }, ty) => Some(ty),
            (Action::Append { .. }, Type::List { item }) => item.map(|item| *item),
            (Action::Append { .. }, ty) => {
                problems.push(Problem::new(
                    part,
                    format!(
                        "adds to '{}', which holds {} and not a list",
                        action.handle(),
                        ty.name()
                    ),
                ));
                None
            }
        };
        problems.extend(check_expression(part, action.value(), expected.as_ref()));
        analysis.writes.insert(slot.location());
    }

    if problems.is_empty() {
        Ok(analysis)
    } else {
        Err(problems)
    }
}
