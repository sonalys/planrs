# DR-0097: Flat page and single-block deep URLs

Status: accepted (2026-12-11)

## Context

Under DR-0060 stages 1–4, every page belongs to a single workspace, and every
piece of content inside a page — top-level sections, canvas objects, checklist
entries, table rows, and table columns — is a CRDT block with its own stable
UUID stored in the page document (`map:blocks`, `map:parents`,
`list:display-order`).

Previously, hash routes carried two layers of redundant nesting:

1. **Folder prefixing** (`#/w/<folder-key>/p/<page-id>…`): moving a page
   between folders invalidated links that expected a folder path, even though
   every page UUID already identifies a unique page and `pageFolderMap` in the
   workspace index resolves its owning folder for breadcrumbs and sidebar
   selection.
2. **Compound section anchors** (`…/s/<focus-key>`, including
   `canvas:<board>|<obj1>,<obj2>`, `cell:<row>|<col>`, `toc:<block>:<index>`,
   `checklist:<entry>`, and `title`): deeply nested blocks on a canvas either
   encoded multi-segment compound keys (`canvasFocusKey.ts`) or collapsed back
   to an outer section, and clicking inside an embedded canvas checklist or
   table produced inconsistent URL transitions.

This record governs the flat route shape and frontend ancestor resolution in
[`router.spec.md`](../../web/src/lib/navigation/router.spec.md) (`FR-NAV-015`–`FR-NAV-017`)
and [`CanvasBlock.spec.md`](../../web/src/lib/components/canvas/CanvasBlock.spec.md)
(`FR-CANVAS-240`–`FR-CANVAS-241`).

## Decision

1. **Flat page routes (`FR-NAV-015`).**
   Every route that names a page omits `/w/<folder-key>` and begins with
   `#/p/<page-id>`:
   - `#/p/<page-id>` — open page (and when the page title has focus; presence
     awareness still publishes `title` separately).
   - `#/p/<page-id>/<block-id>` — open page focused on a single block UUID.
   - `#/p/<page-id>/automations`, `#/p/<page-id>/automations/new`,
     `#/p/<page-id>/automations/<id>`, and nested `…/map/<n1>[/…]` — page
     automations (unambiguous because `automations` is not a UUID).
   - `#/w/<folder-key>` remains the canonical route when viewing a folder with
     no open page.
   When a page opens, the frontend resolves its owning folder from
   `pageFolderMap[pageId]` so breadcrumbs and sidebar selection stay intact.

2. **Single deepest block UUID (`FR-NAV-016`, `FR-CANVAS-240`).**
   The block segment `<block-id>` always holds a single UUID belonging to the
   open page:
   - Top-level page section (`text`, `heading`, `checklist`, `table`, `canvas`,
     `view`, `image`, `link`) → section UUID.
   - Checklist `entry` block (top-level or inside a canvas-hosted checklist) →
     entry UUID (draft entries use their owning checklist UUID).
   - Table `row` or `column` block (top-level or inside a canvas-hosted table)
     → row or column UUID (presence awareness continues to publish `row|column`
     cell focus).
   - Canvas object (`canvas_object`, or canvas-hosted `checklist`/`table`) →
     primary selected object UUID (`ids[0]`, so selecting a group encodes one
     member UUID and opening it selects the whole group via `withGroups`).
   - Empty canvas selection on the canvas surface → owning `canvas` UUID.
   - Table of Contents jump → owning text/heading block UUID, while scrolling
     directly to the chosen heading element without moving caret focus
     (`FR-SECTION-099`, `FR-SECTION-102`).
   - Content inside a foreign-page `view` block (`[data-view-link]`) or canvas
     `view` object (`[data-canvas-embed="view"]`) → the open page's own `view`
     block UUID or canvas `view` object UUID, never a foreign page's block UUID.

3. **Frontend ancestor resolution and non-maximized canvas centering
   (`FR-NAV-016`, `FR-CANVAS-241`).**
   A pure resolver (`resolvePageBlock` in `web/src/lib/navigation/blockPath.ts`)
   walks the open page's CRDT hierarchy (`blocks` and `inside`) from any single
   `<block-id>` back to its owning top-level section and, when applicable, its
   owning `canvas` and canvas object block:
   - Top-level section → scroll page to the block, flash, and focus if requested.
   - Top-level checklist `entry` or table `row`/`column` → scroll page to that
     entry, row, or column, flash, and focus if requested.
   - Direct canvas object (`canvas_object`, or canvas-hosted `checklist`/`table`)
     → scroll page to the owning `canvas` block, move the **non-maximized**
     canvas viewport to center on that object (using routed path bounds for
     arrows, zooming out to fit if larger than the viewport, never zooming in),
     select it (and its group), and focus the canvas.
   - Nested block inside a canvas-hosted checklist or table (`entry`, `row`, or
     `column`) → scroll page to the owning `canvas` block, move the
     **non-maximized** canvas viewport to center on the hosting canvas object
     without stealing focus or overwriting `<block-id>`, then scroll inside the
     embed container, flash, and focus the nested entry, row, or column.
   - Unknown or deleted `<block-id>` → clear focus and canonicalize the address
     back to `#/p/<page-id>` via `replaceState`.

4. **Legacy route compatibility and canonicalization (`FR-NAV-017`).**
   `parseRoute` continues to accept legacy `#/w/<folder-key>/p/<page-id>…`,
   `…/s/<focus-key>`, and `…/f/<focus-key>` URLs, extracting the single target
   block UUID from legacy `canvas:`, `cell:`, `toc:`, and `checklist:` focus
   keys (or dropping `title` to page root). Once applied, `replaceState`
   canonicalizes the address in place without pushing a duplicate history entry.
   `canvasFocusKey.ts` is retired.

## Consequences

- **Positive** — Deep links stay short, human-clean, and stable across folder
  moves and block reparenting; deep-linking to any canvas shape, arrow, block
  object, or nested canvas checklist entry / table row reliably reveals and
  centers it inside the inline (non-maximized) canvas viewport; foreign-page
  view blocks can no longer leak unresolvable block IDs into the open page's
  URL; `canvasFocusKey.ts` compound encoding is eliminated.
- **Negative** — Selecting multiple ungrouped canvas objects encodes only the
  primary object UUID rather than the entire ad-hoc set (grouped objects still
  restore their full group); deep links to a specific table cell or the second
  heading inside a multi-heading text block reload to the row or text block
  granularity (in-page ToC clicks still scroll to the exact heading element).
- **Invariants** — `routeHash` never emits `/w/<folder-key>/p/…` or `/s/…` for
  page routes (`FR-NAV-015`, `FR-NAV-016`); every emitted block segment is a
  valid UUID belonging to the open page (`FR-NAV-016`); legacy routes normalize
  via `replaceState`, never `pushState` (`FR-NAV-017`); canvas-related block
  IDs always center the non-maximized canvas viewport on the owning canvas
  object (`FR-CANVAS-241`).
- **Follow-up** — Breadcrumb and folder-only navigation remains tracked in the
  spec gap register (`docs/specs/README.md`).

## Alternatives considered

- **Keep `#/p/<page-id>/s/<block-id>` with `/s/` separator** — Unnecessary
  extra path segment because block IDs are strictly UUIDs and cannot collide
  with `/automations`.
- **Drop `<page-id>` too (`#/<block-id>`)** — Blocks live inside their page
  document's CRDT, so opening a cold link without `<page-id>` would require a
  global server/IndexedDB block-to-page index and extra round trips; keeping
  `#/p/<page-id>/<block-id>` loads the page directly in one step offline and
  online.
- **Keep compound `canvas:` and `cell:` focus keys** — Leaks internal UI
  selection encoding into URLs and forces every nested container to invent a
  new URL grammar instead of resolving the CRDT parent chain.

## Code anchors

- `web/src/lib/navigation/router.ts` — canonical flat route encoding and legacy
  route parsing/canonicalization.
- `web/src/lib/navigation/blockPath.ts` — pure CRDT ancestor path resolver for
  single block UUIDs.
- `web/src/lib/navigation/focusNavigation.ts` — deepest own-page block UUID
  extraction and target scrolling/focusing.
- `web/src/lib/app/core/routing.svelte.ts` — folder resolution from
  `pageFolderMap`, canonical route syncing, and history navigation.
- `web/src/lib/app/page/presence.ts` — canvas route selection and block/nested
  focus restoration.
- `web/src/lib/app/canvas/canvasViewport.ts` and
  `web/src/lib/components/canvas/CanvasBlock.svelte` — non-maximized canvas
  viewport centering for direct objects and nested embed blocks.
- `web/src/lib/navigation/router.test.ts`,
  `web/src/lib/navigation/blockPath.test.ts`,
  `web/src/lib/app/core/routing.svelte.test.ts`,
  `web/src/lib/app/page/presence.canvas.test.ts`,
  `web/src/lib/app/page/presence.svelte.test.ts`,
  `web/src/lib/navigation/focusNavigation.browser.test.ts`,
  `web/src/lib/components/canvas/CanvasBlock.test.ts` — automated verification.
