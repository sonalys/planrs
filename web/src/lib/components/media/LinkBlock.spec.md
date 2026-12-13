# Link Block Specification

Status: implemented (2026-12-03)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: links with previews in a page's text: pasting a link, the link block
that shows a link's preview, asking for the preview, switching a link between
compact (a link in the text) and preview (a block), the card's layout and its
alignment in the page column, and how link blocks behave as blocks (removal,
undo, copy and paste, duplication).

Implemented by: `LinkBlock.svelte` (the block, its actions, and its
alignment button and panel), `LinkPreviewCard.svelte` (the card and its
layouts, shared with property values), `models/page/link.ts` (the link value, its
validation, `linkBlockLayout`, and `linkBlockAlign`),
`app/page/linkPreviews.ts` (asking for previews), `app/page/linkBlocks.ts`
(writing previews, layouts, and alignments into the block and switching
between link and block), `client.ts` (`requestLinkPreview`),
`icons.ts` (the layout icons),
`LinkLayoutChoice.svelte` (the three choices of `FR-LINK-042`),
`LinkActionSheet.svelte` and `utils/longPress.ts` (the action sheet and press and
hold, `FR-LINK-050`–`FR-LINK-055`), `CopyLinkButton.svelte` and
`linkCopy.ts` (copying a link),
`RichTextEditor.svelte` (paste, the card choices of the link editor, and
the block changes made as steps of its history),
`richTextSelection.ts` (the editor's `writePageBlock` and `showBlockAsLink`),
`clipboardHtml.ts` (`htmlIsLoneLink`), `PageSections.svelte` (block
rendering, insertion, and the **Show as link** action), `PageBody.svelte`
(wiring), `virtualSections.ts` (the `link` widget kind), `pageClipboard.ts`
(link blocks on the clipboard), `imageUpload.svelte.ts` (references for
pasted and duplicated blocks), `viewSource.svelte.ts` and `viewPreviews.ts`
(no link view sources, labels), `types.ts` and `pageModel.ts` (the block
type), and `.link-card`, `.link-card-actions`, `.link-align-toggle`,
`.link-align-panel`, `.link-sheet-glyph`, `.link-section`, and
`.link-section-block` (with the `--link-card-max-inline-size` caps the card
and its block share) in `app.css`.

Related specs: [`link_previews.spec.md`](../../../../../src/controller/link_previews.spec.md)
(`FR-UNFURL`, the endpoint that makes previews),
[`blobs.spec.md`](../../../../../src/controller/blobs.spec.md) (`FR-BLOB`),
[`ImageBlock.spec.md`](ImageBlock.spec.md) (`FR-IMAGE`, the block this one
follows), [`PageSections.spec.md`](../page/PageSections.spec.md) (`FR-SECTION`),
[`RichTextEditor.spec.md`](../editor/RichTextEditor.spec.md) (`FR-EDITOR`,
links in text), [`properties.spec.md`](../../models/page/properties.spec.md)
(`FR-PROP`, links in properties and table cells), DR-0047, DR-0048 (the
stored card layout), DR-0049 (block alignment, as images have it), and
DR-0059 (the stored card alignment).

## Context

A link in a page's text is a Link mark (`FR-EDITOR-018`). A previewed link is
a page block: an opaque widget whose value is one entry in `page_blocks`
(DR-0014). The member who adds the link asks the server for its preview once
and stores it in the block; readers see the stored preview and never contact
the linked site (DR-0047).

## Actors

- **Writer** — a member who can write the page; pastes links, switches them
  between compact and preview, and asks for previews.
- **Reader** — anyone who can read the page; sees link blocks.

## Definitions

- **Link value** — `{ href, preview? }`; `preview` is
  `{ title, description?, site?, image?: { blob } }` (DR-0047).
- **Link block** — a page block of type `link` whose value is a link value
  and, optionally, its card layout and its card alignment:
  `{ href, preview?, layout?, align? }` (DR-0048, DR-0059).
- **Card layout** — how a link block's card places its image: **side** (the
  default) puts the image beside the text; **stacked** puts it above.
- **Card alignment** — where a link block's card sits in the page column:
  **left** (the default, stored by leaving `align` out), **centre**
  (`center`), or **right** (`right`), as an image block's alignment
  (`FR-IMAGE-046`).
- **Lone link** — pasted plain text that is, after trimming, exactly one
  `http` or `https` URL.

## Functional requirements

### Adding links

- **FR-LINK-001** When a writer pastes a lone link, and nothing else, into an
  empty paragraph of a page's body, the page shall replace that paragraph
  with a link block for the link and ask for its preview (`FR-LINK-003`).
- **FR-LINK-002** When a writer pastes a lone link anywhere else (into text,
  a heading, a checklist entry, or a table or property editor), the link
  shall be added as it is today (`FR-EDITOR-018`, `FR-PROP`), not as a block.
- **FR-LINK-003** To ask for a preview, the page shall send the link through
  GraphQL `Mutation.previewLink` with the page as `documentId` (`FR-UNFURL-001`,
  `FR-GRAPHQL-063`). When the answer arrives and the block still holds the same
  link, the page shall store the preview in the block, so every reader sees it.
- **FR-LINK-004** When there is no connection, the server answers anything but
  `200`, or the page is left before the answer arrives, the block shall keep
  its link without a preview, and nothing shall be shown as an error.
- **FR-LINK-005** While the page is waiting for a block's preview, the writer
  who asked shall see that block in a loading state; other members see the
  block without a preview until the preview is stored.

### Showing

- **FR-LINK-010** A link block with a preview shall show a card with the
  image (when there is one), placed as the block's card layout says
  (`FR-LINK-016`, `FR-LINK-017`), the title, the description (when there is
  one), and the site. The card's title shall be a
  link to the block's `href` that opens in a new tab without a referrer or
  an opener, and the whole card shall follow it when clicked.
- **FR-LINK-011** A link block without a preview shall show the link's host
  as its title and the full link below it, in the same card shape.
- **FR-LINK-012** When the card's image cannot be loaded (deleted, no access,
  or offline), the card shall show without the image, never as a broken
  image.
- **FR-LINK-013** Showing a link block shall load nothing from the linked site
  or the image's original site; the only request is for the thumbnail blob
  (`/api/blobs/{id}`).
- **FR-LINK-014** Link blocks shall show on read-only pages and to readers;
  the ways to change them (`FR-LINK-001`, `FR-LINK-020`–`FR-LINK-022`,
  `FR-LINK-040`, `FR-LINK-042`, `FR-LINK-057`, `FR-LINK-058`,
  `FR-LINK-060`) apply only where the page is writable.
- **FR-LINK-015** The view source picker shall not offer link blocks as a view
  source.
- **FR-LINK-016** In the side layout, the card shall show its image at the
  start of the line (the left in left-to-right text), as tall as the text
  beside it, and the title, description, and site after it.
- **FR-LINK-017** In the stacked layout, the card shall show its image across
  the top of the card in a fixed-ratio area, and the title, description, and
  site below it.
- **FR-LINK-018** A card without an image (no preview, a preview without
  one, or an image that cannot be loaded, `FR-LINK-012`) shall show its text
  the same way in both layouts.
- **FR-LINK-019** When a card in the side layout is too narrow to hold its
  text beside its image, the image shall go above the text, as in the
  stacked layout.

### Compact and preview

- **FR-LINK-020** A writer shall be able to turn a link block into a compact
  link with **Show as link** (the link choice of `FR-LINK-042`): the block
  shall be replaced by a paragraph holding the link as linked text (the
  `href`), and its preview dropped.
- **FR-LINK-021** A writer shall be able to turn a link in the text into a
  link block by choosing a card layout in the link editor (`FR-LINK-042`):
  the link's text shall leave its paragraph, the text before it and after it
  shall stay as paragraphs of their own (an empty one is dropped), the link
  block shall go between them in the chosen layout, and its preview shall be
  asked for (`FR-LINK-003`).
- **FR-LINK-022** A writer shall be able to ask again for the preview of a
  link block that has none with **Load preview**, while online.
- **FR-LINK-023** Each of these changes, and a stored preview, shall be one
  undoable step.
- **FR-LINK-024** On a device that can hover, the actions on a link block
  (**Copy link** of `FR-LINK-049`, and for a writer the choices of
  `FR-LINK-042`, the alignment button of `FR-LINK-057`, and **Load
  preview**) shall be inside
  the card, in its bottom corner at the end of the line (the bottom right in
  left-to-right text).
- **FR-LINK-025** On a device that can hover, the actions shall show only
  while the pointer is over the card or focus is within it; while hidden,
  they shall not respond to the pointer.
- **FR-LINK-026** On a device that cannot hover, a link block's card shall
  show, in place of its actions, one **More** button inside the card after
  its text at the end of the line, at least 44 by 44 pixels and covering
  none of the card's text, that opens the card's action sheet
  (`FR-LINK-052`).
- **FR-LINK-027** Using an action shall not open the link.

### Card layout

- **FR-LINK-040** A writer shall be able to switch a link block between the
  side and stacked layouts with the card's choices (`FR-LINK-042`), as one
  undoable step.
- **FR-LINK-041** A link block shall keep its layout when its preview is
  stored (`FR-LINK-003`, `FR-LINK-022`) and when it is copied and pasted
  (`FR-LINK-031`).
- **FR-LINK-042** A link block's card, the link editor of a link in the
  page's text, and the popup beside such a link (`FR-LINK-046`) shall offer
  the same three choices for how the link is shown:
  as a link in the text, as a card with the image beside the text, and as a
  card with the image on top. The choice in use shall be reported as such
  (link for a link in the text, the block's layout on a card), and each other choice
  shall switch to it: link through `FR-LINK-020`, a card layout from the
  text through `FR-LINK-021`, and the other layout on a card through
  `FR-LINK-040`.
- **FR-LINK-043** A block's layout shall be stored in the block, so every
  reader of the page sees the same layout.
- **FR-LINK-044** A card without an image shall offer the layout choices
  too, and show the chosen layout once it has an image (`FR-LINK-018`).
- **FR-LINK-045** A stored or pasted layout that is neither side nor stacked
  shall be read as side.
- **FR-LINK-046** While a writer's mouse is over a link of the page's text
  that the link editor could turn into a block (`FR-LINK-021`), a popup
  under the link, its end aligned with the end of the link, shall offer the
  choices of `FR-LINK-042`, with link reported as in use; a card choice
  shall do what it does in the link editor. The popup shall stay while the
  mouse moves onto it, close when the mouse has left both, on Escape, on
  typing, on scrolling, and when a mouse button is pressed, and shall not
  take the focus.
- **FR-LINK-047** The popup of `FR-LINK-046` shall offer, before the choices
  and set apart from them, a **Copy link** button that puts the link's
  address on the clipboard as plain text and as a link, also where the
  browser refuses the page the clipboard (`FR-SECTION-088`), and shows
  whether the copy was made.
- **FR-LINK-048** The popup of `FR-LINK-046` shall not appear while a mouse
  button is held down or Shift is held, as the formatting toolbar does not
  while a selection is being made.
- **FR-LINK-049** A link block's actions shall offer, to readers and
  writers, first and set apart from the ways to change the block, a **Copy
  link** button that copies the block as copying it with the page would
  (`FR-LINK-031`): its address as plain text and as a link, and the block
  with its preview and layout for a paste in the app, which then asks for no
  preview; it shall work where the browser refuses the page the clipboard
  (`FR-SECTION-088`), and show whether the copy was made.

### Card alignment

A link block in a page may hold an alignment chosen by a writer (DR-0059),
as an image block does (`FR-IMAGE-046`, DR-0049). Without one its card sits
at the left of the page column.

- **FR-LINK-056** The system shall place a link block's card at the left, in
  the middle, or at the right of the page column, as the block's alignment
  says, for every reader of the page, read-only pages included
  (`FR-LINK-014`). The block shall be exactly as wide as its card and sit
  where the card sits, as an image block hugs its image (`FR-IMAGE-010`), so
  the positions before and after the block (`FR-SECTION-050`,
  `FR-SECTION-089`) stand beside the card. A card that is as wide as the
  page column, or that the column makes narrower than its own widest size
  (`FR-LINK-019`), shall fill the column whatever its alignment.
- **FR-LINK-057** On a device that can hover, a link block in a page the
  member can write shall offer among the card's actions (`FR-LINK-024`,
  `FR-LINK-025`) an **Alignment** button, which draws the alignment in force.
  Activating it shall expand a panel above the actions, drawn as an image's
  layout panel is (`FR-IMAGE-045`), that offers **Align left**, **Align
  centre**, and **Align right**, with the alignment in force shown pressed.
  While the panel is open the actions shall stay shown. The panel shall
  close when the button is activated again, on Escape (focus goes back to
  the button when it was in the panel), on a press outside the link block,
  and when focus leaves the link block. Using the button or the panel shall
  not open the link (`FR-LINK-027`). Readers shall see neither the button
  nor the panel.
- **FR-LINK-058** When a writer chooses an alignment other than the one in
  force, the system shall store it in the block as one undoable step
  (`FR-LINK-023`) and show it to every reader (`FR-LINK-056`); left is stored
  by leaving `align` out. Choosing the alignment in force shall store
  nothing.
- **FR-LINK-059** A link block shall keep its alignment when its preview is
  stored (`FR-LINK-003`, `FR-LINK-022`), when its layout changes
  (`FR-LINK-040`), when it is copied with the page or with **Copy link** and
  pasted (`FR-LINK-031`, `FR-LINK-049`), and when its page is duplicated. A
  stored or pasted alignment other than centre or right shall be read as
  left, as clipboard content is untrusted (`FR-SECTION-063`).
- **FR-LINK-060** For a writer of a link block in a page, the action sheet
  (`FR-LINK-052`) shall also list **Align left**, **Align centre**, and
  **Align right** as rows, with the alignment in force marked; choosing one
  shall do what `FR-LINK-058` says and close the sheet (`FR-LINK-053`).

### Touch

- **FR-LINK-050** On a touch screen, when a member presses and holds a link
  block's card, outside its buttons, for half a second without moving, the
  system shall open the card's action sheet (`FR-LINK-052`); the card's link
  shall not open, and the browser shall show neither its own menu nor a
  text selection.
- **FR-LINK-051** On a touch screen, when a writer presses and holds a link
  of the page's text that the link editor could turn into a block
  (`FR-LINK-021`) for half a second without moving, the system shall open
  that link's action sheet, likewise without opening the link or showing
  the browser's menu or a text selection.
- **FR-LINK-052** The action sheet shall be a panel along the bottom of the
  screen, named by the link's title (its host when it has no preview), that
  blocks the page while open and lists, as labeled rows at least 44 pixels
  tall: **Open link**; **Copy link**, which copies as `FR-LINK-049` does
  for a card and as `FR-LINK-047` does for a link in the text; for a
  writer, the choices of `FR-LINK-042` with the one in use marked; and
  **Load preview** where `FR-LINK-022` offers it.
- **FR-LINK-053** Choosing a row of the action sheet shall do what the same
  action does on the card or in the link popup, and then close the sheet;
  after **Copy link** the sheet shall first show whether the copy was made.
- **FR-LINK-054** The action sheet shall close with its **Close** button, a
  tap outside it, Escape, and the back gesture, and focus shall return to
  where it was before the sheet opened.
- **FR-LINK-055** A press that moves, scrolls the page, or ends before half
  a second shall not open the action sheet, and shall do what it does
  without this feature: a quick tap on a link opens it (`FR-LINK-010`).

### Editing as a block

- **FR-LINK-030** A link block shall be removed, undone, and redone like any
  other block (`FR-SECTION-010`, `FR-SECTION-011`, `FR-SECTION-051`,
  `FR-SECTION-052`).
- **FR-LINK-031** Copying a selection that includes link blocks and pasting it
  shall paste link blocks with the same links and previews, without asking
  for them again. Clipboard content is untrusted (`FR-SECTION-063`): a pasted
  link block whose `href` is not an `http` or `https` URL shall be dropped,
  and a preview with an invalid part (an image blob id that is not a UUID,
  texts that are not strings or are longer than `FR-UNFURL-022` allows) shall
  be dropped from the block.
- **FR-LINK-032** After pasting link blocks whose preview has an image into a
  page, and after a page holding them is duplicated, the page shall add
  itself as a referrer of each image's blob (`FR-BLOB-015`), with the same
  warning as images when that fails (`FR-IMAGE-022`, `FR-IMAGE-023`).

## Out of scope

- A slash command to insert a link block.
- Refreshing a stored preview when the linked site changes.
- Previews of links inside text, headings, and checklist entries.
- Removing a page as a referrer of a thumbnail when its block is removed.
- Aligning a link object on a canvas, which its frame places
  (`FR-CANVAS-180`), or a `url` value's card in a property or table cell.
- A width for a link block's card chosen by a writer.

## Acceptance criteria

- `FR-LINK-059` — `web/src/lib/models/page/link.test.ts` reads `center` and
  `right` and any other alignment as left (`linkBlockAlign`);
  `web/src/lib/editor/pageClipboard.test.ts` pastes a link block with its
  alignment and drops an invalid one. A duplicated page is cloned from its
  source's whole state (`planDeepClone` in `deepClone.ts`, called by
  `duplicate.ts`), so the alignment is kept as every other field of the
  block's value is; no test of its own covers duplication.
- `FR-LINK-058`, `FR-LINK-059`, `FR-LINK-023` —
  `web/src/lib/app/page/linkBlocks.test.ts` stores centre and right through the
  page editor and left by leaving `align` out, writes nothing for the
  alignment in force or for a reader, records one step of the page's
  history without an editor, and keeps the alignment when a preview is
  stored and when the layout changes.
- `FR-LINK-056`–`FR-LINK-058`, `FR-LINK-014`, `FR-LINK-049` —
  `web/src/lib/components/media/LinkBlock.test.ts` offers a reader no
  button or panel; offers a writer the
  **Alignment** button with the panel closed, opens the panel from it with
  the alignment in force pressed, reports only another choice, keeps the
  panel open after a choice, and closes it from its button, on Escape (focus
  back on the button), on a press outside the block, and when focus leaves
  the block; **Copy link** copies the alignment.
- `FR-LINK-060`, `FR-LINK-053` —
  `web/src/lib/components/media/LinkPreviewCard.browser.test.ts` holds a
  writer's card: the sheet lists the three alignments in rows at least 44
  pixels tall with the one in force marked; choosing it again stores
  nothing, another reaches the block, and either closes the sheet; a
  reader's sheet lists none. Where nothing can hover, a writer's card that
  offers alignment still shows **More** alone (`FR-LINK-026`,
  `FR-LINK-057`): the **Alignment** button is in the sheet only.
- `FR-LINK-056`, `FR-LINK-058`, `FR-LINK-060`, `FR-LINK-023`,
  `FR-LINK-019` — `web/src/lib/components/media/LinkBlock.browser.test.ts`
  (`aligning the card`) widens the window to 1280 pixels, chooses **Align
  centre** and **Align right** from a card's sheet in a page, finds each
  stored and the card in the middle and at the right of the column, the
  block exactly as wide as the card and the caret after it beside the card,
  and undoes each as one step back to the left; on a read-only page a
  reader finds a right-aligned card at the right of the column and no
  **Alignment** button (`FR-LINK-014`); in the 414-pixel window a
  right-aligned card fills the column.

- `FR-LINK-003`, `FR-LINK-004`, `FR-LINK-014`, `FR-LINK-022`, `FR-LINK-023` —
  `web/src/lib/app/page/linkBlocks.test.ts` asks with the page as `document` and
  the block id as the pending key, stores an answered preview only into a
  block that still holds the same link, keeps the block on failures and a
  left page, asks nothing for a reader, and records the stored preview as one
  undoable step.
- `FR-LINK-010`–`FR-LINK-014`, `FR-LINK-020`, `FR-LINK-022` —
  `web/src/lib/components/media/LinkBlock.test.ts` renders a card with and
  without a preview, hides an image that fails, links with
  `noopener noreferrer`, shows no link for a stored value that is not `http`
  or `https`, and offers **Show as link** and **Load preview** only to a
  writer (**Load preview** only without a preview, online, and not loading).
- `FR-LINK-016`, `FR-LINK-017`, `FR-LINK-024`, `FR-LINK-040`,
  `FR-LINK-042`–`FR-LINK-045` —
  `web/src/lib/components/media/LinkBlock.test.ts` puts the actions inside the
  card, shows the stored layout (any other value as side), offers the three
  choices with the layout in use reported and only another choice acted on
  (link as Show as link), and offers them to a writer of every card, with or
  without an image or a preview, and never to a reader.
- `FR-LINK-049`, `FR-LINK-031`, `FR-LINK-014` —
  `web/src/lib/components/media/LinkBlock.test.ts` gives a reader nothing but
  **Copy link**, puts it first and set apart from the choices, and asserts
  it copies the address as text and as a link and the block with its
  preview and layout in the app's format, then shows "Copied".
- `FR-LINK-016`–`FR-LINK-019`, `FR-LINK-026`, `FR-LINK-027` —
  `web/src/lib/components/media/LinkPreviewCard.browser.test.ts` answers the
  thumbnail through the browser's network layer and measures the card: in
  the side layout the image is at the start edge and as tall as the card,
  and on top in a narrow card; in the stacked layout it is across the top at
  1.91:1; a card without an image is the same in both. Its browser is a
  touch device: only More shows, at least 44 by 44 pixels, after the card's
  text at the end of the line, covering none of it and reached by the
  finger, and using it follows no link.
- `FR-LINK-050`, `FR-LINK-052`–`FR-LINK-055` —
  `web/src/lib/components/media/LinkPreviewCard.browser.test.ts` holds a
  card's link with a touch pointer: the sheet opens along the bottom of the
  screen, named by the title, with rows at least 44 pixels tall and the
  layout in use marked; the browser's menu and the release's click are
  called off; a choice reaches the block and closes the sheet; a tap and a
  moving finger open nothing and still reach the link; a reader gets Open
  link and Copy link, which shows "Copied" and closes the sheet, and Close
  closes it.
- `FR-LINK-051`, `FR-LINK-055` —
  `web/src/lib/components/media/LinkBlock.browser.test.ts` holds a link of
  the page's text: its sheet opens, named by its host, with Link marked, the
  link does not open, and **Image on top** makes a stacked block; a quick
  tap opens the link. The page tests reach a card's choices through More
  and its sheet, as a touch device does.
- `FR-PROP-066` — `web/src/lib/components/properties/PropertyValueDisplay.test.ts`
  shows a `url` value's card in the side layout without actions.
- `FR-LINK-040`, `FR-LINK-041`, `FR-LINK-043`, `FR-LINK-045` —
  `web/src/lib/app/page/linkBlocks.test.ts` stores
  the layout through the page editor (side by leaving it out), writes
  nothing for the layout in use or for a reader, records one step of the
  page's history without an editor, and keeps the layout when a preview is
  stored; `web/src/lib/models/page/link.test.ts` and
  `web/src/lib/editor/pageClipboard.test.ts` keep `stacked` and read any
  other layout as side.
- `FR-LINK-040`–`FR-LINK-042`, `FR-LINK-021`, `FR-LINK-046`–`FR-LINK-048` —
  `web/src/lib/components/media/LinkBlock.browser.test.ts` chooses the stacked
  layout on a card in a page, sees it stored and shown, and undoes it; from
  a link in the text, the link editor reports link as the choice in use and
  **Image on top** makes a stacked block that keeps its layout when its
  preview is stored; a mouse over a link shows the popup beside its end
  without taking the focus, Escape puts it away, and its **Image on top**
  makes a stacked block (`FR-LINK-046`); the popup sits under the link with
  its end at the link's end, and its **Copy link** comes first, set apart,
  and copies the address as text and as a link (`FR-LINK-047`); a mouse
  over the link with a button or Shift held shows no popup, and a press
  puts it away (`FR-LINK-048`); showing a card as a link leaves no Svelte
  warning behind.
- `FR-LINK-010` — `web/src/lib/components/editor/RichTextEditor.test.ts`
  clicks a text link that carries a link card's class and expects the editor
  to open it in a new tab without an opener, not the browser to follow the
  link's own `rel` and `target`.
- `FR-LINK-001`, `FR-LINK-002` — `web/src/lib/editor/clipboardHtml.test.ts`
  takes pasted HTML as a lone link only when it holds nothing but that link.
- `FR-LINK-031` — `web/src/lib/models/page/link.test.ts` and
  `web/src/lib/editor/pageClipboard.test.ts` keep valid link blocks and drop
  invalid links and preview parts.
- `FR-LINK-032` — `web/src/lib/app/page/imageUpload.test.ts` adds each thumbnail's
  reference once.
- `FR-LINK-015` — `web/src/lib/app/page/viewSource.test.ts` leaves link blocks out
  of the view source candidates and refuses them as a view target.
- `FR-LINK-001`, `FR-LINK-002`, `FR-LINK-005`, `FR-LINK-020`, `FR-LINK-021`,
  `FR-LINK-023`, `FR-LINK-030` —
  `web/src/lib/components/media/LinkBlock.browser.test.ts` pastes a lone link
  into an empty paragraph and into text, a heading, and beside other content
  with a stubbed endpoint, switches between link and block both ways, and
  undoes each step: the stored preview first, then the block. With nothing
  after it, the caret stops right after a new block (`FR-SECTION-028`).
- Running-app check: see `link_previews.spec.md`; also, the three choices
  switch a link among link, image beside text, and image on top from both
  the card and the link editor, and a reader of the page sees the card while
  the server receives no preview request. With a mouse (`FR-LINK-024`,
  `FR-LINK-025`), the actions sit in the card's bottom corner at the end of
  the line and appear only while the card is hovered or focused; while
  hidden, the pointer at their place reaches the card's link. Another
  member's open page shows the same layout. On a phone (`FR-LINK-050`,
  `FR-LINK-051`), holding a card or a link of the text opens the sheet
  without the browser's own link menu, and the sheet slides up from the
  bottom. With a mouse (`FR-LINK-056`–`FR-LINK-058`), the **Alignment**
  button among the card's actions opens its panel above the actions, the
  actions stay shown while it is open, **Align centre** and **Align right**
  move the card and undo moves it back, and a reader of the page sees the
  card where it was aligned.
