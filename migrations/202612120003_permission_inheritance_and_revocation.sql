
ALTER TABLE access_relations DROP CONSTRAINT access_relations_relation_check;
ALTER TABLE access_relations ADD CONSTRAINT access_relations_relation_check
    CHECK (relation IN ('owner', 'viewer', 'editor', 'admin', 'none'));
