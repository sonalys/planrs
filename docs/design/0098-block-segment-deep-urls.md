# DR-0098: Explicit `/b/<block-id>` deep URLs with zero legacy parsing

- **Status:** accepted (2026-12-11; amends [DR-0097](0097-flat-page-block-deep-urls.md))
- **Related requirements:** `FR-NAV-018` (amends `FR-NAV-015`, `FR-NAV-016`; withdraws `FR-NAV-017`), `FR-CANVAS-242`

## Context

[DR-0097](0097-flat-page-block-deep-urls.md) flattened page deep links to `#/p/<page-id>/<block-id>` and kept compatibility parsing for legacy `#/w/<folder-key>/p/…`, `…/s/<focus>`, `…/f/<focus>`, and compound focus payloads. Two refinements follow directly from live use:

1. Putting `<block-id>` directly under `#/p/<page-id>/` shares the same path level as sub-page namespaces such as `#/p/<page-id>/automations`, forcing the parser to distinguish block UUIDs from sub-route names implicitly.
2. Workspaces are reseeded during development, so carrying legacy URL parsers (`#/w/<folder>/p/…`, `/s/`, `/f/`, `canvas:`, `cell:`, `toc:`, `checklist:`, and bare `#/p/<page-id>/<block-id>`) adds dead migration surface without value.
3. Canvas-hosted block embeds (`CanvasViewEmbed`, `CanvasImageEmbed`, `CanvasLinkEmbed`, `CanvasValueEmbed`) lacked focusable embed containers, and `focusElementForKey` did not prioritize `.canvas-surface`, leaving some canvas view interactions without a block ID in the URL or without canvas focus on restore.

## Decision

1. **Canonical block route shape (`FR-NAV-018`):** Page block deep links use an explicit `/b/` segment:
   - `#/p/<page-id>` — page root (owning folder resolved from `pageFolderMap[pageId]`)
   - `#/p/<page-id>/b/<block-id>` — single deepest block UUID owned by the open page
   - `#/p/<page-id>/automations[…]` — page automations and nested map scopes
   - `#/w/<folder-key>` — folder view without an open page
2. **No legacy route compatibility (`FR-NAV-018`, withdraws `FR-NAV-017`):** `parseRoute` accepts only canonical shapes and returns `null` for `#/w/<folder>/p/…`, `…/s/…`, `…/f/…`, compound `canvas:`/`cell:`/`toc:`/`checklist:` anchors, and bare `#/p/<page-id>/<block-id>`.
3. **Canvas embed deep-URL parity (`FR-CANVAS-242`):** Every canvas-hosted block embed exposes a click-focusable embed container (`tabindex="-1"`, avoiding spurious unnamed Tab stops while preserving `Enter`-to-edit for interactive editors), clearing canvas selection while focus stays inside a canvas block embed preserves that embed's block UUID in the URL, and restoring `#/p/<page-id>/b/<canvas-id>` or a page-level canvas view focuses `.canvas-surface` once mounted.

## Consequences

- **Positive:** Sub-page namespaces (`/b/<block-id>`, `/automations`) are cleanly separated; `router.ts` drops all legacy focus-key parsing; clicking inside any canvas view or block embed reliably updates `#/p/<page-id>/b/<block-id>`.
- **Negative:** Pre-DR-0098 bookmarks (`#/w/…/p/…`, `…/s/…`, bare `#/p/<page>/<block>`) are not migrated and fall back to the default route (acceptable because workspaces reseed).
- **Invariants:** Every block deep link emitted anywhere in the app goes through `routeHash` and uses `#/p/<page-id>/b/<block-id>` with a single UUID owned by `<page-id>`.

## Alternatives considered

- Keeping bare `#/p/<page-id>/<block-id>` alongside `/b/<block-id>` as a legacy alias: rejected explicitly because workspaces reseed and keeping legacy parsers increases ambiguity.

## Code anchors

- `web/src/lib/navigation/router.ts`, `web/src/lib/navigation/router.spec.md`, `web/src/lib/navigation/router.test.ts`
- `web/src/lib/navigation/focusNavigation.ts`, `web/src/lib/app/page/presence.ts`
- `web/src/lib/components/app/canvas/{CanvasViewEmbed,CanvasImageEmbed,CanvasLinkEmbed,CanvasValueEmbed}.svelte`, `web/src/lib/components/canvas/CanvasBlock.svelte`
