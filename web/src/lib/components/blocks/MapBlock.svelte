<script lang="ts">
  import type {
    Map as MapLibreMap,
    MapMouseEvent,
    Marker as MapLibreMarker,
  } from 'maplibre-gl'
  import { tick, untrack } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { ICONS } from '@/lib/components/common/icons'
  import SearchPicker, {
    type SearchOption,
  } from '@/lib/components/common/SearchPicker.svelte'
  import ZoomControl from '@/lib/components/common/ZoomControl.svelte'
  import FieldDropdown, {
    type FieldDropdownOption,
  } from '@/lib/components/forms/FieldDropdown.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
  import {
    clampMapHeight,
    clampMapZoom,
    DEFAULT_MAP_CONFIG,
    formatCoordinates,
    formatDecimalCoordinates,
    MAX_MAP_LABEL_LENGTH,
    MAX_MAP_ZOOM,
    MIN_MAP_ZOOM,
    type MapBlockConfig,
    type MapLocationReference,
    mapZoomToScale,
    normalizeMapLabel,
    osmExternalUrl,
    parseLocationInput,
    parseMapConfig,
    roundCoordinate,
  } from '@/lib/models/page/map'
  import { propertyLabel } from '@/lib/models/page/properties'
  import type {
    ReferenceDocumentOption,
    ReferencePropertyOption,
    ReferenceTargetDetails,
  } from '@/lib/models/page/referencePicker'
  import {
    OFFLINE_REFERENCE,
    REDACTED_REFERENCE,
    referenceValueKey,
  } from '@/lib/models/page/references'

  type LocationSourceMode = 'coordinates' | 'property'
  type LinkedLocationStatus =
    | 'manual'
    | 'resolved'
    | 'redacted'
    | 'offline'
    | 'waiting'

  const SOURCE_MODE_OPTIONS: readonly SegmentedOption<LocationSourceMode>[] = [
    { value: 'coordinates', label: 'Coordinates' },
    { value: 'property', label: 'Page property' },
  ]

  interface Props {
    map: MapBlockConfig | null | undefined
    canWrite?: boolean
    networkOnline?: boolean
    linkOptions?: ReferenceDocumentOption[]
    referenceValues?: Record<string, string>
    loadReferenceTarget?: (id: DocumentId) => Promise<ReferenceTargetDetails>
    openDocumentReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void
    onChange?: (next: MapBlockConfig) => unknown
  }

  let {
    map,
    canWrite = false,
    networkOnline = true,
    linkOptions,
    referenceValues,
    loadReferenceTarget,
    openDocumentReference,
    onChange,
  }: Props = $props()

  type MapLibreNamespace = typeof import('maplibre-gl')
  type ResolvedMapConfig = {
    lat: number
    lng: number
    zoom: number
    height: number
    label?: string
    ref?: MapLocationReference
  }

  const LIGHT_STYLE_URL = 'https://tiles.openfreemap.org/styles/bright'
  const DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/fiord'
  const DEFAULT_MAP_ZOOM = DEFAULT_MAP_CONFIG.zoom ?? 13
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const WHEEL_LINE_HEIGHT_PX = 32
  const WHEEL_PAGE_HEIGHT_PX = 400
  const WHEEL_ZOOM_SENSITIVITY = 0.0025
  const MAX_WHEEL_ZOOM_DELTA = 1.5
  const ATTRIBUTION_INITIAL_DISPLAY_MS = 5000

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

  function createSvgIconElement(name: 'map-marker', size?: number): SVGSVGElement {
    const def = ICONS[name]
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', def.viewBox)
    svg.setAttribute('width', String(size ?? def.width))
    svg.setAttribute('height', String(size ?? def.height))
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

  function createPinElement(label?: string): HTMLDivElement {
    const el = document.createElement('div')
    el.className = 'map-card-pin'
    el.setAttribute('title', label ?? 'Map pin')
    el.setAttribute('role', 'img')
    el.setAttribute(
      'aria-label',
      label ? `Location pin: ${label}` : 'Location pin',
    )
    el.append(createSvgIconElement('map-marker'))
    return el
  }

  function recenterMap(): void {
    const instance = mapInstance
    if (!instance) return
    collapseAttributionOnInteraction?.()
    const { lat, lng, zoom } = activeConfig
    activeStepToken += 1
    pendingStepZoom = null
    liveZoom = zoom
    syncingFromProps = true
    try {
      if (!prefersReducedMotion() && typeof instance.easeTo === 'function') {
        instance.easeTo({
          center: [lng, lat],
          zoom,
          bearing: 0,
          pitch: 0,
          duration: 250,
        })
      } else {
        instance.jumpTo({
          center: [lng, lat],
          zoom,
          bearing: 0,
          pitch: 0,
        })
      }
    } finally {
      syncingFromProps = false
    }
  }

  function keepFocusInsideCard(): void {
    queueMicrotask(() => {
      if (destroyed || !cardEl) return
      const active = document.activeElement
      if (!(active instanceof Node && cardEl.contains(active))) {
        cardEl.focus({ preventScroll: true })
      }
    })
  }

  // FR-MAP-021, FR-MAP-020: step zoom cleanly via shared ZoomControl without
  // re-centering a panned viewport or leaking focus if a boundary button disables.
  function stepMapZoom(direction: 1 | -1): void {
    selected = true
    const instance = mapInstance
    if (!instance) return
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

  // FR-MAP-021, FR-MAP-020: reset zoom to default level while preserving panned center.
  function resetMapZoom(): void {
    selected = true
    const instance = mapInstance
    if (!instance) return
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
    selected = true
    keepFocusInsideCard()
  }

  function handleRecenterClick(event: MouseEvent): void {
    event.preventDefault()
    event.stopPropagation()
    selected = true
    recenterMap()
  }

  // FR-MAP-022: canvas-matched full-screen expand/collapse with smooth resize
  // preserving panned viewport center and zoom.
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

    if (!expanded) {
      slotMinHeight = rect && rect.height > 0 ? Math.round(rect.height) : null
      selected = true
      expanded = true
      await tick()
      if (destroyed) return
      mapInstance?.resize?.()
      if (moves && cardEl) {
        const animation = cardEl.animate([inPlace, filling], timing)
        void animation.finished
          .catch(() => undefined)
          .finally(() => {
            if (!destroyed) mapInstance?.resize?.()
          })
      }
    } else {
      if (moves && cardEl) {
        animatingExpand = true
        try {
          await cardEl.animate([filling, inPlace], timing).finished
        } catch {
          // An interrupted animation still returns cleanly to the page.
        }
        animatingExpand = false
      }
      if (destroyed) return
      expanded = false
      slotMinHeight = null
      await tick()
      if (destroyed) return
      mapInstance?.resize?.()
    }
    expandButtonEl?.focus({ preventScroll: true })
  }

  function isCoordinatePropertyOption(option: ReferencePropertyOption): boolean {
    if (option.type === 'coordinates') return true
    return (
      typeof option.value === 'string' &&
      option.value.trim() !== '' &&
      parseLocationInput(option.value) !== null
    )
  }

  const uid = $props.id()
  const editorId = `${uid}-editor`
  const locationInputId = `${uid}-location`
  const locationHintId = `${uid}-location-hint`
  const locationErrorId = `${uid}-location-error`
  const labelInputId = `${uid}-label`
  const zoomInputId = `${uid}-zoom`

  const isOnline = $derived(Boolean(networkOnline))
  const isWritable = $derived(Boolean(canWrite))
  const parsedMap = $derived(parseMapConfig(map))
  const linkedRef = $derived(parsedMap?.ref)
  const canMovePin = $derived(isWritable && !linkedRef)
  const canLinkProperty = $derived(Boolean(linkOptions && loadReferenceTarget))

  const rawLinkedValue = $derived(
    linkedRef
      ? referenceValues?.[
          referenceValueKey(linkedRef.$ref, null, linkedRef.property)
        ]
      : undefined,
  )
  const parsedLinkedLocation = $derived(
    typeof rawLinkedValue === 'string' &&
      rawLinkedValue !== REDACTED_REFERENCE &&
      rawLinkedValue !== OFFLINE_REFERENCE
      ? parseLocationInput(rawLinkedValue)
      : null,
  )
  const linkedStatus = $derived.by((): LinkedLocationStatus => {
    if (!linkedRef) return 'manual'
    if (rawLinkedValue === REDACTED_REFERENCE) return 'redacted'
    if (rawLinkedValue === OFFLINE_REFERENCE) return 'offline'
    if (parsedLinkedLocation) return 'resolved'
    return 'waiting'
  })
  const hasVisibleCoordinates = $derived(
    linkedStatus === 'manual' || linkedStatus === 'resolved',
  )

  const activeConfig = $derived<ResolvedMapConfig>({
    lat:
      parsedLinkedLocation?.lat ?? parsedMap?.lat ?? DEFAULT_MAP_CONFIG.lat,
    lng:
      parsedLinkedLocation?.lng ?? parsedMap?.lng ?? DEFAULT_MAP_CONFIG.lng,
    zoom: parsedMap?.zoom ?? DEFAULT_MAP_CONFIG.zoom ?? 13,
    height: parsedMap?.height ?? DEFAULT_MAP_CONFIG.height ?? 320,
    ...(parsedMap?.label !== undefined ? { label: parsedMap.label } : {}),
    ...(linkedRef ? { ref: linkedRef } : {}),
  })

  const linkedSourceLabel = $derived.by((): string => {
    if (!linkedRef) return ''
    const pageName =
      linkOptions?.find((option) => option.id === linkedRef.$ref)?.title ||
      'Linked page'
    return `${pageName} · ${propertyLabel(linkedRef.property)}`
  })

  const formattedCoords = $derived(
    formatCoordinates(activeConfig.lat, activeConfig.lng),
  )
  const externalUrl = $derived(
    osmExternalUrl(activeConfig.lat, activeConfig.lng, activeConfig.zoom),
  )
  const cardAriaLabel = $derived(
    activeConfig.label
      ? `Map: ${activeConfig.label}`
      : linkedRef
        ? linkedStatus === 'redacted'
          ? 'Linked map'
          : `Map: ${linkedSourceLabel}`
        : `Map at ${formattedCoords}`,
  )

  const fallbackBannerText = $derived.by((): string => {
    if (linkedStatus === 'redacted') return 'Linked location is redacted.'
    if (linkedStatus === 'offline') {
      return 'Linked location is not available offline.'
    }
    if (linkedStatus === 'waiting') {
      if (!isOnline) return 'Linked location is not available offline.'
      return rawLinkedValue && rawLinkedValue.trim() !== ''
        ? 'Linked property does not hold valid coordinates.'
        : 'Waiting for linked coordinates…'
    }
    if (!isOnline) return 'Map tiles require an internet connection.'
    return 'Interactive map requires WebGL.'
  })
  const fallbackBannerIcon = $derived<'cloud-off' | 'alert-circle'>(
    linkedStatus === 'offline' || !isOnline ? 'cloud-off' : 'alert-circle',
  )
  let slotEl = $state<HTMLDivElement | null>(null)
  let cardEl = $state<HTMLElement | null>(null)
  let selected = $state(false)
  let expanded = $state(false)
  let slotMinHeight = $state<number | null>(null)
  let mapContainer = $state<HTMLDivElement | null>(null)
  let mapReady = $state(false)
  let webglUnavailable = $state(false)
  let darkTheme = $state(isDarkThemeActive())
  let liveZoom = $state(DEFAULT_MAP_ZOOM)

  const zoomScale = $derived(mapZoomToScale(liveZoom))
  const canZoomOut = $derived(liveZoom > MIN_MAP_ZOOM + 1e-6)
  const canZoomIn = $derived(liveZoom < MAX_MAP_ZOOM - 1e-6)

  const canRenderInteractiveMap = $derived(
    isOnline && !webglUnavailable && hasVisibleCoordinates,
  )

  let editing = $state(false)
  let editMode = $state<LocationSourceMode>('coordinates')
  let locationDraft = $state('')
  let labelDraft = $state('')
  let zoomDraft = $state('')
  let zoomTouched = $state(false)
  let locationError = $state('')

  let refDocId = $state<DocumentId | null>(null)
  let refProperty = $state('')
  let refLoading = $state(false)
  let refProperties = $state<ReferencePropertyOption[]>([])
  let refLoadSequence = 0

  let editButtonEl = $state<HTMLButtonElement | null>(null)
  let expandButtonEl = $state<HTMLButtonElement | null>(null)
  let locationInputEl = $state<HTMLInputElement | null>(null)
  let editorFormEl = $state<HTMLFormElement | null>(null)

  let copyOutcome = $state<'copied' | 'failed' | null>(null)
  let copyStatusText = $state('')
  let lastCopyAnnouncement = ''
  let copyTimer: ReturnType<typeof setTimeout> | null = null

  let mapInstance: MapLibreMap | null = null
  let mapMarker: MapLibreMarker | null = null
  let appliedStyleUrl: string | null = null
  let syncingFromProps = false
  let animatingExpand = false
  let destroyed = false
  let pendingStepZoom: number | null = null
  let activeStepToken = 0
  let startingZoomEase = false
  let lastSyncedCenter: { lat: number; lng: number } | null = null
  let lastSyncedZoom: number | null = null
  let pendingCommittedZooms: number[] = []
  let collapseAttributionOnInteraction: (() => void) | null = null

  function normalizeWheelDeltaY(event: WheelEvent): number {
    if (event.deltaMode === 1) return event.deltaY * WHEEL_LINE_HEIGHT_PX
    if (event.deltaMode === 2) return event.deltaY * WHEEL_PAGE_HEIGHT_PX
    return event.deltaY
  }

  // FR-MAP-019, FR-MAP-022: match CanvasBlock's wheel model — inline cards
  // leave plain scroll to the page and zoom on Ctrl/Meta+scroll; expanded
  // full-screen maps also zoom on plain wheel over the viewport.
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
    if (target?.closest('.map-card-editor')) return
    const inViewport = Boolean(
      target?.closest('.map-card-viewport') ||
        (mapContainer && target && mapContainer.contains(target)),
    )
    if (command) {
      if (!selected && !expanded && !inViewport) return
    } else if (!inViewport) {
      return
    }

    event.preventDefault()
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
  }

  // A wheel listener that cancels browser page zoom must be registered as
  // non-passive, which a Svelte `onwheel` attribute does not guarantee.
  function wheelAction(node: HTMLElement) {
    node.addEventListener('wheel', handleCardWheel, { passive: false })
    return {
      destroy: () => node.removeEventListener('wheel', handleCardWheel),
    }
  }

  // FR-MAP-018: track card selection matching CanvasBlock's active frame.
  function handleCardPointerDownCapture(event: PointerEvent): void {
    if (event.pointerType !== 'touch') {
      selected = true
    }
  }

  function handleCardPointerUp(event: PointerEvent): void {
    if (event.pointerType === 'touch') {
      selected = true
    }
  }

  function handleCardFocusIn(): void {
    selected = true
  }

  function handleCardFocusOut(event: FocusEvent): void {
    if (expanded) return
    const next = event.relatedTarget
    if (next instanceof Node && cardEl?.contains(next)) return
    if (next instanceof Node) {
      selected = false
      return
    }
    // Inner controls such as SearchPicker briefly replace focus before focusing
    // their input; confirm focus actually left the card on the next microtask.
    queueMicrotask(() => {
      if (!cardEl || expanded) return
      const active = document.activeElement
      if (active instanceof Node && cardEl.contains(active)) return
      if (!editing) selected = false
    })
  }

  const pageSearchOptions = $derived<SearchOption[]>(
    (linkOptions ?? []).map((option) => ({
      id: option.id,
      title: option.title,
    })),
  )

  const coordPropertyOptions = $derived(
    refProperties.filter(isCoordinatePropertyOption),
  )

  const coordFieldOptions = $derived<FieldDropdownOption[]>(
    coordPropertyOptions.map((option) => ({
      value: option.path,
      label: option.label,
      ...(option.type ? { type: option.type } : {}),
      ...(option.value ? { note: option.value } : {}),
    })),
  )

  function clampLat(lat: number): number {
    return Math.min(90, Math.max(-90, lat))
  }

  function wrapLng(lng: number): number {
    if (lng >= -180 && lng <= 180) return lng
    const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180
    return wrapped === -180 && lng > 0 ? 180 : wrapped
  }

  function resolveMapLibre(
    mod: MapLibreNamespace & { default?: MapLibreNamespace },
  ): MapLibreNamespace {
    return mod.default && typeof mod.default.Map === 'function'
      ? mod.default
      : mod
  }

  function sameRef(
    a: MapLocationReference | undefined,
    b: MapLocationReference | undefined,
  ): boolean {
    return (
      (a?.$ref ?? null) === (b?.$ref ?? null) &&
      (a?.property ?? null) === (b?.property ?? null)
    )
  }

  function sameConfig(a: MapBlockConfig, b: ResolvedMapConfig): boolean {
    return (
      a.lat === b.lat &&
      a.lng === b.lng &&
      (a.zoom ?? DEFAULT_MAP_CONFIG.zoom) === b.zoom &&
      (a.height ?? DEFAULT_MAP_CONFIG.height) === b.height &&
      (a.label ?? '') === (b.label ?? '') &&
      sameRef(a.ref, b.ref)
    )
  }

  function commitChange(
    patch: Partial<MapBlockConfig> & {
      label?: string | undefined
      ref?: MapLocationReference | undefined
    },
  ): boolean {
    if (!isWritable || !onChange) return false
    const nextLat = roundCoordinate(clampLat(patch.lat ?? activeConfig.lat))
    const nextLng = roundCoordinate(wrapLng(patch.lng ?? activeConfig.lng))
    const nextZoom = clampMapZoom(patch.zoom ?? activeConfig.zoom)
    const nextHeight = clampMapHeight(patch.height ?? activeConfig.height)
    const rawLabel = 'label' in patch ? patch.label : activeConfig.label
    const nextLabel = normalizeMapLabel(rawLabel)
    const nextRef = 'ref' in patch ? patch.ref : activeConfig.ref
    const next: MapBlockConfig = {
      lat: nextLat,
      lng: nextLng,
      zoom: nextZoom,
      height: nextHeight,
      ...(nextLabel !== undefined ? { label: nextLabel } : {}),
      ...(nextRef !== undefined ? { ref: { ...nextRef } } : {}),
    }
    if (parsedMap && sameConfig(next, activeConfig)) return false
    onChange(next)
    return true
  }

  // Close inline editor automatically if write permission is revoked.
  $effect(() => {
    if (!isWritable && editing) {
      editing = false
      locationError = ''
    }
  })

  // FR-MAP-022: automatically exit full screen if the interactive map goes
  // offline, loses coordinates, or falls back due to unavailable WebGL.
  $effect(() => {
    if (!canRenderInteractiveMap && expanded) {
      expanded = false
      slotMinHeight = null
    }
  })

  // Keep zoom readout aligned with configured zoom while MapLibre is unmounted.
  $effect(() => {
    if (!mapReady) {
      liveZoom = activeConfig.zoom
    }
  })

  function hasOpenDismissibleOverlay(): boolean {
    if (typeof document === 'undefined') return false
    try {
      return Boolean(
        document.querySelector(
          'dialog:modal, [popover]:not([popover="manual" i]):popover-open',
        ),
      )
    } catch {
      return Boolean(document.querySelector('dialog:modal'))
    }
  }

  // Escape unwinds layered states in order: open popups (which preventDefault
  // or light-dismiss via popover="auto"), inline location editor (FR-MAP-009),
  // and then full-screen map (FR-MAP-022).
  $effect(() => {
    if (!editing && !expanded) return
    const handleEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      if (event.isComposing || event.keyCode === 229) return
      if (hasOpenDismissibleOverlay()) return
      const target = event.target instanceof Node ? event.target : null
      if (editing && target && editorFormEl?.contains(target)) {
        event.preventDefault()
        event.stopPropagation()
        cancelEdit()
        return
      }
      if (expanded) {
        event.preventDefault()
        event.stopPropagation()
        if (editing) {
          cancelEdit()
          return
        }
        void toggleExpanded()
      }
    }
    document.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('keydown', handleEscape)
    }
  })

  // FR-MAP-018: clear selected state when pointer interaction lands outside
  // the map card (even if focus did not leave via focusout).
  $effect(() => {
    if (!selected || expanded || typeof document === 'undefined') return
    const handleOutsidePointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && cardEl?.contains(target)) return
      selected = false
    }
    document.addEventListener('pointerdown', handleOutsidePointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown, true)
    }
  })

  // Track unmount and clean up copy feedback timer.
  $effect(() => {
    destroyed = false
    return () => {
      destroyed = true
      if (copyTimer) {
        clearTimeout(copyTimer)
        copyTimer = null
      }
    }
  })

  // FR-MAP-012: watch explicit <meta name="color-scheme"> overrides and OS
  // prefers-color-scheme changes so MapLibre swaps OpenFreeMap light/dark styles.
  $effect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    const syncTheme = (): void => {
      darkTheme = isDarkThemeActive()
    }
    syncTheme()
    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    media?.addEventListener?.('change', syncTheme)
    const observer =
      typeof MutationObserver !== 'undefined' && document.head
        ? new MutationObserver(syncTheme)
        : null
    observer?.observe(document.head, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['content', 'name'],
    })
    return () => {
      media?.removeEventListener?.('change', syncTheme)
      observer?.disconnect()
    }
  })

  // FR-MAP-023: OSMF Attribution Guidelines (Section 4.2 Interactive maps)
  // require attribution to start expanded on load, and permit collapsing into a
  // persistent (i) button after an initial reading window (~5s), upon user map
  // interaction (pan/zoom/click), or on user dismiss. Once collapsed, expand on
  // pointer hover, keyboard focus, or click/tap (WCAG 1.4.13, 2.1.1, 3.2.1).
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
      if (syncingFromProps) return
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
      if (!restoringSummaryFocus) {
        focusActive = true
      }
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
        // Pointer click or touch tap on a hover/focus-opened (i) pins it open.
        pinnedOpen = true
      } else {
        // Keyboard activation on an already focus-expanded (i) collapses it.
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
      if (!attribEl.classList.contains('maplibregl-attrib-empty')) {
        sync()
      }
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

  // FR-MAP-001, FR-MAP-004–FR-MAP-006, FR-MAP-011, FR-MAP-015: lazily load and
  // mount MapLibre GL only while online and coordinates are available; tear
  // down cleanly on unmount, going offline, or losing linked readability.
  $effect(() => {
    if (!isOnline || !hasVisibleCoordinates) {
      mapReady = false
      if (!isOnline) webglUnavailable = false
      appliedStyleUrl = null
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
        const initial = untrack(() => activeConfig)
        const movable = untrack(() => canMovePin)
        const initialStyle = untrack(() =>
          darkTheme ? DARK_STYLE_URL : LIGHT_STYLE_URL,
        )

        let instance: MapLibreMap
        try {
          instance = new maplibregl.Map({
            container,
            style: initialStyle,
            center: [initial.lng, initial.lat],
            zoom: initial.zoom,
            minZoom: MIN_MAP_ZOOM,
            maxZoom: MAX_MAP_ZOOM,
            pitch: 0,
            maxPitch: 0,
            dragRotate: false,
            pitchWithRotate: false,
            touchPitch: false,
            scrollZoom: false,
            attributionControl: false,
          })

          instance.touchZoomRotate?.disableRotation?.()

          const enforceFlat2D = (): void => {
            instance.setProjection?.({ type: 'mercator' })
            for (const layer of instance.getStyle?.()?.layers ?? []) {
              if (layer.type === 'fill-extrusion') {
                instance.setLayoutProperty?.(layer.id, 'visibility', 'none')
              }
            }
          }
          instance.on('style.load', enforceFlat2D)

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

        const pinEl = createPinElement(initial.label)
        const marker = new maplibregl.Marker({
          element: pinEl,
          draggable: movable,
          anchor: 'bottom',
        })
          .setLngLat([initial.lng, initial.lat])
          .addTo(instance)

        instance.on('click', (event: MapMouseEvent) => {
          if (!canMovePin) return
          const nextLat = roundCoordinate(clampLat(event.lngLat.lat))
          const nextLng = roundCoordinate(wrapLng(event.lngLat.lng))
          marker.setLngLat([nextLng, nextLat])
          commitChange({ lat: nextLat, lng: nextLng })
        })

        marker.on('dragend', () => {
          if (!canMovePin) return
          const pos = marker.getLngLat()
          const nextLat = roundCoordinate(clampLat(pos.lat))
          const nextLng = roundCoordinate(wrapLng(pos.lng))
          commitChange({ lat: nextLat, lng: nextLng })
        })

        instance.on('zoom', () => {
          if (pendingStepZoom === null) {
            liveZoom = instance.getZoom()
          }
        })

        instance.on('zoomend', (event) => {
          const stepToken =
            event &&
            typeof event === 'object' &&
            'mapZoomStepToken' in event &&
            typeof event.mapZoomStepToken === 'number'
              ? event.mapZoomStepToken
              : undefined
          if (stepToken !== undefined && stepToken !== activeStepToken) {
            return
          }
          if (
            startingZoomEase &&
            pendingStepZoom !== null &&
            Math.abs(instance.getZoom() - pendingStepZoom) > 1e-6
          ) {
            return
          }
          pendingStepZoom = null
          liveZoom = instance.getZoom()
          if (!isWritable || syncingFromProps) return
          const nextZoom = clampMapZoom(Math.round(instance.getZoom()))
          if (nextZoom !== activeConfig.zoom && commitChange({ zoom: nextZoom })) {
            if (pendingCommittedZooms.at(-1) !== nextZoom) {
              pendingCommittedZooms.push(nextZoom)
              if (pendingCommittedZooms.length > 16) {
                pendingCommittedZooms.shift()
              }
            }
          }
        })

        mountedMap = instance
        mapInstance = instance
        mapMarker = marker
        appliedStyleUrl = initialStyle
        lastSyncedCenter = { lat: initial.lat, lng: initial.lng }
        lastSyncedZoom = initial.zoom
        pendingStepZoom = null
        liveZoom = initial.zoom
        pendingCommittedZooms = []
        mapReady = true
        webglUnavailable = false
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
      appliedStyleUrl = null
      lastSyncedCenter = null
      lastSyncedZoom = null
      pendingStepZoom = null
      pendingCommittedZooms = []
      cleanupAttribution?.()
      cleanupAttribution = null
      if (mountedMap) {
        mountedMap.remove()
      }
      if (mapInstance === mountedMap) {
        mapInstance = null
        mapMarker = null
        collapseAttributionOnInteraction = null
      }
    }
  })

  // FR-MAP-022: keep MapLibre canvas sized cleanly across expand/collapse,
  // editor open/close, and window/column resizes without blank tile strips.
  $effect(() => {
    if (!mapReady || !mapContainer || typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(() => {
      mapInstance?.resize?.()
    })
    observer.observe(mapContainer)
    return () => observer.disconnect()
  })

  // FR-MAP-012: switch OpenFreeMap vector style when theme changes.
  $effect(() => {
    if (!mapReady || !mapInstance) return
    const nextStyle = darkTheme ? DARK_STYLE_URL : LIGHT_STYLE_URL
    if (nextStyle === appliedStyleUrl) return
    appliedStyleUrl = nextStyle
    mapInstance.setStyle(nextStyle)
  })

  // Keep mounted MapLibre camera, marker position, and draggability synced to
  // props (and live linked reference updates) without emitting feedback loops
  // or snapping a panned viewport back to the pin on zoom changes (FR-MAP-020).
  $effect(() => {
    if (!mapReady || !mapInstance || !mapMarker) return
    const { lat, lng, zoom, height, label } = activeConfig
    const movable = canMovePin
    void height

    const currentPos = mapMarker.getLngLat()
    if (
      !currentPos ||
      Math.abs(currentPos.lat - lat) > 1e-6 ||
      Math.abs(currentPos.lng - lng) > 1e-6
    ) {
      mapMarker.setLngLat([lng, lat])
    }

    const markerEl = mapMarker.getElement?.()
    if (markerEl) {
      markerEl.setAttribute('title', label ?? 'Map pin')
      markerEl.setAttribute(
        'aria-label',
        label ? `Location pin: ${label}` : 'Location pin',
      )
    }

    const centerPropChanged =
      !lastSyncedCenter ||
      Math.abs(lastSyncedCenter.lat - lat) > 1e-6 ||
      Math.abs(lastSyncedCenter.lng - lng) > 1e-6
    const zoomPropChanged = lastSyncedZoom === null || lastSyncedZoom !== zoom
    let echoedLocalZoom = false
    if (centerPropChanged) {
      pendingCommittedZooms = []
    } else if (zoomPropChanged) {
      const matchIndex = pendingCommittedZooms.indexOf(zoom)
      if (matchIndex !== -1) {
        pendingCommittedZooms.splice(0, matchIndex + 1)
        echoedLocalZoom = true
      } else {
        pendingCommittedZooms = []
      }
    }

    lastSyncedCenter = { lat, lng }
    lastSyncedZoom = zoom

    if (centerPropChanged || (zoomPropChanged && !echoedLocalZoom)) {
      const currentCenter = mapInstance.getCenter()
      const currentZoom = mapInstance.getZoom()
      const needsCenter =
        centerPropChanged &&
        (!currentCenter ||
          Math.abs(currentCenter.lat - lat) > 1e-6 ||
          Math.abs(currentCenter.lng - lng) > 1e-6)
      const needsZoom =
        zoomPropChanged && !echoedLocalZoom && Math.round(currentZoom) !== zoom

      if (needsCenter) {
        pendingStepZoom = null
        liveZoom = zoom
        syncingFromProps = true
        try {
          mapInstance.jumpTo({ center: [lng, lat], zoom })
        } finally {
          syncingFromProps = false
        }
      } else if (needsZoom) {
        pendingStepZoom = null
        liveZoom = zoom
        syncingFromProps = true
        try {
          mapInstance.jumpTo({ zoom })
        } finally {
          syncingFromProps = false
        }
      }
    }

    mapInstance.resize?.()
    mapMarker.setDraggable?.(movable)
  })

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

  async function copyCoordinates(): Promise<void> {
    const text = formatDecimalCoordinates(activeConfig.lat, activeConfig.lng)
    const ok = await writeClipboardText(text)
    if (copyTimer) clearTimeout(copyTimer)

    copyOutcome = ok ? 'copied' : 'failed'
    let message = ok ? 'Copied' : 'Copy failed'
    // VoiceOver skips identical consecutive live-region messages even after clearing.
    if (message === lastCopyAnnouncement) {
      message += '\u00A0'
    }
    lastCopyAnnouncement = message
    copyStatusText = message

    copyTimer = setTimeout(() => {
      copyOutcome = null
      copyStatusText = ''
      copyTimer = null
    }, 2000)
  }

  async function loadTargetProperties(
    docId: DocumentId,
    preferredProperty?: string,
  ): Promise<void> {
    const seq = ++refLoadSequence
    const cached = linkOptions?.find((option) => option.id === docId)?.properties
    refProperties = cached ? [...cached] : []
    const syncSelected = (props: ReferencePropertyOption[]) => {
      const compatible = props.filter(isCoordinatePropertyOption)
      if (
        preferredProperty &&
        compatible.some((entry) => entry.path === preferredProperty)
      ) {
        refProperty = preferredProperty
      } else if (compatible.some((entry) => entry.path === refProperty)) {
        // Keep current selection when still valid.
      } else {
        refProperty = compatible[0]?.path ?? ''
      }
    }
    syncSelected(refProperties)

    if (!loadReferenceTarget) {
      refLoading = false
      return
    }
    refLoading = true
    try {
      const details = await loadReferenceTarget(docId)
      if (seq !== refLoadSequence) return
      refProperties = details.properties
      syncSelected(details.properties)
    } catch {
      if (seq !== refLoadSequence) return
      syncSelected(refProperties)
    } finally {
      if (seq === refLoadSequence) refLoading = false
    }
  }

  function handleChooseRefDoc(rawId: string): void {
    const docId = tryDocumentId(rawId)
    locationError = ''
    refDocId = docId
    refProperty = ''
    if (!docId) {
      refProperties = []
      refLoading = false
      return
    }
    void loadTargetProperties(docId)
  }

  function setEditMode(nextMode: LocationSourceMode): void {
    editMode = nextMode
    locationError = ''
    if (nextMode === 'property' && refDocId) {
      void loadTargetProperties(refDocId, refProperty)
    }
  }

  async function toggleEdit(): Promise<void> {
    if (!isWritable) return
    if (editing) {
      cancelEdit()
      return
    }
    locationDraft = formatDecimalCoordinates(activeConfig.lat, activeConfig.lng)
    labelDraft = activeConfig.label ?? ''
    zoomDraft = String(activeConfig.zoom)
    zoomTouched = false
    locationError = ''
    editMode = linkedRef && canLinkProperty ? 'property' : 'coordinates'
    refDocId = linkedRef?.$ref ?? null
    refProperty = linkedRef?.property ?? ''
    refProperties = []
    refLoading = false
    editing = true
    if (linkedRef && canLinkProperty) {
      void loadTargetProperties(linkedRef.$ref, linkedRef.property)
    }
    await tick()
    if (editMode === 'coordinates') {
      locationInputEl?.focus()
    }
  }

  function cancelEdit(): void {
    refLoadSequence += 1
    editing = false
    locationError = ''
    editButtonEl?.focus()
  }

  function resolveZoomDraft(fallbackZoom?: number): number {
    const parsedZoomInput =
      zoomDraft.trim() === '' ? Number.NaN : Number(zoomDraft)
    return !zoomTouched && fallbackZoom !== undefined
      ? fallbackZoom
      : Number.isFinite(parsedZoomInput)
        ? clampMapZoom(parsedZoomInput)
        : (fallbackZoom ?? activeConfig.zoom)
  }

  function unlinkReference(): void {
    if (!isWritable || !linkedRef) return
    pendingCommittedZooms = []
    commitChange({
      lat: activeConfig.lat,
      lng: activeConfig.lng,
      zoom: resolveZoomDraft(),
      label: labelDraft,
      ref: undefined,
    })
    editing = false
    locationError = ''
    editButtonEl?.focus()
  }

  function commitEditor(): void {
    if (editMode === 'property' && canLinkProperty) {
      if (!refDocId || refProperty === '') {
        locationError = 'Choose a page and a coordinates property.'
        return
      }
      const chosen = coordPropertyOptions.find(
        (entry) => entry.path === refProperty,
      )
      const parsedFallback = chosen?.value
        ? parseLocationInput(chosen.value)
        : null
      pendingCommittedZooms = []
      commitChange({
        lat: parsedFallback?.lat ?? activeConfig.lat,
        lng: parsedFallback?.lng ?? activeConfig.lng,
        zoom: resolveZoomDraft(parsedFallback?.zoom),
        label: labelDraft,
        ref: { $ref: refDocId, property: refProperty },
      })
      editing = false
      locationError = ''
      editButtonEl?.focus()
      return
    }

    const parsedLocation = parseLocationInput(locationDraft)
    if (!parsedLocation) {
      locationError =
        'Enter coordinates (lat, lng) or a valid OpenStreetMap, Google Maps, or geo: URL.'
      locationInputEl?.focus()
      return
    }

    pendingCommittedZooms = []
    commitChange({
      lat: parsedLocation.lat,
      lng: parsedLocation.lng,
      zoom: resolveZoomDraft(parsedLocation.zoom),
      label: labelDraft,
      ref: undefined,
    })

    editing = false
    locationError = ''
    editButtonEl?.focus()
  }

  function handleEditorSubmit(event: SubmitEvent): void {
    event.preventDefault()
    commitEditor()
  }

  function handleFieldKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (event.isComposing || event.keyCode === 229) return
      if (hasOpenDismissibleOverlay()) return
      event.preventDefault()
      event.stopPropagation()
      cancelEdit()
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    // IME-safe Enter submit including Safari WebKit 165004 fallback (FR-MAP-009).
    if (event.isComposing || event.keyCode === 229) return
    commitEditor()
  }

  function openLinkedLocation(): void {
    if (!linkedRef || !openDocumentReference) return
    if (expanded) {
      expanded = false
      slotMinHeight = null
    }
    openDocumentReference(linkedRef.$ref, null, linkedRef.property)
  }

  function handleActionEscape(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return
    if (event.isComposing || event.keyCode === 229) return
    if (hasOpenDismissibleOverlay()) return
    event.preventDefault()
    event.stopPropagation()
    cancelEdit()
  }
</script>

<div
  bind:this={slotEl}
  class="map-card-slot"
  style:min-block-size={expanded && slotMinHeight ? `${slotMinHeight}px` : undefined}
>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <article
    bind:this={cardEl}
    class="map-card"
    class:expanded
    class:map-card-offline={!isOnline}
    tabindex="-1"
    data-linked={linkedRef ? 'true' : undefined}
    data-map-selected={selected ? '' : undefined}
    aria-label={cardAriaLabel}
    use:wheelAction
    onpointerdowncapture={handleCardPointerDownCapture}
    onpointerup={handleCardPointerUp}
    onfocusin={handleCardFocusIn}
    onfocusout={handleCardFocusOut}
  >
  <header class="map-card-header">
    <div class="map-card-meta">
      <span class="map-card-icon" aria-hidden="true">
        <Icon name="map-pin" size={15} />
      </span>
      <div class="map-card-identity">
        {#if activeConfig.label}
          <span class="map-card-label">{activeConfig.label}</span>
          {#if !linkedRef}
            <span class="map-card-coords">{formattedCoords}</span>
          {/if}
        {:else if !linkedRef}
          <span class="map-card-coords map-card-coords-primary">
            {formattedCoords}
          </span>
        {/if}

        {#if linkedRef}
          {#if linkedStatus === 'redacted'}
            <span
              class="map-card-source-badge map-card-source-redacted"
              class:map-card-source-primary={!activeConfig.label}
            >
              {REDACTED_REFERENCE}
            </span>
          {:else if openDocumentReference}
            <button
              type="button"
              class="map-card-source-link"
              class:map-card-source-primary={!activeConfig.label}
              aria-label={`Open linked location: ${linkedSourceLabel}`}
              onclick={openLinkedLocation}
            >
              <Icon name="link" size={12} />
              <span>{linkedSourceLabel}</span>
            </button>
          {:else}
            <span
              class="map-card-source-badge"
              class:map-card-source-primary={!activeConfig.label}
            >
              <Icon name="link" size={12} />
              <span>{linkedSourceLabel}</span>
            </span>
          {/if}
        {/if}
      </div>
    </div>

    <div class="map-card-actions">
      {#if hasVisibleCoordinates}
        <span class="map-card-copy-wrap">
          <button
            type="button"
            class="icon-button borderless map-card-icon-btn map-card-copy-btn"
            aria-label="Copy coordinates"
            title={copyOutcome === 'copied' ? 'Copied' : 'Copy coordinates'}
            data-copied={copyOutcome === 'copied' ? '' : undefined}
            data-failed={copyOutcome === 'failed' ? '' : undefined}
            onclick={copyCoordinates}
          >
            <Icon
              name={copyOutcome === 'copied' ? 'check' : 'copy'}
              size={15}
            />
          </button>
          <span class="map-card-copy-status" role="status">
            {copyStatusText}
          </span>
        </span>
      {/if}

      {#if isWritable}
        <button
          bind:this={editButtonEl}
          type="button"
          class="icon-button borderless map-card-icon-btn map-card-edit-btn"
          aria-label="Edit location"
          title="Edit location"
          aria-expanded={editing}
          aria-controls={editorId}
          onclick={toggleEdit}
        >
          <Icon name="pencil" size={15} />
        </button>
      {/if}

      {#if hasVisibleCoordinates}
        <a
          href={externalUrl}
          target="_blank"
          rel="noopener noreferrer"
          referrerpolicy="no-referrer"
          class="icon-button borderless map-card-icon-btn map-card-external-link"
          aria-label="Open in OpenStreetMap"
          title="Open in OpenStreetMap"
        >
          <Icon name="external-link" size={15} />
        </a>
      {/if}
    </div>
  </header>

  {#if isWritable && editing}
    <form
      bind:this={editorFormEl}
      id={editorId}
      class="map-card-editor"
      aria-label="Edit map location"
      novalidate
      onsubmit={handleEditorSubmit}
    >
      {#if canLinkProperty}
        <div class="map-card-source-mode">
          <SegmentedControl
            value={editMode}
            options={SOURCE_MODE_OPTIONS}
            ariaLabel="Location source"
            onchange={setEditMode}
          />
        </div>
      {/if}

      {#if editMode === 'property' && canLinkProperty}
        <div class="map-card-field">
          <span class="map-card-field-label-text">Page</span>
          <SearchPicker
            value={refDocId}
            options={pageSearchOptions}
            placeholder="Search pages…"
            ariaLabel="Search pages"
            onchange={handleChooseRefDoc}
          />
        </div>

        {#if refLoading}
          <p class="map-card-field-hint" role="status">Loading properties…</p>
        {:else if refDocId}
          {#if coordFieldOptions.length === 0}
            <p class="map-card-field-hint" role="status">
              This page has no coordinates properties.
            </p>
          {:else}
            <div class="map-card-field">
              <span class="map-card-field-label-text">Coordinates property</span>
              <FieldDropdown
                value={refProperty}
                options={coordFieldOptions}
                placeholder="Choose a property…"
                ariaLabel="Coordinates property"
                allowEmpty={false}
                onchange={(path) => {
                  refProperty = path
                  locationError = ''
                }}
              />
            </div>
          {/if}
        {/if}

        <p
          id={locationErrorId}
          class="map-card-field-error"
          class:visually-hidden={!locationError}
          role="alert"
        >
          {locationError}
        </p>
      {:else}
        <div class="map-card-field map-card-field-location">
          <label for={locationInputId}>Location or map URL</label>
          <span id={locationHintId} class="map-card-field-hint">
            Coordinates (lat, lng), OpenStreetMap, Google Maps, or geo: URL
          </span>
          <input
            bind:this={locationInputEl}
            id={locationInputId}
            name="location"
            type="text"
            bind:value={locationDraft}
            placeholder="52.3702, 4.8952 or map URL"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            enterkeyhint="done"
            required
            aria-invalid={locationError ? 'true' : 'false'}
            aria-describedby={locationError
              ? `${locationHintId} ${locationErrorId}`
              : locationHintId}
            oninput={() => {
              if (locationError) locationError = ''
            }}
            onkeydown={handleFieldKeydown}
          />
          <p
            id={locationErrorId}
            class="map-card-field-error"
            class:visually-hidden={!locationError}
            role="alert"
          >
            {locationError}
          </p>
        </div>
      {/if}

      <div class="map-card-editor-row">
        <div class="map-card-field map-card-field-label">
          <label for={labelInputId}>Place label</label>
          <input
            id={labelInputId}
            name="label"
            type="text"
            bind:value={labelDraft}
            maxlength={MAX_MAP_LABEL_LENGTH}
            placeholder="Optional place name"
            enterkeyhint="done"
            onkeydown={handleFieldKeydown}
          />
        </div>

        <div class="map-card-field map-card-field-zoom">
          <label for={zoomInputId}>
            Zoom ({MIN_MAP_ZOOM}–{MAX_MAP_ZOOM})
          </label>
          <input
            id={zoomInputId}
            name="zoom"
            type="number"
            min={MIN_MAP_ZOOM}
            max={MAX_MAP_ZOOM}
            step={1}
            inputmode="numeric"
            value={zoomDraft}
            enterkeyhint="done"
            oninput={(event) => {
              zoomDraft = event.currentTarget.value
              zoomTouched = true
            }}
            onkeydown={handleFieldKeydown}
          />
        </div>
      </div>

      <div class="map-card-editor-actions">
        <button type="submit" class="small" onkeydown={handleActionEscape}>
          Save
        </button>
        <button
          type="button"
          class="secondary small"
          onclick={cancelEdit}
          onkeydown={handleActionEscape}
        >
          Cancel
        </button>
        {#if linkedRef}
          <button
            type="button"
            class="secondary small map-card-editor-unlink"
            onclick={unlinkReference}
            onkeydown={handleActionEscape}
          >
            Unlink
          </button>
        {/if}
      </div>
    </form>
  {/if}

  {#if canRenderInteractiveMap}
    <div
      class="map-card-viewport"
      style:block-size={expanded ? undefined : `${activeConfig.height}px`}
    >
      <div bind:this={mapContainer} class="map-card-canvas"></div>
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
      <div class="map-card-bottom-controls">
        <button
          type="button"
          class="map-card-recenter-btn"
          aria-label="Recenter map on pin"
          title="Recenter map on pin"
          onclick={handleRecenterClick}
        >
          <Icon name="locate" size={15} />
        </button>
        <ZoomControl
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
      </div>
    </div>
  {:else}
    <div class="map-card-offline-body">
      <Icon name={fallbackBannerIcon} size={20} />
      <p class="map-card-offline-banner" role="status">
        {fallbackBannerText}
      </p>
    </div>
  {/if}
  </article>
</div>
