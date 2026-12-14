
INSERT INTO access_relations (subject_id, object_type, object_id, relation, created_at)
SELECT subject_id,
       object_type,
       btrim(object_id, '/'),
       CASE
           WHEN bool_or(relation = 'editor') THEN 'editor'
           ELSE min(relation)
       END,
       min(created_at)
FROM access_relations
WHERE object_type = 'folder'
  AND object_id <> btrim(object_id, '/')
  AND btrim(object_id, '/') <> ''
GROUP BY subject_id, object_type, btrim(object_id, '/')
ON CONFLICT (subject_id, object_type, object_id)
DO UPDATE SET relation = CASE
    WHEN access_relations.relation = 'editor' OR EXCLUDED.relation = 'editor'
    THEN 'editor'
    ELSE access_relations.relation
END;

DELETE FROM access_relations
WHERE object_type = 'folder'
  AND object_id <> btrim(object_id, '/');

CREATE INDEX IF NOT EXISTS access_relations_folder_prefix_idx
    ON access_relations (object_id text_pattern_ops)
    INCLUDE (subject_id, relation)
    WHERE object_type = 'folder';

CREATE INDEX IF NOT EXISTS access_relations_subject_covering_idx
    ON access_relations (subject_id, object_type, object_id)
    INCLUDE (relation);
