//! What an expression reads of each value (DR-0071 decisions 7 and 9,
//! package T1), at the grain a change can be told at: all of a value; a
//! list's entries, rows, or items, which there are and in what order, and
//! not what they hold (`#Tasks.count()`); the fields of its entries or
//! rows a list function's lambda reads (`#Tasks.count(|t| t.checked)`
//! reads `checked`); or a value inside a dictionary at its keys
//! (`#Meta.owner`). Package T2 watches a formula's values (`FR-AUTO-183`)
//! and finds the loop rules (`FR-AUTO-063`, `FR-AUTO-064`) by it.
//!
//! Read on the checker's tree of the Rhai a document generates; where the
//! checker does not read it, each value is read whole.

use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::Expression;

use super::document::{generate, value_name, values};
use super::parser::{Expr, Kind, parse};
use super::scan::{Address, At, column_chip, value_chip};
use super::scope::children;

/// How much of a value an expression reads.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Watch {
    /// All of it.
    pub whole: bool,
    /// Which entries, rows, items, or keys it holds, and their order.
    pub entries: bool,
    /// These fields of its entries or rows.
    pub fields: BTreeSet<String>,
    /// The values inside it at these keys.
    pub keys: BTreeSet<Vec<String>>,
    /// It for its truth alone (`if #Tasks`, `#A && #B`, `!#X`,
    /// FR-AUTO-189): a list's entries, which there are; a single value
    /// whole. Which it is, the value's type tells.
    pub truth: bool,
}

/// What an expression reads, by each value's generated name.
pub type Reads = BTreeMap<String, Watch>;

/// List functions that read only which items a list holds, not what
/// they hold.
const MEMBERSHIP: [&str; 4] = ["count", "length", "len", "is_empty"];

/// What the Rhai `rhai` reads, in the For each whose item `item` (its
/// name, and the value whose entries it goes through) is; none when the
/// checker does not read it.
#[must_use]
pub fn reads(rhai: &str, item: Option<(&str, &str)>) -> Option<Reads> {
    let tree = parse(rhai)?;
    let mut walk = Walk {
        reads: Reads::new(),
        items: item
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .into_iter()
            .collect(),
    };
    walk.visit(&tree);
    Some(walk.reads)
}

/// What a document reads ([`reads`] on its Rhai), in the For each whose
/// item is named `item`, going through the entries of the value named
/// `list`; each of its values whole where the checker does not read it.
#[must_use]
pub fn reads_document(document: &Expression, item: Option<&str>, list: Option<&str>) -> Reads {
    let generated = generate(document, item);
    let item = item.zip(list);
    reads(&generated.rhai, item).unwrap_or_else(|| {
        values(document)
            .iter()
            .map(|value| {
                (
                    value_name(value),
                    Watch {
                        whole: true,
                        ..Watch::default()
                    },
                )
            })
            .collect()
    })
}

struct Walk {
    reads: Reads,
    /// Each item in scope, a lambda's parameter or the For each's item,
    /// with the value whose entries it goes through.
    items: BTreeMap<String, String>,
}

impl Walk {
    fn watch(&mut self, value: &str) -> &mut Watch {
        self.reads.entry(value.to_owned()).or_default()
    }

    fn visit(&mut self, expr: &Expr) {
        match &expr.kind {
            Kind::Name(name) => {
                if value_chip(&name.text).is_some() {
                    self.watch(&name.text).whole = true;
                } else if let Some(value) = self.items.get(&name.text).cloned() {
                    // An item read as itself reads every field of it.
                    self.watch(&value).whole = true;
                }
            }
            Kind::Field { .. } => {
                let mut path = Vec::new();
                let mut at = expr;
                while let Kind::Field { receiver, field } = &at.kind {
                    path.push(field.text.clone());
                    at = receiver;
                }
                path.reverse();
                match &at.kind {
                    Kind::Name(name) if self.items.contains_key(&name.text) => {
                        let value = self.items.get(&name.text).cloned().unwrap_or_default();
                        if let Some(field) = path.first() {
                            self.watch(&value).fields.insert(field.clone());
                        }
                    }
                    Kind::Name(name)
                        if matches!(
                            value_chip(&name.text),
                            Some(Address {
                                at: At::Block { .. },
                                ..
                            })
                        ) && path.len() == 1
                            && column_chip(&path[0]).is_some() =>
                    {
                        // FR-AUTO-228: `#Table.#Col` watches the table's rows
                        // and that column.
                        let watch = self.watch(&name.text);
                        watch.entries = true;
                        watch.fields.insert(path[0].clone());
                    }
                    Kind::Name(name) if value_chip(&name.text).is_some() => {
                        self.watch(&name.text).keys.insert(path);
                    }
                    _ => {
                        if let Some(value) = source(at) {
                            // FR-AUTO-228: chained column/field projection
                            // (e.g. `#Table.filter(...).#Col.sum()`) watches
                            // entries, filter predicates, and the projected
                            // column/field.
                            self.list(at, &value);
                            if let Some(field) = path.first() {
                                self.watch(&value).fields.insert(field.clone());
                            }
                        } else {
                            self.visit(at);
                        }
                    }
                }
            }
            // A value read for its truth (FR-AUTO-189): a list only for
            // which entries it has (DR-0071 decision 7).
            Kind::If {
                condition,
                then,
                otherwise,
            } => {
                self.truth(condition);
                self.visit(then);
                if let Some(otherwise) = otherwise {
                    self.visit(otherwise);
                }
            }
            Kind::Binary { op, left, right } if matches!(*op, "&&" | "||") => {
                self.truth(left);
                self.truth(right);
            }
            Kind::Unary { op: "!", operand } => self.truth(operand),
            Kind::Call {
                function,
                args,
                method: true,
            } if args.first().and_then(source).is_some() => {
                let (Some((receiver, rest)), Some(value)) =
                    (args.split_first(), args.first().and_then(source))
                else {
                    return;
                };
                let lambdas = rest
                    .iter()
                    .any(|arg| matches!(arg.kind, Kind::Lambda { .. }));
                if lambdas || MEMBERSHIP.contains(&function.text.as_str()) {
                    self.list(receiver, &value);
                    self.arguments(rest, &value);
                } else {
                    self.watch(&value).whole = true;
                    self.arguments(rest, &value);
                }
            }
            _ => {
                for child in children(expr) {
                    self.visit(child);
                }
            }
        }
    }

    /// `expr` read for its truth alone: a value's name is read so.
    fn truth(&mut self, expr: &Expr) {
        match &expr.kind {
            Kind::Name(name) if value_chip(&name.text).is_some() => {
                self.watch(&name.text).truth = true;
            }
            _ => self.visit(expr),
        }
    }

    /// A list gone through, the value whose entries it holds `value`:
    /// which entries there are is read, and what a list function that
    /// keeps its items reads of them.
    fn list(&mut self, expr: &Expr, value: &str) {
        self.watch(value).entries = true;
        if let Kind::Call {
            args, method: true, ..
        } = &expr.kind
            && let Some((receiver, rest)) = args.split_first()
        {
            self.list(receiver, value);
            self.arguments(rest, value);
        }
    }

    /// The arguments of a list function of `value`'s entries: a lambda's
    /// item (its last parameter, after `reduce`'s total) reads them.
    fn arguments(&mut self, args: &[Expr], value: &str) {
        for arg in args {
            match &arg.kind {
                Kind::Lambda { params, body } => {
                    let saved = self.items.clone();
                    for (index, param) in params.iter().enumerate() {
                        if index + 1 == params.len() {
                            self.items.insert(param.text.clone(), value.to_owned());
                        } else {
                            self.items.remove(&param.text);
                        }
                    }
                    self.visit(body);
                    self.items = saved;
                }
                _ => self.visit(arg),
            }
        }
    }
}

/// The value whose entries the list `expr` holds: a chip, or a list
/// function that keeps its items of one.
fn source(expr: &Expr) -> Option<String> {
    match &expr.kind {
        Kind::Name(name) if value_chip(&name.text).is_some() => Some(name.text.clone()),
        Kind::Call {
            function,
            args,
            method: true,
        } if super::scope::keeps(&function.text) => source(args.first()?),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::super::document::import;
    use super::super::testing::page;
    use super::*;

    fn watch(whole: bool, entries: bool, fields: &[&str], keys: &[&[&str]]) -> Watch {
        Watch {
            whole,
            entries,
            fields: fields.iter().map(|field| (*field).to_owned()).collect(),
            keys: keys
                .iter()
                .map(|path| path.iter().map(|key| (*key).to_owned()).collect())
                .collect(),
            truth: false,
        }
    }

    // DR-0071 decision 7 (package T1, for FR-AUTO-183 in package T2): what
    // an expression reads, at the grain of a list's entries and its
    // entries' fields, and of a dictionary's keys; through a list function
    // that keeps its items, a lambda's item, and the For each's item.
    #[test]
    fn reads_are_told_at_the_grain_of_fields() {
        let p = page();
        let (status, tasks, tags, meta) = (&p.status, &p.tasks, &p.tags, &p.meta);
        for (rhai, read) in [
            (
                format!("{tasks}.count(|t| t.checked)"),
                vec![(tasks, watch(false, true, &["checked"], &[]))],
            ),
            (
                format!("{tasks}.count()"),
                vec![(tasks, watch(false, true, &[], &[]))],
            ),
            (
                format!("{tasks}.filter(|t| t.checked).map(|t| t.label)"),
                vec![(tasks, watch(false, true, &["checked", "label"], &[]))],
            ),
            (
                format!("{tasks}.filter(|t| !t.checked).count() == 0 && {status} != \"Done\""),
                vec![
                    (tasks, watch(false, true, &["checked"], &[])),
                    (status, watch(true, false, &[], &[])),
                ],
            ),
            (
                format!("{tasks}.reduce(|n, t| if t.checked {{ n + 1 }} else {{ n }}, 0)"),
                vec![(tasks, watch(false, true, &["checked"], &[]))],
            ),
            (
                format!("{tasks}.any(|t| t == #{{}})"),
                vec![(tasks, watch(true, true, &[], &[]))],
            ),
            (
                format!("{tags}.contains(\"a\")"),
                vec![(tags, watch(true, false, &[], &[]))],
            ),
            (
                format!("{meta}.owner.email == \"a\""),
                vec![(meta, watch(false, false, &[], &[&["owner", "email"]]))],
            ),
        ] {
            let expected: Reads = read
                .into_iter()
                .map(|(value, watch)| (value.clone(), watch))
                .collect();
            assert_eq!(reads(&rhai, None), Some(expected), "{rhai}");
        }
        // The For each's item reads the fields of its list's entries.
        let document = import("t.checked && !t.label.is_empty()", Some("t")).unwrap_or_default();
        assert_eq!(
            reads_document(&document, Some("t"), Some(tasks)),
            Reads::from([(
                tasks.clone(),
                watch(false, false, &["checked", "label"], &[])
            )])
        );
        // Where the checker does not read the Rhai, each value whole.
        let document = import(&format!("\"a\" in {status}"), None).unwrap_or_default();
        assert_eq!(
            reads_document(&document, None, None),
            Reads::from([(status.clone(), watch(true, false, &[], &[]))])
        );
    }

    // FR-AUTO-228: column projections (`#Table.#Amount`, chained
    // `.filter(...).#Amount.sum()`, `.unique().join(...)`) watch `entries = true`
    // and every projected/filtered column; a single row object still watches keys.
    #[test]
    fn column_projections_watch_entries_and_projected_fields() {
        let p = page();
        let doc = "0190a000_0000_7000_8000_00000000d0c1";
        let table = format!("v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c2");
        let row = format!(
            "v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c2_row_0190a000_0000_7000_8000_00000000f001"
        );
        let col_amount = "v_col_0190a000_0000_7000_8000_00000000c001";
        let col_active = "v_col_0190a000_0000_7000_8000_00000000c002";
        let col_status = "v_col_0190a000_0000_7000_8000_00000000c003";
        let tasks = &p.tasks;

        for (rhai, expected_value, expected_watch) in [
            (
                format!("{table}.{col_amount}.sum()"),
                table.clone(),
                watch(false, true, &[col_amount], &[]),
            ),
            (
                format!("{table}.filter(|r| r.{col_active}).{col_amount}.sum()"),
                table.clone(),
                watch(false, true, &[col_active, col_amount], &[]),
            ),
            (
                format!("{table}.{col_status}.unique().join(\", \")"),
                table.clone(),
                watch(false, true, &[col_status], &[]),
            ),
            (
                format!("{table}.{col_amount}.filter(|a| a > 0).sum()"),
                table,
                watch(false, true, &[col_amount], &[]),
            ),
            (
                format!("{tasks}.filter(|t| t.checked).label.join(\", \")"),
                tasks.clone(),
                watch(false, true, &["checked", "label"], &[]),
            ),
            (
                format!("{row}.{col_amount}"),
                row,
                watch(false, false, &[], &[&[col_amount]]),
            ),
        ] {
            assert_eq!(
                reads(&rhai, None),
                Some(Reads::from([(expected_value, expected_watch)])),
                "{rhai}"
            );
        }
    }
}
