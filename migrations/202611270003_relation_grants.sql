-- Relations only grant access. Remove the legacy deny relation and replace its
-- public-document use with the private document flag, which already ignores
-- inherited access.
UPDATE documents
SET properties = properties || '{"private": true}'::jsonb
WHERE id::text IN (
    SELECT object_id
    FROM access_relations
    WHERE object_type = 'document'
      AND relation = 'blocked'
      AND subject_id = '*'
);

DELETE FROM access_relations WHERE relation = 'blocked';

ALTER TABLE access_relations
    DROP CONSTRAINT IF EXISTS access_relations_object_type_check;
ALTER TABLE access_relations
    ADD CONSTRAINT access_relations_object_type_check
    CHECK (object_type IN ('document', 'folder', 'system'));

ALTER TABLE access_relations
    DROP CONSTRAINT IF EXISTS access_relations_relation_check;
ALTER TABLE access_relations
    ADD CONSTRAINT access_relations_relation_check
    CHECK (relation IN ('owner', 'viewer', 'editor', 'admin'));

-- Admins are relation subjects too. The system grant carries workspace-wide
-- capabilities; the folder grant gives content access to the workspace tree.
INSERT INTO access_relations (subject_id, object_type, object_id, relation)
SELECT 'role:' || name, 'system', 'workspace', 'admin'
FROM roles
WHERE is_admin
ON CONFLICT (subject_id, object_type, object_id) DO NOTHING;

INSERT INTO access_relations (subject_id, object_type, object_id, relation)
SELECT 'role:' || name, 'folder', '0190a000-0000-7000-8000-000000000001', 'editor'
FROM roles
WHERE is_admin
ON CONFLICT (subject_id, object_type, object_id) DO NOTHING;

-- The workspace index does not inherit folder access, so admins need a direct
-- editor grant on it.
INSERT INTO access_relations (subject_id, object_type, object_id, relation)
SELECT 'role:' || roles.name, 'document', documents.id::text, 'editor'
FROM roles
CROSS JOIN documents
WHERE roles.is_admin
  AND documents.properties->>'content_type' = 'workspace-index'
ON CONFLICT (subject_id, object_type, object_id) DO NOTHING;
