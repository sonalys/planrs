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

CREATE INDEX uploaded_blobs_owner_recent_idx
    ON uploaded_blobs (owner_id, created_at DESC, document_id DESC)
    INCLUDE (name, media_type, size, sha256);

CREATE INDEX uploaded_blobs_owner_images_recent_idx
    ON uploaded_blobs (owner_id, created_at DESC, document_id DESC)
    INCLUDE (name, media_type, size, sha256)
    WHERE is_image;

CREATE INDEX uploaded_blobs_search_trgm_idx
    ON uploaded_blobs USING gin (search_text public.gin_trgm_ops);
