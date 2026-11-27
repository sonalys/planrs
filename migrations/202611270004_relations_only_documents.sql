-- Access is resolved entirely from relations. Document access no longer reads a
-- `private` property, so drop the flag from any pre-existing local databases.
UPDATE documents
SET properties = properties - 'private'
WHERE properties ? 'private';

-- Backfill ownership for documents created after the ownership migration but
-- before the seeder started recording owner relations.
INSERT INTO access_relations (subject_id, object_type, object_id, relation)
SELECT documents.author_id::text, 'document', documents.id::text, 'owner'
FROM documents
WHERE documents.author_id IS NOT NULL
  AND NOT EXISTS (
      SELECT 1
      FROM access_relations existing
      WHERE existing.object_type = 'document'
        AND existing.object_id = documents.id::text
        AND existing.relation = 'owner'
  )
ON CONFLICT (subject_id, object_type, object_id) DO NOTHING;

-- A document has at most one owner relation. The application enforces that the
-- owner always exists; this index prevents concurrent transfers from leaving
-- duplicate owners behind.
CREATE UNIQUE INDEX IF NOT EXISTS access_relations_single_owner
    ON access_relations (object_type, object_id)
    WHERE relation = 'owner';
