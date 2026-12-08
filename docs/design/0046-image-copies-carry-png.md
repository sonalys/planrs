# DR-0046: A copied image block also carries its image

Status: accepted (2026-12-02); amends the one-format rule of DR-0025

## Context

DR-0025 puts one format on the clipboard: plain text, and HTML that carries
the app's own formats in a `data-planrs-clipboard` attribute. A copied image
block travels that way as a page block naming its blob (`FR-IMAGE-021`), so a
paste inside planrs makes a block showing the same image without uploading it
again. Other applications cannot use that: they need the image itself. The
behavior is `FR-IMAGE-025` and `FR-IMAGE-026` in
[`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md).

## Decision

- When a copy or cut selects exactly one image block, and the browser can
  write `image/png` to the clipboard (`ClipboardItem.supports`), the
  `ClipboardItem` carries three parts:
  - `text/html`: the planrs carrier followed by `<img>` with the blob's
    absolute URL and its text alternative;
  - `image/png`: bytes the device already has, never a new download: the
    image the block shows (`web/src/lib/editor/shownImages.ts`) or the copy
    queued on the device (DR-0045). They are passed as a promise so the item
    is built while the key press still counts as the member's action; an
    image stored in another format is redrawn on an `OffscreenCanvas` and
    encoded as PNG. A block that shows no image copies without the part;
  - no `text/plain`: applications such as chat clients, and the page's own
    paste rule (`FR-IMAGE-002`), paste text instead of an image whenever both
    arrive, and Chrome's own "Copy image" writes no text either.
- When the image cannot be converted, the write is repeated without the
  image, so the planrs carrier is still copied; because no download is
  involved, the first write normally succeeds while the key press still
  counts. When even that fails, the page says so.
- A paste that carries the planrs carrier pastes the blocks from it before
  any image file is considered, so copying and pasting inside planrs never
  uploads (`FR-IMAGE-026`).
- Every other copy keeps DR-0025's one format. The `copy` event path, used
  when the clipboard cannot be written directly, cannot carry an image and
  carries the HTML only.

## Consequences

- **Positive** — An image block pastes as the image into other applications
  and as the same block inside planrs, from one copy.
- **Negative** — A block that does not show its image yet (loading,
  uploading elsewhere, redacted, offline) copies without the image part. A
  copy of an image together with text carries no image.
- **Invariants** — The planrs carrier is always on the clipboard for a copy
  of an image block (`FR-IMAGE-025`); a paste prefers it over files
  (`FR-IMAGE-026`).
- **Follow-up** — None.

## Alternatives considered

- **A web custom format (`web application/x-planrs-…`) next to the image** —
  not supported in Firefox, and not delivered to paste events in Chromium.
- **Plain text with the image name** — makes text-first applications paste
  the name instead of the image.
- **The image for any copy that contains images** — a text selection with one
  picture would paste as a picture in chat clients.

## Code anchors

- `web/src/lib/editor/clipboardCommands.ts` — writing the image part and the
  fallback.
- `web/src/lib/editor/pageClipboard.ts` — the HTML of a copied image block.
- `web/src/lib/components/editor/RichTextEditor.svelte` — the paste order.
- `web/src/lib/editor/clipboardCommands.test.ts`,
  `web/src/lib/components/page/ImageBlock.browser.test.ts` — evidence.
