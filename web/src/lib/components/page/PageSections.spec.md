# Page Sections Specification

Status: implemented (2026-11-28)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the drag preview that follows the pointer while a writer arranges page
sections. Where a dropped section lands and how drop slots render are out of
scope, as are section content editing, flow grouping, and slash commands
(remaining gap under `FR-EDITOR`).

Implemented by: `PageSections.svelte`, the page section drag handlers in
`App.svelte`, the preview helper in `web/src/lib/drag/dragImage.ts`, and the
touch overlay in `web/src/lib/drag/touchPreview.ts`.

Related specs: [`touchDrag.spec.md`](../../drag/touchDrag.spec.md) (`FR-DRAG`)
for the shared touch path and
[`TableBlock.spec.md`](../table/TableBlock.spec.md) (`FR-TABLE`) for row drags.

## Actors

- **Writer** — a member with write access to the page; may arrange sections.

## Definitions

- **Section drag** — a drag that starts from a page section's arrange grip.
- **Drag preview** — the rendered surface of the dragged section shown under
  the pointer.

## Functional requirements

### Drag preview

- **FR-SECTION-001** When a writer starts dragging a page section from its
  arrange grip, the system shall show a preview of that section that follows
  the pointer for the duration of the drag.

## Out of scope

- Where the section lands and how the drop slots are rendered.
- Section content editing, slash commands, and flow grouping.

## Acceptance criteria

- `FR-SECTION-001` — `dragImage.test.ts` covers the native preview helper with
  a section element and the pointer anchor; `beginPageSectionDrag` in
  `App.svelte` resolves the dragged section by `data-page-section` and passes
  it to the helper; `touchPreview.test.ts` and `touchDrag.test.ts` cover the
  floating preview that replaces the native image on touch.
