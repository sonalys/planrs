CREATE TABLE live_documents (
    document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE
);

INSERT INTO live_documents (document_id)
SELECT id
FROM documents
WHERE deleted_at IS NULL
ON CONFLICT (document_id) DO NOTHING;

CREATE OR REPLACE FUNCTION guard_live_document()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM documents
        WHERE id = NEW.document_id
          AND deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'document % is soft-deleted and cannot be active in live_documents', NEW.document_id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER live_documents_guard
    BEFORE INSERT OR UPDATE ON live_documents
    FOR EACH ROW
    EXECUTE FUNCTION guard_live_document();

CREATE OR REPLACE FUNCTION sync_live_documents_insert_stmt()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO live_documents (document_id)
    SELECT d.id
    FROM new_docs d
    WHERE d.deleted_at IS NULL
    ON CONFLICT (document_id) DO NOTHING;
    RETURN NULL;
END;
$$;

CREATE TRIGGER documents_sync_live_documents_insert
    AFTER INSERT ON documents
    REFERENCING NEW TABLE AS new_docs
    FOR EACH STATEMENT
    EXECUTE FUNCTION sync_live_documents_insert_stmt();

CREATE OR REPLACE FUNCTION sync_live_documents_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.deleted_at IS NULL THEN
        INSERT INTO live_documents (document_id)
        VALUES (NEW.id)
        ON CONFLICT (document_id) DO NOTHING;
    ELSE
        DELETE FROM live_documents
        WHERE document_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER documents_sync_live_documents_update
    AFTER UPDATE OF deleted_at ON documents
    FOR EACH ROW
    WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
    EXECUTE FUNCTION sync_live_documents_update();

CREATE TABLE active_automation_schedules (
    document_id UUID NOT NULL REFERENCES live_documents(document_id) ON DELETE CASCADE,
    automation_id TEXT NOT NULL,
    next_run_at TIMESTAMPTZ,
    schedule_error TEXT,
    PRIMARY KEY (document_id, automation_id),
    FOREIGN KEY (document_id, automation_id)
        REFERENCES document_automations (document_id, automation_id)
        ON DELETE CASCADE,
    CONSTRAINT active_automation_schedules_state_check
        CHECK (next_run_at IS NOT NULL OR schedule_error IS NOT NULL)
) WITH (fillfactor = 85);

INSERT INTO active_automation_schedules (document_id, automation_id, next_run_at, schedule_error)
SELECT a.document_id, a.automation_id, a.next_run_at, a.schedule_error
FROM document_automations a
JOIN live_documents ld ON ld.document_id = a.document_id
WHERE a.next_run_at IS NOT NULL OR a.schedule_error IS NOT NULL
ON CONFLICT (document_id, automation_id) DO NOTHING;

CREATE INDEX active_automation_schedules_next_run_idx
    ON active_automation_schedules (next_run_at, document_id, automation_id)
    WHERE next_run_at IS NOT NULL;

CREATE INDEX active_automation_schedules_error_idx
    ON active_automation_schedules (document_id, automation_id)
    WHERE schedule_error IS NOT NULL;

DROP INDEX IF EXISTS document_automations_next_run_idx;
DROP INDEX IF EXISTS document_automations_schedule_error_idx;

ALTER TABLE document_automations
    DROP COLUMN next_run_at,
    DROP COLUMN schedule_error;

DELETE FROM automation_trigger_subscriptions s
WHERE NOT EXISTS (
    SELECT 1
    FROM live_documents ld
    WHERE ld.document_id = s.document_id
);

ALTER TABLE automation_trigger_subscriptions
    ADD CONSTRAINT automation_trigger_subscriptions_live_document_fkey
    FOREIGN KEY (document_id)
    REFERENCES live_documents(document_id)
    ON DELETE CASCADE;

CREATE TABLE document_trigger_firings (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    owner_kind TEXT NOT NULL CHECK (owner_kind IN ('block', 'property', 'automation', 'plugin')),
    owner_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    slot_key TEXT NOT NULL DEFAULT '',
    last_fired_occurrence_key TEXT,
    last_fired_at TIMESTAMPTZ,
    PRIMARY KEY (document_id, owner_kind, owner_id, trigger_kind, slot_key),
    CONSTRAINT document_trigger_firings_state_check
        CHECK (last_fired_occurrence_key IS NOT NULL OR last_fired_at IS NOT NULL)
);

INSERT INTO document_trigger_firings (
    document_id, owner_kind, owner_id, trigger_kind, slot_key,
    last_fired_occurrence_key, last_fired_at
)
SELECT
    document_id, owner_kind, owner_id, trigger_kind, slot_key,
    last_fired_occurrence_key, last_fired_at
FROM document_triggers
WHERE last_fired_occurrence_key IS NOT NULL
   OR last_fired_at IS NOT NULL
ON CONFLICT (document_id, owner_kind, owner_id, trigger_kind, slot_key) DO NOTHING;

DELETE FROM document_trigger_index i
WHERE NOT EXISTS (
    SELECT 1
    FROM live_documents ld
    WHERE ld.document_id = i.document_id
);

DELETE FROM document_trigger_owners o
WHERE NOT EXISTS (
    SELECT 1
    FROM live_documents ld
    WHERE ld.document_id = o.document_id
);

DELETE FROM document_triggers t
WHERE NOT EXISTS (
    SELECT 1
    FROM live_documents ld
    WHERE ld.document_id = t.document_id
);

ALTER TABLE document_trigger_index
    DROP CONSTRAINT IF EXISTS document_trigger_index_document_id_fkey,
    ADD CONSTRAINT document_trigger_index_document_id_fkey
        FOREIGN KEY (document_id)
        REFERENCES live_documents(document_id)
        ON DELETE CASCADE;

ALTER TABLE document_trigger_owners
    DROP CONSTRAINT IF EXISTS document_trigger_owners_document_id_fkey,
    ADD CONSTRAINT document_trigger_owners_document_id_fkey
        FOREIGN KEY (document_id)
        REFERENCES live_documents(document_id)
        ON DELETE CASCADE;

ALTER TABLE document_triggers
    ADD CONSTRAINT document_triggers_live_document_fkey
        FOREIGN KEY (document_id)
        REFERENCES live_documents(document_id)
        ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION sync_document_trigger_firings()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.last_fired_occurrence_key IS NULL AND NEW.last_fired_at IS NULL THEN
        DELETE FROM document_trigger_firings
        WHERE document_id = NEW.document_id
          AND owner_kind = NEW.owner_kind
          AND owner_id = NEW.owner_id
          AND trigger_kind = NEW.trigger_kind
          AND slot_key = NEW.slot_key;
    ELSE
        INSERT INTO document_trigger_firings (
            document_id, owner_kind, owner_id, trigger_kind, slot_key,
            last_fired_occurrence_key, last_fired_at
        )
        VALUES (
            NEW.document_id, NEW.owner_kind, NEW.owner_id, NEW.trigger_kind, NEW.slot_key,
            NEW.last_fired_occurrence_key, NEW.last_fired_at
        )
        ON CONFLICT (document_id, owner_kind, owner_id, trigger_kind, slot_key) DO UPDATE SET
            last_fired_occurrence_key = EXCLUDED.last_fired_occurrence_key,
            last_fired_at = EXCLUDED.last_fired_at
        WHERE document_trigger_firings.last_fired_occurrence_key IS DISTINCT FROM EXCLUDED.last_fired_occurrence_key
           OR document_trigger_firings.last_fired_at IS DISTINCT FROM EXCLUDED.last_fired_at;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER document_triggers_sync_firings_insert
    AFTER INSERT ON document_triggers
    FOR EACH ROW
    WHEN (NEW.last_fired_occurrence_key IS NOT NULL OR NEW.last_fired_at IS NOT NULL)
    EXECUTE FUNCTION sync_document_trigger_firings();

CREATE TRIGGER document_triggers_sync_firings_update
    AFTER UPDATE OF last_fired_occurrence_key, last_fired_at ON document_triggers
    FOR EACH ROW
    WHEN (
        OLD.last_fired_occurrence_key IS DISTINCT FROM NEW.last_fired_occurrence_key
        OR OLD.last_fired_at IS DISTINCT FROM NEW.last_fired_at
    )
    EXECUTE FUNCTION sync_document_trigger_firings();

CREATE OR REPLACE FUNCTION clear_triggers_for_dead_dependency_sources()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE document_triggers t
    SET fire_at = NULL,
        occurrence_key = NULL,
        last_fired_occurrence_key = NULL,
        updated_at = now()
    WHERE t.document_id <> OLD.document_id
      AND (
          t.fire_at IS NOT NULL
          OR t.occurrence_key IS NOT NULL
          OR t.last_fired_occurrence_key IS NOT NULL
      )
      AND EXISTS (
          SELECT 1
          FROM live_documents self_ld
          WHERE self_ld.document_id = t.document_id
      )
      AND EXISTS (
          SELECT 1
          FROM document_trigger_dependencies d
          WHERE d.document_id = t.document_id
            AND d.owner_kind = t.owner_kind
            AND d.owner_id = t.owner_id
            AND d.trigger_kind = t.trigger_kind
            AND d.slot_key = t.slot_key
            AND d.source_document_id = OLD.document_id
      )
      AND NOT EXISTS (
          SELECT 1
          FROM document_trigger_dependencies d
          JOIN live_documents ld ON ld.document_id = d.source_document_id
          WHERE d.document_id = t.document_id
            AND d.owner_kind = t.owner_kind
            AND d.owner_id = t.owner_id
            AND d.trigger_kind = t.trigger_kind
            AND d.slot_key = t.slot_key
      );
    RETURN OLD;
END;
$$;

CREATE TRIGGER live_documents_clear_dependent_triggers
    AFTER DELETE ON live_documents
    FOR EACH ROW
    EXECUTE FUNCTION clear_triggers_for_dead_dependency_sources();

CREATE OR REPLACE FUNCTION try_parse_uuid(raw TEXT)
RETURNS UUID
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
BEGIN
    IF raw IS NULL OR btrim(raw) = '' THEN
        RETURN NULL;
    END IF;
    RETURN btrim(raw)::uuid;
EXCEPTION WHEN invalid_text_representation THEN
    RETURN NULL;
END;
$$;

DELETE FROM user_notifications n
WHERE (
    n.document_id IS NOT NULL
    AND NOT EXISTS (
        SELECT 1
        FROM live_documents ld
        WHERE ld.document_id = n.document_id
    )
) OR (
    n.document_id IS NULL
    AND n.kind IN ('mention', 'comment_reply', 'recurring_task_due', 'automation')
);

ALTER TABLE user_notifications
    DROP CONSTRAINT IF EXISTS user_notifications_document_id_fkey,
    ADD CONSTRAINT user_notifications_document_id_fkey
        FOREIGN KEY (document_id)
        REFERENCES live_documents(document_id)
        ON DELETE CASCADE,
    ADD CONSTRAINT user_notifications_document_required_check
        CHECK (
            kind NOT IN ('mention', 'comment_reply', 'recurring_task_due', 'automation')
            OR document_id IS NOT NULL
        ),
    ADD COLUMN target_document_id UUID REFERENCES live_documents(document_id) ON DELETE SET NULL;

UPDATE user_notifications n
SET target_document_id = CASE
        WHEN n.action_json->>'kind' = 'redirect'
         AND try_parse_uuid(n.action_json->>'document_id') IS DISTINCT FROM n.document_id
         AND EXISTS (
             SELECT 1
             FROM live_documents ld
             WHERE ld.document_id = try_parse_uuid(n.action_json->>'document_id')
         )
            THEN try_parse_uuid(n.action_json->>'document_id')
        ELSE NULL
    END,
    action_json = CASE
        WHEN n.action_json->>'kind' = 'redirect'
         AND try_parse_uuid(n.action_json->>'document_id') IS NOT NULL
         AND try_parse_uuid(n.action_json->>'document_id') IS DISTINCT FROM n.document_id
         AND n.document_id IS NOT NULL
         AND NOT EXISTS (
             SELECT 1
             FROM live_documents ld
             WHERE ld.document_id = try_parse_uuid(n.action_json->>'document_id')
         )
            THEN jsonb_build_object('kind', 'redirect', 'document_id', n.document_id::text)
        ELSE n.action_json
    END
WHERE n.action_json->>'kind' = 'redirect'
  AND try_parse_uuid(n.action_json->>'document_id') IS NOT NULL
  AND try_parse_uuid(n.action_json->>'document_id') IS DISTINCT FROM n.document_id;

CREATE INDEX user_notifications_target_document_id_idx
    ON user_notifications (target_document_id)
    WHERE target_document_id IS NOT NULL;

CREATE OR REPLACE FUNCTION sync_user_notification_target_document()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    parsed_target UUID;
BEGIN
    IF TG_OP = 'UPDATE'
       AND OLD.target_document_id IS NOT NULL
       AND NEW.target_document_id IS NULL
       AND NEW.action_json IS NOT DISTINCT FROM OLD.action_json
       AND NEW.document_id IS NOT DISTINCT FROM OLD.document_id
    THEN
        IF NEW.document_id IS NOT NULL THEN
            NEW.action_json := jsonb_build_object(
                'kind', 'redirect',
                'document_id', NEW.document_id::text
            );
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.action_json->>'kind' = 'redirect' THEN
        parsed_target := try_parse_uuid(NEW.action_json->>'document_id');
        IF parsed_target IS NOT NULL AND parsed_target IS DISTINCT FROM NEW.document_id THEN
            IF EXISTS (
                SELECT 1
                FROM live_documents
                WHERE document_id = parsed_target
            ) THEN
                NEW.target_document_id := parsed_target;
            ELSE
                NEW.target_document_id := NULL;
                IF NEW.document_id IS NOT NULL THEN
                    NEW.action_json := jsonb_build_object(
                        'kind', 'redirect',
                        'document_id', NEW.document_id::text
                    );
                END IF;
            END IF;
        ELSE
            NEW.target_document_id := NULL;
        END IF;
    ELSE
        NEW.target_document_id := NULL;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER user_notifications_sync_target_document
    BEFORE INSERT OR UPDATE OF document_id, action_json, target_document_id ON user_notifications
    FOR EACH ROW
    EXECUTE FUNCTION sync_user_notification_target_document();
