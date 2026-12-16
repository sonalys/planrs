DROP TRIGGER IF EXISTS documents_sync_search_title_insert ON documents;

CREATE TRIGGER documents_sync_search_title_insert
    AFTER INSERT ON documents
    FOR EACH ROW
    WHEN (
        NEW.properties->>'content_type' IS DISTINCT FROM 'blob'
        AND COALESCE(current_setting('planrs.skip_search_title_trigger', true), '') <> 'on'
    )
    EXECUTE FUNCTION sync_document_search_title();

DROP TRIGGER IF EXISTS documents_sync_search_title_update ON documents;

CREATE TRIGGER documents_sync_search_title_update
    AFTER UPDATE OF properties ON documents
    FOR EACH ROW
    WHEN (
        NEW.properties->>'title' IS DISTINCT FROM OLD.properties->>'title'
        AND NEW.properties->>'content_type' IS DISTINCT FROM 'blob'
    )
    EXECUTE FUNCTION sync_document_search_title();

DELETE FROM document_search_index s
USING documents d
WHERE d.id = s.document_id
  AND d.properties->>'content_type' = 'blob';

DELETE FROM document_trigger_index i
USING documents d
WHERE d.id = i.document_id
  AND d.properties->>'content_type' = 'blob';
