use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::super::{Plugins, check, read_rule, rewrite, rewrite_in, to_run};
use super::{checked, checklist, clean, env, error, holds, only, span, stored, values};
use crate::dsl::places::rhai_index;
use crate::dsl::testing::run;
use crate::dsl::times::{from_script, to_script};
use crate::dsl::{Env, Severity, Type};
use crate::engine::{self, Bindings};
use crate::plugins::PluginCatalog;
#[test]
fn list_functions_take_typed_lambdas() {
    let entries = Type::list(Some(checklist()));
    assert_eq!(clean("tasks.filter(|t| !t.checked)"), entries);
    assert_eq!(
        clean("tasks.map(|t| t.label)"),
        Type::list(Some(Type::String))
    );
    assert_eq!(clean("tasks.reduce(|n, t| n + 1, 0)"), Type::Integer);
    assert_eq!(clean("tasks.all(|t| t.checked)"), Type::Boolean);
    assert_eq!(clean("tasks.any(|t| t.label == status)"), Type::Boolean);
    assert_eq!(clean("tasks.count(|t| !t.checked)"), Type::Integer);
    assert_eq!(clean("tasks.find(|t| t.checked)"), checklist());
    assert_eq!(
        clean("tasks.filter(|t| !t.checked).map(|t| t.label).count()"),
        Type::Integer
    );
    assert_eq!(
        clean("tags.filter(|tag| tag.contains(\"a\"))").name(),
        "[]text"
    );

    assert_eq!(stored("tasks.filter(|t| !t.checked).count()"), json!(2));
    assert_eq!(
        stored("tasks.map(|t| t.label)"),
        json!(["Ship", "Plan", "Test"])
    );
    assert_eq!(
        stored("tasks.reduce(|n, t| n + t.label.len(), 0)"),
        json!(12)
    );
    assert_eq!(stored("tasks.any(|t| t.label == \"Plan\")"), json!(true));
    assert_eq!(stored("tasks.all(|t| t.checked)"), json!(false));
    assert_eq!(stored("tasks.count(|t| t.checked)"), json!(1));
    assert_eq!(stored("tasks.find(|t| !t.checked).label"), json!("Plan"));
    assert_eq!(
        stored("tasks.filter(|t| t.label != status).count()"),
        json!(3)
    );
}
#[test]
fn list_aggregates_are_typed_from_the_items_or_the_lambda() {
    for (expression, ty) in [
        ("[1, 2].sum()", Type::Integer),
        ("[1, 2.5].sum()", Type::Float),
        ("sum(())", Type::Integer),
        ("tasks.sum(|t| t.label.length())", Type::Integer),
        ("tasks.sum(|t| due - today)", Type::Duration),
        ("[1, 2].avg()", Type::Float),
        ("tasks.avg(|t| now - due)", Type::Duration),
        ("dates.min()", Type::Time),
        ("[3, 1].max()", Type::Integer),
        ("[3, 1.5].min()", Type::Float),
        ("tasks.max(|t| due)", Type::Time),
        ("tasks.min(|t| progress * 1.5)", Type::Float),
        ("min(1, 2)", Type::Integer),
        ("max(1, 2.5)", Type::Float),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
    }
    for (expression, value) in [
        ("tasks.sum(|t| t.label.length())", json!(12)),
        ("tasks.sum(|t| if t.checked { 1 } else { 0 })", json!(1)),
        ("tasks.avg(|t| t.label.length())", json!(4.0)),
        ("dates.min()", json!("2026-12-01")),
        ("dates.max()", json!("2026-12-24")),
        ("tasks.max(|t| due)", json!("2026-12-01")),
    ] {
        assert_eq!(stored(expression), value, "{expression}");
    }
    assert_eq!(
        only("tags.sum()", None).message,
        "‘sum’ takes []number or []duration; or []anything, a function |item| … giving \
         a number or a duration; got []text"
    );
    assert_eq!(
        only("tags.min()", None).message,
        "‘min’ takes a number, a number; or []number, []time, or []duration; or \
         []anything, a function |item| … giving a number, a time, or a duration; got \
         []text"
    );
    let expression = "tasks.sum(|t| t.label)";
    let (from, to) = span(expression, "t.label");
    assert_eq!(
        only(expression, None),
        error(
            from,
            to,
            "This gives text; a number or a duration is needed"
        )
    );
    assert_eq!(
        only("tasks.max(|t| t.checked)", None).message,
        "This gives a boolean; a number, a time, or a duration is needed"
    );
    assert_eq!(
        only("tasks.avg(|a, b| 1)", None).message,
        "The function given to ‘avg’ takes one item: |item| …"
    );
}
#[test]
fn a_typed_sum_of_nothing_is_the_zero_of_its_type() {
    for (expression, run_as) in [
        (
            "[1, 2].map(|x| x * time.hour).sum()",
            "[1, 2].map(|x| x * time.hour).sum(\"duration\")",
        ),
        (
            "tasks.sum(|t| now - due).hours()",
            "tasks.sum(|t| now - due, \"duration\").hours()",
        ),
        (
            "sum(tasks.map(|t| now - due))",
            "sum(tasks.map(|t| now - due), \"duration\")",
        ),
        ("[1.5].sum( )", "[1.5].sum( \"number\")"),
        (
            "tasks.map(|t| [score].sum()).sum()",
            "tasks.map(|t| [score].sum(\"number\")).sum(\"number\")",
        ),
        (
            "\"😀\" + text(tasks.sum(|t| now - due))",
            "\"😀\" + text(tasks.sum(|t| now - due, \"duration\"))",
        ),
        ("[1, 2].sum()", "[1, 2].sum()"),
        ("tags.sum(|t| t.length())", "tags.sum(|t| t.length())"),
        ("sum(())", "sum(())"),
        ("tags.count()", "tags.count()"),
        ("`at ${progress}`", "`at ${progress}`"),
        (
            "`😀 ${tasks.sum(|t| now - due).hours()} h`",
            "`😀 ${tasks.sum(|t| now - due, \"duration\").hours()} h`",
        ),
    ] {
        assert_eq!(to_run(expression, &env()), run_as, "{expression}");
    }
    for (expression, empty) in [
        ("[].map(|x| x * time.hour).sum().hours()", json!(0.0)),
        ("[].sum(|x| x * time.hour).hours()", json!(0.0)),
        ("sum([].map(|x| x * time.hour)).minutes()", json!(0.0)),
        ("[].sum(|x| x * time.hour) < time.minute", json!(true)),
        ("[1.5].filter(|x| x > 2).sum()", json!(0.0)),
        ("[1].filter(|x| x > 2).sum()", json!(0)),
        ("[1, 2].sum(|x| x * time.hour).hours()", json!(3.0)),
        ("[1, 2].map(|x| x * time.hour).sum().hours()", json!(3.0)),
        ("[1.5, 2].sum()", json!(3.5)),
    ] {
        clean(expression);
        let run_as = to_run(expression, &env());
        let given = run(&run_as, &values()).unwrap_or_else(|error| panic!("{run_as}: {error}"));
        assert_eq!(from_script(&given).unwrap(), empty, "{run_as}");
    }
    assert!(run("[].sum(|x| x * time.hour).hours()", &values()).is_err());
    assert!(!checked("[1.5].sum(\"number\")").diagnostics.is_empty());
}
#[test]
fn overloads_of_a_value_not_known_give_a_type_not_known() {
    let mut env = env();
    env.insert("data".to_owned(), Type::Dict);
    let typed = |expression: &str| {
        let found = check(expression, &env, None);
        assert_eq!(found.diagnostics, [], "{expression}");
        found.ty
    };
    for (expression, ty) in [
        ("abs(data.delta)", Type::Any),
        ("clamp(data.delta, 0, 1)", Type::Any),
        ("mod(data.delta, 7)", Type::Any),
        ("round(data.delta, data.digits)", Type::Any),
        ("abs(data.delta) > 3", Type::Boolean),
        ("round(data.delta, 2)", Type::Float),
        ("round(data.delta)", Type::Integer),
        ("abs(score)", Type::Float),
        ("abs(now - due)", Type::Duration),
        ("abs(())", Type::Duration),
        ("-()", Type::Integer),
        ("\"2026-12-03\" + time.hour", Type::Time),
    ] {
        assert_eq!(typed(expression), ty, "{expression}");
    }
    let data = to_script(&json!({ "delta": -5, "digits": 1 }), &Type::Dict).unwrap();
    for (expression, value) in [
        ("abs(data.delta) > 3", json!(true)),
        ("abs(data.delta)", json!(5)),
        ("clamp(data.delta, 0, 1)", json!(0)),
        ("mod(data.delta, 7)", json!(2)),
    ] {
        let given = run(expression, &[("data", data.clone())]).unwrap();
        assert_eq!(from_script(&given).unwrap(), value, "{expression}");
    }
}
#[test]
fn aggregates_of_nothing_agree_with_their_types() {
    for (expression, ty) in [
        ("[1].filter(|x| x > 5).avg()", Type::Float),
        ("[1].filter(|x| x > 5).min()", Type::Integer),
        ("[1.5].filter(|x| x > 5).max()", Type::Float),
        ("dates.filter(|d| d.year() > 3000).min()", Type::Time),
        ("[1].filter(|x| x > 5).median()", Type::Float),
        ("[1].filter(|x| x > 5).percentile(90)", Type::Float),
        (
            "[1].map(|x| x * time.hour).filter(|d| d > time.day).avg()",
            Type::Duration,
        ),
        (
            "tasks.filter(|t| t.label == \"none\").max(|t| due)",
            Type::Time,
        ),
        (
            "tasks.filter(|t| t.label == \"none\").median(|t| now - due)",
            Type::Duration,
        ),
        ("[(), ()].avg()", Type::Any),
        ("[(), \"a\"].max()", Type::Any),
        ("[\"a\", true].percentile(50)", Type::Any),
        ("[].min()", Type::Any),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
        let given = run(expression, &values()).unwrap();
        assert!(given.is_unit(), "{expression}: {given:?}");
        assert!(holds(&given, &ty) || given.is_unit(), "{expression}");
    }
}
#[test]
fn medians_and_percentiles_are_typed() {
    for (expression, ty) in [
        ("[1, 2].median()", Type::Float),
        ("[1.5, 2].median()", Type::Float),
        ("tasks.median(|t| now - due)", Type::Duration),
        ("[1, 2].percentile(90)", Type::Float),
        ("[1, 2].percentile(progress * 0.5)", Type::Float),
        ("tasks.percentile(90, |t| t.label.length())", Type::Float),
        ("tasks.percentile(50, |t| due - today)", Type::Duration),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
    }
    assert_eq!(stored("tasks.median(|t| t.label.length())"), json!(4.0));
    assert_eq!(
        stored("tasks.percentile(100, |t| if t.checked { 1 } else { 0 })"),
        json!(1.0)
    );
    assert_eq!(
        only("tags.median()", None).message,
        "‘median’ takes []number or []duration; or []anything, a function |item| … \
         giving a number or a duration; got []text"
    );
    assert_eq!(
        only("[1, 2].percentile(\"a\")", None).message,
        "‘percentile’ takes []number or []duration, a number; or []anything, a number, \
         a function |item| … giving a number or a duration; got []whole number, text"
    );
    assert_eq!(
        only("tasks.percentile(90, |t| t.label)", None).message,
        "This gives text; a number or a duration is needed"
    );
}
#[test]
fn number_helpers_are_typed() {
    for (expression, ty) in [
        ("floor(2.5)", Type::Integer),
        ("ceil(progress)", Type::Integer),
        ("abs(-3)", Type::Integer),
        ("abs(score)", Type::Float),
        ("abs(now - due)", Type::Duration),
        ("clamp(progress, 0, 100)", Type::Integer),
        ("clamp(score, 0, 1)", Type::Float),
        ("round(score, 2)", Type::Float),
        ("progress.round(-1)", Type::Float),
        ("round(score)", Type::Integer),
        ("mod(progress, 7)", Type::Integer),
        ("mod(score, 2)", Type::Float),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
    }
    assert_eq!(stored("clamp(progress, 0, 30)"), json!(30));
    assert_eq!(stored("mod(-progress, 7)"), json!(2));
    assert_eq!(stored("round(score * 1.01, 1)"), json!(2.5));
    assert_eq!(
        only("floor(status)", None).message,
        "‘floor’ takes a number; got text"
    );
    assert_eq!(
        only("abs(status)", None).message,
        "‘abs’ takes a duration; or a number; got text"
    );
    assert_eq!(
        only("round(score, 1.5)", None).message,
        "‘round’ takes a number; or a time, a duration; or a duration, a duration; or a \
         number, a whole number; got a number, a number"
    );
    assert_eq!(
        only("clamp(progress, 0)", None).message,
        "‘clamp’ takes a number, a number, a number; got a whole number, a whole number"
    );
}
#[test]
fn list_shaping_keeps_the_lists_type() {
    let texts = Type::list(Some(Type::String));
    let entries = Type::list(Some(checklist()));
    for (expression, ty) in [
        ("tags.sort()", texts.clone()),
        ("tags.reverse()", texts.clone()),
        ("tags.unique()", texts.clone()),
        ("tags.take(2)", texts.clone()),
        ("tags.skip(progress)", texts),
        ("tasks.sort_by(|t| t.label)", entries.clone()),
        ("tasks.sort_by(|t| t.checked).take(1)", entries),
        ("tags.skip(1).first()", Type::String),
        ("sort(())", Type::list(None)),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
    }
    assert_eq!(
        stored("tasks.sort_by(|t| t.label).map(|t| t.label)"),
        json!(["Plan", "Ship", "Test"])
    );
    assert_eq!(
        stored("tasks.sort_by(|t| !t.checked).take(1).map(|t| t.label)"),
        json!(["Ship"])
    );
    assert_eq!(
        only("tags.take(\"a\")", None).message,
        "‘take’ takes []anything, a whole number; got []text, text"
    );
    assert_eq!(
        only("status.sort()", None).message,
        "‘sort’ takes []anything; got text"
    );
    assert!(
        only("tasks.sort_by(|t| t.nope)", None)
            .message
            .contains("no ‘nope’")
    );
    let found = check("tags.sort(|a, b| a)", &env(), None);
    assert!(
        found
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.starts_with("A function is written only")),
        "{found:?}"
    );
}
#[test]
fn appending_and_joining_are_typed() {
    let list = |item: Type| Type::list(Some(item));
    let texts = list(Type::String);
    let numbers = list(Type::Float);
    for (expression, ty) in [
        ("tags.append(\"blocked\")", texts.clone()),
        ("tags.append(status, link, page, user)", texts.clone()),
        ("tags.append(\"a\", \"b\", \"c\", \"d\")", texts.clone()),
        ("tags.append_all([\"a\"])", texts.clone()),
        ("tags.append_all(tags)", texts.clone()),
        ("tags.append_all(())", texts.clone()),
        ("tags.append_all([])", texts.clone()),
        ("tags.append(\"a\").append_all(tags).first()", Type::String),
        ("dates.append(today, due).last()", Type::Time),
        ("[1, 2].append(3)", list(Type::Integer)),
        ("[1, 2].append(2.5)", numbers.clone()),
        ("[1, 2].append_all([2.5])", numbers.clone()),
        ("[2.5].append(1)", numbers.clone()),
        ("[2.5].append_all([progress])", numbers),
        ("[user].append(user)", list(Type::User)),
        ("[user].append(\"x\")", texts.clone()),
        ("[link].append_all([page])", texts.clone()),
        ("tasks.append(task)", list(checklist())),
        ("append((), \"a\")", texts.clone()),
        ("[].append(\"a\", ())", texts.clone()),
        ("[].append_all(tags)", texts.clone()),
        ("().append_all(tags)", texts),
        ("[].append(())", Type::list(None)),
        ("tags.join(\", \")", Type::String),
        ("tags.join(())", Type::String),
        ("join((), \", \")", Type::String),
        ("[link, page, user].join(\"\")", Type::String),
        ("tasks.map(|t| t.label).join(\", \")", Type::String),
        ("[1, 2].map(|x| text(x)).join(\"+\")", Type::String),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
    }
    assert_eq!(
        stored("tags.append(\"b\", status).append_all(tasks.map(|t| t.label)).join(\", \")"),
        json!("a, b, Doing, Ship, Plan, Test")
    );
    assert_eq!(
        only("tags.append(1)", None).message,
        "‘append’ takes []anything, one to four items of the list; got []text, a whole number"
    );
    assert!(
        only("tags.append(\"a\", \"b\", \"c\", \"d\", \"e\")", None)
            .message
            .starts_with("‘append’ takes []anything, one to four items of the list; got")
    );
    assert!(
        only("tags.append()", None)
            .message
            .starts_with("‘append’ takes")
    );
    assert_eq!(
        only("tags.append_all([1])", None).message,
        "‘append_all’ takes []anything, a list of the same items; got []text, []whole number"
    );
    assert!(
        only("tags.append_all(\"a\")", None)
            .message
            .starts_with("‘append_all’ takes")
    );
    let hint = ": write each item as text first, .map(|x| text(x)).join(…)";
    for expression in [
        "[1, 2].join(\", \")",
        "tasks.join(\", \")",
        "dates.join(\"\")",
    ] {
        let message = only(expression, None).message;
        assert!(
            message.starts_with("‘join’ takes []text, text; got") && message.ends_with(hint),
            "{expression}: {message}"
        );
    }
    let message = only("tags.join(1)", None).message;
    assert_eq!(
        message,
        "‘join’ takes []text, text; got []text, a whole number"
    );
    let mut unknown = env();
    unknown.insert("data".to_owned(), Type::Dict);
    let found = check("data.items.append(1)", &unknown, None);
    assert_eq!(found.diagnostics, []);
    assert_eq!(found.ty, Type::Any);
    for (expression, expected) in [
        ("[progress].append(2.5)", list(Type::Integer)),
        ("[progress].append_all([score])", list(Type::Integer)),
        ("[user].append(\"x\")", list(Type::User)),
    ] {
        assert_eq!(
            only(expression, Some(&expected)).severity,
            Severity::Error,
            "{expression}"
        );
    }
    assert_eq!(
        check("[user].append(user)", &env(), Some(&list(Type::User))).diagnostics,
        []
    );
    let hint = ": add a time as a time, read from text with time.parse(…)";
    for expression in [
        "dates.append(\"soon\")",
        "dates.append(\"2026-12-24\")",
        "dates.append(today, status)",
        "dates.append_all([\"2026-12-24\"])",
        "dates.append_all(tags)",
    ] {
        let message = only(expression, None).message;
        assert!(message.ends_with(hint), "{expression}: {message}");
    }
    assert_eq!(
        only("dates.append(1)", None).message,
        "‘append’ takes []anything, one to four items of the list; got []time, a whole number"
    );
    assert!(!only("tags.append(today)", None).message.ends_with(hint));
    assert_eq!(
        only("tags.map(|t| tags.append(t).count())", None).message,
        "The function given to ‘map’ cannot read ‘tags’, which it goes through"
    );
}
#[test]
fn a_lists_type_reads_brackets_and_its_item() {
    let list = |item: Option<Type>| Type::list(item);
    assert_eq!(list(Some(Type::String)).name(), "[]text");
    assert_eq!(list(Some(Type::Integer)).name(), "[]whole number");
    assert_eq!(list(Some(Type::Reference)).name(), "[]page");
    assert_eq!(list(Some(checklist())).name(), "[]object");
    assert_eq!(list(Some(list(Some(Type::String)))).name(), "[][]text");
    assert_eq!(list(None).name(), "[]anything");
    assert_eq!(list(Some(list(None))).name(), "[][]anything");
    assert_eq!(list(None).plural(), "lists");
    assert_eq!(Type::Integer.name(), "a whole number");
    assert_eq!(Type::Integer.plural(), "whole numbers");
    assert_eq!(checklist().name(), "an object");
    assert_eq!(
        only("tags", Some(&Type::Integer)).message,
        "This gives []text; a whole number is needed"
    );
    assert_eq!(
        only("[tags]", Some(&Type::Integer)).message,
        "This gives [][]text; a whole number is needed"
    );
    assert_eq!(
        only("progress", Some(&list(Some(Type::String)))).message,
        "This gives a whole number; []text is needed"
    );
    assert_eq!(
        only("tasks", Some(&Type::Boolean)).message,
        "This gives []object; a boolean is needed"
    );
}

#[test]
fn a_lambda_is_only_what_a_list_function_is_given() {
    let as_value = "A function is written only as what filter, map, reduce, all, any, count, \
                    find, sum, avg, min, max, median, percentile, or sort_by is given";
    assert_eq!(only("[|x| x]", None).message, as_value);
    assert_eq!(only("#{ f: |x| x }", None).message, as_value);
    assert_eq!(only("tasks.map(|t| |u| u)", None).message, as_value);
    assert!(
        only("tasks.filter(|g| [g].filter(g).count() > 0)", None)
            .message
            .starts_with("‘filter’ takes []anything, a function |item|")
    );
    assert_eq!(
        only("tasks.filter(|t| tasks.count() > 1)", None),
        error(
            span("tasks.filter(|t| tasks.count() > 1)", "tasks.count").0,
            span("tasks.filter(|t| tasks.count() > 1)", "tasks.count").0 + 5,
            "The function given to ‘filter’ cannot read ‘tasks’, which it goes through"
        )
    );
    assert_eq!(
        only("tasks.filter(|a, b| a)", None).message,
        "The function given to ‘filter’ takes one item: |item| …"
    );
    assert_eq!(
        only("tasks.filter(|status| status.checked)", None).message,
        "‘status’ is a name this automation has; call the item something else"
    );
    assert!(
        only("tasks.filter(|t| t.nope)", None)
            .message
            .contains("no ‘nope’")
    );
    for expression in [
        "tasks.map(|t| t.label).filter(|l| tasks.count() > 1)",
        "task.label.split(\",\").filter(|l| l != task.label)",
    ] {
        let found = check(expression, &env(), None);
        assert!(
            found
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.severity == Severity::Error
                    && diagnostic.message.ends_with("which it goes through")),
            "{expression}: {found:?}"
        );
    }
    for expression in [
        "tags.index_of(|t| t == status)",
        "tags.some(|t| t == \"a\")",
        "tags.filter(|t| tags[0] != t).count()",
        "[|g| [g].filter(g).count() > 0].filter(|g| [g].filter(g).count() > 0).count() > 0 || 1 % 2 == 1",
    ] {
        let found = check(expression, &env(), None);
        assert!(
            found
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.severity == Severity::Error
                    && diagnostic.message.starts_with("A function is written only")),
            "{expression}: {found:?}"
        );
    }
}
#[test]
fn column_projection_rewrites_evaluates_all_aggregations_and_maps_spans() {
    use crate::dsl::scope::Rule;
    let doc = "0190a000_0000_7000_8000_00000000d0c1";
    let table = format!("v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c2");
    let tasks = format!("v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c1");
    let col_amount = "v_col_0190a000_0000_7000_8000_00000000c001";
    let col_price = "v_col_0190a000_0000_7000_8000_00000000c002";
    let col_status = "v_col_0190a000_0000_7000_8000_00000000c003";
    let col_active = "v_col_0190a000_0000_7000_8000_00000000c004";
    let col_missing = "v_col_0190a000_0000_7000_8000_00000000c099";

    let row_ty = Type::Record {
        fields: BTreeMap::from([
            (col_amount.to_owned(), Type::Integer),
            (col_price.to_owned(), Type::Float),
            (col_status.to_owned(), Type::String),
            (col_active.to_owned(), Type::Boolean),
        ]),
    };
    let table_ty = Type::unordered_list(Some(row_ty));
    let tasks_ty = Type::list(Some(Type::Record {
        fields: BTreeMap::from([
            ("checked".to_owned(), Type::Boolean),
            ("label".to_owned(), Type::String),
        ]),
    }));
    let env = Env::from([
        (table.clone(), table_ty.clone()),
        (tasks.clone(), tasks_ty.clone()),
    ]);
    let sum_expr = format!("{table}.{col_amount}.sum()");
    let checked_sum = check(&sum_expr, &env, None);
    assert_eq!(checked_sum.diagnostics, []);
    assert_eq!(checked_sum.ty, Type::Integer);
    assert_eq!(
        to_run(&sum_expr, &env),
        format!("{table}.__column(\"{col_amount}\").sum()")
    );

    let float_sum_expr = format!("{table}.{col_price}.sum()");
    assert_eq!(check(&float_sum_expr, &env, None).ty, Type::Float);
    assert_eq!(
        to_run(&float_sum_expr, &env),
        format!("{table}.__column(\"{col_price}\").sum(\"number\")")
    );

    let tasks_checked = format!("{tasks}.checked");
    assert_eq!(
        check(&tasks_checked, &env, None).ty,
        Type::list(Some(Type::Boolean))
    );
    let missing_checked = check(&format!("{table}.{col_missing}"), &env, None);
    assert!(
        missing_checked
            .diagnostics
            .iter()
            .any(|d| d.severity == Severity::Error),
        "{missing_checked:?}"
    );
    let rule = Rule {
        scope: Some(table.clone()),
        ..Rule::default()
    };
    let catalog = PluginCatalog::default();
    let member_added = read_rule(
        &format!("{table}.added"),
        &env,
        None,
        Plugins {
            catalog: &catalog,
            lenient: false,
        },
        false,
        &rule,
        None,
    );
    assert!(
        member_added
            .diagnostics
            .iter()
            .any(|d| d.severity == Severity::Error),
        "{member_added:?}"
    );
    let old_sum = format!("if old({table}).{col_amount}.sum() > 0 {{ 1 }} else {{ 0 }}");
    let old_rewritten = rewrite_in(&old_sum, &env, &catalog, Some(&rule), None);
    assert_eq!(
        old_rewritten.text,
        format!("if __old_{table}.__column(\"{col_amount}\").sum() > 0 {{ 1 }} else {{ 0 }}")
    );
    let added_sum = format!("added({table}).{col_amount}.sum()");
    let added_rewritten = rewrite_in(&added_sum, &env, &catalog, Some(&rule), None);
    assert_eq!(
        added_rewritten.text,
        format!("__added_{table}.__column(\"{col_amount}\").sum()")
    );
    let truthy_proj = format!("if {table}.{col_amount} {{ 1 }} else {{ 0 }}");
    assert_eq!(
        to_run(&truthy_proj, &env),
        format!("if truthy({table}.__column(\"{col_amount}\")) {{ 1 }} else {{ 0 }}")
    );
    let rows = serde_json::json!([
        { col_amount: 10, col_price: 1.5, col_status: "Open", col_active: true },
        { col_status: "Done", col_active: false },
        { col_amount: 20, col_price: 2.5, col_status: "Open", col_active: true },
        { col_amount: 30, col_price: 3.5, col_status: "Blocked", col_active: false },
    ]);
    let old_rows = serde_json::json!([
        { col_amount: 5, col_price: 1.0, col_status: "Open", col_active: true },
    ]);
    let added_rows = serde_json::json!([
        { col_amount: 40, col_price: 4.0, col_status: "New", col_active: true },
    ]);
    let task_rows = serde_json::json!([
        { "checked": true, "label": "One" },
        { "checked": false, "label": "Two" },
        { "checked": true, "label": "Three" },
    ]);
    let eval = |expr: &str, rows_val: &Value, scoped: bool| -> Value {
        let ran = if scoped {
            rewrite_in(expr, &env, &catalog, Some(&rule), None)
        } else {
            rewrite(expr, &env, &catalog)
        };
        let mut bindings = Bindings::values(
            [
                (table.clone(), rows_val.clone(), table_ty.clone()),
                (tasks.clone(), task_rows.clone(), tasks_ty.clone()),
            ],
            0,
            &Value::Null,
            (serde_json::json!({}), Type::Dict),
        )
        .unwrap();
        if scoped {
            bindings
                .bind_value(&engine::change_name("old", &table), &old_rows, &table_ty)
                .unwrap();
            bindings
                .bind_value(
                    &engine::change_name("added", &table),
                    &added_rows,
                    &table_ty,
                )
                .unwrap();
        }
        let ast = engine::compile(&bindings, &ran.text).unwrap();
        engine::evaluate(&mut bindings, &ast).unwrap()
    };

    assert_eq!(
        eval(&format!("{table}.{col_amount}.sum()"), &rows, false),
        serde_json::json!(60)
    );
    assert_eq!(
        eval(&format!("{table}.{col_amount}.avg()"), &rows, false),
        serde_json::json!(20.0)
    );
    assert_eq!(
        eval(&format!("{table}.{col_amount}.min()"), &rows, false),
        serde_json::json!(10)
    );
    assert_eq!(
        eval(&format!("{table}.{col_amount}.max()"), &rows, false),
        serde_json::json!(30)
    );
    assert_eq!(
        eval(&format!("{table}.{col_amount}.median()"), &rows, false),
        serde_json::json!(20.0)
    );
    assert_eq!(
        eval(
            &format!("{table}.{col_amount}.percentile(90)"),
            &rows,
            false
        ),
        serde_json::json!(28.0)
    );
    assert_eq!(
        eval(&format!("{table}.{col_amount}.count()"), &rows, false),
        serde_json::json!(4)
    );
    assert_eq!(
        eval(
            &format!("{table}.{col_status}.unique().join(\", \")"),
            &rows,
            false
        ),
        serde_json::json!("Open, Done, Blocked")
    );
    assert_eq!(
        eval(
            &format!("{table}.filter(|r| r.{col_active}).{col_amount}.sum()"),
            &rows,
            false
        ),
        serde_json::json!(30)
    );
    assert_eq!(
        eval(&format!("old({table}).{col_amount}.sum()"), &rows, true),
        serde_json::json!(5)
    );
    assert_eq!(
        eval(&format!("added({table}).{col_amount}.sum()"), &rows, true),
        serde_json::json!(40)
    );
    assert_eq!(
        eval(&format!("{tasks}.checked.count(|c| c)"), &rows, false),
        serde_json::json!(2)
    );
    let empty = serde_json::json!([]);
    assert_eq!(
        eval(&format!("{table}.{col_amount}.sum()"), &empty, false),
        serde_json::json!(0)
    );
    assert_eq!(
        eval(&format!("{table}.{col_price}.sum()"), &empty, false),
        serde_json::json!(0.0)
    );
    let many: Vec<Value> = (0..200)
        .map(|n| serde_json::json!({ col_amount: n }))
        .collect();
    let mut bindings = Bindings::values(
        [(table.clone(), Value::Array(many), table_ty.clone())],
        0,
        &Value::Null,
        (serde_json::json!({}), Type::Dict),
    )
    .unwrap();
    let ran = rewrite(&format!("{table}.{col_amount}"), &env, &catalog);
    let ast = engine::compile(&bindings, &ran.text).unwrap();
    engine::evaluate(&mut bindings, &ast).unwrap();
    assert!(
        engine::MAX_OPERATIONS - engine::operations_left() >= 200,
        "__column must charge list.len() operations"
    );
    let div_zero = format!("{table}.{col_amount}.sum() / 0");
    let ran = rewrite(&div_zero, &env, &catalog);
    let mut bindings = Bindings::values(
        [(table.clone(), rows, table_ty)],
        0,
        &Value::Null,
        (serde_json::json!({}), Type::Dict),
    )
    .unwrap();
    let ast = engine::compile_placed(&bindings, &ran.text).unwrap();
    let err = engine::evaluate_placed(&mut bindings, &ast).unwrap_err();
    let (line, col) = err.at.expect("runtime error has place");
    let rewritten_idx = rhai_index(&ran.text, line, col);
    let written_idx = ran.written_at(rewritten_idx);
    let slash = div_zero.chars().position(|c| c == '/').unwrap();
    assert_eq!(
        written_idx, slash,
        "error mapped to {written_idx}, expected {slash}"
    );
}

#[test]
fn table_rows_reject_positional_ops_until_sorted() {
    use crate::dsl::scope::Rule;
    let doc = "0190a000_0000_7000_8000_00000000d0c1";
    let table = format!("v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c2");
    let tasks = format!("v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c1");
    let col_amount = "v_col_0190a000_0000_7000_8000_00000000c001";
    let col_active = "v_col_0190a000_0000_7000_8000_00000000c004";
    let row_ty = Type::Record {
        fields: BTreeMap::from([
            (col_amount.to_owned(), Type::Integer),
            (col_active.to_owned(), Type::Boolean),
        ]),
    };
    let table_ty = Type::unordered_list(Some(row_ty.clone()));
    let tasks_ty = Type::list(Some(Type::Record {
        fields: BTreeMap::from([
            ("checked".to_owned(), Type::Boolean),
            ("label".to_owned(), Type::String),
        ]),
    }));
    let env = Env::from([
        (table.clone(), table_ty),
        (tasks.clone(), tasks_ty),
        ("flag".to_owned(), Type::Boolean),
    ]);
    let rule = Rule {
        scope: Some(table.clone()),
        ..Rule::default()
    };
    let catalog = PluginCatalog::default();
    let check_in_rule = |expression: &str| {
        read_rule(
            expression,
            &env,
            None,
            Plugins {
                catalog: &catalog,
                lenient: false,
            },
            false,
            &rule,
            None,
        )
    };
    for expression in [
        format!("{table}.first()"),
        format!("{table}.last()"),
        format!("{table}.nth(0)"),
        format!("{table}.take(2)"),
        format!("{table}.skip(1)"),
        format!("{table}.reverse()"),
        format!("first({table})"),
        format!("last({table})"),
        format!("nth({table}, 0)"),
        format!("take({table}, 2)"),
        format!("skip({table}, 1)"),
        format!("reverse({table})"),
        format!("{table}.filter(|r| r.{col_active}).first()"),
        format!("{table}.sort().first()"),
        format!("old({table}).first()"),
        format!("added({table}).last()"),
        format!("removed({table}).nth(0)"),
        format!("edited({table}).take(1)"),
        format!("if flag {{ {table} }} else {{ [] }}.first()"),
        format!("choose(flag, [], {table}).last()"),
        format!("[].append_all({table}).first()"),
    ] {
        let found = check_in_rule(&expression);
        assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
        assert_eq!(found.diagnostics[0].severity, Severity::Error);
        assert!(
            found.diagnostics[0]
                .message
                .contains("Table rows have no fixed order: sort them with .sort_by(…)"),
            "{expression}: {:?}",
            found.diagnostics[0].message
        );
    }
    let single_err = check(&format!("{table}.first().{col_amount}"), &env, None);
    assert_eq!(single_err.diagnostics.len(), 1, "{single_err:?}");
    assert_eq!(single_err.ty, Type::Integer);
    for expression in [
        format!("{table}.{col_amount}.first()"),
        format!("{table}.{col_amount}.last()"),
        format!("{table}.{col_amount}.nth(0)"),
        format!("{table}.{col_amount}.take(2)"),
        format!("{table}.{col_amount}.skip(1)"),
        format!("{table}.{col_amount}.reverse()"),
        format!("{table}.map(|r| r.{col_amount}).first()"),
        format!("{table}.{col_amount}.unique().last()"),
    ] {
        let found = check(&expression, &env, None);
        assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
        assert_eq!(found.diagnostics[0].severity, Severity::Error);
        assert!(
            found.diagnostics[0]
                .message
                .contains("Values from a table have no fixed order: sort them with .sort()"),
            "{expression}: {:?}",
            found.diagnostics[0].message
        );
    }
    for (expression, expected) in [
        (
            format!("{table}.sort_by(|r| r.{col_amount}).first()"),
            row_ty.clone(),
        ),
        (
            format!("{table}.sort_by(|r| r.{col_amount}).last()"),
            row_ty.clone(),
        ),
        (
            format!("{table}.sort_by(|r| r.{col_amount}).nth(0)"),
            row_ty,
        ),
        (
            format!("{table}.sort_by(|r| r.{col_amount}).take(2)"),
            Type::list(Some(Type::Record {
                fields: BTreeMap::from([
                    (col_amount.to_owned(), Type::Integer),
                    (col_active.to_owned(), Type::Boolean),
                ]),
            })),
        ),
        (
            format!("{table}.sort_by(|r| r.{col_amount}).skip(1).reverse().first().{col_amount}"),
            Type::Integer,
        ),
        (
            format!(
                "{table}.filter(|r| r.{col_active}).sort_by(|r| r.{col_amount}).first().{col_amount}"
            ),
            Type::Integer,
        ),
        (
            format!("{table}.sort_by(|r| r.{col_amount}).{col_amount}.first()"),
            Type::Integer,
        ),
        (
            format!("{table}.{col_amount}.sort().first()"),
            Type::Integer,
        ),
        (format!("{table}.{col_amount}.sort().last()"), Type::Integer),
        (
            format!("{table}.{col_amount}.sort().reverse().take(3).nth(0)"),
            Type::Integer,
        ),
        (format!("{table}.count()"), Type::Integer),
        (format!("{table}.{col_amount}.sum()"), Type::Integer),
        (
            format!("{table}.find(|r| r.{col_active}).{col_amount}"),
            Type::Integer,
        ),
        (format!("{tasks}.first().label"), Type::String),
        (format!("{tasks}.last().label"), Type::String),
        (format!("{tasks}.nth(0).label"), Type::String),
        (format!("{tasks}.take(1).count()"), Type::Integer),
        (format!("{tasks}.skip(1).count()"), Type::Integer),
        (format!("{tasks}.reverse().count()"), Type::Integer),
    ] {
        let found = check(&expression, &env, None);
        assert_eq!(found.diagnostics, [], "{expression}: {found:?}");
        assert_eq!(found.ty, expected, "{expression}");
    }
}
