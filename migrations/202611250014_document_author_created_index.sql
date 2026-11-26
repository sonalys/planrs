-- Profile "created" lists are chronological and paginate by
-- (created_at, id), so index that order. The previous (author_id, id) index
-- would sort random UUIDs rather than creation time.
DROP INDEX IF EXISTS documents_author_id_idx;

CREATE INDEX IF NOT EXISTS documents_author_created_idx
    ON documents (author_id, created_at DESC, id DESC)
    WHERE author_id IS NOT NULL;
