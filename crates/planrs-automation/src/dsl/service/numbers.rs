//! Numbers as the language reads them: a whole number or a number with a
//! fraction, compared exactly with each other, as the list functions
//! (`lists`) and the number helpers need.

use std::cmp::Ordering;

use rhai::{Dynamic, FLOAT, INT};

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

#[cfg(test)]
mod tests {
    use super::*;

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
