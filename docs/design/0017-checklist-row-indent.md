# DR-0017 Checklist row indentation

Status: accepted (2026-11-29)

## Context

A checklist section value is a flat array of reference annotations, one per
entry. The CRDT rejects nested arrays and objects in section values, so a
parent/child tree cannot be stored directly. Users still expect a native task
list to nest rows with Tab/Shift+Tab, and the same item document can appear in
more than one checklist (a page's own list and a live view of it).

## Decision

- Store an optional small integer `indent` on each checklist reference
  annotation. The array stays ordered and flat; `indent` is the row's visual
  depth, where 0 is top level.
- Treat indentation as an arrangement of that checklist, not a property of the
  referenced item document. The same item may be top level in one checklist and
  nested in another.
- Normalize every write so a row is at most one level deeper than the row
  before it and no deeper than `MAX_CHECKLIST_INDENT` (3). Invalid pasted or
  concurrent data is clamped instead of rejected.
- Indenting or outdenting a row shifts its contiguous indented descendants.
  Moving a row moves the same subtree and clamps the subtree root to the
  destination's preceding row.
- Persist the field through the existing reference-annotation validator. An
  annotation may now carry `indent` alongside `$ref` and its optional
  `properties` mapping; `indent` is rejected with `section`/`sections`/
  `property`.

## Consequences

- **Positive** — the existing array/CRDT contract stays intact and one code
  path serves local checklists, linked views, and block views.
- **Positive** — copy/cut can preserve nesting by carrying the row depth.
- **Negative** — storage must normalize depths on every insert, paste, and
  move; two clients can propose different depths and the last write wins for
  that annotation.
- **Invariant** — no row is deeper than its predecessor plus one. A subtree
  move never leaves a child under an unrelated row.
- **Follow-up** — the one-root page migration (DR-0015) still owns true nested
  `<ul>` structure; this record covers the flat reference-backed checklist
  block used until that lands.

## Alternatives

- Nested arrays of annotations — rejected: section values are arrays of
  scalars/reference annotations, not nested objects or arrays.
- A `parent` property on the item document — rejected: nesting belongs to the
  checklist arrangement, not the shared item, and would require cross-document
  writes for a local reorder.
- A separate checklist tree object — rejected: it duplicates the ordered array
  and makes per-row concurrent edits harder.

## Code anchors

- `web/src/lib/models/checklistIndent.ts` — depth helpers and subtree moves.
- `web/src/lib/models/types.ts` — reference annotation shape.
- `src/crdt.rs` — server/WASM annotation validation.
- `web/src/lib/components/page/ChecklistBlock.svelte` — Tab/Shift+Tab and
  `data-indent` row rendering.
- `web/src/lib/app/checklistReorder.svelte.ts`, `web/src/lib/app/pageHistory.ts` — persists indents and page-history undo/redo.
