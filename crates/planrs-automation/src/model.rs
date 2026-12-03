//! What an automation is (DR-0062): a name, the values it reads (its
//! context), when it runs, the conditions that must hold, and what it
//! writes. Stored as one plain value of a document's `map:automations`
//! register, keyed by the automation's id.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// One automation: WHEN any trigger fires, IF every condition holds, THEN
/// every action runs, in order.
/// Unknown fields are refused here and in every part, so an automation a
/// newer client wrote is never run half understood (FR-AUTO-002).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Automation {
    /// What people call it.
    pub name: String,
    /// A disabled automation is kept but never runs.
    #[serde(default = "enabled")]
    pub enabled: bool,
    /// The values the automation reads and writes, by the name its
    /// expressions use: its scope.
    #[serde(default)]
    pub context: BTreeMap<String, Handle>,
    /// WHEN: any of these runs it.
    #[serde(default)]
    pub when: Vec<Trigger>,
    /// IF: Rhai expressions that must all be `true`.
    #[serde(default, rename = "if")]
    pub conditions: Vec<String>,
    /// THEN: what it writes, in order.
    #[serde(default)]
    pub then: Vec<Action>,
}

const fn enabled() -> bool {
    true
}

/// A value of the document an automation reads, and may watch or write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Handle {
    /// A property of the automation's own document, by name.
    Property { name: String },
}

impl Handle {
    /// The property the handle names.
    #[must_use]
    pub fn property(&self) -> &str {
        match self {
            Self::Property { name } => name,
        }
    }
}

/// WHEN an automation runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Trigger {
    /// A change a member's device makes to the value a handle names. Runs on
    /// the device that made the change, offline too.
    Changed { handle: String },
    /// Every so many minutes. Only the server runs it, so it needs no member
    /// to be online, and it never runs offline.
    Schedule { every_minutes: u32 },
}

impl Trigger {
    /// Whether the writer's device runs it (offline too), rather than the
    /// server.
    #[must_use]
    pub const fn runs_on_device(&self) -> bool {
        matches!(self, Self::Changed { .. })
    }
}

/// THEN: one write. `value` is a Rhai expression.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    /// Writes the expression's value to the handle; `()` removes it.
    Set { handle: String, value: String },
    /// Adds the expression's value at the end of the list the handle holds.
    Append { handle: String, value: String },
}

impl Action {
    /// The handle the action writes.
    #[must_use]
    pub fn handle(&self) -> &str {
        match self {
            Self::Set { handle, .. } | Self::Append { handle, .. } => handle,
        }
    }

    /// The expression of the value it writes.
    #[must_use]
    pub fn value(&self) -> &str {
        match self {
            Self::Set { value, .. } | Self::Append { value, .. } => value,
        }
    }
}

/// Which part of an automation something is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "part", content = "index", rename_all = "snake_case")]
pub enum Part {
    /// The automation as a whole: its name, its size, its shape.
    Definition,
    /// The handle at this position of the context, in name order.
    Context(usize),
    /// The trigger at this index of `when`.
    Trigger(usize),
    /// The condition at this index of `if`.
    Condition(usize),
    /// The action at this index of `then`.
    Action(usize),
}
