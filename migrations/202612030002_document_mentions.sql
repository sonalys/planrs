CREATE TABLE document_mentions (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    mentioned_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (document_id, user_id)
);

CREATE INDEX document_mentions_user_recent_idx
    ON document_mentions (user_id, mentioned_at DESC, document_id DESC);
