# DR-0085: Arrow keys retrace their steps and place editor carets without pos-0 flicker

Status: accepted (2026-12-09)

## Context

A page is not one text field. Its caret moves through the page title and
expanded properties table (`FR-SECTION-108`–`109`, `FR-PROP-072`–`077`), through
the page text, through the fields of opaque blocks (checklist entries, table
headers and cells, a canvas, an image), and onto the positions before and after
an opaque block (`FR-SECTION-010`, `FR-SECTION-089`). Each surface has its own
key handler: ProseMirror and the browser inside text, the checklist for its
entries, the table for its headers and cells, the page for the carets beside a
block, and header navigation above the first block.

Without a shared rule, an arrow key and its opposite did not reliably bring the
caret back, and entering a separate rich-text editor flickered:

- ArrowUp before a block goes to the end of the block above
  (`FR-SECTION-092`), and ArrowDown from there enters the block's first field,
  not the position before it. The carets beside a block stand as tall as the
  block, so no single line above or below them is "theirs", and no geometric
  rule can make Up and Down inverse there.
- Vertical moves into another block keep the caret's column, but a narrower or
  indented target (such as a checklist entry after its checkbox, or a property
  row with no caret column) clamps or drops that column, so the return press
  landed elsewhere.
- ArrowLeft and ArrowRight at the edge of a checklist entry were left to the
  browser, which jumped to whatever editable position lay nearby.
- Focusing an editor via `target.focus()` before setting its selection parked
  the browser caret at offset 0 first, emitted `focus`/`focusin` (and mounted
  lazy toolbars / published awareness) at offset 0, and left ProseMirror's own
  `view.state.selection` stale so ProseMirror's 20 ms focus-sync fallback could
  jump the caret back to its previous offset.

The product rules are that an arrow key and its opposite always return the
caret to where it was (`FR-SECTION-134`), that entering a rich-text editor sets
the editor's selection and DOM caret to the target position without momentarily
visiting position 0 (`FR-SECTION-142`), and that an exhaustive browser test
proves symmetry for every ordered pairing of block kinds.

## Decision

1. **Page arrow trail (`arrowTrail.ts`):** installed by `PageSections.svelte`
   on the enclosing `.page` article (falling back to the page-sections root in
   isolated harnesses):
   - On every plain arrow key (no modifier) inside the page root (outside modal
     dialogs, menus, and listboxes), before any editor or block sees it, the
     trail records where the caret is: the focused element, and its leaf DOM
     caret or text-field offset when it has one.
   - When the key is the opposite of the last recorded key and the caret is
     still where that move left it, the trail restores the recorded caret spot
     and consumes the key. Repeated opposites unwind the trail.
   - A move that left the caret where it was (an open picker, nudging a
     selected canvas object, the edge of the page, a `<select>` control) is
     dropped from the trail, so the opposite key acts normally.
   - A press, any other key, typing, or composition clears the trail.
2. **Vertical run goal column (`caretColumn.ts`):** a run of ArrowUp and
   ArrowDown keeps the column it started at (`FR-SECTION-141`); the trail sets
   the goal column when the run starts and `caretColumnX()` returns it until
   another key, a press, or programmatic movement clears it.
3. **Flicker-free editor caret placement (`focusNavigation.ts`, `flowSync.ts`,
   `editorClipboard.ts`, `arrowTrail.ts`):** before focusing a visible
   rich-text editor (`view.dom`), measure the target caret range first, update
   ProseMirror's `view.state.selection`, and apply the collapsed DOM selection
   at `view.domAtPos(selection.from)` before calling `view.focus()` (or
   `view.dom.focus({ preventScroll: true })` for read-only fields). Calling
   `focus()` when the browser's selection is already at the target inside
   `view.dom` prevents the browser from parking the caret at position 0 and
   keeps `view.domSel.synced` true so ProseMirror never schedules its 20 ms
   `domSel.sync()` snap-back (`FR-SECTION-142`).
4. **Read-only field caret (`readOnlyCaret.ts`):** a view moves the caret like
   the block it shows (`FR-SECTION-139`). For read-only rich-text fields (a
   view's text or heading, or a checklist entry whose label cannot be edited),
   arrow keys move a collapsed selection with `Selection.modify` and leave at
   the edges (`FR-CHECK-102`), while `[data-read-only-caret]::after` draws a
   caret bar that blinks only under `@media (prefers-reduced-motion: no-preference)`
   and switches to a `CanvasText` border in `@media (forced-colors: active)`
   (`FR-SECTION-140`). A view of text or a heading has no caret before or after
   it (`FR-SECTION-138`).
5. **Single list of block kinds (`web/src/lib/models/page/blockType.ts`):**
   `BlockType` enumerates every `PageSectionEntry['type']` and
   `VIEWABLE_BLOCK_TYPES` lists every kind a view can show.
   `PageSections.arrowKeys.browser.test.ts` keys its fixtures by
   `Record<BlockType, …>` and walks every ordered pair of block kinds and every
   viewable kind against its source block, so adding a new block kind fails to
   compile until covered.

## Consequences

- **Positive** — opposite arrow keys (`Up`/`Down`, `Down`/`Up`, `Left`/`Right`,
  `Right`/`Left`) always restore the exact caret across every block kind,
  block-edge carets, and the page title / properties header; entering a
  checklist entry or page text section never flickers to position 0 or snaps to
  a stale selection 20 ms later; checklist and text views are keyboard-navigable
  without trapping focus.
- **Negative** — a reversed key unwinds the recorded spot without consulting
  the block's handler; the trail holds element/node references until cleared by
  another key, pointer press, or unmount.
- **Invariants** — `FR-SECTION-134`–`142`, `FR-CHECK-101`–`102`; the trail acts
  only on unmodified arrow keys inside the page root and never intercepts a key
  whose forward press did not move the caret.
- **Follow-up** — `ArrowLeft` and `ArrowRight` at the first and last columns of
  a table still stay inside the table (`FR-TABLE-089`), and `ArrowLeft` on a
  canvas steps to the end of the block above (`FR-CANVAS-155`); the trail
  guarantees symmetry for both.

## Alternatives considered

- **Make every single-step handler an exact mathematical inverse** — impossible
  for tall block-edge carets that span multiple lines, and fragile across
  differently indented fields (checklist checkboxes, view frames, property
  rows); every new block kind would have to maintain inverse invariants alone.
- **Focus first and patch the DOM selection afterward** — causes a visible
  pos-0 jump during `focus`/`focusin`, triggers lazy toolbar/awareness updates
  at pos 0, and allows ProseMirror's 20 ms `domSel.sync()` fallback to revert
  the caret to a stale position whenever the intended position is offset 0.

## Code anchors

- `web/src/lib/navigation/arrowTrail.ts` — page arrow trail and flicker-free
  spot restoration.
- `web/src/lib/navigation/readOnlyCaret.ts` — arrow movement and drawn caret
  bar for read-only fields.
- `web/src/lib/editor/caretColumn.ts` — vertical-run goal column and
  focus-free column range measurement.
- `web/src/lib/navigation/focusNavigation.ts`, `web/src/lib/editor/flowSync.ts`,
  `web/src/lib/editor/editorClipboard.ts` — atomic ProseMirror + DOM caret
  placement before focus.
- `web/src/lib/models/page/blockType.ts` — canonical `BlockType` enum and
  `VIEWABLE_BLOCK_TYPES`.
- `web/src/lib/components/page/PageSections.svelte`,
  `web/src/lib/components/page/PageBlockRenderer.svelte`,
  `web/src/lib/components/page/ViewTextContent.svelte`,
  `web/src/lib/editor/pageBlockCaretNav.ts` — trail and read-only caret wiring,
  text-view caret omission, and block-edge step rules.
- `web/src/lib/components/page/PageSections.arrowKeys.browser.test.ts` —
  exhaustive pair round-trip, view parity, and pos-0 flicker-free tests.
