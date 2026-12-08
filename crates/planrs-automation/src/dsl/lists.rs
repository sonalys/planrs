//! The list functions that read a list's numbers, times, or durations
//! (`FR-AUTO-101`–`FR-AUTO-103`): `sum`, `avg`, `min`, `max`, `median`, and
//! `percentile`, each over the list itself or over what a lambda gives for
//! each of its items.
//!
//! A list's kind is the kind of its first item that the function reads
//! (numbers, whole or not, are one kind); items of another kind, and values
//! that are not there, are skipped. A list that is not there reads as an
//! empty one.
//!
//! And those that shape a list (`FR-AUTO-105`, `FR-AUTO-106`): `sort`,
//! `sort_by`, `reverse`, `unique`, `take`, and `skip`, each giving a new
//! list of its items. Rhai's own `sort`, `sort_by`, and `reverse` change a
//! list in place; these, registered on the engine itself, shadow them.
//!
//! And those that make a new list or text of a list's items
//! (`FR-AUTO-139`–`FR-AUTO-141`): `append`, `append_all`, and `join`.
//! Rhai's own `append` adds a list's items in place; this one shadows it.

use std::any::TypeId;
use std::cmp::Ordering;
use std::collections::HashSet;

use rhai::{
    Array, Dynamic, Engine, EvalAltResult, FLOAT, FnPtr, INT, ImmutableString, NativeCallContext,
    Position,
};

use super::catalog::MAX_ITEMS;
use super::functions::text;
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

/// Charges going through `list` to the expression's and the run's
/// operations (FR-AUTO-074): native work is counted by the list's length.
fn charged(list: &Array) -> Outcome<()> {
    crate::engine::charge(list.len())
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
    engine.register_fn(name, move |list: Array| -> Outcome<Dynamic> {
        charged(&list)?;
        Ok(read(&list))
    });
    engine.register_fn(name, move |(): ()| read(&[]));
    engine.register_fn(
        name,
        move |context: NativeCallContext<'_>, list: Array, each: FnPtr| -> Outcome<Dynamic> {
            charged(&list)?;
            Ok(read(&mapped(&context, &each, list)?))
        },
    );
    engine.register_fn(name, move |(): (), _: FnPtr| read(&[]));
}

/// The hidden function a list's field/column projection rewrites to
/// (`FR-AUTO-227`): `#Table.#Amount` runs as `#Table.__column("v_col_...")`.
pub(super) const COLUMN: &str = "__column";

/// Adds the list functions to `engine`. `min` and `max` of two numbers stay
/// the logic package's (and `either`'s for nothing).
pub(super) fn register(engine: &mut Engine) {
    engine.register_fn(
        COLUMN,
        |list: Array, field: ImmutableString| -> Outcome<Array> {
            charged(&list)?;
            let key = field.as_str();
            Ok(list
                .into_iter()
                .map(|item| {
                    item.try_cast::<rhai::Map>()
                        .and_then(|mut map| map.remove(key))
                        .unwrap_or(Dynamic::UNIT)
                })
                .collect())
        },
    );
    engine.register_fn(COLUMN, |(): (), _: ImmutableString| Array::new());
    register_reader(engine, "sum", sum);
    // FR-AUTO-102: a run's `sum` the checker types as a duration or a
    // number is given the zero of its type last (`check::to_run`).
    engine.register_fn(
        "sum",
        |list: Array, zero: ImmutableString| -> Outcome<Dynamic> {
            charged(&list)?;
            Ok(sum_or(&list, &zero))
        },
    );
    engine.register_fn("sum", |(): (), zero: ImmutableString| sum_or(&[], &zero));
    engine.register_fn(
        "sum",
        |context: NativeCallContext<'_>,
         list: Array,
         each: FnPtr,
         zero: ImmutableString|
         -> Outcome<Dynamic> {
            charged(&list)?;
            Ok(sum_or(&mapped(&context, &each, list)?, &zero))
        },
    );
    engine.register_fn("sum", |(): (), _: FnPtr, zero: ImmutableString| {
        sum_or(&[], &zero)
    });
    register_reader(engine, "avg", avg);
    register_reader(engine, "min", |values| extreme(values, false));
    register_reader(engine, "max", |values| extreme(values, true));
    register_reader(engine, "median", |values| quantile(values, 50.0));
    register_shaping(engine);
    register_combining(engine);
    // FR-AUTO-103: p second, before the lambda.
    engine.register_fn(
        "percentile",
        |list: Array, p: Dynamic| -> Outcome<Dynamic> {
            charged(&list)?;
            percentile(&list, &p)
        },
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
         -> Outcome<Dynamic> {
            charged(&list)?;
            percentile(&mapped(&context, &each, list)?, &p)
        },
    );
    engine.register_fn(
        "percentile",
        |(): (), p: Dynamic, _: FnPtr| -> Outcome<Dynamic> { percentile(&[], &p) },
    );
}

/// Adds the functions that shape a list to `engine` (FR-AUTO-105).
fn register_shaping(engine: &mut Engine) {
    engine.register_fn("sort", |list: Array| -> Outcome<Array> {
        charged(&list)?;
        Ok(sorted(list.into_iter().map(|item| (Key::of(&item), item))))
    });
    engine.register_fn("sort", |(): ()| Array::new());
    // Rhai's own comparer form, which sorts in place, is not reachable.
    engine.register_fn("sort", |_: Array, _: FnPtr| -> Outcome<Array> {
        Err("‘sort’ takes only the list: write sort_by(|item| key) to sort by a key".into())
    });
    engine.register_fn(
        "sort_by",
        |context: NativeCallContext<'_>, list: Array, key: FnPtr| -> Outcome<Array> {
            charged(&list)?;
            let keyed = list
                .into_iter()
                .map(|item| {
                    let key = key.call_within_context::<Dynamic>(&context, (item.clone(),))?;
                    Ok((Key::of(&key), item))
                })
                .collect::<Outcome<Vec<_>>>()?;
            Ok(sorted(keyed.into_iter()))
        },
    );
    engine.register_fn("sort_by", |(): (), _: FnPtr| Array::new());
    engine.register_fn("reverse", |mut list: Array| -> Outcome<Array> {
        charged(&list)?;
        list.reverse();
        Ok(list)
    });
    engine.register_fn("reverse", |(): ()| Array::new());
    engine.register_fn("unique", |list: Array| -> Outcome<Array> {
        charged(&list)?;
        Ok(unique(list))
    });
    engine.register_fn("unique", |(): ()| Array::new());
    engine.register_fn("take", |list: Array, count: Dynamic| -> Outcome<Array> {
        charged(&list)?;
        let count = how_far("take", &count)?;
        Ok(list.into_iter().take(count).collect())
    });
    engine.register_fn("take", |(): (), count: Dynamic| -> Outcome<Array> {
        how_far("take", &count)?;
        Ok(Array::new())
    });
    engine.register_fn("skip", |list: Array, count: Dynamic| -> Outcome<Array> {
        charged(&list)?;
        let count = how_far("skip", &count)?;
        Ok(list.into_iter().skip(count).collect())
    });
    engine.register_fn("skip", |(): (), count: Dynamic| -> Outcome<Array> {
        how_far("skip", &count)?;
        Ok(Array::new())
    });
}

/// Adds the functions that make a new list or text of a list's items to
/// `engine` (FR-AUTO-139–FR-AUTO-141).
fn register_combining(engine: &mut Engine) {
    // FR-AUTO-139: one to four items after a list or nothing, each of any
    // type. Rhai's own `append(list, other)` adds the other's items in
    // place; one registered on the engine itself for those exact types
    // comes first, so a list given is one item here too.
    for count in 1..=MAX_ITEMS {
        for receiver in [TypeId::of::<Array>(), TypeId::of::<()>()] {
            let mut types = vec![receiver];
            types.extend(std::iter::repeat_n(TypeId::of::<Dynamic>(), count));
            engine.register_raw_fn("append", types, appended);
        }
    }
    engine.register_raw_fn(
        "append",
        [TypeId::of::<Array>(), TypeId::of::<Array>()],
        appended,
    );
    // FR-AUTO-140.
    engine.register_fn(
        "append_all",
        |mut list: Array, other: Array| -> Outcome<Array> {
            crate::engine::charge(list.len().saturating_add(other.len()))?;
            list.extend(other);
            Ok(list)
        },
    );
    engine.register_fn("append_all", |list: Array, (): ()| -> Outcome<Array> {
        charged(&list)?;
        Ok(list)
    });
    engine.register_fn("append_all", |(): (), other: Array| -> Outcome<Array> {
        charged(&other)?;
        Ok(other)
    });
    engine.register_fn("append_all", |(): (), (): ()| Array::new());
    for receiver in [TypeId::of::<Array>(), TypeId::of::<()>()] {
        engine.register_raw_fn(
            "append_all",
            [receiver, TypeId::of::<Dynamic>()],
            |_, args: &mut [&mut Dynamic]| -> Outcome<Array> {
                let other = args
                    .get(1)
                    .map_or_else(String::new, |other| super::times::kind(other));
                Err(format!("‘append_all’ takes a list, not {other}").into())
            },
        );
    }
    // FR-AUTO-141.
    engine.register_fn(
        "join",
        |list: Array, separator: Dynamic| -> Outcome<ImmutableString> {
            charged(&list)?;
            joined(&list, &separator)
        },
    );
    engine.register_fn("join", |(): (), _: Dynamic| ImmutableString::new());
}

/// FR-AUTO-139: a new list of the items of the first argument, a list or
/// nothing, then the others that are there, in order. The first may be the variable
/// itself, which is read, never changed.
fn appended(_: NativeCallContext<'_>, args: &mut [&mut Dynamic]) -> Outcome<Array> {
    let Some((list, items)) = args.split_first_mut() else {
        return Ok(Array::new());
    };
    let list = list.as_array_ref().ok();
    let length = list.as_ref().map_or(0, |list| list.len());
    // FR-AUTO-074: the items copied, and Rhai's lookups before it found
    // this function, one for each choice of arguments matched as any type
    // (`MAX_ITEMS`).
    let lookups = 1_usize << items.len().min(MAX_ITEMS);
    crate::engine::charge(length.saturating_add(items.len()).saturating_add(lookups))?;
    let mut appended = Array::with_capacity(length.saturating_add(items.len()));
    if let Some(list) = list {
        appended.extend(list.iter().cloned());
    }
    // FR-AUTO-147: an item that is not there adds nothing, as the Add to
    // list action stores none and `append_all(())` adds none.
    appended.extend(
        items
            .iter_mut()
            .map(|item| std::mem::take(&mut **item))
            .filter(|item| !item.is_unit()),
    );
    Ok(appended)
}

/// FR-AUTO-141: the items written as `text` writes them, `separator`
/// between each two; past the longest text an expression may build, the
/// engine's own error, before building more.
fn joined(list: &[Dynamic], separator: &Dynamic) -> Outcome<ImmutableString> {
    let separator = text(separator);
    let mut joined = String::new();
    for (index, item) in list.iter().enumerate() {
        if index > 0 {
            joined.push_str(&separator);
        }
        joined.push_str(&text(item));
        if joined.len() > crate::engine::MAX_STRING_BYTES {
            return Err(EvalAltResult::ErrorDataTooLarge(
                "Length of string".to_owned(),
                Position::NONE,
            )
            .into());
        }
    }
    Ok(joined.into())
}

/// How many items `take` or `skip` counts: a negative count, and nothing,
/// are 0.
fn how_far(name: &str, count: &Dynamic) -> Outcome<usize> {
    if count.is_unit() {
        return Ok(0);
    }
    count.as_int().map_or_else(
        |_| {
            Err(format!(
                "‘{name}’ takes a whole number, not {}",
                super::times::kind(count)
            )
            .into())
        },
        |count| Ok(usize::try_from(count.max(0)).unwrap_or(usize::MAX)),
    )
}

/// What `sort` orders an item by (FR-AUTO-106).
#[derive(Debug, Clone)]
enum Key {
    Number(Num),
    Text(ImmutableString),
    Time(Time),
    Duration(Duration),
    Boolean(bool),
}

impl Key {
    /// What `value` is ordered by, if it is of a kind that has an order; a
    /// float that is no number has none.
    fn of(value: &Dynamic) -> Option<Self> {
        if let Some(number) = Num::of(value) {
            return (!number.is_nan()).then_some(Self::Number(number));
        }
        if let Ok(text) = value.as_immutable_string_ref() {
            return Some(Self::Text(text.clone()));
        }
        // A character is one-character text.
        if let Ok(character) = value.as_char() {
            return Some(Self::Text(character.to_string().into()));
        }
        if let Ok(boolean) = value.as_bool() {
            return Some(Self::Boolean(boolean));
        }
        if let Some(time) = value.read_lock::<Time>() {
            return Some(Self::Time(*time));
        }
        value
            .read_lock::<Duration>()
            .map(|duration| Self::Duration(*duration))
    }

    /// Two keys of one kind in order: numbers by value, text by its
    /// characters' code points (UTF-8 bytes order as code points do),
    /// times, durations, false before true. A total order, as sorting
    /// needs.
    fn order(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Number(a), Self::Number(b)) => a.order(*b),
            (Self::Text(a), Self::Text(b)) => a.as_str().cmp(b.as_str()),
            (Self::Time(a), Self::Time(b)) => a.cmp(b),
            (Self::Duration(a), Self::Duration(b)) => a.cmp(b),
            (Self::Boolean(a), Self::Boolean(b)) => a.cmp(b),
            // One kind only (`sorted`).
            _ => Ordering::Equal,
        }
    }
}

/// FR-AUTO-106: the items whose key is of the kind of the first key that
/// has an order, stably in that order, then the others as they were.
fn sorted(keyed: impl Iterator<Item = (Option<Key>, Dynamic)>) -> Array {
    let mut kind = None;
    let mut ordered = Vec::new();
    let mut rest = Array::new();
    for (key, item) in keyed {
        match key {
            Some(key) => {
                let this = std::mem::discriminant(&key);
                if *kind.get_or_insert(this) == this {
                    ordered.push((key, item));
                } else {
                    rest.push(item);
                }
            }
            None => rest.push(item),
        }
    }
    ordered.sort_by(|(a, _), (b, _)| a.order(b));
    ordered
        .into_iter()
        .map(|(_, item)| item)
        .chain(rest)
        .collect()
}

/// What two items have the same of when `unique` takes them as one: of one
/// kind and equal (FR-AUTO-105).
#[derive(Debug, PartialEq, Eq, Hash)]
enum Same {
    Nothing,
    Boolean(bool),
    Whole(INT),
    /// A number with a fraction, by its bits.
    Fraction(u64),
    Text(ImmutableString),
    Time(Time),
    Duration(Duration),
    List(Vec<Self>),
    Object(Vec<(String, Self)>),
    /// Equal to nothing: a number that is no number, or a value of no kind
    /// above.
    Alone(usize),
}

impl Same {
    fn of(value: &Dynamic, alone: &mut usize) -> Self {
        if value.is_unit() {
            return Self::Nothing;
        }
        if let Ok(boolean) = value.as_bool() {
            return Self::Boolean(boolean);
        }
        if let Ok(int) = value.as_int() {
            return Self::Whole(int);
        }
        if let Ok(float) = value.as_float() {
            if (-super::numbers::WHOLE_LIMIT..super::numbers::WHOLE_LIMIT).contains(&float)
                && float.fract() == 0.0
            {
                // 1.0 is 1, and -0.0 is 0, as `==` has them.
                #[allow(clippy::cast_possible_truncation)]
                return Self::Whole(float as INT);
            }
            if !float.is_nan() {
                return Self::Fraction(float.to_bits());
            }
        } else if let Ok(text) = value.as_immutable_string_ref() {
            return Self::Text(text.clone());
        } else if let Ok(character) = value.as_char() {
            // A character is one-character text.
            return Self::Text(character.to_string().into());
        } else if let Some(time) = value.read_lock::<Time>() {
            return Self::Time(*time);
        } else if let Some(duration) = value.read_lock::<Duration>() {
            return Self::Duration(*duration);
        } else if let Ok(items) = value.as_array_ref() {
            return Self::List(items.iter().map(|item| Self::of(item, alone)).collect());
        } else if let Ok(entries) = value.as_map_ref() {
            // A map's keys are in order.
            return Self::Object(
                entries
                    .iter()
                    .map(|(name, value)| (name.to_string(), Self::of(value, alone)))
                    .collect(),
            );
        }
        *alone += 1;
        Self::Alone(*alone)
    }
}

/// FR-AUTO-105: the items with each value once, the first kept; hashed, so
/// in a time bounded by the list's size.
fn unique(list: Array) -> Array {
    let mut seen = HashSet::new();
    let mut alone = 0;
    list.into_iter()
        .filter(|item| seen.insert(Same::of(item, &mut alone)))
        .collect()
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
    Ok(quantile(values, p.clamp(0.0, 100.0)))
}

/// FR-AUTO-103: the value `p` percent (0 to 100) of the way through the
/// sorted numbers or durations, between neighbours as a spreadsheet's
/// PERCENTILE.INC: a number, or a duration to the millisecond toward zero;
/// the median at 50; nothing for none.
fn quantile(values: &[Dynamic], p: FLOAT) -> Dynamic {
    let items = gather(values, AMOUNTS);
    let Some(last) = items.len().checked_sub(1) else {
        return Dynamic::UNIT;
    };
    // Divided last, so a whole rank is exact: the 7th percentile of 101
    // values is the 8th, not a hair past it.
    let rank = p * how_many(last) / 100.0;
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
        #[allow(clippy::cast_precision_loss)]
        let between = (i128::from(high) - i128::from(low)) as FLOAT * step;
        #[allow(clippy::cast_possible_truncation)]
        let mut millis = i128::from(low) + between.trunc() as i128;
        // Toward zero, as a duration divided is: below zero, a part of a
        // millisecond rounds up.
        if millis < 0 && between.fract() > 0.0 {
            millis += 1;
        }
        let millis = millis.clamp(i128::from(low), i128::from(high));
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

/// FR-AUTO-102: [`sum`], or, with no number and no duration to add, the
/// zero `zero` names: no time for a duration, 0.0 for a number.
fn sum_or(values: &[Dynamic], zero: &str) -> Dynamic {
    if !gather(values, AMOUNTS).is_empty() {
        return sum(values);
    }
    match zero {
        super::check::DURATION_ZERO => Dynamic::from(Duration::from_millis(0)),
        super::check::NUMBER_ZERO => Dynamic::from_float(0.0),
        _ => Dynamic::from_int(ZERO),
    }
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
        Ordering::Greater
    } else {
        Ordering::Less
    };
    let best = items.into_iter().reduce(|best, item| {
        let order = match (item, best) {
            (Item::Number(a), Item::Number(b)) => a.order(b),
            (Item::Time(a), Item::Time(b)) => a.cmp(&b),
            (Item::Duration(a), Item::Duration(b)) => a.cmp(&b),
            // One kind only (`gather`).
            _ => Ordering::Equal,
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
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::time::{Duration, Instant};

    use rhai::Dynamic;
    use serde_json::{Value, json};

    use super::super::testing::{fails, run, value};
    use super::super::times::from_script;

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
        assert!(fails("[1, 2].percentile(\"a\")"));
    }

    // FR-AUTO-103: a whole rank is exact, so the 7th and 29th percentile
    // of 0 to 100 are 7 and 29; a duration between two milliseconds rounds
    // toward zero, below zero as above, as avg does.
    #[test]
    fn percentiles_are_exact_and_durations_round_toward_zero() {
        let hundred = format!(
            "[{}]",
            (0..=100)
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        );
        for (p, expected) in [(7, 7.0), (29, 29.0), (50, 50.0), (99, 99.0), (100, 100.0)] {
            assert_eq!(
                value(&format!("{hundred}.percentile({p})")),
                json!(expected),
                "{p}"
            );
        }
        for (expression, expected) in [
            (
                "[-3 * time.millisecond, -2 * time.millisecond].median().milliseconds()",
                json!(-2),
            ),
            (
                "[-3 * time.millisecond, -2 * time.millisecond].avg().milliseconds()",
                json!(-2),
            ),
            (
                "[2 * time.millisecond, 3 * time.millisecond].median().milliseconds()",
                json!(2),
            ),
            (
                "[-1 * time.millisecond, 0 * time.millisecond].median().milliseconds()",
                json!(0),
            ),
            (
                "[-4 * time.millisecond, -2 * time.millisecond].percentile(25).milliseconds()",
                json!(-3),
            ),
            (
                "[-4 * time.millisecond, -3 * time.millisecond].percentile(25).milliseconds()",
                json!(-3),
            ),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    // FR-AUTO-105, FR-AUTO-106: a character is one-character text to sort
    // and to `unique`.
    #[test]
    fn characters_are_text_to_sort_and_unique() {
        for (expression, expected) in [
            ("['b', \"a\", 'c'].sort()", json!(["a", "b", "c"])),
            ("[\"b\", 'a', 1].sort()", json!(["a", "b", 1])),
            ("['a', \"a\", 'b', \"b\"].unique()", json!(["a", "b"])),
            (
                "[2, 1].sort_by(|x| if x == 1 { 'z' } else { 'y' })",
                json!([2, 1]),
            ),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    // FR-AUTO-105: sort, sort_by, reverse, unique, take, and skip give a
    // new list of the list's items and change nothing; Rhai's own in-place
    // sort, sort_by, and reverse are not reachable by those names.
    #[test]
    fn lists_are_shaped_into_new_lists() {
        for (expression, expected) in [
            ("[3, 1, 2].sort()", json!([1, 2, 3])),
            ("[3, 1, 2].sort_by(|x| -x)", json!([3, 2, 1])),
            (
                "[\"bb\", \"a\", \"cc\", \"d\"].sort_by(|x| x.len())",
                json!(["a", "d", "bb", "cc"]),
            ),
            (
                "[#{ n: 2, l: \"b\" }, #{ n: 1, l: \"a\" }].sort_by(|t| t.n)",
                json!([{ "n": 1, "l": "a" }, { "n": 2, "l": "b" }]),
            ),
            ("[3, 1, 2].reverse()", json!([2, 1, 3])),
            ("[1, 2, 1, 3, 2].unique()", json!([1, 2, 3])),
            ("[1, 1.0, 2, 2.5, 2.5].unique()", json!([1, 2, 2.5])),
            ("[\"a\", \"A\", \"a\"].unique()", json!(["a", "A"])),
            ("[(), (), 1, \"1\"].unique()", json!([null, 1, "1"])),
            (
                "[#{ a: 1 }, #{ a: 1.0 }, #{ a: 2 }].unique()",
                json!([{ "a": 1 }, { "a": 2 }]),
            ),
            ("[[1], [1], [2]].unique()", json!([[1], [2]])),
            ("[today, today, now].unique().count()", json!(2)),
            ("[time.hour, 60 * time.minute].unique().count()", json!(1)),
            ("[0.0 / 0.0, 0.0 / 0.0].unique().count()", json!(2)),
            ("[1, 2, 3].take(2)", json!([1, 2])),
            ("[1, 2, 3].take(-1)", json!([])),
            ("[1, 2, 3].take(10)", json!([1, 2, 3])),
            ("[1, 2, 3].take(9223372036854775807)", json!([1, 2, 3])),
            ("[1, 2, 3].take(())", json!([])),
            ("[1, 2, 3].skip(1)", json!([2, 3])),
            ("[1, 2, 3].skip(-5)", json!([1, 2, 3])),
            ("[1, 2, 3].skip(10)", json!([])),
            ("[1, 2, 3].skip(())", json!([1, 2, 3])),
            ("take((), 2)", json!([])),
            ("skip((), 2)", json!([])),
            ("sort(())", json!([])),
            ("reverse(())", json!([])),
            ("unique(())", json!([])),
            ("sort_by((), |x| x)", json!([])),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        let tags = Dynamic::from_array(vec!["b".into(), "c".into(), "a".into()]);
        let given = run(
            "[tags.sort(), tags.reverse(), tags.sort_by(|t| t), tags.unique(), tags]",
            &[("tags", tags)],
        )
        .unwrap();
        assert_eq!(
            from_script(&given).unwrap(),
            json!([
                ["a", "b", "c"],
                ["a", "c", "b"],
                ["a", "b", "c"],
                ["b", "c", "a"],
                ["b", "c", "a"]
            ])
        );
        for expression in [
            "[3, 1, 2].sort(|a, b| a - b)",
            "[3, 1, 2].sort_by(|a, b| a - b)",
            "[1, 2].take(1.5)",
            "[1, 2].skip(\"a\")",
        ] {
            assert!(fails(expression), "{expression}");
        }
    }

    // FR-AUTO-139–FR-AUTO-141: append adds one to four items and
    // append_all a list's items, each to a new list, the lists read left as
    // they were; join gives one text; a list that is not there reads as an
    // empty one and a separator that is not there as empty text; past the
    // engine's sizes, its own error.
    #[test]
    fn lists_are_appended_and_joined() {
        for (expression, expected) in [
            ("[1, 2].append(3)", json!([1, 2, 3])),
            ("[\"a\"].append(\"b\", \"c\")", json!(["a", "b", "c"])),
            ("[].append(1, 2, 3, 4)", json!([1, 2, 3, 4])),
            // A list given is one item, never its items.
            ("[[1]].append([2])", json!([[1], [2]])),
            ("[1].append([2], [3])", json!([1, [2], [3]])),
            // FR-AUTO-147: an item that is not there adds nothing.
            ("[1].append(())", json!([1])),
            ("[1].append((), 2, ())", json!([1, 2])),
            ("().append(())", json!([])),
            ("().append(\"a\")", json!(["a"])),
            ("append((), [1], 2)", json!([[1], 2])),
            ("[1, 2].append_all([3, 4])", json!([1, 2, 3, 4])),
            ("[1].append_all([2.5])", json!([1, 2.5])),
            ("[1].append_all([])", json!([1])),
            ("[1].append_all(())", json!([1])),
            ("().append_all([1])", json!([1])),
            ("append_all((), ())", json!([])),
            ("[\"a\", \"b\", \"c\"].join(\", \")", json!("a, b, c")),
            ("[\"a\"].join(\"-\")", json!("a")),
            ("[].join(\", \")", json!("")),
            ("().join(\", \")", json!("")),
            ("[\"a\", \"b\"].join(())", json!("ab")),
            ("[\"a\", \"é\", \"😀\"].join(\"·\")", json!("a·é·😀")),
            // Items, and a separator, whose type is not known until a run
            // are written as `text` writes them.
            (
                "[1, (), true, 2.5, 'c', today].join(\"|\")",
                json!("1||true|2.5|c|2026-12-03"),
            ),
            ("[\"a\", \"b\"].join(1)", json!("a1b")),
            ("[1, 2].map(|x| text(x)).join(\"+\")", json!("1+2")),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        // A bound list (a constant, as a run binds every value) gets the
        // new list, not Rhai's in-place `append`, and is left as it was;
        // the engine's own two-list `append` wins over the array
        // package's, so a list given is one item.
        let tags = Dynamic::from_array(vec!["a".into(), "b".into()]);
        let given = run(
            "[tags.append(\"x\"), append(tags, \"y\", \"z\"), tags.append([\"w\"]), \
             tags.append_all([\"v\"]), tags.append_all(tags), tags.join(\",\"), tags]",
            &[("tags", tags)],
        )
        .unwrap();
        assert_eq!(
            from_script(&given).unwrap(),
            json!([
                ["a", "b", "x"],
                ["a", "b", "y", "z"],
                ["a", "b", ["w"]],
                ["a", "b", "v"],
                ["a", "b", "a", "b"],
                "a,b",
                ["a", "b"]
            ])
        );
        // A list read from a row is copied, never changed: the row keeps it.
        let row = Dynamic::from_map(rhai::Map::from([(
            "tags".into(),
            Dynamic::from_array(vec!["a".into()]),
        )]));
        let given = run(
            "[row.tags.append(\"x\"), row.tags.append_all([\"y\"]), row]",
            &[("row", row)],
        )
        .unwrap();
        assert_eq!(
            from_script(&given).unwrap(),
            json!([["a", "x"], ["a", "y"], { "tags": ["a"] }])
        );
        // Appended to inside a lambda that goes through it, which the
        // checker refuses (FR-AUTO-073): run anyway, it fails at once with
        // a data race, as any lambda reading its list does, never a panic
        // or a wait.
        let tags = Dynamic::from_array(vec!["a".into(), "b".into()]);
        let started = Instant::now();
        let failed = run(
            "[tags.map(|t| tags.append(t).count()), tags]",
            &[("tags", tags)],
        )
        .unwrap_err();
        assert!(failed.contains("Data race"), "{failed}");
        assert!(started.elapsed() < Duration::from_secs(1));
        for expression in [
            "[1].append()",
            "append()",
            "[].append(1, 2, 3, 4, 5)",
            "[1].append_all(2)",
            "().append_all(\"a\")",
            "[\"a\"].join()",
        ] {
            assert!(fails(expression), "{expression}");
        }
        let failed = run("[1].append_all(2)", &[]).unwrap_err();
        assert!(
            failed.contains("‘append_all’ takes a list, not a whole number"),
            "{failed}"
        );
        // Past the engine's 1,000 items, or 16 KiB of text: its own error.
        // A literal holds at most 999.
        let full = format!("[{}].append(0)", vec!["0"; 999].join(", "));
        assert_eq!(
            value(&format!("{full}.append_all([]).count()")),
            json!(1_000)
        );
        for expression in [
            format!("{full}.append(1)"),
            format!("{full}.append_all([1])"),
            format!("[1].append_all({full})"),
        ] {
            let failed = run(&expression, &[]).unwrap_err();
            assert!(failed.contains("Size of array"), "{failed}");
        }
        let half = "x".repeat(9_000);
        let failed = run(&format!("[\"{half}\", \"{half}\"].join(\"\")"), &[]).unwrap_err();
        assert!(failed.contains("Length of string"), "{failed}");
        assert_eq!(
            value(&format!("[\"{half}\"].join(\"-\").len()")),
            json!(9_000)
        );
    }

    // FR-AUTO-074, FR-AUTO-144: append is charged the list's length, its
    // items, and Rhai's 2^n lookups before it finds the call of n items;
    // append_all and join their lists' lengths.
    #[test]
    fn appending_is_charged_its_items_and_lookups() {
        use crate::engine::{MAX_OPERATIONS, operations_left};
        for (expression, charged) in [
            ("[].append(1)", 1 + 2),
            ("[].append(1, 2, 3, 4)", 4 + 16),
            ("[1, 2, 3].append(4, 5)", 3 + 2 + 4),
            ("().append((), ())", 2 + 4),
            ("[1, 2].append_all([3])", 3),
            ("[\"a\", \"b\"].join(\",\")", 2),
        ] {
            assert!(run(expression, &[]).is_ok(), "{expression}");
            assert_eq!(MAX_OPERATIONS - operations_left(), charged, "{expression}");
        }
    }

    // FR-AUTO-106: ascending and stable by the kind of the first item that
    // has an order: numbers whole and not together, text by code point,
    // times, durations, false before true; items of another kind, nothing,
    // and a number that is no number last, as they were.
    #[test]
    fn sorting_orders_one_kind_and_keeps_the_rest_last() {
        for (expression, expected) in [
            ("[2, 1.5, 3, -1].sort()", json!([-1, 1.5, 2, 3])),
            ("[2, 2.0, 1].sort()", json!([1, 2, 2.0])),
            (
                "[\"b\", \"a\", \"B\", \"é\", \"😀\", \"～\", \"z\"].sort()",
                json!(["B", "a", "b", "z", "é", "～", "😀"]),
            ),
            ("[true, false, true].sort()", json!([false, true, true])),
            (
                "[now, today].sort()",
                json!(["2026-12-03", "2026-12-03T12:00:00Z"]),
            ),
            (
                "[time.hour, time.minute].sort().map(|d| d.minutes())",
                json!([1.0, 60.0]),
            ),
            (
                "[3, \"a\", 1, (), true, 2.5].sort()",
                json!([1, 2.5, 3, "a", null, true]),
            ),
            ("[\"b\", 1, \"a\"].sort()", json!(["a", "b", 1])),
            ("[(), 2, 1].sort()", json!([1, 2, null])),
            (
                "[#{ a: 2 }, #{ a: 1 }].sort()",
                json!([{ "a": 2 }, { "a": 1 }]),
            ),
            (
                "[#{ k: \"x\" }, #{ k: 2 }, #{ k: 1 }, #{}].sort_by(|t| t.k)",
                json!([{ "k": "x" }, { "k": 2 }, { "k": 1 }, {}]),
            ),
            ("[2, 0.0 / 0.0, 1].sort().take(2)", json!([1, 2])),
            (
                "[9223372036854775807, 9.223372036854775e18].sort()",
                json!([9.223_372_036_854_775e18, 9_223_372_036_854_775_807_i64]),
            ),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    // NFR-AUTO-002, FR-AUTO-101–FR-AUTO-106, FR-AUTO-139–FR-AUTO-141:
    // every list and number
    // function, given extreme, mixed, missing, and wrong arguments (lambdas
    // among them) in a seeded random order, ends soon with a value or an
    // error, never a panic; nothing a member writes allocates by a number.
    #[test]
    fn random_arguments_never_panic_and_end() {
        const NAMES: &[&str] = &[
            "sum",
            "avg",
            "min",
            "max",
            "median",
            "percentile",
            "sort",
            "sort_by",
            "reverse",
            "unique",
            "take",
            "skip",
            "append",
            "append_all",
            "join",
            "floor",
            "ceil",
            "abs",
            "clamp",
            "round",
            "mod",
        ];
        const RECEIVERS: &[&str] = &[
            "[]",
            "()",
            "[1, 2.5, -3, 0]",
            "[9223372036854775807, 9223372036854775807, -9223372036854775807 - 1]",
            "[1e308, 1e308 * 10, -1e308, 0.0 / 0.0]",
            "[(), \"a\", today, time.hour, true, [1], #{ a: 1 }, 2]",
            "[today, now, time.date(1, 1, 1), time.unix(253402300799)]",
            "[time.hour * 2562047788015, -time.hour * 2562047788015, time.millisecond]",
            "[\"b\", \"é\", \"😀\", \"\", \"a\"]",
            "[[3, 1], [2], []]",
            "[#{ n: 2 }, #{ n: 1 }, #{}]",
            "7",
            "-7.5",
            "(-9223372036854775807 - 1)",
            "(1e308 * 10)",
            "(0.0 / 0.0)",
            "\"a\"",
        ];
        const ARGS: &[&str] = &[
            "()",
            "0",
            "-1",
            "2",
            "9223372036854775807",
            "-9223372036854775807 - 1",
            "1e18",
            "1e308",
            "1e308 * 10",
            "-(1e308 * 10)",
            "0.0 / 0.0",
            "0.5",
            "1000000000",
            "-1000000000",
            "\"a\"",
            "today",
            "time.hour",
            "[1]",
            "#{}",
            "true",
            "|x| x",
            "|x| x * 2",
            "|x| x * time.hour",
            "|x| ()",
            "|x| \"a\"",
            "|x| x.n",
            "|x| today",
            "|a, b| a",
        ];
        let mut state: u64 = 0x5eed_1234_abcd_0004;
        let mut below = |count: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            usize::try_from(state % count as u64).unwrap()
        };
        // A list as long as the engine lets a list literal be, of mixed kinds.
        let long = format!(
            "[{}]",
            (0..999)
                .map(|index| match index % 4 {
                    0 => format!("{}", 1_000 - index),
                    1 => format!("{index}.5"),
                    2 => format!("\"{}\"", index % 7),
                    _ => "()".to_owned(),
                })
                .collect::<Vec<_>>()
                .join(", ")
        );
        // The longest list sorts, by itself and by a key, and loses its
        // repeats.
        assert_eq!(value(&format!("{long}.sort().count()")), json!(999));
        assert_eq!(value(&format!("{long}.sort().first()")), json!(1.5));
        assert_eq!(value(&format!("{long}.sort().last()")), json!("4"));
        assert_eq!(value(&format!("{long}.sort_by(|x| x).count()")), json!(999));
        assert_eq!(value(&format!("{long}.unique().count()")), json!(508));
        assert_eq!(value(&format!("{long}.max()")), json!(1000.0));
        let mut receivers: Vec<&str> = RECEIVERS.to_vec();
        receivers.push(&long);
        for _ in 0..3_000 {
            let receiver = receivers[below(receivers.len())];
            let name = NAMES[below(NAMES.len())];
            let count = below(4);
            let args: Vec<&str> = (0..count).map(|_| ARGS[below(ARGS.len())]).collect();
            let expression = format!("{receiver}.{name}({})", args.join(", "));
            let started = Instant::now();
            let outcome = catch_unwind(AssertUnwindSafe(|| {
                run(&expression, &[]).map(|given| from_script(&given))
            }));
            assert!(outcome.is_ok(), "{expression} panicked");
            assert!(
                started.elapsed() < Duration::from_secs(2),
                "{expression} took {:?}",
                started.elapsed()
            );
        }
    }
}
