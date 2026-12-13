# Page Sections Specification

Status: implemented (2026-12-11)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: how a page renders its ordered blocks, the single rich-text root that
owns the authored body, the contents panel that lists its headings, and the
drag preview used by other block drags. The page
body is one `body` (`text:body`) Yjs fragment; `page_blocks` is a seed and layout
summary. The page has no separate block map, order index, or section-arrangement
mode. Block content editing, slash commands, and the per-kind editors
(checklist, table, view) are out of scope here and stay in their own specs.

Implemented by: `PageSections.svelte` (shell, flow editor wiring, and preserved
prop surface), `PageBlockRenderer.svelte` (opaque widget block dispatch and
chrome), `PageArrangeTextBlock.svelte` (arrange-mode heading and text blocks),
`web/src/lib/editor/pageSelectionBridge.ts` (cross-block selection bridge,
pointer-drag extension, and bridged input guard),
`web/src/lib/editor/pageBlockCaretNav.ts` (block-edge caret keyboard navigation
and whole-block removal), `web/src/lib/editor/pageBlockClipboard.ts`
(multi-block copy/cut/paste and rendered-text extraction),
`web/src/lib/editor/pageFileDrop.ts` (page-level image file drag/drop preview
and guard), `web/src/lib/app/page/pageSections.svelte.ts` (reactive section
state, queries, focus helpers, save scheduling, and facade re-exports),
`web/src/lib/app/page/pageSectionMutations.ts` (block mutations: insert, move,
paste, remove, and confirm), the page section drag handlers in
`web/src/lib/app/page/sectionDrag.svelte.ts`, the preview helper in `web/src/lib/drag/dragImage.ts`, the shared
overlay in `web/src/lib/drag/dragPreview.ts`, the page root in
`RichTextEditor.svelte`, and `web/src/lib/editor/virtualSections.ts`. The
contents panel is `PageToc.svelte` with its heading scanner and active-section
tracker in `tocScanner.ts`, which reads the page headings through
`web/src/lib/navigation/pageHeadings.ts`; `restoreFocusKey` in
`web/src/lib/app/page/presence.ts` scrolls to the heading an entry names;
`noteContentsState` in `web/src/lib/app/core/layout.svelte.ts` closes the sidebar
drawer when the contents opens, and `.main:has(.page-toc.open)` in
`web/src/app.css` holds the page still under the open drawer on a narrow
screen. The arrow keys between the page title, the page properties table,
and the first block are `PageTitle.svelte`, `focusAdjacentPageSection` and
`moveFromPageHeader` in `web/src/lib/navigation/pageSectionFocus.ts`, and
`web/src/lib/navigation/pageHeaderFocus.ts`. A block the page cannot draw
is `BlockPlaceholder.svelte`, inside a `<svelte:boundary>` in each block's
frame in `PageBlockRenderer.svelte`; a block is read through `normalizePageBlock`
in `web/src/lib/models/page/blockFields.ts`, and stored rich text through
`inertHtml` in `web/src/lib/editor/richText.ts`.

Related specs: [`touchDrag.spec.md`](../../drag/touchDrag.spec.md) (`FR-DRAG`)
for the shared touch path, [`TableBlock.spec.md`](../table/TableBlock.spec.md)
(`FR-TABLE`) for row drags, [`ChecklistBlock.spec.md`](../checklist/ChecklistBlock.spec.md)
(`FR-CHECK`) for checklist editing and cross-section selection, and
[`RichTextEditor.spec.md`](../editor/RichTextEditor.spec.md) (`FR-EDITOR`) for
the editor-side section nodes. Design: DR-0013; DR-0025 for copy, cut, and
paste, with DR-0027 for a paste without a paste event; DR-0026 for how an
action that changes text and blocks is recorded; DR-0037 for views, which name
one block of another page and are resolved live by
`web/src/lib/app/page/viewSources.svelte.ts` and `viewSource.svelte.ts`, with the
source picker in `ViewSourceEditorPanel.svelte` and `web/src/lib/components/app/view/` (with `web/src/lib/app/page/viewPreviews.ts` and `web/src/lib/components/page/ViewTextContent.svelte`);
DR-0067 for how a block is read whatever its fields hold, and what one block
that cannot be drawn costs.

## Actors

- **Writer** — a member with write access to the page; may edit block content.
- **Reader** — a member without write access; sees the same block order and
  opaque widgets with disabled controls.

## Definitions

- **Page root** — the single ProseMirror document bound to the page's
  `body` (`text:body`) Yjs fragment.
- **Block** — one entry in the page's ordered `page_blocks` summary. Text and
  heading entries identify a fragment-backed section; checklist, table, view, and
  canvas entries carry the opaque metadata for that widget. The page layout does not
  interpret a block's authored content.
- **Opaque widget** — a checklist, table, view, or canvas block. The page root stores
  only its identity and kind as an atom node; the widget keeps its own content,
  editors, collaboration, and access checks.
- **Placeholder** — what stands in for a block the page cannot draw: a line
  naming the block's type, as stored and as text only, with Remove for a
  writer, in the block's own frame.
- **Flow run** — a maximal contiguous run of text and heading blocks rendered
  by one parser. Flow runs are a rendering detail, not an order container.

## Functional requirements

### Page root

- **FR-SECTION-002** When a page renders its blocks, the system shall render
  them inside one rich-text root bound to the page's `body` (`text:body`) fragment, in
  page order.
- **FR-SECTION-003** When a block is a checklist, table, view, or canvas, the system
  shall render it as an opaque widget whose content stays in that block; the
  page document shall not store or mirror that content, and the widget shall
  stay outside the page editor's own editing and keyboard handling.
- **FR-SECTION-004** When a pointer selects text across the boundary between
  page text and an opaque block's own editor, the system shall keep one
  browser selection that covers both sides, in either direction.
- **FR-SECTION-006** When a cut spans page text and an opaque block's editor,
  the system shall copy the selected plain text. (Its former clause, that the
  cut deletes nothing, is superseded by `FR-SECTION-030`–`FR-SECTION-032`.)
- **FR-SECTION-007** When a copy spans an opaque block boundary in the
  prototype, the system shall copy the selected widget and page text with their
  visible references intact.
- **FR-SECTION-008** The page shall render blocks in `text:body` fragment order
  and shall not offer a separate block or section reordering mode.
- **FR-SECTION-010** When a writer places the caret after a block and presses
  Backspace or Delete, the system shall remove that block.
- **FR-SECTION-011** When a writer toggles a checklist entry or moves, inserts,
  or removes a block, the system shall undo and redo that operation from the
  page history with the editor's usual keyboard shortcuts.
- **FR-SECTION-012** When a writer pastes copied or cut checklist entries into
  a page, the system shall create a new checklist block after the block that
  holds the caret, whose entries are new entries as described in FR-CHECK-040,
  each a block of the page inside the new block (DR-0060).
- **FR-SECTION-013** A heading shall be a native rich-text heading inside a
  text block, and the contents panel shall list `h1`, `h2`, and `h3` headings
  from the page document.
- **FR-SECTION-014** When a writer unlinks a view of a checklist, the system
  shall replace only that view with a checklist of this page holding a copy
  of the viewed checklist's entries, and leave the viewed checklist
  unchanged. For a checklist stored in a list document, the system shall
  clone its list and entry documents, keep the source author as creator,
  and copy the source access grants, and a writer without write access to
  the source shall not unlink it. *That clause is withdrawn with
  `FR-CHECK-089` (DR-0068): a list document is not read (`FR-CHECK-090`).*
  For a checklist of entry blocks (DR-0060),
  the copies become entries of this page with no grants of their own, so
  read access to the source and write access to this page suffice, and only
  a view that is a block of the page offers it. The unlink action is offered
  in the view's source picker (`FR-SECTION-054`) only while the view shows a
  checklist.
- **FR-SECTION-015** The page shall not render a drag handle in the gutter
  beside a page block.
- **FR-SECTION-016** While a page is collaborative, a text or heading edit or
  its editor losing focus shall update the page's `body` (`text:body`) fragment and
  shall not persist the edit by rewriting the block's whole value.
- **FR-SECTION-017** While a page is collaborative, the system shall render a
  loading placeholder instead of the page body editor until the page
  collaboration document and awareness are available.
- **FR-SECTION-018** Making a widget frame temporarily editable for a selection
  gesture shall not change the widget's whitespace handling or the height of
  its rows.
- **FR-SECTION-019** When a pointer drags a selection across page text and an
  opaque widget, the system shall keep one continuous range without a visible
  collapse to the widget's first entry while the gesture moves.
- **FR-SECTION-061** While a pointer that is dragging a selection is outside
  the page content, whether beside it in the page margin, above or below it,
  or over a bar or panel that covers it, the system shall keep the selection
  ending on the line at the pointer's height: at the start of that line from
  the left of the text, at its end from the right. The selection shall not
  change while the pointer moves at one height there, and shall follow the
  content when the page scrolls under a pointer held still.
- **FR-SECTION-084** While a pointer drags a selection, a block with no text of
  its own (an image or a canvas) shall count as one unit, as a single
  character does: the selection's end shall be before the block while the
  pointer is above the block's top, or at the block's height left of the
  middle of the block's own box (in the left margin or over its left half);
  and after the block while the pointer is below the block's bottom, or at
  its height right of that middle (over its right half, in the blank space
  right of a block narrower than the page, or in the right margin). The block
  is thus in the selection only when the range from the start to that end
  covers it wholly, never in part. Text lines keep ending the selection at
  the pointer's horizontal position, at a line's start from its left and at
  its end from its right (`FR-SECTION-069`, `FR-SECTION-070`), and
  checklists and tables keep selecting their entries and rows up to the
  pointer (`FR-SECTION-004`, `FR-CHECK`).
- **FR-SECTION-085** A double-click in the blank space beside the page
  content shall select only what is at the press's height: the word at the
  start or end of the line of text there (where `FR-SECTION-070` places the
  caret), nothing more than the caret after the block for an opaque block
  there (`FR-SECTION-083`), and nothing where neither is. It shall never
  select or mark as selected a block or text at another height, such as the
  page's first image block.
- **FR-SECTION-086** While a pointer drags a selection, upwards or
  downwards, whether it started in the page text or beside it, the system
  shall move the selection's end in place on every pointer move: the
  selection shall never disappear, collapse, or show a different range for a
  frame in between, so it does not blink. The selection's end shall be
  decided from the blocks and their heights alone, in either drag
  direction, and the gaps between blocks count for nothing: a pointer at the
  height of a gap, in the content or beside it, ends the selection as it
  does at the near edge of that gap, with every block between the start and
  the gap wholly selected and nothing of the block past it, and the
  selection stays highlighted.
- **FR-SECTION-087** While a pointer drags a selection above the top of the
  page's first block, at any height up to the top of the page content, the
  selection shall end at the start of the first block, so that the first
  block, whether text, a checklist, a table, an image, or a canvas, can be
  selected wholly; while the pointer is below the last block's bottom, the
  selection shall end at the end of the last block. A drag that starts in
  the first block shall select from there like a drag in any other block.
- **FR-SECTION-069** While a pointer that is dragging a selection is over a
  bar or panel that covers page text, the system shall end the selection on
  the covered line at the pointer's horizontal position, as it does over
  uncovered text, and that end shall not move while the pointer is still.
- **FR-SECTION-070** When a writer presses the mouse beside the page
  content, in the blank space left or right of it at the height of a line of
  page text or of a checklist entry, the system shall place the caret on
  that line: at its start from the left of its text, at its end from the
  right. The selection shall not be left in the chrome of a block, where no
  editor holds it.
- **FR-SECTION-116** When a writer presses the mouse right of a line of page
  text that wraps onto the next line (`FR-SECTION-070`), the system shall
  show the caret at the end of the line pressed beside, never at the start
  of the line below it.
- **FR-SECTION-072** When a writer presses the mouse on the bare box of a
  checklist row, between and around its checkbox, label, and buttons, the
  system shall place the caret in that row's entry: at its start from the
  left of the label, at its end from the right.
- **FR-SECTION-073** The system shall leave to the browser, and shall not
  place a caret under `FR-SECTION-070` for, a press on the page's scrollbar,
  a press above the first block or below the last, and a press with a finger
  or a pen. A press right of a block with no line of text at its height
  places the caret after it (`FR-SECTION-083`), and a press left of it places
  the caret before it (`FR-SECTION-090`). (Its former clause, that a press
  left of such a block is left to the browser, is superseded by
  `FR-SECTION-090`.)
- **FR-SECTION-083** When a writer presses the mouse to the right of an opaque
  block (a checklist, table, view, canvas, image, or link), in the blank space
  beside its content at the block's height, whether inside the block's frame
  (an image or a link card narrower than the page, `FR-LINK-056`) or in the
  page margin, the system shall
  place the caret after that block, shown as in `FR-SECTION-050`, so that
  Backspace or Delete removes the block (`FR-SECTION-010`). Where a line of
  text is at the press's height, such as a checklist entry, `FR-SECTION-070`
  applies instead and the caret goes to the end of that line. The browser's
  own text caret shall never be shown inside an opaque block's frame. A press
  with a finger or a pen is left to the browser.
- **FR-SECTION-115** When a press places the caret after or before an opaque
  block (`FR-SECTION-083`, `FR-SECTION-090`), the system shall show that
  caret beside the block (`FR-SECTION-050`, `FR-SECTION-089`) as soon as the
  press is taken, for a press anywhere in the blank space beside the block
  at its height, near the block or far from it, in every supported browser.
- **FR-SECTION-071** When a writer drags from a press under `FR-SECTION-070`,
  `FR-SECTION-072`, or `FR-SECTION-083`, the system shall select from that
  caret (for `FR-SECTION-083`, the position after the block) to the pointer,
  over the content and beside it alike, and shall scroll the page while the
  pointer is held at or past its top or bottom edge.
- **FR-SECTION-074** While a writer holds the mouse down on the blank space
  between two blocks of the page, the system shall keep the selection out of
  the chrome of the block below, and on release the caret shall be in the
  page text nearest to the press.
- **FR-SECTION-020** (amended by `FR-SECTION-151`) A view's source control
  shall be a chain icon on a view of every kind of block, and on a view whose
  block is gone or cannot be read (previously placed in the page gutter outside
  the view's content; moved into the inline source banner by `FR-SECTION-151`).
- **FR-SECTION-021** When a writer presses inside an opaque widget, the system
  shall leave the widget frame non-editable and shall not move focus or the
  caret to the page editor.
- **FR-SECTION-022** When a writer creates a page, the system shall start its
  title as `"📄 Untitled"` as ordinary editable text and focus the page title
  input with its placeholder text selected, so typing replaces it.
- **FR-SECTION-023** When a writer presses Enter in the page title (outside IME
  composition), the system shall save the title and move the caret to the first
  block of the page.
- **FR-SECTION-155** (DR-0101) `PageTitle` shall render a single editable
  `<input>` containing the full page title string (including any leading emoji,
  with no separate `.page-icon` field and no fabricated `'📄'` when absent);
  when writable and the title starts with an emoji grapheme, clicking or
  activating a geometry-synced overlay `<button>` positioned over the leading
  emoji shall open the emoji drawer without disrupting `DR-0085` arrow-key
  navigation, selection, copy/paste, or backspace; clearing the title to blank
  shall commit plain `"Untitled"`; typing `:` at caret `0` shall open the emoji
  drawer for the leading emoji, and typing `:` after whitespace mid-title shall
  open the emoji drawer to insert the chosen emoji at the caret.
- **FR-SECTION-156** *(heading level amended to `<h1>` by `FR-NAV-022`, DR-0109)* (DR-0101) `FolderView` shall display the folder title as a
  single unified `<h1>` without a separate `.folder-view-icon` box (and
  subfolder cards without `.folder-card-icon`), rendering any leading emoji as
  a clickable button that opens the emoji drawer for workspace admins and as
  static text for non-admins or titles without a leading emoji.
- **FR-SECTION-108** When a member presses ArrowDown without a modifier in the
  page title with no text selected, the system shall move focus to the first
  row of the page properties table while that table is expanded
  (`FR-PROP-072`), and otherwise to the first block of the page, keeping the
  caret's horizontal position when it lands in text.
- **FR-SECTION-109** When a member presses ArrowUp without a modifier at the
  top of the page's first block (on the first line of a text or heading
  block, in the first field or the first entry of an opaque block, on a
  focused image or canvas, or with the caret before that block), the system
  shall move focus to the last row of the page properties table while that
  table is expanded, and otherwise to the page title, keeping the caret's
  horizontal position when it lands in a text field.
- **FR-SECTION-110** When the system moves the caret off a block that is
  being removed (`FR-SECTION-094`, `FR-CHECK-037`, removing a whole block),
  it shall move it to a neighbouring block only, never to the page title or
  the page properties table.
- **FR-SECTION-111** ArrowLeft in the page's first block (at the start of its
  text, on a focused image or canvas, or with the caret before or after that
  block) shall never move focus to the page title or the page properties
  table.
- **FR-SECTION-112** A page shall show each block once. The blocks are a
  map from a block's id to the block and a list of ids that orders them
  (DR-0058); when the list holds an id more than once, because two people
  moved that block at once, every reader shall take its first place and
  ignore the others, an id the map holds no block for shall be skipped, and
  a block whose id is not in the list shall not be shown. Two people
  changing one block shall leave one block, with one of the two values.
- **FR-SECTION-113** Changing, removing, or inserting next to a block shall
  find the block by its id when the write is made, never by a position read
  earlier; when the block is no longer on the page, the write shall change
  nothing and report failure as a missing block does.
- **FR-SECTION-114** Moving a block shall change only its place in the
  order list, in one transaction, also for several blocks dragged together,
  so a change someone else makes to a moved block stays; it shall never
  write a block the page does not own. A structural write shall remove, in
  the same transaction, the ids the list holds more than once or holds no
  block for.
- **FR-SECTION-024** When a writer inserts a table block with a section
  command, the system shall move focus to the table's first cell.
- **FR-SECTION-127** When a writer inserts a checklist block with a slash
  command, the system shall wait for the checklist widget to mount, open its
  first draft entry, and focus that entry's label editor so typing immediately
  enters the first item.
- **FR-SECTION-025** The caret target after a block (FR-SECTION-010) shall not
  be a Tab stop; Tab from the page text shall move to the next visible control.
- **FR-SECTION-026** When a writer presses ArrowLeft or Backspace with the
  caret at the start of a text or heading block that follows an opaque block
  (a checklist, table, view, canvas, or image), the system shall move the
  caret to the position after that block, where FR-SECTION-010 applies.
- **FR-SECTION-027** When a writer presses Backspace in an empty text block
  that follows an opaque block (a checklist, table, view, canvas, or image),
  the system shall remove the empty block and place the caret after the block
  above it.
- **FR-SECTION-028** While the caret is after a block, ArrowRight or ArrowDown
  shall move it to the start of the next block and ArrowLeft or ArrowUp into
  the block's last field; after FR-SECTION-010 removes the block the caret
  shall be at the start of the next block, and the next undo shall restore the
  removed block.
- **FR-SECTION-029** An arrow key shall never add a block, a table row, or a
  checklist entry: ArrowDown past the last field of the page's last block shall
  move the caret to the position after that block, and Enter at that position
  shall add an empty text block below it.
- **FR-SECTION-050** While the caret is after a block, the system shall show it
  as a caret as tall as the block and beside the block's content, never on top
  of it, blinking as the caret in text does (`FR-SECTION-097`). For an image
  block the caret shall stand just right of the image and be as tall as the
  image, also when the image is narrower than the page, and it shall be drawn
  in the page's text color so it is as visible as a text caret.
- **FR-SECTION-097** While the caret is before or after a block, the system
  shall show the browser's own text caret there, so that it blinks at the same
  rate as the caret in text, restarts its blink when it arrives as that caret
  does, and stops blinking whenever the system's caret settings stop that
  caret; nothing typed there shall be inserted as text.
- **FR-SECTION-098** The system shall offer a caret position after a block
  only for an opaque block (a checklist, table, view, canvas, image, or link);
  the end of a text or heading block is a position in its own text, so no
  caret or hover bar shall appear beside it.
- **FR-SECTION-130** When a writer makes an unmodified single mouse press in
  the blank page space below a trailing opaque block, the system shall focus
  that block's trailing caret (`block-end-caret`), and block carets shall stack
  above neighboring block borders.

#### The caret before a block

Every opaque block has two caret positions beside it, as a character in a
line of text has: before it and after it (`FR-SECTION-010`). The keys move
between them as they move a text caret.

- **FR-SECTION-089** While the caret is before a block, the system shall show
  it as the caret after a block is shown (`FR-SECTION-050`), on the other
  side: a caret as tall as the block just left of the block's content, never
  on top of it, blinking as the caret in text does (`FR-SECTION-097`), drawn
  in the page's text color, and, for an image block, as tall as the image and
  just left of it wherever the image is aligned (`FR-IMAGE-046`). It shall not
  be a Tab stop (`FR-SECTION-025`).
- **FR-SECTION-090** When a writer presses the mouse to the left of an opaque
  block (a checklist, table, view, canvas, image, or link), in the blank space
  beside its content at the block's height, whether inside the block's frame
  (an image or a link card that is centred or aligned right) or in the page
  margin, the
  system shall place the caret before that block. Where a line of text is at
  the press's height, such as a checklist entry, `FR-SECTION-070` applies
  instead and the caret goes to the start of that line. A drag from such a
  press shall select from the position before the block to the pointer, as
  `FR-SECTION-071` specifies for a press after a block. A press with a finger
  or a pen is left to the browser.
- **FR-SECTION-091** When a writer presses Home while the caret is after a
  block or while an image block has focus, the system shall place the caret
  before that block; when a writer presses End while the caret is before a
  block or while an image block has focus, the system shall place the caret
  after that block. Home before a block and End after it shall leave the
  caret where it is, and none of these keys shall scroll the page.
- **FR-SECTION-092** While the caret is before a block, ArrowRight and
  ArrowDown shall move it into the block's first field (an image block takes
  focus, `FR-IMAGE-028`), or after the block when it has no field of its own;
  ArrowUp shall move it to the end of the block above (the last field of an
  opaque block), and ArrowLeft likewise, except that after an opaque block
  above it shall move the caret after that block. Before the page's first
  block, ArrowLeft shall leave the caret where it is and ArrowUp shall move
  focus above the page's blocks (`FR-SECTION-109`).
- **FR-SECTION-093** When a writer presses ArrowRight or Delete with the
  caret at the end of a text or heading block that is followed by an opaque
  block, the system shall move the caret to the position before that block,
  where the next Delete removes it (`FR-SECTION-094`).
- **FR-SECTION-094** When a writer presses Delete while the caret is before a
  block, the system shall remove that block and leave the caret at the start
  of the block that followed it, or at the end of the block above when none
  did; the next undo shall restore the removed block.
- **FR-SECTION-095** When a writer presses Backspace while the caret is
  before a block, the system shall act on what is above it, as Backspace does
  at the start of a line: remove an empty text block above and keep the caret
  before the block; move the caret after an opaque block above, where the
  next Backspace removes that block (`FR-SECTION-010`); move it to the end of
  a non-empty text or heading block above without removing anything; and do
  nothing before the page's first block.
- **FR-SECTION-096** When a writer presses Enter while the caret is before a
  block, the system shall add an empty text block above that block and place
  the caret in the new block.

#### Arrow keys across blocks

The arrow keys move the caret through text, through the fields of a block (its
checklist entries, table headers and cells, canvas, or image), onto the
positions before and after a block, and into the page title and properties
table. An arrow key and its opposite form a pair, and a pair always brings the
caret back, wherever it was (DR-0085).

- **FR-SECTION-134** When a writer or reader presses ArrowLeft right after
  ArrowRight moved the caret, ArrowRight after ArrowLeft, ArrowUp after
  ArrowDown, or ArrowDown after ArrowUp, and nothing else has moved the caret
  since, the system shall put the caret back where it was before that key: at
  the same place in text or in a field (including the page title and expanded
  properties rows), or before or after the same block. A run of arrow keys
  followed by their opposites shall retrace the run.
- **FR-SECTION-135** When ArrowLeft or ArrowRight moves the caret into a text
  or heading block from another block or from beside one, the system shall put
  the caret at the end of that block for ArrowLeft and at its start for
  ArrowRight, and never at the column of an earlier caret.
- **FR-SECTION-136** While the caret is after a block that is followed by an
  opaque block, ArrowRight shall move it before that block, as ArrowLeft before
  that block moves it back (`FR-SECTION-092`). (This refines, for an opaque
  block that follows, the start of the next block named in `FR-SECTION-028`.)
- **FR-SECTION-137** While the caret is after a block, ArrowLeft shall put it
  at the end of the block's last field, or before the block when the block has
  no field of its own.
- **FR-SECTION-138** A view of a text block or a heading shall have no caret
  before or after it, as the text it shows has none: the arrow keys shall move
  the caret into, through, and out of its text as through that text block.
- **FR-SECTION-139** A view shall move the caret as the block it shows does on
  the page, the same keys from the same place visiting the same places in it
  and around it (except that a writer's local table exposes editable column
  headers per `FR-TABLE-091` while a read-only table view enters its cells
  directly); nothing in a view can be changed (`FR-SECTION-080`).
- **FR-SECTION-140** While the caret is in the read-only text of a view or of a
  checklist entry whose label cannot be edited, the system shall show it as a
  blinking bar where it is, as the browser shows a caret in text that can be
  edited, and shall show a static bar when reduced motion is requested.
- **FR-SECTION-141** A run of ArrowUp and ArrowDown shall keep the column the
  run started at as the caret crosses from one block or field into another,
  as the caret keeps it from line to line within one block.
- **FR-SECTION-142** When arrow navigation moves the caret into a rich-text
  block or field (such as from a heading into a checklist entry, or back into
  page text), the system shall set the editor's selection and DOM caret to the
  target position without momentarily placing the caret at position 0 or
  reverting it to a stale editor selection.
- **FR-SECTION-143** (DR-0086, DR-0099) Every opaque page block (canvas, image,
  link, poll, map, file, math, embed, comments, table, checklist, opaque view
  blocks such as canvas, table, checklist, loading, error, and draft views, and
  unknown or failed placeholders) shall present distinct visual states for
  selected and focused:
  - When wholly covered by a page selection (such as `Ctrl+A`, `Shift+Arrow`,
    or a cross-block drag), the system shall render a translucent `Highlight`
    selection tint over the block (preserved under forced colors), shall
    suppress stray inner text selection painting, and shall not show a focus
    outline on the block.
  - When focused (and not covered by a page selection), the system shall render
    a high-contrast focus outline or border (`>= 3:1` contrast, `Highlight`
    under forced colors) without painting the selection tint.
- **FR-SECTION-144** (DR-0086) When an opaque block supports two-level keyboard
  entry (a canvas or canvas view, `FR-CANVAS-224`–`226`), its outer
  block-focused state shall participate in page arrow navigation and the page
  arrow trail (`FR-SECTION-134`), while its entered state shall capture arrow
  keys inside the block without advancing or invoking the page arrow trail
  until `Escape` returns focus to the outer block-focused level.
- **FR-SECTION-145** When a writer or reader moves vertically into a text or
  heading block from another textual block or field—including after horizontal
  movement such as `ArrowUp`, `ArrowRight`, `ArrowDown`—the system shall place
  the caret at the horizontal column matching the caret's current position on
  the target block's first or last visual line, including headings whose glyph
  metrics overflow a tight line height and sections outside the current
  viewport, without snapping to position 0 or the end of the line.
- **FR-SECTION-146** When a plain arrow sequence crosses an inline atom (such
  as a mention or document reference), an inline formatting mark boundary, or a
  soft-wrapped line start, or retraces a horizontal detour before continuing
  vertically (`ArrowUp`, `ArrowRight`, `ArrowLeft`, `ArrowDown` or `ArrowUp`),
  the system shall keep the arrow trail (`FR-SECTION-134`) and vertical caret
  column (`FR-SECTION-141`) intact without clearing the trail or adopting the
  end column of the preceding visual line.
- **FR-SECTION-152** When plain arrow keys move the caret or focus within or
  across page blocks (including text blocks, headings, views, checklists,
  tables, canvases, and retraced moves under `FR-SECTION-134`), the system
  shall synchronously bring the landed caret or focused control into the page
  scroller's visible region below the overlaying top bar without scrolling when
  it is already visible in that region and without scrolling the page downward
  when moving upward (or upward when moving downward) into an already visible
  target.

### Moving blocks with the keyboard

- **FR-SECTION-153** When a writer presses `Alt+ArrowUp` or `Alt+ArrowDown`
  (without `Shift`, `Control`, or `Meta`, and with no dialog, menu, picker,
  inline cell editor, or entered/expanded canvas active) while focus or the
  caret is on a page block—a text or heading block (including a selection
  spanning contiguous blocks), an opaque block's before/after caret, a focused
  image, a link block, an outer-focused canvas, a view block, a placeholder
  block, or a non-row control of a checklist or table block—the system shall
  move that block (or the contiguous selected blocks) one position up or down
  among the page's blocks in both the page body and the block order list
  (`FR-SECTION-114`), shall keep keyboard focus and any caret or text
  selection on the moved block(s) while revealing them below the top bar
  (`FR-SECTION-152`), shall prevent browser default handling even at the first
  or last block of the page, and shall record the move as one undoable and
  redoable step of the page's history (`FR-SECTION-011`).
- **FR-SECTION-154** When a writer presses `Alt+ArrowUp` or `Alt+ArrowDown`
  inside a writable checklist entry row (`FR-CHECK-094`), a writable checklist
  draft row, a writable table cell or row reorder grip (`FR-TABLE-024`), an
  inline table cell editor, an entered or expanded canvas (`FR-SECTION-144`,
  `FR-CANVAS-225`), or a block object inside a canvas, or when a reader
  presses `Alt+ArrowUp` or `Alt+ArrowDown` on a read-only page, the system
  shall not move the enclosing page block.

### Contents panel

The contents panel is opened by the **Contents** icon toggle on the right side
of the top bar (mirroring the sidebar toggle on the left) and displays the list
of headings in a right-hand panel. `FR-SECTION-013` names what it lists.

- **FR-SECTION-099** When a member chooses an entry in the contents panel, the
  system shall scroll the page to that entry's heading and briefly highlight
  its block, and shall leave the caret and keyboard focus where they were.
- **FR-SECTION-100** The contents panel shall list only headings with text in
  the page's own text and heading blocks, and shall not list a heading shown
  by a view, a heading elsewhere on the screen such as the properties panel,
  or a heading without text. While the page has no such heading, the system
  shall not show the **Contents** toggle or panel.
- **FR-SECTION-101** While the contents panel is open, the system shall mark
  one entry, for both sight and assistive technology: the entry the member
  chose, until the page has finished scrolling to its heading or the member
  scrolls the page; after the
  member moves the caret or focus in the page, the last heading at or before
  it; and otherwise, and once the page scrolls, the last heading at or above
  the top of the page view.
- **FR-SECTION-102** *(amended by `FR-NAV-016`, `FR-NAV-018`, DR-0097, DR-0098)* When a member chooses an entry in the contents panel, the
  system shall name that entry's owning block UUID in the page's route
  (`#/p/<page-id>/b/<block-id>`, `FR-NAV-018`), also when the caret was in the
  page text before the choice.
- **FR-SECTION-103** The contents panel shall indent and emphasise each entry
  by its heading's level relative to the highest heading level on the page,
  so that the entries of the highest level are flush and strongest.
- **FR-SECTION-104** On a narrow screen, where the sidebar and the contents
  panel open as drawers over the page, the system shall keep at most one of
  them open: opening either shall close the other.
- **FR-SECTION-105** On a narrow screen, while the contents panel is open, it
  shall reach the window's right edge, over the page's scrollbar, and the
  page shall not scroll under it.
- **FR-SECTION-147** On desktop viewports where the page scroller uses overlay
  scrollbars, the **Contents** panel (when open, with no floating rail rendered
  while collapsed) and beside-content mouse handling (`FR-SECTION-073`) shall
  leave the page's vertical scrollbar unobstructed and unhandled by the page,
  so pointer clicks and drags along the scrollbar scroll the page natively
  without calling `preventDefault()` or moving focus or the caret.
- **FR-SECTION-148** (amended by `FR-SECTION-149`) On a page view, the top bar's right side shall keep only
  the **Contents** toggle (mirroring the sidebar menu button on the left), the
  page action buttons (Copy link, Share, Automations, Offline cache, Move to
  trash) shall render in the page metadata area after the author/updated
  details and above the properties table, click-opened menus shall anchor below
  their triggering button instead of overlapping it, and on desktop the open
  **Contents** panel shall layer below menus (`--z-toc` < `--z-menu`).
- **FR-SECTION-149** In the page metadata action row (`FR-SECTION-148`), the
  **Copy link** action shall render in the first position before **Share**,
  **Automations**, **Offline cache**, and **Move to trash**, with increased top
  spacing (`24px`) separating the action row from the author/updated metadata
  lines above it.
- **FR-SECTION-150** On desktop viewports (wider than `860px`), opening the
  **Contents** panel shall expand a full-height right column in the application
  shell that pushes both the top bar and the page scroller inward, mirroring the
  left sidebar (including floating card padding, `--shell-gap`, border,
  `--sidebar-radius`, and `--sidebar-shadow` under floating-pane themes), while
  narrow viewports (`<= 860px`) shall keep the overlay drawer below the top bar
  (`FR-SECTION-104`, `FR-SECTION-105`).
- **FR-SECTION-157** The open **Contents** panel header shall display the label
  `Contents` instead of duplicating the page title.
- **FR-SECTION-106** When a member presses Ctrl+] on a page that has headings,
  wherever focus is, the system shall open a collapsed contents panel and move
  focus to the entry for the current section: the section that holds the caret
  while the caret is in view, otherwise the entry marked for the page view
  (`FR-SECTION-101`). It shall collapse an open panel that has focus and
  return focus, with the caret, to where it was before the panel opened—unless
  the member jumped to a heading via the panel (`FR-SECTION-099`), in which
  case closing focuses the **Contents** toggle in the top bar without scrolling
  back to the previous heading. The toggle shall name the shortcut. Escape in
  the panel shall collapse it and return focus the same way.
- **FR-SECTION-107** While focus is on a contents entry, ArrowDown and
  ArrowUp shall move focus to the next and previous entry, Home and End to
  the first and last, and Enter shall choose the entry (`FR-SECTION-099`).

### Undo and redo

- **FR-SECTION-051** When a writer presses the undo shortcut anywhere on a
  page, the system shall take back that writer's most recent change on the
  page, whichever text field or block it was made in, and shall do so again
  for each further press, for at least 30 changes.
- **FR-SECTION-052** When a writer presses the redo shortcut, the system shall
  reapply the changes taken back, most recently undone first; a new change
  shall discard the changes that could still be redone.
- **FR-SECTION-053** Undo and redo shall affect only the changes made by the
  writer who presses the shortcut in this session: text, entries, and order
  that other writers changed in the meantime shall stay as they are.
- **FR-SECTION-066** When the browser itself asks to undo or redo while the
  caret is in page text or a checklist entry (its Edit menu, not the keyboard
  shortcut), the system shall undo or redo as the shortcut would
  (`FR-SECTION-051`, `FR-SECTION-052`).
- **FR-SECTION-054** When a writer of the page activates a view's source
  control, the system shall open the source picker for that view with its
  current page and block selected; choosing another page and one of its
  blocks shall point that view block at the new block in place, keeping the
  view's position on the page. A reader of the page shall get no source
  control.
- **FR-SECTION-055** When a writer undoes a change of a view's source, the
  system shall point the view back at its previous source, and redo shall
  point it at the new one again.
- **FR-SECTION-056** Linking or re-linking a view shall leave every other
  block of the page, including its checklists and their entries, unchanged.

### Views

- **FR-SECTION-077** A view shall show exactly one block of another page, the
  one chosen for it, so that one of several checklists, tables, canvases, or
  text blocks of a page can be viewed on its own. Its block may be a text
  block, a heading, a checklist, a table, or a canvas, and shall not be
  another view.
- **FR-SECTION-078** When a writer chooses a page in a view's source picker,
  the system shall list that page's blocks in page order, except its views,
  each with a preview of what the view would show: the start of a text block,
  a heading's text and level, a checklist's first entries with their checked
  state, a table's column names and first rows, and a canvas's objects drawn
  small. The writer shall be able to choose a block by pointer and by
  keyboard, and the block the view shows shall be marked as chosen.
- **FR-SECTION-079** While a view is on the page, the system shall show the
  current content of its block, and shall update the view without a reload
  when that block's content changes on its own page.
- **FR-SECTION-080** A view shall present its block read-only to every user,
  including a writer of the source page: text cannot be edited, checklist
  entries cannot be changed (`FR-CHECK-046`), table cells cannot be edited
  (`FR-TABLE-058`), and canvas objects cannot be added, moved, changed, or
  removed, while text can still be selected and copied, references opened,
  and a canvas panned and zoomed.
- **FR-SECTION-081** When a view's block has been removed from its page, or
  the viewer cannot read that page, the system shall say so in the view's
  place and keep the view's source control, so a writer can choose another
  block.
- **FR-SECTION-082** A view's source picker shall offer as source pages only
  the pages of the workspace other than the open one, and not the documents
  that are parts of a page: a checklist's list or entries, a canvas's
  objects, or a table's rows.
- **FR-SECTION-117** When a view's block is a checklist whose entries are
  blocks of its page (DR-0060), the system shall show those entries in their
  order on that page, each with its checked state and label, and an entry
  that points at a page with that page's label and checked state. The view
  shall hold only the page and the block it names, and no entry of its own:
  an entry added to, removed from, or moved in that checklist on its page
  shall appear, disappear, or move in the view and its preview without a
  reload, and so shall a change to an entry's checked state or label. When
  that checklist is removed from its page, the view shall show no entries
  and say so in its place (`FR-SECTION-081`). A checklist that names a list
  document of its own keeps showing that list's entries.
- **FR-SECTION-128** (amended by `FR-SECTION-151`) Every live view block shall
  show a subtle resting source indicator and, when its source page is readable,
  an **Open source page** action on the view chrome and inside the view source
  picker; non-table views shall not carry `table-block` styling. (Gutter source
  control placement superseded by inline banner placement in `FR-SECTION-151`.)
- **FR-SECTION-151** (amends `FR-SECTION-020`, `FR-SECTION-128`) Live view
  blocks shall omit the separate left-gutter chain button; instead, the leading
  chain icon in the view's inline source banner (`.view-block-source`) shall
  serve as the **Change view source** button for page writers (`pageCanWrite`)
  — opening the view source picker anchored directly to that chain button — and
  as a non-interactive decorative icon for read-only viewers, while the
  adjacent **Open source page** button shows only the source page title and
  navigation cue (`↗`) without a duplicate chain icon.
- **FR-SECTION-129** Read-only views shall suppress misleading editing cues:
  read-only table view cells shall not expose `role="button"` or place
  non-interactive cells in the Tab order, read-only table views shall hide
  pointer column-resizer handles, and read-only checklist views shall suppress
  interactive row hover highlights.
- **FR-SECTION-131** The view source picker shall stack above passive editor
  autocomplete pickers (`--z-drawer`), stay clamped below the sticky top bar
  without clipping its dropdown, and show inline explanatory help text
  associated with **Unlink** when unlinking is offered.
- **FR-SECTION-132** When a writer manually activates **Load preview** on a
  link block and no preview can be fetched, the page shall show a concise
  inline status message on that block indicating the preview is unavailable.
- **FR-SECTION-133** (DR-0060 stage 3) When a view's block is a table whose
  columns and rows are blocks of its page (DR-0060 stage 3), the system shall
  read those `column` and `row` blocks and their cell fields live from the
  viewed page's stream in their order and present them read-only
  (`FR-TABLE-058`) without opening per-row subscriptions or reading legacy
  `block.table` (`FR-TABLE-106`): a column or row added, removed, reordered, or
  edited on the source page shall appear, disappear, move, or update in the
  view and its preview without a reload, and when that table is removed from
  its page, the view shall show no rows and say so in its place
  (`FR-SECTION-081`).

### Copying, removing, and pasting whole blocks

  *Its clause on an entry that points at a page is withdrawn with
  `FR-CHECK-091` (DR-0068): one stored before reads as a plain entry
  (`FR-CHECK-092`).*
- **FR-SECTION-057** When a user copies or cuts a selection that spans more
  than one block, the system shall put the selected blocks on the clipboard in
  page order with their boundaries: the selected part of each text or heading
  block, the selected entries of each checklist, and each table or view that
  the selection wholly covers. A text or heading block the selection only
  touches at an edge, holding none of its content, shall not be among
  them. It shall also provide the selection as plain text.
- **FR-SECTION-058** When a writer cuts a selection, or presses Backspace or
  Delete over it, the system shall remove every block the selection wholly
  covers, whether text, heading, checklist, table, or view. When the selection
  covers the whole page, the system shall leave one block: a text block,
  emptied and holding the caret, or the first block of a page that has no
  text. The undo shortcut used directly afterwards shall restore every
  removed block with its content at its former place, and the removal shall
  stay in the page's undo order (`FR-SECTION-051`), so the blocks can still
  be restored after the writer went on editing.
- **FR-SECTION-068** When a writer cuts a selection that reaches from outside
  a checklist of the page into it and holds every entry of that checklist
  with its whole label, the system shall remove the checklist as a block the
  selection wholly covers (`FR-SECTION-058`), and shall not leave it in place
  without entries.
- **FR-SECTION-059** When a writer pastes blocks copied under
  `FR-SECTION-057` into page text, the system shall rebuild them as blocks
  at the block that holds the caret (placed under `FR-SECTION-075`), in the
  copied order, and shall replace
  that block when it is empty and still empty once the pasted blocks exist: text as text blocks, checklist entries as a
  checklist of the page with entries independent of the copied ones
  (`FR-CHECK-040`, `FR-CHECK-041`), a table as a table with its own copies of
  the rows the copied table owned, and a view as a view of the same source.
- **FR-SECTION-075** When a writer pastes blocks under `FR-SECTION-059`, or
  checklist entries copied inside a checklist, with the caret inside the
  text of a block, the system shall divide that block at the caret and place
  the pasted blocks between its two parts; with the caret at the start of
  the block's text it shall place them before the block, and with the caret
  at its end, after it. One undo shall take the pasted blocks away and join
  the two parts again.
- **FR-SECTION-076** When a writer adds a checklist, a table, or a view with
  a command typed in the text of a block, the system shall place the new
  block where the command was typed, as `FR-SECTION-075` places a pasted
  block: between the text before it and the text after it, before the block
  when nothing precedes the command, after it when nothing follows, and in
  place of the block when the command was all it held. One undo shall take
  the new block away and join the text again.
- **FR-SECTION-063** When a paste carries blocks or checklist entries in the
  app's own clipboard formats, the system shall store from their HTML only
  what the page editor itself can produce: its text structure, formatting,
  references, and mentions. It shall drop every other element and attribute,
  shall run nothing the clipboard content names, and shall not take an
  entry's plain text as markup.
- **FR-SECTION-065** When a writer redoes a removal under `FR-SECTION-058`
  that was undone, the system shall remove the same text and the same blocks
  again, and a further undo shall restore them once more.
- **FR-SECTION-064** When the browser does not deliver copy, cut, or paste
  events to the page, the system shall give the copy and cut keyboard
  shortcuts, and a paste into page text or a checklist entry, the same result
  as when the events are delivered.
- **FR-SECTION-088** When the browser refuses the page permission to write
  the clipboard (an app that embeds the page, or the member, has denied
  it), the copy and cut keyboard shortcuts shall copy and cut through the
  browser's own copy and cut, with the same plain text and the app's own
  formats on the clipboard as when the page may write it.
- **FR-SECTION-067** When the browser does not deliver a paste event, the
  system shall paste into page text or a checklist entry without asking the
  browser for access to the clipboard, whether the paste was started with the
  shortcut or from the browser's menu, and shall leave the caret in the text
  it was in.
- **FR-SECTION-060** When a writer undoes that paste, the system shall remove
  the pasted blocks and bring back a block the paste replaced; redo shall
  paste them again.

### Cutting across blocks

- **FR-SECTION-030** When a writer cuts a selection that spans page text and
  one or more opaque blocks, the system shall remove the selected page text:
  it shall delete the selected part of a text or heading block that holds an
  end of the selection and shall remove each text or heading block that lies
  wholly inside the selection.
- **FR-SECTION-031** When a writer cuts a selection that reaches into a
  writable checklist from outside it, the system shall remove that checklist's
  wholly selected entries and the selected part of its partly selected labels,
  as `FR-CHECK-004` specifies for a cut inside the checklist.
- **FR-SECTION-032** When a writer cuts a selection that reaches into a table
  or a view without covering the whole block, the system shall leave that
  table or view unchanged; a cut never changes the content a table's rows or a
  view's source hold. A block the selection wholly covers is removed as
  `FR-SECTION-058` specifies.
- **FR-SECTION-033** When a writer uses the undo shortcut directly after a cut
  that removed checklist entries or spanned page text and opaque blocks, the
  system shall restore everything that cut removed in one step.
- **FR-SECTION-034** When the system removes page text for a cut that starts
  in page text and spans opaque blocks, it shall place one collapsed caret
  where the selection started.

### Touch scrolling

- **FR-SECTION-035** When a touch on the page moves before it lifts, the
  system shall leave the current text selection and keyboard focus unchanged,
  wherever on the page the touch started.
- **FR-SECTION-036** When a touch on page text or a checklist label lifts
  without moving, the system shall place the caret at the touched position.
- **FR-SECTION-062** When a touch on a view lifts without moving, the system
  shall not move the page caret into the text beside the view: a view is
  read-only (`FR-CHECK-046`), so it has no caret of its own to place.

### Blocks the page cannot draw

Any writer may store any value in a block (DR-0067); the page reads every
block tolerantly and lets one block cost only itself.

- **FR-SECTION-118** When a page holds a block of a type this app does not
  draw, the system shall keep the block as stored and show in its place a
  placeholder naming its type; the block shall move with the page, be
  arranged, and be removed as any other block, and shall never be drawn as a
  block of another type.
- **FR-SECTION-119** When drawing a block of the page fails, the system shall
  show in its place a placeholder naming the block's type, keep the block's
  place, carets, and arrangement, draw every other block of the page, and log
  the error once for that block.
- **FR-SECTION-120** When a name of a page block that the app owns (`value`,
  `level`, `view`, `table`, `canvas`, `image`, `link`) holds a value of
  another type, or is missing, the system shall show the block with that
  name's zero value and leave the stored value as it is; a change to the
  block shall write only the names it edits and keep every name the app does
  not own.
  *With DR-0060 stage 3 (`FR-TABLE-106`, `FR-TABLE-107`), a `table` block no
  longer reads `table` from its record; its columns and rows are read tolerantly
  from its child `column` and `row` blocks.*
- **FR-SECTION-121** Rich text read from a block's field or from a referenced
  value shall be untrusted: the system shall parse it in an inert document,
  never in an element of the page, show it only through the editor's schema,
  and never set it as the HTML of a page element, so markup with handlers
  stored in it never runs.

Remove on a placeholder removes the block as Delete after the block does
(`removeBlockAtEnd`), so the undo shortcut brings it back; the caret first
lands in a neighbouring block (`FR-SECTION-110`). A reader sees no Remove.
A block whose drawing failed is tried again when the page is drawn again.
A checklist's rows follow the same rules (`FR-CHECK-074`, `FR-CHECK-075`).

### Text blocks stored once (DR-0068)

`FR-SECTION-125` is accepted with DR-0068 package 5 step 5d-2, and
`FR-SECTION-123` and `FR-SECTION-126` are withdrawn (legacy data is reseeded).
`FR-SECTION-122` and `FR-SECTION-124` remain proposed. When they are accepted,
`FR-SECTION-120` no longer lists `value` and `level` among the names a text or
heading block's record owns, `FR-SECTION-121` reads rich text through the core's
parser instead of an inert HTML document (a field or a value holding HTML is
literal text), and `FR-SECTION-077` and `FR-SECTION-117` read a viewed
block's text and labels as `FR-SECTION-124` says.

- **FR-SECTION-122** (proposed, DR-0068) A text or heading block's content
  shall come from the page body alone; the block's record shall hold no
  copy of it, and adding a text or heading block shall write its place in
  the body in the same update.
- **FR-SECTION-125** (DR-0068) A heading's level shall come from
  its heading element alone, for the editor and for every reader of it.
- **FR-SECTION-123** (DR-0068) When a page's body was stored
  before the current format (under its old root and names), the system
  shall open the page, accept edits to its text and heading blocks, and
  neither block the page nor ask the member to reload because of that body.
  *Withdrawn: legacy data is reseeded (DR-0068, "Settled with package 5
  step 5d-2").*
- **FR-SECTION-126** (DR-0068) When a page's body was stored
  before the current format, its text and heading blocks shall show empty
  until written, whatever copy their records hold.
  *Withdrawn: legacy data is reseeded (DR-0068, "Settled with package 5
  step 5d-2").*
- **FR-SECTION-124** (proposed, DR-0068) Every reader of a text or heading
  block's content outside the editor (a view and its preview, the contents
  panel, a reference's label, the plain text an automation reads) shall read
  it from the page body's stored tree through the core, never from HTML.

### Withdrawn requirements

- `FR-SECTION-001` (section drag preview from an arrangement grip) and
  `FR-SECTION-005` (arrangement mode renders every section as its own block)
  were withdrawn with the section-arrangement UI. DR-0014 supersedes the
  layout decision. Grip drag previews remain covered by `FR-DRAG` for
  checklist rows, table rows, and table columns.
- `FR-SECTION-009` (move a block by its left-gutter grip) was withdrawn with
  the section grip. Touch drags still use the shared hold path in `FR-DRAG`.

## Out of scope

- Where a dropped block lands and how the drop slots are rendered.
- Block content editing, slash commands, and the per-kind block editors.
- Making checklist labels or table cells part of the page document; DR-0013
  keeps them as opaque widgets.
- Removing table rows, table cell text, or view content with a cut that spans
  blocks (`FR-SECTION-032`).
- Redoing, as one step, a cut that also took entries out of a checklist it
  only partly covered: the page text and blocks are one step and the checklist
  entries another.
- A copy started from the browser's own menu while the browser withholds
  clipboard events (`FR-SECTION-064`): nothing announces it to the page, so
  it stays the browser's copy of the rendered text (DR-0025).
- Splitting a text block at the caret for a paste under `FR-SECTION-059`: the
  pasted blocks land after the block that holds the caret, as a pasted
  checklist does (`FR-CHECK-007`).
- A paste while the caret is before a block (`FR-SECTION-089`) lands right
  after the block above, which is the same place; before the page's first
  block it lands after that block, as with the block focused
  (`FR-IMAGE-027`).
- Typing a character while the caret is before or after a block: it changes
  nothing.

## Acceptance criteria

- `FR-SECTION-002` — `PageSections.flow.browser.test.ts` asserts that text,
  headings, and a checklist render in one `[data-flow-editor]` in page order;
  the live app opens a page through the `text:body` fragment.
- `FR-SECTION-003` — `PageSections.flow.browser.test.ts` asserts the checklist
  widget sits behind a non-editable frame and that updating a label in the
  widget leaves the page editor document untouched.
- `FR-SECTION-004` — `PageSections.selection.browser.test.ts` selects from a
  text block into checklist labels and back out to a later text block.
- `FR-SECTION-006` — `PageSections.selection.browser.test.ts` cuts a range
  across the boundary and asserts the clipboard gets the selected text.
- `FR-SECTION-007` — `PageSections.selection.browser.test.ts` copies a range
  across a widget and verifies that its reference target stays in the HTML.
- `FR-SECTION-008` — `PageSections.test.ts` asserts the page renders no
  arrangement entry point; `crdtConflict.test.ts` and `crates/planrs-crdt/tests/conflicts.rs`
  assert block order is array order and concurrent block edits converge.
- `FR-SECTION-010` — `PageSections.test.ts` focuses the trailing caret and
  presses Backspace, asserting the block handler runs; the live app removes the
  block and places focus back in the previous block.
- `FR-SECTION-011` — the live app toggles a checklist entry and uses
  `Ctrl+Z`/`Ctrl+Shift+Z`; the same history covers block moves and deletes.
- `FR-SECTION-012` — the checklist clipboard test and the live app paste
  entries carrying item references; toggling one block updates the shared item
  document seen by the other block.
- `FR-SECTION-013` — `PageToc.browser.test.ts` renders the page editor and
  lists its heading block and the `h2` and `h3` inside a text block, in page
  order with their levels, and follows a heading renamed by typing;
  `PageToc.test.ts` covers the same on the editor's DOM shape. Seeded pages
  store headings as `<h1>`–`<h3>` inside text blocks. Running app: the
  **Contents** panel of the seeded "Feature tour" lists its five `h2`
  headings.
- `FR-SECTION-099` — `PageToc.test.ts` asserts an entry opens its heading's
  owning block UUID and scrolls directly to the chosen heading element (the
  second heading of a block included) without focusing the page editor;
  `PageToc.browser.test.ts` lists and resolves headings across heading and text
  blocks. Running app: choosing the last entry of "Feature tour" scrolls its
  heading into view with the caret left unchanged.
- `FR-SECTION-100` — `PageToc.test.ts` leaves out a properties-panel heading,
  a heading inside a view block, a heading outside the page, and an empty
  heading, and reports `available: false` (rendering no panel) for a page whose
  text has none; `Topbar.test.ts` hides the **Contents** toggle when
  `tocAvailable` is `false`.
- `FR-SECTION-101` — `PageToc.test.ts` moves the mark from the reading-line
  entry to the heading before the caret, with `aria-current="location"`, and
  keeps a chosen entry marked through the scroll it starts until that scroll
  ends, and follows the reading line again once the member turns the wheel;
  `PageToc.browser.test.ts` keeps the mark on a heading while typing in it
  and moves it when the caret moves to a later block.
- `FR-SECTION-102` — `presence.svelte.test.ts` takes focus out of the page
  text to an entry, opens the entry before the focus change's clear runs,
  and asserts the route focus stays the entry's owning block UUID and the
  heading was scrolled to without taking focus. Running app: with the caret in
  the page text, choosing "Offline first" leaves `#/p/<page-id>/b/<block-id>` in
  the URL.
- `FR-SECTION-103` — `PageToc.test.ts` lists a page whose headings start at
  `h2` with its `h2` entries flush and strongest and its `h3` entry one step
  in; the first test keeps `h1`, `h2`, and `h3` at three steps.
- `FR-SECTION-104` — `PageToc.test.ts` closes the open contents on a narrow
  screen when the sidebar drawer opens, without changing the desktop
  preference, and keeps it open on a wide one; `layout.svelte.test.ts`
  closes the sidebar drawer when the contents opens (`noteContentsState`).
  Running app (390-pixel frame): the open sidebar's backdrop covers the top bar
  and contents drawer.
- `FR-SECTION-105` — `PageToc.browser.test.ts` opens the contents in a
  390-pixel window over a page that scrolls and asserts the drawer reaches
  the window's right edge and the page's scroller stops scrolling until the
  drawer closes.
- `FR-SECTION-106` — `PageToc.test.ts` puts the caret in the second section
  and presses Ctrl+]: focus moves to that section's entry; Ctrl+] again
  collapses the panel and puts focus and the caret back; the open preference
  follows, a plain `]` does nothing, and Escape returns focus the same way;
  `Topbar.test.ts` verifies the **Contents** toggle carries
  `aria-keyshortcuts="Control+]"`. `PageToc.browser.test.ts`
  does the same on the page editor with a real keyboard.
- `FR-SECTION-107` — `PageToc.test.ts` moves focus with ArrowDown, ArrowUp,
  Home, and End and stops at the ends; `PageToc.browser.test.ts` presses
  Ctrl+], ArrowUp, and Enter on the page editor and asserts the entry above
  the caret's section is chosen.
- `FR-SECTION-014` — the live app unlinks a copied checklist block, toggles the
  clone, and the original block keeps its previous checked value; the server
  test `cloning_preserves_source_author_and_direct_relations` covers authorship
  and grant copying. `viewSource.test.ts` offers Unlink only while the view
  shows a checklist the writer can write, and unlinks that block's list
  (`unlinkChecklistBlock` in `checklistPaste.ts` turns the view into a
  checklist block naming the clone, DR-0037); for a checklist of entry
  blocks it offers Unlink to a writer of the page who reads the source, and
  not without either or for a view on a canvas (`viewSourceCanUnlink`);
  `checklistPaste.test.ts` copies the entries into the page
  (`FR-CHECK-045`).
- `FR-SECTION-015` — `PageSections.test.ts` asserts a rendered page has no
  `[data-page-block-handle]` and no left drag rail.
- `FR-SECTION-016` — the live app types into a collaborative page and asserts
  the text survives a reload; `web/src/lib/collab/updateBatcher.test.ts` proves
  a keystroke burst becomes one merged fragment update.
- `FR-SECTION-017` — `PageSections.flow.browser.test.ts` renders a collaborative
  page without a collaboration document and asserts the body shows the loading
  placeholder instead of an editor.
- `FR-SECTION-018` — `widgetFrameWhitespace.browser.test.ts` turns a widget frame
  editable and asserts a table row keeps its height while the frame keeps normal
  whitespace.
- `FR-SECTION-019` — `PageSections.selection.browser.test.ts` drags a selection
  from page text into a checklist and asserts the visible range grows without
  collapsing back to the checklist's own text.
- `FR-SECTION-061` — `PageSections.selection.browser.test.ts` gives the page
  margins and drags with a real mouse: from a checklist entry out into the
  left margin and up, asserting the selection takes each line above in turn,
  never shrinks, and does not change while the pointer wiggles in the margin;
  and from page text up the right margin, asserting it ends after the entry
  beside the pointer. Verified in the running app at 1200px: in either margin
  the selection grows line by line where it used to freeze, and it grows
  while the page scrolls under a pointer held at the top
  (`extendSelectionBesideContent` in `pageSelectionBridge.ts`,
  `selectionPointNear` in `selectionStops.ts`).
- `FR-SECTION-069` — `PageSections.selection.browser.test.ts` puts a fixed
  bar over the first paragraph, drags with a real mouse from a checklist
  entry below onto the bar above a word in the middle of the covered line,
  and asserts the selection starts at that word, holds neither end of the
  paragraph beyond it, and returns to the same end when the pointer moves
  along the bar and back. Verified in Firefox 161 against the running app at
  1200×700 with real pointer input and the selection sampled every frame:
  dragging up from page text and from a checklist entry onto the top bar and
  on to the top edge, the selection only grows, where its end used to
  alternate between the pointer's place and the end of the covered block
  (`caretByLayout` in `selectionStops.ts`).
- `FR-SECTION-070` — `PageSections.selection.browser.test.ts` gives the page
  margins and presses with a real mouse: in the left margin beside a
  checklist entry whose editor last had its caret at its end, asserting the
  entry has focus and a typed key lands in front of its text; in the right
  margin beside it, asserting the key lands after its text; and in the left
  margin beside a paragraph, asserting the key lands at the start of that
  line. Verified in Firefox 161 against the running app on the seeded
  "Welcome to planrs" page, pressing at every pixel row from the last line
  of the paragraph to the first checklist entry in thirteen columns: in the
  margins and on the strip between the checkbox and the label the caret is
  in the entry or in the paragraph, where the selection used to rest in the
  row's checkbox label; the checkbox and the row's buttons still take their
  own presses (`placeCaretBesideContent` in `pageSelectionBridge.ts`,
  `PLACE_CARET_EVENT` in `richTextSelection.ts`).
- `FR-SECTION-116` — `PageSections.selection.browser.test.ts` ("caret at the
  end of a wrapped line") wraps a paragraph in a narrow column and presses
  with a real mouse in the right margin beside every line but the last; it
  asserts the caret is collapsed after the line's last word, before the space
  the line wraps at, and that every box the caret may be drawn in is on the
  pressed line, and that a typed key goes on that word. Without the change
  the caret was after the space, also the start of the next line, where
  Chromium 152 drew it (`lineEndOnItsLine` in `selectionStops.ts`,
  `placeCaretBesideContent` in `pageSelectionBridge.ts`).
- `FR-SECTION-072` — `PageSections.selection.browser.test.ts` presses the
  strip between the checkbox and the label of a row whose editor last had
  its caret at its end, and asserts the entry has focus and a typed key
  lands in front of its text. Verified in Firefox 161 against the running
  app in the same grid of presses as `FR-SECTION-070`.
- `FR-SECTION-073` — `PageSections.selection.browser.test.ts` presses the
  blank space above the first block and asserts a typed key changes none of
  the page's text. Verified in Firefox 161 against the running app: a press
  on the page's scrollbar arrives on the box that scrolls the page, is left
  to the browser, keeps the standing selection, and scrolls. A press in the
  margin left of a block is covered under `FR-SECTION-090`.
- `FR-SECTION-083`, `FR-SECTION-050` (image) —
  `PageSections.selection.browser.test.ts` presses with a real mouse right
  of a table, a view, a canvas, an image, and a checklist with no entries
  in the page margin, and right of an image narrower than the page inside
  its frame; it asserts the caret after that block has focus with the only
  selection collapsed inside the caret itself, none left in the block's
  content (`FR-SECTION-097`), and that Backspace or Delete
  there asks to remove that block (`onRemoveBlockEnd`, the app's
  `removeBlockAtEnd`, whose undo `FR-SECTION-028` covers). A press right of
  a checklist entry puts the caret at the end of the entry
  (`FR-SECTION-070`). For the narrow image it asserts the bar starts within 6px right
  of the image and spans the image's height, and that the browser's caret
  there takes the page's text color in the light and dark schemes and
  `CanvasText` under forced colors, still 2px wide (`placeCaretBesideBlock` in
  `pageSelectionBridge.ts`, `.block-end-caret` in `app.css`). Running-app
  check: the undo shortcut after that Backspace restores the block.
- `FR-SECTION-115` — `PageSections.selection.browser.test.ts` ("shows the
  caret after a block from the press itself") widens the right margin to
  320px and presses with a real mouse 16px right of a table, a view, a
  canvas, a narrow image, and an empty checklist, and 10px from the margin's
  far edge; when the page has handled each press (a `mousedown` listener on
  the window after the page's own), it asserts the caret after the block has
  focus and holds the only, collapsed selection, so the browser draws its
  caret there without putting back a selection by itself. Headless Chromium
  puts a cleared selection back before the button is let go and so hid the
  defect; Chromium 152 in the OpenCode desktop app does not, and showed no
  caret after any press beside a block but one on the caret's own bar
  (`placeCaretBesideBlock` in `pageSelectionBridge.ts`, `showBlockCaret` in
  `blockCaret.ts`). Running-app check (that Chromium, 1306px wide, All
  features page): presses far right of the link, the views, the table, and
  the canvas each focus the caret after the block with the selection in it.
- `FR-SECTION-089`–`FR-SECTION-096` — `PageSections.selection.browser.test.ts`
  (`PageSections caret before a block`) presses with a real mouse in the
  frame left of a centred image and asserts the caret before it has focus
  with the only selection collapsed inside it (`FR-SECTION-097`), its bar
  stands within 6px left of the image and
  spans its height, and it is no Tab stop (`FR-SECTION-089`,
  `FR-SECTION-090`); End and Home move between the carets after and before
  the block, a second End or Home stays, and the page does not scroll
  (`FR-SECTION-091`); ArrowRight focuses the image, ArrowLeft returns before
  it and then to the end of the text above (`FR-SECTION-092`); ArrowRight at
  the end of that text comes back before the image (`FR-SECTION-093`);
  Enter asks for a text block above it (`FR-SECTION-096`). Backspace there
  removes an empty text block above and keeps the caret; Backspace and
  ArrowLeft after a canvas above move after it, and before the first block
  ArrowLeft and Backspace keep still while ArrowUp moves to the page title
  (`FR-SECTION-095`, `FR-SECTION-092`, `FR-SECTION-109`). Delete at the end of the text above steps before the
  image, the next Delete removes it, and the caret goes on at the start of
  the text below (`FR-SECTION-093`, `FR-SECTION-094`). The same file presses
  in the left margin beside a table, a canvas, an image, and an empty
  checklist and asserts the browser takes no press, the caret before each
  block has focus, and Delete asks to remove it; a press left of a checklist
  entry puts the caret in that entry (`FR-SECTION-090`, `FR-SECTION-070`).
  `ImageBlock.browser.test.ts` presses ArrowLeft, Home, and End on a focused
  image (`FR-SECTION-091`). Running-app check (Chromium, 1280px): a press
  left of a centred image, End, Home, ArrowRight, ArrowLeft, Enter (a line
  above, caret in it), Delete and its undo (`placeCaretBesideBlock` in
  `pageSelectionBridge.ts`, `blockStartKeydown` in `pageBlockCaretNav.ts`,
  `focusBlockStartAfter` in `RichTextEditor.svelte`, `addSectionBefore` in
  `pageSectionMutations.ts`, `.block-start-caret` in `app.css`).
- `FR-SECTION-071` — `PageSections.selection.browser.test.ts` drags down the
  left margin from beside a paragraph to beside the second checklist entry
  and asserts the selection holds the paragraph and the first entry and
  stops before the second, and drags from the margin into a paragraph and
  asserts the selection ends at the pointer inside its text. Verified in the
  running app: a drag up the margin held at the top edge scrolls the page to
  its top with the selection reaching the first heading (Firefox 161), and
  one held at the bottom edge scrolls it to its end (Chromium and Firefox).
  For an `FR-SECTION-083` press, the same file drags with a real pointer
  from right of a table into the paragraph below and asserts the selection
  starts right after the table and reaches into the paragraph.
- `FR-SECTION-084` — `PageSections.selection.browser.test.ts` drags with a
  real pointer from a paragraph above an image, and from one below it, to
  heights above, inside, and past the image, at each height left of the
  image, over its left and right halves, in the blank space right of it, and
  in the right margin, and asserts the image is in the selection exactly
  when the end is past it by the rule (before it from the left, after it from
  the right); the same with a real canvas.
- `FR-SECTION-085` — `PageSections.selection.browser.test.ts` double-clicks
  with a real pointer in the left and right margins beside a paragraph,
  beside an image, and beside empty space on a page whose first block is an
  image, and asserts the selection holds only the word at that line (or the
  caret after the block), and no image block is marked selected.
- `FR-SECTION-086` — `PageSections.selection.browser.test.ts` drags with a
  real pointer from the right margin, and from inside a paragraph, upwards
  across paragraphs, blocks, and the gaps between them (in the content and
  in the margin), records the selection after every `selectionchange` and
  animation frame, and asserts it never collapses, never shows no highlight,
  and never loses its anchor on the way.
- `FR-SECTION-087` — `PageSections.selection.browser.test.ts` drags with a
  real pointer upwards from the second block, and from the right margin,
  to above the first block (also into the space between the title and the
  first block), with a first block of text, of an image, and of a canvas,
  and asserts the first block is wholly selected; and drags downwards past
  the last block and asserts it is wholly selected.
- `FR-SECTION-074` — `PageSections.selection.browser.test.ts` presses the
  page editor's own box just above a checklist and asserts that the press is
  not left to the browser, that the selection is outside the checklist while
  the button is held, and that it is in the page text after release.
  Verified in Firefox 161 against the running app, pressing and holding at
  nine points of the gap between a paragraph and a checklist: the selection
  never enters the checklist row, where it used to rest in front of the
  first checkbox until release, and a key typed after release lands at the
  end of the paragraph; confirmed by the reporter in their own Firefox
  (`activatePageSelectionBridge` in `pageSelectionBridge.ts`).
- `FR-SECTION-020` (amended by `FR-SECTION-151`) —
  `PageSections.view.browser.test.ts` renders a checklist view, asserts the
  source control is a single chain icon with no label text inside
  `.view-block-source` before **Open source page**; it also finds the control
  on a table view and on a view whose block is gone, and `PageSections.test.ts`
  finds it on a view that cannot be resolved.
- `FR-SECTION-054` — `PageSections.view.browser.test.ts` presses the inline
  banner chain button (`FR-SECTION-151`) of a checklist view and of a table
  view and asserts each asks for the source picker of its own block, and that a
  reader of the page gets no control. `viewSource.test.ts` opens the picker on
  the view's page and block and saves `{ $ref, block }` in place
  (`saveViewSource` in `viewSource.svelte.ts`). Verified in the running app on
  the "All features" page: the text view's picker opens with its block chosen,
  and ArrowDown, Enter, Enter turns it into a view of the source's checklist.
- `FR-SECTION-055` — `viewSource.test.ts` undoes and redoes a change of block.
  Verified in the running app: `Ctrl+Z` after that change shows the text block
  again and `Ctrl+Shift+Z` the checklist.
- `FR-SECTION-056` — `viewSource.test.ts` asserts linking writes only the view
  block. Verified in the running app: after re-linking, the page's own "Local
  checklist" keeps its three entries and stays editable.
- `FR-SECTION-077` — `viewSource.test.ts` resolves a view to the second of two
  checklists of its page and refuses a view as a target;
  `PageSections.view.browser.test.ts` renders views of two checklists, a
  table, and a text block of one page and finds each showing its own block;
  `ViewTextContent.test.ts` renders a text block and a heading. Verified in
  the running app: the seeded views of a checklist, a table, a text block, and
  a canvas render read-only, and a view chosen from a page with two
  `/checklist` blocks shows the chosen one (`resolveViewTarget` in
  `viewSource.svelte.ts`, `viewSources.svelte.ts`).
- `FR-SECTION-078` — `ViewSourceEditorPanel.test.ts` lists one option per
  block with its kind and preview, marks the chosen one, moves with the arrow
  keys and chooses with Enter, disables Link without a block, and only reports
  a chosen page; `ViewBlockPreview.test.ts` previews text, a heading, a
  checklist's first entries, a table's columns and rows, and a canvas's
  shapes. Verified in the running app: the picker lists the source's text,
  checklist, heading text, table, and canvas blocks with their previews.
- `FR-SECTION-079` — `viewSources.test.ts` applies a source update and finds
  the new blocks and text; `ViewTextContent.test.ts` re-renders a text view
  with changed content. Verified in the running app: text typed into the
  source page in a second tab appears in the gallery's text view at once.
- `FR-SECTION-080` — `ViewTextContent.test.ts` renders a viewed text block
  that is not editable; `viewSource.test.ts` locks every property of a viewed
  canvas's objects; `viewSources.test.ts` asserts a source replica sends
  nothing. Verified in the running app: no view holds an editable element.
- `FR-SECTION-081` — `viewSource.test.ts` reports a removed block and an
  unreadable page; `PageSections.view.browser.test.ts` and
  `PageSections.test.ts` show the message with the source control. Verified in
  the running app: removing the viewed checklist from its page in a second tab
  replaces the view with "The block this view shows was removed from …".
- `FR-SECTION-082` — `viewSource.test.ts` offers a page in a folder and a page
  without a parent but not a checklist's list or a canvas object. Verified in
  the running app: the picker no longer lists "📋 Checklist" lists or canvas
  objects.
- `FR-SECTION-117` — `blocksInside.test.ts` reads each checklist's entries
  from a page's JavaScript copy in their order, whole with their fields, as
  the core's snapshot `inside` and `blocksInside` read them, takes no `id`,
  `type`, or `parent` from a field, reads no field of a block that is not
  shown, and leaves at the top a block whose parent is gone or closes a
  loop; `viewSources.test.ts` reads a viewed page's entries in order with
  their tick, label, and indent, an entry stored pointing at a page as a
  plain entry without its `page` (`FR-CHECK-092`), follows
  a tick, a relabel, an entry added, moved, and removed, and the checklist
  removed, keeps the identity of every entry, list, and page state the
  change left alone, and forgets the entries when the page can no longer be
  read; `viewPreviews.test.ts` previews the first entries with their label
  and tick and counts them all, and shows an entry stored pointing at a
  page with its own label and tick, the page not read (`FR-CHECK-092`); `ViewBlockPreview.test.ts` previews a checklist
  without a list document from the page's entries and reads it again when
  they change, keeping what it shows meanwhile (`shownBlocksInside` in
  `blocksInside.ts`, `viewSourceBlocksInside` in `viewSources.svelte.ts`,
  `loadEntryChecklistPreview` in `viewPreviews.ts`).
  `checklistEntryBlockViews.test.ts` shows the live view in the page (the
  checklist store the page and a canvas's view take their rows from,
  `entryChecklistSource` in `blockChecklists.svelte.ts`) with the viewed
  page's entries, follows a change of an entry's label and tick, shows an
  entry stored pointing at a page as a plain row and subscribes to no page
  for it (`FR-CHECK-092`), and writes nothing through it
  (`FR-CHECK-020`–`021` in `ChecklistBlock.spec.md`); it shows an entry
  added to the viewed checklist in its place, drops one removed, and moves
  one moved, each through the one stream the view retained at the start, and
  once the checklist is removed from its page the view has no rows and
  resolves to "The block this view shows was removed from …"
  (`resolveViewTarget` in `viewSource.svelte.ts`).
- `FR-SECTION-133` — `blocksInside.test.ts` (`reads table column and row blocks
  from map:fields identically to the WASM core`), `tableBlocks.test.ts` (`shows
  a viewed table live as the source page changes, read-only, with zero row
  documents`), `viewPreviews.test.ts` (`shows a table reference cell unknown
  offline as not available offline, and an unreadable one empty`, `reads
  columns, rows, cell text, counts, and ignores foreign blocks without network
  reads`, `shows readable reference titles and known user display names, never
  leaking unreadable titles or raw user UUIDs`), and `ViewBlockPreview.test.ts` (`shows a table’s column names and
  first rows`, `redraws a table cell when its row block changes, reading
  nothing`) verify live read-only viewed tables and previews from
  `viewSourceBlocksInside` without per-row subscriptions or reading legacy
  `block.table`, plus `FR-SECTION-081` removal reporting when the source table
  is deleted.
- `FR-SECTION-021` — `PageSections.selection.browser.test.ts` presses inside a
  table widget and asserts the page selection bridge stays non-editable and the
  page editor is not focused.
- `FR-SECTION-022` — verified in the running app: after "New page" the title
  input is focused with its whole value selected (`selectPageTitleText` in
  `pageSections.svelte.ts`).
- `FR-SECTION-023` — `PageTitle.test.ts` presses Enter and asserts the commit,
  the hand-off callback, and that the title lost focus (and ignores IME
  composition Enter); the running app types a title, presses Enter, and types
  into the first block.
- `FR-SECTION-155` — `PageTitle.test.ts`, `PageTitle.browser.test.ts`,
  `pageTitle.svelte.test.ts`, `seedPages.test.ts`, and `titleHelpers.test.ts`
  verify full-title `<input>` editing (including leading emoji and emoji-only
  focusability), geometry-synced clickable leading emoji trigger (with
  real-browser hit-testing, left-to-right Tab order, and horizontal scroll
  hiding) only when writable and a leading emoji exists, plain `"Untitled"`
  commit on blank titles, and blur-safe caret-aware `:` emoji drawer triggering.
- `FR-SECTION-156` — `FolderView.test.ts` verifies unified `<h2>` and subfolder
  card rendering without separate icon boxes, clickable leading emoji button
  opening the emoji drawer for admins, and static text for non-admins or plain
  folder names.
- `FR-SECTION-108` — `PageTitle.test.ts` presses ArrowDown and expects the
  hand-off, the key kept when nothing below takes focus, and no hand-off
  with Shift or Alt or with text selected; `pageSectionFocus.browser.test.ts` moves from the title
  into the first block with the caret column kept while the table is
  collapsed (`moveFromPageHeader`); `propertyTable.browser.test.ts` presses
  ArrowDown in the title and lands on the table's first row.
- `FR-SECTION-109` — `pageSectionFocus.browser.test.ts` goes up from the
  first block into the title with the caret column kept, into the last row of
  an expanded table for a writer and a reader, and not from any later block;
  `PageSections.selection.browser.test.ts` presses ArrowUp on the first line
  of the first block and before the first block and expects the title
  focused. Verified in the running app (Chromium): from the first line of a
  heading, the first entry of a checklist, the first cell of a table, and the
  caret before a checklist that is the page's first block, ArrowUp lands in
  the new-property name field, then each row, then the title, and ArrowDown
  walks back into the same place; with the table collapsed the title and the
  first block meet directly, keeping the caret column; a row the keys reach
  near the top of the page stays below the top bar. A first image or canvas
  leaves through the same `focusAdjacentPageSection`.
- `FR-SECTION-112`–`FR-SECTION-114` — `pageBlocks.test.ts` syncs two
  documents: two changes of one block leave one entry; two moves of one
  block leave its id twice, shown once at the same place on both, and the
  next structural write leaves one; a block removed while it is edited stays
  removed; a move and a change of one block both stay; two drags of
  different blocks duplicate nothing; a move on a 200-block page is one
  removal and one insertion under 64 bytes that leaves the map alone; a
  write naming a missing block changes nothing. `pageSections.svelte.test.ts`
  saves, removes, and inserts after a remote insert the shown list has not
  picked up, and drags two blocks in one transaction.
  `a_block_two_people_changed_or_moved_at_once_is_shown_once` in
  `crates/planrs-crdt/src/tests/blocks.rs` holds the shared core to the same rules.
- `FR-SECTION-111` — `PageSections.selection.browser.test.ts` presses
  ArrowLeft on a canvas that is the page's first block and from the caret
  after it and expects the canvas to keep the focus, then ArrowUp and expects
  the title; `CanvasBlock.test.ts` expects ArrowLeft to ask for a sideways
  exit; an image's ArrowLeft and the caret after a block pass `blocksOnly`
  in `pageBlockCaretNav.ts`.
- `FR-SECTION-110` — `PageSections.selection.browser.test.ts` presses Delete
  before the page's only block with a title on the page and expects the
  block removed and the title not focused;
  `pageSectionFocus.browser.test.ts` asks for the block
  above the first one with `blocksOnly` and expects nothing focused above the
  blocks; the removal paths in `pageBlockCaretNav.ts` (`removeWholeBlock`,
  `deleteAfterBlockStart`, Backspace or Delete after a block) and
  `removeEmptyChecklistBlock` in `checklistEntries.svelte.ts` pass it.
- `FR-SECTION-024` — verified in the running app: after `/table` the active
  element is the first table cell (`insertBuiltInBlockAfter` in `sectionCommands.svelte.ts`).
- `FR-SECTION-127` — `sectionCommands.svelte.test.ts` inserts a checklist block
  via `applyTextSectionCommand`, mounts its checklist widget asynchronously,
  and asserts `settle()` polls until the draft label editor receives focus.
- `FR-SECTION-128` (amended by `FR-SECTION-151`) —
  `PageSections.view.browser.test.ts` asserts live view blocks render a resting
  inline source banner with **Open source page**, keep non-table views free of
  `.table-block`, and keep `.view-source-link` inside block bounds at narrow
  mobile width; `ViewSourceEditorPanel.test.ts` asserts **Open source page**
  links to the chosen source page.
- `FR-SECTION-151` — `PageSections.view.browser.test.ts` asserts live view
  blocks render a single inline `.view-source-link` (**Change view source**,
  `>= 24×24`, `data-view-remap`) at the start of `.view-block-source`
  immediately before `.view-open-source` (no separate left-gutter button, no
  duplicate chain SVG inside **Open source page** or `.view-source-static`),
  keeps checklist view banner focus from triggering the whole-block checklist
  focus outline, verifies `floatAnchoredPanel` anchors directly beneath each
  view's `[data-view-remap]` button, keeps it clickable on checklist, table,
  and missing-block views for writers, and replaces it with a static decorative
  `.view-source-icon` for readers (including error views); `PageSections.test.ts`
  verifies the shared `.view-block-source` layout and lack of SVG inside **Open
  source page**; `viewSource.test.ts` verifies `openViewSourceEditor` anchors
  to `[data-view-remap]` (falling back to `[data-view-draft]` for drafts)
  rather than the outer `[data-view-link]` section;
  `ViewSourceEditorPanel.test.ts` verifies existing-view pickers claim focus so
  Escape dismisses immediately (`PageBlockRenderer.svelte`,
  `PageViewSourceEditor.svelte`, `ViewSourceEditorPanel.svelte`,
  `viewSource.svelte.ts`, `page-blocks.css`).
- `FR-SECTION-129` — `ViewTableCell.browser.test.ts` asserts read-only view
  cells omit `role="button"` and use `tabindex="-1"` while keeping click focus
  and arrow navigation; `blocks.css` hides `.view-block .table-column-resizer`
  and suppresses `.view-block .check-row:hover` background highlight.
- `FR-SECTION-130` — `PageSections.selection.browser.test.ts` clicks the blank
  space below a trailing opaque block and asserts `.block-end-caret` receives
  focus and stacks with `z-index: 4`.
- `FR-SECTION-131` — `ViewSourceEditorPanel.test.ts` asserts inline help text
  associated with **Unlink** via `aria-describedby`, and `view-picker.css` +
  `ViewSourceEditorPanel.svelte` clamp the picker below `.topbar` at
  `var(--z-drawer)`.
- `FR-SECTION-132` — `PageSections.test.ts` clicks **Load preview** when the
  request returns `false` and asserts the inline status message is shown.
- `FR-SECTION-025` — `PageSections.test.ts` asserts `tabindex="-1"` on every
  trailing block caret.
- `FR-SECTION-026`, `FR-SECTION-027` (canvas and image blocks) —
  `PageSections.navigation.browser.test.ts` steps from the text after a
  canvas and after an image to the position after it with ArrowLeft and
  Backspace.
- `FR-SECTION-026`, `FR-SECTION-027` — verified in the running app in Chromium
  and Firefox on a page with a table and a checklist between paragraphs:
  ArrowLeft and Backspace at the start of the paragraph below focus the caret
  target of the block, and Backspace on an empty line below removes the line
  and focuses it (`focusBlockEndBefore` in `RichTextEditor.svelte`,
  `handleBackspaceEmptySection` in `pageBlockCaretNav.ts`).
- `FR-SECTION-028` — `PageSections.test.ts` presses the arrow keys on the caret
  target and expects them handled without removing the block; the live app
  steps to the next block with ArrowRight, removes
  a table with Backspace, then restores, removes, and restores it with
  `Ctrl+Z`, `Ctrl+Shift+Z`, `Ctrl+Z` (`removeBlockAtEnd` in `pageSectionMutations.ts`).
- `FR-SECTION-029` — `PageSections.test.ts` presses Enter on the caret target
  and expects a new block after it; verified in the running app: ArrowDown past
  a table's last row and past a checklist's last entry leaves the row and entry
  counts unchanged and focuses the caret target, and Enter there adds a text
  block (`focusBlockEnd` in `focusNavigation.ts`).
- `FR-SECTION-050` — verified in the running app: the focused caret target of
  a table and of a checklist measures the block's full height and sits 3px
  past the block's right edge (`.block-end-caret` in `app.css`); its blink is
  the browser's (`FR-SECTION-097`).
- `FR-SECTION-097` — `PageSections.selection.browser.test.ts` ("caret beside
  a block is the browser caret") focuses the carets after and before a
  checklist and asserts each is an editing host holding the only, collapsed
  selection, that one line of text in its font (the height the browser gives
  its caret) and its line height both equal the block's height, also after
  the block grows, that no animation or drawn bar of its own is shown, that
  no awareness selection is reported for it, and that typed text is not
  inserted and no selection stays behind when focus leaves
  (`showBlockCaret`, `hideBlockCaret`, `refuseBlockCaretInput` in
  `web/src/lib/editor/blockCaret.ts`; `isBlockCaret` keeps the caret out
  of `isTextEntryTarget`, `takesTextPaste`, the page editor's
  `ownsDOMPosition`, `buildSelectionReport`, and the reconnect focus
  restore). The caret's browser-drawn height was checked in headless
  Chromium screenshots: a 78px checklist shows a 78px caret, blinking, at
  the bar's place. Firefox draws a caret as tall as the font in the same way;
  on Linux it widens a tall caret in proportion to its height and paints it
  where the element's own overflow clip does not reach, so `clip-path:
  inset(0)` cuts it back to the 2px box (the test asserts the box and the
  clip path; headless Firefox draws no caret to measure). The blink follows the system's caret settings,
  as for the caret in text, not `prefers-reduced-motion`.
- `FR-SECTION-098` — `PageSections.test.ts` ("gives only an opaque block a
  caret position after it") renders a heading, a text block, and a table and
  finds a caret after the table only; `PageSections.selection.browser.test.ts`
  ("puts no caret position after a text block in the page text") finds none
  after the text blocks of the page text (`blockEndCaret` in
  `PageSections.svelte` renders only for `isOpaqueSection`).
- `FR-SECTION-051`, `FR-SECTION-052` — `undoTimeline.test.ts` covers the order
  across owners, thirty steps, redo, and redo dropped by a new change; the
  live app, with the caret in one paragraph, undoes in order a label edit, a
  paragraph edit, a row reorder, a checkbox toggle, and three added entries,
  and redoes them (`pageUndoTimeline`, fed by `trackHistory` in
  `RichTextEditor.svelte` and `pushPageHistory` in `pageHistory.ts`).
- `FR-SECTION-053` — `checklistClipboard.test.ts` replays a move on a list
  another writer changed; the live app runs two sessions on one page: each
  session's undo takes back only its own text, and undoing a reorder keeps an
  entry the other session added meanwhile.
- `FR-SECTION-057` — `virtualSections.test.ts` asserts `pageRangeSections`
  lists the blocks of a range in order with the selected part of the text at
  both ends and only the wholly covered widgets, leaves out a heading the
  range starts at the end of and a paragraph it ends at the start of, and
  keeps a block of which only a rule or a line break is inside the range;
  `pageClipboard.test.ts`
  round-trips every kind of block and rejects a payload with an unknown block,
  a bad id, or a malformed table. `PageSections.structure.browser.test.ts`
  renders the "All features" block structure, selects all, copies, and asserts
  the clipboard carries its fourteen blocks in order with the checklist's
  entries and checked states, and that the page is unchanged.
- `FR-SECTION-058` — `virtualSections.test.ts` asserts
  `deleteTextAcrossSections` reports the covered text blocks and widgets and
  keeps one empty text section, holding the caret, when the range covers the
  whole page. `PageSections.structure.browser.test.ts` selects all on the "All
  features" structure and (a) cuts, asserting one empty paragraph is left, and
  (b) presses Backspace and then the undo shortcut, asserting the rendered
  structure equals the original. Verified in the running app on the seeded
  "All features" page with real `Ctrl+A`, `Ctrl+X` or Backspace, and `Ctrl+Z`:
  the page returns to its fourteen blocks with the same content, and does the
  same for a cut followed by one undo: a checklist the cut wholly covers goes
  as one block and its entries are not also cut one by one
  (`cutBridgedSelection` in `pageBlockClipboard.ts`). The same file, on a page
  document as the app holds one, presses Backspace, types into the emptied
  block, and asserts two undos bring the fourteen blocks back. The page
  editor removes the text, the block nodes, and their entries in the block
  list as one step of its own history (`applyCrossSectionDeletion`,
  `deleteSelectionAcrossBlocks`, and `cutPageRange` in
  `RichTextEditor.svelte`; DR-0026).
- `FR-SECTION-066` — `PageSections.structure.browser.test.ts` removes the
  whole page, then sends the `historyUndo` and `historyRedo` requests a
  browser sends from its menu, with no key pressed, and asserts each is
  called off and the page is restored and emptied again (`beforeinput` in
  `RichTextEditor.svelte`). Firefox 161 and Chromium 158 were measured to
  send these requests for the undo and redo shortcuts when the page does not
  take the key; the menu itself was not driven.
- `FR-SECTION-068` — `PageSections.structure.browser.test.ts` drags from
  inside the paragraph above the page's checklist to the end of its last
  entry, cuts, and asserts that the checklist block is gone, that the
  clipboard holds its three entries, and that one undo restores the
  structure; the same drag ending at the second entry leaves the block with
  its third entry (`widenOverCoveredChecklists` in `pageBlockClipboard.ts`, answered
  by `handlePageCovers` in `ChecklistBlock.svelte`). Verified against the
  running app on the seeded "Welcome to planrs" page: cutting everything
  after the "Sharing model" heading leaves the heading as the last block,
  pasting gives the paragraph and the checklist back with no other block,
  and each undo takes back one of those steps.
- `FR-SECTION-067` — `PageSections.structure.browser.test.ts` pastes as a
  browser without paste events does (`browserPastes` in
  `web/src/test/clipboard.ts`: the `insertFromPaste` announcement, then the
  browser's own insertion at the selection) and asserts that the cut blocks
  come back with the caret in the page text, that text from another program
  lands in the paragraph, that a paste of nothing gives the caret back, and
  that nothing is caught once a paste event was delivered. Verified in
  Firefox 161 with `dom.event.clipboardevents.enabled` off, against the
  running app, with `navigator.clipboard.read` instrumented and never called:
  the paste shortcut and the browser's paste command, each with blocks the
  app copied and with text another program put on the clipboard; a URL into
  a checklist entry, which becomes a link; and HTML with a script and event
  handler attributes, which pastes as text and a link and runs nothing
  (`catchPaste` in `clipboardCommands.ts`; DR-0027).
- `FR-SECTION-075` — `PageSections.structure.browser.test.ts` pastes a
  checklist with the caret inside a paragraph, at its start, and at its end,
  asserting paragraph part, checklist, paragraph part in the first case, the
  checklist before the paragraph in the second and after it in the third,
  and that one undo restores the structure. Verified in Firefox 161 with
  `dom.event.clipboardevents.enabled` off against the running app: entries
  copied inside a checklist, and text with entries copied across blocks,
  pasted in the middle of a paragraph divide it at the caret, entries pasted
  at the end of a heading go after it, and one undo restores each
  (`insertPageSections` in `RichTextEditor.svelte`). The same test file
  pastes a table and a view inside the paragraph and asserts the same
  division and the same undo.
- `FR-SECTION-076` — verified in Firefox 161 against the running app on the
  seeded "Welcome to planrs" page: `/table`, `/checklist`, and `/view` typed
  in the middle of a paragraph each leave the first part of the paragraph,
  the new block, and the rest of the paragraph, with the caret in the table
  for a table, and one undo restores the paragraph
  (`applyTextSectionCommand` and `builtInBlock` in `sectionCommands.svelte.ts`, through the
  insert that `chooseSectionCommand` in `RichTextEditor.svelte` hands over).
- `FR-SECTION-065` — `PageSections.structure.browser.test.ts` selects all,
  presses Backspace, then undo, redo, and undo, asserting the original
  structure, the one empty paragraph, and the original structure again; and
  after a cut and a paste it undoes twice and redoes twice, asserting each
  state in turn. Verified in the running app with real `Ctrl+A`, `Ctrl+X` or
  Backspace, `Ctrl+V`, `Ctrl+Z`, and `Ctrl+Shift+Z` in ten such sequences.
- `FR-SECTION-059` — `pageClipboard.test.ts` asserts `pageSectionsFromClipboard`
  rebuilds each kind of block in order with new ids (with a pasted table's
  `column` and plain `row` blocks remapped to fresh ids with zero row
  documents, also covered by `tableBlocks.test.ts`, `FR-TABLE-109`).
  `PageSections.structure.browser.test.ts` selects all on the "All
  features" structure, cuts, pastes, and asserts the rendered structure equals
  the original with no quotation or plain list, the pasted checklist editable,
  and both views still views; a pasted checklist or table is a block with new
  child blocks inside it that the page editor adds in the same step
  (`pageSectionsFromClipboard` returning the blocks and what lies inside
  them; `insertPageSections` in `RichTextEditor.svelte`). Verified in the running app on the seeded "All
  features" page with real `Ctrl+A`, `Ctrl+X`, `Ctrl+V`: same structure, table
  rows, and checked states, before and after a reload (`pastePageBlocks` in
  `pageSectionMutations.ts`).
- `FR-SECTION-063` — `clipboardHtml.test.ts` passes hostile HTML (event
  handler attributes, `script`, `img` with `onerror`, `iframe`, inline style,
  a forged widget section) through `sanitizeRichTextHtml` and
  `sanitizeInlineHtml` and asserts only the schema's structure is left and
  that nothing ran; it asserts an entry's text is escaped, not parsed.
  `PageSections.selection.browser.test.ts` and
  `ChecklistBlock.clipboard.browser.test.ts` paste checklist entries and
  assert the labels the app receives are the sanitized ones
  (`handlePaste` in `RichTextEditor.svelte`).
- `FR-SECTION-088` — `clipboardCommands.test.ts` answers the clipboard
  permission as denied and asserts the copy shortcut is left to the browser
  (no write, nothing prevented) and the browser's copy event is filled with
  the plain text and the app's formats; a button's copy goes through the
  browser's copy both where the page may not write and when a write is
  refused. Running-app check: in the OpenCode desktop browser, which denies
  the permission, the copy shortcut on a link in page text copies it.
- `FR-SECTION-064` — `clipboardCommands.test.ts` asserts the app's own
  formats survive being packed into and unpacked from the HTML, that other
  formats and damaged payloads are ignored, and that nothing in the HTML
  runs. `PageSections.structure.browser.test.ts` selects all on the "All
  features" structure and, with no clipboard event at any point, (a) presses
  the cut shortcut and then pastes as such a browser does (`FR-SECTION-067`),
  asserting one empty paragraph and then the original structure, (b) presses
  the copy shortcut, asserting the fourteen blocks on
  the clipboard and an unchanged page, and (c) sends a `deleteByCut`
  announcement, asserting the page removes its blocks itself; it also asserts
  an announced paste is left alone once a paste event was delivered. Verified
  in Firefox 161 with `dom.event.clipboardevents.enabled` off and on, and in
  Chromium, against the running app: a cut across a heading, text, and a
  checklist with `Ctrl+Z` restoring it; part of a checklist, text plus a
  checklist, and the whole page copied and pasted as the same blocks
  (`clipboardCommands.ts`; DR-0025).
- `FR-SECTION-060` — verified in the running app: `Ctrl+Z` after that paste
  leaves the one empty block and `Ctrl+Shift+Z` or `Ctrl+Y` shows the fourteen
  blocks again.
- `FR-SECTION-030`, `FR-SECTION-032` — `virtualSections.test.ts` applies
  `deleteTextAcrossSections` over text, a table, a heading, and a view and
  asserts the trimmed end blocks, the reported covered blocks, and a document
  in which no widget changed; `PageSections.selection.browser.test.ts` cuts from a text
  block into checklist labels and asserts the text block is trimmed while the
  later text block is unchanged. The running app cuts text–view–text on the
  "All features" copy and finds the view unchanged.
- `FR-SECTION-031` — `PageSections.selection.browser.test.ts` asserts the same
  cut hands the checklist's whole entry and its trimmed label to the page in
  one call; the running app cuts text into a checklist, out of one, and across
  a whole one in Chromium and Firefox.
- `FR-SECTION-033`, `FR-SECTION-034` — verified in the running app with real
  `Ctrl+X` and one `Ctrl+Z` in Chromium and Firefox: text into a checklist, a
  checklist into text, across a whole checklist, and several entries inside
  one checklist (`cutChecklistSelection` and `registerPageCutUndo` in
  `checklistItems.svelte.ts`, `cutBridgedSelection` in `pageBlockClipboard.ts`).
- `FR-SECTION-035` — `PageSections.touchScroll.browser.test.ts` selects text,
  sends a real touch swipe through the browser's input pipeline, and asserts
  the selection range is unchanged: once with the selection in a checklist
  label and the swipe starting on page text, and once with the selection in
  page text and the swipe starting on a checklist entry. The running app, in
  touch-emulated Chromium, repeats it with selections in page text, in a
  label, and across both, swiping from text, a heading, and a checklist entry.
- `FR-SECTION-036` — verified in the running app in touch-emulated Chromium: a
  tap on a checklist label and a tap on page text each leave one caret at the
  tapped position.
- `FR-SECTION-062` — `PageSections.view.browser.test.ts` puts the page caret in
  the text below a view, sends a real touch tap to an entry of the view
  through the browser's input pipeline, and asserts the selection is not in
  the text above the view and that a key typed afterwards changes neither that
  text nor the entry. Verified in the running app in touch-emulated Chromium
  (414×896) on the "All features" page: after a tap on a checklist view entry
  and on a table view cell the selection rests inside the view and the focused
  element is not editable. The report that prompted this, a caret landing
  above the view on a phone, was not reproduced in Chromium before or after
  `FR-CHECK-046`; other mobile browsers were not available to check.
- `FR-SECTION-118` — `PageSections.resilience.browser.test.ts` ("shows a
  block of an unknown type as a placeholder that removes it", "moves a block
  of an unknown type with the page and arranges it", "offers no Remove to a
  reader of the page"): the placeholder names the type, is no table, text, or
  checklist, keeps the carets, its Remove (a native button named "Remove
  gadget block") removes the block, a reorder of the page moves it, and the
  arranged page draws it as a block. `virtualSections.test.ts` keeps an
  unknown kind as its own widget kind, never a checklist;
  `pageSections.svelte.test.ts` and `viewSources.test.ts` keep a block of an
  unknown type.
- `FR-SECTION-119` — `PageSections.resilience.browser.test.ts` ("draws every
  other block when one throws, and logs it once"): a table block whose table
  throws when read shows "This table block can't be shown" with Remove, the
  text blocks around it are drawn, and drawing the page again logs nothing
  more for that block.
- `FR-SECTION-120` — `pageSections.svelte.test.ts` ("shows them as zero
  values, keeps an unknown type, and drops no block", "writes only the name
  an edit changes and keeps the stored rest"), `pageBlocks.test.ts` ("keeps
  names the app does not own and values it showed as zero values"), and
  `virtualSections.test.ts` ("reads a value or level of another type as its
  zero value").
- `FR-SECTION-121` — `references.svelte.test.ts` ("reads a referenced value
  without running its handlers"): a referenced value holding
  `<img onerror>`, `<details ontoggle>`, and an element the page defines
  resolves to its text and runs nothing; it fails when the value is parsed in
  an element of the page. `ChecklistBlock.resilience.browser.test.ts` ("never
  runs handlers stored in an entry label") draws a label holding the same
  markup in a real browser and finds no handler run and none of the markup
  in the row.
- `FR-SECTION-125` (DR-0068, accepted with package 5 step 5d-2):
  `sectionContent.test.ts` ("reads a heading as its text and level", the
  `h`'s), `virtualSections.test.ts` (a heading section holds no level, its
  `h` holds it), and `formatConformance.test.ts` (a level set on the `h`).
- `FR-SECTION-123`, `FR-SECTION-126` — withdrawn (legacy data is reseeded,
  DR-0068 package 5 step 5d-2).
- `FR-SECTION-122`, `FR-SECTION-124` (proposed, DR-0068) — tests to come
  with the record's packages 8 and 9: `pageBlocks.test.ts` and
  `crates/planrs-crdt/src/blocks.rs` (a text block added through the core writes its `section`
  in the same update, and no record holds `value` or `level`, package 8);
  `sectionContent.test.ts`, `viewPreviews.test.ts`, `PageToc.test.ts`, and
  `references.svelte.test.ts` (a view, its preview, the contents panel, and
  a reference's label read the stored tree through the core, with no HTML
  parsed, package 9).
- `FR-SECTION-134` — `PageSections.arrowKeys.browser.test.ts` renders every
  ordered pair of block kinds (`BlockType`, with a view of every kind of
  block) and, at each caret position beside the boundary between them, presses
  each arrow key and then its opposite and asserts the caret is back where it
  was; it also verifies Up/Down symmetry across the page title, expanded
  properties rows, and first block, and verifies moving focus with code between
  keys clears the trail (`arrowTrail.ts`).
- `FR-SECTION-135`–`FR-SECTION-138` — `PageSections.arrowKeys.browser.test.ts`
  steps from the last entry of a checklist after it and on to the first
  character of the heading below, and back; from the first entry before the
  checklist and to the end of the text above, and back; from after a block to
  before the opaque block below; and into, through, and out of a view of text,
  which has no caret before or after it.
- `FR-SECTION-139`, `FR-SECTION-141` — `PageSections.arrowKeys.browser.test.ts`
  walks the same keys (ArrowRight and ArrowLeft across the page, ArrowDown and
  ArrowUp from either end) over a block of each kind a view can show
  (`VIEWABLE_BLOCK_TYPES`) and over a view of it, between the same long lines
  of text, and asserts both walks visit the same places.
- `FR-SECTION-140` — `PageSections.arrowKeys.browser.test.ts` moves the caret
  into a checklist view's entry and asserts the entry draws it
  (`data-read-only-caret`); `readOnlyCaret.ts` places the bar and
  `web/src/styles/page-blocks.css` opts into blinking only under
  `@media (prefers-reduced-motion: no-preference)` and uses a `CanvasText`
  border in `@media (forced-colors: active)`.
- `FR-SECTION-142` — `PageSections.arrowKeys.browser.test.ts` monitors every
  `focusin`, `selectionchange`, `Selection.addRange`, `Selection.collapse`, and
  animation frame across ArrowUp from a heading (`Canvas`) into a checklist
  entry (`Check the redacted private reference`) and back, both on initial
  focus and after visiting another offset, asserting zero transient offset-0
  states and zero 20 ms stale-selection jumps; verified in the running app on
  the "All features" page in Chromium and Firefox.
- `FR-SECTION-143` — `PageSections.selection.browser.test.ts` renders every
  opaque block type (canvas, image, link, table, checklist, canvas/table/
  checklist/error/draft views, and an unknown placeholder), selects across them
  with `Ctrl+A` and range selection, and asserts each opaque block shows
  `data-in-selection` with the translucent `Highlight` tint (preserved under
  emulated `forced-colors: active`) and no focus outline, and removes the tint
  when collapsed while focused blocks show their focus outline/border without
  the selection tint (`blockSelection.ts`, `PageBlockRenderer.svelte`,
  `ImageBlock.svelte`, `page-blocks.css`, `canvas.css`, `table.css`,
  `link-block.css`, `image-block.css`).
- `FR-SECTION-144` — `PageSections.navigation.browser.test.ts` navigates from
  adjacent text onto a canvas and a canvas view via arrow keys (outer level),
  enters via `Enter`, pans with opposite arrow keys (`ArrowRight`/`ArrowLeft`,
  `ArrowDown`/`ArrowUp`) without triggering `arrowTrail` or escaping the
  canvas, exits via `Escape` to outer focus, and arrows back out to adjacent
  text (`arrowTrail.ts`, `CanvasBlock.svelte`, `canvasKeyboard.ts`).
- `FR-SECTION-145` — `PageSections.arrowKeys.browser.test.ts` runs `ArrowUp`,
  `ArrowRight`, `ArrowDown` and `ArrowDown`, `ArrowRight`, `ArrowUp` between a
  heading (`h2` with tight line height) and adjacent textual blocks (paragraph,
  checklist entry, and text view), including off-screen targets, and asserts
  the caret lands at the horizontal column matching the shifted position rather
  than snapping to position 0 or the end of the line (`flowSync.ts`,
  `caretColumn.ts`). Verified in real Firefox 162 against the running app on
  the "All features" page.
- `FR-SECTION-146` — `PageSections.arrowKeys.browser.test.ts` exercises
  `ArrowUp`, `ArrowRight`, `ArrowLeft`, `ArrowDown` across inline mention and
  reference atoms and inline formatting marks (`<code>`), retraced horizontal
  detours before another vertical step (`ArrowUp`, `ArrowRight`, `ArrowLeft`,
  `ArrowUp`), and `ArrowDown` from the start of a soft-wrapped line, asserting
  exact trail return and column preservation (`arrowTrail.ts`,
  `caretColumn.ts`, `flowSync.ts`, `editorClipboard.ts`,
  `RichTextEditor.svelte`).
- `FR-SECTION-147` — `PageToc.browser.test.ts` verifies that `.page-toc` renders
  no floating rail while collapsed and leaves 14px clearance for desktop overlay
  scrollbars while open (preserving `FR-SECTION-105` on narrow screens);
  `PageSections.selection.browser.test.ts` verifies that mouse presses in the
  vertical scrollbar zone of an overflowing scroller—including overlay
  scrollbars where `offsetWidth === clientWidth` and presses targeting a child
  wrapper such as `.page-shell`—are not `preventDefault()`ed and do not steal
  focus or place a caret (`PageToc.svelte`, `tocScanner.ts`,
  `pageSelectionBridge.ts`).
- `FR-SECTION-148`, `FR-SECTION-149`, `FR-SECTION-150`, `FR-SECTION-157` — `Topbar.test.ts` verifies that page views show only the
  **Contents** toggle in the top bar; `PageBlocks.test.ts` verifies that
  `PageMeta` renders the page actions with **Copy link** first (Copy link,
  Share, Automations, Offline cache, Move to trash) after the author/updated
  details; `PageToc.test.ts`, `appShell.browser.test.ts`, `PageToc.browser.test.ts`,
  and `dialogs.svelte.test.ts` verify that the Contents panel header renders
  `Contents` rather than duplicating the page title, desktop TOC pushes the top
  bar and page scroller inward (matching the sidebar card geometry under
  floating-pane themes), desktop `--z-toc` < `--z-menu` stacking,
  and click-opened menu anchoring below the trigger (`App.svelte`, `Topbar.svelte`,
  `PageMeta.svelte`, `PageToc.svelte`, `dialogs.svelte.ts`, `ContextMenu.svelte`,
  `tokens.css`, `shell.css`, `responsive.css`, `page.css`).
- `FR-SECTION-152` — `PageSections.arrowKeys.browser.test.ts` and
  `focusNavigation.browser.test.ts` mount a scrollable `.app-shell > .topbar` +
  `.main` viewport and verify that plain `ArrowUp` and `ArrowDown` across text
  blocks, headings, views (including multi-line text views, checklist views,
  table views, and canvas views), and retraced arrow-trail steps synchronously
  keep the landed caret/control below the overlaying top bar without scrolling
  when already in view and without scrolling downward on `ArrowUp` or upward on
  `ArrowDown` (`focusNavigation.ts`, `caretScroll.ts`, `pageSectionFocus.ts`,
  `arrowTrail.ts`, `readOnlyCaret.ts`, `pageHeaderFocus.ts`, `flowSync.ts`,
  `RichTextEditor.svelte`, `shell.css`, `page-blocks.css`).
- `FR-SECTION-153`, `FR-SECTION-154` — `PageSections.structure.browser.test.ts`
  and `RichTextEditor.roots.collab.test.ts` move text blocks, heading blocks,
  contiguous multi-block selections, opaque blocks via block-start/block-end
  carets, images, link blocks, outer-focused canvases, views, and checklist/table
  non-row controls up and down with `Alt+ArrowUp` and `Alt+ArrowDown`, assert
  both `text:body` and `list:display-order` update with focus, caret offset,
  whole-block image selection, and undo/redo preserved, assert clamping at the
  top and bottom edges prevents browser default handling without pushing an
  undo step, and assert writable checklist rows, checklist draft rows, writable
  table cells/row grips, entered canvases, canvas-embedded blocks, and read-only
  pages do not move the enclosing page block (`flowSync.ts`,
  `pageBlockCaretNav.ts`, `PageSections.svelte`, `canvasKeyboard.ts`);
  `CanvasBlock.test.ts` verifies `Alt+ArrowUp` / `Alt+ArrowDown` on an
  outer-focused canvas does not call `onExit` and on an entered canvas does not
  pan or nudge. Verified in the running app.
