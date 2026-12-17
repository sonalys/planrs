CREATE TABLE repositories (
    id UUID PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    added_by UUID REFERENCES users(id) ON DELETE SET NULL,
    added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT
);

INSERT INTO repositories (id, url, name, added_by, added_at, last_error)
SELECT
    p.id,
    p.url,
    p.name,
    CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = p.added_by) THEN p.added_by ELSE NULL END,
    p.added_at,
    p.last_error
FROM plugin_indexes p
ON CONFLICT DO NOTHING;

INSERT INTO repositories (id, url, name, added_by, added_at, last_error)
SELECT
    t.id,
    t.url,
    t.name,
    t.added_by,
    t.added_at,
    t.last_error
FROM theme_indexes t
ON CONFLICT DO NOTHING;

ALTER TABLE theme_installations
    DROP CONSTRAINT IF EXISTS theme_installations_index_id_fkey;

UPDATE theme_installations ti
SET index_id = r.id
FROM theme_indexes old_t
JOIN repositories r ON r.url = old_t.url
WHERE ti.index_id = old_t.id AND ti.index_id <> r.id;

ALTER TABLE plugin_installations
    DROP CONSTRAINT IF EXISTS plugin_installations_index_id_fkey;

ALTER TABLE plugin_installations
    RENAME COLUMN index_id TO repository_id;

ALTER TABLE plugin_installations
    ADD CONSTRAINT plugin_installations_repository_id_fkey
    FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE SET NULL;

ALTER TABLE theme_installations
    RENAME COLUMN index_id TO repository_id;

ALTER TABLE theme_installations
    ADD CONSTRAINT theme_installations_repository_id_fkey
    FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE SET NULL;

DROP TABLE plugin_indexes;
DROP TABLE theme_indexes;

INSERT INTO repositories (id, url, name, added_by)
VALUES (
    '01900000-0000-7000-8000-000000000001',
    'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
    'planrs',
    NULL
)
ON CONFLICT DO NOTHING;
