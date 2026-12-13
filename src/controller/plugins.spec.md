# Plugins Specification

Status: implemented (2026-12-12)

Scope: WebAssembly plugins (DR-0072, DR-0084, DR-0093): the store indexes an
administrator adds by URL, per-plugin developer ed25519 signing and key
pinning, bundled plugin icons with a generic fallback, the store that
auto-loads and checks for updates on page open, pre-update API and manifest
breaking-change alerts and in-place upgrades, extensible capability
declarations, installing one, its settings and secrets, the network it may
reach, its sandbox and storage, a single optional persistent server-side
background activity per installation emitting typed automation triggers, loading
plugins when the server starts and turning off one that cannot load, its log,
and the catalog that tells automations what functions and triggers each
installation offers. How automations call and are triggered by plugins is in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-130`–`FR-AUTO-138`, `FR-AUTO-275`–`FR-AUTO-279`, DR-0073, DR-0093). A
proof of concept.

Implemented by: `wit/planrs-plugin/host.wit`,
`crates/planrs-net/src/lib.rs`, `crates/planrs-plugins/`,
`crates/planrs-automation/src/plugins.rs`,
`src/services/plugins.rs` (`src/services/plugins/{dto,store,background}.rs`),
`src/controller/plugins.rs`, `src/ports/plugins.rs`,
`src/adapters/postgres/plugins.rs`, `src/adapters/memory/plugins.rs` (the
test fake), `migrations/202612050001_plugins.sql`, `src/main.rs`,
`web/src/lib/api/plugins.ts`, `web/src/lib/app/plugins/plugins.svelte.ts`,
`web/src/lib/app/plugins/pluginCatalog.svelte.ts` (the catalog kept on the device),
`web/src/lib/components/app/plugins/`, `web/src/lib/components/app/SettingsPage.svelte`,
`web/src/lib/navigation/router.ts` (`#/settings/plugins`);
the examples `plugins/weather/`, `plugins/healthcheck/`, `plugins/index/`, and
`plugins/published/`. Related specs:
[`product.spec.md`](../../docs/specs/product.spec.md) (`FR-ACCESS`,
`NFR-OBS`), [`install.spec.md`](../../scripts/install.spec.md) (the secret
key), [`link_previews.spec.md`](link_previews.spec.md) (the address rules).

## Context

Why plugins are WebAssembly components with WIT interfaces, run only on the
server, with an administrator's network grants, is
[DR-0072](../../docs/design/0072-webassembly-plugins.md). Why store indexes
are added by URL alone while each plugin is signed and pinned by its
developer's ed25519 key, how bundled icons, automatic update checks,
breaking-change alerts, in-place upgrades, and extensible capability
declarations work, is
[DR-0084](../../docs/design/0084-plugin-store-developer-signing-and-upgrades.md).
Why automations call them as typed functions, and how a run waits for them
without holding the document, is
[DR-0073](../../docs/design/0073-automations-call-plugins.md).

## Actors

- **Administrator** — adds indexes, installs, configures, turns on and off,
  and removes plugins, and reads their logs.
- **Member** — uses enabled installations in automations; sees their typed
  functions, nothing of their settings.
- **Server** — downloads, stores, loads, and runs plugins.
- **Plugin** — a WebAssembly component; sees its arguments, its settings,
  its storage, and the destinations it was granted.

## Definitions

- **Index** — a format-v2 JSON list of plugins and their versions at a URL,
  where each plugin carries its developer's ed25519 public key and each
  version carries the developer's ed25519 signature over its plugin file.
- **Plugin file** (artifact) — a WebAssembly component with its manifest in
  the custom section `planrs-plugin`, identified by its SHA-256 and signed by
  its developer's ed25519 key.
- **Manifest** — the plugin's id, name, version, developer public key,
  optional bundled icon, declared capabilities, host version, settings,
  sandbox request, and docs.
- **Installation** — one use of one plugin version identified by an immutable
  UUID `id`, with an editable human-readable display **name**, pinned developer
  public key, settings, secrets, grants, limits, state, and revision.
- **Grant** — a destination an installation may send web requests to: a
  scheme, a host (or `*.` and a domain), an optional port, and whether
  private addresses are allowed.
- **Catalog** — the typed functions of every enabled, loaded installation.

## Functional requirements

### The switch and the indexes

- **FR-PLUGIN-001** When `PLANRS_PLUGINS` is not `on`, the system shall load
  no plugin, answer every administrator plugin endpoint with 404, and give
  an empty catalog; any value other than `on` or `off` shall stop startup.
- **FR-PLUGIN-002** When an administrator adds an index by its `https://` URL
  (without needing an index public key), the system shall fetch and validate
  the format-v2 index JSON and add it only when it is readable and valid,
  naming why otherwise.
- **FR-PLUGIN-003** The system shall read a `file:` index only when
  `PLANRS_PLUGIN_FILE_INDEXES` is `on`, and refuse one otherwise.
- **FR-PLUGIN-004** When an administrator opens the plugins page, the system
  shall automatically fetch every index, list each plugin with its icon,
  capabilities, developer key, versions, and which installations (`id`, `name`)
  already install it, check every installation for newer versions, and report
  why any index could not be read.
- **FR-PLUGIN-005** When an administrator removes an index, the system shall
  keep the installations made from it.

### Installing

- **FR-PLUGIN-010** When an administrator inspects a plugin version, the
  system shall download its file and show its manifest's settings and
  sandbox request and its typed functions, or every problem that stops it
  from being installed.
- **FR-PLUGIN-011** The system shall refuse a plugin file whose SHA-256,
  size, plugin id, version, host version, developer public key, or ed25519
  artifact signature does not match what its index entry and manifest declare.
- **FR-PLUGIN-012** The system shall download plugin files only on the
  server, keep them in its database, and never send one to a browser.
- **FR-PLUGIN-013** The system shall refuse a plugin file with no readable
  manifest, a host version it does not support, a function whose types do not
  map to the automation language's (naming the function and the type), or an
  import it does not provide.
- **FR-PLUGIN-014** Withdrawn (2026-12-10, DR-0095): plugin installations are
  referenced by immutable UUID `id` rather than a unique lower-case `alias`
  identifier, and display names are governed by `FR-PLUGIN-101`. The ID is
  retired and is not reused.
- **FR-PLUGIN-015** The system shall refuse settings that do not fit the
  manifest (a required one missing, a value of the wrong kind, out of range,
  too long, not matching its pattern, or not one of its choices), naming
  each by its key.
- **FR-PLUGIN-016** When an administrator installs a plugin, the system shall
  let them grant each destination the manifest asks for or not, add others,
  and set each limit, capped at the server's maximum.
- **FR-PLUGIN-017** When an administrator removes an installation, the system
  shall remove its settings, secrets, storage, and log.
- **FR-PLUGIN-018** When an administrator changes an installation's settings,
  secrets, grants, or limits, the system shall raise its revision and use the
  change from the next call on.
- **FR-PLUGIN-100** When an administrator installs a plugin from a store index
  or reviews an available update, the system shall present the inspection,
  developer signature verification, settings, sandbox permissions, and
  automation API preview on a dedicated full-page screen matching the installed
  plugin detail page rather than in a modal dialog, and navigate to the
  installation's detail page once installed or updated.
- **FR-PLUGIN-101** (DR-0095) Every plugin installation shall be identified
  canonically by an immutable UUID `id` and carry a human-readable display
  `name` (defaulting to the plugin manifest's `plugin.name` when omitted on
  install, trimmed non-empty, at most 80 characters, and containing no control
  characters); multiple installations of the same plugin shall be allowed with
  any valid display names without uniqueness or identifier-syntax restrictions.
- **FR-PLUGIN-102** (DR-0095) When an administrator renames an installation via
  `PATCH /api/admin/plugins/{id}` (`{ name }`) or its detail page, the system
  shall validate and persist the new display `name`, record a host log entry,
  refresh the live catalog immediately, and leave existing automations, trigger
  subscriptions, running background activities, and installation URLs working
  uninterrupted without requiring a runtime reload.

### Loading and state

- **FR-PLUGIN-020** When the server starts, the system shall load every
  enabled installation before it runs any automation.
- **FR-PLUGIN-021** When an installation fails to load (its file missing or
  changed, its manifest or types unreadable, its secrets not decryptable, its
  settings invalid, compiling, linking, or starting it failing, or 60 seconds
  passing), the system shall turn it off, keep the step and the reason, write
  them to its log, and start anyway.
- **FR-PLUGIN-022** When an administrator turns an installation on, the system
  shall load it, and keep it off with the new reason when that fails.
- **FR-PLUGIN-023** The system shall show administrators each installation's
  state: on, turned off by an administrator, or failed to load with the step,
  the reason, and when.
- **FR-PLUGIN-024** Before each call, the system shall read the installation's
  revision and state, load a newer revision first, and call no installation
  that is off.

### Settings and secrets

- **FR-PLUGIN-030** The system shall show an administrator a form of the
  manifest's settings, in its groups, each with its label, help, default, and
  the control its kind needs, and check each value before saving.
- **FR-PLUGIN-031** The system shall show a secret setting only as set or not
  set, and let an administrator replace or clear it.
- **FR-PLUGIN-032** The system shall store secret settings encrypted with
  `PLANRS_SECRET_KEY`, and refuse to save one when the key is not set.
- **FR-PLUGIN-033** The system shall return no secret value from any endpoint.
- **FR-PLUGIN-034** The system shall replace each secret value of an
  installation (of 4 characters or more) with `[secret]` in its log and in
  the failures its calls report.
- **FR-PLUGIN-035** When a plugin exports `planrs:plugin/validation@0.1.0`
  (`validate-settings: func() -> list<setting-problem>`), the system shall
  invoke it in an offline, read-only sandbox (no network grants, no persisted
  storage writes, no background or trigger hostcalls, bounded memory and
  timeout, and secret-redacted messages) against candidate settings (with
  manifest defaults applied) and secrets before saving an installation on
  install, settings update, or upgrade (and during load); any returned
  `setting-problem` whose `key` matches a manifest setting shall be surfaced
  under `settings.<key>` (or `secrets.<key>` for secret settings) and any other
  problem or sandbox failure shall be surfaced under `settings`, refusing to
  save until resolved.

### The network

- **FR-PLUGIN-040** The system shall send a plugin's web request only when its
  URL's scheme, host, and port match one of the installation's grants,
  `https` unless a grant names `http`.
- **FR-PLUGIN-041** The system shall resolve the request's host itself and
  refuse the request when any address is not public, unless the matching grant
  allows private addresses.
- **FR-PLUGIN-042** The system shall refuse a request to a loopback,
  link-local, unspecified, or cloud metadata address whatever the grant.
- **FR-PLUGIN-043** The system shall connect only to the addresses it checked.
- **FR-PLUGIN-044** The system shall use no proxy and follow no redirect,
  giving the plugin the redirect as its answer.
- **FR-PLUGIN-045** The system shall drop the `host`, `connection`,
  `content-length`, `transfer-encoding`, and `proxy-*` headers a plugin sets.
- **FR-PLUGIN-046** When a request is refused, the system shall give the
  plugin its `denied` error and write a line to its log naming the host and
  the rule, not the path.
- **FR-PLUGIN-047** When a response body passes 1 MiB, the system shall stop
  reading it and give the plugin its `too-large` error.
- **FR-PLUGIN-048** (DR-0093) In plugin manifest `[sandbox].network` URLs,
  installation network grants, and the administrator network-grant editor, the
  system shall accept wildcard hosts for domains and subdomains: `*` (e.g.
  `https://*` or `http://*`) matching any valid hostname on the granted scheme
  and port (displayed with an explicit broad-access notice in the admin UI), and
  `*.<domain>` (e.g. `https://*.example.com`) matching both the apex `<domain>`
  and any subdomain of `<domain>` while refusing unrelated suffix lookalikes;
  private addresses shall remain opt-in (`FR-PLUGIN-041`) and loopback,
  link-local, unspecified, and cloud metadata addresses shall remain refused
  (`FR-PLUGIN-042`).

### The sandbox and storage

- **FR-PLUGIN-050** The system shall run each call in a new instance of the
  plugin, so nothing of a call is kept but what it writes to its storage.
- **FR-PLUGIN-051** The system shall give a plugin no arguments, environment,
  directory, or socket, an empty standard input, and its standard output and
  error as log lines.
- **FR-PLUGIN-052** (amended by `FR-PLUGIN-103`) The system shall stop a call
  whose memories together pass its limit (32 MiB unless set, min 1 MiB, at most
  256 MiB), or that makes more instances, memories, or tables than a plugin
  needs.
- **FR-PLUGIN-053** (amended by `FR-PLUGIN-103`) The system shall stop a call
  that runs longer than its limit (10 seconds unless set, min 100 ms, at most
  60 seconds).
- **FR-PLUGIN-054** (amended by `FR-PLUGIN-103`) The system shall refuse a
  call's web requests past its limit (4 unless set, at most 32) with the
  `too-many-requests` error.
- **FR-PLUGIN-055** The system shall run at most 8 plugin calls at a time on a
  server, the others waiting their turn within their own time limit.
- **FR-PLUGIN-056** (amended by `FR-PLUGIN-103`) The system shall keep for each
  installation a store of at most its limit (64 KiB unless set, at most 10 MiB),
  counting key and value bytes, and refuse a write past it with
  `quota-exceeded`.
- **FR-PLUGIN-057** The system shall give a call the store as it was when the
  call started, and keep the call's writes only when the call succeeds, all
  together.
- **FR-PLUGIN-058** The system shall show an administrator how many bytes an
  installation stores, not what, and let them empty it.

### Logs

- **FR-PLUGIN-060** The system shall keep in an installation's log the lines
  the plugin writes, its standard output and error, and the server's lines
  about it: loading and failing to load, being turned on and off, changes to
  its settings and grants, a refused request, a limit, a trap, a timeout, and
  one line per call with the function, the automation, how long it took, and
  how it ended.
- **FR-PLUGIN-061** The system shall keep at most 2 KiB of a line and 200
  lines of a call, followed by one line saying how many it dropped.
- **FR-PLUGIN-062** The system shall keep an installation's lines for 7 days,
  and at most its 50,000 newest.
- **FR-PLUGIN-063** The system shall show an installation's log only to
  administrators, answering anyone else with 403.
- **FR-PLUGIN-064** The system shall show an administrator an installation's
  log on that installation's detail page—directly inside the Activity card when
  logs are the card's only content, or collapsed by default behind a `Logs`
  disclosure when the installation declares a persistent background
  activity—newest last, filtered by level, with earlier lines on request, and
  add new lines while visible.

### The catalog

- **FR-PLUGIN-070** (amended by DR-0095) The system shall give every signed-in
  member the catalog: for each enabled, loaded installation its immutable UUID
  `id`, editable display `name`, summary, functions, and triggers (each query,
  command, or trigger with its parameters' and result's types and docs), and
  nothing of its settings, grants, or state.
- **FR-PLUGIN-071** The system shall type a plugin's function in the
  automation language's types as DR-0072's table says (including
  `planrs:plugin/types.url` mapped to `link` / `Type::Url` alongside `json`,
  `time`, and `place`), a record's `kebab-case` fields and a function's name in
  `snake_case`.

### Developer signing, icons, updates, and capabilities (DR-0084)

- **FR-PLUGIN-080** When an administrator inspects or installs a plugin from
  an index, the system shall verify the downloaded plugin file's ed25519
  signature against the developer's public key declared in both the index and
  the plugin's manifest, display the developer key and fingerprint in a
  floating popover anchored to the verification badge without shifting
  surrounding page layout (supporting optional expected-key comparison on
  client and server), and pin that developer public key on the installation.
- **FR-PLUGIN-081** When a plugin declares an icon in its manifest or index
  entry, the system shall accept only a bundled base64 image data URI
  (`svg+xml`, `png`, `webp`, or `jpeg`, at most 32 KiB, with active scripts
  and external references rejected in SVGs), refuse external icon URLs, and
  render a generic default plugin icon whenever a plugin provides no icon or
  its icon fails to decode.
- **FR-PLUGIN-082** When an administrator opens the plugins page, the system
  shall automatically load all added indexes and check every installed plugin
  for newer semantic versions across those indexes, surfacing available
  updates (including major version bumps, host interface changes, and
  developer key mismatches) without downloading plugin binaries until
  inspected.
- **FR-PLUGIN-083** Before updating an installation, the system shall download
  and verify the target plugin file against the installation's pinned
  developer public key (refusing any key mismatch or invalid signature),
  compare the current installation's API and manifest against the candidate's
  API and manifest (exported functions, kinds, parameters, return types and
  record fields, host version, capabilities, settings, and sandbox requests),
  alert the administrator to every breaking change, and require explicit
  acknowledgement on both UI and server before applying a breaking update.
- **FR-PLUGIN-084** (amended by DR-0095) When an administrator confirms an
  update to an installation, the system shall update it in place—preserving its
  id, display name, storage, logs, and pinned developer public key—apply any
  updated settings, secrets, grants, and limits, raise its revision, reload it
  when enabled (turning it off with why on failure), refresh the catalog, and
  remove unreferenced artifacts.
- **FR-PLUGIN-085** When a plugin declares integration `capabilities` (or
  defaults to `["automations"]` from automation exports), the system shall
  validate capability identifiers, preserve unknown future capabilities when
  reading indexes, surface them in the store and dialogs, and detect removed
  or added capabilities during upgrade compatibility checks.
- **FR-PLUGIN-086** When an administrator browses the plugins page, the system
  shall allow filtering store listings by search text, capability, and
  installation state (including hiding already-installed plugins and isolating
  plugins with available updates) and filtering installed plugins by search
  text, capability, runtime state, or update availability.
- **FR-PLUGIN-087** When an administrator views the plugins page, the system
  shall surface update status without a redundant all-up-to-date banner:
  showing checking or source-error status when relevant, `Latest` chips on
  up-to-date plugins, and available updates with version transitions,
  breaking/key-mismatch risk, and direct review-update actions across the
  updates banner, Installed view, Store cards, and extension detail page.
- **FR-PLUGIN-088** (DR-0091) The example Weather plugin
  (`planrs-examples.weather`) shall expose a typed
  `location(name: string) -> place` query backed by Open-Meteo's geocoding API
  (declaring `https://*.open-meteo.com` in `[sandbox].network` per
  `FR-PLUGIN-048`, honoring the installation's `cache_minutes` cache and
  optional `api_key`, and reporting clear errors for blank or unmatched names)
  so automations can resolve a place name directly into a `place` value for
  `current` and `forecast`.

### Persistent background activity and triggers (DR-0093)

- **FR-PLUGIN-090** (DR-0093) The system shall allow a plugin targeting
  `planrs:plugin@0.1.0` to declare and export at most one persistent background
  activity (`export background` with a single `run: func() -> result<_, string>`
  entrypoint) and import at most one own-package `triggers` interface whose
  functions return `()` and take 0 parameters (unit payload), 1 `record`
  parameter (payload only), 1 non-record parameter (1 input parameter, unit
  payload), or 2+ parameters whose leading parameters are typed input parameters
  and whose trailing parameter is a `record` payload mapped to automation types,
  refusing any component with extra background interfaces, extra background
  functions, multiple trigger interfaces, or unmappable trigger parameter or
  payload types while keeping request-response plugins using `world imports`
  working unchanged.
- **FR-PLUGIN-091** (DR-0093) The system shall enforce manifest-to-WIT
  transparency for background activities: any plugin exporting `background` or
  importing `planrs:plugin/background` or `<pkg>/triggers` shall be refused
  unless its manifest declares a singular `[sandbox.background]` table with a
  non-empty `summary` (and optional `requests_per_minute` and
  `events_per_minute`), and any manifest declaring `[sandbox.background]` shall
  be refused unless the component exports `background.run`; effective
  capabilities shall always surface `background` when `[sandbox.background]` is
  declared and `triggers` when trigger functions are declared.
- **FR-PLUGIN-092** (DR-0093; amended by `FR-PLUGIN-103`) When an administrator
  inspects, installs, edits, or updates a plugin declaring `[sandbox.background]`,
  the system shall display the background activity's manifest `summary`, its
  declared typed triggers and payload fields, an explicit `background_allowed`
  toggle (defaulting to on for plugins that declare one; off omits its triggers
  from the member catalog and runs no background task), and editable
  `background_requests_per_minute` (default 30, max 300) and
  `background_events_per_minute` (default 30, max 300) limits clamped to server
  maxima.
- **FR-PLUGIN-093** (DR-0093) During update compatibility inspection
  (`FR-PLUGIN-083`), the system shall classify a newly added
  `[sandbox.background]` (`background_added`), removed `[sandbox.background]`
  (`background_removed`), removed trigger (`trigger_removed`), incompatible
  trigger input parameter change (`trigger_param_added`,
  `trigger_param_removed`, `trigger_param_type_changed`), or incompatible
  trigger payload change (`trigger_field_removed`, `trigger_type_changed`) as
  breaking changes requiring explicit administrator acknowledgement, classify
  increased background rate limits as warnings, and classify added triggers or
  payload fields as info.
- **FR-PLUGIN-094** (DR-0093) For each enabled installation declaring
  `[sandbox.background]` with `background_allowed` enabled, the server shall
  supervise at most one running background activity instance locally and across
  servers sharing one database via a leased `plugin_background_state` record,
  restarting it automatically on revision changes and stopping it promptly when
  disabled, revoked, uninstalled, or shutting down.
- **FR-PLUGIN-095** (DR-0093) Inside a plugin's persistent background activity,
  the sandbox shall enforce the installation's memory limit, locked-down WASI,
  cooperative `planrs:plugin/background.sleep` and `is-stopping` cancellation,
  per-turn continuous CPU timeout (`call_timeout_ms`) with per-turn hostcall
  fuel replenishment, network grants and SSRF rules capped by rolling
  `background_requests_per_minute`, trigger payload size (max 64 KiB JSON)
  capped by rolling `background_events_per_minute`, live atomic storage writes
  enforcing `storage_bytes`, and live secret-redacted log lines capped at 200
  lines per minute; calling `background.*` or `triggers.*` from a `query` or
  `command` call shall trap.
- **FR-PLUGIN-096** (DR-0093) When a background activity traps or returns an
  error, the supervisor shall log the redacted failure, retry with exponential
  backoff (1 s to 60 s), enter a `failed` state after 5 consecutive rapid
  failures until an administrator updates settings, toggles the installation,
  or triggers `POST /api/admin/plugins/{id}/background/restart`, and never stop
  the server.
- **FR-PLUGIN-097** (DR-0093) The system shall include each installation's
  declared `triggers` and live background status (`status`, `started_at`,
  `last_heartbeat_at`, `last_event_at`, `events_emitted`, `restarts`,
  `last_error`) on `GET /api/admin/plugins` and render them transparently on
  the plugin's detail page and installed/store cards, while exposing enabled
  granted triggers in `GET /api/plugins/catalog`.
- **FR-PLUGIN-098** (DR-0093) The example Healthcheck Monitor plugin
  (`planrs-examples.healthcheck`, `plugins/healthcheck/`) shall run a single
  persistent background activity on `planrs:plugin@0.1.0` monitoring endpoint
  URLs dynamically subscribed by active automations via
  `background.subscriptions()`, accepting comma-separated healthy HTTP status
  codes (`expected_status`, default `"200"`) validated before saving via
  `planrs:plugin/validation@0.1.0`, requesting wildcard `https://*` egress
  transparently in its manifest, persisting latest status in plugin storage,
  exposing parameterized typed `health_changed(target: url)`,
  `became_unhealthy(target: url)`, and `became_healthy(target: url)` triggers
  plus read-only `latest` and `check_now(target: url)` queries (typing `target`
  with `planrs:plugin/types.url`), and shipping packed and signed in
  `plugins/index/index.json` and `plugins/published/index.json`.
- **FR-PLUGIN-099** (DR-0093) Inside a plugin's persistent background activity,
  `planrs:plugin/background.subscriptions()` shall return the deduplicated
  active `(trigger, inputs-json)` trigger subscriptions of enabled automations
  for that installation without exposing document IDs, page names, or member
  identities; calling `background.subscriptions()` from a `query` or `command`
  call shall trap, and emitted trigger events shall carry canonical
  `inputs_json` matching the trigger's declared input parameters so the server
  routes each event only to automations subscribed to those exact inputs.
- **FR-PLUGIN-103** The plugin sandbox shall support a configurable per-request
  HTTP timeout (`request_timeout_ms`, default 5,000 ms, min 100 ms, max
  30,000 ms) in manifest `[sandbox]` declarations, installation `Limits`,
  `LimitsRequest`, update compatibility diffs (warning on increases), and
  administrator install and sandbox editors, capping each outbound HTTP request
  to `min(request_timeout_ms, remaining call_timeout_ms)` in foreground calls
  and `request_timeout_ms` in background activities (including connection
  establishment); server and UI sandbox defaults, minima, and maxima shall match
  across all parameters (`memory_mib`: default 32, 1–256; `call_timeout_ms`:
  default 10,000, 100–60,000; `request_timeout_ms`: default 5,000, 100–30,000;
  `requests_per_call`: default 4, 0–32; `storage_bytes`: default 64 KiB,
  0–10 MiB; `background_requests_per_minute`: default 30, 0–300;
  `background_events_per_minute`: default 30, 0–300).
- **FR-PLUGIN-104** On the plugin install and update review screen, the system
  shall place the primary Install/Update and Cancel actions (alongside
  breaking-change acknowledgement and save feedback) inside the top summary card
  rather than between sandbox settings and the Automation API explorer, and the
  Automation API explorer's kind chips (`Trigger`, `Query`, `Action`) shall use
  theme-aligned subtle surface tints and low-contrast borders.
- **FR-PLUGIN-105** When an administrator opens Settings → Plugins while offline
  or when an HTTP gateway or reverse proxy answers with an HTML error page (such
  as HTTP 502/503/504), the client shall not render raw HTML markup in error
  banners and shall not misreport an unloaded list as having no plugins
  installed; instead it shall show a plain-language offline or unreachable
  message with a retry affordance and skip unnecessary fetches while offline.
- **FR-PLUGIN-106** When an administrator views the Plugins page with no
  installed plugins and no plugin store source available (including while
  initial plugin and store-source data are still loading), the system shall
  omit the `Browse store` action from the Installed empty state and present
  `Add store source` as the sole primary action once loaded; when at least one
  store source is available, the empty state shall present `Browse store` as
  the primary action instead, while direct navigation to
  `#/settings/plugins/store` with no store sources continues to show the Store
  empty state with `Add store source`.
- **FR-PLUGIN-107** When an administrator views the Plugins page with no plugin
  store source available (including while initial plugin and store-source data
  are still loading or after removing the last store source), the system shall
  hide the header `Refresh` control and omit the store-checking status strip,
  showing `Refresh` once at least one store source is available and preserving
  keyboard focus inside the Plugins page if `Refresh` or a removed store source
  held focus when it disappeared.
- **FR-PLUGIN-108** *(DR-0111)* The member plugin catalog (`FR-PLUGIN-070`)
  and administrator plugin operations (`FR-PLUGIN-001`–`102`) shall be served
  exclusively over `/api/graphql` (`Query.pluginCatalog` backed by
  `WorkspaceCore` for offline parity, plus online-only admin queries and
  mutations per `FR-GRAPHQL-064`), retiring legacy `/api/plugins/catalog` and
  `/api/admin/plugins*` REST routes.

## Non-functional requirements

- **NFR-PLUGIN-001** Nothing a plugin does (a trap, a limit, a timeout, a
  malformed or oversized answer) shall stop the server: it shall fail that
  call, with why, and nothing else; the server shall copy at most 4 MiB from
  a plugin in one call.
- **NFR-PLUGIN-002** The server shall load plugins several at a time when it
  starts, each within 60 seconds.
- **NFR-PLUGIN-003** (DR-0093) A plugin's persistent background activity shall
  cooperatively yield on every epoch tick without starving server worker
  threads, trap runaway loops within `call_timeout_ms`, enforce a minimum sleep
  floor against zero-sleep busy loops, and stop cleanly within server shutdown
  and lease renewal windows without leaking instances or database leases.

## Out of scope

- Who may use an installation (every member may, DR-0072), rollback to a
  previous version, developer key rotation certificates, which automations use
  an installation, uploading a file without an index, testing settings against
  the service, change-triggered automations calling plugins (DR-0073),
  `wasi:http`, and runtime host interfaces for non-automation capabilities
  such as grammar correction, image generation, or assistants.

## Acceptance criteria

- `FR-PLUGIN-002`–`005`, `010`–`013`, `015`–`018`, `020`–`024`, `030`–`034`, `058`,
  `060`–`064`, `070`, `080`–`085`, `101`–`102`, `NFR-PLUGIN-002` — `src/services/plugins/tests.rs` (the
  service: URL-only format-v2 indexes, per-plugin developer signatures and key
  pinning, bundled icons, update detection, breaking-change inspection and
  mandatory acknowledgement, in-place upgrades, digests, UUID identity,
  display names and renaming without restarting background activities, settings,
  state, revisions, secrets, calls with storage and logs, the catalog),
  `src/controller/plugins_tests.rs` (the endpoints: 404 while off,
  administrators only, URL-only add index, inspect-update and upgrade
  endpoints, rename via PATCH, problems by field, secrets never answered, log paging),
  `tests/postgres_repository.rs` (`tests/postgres_repository/plugins.rs`:
  index v2, pinned `public_key`, display name & rename, in-place upgrade, storage quota, log
  trimming; PostgreSQL only), `src/main.rs` (the switches and the secret key).
- `FR-PLUGIN-011`, `013`, `015`, `034`, `035`, `040`–`057`, `061`, `071`, `080`,
  `081`, `083`, `085`, `088`, `NFR-PLUGIN-001` —
  `crates/planrs-plugins/tests/integration.rs`
  (`crates/planrs-plugins/tests/integration/{manifest,types,index,egress,runtime,storage,secrets,compat,common}.rs`),
  with the test plugin `plugins/fixture/` (every type, a
  loop, a memory hog, a forbidden import, requests, storage, a command) and the
  example Weather plugin `plugins/weather/` (`current`, `forecast`, and
  `location` geocoding); wildcard domain/subdomain grants (`FR-PLUGIN-048`)
  also verified in `web/src/lib/app/plugins/plugins.svelte.test.ts` and
  `web/src/lib/components/app/plugins/PluginInstallView.test.ts`.
- `FR-PLUGIN-090`–`099`, `NFR-PLUGIN-003` (DR-0093) —
  `crates/planrs-plugins/tests/integration/background.rs` and
  `crates/planrs-plugins/tests/integration/{manifest,compat,index}.rs` (WIT
  inspection including parameterized triggers, manifest `[sandbox.background]`
  consistency, single-activity enforcement, cooperative `sleep`/stop,
  `background.subscriptions()`, runaway-loop timeout, memory cap, rolling
  HTTP/event/log limits, live storage, query/command trap on trigger emit or
  subscription query, upgrade breaking-change diffing, and
  `plugins/healthcheck/` + `plugins/fixture-background/`),
  `src/services/plugins/tests.rs` (supervisor lifecycle, lease exclusivity,
  backoff/restart, catalog trigger gating), `src/controller/plugins_tests.rs`
  (background status, limits, restart endpoint),
  `tests/postgres_repository/plugins.rs` (triggers column and
  `plugin_background_state` leases), and
  `web/src/lib/components/app/plugins/*.test.ts` (transparent background
  manifest/sandbox/status UI and wildcard grant disclosure).
- `FR-PLUGIN-002`, `004`, `023`, `030`, `031`, `058`, `064`, `080`–`087`, `092`, `097`, `100`–`108` —
  `web/src/lib/components/app/plugins/*.test.ts` (including `PluginsTab.browser.test.ts`),
  `web/src/lib/app/plugins/plugins.svelte.test.ts`,
  `web/src/lib/app/plugins/pluginCatalog.svelte.test.ts`,
  `web/src/lib/api/plugins.test.ts`, `web/src/lib/api/workspaceSocket.test.ts`,
  `web/src/lib/api/workspaceCore.test.ts`, `src/controller/plugins_tests.rs`,
  `src/controller/tests/graphql_relations.rs`,
  `crates/planrs-local-graphql/src/tests.rs`, `web/src/lib/api/client.test.ts`, `crates/planrs-plugins/tests/integration/{runtime,background,compat,manifest}.rs`, and `src/services/plugins/tests.rs`; running-app check: add the example index
  by URL only, verify auto-loaded store with bundled Weather icon and generic
  default icon, inspect developer key fingerprint and install on the dedicated
  full-page install screen with an editable display name, rename the installed
  plugin on its detail page and verify automations referencing it immediately
  display the new name without breaking, filter installed and store views, verify update
  status and extension detail page (with logs shown directly when Activity has
  only logs or collapsed by default when a persistent background activity is
  present, using the shared Select component), and verify full-page
  breaking-change update alerts.

## Implementation notes

- **GraphQL operations** (`/api/graphql`, `FR-GRAPHQL-037`, `FR-GRAPHQL-064`,
  DR-0111; administrator operations answer `FORBIDDEN` signed out or to a
  non-admin member, `PLUGINS_OFF` when `PLANRS_PLUGINS` is off, and
  `UNPROCESSABLE_ENTITY` with `extensions.problems` on validation failure):
  - `Query.adminPlugins` → JSON `{ secret_key: bool, installations:
    [Installation] }`. An installation is `{ id, name, plugin_name, index_id,
    plugin_id, summary, version, sha256, public_key, public_key_fingerprint, icon,
    capabilities, enabled, disabled_reason: null | "admin" | "load_failed",
    load_error: null | { step, message, at }, revision, settings: { key: value
    }, secrets: { key: bool }, grants: [Grant], limits: Limits, storage: {
    used, limit }, manifest, functions: [PluginFunction], created_at,
    updated_at }`; a grant is `{ scheme, host, port: null | number,
    allow_private }`; limits are `{ memory_mib, call_timeout_ms,
    request_timeout_ms, requests_per_call, storage_bytes, background_allowed,
    background_requests_per_minute, background_events_per_minute }`.
  - `Query.adminPluginIndexes`, `Mutation.addPluginIndex(inputJson)` (`{ url }`),
    `Mutation.removePluginIndex(id)`.
  - `Query.adminPluginStore` → JSON `{ indexes: [{ id, url, name,
    description, error, plugins: [{ id, name, summary, publisher, homepage,
    license, public_key, public_key_fingerprint, icon, capabilities, versions:
    [{ version, sha256, size, host, signature }], installed: [{ id, name }] }] }],
    updates: [{ installation_id, name, plugin_id, current_version,
    latest_version, index_id, index_name, major_bump, host_changed,
    host_unsupported, key_mismatch }] }`.
  - `Mutation.inspectPlugin(inputJson)` (`{ index_id, plugin_id, version,
    expected_public_key? }`) → JSON `{ sha256, public_key,
    public_key_fingerprint, signature_verified, manifest, functions,
    capabilities, problems: [string] }`.
  - `Mutation.installPlugin(inputJson)` (`{ index_id, plugin_id, version, name?,
    expected_public_key?, settings, secrets: { key: text }, grants, limits,
    enabled }`) → JSON installation (off with its load error when it failed to
    load), or `UNPROCESSABLE_ENTITY` with `extensions.problems`.
  - `Mutation.inspectPluginUpdate(id, inputJson)` (`{ index_id, version }`) →
    JSON `{ sha256, public_key, public_key_fingerprint, signature_verified,
    manifest, functions, capabilities, compatibility: null | { from_version,
    to_version, has_breaking, changes: [{ severity, category, code, subject,
    message }] }, problems: [string] }`.
  - `Mutation.upgradePlugin(id, inputJson)` (`{ index_id, version, settings?,
    secrets?, grants?, limits?, acknowledge_breaking }`) → JSON updated
    installation, or `UNPROCESSABLE_ENTITY` with `extensions.problems`.
  - `Mutation.updatePlugin(id, patchJson)` (`{ name?, settings?, secrets?: { key:
    text | null }, grants?, limits?, enabled? }`), `Mutation.removePlugin(id)`,
    `Mutation.clearPluginStorage(id)`, `Mutation.restartPluginBackground(id)`.
  - `Query.adminPluginLogs(id, after, before, level, limit)` → JSON
    `{ lines: [{ id, at, level, source: "plugin" | "host", message,
    call_id, automation_id, document_id }] }`, oldest first, at most 500;
    without `after`, the newest page.
  - `Query.pluginCatalog` (any signed-in member; also mirrored in
    `planrs-local-graphql`) → `{ pluginsJson }` (`PluginCatalog`).
- **Tables** (`migrations/202612050001_plugins.sql`, amended by
  `migrations/202612100002_plugin_uuid_references.sql`): `plugin_indexes`
  (URL-only), `plugin_artifacts` (`sha256` key, `bytes`),
  `plugin_installations` (`id` UUID primary key, editable display `name`,
  pinned `public_key`), `plugin_secrets` (nonce and ciphertext per key),
  `plugin_storage`, `plugin_logs` (`bigserial` id).
- The example weather plugin (`plugins/index/weather-0.1.0.wasm` and its
  `.sig`) carries a bundled SVG icon and its developer public key in its
  manifest, signed with the example key in `plugins/index/dev-signing-key.txt`
  and listed in both format-v2 indexes (`plugins/index/index.json` for `file:`
  development with `PLANRS_PLUGIN_FILE_INDEXES=on`, and
  `plugins/published/index.json` for `https://`). `make plugins` rebuilds,
  packs, signs, and updates both indexes; `make plugins-publish` re-signs the
  published plugin with the maintainer's key outside the repository.
  `crates/planrs-plugins/tests/integration/index.rs` verifies both indexes and
  the weather artifact's developer signature.

## Running-app check (2026-12-10, DR-0095)

With `PLANRS_PLUGINS=on`, `PLANRS_PLUGIN_FILE_INDEXES=on`, and a
`PLANRS_SECRET_KEY`, an administrator opened Settings → Plugins → Sources, added
`file://<checkout>/plugins/index/index.json`, opened `Weather` from Store,
verified the install screen defaulted `Display name` to `Weather` (no `Alias`
input) while the `Verified` developer-key popover opened and light-dismissed on
Escape cleanly, and installed it onto its immutable UUID URL
`#/settings/plugins/installed/<uuid>`. In `Project hub → Automations`, the
administrator created and saved `Daily Office Weather` wiring a Schedule trigger
through `Weather.location("Lisbon")` and `Weather.current(…).summary` into
`Write #Status` with zero diagnostics. Returning to
`#/settings/plugins/installed/<uuid>`, the administrator clicked `Rename`,
changed the display name to `Office Weather`, and confirmed the URL UUID stayed
unchanged, the hero heading, breadcrumb, and Automation API explorer
immediately updated to `Office Weather`, and the saved automation immediately
displayed `Office Weather.location` and `Office Weather.current` on the flow
canvas and inspector with `✓ Valid`, zero error badges, zero console errors or
Svelte warnings, and `agent-env.sh inspect errors`: `none`.

## Running-app check (2026-12-09)

With `PLANRS_PLUGINS=on`, `PLANRS_PLUGIN_FILE_INDEXES=on`, and a
`PLANRS_SECRET_KEY`, an administrator opened Settings → Plugins, added
`file://<checkout>/plugins/index/index.json` by URL alone in `Sources` (no
public key input), saw `Store` auto-load `Weather` with its bundled SVG icon,
`Automations` capability badge, and developer key fingerprint
`93e4:015a:ae89:02ad`, opened the install dialog displaying the verified
developer signature and optional public-key confirmation field, installed
`Weather` as `weather`, confirmed the Store card showed `Installed as weather`,
`Up to date`, and `Manage` (no `Install another`), filtered out installed apps
with `Not installed` and reset filters, verified the `All installed plugins are
up to date` strip and Installed filters (`All`, `Updates available`, `On`,
`Off`), opened `Weather`'s dedicated detail page (`Manage`) confirming logs
start collapsed by default and use the shared `Select` component for level
filtering once expanded, and verified reloading and re-opening Settings →
Plugins automatically refreshes indexes and checks for updates with zero
console or page errors.

## Running-app check (2026-12-04)

With `PLANRS_PLUGINS=on`, `PLANRS_PLUGIN_FILE_INDEXES=on`, and a
`PLANRS_SECRET_KEY`, an administrator added the example index
(`plugins/index/`), saw the weather plugin's typed functions in the install
dialog, installed it with its settings form, and wrote a scheduled
automation (every minute) setting a page's `Status` to
`` `${weather.current(location).icon} ${weather.current(location).summary}, ${weather.current(location).temperature}°C` ``
with `location` a place property; the completer offered `weather.current`
and `weather.forecast` with their types. The server wrote
`☁️ Overcast, 11.0°C` from Open-Meteo, one call per run for the three uses,
the next run reading the plugin's stored answer; the plugin's log showed
each call, its storage 714 B of 16 KB. A first call that timed out (a
network blip) failed the run with the plugin's message and wrote nothing.

## Open questions

- Should a per-installation grant of use replace "every member" before plugins
  leave the proof of concept?
- A run's failure names its part first (`Action(0): weather.current: …`) when
  the run finds it, and not when the scheduler does (plugins off, the page
  changed while a command was made): should both name the part?
- The install dialog names a time `date`, as the automation editor's labels
  do, where the checker and completer say `time` (FR-AUTO-100).
- Browsers without the native `switch` checkbox show a plain checkbox; is
  the switch polyfill worth a dependency?
- Found in review and left for after the proof of concept: two
  administrators changing one installation at once keep the last change (no
  revision check on update); removing an installation while another installs
  the same file may fail that install; concurrent first calls on a server
  each compile the plugin; a log line committed out of order may be skipped
  by a reader polling `after`; an index has no version or date, so a host can
  serve an older signed one; the 60-second load limit does not stop a
  compile already running; the refusal of a second, different command for
  one Call action (FR-AUTO-136) and the 8-call limit through the scheduler
  have no server test.
