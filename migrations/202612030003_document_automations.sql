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

CREATE INDEX document_automations_next_run_idx
    ON document_automations (next_run_at);

CREATE INDEX document_automations_plugin_triggers_idx
    ON document_automations USING GIN (plugin_triggers);

CREATE INDEX document_automations_plugin_trigger_subscriptions_idx
    ON document_automations USING GIN (plugin_trigger_subscriptions);
