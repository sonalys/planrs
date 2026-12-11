# DR-0057: A canvas block object keeps its block in the object's document

Status: accepted (2026-12-03); amended by
[DR-0068](0068-values-stored-in-our-own-format.md) package 6a-1b,
[DR-0060](0060-document-schema.md) stage 3, and
[DR-0060](0060-document-schema.md) stage 4 (2026-12-11): every canvas block
object is a block of the page inside the `canvas` block (`checklist` or
`table` for checklist/table block objects, holding their entries or columns
and rows as child blocks; `canvas_object` for image, link, view, list, and
dictionary block objects), storing `block` and all canvas fields in
`map:fields` with zero object documents and page-owned link preview thumbnails
(`FR-CANVAS-181`–`182`, `FR-CANVAS-203`–`205`, `FR-CANVAS-219`–`223`,
`FR-CANVAS-234`–`239`)

## Context

A canvas draws rectangles, diamonds, ellipses, texts, and arrows, each a
document of its own whose properties say where it is and how it looks
(DR-0029). Writers want the page's opaque blocks on a canvas too: images,
link previews, tables, checklists, views of another page's block, and list
and dictionary values (`FR-CANVAS-173`–`FR-CANVAS-190`). Such a block has to
behave as every other object does (arrows, groups, layers, linked
properties, history, presence, copies), and a table or checklist on a canvas
has to be edited in place, as on the page.

Three things had to be decided:

- where a block object's kind and content are kept;
- how the table and checklist modules, which only look at the page's own
  block list, find a table or a checklist held by a canvas object;
- how one object can be both a thing the canvas moves and a block whose own
  controls take presses.

## Decision

- A block object is a canvas object whose `shape` is `block`. Its kind and
  content are one JSON value in its document's `block` property: `{ type,
  <type>: config }`, with the config a page block of that type holds
  (`image`, `link`, `table`, `checklist`, `view`), or `{ type: 'list' }` /
  `{ type: 'dict' }` for a value. The value is replaced whole on each change,
  as a page block is (DR-0014). It is stored raw, not as a typed property
  value, because it is structured content, not a value a member edits in a
  property table.
- A list or dictionary object keeps its value in the object's `text`
  property, as a typed `list` or `dict` value of its own or as a link to a
  property of another document (`FR-CANVAS-052`), so linking, unlinking, and
  the typed editors are the ones every other object uses.
- Everything else about the object (position, size, looks, group, arrows,
  links) is the ordinary canvas properties, so nothing in arrows, selection,
  groups, layers, presence, or history learns about blocks.
- A table or checklist object is a **virtual section**: the app builds, for
  each such object on the open page's canvases, a page block entry whose id
  is the object document's id. Looking up a section by id finds it, and
  saving it writes the object's `block` property instead of the page's
  blocks. The table and checklist modules therefore keep working with
  section ids, and the rows of a canvas table are documents with `parent`
  the page and `source` the object's id: parts of the object, exactly as a
  page table's rows are parts of its block (DR-0023).
- The object is drawn as a frame: a top bar that is the handle (the canvas's
  own gestures: select, move, menu, title) and the block's content below it,
  edge to edge. The canvas still hit-tests by geometry; the content alone
  takes pointer events and keyboard focus, and the canvas ignores presses
  and keys that start inside it (`FR-CANVAS-176`, `FR-CANVAS-189`).
- An image's blob is referred to by the page, as an image block's is
  (DR-0042); a link object's preview thumbnail by the object's document.
- The server and the WASM core are unchanged: the `block` property is one
  more property value, and an object is one more document.

## Consequences

- **Positive** — block objects reuse the object model whole: arrows,
  groups, layers, links, presence, copies, and undo need no block-specific
  path.
- **Positive** — the table and checklist modules gain one lookup rule
  instead of a second implementation; a canvas table edits as a page table
  does.
- **Negative** — a block object's content is last-writer-wins as one value:
  two people changing a canvas table's columns at the same time keep one of
  the two changes (row values are row documents and merge, as on the page).
- **Negative** — a block on a canvas is not a page block: the page's table
  of contents, page-wide text selection, caret moves, and views of a block
  (`FR-SECTION-077`) do not see it.
- **Negative** — content is drawn inside the canvas's scaled world, so
  popups a block opens must be placed against the scaled content.
- **Invariants** — a block object's content is only in its own document,
  never in the canvas block or the page's blocks; a virtual section's id is
  its object's document id; a document is trashed or copied with a block
  object only when it is a part of it (`FR-CANVAS-186`, `FR-CANVAS-187`);
  nothing inside a block object changes while the viewer cannot write the
  page (`FR-CANVAS-188`).
- **Follow-up** — a nested CRDT for a canvas table's columns if concurrent
  column edits prove a problem; a canvas as a block object.

## Alternatives considered

- **Keep the block in the page's blocks, marked as placed on a canvas** —
  every table and checklist module would have worked unchanged, but the
  page's flow editor, caret moves, clipboard, table of contents, and views
  walk the block list in order and would each have to skip such blocks.
  Rejected as the wider and riskier change.
- **One property per block setting** (for example `image_blob`,
  `table_columns`) — rejected: the block configs are nested values that
  change together, and splitting them would need a mapping kept in step
  with every page block type.
- **Block objects only as views of a page's block** — no new storage, but a
  table or checklist added on the canvas would have nowhere to live, and the
  canvas could not be the place it is edited. Rejected by the product
  decision to edit in place; views remain one of the kinds.

## Code anchors

- `web/src/lib/models/canvasBlock.ts` — the `block` value, its kinds, sizes,
  and the embed context.
- `web/src/lib/models/canvas.ts` — the `block` shape and its outline.
- `web/src/lib/app/canvas.svelte.ts` — creating block objects, storing
  `block`, typed values, copies, and removal with parts.
- `web/src/lib/app/canvasSections.svelte.ts` — the virtual sections of table
  and checklist objects.
- `web/src/lib/components/canvas/CanvasBlock.svelte` — the frame, the top
  bar, and routing presses and keys.
- `web/src/lib/components/canvas/embeds/` — each kind's content.
- `web/src/lib/models/canvasBlock.test.ts`,
  `web/src/lib/components/canvas/CanvasBlock.test.ts` — evidence.
