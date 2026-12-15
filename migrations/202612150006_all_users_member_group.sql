INSERT INTO groups (name)
VALUES ('member')
ON CONFLICT (name) DO NOTHING;

INSERT INTO user_groups (user_id, group_name)
SELECT id, 'member'
FROM users
ON CONFLICT (user_id, group_name) DO NOTHING;
