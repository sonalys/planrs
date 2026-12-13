# DR-0107: Map Display Configuration Knobs

Status: accepted (2026-12-12; amends DR-0104)

## Context

Canvas-style `map` blocks (DR-0104) hardcoded OpenFreeMap `bright` (light) and
`fiord` (dark) vector styles, locked flat 2D Mercator projection (`maxPitch: 0`,
rotation disabled), and unconditionally hid `fill-extrusion` layers. Users
authoring site surveys, outdoor routes, global overviews, or dense pin boards
need satellite imagery, cleaner or topographic basemaps, globe projection, 3D
tilt/buildings/terrain, label visibility toggles, and a scale bar without
requiring API keys or sacrificing planrs's zero-network offline guarantee
(`FR-MAP-011`) or OSMF/provider attribution compliance (`FR-MAP-023`).

Enables `FR-COLLAB-091` (amended) in [`product.spec.md`](../specs/product.spec.md)
and `FR-MAP-041`–`046` in
[`MapBlock.spec.md`](../../web/src/lib/components/map/MapBlock.spec.md).

## Decision

1. **Routed CRDT `map:fields` display configuration (zero wire-version change):**
   Extend the optional routed fields of a `map` block stored exclusively in
   `map:fields` (alongside `height`, `FR-COLLAB-091`) with nine flat plain
   fields in both Rust (`crates/planrs-crdt/src/blocks.rs`) and TypeScript
   (`blockFields.ts`, `pageBlocks.ts`, `blocksInside.ts`, `pageClipboard.ts`):
   - `basemap`: `'standard' | 'minimal' | 'detailed' | 'satellite' | 'topo'`
     (default `'standard'`, omitted when default).
   - `mapTheme`: `'auto' | 'light' | 'dark'` (default `'auto'`, applies to
     all three theme-adaptive vector basemaps: `standard`, `minimal`, and
     `detailed`, with `detailed` mapping to `liberty` in light mode and
     `fiord` in dark mode).
   - `projection`: `'mercator' | 'globe'` (default `'mercator'`).
   - `labels`: `boolean` (default `true`; toggles `symbol` layers on vector
     basemaps and Esri reference labels on `satellite`).
   - `buildings3d`: `boolean` (default `false`; shows/injects `fill-extrusion`
     buildings on vector styles).
   - `terrain`: `boolean` (default `false`; attaches keyless AWS Open Data
     Terrarium `raster-dem` for `hillshade` relief and 3D terrain elevation).
   - `tilt3d`: `boolean` (default `false`; unlocks `maxPitch: 60`, drag/touch
     pitch and rotation, and shows a Reset North compass button when tilted or
     rotated).
   - `pinLabels`: `boolean` (default `true`; toggles `.map-pin-label` tags).
   - `scale`: `'none' | 'metric' | 'imperial'` (default `'none'`; mounts
     MapLibre `ScaleControl`).
   Missing or invalid stored values fall back tolerantly to defaults (DR-0067),
   keeping existing map blocks pixel-identical to DR-0104. Retyping a `map`
   block to another block type drops these map-only fields in the same write
   (preserving `height` only when retyping between `map` and `canvas`).
2. **Keyless, direct-HTTPS tile and DEM providers with built-in attribution:**
   - Vector basemaps: OpenFreeMap (`bright`, `fiord`, `positron`, `dark`,
     `liberty` under `https://tiles.openfreemap.org/styles/{name}`).
   - Satellite imagery: Esri World Imagery raster tiles
     (`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`,
     `maxzoom: 19`) paired with optional Esri `Reference/World_Boundaries_and_Places`
     overlay when `labels` is true (providing Satellite ↔ Hybrid seamlessly).
   - Topographic basemap: OpenTopoMap raster tiles
     (`https://tile.opentopomap.org/{z}/{x}/{y}.png`, `maxzoom: 17`).
   - Elevation DEM: AWS Open Data Terrarium tiles
     (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{y}/{x}.png`,
     `encoding: 'terrarium'`, `maxzoom: 15`).
   Every raster/DEM source declares accurate provider attribution HTML surfaced
   automatically by MapLibre's collapsible `AttributionControl` (`FR-MAP-023`).
3. **Writer CRDT persistence vs. reader ephemeral view controls:**
   A **Layers** button (`M` shortcut when entered, leaving `L` / `3` for
   **Link pins**) sits beside **Fit** inside the bottom-left controls island
   (keeping the top-right Expand control clean) and opens
   `MapDisplayPopover.svelte` (built on `FloatingMenu.svelte`, DR-0106) for both
   writers and readers. Writers persist changes immediately to `map:fields`
   (propagating across collaborators, clipboard copy/paste, and page
   duplication without polluting undo history, matching `setMapHeight`); readers
   adjust ephemeral local component state with a **Reset to map default** action
   and never mutate CRDT state (`FR-MAP-010`).
4. **Globe projection link occlusion:**
   In `globe` projection, `MapLinkLayer.svelte` hides or fades links whose
   endpoints are on the occluded far hemisphere (or marked covered by MapLibre)
   so projected SVG lines never cut across the globe from back-side pins.

## Consequences

- **Positive** — Rich satellite, hybrid, minimal, detailed, topographic, globe,
  3D building, 3D terrain, tilt/rotate, label, and scale configuration out of the
  box with zero API keys, zero server proxy, zero wire-version bump, and
  conflict-free concurrent CRDT merges per field.
- **Negative** — Esri World Imagery and OpenTopoMap are public third-party tile
  hosts subject to their respective fair-use policies; users who need strict
  offline or private tile hosting remain outside current scope.
- **Invariants** — `FR-MAP-011` (zero MapLibre/tile/DEM network requests while
  offline), `FR-MAP-010` (readers never write CRDT), `FR-MAP-023` (accurate
  provider attribution always reachable), `FR-COLLAB-091` (Rust + TS routed
  field parity), and DR-0067 (tolerant reading).
- **Follow-up** — If self-hosted or API-keyed custom tile styles are later added,
  they can extend `basemap` or add a workspace-level map provider setting.

## Alternatives considered

- **Storing a single JSON blob `display` field in `map:fields`** — Concurrent
  edits to two different knobs (e.g., one user switching to Satellite while
  another enables Scale bar) would overwrite each other instead of merging
  cleanly per field.
- **Device-local `localStorage` only** — Would prevent page authors from
  sharing a satellite or topographic map configuration with collaborators and
  public readers.

## Code anchors

- `crates/planrs-crdt/src/blocks.rs` — Rust routed `map` field list, reading,
  and retype cleanup (`FR-COLLAB-091`).
- `web/src/lib/models/map/mapDisplay.ts` — display config defaults, tolerant
  normalization, style specification builders, and globe hemisphere occlusion.
- `web/src/lib/collab/pageBlocks.ts`, `web/src/lib/collab/blocksInside.ts`,
  `web/src/lib/models/page/blockFields.ts`, `web/src/lib/editor/pageClipboard.ts`
  — TypeScript CRDT field routing and clipboard parity.
- `web/src/lib/components/map/MapDisplayPopover.svelte`, `MapBlock.svelte`,
  `MapLinkLayer.svelte` — UI controls and live MapLibre integration.
- `crates/planrs-crdt/src/tests/blocks.rs`, `web/src/lib/models/map/map.test.ts`,
  `web/src/lib/components/map/MapBlock.test.ts`,
  `web/src/lib/components/map/MapBlock.browser.test.ts` — verification suites.
