# Canvas Block Specification

Status: implemented (2026-12-01)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the canvas block of a page: a white sheet on which a writer places
shapes and text freely. What an object is, where its values are stored, how a
value is read from another document, the drawing and selection controls, the
full-screen view, and the pointers of other people. How a block is placed,
moved, and removed among the other blocks of a page stays in
[`PageSections.spec.md`](../page/PageSections.spec.md) (`FR-SECTION`).

Implemented by: `CanvasBlock.svelte` (drawing surface and controls),
`CanvasLinkPanel.svelte` (the form that links a property),
`web/src/lib/models/canvas.ts` (values, references, geometry),
`web/src/lib/app/canvas.svelte.ts` (object documents, writes, history),
`web/src/lib/components/app/PageCanvas.svelte` (binding to the open page),
`PageSections.svelte` and `web/src/lib/editor/virtualSections.ts` (the block
in the page), `web/src/lib/collab/awareness.ts` and
`web/src/lib/app/pageDocument.svelte.ts` (pointers), `deepClone.ts` and
`pageClipboard.ts` (copies), and the `.canvas-*` rules in `web/src/app.css`.

Related specs: [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-ACCESS`), [`properties.spec.md`](../../models/properties.spec.md)
(`FR-PROP`) for typed property values,
[`awareness.spec.md`](../../collab/awareness.spec.md) (`FR-PRESENCE`) for
presence, and [`seed.spec.md`](../../../../../src/seed.spec.md) (`FR-SEED-008`)
for the demo canvas. Design:
[DR-0029](../../../../../docs/design/0029-canvas-objects-are-documents.md),
which builds on
[DR-0014](../../../../../docs/design/0014-sectionless-page-blocks.md) and
[DR-0023](../../../../../docs/design/0023-part-ownership.md).

## Context

A table keeps each row in a document of its own and a checklist does the same
with each entry, so a row or an entry can carry properties, be shared, and be
edited by two people without one overwriting the other. A canvas follows the
same rule: the block only lists its objects, and every object is a document
that holds its own position, size, and looks. Because those are ordinary
properties, any of them can instead be a reference to a property of another
document, which is how an existing page appears on a canvas.

The controls follow Excalidraw: a toolbar of tools with letter and number
shortcuts, drag to draw, click and box selection, eight resize handles, a
style panel for the selection, and zoom controls in a corner.

## Actors

- **Writer** — a member with write access to the page; may add, change, and
  remove objects.
- **Reader** — anyone who can read the page but not write it; may look, pan,
  zoom, and select, and changes nothing.

## Definitions

- **Canvas** — a page block of type `canvas`. It stores the ordered list of
  its objects, bottom to top, and its height.
- **Object** — one document listed by a canvas, drawn as a rectangle, a
  diamond, an ellipse, or a text.
- **Canvas property** — one of `shape`, `x`, `y`, `width`, `height`, `text`,
  `fill`, `stroke`, and `stroke_width`, stored as a property of that name in
  the object's document.
- **Linked property** — a canvas property whose stored value is a reference to
  a named property of another document, instead of a value of its own.
- **Part** — an object whose document was made for the canvas: its `parent` is
  the page and its `source` is the canvas block (DR-0023).
- **Canvas coordinates** — the coordinate space objects are placed in,
  independent of how the canvas is scrolled or zoomed.

## Functional requirements

### The block

- **FR-CANVAS-001** When a writer chooses the Canvas command from the block
  menu, the system shall insert an empty canvas block at that place, and the
  page shall render it as an opaque widget with a white background in either
  colour scheme.
- **FR-CANVAS-002** When a canvas has just been inserted, the system shall
  move the keyboard focus into it.
- **FR-CANVAS-003** When a writer drags the bottom edge of a canvas, the
  system shall change the height of the block and remember it for everyone.
- **FR-CANVAS-004** While the viewer is a reader, the system shall offer only
  the hand and selection tools and shall not create, move, resize, restyle,
  edit, link, or remove an object.
- **FR-CANVAS-005** When a canvas has the focus, nothing is selected, and the
  viewer presses Arrow Up or Arrow Down, the system shall move the focus to the
  block above or below.

### Objects are documents

- **FR-CANVAS-010** The system shall draw each listed object, in list order
  from bottom to top, from the canvas properties of its document, and shall use
  the default of a property whose stored value is missing or not usable.
- **FR-CANVAS-011** When a writer changes a canvas property that is a value of
  the object's own, the system shall store the new value in the object's
  document under that property's name.
- **FR-CANVAS-012** While an object's document has not been read, or the
  viewer may not read it, the system shall not draw that object.

### Controls

- **FR-CANVAS-020** The system shall offer the hand, selection, rectangle,
  diamond, ellipse, and text tools in a toolbar at the top of the canvas, and
  shall select a tool when the viewer presses its letter (`H`, `V`, `R`, `D`,
  `O`, `T`) or its number (`1`–`5`, selection first) while the canvas has the
  focus; Escape shall return to the selection tool.
- **FR-CANVAS-021** When the viewer turns the wheel with Ctrl or Meta held, or
  uses the zoom buttons, the system shall zoom between 10% and 400%, keeping
  the point under the pointer (or the centre, for a button) in place; the zoom
  value button shall return to 100%.
- **FR-CANVAS-022** When the viewer drags with the hand tool, with Space held,
  or with the middle button, the system shall scroll the canvas without
  changing any object; where a canvas is scrolled and zoomed to shall be kept
  on the device and never stored in the page.
- **FR-CANVAS-023** When the viewer presses on an object with the selection
  tool, the system shall select the topmost object whose shape contains that
  point, and shall show the selection with a frame and, for a writer, eight
  resize handles.
- **FR-CANVAS-024** When the viewer presses on an object with Shift held, the
  system shall add it to or take it out of the selection; when the viewer drags
  from empty canvas, the system shall select the objects the dragged box wholly
  contains; a press on empty canvas shall clear the selection.
- **FR-CANVAS-025** When a writer drags with a shape tool, the system shall
  create an object of that shape filling the dragged box, with the style last
  chosen in the style panel, select it, and return to the selection tool; a
  click without a drag shall create it at a default size around that point.
- **FR-CANVAS-026** When a writer clicks with the text tool, or double-clicks
  empty canvas with the selection tool, the system shall create a text object
  there and open it for typing; a text object left empty shall be removed.
- **FR-CANVAS-027** When a writer drags a selected object, the system shall
  move every selected object with the pointer and store the new positions once,
  when the drag ends.
- **FR-CANVAS-028** When a writer drags a resize handle, the system shall
  resize the selection from that handle while the opposite edge stays in place,
  scaling several selected objects together, never below the minimum size, and
  keeping the proportions while Shift is held on a corner handle.
- **FR-CANVAS-029** When a writer double-clicks an object, or presses Enter
  with one object selected, the system shall open its text for editing in
  place, and shall store the text when the editor loses focus or the writer
  presses Escape or Ctrl+Enter.
- **FR-CANVAS-035** While a writer has a selection or a shape tool, the system
  shall show a style panel with stroke colour, background colour, and stroke
  width, and shall apply a choice to every selected object.
- **FR-CANVAS-036** When a writer presses an arrow key with a selection, the
  system shall move the selection by 1 unit, or 10 with Shift, and store the
  result once after the keys pause.

### Adding, removing, and ordering

- **FR-CANVAS-030** When an object is created, the system shall create a
  document for it as a part of the canvas, with every canvas property set, and
  shall then add it on top of the canvas's list.
- **FR-CANVAS-031** When a writer presses Delete or Backspace, or uses the
  delete button, the system shall take the selected objects off the canvas.
- **FR-CANVAS-032** When an object is taken off a canvas, the system shall
  move its document to the trash only if that document is a part of that
  canvas.
- **FR-CANVAS-033** When a writer presses Ctrl+D, or uses the duplicate
  button, the system shall add a copy of each selected object as a new part
  with the same property values and links, offset from the original unless its
  position is linked, and select the copies.
- **FR-CANVAS-034** When a writer uses a layer button, the system shall move
  the selected objects to the back, one step back, one step forward, or to the
  front of the canvas's list, keeping their order among themselves.
- **FR-CANVAS-037** When a writer undoes or redoes on the page, the system
  shall undo or redo canvas changes as steps of the page's history: property
  changes, added and removed objects, layer moves, and links. A step recorded
  on one page shall do nothing while another page is open. A change of the
  canvas's height is not a history step.
- **FR-CANVAS-038** When the viewer presses Ctrl+A while a canvas has the
  focus, the system shall select every object of that canvas.

### Copies

- **FR-CANVAS-040** When a page is duplicated, the system shall give the copy
  its own copies of the objects that are parts of its canvases, and shall keep
  any other listed document shared.
- **FR-CANVAS-041** When a selection that wholly covers a canvas is copied and
  pasted, the system shall insert a canvas with its own copies of the parts of
  the copied canvas; a canvas only partly inside a selection shall not be
  copied.

### Values from other documents

- **FR-CANVAS-050** When a writer uses the link control of the text, position,
  size, background, or stroke of the single selected object, the system shall
  open a form to choose a readable
  page and one of its properties.
- **FR-CANVAS-051** When the writer confirms that form, the system shall store
  a reference to the chosen property as the value of that canvas property in
  the object's document.
- **FR-CANVAS-052** While a canvas property is linked, the system shall draw
  the object with the value of the referenced property, following its changes,
  and shall store a change made on the canvas in the referenced property, in
  the type that property already has.
- **FR-CANVAS-053** When a writer unlinks a canvas property, the system shall
  store the value the object was showing as the object's own value.
- **FR-CANVAS-054** When a writer uses "Add an object from a page" and
  confirms a page and property, the system shall create an object in the
  middle of the view whose text is linked to that property.
- **FR-CANVAS-055** While the viewer cannot write the referenced document, the
  referenced document cannot be read, or the referenced property's type cannot
  hold the value, the system shall leave that canvas property unchanged by
  canvas gestures.

### Presence

- **FR-CANVAS-060** While a viewer's pointer is over a canvas, the system
  shall publish its position in canvas coordinates, with the canvas block's
  id, through the page's awareness channel, and shall clear it when the pointer
  leaves.
- **FR-CANVAS-061** While another person's pointer is inside a canvas, the
  system shall draw a pointer with that person's name and colour at that
  position, one per person, and never the viewer's own.

### Full screen

- **FR-CANVAS-070** When the viewer uses the expand control in the top right
  corner, the system shall make the canvas fill the window; the same control
  or Escape (with nothing selected) shall return it to its place in the page.
  While expanded, the wheel shall scroll the canvas; in the page, the wheel
  without Ctrl or Meta shall scroll the page.

## Non-functional requirements

- **NFR-CANVAS-001** A drag, resize, or run of arrow keys shall write each
  changed document once, when the gesture ends, and shall never write a value
  that did not change.

## Out of scope

- Lines, arrows, connectors, free drawing, images, rotation, grouping,
  alignment guides, and snapping.
- Pinch zoom, and moving a whole canvas block by touch-and-hold on the canvas
  (the block's grip still drags it).
- Rich text inside an object; an object's text is plain.
- Showing who has selected which object.
- A canvas as the source of a view block.
- Restricting which documents the link form offers; it lists what the table
  cell link form lists.

## Acceptance criteria

- `FR-CANVAS-001` — `sectionCommands.test.ts` finds the command by an alias;
  `virtualSections.test.ts` keeps the `canvas` kind through the page document;
  running app: `/canvas` inserts the block.
- `FR-CANVAS-002`, `FR-CANVAS-003` — running app: the new canvas has the
  focus; dragging the bottom edge changes the stored height.
- `FR-CANVAS-004` — `CanvasBlock.test.ts` renders a reader's canvas and asserts
  that no gesture or key calls a write handler.
- `FR-CANVAS-005`, `FR-CANVAS-038` — `CanvasBlock.test.ts`.
- `FR-CANVAS-010`, `FR-CANVAS-011` — `canvas.test.ts` resolves and stores
  values; `CanvasBlock.test.ts` asserts order and placement.
- `FR-CANVAS-012` — running app: the gallery canvas draws nothing for an
  object until its document arrives (`canvasObjects` in `canvas.svelte.ts`).
- `FR-CANVAS-020`–`FR-CANVAS-029`, `FR-CANVAS-031`, `FR-CANVAS-033`–
  `FR-CANVAS-036` — `CanvasBlock.test.ts` drives each control;
  `canvas.test.ts` covers hit testing, box selection, resizing, zoom, and
  layer order.
- `FR-CANVAS-030`, `FR-CANVAS-032`, `FR-CANVAS-037` — running app: drawing a
  shape creates a document under the page that survives a reload; deleting it
  and undoing restores it; undo reverts a move, a style, and a link.
- `FR-CANVAS-040` — `deepClone.test.ts`.
- `FR-CANVAS-041` — `pageClipboard.test.ts`.
- `FR-CANVAS-050`, `FR-CANVAS-053`, `FR-CANVAS-054` — `CanvasBlock.test.ts`
  asserts the link, unlink, and add-from-page requests; running app: the form
  lists pages and their properties.
- `FR-CANVAS-051`, `FR-CANVAS-052`, `FR-CANVAS-055` — `canvas.test.ts` covers
  reading through a link, the stored type, and locked properties;
  `CanvasBlock.test.ts` leaves a locked object where it is; running app:
  linking an object's text to a page title shows the title, and editing the
  text on the canvas renames the page.
- `FR-CANVAS-060`, `FR-CANVAS-061` — `awareness.test.ts` groups pointers by
  canvas, one per person; `CanvasBlock.test.ts` reports and draws them;
  running app: a second tab's pointer appears in the first.
- `FR-CANVAS-070` — `CanvasBlock.test.ts`; running app: the expanded canvas
  covers the window.
- `NFR-CANVAS-001` — `CanvasBlock.test.ts` asserts one change request per drag
  and per run of arrow keys.
