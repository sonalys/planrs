-- Single sign-on (DR-0038, `FR-OIDC`).

-- The person's name and picture as their identity provider states them.
-- Accounts made without single sign-on leave them unset.
ALTER TABLE users
    ADD COLUMN first_name TEXT,
    ADD COLUMN last_name TEXT,
    ADD COLUMN avatar_url TEXT;

-- An identity at a provider: its issuer URL and the `sub` it asserts. A
-- username can change on either side; this link does not. An identity whose
-- account was soft-deleted keeps its row until a new account takes it over.
CREATE TABLE user_identities (
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (issuer, subject)
);

-- An account has at most one identity per provider.
CREATE UNIQUE INDEX user_identities_user_issuer_unique
    ON user_identities (user_id, issuer);
