-- Fresh baseline schema. Earlier migration files were development-only; the
-- application has not shipped, so this file replaces them and starts from a
-- clean data set. Recreate the Postgres volume when upgrading a local database
-- that still has the old migration history (`docker compose down -v`).

DROP TABLE IF EXISTS document_audit CASCADE;
DROP TABLE IF EXISTS document_updates CASCADE;
DROP TABLE IF EXISTS user_document_activity CASCADE;
DROP TABLE IF EXISTS access_relations CASCADE;
DROP TABLE IF EXISTS sessions CASCADE;
DROP TABLE IF EXISTS documents CASCADE;
DROP TABLE IF EXISTS users CASCADE;
DROP TABLE IF EXISTS accounts CASCADE;

CREATE TABLE users (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    CONSTRAINT users_role_check CHECK (role IN ('admin', 'member'))
);

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE documents (
    id UUID PRIMARY KEY,
    snapshot BYTEA NOT NULL,
    snapshot_event_id BIGINT NOT NULL DEFAULT 0,
    state_current BOOLEAN NOT NULL DEFAULT true,
    properties JSONB NOT NULL DEFAULT '{}'::jsonb,
    deleted_at TIMESTAMPTZ,
    deleted_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    author_id UUID
);

CREATE INDEX documents_properties_gin_idx
    ON documents USING gin (properties jsonb_path_ops);

CREATE INDEX documents_deleted_at_idx
    ON documents (deleted_at)
    WHERE deleted_at IS NOT NULL;

-- The workspace index is a singleton document. It drives the frontend tree.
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

CREATE INDEX document_updates_actor_id_id_idx
    ON document_updates (actor_id, id DESC)
    INCLUDE (document_id, created_at);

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

-- Subjects are either a user UUID or the public wildcard "*", so this column
-- intentionally stays TEXT and does not reference the users table. Deleting a
-- user must not erase collaboration history or public grants.
CREATE TABLE access_relations (
    subject_id TEXT NOT NULL,
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (subject_id, object_type, object_id),
    CONSTRAINT access_relations_object_type_check
        CHECK (object_type IN ('document', 'folder')),
    CONSTRAINT access_relations_relation_check
        CHECK (relation IN ('viewer', 'editor', 'blocked'))
);

CREATE INDEX access_relations_object_idx
    ON access_relations (object_type, object_id);
