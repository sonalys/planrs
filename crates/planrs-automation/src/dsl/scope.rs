use std::collections::BTreeMap;

use super::catalog::{Returns, functions};
use super::document::{Generated, NodeKind};
use super::parser::{Expr, Kind};
use super::scan::{What, scan_with_names, value_chip};
use crate::dsl::{Diagnostic, Severity, Type};
pub const CHANGES: [&str; 4] = ["old", "added", "removed", "edited"];
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    Whole,
    Old,
    Added,
    Removed,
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
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    pub value: String,
    pub part: Part,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Parts {
    Single,
    Items,
    Entries,
    Keys,
}

impl Parts {
    #[must_use]
    pub fn of(ty: &Type) -> Self {
        match ty {
            Type::List {
                item: Some(item), ..
            } if matches!(item.as_ref(), Type::Record { .. }) => Self::Entries,
            Type::List { .. } => Self::Items,
            Type::Dict => Self::Keys,
            Type::Any => Self::Entries,
            _ => Self::Single,
        }
    }
    #[must_use]
    pub const fn events(self) -> &'static str {
        match self {
            Self::Single => ".changed only",
            Self::Items => ".changed, .added, and .removed",
            Self::Entries => ".changed, a field's .changed, .added, and .removed",
            Self::Keys => ".changed, a key's .changed, .added, and .removed",
        }
    }
    #[must_use]
    pub fn has(self, call: &str) -> bool {
        match call {
            "added" | "removed" => self != Self::Single,
            "edited" => self == Self::Entries,
            _ => true,
        }
    }
}
#[allow(clippy::struct_excessive_bools)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rule {
    pub scope: Option<String>,
    pub schedule: bool,
    pub server: bool,
    pub zoned: bool,
    pub item: Option<Origin>,
    pub formula: bool,
    pub trigger_payload: Option<Type>,
    pub plugin_triggers: Vec<(String, String)>,
}
pub const FORMULA: Rule = Rule {
    scope: None,
    schedule: false,
    server: false,
    zoned: false,
    item: None,
    formula: true,
    trigger_payload: None,
    plugin_triggers: Vec::new(),
};

impl Rule {
    #[must_use]
    pub const fn is_server(&self) -> bool {
        self.schedule || self.server
    }
    pub(super) fn out_of_scope(&self, call: &str, value: &str) -> String {
        let event = match call {
            "added" | "removed" => call,
            _ => "changed",
        };
        let why = if self.schedule {
            "; a schedule starts this rule with no change at all"
        } else if !self.plugin_triggers.is_empty() {
            "; a plugin trigger starts this rule with no change at all"
        } else if self.server {
            "; a poll deadline starts this rule with no change at all"
        } else if self.scope.is_some() {
            "; this rule starts on another value"
        } else if self.formula {
            "; a formula has no change to read"
        } else {
            "; this rule starts on more than one value"
        };
        format!("{call}({value}) needs a rule that starts only on {value}: on {value}.{event}{why}")
    }
    #[must_use]
    pub fn item_write(&self) -> Option<&'static str> {
        matches!(
            &self.item,
            Some(Origin {
                part: Part::Removed,
                ..
            })
        )
        .then_some("The items of removed(…) are gone: their fields are read, never written")
    }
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
            (None, [first, ..]) if keeps(&function.text) => origin(first),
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
pub(super) fn keeps(name: &str) -> bool {
    functions()
        .iter()
        .filter(|function| function.name == name)
        .any(|function| function.returns == Returns::List)
}
#[must_use]
pub fn origin_of(rhai: &str) -> Option<Origin> {
    origin(&super::parser::parse(rhai)?)
}
pub(super) fn unread(
    generated: &Generated,
    env: &BTreeMap<String, Type>,
    rule: &Rule,
) -> Vec<Diagnostic> {
    let mut diagnostics = Vec::new();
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
            _ => diagnostics.push(refuse(
                each.from..each.to,
                "old( of an item's field is read only in an expression this checker reads"
                    .to_owned(),
            )),
        }
    }
    diagnostics
}
pub(super) fn lacks(call: &str) -> String {
    if call == "edited" {
        "edited( reads a checklist's entries or a table's rows: this value has none".to_owned()
    } else {
        format!(
            "{call}( reads what a list, a dictionary, a checklist, or a table gained or lost: a single value gains and loses nothing"
        )
    }
}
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
                if compared && !rule.is_server() {
                    warnings.push(warning(name.from, name.to, CHECKED_ON_CHANGE));
                }
            }
            Kind::Call {
                function,
                args,
                method: true,
            } if compared
                && !rule.is_server()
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
const CHECKED_ON_CHANGE: &str = "This compares with the clock, but is checked only when the header's values change: add a \
     schedule to check it as time passes";

fn warning(from: usize, to: usize, message: &str) -> Diagnostic {
    Diagnostic {
        from,
        to,
        severity: Severity::Warning,
        message: message.to_owned(),
    }
}
pub(super) fn children(expr: &Expr) -> Vec<&Expr> {
    match &expr.kind {
        Kind::Template { items, .. } | Kind::List(items) => items.iter().collect(),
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

#[cfg(test)]
mod tests {
    use std::ops::Range;

    use planrs_richtext::expression::{Expression, Piece};

    use super::super::catalog::functions;
    use super::super::check::rewrite_in;
    use super::super::document::{
        DocumentCheck, check_rule_document, complete_document, complete_rule_document, import,
    };
    use super::super::testing::{Page, page};
    use super::*;
    use crate::dsl::Env;
    use crate::plugins::PluginCatalog;

    fn on(value: &str) -> Rule {
        Rule {
            scope: Some(value.to_owned()),
            ..Rule::default()
        }
    }

    const SCHEDULED: Rule = Rule {
        scope: None,
        schedule: true,
        server: true,
        zoned: false,
        item: None,
        formula: false,
        trigger_payload: None,
        plugin_triggers: Vec::new(),
    };
    fn with_item(page: &Page) -> Env {
        let mut env = page.env.clone();
        if let Some(Type::List {
            item: Some(item), ..
        }) = page.env.get(&page.tasks)
        {
            env.insert("t".to_owned(), item.as_ref().clone());
        }
        env
    }
    fn checked(rhai: &str, rule: &Rule, item: bool, page: &Page) -> DocumentCheck {
        let name = item.then_some("t");
        let document = import(rhai, name).unwrap_or_else(|error| panic!("{rhai}: {error:?}"));
        check_rule_document(
            &document,
            name,
            &if item {
                with_item(page)
            } else {
                page.env.clone()
            },
            None,
            &PluginCatalog::default(),
            rule,
        )
    }

    fn errors(found: &DocumentCheck) -> Vec<(String, Range<usize>)> {
        found
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.severity == Severity::Error)
            .map(|diagnostic| (diagnostic.message.clone(), diagnostic.from..diagnostic.to))
            .collect()
    }

    fn clean(rhai: &str, rule: &Rule, page: &Page) -> Type {
        let found = checked(rhai, rule, false, page);
        assert!(found.diagnostics.is_empty(), "{rhai}: {found:?}");
        found.ty
    }
    fn refused(rhai: &str, rule: &Rule, item: bool, page: &Page) -> (String, Range<usize>) {
        let found = checked(rhai, rule, item, page);
        let errors = errors(&found);
        assert_eq!(errors.len(), 1, "{rhai}: {found:?}");
        errors.into_iter().next().unwrap_or_default()
    }
    #[test]
    fn the_change_is_read_only_in_its_scope() {
        for call in CHANGES {
            let help = functions()
                .iter()
                .find(|function| function.id == call)
                .map(|function| function.about);
            assert!(
                help.is_some_and(|help| help.contains("not the value")
                    && help.contains("only in a rule that starts only on")),
                "{call}: {help:?}"
            );
        }
        let p = page();
        let (status, due, tasks, meta) = (&p.status, &p.due, &p.tasks, &p.meta);
        assert_eq!(
            clean(&format!("old({status}) != {status}"), &on(status), &p),
            Type::Boolean
        );
        let wanted = format!("old({due}) needs a rule that starts only on {due}: on {due}.changed");
        for (rule, why) in [
            (on(status), "; this rule starts on another value"),
            (FORMULA, "; a formula has no change to read"),
            (
                SCHEDULED,
                "; a schedule starts this rule with no change at all",
            ),
            (Rule::default(), "; this rule starts on more than one value"),
        ] {
            let (message, at) = refused(&format!("old({due}) == {due}"), &rule, false, &p);
            assert_eq!(message, format!("{wanted}{why}"));
            assert_eq!(at, 1..2);
        }
        let (message, _) = refused(&format!("added({tasks}).count()"), &on(status), false, &p);
        assert!(message.contains(&format!("on {tasks}.added")), "{message}");
        let (message, at) = refused(&format!("{tasks}.added == []"), &on(tasks), false, &p);
        assert!(
            message.starts_with("The change's parts are functions"),
            "{message}"
        );
        assert!(
            message.ends_with(&format!(
                "in a rule that starts only on {tasks}: on {tasks}.added"
            )),
            "{message}"
        );
        assert_eq!(at, 1..8);
        let (message, _) = refused(&format!("{tasks}.edited()"), &on(tasks), false, &p);
        assert!(message.contains("edited(…)"), "{message}");
        clean(&format!("{meta}.added == 1"), &on(meta), &p);
        let (message, at) = refused(&format!("\"a\" in old({due})"), &on(status), false, &p);
        assert_eq!(
            message,
            format!("{wanted}; this rule starts on another value")
        );
        assert_eq!(at, 8..9);
        assert!(
            checked(&format!("\"a\" in old({status})"), &on(status), false, &p)
                .diagnostics
                .iter()
                .all(|diagnostic| diagnostic.severity == Severity::Warning)
        );
    }
    #[test]
    fn the_changes_parts_have_their_values_types() {
        let p = page();
        let ty = |value: &str| p.env.get(value).cloned().unwrap_or(Type::Any);
        for (rhai, value, gives) in [
            (format!("old({})", p.status), &p.status, Type::String),
            (format!("old({})", p.tasks), &p.tasks, ty(&p.tasks)),
            (format!("added({})", p.tasks), &p.tasks, ty(&p.tasks)),
            (format!("removed({})", p.tasks), &p.tasks, ty(&p.tasks)),
            (
                format!("added({})", p.releases),
                &p.releases,
                ty(&p.releases),
            ),
            (format!("removed({})", p.tags), &p.tags, ty(&p.tags)),
            (format!("added({})", p.meta), &p.meta, Type::Dict),
            (format!("edited({})", p.tasks), &p.tasks, ty(&p.tasks)),
            (
                format!("edited({})", p.releases),
                &p.releases,
                ty(&p.releases),
            ),
            (
                format!("edited({}).count()", p.releases),
                &p.releases,
                Type::Integer,
            ),
        ] {
            assert_eq!(clean(&rhai, &on(value), &p), gives, "{rhai}");
        }
    }
    #[test]
    fn a_part_the_value_lacks_is_refused() {
        let p = page();
        for (rhai, value, says, at) in [
            (
                format!("added({})", p.status),
                &p.status,
                "a single value",
                1..2,
            ),
            (
                format!("removed({})", p.due),
                &p.due,
                "a single value",
                1..2,
            ),
            (
                format!("edited({})", p.tags),
                &p.tags,
                "edited( reads a checklist",
                1..2,
            ),
            (
                format!("edited({})", p.meta),
                &p.meta,
                "edited( reads a checklist",
                1..2,
            ),
            (
                format!("\"a\" in added({})", p.status),
                &p.status,
                "a single value",
                8..9,
            ),
        ] {
            let (message, place) = refused(&rhai, &on(value), false, &p);
            assert!(message.contains(says), "{rhai}: {message}");
            assert_eq!(place, at, "{rhai}");
        }
    }
    #[test]
    fn past_the_most_items_that_carry_what_they_were_one_was_nothing() {
        use crate::engine::{Bindings, Item, MOST_OLDS, compile, evaluate};
        let item = |n: usize| Item {
            now: serde_json::json!({ "n": n }),
            was: Some(serde_json::json!({ "n": n + 1 })),
        };
        let read = |bindings: &mut Bindings, text: &str| {
            let ast = compile(bindings, text).unwrap();
            evaluate(bindings, &ast).unwrap()
        };
        let mut bindings = Bindings::names(std::iter::empty());
        let mark = bindings.mark();
        let items: Vec<Item> = (0..=MOST_OLDS).map(item).collect();
        let list = bindings.items(&items, &Type::Any).unwrap();
        bindings.bind("l", list);
        assert_eq!(
            read(&mut bindings, "__old_of(l[0]).n"),
            serde_json::json!(1)
        );
        let final_one = format!("__old_of(l[{}]).n", MOST_OLDS - 1);
        assert_eq!(
            read(&mut bindings, &final_one),
            serde_json::json!(MOST_OLDS)
        );
        let past = format!("__old_of(l[{MOST_OLDS}]).n");
        assert_eq!(read(&mut bindings, &past), serde_json::Value::Null);
        bindings.rewind(mark);
        let one = bindings.item(&item(7), &Type::Any).unwrap();
        bindings.bind("t", one);
        assert_eq!(read(&mut bindings, "__old_of(t).n"), serde_json::json!(8));
    }
    #[test]
    fn an_items_field_is_read_as_it_was() {
        let p = page();
        let tasks = &p.tasks;
        for rhai in [
            format!("{tasks}.any(|t| t.checked && !old(t.checked))"),
            format!("edited({tasks}).filter(|e| old(e.label) != e.label).count() > 0"),
            format!("{tasks}.filter(|t| t.checked).any(|t| !old(t.checked))"),
            format!("{tasks}.reduce(|n, t| if old(t.checked) {{ n + 1 }} else {{ n }}, 0)"),
        ] {
            clean(&rhai, &on(tasks), &p);
        }
        let each = Rule {
            item: origin_of(tasks),
            ..on(tasks)
        };
        assert_eq!(
            each.item,
            Some(Origin {
                value: tasks.clone(),
                part: Part::Whole
            })
        );
        let found = checked("old(t.checked) != t.checked", &each, true, &p);
        assert!(found.diagnostics.is_empty(), "{found:?}");
        let env = with_item(&p);
        let ran = rewrite_in(
            &format!("{tasks}.any(|t| !old(t.checked))"),
            &env,
            &PluginCatalog::default(),
            Some(&on(tasks)),
            None,
        );
        assert_eq!(
            ran.text,
            format!("{tasks}.any(|t| !truthy(__old_of(t).checked))")
        );
        let entry = |checked: bool, was: bool| crate::engine::Item {
            now: serde_json::json!({ "checked": checked }),
            was: Some(serde_json::json!({ "checked": was })),
        };
        let mut bindings = crate::engine::Bindings::names(std::iter::empty());
        let list = bindings
            .items(&[entry(true, true), entry(true, false)], &Type::Any)
            .unwrap();
        bindings.bind(tasks, list);
        let ast = crate::engine::compile(&bindings, &ran.text).unwrap();
        let given = crate::engine::evaluate(&mut bindings, &ast);
        assert_eq!(given, Ok(serde_json::json!(true)));
        let dated = Type::Record {
            fields: BTreeMap::from([("due".to_owned(), Type::Time)]),
        };
        let mut bindings = crate::engine::Bindings::names(std::iter::empty());
        let item = crate::engine::Item {
            now: serde_json::json!({ "due": "2026-12-24" }),
            was: Some(serde_json::json!({ "due": "2026-12-01" })),
        };
        let item = bindings.item(&item, &dated).unwrap();
        bindings.bind("t", item);
        let ast = crate::engine::compile(&bindings, "__old_of(t).due").unwrap();
        let was = crate::engine::evaluate_value(&mut bindings, &ast).unwrap();
        assert!(was.is::<super::super::times::Time>(), "{was:?}");
        let ast = crate::engine::compile(&bindings, "__old_of(#{ due: 1 }).due").unwrap();
        assert_eq!(
            crate::engine::evaluate(&mut bindings, &ast),
            Ok(serde_json::Value::Null)
        );
        let ran = rewrite_in(
            "old(t.checked) != t.checked",
            &env,
            &PluginCatalog::default(),
            Some(&each),
            Some("t"),
        );
        assert_eq!(ran.text, "__old_of(t).checked != t.checked");
        let (message, _) = refused(
            &format!("{tasks}.any(|t| t._old.checked)"),
            &on(tasks),
            false,
            &p,
        );
        assert!(message.contains("‘_old’"), "{message}");
        for written in [
            format!("{tasks}.any(|t| __old_of(t).checked)"),
            format!("{tasks}.any(|t| t.__old.checked)"),
        ] {
            let (message, _) = refused(&written, &on(tasks), false, &p);
            assert_eq!(message, crate::dsl::check::OWN_NAME, "{written}");
        }
        let text = Expression::Code(vec![Piece::Text("old(t.checked)".to_owned())]);
        let found = check_rule_document(
            &text,
            Some("t"),
            &env,
            None,
            &PluginCatalog::default(),
            &each,
        );
        assert!(
            errors(&found)
                .iter()
                .any(|(message, _)| message.contains("instead of writing old(…)")),
            "{found:?}"
        );
    }
    #[test]
    fn an_item_with_no_before_has_no_old_field() {
        let p = page();
        let tasks = &p.tasks;
        for (rhai, says) in [
            (
                format!("added({tasks}).any(|t| old(t.checked))"),
                "had no before",
            ),
            (
                format!("removed({tasks}).any(|t| old(t.checked))"),
                "already as they were",
            ),
            (
                format!("old({tasks}).any(|t| old(t.checked))"),
                "already as they were",
            ),
            (
                "[#{a: true}].any(|x| old(x.a))".to_owned(),
                "old( reads a field of an item",
            ),
        ] {
            let (message, _) = refused(&rhai, &on(tasks), false, &p);
            assert!(message.contains(says), "{rhai}: {message}");
        }
        let added = Rule {
            item: origin_of(&format!("added({tasks}).filter(|t| t.checked)")),
            ..on(tasks)
        };
        assert_eq!(
            added.item.as_ref().map(|origin| origin.part),
            Some(Part::Added)
        );
        let (message, at) = refused("old(t.checked)", &added, true, &p);
        assert!(message.contains("had no before"), "{message}");
        assert_eq!(at, 1..2);
        let (message, at) = refused("\"a\" in old(t.label)", &added, true, &p);
        assert!(message.contains("had no before"), "{message}");
        assert_eq!(at, 8..9);
    }
    #[test]
    fn a_removed_item_is_never_written() {
        let p = page();
        for (list, refused) in [
            (format!("removed({})", p.tasks), true),
            (format!("removed({}).filter(|t| t.checked)", p.tasks), true),
            (format!("added({})", p.tasks), false),
            (format!("edited({})", p.tasks), false),
            (p.tasks.clone(), false),
        ] {
            let rule = Rule {
                item: origin_of(&list),
                ..on(&p.tasks)
            };
            assert_eq!(rule.item_write().is_some(), refused, "{list}");
        }
    }
    #[test]
    fn the_change_is_offered_only_in_scope() {
        let p = page();
        let empty = Expression::default();
        let offered = |rule: Option<&Rule>| {
            let catalog = PluginCatalog::default();
            let found = match rule {
                Some(rule) => complete_rule_document(&empty, None, 1, &p.env, None, &catalog, rule),
                None => complete_document(&empty, None, 1, &p.env, None, &catalog),
            };
            let mut labels: Vec<String> = found
                .completions
                .into_iter()
                .map(|completion| completion.label)
                .filter(|label| CHANGES.contains(&label.as_str()))
                .collect();
            labels.sort();
            labels
        };
        assert_eq!(
            offered(Some(&on(&p.tasks))),
            ["added", "edited", "old", "removed"]
        );
        assert_eq!(
            offered(Some(&on(&p.releases))),
            ["added", "edited", "old", "removed"]
        );
        assert_eq!(offered(Some(&on(&p.tags))), ["added", "old", "removed"]);
        assert_eq!(offered(Some(&on(&p.meta))), ["added", "old", "removed"]);
        assert_eq!(offered(Some(&on(&p.status))), ["old"]);
        assert!(offered(Some(&FORMULA)).is_empty());
        assert!(offered(Some(&SCHEDULED)).is_empty());
        assert!(offered(None).is_empty());
    }
    #[test]
    fn a_schedule_is_written_only_in_a_header() {
        let p = page();
        for (rhai, at) in [
            ("schedule(\"0 9 * * *\") == 1".to_owned(), 1..9),
            ("every(time.day) == 1".to_owned(), 1..6),
            ("\"a\" in at(\"2027-01-01 09:00\")".to_owned(), 8..10),
        ] {
            let (message, place) = refused(&rhai, &on(&p.status), false, &p);
            assert_eq!(
                message,
                "A schedule is written only in a rule's header, as one of its events"
            );
            assert_eq!(place, at, "{rhai}");
        }
        assert!(called(&format!("{}.every(|t| t.checked)", p.tasks)).is_empty());
    }
    #[test]
    fn rules_are_warned_of_the_clock() {
        let p = page();
        let due = &p.due;
        let warned = |rhai: &str, rule: &Rule| -> Vec<(String, Range<usize>)> {
            let found = checked(rhai, rule, false, &p);
            assert!(errors(&found).is_empty(), "{rhai}: {found:?}");
            found
                .diagnostics
                .into_iter()
                .map(|diagnostic| (diagnostic.message, diagnostic.from..diagnostic.to))
                .collect()
        };
        let on_due = on(due);
        let found = warned(&format!("{due} < now"), &on_due);
        assert_eq!(found.len(), 1);
        assert!(
            found[0]
                .0
                .contains("checked only when the header's values change")
        );
        assert_eq!(found[0].1, 5..8);
        assert_eq!(
            warned(&format!("time.since({due}) > time.day"), &on_due)[0].1,
            6..11
        );
        assert_eq!(warned(&format!("{due} <= today"), &on_due).len(), 1);
        assert!(warned(&format!("{due} < now"), &SCHEDULED).is_empty());
        assert!(warned(&format!("{due} < now"), &FORMULA).is_empty());
        assert!(warned("now", &on_due).is_empty());
        let zoned = Rule {
            zoned: true,
            ..SCHEDULED
        };
        let found = warned(&format!("{due} == today"), &zoned);
        assert_eq!(found.len(), 1);
        assert!(found[0].0.starts_with("today is the date in UTC"));
        assert_eq!(found[0].1, 6..11);
        assert!(warned(&format!("{due} == today"), &SCHEDULED).is_empty());
    }
}
