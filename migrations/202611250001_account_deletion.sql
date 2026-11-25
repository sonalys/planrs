-- Account deletion should not remove collaboration history. The actor IDs in
-- document_updates remain as immutable audit strings after the account is gone.
ALTER TABLE document_updates
    DROP CONSTRAINT IF EXISTS document_updates_actor_id_fkey;
