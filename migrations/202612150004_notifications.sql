CREATE TABLE user_notifications (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment_reply', 'recurring_task_due', 'automation')),
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
    action_json JSONB NOT NULL,
    dedup_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX user_notifications_user_created_idx
    ON user_notifications (user_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX user_notifications_user_dedup_uidx
    ON user_notifications (user_id, dedup_key)
    WHERE dedup_key IS NOT NULL;

CREATE TABLE user_notification_cursors (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    read_at TIMESTAMPTZ NOT NULL,
    notification_id TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
