CREATE TABLE document_trigger_index (
    document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    indexed BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX document_trigger_index_pending_idx
    ON document_trigger_index (document_id)
    WHERE NOT indexed;

CREATE TABLE document_trigger_owners (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    owner_kind TEXT NOT NULL CHECK (owner_kind IN ('block', 'property', 'automation', 'plugin')),
    owner_id TEXT NOT NULL,
    owner_type TEXT NOT NULL,
    parent_block_id TEXT,
    PRIMARY KEY (document_id, owner_kind, owner_id)
);

CREATE INDEX document_trigger_owners_parent_idx
    ON document_trigger_owners (document_id, parent_block_id)
    WHERE parent_block_id IS NOT NULL;

CREATE TABLE document_triggers (
    document_id UUID NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    slot_key TEXT NOT NULL DEFAULT '',
    parent_block_id TEXT,
    recurrence_kind TEXT NOT NULL CHECK (recurrence_kind IN ('one_shot', 'interval', 'cron', 'state_gated')),
    recurrence_json JSONB,
    missed_policy TEXT NOT NULL CHECK (missed_policy IN ('suppress_past_on_learn', 'fire_if_missed', 'skip_to_next_future')),
    missed_window_ms BIGINT,
    locality TEXT NOT NULL CHECK (locality IN ('server_only', 'device_event')),
    fire_at TIMESTAMPTZ,
    occurrence_key TEXT,
    last_fired_occurrence_key TEXT,
    last_fired_at TIMESTAMPTZ,
    notification_json JSONB,
    spec_hash TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (document_id, owner_kind, owner_id, trigger_kind, slot_key),
    FOREIGN KEY (document_id, owner_kind, owner_id)
        REFERENCES document_trigger_owners (document_id, owner_kind, owner_id)
        ON DELETE CASCADE
);

CREATE INDEX document_triggers_due_idx
    ON document_triggers (fire_at, document_id)
    WHERE fire_at IS NOT NULL
      AND (last_fired_occurrence_key IS NULL
           OR last_fired_occurrence_key IS DISTINCT FROM occurrence_key);

CREATE INDEX document_triggers_parent_kind_idx
    ON document_triggers (document_id, parent_block_id, trigger_kind)
    WHERE parent_block_id IS NOT NULL;

CREATE TABLE document_trigger_dependencies (
    document_id UUID NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    slot_key TEXT NOT NULL DEFAULT '',
    source_document_id UUID NOT NULL,
    source_property TEXT NOT NULL,
    PRIMARY KEY (document_id, owner_kind, owner_id, trigger_kind, slot_key, source_document_id, source_property),
    FOREIGN KEY (document_id, owner_kind, owner_id, trigger_kind, slot_key)
        REFERENCES document_triggers (document_id, owner_kind, owner_id, trigger_kind, slot_key)
        ON DELETE CASCADE
);

CREATE INDEX document_trigger_dependencies_source_idx
    ON document_trigger_dependencies (source_document_id);

CREATE TABLE automation_trigger_subscriptions (
    document_id UUID NOT NULL,
    automation_id TEXT NOT NULL,
    target_owner_kind TEXT NOT NULL CHECK (target_owner_kind IN ('block', 'property', 'automation', 'plugin')),
    target_owner_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    match_scope TEXT NOT NULL CHECK (match_scope IN ('exact', 'children')),
    inputs_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (document_id, automation_id, target_owner_kind, target_owner_id, trigger_kind, match_scope, inputs_json),
    FOREIGN KEY (document_id, automation_id)
        REFERENCES document_automations (document_id, automation_id)
        ON DELETE CASCADE
);

CREATE INDEX automation_trigger_subscriptions_lookup_idx
    ON automation_trigger_subscriptions (document_id, target_owner_kind, target_owner_id, trigger_kind, match_scope);

CREATE INDEX automation_trigger_subscriptions_plugin_idx
    ON automation_trigger_subscriptions (target_owner_kind, target_owner_id, trigger_kind, inputs_json)
    WHERE target_owner_kind = 'plugin';

INSERT INTO document_trigger_index (document_id, indexed, updated_at)
SELECT id, false, updated_at
FROM documents
ON CONFLICT (document_id) DO NOTHING;

INSERT INTO document_trigger_owners (document_id, owner_kind, owner_id, owner_type, parent_block_id)
SELECT DISTINCT document_id, 'block', block_id, 'poll', NULL
FROM document_automation_poll_deadlines
ON CONFLICT (document_id, owner_kind, owner_id) DO NOTHING;

INSERT INTO document_triggers (
    document_id, owner_kind, owner_id, trigger_kind, slot_key, parent_block_id,
    recurrence_kind, recurrence_json, missed_policy, missed_window_ms, locality,
    fire_at, occurrence_key, last_fired_occurrence_key, last_fired_at,
    notification_json, spec_hash, updated_at
)
SELECT DISTINCT ON (document_id, block_id)
    document_id,
    'block',
    block_id,
    'poll.deadline',
    '',
    NULL,
    'one_shot',
    '{"kind":"one_shot"}'::jsonb,
    'suppress_past_on_learn',
    NULL,
    'server_only',
    deadline_at,
    CASE WHEN deadline_at IS NOT NULL
         THEN 'deadline:' || ROUND(EXTRACT(EPOCH FROM deadline_at) * 1000)::bigint::text
         ELSE NULL END,
    CASE WHEN fired_deadline_at IS NOT NULL
         THEN 'deadline:' || ROUND(EXTRACT(EPOCH FROM fired_deadline_at) * 1000)::bigint::text
         ELSE NULL END,
    fired_deadline_at,
    NULL,
    '',
    now()
FROM document_automation_poll_deadlines
ORDER BY document_id, block_id, fired_deadline_at DESC NULLS LAST, deadline_at DESC NULLS LAST
ON CONFLICT (document_id, owner_kind, owner_id, trigger_kind, slot_key) DO NOTHING;

INSERT INTO document_trigger_dependencies (
    document_id, owner_kind, owner_id, trigger_kind, slot_key, source_document_id, source_property
)
SELECT DISTINCT
    document_id, 'block', block_id, 'poll.deadline', '', source_document_id, source_property
FROM document_automation_poll_deadlines
WHERE source_document_id IS NOT NULL
  AND source_property IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO automation_trigger_subscriptions (
    document_id, automation_id, target_owner_kind, target_owner_id, trigger_kind, match_scope, inputs_json
)
SELECT DISTINCT
    document_id, automation_id, 'block', block_id, 'poll.deadline', 'exact', '{}'
FROM document_automation_poll_deadlines
ON CONFLICT DO NOTHING;

INSERT INTO document_trigger_owners (document_id, owner_kind, owner_id, owner_type, parent_block_id)
SELECT DISTINCT ON (document_id, task_id)
    document_id,
    'block',
    task_id,
    'recurring_task',
    CASE WHEN trigger_block_id = task_id THEN NULL ELSE trigger_block_id END
FROM document_automation_recurring_due
ORDER BY document_id, task_id, (trigger_block_id = task_id) ASC
ON CONFLICT (document_id, owner_kind, owner_id) DO NOTHING;

INSERT INTO document_triggers (
    document_id, owner_kind, owner_id, trigger_kind, slot_key, parent_block_id,
    recurrence_kind, recurrence_json, missed_policy, missed_window_ms, locality,
    fire_at, occurrence_key, last_fired_occurrence_key, last_fired_at,
    notification_json, spec_hash, updated_at
)
SELECT DISTINCT ON (document_id, task_id)
    document_id,
    'block',
    task_id,
    'recurring.task_due',
    '',
    CASE WHEN trigger_block_id = task_id THEN NULL ELSE trigger_block_id END,
    'state_gated',
    '{"kind":"state_gated"}'::jsonb,
    'suppress_past_on_learn',
    NULL,
    'server_only',
    due_at,
    CASE WHEN due_at IS NOT NULL
         THEN 'legacy_due:' || ROUND(EXTRACT(EPOCH FROM due_at) * 1000)::bigint::text
         ELSE NULL END,
    CASE WHEN fired_due_at IS NOT NULL
         THEN 'legacy_due:' || ROUND(EXTRACT(EPOCH FROM fired_due_at) * 1000)::bigint::text
         ELSE NULL END,
    fired_due_at,
    NULL,
    '',
    now()
FROM document_automation_recurring_due
ORDER BY document_id, task_id, fired_due_at DESC NULLS LAST, due_at DESC NULLS LAST
ON CONFLICT (document_id, owner_kind, owner_id, trigger_kind, slot_key) DO NOTHING;

INSERT INTO automation_trigger_subscriptions (
    document_id, automation_id, target_owner_kind, target_owner_id, trigger_kind, match_scope, inputs_json
)
SELECT DISTINCT
    document_id,
    automation_id,
    'block',
    trigger_block_id,
    'recurring.task_due',
    CASE WHEN trigger_block_id = task_id THEN 'exact' ELSE 'children' END,
    '{}'
FROM document_automation_recurring_due
ON CONFLICT DO NOTHING;

INSERT INTO automation_trigger_subscriptions (
    document_id, automation_id, target_owner_kind, target_owner_id, trigger_kind, match_scope, inputs_json
)
SELECT
    a.document_id,
    a.automation_id,
    'plugin',
    (sub::jsonb)->>'installation_id',
    (sub::jsonb)->>'trigger',
    'exact',
    COALESCE((sub::jsonb)->>'inputs_json', '{}')
FROM document_automations a,
     unnest(a.plugin_trigger_subscriptions) AS sub
WHERE (sub::jsonb)->>'installation_id' IS NOT NULL
  AND (sub::jsonb)->>'trigger' IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO automation_trigger_subscriptions (
    document_id, automation_id, target_owner_kind, target_owner_id, trigger_kind, match_scope, inputs_json
)
SELECT
    a.document_id,
    a.automation_id,
    'plugin',
    split_part(trig, '.', 1),
    substring(trig FROM position('.' IN trig) + 1),
    'exact',
    '{}'
FROM document_automations a,
     unnest(a.plugin_triggers) AS trig
WHERE position('.' IN trig) > 1
  AND cardinality(a.plugin_trigger_subscriptions) = 0
ON CONFLICT DO NOTHING;

DROP TABLE document_automation_poll_deadlines;
DROP TABLE document_automation_recurring_due;
DROP INDEX document_automations_plugin_triggers_idx;
DROP INDEX document_automations_plugin_trigger_subscriptions_idx;
ALTER TABLE document_automations
    DROP COLUMN plugin_triggers,
    DROP COLUMN plugin_trigger_subscriptions;
