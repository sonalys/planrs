DROP INDEX IF EXISTS document_snapshots_doc_counter_idx;

CREATE INDEX IF NOT EXISTS user_document_activity_document_id_idx
    ON user_document_activity (document_id);

CREATE INDEX IF NOT EXISTS invitations_created_by_idx
    ON invitations (created_by);

CREATE INDEX IF NOT EXISTS document_snapshot_blobs_document_id_idx
    ON document_snapshot_blobs (document_id);

DROP INDEX IF EXISTS user_notifications_document_id_idx;

CREATE INDEX IF NOT EXISTS user_notifications_document_id_idx
    ON user_notifications (document_id);
