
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

ALTER TABLE documents
    ADD COLUMN sort_name TEXT NOT NULL GENERATED ALWAYS AS (
        normalize_document_sort_name(properties->>'title')
    ) STORED,
    ADD COLUMN sort_name_group TEXT NOT NULL GENERATED ALWAYS AS (
        document_name_group(normalize_document_sort_name(properties->>'title'))
    ) STORED;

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
               'string', 'url', 'reference', 'user', 'integer', 'float',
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
        ELSIF p_type = 'string' THEN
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

DO $$
DECLARE
    doc RECORD;
BEGIN
    FOR doc IN
        SELECT id, properties FROM documents
        WHERE deleted_at IS NULL
          AND properties->>'content_type' = 'page'
          AND NULLIF(properties->>'folder', '') IS NOT NULL
          AND NULLIF(properties->>'parent', '') IS NULL
    LOOP
        PERFORM rebuild_document_property_values(doc.id, doc.properties);
    END LOOP;
END;
$$;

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
