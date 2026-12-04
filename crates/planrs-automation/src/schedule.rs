//! When a scheduled automation runs (DR-0064, `FR-AUTO-020`,
//! `FR-AUTO-065`–`FR-AUTO-069`): every so many minutes, at the times a cron
//! pattern names in a time zone, or once at a date and time in a time zone.
//!
//! The core reads a schedule and turns it into instants (`croner` with
//! `jiff`) the same way on the server, which runs it from the time it was
//! due, and in the browser, which shows a writer when it will run and
//! refuses one it cannot read, offline too. Only the tz database bundled
//! with `jiff` is read, so the same inputs give the same instants on both.

use serde::{Deserialize, Serialize};

/// The shortest and longest interval, in minutes: once a minute, once a year.
pub const MIN_SCHEDULE_MINUTES: u32 = 1;
pub const MAX_SCHEDULE_MINUTES: u32 = 525_600;

/// How a local date and time is written: `2027-01-15T10:00`.
pub const AT_FORMAT: &str = "%Y-%m-%dT%H:%M";

/// The longest pattern and time zone name, in bytes.
const MAX_PATTERN_BYTES: usize = 120;
const MAX_ZONE_BYTES: usize = 64;

/// A schedule, as stored: exactly one of an interval, a cron pattern, or a
/// date and time; the last two in a time zone.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Schedule {
    /// Every so many minutes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every_minutes: Option<u32>,
    /// A five-field cron pattern: minute, hour, day of the month, month, day
    /// of the week.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    /// A local date and time, run once ([`AT_FORMAT`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// The IANA time zone `cron` and `at` are read in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

/// A schedule, read.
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
    /// Every `minutes` minutes.
    #[must_use]
    pub fn every(minutes: u32) -> Self {
        Self {
            every_minutes: Some(minutes),
            ..Self::default()
        }
    }

    /// Reads the schedule, or says what keeps it from being one
    /// (`FR-AUTO-069`).
    pub fn rule(&self) -> Result<Rule<'_>, String> {
        let zone = || -> Result<&str, String> {
            let zone = self
                .time_zone
                .as_deref()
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
        };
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
                // Only as the editor writes it: a four-digit year (1 to 9999),
                // two-digit fields, nothing else.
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

/// Reads a five-field cron pattern as the server will (`FR-AUTO-065`): no
/// seconds and no years; `L` and `#`; the two day fields match either,
/// unless `+` joins them.
pub fn parse_cron(pattern: &str) -> Result<croner::Cron, String> {
    if pattern.len() > MAX_PATTERN_BYTES {
        return Err(format!("a pattern holds at most {MAX_PATTERN_BYTES} bytes"));
    }
    let fields = pattern.split_whitespace().count();
    if fields != 5 {
        return Err(format!(
            "'{pattern}' has {fields} fields; a pattern has five: minute, hour, day of the month, month, day of the week"
        ));
    }
    croner::parser::CronParser::builder()
        .seconds(croner::parser::Seconds::Disallowed)
        .year(croner::parser::Year::Disallowed)
        .fixed_time_rule(croner::parser::FixedTimeRule::NoWildcard)
        .build()
        .parse(pattern)
        .map_err(|error| format!("'{pattern}' is not a cron pattern: {error}"))
}

pub use times::{next_run, next_runs};

/// The instants a schedule names (DR-0064).
mod times {
    use super::{Rule, Schedule};
    use crate::model::{Automation, Trigger};
    use jiff::{Timestamp, ZonedDateTime, tz::TimeZone};

    const MINUTE_MS: i64 = 60_000;

    /// A time zone of the bundled tz database, the one every core reads.
    pub(super) fn zone(name: &str) -> Result<TimeZone, String> {
        jiff::tz::db()
            .get(name)
            .map_err(|_| format!("'{name}' is not a time zone this version knows"))
    }

    fn timestamp(ms: i64) -> Result<Timestamp, String> {
        Timestamp::from_millisecond(ms).map_err(|error| error.to_string())
    }

    /// The first instant `schedule` names after `after` (ms). An interval
    /// counts from `anchor`, when the server learnt the schedule: it runs
    /// at `anchor + k·interval`, whatever else the automation runs on and
    /// however late a run started (`FR-AUTO-068`).
    fn next(schedule: &Schedule, anchor: i64, after: i64) -> Result<Option<i64>, String> {
        match schedule.rule()? {
            Rule::Every(minutes) => {
                // The first anchor + k·step past `after`, k ≥ 1, in 128 bits
                // so no time a definition or a clock gives can overflow it;
                // one past what a time can be is no time left.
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
                    // No time left (a year past what croner searches).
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
                // A time the clocks skip is moved on by the gap (02:30 on a day
                // that jumps from 02:00 to 03:00 is 03:30), a repeated one is
                // the first (`FR-AUTO-067`; RFC 5545's rule).
                let instant = zone(name)?
                    .to_ambiguous_timestamp(civil)
                    .compatible()
                    .map_err(|error| error.to_string())?
                    .as_millisecond();
                Ok((instant > after).then_some(instant))
            }
        }
    }

    /// When `automation` runs next (`FR-AUTO-020`): the earliest of its
    /// schedules after the later of `due`, the time it was last due, and
    /// `now`; its intervals counted from `anchor`, when the server learnt
    /// it (all in ms; with no anchor, from `due`, or `now`). A time missed
    /// while no server ran is run once (`FR-AUTO-023`): the next run after
    /// it is after `now`. `None` when it has no schedule or none has a time
    /// left.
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

    /// The next `count` times `schedule` runs after `now`, for a writer
    /// building it (`FR-AUTO-070`).
    pub fn next_runs(schedule: &Schedule, now: i64, count: usize) -> Result<Vec<i64>, String> {
        let mut runs = Vec::with_capacity(count);
        let mut after = now;
        while runs.len() < count {
            // Counted from now, as the server will when it learns it.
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

    // FR-AUTO-069: one rule, readable, with a time zone where it needs one.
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
        // Only as the editor writes it, in years 1 to 9999.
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

        // FR-AUTO-065: a pattern's times, read in its time zone.
        #[test]
        fn a_cron_pattern_runs_at_its_times_in_its_zone() {
            // Weekdays at 09:00 in Berlin (UTC+1 in winter): Fri 4 Dec 2026,
            // then Mon 7 and Tue 8.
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
            // The last day of each month at 18:00 UTC.
            assert_eq!(
                runs(&cron("0 18 L * *", "UTC"), "2027-01-31T19:00:00Z", 2),
                ["2027-02-28T18:00:00Z", "2027-03-31T18:00:00Z"]
            );
        }

        // FR-AUTO-066: one date and time, once.
        #[test]
        fn a_date_and_time_runs_once() {
            let once = at("2027-01-15T10:00", "Europe/Berlin");
            assert_eq!(
                runs(&once, "2026-12-04T00:00:00Z", 3),
                ["2027-01-15T09:00:00Z"]
            );
            assert!(runs(&once, "2027-01-15T09:00:00Z", 1).is_empty());
        }

        // FR-AUTO-067: on the days the clocks change, a time of day runs once:
        // after the gap, and at the first of two repeated times.
        #[test]
        fn a_time_of_day_runs_once_when_the_clocks_change() {
            // Berlin skips 02:00–03:00 on 28 March 2027.
            assert_eq!(
                runs(
                    &cron("30 2 * * *", "Europe/Berlin"),
                    "2027-03-27T12:00:00Z",
                    3
                ),
                [
                    "2027-03-28T01:00:00Z", // 03:00 CEST, right after the gap
                    "2027-03-29T00:30:00Z",
                    "2027-03-30T00:30:00Z",
                ]
            );
            // And repeats 02:00–03:00 on 31 October 2027: 02:30 runs once.
            assert_eq!(
                runs(
                    &cron("30 2 * * *", "Europe/Berlin"),
                    "2027-10-30T12:00:00Z",
                    2
                ),
                ["2027-10-31T00:30:00Z", "2027-11-01T01:30:00Z"]
            );
            // Every 30 minutes runs at each 30 minutes that exists.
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

        // FR-AUTO-068, FR-AUTO-023: an interval keeps the phase of when the
        // server learnt it, whatever else the automation runs on, and a time
        // missed while no server ran is run once.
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
            // Learnt at 09:20: first at 10:20.
            assert_eq!(
                next_run(&automation, Some(anchor), None, anchor),
                Ok(Some(due))
            );
            // Claimed 7 minutes late: the next is still at :20.
            assert_eq!(
                next_run(&automation, Some(anchor), Some(due), due + 7 * MINUTE),
                Ok(Some(due + HOUR))
            );
            // Three hours missed: once now, then at the :20 after now.
            assert_eq!(
                next_run(
                    &automation,
                    Some(anchor),
                    Some(due),
                    due + 3 * HOUR + 5 * MINUTE
                ),
                Ok(Some(due + 4 * HOUR))
            );
            // A row from before anchors were stored counts from its due time.
            assert_eq!(
                next_run(&automation, None, Some(due), due),
                Ok(Some(due + HOUR))
            );
            // With a pattern beside it, each keeps its own times: a run at
            // 10:30 by the pattern does not move the interval off :20.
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
            // Every 45 minutes beside every 30 still comes due.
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

        // FR-AUTO-067: a date and time the clocks skip is moved on by the
        // gap; one they repeat is the first.
        #[test]
        fn a_date_and_time_in_a_clock_change() {
            assert_eq!(
                runs(
                    &at("2027-03-28T02:30", "Europe/Berlin"),
                    "2027-03-27T00:00:00Z",
                    1
                ),
                ["2027-03-28T01:30:00Z"] // 03:30 CEST
            );
            assert_eq!(
                runs(
                    &at("2027-10-31T02:30", "Europe/Berlin"),
                    "2027-10-30T00:00:00Z",
                    1
                ),
                ["2027-10-31T00:30:00Z"] // 02:30 CEST, the first
            );
        }

        // FR-AUTO-069: a zone the core does not know is said, when it is
        // read and when it is turned into instants.
        #[test]
        fn an_unknown_zone_is_said() {
            let error = next_runs(&cron("0 9 * * *", "Mars/Olympus"), 0, 1).unwrap_err();
            assert!(
                error.contains("not a time zone this version knows"),
                "{error}"
            );
            assert!(cron("0 9 * * *", "Mars/Olympus").rule().is_err());
        }
    }
}
