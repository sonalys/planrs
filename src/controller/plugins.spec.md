# Plugins Specification

Status: implemented (2026-12-04)

Scope: WebAssembly plugins (DR-0072): the indexes an administrator trusts,
the store that lists their plugins, installing one, its settings and
secrets, the network it may reach, its sandbox and storage, loading plugins
when the server starts and turning off one that cannot load, its log, and
the catalog that tells automations what each installation offers. How
automations call plugins is in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-130`–`FR-AUTO-138`, DR-0073). A proof of concept.

Implemented by: `wit/planrs-plugin/host.wit`, `crates/planrs-net/src/lib.rs`,
`crates/planrs-plugins/`, `crates/planrs-automation/src/plugins.rs`,
`src/services/plugins.rs` (`src/services/plugins/{dto,store}.rs`),
`src/controller/plugins.rs`, `src/ports/plugins.rs`,
`src/adapters/postgres/plugins.rs`, `src/adapters/memory/plugins.rs` (the
test fake), `migrations/202612050001_plugins.sql`, `src/main.rs`,
`web/src/lib/api/plugins.ts`, `web/src/lib/app/plugins/plugins.svelte.ts`,
`web/src/lib/app/plugins/pluginCatalog.svelte.ts` (the catalog kept on the device),
`web/src/lib/components/app/plugins/`, `web/src/lib/components/app/SettingsPage.svelte`,
`web/src/lib/navigation/router.ts` (`#/settings/plugins`);
the example `plugins/weather/` and `plugins/index/`. Related specs:
[`product.spec.md`](../../docs/specs/product.spec.md) (`FR-ACCESS`,
`NFR-OBS`), [`install.spec.md`](../../scripts/install.spec.md) (the secret
key), [`link_previews.spec.md`](link_previews.spec.md) (the address rules).

## Context

Why plugins are WebAssembly components with WIT interfaces, run only on the
server, from signed indexes, with an administrator's network grants, is
[DR-0072](../../docs/design/0072-webassembly-plugins.md). Why automations
call them as typed functions, and how a run waits for them without holding
the document, is [DR-0073](../../docs/design/0073-automations-call-plugins.md).

## Actors

- **Administrator** — adds indexes, installs, configures, turns on and off,
  and removes plugins, and reads their logs.
- **Member** — uses enabled installations in automations; sees their typed
  functions, nothing of their settings.
- **Server** — downloads, stores, loads, and runs plugins.
- **Plugin** — a WebAssembly component; sees its arguments, its settings,
  its storage, and the destinations it was granted.

## Definitions

- **Index** — a signed JSON list of plugins and their versions at a URL,
  trusted through the ed25519 public key an administrator pinned.
- **Plugin file** (artifact) — a WebAssembly component with its manifest in
  the custom section `planrs-plugin`, identified by its SHA-256.
- **Manifest** — the plugin's id, name, version, host version, settings,
  sandbox request, and docs.
- **Installation** — one use of one plugin version under an **alias**, with
  its settings, secrets, grants, limits, state, and revision.
- **Grant** — a destination an installation may send web requests to: a
  scheme, a host (or `*.` and a domain), an optional port, and whether
  private addresses are allowed.
- **Catalog** — the typed functions of every enabled, loaded installation.

## Functional requirements

### The switch and the indexes

- **FR-PLUGIN-001** When `PLANRS_PLUGINS` is not `on`, the system shall load
  no plugin, answer every administrator plugin endpoint with 404, and give
  an empty catalog; any value other than `on` or `off` shall stop startup.
- **FR-PLUGIN-002** When an administrator adds an index (an `https://` URL and
  an ed25519 public key), the system shall fetch it and its signature and add
  it only when the signature verifies with that key, naming why otherwise.
- **FR-PLUGIN-003** The system shall read a `file:` index only when
  `PLANRS_PLUGIN_FILE_INDEXES` is `on`, and refuse one otherwise.
- **FR-PLUGIN-004** When an administrator opens the store, the system shall
  fetch every index again and list each plugin with its versions, which
  aliases already install it, and, for an index that cannot be read or
  verified, why.
- **FR-PLUGIN-005** When an administrator removes an index, the system shall
  keep the installations made from it.

### Installing

- **FR-PLUGIN-010** When an administrator inspects a plugin version, the
  system shall download its file and show its manifest's settings and
  sandbox request and its typed functions, or every problem that stops it
  from being installed.
- **FR-PLUGIN-011** The system shall refuse a plugin file whose SHA-256,
  size, plugin id, version, or host version is not what its index entry
  names.
- **FR-PLUGIN-012** The system shall download plugin files only on the
  server, keep them in its database, and never send one to a browser.
- **FR-PLUGIN-013** The system shall refuse a plugin file with no readable
  manifest, a host version it does not support, a function whose types do not
  map to the automation language's (naming the function and the type), or an
  import it does not provide.
- **FR-PLUGIN-014** The system shall refuse an alias that is not a lower-case
  identifier of at most 32 characters, that another installation has, or that
  the automation language reserves.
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

### The sandbox and storage

- **FR-PLUGIN-050** The system shall run each call in a new instance of the
  plugin, so nothing of a call is kept but what it writes to its storage.
- **FR-PLUGIN-051** The system shall give a plugin no arguments, environment,
  directory, or socket, an empty standard input, and its standard output and
  error as log lines.
- **FR-PLUGIN-052** The system shall stop a call whose memories together
  pass its limit (32 MiB unless set, at most 64 MiB), or that makes more
  instances, memories, or tables than a plugin needs.
- **FR-PLUGIN-053** The system shall stop a call that runs longer than its
  limit (10 seconds unless set, at most 30).
- **FR-PLUGIN-054** The system shall refuse a call's web requests past its
  limit (4 unless set, at most 16) with the `too-many-requests` error.
- **FR-PLUGIN-055** The system shall run at most 8 plugin calls at a time on a
  server, the others waiting their turn within their own time limit.
- **FR-PLUGIN-056** The system shall keep for each installation a store of at
  most its limit (64 KiB unless set, at most 1 MiB), counting key and value
  bytes, and refuse a write past it with `quota-exceeded`.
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
  log, newest last, filtered by level, with earlier lines on request, and
  add new lines while it is open.

### The catalog

- **FR-PLUGIN-070** The system shall give every signed-in member the catalog:
  for each enabled, loaded installation its alias, name, summary, and
  functions, each query or command with its parameters' and result's types
  and docs, and nothing of its settings, grants, or state.
- **FR-PLUGIN-071** The system shall type a plugin's function in the
  automation language's types as DR-0072's table says, a record's
  `kebab-case` fields and a function's name in `snake_case`.

## Non-functional requirements

- **NFR-PLUGIN-001** Nothing a plugin does (a trap, a limit, a timeout, a
  malformed or oversized answer) shall stop the server: it shall fail that
  call, with why, and nothing else; the server shall copy at most 4 MiB from
  a plugin in one call.
- **NFR-PLUGIN-002** The server shall load plugins several at a time when it
  starts, each within 60 seconds.

## Out of scope

- Who may use an installation (every member may, DR-0072), upgrades with a
  diff and rollback, which automations use an installation, uploading a file
  without an index, testing settings against the service, change-triggered
  automations calling plugins (DR-0073), `wasi:http`.

## Acceptance criteria

- `FR-PLUGIN-002`–`005`, `010`–`018`, `020`–`024`, `030`–`034`, `058`,
  `060`–`064`, `070`, `NFR-PLUGIN-002` — `src/services/plugins/tests.rs` (the
  service: a signed fake index of the test plugin and the example index read
  from disk, signatures, digests, aliases and settings, state, revisions,
  secrets, calls with storage and logs, the catalog),
  `src/controller/plugins_tests.rs` (the endpoints: 404 while off,
  administrators only, problems by field, secrets never answered, log
  paging), `tests/postgres_repository.rs` (`tests/postgres_repository/plugins.rs`: storage quota, log trimming;
  PostgreSQL only), `src/main.rs` (the switches and the secret key).
- `FR-PLUGIN-011`, `013`, `015`, `034`, `040`–`057`, `061`, `071`,
  `NFR-PLUGIN-001` — `crates/planrs-plugins/tests/integration.rs`
  (`crates/planrs-plugins/tests/integration/{manifest,types,index,egress,runtime,storage,secrets,common}.rs`),
  with the test plugin `plugins/fixture/` (every type, a
  loop, a memory hog, a forbidden import, requests, storage, a command).
- `FR-PLUGIN-023`, `030`, `031`, `058`, `064` — `web/src/lib/components/app/plugins/*.test.ts`,
  `web/src/lib/app/plugins/plugins.svelte.test.ts`; running-app check: install the
  weather plugin from `plugins/index/`, set its settings, run a scheduled
  automation that writes the weather to a page, read its log.

## Implementation notes

- **Endpoints** (JSON; administrator endpoints answer 401 signed out, 403 to
  a member, 404 when `PLANRS_PLUGINS` is off):
  - `GET /api/admin/plugins` → `{ secret_key: bool, installations:
    [Installation] }`. An installation is `{ id, alias, plugin_id, name,
    summary, version, sha256, enabled, disabled_reason: null | "admin" |
    "load_failed", load_error: null | { step, message, at }, revision,
    settings: { key: value }, secrets: { key: bool }, grants: [Grant],
    limits: Limits, storage: { used, limit }, manifest, functions:
    [PluginFunction], created_at, updated_at }`; a grant is `{ scheme,
    host, port: null | number, allow_private }`; limits are `{ memory_mib,
    call_timeout_ms, requests_per_call, storage_bytes }`.
  - `GET /api/admin/plugins/indexes`, `POST /api/admin/plugins/indexes`
    (`{ url, public_key }`), `DELETE /api/admin/plugins/indexes/{id}`.
  - `GET /api/admin/plugins/store` → `{ indexes: [{ id, url, name, error,
    plugins: [{ id, name, summary, publisher, homepage, license, versions:
    [{ version, sha256, size, host }], installed: [alias] }] }] }`.
  - `POST /api/admin/plugins/inspect` (`{ index_id, plugin_id, version }`) →
    `{ sha256, manifest, functions, problems: [string] }`.
  - `POST /api/admin/plugins` (`{ index_id, plugin_id, version, alias,
    settings, secrets: { key: text }, grants, limits, enabled }`) → 201 and
    the installation (off with its load error when it failed to load), or 422
    `{ problems: [{ field, message }] }`.
  - `PATCH /api/admin/plugins/{id}` (`{ settings?, secrets?: { key: text |
    null }, grants?, limits?, enabled? }`), `DELETE /api/admin/plugins/{id}`,
    `DELETE /api/admin/plugins/{id}/storage`.
  - `GET /api/admin/plugins/{id}/logs?after=&before=&level=&limit=` →
    `{ lines: [{ id, at, level, source: "plugin" | "host", message,
    call_id, automation_id, document_id }] }`, oldest first, at most 500;
    without `after`, the newest page.
  - `GET /api/plugins/catalog` (any signed-in member) → the
    `PluginCatalog` JSON.
- **Tables** (`migrations/202612050001_plugins.sql`): `plugin_indexes`,
  `plugin_artifacts` (`sha256` key, `bytes`), `plugin_installations`,
  `plugin_secrets` (nonce and ciphertext per key), `plugin_storage`,
  `plugin_logs` (`bigserial` id).
- The example index (`plugins/index/index.json`, its `.sig`, and the weather
  plugin's file) is signed with a development key whose public half is in
  `plugins/index/README.md`; read it with `PLANRS_PLUGIN_FILE_INDEXES=on`.
- The published index (`plugins/published/index.json` and its `.sig`) names
  the same weather file (`../index/weather-0.1.0.wasm`) and is signed with a
  key whose secret half is kept outside every repository; the README installs
  it over `https://` from the repository's raw GitHub URL with its public
  key. `make plugins-publish` signs it again;
  `crates/planrs-plugins/tests/integration/index.rs`
  (`crates/planrs-plugins/tests/integration.rs`: `the_published_index_verifies_and_names_the_weather_file_over_https`)
  fails when it is not signed or no longer names the file.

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
