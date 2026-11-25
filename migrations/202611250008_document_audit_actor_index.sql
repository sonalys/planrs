-- Audit filtering by member should stay cheap as the trail grows.
CREATE INDEX document_audit_document_actor_id_idx
    ON document_audit (document_id, actor_id, id DESC);
