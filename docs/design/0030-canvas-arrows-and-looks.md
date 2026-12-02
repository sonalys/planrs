# DR-0030: Arrows are canvas objects that name their two ends; looks are properties

Status: accepted (2026-12-01); where an end is drawn is superseded by
DR-0034; the dark sheet's filter and the colour type of `fill` and `stroke`
are superseded by DR-0044

## Context

DR-0029 made every canvas object a document whose properties say what is
drawn. The canvas then gained arrows between objects with a path the writer
shapes, more looks (border style, corners, text alignment, any colour), a dark
sheet, and a rule for a linked document that is deleted (`FR-CANVAS-056`,
`FR-CANVAS-072`, `FR-CANVAS-080`–`FR-CANVAS-094`). Each needed a place to live
that keeps DR-0029's rule: nothing about an object is stored in the block.

## Decision

- An arrow is an object like any other: a document listed by the canvas, a
  part of it, with `shape` set to `arrow`. Its document holds `start` and
  `end`, each a reference to the document of the object at that end, and
  `points`, a flat list of the x and y of the dots the path passes through, in
  canvas coordinates. The line and its ends on the two outlines are computed
  when drawn and never stored.
- A reference without a property name (`start`, `end`) names an object; a
  reference with one is a linked value (DR-0029). The two are told apart by
  that name alone.
- An arrow has no life without its ends: taking an object off the canvas takes
  its arrows off in the same history step, and a copy is made only together
  with both ends.
- New looks are four more properties of the object's document:
  `stroke_style`, `corner`, `text_align`, `text_valign`. `fill` and `stroke`
  are stored as the `color` property type (`FR-PROP-048`); a colour stored as
  plain text before that is still read.
- A group is a `group` property holding the same id on each member's
  document; there is no group document and no nesting. The canvas widens every
  selection to whole groups.
- The dark sheet does not change stored colours. Objects are drawn through one
  filter that inverts lightness and keeps hue, so a document looks right on
  either sheet and for two people on different colour schemes.
- When a linked document is found to be deleted, the first writer to open the
  canvas replaces the link with the last value read from that document, which
  the trash still serves. Nothing is cached in the object ahead of time.
- Shapes, lines, and arrow heads are drawn with CSS boxes, borders, and clip
  paths; the repository keeps raw SVG inside the icon component.

## Consequences

- **Positive** — arrows follow their objects with no writes: moving a box
  changes one document, and every arrow to it redraws.
- **Positive** — an arrow, its dots, and its looks are ordinary properties, so
  page duplication, block paste, access checks, and live updates need nothing
  new.
- **Negative** — dots are absolute positions: they do not move when only one
  end moves, so a long drag of one box can leave a path that needs tidying.
- **Negative** — a dashed diamond and every arrow are several rotated boxes,
  so dashes restart at each corner; curved paths are not possible this way.
- **Negative** — the last value of a deleted link is only as fresh as the
  trash copy, and is lost if the document was purged before any writer opened
  the canvas; the link then stays and draws the default.
- **Invariants** — an arrow whose end is not on the canvas is not drawn
  (`FR-CANVAS-090`); a link is replaced only for a document known to be
  deleted, never for one that is merely unreadable (`FR-CANVAS-056`); the dark
  sheet never writes a colour (`FR-CANVAS-072`).

## Alternatives considered

- **Arrows stored in the block** — rejected for the reason objects are not
  (DR-0029): every change would replace the whole block.
- **Ends stored as positions that are updated when a box moves** — rejected:
  moving one box would write every arrow attached to it.
- **A second palette for the dark sheet** — rejected: stored colours would
  mean different things to two viewers, or each object would need two colours.
- **Caching the last linked value in the object on every change** — rejected:
  a write to the canvas for every edit of the linked document, by whichever
  client happens to have the canvas open.

## Code anchors

- `web/src/lib/models/canvas.ts` — `arrowPath` (its route is DR-0034's),
  `pointsStoredValue`, `CANVAS_CHOICES`, `canvasStoredValue`.
- `web/src/lib/app/canvas.svelte.ts` — `removeCanvasObjects`,
  `duplicateCanvasObjects`, `unbindDeletedCanvasLinks`.
- `web/src/lib/components/canvas/CanvasBlock.svelte` — arrow tool, dots,
  property editor.
- `web/src/app.css` — `--canvas-object-filter`, `.canvas-line`.
- `web/src/lib/models/canvas.test.ts`,
  `web/src/lib/components/canvas/CanvasBlock.test.ts` — evidence.
