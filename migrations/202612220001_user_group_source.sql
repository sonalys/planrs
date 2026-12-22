ALTER TABLE user_groups
    ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual', 'oidc'));
