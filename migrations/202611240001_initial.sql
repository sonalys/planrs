CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
);

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE documents (
    id UUID PRIMARY KEY,
    snapshot BYTEA NOT NULL,
    snapshot_event_id BIGINT NOT NULL DEFAULT 0,
    state_current BOOLEAN NOT NULL DEFAULT true,
    properties JSONB NOT NULL DEFAULT '{}'::jsonb,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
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

CREATE TABLE document_updates (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL REFERENCES accounts(id),
    update_data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX document_updates_document_id_id_idx
    ON document_updates (document_id, id DESC);
