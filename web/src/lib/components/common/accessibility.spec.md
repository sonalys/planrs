# App Shell Accessibility Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: keyboard, focus, naming, and contrast behavior shared by the modal
dialogs, the signed-out forms, the default buttons, and the properties table. Behavior specific to one
feature stays in that feature's spec.

Implemented by: `modalDialog.ts`, `ConfirmDialog.svelte`,
`ShareDialog.svelte`, `SetupScreen.svelte`, `InvitationScreen.svelte`,
`SettingsPage.svelte`, `theme.svelte.ts`, `authForm.ts`, `PageProperties.svelte`,
`FieldDropdown.svelte`, `EmojiPicker.svelte`, `emojiDrawer.svelte.ts`,
`WindowEvents.svelte`, `PopupForm.svelte`, `pageModel.ts`, `avatar.ts`,
`web/index.html`, `app.css`, and the modular design/contrast stylesheets under
`web/src/styles/`.

Related specs: [ShareDialog.spec.md](../auth/ShareDialog.spec.md) (what the
share dialog loads and saves) and
[router.spec.md](../../navigation/router.spec.md) (the browser tab title).

## Actors

- **Keyboard user** — operates the app without a pointer.
- **Assistive technology user** — hears control names and states instead of
  seeing the layout.

## Definitions

- **Modal dialog** — the share dialog and the confirmation dialog.
- **Opener** — the control that had focus when a modal dialog opened.
- **Signed-out form** — the first-admin setup form and the invitation form.

## Functional requirements

### Modal dialogs

- **FR-ASSISTIVE-001** When a modal dialog opens, the system shall move focus to the
  first control inside it.
- **FR-ASSISTIVE-002** When the confirmation dialog opens, the system shall focus the
  action that changes nothing.
- **FR-ASSISTIVE-003** While a modal dialog is open, the system shall keep keyboard
  focus inside it and shall not let the rest of the app be operated.
- **FR-ASSISTIVE-004** When the user presses Escape in a modal dialog, the system
  shall dismiss that dialog without applying its action.
- **FR-ASSISTIVE-005** When the user presses and releases the pointer outside a modal
  dialog, the system shall dismiss that dialog without applying its action.
- **FR-ASSISTIVE-006** While a confirmed action is running, the system shall keep the
  confirmation dialog open when the user tries to dismiss it.
- **FR-ASSISTIVE-007** When a modal dialog closes and focus would otherwise be lost,
  the system shall return focus to the opener if it is still on the page.
- **FR-ASSISTIVE-008** When the user presses Escape in the share dialog, the system
  shall leave the sidebar selection and the open panels behind it unchanged.

### Signed-out forms

- **FR-ASSISTIVE-009** The system shall name each signed-out form field by its
  visible label only, without the field's error text or the password length
  meter.
- **FR-ASSISTIVE-010** When a signed-out form is submitted with an invalid field, the
  system shall move focus to the first invalid field.

### Contrast and color schemes

- **FR-ASSISTIVE-011** The system shall render the label of a default button and of a
  destructive button with a contrast ratio of at least 4.5:1 against the button
  background in the light and dark color schemes.
- **FR-ASSISTIVE-013** The system shall render muted text, warning text on its
  warning surface, canvas muted text on the canvas sheet, and avatar initial
  labels on generated member colors with a contrast ratio of at least 4.5:1 in
  both the light and dark color schemes, and shall resolve error, focus, and
  redacted-reference styling from the app's scheme tokens rather than
  light-only hardcoded colors.
- **FR-ASSISTIVE-014** The system shall declare both light and dark color
  schemes in the document metadata and apply the app's accent color across
  native form controls without forcing a single color scheme on shared form
  controls.
- **FR-ASSISTIVE-015** On coarse-pointer touch screens, top-bar icon actions
  and the mobile sidebar close control shall provide touch targets of at least
  40×44 CSS pixels (and 44×44 for standalone drawer controls) without expanding
  the 44px top bar.
- **FR-ASSISTIVE-016** In Settings > User, the system shall offer a three-state
  Appearance control (System, Light, Dark) that persists explicit Light/Dark
  overrides on the device, removes the stored override when System is chosen,
  syncs `<meta name="color-scheme">` before first paint and across tabs, and
  keeps a pinned override even when the operating system theme later changes to
  match it.
- **FR-ASSISTIVE-017** *(amended by `FR-ASSISTIVE-021`, DR-0101)* Page and
  folder title leading-emoji parsing and replacement shall segment emoji by
  Unicode grapheme clusters (preserving ZWJ sequences, regional-indicator
  flags, skin-tone modifiers, variation selectors, and keycaps, while ignoring
  text-presentation sequences with `\uFE0E`); the emoji picker shall move focus
  to its search input on open and restore focus to its opener control when
  closed via Escape or selection.
- **FR-ASSISTIVE-018** Modal backdrop dimming shall apply only to
  `dialog:modal` so non-modal `<dialog popover>` overlays do not dim the page,
  and programmatically focused `tabindex="-1"` popup containers (`PopupForm`)
  shall suppress default non-keyboard focus outlines while showing the accent
  focus ring on `:focus-visible`.
- **FR-ASSISTIVE-019** Inline member links (`Created by` / `Updated by`,
  `.inline-user-link`) shall display a visible resting link affordance and a
  visible `:focus-visible` accent focus ring.
- **FR-ASSISTIVE-020** On coarse-pointer touch screens, top-bar icon buttons
  shall fit cleanly inside the 44px top bar without clipping above or below
  the bar (`y >= 0`), and on narrow viewports (`<= 560px`) the page column
  shall add right clearance for the TOC tab only when the TOC is visible.
- **FR-ASSISTIVE-021** (DR-0101, amends `FR-ASSISTIVE-017`) Document and folder
  titles shall never fabricate a fallback `'📄'` or `'📁'` emoji when none is
  present in the title string; when the emoji drawer opens for a title that
  has a removable leading emoji, it shall offer a **Remove emoji** control that
  strips the leading emoji from the title (omitting the control when no leading
  emoji exists, when inserting mid-title, or when removing a folder's emoji
  would leave an empty folder name), and when closing or selecting unmounts the
  opener trigger, focus shall return to its fallback title control rather than
  dropping to `document.body`.
- **FR-ASSISTIVE-022** (DR-0105) When the user prefers reduced transparency
  (`prefers-reduced-transparency: reduce`), translucent themed surfaces shall
  render with opaque fallback backgrounds and no `backdrop-filter` blur; under
  `forced-colors: active`, themed gradients, shadows, and blur shall yield to
  system colors and borders.

### Tables

- **FR-ASSISTIVE-012** The page properties table shall name every column,
  including the column that holds the edit action.

### Floating menus and anchored popovers (DR-0106)

- **FR-ASSISTIVE-023** Floating menus and anchored action or info popovers
  shall use the shared `FloatingMenu` component so each overlay promotes above
  ancestor clipping containers (`popover="auto"` where supported, with a
  fixed-position fallback), anchors to its trigger element or pointer
  coordinates with viewport-aware flipping and clamping (`@supports
  (position-area: block-end)` plus scroll/resize/topbar-aware script fallback),
  closes consistently on outside press, focus blur (`focusout`/`focusin` outside
  the overlay and its owned anchors), `Escape` (unwinding one overlay layer and
  restoring focus to the opener), and `Tab` in menu mode, provides arrow-key /
  `Home` / `End` menu navigation and pointer hover-focus sync, and renders with
  the shared `--popover-*` surface tokens (`FR-ASSISTIVE-022`).
- **FR-ASSISTIVE-024** When a secondary-button context menu (`contextmenu`)
  opens a `FloatingMenu` while that secondary pointer press is still active,
  the menu shall remain open after the pointer button is released until
  explicitly dismissed or activated, while keyboard, touch, and synthetic opens
  shall open immediately.
- **FR-ASSISTIVE-025** When `EmojiPicker` opens from any trigger (page title,
  sidebar, comments reaction button, or map pin), it shall remain visibly open
  in the top layer (`:popover-open`) portaled to `document.body`, anchor to its
  trigger element when provided so a second trigger press toggles it closed,
  and render with the host `FloatingMenu`'s translucent `--popover-*` material
  without an opaque inner page cover (while keeping floating shadow-DOM submenus
  such as `.skintone-list` readable over the emoji grid).
- **FR-ASSISTIVE-026** Items inside rounded vertical menus/listboxes
  (`.context-menu`, `Select`, `SearchPicker`, autocomplete pickers) and
  horizontal floating toolbars (`.canvas-toolbar`, `.map-toolbar`,
  `.canvas-controls-island`, `ZoomControl`, `HistoryControls`,
  `.rich-text-toolbar`, `.link-card-actions`) shall round only the outer corners
  of their first and last entries concentrically with their container's
  `border-radius` (`--radius-menu-end`, `--radius-menu-end-md`,
  `--radius-strip-end`), keep middle entries square (`border-radius: 0`), draw
  `:focus-visible` outlines inset inside each item so the background fill and
  outline conform cleanly to the rounded end corners without clipping, and leave
  balanced right-end breathing room for shortcut badges on trailing horizontal
  toolbar buttons.
- **FR-ASSISTIVE-027** When a `FloatingMenu`'s anchor element or any ancestor
  carries a CSS transform, `FloatingMenu` shall fall back to visual
  bounding-rect positioning so top-layer popovers never anchor to untransformed
  layout coordinates.

## Implementation notes

`modalDialog.ts` is a Svelte action that shows a native `<dialog>` with
`showModal()` for as long as the element is mounted. The browser supplies focus
containment, the inert page, and the backdrop. Escape, the back gesture, and an
outside click arrive as one `cancel` event, which the action forwards to the
owner's close handler; the owner unmounts the dialog or, while busy, keeps it.
Browsers without the `closedby` attribute get the same outside-click behavior
from a pointer-position check.

The browser only restores focus when a dialog is closed, and unmounting removes
it while open, so the action focuses the opener itself.

`web/src/test/setup.ts` supplies `showModal()` and `close()` for jsdom, which
has no top layer. Focus containment and the inert page are browser behavior and
are verified in the running app, not in jsdom.

## Acceptance criteria

- `FR-ASSISTIVE-001`, `FR-ASSISTIVE-002`, `FR-ASSISTIVE-004`, `FR-ASSISTIVE-005`, `FR-ASSISTIVE-006`,
  `FR-ASSISTIVE-007` — `ConfirmDialog.test.ts` opens the dialog as a modal with the
  safe action first, forwards a `cancel` request and an outside press to the
  close handler, keeps the dialog mounted while busy, and restores focus to the
  opener.
- `FR-ASSISTIVE-004` — `ShareDialog.test.ts` forwards a `cancel` request on the share
  dialog to its close handler.
- `FR-ASSISTIVE-009`, `FR-ASSISTIVE-010` — `AuthScreens.test.ts` asserts the field names
  with an error showing and the focus move after an invalid submit.
- `FR-ASSISTIVE-003`, `FR-ASSISTIVE-008`, `FR-ASSISTIVE-011` — verified in the running app:
  Tab cycles inside the open dialog, Escape in the share dialog leaves the
  sidebar unchanged, and the button label contrast is measured from the
  computed colors in both color schemes.
- `FR-ASSISTIVE-012` — verified in the running app with the Lighthouse
  accessibility audit, which reports no data cell without a header.
- `FR-ASSISTIVE-011`, `FR-ASSISTIVE-013`, `FR-ASSISTIVE-014` — `designTokens.test.ts`
  computes WCAG contrast ratios from `app.css` and `avatar.ts` in both color
  schemes, verifies that plugin components and redacted references use defined
  scheme tokens without undefined variables or light-only hex overrides, and
  checks `<meta name="color-scheme">`, global `accent-color`, and `FieldDropdown`;
  `PluginApiExplorer.browser.test.ts` renders `PluginApiExplorer` inside
  `.settings-content` with `app.css` loaded and verifies single-border search
  styling, height parity with the adjacent sort select, and `:has(input:focus-visible)`
  focus ring styling.
- `FR-ASSISTIVE-015` — verified in `web/src/styles/responsive.css`
  coarse-pointer rules and in the running app at mobile viewport widths
  alongside `appShell.browser.test.ts`.
- `FR-ASSISTIVE-016` — `theme.svelte.test.ts` and `SettingsPage.test.ts` cover
  persistence, `<meta name="color-scheme">` updates, retaining explicit
  overrides across OS changes, cross-tab storage sync, and the Settings > User
  Appearance control; verified in the running app across all three states.
- `FR-ASSISTIVE-017`, `FR-ASSISTIVE-021` — `pageModel.test.ts` tests ZWJ, flag,
  skin-tone, variation-selector, `\uFE0E` rejection, and keycap leading-emoji
  parsing and replacement without fabricating defaults; `emojiDrawer.test.ts`
  and `EmojiPicker.test.ts` verify the **Remove emoji** control, search input
  autofocus, opener focus restoration on Escape and selection, and fallback
  focus restoration when the opener unmounts.
- `FR-ASSISTIVE-018` — `ColorField.browser.test.ts` verifies transparent
  backdrop on non-modal `<dialog popover="auto">`, and `overlays.css` /
  `PopupForm.test.ts` verify `dialog:modal::backdrop` and `.popup-form` focus
  ring rules.
- `FR-ASSISTIVE-019` — `page.css` styles `.inline-user-link` with resting
  underline affordance and `:focus-visible` accent outline.
- `FR-ASSISTIVE-020` — `responsive.css` removes the coarse-pointer topbar
  bottom border so 44px icon buttons sit flush (`y = 0`) inside the 44px top
  bar, and keeps balanced narrow-screen page margins (the Contents toggle lives
  in the top bar per `FR-SECTION-148` instead of a floating right-edge tab).
- `FR-ASSISTIVE-022` — `designTokens.test.ts` and `tokens.css` / theme compiler
  tests verify `prefers-reduced-transparency: reduce` opaque surface fallbacks
  and `forced-colors: active` resets across built-in and themed surfaces.
- `FR-ASSISTIVE-023`, `FR-ASSISTIVE-024`, `FR-ASSISTIVE-025`,
  `FR-ASSISTIVE-026`, `FR-ASSISTIVE-027` — `FloatingMenu.test.ts`, `FloatingMenu.browser.test.ts`,
  `CommentsBlock.browser.test.ts`, `CanvasBlock.browser.test.ts`,
  `LinkPreviewCard.browser.test.ts`, `SearchPicker.browser.test.ts`,
  `designTokens.test.ts`, and `Select.browser.test.ts` verify blur (`focusout`)
  dismissal, outside-press light dismiss, secondary-button right-click
  persistence past `pointerup` (and stuck-pointer recovery on unprevented native
  context menus), single-layer Escape focus restoration, Tab closing,
  arrow/Home/End navigation, mouse hover-focus sync, viewport-aware edge
  flipping and clamping, visibly `:popover-open` portaled `EmojiPicker` anchored
  to its trigger with translucent `--popover-*` surface material and opaque
  `.skintone-list` submenu backing, concentric outer-end rounding with square
  middle entries and inset `:focus-visible` outlines across menus/selects/toolbars,
  and `--popover-*` surface tokens; `TableColumnMenu.test.ts`,
  `CanvasBlock.test.ts`, `MapBlock.test.ts`, `Breadcrumb.test.ts`,
  `Sidebar.test.ts`, `PresenceAvatars.test.ts`, `EmojiPicker.test.ts`, and
  `FlowCanvas.test.ts` verify shared menu behavior across their surfaces.

## Out of scope

- Native `<select>` pickers (`Select`, `FieldDropdown`) and host-owned editor
  inline completion popups (Tiptap bubble toolbar and ProseMirror autocomplete
  surfaces keep their editor lifecycle while sharing `--popover-*` surface
  tokens).
- Pointer target sizes in the sidebar: `FR-SIDEBAR-065` in
  [Sidebar.spec.md](../navigation/Sidebar.spec.md).

## Open questions

- None.
