-- Baseline schema. It replaces the development migration history; a database
-- that still records the old files has to be recreated (`make reset`).
-- This file never drops anything, so applying it to a database that already
-- holds these tables fails instead of destroying data.

CREATE TABLE roles (
    name TEXT PRIMARY KEY,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Users are soft-deleted: the row, its relations, and its history stay, and
-- only login, session recovery, and listings treat the account as gone.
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

-- A soft-deleted username may be reused by a new active account.
CREATE UNIQUE INDEX users_username_active_unique
    ON users (username)
    WHERE deleted_at IS NULL;

-- Only the hash of a session token is stored.
-- `password_hash` is the account's password hash the session was made with:
-- the one the login verified, or the one a password change just set. A
-- session is valid only while it equals `users.password_hash`, so changing a
-- password ends every older session, including one whose login was still
-- being verified against the old password when the change committed.
CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);

-- Revoking a user's sessions and purging expired ones.
CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

-- `snapshot` holds the Yrs state up to `snapshot_event_id`. While
-- `state_current` is false, later rows of `document_updates` complete it.
-- `properties` is the queryable projection: the structural keys
-- (`content_type`, `folder`, `parent`) and the document's CRDT properties.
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

-- Property filters (`properties @> ...`).
CREATE INDEX documents_properties_gin_idx
    ON documents USING gin (properties jsonb_path_ops);

-- Children of a document. Trash, restore, purge, and descendant listings walk
-- the tree by `properties->>'parent'`, which the GIN index cannot serve.
CREATE INDEX documents_parent_idx
    ON documents ((properties->>'parent'))
    WHERE properties->>'parent' IS NOT NULL;

-- The trash and its purge.
CREATE INDEX documents_deleted_at_idx
    ON documents (deleted_at)
    WHERE deleted_at IS NOT NULL;

-- The workspace index is a singleton document. It drives the frontend tree.
CREATE UNIQUE INDEX documents_single_workspace_index
    ON documents ((properties->>'content_type'))
    WHERE properties->>'content_type' = 'workspace-index'
      AND deleted_at IS NULL;

-- Pages a member created, newest first.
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

-- The tail of one document, and its history newest first.
CREATE INDEX document_updates_document_id_id_idx
    ON document_updates (document_id, id DESC);

-- Compaction by age.
CREATE INDEX document_updates_created_at_idx
    ON document_updates (created_at);

-- Per-member recency, derived from the update log for activity views.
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

-- A subject is a user UUID, `role:<name>`, or the public wildcard `*`, and an
-- object is a document UUID, a folder key, or a system resource. Both columns
-- therefore stay TEXT and carry no foreign key. Deleting a user must not erase
-- collaboration history or public grants.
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

-- An object has at most one owner, also under concurrent transfers.
CREATE UNIQUE INDEX access_relations_single_owner
    ON access_relations (object_type, object_id)
    WHERE relation = 'owner';

-- Relations cannot cascade through a foreign key, so a hard-deleted document
-- takes its grants with it here. A trashed document keeps them for a restore.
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

-- A single-use link that lets an administrator choose a new member's role.
-- Only the hash of the code is stored, so a database leak cannot be used to
-- redeem outstanding invitations. The username is a suggestion unless pinned.
-- An archived invitation leaves the admin list and keeps its history.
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
