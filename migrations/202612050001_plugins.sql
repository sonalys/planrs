-- WebAssembly plugins (DR-0072, DR-0084, DR-0093, FR-PLUGIN): the store
-- indexes an administrator adds by URL, the plugin files the server downloaded
-- (keyed by SHA-256, never sent to a browser, FR-PLUGIN-012), the
-- installations with their pinned developer public key (FR-PLUGIN-080),
-- inspected functions and typed triggers (FR-PLUGIN-090), settings, grants,
-- limits, state, and revision (FR-PLUGIN-018, FR-PLUGIN-021, FR-PLUGIN-024),
-- cluster-leased persistent background activity state (FR-PLUGIN-096), their
-- secrets encrypted with `PLANRS_SECRET_KEY` (FR-PLUGIN-032), their key-value
-- stores (FR-PLUGIN-056–058), and their logs (FR-PLUGIN-060–064). Removing an
-- installation removes its background state, secrets, store, and log
-- (FR-PLUGIN-017); removing an index keeps the installations made from it
-- (FR-PLUGIN-005).
CREATE TABLE plugin_indexes (
    id UUID PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    added_by UUID,
    added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error TEXT
);

CREATE TABLE plugin_artifacts (
    sha256 TEXT PRIMARY KEY,
    bytes BYTEA NOT NULL,
    size INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE plugin_installations (
    id UUID PRIMARY KEY,
    alias TEXT NOT NULL UNIQUE,
    index_id UUID REFERENCES plugin_indexes(id) ON DELETE SET NULL,
    plugin_id TEXT NOT NULL,
    version TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL REFERENCES plugin_artifacts(sha256),
    -- Base64 ed25519 developer public key pinned at install time (FR-PLUGIN-080).
    public_key TEXT NOT NULL,
    manifest JSONB NOT NULL,
    functions JSONB NOT NULL,
    triggers JSONB NOT NULL,
    settings JSONB NOT NULL,
    grants JSONB NOT NULL,
    limits JSONB NOT NULL,
    enabled BOOLEAN NOT NULL,
    -- `admin` or `load_failed` while off; null while on (FR-PLUGIN-023).
    disabled_reason TEXT,
    -- `{ step, message, at }` of the last load that failed.
    load_error JSONB,
    -- Raised by every change; each server reloads a newer one before its
    -- next call (FR-PLUGIN-024).
    revision BIGINT NOT NULL DEFAULT 1,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE plugin_secrets (
    installation_id UUID NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    nonce BYTEA NOT NULL,
    ciphertext BYTEA NOT NULL,
    PRIMARY KEY (installation_id, key)
);

CREATE TABLE plugin_storage (
    installation_id UUID NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value BYTEA NOT NULL,
    PRIMARY KEY (installation_id, key)
);

CREATE TABLE plugin_logs (
    id BIGSERIAL PRIMARY KEY,
    installation_id UUID NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    call_id UUID,
    automation_id TEXT,
    document_id UUID
);

CREATE INDEX plugin_logs_installation ON plugin_logs (installation_id, id);

-- Cluster-wide single-instance leases and live telemetry for each
-- installation's optional persistent background activity (DR-0093,
-- FR-PLUGIN-096).
CREATE TABLE plugin_background_state (
    installation_id UUID PRIMARY KEY
        REFERENCES plugin_installations(id) ON DELETE CASCADE,
    owner_id UUID,
    lease_until TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'stopped',
    started_at TIMESTAMPTZ,
    last_heartbeat_at TIMESTAMPTZ,
    last_event_at TIMESTAMPTZ,
    events_emitted BIGINT NOT NULL DEFAULT 0,
    restarts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
