# DR-0076: Visual automation flow canvas

Status: accepted (2026-12-07)

## Context

Shape-2 automations ([DR-0071](0071-automation-rules-and-scopes.md),
[DR-0074](0074-automation-expressions-are-documents.md)) store rules as
structured data whose expressions are `<expression v="1">` documents checked
and run identically in Rust WASM and on the server. However, the preview
rules editor (`AutomationRulesEditor.svelte`) exposes raw expression fields
for headers, conditions, list filters, and actions, requiring writers to
remember Rhai syntax (`#Table.#Col.changed`, `schedule("0 9 * * 1-5", …)`,
`.filter(|row| …).#Col.sum()`, `old(…)`, `if … { … } else { … }`).

Members expect an authoring experience closer to **n8n** and
**integration.app**: a visual, left-to-right node-and-wire canvas where
triggers, conditions, column transforms, loops, actions, and plugin calls
are assembled from typed building blocks, data flows visibly between nodes,
and syntactically invalid automations are prevented by construction while
still compiling cleanly to planrs's existing shape-2 `rules` model
([`automations.spec.md`](../../crates/planrs-automation/automations.spec.md),
`FR-AUTO-229`–`FR-AUTO-234`).

## Decision

1. **Replace the preview rules cards editor directly with the Visual Flow
   Canvas (`AutomationFlowEditor.svelte`).** No separate "Rules Cards" view
   toggle is kept; dead `AutomationRulesEditor.svelte` and
   `RuleActions.svelte` code is deleted once replaced. Power users retain a
   per-field **Expression** toggle backed by `ExpressionDocumentField.svelte`
   (ProseMirror + `#`/`@` chips + live Rust WASM diagnostics) and a
   collapsible read-only **Rhai & Diagnostics** drawer (`FR-AUTO-008`).
2. **Left-to-right (n8n-style) pan/zoom canvas + right slide-over inspector
   (integration.app-style data mapping).**
   - The canvas reuses viewport math (`Viewport`, `toCanvasPoint`, `zoomAt`,
     `stepZoom`, `revealViewport`) from `web/src/lib/models/canvas.ts` and
     scheme-aware ink tokens (`--ink-*-stroke`, `--ink-*-fill`, `light-dark()`)
     from `web/src/styles/canvas.css` and `tokens.css`.
   - Six node categories render as color-, icon-, and shape-coded cards:
     **Trigger / Formula Source**, **Condition**, **Data Transform / Column
     Op** (Filter Rows, Column Aggregate, Math, Date), **For-Each Loop**
     (expanded container holding inner body actions), **Write Action** (Set
     Value, Add to List), and **Plugin Call** (DR-0073).
   - Two SVG cubic bezier wire types connect nodes: solid arrowed
     **execution wires** (with inline `+` insertion buttons) and tinted
     dashed **data-flow wires** linking Transform and Plugin Call outputs to
     consuming nodes.
   - Selecting any node opens a right-hand **Node Inspector** pairing an
     **Available Data** typed pill drawer (click-to-insert AND drag-and-drop,
     with type-compatibility highlighting and `ValueTreePicker`) beside the
     node's structured builder form.
3. **Prevent syntax errors by construction.**
   - Trigger builders filter event kinds by value `Parts` (`changed` only for
     scalars; `changed`/`added`/`removed` for lists/dicts; checklist fields;
     Stage 3 table column triggers `#Table.#Col.changed`) and embed
     `ScheduleField.svelte` for schedules.
   - Condition and Filter Rows builders restrict operators strictly by left
     operand `DslType` (`catalog.rs` aligned) and adapt right-hand inputs to
     the expected type.
   - Column Aggregate nodes restrict operations strictly by column/item
     `DslType` (numeric `sum`/`avg`/`min`/`max`/`median`/`percentile`/`count`,
     date `min`/`max`/`count`, text `join`/`unique`/`sort`/`take`, boolean
     `all`/`any`/`count`).
   - Lexical scope (`FR-AUTO-162`–`169`) is enforced in the Data Pill drawer:
     `old`/`added`/`removed`/`edited` outputs appear only when all trigger
     events watch that single value, and `removed(…)` loop bodies lock
     `item.*` write targets read-only.
   - Structural core limits (`MAX_RULES = 16`, `MAX_EVENTS = 8`, no nested
     `ForEach`, Formula assignments-only mode, `FR-AUTO-133` schedule-only
     plugin calls) are enforced by disabling invalid palette choices with
     clear explanations.
   - `Set Value` nodes include a visual **If / Else Value** builder
     (`if … { … } else { … }`) so writers assign conditional values in one
     rule instead of colliding with `FR-AUTO-198` (duplicate target writes
     across rules), plus a visual **Template Pill Input** emitting canonical
     `<template>` XML (`FR-AUTO-216`).
4. **Compile/decompile 1:1 to shape-2 `rules` with inline transforms and
   lossless Rhai fallback (`FR-AUTO-232`).**
   - `flowCompile.ts` compiles the `FlowGraph` IR synchronously into
     canonical `<expression v="1">` XML matching
     `planrs_richtext::expression::write`, inlining Transform node chains
     (e.g., `#Expenses.filter(|row| …).#Amount.sum()`) and serializing
     `StoredAction::Call` (`rulesDraft.ts`).
   - `flowDecompile.ts` parses stored shape-2 `rules` back into visual
     Trigger, Condition, chained Transform, For-Each, Write, and Plugin Call
     nodes; any arbitrary hand-written Rhai that does not match a structured
     pattern hydrates losslessly into `expr` mode (`ExpressionDocumentField`).
5. **Sync optional, bounded manual node coordinates in CRDT `ui`
   (`FR-AUTO-043`, `FR-AUTO-231`).**
   - `StoredRules` (`crates/planrs-automation/src/model.rs`) accepts an
     optional `ui: { nodes: { "<nodeId>": { "x": number, "y": number } } }`
     field with `#[serde(deny_unknown_fields)]`.
   - `read_rules` validates finite coordinates within `[-100_000, 100_000]`,
     non-empty UTF-8 keys up to 128 bytes, and at most 256 node entries
     (rejecting out-of-bounds payloads as `NotUnderstood::Damaged` and
     unknown subfields as `NotUnderstood::Newer`).
   - Check, analysis, listing, and run ignore `ui` completely (`FR-AUTO-043`),
     and page duplication (`rewrite_ids`) preserves `ui` because node IDs are
     structural (`r0:trigger`, `r0:cond:0`, `r0:tx:0`, `r0:act:0`,
     `r0:act:0:body:0`).
   - Deterministic left-to-right auto-layout (`flowLayout.ts`) places any
     node absent from `ui.nodes`; a one-click **Tidy** button clears
     `ui.nodes` and snaps the canvas back to auto-layout.
   - Wire version bumped from `3` to `4` in `src/controller/websocket.protocol`
     (regenerated via `make wire` and `UPDATE_WIRE_VECTORS=1`, with
     `web/src/lib/editor/schemaFingerprint.json` recording wire `4` under the
     unchanged editor schema fingerprint) so older clients reload before
     opening documents containing `StoredRules.ui`.
6. **Full keyboard & assistive-technology accessibility (`FR-AUTO-234`).**
   - Every canvas action has a keyboard equivalent (no drag-only controls):
     roving `tabindex` in topological DOM order, keyboard Move Rule / Action
     Up & Down (`FR-AUTO-194`), click-to-insert Data Pills, live WASM
     validation badges per node, `FR-AUTO-033` read-only inspection, and
     `FR-AUTO-035` unsaved draft persistence.
7. **Real-time collaborative flow canvas awareness (`FR-AUTO-235`).**
   - Mirrors Canvas awareness (`FR-CANVAS-060`–`FR-CANVAS-066`) over the
     page's ephemeral Yjs awareness channel using `flowPointer`,
     `flowSelection`, and `flowView` keyed by `automation` ID, with strict
     validation (finite bounded coordinates `[-100_000, 100_000]`, bounded
     zoom `[0.05, 8]`, non-empty ≤128-byte keys free of ASCII control
     characters, capped selection `MAX_FLOW_SELECTION = 64`), per-member
     deduplication (`awarenessMemberKey`), 50 ms trailing-edge throttling,
     and automation-scoped cleanup on leave/close/switch.
   - Renders remote pointers, multi-collaborator node selection rings, a
     presence strip in the flow top bar, and Follow / Jump-to-view (which
     unfollows automatically on manual pan, zoom, Fit, Tidy, or teammate
     departure), working identically for read-only viewers (`FR-AUTO-033`)
     without mutating CRDT state.

## Consequences

- **Positive** — Non-technical members build multi-step automations, column
  triggers, filtered table aggregations, templates, loops, and plugin calls
  without memorizing Rhai syntax; existing shape-2 automations open and
  round-trip losslessly; dragged canvas layouts sync cleanly across devices
  without affecting check or run semantics.
- **Negative** — Adding an optional `ui` field on `StoredRules` raises the
  WebSocket wire version to `4` so older clients reload rather than treating
  `ui` as `NotUnderstood::Newer` (`FR-AUTO-208`); structural decompilation
  must stay aligned with expression grammar additions.
- **Invariants** — `ui` never influences analysis, check, listing, or run
  (`FR-AUTO-043`, `FR-AUTO-231`); every compiled expression is valid
  canonical `<expression v="1">` XML (`FR-AUTO-206`, `FR-AUTO-232`);
  arbitrary Rhai never loses data on load/save (`FR-AUTO-232`); every canvas
  interaction remains keyboard-accessible (`FR-AUTO-234`).
- **Follow-up** — Reconcile wire version if DR-0060 Stage 3 also bumps
  `websocket.protocol` on rebase; exercise the completed flow canvas in a
  running app against Stage 3 native tables and column aggregations.

## Alternatives considered

- **Client-only `localStorage` layout without CRDT `ui`** — Zero Rust
  changes, but collaborators and multi-device users would not share manual
  canvas organization. Confirmed by the user to persist bounded `ui` in CRDT.
- **Separate Rules Cards toggle alongside the Flow Canvas** — Doubles UI
  maintenance surface and confuses users about which editor is primary.
  Confirmed by the user to replace `AutomationRulesEditor` directly while
  keeping per-field Expression mode and the collapsible Rhai drawer.
- **Storing a brand-new graph format instead of shape-2 `rules`** — Would
  duplicate checking, execution, CRDT conflict analysis, and server
  scheduling. Compiling to shape-2 `rules` reuses 100% of the verified Rust
  runtime and WASM checker.

## Code anchors

- `crates/planrs-automation/src/model.rs` — `FlowUi`, `NodePosition`,
  `UI_FIELD`, `MAX_UI_NODES`, `MAX_UI_NODE_KEY_BYTES`, `MIN_UI_COORD`,
  `MAX_UI_COORD`, `StoredRules::ui`, `validate_ui`.
- `crates/planrs-automation/src/lib.rs` —
  `rules_ui_layout_is_bounded_and_ignored_by_check_and_run` (`FR-AUTO-043`,
  `FR-AUTO-231`) and `rules_call_action_checks_plugin_command_and_binds_answer`
  (`FR-AUTO-131`–`133`, `FR-AUTO-021`).
- `src/controller/websocket.protocol`, `src/controller/ws_messages.rs`,
  `web/src/lib/api/wire.ts`, `web/src/lib/api/wire.vectors.json`,
  `web/src/lib/editor/schemaFingerprint.json`, and
  `web/src/lib/editor/schemaFingerprint.test.ts` — wire version `4` bump for
  `StoredRules.ui` with unchanged editor schema fingerprint.
- `web/src/lib/models/rulesDraft.ts` — `FlowUi`, `NodePosition`,
  `sanitizeFlowUi`, `RuleActionDraft` `call` support.
- `web/src/lib/models/flowGraph.ts` — flow graph IR, type-filtered operator
  & aggregation catalogs, pure mutations, scope-aware `availableDataPills`,
  `graphProblems` completeness checks, problem mapping.
- `web/src/lib/models/flowLayout.ts` — deterministic left-to-right DAG
  layout, loop container sizing, SVG cubic bezier paths.
- `web/src/lib/models/flowCompile.ts` & `web/src/lib/models/flowDecompile.ts`
  — canonical `<expression v="1">` compiler & structural decompiler with
  lossless Rhai fallback.
- `web/src/lib/models/flowGraph.test.ts` &
  `web/src/lib/models/flowRoundTrip.test.ts` — pure model, layout, scope,
  and real Rust WASM round-trip tests.
- `web/src/lib/collab/awareness.ts`, `web/src/lib/app/pageDocument.svelte.ts`,
  `web/src/lib/app/presence.svelte.ts`, `web/src/lib/collab/awareness.test.ts`,
  and `web/src/lib/app/presence.svelte.test.ts` — ephemeral flow canvas
  awareness (`flowPointer`, `flowSelection`, `flowView`, validation,
  deduplication, 50 ms throttling, and lifecycle cleanup; `FR-AUTO-235`).
- `web/src/lib/components/automations/flow/` &
  `web/src/styles/automation-flow.css` — Svelte 5 visual flow canvas, node
  cards, wires, palette, and slide-over Data Mapping Inspector
  (`AutomationFlowEditor.svelte`, `FlowCanvas.svelte`, `FlowNodeCard.svelte`,
  `FlowLoopContainer.svelte`, `FlowEdgeSvg.svelte`, `FlowNodePalette.svelte`,
  `FlowInspector.svelte`, `DataPillDrawer.svelte`, `SlotValueField.svelte`,
  `TemplatePillInput.svelte`, `TriggerNodeForm.svelte`,
  `ConditionNodeForm.svelte`, `TransformNodeForm.svelte`,
  `ActionNodeForm.svelte`, `FlowIcon.svelte`).
- `web/src/lib/components/automations/flow/FlowCanvas.test.ts`,
  `AutomationFlowEditor.test.ts`,
  `AutomationFlowEditor.usability.test.ts` (30 end-to-end adversarial
  real-WASM usability & flow awareness scenarios), and `AutomationsPage.test.ts` — UI,
  keyboard, read-only, drag `ui` persistence, and integration evidence.
