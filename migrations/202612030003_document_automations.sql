-- The scheduled automations the server runs (FR-AUTO-020–FR-AUTO-025,
-- DR-0062): of each document, every enabled automation of its register
-- `map:automations` that can run and has a schedule, as the newest stored
-- update leaves the register. Projected in the statement that stores the
-- update that changes the register, so no document is read to find what is
-- due.
--
-- `author_id` is the member whose update last changed the definition: a
-- scheduled run writes with their access. An update that leaves a
-- definition as it was keeps its author and its next run. `next_run_at`
-- moves forward when a server claims the run, before it runs, so two
-- servers never run it twice and a schedule missed while no server ran is
-- run once. `last_result` is what the last server run came to.
CREATE TABLE document_automations (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    automation_id TEXT NOT NULL,
    author_id UUID NOT NULL,
    definition JSONB NOT NULL,
    every_minutes INTEGER NOT NULL
        CONSTRAINT document_automations_every_minutes_check
        CHECK (every_minutes BETWEEN 1 AND 525600),
    next_run_at TIMESTAMPTZ NOT NULL,
    last_run_at TIMESTAMPTZ,
    last_result JSONB,
    plugin_triggers TEXT[] NOT NULL DEFAULT '{}',
    plugin_trigger_subscriptions TEXT[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (document_id, automation_id)
);

-- What is due, earliest first.
CREATE INDEX document_automations_next_run_idx
    ON document_automations (next_run_at);

-- Plugin triggers and evaluated subscriptions subscribed by enabled automations
-- (DR-0093, FR-PLUGIN-099, FR-AUTO-277, FR-AUTO-280).
CREATE INDEX document_automations_plugin_triggers_idx
    ON document_automations USING GIN (plugin_triggers);

CREATE INDEX document_automations_plugin_trigger_subscriptions_idx
    ON document_automations USING GIN (plugin_trigger_subscriptions);
