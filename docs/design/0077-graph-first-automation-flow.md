# DR-0077: Graph-First Automation Persistence & One-Way Compilation

- **Status:** Accepted (2026-12-07)
- **Requirements:** `FR-AUTO-229`–`FR-AUTO-237`, `FR-AUTO-043`, `FR-AUTO-129`, `FR-WS-002`
- **Amends:** DR-0076 (supersedes DR-0076's rules-first `lanes[]` / edge-synthesis / reload-decompilation model while retaining its canvas, inspector, awareness, and wire-splicing foundations)

## Context

DR-0076 stored shape-2 `rules[]` plus optional `ui.nodes` coordinates, rebuilding the visual flow canvas from `rules[]` into `lanes[]` and synthesizing edges (`exec`, `bool`, `data`) from lane arrays on every edit. In live authoring this caused structural friction:

1. Adding a card or binding a second Trigger reindexed rule-based IDs and reflowed existing cards.
2. Clicking `+` on a wire (such as `Trigger -> Action 0`) or adding a Condition/Logic Gate altered unrelated cards' relations because `finalizeGraph()` synthesized wires from `lane.actionNodeIds[0]` and `laneBooleanRoots()`.
3. Unconnected draft cards, fan-out branches, per-action guards, and custom topologies could not persist cleanly because every save/reload projected back through `rules[]`.
4. Visually, Excalidraw `--ink-*` tokens clashed on the calm `tokens.css` surface and gave `text` and `number` Value blocks the same accent; Condition inspectors exposed a redundant Available Data drawer instead of canvas Value blocks / pull-to-spawn wiring; empty Trigger cards showed a premature `+ Add step` button; dragged cards did not snap to the 20px Canvas grid; topbar/bottom-bar icons were not vertically centered; and keyboard shortcuts did not follow `CanvasBlock`'s conventions (`FR-CANVAS-169`).

## Decision

1. **Graph-First Authoring & Persistence (`StoredRules::flow`, `FR-AUTO-237`).**
   - The visual flow graph — a set of nodes with **immutable stable IDs** (`n1`, `n2`, …) and explicit `{ x, y }` coordinates plus an **explicit list of port-to-port edges** (`exec`, `bool`, `data`) — is the single source of truth for visual editing.
   - `StoredRules` (`crates/planrs-automation/src/model.rs`) accepts an optional bounded `flow` object (`v: 1`, `mode: "rules" | "formula"`, `nodes <= 256`, `edges <= 512`, serialized size `<= 256 KiB`, finite coords in `[-100_000, 100_000]`, non-empty UTF-8 keys `<= 128` bytes without `\0`, `#[serde(deny_unknown_fields)]`).
   - Unknown fields or `v != 1` fail with `NotUnderstood::Newer`; out-of-bounds payloads fail with `NotUnderstood::Damaged`.
   - Checking, analysis, listing, scheduling, and execution ignore `flow` completely (`FR-AUTO-043`) and run the compiled `rules[]` identically offline and on the server.
   - Page duplication (`rewrite_ids` in `crates/planrs-automation/src/rules.rs`) rewrites `doc` and `row` UUIDs inside `flow` nodes (`FR-AUTO-129`) alongside `rules[]`.
   - Legacy shape-2 automations without `flow` perform a one-time import into explicit `nodes` + `edges` on open; once saved, `flow` is loaded directly and never reconstructed from code.
   - WebSocket wire version bumps from `4` to `5` (`src/controller/websocket.protocol`, `make wire`, `wire.vectors.json`, `schemaFingerprint.json`).

2. **Strictly Localized Graph Mutations & One-Way Compilation (`Graph -> Rules -> Rhai`).**
   - **Zero edge synthesis & zero ID reindexing.** Adding a block creates only that node at a non-overlapping 20px-grid position without moving existing cards or changing existing edges.
   - Connecting two ports adds only that edge (replacing a prior wire on a single-arity target port); disconnecting removes only that edge.
   - Splicing `+` on wire `A.p1 -> B.p2` replaces only that one edge with `A.p1 -> New.in` and `New.out -> B.p2`, leaving every other card's position and edges untouched.
   - Trigger scope (`FR-AUTO-236`) is derived from graph reachability (`upstreamTriggersOf`): nodes reachable from 2+ triggers withhold/refuse `old`/`added`/`removed`/`edited` while single-trigger branches retain full access.
   - `compileFlowToRules(graph)` traverses explicit `exec`, `bool`, and `data` edges one-way to emit canonical shape-2 `<expression v="1">` rules (supporting converging triggers, fan-out branches, spliced actions before guarded targets, nested `AND`/`OR`/`NOT` gates, chained transforms, first-class Plugin Query data blocks with typed argument ports and record field extraction alongside Plugin Call commands per `DR-0073`, loops, formulas, and lossless Expression fallback). Unconnected draft nodes stay safely persisted in `flow`.
   - Explicit **Tidy** (`tidyFlowLayout`) recomputes 20px-grid-aligned left-to-right DAG coordinates on demand.

3. **Postman Flows + `planrs` Canvas UX Parity (`FR-AUTO-231`, `FR-AUTO-233`, `FR-AUTO-234`).**
   - Dragging cards magnetically snaps to the 20px dot grid matching `CanvasBlock` (`GRID = 20`, `Alt` bypasses snap).
   - Floating bottom bars reuse Canvas island styling, single-key shortcuts (`1`–`8` add blocks including Plugins, `F` Fit, `T` Tidy, `+`/`-`/`0` Zoom, `Space`-pan, `Delete`/`Backspace` delete), and corner `.flow-tool-key` keycaps (`FR-CANVAS-169`, hidden on coarse touch pointers).
   - Topbar (`Back`, `Fullscreen`, `Cancel`, `Save`), Canvas Controls (`Tidy`, Zoom, `Fit`), `+ Add step`, and bottom-bar buttons use uniform `inline-flex` centering with `line-height: 1` and `display: block` SVGs (with strictly one `Tidy` control in Canvas Controls).
   - Empty unconfigured Trigger cards omit the trailing `+ Add step` button until a trigger is chosen.
   - Condition inspectors omit the Available Data drawer; members plug a Value block on the canvas or drag out from (or click) any data input port to open a searchable **Connect a value** popover that spawns and wires a grid-aligned Value block at the drop point. Dragging a wire from any other output or input port (`exec`, `bool`, or `data` output) and releasing it in empty canvas space opens a contextual type-filtered block creation menu that spawns and wires the chosen block at the drop point without moving existing cards.
   - Each Trigger block holds strictly one trigger event (composing multi-trigger rules via multiple converging Trigger blocks wired to downstream actions).
   - Pressing `Enter` in the automation Name field (or non-submit editor inputs) commits the rename calmly (IME-safe) without triggering form submission or premature validation errors.
   - Cohesive WCAG-verified light/dark/forced-colors accents harmonize with `tokens.css`, with distinct data-type accents (`text` Cobalt Sky Blue, `number` Jade Teal, `boolean` Warm Amber, `date`/`duration` Warm Coral, `list` Orchid Plum, `object`/`page`/`user` Dusty Rose) applied consistently across Value cards (`data-value-type`), data ports, dashed data wires, and per-type SVG arrowheads.

## Consequences

- **Positive:** Eliminates card jumping, stolen wires, and ID reindexing by construction; unconnected draft blocks and complex topologies survive save/reload losslessly; zero changes to Rust automation runtime, scheduler, permissions, or Rhai engine; consistent visual & keyboard feel with `CanvasBlock`.
- **Negative:** Wire protocol version increments `4` -> `5`, causing older open clients to reload on reconnect (`FR-WS-003`); stored CRDT payload grows modestly by the bounded `flow` object (`<= 256 KiB`, typically ~1–3 KiB).
- **Invariants:** Compiled `rules[]` and `flow` are updated together on Save; `check`/`analyze`/`list`/`run` depend exclusively on `rules[]` (`FR-AUTO-043`); every graph mutation preserves unrelated nodes' `{ x, y }` and unrelated edges.

## Alternatives Considered

- **In-memory graph only (keep shape-2 without `flow`):** Rejected because save/reload would still lose unconnected draft blocks, custom fan-out topologies, and explicit wire identities.
- **Execute `flow` directly in Rust instead of compiling `rules[]`:** Rejected because the Rust engine, scheduler, ReBAC permission checker, conflict detector, and `<expression v="1">` diagnostics already verify and execute shape-2 `rules[]` cleanly across client and server.

## Code Anchors

- `crates/planrs-automation/src/model.rs` (`StoredFlowGraph`, `StoredFlowNode`, `StoredFlowEdge`, `validate_flow`, `FLOW_FIELD`)
- `crates/planrs-automation/src/rules.rs` (`rewrite_ids` rewriting `flow` UUIDs)
- `src/controller/websocket.protocol` (wire version `5`)
- `web/src/lib/models/rulesDraft.ts` (`StoredFlowGraph`, `sanitizeFlowGraph`)
- `web/src/lib/models/flowGraph.ts`, `flowCompile.ts`, `flowDecompile.ts`, `flowLayout.ts`
- `web/src/lib/components/automations/flow/*` and `web/src/styles/automation-flow.css`
