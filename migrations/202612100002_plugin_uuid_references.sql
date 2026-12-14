
ALTER TABLE plugin_installations
    ADD COLUMN name TEXT;

UPDATE plugin_installations
SET name = COALESCE(NULLIF(btrim(manifest->'plugin'->>'name'), ''), alias);

ALTER TABLE plugin_installations
    ALTER COLUMN name SET NOT NULL;

ALTER TABLE plugin_installations
    ADD CONSTRAINT plugin_installations_name_non_empty CHECK (btrim(name) <> '');

ALTER TABLE plugin_installations
    DROP COLUMN alias;

UPDATE document_automations
SET plugin_triggers = '{}'::text[],
    plugin_trigger_subscriptions = '{}'::text[];
