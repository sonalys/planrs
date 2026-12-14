
ALTER TABLE access_relations DROP CONSTRAINT access_relations_relation_check;
ALTER TABLE access_relations ADD CONSTRAINT access_relations_relation_check
    CHECK (relation IN ('owner', 'viewer', 'editor', 'admin', 'member'));

INSERT INTO access_relations (subject_id, object_type, object_id, relation)
SELECT 'role:' || name, 'system', 'workspace',
       CASE WHEN is_admin THEN 'admin' ELSE 'member' END
FROM roles
ON CONFLICT (subject_id, object_type, object_id)
DO UPDATE SET relation = EXCLUDED.relation;

ALTER TABLE roles DROP COLUMN is_admin;

CREATE VIEW role_levels AS
SELECT role.name, COALESCE(level.relation = 'admin', false) AS is_admin
FROM roles role
LEFT JOIN access_relations level
    ON level.subject_id = 'role:' || role.name
   AND level.object_type = 'system'
   AND level.object_id = 'workspace';
