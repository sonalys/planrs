-- A role's level is one relation from the role to the workspace system
-- resource, `admin` or `member` (DR-0039, FR-WORKSPACE-006). The table key
-- (subject, object) allows only one, so a role has exactly one level.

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

-- Each role with whether its level administers the workspace. A role without
-- a level tuple administers nothing.
CREATE VIEW role_levels AS
SELECT role.name, COALESCE(level.relation = 'admin', false) AS is_admin
FROM roles role
LEFT JOIN access_relations level
    ON level.subject_id = 'role:' || role.name
   AND level.object_type = 'system'
   AND level.object_id = 'workspace';
