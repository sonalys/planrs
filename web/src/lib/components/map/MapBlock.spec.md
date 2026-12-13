# Map Block Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: canvas-style interactive vector map blocks (`map` opaque blocks,
DR-0104) hosting multiple child pins and pin-to-pin links as CRDT child
`map_object` blocks — no card top bar, full-screen expand/collapse, bottom-edge
height resizing, floating writer toolbar, pin icon/color/name/coordinates
editing, pin-to-pin linking via projected SVG overlay, live same-page and
cross-page property linking with write-through and deleted-link unbinding,
content-driven viewport fitting all children objects, shared canvas-matched
`HistoryControls`, edge-to-edge fit button, percentage `ZoomControl`,
OSMF-compliant collapsible attribution, two-level keyboard entry (DR-0086),
reactive OpenFreeMap light/dark styles, read-only mode, clipboard/duplication
with endpoint remapping, and zero-network offline/WebGL fallback.

Implemented by: `MapBlock.svelte` (map canvas shell, lazy MapLibre GL lifecycle,
content-driven viewport fitting, pin markers, keyboard/wheel/resize/expand
interactions, OSMF-compliant collapsible attribution, and offline/WebGL
fallback), `MapToolbar.svelte` (writer floating toolbar with `focusgroup` and
roving-tabindex fallback), `MapLinkLayer.svelte` (projected SVG pin-to-pin link
overlay and live link-drawing preview), `MapPropertyPopover.svelte` (pin/link
inspector, context menu, next-object style panels, icon/emoji picker, ink color
swatches, and inline property link controls), `MapLinkPanel.svelte` (anchored
page-property link form), `components/app/PageMap.svelte` (page store binding),
`common/ZoomControl.svelte`, `common/HistoryControls.svelte`,
`common/PresenceAvatars.svelte`, `common/EmojiPicker.svelte`,
`models/map/{mapTypes,mapValues,mapGeometry,map,mapTheme}.ts` (pure pin/link domain
model, icon catalog, color/ink resolution, themeable OpenFreeMap style & layer
palette helpers, linked-property helpers, bounds calculation, and coordinate/URL
parsing),
`app/map/{map.svelte,mapLinks.svelte,mapViewport}.ts` (CRDT `map_object`
mutations, undo/redo history, linked writes, deleted-link unbinding, and
clipboard snapshots), `app/page/tableData.svelte.ts` (external linked-document
subscriptions via `mapDocumentIds`), `editor/pageClipboard.ts` (multi-object
clipboard copy/paste with endpoint remapping), `crates/planrs-crdt/src/blocks.rs`
and `collab/{pageBlocks,blocksInside}.ts` (`map` height routing and
`all_fields_in_map("map_object")`), and `styles/map-block.css`.

Related specs: [`CanvasBlock.spec.md`](../canvas/CanvasBlock.spec.md)
(`FR-CANVAS`), [`PageSections.spec.md`](../page/PageSections.spec.md)
(`FR-SECTION`), [`themes.spec.md`](../../../../../src/controller/themes.spec.md)
(`FR-THEME-034`), [`product.spec.md`](../../../../../docs/specs/product.spec.md)
(`FR-COLLAB-091`, `FR-COLLAB-092`), DR-0044 (named inks), DR-0060 (CRDT block
storage), DR-0067 (tolerant block reading), DR-0083 (frontend domain
boundaries), DR-0086 (opaque block focus/selection & two-level entry), DR-0099
(rich opaque page blocks), and DR-0104 (multi-pin canvas-style map blocks).

## Context

A `map` block behaves like a `canvas` block over an interactive 2D Mercator
vector map. Its height lives in `map:fields`, and its pins and pin-to-pin links
live as child `map_object` blocks (`parent = mapId`) in `map:blocks`,
`map:parents`, `list:display-order`, and `map:fields` (DR-0104, `FR-COLLAB-091`,
`FR-COLLAB-092`). It has no card top bar; floating controls match `CanvasBlock`
(top-center writer toolbar, top-right full-screen expand, bottom-left
Undo/Redo + Fit all pins + ZoomControl, bottom-right OSMF attribution, and
bottom-edge height handle). Its viewport fits all resolved children objects
dynamically instead of persisting a single camera position.

## Actors

- **Writer** — a member who can write the page (`canWrite` is true); places,
  drags, styles, renames, links, duplicates, and deletes pins and pin links,
  links pin/link properties to page properties, and resizes map height.
- **Reader** — anyone who can read the page (`canWrite` is false); pans, zooms,
  expands full screen, fits all pins, clicks pins to inspect details, copies
  coordinates, follows external OpenStreetMap links and linked page badges, and
  mutates nothing.

## Definitions

- **Map block** — a page block of type `map` whose optional `height` (`160..1600`,
  default `420`) lives in `map:fields` and whose pins and links are child
  `map_object` blocks (`parent = mapId`). Legacy single-pin `block.map`
  payloads are left unread (DR-0104).
- **Map pin** — a `map_object` child block with `kind: "pin"` holding
  `coordinates` (`{ lat, lng }`), `name`, `icon` (curated vector icon name or
  single emoji grapheme), and `color` (named canvas ink from `CANVAS_INKS` or
  hex `#rrggbb`), any of which may be an own typed value or a live page-property
  reference (`{ type: "reference", value: { $ref, property } }`).
- **Map link** — a `map_object` child block with `kind: "link"` joining two
  distinct sibling pins on the same map (`start` and `end` stored as plain
  sibling block UUID strings, never `{ $ref }`), with optional `name` (label,
  own or linked), `color` (own or linked), `stroke_style` (`solid`, `dashed`,
  `dotted`), and `arrow` (`none`, `end`, `both`).
- **Location input** — a string expressing coordinates in `"lat, lng"` or
  `"lat lng"` form (signed decimal or cardinal `N/S`/`E/W`), an OpenStreetMap
  URL (`#map=Z/LAT/LNG` or `?mlat=LAT&mlon=LNG`), a Google Maps URL
  (`@LAT,LNG,Zz` or `?q=LAT,LNG`), or a `geo:LAT,LNG` URI.
- **Formatted coordinates** — human-readable latitude and longitude to four
  decimal places with hemisphere suffixes (e.g., `52.3702° N, 4.8952° E`).

## Functional requirements

### Online map rendering, theme, and attribution

- **FR-MAP-001** *(amended by DR-0104, DR-0107)* When a map block is rendered
  while online (`networkOnline` is true), the system shall lazily load MapLibre
  GL JS and its stylesheet, mount an interactive map framed to contain all
  resolved child objects (`FR-MAP-032`) defaulting to flat 2D Mercator
  OpenFreeMap vector styling (`pitch: 0`, `maxPitch: 0`, `dragRotate: false`,
  `pitchWithRotate: false`, `touchPitch: false`, rotation disabled, and
  `fill-extrusion` 3D layers hidden on `style.load` unless configured otherwise
  via `FR-MAP-041`–`045`) with license-compliant collapsible MapLibre
  attribution in the bottom-right corner (`FR-MAP-023`) alongside the shared
  percentage zoom, fit-all-pins, map display layers (`FR-MAP-041`), and
  full-screen expand controls (`FR-MAP-017`, `FR-MAP-021`, `FR-MAP-022`), and
  display custom markers for each resolved pin (`FR-MAP-027`) and a projected
  SVG overlay for each resolved link (`FR-MAP-029`); if WebGL initialization
  fails, the block shall fall back cleanly to the static fallback surface with
  `"Interactive map requires WebGL."` without throwing.
- **FR-MAP-002** Withdrawn (2026-12-12, DR-0104): single-pin card top bar
  removed in favor of a canvas-style frameless surface with floating controls
  and per-pin inspection (`FR-MAP-025`, `FR-MAP-028`). The ID is retired and is
  not reused.
- **FR-MAP-003** *(amended by DR-0104)* When reading stored or untrusted map
  blocks and `map_object` child blocks, the system shall leave legacy
  single-pin `block.map` records unread, clamp optional `map` block `height` to
  `[160, 1600]` (defaulting to `420`), validate pin `coordinates` (`lat` in
  `[-90, 90]`, `lng` in `[-180, 180]`), bound `name` to at most 200 characters,
  fall back to defaults for unknown/invalid `icon`, `color`, `stroke_style`, or
  `arrow`, ignore links missing valid distinct sibling endpoints, and never
  throw or mutate stored data (DR-0067).
- **FR-MAP-004** Withdrawn (2026-12-12, DR-0104): single-pin click-to-move
  replaced by multi-pin tool placement (`FR-MAP-027`). The ID is retired and is
  not reused.
- **FR-MAP-005** *(amended by DR-0104)* While online and writable (`canWrite`
  is true), when a writer drags a pin whose `coordinates` property is not
  locked to a new position, the system shall update attached links live during
  the drag and commit the pin's new coordinates in one atomic page update and
  single-step history entry on drag end (writing through to a linked writable
  page property when linked, `FR-MAP-031`).
- **FR-MAP-006** Withdrawn (2026-12-12, DR-0104): camera zoom is no longer
  persisted in the page document; viewport framing is driven dynamically by
  child objects (`FR-MAP-032`). The ID is retired and is not reused.
- **FR-MAP-007** Withdrawn (2026-12-12, DR-0104): single-pin top-bar inline
  editor replaced by floating pin/link property popovers (`FR-MAP-028`,
  `FR-MAP-030`). The ID is retired and is not reused.
- **FR-MAP-008** *(amended by DR-0104)* When a writer enters a location in a
  pin's coordinates input, the system shall parse `"lat, lng"`, `"lat lng"`,
  cardinal coordinate pairs, OpenStreetMap URLs (`#map=Z/LAT/LNG` and
  `?mlat=...&mlon=...`), Google Maps URLs (`@LAT,LNG,Zz` and `?q=LAT,LNG`), and
  `geo:LAT,LNG` URIs, persist the updated pin coordinates as one undoable step,
  and refit the viewport to include the pin; when the input cannot be parsed,
  the system shall mark the input `aria-invalid="true"`, display an error
  message linked via `aria-describedby`, and keep the draft intact.
- **FR-MAP-009** *(amended by DR-0104)* Inside pin and link property inputs,
  pressing Enter shall commit only when no IME composition is active
  (`!event.isComposing && event.keyCode !== 229`), and pressing Escape shall
  unwind the active popover without losing focus inside the map block.
- **FR-MAP-010** *(amended by DR-0104)* When the page is not writable
  (`canWrite` is false), the system shall hide the writer toolbar, height
  resize handle, and mutation actions, disable pin dragging, and ignore map
  mutations while still allowing readers to pan, zoom, fit all pins, expand
  full screen, select a pin to inspect its name, coordinates, or linked source
  badge, copy coordinates, and follow the external OpenStreetMap link.
- **FR-MAP-011** *(amended by DR-0104)* When offline (`networkOnline` is
  false), the system shall not load MapLibre GL JS or request map tiles, shall
  remove any mounted map instance when transitioning from online to offline or
  on unmount, and shall render a top-bar-free fallback surface showing the
  notice `"Map tiles require an internet connection."` alongside the map's
  pins (each with icon, color, name, formatted coordinates or linked source
  badge, Copy coordinates with live-region feedback, and Open in OpenStreetMap)
  and links, while allowing writers to add, edit, link, and remove pins offline.
- **FR-MAP-012** *(amended by `FR-MAP-040`, DR-0107)* By default
  (`basemap: 'standard'`, `mapTheme: 'auto'`), when no theme overrides
  `--map-style`, the map block shall render the OpenFreeMap `positron` vector
  style (`https://tiles.openfreemap.org/styles/positron`) with the built-in
  Default Light high-contrast warm-paper vector palette in light mode and the
  `dark` vector style (`https://tiles.openfreemap.org/styles/dark`) with the
  built-in Default Dark high-contrast warm-charcoal vector palette in dark mode
  (respecting explicit `<meta name="color-scheme">` overrides and OS
  `prefers-color-scheme` changes reactively via `setStyle`), shall enforce
  flat 2D Mercator projection with any `fill-extrusion` layers hidden on every
  `style.load` unless configured otherwise (`FR-MAP-042`–`045`), shall theme
  the floating island controls, toolbar, panels, scale bar, and compact
  attribution control with shared design tokens in both light and dark modes
  without CSS `invert()` filters, and shall isolate inline map control stacking
  strictly below `--z-menu` so application popovers and menus are never covered
  while using `--z-fullscreen` when expanded (`FR-MAP-022`).
- **FR-MAP-013** Withdrawn (2026-12-12, DR-0104): superseded by per-property
  pin/link page-property linking (`FR-MAP-030`, `FR-MAP-031`). The ID is
  retired and is not reused.
- **FR-MAP-014** Withdrawn (2026-12-12, DR-0104): superseded by `map_object`
  linked-property tracking via `pagePropertiesState` and `tableData.svelte.ts`
  and multi-object clipboard preservation (`FR-MAP-031`, `FR-MAP-034`). The ID
  is retired and is not reused.
- **FR-MAP-015** Withdrawn (2026-12-12, DR-0104): superseded by per-pin linked
  property resolution, navigation, and unresolved-pin status (`FR-MAP-031`,
  `FR-MAP-035`). The ID is retired and is not reused.
- **FR-MAP-016** Withdrawn (2026-12-12, DR-0104): superseded by per-property
  unlinking keeping the resolved value (`FR-MAP-031`). The ID is retired and is
  not reused.
- **FR-MAP-017** *(amended by DR-0104)* While the interactive map is mounted,
  the system shall render a unified Flow-matched bottom-left controls island
  containing inline `ZoomControl` (`FR-MAP-021`), a vertical separator, and a
  **Fit** button using the shared `<Icon name="fit" />` component (matching the
  flow editor's fit icon) with `"Fit"` label and bottom-right monospace `F`
  shortcut keycap (hidden on touch/coarse pointers) in canvas-matched light,
  dark, glass, and forced-colors styling; activating the button or pressing `F`
  while the map is entered (outside editable inputs/overlays) shall smoothly fit
  the camera to contain all resolved child objects (`FR-MAP-032`, using instant
  `jumpTo`/`duration: 0` when `prefers-reduced-motion: reduce` is active),
  dismiss any open floating menus, and re-enable automatic child viewport
  fitting without mutating stored data.
- **FR-MAP-018** *(amended by DR-0104)* The map block shall adopt `CanvasBlock`
  two-level focus and active framing (DR-0086): arriving via page arrow
  navigation, Tab, or exiting via `Escape` shall show a crisp outer block focus
  outline; clicking inside the map, pressing `Enter` from outer focus, or using
  map toolbar/zoom/expand controls shall enter the map (`data-map-entered`),
  rendering the same accent active frame as an entered canvas (`--accent`
  border and concentric inset ring matching `--radius-lg` across all four
  corners with `--accent-soft` halo in light and dark themes, and a `Highlight`
  border/outline fallback under forced colors, suppressed under
  `[data-in-selection]`), keeping focus inside the map without showing a stray
  text caret in non-editable chrome, capturing plain/Shift arrow keys to pan
  the map while entered, and leaving page block navigation active at the outer
  focus level.
- **FR-MAP-019** While the interactive map is mounted, when a member turns the
  mouse wheel or trackpad pinch with `Ctrl` or `Meta` held over the map
  viewport (or anywhere over the entered map outside floating forms/popovers),
  the system shall cancel browser page zoom and zoom the map smoothly within
  `[1, 19]` anchored at the pointer position (or current viewport center when
  over chrome outside the viewport); turning the wheel without `Ctrl` or `Meta`
  (or while showing an offline/fallback view) shall leave scrolling and zooming
  to the page.
- **FR-MAP-020** When a member zooms or pans the interactive map manually (via
  `Ctrl`/`Meta`+wheel, shared `ZoomControl` actions, drag pan, or touch pinch),
  the system shall preserve the current viewport center/zoom anchor without
  snapping back until the member activates **Fit all pins** (`FR-MAP-017`) or
  an explicit add-from-page / coordinate-input edit refits the view.
- **FR-MAP-021** *(amended by DR-0104)* While the interactive map is mounted,
  the system shall render the shared `ZoomControl` (`variant="island"`) in the
  bottom-left corner of the map viewport in the same visual style and
  percentage UX as `CanvasBlock` (light, dark, and forced-colors tokens),
  mapping the live map zoom level in `[1, 19]` monotonically onto the canvas
  percentage scale (`10%` at zoom `1`, `100%` at default zoom `13`, `400%` at
  zoom `19`, with crisp round percentage stops at integer zoom levels and
  smooth linear interpolation during continuous wheel/pinch zoom), disabling
  **Zoom out** at minimum zoom (`1` / `10%`) and **Zoom in** at maximum zoom
  (`19` / `400%`), stepping local zoom by `±1` clamped to `[1, 19]` and
  resetting to `100%` (zoom `13`, tooltip `"Reset zoom (100%)"`) on center
  button activation while preserving any panned viewport center (`FR-MAP-020`)
  and mutating no stored block data, while keeping focus contained inside the
  map card.
- **FR-MAP-022** *(amended by DR-0104)* While the interactive map is mounted,
  the system shall render a canvas-matched full-screen toggle island button
  (`<Icon name="expand" />` / `<Icon name="collapse" />`, `aria-pressed`) in
  the top-right corner of the map viewport (with `PresenceAvatars` beside it
  when expanded and other viewers are on the page) with opaque composited hover
  fill matching the fit island (`FR-MAP-017`); activating it shall expand the
  map block to fill the viewport
  (`position: fixed; inset: 0; z-index: var(--z-fullscreen)`) while preserving
  its page slot height and resizing MapLibre (`map.resize()`) cleanly; while
  expanded, plain mouse wheel over the map viewport shall zoom smoothly
  anchored at the pointer (matching `FR-CANVAS-070`), `Alt+ArrowUp`/`Alt+ArrowDown`
  page-block reordering shall stay suspended, activating a linked source badge
  shall exit full screen before navigating so the target property is not
  obscured, `Escape` shall unwind dismissible popups/modals, then link drawing,
  property popovers, non-select tool, selection, full screen, and finally the
  entered state back to outer block focus, and transitioning to offline or
  non-interactive fallback shall automatically exit full screen.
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
  (WCAG 1.4.13 Dismissible) without interfering with popover or full-screen
  `Escape` unwinding when the attribution is not active.
- **FR-MAP-024** Withdrawn (2026-12-12, DR-0104): superseded by per-pin linked
  property badges inside the floating pin inspector and offline list
  (`FR-MAP-031`). The ID is retired and is not reused.

### Canvas-style chrome, height, and history (DR-0104)

- **FR-MAP-025** A map block shall render edge-to-edge inside its rounded card
  frame with no card top bar (`header`), keeping the floating top-right
  full-screen expand control (`FR-MAP-022`), bottom-left `HistoryControls`
  (omitted while both undo and redo stacks are empty, matching `FR-CANVAS-243`),
  **Fit all pins** (`FR-MAP-017`), and `ZoomControl` (`FR-MAP-021`), and
  bottom-right collapsible attribution (`FR-MAP-023`).
- **FR-MAP-026** When a writer drags the bottom edge resize handle of an inline
  map block, the system shall resize the map's height within `[160, 1600]`
  pixels (default `420` px) and persist it in the `map` block's `height` field
  in `map:fields` (`FR-COLLAB-091`) without recording an undo history step;
  inserting a new `/map` block shall insert an empty `map` block and move
  keyboard focus into its surface.

### Multi-pin authoring, styling, and inspection (DR-0104)

- **FR-MAP-027** *(amended by `FR-MAP-036`)* When writable (`canWrite` is true), the map shall display a
  floating top-center `role="toolbar"` (`focusgroup="toolbar wrap"` with a
  roving-tabindex fallback) offering **Select** (`V` / `1`), **Pin** (`P` /
  `2`), **Link** (`L` / `3`), and **Add pin from page** (`4`); clicking the
  map with the **Pin** tool shall create a new child `map_object` block
  (`kind: "pin"`) at the clicked coordinates with the remembered device pin
  style (icon and color), select it, return to the **Select** tool, and record
  one undoable page history step.
- **FR-MAP-028** Every map pin shall render as a unified teardrop silhouette
  (head and pointed cone) with a continuous `--page` outer border around the
  entire pin and a teardrop-shaped `--accent` selection, keyboard-focus, and
  link-source ring tracing the full pin silhouette, and shall support
  customizable **name**, **icon** (selecting from curated vector pin icons or an
  emoji via `EmojiPicker`), **color** (selecting from `CANVAS_INKS` named inks,
  with high-contrast inner icon fill via `contrast-color()` and CIE XYZ
  relative-color fallback, or a linked hex color), and **coordinates**;
  selecting a pin shall open a floating inspector panel showing its editable
  fields (for writers, including Copy coordinates, Open in OpenStreetMap, Link
  to pin, Duplicate, and Delete) or read-only details (for readers), and
  right-clicking a pin or link for a writer shall open a context menu offering
  Properties, Link to pin (for pins), Copy coordinates, Open in OpenStreetMap,
  Duplicate, and Delete.

### Pin-to-pin linking (DR-0104)

- **FR-MAP-029** When writable (`canWrite` is true), a writer shall be able to
  connect two distinct pins on the same map using the **Link** tool (or
  **Link to pin** from a pin's inspector/context menu), showing a live preview
  line while choosing the target pin and creating a child `map_object` block
  (`kind: "link"`) storing sibling pin UUIDs in `start` and `end` (never
  `{ $ref }`); links shall render over the map in a projected SVG layer synced
  to camera moves, zooms, resizes, and live pin drags, supporting customizable
  label (`name`), `color`, `stroke_style` (`solid`, `dashed`, `dotted`), and
  `arrow` (`none`, `end`, `both`), and deleting a pin shall atomically delete
  every link attached to it in the same page update and history step.

### Linking pin and link properties to page properties (DR-0104)

- **FR-MAP-030** When editing a single pin or link, the floating property panel
  shall offer inline link/unlink controls beside `name`, `coordinates` (for
  pins), `icon` (for pins), and `color` that open an anchored `MapLinkPanel`
  (`SearchPicker` + `FieldDropdown`) filtering target page properties by type
  compatibility (`coordinates` or coordinate-parseable `string` for
  `coordinates`, any property type for `name`, `color` or `string` for `color`,
  and `string` for `icon`); activating **Add pin from page** from the toolbar
  shall open the same picker to create a pin linked to the chosen page's
  `title` (as `name`) and chosen `coordinates` property and refit the viewport.
- **FR-MAP-031** While any pin or link property holds a reference
  `{ type: "reference", value: { $ref, property } }`, the system shall resolve
  it live from `pagePropertiesState` when targeting the current page and from
  `tableData.svelte.ts` (`mapDocumentIds()`) when targeting another readable
  page (respecting `FR-ACCESS` redaction and `FR-ACCESS-012` offline
  availability), shall write edits made on the map back to the referenced
  property in its stored type when writable and compatible (locking that
  property when unreadable, read-only, or incompatible), shall open the target
  page when its linked badge is clicked (exiting full screen first), shall keep
  the resolved value as the object's own value when unlinked, and shall
  automatically unbind references targeting deleted pages (`unbindDeletedMapLinks`)
  to their last resolved value.

### Content-driven viewport, concurrent CRDT storage, and copies (DR-0104)

- **FR-MAP-032** A map block's initial viewport (and any **Fit all pins**
  activation or auto-fit update before manual pan/zoom) shall frame all
  resolved child objects: an empty map shall open at a world overview, a single
  resolved pin (or coincident pins) shall center at zoom `13` (`100%`), and two
  or more spread pins shall fit their bounding box inside the viewport with
  control-clearing padding and `maxZoom <= 15` so every child pin and link is
  visible inside the viewport.
- **FR-MAP-033** Every pin and link shall be stored as a `map_object` child
  block inside the `map` block with all non-identity fields in `map:fields`
  (`FR-COLLAB-092`), creating zero separate object documents, merging
  concurrent edits to disjoint pins or disjoint fields of the same pin without
  loss, recording each add, edit, move, link, unlink, duplicate, or delete as
  an atomic page update and single-step page undo/redo entry, and supporting
  keyboard shortcuts (`V`/`1`, `P`/`2`, `L`/`3`, `4`, `Delete`/`Backspace`,
  `Ctrl+D`, `Ctrl+A`).
- **FR-MAP-034** Duplicating selected pins or copying and pasting a `map` block
  via `pageClipboard.ts` shall preserve the map's `height`, copy its pins and
  links with fresh block UUIDs and remapped `start`/`end` sibling IDs, preserve
  property references, and copy a link during selection duplication only when
  both of its endpoint pins are duplicated together; duplicating a whole page
  via `planDeepClone` shall preserve the page's `map` block `height`, its child
  `map_object` pins and links, and their shared property references in one
  document clone without creating separate object documents.
- **FR-MAP-035** When a map contains pins whose linked `coordinates` property
  is redacted, unavailable offline, empty, or invalid, the map shall surface a
  non-blocking unplaced-pins indicator allowing the viewer to inspect, unlink,
  or remove those pins without plotting them at misleading fallback
  coordinates.
- **FR-MAP-036** *(amends `FR-MAP-027`)* Selecting an inactive creation tool in
  the map toolbar (Pin or Link — by pointer or shortcut) shall activate that
  tool using the last remembered preset without opening the next-object style
  popup; pressing the already-active creation tool button (or its shortcut) a
  second time while the style popup is closed shall open the style popup
  anchored directly below that active toolbar button (`position-area: block-end`
  with viewport-aware fallbacks and a bounding-rect fallback); pressing the
  active toolbar button again (or clicking the close control, pressing `Escape`,
  or placing/linking on the map) shall close the style popup while preserving
  the active tool and current preset settings.
- **FR-MAP-037** When focus leaves the map card or the user clicks outside the
  map card (excluding portaled overlays owned by the map such as `EmojiPicker`
  or `MapLinkPanel`), the map shall dismiss any open tool preset popup, pin/link
  inspector panel, context menu, map display popover, or unplaced-pins popover
  without discarding saved preset settings.
- **FR-MAP-038** Floating map inspectors, preset popups, and context menus shall
  use themed popover surface styling (`--popover-bg`, `--popover-border`,
  `--popover-backdrop`, `--popover-shadow`) so frosted glass themes blur behind
  them; the pin/link selection inspector shall escape `.map-card` via fixed
  positioning, paint above map chrome and entered focus borders while staying
  below `--z-topbar` when inline (`--z-toolbar` when expanded), grow beyond the
  map card height when viewport space allows (up to
  `min(560px, calc(100vh - 96px))`), anchor to a single selected pin using smart
  four-quadrant placement (preferring left placement near the right edge and
  upward growth near the bottom edge, via CSS Anchor Positioning with a
  bounding-rect fallback), gently pan the viewport when opening a single pin's
  inspector if needed so both the pin and inspector fit cleanly in view, and
  automatically close open floating menus, inspectors, and popovers whenever the
  user manually pans, zooms, or refits the map viewport.
- **FR-MAP-039** The map's top-center toolbar (`FR-MAP-027`, styled identically
  to `CanvasToolbar` with matching pill/button radius, `32px` square tool
  buttons, soft accent active fill, `16px` icons, and monospace keycaps),
  bottom-left Undo/Redo `HistoryControls`, and the **Fit** and **Layers**
  buttons (plus their vertical separator inside the bottom-left controls
  island) shall be shown only while the map card is focused, entered, or
  expanded (`:focus-within`, `[data-map-entered]`, or `.expanded`), while
  `ZoomControl` remains visible in its snug bottom-left pill when unfocused.
- **FR-MAP-040** When an active theme sets `--map-style` (`bright`, `liberty`,
  `positron`, `dark`, or `fiord`) or semantic vector palette tokens (`--map-bg`,
  `--map-water`, `--map-park`, `--map-building`, `--map-road`, `--map-label`) on
  `.map-card` (`FR-THEME-034`), the interactive map shall reactively switch to
  the allowlisted OpenFreeMap vector style (falling back to the built-in Default
  Light `positron` warm-paper palette in light mode and Default Dark `dark`
  warm-charcoal palette in dark mode when `--map-style` is unset or invalid,
  and applying only explicit `--map-*` overrides when `--map-style` is set) and
  apply the semantic color overrides to matching OpenMapTiles vector layers
  (`background`, `water`/`waterway`, green `park`/`landcover`/`landuse`,
  `building` with crisp outline and opacity, `transportation` roads, and
  `symbol` text with matching halo) on every `style.load` and live theme or
  option change without remounting the map, restoring original layer paint
  properties cleanly when palette overrides are cleared.

### Map display configuration (DR-0107)

- **FR-MAP-041** When a map block is rendered online, the system shall expose a
  **Layers** control beside **Fit** inside the bottom-left controls island
  (with `M` shortcut when entered, leaving `L` / `3` for **Link pins**) opening
  a shared `FloatingMenu` popover (`FR-ASSISTIVE-023`) for configuring how the
  map is shown; writers' changes shall persist in CRDT `map:fields`
  (`FR-COLLAB-091`) and carry across clipboard copy/paste and page duplication
  (`FR-MAP-034`), while readers' changes shall update only ephemeral local view
  state without mutating the document (`FR-MAP-010`), offering a reset action
  when overridden.
- **FR-MAP-042** The map display controls shall allow selecting a basemap style
  among `standard` (theme-matched via `FR-MAP-040`, defaulting to built-in
  `positron`/`dark` palettes or the active theme's `--map-*` tokens), `minimal`
  (clean unstyled OpenFreeMap `positron`/`dark`), `detailed` (theme-adaptive
  OpenFreeMap `liberty` in light mode / `fiord` in dark mode), `satellite`
  (keyless Esri World Imagery raster tiles with optional Esri reference labels
  when `labels` is enabled), and `topo` (keyless OpenTopoMap raster tiles),
  plus an explicit `auto` / `light` / `dark` tone override for all three vector
  styles (`standard`, `minimal`, `detailed`), surfacing accurate provider
  attribution in the collapsible attribution control (`FR-MAP-023`) and issuing
  zero tile or DEM requests when offline (`FR-MAP-011`).
- **FR-MAP-043** The map display controls shall allow switching projection
  between `mercator` (flat 2D) and `globe` (spherical 3D with atmospheric sky);
  in `globe` projection, projected SVG pin-to-pin links whose endpoints lie on
  the occluded far hemisphere shall be hidden instead of cutting across the
  globe.
- **FR-MAP-044** The map display controls shall allow toggling `tilt3d`
  (unlocking pitch up to `60°`, drag/touch rotation and pitch, and showing a
  Reset North compass control whenever bearing or pitch is non-zero),
  `buildings3d` (showing or injecting `fill-extrusion` 3D buildings on vector
  styles), and `terrain` (attaching keyless AWS Open Data Terrarium `raster-dem`
  for hillshade relief and 3D terrain elevation).
- **FR-MAP-045** The map display controls shall allow toggling `labels` (hiding
  or showing vector `symbol` layers or the satellite reference-labels overlay),
  toggling `pinLabels` (hiding or showing `.map-pin-label` pills beneath pins),
  and selecting a `scale` bar (`none`, `metric`, or `imperial`) rendered via
  MapLibre `ScaleControl` themed with shared tokens.
- **FR-MAP-046** When reading stored or untrusted map display fields from
  `map:fields`, unknown or invalid values shall fall back tolerantly to defaults
  (`standard`, `auto`, `mercator`, `labels: true`, `buildings3d: false`,
  `terrain: false`, `tilt3d: false`, `pinLabels: true`, `scale: 'none'`)
  without throwing or mutating stored data (DR-0067).
- **FR-MAP-047** The top-center map toolbar (`.map-toolbar`) and bottom-center
  unplaced-pins wrapper (`.map-unplaced-wrap`) shall center in layout without a
  persistent CSS transform so CSS-anchored popovers (`Next pin` / `Next link`
  preset panel and unplaced-pins menu) anchor directly to their visual trigger
  button; map toolbar, **Fit**, and **Layers** buttons displaying visible
  shortcut keycaps shall omit redundant shortcut suffixes from their `title`
  tooltips while preserving accessible labels and `aria-keyshortcuts`.
- **FR-MAP-048** When focus leaves an inline (non-expanded) map card or the
  user clicks outside the map card (excluding portaled overlays owned by the
  map) and the toolbar hides (`FR-MAP-039`), the map shall reset its active
  toolbar tool to **Select** (`select`) and cancel any in-progress pin link
  start while preserving saved tool presets (`FR-MAP-037`), so clicking back
  into the map does not inadvertently place a pin or start a link; while
  expanded full screen (where the toolbar stays visible), the active tool shall
  remain unchanged.
- **FR-MAP-049** Inside each map pin's `28px` circular head (`.map-pin-head`),
  curated vector pin icons and emoji glyphs shall render at a larger, clearly
  legible scale (`20px` for `16×16` built-in vector pin icons with a refined
  thinner stroke weight of `1.1` user units / ~`1.38px` rendered, and `18px`
  for emoji glyphs, with proportional sizing in `.map-reader-badge` at `16px`
  vector / `1.35` stroke / `14px` emoji) while remaining centered with clean
  breathing room inside the circular head silhouette (`FR-MAP-028`).

## Out of scope

- Geocoding free-text street addresses against third-party search APIs.
- Offline vector tile caching or self-hosted tile servers.
- Polygon/area overlays, clustering, or turn-by-turn routing services.
- Live views (`VIEWABLE = true`) or canvas embedding of map blocks.

## Acceptance criteria

- `FR-COLLAB-091`, `FR-COLLAB-092` — `crates/planrs-crdt/src/tests/blocks.rs`,
  `web/src/lib/collab/pageBlocks.test.ts`, and
  `web/src/lib/collab/blocksInside.test.ts` verify `map` block `height` routing
  exclusively in `map:fields`, `all_fields_in_map("map_object")` concurrent
  merges, retype cleanup, and cascade deletion via `remove_block_trees`.
- `FR-MAP-003`, `FR-MAP-008`, `FR-MAP-021`, `FR-MAP-032`, `FR-MAP-034` —
  `web/src/lib/models/map/map.test.ts`, `web/src/lib/models/page/blockFields.test.ts`,
  and `web/src/lib/editor/pageClipboard.test.ts` and
  `web/src/lib/api/offlineLinks.test.ts` and
  `web/src/lib/collab/deepClone.test.ts` verify tolerant parsing of
  `map` height (legacy `block.map` ignored) and `map_object` pins/links,
  curated icon & emoji validation, ink and hex color resolution, property type
  compatibility and linked value write serialization, `mapBoundsForPins`
  (0, 1, coincident, and multi-pin bounds), `MAP_ZOOM_SCALES` / `mapZoomToScale`,
  `parseLocationInput`, `formatCoordinates`, `osmExternalUrl`, and multi-object
  clipboard copy/paste with endpoint remapping.
- `FR-MAP-026`, `FR-MAP-029`, `FR-MAP-030`, `FR-MAP-031`, `FR-MAP-033`,
  `FR-MAP-034` — `web/src/lib/app/map/map.svelte.test.ts` verifies creating,
  updating, dragging, linking, duplicating (with endpoint remapping), and
  removing pins and attached links as atomic page CRDT updates with single-step
  undo/redo, height persistence without history steps, live same-page and
  cross-page property resolution and bidirectional write-through, unlinking,
  and deleted-target auto-unbinding (`unbindDeletedMapLinks`).
- `FR-MAP-001`, `FR-MAP-005`, `FR-MAP-008`–`FR-MAP-012`, `FR-MAP-017`–`FR-MAP-023`,
  `FR-MAP-025`–`FR-MAP-040` — `web/src/lib/components/map/MapBlock.test.ts` and
  `web/src/lib/models/map/mapTheme.test.ts` and
  `web/src/lib/components/map/MapBlock.browser.test.ts` and
  `web/src/lib/components/common/ZoomControl.test.ts` verify absence of any
  card top bar, lazy online MapLibre GL mount with strict 2D Mercator and
  `positron`/`dark` light/dark switching with built-in Default Light/Dark
  palettes, automatic `fitBounds` viewport framing
  for all resolved pins, **Fit all pins** button, percentage `ZoomControl`,
  `HistoryControls`, full-screen expand/collapse with `PresenceAvatars` and
  layered `Escape` unwinding, OSMF-compliant collapsible attribution,
  `MapToolbar` keyboard/roving-tabindex/tool switching, placing/dragging/styling/renaming
  pins (vector icons, emoji, canvas inks), linking two pins via projected SVG
  layer and deleting attached links when a pin is removed, linking/unlinking
  pin/link properties to page properties, unplaced linked-pin status, read-only
  reader mode, two-level keyboard entry (DR-0086), and zero-network offline /
  WebGL fallback list rendering.
- `FR-MAP-017`, `FR-MAP-018`, `FR-MAP-019`, `FR-MAP-020`, `FR-MAP-021`,
  `FR-MAP-022`, `FR-MAP-023`, `FR-MAP-025`, `FR-MAP-027`, `FR-MAP-028`,
  `FR-MAP-029`, `FR-MAP-032`, `FR-MAP-038`, `FR-MAP-039`, `FR-MAP-040` — `web/src/lib/components/map/MapBlock.browser.test.ts`
  verifies in real Chromium the top-bar-free map canvas frame, active entered
  accent border (light, dark, forced colors, suppressed under
  `[data-in-selection]`, stacked strictly beneath floating inspectors), unified
  Flow-matched bottom-left Zoom+Fit island with `F` keycap, focus-gated
  visibility of toolbar, Undo/Redo, and Fit (with Zoom remaining visible when
  unfocused) and shared Canvas/Map toolbar styling, unified SVG teardrop pin
  silhouette and selection ring, viewport-escaping smart-quadrant anchored pin
  inspector with theme backdrop blur, dismissal of open floating menus on user
  viewport pan/zoom/fit, projected SVG pin-to-pin link rendering, content-driven
  viewport bounds fitting, full-screen expand/collapse with `map.resize()` and
  layered `Escape` unwinding, and OSMF attribution behavior.
- `FR-MAP-041`–`FR-MAP-049`, `FR-COLLAB-091` — `crates/planrs-crdt/src/tests/blocks.rs`,
  `web/src/lib/collab/pageBlocks.test.ts`, `web/src/lib/collab/blocksInside.test.ts`,
  `web/src/lib/models/page/blockFields.test.ts`, `web/src/lib/editor/pageClipboard.test.ts`,
  `web/src/lib/models/map/map.test.ts`, `web/src/lib/app/map/map.svelte.test.ts`,
  `web/src/lib/components/map/MapBlock.test.ts`, and
  `web/src/lib/components/map/MapBlock.browser.test.ts` verify CRDT `map:fields`
  routing and retype cleanup for all display fields, tolerant defaults,
  clipboard/duplication preservation, writer CRDT persistence vs reader ephemeral
  local override, basemap/satellite/hybrid/topo styles with provider attribution,
  globe projection with link occlusion, 3D tilt/compass reset, 3D buildings,
  3D terrain DEM/hillshade, label/pin-label toggles, scale bar, zero-network
  offline isolation, inline focus-loss/outside-click toolbar reset to Select
  (clearing pending link starts while keeping presets and preserving expanded
  tools), and larger centered vector and emoji pin icons inside `.map-pin-head`.
