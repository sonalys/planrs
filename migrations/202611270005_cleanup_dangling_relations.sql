-- Access relations are keyed by text so they can address documents (UUIDs),
-- folder filter keys, and system resources. PostgreSQL therefore cannot use a
-- foreign key to cascade them. Clean up data written before the application
-- started removing these rows explicitly, then enforce the same rule at the
-- database boundary.

-- Relations pointing at hard-deleted documents are unusable. Soft-deleted
-- documents still exist and keep their grants so a restore preserves sharing.
DELETE FROM access_relations relation
WHERE relation.object_type = 'document'
  AND NOT EXISTS (
      SELECT 1 FROM documents document
      WHERE document.id::text = relation.object_id
  );

-- User subjects are UUIDs. Role subjects and the public wildcard are not.
-- Users are soft-deleted now, but older databases may still contain grants for
-- rows removed under the previous hard-delete behavior.
DELETE FROM access_relations relation
WHERE relation.subject_id ~*
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND NOT EXISTS (
      SELECT 1 FROM users user_account
      WHERE user_account.id::text = relation.subject_id
  );

-- Per-member activity is a derived profile summary, not collaboration history.
-- Raw `document_updates.actor_id` values are intentionally retained.
DELETE FROM user_document_activity activity
WHERE NOT EXISTS (
    SELECT 1 FROM users user_account
    WHERE user_account.id = activity.actor_id
);

CREATE OR REPLACE FUNCTION remove_document_access_relations()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    DELETE FROM access_relations
    WHERE object_type = 'document'
      AND object_id = OLD.id::text;
    RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS documents_remove_access_relations ON documents;
CREATE TRIGGER documents_remove_access_relations
    AFTER DELETE ON documents
    FOR EACH ROW
    EXECUTE FUNCTION remove_document_access_relations();
