UPDATE document_trigger_index i
SET indexed = false
WHERE EXISTS (
    SELECT 1
    FROM document_triggers t
    WHERE t.document_id = i.document_id
      AND t.trigger_kind = 'recurring.task_due'
      AND (t.metadata_json IS NULL OR NOT (t.metadata_json ? 'schedule_summary'))
);
