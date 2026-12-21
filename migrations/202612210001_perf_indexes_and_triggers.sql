CREATE EXTENSION IF NOT EXISTS btree_gin SCHEMA public;

ALTER TABLE documents SET (fillfactor = 85);
ALTER TABLE document_search_index SET (fillfactor = 85);
ALTER TABLE user_document_activity SET (fillfactor = 85);
ALTER TABLE document_triggers SET (fillfactor = 85);
ALTER TABLE document_automations SET (fillfactor = 85);

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS folder_path TEXT GENERATED ALWAYS AS (properties->>'folder') STORED;

DROP INDEX IF EXISTS documents_properties_gin_idx;

CREATE INDEX documents_properties_gin_idx
    ON documents USING gin (properties jsonb_path_ops)
    WHERE properties->>'content_type' = 'blob';

CREATE INDEX IF NOT EXISTS documents_active_pages_id_idx
    ON documents (id DESC)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page';

CREATE INDEX IF NOT EXISTS documents_workspace_pages_id_idx
    ON documents (id)
    INCLUDE (updated_at, created_at)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL
      AND NULLIF(properties->>'folder', '') IS NOT NULL;

CREATE INDEX IF NOT EXISTS documents_blobs_id_idx
    ON documents (id)
    WHERE properties->>'content_type' = 'blob';

CREATE INDEX IF NOT EXISTS documents_trashed_id_idx
    ON documents (id DESC)
    WHERE deleted_at IS NOT NULL;

DROP INDEX IF EXISTS documents_folder_prefix_idx;

CREATE INDEX documents_folder_prefix_idx
    ON documents (folder_path COLLATE "C", id)
    WHERE deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND NULLIF(properties->>'parent', '') IS NULL;

DROP INDEX IF EXISTS documents_parent_idx;

CREATE INDEX documents_parent_idx
    ON documents ((properties->>'parent'), id)
    WHERE properties->>'parent' IS NOT NULL;

ALTER TABLE document_property_values
    ADD COLUMN IF NOT EXISTS list_search TEXT;

ALTER TABLE document_property_values
    ADD COLUMN IF NOT EXISTS text_only BOOLEAN NOT NULL GENERATED ALWAYS AS (
        bool_val IS NULL AND num_val IS NULL AND date_val IS NULL
    ) STORED;

UPDATE document_property_values
SET list_search = array_to_string(list_vals, E'\x1f')
WHERE list_vals IS NOT NULL
  AND list_search IS NULL;

DROP INDEX IF EXISTS dpv_name_text_idx;

CREATE INDEX dpv_name_text_idx
    ON document_property_values (
        prop_name_lower COLLATE "C",
        left(text_val_lower, 256) COLLATE "C",
        text_only,
        document_id
    )
    WHERE text_val_lower IS NOT NULL;

DROP INDEX IF EXISTS dpv_text_trgm_idx;

CREATE INDEX dpv_text_trgm_idx
    ON document_property_values
    USING gin (prop_name_lower COLLATE "C" public.text_ops, text_val_lower public.gin_trgm_ops)
    WHERE text_val_lower IS NOT NULL;

DROP INDEX IF EXISTS dpv_list_gin_idx;

CREATE INDEX dpv_list_gin_idx
    ON document_property_values
    USING gin (prop_name_lower COLLATE "C" public.text_ops, list_vals)
    WHERE list_vals IS NOT NULL;

CREATE INDEX IF NOT EXISTS dpv_list_trgm_idx
    ON document_property_values
    USING gin (prop_name_lower COLLATE "C" public.text_ops, list_search public.gin_trgm_ops)
    WHERE list_search IS NOT NULL;

CREATE OR REPLACE FUNCTION safe_parse_dpv_double(raw_scalar TEXT)
RETURNS DOUBLE PRECISION
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
    v_num DOUBLE PRECISION;
BEGIN
    IF raw_scalar IS NULL OR raw_scalar !~ '^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$' THEN
        RETURN NULL;
    END IF;
    v_num := raw_scalar::double precision;
    IF v_num = 'NaN'::double precision
       OR v_num = 'Infinity'::double precision
       OR v_num = '-Infinity'::double precision
    THEN
        RETURN NULL;
    END IF;
    RETURN v_num;
EXCEPTION WHEN numeric_value_out_of_range OR invalid_text_representation THEN
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION upsert_document_property_value(doc_id UUID, prop_key TEXT, raw_val JSONB)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    p_type TEXT;
    inner_val JSONB;
    v_text TEXT;
    v_num DOUBLE PRECISION;
    v_bool BOOLEAN;
    v_date TEXT;
    v_ref TEXT;
    v_list TEXT[];
    v_list_search TEXT;
    v_empty BOOLEAN;
    raw_scalar TEXT;
BEGIN
    IF prop_key IN ('content_type', 'folder', 'parent', 'title', 'source', 'path', 'width') THEN
        RETURN;
    END IF;

    p_type := 'string';
    inner_val := raw_val;
    v_text := NULL;
    v_num := NULL;
    v_bool := NULL;
    v_date := NULL;
    v_ref := NULL;
    v_list := NULL;
    v_list_search := NULL;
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
            ELSE
                v_list_search := array_to_string(v_list, E'\x1f');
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
        date_val, ref_val, list_vals, list_search, is_empty
    )
    VALUES (
        doc_id, prop_key, p_type, v_text, v_num, v_bool,
        v_date, v_ref, v_list, v_list_search, v_empty
    )
    ON CONFLICT (document_id, prop_name) DO UPDATE SET
        prop_type = EXCLUDED.prop_type,
        text_val = EXCLUDED.text_val,
        num_val = EXCLUDED.num_val,
        bool_val = EXCLUDED.bool_val,
        date_val = EXCLUDED.date_val,
        ref_val = EXCLUDED.ref_val,
        list_vals = EXCLUDED.list_vals,
        list_search = EXCLUDED.list_search,
        is_empty = EXCLUDED.is_empty
    WHERE document_property_values.prop_type IS DISTINCT FROM EXCLUDED.prop_type
       OR document_property_values.text_val IS DISTINCT FROM EXCLUDED.text_val
       OR document_property_values.num_val IS DISTINCT FROM EXCLUDED.num_val
       OR document_property_values.bool_val IS DISTINCT FROM EXCLUDED.bool_val
       OR document_property_values.date_val IS DISTINCT FROM EXCLUDED.date_val
       OR document_property_values.ref_val IS DISTINCT FROM EXCLUDED.ref_val
       OR document_property_values.list_vals IS DISTINCT FROM EXCLUDED.list_vals
       OR document_property_values.list_search IS DISTINCT FROM EXCLUDED.list_search
       OR document_property_values.is_empty IS DISTINCT FROM EXCLUDED.is_empty;
END;
$$;

CREATE OR REPLACE FUNCTION rebuild_document_property_values(doc_id UUID, props JSONB)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    DELETE FROM document_property_values WHERE document_id = doc_id;

    IF props IS NULL OR jsonb_typeof(props) <> 'object' THEN
        RETURN;
    END IF;

    INSERT INTO document_property_values (
        document_id, prop_name, prop_type, text_val, num_val, bool_val,
        date_val, ref_val, list_vals, list_search, is_empty
    )
    SELECT
        doc_id,
        e.key,
        typed.p_type,
        parsed.v_text,
        typed_vals.v_num,
        typed_vals.v_bool,
        typed_vals.v_date,
        typed_vals.v_ref,
        typed_vals.v_list,
        CASE WHEN typed_vals.v_list IS NOT NULL THEN array_to_string(typed_vals.v_list, E'\x1f') ELSE NULL END,
        CASE
            WHEN typed.inner_null THEN true
            WHEN typed.p_type IN ('string', 'enum') THEN parsed.v_text IS NULL
            WHEN typed.p_type IN ('integer', 'float') THEN typed_vals.v_num IS NULL
            WHEN typed.p_type = 'boolean' THEN typed_vals.v_bool IS NULL
            WHEN typed.p_type = 'date' THEN typed_vals.v_date IS NULL
            WHEN typed.p_type IN ('color', 'user', 'reference', 'url') THEN typed_vals.v_ref IS NULL
            WHEN typed.p_type = 'coordinates' THEN parsed.v_text IS NULL
            WHEN typed.p_type = 'list' THEN typed_vals.v_list IS NULL
            WHEN typed.p_type = 'dict' THEN (jsonb_typeof(typed.inner_val) <> 'object' OR typed.inner_val = '{}'::jsonb)
            ELSE false
        END
    FROM jsonb_each(props) AS e(key, raw_val)
    CROSS JOIN LATERAL (
        SELECT
            base.p_type,
            base.inner_val,
            (base.inner_val IS NULL OR jsonb_typeof(base.inner_val) = 'null') AS inner_null
        FROM (
            SELECT
                CASE
                    WHEN jsonb_typeof(e.raw_val) = 'object'
                     AND jsonb_typeof(e.raw_val->'type') = 'string'
                     AND (e.raw_val->>'type') IN (
                         'string', 'enum', 'url', 'reference', 'user', 'integer', 'float',
                         'boolean', 'date', 'list', 'dict', 'coordinates', 'color'
                     )
                    THEN e.raw_val->>'type'
                    ELSE CASE jsonb_typeof(e.raw_val)
                        WHEN 'number' THEN 'float'
                        WHEN 'boolean' THEN 'boolean'
                        WHEN 'array' THEN 'list'
                        WHEN 'object' THEN 'dict'
                        ELSE 'string'
                    END
                END AS p_type,
                CASE
                    WHEN jsonb_typeof(e.raw_val) = 'object'
                     AND jsonb_typeof(e.raw_val->'type') = 'string'
                     AND (e.raw_val->>'type') IN (
                         'string', 'enum', 'url', 'reference', 'user', 'integer', 'float',
                         'boolean', 'date', 'list', 'dict', 'coordinates', 'color'
                     )
                    THEN e.raw_val->'value'
                    ELSE e.raw_val
                END AS inner_val
        ) AS base
    ) AS typed
    CROSS JOIN LATERAL (
        SELECT
            CASE
                WHEN NOT typed.inner_null AND typed.p_type IN ('integer', 'float') THEN
                    CASE jsonb_typeof(typed.inner_val)
                        WHEN 'number' THEN typed.inner_val #>> '{}'
                        WHEN 'string' THEN btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0')
                        ELSE NULL
                    END
                ELSE NULL
            END AS raw_scalar,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type IN ('string', 'enum') THEN
                    CASE WHEN jsonb_typeof(typed.inner_val) = 'string'
                         THEN typed.inner_val #>> '{}'
                         ELSE typed.inner_val::text
                    END
                ELSE NULL
            END AS raw_str
    ) AS scalars
    CROSS JOIN LATERAL (
        SELECT
            safe_parse_dpv_double(scalars.raw_scalar) AS v_num,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type = 'boolean' AND jsonb_typeof(typed.inner_val) = 'boolean'
                THEN (typed.inner_val #>> '{}')::boolean
                ELSE NULL
            END AS v_bool,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type = 'date' AND jsonb_typeof(typed.inner_val) = 'string'
                THEN NULLIF(btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0'), '')
                ELSE NULL
            END AS v_date,
            CASE
                WHEN typed.inner_null THEN NULL
                WHEN typed.p_type = 'color' AND jsonb_typeof(typed.inner_val) = 'string'
                    THEN NULLIF(lower(btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0')), '')
                WHEN typed.p_type = 'user' AND jsonb_typeof(typed.inner_val) = 'object'
                    THEN NULLIF(btrim(COALESCE(typed.inner_val->>'$user', ''), E' \t\n\r\f\v\u00A0'), '')
                WHEN typed.p_type = 'reference' AND jsonb_typeof(typed.inner_val) = 'object'
                    THEN NULLIF(btrim(COALESCE(typed.inner_val->>'$ref', ''), E' \t\n\r\f\v\u00A0'), '')
                WHEN typed.p_type = 'url' AND jsonb_typeof(typed.inner_val) = 'object'
                    THEN NULLIF(btrim(COALESCE(typed.inner_val->>'href', ''), E' \t\n\r\f\v\u00A0'), '')
                WHEN typed.p_type = 'url' AND jsonb_typeof(typed.inner_val) = 'string'
                    THEN NULLIF(btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0'), '')
                ELSE NULL
            END AS v_ref,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type = 'list' AND jsonb_typeof(typed.inner_val) = 'array' THEN
                    NULLIF(
                        ARRAY(
                            SELECT extracted
                            FROM (
                                SELECT extract_property_list_item(elem) AS extracted
                                FROM jsonb_array_elements(typed.inner_val) AS elem
                            ) AS items
                            WHERE extracted IS NOT NULL AND extracted <> ''
                        ),
                        ARRAY[]::text[]
                    )
                ELSE NULL
            END AS v_list
    ) AS typed_vals
    CROSS JOIN LATERAL (
        SELECT
            CASE
                WHEN typed.inner_null THEN NULL
                WHEN typed.p_type IN ('string', 'enum') THEN
                    CASE WHEN btrim(COALESCE(scalars.raw_str, ''), E' \t\n\r\f\v\u00A0') = ''
                         THEN NULL
                         ELSE scalars.raw_str
                    END
                WHEN typed.p_type IN ('integer', 'float') THEN
                    CASE WHEN typed_vals.v_num IS NOT NULL THEN scalars.raw_scalar ELSE NULL END
                WHEN typed.p_type = 'boolean' THEN
                    CASE WHEN typed_vals.v_bool IS NOT NULL
                         THEN CASE WHEN typed_vals.v_bool THEN 'true' ELSE 'false' END
                         ELSE NULL
                    END
                WHEN typed.p_type = 'date' THEN typed_vals.v_date
                WHEN typed.p_type IN ('color', 'user', 'reference', 'url') THEN typed_vals.v_ref
                WHEN typed.p_type = 'coordinates'
                 AND jsonb_typeof(typed.inner_val) = 'object'
                 AND jsonb_typeof(typed.inner_val->'lat') = 'number'
                 AND jsonb_typeof(typed.inner_val->'lng') = 'number'
                    THEN (typed.inner_val->>'lat') || ', ' || (typed.inner_val->>'lng')
                ELSE NULL
            END AS v_text
    ) AS parsed
    WHERE e.key NOT IN ('content_type', 'folder', 'parent', 'title', 'source', 'path', 'width');
END;
$$;

CREATE OR REPLACE FUNCTION sync_document_property_values_insert_stmt()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO document_property_values (
        document_id, prop_name, prop_type, text_val, num_val, bool_val,
        date_val, ref_val, list_vals, list_search, is_empty
    )
    SELECT
        d.id,
        e.key,
        typed.p_type,
        parsed.v_text,
        typed_vals.v_num,
        typed_vals.v_bool,
        typed_vals.v_date,
        typed_vals.v_ref,
        typed_vals.v_list,
        CASE WHEN typed_vals.v_list IS NOT NULL THEN array_to_string(typed_vals.v_list, E'\x1f') ELSE NULL END,
        CASE
            WHEN typed.inner_null THEN true
            WHEN typed.p_type IN ('string', 'enum') THEN parsed.v_text IS NULL
            WHEN typed.p_type IN ('integer', 'float') THEN typed_vals.v_num IS NULL
            WHEN typed.p_type = 'boolean' THEN typed_vals.v_bool IS NULL
            WHEN typed.p_type = 'date' THEN typed_vals.v_date IS NULL
            WHEN typed.p_type IN ('color', 'user', 'reference', 'url') THEN typed_vals.v_ref IS NULL
            WHEN typed.p_type = 'coordinates' THEN parsed.v_text IS NULL
            WHEN typed.p_type = 'list' THEN typed_vals.v_list IS NULL
            WHEN typed.p_type = 'dict' THEN (jsonb_typeof(typed.inner_val) <> 'object' OR typed.inner_val = '{}'::jsonb)
            ELSE false
        END
    FROM new_docs d
    CROSS JOIN LATERAL jsonb_each(d.properties) AS e(key, raw_val)
    CROSS JOIN LATERAL (
        SELECT
            base.p_type,
            base.inner_val,
            (base.inner_val IS NULL OR jsonb_typeof(base.inner_val) = 'null') AS inner_null
        FROM (
            SELECT
                CASE
                    WHEN jsonb_typeof(e.raw_val) = 'object'
                     AND jsonb_typeof(e.raw_val->'type') = 'string'
                     AND (e.raw_val->>'type') IN (
                         'string', 'enum', 'url', 'reference', 'user', 'integer', 'float',
                         'boolean', 'date', 'list', 'dict', 'coordinates', 'color'
                     )
                    THEN e.raw_val->>'type'
                    ELSE CASE jsonb_typeof(e.raw_val)
                        WHEN 'number' THEN 'float'
                        WHEN 'boolean' THEN 'boolean'
                        WHEN 'array' THEN 'list'
                        WHEN 'object' THEN 'dict'
                        ELSE 'string'
                    END
                END AS p_type,
                CASE
                    WHEN jsonb_typeof(e.raw_val) = 'object'
                     AND jsonb_typeof(e.raw_val->'type') = 'string'
                     AND (e.raw_val->>'type') IN (
                         'string', 'enum', 'url', 'reference', 'user', 'integer', 'float',
                         'boolean', 'date', 'list', 'dict', 'coordinates', 'color'
                     )
                    THEN e.raw_val->'value'
                    ELSE e.raw_val
                END AS inner_val
        ) AS base
    ) AS typed
    CROSS JOIN LATERAL (
        SELECT
            CASE
                WHEN NOT typed.inner_null AND typed.p_type IN ('integer', 'float') THEN
                    CASE jsonb_typeof(typed.inner_val)
                        WHEN 'number' THEN typed.inner_val #>> '{}'
                        WHEN 'string' THEN btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0')
                        ELSE NULL
                    END
                ELSE NULL
            END AS raw_scalar,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type IN ('string', 'enum') THEN
                    CASE WHEN jsonb_typeof(typed.inner_val) = 'string'
                         THEN typed.inner_val #>> '{}'
                         ELSE typed.inner_val::text
                    END
                ELSE NULL
            END AS raw_str
    ) AS scalars
    CROSS JOIN LATERAL (
        SELECT
            safe_parse_dpv_double(scalars.raw_scalar) AS v_num,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type = 'boolean' AND jsonb_typeof(typed.inner_val) = 'boolean'
                THEN (typed.inner_val #>> '{}')::boolean
                ELSE NULL
            END AS v_bool,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type = 'date' AND jsonb_typeof(typed.inner_val) = 'string'
                THEN NULLIF(btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0'), '')
                ELSE NULL
            END AS v_date,
            CASE
                WHEN typed.inner_null THEN NULL
                WHEN typed.p_type = 'color' AND jsonb_typeof(typed.inner_val) = 'string'
                    THEN NULLIF(lower(btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0')), '')
                WHEN typed.p_type = 'user' AND jsonb_typeof(typed.inner_val) = 'object'
                    THEN NULLIF(btrim(COALESCE(typed.inner_val->>'$user', ''), E' \t\n\r\f\v\u00A0'), '')
                WHEN typed.p_type = 'reference' AND jsonb_typeof(typed.inner_val) = 'object'
                    THEN NULLIF(btrim(COALESCE(typed.inner_val->>'$ref', ''), E' \t\n\r\f\v\u00A0'), '')
                WHEN typed.p_type = 'url' AND jsonb_typeof(typed.inner_val) = 'object'
                    THEN NULLIF(btrim(COALESCE(typed.inner_val->>'href', ''), E' \t\n\r\f\v\u00A0'), '')
                WHEN typed.p_type = 'url' AND jsonb_typeof(typed.inner_val) = 'string'
                    THEN NULLIF(btrim(typed.inner_val #>> '{}', E' \t\n\r\f\v\u00A0'), '')
                ELSE NULL
            END AS v_ref,
            CASE
                WHEN NOT typed.inner_null AND typed.p_type = 'list' AND jsonb_typeof(typed.inner_val) = 'array' THEN
                    NULLIF(
                        ARRAY(
                            SELECT extracted
                            FROM (
                                SELECT extract_property_list_item(elem) AS extracted
                                FROM jsonb_array_elements(typed.inner_val) AS elem
                            ) AS items
                            WHERE extracted IS NOT NULL AND extracted <> ''
                        ),
                        ARRAY[]::text[]
                    )
                ELSE NULL
            END AS v_list
    ) AS typed_vals
    CROSS JOIN LATERAL (
        SELECT
            CASE
                WHEN typed.inner_null THEN NULL
                WHEN typed.p_type IN ('string', 'enum') THEN
                    CASE WHEN btrim(COALESCE(scalars.raw_str, ''), E' \t\n\r\f\v\u00A0') = ''
                         THEN NULL
                         ELSE scalars.raw_str
                    END
                WHEN typed.p_type IN ('integer', 'float') THEN
                    CASE WHEN typed_vals.v_num IS NOT NULL THEN scalars.raw_scalar ELSE NULL END
                WHEN typed.p_type = 'boolean' THEN
                    CASE WHEN typed_vals.v_bool IS NOT NULL
                         THEN CASE WHEN typed_vals.v_bool THEN 'true' ELSE 'false' END
                         ELSE NULL
                    END
                WHEN typed.p_type = 'date' THEN typed_vals.v_date
                WHEN typed.p_type IN ('color', 'user', 'reference', 'url') THEN typed_vals.v_ref
                WHEN typed.p_type = 'coordinates'
                 AND jsonb_typeof(typed.inner_val) = 'object'
                 AND jsonb_typeof(typed.inner_val->'lat') = 'number'
                 AND jsonb_typeof(typed.inner_val->'lng') = 'number'
                    THEN (typed.inner_val->>'lat') || ', ' || (typed.inner_val->>'lng')
                ELSE NULL
            END AS v_text
    ) AS parsed
    WHERE d.deleted_at IS NULL
      AND COALESCE(d.properties->>'content_type' = 'page', false)
      AND NULLIF(d.properties->>'folder', '') IS NOT NULL
      AND NULLIF(d.properties->>'parent', '') IS NULL
      AND e.key NOT IN ('content_type', 'folder', 'parent', 'title', 'source', 'path', 'width');

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION sync_document_property_values()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    new_eligible BOOLEAN;
    old_eligible BOOLEAN;
    deleted_keys TEXT[];
    entry RECORD;
BEGIN
    new_eligible := (
        NEW.deleted_at IS NULL
        AND COALESCE(NEW.properties->>'content_type' = 'page', false)
        AND NULLIF(NEW.properties->>'folder', '') IS NOT NULL
        AND NULLIF(NEW.properties->>'parent', '') IS NULL
    );

    IF new_eligible IS NOT TRUE THEN
        DELETE FROM document_property_values WHERE document_id = NEW.id;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        old_eligible := (
            OLD.deleted_at IS NULL
            AND COALESCE(OLD.properties->>'content_type' = 'page', false)
            AND NULLIF(OLD.properties->>'folder', '') IS NOT NULL
            AND NULLIF(OLD.properties->>'parent', '') IS NULL
        );
    ELSE
        old_eligible := false;
    END IF;

    IF old_eligible IS NOT TRUE THEN
        PERFORM rebuild_document_property_values(NEW.id, NEW.properties);
        RETURN NEW;
    END IF;

    SELECT array_agg(k) INTO deleted_keys
    FROM jsonb_object_keys(OLD.properties) AS k
    WHERE k NOT IN ('content_type', 'folder', 'parent', 'title', 'source', 'path', 'width')
      AND NOT (NEW.properties ? k);

    IF deleted_keys IS NOT NULL THEN
        DELETE FROM document_property_values
        WHERE document_id = NEW.id
          AND prop_name = ANY(deleted_keys);
    END IF;

    FOR entry IN
        SELECT e.key, e.value
        FROM jsonb_each(NEW.properties) AS e
        WHERE e.key NOT IN ('content_type', 'folder', 'parent', 'title', 'source', 'path', 'width')
          AND (NOT (OLD.properties ? e.key) OR (OLD.properties -> e.key) IS DISTINCT FROM e.value)
    LOOP
        PERFORM upsert_document_property_value(NEW.id, entry.key, entry.value);
    END LOOP;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS documents_sync_property_values_insert ON documents;

CREATE TRIGGER documents_sync_property_values_insert
    AFTER INSERT ON documents
    REFERENCING NEW TABLE AS new_docs
    FOR EACH STATEMENT
    EXECUTE FUNCTION sync_document_property_values_insert_stmt();

CREATE OR REPLACE FUNCTION sync_document_search_title_insert_stmt()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF COALESCE(current_setting('planrs.skip_search_title_trigger', true), '') = 'on' THEN
        RETURN NULL;
    END IF;

    INSERT INTO document_search_index (document_id, title_text, content_indexed, updated_at)
    SELECT d.id, COALESCE(d.properties->>'title', ''), false, d.updated_at
    FROM new_docs d
    WHERE d.properties->>'content_type' IS DISTINCT FROM 'blob'
      AND d.properties->>'content_type' IS DISTINCT FROM 'user-profile'
    ON CONFLICT (document_id) DO UPDATE SET
        title_text = EXCLUDED.title_text,
        updated_at = GREATEST(document_search_index.updated_at, EXCLUDED.updated_at)
    WHERE document_search_index.title_text IS DISTINCT FROM EXCLUDED.title_text;

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS documents_sync_search_title_insert ON documents;

CREATE TRIGGER documents_sync_search_title_insert
    AFTER INSERT ON documents
    REFERENCING NEW TABLE AS new_docs
    FOR EACH STATEMENT
    EXECUTE FUNCTION sync_document_search_title_insert_stmt();

DROP INDEX IF EXISTS access_relations_object_idx;

CREATE INDEX access_relations_object_idx
    ON access_relations (object_type, object_id, subject_id)
    INCLUDE (relation);

ALTER TABLE document_snapshot_histories
    ADD COLUMN IF NOT EXISTS size_bytes BIGINT NOT NULL GENERATED ALWAYS AS (octet_length(snapshot)) STORED;

CREATE INDEX IF NOT EXISTS document_snapshot_histories_doc_id_idx
    ON document_snapshot_histories (document_id, id DESC)
    INCLUDE (event_id, actor_id, created_at, size_bytes);

DROP INDEX IF EXISTS document_triggers_due_idx;

CREATE INDEX document_triggers_due_idx
    ON document_triggers (fire_at, document_id, owner_kind, owner_id, trigger_kind, slot_key)
    WHERE fire_at IS NOT NULL
      AND (last_fired_occurrence_key IS NULL
           OR last_fired_occurrence_key IS DISTINCT FROM occurrence_key)
      AND (occurrence_key IS NOT NULL OR last_fired_at IS NULL);

CREATE INDEX IF NOT EXISTS user_notifications_recurring_block_idx
    ON user_notifications (document_id, (action_json->>'block_id'))
    WHERE kind = 'recurring_task_due'
      AND document_id IS NOT NULL;

DROP INDEX IF EXISTS invitations_created_at_idx;

CREATE INDEX invitations_created_at_idx
    ON invitations (created_at DESC)
    WHERE archived_at IS NULL;

DROP INDEX IF EXISTS plugin_logs_installation;

CREATE INDEX plugin_logs_installation
    ON plugin_logs (installation_id, (-id))
    INCLUDE (id);

CREATE INDEX IF NOT EXISTS plugin_logs_installation_level_idx
    ON plugin_logs (installation_id, level, (-id));

CREATE INDEX IF NOT EXISTS plugin_logs_at_idx
    ON plugin_logs (at);

CREATE OR REPLACE FUNCTION notify_directory_changed()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    payload TEXT;
BEGIN
    IF TG_TABLE_SCHEMA = 'public' THEN
        payload := 'all';
    ELSE
        payload := TG_TABLE_SCHEMA || ':all';
    END IF;
    PERFORM pg_notify('directory_changed', payload);
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS users_notify_directory_changed ON users;

CREATE TRIGGER users_notify_directory_changed
    AFTER INSERT OR UPDATE OF username, first_name, last_name, avatar_url, deleted_at OR DELETE ON users
    FOR EACH STATEMENT
    EXECUTE FUNCTION notify_directory_changed();

DROP TRIGGER IF EXISTS user_groups_notify_directory_changed ON user_groups;

CREATE TRIGGER user_groups_notify_directory_changed
    AFTER INSERT OR UPDATE OR DELETE ON user_groups
    FOR EACH STATEMENT
    EXECUTE FUNCTION notify_directory_changed();

DROP TRIGGER IF EXISTS groups_notify_directory_changed ON groups;

CREATE TRIGGER groups_notify_directory_changed
    AFTER INSERT OR UPDATE OR DELETE ON groups
    FOR EACH STATEMENT
    EXECUTE FUNCTION notify_directory_changed();
