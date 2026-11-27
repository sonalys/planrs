-- An invitation may suggest a username, or pin it so the visitor cannot
-- choose another one. The username is optional for ordinary invitations.
ALTER TABLE invitations ADD COLUMN username TEXT;
ALTER TABLE invitations ADD COLUMN username_pinned BOOLEAN NOT NULL DEFAULT FALSE;
