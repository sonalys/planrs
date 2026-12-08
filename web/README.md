# planrs workspace

A Notion-like, one-page Vite + Svelte 5 + TypeScript front end for planrs.

## Stack and layout

- Svelte 5, TypeScript, and Vite.
- TipTap for rich text, TanStack Table for tables, and Yjs for collaboration.
- One multiplexed WebSocket at `/api/ws` for every document subscription.
- A local-first cache in IndexedDB, backed by the unified WASM workspace core
  (`src/wasm`) and a service worker (`public/sw.js`).
- Hash routes (`#/w/<folder>/p/<page-id>/s/<section-id>`) so deep links need no
  server rewrite. The last route is cached in `localStorage`.

## Imports

Use the `@/` alias, which maps to `src/`, for imports that cross directories.
Keep same-directory imports relative:

```ts
import { PageTitle } from '@/lib/components/page/PageTitle.svelte'
import { formatDate } from './format'
```

The alias is configured in `vite.config.ts`, `vitest.config.ts`,
`vitest.browser.config.ts`, and `tsconfig.app.json`.

Pages are ordinary planrs documents with `properties.content_type = "page"`.
The sidebar tree lives in a separate `workspace-index` document; a page stores
only a stable `folder` filter key, not a folder document. Page bodies keep
layout in a `page_sections` map plus a `page_section_order` array, while
user-facing title and custom properties live in the reserved CRDT `properties`
map. Structural metadata (`content_type`, `folder`, `parent`) stays outside the
CRDT and is server-authoritative.

The remote workspace client posts GraphQL to `/api/graphql`. The local adapter
runs the same schema inside the WASM `WorkspaceCore` for supported reads and
relation edits, so feature code does not choose a transport. Operations that
need the server, such as page creation, trash, and history, surface an offline
error. Share relation edits use a last-writer-wins outbox and are replayed when
the socket reconnects.

## Run it

The container image builds the frontend and serves it from the API process, so
the workspace and the `/api` routes share one origin:

```sh
make up-build
```

Open <http://localhost:3000> and create the first administrator from the setup
screen, then choose **Add demo content** on the empty-workspace screen to fill
the workspace with the demo pages.

For frontend development, start the backend with `docker compose up --build` and
then start Vite:

```sh
cd web
bun install
bun run dev
```

Open <http://localhost:5173>. The Vite proxy forwards `/api` to
`127.0.0.1:3000` (override with `PLANRS_API_TARGET`), including the `/api/ws` upgrade, so the session cookie stays on
one origin and no CORS configuration is needed. The backend sets a `Secure`
cookie, which browsers accept on `localhost`.

In production, `public/sw.js` is registered on load and serves navigation
network-first, `/assets/` cache-first, and other same-origin GETs
network-first; `/api/` always goes to the network. After assets have been
fetched once they remain available when the network or local servers are down.
A production build also emits `sw-assets.json` so lazy chunks (including the
rich-text editor) are precached on install. Development unregisters service
workers and clears the shell caches so hot reload is never stale.

### Storybook and browser tests

Storybook covers the menus and editors whose touch behavior differs from a
normal click:

```sh
cd web
bun run storybook       # http://localhost:6006
bun run build:storybook # static site in storybook-static/
bun run test:browser    # real Chromium hit-testing tests
```

The browser tests use `@vitest/browser` with Playwright. They open menus,
assert that every option is rendered, and click options through the browser's
real hit testing so an overlapping backdrop, stale layer, or wrong z-index
fails the test instead of silently sending the click to another element.
Set `CHROMIUM_PATH` to choose a browser binary; otherwise the tests use
`/usr/bin/chromium-browser` or Playwright's bundled Chromium.

## WASM package

The unified package lives in `src/wasm` and contains the CRDT document API, the
access model, and the `WorkspaceCore` storage/GraphQL engine. Rebuild it after
changing Rust code:

```sh
bun run build:wasm
```

It runs `../scripts/session-build.sh wasm`: `cargo build -p planrs-wasm --target
wasm32-unknown-unknown --lib --profile wasm-release` and `wasm-bindgen --target
web --typescript --out-name planrs` on the Cargo target directory Cargo reports,
reusing the shared content-addressed WASM cache across worktrees when inputs
match. The service worker precaches the
binary for offline use. The installed `wasm-bindgen` must match the crate
version in `Cargo.lock` (currently 0.2.130).

The tests do this themselves: the Vitest global setup
(`src/test/global-setup.ts`) runs `bun run build:wasm --if-stale`, which
restores or builds the generated `planrs_bg.wasm` bundle in `src/wasm` only
when it is missing or older than a WASM crate source or manifest, and returns
at once otherwise. `bun run
test`, `test:watch`, and `test:browser` also run `bun install` first when
`node_modules` is missing.

The rich-text format (DR-0068) has one implementation, the Rust crate
`planrs-richtext`, which the package exports as `richText*` and
`src/lib/api/wasm.ts` wraps (`parseRichText`, `serializeRichText`,
`conformRichText`, `isCanonicalV1`, `richTextPlain`, `richTextToPm`,
`richTextFromPm`, `richTextNames`): one call per value, a tree passed as
its JSON text, and what a member hands answered rather than thrown. There
is no TypeScript parser or serializer.
`src/lib/api/richTextFixtures.test.ts` runs every frozen fixture under
`../fixtures/rich-text/v1/` through it and expects the native goldens.

## Checks

```sh
bun run check        # svelte-check + tsc, including unused locals/parameters
bun run lint         # Biome lint
bun run lint:cache   # reject unchecked array reads from local storage
bun run lint:dead    # Knip: unused files, exports, types, and dependencies
bun run test         # jsdom unit and component tests
bun run test:browser # Chromium menu open/select and z-index tests
bun run build
bun run build:storybook
```

`make verify` runs the full check set, the production web build, the browser
interaction tests, and the Storybook build.

## Specifications, design, and tests

Behavior is specified by requirement IDs in co-located `*.spec.md` files; the
web test suite is the acceptance evidence. Start at
[`../docs/specs/README.md`](../docs/specs/README.md) for the requirement
registry and [the share dialog](src/lib/components/auth/ShareDialog.spec.md),
[sidebar](src/lib/components/navigation/Sidebar.spec.md),
[relation transport](src/lib/api/workspaceSocket.spec.md), and
[workspace index ordering](src/lib/models/workspace/indexTree.spec.md) specs. The
repository-wide workflow is in [`../AGENTS.md`](../AGENTS.md).

The test suites cover:

- [Folders and the index tree](src/lib/models/workspace/folders.test.ts),
  [tree parsing](src/lib/models/workspace/indexTree.test.ts), and
  [folder navigation](src/lib/navigation/folderNavigation.test.ts) — folder filters,
  rename/move/nest/delete, orphan handling, selection, and drag rules.
- [Breadcrumb](src/lib/components/navigation/Breadcrumb.test.ts) and
  [browser breadcrumb](src/lib/components/navigation/Breadcrumb.browser.test.ts) — folder pages,
  crumb menus, and collapsed paths.
- [Sidebar menus](src/lib/models/workspace/sidebarMenus.test.ts),
  [row menus](src/lib/components/navigation/SidebarMenuButton.test.ts), and
  [touch sidebar menu](src/lib/components/navigation/SidebarMenu.browser.test.ts) — context-menu
  availability, inline rename, and the mobile drawer.
- [Page title](src/lib/components/page/PageTitle.test.ts) and
  [title helpers](src/lib/models/page/titleHelpers.test.ts) — emoji icons and inline
  renaming.
- [Page contents](src/lib/components/page/PageToc.test.ts) — headings, docking, and focus links.
- [Checklist](src/lib/components/checklist/ChecklistBlock.test.ts) and
  [checklist helpers](src/lib/models/page/checklist.test.ts) — draft rows, entry editing,
  reordering, and view sources.
- [Table](src/lib/components/table/TableBlock.test.ts),
  [table cells](src/lib/table/tableCells.test.ts), and
  [linked tables](src/lib/components/table/ViewTableBlock.test.ts) — row/column identity, cell
  links, navigation, and read-only rendering.
- [Rich text](src/lib/components/editor/RichTextEditor.test.ts),
  [rich-text model](src/lib/editor/richText.test.ts), and
  [section commands](src/lib/models/page/sectionCommands.test.ts) — slash commands, Enters,
  block actions, and collaboration.
- [Properties](src/lib/models/page/properties.test.ts) and
  [property editor](src/lib/components/properties/PropertyValueEditor.test.ts) — typed values,
  references, users, dates, lists, and dictionaries.
- [Awareness](src/lib/collab/awareness.test.ts) and [sockets](src/lib/api/socket.test.ts) —
  presence, cursors, subscriptions, and write gating.
- [Offline storage](src/lib/api/offline.test.ts),
  [offline links](src/lib/api/offlineLinks.test.ts), and
  [workspace client](src/lib/api/workspaceSocket.test.ts) — rotation, page policies,
  linked-document caching, relation outbox, and reconnect replay.
- [Seed pages](src/lib/components/page/seedPages.test.ts) — the demo workspace content.
- [CRDT conflicts](src/lib/api/crdtConflict.test.ts) — concurrent edits through the
  WASM document API.

The server-side relation contract is in
[GraphQL relations](../src/controller/relations.spec.md); product-wide rules
are in [the product spec](../docs/specs/product.spec.md).
