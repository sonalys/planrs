# Image Block Specification

Status: proposed (2026-12-02)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: image blocks in a page: inserting them from the slash menu, by pasting
image files, and by dropping image files; uploading the image; showing it;
and how image blocks behave as blocks (removal, undo, copy and paste).

Implemented by: `ImageBlock.svelte` (rendering), `imageUpload.svelte.ts`
(upload state, validation, and references), `imageFiles.ts` (picking and
filtering image files), `models/image.ts` (the block value), `client.ts`
(`uploadBlob`, `addBlobReference`, `blobUrl`), `sectionCommands.ts` and
`sectionCommands.svelte.ts` (the **Image** command), `RichTextEditor.svelte`
(paste and drop of image files, and the place fixed when they arrive),
`richTextSelection.ts` (`dropFiles`, a drop beside the text),
`PageSections.svelte` (block rendering, insertion, the upload status, and the
file-drop guard), `PageBody.svelte`,
`pageSections.svelte.ts` (references for pasted blocks), `duplicate.ts`
(references for a duplicated page), `virtualSections.ts` (the `image` widget
kind), `pageClipboard.ts` (image blocks on the clipboard),
`viewSource.svelte.ts` and `viewPreviews.ts` (no image view sources, labels),
`pageSectionFocus.ts` (arrow keys past an image), `types.ts` and
`pageModel.ts` (the block type), and `.image-block` in `app.css`.

Related specs: [`blobs.spec.md`](../../../../../src/controller/blobs.spec.md)
(`FR-BLOB`, the upload and download endpoints),
[`PageSections.spec.md`](PageSections.spec.md) (`FR-SECTION`, block
placement, removal, undo, clipboard),
[`RichTextEditor.spec.md`](../editor/RichTextEditor.spec.md) (`FR-EDITOR`),
and DR-0042.

## Context

A page is an ordered list of blocks in one editor (DR-0014, DR-0015). Text
and headings live in the `page-body` fragment; every other block is an opaque
widget whose value is one JSON entry in `page_blocks`. An image block is such
a widget. Its value names a blob document by id (`FR-BLOB`); the bytes are
fetched from `/api/blobs/{id}` only when the block is shown, so a page stays
small to sync and cache. The page that shows an image is one of the blob's
referrers, which is what lets the page's readers read it (`FR-BLOB-022`).

## Actors

- **Writer** — a member who can write the page; inserts and removes image
  blocks.
- **Reader** — anyone who can read the page; sees its image blocks.

## Definitions

- **Image file** — a file whose media type starts with `image/`.
- **Image block** — a page block of type `image` whose value holds the blob
  document id, the image's natural width and height when known, and its text
  alternative.
- **Size limit** — 50 MiB, the blob upload limit (`FR-BLOB-001`).

## Functional requirements

### Inserting

- **FR-IMAGE-001** On a page the member can write, the slash menu shall offer
  **Image**. Choosing it shall open the system file picker for image files;
  the chosen image shall be uploaded and inserted as an image block placed as
  a slash-inserted block is (`FR-SECTION-076`). Cancelling the picker shall
  insert nothing.
- **FR-IMAGE-002** When a paste into a page the member can write carries one
  or more image files and no plain text, the page shall upload each image and
  insert one image block per image, in clipboard order, placed as pasted
  blocks are (`FR-SECTION-075`).
- **FR-IMAGE-027** When image files without plain text are pasted on a page
  the member can write while the caret is not in the page's text (nothing
  is focused, or a block such as an image, table, or canvas is selected or
  focused), the page shall upload them and insert their image blocks right
  after that block, or at the end of the page when no block is selected or
  focused, so an image can be pasted without first placing a caret or
  choosing a command. A paste into a text field, such as the title, a
  property value, or a table cell being edited, shall be left to that field.
- **FR-IMAGE-003** When image files are dropped onto the body of a page the
  member can write, the page shall upload each image and insert one image
  block per image, in drop order: at the drop point when they are dropped on
  text, and right after the block when they are dropped on a block such as
  an image, table, or canvas. The place is decided when the files are dropped;
  edits made while they upload shall not move them elsewhere.
- **FR-IMAGE-004** Paste and drop shall ignore files that are not image files,
  and dropping any file onto the page shall never make the browser leave the
  app to open the file.
- **FR-IMAGE-005** The page shall upload an image for the page itself (the
  upload's `document` is the page), so the page becomes the blob's first
  referrer and its readers can see the image (`FR-BLOB-004`,
  `FR-BLOB-022`).
- **FR-IMAGE-006** The page shall not upload an image larger than the size
  limit; it shall show an error that names the limit and insert no block for
  that image.
- **FR-IMAGE-007** When an upload fails (no connection, refused, or a server
  error), the page shall show an error and insert no block for that image.
  Other images of the same paste, drop, or pick are unaffected.
- **FR-IMAGE-008** While at least one image is uploading, the page shall show
  a status saying that images are uploading, and remove it when the last
  upload ends.
- **FR-IMAGE-009** An image block shall be inserted only after its upload
  succeeds, so collaborators never see a block without an image. When the
  member has left the page by then, the page shall show an error naming the
  images that were not added.

### Showing

- **FR-IMAGE-010** An image block shall show its image at its natural size,
  scaled down to the page width with its aspect ratio kept, and shall reserve
  the image's natural width and height before the image loads. The block
  shall be only as wide as the image is shown, never stretched to the page
  width: its frame, focus border (`FR-IMAGE-028`), selected state, and the
  caret after it (`FR-SECTION-050`) follow the image's box.
- **FR-IMAGE-011** An image block's image shall have a text alternative: the
  uploaded file's name without its extension, or `Image` when the file had no
  name.
- **FR-IMAGE-012** When an image block's image cannot be loaded (deleted, no
  access, or offline), the block shall show a message that the image is
  unavailable instead of a broken image, and shall try again when the
  browser comes back online. When the image's natural size is known, the
  message shall take the box the image would take, with the image's aspect
  ratio, so the page does not shift when the image comes back.
- **FR-IMAGE-013** Image blocks shall show on read-only pages and to readers;
  the ways to insert one (`FR-IMAGE-001`–`FR-IMAGE-003`) apply only where the
  page is writable.
- **FR-IMAGE-014** The view source picker shall not offer image blocks as a
  view source.

### Editing as a block

- **FR-IMAGE-020** An image block shall be removed, undone, and redone like
  any other block (`FR-SECTION-010`, `FR-SECTION-011`, `FR-SECTION-051`,
  `FR-SECTION-052`); an undone removal shall show the same image again without
  uploading it again.
- **FR-IMAGE-021** Copying a selection that includes image blocks and pasting
  it shall paste image blocks that show the same images without uploading
  them again. A pasted image block whose blob id is not a UUID shall be
  dropped, as clipboard content is untrusted (`FR-SECTION-063`).
- **FR-IMAGE-022** After pasting image blocks into a page, the page shall add
  itself as a referrer of each pasted image's blob (`FR-BLOB-015`), so the
  page's readers can see them. When adding a reference fails, the paste shall
  stay and the page shall show one warning that some images may not be
  visible to the page's other readers.
- **FR-IMAGE-023** After a page is duplicated, the new page shall be added as a
  referrer of the blob of every image block it holds, with the same warning
  when that fails.
- **FR-IMAGE-024** Clicking an image block shall select the whole block and
  show it as selected, so that copy, cut, Backspace, and Delete apply to it as
  to any wholly selected block (`FR-SECTION-057`, `FR-SECTION-058`).
- **FR-IMAGE-028** An image block shall take focus when it is clicked or
  reached with the arrow keys (`FR-SECTION-009`), and while it has focus or
  is selected (`FR-IMAGE-024`) it shall show an indicator border around the
  image, with at least 3:1 contrast against the page and visible in forced
  colors mode. The border shall go away when the block loses both focus and
  selection.
- **FR-IMAGE-029** While an image block has focus, the arrow keys shall move
  as they do out of a checklist's or table's fields: ArrowRight to the
  position after the block (`FR-SECTION-010`, shown as in
  `FR-SECTION-050`), ArrowDown to the start of the next block, or to the
  position after the block when it is the page's last block
  (`FR-SECTION-029`), and ArrowLeft and ArrowUp to the end of the block
  above, keeping focus on the image when there is none. Backspace and Delete
  shall remove the block (`FR-SECTION-010`). From the position after the
  block, ArrowLeft and ArrowUp shall give the image focus again
  (`FR-SECTION-028`). No arrow key shall add a block.
- **FR-IMAGE-025** When a copy or cut selects exactly one image block and
  nothing else, and the browser lets the page write images to the
  clipboard, the clipboard shall carry the image as `image/png` (converted
  when it is stored in another format) together with the planrs
  representation of the block (`FR-IMAGE-021`), so other applications paste
  the image. When the image cannot be read or converted, the copy shall
  still carry the planrs representation.
- **FR-IMAGE-026** When a paste into a page carries the planrs representation
  of blocks, the page shall paste those blocks, naming the same blobs
  without uploading anything (`FR-IMAGE-021`, `FR-IMAGE-022`), even when the
  clipboard also carries image files.

## Out of scope

- Offline uploads and offline display of images.
- Resizing, cropping, captions, editing the text alternative, and alignment.
- Views of an image block (`FR-SECTION-077`).
- Removing a page as a referrer when its image block is removed: referrers
  are only added (DR-0042).
- Non-image files as blocks.

## Acceptance criteria

- `FR-IMAGE-005`–`FR-IMAGE-008` — `web/src/lib/app/imageUpload.test.ts`
  checks the size limit, the request to `/api/blobs` with the page as parent,
  failures, and the uploading status.
- `FR-IMAGE-010` (block width) — `web/src/lib/components/page/ImageBlock.browser.test.ts`
  asserts an image narrower than the page gives a block, focus outline, and
  after-block caret no wider than the image, and an image wider than the
  page is scaled down with its aspect ratio kept.
- `FR-IMAGE-010`–`FR-IMAGE-012` — `web/src/lib/components/page/ImageBlock.test.ts`
  renders the image with its size and text alternative and the unavailable
  message.
- `FR-IMAGE-021` — `web/src/lib/editor/pageClipboard.test.ts` keeps valid
  image blocks and drops invalid ones.
- `FR-IMAGE-029` — `web/src/lib/components/page/ImageBlock.browser.test.ts`
  focuses an image between two paragraphs and presses each arrow key,
  Backspace, and Delete; ArrowDown on an image that is the last block; and
  ArrowLeft back from the position after the block.
- `FR-IMAGE-028` — `web/src/lib/components/page/ImageBlock.browser.test.ts`
  focuses an image block by click and by arrow key and reads its indicator
  outline; running-app check of the border in light, dark, and forced colors.
- `FR-IMAGE-027` — `web/src/lib/components/page/ImageBlock.browser.test.ts`
  pastes image files with nothing focused, with an image block selected, and
  on a page whose only block is an image, and leaves a paste into the title
  alone.
- `FR-IMAGE-024`–`FR-IMAGE-026` — `web/src/lib/components/page/ImageBlock.browser.test.ts`
  selects an image block by clicking it, copies it with an `image/png` part
  and the planrs representation, and pastes that copy as the same blob
  without an upload; `web/src/lib/editor/clipboardCommands.test.ts` writes
  the image part.
- `FR-IMAGE-022`, `FR-IMAGE-023` — `web/src/lib/app/imageUpload.test.ts`
  adds each valid blob reference once; `web/src/lib/app/imageReferences.test.ts`
  runs the paste and duplication code, which add references for pasted and
  duplicated image blocks and warn once on failure, after the success notice.
- `FR-IMAGE-014` — `web/src/lib/app/viewSource.test.ts` leaves image blocks
  out of the view source candidates and refuses them as a view target.
- `FR-IMAGE-001`–`FR-IMAGE-004`, `FR-IMAGE-009`, `FR-IMAGE-020` — `web/src/lib/components/page/ImageBlock.browser.test.ts`
  inserts image blocks by slash command, paste, and drop with a stubbed
  upload, ignores other files, and removes and restores a block with undo.
- Running-app check: pasting a screenshot and dropping an image file into a
  page show image blocks; reloading shows them again; a second member who can
  read the page sees them; an image block pasted into a page the second
  member can read, but the first page they cannot, shows its image to them.
