CREATE TABLE document_automation_recurring_due (
    document_id UUID NOT NULL,
    automation_id TEXT NOT NULL,
    trigger_block_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    due_at TIMESTAMPTZ,
    fired_due_at TIMESTAMPTZ,
    PRIMARY KEY (document_id, automation_id, trigger_block_id, task_id),
    FOREIGN KEY (document_id, automation_id)
        REFERENCES document_automations (document_id, automation_id)
        ON DELETE CASCADE
);

CREATE INDEX document_automation_recurring_due_idx
    ON document_automation_recurring_due (due_at)
    WHERE due_at IS NOT NULL
      AND (fired_due_at IS NULL OR fired_due_at IS DISTINCT FROM due_at);
