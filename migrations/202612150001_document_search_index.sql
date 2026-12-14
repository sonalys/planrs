CREATE TABLE document_search_index (
    document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    title_text TEXT NOT NULL DEFAULT '',
    title_lower TEXT NOT NULL GENERATED ALWAYS AS (
        lower(btrim(title_text, E' \t\n\r\f\v\u00A0'))
    ) STORED,
    content_indexed BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX document_search_index_title_trgm_idx
    ON document_search_index USING gin (title_lower public.gin_trgm_ops);

CREATE INDEX document_search_index_unindexed_idx
    ON document_search_index (document_id)
    WHERE NOT content_indexed;

CREATE TABLE document_search_chunks (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_key TEXT NOT NULL,
    chunk_text TEXT NOT NULL DEFAULT '',
    chunk_text_lower TEXT NOT NULL GENERATED ALWAYS AS (lower(chunk_text)) STORED,
    PRIMARY KEY (document_id, chunk_key)
);

CREATE INDEX document_search_chunks_trgm_idx
    ON document_search_chunks USING gin (chunk_text_lower public.gin_trgm_ops);

INSERT INTO document_search_index (document_id, title_text, content_indexed, updated_at)
SELECT id, COALESCE(properties->>'title', ''), false, updated_at
FROM documents
ON CONFLICT (document_id) DO NOTHING;

CREATE FUNCTION sync_document_search_title()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO document_search_index (document_id, title_text, content_indexed, updated_at)
    VALUES (NEW.id, COALESCE(NEW.properties->>'title', ''), false, NEW.updated_at)
    ON CONFLICT (document_id) DO UPDATE SET
        title_text = EXCLUDED.title_text,
        updated_at = GREATEST(document_search_index.updated_at, EXCLUDED.updated_at)
    WHERE document_search_index.title_text IS DISTINCT FROM EXCLUDED.title_text;
    RETURN NEW;
END;
$$;

CREATE TRIGGER documents_sync_search_title
AFTER INSERT OR UPDATE OF properties ON documents
FOR EACH ROW
EXECUTE FUNCTION sync_document_search_title();
