//! Times and durations as Go's `time` package has them (DR-0063).
//!
//! A [`Time`] is a moment in UTC, to the millisecond; a [`Duration`] a
//! length of time in milliseconds; [`Package`] is the value of the name
//! `time`, which holds the run's now. A date property is a time at
//! midnight. Everything is UTC, so there are no locations.
//!
//! Every function takes a value that is not there (`()`): one that gives
//! a boolean then gives false, any other nothing. Text where a time is taken
//! is read as one (`2026-12-04`, RFC 3339, `2026-12-04 09:30`); text that
//! does not read as a time counts as not there. Arithmetic is checked: what
//! overflows, or leaves the times chrono can write, is an error, as is a
//! division by zero; nothing panics.

use chrono::{
    DateTime, Datelike as _, NaiveDate, NaiveDateTime, NaiveTime, TimeDelta, Timelike as _,
};
use rhai::{Array, Dynamic, Engine, EvalAltResult, FLOAT, INT, ImmutableString, Map};
use serde_json::Value;

use crate::dsl::Type;

type Outcome<T> = Result<T, Box<EvalAltResult>>;

const SECOND: i64 = 1_000;
const MINUTE: i64 = 60 * SECOND;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
/// Go's zero time, 1 January of year 1, in milliseconds since 1970.
const ZERO_TIME: i64 = -62_135_596_800_000;
/// The longest layout `format` takes, in bytes: it bounds what it writes.
const MAX_LAYOUT_BYTES: usize = 128;

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const WEEKDAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];

/// A moment in UTC, to the millisecond; always one chrono holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(super) struct Time(DateTime<chrono::Utc>);

/// A length of time in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(super) struct Duration(i64);

/// The value of `time`, as Go's package, with the run's now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Package {
    now: Time,
}

/// A named function of a time's parts.
type Part = (&'static str, fn(Time) -> INT);
/// A named test of two times.
type Test = (&'static str, fn(Time, Time) -> bool);
/// An ordering operator and what it holds of an ordering.
type Order = (&'static str, fn(std::cmp::Ordering) -> bool);

fn fail<T>(message: impl Into<String>) -> Outcome<T> {
    Err(message.into().into())
}

impl Time {
    fn new(millis: i64) -> Option<Self> {
        DateTime::from_timestamp_millis(millis).map(Self)
    }

    fn checked(millis: Option<i64>) -> Outcome<Self> {
        millis
            .and_then(Self::new)
            .map_or_else(|| fail("the time is out of range"), Ok)
    }

    const fn millis(self) -> i64 {
        self.0.timestamp_millis()
    }

    const fn naive(self) -> NaiveDateTime {
        self.0.naive_utc()
    }

    fn midnight(self) -> Self {
        Self::new(self.millis().div_euclid(DAY) * DAY).unwrap_or(self)
    }

    fn add(self, duration: Duration) -> Outcome<Self> {
        Self::checked(self.millis().checked_add(duration.0))
    }

    fn sub(self, other: Self) -> Outcome<Duration> {
        Duration::checked(self.millis().checked_sub(other.millis()))
    }

    /// Go's `AddDate`: years and months move the month, days the day, and
    /// what overflows carries over (31 October plus a month is 1 December).
    fn add_date(self, years: INT, months: INT, days: INT) -> Outcome<Self> {
        let moved = (|| {
            let naive = self.naive();
            let month = i64::from(naive.month0()).checked_add(months)?;
            let year = i64::from(naive.year())
                .checked_add(years)?
                .checked_add(month.div_euclid(12))?;
            let first = NaiveDate::from_ymd_opt(
                i32::try_from(year).ok()?,
                u32::try_from(month.rem_euclid(12) + 1).ok()?,
                1,
            )?;
            let day = i64::from(naive.day0()).checked_add(days)?;
            let date = first.checked_add_signed(TimeDelta::try_days(day)?)?;
            Some(date.and_time(naive.time()).and_utc().timestamp_millis())
        })();
        Self::checked(moved)
    }

    /// Go's `Truncate` and `Round`: to a multiple of `step` since the zero
    /// time; a step of zero or less leaves the time.
    fn to_multiple(self, step: Duration, round: bool) -> Outcome<Self> {
        if step.0 <= 0 {
            return Ok(self);
        }
        let since = i128::from(self.millis()) - i128::from(ZERO_TIME);
        let step = i128::from(step.0);
        let rest = since.rem_euclid(step);
        let since = if round && rest >= step - rest {
            since - rest + step
        } else {
            since - rest
        };
        Self::checked(i64::try_from(since + i128::from(ZERO_TIME)).ok())
    }

    /// `2026-12-04` at midnight, else RFC 3339 (`2026-12-04T09:30:00Z`,
    /// with milliseconds when there are any).
    fn written(self) -> String {
        let naive = self.naive();
        let date = format!(
            "{:04}-{:02}-{:02}",
            naive.year(),
            naive.month(),
            naive.day()
        );
        if naive.time() == NaiveTime::MIN {
            return date;
        }
        let millis = self.millis().rem_euclid(SECOND);
        let fraction = if millis == 0 {
            String::new()
        } else {
            format!(".{millis:03}")
        };
        format!(
            "{date}T{:02}:{:02}:{:02}{fraction}Z",
            naive.hour(),
            naive.minute(),
            naive.second()
        )
    }
}

impl Duration {
    /// A duration of `millis` milliseconds.
    pub(super) const fn from_millis(millis: i64) -> Self {
        Self(millis)
    }

    /// The duration in milliseconds.
    pub(super) const fn millis(self) -> i64 {
        self.0
    }

    fn checked(millis: Option<i64>) -> Outcome<Self> {
        millis.map_or_else(
            || fail("the duration is out of range"),
            |millis| Ok(Self(millis)),
        )
    }

    #[allow(clippy::cast_precision_loss)]
    fn in_units(self, unit: i64) -> FLOAT {
        self.0 as FLOAT / unit as FLOAT
    }

    /// Go's `Duration.Truncate`: toward zero to a multiple of `step`.
    const fn truncate(self, step: Self) -> Self {
        if step.0 <= 0 {
            return self;
        }
        Self(self.0 - self.0 % step.0)
    }

    /// Go's `Duration.Round`: to the nearest multiple of `step`, halves
    /// away from zero, the longest duration when that overflows.
    fn round(self, step: Self) -> Self {
        if step.0 <= 0 {
            return self;
        }
        let rest = (self.0 % step.0).abs();
        // Less than half a step, as Go's `lessThanHalf`, without overflow.
        if rest < step.0 - rest {
            return Self(if self.0 < 0 {
                self.0 + rest
            } else {
                self.0 - rest
            });
        }
        let away = step.0 - rest;
        if self.0 < 0 {
            Self(self.0.checked_sub(away).unwrap_or(i64::MIN))
        } else {
            Self(self.0.checked_add(away).unwrap_or(i64::MAX))
        }
    }

    /// Go's `Duration.String`: `1h30m0s`, `1.5s`, `250ms`, `0s`.
    fn written(self) -> String {
        if self.0 == 0 {
            return "0s".to_owned();
        }
        let sign = if self.0 < 0 { "-" } else { "" };
        let millis = self.0.unsigned_abs();
        if millis < 1_000 {
            return format!("{sign}{millis}ms");
        }
        let seconds = millis / 1_000;
        let fraction = millis % 1_000;
        let second = if fraction == 0 {
            (seconds % 60).to_string()
        } else {
            let fraction = format!("{fraction:03}");
            format!("{}.{}", seconds % 60, fraction.trim_end_matches('0'))
        };
        let (hours, minutes) = (seconds / 3_600, seconds / 60 % 60);
        if hours > 0 {
            format!("{sign}{hours}h{minutes}m{second}s")
        } else if minutes > 0 {
            format!("{sign}{minutes}m{second}s")
        } else {
            format!("{sign}{second}s")
        }
    }
}

/// A time written `2026-12-04`, in RFC 3339, or `2026-12-04 09:30`.
pub(super) fn parse_time(text: &str) -> Option<Time> {
    if let Some(date) = parse_date(text) {
        return Time::new(date.and_time(NaiveTime::MIN).and_utc().timestamp_millis());
    }
    if let Ok(moment) = DateTime::parse_from_rfc3339(text) {
        return Time::new(moment.timestamp_millis());
    }
    let (date, clock) = text.split_once(' ')?;
    let date = parse_date(date)?;
    let bytes = clock.as_bytes();
    let shaped = bytes.len() == 5
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            2 => *byte == b':',
            _ => byte.is_ascii_digit(),
        });
    if !shaped {
        return None;
    }
    let clock = NaiveTime::from_hms_opt(
        clock.get(0..2)?.parse().ok()?,
        clock.get(3..5)?.parse().ok()?,
        0,
    )?;
    Time::new(date.and_time(clock).and_utc().timestamp_millis())
}

/// A date written `YYYY-MM-DD`, and only that.
fn parse_date(text: &str) -> Option<NaiveDate> {
    let bytes = text.as_bytes();
    let shaped = bytes.len() == 10
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            4 | 7 => *byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    if !shaped {
        return None;
    }
    NaiveDate::from_ymd_opt(
        text.get(0..4)?.parse().ok()?,
        text.get(5..7)?.parse().ok()?,
        text.get(8..10)?.parse().ok()?,
    )
}

/// Go's `ParseDuration`: a sign, then numbers with units (`ns`, `us`, `µs`,
/// `ms`, `s`, `m`, `h`), as `1h30m` or `-1.5s`; within Go's range, to the
/// millisecond (toward zero).
pub(super) fn parse_duration(text: &str) -> Option<Duration> {
    let mut rest = text.as_bytes();
    let negative = rest.first() == Some(&b'-');
    if matches!(rest.first(), Some(b'-' | b'+')) {
        rest = rest.get(1..)?;
    }
    if rest == b"0" {
        return Some(Duration(0));
    }
    if rest.is_empty() {
        return None;
    }
    let mut nanos: i128 = 0;
    while !rest.is_empty() {
        let digits = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
        let mut whole: i128 = 0;
        for byte in rest.get(..digits)? {
            whole = whole
                .checked_mul(10)?
                .checked_add(i128::from(byte - b'0'))?;
        }
        rest = rest.get(digits..)?;
        let (mut fraction, mut scale, mut fraction_digits) = (0_i128, 1_i128, 0);
        if rest.first() == Some(&b'.') {
            rest = rest.get(1..)?;
            fraction_digits = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
            for byte in rest.get(..fraction_digits)? {
                // Digits past nanoseconds change nothing.
                if scale < 1_000_000_000_000_000_000 {
                    fraction = fraction * 10 + i128::from(byte - b'0');
                    scale *= 10;
                }
            }
            rest = rest.get(fraction_digits..)?;
        }
        if digits == 0 && fraction_digits == 0 {
            return None;
        }
        let unit = rest
            .iter()
            .take_while(|byte| **byte != b'.' && !byte.is_ascii_digit())
            .count();
        let per: i128 = match rest.get(..unit)? {
            b"ns" => 1,
            b"us" | b"\xc2\xb5s" | b"\xce\xbcs" => 1_000,
            b"ms" => 1_000_000,
            b"s" => 1_000_000_000,
            b"m" => 60_000_000_000,
            b"h" => 3_600_000_000_000,
            _ => return None,
        };
        rest = rest.get(unit..)?;
        nanos = nanos
            .checked_add(whole.checked_mul(per)?)?
            .checked_add(fraction * per / scale)?;
        if nanos > i128::from(i64::MAX) {
            return None;
        }
    }
    let millis = i64::try_from(nanos / 1_000_000).ok()?;
    Some(Duration(if negative { -millis } else { millis }))
}

/// One piece of a Go layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Chunk {
    LongMonth,
    Month,
    NumMonth,
    ZeroMonth,
    LongWeekday,
    Weekday,
    Day,
    UnderDay,
    ZeroDay,
    UnderYearDay,
    ZeroYearDay,
    Hour,
    Hour12,
    ZeroHour12,
    Minute,
    ZeroMinute,
    Second,
    ZeroSecond,
    LongYear,
    Year,
    Pm,
    LowerPm,
    Zone,
    /// `Z07:00` and its kinds: `Z` for UTC.
    IsoZone,
    /// `-07:00` and its kinds, written for UTC.
    NumZone(&'static str),
    /// `.000` (zeros kept) or `.999` (trailing zeros dropped), with its
    /// separator and digit count.
    Fraction(u8, bool, usize),
}

/// The layout chunk `rest` starts with and its length in bytes, longest
/// first, as Go's `nextStdChunk` reads them.
fn chunk(rest: &[u8]) -> Option<(Chunk, usize)> {
    let starts = |prefix: &[u8]| rest.starts_with(prefix);
    Some(match rest.first()? {
        b'J' if starts(b"January") => (Chunk::LongMonth, 7),
        b'J' if starts(b"Jan") => (Chunk::Month, 3),
        b'M' if starts(b"Monday") => (Chunk::LongWeekday, 6),
        b'M' if starts(b"Mon") => (Chunk::Weekday, 3),
        b'M' if starts(b"MST") => (Chunk::Zone, 3),
        b'0' if starts(b"002") => (Chunk::ZeroYearDay, 3),
        b'0' => match rest.get(1)? {
            b'1' => (Chunk::ZeroMonth, 2),
            b'2' => (Chunk::ZeroDay, 2),
            b'3' => (Chunk::ZeroHour12, 2),
            b'4' => (Chunk::ZeroMinute, 2),
            b'5' => (Chunk::ZeroSecond, 2),
            b'6' => (Chunk::Year, 2),
            _ => return None,
        },
        b'1' if starts(b"15") => (Chunk::Hour, 2),
        b'1' => (Chunk::NumMonth, 1),
        b'2' if starts(b"2006") => (Chunk::LongYear, 4),
        b'2' => (Chunk::Day, 1),
        // `_2006` is `_` and the year.
        b'_' if starts(b"_2006") => return None,
        b'_' if starts(b"_2") => (Chunk::UnderDay, 2),
        b'_' if starts(b"__2") => (Chunk::UnderYearDay, 3),
        b'3' => (Chunk::Hour12, 1),
        b'4' => (Chunk::Minute, 1),
        b'5' => (Chunk::Second, 1),
        b'P' if starts(b"PM") => (Chunk::Pm, 2),
        b'p' if starts(b"pm") => (Chunk::LowerPm, 2),
        b'-' if starts(b"-070000") => (Chunk::NumZone("+000000"), 7),
        b'-' if starts(b"-07:00:00") => (Chunk::NumZone("+00:00:00"), 9),
        b'-' if starts(b"-0700") => (Chunk::NumZone("+0000"), 5),
        b'-' if starts(b"-07:00") => (Chunk::NumZone("+00:00"), 6),
        b'-' if starts(b"-07") => (Chunk::NumZone("+00"), 3),
        b'Z' if starts(b"Z070000") => (Chunk::IsoZone, 7),
        b'Z' if starts(b"Z07:00:00") => (Chunk::IsoZone, 9),
        b'Z' if starts(b"Z0700") => (Chunk::IsoZone, 5),
        b'Z' if starts(b"Z07:00") => (Chunk::IsoZone, 6),
        b'Z' if starts(b"Z07") => (Chunk::IsoZone, 3),
        separator @ (b'.' | b',') => {
            let digit = *rest.get(1)?;
            if digit != b'0' && digit != b'9' {
                return None;
            }
            let count = rest
                .iter()
                .skip(1)
                .take_while(|byte| **byte == digit)
                .count();
            // Only a run of digits that ends there is a fraction.
            if rest.get(count + 1).is_some_and(u8::is_ascii_digit) {
                return None;
            }
            (Chunk::Fraction(*separator, digit == b'9', count), count + 1)
        }
        _ => return None,
    })
}

/// `time` written with Go's reference layout (`2006-01-02 15:04:05`).
fn format(time: Time, layout: &str) -> Outcome<String> {
    if layout.len() > MAX_LAYOUT_BYTES {
        return fail(format!("a layout holds at most {MAX_LAYOUT_BYTES} bytes"));
    }
    let naive = time.naive();
    let hour12 = match naive.hour() % 12 {
        0 => 12,
        hour => hour,
    };
    let month = MONTHS
        .get(naive.month0() as usize)
        .copied()
        .unwrap_or_default();
    let weekday = WEEKDAYS
        .get(naive.weekday().num_days_from_sunday() as usize)
        .copied()
        .unwrap_or_default();
    let mut written = String::new();
    let mut index = 0;
    while let Some(rest) = layout.get(index..) {
        let Some(next) = rest.chars().next() else {
            break;
        };
        let Some((chunk, length)) = chunk(rest.as_bytes()) else {
            written.push(next);
            index += next.len_utf8();
            continue;
        };
        index += length;
        let piece = match chunk {
            Chunk::LongMonth => month.to_owned(),
            Chunk::Month => month.get(..3).unwrap_or(month).to_owned(),
            Chunk::NumMonth => naive.month().to_string(),
            Chunk::ZeroMonth => format!("{:02}", naive.month()),
            Chunk::LongWeekday => weekday.to_owned(),
            Chunk::Weekday => weekday.get(..3).unwrap_or(weekday).to_owned(),
            Chunk::Day => naive.day().to_string(),
            Chunk::UnderDay => format!("{:>2}", naive.day()),
            Chunk::ZeroDay => format!("{:02}", naive.day()),
            Chunk::UnderYearDay => format!("{:>3}", naive.ordinal()),
            Chunk::ZeroYearDay => format!("{:03}", naive.ordinal()),
            Chunk::Hour => format!("{:02}", naive.hour()),
            Chunk::Hour12 => hour12.to_string(),
            Chunk::ZeroHour12 => format!("{hour12:02}"),
            Chunk::Minute => naive.minute().to_string(),
            Chunk::ZeroMinute => format!("{:02}", naive.minute()),
            Chunk::Second => naive.second().to_string(),
            Chunk::ZeroSecond => format!("{:02}", naive.second()),
            Chunk::LongYear => format!("{:04}", naive.year()),
            Chunk::Year => format!("{:02}", naive.year().rem_euclid(100)),
            Chunk::Pm => (if naive.hour() < 12 { "AM" } else { "PM" }).to_owned(),
            Chunk::LowerPm => (if naive.hour() < 12 { "am" } else { "pm" }).to_owned(),
            Chunk::Zone => "UTC".to_owned(),
            Chunk::IsoZone => "Z".to_owned(),
            Chunk::NumZone(zone) => zone.to_owned(),
            Chunk::Fraction(separator, trim, digits) => {
                let nanos = format!("{:03}000000", time.millis().rem_euclid(SECOND));
                let digits = nanos.get(..digits.min(9)).unwrap_or_default();
                let digits = if trim {
                    digits.trim_end_matches('0')
                } else {
                    digits
                };
                if digits.is_empty() {
                    String::new()
                } else {
                    format!("{}{digits}", char::from(separator))
                }
            }
        };
        written.push_str(&piece);
    }
    Ok(written)
}

/// How a value reads in a message.
pub(super) fn kind(value: &Dynamic) -> String {
    if value.is::<Time>() {
        return "a time".to_owned();
    }
    if value.is::<Duration>() {
        return "a duration".to_owned();
    }
    if value.is::<Package>() {
        return "the time package".to_owned();
    }
    match value.type_name() {
        "()" => "nothing".to_owned(),
        "i64" => "a whole number".to_owned(),
        "f64" => "a number".to_owned(),
        "bool" => "a boolean".to_owned(),
        "string" => "text".to_owned(),
        "array" => "[]anything".to_owned(),
        "map" => "an object".to_owned(),
        other => other.to_owned(),
    }
}

fn wrong<T>(name: &str, takes: &str, value: &Dynamic) -> Outcome<T> {
    fail(format!("‘{name}’ takes {takes}, not {}", kind(value)))
}

/// A time argument: a time, or text that reads as one; `None` for one
/// that is not there or does not read.
fn time_arg(name: &str, value: &Dynamic) -> Outcome<Option<Time>> {
    if value.is_unit() {
        return Ok(None);
    }
    if let Some(time) = value.read_lock::<Time>() {
        return Ok(Some(*time));
    }
    if let Ok(text) = value.as_immutable_string_ref() {
        return Ok(parse_time(&text));
    }
    wrong(name, "a time", value)
}

fn duration_arg(name: &str, value: &Dynamic) -> Outcome<Option<Duration>> {
    if value.is_unit() {
        return Ok(None);
    }
    if let Some(duration) = value.read_lock::<Duration>() {
        return Ok(Some(*duration));
    }
    wrong(name, "a duration", value)
}

fn int_arg(name: &str, value: &Dynamic) -> Outcome<Option<INT>> {
    if value.is_unit() {
        return Ok(None);
    }
    value.as_int().map_or_else(
        |_| wrong(name, "a whole number", value),
        |int| Ok(Some(int)),
    )
}

fn text_arg(name: &str, value: &Dynamic) -> Outcome<Option<ImmutableString>> {
    if value.is_unit() {
        return Ok(None);
    }
    value.as_immutable_string_ref().map_or_else(
        |_| wrong(name, "text", value),
        |text| Ok(Some(text.clone())),
    )
}

fn some<T: Clone + Send + Sync + 'static>(value: Option<T>) -> Dynamic {
    value.map_or(Dynamic::UNIT, Dynamic::from)
}

/// Adds times, durations, and the `time` package to `engine`.
pub(super) fn register(engine: &mut Engine) {
    engine.register_type_with_name::<Time>("time");
    engine.register_type_with_name::<Duration>("duration");
    engine.register_type_with_name::<Package>("time package");
    for name in ["to_string", "to_debug"] {
        engine.register_fn(name, |time: Time| ImmutableString::from(time.written()));
        engine.register_fn(name, |duration: Duration| {
            ImmutableString::from(duration.written())
        });
        engine.register_fn(name, |_: Package| ImmutableString::from("time"));
    }
    register_package(engine);
    register_times(engine);
    register_durations(engine);
    register_operators(engine);
}

fn register_package(engine: &mut Engine) {
    for (name, millis) in [
        ("millisecond", 1),
        ("second", SECOND),
        ("minute", MINUTE),
        ("hour", HOUR),
        ("day", DAY),
        ("week", 7 * DAY),
    ] {
        engine.register_get(name, move |_: &mut Package| Duration(millis));
        engine.register_fn(name, move |_: Package| Duration(millis));
    }
    engine.register_get("now", |package: &mut Package| package.now);
    engine.register_fn("now", |package: Package| package.now);
    engine.register_get("today", |package: &mut Package| package.now.midnight());
    engine.register_fn("today", |package: Package| package.now.midnight());
    engine.register_fn(
        "since",
        |package: Package, time: Dynamic| -> Outcome<Dynamic> {
            match time_arg("time.since", &time)? {
                Some(time) => Ok(Dynamic::from(package.now.sub(time)?)),
                None => Ok(Dynamic::UNIT),
            }
        },
    );
    // Go's `Until`; `until` is a word Rhai keeps for its loops.
    engine.register_fn(
        "till",
        |package: Package, time: Dynamic| -> Outcome<Dynamic> {
            match time_arg("time.till", &time)? {
                Some(time) => Ok(Dynamic::from(time.sub(package.now)?)),
                None => Ok(Dynamic::UNIT),
            }
        },
    );
    engine.register_fn(
        "date",
        |_: Package, year: Dynamic, month: Dynamic, day: Dynamic| -> Outcome<Dynamic> {
            date_of_parts(
                "time.date",
                [
                    &year,
                    &month,
                    &day,
                    &Dynamic::from(0_i64),
                    &Dynamic::from(0_i64),
                ],
            )
        },
    );
    engine.register_fn(
        "date",
        |_: Package,
         year: Dynamic,
         month: Dynamic,
         day: Dynamic,
         hour: Dynamic,
         minute: Dynamic|
         -> Outcome<Dynamic> {
            date_of_parts("time.date", [&year, &month, &day, &hour, &minute])
        },
    );
    engine.register_fn("parse", |_: Package, text: Dynamic| -> Outcome<Dynamic> {
        Ok(some(
            text_arg("time.parse", &text)?.and_then(|text| parse_time(&text)),
        ))
    });
    engine.register_fn("unix", |_: Package, seconds: Dynamic| -> Outcome<Dynamic> {
        Ok(some(
            int_arg("time.unix", &seconds)?
                .and_then(|seconds| seconds.checked_mul(SECOND))
                .and_then(Time::new),
        ))
    });
    engine.register_fn(
        "duration",
        |_: Package, text: Dynamic| -> Outcome<Dynamic> {
            Ok(some(
                text_arg("time.duration", &text)?.and_then(|text| parse_duration(&text)),
            ))
        },
    );
}

/// `time.date`: a time of a year, month, day, hour, and minute; nothing
/// when there is no such day or time.
fn date_of_parts(name: &str, parts: [&Dynamic; 5]) -> Outcome<Dynamic> {
    let mut numbers = [0_i64; 5];
    for (number, part) in numbers.iter_mut().zip(parts) {
        match int_arg(name, part)? {
            Some(value) => *number = value,
            None => return Ok(Dynamic::UNIT),
        }
    }
    let [year, month, day, hour, minute] = numbers;
    let time = (|| {
        let date = NaiveDate::from_ymd_opt(
            i32::try_from(year).ok()?,
            u32::try_from(month).ok()?,
            u32::try_from(day).ok()?,
        )?;
        let clock =
            NaiveTime::from_hms_opt(u32::try_from(hour).ok()?, u32::try_from(minute).ok()?, 0)?;
        Time::new(date.and_time(clock).and_utc().timestamp_millis())
    })();
    Ok(some(time))
}

fn register_times(engine: &mut Engine) {
    let parts: [Part; 10] = [
        ("year", |time| INT::from(time.naive().year())),
        ("month", |time| INT::from(time.naive().month())),
        ("day", |time| INT::from(time.naive().day())),
        ("weekday", |time| {
            INT::from(time.naive().weekday().num_days_from_sunday())
        }),
        ("year_day", |time| INT::from(time.naive().ordinal())),
        ("hour", |time| INT::from(time.naive().hour())),
        ("minute", |time| INT::from(time.naive().minute())),
        ("second", |time| INT::from(time.naive().second())),
        ("unix", |time| time.millis().div_euclid(SECOND)),
        ("unix_milli", Time::millis),
    ];
    for (name, part) in parts {
        engine.register_fn(name, move |time: Dynamic| -> Outcome<Dynamic> {
            Ok(some(time_arg(name, &time)?.map(part)))
        });
    }
    engine.register_fn("is_zero", |time: Dynamic| -> Outcome<bool> {
        Ok(time_arg("is_zero", &time)?.is_some_and(|time| time.millis() == ZERO_TIME))
    });
    let tests: [Test; 3] = [
        ("before", |time, other| time < other),
        ("after", |time, other| time > other),
        ("equal", |time, other| time == other),
    ];
    for (name, test) in tests {
        engine.register_fn(
            name,
            move |time: Dynamic, other: Dynamic| -> Outcome<bool> {
                Ok(match (time_arg(name, &time)?, time_arg(name, &other)?) {
                    (Some(time), Some(other)) => test(time, other),
                    _ => false,
                })
            },
        );
    }
    engine.register_fn(
        "add",
        |time: Dynamic, duration: Dynamic| -> Outcome<Dynamic> {
            match (time_arg("add", &time)?, duration_arg("add", &duration)?) {
                (Some(time), Some(duration)) => Ok(Dynamic::from(time.add(duration)?)),
                _ => Ok(Dynamic::UNIT),
            }
        },
    );
    engine.register_fn("sub", |time: Dynamic, other: Dynamic| -> Outcome<Dynamic> {
        match (time_arg("sub", &time)?, time_arg("sub", &other)?) {
            (Some(time), Some(other)) => Ok(Dynamic::from(time.sub(other)?)),
            _ => Ok(Dynamic::UNIT),
        }
    });
    engine.register_fn(
        "add_date",
        |time: Dynamic, years: Dynamic, months: Dynamic, days: Dynamic| -> Outcome<Dynamic> {
            let time = time_arg("add_date", &time)?;
            let years = int_arg("add_date", &years)?;
            let months = int_arg("add_date", &months)?;
            let days = int_arg("add_date", &days)?;
            match (time, years, months, days) {
                (Some(time), Some(years), Some(months), Some(days)) => {
                    Ok(Dynamic::from(time.add_date(years, months, days)?))
                }
                _ => Ok(Dynamic::UNIT),
            }
        },
    );
    engine.register_fn(
        "format",
        |time: Dynamic, layout: Dynamic| -> Outcome<Dynamic> {
            match (time_arg("format", &time)?, text_arg("format", &layout)?) {
                (Some(time), Some(layout)) => Ok(Dynamic::from(format(time, &layout)?)),
                _ => Ok(Dynamic::UNIT),
            }
        },
    );
    // `truncate` and `round` take a time or a duration.
    for (name, round) in [("truncate", false), ("round", true)] {
        engine.register_fn(
            name,
            move |value: Dynamic, step: Dynamic| -> Outcome<Dynamic> {
                if let Some(duration) = value.read_lock::<Duration>().map(|duration| *duration) {
                    return Ok(some(duration_arg(name, &step)?.map(|step| {
                        if round {
                            duration.round(step)
                        } else {
                            duration.truncate(step)
                        }
                    })));
                }
                match (time_arg(name, &value)?, duration_arg(name, &step)?) {
                    (Some(time), Some(step)) => Ok(Dynamic::from(time.to_multiple(step, round)?)),
                    _ => Ok(Dynamic::UNIT),
                }
            },
        );
    }
}

fn register_durations(engine: &mut Engine) {
    for (name, unit) in [("hours", HOUR), ("minutes", MINUTE), ("seconds", SECOND)] {
        engine.register_fn(name, move |duration: Dynamic| -> Outcome<Dynamic> {
            Ok(some(
                duration_arg(name, &duration)?.map(|duration| duration.in_units(unit)),
            ))
        });
    }
    engine.register_fn("milliseconds", |duration: Dynamic| -> Outcome<Dynamic> {
        Ok(some(
            duration_arg("milliseconds", &duration)?.map(|duration| duration.0),
        ))
    });
    // Rhai's own `abs` takes numbers; this takes the rest.
    engine.register_fn("abs", |duration: Dynamic| -> Outcome<Dynamic> {
        Ok(some(duration_arg("abs", &duration)?.map(|duration| {
            Duration(duration.0.checked_abs().unwrap_or(i64::MAX))
        })))
    });
}

#[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
fn scaled(duration: Duration, factor: FLOAT) -> Outcome<Duration> {
    let millis = (duration.0 as FLOAT * factor).trunc();
    if millis.is_finite() && millis.abs() < 9.2e18 {
        Ok(Duration(millis as i64))
    } else {
        fail("the duration is out of range")
    }
}

fn divided(duration: Duration, divisor: INT) -> Outcome<Duration> {
    if divisor == 0 {
        return fail("division by zero");
    }
    Duration::checked(duration.0.checked_div(divisor))
}

#[allow(clippy::too_many_lines)]
fn register_operators(engine: &mut Engine) {
    engine.register_fn("+", |time: Time, duration: Duration| time.add(duration));
    engine.register_fn("+", |duration: Duration, time: Time| time.add(duration));
    engine.register_fn("+", |a: Duration, b: Duration| {
        Duration::checked(a.0.checked_add(b.0))
    });
    // Text that reads as a time moves as one; other text is followed by the
    // duration written out, as Rhai joins text and a value.
    engine.register_fn(
        "+",
        |text: ImmutableString, duration: Duration| -> Outcome<Dynamic> {
            match parse_time(&text) {
                Some(time) => Ok(Dynamic::from(time.add(duration)?)),
                None => Ok(Dynamic::from(format!("{text}{}", duration.written()))),
            }
        },
    );
    engine.register_fn(
        "+",
        |duration: Duration, text: ImmutableString| -> Outcome<Dynamic> {
            match parse_time(&text) {
                Some(time) => Ok(Dynamic::from(time.add(duration)?)),
                None => Ok(Dynamic::from(format!("{}{text}", duration.written()))),
            }
        },
    );
    engine.register_fn("-", |time: Time, duration: Duration| {
        Time::checked(time.millis().checked_sub(duration.0))
    });
    engine.register_fn("-", |time: Time, other: Time| time.sub(other));
    engine.register_fn("-", |a: Duration, b: Duration| {
        Duration::checked(a.0.checked_sub(b.0))
    });
    engine.register_fn(
        "-",
        |time: Time, text: ImmutableString| -> Outcome<Dynamic> {
            match parse_time(&text) {
                Some(other) => Ok(Dynamic::from(time.sub(other)?)),
                None => Ok(Dynamic::UNIT),
            }
        },
    );
    engine.register_fn(
        "-",
        |text: ImmutableString, time: Time| -> Outcome<Dynamic> {
            match parse_time(&text) {
                Some(other) => Ok(Dynamic::from(other.sub(time)?)),
                None => Ok(Dynamic::UNIT),
            }
        },
    );
    engine.register_fn(
        "-",
        |text: ImmutableString, duration: Duration| -> Outcome<Dynamic> {
            match parse_time(&text) {
                Some(time) => Ok(Dynamic::from(Time::checked(
                    time.millis().checked_sub(duration.0),
                )?)),
                None => Ok(Dynamic::UNIT),
            }
        },
    );
    engine.register_fn("-", |duration: Duration| {
        Duration::checked(duration.0.checked_neg())
    });
    engine.register_fn("*", |duration: Duration, times: INT| {
        Duration::checked(duration.0.checked_mul(times))
    });
    engine.register_fn("*", |times: INT, duration: Duration| {
        Duration::checked(duration.0.checked_mul(times))
    });
    engine.register_fn("*", |duration: Duration, times: FLOAT| {
        scaled(duration, times)
    });
    engine.register_fn("*", |times: FLOAT, duration: Duration| {
        scaled(duration, times)
    });
    engine.register_fn("/", divided);
    engine.register_fn("/", |duration: Duration, divisor: FLOAT| {
        if divisor == 0.0 {
            return fail("division by zero");
        }
        scaled(duration, 1.0 / divisor)
    });
    engine.register_fn(
        "/",
        |duration: Duration, other: Duration| -> Outcome<FLOAT> {
            if other.0 == 0 {
                return fail("division by zero");
            }
            Ok(duration.in_units(other.0))
        },
    );
    // A time or a duration next to a value that is not there gives nothing.
    for operator in ["+", "-", "*", "/"] {
        engine.register_fn(operator, |_: Time, (): ()| Dynamic::UNIT);
        engine.register_fn(operator, |(): (), _: Time| Dynamic::UNIT);
        engine.register_fn(operator, |_: Duration, (): ()| Dynamic::UNIT);
        engine.register_fn(operator, |(): (), _: Duration| Dynamic::UNIT);
    }
    let orders: [Order; 6] = [
        ("<", std::cmp::Ordering::is_lt),
        ("<=", std::cmp::Ordering::is_le),
        (">", std::cmp::Ordering::is_gt),
        (">=", std::cmp::Ordering::is_ge),
        ("==", std::cmp::Ordering::is_eq),
        ("!=", std::cmp::Ordering::is_ne),
    ];
    for (operator, holds) in orders {
        // Text that does not read as a time is in no order with a time,
        // and not equal to it.
        let unreadable = operator == "!=";
        engine.register_fn(operator, move |a: Time, b: Time| holds(a.cmp(&b)));
        engine.register_fn(operator, move |a: Duration, b: Duration| holds(a.cmp(&b)));
        engine.register_fn(operator, move |a: Time, b: ImmutableString| {
            parse_time(&b).map_or(unreadable, |b| holds(a.cmp(&b)))
        });
        engine.register_fn(operator, move |a: ImmutableString, b: Time| {
            parse_time(&a).map_or(unreadable, |a| holds(a.cmp(&b)))
        });
    }
}

/// A time, as a script holds it; nothing for a moment chrono cannot hold.
pub fn time_value(millis: i64) -> Dynamic {
    some(Time::new(millis))
}

/// The value of the name `time`: Go's `time` package, whose `now()` is
/// `now_millis`.
pub fn time_package(now_millis: i64) -> Dynamic {
    some(Time::new(now_millis).map(|now| Package { now }))
}

/// A stored value as a script reads it, by its type: text that reads as a
/// time becomes one where a time is the type (in an object's fields and a
/// list of dates too); everything else as JSON reads.
pub fn to_script(value: &Value, ty: &Type) -> Result<Dynamic, String> {
    match (value, ty) {
        (Value::String(text), Type::Time) => {
            if let Some(time) = parse_time(text) {
                return Ok(Dynamic::from(time));
            }
        }
        (Value::Object(entries), Type::Record { fields }) => {
            let mut map = Map::new();
            for (name, value) in entries {
                let ty = fields.get(name).unwrap_or(&Type::Any);
                map.insert(name.as_str().into(), to_script(value, ty)?);
            }
            return Ok(Dynamic::from_map(map));
        }
        // Each item as its type: dates as times, an object's fields as
        // theirs (DR-0065).
        (Value::Array(items), Type::List { item: Some(item) }) => {
            let items = items
                .iter()
                .map(|value| to_script(value, item))
                .collect::<Result<Array, _>>()?;
            return Ok(Dynamic::from_array(items));
        }
        _ => {}
    }
    rhai::serde::to_dynamic(value).map_err(|error| error.to_string())
}

/// What a script gave, as it is stored: a time as its text (`2026-12-04`
/// at midnight, else RFC 3339), through lists and objects; a duration, a
/// number that is not finite, and the `time` package cannot be stored.
pub fn from_script(value: &Dynamic) -> Result<Value, String> {
    if value.is_unit() {
        return Ok(Value::Null);
    }
    if let Some(time) = value.read_lock::<Time>() {
        return Ok(Value::String(time.written()));
    }
    if value.is::<Duration>() {
        return Err(
            "a duration cannot be stored: write its .hours(), .minutes(), or .seconds()".into(),
        );
    }
    if value.is::<Package>() {
        return Err("the time package cannot be stored".into());
    }
    if let Ok(float) = value.as_float()
        && !float.is_finite()
    {
        return Err("is not a finite number".into());
    }
    if let Ok(items) = value.as_array_ref() {
        return items
            .iter()
            .map(from_script)
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array);
    }
    if let Ok(entries) = value.as_map_ref() {
        return entries
            .iter()
            .map(|(name, value)| Ok((name.to_string(), from_script(value)?)))
            .collect::<Result<serde_json::Map<_, _>, String>>()
            .map(Value::Object);
    }
    rhai::serde::from_dynamic(value).map_err(|error| error.to_string())
}

/// What a script holds as a plugin is given it (DR-0072, DR-0073), for a
/// parameter of type `ty`: a time as milliseconds since the Unix epoch
/// (text where a time is taken, if it reads as one), a place as its `lat`
/// and `lng`, lists and objects item by item and field by field; nothing
/// as `null`. A duration, the `time` package, and a number that is not
/// finite are given to no plugin.
pub(crate) fn to_plugin(value: &Dynamic, ty: &Type) -> Result<Value, String> {
    if value.is_unit() {
        return Ok(Value::Null);
    }
    if let Some(time) = value.read_lock::<Time>() {
        return Ok(Value::from(time.millis()));
    }
    if *ty == Type::Time
        && let Some(text) = value.read_lock::<ImmutableString>()
        && let Some(time) = parse_time(&text)
    {
        return Ok(Value::from(time.millis()));
    }
    if value.is::<Duration>() {
        return Err(
            "a duration is given to no plugin: write its .hours(), .minutes(), or .seconds()"
                .into(),
        );
    }
    if value.is::<Package>() {
        return Err("the time package is given to no plugin".into());
    }
    if let Ok(items) = value.as_array_ref() {
        let item = match ty {
            Type::List { item: Some(item) } => item,
            _ => &Type::Any,
        };
        return items
            .iter()
            .map(|value| to_plugin(value, item))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array);
    }
    if let Ok(entries) = value.as_map_ref() {
        let fields = match ty {
            Type::Record { fields } => Some(fields),
            _ => None,
        };
        return entries
            .iter()
            // A place is its `lat` and `lng`, as a place property holds it.
            .filter(|(name, _)| *ty != Type::Coordinates || matches!(name.as_str(), "lat" | "lng"))
            .map(|(name, value)| {
                let ty = fields
                    .and_then(|fields| fields.get(name.as_str()))
                    .unwrap_or(&Type::Any);
                Ok((name.to_string(), to_plugin(value, ty)?))
            })
            .collect::<Result<serde_json::Map<_, _>, String>>()
            .map(Value::Object);
    }
    from_script(value)
}

/// A plugin's answer as a script reads it (DR-0072, DR-0073), typed `ty`:
/// a time from milliseconds since the Unix epoch (or text that reads as
/// one), objects and lists field by field and item by item, anything else
/// as JSON reads; refused when it holds more than an expression may build.
pub(crate) fn from_plugin(value: &Value, ty: &Type) -> Result<Dynamic, String> {
    within_limits(value, 0)?;
    Ok(answered(value, ty))
}

/// Whether `value` holds no more than an expression may build: text, lists,
/// and objects within the engine's limits, nested no deeper than an
/// expression.
fn within_limits(value: &Value, depth: usize) -> Result<(), String> {
    use crate::engine::{MAX_ARRAY_LENGTH, MAX_EXPRESSION_DEPTH, MAX_MAP_KEYS, MAX_STRING_BYTES};
    if depth > MAX_EXPRESSION_DEPTH {
        return Err(format!("is nested more than {MAX_EXPRESSION_DEPTH} deep"));
    }
    match value {
        Value::String(text) if text.len() > MAX_STRING_BYTES => {
            Err(format!("holds text of more than {MAX_STRING_BYTES} bytes"))
        }
        Value::Array(items) if items.len() > MAX_ARRAY_LENGTH => Err(format!(
            "holds a list of more than {MAX_ARRAY_LENGTH} items"
        )),
        Value::Array(items) => items
            .iter()
            .try_for_each(|item| within_limits(item, depth + 1)),
        Value::Object(entries) if entries.len() > MAX_MAP_KEYS => Err(format!(
            "holds an object of more than {MAX_MAP_KEYS} fields"
        )),
        Value::Object(entries) => entries.iter().try_for_each(|(key, entry)| {
            if key.len() > MAX_STRING_BYTES {
                return Err(format!(
                    "holds a field's name of more than {MAX_STRING_BYTES} bytes"
                ));
            }
            within_limits(entry, depth + 1)
        }),
        _ => Ok(()),
    }
}

/// [`from_plugin`] once `value` is known to be within the limits.
fn answered(value: &Value, ty: &Type) -> Dynamic {
    match (value, ty) {
        (Value::Null, _) => Dynamic::UNIT,
        (Value::Number(number), Type::Time) => number.as_i64().map_or(Dynamic::UNIT, time_value),
        (Value::String(text), Type::Time) => parse_time(text).map_or(Dynamic::UNIT, Dynamic::from),
        (Value::Object(entries), _) => {
            let fields = match ty {
                Type::Record { fields } => Some(fields),
                _ => None,
            };
            let mut map = Map::new();
            for (name, entry) in entries {
                let ty = fields
                    .and_then(|fields| fields.get(name))
                    .unwrap_or(&Type::Any);
                map.insert(name.as_str().into(), answered(entry, ty));
            }
            Dynamic::from_map(map)
        }
        (Value::Array(items), _) => {
            let item = match ty {
                Type::List { item: Some(item) } => item,
                _ => &Type::Any,
            };
            Dynamic::from_array(items.iter().map(|value| answered(value, item)).collect())
        }
        (Value::Bool(yes), _) => Dynamic::from_bool(*yes),
        (Value::Number(number), _) => match number.as_i64() {
            Some(whole) if *ty != Type::Float => Dynamic::from_int(whole),
            _ => number.as_f64().map_or(Dynamic::UNIT, Dynamic::from_float),
        },
        (Value::String(text), _) => Dynamic::from(text.clone()),
    }
}

/// A time or a duration written out, for `text`.
pub(super) fn written(value: &Dynamic) -> Option<String> {
    if let Some(time) = value.read_lock::<Time>() {
        return Some(time.written());
    }
    value
        .read_lock::<Duration>()
        .map(|duration| duration.written())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::json;

    use super::super::testing::{MIDNIGHT, NOON, fails, run, value};
    use super::*;

    fn time(text: &str) -> Time {
        parse_time(text).unwrap()
    }

    #[test]
    fn times_are_written_as_dates_at_midnight_else_rfc_3339() {
        assert_eq!(time("2026-12-03").written(), "2026-12-03");
        assert_eq!(
            time("2026-12-03T09:30:00Z").written(),
            "2026-12-03T09:30:00Z"
        );
        assert_eq!(
            time("2026-12-03T09:30:00.5+01:00").written(),
            "2026-12-03T08:30:00.500Z"
        );
        assert_eq!(time("2026-12-03 09:30").written(), "2026-12-03T09:30:00Z");
        for unreadable in ["2026-12-3", "2026-02-30", "2026-12-03 9:30", "soon", ""] {
            assert_eq!(parse_time(unreadable), None, "{unreadable}");
        }
    }

    #[test]
    fn durations_are_written_and_read_as_go_does() {
        for (millis, written) in [
            (0, "0s"),
            (250, "250ms"),
            (1_500, "1.5s"),
            (61_500, "1m1.5s"),
            (90 * MINUTE, "1h30m0s"),
            (36 * HOUR, "36h0m0s"),
            (-90 * MINUTE, "-1h30m0s"),
            (i64::MIN, "-2562047788015h12m55.808s"),
        ] {
            assert_eq!(Duration(millis).written(), written, "{millis}");
        }
        for (text, millis) in [
            ("1h30m", 90 * MINUTE),
            ("45s", 45 * SECOND),
            ("1.5h", 90 * MINUTE),
            ("-1.5s", -1_500),
            ("+2m", 2 * MINUTE),
            ("0", 0),
            ("300ms", 300),
            (".5s", 500),
            ("1.s", SECOND),
            ("1500us", 1),
            ("1µs", 0),
            ("1μs", 0),
            ("2h45m30.5s", 2 * HOUR + 45 * MINUTE + 30_500),
        ] {
            assert_eq!(parse_duration(text), Some(Duration(millis)), "{text}");
        }
        for unreadable in [
            "",
            "1",
            "h",
            "1x",
            "1h-2m",
            "--1s",
            ".s",
            "9999999999h",
            "1e3s",
        ] {
            assert_eq!(parse_duration(unreadable), None, "{unreadable}");
        }
    }

    #[test]
    fn every_layout_token_is_written() {
        // Thursday 3 December 2026, 09:05:07.123 UTC: day 337 of the year.
        let morning = time("2026-12-03T09:05:07.123Z");
        for (layout, written) in [
            ("2006-01-02 15:04:05", "2026-12-03 09:05:07"),
            ("Jan 2, 2006", "Dec 3, 2026"),
            ("Mon Monday January", "Thu Thursday December"),
            ("01 1 02 2 _2", "12 12 03 3  3"),
            ("15 03 3 04 4 05 5", "09 09 9 05 5 07 7"),
            ("PM pm", "AM am"),
            ("06 2006 _2006", "26 2026 _2026"),
            (
                "MST Z07:00 Z0700 Z07 -07:00 -0700 -07",
                "UTC Z Z Z +00:00 +0000 +00",
            ),
            (
                "-070000 -07:00:00 Z070000 Z07:00:00",
                "+000000 +00:00:00 Z Z",
            ),
            (
                "05.000 05,000 .0 .00 .999 .99 .9",
                "07.123 07,123 .1 .12 .123 .12 .1",
            ),
            (".000000", ".123000"),
            ("002 __2", "337 337"),
            ("é 2006 ✓", "é 2026 ✓"),
            ("2006.01.02", "2026.12.03"),
            ("", ""),
        ] {
            assert_eq!(format(morning, layout).unwrap(), written, "{layout}");
        }
        let afternoon = time("2026-12-03T15:00:00Z");
        assert_eq!(format(afternoon, "3PM 3pm").unwrap(), "3PM 3pm");
        assert_eq!(
            format(time("2026-12-03T00:30:00Z"), "3:04PM").unwrap(),
            "12:30AM"
        );
        // Trailing zeros of `.999` go, the point with them when all are.
        assert_eq!(format(afternoon, "05.999").unwrap(), "00");
        assert_eq!(
            format(time("2026-12-03T00:00:00.1Z"), ".999").unwrap(),
            ".1"
        );
        assert!(format(morning, &"2006".repeat(33)).is_err());
        assert!(format(morning, &"x".repeat(128)).is_ok());
    }

    #[test]
    fn add_date_overflows_as_go_does() {
        for (from, (years, months, days), to) in [
            ("2026-10-31", (0, 1, 0), "2026-12-01"),
            ("2026-01-31", (0, 1, 0), "2026-03-03"),
            ("2024-02-29", (1, 0, 0), "2025-03-01"),
            ("2024-02-29", (4, 0, 0), "2028-02-29"),
            ("2026-03-31", (0, -1, 0), "2026-03-03"),
            ("2026-12-03", (0, 0, 30), "2027-01-02"),
            ("2026-12-03", (-1, 13, -3), "2026-12-31"),
            ("2026-12-03T09:30:00Z", (0, 0, 1), "2026-12-04T09:30:00Z"),
        ] {
            assert_eq!(
                time(from).add_date(years, months, days).unwrap().written(),
                to,
                "{from} {years} {months} {days}"
            );
        }
        assert!(time("2026-12-03").add_date(i64::MAX, 0, 0).is_err());
        assert!(time("2026-12-03").add_date(0, 0, i64::MAX).is_err());
    }

    #[test]
    fn truncate_and_round_as_go_does() {
        let now = time("2026-12-03T12:00:00Z");
        let day = Duration(DAY);
        assert_eq!(now.to_multiple(day, false).unwrap().written(), "2026-12-03");
        // Halfway rounds up.
        assert_eq!(now.to_multiple(day, true).unwrap().written(), "2026-12-04");
        // Go's zero time is a Monday: weeks start on Mondays.
        assert_eq!(
            now.to_multiple(Duration(7 * DAY), false).unwrap().written(),
            "2026-11-30"
        );
        assert_eq!(now.to_multiple(Duration(0), true).unwrap(), now);
        let long = Duration(90 * MINUTE + 30 * SECOND);
        assert_eq!(long.round(Duration(MINUTE)).written(), "1h31m0s");
        assert_eq!(long.truncate(Duration(MINUTE)).written(), "1h30m0s");
        assert_eq!(
            Duration(-90 * SECOND).round(Duration(MINUTE)).written(),
            "-2m0s"
        );
        assert_eq!(
            Duration(-90 * SECOND).truncate(Duration(MINUTE)).written(),
            "-1m0s"
        );
        assert_eq!(
            Duration(i64::MAX).round(Duration(HOUR)),
            Duration(i64::MAX - 775_807)
        );
        // Rounding up past the longest duration stops there.
        assert_eq!(
            Duration(i64::MAX).round(Duration(i64::MAX / 2 + 1)),
            Duration(i64::MAX)
        );
        assert_eq!(
            Duration(i64::MIN).round(Duration(i64::MAX / 2 + 1)),
            Duration(i64::MIN)
        );
        assert_eq!(long.round(Duration(-1)), long);
    }

    #[test]
    fn the_engine_reads_times_as_go_does() {
        for (expression, expected) in [
            ("now.year()", json!(2026)),
            ("now.month()", json!(12)),
            ("now.day()", json!(3)),
            ("now.weekday()", json!(4)),
            ("time.date(2026, 12, 6).weekday()", json!(0)),
            ("now.year_day()", json!(337)),
            ("now.hour()", json!(12)),
            ("now.minute()", json!(0)),
            ("now.second()", json!(0)),
            ("now.unix()", json!(NOON / 1_000)),
            ("now.unix_milli()", json!(NOON)),
            ("time.unix(-1).unix()", json!(-1)),
            ("now.is_zero()", json!(false)),
            ("time.date(1, 1, 1).is_zero()", json!(true)),
            (
                "now.equal(time.parse(\"2026-12-03T13:00:00+01:00\"))",
                json!(true),
            ),
            ("now.after(today) && today.before(now)", json!(true)),
            (
                "today.add(2 * time.day).format(\"2006-01-02\")",
                json!("2026-12-05"),
            ),
            ("now.sub(time.date(2026, 12, 1)).hours()", json!(60.0)),
            ("time.since(today).minutes()", json!(720.0)),
            ("time.till(time.date(2026, 12, 4)).hours()", json!(12.0)),
            (
                "time.date(2026, 12, 3, 9, 30)",
                json!("2026-12-03T09:30:00Z"),
            ),
            ("time.date(2026, 2, 30)", Value::Null),
            ("time.date(2026, 12, 3, 24, 0)", Value::Null),
            ("time.parse(\"x\")", Value::Null),
            ("time.duration(\"x\")", Value::Null),
            ("time.duration(\"1h30m\").minutes() == 90.0", json!(true)),
            ("time.unix(9223372036854775807)", Value::Null),
            ("time.now == now && time.today == today", json!(true)),
            ("time.hour() == time.hour", json!(true)),
            (
                "text(today) + \" \" + now",
                json!("2026-12-03 2026-12-03T12:00:00Z"),
            ),
            ("today.to_string()", json!("2026-12-03")),
            ("(time.hour * 36).to_string()", json!("36h0m0s")),
            ("\"in \" + time.minute * 90", json!("in 1h30m0s")),
            ("time.minute * 90 + \" left\"", json!("1h30m0s left")),
            ("\"2026-12-03\" + time.day", json!("2026-12-04")),
            ("\"2026-12-03\" - time.day", json!("2026-12-02")),
            ("time.day + \"2026-12-03\"", json!("2026-12-04")),
            ("now - \"2026-12-01\" == 60 * time.hour", json!(true)),
            ("\"2026-12-04\" - now == 12 * time.hour", json!(true)),
            ("now - \"garbage\"", Value::Null),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
    }

    #[test]
    fn durations_compute_as_go_does() {
        for (expression, expected) in [
            (
                "time.hour + time.minute == time.duration(\"61m\")",
                json!(true),
            ),
            ("(time.hour - time.minute).minutes()", json!(59.0)),
            ("(-time.hour).hours()", json!(-1.0)),
            ("(-time.hour).abs() == time.hour", json!(true)),
            ("(time.hour * 2).hours()", json!(2.0)),
            ("(2 * time.hour).hours()", json!(2.0)),
            ("(time.hour * 0.5).minutes()", json!(30.0)),
            ("(0.5 * time.hour).minutes()", json!(30.0)),
            ("(time.hour / 4).minutes()", json!(15.0)),
            ("(time.hour / 2.5).minutes()", json!(24.0)),
            ("time.day / time.hour", json!(24.0)),
            ("time.hour.seconds()", json!(3600.0)),
            ("time.second.milliseconds()", json!(1000)),
            (
                "time.hour > time.minute && time.minute <= time.minute",
                json!(true),
            ),
            ("time.hour != time.minute", json!(true)),
            (
                "time.duration(\"1h31m\").truncate(time.hour) == time.hour",
                json!(true),
            ),
            (
                "time.duration(\"1h31m\").round(time.hour).hours()",
                json!(2.0),
            ),
            ("now.truncate(time.day) == today", json!(true)),
            ("now.round(time.day) == today.add(time.day)", json!(true)),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        for failing in [
            "time.hour / 0",
            "time.hour / 0.0",
            "time.hour / (time.hour - time.hour)",
            "time.hour * 9223372036854775807",
            "time.millisecond * 9223372036854775807 + time.hour",
            "-(time.millisecond * -9223372036854775807 - time.millisecond)",
            "now.add(time.week * 1000000000000)",
            "now.add_date(9223372036854775807, 0, 0)",
            "time.hour * 1.0e300",
            "now.format(\"",
        ] {
            assert!(fails(failing), "{failing}");
        }
    }

    #[test]
    fn times_compare_with_times_and_text() {
        for (expression, expected) in [
            ("today < now", true),
            ("today == time.date(2026, 12, 3)", true),
            ("today != now", true),
            ("today == \"2026-12-03\"", true),
            ("\"2026-12-03\" == today", true),
            ("now > \"2026-12-03\"", true),
            ("now <= \"2026-12-03T12:00:00Z\"", true),
            ("\"2026-12-31\" >= now", true),
            ("today == \"\"", false),
            ("today < \"garbage\"", false),
            ("today != \"garbage\"", true),
            ("today == ()", false),
            ("today < ()", false),
            ("() > today", false),
            ("time.hour < ()", false),
        ] {
            assert_eq!(value(expression), json!(expected), "{expression}");
        }
    }

    #[test]
    fn missing_values_give_nothing_or_no() {
        for (expression, expected) in [
            ("().year()", Value::Null),
            ("year(())", Value::Null),
            ("before((), now)", json!(false)),
            ("now.before(())", json!(false)),
            ("now.equal(\"garbage\")", json!(false)),
            ("is_zero(())", json!(false)),
            ("now.add(())", Value::Null),
            ("add((), time.hour)", Value::Null),
            ("now.sub(())", Value::Null),
            ("format((), \"2006\")", Value::Null),
            ("now.format(())", Value::Null),
            ("add_date((), 1, 2, 3)", Value::Null),
            ("now.add_date(1, (), 3)", Value::Null),
            ("truncate((), time.hour)", Value::Null),
            ("now.round(())", Value::Null),
            ("hours(())", Value::Null),
            ("abs(())", Value::Null),
            ("time.since(())", Value::Null),
            ("time.till(())", Value::Null),
            ("time.date(2026, (), 1)", Value::Null),
            ("time.parse(())", Value::Null),
            ("time.unix(())", Value::Null),
            ("time.duration(())", Value::Null),
            ("now + ()", Value::Null),
            ("() + time.hour", Value::Null),
            ("time.hour * ()", Value::Null),
            ("() / time.hour", Value::Null),
            ("now - ()", Value::Null),
        ] {
            assert_eq!(value(expression), expected, "{expression}");
        }
        for wrong in [
            "now.add(1)",
            "year(1)",
            "time.since(1)",
            "hours(now)",
            "now.format(1)",
        ] {
            assert!(fails(wrong), "{wrong}");
        }
        // FR-AUTO-100: a list given where a time is needed is named
        // `[]anything`.
        let wrong = run("time.since([1])", &[]).unwrap_err();
        assert!(wrong.contains("takes a time, not []anything"), "{wrong}");
    }

    #[test]
    fn stored_values_reach_scripts_and_come_back() {
        let date = to_script(&json!("2026-12-01"), &Type::Time).unwrap();
        assert!(date.is::<Time>());
        assert_eq!(from_script(&date).unwrap(), json!("2026-12-01"));
        let moment = to_script(&json!("2026-12-01T09:30:00Z"), &Type::Time).unwrap();
        assert_eq!(from_script(&moment).unwrap(), json!("2026-12-01T09:30:00Z"));
        // Text that is no time stays text; nothing is nothing.
        let text = to_script(&json!("soon"), &Type::Time).unwrap();
        assert_eq!(text.into_string().unwrap(), "soon");
        assert!(to_script(&Value::Null, &Type::Time).unwrap().is_unit());
        assert_eq!(from_script(&Dynamic::UNIT).unwrap(), Value::Null);
        let record = Type::Record {
            fields: BTreeMap::from([
                ("due".to_owned(), Type::Time),
                ("label".to_owned(), Type::String),
            ]),
        };
        let stored = json!({ "due": "2026-12-01", "label": "2026-12-01", "extra": 1 });
        let script = to_script(&stored, &record).unwrap();
        let map = script.clone().cast::<Map>();
        assert!(map["due"].is::<Time>());
        assert!(map["label"].is_string());
        assert_eq!(from_script(&script).unwrap(), stored);
        let dates = Type::List {
            item: Some(Box::new(Type::Time)),
        };
        let stored = json!(["2026-12-01", "2026-12-24T18:00:00Z"]);
        let script = to_script(&stored, &dates).unwrap();
        assert!(script.clone().cast::<Array>()[1].is::<Time>());
        assert_eq!(from_script(&script).unwrap(), stored);
        for (stored, ty) in [
            (json!([1, "a", true, null]), Type::Any),
            (json!({ "a": { "b": [1.5] } }), Type::Dict),
            (json!(3), Type::Integer),
        ] {
            assert_eq!(
                from_script(&to_script(&stored, &ty).unwrap()).unwrap(),
                stored
            );
        }
    }

    #[test]
    fn what_cannot_be_stored_says_why() {
        let nested = run("[today, #{ at: now, every: [time.hour] }]", &[]).unwrap();
        let error = from_script(&nested).unwrap_err();
        assert!(error.starts_with("a duration cannot be stored"), "{error}");
        let times = run("[today, #{ at: now }]", &[]).unwrap();
        assert_eq!(
            from_script(&times).unwrap(),
            json!(["2026-12-03", { "at": "2026-12-03T12:00:00Z" }])
        );
        assert!(from_script(&time_package(NOON)).is_err());
        assert_eq!(
            from_script(&Dynamic::from(f64::NAN)).unwrap_err(),
            "is not a finite number"
        );
        assert_eq!(
            from_script(&time_value(MIDNIGHT)).unwrap(),
            json!("2026-12-03")
        );
        assert!(time_value(i64::MAX).is_unit());
        assert!(time_package(i64::MAX).is_unit());
    }
}
