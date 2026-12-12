-- The members with at least one active comment on each document (FR-COLLAB-089,
-- DR-0100): the register `map:commenters` of the document as its newest stored
-- update leaves it, so the places a member has commented are listed without
-- reading any document. `commented_at` is when the update that registered the
-- member was stored; a member who stays registered keeps it. A member's id is
-- not checked against `users`: the register is what members' devices wrote, and
-- an id nobody has is never asked for.
CREATE TABLE document_comments (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    commented_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (document_id, user_id)
);

-- Where a member has commented, most recent first.
CREATE INDEX document_comments_user_recent_idx
    ON document_comments (user_id, commented_at DESC, document_id DESC);
