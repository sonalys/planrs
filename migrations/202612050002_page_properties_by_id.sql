-- Properties of pages by id (DR-0068 (l), package 6a-3c): a page's user
-- properties are read from its document by id, and a user property stored
-- by its name before is no longer read (FR-PROP-095). The listing column
-- is a projection of the document, so a page's row keeps only the system
-- keys until its next update writes the projection; the documents' CRDT
-- states are left as they are. A table row, a page with a `source` that is
-- a non-empty string, keeps its properties by name (FR-PROP-101), as does
-- every other content type.
UPDATE documents
SET properties = (
    SELECT COALESCE(jsonb_object_agg(entry.key, entry.value), '{}'::jsonb)
    FROM jsonb_each(documents.properties) AS entry
    WHERE entry.key IN ('title', 'folder', 'parent', 'content_type', 'source', 'path')
)
WHERE properties->>'content_type' = 'page'
  AND (
      jsonb_typeof(properties->'source') IS DISTINCT FROM 'string'
      OR properties->>'source' = ''
  );
