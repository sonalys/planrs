-- Archived invitations disappear from the admin invitation list while keeping
-- their audit trail and the related account/relations untouched.
ALTER TABLE invitations ADD COLUMN archived_at TIMESTAMPTZ;

CREATE INDEX invitations_archived_at_idx
    ON invitations (archived_at)
    WHERE archived_at IS NOT NULL;
