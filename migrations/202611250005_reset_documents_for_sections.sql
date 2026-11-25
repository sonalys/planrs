-- The document shape now stores sections instead of fields. Existing CRDT
-- snapshots and page layout properties use the previous names, so clear the
-- document graph. Accounts and sessions are kept; the web client recreates its
-- starter workspace on the next load.
DELETE FROM document_updates;
DELETE FROM documents;
DELETE FROM access_relations;
