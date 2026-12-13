-- Indexed projection of stored user-uploaded blobs (DR-0110, FR-BLOB-050–054,
-- NFR-BLOB-003). Installed in `public` so per-schema test harnesses share one
-- database-wide `pg_trgm` extension cleanly while `LIKE '%...%'` queries still
-- match `public.gin_trgm_ops` regardless of `search_path`.
CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;

CREATE TABLE uploaded_blobs (
    document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    owner_id UUID NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    media_type TEXT NOT NULL,
    is_image BOOLEAN NOT NULL GENERATED ALWAYS AS (media_type LIKE 'image/%') STORED,
    size BIGINT NOT NULL CHECK (size >= 0),
    sha256 TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    search_text TEXT NOT NULL GENERATED ALWAYS AS (
        lower(name) || ' ' || lower(media_type)
    ) STORED
);

-- Covering index-only scan for unfiltered `/file` listings, newest first.
CREATE INDEX uploaded_blobs_owner_recent_idx
    ON uploaded_blobs (owner_id, created_at DESC, document_id DESC)
    INCLUDE (name, media_type, size, sha256);

-- Partial covering index-only scan for unfiltered `/image` listings, newest first.
CREATE INDEX uploaded_blobs_owner_images_recent_idx
    ON uploaded_blobs (owner_id, created_at DESC, document_id DESC)
    INCLUDE (name, media_type, size, sha256)
    WHERE is_image;

-- Trigram GIN index accelerating case-insensitive multi-token substring search
-- (`search_text LIKE '%token%'`) combined with owner B-Tree indexes.
CREATE INDEX uploaded_blobs_search_trgm_idx
    ON uploaded_blobs USING gin (search_text public.gin_trgm_ops);
