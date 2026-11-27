CREATE TABLE roles (
    name TEXT PRIMARY KEY,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Preserve roles already assigned to existing users before the foreign key
-- replaces the old hard-coded admin/member check.
INSERT INTO roles (name, is_admin)
SELECT DISTINCT role, role = 'admin' FROM users
ON CONFLICT (name) DO NOTHING;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users
    ADD CONSTRAINT users_role_fkey FOREIGN KEY (role) REFERENCES roles(name)
    ON UPDATE CASCADE ON DELETE RESTRICT;
