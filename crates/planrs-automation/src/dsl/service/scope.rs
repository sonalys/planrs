//! The lexical scope rule (DR-0071 decision 4, package T1).
//!
//! A rule's **scope** is the value X when every event of its header is
//! on X ([`super::header::Header::scope`]); a header naming two values or
//! a schedule has none, and a formula has none. The change's four
//! functions, `old(#X)`, `added(#X)`, `removed(#X)`, and `edited(#X)`, are
//! read only in a rule scoped to X (`FR-AUTO-162`); `old(item.field)` only
//! for an item of `#X` or of `edited(#X)`, or of what a list function that
//! keeps its items gives of either (`FR-AUTO-167`, `FR-AUTO-168`).
//!
//! The checker applies the rule on its own tree (`check.rs`, given a
//! [`Rule`]); this module holds the rule, where a list's items come from
//! ([`Origin`]), what a value's kind has ([`Parts`]), and what is checked
//! where the checker cannot read the Rhai: each `value` node's `of`, each
//! `item` node read as it was, and the calls only the scanner finds
//! ([`unread`]); and the rules' time warnings ([`time_warnings`],
//! `FR-AUTO-200`, `FR-AUTO-201`).

use std::collections::BTreeMap;

use super::catalog::{Returns, functions};
use super::document::{Generated, NodeKind};
use super::parser::{Expr, Kind};
use super::scan::{What, scan_with_names, value_chip};
use crate::dsl::{Diagnostic, Severity, Type};

/// The change's functions, in the order DR-0071 names them.
pub const CHANGES: [&str; 4] = ["old", "added", "removed", "edited"];

/// Which part of a value's change a list's items come from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    /// The value itself, `#X`.
    Whole,
    /// `old(#X)`: already as they were.
    Old,
    /// `added(#X)`: they had no before.
    Added,
    /// `removed(#X)`: already as they were, and gone.
    Removed,
    /// `edited(#X)`: each with what it was.
    Edited,
}

impl Part {
    const fn of(name: &str) -> Option<Self> {
        Some(match name.as_bytes() {
            b"old" => Self::Old,
            b"added" => Self::Added,
            b"removed" => Self::Removed,
            b"edited" => Self::Edited,
            _ => return None,
        })
    }
}

/// Where a list's items come from: a value (its generated name) and the
/// part of its change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    pub value: String,
    pub part: Part,
}

/// What a value's kind gains and loses (DR-0071 decision 2), read from
/// its type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Parts {
    /// A single value: it only changes.
    Single,
    /// A list property's items.
    Items,
    /// A checklist's entries or a table's rows: a list of objects.
    Entries,
    /// A dictionary property's keys.
    Keys,
}

impl Parts {
    /// What a value of type `ty` has; a value not known is taken to have
    /// every part, so nothing is refused of it.
    #[must_use]
    pub fn of(ty: &Type) -> Self {
        match ty {
            Type::List { item: Some(item) } if matches!(item.as_ref(), Type::Record { .. }) => {
                Self::Entries
            }
            Type::List { .. } => Self::Items,
            Type::Dict => Self::Keys,
            Type::Any => Self::Entries,
            _ => Self::Single,
        }
    }

    /// The events a header may name on such a value, for a refusal
    /// (`FR-AUTO-156`).
    #[must_use]
    pub const fn events(self) -> &'static str {
        match self {
            Self::Single => ".changed only",
            Self::Items => ".changed, .added, and .removed",
            Self::Entries => ".changed, a field's .changed, .added, and .removed",
            Self::Keys => ".changed, a key's .changed, .added, and .removed",
        }
    }

    /// Whether the change's function `call` reads such a value
    /// (`FR-AUTO-166`): `old` any, `added` and `removed` one that gains
    /// and loses parts, `edited` a checklist or a table.
    #[must_use]
    pub fn has(self, call: &str) -> bool {
        match call {
            "added" | "removed" => self != Self::Single,
            "edited" => self == Self::Entries,
            _ => true,
        }
    }
}

/// The rule an expression is checked in (DR-0071 decision 4).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rule {
    /// The value (its generated name) every event of the header is on.
    pub scope: Option<String>,
    /// Whether the header holds a schedule.
    pub schedule: bool,
    /// Whether a schedule of the header is in a zone other than UTC.
    pub zoned: bool,
    /// Where the items of the For each the expression is in come from,
    /// when it is in one and they come from a value's change
    /// ([`origin_of`]).
    pub item: Option<Origin>,
    /// Whether it is a formula's, which has no header at all.
    pub formula: bool,
}

/// A formula: a rule with no header, and so no change to read.
pub const FORMULA: Rule = Rule {
    scope: None,
    schedule: false,
    zoned: false,
    item: None,
    formula: true,
};

impl Rule {
    /// Why the change's function `call` of `value` is out of this rule's
    /// scope, with the header that would allow it (`FR-AUTO-162`). The
    /// value is told by its generated name, which the editor shows as its
    /// current one.
    pub(super) fn out_of_scope(&self, call: &str, value: &str) -> String {
        let event = match call {
            "added" | "removed" => call,
            _ => "changed",
        };
        let why = if self.schedule {
            "; a schedule starts this rule with no change at all"
        } else if self.scope.is_some() {
            "; this rule starts on another value"
        } else if self.formula {
            "; a formula has no change to read"
        } else {
            "; this rule starts on more than one value"
        };
        format!("{call}({value}) needs a rule that starts only on {value}: on {value}.{event}{why}")
    }

    /// Why a For each may not write its item's field (`FR-AUTO-169`):
    /// its items are those `removed(#X)` gives, which are gone.
    #[must_use]
    pub fn item_write(&self) -> Option<&'static str> {
        matches!(&self.item, Some(Origin { part: Part::Removed, .. })).then_some(
            "The items of removed(…) are gone: their fields are read, never written",
        )
    }

    /// Why `old(item.field)` may not read an item from `origin`
    /// (`FR-AUTO-167`, `FR-AUTO-168`); none when it may.
    pub(super) fn old_item(&self, origin: Option<&Origin>) -> Option<String> {
        match origin {
            Some(Origin { value, part }) if self.scope.as_deref() == Some(value.as_str()) => {
                match part {
                    Part::Whole | Part::Edited => None,
                    Part::Added => Some(
                        "The items of added(…) had no before: old( reads an item of the value \
                         or of edited(…)"
                            .to_owned(),
                    ),
                    Part::Removed | Part::Old => Some(
                        "These items are already as they were: read their field without old("
                            .to_owned(),
                    ),
                }
            }
            Some(Origin { value, .. }) => Some(self.out_of_scope("old", value)),
            None => Some(
                "old( reads a field of an item of the value this rule starts on, or of \
                 edited(…), as it was"
                    .to_owned(),
            ),
        }
    }
}

/// Where the items of the list `expr` gives come from: a value's chip, the
/// change's function of one, or a list function that keeps its items
/// (`filter`, `sort_by`, `take`, …) of either.
pub(super) fn origin(expr: &Expr) -> Option<Origin> {
    match &expr.kind {
        Kind::Name(name) if value_chip(&name.text).is_some() => Some(Origin {
            value: name.text.clone(),
            part: Part::Whole,
        }),
        Kind::Call {
            function,
            args,
            method: false,
        } => match (Part::of(&function.text), args.as_slice()) {
            (Some(part), [arg]) => match &arg.kind {
                Kind::Name(name) if value_chip(&name.text).is_some() => Some(Origin {
                    value: name.text.clone(),
                    part,
                }),
                _ => None,
            },
            _ => None,
        },
        Kind::Call {
            function,
            args,
            method: true,
        } if keeps(&function.text) => origin(args.first()?),
        _ => None,
    }
}

/// Whether the list function `name` gives some of the items it is given,
/// as they are.
pub(super) fn keeps(name: &str) -> bool {
    functions()
        .iter()
        .filter(|function| function.name == name)
        .any(|function| function.returns == Returns::List)
}

/// Where the items of the list a For each goes through come from, read on
/// the Rhai its list's document generates (`FR-AUTO-167`–`FR-AUTO-169`):
/// none when they come from no value's change, or the checker does not
/// read it.
#[must_use]
pub fn origin_of(rhai: &str) -> Option<Origin> {
    origin(&super::parser::parse(rhai)?)
}

/// What the scope rule says of a document's generated Rhai that the
/// checker does not read, in its UTF-16 units: each `value` node with
/// `of` outside its scope or without that part, each `item` node read as
/// it was outside the For each's allowed items, each change's call that
/// is no node (an item's field read as it was, which only the checker's
/// tree tells), and each `schedule`, `every`, or `at` called
/// (`FR-AUTO-157`).
pub(super) fn unread(generated: &Generated, env: &BTreeMap<String, Type>, rule: &Rule) -> Vec<Diagnostic> {
    let mut diagnostics = called(&generated.rhai);
    let refuse = |range: std::ops::Range<usize>, message: String| Diagnostic {
        from: range.start,
        to: range.end,
        severity: Severity::Error,
        message,
    };
    let (found, ..) = scan_with_names(&generated.rhai);
    for (index, each) in found.iter().enumerate() {
        let Some(call) = each.what.call().filter(|call| CHANGES.contains(call)) else {
            continue;
        };
        let node = generated
            .nodes
            .iter()
            .find(|node| node.rhai.start == each.from);
        match node.map(|node| node.kind) {
            Some(NodeKind::Value) => {
                let Some(chip) = found.get(index + 1).filter(|_| each.what.is_change_chip()) else {
                    continue;
                };
                let value: String = generated
                    .rhai
                    .get(chip.bytes.clone())
                    .unwrap_or_default()
                    .to_owned();
                let range = node.map_or(each.from..each.to, |node| node.rhai.clone());
                if rule.scope.as_deref() != Some(value.as_str()) {
                    diagnostics.push(refuse(range, rule.out_of_scope(call, &value)));
                } else if let Some(ty) = env.get(&value)
                    && !Parts::of(ty).has(call)
                {
                    diagnostics.push(refuse(range, lacks(call)));
                }
            }
            Some(NodeKind::Item) => {
                if let Some(message) = rule.old_item(rule.item.as_ref()) {
                    let range = node.map_or(each.from..each.to, |node| node.rhai.clone());
                    diagnostics.push(refuse(range, message));
                }
            }
            _ if !matches!(each.what, What::Old { chip: false }) => {}
            // An item's field read as it was, written in code: only the
            // checker's tree tells whose item it is.
            _ => diagnostics.push(refuse(
                each.from..each.to,
                "old( of an item's field is read only in an expression this checker reads"
                    .to_owned(),
            )),
        }
    }
    diagnostics
}

/// What the change's function `call` is refused for, given a value without
/// that part (`FR-AUTO-166`).
pub(super) fn lacks(call: &str) -> String {
    if call == "edited" {
        "edited( reads a checklist's entries or a table's rows: this value has none".to_owned()
    } else {
        format!("{call}( reads what a list, a dictionary, a checklist, or a table gained or lost: a single value gains and loses nothing")
    }
}

/// Each call of `schedule`, `every`, or `at` in the code of `rhai`, not
/// after a `.`, found by its name (`FR-AUTO-157`): a schedule is written
/// only in a header.
pub(super) fn called(rhai: &str) -> Vec<Diagnostic> {
    let (_, names, _) = scan_with_names(rhai);
    names
        .iter()
        .filter(|name| !name.after_dot)
        .filter(|name| {
            matches!(
                rhai.get(name.bytes.clone()),
                Some("schedule" | "every" | "at")
            ) && rhai
                .get(name.bytes.end..)
                .is_some_and(|rest| rest.trim_start().starts_with('('))
        })
        .map(|name| Diagnostic {
            from: name.from,
            to: name.to,
            severity: Severity::Error,
            message: "A schedule is written only in a rule's header, as one of its events"
                .to_owned(),
        })
        .collect()
}

/// The rules' time warnings on the checker's tree: a rule whose header
/// holds no schedule comparing a time with the clock (`FR-AUTO-200`), and
/// a rule with a schedule in a zone other than UTC reading `today`
/// (`FR-AUTO-201`). A formula's are package T3b's.
pub(super) fn time_warnings(tree: &Expr, rule: &Rule) -> Vec<Diagnostic> {
    let mut warnings = Vec::new();
    if rule.formula {
        return warnings;
    }
    let mut stack = vec![(tree, false)];
    while let Some((expr, compared)) = stack.pop() {
        let comparison = matches!(
            &expr.kind,
            Kind::Binary { op, .. } if matches!(*op, "<" | "<=" | ">" | ">=" | "==" | "!=")
        );
        let compared = compared || comparison;
        match &expr.kind {
            Kind::Name(name) if matches!(name.text.as_str(), "now" | "today") => {
                if name.text == "today" && rule.zoned {
                    warnings.push(warning(
                        name.from,
                        name.to,
                        "today is the date in UTC, not in the schedule's time zone",
                    ));
                }
                if compared && !rule.schedule {
                    warnings.push(warning(name.from, name.to, CHECKED_ON_CHANGE));
                }
            }
            Kind::Call {
                function,
                args,
                method: true,
            } if compared
                && !rule.schedule
                && matches!(function.text.as_str(), "now" | "since" | "till")
                && matches!(args.first().map(|arg| &arg.kind), Some(Kind::Name(name)) if name.text == "time") =>
            {
                warnings.push(warning(function.from, function.to, CHECKED_ON_CHANGE));
                stack.extend(args.iter().map(|arg| (arg, compared)));
            }
            _ => stack.extend(children(expr).into_iter().map(|child| (child, compared))),
        }
    }
    warnings.sort_by_key(|warning| (warning.from, warning.to));
    warnings
}

/// What `FR-AUTO-200` tells.
const CHECKED_ON_CHANGE: &str =
    "This compares with the clock, but is checked only when the header's values change: add a \
     schedule to check it as time passes";

fn warning(from: usize, to: usize, message: &str) -> Diagnostic {
    Diagnostic {
        from,
        to,
        severity: Severity::Warning,
        message: message.to_owned(),
    }
}

/// The expressions directly inside `expr`.
pub(super) fn children(expr: &Expr) -> Vec<&Expr> {
    match &expr.kind {
        Kind::Template(items) | Kind::List(items) => items.iter().collect(),
        Kind::Map(entries) => entries.iter().map(|(_, value)| value).collect(),
        Kind::Field { receiver, .. } => vec![receiver],
        Kind::Call { args, .. } => args.iter().collect(),
        Kind::Binary { left, right, .. } => vec![left, right],
        Kind::Unary { operand, .. } => vec![operand],
        Kind::Lambda { body, .. } => vec![body],
        Kind::If {
            condition,
            then,
            otherwise,
        } => {
            let mut inside = vec![condition.as_ref(), then.as_ref()];
            inside.extend(otherwise.as_deref());
            inside
        }
        Kind::Int(_)
        | Kind::Float(_)
        | Kind::Str(_)
        | Kind::Bool(_)
        | Kind::Unit
        | Kind::Name(_) => Vec::new(),
    }
}
