CREATE TABLE document_comments (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    commented_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (document_id, user_id)
);

CREATE INDEX document_comments_user_recent_idx
    ON document_comments (user_id, commented_at DESC, document_id DESC);
