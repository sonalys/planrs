import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, render, screen } from '@testing-library/svelte'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from 'vitest'
import { documentId } from '@/lib/models/ids'
import { DEFAULT_MAP_CONFIG, type MapBlockConfig } from '@/lib/models/page/map'
import type {
  ReferenceDocumentOption,
  ReferenceTargetDetails,
} from '@/lib/models/page/referencePicker'
import {
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'
import MapBlock from './MapBlock.svelte'

type EventHandler = (event?: unknown) => void

interface MockMarkerInstance {
  lat: number
  lng: number
  options: Record<string, unknown>
  handlers: Map<string, EventHandler[]>
  addTo: Mock<(target: unknown) => MockMarkerInstance>
  setLngLat: Mock<(next: [number, number]) => MockMarkerInstance>
  getLngLat: Mock<() => { lat: number; lng: number }>
  getElement: Mock<() => HTMLElement>
  setDraggable: Mock<(draggable: boolean) => MockMarkerInstance>
  on: Mock<(event: string, handler: EventHandler) => MockMarkerInstance>
  __emit: (event: string, payload?: unknown) => void
}

interface MockControlEntry {
  kind: 'attribution' | 'navigation' | 'custom'
  options: Record<string, unknown>
  position?: string
  element?: HTMLElement
}

interface MockCustomControl {
  onAdd: (map: unknown) => HTMLElement
  onRemove?: (map: unknown) => void
}

interface MockMapInstance {
  container: HTMLElement
  center: { lat: number; lng: number }
  zoom: number
  style: unknown
  options: Record<string, unknown>
  controls: MockControlEntry[]
  customControls: MockCustomControl[]
  handlers: Map<string, EventHandler[]>
  touchZoomRotate: { disableRotation: Mock<() => void> }
  addControl: Mock<(control: unknown, position?: string) => MockMapInstance>
  setStyle: Mock<(nextStyle: unknown) => MockMapInstance>
  setProjection: Mock<(projection: { type: string }) => MockMapInstance>
  getStyle: Mock<() => { layers: Array<{ id: string; type: string }> }>
  setLayoutProperty: Mock<(id: string, name: string, value: unknown) => void>
  easeTo: Mock<
    (
      opts: {
        center?: [number, number]
        zoom?: number
        around?: { lat: number; lng: number } | [number, number]
        bearing?: number
        pitch?: number
        duration?: number
        easeId?: string
      },
      eventData?: Record<string, unknown>,
    ) => MockMapInstance
  >
  jumpTo: Mock<
    (opts: {
      center?: [number, number]
      zoom?: number
      bearing?: number
      pitch?: number
    }) => MockMapInstance
  >
  unproject: Mock<(point: [number, number]) => { lat: number; lng: number }>
  getCenter: Mock<() => { lat: number; lng: number }>
  getZoom: Mock<() => number>
  resize: Mock<() => MockMapInstance>
  remove: Mock<() => void>
  on: Mock<(event: string, handler: EventHandler) => MockMapInstance>
  __emit: (event: string, payload?: unknown) => void
}

const mockState = vi.hoisted(() => {
  const state = {
    importCount: 0,
    cssImportCount: 0,
    workerUrlImportCount: 0,
    throwOnMapConstruct: false,
    startAttribEmpty: false,
    maps: [] as MockMapInstance[],
    markers: [] as MockMarkerInstance[],
    mapSpy: vi.fn(),
    markerSpy: vi.fn(),
    setWorkerUrlSpy: vi.fn(),
    attributionControlSpy: vi.fn(),
    navigationControlSpy: vi.fn(),
  }
  return state
})

vi.mock('maplibre-gl/dist/maplibre-gl.css', () => {
  mockState.cssImportCount += 1
  return {}
})

vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => {
  mockState.workerUrlImportCount += 1
  return { default: '/assets/maplibre-gl-worker-test.mjs' }
})

vi.mock('maplibre-gl', () => {
  mockState.importCount += 1

  class MockAttributionControl {
    readonly kind = 'attribution' as const
    readonly options: Record<string, unknown>
    element: HTMLDetailsElement | null = null
    constructor(options: Record<string, unknown> = {}) {
      this.options = options
      mockState.attributionControlSpy(options)
    }
    onAdd(): HTMLDetailsElement {
      const details = document.createElement('details')
      details.className = mockState.startAttribEmpty
        ? 'maplibregl-ctrl maplibregl-ctrl-attrib maplibregl-attrib-empty'
        : 'maplibregl-ctrl maplibregl-ctrl-attrib maplibregl-compact maplibregl-compact-show'
      if (!mockState.startAttribEmpty) {
        details.setAttribute('open', '')
      }
      const summary = document.createElement('summary')
      summary.className = 'maplibregl-ctrl-attrib-button'
      summary.setAttribute('title', 'Toggle attribution')
      summary.setAttribute('aria-label', 'Toggle attribution')
      const inner = document.createElement('div')
      inner.className = 'maplibregl-ctrl-attrib-inner'
      inner.innerHTML =
        '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank">© OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>'
      details.append(summary, inner)
      this.element = details
      return details
    }
  }

  class MockNavigationControl {
    readonly kind = 'navigation' as const
    readonly options: Record<string, unknown>
    constructor(options: Record<string, unknown> = {}) {
      this.options = options
      mockState.navigationControlSpy(options)
    }
  }

  class MockMap {
    container: HTMLElement
    center: { lat: number; lng: number }
    zoom: number
    style: unknown
    options: Record<string, unknown>
    controls: MockControlEntry[] = []
    customControls: MockCustomControl[] = []
    handlers = new Map<string, EventHandler[]>()
    touchZoomRotate = { disableRotation: vi.fn() }
    addControl: Mock<(control: unknown, position?: string) => MockMapInstance>
    setStyle: Mock<(nextStyle: unknown) => MockMapInstance>
    setProjection: Mock<(projection: { type: string }) => MockMapInstance>
    getStyle: Mock<() => { layers: Array<{ id: string; type: string }> }>
    setLayoutProperty: Mock<(id: string, name: string, value: unknown) => void>
    easeTo: Mock<
      (
        opts: {
          center?: [number, number]
          zoom?: number
          around?: { lat: number; lng: number } | [number, number]
          bearing?: number
          pitch?: number
          duration?: number
          easeId?: string
        },
        eventData?: Record<string, unknown>,
      ) => MockMapInstance
    >
    jumpTo: Mock<
      (opts: {
        center?: [number, number]
        zoom?: number
        bearing?: number
        pitch?: number
      }) => MockMapInstance
    >
    unproject: Mock<(point: [number, number]) => { lat: number; lng: number }>
    getCenter: Mock<() => { lat: number; lng: number }>
    getZoom: Mock<() => number>
    resize: Mock<() => MockMapInstance>
    remove: Mock<() => void>
    on: Mock<(event: string, handler: EventHandler) => MockMapInstance>

    constructor(options: Record<string, unknown>) {
      if (mockState.throwOnMapConstruct) {
        throw new Error('Failed to initialize WebGL')
      }
      const [lng, lat] = (options.center as [number, number]) ?? [0, 0]
      this.container = options.container as HTMLElement
      this.center = { lat, lng }
      this.zoom = (options.zoom as number) ?? 13
      this.style = options.style
      this.options = options

      const self = this as unknown as MockMapInstance

      this.addControl = vi.fn((control: unknown, position?: string) => {
        if (control instanceof MockAttributionControl) {
          const element = control.onAdd()
          this.container.append(element)
          this.controls.push({
            kind: control.kind,
            options: control.options,
            ...(position ? { position } : {}),
            element,
          })
        } else if (control instanceof MockNavigationControl) {
          this.controls.push({
            kind: control.kind,
            options: control.options,
            ...(position ? { position } : {}),
          })
        } else if (
          control &&
          typeof control === 'object' &&
          'onAdd' in control &&
          typeof (control as MockCustomControl).onAdd === 'function'
        ) {
          const custom = control as MockCustomControl
          const element = custom.onAdd(self)
          this.container.append(element)
          this.customControls.push(custom)
          this.controls.push({
            kind: 'custom',
            options: {},
            ...(position ? { position } : {}),
            element,
          })
        }
        return self
      })
      this.setStyle = vi.fn((nextStyle: unknown) => {
        this.style = nextStyle
        return self
      })
      this.setProjection = vi.fn(() => self)
      this.getStyle = vi.fn(() => ({
        layers: [
          { id: 'roads', type: 'line' },
          { id: 'building-3d', type: 'fill-extrusion' },
        ],
      }))
      this.setLayoutProperty = vi.fn()
      this.easeTo = vi.fn(
        (
          opts: {
            center?: [number, number]
            zoom?: number
            around?: { lat: number; lng: number } | [number, number]
            bearing?: number
            pitch?: number
            duration?: number
            easeId?: string
          },
          eventData?: Record<string, unknown>,
        ) => {
          if (opts.center) {
            this.center = { lat: opts.center[1], lng: opts.center[0] }
          }
          if (opts.zoom !== undefined) {
            this.zoom = opts.zoom
          }
          this.__emit('zoomend', eventData)
          return self
        },
      )
      this.jumpTo = vi.fn(
        (opts: {
          center?: [number, number]
          zoom?: number
          bearing?: number
          pitch?: number
        }) => {
          if (opts.center) {
            this.center = { lat: opts.center[1], lng: opts.center[0] }
          }
          if (opts.zoom !== undefined) {
            this.zoom = opts.zoom
          }
          // Simulate MapLibre emitting zoomend during jumpTo to prove no feedback loop.
          this.__emit('zoomend')
          return self
        },
      )
      this.unproject = vi.fn(([x, y]: [number, number]) => ({
        lat: this.center.lat - (y - 160) * 0.0001,
        lng: this.center.lng + (x - 200) * 0.0001,
      }))
      this.getCenter = vi.fn(() => this.center)
      this.getZoom = vi.fn(() => this.zoom)
      this.resize = vi.fn(() => self)
      this.remove = vi.fn(() => {
        for (const custom of this.customControls) {
          custom.onRemove?.(self)
        }
      })
      this.on = vi.fn((event: string, handler: EventHandler) => {
        const list = this.handlers.get(event) ?? []
        list.push(handler)
        this.handlers.set(event, list)
        return self
      })

      mockState.maps.push(self)
      mockState.mapSpy(options)
    }

    __emit(event: string, payload?: unknown): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(payload)
      }
    }
  }

  class MockMarker {
    lat = 0
    lng = 0
    options: Record<string, unknown>
    handlers = new Map<string, EventHandler[]>()
    private readonly el: HTMLElement
    addTo: Mock<(target: unknown) => MockMarkerInstance>
    setLngLat: Mock<(next: [number, number]) => MockMarkerInstance>
    getLngLat: Mock<() => { lat: number; lng: number }>
    getElement: Mock<() => HTMLElement>
    setDraggable: Mock<(draggable: boolean) => MockMarkerInstance>
    on: Mock<(event: string, handler: EventHandler) => MockMarkerInstance>

    constructor(options: Record<string, unknown> = {}) {
      this.options = options
      this.el =
        options.element instanceof HTMLElement
          ? options.element
          : document.createElement('div')
      const self = this as unknown as MockMarkerInstance

      this.addTo = vi.fn(() => self)
      this.setLngLat = vi.fn((next: [number, number]) => {
        this.lng = next[0]
        this.lat = next[1]
        return self
      })
      this.getLngLat = vi.fn(() => ({ lat: this.lat, lng: this.lng }))
      this.getElement = vi.fn(() => this.el)
      this.setDraggable = vi.fn((draggable: boolean) => {
        this.options = { ...this.options, draggable }
        return self
      })
      this.on = vi.fn((event: string, handler: EventHandler) => {
        const list = this.handlers.get(event) ?? []
        list.push(handler)
        this.handlers.set(event, list)
        return self
      })

      mockState.markers.push(self)
      mockState.markerSpy(options)
    }

    __emit(event: string, payload?: unknown): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(payload)
      }
    }
  }

  const maplibregl = {
    Map: MockMap,
    Marker: MockMarker,
    AttributionControl: MockAttributionControl,
    NavigationControl: MockNavigationControl,
    setWorkerUrl: mockState.setWorkerUrlSpy,
  }
  return { default: maplibregl, ...maplibregl }
})

const amsterdam: MapBlockConfig = {
  lat: 52.3702,
  lng: 4.8952,
  zoom: 13,
  label: 'Amsterdam Centraal',
  height: 320,
}

function setColorSchemeMeta(content: 'light' | 'dark' | null): void {
  const existing = document.head.querySelector('meta[name="color-scheme"]')
  if (content === null) {
    existing?.remove()
    return
  }
  if (existing) {
    existing.setAttribute('content', content)
  } else {
    const meta = document.createElement('meta')
    meta.name = 'color-scheme'
    meta.content = content
    document.head.append(meta)
  }
}

describe('MapBlock', () => {
  beforeEach(() => {
    mockState.throwOnMapConstruct = false
    mockState.startAttribEmpty = false
    mockState.maps.length = 0
    mockState.markers.length = 0
    mockState.mapSpy.mockClear()
    mockState.markerSpy.mockClear()
    mockState.setWorkerUrlSpy.mockClear()
    mockState.attributionControlSpy.mockClear()
    mockState.navigationControlSpy.mockClear()
    setColorSchemeMeta(null)
  })

  afterEach(() => {
    setColorSchemeMeta(null)
    vi.restoreAllMocks()
  })

  // FR-MAP-011: offline must never dynamically import MapLibre GL or make network requests.
  it('renders a static offline card without importing MapLibre GL or requesting tiles', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const { container } = render(MapBlock, {
      map: amsterdam,
      canWrite: false,
      networkOnline: false,
    })

    await Promise.resolve()
    await Promise.resolve()

    const card = container.querySelector('article.map-card.map-card-offline')
    expect(card).not.toBeNull()
    expect(screen.getByText('Amsterdam Centraal')).toBeTruthy()
    expect(screen.getByText('52.3702° N, 4.8952° E')).toBeTruthy()
    expect(
      screen.getByText('Map tiles require an internet connection.'),
    ).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Copy coordinates' }),
    ).toBeTruthy()

    // Zero MapLibre GL imports, zero worker URL imports, zero map mounts, zero tile/fetch requests.
    expect(mockState.importCount).toBe(0)
    expect(mockState.cssImportCount).toBe(0)
    expect(mockState.workerUrlImportCount).toBe(0)
    expect(mockState.setWorkerUrlSpy).not.toHaveBeenCalled()
    expect(mockState.mapSpy).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  // FR-MAP-011, FR-MAP-002: Copy coordinates button + live-region confirmation & failure feedback.
  it('copies decimal coordinates and announces success or failure in an external live region', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const { container } = render(MapBlock, {
      map: amsterdam,
      canWrite: false,
      networkOnline: false,
    })

    const copyBtn = screen.getByRole('button', { name: 'Copy coordinates' })
    const status = container.querySelector('.map-card-copy-status')
    expect(status?.getAttribute('role')).toBe('status')
    expect(copyBtn.contains(status)).toBe(false)

    await fireEvent.click(copyBtn)
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('52.3702, 4.8952')
      expect(status?.textContent?.trim()).toBe('Copied')
      expect(copyBtn.hasAttribute('data-copied')).toBe(true)
    })

    writeText.mockRejectedValueOnce(new Error('denied'))
    await fireEvent.click(copyBtn)
    await vi.waitFor(() => {
      expect(status?.textContent?.trim()).toBe('Copy failed')
      expect(copyBtn.hasAttribute('data-failed')).toBe(true)
    })
  })

  // FR-MAP-001, FR-MAP-002, FR-MAP-012, FR-MAP-017: online lazy MapLibre GL rendering, strict 2D Mercator bright style, SVG pin, icon-only header order, and Recenter control.
  it('lazily mounts flat 2D MapLibre GL online with OpenFreeMap bright style, SVG pin, recenter control, and icon-only header order', async () => {
    const onChange = vi.fn()
    const { container } = render(MapBlock, {
      map: null,
      canWrite: true,
      networkOnline: true,
      onChange,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))

    expect(mockState.importCount).toBe(1)
    expect(mockState.cssImportCount).toBe(1)
    expect(mockState.workerUrlImportCount).toBe(1)
    expect(mockState.setWorkerUrlSpy).toHaveBeenCalledWith(
      '/assets/maplibre-gl-worker-test.mjs',
    )
    expect(mockState.mapSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        container: expect.any(HTMLDivElement),
        style: 'https://tiles.openfreemap.org/styles/bright',
        center: [DEFAULT_MAP_CONFIG.lng, DEFAULT_MAP_CONFIG.lat],
        zoom: DEFAULT_MAP_CONFIG.zoom,
        pitch: 0,
        maxPitch: 0,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        scrollZoom: false,
        attributionControl: false,
      }),
    )

    const mapInstance = mockState.maps[0]
    if (!mapInstance) throw new Error('MapLibre not mounted')
    expect(mapInstance.touchZoomRotate.disableRotation).toHaveBeenCalledTimes(1)

    // `style.load` enforces flat Mercator projection and hides 3D extrusions.
    mapInstance.__emit('style.load')
    expect(mapInstance.setProjection).toHaveBeenCalledWith({
      type: 'mercator',
    })
    expect(mapInstance.setLayoutProperty).toHaveBeenCalledWith(
      'building-3d',
      'visibility',
      'none',
    )
    expect(mapInstance.setLayoutProperty).not.toHaveBeenCalledWith(
      'roads',
      'visibility',
      'none',
    )

    expect(
      mapInstance.controls.map(({ kind, options, position }) => ({
        kind,
        options,
        position,
      })),
    ).toEqual([
      { kind: 'attribution', options: { compact: true }, position: 'bottom-right' },
    ])
    expect(mockState.navigationControlSpy).not.toHaveBeenCalled()

    // FR-MAP-017, FR-MAP-021, FR-MAP-022: shared bottom-left percentage
    // ZoomControl + direct Recenter island and top-right Expand island render declaratively using <Icon>.
    const zoomGroup = screen.getByRole('group', { name: 'Zoom' })
    expect(zoomGroup.classList.contains('is-island')).toBe(true)
    const resetZoomBtn = screen.getByRole('button', { name: 'Reset zoom' })
    expect(resetZoomBtn.textContent?.trim()).toBe('100%')
    expect(resetZoomBtn.getAttribute('title')).toBe('Reset zoom (100%)')

    const expandBtn = screen.getByRole('button', {
      name: 'Expand map to full screen',
    })
    expect(expandBtn.getAttribute('aria-pressed')).toBe('false')
    expect(expandBtn.querySelector('svg')).not.toBeNull()

    // FR-MAP-017: Recenter control is a direct single-button island (no padded wrapper)
    // using shared <Icon name="locate" /> and snaps back without mutating coordinates.
    const recenterBtn = screen.getByRole('button', {
      name: 'Recenter map on pin',
    })
    expect(recenterBtn.parentElement?.classList.contains('map-card-bottom-controls')).toBe(
      true,
    )
    expect(container.querySelector('.map-card-control-island')).toBeNull()
    const recenterSvg = recenterBtn.querySelector('svg')
    expect(recenterSvg?.namespaceURI).toBe('http://www.w3.org/2000/svg')
    await fireEvent.click(recenterBtn)
    expect(mapInstance.easeTo).toHaveBeenCalledWith({
      center: [DEFAULT_MAP_CONFIG.lng, DEFAULT_MAP_CONFIG.lat],
      zoom: DEFAULT_MAP_CONFIG.zoom,
      bearing: 0,
      pitch: 0,
      duration: 250,
    })
    expect(onChange).not.toHaveBeenCalled()

    const markerInstance = mockState.markers[0]
    expect(markerInstance?.options).toMatchObject({
      draggable: true,
      anchor: 'bottom',
    })
    const pinSvg = markerInstance?.getElement().querySelector('svg')
    expect(pinSvg).not.toBeNull()
    expect(pinSvg?.namespaceURI).toBe('http://www.w3.org/2000/svg')
    expect(pinSvg?.querySelector('path')).not.toBeNull()
    expect(pinSvg?.querySelector('circle')).not.toBeNull()
    expect(markerInstance?.setLngLat).toHaveBeenCalledWith([
      DEFAULT_MAP_CONFIG.lng,
      DEFAULT_MAP_CONFIG.lat,
    ])

    // FR-MAP-002: Header actions reuse shared `.icon-button.borderless` in exact order: Copy -> Edit -> Open in OpenStreetMap.
    const actionControls = [
      ...container.querySelectorAll<HTMLElement>(
        '.map-card-actions button.map-card-icon-btn, .map-card-actions a.map-card-icon-btn',
      ),
    ]
    expect(
      actionControls.map((el) => el.getAttribute('aria-label')),
    ).toEqual(['Copy coordinates', 'Edit location', 'Open in OpenStreetMap'])
    for (const control of actionControls) {
      expect(control.classList.contains('icon-button')).toBe(true)
      expect(control.classList.contains('borderless')).toBe(true)
      expect(control.textContent?.trim()).toBe('')
      expect(control.querySelector('svg')).not.toBeNull()
    }

    const link = screen.getByRole('link', { name: 'Open in OpenStreetMap' })
    expect(link.getAttribute('href')).toBe(
      'https://www.openstreetmap.org/?mlat=52.3702&mlon=4.8952#map=13/52.3702/4.8952',
    )
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(link.getAttribute('referrerpolicy')).toBe('no-referrer')
  })

  // FR-MAP-012: reactive OpenFreeMap light/dark style switching via color-scheme meta.
  it('loads OpenFreeMap fiord vector style in dark mode and swaps styles reactively', async () => {
    setColorSchemeMeta('dark')
    render(MapBlock, {
      map: amsterdam,
      canWrite: false,
      networkOnline: true,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
    const mapInstance = mockState.maps[0]
    expect(mapInstance?.style).toBe('https://tiles.openfreemap.org/styles/fiord')

    setColorSchemeMeta('light')
    await vi.waitFor(() => {
      expect(mapInstance?.setStyle).toHaveBeenCalledWith(
        'https://tiles.openfreemap.org/styles/bright',
      )
    })
  })

  // FR-MAP-001: graceful fallback when WebGL initialization throws.
  it('renders a static fallback notice when WebGL initialization fails', async () => {
    mockState.throwOnMapConstruct = true
    render(MapBlock, {
      map: amsterdam,
      canWrite: false,
      networkOnline: true,
    })

    await vi.waitFor(() => {
      expect(
        screen.getByText('Interactive map requires WebGL.'),
      ).toBeTruthy()
    })
    expect(screen.getByText('Amsterdam Centraal')).toBeTruthy()
    expect(screen.getByText('52.3702° N, 4.8952° E')).toBeTruthy()
  })

  // FR-MAP-004, FR-MAP-005: click-to-move and drag-to-move pin for writers.
  it('commits updated coordinates when a writer clicks the map or drags the pin', async () => {
    const onChange = vi.fn()
    render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: true,
      onChange,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
    const mapInstance = mockState.maps[0]
    const markerInstance = mockState.markers[0]
    if (!mapInstance || !markerInstance) throw new Error('MapLibre not mounted')

    // Click to move pin (FR-MAP-004)
    mapInstance.__emit('click', { lngLat: { lat: 48.856614, lng: 2.352222 } })
    expect(markerInstance.setLngLat).toHaveBeenCalledWith([2.352222, 48.856614])
    expect(onChange).toHaveBeenLastCalledWith({
      lat: 48.856614,
      lng: 2.352222,
      zoom: 13,
      height: 320,
      label: 'Amsterdam Centraal',
    })

    // Drag to move pin (FR-MAP-005)
    markerInstance.setLngLat([-0.127758, 51.507351])
    markerInstance.__emit('dragend')
    expect(onChange).toHaveBeenLastCalledWith({
      lat: 51.507351,
      lng: -0.127758,
      zoom: 13,
      height: 320,
      label: 'Amsterdam Centraal',
    })
  })

  // FR-MAP-006: zoom gesture sync without programmatic feedback loops.
  it('syncs user zoom changes without emitting on programmatic prop updates', async () => {
    const onChange = vi.fn()
    const { rerender } = render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: true,
      onChange,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
    const mapInstance = mockState.maps[0]
    if (!mapInstance) throw new Error('MapLibre not mounted')

    // User gesture changes zoom from 13 -> 16
    mapInstance.getZoom.mockReturnValue(16)
    mapInstance.__emit('zoomend')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith({
      lat: 52.3702,
      lng: 4.8952,
      zoom: 16,
      height: 320,
      label: 'Amsterdam Centraal',
    })

    onChange.mockClear()

    // Programmatic update via props updates MapLibre in place without recreating
    // the map or triggering a feedback-loop onChange (even when jumpTo emits zoomend)
    await rerender({
      map: { ...amsterdam, lat: 40.7128, lng: -74.006, zoom: 11 },
      canWrite: true,
      networkOnline: true,
      onChange,
    })

    expect(mockState.maps).toHaveLength(1)
    expect(mapInstance.remove).not.toHaveBeenCalled()
    expect(mapInstance.jumpTo).toHaveBeenCalledWith({
      center: [-74.006, 40.7128],
      zoom: 11,
    })
    expect(onChange).not.toHaveBeenCalled()

    // Revoking write access disables marker dragging in place without remounting
    const markerInstance = mockState.markers[0]
    await rerender({
      map: { ...amsterdam, lat: 40.7128, lng: -74.006, zoom: 11 },
      canWrite: false,
      networkOnline: true,
      onChange,
    })
    expect(mockState.maps).toHaveLength(1)
    expect(markerInstance?.setDraggable).toHaveBeenCalledWith(false)
  })

  // FR-MAP-007, FR-MAP-008: inline location editor, URL parsing, and validation.
  it('validates and saves coordinates, map URLs, label, and zoom from the inline editor', async () => {
    const onChange = vi.fn()
    render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: false,
      onChange,
    })

    const editBtn = screen.getByRole('button', { name: 'Edit location' })
    expect(editBtn.getAttribute('aria-expanded')).toBe('false')

    await fireEvent.click(editBtn)
    expect(editBtn.getAttribute('aria-expanded')).toBe('true')

    const locationInput = screen.getByLabelText('Location or map URL')
    const labelInput = screen.getByLabelText('Place label')
    const zoomInput = screen.getByLabelText(/Zoom/)
    expect(locationInput.getAttribute('aria-invalid')).toBe('false')
    expect(screen.getByRole('alert').textContent?.trim()).toBe('')

    // Invalid location marks aria-invalid, shows error, focuses input, and blocks submit
    await fireEvent.input(locationInput, { target: { value: 'not valid' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onChange).not.toHaveBeenCalled()
    expect(locationInput.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toContain('Enter coordinates')
    expect(document.activeElement).toBe(locationInput)

    // Pasting an OSM URL adopts its zoom when the zoom field wasn't manually edited
    await fireEvent.input(locationInput, {
      target: {
        value: 'https://www.openstreetmap.org/#map=16/35.6762/139.6503',
      },
    })
    await fireEvent.input(labelInput, { target: { value: 'Tokyo' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onChange).toHaveBeenCalledWith({
      lat: 35.6762,
      lng: 139.6503,
      zoom: 16,
      height: 320,
      label: 'Tokyo',
    })
    expect(editBtn.getAttribute('aria-expanded')).toBe('false')

    // Re-open and test manual zoom override with geo: URI
    await fireEvent.click(editBtn)
    const locationInput2 = screen.getByLabelText('Location or map URL')
    const zoomInput2 = screen.getByLabelText(/Zoom/)
    await fireEvent.input(locationInput2, {
      target: { value: 'geo:-33.8688,151.2093?z=15' },
    })
    await fireEvent.input(zoomInput2, { target: { value: '10' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onChange).toHaveBeenLastCalledWith({
      lat: -33.8688,
      lng: 151.2093,
      zoom: 10,
      height: 320,
      label: 'Amsterdam Centraal',
    })

    // Re-open and test Google Maps URL with @lat,lng,Zz
    await fireEvent.click(editBtn)
    const locationInput3 = screen.getByLabelText('Location or map URL')
    await fireEvent.input(locationInput3, {
      target: {
        value:
          'https://www.google.com/maps/place/Paris/@48.8566,2.3522,14z/data=!3m1',
      },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onChange).toHaveBeenLastCalledWith({
      lat: 48.8566,
      lng: 2.3522,
      zoom: 14,
      height: 320,
      label: 'Amsterdam Centraal',
    })
    expect(zoomInput).toBeTruthy()
  })

  // FR-MAP-009: IME-safe Enter submit and Escape cancel.
  it('blocks Enter submission during IME composition and cancels on Escape', async () => {
    const onChange = vi.fn()
    render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: false,
      onChange,
    })

    const editBtn = screen.getByRole('button', { name: 'Edit location' })
    await fireEvent.click(editBtn)

    const locationInput = screen.getByLabelText('Location or map URL')
    await fireEvent.input(locationInput, {
      target: { value: '48.8566, 2.3522' },
    })

    // IME composing (standard isComposing)
    await fireEvent.keyDown(locationInput, {
      key: 'Enter',
      isComposing: true,
    })
    expect(onChange).not.toHaveBeenCalled()

    // Safari WebKit 165004 fallback (keyCode 229)
    await fireEvent.keyDown(locationInput, {
      key: 'Enter',
      isComposing: false,
      keyCode: 229,
    })
    expect(onChange).not.toHaveBeenCalled()

    // IME Escape is ignored; normal Escape stops propagation and restores focus
    await fireEvent.keyDown(locationInput, {
      key: 'Escape',
      isComposing: true,
    })
    expect(editBtn.getAttribute('aria-expanded')).toBe('true')

    const parentEscape = vi.fn()
    document.addEventListener('keydown', parentEscape)
    await fireEvent.keyDown(locationInput, { key: 'Escape' })
    document.removeEventListener('keydown', parentEscape)
    expect(parentEscape).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    expect(editBtn.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(editBtn)

    // Normal Enter submits cleanly
    await fireEvent.click(editBtn)
    const locationInputAgain = screen.getByLabelText('Location or map URL')
    await fireEvent.input(locationInputAgain, {
      target: { value: '48.8566, 2.3522' },
    })
    await fireEvent.keyDown(locationInputAgain, {
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
    })
    expect(onChange).toHaveBeenCalledWith({
      lat: 48.8566,
      lng: 2.3522,
      zoom: 13,
      height: 320,
      label: 'Amsterdam Centraal',
    })
  })

  // FR-MAP-010: read-only mode for readers.
  it('renders read-only for readers and ignores click, drag, and zoom mutations', async () => {
    const onChange = vi.fn()
    render(MapBlock, {
      map: amsterdam,
      canWrite: false,
      networkOnline: true,
      onChange,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))

    expect(screen.queryByRole('button', { name: 'Edit location' })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Copy coordinates' }),
    ).toBeTruthy()
    expect(
      screen.getByRole('link', { name: 'Open in OpenStreetMap' }),
    ).toBeTruthy()

    const mapInstance = mockState.maps[0]
    const markerInstance = mockState.markers[0]
    if (!mapInstance || !markerInstance) throw new Error('MapLibre not mounted')

    expect(markerInstance.options.draggable).toBe(false)
    mapInstance.__emit('click', { lngLat: { lat: 10, lng: 20 } })
    markerInstance.__emit('dragend')
    mapInstance.getZoom.mockReturnValue(17)
    mapInstance.__emit('zoomend')
    expect(onChange).not.toHaveBeenCalled()
  })

  // FR-MAP-011: cleanup removes MapLibre on going offline and on unmount.
  it('calls map.remove() when going offline and on unmount', async () => {
    const { container, rerender, unmount } = render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: true,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
    const firstMap = mockState.maps[0]
    if (!firstMap) throw new Error('MapLibre not mounted')

    // Transition online -> offline
    await rerender({
      map: amsterdam,
      canWrite: true,
      networkOnline: false,
    })
    expect(firstMap.remove).toHaveBeenCalledTimes(1)
    expect(
      container.querySelector('article.map-card.map-card-offline'),
    ).not.toBeNull()

    // Transition offline -> online, then unmount
    await rerender({
      map: amsterdam,
      canWrite: true,
      networkOnline: true,
    })
    await vi.waitFor(() => expect(mockState.maps).toHaveLength(2))
    const secondMap = mockState.maps[1]
    if (!secondMap) throw new Error('Second MapLibre instance not mounted')

    unmount()
    expect(secondMap.remove).toHaveBeenCalledTimes(1)
  })

  // FR-MAP-012, FR-MAP-021, FR-MAP-022: canvas-matched islands, token-themed attribution, zero CSS invert(), and z-index isolation.
  it('themes floating islands and attribution without invert() filters and isolates inline z-index below --z-menu', () => {
    const cssPath = resolve(
      import.meta.dirname,
      '../../../styles/map-block.css',
    )
    const css = readFileSync(cssPath, 'utf8')

    expect(css).toContain('container-type: inline-size')
    expect(css).toContain('@container (min-width:')
    expect(css).toContain('@media (prefers-color-scheme: dark)')
    expect(css).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="dark"])',
    )
    expect(css).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="light"])',
    )
    expect(css).toContain('--canvas-island:')
    expect(css).toContain('--canvas-island-shadow:')
    expect(css).toContain('.map-card-bottom-controls')
    expect(css).toContain('.map-card-expand')
    expect(css).toContain('.map-card-recenter-btn')
    expect(css).not.toContain('.map-card-control-island')
    expect(css).toContain(
      'linear-gradient(var(--canvas-island-hover), var(--canvas-island-hover))',
    )
    expect(css).toContain('.map-card.expanded')
    expect(css).toContain('z-index: var(--z-fullscreen)')
    expect(css).toContain('.maplibregl-ctrl-attrib')
    expect(css).toContain('.maplibregl-ctrl-attrib-button:focus')
    expect(css).toContain('.maplibregl-ctrl-attrib a:focus-visible')
    expect(css).not.toContain('.maplibregl-ctrl-group')
    expect(css).not.toContain('.maplibregl-ctrl-icon')
    expect(css).not.toContain('invert(')
    expect(css).not.toContain('.leaflet-')

    expect(css).toContain('.maplibregl-ctrl-attrib-button::before')
    expect(css).toContain('background-color: var(--muted)')
    expect(css).toContain('forced-color-adjust: none')
    expect(css).toContain('mask:')

    // All inline MapLibre / floating control numeric z-indices stay strictly below --z-menu (30).
    for (const match of css.matchAll(/z-index:\s*(\d+)/g)) {
      expect(Number(match[1])).toBeLessThan(30)
    }

    // FR-MAP-018: selected map card mirrors CanvasBlock's accent active border
    // and halo (scoped to :not(.expanded)), suppresses under [data-in-selection],
    // provides forced-colors Highlight outline fallback, and suppresses stray carets outside inputs.
    expect(css).toContain('.map-card:not(.expanded)[data-map-selected]')
    expect(css).toContain('inset 0 0 0 1px var(--accent)')
    expect(css).toContain('0 0 0 3px var(--accent-soft)')
    expect(css).toContain('.page-block-content[data-in-selection] .map-card')
    expect(css).toContain('outline: 2px solid Highlight')
    expect(css).toContain('caret-color: transparent')
    expect(css).toContain('.map-card :is(input, textarea, [contenteditable="true"])')
    expect(css).toContain('caret-color: auto')
  })

  // FR-MAP-018: selected active state toggles like CanvasBlock for both online and offline cards.
  it('toggles selected state on pointer/focus inside online and offline map cards and clears on outside interaction', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Outside'
    document.body.append(outside)
    try {
      const { container, rerender } = render(MapBlock, {
        map: amsterdam,
        canWrite: true,
        networkOnline: true,
      })
      await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))

      const card = container.querySelector<HTMLElement>('article.map-card')
      const header = container.querySelector<HTMLElement>('.map-card-header')
      const editBtn = screen.getByRole('button', { name: 'Edit location' })
      if (!card || !header) throw new Error('map card missing')

      expect(card.getAttribute('tabindex')).toBe('-1')
      expect(card.hasAttribute('data-map-selected')).toBe(false)

      // Clicking header selects card; moving focus within keeps it selected.
      await fireEvent.pointerDown(header, { pointerType: 'mouse' })
      expect(card.hasAttribute('data-map-selected')).toBe(true)

      await fireEvent.focusIn(editBtn)
      await fireEvent.focusOut(header, { relatedTarget: editBtn })
      expect(card.hasAttribute('data-map-selected')).toBe(true)

      // Focusing an element outside clears selection.
      await fireEvent.focusOut(editBtn, { relatedTarget: outside })
      expect(card.hasAttribute('data-map-selected')).toBe(false)

      // Works identically in offline static fallback mode.
      await rerender({
        map: amsterdam,
        canWrite: false,
        networkOnline: false,
      })
      const offlineBody = container.querySelector<HTMLElement>(
        '.map-card-offline-body',
      )
      if (!offlineBody) throw new Error('offline body missing')
      await fireEvent.pointerDown(offlineBody, { pointerType: 'mouse' })
      expect(card.hasAttribute('data-map-selected')).toBe(true)

      // Pointerdown outside clears selection even without focusout.
      await fireEvent.pointerDown(outside, { pointerType: 'mouse' })
      expect(card.hasAttribute('data-map-selected')).toBe(false)
    } finally {
      outside.remove()
    }
  })

  // FR-MAP-019: Ctrl/Meta+wheel zooms the interactive map without page zoom; plain scroll leaves scrolling to the page.
  it('zooms on Ctrl/Meta+wheel with preventDefault while leaving plain scroll and offline cards to the page', async () => {
    const onChange = vi.fn()
    const { container, rerender } = render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: true,
      onChange,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
    const mapInstance = mockState.maps[0]
    const card = container.querySelector<HTMLElement>('article.map-card')
    const header = container.querySelector<HTMLElement>('.map-card-header')
    const canvasHost = container.querySelector<HTMLElement>('.map-card-canvas')
    if (!mapInstance || !card || !header || !canvasHost) {
      throw new Error('map elements missing')
    }
    canvasHost.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 400, height: 320 }) as DOMRect

    // Unselected plain wheel over map leaves scrolling to the page.
    const plainUnselected = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -120,
    })
    canvasHost.dispatchEvent(plainUnselected)
    expect(plainUnselected.defaultPrevented).toBe(false)
    expect(mapInstance.easeTo).not.toHaveBeenCalled()

    // Unselected Ctrl+wheel over header is ignored; over viewport zooms map (matching Canvas).
    const ctrlHeaderUnselected = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -120,
    })
    header.dispatchEvent(ctrlHeaderUnselected)
    expect(ctrlHeaderUnselected.defaultPrevented).toBe(false)
    expect(mapInstance.easeTo).not.toHaveBeenCalled()

    const ctrlViewportUnselected = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -200,
      clientX: 250,
      clientY: 170,
    })
    canvasHost.dispatchEvent(ctrlViewportUnselected)
    expect(ctrlViewportUnselected.defaultPrevented).toBe(true)
    expect(mapInstance.unproject).toHaveBeenCalledWith([150, 120])
    expect(mapInstance.easeTo).toHaveBeenCalledWith({
      zoom: 13.5,
      around: {
        lat: expect.closeTo(52.3742, 5),
        lng: expect.closeTo(4.8902, 5),
      },
      duration: 0,
    })

    // Ctrl+wheel on a Text node inside the viewport while unselected still zooms.
    mapInstance.easeTo.mockClear()
    const viewportTextHost = document.createElement('span')
    const viewportTextNode = document.createTextNode('Attribution')
    viewportTextHost.append(viewportTextNode)
    canvasHost.append(viewportTextHost)
    const ctrlViewportTextUnselected = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -120,
      clientX: 250,
      clientY: 170,
    })
    viewportTextNode.dispatchEvent(ctrlViewportTextUnselected)
    expect(ctrlViewportTextUnselected.defaultPrevented).toBe(true)
    expect(mapInstance.easeTo).toHaveBeenCalledTimes(1)
    viewportTextHost.remove()
    mapInstance.zoom = 13.5

    mapInstance.easeTo.mockClear()

    // Select the map card: plain scroll STILL scrolls the page, Ctrl+wheel zooms even on header.
    await fireEvent.pointerDown(card, { pointerType: 'mouse' })
    expect(card.hasAttribute('data-map-selected')).toBe(true)

    const plainSelected = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: 120,
    })
    canvasHost.dispatchEvent(plainSelected)
    expect(plainSelected.defaultPrevented).toBe(false)
    expect(mapInstance.easeTo).not.toHaveBeenCalled()

    // Meta+wheel on selected header zooms around viewport center (no around point).
    const metaHeaderSelected = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      metaKey: true,
      deltaMode: 1, // Firefox line mode: -3 * 32 = -96 -> +0.24 zoom
      deltaY: -3,
    })
    header.dispatchEvent(metaHeaderSelected)
    expect(metaHeaderSelected.defaultPrevented).toBe(true)
    expect(mapInstance.easeTo).toHaveBeenCalledWith({
      zoom: expect.closeTo(13.74, 4),
      duration: 0,
    })
    expect(onChange).toHaveBeenCalledWith({
      lat: 52.3702,
      lng: 4.8952,
      zoom: 14,
      height: 320,
      label: 'Amsterdam Centraal',
    })

    // At MAX_MAP_ZOOM boundary, Ctrl+wheel still cancels browser page zoom without extra easeTo.
    mapInstance.easeTo.mockClear()
    mapInstance.zoom = 19
    const atMaxWheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -200,
    })
    canvasHost.dispatchEvent(atMaxWheel)
    expect(atMaxWheel.defaultPrevented).toBe(true)
    expect(mapInstance.easeTo).not.toHaveBeenCalled()

    // Ctrl+wheel inside open inline location editor (both element and Text node targets) is not intercepted.
    await fireEvent.click(screen.getByRole('button', { name: 'Edit location' }))
    const locationInput = screen.getByLabelText('Location or map URL')
    const editorWheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -120,
    })
    locationInput.dispatchEvent(editorWheel)
    expect(editorWheel.defaultPrevented).toBe(false)

    const editorLabel = container.querySelector('.map-card-editor label')
    const editorTextNode = editorLabel?.firstChild
    if (!editorTextNode || editorTextNode.nodeType !== Node.TEXT_NODE) {
      throw new Error('editor label text node missing')
    }
    const editorTextWheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -120,
    })
    editorTextNode.dispatchEvent(editorTextWheel)
    expect(editorTextWheel.defaultPrevented).toBe(false)
    expect(mapInstance.easeTo).not.toHaveBeenCalled()

    // Offline fallback card never intercepts Ctrl+wheel.
    await rerender({
      map: amsterdam,
      canWrite: false,
      networkOnline: false,
      onChange,
    })
    const offlineWheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -120,
    })
    card.dispatchEvent(offlineWheel)
    expect(offlineWheel.defaultPrevented).toBe(false)
  })

  // FR-MAP-020: zooming after panning away from the pin never re-centers onto the pin.
  it('preserves a panned viewport center when zooming in or out without snapping back to the pin', async () => {
    const onChange = vi.fn()
    const { rerender } = render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: true,
      onChange,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
    const mapInstance = mockState.maps[0]
    if (!mapInstance) throw new Error('MapLibre not mounted')

    // Simulate user panning the viewport away from Amsterdam pin to Rotterdam.
    const pannedCenter = { lat: 51.9244, lng: 4.4777 }
    mapInstance.center = { ...pannedCenter }

    // User zooms in via +/- or Ctrl+scroll (fractional zoom 13.6 -> rounds to 14).
    mapInstance.zoom = 13.6
    mapInstance.__emit('zoomend')
    expect(onChange).toHaveBeenCalledWith({
      lat: amsterdam.lat,
      lng: amsterdam.lng,
      zoom: 14,
      height: 320,
      label: 'Amsterdam Centraal',
    })

    // Parent echoes persisted zoom prop back to MapBlock: must NOT call jumpTo or snap to pin!
    await rerender({
      map: { ...amsterdam, zoom: 14 },
      canWrite: true,
      networkOnline: true,
      onChange,
    })
    expect(mapInstance.jumpTo).not.toHaveBeenCalled()
    expect(mapInstance.center).toEqual(pannedCenter)
    expect(mapInstance.zoom).toBe(13.6)

    // Changing only the label while panned also preserves the panned viewport center.
    await rerender({
      map: { ...amsterdam, zoom: 14, label: 'Renamed' },
      canWrite: true,
      networkOnline: true,
      onChange,
    })
    expect(mapInstance.jumpTo).not.toHaveBeenCalled()
    expect(mapInstance.center).toEqual(pannedCenter)

    // An external zoom-only update (e.g. remote collaborator or inline editor zoom)
    // updates zoom without resetting the panned center onto the pin.
    await rerender({
      map: { ...amsterdam, zoom: 11, label: 'Renamed' },
      canWrite: true,
      networkOnline: true,
      onChange,
    })
    expect(mapInstance.jumpTo).toHaveBeenCalledWith({ zoom: 11 })
    expect(mapInstance.center).toEqual(pannedCenter)

    // Explicit Recenter map on pin still recenters onto the pin coordinates.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Recenter map on pin' }),
    )
    expect(mapInstance.easeTo).toHaveBeenCalledWith({
      center: [amsterdam.lng, amsterdam.lat],
      zoom: 11,
      bearing: 0,
      pitch: 0,
      duration: 250,
    })
  })

  // FR-MAP-020: rapid/async multi-step zoom commits before props echo back never yank zoom via jumpTo.
  it('ignores queued intermediate zoom echoes during rapid async zoom bursts without yanking the camera', async () => {
    const onChange = vi.fn()
    const { rerender } = render(MapBlock, {
      map: amsterdam,
      canWrite: true,
      networkOnline: true,
      onChange,
    })

    await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
    const mapInstance = mockState.maps[0]
    if (!mapInstance) throw new Error('MapLibre not mounted')

    const pannedCenter = { lat: 51.9244, lng: 4.4777 }
    mapInstance.center = { ...pannedCenter }

    // Burst 1: zoom 13.0 -> 13.6 (commits 14), then 13.6 -> 14.6 (commits 15) before parent echoes.
    mapInstance.zoom = 13.6
    mapInstance.__emit('zoomend')
    mapInstance.zoom = 14.6
    mapInstance.__emit('zoomend')
    expect(onChange).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ zoom: 14 }),
    )
    expect(onChange).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ zoom: 15 }),
    )

    // Intermediate echo (14) and final echo (15) arrive asynchronously: neither calls jumpTo.
    await rerender({
      map: { ...amsterdam, zoom: 14 },
      canWrite: true,
      networkOnline: true,
      onChange,
    })
    expect(mapInstance.jumpTo).not.toHaveBeenCalled()
    expect(mapInstance.zoom).toBe(14.6)
    expect(mapInstance.center).toEqual(pannedCenter)

    await rerender({
      map: { ...amsterdam, zoom: 15 },
      canWrite: true,
      networkOnline: true,
      onChange,
    })
    expect(mapInstance.jumpTo).not.toHaveBeenCalled()
    expect(mapInstance.zoom).toBe(14.6)
    expect(mapInstance.center).toEqual(pannedCenter)

    // Burst 2: zoom 14.6 -> 15.6 (commits 16), then nudge back 15.6 -> 15.4 (rounds to activeConfig.zoom=15).
    // The in-flight echo for 16 must still be recognized as local and not jump the camera to 16.
    mapInstance.zoom = 15.6
    mapInstance.__emit('zoomend')
    mapInstance.zoom = 15.4
    mapInstance.__emit('zoomend')
    await rerender({
      map: { ...amsterdam, zoom: 16 },
      canWrite: true,
      networkOnline: true,
      onChange,
    })
    expect(mapInstance.jumpTo).not.toHaveBeenCalled()
    expect(mapInstance.zoom).toBe(15.4)
    expect(mapInstance.center).toEqual(pannedCenter)

    // Without an onChange handler, zoomend must not enqueue false local echoes,
    // so a subsequent external prop zoom update still calls jumpTo({ zoom }).
    await rerender({
      map: { ...amsterdam, zoom: 16 },
      canWrite: true,
      networkOnline: true,
      onChange: undefined,
    })
    mapInstance.zoom = 17.2
    mapInstance.__emit('zoomend')
    mapInstance.zoom = 15.8
    await rerender({
      map: { ...amsterdam, zoom: 17 },
      canWrite: true,
      networkOnline: true,
      onChange: undefined,
    })
    expect(mapInstance.jumpTo).toHaveBeenCalledWith({ zoom: 17 })
    expect(mapInstance.center).toEqual(pannedCenter)
  })

  // FR-MAP-013, FR-MAP-015, FR-MAP-016: linked location references from page coordinates properties.
  describe('linked location references (FR-MAP-013, FR-MAP-015, FR-MAP-016)', () => {
    const venuePageId = documentId('0190a000-0000-7000-8000-00000000aa21')
    const notesPageId = documentId('0190a000-0000-7000-8000-00000000aa22')

    const linkOptions: ReferenceDocumentOption[] = [
      { id: venuePageId, title: 'Conference Venue' },
      { id: notesPageId, title: 'Meeting Notes' },
    ]

    const targetDetails: Record<string, ReferenceTargetDetails> = {
      [venuePageId]: {
        properties: [
          { path: 'title', label: 'Title', depth: 0, value: 'Conference Venue', type: 'string' },
          {
            path: 'location',
            label: 'Location',
            depth: 0,
            value: '48.8566, 2.3522',
            type: 'coordinates',
          },
          {
            path: 'backup_site',
            label: 'Backup Site',
            depth: 0,
            value: '51.5074, -0.1278',
            type: 'coordinates',
          },
        ],
        sections: [],
      },
      [notesPageId]: {
        properties: [
          { path: 'title', label: 'Title', depth: 0, value: 'Meeting Notes', type: 'string' },
        ],
        sections: [],
      },
    }

    it('lets a writer pick a page and coordinates property, showing empty notice on pages without coordinates', async () => {
      const onChange = vi.fn()
      const loadReferenceTarget = vi.fn(
        async (id: typeof venuePageId) =>
          targetDetails[id] ?? { properties: [], sections: [] },
      )

      render(MapBlock, {
        map: amsterdam,
        canWrite: true,
        networkOnline: false,
        linkOptions,
        loadReferenceTarget,
        onChange,
      })

      await fireEvent.click(screen.getByRole('button', { name: 'Edit location' }))
      await fireEvent.click(screen.getByRole('button', { name: 'Page property' }))

      // Pick a page without coordinates properties -> shows empty hint.
      await fireEvent.click(screen.getByRole('button', { name: 'Search pages' }))
      await fireEvent.click(screen.getByRole('option', { name: 'Meeting Notes' }))
      await vi.waitFor(() => {
        expect(
          screen.getByText('This page has no coordinates properties.'),
        ).toBeTruthy()
      })

      // Pressing Escape from Page property mode (e.g. SegmentedControl) cancels cleanly.
      const pagePropTab = screen.getByRole('button', { name: 'Page property' })
      await fireEvent.keyDown(pagePropTab, { key: 'Escape' })
      expect(
        screen
          .getByRole('button', { name: 'Edit location' })
          .getAttribute('aria-expanded'),
      ).toBe('false')

      // Re-open in Page property mode and pick a page with coordinates properties.
      await fireEvent.click(screen.getByRole('button', { name: 'Edit location' }))
      await fireEvent.click(screen.getByRole('button', { name: 'Page property' }))
      await fireEvent.click(screen.getByRole('button', { name: 'Search pages' }))
      await fireEvent.click(
        screen.getByRole('option', { name: 'Conference Venue' }),
      )
      const select = (await screen.findByLabelText(
        'Coordinates property',
      )) as HTMLSelectElement
      const optionValues = [...select.options].map((opt) => opt.value)
      expect(optionValues).toEqual(['location', 'backup_site'])

      await fireEvent.change(select, { target: { value: 'backup_site' } })
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }))

      expect(onChange).toHaveBeenCalledWith({
        lat: 51.5074,
        lng: -0.1278,
        zoom: 13,
        height: 320,
        label: 'Amsterdam Centraal',
        ref: { $ref: venuePageId, property: 'backup_site' },
      })
    })

    it('renders live linked coordinates, opens the source page on click, locks pin movement while preserving zoom, and unlinks cleanly', async () => {
      const onChange = vi.fn()
      const openDocumentReference = vi.fn()
      const loadReferenceTarget = vi.fn(
        async (id: typeof venuePageId) =>
          targetDetails[id] ?? { properties: [], sections: [] },
      )
      const linkedMap: MapBlockConfig = {
        lat: 52.3702,
        lng: 4.8952,
        zoom: 13,
        height: 320,
        label: 'Venue',
        ref: { $ref: venuePageId, property: 'location' },
      }
      const refKey = referenceValueKey(venuePageId, null, 'location')

      const { container, rerender } = render(MapBlock, {
        map: linkedMap,
        canWrite: true,
        networkOnline: true,
        linkOptions,
        referenceValues: { [refKey]: '48.8566, 2.3522' },
        loadReferenceTarget,
        openDocumentReference,
        onChange,
      })

      await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
      const mapInstance = mockState.maps[0]
      const markerInstance = mockState.markers[0]
      if (!mapInstance || !markerInstance) throw new Error('MapLibre not mounted')

      // FR-MAP-024: Linked map hides raw coordinates text in header and shows only the reference,
      // while still resolving live coordinates (Paris) for the map, copy, and OSM link.
      expect(container.querySelector('.map-card-coords')).toBeNull()
      expect(screen.queryByText('48.8566° N, 2.3522° E')).toBeNull()
      expect(screen.queryByText('52.3702° N, 4.8952° E')).toBeNull()
      expect(mapInstance.options.center).toEqual([2.3522, 48.8566])
      expect(markerInstance.options.draggable).toBe(false)
      expect(
        screen.getByRole('link', { name: 'Open in OpenStreetMap' }).getAttribute('href'),
      ).toContain('mlat=48.8566&mlon=2.3522')

      // Source link opens the referenced document property.
      const sourceBtn = screen.getByRole('button', {
        name: 'Open linked location: Conference Venue · location',
      })
      await fireEvent.click(sourceBtn)
      expect(openDocumentReference).toHaveBeenCalledWith(
        venuePageId,
        null,
        'location',
      )

      // Pin click and drag are ignored while linked, but zoom still saves preserving ref.
      mapInstance.__emit('click', { lngLat: { lat: 10, lng: 20 } })
      markerInstance.__emit('dragend')
      expect(onChange).not.toHaveBeenCalled()

      mapInstance.getZoom.mockReturnValue(15)
      mapInstance.__emit('zoomend')
      expect(onChange).toHaveBeenCalledWith({
        lat: 48.8566,
        lng: 2.3522,
        zoom: 15,
        height: 320,
        label: 'Venue',
        ref: { $ref: venuePageId, property: 'location' },
      })

      onChange.mockClear()

      // Live reference value update moves the map camera & pin in place while keeping coordinates hidden in header.
      await rerender({
        map: linkedMap,
        canWrite: true,
        networkOnline: true,
        linkOptions,
        referenceValues: { [refKey]: '35.6762, 139.6503' },
        loadReferenceTarget,
        openDocumentReference,
        onChange,
      })
      expect(container.querySelector('.map-card-coords')).toBeNull()
      expect(screen.queryByText('35.6762° N, 139.6503° E')).toBeNull()
      expect(
        screen.getByRole('link', { name: 'Open in OpenStreetMap' }).getAttribute('href'),
      ).toContain('mlat=35.6762&mlon=139.6503')
      expect(mapInstance.jumpTo).toHaveBeenCalledWith({
        center: [139.6503, 35.6762],
        zoom: 13,
      })

      // Going offline with a resolved linked map STILL hides coordinates and shows only the reference.
      await rerender({
        map: { ...linkedMap, label: undefined },
        canWrite: true,
        networkOnline: false,
        linkOptions,
        referenceValues: { [refKey]: '35.6762, 139.6503' },
        loadReferenceTarget,
        openDocumentReference,
        onChange,
      })
      expect(container.querySelector('.map-card-coords')).toBeNull()
      expect(screen.queryByText('35.6762° N, 139.6503° E')).toBeNull()
      const primaryRefBtn = screen.getByRole('button', {
        name: 'Open linked location: Conference Venue · location',
      })
      expect(primaryRefBtn.classList.contains('map-card-source-primary')).toBe(
        true,
      )
      expect(
        container.querySelector('article.map-card')?.getAttribute('aria-label'),
      ).toBe('Map: Conference Venue · location')

      // Unlinking removes ref and keeps the current resolved coordinates.
      await rerender({
        map: linkedMap,
        canWrite: true,
        networkOnline: true,
        linkOptions,
        referenceValues: { [refKey]: '35.6762, 139.6503' },
        loadReferenceTarget,
        openDocumentReference,
        onChange,
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Edit location' }))
      await fireEvent.click(screen.getByRole('button', { name: 'Unlink' }))
      expect(onChange).toHaveBeenCalledWith({
        lat: 35.6762,
        lng: 139.6503,
        zoom: 13,
        height: 320,
        label: 'Venue',
      })
    })

    it('shows static notices without mounting MapLibre or leaking coordinates for redacted, offline, and missing linked targets', async () => {
      const linkedMap: MapBlockConfig = {
        lat: 52.3702,
        lng: 4.8952,
        zoom: 13,
        height: 320,
        ref: { $ref: venuePageId, property: 'location' },
      }
      const refKey = referenceValueKey(venuePageId, null, 'location')

      const { rerender } = render(MapBlock, {
        map: linkedMap,
        canWrite: false,
        networkOnline: true,
        linkOptions,
        referenceValues: { [refKey]: REDACTED_REFERENCE },
      })

      await Promise.resolve()
      expect(screen.getByText('Linked location is redacted.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Copy coordinates' })).toBeNull()
      expect(screen.queryByRole('link', { name: 'Open in OpenStreetMap' })).toBeNull()
      expect(screen.queryByText('52.3702° N, 4.8952° E')).toBeNull()
      expect(mockState.mapSpy).not.toHaveBeenCalled()

      await rerender({
        map: linkedMap,
        canWrite: false,
        networkOnline: true,
        linkOptions,
        referenceValues: { [refKey]: OFFLINE_REFERENCE },
      })
      expect(
        screen.getByText('Linked location is not available offline.'),
      ).toBeTruthy()
      expect(mockState.mapSpy).not.toHaveBeenCalled()

      await rerender({
        map: linkedMap,
        canWrite: false,
        networkOnline: true,
        linkOptions,
        referenceValues: {},
      })
      expect(screen.getByText('Waiting for linked coordinates…')).toBeTruthy()
      expect(mockState.mapSpy).not.toHaveBeenCalled()
    })
  })

  // FR-MAP-021, FR-MAP-020, FR-MAP-018: shared ZoomControl stepping, bounds, reset, reader isolation, and panned-center preservation.
  describe('shared ZoomControl integration (FR-MAP-021)', () => {
    it('steps and resets zoom via shared ZoomControl, clamps [1, 19], persists for writers, and preserves panned center', async () => {
      let currentMap: MapBlockConfig = { ...amsterdam, zoom: 18 }
      const onChange = vi.fn((next: MapBlockConfig) => {
        currentMap = next
      })
      const { container, rerender } = render(MapBlock, {
        map: currentMap,
        canWrite: true,
        networkOnline: true,
        onChange,
      })

      await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
      const mapInstance = mockState.maps[0]
      const card = container.querySelector<HTMLElement>('article.map-card')
      if (!mapInstance || !card) throw new Error('map not mounted')

      // Pan away from the pin to Rotterdam before using ZoomControl.
      const pannedCenter = { lat: 51.9244, lng: 4.4777 }
      mapInstance.center = { ...pannedCenter }

      const zoomOutBtn = screen.getByRole('button', {
        name: 'Zoom out',
      }) as HTMLButtonElement
      const resetBtn = screen.getByRole('button', {
        name: 'Reset zoom',
      }) as HTMLButtonElement
      const zoomInBtn = screen.getByRole('button', {
        name: 'Zoom in',
      }) as HTMLButtonElement

      expect(resetBtn.textContent?.trim()).toBe('300%')
      expect(zoomOutBtn.disabled).toBe(false)
      expect(zoomInBtn.disabled).toBe(false)

      // Step in 18 -> 19: disables + at MAX_MAP_ZOOM (400%), persists zoom: 19, preserves panned center, keeps selected & focus inside card.
      zoomInBtn.focus()
      await fireEvent.click(zoomInBtn)
      expect(mapInstance.easeTo).toHaveBeenCalledWith(
        { zoom: 19, duration: 180, easeId: 'map-zoom-step' },
        { mapZoomStepToken: expect.any(Number) },
      )
      expect(mapInstance.center).toEqual(pannedCenter)
      expect(onChange).toHaveBeenLastCalledWith({
        ...amsterdam,
        zoom: 19,
      })
      expect(resetBtn.textContent?.trim()).toBe('400%')
      expect(zoomInBtn.disabled).toBe(true)
      expect(card.hasAttribute('data-map-selected')).toBe(true)

      await rerender({
        map: currentMap,
        canWrite: true,
        networkOnline: true,
        onChange,
      })
      expect(mapInstance.jumpTo).not.toHaveBeenCalled()
      expect(mapInstance.center).toEqual(pannedCenter)
      await Promise.resolve()
      expect(card.contains(document.activeElement)).toBe(true)

      // Reset zoom returns to default 100% (z13) while still preserving panned center.
      await fireEvent.click(resetBtn)
      expect(mapInstance.easeTo).toHaveBeenLastCalledWith(
        {
          zoom: DEFAULT_MAP_CONFIG.zoom,
          duration: 180,
          easeId: 'map-zoom-step',
        },
        { mapZoomStepToken: expect.any(Number) },
      )
      expect(mapInstance.center).toEqual(pannedCenter)
      expect(onChange).toHaveBeenLastCalledWith({
        ...amsterdam,
        zoom: DEFAULT_MAP_CONFIG.zoom,
      })
      expect(resetBtn.textContent?.trim()).toBe('100%')

      await rerender({
        map: currentMap,
        canWrite: true,
        networkOnline: true,
        onChange,
      })
      expect(mapInstance.jumpTo).not.toHaveBeenCalled()
      expect(mapInstance.center).toEqual(pannedCenter)

      // Fractional wheel zoom smoothly interpolates percentage readout (13.4 -> 110%).
      mapInstance.zoom = 13.4
      mapInstance.__emit('zoom')
      await vi.waitFor(() => expect(resetBtn.textContent?.trim()).toBe('110%'))

      // Stepping down to MIN_MAP_ZOOM (1 / 10%) disables Zoom out cleanly.
      await rerender({
        map: { ...amsterdam, zoom: 2 },
        canWrite: true,
        networkOnline: true,
        onChange,
      })
      expect(resetBtn.textContent?.trim()).toBe('15%')
      await fireEvent.click(zoomOutBtn)
      expect(onChange).toHaveBeenLastCalledWith({
        ...amsterdam,
        zoom: 1,
      })
      expect(resetBtn.textContent?.trim()).toBe('10%')
      expect(zoomOutBtn.disabled).toBe(true)
    })

    it('lets read-only viewers zoom locally with live percentage readout updates without emitting onChange', async () => {
      const onChange = vi.fn()
      render(MapBlock, {
        map: amsterdam,
        canWrite: false,
        networkOnline: true,
        onChange,
      })

      await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
      const resetBtn = screen.getByRole('button', { name: 'Reset zoom' })
      expect(resetBtn.textContent?.trim()).toBe('100%')

      await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
      expect(resetBtn.textContent?.trim()).toBe('125%')
      expect(onChange).not.toHaveBeenCalled()

      await fireEvent.click(resetBtn)
      expect(resetBtn.textContent?.trim()).toBe('100%')
      expect(onChange).not.toHaveBeenCalled()
    })

    // FR-MAP-021: rapid ZoomControl clicks while easeTo is in flight share easeId and ignore interrupted intermediate zoomend events.
    it('accumulates rapid ZoomControl clicks across in-flight easeTo animations without flickering or dropping steps', async () => {
      const onChange = vi.fn()
      render(MapBlock, {
        map: amsterdam,
        canWrite: true,
        networkOnline: true,
        onChange,
      })

      await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
      const mapInstance = mockState.maps[0]
      if (!mapInstance) throw new Error('map not mounted')

      // Simulate MapLibre GL JS async easeTo where interrupting an in-flight ease
      // emits an intermediate zoomend before the newer ease completes.
      let activeEaseData: Record<string, unknown> | undefined
      let targetZoom = mapInstance.zoom
      mapInstance.easeTo.mockImplementation((opts, eventData) => {
        if (activeEaseData) {
          // Simulate intermediate zoomend from an interrupted animation (e.g. mid-flight at 13.3).
          mapInstance.zoom = 13.3
          mapInstance.__emit('zoomend', activeEaseData)
        }
        activeEaseData = eventData
        if (opts.zoom !== undefined) targetZoom = opts.zoom
        return mapInstance
      })

      const zoomInBtn = screen.getByRole('button', { name: 'Zoom in' })
      const resetBtn = screen.getByRole('button', { name: 'Reset zoom' })

      // Rapidly click + three times (13 -> 14 -> 15 -> 16: 125% -> 150% -> 200%) before any ease settles.
      await fireEvent.click(zoomInBtn)
      expect(resetBtn.textContent?.trim()).toBe('125%')
      await fireEvent.click(zoomInBtn)
      expect(resetBtn.textContent?.trim()).toBe('150%')
      await fireEvent.click(zoomInBtn)
      expect(resetBtn.textContent?.trim()).toBe('200%')
      expect(onChange).not.toHaveBeenCalled()

      // Every step passed the shared easeId so real MapLibre continues cleanly.
      for (const call of mapInstance.easeTo.mock.calls) {
        expect(call[0]?.easeId).toBe('map-zoom-step')
      }

      // Final zoomend arrives at z16 (200%) -> commits once with zoom: 16.
      mapInstance.zoom = targetZoom
      mapInstance.__emit('zoomend', activeEaseData)
      expect(resetBtn.textContent?.trim()).toBe('200%')
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange).toHaveBeenCalledWith({ ...amsterdam, zoom: 16 })
    })
  })

  // FR-MAP-023: OSMF-compliant collapsible attribution (starts expanded, collapses after 5s / interaction / dismiss, expands on hover / focus / click, dismisses on Escape).
  describe('collapsible OSM/OpenFreeMap attribution (FR-MAP-023)', () => {
    it('starts expanded on load, auto-collapses after 5 seconds unless hovered/focused, and expands on hover, keyboard focus, and click', async () => {
      vi.useFakeTimers()
      try {
        const { container, unmount } = render(MapBlock, {
          map: amsterdam,
          canWrite: true,
          networkOnline: true,
        })

        await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
        const attrib = container.querySelector<HTMLDetailsElement>(
          '.maplibregl-ctrl-attrib',
        )
        const summary = attrib?.querySelector<HTMLElement>(
          '.maplibregl-ctrl-attrib-button',
        )
        const osmLink = attrib?.querySelector<HTMLAnchorElement>(
          'a[href*="openstreetmap.org"]',
        )
        if (!attrib || !summary || !osmLink) {
          throw new Error('attribution DOM missing')
        }

        // Starts expanded per OSMF Attribution Guidelines (Section 4.2 Interactive maps).
        expect(attrib.open).toBe(true)
        expect(attrib.classList.contains('maplibregl-compact-show')).toBe(true)
        expect(summary.getAttribute('aria-expanded')).toBe('true')

        // Stays expanded during initial 5s display window.
        await vi.advanceTimersByTimeAsync(4500)
        expect(attrib.open).toBe(true)
        expect(attrib.classList.contains('maplibregl-compact-show')).toBe(true)

        // Collapses automatically once the 5s reading window elapses.
        await vi.advanceTimersByTimeAsync(600)
        expect(attrib.open).toBe(false)
        expect(attrib.classList.contains('maplibregl-compact-show')).toBe(false)
        expect(summary.getAttribute('aria-expanded')).toBe('false')

        // Mouse hover expands and stays open until pointer leaves; touch pointerEnter is ignored.
        await fireEvent.pointerEnter(attrib, { pointerType: 'touch' })
        expect(attrib.open).toBe(false)

        await fireEvent.pointerEnter(attrib, { pointerType: 'mouse' })
        expect(attrib.open).toBe(true)
        expect(attrib.classList.contains('maplibregl-compact-show')).toBe(true)
        expect(summary.getAttribute('aria-expanded')).toBe('true')

        await fireEvent.pointerLeave(attrib, { pointerType: 'mouse' })
        expect(attrib.open).toBe(false)
        expect(summary.getAttribute('aria-expanded')).toBe('false')

        // Keyboard focus expands without moving focus, stays open on inner links, and dismisses on Escape.
        summary.focus()
        await fireEvent.focusIn(summary)
        expect(attrib.open).toBe(true)
        expect(document.activeElement).toBe(summary)

        osmLink.focus()
        await fireEvent.focusOut(summary, { relatedTarget: osmLink })
        expect(attrib.open).toBe(true)

        await fireEvent.keyDown(document, { key: 'Escape' })
        expect(attrib.open).toBe(false)
        expect(summary.getAttribute('aria-expanded')).toBe('false')
        expect(document.activeElement).toBe(summary)

        // Fresh pointer hover after keyboard Escape still expands attribution even while summary keeps focus.
        await fireEvent.pointerEnter(attrib, { pointerType: 'mouse' })
        expect(attrib.open).toBe(true)
        await fireEvent.pointerLeave(attrib, { pointerType: 'mouse' })

        // Leaving focus clears dismissal so next click pins it open and second click collapses it.
        await fireEvent.focusOut(summary, { relatedTarget: document.body })
        await fireEvent.click(summary, { detail: 1 })
        expect(attrib.open).toBe(true)
        expect(summary.getAttribute('aria-expanded')).toBe('true')

        await fireEvent.click(summary, { detail: 1 })
        expect(attrib.open).toBe(false)
        expect(summary.getAttribute('aria-expanded')).toBe('false')

        unmount()
      } finally {
        vi.useRealTimers()
      }
    })

    it('collapses automatically on map interaction and defers 5s timeout while hovered', async () => {
      vi.useFakeTimers()
      try {
        const { container } = render(MapBlock, {
          map: amsterdam,
          canWrite: true,
          networkOnline: true,
        })

        await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
        const mapInstance = mockState.maps[0]
        const attrib = container.querySelector<HTMLDetailsElement>(
          '.maplibregl-ctrl-attrib',
        )
        if (!mapInstance || !attrib) throw new Error('map/attribution missing')

        // Hovering during the 5s window keeps attribution visible until hover leaves.
        await fireEvent.pointerEnter(attrib, { pointerType: 'mouse' })
        await vi.advanceTimersByTimeAsync(5500)
        expect(attrib.open).toBe(true)
        await fireEvent.pointerLeave(attrib, { pointerType: 'mouse' })
        expect(attrib.open).toBe(false)

        // Pinning open then interacting with the map (drag or ZoomControl) collapses cleanly.
        const summary = attrib.querySelector<HTMLElement>(
          '.maplibregl-ctrl-attrib-button',
        )
        if (!summary) throw new Error('summary missing')
        await fireEvent.click(summary, { detail: 1 })
        expect(attrib.open).toBe(true)

        mapInstance.__emit('dragstart')
        expect(attrib.open).toBe(false)

        await fireEvent.click(summary, { detail: 1 })
        expect(attrib.open).toBe(true)
        await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
        expect(attrib.open).toBe(false)

        // Touch single-tap sequence (pointerenter touch -> focusin -> click detail:1) opens on first tap and collapses on second tap.
        await fireEvent.pointerEnter(attrib, { pointerType: 'touch' })
        summary.focus()
        await fireEvent.focusIn(summary)
        await fireEvent.click(summary, { detail: 1 })
        expect(attrib.open).toBe(true)
        expect(summary.getAttribute('aria-expanded')).toBe('true')
        await fireEvent.click(summary, { detail: 1 })
        expect(attrib.open).toBe(false)
        expect(summary.getAttribute('aria-expanded')).toBe('false')
      } finally {
        vi.useRealTimers()
      }
    })

    it('defers the 5-second OSMF initial collapse timer until attribution populates after maplibregl-attrib-empty clears', async () => {
      vi.useFakeTimers()
      mockState.startAttribEmpty = true
      try {
        const { container } = render(MapBlock, {
          map: amsterdam,
          canWrite: true,
          networkOnline: true,
        })

        await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
        const mapInstance = mockState.maps[0]
        const attrib = container.querySelector<HTMLDetailsElement>(
          '.maplibregl-ctrl-attrib',
        )
        if (!mapInstance || !attrib) throw new Error('map/attribution missing')

        // While attribution is still empty (waiting for style JSON), timer has not started.
        await vi.advanceTimersByTimeAsync(6000)
        expect(attrib.open).toBe(true)

        // Style metadata populates attribution -> 5-second reading window starts now.
        attrib.classList.remove('maplibregl-attrib-empty')
        mapInstance.__emit('sourcedata')
        expect(attrib.open).toBe(true)

        await vi.advanceTimersByTimeAsync(4500)
        expect(attrib.open).toBe(true)

        await vi.advanceTimersByTimeAsync(600)
        expect(attrib.open).toBe(false)
      } finally {
        mockState.startAttribEmpty = false
        vi.useRealTimers()
      }
    })
  })

  // FR-MAP-022: canvas-matched full-screen expand/collapse, resize, plain wheel zoom, layered Escape, and offline auto-collapse.
  describe('full-screen expand and collapse (FR-MAP-022)', () => {
    it('expands and collapses full screen, resizes MapLibre, zooms on plain wheel while expanded, unwinds Escape in order, and exits when going offline', async () => {
      const { container, rerender } = render(MapBlock, {
        map: amsterdam,
        canWrite: true,
        networkOnline: true,
      })

      await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
      const mapInstance = mockState.maps[0]
      const card = container.querySelector<HTMLElement>('article.map-card')
      const viewport = container.querySelector<HTMLElement>('.map-card-viewport')
      if (!mapInstance || !card || !viewport) throw new Error('map not mounted')

      const pannedCenter = { lat: 51.9244, lng: 4.4777 }
      mapInstance.center = { ...pannedCenter }

      const expandBtn = screen.getByRole('button', {
        name: 'Expand map to full screen',
      })
      expect(expandBtn.getAttribute('aria-pressed')).toBe('false')
      expect(card.classList.contains('expanded')).toBe(false)

      // Expand to full screen -> resizes MapLibre and preserves panned center.
      mapInstance.resize.mockClear()
      await fireEvent.click(expandBtn)
      expect(card.classList.contains('expanded')).toBe(true)
      expect(expandBtn.getAttribute('aria-pressed')).toBe('true')
      expect(expandBtn.getAttribute('aria-label')).toBe('Exit full screen')
      expect(mapInstance.resize).toHaveBeenCalled()
      expect(mapInstance.center).toEqual(pannedCenter)

      // While expanded, plain mouse wheel over viewport zooms smoothly without Ctrl/Meta.
      const plainExpandedWheel = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: -200,
      })
      viewport.dispatchEvent(plainExpandedWheel)
      expect(plainExpandedWheel.defaultPrevented).toBe(true)
      expect(mapInstance.easeTo).toHaveBeenCalled()

      // Layered Escape: open inline editor while expanded -> first Escape closes editor only, second Escape exits full screen.
      await fireEvent.click(screen.getByRole('button', { name: 'Edit location' }))
      expect(screen.getByLabelText('Location or map URL')).toBeTruthy()

      await fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(screen.queryByLabelText('Location or map URL')).toBeNull()
      expect(card.classList.contains('expanded')).toBe(true)

      mapInstance.resize.mockClear()
      await fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(card.classList.contains('expanded')).toBe(false)
      expect(expandBtn.getAttribute('aria-pressed')).toBe('false')
      expect(expandBtn.getAttribute('aria-label')).toBe(
        'Expand map to full screen',
      )
      expect(mapInstance.resize).toHaveBeenCalled()
      expect(mapInstance.center).toEqual(pannedCenter)

      // Re-expand and transition offline -> full screen exits automatically.
      await fireEvent.click(expandBtn)
      expect(card.classList.contains('expanded')).toBe(true)
      await rerender({
        map: amsterdam,
        canWrite: true,
        networkOnline: false,
      })
      expect(card.classList.contains('expanded')).toBe(false)
      expect(
        screen.queryByRole('button', { name: /full screen/i }),
      ).toBeNull()
    })

    // FR-MAP-022, FR-MAP-013: clicking a linked source badge while expanded exits full screen before navigating.
    it('exits full screen before navigating when clicking a linked source badge', async () => {
      const targetId = documentId('0190a000-0000-7000-8000-000000000099')
      const openDocumentReference = vi.fn()
      const { container } = render(MapBlock, {
        map: {
          ...amsterdam,
          ref: { $ref: targetId, property: 'location' },
        },
        canWrite: false,
        networkOnline: true,
        linkOptions: [{ id: targetId, title: 'Venue Page' }],
        referenceValues: {
          [referenceValueKey(targetId, null, 'location')]: '52.3702, 4.8952',
        },
        openDocumentReference,
      })

      await vi.waitFor(() => expect(mockState.maps).toHaveLength(1))
      const card = container.querySelector<HTMLElement>('article.map-card')
      if (!card) throw new Error('map card missing')

      await fireEvent.click(
        screen.getByRole('button', { name: 'Expand map to full screen' }),
      )
      expect(card.classList.contains('expanded')).toBe(true)

      await fireEvent.click(
        screen.getByRole('button', {
          name: /Open linked location: Venue Page/,
        }),
      )
      expect(card.classList.contains('expanded')).toBe(false)
      expect(openDocumentReference).toHaveBeenCalledWith(
        targetId,
        null,
        'location',
      )
    })
  })
})
