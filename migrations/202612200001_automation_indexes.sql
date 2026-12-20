DROP INDEX IF EXISTS document_automations_next_run_idx;

CREATE INDEX IF NOT EXISTS document_automations_next_run_idx
    ON document_automations (next_run_at, document_id, automation_id)
    WHERE next_run_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS document_automations_schedule_error_idx
    ON document_automations (document_id, automation_id)
    WHERE schedule_error IS NOT NULL;

DROP INDEX IF EXISTS document_triggers_recurring_due_idx;

CREATE INDEX IF NOT EXISTS document_triggers_recurring_due_idx
    ON document_triggers (fire_at, document_id, owner_id)
    WHERE trigger_kind = 'recurring.task_due' AND fire_at IS NOT NULL;
