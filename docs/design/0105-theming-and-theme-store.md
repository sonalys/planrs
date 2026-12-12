# DR-0105: Declarative theming, cascade-layered surface tokens, and signed Theme Store

Status: accepted (2026-12-12)

## Context

planrs previously offered only two fixed appearance palettes — built-in Light
and built-in Dark — driven by `<meta name="color-scheme">` and four unlayered
`light-dark()` stylesheets (`tokens.css`, `canvas.css`, `map-block.css`, and
`automation-flow/canvas.css`). Users could choose `System`, `Light`, or `Dark`
on their device (`FR-ASSISTIVE-016`), but could not customize the visual style,
switch themes, or install community-authored themes.

Enabling rich, easy-to-customize themes — including translucent material themes
such as Apple Liquid Glass — while keeping built-in Light and Dark unchanged
introduces five architectural requirements:

1. **Preserve built-in Light and Dark verbatim.** Default palettes, contrast
   invariants (`FR-ASSISTIVE-011`, `FR-ASSISTIVE-013`), and zero-FOUC
   `<meta name="color-scheme">` boot (`FR-ASSISTIVE-016`, `FR-SESSION-009`)
   must remain intact.
2. **Decouple surface material layers.** Reusing `--page` across the main
   reading canvas, dialogs, popovers, notices, inputs, and sticky bars prevents
   translucent glass chrome from layering cleanly over an ambient shell
   backdrop.
3. **Prevent XSS, CSS exfiltration, and UI redressing.** Allowing untrusted
   arbitrary CSS selectors or external `url(https://...)` assets in store themes
   would enable attribute-selector data exfiltration, third-party traffic leaks,
   and spoofing of security-critical confirmation or permission dialogs.
4. **Guarantee accessibility and DOM stability.** Installed themes must never
   break `prefers-reduced-transparency`, `prefers-reduced-motion`, or
   `forced-colors`, nor break when internal component class names change.
5. **Mirror planrs's trusted Store model without coupling to Wasmtime.**
   DR-0084 established URL-only store indexes, per-developer ed25519 signing,
   TOFU key pinning, bundled data-URI icons, update checks, and breaking-change
   acknowledgement for WebAssembly plugins. Themes require no server-side Wasm
   runtime or `PLANRS_PLUGINS=on`, so they should always be available while
   reusing the same cryptographic and SSRF-safe store guarantees.

Behavior is specified in [`themes.spec.md`](../../src/controller/themes.spec.md)
(`FR-THEME`, `NFR-THEME`), [`accessibility.spec.md`](../../web/src/lib/components/common/accessibility.spec.md)
(`FR-ASSISTIVE-016`, `FR-ASSISTIVE-022`), [`session.spec.md`](../../web/src/lib/app/core/session.spec.md)
(`FR-SESSION-009`), and [`router.spec.md`](../../web/src/lib/navigation/router.spec.md)
(`FR-NAV-019`).

## Decision

### 1. Orthogonal Theme and Color Mode with CSS Cascade Layers

- **Color mode** (`system | light | dark`) stays orthogonal to **Theme**
  (`default`, workspace-installed themes, or a user's personal custom theme).
- Every theme declares `schemes`: `"both"` (light and dark variants), `"light"`,
  or `"dark"`. Dual-scheme themes track the user's `System / Light / Dark`
  preference; single-scheme themes pin the effective color scheme (`<meta
  name="color-scheme">` and `themeState.effectiveScheme`) to their declared
  scheme while active so native scrollbars, form controls, `MapBlock`
  (`bright`/`fiord`), and `EmojiPicker` stay synchronized.
- `web/src/app.css` declares `@layer tokens, theme;`. The four built-in token
  blocks (`tokens.css`, `canvas.css`, `map-block.css`, and
  `automation-flow/canvas.css`) live inside `@layer tokens`, keeping exact hex
  literals in `tokens.css` and `canvas.css` untouched. Active themes emit
  `:root` custom-property overrides into `@layer theme` via a managed
  `CSSStyleSheet` (`document.adoptedStyleSheets`, with `<style
  id="planrs-theme">` fallback), beating `light-dark()` and `:root:has(...)`
  cleanly with zero `!important`.
- `tokens.css` adds a second tier of **surface, material, layout, elevation,
  focus, scrollbar, and typography tokens** (`--shell-bg`, `--shell-padding`,
  `--shell-gap`, `--shell-pane-radius`, `--sidebar-*`, `--topbar-*`,
  `--main-*`, `--card-*`, `--popover-*`, `--dialog-*`, `--input-*`, `--btn-*`,
  `--pill-*`, `--shadow-{xs,sm,md,lg,island}`, `--scrim`, `--on-text`,
  `--focus-ring-*`, `--scrollbar-*`, `--font-display`, `--radius-{control,card,dialog}`).
  Every new token defaults to the existing Light/Dark flat values so `Default`
  renders identically.
- Every translucent surface token has a paired `--*-bg-opaque` fallback applied
  automatically under `@media (prefers-reduced-transparency: reduce)` alongside
  `backdrop-filter: none`, while `@media (forced-colors: active)` strips custom
  gradients, shadows, and blur effects cleanly.

### 2. Strictly Typed Declarative Theme Package (`planrs:theme@1`)

- A theme artifact is a UTF-8 JSON document (`<= 512 KiB`) conforming to
  `schema: "planrs:theme@1"`, validated by a new pure-Rust server crate
  `crates/planrs-themes` (zero Wasmtime dependency; server-only per DR-0081)
  and mirrored by `web/src/lib/models/theme/`.
- Manifest fields: `schema`, `id`, `name`, `version` (SemVer 2.0.0), `summary`,
  `publisher`, `homepage`, `license`, `public_key` (optional for local/imported
  themes; required base64 ed25519 key for signed store themes), optional bundled
  `icon` (`data:image/*;base64,… <= 32 KiB`, same SVG sanitizer as DR-0084),
  `tags`, `schemes`, `variants` (`light` and/or `dark`), and optional
  declarative `options` (`choice`, `color`, `boolean` controls that
  map declaratively to token overrides per scheme).
- Every token key must belong to the allowlisted `planrs:theme@1` token
  registry and every value is validated by strict CSS value type (`Color`,
  `Paint` [color or safe CSS gradients with zero `url()`], `Length` [bounded],
  `Shadow`, `Backdrop` [bounded `blur()`/`saturate()`/`brightness()`/`contrast()`],
  `FontStack`, or sanitized bundled `data:image/*` wallpaper `<= 64 KiB`).
  Control characters, `;`, `{`, `}`, `/*`, `\`, `@import`, `url(http`, and
  `expression(` are unconditionally rejected.
- `crates/planrs-themes` (and its TypeScript mirror) runs static WCAG 2.1
  contrast checks (alpha-compositing translucent colors over their declared
  opaque/shell base) producing a structured `ContrastReport` surfaced on
  inspection, CLI validation, and in the live Theme Customizer.

### 3. Dedicated Always-On Theme Store and Account-Synced Appearance

- Themes use a dedicated store (`theme_indexes`, `theme_artifacts`,
  `theme_installations`) always enabled independently of `PLANRS_PLUGINS=on`.
  Local `file:` theme indexes require `PLANRS_THEME_FILE_INDEXES=on`.
- Store indexes (`version: 1`, `<= 2 MiB`) follow DR-0084: URL-only `https://`
  (or dev `file:`) fetch via SSRF-safe `GuardedTransport` (`crates/planrs-plugins`,
  backed by `crates/planrs-net`),
  per-theme developer ed25519 artifact signatures, SHA-256 verification, TOFU
  key pinning on installation, bundled data-URI icons, compact `preview`
  swatches for instant store cards without downloading artifacts, parallel
  SemVer update checks, pre-update compatibility/contrast inspection, and
  mandatory breaking-change acknowledgement on upgrade.
- **Workspace Administrators** manage store sources, install/import/upgrade/
  enable/disable/remove workspace themes, and optionally designate one enabled
  theme as the **Workspace default** (`is_workspace_default`).
- **Signed-in members** choose any enabled workspace theme (or `Default`),
  adjust its declarative options, or author/fork/import/export a personal
  custom theme. Their selection, option overrides, and optional personal custom
  theme persist per user in `user_preferences` (`GET/PATCH /api/me/appearance`)
  and mirror locally into `localStorage` so offline mode works and
  `web/index.html` injects the compiled `@layer theme` CSS synchronously before
  first paint (zero FOUC).
- **Public/guest visitors** receive only the enabled Workspace Default theme
  (if any) via `GET /api/themes/catalog`, without exposing private workspace
  theme lists. Explicit sign-out (`FR-SESSION-004`, `FR-SESSION-009`) clears
  workspace/user theme caches while preserving explicit light/dark `color_scheme`
  carry-over.

### 4. Reference Validation Theme (`Apple Glass`)

- `themes/apple-glass/` implements `planrs-examples.apple-glass` (supporting
  both Light and Dark Liquid Glass with configurable wallpaper, accent tint,
  frost intensity, and floating vs edge-to-edge panel geometry), signed and
  indexed in `themes/index/index.json` and `themes/published/index.json` via
  `planrs-theme` CLI and `make themes`.

## Consequences

- **Positive** — Built-in Light and Dark remain byte-for-byte intact; themes
  cannot execute code, leak browser traffic, or spoof dialogs; accessibility
  modes (`prefers-reduced-transparency`, `forced-colors`, `prefers-reduced-motion`)
  and WCAG contrast checks work automatically; declarative options and the Theme
  Studio make customization effortless without writing CSS; Theme Store works
  out of the box even when `PLANRS_PLUGINS=off`.
- **Negative** — Themes cannot target arbitrary DOM selectors or ship arbitrary
  external webfonts; adding new visual surface roles later requires extending
  the typed token registry in `crates/planrs-themes` and `web/src/lib/models/theme/`.
- **Invariants** — Default `tokens.css` and `canvas.css` contrast tests stay
  green (`FR-ASSISTIVE-011`, `FR-ASSISTIVE-013`); every store theme verifies
  SHA-256 + ed25519 signature against its pinned developer key (`FR-THEME-011`,
  `FR-THEME-022`); no theme value contains external URLs or raw CSS injection
  tokens (`FR-THEME-003`, `NFR-THEME-001`); translucent themes degrade to opaque
  surfaces under `prefers-reduced-transparency: reduce` (`FR-ASSISTIVE-022`);
  explicit sign-out clears user/workspace theme caches (`FR-SESSION-009`).
- **Follow-up** — Optional bundled self-hosted `.woff2` font packages (size-capped
  and validated) and developer key rotation certificates.

## Alternatives considered

- **Arbitrary CSS stylesheets in theme packages** — Rejected: enables CSS
  attribute-selector exfiltration, UI redressing of confirmation/permission
  dialogs, third-party URL tracking, broken accessibility modes, and fragile
  coupling to internal DOM classes.
- **Packaging themes as `.wasm` plugins under `PLANRS_PLUGINS`** — Rejected:
  forces a Rust/Wasm toolchain for visual themes, couples styling to server-side
  code execution, and hides theming whenever `PLANRS_PLUGINS=off`.
- **Device-local-only theme selection** — Rejected: loses user theme selection
  and personal custom themes when switching devices; server persistence in
  `user_preferences` paired with a local pre-paint cache provides both
  cross-device sync and offline zero-FOUC rendering.
- **Unifying plugin and theme store indexes into one format** — Deferred:
  keeping `theme_indexes` independent avoids tying theme stores to plugin host
  versions and `PLANRS_PLUGINS=off` while sharing identical UX and cryptographic
  conventions.

## Code anchors

- `crates/planrs-themes/` — `planrs:theme@1` schema, strict token & SVG
  validator, WCAG contrast auditor, store index v1, ed25519 signing/pinning,
  compatibility diffing, and `planrs-theme` CLI.
- `migrations/202612120004_themes.sql`, `src/ports/themes.rs`,
  `src/adapters/{postgres,memory}/themes.rs`, `src/services/themes/`,
  `src/controller/themes.rs` — theme store persistence, SSRF-safe store fetch,
  catalog, and user appearance preferences API.
- `web/src/app.css`, `web/src/styles/tokens.css`, `web/src/styles/` — `@layer
  tokens, theme` cascade layering, decoupled surface/material tokens, and
  reduced-transparency / forced-colors fallbacks.
- `web/index.html`, `web/src/lib/models/theme/`, `web/src/lib/api/themes.ts`,
  `web/src/lib/app/core/theme.svelte.ts`, `web/src/lib/app/themes/themes.svelte.ts`,
  `web/src/lib/components/app/appearance/` — zero-FOUC boot, CSS compiler,
  Theme Gallery, Customizer / Theme Studio, and Admin Theme Store UI.
- `themes/apple-glass/`, `themes/index/`, `themes/published/` — Apple Liquid
  Glass reference theme and signed example store indexes.
