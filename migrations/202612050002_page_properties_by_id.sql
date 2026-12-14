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
