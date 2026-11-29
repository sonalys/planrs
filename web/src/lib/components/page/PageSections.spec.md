# Page Sections Specification

Status: implemented (2026-11-29)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: how a page renders its sections, the single rich-text root that owns the
authored text flow, and the drag preview that follows the pointer while a writer
arranges sections. Section content editing, slash commands, and the per-kind
editors (checklist, table, view) are out of scope here and stay in their own
specs.

Implemented by: `PageSections.svelte`, the page section drag handlers in
`App.svelte`, the preview helper in `web/src/lib/drag/dragImage.ts`, the shared
overlay in `web/src/lib/drag/dragPreview.ts`, and the page root in
`RichTextEditor.svelte` with `web/src/lib/editor/virtualSections.ts`.

Related specs: [`touchDrag.spec.md`](../../drag/touchDrag.spec.md) (`FR-DRAG`)
for the shared touch path, [`TableBlock.spec.md`](../table/TableBlock.spec.md)
(`FR-TABLE`) for row drags, [`ChecklistBlock.spec.md`](ChecklistBlock.spec.md)
(`FR-CHECK`) for checklist editing and cross-section selection, and
[`RichTextEditor.spec.md`](../editor/RichTextEditor.spec.md) (`FR-EDITOR`) for
the editor-side section nodes. Design: DR-0013.

## Actors

- **Writer** — a member with write access to the page; may arrange sections and
  edit their content.
- **Reader** — a member without write access; sees the same section order and
  opaque widgets with disabled controls.

## Definitions

- **Page root** — the single ProseMirror document that renders the page's
  authored flow in the opt-in prototype.
- **Opaque section** — a checklist, table, or view section. The page root stores
  only its identity and kind; the section keeps its own content, editors,
  collaboration, and access checks.
- **Arrangement mode** — the section reorder UI; it renders each section as its
  own block with arrange controls.
- **Section drag** — a drag that starts from a page section's arrange grip.
- **Drag preview** — the rendered surface of the dragged section shown under
  the pointer.

## Functional requirements

### Drag preview

- **FR-SECTION-001** When a writer starts dragging a page section from its
  arrange grip, the system shall show a preview of that section that follows the
  pointer for the duration of the drag.

### Page root

- **FR-SECTION-002** When the page-root prototype renders outside arrangement
  mode, the system shall render its sections inside one rich-text root in page
  order.
- **FR-SECTION-003** When a section is a checklist, table, or view, the system
  shall render it as an opaque widget whose content stays in that section; the
  page document shall not store or mirror that content, and the widget shall
  stay outside the page editor's own editing and keyboard handling.
- **FR-SECTION-004** When a pointer selects text across the boundary between
  page text and an opaque section's own editor, the system shall keep one
  browser selection that covers both sides, in either direction.
- **FR-SECTION-005** When arrangement mode is active, the system shall render
  every section as its own block outside the page root so the arrangement
  controls keep working independently of the editor.
- **FR-SECTION-006** When a cut spans page text and an opaque section's editor
  in the prototype, the system shall copy the selected plain text without
  deleting either section's content.
- **FR-SECTION-007** When a copy spans an opaque section boundary in the
  prototype, the system shall copy the selected widget and page text with their
  visible references intact.

## Out of scope

- Where a dropped section lands and how the drop slots are rendered.
- Section content editing, slash commands, and the per-kind section editors.
- Making checklist labels or table cells part of the page document; DR-0013
  keeps them as opaque widgets.

## Acceptance criteria

- `FR-SECTION-001` — `dragImage.test.ts` covers the preview helper with a
  section element and the pointer anchor; `beginPageSectionDrag` in
  `App.svelte` resolves the dragged section by `data-page-section` and passes
  it to the helper; `dragPreview.test.ts` and `touchDrag.test.ts` cover the
  floating preview, its anchor, and its clipping for tall sections.
- `FR-SECTION-002` — `PageSections.flow.browser.test.ts` asserts that text,
  headings, and a checklist render in one `[data-flow-editor]` in page order.
- `FR-SECTION-003` — `PageSections.flow.browser.test.ts` asserts the checklist
  widget sits behind a non-editable frame and that updating a label in the
  widget leaves the page editor document untouched.
- `FR-SECTION-004` — `PageSections.selection.browser.test.ts` selects from a
  text section into checklist labels and back out to a later text section.
- `FR-SECTION-005` — `PageSections.flow.browser.test.ts` turns arrangement mode
  on and asserts the page root is gone and each block renders its own editor.
- `FR-SECTION-006` — `PageSections.selection.browser.test.ts` cuts a range
  across the boundary and asserts the clipboard gets the text without deletion.
- `FR-SECTION-007` — `PageSections.selection.browser.test.ts` copies a range
  across a widget and verifies that its reference target stays in the HTML.
