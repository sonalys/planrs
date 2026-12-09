# DR-0087: Hero-Expanded Full-Canvas `Map List`, Separate Pass-Through Inputs, Pure `If / Else` Value Select, Whole-Table `Set`, and Retiring Visual `For Each`

Status: accepted (2026-12-09)

## Context

Under [DR-0076](0076-visual-automation-flow-canvas.md) and [DR-0077](0077-graph-first-automation-flow.md) (`FR-AUTO-253`, `FR-AUTO-254`), list transformations (`Map List`) and list writes (`For Each`) rendered as wide inline dashed containers directly on the main visual flow canvas with anchored `Map Start` / `Map End` (or `Loop Start` / `Loop End`) cards inside. That inline-container design created five compounding UX problems:

1. **High visual ceremony:** A simple 2-step map (`Uppercase` → `Lowercase`) required five visual boxes (outer dashed container + header + `Map Start` + `Map End` + 2 transform cards) with broken wire continuity between the outer header ports and the inner anchor cards.
2. **Spatial bloat and layout disruption:** Inline containers grew horizontally across the parent canvas, collided with neighboring blocks, induced zoom-out fatigue, and forced banning nested `map_list` containers (`Map inside Map`) purely for layout reasons even though the Rhai DSL (`crates/planrs-automation/src/dsl/`) already supports nested lambdas natively.
3. **Redundant list-iteration paradigm (`For Each` vs. `Map List`):** With [DR-0079](0079-in-place-input-updates-and-checklist-set.md) (`FR-AUTO-248`) already enabling atomic in-place whole-checklist `Set Value` replacement (`#Checklist = #Checklist.map(...)`), and `Plugin Call` already disallowed inside `ForEach`, keeping a separate imperative `For Each` visual container split authors across two competing mental models for list updates.
4. **Missing whole-table `Set Value` parity and pure conditional value card:** Retiring `For Each` cleanly under a pure **Replace-Only** model (`#Collection` → `Map List` → `Set Value`) requires two enablers:
   - Atomic whole-table `Set Value` replacement (mirroring DR-0079's whole-checklist replacement so tables no longer need `For Each`).
   - A first-class pure **`If / Else` (Value Select)** transform card (`When: bool`, `Then: T`, `Else: T` → `Result: T`) so authors can conditionally update matching items inside `Map List` without deleting non-matching items via `Filter`.

This record governs [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) (`FR-AUTO-261`–`FR-AUTO-265`, amending `FR-AUTO-253`, `FR-AUTO-254`, and `FR-AUTO-260`) and [`workspaceSeed.spec.md`](../../web/src/lib/app/workspace/workspaceSeed.spec.md) (`FR-SEED-025`), and amends [DR-0065](0065-automation-lists-and-functions.md), [DR-0076](0076-visual-automation-flow-canvas.md), [DR-0077](0077-graph-first-automation-flow.md), and [DR-0079](0079-in-place-input-updates-and-checklist-set.md).

## Decision

1. **Compact `Map List` card with shape-gated manual Hero expansion and recursive nesting (`FR-AUTO-261`).**
   - On its parent canvas, `Map List` (`map_list`) renders as a normal single-width card showing its `List` (`[]T`) input, optional pass-through inputs (`+ Drop input`), inferred `Result` (`[]U`) output, a concise inline summary of its inner transform chain, validation roll-up badges, and teammate presence badges. No inline expanded container frame and no Picture-in-Picture (PiP) floating window are rendered.
   - Expanding a `Map List` block (`Open` control, double-click, or `Enter`) is user-initiated (never auto-opened on drop) and gated (`aria-disabled="true"` with an accessible hint) until the incoming `List` item shape is known (non-empty and resolved beyond unknown/unwired `any`). If an already-authored `Map List` later loses its `List` wire, opening remains permitted with an inline warning so authors can inspect or repair inner steps.
   - Expanding plays a shared-element Hero view transition (`document.startViewTransition` with a unique temporary `view-transition-name`, graceful immediate fallback, explicit post-transition focus routing, and `prefers-reduced-motion: reduce` handling) that expands the map into the full canvas stage while keeping `FlowInspector` cleanly usable beside it.
   - Pressing `Escape` (when no inner input/popover has focus), clicking `Back` or `Close`, or clicking an ancestor breadcrumb (`<nav aria-label="Map scope"><ol>…</ol></nav>`) steps back with a reverse Hero transition and restores the previous scope's saved `{ panX, panY, zoom }` camera.
   - Recursive **Map inside Map** nesting is allowed up to `MAX_FLOW_NESTING_DEPTH = 6` in `StoredFlowGraph` (`crates/planrs-automation/src/model/flow.rs`), with cycle rejection and automatic non-colliding lambda aliases (`item`, `item2`, …) during compilation.

2. **Trigger-like Start/Output anchor blocks and separate Pass-Through Input blocks (`FR-AUTO-262`).**
   - Inside an expanded map's own local-coordinate canvas (decoupled from the parent `Map List` card's coordinates), `Each item` (`loop_start`, styled and acting like a non-deletable Trigger entry block exposing `item` and its dynamically typed fields/columns) and `Mapped item` (`loop_end`, non-deletable terminal sink card) anchor the sub-graph.
   - On the parent `Map List` card, a persistent `+ Drop input` port (`pass:__add__`, following `FR-AUTO-258`/`FR-AUTO-260` deduplication, inline renaming, auto-pruning, and unwired-referenced diagnostics) accepts arbitrary outer data wires.
   - Each attached pass-through input (`pass:<id>`) owns a **separate, compact, non-deletable `Input` block (`map_input`)** inside the map canvas that authors can freely position beside whichever inner transform consumes it. During compilation, references to a `map_input` node evaluate the parent card's wired `pass:<id>` slot in the parent map's enclosing `CompileCtx` (enabling outer `Map` items to flow cleanly into nested inner `Map`s).

3. **First-class pure `If / Else` (Conditional Value) transform card (`FR-AUTO-263`).**
   - Add `conditional` (`If / Else`) as a first-class pure `TransformConfig` variant and addable canvas card with `When` (`bool`), `Then` (`T`), and `Else` (`T`) input ports and a dynamically typed `Result` (`T`) output port, compiling to canonical `if <cond> { <then> } else { <else> }` Rhai.
   - Authors use `If / Else` inside `Map List` (and on the root canvas) to update only matching items while passing untouched items through `Else`, preserving all list/checklist/table members under Replace-Only.

4. **Atomic whole-table `Set Value` replacement (`FR-AUTO-264`).**
   - Extend DR-0079's whole-checklist `Set Value` semantics to own-page tables (`Handle::is_table_in_page()`):
     - `RuleAction::Set` targeting an own-page table typechecks the value expression against the table's row record list type `[]{ v_col_*: T, … }` (also accepting `[]` and `()` to clear all rows, while refusing views of another page's table or incompatible fields/types).
     - Analysis records writes on all column field locations (`list_locations(None)`) plus table membership (`members_location()`).
     - Execution validates every row object against the table's column schema, caps the list at `MAX_MEMBERS` (1,000), and emits `Write` with `replace_table: true` (default `false`, omitted when `false`) carrying normalized `{ "<column_id>": typed_cell_value | null }` row payloads.
     - `CrdtDocument::write_automation_properties` applies `replace_table` atomically in a guarded transaction (shared by local WASM and server scheduled runs): existing shown `row` blocks at indices `0..min(existing, new)` are updated in place (preserving row IDs and display order, setting or removing each shown column's cell field), indices `existing..new` are appended as new `row` blocks parented to the table, and surplus rows `new..existing` are removed via `remove_in`.
   - `valueRefToRuleTarget` on the visual flow canvas accepts own-page tables for `Set Value`.

5. **Retire `For Each` from the visual flow editor and reseed gallery automations (`FR-AUTO-265`, amending `FR-AUTO-253` & `FR-SEED-025`).**
   - Remove `For Each` (`for_each`) from the visual flow editor palette, toolbar, wire-drop creation menus, graph node union, and canvas rendering (deleting `FlowLoopContainer.svelte`).
   - Existing low-level `RuleAction::ForEach` execution remains supported inside `crates/planrs-automation` for raw-rule compatibility, while `StoredFlowGraph` rejects new `for_each` nodes (or `flowLegacyHydrator` converts legacy `RuleAction::ForEach` rules into `Map List` → `Set Value` flows when opening old rule-only automations).
   - Scope-aware `Undo`/`Redo` (`FR-AUTO-256`), `Fix N issues` diagnostics navigation (`FR-AUTO-255`), and multiplayer presence (`FR-AUTO-235`) operate across nested map scopes.
   - Reseed gallery demo automations (`web/src/lib/app/workspace/demoWorkspace/automations.ts`, `FR-SEED-025`) to use the compact Hero-expandable `Map List` and pure Replace-Only checklist completion (`#Checklist` → `Map List` → `Set Value (#Checklist)`) instead of `For Each`.

## Consequences

- **Positive** — Dramatically cleaner parent automation graphs: `Map List` never bloats horizontally or collides with neighbors, while expanding gives a full, clutter-free canvas with recursive `Map inside Map` support.
- **Positive** — Unified pure-transform + single-action mental model: every collection write (plain lists, checklists, tables, dictionaries) uses `Map List` → `Set Value`, working identically in both triggered rules and formulas.
- **Positive** — Separate pass-through Input blocks eliminate cross-canvas wire spaghetti while keeping external data dependencies explicit and type-safe across nested maps.
- **Negative** — Adds optional `replace_table` boolean field to `planrs_automation::Write` (omitted when `false`); existing demo workspaces require reseeding to receive the new Replace-Only gallery automations (explicitly approved by the user).
- **Invariants** — `Map List` remains strictly pure (no actions or triggers inside); `StoredFlowGraph` rejects cycles and nesting deeper than `MAX_FLOW_NESTING_DEPTH = 6`; whole-table `Set` never exceeds `MAX_MEMBERS` (1,000) and refuses non-own-page table views; `FR-AUTO-013` non-retriggering guarantee remains untouched.

## Alternatives considered

- **Auto-lifting / implicit vectorization on scalar nodes (Snap! Hyperblocks / Dynamo style)** — Rejected by the user in favor of keeping list mapping explicit on a dedicated `Map List` block.
- **Picture-in-Picture (PiP) draggable floating sub-canvas window** — Rejected by the user to avoid dual-canvas scroll/pan conflicts, z-order collisions with `FlowInspector`, and window-management overhead.
- **Border-mounted input/output rails on an inline container (LabVIEW / vvvv style)** — Rejected in favor of full-canvas Hero expansion with Trigger-like non-deletable Start/Output blocks and separate pass-through Input blocks.
- **Unified expandable canvas allowing Action blocks inside `Map List`** — Rejected in favor of pure Replace-Only (`Map List` → `Set Value`) with whole-table `Set` parity and a pure `If / Else` value transform card.

## Code anchors

- `crates/planrs-automation/src/model.rs` (`Handle::is_table_in_page`, `Handle::table_block`)
- `crates/planrs-automation/src/model/flow.rs` (`MAX_FLOW_NESTING_DEPTH`, recursive `map_list` & `map_input` validation)
- `crates/planrs-automation/src/rules/{check,exec}.rs`, `crates/planrs-automation/src/analysis.rs`, `crates/planrs-automation/src/run.rs` (`Write::replace_table`, `PlannedTarget::TableReplace`, `validate_table_row`)
- `crates/planrs-crdt/src/automations.rs` (`Planned::ReplaceTable`, `CrdtDocument::write_automation_properties`)
- `web/src/lib/models/automations/` (`flowTypes.ts`, `flowCatalog.ts`, `flowGraphMutations.ts`, `flowGraphInsertion.ts`, `flowGraphWireDrop.ts`, `flowGeometry.ts`, `flowLayout.ts`, `flowAutoLayout.ts`, `flowTypeResolver.ts`, `flowCompileCodec.ts`, `flowDagCompiler.ts`, `flowDiagnostics.ts`, `flowSummaries.ts`, `flowSerialization.ts`, `flowLegacyHydrator.ts`)
- `web/src/lib/components/app/automations/flow/` (`AutomationFlowEditor.svelte`, `FlowCanvas.svelte`, `FlowNodeCard.svelte`, `FlowInspector.svelte`, `FlowToolbar.svelte`, `FlowNodePalette.svelte`, `TransformNodeForm.svelte`, `TransformConditionalForm.svelte`, `flowCanvasPresentation.ts`, `flowCanvasGestures.ts`, `flowGraphActions.ts`)
- `web/src/lib/app/workspace/demoWorkspace/automations.ts` (`seedGalleryAutomations`)
