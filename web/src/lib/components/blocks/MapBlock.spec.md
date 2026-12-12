# Map Block Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: interactive vector map cards (`map` opaque blocks) in pages — lazy online
rendering via MapLibre GL JS and OpenFreeMap styles, license-compliant
collapsible attribution (`FR-MAP-023`), shared canvas-matched percentage
`ZoomControl`, edge-to-edge recenter island, and full-screen expand/collapse
controls (`FR-MAP-017`, `FR-MAP-021`, `FR-MAP-022`), canvas-matched selected
active frame (`FR-MAP-018`), `Ctrl`/`Meta`+wheel zooming without browser page
zoom (`FR-MAP-019`), viewport-preserving zoom without unintended pin
re-centering (`FR-MAP-020`), pin placement and zoom persistence for writers,
inline location editing from coordinates or map URLs, live linked location
references to page `coordinates` properties showing only the reference in place
of coordinates (`FR-MAP-013`–`016`, `FR-MAP-024`), read-only view for readers,
offline and WebGL-unavailable static coordinate card fallbacks with zero
network requests when offline, reactive light/dark vector style switching,
token-themed controls, and stacking isolation.

Implemented by: `MapBlock.svelte` (the map card, inline location editor,
linked-property source selector, coordinate copy control, shared percentage
`ZoomControl`, edge-to-edge recenter island, full-screen expand/collapse
controls, lazy MapLibre GL lifecycle, OSMF-compliant collapsible attribution
controller, reactive theme switching, and offline/WebGL fallback),
`common/ZoomControl.svelte` (shared canvas/map zoom island),
`models/page/map.ts` (`MapBlockConfig`, `MapLocationReference`,
`DEFAULT_MAP_CONFIG`, `MAP_ZOOM_SCALES`, `mapZoomToScale`, tolerant
`parseMapConfig`, `parseLocationInput`, `formatCoordinates`,
`formatDecimalCoordinates`, and `osmExternalUrl`),
`app/page/richBlocks.ts` (`setMapBlockConfig`), `app/page/references.svelte.ts`
(live reference tracking for linked map blocks), `editor/pageClipboard.ts`
(clipboard preservation of `ref`), `styles/shell.css` (shared `.icon-button`
chrome), `styles/editor.css` (`:where(.rich-text-content) a` prose link
defaults), and `styles/map-block.css` (`.map-card`, `.map-card.expanded`,
`.map-card-offline`, responsive `@container` layout, canvas-matched island
tokens, token-themed `.maplibregl-ctrl-attrib`, and stacking isolation below
`--z-menu`).

Related specs: [`PageSections.spec.md`](../page/PageSections.spec.md)
(`FR-SECTION`), [`LinkBlock.spec.md`](../media/LinkBlock.spec.md) (`FR-LINK`),
DR-0060 (CRDT block storage), DR-0067 (tolerant block reading), DR-0083
(frontend domain boundaries), DR-0086 (opaque block selection), and DR-0099
(rich opaque page blocks).

## Context

A map block is a single-record opaque page block (`type: "map"`) stored under
the `map` record key in `map:blocks` (DR-0099). While online, it lazily loads
MapLibre GL JS to render interactive OpenFreeMap vector tiles with a custom SVG
pin marker and native light/dark styles so pages without map blocks pay no
upfront bundle cost. While offline (or when WebGL is unavailable), it renders a
static coordinate and place card and issues zero external network requests when
offline.

## Actors

- **Writer** — a member who can write the page (`canWrite` is true); places or
  drags the pin, adjusts zoom, and edits the location, place label, and zoom in
  the inline editor.
- **Reader** — anyone who can read the page (`canWrite` is false); views the
  map or offline card, copies coordinates, and opens the location in
  OpenStreetMap without mutating the block.

## Definitions

- **Map configuration** — `{ lat, lng, zoom?, label?, height?, ref? }` where
  `lat` is a finite latitude in `[-90, 90]`, `lng` is a finite longitude in
  `[-180, 180]`, optional `zoom` is an integer in `[1, 19]`, optional `label`
  is a trimmed place name of at most 200 characters, optional `height` is a
  finite pixel height in `[200, 640]`, and optional `ref` is a
  `MapLocationReference` (`{ $ref: DocumentId, property: string }`) linking the
  map's coordinates live to a page property.
- **Default map configuration** — `{ lat: 52.3702, lng: 4.8952, zoom: 13, height: 320 }`.
- **Location input** — a string expressing coordinates in `"lat, lng"` or
  `"lat lng"` form (signed decimal or cardinal `N/S`/`E/W`), an OpenStreetMap
  URL (`#map=Z/LAT/LNG` or `?mlat=LAT&mlon=LNG`), a Google Maps URL
  (`@LAT,LNG,Zz` or `?q=LAT,LNG`), or a `geo:LAT,LNG` URI.
- **Formatted coordinates** — human-readable latitude and longitude to four
  decimal places with hemisphere suffixes (e.g., `52.3702° N, 4.8952° E`).

## Functional requirements

### Online map rendering and metadata

- **FR-MAP-001** When a map block is rendered while online (`networkOnline` is
  true), the system shall lazily load MapLibre GL JS and its stylesheet, mount
  a flat 2D Mercator OpenFreeMap vector map (`pitch: 0`, `maxPitch: 0`,
  `dragRotate: false`, `pitchWithRotate: false`, `touchPitch: false`, rotation
  disabled, and `fill-extrusion` 3D layers hidden on `style.load`) centered on
  `[lng, lat]` at the block's zoom (falling back to the default map
  configuration when missing or invalid) with license-compliant collapsible
  MapLibre attribution in the bottom-right corner (`FR-MAP-023`) alongside the
  shared percentage zoom, recenter, and full-screen expand controls
  (`FR-MAP-017`, `FR-MAP-021`, `FR-MAP-022`), and display a custom SVG pin
  marker anchored at the bottom on the block's coordinates; if WebGL
  initialization fails, the block shall fall back cleanly to the static
  coordinate card with `"Interactive map requires WebGL."` without throwing.
- **FR-MAP-002** Every map block shall display its place label (when set), its
  formatted coordinates when not linked to a page property (omitting formatted
  coordinates in favor of the linked reference when `ref` is set,
  `FR-MAP-015`, `FR-MAP-024`), and uniform borderless neutral icon-only header
  actions reusing the shared `.icon-button` chrome and `<Icon>` component in
  the order **Copy coordinates**, **Edit location** (when writable, using the
  `pencil` icon), and **Open in OpenStreetMap** (an external link using the
  `external-link` icon targeting the block's coordinates and zoom that opens in
  a new tab with `rel="noopener noreferrer"` and `referrerpolicy="no-referrer"`,
  rendered with neutral muted/text colors and no hover underline even when
  mounted inside `.rich-text-content`, with a forced-colors system color
  fallback).
- **FR-MAP-003** When reading a stored or untrusted map configuration, the
  system shall require finite `lat` in `[-90, 90]` and finite `lng` in
  `[-180, 180]` (or a valid `ref` whose `$ref` is a document UUID and whose
  `property` is a non-empty string, falling back to default coordinates when
  `lat`/`lng` are absent), validate and clamp optional integer `zoom` to
  `[1, 19]`, trim and bound optional `label` to at most 200 characters,
  validate and clamp optional finite `height` to `[200, 640]`, and drop invalid
  values without throwing or mutating stored data (DR-0067).

### Interactive editing for writers

- **FR-MAP-004** While online and writable (`canWrite` is true), when a writer
  clicks a position on the interactive map, the system shall move the pin
  marker to the clicked coordinates and emit the updated map configuration via
  `onChange`.
- **FR-MAP-005** While online and writable (`canWrite` is true), when a writer
  drags the pin marker to a new position, the system shall emit the updated map
  configuration with the new coordinates via `onChange`.
- **FR-MAP-006** While online and writable (`canWrite` is true), when a writer
  changes the map zoom via map controls or gestures, the system shall emit the
  updated integer zoom level via `onChange` without re-emitting when view
  updates originate programmatically from props.
- **FR-MAP-007** When the page is writable (`canWrite` is true), the map block
  shall offer an **Edit location** toggle button (`aria-expanded`,
  `aria-controls`) that opens an inline form with explicitly labeled inputs for
  location or map URL, place label, and zoom level, together with **Save** and
  **Cancel** controls.
- **FR-MAP-008** When a writer submits the inline location editor, the system
  shall parse `"lat, lng"`, `"lat lng"`, cardinal coordinate pairs,
  OpenStreetMap URLs (`#map=Z/LAT/LNG` and `?mlat=...&mlon=...`), Google Maps
  URLs (`@LAT,LNG,Zz` and `?q=LAT,LNG`), and `geo:LAT,LNG` URIs, emit the
  updated configuration, and close the editor; when the location input cannot
  be parsed, the system shall keep the editor open, mark the input
  `aria-invalid="true"`, display an error message linked via
  `aria-describedby`, and move focus to the invalid input.
- **FR-MAP-009** Inside the inline location editor, pressing Enter shall submit
  only when no IME composition is active (`!event.isComposing && event.keyCode !== 229`),
  and pressing Escape shall cancel without saving, close the editor, and return
  focus to the **Edit location** button.

### Read-only mode, offline fallback, and visual isolation

- **FR-MAP-010** When the page is not writable (`canWrite` is false), the
  system shall hide the **Edit location** toggle and inline editor, disable
  marker dragging, and ignore map clicks and zoom events for mutations while
  still allowing readers to view the map, copy coordinates, and follow the
  external OpenStreetMap link.
- **FR-MAP-011** When offline (`networkOnline` is false), the system shall not
  load MapLibre GL JS or request map tiles, shall remove any mounted map
  instance when transitioning from online to offline or on unmount, and shall
  render a static coordinate and place card showing the pin icon, place label
  (when set), formatted coordinates (or only the linked reference when `ref` is
  set, `FR-MAP-024`), a **Copy coordinates** button with live-region status
  feedback (when resolved), and the notice
  `"Map tiles require an internet connection."`.
- **FR-MAP-012** The map block shall render the OpenFreeMap `bright` vector
  style (`https://tiles.openfreemap.org/styles/bright`) in light mode and the
  `fiord` vector style (`https://tiles.openfreemap.org/styles/fiord`) in dark
  mode (respecting explicit `<meta name="color-scheme">` overrides and OS
  `prefers-color-scheme` changes reactively via `setStyle`), shall enforce
  flat 2D Mercator projection with any `fill-extrusion` layers hidden on every
  `style.load`, shall theme the floating island controls and compact
  attribution control with shared design tokens in both light and dark modes
  without CSS `invert()` filters, and shall isolate inline map control stacking
  strictly below `--z-menu` so application popovers and menus are never covered
  while using `--z-fullscreen` when expanded (`FR-MAP-022`).

### Linked location references

- **FR-MAP-013** When `linkOptions` and `loadReferenceTarget` are provided to a
  writable map block, the inline location editor shall provide a segmented
  source toggle switching between **Coordinates** and **Page property**; in
  **Page property** mode, the writer shall be able to select any readable page
  (including the current page) via `SearchPicker`, choose a `coordinates`
  property (or a property whose value parses as coordinates) via `FieldDropdown`
  (showing `"This page has no coordinates properties."` when none match), and
  save a `MapLocationReference` (`{ $ref, property }`) on the map block.
- **FR-MAP-014** When a page contains map blocks with valid `ref` links, the
  page reference tracker (`references.svelte.ts`) shall track each map block's
  `{ $ref, property }` reference in `referenceValues` (resolving current-page
  properties immediately and subscribing to other readable pages live while
  respecting `FR-ACCESS` redaction and `FR-ACCESS-012` offline availability),
  and page clipboard copy/paste shall preserve `ref`.
- **FR-MAP-015** When a map block has a linked `ref`, the block shall render a
  linked-source control in its header in place of the coordinates display
  (`FR-MAP-024`, activating `openDocumentReference(ref.$ref, null, ref.property)` when provided and not redacted), resolve live
  coordinates from `referenceValues` via `parseLocationInput`, disable pin
  dragging and click-to-move while linked, and render clear static fallback
  notices for redacted, unavailable-offline, or empty/waiting linked properties
  without rendering a map at misleading coordinates.
- **FR-MAP-016** When editing a linked map block, the inline location editor
  shall offer an **Unlink** action that removes `ref` and persists the current
  resolved (or fallback) coordinates as a standalone manual map block.
- **FR-MAP-017** While the interactive map is mounted, the system shall render
  a **Recenter map on pin** single-button floating island using the shared
  `<Icon name="locate" />` component stacked directly above `ZoomControl`
  (`FR-MAP-021`) in the bottom-left corner of the map viewport in
  canvas-matched light, dark, and forced-colors styling with zero unwanted
  inner wrapper padding so its opaque composited hover fill
  (`--canvas-island-hover` over `--canvas-island`, matching `ZoomControl` and
  the full-screen expand island) spans the full island cleanly edge-to-edge;
  activating it shall smoothly recenter the camera onto the block's stored
  `[lng, lat]` and `zoom` with `bearing: 0` and `pitch: 0` (using `jumpTo` when
  `prefers-reduced-motion: reduce` is active) without modifying stored
  coordinates or emitting `onChange`.

### Selection state, wheel zoom, and viewport preservation

- **FR-MAP-018** When a member clicks or focuses inside a map block (online
  interactive map or offline/fallback coordinate card) and the block is not
  wholly covered by a page selection (`FR-SECTION-143`), the system shall mark
  the map card as selected and render the same accent active frame as a
  selected canvas card (`--accent` border and inset ring with `--accent-soft`
  halo in light and dark themes, and a `Highlight` border/outline fallback
  under forced colors), shall keep focus inside the map card without showing a
  stray text caret in non-editable card chrome, and shall clear the selected
  state when focus or pointer interaction leaves the map card or when the block
  is covered by a page selection.
- **FR-MAP-019** While the interactive map is mounted, when a member turns the
  mouse wheel or trackpad pinch with `Ctrl` or `Meta` held over the map
  viewport (or anywhere over the selected map card outside the inline location
  editor), the system shall cancel browser page zoom and zoom the map smoothly
  within `[1, 19]` anchored at the pointer position (or current viewport center
  when over card chrome outside the viewport); turning the wheel without `Ctrl`
  or `Meta` (or while showing an offline/fallback card) shall leave scrolling
  and zooming to the page.
- **FR-MAP-020** When a member zooms the interactive map in or out (via
  `Ctrl`/`Meta`+wheel, shared `ZoomControl` actions, or touch pinch) while the
  viewport is panned away from the pin, the system shall preserve the current
  viewport center/zoom anchor without re-centering onto the stored pin
  coordinates unless the stored pin coordinates change or the member activates
  **Recenter map on pin** (`FR-MAP-017`).

### Canvas-matched zoom controls, full-screen expansion, and attribution

- **FR-MAP-021** While the interactive map is mounted, the system shall render
  the shared `ZoomControl` (`variant="island"`) in the bottom-left corner of
  the map viewport in the same visual style and percentage UX as `CanvasBlock`
  (light, dark, and forced-colors tokens), mapping the live map zoom level in
  `[1, 19]` monotonically onto the canvas percentage scale (`10%` at zoom `1`,
  `100%` at default zoom `13`, `400%` at zoom `19`, with crisp round percentage
  stops at integer zoom levels and smooth linear interpolation during
  continuous wheel/pinch zoom), disabling **Zoom out** at minimum zoom (`1` /
  `10%`) and **Zoom in** at maximum zoom (`19` / `400%`), stepping persisted
  integer map zoom by `±1` clamped to `[1, 19]` and resetting to default zoom
  (`100%`, zoom `13`, tooltip `"Reset zoom (100%)"`) on center button
  activation while preserving any panned viewport center (`FR-MAP-020`),
  persisting integer zoom changes via `onChange` only when writable
  (`FR-MAP-006`, `FR-MAP-010`), and keeping the map card selected
  (`FR-MAP-018`) with focus contained inside `.map-card` (never leaking focus
  or a caret to `.ProseMirror`, including when a boundary button disables).
- **FR-MAP-022** While the interactive map is mounted, the system shall render
  a canvas-matched full-screen toggle island button (`<Icon name="expand" />` /
  `<Icon name="collapse" />`, `aria-pressed`) in the top-right corner of the
  map viewport with opaque composited hover fill matching the recenter island
  (`FR-MAP-017`); activating it shall expand the map card to fill the viewport
  (`position: fixed; inset: 0; z-index: var(--z-fullscreen)`) while preserving
  its page slot height and resizing MapLibre (`map.resize()`) cleanly without
  losing the current panned center or zoom; while expanded, plain mouse wheel
  over the map viewport shall zoom smoothly anchored at the pointer (matching
  `FR-CANVAS-070`), `Alt+ArrowUp`/`Alt+ArrowDown` page-block reordering shall
  stay suspended, activating a linked source badge (`FR-MAP-013`) shall exit
  full screen before navigating so the target property is not obscured, `Escape`
  shall unwind dismissible popups/modals (without being blocked by persistent
  `popover="manual"` chrome), then the inline location editor (`FR-MAP-009`),
  and then collapse full screen while restoring focus inside the map card, and
  transitioning to offline or non-interactive fallback shall automatically exit
  full screen.
- **FR-MAP-023** While the interactive map is mounted, the bottom-right
  MapLibre attribution control (displaying the OpenFreeMap style's mandatory
  OpenMapTiles CC-BY 4.0 and OpenStreetMap ODbL data credits and license links
  per `https://openfreemap.org/` and the OpenStreetMap Foundation Attribution
  Guidelines, `https://osmfoundation.org/wiki/Licence/Attribution_Guidelines`,
  Section 4.2 Interactive maps) shall start **expanded** on initial load so
  credits are immediately visible without requiring user interaction; shall
  collapse into a persistent compact `(i)` toggle button only under
  OSMF-permitted triggers — automatically after an initial 5-second visible
  display window (deferred while hovered or focused), automatically upon user
  map interaction (dragging/panning, zooming, or clicking the map), or when the
  member activates the `(i)` toggle to dismiss; and once collapsed, shall
  expand to show the full attribution text and clickable license links on
  pointer hover (remaining open while the pointer moves over the links, WCAG
  1.4.13 Hoverable), on keyboard focus (`focusin` / `:focus-within` without
  moving focus, WCAG 3.2.1), and on click/tap toggle (syncing `aria-expanded`
  and `<details open>`), and shall collapse on `Escape` when hovered or focused
  (WCAG 1.4.13 Dismissible) without interfering with editor or full-screen
  `Escape` unwinding when the attribution is not active.
- **FR-MAP-024** Whenever a map block's location is linked to a page property
  reference (`config.ref`), the map card shall hide the formatted coordinates
  display across online, offline, WebGL-unavailable, and linked-fallback states
  and display only the linked reference control (or redacted notice) in its
  place in the header (promoting the linked reference to primary header
  identity styling when no place label is set, and naming the card after the
  label or linked source rather than raw coordinates), while preserving live
  resolved coordinates for the map camera/pin, **Copy coordinates**, and
  **Open in OpenStreetMap** actions when resolved.

## Out of scope

- Geocoding free-text street addresses against third-party search APIs.
- Offline vector tile caching or self-hosted tile servers.
- Multiple pins, routes, or polygon overlays in a single map block.
- Live views (`VIEWABLE = true`) or canvas embedding of map blocks.

## Acceptance criteria

- `FR-MAP-002`, `FR-MAP-003`, `FR-MAP-008`, `FR-MAP-014`, `FR-MAP-021` —
  `web/src/lib/models/page/map.test.ts` and
  `web/src/lib/editor/pageClipboard.test.ts` verify `DEFAULT_MAP_CONFIG` and
  bounds constants, `MAP_ZOOM_SCALES` and `mapZoomToScale` monotonic percentage
  mapping (`1` → `10%`, `13` → `100%`, `19` → `400%`, fractional interpolation,
  out-of-range/NaN clamping), DR-0067 tolerant parsing in `parseMapConfig`
  (valid configs, boundary coordinates, zoom/height clamping, label
  trimming/bounding, optional `ref` validation with and without fallback
  `lat`/`lng`, invalid shapes/NaN/out-of-range rejection), clipboard round-trip
  of `ref`, `parseLocationInput`, `formatCoordinates`, and `osmExternalUrl`.
- `FR-MAP-001`, `FR-MAP-002`, `FR-MAP-004`–`FR-MAP-013`, `FR-MAP-015`–`FR-MAP-024` — `web/src/lib/components/blocks/MapBlock.test.ts` and `web/src/lib/components/common/ZoomControl.test.ts` verify
  online lazy MapLibre GL mounting with explicit worker URL (`setWorkerUrl`),
  `[lng, lat]` order, strict 2D Mercator options (`pitch: 0`, `maxPitch: 0`,
  `dragRotate: false`, `pitchWithRotate: false`, `touchPitch: false`,
  `touchZoomRotate.disableRotation()`), `style.load` Mercator projection and
  `fill-extrusion` layer hiding, OpenFreeMap light (`bright`) and dark (`fiord`)
  style selection and reactive `setStyle` switching, custom SVG pin `Marker`
  (`anchor: 'bottom'`, `http://www.w3.org/2000/svg` namespace), license-compliant
  collapsible `AttributionControl` (starting expanded on load, collapsing after
  5 seconds unless hovered/focused or on map interaction/click, re-expanding on
  hover/focus/click with synced `aria-expanded` and `<details open>`, and
  dismissing on `Escape` when active, `FR-MAP-023`, with zero MapLibre
  `NavigationControl`), shared percentage `ZoomControl` mapping `[1, 19]` to
  `10%`–`400%` (`100%` at default `z13`), stepping/clamping `[1, 19]`, boundary
  disabling, default `100%` reset, reader local zooming without `onChange`, and
  panned-center preservation (`FR-MAP-021`), edge-to-edge **Recenter map on
  pin** island button using shared `<Icon name="locate" />` (`easeTo`/`jumpTo`
  with `bearing: 0, pitch: 0` and zero `onChange` mutation, `FR-MAP-017`),
  canvas-matched full-screen expand/collapse button (`<Icon name="expand" />` /
  `<Icon name="collapse" />`), `map.resize()` on expand/collapse, plain-wheel
  zooming while expanded, layered `Escape` unwinding (editor before full
  screen), and automatic collapse when going offline (`FR-MAP-022`), uniform
  borderless neutral `.icon-button` header actions in exact order (**Copy
  coordinates** → **Edit location** → **Open in OpenStreetMap** with `pencil`
  and `external-link` icons), fallback to `DEFAULT_MAP_CONFIG`, WebGL init
  failure graceful fallback (`"Interactive map requires WebGL."`), external OSM
  link attributes, click-to-move pin, drag-to-move pin, user zoom sync without
  programmatic `jumpTo` feedback loops, viewport-preserving zoom after panning
  away from the pin without snapping back to pin coordinates (`FR-MAP-020`),
  selected blue active border toggling on click/focus and clearing on outside
  focus/pointer (`FR-MAP-018`), non-passive `Ctrl`/`Meta`+wheel map zooming
  with `preventDefault` and cursor anchoring while leaving plain scroll to the
  page and ignoring offline fallback / inline editor wheels (`FR-MAP-019`),
  unmount and online-to-offline `map.remove()` cleanup, inline location editor
  validation (`aria-invalid`), URL/coordinate saving, **Page property**
  linked-location picker (`SearchPicker` + `FieldDropdown` + empty-state notice
  + **Unlink**), linked-source header navigation replacing the coordinates
  display in both online and offline/fallback views (`FR-MAP-015`,
  `FR-MAP-024`), live coordinate updates, disabled pin move while linked,
  redacted/offline/waiting states, IME-safe Enter and Escape handling,
  reader-only restrictions (`canWrite=false`), offline static card rendering
  with copy-coordinates live-region feedback and zero MapLibre imports or
  network requests, and token-themed island and `.maplibregl-ctrl-attrib` CSS
  isolated below `--z-menu` inline and using `--z-fullscreen` when expanded.
- `FR-MAP-002`, `FR-MAP-017`, `FR-MAP-018`, `FR-MAP-019`, `FR-MAP-020`, `FR-MAP-021`, `FR-MAP-022`, `FR-MAP-023`, `FR-MAP-024` — `web/src/lib/components/blocks/MapBlock.browser.test.ts`
  verifies in real Chromium that clicking or focusing an online or offline map
  card applies the exact same `--accent` blue active border/box-shadow as a
  selected `CanvasBlock` (light, dark, and forced colors, suppressed under
  `[data-in-selection]`), keeps focus inside `.map-card` without focusing an
  enclosing `contenteditable` editor or showing a stray caret when clicking
  above **Copy coordinates** or interacting with `ZoomControl`, renders the
  **Open in OpenStreetMap** external link inside `.rich-text-content` in the
  same neutral color as the **Edit location** button (not blue `--accent`, with
  zero hover underline), renders shared percentage `ZoomControl` (`100%` at
  default, `125%` on zoom in) and edge-to-edge **Recenter** island (zero inner
  wrapper padding, full-island opaque hover fill matching `ZoomControl`) in the
  bottom-left island layout matching `CanvasBlock`, preserves panned center
  across zoom button clicks and `Ctrl`/`Meta`+wheel zoom, expands/collapses to
  full screen (`position: fixed`, full viewport size, `map.resize()`, layered
  `Escape` unwinding editor then full screen) cleanly, expands/collapses
  OSMF-compliant attribution on initial display, interaction/click, pointer
  hover, keyboard focus, and `Escape`, and omits the coordinates display while
  showing only the linked source reference when `config.ref` is set.
- `FR-MAP-014` — `web/src/lib/app/page/references.svelte.test.ts` verifies
  live tracking of linked map block references in `referencesState.referenceValues`
  for both current-page and cross-page `coordinates` properties, including
  redaction and offline availability handling.
