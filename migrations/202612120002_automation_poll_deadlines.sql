-- Server-side projection of poll-block deadline triggers (`DR-0102`,
-- `FR-AUTO-306`, `FR-AUTO-307`).
--
-- One row per `(document_id, automation_id, block_id)` watched by an enabled
-- `#Poll.deadline` trigger. `deadline_at` is the resolved UTC expiry instant
-- (`NULL` when the poll is closed, has no valid deadline, or references a
-- missing/trashed source document). `source_document_id` and `source_property`
-- record linked `poll.deadlineRef` sources so target property edits,
-- soft-deletes, and restores re-resolve `deadline_at` and controller checks
-- enforce `can_read(source_document_id)` without leaking cross-page dates.
--
-- `fired_deadline_at` records the exact `deadline_at` already claimed/fired
-- (or already in the past at registration/reopen time per `FR-AUTO-066`),
-- preventing duplicate fires across scheduler ticks and multi-server instances
-- while re-arming automatically when `deadline_at` moves to a new future time.
CREATE TABLE document_automation_poll_deadlines (
    document_id UUID NOT NULL,
    automation_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    deadline_at TIMESTAMPTZ,
    source_document_id UUID,
    source_property TEXT,
    fired_deadline_at TIMESTAMPTZ,
    PRIMARY KEY (document_id, automation_id, block_id),
    FOREIGN KEY (document_id, automation_id)
        REFERENCES document_automations (document_id, automation_id)
        ON DELETE CASCADE
);

-- Due poll deadlines, earliest first, skipping already-fired or cleared rows.
CREATE INDEX document_automation_poll_deadlines_due_idx
    ON document_automation_poll_deadlines (deadline_at)
    WHERE deadline_at IS NOT NULL
      AND (fired_deadline_at IS NULL OR fired_deadline_at IS DISTINCT FROM deadline_at);

-- Reverse lookup for refreshing cross-page `deadlineRef` rows when the
-- referenced document's properties, trash state, or restore state change.
CREATE INDEX document_automation_poll_deadlines_source_idx
    ON document_automation_poll_deadlines (source_document_id)
    WHERE source_document_id IS NOT NULL;
