# Canvas Block Specification

Status: implemented (2026-12-11)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the canvas block of a page: a sheet on which a writer places shapes,
text, arrows, and block objects (images, links, tables, checklists, views,
lists, and dictionaries) freely. What an object is, where its values are stored, how a
value is read from another document, the drawing and selection controls, the
full-screen view, and the pointers of other people. How a block is placed,
moved, and removed among the other blocks of a page stays in
[`PageSections.spec.md`](../page/PageSections.spec.md) (`FR-SECTION`).

Implemented by: `CanvasBlock.svelte` (drawing surface shell and state
coordination), `canvasGestures.ts` (pointer, touch, pinch, wheel, pan/zoom,
marquee, drag/resize, drop, cached surface bounds, and rAF `flushPointerMove`
coalescing), `canvasKeyboard.ts` (shortcuts, nudge coalescing, paste, and
block-content Escape delegation), `CanvasToolbar.svelte` (tool selector bar),
`CanvasInsertMenu.svelte` (Insert block menu popover),
`CanvasObjectLayer.svelte` (objects, ghosts, drawing preview, selection and
remote selection frames), `CanvasArrowLayer.svelte` (arrow preview, anchor
indicators, and selected-arrow waypoint/end handles),
`CanvasPropertyPopover.svelte` (object actions menu and property/style panel),
`CanvasLinkPanel.svelte` (the form that links a property),
`web/src/lib/models/canvas/canvas.ts` (barrel re-exporting `canvasTypes.ts` for
shapes/inks/styles/defaults, `canvasValues.ts` for linked property resolution
and serialization, and `canvasGeometry.ts` for viewport, rects, anchors, and
structural cached arrow routing),
`web/src/lib/app/canvas/canvas.svelte.ts` (canvas store, page CRDT object
blocks, CRUD/layering, atomic multi-block writes, history, and facade
re-exports),
`web/src/lib/app/canvas/canvasLinks.svelte.ts` (property link editor, linked
text writes, and deleted-link unbinding),
`web/src/lib/app/canvas/canvasViewport.ts` (height field writes, selection
reveal, and device style preferences),
`web/src/lib/app/page/tableData.svelte.ts` (subscriptions for external documents
referenced by linked canvas properties, and optimistic pending writes),
`web/src/lib/components/app/PageCanvas.svelte` (binding to the open page),
`PageSections.svelte` and `web/src/lib/editor/virtualSections.ts` (the block
in the page), `web/src/lib/collab/awareness.ts` and
`web/src/lib/app/page/pageDocument.svelte.ts` (pointers and selections),
`PresenceAvatars.svelte` (avatars in full screen), `deepClone.ts` and
`pageClipboard.ts` (copies), and the `.canvas-*` rules in `web/src/app.css`.
Block objects (DR-0057): `web/src/lib/models/canvas/canvasBlock.ts` (the `block`
value), `web/src/lib/app/canvas/canvasBlocks.ts` (the Insert menu's kinds),
`canvasMediaObjects.ts` (images and links),
`canvasSections.svelte.ts` (table, checklist, and view objects as sections of
their own), `canvasViewObjects.svelte.ts` (the view object's picker and new
lists and dictionaries), and `components/app/canvas/` (each kind's
content).

Related specs: [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-ACCESS`), [`properties.spec.md`](../../models/page/properties.spec.md)
(`FR-PROP`) for typed property values,
[`awareness.spec.md`](../../collab/awareness.spec.md) (`FR-PRESENCE`) for
presence, and [`workspaceSeed.spec.md`](../../app/workspace/workspaceSeed.spec.md) (`FR-SEED-008`)
for the demo canvas. Design:
[DR-0060](../../../../../docs/design/0060-document-schema.md) (stage 4: canvas
objects as page blocks inside the `canvas` block, superseding object documents
in [DR-0029](../../../../../docs/design/0029-canvas-objects-are-documents.md)
and `map:canvas-objects` in
[DR-0031](../../../../../docs/design/0031-canvas-list-entries.md)),
[DR-0030](../../../../../docs/design/0030-canvas-arrows-and-looks.md)
for arrows and looks,
[DR-0034](../../../../../docs/design/0034-canvas-arrow-anchors-and-elbows.md)
for connection points and right-angled arrows,
[DR-0044](../../../../../docs/design/0044-canvas-named-inks.md) for the
named inks,
[DR-0057](../../../../../docs/design/0057-canvas-block-objects.md) for block
objects (amended by DR-0060 stages 3–4), and
[DR-0086](../../../../../docs/design/0086-opaque-block-focus-selection-and-canvas-entry.md)
for distinct focus/selection states and two-level keyboard entry; they build on
[DR-0014](../../../../../docs/design/0014-sectionless-page-blocks.md) and
[DR-0023](../../../../../docs/design/0023-part-ownership.md).

## Context

A canvas stores each object as a block inside the page's `canvas` block
(DR-0060 stage 4), with every object's position, size, style, arrow endpoints,
and block payload stored individually in `map:fields` and stacked bottom to top
in `list:display-order`. Because canvas fields are typed property values, any
linkable property (`text`, `fill`, `stroke`, `text_color`) can hold a reference
to a property of another document so an existing page can drive what is drawn.

The controls follow Excalidraw: a toolbar of tools with letter and number
shortcuts, drag to draw, click and box selection, eight resize handles, a
style panel for the selection, and zoom controls in a corner.

## Actors

- **Writer** — a member with write access to the page; may add, change, and
  remove objects.
- **Reader** — anyone who can read the page but not write it; may look, pan,
  zoom, and select, and changes nothing.

## Definitions

- **Canvas** — a page block of type `canvas`. Its height lives in `map:fields`,
  and its objects are child blocks (`parent = canvasId`) stacked bottom to top
  by `list:display-order` (DR-0060 stage 4).
- **Object** — one child block inside a `canvas` block (`canvas_object`, or
  `checklist`/`table` for checklist/table block objects), drawn as a rectangle,
  a diamond, an ellipse, a text, an arrow, or a block object.
- **Block object** — an object whose `shape` is `block`: an image, a link,
  a table, a checklist, a view of another page's block, a list, or a
  dictionary, kept in its block's `block` field (DR-0057, DR-0060 stage 4) and
  drawn as a frame with a top bar (the handle it is selected and moved by)
  above the block's content.
- **Canvas property** — one of `shape`, `x`, `y`, `width`, `height`, `text`,
  `fill`, `stroke`, `text_color`, `font_size`, `stroke_width`, `stroke_style`,
  `arrow_style`, `corner`, `text_align`, `text_valign`, and `scale`, stored in
  `map:fields` on the object's block.
- **Arrow** — an object that joins two other objects of the same canvas. Its
  block names them by sibling block ID in `start` and `end`, may name the
  connection point it is attached at on each in `start_anchor` and
  `end_anchor`, and keeps the dots its path passes through in `points`.
- **Connection point** — one of eight points on the outline of a shape where
  an arrow end can be attached: the top, right, bottom, and left of the
  outline, and the four points between them (the corners of a rectangle or a
  text, the middles of a diamond's sides, the points of an ellipse halfway
  round). They move and resize with the shape.
- **Property editor** — the panel that shows and changes the properties of
  the selection.
- **Linked property** — a canvas property whose stored value is a reference to
  a named property of another document, instead of a value of its own.
- **Part** — an object whose document was made for the canvas: its `parent` is
  the page and its `source` is the canvas block (DR-0023).
- **Canvas coordinates** — the coordinate space objects are placed in,
  independent of how the canvas is scrolled or zoomed.
- **Sheet** — the surface objects are drawn on: light in the light colour
  scheme and dark in the dark one.
- **Ink** — one of the named colours of the canvas palette. Each ink has a
  stroke colour and a background colour for the light scheme and another pair
  for the dark one; an object stores the ink's name, never a colour. The ink
  named Ink is near-black on the light sheet and near-white on the dark one.

## Functional requirements

### The block

- **FR-CANVAS-001** When a writer chooses the Canvas command from the block
  menu, the system shall insert an empty canvas block at that place, and the
  page shall render it as an opaque widget.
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
- **FR-CANVAS-155** A canvas in its outer block-focused state (`FR-CANVAS-224`)
  shall take part in the page's caret moves as an image block does
  (`FR-IMAGE-029`): when the canvas has outer focus and is not entered,
  ArrowRight shall move the caret to the position after the block
  (`FR-SECTION-010`, shown as in `FR-SECTION-050`), ArrowLeft shall move it to
  the end of the block above (keeping the focus when there is none), and
  ArrowDown on the page's last block shall move it to the position after the
  block (`FR-SECTION-029`). From the position after the block, ArrowLeft and
  ArrowUp shall give the canvas outer focus again (`FR-SECTION-028`), a press
  right of the canvas shall place the caret there (`FR-SECTION-083`), and
  Enter at the position after the block adds a new line below (`FR-SECTION-029`).
  *(Amended by DR-0086: pressing Enter directly on an outer-focused canvas
  enters the canvas per `FR-CANVAS-224` rather than adding a text block below.)*
- **FR-CANVAS-224** (DR-0086) A canvas and a canvas view shall distinguish an
  outer block-focused state from an active entered state:
  - Arriving at the canvas via page arrow navigation, Tab, or exiting via
    `Escape` shall focus the canvas at the outer block level with a crisp outer
    focus outline (`>= 3:1` contrast, `Highlight` under forced colors), distinct
    from the page selection tint (`FR-SECTION-143`).
  - Pressing `Enter` with nothing selected in the outer block-focused state
    (for both writers and readers), pressing or clicking inside the canvas
    surface, using canvas toolbar/zoom/expand controls, or invoking a canvas
    tool or selection shortcut shall enter the canvas (`entered`), rendering a
    distinct active frame/border (with a `Highlight` border/outline fallback
    under forced colors).
  - Moving keyboard focus outside the canvas block shall clear the entered
    state.
- **FR-CANVAS-225** (DR-0086) While a canvas or canvas view is in its entered
  state (or expanded full screen), plain and Shift-modified arrow keys shall
  never escape the canvas to neighboring page blocks or block-edge carets: when
  a writer has one or more objects selected, arrow keys shall nudge the
  selection (`1px`, or `10px` with Shift, `FR-CANVAS-028`); otherwise (no
  object selected, or a reader / canvas view), arrow keys shall pan the canvas
  viewport in the pressed direction (`40px`, or `120px` with Shift) and stop
  any active follow mode (`FR-CANVAS-066`).
- **FR-CANVAS-226** (DR-0086) When the viewer presses `Escape` while inside a
  canvas or canvas view (from the canvas surface or from toolbar, zoom, or
  expand controls, after any inline text/value editor or embedded block-content
  Escape per `FR-CANVAS-189`), the system shall unwind inner states in order:
  open menu or style panel → active gesture → non-select tool → object
  selection → full screen → exit the entered state back to the outer
  block-focused state with focus on the canvas surface so subsequent arrow keys
  navigate the page again.

### Objects are blocks (amended by DR-0060 stage 4)

- **FR-CANVAS-010** *(storage amended by `FR-CANVAS-234`, DR-0060 stage 4)* The
  system shall draw each canvas object block, in `list:display-order` from
  bottom to top, from the canvas fields of its block, and shall use the default
  of a property whose stored value is missing or not usable.
- **FR-CANVAS-011** *(storage amended by `FR-CANVAS-234`, DR-0060 stage 4)* When
  a writer changes a canvas property that is a value of the object's own, the
  system shall store the new value in the object's block field under that
  property's name.
- **FR-CANVAS-012** *(superseded by `FR-CANVAS-234`, DR-0060 stage 4)* While an
  object's document has not been read, or the viewer may not read it, the system
  shall not draw that object. *(Under DR-0060 stage 4, objects are blocks of the
  page read with it, never separate documents.)*

### Controls

- **FR-CANVAS-020** The system shall offer the hand, selection, rectangle,
  diamond, ellipse, arrow, and text tools in a toolbar at the top of the
  canvas, and shall select a tool when the viewer presses its letter (`H`,
  `V`, `R`, `D`, `O`, `A`, `T`) or its number (`1`–`6`, selection first)
  while the canvas has the focus; Escape shall return to the selection tool.
- **FR-CANVAS-169** Each button of the canvas toolbar shall show, small in
  its lower right corner, the key that chooses it: the number of each tool
  that has one, H for the hand, and 7 for "Add an object from a page".
- **FR-CANVAS-170** When a writer presses 7 while the canvas has the focus,
  the system shall do what "Add an object from a page" does.
- **FR-CANVAS-021** When the viewer turns the wheel with Ctrl or Meta held, or
  uses the zoom buttons, the system shall zoom between 10% and 400%, keeping
  the point at the centre of the view in place; the zoom value button shall
  return to 100% the same way.
- **FR-CANVAS-022** When the viewer drags with the hand tool, with Space held,
  or with the middle button, the system shall scroll the canvas without
  changing any object; where a canvas is scrolled and zoomed to shall be kept
  on the device and never stored in the page.
- **FR-CANVAS-151** When the viewer moves two fingers on a canvas, the system
  shall scroll and zoom the view with them: the point of the canvas between
  the fingers shall stay between them, and the zoom shall change in
  proportion to the distance between them, between 10% and 400%.
- **FR-CANVAS-152** When a second finger touches a canvas while a first one
  is pressing, dragging, drawing, or holding on it, the system shall abandon
  what the first finger started without storing anything and put back the
  selection it changed; a finger left on the canvas after the other lifts
  shall start nothing until it lifts too.
- **FR-CANVAS-153** While two fingers are on a canvas, wherever on it they
  landed, the system shall keep the page from scrolling or zooming with them;
  one finger shall still scroll the page over a canvas that is not in use.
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
  scaling several selected objects together, never below the minimum readable
  size (24 canvas units), and keeping the proportions while Shift is held on a
  corner handle.
- **FR-CANVAS-156** When a writer changes an object on a canvas (a move, a
  resize, a style, a text, a dot), the system shall draw the object with its
  new values from that moment until they are stored, and shall not draw it
  with any of its earlier values meanwhile, also when an earlier state of the
  object reaches the canvas before the change is stored.
- **FR-CANVAS-029** When a writer double-clicks an object, or presses Enter
  with one object selected, the system shall open its text for editing in
  place, and shall store the text when the editor loses focus or the writer
  presses Escape or Ctrl+Enter.
- **FR-CANVAS-035** *(amended by `FR-CANVAS-228`–`FR-CANVAS-231`, `FR-CANVAS-246`)* While a writer activates a drawing tool's preset popup (`FR-CANVAS-246`), the system shall show
  a panel with the stroke colour, background colour, stroke width, border,
  corners, arrow bend (for arrows), text colour, text size, and text alignment the next object will get; in the property editor
  the same controls shall apply a choice to every selected object.
- **FR-CANVAS-101** When a writer right-clicks an object, presses and holds it
  on a touch screen without moving, or presses the context-menu key (or
  Shift+F10) with a selection, the system shall open a menu beside that point,
  inside the canvas, offering Properties, Group or Ungroup where they apply,
  Duplicate, the four layer moves, and Delete. A right click on an object that
  is not selected shall select it first; a right click on empty canvas inside
  the frame drawn around the selection, and the keyboard, shall open the menu
  for the selection as it is. Choosing an action, Escape, or a press on the canvas shall close
  the menu and keep the selection.
- **FR-CANVAS-100** *(amended by `FR-CANVAS-230`, `FR-CANVAS-231`, `FR-CANVAS-232`)* When a writer chooses Properties from that menu, the system
  shall open the property editor in its place: a title naming the selection, a
  **Card** tab (stroke, background, width, border, corners, arrow bend, with
  inline colour linking), a **Text** tab (text colour with inline linking, text
  size, horizontal and vertical alignment, and linked text), and, for a single
  object that is not an arrow, a **Position** tab (editable coordinates, size,
  and block scale, without linking). Selecting an object by itself
  shall open no panel, and the editor shall close when the selection is
  removed.

### Groups

- **FR-CANVAS-110** When a writer chooses Group, or presses Ctrl+G, with two
  or more objects selected, the system shall make them one group, stored in
  each object's document; selecting, Shift-selecting, or box-selecting any
  member shall then select every member, so the group is moved, resized,
  restyled, duplicated, and deleted as one. The copies of a duplicated group
  shall form a group of their own.
- **FR-CANVAS-112** When a writer uses a layer move on a group, the system
  shall move every member of the group, keeping the members in their order.
- **FR-CANVAS-111** When a writer chooses Ungroup, or presses Ctrl+Shift+G,
  the system shall take every selected object out of its group.

### Looks

- **FR-CANVAS-080** Withdrawn (2026-12-02): storing the stroke and background
  as colour values chosen with a colour picker gave colours that read on one
  sheet only. Superseded by `FR-CANVAS-144` and `FR-CANVAS-146`. The ID is
  retired and is not reused.
- **FR-CANVAS-142** Withdrawn (2026-12-02): the stroke and background circles
  that opened the colour popup. Superseded by `FR-CANVAS-146`. The ID is
  retired and is not reused.
- **FR-CANVAS-081** When a writer chooses a border, the system shall draw the
  outline of the object, or the line of the arrow, solid, dashed, or dotted.
- **FR-CANVAS-082** When a writer chooses corners, the system shall draw a
  rectangle with rounded or with straight corners.
- **FR-CANVAS-158** The border choices shall also offer None, and when a
  writer chooses None for a rectangle, a diamond, or an ellipse, the system
  shall draw no outline around it and still draw its background and text.
- **FR-CANVAS-159** While the border choices apply only to arrows, they shall
  not offer None.
- **FR-CANVAS-163** When a writer chooses None for a selection that holds
  arrows, the system shall leave the border of those arrows as it was.
- **FR-CANVAS-171** For a selection that holds shapes and arrows, the property
  editor shall show the values of the first selected shape.
- **FR-CANVAS-164** When a writer draws an arrow while the next object's
  border is None, the system shall give the arrow a solid line.
- **FR-CANVAS-165** The system shall draw an arrow whose stored border is None
  with a solid line.
- **FR-CANVAS-160** Each border, corner, and text alignment choice shall show
  a picture of what it does: a solid, a dashed, and a dotted line with visibly
  different marks, a crossed-out circle for None, a rounded and a square
  corner drawn as an outline, and lines of text at the side or edge the
  choice aligns to.
- **FR-CANVAS-083** When a writer chooses a text alignment, the system shall
  place the object's text at the left, centre, or right and at the top,
  middle, or bottom of the object; a shape and a text object shall both start
  centred both ways, and an object that stores no alignment shall be drawn
  centred both ways. (A text object formerly started at the top left.)
- **FR-CANVAS-161** When a writer creates a text object, the system shall give
  it the text alignment chosen in the style panel and place it so that the
  point its text is aligned to is where the writer clicked.
- **FR-CANVAS-162** When a text object's box fits itself to its text after an
  edit, the system shall keep the point its text is aligned to in place, so
  the text does not move; a width or height the writer cannot change shall
  stay as it was.
- **FR-CANVAS-074** When the canvas view changes size, as when it expands to
  full screen, returns to the page, or the page gets wider or narrower, the
  system shall keep the point at the centre of the view at the centre,
  throughout the expand and return animations; while a writer drags the
  bottom edge of the canvas, the top of the view shall stay in place instead.
- **FR-CANVAS-072** Withdrawn (2026-12-02): drawing objects through a filter
  on the dark sheet changed every colour a writer chose. Superseded by
  `FR-CANVAS-143`. The ID is retired and is not reused.
- **FR-CANVAS-143** The sheet and the canvas controls shall follow the colour
  scheme, and the system shall draw each object's stroke, text, and
  background in the colours its inks have in the scheme in use, without
  filtering them.
- **FR-CANVAS-144** The system shall store an object's stroke and its
  background each as the name of an ink — Ink, Grey, Red, Pink, Purple,
  Violet, Indigo, Blue, Cyan, Teal, Green, Lime, Yellow, or Orange — and a
  background may instead be none.
- **FR-CANVAS-145** Until a style is chosen on the device (`FR-CANVAS-167`),
  a new object other than one added from a page (`FR-CANVAS-166`) shall
  start with the Ink stroke and no background, and the
  system shall draw a stored stroke that names no ink as Ink and a stored
  background that names no ink as none. (Every new object formerly started
  this way.)
- **FR-CANVAS-167** The system shall remember on the device the style last
  chosen in the style panel of any canvas (stroke, background, width, border,
  corners, and text alignment), and every canvas shall offer it as the next
  object's style, also after the app is opened again.
- **FR-CANVAS-172** The system shall not store the remembered style in a page
  or send it to other members or devices.
- **FR-CANVAS-146** The style panel shall offer the stroke and the background
  each as a set of swatches, one for every ink and, for the background, one
  for none, each named, drawn in the colour it gives in the scheme in use,
  and marked when it is the current choice; it shall offer no other colour.
- **FR-CANVAS-147** In either scheme, the stroke colour of every ink shall
  contrast at least 3:1 with the sheet, and the Ink stroke at least 4.5:1
  with the background colour of every ink.
- **FR-CANVAS-073** The system shall draw a faint grid behind the objects that
  scrolls and zooms with the canvas.

### Arrows

- **FR-CANVAS-090** The system shall draw an arrow as a line from the outline
  of its first object, through its dots in order, to the outline of its second
  object, with a head at the second, and shall redraw it when either object
  moves or changes size; while either object is not on the canvas the arrow
  shall not be drawn.
- **FR-CANVAS-097** When an end of an arrow is attached to a connection point,
  the system shall draw that end at that point of the object's outline,
  wherever the object is moved or resized; an end attached to an object
  without a point shall be drawn at the middle of whichever side of the object
  gives the best route under `FR-CANVAS-098`: shorter, with fewer turns, and
  clear of both objects.
- **FR-CANVAS-098** *(amended by `FR-CANVAS-228`)* For an elbow arrow, the system shall draw every stretch of the arrow
  horizontally or vertically, turning at right angles only where its ends and
  dots are not in line; the line shall leave and reach each object straight
  out of the side its end is on and, wherever such a path exists, shall
  neither turn back on itself nor cross either of its two objects.
- **FR-CANVAS-091** When a writer drags with the arrow tool from one object to
  another, the system shall create an arrow between them and return to the
  selection tool; a press within reach of a connection point (`FR-CANVAS-099`)
  shall start the arrow at that point. A click, or a drag that does not start
  and end on two different objects, shall create nothing.
- **FR-CANVAS-096** *(amended by `FR-CANVAS-227`)* A selected shape's selection
  frame shall show resize handles only and no arrow connector dots; instead,
  hovering near the outline of an unselected shape with the selection tool shall
  propose a connector dot directly on the shape's border at the nearest
  connection point, and dragging from that dot to another object shall create an
  arrow starting at that connection point.
- **FR-CANVAS-099** *(amended by `FR-CANVAS-244`)* While a writer drags an end of an arrow, new or existing,
  or moves the pointer with the arrow tool, the system shall show the
  connection points of the shape under or nearest the pointer; while an end
  is dragged and the pointer comes within 16 pixels on screen of a
  connection point of a shape other than the one at the arrow's other end,
  the system shall draw the end at that point and attach it there on release.
  Released over such a shape away from its points, the end shall be attached
  to the shape without a point.
- **FR-CANVAS-102** While one arrow is selected by a writer, the system shall
  show a handle on each of its two ends; dragging a handle to another shape,
  or to another point of the same shape, shall attach that end there as one
  step of the page's history, and releasing it anywhere else, or clicking it
  without a drag, shall leave the arrow as it was.
- **FR-CANVAS-092** While one arrow is selected by a writer, the system shall
  show its dots and a faint dot in the middle of each stretch; dragging a dot
  shall move it, dragging a faint dot shall add a dot there, and
  double-clicking a dot shall remove it.
- **FR-CANVAS-148** When a writer right-clicks a dot of the selected arrow, or
  presses and holds it on a touch screen without moving, the system shall open
  the menu of `FR-CANVAS-101` for that arrow with Remove dot as its first
  action, which takes that dot out of the arrow's path as one step of the
  page's history; if the dot is moved or removed, or the selection changes,
  while the menu is open, the system shall withdraw that action.
- **FR-CANVAS-149** While the menu is open for one arrow that has dots, the
  system shall offer Remove all dots, which takes every dot out of its path as
  one step, so the arrow is routed from end to end as one with no dots
  (`FR-CANVAS-098`).
- **FR-CANVAS-150** The system shall move a dot, or add one from a faint dot,
  only once the pointer has moved 3 pixels on screen from where it was
  pressed; a click, a double-click, or a tap that moves less shall neither
  move a dot nor add one.
- **FR-CANVAS-154** The system shall draw the dots, the faint dots, and the
  end handles of the selected arrow in the accent colour at full strength, at
  least 3:1 against the sheet in either scheme and set off from the line under
  them, larger on a touch screen; the one under the pointer shall grow and
  fill to show that it can be pressed.
- **FR-CANVAS-093** When an object is taken off a canvas, the system shall
  take off the arrows that start or end at it in the same step.
- **FR-CANVAS-094** When a selection is duplicated, the system shall copy an
  arrow only if both of its objects are copied with it, and the copy shall
  join the copies.

### Adding, removing, and ordering

- **FR-CANVAS-030** *(storage amended by `FR-CANVAS-234`, DR-0060 stage 4)* When
  an object is created, the system shall add a block for it inside the canvas
  block, with its canvas fields set in `map:fields`, on top of the canvas's
  stacking order in `list:display-order`.
- **FR-CANVAS-031** When a writer presses Delete or Backspace, or uses the
  delete button, the system shall take the selected objects off the canvas.
- **FR-CANVAS-032** *(superseded by `FR-CANVAS-234`, DR-0060 stage 4)* When an
  object is taken off a canvas, the system shall move its document to the trash
  only if that document is a part of that canvas. *(Under DR-0060 stage 4,
  removing an object removes its block tree from the page and trashes no
  documents.)*
- **FR-CANVAS-033** *(storage amended by `FR-CANVAS-234`, DR-0060 stage 4)* When
  a writer presses Ctrl+D, or uses the duplicate button, the system shall add a
  copy of each selected object as a new block inside the canvas with the same
  field values and links, offset from the original unless its position is
  linked, and select the copies.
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

### Several canvases

- **FR-CANVAS-140** A page shall hold any number of canvases. Each shall keep
  its own objects, stacking order, height, view, selection, tools, property
  editor, and full screen, and copying, pasting, duplicating, or removing one
  shall leave the others as they are.
- **FR-CANVAS-141** When a view on another page shows a canvas
  (`FR-SECTION-077`), the system shall draw that canvas's objects in its
  stacking order at its height, a checklist object with the entries the
  viewed page holds for it, a table object with the columns and rows the
  viewed page holds for it, and redraw them when the canvas changes, and
  shall treat every viewer of the view as a reader (`FR-CANVAS-004`): no
  object can be added, moved, resized, restyled, edited, linked, or removed
  through the view, and the canvas's height cannot be changed from it.

### Working at the same time

- **FR-CANVAS-120** When two people change the same canvas at the same time,
  or while one of them is offline, the system shall keep both changes: objects
  each of them added, objects each of them removed, the new places of objects
  each of them restacked, and a new height; a change to one object shall never
  undo a change to another, and both shall end with the same canvas. When both
  change the same property of the same object, or restack the same object, one
  of the two values shall be kept for both.
- **FR-CANVAS-157** When one change of a writer stores several values in the
  same document (for example both coordinates of a moved object), the system
  shall store them in one change to that document, so that nobody, the writer
  included, sees that document with only some of them changed. Values linked
  to another document (`FR-CANVAS-052`) are stored in that document, in one
  change of their own.
- **FR-CANVAS-121** While a canvas property is linked, or an arrow joins two
  objects, the system shall redraw the canvas when the referenced document
  changes, whoever changed it and from wherever, without reloading the page.

### Copies

- **FR-CANVAS-040** When a page is duplicated, the system shall give the copy
  its own copies of the objects that are parts of its canvases, with the
  entries of their checklist objects (`FR-CANVAS-204`) and the columns and
  rows of their table objects (`FR-CANVAS-220`), and shall keep any
  other listed document shared.
- **FR-CANVAS-041** When a selection that wholly covers a canvas is copied and
  pasted, the system shall insert a canvas with its own copies of the parts of
  the copied canvas; a canvas only partly inside a selection shall not be
  copied.

- **FR-CANVAS-095** When a page is duplicated or a canvas is pasted, a copied
  arrow shall join the copies of its objects.

### Values from other documents

- **FR-CANVAS-050** *(amended by `FR-CANVAS-231`, `FR-CANVAS-232`)* When a writer uses the link control of the text, background, stroke, or text colour of the single selected object, the system shall
  open a form to choose a readable
  page and one of its properties.
- **FR-CANVAS-051** When the writer confirms that form, the system shall store
  a reference to the chosen property as the value of that canvas property in
  the object's document.
- **FR-CANVAS-052** While a canvas property is linked, the system shall draw
  the object with the value of the referenced property, following its changes,
  and shall store a change made on the canvas in the referenced property, in
  the type that property already has.
- **FR-CANVAS-130** While an object's text is linked to a property that is not
  plain text, the system shall show the value the way that property's type is
  shown elsewhere in the app, never as stored data: a list as chips, a
  dictionary as keys and values, a reference by its page's title, a user by
  name, a boolean as a checkbox, a colour as a swatch and its value, and a
  number, date, link, or coordinates as text; the object shall be named by
  that reading.
- **FR-CANVAS-131** When a writer double-clicks such an object, or presses
  Enter with it selected, the system shall open that type's editor beside the
  object and store each change in the linked property, in its type, as one
  step of the page's history; Escape or a press on the canvas shall close the
  editor. No editor shall open for a page the viewer cannot write.
- **FR-CANVAS-053** When a writer unlinks a canvas property, the system shall
  store the value the object was showing as the object's own value.
- **FR-CANVAS-054** When a writer uses "Add an object from a page" and
  confirms a page and property, the system shall create an object in the
  middle of the view whose text is linked to that property.
- **FR-CANVAS-166** An object added from a page shall get as its background
  the colour the canvas's objects other than arrows use least as a
  background, counting the inks other than Ink and Grey and taking the first
  in the palette's order when several are used equally little.
- **FR-CANVAS-168** Apart from its background, an object added from a page
  shall start with the next object's style (`FR-CANVAS-167`).
- **FR-CANVAS-055** While the viewer cannot write the referenced document, the
  referenced document cannot be read, or the referenced property's type cannot
  hold the value, the system shall leave that canvas property unchanged by
  canvas gestures.

- **FR-CANVAS-056** When a writer opens a canvas with a property linked to a
  document that has been deleted, the system shall replace the link with the
  value the property last had in that document, as the object's own value; a
  linked document that is merely unreadable shall keep its link.

### Presence

- **FR-CANVAS-060** While a viewer's pointer is over a canvas, the system
  shall publish its position in canvas coordinates, with the canvas block's
  id, through the page's awareness channel, and shall clear it when the pointer
  leaves.
- **FR-CANVAS-061** While another person's pointer is inside a canvas, the
  system shall draw a pointer with that person's name and colour at that
  position, one per person, and never the viewer's own.
- **FR-CANVAS-062** While a viewer has objects of a canvas selected, the
  system shall publish their ids, with the canvas block's id, through the
  page's awareness channel, and shall clear them when the selection is emptied
  or the canvas leaves the page.
- **FR-CANVAS-063** While another person has objects of a canvas selected, the
  system shall draw an outline in that person's colour around each of those
  objects, with the person's name beside the first, one selection per person
  and never the viewer's own; when several people select the same object,
  each of their outlines shall stay visible.
- **FR-CANVAS-064** While a canvas is on the viewer's page, the system shall
  publish the canvas point at the centre of the viewer's view and their zoom,
  with the canvas block's id, through the page's awareness channel, following
  each scroll, zoom, and change of the view's size, and shall clear it when
  the canvas leaves the page.
- **FR-CANVAS-065** When the viewer picks another person's avatar inside a
  canvas while that person's view of the canvas is known, the system shall
  keep the viewer's view centred on the point at the centre of that person's
  view, at their zoom, through each change, and shall show whom it follows
  with a frame and a label in that person's colour.
- **FR-CANVAS-066** When a following viewer scrolls or zooms the canvas
  themselves, picks the followed person's avatar again, or the followed
  person's view of the canvas goes away, the system shall stop following.

### Full screen

- **FR-CANVAS-070** When the viewer uses the expand control in the top right
  corner, the system shall make the canvas fill the window; the same control
  or Escape (with nothing selected, from anywhere inside the expanded canvas)
  shall return it to its place in the page.
  While expanded, the wheel alone shall zoom about the centre of the view; in
  the page, the wheel without Ctrl or Meta shall scroll the page.
- **FR-CANVAS-071** When the canvas expands, the system shall animate it
  growing from its place in the page to the window, and when it returns, back
  into that place; with reduced motion requested the change shall be
  immediate.
- **FR-CANVAS-075** While a canvas fills the window, the system shall show the
  avatars of the other people viewing the page in its top right corner, as the
  page's top bar shows them; picking one follows that person
  (`FR-CANVAS-065`) instead of opening their card.

### Block objects

- **FR-CANVAS-173** While the viewer is a writer, the canvas toolbar shall
  offer an Insert button, chosen also by pressing 8 while the canvas has the
  focus, that opens a menu of Image, Link, Table, Checklist, View, List, and
  Dictionary; choosing one shall add a block object of that kind in the
  middle of the view and select it. Image shall first ask for the image files
  and add nothing when none is chosen.
- **FR-CANVAS-174** *(storage amended by `FR-CANVAS-234`, DR-0060 stage 4)* A
  block object shall be an object block of the canvas like any other
  (`FR-CANVAS-030`, `FR-CANVAS-234`): moved, resized, grouped, restacked,
  styled, linked, duplicated, removed, undone, and shown to other people as the
  other objects are; its kind and content shall be stored in that block's
  `block` field (with `checklist`/`table` children stored inside that block),
  and each change to them shall be one step of the page's history.
- **FR-CANVAS-175** The system shall draw a block object as a frame with a
  top bar showing its kind's icon and its title, and the block's content
  filling the rest of the frame to its edges, with no space at its sides or
  bottom.
- **FR-CANVAS-197** Text in a block object's content (a viewed text block or
  heading, a checklist's entries, a list's or dictionary's entries) shall be
  set in from the frame's edges as page text is, while the content's
  background still fills the frame (`FR-CANVAS-175`); a table, an image, and
  a link card keep their own spacing.
- **FR-CANVAS-198** A link object's card shall size its text and spacing to
  the space the object gives it, smaller in a smaller object and larger in
  a larger one, within a readable range, so that a writer can make the
  object smaller without its text being cut, down to the smallest size.
- **FR-CANVAS-199** A middle click on a canvas shall add no object: the
  selected text some systems paste after it is not a writer's paste
  (`FR-CANVAS-180`), and the middle button pans the canvas
  (`FR-CANVAS-022`).
- **FR-CANVAS-202** The middle button shall only move the view of a canvas:
  a middle press anywhere on it, in a block object's content too, shall pan
  the canvas (`FR-CANVAS-022`), and a middle click there shall open nothing,
  neither a link in a link card or a viewed block in a new tab nor anything a
  block object does with a click. An object's text being edited keeps its
  own middle click.
- **FR-CANVAS-200** When a writer drags a corner handle of a block object,
  the system shall scale the object as a whole, keeping its proportions: its
  top bar and content grow or shrink together and keep their layout, as
  text does on a link card (`FR-CANVAS-198`); dragging a side handle shall
  change the box and lay the content out again at the same scale
  (`FR-CANVAS-177`). The scale shall be stored in the object's document,
  with the box, as one step of the page's history, and kept between 25% and
  400%.
- **FR-CANVAS-201** For one block object, the property editor shall show its
  scale and offer to return it to 100%, keeping the object's top left
  corner where it is.
- **FR-CANVAS-176** A press, drag, Shift-press, right click, double click,
  or touch and hold on a block object's top bar shall act as it does on any
  object (select, move, open the menu, edit the title); a press inside its
  content shall go to the block's own controls and shall neither select,
  move, nor pan, except a middle press, which pans (`FR-CANVAS-202`).
- **FR-CANVAS-177** When a writer resizes a block object from a side, the
  system shall lay its content out again in the new box, and shall not make
  the object smaller than 120 by 72 at its scale (`FR-CANVAS-200`).
- **FR-CANVAS-178** Arrows and connection points shall treat a block
  object's outline as a rectangle's (`FR-CANVAS-090`–`FR-CANVAS-099`).
- **FR-CANVAS-179** An image object shall show its image whole inside the
  content; when a writer pastes image files while the canvas has the focus,
  or drops them on the canvas, the system shall add an image object for each
  at the middle of the view or where they were dropped, uploading them as
  image blocks are uploaded, also offline (`FR-IMAGE`).
- **FR-CANVAS-180** A link object shall show the link's preview card
  (`FR-LINK`); when a writer pastes a lone link while the canvas has the
  focus, the system shall add a link object for it and ask for its preview.
  A link object added from the menu shall ask a writer for the address.
- **FR-CANVAS-181** A table object shall be a table a writer edits in place
  as a table block (`FR-TABLE`), scrolling inside the object when it does not
  fit. Its columns and rows shall be `column` and plain `row` blocks of the
  page inside a `table` block that carries the object's id and lies inside the
  canvas block (created with its initial `Name` string column and one empty
  row when the table object is added, with no separate row documents); the
  object's value holds no legacy `block.table` configuration (`FR-TABLE-106`),
  and a table object stored holding one shows only the `column` and `row`
  blocks inside its `table` block (none at first) (DR-0060 stage 3).
- **FR-CANVAS-182** A checklist object shall be a checklist a writer edits
  in place as a checklist block (`FR-CHECK`), scrolling inside the object
  when it does not fit. Its entries shall be entry blocks of the page inside
  a `checklist` block that carries the object's id and lies inside the
  canvas block, made with the object's first entry; the object's value
  names no list (`FR-CHECK-089`), and an object stored naming one shows the
  entry blocks inside its checklist block, none at first (`FR-CHECK-090`).
- **FR-CANVAS-183** A view object shall show one block of another page, read
  only and following its changes, as a view block does (`FR-SECTION-077`);
  until its block is chosen it shall offer a writer the view's block picker.
- **FR-CANVAS-184** A list or dictionary object shall show its own value as
  a list or dictionary property is shown (chips, or keys and values), and a
  writer shall edit it in place with the list and dictionary editors
  (`FR-PROP-035`–`FR-PROP-047`), each change stored as one step of the
  page's history.
- **FR-CANVAS-185** When "Add an object from a page" links a list or a
  dictionary property, the system shall add a list or dictionary object
  whose value is linked to that property (`FR-CANVAS-052`), shown and edited
  as in `FR-CANVAS-184`, read only when the viewer cannot write that page.
- **FR-CANVAS-186** When a block object is taken off a canvas, the system
  shall remove a checklist object's entries as `FR-CANVAS-203` says and a
  table object's columns and rows as `FR-CANVAS-219` says, creating and
  trashing no table row documents (DR-0060 stage 3).
- **FR-CANVAS-187** When a block object is duplicated, its canvas is copied
  and pasted, or its page is duplicated, the copy shall get its own copies of
  a checklist object's entries (`FR-CANVAS-204`) and of a table object's
  columns and rows (`FR-CANVAS-220`), and shall share the image, the link,
  and the viewed block with the original (DR-0060 stage 3).
- **FR-CANVAS-203** When a writer takes a checklist object off a canvas,
  the system shall remove its checklist block and entries from the page in
  the same step of the page's history, and an undo of that step shall bring
  them back with their labels, checked states, indentation, and order.
  When another person changes the checklist at the same time, the system
  shall keep both changes and drop no entry: an entry another person adds
  while the object is removed shall be shown at the top of the page, on
  both devices, until an undo of the removal brings the checklist back with
  that entry inside it; and a checklist block that reaches the remover only
  after the removal (made with the object's first entry, offline or not yet
  heard) shall stay inside the canvas, which no longer lists the object, so
  no canvas draws it, while the page's automations still read it as a
  checklist of the page.
- **FR-CANVAS-204** When a checklist object is duplicated, its canvas is
  copied and pasted, or its page is duplicated, the copy shall get entries
  of its own, with the original's labels, checked states, indentation, and
  order, and changing an entry of one shall leave the other unchanged.
- **FR-CANVAS-205** When two people add the first entry of one checklist
  object at the same time, the system shall show one checklist holding both
  entries once each device has the other's. When one person removes the
  canvas while another adds the first entry of one of its checklist
  objects, the system shall keep both changes: the checklist, its canvas
  gone, shall be shown as a checklist of the page, at the same place on
  every device.
- **FR-CANVAS-206** *(superseded by `FR-CANVAS-234` and `FR-CANVAS-239`,
  DR-0060 stage 4)* When a canvas lists a checklist object that another
  page owns (an object a pasted canvas shares with the page it came from,
  `FR-CANVAS-041`), the system shall show that page's entries of it, read
  only, and follow their changes, as a view of that checklist does, and
  shall write nothing to this page or that one through it. *(Under DR-0060
  stage 4, every canvas object belongs to the page holding its canvas block;
  pasting a canvas copies its checklist objects and entries into the target
  page, and cross-page canvases are shown read-only through `view` blocks,
  `FR-CANVAS-141`.)*
- **FR-CANVAS-207** When a writer adds the first entry of a checklist
  object whose canvas the page no longer holds (another person removed it
  meanwhile), the system shall refuse the entry, write nothing, and tell
  the writer which entry could not be added (`FR-CHECK-057`), instead of
  dropping it without a word.
- **FR-CANVAS-219** (DR-0060 stage 3) When a writer takes a table object off
  a canvas, the system shall remove its `table` block together with its
  `column` and `row` blocks and their cell fields from the page in the same
  step of the page's history, and an undo of that step shall bring them back
  with their columns, rows, cell values, and order. When another person
  changes the table at the same time, the system shall keep both changes and
  drop no column or row: a column or row another person adds while the object
  is removed shall be preserved until an undo of the removal restores the
  table block with it inside.
- **FR-CANVAS-220** (DR-0060 stage 3) When a table object is duplicated, its
  canvas is copied and pasted, or its page is duplicated, the copy shall get
  its own `table` block keyed to the copied object's id holding copies of the
  original's `column` and `row` blocks with their cell values and order, and
  changing a column, row, or cell of one shall leave the other unchanged.
- **FR-CANVAS-221** *(superseded by `FR-CANVAS-234` and `FR-CANVAS-239`,
  DR-0060 stage 4)* (DR-0060 stage 3) When a canvas lists a table object that
  another page owns (an object a pasted canvas shares with the page it came
  from, `FR-CANVAS-041`), the system shall read that page's `column` and
  `row` blocks for that table read-only, follow their changes live as a view
  of that table does (`FR-SECTION-133`), and write nothing to either page
  through it. *(Under DR-0060 stage 4, every canvas object belongs to the page
  holding its canvas block; pasting a canvas copies its table objects, columns,
  and rows into the target page, and cross-page canvases are shown read-only
  through `view` blocks, `FR-CANVAS-141`.)*
- **FR-CANVAS-222** (DR-0060 stage 3) When a writer edits a table object
  whose canvas the page no longer holds (another person removed the canvas
  meanwhile), the system shall refuse the edit, write nothing, and tell the
  writer instead of dropping the change silently.
- **FR-CANVAS-223** (DR-0060 stage 3) When two people concurrently initialize
  or edit one canvas table object, or one person removes the canvas while
  another edits its table object, the system shall converge to one `table`
  block under the object's id preserving non-conflicting column, row, and
  cell edits (surfacing the `table` block at the top of the page on every
  device if the canvas was concurrently removed).
- **FR-CANVAS-188** While the viewer cannot write the page, or the canvas is
  shown in a view on another page, a block object's content shall change
  nothing: no cell, entry, value, address, or chosen block can be changed
  from it.
- **FR-CANVAS-189** While the keyboard focus is inside a block object's
  content, the canvas's keys shall not act on the canvas; Escape that the
  content does not use shall return the focus to the canvas with that object
  selected.
- **FR-CANVAS-190** The miniature of a canvas in the view's block picker
  shall draw a block object as a frame with a top bar and its kind's name.
- **FR-CANVAS-191** A writer shall rename any block object from its top
  bar, by double clicking the title or choosing Rename from the object's
  menu, and the system shall store the name as one step of the page's
  history; a list or dictionary object shall keep its name apart from its
  value.
- **FR-CANVAS-192** A writer shall change a link object's address from its
  card: an edit action shall show the address field holding the current
  address, and saving a new address shall store it as one step of the page's
  history and ask for its preview, keeping the card layout the writer chose;
  cancelling, or saving the same address, shall change nothing.
- **FR-CANVAS-195** For block objects, the property editor shall offer only
  what changes them: the frame's stroke and background inks, border, width,
  and corners, and no text alignment; for one image object it shall offer
  the image's fit (FR-CANVAS-196), and for one link object the card layout.
  With shapes selected too, text alignment shall apply to the shapes only.
- **FR-CANVAS-196** An image object shall show its image fitted (whole,
  inside the content) unless its writer chose filled (covering the content,
  cropped about its centre); a writer shall choose it from a control on the
  image, as a link object's layout is chosen on its card, or from the
  property editor, and the system shall store the choice as one step of the
  page's history.

### Links to an object

- **FR-CANVAS-193** *(amended by `FR-CANVAS-240`, DR-0097)* While objects of a canvas are selected, one or several
  (a group or any selection), the system shall name them in the address's
  section anchor (`FR-NAV-001`), so the address links to that selection;
  while the selection is empty, the anchor shall name the canvas block.
- **FR-CANVAS-194** *(amended by `FR-CANVAS-241`, DR-0097)* When the app opens a page at an address whose section
  anchor names objects of one of its canvases, the system shall scroll the
  page to that canvas, centre the canvas's view on those objects together
  (zooming out until they fit when they are larger than the view), select
  them, and give the canvas the focus; objects the canvas no longer lists
  shall be left out, and when none is left it shall show and focus the
  canvas as an anchor naming the block does.
- **FR-CANVAS-240** *(amends `FR-CANVAS-193`, DR-0097; amended by DR-0098)* While one or more
  objects of an owned canvas are selected, the system shall encode a single
  selected object's block UUID in the flat page route
  (`#/p/<page-id>/b/<object-id>`); while focus stays inside a canvas-hosted
  checklist entry or table row, the route shall encode that nested block's
  UUID, and while the selection is empty on the canvas surface, the route shall
  encode the owning canvas block UUID (`#/p/<page-id>/b/<canvas-id>`).
- **FR-CANVAS-241** *(amends `FR-CANVAS-194`, DR-0097; amended by DR-0098)* When the app opens or
  navigates to `#/p/<page-id>/b/<block-id>` where `<block-id>` is a canvas object
  block or a nested block inside a canvas-hosted checklist or table (`entry`,
  `row`, or `column`), the system shall resolve the owning canvas and canvas
  object from the page's CRDT, scroll the page to that canvas, move the
  non-maximized canvas viewport to center on that canvas object (using routed
  path bounds for arrows and zooming out until it fits when larger than the
  viewport, never zooming in), and either select and focus the object
  (including its group) for a direct canvas object or scroll inside the embed,
  flash, and focus the nested entry, row, or column without overwriting the
  route's block UUID.
- **FR-CANVAS-242** *(extends `FR-CANVAS-240`, `FR-CANVAS-241`; DR-0098)* Every
  canvas-hosted block embed (`view`, `image`, `link`, `list`, `dict`,
  `checklist`, `table` — including viewed canvas previews, viewed headings, and
  non-interactive content inside `CanvasViewEmbed`) shall provide a focusable
  embed container so clicking or focusing inside it encodes its object block
  UUID in `#/p/<page-id>/b/<object-id>`; clearing canvas selection while focus
  stays inside a canvas block embed shall preserve that embed's block UUID (or
  nested entry/row/column UUID) in the route rather than falling back to the
  outer canvas block UUID; and restoring `#/p/<page-id>/b/<block-id>` for a
  `canvas` block or page-level canvas `view` block shall focus `.canvas-surface`
  rather than a nested embed editor or non-focusable wrapper.

### Usability, responsive layout, and linking ergonomics

- **FR-CANVAS-208** *(amended by `FR-CANVAS-246`)* While the next-object style panel is shown for a drawing
  tool (`FR-CANVAS-035`, `FR-CANVAS-246`), the system shall offer a close control that hides
  the panel without leaving the active drawing tool (and clicking the active
  toolbar button toggles the panel open and closed); when the panel is taller
  than its space, it shall scroll inside itself without cutting off its controls.
- **FR-CANVAS-209** The style panel and property editor shall offer only the
  style controls that apply to the active tool or selection: a text tool or
  text-only selection shall offer stroke colour only (no background, width,
  border, or corners), and an ellipse, diamond, or arrow without a rectangle
  or block object shall offer no corners.
- **FR-CANVAS-210** When a writer opens the property editor (`FR-CANVAS-100`),
  the system shall move keyboard focus into the editor so Escape closes it
  immediately and returns focus to the canvas, and shall place the editor
  below the toolbar and clear of the selected objects where room allows.
- **FR-CANVAS-211** While a canvas property's link form (`FR-CANVAS-050`)
  lists a page's properties, the system shall offer only properties whose type
  is compatible with that canvas property (numbers for position and size, text
  or colour for stroke and background, and any property type for text), and
  when the chosen page has no compatible properties it shall say so and keep
  confirmation disabled; the form, Data tab, and linked-object badge shall
  state that linked properties stay in sync with the page and update it when
  writable.
- **FR-CANVAS-212** *(amended by `FR-CANVAS-245`, DR-0101)* Clicking a linked
  object's link badge shall open the linked page. (The earlier leading-emoji
  stripping clause when editing a linked page title is superseded by
  `FR-CANVAS-245`.)
- **FR-CANVAS-213** When a writer adds an empty link object from the Insert
  menu (`FR-CANVAS-173`, `FR-CANVAS-180`), the system shall move keyboard
  focus into its address field once it is drawn; at narrow frame widths down
  to the smallest block size (`FR-CANVAS-177`), the link address form shall
  stack its field above its actions without clipping.
- **FR-CANVAS-214** When a writer switches tools, starts another gesture, or
  leaves the canvas while a newly drawn object is still being created
  (`FR-CANVAS-026`), the system shall not open its text editor or overwrite
  the active tool or selection once creation finishes.
- **FR-CANVAS-215** When an arrow end is re-attached to a different shape
  (`FR-CANVAS-102`), the system shall clear its manual dots in the same change
  so the arrow routes cleanly between its new ends; releasing an arrow end on
  empty canvas shall show a brief non-blocking hint.
- **FR-CANVAS-216** On narrow or coarse-pointer viewports, the canvas toolbar
  shall stay clear of the expand control and scroll horizontally without
  shrinking its tool buttons below 36 CSS pixels (hiding keyboard shortcut
  badges on coarse pointers), and a canvas opened for the first time whose
  diagram exceeds a narrow viewport width shall zoom out initially to fit its
  diagram below the toolbar.
- **FR-CANVAS-217** While a selection consists of one permanent group
  (`FR-CANVAS-110`), the system shall distinguish its selection frame from an
  ungrouped multi-selection with a Group label and member outlines; a tinted
  block object's top bar shall use full-contrast text, a diamond's text shall
  stay inset from its diagonal edges, an ellipse's diagonal arrow-connector
  dots shall stay clear of its corner resize handles, and the Data tab shall
  keep the linked property name visible when a long page title truncates.
- **FR-CANVAS-218** When a writer adds an object from a page (`FR-CANVAS-054`,
  `FR-CANVAS-170`), the system shall select the newly created object on the
  canvas once it is drawn.
- **FR-CANVAS-227** *(amended by `FR-CANVAS-244`)* When a writer hovers near the outline of an unselected shape
  with the selection tool, the system shall propose an interactive connector dot
  placed directly on the shape's border at the nearest connection point (never
  floating on a selection frame), and dragging from that dot to another shape
  shall create an arrow starting at that connection point; a selected shape's
  selection frame shall display resize handles only.
- **FR-CANVAS-244** *(amends `FR-CANVAS-099`, `FR-CANVAS-227`)* When a non-arrow
  object or any of its connection points is covered by another non-arrow object
  stacked above it in display order, the system shall suppress hover border
  connector dots (`FR-CANVAS-227`) and arrow-tool or arrow-drag connection-point
  dots and snapping (`FR-CANVAS-099`) for the occluded object or point (whether
  or not the covering object is selected or excluded as the arrow's other end),
  while continuing to offer dots on any unoccluded border and connection points
  of that object.
- **FR-CANVAS-228** *(amended by `FR-CANVAS-246`)* Arrows shall support **straight**, **curved**, and **elbow**
  bend styles stored in `arrow_style` (remembered as part of the next-object
  style and editable in the anchored next-arrow style popup opened on a second
  press of the Arrow tool and in the arrow's **Card** tab); pressing numeric
  shortcuts (`1` Straight, `2` Curved, `3` Elbow) while the next-arrow preset
  popup is open shall update `arrow_style` immediately.
- **FR-CANVAS-229** Canvas shapes and text objects shall store an independent
  text colour (`text_color`, defaulting to `ink`, drawn separately from border
  `stroke`) and a text size (`font_size`: `s`, `m`, `l`, `xl`, defaulting to
  `m`), both editable in the **Text** tab and applied to rendered text and
  auto-fitted text boxes.
- **FR-CANVAS-230** The canvas property editor shall name its core tabs
  **Card**, **Text**, and **Position** (omitting **Card** for text-only
  selections/tools, **Text** for arrow-only or block-only selections/tools, and
  **Position** when not editing a single non-arrow object).
- **FR-CANVAS-231** For a single non-arrow object, colour linking (`stroke` and
  `fill` in the **Card** tab, and `text_color` in the **Text** tab) shall appear
  inline alongside each colour picker, and text linking (`text`) shall appear in
  the **Text** tab (or in **Card** for a single list/dictionary block object
  that has no **Text** tab).
- **FR-CANVAS-232** The canvas shall not offer or allow linking object position
  or size (`x`, `y`, `width`, `height`); the **Position** tab shall display
  editable position, dimension, and (for block objects) scale controls without
  property-link actions.
- **FR-CANVAS-233** *(amended by `FR-CANVAS-243`)* While a writer edits a
  canvas (`canWrite` is true and history handlers are provided, omitting
  read-only canvas views), the canvas shall display shared **Undo** and **Redo**
  controls stacked directly above its **Zoom** (`−`, reset percentage, `+`)
  controls, reflecting live page undo/redo availability (`FR-CANVAS-037`) and
  stepping page history when clicked; both controls shall be shared reusable
  components also used in the visual automation flow editor (`FR-AUTO-292`).
- **FR-CANVAS-243** *(amends `FR-CANVAS-233`)* Shared **Undo** and **Redo**
  controls (`HistoryControls`) on a writable canvas shall be omitted from the
  DOM while both undo and redo stacks are empty (`!canUndo && !canRedo`), and
  shall appear stacked directly above **Zoom** whenever at least one undo or
  redo step is available.

### Canvas objects as page blocks (DR-0060 stage 4)

- **FR-CANVAS-234** (DR-0060 stage 4) The system shall store every canvas object
  as a block inside its `canvas` block in the page document (`canvas_object` for
  shapes, text, arrows, and non-container block objects; `checklist` for
  checklist block objects; `table` for table block objects), stacked bottom to
  top by `list:display-order` with all canvas properties held in `map:fields`;
  adding, editing, restacking, duplicating, pasting, or removing canvas objects
  shall create, subscribe to, or trash zero object documents and shall record
  each mutation as an atomic page update and single-step page history entry.
- **FR-CANVAS-235** (DR-0060 stage 4) A `canvas` block shall store its persisted
  height in its `height` field in `map:fields` (defaulting to 420 canvas pixels
  when absent or invalid, clamped to 160..1600); legacy `block.canvas` payloads
  and `map:canvas-objects` overlays stored before stage 4 shall be left unread
  with no migration or read fallback, so a legacy canvas opens empty until
  edited or reseeded.
- **FR-CANVAS-236** (DR-0060 stage 4) A canvas arrow shall store its `start` and
  `end` endpoints as sibling block ID strings inside the same canvas (never as
  external `$ref` document references, so offline prefetching treats no arrow
  endpoint as an external document), and removing an object shall remove any
  attached arrows and nested checklist or table descendant blocks in the same
  atomic page update.
- **FR-CANVAS-237** (DR-0060 stage 4) Canvas link-object preview requests and
  blobs referenced by canvas image and link objects shall register their blob
  references against the page document (never an object block ID), and page
  duplication, canvas paste, and offline blob tracking (`snapshotBlobIds` and
  `pageImageBlobs`) shall include blobs referenced by canvas objects inside
  `snapshot.inside`.
- **FR-CANVAS-238** (DR-0060 stage 4) Canvas subscriptions (`tableData`) shall
  subscribe only to external documents named by linked canvas properties
  (`FR-CANVAS-051`–`056`); edits to own canvas object fields shall apply
  atomically to the page document in one multi-block field update while edits
  to linked properties write through to their external target documents.
- **FR-CANVAS-239** (DR-0060 stage 4) Duplicating a page, copying and pasting a
  canvas block, viewing a canvas in a `view` block (`FR-CANVAS-141`), and
  rendering canvas miniature previews (`FR-CANVAS-190`) shall read, copy, and
  remap canvas objects, arrows, and nested checklist or table blocks directly
  from the page document's blocks without creating or subscribing to canvas
  object documents.
- **FR-CANVAS-245** (DR-0101, amends `FR-CANVAS-212`) When a writer edits a
  canvas object's text that is linked to a page's `title` (`FR-CANVAS-052`),
  the editor shall expose and store the full title string including any leading
  emoji directly without stripping or re-prepending an emoji prefix.
- **FR-CANVAS-246** *(amends `FR-CANVAS-035`, `FR-CANVAS-208`, `FR-CANVAS-228`)*
  Selecting an inactive drawing tool in the canvas toolbar (Rectangle, Ellipse,
  Diamond, Arrow, or Text — by pointer or shortcut) shall activate that tool
  using the last remembered preset without opening the next-object style popup;
  pressing the already-active drawing tool button (or its shortcut) a second
  time while the style popup is closed shall open the style popup anchored
  directly below that active toolbar button (`position-area: block-end` with
  viewport-aware fallbacks and a bounding-rect fallback); pressing the active
  toolbar button again (or clicking the close control, pressing `Escape`, or
  starting a drawing gesture on the canvas) shall close the style popup while
  preserving the active tool and current preset settings.
- **FR-CANVAS-247** When focus leaves the canvas card or the user clicks
  outside the canvas card (excluding portaled overlays owned by the canvas such
  as property link popups), the canvas shall dismiss any open tool preset popup,
  property editor, or context menu without discarding saved preset settings.
- **FR-CANVAS-248** Floating canvas Object Properties popups and context menus
  shall render with themed popover material (`--popover-bg`, `--popover-border`,
  `--popover-backdrop`, `--popover-shadow`) so frosted glass themes blur behind
  them; the Object Properties popup shall escape `.canvas-root` via fixed
  positioning, paint above bottom Zoom/Undo/Fit controls while staying below
  `--z-topbar` when inline (`--z-toolbar` when expanded), grow beyond the canvas
  card height when viewport space allows (up to
  `min(560px, calc(100vh - 96px))`), position smartly to the left, right, or
  above the selection with gentle auto-pan into view on open when needed so both
  the selected object and popup fit cleanly, and automatically dismiss open
  floating menus, property editors, and tool preset popups whenever the user
  manually pans, zooms, or refits the canvas viewport.
- **FR-CANVAS-249** While a canvas is mounted (writable or read-only), the
  bottom-left controls island shall combine inline `ZoomControl`, a vertical
  separator, and a Flow-matched **Fit** button (`<Icon name="fit" />`, `"Fit"`
  label, and monospace `F` shortcut keycap hidden on touch/coarse pointers);
  activating **Fit** or pressing `F` while focused on the canvas surface
  (outside text editing) shall frame all visible canvas objects comfortably
  inside the viewport clear of the toolbar and bottom controls (zooming up to
  `100%`, or resetting to origin at `100%` when empty) and dismiss open floating
  menus.
- **FR-CANVAS-250** The canvas's top-center toolbar (styled identically to
  `MapToolbar` with matching pill/button radius, `32px` square tool buttons,
  soft accent active fill, `16px` icons, and monospace keycaps), bottom-left
  Undo/Redo `HistoryControls`, and the **Fit** button (plus its vertical
  separator inside the bottom-left controls island) shall be shown only while
  the canvas card is focused, entered, or expanded (`:focus-within`,
  `[data-canvas-entered]`, or `.expanded`), while `ZoomControl` remains visible
  in its snug bottom-left pill when unfocused.
- **FR-CANVAS-251** When focus leaves an inline (non-expanded) canvas card or
  the user clicks outside the canvas card (excluding overlays contained inside
  the canvas root such as property link popups), the canvas shall clear its
  inner object selection so the selection rectangle and resize handles are not
  shown while the canvas is unfocused.
- **FR-CANVAS-252** Canvas right-click context menus (`.canvas-menu`) shall
  anchor at the pointer coordinates without canvas-edge pre-clamping or legacy
  absolute-position/height overrides so they flip cleanly near viewport edges
  with themed `--radius-lg` corners and remain open after releasing the right
  mouse button (`FR-ASSISTIVE-024`).
- **FR-CANVAS-253** Floating canvas Object Properties popups shall track live
  selection geometry, viewport transforms, and live `.topbar` clearance (using
  viewport edges when expanded full screen), placing above or below wide
  selections when neither horizontal side fits cleanly.
- **FR-CANVAS-254** When a canvas property link popup (`CanvasLinkPanel`) opens
  or switches target properties, it shall position synchronously against its
  active anchor and re-anchor when the target changes so its page search list
  opens in the available viewport direction without overlapping the form title.
- **FR-CANVAS-255** The top-center canvas toolbar (`.canvas-toolbar`) shall
  center in layout without a persistent CSS transform so CSS-anchored popovers
  (`Insert` menu and `Next object` preset panel) anchor directly to their visual
  trigger button; toolbar and **Fit** buttons displaying visible shortcut
  keycaps shall omit redundant shortcut suffixes from their `title` tooltips
  while keeping accessible labels and `aria-keyshortcuts`; and `.canvas-tabs`
  shall indicate the active tab with an elevated pill surface, hairline border,
  and semibold weight (plus forced-colors `SelectedItem`/`Highlight` cues)
  without a bottom accent underline.
- **FR-CANVAS-256** When focus leaves an inline (non-expanded) canvas card or
  the user clicks outside the canvas card (excluding overlays contained inside
  the canvas root) and the toolbar hides (`FR-CANVAS-250`), the canvas shall
  reset its active toolbar tool to **Select** (`select`) while preserving saved
  tool presets (`FR-CANVAS-247`), so clicking back into the canvas does not
  inadvertently create a previously selected shape, arrow, or text object;
  while expanded full screen (where the toolbar stays visible), the active tool
  shall remain unchanged.

## Non-functional requirements

- **NFR-CANVAS-001** A drag, resize, or run of arrow keys shall write each
  changed document once, when the gesture ends, and shall never write a value
  that did not change.
- **NFR-CANVAS-002** During continuous pointer movement over or across the
  canvas, the canvas shall coalesce pointer-move updates to at most one
  animation frame per display refresh and shall flush any pending pointer-move
  position synchronously on pointer release or cancellation so fast gestures
  never lose their final coordinates.
- **NFR-CANVAS-003** During continuous pointer movement over or across the
  canvas, the canvas shall reuse cached drawing-surface bounds (refreshing at
  gesture start and invalidating on scroll, resize, or full-screen transitions)
  instead of re-measuring layout bounds on every move, and shall contain
  drawing-surface layout and paint without clipping canvas controls.
- **NFR-CANVAS-004** When canvas state updates during a drag or edit, arrow
  routes whose endpoint geometry, anchors, and waypoints have not changed shall
  reuse their cached route without serializing arrow dependencies.

## Out of scope

- Arrows with a free end, arrow labels, curved paths, free drawing,
  rotation, nested groups, alignment guides, and snapping to the grid.
  (Images were out of scope until block objects, `FR-CANVAS-179`.)
- A canvas as a block object, a text or heading block object (an object's
  text covers it), and a view object of an image or a link (views refuse
  them, `FR-SECTION-077`).
- Routing an arrow around objects other than its own two, rounded turns, and
  a choice between straight and right-angled arrows (DR-0034).
- Moving a whole canvas block by touch-and-hold on the canvas (the block's
  grip still drags it), and rotating with two fingers.
- Rich text inside an object; an object's text is plain.
- A canvas as the source of a view block.
- Restricting which documents the link form offers; it lists what the table
  cell link form lists.

## Acceptance criteria

- `FR-CANVAS-155` — `PageSections.navigation.browser.test.ts` ("caret moves
  around a real canvas", with the harness's `realCanvas`) focuses a real
  canvas between two paragraphs at the outer block-focused level and presses
  ArrowRight, ArrowLeft, and ArrowDown on a last canvas, comes back from the
  position after it with ArrowLeft and ArrowUp, verifies Enter at the block-end
  caret adds a line below, and presses with a real pointer right of the real
  canvas and asserts the caret is after it; `CanvasBlock.test.ts` verifies the
  same outer-level callbacks (`onblockend`, `onexit`). Wired in
  `PageCanvas.svelte` and `ViewCanvas.svelte`.
- `FR-CANVAS-224`–`FR-CANVAS-226` — `CanvasBlock.test.ts` and
  `PageSections.navigation.browser.test.ts` verify the complete keyboard-only
  and click-to-enter flows on both writable canvases and read-only canvas views:
  navigating onto the canvas with arrow keys lands in outer focus (outer focus
  outline, `data-canvas-entered` absent), pressing `Enter` or clicking inside
  enters the canvas (`data-canvas-entered` present, distinct active border),
  arrow keys and `Shift+Arrow` pan the viewport (or nudge selected objects for
  writers) without escaping the canvas, `Escape` unwinds menu → gesture → tool
  → selection → full screen → exits entered state back to outer focus on
  `.canvas-surface`, leaving the canvas via focusout clears entered state, and
  arrow keys from outer focus resume page navigation; verified in the running
  app on the "All features" page in Chromium and Firefox.
- `FR-CANVAS-001` — `sectionCommands.test.ts` finds the command by an alias;
  `virtualSections.test.ts` keeps the `canvas` kind through the page document;
  running app: `/canvas` inserts the block.
- `FR-CANVAS-002`, `FR-CANVAS-003` — running app: the new canvas has the
  focus; dragging the bottom edge changes the stored height.
- `FR-CANVAS-141` — `viewSource.test.ts` resolves a viewed canvas's objects
  with every property locked, and `viewSources.test.ts` applies the source
  page's canvas list entries to the viewed block (`ViewCanvas.svelte` renders
  it with `canWrite` false). Verified in the running app: the feature tour's
  view of the gallery canvas draws its seven objects, offers only the hand and
  selection tools, and has no height grip.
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
- `FR-CANVAS-081`–`FR-CANVAS-083` — `canvas.test.ts` reads and stores the
  values and draws a text with no stored alignment centred; `CanvasBlock.test.ts`
  sets them from the editor and asserts how the object is drawn.
- `FR-CANVAS-158` — `canvas.test.ts` reads and stores a None border;
  `CanvasBlock.test.ts` chooses None for a rectangle and a diamond and finds
  no outline but the background; `ViewBlockPreview.test.ts` draws a miniature
  without the outline; running app: a rectangle with a background and no
  border.
- `FR-CANVAS-159`, `FR-CANVAS-163`, `FR-CANVAS-164` — `CanvasBlock.test.ts`
  offers no None for an arrow alone or the arrow tool, leaves an arrow's
  border alone when None is applied to a mixed selection and still shows the
  shapes' None, and draws a new arrow solid while the next object's border is
  None; running app: the arrow tool's panel after None was chosen.
- `FR-CANVAS-165` — `canvas.test.ts` reads a stored None border on an arrow
  as solid.
- `FR-CANVAS-160` — `CanvasBlock.test.ts` finds an icon of its own for every
  border and corner choice; `CanvasBlock.browser.test.ts` measures in
  Chromium that the dashed and dotted icons have gaps, that the solid one has
  none, and that the corner icons are outlines, not filled; running app: the
  style panel in both schemes.
- `FR-CANVAS-161` — `canvas.test.ts` (`fitTextBox`) places a box of no size
  around its aligned point; `CanvasBlock.test.ts` creates a text centred on
  the click, and one with the panel's alignment at the click.
- `FR-CANVAS-162` — `canvas.test.ts` (`fitTextBox`) keeps the aligned point of
  a box for every alignment; `CanvasBlock.test.ts` keeps a text's centre when
  its box fits its text, and keeps the box in place across a locked width and
  under a locked position; running app: a typed text stays where it was
  typed.
- `FR-CANVAS-171` — `CanvasBlock.test.ts` shows the shapes' None pressed for
  a selection whose first object is an arrow.
- `FR-CANVAS-166`, `FR-CANVAS-168` — `canvas.test.ts` (`leastUsedInk`) picks
  the least used colour, leaving out arrows, no background, Ink, and Grey,
  and breaks a tie by the palette's order; `CanvasBlock.test.ts` asks for a
  new object from a page with the next object's style and that background;
  `canvas.svelte.test.ts` creates the object with them when the form is
  confirmed; running app: two objects added from a page get two colours.
- `FR-CANVAS-169`, `FR-CANVAS-170` — `CanvasBlock.test.ts` reads the key of
  every toolbar button, asks for an object from a page when a writer presses
  7, and does nothing for a reader's 7 or a 7 typed into an object's text;
  running app: the toolbar shows H, 1–6, and 7 in the buttons' corners.
- `FR-CANVAS-145`, `FR-CANVAS-167`, `FR-CANVAS-172` — `canvas.test.ts`
  (`readCanvasStyle`) reads a remembered style and replaces every look the
  panel does not offer with its default; `CanvasBlock.test.ts` offers the
  style it is given, uses it for a new object, and reports each choice, for
  the next object and for objects on the canvas; `canvas.svelte.test.ts`
  stores a choice under the device's `canvasStyle` local-storage key and
  nowhere else (the `planrs:` keys are cleared on sign-out); running app: a
  style chosen in one canvas is offered after a reload.
- `FR-CANVAS-143`, `FR-CANVAS-073`, `FR-CANVAS-071` — `CanvasBlock.test.ts`
  draws a shape's stroke, text, and background, and an arrow, in their inks'
  colour variables; `canvas.test.ts` (`canvasPaint`) names the variables;
  `canvasInks.test.ts` finds both variants of every ink in `app.css`;
  `ViewBlockPreview.test.ts` draws a miniature in its ink; running
  app: in the dark scheme the sheet is dark, a red shape is drawn in the dark
  red variants with no filter, the grid follows a pan and a zoom, and
  expanding animates from and back to the block.
- `FR-CANVAS-144`, `FR-CANVAS-145` — `canvas.test.ts` lists the inks, reads
  and stores ink names as text, draws anything else as the defaults, and
  starts a new object with Ink and no background; `CanvasBlock.test.ts`
  creates an object with them; `demoWorkspace.test.ts` (`FR-SEED-008`) seeds
  ink names.
- `FR-CANVAS-146` — `CanvasBlock.test.ts` offers every ink for the stroke and
  every ink and none for the background, marks the current ones, applies a
  choice to the next object and to the selection, and offers no hex field or
  colour picker; running app: the style panel in both schemes.
- `FR-CANVAS-147` — `canvasInks.test.ts` reads both variants of every ink
  from `app.css` and measures them against the sheets and each other.
- `FR-CANVAS-090`–`FR-CANVAS-092`, `FR-CANVAS-096` — `canvas.test.ts` covers the path, the
  outline points, hit testing, and stored dots; `CanvasBlock.test.ts` draws an
  arrow with the tool, adds a dot, and removes one with a double click that
  reaches the canvas rather than the dot, as it does once the press captured
  the pointer; `CanvasBlock.browser.test.ts` double-clicks a dot with real
  input in Chromium, at its centre and at the corner of where it can be hit,
  and starts no text there.
- `FR-CANVAS-148`, `FR-CANVAS-149` — `CanvasBlock.test.ts` opens the menu with
  a right click and a held touch on a dot and removes that dot, offers Remove
  all dots for an arrow with dots (also from the keyboard) and not for one
  without, and removes them in one change, withdraws Remove dot when that dot
  is removed elsewhere while the menu is open, and opens no menu for a held
  dot already being dragged; `CanvasBlock.browser.test.ts` right-clicks a dot
  with real input; running app: a bent arrow straightens.
- `FR-CANVAS-150` — `CanvasBlock.test.ts` leaves a dot and a faint dot pressed
  and released within 3 pixels unchanged, and moves a dot dragged further.
- `FR-CANVAS-154` — `CanvasBlock.browser.test.ts` measures a dot's and a faint
  dot's ring against the sheet at full strength, finds no hover look kept on
  a touch screen, and finds the rule that grows and fills a hovered dot where
  a pointer hovers; running app: the dots of a selected arrow.
- `FR-CANVAS-151`, `FR-CANVAS-152` — `CanvasBlock.test.ts` pans and zooms with
  two touch pointers about the point between them, within the zoom limits,
  abandons a one-finger drag under way and a drawing when a second finger
  lands, keeps a selection the first finger's press would have changed,
  leaves the remaining finger idle, keeps scrolling when a third finger lifts
  or is cancelled, and forgets a finger whose lift never arrived; `CanvasBlock.browser.test.ts` pinches
  with two real touches in Chromium.
- `FR-CANVAS-153` — `CanvasBlock.browser.test.ts` finds the touch moves of two
  fingers cancelled, also with one finger on a dot of a canvas not in use,
  and those of one finger left to the page; running app: a two-finger drag
  over a canvas in the page moves the canvas, not the page.
- `FR-CANVAS-097`, `FR-CANVAS-098`, `FR-CANVAS-099` — `canvas.test.ts` places
  the connection points of each shape, reads and stores the anchors, routes
  straight, L, Z, and U paths that leave and reach each side squarely and
  never cross their own objects, routes through dots, and finds the nearest
  point within reach; `CanvasBlock.test.ts` pulls an arrow out of a corner dot
  and stores both points, catches the arrow tool's ends on points, and shows
  the points of the shape under a dragged end; running app: a pulled arrow
  turns at right angles and keeps its points while a box is moved.
- `FR-CANVAS-102` — `CanvasBlock.test.ts` moves an end of a selected arrow to
  another point and to another shape, one change each, and leaves it as it
  was when released on empty canvas.
- `FR-CANVAS-093`, `FR-CANVAS-094`, `FR-CANVAS-056` — running app: deleting a
  shape removes its arrows and undo brings them back; duplicating two joined
  shapes copies the arrow; trashing a linked page turns the link into its last
  value.
- `FR-CANVAS-130`, `FR-CANVAS-131` — `canvas.test.ts` reads every property
  type as text and keeps the typed value; `CanvasBlock.test.ts` shows every
  type, opens every type's editor, and stores an edit in its type; running
  app: a list, a dictionary, a reference, and coordinates linked from a page.
- `FR-CANVAS-140` — `CanvasBlock.test.ts` renders two canvases and changes one;
  `crates/planrs-crdt/src/tests/canvas.rs` and `canvas.svelte.test.ts` keep the
  child object blocks of two canvases on one page apart; running app: two
  canvases on one page, each drawn on and reloaded.
- `FR-CANVAS-120` — `crates/planrs-crdt/src/tests/canvas.rs` lets two replicas
  concurrently add, remove, restack, restyle, move, and resize canvas height
  apart and asserts they converge with every non-conflicting change; running
  app: two tabs.
- `FR-CANVAS-121` — running app: renaming a linked page in another tab
  renames the object.
- `FR-CANVAS-156`, `FR-CANVAS-157` — `canvas.svelte.test.ts` sends all changed
  fields and objects of a move in one atomic page CRDT update (DR-0060 stage 4)
  so the canvas never observes a half-moved state, while external linked
  property edits continue to use optimistic local overlays until acknowledged;
  running app: the position of a dragged shape stays where it was dropped.
- `FR-CANVAS-112` — `canvas.test.ts`, `CanvasBlock.test.ts`.
- `FR-CANVAS-100`, `FR-CANVAS-101`, `FR-CANVAS-110`, `FR-CANVAS-111` —
  `CanvasBlock.test.ts` opens the menu and the editor and groups and ungroups;
  `canvas.test.ts` widens a selection to whole groups; running app: a group
  survives a reload and moves as one.
- `FR-CANVAS-040`, `FR-CANVAS-095` — `deepClone.test.ts`; `canvas.test.ts`
  rewrites the ends of a copied arrow.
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
- `FR-CANVAS-062`, `FR-CANVAS-063` — `awareness.test.ts` groups selections by
  canvas, one per person, and drops the viewer's own and malformed ids;
  `CanvasBlock.test.ts` reports the selection, clears it, and outlines another
  person's selected objects in their colour with their name; running app: a
  second tab's selection appears outlined in the first.
- `FR-CANVAS-075` — `CanvasBlock.test.ts` shows the avatars only while the
  canvas is expanded; running app: the expanded canvas shows a second tab's
  avatar.
- `FR-CANVAS-064`–`FR-CANVAS-066` — `canvas.test.ts` (`viewOf`,
  `followViewport`); `awareness.test.ts` groups views by canvas, one per
  person; `CanvasBlock.test.ts` publishes the view, follows a picked person
  through a change, shows the frame and label, and stops on a wheel, a zoom
  button, a second pick, and the view going away; `PresenceAvatars.test.ts`
  picks instead of opening the card; running app: a second tab pans and zooms
  and the first follows until it scrolls.
- `FR-CANVAS-021`, `FR-CANVAS-074` — `canvas.test.ts` (`recenter`, `zoomAt`);
  `CanvasBlock.test.ts` zooms with the wheel and the buttons and resizes the
  view; running app: expanding and returning keep the centre object centred.
- `FR-CANVAS-070` — `CanvasBlock.test.ts`; running app: the expanded canvas
  covers the window.
- `NFR-CANVAS-001` — `CanvasBlock.test.ts` asserts one change request per drag
  and per run of arrow keys.
- `NFR-CANVAS-002` — `CanvasBlock.test.ts` coalesces rapid `pointermove` bursts
  within one animation frame to a single frame update using the latest
  coordinates and flushes pending coordinates synchronously on `pointerup`
  before `requestAnimationFrame` fires; `CanvasBlock.browser.test.ts` verifies
  fast drags commit exact final coordinates in Chromium.
- `NFR-CANVAS-003` — `CanvasBlock.test.ts` asserts `surface.getBoundingClientRect()`
  is cached across continuous `pointermove` events, refreshed on `pointerdown`,
  and invalidated on capturing `scroll`; `CanvasBlock.browser.test.ts` verifies
  `.canvas-surface` applies `contain: layout style paint` without clipping
  floating toolbar, menu, or property panel controls.
- `NFR-CANVAS-004` — `CanvasBlock.test.ts` verifies dragging an unrelated shape
  reuses cached arrow routes without `JSON.stringify` allocations while still
  rerouting arrows attached to a moved shape.
- `FR-CANVAS-173` — `CanvasBlock.test.ts` ("block objects") offers the Insert
  button with key 8 and the seven kinds to a writer only, asks for a kind at
  the middle of the view, opens the menu with 8, and ignores an 8 typed in a
  text; `canvasBlocks.svelte.test.ts` sends each kind to its module; running
  app: each kind added from the menu of the gallery canvas.
- `FR-CANVAS-174` — `canvasBlock.test.ts` reads and stores every kind's
  value; `canvas.test.ts` resolves a block object and draws one with an
  unreadable value as a rectangle; `canvas.svelte.test.ts` creates a block
  object as one part with `shape` `block`, one history step, and a selection
  request, and stores a value as one write and one step that undo reverts;
  `CanvasBlock.test.ts` applies the selection request once; running app: the
  objects and their content survive a reload.
- `FR-CANVAS-175`, `FR-CANVAS-177` — `CanvasBlock.test.ts` draws the frame,
  the bar with the title or the kind's name, and the content with the box
  below the bar, and stops a resize from a side at 120 by 72, and at 60 by 36
  at 50%; running app: a table and a list fill their frames.
- `FR-CANVAS-176` — `CanvasBlock.test.ts` selects, moves (one change), edits
  the title, and opens the menu from the bar, and does nothing on the canvas
  for a press, double click, or right click in the content;
  `CanvasBlock.browser.test.ts` drags the bar and presses the content with
  real input in Chromium, and finds an upper object's bar above a lower
  object's raised content.
- `FR-CANVAS-178` — `canvas.test.ts` places the connection points of a block
  object, routes an arrow to it, and hit-tests it as a rectangle.
- `FR-CANVAS-179`, `FR-CANVAS-180` — `canvasMediaObjects.test.ts` sizes and
  cascades images, ignores other files, uploads offline, checks addresses,
  and asks for a preview with the object's document;
  `CanvasImageEmbed.test.ts` and `CanvasLinkEmbed.test.ts` draw the image and
  the card and the writer's address field; `CanvasBlock.test.ts` hands pasted
  and dropped files and a pasted link to the app; running app: an address
  typed into a link object shows its preview.
- `FR-CANVAS-181`, `FR-CANVAS-182` — `canvasSections.svelte.test.ts`,
  `canvasBlocks.svelte.test.ts`, `canvasBlock.test.ts`,
  `CanvasTableEmbed.test.ts`, and `CanvasChecklistEmbed.test.ts` cover table
  and checklist objects as page blocks inside their canvas block (Stage 3
  table objects create `{ id: objectId, type: 'table' }` with an initial
  `Name` column and empty row inside `canvasId`, hold no legacy `block.table`
  payload, create zero row documents, and ignore legacy `block.table` configs
  stored before Stage 3); `checklistEntryBlocks.test.ts` ("a canvas checklist
  object") covers checklist objects. Running app: a cell edited in a canvas
  table is kept after a reload.
- `FR-CANVAS-183` — `canvasSections.svelte.test.ts` keys a viewed table by
  the view object's id; `viewSource.test.ts` holds a view object's source
  page; `canvasViewObjects.test.ts` opens, saves, and refuses the picker's
  choices; `CanvasViewEmbed.test.ts` draws each viewed kind and offers the
  picker to a writer only; running app: the picker opens from a new view
  object.
- `FR-CANVAS-184`, `FR-CANVAS-185` — `CanvasValueEmbed.test.ts` shows and
  edits own and linked lists and dictionaries with one store per change and
  locks a linked value the viewer cannot write; `canvas.svelte.test.ts` stores
  an own and a linked value and adds a list object from a page's list
  property; running app: items added to a list object.
- `FR-CANVAS-186`, `FR-CANVAS-219` — `canvas.svelte.test.ts`,
  `canvasBlocks.svelte.test.ts` (`adds a table object centred in the view with
  initial Name column and empty row blocks`), and `tableBlocks.test.ts`
  (`duplicates canvas table blocks independently and preserves concurrent
  edits on remove/undo`) verify removing a table object removes its `table`,
  `column`, and `row` blocks and cell fields in one history step, restores
  them on undo and redo without creating or trashing row documents, and
  preserves concurrent edits.
- `FR-CANVAS-187`, `FR-CANVAS-220` — `canvas.svelte.test.ts`,
  `deepClone.test.ts`, `canvasBlock.test.ts`, and `tableBlocks.test.ts`
  (`duplicates canvas table blocks independently and preserves concurrent
  edits on remove/undo`) verify copying a table object's `table`, `column`,
  and `row` blocks under the copy's object id (`canvasTableCopy`) so original
  and copy edit independently, while sharing the image, link, and viewed
  block.
- `FR-CANVAS-221`–`FR-CANVAS-223` — `web/src/lib/app/page/tableBlocks.test.ts`:
  `reads a linked table object owned by another page read-only and writes
  nothing` (`FR-CANVAS-221`, with `CanvasTableEmbed.test.ts` and
  `canvasSections.svelte.test.ts`), `refuses editing a canvas table whose
  canvas was removed and reports an error notice` (`FR-CANVAS-222`), and
  `converges when two devices concurrently initialize a canvas table or one
  removes the canvas while another edits` (`FR-CANVAS-223`).
- `FR-CANVAS-203` — `canvas.svelte.test.ts` ("removes a checklist object's
  entries with it in one step") removes the object's checklist block and
  entries in the removal's one step, an undo puts them back as they were
  (labels, ticks, indents, order), a redo removes them again; the undo of a
  duplicate takes the copy's entries (`removeObjectChecklists` and
  `addObjectBlocks` in `canvas.svelte.ts`). In `crates/planrs-crdt/src/tests/blocks.rs`,
  `a_canvas_checklist_holds_entries_and_is_no_page_block` removes them with
  the canvas block's tree; with another person's change at the same time,
  `an_entry_added_to_a_removed_canvas_checklist_surfaces_until_undo` shows
  the added entry at the top of the page until the undo puts it back inside
  the checklist, and
  `a_checklist_made_while_its_object_is_removed_stays_unlisted_in_the_canvas`
  keeps the checklist inside the canvas, read by the page's automations
  (`read_entries_view`).
- `FR-CANVAS-204` — `canvas.svelte.test.ts` gives a duplicated checklist
  object copies of its entries under new ids inside a checklist block keyed
  to the copy, the original unchanged, and gives the checklist object of a
  pasted canvas copies of its serialized entries (`canvasChecklistCopy` in
  `canvasBlock.ts`, `canvasClipboardConfig` in `canvas.svelte.ts`,
  `pageSectionsFromClipboard` in `pageClipboard.ts`); `deepClone.test.ts`
  clones the page CRDT directly so canvas checklist blocks and their entries
  stay intact with zero part documents.
- `FR-CANVAS-207` — `checklistEntryBlocks.test.ts` ("refuses a first
  entry into a canvas the page no longer holds") shows "Could not add" with
  the entry's text and sends no update: `writeEntryChecklist` in
  `blockChecklists.svelte.ts` refuses the write when the page's copy does
  not show the canvas. The core's `add_blocks` keeps leaving a block whose
  parent is not shown out without a refusal, which the workspace index
  relies on (`FR-INDEX-019`).
- `FR-CANVAS-206` — superseded by `FR-CANVAS-234` and `FR-CANVAS-239` (DR-0060
  stage 4); cross-page canvases are shown read-only through `view` blocks
  (`FR-CANVAS-141`, covered by `canvasSections.svelte.test.ts`,
  `CanvasChecklistEmbed.test.ts`, and `viewSource.test.ts`).
- `FR-CANVAS-205` — in `crates/planrs-crdt/src/tests/blocks.rs`,
  `two_first_entries_of_a_canvas_checklist_show_one_checklist`, and
  `checklistEntryBlocks.test.ts` ("a canvas checklist object") through the
  app's writers: two devices that each add the checklist block with their
  first entry show one checklist holding both entries. In `crates/planrs-crdt/src/tests/blocks.rs`,
  `a_first_entry_into_a_removed_canvas_surfaces_as_a_page_checklist`: a
  first entry written while another device removes the canvas shows its
  checklist at the top of the page, the same on both.
- `FR-CANVAS-188` — `CanvasBlock.test.ts` hands `canWrite` false to the
  content of a reader, a view, and a locked object; each embed's test draws
  it read-only; `canvasSections.svelte.test.ts` finds a block object of a
  canvas a view shows read only to the checklist writers
  (`isReadOnlyView` in `pageSections.svelte.ts`).
- `FR-CANVAS-189` — `CanvasBlock.test.ts` ignores Delete, Backspace, a tool
  letter, the arrows, Enter, and Ctrl+A inside the content, and returns the
  focus and the selection on an Escape the content does not use.
- `FR-CANVAS-191` — `CanvasBlock.test.ts` renames a list object from a
  double click on its bar and a table object from the Rename item, cancels
  with Escape, writes nothing for an unchanged name, and offers neither to a
  reader; `canvas.test.ts` reads a list's or dictionary's name apart from its
  value; `canvas.svelte.test.ts` stores the name as one write and one step
  that undo reverts, refuses a reader, and copies it on duplicate.
- `FR-CANVAS-192` — `CanvasLinkEmbed.test.ts` opens the edit form holding
  the address, saves a new address once, closes on the same address, Cancel,
  and Escape without a write, shows the error for a bad address, and offers
  no edit to a reader or a view; `canvasMediaObjects.test.ts` replaces the
  link and its preview, keeps the layout, and asks for the new preview.
- `FR-CANVAS-193`, `FR-CANVAS-194`, `FR-CANVAS-240`, `FR-CANVAS-241` —
  `router.test.ts`, `blockPath.test.ts`, `presence.canvas.test.ts`, and
  `CanvasBlock.test.ts` verify single-block-UUID canvas routes, ancestor
  resolution for direct canvas objects and nested canvas checklist entries /
  table rows / columns, non-maximized viewport centering (including routed
  arrow bounds and zoom-out-to-fit without zooming in), group selection on
  direct object reveal, and nested embed scroll/flash/focus without clobbering
  the URL's block UUID. Running app: opening or reloading
  `#/p/<page-id>/b/<canvas-object-id>` or `#/p/<page-id>/b/<canvas-entry-id>`
  scrolls the page to the canvas and centers the non-maximized canvas viewport
  on that block.
- `FR-CANVAS-197` — running app: a viewed text block sits 14 pixels in from
  the frame's sides and 10 from its top and wraps around the change button;
  a checklist's and a list's entries are set in the same way
  (`CanvasViewEmbed.svelte`, `CanvasChecklistEmbed.svelte`,
  `CanvasValueEmbed.svelte`).
- `FR-CANVAS-198` — running app: a link card's text measures 10 pixels in a
  240 by 110 object, 13.7 at the starting 360 by 168, and 20 from 520 by 260
  up, and the card never overflows its box (`CanvasLinkEmbed.svelte`).
- `FR-CANVAS-199` — `CanvasBlock.test.ts` adds no object for the link or
  the image pasted right after a middle click, and calls the paste off.
- `FR-CANVAS-202` — `CanvasBlock.test.ts` pans the canvas from a middle
  press in a block object's content without selecting or moving it, and
  calls off a middle click on a link in that content, so the browser opens
  no tab and the block's own handler never hears it.
- `FR-CANVAS-190` — `viewPreviews.test.ts` reads a block object for the
  miniature and `ViewBlockPreview.test.ts` draws it as a frame with its
  kind's name.
- `FR-CANVAS-195` — `CanvasBlock.test.ts` offers a block object the Style
  and Data tabs without Text, one image object an Image tab whose fit choice
  is reported once (the current fit not at all), one link object a Link tab
  whose card layout choice is reported with its link, neither where it
  cannot be stored or for a link object without a link, and with a shape
  selected too aligns the shape's text only while the style changes both;
  `canvasBlock.test.ts` reads a link card's layout as stored or as its box
  suits.
- `FR-CANVAS-196` — `canvasBlock.test.ts` reads an image object's fit as
  filled only when it says `fill`; `CanvasImageEmbed.test.ts` shows the image
  fitted or filled as stored, gives a writer the fit choice on the image with
  the current one pressed and a new one stored once, and gives a reader or a
  view none; `canvasMediaObjects.test.ts` stores fill, and fit as no fit, in
  one write, and writes nothing for the current fit, a reader, or another
  kind.
- `FR-CANVAS-200` — `CanvasBlock.test.ts` scales a block object from each
  corner with the opposite corner fixed and its proportions kept, drawn
  while dragged and reported once with its box and scale, never past 400%
  or below 25%, scales every block object of a selection by one factor,
  keeps the scale on a side drag, lays the bar and content out at the box
  divided by the scale, and gives the content that box and the zoom times
  the scale, with a press at the scaled bar's height selecting and one
  below it left to the content; `canvas.test.ts` reads a scale (1 when
  missing or on another shape) and stores it between 25% and 400%, and
  `scaleBlockRect` keeps a box's proportions and opposite corner and stops
  at those bounds; `canvasBlock.test.ts` measures the bar at the scale;
  `canvas.svelte.test.ts` stores the box and the scale in one write and one
  step, and a duplicate keeps the scale.
- `FR-CANVAS-201` — `CanvasBlock.test.ts` shows one block object's scale in
  the Style tab, sets it back to 100% in one change halving its box with x
  and y kept, offers the button disabled at 100%, and offers none for a
  shape.
- `FR-CANVAS-208`, `FR-CANVAS-209`, `FR-CANVAS-210`, `FR-CANVAS-212`,
  `FR-CANVAS-214`, `FR-CANVAS-215`, `FR-CANVAS-217`, `FR-CANVAS-245` — `CanvasBlock.test.ts`
  covers collapsing/reopening the Next object style panel, hiding inapplicable
  style controls for Text/Ellipse/Diamond, moving focus into the Properties
  editor and dismissing it with Escape from inside the panel, positioning it
  below the toolbar and clear of the selected shape, editing a linked page
  title directly with its full string including any leading emoji (`FR-CANVAS-245`),
  clicking the linked badge (`href="#/p/..."`) with descriptive `aria-label`
  and `title`, cancelling pending Text-tool creation editing when switching
  tools, clearing stale manual dots on arrow re-attachment to another shape
  plus waypoint tooltips and empty-drop feedback, group selection frame cue,
  Data tab `· Property` split truncation, and Escape exiting fullscreen from
  toolbar/expand focus.
- `FR-CANVAS-211`, `FR-CANVAS-218` — `canvas.test.ts`
  (`isCompatibleCanvasPropertyType`) and `canvas.svelte.test.ts` verify
  property type filtering in `loadLinkFields`, `CanvasLinkPanel.svelte` empty
  state copy and sync wording, and `selectRequest` selection after Tool 7
  adds a linked object.
- `FR-CANVAS-189`, `FR-CANVAS-213`, `FR-CANVAS-216` — `CanvasBlock.test.ts`,
  `CanvasLinkEmbed.test.ts`, and `CanvasBlock.browser.test.ts` verify Escape
  inside a real embedded ProseMirror/Checklist rich-text editor returning
  focus and selection to the canvas, focusing the URL input on newly inserted
  empty Link objects, narrow `@container` stacking of the `Edit link` form
  down to `126px` width without clipping, mobile `390×844` scrollable toolbar
  touch target sizes (`>= 36px`), and initial narrow-viewport diagram fitting.
- `FR-CANVAS-227`, `FR-CANVAS-228`, `FR-CANVAS-229`, `FR-CANVAS-230`,
  `FR-CANVAS-231`, `FR-CANVAS-232`, `FR-CANVAS-233`, `FR-CANVAS-243`,
  `FR-CANVAS-244` —
  `canvas.test.ts`, `canvas.svelte.test.ts`, `CanvasLinkPanel.test.ts`,
  `ZoomControl.test.ts`, `HistoryControls.test.ts`, `CanvasBlock.test.ts`, and
  `CanvasBlock.browser.test.ts` verify hover-border arrow connector dots without
  selection (and resize-only selection frames), occlusion suppression for hover
  connectors and arrow-tool/arrow-drag anchor dots beneath higher stacked
  objects (including selected or source covering objects), straight/curved/elbow
  arrow routing and SVG curve rendering, Arrow toolbar double-click and `A`/`5` ->
  `1`/`2`/`3` bend-style selection, independent `text_color` and `font_size`
  rendering/sizing, **Card** / **Text** / **Position** tab layout, inline colour
  and text linking, removal of position/size linking, and shared bottom-left
  Zoom and Undo/Redo controls synced with live page history and hidden while
  both undo and redo stacks are empty.
- `FR-CANVAS-242` (DR-0098) — `CanvasViewEmbed.test.ts`,
  `CanvasImageEmbed.test.ts`, `CanvasLinkEmbed.test.ts`,
  `CanvasValueEmbed.test.ts`, `CanvasBlock.test.ts`,
  `focusNavigation.browser.test.ts`, and `presence.canvas.test.ts` verify
  click-focusable (`tabindex="-1"`) canvas block embeds without adding unnamed
  Tab stops or breaking `Enter`-to-edit, deep-URL preservation when canvas
  selection clears while focus remains inside a canvas block embed, and
  `.canvas-surface` focus restoration (including past lazy-loading skeletons) on
  canvas and canvas-view deep links (`#/p/<page-id>/b/<block-id>`).
- `FR-CANVAS-234`–`FR-CANVAS-239` (DR-0060 stage 4) — `crates/planrs-crdt/src/tests/canvas.rs`,
  `web/src/lib/collab/pageBlocks.test.ts`, `web/src/lib/collab/blocksInside.test.ts`,
  `web/src/lib/models/page/blockFields.test.ts`, `web/src/lib/models/canvas/canvas.test.ts`,
  `web/src/lib/models/canvas/canvasBlock.test.ts`, `web/src/lib/app/canvas/canvas.svelte.test.ts`,
  `web/src/lib/app/canvas/canvasBlocks.svelte.test.ts`,
  `web/src/lib/app/canvas/canvasMediaObjects.test.ts`,
  `web/src/lib/app/canvas/canvasSections.svelte.test.ts`,
  `web/src/lib/app/page/viewSources.test.ts`, `web/src/lib/app/page/viewSource.test.ts`,
  `web/src/lib/app/page/viewPreviews.test.ts`, `web/src/lib/app/page/tableData.svelte.test.ts`,
  `web/src/lib/api/documentBlobs.test.ts`, `web/src/lib/collab/deepClone.test.ts`,
  and `web/src/lib/editor/pageClipboard.test.ts` verify canvas object storage as
  blocks inside `canvas` with zero object documents created or trashed, `height`
  in `map:fields` with legacy `block.canvas` and `map:canvas-objects` ignored,
  plain sibling block ID arrow endpoints (excluded from offline link prefetch),
  page-owned link preview requests and `snapshot.inside` blob scanning,
  external-only linked-property subscriptions, atomic multi-block updates and
  single-step undo/redo, and in-page page duplication, clipboard paste, views,
  and miniature previews; verified in the running app on the seeded gallery and
  feature-tour canvas view.
- `FR-CANVAS-246`, `FR-CANVAS-247`, `FR-CANVAS-248`, `FR-CANVAS-249`,
  `FR-CANVAS-250`, `FR-CANVAS-251`, `FR-CANVAS-252`, `FR-CANVAS-253`,
  `FR-CANVAS-254`, `FR-CANVAS-255`, `FR-CANVAS-256` — `CanvasBlock.test.ts`,
  `CanvasBlock.browser.test.ts`, and `CanvasLinkPanel.test.ts`
  verify that selecting a drawing tool once activates it with the last preset
  and keeps the style popup closed, pressing the already-active tool button a
  second time opens the style popup anchored below that toolbar button, pressing
  it again closes the popup keeping current settings, blurring or clicking
  outside an inline canvas card dismisses open popups, clears selection, and
  resets the active tool to Select without discarding saved presets (so
  returning with a click does not create a shape, while expanded mode keeps the
  active tool), real right-click context menus
  stay open past `pointerup` and flip cleanly at the viewport bottom with themed
  corners, the floating Object Properties popup escapes `.canvas-root` with
  fixed positioning above bottom controls and frosted popover material while
  tracking live selection geometry, live `.topbar` clearance, and above/below
  placement for wide selections, `CanvasLinkPanel` positions synchronously and
  re-anchors on property switches so `SearchPicker` opens downward when room
  allows, manual viewport pan/zoom/fit closes open floating menus, the unified
  bottom-left Zoom+Fit island (`Fit` button and `F` shortcut) frames all canvas
  objects comfortably inside the viewport, and the toolbar, Undo/Redo, and Fit
  button appear only while focused, entered, or expanded while `ZoomControl`
  stays visible when unfocused.
