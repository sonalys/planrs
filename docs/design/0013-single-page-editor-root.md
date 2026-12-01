# DR-0013: One ProseMirror root per page, with opaque section widgets

Status: superseded by DR-0014 (2026-11-29)

The opt-in prototype exercises the editor and widget boundaries without
opening a new collaboration fragment. Live pages retain their existing flow
fragments until there is a migration and mixed-client compatibility plan.
The prototype retains the current section arrangement screen and commands.
Moving a widget can recreate its editor in this prototype, so focus and local
undo state are not guaranteed across section moves.

## Context

Page text and headings already share one ProseMirror document per flow run.
Checklists, tables, and views still render as separate Svelte components with
their own editable roots. Selecting across those roots needs the page-level
selection bridge: an ancestor is made `contenteditable` while the pointer is
down, and copy/cut/paste is reconstructed from DOM ranges. The bridge is the
source of the recurring Firefox selection, focus-ring, drag, and toolbar bugs
because the browser owns a selection that ProseMirror does not.

The product needs one predictable selection model, but the data model must not
move. Section rows, checklist entries, table rows, references, permissions, and
CRDT documents keep their current ownership and authorization rules.

Relevant behavior is specified by `FR-DOC`, `FR-SECTION`, `FR-CHECK`,
`FR-TABLE`, `FR-EDITOR`, and `FR-COLLAB`.

## Decision

- A page renders **one** ProseMirror/Tiptap root for its authored flow. Text and
  heading sections are virtual section nodes with inline ProseMirror content, as
  they are today.
- Checklists, authored tables, live views, links, and other data-backed
  sections are **opaque atom nodes** in that document. The node stores only the
  stable section identity and kind; its NodeView renders the existing Svelte
  component and controls.
- Opaque sections own their content, selection, undo, and collaboration. The
  page document does not mirror their content, does not store it as children,
  and does not subscribe to their CRDT updates. A change that lives inside a
  checklist or a table is invisible to the page document except for the
  section identity and order.
- Section order, insertion, removal, and reordering are page-document
  transactions mapped to the existing `page_sections` commands, so
  authorization stays in the command/access layer.
- NodeViews keep the current access rules: read-only sections render disabled
  controls and every write goes through the same command path as today.
  ProseMirror's global `editable` flag is not used as the authorization gate.
- Text and heading selection is a native ProseMirror selection across the whole
  authored flow. A selection that enters an opaque section remains that
  section's responsibility; this record does not make a checklist label or a
  table cell part of the page document. The existing bridge may remain at those
  opaque boundaries until a later decision makes their text inline.

## Consequences

- **Positive** — one contenteditable root for the authored text flow; native
  selection, copy/cut/paste, formatting toolbar, and undo across text and
  heading sections; section order lives in one document instead of a mix of
  flow runs and DOM order.
- **Positive** — opaque widgets keep their current data, CRDT, and permission
  ownership. There is no mirroring layer and no page-document subscription to
  another section's updates.
- **Negative** — selection from text into a checklist label or a table cell is
  still a boundary between two editables. The bridge remains for that case, so
  this is not a complete removal of cross-editor selection logic.
- **Negative** — the page document and opaque widgets have separate undo
  histories. Undo after a section reorder does not undo a checklist edit, and a
  checklist undo does not undo a page reorder.
- **Negative** — NodeViews must host the existing Svelte components, pass their
  props and callbacks, and clean them up. That is more lifecycle work than the
  current static section markup.
- **Invariants** — an opaque section's HTML and CRDT state never appear as
  children of the page document; the page document never writes an opaque
  section's content; every mutation still goes through the current command and
  access checks.
- **Follow-up** — implement the page root and migrate the flow-run rendering;
  keep `FR-CHECK` selection behavior passing across opaque boundaries; decide
  separately whether checklist labels and authored table cells should become
  inline content (which would move their text ownership).

## Alternatives considered

- **One editor with all content inline, including checklist labels and table
  cells** — gives fully native selection everywhere, but requires the page
  document to own text that today lives on referenced pages and in separate
  CRDT documents. That is a persistence and collaboration migration, not a
  rendering change.
- **Keep one editor per flow run and the page bridge** — the current state.
  Smaller, but keeps the bridge, the per-editor toolbars, and the Firefox
  selection/focus failure modes.
- **Render opaque sections as plain HTML inside a ProseMirror NodeView without a
  component** — loses the existing interactive controls and access-aware
  rendering, and duplicates the checklist/table components.
- **Use one editor per section but coordinate toolbars globally** — still
  leaves selection split across editable roots and cannot make copy/cut/paste
  of a cross-section range a ProseMirror operation.

## Code anchors

- `web/src/lib/components/page/PageSections.svelte` — current section rendering
  and selection bridge; the page root replaces the flow-run roots.
- `web/src/lib/components/editor/RichTextEditor.svelte` — virtual section nodes,
  selection handles, and bubble menu behavior.
- `web/src/lib/editor/virtualSections.ts` — text/heading section serialization
  used by the page root.
- `web/src/lib/models/pageFlow.ts` — existing flow-run grouping retained for
  live pages during the prototype.
- `web/src/lib/app/sectionCommands.svelte.ts`, `web/src/lib/app/access.svelte.ts` — section commands and access checks the page root must
  reuse.
- `web/src/lib/components/page/ChecklistBlock.svelte`,
  `web/src/lib/components/table/TableBlock.svelte` — opaque widget content
  hosted by NodeViews.
- `web/src/lib/components/page/PageSections.flow.browser.test.ts`,
  `web/src/lib/components/page/PageSections.selection.browser.test.ts`,
  `web/src/lib/components/editor/RichTextEditor.flow.browser.test.ts` — current
  flow and cross-section selection evidence.
