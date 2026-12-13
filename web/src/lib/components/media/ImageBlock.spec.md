# Image Block Specification

Status: implemented (2026-12-13)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: image blocks in a page: inserting them from the slash menu, by pasting
image files, and by dropping image files; uploading the image, also while
offline; showing it; and how image blocks behave as blocks (removal, undo,
copy and paste).

Implemented by: `ImageBlock.svelte` (shell, layout panel, focus target, and
selected state), `BlobPickerDialog.svelte` (uploaded media picker portal),
`BlobPickerHost.svelte` (app overlay host), `app/page/blobPicker.svelte.ts`
(portal state, search, pagination, existing selection, and offline fallback),
`imageLoader.ts` (downloading, the image states, queued-blob
reading, owner-cached offline reading, and retries), `imageResize.ts` (drag handle pointer tracking, width
clamping, and slider layout helpers), `imageUpload.svelte.ts`
(upload state, validation, references, the offline path, and the notice
for refused queued images), `blobQueue.ts` (keeping, showing, sending, and re-syncing queued uploads,
references, and cleaned-up blobs), `offline.ts` (`offlineBlobStore.ts` for the
`blobs` queue store and `offlineBlobCache.ts` for the SHA-256 deduplicated local
blob cache), `workspaceCore.ts` and `workspaceClient.ts` (GraphQL `uploadedBlobs` and
`addBlobReference` online/offline routing, `uploadBlob` fallback, and local WASM
`uploaded_blobs` catalog), `documentBlobs.ts` (extracting blob ids from synced document
snapshots), `workspaceSocket.ts` (`queueBlobUpload` makes the pending blob
document through the document queue; `flushBlobQueue` sends the queue after it
and reconciles blobs of synced offline documents),
`connection.svelte.ts` (queued records among the unsent changes, the device
owner), `imageFiles.ts` (picking and
filtering image files), `models/page/image.ts` (the block value), `client.ts`
(`uploadBlob`, `blobUrl`), `shownImages.ts` (the bytes
the page shows, by blob, which a copy takes), `sectionCommands.ts` and
`sectionCommands.svelte.ts` (the **Image** command), `RichTextEditor.svelte`
(paste and drop of image files, the place fixed when they arrive, and
`pasteAfter` for a paste outside the page text), `imageBlocks.ts`
(storing a size and alignment, DR-0049),
`richTextSelection.ts` (`dropFiles`, a drop beside the text;
`previewFileDrop`, the drop preview; `pasteAfter`), `imageDropPreview.ts`
(the drop preview: its place, its boxes, and the drop caret it replaces),
`PageSections.svelte` (block rendering, insertion, the upload status, the
file-drop guard and the drop preview's lifetime, selecting and focusing an
image block, its keys, and the
page's paste outside its text), `PageBody.svelte`, `AppOverlays.svelte`,
`pageSections.svelte.ts` (references for pasted blocks), `duplicate.ts`
(references for a duplicated page), `virtualSections.ts` (the `image` widget
kind), `pageClipboard.ts` (image blocks on the clipboard,
`imageClipboardHtml`), `clipboardCommands.ts` (`ClipboardContent.setImage`,
`writeSystemClipboard`, `pngImage`: the `image/png` part),
`viewSource.svelte.ts` and `viewPreviews.ts` (no image view sources, labels),
`pageSectionFocus.ts` (arrow keys onto an image), `types.ts` and
`pageModel.ts` (the block type), `.blob-picker-dialog` in `blob-picker.css`,
and `.image-section`, `.image-block`,
`.image-block-focus`, `.image-block-placeholder`, `.image-block-status`,
`.image-block-badge`, `.image-block-progress`, `.image-block-retry`,
`.image-block-resize`, `.image-block-layout-toggle`, `.image-block-layout`,
`.align-glyph`, and `.image-drop-preview` in `image-block.css`.

Related specs: [`session.spec.md`](../../app/core/session.spec.md) (`FR-SESSION`,
unsent changes), [`blobs.spec.md`](../../../../../src/controller/blobs.spec.md)
(`FR-BLOB`, the upload, search/list, download, and reference endpoints),
[`FileBlock.spec.md`](FileBlock.spec.md) (`FR-FILE`, shared picker portal),
[`PageSections.spec.md`](../page/PageSections.spec.md) (`FR-SECTION`, block
placement, removal, undo, clipboard),
[`RichTextEditor.spec.md`](../editor/RichTextEditor.spec.md) (`FR-EDITOR`),
DR-0042, DR-0045, DR-0046, DR-0049, DR-0092, and DR-0110.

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
  **Image** (`/image`). Choosing it shall open the image picker portal
  (`FR-IMAGE-066`–`070`), allowing the writer to select a previously uploaded
  image or upload new image files via the system file picker or drag-and-drop;
  chosen or uploaded images shall be inserted as image blocks placed as a
  slash-inserted block is (`FR-SECTION-076`). Closing or cancelling the portal
  shall insert nothing.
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
  choosing a command. Copied planrs blocks (`FR-IMAGE-026`) pasted while a
  block has focus shall likewise go right after that block; a focused
  checklist checkbox counts as its checklist block having focus, while copied
  checklist entries stay the checklist's to paste (`FR-CHECK`). A paste into
  a text field, such as the title, a property value, or a table cell being
  edited, shall be left to that field.
- **FR-IMAGE-003** When image files are dropped onto the body of a page the
  member can write, the page shall upload each image and insert one image
  block per image, in drop order: at the drop point when they are dropped on
  text, and right after the block when they are dropped on a block such as
  an image, table, or canvas, also on the text inside such a block, such as
  a checklist entry. The place is decided when the files are dropped;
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
- **FR-IMAGE-007** When an upload is refused or fails with a server error,
  the page shall show an error and insert no block for that image. Other
  images of the same paste, drop, or pick are unaffected. An upload that
  cannot reach the server is queued instead (`FR-IMAGE-030`).
- **FR-IMAGE-008** While at least one image is uploading, the page shall show
  a status saying that images are uploading, and remove it when the last
  upload ends.
- **FR-IMAGE-009** While the device is online, an image block shall be
  inserted only after its upload succeeds, so collaborators do not see a
  block without an image. When the member has left the page by then, the
  page shall show an error naming the images that were not added.

### Drop preview

While image files are dragged over a page, the page shows where a drop
would add them, so a writer can aim it. A browser reveals a dragged file's
content only when it is dropped, so the preview cannot know an image's size;
it shows the box an image block takes until its size is known
(`FR-IMAGE-012`).

- **FR-IMAGE-050** While a drag that carries image files is over the body of
  a page the member can write, the page shall show a preview in the page at
  the place where a drop at the pointer would add the image blocks
  (`FR-IMAGE-003`), and shall move the content after that place down to
  make room for it, as adding the blocks will.
- **FR-IMAGE-051** The preview shall show one box per image file the drag
  carries, each the size and at the side of an image block whose image size
  is not known yet (`FR-IMAGE-012`): 320 pixels wide at four by three,
  scaled down to the page column, at the left. When the browser does not
  tell the dragged files' types, the preview shall count every dragged file
  as an image, and when it does not list the files, one image.
- **FR-IMAGE-052** Over the text of a block, the preview shall stand where
  `FR-SECTION-075` places pasted blocks: dividing the block at the drop
  point, with the text before the point above the preview and the text
  after it below; before the block at the start of its text; and after it
  at its end. Over an empty text block, or below the page's last block when
  that block is an empty text block, the preview shall take that block's
  place and hide it, as the images will replace it.
- **FR-IMAGE-053** Over a block such as an image, table, or checklist, also
  over the text of a checklist entry, the preview shall stand right after
  that block, and below the page's last block it shall stand at the end of
  the page.
- **FR-IMAGE-054** While the pointer is over the preview, the preview shall
  stay where it is, so the room it makes does not move it away from the
  pointer.
- **FR-IMAGE-055** A drop while the preview is shown shall add the image
  blocks where the preview stands.
- **FR-IMAGE-056** The preview shall go away when the drag leaves the page
  body or the window, is cancelled, or ends.
- **FR-IMAGE-057** While the preview is shown, the page shall not show the
  text drop caret, which the preview replaces.
- **FR-IMAGE-058** A drag that carries no image file shall show no preview.
- **FR-IMAGE-059** A drag over a page the member can only read shall show no
  preview.
- **FR-IMAGE-060** Over a canvas that takes dropped images itself
  (`FR-CANVAS-179`), the page shall show no preview.

### Offline

- **FR-IMAGE-030** When the device is offline, or an upload cannot reach the
  server, inserting an image on a page the member can write
  (`FR-IMAGE-001`–`FR-IMAGE-003`, `FR-IMAGE-027`) shall still insert its
  image block at once. The device shall first create the image's blob
  document under an id it chooses, as a pending blob document whose referrer
  is the page (`FR-BLOB-019`), through the same queue as every other
  document it creates offline (DR-0022), so the server has that document
  before it has the page change that shows the block. The device shall keep
  the image's bytes queued for upload. The size limit (`FR-IMAGE-006`)
  applies offline too.
- **FR-IMAGE-031** An image block whose image is queued on the device shall
  show the image from the device (`FR-IMAGE-038`), on every page of that
  device that shows the block, including after a reload.
- **FR-IMAGE-032** When the connection returns and the device owner is
  confirmed (`FR-SESSION-017`), the app shall upload each queued image into
  its pending blob document (`FR-BLOB-018`), in the order queued and after
  the document changes queued before it (`FR-SYNC-011`), and shall delete the
  device's copy only once the server has confirmed the upload. An upload
  answered `404` while its blob document or page is still queued on the
  device shall be tried again later; any other refusal, including a `404`
  once both are on the server, shall drop the upload from the queue with an
  error naming the image. After a server error the device shall try again
  at growing intervals while it stays online. One device sends its queue
  from one tab at a time.
- **FR-IMAGE-033** A reference that cannot reach the server (`FR-IMAGE-022`,
  `FR-IMAGE-023`) shall be queued on the device and sent when the connection
  returns, after the uploads queued before it, instead of warning.
- **FR-IMAGE-034** Queued uploads and references are unsent changes: they
  shall be counted when signing out (`FR-SESSION-003`) and when the session
  ends (`FR-SESSION-010`), kept while the session has ended
  (`FR-SESSION-011`), sent when the device owner signs in again
  (`FR-SESSION-013`), and never sent as another account (`FR-SESSION-020`).
- **FR-IMAGE-035** When the device cannot store a queued image (its storage
  is full or unavailable), the page shall show an error naming the image and
  insert no block for it.
- **FR-IMAGE-061** When the device uploads a blob (online or from the offline
  upload queue) or downloads a blob to display it, the device shall keep a
  local copy of its bytes in offline storage, deduplicated by SHA-256 digest
  and bounded in total size (evicting the least recently used entries and
  removing stored bytes once no entry names their digest), scoped to the
  device owner and cleared with the rest of the device data (`FR-SESSION-004`,
  `FR-SESSION-020`).
- **FR-IMAGE-062** When a queued blob reference (`FR-IMAGE-033`) is answered
  `404` after neither the blob nor the referring document is still queued for
  creation, and the device holds the blob's bytes for the device owner, the
  app shall re-upload the blob under its original blob id for that referring
  document (`FR-BLOB-018`, `FR-BLOB-033`) instead of dropping the reference;
  when the server answers `200` (already recreated by the same account) or
  `403` (concurrently recreated by another account), the app shall retry
  adding the reference once.
- **FR-IMAGE-063** When a document created, cloned, or edited offline finishes
  syncing to the server after reconnecting, and the device holds local bytes
  for any blob referenced by that document (image blocks, link preview
  thumbnails in blocks, properties, or table cells, or canvas image/link
  block objects), the app shall verify the document's reference on the server
  and, if the server answers `404` because the blob was cleaned up, re-upload
  the blob's bytes under its original id for that document (`FR-BLOB-033`).
- **FR-IMAGE-064** When a queued blob upload is refused (`404` or `400`)
  because its original referring page was deleted on the server while another
  queued reference for the same blob targets an existing document, the device
  shall preserve the blob's bytes and upload the blob for that surviving
  referring document (adding the reference first if the pending blob document
  still exists) rather than dropping the bytes.
- **FR-IMAGE-065** When a blob is restored on the server by re-sync
  (`FR-IMAGE-062`, `FR-IMAGE-063`), any open image block showing that blob in
  a non-shown state (such as redacted or uploading) shall reload and display
  it immediately without requiring a page reload, and when an online writable
  image block receives `404` while the device holds the blob's bytes for the
  device owner, it shall attempt once per online session to restore the blob
  for its document before remaining redacted.

### Uploaded-image picker portal

- **FR-IMAGE-066** Selecting an existing image in the `/image` picker portal
  shall insert an image block referencing that blob id (with its filename-based
  alt text and natural dimensions when known) without re-uploading bytes, and
  shall register the target page as a referrer of the blob (`FR-BLOB-015`,
  queued offline via `FR-IMAGE-033` and warning once with `IMAGE_SHARE_WARNING`
  if refused).
- **FR-IMAGE-067** While online, the `/image` picker portal shall search and
  cursor-paginate the member's own uploaded images via GraphQL
  `uploadedBlobs(kind: "image", ...)` (`FR-BLOB-050`–`052`), merge locally
  queued image uploads at the top with their queue status, and allow uploading
  new image files via a native file picker (`accept="image/*"`, `multiple`) or
  drag-and-drop onto the dialog.
- **FR-IMAGE-068** The device shall mirror the signed-in member's uploaded blob
  metadata in the local WASM GraphQL workspace core (`planrs-local-graphql`
  `uploaded_blobs` table persisted in `workspaceCore`, owner-scoped, excluded
  from unsent counts, and cleared on sign-out, DR-0110) updated on uploads,
  completed queue drains, and online listings; while offline or when the
  listing request fails with a network error, `WorkspaceClient` shall execute
  the same `uploadedBlobs` GraphQL query locally merged with locally queued
  image uploads using identical multi-token substring matching and newest-first
  keyset order.
- **FR-IMAGE-069** While offline, when an image blob is verified to belong to
  the confirmed device owner in `WorkspaceCore` (`uploaded_blobs`) and its
  bytes reside in the local SHA-256 blob cache (`FR-IMAGE-061`), both the
  `/image` portal and `ImageBlock` shall display it from local cache without
  bypassing server revalidation for online reads or non-owned blobs
  (`FR-IMAGE-039`, DR-0110).
- **FR-IMAGE-070** The `/image` picker portal shall render as a native modal
  `<dialog>` (`closedby="any"`, `<h1>` title, explicitly labeled `autofocus`
  search input with IME-safe Enter handling, spatial arrow-key navigation
  across thumbnail tiles, accessible **Load more** pagination alongside scroll
  auto-loading, focus return on close, and zero broken `<img>` placeholders).

### Showing

- **FR-IMAGE-010** An image block shall show its image at the width a writer
  gave it (`FR-IMAGE-043`), or else at its natural size, scaled down to the
  page width with its aspect ratio kept, and shall reserve the image's box
  from its natural width and height before the image loads. The block shall
  be only as wide as the image is shown, never stretched to the page width:
  its frame, focus border (`FR-IMAGE-028`), selected state, and the carets
  before and after it (`FR-SECTION-050`, `FR-SECTION-089`) follow the
  image's box.
- **FR-IMAGE-011** An image block's image shall have a text alternative: the
  uploaded file's name without its extension, or `Image` when the file had no
  name.
- **FR-IMAGE-012** An image block shall never show a broken image. Until its
  image is shown, the block shall take the box the image will take (its
  natural size and aspect ratio when known, otherwise a default box), show
  one of the states `FR-IMAGE-036`–`FR-IMAGE-040`, and keep the image's text
  alternative available to assistive technology, so the page does not shift
  when the image appears.

- **FR-IMAGE-041** While an image block shows its image, a **Download** button
  shall float over the image's top-right corner when the pointer is over the
  block, when the block or the button has keyboard focus, and, on a device
  without hover, while the block is selected or focused. Activating it shall
  save the image as a file named after its text alternative with the
  extension of its media type, from the bytes the block shows, without
  downloading it again; it works for readers and for an image queued on the
  device. The button shall be a native link or button named
  `Download <text alternative>`, at least 24 by 24 pixels, and visible in
  forced colors mode; it shall not show while the block shows any other
  state.

#### Image states

- **FR-IMAGE-036** While an image's bytes are downloading, the block shall
  show a loading placeholder in the image's box, with how much has arrived
  when the size is known, and shall replace it with the image once all of it
  has arrived. Images in the first three blocks start downloading at once;
  the others when they come near the screen.
- **FR-IMAGE-037** While an image is still being uploaded from another device
  (its blob document is pending, `FR-BLOB-024`), the block shall say that
  the image is being uploaded and try again at growing intervals while the
  page is open, so the image appears without a reload.
- **FR-IMAGE-038** On the device that queued an image (`FR-IMAGE-030`), the
  block shall show the image from the device with a small label saying it is
  waiting to upload while offline, or uploading while it is sent; the label
  goes away once the upload is confirmed.
- **FR-IMAGE-039** While the device is offline and the image is neither queued
  on it nor shown already, the block shall say that the image is not
  available offline, and load it when the connection returns.
- **FR-IMAGE-040** When the server answers that the image does not exist or
  cannot be read (`404`, `FR-BLOB-011`), the block shall show it as redacted,
  as the app shows a reference it cannot read, saying that the image was
  removed or that the member has no access to it, and shall try again at
  growing intervals while the page is open: access can arrive just after the
  block, when a reference is still being added (`FR-IMAGE-022`). When loading fails for any
  other reason while online (a server error or a dropped connection), the
  block shall say that the image could not be loaded, offer a **Retry**
  button, and also try again at growing intervals.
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
  page's readers can see them. When the server refuses a reference, the paste
  shall stay and the page shall show one warning that some images may not be
  visible to the page's other readers; a reference that cannot reach the
  server is queued (`FR-IMAGE-033`).
- **FR-IMAGE-023** After a page is duplicated, the new page shall be added as a
  referrer of the blob of every image block it holds, with the same warning
  when that fails.
- **FR-IMAGE-024** Clicking an image block shall select the whole block and
  show it as selected, so that copy, cut, Backspace, and Delete apply to it as
  to any wholly selected block (`FR-SECTION-057`, `FR-SECTION-058`).
- **FR-IMAGE-028** An image block shall take focus when it is clicked or
  reached with the arrow keys (`FR-SECTION-009`), and while it has focus it
  shall show an indicator border around the image, with at least 3:1
  contrast against the page and visible in forced colors mode. The border
  shall go away when the block loses focus; being inside a larger selection
  does not show it (`FR-IMAGE-042`). A block shows one border at a time: on a
  placeholder (loading, uploading, offline, redacted, failed), the focus
  border takes the place of the placeholder's own outline instead of being
  drawn around it.
- **FR-IMAGE-042** While a selection covers an image block wholly together
  with other content (`FR-SECTION-084`), the block shall show one selection
  tint over its whole box, in the same color as selected text, in every
  state (shown, loading, uploading, offline, redacted, failed), and shall
  show it for exactly the image blocks the selection covers; the browser's
  own selection painting of the image shall not show in addition. The text
  of a block's placeholder (such as the redacted or uploading message) and
  of its controls shall never be highlighted as selected text. In forced
  colors mode the tint shall use the `Highlight` system color.
- **FR-IMAGE-029** While an image block has focus, the arrow keys shall move
  as they do out of a checklist's or table's fields: ArrowRight to the
  position after the block (`FR-SECTION-010`, shown as in
  `FR-SECTION-050`), ArrowDown to the start of the next block, or to the
  position after the block when it is the page's last block
  (`FR-SECTION-029`), ArrowLeft to the position before the block
  (`FR-SECTION-089`), and ArrowUp to the end of the block above, or, on the
  page's first block, to the page properties table or the page title
  (`FR-SECTION-109`). (ArrowLeft formerly moved to the
  end of the block above too; `FR-SECTION-089` supersedes that.) Home and
  End shall move to the positions before and after the block
  (`FR-SECTION-091`). Enter shall add an
  empty text block below it, as at the position after a block
  (`FR-SECTION-029`). Backspace and Delete shall remove the block
  (`FR-SECTION-010`). From the position after the
  block, ArrowLeft and ArrowUp shall give the image focus again
  (`FR-SECTION-028`). No arrow key shall add a block.
- **FR-IMAGE-025** When a copy or cut selects exactly one image block and
  nothing else, and the browser lets the page write images to the
  clipboard, the clipboard shall carry the image as `image/png` (converted
  when it is stored in another format) together with the planrs
  representation of the block (`FR-IMAGE-021`), so other applications paste
  the image. The image shall come from bytes the device already has (the
  image the block shows, or the queued copy, `FR-IMAGE-031`), never from a
  new download, and shall be left out when the block shows no image. When
  the image cannot be converted, the copy shall still carry the planrs
  representation; when nothing could be copied, the page shall say so.
- **FR-IMAGE-026** When a paste into a page carries the planrs representation
  of blocks, the page shall paste those blocks, naming the same blobs
  without uploading anything (`FR-IMAGE-021`, `FR-IMAGE-022`), even when the
  clipboard also carries image files.

### Size and alignment

An image block may hold a display width and an alignment chosen by a writer
(DR-0049). Without them it is shown at its natural size (`FR-IMAGE-010`) at
the left of the page column.

- **FR-IMAGE-043** While an image block of a page the member can write has
  focus, or the pointer is over it on a device with hover, the block shall
  show a resize handle at the bottom corner of the image away from its
  alignment: the right corner for an image aligned left or centred, the left
  corner for one aligned right. Dragging the handle shall resize the image
  with its aspect ratio kept, following the pointer (for a centred image both
  sides move), no narrower than 48 pixels and no wider than the page column.
- **FR-IMAGE-044** A resize shall be stored once, when the drag or the width
  slider (`FR-IMAGE-047`) is let go, as the block's display width, and the
  undo shortcut shall restore the width it had before as one step. Every
  reader of the page sees that width; a page column narrower than it still
  scales the image down (`FR-IMAGE-010`).
- **FR-IMAGE-045** While an image block of a page the member can write has
  focus, after a click on it or from the keyboard, or the pointer is over
  it, the block shall show a **Layout** button over the image's top-right
  corner beside **Download**, drawing the alignment in force. Activating it
  shall expand a layout panel under the buttons, drawn as the canvas
  property editor is, with the image's alignment and width, starting at the
  side the image is aligned to; the panel covers nothing until it is asked
  for. The panel shall close when the button is activated again, on Escape
  (focus goes back to the button when it was in the panel), on a press
  outside the image block, and when focus leaves the image block. Readers
  shall see neither the button, the panel, nor the resize handle.
- **FR-IMAGE-046** When a writer chooses **Align left**, **Align centre**, or
  **Align right** in the layout panel, the system shall place the image at
  that side or in the middle of the page column, store the choice in the
  block as one undo step, and show it to every reader. The choice in force
  shall be shown pressed.
- **FR-IMAGE-047** The layout panel shall offer the width as a slider from
  10 percent of the page column (or the smallest width, 48 pixels, when
  that is more) to 100 percent, which a single click on its track or the
  arrow keys can set, and which resizes the image as `FR-IMAGE-043` and
  `FR-IMAGE-044` specify.
- **FR-IMAGE-049** While an image block holds a display width, the layout
  panel shall offer **Original size**, which removes the stored width as one
  undo step, so the image is shown at its natural size again
  (`FR-IMAGE-010`), and keeps the panel open.
- **FR-IMAGE-048** Copying, pasting, and duplicating an image block shall
  keep its display width and alignment. A pasted width that is not a whole
  number of pixels from 48 to 100000, or an alignment other than left,
  centre, or right, shall be dropped, as clipboard content is untrusted
  (`FR-SECTION-063`).

## Out of scope

- Offline display of images uploaded by other members (non-owned blobs stay
  server-revalidated per `FR-IMAGE-039` and DR-0042; only queued uploads and
  locally cached blobs owned by the confirmed device owner show offline per
  `FR-IMAGE-031` and `FR-IMAGE-069`).
- Cropping, captions, editing the text alternative, text wrapping around an
  image, and a height that does not follow the aspect ratio.
- Views of an image block (`FR-SECTION-077`).
- Removing a page as a referrer when its image block is removed: referrers
  are only added (DR-0042).
- Non-image files as blocks.

## Acceptance criteria

- `FR-IMAGE-066`–`FR-IMAGE-070` — `web/src/lib/api/workspaceCore.test.ts` and
  `web/src/lib/api/workspaceSocket.test.ts` verify `WorkspaceCore` WASM GraphQL
  `uploadedBlobs`, owner scoping, reconciliation, queued-upload merging,
  server-to-local fallback, clear-on-sign-out, and owner-cached offline blob
  reads; `web/src/lib/app/page/blobPicker.svelte.test.ts` verifies
  online/offline listing, network fallback, existing image selection +
  referrer registration, upload delegation, and page-change close;
  `web/src/lib/components/media/BlobPickerDialog.test.ts` verifies modal
  semantics, search + IME-safe Enter, grid layout, pagination, drag-and-drop,
  and offline/empty/error states; `web/src/lib/components/media/ImageBlock.browser.test.ts`
  verifies `/image` opening the portal, selecting an existing image, uploading
  a new image, and cancelling without inserting.
- `FR-IMAGE-061`–`FR-IMAGE-065` — `web/src/lib/api/offline.test.ts` upgrades
  version 6 to version 7, deduplicates cached blob bytes by SHA-256, evicts
  least-recently-used entries and unreferenced byte records under budget,
  scopes reads by device owner, and excludes cached blobs from unsent counts;
  `web/src/lib/api/documentBlobs.test.ts` extracts blob ids from image blocks,
  link blocks, URL properties, table URL cells, and canvas image/link objects;
  `web/src/lib/api/blobQueue.test.ts` re-uploads a cleaned-up blob on `404`
  reference, retries reference on `200`/`403`, preserves and falls back a
  queued upload when its original page was purged, reconciles blobs of synced
  offline documents silently, and attempts one-shot restore per session;
  `web/src/lib/api/socket.test.ts` notifies `onDocumentUpdatesSynced` only when
  replayed offline updates finish acknowledging and not on live online edits;
  `web/src/lib/components/media/ImageBlock.test.ts` caches downloaded blobs,
  reloads a redacted block on `sent`, and restores a missing blob once on
  writable `404`; `web/src/lib/components/media/ImageBlock.offline.browser.test.ts`
  exercises offline sync recovery of a server-cleaned blob end-to-end.
- `FR-IMAGE-030`–`FR-IMAGE-035` — `web/src/lib/api/blobQueue.test.ts`
  stores, shows, orders, sends, retries, and drops queued uploads and
  references against a stubbed server, and counts them as unsent changes:
  a `404` waits only while the blob document or page is still queued, a
  server error is tried again at growing waits (fake timers), against
  stubbed Web Locks one tab sends the queue at a time and an image another
  tab is still preparing is left, and the other tabs' labels follow the
  sending tab; whether an upload is queued is answered without reading its
  bytes, and a device that cannot keep the bytes fails with its own error;
  `web/src/lib/app/page/imageUpload.test.ts` queues an image offline or when its
  upload gets no answer, refuses one the device cannot keep, says a pending
  blob document that was not made as an upload failure rather than full
  storage, keeps the bytes of the images the page took when the block list
  reports a failure, and queues references;
  `web/src/lib/app/page/pageSections.svelte.test.ts` reads those images from the
  block list; `web/src/lib/api/offline.test.ts` opens the
  new store, indexes it by kind, and keeps version 3 and 4 databases, and
  reports a database a newer version upgraded or an older tab holds open,
  which `web/src/lib/app/core/connection.svelte.test.ts` shows as the notice to
  reload; `session.svelte.test.ts` counts and
  keeps them through an ended session;
  `web/src/lib/components/media/ImageBlock.offline.browser.test.ts` inserts an image
  offline, reloads, sees it from the device, and sees it uploaded with the
  same id when the connection returns, the upload started by replaying the
  document queue; `web/src/lib/api/workspaceSocket.test.ts` sees the
  pending blob document's creation, then the page change held for it
  (`FR-SYNC-011`), then the upload.
- `FR-IMAGE-005`–`FR-IMAGE-008` — `web/src/lib/app/page/imageUpload.test.ts`
  checks the size limit, the request to `/api/blobs` with the page as parent,
  failures, and the uploading status.
- `FR-IMAGE-010` (block width) — `web/src/lib/components/media/ImageBlock.browser.test.ts`
  asserts an image narrower than the page gives a block, focus outline, and
  after-block caret no wider than the image, and an image wider than the
  page is scaled down with its aspect ratio kept.
- `FR-IMAGE-028` (one border, focus only) —
  `web/src/lib/components/media/ImageBlock.browser.test.ts` focuses a redacted
  placeholder and finds one solid accent border in an unchanged box, then the
  dashed border again on blur; a drag from the text above across images to the
  text below, and Ctrl+A, focus no image and show no border; a click focuses
  the image and shows it.
- `FR-IMAGE-042` — `web/src/lib/components/media/ImageBlock.browser.test.ts`
  selects from a paragraph above across a shown image, a loading or
  redacted placeholder, and a paragraph below, and asserts each covered
  block shows the tint and no indicator border, an uncovered image shows
  neither, the placeholder text is not in the painted selection
  (`user-select`), and a focused image shows the border; running-app check
  in light, dark, and forced colors.
- `FR-IMAGE-041` — `web/src/lib/components/media/ImageBlock.test.ts` renders
  the download link only in the shown state, with the object URL of the
  shown bytes, the file name from the alt text and media type, and its
  accessible name; `web/src/lib/components/media/ImageBlock.browser.test.ts`
  shows it on hover and on keyboard focus and hides it otherwise; running-app
  check of the look in light, dark, and forced colors.
- `FR-IMAGE-036`–`FR-IMAGE-040` — `web/src/lib/components/media/ImageBlock.test.ts`
  renders each state from a stubbed download (progress, `409` pending,
  offline, `404` redacted, server error with **Retry**, queued on the device
  with its label) and the box it takes; with fake timers it asks a redacted
  image again after 5 s and 10 s and shows it once the server answers, asks
  again when the browser is back online, asks once when the app and the
  browser both come back online, and never asks for a value that is not a
  blob id; **Retry** leaves focus on the image's box; a queued copy the
  device drops is asked of the server again; "near the screen" is measured
  in the ancestor that scrolls, else the viewport; and several blocks follow
  the selection through one document listener. A running-app check covers
  the look of each state in light and dark themes.
- `FR-IMAGE-010`–`FR-IMAGE-012` — `web/src/lib/components/media/ImageBlock.test.ts`
  renders the image with its size and text alternative and the unavailable
  message.
- `FR-IMAGE-021` — `web/src/lib/editor/pageClipboard.test.ts` keeps valid
  image blocks and drops invalid ones.
- `FR-IMAGE-029` — `web/src/lib/components/media/ImageBlock.browser.test.ts`
  focuses an image between two paragraphs and presses each arrow key, Home,
  End, Backspace, and Delete (ArrowLeft stops before the block, a second
  ArrowLeft reaches the end of the text above); ArrowDown on an image that
  is the last block; and ArrowLeft back from the position after the block.
- `FR-IMAGE-043`–`FR-IMAGE-047`, `FR-IMAGE-049` —
  `web/src/lib/components/media/ImageBlock.browser.test.ts` (`image size and
  alignment`) clicks an image and finds the **Layout** button with the panel
  closed, opens the panel from it, chooses **Align centre** and **Align
  right** and finds the block centred and then at the column's right with
  the choice pressed and stored, closes the panel with Escape (focus on the
  button) and by clicking the text below, and undoes each choice as one
  step; drags the handle 100px with a real pointer and finds the width
  stored once (one write for the drag) with the aspect ratio kept, stops at
  48 pixels, and undoes back; steps the width slider with PageDown and finds
  the width stored and the slider's text, then **Original size** removes it
  with focus kept on the image and the panel open.
  `web/src/lib/components/media/ImageBlock.test.ts` renders no handle, button,
  or panel for a reader, and for a writer the stored width and the handle on
  the side away from a right alignment. `web/src/lib/app/page/imageBlocks.test.ts`
  rounds, removes, and checks widths and alignments (`imageWithLayout`).
  Running-app check (Chromium, 1280px, light and dark): centre and right
  alignment, a drag of the handle on a right-aligned and a centred image
  (both sides move), undo, the slider from the keyboard, and Original size.
- `FR-IMAGE-048` — `web/src/lib/models/page/image.test.ts` keeps a valid display
  width and alignment of a pasted block and drops invalid ones;
  `web/src/lib/editor/pageClipboard.test.ts` copies and pastes an image
  block and finds its width and alignment kept, and invalid ones dropped.
- `FR-IMAGE-028` — `web/src/lib/components/media/ImageBlock.browser.test.ts`
  focuses an image block by click and by arrow key and reads its indicator
  outline; running-app check of the border in light, dark, and forced colors.
- `FR-IMAGE-027` — `web/src/lib/components/media/ImageBlock.browser.test.ts`
  pastes image files with nothing focused, with an image block selected, and
  on a page whose only block is an image, and leaves a paste into the title
  alone; `web/src/lib/components/page/PageSections.paste.browser.test.ts`
  pastes them with a checklist checkbox focused, a table cell selected, and
  a canvas focused, leaves copied checklist entries to the checklist, and
  leaves a plain-text (Shift) paste alone.
- `FR-IMAGE-024`–`FR-IMAGE-026` — `web/src/lib/components/media/ImageBlock.browser.test.ts`
  selects an image block by clicking it, copies it with an `image/png` part
  taken from the bytes the block shows (no new download) and the planrs
  representation, and pastes that copy as the same blob without an upload;
  `web/src/lib/editor/clipboardCommands.test.ts` writes the image part, the
  write without it, and the warning when nothing could be written.
- `FR-IMAGE-022`, `FR-IMAGE-023` — `web/src/lib/app/page/imageUpload.test.ts`
  adds each valid blob reference once; `web/src/lib/app/page/imageReferences.test.ts`
  runs the paste and duplication code, which add references for pasted and
  duplicated image blocks and warn once on failure, after the success notice.
- `FR-IMAGE-014` — `web/src/lib/app/page/viewSource.test.ts` leaves image blocks
  out of the view source candidates and refuses them as a view target.
- `FR-IMAGE-001`–`FR-IMAGE-004`, `FR-IMAGE-009`, `FR-IMAGE-020` — `web/src/lib/components/media/ImageBlock.browser.test.ts`
  inserts image blocks by slash command, paste, and drop with a stubbed
  upload, ignores other files, and removes and restores a block with undo.
- `FR-IMAGE-050`–`FR-IMAGE-060`, `FR-IMAGE-003` (a checklist entry) —
  `web/src/lib/components/media/ImageBlock.browser.test.ts` ("the drop
  preview of dragged images") drags image files over a block's text, its
  start and end, an empty block and below an empty last block, an image, a
  checklist entry, the page below its last block, and the preview itself;
  it checks that repeated drags over one place change nothing, one default box
  per image, where the boxes stand, the room they make, the hidden drop
  caret, that a drop lands where they stand, and that they go when the drag
  leaves the page or the window, a block keeps the drag (as a canvas
  does), or it ends, and that a drag without images and a read-only page
  show none. `web/src/lib/editor/imageFiles.test.ts` counts the dragged
  images, also when the browser tells no types or lists no files.
  `web/src/lib/editor/imageDropPreview.test.ts` places the preview for each
  insertion place, keeps it at its place through a change of the document,
  shows a hidden block again once it holds text, and drops it with its
  block.
- Running-app check (drop preview): dragging image files over a page shows
  the boxes where the drop adds them, dividing text at the pointer, and the
  drop adds the images there; verified in Chromium against the running app.
- Running-app check: pasting a screenshot and dropping an image file into a
  page show image blocks; reloading shows them again; a second member who can
  read the page sees them; an image block pasted into a page the second
  member can read, but the first page they cannot, shows its image to them.
