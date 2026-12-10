-- Multi-group membership and single built-in administrator group
-- (DR-0094, FR-WORKSPACE-006, FR-MEMBER-008, FR-MEMBER-012, FR-MEMBER-013).
--
-- Replaces single `users.role` / `invitations.role` columns with many-to-many
-- `user_groups` and `invitation_groups` join tables, renames `roles` to
-- `groups`, removes the `role_levels` view and `member` system-level tuples,
-- and renames `role:<name>` subjects to `group:<name>`.

DROP VIEW IF EXISTS role_levels;

ALTER TABLE roles RENAME TO groups;

CREATE TABLE user_groups (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_name TEXT NOT NULL REFERENCES groups(name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, group_name)
);

CREATE INDEX user_groups_group_name_idx ON user_groups (group_name);

CREATE TABLE invitation_groups (
    invitation_id UUID NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
    group_name TEXT NOT NULL REFERENCES groups(name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (invitation_id, group_name)
);

CREATE INDEX invitation_groups_group_name_idx ON invitation_groups (group_name);

INSERT INTO user_groups (user_id, group_name)
SELECT id, role FROM users
ON CONFLICT (user_id, group_name) DO NOTHING;

INSERT INTO invitation_groups (invitation_id, group_name)
SELECT id, role FROM invitations
ON CONFLICT (invitation_id, group_name) DO NOTHING;

ALTER TABLE users DROP COLUMN role;
ALTER TABLE invitations DROP COLUMN role;

-- Only `group:admin` carries the `system:workspace#admin` relation (DR-0094).
-- Drop `member` level rows and any non-admin role system grants before
-- renaming `role:*` subjects to `group:*`.
DELETE FROM access_relations
WHERE object_type = 'system'
  AND (
      relation = 'member'
      OR (subject_id LIKE 'role:%' AND subject_id <> 'role:admin')
  );

UPDATE access_relations
SET subject_id = 'group:' || substring(subject_id FROM 6)
WHERE subject_id LIKE 'role:%';

ALTER TABLE access_relations DROP CONSTRAINT access_relations_relation_check;
ALTER TABLE access_relations ADD CONSTRAINT access_relations_relation_check
    CHECK (relation IN ('owner', 'viewer', 'editor', 'admin'));
