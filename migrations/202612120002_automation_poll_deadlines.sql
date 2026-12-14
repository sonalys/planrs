CREATE TABLE document_automation_poll_deadlines (
    document_id UUID NOT NULL,
    automation_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    deadline_at TIMESTAMPTZ,
    source_document_id UUID,
    source_property TEXT,
    fired_deadline_at TIMESTAMPTZ,
    PRIMARY KEY (document_id, automation_id, block_id),
    FOREIGN KEY (document_id, automation_id)
        REFERENCES document_automations (document_id, automation_id)
        ON DELETE CASCADE
);

CREATE INDEX document_automation_poll_deadlines_due_idx
    ON document_automation_poll_deadlines (deadline_at)
    WHERE deadline_at IS NOT NULL
      AND (fired_deadline_at IS NULL OR fired_deadline_at IS DISTINCT FROM deadline_at);

CREATE INDEX document_automation_poll_deadlines_source_idx
    ON document_automation_poll_deadlines (source_document_id)
    WHERE source_document_id IS NOT NULL;
