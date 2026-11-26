-- Profile activity used to aggregate the member's entire update log on every
-- read and every "load more" page. That is O(updates) per request and made
-- the cursor depend on a row-level `id < before` filter, which could surface
-- older updates of a document already returned. Keep one summary row per
-- (member, document) instead: the profile query becomes an index scan ordered
-- by `last_event_id`, and the cursor is applied to that summary row.

CREATE TABLE IF NOT EXISTS user_document_activity (
    actor_id TEXT NOT NULL,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    last_event_id BIGINT NOT NULL,
    last_activity_at TIMESTAMPTZ NOT NULL,
    activity_count BIGINT NOT NULL,
    PRIMARY KEY (actor_id, document_id)
);

CREATE INDEX IF NOT EXISTS user_document_activity_actor_recent_idx
    ON user_document_activity (actor_id, last_event_id DESC)
    INCLUDE (document_id, last_activity_at, activity_count);

INSERT INTO user_document_activity (
    actor_id,
    document_id,
    last_event_id,
    last_activity_at,
    activity_count
)
SELECT actor_id, document_id, MAX(id), MAX(created_at), COUNT(*)
FROM document_updates
GROUP BY actor_id, document_id
ON CONFLICT (actor_id, document_id) DO UPDATE SET
    last_event_id = EXCLUDED.last_event_id,
    last_activity_at = EXCLUDED.last_activity_at,
    activity_count = EXCLUDED.activity_count;

-- The profile query no longer aggregates `document_updates`; the hot path now
-- maintains the summary row, so this write-amplifying index is unused.
DROP INDEX IF EXISTS document_updates_actor_id_id_idx;
