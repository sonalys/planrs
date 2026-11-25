-- Page layout moved out of the properties map into an ordered page section
-- vector. Existing snapshots and projected layout properties use the previous
-- split model and cannot be migrated without replaying every document, so clear
-- the document graph. Accounts and sessions are kept; the web client recreates
-- its starter workspace on the next load.
DELETE FROM document_updates;
DELETE FROM documents;
DELETE FROM access_relations;
