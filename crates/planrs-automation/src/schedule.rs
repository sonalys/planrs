use serde::{Deserialize, Serialize};
pub const MIN_SCHEDULE_MINUTES: u32 = 1;
pub const MAX_SCHEDULE_MINUTES: u32 = 525_600;
pub const AT_FORMAT: &str = "%Y-%m-%dT%H:%M";
const MAX_PATTERN_BYTES: usize = 120;
const MAX_ZONE_BYTES: usize = 64;
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Schedule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rule<'a> {
    Every(u32),
    Cron {
        pattern: &'a str,
        zone: &'a str,
    },
    At {
        local: chrono::NaiveDateTime,
        zone: &'a str,
    },
}

impl Schedule {
    #[must_use]
    pub fn every(minutes: u32) -> Self {
        Self {
            every_minutes: Some(minutes),
            ..Self::default()
        }
    }
    pub fn rule(&self) -> Result<Rule<'_>, String> {
        let zone = || validate_zone(self.time_zone.as_deref());
        match (&self.every_minutes, &self.cron, &self.at) {
            (Some(minutes), None, None) => {
                if self.time_zone.is_some() {
                    return Err("an interval has no time zone".to_owned());
                }
                if !(MIN_SCHEDULE_MINUTES..=MAX_SCHEDULE_MINUTES).contains(minutes) {
                    return Err(format!(
                        "runs every {MIN_SCHEDULE_MINUTES} to {MAX_SCHEDULE_MINUTES} minutes"
                    ));
                }
                Ok(Rule::Every(*minutes))
            }
            (None, Some(pattern), None) => {
                let pattern = pattern.trim();
                parse_cron(pattern)?;
                Ok(Rule::Cron {
                    pattern,
                    zone: zone()?,
                })
            }
            (None, None, Some(at)) => {
                let text = at.as_str();
                let local = chrono::NaiveDateTime::parse_from_str(text, AT_FORMAT)
                    .ok()
                    .filter(|local| {
                        (1..=9999).contains(&chrono::Datelike::year(local))
                            && local.format(AT_FORMAT).to_string() == text
                    })
                    .ok_or_else(|| {
                        format!("'{at}' is not a date and time like 2027-01-15T10:00")
                    })?;
                Ok(Rule::At {
                    local,
                    zone: zone()?,
                })
            }
            _ => Err(
                "is one of: every so many minutes, a cron pattern, or a date and time".to_owned(),
            ),
        }
    }
}
const MAX_DAYS_IN_MONTH: [u8; 13] = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

fn cron_has_valid_calendar_date(cron: &croner::Cron) -> bool {
    for month in 1..=12_u32 {
        if !cron.pattern.month_match(month).unwrap_or(false) {
            continue;
        }
        let days = u32::from(MAX_DAYS_IN_MONTH[month as usize]);
        for day in 1..=days {
            for wd_offset in 0..7_i32 {
                let wd = croner::Weekday::Monday.shift(wd_offset);
                if cron
                    .pattern
                    .day_match(2024, month, day, wd)
                    .unwrap_or(false)
                {
                    return true;
                }
            }
        }
    }
    false
}

pub fn parse_cron(pattern: &str) -> Result<croner::Cron, String> {
    if pattern.len() > MAX_PATTERN_BYTES {
        return Err(format!(
            "a cron pattern holds at most {MAX_PATTERN_BYTES} bytes"
        ));
    }
    let fields = pattern.split_whitespace().count();
    if fields != 5 {
        return Err(format!(
            "'{pattern}' has {fields} fields; a pattern has five: minute, hour, day of the month, month, day of the week"
        ));
    }
    let cron = croner::parser::CronParser::builder()
        .seconds(croner::parser::Seconds::Disallowed)
        .year(croner::parser::Year::Disallowed)
        .fixed_time_rule(croner::parser::FixedTimeRule::NoWildcard)
        .build()
        .parse(pattern)
        .map_err(|error| format!("'{pattern}' is not a cron pattern: {error}"))?;
    if !cron_has_valid_calendar_date(&cron) {
        return Err(format!("'{pattern}' never matches a calendar date"));
    }
    Ok(cron)
}

pub fn validate_zone(time_zone: Option<&str>) -> Result<&str, String> {
    let zone = time_zone
        .map(str::trim)
        .filter(|zone| !zone.is_empty())
        .ok_or("needs a time zone")?;
    if zone.len() > MAX_ZONE_BYTES
        || !zone
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '+'))
    {
        return Err(format!("'{zone}' is not a time zone"));
    }
    times::zone(zone)?;
    Ok(zone)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ScheduleBlockInput {
    Interval {
        #[serde(default)]
        every: String,
        #[serde(default)]
        unit: String,
    },
    Daily {
        #[serde(default)]
        time: String,
        #[serde(default)]
        time_zone: String,
    },
    Weekly {
        #[serde(default)]
        days: Vec<i64>,
        #[serde(default)]
        time: String,
        #[serde(default)]
        time_zone: String,
    },
    Monthly {
        #[serde(default)]
        day: String,
        #[serde(default)]
        time: String,
        #[serde(default)]
        time_zone: String,
    },
    Once {
        #[serde(default)]
        date: String,
        #[serde(default)]
        time: String,
        #[serde(default)]
        time_zone: String,
    },
    Cron {
        #[serde(default)]
        cron: String,
        #[serde(default)]
        time_zone: String,
    },
}

fn parse_two_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.len() != 2 || !bytes[0].is_ascii_digit() || !bytes[1].is_ascii_digit() {
        return None;
    }
    Some(u32::from(bytes[0] - b'0') * 10 + u32::from(bytes[1] - b'0'))
}

fn parse_four_digits(bytes: &[u8]) -> Option<i32> {
    if bytes.len() != 4 || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value = u32::from(bytes[0] - b'0') * 1000
        + u32::from(bytes[1] - b'0') * 100
        + u32::from(bytes[2] - b'0') * 10
        + u32::from(bytes[3] - b'0');
    i32::try_from(value).ok()
}

fn parse_hhmm(time: &str) -> Option<(u32, u32)> {
    let bytes = time.as_bytes();
    if bytes.len() != 5 || bytes[2] != b':' {
        return None;
    }
    let hour = parse_two_digits(&bytes[0..2])?;
    let minute = parse_two_digits(&bytes[3..5])?;
    (hour <= 23 && minute <= 59).then_some((hour, minute))
}

enum DateParseError {
    Format,
    InvalidCalendar,
}

fn parse_ymd(date: &str) -> Result<chrono::NaiveDate, DateParseError> {
    let bytes = date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return Err(DateParseError::Format);
    }
    let year = parse_four_digits(&bytes[0..4]).ok_or(DateParseError::Format)?;
    let month = parse_two_digits(&bytes[5..7]).ok_or(DateParseError::Format)?;
    let day = parse_two_digits(&bytes[8..10]).ok_or(DateParseError::Format)?;
    if !(1..=9999).contains(&year) {
        return Err(DateParseError::InvalidCalendar);
    }
    chrono::NaiveDate::from_ymd_opt(year, month, day).ok_or(DateParseError::InvalidCalendar)
}

fn parse_interval_minutes(every: &str, unit: &str) -> Option<u64> {
    let multiplier = match unit {
        "minutes" => 1_u64,
        "hours" => 60_u64,
        "days" => 1_440_u64,
        _ => return None,
    };
    let trimmed = every.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = trimmed.parse::<f64>().ok()?;
    if !parsed.is_finite() || parsed.fract() != 0.0 || parsed <= 0.0 || parsed > f64::from(u32::MAX)
    {
        return None;
    }
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "parsed is verified to be a finite positive integer within u32 range"
    )]
    let whole = parsed as u64;
    whole.checked_mul(multiplier)
}

#[must_use]
pub fn validate_schedule_block(block: &ScheduleBlockInput, now_ms: Option<i64>) -> Option<String> {
    match block {
        ScheduleBlockInput::Interval { every, unit } => {
            let Some(minutes) = parse_interval_minutes(every, unit) else {
                return Some("needs how often, in whole units".to_owned());
            };
            if !(u64::from(MIN_SCHEDULE_MINUTES)..=u64::from(MAX_SCHEDULE_MINUTES))
                .contains(&minutes)
            {
                return Some(format!(
                    "runs every {MIN_SCHEDULE_MINUTES} to {MAX_SCHEDULE_MINUTES} minutes"
                ));
            }
            None
        }
        ScheduleBlockInput::Cron { cron, time_zone } => {
            let trimmed = cron.trim();
            if trimmed.is_empty() {
                return Some("needs a cron pattern".to_owned());
            }
            if let Err(err) = parse_cron(trimmed) {
                return Some(err);
            }
            validate_zone(Some(time_zone)).err()
        }
        ScheduleBlockInput::Daily { time, time_zone } => {
            if parse_hhmm(time).is_none() {
                return Some("needs a time".to_owned());
            }
            validate_zone(Some(time_zone)).err()
        }
        ScheduleBlockInput::Weekly {
            days,
            time,
            time_zone,
        } => {
            if parse_hhmm(time).is_none() {
                return Some("needs a time".to_owned());
            }
            if days.is_empty() {
                return Some("needs a day of the week".to_owned());
            }
            validate_zone(Some(time_zone)).err()
        }
        ScheduleBlockInput::Monthly {
            day,
            time,
            time_zone,
        } => {
            if parse_hhmm(time).is_none() {
                return Some("needs a time".to_owned());
            }
            let valid_day = day == "L" || day.parse::<u32>().is_ok_and(|d| (1..=31).contains(&d));
            if !valid_day {
                return Some("needs a day of the month".to_owned());
            }
            validate_zone(Some(time_zone)).err()
        }
        ScheduleBlockInput::Once {
            date,
            time,
            time_zone,
        } => {
            if parse_hhmm(time).is_none() {
                return Some("needs a time".to_owned());
            }
            if let Err(err) = parse_ymd(date) {
                return Some(match err {
                    DateParseError::Format => "needs a date".to_owned(),
                    DateParseError::InvalidCalendar => "is not a valid calendar date".to_owned(),
                });
            }
            let tz = match validate_zone(Some(time_zone)) {
                Ok(tz) => tz,
                Err(err) => return Some(err),
            };
            if let Some(now) = now_ms {
                let schedule = Schedule {
                    at: Some(format!("{date}T{time}")),
                    time_zone: Some(tz.to_owned()),
                    ..Schedule::default()
                };
                match next_occurrence(&schedule, now, now) {
                    Ok(None) => {
                        return Some("date and time is in the past and will not run".to_owned());
                    }
                    Err(err) => return Some(err),
                    Ok(Some(_)) => {}
                }
            }
            None
        }
    }
}

#[must_use]
pub fn schedule_dst_shift_notice(
    block: &ScheduleBlockInput,
    resolved_iso: Option<&str>,
) -> Option<String> {
    let ScheduleBlockInput::Once {
        date,
        time,
        time_zone,
    } = block
    else {
        return None;
    };
    let resolved_iso = resolved_iso?.trim();
    if resolved_iso.is_empty() {
        return None;
    }
    let tz_name = time_zone.trim();
    if tz_name.is_empty() {
        return None;
    }
    let (hour, minute) = parse_hhmm(time)?;
    let naive_date = parse_ymd(date).ok()?;
    let tz = times::zone(tz_name).ok()?;
    let resolved_ts: jiff::Timestamp = resolved_iso.parse().ok()?;
    let civil = jiff::civil::DateTime::new(
        i16::try_from(chrono::Datelike::year(&naive_date)).ok()?,
        i8::try_from(chrono::Datelike::month(&naive_date)).ok()?,
        i8::try_from(chrono::Datelike::day(&naive_date)).ok()?,
        i8::try_from(hour).ok()?,
        i8::try_from(minute).ok()?,
        0,
        0,
    )
    .ok()?;
    let ambiguous = tz.to_ambiguous_timestamp(civil);
    let jiff::tz::AmbiguousOffset::Gap { before, after } = ambiguous.offset() else {
        return None;
    };
    let cand_before = before.to_timestamp(civil).ok()?;
    let cand_after = after.to_timestamp(civil).ok()?;
    if resolved_ts < cand_after || resolved_ts > cand_before {
        return None;
    }
    let actual = tz.to_datetime(resolved_ts);
    let actual_date = format!(
        "{:04}-{:02}-{:02}",
        actual.year(),
        actual.month(),
        actual.day()
    );
    let actual_time = format!("{:02}:{:02}", actual.hour(), actual.minute());
    if (actual_date.as_str(), actual_time.as_str()) <= (date.as_str(), time.as_str()) {
        return None;
    }
    Some(format!(
        "{time} does not exist on {date} in {tz_name} due to daylight saving time; runs at {actual_time}"
    ))
}

pub use times::{next_occurrence, next_run, next_runs};
mod times {
    use super::{Rule, Schedule};
    use crate::model::{Automation, Trigger};
    use jiff::{Timestamp, ZonedDateTime, tz::TimeZone};

    const MINUTE_MS: i64 = 60_000;
    pub(super) fn zone(name: &str) -> Result<TimeZone, String> {
        jiff::tz::db()
            .get(name)
            .map_err(|_| format!("'{name}' is not a time zone this version knows"))
    }

    fn timestamp(ms: i64) -> Result<Timestamp, String> {
        Timestamp::from_millisecond(ms).map_err(|error| error.to_string())
    }
    fn next(schedule: &Schedule, anchor: i64, after: i64) -> Result<Option<i64>, String> {
        match schedule.rule()? {
            Rule::Every(minutes) => {
                let step = i128::from(minutes) * i128::from(MINUTE_MS);
                let (anchor, after) = (i128::from(anchor), i128::from(after));
                let k = if after < anchor {
                    1
                } else {
                    (after - anchor).div_euclid(step) + 1
                };
                Ok(i64::try_from(anchor + step * k).ok())
            }
            Rule::Cron {
                pattern,
                zone: name,
            } => {
                let cron = super::parse_cron(pattern)?;
                let start = ZonedDateTime::new(timestamp(after)?, zone(name)?);
                match cron.find_next_occurrence(&start, false) {
                    Ok(next) => Ok(Some(next.timestamp().as_millisecond())),
                    Err(_) => Ok(None),
                }
            }
            Rule::At { local, zone: name } => {
                let part = |value: u32| i8::try_from(value).unwrap_or(-1);
                let civil = jiff::civil::DateTime::new(
                    i16::try_from(chrono::Datelike::year(&local)).unwrap_or(i16::MAX),
                    part(chrono::Datelike::month(&local)),
                    part(chrono::Datelike::day(&local)),
                    part(chrono::Timelike::hour(&local)),
                    part(chrono::Timelike::minute(&local)),
                    0,
                    0,
                )
                .map_err(|error| error.to_string())?;
                let tz = zone(name)?;
                let ambiguous = tz.to_ambiguous_timestamp(civil);
                let timestamp = match ambiguous.offset() {
                    jiff::tz::AmbiguousOffset::Gap { after, .. } => {
                        let before_gap = after
                            .to_timestamp(civil)
                            .map_err(|error| error.to_string())?;
                        match tz.following(before_gap).next() {
                            Some(transition) => transition.timestamp(),
                            None => ambiguous.compatible().map_err(|error| error.to_string())?,
                        }
                    }
                    _ => ambiguous.compatible().map_err(|error| error.to_string())?,
                };
                let instant = timestamp.as_millisecond();
                Ok((instant > after).then_some(instant))
            }
        }
    }
    pub fn next_run(
        automation: &Automation,
        anchor: Option<i64>,
        due: Option<i64>,
        now: i64,
    ) -> Result<Option<i64>, String> {
        let after = due.map_or(now, |due| due.max(now));
        let anchor = anchor.or(due).unwrap_or(now);
        let mut earliest: Option<i64> = None;
        for trigger in &automation.when {
            if let Trigger::Schedule(schedule) = trigger
                && let Some(next) = next(schedule, anchor, after)?
            {
                earliest = Some(earliest.map_or(next, |earliest| earliest.min(next)));
            }
        }
        Ok(earliest)
    }
    pub fn next_occurrence(
        schedule: &Schedule,
        anchor: i64,
        after: i64,
    ) -> Result<Option<i64>, String> {
        next(schedule, anchor, after)
    }
    pub fn next_runs(schedule: &Schedule, now: i64, count: usize) -> Result<Vec<i64>, String> {
        let mut runs = Vec::with_capacity(count);
        let mut after = now;
        while runs.len() < count {
            let Some(next) = next(schedule, now, after)? else {
                break;
            };
            runs.push(next);
            after = next;
        }
        Ok(runs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cron(pattern: &str, zone: &str) -> Schedule {
        Schedule {
            cron: Some(pattern.into()),
            time_zone: Some(zone.into()),
            ..Schedule::default()
        }
    }

    fn at(local: &str, zone: &str) -> Schedule {
        Schedule {
            at: Some(local.into()),
            time_zone: Some(zone.into()),
            ..Schedule::default()
        }
    }
    #[test]
    fn a_schedule_is_one_readable_rule() {
        assert_eq!(Schedule::every(60).rule(), Ok(Rule::Every(60)));
        assert!(Schedule::every(0).rule().is_err());
        assert!(
            Schedule {
                time_zone: Some("UTC".into()),
                ..Schedule::every(5)
            }
            .rule()
            .is_err()
        );
        assert!(matches!(
            cron("0 9 * * 1-5", "Europe/Berlin").rule(),
            Ok(Rule::Cron { .. })
        ));
        assert!(cron("0 18 L * *", "UTC").rule().is_ok());
        assert!(cron("0 9 * * 1#2", "UTC").rule().is_ok());
        for bad in ["0 9 * *", "0 0 9 * * *", "61 9 * * *", "every day"] {
            assert!(cron(bad, "UTC").rule().is_err(), "{bad}");
        }
        assert!(cron("0 9 * * *", "").rule().is_err());
        assert!(cron("0 9 * * *", "Not a zone!").rule().is_err());
        assert!(at("2027-01-15T10:00", "Europe/Berlin").rule().is_ok());
        assert!(at("15/01/2027 10:00", "Europe/Berlin").rule().is_err());
        for odd in [
            "2027-1-5T9:05",
            "+10000-01-01T00:00",
            "0000-01-01T00:00",
            "2027-01-15T10:00:00",
        ] {
            assert!(at(odd, "UTC").rule().is_err(), "{odd}");
        }
        assert!(Schedule::default().rule().is_err());
        assert!(
            Schedule {
                every_minutes: Some(5),
                cron: Some("* * * * *".into()),
                ..Schedule::default()
            }
            .rule()
            .is_err()
        );
    }

    mod times {
        use super::super::*;
        use super::{at, cron};
        use crate::model::{Automation, Trigger};

        const MINUTE: i64 = 60_000;
        const HOUR: i64 = 60 * MINUTE;

        fn ms(text: &str) -> i64 {
            text.parse::<jiff::Timestamp>().unwrap().as_millisecond()
        }

        fn iso(ms: i64) -> String {
            jiff::Timestamp::from_millisecond(ms).unwrap().to_string()
        }

        fn runs(schedule: &Schedule, from: &str, count: usize) -> Vec<String> {
            next_runs(schedule, ms(from), count)
                .unwrap()
                .into_iter()
                .map(iso)
                .collect()
        }
        #[test]
        fn a_cron_pattern_runs_at_its_times_in_its_zone() {
            assert_eq!(
                runs(
                    &cron("0 9 * * 1-5", "Europe/Berlin"),
                    "2026-12-04T07:00:00Z",
                    3
                ),
                [
                    "2026-12-04T08:00:00Z",
                    "2026-12-07T08:00:00Z",
                    "2026-12-08T08:00:00Z"
                ]
            );
            assert_eq!(
                runs(&cron("0 18 L * *", "UTC"), "2027-01-31T19:00:00Z", 2),
                ["2027-02-28T18:00:00Z", "2027-03-31T18:00:00Z"]
            );
        }
        #[test]
        fn a_date_and_time_runs_once() {
            let once = at("2027-01-15T10:00", "Europe/Berlin");
            assert_eq!(
                runs(&once, "2026-12-04T00:00:00Z", 3),
                ["2027-01-15T09:00:00Z"]
            );
            assert!(runs(&once, "2027-01-15T09:00:00Z", 1).is_empty());
        }
        #[test]
        fn a_time_of_day_runs_once_when_the_clocks_change() {
            assert_eq!(
                runs(
                    &cron("30 2 * * *", "Europe/Berlin"),
                    "2027-03-27T12:00:00Z",
                    3
                ),
                [
                    "2027-03-28T01:00:00Z",
                    "2027-03-29T00:30:00Z",
                    "2027-03-30T00:30:00Z",
                ]
            );
            assert_eq!(
                runs(
                    &cron("30 2 * * *", "Europe/Berlin"),
                    "2027-10-30T12:00:00Z",
                    2
                ),
                ["2027-10-31T00:30:00Z", "2027-11-01T01:30:00Z"]
            );
            let half_hours = runs(
                &cron("*/30 * * * *", "Europe/Berlin"),
                "2027-10-30T23:50:00Z",
                4,
            );
            assert_eq!(
                half_hours,
                [
                    "2027-10-31T00:00:00Z",
                    "2027-10-31T00:30:00Z",
                    "2027-10-31T01:00:00Z",
                    "2027-10-31T01:30:00Z",
                ]
            );
        }
        #[test]
        fn an_interval_keeps_its_phase_and_a_missed_time_runs_once() {
            let mut automation: Automation = serde_json::from_value(serde_json::json!({
                "name": "Hourly",
                "when": [{ "kind": "schedule", "every_minutes": 60 }],
                "then": []
            }))
            .unwrap();
            let anchor = ms("2026-12-04T09:20:00Z");
            let due = anchor + HOUR;
            assert_eq!(
                next_run(&automation, Some(anchor), None, anchor),
                Ok(Some(due))
            );
            assert_eq!(
                next_run(&automation, Some(anchor), Some(due), due + 7 * MINUTE),
                Ok(Some(due + HOUR))
            );
            assert_eq!(
                next_run(
                    &automation,
                    Some(anchor),
                    Some(due),
                    due + 3 * HOUR + 5 * MINUTE
                ),
                Ok(Some(due + 4 * HOUR))
            );
            assert_eq!(
                next_run(&automation, None, Some(due), due),
                Ok(Some(due + HOUR))
            );
            automation
                .when
                .push(Trigger::Schedule(cron("*/30 * * * *", "UTC")));
            let half = ms("2026-12-04T10:30:00Z");
            assert_eq!(
                next_run(&automation, Some(anchor), Some(due), due),
                Ok(Some(half))
            );
            assert_eq!(
                next_run(&automation, Some(anchor), Some(half), half),
                Ok(Some(ms("2026-12-04T11:00:00Z")))
            );
            assert_eq!(
                next_run(
                    &automation,
                    Some(anchor),
                    Some(ms("2026-12-04T11:00:00Z")),
                    ms("2026-12-04T11:00:00Z")
                ),
                Ok(Some(ms("2026-12-04T11:20:00Z")))
            );
            automation.when[0] = Trigger::Schedule(Schedule::every(45));
            let runs: Vec<i64> = (0..6)
                .scan(anchor, |due, _| {
                    let next = next_run(&automation, Some(anchor), Some(*due), *due).unwrap()?;
                    *due = next;
                    Some(next)
                })
                .collect();
            assert!(
                runs.contains(&(anchor + 45 * MINUTE)),
                "{:?}",
                runs.iter().map(|ms| iso(*ms)).collect::<Vec<_>>()
            );
            assert!(runs.contains(&(anchor + 90 * MINUTE)));
        }
        #[test]
        fn a_date_and_time_in_a_clock_change() {
            assert_eq!(
                runs(
                    &at("2027-03-28T02:30", "Europe/Berlin"),
                    "2027-03-27T00:00:00Z",
                    1
                ),
                ["2027-03-28T01:00:00Z"]
            );
            assert_eq!(
                runs(
                    &at("2027-10-31T02:30", "Europe/Berlin"),
                    "2027-10-30T00:00:00Z",
                    1
                ),
                ["2027-10-31T00:30:00Z"]
            );
        }
        #[test]
        fn an_unknown_zone_is_said() {
            let error = next_runs(&cron("0 9 * * *", "Mars/Olympus"), 0, 1).unwrap_err();
            assert!(
                error.contains("not a time zone this version knows"),
                "{error}"
            );
            assert!(cron("0 9 * * *", "Mars/Olympus").rule().is_err());
        }
        #[test]
        fn next_occurrence_preserves_anchor_phase_and_handles_cron() {
            let weekly = Schedule::every(7 * 24 * 60);
            let anchor = ms("2026-12-14T09:00:00Z");
            assert_eq!(
                next_occurrence(&weekly, anchor, anchor),
                Ok(Some(ms("2026-12-21T09:00:00Z")))
            );
            assert_eq!(
                next_occurrence(&weekly, anchor, ms("2026-12-16T14:00:00Z")),
                Ok(Some(ms("2026-12-21T09:00:00Z")))
            );
            assert_eq!(
                next_occurrence(&weekly, anchor, ms("2026-12-22T12:00:00Z")),
                Ok(Some(ms("2026-12-28T09:00:00Z")))
            );
            let completed = ms("2026-12-16T14:00:00Z");
            assert_eq!(
                next_occurrence(&Schedule::every(3 * 24 * 60), completed, completed),
                Ok(Some(ms("2026-12-19T14:00:00Z")))
            );
            let mon_thu = cron("0 9 * * 1,4", "UTC");
            assert_eq!(
                next_occurrence(&mon_thu, anchor, ms("2026-12-15T10:00:00Z")),
                Ok(Some(ms("2026-12-17T09:00:00Z")))
            );
            assert_eq!(
                next_occurrence(&mon_thu, anchor, ms("2026-12-17T09:00:00Z")),
                Ok(Some(ms("2026-12-21T09:00:00Z")))
            );
        }
        #[test]
        fn impossible_calendar_dates_are_rejected_while_leap_day_is_accepted() {
            for impossible in [
                "0 0 30 2 *",
                "0 0 31 2 *",
                "0 0 30-31 2 *",
                "0 0 30W 2 *",
                "0 0 30 FEB *",
                "0 0 31 4 *",
                "0 0 31 6 *",
                "0 0 31 9 *",
                "0 0 31 11 *",
                "0 0 31 4,6,9,11 *",
                "0 0 31 APR,JUN,SEP,NOV *",
                "0 0 31 2,4,6,9,11 *",
                "0 0 31 2-6/2 *",
                "0 0 31W 4 *",
                "0 0 30 2 +1",
            ] {
                assert!(
                    parse_cron(impossible).is_err(),
                    "expected impossible cron to fail: {impossible}"
                );
                assert!(
                    next_runs(&cron(impossible, "UTC"), ms("2026-12-20T00:00:00Z"), 3).is_err(),
                    "expected next_runs to reject impossible cron: {impossible}"
                );
            }
            for valid in [
                "0 0 29 2 *",
                "0 0 L 2 *",
                "0 0 LW 2 *",
                "0 0 31 1,2 *",
                "0 0 31 * *",
                "0 0 29-31 2 *",
                "0 0 15,31 4 *",
                "0 0 31 1-12/2 *",
                "0 0 31 2-12/2 *",
                "0 0 31 2 1",
                "0 0 30 2 MON",
                "0 0 31 4 FRI",
            ] {
                assert!(
                    parse_cron(valid).is_ok(),
                    "expected valid cron to pass: {valid}"
                );
            }
            assert_eq!(
                runs(&cron("0 0 29 2 *", "UTC"), "2026-12-20T00:00:00Z", 1),
                ["2028-02-29T00:00:00Z"]
            );
        }
        #[test]
        fn at_and_cron_align_across_dst_transitions() {
            for (local, pattern, zone, from, expected) in [
                (
                    "2026-03-08T02:30",
                    "30 2 8 3 *",
                    "America/New_York",
                    "2026-03-08T05:00:00Z",
                    "2026-03-08T07:00:00Z",
                ),
                (
                    "2026-11-01T01:30",
                    "30 1 1 11 *",
                    "America/New_York",
                    "2026-11-01T04:00:00Z",
                    "2026-11-01T05:30:00Z",
                ),
                (
                    "2026-03-29T02:30",
                    "30 2 29 3 *",
                    "Europe/Berlin",
                    "2026-03-28T23:00:00Z",
                    "2026-03-29T01:00:00Z",
                ),
                (
                    "2026-10-25T02:30",
                    "30 2 25 10 *",
                    "Europe/Berlin",
                    "2026-10-24T22:00:00Z",
                    "2026-10-25T00:30:00Z",
                ),
                (
                    "2026-09-27T02:30",
                    "30 2 27 9 *",
                    "Pacific/Auckland",
                    "2026-09-26T12:00:00Z",
                    "2026-09-26T14:00:00Z",
                ),
                (
                    "2026-04-05T02:30",
                    "30 2 5 4 *",
                    "Pacific/Auckland",
                    "2026-04-04T11:00:00Z",
                    "2026-04-04T13:30:00Z",
                ),
                (
                    "2026-10-04T02:15",
                    "15 2 4 10 *",
                    "Australia/Lord_Howe",
                    "2026-10-03T13:30:00Z",
                    "2026-10-03T15:30:00Z",
                ),
            ] {
                let at_runs = runs(&at(local, zone), from, 1);
                let cron_runs = runs(&cron(pattern, zone), from, 1);
                assert_eq!(at_runs, [expected], "at {local} {zone}");
                assert_eq!(cron_runs, [expected], "cron {pattern} {zone}");
            }
        }
        #[test]
        fn monthly_nth_weekday_and_last_day_crons_compute_expected_occurrences() {
            assert_eq!(
                runs(&cron("0 9 1 * *", "UTC"), "2026-12-20T00:00:00Z", 3),
                [
                    "2027-01-01T09:00:00Z",
                    "2027-02-01T09:00:00Z",
                    "2027-03-01T09:00:00Z",
                ]
            );
            assert_eq!(
                runs(&cron("0 9 * * 1#2", "UTC"), "2026-12-20T00:00:00Z", 3),
                [
                    "2027-01-11T09:00:00Z",
                    "2027-02-08T09:00:00Z",
                    "2027-03-08T09:00:00Z",
                ]
            );
            assert_eq!(
                runs(&cron("0 14 L * *", "UTC"), "2026-12-20T00:00:00Z", 3),
                [
                    "2026-12-31T14:00:00Z",
                    "2027-01-31T14:00:00Z",
                    "2027-02-28T14:00:00Z",
                ]
            );
            assert_eq!(
                runs(&cron("0 14 L * *", "UTC"), "2028-02-01T00:00:00Z", 2),
                ["2028-02-29T14:00:00Z", "2028-03-31T14:00:00Z"]
            );
        }
        #[test]
        fn validate_schedule_block_and_dst_shift_notice_match_runtime_rules() {
            assert_eq!(
                validate_schedule_block(
                    &ScheduleBlockInput::Interval {
                        every: "15".into(),
                        unit: "minutes".into(),
                    },
                    None,
                ),
                None
            );
            assert_eq!(
                validate_schedule_block(
                    &ScheduleBlockInput::Interval {
                        every: "0".into(),
                        unit: "minutes".into(),
                    },
                    None,
                ),
                Some("needs how often, in whole units".into())
            );
            assert_eq!(
                validate_schedule_block(
                    &ScheduleBlockInput::Weekly {
                        days: vec![],
                        time: "09:00".into(),
                        time_zone: "UTC".into(),
                    },
                    None,
                ),
                Some("needs a day of the week".into())
            );
            assert_eq!(
                validate_schedule_block(
                    &ScheduleBlockInput::Cron {
                        cron: "0 9 * * *".into(),
                        time_zone: String::new(),
                    },
                    None,
                ),
                Some("needs a time zone".into())
            );
            assert!(
                validate_schedule_block(
                    &ScheduleBlockInput::Cron {
                        cron: "0 0 30 2 *".into(),
                        time_zone: "UTC".into(),
                    },
                    None,
                )
                .is_some()
            );
            assert_eq!(
                validate_schedule_block(
                    &ScheduleBlockInput::Once {
                        date: "2026-02-30".into(),
                        time: "09:00".into(),
                        time_zone: "UTC".into(),
                    },
                    None,
                ),
                Some("is not a valid calendar date".into())
            );
            let now = ms("2026-12-20T12:00:00Z");
            assert_eq!(
                validate_schedule_block(
                    &ScheduleBlockInput::Once {
                        date: "2020-01-01".into(),
                        time: "09:00".into(),
                        time_zone: "UTC".into(),
                    },
                    Some(now),
                ),
                Some("date and time is in the past and will not run".into())
            );
            assert_eq!(
                validate_schedule_block(
                    &ScheduleBlockInput::Once {
                        date: "2027-01-15".into(),
                        time: "09:00".into(),
                        time_zone: "UTC".into(),
                    },
                    Some(now),
                ),
                None
            );
            let dst_once = ScheduleBlockInput::Once {
                date: "2027-03-14".into(),
                time: "02:30".into(),
                time_zone: "America/New_York".into(),
            };
            assert_eq!(validate_schedule_block(&dst_once, None), None);
            assert_eq!(
                schedule_dst_shift_notice(&dst_once, Some("2027-03-14T07:00:00.000Z")),
                Some(
                    "02:30 does not exist on 2027-03-14 in America/New_York due to daylight saving time; runs at 03:00"
                        .into()
                )
            );
            assert_eq!(
                schedule_dst_shift_notice(&dst_once, Some("2027-03-15T07:30:00.000Z")),
                None
            );
            assert_eq!(
                schedule_dst_shift_notice(
                    &ScheduleBlockInput::Once {
                        date: "2027-03-14".into(),
                        time: "02:30".into(),
                        time_zone: "Mars/Olympus".into(),
                    },
                    Some("2027-03-14T07:30:00.000Z"),
                ),
                None
            );
            assert_eq!(
                schedule_dst_shift_notice(
                    &ScheduleBlockInput::Once {
                        date: "2027-03-14".into(),
                        time: "02:30".into(),
                        time_zone: "Pacific/Kiritimati".into(),
                    },
                    Some("2027-03-13T12:30:00.000Z"),
                ),
                None
            );
        }
    }
}
