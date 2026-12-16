CREATE OR REPLACE FUNCTION bump_access_generation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    new_gen BIGINT;
    payload TEXT;
BEGIN
    UPDATE access_generation
    SET generation = generation + 1
    WHERE id = TRUE
    RETURNING generation INTO new_gen;
    IF new_gen IS NOT NULL THEN
        IF TG_TABLE_SCHEMA = 'public' THEN
            payload := new_gen::text;
        ELSE
            payload := TG_TABLE_SCHEMA || ':' || new_gen::text;
        END IF;
        PERFORM pg_notify('access_generation', payload);
    END IF;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION notify_session_invalidation()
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
    PERFORM pg_notify('session_invalidation', payload);
    RETURN NULL;
END;
$$;

CREATE TRIGGER sessions_notify_session_invalidation
    AFTER UPDATE OR DELETE ON sessions
    FOR EACH STATEMENT
    EXECUTE FUNCTION notify_session_invalidation();

CREATE TRIGGER users_notify_session_invalidation
    AFTER UPDATE OF username, password_hash, first_name, last_name, avatar_url, deleted_at OR DELETE ON users
    FOR EACH STATEMENT
    EXECUTE FUNCTION notify_session_invalidation();
