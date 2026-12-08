use std::collections::BTreeMap;

use rhai::Dynamic;
use serde_json::{Value, json};

use super::super::rewrite::{rhai_error, rhai_place, rhai_position};
use super::super::{MISSING, NOT_CHECKED, Rewrite, check, diagnostic, rewrite, to_run};
use super::{
    STATUS_CHIP, checked, checklist, clean, env, error, holds, only, span, stored, values,
};
use crate::dsl::catalog::{Class, Form, Function, OLD_AT, USER, functions};
use crate::dsl::testing::run;
use crate::dsl::times::{from_script, to_script};
use crate::dsl::{Env, Severity, Type};
use crate::engine;

#[test]
fn literals_have_their_types() {
    assert_eq!(clean("1"), Type::Integer);
    assert_eq!(clean("-1.5"), Type::Float);
    assert_eq!(clean("\"a\""), Type::String);
    assert_eq!(clean("true"), Type::Boolean);
    assert_eq!(clean("()"), Type::Nothing);
    assert_eq!(
        clean("[1, 2]"),
        Type::List {
            item: Some(Box::new(Type::Integer)),
        }
    );
    assert_eq!(
        clean("[1, 2.5]"),
        Type::List {
            item: Some(Box::new(Type::Float)),
        }
    );
    assert_eq!(
        clean("[today, due]"),
        Type::List {
            item: Some(Box::new(Type::Time)),
        }
    );
    assert_eq!(clean("[1, \"a\"]"), Type::List { item: None });
    assert_eq!(clean("[]"), Type::List { item: None });
}

#[test]
fn names_and_fields_have_their_types() {
    assert_eq!(clean("progress"), Type::Integer);
    assert_eq!(clean("today"), Type::Time);
    assert_eq!(clean("now"), Type::Time);
    assert_eq!(clean("trigger.kind"), Type::String);
    assert_eq!(clean("task.checked"), Type::Boolean);
    assert_eq!(clean("task.label.upper()"), Type::String);
    assert_eq!(clean("tags.first()"), Type::String);
    assert_eq!(clean("dates.first()"), Type::Time);
    assert_eq!(clean("progress + 1"), Type::Integer);
    assert_eq!(clean("progress + score"), Type::Float);
    // Rhai divides whole numbers as whole numbers.
    assert_eq!(clean("progress / 2"), Type::Integer);
    assert_eq!(clean("score / 2"), Type::Float);
    assert_eq!(clean("-progress"), Type::Integer);
    assert_eq!(clean("status + \"!\""), Type::String);
}

#[test]
fn conditions_nest() {
    for expression in [
        "!task.checked && (progress >= 100 || status == \"Done\") && due < today",
        "due > \"2026-01-01\"",
        "due == \"2026-01-01\"",
        "due < \"2026-12-31\"",
        "link == \"https://example.com\"",
        "status == ()",
        "score > progress",
        "tags.has(\"a\") || is_empty(tags)",
        "dates.has(\"2026-12-24\")",
    ] {
        assert_eq!(clean(expression), Type::Boolean, "{expression}");
    }
}

#[test]
fn a_method_call_is_a_call_with_the_receiver_first() {
    assert_eq!(clean("status.contains(\"x\")"), Type::Boolean);
    assert_eq!(clean("contains(status, \"x\")"), Type::Boolean);
    assert_eq!(clean("today.add(time.hour)"), Type::Time);
    assert_eq!(clean("add(today, time.hour)"), Type::Time);
    assert_eq!(
        only("progress.contains(\"x\")", None).message,
        only("contains(progress, \"x\")", None).message
    );
}

#[test]
fn a_name_that_is_not_there_is_an_error_on_the_name() {
    assert_eq!(
        only("nope > 1", None),
        error(0, 4, "‘nope’ is not a value of this automation")
    );
}

#[test]
fn a_field_that_is_not_there_is_an_error_on_the_field() {
    assert_eq!(
        only("task.nope", None),
        error(
            5,
            9,
            "This object has no ‘nope’; its fields are checked, label"
        )
    );
    assert_eq!(
        only("status.size == 1", None),
        error(7, 11, "Text has no field ‘size’")
    );
}

#[test]
fn a_call_nothing_fits_is_an_error_on_the_call() {
    assert_eq!(
        only("contains(progress, \"x\")", None),
        error(
            0,
            23,
            "‘contains’ takes text, text; or []anything, an item of the list; got a whole \
             number, text"
        )
    );
    assert_eq!(
        only("1 + task.checked", None),
        error(
            0,
            16,
            "‘+’ takes a number, a number; or a time, a duration; or a duration, a time; \
             or a duration, a duration; or text, text; or text, a value; or a value, \
             text; or an object, an object; got a whole number, a boolean"
        )
    );
    assert_eq!(
        only("(status > 3)", None),
        error(
            0,
            12,
            "‘>’ takes a number, a number; or a time, a time; or a duration, a duration; \
             or text, text; got text, a whole number"
        )
    );
    assert_eq!(
        only("count(tags, 1)", None).message,
        "‘count’ takes []anything; or []anything, a function |item| … giving true or \
         false; got []text, a whole number"
    );
    assert_eq!(
        only("count()", None).message,
        "‘count’ takes []anything; or []anything, a function |item| … giving true or \
         false; got nothing"
    );
    assert_eq!(
        only("tags.has(1)", None).message,
        "‘has’ takes []anything, an item of the list; got []text, a whole number"
    );
    assert_eq!(
        only("due == status", None).message,
        "‘==’ takes anything, the same type; got a time, text"
    );
    // The checker still knows what the call gives.
    let found = checked("contains(1, \"a\") && true");
    assert_eq!(found.ty, Type::Boolean);
    assert_eq!(found.diagnostics.len(), 1);
}

#[test]
fn what_is_expected_must_fit() {
    assert_eq!(
        only("progress + 1", Some(&Type::Boolean)),
        error(0, 12, "This gives a whole number; a boolean is needed")
    );
    assert_eq!(
        only("\"x\"", Some(&Type::Integer)),
        error(0, 3, "This gives text; a whole number is needed")
    );
    assert_eq!(
        only("now.sub(due)", Some(&Type::Integer)),
        error(
            0,
            12,
            "This gives a duration; a whole number is needed: write its .hours(), \
             .minutes(), or .seconds()"
        )
    );
    for (expression, expected) in [
        ("\"2026-12-03\"", Type::Time),
        ("\"2026-12-03T09:30:00Z\"", Type::Time),
        ("today.add(time.day)", Type::Time),
        ("1", Type::Float),
        ("()", Type::Integer),
        ("len(\"a\")", Type::Boolean),
        ("[\"a\"]", Type::List { item: None }),
        (
            "tags",
            Type::List {
                item: Some(Box::new(Type::String)),
            },
        ),
        ("now.sub(due).hours()", Type::Float),
    ] {
        let found = check(expression, &env(), Some(&expected));
        assert!(
            found
                .diagnostics
                .iter()
                .all(|diagnostic| diagnostic.severity == Severity::Warning),
            "{expression}: {found:?}"
        );
    }
}

#[test]
fn a_function_the_catalog_lacks_is_rhais_own_or_none() {
    let found = checked("foo(progress) == 2");
    assert!(found.understood);
    assert_eq!(found.ty, Type::Boolean);
    assert_eq!(
        found.diagnostics,
        [error(0, 3, "‘foo’ is not a function of this language")]
    );
    let found = checked("status.len() > 3");
    assert_eq!(found.ty, Type::Boolean);
    assert_eq!(
        found.diagnostics,
        [diagnostic(
            7,
            10,
            Severity::Warning,
            "‘len’ is Rhai's own: it is not type-checked"
        )]
    );
    // A catalog function with the wrong number of arguments.
    assert_eq!(
        only("\"Ticket at \" + time.date()", None),
        error(
            15,
            26,
            "‘time.date’ takes a whole number, a whole number, a whole number; or a whole \
             number, a whole number, a whole number, a whole number, a whole number; got \
             nothing"
        )
    );
}

/// A chip of the same document with its ids in `property`'s place.
fn chip(at: &str) -> String {
    format!("v_0190a000_0000_7000_8000_00000000d0c1_{at}")
}

// FR-AUTO-112, FR-AUTO-113 (DR-0070): a chip has the type the documents
// give its ids; one they no longer hold is a missing value; `old(…)`
// takes a chip and gives its type; a column chip is a row's field.
#[test]
fn values_are_typed_from_the_document() {
    let column = "v_col_0190a000_0000_7000_8000_00000000c011";
    let entry = chip("blk_0190a000_0000_7000_8000_0000000b10c1");
    let rows = chip("blk_0190a000_0000_7000_8000_0000000b10c2");
    let mut env = env();
    env.insert(entry.clone(), checklist());
    env.insert(
        rows.clone(),
        Type::List {
            item: Some(Box::new(Type::Record {
                fields: BTreeMap::from([(column.to_owned(), Type::Integer)]),
            })),
        },
    );
    let typed = |expression: &str| {
        let found = check(expression, &env, None);
        assert_eq!(found.diagnostics, [], "{expression}");
        found.ty
    };
    assert_eq!(typed(STATUS_CHIP), Type::String);
    assert_eq!(typed(&format!("old({STATUS_CHIP})")), Type::String);
    assert_eq!(
        typed(&format!("{entry}.checked && !old({entry}).checked")),
        Type::Boolean
    );
    assert_eq!(
        typed(&format!("{rows}.map(|r| r.{column})")),
        Type::List {
            item: Some(Box::new(Type::Integer))
        }
    );
    assert_eq!(typed(&format!("`by ${{{STATUS_CHIP}}}`")), Type::String);
    assert_eq!(
        typed(&format!(
            "old({STATUS_CHIP}) != {STATUS_CHIP} && status == \"a\""
        )),
        Type::Boolean
    );
    assert_eq!(
        check(STATUS_CHIP, &env, Some(&Type::Integer)).diagnostics[0].message,
        "This gives text; a whole number is needed"
    );
    // Missing: a chip the documents do not hold, and a column a row
    // does not have.
    let gone = chip("prop_0190a000_0000_7000_8000_00000000ffff");
    let found = check(&format!("{gone} == \"a\""), &env, None);
    assert_eq!(found.diagnostics, [error(0, gone.len(), MISSING)]);
    let other = "v_col_0190a000_0000_7000_8000_00000000ffff";
    let expression = format!("{rows}.map(|r| r.{other})");
    let (from, to) = span(&expression, other);
    assert_eq!(
        check(&expression, &env, None).diagnostics,
        [error(from, to, MISSING)]
    );
    // A name of the prefix that is no chip is no value.
    assert_eq!(
        check("v_status", &env, None).diagnostics[0].message,
        "‘v_status’ is not a value of this automation"
    );
    // `old(…)` takes a chip, by itself.
    let pick = "old( takes a value picked with #";
    for (expression, part) in [
        ("old(status)".to_owned(), "status"),
        (
            format!("old({STATUS_CHIP} + \"a\")"),
            &*format!("{STATUS_CHIP} + \"a\""),
        ),
        ("old(())".to_owned(), "()"),
    ] {
        let (from, to) = span(&expression, part);
        assert_eq!(
            check(&expression, &env, None).diagnostics,
            [error(from, to, pick)],
            "{expression}"
        );
    }
    let method = format!("{STATUS_CHIP}.old()");
    assert_eq!(
        check(&method, &env, None).diagnostics,
        [error(
            0,
            method.len(),
            "old( takes a value picked with #, written by itself, not after a ‘.’"
        )]
    );
    // A function's parameter is never named as a chip, told without
    // its ids.
    let shadow = format!("tags.map(|{STATUS_CHIP}| 1)");
    assert_eq!(
        check(&shadow, &env, None).diagnostics[0].message,
        "A value picked with # is no name: call the item something else"
    );
    // `old` given a chip with anything around it, as the scanner reads
    // no chip there; given nothing, or more; given a missing chip.
    for expression in [
        format!("old( {STATUS_CHIP} )"),
        format!("old ({STATUS_CHIP})"),
    ] {
        let (from, to) = span(&expression, STATUS_CHIP);
        assert_eq!(
            check(&expression, &env, None).diagnostics,
            [error(from, to, pick)],
            "{expression}"
        );
    }
    let commented = format!("old/* c */({STATUS_CHIP})");
    assert!(!check(&commented, &env, None).diagnostics.is_empty());
    for expression in ["old()".to_owned(), format!("old({STATUS_CHIP}, 1)")] {
        let found = check(&expression, &env, None);
        assert_eq!(found.diagnostics.len(), 1, "{expression}");
        assert_eq!(found.diagnostics[0].severity, Severity::Error);
    }
    let expression = format!("old({gone})");
    assert_eq!(
        check(&expression, &env, None).diagnostics,
        [error(4, 4 + gone.len(), MISSING)]
    );
    // A chip of another document, typed as the documents give it.
    let elsewhere = "v_0190a000_0000_7000_8000_0000000d0c22_blk_\
                     0190a000_0000_7000_8000_0000000b10c9_f_checked";
    let mut other = env.clone();
    other.insert(elsewhere.to_owned(), Type::Boolean);
    let found = check(&format!("{elsewhere} && !old({elsewhere})"), &other, None);
    assert_eq!((found.ty, found.diagnostics), (Type::Boolean, Vec::new()));
    // A chip where a name is: a key, a function, a field of no row; told
    // without its ids.
    for (expression, part, message) in [
        (
            format!("#{{ {STATUS_CHIP}: 1 }}"),
            STATUS_CHIP,
            "A value picked with # is no name: write a name for the key",
        ),
        (
            format!("{STATUS_CHIP}(1)"),
            STATUS_CHIP,
            "A value picked with # is no name: it is called as no function",
        ),
        (format!("status.{column}"), column, MISSING),
    ] {
        let found = check(&expression, &env, None);
        let (from, to) = span(&expression, part);
        assert!(
            found.diagnostics.contains(&error(from, to, message)),
            "{expression}: {found:?}"
        );
        for diagnostic in &found.diagnostics {
            assert!(
                !diagnostic.message.contains("0190a000"),
                "{expression}: {diagnostic:?}"
            );
        }
    }
    // Run as written, `old` gives nothing.
    assert_eq!(stored(&format!("old({STATUS_CHIP})")), Value::Null);
}

// FR-AUTO-119 (DR-0070): a template is text; each `${…}` is an
// expression, checked where it is.
#[test]
fn templates_are_text_and_their_parts_are_checked() {
    for expression in [
        "`at ${progress}% (${score}) by ${status}: ${done}, ${due}, ${now}, ${link}`",
        "`${time.hour * 2} ${()} ${task.label} ${tasks.count()} ${progress ?? 0}`",
        "`${if done { \"yes\" } else { \"no\" }}`",
        "`a``b \\${nope} $ {nope}`",
        "`${ `${status}!` }`",
    ] {
        assert_eq!(clean(expression), Type::String, "{expression}");
    }
    // Text where text is needed, and not where a number is.
    let template = "`${progress}`";
    assert_eq!(check(template, &env(), Some(&Type::String)).diagnostics, []);
    assert_eq!(
        only(template, Some(&Type::Integer)),
        error(0, 13, "This gives text; a whole number is needed")
    );
    assert_eq!(
        clean("tasks.map(|t| `${t.label}: ${t.checked}`)"),
        Type::List {
            item: Some(Box::new(Type::String))
        }
    );
    // In a string literal, `${` is text.
    assert_eq!(clean("\"a ${nope}\""), Type::String);
    assert!(checked("\"a ${nope}\" == status").diagnostics.is_empty());
    // A user or a page is written as its id.
    for (expression, part, message) in [
        (
            "`by ${user}`",
            "user",
            "This writes the user's id, not their name",
        ),
        (
            "`see ${page}`",
            "page",
            "This writes the page's id, not its title",
        ),
    ] {
        let found = checked(expression);
        assert_eq!(found.ty, Type::String);
        let (from, to) = span(expression, part);
        assert_eq!(
            found.diagnostics,
            [diagnostic(from, to, Severity::Warning, message)],
            "{expression}"
        );
    }
    // What holds more is refused at its `${…}`.
    for (expression, part, ty) in [
        ("`😀 ${tags}`", "tags", "[]text"),
        ("`${task} and ${status}`", "task", "an object"),
        ("`${#{ a: 1 }}`", "#{ a: 1 }", "an object"),
        ("`${tasks}`", "tasks", "[]object"),
    ] {
        let (from, to) = span(expression, part);
        assert_eq!(
            only(expression, None),
            error(
                from,
                to,
                &format!(
                    "A template writes one value in each ${{…}}: text, a number, a \
                     boolean, a time, or a duration; this gives {ty}"
                )
            ),
            "{expression}"
        );
    }
    let mut more = env();
    more.insert("meta".to_owned(), Type::Dict);
    more.insert("spot".to_owned(), Type::Coordinates);
    for (expression, ty) in [("`${meta}`", "a dictionary"), ("`${spot}`", "a place")] {
        assert_eq!(
            check(expression, &more, None).diagnostics,
            [error(
                3,
                7,
                &format!(
                    "A template writes one value in each ${{…}}: text, a number, a \
                     boolean, a time, or a duration; this gives {ty}"
                )
            )],
            "{expression}"
        );
    }
    // A problem inside is where it is, past emoji and earlier parts.
    let expression = "`😀 ${status} é ${ nope + 1 }`";
    let (from, to) = span(expression, "nope");
    assert_eq!(
        only(expression, None),
        error(from, to, "‘nope’ is not a value of this automation")
    );
}

// FR-AUTO-119: `${x}` writes what `text(x)` gives, for every one value,
// nothing as no text.
#[test]
fn an_interpolation_writes_what_text_writes() {
    for value in [
        "progress",
        "-12",
        "score",
        "1.0",
        "0.1 + 0.2",
        "1.0 / 3.0",
        "-0.0",
        "true",
        "done",
        "status",
        "\"\"",
        "due",
        "today",
        "now",
        "time.parse(\"2026-12-03T09:30:00.123Z\")",
        "time.hour * 36",
        "90 * time.second",
        "time.duration(\"1h30m\")",
        "-time.minute",
        "link",
        "page",
        "user",
        "()",
    ] {
        let interpolated = run(&format!("`${{{value}}}`"), &values())
            .unwrap_or_else(|error| panic!("{value}: {error}"));
        let text = run(&format!("text({value})"), &values())
            .unwrap_or_else(|error| panic!("{value}: {error}"));
        assert_eq!(
            interpolated.into_string().unwrap(),
            text.into_string().unwrap(),
            "{value}"
        );
    }
    assert_eq!(stored("`a${()}b`"), json!("ab"));
    assert_eq!(stored("`${progress}%`"), json!("40%"));
}

#[test]
fn rhai_beyond_the_reader_is_accepted_untyped() {
    for expression in [
        "`at ${progress % 2}`",
        "\"a\" in status",
        "progress % 2 == 0",
    ] {
        let found = checked(expression);
        assert!(!found.understood, "{expression}");
        assert_eq!(found.ty, Type::Any);
        assert_eq!(
            found.diagnostics,
            [diagnostic(
                0,
                expression.encode_utf16().count(),
                Severity::Warning,
                NOT_CHECKED
            )],
            "{expression}"
        );
    }
}

#[test]
fn what_rhai_refuses_is_an_error_where_rhai_says() {
    let found = checked("progress + ");
    assert!(!found.understood);
    assert_eq!(found.diagnostics.len(), 1);
    let error = &found.diagnostics[0];
    assert_eq!(error.severity, Severity::Error);
    assert!(!error.message.contains("(line"), "{error:?}");

    for expression in ["progress = 1", "print(1)", "#{ a: 1, a: 2 }"] {
        let found = checked(expression);
        assert!(!found.diagnostics.is_empty(), "{expression}");
        assert!(
            found
                .diagnostics
                .iter()
                .all(|diagnostic| diagnostic.severity == Severity::Error)
        );
    }

    // Nesting the reader reads but the engine refuses.
    let deep = format!("{}1{}", "(".repeat(40), ")".repeat(40));
    let found = checked(&deep);
    assert!(found.understood);
    assert_eq!(found.ty, Type::Any);
    assert_eq!(found.diagnostics.len(), 1);
    assert_eq!(found.diagnostics[0].severity, Severity::Error);
}

#[test]
fn a_blank_expression_is_an_error() {
    assert_eq!(
        check("  ", &env(), Some(&Type::Boolean)).diagnostics,
        [error(0, 0, "Write an expression")]
    );
}

#[test]
fn positions_count_utf16_code_units() {
    // The emoji is two code units: `"😀" == ` is eight.
    assert_eq!(
        only("\"😀\" == nope", None),
        error(8, 12, "‘nope’ is not a value of this automation")
    );
    // Rhai's position (characters) maps to the same units.
    let found = checked("\"😀\" == $x");
    assert_eq!(found.diagnostics.len(), 1);
    assert_eq!(found.diagnostics[0].from, 8, "{found:?}");
}

#[test]
fn rhai_positions_are_read() {
    assert_eq!(
        rhai_position("Variable not found: x (line 1, position 5)"),
        Some(("Variable not found: x", 1, 5))
    );
    assert_eq!(rhai_position("Something"), None);
    assert_eq!(
        rhai_error("a + xyz", "Variable not found: xyz (line 1, position 5)"),
        error(4, 7, "Variable not found: xyz")
    );
}

#[test]
fn what_the_engine_runs_is_not_refused() {
    for (expression, ty, value) in [
        (
            "\"Done on \" + today",
            Type::String,
            json!("Done on 2026-12-03"),
        ),
        ("\"a\" + 1", Type::String, json!("a1")),
        ("\"a\" + 2.5", Type::String, json!("a2.5")),
        ("\"a\" + true", Type::String, json!("atrue")),
        ("2 + \" items\"", Type::String, json!("2 items")),
        ("false + \"!\"", Type::String, json!("false!")),
        ("progress + \" items\"", Type::String, json!("40 items")),
        ("\"in \" + time.hour", Type::String, json!("in 1h0m0s")),
        (
            "link + \"/a\"",
            Type::String,
            json!("https://example.com/a"),
        ),
        ("status > \"A\"", Type::Boolean, json!(true)),
        ("\"b\" <= \"a\"", Type::Boolean, json!(false)),
        ("due == \"\"", Type::Boolean, json!(false)),
        ("\"\" != due", Type::Boolean, json!(true)),
        ("7 / 2", Type::Integer, json!(3)),
        ("7.0 / 2", Type::Float, json!(3.5)),
        ("!done", Type::Boolean, json!(true)),
        ("!()", Type::Boolean, json!(true)),
        ("-()", Type::Integer, json!(0)),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
        assert_eq!(stored(expression), value, "{expression}");
    }
}

#[test]
fn links_pages_and_users_are_text() {
    for expression in [
        "link.contains(\"example\")",
        "starts_with(link, \"https\")",
        "lower(page).ends_with(\"x\")",
        "length(user) > 3",
        "user == \"u1\"",
        "page + \"!\" == \"\"",
    ] {
        clean(expression);
    }
}

const ANA: &str = "0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b";
const BEN: &str = "5c4d3e2f-1a0b-4e1f-8a6b-0b7e3f4a9c2d";
const CAL: &str = "9c2d4e1f-0b7e-4a6b-8a6b-3f4a5c4d3e2f";

/// `env` with an `owner` (Ana) and `assignees` (Ana and Ben), and
/// their values as a run binds them.
fn with_users() -> (Env, Vec<(&'static str, Dynamic)>) {
    let mut env = env();
    let users = Type::List {
        item: Some(Box::new(Type::User)),
    };
    env.insert("owner".to_owned(), Type::User);
    env.insert("assignees".to_owned(), users.clone());
    let mut values = values();
    values.push(("owner", to_script(&json!(ANA), &Type::User).unwrap()));
    values.push(("assignees", to_script(&json!([ANA, BEN]), &users).unwrap()));
    (env, values)
}

// FR-AUTO-107: `user("<id>")` gives a user, written only by an id in
// lower case; anything else is refused at the argument, and a run given
// it gives nothing. A value named `user` is still a name.
#[test]
fn users_are_written_by_their_id() {
    let written = format!("user(\"{ANA}\")");
    assert_eq!(clean(&written), Type::User);
    assert_eq!(stored(&written), json!(ANA));
    assert_eq!(check(&written, &env(), Some(&Type::User)).diagnostics, []);
    let users = Type::List {
        item: Some(Box::new(Type::User)),
    };
    assert_eq!(
        check(&format!("[{written}]"), &env(), Some(&users)).diagnostics,
        []
    );
    // The automation's `user` (u1) and the function side by side.
    let both = format!("user != user(\"{ANA}\")");
    assert_eq!(clean(&both), Type::Boolean);
    assert_eq!(stored(&both), json!(true));
    assert_eq!(clean("length(user)"), Type::Integer);

    let upper = ANA.to_uppercase();
    for (expression, part, message) in [
        (
            "user(\"abc\")".to_owned(),
            "\"abc\"",
            "‘abc’ is no user's id: type @ and pick a user".to_owned(),
        ),
        (
            format!("user(\"{upper}\")"),
            "\"",
            format!("‘{upper}’ is no user's id: type @ and pick a user"),
        ),
        (
            "owner == user(status)".to_owned(),
            "status",
            "A user is written by their id, as text: type @ and pick a user".to_owned(),
        ),
        (
            "user(())".to_owned(),
            "()",
            "A user is written by their id, as text: type @ and pick a user".to_owned(),
        ),
        (
            format!("user(\"{ANA}\" + \"\")"),
            "\"",
            "A user is written by their id, as text: type @ and pick a user".to_owned(),
        ),
    ] {
        let (env, _) = with_users();
        let found = check(&expression, &env, None);
        assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
        let (from, _) = span(&expression, part);
        let to = expression.encode_utf16().count() - 1;
        assert_eq!(
            found.diagnostics[0],
            error(from, to, &message),
            "{expression}"
        );
    }
    assert_eq!(
        only("user(1)", None).message,
        "‘user’ takes text; got a whole number"
    );
    assert_eq!(
        only("user()", None).message,
        "‘user’ takes text; got nothing"
    );
    // A run never fails on an id: anything that is no user's gives
    // nothing.
    for expression in [
        "user(\"abc\")".to_owned(),
        format!("user(\"{upper}\")"),
        format!("user(\" {ANA}\")"),
        "user(())".to_owned(),
        "user(1)".to_owned(),
        "user(status)".to_owned(),
    ] {
        assert_eq!(stored(&expression), Value::Null, "{expression}");
    }
}

// FR-AUTO-108: users compare by their id, and `contains` on any list
// is `has`; nothing contains nothing.
#[test]
fn users_compare_by_id_and_lists_contain_them() {
    let (env, values) = with_users();
    for (expression, expected) in [
        (format!("owner == user(\"{ANA}\")"), true),
        (format!("owner != user(\"{BEN}\")"), true),
        (format!("user(\"{ANA}\") == user(\"{ANA}\")"), true),
        (format!("owner == \"{ANA}\""), true),
        (format!("assignees.has(user(\"{BEN}\"))"), true),
        (format!("assignees.contains(user(\"{ANA}\"))"), true),
        (format!("contains(assignees, user(\"{BEN}\"))"), true),
        (format!("assignees.contains(user(\"{CAL}\"))"), false),
        (format!("!assignees.contains(user(\"{CAL}\"))"), true),
        (
            format!("assignees.contains(owner) && owner == user(\"{ANA}\")"),
            true,
        ),
        ("tags.contains(\"a\")".to_owned(), true),
        ("!tags.contains(\"x\")".to_owned(), true),
        ("dates.contains(today)".to_owned(), false),
        // A time compares as a time, and a whole number as a number.
        ("dates.contains(dates.last())".to_owned(), true),
        (
            "dates.contains(time.parse(\"2026-12-24\"))".to_owned(),
            true,
        ),
        ("[1, 2].contains(2)".to_owned(), true),
        ("[1.0, 2.5].contains(1)".to_owned(), true),
        ("[1, 2].contains(1.0)".to_owned(), true),
        ("tasks.map(|t| t.label).contains(\"Plan\")".to_owned(), true),
        (format!("().contains(user(\"{ANA}\"))"), false),
        ("().contains(\"a\")".to_owned(), false),
        ("status.contains(\"oi\")".to_owned(), true),
    ] {
        let found = check(&expression, &env, Some(&Type::Boolean));
        assert_eq!(found.diagnostics, [], "{expression}");
        assert_eq!(found.ty, Type::Boolean, "{expression}");
        let given =
            run(&expression, &values).unwrap_or_else(|error| panic!("{expression}: {error}"));
        assert_eq!(given.as_bool(), Ok(expected), "{expression}");
    }
    let found = check("assignees.contains(1)", &env, None);
    assert_eq!(
        found.diagnostics[0].message,
        "‘contains’ takes text, text; or []anything, an item of the list; got []user, a \
         whole number"
    );
    assert_eq!(
        check("owner.contains(1)", &env, None).diagnostics[0].severity,
        Severity::Error
    );
}

#[test]
fn conditional_values() {
    for (expression, ty, value) in [
        ("status ?? \"none\"", Type::String, json!("Doing")),
        ("() ?? \"none\"", Type::String, json!("none")),
        ("() ?? 1 == 1", Type::Boolean, json!(true)),
        ("() ?? 1 + 2", Type::Integer, json!(3)),
        (
            "if progress > 3 { \"many\" } else { \"few\" }",
            Type::String,
            json!("many"),
        ),
        (
            "if progress > 50 { 1 } else if done { 2 } else { 3.5 }",
            Type::Float,
            json!(3.5),
        ),
        ("if done { 1 }", Type::Integer, Value::Null),
        ("if done { () } else { \"x\" }", Type::String, json!("x")),
        (
            "if done { due } else { \"2026-12-24\" }",
            Type::Time,
            json!("2026-12-24"),
        ),
        ("choose(done, 1, 2)", Type::Integer, json!(2)),
        ("choose(done, (), \"x\")", Type::String, json!("x")),
        ("choose((), 1, 2)", Type::Integer, json!(2)),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
        assert_eq!(stored(expression), value, "{expression}");
    }
    assert_eq!(
        only("if done { 1 } else { \"x\" }", None),
        error(
            0,
            26,
            "The branches of ‘if’ give different types: a whole number and text"
        )
    );
    assert_eq!(
        only("if done { \"a\" } else { \"b\" }", Some(&Type::Integer)),
        error(0, 28, "This gives text; a whole number is needed")
    );
    assert_eq!(
        only("status ?? 1", None).message,
        "‘??’ takes anything, the same type; got text, a whole number"
    );
}

// FR-AUTO-189, FR-AUTO-190 (DR-0071): where a boolean is needed, any
// value is true unless it is its zero value. The checker takes each;
// `to_run` reads each one not known to be a boolean through `truthy`
// and leaves a boolean as written; the run gives what truthiness says.
#[test]
fn every_value_is_true_but_its_zero() {
    use crate::dsl::functions::truthy;
    use crate::dsl::times::Duration;
    let mut keyed = rhai::Map::new();
    keyed.insert("a".into(), Dynamic::UNIT);
    for (value, holds) in [
        (Dynamic::UNIT, false),
        (Dynamic::FALSE, false),
        (Dynamic::from_int(0), false),
        (Dynamic::from_float(0.0), false),
        (Dynamic::from(""), false),
        (Dynamic::from_array(Vec::new()), false),
        (Dynamic::from_map(rhai::Map::new()), false),
        (Dynamic::from(Duration::from_millis(0)), false),
        (Dynamic::TRUE, true),
        (Dynamic::from_int(-1), true),
        (Dynamic::from_float(0.5), true),
        (Dynamic::from(" "), true),
        (Dynamic::from_array(vec![Dynamic::from_int(0)]), true),
        (Dynamic::from_map(keyed), true),
        (Dynamic::from(Duration::from_millis(1)), true),
    ] {
        assert_eq!(truthy(&value), holds, "{value:?}");
    }
    let ran = |expression: &str| {
        let given = run(&to_run(expression, &env()), &values())
            .unwrap_or_else(|error| panic!("{expression}: {error}"));
        from_script(&given).unwrap_or_else(|error| panic!("{expression}: {error}"))
    };
    for (value, holds) in [
        ("false", false),
        ("0", false),
        ("0.0", false),
        ("\"\"", false),
        ("[]", false),
        ("#{}", false),
        ("()", false),
        ("time.duration(\"0s\")", false),
        ("tasks.filter(|t| t.label == \"none\")", false),
        ("true", true),
        ("progress", true),
        ("score", true),
        ("status", true),
        ("tags", true),
        ("tasks", true),
        ("task", true),
        ("due", true),
        ("today", true),
        ("link", true),
        ("page", true),
        ("user", true),
        ("time.hour", true),
        ("#{ a: () }", true),
        ("[0]", true),
    ] {
        let condition = format!("if {value} {{ 1 }} else {{ 2 }}");
        assert_eq!(clean(&condition), Type::Integer, "{condition}");
        let wrapped = if matches!(value, "true" | "false") {
            value.to_owned()
        } else {
            format!("truthy({value})")
        };
        assert_eq!(
            to_run(&condition, &env()),
            format!("if {wrapped} {{ 1 }} else {{ 2 }}")
        );
        assert_eq!(
            ran(&condition),
            json!(if holds { 1 } else { 2 }),
            "{condition}"
        );
        for (expression, gives) in [
            (format!("!{value}"), json!(!holds)),
            (format!("{value} && true"), json!(holds)),
            (format!("false || {value}"), json!(holds)),
            (format!("truthy({value})"), json!(holds)),
            (
                format!("choose({value}, \"a\", \"b\")"),
                json!(if holds { "a" } else { "b" }),
            ),
        ] {
            let ty = clean(&expression);
            assert_ne!(ty, Type::Any, "{expression}");
            assert_eq!(ran(&expression), gives, "{expression}");
        }
    }
    // FR-AUTO-072: a test's body is any value.
    for (expression, rewritten, ty, gives) in [
        (
            "tasks.count(|t| t.label)",
            "tasks.count(|t| truthy(t.label))",
            Type::Integer,
            json!(3),
        ),
        (
            "tasks.any(|t| ())",
            "tasks.any(|t| truthy(()))",
            Type::Boolean,
            json!(false),
        ),
        (
            "tasks.find(|t| t.label).label",
            "tasks.find(|t| truthy(t.label)).label",
            Type::String,
            json!("Ship"),
        ),
        (
            "tasks.filter(|t| !t.checked && t.label).count()",
            "tasks.filter(|t| !t.checked && truthy(t.label)).count()",
            Type::Integer,
            json!(2),
        ),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
        assert_eq!(to_run(expression, &env()), rewritten);
        assert_eq!(ran(expression), gives, "{expression}");
    }
    // A boolean is left as written.
    for expression in [
        "done || progress > 3 && !done",
        "tasks.all(|t| t.checked)",
        "if done { 1 } else { 2 }",
    ] {
        assert_eq!(to_run(expression, &env()), expression);
    }
    // Inside a template's `${…}` too.
    let template = "`${if tags { \"some\" } else { \"none\" }} ${!status}`";
    assert_eq!(clean(template), Type::String);
    assert_eq!(
        to_run(template, &env()),
        "`${if truthy(tags) { \"some\" } else { \"none\" }} ${!truthy(status)}`"
    );
    assert_eq!(ran(template), json!("some false"));
    // A value typed a boolean that may give nothing is read through
    // `truthy`; one that is a boolean however it runs is left as
    // written.
    for (expression, rewritten, gives) in [
        (
            "choose(done, true, ()) || false",
            "truthy(choose(done, true, ())) || false",
            json!(false),
        ),
        (
            "if (if done { true }) { 1 } else { 2 }",
            "if truthy((if done { true })) { 1 } else { 2 }",
            json!(2),
        ),
        ("!first([done])", "!truthy(first([done]))", json!(true)),
    ] {
        assert_eq!(to_run(expression, &env()), rewritten, "{expression}");
        assert_eq!(ran(expression), gives, "{expression}");
    }
    let made = "done && task.checked && tasks.any(|t| t.checked) && \
                status.contains(\"D\") && due.before(today) && !done";
    assert_eq!(to_run(made, &env()), made);
    // Inside a `sum` given its zero and around a plugin call, each edit
    // keeps its place: what wraps closes after what it holds.
    assert_eq!(
        to_run("!tasks.map(|t| time.hour).sum() || status", &env()),
        "!truthy(tasks.map(|t| time.hour).sum(\"duration\")) || truthy(status)"
    );
    // Places are read in UTF-16 units, past wide characters.
    assert_eq!(
        to_run("if \"😀\" != status && tags { 1 } else { 2 }", &env()),
        "if \"😀\" != status && truthy(tags) { 1 } else { 2 }"
    );
}

// DR-0071 decision 11: a run's error names its place in the expression
// as written: a character copied keeps its place, one inserted is at
// the start of what `truthy(…)` wraps, or past its end for its `)`.
#[test]
fn a_run_error_lands_on_the_written_text() {
    let rewrite = rewrite_of("!status || progress / 0 > 1");
    assert_eq!(rewrite.text, "!truthy(status) || progress / 0 > 1");
    assert_eq!(rewrite.written_at(1), 1);
    assert_eq!(rewrite.written_at(8), 1);
    assert_eq!(rewrite.written_at(14), 7);
    for written in [
        "!status || progress / 0 > 1",
        "\"😀\" == status || !status || progress / 0 > 1",
    ] {
        let rewrite = rewrite_of(written);
        let error = run(&rewrite.text, &values()).unwrap_err();
        let (text, line, column) = rhai_position(&error).unwrap();
        let mapped = rewrite.written_message(written, &error);
        let (_, written_line, written_column) = rhai_position(&mapped).unwrap();
        assert_eq!((line, written_line), (1, 1));
        assert_eq!(
            column - written_column,
            "truthy()".len(),
            "{error} / {mapped}"
        );
        assert_eq!(
            written.chars().nth(written_column - 1),
            rewrite.text.chars().nth(column - 1)
        );
        assert!(mapped.starts_with(text));
    }
    // A test's body failing: Rhai names the place in the body, then the
    // call's; each is moved (`t.label` runs as `truthy(t.label)`).
    let written = "tasks.any(|t| t.label && 1 / 0 > 1)";
    let rewrite = rewrite_of(written);
    assert_eq!(rewrite.text, "tasks.any(|t| truthy(t.label) && 1 / 0 > 1)");
    let error = run(&rewrite.text, &values()).unwrap_err();
    let mapped = rewrite.written_message(written, &error);
    let places = |message: &str| -> Vec<(usize, usize)> {
        message
            .match_indices("(line ")
            .filter_map(|(at, _)| rhai_place(&message[at..]))
            .map(|(line, column, _)| (line, column))
            .collect()
    };
    let (ran, told) = (places(&error), places(&mapped));
    assert_eq!(ran.len(), 2, "{error}");
    assert_eq!(told.len(), 2, "{mapped}");
    for ((_, column), (_, written_column)) in ran.into_iter().zip(told) {
        assert_eq!(
            written.chars().nth(written_column - 1),
            rewrite.text.chars().nth(column - 1),
            "{error} / {mapped}"
        );
    }
    // The `/` past `truthy(`, its place moved back by its 8 characters.
    let slash = written.find('/').unwrap() + 1;
    assert!(
        mapped.contains(&format!("(line 1, position {slash})")),
        "{mapped}"
    );
    // An expression nothing rewrites keeps Rhai's place.
    let same = rewrite_of("progress / 0 > 1");
    let error = run(&same.text, &values()).unwrap_err();
    assert_eq!(same.written_message("progress / 0 > 1", &error), error);
}

// The rewrite takes time in proportion to the expression: thousands of
// values read for truth, each wrapped once and placed back.
#[test]
fn many_edits_are_written_in_one_pass() {
    const COUNT: usize = 5_000;
    let item = "if status { 1 } else { tasks.map(|t| time.hour).sum().hours() }";
    let written = format!("[{}]", vec![item; COUNT].join(", "));
    let rewrite = rewrite_of(&written);
    assert_eq!(rewrite.text.matches("truthy(status)").count(), COUNT);
    assert_eq!(rewrite.text.matches(".sum(\"duration\")").count(), COUNT);
    let last = rewrite.text.rfind("truthy(status)").unwrap();
    let status = rewrite.text[..last].chars().count() + "truthy(".len();
    let written_status = written[..written.rfind("status").unwrap()].chars().count();
    assert_eq!(rewrite.written_at(status), written_status);
}

// Each `truthy(…)` nests what runs one level deeper against the
// engine's depth (`MAX_EXPRESSION_DEPTH`). The checker compiles what
// runs, so an expression the wrapping takes past it is refused when it
// is written, at its place as written, never at a run.
#[test]
fn wrapping_counts_against_the_engines_depth() {
    let nots = |count: usize, value: &str| format!("{}{value}", "!".repeat(count));
    // The most `!` before a boolean, which nothing wraps, the engine takes.
    let deepest = (1..engine::MAX_EXPRESSION_DEPTH * 2)
        .take_while(|count| checked(&nots(*count, "done")).diagnostics.is_empty())
        .last()
        .unwrap();
    assert!(deepest < engine::MAX_EXPRESSION_DEPTH * 2);
    // Before text, which runs as `truthy(status)`, fewer: the wrapping
    // takes depth. The most it takes is run.
    let wrapped = (1..deepest)
        .take_while(|count| checked(&nots(*count, "status")).diagnostics.is_empty())
        .last()
        .unwrap();
    assert!(wrapped < deepest, "{wrapped} {deepest}");
    let fits = nots(wrapped, "status");
    assert_eq!(clean(&fits), Type::Boolean);
    assert_eq!(
        run(&to_run(&fits, &env()), &values()).map(|value| value.as_bool()),
        Ok(Ok(wrapped % 2 == 0))
    );
    // One more is refused, on the value wrapped as written.
    assert_eq!(
        only(&nots(wrapped + 1, "status"), None),
        error(
            wrapped + 1,
            wrapped + 1 + "status".len(),
            "Expression exceeds maximum complexity"
        )
    );
}

fn rewrite_of(expression: &str) -> Rewrite {
    rewrite(expression, &env(), &crate::plugins::catalog())
}

#[test]
fn times_and_durations() {
    for (expression, ty, value) in [
        (
            "today.add(2 * time.day).format(\"2006-01-02\")",
            Type::String,
            json!("2026-12-05"),
        ),
        (
            "now.sub(time.date(2026, 12, 1)).hours()",
            Type::Float,
            json!(60.0),
        ),
        ("due.before(today)", Type::Boolean, json!(true)),
        ("due < \"2026-12-31\"", Type::Boolean, json!(true)),
        ("\"2026-11-01\" < due", Type::Boolean, json!(true)),
        (
            "time.since(due) > 36 * time.hour",
            Type::Boolean,
            json!(true),
        ),
        (
            "time.duration(\"1h30m\").minutes() == 90.0",
            Type::Boolean,
            json!(true),
        ),
        ("now - time.hour", Type::Time, json!("2026-12-03T11:00:00Z")),
        (
            "time.hour + today",
            Type::Time,
            json!("2026-12-03T01:00:00Z"),
        ),
        ("(now - today).hours()", Type::Float, json!(12.0)),
        ("time.week / time.day", Type::Float, json!(7.0)),
        ("(time.hour * 1.5).minutes()", Type::Float, json!(90.0)),
        ("time.today() == today", Type::Boolean, json!(true)),
        ("time.now", Type::Time, json!("2026-12-03T12:00:00Z")),
        ("now.weekday()", Type::Integer, json!(4)),
        ("today.add_date(0, 1, 0)", Type::Time, json!("2027-01-03")),
        (
            "time.parse(\"2026-12-04 09:30\")",
            Type::Time,
            json!("2026-12-04T09:30:00Z"),
        ),
        ("time.unix(0).year()", Type::Integer, json!(1970)),
        ("text(time.hour * 36)", Type::String, json!("36h0m0s")),
        ("dates.last().day()", Type::Integer, json!(24)),
    ] {
        assert_eq!(clean(expression), ty, "{expression}");
        assert_eq!(stored(expression), value, "{expression}");
    }
    assert_eq!(clean("time.hour"), Type::Duration);
    assert_eq!(clean("now.sub(today)"), Type::Duration);
    assert_eq!(
        only("today + 3", None).message,
        "‘+’ takes a number, a number; or a time, a duration; or a duration, a time; or \
         a duration, a duration; or text, text; or text, a value; or a value, text; or \
         an object, an object; got a time, a whole number"
    );
    assert_eq!(
        only("today.add(3)", None),
        error(
            0,
            12,
            "‘add’ takes a time, a duration; got a time, a whole number"
        )
    );
    assert_eq!(
        only("time.since()", None).message,
        "‘time.since’ takes a time; got nothing"
    );
    let expression = "time.fortnight";
    assert_eq!(only(expression, None).from, 5);
    assert!(
        only(expression, None)
            .message
            .starts_with("The time package has no ‘fortnight’; it has millisecond, second")
    );
    assert_eq!(
        only("year(status)", None).message,
        "‘year’ takes a time; got text"
    );
    // Two text literals are Rhai's own text operators.
    assert_eq!(
        checked("\"2026-12-03\" - \"2026-12-01\"").diagnostics[0].severity,
        Severity::Error
    );
}

#[test]
fn objects_are_written_typed_and_merged() {
    assert_eq!(
        clean("#{ a: 1, \"b c\": \"x\", d: #{ e: today }, }"),
        Type::Record {
            fields: BTreeMap::from([
                ("a".to_owned(), Type::Integer),
                ("b c".to_owned(), Type::String),
                (
                    "d".to_owned(),
                    Type::Record {
                        fields: BTreeMap::from([("e".to_owned(), Type::Time)]),
                    },
                ),
            ]),
        }
    );
    assert_eq!(
        clean("#{}"),
        Type::Record {
            fields: BTreeMap::new()
        }
    );
    assert_eq!(clean("#{ a: 1 }.a"), Type::Integer);
    assert_eq!(clean("task + #{ checked: true }"), checklist());
    assert_eq!(
        stored("task + #{ checked: true }"),
        json!({ "checked": true, "label": "x" })
    );
    assert_eq!(
        clean("#{ a: 1 } + #{ a: \"x\" }"),
        Type::Record {
            fields: BTreeMap::from([("a".to_owned(), Type::String)]),
        }
    );
    assert_eq!(
        stored("#{ at: today, list: [now] }"),
        json!({ "at": "2026-12-03", "list": ["2026-12-03T12:00:00Z"] })
    );
    let expression = "#{ a: 1, b: 2, a: 3 }";
    let found = checked(expression);
    let second = expression.rfind('a').unwrap();
    assert!(
        found
            .diagnostics
            .contains(&error(second, second + 1, "‘a’ is written twice")),
        "{found:?}"
    );
}

#[test]
fn an_object_fits_an_object_type_it_is_part_of() {
    let partial = checklist();
    assert_eq!(
        check("#{ checked: true }", &env(), Some(&partial)).diagnostics,
        []
    );
    let expression = "#{ checked: \"yes\" }";
    let (from, to) = span(expression, "\"yes\"");
    assert_eq!(
        only(expression, Some(&partial)),
        error(from, to, "‘checked’ is a boolean; this gives text")
    );
    let expression = "#{ checked: true, nope: 1 }";
    let (from, to) = span(expression, "nope");
    assert_eq!(
        only(expression, Some(&partial)),
        error(
            from,
            to,
            "This object has no ‘nope’; its fields are checked, label"
        )
    );
    let nested = Type::Record {
        fields: BTreeMap::from([("task".to_owned(), checklist())]),
    };
    let expression = "#{ task: #{ label: 1 } }";
    let (from, to) = span(expression, "1");
    assert_eq!(
        only(expression, Some(&nested)),
        error(from, to, "‘label’ is text; this gives a whole number")
    );
    assert_eq!(check("task", &env(), Some(&partial)).diagnostics, []);
    let only_checked = Type::Record {
        fields: BTreeMap::from([("checked".to_owned(), Type::Boolean)]),
    };
    assert_eq!(
        only("task", Some(&only_checked)),
        error(0, 4, "This object has no ‘label’; its fields are checked")
    );
    for expression in ["#{ a: 1 }", "task"] {
        assert_eq!(
            check(expression, &env(), Some(&Type::Dict)).diagnostics,
            [],
            "{expression}"
        );
    }
}

/// Sample arguments for a parameter of `class`, as expressions; an item
/// and the same type follow the arguments before.
fn samples(function: &Function, index: usize, args: &[String]) -> Vec<String> {
    let Some(param) = function.params.get(index) else {
        return Vec::new();
    };
    let literals: &[&str] = match (function.id, param.class) {
        ("time_parse", _) => &["\"2026-12-03\"", "\"2026-12-03T09:30:00Z\""],
        ("time_duration", _) => &["\"1h30m\""],
        ("format", Class::Text) => &["\"Jan 2, 2006 15:04\""],
        ("nth", Class::Integer) => &["0"],
        // FR-AUTO-107: only an id written there.
        (USER, _) => &["\"0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b\""],
        // FR-AUTO-113: only a chip written there.
        (OLD_AT, _) => &[STATUS_CHIP],
        (_, Class::Any) => &["1", "\"a\"", "[1]", "true", "today"],
        (_, Class::Text) => &["\"abc\"", "status"],
        (_, Class::Number) => &["2", "2.5"],
        (_, Class::Integer) => &["3"],
        // FR-AUTO-189: any value, each zero value among them.
        (_, Class::Condition) => &["true", "false", "0", "2.5", "\"a\"", "[]", "today"],
        (_, Class::Time) => &["today", "now", "\"2026-12-03\""],
        (_, Class::Duration) => &["time.hour", "time.duration(\"90m\")"],
        (_, Class::List) => &["[1, 2]", "[\"a\", \"b\"]", "[1.5]", "[today]"],
        (_, Class::Object) => &["#{ a: 1 }", "#{ a: \"x\", b: true }"],
        (_, Class::Scalar) => &["1", "2.5", "\"a\"", "true", "today", "time.hour"],
        (_, Class::Item | Class::Items) => match args.first().map(String::as_str) {
            // FR-AUTO-142: a number added to whole numbers too.
            Some("[1, 2]") => &["2", "2.5"],
            Some("[1.5]") => &["1.5"],
            Some("[today]") => &["now"],
            _ => &["\"b\""],
        },
        (_, Class::Same) => return args.last().cloned().into_iter().collect(),
        // Lambdas that hold for any item (DR-0065).
        (_, Class::Test) => &["|x| x == x"],
        (_, Class::Each) => &["|x| x"],
        (_, Class::Fold) => &["|total, x| total"],
        // FR-AUTO-101: lists of what an aggregate reads, and lambdas
        // giving it; durations only come typed from a lambda.
        (_, Class::Amounts) => &["[3, 1, 2]", "[1.5, 2]", "[2, 1].map(|x| x * time.hour)"],
        (_, Class::Ordered) => &[
            "[3, 1, 2]",
            "[1.5, 2]",
            "[today, now]",
            "[2, 1].map(|x| x * time.hour)",
        ],
        (_, Class::AmountEach) => &["|x| 2", "|x| 0.5", "|x| time.hour"],
        (_, Class::OrderedEach) => &["|x| 2", "|x| 0.5", "|x| today", "|x| time.hour"],
        // FR-AUTO-140: a list of the first's items.
        // FR-AUTO-142: numbers added to whole numbers too.
        (_, Class::Like) if args.first().is_some_and(|first| first == "[1, 2]") => {
            &["[1, 2]", "[1.5]"]
        }
        (_, Class::Like) => return args.first().cloned().into_iter().collect(),
        // FR-AUTO-141: lists of text.
        (_, Class::Texts) => &["[\"a\", \"b\"]", "tags", "[link, page, user]"],
    };
    literals
        .iter()
        .map(|literal| (*literal).to_owned())
        .collect()
}

/// Every way to call `function` with the samples of its parameters.
fn combinations(function: &Function) -> Vec<Vec<String>> {
    let mut combinations = vec![Vec::new()];
    for index in 0..function.params.len() {
        combinations = combinations
            .into_iter()
            .flat_map(|args: Vec<String>| {
                samples(function, index, &args)
                    .into_iter()
                    .map(move |sample| {
                        let mut args = args.clone();
                        args.push(sample);
                        args
                    })
            })
            .collect();
    }
    // Two text literals are Rhai's own text operators.
    combinations.retain(|args| {
        function.form != Form::Infix || !args.iter().all(|arg| arg.starts_with('"'))
    });
    combinations
}

fn written(function: &Function, args: &[String]) -> String {
    match (function.form, args) {
        (Form::Infix, [left, right]) => format!("{left} {} {right}", function.name),
        (Form::Prefix, [operand]) => format!("{}{operand}", function.name),
        (Form::Member, []) if function.is_getter() => function.name.to_owned(),
        _ => format!("{}({})", function.name, args.join(", ")),
    }
}

/// The change's parts read only in a rule (DR-0071 decision 4).
const PARTS: [&str; 3] = ["added", "removed", "edited"];

// The catalog says what the engine gives: every entry, on arguments of
// the types it takes, gives a value of the type the checker reads.
#[test]
fn every_entry_gives_what_the_catalog_says() {
    let mut ran = 0;
    // DR-0071: the change's parts besides `old` are read only in a rule
    // (`rules_read_the_change_by_their_scope`).
    for function in functions()
        .iter()
        .filter(|function| !PARTS.contains(&function.id))
    {
        let combinations = combinations(function);
        assert!(!combinations.is_empty(), "{}", function.id);
        for args in combinations {
            let expression = written(function, &args);
            let found = check(&expression, &env(), None);
            assert!(
                found.understood && found.diagnostics.is_empty(),
                "{expression}: {found:?}"
            );
            assert_ne!(found.ty, Type::Any, "{expression}");
            // What runs: a condition not known to be a boolean read
            // through `truthy` (FR-AUTO-189, FR-AUTO-190).
            let value = run(&to_run(&expression, &env()), &values())
                .unwrap_or_else(|error| panic!("{expression}: {error}"));
            // FR-AUTO-113: `old(<chip>)` runs as the value before the
            // change the automation's values give it; as written,
            // nothing.
            if function.id == OLD_AT {
                assert!(value.is_unit(), "{expression} gave {value:?}");
                ran += 1;
                continue;
            }
            assert!(
                holds(&value, &found.ty),
                "{} ({expression}) gave {value:?}, not {}",
                function.id,
                found.ty.name()
            );
            ran += 1;
        }
    }
    assert!(ran > functions().len());
}

// A value that is not there fails no call; it gives the type the
// catalog says, or nothing. `&&` and `||` read it as false
// (FR-AUTO-189); a number divided by nothing is divided by zero.
#[test]
fn every_entry_takes_a_value_that_is_not_there() {
    for function in functions()
        .iter()
        .filter(|function| !PARTS.contains(&function.id))
    {
        let Some(args) = combinations(function).into_iter().next() else {
            continue;
        };
        for index in 0..args.len() {
            if (function.name == "/" && index == 1)
                // A lambda is written, never missing (DR-0065).
                || function
                    .params
                    .get(index)
                    .is_some_and(|param| param.class.is_function())
            {
                continue;
            }
            let mut args = args.clone();
            args[index] = "()".to_owned();
            let expression = written(function, &args);
            let found = check(&expression, &env(), None);
            let value = run(&to_run(&expression, &env()), &values())
                .unwrap_or_else(|error| panic!("{expression}: {error}"));
            // FR-AUTO-107, FR-AUTO-113: a user is written by their id
            // and an old value by its chip, which the checker asks for;
            // a run given nothing gives nothing.
            if matches!(function.id, USER | OLD_AT) {
                assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
                assert!(value.is_unit(), "{expression} gave {value:?}");
                continue;
            }
            assert!(
                found.understood && found.diagnostics.is_empty(),
                "{expression}: {found:?}"
            );
            assert!(
                value.is_unit() || holds(&value, &found.ty),
                "{} ({expression}) gave {value:?}, not {}",
                function.id,
                found.ty.name()
            );
        }
    }
}
