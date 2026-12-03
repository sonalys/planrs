//! What an automation reads, watches, and writes, and where it runs, known
//! without running it (DR-0062, FR-AUTO-004–FR-AUTO-007). The editor shows
//! it, the core refuses an automation with problems, and the server finds
//! scheduled automations through it.

use std::collections::BTreeSet;

use serde::Serialize;

use crate::engine::{self, Bindings};
use crate::model::{Action, Automation, Part, Trigger};

/// The most handles, triggers, conditions, and actions one automation holds.
pub const MAX_HANDLES: usize = 32;
pub const MAX_TRIGGERS: usize = 16;
pub const MAX_CONDITIONS: usize = 16;
pub const MAX_ACTIONS: usize = 16;
/// The longest name and expression, in bytes.
pub const MAX_NAME_BYTES: usize = 200;
pub const MAX_EXPRESSION_BYTES: usize = 2_048;
/// The shortest and longest schedule, in minutes: once a minute, once a year.
pub const MIN_SCHEDULE_MINUTES: u32 = 1;
pub const MAX_SCHEDULE_MINUTES: u32 = 525_600;

/// Properties an automation may not touch: they are not content (FR-DOC-001).
const STRUCTURAL_PROPERTIES: [&str; 4] = ["content_type", "folder", "parent", "source"];

/// Words a handle may not be named: Rhai's keywords and the names every
/// expression already has.
const RESERVED_NAMES: [&str; 33] = [
    "true", "false", "let", "const", "if", "else", "switch", "do", "while", "loop", "until", "for",
    "in", "continue", "break", "return", "throw", "try", "catch", "fn", "private", "import",
    "export", "as", "global", "this", "Fn", "call", "curry", "eval", "now", "today", "trigger",
];

/// What an automation does, as far as can be told without running it.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Analysis {
    /// Every trigger runs on the writer's device: it works offline.
    pub runs_offline: bool,
    /// A trigger only the server runs.
    pub needs_server: bool,
    /// The shortest schedule, in minutes.
    pub every_minutes: Option<u32>,
    /// The properties a change to which runs it.
    pub watches: BTreeSet<String>,
    /// The properties its expressions may read.
    pub reads: BTreeSet<String>,
    /// The properties it writes.
    pub writes: BTreeSet<String>,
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
        || automation
            .context
            .iter()
            .any(|(name, handle)| nul(name) || nul(handle.property()))
        || automation.when.iter().any(|trigger| match trigger {
            Trigger::Changed { handle } => nul(handle),
            Trigger::Schedule { .. } => false,
        })
        || automation.conditions.iter().any(|condition| nul(condition))
        || automation
            .then
            .iter()
            .any(|action| nul(action.handle()) || nul(action.value()))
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
        let property = handle.property().trim();
        if property.is_empty() {
            problems.push(Problem::new(part, format!("'{name}' names no property")));
        } else if STRUCTURAL_PROPERTIES.contains(&property) {
            problems.push(Problem::new(
                part,
                format!("'{property}' is not content an automation may touch"),
            ));
        } else {
            analysis.reads.insert(property.to_owned());
        }
    }
    let property_of = |handle: &str| {
        automation
            .context
            .get(handle)
            .map(|handle| handle.property().trim().to_owned())
    };

    let mut on_device = 0;
    for (index, trigger) in automation.when.iter().enumerate() {
        let part = Part::Trigger(index);
        match trigger {
            Trigger::Changed { handle } => {
                on_device += 1;
                match property_of(handle) {
                    Some(property) => {
                        analysis.watches.insert(property);
                    }
                    None => problems.push(Problem::new(
                        part,
                        format!("watches '{handle}', which the context does not name"),
                    )),
                }
            }
            Trigger::Schedule { every_minutes } => {
                analysis.needs_server = true;
                if !(MIN_SCHEDULE_MINUTES..=MAX_SCHEDULE_MINUTES).contains(every_minutes) {
                    problems.push(Problem::new(
                        part,
                        format!(
                            "runs every {MIN_SCHEDULE_MINUTES} to {MAX_SCHEDULE_MINUTES} minutes"
                        ),
                    ));
                }
                analysis.every_minutes = Some(
                    analysis
                        .every_minutes
                        .map_or(*every_minutes, |shortest| shortest.min(*every_minutes)),
                );
            }
        }
    }
    analysis.runs_offline = !automation.when.is_empty() && on_device == automation.when.len();

    let bindings = Bindings::names(automation.context.keys().map(String::as_str));
    let mut check_expression = |part: Part, expression: &str| {
        if expression.trim().is_empty() {
            problems.push(Problem::new(part, "is empty"));
        } else if expression.len() > MAX_EXPRESSION_BYTES {
            problems.push(Problem::new(
                part,
                format!("an expression holds at most {MAX_EXPRESSION_BYTES} bytes"),
            ));
        } else if let Err(error) = engine::compile(&bindings, expression) {
            problems.push(Problem::new(part, error));
        }
    };
    for (index, condition) in automation.conditions.iter().enumerate() {
        check_expression(Part::Condition(index), condition);
    }
    for (index, action) in automation.then.iter().enumerate() {
        check_expression(Part::Action(index), action.value());
    }
    for (index, action) in automation.then.iter().enumerate() {
        match property_of(action.handle()) {
            Some(property) => {
                analysis.writes.insert(property);
            }
            None => problems.push(Problem::new(
                Part::Action(index),
                format!(
                    "{} '{}', which the context does not name",
                    match action {
                        Action::Set { .. } => "sets",
                        Action::Append { .. } => "adds to",
                    },
                    action.handle()
                ),
            )),
        }
    }

    if problems.is_empty() {
        Ok(analysis)
    } else {
        Err(problems)
    }
}
