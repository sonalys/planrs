-- Richer schedules (DR-0064, FR-AUTO-065–FR-AUTO-069): a schedule is an
-- interval, a cron pattern in a time zone, or one date and time. The server
-- computes the next run in Rust from the definition, no longer in SQL from
-- `every_minutes`, which is kept as the shortest interval when there is
-- one. `next_run_at` is null when no schedule has a time left (a date that
-- has run) or the server cannot read one; `schedule_error` says why.
-- `anchor_at` is when the server learnt the definition: an interval runs a
-- whole number of intervals after it, whatever else the automation runs on
-- (FR-AUTO-068); a row from before has none and counts from its due time.
ALTER TABLE document_automations
    ALTER COLUMN every_minutes DROP NOT NULL,
    ALTER COLUMN next_run_at DROP NOT NULL,
    ADD COLUMN schedule_error TEXT,
    ADD COLUMN anchor_at TIMESTAMPTZ;
