# DR-0078: DAG-Native Automation Control Flow & Acyclic Shared-Branch Functions

Status: accepted (2026-12-08)

## Context

Under [DR-0071](0071-automation-rules-and-scopes.md), [DR-0074](0074-automation-expressions-are-documents.md), and [DR-0077](0077-graph-first-automation-flow.md), every visual flow graph compiled down to a flat list of shape-2 `Rule` entries (`{ on?, if, then }`). That flat representation created three structural mismatches with the visual flow graph:

1. **Forked paths from one trigger split into multiple `on` blocks.** Following two yellow flow-control branches out of the same `Trigger` (for example `Trigger -> Condition A -> Set #X` and `Trigger -> Condition B -> Set #Y`, or `Trigger -> Condition (Match) -> Set #X` and `(Not match) -> Set #Y`) forced the compiler to emit separate `Rule` entries that duplicated the same `on` header and flattened nested `Condition` trees into repeated conjunctions.
2. **Converging branches with differing trigger sets could not be reused cleanly.** When two triggers `T1` and `T2` each reached a shared downstream branch `B` through different paths or guards (so `B` did not share all of its triggers with every sibling branch), the flat rule list had to duplicate `B`'s actions under multiple rules. Duplicating `Set` actions across rules then collided under `FR-AUTO-198` ("two rules write the same value") even though the author drew a single `Set` block in the graph, and duplicating `Append` actions risked appending twice when both paths fired in the same update.
3. **Generated Rhai did not mirror the visual graph.** Authors expect triggers to be entry points (`on … { … }`) whose body follows the yellow flow-control wires directly (`if … { … } else { … }`), with shared sub-branches extracted into named non-recursive helper functions (`fn branch_1() { … }`) called from each entry point.

This record governs [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) (`FR-AUTO-240`–`FR-AUTO-243`) and amends [DR-0071](0071-automation-rules-and-scopes.md), [DR-0074](0074-automation-expressions-are-documents.md), and [DR-0077](0077-graph-first-automation-flow.md).

## Decision

We extend shape-2 stored automations (`StoredRules`) and the flow compiler (`flowCompile.ts`) to represent DAG-native control flow directly while preserving bounded termination (`NFR-AUTO-002`) and full backward compatibility with existing shape-2 rules:

1. **Structured `If` action inside rule bodies (`FR-AUTO-240`).**
   - `RuleAction` / `StoredAction` gains `If { condition: Expression, then: Vec<RuleAction>, else_then: Vec<RuleAction> }` (JSON: `{ "kind": "if", "condition": "<expression v=\"1\">…</expression>", "then": [...], "else": [...] }`, with `"else"` omitted when empty).
   - Every trigger entry point on the flow canvas compiles into **one** `Rule` (`on … { … }`) whose body walks the outgoing yellow flow-control (`bool`) wires directly: `Condition` nodes compile to `If` statements (`Match` -> `then`, `Not match` -> `else`), sequential `Then` wires emit actions in order, and forked branches from the same trigger stay inside that single `on` block.
   - `If` is valid inside triggered rules and helper functions (and inside `ForEach` bodies), bounded by a strict nesting depth cap (`MAX_ACTION_DEPTH = 16`). Formulas (`on: None`) continue to allow top-level `Set` assignments only (`FR-AUTO-181`).

2. **Acyclic helper functions (`RuleFunction` + `RuleAction::Invoke`, `FR-AUTO-241`).**
   - `StoredRules` gains an optional `#[serde(default)] functions: Vec<StoredFunction>` field where each function is `{ name: String, then: Vec<StoredAction> }` (omitted from serialized JSON when empty).
   - `RuleAction` / `StoredAction` gains `Invoke { function: String }` (JSON: `{ "kind": "invoke", "function": "branch_1" }`).
   - Function names must be unique valid ASCII identifiers (`^[A-Za-z_][A-Za-z0-9_]{0,63}$`, not reserved keywords), bounded to at most `MAX_FUNCTIONS = 16` functions per automation.
   - **No recursion and no cycles.** Static DFS over the call graph (`function -> Invoke(target)`) refuses direct self-recursion, indirect/mutual cycles, unknown function names, and total expanded action counts above `MAX_EXPANDED_ACTIONS = 256` (preventing exponential DAG blowup). `Invoke` is not allowed inside `ForEach` (functions close over page values only, never loop-local item variables) and not allowed in formulas.

3. **Run-once-per-snapshot execution & refined `FR-AUTO-198` (`FR-AUTO-242`).**
   - Within a single automation run on one snapshot (`run_in`), each `RuleFunction` executes **at most once** per run (tracked by function name in the run context). When two paths in a diamond (`Trigger -> Cond A -> fn1()` and `Trigger -> Cond B -> fn1()`) or two triggers firing in the same update both invoke `fn1()`, `fn1()` runs once on that snapshot so `Set` writes never conflict with themselves and `Append` actions never duplicate items.
   - `FR-AUTO-198` (same-target write conflict) evaluates conflicts across **distinct** write sites:
     - Two mutually exclusive branches of the same `If` (`then` vs `else`) may write the same target without conflict.
     - Multiple `Invoke` call sites referencing the **same** `RuleFunction` count as one write site (never conflicting with each other), while two distinct `Set` actions in separate rules or non-exclusive sibling paths writing the same target remain refused.
   - Static trigger-scope checking (`FR-AUTO-242`) derives each function's effective scope as the intersection of all rules that transitively invoke it:
     - `old`/`added`/`removed`/`edited` are allowed inside a function only when every calling rule watches that exact same single value.
     - If any calling rule is a schedule, the function obeys `FR-AUTO-042` (own-page values only).
     - If any calling rule is a value-change trigger, the function obeys `FR-AUTO-133` (no plugin queries/commands).

4. **Graph-derived compilation & readable Rhai listing (`FR-AUTO-243`).**
   - `flowCompile.ts` treats each Trigger (or set of triggers sharing an identical exclusive root) as an entry point and traverses the yellow flow-control (`bool`) DAG directly.
   - Any downstream control-flow node reached from multiple control-flow parents whose upstream trigger sets differ — or any multi-step/action convergence node reached by multiple paths — is emitted once into `functions[]` as `fn branch_N() { … }` and called via `Invoke` from each incoming path.
   - `listing_with` (`crates/planrs-automation/src/listing.rs`) prints `fn <name>() { … }` definitions first in topological dependency order, followed by `on <header> { … }` blocks with indented `if … { … } else { … }` statements and `<name>();` calls.
   - `rewrite_ids` (`FR-AUTO-129`) rewrites page, block, row, and column UUIDs recursively inside `functions[]` and `RuleAction::If` (`condition`, `then`, `else_then`).

## Consequences

- **Positive** — Generated Rhai matches the flow canvas 1:1: one `on` block per trigger entry point, nested `if`/`else` along yellow lines, and clean reusable `fn` helpers for shared branches without duplicated actions.
- **Positive** — Partial trigger sharing (`T1 -> Cond A -> SharedSet` and `T2 -> Cond B -> SharedSet`) and diamond convergences (`T1 -> Cond A -> SharedAppend` and `T1 -> Cond B -> SharedAppend`) now compile, pass `FR-AUTO-198`, and execute once per snapshot without duplicate writes.
- **Positive** — Existing shape-2 automations without `functions`, `If`, or `Invoke` parse, check, list, and run identically with zero migration required.
- **Negative** — Adds two `RuleAction` variants (`If`, `Invoke`) and an optional `functions` array to shape-2 `StoredRules`; older app builds refuse automations that use these new fields as `Newer` (`FR-AUTO-208`).
- **Invariants** — Strictly acyclic call graph (no recursion, no cycles, bounded depth `<= 16`, bounded functions `<= 16`, bounded expanded actions `<= 256`, `NFR-AUTO-002`); `FR-AUTO-042`, `FR-AUTO-129`, `FR-AUTO-133`, `FR-AUTO-175`, `FR-AUTO-198`, and `FR-AUTO-236` all hold transitively across `If` and `Invoke`.
- **Follow-up** — Legacy shape-2 decompilation (`flowDecompile.ts`) imports `RuleAction::If` into 2-output `Condition` nodes and `functions[]` + `Invoke` into converged canvas subgraphs when `StoredRules.flow` is absent.

## Alternatives considered

- **Flattening all branches into duplicate top-level `Rule` entries** — Previously used; caused duplicate `on schedule(…)` blocks in listings, triggered false `FR-AUTO-198` collisions when two triggers converged on one `Set` block under different guards, and risked double `Append` execution on diamonds.
- **Allowing arbitrary Rhai `fn` definitions inside expression documents** — Violates `FR-AUTO-003` and `NFR-AUTO-002` by permitting unbounded recursion and hiding writes inside untyped scripts; structured `RuleFunction` blocks keep every read, write, plugin call, and watch statically analyzable and strictly acyclic.

## Code anchors

- `crates/planrs-automation/src/model.rs` — `RuleFunction`, `RuleAction::If`, `RuleAction::Invoke`, `StoredRules::functions`, bounds validation, and `rewrite_ids`.
- `crates/planrs-automation/src/rules.rs` — Acyclic call-graph checking, transitive scope/watch/read/write/plugin/cycle analysis, refined `FR-AUTO-198`, and memoized run-once-per-snapshot execution.
- `crates/planrs-automation/src/listing.rs` — Rhai listing for `fn <name>() { … }`, `if … { … } else { … }`, and `<name>();`.
- `web/src/lib/models/rulesDraft.ts`, `web/src/lib/models/flowCompile.ts`, `web/src/lib/models/flowDecompile.ts` — Graph-first DAG traversal compiler, shared-branch function extraction, and legacy import.
- `crates/planrs-automation/src/lib.rs`, `web/src/lib/models/flowRoundTrip.test.ts` — Acceptance tests for `FR-AUTO-240`–`FR-AUTO-243`.
