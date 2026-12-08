# DR-0079: In-Place Input Updates & Whole-Checklist `Set` Replacement

Status: accepted (2026-12-08)

## Context

Two restrictions prevented authors from expressing common, acyclic "transform an input and write it back" automations — such as *"modify all entries in a checklist and check them all"* or *"trim `#Status` whenever `#Status` changes"*:

1. **`FR-AUTO-063` / `FR-AUTO-175` refused single-rule self-modification even though `FR-AUTO-013` prevents re-triggering.** Previously, `analysis::conflicts()` rejected any automation whose trigger overlapped any write made by the automation itself (`"watches '…', which this automation writes: it would run itself"`). Yet `FR-AUTO-013` and `FR-AUTO-014` already guarantee that an automation's writes run inside the triggering CRDT update, are forgotten by local change tracking (`self.forget_tracked()`), and **never** trigger any automation (including itself). A single triggered rule watching `#X` and writing back to `#X` therefore runs once per user edit and cannot loop or recurse.
2. **`Set` (`Set Value`) could not target an own-page checklist block.** Under `FR-AUTO-238`, `Append` (`Add to List`) could append one `{ checked, label }` entry to an own-page checklist, while updating all entries required a `For Each` loop (`for item in #Checklist { item.checked = true; }`). Authors using transform blocks (`#Checklist` -> `Update Object (checked: true)` -> `Set Value (#Checklist)`) could not write a transformed `[]{ checked: boolean, label: text }` list back to `#Checklist`.

This record governs [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) (`FR-AUTO-248`, amending `FR-AUTO-063`, `FR-AUTO-175`, and `FR-AUTO-238`) and amends [DR-0062](0062-document-automations.md), [DR-0066](0066-automations-read-the-pages-own-blocks.md), [DR-0071](0071-automation-rules-and-scopes.md), and [DR-0077](0077-graph-first-automation-flow.md).

## Decision

1. **Allow same-rule in-place input modification while keeping all loop and recursion bans intact (`FR-AUTO-248`).**
   - A single triggered rule (or legacy single-rule automation) may modify and write back to a value its own header watches (for example, `on #Status.changed { #Status = #Status.trim(); }`, `on #Checklist.changed { #Checklist = #Checklist.map(|e| (e + #{ checked: true })); }`, or `on #Checklist.changed { for item in #Checklist { item.checked = true; } }`). Under `FR-AUTO-013`, it executes once per user change on the triggering snapshot and never re-triggers itself.
   - True cycles, chains, and recursion remain strictly refused:
     - **Cross-rule watch/write overlap inside one automation:** in a shape-2 automation with multiple rules, if rule `i`'s header watches a location overlapping any write made by a *different* rule `j != i` (directly or via an invoked helper function), `conflicts()` refuses it on rule `i`'s header (`"watches '…', which rule <j+1> writes: one rule would run another"`).
     - **Cross-automation conflicts (`FR-AUTO-064`):** an enabled automation watching what another enabled automation writes (or vice versa) remains refused.
     - **Function recursion (`FR-AUTO-241`):** direct and indirect helper function call cycles remain statically refused.
     - **Flow-graph cycles (`FR-AUTO-237`):** directed cycles in visual flow edges remain refused by `canConnectPorts` and `checkFlow`.
     - **Formula cross-assignment reads (`FR-AUTO-182`):** unchanged.

2. **Support whole-checklist `Set` replacement on own-page checklists (`FR-AUTO-248`).**
   - `RuleAction::Set` targeting an own-page checklist (`Handle::is_checklist_in_page()`) typechecks the value expression against the checklist's list type `[]{ checked: boolean, label: text }` (also accepting `[]` and `()` to clear all entries, while refusing plain scalars, wrong record fields/types, and views of another page's checklist).
   - Analysis records writes on all entry field locations (`list_locations(None)`) plus checklist membership (`members_location()`), so `FR-AUTO-064`, `FR-AUTO-198`, and cross-rule conflict checks accurately cover both entry fields and membership.
   - Execution validates every item with `validate_checklist_entry`, caps the replacement list at `MAX_MEMBERS` (1,000, `FR-AUTO-092`), and emits a `Write` with `replace_checklist: true` (JSON-compatible default `false`, omitted when false) carrying the normalized `{ label, checked }` array.
   - `CrdtDocument::write_automation_properties` applies `replace_checklist` atomically in a guarded transaction (shared by both local WASM execution and server scheduled execution):
     - Existing shown `entry` blocks inside the checklist at indices `0..min(existing, new)` are updated **in place** (preserving block IDs, `indent`, and display order), writing `checked` and `label` only when changed.
     - Entries at indices `existing..new` are appended as new `entry` blocks (`indent: 0`) inside the checklist.
     - Surplus existing entries at indices `new..existing` are removed via `remove_in`.
   - On the visual flow canvas (`flowCatalog.ts`, `flowGraph.ts`), `valueRefToRuleTarget` accepts own-page checklists for `set`, allowing `#Checklist` to be wired simultaneously into a transform (such as `Update Object` with `checked: true`) and into `Set Value.Target` without any graph cycle.

## Consequences

- **Positive** — Authors can directly express in-place normalization (`#Status = #Status.trim()`) and whole-checklist batch updates (`#Checklist -> Update Object (checked: true) -> Set #Checklist` or `For Each #Checklist -> item.checked = true`) without artificial workarounds or dummy trigger properties.
- **Positive** — Existing checklist entry block IDs and indents survive in-place whole-checklist updates, avoiding unnecessary CRDT churn when only `checked` flags change.
- **Positive** — Zero risk of infinite loops or recursion: `FR-AUTO-013` guarantees single execution per user write, while cross-rule, cross-automation, function-recursion, and flow-graph cycle checks remain enforced.
- **Negative** — Adds an optional boolean field `replace_checklist` to `planrs_automation::Write` (omitted when `false`); internal CRDT/server callers in the same workspace handle it directly.
- **Invariants** — An automation's own write still triggers no automation (`FR-AUTO-013`); replacement checklist length never exceeds `MAX_MEMBERS` (1,000); views of another page's checklist remain read-only; cross-rule, cross-automation, helper-function, and flow-graph cycles remain refused.
- **Follow-up** — None required; both local WASM and server scheduled runs share `CrdtDocument::write_automation_properties`.

## Alternatives considered

- **Keep banning self-watching rules and require a separate trigger property** — Forces users to add synthetic "Run check-all" boolean properties even when they want a change to the checklist or property itself to normalize or complete it, directly contradicting `FR-AUTO-013`'s non-retriggering guarantee.
- **Always delete and recreate all checklist entries on `Set #Checklist`** — Churns every block ID, drops entry indentation, and breaks concurrent references or cursor state when only `checked` changed; updating indices `0..min(existing, new)` in place preserves identity and minimizes CRDT operations.

## Code anchors

- `crates/planrs-automation/src/analysis.rs` (`Analysis::rule_writes`, `conflicts`)
- `crates/planrs-automation/src/rules.rs` (`Checking::actions`, `exec_actions`, `check_rules`)
- `crates/planrs-automation/src/run.rs` (`Write::replace_checklist`, `PlannedTarget::ChecklistReplace`, `Combined`, `combine`)
- `src/crdt.rs` (`CrdtDocument::write_automation_properties`, `written_label`)
- `web/src/lib/models/flowCatalog.ts` (`valueRefToRuleTarget`, `isTypeCompatible`)
- `web/src/lib/models/flowGraph.ts` (`canConnectPorts`, `droppableStepsForPort`)
