use std::collections::BTreeMap;

use rhai::Dynamic;
use serde_json::{Value, json};

use super::super::testing::run;
use super::super::times::{from_script, to_script};
use super::{Checked, Diagnostic, Env, Severity, Type, check, diagnostic};

mod lambdas;
mod plugins;
mod types;

/// A chip of a text property, as the documents give it (DR-0070).
const STATUS_CHIP: &str = "v_0190a000_0000_7000_8000_00000000d0c1_prop_\
                           0190a000_0000_7000_8000_00000000a001";

fn checklist() -> Type {
    Type::Record {
        fields: BTreeMap::from([
            ("checked".to_owned(), Type::Boolean),
            ("label".to_owned(), Type::String),
        ]),
    }
}

fn env() -> Env {
    BTreeMap::from([
        ("progress".to_owned(), Type::Integer),
        ("score".to_owned(), Type::Float),
        ("status".to_owned(), Type::String),
        ("due".to_owned(), Type::Time),
        ("link".to_owned(), Type::Url),
        ("page".to_owned(), Type::Reference),
        ("user".to_owned(), Type::User),
        ("done".to_owned(), Type::Boolean),
        (
            "tags".to_owned(),
            Type::List {
                item: Some(Box::new(Type::String)),
            },
        ),
        (
            "dates".to_owned(),
            Type::List {
                item: Some(Box::new(Type::Time)),
            },
        ),
        ("task".to_owned(), checklist()),
        (
            "tasks".to_owned(),
            Type::List {
                item: Some(Box::new(checklist())),
            },
        ),
        (STATUS_CHIP.to_owned(), Type::String),
    ])
}

/// The automation's values as a run binds them, through `to_script`.
fn values() -> Vec<(&'static str, Dynamic)> {
    let env = env();
    [
        ("progress", json!(40)),
        ("score", json!(2.5)),
        ("status", json!("Doing")),
        ("due", json!("2026-12-01")),
        ("link", json!("https://example.com")),
        ("page", json!("p1")),
        ("user", json!("u1")),
        ("done", json!(false)),
        ("tags", json!(["a"])),
        ("dates", json!(["2026-12-01", "2026-12-24"])),
        ("task", json!({ "checked": false, "label": "x" })),
        (
            "tasks",
            json!([
                { "checked": true, "label": "Ship" },
                { "checked": false, "label": "Plan" },
                { "checked": false, "label": "Test" },
            ]),
        ),
        (STATUS_CHIP, json!("Doing")),
    ]
    .into_iter()
    .map(|(name, value)| (name, to_script(&value, &env[name]).unwrap()))
    .collect()
}

/// What `expression` gives with the automation's values, as stored.
fn stored(expression: &str) -> Value {
    let given = run(expression, &values()).unwrap_or_else(|error| panic!("{expression}: {error}"));
    from_script(&given).unwrap_or_else(|error| panic!("{expression}: {error}"))
}

fn checked(expression: &str) -> Checked {
    check(expression, &env(), None)
}

/// The type of an expression the checker finds nothing wrong with.
fn clean(expression: &str) -> Type {
    let found = checked(expression);
    assert_eq!(found.diagnostics, [], "{expression}");
    assert!(found.understood, "{expression}");
    found.ty
}

/// The one diagnostic of an expression.
fn only(expression: &str, expected: Option<&Type>) -> Diagnostic {
    let found = check(expression, &env(), expected);
    assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
    found.diagnostics[0].clone()
}

fn error(from: usize, to: usize, message: &str) -> Diagnostic {
    diagnostic(from, to, Severity::Error, message)
}

fn span(expression: &str, part: &str) -> (usize, usize) {
    let start = expression.find(part).unwrap();
    let from = expression[..start].encode_utf16().count();
    (from, from + part.encode_utf16().count())
}

/// Whether a value the engine gave is of `ty`.
fn holds(value: &Dynamic, ty: &Type) -> bool {
    match ty {
        Type::Any => true,
        Type::Nothing => value.is_unit(),
        Type::Boolean => value.is_bool(),
        Type::Integer => value.is_int(),
        Type::Float => value.is_float(),
        Type::String | Type::Url | Type::Color | Type::Reference | Type::User => value.is_string(),
        Type::Time => value.type_name().ends_with("Time"),
        Type::Duration => value.type_name().ends_with("Duration"),
        Type::List { .. } => value.is_array(),
        Type::Dict | Type::Coordinates | Type::Record { .. } => value.is_map(),
    }
}
