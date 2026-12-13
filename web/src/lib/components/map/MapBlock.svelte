<script lang="ts">
  import type {
    IControl,
    Map as MapLibreMap,
    MapMouseEvent,
    Marker as MapLibreMarker,
  } from 'maplibre-gl'
  import { type Snippet, tick, untrack } from 'svelte'
  import type { AwarenessPresence } from '@/lib/collab/awareness'
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import HistoryControls from '@/lib/components/common/HistoryControls.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { ICONS, type IconName } from '@/lib/components/common/icons'
  import PresenceAvatars from '@/lib/components/common/PresenceAvatars.svelte'
  import ZoomControl from '@/lib/components/common/ZoomControl.svelte'
  import type { DocumentId, MapObjectId, UserId } from '@/lib/models/ids'
  import {
    BUILDINGS_3D_LAYER_ID,
    builtinMapPinIconName,
    clampLat,
    clampMapHeight,
    clampMapZoom,
    DEFAULT_MAP_DISPLAY,
    DEFAULT_MAP_ZOOM,
    formatCoordinates,
    formatDecimalCoordinates,
    isDefaultMapDisplay,
    isGlobePointOccluded,
    MAP_DEFAULT_HEIGHT,
    MAP_DEFAULT_STYLE,
    MAX_MAP_ZOOM,
    MIN_MAP_ZOOM,
    type MapChange,
    type MapDisplayConfig,
    type MapLinkInit,
    type MapLinkObject,
    type MapLinkableProperty,
    type MapObject,
    type MapPinInit,
    type MapPinObject,
    type MapPropertyLink,
    type MapScaleUnit,
    type MapStyle,
    type ResolvedMapStyle,
    SATELLITE_LABELS_LAYER_ID,
    TERRARIUM_ATTRIBUTION,
    TERRARIUM_DEM_SOURCE_ID,
    TERRARIUM_DEM_TILE_URL,
    TERRARIUM_HILLSHADE_LAYER_ID,
    mapBoundsForPins,
    mapColorCss,
    mapDisplaysEqual,
    mapZoomToScale,
    normalizeMapDisplay,
    osmExternalUrl,
    parseLocationInput,
    resolveMapStyleSpec,
    roundCoordinate,
    wrapLng,
  } from '@/lib/models/map/map'
  import {
    applyMapThemeToStyle,
    type MapThemePalette,
    type OriginalLayerPaints,
    readMapThemeFromElement,
  } from '@/lib/models/map/mapTheme'
  import MapDisplayPopover from './MapDisplayPopover.svelte'
  import MapLinkLayer, { type ScreenPoint } from './MapLinkLayer.svelte'
  import MapPropertyPopover, {
    type MapContextMenuState,
  } from './MapPropertyPopover.svelte'
  import MapToolbar, { type MapTool } from './MapToolbar.svelte'

  /**
   * Canvas-style interactive vector map block (`FR-MAP`, DR-0104).
   *
   * Frameless surface with no card top bar, full-screen expand/collapse,
   * multi-pin authoring (name, icon, color, coordinates), projected SVG
   * pin-to-pin links, live page-property linking, content-driven viewport
   * fitting all children objects, canvas-matched HistoryControls + Fit +
   * percentage ZoomControl, OSMF collapsible attribution, bottom-edge height
   * resizing, two-level keyboard entry (DR-0086), and zero-network offline
   * fallback.
   */

  interface Props {
    sectionId: string
    objects: readonly MapObject[]
    height?: number
    display?: MapDisplayConfig
    canWrite?: boolean
    networkOnline?: boolean
    people?: AwarenessPresence[]
    style?: MapStyle
    linkLabel?: (link: MapPropertyLink) => string
    onstyle?: (style: MapStyle) => void
    ondisplaychange?: (patch: Partial<MapDisplayConfig>) => void
    oncreatepin?: (init: MapPinInit) => Promise<MapObjectId | null>
    oncreatelink?: (init: MapLinkInit) => Promise<MapObjectId | null>
    onchange?: (changes: MapChange[]) => void
    onremove?: (ids: MapObjectId[]) => void
    onduplicate?: (ids: MapObjectId[]) => Promise<MapObjectId[]>
    onheight?: (height: number) => void
    onlink?: (
      objectId: MapObjectId | null,
      property: MapLinkableProperty,
      anchor: string,
    ) => void
    onunlink?: (objectId: MapObjectId, property: MapLinkableProperty) => void
    openDocumentReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void
    onopenuser?: (id: UserId) => void
    onexit?: (direction: -1 | 1, sideways?: boolean) => boolean | undefined
    onblockend?: () => boolean
    linkForm?: Snippet
    selectRequest?: {
      ids: MapObjectId[]
      key: number
      fit?: boolean
      openProperties?: boolean
    } | null
    canUndo?: boolean
    canRedo?: boolean
    onundo?: () => void
    onredo?: () => void
  }

  let {
    sectionId,
    objects = [],
    height = MAP_DEFAULT_HEIGHT,
    display: externalDisplay,
    canWrite = false,
    networkOnline = true,
    people = [],
    style: externalStyle,
    linkLabel = (link) => link.property,
    onstyle,
    ondisplaychange,
    oncreatepin,
    oncreatelink,
    onchange,
    onremove,
    onduplicate,
    onheight,
    onlink,
    onunlink,
    openDocumentReference,
    onopenuser,
    onexit,
    onblockend,
    linkForm,
    selectRequest = null,
    canUndo = false,
    canRedo = false,
    onundo,
    onredo,
  }: Props = $props()

  type MapLibreNamespace = typeof import('maplibre-gl')

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const WHEEL_LINE_HEIGHT_PX = 32
  const WHEEL_PAGE_HEIGHT_PX = 400
  const WHEEL_ZOOM_SENSITIVITY = 0.0025
  const MAX_WHEEL_ZOOM_DELTA = 1.5
  const ATTRIBUTION_INITIAL_DISPLAY_MS = 5000
  function fitPadding(): {
    top: number
    right: number
    bottom: number
    left: number
  } {
    const width = mapContainer?.clientWidth || 640
    const height = mapContainer?.clientHeight || 420
    const topBase = isWritable ? 104 : 64
    const maxVertical = Math.max(24, Math.floor((height - 48) / 2))
    const maxHorizontal = Math.max(24, Math.floor((width - 48) / 2))
    return {
      top: Math.min(topBase, maxVertical),
      right: Math.min(68, maxHorizontal),
      bottom: Math.min(64, maxVertical),
      left: Math.min(68, maxHorizontal),
    }
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
  }

  function isDarkThemeActive(): boolean {
    if (typeof document !== 'undefined') {
      const meta = document.head?.querySelector<HTMLMetaElement>(
        'meta[name="color-scheme"]',
      )
      const content = meta?.getAttribute('content')?.trim().toLowerCase()
      if (content === 'dark') return true
      if (content === 'light') return false
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches
    }
    return false
  }

  function createSvgIconElement(name: IconName, size = 14): SVGSVGElement {
    const def = ICONS[name]
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', def.viewBox)
    svg.setAttribute('width', String(size))
    svg.setAttribute('height', String(size))
    svg.setAttribute('fill', def.fill ?? 'none')
    svg.setAttribute('stroke', def.stroke ?? 'currentColor')
    if (def.strokeWidth !== undefined) {
      svg.setAttribute('stroke-width', String(def.strokeWidth))
    }
    if (def.strokeLinecap !== undefined) {
      svg.setAttribute('stroke-linecap', def.strokeLinecap)
    }
    if (def.strokeLinejoin !== undefined) {
      svg.setAttribute('stroke-linejoin', def.strokeLinejoin)
    }
    svg.setAttribute('aria-hidden', 'true')
    for (const shape of def.shapes) {
      const node = document.createElementNS(SVG_NS, shape.type)
      if (shape.d !== undefined) node.setAttribute('d', shape.d)
      if (shape.cx !== undefined) node.setAttribute('cx', String(shape.cx))
      if (shape.cy !== undefined) node.setAttribute('cy', String(shape.cy))
      if (shape.r !== undefined) node.setAttribute('r', String(shape.r))
      if (shape.x !== undefined) node.setAttribute('x', String(shape.x))
      if (shape.y !== undefined) node.setAttribute('y', String(shape.y))
      if (shape.width !== undefined) {
        node.setAttribute('width', String(shape.width))
      }
      if (shape.height !== undefined) {
        node.setAttribute('height', String(shape.height))
      }
      if (shape.rx !== undefined) node.setAttribute('rx', String(shape.rx))
      if (shape.fill !== undefined) node.setAttribute('fill', shape.fill)
      if (shape.stroke !== undefined) node.setAttribute('stroke', shape.stroke)
      if (shape.strokeWidth !== undefined) {
        node.setAttribute('stroke-width', String(shape.strokeWidth))
      }
      svg.append(node)
    }
    return svg
  }

  function resolveMapLibre(
    mod: MapLibreNamespace & { default?: MapLibreNamespace },
  ): MapLibreNamespace {
    return mod.default && typeof mod.default.Map === 'function'
      ? mod.default
      : mod
  }

  const uid = $props.id()
  const pinAnchorName = $derived(
    `--map-pin-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
  )
  const isOnline = $derived(Boolean(networkOnline))
  const isWritable = $derived(Boolean(canWrite))

  let ownStyle = $state<MapStyle>({ ...MAP_DEFAULT_STYLE })
  const activeStyle = $derived(externalStyle ?? ownStyle)

  const pins = $derived(
    objects.filter((object): object is MapPinObject => object.kind === 'pin'),
  )
  const links = $derived(
    objects.filter(
      (object): object is MapLinkObject => object.kind === 'link',
    ),
  )
  const resolvedPins = $derived(
    pins.filter(
      (pin): pin is MapPinObject & { coordinates: { lat: number; lng: number } } =>
        pin.coordinates !== null,
    ),
  )
  const unplacedPins = $derived(pins.filter((pin) => pin.coordinates === null))
  const viewportFit = $derived(mapBoundsForPins(pins))
  const boundsSignature = $derived(
    resolvedPins
      .map((pin) => `${pin.id}:${pin.coordinates.lat},${pin.coordinates.lng}`)
      .join('|'),
  )

  let slotEl = $state<HTMLDivElement | null>(null)
  let cardEl = $state<HTMLElement | null>(null)
  let surfaceEl = $state<HTMLDivElement | null>(null)
  let viewportEl = $state<HTMLDivElement | null>(null)
  let mapContainer = $state<HTMLDivElement | null>(null)
  let expandButtonEl = $state<HTMLButtonElement | null>(null)
  let popoverRef = $state<MapPropertyPopover | null>(null)

  let entered = $state(false)
  let expanded = $state(false)
  let slotMinHeight = $state<number | null>(null)
  let heightDraft = $state<number | null>(null)
  let tool = $state<MapTool>('select')
  let selectedIds = $state<MapObjectId[]>([])
  let propertiesOpen = $state(false)
  let contextMenu = $state<MapContextMenuState | null>(null)
  let nextPanelCollapsed = $state(true)
  let linkStartPinId = $state<MapObjectId | null>(null)
  let pointerScreenPos = $state<ScreenPoint | null>(null)
  let unplacedMenuOpen = $state(false)
  let unplacedTriggerEl = $state<HTMLButtonElement | null>(null)
  let displayMenuOpen = $state(false)
  let displayTriggerEl = $state<HTMLButtonElement | null>(null)
  let localDisplayOverride = $state<Partial<MapDisplayConfig>>({})

  const persistedDisplay = $derived(normalizeMapDisplay(externalDisplay))
  const effectiveDisplay = $derived<MapDisplayConfig>(
    isWritable && ondisplaychange
      ? persistedDisplay
      : normalizeMapDisplay({ ...persistedDisplay, ...localDisplayOverride }),
  )
  const hasReaderDisplayOverride = $derived(
    !isWritable && !mapDisplaysEqual(effectiveDisplay, persistedDisplay),
  )
  const hasActiveDisplayCustomization = $derived(
    isWritable
      ? !isDefaultMapDisplay(effectiveDisplay)
      : hasReaderDisplayOverride,
  )

  let mapReady = $state(false)
  let styleReady = $state(false)
  let webglUnavailable = $state(false)
  let darkTheme = $state(isDarkThemeActive())
  let themeVersion = $state(0)
  let liveZoom = $state(DEFAULT_MAP_ZOOM)
  let liveBearing = $state(0)
  let livePitch = $state(0)
  let pinPoints = $state<Map<MapObjectId, ScreenPoint>>(new Map())

  function resolveActiveMapStyle(
    cfg: MapDisplayConfig,
    appDark: boolean,
  ): { styleSpec: ResolvedMapStyle; palette: MapThemePalette | null } {
    if (cfg.basemap === 'standard') {
      const effectiveDark =
        cfg.mapTheme === 'dark'
          ? true
          : cfg.mapTheme === 'light'
            ? false
            : appDark
      const themeElement =
        cfg.mapTheme === 'auto' || effectiveDark === appDark ? cardEl : null
      const mapTheme = readMapThemeFromElement(themeElement, effectiveDark)
      return {
        styleSpec: {
          key: `theme:${mapTheme.styleUrl}`,
          style: mapTheme.styleUrl,
          isRaster: false,
          isDark: effectiveDark,
        },
        palette: mapTheme.palette,
      }
    }
    return {
      styleSpec: resolveMapStyleSpec(cfg, appDark),
      palette: null,
    }
  }

  const showCompass = $derived(
    Math.abs(liveBearing) > 0.5 || Math.abs(livePitch) > 0.5,
  )

  let statusAnnouncement = $state('')
  let lastAnnouncement = ''
  let statusTimer: ReturnType<typeof setTimeout> | null = null

  // Offline quick-add form state
  let offlineAdding = $state(false)
  let offlineCoordsDraft = $state('')
  let offlineNameDraft = $state('')
  let offlineAddError = $state('')

  let mapInstance: MapLibreMap | null = null
  let mapLibreModuleRef: MapLibreNamespace | null = null
  let appliedStyleKey: string | null = null
  let appliedPaletteKey: string | null = null
  const originalLayerPaints: OriginalLayerPaints = new Map()
  let scaleControlRef: IControl | null = null
  let appliedScaleUnit: MapScaleUnit = 'none'
  let prevTilt3d: boolean | null = null
  let animatingExpand = false
  let destroyed = false
  let pendingStepZoom: number | null = null
  let activeStepToken = 0
  let startingZoomEase = false
  let syncingCamera = false
  let userControlledViewport = false
  let lastFittedSignature = ''
  let takenSelectKey = 0
  let collapseAttributionOnInteraction: (() => void) | null = null

  interface MarkerRecord {
    marker: MapLibreMarker
    el: HTMLButtonElement
    dragging: boolean
    lastVisualKey: string
  }
  const markerRecords = new Map<MapObjectId, MarkerRecord>()
  const draggingCoords = new Map<MapObjectId, { lat: number; lng: number }>()
  let recentlyDraggedPinId: MapObjectId | null = null

  const shownHeight = $derived(heightDraft ?? clampMapHeight(height))
  const canRenderInteractiveMap = $derived(isOnline && !webglUnavailable)
  const zoomScale = $derived(mapZoomToScale(liveZoom))
  const canZoomOut = $derived(liveZoom > MIN_MAP_ZOOM + 1e-6)
  const canZoomIn = $derived(liveZoom < MAX_MAP_ZOOM - 1e-6)

  const selectedObjects = $derived.by(() => {
    const set = new Set<string>(selectedIds)
    return objects.filter((object) => set.has(object.id))
  })

  const pendingLinkPreview = $derived.by(() => {
    if (!linkStartPinId || !pointerScreenPos) return null
    return {
      startId: linkStartPinId,
      pointer: pointerScreenPos,
      color: activeStyle.linkColor,
      strokeStyle: activeStyle.linkStrokeStyle,
      arrow: activeStyle.linkArrow,
    }
  })

  function announce(message: string): void {
    if (statusTimer) clearTimeout(statusTimer)
    let next = message
    if (next === lastAnnouncement) next += '\u00A0'
    lastAnnouncement = next
    statusAnnouncement = next
    statusTimer = setTimeout(() => {
      statusAnnouncement = ''
      statusTimer = null
    }, 2200)
  }

  function applyStylePatch(patch: Partial<MapStyle>): void {
    const next: MapStyle = { ...activeStyle, ...patch }
    ownStyle = next
    onstyle?.(next)
  }

  function syncProjectedPoints(): void {
    const instance = mapInstance
    if (!instance || typeof instance.project !== 'function') return
    const isGlobe = effectiveDisplay.projection === 'globe'
    const rawCenter = isGlobe ? instance.getCenter?.() : null
    const centerCoords =
      rawCenter &&
      Number.isFinite(rawCenter.lat) &&
      Number.isFinite(rawCenter.lng)
        ? { lat: rawCenter.lat, lng: rawCenter.lng }
        : null
    const next = new Map<MapObjectId, ScreenPoint>()
    for (const pin of resolvedPins) {
      const live = draggingCoords.get(pin.id) ?? pin.coordinates
      if (isGlobe) {
        const markerEl = markerRecords.get(pin.id)?.el
        if (markerEl?.classList.contains('maplibregl-marker-covered')) continue
        if (centerCoords && isGlobePointOccluded(centerCoords, live)) continue
      }
      const projected = instance.project([live.lng, live.lat])
      if (
        projected &&
        Number.isFinite(projected.x) &&
        Number.isFinite(projected.y)
      ) {
        next.set(pin.id, { x: projected.x, y: projected.y })
      }
    }
    pinPoints = next
  }

  function handleDisplayChange(patch: Partial<MapDisplayConfig>): void {
    entered = true
    if (isWritable && ondisplaychange) {
      ondisplaychange(patch)
    } else {
      localDisplayOverride = { ...localDisplayOverride, ...patch }
    }
  }

  function handleDisplayReset(): void {
    entered = true
    if (isWritable && ondisplaychange) {
      ondisplaychange({ ...DEFAULT_MAP_DISPLAY })
    } else {
      localDisplayOverride = {}
    }
  }

  function resetNorthAndTilt(): void {
    entered = true
    const instance = mapInstance
    if (!instance) return
    collapseAttributionOnInteraction?.()
    if (!prefersReducedMotion() && typeof instance.easeTo === 'function') {
      instance.easeTo({ bearing: 0, pitch: 0, duration: 220 })
    } else {
      instance.jumpTo?.({ bearing: 0, pitch: 0 })
    }
    liveBearing = 0
    livePitch = 0
    keepFocusInsideCard()
  }

  function findFirstSymbolLayerId(instance: MapLibreMap): string | undefined {
    const layers = instance.getStyle?.()?.layers ?? []
    for (const layer of layers) {
      if (layer.type === 'symbol') return layer.id
    }
    return undefined
  }

  function findVectorBuildingSource(instance: MapLibreMap): string | null {
    const style = instance.getStyle?.()
    const layers = style?.layers ?? []
    for (const layer of layers) {
      const sourceLayer = (layer as { 'source-layer'?: string })['source-layer']
      const source = (layer as { source?: string }).source
      if (sourceLayer === 'building' && typeof source === 'string') {
        return source
      }
    }
    const sources = style?.sources ?? {}
    if ('openmaptiles' in sources) return 'openmaptiles'
    return null
  }

  /**
   * FR-MAP-001, FR-MAP-012, FR-MAP-040–042: apply projection, sky, map labels,
   * 3D buildings, and 3D terrain/hillshade idempotently to the active style.
   */
  function applyStyleDecorations(
    instance: MapLibreMap,
    cfg: MapDisplayConfig,
    styleMeta: ResolvedMapStyle,
  ): void {
    try {
      instance.setProjection?.({ type: cfg.projection })
    } catch {
      // Ignore projection errors while style is mid-transition.
    }

    try {
      if (cfg.projection === 'globe') {
        instance.setSky?.({
          'atmosphere-blend': [
            'interpolate',
            ['linear'],
            ['zoom'],
            0,
            0.85,
            5,
            0.35,
            7,
            0,
          ],
        })
      } else {
        instance.setSky?.(undefined as never)
      }
    } catch {
      // Ignore on environments without sky support.
    }

    const layers = instance.getStyle?.()?.layers ?? []

    // Map labels (vector symbol layers or Esri satellite reference overlay).
    if (cfg.basemap === 'satellite') {
      if (instance.getLayer?.(SATELLITE_LABELS_LAYER_ID)) {
        instance.setLayoutProperty?.(
          SATELLITE_LABELS_LAYER_ID,
          'visibility',
          cfg.labels ? 'visible' : 'none',
        )
      }
    } else if (!styleMeta.isRaster) {
      const visibility = cfg.labels ? 'visible' : 'none'
      for (const layer of layers) {
        if (layer.type === 'symbol') {
          instance.setLayoutProperty?.(layer.id, 'visibility', visibility)
        }
      }
    }

    // 3D buildings (vector styles only; flat 2D hides all fill-extrusion layers).
    if (!styleMeta.isRaster) {
      let hasExtrusionLayer = false
      for (const layer of layers) {
        if (layer.type === 'fill-extrusion') {
          hasExtrusionLayer = true
          instance.setLayoutProperty?.(
            layer.id,
            'visibility',
            cfg.buildings3d ? 'visible' : 'none',
          )
        }
      }
      if (cfg.buildings3d && !hasExtrusionLayer && !instance.getLayer?.(BUILDINGS_3D_LAYER_ID)) {
        const buildingSource = findVectorBuildingSource(instance)
        if (buildingSource && typeof instance.addLayer === 'function') {
          try {
            instance.addLayer(
              {
                id: BUILDINGS_3D_LAYER_ID,
                source: buildingSource,
                'source-layer': 'building',
                type: 'fill-extrusion',
                minzoom: 14,
                paint: {
                  'fill-extrusion-color': styleMeta.isDark
                    ? '#434b5c'
                    : '#d6d9e0',
                  'fill-extrusion-height': [
                    'coalesce',
                    ['get', 'render_height'],
                    10,
                  ],
                  'fill-extrusion-base': [
                    'coalesce',
                    ['get', 'render_min_height'],
                    0,
                  ],
                  'fill-extrusion-opacity': 0.72,
                },
              },
              findFirstSymbolLayerId(instance),
            )
          } catch {
            // Style source may lack building extrusions.
          }
        }
      }
    }

    // 3D terrain + hillshade via keyless AWS Open Data Terrarium DEM.
    if (cfg.terrain) {
      try {
        if (
          !instance.getSource?.(TERRARIUM_DEM_SOURCE_ID) &&
          typeof instance.addSource === 'function'
        ) {
          instance.addSource(TERRARIUM_DEM_SOURCE_ID, {
            type: 'raster-dem',
            tiles: [TERRARIUM_DEM_TILE_URL],
            tileSize: 256,
            maxzoom: 15,
            encoding: 'terrarium',
            attribution: TERRARIUM_ATTRIBUTION,
          })
        }
        if (
          !instance.getLayer?.(TERRARIUM_HILLSHADE_LAYER_ID) &&
          typeof instance.addLayer === 'function'
        ) {
          const beforeLayerId =
            findFirstSymbolLayerId(instance) ??
            (instance.getLayer?.(SATELLITE_LABELS_LAYER_ID)
              ? SATELLITE_LABELS_LAYER_ID
              : undefined)
          instance.addLayer(
            {
              id: TERRARIUM_HILLSHADE_LAYER_ID,
              type: 'hillshade',
              source: TERRARIUM_DEM_SOURCE_ID,
              paint: {
                'hillshade-exaggeration': styleMeta.isRaster ? 0.25 : 0.35,
              },
            },
            beforeLayerId,
          )
        }
        instance.setTerrain?.({
          source: TERRARIUM_DEM_SOURCE_ID,
          exaggeration: 1.25,
        })
      } catch {
        // Ignore DEM attachment errors in mock/headless WebGL environments.
      }
    } else {
      try {
        if (instance.getTerrain?.()) {
          instance.setTerrain?.(null)
        }
        if (instance.getLayer?.(TERRARIUM_HILLSHADE_LAYER_ID)) {
          instance.removeLayer?.(TERRARIUM_HILLSHADE_LAYER_ID)
        }
        if (instance.getSource?.(TERRARIUM_DEM_SOURCE_ID)) {
          instance.removeSource?.(TERRARIUM_DEM_SOURCE_ID)
        }
      } catch {
        // Ignore cleanup errors if style was swapped.
      }
    }
  }

  // FR-MAP-032: frame the camera so every resolved child object fits inside
  // the viewport with padding clear of floating controls.
  function fitToChildren(animate: boolean): void {
    const instance = mapInstance
    if (!instance) return
    const fit = viewportFit
    const duration = animate && !prefersReducedMotion() ? 260 : 0
    activeStepToken += 1
    pendingStepZoom = null
    syncingCamera = true
    try {
      if (fit.kind === 'bounds' && typeof instance.fitBounds === 'function') {
        instance.fitBounds(fit.bounds, {
          padding: fitPadding(),
          maxZoom: fit.maxZoom,
          duration,
        })
      } else {
        const center: [number, number] =
          fit.kind === 'bounds'
            ? [
                (fit.bounds[0][0] + fit.bounds[1][0]) / 2,
                (fit.bounds[0][1] + fit.bounds[1][1]) / 2,
              ]
            : fit.center
        const zoom = fit.kind === 'bounds' ? DEFAULT_MAP_ZOOM : fit.zoom
        if (duration > 0 && typeof instance.easeTo === 'function') {
          instance.easeTo({
            center,
            zoom,
            bearing: 0,
            pitch: 0,
            duration,
          })
        } else {
          instance.jumpTo({
            center,
            zoom,
            bearing: 0,
            pitch: 0,
          })
        }
      }
      liveZoom = instance.getZoom()
      lastFittedSignature = boundsSignature
    } finally {
      syncingCamera = false
    }
    syncProjectedPoints()
  }

  function keepFocusInsideCard(): void {
    queueMicrotask(() => {
      if (destroyed || !cardEl) return
      const active = document.activeElement
      if (!(active instanceof Node && cardEl.contains(active))) {
        surfaceEl?.focus({ preventScroll: true })
      }
    })
  }

  // FR-MAP-038: close floating menus, inspectors, and popovers when the user
  // manually pans, zooms, or refits the map viewport.
  function closeFloatingMenus(): void {
    contextMenu = null
    propertiesOpen = false
    unplacedMenuOpen = false
    displayMenuOpen = false
    nextPanelCollapsed = true
  }

  function stepMapZoom(direction: 1 | -1): void {
    entered = true
    closeFloatingMenus()
    const instance = mapInstance
    if (!instance) return
    userControlledViewport = true
    collapseAttributionOnInteraction?.()
    const currentZoom = instance.getZoom()
    const baseZoom = pendingStepZoom ?? Math.round(currentZoom)
    const nextZoom = clampMapZoom(baseZoom + direction)
    if (
      pendingStepZoom === null &&
      nextZoom === Math.round(currentZoom) &&
      Math.abs(nextZoom - currentZoom) < 1e-6
    ) {
      return
    }
    const token = ++activeStepToken
    pendingStepZoom = nextZoom
    liveZoom = nextZoom
    if (!prefersReducedMotion() && typeof instance.easeTo === 'function') {
      startingZoomEase = true
      try {
        instance.easeTo(
          { zoom: nextZoom, duration: 180, easeId: 'map-zoom-step' },
          { mapZoomStepToken: token },
        )
      } finally {
        startingZoomEase = false
      }
    } else {
      instance.jumpTo({ zoom: nextZoom })
    }
    if (nextZoom === MIN_MAP_ZOOM || nextZoom === MAX_MAP_ZOOM) {
      keepFocusInsideCard()
    }
  }

  function resetMapZoom(): void {
    entered = true
    closeFloatingMenus()
    const instance = mapInstance
    if (!instance) return
    userControlledViewport = true
    collapseAttributionOnInteraction?.()
    const targetZoom = DEFAULT_MAP_ZOOM
    if (
      pendingStepZoom === null &&
      Math.abs(instance.getZoom() - targetZoom) < 1e-6
    ) {
      return
    }
    const token = ++activeStepToken
    pendingStepZoom = targetZoom
    liveZoom = targetZoom
    if (!prefersReducedMotion() && typeof instance.easeTo === 'function') {
      startingZoomEase = true
      try {
        instance.easeTo(
          { zoom: targetZoom, duration: 180, easeId: 'map-zoom-step' },
          { mapZoomStepToken: token },
        )
      } finally {
        startingZoomEase = false
      }
    } else {
      instance.jumpTo({ zoom: targetZoom })
    }
  }

  function handleZoomControlClick(event: MouseEvent): void {
    event.stopPropagation()
    entered = true
    keepFocusInsideCard()
  }

  function fitAllPins(): void {
    entered = true
    closeFloatingMenus()
    collapseAttributionOnInteraction?.()
    userControlledViewport = false
    fitToChildren(true)
  }

  function handleFitClick(event: MouseEvent): void {
    event.preventDefault()
    event.stopPropagation()
    fitAllPins()
    keepFocusInsideCard()
  }

  async function toggleExpanded(): Promise<void> {
    if (animatingExpand || (!expanded && !canRenderInteractiveMap)) return
    const rect = slotEl?.getBoundingClientRect() ?? cardEl?.getBoundingClientRect()
    const moves =
      rect !== undefined &&
      cardEl !== null &&
      typeof cardEl.animate === 'function' &&
      !prefersReducedMotion()
    const inPlace = {
      top: `${rect?.top ?? 0}px`,
      left: `${rect?.left ?? 0}px`,
      width: `${rect?.width ?? 0}px`,
      height: `${rect?.height ?? 0}px`,
      borderRadius: '8px',
    }
    const filling = {
      top: '0px',
      left: '0px',
      width: `${window.innerWidth}px`,
      height: `${window.innerHeight}px`,
      borderRadius: '0px',
    }
    const timing = { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }

    contextMenu = null
    displayMenuOpen = false
    nextPanelCollapsed = true
    if (!expanded) {
      slotMinHeight = rect && rect.height > 0 ? Math.round(rect.height) : null
      entered = true
      expanded = true
      await tick()
      if (destroyed) return
      mapInstance?.resize?.()
      if (!userControlledViewport) fitToChildren(false)
      else syncProjectedPoints()
      if (moves && cardEl) {
        const animation = cardEl.animate([inPlace, filling], timing)
        void animation.finished
          .catch(() => undefined)
          .finally(() => {
            if (!destroyed) {
              mapInstance?.resize?.()
              if (!userControlledViewport) fitToChildren(false)
              else syncProjectedPoints()
            }
          })
      }
    } else {
      if (moves && cardEl) {
        animatingExpand = true
        try {
          await cardEl.animate([filling, inPlace], timing).finished
        } catch {
          // Interrupted animation still returns cleanly to the page.
        }
        animatingExpand = false
      }
      if (destroyed) return
      expanded = false
      slotMinHeight = null
      await tick()
      if (destroyed) return
      mapInstance?.resize?.()
      if (!userControlledViewport) fitToChildren(false)
      else syncProjectedPoints()
    }
    expandButtonEl?.focus({ preventScroll: true })
  }

  function normalizeWheelDeltaY(event: WheelEvent): number {
    if (event.deltaMode === 1) return event.deltaY * WHEEL_LINE_HEIGHT_PX
    if (event.deltaMode === 2) return event.deltaY * WHEEL_PAGE_HEIGHT_PX
    return event.deltaY
  }

  function handleCardWheel(event: WheelEvent): void {
    const command = event.ctrlKey || event.metaKey
    if (!expanded && !command) return
    const instance = mapInstance
    if (!instance || !canRenderInteractiveMap) return
    const target =
      event.target instanceof Element
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null
    if (
      target?.closest(
        '.map-panel, .map-menu, .map-link-form, .map-unplaced-popover, .map-display-popover',
      )
    ) {
      return
    }
    const inViewport = Boolean(
      target?.closest('.map-card-viewport') ||
        (mapContainer && target && mapContainer.contains(target)),
    )
    if (command) {
      if (!entered && !expanded && !inViewport) return
    } else if (!inViewport) {
      return
    }

    event.preventDefault()
    closeFloatingMenus()
    userControlledViewport = true
    pendingStepZoom = null
    collapseAttributionOnInteraction?.()

    const normalizedDelta = normalizeWheelDeltaY(event)
    if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0) return

    const currentZoom = instance.getZoom()
    const rawDelta = -normalizedDelta * WHEEL_ZOOM_SENSITIVITY
    const zoomDelta = Math.max(
      -MAX_WHEEL_ZOOM_DELTA,
      Math.min(MAX_WHEEL_ZOOM_DELTA, rawDelta),
    )
    const nextZoom = Math.min(
      MAX_MAP_ZOOM,
      Math.max(MIN_MAP_ZOOM, currentZoom + zoomDelta),
    )
    if (Math.abs(nextZoom - currentZoom) < 1e-6) return

    let around: ReturnType<MapLibreMap['unproject']> | undefined
    if (
      effectiveDisplay.projection !== 'globe' &&
      inViewport &&
      mapContainer &&
      typeof instance.unproject === 'function'
    ) {
      const rect = mapContainer.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const x = event.clientX - rect.left
        const y = event.clientY - rect.top
        if (x >= 0 && x <= rect.width && y >= 0 && y <= rect.height) {
          around = instance.unproject([x, y])
        }
      }
    }

    liveZoom = nextZoom
    if (typeof instance.easeTo === 'function') {
      instance.easeTo({
        zoom: nextZoom,
        ...(around ? { around } : {}),
        duration: 0,
      })
    } else {
      instance.jumpTo({ zoom: nextZoom })
    }
    syncProjectedPoints()
  }

  function wheelAction(node: HTMLElement) {
    node.addEventListener('wheel', handleCardWheel, { passive: false })
    return {
      destroy: () => node.removeEventListener('wheel', handleCardWheel),
    }
  }

  // Height resize drag (FR-MAP-026).
  let heightDrag: { pointerId: number; startY: number; startHeight: number } | null =
    null

  function startHeightDrag(event: PointerEvent): void {
    if (!isWritable || expanded || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const target = event.currentTarget as HTMLElement
    target.setPointerCapture?.(event.pointerId)
    heightDrag = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: shownHeight,
    }
  }

  function moveHeightDrag(event: PointerEvent): void {
    if (!heightDrag || event.pointerId !== heightDrag.pointerId) return
    heightDraft = clampMapHeight(
      heightDrag.startHeight + (event.clientY - heightDrag.startY),
    )
    mapInstance?.resize?.()
    syncProjectedPoints()
  }

  function endHeightDrag(event: PointerEvent): void {
    if (!heightDrag || event.pointerId !== heightDrag.pointerId) return
    const nextHeight = heightDraft
    heightDrag = null
    heightDraft = null
    if (nextHeight !== null && nextHeight !== height) {
      onheight?.(nextHeight)
    }
    mapInstance?.resize?.()
    syncProjectedPoints()
  }

  function chooseTool(next: MapTool): void {
    if (!isWritable) return
    const wasSame = tool === next
    entered = true
    tool = next
    recentlyDraggedPinId = null
    linkStartPinId = null
    pointerScreenPos = null
    contextMenu = null
    unplacedMenuOpen = false
    if (next === 'pin' || next === 'link') {
      selectedIds = []
      propertiesOpen = false
      // FR-MAP-036: 1st press activates tool with last preset (popup closed);
      // 2nd press opens anchored preset popup; 3rd press closes it keeping settings.
      nextPanelCollapsed = wasSame ? !nextPanelCollapsed : true
    } else {
      nextPanelCollapsed = true
    }
  }

  function startLinkFromPin(pinId: MapObjectId): void {
    if (!isWritable) return
    entered = true
    tool = 'link'
    linkStartPinId = pinId
    selectedIds = [pinId]
    propertiesOpen = false
    nextPanelCollapsed = true
    contextMenu = null
    unplacedMenuOpen = false
    announce('Click another pin to create a link.')
  }

  // FR-MAP-038: gently pan the map viewport when opening a pin's anchored
  // inspector if the pin is obscured by map chrome or lacks room beside it in
  // the viewport for both the pin and inspector to sit cleanly side-by-side.
  function panPinIntoInspectorView(pin: MapPinObject): void {
    const instance = mapInstance
    const card = cardEl
    if (
      !instance ||
      !card ||
      !pin.coordinates ||
      typeof instance.project !== 'function' ||
      typeof instance.panBy !== 'function'
    ) {
      return
    }
    const cardRect = card.getBoundingClientRect()
    if (cardRect.width <= 0 || cardRect.height <= 0) return
    const pt = instance.project([pin.coordinates.lng, pin.coordinates.lat])
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return

    const panelNeed = 260 + 28
    const topSafe = isWritable ? 76 : 44
    const bottomSafe = 68
    const minPinX = 44
    const maxPinX = Math.max(minPinX, cardRect.width - 44)
    const minPinY = Math.min(topSafe, cardRect.height / 2)
    const maxPinY = Math.max(minPinY, cardRect.height - bottomSafe)

    let targetX = Math.max(minPinX, Math.min(maxPinX, pt.x))
    const pinScreenX = cardRect.left + targetX
    const rightRoom = window.innerWidth - 8 - pinScreenX
    const leftRoom = pinScreenX - 8
    if (rightRoom < panelNeed && leftRoom < panelNeed) {
      const preferRightX = window.innerWidth - 8 - panelNeed - cardRect.left
      if (preferRightX >= minPinX && preferRightX <= maxPinX) {
        targetX = preferRightX
      } else {
        const preferLeftX = 8 + panelNeed - cardRect.left
        if (preferLeftX >= minPinX && preferLeftX <= maxPinX) {
          targetX = preferLeftX
        }
      }
    }

    const targetY = Math.max(minPinY, Math.min(maxPinY, pt.y))
    // panBy([dx, dy]) moves the camera center by (dx, dy), shifting points by (-dx, -dy).
    const dx = Math.round(pt.x - targetX)
    const dy = Math.round(pt.y - targetY)
    if (Math.abs(dx) <= 4 && Math.abs(dy) <= 4) return
    instance.panBy([dx, dy], {
      duration: prefersReducedMotion() ? 0 : 220,
    })
  }

  function handlePinClick(pin: MapPinObject, additive: boolean): void {
    if (recentlyDraggedPinId === pin.id) return
    entered = true
    contextMenu = null
    unplacedMenuOpen = false
    nextPanelCollapsed = true
    collapseAttributionOnInteraction?.()

    if (isWritable && tool === 'link') {
      if (!linkStartPinId) {
        linkStartPinId = pin.id
        selectedIds = [pin.id]
        announce('Click another pin to connect.')
        return
      }
      if (linkStartPinId === pin.id) {
        linkStartPinId = null
        pointerScreenPos = null
        return
      }
      const start = linkStartPinId
      linkStartPinId = null
      pointerScreenPos = null
      tool = 'select'
      void oncreatelink?.({
        start,
        end: pin.id,
        color: activeStyle.linkColor,
        stroke_style: activeStyle.linkStrokeStyle,
        arrow: activeStyle.linkArrow,
      }).then((createdId) => {
        if (createdId && !destroyed) {
          selectedIds = [createdId]
          propertiesOpen = true
          announce('Pins linked.')
        }
      })
      return
    }

    if (additive) {
      selectedIds = selectedIds.includes(pin.id)
        ? selectedIds.filter((id) => id !== pin.id)
        : [...selectedIds, pin.id]
      propertiesOpen = selectedIds.length > 0
      return
    }
    selectedIds = [pin.id]
    propertiesOpen = true
    panPinIntoInspectorView(pin)
  }

  function handleSelectLink(id: MapObjectId, additive: boolean): void {
    entered = true
    contextMenu = null
    unplacedMenuOpen = false
    nextPanelCollapsed = true
    linkStartPinId = null
    if (additive) {
      selectedIds = selectedIds.includes(id)
        ? selectedIds.filter((entry) => entry !== id)
        : [...selectedIds, id]
      propertiesOpen = selectedIds.length > 0
      surfaceEl?.focus({ preventScroll: true })
      return
    }
    selectedIds = [id]
    propertiesOpen = true
    surfaceEl?.focus({ preventScroll: true })
  }

  function closeContextMenu(restoreFocus = false): void {
    contextMenu = null
    if (restoreFocus) {
      surfaceEl?.focus({ preventScroll: true })
    }
  }

  function openContextMenuAt(id: MapObjectId, event: MouseEvent): void {
    if (!isWritable || !viewportEl) return
    entered = true
    if (!selectedIds.includes(id)) {
      selectedIds = [id]
    }
    propertiesOpen = false
    nextPanelCollapsed = true
    unplacedMenuOpen = false
    const rect = viewportEl.getBoundingClientRect()
    const x = Math.max(8, Math.min(event.clientX - rect.left, Math.max(8, rect.width - 208)))
    const y = Math.max(8, Math.min(event.clientY - rect.top, Math.max(8, rect.height - 40)))
    contextMenu = { x, y }
    void tick().then(() => popoverRef?.focusMenu())
  }

  function linkAnchor(property: MapLinkableProperty): string {
    return `[data-map="${CSS.escape(sectionId)}"] [data-map-link="${property}"]`
  }

  function addFromPage(): void {
    if (!isWritable || !onlink) return
    entered = true
    contextMenu = null
    displayMenuOpen = false
    nextPanelCollapsed = true
    unplacedMenuOpen = false
    const anchor = `[data-map="${CSS.escape(sectionId)}"] [data-map-add-page]`
    onlink(null, 'coordinates', anchor)
  }

  function handleLinkedSourceOpen(docId: DocumentId, property: string): void {
    if (!openDocumentReference) return
    if (expanded) {
      expanded = false
      slotMinHeight = null
    }
    openDocumentReference(docId, null, property)
  }

  function legacyCopyText(text: string): boolean {
    if (typeof document.execCommand !== 'function') return false
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    const field = document.createElement('textarea')
    field.value = text
    field.setAttribute('readonly', '')
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0'
    document.body.append(field)
    field.select()
    try {
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      field.remove()
      previousFocus?.focus({ preventScroll: true })
    }
  }

  async function writeClipboardText(text: string): Promise<boolean> {
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.clipboard?.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return legacyCopyText(text)
      }
    }
    return legacyCopyText(text)
  }

  async function copyPinCoordinates(pin: MapPinObject): Promise<void> {
    if (!pin.coordinates) return
    const text = formatDecimalCoordinates(
      pin.coordinates.lat,
      pin.coordinates.lng,
    )
    const ok = await writeClipboardText(text)
    announce(ok ? 'Coordinates copied' : 'Copy failed')
  }

  function handleDuplicateSelected(): void {
    if (!isWritable || selectedIds.length === 0 || !onduplicate) return
    void onduplicate([...selectedIds]).then((created) => {
      if (created.length > 0 && !destroyed) {
        selectedIds = created
      }
    })
  }

  function handleRemoveSelected(): void {
    if (!isWritable || selectedIds.length === 0 || !onremove) return
    const toRemove = [...selectedIds]
    selectedIds = []
    propertiesOpen = false
    contextMenu = null
    onremove(toRemove)
    keepFocusInsideCard()
  }

  function handleMapChange(
    changes: MapChange[],
    options?: { fit?: boolean },
  ): void {
    onchange?.(changes)
    if (options?.fit) {
      userControlledViewport = false
      void tick().then(() => {
        if (!destroyed && mapReady) fitToChildren(true)
      })
    }
  }

  function handleViewportPointerMove(event: PointerEvent): void {
    if (!linkStartPinId || !viewportEl) return
    const rect = viewportEl.getBoundingClientRect()
    pointerScreenPos = {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    }
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false
    const editable = target.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"]',
    )
    if (!editable) return false
    // Never treat an ancestor ProseMirror [contenteditable="true"] wrapping the
    // map block widget as an editable field inside the map (FR-MAP-018, FR-MAP-022).
    if (cardEl && !cardEl.contains(editable)) return false
    return true
  }

  function hasOpenDismissibleOverlay(): boolean {
    if (typeof document === 'undefined') return false
    try {
      return Boolean(
        document.querySelector(
          'dialog:modal, [popover]:not([popover="manual" i]):popover-open, .emoji-picker-popover, .map-link-form',
        ),
      )
    } catch {
      return Boolean(
        document.querySelector(
          'dialog:modal, .emoji-picker-popover, .map-link-form',
        ),
      )
    }
  }

  // FR-MAP-018, FR-MAP-022, FR-MAP-033: two-level keyboard entry (DR-0086)
  // matching CanvasBlock.
  function handleSurfaceKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return
    if (isEditableTarget(event.target)) return
    if (hasOpenDismissibleOverlay()) return

    if (!entered && !expanded) {
      if (event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        event.stopPropagation()
        entered = true
        surfaceEl?.focus({ preventScroll: true })
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        event.stopPropagation()
        onexit?.(-1, true)
        return
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        event.stopPropagation()
        onblockend?.()
        return
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        // Past the page's last block, ArrowDown lands on the trailing block caret
        // (DR-0086, matching canvasKeyboard.ts).
        if (
          onexit?.(event.key === 'ArrowUp' ? -1 : 1) === false &&
          (event.key === 'ArrowUp' || onblockend?.() !== true)
        ) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        return
      }
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (linkStartPinId) {
        linkStartPinId = null
        pointerScreenPos = null
        return
      }
      if (contextMenu) {
        contextMenu = null
        surfaceEl?.focus({ preventScroll: true })
        return
      }
      if (unplacedMenuOpen) {
        unplacedMenuOpen = false
        surfaceEl?.focus({ preventScroll: true })
        return
      }
      if (propertiesOpen) {
        propertiesOpen = false
        surfaceEl?.focus({ preventScroll: true })
        return
      }
      if ((tool === 'pin' || tool === 'link') && !nextPanelCollapsed) {
        nextPanelCollapsed = true
        surfaceEl?.focus({ preventScroll: true })
        return
      }
      if (tool !== 'select') {
        tool = 'select'
        surfaceEl?.focus({ preventScroll: true })
        return
      }
      if (selectedIds.length > 0) {
        selectedIds = []
        surfaceEl?.focus({ preventScroll: true })
        return
      }
      if (expanded) {
        void toggleExpanded()
        return
      }
      entered = false
      surfaceEl?.focus({ preventScroll: true })
      return
    }

    // While entered, plain/Shift arrow keys pan the map and never escape to
    // neighboring page blocks (DR-0086).
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight')
    ) {
      event.preventDefault()
      event.stopPropagation()
      const instance = mapInstance
      if (instance && typeof instance.panBy === 'function') {
        const step = event.shiftKey ? 240 : 80
        const dx =
          event.key === 'ArrowLeft'
            ? -step
            : event.key === 'ArrowRight'
              ? step
              : 0
        const dy =
          event.key === 'ArrowUp'
            ? -step
            : event.key === 'ArrowDown'
              ? step
              : 0
        closeFloatingMenus()
        userControlledViewport = true
        instance.panBy([dx, dy], {
          duration: prefersReducedMotion() ? 0 : 120,
        })
      }
      return
    }

    const mod = event.ctrlKey || event.metaKey
    if (mod && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      event.stopPropagation()
      selectedIds = objects.map((object) => object.id)
      propertiesOpen = selectedIds.length > 0
      return
    }
    if (!mod && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      event.stopPropagation()
      fitAllPins()
      return
    }
    if (!mod && !event.altKey && event.key.toLowerCase() === 'm') {
      event.preventDefault()
      event.stopPropagation()
      entered = true
      contextMenu = null
      unplacedMenuOpen = false
      nextPanelCollapsed = true
      displayMenuOpen = !displayMenuOpen
      return
    }
    if (!isWritable) return

    if (mod && event.key.toLowerCase() === 'd' && selectedIds.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      handleDuplicateSelected()
      return
    }
    if (
      (event.key === 'Delete' || event.key === 'Backspace') &&
      selectedIds.length > 0
    ) {
      event.preventDefault()
      event.stopPropagation()
      handleRemoveSelected()
      return
    }
    if (mod || event.altKey) return

    const lower = event.key.toLowerCase()
    if (lower === 'v' || event.key === '1') {
      event.preventDefault()
      chooseTool('select')
    } else if (lower === 'p' || event.key === '2') {
      event.preventDefault()
      chooseTool('pin')
    } else if (lower === 'l' || event.key === '3') {
      event.preventDefault()
      chooseTool('link')
    } else if (event.key === '4') {
      event.preventDefault()
      addFromPage()
    }
  }

  // Intercept Escape and entered map shortcuts inside the map card before outer
  // ProseMirror can swallow them (matching CanvasBlock's handleRootKeydown,
  // FR-MAP-022, FR-MAP-033).
  function handleCardKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) return
    if (event.isComposing || event.keyCode === 229) return
    if (isEditableTarget(event.target)) return
    if (hasOpenDismissibleOverlay()) return
    if (surfaceEl && event.target === surfaceEl) return
    if (event.key === 'Escape') {
      handleSurfaceKeydown(event)
      return
    }
    if (!entered && !expanded) return
    // Let toolbar and context menu keep their own arrow/Enter/Space semantics,
    // while still supporting Delete, Ctrl+D, Ctrl+A, and tool hotkeys across
    // non-editable controls inside the entered map card.
    if (
      event.target instanceof Element &&
      event.target.closest('[role="menu"]') !== null
    ) {
      return
    }
    if (
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight'
    ) {
      return
    }
    handleSurfaceKeydown(event)
  }

  let pointerInsideCard = false
  let pointerInsideTimer: ReturnType<typeof setTimeout> | null = null
  let focusOutTimer: ReturnType<typeof setTimeout> | null = null
  let lastFocusedInside: HTMLElement | null = null

  function clearPointerInsideCard(): void {
    pointerInsideCard = false
    if (pointerInsideTimer !== null) {
      clearTimeout(pointerInsideTimer)
      pointerInsideTimer = null
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener(
        'pointerup',
        scheduleClearPointerInsideCard,
        true,
      )
      window.removeEventListener(
        'pointercancel',
        scheduleClearPointerInsideCard,
        true,
      )
    }
  }

  function scheduleClearPointerInsideCard(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener(
        'pointerup',
        scheduleClearPointerInsideCard,
        true,
      )
      window.removeEventListener(
        'pointercancel',
        scheduleClearPointerInsideCard,
        true,
      )
    }
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer)
    pointerInsideTimer = setTimeout(clearPointerInsideCard, 0)
  }

  function markPointerInsideCard(): void {
    pointerInsideCard = true
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer)
    if (typeof window !== 'undefined') {
      window.addEventListener(
        'pointerup',
        scheduleClearPointerInsideCard,
        true,
      )
      window.addEventListener(
        'pointercancel',
        scheduleClearPointerInsideCard,
        true,
      )
    }
    pointerInsideTimer = setTimeout(clearPointerInsideCard, 1500)
  }

  function handleCardFocusIn(event: FocusEvent): void {
    if (event.target instanceof HTMLElement) {
      lastFocusedInside = event.target
    }
  }

  function handleCardPointerDownCapture(event: PointerEvent): void {
    markPointerInsideCard()
    if (event.pointerType !== 'touch') {
      entered = true
    }
  }

  function handleCardPointerUp(event: PointerEvent): void {
    if (event.pointerType === 'touch') {
      entered = true
    }
  }

  function isOwnedPortaledOverlay(target: EventTarget | null): boolean {
    if (!popoverRef?.isEmojiPickerOpen()) return false
    if (!(target instanceof Element)) return false
    return (
      target.closest('.emoji-picker-portal, .emoji-picker-popover') !== null
    )
  }

  function dismissCardPopups(): void {
    if (focusOutTimer !== null) {
      clearTimeout(focusOutTimer)
      focusOutTimer = null
    }
    nextPanelCollapsed = true
    propertiesOpen = false
    contextMenu = null
    unplacedMenuOpen = false
    displayMenuOpen = false
    if (!expanded) {
      entered = false
      // FR-MAP-048: reset active toolbar tool to Select and cancel any pending
      // link start when leaving an inline map card so returning with a click
      // does not inadvertently place a pin or start a link.
      if (tool !== 'select') tool = 'select'
      if (linkStartPinId !== null || pointerScreenPos !== null) {
        linkStartPinId = null
        pointerScreenPos = null
      }
    }
  }

  // FR-MAP-037: leaving the map card dismisses open popups and clears entered state.
  function handleCardFocusOut(event: FocusEvent): void {
    if (popoverRef?.isEmojiPickerOpen()) return
    const next = event.relatedTarget
    if (next instanceof Node) {
      if (cardEl?.contains(next)) return
      if (isOwnedPortaledOverlay(next)) return
      dismissCardPopups()
      return
    }
    if (pointerInsideCard) return
    const leftTarget = event.target instanceof Node ? event.target : null
    if (focusOutTimer !== null) clearTimeout(focusOutTimer)
    focusOutTimer = setTimeout(() => {
      focusOutTimer = null
      if (destroyed || !cardEl || pointerInsideCard) return
      if (popoverRef?.isEmojiPickerOpen()) return
      const active = document.activeElement
      if (active instanceof Node && cardEl.contains(active)) return
      if (isOwnedPortaledOverlay(active)) return
      if (
        (leftTarget && !leftTarget.isConnected) ||
        (lastFocusedInside && !lastFocusedInside.isConnected)
      ) {
        // A focused descendant was replaced or unmounted inside the card (e.g.
        // SearchPicker input swap or Unlink button removal); forget it so a
        // subsequent outside click/blur still dismisses popups cleanly.
        lastFocusedInside = null
        return
      }
      dismissCardPopups()
    }, 0)
  }

  // FR-MAP-037, FR-MAP-048: clicking anywhere outside the map card (including
  // non-focusable page background) dismisses open popups, clears inline
  // entered state, and resets the active toolbar tool to Select.
  $effect(() => {
    const hasOpenPopup =
      (isWritable &&
        (tool === 'pin' || tool === 'link') &&
        !nextPanelCollapsed) ||
      propertiesOpen ||
      contextMenu !== null ||
      unplacedMenuOpen ||
      displayMenuOpen
    if (!hasOpenPopup && (expanded || (!entered && tool === 'select'))) return
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && cardEl?.contains(target)) return
      if (isOwnedPortaledOverlay(target)) {
        markPointerInsideCard()
        return
      }
      if (popoverRef?.isEmojiPickerOpen()) {
        // First outside press unwinds only the nested EmojiPicker layer.
        return
      }
      clearPointerInsideCard()
      dismissCardPopups()
    }
    window.addEventListener('pointerdown', handleOutsidePointerDown, true)
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true)
    }
  })

  // Prune selection when objects are removed remotely or by undo.
  $effect(() => {
    const present = new Set<string>(objects.map((object) => object.id))
    const remaining = selectedIds.filter((id) => present.has(id))
    if (remaining.length !== selectedIds.length) {
      selectedIds = remaining
      if (remaining.length === 0) {
        propertiesOpen = false
        contextMenu = null
      }
    }
    if (linkStartPinId && !present.has(linkStartPinId)) {
      linkStartPinId = null
      pointerScreenPos = null
    }
  })

  // Apply external selection/fit requests (e.g., Add pin from page or Duplicate).
  $effect(() => {
    const request = selectRequest
    if (!request || request.key === takenSelectKey) return
    const present = new Set<string>(objects.map((object) => object.id))
    if (!request.ids.every((id) => present.has(id))) return
    untrack(() => {
      takenSelectKey = request.key
      selectedIds = [...request.ids]
      tool = 'select'
      nextPanelCollapsed = true
      contextMenu = null
      if (request.openProperties ?? request.ids.length === 1) {
        propertiesOpen = true
      }
      if (request.fit) {
        userControlledViewport = false
        if (mapReady) fitToChildren(true)
      }
    })
  })

  // Global Escape handler while expanded so Escape unwinds from anywhere inside
  // the full-screen map.
  $effect(() => {
    if (!expanded) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      if (event.isComposing || event.keyCode === 229) return
      if (hasOpenDismissibleOverlay()) return
      if (isEditableTarget(event.target)) return
      handleSurfaceKeydown(event)
    }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  })

  // Automatically exit full screen if going offline or losing WebGL.
  $effect(() => {
    if (!canRenderInteractiveMap && expanded) {
      expanded = false
      slotMinHeight = null
    }
  })

  // Reset writer tools when write permission is revoked.
  $effect(() => {
    if (!isWritable) {
      tool = 'select'
      linkStartPinId = null
      pointerScreenPos = null
      contextMenu = null
      offlineAdding = false
    }
  })

  // Track unmount & clear timers.
  $effect(() => {
    destroyed = false
    return () => {
      destroyed = true
      clearPointerInsideCard()
      if (focusOutTimer !== null) {
        clearTimeout(focusOutTimer)
        focusOutTimer = null
      }
      if (statusTimer) {
        clearTimeout(statusTimer)
        statusTimer = null
      }
    }
  })

  // FR-MAP-012: watch explicit <meta name="color-scheme"> and OS dark mode.
  $effect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    const card = cardEl
    darkTheme = isDarkThemeActive()
    const handleThemeChange = (): void => {
      darkTheme = isDarkThemeActive()
      themeVersion += 1
    }
    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    media?.addEventListener?.('change', handleThemeChange)
    window.addEventListener('planrs:theme-change', handleThemeChange)
    const headObserver =
      typeof MutationObserver !== 'undefined' && document.head
        ? new MutationObserver(handleThemeChange)
        : null
    headObserver?.observe(document.head, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['content', 'name'],
    })
    let cardObserver: MutationObserver | null = null
    if (card && typeof MutationObserver !== 'undefined') {
      cardObserver = new MutationObserver(handleThemeChange)
      cardObserver.observe(card, {
        attributes: true,
        attributeFilter: ['style', 'class'],
      })
    }
    return () => {
      media?.removeEventListener?.('change', handleThemeChange)
      window.removeEventListener('planrs:theme-change', handleThemeChange)
      headObserver?.disconnect()
      cardObserver?.disconnect()
    }
  })

  // FR-MAP-023: OSMF Attribution Guidelines collapsible attribution controller.
  function attachAttributionBehavior(
    instance: MapLibreMap,
    container: HTMLElement,
  ): { collapseOnInteraction: () => void; cleanup: () => void } {
    const attribEl = container.querySelector<HTMLDetailsElement>(
      '.maplibregl-ctrl-attrib',
    )
    const summaryEl = attribEl?.querySelector<HTMLElement>(
      '.maplibregl-ctrl-attrib-button',
    )
    if (!attribEl || !summaryEl) {
      return { collapseOnInteraction: () => {}, cleanup: () => {} }
    }

    let initialHoldActive = true
    let pinnedOpen = false
    let hovered = false
    let hoverActive = false
    let focused = false
    let focusActive = false
    let restoringSummaryFocus = false
    let initialTimerStarted = false
    let collapseTimer: ReturnType<typeof setTimeout> | null = null

    const clearCollapseTimer = (): void => {
      if (collapseTimer !== null) {
        clearTimeout(collapseTimer)
        collapseTimer = null
      }
    }

    const isExpanded = (): boolean =>
      initialHoldActive || pinnedOpen || hoverActive || focusActive

    const sync = (): void => {
      const show = isExpanded()
      attribEl.classList.add('maplibregl-compact')
      attribEl.classList.toggle('maplibregl-compact-show', show)
      attribEl.open = show
      summaryEl.setAttribute('aria-expanded', String(show))
    }

    const startInitialTimerIfReady = (): void => {
      if (initialTimerStarted || !initialHoldActive) return
      if (attribEl.classList.contains('maplibregl-attrib-empty')) return
      initialTimerStarted = true
      collapseTimer = setTimeout(() => {
        collapseTimer = null
        initialHoldActive = false
        sync()
      }, ATTRIBUTION_INITIAL_DISPLAY_MS)
    }

    const collapseOnInteraction = (): void => {
      if (syncingCamera) return
      clearCollapseTimer()
      initialHoldActive = false
      pinnedOpen = false
      sync()
    }

    const handlePointerEnter = (event: PointerEvent): void => {
      if (event.pointerType === 'touch') return
      hovered = true
      hoverActive = true
      sync()
    }

    const handlePointerLeave = (event: PointerEvent): void => {
      if (event.pointerType === 'touch') return
      hovered = false
      hoverActive = false
      sync()
    }

    const handleFocusIn = (): void => {
      focused = true
      if (!restoringSummaryFocus) focusActive = true
      sync()
    }

    const handleFocusOut = (event: FocusEvent): void => {
      const next = event.relatedTarget
      if (next instanceof Node && attribEl.contains(next)) return
      focused = false
      focusActive = false
      sync()
    }

    const handleSummaryClick = (event: MouseEvent): void => {
      event.preventDefault()
      event.stopImmediatePropagation()
      event.stopPropagation()
      const currentlyShown = isExpanded()
      clearCollapseTimer()
      if (initialHoldActive || pinnedOpen) {
        initialHoldActive = false
        pinnedOpen = false
        hoverActive = false
        focusActive = false
      } else if (!currentlyShown) {
        pinnedOpen = true
      } else if (event.detail > 0) {
        pinnedOpen = true
      } else {
        pinnedOpen = false
        hoverActive = false
        focusActive = false
      }
      sync()
    }

    const handleEscape = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      if (event.isComposing || event.keyCode === 229) return
      if (hasOpenDismissibleOverlay()) return
      if (!isExpanded() || (!hovered && !focused)) return
      event.preventDefault()
      event.stopPropagation()
      clearCollapseTimer()
      initialHoldActive = false
      pinnedOpen = false
      hoverActive = false
      focusActive = false
      const active = document.activeElement
      const focusWasInsideInner =
        active instanceof Node &&
        attribEl.contains(active) &&
        active !== summaryEl
      sync()
      if (focusWasInsideInner) {
        restoringSummaryFocus = true
        try {
          summaryEl.focus({ preventScroll: true })
        } finally {
          restoringSummaryFocus = false
        }
      }
    }

    const handleSourceOrStyleData = (): void => {
      startInitialTimerIfReady()
      if (!attribEl.classList.contains('maplibregl-attrib-empty')) sync()
    }

    attribEl.addEventListener('pointerenter', handlePointerEnter)
    attribEl.addEventListener('pointerleave', handlePointerLeave)
    attribEl.addEventListener('focusin', handleFocusIn)
    attribEl.addEventListener('focusout', handleFocusOut)
    summaryEl.addEventListener('click', handleSummaryClick, true)
    document.addEventListener('keydown', handleEscape, true)

    instance.on('dragstart', collapseOnInteraction)
    instance.on('drag', collapseOnInteraction)
    instance.on('zoomstart', collapseOnInteraction)
    instance.on('click', collapseOnInteraction)
    instance.on('styledata', handleSourceOrStyleData)
    instance.on('sourcedata', handleSourceOrStyleData)
    instance.on('load', handleSourceOrStyleData)

    sync()
    startInitialTimerIfReady()

    return {
      collapseOnInteraction,
      cleanup: () => {
        clearCollapseTimer()
        attribEl.removeEventListener('pointerenter', handlePointerEnter)
        attribEl.removeEventListener('pointerleave', handlePointerLeave)
        attribEl.removeEventListener('focusin', handleFocusIn)
        attribEl.removeEventListener('focusout', handleFocusOut)
        summaryEl.removeEventListener('click', handleSummaryClick, true)
        document.removeEventListener('keydown', handleEscape, true)
      },
    }
  }

  // FR-MAP-001, FR-MAP-011, FR-MAP-012: lazily load MapLibre GL only while online.
  $effect(() => {
    if (!isOnline) {
      mapReady = false
      styleReady = false
      webglUnavailable = false
      appliedStyleKey = null
      displayMenuOpen = false
      unplacedMenuOpen = false
      return
    }
    const container = mapContainer
    if (!container) return

    let cancelled = false
    let mountedMap: MapLibreMap | null = null
    let cleanupAttribution: (() => void) | null = null

    void Promise.all([
      import('maplibre-gl'),
      import('maplibre-gl/dist/maplibre-gl-worker.mjs?url'),
      import('maplibre-gl/dist/maplibre-gl.css'),
    ])
      .then(([maplibreModule, workerUrlModule]) => {
        if (cancelled) return
        const maplibregl = resolveMapLibre(
          maplibreModule as MapLibreNamespace & { default?: MapLibreNamespace },
        )
        const workerUrl = workerUrlModule?.default
        if (typeof workerUrl === 'string' && workerUrl !== '') {
          maplibregl.setWorkerUrl?.(workerUrl)
        }
        const initialFit = untrack(() => viewportFit)
        const initialCenter: [number, number] =
          initialFit.kind === 'bounds'
            ? [
                (initialFit.bounds[0][0] + initialFit.bounds[1][0]) / 2,
                (initialFit.bounds[0][1] + initialFit.bounds[1][1]) / 2,
              ]
            : initialFit.center
        const initialZoom =
          initialFit.kind === 'bounds' ? DEFAULT_MAP_ZOOM : initialFit.zoom
        const initialDisplay = untrack(() => effectiveDisplay)
        const initialActive = untrack(() =>
          resolveActiveMapStyle(initialDisplay, darkTheme),
        )
        const initialResolved = initialActive.styleSpec

        let instance: MapLibreMap
        try {
          instance = new maplibregl.Map({
            container,
            style: initialResolved.style,
            center: initialCenter,
            zoom: initialZoom,
            minZoom: MIN_MAP_ZOOM,
            maxZoom: MAX_MAP_ZOOM,
            pitch: initialDisplay.tilt3d ? 45 : 0,
            maxPitch: initialDisplay.tilt3d ? 60 : 0,
            dragRotate: initialDisplay.tilt3d,
            pitchWithRotate: initialDisplay.tilt3d,
            touchPitch: initialDisplay.tilt3d,
            scrollZoom: false,
            attributionControl: false,
          })

          if (initialDisplay.tilt3d) {
            instance.touchZoomRotate?.enableRotation?.()
          } else {
            instance.touchZoomRotate?.disableRotation?.()
          }

          const syncStyleDecorations = (): void => {
            styleReady = true
            originalLayerPaints.clear()
            appliedPaletteKey = null
            const cfg = untrack(() => effectiveDisplay)
            const active = untrack(() => resolveActiveMapStyle(cfg, darkTheme))
            applyStyleDecorations(instance, cfg, active.styleSpec)
            if (active.palette) {
              applyMapThemeToStyle(
                instance,
                active.palette,
                originalLayerPaints,
              )
              appliedPaletteKey = JSON.stringify(active.palette)
            }
            syncProjectedPoints()
          }
          instance.on('style.load', syncStyleDecorations)

          instance.addControl(
            new maplibregl.AttributionControl({ compact: true }),
            'bottom-right',
          )
          const attribution = attachAttributionBehavior(instance, container)
          cleanupAttribution = attribution.cleanup
          collapseAttributionOnInteraction = attribution.collapseOnInteraction
        } catch {
          if (!cancelled) {
            mapReady = false
            webglUnavailable = true
          }
          return
        }

        instance.on('dragstart', () => {
          if (!syncingCamera) userControlledViewport = true
          closeFloatingMenus()
        })

        instance.on('zoomstart', (event) => {
          if (
            event &&
            typeof event === 'object' &&
            'originalEvent' in event &&
            event.originalEvent
          ) {
            userControlledViewport = true
            closeFloatingMenus()
          }
        })

        instance.on('click', (event: MapMouseEvent) => {
          entered = true
          contextMenu = null
          unplacedMenuOpen = false
          displayMenuOpen = false
          nextPanelCollapsed = true
          if (isWritable && tool === 'pin' && oncreatepin) {
            const lat = roundCoordinate(clampLat(event.lngLat.lat))
            const lng = roundCoordinate(wrapLng(event.lngLat.lng))
            const currentStyle = activeStyle
            tool = 'select'
            void oncreatepin({
              coordinates: { lat, lng },
              icon: currentStyle.pinIcon,
              color: currentStyle.pinColor,
            }).then((createdId) => {
              if (createdId && !destroyed) {
                selectedIds = [createdId]
                propertiesOpen = true
                announce('Pin added.')
              }
            })
            return
          }
          if (linkStartPinId) {
            linkStartPinId = null
            pointerScreenPos = null
            return
          }
          selectedIds = []
          propertiesOpen = false
        })

        const syncView = (): void => {
          if (pendingStepZoom === null) {
            liveZoom = instance.getZoom()
          }
          liveBearing = instance.getBearing?.() ?? 0
          livePitch = instance.getPitch?.() ?? 0
          syncProjectedPoints()
        }
        instance.on('move', syncView)
        instance.on('zoom', syncView)
        instance.on('rotate', syncView)
        instance.on('pitch', syncView)
        instance.on('resize', syncView)
        instance.on('render', syncProjectedPoints)

        instance.on('zoomend', (event) => {
          const stepToken =
            event &&
            typeof event === 'object' &&
            'mapZoomStepToken' in event &&
            typeof event.mapZoomStepToken === 'number'
              ? event.mapZoomStepToken
              : undefined
          if (stepToken !== undefined && stepToken !== activeStepToken) return
          if (
            startingZoomEase &&
            pendingStepZoom !== null &&
            Math.abs(instance.getZoom() - pendingStepZoom) > 1e-6
          ) {
            return
          }
          pendingStepZoom = null
          liveZoom = instance.getZoom()
          syncProjectedPoints()
        })

        mountedMap = instance
        mapInstance = instance
        mapLibreModuleRef = maplibregl
        appliedStyleKey = initialResolved.key
        prevTilt3d = initialDisplay.tilt3d
        liveBearing = instance.getBearing?.() ?? 0
        livePitch = instance.getPitch?.() ?? (initialDisplay.tilt3d ? 45 : 0)
        pendingStepZoom = null
        userControlledViewport = false
        lastFittedSignature = ''
        styleReady =
          typeof instance.isStyleLoaded !== 'function' ||
          Boolean(instance.isStyleLoaded())
        mapReady = true
        webglUnavailable = false

        // Apply initial content-driven viewport fit immediately (FR-MAP-032).
        fitToChildren(false)
      })
      .catch(() => {
        if (!cancelled) {
          mapReady = false
          webglUnavailable = true
        }
      })

    return () => {
      cancelled = true
      mapReady = false
      styleReady = false
      appliedStyleKey = null
      appliedPaletteKey = null
      originalLayerPaints.clear()
      prevTilt3d = null
      if (scaleControlRef && mountedMap) {
        try {
          mountedMap.removeControl?.(scaleControlRef)
        } catch {
          // Map already tearing down.
        }
      }
      scaleControlRef = null
      appliedScaleUnit = 'none'
      pendingStepZoom = null
      cleanupAttribution?.()
      cleanupAttribution = null
      for (const record of markerRecords.values()) {
        record.marker.remove?.()
      }
      markerRecords.clear()
      draggingCoords.clear()
      pinPoints = new Map()
      if (mountedMap) {
        mountedMap.remove()
      }
      if (mapInstance === mountedMap) {
        mapInstance = null
        mapLibreModuleRef = null
        collapseAttributionOnInteraction = null
      }
    }
  })

  // Keep MapLibre sized across layout changes.
  $effect(() => {
    if (!mapReady || !mapContainer || typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(() => {
      mapInstance?.resize?.()
      if (!userControlledViewport) fitToChildren(false)
      else syncProjectedPoints()
    })
    observer.observe(mapContainer)
    return () => observer.disconnect()
  })

  // Switch vector/raster basemap, light/dark tone, and semantic theme palette
  // reactively when color scheme, active theme tokens, or display options
  // change (FR-MAP-012, FR-MAP-040, FR-MAP-042).
  $effect(() => {
    void themeVersion
    if (!mapReady || !mapInstance) return
    const active = resolveActiveMapStyle(effectiveDisplay, darkTheme)
    if (active.styleSpec.key !== appliedStyleKey) {
      originalLayerPaints.clear()
      appliedStyleKey = active.styleSpec.key
      appliedPaletteKey = null
      styleReady = false
      mapInstance.setStyle(active.styleSpec.style)
      return
    }
    if (active.palette) {
      const nextPaletteKey = JSON.stringify(active.palette)
      if (nextPaletteKey === appliedPaletteKey) return
      applyMapThemeToStyle(mapInstance, active.palette, originalLayerPaints)
      appliedPaletteKey = nextPaletteKey
    }
  })

  // Apply projection, labels, 3D buildings, and 3D terrain reactively without
  // reloading the basemap when only overlay knobs change (FR-MAP-043–045).
  $effect(() => {
    if (!mapReady || !styleReady || !mapInstance) return
    const cfg = effectiveDisplay
    const active = resolveActiveMapStyle(cfg, darkTheme)
    applyStyleDecorations(mapInstance, cfg, active.styleSpec)
    syncProjectedPoints()
  })

  // Toggle 3D tilt & rotate interaction and animate pitch smoothly (FR-MAP-044).
  $effect(() => {
    if (!mapReady || !mapInstance) return
    const enabled = effectiveDisplay.tilt3d
    mapInstance.setMaxPitch?.(enabled ? 60 : 0)
    if (enabled) {
      mapInstance.dragRotate?.enable?.()
      mapInstance.touchPitch?.enable?.()
      mapInstance.touchZoomRotate?.enableRotation?.()
    } else {
      mapInstance.dragRotate?.disable?.()
      mapInstance.touchPitch?.disable?.()
      mapInstance.touchZoomRotate?.disableRotation?.()
    }
    if (prevTilt3d !== null && prevTilt3d !== enabled) {
      const currentPitch = mapInstance.getPitch?.() ?? livePitch
      if (enabled && currentPitch < 5) {
        if (!prefersReducedMotion() && typeof mapInstance.easeTo === 'function') {
          mapInstance.easeTo({ pitch: 45, duration: 240 })
        } else {
          mapInstance.jumpTo?.({ pitch: 45 })
        }
        livePitch = 45
      } else if (!enabled && (currentPitch > 0.5 || Math.abs(liveBearing) > 0.5)) {
        if (!prefersReducedMotion() && typeof mapInstance.easeTo === 'function') {
          mapInstance.easeTo({ pitch: 0, bearing: 0, duration: 200 })
        } else {
          mapInstance.jumpTo?.({ pitch: 0, bearing: 0 })
        }
        livePitch = 0
        liveBearing = 0
      }
    }
    prevTilt3d = enabled
  })

  // Mount/remove MapLibre ScaleControl reactively (FR-MAP-045).
  $effect(() => {
    const instance = mapInstance
    const maplibregl = mapLibreModuleRef
    if (!mapReady || !instance || !maplibregl) return
    const unit = effectiveDisplay.scale
    if (unit === appliedScaleUnit) return
    if (scaleControlRef) {
      try {
        instance.removeControl?.(scaleControlRef)
      } catch {
        // Ignore if already detached.
      }
      scaleControlRef = null
    }
    appliedScaleUnit = unit
    if (unit !== 'none' && typeof maplibregl.ScaleControl === 'function') {
      const ctrl = new maplibregl.ScaleControl({ unit, maxWidth: 112 })
      instance.addControl(ctrl, 'bottom-right')
      scaleControlRef = ctrl
    }
  })

  // Re-fit viewport automatically when children change while the user has not
  // manually panned/zoomed away (FR-MAP-032).
  $effect(() => {
    if (!mapReady || !mapInstance) return
    const sig = boundsSignature
    if (userControlledViewport) {
      syncProjectedPoints()
      return
    }
    if (sig !== lastFittedSignature) {
      fitToChildren(false)
    } else {
      syncProjectedPoints()
    }
  })

  function renderPinMarkerDom(
    el: HTMLButtonElement,
    pin: MapPinObject,
    isSelected: boolean,
    isSingleSelected: boolean,
    isLinkSource: boolean,
    isDraggable: boolean,
    showLabel: boolean,
  ): void {
    const hasLinkedProp = Object.keys(pin.links).length > 0
    // Preserve MapLibre's `.maplibregl-marker` / `.maplibregl-marker-draggable`
    // positioning classes rather than overwriting `el.className`.
    el.classList.add('map-pin-marker')
    el.classList.toggle('selected', isSelected)
    el.classList.toggle('link-source', isLinkSource)
    el.classList.toggle('draggable', isDraggable)
    el.dataset.mapPinId = pin.id
    el.dataset.mapColor = pin.color
    el.style.setProperty('--map-pin-bg', mapColorCss(pin.color))
    if (isSingleSelected) {
      el.style.setProperty('anchor-name', pinAnchorName)
    } else {
      el.style.removeProperty('anchor-name')
    }
    el.setAttribute(
      'aria-label',
      pin.name
        ? `Pin: ${pin.name}`
        : pin.coordinates
          ? `Pin at ${formatCoordinates(pin.coordinates.lat, pin.coordinates.lng)}`
          : 'Map pin',
    )
    el.setAttribute('aria-pressed', String(isSelected))
    el.setAttribute('title', pin.name || 'Map pin')

    el.replaceChildren()

    const body = document.createElement('span')
    body.className = 'map-pin-body'

    const pinSvg = document.createElementNS(SVG_NS, 'svg')
    pinSvg.setAttribute('class', 'map-pin-shape')
    pinSvg.setAttribute('viewBox', '0 0 38 47')
    pinSvg.setAttribute('width', '38')
    pinSvg.setAttribute('height', '47')
    pinSvg.setAttribute('aria-hidden', 'true')
    const pinPath = 'M19 42 L7.89 27.52 A14 14 0 1 1 30.11 27.52 Z'
    for (const cls of [
      'map-pin-selection-ring',
      'map-pin-border',
      'map-pin-fill',
    ]) {
      const path = document.createElementNS(SVG_NS, 'path')
      path.setAttribute('class', cls)
      path.setAttribute('d', pinPath)
      pinSvg.append(path)
    }
    body.append(pinSvg)

    const head = document.createElement('span')
    head.className = 'map-pin-head'
    const iconWrap = document.createElement('span')
    iconWrap.className = 'map-pin-glyph'
    const builtinIcon = builtinMapPinIconName(pin.icon)
    if (builtinIcon) {
      // FR-MAP-049: size curated 16x16 pin icons to fill the 28px pin head legibly.
      iconWrap.append(createSvgIconElement(builtinIcon, 20))
    } else {
      iconWrap.classList.add('is-emoji')
      iconWrap.textContent = pin.icon
    }
    head.append(iconWrap)

    if (hasLinkedProp) {
      const linkDot = document.createElement('span')
      linkDot.className = 'map-pin-linked-dot'
      linkDot.setAttribute('aria-hidden', 'true')
      linkDot.append(createSvgIconElement('link', 9))
      head.append(linkDot)
    }

    body.append(head)
    el.append(body)

    if (showLabel && pin.name) {
      const label = document.createElement('span')
      label.className = 'map-pin-label'
      label.textContent = pin.name
      el.append(label)
    }
  }

  // Reconcile MapLibre markers with resolved pins.
  $effect(() => {
    const instance = mapInstance
    const maplibregl = mapLibreModuleRef
    if (!mapReady || !instance || !maplibregl) return

    const activeIds = new Set<MapObjectId>(resolvedPins.map((pin) => pin.id))
    const selectedSet = new Set<string>(selectedIds)
    const activeLinkStart = linkStartPinId
    const writable = isWritable
    const showPinLabels = effectiveDisplay.pinLabels

    for (const [id, record] of [...markerRecords]) {
      if (!activeIds.has(id)) {
        record.marker.remove?.()
        markerRecords.delete(id)
        draggingCoords.delete(id)
      }
    }

    for (const pin of resolvedPins) {
      const isSelected = selectedSet.has(pin.id)
      const isSingleSelected = isSelected && selectedIds.length === 1
      const isLinkSource = activeLinkStart === pin.id
      const isDraggable =
        writable &&
        tool === 'select' &&
        !pin.locked.includes('coordinates')
      const visualKey = [
        pin.name,
        pin.icon,
        pin.color,
        Object.keys(pin.links).sort().join(','),
        isSelected ? '1' : '0',
        isSingleSelected ? '1' : '0',
        isLinkSource ? '1' : '0',
        isDraggable ? '1' : '0',
        showPinLabels ? '1' : '0',
      ].join('|')

      let record = markerRecords.get(pin.id)
      if (!record) {
        const el = document.createElement('button')
        el.type = 'button'
        el.tabIndex = -1
        renderPinMarkerDom(
          el,
          pin,
          isSelected,
          isSingleSelected,
          isLinkSource,
          isDraggable,
          showPinLabels,
        )

        const pinId = pin.id
        el.addEventListener('click', (event) => {
          event.stopPropagation()
          const latest = pins.find((entry) => entry.id === pinId)
          if (latest) handlePinClick(latest, event.shiftKey)
        })
        el.addEventListener('contextmenu', (event) => {
          if (!isWritable) return
          event.preventDefault()
          event.stopPropagation()
          openContextMenuAt(pinId, event)
        })

        const marker = new maplibregl.Marker({
          element: el,
          draggable: isDraggable,
          anchor: 'bottom',
        })
          .setLngLat([pin.coordinates.lng, pin.coordinates.lat])
          .addTo(instance)

        record = { marker, el, dragging: false, lastVisualKey: visualKey }
        const currentRecord = record

        marker.on('dragstart', () => {
          currentRecord.dragging = true
          userControlledViewport = true
          collapseAttributionOnInteraction?.()
        })
        marker.on('drag', () => {
          const pos = marker.getLngLat()
          draggingCoords.set(pinId, {
            lat: clampLat(pos.lat),
            lng: wrapLng(pos.lng),
          })
          syncProjectedPoints()
        })
        marker.on('dragend', () => {
          currentRecord.dragging = false
          recentlyDraggedPinId = pinId
          setTimeout(() => {
            if (recentlyDraggedPinId === pinId) recentlyDraggedPinId = null
          }, 0)
          const latest = pins.find((entry) => entry.id === pinId)
          if (!isWritable || !latest || latest.locked.includes('coordinates')) {
            draggingCoords.delete(pinId)
            if (latest?.coordinates) {
              marker.setLngLat([latest.coordinates.lng, latest.coordinates.lat])
            }
            syncProjectedPoints()
            return
          }
          const pos = marker.getLngLat()
          const nextLat = roundCoordinate(clampLat(pos.lat))
          const nextLng = roundCoordinate(wrapLng(pos.lng))
          // Hold the dropped coordinates until the reactive pin reconciliation
          // catches up so attached SVG links never snap back for a frame.
          draggingCoords.set(pinId, { lat: nextLat, lng: nextLng })
          onchange?.([
            {
              id: pinId,
              values: { coordinates: { lat: nextLat, lng: nextLng } },
            },
          ])
          syncProjectedPoints()
          queueMicrotask(() => {
            if (!destroyed && !currentRecord.dragging) {
              draggingCoords.delete(pinId)
              syncProjectedPoints()
            }
          })
        })

        markerRecords.set(pin.id, record)
      } else {
        if (!record.dragging) {
          const settled = draggingCoords.get(pin.id)
          if (
            settled &&
            Math.abs(settled.lat - pin.coordinates.lat) <= 1e-6 &&
            Math.abs(settled.lng - pin.coordinates.lng) <= 1e-6
          ) {
            draggingCoords.delete(pin.id)
          }
          if (!draggingCoords.has(pin.id)) {
            const currentPos = record.marker.getLngLat()
            if (
              !currentPos ||
              Math.abs(currentPos.lat - pin.coordinates.lat) > 1e-6 ||
              Math.abs(currentPos.lng - pin.coordinates.lng) > 1e-6
            ) {
              record.marker.setLngLat([pin.coordinates.lng, pin.coordinates.lat])
            }
          }
        }
        if (record.lastVisualKey !== visualKey) {
          record.lastVisualKey = visualKey
          renderPinMarkerDom(
            record.el,
            pin,
            isSelected,
            isSingleSelected,
            isLinkSource,
            isDraggable,
            showPinLabels,
          )
        }
        record.marker.setDraggable?.(isDraggable)
      }
    }

    syncProjectedPoints()
  })

  function submitOfflinePin(event: SubmitEvent): void {
    event.preventDefault()
    if (!isWritable || !oncreatepin) return
    const parsed = parseLocationInput(offlineCoordsDraft)
    if (!parsed) {
      offlineAddError =
        'Enter coordinates (lat, lng) or a valid OpenStreetMap, Google Maps, or geo: URL.'
      return
    }
    offlineAddError = ''
    void oncreatepin({
      coordinates: { lat: parsed.lat, lng: parsed.lng },
      name: offlineNameDraft.trim(),
      icon: activeStyle.pinIcon,
      color: activeStyle.pinColor,
    }).then((id) => {
      if (id && !destroyed) {
        offlineAdding = false
        offlineCoordsDraft = ''
        offlineNameDraft = ''
        selectedIds = [id]
        propertiesOpen = true
        announce('Pin added.')
      }
    })
  }

  function pinNameById(id: MapObjectId): string {
    const pin = pins.find((entry) => entry.id === id)
    if (!pin) return 'Pin'
    if (pin.name) return pin.name
    if (pin.coordinates) {
      return formatCoordinates(pin.coordinates.lat, pin.coordinates.lng)
    }
    return 'Unnamed pin'
  }
</script>

<div
  bind:this={slotEl}
  class="map-card-slot"
  style:--map-height={`${shownHeight}px`}
  style:min-block-size={expanded && slotMinHeight ? `${slotMinHeight}px` : undefined}
>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <article
    bind:this={cardEl}
    class="map-card"
    class:expanded
    class:read-only={!isWritable}
    class:map-card-offline={!isOnline}
    data-map={sectionId}
    data-map-entered={entered || expanded || displayMenuOpen ? '' : undefined}
    aria-label="Map"
    use:wheelAction
    onkeydown={handleCardKeydown}
    onpointerdowncapture={handleCardPointerDownCapture}
    onpointerup={handleCardPointerUp}
    onfocusin={handleCardFocusIn}
    onfocusout={handleCardFocusOut}
  >
    {#if canRenderInteractiveMap}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        bind:this={viewportEl}
        class="map-card-viewport"
        data-tool={tool}
        onpointermove={handleViewportPointerMove}
      >
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div
          bind:this={surfaceEl}
          class="map-surface"
          tabindex="0"
          role="application"
          aria-label="Map"
          aria-roledescription="map"
          aria-describedby={`${uid}-key-hint`}
          onkeydown={handleSurfaceKeydown}
        >
          <div bind:this={mapContainer} class="map-card-canvas"></div>
        </div>

        <MapLinkLayer
          {links}
          {pinPoints}
          {selectedIds}
          canWrite={isWritable}
          pendingLink={pendingLinkPreview}
          onSelectLink={handleSelectLink}
          onContextMenuLink={openContextMenuAt}
        />

        {#if pins.length === 0}
          <p class="map-hint">
            {isWritable
              ? 'Pick the Pin tool (P) and click the map to place a pin.'
              : 'This map has no pins.'}
          </p>
        {/if}

        <MapToolbar
          {uid}
          canWrite={isWritable}
          {tool}
          nextPanelOpen={isWritable &&
            !propertiesOpen &&
            (tool === 'pin' || tool === 'link') &&
            !nextPanelCollapsed}
          onChooseTool={chooseTool}
          onAddFromPage={addFromPage}
        />

        {#if expanded && people.length > 0}
          <div class="map-presence">
            <PresenceAvatars users={people} {onopenuser} />
          </div>
        {/if}

        <button
          bind:this={expandButtonEl}
          type="button"
          class="map-card-expand"
          aria-label={expanded ? 'Exit full screen' : 'Expand map to full screen'}
          title={expanded ? 'Exit full screen (Esc)' : 'Full screen'}
          aria-pressed={expanded}
          onclick={() => void toggleExpanded()}
        >
          <Icon name={expanded ? 'collapse' : 'expand'} />
        </button>

        {#if displayMenuOpen}
          <MapDisplayPopover
            anchor={displayTriggerEl}
            display={effectiveDisplay}
            canWrite={isWritable}
            hasReaderOverride={hasReaderDisplayOverride}
            onChange={handleDisplayChange}
            onReset={handleDisplayReset}
            onclose={() => {
              displayMenuOpen = false
            }}
          />
        {/if}

        {#if unplacedPins.length > 0}
          <div class="map-unplaced-wrap">
            <button
              bind:this={unplacedTriggerEl}
              type="button"
              class="map-unplaced-pill"
              aria-haspopup="menu"
              aria-expanded={unplacedMenuOpen}
              onclick={() => {
                entered = true
                unplacedMenuOpen = !unplacedMenuOpen
              }}
            >
              <Icon name="alert-circle" size={13} />
              <span>
                {unplacedPins.length === 1
                  ? '1 unplaced linked pin'
                  : `${unplacedPins.length} unplaced linked pins`}
              </span>
            </button>
            {#if unplacedMenuOpen}
              <FloatingMenu
                class="map-unplaced-popover"
                anchor={unplacedTriggerEl}
                placement="top-center"
                gap={6}
                mode="menu"
                initialFocus="container"
                restoreFocus="escape"
                ariaLabel="Unplaced linked pins"
                onclose={() => {
                  unplacedMenuOpen = false
                }}
              >
                {#each unplacedPins as pin (pin.id)}
                  <button
                    type="button"
                    role="menuitem"
                    class="map-unplaced-item"
                    onclick={() => {
                      selectedIds = [pin.id]
                      propertiesOpen = true
                      unplacedMenuOpen = false
                    }}
                  >
                    <span
                      class="map-unplaced-dot"
                      style:background={mapColorCss(pin.color)}
                    ></span>
                    <span class="map-unplaced-name">
                      {pin.name ||
                        (pin.links.coordinates
                          ? linkLabel(pin.links.coordinates)
                          : 'Unnamed pin')}
                    </span>
                    <span class="map-unplaced-state">{pin.coordinatesStatus}</span>
                  </button>
                {/each}
              </FloatingMenu>
            {/if}
          </div>
        {/if}

        <div class="map-card-bottom-controls">
          {#if isWritable && onundo && onredo}
            <HistoryControls
              class="map-card-history"
              {canUndo}
              {canRedo}
              {onundo}
              {onredo}
              onclick={handleZoomControlClick}
            />
          {/if}
          {#if showCompass}
            <button
              type="button"
              class="map-card-compass-btn"
              aria-label="Reset north and tilt"
              title="Reset north and tilt"
              onclick={resetNorthAndTilt}
            >
              <span
                class="map-card-compass-needle"
                style:transform={`rotate(${-liveBearing}deg)`}
              >
                <Icon name="map-compass" size={15} />
              </span>
            </button>
          {/if}
          <div class="map-card-controls-island">
            <ZoomControl
              variant="inline"
              class="map-card-zoom"
              zoom={zoomScale}
              {canZoomOut}
              {canZoomIn}
              zoomOutTitle="Zoom out"
              resetTitle="Reset zoom (100%)"
              zoomInTitle="Zoom in"
              onzoomstep={stepMapZoom}
              onresetzoom={resetMapZoom}
              onclick={handleZoomControlClick}
            />
            <div class="map-fit-reveal">
              <div class="map-fit-reveal-inner">
                <span
                  class="map-controls-separator"
                  aria-hidden="true"
                ></span>
                <button
                  type="button"
                  class="map-card-recenter-btn has-key"
                  aria-label="Fit all pins"
                  aria-keyshortcuts="f"
                  title="Fit all pins"
                  onclick={handleFitClick}
                >
                  <Icon name="fit" size={15} />
                  <span class="map-recenter-label">Fit</span>
                  <span class="map-recenter-key" aria-hidden="true">F</span>
                </button>
                <button
                  bind:this={displayTriggerEl}
                  type="button"
                  class="map-card-recenter-btn map-card-layers-btn has-key"
                  class:customized={hasActiveDisplayCustomization}
                  aria-label="Map layers"
                  aria-keyshortcuts="m"
                  aria-haspopup="dialog"
                  aria-expanded={displayMenuOpen}
                  title="Map layers"
                  onclick={(event) => {
                    event.stopPropagation()
                    entered = true
                    contextMenu = null
                    unplacedMenuOpen = false
                    nextPanelCollapsed = true
                    displayMenuOpen = !displayMenuOpen
                  }}
                >
                  <Icon name="map-layers" size={15} />
                  <span class="map-recenter-label">Layers</span>
                  <span class="map-recenter-key" aria-hidden="true">M</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    {:else}
      <!-- FR-MAP-011: top-bar-free offline or WebGL-unavailable fallback. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        bind:this={surfaceEl}
        class="map-surface map-card-offline-body"
        tabindex="0"
        role="region"
        aria-label="Map offline view"
        onkeydown={handleSurfaceKeydown}
      >
        <div class="map-offline-banner-row">
          <p class="map-card-offline-banner" role="status">
            <Icon name={!isOnline ? 'cloud-off' : 'alert-circle'} size={15} />
            <span>
              {!isOnline
                ? 'Map tiles require an internet connection.'
                : 'Interactive map requires WebGL.'}
            </span>
          </p>
          {#if isWritable}
            <div class="map-offline-toolbar">
              <button
                type="button"
                class="secondary small"
                onclick={() => {
                  offlineAdding = !offlineAdding
                  offlineAddError = ''
                }}
              >
                <Icon name="map-pin" size={13} />
                <span>Add pin</span>
              </button>
              {#if onlink}
                <button
                  type="button"
                  class="secondary small"
                  data-map-add-page
                  onclick={addFromPage}
                >
                  <Icon name="page" size={13} />
                  <span>Add pin from page</span>
                </button>
              {/if}
            </div>
          {/if}
        </div>

        {#if isWritable && offlineAdding}
          <form class="map-offline-add-form" onsubmit={submitOfflinePin}>
            <input
              type="text"
              bind:value={offlineNameDraft}
              placeholder="Pin name (optional)"
              aria-label="Pin name"
            />
            <input
              type="text"
              bind:value={offlineCoordsDraft}
              placeholder="52.3702, 4.8952 or map URL"
              aria-label="Location"
              aria-invalid={offlineAddError ? 'true' : 'false'}
              aria-describedby={offlineAddError ? `${uid}-offline-add-error` : undefined}
              required
            />
            <button type="submit" class="small">Save</button>
            <button
              type="button"
              class="secondary small"
              onclick={() => {
                offlineAdding = false
                offlineAddError = ''
              }}
            >
              Cancel
            </button>
            {#if offlineAddError}
              <p
                id={`${uid}-offline-add-error`}
                class="map-card-field-error"
                role="alert"
              >
                {offlineAddError}
              </p>
            {/if}
          </form>
        {/if}

        {#if isWritable && linkStartPinId}
          <div class="map-offline-linking-banner" role="status">
            <span>
              Linking from <strong>{pinNameById(linkStartPinId)}</strong> — choose another pin to connect.
            </span>
            <button
              type="button"
              class="secondary small"
              onclick={() => {
                linkStartPinId = null
                tool = 'select'
              }}
            >
              Cancel
            </button>
          </div>
        {/if}

        {#if pins.length === 0}
          <p class="muted small map-offline-empty">This map has no pins.</p>
        {:else}
          <ul class="map-offline-list" aria-label="Map pins">
            {#each pins as pin (pin.id)}
              {@const isSelected = selectedIds.includes(pin.id)}
              <li
                class="map-offline-pin"
                class:selected={isSelected}
                class:link-source={linkStartPinId === pin.id}
              >
                <button
                  type="button"
                  class="map-offline-pin-main"
                  onclick={(event) => handlePinClick(pin, event.shiftKey)}
                >
                  <span
                    class="map-reader-badge"
                    style:--map-pin-bg={mapColorCss(pin.color)}
                  >
                    {#if builtinMapPinIconName(pin.icon)}
                      <Icon
                        name={builtinMapPinIconName(pin.icon) ?? 'pin-dot'}
                        size={16}
                      />
                    {:else}
                      <span>{pin.icon}</span>
                    {/if}
                  </span>
                  <span class="map-offline-pin-text">
                    <span class="map-offline-pin-name">
                      {pin.name || 'Unnamed pin'}
                    </span>
                    <span class="map-offline-pin-coords">
                      {#if pin.links.coordinates}
                        {pin.coordinatesStatus === 'redacted'
                          ? 'Redacted'
                          : pin.coordinatesStatus === 'offline'
                            ? 'Not available offline'
                            : linkLabel(pin.links.coordinates)}
                      {:else if pin.coordinates}
                        {formatCoordinates(
                          pin.coordinates.lat,
                          pin.coordinates.lng,
                        )}
                      {:else}
                        Invalid location
                      {/if}
                    </span>
                  </span>
                </button>
                <div class="map-offline-pin-actions">
                  {#if pin.coordinates}
                    <button
                      type="button"
                      class="icon-button borderless map-mini-icon-btn"
                      aria-label="Copy coordinates"
                      title="Copy coordinates"
                      onclick={() => void copyPinCoordinates(pin)}
                    >
                      <Icon name="copy" size={14} />
                    </button>
                    <a
                      href={osmExternalUrl(
                        pin.coordinates.lat,
                        pin.coordinates.lng,
                      )}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerpolicy="no-referrer"
                      class="icon-button borderless map-mini-icon-btn map-card-external-link"
                      aria-label="Open in OpenStreetMap"
                      title="Open in OpenStreetMap"
                    >
                      <Icon name="external-link" size={14} />
                    </a>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>

          {#if links.length > 0}
            <ul class="map-offline-links" aria-label="Pin links">
              {#each links as link (link.id)}
                <li
                  class="map-offline-link-item"
                  class:selected={selectedIds.includes(link.id)}
                >
                  <button
                    type="button"
                    class="map-offline-link-btn"
                    aria-pressed={selectedIds.includes(link.id)}
                    onclick={(event) => handleSelectLink(link.id, event.shiftKey)}
                  >
                    <span
                      class="map-unplaced-dot"
                      style:background={mapColorCss(link.color)}
                    ></span>
                    <span>
                      {pinNameById(link.start)}
                      {link.arrow === 'both'
                        ? ' ↔ '
                        : link.arrow === 'end'
                          ? ' → '
                          : ' — '}
                      {pinNameById(link.end)}
                      {link.name ? ` (${link.name})` : ''}
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      </div>
    {/if}

    <MapPropertyPopover
      bind:this={popoverRef}
      {uid}
      canWrite={isWritable}
      {tool}
      selected={selectedObjects}
      allPins={pins}
      contextMenu={canRenderInteractiveMap ? contextMenu : null}
      {propertiesOpen}
      nextPanelCollapsed={canRenderInteractiveMap ? nextPanelCollapsed : true}
      pinAnchorActive={canRenderInteractiveMap &&
        selectedIds.length === 1 &&
        resolvedPins.some((pin) => pin.id === selectedIds[0])}
      pinPointsVersion={pinPoints}
      style={activeStyle}
      {linkLabel}
      getCard={() => cardEl}
      onCloseContextMenu={closeContextMenu}
      onOpenProperties={() => {
        propertiesOpen = true
        if (selectedObjects.length === 1 && selectedObjects[0]?.kind === 'pin') {
          panPinIntoInspectorView(selectedObjects[0])
        }
        void tick().then(() => popoverRef?.focusPanel())
      }}
      onCloseProperties={() => {
        propertiesOpen = false
        surfaceEl?.focus({ preventScroll: true })
      }}
      onCollapseNextPanel={() => {
        nextPanelCollapsed = true
        surfaceEl?.focus({ preventScroll: true })
      }}
      onApplyStyle={applyStylePatch}
      onChange={handleMapChange}
      onStartLinkFromPin={(pinId) => {
        startLinkFromPin(pinId)
        surfaceEl?.focus({ preventScroll: true })
      }}
      onDuplicateSelected={handleDuplicateSelected}
      onRemoveSelected={handleRemoveSelected}
      onCopyCoordinates={(pin) => void copyPinCoordinates(pin)}
      onOpenLinkedSource={openDocumentReference
        ? handleLinkedSourceOpen
        : undefined}
      onLinkProperty={onlink
        ? (objectId, property, anchor) => onlink(objectId, property, anchor)
        : undefined}
      onUnlinkProperty={onunlink}
      {linkAnchor}
    />

    {#if isWritable && !expanded}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="map-height-handle"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize map height"
        title="Drag to resize map height"
        onpointerdown={startHeightDrag}
        onpointermove={moveHeightDrag}
        onpointerup={endHeightDrag}
        onpointercancel={endHeightDrag}
      ></div>
    {/if}

    <p class="visually-hidden" role="status">{statusAnnouncement}</p>
    <span id={`${uid}-key-hint`} class="visually-hidden">
      {entered || expanded
        ? 'Inside map; use arrow keys to pan, F to fit pins, M for map layers, P to place a pin, L to link pins, or Escape to exit.'
        : 'Press Enter to enter the map; use arrow keys to move between blocks.'}
    </span>
    {@render linkForm?.()}
  </article>
</div>
