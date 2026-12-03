//! Running one automation against the values it reads (DR-0062,
//! FR-AUTO-010–FR-AUTO-014). Pure: the caller reads the document, passes the
//! stored values and the time, and writes what comes back.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Value, json};

use crate::analysis::{Problem, analyze};
use crate::engine::{self, Bindings};
use crate::model::{Action, Automation, Part};
use crate::values;

/// Why an automation ran.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fired {
    /// A change to the value a handle names.
    Changed { handle: String },
    /// Its schedule came due.
    Schedule,
}

impl Fired {
    fn script_value(&self) -> Value {
        match self {
            Self::Changed { handle } => json!({ "kind": "changed", "handle": handle }),
            Self::Schedule => json!({ "kind": "schedule" }),
        }
    }
}

/// One write the automation asks for: the property and what it stores
/// there, `None` to remove it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Write {
    pub property: String,
    pub value: Option<Value>,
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
}

/// Why an automation could not run. Nothing is written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Failure {
    pub problems: Vec<Problem>,
}

impl Failure {
    fn one(part: Part, message: impl Into<String>) -> Self {
        Self {
            problems: vec![Problem {
                part,
                message: message.into(),
            }],
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for (index, problem) in self.problems.iter().enumerate() {
            if index > 0 {
                f.write_str("; ")?;
            }
            write!(f, "{:?}: {}", problem.part, problem.message)?;
        }
        Ok(())
    }
}

/// Runs `automation`: every expression reads `stored` (the document's
/// properties by name, as stored) as it was when the run started; the writes
/// build on each other, so two appends to one list add two items.
///
/// `now` is milliseconds since the Unix epoch; expressions read it as `now`
/// and the UTC date as `today` (`YYYY-MM-DD`).
pub fn run(
    automation: &Automation,
    stored: &BTreeMap<String, Value>,
    fired: &Fired,
    now: i64,
) -> Result<Outcome, Failure> {
    analyze(automation).map_err(|problems| Failure { problems })?;
    let today = chrono::DateTime::from_timestamp_millis(now).map_or_else(String::new, |time| {
        time.date_naive().format("%Y-%m-%d").to_string()
    });
    let handles = automation.context.iter().map(|(name, handle)| {
        (
            name.clone(),
            values::script_value(stored.get(handle.property().trim())),
        )
    });
    let mut bindings = Bindings::values(handles, json!(now), json!(today), fired.script_value())
        .map_err(|error| Failure::one(Part::Definition, error))?;
    let mut evaluate = |part: Part, expression: &str| {
        engine::compile(&bindings, expression)
            .and_then(|ast| engine::evaluate(&mut bindings, &ast))
            .map_err(|error| Failure::one(part, error))
    };

    for (index, condition) in automation.conditions.iter().enumerate() {
        match evaluate(Part::Condition(index), condition)? {
            Value::Bool(true) => {}
            Value::Bool(false) => return Ok(Outcome::Skipped { condition: index }),
            other => {
                return Err(Failure::one(
                    Part::Condition(index),
                    format!("is {other}, not true or false"),
                ));
            }
        }
    }

    let mut values: Vec<Value> = Vec::with_capacity(automation.then.len());
    for (index, action) in automation.then.iter().enumerate() {
        values.push(evaluate(Part::Action(index), action.value())?);
    }

    // The writes build on each other: the second append to a list adds to
    // what the first left.
    let mut working: BTreeMap<String, Option<Value>> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    for (index, (action, value)) in automation.then.iter().zip(values).enumerate() {
        let Some(handle) = automation.context.get(action.handle()) else {
            return Err(Failure::one(Part::Action(index), "names no value"));
        };
        let property = handle.property().trim().to_owned();
        let current = working
            .get(&property)
            .cloned()
            .unwrap_or_else(|| stored.get(&property).cloned());
        let next = match action {
            Action::Set { .. } => values::stored_value(&property, current.as_ref(), value),
            Action::Append { .. } => values::appended_value(current.as_ref(), value).map(Some),
        }
        .map_err(|error| Failure::one(Part::Action(index), format!("'{property}' {error}")))?;
        if !order.contains(&property) {
            order.push(property.clone());
        }
        working.insert(property, next);
    }
    let writes = order
        .into_iter()
        .filter_map(|property| {
            let value = working.remove(&property)?;
            Some(Write { property, value })
        })
        .collect();
    Ok(Outcome::Ran { writes })
}
