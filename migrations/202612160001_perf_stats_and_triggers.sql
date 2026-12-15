CREATE STATISTICS IF NOT EXISTS documents_page_predicate_stats
    ON (properties->>'content_type'),
       (NULLIF(properties->>'parent', '')),
       (NULLIF(properties->>'folder', '')),
       (properties->>'folder')
    FROM documents;

ANALYZE documents;

ALTER TABLE documents SET (fillfactor = 80);

DROP TRIGGER IF EXISTS documents_sync_property_values_insert ON documents;

CREATE TRIGGER documents_sync_property_values_insert
    AFTER INSERT ON documents
    FOR EACH ROW
    WHEN (
        NEW.deleted_at IS NULL
        AND COALESCE(NEW.properties->>'content_type' = 'page', false)
        AND NULLIF(NEW.properties->>'folder', '') IS NOT NULL
        AND NULLIF(NEW.properties->>'parent', '') IS NULL
        AND (NEW.properties - ARRAY['content_type', 'folder', 'parent', 'title', 'source', 'path']) <> '{}'::jsonb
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
            AND (NEW.properties - ARRAY['content_type', 'folder', 'parent', 'title', 'source', 'path'])
                IS DISTINCT FROM
                (OLD.properties - ARRAY['content_type', 'folder', 'parent', 'title', 'source', 'path'])
        )
    )
    EXECUTE FUNCTION sync_document_property_values();

DROP TRIGGER IF EXISTS documents_sync_search_title ON documents;

CREATE TRIGGER documents_sync_search_title_insert
    AFTER INSERT ON documents
    FOR EACH ROW
    EXECUTE FUNCTION sync_document_search_title();

CREATE TRIGGER documents_sync_search_title_update
    AFTER UPDATE OF properties ON documents
    FOR EACH ROW
    WHEN (NEW.properties->>'title' IS DISTINCT FROM OLD.properties->>'title')
    EXECUTE FUNCTION sync_document_search_title();
