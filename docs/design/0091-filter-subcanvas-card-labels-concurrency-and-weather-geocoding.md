# DR-0091: Filter List Sub-Canvas, Card Label Symmetry, Automation Concurrency Policies, and Weather Geocoding

- **Status:** Accepted (2026-12-09)
- **Specs:** `FR-AUTO-272`, `FR-AUTO-273`, `FR-AUTO-274` in [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md); `FR-PLUGIN-088` in [`plugins.spec.md`](../../src/controller/plugins.spec.md)
- **Amends:** [DR-0062](0062-document-automations.md), [DR-0072](0072-webassembly-plugins.md), [DR-0076](0076-visual-automation-flow-canvas.md), [DR-0077](0077-graph-first-automation-flow.md), [DR-0087](0087-hero-map-canvas-and-pure-replace-only-lists.md), [DR-0089](0089-unified-root-canvas-when-causality.md), [DR-0090](0090-reference-write-gates-and-flow-authoring.md)

## Context

Following [DR-0087](0087-hero-map-canvas-and-pure-replace-only-lists.md) (`Map List` Hero sub-canvas), [DR-0089](0089-unified-root-canvas-when-causality.md), and [DR-0090](0090-reference-write-gates-and-flow-authoring.md), five user-driven refinements remained:

1. **Duplicate card wording & read/write symmetry (`FR-AUTO-272`):** `Map List` cards rendered `MAP LIST` in the eyebrow and `Map #Tags` directly underneath, repeating the word `Map`; non-write-gate `Value` cards displayed `VALUE` rather than mirroring `SET VALUE` with `READ VALUE`.
2. **Sub-canvas `Filter List` parity with `Map List` (`FR-AUTO-273`):** Filtering a list used a flat inspector predicate builder (`filter_rows`) rather than the same visual sub-canvas model as `Map List`, limiting authors from composing transforms, pass-through inputs, or boolean logic gates visually over each item.
3. **Configurable automation parallelism (`FR-AUTO-274`):** Both server scheduled runs and local client async cross-page runs had fixed concurrency behavior with no per-automation control over overlapping triggers (`limit to 1` queued sequentially, `allow parallel`, or `abort previous`).
4. **Weather plugin place-name geocoding (`FR-PLUGIN-088`):** `planrs-examples.weather` only accepted raw `place` (`{ lat, lng }`) coordinates in `current` and `forecast`, requiring manual coordinates even when an automation only has a city or place name.

## Decision

1. **Concise card titles & `Read Value` eyebrow (`FR-AUTO-272`):**
   - `Map List` and `Filter List` cards render only the target list label (`#Tags`, or `Pick a list` when unwired) as their card summary beneath the `Map List` / `Filter List` eyebrow (external breadcrumbs, inspector headers, and wired pill summaries keep descriptive `Map …` / `Filter …` labels).
   - Non-template read-mode `Value` cards display the eyebrow `Read Value`, mirroring `Set Value` and `Add to List`.

2. **First-class `Filter List` sub-canvas (`FR-AUTO-273`):**
   - Add persisted flow node kind `"filter_list"` alongside `"map_list"` in `crates/planrs-automation/src/model/flow.rs` (`validate_flow`), sharing the same `parentLoopId` ownership validation and `MAX_FLOW_NESTING_DEPTH = 6` recursive nesting limit across mixed `Map List` and `Filter List` hierarchies.
   - `Filter List` shares the compact outer card UX of `Map List`: `When` → `Then` on root canvas (omitted when nested), `List`, `+ Drop input` pass-through inputs (`map_input`), and `Result` preserving the input list type; shape-gated `Open` button with Hero transition, topbar breadcrumbs, and URL deep-link.
   - Inside a `Filter List` canvas, the anchored `loop_start` (`Each item`) exposes `Always` (`bool`), `item`, and its fields, and the single anchored `loop_end` (`Keep or Discard`) exposes two mutually-exclusive `bool` input ports: `Keep` (`keep`) and `Discard` (`discard`). Newly created `Filter List` blocks start connected end-to-end (`Each item:Always -> Keep`) so both `Map List` (`Each item:item -> Mapped item:result`) and `Filter List` (`<list>.filter(|<item>| true)`) are valid identity blocks by default with 1-click `+` splicing on the wire; wiring a predicate to `Discard` automatically replaces a default `Always -> Keep` wire while preserving strict mutual exclusivity between user predicates on `Keep` and `Discard`. Wiring `Keep` compiles to `<list>.filter(|<item>| <pred>)` (or `true` for `Always`); wiring `Discard` compiles to `<list>.filter(|<item>| !(<pred>))` (or `false` for `Always`).
   - Legacy `filter_rows` transforms in persisted `StoredFlowGraph`s and decoded `.filter(|item| …)` Rhai expressions migrate losslessly into `Filter List` sub-canvas nodes (decoding top-level `!(…)` directly onto `Discard`).

3. **Per-automation concurrency policy (`FR-AUTO-274`):**
   - Add an optional `concurrency` field to `Automation` (both stored shapes, defaulting to `"single"` and omitted when `"single"` for backward compatibility; unknown values refused per `FR-AUTO-002`):
     - `"single"` (default — **Limit to 1 at a time**): at most one execution runs at once per automation; overlapping triggers/schedules queue FIFO and execute sequentially after the in-flight run finishes.
     - `"parallel"` (**Allow parallel executions**): overlapping triggers/schedules execute concurrently (subject to the server's global `CONCURRENT_RUNS` limit).
     - `"abort_previous"` (**Abort previous**): starting a new execution immediately cancels any in-flight execution of that same automation (preventing stale plugin calls or CRDT writes from landing) before running the new execution.
   - Enforce all three policies consistently on the server scheduler (`src/controller/automations.rs` via a per-`(DocumentId, automation_id)` concurrency coordinator with graceful drain on `AutomationScheduler::stop()`) and on the client async runner (`web/src/lib/app/automations/automationRunner.ts`), and expose a `<Select>` control in the automation flow editor.

4. **Weather plugin `location(name)` geocoding query (`FR-PLUGIN-088`):**
   - Add `location: func(name: string) -> result<place, string>` to `plugins/weather/wit/world.wit` (`interface queries`), backed by Open-Meteo's geocoding API (`https://geocoding-api.open-meteo.com/v1/search`, or `https://customer-geocoding-api.open-meteo.com/v1/search` with `api_key`), declaring both hosts in `plugins/weather/planrs-plugin.toml` `[sandbox].network` and reusing the plugin's `cache_minutes` storage cache.
   - Returning `planrs:plugin/types@0.1.0.place` maps directly to `Type::Coordinates` (`place`), allowing authors to wire `weather.location("Berlin")` straight into `weather.current(at)` and `weather.forecast(at, days)`.

## Consequences

- **Positive:** `Filter List` gains full visual parity with `Map List` (arbitrary nested transforms, logic gates, pass-through inputs, recursive nesting) without expanding the Rhai DSL; card headers read cleanly without duplication; overlapping slow scheduled or cross-page automations have explicit, safe concurrency semantics; and `weather.location` removes the manual-coordinates friction for weather automations.
- **Negative / tradeoffs:** Persisting `"filter_list"` and `"concurrency"` touches `crates/planrs-automation` (requiring a WASM rebuild so client and server validate identically) and re-signing the Weather plugin updates its binary hash/signature in both example indexes.
- **Invariants:** `Filter List` exit ports `Keep` and `Discard` remain mutually exclusive; `concurrency` defaults strictly to `"single"` when omitted; aborted runs must never commit stale writes after cancellation.

## Code Anchors

- `crates/planrs-automation/src/model.rs`, `crates/planrs-automation/src/model/{flow,rules_storage}.rs`
- `src/ports/repository/documents.rs`, `src/adapters/{memory,postgres}/documents.rs`, `src/controller/automations.rs`
- `web/src/lib/models/automations/{automations,rulesDraft,flowTypes,flowTypeResolver,flowGeometry,flowAutoLayout,flowGraphMutations,flowGraphWireDrop,flowGraphInsertion,flowCompileCodec,flowDagCompiler,flowDiagnostics,flowSerialization,flowSlotDecoder,flowLegacyHydrator}.ts`
- `web/src/lib/app/automations/automationRunner.ts`
- `web/src/lib/components/app/automations/flow/{flowCanvasPresentation,flowGraphActions,FlowNodeCard,FlowNodePalette,FlowInspector,FlowCanvas,AutomationFlowEditor}.*`
- `plugins/weather/{wit/world.wit,planrs-plugin.toml,src/lib.rs}`, `plugins/{index,published}/index.json`, `plugins/index/weather-0.1.0.wasm{,.sig}`
