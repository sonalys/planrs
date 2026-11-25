-- The starter workspace now demonstrates views, references, typed properties,
-- and folder-level public access. Existing document graphs use the older starter
-- pages, so clear them and let the web client recreate the richer demo.
-- Accounts and sessions are kept.
DELETE FROM document_updates;
DELETE FROM documents;
DELETE FROM access_relations;
