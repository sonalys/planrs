DROP TRIGGER IF EXISTS documents_bump_access_generation_update ON documents;

CREATE TRIGGER documents_bump_access_generation_update
    AFTER UPDATE OF properties, deleted_at ON documents
    FOR EACH ROW
    WHEN (
        OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
        OR OLD.properties->>'folder' IS DISTINCT FROM NEW.properties->>'folder'
        OR OLD.properties->>'parent' IS DISTINCT FROM NEW.properties->>'parent'
        OR OLD.properties->>'content_type' IS DISTINCT FROM NEW.properties->>'content_type'
        OR OLD.properties->>'owner_user_id' IS DISTINCT FROM NEW.properties->>'owner_user_id'
    )
    EXECUTE FUNCTION bump_access_generation();

DROP TRIGGER IF EXISTS users_bump_access_generation ON users;

CREATE TRIGGER users_bump_access_generation
    AFTER INSERT OR UPDATE OF deleted_at OR DELETE ON users
    FOR EACH STATEMENT
    EXECUTE FUNCTION bump_access_generation();
