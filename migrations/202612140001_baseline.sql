CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;

CREATE TABLE groups (
    name TEXT PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    first_name TEXT,
    last_name TEXT,
    avatar_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    deleted_by UUID
);

CREATE UNIQUE INDEX users_username_active_unique
    ON users (username)
    WHERE deleted_at IS NULL;

CREATE TABLE user_groups (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_name TEXT NOT NULL REFERENCES groups(name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, group_name)
);

CREATE INDEX user_groups_group_name_idx ON user_groups (group_name);

CREATE TABLE user_identities (
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (issuer, subject)
);

CREATE UNIQUE INDEX user_identities_user_issuer_unique
    ON user_identities (user_id, issuer);

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

CREATE FUNCTION normalize_document_sort_name(title TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT CASE
        WHEN COALESCE(btrim(title, E' \t\n\r\f\v\u00A0'), '') = '' THEN 'untitled'
        ELSE COALESCE(
            NULLIF(
                lower(
                    btrim(
                        regexp_replace(
                            btrim(title, E' \t\n\r\f\v\u00A0'),
                            E'^(?:[\\U0001F000-\\U0001FAFF\\U00002600-\\U000027BF\\U00002300-\\U000023FF\\U00002B00-\\U00002BFF\\U0000FE0F\\U0000200D\\U000020E3]+\\s*)+',
                            ''
                        ),
                        E' \t\n\r\f\v\u00A0'
                    )
                ),
                ''
            ),
            lower(btrim(title, E' \t\n\r\f\v\u00A0'))
        )
    END;
$$;

CREATE FUNCTION document_name_group(sort_name TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT CASE
        WHEN sort_name ~ '^[a-z]' THEN upper(left(sort_name, 1))
        ELSE '#'
    END;
$$;

CREATE TABLE documents (
    id UUID PRIMARY KEY,
    snapshot BYTEA NOT NULL,
    snapshot_event_id BIGINT NOT NULL DEFAULT 0,
    state_current BOOLEAN NOT NULL DEFAULT true,
    properties JSONB NOT NULL DEFAULT '{}'::jsonb
        CONSTRAINT documents_properties_object_check
        CHECK (jsonb_typeof(properties) = 'object'),
    crdt_clients JSONB NOT NULL DEFAULT '{}'::jsonb,
    sort_name TEXT NOT NULL GENERATED ALWAYS AS (
        normalize_document_sort_name(properties->>'title')
    ) STORED,
    sort_name_group TEXT NOT NULL GENERATED ALWAYS AS (
        document_name_group(normalize_document_sort_name(properties->>'title'))
    ) STORED,
    deleted_at TIMESTAMPTZ,
    deleted_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    author_id UUID
);

CREATE INDEX documents_properties_gin_idx
    ON documents USING gin (properties jsonb_path_ops);

CREATE INDEX documents_parent_idx
    ON documents ((properties->>'parent'))
    WHERE properties->>'parent' IS NOT NULL;

CREATE INDEX documents_deleted_at_idx
    ON documents (deleted_at)
    WHERE deleted_at IS NOT NULL;

CREATE UNIQUE INDEX documents_single_workspace_index
    ON documents ((properties->>'content_type'))
    WHERE properties->>'content_type' = 'workspace-index'
      AND deleted_at IS NULL;

CREATE INDEX documents_author_workspace_created_idx
    ON documents (author_id, created_at DESC, id DESC)
    WHERE author_id IS NOT NULL
      AND deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND properties ? 'folder';

CREATE INDEX documents_folder_updated_idx
    ON documents ((properties->>'folder'), updated_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_folder_created_idx
    ON documents ((properties->>'folder'), created_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_folder_name_idx
    ON documents ((properties->>'folder'), sort_name COLLATE "C" ASC, id ASC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_folder_name_group_name_idx
    ON documents ((properties->>'folder'), sort_name_group COLLATE "C" ASC, sort_name COLLATE "C" ASC, id ASC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_folder_name_group_updated_idx
    ON documents ((properties->>'folder'), sort_name_group COLLATE "C" ASC, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_folder_name_group_created_idx
    ON documents ((properties->>'folder'), sort_name_group COLLATE "C" ASC, created_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_folder_prefix_idx
    ON documents ((properties->>'folder') text_pattern_ops)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_pages_updated_idx
    ON documents (updated_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'folder', '') IS NOT NULL
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_pages_created_idx
    ON documents (created_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'folder', '') IS NOT NULL
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_pages_name_idx
    ON documents (sort_name COLLATE "C" ASC, id ASC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'folder', '') IS NOT NULL
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_pages_name_group_name_idx
    ON documents (sort_name_group COLLATE "C" ASC, sort_name COLLATE "C" ASC, id ASC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'folder', '') IS NOT NULL
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_pages_name_group_updated_idx
    ON documents (sort_name_group COLLATE "C" ASC, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'folder', '') IS NOT NULL
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_pages_name_group_created_idx
    ON documents (sort_name_group COLLATE "C" ASC, created_at DESC, id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'folder', '') IS NOT NULL
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE INDEX documents_pages_title_trgm_idx
    ON documents USING gin ((lower(COALESCE(properties->>'title', ''))) public.gin_trgm_ops)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'folder', '') IS NOT NULL
      AND NULLIF(properties->>'parent', '') IS NULL;

CREATE TABLE document_property_values (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    prop_name TEXT NOT NULL,
    prop_name_lower TEXT NOT NULL GENERATED ALWAYS AS (lower(prop_name)) STORED,
    prop_type TEXT NOT NULL,
    text_val TEXT,
    text_val_lower TEXT GENERATED ALWAYS AS (lower(btrim(text_val, E' \t\n\r\f\v\u00A0'))) STORED,
    num_val DOUBLE PRECISION,
    bool_val BOOLEAN,
    date_val TEXT,
    ref_val TEXT,
    list_vals TEXT[],
    is_empty BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (document_id, prop_name)
);

CREATE INDEX dpv_name_text_idx
    ON document_property_values (prop_name_lower COLLATE "C", text_val_lower COLLATE "C", document_id)
    WHERE text_val_lower IS NOT NULL;

CREATE INDEX dpv_text_trgm_idx
    ON document_property_values USING gin (text_val_lower public.gin_trgm_ops)
    WHERE text_val_lower IS NOT NULL;

CREATE INDEX dpv_name_num_idx
    ON document_property_values (prop_name_lower COLLATE "C", num_val, document_id)
    WHERE num_val IS NOT NULL;

CREATE INDEX dpv_name_bool_idx
    ON document_property_values (prop_name_lower COLLATE "C", bool_val, document_id)
    WHERE bool_val IS NOT NULL;

CREATE INDEX dpv_name_date_idx
    ON document_property_values (prop_name_lower COLLATE "C", date_val COLLATE "C", document_id)
    WHERE date_val IS NOT NULL;

CREATE INDEX dpv_name_ref_idx
    ON document_property_values (prop_name_lower COLLATE "C", ref_val COLLATE "C", document_id)
    WHERE ref_val IS NOT NULL;

CREATE INDEX dpv_list_gin_idx
    ON document_property_values USING gin (list_vals)
    WHERE list_vals IS NOT NULL;

CREATE INDEX dpv_name_empty_idx
    ON document_property_values (prop_name_lower COLLATE "C", is_empty, document_id);

CREATE FUNCTION extract_property_list_item(item JSONB)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT lower(btrim(
        CASE jsonb_typeof(item)
            WHEN 'string' THEN item #>> '{}'
            WHEN 'number' THEN item #>> '{}'
            WHEN 'boolean' THEN item #>> '{}'
            WHEN 'object' THEN COALESCE(
                item->>'$user',
                item->>'$ref',
                item->>'href',
                CASE
                    WHEN jsonb_typeof(item->'lat') = 'number' AND jsonb_typeof(item->'lng') = 'number'
                        THEN (item->>'lat') || ', ' || (item->>'lng')
                    ELSE NULL
                END
            )
            ELSE NULL
        END,
        E' \t\n\r\f\v\u00A0'
    ));
$$;

CREATE FUNCTION rebuild_document_property_values(doc_id UUID, props JSONB)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    entry RECORD;
    raw_val JSONB;
    p_type TEXT;
    inner_val JSONB;
    v_text TEXT;
    v_num DOUBLE PRECISION;
    v_bool BOOLEAN;
    v_date TEXT;
    v_ref TEXT;
    v_list TEXT[];
    v_empty BOOLEAN;
    raw_scalar TEXT;
BEGIN
    DELETE FROM document_property_values WHERE document_id = doc_id;

    IF props IS NULL OR jsonb_typeof(props) <> 'object' THEN
        RETURN;
    END IF;

    FOR entry IN SELECT key, value FROM jsonb_each(props) LOOP
        IF entry.key IN ('content_type', 'folder', 'parent', 'title', 'source', 'path') THEN
            CONTINUE;
        END IF;

        raw_val := entry.value;
        p_type := 'string';
        inner_val := raw_val;
        v_text := NULL;
        v_num := NULL;
        v_bool := NULL;
        v_date := NULL;
        v_ref := NULL;
        v_list := NULL;
        v_empty := false;

        IF jsonb_typeof(raw_val) = 'object'
           AND jsonb_typeof(raw_val->'type') = 'string'
           AND (raw_val->>'type') IN (
               'string', 'enum', 'url', 'reference', 'user', 'integer', 'float',
               'boolean', 'date', 'list', 'dict', 'coordinates', 'color'
           )
        THEN
            p_type := raw_val->>'type';
            inner_val := raw_val->'value';
        ELSE
            CASE jsonb_typeof(raw_val)
                WHEN 'number' THEN p_type := 'float';
                WHEN 'boolean' THEN p_type := 'boolean';
                WHEN 'array' THEN p_type := 'list';
                WHEN 'object' THEN p_type := 'dict';
                ELSE p_type := 'string';
            END CASE;
        END IF;

        IF inner_val IS NULL OR jsonb_typeof(inner_val) = 'null' THEN
            v_empty := true;
        ELSIF p_type IN ('string', 'enum') THEN
            IF jsonb_typeof(inner_val) = 'string' THEN
                v_text := inner_val #>> '{}';
            ELSE
                v_text := inner_val::text;
            END IF;
            IF btrim(COALESCE(v_text, ''), E' \t\n\r\f\v\u00A0') = '' THEN
                v_text := NULL;
                v_empty := true;
            END IF;
        ELSIF p_type IN ('integer', 'float') THEN
            raw_scalar := NULL;
            IF jsonb_typeof(inner_val) = 'number' THEN
                raw_scalar := inner_val #>> '{}';
            ELSIF jsonb_typeof(inner_val) = 'string' THEN
                raw_scalar := btrim(inner_val #>> '{}', E' \t\n\r\f\v\u00A0');
            END IF;
            IF raw_scalar IS NOT NULL AND raw_scalar ~ '^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$' THEN
                BEGIN
                    v_num := raw_scalar::double precision;
                    IF v_num = 'NaN'::double precision
                       OR v_num = 'Infinity'::double precision
                       OR v_num = '-Infinity'::double precision
                    THEN
                        v_num := NULL;
                    ELSE
                        v_text := raw_scalar;
                    END IF;
                EXCEPTION WHEN numeric_value_out_of_range OR invalid_text_representation THEN
                    v_num := NULL;
                    v_text := NULL;
                END;
            END IF;
            v_empty := (v_num IS NULL);
        ELSIF p_type = 'boolean' THEN
            IF jsonb_typeof(inner_val) = 'boolean' THEN
                v_bool := (inner_val #>> '{}')::boolean;
                v_text := CASE WHEN v_bool THEN 'true' ELSE 'false' END;
            ELSE
                v_empty := true;
            END IF;
        ELSIF p_type = 'date' THEN
            IF jsonb_typeof(inner_val) = 'string' THEN
                v_date := NULLIF(btrim(inner_val #>> '{}', E' \t\n\r\f\v\u00A0'), '');
                v_text := v_date;
            END IF;
            v_empty := (v_date IS NULL);
        ELSIF p_type = 'color' THEN
            IF jsonb_typeof(inner_val) = 'string' THEN
                v_ref := NULLIF(lower(btrim(inner_val #>> '{}', E' \t\n\r\f\v\u00A0')), '');
                v_text := v_ref;
            END IF;
            v_empty := (v_ref IS NULL);
        ELSIF p_type = 'user' THEN
            IF jsonb_typeof(inner_val) = 'object' THEN
                v_ref := NULLIF(btrim(COALESCE(inner_val->>'$user', ''), E' \t\n\r\f\v\u00A0'), '');
                v_text := v_ref;
            END IF;
            v_empty := (v_ref IS NULL);
        ELSIF p_type = 'reference' THEN
            IF jsonb_typeof(inner_val) = 'object' THEN
                v_ref := NULLIF(btrim(COALESCE(inner_val->>'$ref', ''), E' \t\n\r\f\v\u00A0'), '');
                v_text := v_ref;
            END IF;
            v_empty := (v_ref IS NULL);
        ELSIF p_type = 'url' THEN
            IF jsonb_typeof(inner_val) = 'object' THEN
                v_ref := NULLIF(btrim(COALESCE(inner_val->>'href', ''), E' \t\n\r\f\v\u00A0'), '');
                v_text := v_ref;
            ELSIF jsonb_typeof(inner_val) = 'string' THEN
                v_ref := NULLIF(btrim(inner_val #>> '{}', E' \t\n\r\f\v\u00A0'), '');
                v_text := v_ref;
            END IF;
            v_empty := (v_ref IS NULL);
        ELSIF p_type = 'coordinates' THEN
            IF jsonb_typeof(inner_val) = 'object'
               AND jsonb_typeof(inner_val->'lat') = 'number'
               AND jsonb_typeof(inner_val->'lng') = 'number'
            THEN
                v_text := (inner_val->>'lat') || ', ' || (inner_val->>'lng');
                v_empty := false;
            ELSE
                v_empty := true;
            END IF;
        ELSIF p_type = 'list' THEN
            IF jsonb_typeof(inner_val) = 'array' THEN
                SELECT ARRAY(
                    SELECT extracted
                    FROM (
                        SELECT extract_property_list_item(elem) AS extracted
                        FROM jsonb_array_elements(inner_val) AS elem
                    ) AS items
                    WHERE extracted IS NOT NULL AND extracted <> ''
                ) INTO v_list;
                IF COALESCE(cardinality(v_list), 0) = 0 THEN
                    v_list := NULL;
                    v_empty := true;
                END IF;
            ELSE
                v_list := NULL;
                v_empty := true;
            END IF;
        ELSIF p_type = 'dict' THEN
            v_empty := (jsonb_typeof(inner_val) <> 'object' OR inner_val = '{}'::jsonb);
        END IF;

        INSERT INTO document_property_values (
            document_id, prop_name, prop_type, text_val, num_val, bool_val,
            date_val, ref_val, list_vals, is_empty
        )
        VALUES (
            doc_id, entry.key, p_type, v_text, v_num, v_bool,
            v_date, v_ref, v_list, v_empty
        );
    END LOOP;
END;
$$;

CREATE FUNCTION sync_document_property_values()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.deleted_at IS NULL
       AND NEW.properties->>'content_type' = 'page'
       AND NULLIF(NEW.properties->>'folder', '') IS NOT NULL
       AND NULLIF(NEW.properties->>'parent', '') IS NULL
    THEN
        PERFORM rebuild_document_property_values(NEW.id, NEW.properties);
    ELSE
        DELETE FROM document_property_values WHERE document_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER documents_sync_property_values_insert
    AFTER INSERT ON documents
    FOR EACH ROW
    EXECUTE FUNCTION sync_document_property_values();

CREATE TRIGGER documents_sync_property_values_update
    AFTER UPDATE OF properties, deleted_at ON documents
    FOR EACH ROW
    WHEN (NEW.properties IS DISTINCT FROM OLD.properties OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at)
    EXECUTE FUNCTION sync_document_property_values();

CREATE TABLE document_updates (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    actor_id UUID NOT NULL,
    update_data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX document_updates_document_id_id_idx
    ON document_updates (document_id, id DESC);

CREATE INDEX document_updates_created_at_idx
    ON document_updates (created_at);

CREATE TABLE document_snapshot_histories (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    event_id BIGINT NOT NULL,
    snapshot BYTEA NOT NULL,
    actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX document_snapshot_histories_doc_event_idx
    ON document_snapshot_histories (document_id, event_id);

CREATE INDEX document_snapshot_histories_doc_created_idx
    ON document_snapshot_histories (document_id, created_at DESC, id DESC);

CREATE INDEX document_snapshot_histories_created_idx
    ON document_snapshot_histories (created_at);

CREATE TABLE user_document_activity (
    actor_id UUID NOT NULL,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    last_event_id BIGINT NOT NULL,
    last_activity_at TIMESTAMPTZ NOT NULL,
    activity_count BIGINT NOT NULL,
    PRIMARY KEY (actor_id, document_id)
);

CREATE INDEX user_document_activity_actor_recent_idx
    ON user_document_activity (actor_id, last_event_id DESC)
    INCLUDE (document_id, last_activity_at, activity_count);

CREATE TABLE document_mentions (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    mentioned_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (document_id, user_id)
);

CREATE INDEX document_mentions_user_recent_idx
    ON document_mentions (user_id, mentioned_at DESC, document_id DESC);

CREATE TABLE document_comments (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    commented_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (document_id, user_id)
);

CREATE INDEX document_comments_user_recent_idx
    ON document_comments (user_id, commented_at DESC, document_id DESC);

CREATE TABLE document_automations (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    automation_id TEXT NOT NULL,
    author_id UUID NOT NULL,
    definition JSONB NOT NULL,
    every_minutes INTEGER
        CONSTRAINT document_automations_every_minutes_check
        CHECK (every_minutes BETWEEN 1 AND 525600),
    next_run_at TIMESTAMPTZ,
    schedule_error TEXT,
    anchor_at TIMESTAMPTZ,
    last_run_at TIMESTAMPTZ,
    last_result JSONB,
    plugin_triggers TEXT[] NOT NULL DEFAULT '{}',
    plugin_trigger_subscriptions TEXT[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (document_id, automation_id)
);

CREATE INDEX document_automations_next_run_idx
    ON document_automations (next_run_at);

CREATE INDEX document_automations_plugin_triggers_idx
    ON document_automations USING GIN (plugin_triggers);

CREATE INDEX document_automations_plugin_trigger_subscriptions_idx
    ON document_automations USING GIN (plugin_trigger_subscriptions);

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

CREATE TABLE uploaded_blobs (
    document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    owner_id UUID NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    media_type TEXT NOT NULL,
    is_image BOOLEAN NOT NULL GENERATED ALWAYS AS (media_type LIKE 'image/%') STORED,
    size BIGINT NOT NULL CHECK (size >= 0),
    sha256 TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    search_text TEXT NOT NULL GENERATED ALWAYS AS (
        lower(name) || ' ' || lower(media_type)
    ) STORED
);

CREATE INDEX uploaded_blobs_owner_recent_idx
    ON uploaded_blobs (owner_id, created_at DESC, document_id DESC)
    INCLUDE (name, media_type, size, sha256);

CREATE INDEX uploaded_blobs_owner_images_recent_idx
    ON uploaded_blobs (owner_id, created_at DESC, document_id DESC)
    INCLUDE (name, media_type, size, sha256)
    WHERE is_image;

CREATE INDEX uploaded_blobs_search_trgm_idx
    ON uploaded_blobs USING gin (search_text public.gin_trgm_ops);

CREATE TABLE access_relations (
    subject_id TEXT NOT NULL,
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (subject_id, object_type, object_id),
    CONSTRAINT access_relations_object_type_check
        CHECK (object_type IN ('document', 'folder', 'system')),
    CONSTRAINT access_relations_relation_check
        CHECK (relation IN ('owner', 'viewer', 'editor', 'admin', 'none'))
);

CREATE INDEX access_relations_object_idx
    ON access_relations (object_type, object_id);

CREATE UNIQUE INDEX access_relations_single_owner
    ON access_relations (object_type, object_id)
    WHERE relation = 'owner';

CREATE INDEX access_relations_folder_prefix_idx
    ON access_relations (object_id text_pattern_ops)
    INCLUDE (subject_id, relation)
    WHERE object_type = 'folder';

CREATE INDEX access_relations_subject_covering_idx
    ON access_relations (subject_id, object_type, object_id)
    INCLUDE (relation);

CREATE FUNCTION remove_document_access_relations()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    DELETE FROM access_relations
    WHERE object_type = 'document'
      AND object_id = OLD.id::text;
    RETURN OLD;
END;
$$;

CREATE TRIGGER documents_remove_access_relations
    AFTER DELETE ON documents
    FOR EACH ROW
    EXECUTE FUNCTION remove_document_access_relations();

CREATE TABLE access_generation (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    generation BIGINT NOT NULL DEFAULT 1
);

INSERT INTO access_generation (id, generation) VALUES (TRUE, 1);

CREATE FUNCTION bump_access_generation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE access_generation
    SET generation = generation + 1
    WHERE id = TRUE;
    RETURN NULL;
END;
$$;

CREATE TRIGGER access_relations_bump_access_generation
    AFTER INSERT OR UPDATE OR DELETE ON access_relations
    FOR EACH STATEMENT
    EXECUTE FUNCTION bump_access_generation();

CREATE TRIGGER user_groups_bump_access_generation
    AFTER INSERT OR UPDATE OR DELETE ON user_groups
    FOR EACH STATEMENT
    EXECUTE FUNCTION bump_access_generation();

CREATE TRIGGER users_bump_access_generation
    AFTER UPDATE OF deleted_at OR DELETE ON users
    FOR EACH STATEMENT
    EXECUTE FUNCTION bump_access_generation();

CREATE TRIGGER documents_bump_access_generation_update
    AFTER UPDATE OF properties, deleted_at ON documents
    FOR EACH ROW
    WHEN (
        OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
        OR OLD.properties->>'folder' IS DISTINCT FROM NEW.properties->>'folder'
        OR OLD.properties->>'parent' IS DISTINCT FROM NEW.properties->>'parent'
    )
    EXECUTE FUNCTION bump_access_generation();

CREATE TRIGGER documents_bump_access_generation_delete
    AFTER DELETE ON documents
    FOR EACH STATEMENT
    EXECUTE FUNCTION bump_access_generation();

CREATE TABLE invitations (
    id UUID PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    username TEXT,
    username_pinned BOOLEAN NOT NULL DEFAULT FALSE,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    used_by UUID REFERENCES users(id) ON DELETE SET NULL,
    revoked_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ,
    CONSTRAINT invitations_single_use_check
        CHECK (used_at IS NULL OR revoked_at IS NULL)
);

CREATE INDEX invitations_created_at_idx
    ON invitations (created_at DESC);

CREATE TABLE invitation_groups (
    invitation_id UUID NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
    group_name TEXT NOT NULL REFERENCES groups(name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (invitation_id, group_name)
);

CREATE INDEX invitation_groups_group_name_idx ON invitation_groups (group_name);

CREATE TABLE plugin_indexes (
    id UUID PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    added_by UUID,
    added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error TEXT
);

CREATE TABLE plugin_artifacts (
    sha256 TEXT PRIMARY KEY,
    bytes BYTEA NOT NULL,
    size INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE plugin_installations (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL CONSTRAINT plugin_installations_name_non_empty CHECK (btrim(name) <> ''),
    index_id UUID REFERENCES plugin_indexes(id) ON DELETE SET NULL,
    plugin_id TEXT NOT NULL,
    version TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL REFERENCES plugin_artifacts(sha256),
    public_key TEXT NOT NULL,
    manifest JSONB NOT NULL,
    functions JSONB NOT NULL,
    triggers JSONB NOT NULL,
    settings JSONB NOT NULL,
    grants JSONB NOT NULL,
    limits JSONB NOT NULL,
    enabled BOOLEAN NOT NULL,
    disabled_reason TEXT,
    load_error JSONB,
    revision BIGINT NOT NULL DEFAULT 1,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE plugin_secrets (
    installation_id UUID NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    nonce BYTEA NOT NULL,
    ciphertext BYTEA NOT NULL,
    PRIMARY KEY (installation_id, key)
);

CREATE TABLE plugin_storage (
    installation_id UUID NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value BYTEA NOT NULL,
    PRIMARY KEY (installation_id, key)
);

CREATE TABLE plugin_logs (
    id BIGSERIAL PRIMARY KEY,
    installation_id UUID NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    call_id UUID,
    automation_id TEXT,
    document_id UUID
);

CREATE INDEX plugin_logs_installation ON plugin_logs (installation_id, id);

CREATE TABLE plugin_background_state (
    installation_id UUID PRIMARY KEY
        REFERENCES plugin_installations(id) ON DELETE CASCADE,
    owner_id UUID,
    lease_until TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'stopped',
    started_at TIMESTAMPTZ,
    last_heartbeat_at TIMESTAMPTZ,
    last_event_at TIMESTAMPTZ,
    events_emitted BIGINT NOT NULL DEFAULT 0,
    restarts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE theme_indexes (
    id UUID PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    added_by UUID REFERENCES users(id) ON DELETE SET NULL,
    added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT
);

CREATE TABLE theme_artifacts (
    sha256 TEXT PRIMARY KEY,
    bytes BYTEA NOT NULL,
    size INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE theme_installations (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL CHECK (btrim(name) <> ''),
    index_id UUID REFERENCES theme_indexes(id) ON DELETE SET NULL,
    theme_id TEXT NOT NULL,
    version TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL REFERENCES theme_artifacts(sha256),
    public_key TEXT,
    manifest JSONB NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    is_workspace_default BOOLEAN NOT NULL DEFAULT FALSE,
    CHECK (NOT (is_workspace_default AND NOT enabled)),
    revision BIGINT NOT NULL DEFAULT 1,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX theme_installations_workspace_default_unique
    ON theme_installations (is_workspace_default)
    WHERE is_workspace_default;

CREATE TABLE user_preferences (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    theme_selection TEXT NOT NULL DEFAULT 'default'
        CHECK (theme_selection IN ('default', 'installed', 'custom')),
    theme_installation_id UUID REFERENCES theme_installations(id) ON DELETE SET NULL,
    theme_options JSONB NOT NULL DEFAULT '{}'::jsonb,
    custom_theme JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_preferences_theme_installation
    ON user_preferences (theme_installation_id)
    WHERE theme_installation_id IS NOT NULL;

CREATE TABLE user_favorites (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_type TEXT NOT NULL CHECK (target_type IN ('document', 'folder', 'collection')),
    target_id TEXT NOT NULL CHECK (btrim(target_id) <> '' AND length(target_id) <= 128),
    position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, target_type, target_id)
);

CREATE INDEX user_favorites_user_order_idx
    ON user_favorites (user_id, position ASC, created_at ASC);

CREATE TABLE user_view_preferences (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope_key TEXT NOT NULL CHECK (btrim(scope_key) <> '' AND length(scope_key) <= 128),
    view_mode TEXT NOT NULL DEFAULT 'table' CHECK (view_mode IN ('table', 'grid', 'card')),
    sort_by TEXT NOT NULL DEFAULT 'manual' CHECK (sort_by IN ('manual', 'updated_at', 'created_at', 'name')),
    sort_dir TEXT NOT NULL DEFAULT 'desc' CHECK (sort_dir IN ('asc', 'desc')),
    group_by TEXT NOT NULL DEFAULT 'none' CHECK (group_by IN ('none', 'created_at', 'updated_at', 'name')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, scope_key)
);

CREATE SEQUENCE folder_property_schema_version_seq START WITH 1;

CREATE TABLE folder_property_schemas (
    folder_key TEXT PRIMARY KEY CHECK (btrim(folder_key) <> ''),
    schema JSONB NOT NULL DEFAULT '[]'::jsonb
        CONSTRAINT folder_property_schemas_array_check
        CHECK (jsonb_typeof(schema) = 'array'),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX folder_property_schemas_prefix_idx
    ON folder_property_schemas (folder_key text_pattern_ops);
