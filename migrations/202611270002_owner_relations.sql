-- Document owners are recorded as an access relation so the author keeps
-- access to private documents and may manage sharing. Ownership only grants
-- access while the document's `private` property is set.
ALTER TABLE access_relations
    DROP CONSTRAINT IF EXISTS access_relations_relation_check;

ALTER TABLE access_relations
    ADD CONSTRAINT access_relations_relation_check
    CHECK (relation IN ('owner', 'viewer', 'editor', 'blocked'));

-- Backfill ownership from the first recorded author. Existing explicit
-- relations win; an owner row is only added when the subject has no grant yet.
INSERT INTO access_relations (subject_id, object_type, object_id, relation)
SELECT author_id::text, 'document', id::text, 'owner'
FROM documents
WHERE author_id IS NOT NULL
ON CONFLICT (subject_id, object_type, object_id) DO NOTHING;
