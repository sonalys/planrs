ALTER TABLE documents
    ADD COLUMN snapshot_epoch BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN next_snapshot_counter BIGINT NOT NULL DEFAULT 0;

CREATE TABLE document_snapshots (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    counter BIGINT NOT NULL CHECK (counter >= 1),
    snapshot BYTEA NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (document_id, counter)
);

CREATE INDEX document_snapshots_doc_counter_idx
    ON document_snapshots (document_id, counter DESC);

CREATE TABLE document_snapshot_blobs (
    snapshot_id BIGINT NOT NULL REFERENCES document_snapshots(id) ON DELETE CASCADE,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    blob_id UUID NOT NULL,
    PRIMARY KEY (snapshot_id, blob_id)
);

CREATE INDEX document_snapshot_blobs_blob_idx
    ON document_snapshot_blobs (blob_id);
