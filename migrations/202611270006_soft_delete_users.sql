-- Users are soft-deleted. Keep the row (and its relations and history) and
-- only mark it unusable. Login, session recovery, user listings, and updates
-- ignore rows with a non-null `deleted_at`.
ALTER TABLE users ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN deleted_by UUID;

-- A soft-deleted username may be reused by a new active account. Existing
-- rows are still unique because none are deleted yet.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_username_key;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_active_unique
    ON users (username)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS users_deleted_at_idx
    ON users (deleted_at)
    WHERE deleted_at IS NOT NULL;
