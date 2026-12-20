DROP INDEX IF EXISTS dpv_name_text_idx;

CREATE INDEX dpv_name_text_idx
    ON document_property_values (
        prop_name_lower COLLATE "C",
        left(text_val_lower, 256) COLLATE "C",
        document_id
    )
    WHERE text_val_lower IS NOT NULL;

DROP INDEX IF EXISTS dpv_name_ref_idx;

CREATE INDEX dpv_name_ref_idx
    ON document_property_values (
        prop_name_lower COLLATE "C",
        left(ref_val, 256) COLLATE "C",
        document_id
    )
    WHERE ref_val IS NOT NULL;

DROP INDEX IF EXISTS document_triggers_due_idx;

CREATE INDEX document_triggers_due_idx
    ON document_triggers (fire_at, document_id)
    WHERE fire_at IS NOT NULL
      AND (last_fired_occurrence_key IS NULL
           OR last_fired_occurrence_key IS DISTINCT FROM occurrence_key)
      AND (occurrence_key IS NOT NULL OR last_fired_at IS NULL);
