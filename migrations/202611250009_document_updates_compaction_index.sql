-- Historical update compaction scans by age before ranking the newest updates
-- per document.
CREATE INDEX document_updates_created_at_idx
    ON document_updates (created_at);
