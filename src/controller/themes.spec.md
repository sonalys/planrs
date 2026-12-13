# Themes and Theme Store Specification

Status: implemented (2026-12-13)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: declarative `planrs:theme@1` themes, cascade-layered surface/material
tokens, zero-FOUC theme loading, signed Theme Store indexes and installations,
workspace default theme, per-user synced appearance preferences, interactive
theme options, personal custom theme authoring and JSON import/export, and the
example Apple Glass reference theme (DR-0105).

Implemented by: `crates/planrs-themes/`, `migrations/202612120004_themes.sql`,
`src/ports/themes.rs`, `src/adapters/postgres/themes.rs`,
`src/adapters/memory/themes.rs`, `src/services/themes.rs`
(`src/services/themes/{dto,store}.rs`), `src/controller/themes.rs`,
`src/controller/router.rs`, `web/index.html`, `web/src/app.css`,
`web/src/styles/tokens.css`, `web/src/styles/dialogs-menus.css`,
`web/src/styles/overlays.css`, `web/src/styles/link-block.css`,
`web/src/styles/table.css`, `web/src/styles/canvas.css`,
`web/src/lib/models/theme/`,
`web/src/lib/api/themes.ts`, `web/src/lib/app/core/theme.svelte.ts`,
`web/src/lib/app/themes/themes.svelte.ts`,
`web/src/lib/components/app/appearance/`,
`web/src/lib/components/app/SettingsPage.svelte`,
`web/src/lib/navigation/router.ts`, and `themes/apple-glass/`,
`themes/index/`, `themes/published/`.

Related specs: [`accessibility.spec.md`](../../web/src/lib/components/common/accessibility.spec.md)
(`FR-ASSISTIVE-011`, `013`, `014`, `016`, `022`),
[`session.spec.md`](../../web/src/lib/app/core/session.spec.md) (`FR-SESSION-004`, `009`),
[`router.spec.md`](../../web/src/lib/navigation/router.spec.md) (`FR-NAV-019`),
[`MapBlock.spec.md`](../../web/src/lib/components/map/MapBlock.spec.md) (`FR-MAP-040`),
[`plugins.spec.md`](plugins.spec.md) (DR-0084 store/signing pattern), and
[DR-0105](../../docs/design/0105-theming-and-theme-store.md).

## Actors

- **Administrator** — adds and removes theme store sources, installs, imports,
  renames, upgrades, enables, disables, and removes workspace themes, and may
  set one enabled theme as the workspace default.
- **Member** — browses enabled workspace themes in Settings → Appearance, picks
  their active theme, adjusts declarative theme options, and creates, forks,
  imports, or exports a personal custom theme synced to their account.
- **Public visitor** — views publicly shared pages using the workspace's
  enabled default theme (or built-in Default when none is set) and may toggle
  light/dark when the active theme supports both schemes.
- **Server** — fetches, verifies, validates, stores, and serves themes and
  synced user appearance preferences.

## Definitions

- **Theme package** — a validated `planrs:theme@1` JSON document (`<= 512 KiB`)
  declaring metadata, supported `schemes` (`both`, `light`, or `dark`), typed
  surface/color/material/layout tokens per variant, and optional declarative
  customization `options`.
- **Theme store index** — a URL-fetched format-v1 JSON catalog (`<= 2 MiB`)
  listing themes, per-theme ed25519 developer `public_key`, optional bundled
  icon, `schemes`, compact `preview` swatches, and signed release versions.
- **Theme installation** — a workspace-installed theme identified by an
  immutable UUID `id`, editable display `name`, version, SHA-256 artifact,
  optional pinned developer `public_key` (required for store installs),
  `enabled` state, and `is_workspace_default` flag.
- **Effective color scheme** — `light` or `dark`, resolved from the user's
  color-mode preference (`system | light | dark`) when the active theme
  supports `both`, or pinned to the active theme's single supported scheme
  otherwise.

## Functional requirements

### Built-in theme preservation and token layering

- **FR-THEME-001** When no installed or custom theme is active (built-in
  `Default`), the system shall render the existing Light and Dark palettes,
  contrast ratios, and `color-scheme` behavior identically to before theming
  was introduced.
- **FR-THEME-002** The system shall place default token declarations in a lower
  CSS cascade layer (`tokens`) and emit active theme overrides into a higher
  layer (`theme`) so active themes cleanly override `light-dark()` and
  `<meta name="color-scheme">` defaults without `!important`, while exposing
  decoupled shell, sidebar, topbar, main sheet, card, popover, dialog, input,
  button, pill, shadow, scrim, radius, scrollbar, and typography tokens.
- **FR-THEME-003** When validating a `planrs:theme@1` package, the system shall
  accept only allowlisted token keys and strictly typed CSS values (colors,
  URL-free gradients, bounded lengths, shadows, bounded backdrop filters, safe
  font stacks, and sanitized bundled `data:image/*;base64,…` icons `<= 32 KiB`
  or wallpapers `<= 64 KiB`), refusing unknown keys, arbitrary CSS syntax
  (`;`, `{`, `}`, `/*`, `\`, `@import`, `expression(`), external URLs, or
  active SVG content, and reporting each violation by field path.
- **FR-THEME-004** When validating or inspecting a theme package, the system
  shall compute WCAG 2.1 contrast ratios for each supported variant
  (compositing translucent colors over their declared opaque or shell fallback)
  and return a structured contrast report flagging text, muted-text, button,
  or semantic-tone pairs below `4.5:1`.
- **FR-THEME-005** When a theme supports only `light` or only `dark`,
  activating it shall pin the document's effective color scheme (`<meta
  name="color-scheme">`, `themeState.effectiveScheme`, map tiles, and emoji
  picker) to that scheme without erasing the user's stored `color-scheme`
  preference, restoring the user's preference when switching back to a
  dual-scheme theme.

### Theme Store sources, developer signing, installation, and upgrades

- **FR-THEME-010** Theme management and the Theme Store shall be available
  whenever the server runs without requiring `PLANRS_PLUGINS=on`; `file:`
  theme indexes shall be read only when `PLANRS_THEME_FILE_INDEXES=on` and
  refused otherwise.
- **FR-THEME-011** *(amended by DR-0111)* When an administrator adds a theme
  store source by its URL (`Mutation.addThemeIndex`, `FR-GRAPHQL-065`), the
  system shall fetch and validate the format-v1 index JSON through SSRF-guarded
  public-address networking (or `file:` when enabled), reject invalid or
  oversized (`> 2 MiB`) indexes with a clear reason, and keep installed themes
  intact when a source is later removed (`Mutation.removeThemeIndex`).
- **FR-THEME-012** *(amended by DR-0111)* When an administrator opens Theme
  Store views (`Query.adminThemeStore`, `FR-GRAPHQL-065`), the system shall
  automatically fetch all configured store sources, list each theme's metadata,
  bundled icon (with generic fallback), supported schemes, preview swatches,
  developer key fingerprint, versions, and installed status, and check installed
  store themes for newer SemVer versions without downloading theme artifacts
  upfront.
- **FR-THEME-013** *(amended by DR-0111)* When an administrator inspects or
  installs a theme version from a store (`Mutation.inspectTheme`,
  `Mutation.installTheme`, `FR-GRAPHQL-065`), the system shall download the
  artifact on the server (`<= 512 KiB`), verify its byte length, SHA-256 digest,
  ed25519 signature against the developer `public_key` declared in both index
  and manifest (plus optional `expected_public_key`), validate all tokens and
  WCAG contrast, pin the developer `public_key` on the installation, and assign
  an immutable UUID `id` with an editable display `name` (`1..=80` chars, no
  control characters).
- **FR-THEME-014** *(amended by DR-0111)* When an administrator imports a local
  `.planrstheme.json` package directly (`Mutation.installTheme`,
  `FR-GRAPHQL-065`), the system shall validate its `planrs:theme@1` schema,
  tokens, and contrast, store its content-addressed artifact by SHA-256, and
  install it without requiring a store source.
- **FR-THEME-015** *(amended by DR-0111)* Before upgrading an installed store
  theme (`Mutation.inspectThemeUpdate`, `Mutation.upgradeTheme`,
  `FR-GRAPHQL-065`), the system shall verify the candidate artifact against the
  installation's pinned developer `public_key` (refusing any mismatch), compute
  a compatibility diff (flagging dropped color schemes, removed or incompatibly
  changed option keys, schema changes, or new contrast failures as breaking),
  require explicit `acknowledge_breaking: true` on both UI and server for
  breaking updates, update the installation in place preserving its UUID `id`,
  display `name`, default status, and pinned key, and prune unreferenced
  artifacts.
- **FR-THEME-016** *(amended by DR-0111)* When an administrator updates or
  removes a workspace theme (`Mutation.updateTheme`, `Mutation.removeTheme`,
  `FR-GRAPHQL-065`), the system shall allow renaming, enabling/disabling, and
  designating at most one enabled theme as the workspace default
  (`is_workspace_default`, cleared automatically if disabled or removed), and
  shall refuse signed-out callers and non-administrators with `FORBIDDEN` on all
  administrator theme GraphQL operations (`Query.adminThemes`,
  `Query.adminThemeIndexes`, `Query.adminThemeStore`, and mutations).

### Catalog, public fallback, synced user preferences, and zero-FOUC offline boot

- **FR-THEME-020** *(amended by DR-0111)* `Query.themeCatalog` shall return all
  enabled workspace themes (including their validated manifests and
  workspace-default marker) to signed-in members, and shall return only the
  enabled workspace default theme (or an empty list when none is set) to
  unauthenticated public visitors without leaking other installed workspace
  themes.
- **FR-THEME-021** *(amended by DR-0111)* `Query.myAppearance` and
  `Mutation.updateMyAppearance` shall persist each signed-in user's selected
  theme (`default`, an enabled workspace installation UUID, or their personal
  `custom` theme), per-theme declarative option values, and optional validated
  personal `custom_theme` manifest (`planrs:theme@1`), rejecting invalid
  manifests or option values with structured field `problems` and falling back
  gracefully to workspace default or `Default` if a previously chosen
  installation is disabled or deleted.
- **FR-THEME-022** When the user activates a theme or changes options, the web
  app shall compile and apply the `@layer theme` stylesheet immediately without
  reloading, cache the catalog and compiled pre-paint CSS locally for offline
  use and synchronous zero-FOUC boot in `web/index.html`, update `<meta
  name="theme-color">` to match the active chrome surface, and clear workspace
  and account theme caches on explicit sign-out (`FR-SESSION-004`,
  `FR-SESSION-009`).
- **FR-THEME-023** *(DR-0111)* The web app shall read the theme catalog and read
  or update synced user appearance preferences exclusively through the unified
  GraphQL transport (`themeCatalog`, `myAppearance`, `updateMyAppearance`)
  backed by `WorkspaceCore` and `WorkspaceClient` (retiring legacy REST theme
  and appearance routes), coalescing offline appearance edits last-writer-wins
  in the offline outbox counted as unsent changes and replaying them on
  reconnect without overwriting local offline edits; `planrs:theme-boot` shall
  remain strictly a derived synchronous pre-paint CSS artifact for
  `web/index.html`.

### Appearance UI, easy customization, and Apple Glass reference theme

- **FR-THEME-030** Settings shall provide an **Appearance** tab
  (`#/settings/appearance`) accessible to all signed-in members featuring the
  three-state Color Mode control (`System`, `Light`, `Dark`), live miniature
  theme preview cards rendered from each theme's own tokens, one-click apply,
  live temporary preview before applying or installing, and inline option
  controls for the active theme's declared `options`.
- **FR-THEME-031** Settings → Appearance → **Customize**
  (`#/settings/appearance/customize`) shall allow any member to adjust the
  active theme's options, fork `Default` or any enabled theme into an editable
  personal custom theme with grouped token controls and real-time WCAG contrast
  indicators, reset overrides, import a `.planrstheme.json` file, and export
  their custom theme as `.planrstheme.json`.
- **FR-THEME-032** For workspace administrators, Settings → Appearance shall
  expose **Store** (`#/settings/appearance/store`) and **Sources**
  (`#/settings/appearance/sources`) sub-tabs plus dedicated full-page inspect,
  install, update-review, and detail views mirroring the Plugins Store UX
  (URL-only source add, auto-load + update status, search/filters, verified
  developer key popover with optional expected-key check, live light/dark
  interactive preview, contrast summary, breaking-change alert, and workspace
  default toggle).
- **FR-THEME-033** The repository shall ship a signed example **Apple Glass**
  theme (`planrs-examples.apple-glass`, `themes/apple-glass/theme.json`) listed
  in `themes/index/index.json` and `themes/published/index.json`, supporting
  both Light and Dark Liquid Glass variants with translucent frosted surfaces,
  ambient atmospheric gradient backdrops, specular rim highlights, interactive
  customization options (`wallpaper`, `accent`, `frost`, `layout`), tailored
  basemap palettes across all Light/Dark and wallpaper variants
  (`FR-THEME-034`), verified >= `4.5:1` contrast, and opaque
  `prefers-reduced-transparency` fallbacks.
- **FR-THEME-034** `planrs:theme@1` shall allow optional `.map-card`-scoped
  interactive map basemap tokens — `--map-style` (strictly allowlisted built-in
  OpenFreeMap style keyword `bright`, `liberty`, `positron`, `dark`, or
  `fiord`, rejecting arbitrary URLs per `NFR-THEME-001`) and semantic vector
  layer color tokens (`--map-bg`, `--map-water`, `--map-park`,
  `--map-building`, `--map-road`, `--map-label`, validated as CSS colors) —
  configurable per Light/Dark variant, per theme option choice, and in Theme
  Studio (`FR-THEME-031`), falling back to the built-in Default Light and
  Default Dark high-contrast map palettes when omitted (`FR-MAP-040`).
- **FR-THEME-035** *(DR-0108)* The built-in `Default` theme shall expose
  declarative customization options (`accent` tint presets plus continuous
  `0°–360°` WCAG-adaptive hue selection via `kind: "hue"`, `surface_tint` with
  accent-harmonized `color-mix(in oklab, …)`, warm, and cool options, `corners`
  roundness, and `layout` docked vs. floating window geometry) rendered inline
  in Settings → Appearance and Customize via `ThemeOptionsForm`, validated by
  the server under `theme_options["default"]` (`FR-THEME-021`), cached for
  offline zero-FOUC reloads (`FR-THEME-022`) when customized, carried into
  forked personal themes (`FR-THEME-031`), and emitting zero `@layer theme`
  overrides when all options are at their defaults so `FR-THEME-001` remains
  preserved verbatim.
- **FR-THEME-036** In the shipped **Apple Glass** theme (`FR-THEME-033`), hover
  menus, popovers, dialogs, and floating canvas islands (`--popover-bg`,
  `--popover-border`, `--dialog-bg`, `--canvas-island`) shall carry frosted
  translucency calibrated across the `frost` presets (`subtle`, `balanced`,
  `rich`) and harmonize their glass tint with the active `wallpaper` and
  `accent` options while preserving >= `4.5:1` WCAG contrast and opaque
  `prefers-reduced-transparency` fallbacks (`FR-ASSISTIVE-022`); hover action
  bars and floating editors (including `.link-card-actions`,
  `.emoji-picker-popover`, and `.table-cell-editor.floating`) shall adopt the
  shared `--popover-*` surface tokens.
- **FR-THEME-037** Every translucent glass surface rule using `backdrop-filter`
  across `web/src/` stylesheets and Svelte components shall preserve standard
  unprefixed `backdrop-filter` in production CSS bundles (never placing a
  trailing `-webkit-backdrop-filter` after `backdrop-filter`, which CSS
  minifiers collapse into a prefix-only rule), ensuring frosted blur renders in
  production across Chromium, Safari, and Firefox.

## Non-functional requirements

- **NFR-THEME-001** No installed or custom theme shall inject executable
  script, arbitrary CSS selectors, external network fetches (`http://`/`https://`
  in icons, wallpapers, or token values), or unescaped CSS directives into the
  browser document.
- **NFR-THEME-002** Applying or switching a theme shall update live styles
  synchronously in under one animation frame without remounting page editors or
  dropping unsaved document edits, and reloading with a cached active theme
  shall paint with the active theme before first paint.
- **NFR-THEME-003** Theme store downloads shall enforce strict SSRF protection
  (public addresses only, no proxy, no redirects, 30 s timeout, 2 MiB index
  limit, 512 KiB artifact limit) and never send unverified artifacts to
  browsers.

## Out of scope

- Arbitrary user-authored CSS files or custom DOM selectors.
- Third-party CDN webfonts (e.g. Google Fonts) or bundled `.woff2` font blobs.
- Per-folder or per-page theme overrides.
- Automatic theme sharing between members without administrator installation.

## Acceptance criteria

- `FR-THEME-003`, `FR-THEME-004`, `FR-THEME-011`, `FR-THEME-013`,
  `FR-THEME-015`, `FR-THEME-033`, `FR-THEME-034`, `FR-THEME-036`, `NFR-THEME-001` — `crates/planrs-themes`
  unit and integration tests covering `planrs:theme@1` parsing, CSS injection
  and external-URL rejection, SVG icon/wallpaper sanitization, WCAG contrast
  compositing, ed25519 signing/verification, SemVer update & compatibility
  diffing, and verification of `themes/apple-glass/theme.json` (including
  wallpaper/accent/frost hover-menu tinting and translucency),
  `themes/index/index.json`, and `themes/published/index.json`.
- `FR-THEME-010`–`016`, `FR-THEME-020`, `FR-THEME-021`, `FR-THEME-023`, `NFR-THEME-003` —
  `src/controller/themes_tests.rs`, `src/controller/tests/graphql_relations.rs`,
  `crates/planrs-local-graphql/src/tests.rs`,
  `web/src/lib/api/workspaceSocket.test.ts`, `web/src/lib/api/workspaceCore.test.ts`,
  `src/main.rs` (`plugins_and_file_indexes_are_off_unless_turned_on`),
  and `tests/postgres_repository/themes.rs` covering always-on themes, `file:`
  index switch, URL-only index add, SSRF rules, ed25519 key pinning, breaking
  upgrade acknowledgement, direct JSON import, workspace default uniqueness,
  admin-only GraphQL gating, member vs public catalog isolation, synced
  `user_preferences` validation and fallback, and offline appearance outbox
  coalescing and replay.
- `FR-THEME-001`, `FR-THEME-002`, `FR-THEME-005`, `FR-THEME-022`,
  `FR-THEME-030`–`037`, `NFR-THEME-001`, `NFR-THEME-002` —
  `web/src/lib/components/common/designTokens.test.ts`,
  `web/src/lib/models/canvas/canvasInks.test.ts`,
  `web/src/lib/models/theme/themeModel.test.ts`,
  `web/src/lib/models/theme/themeRuntime.browser.test.ts`,
  `web/src/lib/models/map/mapTheme.test.ts`,
  `web/src/lib/app/core/theme.svelte.test.ts`,
  `web/src/lib/app/themes/themes.svelte.test.ts`,
  `web/src/lib/components/app/appearance/AppearanceTab.test.ts`,
  `web/src/lib/components/app/SettingsPage.test.ts`, and
  `web/src/lib/navigation/router.test.ts`; Rust validation of `kind: "hue"` and
  built-in Default options in `crates/planrs-themes/tests/validation.rs` and
  `src/controller/themes_tests.rs`.
- Running-app check: with `PLANRS_THEME_FILE_INDEXES=on`, verify Default Light
  and Dark are unchanged, add `file://<checkout>/themes/index/index.json` in
  Settings → Appearance → Sources, inspect and install Apple Glass, switch
  between Light Glass and Dark Glass, tweak wallpaper/accent/frost/layout
  options, test fork/export/import in Customize, verify zero-FOUC reload and
  zero console errors or Svelte warnings across desktop and mobile viewports.
