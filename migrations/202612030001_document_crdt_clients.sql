ALTER TABLE documents
    ADD COLUMN crdt_clients jsonb NOT NULL DEFAULT '{}'::jsonb;
