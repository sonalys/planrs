# DR-0064: A schedule is an interval, a cron pattern in a time zone, or one date and time; the core computes when it runs, the same on the server, which runs it from the time it was due, and in the browser

Status: accepted (2026-12-04); proof of concept. Amends DR-0062's schedule
(every so many minutes, computed in SQL). DR-0071 (accepted 2026-12-05) amends
it: an automation holds several schedules, each an event of a rule's
header in its own time zone or UTC; an interval runs on the clock of its
zone, with no anchor; and the status is told per schedule.

## Context

DR-0062 gave an automation one kind of schedule, every so many minutes,
and the server computed the next run in SQL (`next_run_at = now +
every_minutes`). Members need richer rules: a time of day, weekdays, a day
of the month (the last one too), a specific date, and cron patterns, read
in their own time zone (`FR-AUTO-065`–`FR-AUTO-070`).

How Temporal schedules work was studied (its `ScheduleSpec`, the
scheduler workflow and its CHASM successor, the PostgreSQL persistence):
a schedule is a union of calendar rules, cron strings, and intervals in
one time zone; the next time is a pure function stepping from the last
nominal time, never from when a run ended; a high-water mark keeps one
nominal time from running twice; missed times older than a catch-up
window are skipped; the timer and the state change are stored in one
transaction so a timer is never lost. Calendar matching there is literal
wall-clock matching, so a 02:30 schedule does not run on the day without
02:30 and runs twice on the day with two.

## Decision

- **Three rules, one trigger kind.** A schedule trigger holds exactly one
  of `every_minutes` (as before), `cron` (five fields: minute, hour, day of
  the month, month, day of the week; `L` for the last day of the month,
  `#` for the nth weekday, as `croner` reads them; the two day fields are
  ANDed only with `+`, otherwise either matches, as in Vixie cron) with a
  `time_zone`, or `at` (a local date and time, `YYYY-MM-DDTHH:MM`) with a
  `time_zone`. Time zones are IANA names (`Europe/Berlin`, `UTC`). The
  editor's presets (every day, weekdays, every week on chosen days, every
  month on a day or the last day, at a time) are stored as cron patterns,
  so the server reads one form; the editor reads a pattern it can show as
  a preset back as that preset, and any other as a pattern.
- **One core computes, everywhere.** The shared crate reads a rule and
  turns it into instants with `croner` and `jiff`, natively on the server
  and in the browser's WASM. Only the server runs schedules; the browser
  computes a rule's next runs to show the writer as it is built
  (`scheduleNextRuns`), offline too and without a round trip, and refuses
  on saving a rule it cannot read, a time zone included (`FR-AUTO-007`,
  `FR-AUTO-069`). Both read only the tz database bundled with `jiff`,
  never the system's, so the times shown are the times run. It costs the
  WASM about 460 KB raw, 140 KB gzip, 100 KB brotli. A stored schedule the
  server cannot turn into instants (an older version saved it) is not run,
  and its status says why.
- **Next run from the due time.** The server computes `next_run_at` in
  Rust when it learns a schedule (from the update's time) and when it
  claims a run (from the run's due time): the first instant of any of the
  automation's rules after the later of the due time and now. A time
  missed while no server ran is run once (`FR-AUTO-023`); an interval
  keeps the phase of its anchor (below), and does not drift by how late
  the claim came. A one-off that has run, or a rule with no instant left,
  has no next run (`next_run_at` is null) and is kept for its status.
- **Daylight saving.** A pattern with one time of day runs once on the
  day the clocks change: at the first minute after a skipped time, and at
  the first of two repeated times (`croner`'s fixed-time rule, with
  `FixedTimeRule::NoWildcard`, so a list of hours counts as fixed times
  too); a pattern with wildcards or steps in the minute or hour runs for
  each matching wall-clock time that exists. A one-off at a skipped time
  is moved on by the gap (02:30 on a day that jumps from 02:00 to 03:00
  runs at 03:30, `jiff`'s compatible rule, as RFC 5545 and Temporal do);
  at a repeated time, the first.
- **An interval has its own anchor.** The server keeps when it learnt a
  definition (`anchor_at`); an interval runs at `anchor + k·interval`, so a
  pattern beside it in the same automation does not move it (every 45
  minutes beside every 30 still comes due). A row stored before has no
  anchor and counts from its due time.
- **A one-off already past** when the server learns it is not run, and
  its status says so: running it late would also re-run old one-offs on a
  copy or when turned on again.
- **Claiming in one transaction.** Due rows are selected `FOR UPDATE SKIP
  LOCKED`, their next times computed in Rust, and written back in one
  statement (`UPDATE … FROM unnest(…)`) in the same transaction before any
  run starts, so two servers never run one due time twice
  (`FR-AUTO-024`). A row that cannot be read is left out, holding up no
  other. A row whose next run cannot be computed runs the time that was
  due, and then keeps its reason and no next run.
- **Read again on start.** A row the server could not schedule (a time
  zone an older version did not know) is read again when the server
  starts; a date that had passed stays as it was.

## Consequences

- **Positive** — the schedules members ask for, in their own time zone,
  with a preview of when they run; no drift for intervals; the next run
  is never computed in SQL, so one function decides it everywhere.
- **Negative** — computing in Rust makes the restore and clone paths read
  definitions they used to only copy; `croner` and `jiff` are new
  dependencies of the core, and the WASM grows by about 100 KB compressed;
  a change to a zone's rules reaches schedules with an update of `jiff`'s
  bundled database, not of the system's.
- **Invariants** — `FR-AUTO-020`–`FR-AUTO-025` hold for every rule; what
  a scheduled run writes still runs nothing (`FR-AUTO-013`); a schedule
  still uses only the page's own properties.
- **Follow-up** — exclusions ("not on holidays"), start and end dates,
  jitter, and an overlap policy are not built; runs are short writes, so
  overlap cannot happen today. The tz database the server reads changes
  with `jiff`: a zone rule change applies from the next claim after the
  update. While an older server still runs beside a newer one after the
  migration, it would set a pattern's or a date's next run to nothing (it
  adds `every_minutes`, now null, to the time): deploy without a mixed
  fleet.

## Alternatives considered

- **Temporal's structured calendar specs as the stored form** — more
  fields than the editor needs, and they cannot say "last day of the
  month"; a cron pattern with `L` and `#` can, and is what members paste.
- **RFC 5545 recurrence rules (`rrule`)** — expressive, but the crate
  depends on `chrono-tz`, whose repository is archived and whose zone data
  is frozen into the binary.
- **Computing only on the server, the editor asking it** (built first) —
  no preview offline, a round trip and a wait at every change, and a
  second path (an endpoint) for what one function answers; the server's
  system tz database could also differ from the one a device would use.
- **The system tz database on the server** — current zone rules without
  an update, but a device and the server could disagree on an instant.
- **Literal wall-clock matching for daylight saving (Temporal)** — a daily
  02:30 automation would skip a day and run twice on another; members
  expect it to run once a day.

## Code anchors

- `crates/planrs-automation/src/schedule.rs` — the rules, their checks,
  and their next instants.
- `src/ports/repository.rs` (`scheduled_automations`, `next_scheduled_run`)
  and the adapters' projection and claim — where the next run is computed.
- `src/controller/automations.rs` — the scheduler; `scheduleNextRuns` in
  `src/crdt.rs` — the browser's preview.
- `crates/planrs-automation` tests (`schedule.rs`), `src/controller/automations_tests.rs`,
  `tests/postgres_repository.rs` — the evidence.
