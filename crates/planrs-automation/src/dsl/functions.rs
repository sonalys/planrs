//! The catalog's functions for the Rhai engine, each safe for a value that
//! is not there (`()`).
//!
//! Rhai resolves a call to the function registered for the exact types of
//! its arguments first, then to one registered with `Dynamic` parameters
//! (a wildcard; the last parameter is replaced first), and an operator last
//! to its built-in. With fast operators (the default), an operator on two
//! values that are not custom types tries the built-in first: same-type
//! numbers and text, a whole number with a number, and two values of
//! different types that are not both numbers (`==` false, `!=` true, the
//! orderings false), so `() >= 3` is already false and `"a" + ()` is `"a"`.
//! What is added here only fills what neither the built-ins nor the
//! packages have; the functions registered on the engine itself shadow a
//! package's of the same name and types (`trim` and `round`, which give
//! text and a whole number here).

use rhai::{
    Array, Dynamic, Engine, EvalAltResult, FLOAT, FnPtr, INT, ImmutableString, NativeCallContext,
};

type Outcome<T> = Result<T, Box<EvalAltResult>>;

const ZERO: INT = 0;
const ZERO_FLOAT: FLOAT = 0.0;

/// Adds the catalog's functions to `engine`.
pub fn register(engine: &mut Engine) {
    engine.register_fn("is_empty", |value: Dynamic| is_empty(&value));
    engine.register_fn("is_set", |value: Dynamic| !is_empty(&value));

    // The packages hold these for text (and `contains` for lists and
    // objects); these take what they lack.
    for name in ["contains", "starts_with", "ends_with"] {
        engine.register_fn(name, move |text: Dynamic, part: Dynamic| {
            text_test(name, &text, &part)
        });
    }

    engine.register_fn(
        "has",
        |context: NativeCallContext<'_>, list: Array, item: Dynamic| -> Outcome<bool> {
            context.call_native_fn("contains", (list, item))
        },
    );
    engine.register_fn("has", |(): (), _: Dynamic| false);
    // FR-AUTO-108: `contains` on a list is the array package's, which `has`
    // runs; on nothing it is the text test's false above.
    // FR-AUTO-107: a user by their id; anything that is no user's id
    // gives nothing.
    engine.register_fn("user", |id: Dynamic| user(&id));
    // FR-AUTO-113 (DR-0070): `old(<chip>)` runs as the value before the
    // change, which the automation's values give it; run as written, it
    // gives nothing.
    engine.register_fn("old", |_: Dynamic| Dynamic::UNIT);
    engine.register_fn("count", |list: Array| count(list.len()));
    engine.register_fn("count", |(): ()| ZERO);

    // DR-0065: the list functions given a lambda. Rhai's array package has
    // `filter`, `map`, `reduce`, `all`, and `find`; these add `any` and
    // `count` with a test, and each for a list that is not there.
    engine.register_fn(
        "any",
        |context: NativeCallContext<'_>, list: Array, test: FnPtr| -> Outcome<bool> {
            for item in list {
                if passes(&context, &test, item)? {
                    return Ok(true);
                }
            }
            Ok(false)
        },
    );
    engine.register_fn(
        "count",
        |context: NativeCallContext<'_>, list: Array, test: FnPtr| -> Outcome<INT> {
            let mut counted = ZERO;
            for item in list {
                if passes(&context, &test, item)? {
                    counted += 1;
                }
            }
            Ok(counted)
        },
    );
    engine.register_fn("any", |(): (), _: FnPtr| false);
    engine.register_fn("count", |(): (), _: FnPtr| ZERO);
    engine.register_fn("all", |(): (), _: FnPtr| true);
    engine.register_fn("filter", |(): (), _: FnPtr| Array::new());
    engine.register_fn("map", |(): (), _: FnPtr| Array::new());
    engine.register_fn("find", |(): (), _: FnPtr| Dynamic::UNIT);
    engine.register_fn("reduce", |(): (), _: FnPtr, initial: Dynamic| initial);
    engine.register_fn("length", |text: ImmutableString| {
        count(text.chars().count())
    });
    engine.register_fn("length", |(): ()| ZERO);
    engine.register_fn("lower", |text: ImmutableString| {
        ImmutableString::from(text.to_lowercase())
    });
    engine.register_fn("lower", |(): ()| ImmutableString::new());
    engine.register_fn("upper", |text: ImmutableString| {
        ImmutableString::from(text.to_uppercase())
    });
    engine.register_fn("upper", |(): ()| ImmutableString::new());
    engine.register_fn("trim", |text: ImmutableString| {
        ImmutableString::from(text.trim())
    });
    engine.register_fn("trim", |(): ()| ImmutableString::new());
    engine.register_fn("text", |value: Dynamic| text(&value));
    // FR-AUTO-190 (DR-0071): what a value counts as where a boolean is
    // needed; `to_run` wraps such a value in it.
    engine.register_fn("truthy", |value: Dynamic| truthy(&value));

    engine.register_fn("round", round);
    engine.register_fn("round", |number: INT| number);
    engine.register_fn("round", |(): ()| ZERO);
    // The logic package holds `min` and `max` for every pair of numbers.
    for name in ["min", "max"] {
        engine.register_fn(name, move |a: Dynamic, b: Dynamic| either(name, a, b));
    }

    super::times::register(engine);
    super::lists::register(engine);
    super::numbers::register(engine);
    engine.register_fn(
        "choose",
        |condition: Dynamic, value: Dynamic, other: Dynamic| choose(&condition, value, other),
    );
    engine.register_fn("first", |list: Array| {
        list.into_iter().next().unwrap_or_default()
    });
    engine.register_fn("first", |(): ()| Dynamic::UNIT);
    engine.register_fn("last", |list: Array| {
        list.into_iter().last().unwrap_or_default()
    });
    engine.register_fn("last", |(): ()| Dynamic::UNIT);
    engine.register_fn(
        "nth",
        |list: Array, index: Dynamic| -> Result<Dynamic, Box<EvalAltResult>> {
            if index.is_unit() {
                return Ok(Dynamic::UNIT);
            }
            let Ok(idx) = index.as_int() else {
                return Err(format!(
                    "‘nth’ takes a whole number, not {}",
                    super::times::kind(&index)
                )
                .into());
            };
            if idx < 0 {
                return Ok(Dynamic::UNIT);
            }
            Ok(usize::try_from(idx)
                .ok()
                .and_then(|i| list.get(i).cloned())
                .unwrap_or(Dynamic::UNIT))
        },
    );
    engine.register_fn(
        "nth",
        |(): (), index: Dynamic| -> Result<Dynamic, Box<EvalAltResult>> {
            if index.is_unit() || index.as_int().is_ok() {
                Ok(Dynamic::UNIT)
            } else {
                Err(format!(
                    "‘nth’ takes a whole number, not {}",
                    super::times::kind(&index)
                )
                .into())
            }
        },
    );

    // Two values that do not compare (two lists, two objects) are in no
    // order, rather than an error.
    for operator in ["<", "<=", ">", ">="] {
        engine.register_fn(operator, |_: Dynamic, _: Dynamic| false);
    }

    // An object merged with nothing is itself.
    engine.register_fn("+", |(): (), object: rhai::Map| object);
    engine.register_fn("+", |object: rhai::Map, (): ()| object);

    // A boolean that is not there is false; a number that is not there
    // is 0.
    engine.register_fn("!", |(): ()| true);
    engine.register_fn("-", |(): ()| ZERO);

    // `()` next to a number counts as 0; Rhai's own operator does the rest,
    // with its errors (a whole number divided by zero). Two values that are
    // not there give nothing.
    for operator in ["+", "-", "*", "/"] {
        engine.register_fn(
            operator,
            move |context: NativeCallContext<'_>, (): (), b: INT| -> Outcome<Dynamic> {
                context.call_native_fn(operator, (ZERO, b))
            },
        );
        engine.register_fn(
            operator,
            move |context: NativeCallContext<'_>, a: INT, (): ()| -> Outcome<Dynamic> {
                context.call_native_fn(operator, (a, ZERO))
            },
        );
        engine.register_fn(
            operator,
            move |context: NativeCallContext<'_>, (): (), b: FLOAT| -> Outcome<Dynamic> {
                context.call_native_fn(operator, (ZERO_FLOAT, b))
            },
        );
        engine.register_fn(
            operator,
            move |context: NativeCallContext<'_>, a: FLOAT, (): ()| -> Outcome<Dynamic> {
                context.call_native_fn(operator, (a, ZERO_FLOAT))
            },
        );
        engine.register_fn(operator, |(): (), (): ()| Dynamic::UNIT);
    }
}

/// Whether `test` gives true for `item`; anything but a boolean fails, as
/// Rhai's own `filter` does.
fn passes(context: &NativeCallContext<'_>, test: &FnPtr, item: Dynamic) -> Outcome<bool> {
    test.call_within_context::<bool>(context, (item,))
}

fn is_empty(value: &Dynamic) -> bool {
    if value.is_unit() {
        return true;
    }
    if let Ok(text) = value.as_immutable_string_ref() {
        return text.is_empty();
    }
    if let Ok(items) = value.as_array_ref() {
        return items.is_empty();
    }
    if let Ok(entries) = value.as_map_ref() {
        return entries.is_empty();
    }
    false
}

fn text_test(name: &str, text: &Dynamic, part: &Dynamic) -> Outcome<bool> {
    if text.is_unit() || part.is_unit() {
        return Ok(false);
    }
    match (
        text.as_immutable_string_ref(),
        part.as_immutable_string_ref(),
    ) {
        (Ok(text), Ok(part)) => Ok(match name {
            "starts_with" => text.starts_with(part.as_str()),
            "ends_with" => text.ends_with(part.as_str()),
            _ => text.contains(part.as_str()),
        }),
        _ => Err(format!(
            "‘{name}’ takes text and text, not {} and {}",
            text.type_name(),
            part.type_name()
        )
        .into()),
    }
}

/// Whether `text` is written as a user's id: a UUID in lower case,
/// `0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b` (FR-AUTO-107).
pub(super) fn is_user_id(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// The user `id` names: the id itself, as a user variable holds it;
/// nothing for anything that is no user's id.
fn user(id: &Dynamic) -> Dynamic {
    match id.as_immutable_string_ref() {
        Ok(text) if is_user_id(text.as_str()) => Dynamic::from(text.clone()),
        _ => Dynamic::UNIT,
    }
}

fn count(length: usize) -> INT {
    INT::try_from(length).unwrap_or(INT::MAX)
}

/// `value` as text: nothing as empty text, a time or a duration as it is
/// written, anything else as Rhai writes it.
pub(super) fn text(value: &Dynamic) -> ImmutableString {
    if value.is_unit() {
        return ImmutableString::new();
    }
    if let Ok(text) = value.as_immutable_string_ref() {
        return text.clone();
    }
    if let Some(written) = super::times::written(value) {
        return written.into();
    }
    value.to_string().into()
}

/// The nearest whole number; an error for a number no whole number holds.
fn round(number: FLOAT) -> Outcome<INT> {
    let rounded = number.round();
    // Every float below 2^63 in size converts exactly.
    if rounded.is_finite() && rounded.abs() < 9.0e18 {
        #[allow(clippy::cast_possible_truncation)]
        Ok(rounded as INT)
    } else {
        Err(format!("{number} is no whole number").into())
    }
}

/// `min` or `max` of a value that is not there and another: the other.
fn either(name: &str, a: Dynamic, b: Dynamic) -> Outcome<Dynamic> {
    if a.is_unit() {
        return Ok(b);
    }
    if b.is_unit() {
        return Ok(a);
    }
    Err(format!(
        "‘{name}’ takes two numbers, not {} and {}",
        a.type_name(),
        b.type_name()
    )
    .into())
}

/// `value` when `condition` counts as true ([`truthy`], FR-AUTO-189),
/// `other` when it does not.
fn choose(condition: &Dynamic, value: Dynamic, other: Dynamic) -> Dynamic {
    if truthy(condition) { value } else { other }
}

/// FR-AUTO-189 (DR-0071): whether `value` counts as true where a boolean
/// is needed: anything but its zero value (DR-0067): false, 0, 0.0, empty
/// text, an empty list, an empty dictionary or object, a duration of no
/// time, and nothing. A time, a user, a page, a place, a link, and the
/// `time` package are true.
pub(crate) fn truthy(value: &Dynamic) -> bool {
    if value.is_unit() {
        return false;
    }
    if let Ok(boolean) = value.as_bool() {
        return boolean;
    }
    if let Ok(number) = value.as_int() {
        return number != ZERO;
    }
    if let Ok(number) = value.as_float() {
        return number != ZERO_FLOAT;
    }
    if let Ok(text) = value.as_immutable_string_ref() {
        return !text.is_empty();
    }
    if let Ok(items) = value.as_array_ref() {
        return !items.is_empty();
    }
    if let Ok(entries) = value.as_map_ref() {
        return !entries.is_empty();
    }
    if let Some(duration) = value.read_lock::<super::times::Duration>() {
        return duration.millis() != 0;
    }
    true
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::super::testing::{fails, value};

    #[test]
    fn built_ins_are_unchanged() {
        for (expression, expected) in [
            ("1 + 2", json!(3)),
            ("\"a\" + \"b\"", json!("ab")),
            ("\"a\" + 1", json!("a1")),
            ("2 > 1", json!(true)),
            ("1 < 2.5", json!(true)),
            ("2.5 >= 3", json!(false)),
            ("\"b\" > \"a\"", json!(true)),
            ("\"2026-12-03\" < \"2026-12-10\"", json!(true)),
            ("[1, 2].contains(2)", json!(true)),
            ("2 in [1, 2]", json!(true)),
            ("\"abc\".contains(\"b\")", json!(true)),
            ("\"b\" in \"abc\"", json!(true)),
            ("#{ a: 1 }.contains(\"a\")", json!(true)),
            ("\"abc\".starts_with(\"a\")", json!(true)),
            ("[1] == [1]", json!(true)),
            ("7 / 2", json!(3)),
            ("7.0 / 2", json!(3.5)),
            ("min(1, 2.5)", json!(1.0)),
            ("max(3, 2)", json!(3)),
            ("\"abc\".len()", json!(3)),
            ("1 == \"1\"", json!(false)),
            ("1 != \"1\"", json!(true)),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        assert!(fails("1 / 0"));
    }

    #[test]
    fn emptiness() {
        for (expression, expected) in [
            ("is_empty(())", true),
            ("is_empty(\"\")", true),
            ("is_empty([])", true),
            ("is_empty(#{})", true),
            ("is_empty(\"a\")", false),
            ("is_empty([1])", false),
            ("is_empty(0)", false),
            ("is_empty(false)", false),
            ("is_set(())", false),
            ("\"a\".is_set()", true),
        ] {
            assert_eq!(value(expression), json!(expected), "{expression}");
        }
    }

    #[test]
    fn text_tests_are_false_for_nothing() {
        for (expression, expected) in [
            ("contains((), \"a\")", false),
            ("().contains(\"a\")", false),
            ("starts_with((), \"a\")", false),
            ("ends_with((), \"a\")", false),
            ("\"abc\".contains(())", false),
            ("\"a\" in ()", false),
            ("\"abc\".ends_with(\"bc\")", true),
        ] {
            assert_eq!(value(expression), json!(expected), "{expression}");
        }
        assert!(fails("contains(1, \"a\")"));
    }

    #[test]
    fn lists() {
        for (expression, expected) in [
            ("has([1, 2], 2)", json!(true)),
            ("[\"a\"].has(\"b\")", json!(false)),
            ("has((), 1)", json!(false)),
            ("count([1, 2])", json!(2)),
            ("count(())", json!(0)),
            ("first([1, 2])", json!(1)),
            ("last([1, 2])", json!(2)),
            ("first([])", Value::Null),
            ("last(())", Value::Null),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    #[test]
    fn text() {
        for (expression, expected) in [
            ("length(\"héllo\")", json!(5)),
            ("length(())", json!(0)),
            ("lower(\"AbC\")", json!("abc")),
            ("\"AbC\".upper()", json!("ABC")),
            ("trim(\"  a \")", json!("a")),
            ("lower(())", json!("")),
            ("upper(())", json!("")),
            ("trim(())", json!("")),
            ("text(())", json!("")),
            ("text(12)", json!("12")),
            ("text(\"a\")", json!("a")),
            ("text(true)", json!("true")),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    #[test]
    fn numbers() {
        for (expression, expected) in [
            ("round(2.5)", json!(3)),
            ("round(-2.4)", json!(-2)),
            ("round(7)", json!(7)),
            ("round(())", json!(0)),
            ("min((), 3)", json!(3)),
            ("max(2.5, ())", json!(2.5)),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        assert!(fails("round(1.0e300)"));
        assert!(fails("min(\"a\", 1)"));
    }

    #[test]
    fn conditional_values() {
        for (expression, expected) in [
            ("choose(true, 1, 2)", json!(1)),
            ("choose(false, 1, 2)", json!(2)),
            ("choose((), \"a\", \"b\")", json!("b")),
            ("() ?? 1 == 1", json!(true)),
            ("() ?? 1 + 2", json!(3)),
            ("2 ?? 1 + 5", json!(2)),
            ("() ?? 2 > 1", json!(true)),
            ("1 + () ?? 2", json!(1)),
            (
                "if 1 > 2 { \"a\" } else if 2 > 1 { \"b\" } else { \"c\" }",
                json!("b"),
            ),
            ("if false { 1 }", Value::Null),
            ("1 + if true { 1 } else { 2 }", json!(2)),
            // FR-AUTO-189: `choose` reads any value as true or false.
            ("choose(1, 2, 3)", json!(2)),
            ("choose(0, 2, 3)", json!(3)),
            ("choose(\"\", 2, 3)", json!(3)),
            ("choose([()], 2, 3)", json!(2)),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    #[test]
    fn orderings_with_nothing_or_no_order_are_false() {
        for expression in [
            "() >= 3",
            "() < 3",
            "3 > ()",
            "() > 1.5",
            "\"a\" > ()",
            "() > ()",
            "[1] > [0]",
            "#{} <= #{}",
            "\"a\" > 1",
        ] {
            assert_eq!(value(expression), json!(false), "{expression}");
        }
    }

    #[test]
    fn nothing_counts_as_zero_next_to_a_number() {
        for (expression, expected) in [
            ("() + 1 == 1", json!(true)),
            ("() + 1", json!(1)),
            ("2 + ()", json!(2)),
            ("() - 2", json!(-2)),
            ("5 - ()", json!(5)),
            ("() * 3", json!(0)),
            ("() / 3", json!(0)),
            ("1.5 + ()", json!(1.5)),
            ("() - 1.5", json!(-1.5)),
            ("\"a\" + ()", json!("a")),
            ("() + \"a\"", json!("a")),
            ("() + ()", Value::Null),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        // A whole number divided by nothing is divided by zero.
        assert!(fails("5 / ()"));
    }

    #[test]
    fn not_and_minus_take_nothing() {
        for (expression, expected) in [
            ("!()", json!(true)),
            ("-()", json!(0)),
            ("!true", json!(false)),
            ("-2", json!(-2)),
            ("-(2.5)", json!(-2.5)),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    // FR-AUTO-239: `nth(list, index)` returns the 0-based item or nothing when
    // empty, negative, or out of range, and works on mapped object lists.
    #[test]
    fn nth_reads_list_item_by_index() {
        for (expression, expected) in [
            ("[\"a\", \"b\", \"c\"].nth(0)", json!("a")),
            ("[\"a\", \"b\", \"c\"].nth(2)", json!("c")),
            ("nth([10, 20], 1)", json!(20)),
            ("[\"a\", \"b\"].nth(5)", Value::Null),
            ("[\"a\", \"b\"].nth(-1)", Value::Null),
            ("[\"a\", \"b\"].nth(())", Value::Null),
            ("[].nth(0)", Value::Null),
            ("().nth(0)", Value::Null),
            (
                "[\"Ship\", \"Test\"].map(|e| #{ label: e, checked: false }).nth(1).label",
                json!("Test"),
            ),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        assert!(fails("[\"a\"].nth(\"0\")"));
    }
}
