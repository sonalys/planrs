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
        doc_id, prop_key, p_type, v_text, v_num, v_bool,
        v_date, v_ref, v_list, v_empty
    )
    ON CONFLICT (document_id, prop_name) DO UPDATE SET
        prop_type = EXCLUDED.prop_type,
        text_val = EXCLUDED.text_val,
        num_val = EXCLUDED.num_val,
        bool_val = EXCLUDED.bool_val,
        date_val = EXCLUDED.date_val,
        ref_val = EXCLUDED.ref_val,
        list_vals = EXCLUDED.list_vals,
        is_empty = EXCLUDED.is_empty
    WHERE document_property_values.prop_type IS DISTINCT FROM EXCLUDED.prop_type
       OR document_property_values.text_val IS DISTINCT FROM EXCLUDED.text_val
       OR document_property_values.num_val IS DISTINCT FROM EXCLUDED.num_val
       OR document_property_values.bool_val IS DISTINCT FROM EXCLUDED.bool_val
       OR document_property_values.date_val IS DISTINCT FROM EXCLUDED.date_val
       OR document_property_values.ref_val IS DISTINCT FROM EXCLUDED.ref_val
       OR document_property_values.list_vals IS DISTINCT FROM EXCLUDED.list_vals
       OR document_property_values.is_empty IS DISTINCT FROM EXCLUDED.is_empty;
END;
$$;

CREATE OR REPLACE FUNCTION sync_document_property_values()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    new_eligible BOOLEAN;
    old_eligible BOOLEAN;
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

    DELETE FROM document_property_values dpv
    WHERE dpv.document_id = NEW.id
      AND NOT (NEW.properties ? dpv.prop_name);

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
    FOR EACH ROW
    WHEN (
        NEW.deleted_at IS NULL
        AND COALESCE(NEW.properties->>'content_type' = 'page', false)
        AND NULLIF(NEW.properties->>'folder', '') IS NOT NULL
        AND NULLIF(NEW.properties->>'parent', '') IS NULL
        AND (NEW.properties - ARRAY['content_type', 'folder', 'parent', 'title', 'source', 'path', 'width']) <> '{}'::jsonb
    )
    EXECUTE FUNCTION sync_document_property_values();

DROP TRIGGER IF EXISTS documents_sync_property_values_update ON documents;

CREATE TRIGGER documents_sync_property_values_update
    AFTER UPDATE OF properties, deleted_at ON documents
    FOR EACH ROW
    WHEN (
        (
            NEW.deleted_at IS NULL
            AND COALESCE(NEW.properties->>'content_type' = 'page', false)
            AND NULLIF(NEW.properties->>'folder', '') IS NOT NULL
            AND NULLIF(NEW.properties->>'parent', '') IS NULL
        ) IS DISTINCT FROM (
            OLD.deleted_at IS NULL
            AND COALESCE(OLD.properties->>'content_type' = 'page', false)
            AND NULLIF(OLD.properties->>'folder', '') IS NOT NULL
            AND NULLIF(OLD.properties->>'parent', '') IS NULL
        )
        OR (
            NEW.deleted_at IS NULL
            AND COALESCE(NEW.properties->>'content_type' = 'page', false)
            AND NULLIF(NEW.properties->>'folder', '') IS NOT NULL
            AND NULLIF(NEW.properties->>'parent', '') IS NULL
            AND (NEW.properties - ARRAY['content_type', 'folder', 'parent', 'title', 'source', 'path', 'width'])
                IS DISTINCT FROM
                (OLD.properties - ARRAY['content_type', 'folder', 'parent', 'title', 'source', 'path', 'width'])
        )
    )
    EXECUTE FUNCTION sync_document_property_values();

DELETE FROM document_property_values
WHERE prop_name = 'width';

UPDATE documents
SET properties = properties || jsonb_build_object('width', 'thin')
WHERE COALESCE(properties->>'content_type', '') NOT IN ('blob', 'workspace-index', 'access-index')
  AND NOT (
      properties ? 'width'
      AND jsonb_typeof(properties->'width') = 'string'
      AND properties->>'width' IN ('thin', 'wide', 'full')
  );
