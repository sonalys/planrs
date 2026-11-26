-- Profile views need the documents a member created and the documents they
-- edited. Author is the actor of a document's first CRDT update. Persist it so
-- "created by" lists use an index instead of replaying the update log per
-- document.

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS author_id TEXT;

UPDATE documents d
SET author_id = first_update.actor_id
FROM (
    SELECT DISTINCT ON (document_id) document_id, actor_id
    FROM document_updates
    ORDER BY document_id, id ASC
) AS first_update
WHERE first_update.document_id = d.id
  AND d.author_id IS NULL;

CREATE INDEX IF NOT EXISTS documents_author_id_idx
    ON documents (author_id, id DESC)
    WHERE author_id IS NOT NULL;

-- Recent activity groups a member's updates by document and ranks them by the
-- newest event. Include the projected columns for an index-only aggregate.
CREATE INDEX IF NOT EXISTS document_updates_actor_id_id_idx
    ON document_updates (actor_id, id DESC)
    INCLUDE (document_id, created_at);
