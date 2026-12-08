# DR-0049: Text alignment and image size are kept with the content they shape

Status: accepted (2026-12-02)

## Context

Writers want to centre a heading, push a line to the right, centre an image,
and make an image smaller or larger than the file it came from. Two kinds of
content are involved and they are stored differently:

- Page text lives in the `page-body` Yjs fragment, bound to the page editor's
  ProseMirror schema (DR-0015, DR-0019). Every attribute the schema defines on
  a node is written to the fragment as an attribute of its `XmlElement`; one
  the schema does not define is not kept.
- An image block is an opaque block whose value is one JSON entry of the
  page's `page_blocks` list (DR-0014, DR-0042). The server checks only that a
  block is an object (`src/crdt.rs`, `validate_page_blocks`); nothing on the
  server reads text HTML or an image block's fields.

The behavior is specified in
[`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md)
(`FR-EDITOR-045`–`FR-EDITOR-047`) and
[`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md)
(`FR-IMAGE-043`–`FR-IMAGE-048`).

## Decision

- **Text alignment is a node attribute of paragraphs and headings.** The
  page editor's schema gives `paragraph` and `heading` a `textAlign`
  attribute, `center` or `right`, absent for left (where text starts). It is
  rendered and parsed as the inline style `text-align`, so stored HTML, the
  clipboard, and pasted HTML from other applications carry it; any other
  value is dropped when parsed. It is part of every schema the page builds
  (the live editor, the Yjs seeding schema, paste sanitizing, read-only
  views), written by a small extension of our own instead of the
  `@tiptap/extension-text-align` package, which would be a dependency for
  about forty lines.
- **An image's size and alignment are fields of its block value.** The
  `image` value gains `displayWidth`, a whole number of CSS pixels from 48
  to 100000, and `align`, `center` or `right`; both are absent by default
  (natural size, left). The display width is an upper bound: a page column
  narrower than it still scales the image down, and the aspect ratio always
  comes from the natural size, so height is never stored. A change is one
  write of the block value through the page editor's history (DR-0026), made
  when a drag or slider is let go, never on every pointer move.
- **Old values stay valid.** A paragraph or image without the new fields
  renders as before, so no migration is needed.

## Consequences

- **Positive** — alignment and size sync, survive reloads, copy and paste,
  and undo like the rest of the content, with no server or WASM change.
- **Negative** — a client built before this change drops what it does not
  know: y-tiptap removes `XmlElement` attributes its schema lacks when it
  writes an edited paragraph, so an old cached client that edits an aligned
  paragraph clears its alignment; it shows images at their natural size and
  at the left. Heading *blocks* (`type: 'heading'` in `page_blocks`, a legacy
  summary form) keep only their level and text, so a view of such a block
  shows it unaligned; headings inside text blocks are unaffected. A layout
  change rewrites the image's entry of `page_blocks` (delete and insert,
  as every block value change does, DR-0026), so two writers changing the
  same image at the same moment leave two entries with its id; this risk is
  not new (link previews and table settings share it), but sizing and
  aligning make concurrent edits of one block likelier.
- **Invariants** — `textAlign` is only `center` or `right`; `displayWidth`
  is a whole number from 48 to 100000; `align` is only `center` or `right`;
  untrusted input (the clipboard) is checked against these
  (`FR-SECTION-063`, `FR-IMAGE-048`, `FR-EDITOR-047`). A resize or
  alignment change is one undo step (`FR-IMAGE-044`, `FR-IMAGE-046`).
- **Follow-up** — justified text, and a stored height for images, are not
  offered. Concurrent rewrites of one block need a convergent rule (keep
  one entry per id when the list is read, on the server and in the web app
  alike) in a record of their own.

## Alternatives considered

- **`@tiptap/extension-text-align`** — does the same with a configurable list
  of types and values, but adds a package for a few lines and keeps any
  `text-align` it parses, which would let pasted `justify` or `start` in.
- **A class (`align-center`) instead of an inline style** — needs a matching
  stylesheet wherever the HTML is shown, including other applications the
  text is pasted into; the inline style works everywhere.
- **Storing the image width as a fraction of the page column** — keeps the
  proportion on every device, but changes the look of small images on wide
  pages and of every image on narrow ones; a pixel width capped by the column
  keeps the natural-size model of `FR-IMAGE-010`.
- **Storing alignment on the image's frame in the page body** — the frame is
  an opaque atom whose only attributes are its identity and kind
  (`FR-EDITOR-008`); its look belongs to the block value.

## Code anchors

- `web/src/lib/editor/textAlign.ts` — the `textAlign` attribute, its
  parsing, and the alignment command.
- `web/src/lib/components/editor/RichTextEditor.svelte` — the extension in
  both schemas and the toolbar's alignment menu.
- `web/src/lib/models/image.ts` — `parseImageConfig` checks `displayWidth`
  and `align`.
- `web/src/lib/components/page/ImageBlock.svelte` — the resize handle and
  the layout panel; `web/src/lib/app/imageBlocks.svelte.ts` writes the block.
- `web/src/lib/editor/textAlign.test.ts`, `web/src/lib/models/image.test.ts`,
  `web/src/lib/components/page/ImageBlock.browser.test.ts` — the evidence.
