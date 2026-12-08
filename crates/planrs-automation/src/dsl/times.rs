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
use rhai::{Dynamic, Engine, EvalAltResult, FLOAT, INT, ImmutableString};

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

mod convert;
#[cfg(test)]
mod tests;

pub(super) use convert::written;
pub(crate) use convert::{from_plugin, to_plugin};
pub use convert::{from_script, time_package, time_value, to_script};
