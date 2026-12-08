# DR-0083: Frontend domain subdirectories, storage leaf, and enforced DR-0028 boundaries

Status: accepted (2026-12-08)

Amends [DR-0028](0028-app-composition.md) (frontend module layout, strict
component/layer boundaries, `app/core/` lifecycle decoupling, and automated
enforcement).

## Context

Under DR-0028, `web/src/App.svelte` was decomposed into flat directories under
`web/src/lib/app/`, `web/src/lib/models/`, and `web/src/lib/components/`. As
features expanded (canvas blocks, views, automations, plugins, offline image
uploads, link previews, and theme controls), the flat layout developed five
structural problems:

1. **Flat 50+ file directories.** `web/src/lib/app/` and `web/src/lib/models/`
   held dozens of unrelated domain modules at the top level, while
   `web/src/lib/components/page/` accumulated checklist, media, properties, and
   workspace components alongside page flow sections.
2. **DR-0028 Option A boundary drift.** Store-bound components (canvas embeds,
   automations, plugins, settings, context menu, notice stack, view previews)
   lived outside `web/src/lib/components/app/`, while shared leaf components
   (`Sidebar.svelte`, `RichTextEditor.svelte`, `ImageBlock.svelte`,
   `LinkPreviewCard.svelte`, `PageSections.svelte`) and pure helpers
   (`lib/editor/clipboardCommands.ts`) imported app stores or API modules
   directly. Conversely, two `lib/app/` modules (`boot.ts`,
   `tableColumns.svelte.ts`) imported directly from `lib/components/`.
3. **Mixed leaf and WASM/API concerns.** `web/src/lib/utils/` imported from
   `lib/models/`, `lib/models/` imported WASM/CRDT helpers (`deepClone`,
   `documentAccess`, `demoWorkspace`), and `localStorage` JSON persistence lived
   inside `lib/api/offline.ts` (pulling IndexedDB/API modules into pure UI and
   table width helpers).
4. **Monolithic `lib/app/` cycle and detached effect.** Nine foundational
   modules (`access`, `auth`, `connection`, `dialogs`, `documents`, `offline`,
   `routing`, `session`, `sso`) imported downward into feature domains
   (`workspace/`, `page/`, `automations/`), locking ~50 `lib/app/` modules into
   one strongly connected component. Separately, `pageDocument.svelte.ts`
   registered a detached `$effect.root(() => $effect(...))` inside
   `refreshSnapshot()`, breaking DR-0028's rule that effects belong solely in
   `App.svelte` and components.
5. **Unenforced boundaries.** DR-0028's invariants were documented in prose
   only, allowing regressions in component imports, layer directions, and
   relative/alias import conventions (`AGENTS.md`).

## Decision

### 1. Domain subdirectories and uniform component taxonomy

- **`web/src/lib/app/`** is organized into domain subdirectories:
  `core/` (access, appUpdate, auth, connection, dialogs, documents,
  emojiDrawer, layout, lifecycle, notices, offline, routing, session, sso,
  syncProgress, theme), `workspace/`, `page/`, `canvas/`, `automations/`, and
  `plugins/`, with `boot.ts` and `moduleLoad.test.ts` (using recursive
  `import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])`) at root.
- **`web/src/lib/models/`** keeps only leaf primitives (`ids.ts`, `types.ts`,
  `documentShapes.ts`) at root and groups domain models under `automations/`,
  `canvas/`, `page/`, and `workspace/`.
- **`web/src/lib/storage/`** (`jsonCache.ts`) is a pure persistence leaf split
  out of `lib/api/offline.ts` for `localStorage` JSON helpers and preference
  types (`ThemePreference`, `ResolvedTheme`, offline limit options).
- **Pure `lib/models/` and `lib/utils/`.** WASM/CRDT and app-orchestration code
  lives outside `lib/models/` (`lib/collab/deepClone.ts`,
  `lib/api/documentAccess.ts`, `lib/app/workspace/demoWorkspace.ts`), and
  domain formatting (`activityName`) lives in `lib/models/workspace/users.ts`
  so `lib/utils/` and `lib/storage/` remain true leaves.
- **Uniform component placement.** Form components live under
  `web/src/lib/components/forms/`; `web/src/lib/navigation/` holds only
  routing, keyboard panels, and focus navigation; and page components are
  grouped into `components/checklist/`, `components/media/`,
  `components/properties/`, `components/workspace/`, and `components/page/`.

### 2. Strict DR-0028 Option A boundary (`components/app/`)

- Store-bound views and embeds live exclusively under
  `web/src/lib/components/app/` (including `components/app/automations/`,
  `components/app/canvas/`, `components/app/plugins/`, `components/app/view/`,
  `AppContextMenu.svelte`, `NoticeStack.svelte`, and `SettingsPage.svelte`).
- All other `web/src/lib/components/*` components receive state and callbacks
  via props and never import `@/lib/app/` or `@/lib/components/app/`:
  - `Sidebar.svelte` receives `resolvedTheme` and `onToggleTheme` from
    `AppSidebar.svelte`.
  - `RichTextEditor.svelte` (and `ChecklistBlock.svelte` /
    `PageSections.svelte`) receives `onError` from `PageBody.svelte` /
    `CanvasChecklistEmbed.svelte`.
  - `ImageBlock.svelte`, `LinkPreviewCard.svelte`, `LinkBlock.svelte`, and
    `PageSections.svelte` receive `networkOnline`, `blobUrl`,
    `readQueuedImage`, `queuedImageStatus`, and `watchBlobQueue` via props from
    `PageBody.svelte`, `CanvasImageEmbed.svelte`, and `CanvasLinkEmbed.svelte`
    (with pure defaults in `lib/models/page/image.ts` for standalone tests).
- Pure library layers (`utils`, `storage`, `models`, `api`, `collab`, `drag`,
  `editor`, `navigation`, `table`) never import `@/lib/app/` or
  `@/lib/components/`:
  - `lib/editor/clipboardCommands.ts` exposes `setClipboardWarningHandler()`
    registered in `lib/app/boot.ts` instead of importing `core/notices.svelte`.
  - The sole documented allowlist is `lib/editor/virtualSections.ts` importing
    `PageSectionHost.svelte` and `pageSectionHostContext.ts` to mount Svelte
    widget hosts inside ProseMirror NodeViews.
- `lib/app/**` never imports `@/lib/components/**`: `ColumnMenuAction` lives in
  `lib/table/tableEditors.ts`, and `prefetchEmojiPicker()` lives in
  `lib/components/app/lazyRoutes.ts` (passed to `installPageLifecycle()` by
  `App.svelte`).

### 3. `lib/app/core/` lifecycle decoupling and effect invariant

- **`web/src/lib/app/core/lifecycle.ts`** defines a pure-type hook registry
  (`CoreLifecycleHooks`, `coreLifecycle`, `registerCoreLifecycle()`) with safe
  no-op defaults and zero imports from `lib/app/**`.
- **`web/src/lib/app/boot.ts`** wires all downward hooks once in
  `registerAppLifecycle()` (called synchronously from `installPageLifecycle()`
  in `App.svelte` before initial render/effects and idempotently in
  `startApp()`). Every `lib/app/core/**` module has zero imports from
  `lib/app/{workspace,page,canvas,automations,plugins}/**`, breaking the
  monolithic ~50-module SCC into a self-contained 8-module `core/` cluster
  cleanly below the feature domains.
- **No `$effect` in `lib/app/**`.** `watchOpenPageRow` is a plain exported
  function in `web/src/lib/app/page/pageDocument.svelte.ts` registered via
  `$effect(watchOpenPageRow)` in `web/src/App.svelte`, restoring DR-0028's
  invariant without detached `$effect.root()` calls.

### 4. Automated boundary gate (`web/src/lib/architecture.test.ts`)

`web/src/lib/architecture.test.ts` runs on every `bun run test` /
`make check-web`, statically scanning all production `web/src/**/*.{ts,svelte}`
files (excluding `*.test.ts`, `*.browser.test.ts`, `*.stories.ts`, `*.d.ts`,
`wasm/`, `test/`, and `stories/`) and asserting all eight invariants:

1. Non-app components (`components/*` excl. `components/app/**`) have 0 imports
   from `@/lib/app/` or `@/lib/components/app/`.
2. Pure `lib/{utils,storage,models,api,collab,drag,editor,navigation,table}/**`
   layers have 0 imports from `@/lib/app/` or `@/lib/components/` (save the
   documented `virtualSections.ts` allowlist).
3. `lib/{utils,storage}/**` has 0 imports from `@/lib/models/`, `@/lib/api/`,
   or higher layers.
4. `lib/models/**` has 0 imports from `@/lib/api/` or `@/wasm/`.
5. `lib/app/core/**` has 0 imports from
   `lib/app/{workspace,page,canvas,automations,plugins}/**`.
6. `lib/app/**` has 0 `$effect(` / `$effect.root(` / `$effect.pre(` calls.
7. Production files have 0 cross-directory relative imports (`../`, `./sub/`)
   and 0 same-directory `@/` alias imports (`AGENTS.md`).
8. `lib/app/**` has 0 imports from `@/lib/components/**`.

## Consequences

- **Positive** — Leaf components and pure layers can be tested, reused, and
  split independently without pulling in app singletons; `lib/app/core/**` is
  completely acyclic with respect to feature domains; architectural drift fails
  fast in unit tests (~10 ms).
- **Positive** — Disjoint domain directories unlock parallel refactoring of
  oversized modules (`RichTextEditor`, `CanvasBlock`, `PageSections`,
  `lib/api/`, `automations/`, `checklist/`, `media/`, `settings/`, `Sidebar`)
  without cross-directory conflicts.
- **Negative** — Unit tests that exercise a `core/` ↔ feature-domain handoff
  without mounting `App.svelte` or calling `startApp()` must register the
  relevant hook via `registerCoreLifecycle(...)` in test setup.
- **Invariants** — All eight assertions in `web/src/lib/architecture.test.ts`
  and all module-load entry points in `web/src/lib/app/moduleLoad.test.ts` must
  pass on every frontend change.
- **Follow-up** — Decompose oversized files within each domain directory into
  focused submodules while keeping `architecture.test.ts` green.

## Alternatives considered

- **Pass every store as props from `App.svelte` (abandon DR-0028 Option A)** —
  rejected: would require threading hundreds of props through intermediate view
  shells without improving isolation over confining store-bound shells to
  `components/app/`.
- **Self-register hooks on module import across feature domains** — rejected:
  scatters lifecycle wiring across a dozen modules, makes registration order
  depend on incidental import graphs, and still fails when isolated core tests
  do not import the feature module. Centralizing registration in
  `boot.ts::registerAppLifecycle()` keeps all wiring visible in one place.
- **Rely on ESLint / external dependency-cruiser tooling** — rejected: adds an
  extra dependency and build lane when a 250-line Vitest file runs in ~10 ms
  inside the existing `make check-web` / `bun run test` gate.

## Code anchors

- `web/src/lib/architecture.test.ts` — automated static gate enforcing all 8
  invariants across production `web/src/**/*.{ts,svelte}`.
- `web/src/lib/app/core/lifecycle.ts` — pure-type hook registry decoupling
  `lib/app/core/**` from feature domains.
- `web/src/lib/app/boot.ts` — `registerAppLifecycle()`, `installPageLifecycle()`,
  and `setClipboardWarningHandler(showWarning)`.
- `web/src/App.svelte` — registers `$effect(watchOpenPageRow)` and
  `installPageLifecycle(prefetchEmojiPicker)`.
- `web/src/lib/components/app/` — exclusive home of store-bound view shells and
  embeds (`AppSidebar`, `PageBody`, `CanvasImageEmbed`, `CanvasLinkEmbed`,
  `lazyRoutes.ts`, etc.).
- `web/src/lib/storage/jsonCache.ts` — `localStorage` JSON leaf.
- `web/src/lib/app/moduleLoad.test.ts` — verifies every `lib/app/**/*.ts`
  module loads safely as an entry point.
