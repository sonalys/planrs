//! A rule's header (DR-0071 decision 2, package T1): its events, read from
//! the Rhai its document generates (DR-0074), on the checker's own reader.
//!
//! ```text
//! header   := event ("," event)*                     at most 8, counted once each
//! event    := CHIP ".changed"                         any change of the value
//!           | CHIP "." FIELD ".changed"               that field of any entry or row
//!           | CHIP ("." KEY)+ ".changed"              a value inside a dictionary
//!           | CHIP ".added" | CHIP ".removed"         entries, rows, items, or keys
//!           | "schedule(" STRING ("," ZONE)? ")"      a cron pattern (DR-0064)
//!           | "every(" DURATION ("," ZONE)? ")"       an interval on the clock
//!           | "at(" STRING ("," ZONE)? ")"            "2026-12-24 10:00", once
//! FIELD    := "checked" | "label" | COLUMN            a checklist's field, a table's column chip
//! KEY      := NAME                                    a dictionary property's key
//! DURATION := (INT "*")? "time." ("minute" | "hour" | "day" | "week")
//!           | "time.duration(" STRING ")"             whole minutes, 1 to 525,600
//! ZONE     := STRING                                  an IANA name; UTC when left out
//! ```
//!
//! A chip is DR-0070's name of ids, which a `value` node generates. An
//! event names a value of the automation's own page only
//! (`FR-AUTO-155`); what a value's kind has decides its events
//! (`FR-AUTO-156`): a checklist or a table (a list of objects) has its
//! entries' or rows' fields and `.added` and `.removed`, a list or a
//! dictionary property `.added` and `.removed` (a dictionary also its
//! keys), and a single value only `.changed`. The value's type is the one
//! the checker is given for its chip ([`Env`]); a chip it lacks is a
//! missing value (`FR-AUTO-123`).
//!
//! [`read_header`] reads generated Rhai, its problems in its UTF-16 units;
//! [`check_header`] reads a document, its problems in the document's
//! positions (DR-0074 decision 3), through the span map, after the limits
//! and the two-way check.

use std::ops::Range;

use planrs_richtext::expression::Expression;

use super::check::is_chip;
use super::document::{Generated, generate, within_limits};
use super::parser::{Expr, Kind, parse};
use super::scan::{column_chip, value_chip};
use super::scope::{Parts, Rule};
use super::times::parse_duration;
use crate::dsl::{Diagnostic, Env, Severity, Type};
use crate::schedule::{AT_FORMAT, MAX_SCHEDULE_MINUTES, MIN_SCHEDULE_MINUTES, Schedule};

/// How many events a header holds at most, each counted once
/// (`FR-AUTO-152`).
pub const MAX_EVENTS: usize = 8;

/// The minutes of a day, which an interval shorter than one must divide
/// and one longer must be a whole number of (`FR-AUTO-178`).
const DAY_MINUTES: u32 = 1_440;

/// One event of a header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// The value reads otherwise: all of it, one field of its entries or
    /// rows (`checked`, `label`, or a column chip), or the value inside a
    /// dictionary at its keys.
    Changed {
        value: String,
        field: Option<String>,
        keys: Vec<String>,
    },
    /// The value gained entries, rows, items, or keys.
    Added { value: String },
    /// The value lost entries, rows, items, or keys.
    Removed { value: String },
    /// A schedule.
    Schedule(Timing),
}

impl Event {
    /// The value (its generated name) an event of a value is on; none for
    /// a schedule.
    #[must_use]
    pub fn value(&self) -> Option<&str> {
        match self {
            Self::Changed { value, .. } | Self::Added { value } | Self::Removed { value } => {
                Some(value)
            }
            Self::Schedule(_) => None,
        }
    }
}

/// When a schedule of a header is due, and the zone it is read in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Timing {
    pub when: When,
    /// The IANA zone it names; none for UTC, left out (`FR-AUTO-176`).
    pub zone: Option<String>,
}

/// What a schedule names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum When {
    /// A five-field cron pattern (DR-0064).
    Cron(String),
    /// Every so many minutes on the clock of the zone (`FR-AUTO-177`).
    Every(u32),
    /// Once, at a local date and time ([`AT_FORMAT`]).
    At(String),
}

impl Timing {
    /// Whether it is read in a zone other than UTC (`FR-AUTO-201`).
    #[must_use]
    pub fn zoned(&self) -> bool {
        self.zone.as_deref().is_some_and(|zone| zone != "UTC")
    }
}

/// A header, read: its distinct events, in the order written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub events: Vec<Event>,
}

impl Header {
    /// The value every event is on, when there is one: its scope
    /// (DR-0071 decision 4); none when it names two values or a schedule.
    #[must_use]
    pub fn scope(&self) -> Option<&str> {
        let mut values = self.events.iter().map(Event::value);
        let first = values.next()??;
        values.all(|value| value == Some(first)).then_some(first)
    }

    /// Whether a schedule is among its events.
    #[must_use]
    pub fn has_schedule(&self) -> bool {
        self.events
            .iter()
            .any(|event| matches!(event, Event::Schedule(_)))
    }

    /// The rule its body is checked in (DR-0071 decision 4): its scope,
    /// whether it holds a schedule, and whether one is in a zone other
    /// than UTC.
    #[must_use]
    pub fn rule(&self) -> Rule {
        Rule {
            scope: self.scope().map(str::to_owned),
            schedule: self.has_schedule(),
            zoned: self.events.iter().any(
                |event| matches!(event, Event::Schedule(timing) if timing.zoned()),
            ),
            item: None,
            formula: false,
        }
    }
}

/// What a header is read with: the values' types by their generated
/// names, the automation's page, and the clock (ms since the epoch) an
/// `at` is compared with (`FR-AUTO-180`).
#[derive(Clone, Copy, Debug)]
pub struct HeaderContext<'a> {
    pub env: &'a Env,
    /// The id of the automation's page, with its hyphens.
    pub page: &'a str,
    pub now: i64,
}

/// What [`read_header`] and [`check_header`] find: the header when it is
/// sound, and the problems and warnings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeaderCheck {
    pub header: Option<Header>,
    pub diagnostics: Vec<Diagnostic>,
}

/// The forms an event takes, for a refusal (`FR-AUTO-153`).
const FORMS: &str = "an event is a value's .changed, .added, or .removed, a field's \
                     .changed (#Tasks.checked.changed), a dictionary's value by its keys \
                     (#Meta.owner.changed), schedule(\"<pattern>\"), every(<interval>), or \
                     at(\"<date> <time>\")";

/// Reads the header `rhai` (generated, or written), each problem in its
/// UTF-16 units.
#[must_use]
pub fn read_header(rhai: &str, context: HeaderContext<'_>) -> HeaderCheck {
    let mut diagnostics = Vec::new();
    let length = super::tokens::Chars::new(rhai).offset(usize::MAX);
    let refuse = |from: usize, to: usize, message: String| Diagnostic {
        from,
        to,
        severity: Severity::Error,
        message,
    };
    if rhai.trim().is_empty() {
        diagnostics.push(refuse(
            0,
            length,
            format!("A header names at least one event: {FORMS}"),
        ));
        return HeaderCheck {
            header: None,
            diagnostics,
        };
    }
    // The events are read as the items of a list, one unit to the right.
    let Some(Expr {
        kind: Kind::List(items),
        ..
    }) = parse(&format!("[{rhai}]"))
    else {
        diagnostics.push(refuse(
            0,
            length,
            format!("This header is not read: write its events separated by commas; {FORMS}"),
        ));
        return HeaderCheck {
            header: None,
            diagnostics,
        };
    };
    let mut events: Vec<Event> = Vec::new();
    let mut sound = true;
    for item in &items {
        let at = item.from.saturating_sub(1)..item.to.saturating_sub(1);
        match event(item, context) {
            Ok((event, warning)) => {
                if let Some(message) = warning {
                    diagnostics.push(Diagnostic {
                        from: at.start,
                        to: at.end,
                        severity: Severity::Warning,
                        message,
                    });
                }
                // FR-AUTO-154: counted once, warned at the second.
                if events.contains(&event) {
                    diagnostics.push(Diagnostic {
                        from: at.start,
                        to: at.end,
                        severity: Severity::Warning,
                        message: "This event is written twice; it is counted once".to_owned(),
                    });
                } else {
                    events.push(event);
                }
            }
            Err((place, message)) => {
                sound = false;
                let place = place.map_or(at, |place| {
                    place.start.saturating_sub(1)..place.end.saturating_sub(1)
                });
                diagnostics.push(refuse(place.start, place.end, message));
            }
        }
    }
    if events.len() > MAX_EVENTS {
        sound = false;
        diagnostics.push(refuse(
            0,
            length,
            format!(
                "A header names at most {MAX_EVENTS} events; this one names {}",
                events.len()
            ),
        ));
    }
    if items.is_empty() {
        sound = false;
        diagnostics.push(refuse(
            0,
            length,
            format!("A header names at least one event: {FORMS}"),
        ));
    }
    diagnostics.sort_by_key(|diagnostic| (diagnostic.from, diagnostic.to));
    HeaderCheck {
        header: sound.then_some(Header { events }),
        diagnostics,
    }
}

/// Checks a header's document (DR-0074): its limits, the two-way check of
/// its nodes, then [`read_header`] on its Rhai, every problem in its
/// positions. A header is code: a template is no header.
#[must_use]
pub fn check_header(document: &Expression, context: HeaderContext<'_>) -> HeaderCheck {
    let refused = |message: String| HeaderCheck {
        header: None,
        diagnostics: vec![Diagnostic {
            from: 0,
            to: 0,
            severity: Severity::Error,
            message,
        }],
    };
    if let Err(limit) = within_limits(document) {
        return refused(limit.message());
    }
    if matches!(document, Expression::Template(_)) {
        return refused(format!("A header is no text: {FORMS}"));
    }
    let generated = generate(document, None);
    let mut diagnostics: Vec<Diagnostic> = generated
        .problems()
        .into_iter()
        .map(|problem| Diagnostic {
            from: problem.from,
            to: problem.to,
            severity: Severity::Error,
            message: problem.kind.message(),
        })
        .collect();
    let faulty = !diagnostics.is_empty();
    let read = read_header(&generated.rhai, context);
    diagnostics.extend(placed(&generated, read.diagnostics, &diagnostics.clone()));
    diagnostics.sort_by_key(|diagnostic| (diagnostic.from, diagnostic.to));
    HeaderCheck {
        header: read.header.filter(|_| !faulty),
        diagnostics,
    }
}

/// `diagnostics` of `generated`'s Rhai in its document's positions, less
/// those at a place one of `known` already tells.
pub(super) fn placed(
    generated: &Generated,
    diagnostics: Vec<Diagnostic>,
    known: &[Diagnostic],
) -> Vec<Diagnostic> {
    diagnostics
        .into_iter()
        .filter_map(|diagnostic| {
            let at = generated.positions(diagnostic.from..diagnostic.to);
            let told = known.iter().any(|known| {
                (known.from..known.to) == at || known.from < at.end && at.start < known.to
            });
            (!told).then_some(Diagnostic {
                from: at.start,
                to: at.end,
                ..diagnostic
            })
        })
        .collect()
}

/// A refusal of an event: where (the whole event when none), and why.
type Refusal = (Option<Range<usize>>, String);

/// One event of a header, with a warning when it has one.
fn event(item: &Expr, context: HeaderContext<'_>) -> Result<(Event, Option<String>), Refusal> {
    let whole = || (None, format!("This is no event: {FORMS}"));
    match &item.kind {
        Kind::Field { receiver, field } => {
            let kind = field.text.as_str();
            if !matches!(kind, "changed" | "added" | "removed") {
                return Err(whole());
            }
            // The chip, and the names after it, in order.
            let mut path = Vec::new();
            let mut at = receiver.as_ref();
            while let Kind::Field { receiver, field } = &at.kind {
                path.push(field);
                at = receiver;
            }
            path.reverse();
            let Kind::Name(chip) = &at.kind else {
                return Err(whole());
            };
            let Some(address) = value_chip(&chip.text) else {
                return Err(whole());
            };
            let chip_at = Some(chip.from..chip.to);
            if address.document != context.page {
                return Err((
                    chip_at,
                    "A rule starts only on values of its own page: this value is another \
                     page's. Read it inside the rule instead: there it is read, never watched"
                        .to_owned(),
                ));
            }
            let Some(ty) = context.env.get(&chip.text) else {
                return Err((
                    chip_at,
                    "This value is missing: it is no longer there; pick it again with #"
                        .to_owned(),
                ));
            };
            let parts = Parts::of(ty);
            let value = chip.text.clone();
            let has = parts.events();
            let Some((first, rest)) = path.split_first() else {
                return Ok((
                    match kind {
                        "changed" => Event::Changed {
                            value,
                            field: None,
                            keys: Vec::new(),
                        },
                        _ if parts == Parts::Single => {
                            return Err((
                                Some(field.from..field.to),
                                format!(
                                    "A single value gains and loses nothing: its event is {has}"
                                ),
                            ));
                        }
                        "added" => Event::Added { value },
                        _ => Event::Removed { value },
                    },
                    None,
                ));
            };
            let names = first.from..path.last().map_or(first.to, |last| last.to);
            match (parts, ty) {
                (Parts::Entries, Type::List { item: Some(item) }) => {
                    let Type::Record { fields } = item.as_ref() else {
                        return Err(whole());
                    };
                    if !rest.is_empty() {
                        return Err((
                            Some(names),
                            format!("An entry's or a row's field is named once: its events are {has}"),
                        ));
                    }
                    if !fields.contains_key(&first.text) {
                        let message = if column_chip(&first.text).is_some() {
                            "This column is missing: it is no longer there; pick it again with #"
                                .to_owned()
                        } else {
                            format!("Its entries have no field ‘{}’: its events are {has}", first.text)
                        };
                        return Err((Some(first.from..first.to), message));
                    }
                    if kind != "changed" {
                        return Err((
                            Some(field.from..field.to),
                            "A field of the entries or rows only changes: write .changed after it"
                                .to_owned(),
                        ));
                    }
                    Ok((
                        Event::Changed {
                            value,
                            field: Some(first.text.clone()),
                            keys: Vec::new(),
                        },
                        None,
                    ))
                }
                (Parts::Keys, _) => {
                    if let Some(chip) = path.iter().find(|key| is_chip(&key.text)) {
                        return Err((
                            Some(chip.from..chip.to),
                            "A dictionary's key is a name, not a value picked with #".to_owned(),
                        ));
                    }
                    if kind != "changed" {
                        return Err((
                            Some(field.from..field.to),
                            "A value inside a dictionary gains and loses nothing: write .changed \
                             after its keys"
                                .to_owned(),
                        ));
                    }
                    Ok((
                        Event::Changed {
                            value,
                            field: None,
                            keys: path.iter().map(|key| key.text.clone()).collect(),
                        },
                        None,
                    ))
                }
                _ => Err((
                    Some(names),
                    format!("Only a checklist or a table has fields to name here: its events are {has}"),
                )),
            }
        }
        Kind::Call {
            function,
            args,
            method: false,
        } if matches!(function.text.as_str(), "schedule" | "every" | "at") => {
            schedule(&function.text, args, context).map(|(timing, warning)| (Event::Schedule(timing), warning))
        }
        _ => Err(whole()),
    }
}

/// The text of a string literal.
fn literal(arg: &Expr) -> Option<&str> {
    match &arg.kind {
        Kind::Str(text) => Some(text),
        _ => None,
    }
}

/// A schedule's event, with a warning for an `at` already past
/// (`FR-AUTO-180`).
fn schedule(
    function: &str,
    args: &[Expr],
    context: HeaderContext<'_>,
) -> Result<(Timing, Option<String>), Refusal> {
    let (first, zone) = match args {
        [first] => (first, None),
        [first, zone] => (first, Some(zone)),
        _ => {
            return Err((
                None,
                format!("{function}( takes what it names and, after a comma, a time zone"),
            ));
        }
    };
    let zone = match zone {
        None => None,
        Some(arg) => {
            let Some(name) = literal(arg) else {
                return Err((
                    Some(arg.from..arg.to),
                    "A time zone is written as text: \"Europe/Lisbon\"".to_owned(),
                ));
            };
            // The zone is read as a pattern's is.
            Schedule {
                cron: Some("* * * * *".to_owned()),
                time_zone: Some(name.to_owned()),
                ..Schedule::default()
            }
            .rule()
            .map_err(|error| (Some(arg.from..arg.to), format!("The time zone {error}")))?;
            Some(name.to_owned())
        }
    };
    let at = || Some(first.from..first.to);
    let when = match function {
        "schedule" => {
            let pattern = literal(first).ok_or_else(|| {
                (at(), "schedule( takes a cron pattern as text: schedule(\"0 9 * * 1-5\")".to_owned())
            })?;
            crate::schedule::parse_cron(pattern.trim())
                .map_err(|error| (at(), format!("The pattern {error}")))?;
            When::Cron(pattern.trim().to_owned())
        }
        "at" => {
            let text = literal(first).ok_or_else(|| {
                (at(), "at( takes a date and a time as text: at(\"2026-12-24 10:00\")".to_owned())
            })?;
            let local = chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M")
                .or_else(|_| chrono::NaiveDateTime::parse_from_str(text, AT_FORMAT))
                .ok()
                .filter(|local| (1..=9999).contains(&chrono::Datelike::year(local)))
                .ok_or_else(|| {
                    (at(), format!("‘{text}’ is no date and time like 2026-12-24 10:00"))
                })?;
            When::At(local.format(AT_FORMAT).to_string())
        }
        _ => {
            let minutes = minutes(first).ok_or_else(|| {
                (
                    at(),
                    "every( takes a whole number of minutes, hours, days, or weeks: \
                     every(time.day), every(30 * time.minute), or every(time.duration(\"90m\"))"
                        .to_owned(),
                )
            })?;
            if !(MIN_SCHEDULE_MINUTES..=MAX_SCHEDULE_MINUTES).contains(&minutes) {
                return Err((
                    at(),
                    format!(
                        "every( runs every {MIN_SCHEDULE_MINUTES} to {MAX_SCHEDULE_MINUTES} minutes"
                    ),
                ));
            }
            // FR-AUTO-178: on the clock, so within a day it divides a day,
            // and past one it is whole days.
            let fits = if minutes < DAY_MINUTES {
                DAY_MINUTES % minutes == 0
            } else {
                minutes % DAY_MINUTES == 0
            };
            if !fits {
                return Err((
                    at(),
                    "every( runs on the clock: an interval shorter than a day must divide a \
                     day, and a longer one must be whole days. Write a cron pattern instead: \
                     schedule(\"<pattern>\")"
                        .to_owned(),
                ));
            }
            When::Every(minutes)
        }
    };
    let warning = match &when {
        // FR-AUTO-180: an `at` already past never runs.
        When::At(local) => {
            let once = Schedule {
                at: Some(local.clone()),
                time_zone: Some(zone.clone().unwrap_or_else(|| "UTC".to_owned())),
                ..Schedule::default()
            };
            crate::schedule::next_runs(&once, context.now, 1)
                .is_ok_and(|runs| runs.is_empty())
                .then(|| "This date and time is already past: this event will not run".to_owned())
        }
        _ => None,
    };
    Ok((Timing { when, zone }, warning))
}

/// The minutes of `[n *] time.<unit>`, `time.<unit> * n`, or
/// `time.duration("…")` of whole minutes.
fn minutes(expr: &Expr) -> Option<u32> {
    let unit = |expr: &Expr| -> Option<i64> {
        let Kind::Field { receiver, field } = &expr.kind else {
            return None;
        };
        if !matches!(&receiver.kind, Kind::Name(name) if name.text == "time") {
            return None;
        }
        Some(match field.text.as_str() {
            "minute" => 1,
            "hour" => 60,
            "day" => 1_440,
            "week" => 10_080,
            _ => return None,
        })
    };
    let total = match &expr.kind {
        Kind::Binary {
            op: "*",
            left,
            right,
        } => match (&left.kind, &right.kind) {
            (Kind::Int(count), _) => count.checked_mul(unit(right)?)?,
            (_, Kind::Int(count)) => count.checked_mul(unit(left)?)?,
            _ => return None,
        },
        Kind::Call {
            function,
            args,
            method: true,
        } if function.text == "duration" => match args.as_slice() {
            [package, text] if matches!(&package.kind, Kind::Name(name) if name.text == "time") => {
                let millis = parse_duration(literal(text)?)?.millis();
                (millis % 60_000 == 0).then_some(millis / 60_000)?
            }
            _ => return None,
        },
        _ => unit(expr)?,
    };
    u32::try_from(total).ok()
}
