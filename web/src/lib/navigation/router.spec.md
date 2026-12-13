# Router Specification

Status: implemented (2026-12-13)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the hash route shape, the focused place the URL names while the user
works in a page, the browser tab title, and where the top bar sits. Breadcrumb and folder navigation behavior is still a gap (see
the gap register); this spec covers the route itself.

Implemented by: `router.ts`, `blockPath.ts`, `focusNavigation.ts`, `mainScrollbarSync.ts`, and the route-sync effect
(`syncRouteHash` in `web/src/lib/app/core/routing.svelte.ts`); the top bar,
shell chrome, generic view layout, and below-bar native scrollbar proxy in the
app shell are `App.svelte`, `AppTopbar.svelte`, `Topbar.svelte`,
`Breadcrumb.svelte`, `viewChrome.svelte.ts`, `ViewLayout.svelte`,
`BackButton.svelte`, `MainScrollbarProxy.svelte`, and `.app-shell`, `.topbar`,
`.main`, and `.main-scrollbar-proxy` in `web/src/styles/shell.css`.

## Actors

- **Reader** and **Writer** — any user navigating the workspace; readers get the
  same routes without write controls.

## Definitions

- **Focus key** — stable block UUID for the focused page area (a top-level page
  section, a canvas object, a checklist entry, or a table row, including nested
  blocks inside a canvas-hosted checklist or table; `FR-NAV-016`,
  `FR-CANVAS-240`, DR-0097). Presence awareness separately tracks finer-grained
  keys such as `title`, `checklist:<entry>`, and `row|column` cell positions.
- **Block anchor** — the `/b/<block-id>` suffix of a canonical page route
  (`#/p/<page-id>/b/<block-id>`, `FR-NAV-016`, `FR-NAV-018`, DR-0098).
- **Route focus key** — the single block UUID encoded in the block anchor.

## Route shape

- **FR-NAV-001** *(amended by `FR-NAV-015`, `FR-NAV-016`, DR-0097)* When the app opens a page, the system shall encode the folder
  key, the page id, and the focused place in the hash route, and shall parse
  that route back into the same folder, page, and focused place.

- **FR-NAV-007** *(route prefix amended by `FR-NAV-015`, DR-0097)* When a signed-in member opens a page's automations, one of
  them, or a new one, the system shall name it in the page's route
  (`#/p/<page>/automations`, `#/p/<page>/automations/<automation>`,
  `#/p/<page>/automations/new`), add a history entry for each, show what such a route
  names when it is opened, reloaded, or reached with back and forward, and
  show the page's automations for an automation the page does not hold;
  the app opened later starts at the page, not its automations.
- **FR-NAV-008** When the URL hash changes to a public page, public folder, or
  invitation route while the sign-in screen is shown (and no ended-session
  unsent changes or other-account confirmation hold the screen), the system
  shall resolve and open that route without requiring a page reload, and shall
  keep the sign-in screen with the unavailable-link notice if the target is not
  publicly readable.
- **FR-NAV-009** When a public-link visitor opens the sign-in screen from a
  public page or folder, the system shall tear down the open page's
  subscriptions and transient state before showing the sign-in screen, preserve
  the route in the address, and offer a **Back** action on the sign-in screen
  that returns to that public route.
- **FR-NAV-010** *(route prefix amended by `FR-NAV-015`, DR-0097)* When a member opens or navigates within a nested `Map List`
  flow canvas inside an automation editor (existing or new, up to nesting depth
  6), the system shall encode the nested map block chain in the hash route
  (`#/p/<page>/automations/<automation>/map/<node-id>[/<child-id>…]` and
  `#/p/<page>/automations/new/map/<node-id>[/<child-id>…]`), push a history
  entry on in-app scope navigation, restore that nested scope on direct open,
  reload, and browser Back/Forward without pushing duplicate entries, fall back
  to the deepest valid ancestor scope (or root flow) while canonicalizing the
  address when a map id is missing or unopenable, refuse malformed, duplicate,
  or over-depth map paths, and cache only the owning page route so reopening
  the app starts at the page.
- **FR-NAV-011** When an automation editor or nested `Map List` canvas is open,
  the system shall extend the topbar breadcrumb trail with the open automation
  name and each nested `Map List` scope label (feeding the browser tab title
  per `FR-NAV-004`), and activating any ancestor crumb (`<Page>`, `Automations`,
  `<Automation Name>`, or an ancestor `Map List`) shall navigate directly to
  that level.
- **FR-NAV-012** (amended by DR-0095) When an administrator navigates within
  Settings → Plugins, the system shall encode the active sub-tab and open
  installed plugin detail view in the hash route (`#/settings/plugins` for
  Installed, `#/settings/plugins/store`, `#/settings/plugins/sources`,
  `#/settings/plugins/installed/<id>`, and
  `#/settings/plugins/installed/<id>/settings`, where `<id>` is the
  installation's immutable UUID), push a history entry on in-app tab or plugin
  navigation, restore that sub-tab or detail view on direct open, reload, and
  browser Back/Forward without pushing duplicate entries, fall back to
  `#/settings/plugins` (replacing the hash) when a deep-linked installation id
  does not exist once installations have loaded, refuse malformed subpaths, and
  reflect the active Plugins sub-tab or open plugin's live display name in the
  topbar breadcrumb trail and browser tab title (`FR-NAV-004`) while keeping
  the hash URL unchanged when the installation is renamed.
- **FR-NAV-013** (amended by DR-0095) When an administrator opens a plugin's
  install or update review screen in Settings → Plugins, the system shall
  encode it in the hash route
  (`#/settings/plugins/store/install/<index-id>/<plugin-id>/<version>` and
  `#/settings/plugins/installed/<id>/update`), push a history entry on in-app
  navigation, restore the screen on direct open, reload, and browser
  Back/Forward without pushing duplicate entries, canonicalize missing or
  unavailable install/update targets back to `#/settings/plugins/store` or
  `#/settings/plugins/installed/<id>` (or `#/settings/plugins` when the
  installation id does not exist), reflect the active screen in the topbar
  breadcrumb trail and browser tab title (`FR-NAV-004`), and wire the single
  top-right Settings Back button to return to the parent view.
- **FR-NAV-014** Breadcrumb segment text in both the topbar breadcrumb trail and
  nested automation flow breadcrumbs shall render in the primary text color
  (`var(--text)`) rather than muted grey, keeping only the structural separators
  visually muted.
- **FR-NAV-015** *(amends `FR-NAV-001`, `FR-NAV-007`, `FR-NAV-010`, DR-0097; amended by `FR-NAV-018`, DR-0098)*
  When the app opens a page, the system shall emit flat canonical hash routes
  without a `/w/<folder-key>` prefix (`#/p/<page-id>`,
  `#/p/<page-id>/b/<block-id>`, and `#/p/<page-id>/automations…`), keeping
  `#/w/<folder-key>` only when a folder is shown without an open page, and
  shall resolve the open page's owning folder from the workspace page tree to
  drive breadcrumbs and sidebar selection.
- **FR-NAV-016** *(amends `FR-NAV-001`, `FR-NAV-002`, DR-0097; amended by `FR-NAV-018`, DR-0098)* When focus
  enters a block owned by the open page (a top-level section, a canvas object,
  a checklist entry, or a table row or column, including nested blocks inside a
  canvas-hosted checklist or table), the system shall encode only that single
  deepest block UUID in `#/p/<page-id>/b/<block-id>`, omit any block segment
  while the page title is focused (`#/p/<page-id>`), anchor view-hosted foreign
  content to the open page's own `view` block or canvas view object UUID, and
  resolve the ancestor chain inside the open page's CRDT when opening or
  restoring `#/p/<page-id>/b/<block-id>` (keeping the target scrolled into view
  as lazy blocks above it finish expanding, and clearing and canonicalizing
  unknown block UUIDs back to `#/p/<page-id>`).
- **FR-NAV-017** *(withdrawn by `FR-NAV-018`, DR-0098; legacy data is reseeded)*
  Legacy `#/w/<folder-key>/p/<page-id>…`, `…/s/<focus-key>`, and
  `…/f/<focus-key>` parsing is retired.
- **FR-NAV-018** *(amends `FR-NAV-015`, `FR-NAV-016`; withdraws `FR-NAV-017`; DR-0098)*
  Page block deep links shall use the explicit `/b/` segment
  (`#/p/<page-id>/b/<block-id>` where `<block-id>` is a single UUID owned by
  `<page-id>`), and `parseRoute` shall reject legacy or non-canonical route
  shapes (`#/w/<folder-key>/p/…`, `…/s/<focus>`, `…/f/<focus>`, compound
  `canvas:`/`cell:`/`toc:`/`checklist:` anchors, and bare
  `#/p/<page-id>/<block-id>`) by returning `null`.
- **FR-NAV-019** (DR-0105) When a signed-in user navigates within Settings →
  Appearance, the system shall encode the active sub-tab and admin store/detail
  screen in the hash route (`#/settings/appearance`,
  `#/settings/appearance/customize`, `#/settings/appearance/store`,
  `#/settings/appearance/sources`,
  `#/settings/appearance/store/install/<index-id>/<theme-id>/<version>`,
  `#/settings/appearance/installed/<id>`, and
  `#/settings/appearance/installed/<id>/update`), restore that route on reload
  and Back/Forward, canonicalize unknown or non-admin sub-routes back to
  `#/settings/appearance`, and reflect the active screen in the topbar
  breadcrumbs, tab title (`FR-NAV-004`), and single top-right Settings Back
  button.

## Focus and the URL

- **FR-NAV-002** *(amended by `FR-NAV-016`, DR-0097)* When focus enters a checklist entry, the system shall name the
  checklist's page section in the section anchor instead of the individual
  entry.
- **FR-NAV-003** While focus moves between controls inside the focused page
  section, the system shall keep that section's anchor in the URL, including
  when a control re-render leaves focus on the document body.

## Tab title

- **FR-NAV-004** When the place the app shows changes, the system shall set the
  browser tab title to that place's name followed by the product name, and to
  the product name alone on the signed-out screens.

## Top bar

- **FR-NAV-005** The top bar shall stay at the top of the page column across
  its full width, over the page's scrollbar too, the page shall scroll under
  the translucent bar, and the page's scrollbar shall show only below the bar
  instead of running beside it.
- **FR-NAV-006** While a block, a checklist entry, or a table row is being
  dragged, the top bar shall let the drag through to the page under it, so
  that dragging up to the top of the page scrolls it and a drop over the bar
  lands in the page.
- **FR-NAV-020** *(extends `FR-NAV-005`)* On desktop (`> 860px`) and
  fine-pointer viewports when the main page scroller overflows vertically, the
  system shall render the visible native vertical scrollbar strictly below the
  top bar while keeping page content scrolling behind the translucent top bar,
  synchronizing scroll position 1:1 between the page scroller and the below-bar
  scrollbar, updating the scroll range as page content resizes, hiding the
  below-bar scrollbar when the page does not overflow or in signed-out,
  drag-through, compact touch (`<= 860px` coarse pointer), or print states, and
  keeping it out of the accessibility and keyboard focus tree.
- **FR-NAV-021** When viewing a member's profile page, the top bar breadcrumb
  shall begin with a `Profile` (`👤`) root segment followed by the member's
  display label (consistent with `Settings` `⚙️`), keeping the browser tab
  title on the member's label (`FR-NAV-004`), and activating the `Profile` root
  crumb shall open the signed-in member's own profile.
- **FR-NAV-022** (DR-0109; amends `FR-SECTION-156`) Standard workspace views
  (`SettingsPage`, `AutomationsPage`, `UserProfile`, `FolderView`, and
  `EmptyWorkspace`) shall render through the shared `ViewLayout` container with
  a single semantic `<h1>` heading per view (without skipped descendant heading
  levels), container-responsive width and padding presets, a single horizontal
  divider between the view header and content (omitting the header divider when
  a `TabList` immediately follows), full-bleed viewport locking via
  `[data-view-layout="full-bleed"]` for canvas views (`AutomationFlowEditor`),
  and token-aware centered layout for empty states.
- **FR-NAV-023** (DR-0109) Top bar breadcrumb items shall carry their own
  navigation action (`onSelect`) when navigable rather than relying on
  centralized string-ID prefix dispatch, and every Settings tab (`User`,
  `Appearance`, `Offline`, `Members`, `Plugins`) shall append its tab crumb
  after the `Settings` (`⚙️`) root crumb while feeding the browser tab title
  (`FR-NAV-004`).
- **FR-NAV-024** (DR-0109) Views with a parent destination (`SettingsPage` and
  nested sub-views, `AutomationsPage`, `AutomationFlowEditor`, and
  `UserProfile`) shall render the shared `BackButton` control with at least a
  24×24 CSS pixel hit target (enlarged on coarse pointers); nested sub-views
  (`PluginsTab`, `AppearanceTab`) shall register their contextual back action
  on the enclosing `ViewLayout` back host so only one top-right Back control
  renders (falling back to the shared `BackButton` only when rendered
  standalone); `UserProfile` shall provide a Back action returning to the prior
  workspace route (or the default workspace folder on a direct deep link); and
  pressing `Escape` inside Settings shall unwind the topmost back-host entry
  (honoring unsaved-changes confirmation before leaving) rather than closing
  all of Settings at once.
- **FR-NAV-025** (DR-0109) Live top bar right-side actions (such as the page
  `Contents` toggle and folder actions) and collaborator `PresenceAvatars`
  shall be contributed strictly by the currently mounted view via the shared
  `ViewChrome` context so non-page views (`SettingsPage`, `AutomationsPage`,
  `UserProfile`, `FolderView`) never display stale page presence or actions,
  and switching top-level views without a pending block anchor shall reset
  `.main` scroll position to the top.

## Implementation notes

Canonical shapes:

```text
#/                                  no folder or page
#/w/<folder-key>                    folder (no open page)
#/p/<page-id>                       page (folder resolved from workspace tree; FR-NAV-015)
#/p/<page-id>/b/<block-id>          single deepest block UUID on the page (FR-NAV-016, FR-NAV-018)
#/p/<page-id>/automations                     the page's automations (FR-NAV-007, FR-NAV-015)
#/p/<page-id>/automations/new                 a new automation
#/p/<page-id>/automations/new/map/<n1>[/…]    nested Map List inside a new automation (FR-NAV-010)
#/p/<page-id>/automations/<id>                one automation
#/p/<page-id>/automations/<id>/map/<n1>[/…]   nested Map List inside an automation (FR-NAV-010)
#/settings/<tab>                                settings tab (user|appearance|users|offline|plugins)
#/settings/appearance/customize                                appearance customizer & Theme Studio (FR-NAV-019)
#/settings/appearance/store                                    admin theme Store tab (FR-NAV-019)
#/settings/appearance/store/install/<index-id>/<theme-id>/<ver> theme install screen (FR-NAV-019)
#/settings/appearance/sources                                  admin theme Sources tab (FR-NAV-019)
#/settings/appearance/installed/<id>                           installed theme detail view (FR-NAV-019)
#/settings/appearance/installed/<id>/update                    installed theme update review screen (FR-NAV-019)
#/settings/plugins/store                                       plugins Store tab (FR-NAV-012)
#/settings/plugins/store/install/<index-id>/<plugin-id>/<ver>  plugin install screen (FR-NAV-013)
#/settings/plugins/sources                                     plugins Sources tab (FR-NAV-012)
#/settings/plugins/installed/<id>                              installed plugin detail view (FR-NAV-012)
#/settings/plugins/installed/<id>/settings                     installed plugin detail with inline settings open (FR-NAV-012)
#/settings/plugins/installed/<id>/update                       installed plugin update review screen (FR-NAV-013)
```

The top bar is a sibling of the page's scroller (`.main`) in the same grid
cell of `.app-shell`, stacked above it; `.main` has a 44-pixel top padding so
the page starts below the bar while still scrolling behind the blurred bar.
On desktop and fine-pointer viewports, a transparent native scroll container
(`.main-scrollbar-proxy`, `MainScrollbarProxy.svelte` + `mainScrollbarSync.ts`)
occupies the trailing edge of that same grid cell strictly below `.topbar`
while `.main` hides its own scrollbar (`FR-NAV-020`), synchronizing `scrollTop`
1:1 and sizing its spacer to `proxy.clientHeight + (main.scrollHeight - main.clientHeight)`
so the full native thumb starts below the bar even at `scrollTop = 0` on long
pages. `.app-shell.page-dragging` (from `pageDragActive` in
`web/src/lib/app/page/sectionDrag.svelte.ts`) turns off both the bar's and the
scrollbar proxy's pointer events during a page drag (`FR-NAV-006`,
`FR-NAV-020`).

`syncRouteHash` only writes the hash when it differs from `location.hash`, so a
focus that already matches the URL does not touch history. Presence awareness
continues to publish granular keys (`title`, `checklist:<entry>`, `row|column`
cell positions), while `routeFocusKeyFromTarget` resolves the single deepest
block UUID belonging to the open page (`FR-NAV-016`).

When opening or restoring `#/p/<page-id>/b/<block-id>`, `resolvePageBlock`
(`blockPath.ts`) walks the open page's CRDT hierarchy (`blocks` and `inside`)
to determine whether `<block-id>` is a top-level section, a top-level checklist
entry or table row/column, a canvas object, or a nested entry/row/column inside
a canvas-hosted checklist or table. For any canvas-related target,
`restoreFocusKey` (`presence.ts`) scrolls the page to the owning canvas block
and asks `CanvasBlock.svelte` (`revealCanvasObjects`) to center the
non-maximized canvas viewport on the target canvas object (`FR-CANVAS-241`).

## Acceptance criteria

- `FR-NAV-001` — `router.test.ts` round-trips folder, page, and focus through
  `routeHash` and `parseRoute`.
- `FR-NAV-007` — `router.test.ts` round-trips the list, a new automation,
  and one automation through `routeHash` and `parseRoute`, drops a focus key
  beside them, keeps a focus key that holds the word and an id holding a
  slash, caches the page instead, and refuses a malformed link. Running app ("Feature tour"):
  the list, the new automation, and an automation's own link each show what
  they name after a reload; back and forward walk page, list, and editor; an
  unknown automation's link shows the list.
- `FR-NAV-002` — `focusNavigation.browser.test.ts` asserts a checklist entry
  target maps to its page section, while a section or table-cell key stays
  unchanged.
- `FR-NAV-003` — `focusNavigation.browser.test.ts` asserts focus retention for a
  body target and for focus-keyed controls, and clearing for an unrelated
  control outside the section.
- `FR-NAV-004` — `router.test.ts` asserts `tabTitle` for a named place and for
  no place; `syncTabTitle` in `routing.svelte.ts` passes the last breadcrumb label.
- `FR-NAV-005` — `appShell.browser.test.ts` lays out the shell with `app.css`
  at 1280 and 390 pixels wide and asserts the scroller runs from the top of
  the window under the 44-pixel bar, the bar spans the scroller's width and
  is what lies over the scrollbar's top, the bar is blurred, and the page
  starts below the bar and scrolls under it while the bar stays put; signed
  out, the shell has one column, no bar, and no top padding. Running app: on
  "Feature tour" the text scrolls under the blurred bar and the scrollbar
  shows below it, wide and in a 390-pixel frame.
- `FR-NAV-006` — `appShell.browser.test.ts` asserts the point over the bar is
  the bar's until a page drag starts and the page's while it runs. Running
  app ("Release tracker"): a `dragstart` on a table row's grip sets
  `.page-dragging` on the shell, the point over the bar is the page's until
  `dragend`, then the bar's again. The browser's own scrolling during a real
  mouse drag was not driven by the tools.
- `FR-NAV-008`, `FR-NAV-009` — `routing.svelte.test.ts` covers hash-only
  navigation from the sign-in screen to a public page, private page, or
  invitation route without reload, holding the sign-in screen when unsent
  changes are present, route teardown on `leavePublicMode`, and returning to
  the public route via `returnToPublicMode`; `AuthScreens.test.ts` covers the
  **Back** action on `SignInScreen.svelte`.
- `FR-NAV-010`, `FR-NAV-011` — `router.test.ts` round-trips single and nested
  `/map/<id1>[/<id2>…]` paths under `/automations/<id>` and `/automations/new`,
  preserves encoded slash IDs, rejects malformed/empty/duplicate/over-depth map
  paths, and strips deep automation paths in `cacheRoute`;
  `routing.svelte.test.ts` verifies topbar `breadcrumbItems` and tab title
  extension for open automations and nested map scopes;
  `AutomationFlowEditor.test.ts` verifies initial deep-path entry, invalid-id
  fallback, external route sync without duplicate pushes, and breadcrumb/back
  navigation across nested map scopes.
- `FR-NAV-012` — `router.test.ts` round-trips `#/settings/plugins`,
  `#/settings/plugins/installed`, `#/settings/plugins/store`,
  `#/settings/plugins/sources`, and `#/settings/plugins/installed/<alias>`
  (including encoded aliases) and rejects malformed subpaths;
  `routing.svelte.test.ts` verifies topbar `breadcrumbItems` and tab title for
  Plugins tabs and extension detail views; `SettingsPage.test.ts` and
  `PluginsTab.test.ts` verify controlled deep-path tab/detail navigation,
  single top-right Back navigation, and unknown-alias canonical fallback.
- `FR-NAV-013` — `router.test.ts` round-trips
  `#/settings/plugins/store/install/<index-id>/<plugin-id>/<version>` and
  `#/settings/plugins/installed/<alias>/update` (including encoded segments) and
  rejects malformed subpaths; `routing.svelte.test.ts` verifies topbar
  `breadcrumbItems` and tab title for install and update screens;
  `SettingsPage.test.ts` and `PluginsTab.test.ts` verify deep-path install and
  update navigation, single top-right Back handling, and canonical fallback for
  unavailable targets.
- `FR-NAV-014` — `Breadcrumb.test.ts` and running-app verification confirm
  breadcrumb links, folders, and leaf segments inherit primary text color
  (`var(--text)`) while separators stay muted (`var(--muted)`).
- `FR-NAV-015`, `FR-NAV-016`, `FR-NAV-018` (`FR-NAV-017` withdrawn) —
  `router.test.ts` round-trips `#/p/<page-id>`, `#/p/<page-id>/b/<block-id>`,
  `#/p/<page-id>/automations…`, and folder-only `#/w/<folder-key>`, rejects
  malformed non-UUID block segments, and rejects legacy `#/w/<folder>/p/<page>…`,
  `…/s/<focus>`, `…/f/<focus>`, and bare `#/p/<page-id>/<block-id>` routes
  (`null`); `blockPath.test.ts` verifies ancestor resolution across top-level
  sections, checklist entries, table rows/columns, canvas objects, and nested
  canvas checklist/table children; `focusNavigation.browser.test.ts`,
  `presence.canvas.test.ts`, `presence.svelte.test.ts`, and
  `routing.svelte.test.ts` verify deepest own-page block UUID extraction,
  view-block foreign-ID isolation, folder resolution from `pageFolderMap`,
  invalid-route fallback, and focus restoration. Running app: opening a page
  emits `#/p/<page-id>` with folder breadcrumbs intact, focusing
  blocks/entries/canvas objects/canvas views emits
  `#/p/<page-id>/b/<block-id>`, and opening or reloading a canvas-related block
  UUID scrolls to the canvas and centers the non-maximized canvas viewport on
  that object.
- `FR-NAV-019` — `router.test.ts` round-trips `#/settings/appearance` and every
  sub-route (`customize`, `store`, `sources`, `store/install/...`,
  `installed/<id>`, `installed/<id>/update`) and rejects malformed subpaths;
  `routing.svelte.test.ts` and `SettingsPage.test.ts` verify breadcrumbs, tab
  title, non-admin canonicalization, and top-right Back behavior.
- `FR-NAV-020` — `mainScrollbarSync.test.ts` covers 1:1 scroll coordinate
  synchronization, echo suppression, spacer sizing, dynamic resize/mutation
  updates, and non-overflowing hide state; `appShell.browser.test.ts` verifies
  in real Chromium that `.main-scrollbar-proxy` starts strictly at `topbar.bottom`,
  hides `.main`'s own scrollbar while content still scrolls behind the blurred
  topbar, syncs `scrollTop` bidirectionally 1:1, resizes with dynamic content,
  hides when content does not overflow or during signed-out/drag-through states,
  and tracks column 2 when the desktop TOC opens (`FR-SECTION-150`).
- `FR-NAV-021` — `routing.svelte.test.ts` verifies that opening a user profile
  emits `👤 Profile` followed by the member's label in `breadcrumbItems` while
  keeping the browser tab title on the member's label.
- `FR-NAV-022` — `ViewLayout.test.ts`, `ViewLayout.browser.test.ts`,
  `SettingsPage.test.ts`, `FolderView.test.ts`, `UserProfile.test.ts`,
  `EmptyWorkspace.test.ts`, and `AutomationsPage.test.ts` verify shared
  `ViewLayout` rendering, single `<h1>` headings without skipped descendant
  levels, single divider before `TabList` in real Chromium, container-query
  narrow padding, full-bleed attribute emission, and centered empty layout.
- `FR-NAV-023` — `Breadcrumb.test.ts` and `routing.svelte.test.ts` verify
  per-item `onSelect` breadcrumb activation and Settings tab breadcrumbs
  (`User`, `Appearance`, `Offline`, `Members`, `Plugins`) plus tab title
  updates.
- `FR-NAV-024` — `ViewLayout.test.ts`, `ViewLayout.browser.test.ts`,
  `SettingsPage.test.ts`, `PluginsTab.test.ts`, `UserProfile.test.ts`,
  `routing.svelte.test.ts`, and `FlowCanvas.browser.test.ts` verify shared
  `BackButton` rendering (including WCAG 2.5.8 target sizing and contextual
  accessible naming), scoped back-host registration without duplicate Back
  controls, standalone fallback, `UserProfile` Back return (including async
  page return without history overwrite or `FolderView` flash, plus direct
  deep-link fallback), and real `WindowEvents` `Escape` unwinding of nested
  Settings sub-views (ignoring IME composition).
- `FR-NAV-025` — `Topbar.test.ts`, `ViewLayout.test.ts`, and `viewScroll.test.ts`
  verify `ViewChrome` context-scoped topbar actions and presence isolation
  (clearing automatically on unmount), plus scroll-to-top and focus restoration
  behavior on top-level view switches.
