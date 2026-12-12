-- Inherited permission revocation (`none`) and object-level inheritance
-- breaks (`subject_id = 'inherit', relation = 'none'`) (DR-0103,
-- FR-ACCESS-001, FR-ACCESS-017, FR-ACCESS-018, FR-GRAPHQL-007).

ALTER TABLE access_relations DROP CONSTRAINT access_relations_relation_check;
ALTER TABLE access_relations ADD CONSTRAINT access_relations_relation_check
    CHECK (relation IN ('owner', 'viewer', 'editor', 'admin', 'none'));
