-- Public/link access is represented by the wildcard subject "*". Tuples are
-- authorization data, not account rows, so the subject no longer needs an
-- accounts foreign key.
ALTER TABLE access_relations
    DROP CONSTRAINT IF EXISTS access_relations_subject_id_fkey;
