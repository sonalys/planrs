-- The semantic audit trail was removed. Page author/last-editor metadata is
-- derived from the append-only CRDT update log instead.
DROP TABLE IF EXISTS document_audit;
