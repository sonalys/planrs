# DR-0048: A link block stores its card layout

Status: accepted (2026-12-02)

## Context

DR-0047 stores a link block's value as the link value without `display`:
`{ href, preview? }`. Its card placed the image above the text when narrow
and beside it, on the right, when wide. Writers want to choose, per block,
between a card with the image at the start of the line and the text after it,
and a card with the image on top and the text below
([`LinkBlock.spec.md`](../../web/src/lib/components/media/LinkBlock.spec.md),
`FR-LINK-016`, `FR-LINK-017`, `FR-LINK-040`–`FR-LINK-045`). Every reader of
the page should see the layout its writer chose, offline too.

## Decision

- **The layout is part of the block's value.** A link block's value is
  `{ href, preview?, layout? }`. `layout` is `"stacked"` for the image on top;
  the side layout is the default and is stored by leaving `layout` out, so
  blocks written before this record keep their value and show the side
  layout. Any other `layout` reads as side.
- **Only link blocks have a layout.** A `url` value (`FR-PROP-064`) keeps
  `{ href, display?, preview? }`, and its card always uses the side layout
  (`FR-PROP-066`).
- **A layout change is a block write.** Switching writes the whole block
  value through the page editor, as a stored preview does (DR-0026,
  `FR-LINK-023`), so it is one undoable step and syncs like any other block
  change. Storing a preview and pasting a copied block keep `layout`.

## Consequences

- **Positive** — The layout syncs, works offline, and survives undo and
  copy and paste with no new message or table. Old blocks need no migration.
- **Negative** — Every place that rebuilds a link block's value must carry
  `layout`: the clipboard reader and the preview writer do; a new writer
  that builds `{ href, preview }` by hand would silently reset it to side.
- **Invariants** — A block without `layout` shows the side layout
  (`FR-LINK-016`). An unknown `layout` never fails a paste or a render
  (`FR-LINK-045`).
- **Follow-up** — A layout for `url` values in properties and table cells,
  if members ask for it.

## Alternatives considered

- **Choose the layout from the card's width only** — no choice to store, but
  writers asked to pick the layout, and the same page would look different
  per reader.
- **A per-member preference** — readers would see different cards from the
  writer who arranged the page.
- **Store `layout: "side"` explicitly** — every old block would differ from a
  new one with the same look; leaving the default out keeps one form.

## Code anchors

- `web/src/lib/models/link.ts` — `LinkCardLayout`, `LinkShownAs`, and
  `linkBlockLayout`.
- `web/src/lib/models/types.ts` — `LinkBlockConfig`.
- `web/src/lib/app/linkBlocks.svelte.ts` — `setLinkBlockLayout`, and the
  stored preview keeping `layout`.
- `web/src/lib/editor/pageClipboard.ts` — the pasted block keeping `layout`.
- `web/src/lib/components/page/LinkBlock.svelte`,
  `web/src/lib/components/page/LinkPreviewCard.svelte`,
  `web/src/lib/components/page/LinkLayoutChoice.svelte`, `.link-card` in
  `web/src/app.css` — the two layouts and the actions.
- `web/src/lib/app/linkBlocks.test.ts`,
  `web/src/lib/editor/pageClipboard.test.ts`,
  `web/src/lib/components/page/LinkPreviewCard.browser.test.ts` — evidence.
