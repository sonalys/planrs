# DR-0096: CRDT-projected automation trace ledger, per-block execution timeline, and taken-path visualization

- **Status:** accepted (2026-12-10; amends DR-0058, DR-0060, DR-0061, DR-0062, DR-0071, DR-0073, DR-0077, DR-0078, DR-0089, DR-0091, DR-0093)
- **Specs:** `FR-AUTO`, `NFR-AUTO`, `FR-WS`, `FR-COLLAB`, `FR-SYNC`

## Context

Document automations run in two places: on the member's device for change-triggered rules (synchronously inside `WasmCrdtDocument` for own-page automations and asynchronously via `automationRunner.ts` for cross-document automations, offline too; DR-0062, DR-0063, DR-0066), and on the server for scheduled and plugin-triggered rules (DR-0064, DR-0073, DR-0093).

Previously, execution observability had three major gaps:

1. **No unified run ledger or offline visibility.** Only the server's most recent scheduled or plugin-triggered run was stored (in PostgreSQL `document_automations.last_run_at` / `last_result`, served via `GET /api/documents/{id}/automations`). Client-triggered runs were emitted only as ephemeral toast notices (`takeAutomationRuns`), never persisted, invisible to other collaborators, and lost on reload.
2. **No last-run error projection on clients.** Readers and writers opening a page (online or offline) had no CRDT-projected answer for when each automation last ran or whether its last run errored.
3. **No block-level execution timeline or path visualization.** Visual flow automations (`DR-0077`, `DR-0078`, `DR-0089`, `DR-0090`, `DR-0091`) support branching (`Condition`, `Logic Gate`, `If / Else`), shared helper branches (`branch_N`), `Map List` / `Filter List` sub-canvases, transforms, plugin queries, and plugin commands—yet when an automation skipped, branched unexpectedly, ran slowly, or errored, members could not inspect which path it took, how long each block took, or what inputs and outputs flowed through each block.

The forces governing the design:

- **CRDT convergence and offline-first parity (DR-0001, DR-0005, DR-0058, DR-0067).** Concurrent executions on offline devices and the server must merge cleanly without last-write-wins (LWW) loss of concurrent runs, stay strictly bounded in storage and sync bytes, and remain valid under the DR-0058 document grammar (prefixed roots holding plain `yrs::Any` values only, depth <= 32, JS-safe integers under `NFR-RELIABILITY-020`).
- **Isolation from document semantics.** Recording execution traces must never re-trigger automations (`FR-AUTO-013`), never pollute member mentions (`DR-0061`), never trigger SQL schedule re-projection or reset automation authorship (`FR-AUTO-021`), and never force full structural snapshot validation on the server.
- **Single execution engine across server and browser (DR-0001, DR-0077).** Block-level tracing must run inside the shared Rust `planrs-automation` engine without duplicating the TypeScript flow compiler/evaluator in Rust, without altering the frozen `<expression v="1">` XML format (`DR-0074`), and without polluting the user-visible Rhai preview (`FR-AUTO-008`).
- **Accurate multi-round plugin timing and WASM safety.** Server plugin calls happen out-of-lock across multiple `NeedsCall` rounds (`DR-0073`, `FR-AUTO-135`), and `std::time::Instant::now()` panics on `wasm32-unknown-unknown`.
- **Authorization and concurrency invariants.** An unauthorized schedule/plugin author (`FR-AUTO-022`) must still write nothing to the document CRDT, and superseded `AbortPrevious` runs (`FR-AUTO-274`, DR-0091) must not write stale traces.

The observable behavior is specified in [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) (`FR-AUTO-284`–`FR-AUTO-291`, `NFR-AUTO-003`–`NFR-AUTO-004`).

## Decision

### 1. Dedicated CRDT root `map:automation-traces` with flat per-run keys

- Add a dedicated Yrs map root `AUTOMATION_TRACES_ROOT = "map:automation-traces"` inside each document's CRDT (`crates/planrs-crdt`), parallel to `map:automations`, `map:references`, and `map:mentions`. Traces do **not** live inside `map:automations` (avoiding LWW clobbering of automation definitions, avoiding `automations_changed` author/schedule resets under `FR-AUTO-021`, and preserving `StoredRules` `deny_unknown_fields`).
- Each execution trace is stored as a single plain `yrs::Any` object (valid under DR-0058) keyed by `<automation_id>|<run_id>` (mirroring `map:fields`'s `<block>|<field>` convention), where `<run_id>` is a `UUIDv7` generated from `started_at` (epoch milliseconds) plus random bytes (via existing `uuid` + `getrandom`).
- **Concurrent merge & retention (`MAX_TRACES_PER_AUTOMATION = 10`):**
  - Distinct `<automation_id>|<run_id>` keys ensure concurrent offline client runs and server runs never overwrite one another via LWW; every run survives CRDT merge, and each run's delta inserts only the new entry plus deletions of pruned keys.
  - On every trace write for `automation_id`, the writer scans live keys with prefix `<automation_id>|`, orders them by `(started_at DESC, run_id DESC)`, retains the 10 newest, and deletes any older keys (`map.remove`). Yrs garbage collection strips deleted keys and payloads into compact coalesced `GC` spans.
  - On `CrdtDocument::remove_automation(id)`, all keys with prefix `<id>|` in `map:automation-traces` are deleted in the same transaction.
  - On document cloning (`clone_document_with_id` in both Postgres and Memory repositories, plus local page clones), `CrdtDocument::clear_automation_traces()` strips `map:automation-traces` so clones begin with an empty ledger (matching `document_automations` starting with `last_run_at = NULL`, `last_result = NULL`).
- **Observer & mention isolation:**
  - `map:automation-traces` is **excluded** from `CrdtDocument::mentioned_members()` (`crates/planrs-crdt/src/registers.rs`) so user values captured in trace inputs/outputs never leak into `map:mentions` or `document_mentions`.
  - `map:automation-traces` does **not** set `structure_changed`, `properties_changed`, `automations_changed`, or `tracked`.
  - Add a dedicated `traces_changed: Arc<AtomicBool>` observer on `CrdtDocument` (`take_traces_changed()`), so client updates refresh trace projections reactively without forcing server-side `checked_snapshot().validate()` on trace-only updates.
- **Deterministic projection (`AutomationTraceSummary`):**
  - `CrdtDocument::automation_traces()` reads `map:automation-traces` tolerantly (skipping non-object or malformed entries per DR-0067), groups entries by `automation_id`, sorts each group by `(started_at DESC, run_id DESC)`, and truncates to at most 10 entries (converging immediately even after two offline peers each recorded 10 runs before the next prune).
  - Each automation's `last_run_at`, `last_run_errored`, `last_status`, and `last_error` are projected directly from `traces[0]` — a single source of truth with zero summary/ledger divergence.

### 2. Trace JSON schema (v1) and strict size budgets

All integer fields stay strictly within JavaScript safe integers (`±2^53 - 1`, enforced via `check_js_integers`, `NFR-RELIABILITY-020`):

- **`AutomationTrace` (v1):**
  ```json
  {
    "v": 1,
    "run_id": "<uuidv7>",
    "automation_id": "<automation_id>",
    "origin": "client | server",
    "trigger_kind": "change | schedule | plugin | formula",
    "status": "ran | skipped | failed",
    "started_at": 1765382400000,
    "duration_us": 4200,
    "error": "optional error message",
    "truncated": false,
    "steps": [ /* TraceStep[] */ ]
  }
  ```
- **`TraceStep`:**
  ```json
  {
    "index": 0,
    "node_id": "n5",
    "kind": "trigger | condition | logic_gate | transform | plugin_query | map_list | filter_list | set | append | call | for_each | invoke | write",
    "label": "Human-readable block label",
    "status": "ok | skipped | error",
    "branch": "then | else | true | false | ran | already_ran",
    "started_offset_us": 120,
    "duration_us": 350,
    "input": { "...": "..." },
    "output": { "...": "..." },
    "error": "optional step error"
  }
  ```
- **`AutomationTraceSummary` (projected per automation):**
  ```json
  {
    "automation_id": "<automation_id>",
    "last_run_at": 1765382400000,
    "last_run_errored": false,
    "last_status": "ran | skipped | failed",
    "last_error": "optional error message",
    "traces": [ /* <= 10 AutomationTrace, newest first */ ]
  }
  ```
- **Bounded payload budgets (`NFR-AUTO-003`):**
  - `MAX_TRACE_STEPS = 128` (excess steps omitted, setting `truncated: true`).
  - Input/output value previews truncated deterministically to depth `<= 4`, array length `<= 20`, map keys `<= 24`, and UTF-8 string length `<= 512` bytes.
  - Serialized trace byte ceiling `MAX_TRACE_BYTES = 32 * 1024` (32 KiB); if a trace still exceeds the ceiling after value preview truncation, step payloads are progressively shed and `truncated: true` is set before writing to Yrs.

### 3. Per-block execution tracing in `planrs-automation` & `flowDagCompiler`

- **Shape-2 optional trace metadata & `RuleAction::Let`:**
  - Introduce bounded `TraceMeta { node_id: String, kind?: String, label?: String }` (`deny_unknown_fields`, no NUL). Attach optional `trace` (`#[serde(default, skip_serializing_if = "Option::is_none")]`) to `StoredAction` variants, plus optional `trigger_nodes: Vec<TraceMeta>` and `condition_nodes: Vec<Option<TraceMeta>>` on `StoredRule`.
  - Add `RuleAction::Let { name: String, value: Expression, trace: Option<TraceMeta> }`:
    - Compiler-generated root-canvas data-flow nodes (`transform`, `plugin_query`, `map_list`, `filter_list`) emit `RuleAction::Let` with single-underscore identifiers (`_n5`), which pass `is_identifier` without colliding with `__`-reserved language intrinsics (`OWN_NAME`).
    - Evaluated once in causal topological order (DR-0089) in `exec_actions`, binding `(name, value)` in Rhai `bindings` and `env` (rewound cleanly across `If`/`Invoke` scopes via `bindings.mark()`/`rewind()`). Eliminates double evaluation on fan-out wires and keeps `Map List`/`Filter List` interiors bounded as one traced step (`input` = source list preview, `output` = mapped/filtered list preview).
    - Checked as a pure expression (`call = false`, preserving `FR-AUTO-131` command restrictions) and allowed in both rules mode and formula mode. Included in `rules::action_documents()` so `rule_values()`, `formula_triggers()`, `rewrite_ids()`, own-page schedule checks, `holds_nul()`, and plugin analysis work automatically.
    - Helper function scope invariant: because `Invoke` (`branch_N`) resets `fn_env = base.clone()`, any `Let` referenced inside a shared helper function is emitted inside that helper function's own body.
    - Raise `MAX_EXPANDED_ACTIONS` from `256` to `512` so rich flows with many intermediate `Let` steps do not hit expansion limits.
  - **Optional short-circuit boolean tree for `condition` / `logic_gate`:** Allow `Rule.if` entries and `RuleAction::If.condition` to carry either a plain `<expression v="1">` string (legacy/non-flow) or a recursive traced boolean expression node (`Leaf { node_id, expr } | And { node_id, items } | Or { node_id, items } | Not { node_id, item }`), evaluated with strict short-circuit semantics while emitting individual `condition` and `logic_gate` trace steps (`input`, `output`, `branch`, `duration_us`).
  - **Zero Rhai preview pollution (`crates/planrs-automation/src/listing.rs`):** `listing.rs` omits synthetic compiler `Let` statements (`name.starts_with('_')`) and substitutes their rendered text inline wherever referenced downstream, while rendering traced boolean trees as standard `A && B`, `A || B`, `!(A)` expressions. User-visible Rhai listings remain clean and unchanged, and error labels map `_nX` back to the block's human-readable label so internal binding names never leak.
- **`TraceCollector` & pure monotonic clock (`crates/planrs-automation/src/trace.rs`):**
  - Keep `planrs-automation` pure and clock-free by injecting `clock: Option<&dyn Fn() -> u64>` (monotonic microseconds) into traced execution. Native server callers pass `std::time::Instant`-based elapsed microseconds; WASM callers (`crates/planrs-wasm`) pass `performance.now() * 1000.0` via a minimal `#[wasm_bindgen]` extern (zero new Cargo dependencies, avoiding `Instant::now()` panics on `wasm32-unknown-unknown`).
  - Capture per-step `input` without extra evaluation: trigger snapshot/payload for `trigger`; referenced `bindings` values (labeled with live names) for `Let`/`condition`/`If`; named catalog params + evaluated `args` for `Call`/`PluginQuery`; child booleans for `logic_gate`; target + evaluated value for `Set`/`Append`; item/match/write counts for `ForEach`.
  - **Multi-round `NeedsCall` plugin latency (`DR-0073`, `FR-AUTO-135`):**
    - Intermediate `Round::Needs` rounds discard partial traces and write nothing to the CRDT.
    - Extend `PluginAnswers` to store measured server `duration_us: u64` alongside each `(PluginCall, PluginAnswer)` (already measured in `src/services/plugins.rs`).
    - During the terminal round, `TraceCollector` maintains an `added_plugin_us: u64` accumulator: each step's `started_offset_us = (clock() - run_start_us) + added_plugin_us`; whenever a cached plugin call resolves (success or error), its real `duration_us` is added to that step's `duration_us`, to `added_plugin_us`, and to total trace `duration_us`, producing a strictly monotonic, non-overlapping Gantt waterfall.
  - **Legacy Shape-1 & non-flow Shape-2 fallback:** Both `run_checked` (Shape 1) and Shape-2 rules lacking `TraceMeta` run through the same `TraceCollector`, emitting steps with `node_id: None` and derived display labels (`labels_of`, `written_label`, plugin catalog names). Pre-eval failures (`misnamed_block`, parse errors) and post-eval write failures (`write_automation_properties`) also emit complete `status: "failed"` traces.

### 4. Client & server recording parity, security, and concurrency

- **Own-page client runs:** `WasmCrdtDocument::take_update()` passes the WASM monotonic clock into `CrdtDocument::run_automations_for()`, which records each triggered automation's trace into `map:automation-traces` inside the same CRDT transaction/update as the triggering edit and automation writes (`FR-AUTO-014`).
- **Cross-document client runs (`automationRunner.ts`):** `runAutomation(...)` returns the captured `trace` alongside `{ outcome, writes, ... }`. When the owning page is writable and the run was not aborted (`FR-AUTO-274`), `automationRunner.ts` persists the trace into the owning page's CRDT (combined atomically with owning-page writes when present, or via `WasmCrdtDocument::recordAutomationTrace(automationId, traceJson)` for skipped, no-op, failed, or other-document-only runs) and relays the update over WebSocket / offline outbox.
- **Server scheduled & plugin-triggered runs (`src/controller/automations.rs`, `src/adapters/document_cache.rs`):**
  - Terminal `Ran`, `Skipped`, and `Failed` runs record their trace into `map:automation-traces` inside `edit_and_encode_delta` (producing a stored, relayed CRDT delta even when no document content properties/blocks changed).
  - Preserve the `UpdateRecorder::EDIT_KEY` subscription across `CrdtDocument::discard_failed_write` / `rebuild_keeping` so a post-evaluation write failure rolls back content writes cleanly and still emits the failed trace delta.
  - Authorized out-of-CRDT failures (`PLUGINS_OFF`, `PAGE_CHANGED`, `MAX_PLUGIN_CALLS`, caught panics) persist a failed trace via `record_automation_trace` on the cached document and broadcast the delta.
  - **Preserved invariants:** `AuthorAccess::Refused` (`FR-AUTO-022`) writes **nothing** to the document CRDT (continuing to report via SQL `document_automations` status); runs cancelled under `ConcurrencyPolicy::AbortPrevious` (`FR-AUTO-274`) discard their trace and write nothing.
  - SQL `document_automations` remains authoritative for `next_run_at`, `schedule_error`, trigger subscriptions, and unauthorized-author status; CRDT `map:automation-traces` becomes the unified source of truth for the 10-run trace ledger, `last_run_at`, and `last_run_errored`.

### 5. WASM bindings, frontend UX (Temporal.io-inspired), and wire version bump

- **WASM exports (`crates/planrs-wasm/src/{crdt,automations}.rs`):**
  - Add `WasmCrdtDocument::automationTraces() -> String` (returning JSON map of `automation_id -> AutomationTraceSummary`), `WasmCrdtDocument::recordAutomationTrace(automation_id, trace_json) -> Vec<u8>`, `WasmCrdtDocument::applyAutomationWritesWithTrace(writes_json, automation_id, trace_json) -> Vec<u8>`, `WasmCrdtDocument::takeAutomationTracesChanged() -> bool`, and `WasmCrdtDocument::clearAutomationTraces() -> Vec<u8>`.
  - Update `runAutomation(...)` to include `trace` in its returned JSON report.
- **Frontend UI & Temporal.io-inspired timeline:**
  - Project `lastRunAt`, `lastRunErrored`, `lastStatus`, `lastError`, and `traces` reactively from the CRDT onto `PageAutomation` (`automations.svelte.ts`). Surface last-run timestamp and error status in `AutomationsPage.svelte` rows, the page header `Automations` action button (`PageMeta.svelte`, error badge when any page automation's last run errored), and the editor header.
  - Evolve the flow editor's bottom `.flow-diagnostics-drawer` into a single collapsible, resizable bottom dock (`.flow-bottom-dock`) switching between **Runs & Timeline** and **Rhai & Diagnostics**:
    - 3-pane Temporal-inspired layout (responsive on narrow viewports): compact 10-run selector (status icon, origin, relative time, duration), chronological block Gantt waterfall (proportional `started_offset_us` / `duration_us` bars colored by block category or `--bad` on error), and block detail inspector (formatted monospace input, output, and error payload).
  - **Taken-path visualization on `FlowCanvas`:** Selecting a run highlights visited blocks (with status and compact duration pills), highlights taken `bool` edges and incoming `data` wires + feeding `value_source` cards, dims untaken branches/unvisited blocks, supports bidirectional click sync between timeline rows and canvas nodes (opening nested `Map List`/`Filter List` scopes as needed), and displays a clear notice when any recorded `node_id` no longer exists in the current flow graph.
  - Provide a compact collapsible run-history summary in the legacy shape-1 editor (`AutomationEditor.svelte`).
- **Wire version bump (`FR-WS-017`):**
  - Adding `map:automation-traces` and extending stored shape-2 rules (`RuleAction::Let`, `TraceMeta`, traced boolean condition nodes) raises `version` in `src/controller/websocket.protocol` from `7` to `8`, regenerates Rust/TS wire codecs (`make wire`) and shared vectors (`wire.vectors.json`), and appends the wire-8 entry (preserving the unchanged editor schema fingerprint) to `web/src/lib/editor/schemaFingerprint.json`.

## Consequences

- **Positive** — Every client and server automation run (success, skip, or failure) converges in the document CRDT, works identically online and offline, never loses concurrent runs to LWW, and gives writers a Temporal.io-style Gantt timeline, block-level I/O inspection, and visual taken-path overlay directly on the flow canvas. Fan-out transforms and plugin queries also evaluate once instead of multiple times.
- **Negative** — Execution traces add bounded CRDT bytes (at most 10 runs per automation, capped at 32 KiB per trace) and cause server-side no-op/skipped/failed runs (when author-authorized) to append small CRDT deltas where previously they wrote nothing. Bumping the wire version to 8 triggers a one-time reload on connected older browsers (`4426`).
- **Invariants** —
  - `map:automation-traces` holds at most 10 projected runs per automation, sorted `(started_at DESC, run_id DESC)`, and `last_run_at` / `last_run_errored` are always projected from `traces[0]` (`FR-AUTO-284`, `FR-AUTO-288`).
  - Failed runs still write zero document content (properties, blocks, or labels; `FR-AUTO-011`), while recording their failed trace (`FR-AUTO-286`, `FR-AUTO-287`).
  - Trace writes never trigger automations (`FR-AUTO-013`), never populate `map:mentions` (`FR-COLLAB-032`), never re-project schedules or alter authorship (`FR-AUTO-021`), and never run server `checked_snapshot().validate()` (`NFR-AUTO-004`).
  - Unauthorized authors (`FR-AUTO-022`) and aborted `AbortPrevious` runs (`FR-AUTO-274`) never write traces to the CRDT (`FR-AUTO-286`, `FR-AUTO-287`).
  - Cloned documents strip `map:automation-traces`, and deleting an automation deletes its trace keys (`FR-AUTO-285`).
  - User-visible Rhai listings (`FR-AUTO-008`) never expose internal compiler `_nX` bindings or trace metadata (`FR-AUTO-289`).
- **Follow-up** — Implementation across `planrs-automation`, `planrs-crdt`, `planrs-wasm`, server adapters/controllers, wire v8 codegen, and frontend compiler/stores/components, verified by unit, integration, and browser tests listed in `automations.spec.md`.

## Alternatives considered

- **Store traces inside `map:automations` on each automation JSON.** Rejected: mutating `map:automations` triggers `automations_changed` (re-projecting schedules and resetting authorship under `FR-AUTO-021`), causes LWW conflicts between definition edits and background runs, and violates `StoredRules` `deny_unknown_fields`.
- **Single `<automation_id> -> Trace[10]` array entry per automation in `map:automation-traces`.** Rejected: concurrent offline client runs and server runs would overwrite each other's entire 10-element arrays via LWW and amplify delta size 10x per run.
- **Store trace history only in PostgreSQL.** Rejected: violates local-first / offline parity (`FR-SYNC`), prevents offline clients from recording or inspecting client-triggered runs, and does not satisfy the requirement that the ledger be a projection from the CRDT document.
- **Evaluate `StoredFlowGraph` directly in Rust instead of compiling to Shape 2.** Rejected: duplicates ~3,200 lines of TypeScript flow compiler semantics in Rust, risks semantic divergence from `analyze()`/`listing()`, and breaks DR-0077's one-way compile architecture.
- **Embed trace markers inside `<expression v="1">` XML.** Rejected: mutates the frozen expression v1 vocabulary (`DR-0074`, `fixtures/expression/v1/`), complicating `planrs-richtext`, ProseMirror adapters, span maps, and completers.

## Code anchors

- `crates/planrs-automation/src/` (`trace.rs`, `model.rs`, `model/rules_storage.rs`, `rules.rs`, `rules/{check,exec,rewrite}.rs`, `run.rs`, `plugins.rs`, `listing.rs`, `analysis.rs`, `engine.rs`, `dsl/document.rs`)
- `crates/planrs-crdt/src/` (`lib.rs`, `automations.rs`, `traces.rs`, `registers.rs`, `sync.rs`)
- `crates/planrs-wasm/src/` (`lib.rs`, `crdt.rs`, `automations.rs`)
- `src/controller/{automations.rs,websocket.protocol,ws_messages.rs}`, `src/services/{planning.rs,plugins.rs}`, `src/adapters/{document_cache.rs,postgres/documents.rs,memory/documents.rs}`, `src/ports/repository/documents.rs`
- `web/src/lib/api/{wasm.ts,wasmExpressions.ts,wire.ts,wire.vectors.json}`, `web/src/lib/editor/{schemaFingerprint.json,schemaFingerprint.test.ts}`
- `web/src/lib/models/automations/` (`automations.ts`, `automationTraces.ts`, `rulesDraft.ts`, `flowGraph.ts`, `flowTraceOverlay.ts`, `flowDagCompiler.ts`, `flowCompileCodec.ts`, `flowLegacyHydrator.ts`, `flowSlotDecoder.ts`)
- `web/src/lib/app/automations/` (`automations.svelte.ts`, `automationRunner.ts`), `web/src/lib/app/page/pageDocument.svelte.ts`, `web/src/lib/collab/deepClone.ts`
- `web/src/lib/components/app/automations/` (`AutomationsPage.svelte`, `AutomationEditor.svelte`, `flow/AutomationFlowEditor.svelte`, `flow/FlowCanvas.svelte`, `flow/FlowNodeCard.svelte`, `flow/FlowEdgeSvg.svelte`, `flow/FlowTracePanel.svelte`, `flow/FlowTraceStepDetail.svelte`), `web/src/lib/components/page/PageMeta.svelte`, `web/src/lib/components/app/PageView.svelte`, `web/src/styles/{automations.css,page.css,automation-flow.css,automation-flow/inspector.css,automation-flow/trace.css}`
- Tests: `crates/planrs-automation/src/tests/{traces.rs,plugins.rs}`, `crates/planrs-crdt/src/tests/{traces.rs,automations.rs}`, `src/adapters/document_cache/tests.rs`, `src/controller/automations_tests.rs`, `tests/postgres_repository/automations_mentions.rs`, `web/src/lib/models/automations/{flowTraceOverlay.test.ts,flowRoundTrip.test.ts,rulesDraft.test.ts,flowGraph.test.ts,automations.test.ts}`, `web/src/lib/app/automations/{automationRunner.test.ts,automations.svelte.test.ts}`, `web/src/lib/collab/deepClone.test.ts`, `web/src/lib/components/page/PageBlocks.test.ts`, `web/src/lib/components/app/automations/{AutomationsPage.test.ts,flow/FlowTracePanel.test.ts,flow/AutomationFlowEditor.test.ts,flow/AutomationFlowEditor.usability.test.ts,flow/FlowCanvas.test.ts,flow/FlowCanvas.browser.test.ts}`, `web/src/lib/editor/schemaFingerprint.test.ts`, `web/src/lib/api/wire.test.ts`
