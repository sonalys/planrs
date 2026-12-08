# DR-0059: A link block stores its card alignment

Status: accepted (2026-12-03)

## Context

A link block's card is narrower than the page column (at most 40rem, 26rem
when stacked with an image) and always sat at the left. Writers can already
put an image block at the left, in the middle, or at the right of the column
(DR-0049, `FR-IMAGE-046`) and asked for the same on link cards
([`LinkBlock.spec.md`](../../web/src/lib/components/media/LinkBlock.spec.md),
`FR-LINK-056`–`FR-LINK-060`). Every reader of the page should see the
alignment its writer chose, offline too.

A link block is an opaque block whose value is a plain object kept by its id
in the page's `page_blocks` map (DR-0058); its value is
`{ href, preview?, layout? }` (DR-0047, DR-0048). Nothing on the server or
in the WASM core reads a block's fields, so a new field needs no change
there.

## Decision

- **The alignment is part of the block's value**, as the card layout is
  (DR-0048) and as an image's alignment is (DR-0049). A link block's value
  is `{ href, preview?, layout?, align? }`. `align` is `"center"` or
  `"right"`; left is the default and is stored by leaving `align` out, so
  blocks written before this record keep their value and show at the left.
  Any other `align` reads as left. The type is shared with images
  (`BlockAlign`, of which `ImageAlign` is now an alias).
- **Only link blocks in a page have an alignment.** A link object on a
  canvas is placed by its frame (`FR-CANVAS-180`), and a `url` value's card
  fills its property or table cell (`FR-PROP-066`); neither offers or reads
  `align`.
- **An alignment change is a block write.** Choosing an alignment writes the
  whole block value through the page editor's history, as a layout change
  does (DR-0026, `FR-LINK-023`), so it is one undoable step and syncs like
  any other block change. Storing a preview, changing the layout, and
  pasting a copied block keep `align`.
- **The block hugs its card and moves with it**, as an image block hugs its
  image (`FR-IMAGE-010`): the block is exactly as wide as the card, so the
  carets beside the block and a press in the blank space beside it are
  beside the card, and the block takes auto inline margins for centre and
  right. The card is a size container with no width of its own, so the
  block cannot fit its content; instead the card and its block share the
  card's width caps (`--link-card-max-inline-size`, 40rem, and
  `--link-card-stacked-max-inline-size`, 26rem for a stacked card with an
  image), and a column narrower than the cap holds both at its full width
  (`FR-LINK-019`, `FR-LINK-056`).

## Consequences

- **Positive** — The alignment syncs, works offline, and survives undo and
  copy and paste with no new message or table; old blocks need no
  migration. Images and link cards share one alignment vocabulary.
- **Negative** — As DR-0048 warns for `layout`, every place that rebuilds a
  link block's value must carry `align`: the clipboard reader and the
  preview writer do; a new writer that builds `{ href, preview }` by hand
  would reset it to left. A client built before this record shows aligned
  cards at the left, and its preview writer drops `align` when it stores a
  preview. A change is one write of the block's value in the `page_blocks`
  map (DR-0058), so two writers aligning the same card at once resolve to
  one value: the later write's whole value, which may also undo the other
  writer's layout change made at the same moment. A link block's width now
  follows its card's
  caps: a change to the card's widest size must go through the shared
  custom properties, or the block and card part ways.
- **Invariants** — `align` is only `center` or `right`; a block without it
  shows its card at the left (`FR-LINK-056`); untrusted input (the
  clipboard) never fails a paste or a render because of it
  (`FR-LINK-059`, `FR-SECTION-063`). An alignment change is one undo step
  (`FR-LINK-058`).
- **Follow-up** — A writer-chosen card width, and alignment for other
  opaque blocks (tables, checklists, views), if members ask for them.

## Alternatives considered

- **A generic `align` on every page block entry** (`PageSectionEntry`) —
  would let any block be aligned, but block entries keep their type-specific
  data in their own value today, and only images and link cards are
  narrower than the column.
- **Store `align: "left"` explicitly** — every old block would differ from a
  new one with the same look; leaving the default out keeps one form, as
  DR-0048 and DR-0049 do.
- **Align the block's frame in the page body** — the frame is an opaque atom
  whose only attributes are its identity and kind (`FR-EDITOR-008`); its
  look belongs to the block value (DR-0049).
- **Move the card inside a block as wide as the column** — simpler, but the
  carets beside the block would stand at the column's edges, away from a
  centred or left card, and a press in the blank space beside the card
  would land inside the block.
- **Shrink-wrap the block (`fit-content`), as an image block is** — the card
  is a size container without a width of its own (`FR-LINK-019`), so a
  shrink-wrapped block would collapse it; the shared caps give the same
  box.

## Code anchors

- `web/src/lib/models/types.ts` — `BlockAlign` and `LinkBlockConfig`.
- `web/src/lib/models/link.ts` — `LinkCardAlign` and `linkBlockAlign`.
- `web/src/lib/app/linkBlocks.svelte.ts` — `setLinkBlockAlign`, and the
  stored preview keeping `align`.
- `web/src/lib/editor/pageClipboard.ts` — the pasted block keeping `align`.
- `web/src/lib/components/page/PageSections.svelte` — the block's
  `data-align`.
- `web/src/lib/components/page/LinkBlock.svelte`,
  `web/src/lib/components/page/LinkActionSheet.svelte`,
  `.link-section-block`, `--link-card-max-inline-size`,
  `.link-align-toggle`, and `.link-align-panel` in `web/src/app.css` — the
  block hugging its card, its alignment, the alignment button and panel,
  and the sheet's rows.
- `web/src/lib/models/link.test.ts`, `web/src/lib/app/linkBlocks.test.ts`,
  `web/src/lib/editor/pageClipboard.test.ts`,
  `web/src/lib/components/page/LinkBlock.test.ts`,
  `web/src/lib/components/page/LinkBlock.browser.test.ts`,
  `web/src/lib/components/page/LinkPreviewCard.browser.test.ts` — evidence.
