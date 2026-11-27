-- Invitation links let an administrator choose the new member's role before
-- sharing a single-use URL. Only the hash of the code is stored, so a database
-- leak cannot be used to redeem outstanding invitations.
CREATE TABLE invitations (
    id UUID PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL REFERENCES roles(name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    used_by UUID REFERENCES users(id) ON DELETE SET NULL,
    revoked_at TIMESTAMPTZ,
    CONSTRAINT invitations_single_use_check
        CHECK (used_at IS NULL OR revoked_at IS NULL)
);

-- Look up outstanding invitations quickly so expired and cancelled links are
-- rejected without scanning the full history.
CREATE INDEX invitations_active_idx
    ON invitations (expires_at)
    WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE INDEX invitations_created_at_idx
    ON invitations (created_at DESC);
