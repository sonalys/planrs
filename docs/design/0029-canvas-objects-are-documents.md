# DR-0029: A canvas object is a document; a canvas property may be a reference

Status: superseded (2026-12-11) by
[DR-0060](0060-document-schema.md) stage 4 (canvas objects are blocks of the
page inside the `canvas` block, with their properties in `map:fields` and zero
object documents; linked properties referencing external page documents, view
state locality, and awareness pointers remain; the list kept in the block was
previously superseded by DR-0031)

## Context

The canvas block (`FR-CANVAS`) places shapes and text freely on a sheet. Three
things had to be decided about how it is stored:

- where an object's position, size, and looks live;
- how a page that already exists can appear on a canvas, with some of its
  properties driving what is drawn;
- what is shared between people looking at the same canvas.

A page body is an array of opaque block values, and replacing a block is
last-writer-wins for the whole value (DR-0014). Tables and checklists avoid
that for their content by keeping each row and entry in a document of its own
(DR-0002, DR-0023).

## Decision

- A canvas block stores `{ objects: [{ $ref }], height }`. The list is the
  stacking order, bottom to top. Nothing about an object is in the block.
- Every object is a document. One made for a canvas is a **part** of it:
  `parent` is the page and `source` is the canvas block id, exactly as a table
  row names its table (DR-0023). Removing an object trashes its document only
  when it is such a part.
- What is drawn comes from nine properties of that document, stored as typed
  property values (`FR-PROP`): `shape`, `x`, `y`, `width`, `height`, `text`,
  `fill`, `stroke`, `stroke_width`. They are ordinary properties, visible and
  editable wherever properties are.
- Any of those properties may hold, instead of a value, a reference with a
  property name: `{ type: 'reference', value: { $ref, property } }`. The canvas
  then reads that property of the referenced document and writes changes back
  to it, in the type it already has. This is how an existing document is used
  on a canvas: an object points one or more of its properties at it.
- The canvas reads object documents and referenced documents through the
  subscriptions the page's tables already use (`tableDocValues`), so access
  checks, redaction, and live updates are the same.
- Scroll position, zoom, the active tool, the selection, and whether the
  canvas fills the window are per device and are never stored.
- A pointer inside a canvas is published in the page's awareness state as
  `pointer: { block, x, y }` in canvas coordinates. It is relayed and never
  persisted, like the rest of awareness (DR-0004, DR-0021).
- The server and the WASM core are unchanged: a `canvas` block is one more
  opaque block value, and an object is one more document.

## Consequences

- **Positive** — two people moving different objects never overwrite each
  other, because each write is a property of a different document; only the
  object list is last-writer-wins.
- **Positive** — linking needs no mapping table: the mapping is the object's
  own properties, so an object carries it when it is copied, and a link is
  visible as a reference property.
- **Positive** — page duplication and block paste treat objects exactly as
  they treat table rows, by `parent` and `source`.
- **Negative** — a canvas with many objects holds one subscription per object
  and per referenced document, and creating an object is a document creation.
  A drawing with thousands of elements is not what this is for.
- **Negative** — the nine names are meaningful on any document a canvas
  lists. A document shown as an object on two canvases shares its position
  between them unless the positions are linked to different properties.
- **Negative** — a concurrent add and remove on the same canvas can lose one
  of the two list changes; the object document is not lost and can be found in
  the trash or under the page.
- **Invariants** — an object's values are never copied into the block
  (`FR-CANVAS-010`, `FR-CANVAS-011`); a document is trashed with its object
  only when it is a part of that canvas (`FR-CANVAS-032`); a property the
  viewer cannot write is never written through a link (`FR-CANVAS-055`); the
  view state is never stored (`FR-CANVAS-022`).
- **Follow-up** — pasting a canvas reuses the table-row clone path; a plan
  type of its own would be clearer once a third block kind owns parts. The
  object list could become a nested CRDT array if concurrent list edits prove
  to be a problem.

## Alternatives considered

- **Objects stored in the block value** — one write, no extra documents.
  Rejected: every move would replace the whole block, so two people could not
  draw at once, and an object could not be a document with properties or be
  linked to one.
- **A mapping stored in the canvas block** (`object → property → source`) —
  rejected: the block would again hold per-object data, and the mapping would
  have to be rewritten on every copy.
- **Positions of linked objects kept per canvas** — rejected by the product
  decision that an object keeps its coordinates within itself; a canvas-local
  position is still possible by linking nothing.
- **A canvas bitmap or a third-party drawing document** — rejected: opaque to
  properties, references, access checks, and the existing collaboration path.

## Code anchors

- `web/src/lib/models/types.ts` — `CanvasSectionConfig`.
- `web/src/lib/models/canvas.ts` — canvas properties, `canvasLink`,
  `resolveCanvasObject`, `linkedStoredValue`.
- `web/src/lib/app/canvas.svelte.ts` — object documents, write-through,
  history, links.
- `web/src/lib/app/tableData.svelte.ts` — `syncTableData` subscribes the
  documents a canvas reads.
- `web/src/lib/collab/awareness.ts` — `POINTER_FIELD`.
- `web/src/lib/models/deepClone.ts`, `web/src/lib/editor/pageClipboard.ts` —
  copies.
- `web/src/lib/models/canvas.test.ts`,
  `web/src/lib/components/canvas/CanvasBlock.test.ts`,
  `web/src/lib/models/deepClone.test.ts` — evidence.
