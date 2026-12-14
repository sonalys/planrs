
CREATE TABLE roles (
    name TEXT PRIMARY KEY,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL
        CONSTRAINT users_role_fkey REFERENCES roles(name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ,
    deleted_by UUID
);

CREATE UNIQUE INDEX users_username_active_unique
    ON users (username)
    WHERE deleted_at IS NULL;

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

CREATE TABLE documents (
    id UUID PRIMARY KEY,
    snapshot BYTEA NOT NULL,
    snapshot_event_id BIGINT NOT NULL DEFAULT 0,
    state_current BOOLEAN NOT NULL DEFAULT true,
    properties JSONB NOT NULL DEFAULT '{}'::jsonb
        CONSTRAINT documents_properties_object_check
        CHECK (jsonb_typeof(properties) = 'object'),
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
        CHECK (relation IN ('owner', 'viewer', 'editor', 'admin'))
);

CREATE INDEX access_relations_object_idx
    ON access_relations (object_type, object_id);

CREATE UNIQUE INDEX access_relations_single_owner
    ON access_relations (object_type, object_id)
    WHERE relation = 'owner';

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

CREATE TABLE invitations (
    id UUID PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL REFERENCES roles(name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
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
