# DR-0044: Canvas colours are named inks with a light and a dark variant

Status: accepted (2026-12-02); supersedes DR-0030's dark-sheet filter and its
colour property type for `fill` and `stroke`

## Context

DR-0030 stored a canvas object's `stroke` and `fill` as hex colours of the
colour property type and drew every object on the dark sheet through one
filter, `invert(93%) hue-rotate(180deg)`, so a near-black stroke stayed
visible. The filter changed every colour a writer chose: a red stroke turned
pink and a pale yellow background turned olive.

Removing the filter alone does not help. A free colour reads on one sheet and
can vanish on the other: `#1e1e1e`, the default stroke, is 1.1:1 against the
dark sheet, and no single colour reaches 4.5:1 for text against both the
light and the dark sheet. The colours a writer is offered have to read well
in either scheme (`FR-CANVAS-143`–`FR-CANVAS-147`).

## Decision

- The canvas has one palette of fourteen named inks: Ink, Grey, Red, Pink,
  Purple, Violet, Indigo, Blue, Cyan, Teal, Green, Lime, Yellow, and Orange.
  Each ink has a stroke colour and a background colour for the light scheme
  and another pair for the dark one. Ink itself is near-black on the light
  sheet and near-white on the dark one.
- An object stores the ink's name (`red`), as a text property, for `stroke`
  and for `fill`; `fill` may instead be `transparent`. A colour is never
  stored. A value that names no ink is drawn as the default: Ink for the
  stroke, nothing for the background.
- The colours live only in `app.css`, as `--ink-<name>-stroke` and
  `--ink-<name>-fill` on `:root`, switched by the
  `prefers-color-scheme: dark` media query like the rest of the app's
  colours. The canvas, its swatches, and view miniatures draw with
  `var(--ink-<name>-…)`, so the browser picks the variant and nothing is
  filtered.
- The style panel offers the inks as swatches. There is no colour picker, hex
  field, or custom colour for a canvas object.
- Stroke variants contrast at least 3:1 with their sheet, and the Ink stroke at
  least 4.5:1 with every background variant (`FR-CANVAS-147`). The light
  variants follow Open Color (shade 8 or 9 for strokes, shade 2 for
  backgrounds); the dark strokes are shades 3 and 4, and the dark backgrounds
  are a 40% mix of the hue with the dark sheet.
- Canvas objects stored before this change are not migrated: they may be
  pruned. Their hex values name no ink and are drawn as the defaults.

## Consequences

- **Positive** — every colour offered reads on both sheets, and two people on
  different schemes see the same named colour, each in the variant made for
  their sheet.
- **Positive** — text in Ink reads on every background in either scheme, so
  the common case of a coloured box with text needs no choice of text colour.
- **Positive** — a palette change is a CSS change; no stored value changes.
- **Negative** — no custom colours. A brand colour or an exact match to
  something outside the canvas cannot be drawn.
- **Negative** — a canvas property linked to a page's colour property reads a
  hex value, which names no ink: the object draws the default, and the canvas
  cannot write an ink name into that property, so it leaves it alone
  (`FR-CANVAS-055`).
- **Negative** — the palette is defined in CSS and named in TypeScript; a test
  reads `app.css` to keep the two in step.
- **Invariants** — drawing never writes a colour; nothing on the canvas is
  filtered (`FR-CANVAS-143`); the stored value is a name (`FR-CANVAS-144`).

## Alternatives considered

- **Keep the filter** — rejected: it is why chosen colours looked wrong.
- **Hex colours drawn as stored, with an unchosen stroke drawn in an ink that
  follows the scheme** — built first and replaced at the person's request:
  any colour a writer picks still reads on one sheet only.
- **A light sheet in every scheme** — offered and declined: the sheet stays
  dark in the dark scheme.
- **`light-dark()` in inline styles from a colour table in TypeScript** —
  rejected: it would keep the colours in TypeScript, but `light-dark()` has
  only just become widely available, the web guidance this repository follows
  still asks for a media-query fallback on custom properties, and the rest of
  `app.css` already switches colours that way.

## Code anchors

- `web/src/app.css` — `--ink-<name>-stroke`, `--ink-<name>-fill`, the
  `.canvas-swatch` controls.
- `web/src/lib/models/canvas.ts` — `CANVAS_INKS`, `CANVAS_DEFAULTS`,
  `canvasPaint`, `readCanvasValue`, `canvasStoredValue`, `linkedStoredValue`.
- `web/src/lib/components/canvas/CanvasBlock.svelte` — drawing and the
  stroke and background swatches.
- `web/src/lib/components/view/ViewBlockPreview.svelte` — miniatures.
- `web/src/lib/models/demoWorkspace.ts` — the demo canvas's inks.
- `web/src/lib/models/canvasInks.test.ts`, `web/src/lib/models/canvas.test.ts`,
  `web/src/lib/components/canvas/CanvasBlock.test.ts` — evidence.
