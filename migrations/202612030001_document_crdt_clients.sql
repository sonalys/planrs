-- Who writes under each CRDT client id of a document (FR-COLLAB-024,
-- DR-0058): a JSON object from the client id, as decimal text, to the id of
-- the member who first wrote under it, or null for the server's own edits.
-- An update that adds items under another member's client id is refused.
ALTER TABLE documents
    ADD COLUMN crdt_clients jsonb NOT NULL DEFAULT '{}'::jsonb;
