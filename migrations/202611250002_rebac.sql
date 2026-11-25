ALTER TABLE accounts
    ADD COLUMN role TEXT NOT NULL DEFAULT 'member';

UPDATE accounts SET role = 'admin';

ALTER TABLE accounts
    ADD CONSTRAINT accounts_role_check CHECK (role IN ('admin', 'member'));

CREATE TABLE access_relations (
    subject_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (subject_id, object_type, object_id),
    CONSTRAINT access_relations_object_type_check
        CHECK (object_type IN ('document', 'folder')),
    CONSTRAINT access_relations_relation_check
        CHECK (relation IN ('viewer', 'editor', 'blocked'))
);

CREATE INDEX access_relations_object_idx
    ON access_relations (object_type, object_id);
