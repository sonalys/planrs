# DR-0109: Unified View Layout and Shell Chrome

Status: accepted (2026-12-13)

## Context

Signed-in views rendered inside `<main class="main">` (`SettingsPage`,
`AutomationsPage`, `AutomationFlowEditor`, `UserProfile`, `FolderView`,
`EmptyWorkspace`, and `PageView`) evolved independently and drifted across
shell chrome, breadcrumbs, back navigation, heading semantics, and container
layout:

- **Topbar & scroll architecture (`FR-NAV-005`, `FR-NAV-006`, `FR-NAV-020`):**
  `.topbar` must remain a direct sibling of `<main class="main">` in
  `.app-shell` column 2 so content scrolls beneath the translucent bar,
  `.main-scrollbar-proxy` starts strictly below it, and `.page-dragging`
  disables pointer events on the bar independently. A single component cannot
  physically own both `.topbar` and `<main>` descendants without violating these
  invariants.
- **Lazy-loaded views (`App.svelte`):** secondary views load asynchronously;
  breadcrumbs and browser tab titles (`FR-NAV-004`) must therefore remain
  synchronously route-derived so route transitions never flash stale trails or
  break headless routing tests.
- **Breadcrumb dispatch drift:** `routing.svelte.ts` built crumbs through
  lifecycle hooks while `sidebarSelection.svelte.ts` reverse-dispatched clicks
  through an 80-line string-ID prefix switch, and `getSettingsBreadcrumbs()`
  omitted tab crumbs for `User`, `Offline`, and `Members`.
- **Fragmented Back & Escape behavior:** `SettingsPage` exposed an imperative
  `onDetailBack` prop limited to `plugins`/`appearance`, `PluginDetailView` and
  `PluginInstallView` carried duplicate standalone `.back-btn` fallbacks,
  `AutomationsPage` and `AutomationFlowEditor` depended on `.settings-page` /
  `.settings-header` / `.settings-back` from `settings.css`, `UserProfile` had
  no Back action, and `WindowEvents.svelte` `Escape` closed all of Settings
  instead of unwinding nested sub-views.
- **Stale topbar contributions & layout drift:** `Topbar.svelte` hardcoded
  folder and page TOC actions and rendered `pageDocumentState.awarenessUsers`
  even while Settings or Automations was open; utility pages differed in
  heading levels (`<h1>` vs `<h2>`), hardcoded pixel sizes, double dividers
  above `TabList`, missing mobile padding rules, and lacked scroll-to-top on
  top-level view switches.

Enables [`router.spec.md`](../../web/src/lib/navigation/router.spec.md)
(`FR-NAV-022`–`FR-NAV-025`) and amends
[`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md)
(`FR-SECTION-156`) while preserving `DR-0083` strict frontend layer boundaries.

## Decision

Standardize workspace view chrome and page framing as two composable layers
under `web/src/lib/components/`:

1. **Shell Chrome Contract (`viewChrome.svelte.ts`, self-navigating `BreadcrumbItem`, generic `Topbar.svelte`):**
   - `BreadcrumbItem` carries an optional `onSelect?: () => void` callback
     co-located where each domain constructs its crumbs (`routing.svelte.ts`,
     `settings.svelte.ts`, `automations.svelte.ts`), eliminating centralized
     string-ID dispatch in `sidebarSelection.svelte.ts`. `Breadcrumb.svelte`
     invokes `item.onSelect()` when present and falls back to `onselect(item)`
     for standalone callers/tests.
   - `getSettingsBreadcrumbs()` emits a tab crumb for every Settings tab
     (`User`, `Appearance`, `Offline`, `Members`, `Plugins`) plus nested
     sub-routes.
   - `App.svelte` provides a pure Svelte 5 `ViewChrome` context
     (`web/src/lib/components/navigation/viewChrome.svelte.ts`, zero `lib/app`
     imports per DR-0083) holding the active view's live `topbarActions`
     snippet, `topbarPresence` snippet, and `escapeStack` of back-unwinding
     actions. `Topbar.svelte` renders `viewChrome.topbarActions` /
     `viewChrome.topbarPresence` (with direct snippet prop overrides for
     isolated tests) instead of branching on `selectedId`/`folder`/`settingsOpen`.
   - Only `PageView` contributes the TOC toggle and page `PresenceAvatars`, and
     only `FolderView` contributes Share / Copy link / Delete folder actions,
     preventing stale page presence on non-page views.
   - `App.svelte` resets `mainElement.scrollTop = 0` when switching top-level
     views without an active `#/p/<id>/b/<block>` focus anchor.
   - `openUserProfile` records the prior non-profile return route so
     `closeUserProfile()` returns to that route (or the default workspace
     folder on a direct deep link) without leaving the app.

2. **Reusable In-Page Layout (`ViewLayout.svelte` + `BackButton.svelte` under `web/src/lib/components/common/`):**
   - `BackButton.svelte` renders the canonical `← Back` control with minimum
     24×24 CSS pixel hit targets (bumped on coarse pointers), `:focus-visible`
     rings, reduced-motion safety, and forced-colors compliance.
   - `ViewLayout.svelte` provides three layout modes:
     - `standard` (default): width presets (`narrow` 760px, `standard` 820px,
       `wide` 920px), container-query responsive padding (`container: view-layout / inline-size`),
       standardized header (`leading`, single semantic `<h1>` sized with
       `--text-2xl`, `titleAside`, `subtitle`/`subtitleContent`,
       `headerActions`, and hosted `<BackButton>`), optional `tabs` slot whose
       presence suppresses the header bottom divider via `:has()`, optional
       `footer`, and optional heading auto-focus.
     - `full-bleed`: emits `data-view-layout="full-bleed"` so `.main:has(> [data-view-layout="full-bleed"])`
       locks viewport overflow generically for full-canvas editors
       (`AutomationFlowEditor`), while still hosting `ViewChrome` contributions
       and back-stack context.
     - `centered`: token-aware centered container (`100dvh` minus topbar/shell
       chrome, `place-items: safe center`) for `EmptyWorkspace` and empty
       `FolderView`.
   - `ViewLayout` creates a scoped `ViewBackHost` Svelte context. Nested
     sub-views (`PluginsTab`, `AppearanceTab`) register their contextual back
     step via `registerViewBack` instead of `onDetailBack` prop drilling; the
     topmost entry replaces the single top-right `<BackButton>` and syncs to
     `ViewChrome.escapeStack` when `escape` is enabled so `WindowEvents`
     `Escape` unwinds one level at a time (honoring dirty-state confirmations).
     Standalone renders of `PluginDetailView`/`PluginInstallView` without an
     enclosing `ViewLayout` host fall back to rendering the shared `BackButton`.
   - `PageView.svelte` remains a dedicated editorial document canvas (DR-0085,
     `PageTitle`, `PageMeta`, `PageProperties`, `PageToc`) and participates
     only in Layer 1 (`ViewChrome`), not `ViewLayout`. Auth screens remain in
     `.app-shell.auth-mode` with `.login-card`.

## Consequences

- **Positive** — Eliminates 80+ lines of string-ID breadcrumb dispatch, removes
  cross-feature coupling to `settings.css`, fixes stale `awarenessUsers` in
  Settings/Automations, fixes `Escape` bypassing sub-view back and dirty guards,
  gives `UserProfile` a consistent Back action, adds container-responsive
  padding across all utility views, and enforces a single `<h1>` outline with
  no skipped heading levels.
- **Negative** — Introduces a Svelte context indirection (`ViewChrome` /
  `ViewBackHost`) between views and `Topbar`/`WindowEvents`, so isolated tests
  of `Topbar` pass snippet props or mount a test host.
- **Invariants** — `.topbar` stays a direct sibling of `.main` (`FR-NAV-005`,
  `FR-NAV-020`); `ViewLayout`, `BackButton`, and `viewChrome.svelte.ts` remain
  free of `@/lib/app/` imports (`DR-0083`); breadcrumbs and tab titles remain
  synchronously route-derived (`FR-NAV-004`, `FR-NAV-023`); every standard view
  renders a single `<h1>` (`FR-NAV-022`); nested Settings views expose at most
  one top-right Back control (`FR-NAV-013`, `FR-NAV-019`, `FR-NAV-024`).
- **Follow-up** — Future utility/admin screens (e.g., audit log or trash
  management views) should adopt `ViewLayout` and `ViewChrome` directly rather
  than adding global CSS or `Topbar` branches.

## Alternatives considered

- **Move `.topbar` inside a single `<Page>` wrapper** — Rejected: breaks
  `FR-NAV-005` / `FR-NAV-020` scroll-under translucency, below-bar native
  scrollbar proxy alignment, and `.page-dragging` pass-through, and would flash
  empty breadcrumbs while lazy route chunks load.
- **Move the Back button into `.topbar`** — Rejected: contradicts `FR-NAV-013`,
  `FR-NAV-019`, and `FR-AUTO-292` (which anchor Back in the view/flow top-right
  header and test views standalone without the app topbar) and crowds the 44px
  mobile topbar alongside the collapsing breadcrumb.
- **Force `PageView` into `ViewLayout`** — Rejected: document pages use an
  editorial centered `2.5rem` editable `<input>` title with DR-0085 arrow-key
  navigation into `PageProperties` and a desktop TOC column (`FR-SECTION-150`);
  forcing utility-page chrome onto it adds special cases without benefit.

## Code anchors

- `web/src/lib/components/navigation/viewChrome.svelte.ts` — pure Svelte 5
  `ViewChrome` and `ViewBackHost` contexts.
- `web/src/lib/components/common/ViewLayout.svelte`,
  `web/src/lib/components/common/BackButton.svelte` — shared page layout
  container, header, back host, and canonical Back button.
- `web/src/lib/components/navigation/Topbar.svelte`,
  `web/src/lib/components/navigation/Breadcrumb.svelte`,
  `web/src/lib/components/app/AppTopbar.svelte`, `web/src/App.svelte`,
  `web/src/lib/components/app/WindowEvents.svelte` — shell chrome integration,
  self-navigating breadcrumbs, Escape unwinding, and scroll reset.
- `web/src/lib/components/app/SettingsPage.svelte`,
  `web/src/lib/components/app/automations/AutomationsPage.svelte`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.svelte`,
  `web/src/lib/components/auth/UserProfile.svelte`,
  `web/src/lib/components/workspace/FolderView.svelte`,
  `web/src/lib/components/workspace/EmptyWorkspace.svelte`,
  `web/src/lib/components/app/PageView.svelte` — migrated views.
- `web/src/lib/components/common/ViewLayout.test.ts`,
  `web/src/lib/components/navigation/Topbar.test.ts`,
  `web/src/lib/components/navigation/Breadcrumb.test.ts`,
  `web/src/lib/app/core/routing.svelte.test.ts`,
  `web/src/lib/components/app/SettingsPage.test.ts`,
  `web/src/lib/components/workspace/FolderView.test.ts`,
  `web/src/lib/components/auth/UserProfile.test.ts` — unit and component
  coverage of `FR-NAV-022`–`FR-NAV-025`.
