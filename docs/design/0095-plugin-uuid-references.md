# DR-0095: Immutable UUID references and editable display names for plugin installations

- **Status:** accepted (2026-12-10; amends DR-0072, DR-0073, DR-0074, DR-0084, DR-0093)
- **Specs:** `FR-PLUGIN`, `FR-AUTO`, `FR-NAV`

## Context

Under DR-0072, DR-0073, DR-0084, and DR-0093, every plugin installation carried a database UUID primary key (`id`) **and** a unique lower-case identifier `alias` (e.g. `weather`, `healthcheck`). Automations, rule headers, expression text, visual flow cards, trigger subscriptions (`document_automations.plugin_triggers` and `plugin_trigger_subscriptions`), plugin runtime call routing, and Settings hash routes (`#/settings/plugins/installed/<alias>`) all referenced installations by that string `alias`.

Using a user-facing identifier as a foreign key has three structural flaws:

1. **Renaming breaks everything.** Because `alias` is embedded directly inside stored automations, trigger keys, and URLs, an installation can never be renamed without rewriting every document CRDT and breaking bookmarked URLs.
2. **Global namespace collisions.** Treating a bare Rhai identifier as a plugin alias forced `FR-PLUGIN-014` to restrict aliases to lower-case ASCII identifiers and reserve them against automation variable names, helper functions, and built-in keywords.
3. **Inconsistency with DR-0074.** Every other mutable entity referenced by an automation—page properties, checklist blocks, table columns, and workspace users—is already stored as an immutable ID node (`<value …/>`, `<column id="…"/>`, `<user id="…"/>`) in `<expression v="1">` and resolved live to its current human-readable name.

## Decision

### 1. Immutable UUID identity + editable display name

- Every plugin installation's canonical identity across the entire stack is its immutable UUIDv7 `id`.
- Replace `plugin_installations.alias` with `plugin_installations.name` (`TEXT NOT NULL`, trimmed non-empty, 1–80 characters, no control characters; `migrations/202612100002_plugin_uuid_references.sql`).
- On install (`POST /api/admin/plugins`), `name` is optional and defaults to the plugin manifest's `plugin.name` (e.g., `"Weather"`). Multiple installations of the same plugin are permitted with any valid display names; there is no uniqueness constraint on `name`, no lower-case identifier restriction, and no global DSL namespace reservation (`FR-PLUGIN-014` is withdrawn).
- Administrators can rename any installation at any time via `PATCH /api/admin/plugins/{id}` (`{ name }`) and from the installation's detail view. A pure rename updates `plugin_installations.name`, records a host log entry, and refreshes the live plugin catalog without bumping the runtime revision or restarting a healthy background activity.
- `InstallationView` exposes both `name` (the installation's editable display name) and `plugin_name` (the manifest's original plugin name). `StorePluginView.installed` carries `[{ id, name }]`, `AvailableUpdateView` carries `{ installation_id, name, … }`, and `PluginCatalog` carries `CatalogPlugin { id, name, summary, functions, triggers }` keyed by installation UUID `id`.

### 2. Canonical `<plugin id="…"/>` reference nodes in `<expression v="1">` (amends DR-0074)

- Extend `<expression v="1">` (`crates/planrs-richtext/src/expression/`) with an inline atom element `<plugin id="<uuid>"/>`, allowed wherever `<column id="…"/>` and `<user id="…"/>` are allowed (in `Root` and `Code`, never directly in `Template` text), serialized across XML, tree JSON, ProseMirror JSON, and `fixtures/expression/v1/`.
- During Rhai generation (`crates/planrs-automation/src/dsl/document/generate.rs`), `<plugin id="<uuid>"/>` compiles to the deterministic generated identifier `v_plugin_<uuid_underscored>` (45 ASCII bytes, matching `v_col_<uuid>` for columns), so `<plugin id="<uuid>"/>.current(place)` and `on <plugin id="<uuid>"/>.health_changed(url)` require zero grammar changes in the Rhai parser.
- `scan.rs` recognizes `v_plugin_<uuid_underscored>` (`plugin_chip`) as `What::Plugin { plugin }`, providing the exact same two-way check (`FR-AUTO-212`, `FR-AUTO-213`), paste import (`FR-AUTO-209`), and live editor chip-lifting (`FR-AUTO-214`) as value and column nodes.
- `labelled()` and all diagnostics/listings replace `v_plugin_<uuid_underscored>` with the installation's live display `name` from the catalog (or `"a missing plugin"` when uninstalled/disabled), never leaking raw generated identifiers or UUIDs into user-facing text.
- `checker.rs` and `header.rs` resolve plugin receivers exclusively through `plugin_chip` -> `catalog.plugin(&installation_id)`. In lenient mode (reading stored automations), any `<plugin id="<uuid>"/>.<trigger>` header parses cleanly without corrupting stored definitions; in strict mode (editing/checking), a missing or disabled installation UUID reports a clear diagnostic at the `<plugin/>` node.
- `rewrite.rs` rewrites `v_plugin_<uuid_underscored>.<fn>(args)` to `__plugin("<uuid>", "<fn>", [args])`.
- `complete.rs` offers installed plugins by display `name` (inserting `v_plugin_<uuid_underscored>` which the editor lifts to `<plugin id="<uuid>"/>`), and after `<plugin id="<uuid>"/>.` offers that installation's functions (in expressions) or triggers (in headers).

### 3. UUID-keyed runtime, triggers, flow graph, API, and routes

- **Runtime & Triggers:** `PluginCall`, `Trigger::Plugin`, `Event::Plugin`, `Fired::Plugin`, `PluginTriggerSubscriptionKey`, `Analysis::plugins`, `Analysis::plugin_triggers`, `Plugins::call`, `TriggerDispatcher`, `PluginRepository::revision_and_state`, and `document_automations.plugin_triggers` (`"<installation_uuid>.<trigger>"`) + `plugin_trigger_subscriptions` all key exclusively by installation UUID `id` (`installation_id`).
- **Visual Flow Graph (`web/src/lib/models/automations/`):** `plugin_trigger`, `plugin_query`, and `CallNode` store `pluginInstallationId: string` (immutable UUID), compile to `<plugin id="<uuid>"/>.<member>(…)` in `<expression v="1">`, and decompile losslessly back to `pluginInstallationId`. Cards, inspector forms, pills, and summaries resolve the display name live from `pluginCatalogState.catalog`, and render a clear missing-plugin badge/diagnostic when an installation UUID is disabled or uninstalled.
- **Web Routes (`FR-NAV-012`, `FR-NAV-013`):** Settings → Plugins detail, settings, and update routes use the installation's UUID:
  - `#/settings/plugins/installed/<id>`
  - `#/settings/plugins/installed/<id>/settings`
  - `#/settings/plugins/installed/<id>/update`
  Breadcrumbs, sidebar selection IDs, and tab titles display the installation's live `name` while keeping the URL completely stable across renames.

## Consequences

### Positive

- Renaming an installed plugin updates its display name immediately across Settings, breadcrumbs, API explorer, expression chips, visual flow cards, listings, diagnostics, and logs without breaking any automation, trigger subscription, background activity, or URL.
- Administrators can use natural human-readable names (with spaces, capitals, punctuation) and install multiple copies of the same plugin without artificial slug restrictions or DSL identifier conflicts.
- Plugin references follow the exact same DR-0074 ID-node architecture as values, columns, and users, ensuring server and browser/WASM parity.

### Negative

- Breaks pre-DR-0095 alias-based automations and database rows. Per user direction, existing development/seed data is reseeded cleanly rather than carrying alias compatibility shims.

### Invariants

- No stored automation expression, flow node, trigger subscription key, or Settings URL stores a plugin installation's mutable display `name`; all persistent references use its immutable UUID `id`.
- Raw generated plugin names (`v_plugin_<uuid>`) never appear in user-facing diagnostics, completions, or automation listings.
- Renaming an installed plugin preserves all automations, scheduled/triggered runs, active background leases, and open detail URLs.

## Alternatives considered

1. **Keep `alias` and cascade-rewrite documents on rename.** Rejected: automations live inside signed/encrypted Yjs CRDT documents across offline devices; rewriting every document on rename is racy, breaks offline edits, and still breaks external links.
2. **Encode plugin UUIDs inside a string helper call like `plugin("<uuid>").fn(…)`.** Rejected: violates DR-0074's atom-node UX where references render as live-named inline chips that delete/select atomically and cannot be half-edited.

## Code anchors

- `migrations/202612100002_plugin_uuid_references.sql`
- `crates/planrs-richtext/src/expression/` (`tree.rs`, `xml.rs`, `json.rs`, `names.rs`) & `fixtures/expression/v1/`
- `crates/planrs-automation/src/` (`plugins.rs`, `model.rs`, `analysis.rs`, `listing.rs`, `run.rs`, `rules.rs`, `rules/{check,exec}.rs`, `dsl/{scan,document,header,complete}.rs`, `dsl/check/{checker,rewrite,typing}.rs`)
- `crates/planrs-crdt/src/automations.rs`, `crates/planrs-wasm/src/{automations,expression}.rs`
- `src/ports/{error,plugins,repository/documents}.rs`, `src/adapters/{postgres,memory}/{plugins,documents}.rs`
- `src/services/plugins.rs`, `src/services/plugins/{dto,store,background}.rs`, `src/services/planning.rs`, `src/controller/{plugins,automations}.rs`
- `web/src/lib/api/plugins.ts`, `web/src/lib/app/plugins/`, `web/src/lib/navigation/router.ts`, `web/src/lib/app/workspace/{settings,sidebarSelection}.svelte.ts`
- `web/src/lib/models/automations/`, `web/src/lib/components/app/automations/`, `web/src/lib/components/app/plugins/`
