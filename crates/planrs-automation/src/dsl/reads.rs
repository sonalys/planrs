use std::collections::{BTreeMap, BTreeSet};

use planrs_richtext::expression::Expression;

use super::document::{generate, value_name, values};
use super::parser::{Expr, Kind, parse};
use super::scan::{Address, At, column_chip, value_chip};
use super::scope::children;
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Watch {
    pub whole: bool,
    pub entries: bool,
    pub fields: BTreeSet<String>,
    pub keys: BTreeSet<Vec<String>>,
    pub truth: bool,
}
pub type Reads = BTreeMap<String, Watch>;
const MEMBERSHIP: [&str; 4] = ["count", "length", "len", "is_empty"];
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
                        let watch = self.watch(&name.text);
                        watch.entries = true;
                        watch.fields.insert(path[0].clone());
                    }
                    Kind::Name(name) if value_chip(&name.text).is_some() => {
                        self.watch(&name.text).keys.insert(path);
                    }
                    _ => {
                        if let Some(value) = source(at) {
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
    fn truth(&mut self, expr: &Expr) {
        match &expr.kind {
            Kind::Name(name) if value_chip(&name.text).is_some() => {
                self.watch(&name.text).truth = true;
            }
            _ => self.visit(expr),
        }
    }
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
        let document = import("t.checked && !t.label.is_empty()", Some("t")).unwrap_or_default();
        assert_eq!(
            reads_document(&document, Some("t"), Some(tasks)),
            Reads::from([(
                tasks.clone(),
                watch(false, false, &["checked", "label"], &[])
            )])
        );
        let document = import(&format!("\"a\" in {status}"), None).unwrap_or_default();
        assert_eq!(
            reads_document(&document, None, None),
            Reads::from([(status.clone(), watch(true, false, &[], &[]))])
        );
    }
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
