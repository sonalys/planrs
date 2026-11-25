ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS deleted_by TEXT;
