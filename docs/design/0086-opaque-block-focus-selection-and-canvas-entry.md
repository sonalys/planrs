# DR-0086: Distinct opaque-block focus vs selection states and two-level canvas keyboard entry

Status: accepted (2026-12-09)

## Context

Opaque page blocks (`canvas`, `image`, `link`, `table`, `checklist`, opaque
`view` blocks, and unknown/failed placeholders) sit inside the page column
alongside flowing text and headings (`DR-0013`, `DR-0014`). Previously:

1. **Inconsistent selected vs focused states:** Only `ImageBlock` tracked
   `data-in-selection` (`FR-IMAGE-042`) to paint a translucent `Highlight`
   selection tint distinct from its focus border (`FR-IMAGE-028`). Other opaque
   blocks lacked a uniform block-level selection tint when covered by `Ctrl+A`,
   `Shift+Arrow`, or cross-block drags, and several had weak or suppressed focus
   indicators (`.canvas-surface:focus-visible` drew only a low-contrast
   `--canvas-accent-soft` inset shadow that disappeared in forced colors;
   `.view-source-draft:focus-visible` set `outline: none`; tables, checklists,
   and placeholders lacked a unified block-level focus outline/border contract).
2. **No inner keyboard capture on canvases:** Focusing a canvas via arrow keys
   and clicking inside it behaved identically when nothing was selected —
   pressing an arrow key immediately escaped the canvas to a neighboring page
   block (`FR-CANVAS-155`), and pressing `Enter` on an empty selection inserted
   a new text block below rather than entering the canvas. A keyboard-only user
   had no way to enter a canvas, pan or inspect it with arrow keys without
   escaping, and return to page-level block navigation with `Escape`.

## Decision

1. **Shared opaque-block selection watcher (`web/src/lib/editor/blockSelection.ts`):**
   - Extract the single-listener document `selectionchange` (and
     `planrs-bridge-selectionchange`) watcher and range-enclosure checks from
     `ImageBlock.svelte` into a pure module `web/src/lib/editor/blockSelection.ts`.
   - Expose `opaqueBlockSelection` (Svelte action) used by
     `PageBlockRenderer.svelte` on `.page-block-content` for every opaque block
     type (`canvas`, `link`, `table`, `checklist`, opaque `view` blocks —
     excluding text/heading views where `showsTextView` is true — and
     unknown/failed placeholders). `ImageBlock.svelte` reuses the same watcher
     and enclosure helper so `data-selected` (focus-based whole-block copy/cut,
     `FR-IMAGE-024`) and `data-in-selection` (`FR-IMAGE-042`) remain unified
     with zero per-block document listeners and no double-tinting.
   - **Selected state:** When a non-collapsed DOM selection wholly covers an
     opaque block (shared with other content for images; any enclosing
     non-collapsed page selection for other opaque blocks), `[data-in-selection]`
     renders a translucent `Highlight` overlay tint
     (`color-mix(in srgb, Highlight 60%, transparent)`, `forced-color-adjust: none`,
     `pointer-events: none`) and suppresses stray inner `::selection` painting
     without showing a focus outline.
   - **Focused state:** When focused (and not covered by a page selection),
     every opaque block shows a crisp focus outline or border using
     `var(--accent)` (`>= 3:1` contrast in both light and dark themes, mapped to
     `Highlight` under `@media (forced-colors: active)`) with zero selection
     tint. Individual checklist rows keep `outline: none` (`FR-CHECK-009`) while
     the focused checklist block's content frame carries the block focus outline.

2. **Two-level keyboard entry on Canvas and Canvas views (`CanvasBlock.svelte`, `canvasKeyboard.ts`, `canvasGestures.ts`):**
   - **Outer (block-focused) state (`entered === false`, `!expanded`):**
     Arriving via page arrow keys, Tab, or exiting via `Escape` keeps focus on
     `.canvas-surface` and draws a detached `2px solid var(--accent)` outer
     focus outline (`outline-offset: 2px`) on `.canvas-root`. Plain arrow keys
     navigate the page (`ArrowRight` → block-end, `ArrowLeft` → end of block
     above per `FR-CANVAS-155` and `FR-SECTION-111`, `ArrowUp`/`ArrowDown` →
     adjacent block or block-end if last), participating fully in the page arrow
     trail (`DR-0085`). Pressing `Enter` with nothing selected enters the canvas
     (`entered = true`) for both writers and readers; creating a new line below
     a canvas remains `Enter` at the `block-end` caret (`FR-SECTION-029`).
   - **Inner (entered / captured) state (`entered === true`, `data-canvas-entered`):**
     Entered by pressing `Enter` from outer block focus, pressing/clicking inside
     `.canvas-surface`, using toolbar/zoom/expand controls, or invoking canvas
     tool/selection shortcuts (`H/V/R/D/O/A/T`, `1–8`, `Ctrl+A`, `Space`).
     Rendered with a distinct flush accent frame (`border-color: var(--accent)`,
     inset accent ring, soft outer halo, and `Highlight` border + outline under
     forced colors) so users immediately distinguish inner capture from outer
     block focus.
   - **Captured arrow keys:** While `entered || expanded`, arrow keys never
     escape the canvas. When a writer has object(s) selected, arrow keys nudge
     them (`1px`, `10px` with Shift). Otherwise (empty selection, read-only
     viewer, or canvas view), arrow keys pan the canvas viewport (`40px`,
     `120px` with Shift) in the pressed direction (`ArrowRight` pans right by
     decreasing `viewport.x`, `ArrowDown` pans down by decreasing `viewport.y`,
     and opposites increase them), stopping any active follow mode.
   - **Escape unwind chain:** From `.canvas-surface` or canvas chrome controls
     (after any inline editor or embedded block-content Escape per
     `FR-CANVAS-189`), `Escape` unwinds: open menu/panel → active gesture →
     non-select tool → object selection → full screen → exit `entered` state
     back to outer block focus on `.canvas-surface`. Focus leaving
     `.canvas-root` (`focusout`) resets `entered` to `false`.
   - **Arrow-trail guard (`arrowTrail.ts`):** `[data-canvas-entered]` is
     excluded from page-level arrow trail capture alongside dialogs, menus, and
     listboxes so panning, nudging, or interacting inside an entered canvas
     never invokes or pollutes the page arrow trail.
   - **Scope:** Tables and checklists remain directly arrow-navigable without an
     Enter/Escape capture layer; images and links have no inner caret-capture
     mode.

## Consequences

- **Positive** — Every opaque block type now communicates `selected` (translucent
  `Highlight` tint) and `focused` (crisp high-contrast outline/border) through
  one consistent, forced-colors-safe visual grammar; keyboard-only users can
  navigate to any canvas or canvas view, enter it, pan/edit with arrow keys
  without escaping, exit back to page navigation with `Escape`, and keep full
  arrow-key symmetry (`DR-0085`).
- **Negative** — Pressing `Enter` directly on an outer-focused canvas now enters
  the canvas instead of inserting a text block below (superseding that clause of
  `FR-CANVAS-155`); writers who want a new line below use `ArrowRight` then
  `Enter` at the `block-end` caret (`FR-SECTION-029`).
- **Invariants** — `FR-SECTION-143`, `FR-SECTION-144`, `FR-CANVAS-224`–`226`;
  `FR-IMAGE-024`, `FR-IMAGE-028`, `FR-IMAGE-042`, `FR-CHECK-009`, and
  `FR-SECTION-134`–`142` remain preserved.

## Alternatives considered

- **Make every opaque block (tables and checklists too) require Enter/Escape:**
  Adds friction to routine editing of inline-like checklists and spreadsheet-like
  tables where direct arrow traversal across rows and cells is expected.
- **Show the selection tint on focused blocks:** Conflates keyboard focus with
  page-level range selection and contradicts `FR-IMAGE-042`.
- **Keep `Enter` inserting a block below a canvas and use another key to enter:**
  Violates standard keyboard expectations where `Enter` activates/enters a
  focused composite widget and `Escape` exits it.

## Code anchors

- `web/src/lib/editor/blockSelection.ts` — shared single-listener selection
  watcher, range enclosure check, and `opaqueBlockSelection` Svelte action
- `web/src/lib/components/page/PageBlockRenderer.svelte`,
  `web/src/lib/components/media/ImageBlock.svelte` — `data-in-selection` wiring
  across all opaque blocks
- `web/src/styles/page-blocks.css`, `web/src/styles/canvas.css`,
  `web/src/styles/table.css`, `web/src/styles/link-block.css`,
  `web/src/styles/image-block.css` — distinct focus outline/border, entered
  canvas frame, selection tint overlay, and `@media (forced-colors: active)`
  rules
- `web/src/lib/components/canvas/CanvasBlock.svelte`,
  `web/src/lib/components/canvas/canvasKeyboard.ts`,
  `web/src/lib/components/canvas/canvasGestures.ts` — two-level `entered` state,
  viewport panning, and Escape unwind chain
- `web/src/lib/navigation/arrowTrail.ts` — `[data-canvas-entered]` exclusion
