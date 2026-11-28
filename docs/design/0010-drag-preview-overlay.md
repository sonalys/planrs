# DR-0010: Render drag previews in a fixed overlay

Status: accepted (2026-11-28)

## Context

Native HTML5 drags let the page choose the drag image with
`DataTransfer.setDragImage(element, offsetX, offsetY)`. Browsers place that
image by subtracting the offsets from the pointer position, but the offsets are
not interpreted consistently: Chromium treats them as screen pixels
([issue 41287039](https://issues.chromium.org/issues/41287039)), which scales
the anchor by the display factor, and engines differ on whether an element that
is not rendered can be used at all. A page section can be several thousand
pixels tall, so an anchor error proportional to the grab distance moves the
ghost far below the pointer.

Two problems are independent of the browser. The drag grips sit outside the
dragged box (the section rail on the left, the row handle in the right gutter),
and the grips are hidden until hover, so the browser's default image is either
detached from the pointer or empty.

The behavior requirements are `FR-DRAG-012`–`FR-DRAG-015`, `FR-SECTION-001`,
and `FR-TABLE-001`.

## Decision

- Every drag that opts in renders its own preview: a clone of the dragged
  surface inside a `position: fixed` frame appended to `document.body`.
- The frame is positioned from the pointer coordinates so the grab point stays
  under the pointer, also when the grab point lies outside the surface box.
- A surface taller than 60vh is clipped in the frame and the clone slides up so
  the grabbed area stays visible.
- Native mouse drags still call `setDragImage` with a one-pixel transparent
  image so the browser does not paint a second ghost.
- The frame is inert and has no pointer events. The clone drops `id`,
  `draggable`, `data-drop-proxy`, and `data-touch-drag*`, so it cannot become a
  drop target, a duplicate `querySelector` result, or a focus target.

## Consequences

- **Positive** — the preview looks the same on every platform, zoom, screen
  density, and for synthetic touch drags; the anchor and clipping are testable
  without a native drag.
- **Negative** — the page paints the preview itself, so a drag that leaves the
  window keeps its last position until `dragend`; the clone must stay small to
  paint smoothly, hence the 60vh clip.
- **Invariants** — the preview never receives pointer events; an opted-in
  native drag always suppresses the browser image; `dragend` and `drop` always
  remove the frame.
- **Follow-up** — table column drags still use the browser image; give them the
  header row as their surface when their grip preview is revisited.

## Alternatives considered

- **Keep `setDragImage` with the source element** — the offset bug leaves tall
  surfaces far from the pointer, and there is no reliable feature detection.
- **Divide offsets by `devicePixelRatio`** — fixes Chromium only, breaks as soon
  as the engine is fixed, and cannot address scroll or zoom.
- **Browser image for mouse, overlay for touch** — two visual behaviors for one
  gesture and no way to test the mouse anchor.

## Code anchors

- `web/src/lib/drag/dragPreview.ts` — overlay, anchor, clipping, clone hygiene.
- `web/src/lib/drag/dragImage.ts` — chooses the overlay and suppresses the
  native image.
- `web/src/lib/drag/touchDrag.ts` — fallback source and preview lifecycle.
- `web/src/app.css` — `.drag-preview`, `.drag-preview-surface`,
  `.drag-preview-table`.
- `web/src/lib/drag/dragPreview.test.ts`, `web/src/lib/drag/dragImage.test.ts`,
  `web/src/lib/drag/touchDrag.test.ts` — evidence for `FR-DRAG-012`–`FR-DRAG-015`.
