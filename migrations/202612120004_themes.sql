-- Declarative themes, signed Theme Store indexes, workspace theme
-- installations, and per-user appearance preferences (DR-0105, FR-THEME).

CREATE TABLE theme_indexes (
    id UUID PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    added_by UUID REFERENCES users(id) ON DELETE SET NULL,
    added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT
);

CREATE TABLE theme_artifacts (
    sha256 TEXT PRIMARY KEY,
    bytes BYTEA NOT NULL,
    size INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE theme_installations (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL CHECK (btrim(name) <> ''),
    index_id UUID REFERENCES theme_indexes(id) ON DELETE SET NULL,
    theme_id TEXT NOT NULL,
    version TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL REFERENCES theme_artifacts(sha256),
    public_key TEXT,
    manifest JSONB NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    is_workspace_default BOOLEAN NOT NULL DEFAULT FALSE,
    CHECK (NOT (is_workspace_default AND NOT enabled)),
    revision BIGINT NOT NULL DEFAULT 1,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX theme_installations_workspace_default_unique
    ON theme_installations (is_workspace_default)
    WHERE is_workspace_default;

CREATE TABLE user_preferences (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    theme_selection TEXT NOT NULL DEFAULT 'default'
        CHECK (theme_selection IN ('default', 'installed', 'custom')),
    theme_installation_id UUID REFERENCES theme_installations(id) ON DELETE SET NULL,
    theme_options JSONB NOT NULL DEFAULT '{}'::jsonb,
    custom_theme JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_preferences_theme_installation
    ON user_preferences (theme_installation_id)
    WHERE theme_installation_id IS NOT NULL;
