# DR-0090: Reference-Block Write Gates, Auto-Causality, and Flow Authoring Ergonomics

Status: accepted (2026-12-09)

## Context

Following [DR-0089](0089-unified-root-canvas-when-causality.md) (`FR-AUTO-267`), every root-canvas operation block participates in explicit `When` → `Then` causality. Interactive review of the live visual flow editor surfaced four architectural and ergonomic gaps:

1. **Redundant `Set Value` / `Add to List` indirection:** Setting or appending to a page value required placing both a page reference block (`#Score`, `#Summary`, `#Tags`, `#Tasks`) and a separate `Set Value` or `Add to List` card wired to its `Target` / `List` port. Treating writable page reference blocks themselves as optional causal write/append gates removes the extra card and makes every write visibly live on the referenced value itself.
2. **Manual duplicate causality wiring & cycle-bridge gap:** Pulling a `data` arrow between two root-canvas blocks that already carry causality — or splicing a step onto an arrow between them — forced authors to drag a second yellow `When` arrow manually. Meanwhile, the data-to-bool bridge check (`bridgeStepsBetween`) lacked cycle rejection, and backward `When` loop rejection needed explicit, unmistakable feedback while keeping forward forks and merges first-class.
3. **Keyboard-only editing dead end:** Pressing `Enter` on a focused canvas block selected it without moving keyboard focus into `FlowInspector`, pressing `Escape` in the desktop inspector did not return focus to the selected canvas card, and rendering every port on every card at `tabindex="0"` forced keyboard users through dozens of inactive port stops before reaching the inspector or toolbar.
4. **Flat toolbar block menus & missing direct plugin entries:** `+ Transform`, `+ Action`, and `+ Plugin` presented flat uncategorized lists and only generic `Plugin Query` / `Plugin Call` placeholders instead of surfacing installed plugin queries and commands directly in sorted, categorized menus.

This record governs [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) (`FR-AUTO-268`, `FR-AUTO-269`, `FR-AUTO-270`, `FR-AUTO-271`) and amends [DR-0076](0076-visual-automation-flow-canvas.md), [DR-0077](0077-graph-first-automation-flow.md), [DR-0087](0087-hero-map-canvas-and-pure-replace-only-lists.md), and [DR-0089](0089-unified-root-canvas-when-causality.md).

## Decision

1. **Writable root-canvas page reference blocks act as optional causal write/append gates (`FR-AUTO-268`).**
   - On the root canvas (`!parentLoopId`), every writable page reference `ValueSourceNode` (an own-page property, own-page checklist, own-page table, table cell, or checklist entry field where `valueRefToRuleTarget(ref, 'set', values)` succeeds, excluding trigger-specific `old`/`added`/`removed`/`edited`, read-only cross-page values, clock values, constants, records, templates, and Clear `()`) always exposes:
     - Row 0: `When` (`gate`, `in`, `bool`) and `Then` (`then`, `out`, `bool`).
     - Row 1: `Set` (`set`, `in`, `data`, typed to `targetExpectedType(target, 'set', values)`) and `Value` (`out`, `out`, `data`).
     - Row 2 (rules mode only, when `valueRefToRuleTarget(ref, 'append', values)` succeeds — list properties, list cells, and own-page checklists): `Add item` (`append`, `in`, `data`, typed to `targetExpectedType(target, 'append', values)`).
   - **Pure read vs. active write gate:** While `gate`, `then`, `set`, `append`, and any inline `writeValue` are all unwired/empty, the reference block remains a pure data source requiring no `When` wire and emitting no action. As soon as any of `set`, `append`, `gate`, `then`, or `writeValue` is present, it becomes an active atomic causal write gate: it requires upstream `When` causality, enforces producer-before-consumer ordering for both inputs and downstream reads of its `Value` output, and compiles directly to `{ kind: 'set', target, value }` or `{ kind: 'append', target, value }` in `flowDagCompiler` (in both `rules` and `formula` modes for `set`, and `rules` mode for `append`). Wiring `set` and `append` on the same card are mutually exclusive (connecting one clears any wire on the other so each card stays a single atomic operation).
   - **Replacing standalone `Set Value` / `Add to List` with lossless migration:** Standalone `set` and `append` blocks are removed from the toolbar, node palette, wire-drop menus, and wire-splice menus. `hydrateFlowGraph` directly creates writable reference-block write gates from shape-2 `set`/`append` actions, and `deserializeFlowGraph` automatically migrates persisted legacy `set`/`append` cards onto writable reference `ValueSourceNode` cards (merging dedicated target-only reference cards in place and keeping shared-read reference cards untouched as separate read blocks) without requiring any `StoredFlowGraph` Rust schema change (`crates/planrs-automation/src/model/flow.rs` already persists arbitrary `ValueSourceNode.data` and edge port IDs).

2. **Automatic causality wiring on data connections & strict acyclic `When` flow (`FR-AUTO-269`).**
   - In `connectPorts`, connecting a root-canvas `data` edge from an actively causal producer `A` (any causal operation/action, or a reference block acting as an active write gate) into a root-canvas consumer `B` that accepts `When` (including wiring into a writable reference block's `set` or `append` port) automatically adds `A.then -> B.gate` whenever `B` is not already causally downstream of `A` and `canConnectPorts(next, A, 'then', B, 'gate')` succeeds.
   - `createNodeFromWireDrop` and `insertStepOnEdge` preserve and auto-wire `Then` → `When` across root-canvas causal blocks (including writable reference gates).
   - `canConnectPorts` and `bridgeStepsBetween` strictly reject any `When` / `bool` or data connection that creates a directed loop (`fromNodeId === toNodeId` or `canReachNode(edges, toNodeId, fromNodeId)`) with explicit feedback (`Cannot connect When backward to form a loop` for `bool` wires), while continuing to allow forward forks (`A -> B`, `A -> C`) and multi-input merges (`B -> D`, `C -> D`).

3. **Keyboard-only node editing and scoped port tabbing (`FR-AUTO-270`).**
   - Pressing `Enter` on a focused canvas block card (except an openable `Map List`, which keeps `FR-AUTO-261` Hero scope entry) selects the block and moves keyboard focus directly to the first interactive control inside `FlowInspector`.
   - Pressing `Escape` while focus is inside `FlowInspector` (when no nested dialog, popover, or autocomplete list is open) returns keyboard focus to that block card on the canvas (closing the overlay sheet on narrow viewports) so directional arrow navigation continues seamlessly.
   - Only the active/focused card's ports — plus compatible target ports while a keyboard wire connection (`pendingConnect`) is active — remain in the sequential `Tab` order (`tabindex="0"`), keeping canvas `Tab` traversal compact.

4. **Categorized, sorted block-creation menus with direct plugin actions (`FR-AUTO-271`).**
   - `FlowNodePalette` groups options into clearly sorted categories (`Inputs & Logic`, `Lists & Tables`, `Objects & Composition`, `Math & Branching`, `Text & Dates`, `Write Page Value`, `Plugin Queries`, `Plugin Calls`) separated by accessible `<hr aria-hidden="true">` dividers.
   - Installed plugin queries (`fn.kind === 'query'`) and commands (`fn.kind === 'command'`) appear directly in the `+ Action`, `+ Plugin`, and `+` menus (sorted alphabetically by `<plugin>.<function>`) and spawn pre-configured `Plugin Query` / `Plugin Call` cards when selected, alongside direct writable page-reference entries under `Write Page Value`.

## Consequences

- **Positive** — Authoring a page write drops from two blocks (`Value` + `Set Value`) to one (`#Property` with `When`/`Set`/`Then`), cutting visual clutter and matching direct data-flow mental models.
- **Positive** — Dragging a single data wire from a causal transform into a reference block's `Set` port automatically wires `Then` → `When`, making strict causality effortless.
- **Positive** — Keyboard-only authors can traverse nodes with Arrow keys, press `Enter` to edit inside `FlowInspector`, press `Escape` to return to the node, and wire ports without ever touching a pointer.
- **Negative** — Writable root-canvas reference blocks grow from compact single-row pills (`68px` tall) to standard multi-port cards (`124px` / `152px` tall) to display `When`/`Set`/`Then` (and `Add item` for lists) cleanly.
- **Invariants** — Pure unwired reference blocks never require `When`; `Map List` interiors never expose write gates; `When` graphs remain strictly acyclic DAGs (forks and merges permitted, back-edges forbidden); `StoredFlowGraph` v1 wire compatibility is preserved with automatic migration of legacy `set`/`append` nodes.

## Alternatives considered

- **Mode toggle (`Read` vs. `Set`) hiding ports on reference blocks until toggled** — Rejected by the user in favor of always exposing `When`, `Set` (plus `Add item` on lists), and `Then` directly on every writable reference block so wiring a write takes one drag with no extra toggle step.
- **Keeping standalone `Set Value` and `Add to List` alongside reference-block write gates** — Rejected by the user to maintain one clean, unambiguous way to write page values and list items.

## Code anchors

- `web/src/lib/models/automations/flowTypes.ts`, `flowTypeResolver.ts`, `flowCatalog.ts` (`isWritableReferenceNode`, `isAppendableReferenceNode`, `isReferenceWriteGate`, `hasActiveCausalityOut`)
- `web/src/lib/models/automations/flowGeometry.ts`, `flowAutoLayout.ts` (`computeNodePorts`, `computeTidyPositions`)
- `web/src/lib/models/automations/flowGraphMutations.ts`, `flowGraphWireDrop.ts`, `flowGraphInsertion.ts` (`canConnectPorts`, `connectPorts` auto-causality, wire-drop & splice)
- `web/src/lib/models/automations/flowDagCompiler.ts`, `flowDiagnostics.ts`, `flowSerialization.ts`, `flowLegacyHydrator.ts` (compilation, strict diagnostics, legacy `set`/`append` migration)
- `web/src/lib/components/app/automations/flow/` (`FlowCanvas.svelte`, `FlowNodeCard.svelte`, `FlowPort.svelte`, `FlowInspector.svelte`, `ValueSourceNodeForm.svelte`, `FlowToolbar.svelte`, `FlowNodePalette.svelte`, `AutomationFlowEditor.svelte`, `flowCanvasGestures.ts`, `flowCanvasPresentation.ts`, `flowGraphActions.ts`)
- `web/src/lib/app/automations/automations.svelte.ts` (`FR-AUTO-035` reactive baseline unsaved tracking)
- `web/src/lib/app/workspace/demoWorkspace/automations.ts` (`seedGalleryAutomations`)
