# DR-0108: Built-in Default Theme Customization Options

Status: accepted (2026-12-12; amends DR-0105)

## Context

DR-0105 added declarative `options` to `planrs:theme@1` themes (demonstrated by
Apple Glass's `wallpaper`, `accent`, `frost`, and `layout` controls in Settings
→ Appearance), and already reserved the `"default"` bucket key in
`user_preferences.theme_options`. However, the built-in `Default` theme had
`manifest: null`, so selecting `Default` hid the inline options card in Settings
→ Appearance and Customize, ignored `theme_options["default"]` at runtime, and
skipped server option validation for `ThemeSelection::Default`.

Users who prefer the crisp built-in Default aesthetic still want first-class
customization controls — accent tint presets, continuous theme color hue
tuning, surface tinting, corner roundness, and docked vs. floating geometry —
just like Apple Glass, without forking a full personal JSON theme. Enables
`FR-THEME-035` in [`themes.spec.md`](../../src/controller/themes.spec.md).

## Decision

1. **Add declarative `ThemeOptionKind::Hue` (`kind: "hue"`) to `planrs:theme@1`:**
   - Stored as a string option value — either a declared preset choice value
     (e.g. `"blue"`, `"indigo"`, `"rose"`, `"slate"`) or an explicit hue angle
     `"hue:<0..360>"` (integer degrees `0..=360`) — preserving full wire and
     storage compatibility with `validate_theme_options_shape` (string/bool
     values only, zero DB migration).
   - Validated identically in Rust (`crates/planrs-themes/src/manifest.rs`) and
     TypeScript (`web/src/lib/models/theme/schema.ts`).
   - Compiled in `web/src/lib/models/theme/compiler.ts`: named presets apply
     their declared light/dark tokens; `"hue:<deg>"` computes WCAG 2.1 AA
     (`>= 4.5:1`) verified Light and Dark `--accent`, `--on-accent`,
     `--accent-soft`, `--btn-primary-bg`, `--btn-primary-border`,
     `--focus-ring-color`, and `--canvas-chip` colors in HSL/sRGB space checked
     against the most restrictive page/surface/background colors (`#f5f5f2` in
     light, `#2b2b29` in dark) so every hue from `0°` to `360°` maintains
     accessible text and button contrast in both schemes.
   - Rendered in `ThemeOptionsForm.svelte` as quick-pick swatch pills paired
     with a continuous `0°–360°` spectrum hue range slider and live degree/color
     indicator.
2. **Give built-in `Default` a canonical manifest with four options:**
   Defined identically in `crates/planrs-themes/src/default_theme.rs` and
   `web/src/lib/models/theme/builtins.ts`:
   - `accent` (`kind: "hue"`, default `"blue"`): curated WCAG-verified presets
     (`Blue`, `Indigo`, `Violet`, `Rose`, `Amber`, `Emerald`, `Teal`, `Slate`)
     plus continuous `0°–360°` theme hue tuning.
   - `surface_tint` (`kind: "choice"`, default `"neutral"`): `Neutral` (untouched
     default), `Subtle` and `Rich` (accent-harmonized shell/sidebar/card/border
     tints using `color-mix(in oklab, var(--accent) …, …)` — strictly `in oklab`
     per `modern-web-guidance` `color` guidance to avoid Chromium's `in oklch`
     neutral hue bug), `Warm` (warm paper / espresso), and `Cool` (crisp slate).
   - `corners` (`kind: "choice"`, default `"default"`): `Sharp`, `Balanced`,
     `Rounded`.
   - `layout` (`kind: "choice"`, default `"docked"`): `Docked`, `Floating panes`.
3. **Preserve `FR-THEME-001` verbatim when uncustomized; zero-FOUC when customized:**
   - When all `theme_options["default"]` values equal their defaults (or are
     absent), `applyActiveTheme()` emits `''` (zero `@layer theme` rules) and
     clears `planrs:theme-boot`, preserving built-in Light and Dark CSS tokens
     and native scrollbars byte-for-byte.
   - When any Default option is customized, `applyActiveTheme()` compiles only
     the active option override tokens into `@layer theme` and writes
     `planrs:theme-boot` so reloads paint immediately without flash.
   - Server `PATCH /api/me/appearance` (`src/services/themes.rs`) evaluates
     `active_manifest = Some(default_theme_manifest())` directly for
     `ThemeSelection::Default`, enforcing `FR-THEME-021` `422` validation and
     stale-key pruning on `theme_options["default"]`.
   - Forking Default in Theme Studio (`createStarterCustomTheme`) starts from
     the user's active Default option overrides so customizations carry into a
     personal theme seamlessly.

## Consequences

- **Positive** — Default theme users get instant inline customization (accent
  tints, continuous 360° hue tuning, accent-linked or warm/cool surface tints,
  corners, and floating geometry) synced across devices with zero-FOUC boot and
  strict WCAG contrast enforcement.
- **Negative** — Default theme option keys and choice values are mirrored
  between `crates/planrs-themes/src/default_theme.rs` and
  `web/src/lib/models/theme/builtins.ts`; parity tests ensure they stay in sync.
- **Invariants** — `FR-THEME-001` (uncustomized Default emits zero `@layer theme`
  overrides), `FR-THEME-021` (422 validation of `theme_options["default"]`),
  `FR-THEME-022` (live update + zero-FOUC boot cache + sign-out clearing),
  `FR-THEME-035`, and `FR-ASSISTIVE-022` (forced-colors/reduced-transparency).
- **Follow-up** — Third-party `planrs:theme@1` themes can opt into `kind: "hue"`
  options using the same schema and form renderer.

## Alternatives considered

- **Using `kind: "color"` (`<ColorField>`) for Default accent** — A single
  static hex color cannot simultaneously meet `>= 4.5:1` WCAG contrast on both
  light `#ffffff` and dark `#252525` backgrounds; scheme-adaptive hue generation
  guarantees accessible contrast in both Light and Dark modes automatically.
- **Only offering static `choice` swatches without a hue slider** — Would not
  let users dial arbitrary theme hues smoothly across the spectrum.

## Code anchors

- `crates/planrs-themes/src/default_theme.rs`, `crates/planrs-themes/src/manifest.rs`
  — Rust `ThemeOptionKind::Hue` validation and canonical Default manifest.
- `src/services/themes.rs` — server validation of `theme_options["default"]`.
- `web/src/lib/models/theme/builtins.ts`, `schema.ts`, `compiler.ts` — TS
  Default manifest, WCAG-adaptive hue compilation, and option-only Default CSS.
- `web/src/lib/app/core/theme.svelte.ts`,
  `web/src/lib/components/app/appearance/{AppearanceTab,ThemeCustomizerView,ThemeOptionsForm}.svelte`
  — runtime application, zero-FOUC caching, and Appearance UI.
- `crates/planrs-themes/tests/validation.rs`, `src/controller/themes_tests.rs`,
  `web/src/lib/models/theme/themeModel.test.ts`,
  `web/src/lib/models/theme/themeRuntime.browser.test.ts`,
  `web/src/lib/app/core/theme.svelte.test.ts`,
  `web/src/lib/components/app/appearance/AppearanceTab.test.ts` — verification.
