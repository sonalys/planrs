//! The list functions that read a list's numbers, times, or durations
//! (`FR-AUTO-101`–`FR-AUTO-103`): `sum`, `avg`, `min`, `max`, `median`, and
//! `percentile`, each over the list itself or over what a lambda gives for
//! each of its items.
//!
//! A list's kind is the kind of its first item that the function reads
//! (numbers, whole or not, are one kind); items of another kind, and values
//! that are not there, are skipped. A list that is not there reads as an
//! empty one.

use rhai::{Array, Dynamic, Engine, EvalAltResult, FLOAT, FnPtr, INT, NativeCallContext};

use super::numbers::Num;
use super::times::{Duration, Time};

type Outcome<T> = Result<T, Box<EvalAltResult>>;

const ZERO: INT = 0;

/// What a list function reads of an item.
#[derive(Debug, Clone, Copy)]
enum Item {
    Number(Num),
    Time(Time),
    Duration(Duration),
}

/// The kinds of [`Item`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Number,
    Time,
    Duration,
}

/// What `sum`, `avg`, `median`, and `percentile` read.
const AMOUNTS: &[Kind] = &[Kind::Number, Kind::Duration];
/// What `min` and `max` read.
const ORDERED: &[Kind] = &[Kind::Number, Kind::Time, Kind::Duration];

impl Item {
    /// What `value` is, if a list function reads it; a float that is no
    /// number (`0.0 / 0.0`) is none.
    fn of(value: &Dynamic) -> Option<Self> {
        if let Some(number) = Num::of(value) {
            return (!number.is_nan()).then_some(Self::Number(number));
        }
        if let Some(time) = value.read_lock::<Time>() {
            return Some(Self::Time(*time));
        }
        value
            .read_lock::<Duration>()
            .map(|duration| Self::Duration(*duration))
    }

    const fn kind(self) -> Kind {
        match self {
            Self::Number(_) => Kind::Number,
            Self::Time(_) => Kind::Time,
            Self::Duration(_) => Kind::Duration,
        }
    }
}

/// The items of `values` of the kind of the first that is one of `kinds`,
/// in order; the others are skipped.
fn gather(values: &[Dynamic], kinds: &[Kind]) -> Vec<Item> {
    let mut first = None;
    values
        .iter()
        .filter_map(Item::of)
        .filter(|item| {
            let kind = item.kind();
            kinds.contains(&kind) && *first.get_or_insert(kind) == kind
        })
        .collect()
}

/// The numbers among `items`.
fn numbers(items: &[Item]) -> Vec<Num> {
    items
        .iter()
        .filter_map(|item| match item {
            Item::Number(number) => Some(*number),
            _ => None,
        })
        .collect()
}

/// The durations among `items`, in milliseconds.
fn durations(items: &[Item]) -> Vec<i64> {
    items
        .iter()
        .filter_map(|item| match item {
            Item::Duration(duration) => Some(duration.millis()),
            _ => None,
        })
        .collect()
}

/// A number, when it is a finite one; nothing otherwise.
fn finite(number: FLOAT) -> Dynamic {
    if number.is_finite() {
        Dynamic::from_float(number)
    } else {
        Dynamic::UNIT
    }
}

/// `count` items: `n` as a float.
#[allow(clippy::cast_precision_loss)]
const fn how_many(count: usize) -> FLOAT {
    count as FLOAT
}

/// What `each` gives for every item of `list`, in order (DR-0065).
fn mapped(context: &NativeCallContext<'_>, each: &FnPtr, list: Array) -> Outcome<Array> {
    list.into_iter()
        .map(|item| each.call_within_context::<Dynamic>(context, (item,)))
        .collect()
}

/// Adds `name` for a list, for a list that is not there (`none`), and for
/// either with a lambda, which `read` reads what it gives for each item of.
fn register_reader(engine: &mut Engine, name: &'static str, read: fn(&[Dynamic]) -> Dynamic) {
    engine.register_fn(name, move |list: Array| read(&list));
    engine.register_fn(name, move |(): ()| read(&[]));
    engine.register_fn(
        name,
        move |context: NativeCallContext<'_>, list: Array, each: FnPtr| -> Outcome<Dynamic> {
            Ok(read(&mapped(&context, &each, list)?))
        },
    );
    engine.register_fn(name, move |(): (), _: FnPtr| read(&[]));
}

/// Adds the list functions to `engine`. `min` and `max` of two numbers stay
/// the logic package's (and `either`'s for nothing).
pub(super) fn register(engine: &mut Engine) {
    register_reader(engine, "sum", sum);
    register_reader(engine, "avg", avg);
    register_reader(engine, "min", |values| extreme(values, false));
    register_reader(engine, "max", |values| extreme(values, true));
    register_reader(engine, "median", |values| quantile(values, 0.5));
    // FR-AUTO-103: p second, before the lambda.
    engine.register_fn(
        "percentile",
        |list: Array, p: Dynamic| -> Outcome<Dynamic> { percentile(&list, &p) },
    );
    engine.register_fn("percentile", |(): (), p: Dynamic| -> Outcome<Dynamic> {
        percentile(&[], &p)
    });
    engine.register_fn(
        "percentile",
        |context: NativeCallContext<'_>,
         list: Array,
         p: Dynamic,
         each: FnPtr|
         -> Outcome<Dynamic> { percentile(&mapped(&context, &each, list)?, &p) },
    );
    engine.register_fn(
        "percentile",
        |(): (), p: Dynamic, _: FnPtr| -> Outcome<Dynamic> { percentile(&[], &p) },
    );
}

/// FR-AUTO-103: the `p`-th percentile, `p` a number from 0 to 100 (beyond
/// that, the nearest end; nothing counting as 0); nothing for a `p` that
/// is no finite number.
fn percentile(values: &[Dynamic], p: &Dynamic) -> Outcome<Dynamic> {
    let p = if p.is_unit() {
        0.0
    } else {
        match Num::of(p) {
            Some(p) => p.float(),
            None => {
                return Err(
                    format!("‘percentile’ takes a number, not {}", super::times::kind(p)).into(),
                );
            }
        }
    };
    if !p.is_finite() {
        return Ok(Dynamic::UNIT);
    }
    Ok(quantile(values, p.clamp(0.0, 100.0) / 100.0))
}

/// FR-AUTO-103: the value `fraction` (0 to 1) of the way through the sorted
/// numbers or durations, between neighbours as a spreadsheet's
/// PERCENTILE.INC: a number, or a duration to the millisecond toward zero;
/// the median at one half; nothing for none.
fn quantile(values: &[Dynamic], fraction: FLOAT) -> Dynamic {
    let items = gather(values, AMOUNTS);
    let Some(last) = items.len().checked_sub(1) else {
        return Dynamic::UNIT;
    };
    let rank = fraction * how_many(last);
    // `rank` lies in 0..=last, so the conversions are exact.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let low = (rank.floor() as usize).min(last);
    let high = (low + 1).min(last);
    let step = rank - rank.floor();
    if let Some(Item::Duration(_)) = items.first() {
        let mut millis = durations(&items);
        millis.sort_unstable();
        let (low, high) = (
            millis.get(low).copied().unwrap_or_default(),
            millis.get(high).copied().unwrap_or_default(),
        );
        #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
        let between = ((i128::from(high) - i128::from(low)) as FLOAT * step).trunc() as i128;
        let millis = (i128::from(low) + between).clamp(i128::from(low), i128::from(high));
        return i64::try_from(millis).map_or(Dynamic::UNIT, |millis| {
            Dynamic::from(Duration::from_millis(millis))
        });
    }
    let mut numbers = numbers(&items);
    numbers.sort_by(|a, b| a.order(*b));
    let (Some(low), Some(high)) = (numbers.get(low), numbers.get(high)) else {
        return Dynamic::UNIT;
    };
    let (low, high) = (low.float(), high.float());
    if step == 0.0 {
        return finite(low);
    }
    let between = low + (high - low) * step;
    if between.is_finite() {
        return Dynamic::from_float(between);
    }
    finite(low * (1.0 - step) + high * step)
}

/// FR-AUTO-101: the numbers added up, a whole number when they all are
/// one, or the durations; 0 for none. A sum no whole number, number, or
/// duration holds is nothing (`FR-AUTO-102`).
fn sum(values: &[Dynamic]) -> Dynamic {
    let items = gather(values, AMOUNTS);
    if let Some(Item::Duration(_)) = items.first() {
        return durations(&items)
            .into_iter()
            .try_fold(0_i64, i64::checked_add)
            .map_or(Dynamic::UNIT, |millis| {
                Dynamic::from(Duration::from_millis(millis))
            });
    }
    let numbers = numbers(&items);
    if numbers.iter().any(|number| matches!(number, Num::Float(_))) {
        return finite(numbers.iter().map(|number| number.float()).sum());
    }
    numbers
        .iter()
        .try_fold(ZERO, |total, number| match number {
            Num::Int(int) => total.checked_add(*int),
            Num::Float(_) => None,
        })
        .map_or(Dynamic::UNIT, Dynamic::from_int)
}

/// FR-AUTO-101: the mean of the numbers, a number, or of the durations,
/// to the millisecond toward zero as a duration divided is; nothing for
/// none.
fn avg(values: &[Dynamic]) -> Dynamic {
    let items = gather(values, AMOUNTS);
    let count = items.len();
    if count == 0 {
        return Dynamic::UNIT;
    }
    if let Some(Item::Duration(_)) = items.first() {
        let total: i128 = durations(&items).into_iter().map(i128::from).sum();
        return mean_duration(total, count);
    }
    mean(&numbers(&items))
}

/// The mean of `numbers` (not empty): their sum divided by how many, or,
/// when the sum is too large for a number, each divided first.
fn mean(numbers: &[Num]) -> Dynamic {
    let count = how_many(numbers.len());
    let total: FLOAT = if numbers.iter().all(|number| matches!(number, Num::Int(_))) {
        // Whole numbers add up exactly first.
        #[allow(clippy::cast_precision_loss)]
        let whole = numbers
            .iter()
            .map(|number| match number {
                Num::Int(int) => i128::from(*int),
                Num::Float(_) => 0,
            })
            .sum::<i128>() as FLOAT;
        whole
    } else {
        numbers.iter().map(|number| number.float()).sum()
    };
    let mean = total / count;
    if mean.is_finite() {
        return Dynamic::from_float(mean);
    }
    finite(numbers.iter().map(|number| number.float() / count).sum())
}

/// `total` milliseconds over `count` (not 0) items, toward zero; always a
/// duration, as the mean lies between the items.
fn mean_duration(total: i128, count: usize) -> Dynamic {
    let count = i128::try_from(count).unwrap_or(i128::MAX);
    i64::try_from(total / count).map_or(Dynamic::UNIT, |millis| {
        Dynamic::from(Duration::from_millis(millis))
    })
}

/// FR-AUTO-101: the smallest (or, `largest`, the largest) number, time, or
/// duration, the first of equals; a number when any is one, else a whole
/// number; nothing for none.
fn extreme(values: &[Dynamic], largest: bool) -> Dynamic {
    let items = gather(values, ORDERED);
    let fraction = items
        .iter()
        .any(|item| matches!(item, Item::Number(Num::Float(_))));
    let wanted = if largest {
        std::cmp::Ordering::Greater
    } else {
        std::cmp::Ordering::Less
    };
    let best = items.into_iter().reduce(|best, item| {
        let order = match (item, best) {
            (Item::Number(a), Item::Number(b)) => a.order(b),
            (Item::Time(a), Item::Time(b)) => a.cmp(&b),
            (Item::Duration(a), Item::Duration(b)) => a.cmp(&b),
            // One kind only (`gather`).
            _ => std::cmp::Ordering::Equal,
        };
        if order == wanted { item } else { best }
    });
    match best {
        None => Dynamic::UNIT,
        Some(Item::Number(number)) if fraction => finite(number.float()),
        Some(Item::Number(Num::Int(int))) => Dynamic::from_int(int),
        Some(Item::Number(Num::Float(float))) => finite(float),
        Some(Item::Time(time)) => Dynamic::from(time),
        Some(Item::Duration(duration)) => Dynamic::from(duration),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::super::testing::value;

    // FR-AUTO-101: sum, avg, min, and max of a list's numbers, times, or
    // durations, and of what a lambda gives for each item; whole numbers
    // stay whole where every item is one; min and max of two numbers are
    // as they were.
    #[test]
    fn sums_means_and_extremes() {
        for (expression, expected) in [
            ("[1, 2, 3].sum()", json!(6)),
            ("sum([1, 2.5])", json!(3.5)),
            ("[time.hour, 30 * time.minute].sum().minutes()", json!(90.0)),
            ("[1, 2, 4].avg()", json!(7.0 / 3.0)),
            ("[2, 4].avg()", json!(3.0)),
            ("[1.5, 2.5].avg()", json!(2.0)),
            ("[time.hour, 2 * time.hour].avg().minutes()", json!(90.0)),
            (
                "[time.second, 2 * time.millisecond].avg().milliseconds()",
                json!(501),
            ),
            ("[3, 1, 2].min()", json!(1)),
            ("[3, 1, 2].max()", json!(3)),
            ("[3, 1.5].min()", json!(1.5)),
            ("[3, 1, 2.5].max()", json!(3.0)),
            ("[now, today].min()", json!("2026-12-03")),
            ("[today, now].max()", json!("2026-12-03T12:00:00Z")),
            ("[time.hour, time.minute].min().seconds()", json!(60.0)),
            ("[time.hour, time.minute].max().seconds()", json!(3600.0)),
            // By a lambda: what it gives, not the item.
            ("[1, 2, 3].sum(|x| x * 2)", json!(12)),
            ("[\"a\", \"bb\"].sum(|x| x.len())", json!(3)),
            ("[1, 2].sum(|x| x * 0.5)", json!(1.5)),
            ("[1, 2].avg(|x| x * time.hour).minutes()", json!(90.0)),
            (
                "[2, 1].min(|x| today.add(x * time.day))",
                json!("2026-12-04"),
            ),
            (
                "[2, 1].max(|x| today.add(x * time.day))",
                json!("2026-12-05"),
            ),
            ("[2, 1].max(|x| x * 1.5)", json!(3.0)),
            // The two-number forms.
            ("min(1, 2)", json!(1)),
            ("max(3, 2.5)", json!(3.0)),
            ("min((), 3)", json!(3)),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    // FR-AUTO-102: items of another kind than the list's first, and values
    // that are not there, are skipped; with none left, a sum is 0 and the
    // others nothing; a result no number holds is nothing, never a failure.
    #[test]
    fn items_of_another_kind_are_skipped() {
        for (expression, expected) in [
            ("[1, (), \"a\", 2].sum()", json!(3)),
            ("[(), 1.5, true].avg()", json!(1.5)),
            (
                "[\"a\", today, 5, now].max()",
                json!("2026-12-03T12:00:00Z"),
            ),
            ("[1, today, 2].max()", json!(2)),
            ("[1, time.hour, 2].sum()", json!(3)),
            ("[time.hour, 1, time.hour].sum().hours()", json!(2.0)),
            ("[0.0 / 0.0, 1.5, 2.5].max()", json!(2.5)),
            ("[[1], #{ a: 1 }, 4].min()", json!(4)),
            ("[].sum()", json!(0)),
            ("sum(())", json!(0)),
            ("[\"a\", ()].sum()", json!(0)),
            ("[].sum(|x| x)", json!(0)),
            ("sum((), |x| x)", json!(0)),
            ("[].avg()", Value::Null),
            ("avg(())", Value::Null),
            ("[\"a\"].avg()", Value::Null),
            ("[].min()", Value::Null),
            ("min(())", Value::Null),
            ("max((), |x| x)", Value::Null),
            ("[\"a\", \"b\"].max()", Value::Null),
            ("[1, 2].max(|x| ())", Value::Null),
            // Too large to hold.
            ("[9223372036854775807, 1].sum()", Value::Null),
            ("[-9223372036854775807, -2].sum()", Value::Null),
            ("[1e308, 1e308].sum()", Value::Null),
            ("[1e308, 1e308].avg()", json!(1e308)),
            (
                "[9223372036854775807, 9223372036854775807].avg()",
                json!(9.223_372_036_854_776e18),
            ),
            ("[1e308 * 10, 1].max()", Value::Null),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    // FR-AUTO-103: the median and a percentile of numbers (a number) or of
    // durations (a duration), directly and by a lambda with p second;
    // between neighbours as PERCENTILE.INC; p beyond 0–100 at the nearest
    // end, nothing for a p that is no finite number; items skipped and an
    // empty list as `FR-AUTO-102`.
    #[test]
    fn medians_and_percentiles() {
        for (expression, expected) in [
            ("[3, 1, 2].median()", json!(2.0)),
            ("[4, 1, 3, 2].median()", json!(2.5)),
            ("[1.5].median()", json!(1.5)),
            ("[1, \"a\", (), 3].median()", json!(2.0)),
            (
                "[time.hour, 3 * time.hour].median().minutes()",
                json!(120.0),
            ),
            (
                "[4 * time.hour, time.hour, 2 * time.hour].median().hours()",
                json!(2.0),
            ),
            ("[1, 2, 3, 4].median(|x| x * 10)", json!(25.0)),
            (
                "[9223372036854775807, 9223372036854775807].median()",
                json!(9.223_372_036_854_776e18),
            ),
            ("[1, 2, 3, 4, 5].percentile(50)", json!(3.0)),
            ("[5, 4, 3, 2, 1].percentile(25)", json!(2.0)),
            ("[1, 2, 3, 4].percentile(75)", json!(3.25)),
            ("[1, 2, 3, 4].percentile(25.0)", json!(1.75)),
            ("[1, 2, 3].percentile(0)", json!(1.0)),
            ("[1, 2, 3].percentile(100)", json!(3.0)),
            ("[1, 2, 3].percentile(150)", json!(3.0)),
            ("[1, 2, 3].percentile(-5)", json!(1.0)),
            ("[1, 2, 3].percentile(())", json!(1.0)),
            ("[7].percentile(90)", json!(7.0)),
            ("[1, 2, 3, 4].percentile(75, |x| x * 2)", json!(6.5)),
            (
                "[time.hour, 3 * time.hour].percentile(25).minutes()",
                json!(90.0),
            ),
            (
                "[time.millisecond * 0, time.millisecond].percentile(50).milliseconds()",
                json!(0),
            ),
            (
                "[1, 2].percentile(90, |x| x * time.hour).minutes()",
                json!(114.0),
            ),
            ("[1, 2, 3].percentile(1e308 * 10)", Value::Null),
            ("[1, 2, 3].percentile(0.0 / 0.0)", Value::Null),
            ("[].median()", Value::Null),
            ("median(())", Value::Null),
            ("[\"a\"].median(|x| x)", Value::Null),
            ("[].percentile(50)", Value::Null),
            ("percentile((), 50)", Value::Null),
            ("percentile((), 50, |x| x)", Value::Null),
            ("[1e308, 1e308 * 10].median()", Value::Null),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        assert!(super::super::testing::fails("[1, 2].percentile(\"a\")"));
    }
}
