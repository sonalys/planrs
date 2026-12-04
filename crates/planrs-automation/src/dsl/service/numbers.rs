//! Numbers as the language reads them: a whole number or a number with a
//! fraction, compared exactly with each other, as the list functions
//! (`lists`) need; and the number helpers (`FR-AUTO-104`): `floor`,
//! `ceil`, `abs`, `clamp`, `round` to digits, and `mod`. A whole number
//! stays whole where the helper allows; a number that is not there counts
//! as 0; a result no whole number or finite number holds is nothing.

use std::cmp::Ordering;

use rhai::{Dynamic, Engine, EvalAltResult, FLOAT, INT};

type Outcome<T> = Result<T, Box<EvalAltResult>>;

const ZERO: INT = 0;
/// The most decimals `round` rounds to, and the most tens it rounds to.
const MAX_DIGITS: INT = 15;

/// 2^63: the first number past every whole number, as a float holds it
/// exactly.
pub(super) const WHOLE_LIMIT: FLOAT = 9_223_372_036_854_775_808.0;

/// A whole number or a number.
#[derive(Debug, Clone, Copy)]
pub(super) enum Num {
    Int(INT),
    Float(FLOAT),
}

impl Num {
    /// The number `value` holds, if it holds one.
    pub(super) fn of(value: &Dynamic) -> Option<Self> {
        if let Ok(int) = value.as_int() {
            return Some(Self::Int(int));
        }
        value.as_float().ok().map(Self::Float)
    }

    /// The number with a fraction nearest it.
    #[allow(clippy::cast_precision_loss)]
    pub(super) const fn float(self) -> FLOAT {
        match self {
            Self::Int(int) => int as FLOAT,
            Self::Float(float) => float,
        }
    }

    /// Whether it is no number at all (`0.0 / 0.0`).
    pub(super) const fn is_nan(self) -> bool {
        matches!(self, Self::Float(float) if float.is_nan())
    }

    /// The two compared exactly, a whole number with a number too; one that
    /// is no number comes after every other, so the order is total.
    pub(super) fn order(self, other: Self) -> Ordering {
        match (self, other) {
            (Self::Int(a), Self::Int(b)) => a.cmp(&b),
            (Self::Int(a), Self::Float(b)) => int_float(a, b),
            (Self::Float(a), Self::Int(b)) => int_float(b, a).reverse(),
            (Self::Float(a), Self::Float(b)) => a
                .partial_cmp(&b)
                .unwrap_or_else(|| a.is_nan().cmp(&b.is_nan())),
        }
    }
}

/// A whole number against a number, exactly: no whole number is rounded
/// to a float first.
fn int_float(int: INT, float: FLOAT) -> Ordering {
    if float.is_nan() || float >= WHOLE_LIMIT {
        return Ordering::Less;
    }
    if float < -WHOLE_LIMIT {
        return Ordering::Greater;
    }
    let whole = float.trunc();
    // In range, so the conversion is exact.
    #[allow(clippy::cast_possible_truncation)]
    let order = int.cmp(&(whole as INT));
    order.then_with(|| {
        // The same whole part: the fraction decides.
        if float > whole {
            Ordering::Less
        } else if float < whole {
            Ordering::Greater
        } else {
            Ordering::Equal
        }
    })
}

/// Adds the number helpers to `engine`. Rhai's own `floor` gives a float
/// and its `abs` fails for the smallest whole number: these, registered on
/// the engine itself, shadow them. `abs` of a duration or of nothing stays
/// the duration's (`times`), and `round` of a time or a duration by a step
/// too.
pub(super) fn register(engine: &mut Engine) {
    engine.register_fn("floor", |number: FLOAT| whole(number.floor()));
    engine.register_fn("floor", |number: INT| number);
    engine.register_fn("floor", |(): ()| ZERO);
    engine.register_fn("ceil", |number: FLOAT| whole(number.ceil()));
    engine.register_fn("ceil", |number: INT| number);
    engine.register_fn("ceil", |(): ()| ZERO);
    engine.register_fn("abs", |number: INT| {
        number
            .checked_abs()
            .map_or(Dynamic::UNIT, Dynamic::from_int)
    });
    engine.register_fn("abs", |number: FLOAT| number.abs());
    engine.register_fn(
        "clamp",
        |number: Dynamic, low: Dynamic, high: Dynamic| -> Outcome<Dynamic> {
            Ok(clamp(
                arg("clamp", &number)?,
                arg("clamp", &low)?,
                arg("clamp", &high)?,
            ))
        },
    );
    engine.register_fn(
        "mod",
        |number: Dynamic, divisor: Dynamic| -> Outcome<Dynamic> {
            Ok(modulo(arg("mod", &number)?, arg("mod", &divisor)?))
        },
    );
    engine.register_fn("round", |number: FLOAT, digits: INT| {
        round_to(number, digits)
    });
    #[allow(clippy::cast_precision_loss)]
    engine.register_fn("round", |number: INT, digits: INT| {
        round_to(number as FLOAT, digits)
    });
    engine.register_fn("round", |number: FLOAT, (): ()| round_to(number, 0));
    #[allow(clippy::cast_precision_loss)]
    engine.register_fn("round", |number: INT, (): ()| round_to(number as FLOAT, 0));
    engine.register_fn("round", |(): (), _: INT| Dynamic::from_float(0.0));
}

/// A number argument of `name`: nothing counts as 0.
fn arg(name: &str, value: &Dynamic) -> Outcome<Num> {
    if value.is_unit() {
        return Ok(Num::Int(ZERO));
    }
    Num::of(value)
        .ok_or_else(|| format!("‘{name}’ takes a number, not {}", super::times::kind(value)).into())
}

/// The whole number `number` is, already rounded; nothing when no whole
/// number holds it.
fn whole(number: FLOAT) -> Dynamic {
    if (-WHOLE_LIMIT..WHOLE_LIMIT).contains(&number) {
        // In range, so the conversion is exact.
        #[allow(clippy::cast_possible_truncation)]
        Dynamic::from_int(number as INT)
    } else {
        Dynamic::UNIT
    }
}

/// A number, when it is a finite one; nothing otherwise.
fn finite(number: FLOAT) -> Dynamic {
    if number.is_finite() {
        Dynamic::from_float(number)
    } else {
        Dynamic::UNIT
    }
}

/// `number` kept between `low` and `high`, in either order: a whole number
/// when all three are; nothing when one is no number.
fn clamp(number: Num, low: Num, high: Num) -> Dynamic {
    if let (Num::Int(number), Num::Int(low), Num::Int(high)) = (number, low, high) {
        return Dynamic::from_int(number.max(low.min(high)).min(low.max(high)));
    }
    let (number, low, high) = (number.float(), low.float(), high.float());
    if number.is_nan() || low.is_nan() || high.is_nan() {
        return Dynamic::UNIT;
    }
    finite(number.max(low.min(high)).min(low.max(high)))
}

/// What is left of `number` divided by `divisor`, with the divisor's sign
/// (`mod(-1, 7)` is 6): a whole number when both are; nothing for a divisor
/// of 0 or a result that is no finite number.
fn modulo(number: Num, divisor: Num) -> Dynamic {
    if let (Num::Int(number), Num::Int(divisor)) = (number, divisor) {
        if divisor == 0 {
            return Dynamic::UNIT;
        }
        // The smallest whole number by -1 leaves 0, which `wrapping_rem`
        // gives without overflowing.
        let rest = number.wrapping_rem(divisor);
        // Opposite signs and |rest| < |divisor|: no overflow.
        let rest = if rest != 0 && (rest < 0) != (divisor < 0) {
            rest + divisor
        } else {
            rest
        };
        return Dynamic::from_int(rest);
    }
    let (number, divisor) = (number.float(), divisor.float());
    if divisor == 0.0 {
        return Dynamic::UNIT;
    }
    let rest = number % divisor;
    finite(if rest != 0.0 && (rest < 0.0) != (divisor < 0.0) {
        rest + divisor
    } else {
        rest
    })
}

/// `number` rounded to `digits` decimals (negative: to tens, hundreds),
/// halves away from zero, on the decimals it is written with (2.675 to two
/// is 2.68, as a spreadsheet gives); `digits` is held to ±[`MAX_DIGITS`].
/// Nothing for a number that is no finite one.
fn round_to(number: FLOAT, digits: INT) -> Dynamic {
    rounded(number, digits.clamp(-MAX_DIGITS, MAX_DIGITS)).map_or(Dynamic::UNIT, finite)
}

fn rounded(number: FLOAT, digits: INT) -> Option<FLOAT> {
    if !number.is_finite() {
        return None;
    }
    // The shortest decimals that read back as the number: `1.005e0`.
    let written = format!("{:e}", number.abs());
    let (mantissa, exponent) = written.split_once('e')?;
    let exponent: INT = exponent.parse().ok()?;
    let figures: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let value: u64 = figures.parse().ok()?;
    let length = INT::try_from(figures.len()).ok()?;
    // The power of ten of the last figure, and how many figures go.
    let last = exponent - (length - 1);
    let dropped = -digits - last;
    if dropped <= 0 {
        return Some(if number == 0.0 { 0.0 } else { number });
    }
    let kept = if dropped > length {
        0
    } else {
        // At most 17 figures: the scale fits.
        let scale = 10_u64.checked_pow(u32::try_from(dropped).ok()?)?;
        let (kept, rest) = (value / scale, value % scale);
        if rest >= scale - rest { kept + 1 } else { kept }
    };
    if kept == 0 {
        return Some(0.0);
    }
    let magnitude: FLOAT = format!("{kept}e{}", -digits).parse().ok()?;
    Some(if number < 0.0 { -magnitude } else { magnitude })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::super::testing::value;
    use super::*;

    // FR-AUTO-104: floor, ceil, abs, clamp, round to digits, and mod; a
    // whole number stays whole where the helper allows; nothing counts as
    // 0; what no whole or finite number holds is nothing, never a failure;
    // Rhai's own floor and abs are shadowed, the duration's abs kept.
    #[test]
    fn number_helpers() {
        for (expression, expected) in [
            ("floor(2.7)", json!(2)),
            ("2.7.floor()", json!(2)),
            ("floor(-2.5)", json!(-3)),
            ("floor(7)", json!(7)),
            ("floor(())", json!(0)),
            ("floor(-9.223372036854775808e18)", json!(i64::MIN)),
            ("floor(1e300)", Value::Null),
            ("floor(9.223372036854775808e18)", Value::Null),
            ("floor(1e308 * 10)", Value::Null),
            ("floor(0.0 / 0.0)", Value::Null),
            ("ceil(2.1)", json!(3)),
            ("ceil(-2.5)", json!(-2)),
            ("ceil(7)", json!(7)),
            ("ceil(())", json!(0)),
            ("ceil(1e19)", Value::Null),
            ("abs(-3)", json!(3)),
            ("abs(-2.5)", json!(2.5)),
            ("abs(-9223372036854775807 - 1)", Value::Null),
            ("abs(-9223372036854775807)", json!(i64::MAX)),
            ("abs(())", Value::Null),
            ("abs(-time.hour).hours()", json!(1.0)),
            ("clamp(5, 0, 3)", json!(3)),
            ("clamp(5, 3, 0)", json!(3)),
            ("clamp(-1, 0, 3)", json!(0)),
            ("clamp(2, 0, 3)", json!(2)),
            ("clamp(2.5, 0, 3)", json!(2.5)),
            ("clamp(5, 0, 2.5)", json!(2.5)),
            ("clamp(5, 0.0, 3)", json!(3.0)),
            ("clamp((), 1, 5)", json!(1)),
            ("clamp(7, (), 5)", json!(5)),
            ("clamp(9223372036854775807, 0, 1)", json!(1)),
            ("clamp(1e308 * 10, 0, 5)", json!(5.0)),
            ("clamp(0.0 / 0.0, 0, 1)", Value::Null),
            ("round(1.23456, 2)", json!(1.23)),
            ("round(2.675, 2)", json!(2.68)),
            ("round(1.005, 2)", json!(1.01)),
            ("round(0.005, 2)", json!(0.01)),
            ("round(-2.5, 0)", json!(-3.0)),
            ("round(-0.4, 0)", json!(0.0)),
            ("round(1234.5, -2)", json!(1200.0)),
            ("round(1250, -2)", json!(1300.0)),
            ("round(-1250, -2)", json!(-1300.0)),
            ("round(0.1 + 0.2, 15)", json!(0.3)),
            ("round(7, 2)", json!(7.0)),
            ("round(2.5, ())", json!(3.0)),
            ("round((), 2)", json!(0.0)),
            ("round(1e300, 2)", json!(1e300)),
            ("round(1.23456, 1000000000)", json!(1.23456)),
            ("round(123.456, -1000000000)", json!(0.0)),
            ("round(1.25e16, -1000000000)", json!(1.3e16)),
            ("round(1e308 * 10, 2)", Value::Null),
            // The one-number round is as it was.
            ("round(2.5)", json!(3)),
            ("mod(-1, 7)", json!(6)),
            ("mod(1, -7)", json!(-6)),
            ("mod(7, 7)", json!(0)),
            ("mod(8, 3)", json!(2)),
            ("mod(-7.5, 2)", json!(0.5)),
            ("mod(7, 2.5)", json!(2.0)),
            ("mod(5, 0)", Value::Null),
            ("mod(5.5, 0.0)", Value::Null),
            ("mod(5, ())", Value::Null),
            ("mod((), 3)", json!(0)),
            ("mod(-9223372036854775807 - 1, -1)", json!(0)),
            ("mod(-9223372036854775807 - 1, 3)", json!(1)),
            ("mod(1e308 * 10, 3)", Value::Null),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        for expression in ["clamp(\"a\", 0, 1)", "mod(1, [1])"] {
            assert!(super::super::testing::fails(expression), "{expression}");
        }
    }

    #[test]
    fn numbers_compare_exactly() {
        let big = 9_007_199_254_740_993; // 2^53 + 1, no float holds it
        assert_eq!(
            Num::Int(big).order(Num::Float(9_007_199_254_740_992.0)),
            Ordering::Greater
        );
        assert_eq!(Num::Int(1).order(Num::Float(1.0)), Ordering::Equal);
        assert_eq!(Num::Int(0).order(Num::Float(-0.0)), Ordering::Equal);
        assert_eq!(Num::Int(1).order(Num::Float(1.5)), Ordering::Less);
        assert_eq!(Num::Int(-1).order(Num::Float(-1.5)), Ordering::Greater);
        assert_eq!(
            Num::Int(INT::MAX).order(Num::Float(WHOLE_LIMIT)),
            Ordering::Less
        );
        assert_eq!(
            Num::Int(INT::MIN).order(Num::Float(-WHOLE_LIMIT)),
            Ordering::Equal
        );
        assert_eq!(Num::Float(FLOAT::NAN).order(Num::Int(1)), Ordering::Greater);
        assert_eq!(
            Num::Float(FLOAT::NAN).order(Num::Float(FLOAT::NAN)),
            Ordering::Equal
        );
        assert_eq!(
            Num::Float(FLOAT::INFINITY).order(Num::Float(FLOAT::NAN)),
            Ordering::Less
        );
    }
}
