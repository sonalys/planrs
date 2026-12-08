# DR-0020: Typed boolean checklist checked state

Status: accepted (2026-11-30)

## Context

Checklist rows map their checked state to a property on the referenced page.
That property previously held a bare JSON boolean (`true` or `false`), while
page properties and table columns use the typed value shape
`{ "type": "boolean", "value": true }`. The two shapes diverged when the
`boolean` property type was added, so a checklist mapped to a typed boolean
property read as unchecked.

[`ChecklistBlock.spec.md`](../../web/src/lib/components/checklist/ChecklistBlock.spec.md)
(`FR-CHECK`) and [`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md)
(`FR-PROP`) both describe surfaces over the same document property map.

## Decision

A checklist entry stores and updates its checked state as a typed boolean
property. New checklist pages and properties created from the checklist entry
editor write `{ "type": "boolean", "value": false }`. Toggling a row writes the
same shape, replacing a bare boolean or a different property shape at the mapped
path. Reading remains tolerant: a bare `true`/`false` stored by older data is
still treated as the checked state until the next toggle rewrites it.

## Consequences

- **Positive** — Checklist checked state and boolean properties share one shape,
  so mapping a checklist to a typed boolean property and filtering, rendering,
  or referencing that property works consistently.
- **Negative** — Checklist toggles can rewrite a mapped property that was not
  originally a boolean, destroying its previous value. The checklist editor
  already restricts the checked field to boolean-typed fields, so this only
  affects legacy or manually retyped data.
- **Invariants** — A typed boolean or a legacy bare boolean both read as the
  checked state. Toggling always persists a typed boolean when the mapped path
  is a document property. The checklist section still stores only entry order
  and mapping paths.
- **Follow-up** — Existing checklist data stays readable but is rewritten to
  the typed shape lazily on toggle. A bulk migration is not required.

## Alternatives considered

- **Keep bare booleans and teach boolean property rendering to accept them** —
  rejected because it leaves two persisted shapes for the same semantic value
  and keeps table, property, and checklist rendering separate.
- **Bulk-migrate every checklist page at startup** — rejected because it adds a
  migration step for data that can be read and rewritten lazily.
- **Only create typed booleans for new rows** — rejected because toggling an
  existing row would keep the old bare shape, so the mapping would stay
  inconsistent.

## Code anchors

- `web/src/lib/models/checklist.ts` — checked-state reading and typed boolean
  property helpers.
- `web/src/lib/app/linkedChecklist.svelte.ts`, `web/src/lib/app/checklistEntryEditor.svelte.ts`, `web/src/lib/app/checklistItems.svelte.ts` — checklist page creation, property creation, and the
  toggle write path.
- `web/src/lib/models/checklistView.ts` — linked checklist view rows.
- `web/src/lib/models/checklistView.test.ts`, `checklist.test.ts`,
  `ChecklistBlock.test.ts` — evidence for typed and legacy checked state.
