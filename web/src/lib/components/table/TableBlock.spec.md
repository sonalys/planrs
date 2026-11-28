# Table Block Specification

Status: implemented (2026-11-28)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: dragging and reordering rows in a local table block, including the row
drag preview and the drop feedback. Column reordering, cell editing, and linked
views are adjacent behavior that this first version does not specify yet.

Implemented by: `TableBlock.svelte`, `LocalTableView.svelte`, and the table row
drag handlers in `App.svelte`. `PropertyValueDisplay.svelte` supplies the cell
links that participate in the drag.

Related specs: [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-COLLAB`) and
[DR-0002](../../../../../docs/design/README.md) for the CRDT document model.

## Context

A local table renders `page_sections` rows as table rows. A writer can reorder
them by dragging the row itself or the row handle in the gutter. Cells can show
a linked page as a reference link, or show a URL. Those anchors must not replace
the row as the browser's native drag source, otherwise the preview and the drop
feedback follow the link instead of the row.

A page may contain more than one local table. Row keys are document ids, so the
same row key can legitimately appear in more than one table; drag feedback
therefore has to be scoped to the table where the drag started.

## Actors

- **Writer** — a member with write access to the page; may drag and reorder
  rows.
- **Reader** — a member without write access; sees the table but cannot start a
  row drag.

## Definitions

- **Row drag** — a native HTML5 drag whose source is the table row and whose
  payload is marked as an internal move.
- **Drop placeholder** — the empty row rendered before or after a target row to
  show where the dragged row will land.

## Functional requirements

### Row drag

- **FR-TABLE-001** When a writer starts dragging a table row, including from a
  cell that renders a reference or URL link, the system shall use the row as the
  drag source so the drag preview is the row rather than the link.
- **FR-TABLE-002** While a row is dragged, the system shall show drag and drop
  feedback only in the table that contains the dragged row and only while the
  pointer is vertically inside that table; dropping outside it shall leave the
  row order unchanged.

### Scope

- **FR-TABLE-003** A reader shall not be able to start a row drag or reorder
  rows.

## Out of scope

- Column reordering, column headers, and cell editing.
- Cell value rendering, typed properties, and link resolution.
- Linked view tables, which are read-only projections of another table.

## Acceptance criteria

- `FR-TABLE-001` — `PropertyValueDisplay.test.ts` covers reference and URL
  links opting out of the native drag source so the enclosing row keeps the
  drag.
- `FR-TABLE-002` — `PageSections.test.ts` renders two tables with the same row
  keys and proves only the drag owner renders the placeholder and the dragging
  row, while `TableBlock.test.ts` covers drop forwarding and no-op drops.
- `FR-TABLE-003` — `TableBlock.test.ts` covers the read-only table having no
  drag sources or drop handlers.
