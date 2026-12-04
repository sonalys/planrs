//! Running one automation against the values it reads (DR-0062,
//! FR-AUTO-010–FR-AUTO-014). Pure: the caller reads the document, passes the
//! stored values and the time, and writes what comes back.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Value, json};

use crate::analysis::{Problem, analyze};
use crate::engine::{self, Bindings};
use crate::model::{
    Action, Automation, Handle, Location, MAX_MEMBERS, Members, Part, Slot, split_path,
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
}

impl Fired {
    /// What expressions read as `trigger`: its kind, the path that fired,
    /// and what was added and removed (empty for other kinds).
    fn script_value(&self) -> Value {
        let (kind, handle, added, removed): (&str, &str, &[Value], &[Value]) = match self {
            Self::Changed { handle } => ("changed", handle, &[], &[]),
            Self::Added { handle, items } => ("added", handle, items, &[]),
            Self::Removed { handle, items } => ("removed", handle, &[], items),
            Self::Schedule => ("schedule", "", &[], &[]),
        };
        json!({ "kind": kind, "handle": handle, "added": added, "removed": removed })
    }
}

/// The items of a list, or the keys of a dictionary, as an expression
/// reads them; nothing for any other value.
fn items_of(value: &Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items.clone(),
        Value::Object(entries) => entries.keys().cloned().map(Value::String).collect(),
        _ => Vec::new(),
    }
}

/// What `after` holds that `before` does not, counting an item as often
/// as it is there: `[a, a]` after `[a]` has one `a` more.
fn gained(before: &[Value], after: &[Value]) -> Vec<Value> {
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

/// The values a path names: a list's in each of its `members` (DR-0065).
fn slots_at(automation: &Automation, path: &str, members: &Members) -> Option<Vec<Slot>> {
    let (name, field) = split_path(path);
    match automation.context.get(name)? {
        Handle::List { fields, .. } => {
            if field.is_some_and(|field| !fields.contains_key(field)) {
                return None;
            }
            Some(
                members
                    .get(name)
                    .into_iter()
                    .flatten()
                    .flat_map(|member| {
                        member
                            .iter()
                            .filter(|(name, _)| field.is_none_or(|field| field == name.as_str()))
                            .map(|(_, slot)| slot.clone())
                    })
                    .collect(),
            )
        }
        _ => automation.slots_at(path),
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
    use crate::model::Trigger;
    // A value inside a property changed when the property did and the value
    // there is not what it was (DR-0065).
    let changed = |location: &Location| {
        previous.get(&location.whole()).is_some_and(|before| {
            location.path.is_empty()
                || values::value_at(before.as_ref(), &location.path)
                    != values::value_at(stored.get(&location.whole()), &location.path)
        })
    };
    automation.when.iter().find_map(|trigger| match trigger {
        Trigger::Changed { handle } => slots_at(automation, handle, members)?
            .iter()
            .any(|slot| changed(&slot.location()))
            .then(|| Fired::Changed {
                handle: handle.clone(),
            }),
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
        Trigger::Schedule(_) => None,
    })
}

/// One write the automation asks for: where, and what it stores there,
/// `None` to remove it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct Write {
    /// Another document; none for the automation's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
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
    analyze(automation).map_err(|problems| Failure { problems })?;
    check_members(automation, members)?;
    // A property reads as its bare value; an object as a map of its fields,
    // so `task.checked` navigates it.
    // A yes-or-no value that is not there is no: `&&`, `||`, and `!` then
    // never fail on it (FR-AUTO-046).
    let present = |slot: &Slot, value: Value| {
        if value.is_null() && slot.value_type == Some(crate::ValueType::Boolean) {
            Value::Bool(false)
        } else {
            value
        }
    };
    // A value inside a property is read from where its keys lead
    // (DR-0065).
    let read = |slot: &Slot| {
        let location = slot.location();
        present(
            slot,
            values::script_value(values::value_at(
                stored.get(&location.whole()),
                &location.path,
            )),
        )
    };
    let read_old = |slot: &Slot| {
        let location = slot.location();
        let whole = location.whole();
        let before = match previous.get(&whole) {
            Some(before) => before.as_ref(),
            None => stored.get(&whole),
        };
        present(
            slot,
            values::script_value(values::value_at(before, &location.path)),
        )
    };
    let object = |fields: &BTreeMap<String, Slot>, read: &dyn Fn(&Slot) -> Value| {
        Value::Object(
            fields
                .iter()
                .map(|(field, slot)| (field.clone(), read(slot)))
                .collect(),
        )
    };
    let variable = |name: &str, handle: &Handle, read: &dyn Fn(&Slot) -> Value| match handle {
        Handle::Property { .. } => handle.slot(None).map_or(Value::Null, |slot| read(&slot)),
        Handle::Object { fields, .. } => object(fields, read),
        // Each member an object of its fields (DR-0065).
        Handle::List { .. } => Value::Array(
            members
                .get(name)
                .into_iter()
                .flatten()
                .map(|member| object(member, read))
                .collect(),
        ),
    };
    let old = Value::Object(
        automation
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), variable(name, handle, &read_old)))
            .collect(),
    );
    let handles = automation
        .context
        .iter()
        .map(|(name, handle)| (name.clone(), variable(name, handle, &read), handle.ty()));
    let old_type = crate::dsl::Type::Record {
        fields: automation
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), handle.ty()))
            .collect(),
    };
    let mut bindings = Bindings::values(handles, now, &fired.script_value(), (old, old_type))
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
    let mut working: BTreeMap<Location, Option<Value>> = BTreeMap::new();
    let mut order: Vec<Location> = Vec::new();
    for (index, (action, value)) in automation.then.iter().zip(values).enumerate() {
        let Some(slot) = automation.slot_at(action.handle()) else {
            return Err(Failure::one(Part::Action(index), "names no value"));
        };
        // The property is written whole: a value inside it is replaced
        // there, the dictionaries on the way kept (DR-0065).
        let location = slot.location();
        let whole = location.whole();
        let current = working
            .get(&whole)
            .cloned()
            .unwrap_or_else(|| stored.get(&whole).cloned());
        let at = values::value_at(current.as_ref(), &location.path);
        let property = location
            .path
            .is_empty()
            .then_some(location.property.as_str());
        let next = match action {
            Action::Set { .. } => values::stored_value(property, at, value),
            Action::Append { .. } => values::appended_value(at, value).map(Some),
        }
        .and_then(|entry| values::with_value_at(current.as_ref(), &location.path, entry))
        .map_err(|error| {
            Failure::one(
                Part::Action(index),
                format!("'{}' {error}", location.label()),
            )
        })?;
        if !order.contains(&whole) {
            order.push(whole.clone());
        }
        working.insert(whole, next);
    }
    let writes = order
        .into_iter()
        .filter_map(|location| {
            let value = working.remove(&location)?;
            Some(Write {
                document: location.document,
                property: location.property,
                value,
            })
        })
        .collect();
    Ok(Outcome::Ran { writes })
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
