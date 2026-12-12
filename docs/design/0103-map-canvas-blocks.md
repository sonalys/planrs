# DR-0103: Multi-pin canvas-style map blocks (`map` + `map_object` child blocks)

Status: accepted (2026-12-12; amends DR-0060, DR-0099)

## Context

DR-0099 introduced `map` opaque blocks as single-record cards hosting one pin
with a card top bar (`header`), inline location form, and persisted `{ lat, lng,
zoom }` fields in `map:blocks`. In practice, users map multi-stop itineraries,
regional assets, and linked page locations that require:

1. **Multiple pins per map**, each with its own **name**, **icon** (built-in
   vector icon or emoji), **color** (named canvas ink or linked hex color), and
   geographic **coordinates**.
2. **Pin-to-pin links** connecting sibling pins on the same map (lines or
   directed arrows with optional label, color, and solid/dashed/dotted stroke).
3. **Live property linking** on any pin or link property (`coordinates`, `name`,
   `icon`, `color`) to readable properties on the current page or other pages,
   following the Canvas linked-property model (`FR-CANVAS-050`–`056`).
4. **Canvas-like chrome and framing**: no card top bar (keeping the floating
   full-screen expand control, floating toolbar, floating properties/context
   popovers, bottom-left history/fit/zoom stack, bottom-right OSMF attribution,
   and bottom-edge height resize handle).
5. **Content-driven viewport**: the map viewport automatically contains all
   children objects (fitting bounds on load, refitting as linked coordinates
   resolve or on demand via the Fit button) rather than persisting a single
   center/zoom in the document.

Concurrent multi-user edits to pins and links must merge cleanly without
last-writer-wins data loss, matching DR-0060 stage 4 (`canvas` + `canvas_object`)
and requiring zero WebSocket wire-version changes. Workspaces reseed cleanly, so
legacy single-pin `block.map` payloads need no migration or read fallback.

Specs enabled: [`MapBlock.spec.md`](../../web/src/lib/components/map/MapBlock.spec.md)
(`FR-MAP`), [`product.spec.md`](../specs/product.spec.md) (`FR-COLLAB-091`,
`FR-COLLAB-092`), [`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md)
(`FR-SECTION`).

## Decision

1. **CRDT storage layout (amends DR-0060 stage 4 & DR-0099):**
   - **Top-level `map` block:** Stored as `{ id, type: "map" }` in `map:blocks`
     with optional persisted `height` routed exclusively to `map:fields`
     (`FR-COLLAB-091`, mirroring `canvas`'s `height` in `FR-COLLAB-085`; default
     `420` px, clamped `160..1600`, resized via bottom-edge handle without
     recording an undo history step). Legacy `block.map` single-pin payloads are
     left unread (`map: () => undefined` in `APP_BLOCK_READERS`), matching
     DR-0060 stage 4 (`canvas`/`table`).
   - **Child `map_object` blocks (`parent = mapId`):** Every pin and pin-to-pin
     link is stored as a child block of type `map_object` inside the `map` block
     in `map:blocks`, `map:parents`, and `list:display-order`, with
     `all_fields_in_map("map_object") = true` and `record_names("map_object") = &[]`
     (`FR-COLLAB-092`, mirrored identically in `crates/planrs-crdt/src/blocks.rs`,
     `web/src/lib/collab/pageBlocks.ts`, and `web/src/lib/collab/blocksInside.ts`).
     All fields live individually in `map:fields` so concurrent edits to disjoint
     pins or disjoint fields of the same pin merge without conflict, removing a
     `map` block cascades deletion to all child `map_object` blocks via
     `remove_block_trees`, and page duplication clones them via `planDeepClone`
     without creating separate object documents.
   - **Typed `map_object` fields:**
     - `kind`: `{ type: "string", value: "pin" | "link" }`.
     - **Pin (`kind = "pin"`):** `coordinates` (`{ type: "coordinates", value: { lat, lng } }`
       or `{ type: "reference", value: { $ref, property } }`), `name`
       (`{ type: "string", value }` or reference), `icon` (`{ type: "string", value }`
       holding a curated vector icon name or single emoji grapheme, or reference),
       and `color` (`{ type: "string", value }` holding a named canvas ink from
       `CANVAS_INKS` or valid hex `#rrggbb`, or reference).
     - **Link (`kind = "link"`):** `start` and `end` stored as plain sibling
       `map_object` UUID strings (never `{ $ref }`, matching `FR-CANVAS-236` so
       offline prefetching never treats internal links as external documents),
       plus optional `name` (midpoint label, own or reference), `color` (named
       ink or hex, own or reference), `stroke_style` (`"solid" | "dashed" | "dotted"`),
       and `arrow` (`"none" | "end" | "both"`, defaulting to `"end"`).
     - Removing a pin atomically removes every link whose `start` or `end`
       references it in the same page update and history step.

2. **Linked property resolution and write-through:**
   - References pointing to the **current page** (`$ref === routingState.selectedId`)
     resolve immediately from `pagePropertiesState.pageProperties` (working live
     and offline with zero extra socket) and write back through page properties
     when writable.
   - References pointing to **other readable pages** subscribe via
     `tableData.svelte.ts` (`mapDocumentIds()` alongside `canvasDocumentIds()`),
     respecting `FR-ACCESS` redaction and `FR-ACCESS-012` offline availability,
     and write back via `writeProperties` when writable and type-compatible.
   - `unbindDeletedMapLinks()` runs alongside `unbindDeletedCanvasLinks()` in
     `App.svelte` so deleting a referenced page replaces its link with the last
     resolved value.
   - Compatibility: `coordinates` accepts `coordinates` and coordinate-parseable
     `string` properties; `name` accepts any property type; `color` accepts
     `color` and `string` properties (resolving both named inks and `#rrggbb`
     hex values); `icon` accepts `string` properties (resolving curated icon
     names or emoji).

3. **Canvas-style UI without card top bar:**
   - Remove `<header class="map-card-header">` and inline top form completely;
     keep the full-screen expand/collapse button in the top-right corner
     (showing `PresenceAvatars` beside it when expanded).
   - Provide a floating top-center `MapToolbar` for writers (`Select` `V`/`1`,
     `Pin` `P`/`2`, `Link` `L`/`3`, divider, `Add pin from page` `4`) using
     `role="toolbar"` with `focusgroup="toolbar wrap"` and a roving-tabindex
     fallback, plus collapsible next-pin/next-link style panels (`FR-CANVAS-208`).
   - Render custom MapLibre markers for pins using high-contrast icon fills
     (`contrast-color()` with CIE XYZ D65 relative-color and static `#ffffff`
     fallbacks) and a projected SVG overlay (`MapLinkLayer`) synced to MapLibre
     `move`/`zoom`/`resize`/`render` and live marker drags for pin-to-pin links
     so links inherit CSS ink tokens across light/dark schemes with zero
     `setStyle` flicker.
   - Render floating `MapPropertyPopover` (pin/link inspector, inline property
     link/unlink controls, icon grid + lazy `EmojiPicker`, `CANVAS_INKS` swatch
     palette, coordinates/URL editor, Copy coordinates, Open in OpenStreetMap,
     and right-click context menu) and `MapLinkPanel` (reusing `PopupForm`,
     `SearchPicker`, `FieldDropdown`).
   - Stack `HistoryControls` (Undo/Redo, hidden when empty per `FR-CANVAS-243`),
     edge-to-edge **Fit all pins** (`locate`), and shared percentage
     `ZoomControl` in the bottom-left corner, keeping OSMF-compliant collapsible
     attribution (`FR-MAP-023`) in the bottom-right corner.
   - Adopt two-level keyboard entry matching `CanvasBlock` (DR-0086): outer
     block focus (`ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight` navigate page
     blocks) vs entered state (`Enter`/click enters, arrows pan the map,
     `Escape` unwinds popovers → active link draw → tool → selection → full
     screen → outer focus).

4. **Content-driven viewport:**
   - Do not persist camera center or zoom in the page document.
   - Compute bounds dynamically from all resolved child pins (`mapBoundsForPins`):
     0 pins → world overview (`[0, 20]`, zoom `2`), 1 pin (or coincident pins) →
     center on pin at zoom `13` (`100%`), 2+ spread pins → `fitBounds` with
     control-clearing padding and `maxZoom: 15`.
   - Auto-fit on mount, as linked coordinates resolve while the user has not
     manually panned/zoomed, when pins are added from a page or edited via
     coordinate text, and on demand via the **Fit all pins** control.

5. **Offline & WebGL fallback:**
   - Never import `maplibre-gl` or request tiles while `networkOnline === false`.
   - Render a clean top-bar-free fallback surface showing the offline/WebGL
     status banner alongside a structured list of pins (icon, color, name,
     coordinates or linked source badge, Copy coordinates, Open in OSM, and
     writer add/edit/delete controls) and pin links.

## Consequences

- **Positive** — Multi-pin maps with links and live page-property bindings
  merge concurrently across offline and online peers with zero wire-version
  bump, zero per-pin documents, single-step page undo/redo, and unified Canvas
  interaction and visual polish.
- **Negative** — Legacy single-pin `block.map` configs are ignored (workspaces
  reseed); projected SVG link rendering requires syncing on MapLibre camera
  events (`move`/`zoom`/`resize`/`render`).
- **Invariants** —
  - `crates/planrs-crdt/src/blocks.rs`, `web/src/lib/collab/pageBlocks.ts`,
    `web/src/lib/collab/blocksInside.ts`, and
    `web/src/lib/models/page/blockFields.ts` must agree on `map` height routing
    (`FR-COLLAB-091`) and `all_fields_in_map("map_object")` (`FR-COLLAB-092`).
  - `map_object` links always store `start`/`end` as plain sibling UUID strings
    (never `{ $ref }`).
  - `MapBlock` issues zero external network requests and never imports
    `maplibre-gl` while `networkOnline === false`.
  - Frontend architecture boundaries (`web/src/lib/architecture.test.ts`,
    DR-0083) remain strictly satisfied: `lib/models/map/*` is pure,
    `lib/app/map/*` owns CRDT mutations and state, `components/app/PageMap.svelte`
    wires store state, and `components/map/*` stays store-free.
- **Follow-up** — Optional future enhancements: live `view` blocks of maps
  (`VIEWABLE = true`), collaborative map cursors/selections via awareness, and
  route-distance calculation or clustering for very large pin counts.

## Alternatives considered

- **Storing pins and links inside a JSON array on `block.map`** — Rejected
  because `map:blocks` is last-writer-wins per block id; two concurrent writers
  adding or editing pins would overwrite each other's changes.
- **MapLibre GeoJSON line layers instead of a projected SVG overlay for pin
  links** — Rejected because WebGL paint layers cannot read CSS custom
  properties (`--ink-*-stroke`, `--accent`, `forced-colors`), reset on every
  `setStyle()` light/dark switch, and cannot render cleanly in jsdom tests
  without WebGL.
- **Keeping the card top bar for map metadata** — Rejected per user request to
  match `CanvasBlock`'s edge-to-edge surface while keeping the floating expand
  control.

## Code anchors

- `crates/planrs-crdt/src/blocks.rs` — `map` optional `height` routing and
  `all_fields_in_map("map_object")`.
- `crates/planrs-crdt/src/tests/blocks.rs` — `FR-COLLAB-091` and
  `FR-COLLAB-092` concurrent merge, retype, and cascade-delete tests.
- `web/src/lib/collab/{pageBlocks,blocksInside}.ts` — Yjs mirror of `map`
  height and `map_object` field routing.
- `web/src/lib/models/map/{mapTypes,mapValues,mapGeometry,map}.ts` — pure pin/link
  domain model, icon catalog, color/ink resolution, linked-property helpers,
  bounds fitting, and coordinate/URL parsing.
- `web/src/lib/app/map/{map.svelte,mapLinks.svelte,mapViewport}.ts` — CRDT
  CRUD, atomic undo/redo, linked property writes, deleted-link unbinding, and
  clipboard snapshots.
- `web/src/lib/components/app/PageMap.svelte` — store-bound page map wrapper.
- `web/src/lib/components/map/{MapBlock,MapToolbar,MapLinkLayer,MapPropertyPopover,MapLinkPanel}.svelte`
  and `MapBlock.spec.md` — canvas-style map UI and specification.
- `web/src/styles/map-block.css` — map canvas surface, markers, links, toolbar,
  popovers, and fallback styling.
