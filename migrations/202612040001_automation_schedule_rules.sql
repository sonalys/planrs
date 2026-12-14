ALTER TABLE document_automations
    ALTER COLUMN every_minutes DROP NOT NULL,
    ALTER COLUMN next_run_at DROP NOT NULL,
    ADD COLUMN schedule_error TEXT,
    ADD COLUMN anchor_at TIMESTAMPTZ;
