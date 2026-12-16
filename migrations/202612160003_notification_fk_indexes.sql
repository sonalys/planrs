CREATE INDEX user_notifications_document_id_idx
    ON user_notifications (document_id)
    WHERE document_id IS NOT NULL;

CREATE INDEX user_notifications_actor_id_idx
    ON user_notifications (actor_id)
    WHERE actor_id IS NOT NULL;
