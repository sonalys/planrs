# DR-0106: Unified Floating Menu Primitive

Status: accepted (2026-12-12)

## Context

Floating menus and anchored action popovers across `web/src/` evolved across
eight separate mechanisms (full-screen backdrop `<button>` overlays with static
guessed dimensions in `ContextMenu.svelte` and `EmojiPicker.svelte`, bespoke
fixed-position scripts in `TableColumnMenu.svelte` and `Breadcrumb.svelte`,
inline `position: absolute` menus trapped inside `.canvas-surface` and
`.map-card`, `<details>` in `SidebarFooter.svelte`, duplicated `popover="auto"`
+ anchor fallback boilerplate in `CanvasInsertMenu.svelte`, `FlowToolbar.svelte`,
and `PluginInstallView.svelte`, and hardcoded `z-index` / `--page` surface
tokens that bypassed translucent theme tokens).

This caused inconsistent dismissal (several menus stayed open on `focusout` /
Tab blur or lacked Escape focus restoration), viewport/container clipping on
narrow or short panes, and visual mismatches under translucent themes such as
Apple Glass (DR-0105). Enables `FR-ASSISTIVE-023` in
[`accessibility.spec.md`](../../web/src/lib/components/common/accessibility.spec.md)
and harmonizes floating menus in `FR-TABLE`, `FR-CANVAS`, `FR-MAP`, `FR-SIDEBAR`,
`FR-AUTO`, and `FR-THEME`.

## Decision

1. **One canonical `FloatingMenu.svelte` component**
   (`web/src/lib/components/common/FloatingMenu.svelte`) owns every floating
   menu and anchored action/info popover in the app:
   - **Top-layer promotion:** Uses native `popover="auto"` when
     `'showPopover' in HTMLElement.prototype` so menus escape ancestor
     `overflow: hidden` / `isolation: isolate` containers (such as `.map-card`,
     `.canvas-surface`, and `.sidebar`) without bespoke z-index wars or
     click-eating full-screen backdrop buttons, with a `position: fixed`
     fallback for environments without the Popover API (including jsdom).
   - **Anchoring & smart viewport positioning:** Supports both element anchors
     (`anchor`, `anchorSelector`) and pointer/coordinate anchors (`point`).
     Element-anchored overlays use CSS Anchor Positioning (`anchor-name` +
     `position-anchor` + `position-area` + `position-try-fallbacks`) gated
     strictly inside `@supports (position-area: block-end)` so unsupported
     browsers fall back cleanly to `positionFloatingPanel` / viewport-clamped
     fixed coordinates with `ResizeObserver`, capture `scroll`, `resize`,
     `visualViewport`, and sticky `.topbar` awareness. Point-anchored menus
     measure real DOM dimensions after mount and flip/clamp to the viewport on
     both axes (retiring hardcoded width/height guesses in `dialogs.svelte.ts`).
   - **Unified dismissal & focus management:** Closes consistently on:
     - Outside pointer press (native `popover="auto"` light dismiss plus capture
       `pointerdown` ignoring the menu, its anchor, and caller `keepFocus`
       elements — with trigger re-open suppression so clicking an open trigger
       always toggles closed instead of closing-and-reopening).
     - Focus blur (`focusout` and document `focusin` outside the menu, its
       anchor, and `keepFocus` selectors).
     - `Escape` (stops propagation to unwind one overlay layer at a time and
       restores focus to the opener/anchor when requested).
     - `Tab` (in `menu` mode, closes without trapping focus and returns focus
       from portaled menus back to the anchor so natural tab order continues).
   - **Keyboard & pointer menu navigation:** In `mode="menu"`, applies
     `focusgroup="menu nomemory"` where supported and provides `role="menu"` /
     `ArrowDown` / `ArrowUp` / `Home` / `End` wrapping plus mouse `pointermove`
     hover-focus synchronization without stealing keyboard behavior in `panel` /
     `dialog` / `listbox` modes.
   - **Uniform themed surface styling:** Every floating menu and popover surface
     uses the shared `--popover-bg`, `--popover-border`, `--popover-backdrop`,
     `--popover-shadow`, and `--radius-lg` tokens (`web/src/styles/dialogs-menus.css`),
     inheriting automatic `prefers-reduced-transparency: reduce` and
     `forced-colors: active` safety from `tokens.css` (`FR-ASSISTIVE-022`).
2. **`ContextMenu.svelte` delegates directly to `FloatingMenu.svelte`** so
   `AppContextMenu.svelte` gains real DOM-measured smart positioning, blur
   close, Escape close, arrow-key navigation, and top-layer rendering without a
   `.context-menu-backdrop` button.
3. **Enhanced `positionFloatingPanel`** (`web/src/lib/utils/floatingPanel.ts`)
   supports placement alignment, topbar-inset awareness (retiring the
   `MutationObserver` workaround in `ViewSourceEditorPanel.svelte`), and
   `visualViewport` bounds so `FloatingMenu`, `PopupForm`, and `ColorField`
   share one positioning engine.

## Consequences

- **Positive** — Uniform blur close, Escape unwinding, smart edge flipping,
  consistent `--popover-*` frosted/themed appearance, and elimination of
  duplicated positioning/dismissal scripts and dead backdrop buttons.
- **Negative** — Callers that open nested portaled overlays (such as an emoji
  picker from inside a map inspector) must list nested overlay selectors in
  `keepFocus` (or render nested popovers cleanly) so opening a child overlay
  does not prematurely close the parent.
- **Invariants** — `FR-ASSISTIVE-022` (reduced-transparency opaque fallback and
  forced-colors legibility), `FR-ASSISTIVE-023` (unified floating menu
  dismissal, positioning, and styling), `FR-TABLE-049`–`052` (table column menu
  keyboard/focus contract), `FR-CANVAS-173` / `FR-CANVAS-246` / `FR-MAP-036`–`037`
  (anchored popups and outside-click/blur dismissal).
- **Follow-up** — Imperative ProseMirror NodeView dropdowns (`virtualSectionNodes.ts`)
  and native `<select>` wrappers keep their host-owned lifecycle while adopting
  shared `--popover-*` surface tokens.

## Alternatives considered

- **Adopting Floating UI as a runtime dependency** — Unnecessary bundle weight
  when CSS Anchor Positioning plus our lightweight `positionFloatingPanel`
  fallback already handles viewport flipping, clamping, and `ResizeObserver`
  updates cleanly with zero new dependencies.
- **Keeping separate per-feature menu components** — Leaves blur close, Escape
  unwinding, viewport clamping, and theme surface tokens fragmented across
  components and causes regressions whenever new features add menus.

## Code anchors

- `web/src/lib/components/common/FloatingMenu.svelte` — canonical floating menu
  and anchored popover component.
- `web/src/lib/components/common/ContextMenu.svelte` — context menu facade over
  `FloatingMenu`.
- `web/src/lib/utils/floatingPanel.ts` — shared viewport/topbar-aware fallback
  positioning engine.
- `web/src/styles/dialogs-menus.css` — unified `.floating-menu` / `.context-menu`
  tokens and `@supports (position-area: block-end)` anchoring rules.
- `web/src/lib/components/common/FloatingMenu.test.ts`,
  `web/src/lib/components/common/FloatingMenu.browser.test.ts` — unit and real
  Chromium positioning/dismissal/keyboard evidence.
