ALTER TABLE document_triggers
    ADD COLUMN metadata_json JSONB;

CREATE INDEX document_triggers_recurring_due_idx
    ON document_triggers (fire_at, document_id)
    WHERE trigger_kind = 'recurring.task_due' AND fire_at IS NOT NULL;

UPDATE document_trigger_index i
SET indexed = false
WHERE EXISTS (
    SELECT 1
    FROM document_triggers t
    WHERE t.document_id = i.document_id
      AND t.trigger_kind = 'recurring.task_due'
      AND t.metadata_json IS NULL
);
