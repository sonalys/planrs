# DR-0089: Unified Root-Canvas `When` → `Then` Causality Across Operations, Transforms, and Plugins

Status: accepted (2026-12-09)

## Context

Under [DR-0076](0076-visual-automation-flow-canvas.md), [DR-0077](0077-graph-first-automation-flow.md), [DR-0078](0078-automation-dag-and-shared-functions.md), [DR-0087](0087-hero-map-canvas-and-pure-replace-only-lists.md), and `FR-AUTO-257`, the visual automation flow canvas established unified amber `When` (`bool`) wires to express control-flow causality from triggers through conditions, logic gates, and actions. However, causality participation across blocks remained inconsistent:

1. **Dead-end `Plugin Query` causality:** Under `FR-AUTO-257`, top-level `Plugin Query` blocks accepted a `When` (`gate`) input port but exposed no `Then` (`then`) output port, even when downstream conditions, transforms, or actions consumed their output. The compiler compensated with an implicit data-edge walk (`findPluginQueryFlowTargets`), breaking the guarantee that yellow `When` → `Then` arrows reliably show where execution flows.
2. **Floating root-canvas operations:** Root-canvas `Transform` blocks (`Math`, `Date / Time`, `Text Transform`, `Filter Rows`, `Column Aggregate`, `Get List Item`, `Unpack Fields`, `Compose Object`, `Update Object`, `Compose List`, `If / Else`, `Expression`) and `Map List` blocks had neither `When` inputs nor `Then` outputs, and floating root-canvas `Condition` blocks could guard actions without receiving `When` from a trigger. Reading a canvas did not make execution order or gating visually self-evident.
3. **Ambiguous `When` label on root-canvas `If / Else`:** `If / Else` (`conditional`) used the label `When` for its boolean test predicate port (`when`), colliding conceptually with the causality `When` (`gate`) port once `If / Else` passes execution causality through.

This record governs [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) (`FR-AUTO-267`, amending `FR-AUTO-257` and `FR-AUTO-263`) and amends [DR-0076](0076-visual-automation-flow-canvas.md), [DR-0077](0077-graph-first-automation-flow.md), [DR-0078](0078-automation-dag-and-shared-functions.md), and [DR-0087](0087-hero-map-canvas-and-pure-replace-only-lists.md).

## Decision

1. **Every root-canvas operation block passes `When` (`gate`) → `Then` (`then`) through (`FR-AUTO-267`).**
   - On the root canvas (in both `rules` and `formula` modes), every `Transform` block (including `Plugin Query`, `Math`, `Date / Time`, `Text Transform`, `Filter Rows`, `Column Aggregate`, `Get List Item`, `Unpack` / `Compose` / `Update Object` / `Compose List`, `If / Else`, and `Expression`) and every `Map List` block exposes `When` (`id: 'gate'`, `side: 'in'`, `kind: 'bool'`) as its topmost left port and `Then` (`id: 'then'`, `side: 'out'`, `kind: 'bool'`) as its topmost right port, matching `Set Value`, `Add to List`, and `Plugin Call`.
   - The **only** root-canvas exceptions are pure data-source blocks: `Value` (`value_source` — page references, clock values, typed constants, Clear `()`, inline records, and `Text Template`).
   - Inside expanded `Map List` scopes (`parentLoopId` set), inner blocks remain pure data-flow (no `When`/`Then` causality ports) so list mapping stays purely functional per DR-0087.
   - On a root-canvas `If / Else` (`conditional`) card, its boolean test predicate port (`id: 'when'`, preserving wire compatibility) is labeled `Condition`, strictly separate from its topmost causality `When` (`gate`) input and `Then` (`then`) output; predicate wires targeting `conditional:when` are never traversed as control-flow causality edges.

2. **Strict root-canvas causality for compilation, reachability, and diagnostics.**
   - Remove implicit data-wire execution propagation (`findPluginQueryFlowTargets` and `pluginQueryDataFlowTargets`). Control flow follows explicit `bool` causality wires (`When` / `Then` / `Match` / `Not match` / `Logic Gate`) exclusively.
   - `flowDagCompiler` traverses root-canvas `transform` and `map_list` blocks transparently along `When` → `Then` (including in `formula` mode), handles condition-combining `AND` / `OR` / `NOT` gates whose incoming `Condition` nodes receive `When` from a common upstream causal anchor as single compound guards (rather than duplicating branches), and inlines single-call-site helper functions produced by pure-transform diamond convergence so linear or diamond pure-transform pipelines compile without spurious `fn branch_N()` helpers.
   - `graphProblems` strictly enforces causality on every active root-canvas non-value block (`condition`, `logic_gate`, `transform`, `map_list`, `set`, `append`, `call`):
     - Flags any active root-canvas causal block that does not reach a `Trigger` (or `Formula Inputs`) along causality wires (`When` port highlighted).
     - Flags any active root-canvas causal block that consumes data from an upstream root-canvas operation (`transform`, `map_list`, `call`) which does not causally precede it via `Then` →* `When` (`live: true`), highlighting the offending causality gap.

3. **Seamless authoring, auto-layout, and backward-compatible migration.**
   - `droppableStepsForPort` and `insertableStepsBetween` offer root-canvas transforms, `Map List`, and `Plugin Query` on `bool` causality wires (`When` → `Then`), and creating or splicing a root-canvas causal block from a causal producer's data output preserves/links `Then` → `When` causality automatically where valid.
   - `computeTidyPositions` treats causality-wired root-canvas transforms and `Map List` blocks as part of the main control-flow spine rather than forcing them below trigger rows, keeping pure `Value` leaves tucked immediately before their first use.
   - `hydrateFlowGraph`, `deserializeFlowGraph`, and seeded gallery demo automations (`web/src/lib/app/workspace/demoWorkspace/automations.ts`) wire explicit `When` → `Then` causality through every root-canvas condition, logic gate, transform, `Map List`, `Plugin Query`, and action while leaving already-causal graphs and unconnected draft nodes untouched across save/reload.

## Consequences

- **Positive** — Every automation flow on the root canvas has one unambiguous, readable yellow causality spine from `Trigger` (or `Formula Inputs`) through every condition, plugin query, transform, `Map List`, and action; `Plugin Query` is no longer a causal dead end.
- **Positive** — Removing implicit data-edge execution (`findPluginQueryFlowTargets`) eliminates hidden control-flow rules that disagreed with the visual arrows.
- **Positive** — Stored persistence schema (`StoredFlowGraph` `v: 1`) requires zero wire-format changes because `bool` edges with `fromPortId: 'then'` and `toPortId: 'gate'` already conform to `crates/planrs-automation/src/model/flow.rs`.
- **Negative** — Root-canvas transform and `Map List` cards are 1 port row (`28px`) taller to accommodate `When` / `Then` at Row 0, and existing flows authored without explicit `When` → `Then` on root transforms rely on one-time load migration in `deserializeFlowGraph` / `hydrateFlowGraph`.
- **Invariants** — `Value` blocks never expose `When`/`Then`; `Map List` interiors stay pure data-flow; `conditional:when` predicate edges never trigger control-flow traversal; `StoredFlowGraph` round-trip remains lossless for valid causal graphs and unconnected draft blocks.

## Alternatives considered

- **Add `Then` only to `Plugin Query` while keeping pure transforms outside causality** — Rejected by the user because leaving pure transforms outside the `When` chain still prevented reliably tracing where execution flows across a full automation graph.
- **Keep `When` → `Then` optional on pure transforms** — Rejected by the user in favor of strict root-canvas causality so every active non-value block visibly participates in flow order.
- **Thread `When` → `Then` inside `Map List` interiors as well** — Rejected by the user to keep `Map List` sub-canvases compact and purely functional (`list.map(|item| …)`).

## Code anchors

- `web/src/lib/models/automations/flowTypes.ts`, `flowTypeResolver.ts`, `flowCatalog.ts` (`isCausalOperationNode`, `hasWhenGatePort`, `hasThenPort`, `isControlFlowEdge`, `nodeHasUpstreamFlowRoot`, `canReachControlFlow`)
- `web/src/lib/models/automations/flowGeometry.ts`, `flowAutoLayout.ts` (`computeNodePorts`, `computeTidyPositions`)
- `web/src/lib/models/automations/flowDagCompiler.ts`, `flowDiagnostics.ts` (`compileFlowWithMap`, `graphProblems`, `errorScopeForProblem`)
- `web/src/lib/models/automations/flowGraphMutations.ts`, `flowGraphWireDrop.ts`, `flowGraphInsertion.ts` (`addNode`, `canConnectPorts`, `droppableStepsForPort`, `createNodeFromWireDrop`, `insertableStepsBetween`, `insertStepOnEdge`)
- `web/src/lib/models/automations/flowSerialization.ts`, `flowLegacyHydrator.ts` (legacy causality migration & lossless round-trip)
- `web/src/lib/components/app/automations/flow/` (`FlowCanvas.svelte`, `FlowInspector.svelte`, `TransformConditionalForm.svelte`, `TransformPluginForm.svelte`, `flowCanvasGestures.ts`, `flowGraphActions.ts`)
- `web/src/lib/app/workspace/demoWorkspace/automations.ts` (`seedGalleryAutomations`)
