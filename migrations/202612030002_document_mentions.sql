-- The members each document tags (FR-COLLAB-031, DR-0061): the register
-- `map:mentions` of the document as its newest stored update leaves it, so
-- the places a member is tagged are listed without reading any document.
-- `mentioned_at` is when the update that registered the member was stored;
-- a member who stays registered keeps it. A member's id is not checked
-- against `users`: the register is what members' devices wrote, and an id
-- nobody has is never asked for.
CREATE TABLE document_mentions (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    mentioned_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (document_id, user_id)
);

-- Where a member is tagged, most recent first.
CREATE INDEX document_mentions_user_recent_idx
    ON document_mentions (user_id, mentioned_at DESC, document_id DESC);
