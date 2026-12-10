# DR-0093: Persistent plugin background activities and typed automation triggers

Status: accepted (2026-12-10). Amends [DR-0072](0072-webassembly-plugins.md) (host interface `planrs:plugin@0.1.0` `background` interface, singular `[sandbox.background]` manifest declaration, persistent sandboxed background runtime, and upgrade compatibility), [DR-0073](0073-automations-call-plugins.md) (plugin triggers in `PluginCatalog`, server-run automations triggered by plugins, and `FR-AUTO-133` allowing plugin calls under plugin triggers), [DR-0084](0084-plugin-store-developer-signing-and-upgrades.md) (`background` / `triggers` capabilities and breaking-change checks for background activity additions/removals and trigger schema changes), and [DR-0077](0077-graph-first-automation-flow.md) / [DR-0090](0090-reference-write-gates-and-flow-authoring.md) (plugin trigger cards with typed input and payload ports and concept-first flow toolbar/palette sections on the visual flow canvas).

## Context

Under DR-0072 and DR-0073, WebAssembly plugins are strictly request-response: every call runs in a fresh, short-lived Wasmtime instance invoked from a scheduled automation (`every(...)`, `schedule(...)`, `at(...)`). That leaves out event-driven integrations where a plugin monitors an external source (such as an HTTP healthcheck monitor watching endpoint availability, a feed watcher, or an alert poller) and immediately triggers document automations when state transitions occur (`Healthiness change -> condition -> action`).

The architectural forces:

- **Single bounded background activity per plugin.** A plugin must never spawn arbitrary threads, timers, or unbounded workers. Each plugin declares and runs at most **one** persistent background activity per installation, supervised by the server and deduplicated cluster-wide across replicas sharing one PostgreSQL database.
- **Manifest and sandbox transparency.** Running persistent code on the server is a meaningful privilege. Both the signed manifest (`planrs-plugin.toml`) and the runtime sandbox (store listing, install/edit/upgrade dialogs, compatibility diff, and plugin detail view) must explicitly declare why background execution is requested, what typed triggers it can emit, what limits govern it, whether the administrator granted background execution, and its live runtime status.
- **Typed triggers matching the automation DSL.** Just as `queries` and `commands` are decoded from WIT into `dsl::Type` (DR-0072), plugin triggers must declare typed payloads in WIT so the automation checker, completer, Rhai runtime, and visual flow editor offer type-safe field access (`trigger.healthy`, `trigger.target`, wired field output ports) with zero manual JSON schema duplication.
- **Strict sandbox isolation and server resilience (`NFR-PLUGIN-001`, `NFR-AUTO-002`).** A persistent background activity must never starve Tokio worker threads, exhaust host memory or hostcall fuel, bypass network grants/SSRF rules, flood logs or events, or stop the server on traps, panics, or runaway loops.
- **Single canonical host interface (`planrs:plugin@0.1.0`).** All plugins target the single canonical `wit/planrs-plugin/host.wit` (`planrs:plugin@0.1.0`); request-response plugins (`plugins/weather`, `plugins/fixture`) include `world imports`, while plugins declaring a persistent background activity include `world background-imports`. No dual host-version glue or legacy schema compatibility code is kept.

Behavior is specified in [`plugins.spec.md`](../../src/controller/plugins.spec.md) (`FR-PLUGIN-048`, `FR-PLUGIN-090`–`099`, `NFR-PLUGIN-003`) and [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) (`FR-AUTO-133`, `FR-AUTO-275`–`281`).

## Decision

### 1. Host interface `planrs:plugin@0.1.0` with singular `background` export and typed `triggers` import

- Extend the single canonical [`wit/planrs-plugin/host.wit`](../../wit/planrs-plugin/host.wit) (`planrs:plugin@0.1.0`) directly with `interface background`, `world background-imports`, and `type url = string;` inside `interface types` (mapped to `dsl::Type::Url` / `link` in `shape.rs`, accepting `url` values and `http://`/`https://` literals in the automation checker and flow editor), keeping `world imports` for request-response plugins (`SUPPORTED_HOSTS = &["planrs:plugin@0.1.0"]`).
- `planrs:plugin@0.1.0` adds `interface background` (included in `world background-imports`):
  - `sleep: func(duration-ms: u64) -> bool` — cooperatively sleeps for `duration-ms` (clamped to a host minimum floor) or returns `false` immediately when the server requests shutdown.
  - `is-stopping: func() -> bool` — reports whether the server has asked the background activity to stop.
  - `subscriptions: func() -> list<subscription>` — returns the deduplicated active `(trigger, inputs-json)` trigger subscriptions across enabled automations without exposing document IDs, page names, or member identities (`FR-PLUGIN-099`).
- A plugin that runs a persistent background activity:
  - Exports **at most one** `background` interface in its own package containing **only** `run: func() -> result<_, string>;`.
  - Optionally imports **at most one** `triggers` interface in its own package whose functions are freestanding, return `()`, and accept:
    - **0 parameters** (no input gate, empty record payload),
    - **1 `record` parameter** (no input gate, typed record payload),
    - **1 non-`record` parameter** (1 typed input parameter, empty record payload), or
    - **2+ parameters whose last parameter is a `record`** (leading parameters are the trigger's typed input parameters `params`, and the trailing `record` is its typed `payload`, all mapped through `shape.rs` to `dsl::Type`, `kebab-case` to `snake_case`).
- `crates/planrs-plugins/src/inspect.rs` enforces strict manifest-to-WIT correspondence:
  - Any component exporting `background`, importing `planrs:plugin/background`, or importing `<own-pkg>/triggers` **must** declare `[sandbox.background]` in its manifest with a non-empty `summary`.
  - Any manifest declaring `[sandbox.background]` **must** export `background.run` in WIT.
  - Any second background interface, extra function inside `background`, wrong signature on `run`, multiple `triggers` interfaces, or unmappable trigger parameter/payload type is refused at inspect/load time.
- `planrs-plugin pack` copies WIT doc comments for `triggers` functions, their input parameters, and their payload record fields into `manifest.docs.triggers`.

### 2. Transparent manifest declaration, sandbox controls, and upgrade checks

- `SandboxRequest` gains a singular optional field `background: Option<BackgroundRequest>` (`[sandbox.background]` in `planrs-plugin.toml`), holding:
  - `summary: String` (required, non-empty, max 500 chars) — plain-language explanation shown to administrators before install/upgrade.
  - `requests_per_minute: Option<u32>` — requested background HTTP request budget.
  - `events_per_minute: Option<u32>` — requested trigger emission budget.
- Effective capabilities (`Manifest::effective_capabilities`) always surface `"background"` whenever `[sandbox.background]` is declared and `"triggers"` whenever trigger functions are declared, so store cards and filters reflect background execution before binary download.
- `Limits` includes explicit background sandbox controls:
  - `background_allowed: bool` (defaults to `true` when installing a plugin with `[sandbox.background]`, `false` otherwise) — administrators can disable background execution independently while keeping `queries`/`commands` usable.
  - `background_requests_per_minute: u32` (default `30`, max `120`).
  - `background_events_per_minute: u32` (default `30`, max `120`).
- `compat::diff_installation` flags:
  - Newly added `[sandbox.background]` (`background_added`) as **Breaking** so privilege escalation to persistent background execution requires explicit administrator acknowledgement (`acknowledge_breaking`).
  - Removed `[sandbox.background]` (`background_removed`), removed triggers (`trigger_removed`), trigger input parameter changes (`trigger_param_added`, `trigger_param_removed`, `trigger_param_type_changed`), and incompatible trigger payload type/field removals (`trigger_field_removed`, `trigger_type_changed`) as **Breaking**.
  - Increased background rate limits as **Warning**; added triggers or added payload fields as **Info**.
- **Wildcard domain & subdomain network grants (`FR-PLUGIN-048`):** Because parameterized triggers (such as Healthcheck Monitor checking per-automation target URLs) need flexible allowlists without hardcoding a single target per installation, `Grant.host`, manifest `[sandbox.network]` URLs, and the admin UI accept:
  - exact hosts (`api.example.com`),
  - domain-and-subdomain wildcards (`*.example.com` / `https://*.example.com`, matching both `example.com` and any subdomain such as `a.example.com` or `b.a.example.com`, while rejecting lookalikes like `evilexample.com`), and
  - any-domain wildcards (`*` / `https://*` / `http://*`, matching any valid hostname on the granted scheme and port, flagged with an explicit broad-access notice in the admin UI).
  - `FR-PLUGIN-041` and `FR-PLUGIN-042` remain unchanged: private addresses stay refused unless `allow_private` is granted, and loopback, link-local, unspecified, and cloud metadata addresses stay unconditionally refused.

### 3. Persistent Wasmtime background sandbox and single-instance supervisor

- Normal `queries` and `commands` calls continue running in fresh ephemeral instances (`FR-PLUGIN-050`); calling `planrs:plugin/background` or `<pkg>/triggers` during a query or command call traps cleanly so queries stay read-only and commands stay bounded.
- When an installation is enabled, declares `[sandbox.background]`, and has `limits.background_allowed == true`, the server's `PluginBackgroundSupervisor` runs **strictly one** persistent Wasmtime `Store` + `Instance` invoking `background.run()`:
  - **Memory & WASI:** bounded by `MemoryLimiter(limits.memory_mib)` with locked-down WASI (`no args/env/fs/sockets`).
  - **CPU & cancellation:** Wasmtime epoch ticks (10 ms) yield cooperatively (`UpdateDeadline::Yield(1)`), check an atomic stop flag immediately (`UpdateDeadline::Interrupt`), and enforce a continuous per-turn CPU timeout (`limits.call_timeout_ms`) between sleeps so tight infinite loops trap without burning CPU. `background.sleep(ms)` enforces a minimum sleep floor, waits via `tokio::select!` on sleep vs stop channel, resets the per-turn CPU deadline, and replenishes `HOSTCALL_FUEL` (4 MiB) per turn so single oversized hostcalls still trap while long-lived loops never exhaust fuel.
  - **Live storage, logs, HTTP, and events:** through an async `BackgroundHost` bridge, `storage.set`/`remove` commit transactionally to the repository enforcing `storage_bytes` quota immediately (so `queries` see fresh background state and restarts preserve it); `log.log` and stdout/stderr stream redacted lines capped at 200 lines/minute; `http.send` enforces egress grants, SSRF rules, 1 MiB response cap, and rolling `background_requests_per_minute`; `<pkg>/triggers` validates payload size (max 64 KiB JSON), enforces rolling `background_events_per_minute`, and dispatches typed events.
  - **Supervision & multi-server lease:** `plugin_background_state` holds a per-installation lease (`owner_id`, `lease_until` 30 s, renewed every 10 s) plus observable runtime status (`running`, `restarting`, `stopped`, `failed`, `not_granted`, `disabled`), timestamps, event/restart counters, and redacted `last_error`. At most one replica runs an installation's background activity at a time; crashes retry with exponential backoff (1 s → 60 s) up to a 5-failure rapid crash-loop circuit breaker (`failed`), resettable on config/revision change, toggle, or `POST /api/admin/plugins/{id}/background/restart`.
  - **Shutdown:** `main.rs` stops the background supervisor first (signaling stop and releasing DB leases), then stops `AutomationScheduler`, then flushes cached documents.

### 4. Typed plugin triggers in automations, server dispatch, and visual flow canvas

- `PluginCatalog` carries `triggers: Vec<PluginTrigger>` (with typed `params` and `payload`) on each `CatalogPlugin` (omitted when `!limits.background_allowed`).
- Shape-2 rule headers (`on …`) accept `<alias>.<trigger_name>` (0-parameter triggers) and `<alias>.<trigger_name>(arg1, ...)` (parameterized triggers, `FR-AUTO-280`) as `Event::Plugin { alias, trigger, args }` → `Trigger::Plugin { alias, trigger, args }`. Trigger input arguments are pure expressions over literals and own-page values (no `old`/`added`/`removed`/`edited`, no `trigger` payload, no plugin calls), type-checked against `PluginTrigger.params`.
- `Trigger::runs_on_device()` returns `false` for `Trigger::Plugin`. Server-only rules (schedule **or** plugin trigger) obey own-page value restrictions (`FR-AUTO-042`) and may invoke plugin queries and commands (`FR-AUTO-133` amended).
- Inside a rule triggered by `<alias>.<trigger_name>`, the built-in `trigger` binding is typed as that trigger's payload `Type::Record { fields }` (or the common field intersection when converging distinct plugin triggers; `Type::Dict` in lenient `analyze_stored` mode when the plugin is off), giving full DSL type checking, field completion, and typed runtime binding (`Fired::Plugin { alias, trigger, inputs_json, payload }`).
- `document_automations` adds `plugin_triggers TEXT[] NOT NULL DEFAULT '{}'` and `plugin_trigger_subscriptions TEXT[] NOT NULL DEFAULT '{}'` (both GIN-indexed) projected atomically alongside scheduled automations on document writes, clones, and own-page value edits affecting parameterized trigger inputs (without resetting `author_id`/`next_run_at` when only a page value changed). `background.subscriptions()` serves deduplicated `(trigger, inputs_json)` rows for an installation's alias; when the plugin emits `(trigger, inputs_json, payload)`, the server routes the event strictly to automations subscribed to that exact `(alias, trigger, inputs_json)` and re-checks the rule's evaluated trigger inputs on the live snapshot before executing.
- On the visual flow canvas (`web/`):
  - `TriggerEvent` adds `{ kind: 'plugin_trigger', pluginAlias, triggerName, args?: SlotValue[] }` and `ValueRef` adds `{ kind: 'trigger_payload', nodeId, field? }`. A plugin Trigger card exposes left-hand typed data input port(s) (`arg:0..N`) for its declared trigger parameters alongside its right-hand `When` causal output and typed payload output ports (`Value -> Healthiness change -> condition -> action`).
  - The bottom Add-blocks toolbar removes the standalone `+ Plugin` button (`FR-AUTO-281`) and integrates plugin capabilities by concept—plugin triggers under `+ Trigger`, plugin queries under `+ Value`, and plugin commands under `+ Action`—separated into dedicated per-plugin sections.

## Consequences

- **Positive** — Plugins can maintain persistent server-side monitoring/watching state and push real-time typed trigger events into document automations; administrators get full manifest, store, install, upgrade, and runtime transparency with per-installation kill switches and rate caps; the one-activity-per-installation rule keeps memory, CPU, and cluster lease coordination simple and bounded; one canonical `planrs:plugin@0.1.0` WIT and inline schema keep runtime and persistence code free of legacy compatibility branches.
- **Negative** — Each enabled background plugin holds one resident Wasmtime `Store` + linear memory (up to `memory_mib`) on the replica holding its lease; cluster failover waits up to the 30-second lease TTL if a server crashes ungracefully; pre-release databases must be reseeded cleanly (`make reset`) to pick up the inline schema columns and table.
- **Invariants** — At most one background activity per plugin installation locally and cluster-wide (`FR-PLUGIN-090`, `FR-PLUGIN-094`); manifest `[sandbox.background]` and WIT `background`/`triggers` must agree (`FR-PLUGIN-091`); upgrading into background activity requires breaking-change acknowledgement (`FR-PLUGIN-093`); background traps/loops/floods never stop the server (`NFR-PLUGIN-001`, `NFR-PLUGIN-003`); plugin-triggered runs check author write access and never hold the document lock across plugin calls (`FR-AUTO-277`, `FR-AUTO-135`).
- **Follow-up** — Durable event queue / retry across server restarts for in-flight trigger deliveries, optional incoming webhook HTTP endpoints routed to plugins, and per-automation trigger filter parameters.

## Alternatives considered

- **Host-driven stateless `tick()` calls only** — Simpler lifecycle, but forces plugins to serialize all transient state (backoff timers, in-flight counters, sliding windows) through storage on every tick and prevents future long-polling/streaming loops inside the activity; a persistent `Store` with cooperative `background.sleep()` and per-turn CPU/fuel replenishment supports both polling monitors and long-poll loops safely.
- **Allowing plugins to spawn multiple background tasks** — Multiplies memory/CPU accounting complexity, complicates lease ownership and status reporting, and weakens sandbox transparency; a single background activity can already multiplex multiple targets internally (as `plugins/healthcheck` does).
- **Untyped `emit(name: string, payload: json)` host function instead of plugin-imported `interface triggers`** — Avoids dynamic linker binding, but throws away compile-time WIT type safety in plugins and forces duplicate schema definitions in `planrs-plugin.toml`; dynamic `LinkerInstance::func_new_async` over a plugin's own WIT `interface triggers` keeps WIT as the single typed source of truth.
- **Polling documents on every event instead of indexing `document_automations.plugin_triggers`** — Would not scale with workspace document count; projecting `plugin_triggers TEXT[]` with a GIN index beside scheduled automations makes event dispatch O(subscribers).

## Code anchors

- `wit/planrs-plugin/host.wit` — canonical host `planrs:plugin@0.1.0` interface (`imports`, `background`, and `background-imports`).
- `crates/planrs-plugins/src/{manifest,inspect,pack,compat,runtime,runtime/host}.rs` — `[sandbox.background]`, WIT `background`/`triggers` inspection, dynamic trigger linking, persistent background sandbox runner, and upgrade diffing.
- `crates/planrs-automation/src/{plugins,model,rules,analysis,run,dsl/header,dsl/scope,dsl/check,dsl/complete}.rs`, `crates/planrs-crdt/src/automations.rs`, `crates/planrs-wasm/src/automations.rs` — `PluginTrigger`, `Trigger::Plugin`, `Event::Plugin`, typed `trigger` payload scoping/completion/execution, and `Fired::Plugin`.
- `migrations/202612050001_plugins.sql`, `migrations/202612030003_document_automations.sql`, `src/ports/`, `src/adapters/{postgres,memory}/`, `src/services/plugins/{mod,dto,store,background}.rs`, `src/controller/{plugins,automations,router}.rs`, `src/main.rs` — persistence, cluster leases, background supervisor, restart endpoint, and trigger event dispatch.
- `web/src/lib/{api/plugins.ts,app/plugins/plugins.svelte.ts,components/app/plugins/}` and `web/src/lib/{models/automations/,components/app/automations/flow/}` — sandbox transparency UI, live background status, and visual flow plugin trigger cards with typed payload output ports.
- `plugins/healthcheck/`, `plugins/fixture-background/`, `crates/planrs-plugins/tests/integration/`, `src/services/plugins/tests.rs`, `src/controller/{plugins_tests,automations_tests}.rs`, `tests/postgres_repository/plugins.rs`, `web/src/lib/models/automations/*.test.ts`, `web/src/lib/components/app/plugins/*.test.ts` — test evidence.
