CREATE UNIQUE INDEX IF NOT EXISTS documents_user_profile_unique
    ON documents ((properties->>'owner_user_id'))
    WHERE properties->>'content_type' = 'user-profile' AND deleted_at IS NULL;

DROP TRIGGER IF EXISTS documents_sync_search_title_insert ON documents;

CREATE TRIGGER documents_sync_search_title_insert
    AFTER INSERT ON documents
    FOR EACH ROW
    WHEN (
        NEW.properties->>'content_type' IS DISTINCT FROM 'blob'
        AND NEW.properties->>'content_type' IS DISTINCT FROM 'user-profile'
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
        AND NEW.properties->>'content_type' IS DISTINCT FROM 'user-profile'
    )
    EXECUTE FUNCTION sync_document_search_title();
