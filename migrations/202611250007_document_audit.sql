CREATE TABLE document_audit (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    actor_id TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX document_audit_document_id_id_idx
    ON document_audit (document_id, id DESC);

-- Give existing documents a meaningful first entry. The first CRDT update is
-- the best available record of who created the page.
INSERT INTO document_audit (document_id, actor_id, action, created_at)
SELECT
    d.id,
    (
        SELECT u.actor_id
        FROM document_updates u
        WHERE u.document_id = d.id
        ORDER BY u.id ASC
        LIMIT 1
    ),
    'created',
    COALESCE(
        (
            SELECT u.created_at
            FROM document_updates u
            WHERE u.document_id = d.id
            ORDER BY u.id ASC
            LIMIT 1
        ),
        d.created_at
    )
FROM documents d;
