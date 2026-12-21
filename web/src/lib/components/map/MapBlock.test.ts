import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, mapObjectId, userId } from '@/lib/models/ids'
import type {
  MapLinkObject,
  MapObject,
  MapPinObject,
} from '@/lib/models/map/map'
import { DEFAULT_MAP_DISPLAY } from '@/lib/models/map/mapDisplay'
import MapBlock from './MapBlock.svelte'

type Handler = (event?: unknown) => void

interface MockMapInstance {
  options: Record<string, unknown>
  center: { lat: number; lng: number }
  zoom: number
  bearing: number
  pitch: number
  terrain: unknown
  sources: Map<string, unknown>
  extraLayers: Map<string, Record<string, unknown>>
  handlers: Map<string, Handler[]>
  setStyle: ReturnType<typeof vi.fn>
  setProjection: ReturnType<typeof vi.fn>
  setSky: ReturnType<typeof vi.fn>
  setMaxPitch: ReturnType<typeof vi.fn>
  setTerrain: ReturnType<typeof vi.fn>
  getTerrain: ReturnType<typeof vi.fn>
  getStyle: ReturnType<typeof vi.fn>
  isStyleLoaded?: ReturnType<typeof vi.fn>
  getSource: ReturnType<typeof vi.fn>
  addSource: ReturnType<typeof vi.fn>
  removeSource: ReturnType<typeof vi.fn>
  getLayer: ReturnType<typeof vi.fn>
  addLayer: ReturnType<typeof vi.fn>
  removeLayer: ReturnType<typeof vi.fn>
  setLayoutProperty: ReturnType<typeof vi.fn>
  dragRotate: {
    enable: ReturnType<typeof vi.fn>
    disable: ReturnType<typeof vi.fn>
  }
  touchPitch: {
    enable: ReturnType<typeof vi.fn>
    disable: ReturnType<typeof vi.fn>
  }
  touchZoomRotate: {
    enableRotation: ReturnType<typeof vi.fn>
    disableRotation: ReturnType<typeof vi.fn>
  }
  easeTo: ReturnType<typeof vi.fn>
  jumpTo: ReturnType<typeof vi.fn>
  fitBounds: ReturnType<typeof vi.fn>
  panBy: ReturnType<typeof vi.fn>
  project: ReturnType<typeof vi.fn>
  unproject: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  getCenter: ReturnType<typeof vi.fn>
  getZoom: ReturnType<typeof vi.fn>
  getBearing: ReturnType<typeof vi.fn>
  getPitch: ReturnType<typeof vi.fn>
  addControl: ReturnType<typeof vi.fn>
  removeControl: ReturnType<typeof vi.fn>
  emit: (event: string, payload?: unknown) => void
}

interface MockMarkerInstance {
  el: HTMLElement
  lat: number
  lng: number
  draggable: boolean
  handlers: Map<string, Handler[]>
  setLngLat: ReturnType<typeof vi.fn>
  getLngLat: ReturnType<typeof vi.fn>
  setDraggable: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  emit: (event: string, payload?: unknown) => void
}

const mapMocks = vi.hoisted(() => ({
  maps: [] as MockMapInstance[],
  markers: [] as MockMarkerInstance[],
  loadedCount: 0,
  throwOnConstruct: false,
}))

vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}))
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => ({
  default: '/assets/maplibre-worker-test.mjs',
}))
vi.mock('maplibre-gl', () => {
  mapMocks.loadedCount += 1

  class MockAttributionControl {
    onAdd(): HTMLElement {
      const wrap = document.createElement('div')
      wrap.className = 'maplibregl-ctrl-bottom-right'
      const details = document.createElement('details')
      details.className =
        'maplibregl-ctrl maplibregl-ctrl-attrib maplibregl-compact maplibregl-compact-show'
      details.setAttribute('open', '')
      const summary = document.createElement('summary')
      summary.className = 'maplibregl-ctrl-attrib-button'
      summary.setAttribute('aria-label', 'Toggle attribution')
      const inner = document.createElement('div')
      inner.className = 'maplibregl-ctrl-attrib-inner'
      inner.innerHTML =
        '<a href="https://openfreemap.org">OpenFreeMap</a> <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
      details.append(summary, inner)
      wrap.append(details)
      return wrap
    }
  }

  class MockScaleControl {
    el: HTMLElement | null = null
    options: { unit?: string }
    constructor(options: { unit?: string } = {}) {
      this.options = options
    }
    onAdd(): HTMLElement {
      const el = document.createElement('div')
      el.className = 'maplibregl-ctrl maplibregl-ctrl-scale'
      el.dataset.unit = this.options.unit ?? 'metric'
      el.textContent = this.options.unit === 'imperial' ? '50 mi' : '50 km'
      this.el = el
      return el
    }
    onRemove(): void {
      this.el?.remove()
      this.el = null
    }
  }

  class MockMap {
    options: Record<string, unknown>
    container: HTMLElement
    center: { lat: number; lng: number }
    zoom: number
    bearing = 0
    pitch = 0
    terrain: unknown = null
    sources = new Map<string, unknown>()
    extraLayers = new Map<string, Record<string, unknown>>()
    handlers = new Map<string, Handler[]>()
    dragRotate = { enable: vi.fn(), disable: vi.fn() }
    touchPitch = { enable: vi.fn(), disable: vi.fn() }
    touchZoomRotate = { enableRotation: vi.fn(), disableRotation: vi.fn() }
    setStyle = vi.fn((style: unknown) => {
      this.options.style = style
      this.sources.clear()
      this.extraLayers.clear()
      this.terrain = null
      this.emit('style.load')
      return this
    })
    setProjection = vi.fn(() => this)
    setSky = vi.fn(() => this)
    setMaxPitch = vi.fn(() => this)
    setTerrain = vi.fn((next: unknown) => {
      this.terrain = next
      return this
    })
    getTerrain = vi.fn(() => this.terrain)
    getStyle = vi.fn(() => {
      const style = this.options.style
      if (style && typeof style === 'object' && 'layers' in style) {
        const spec = style as {
          layers: Record<string, unknown>[]
          sources?: Record<string, unknown>
        }
        return {
          sources: spec.sources ?? {},
          layers: [...spec.layers, ...this.extraLayers.values()],
        }
      }
      return {
        sources: { openmaptiles: { type: 'vector' } },
        layers: [
          { id: '3d-buildings', type: 'fill-extrusion' },
          { id: 'place-label', type: 'symbol' },
          ...this.extraLayers.values(),
        ],
      }
    })
    getSource = vi.fn((id: string) => this.sources.get(id))
    addSource = vi.fn((id: string, spec: unknown) => {
      this.sources.set(id, spec)
      return this
    })
    removeSource = vi.fn((id: string) => {
      this.sources.delete(id)
      return this
    })
    getLayer = vi.fn((id: string) => {
      if (this.extraLayers.has(id)) return this.extraLayers.get(id)
      const style = this.getStyle()
      return style.layers.find(
        (layer: Record<string, unknown>) => layer.id === id,
      )
    })
    addLayer = vi.fn((layer: Record<string, unknown>) => {
      this.extraLayers.set(String(layer.id), layer)
      return this
    })
    removeLayer = vi.fn((id: string) => {
      this.extraLayers.delete(id)
      return this
    })
    setLayoutProperty = vi.fn()
    resize = vi.fn(() => this)
    remove = vi.fn()
    addControl = vi.fn((control: { onAdd?: (m: unknown) => HTMLElement }) => {
      if (control?.onAdd) {
        this.container.append(control.onAdd(this))
      }
      return this
    })
    removeControl = vi.fn((control: { onRemove?: () => void }) => {
      control?.onRemove?.()
      return this
    })
    on = vi.fn((event: string, handler: Handler) => {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
      return this
    })
    getCenter = vi.fn(() => this.center)
    getZoom = vi.fn(() => this.zoom)
    getBearing = vi.fn(() => this.bearing)
    getPitch = vi.fn(() => this.pitch)
    project = vi.fn(([lng, lat]: [number, number]) => ({
      x: 200 + (lng - this.center.lng) * 20,
      y: 160 - (lat - this.center.lat) * 20,
    }))
    unproject = vi.fn(([x, y]: [number, number]) => ({
      lat: this.center.lat - (y - 160) * 0.05,
      lng: this.center.lng + (x - 200) * 0.05,
    }))
    easeTo = vi.fn(
      (opts: {
        center?: [number, number]
        zoom?: number
        bearing?: number
        pitch?: number
      }) => {
        if (opts.center) {
          this.center = { lat: opts.center[1], lng: opts.center[0] }
        }
        if (opts.zoom !== undefined) this.zoom = opts.zoom
        if (opts.bearing !== undefined) this.bearing = opts.bearing
        if (opts.pitch !== undefined) this.pitch = opts.pitch
        this.emit('zoomend')
        return this
      },
    )
    jumpTo = vi.fn(
      (opts: {
        center?: [number, number]
        zoom?: number
        bearing?: number
        pitch?: number
      }) => {
        if (opts.center) {
          this.center = { lat: opts.center[1], lng: opts.center[0] }
        }
        if (opts.zoom !== undefined) this.zoom = opts.zoom
        if (opts.bearing !== undefined) this.bearing = opts.bearing
        if (opts.pitch !== undefined) this.pitch = opts.pitch
        this.emit('move')
        return this
      },
    )
    fitBounds = vi.fn(
      (
        bounds: [[number, number], [number, number]],
        _opts?: Record<string, unknown>,
      ) => {
        this.center = {
          lat: (bounds[0][1] + bounds[1][1]) / 2,
          lng: (bounds[0][0] + bounds[1][0]) / 2,
        }
        this.zoom = 9
        this.emit('move')
        return this
      },
    )
    panBy = vi.fn(([dx, dy]: [number, number]) => {
      this.center = {
        lat: this.center.lat - dy * 0.001,
        lng: this.center.lng + dx * 0.001,
      }
      this.emit('move')
      return this
    })

    constructor(options: Record<string, unknown>) {
      if (mapMocks.throwOnConstruct) {
        throw new Error('WebGL unavailable')
      }
      this.options = options
      this.container = options.container as HTMLElement
      const [lng, lat] = (options.center as [number, number]) ?? [0, 0]
      this.center = { lat, lng }
      this.zoom = (options.zoom as number) ?? 2
      const canvas = document.createElement('canvas')
      canvas.className = 'maplibregl-canvas'
      this.container.append(canvas)
      mapMocks.maps.push(this as unknown as MockMapInstance)
    }

    emit(event: string, payload?: unknown): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(payload)
      }
    }
  }

  class MockMarker {
    el: HTMLElement
    lat = 0
    lng = 0
    draggable: boolean
    handlers = new Map<string, Handler[]>()
    constructor(options: { element?: HTMLElement; draggable?: boolean } = {}) {
      this.el = options.element ?? document.createElement('div')
      this.el.classList.add('maplibregl-marker')
      this.draggable = Boolean(options.draggable)
    }
    setLngLat = vi.fn(([lng, lat]: [number, number]) => {
      this.lng = lng
      this.lat = lat
      return this
    })
    getLngLat = vi.fn(() => ({ lat: this.lat, lng: this.lng }))
    getElement = vi.fn(() => this.el)
    setDraggable = vi.fn((draggable: boolean) => {
      this.draggable = draggable
      return this
    })
    addTo = vi.fn((map: { container?: HTMLElement }) => {
      map.container?.append(this.el)
      mapMocks.markers.push(this as unknown as MockMarkerInstance)
      return this
    })
    remove = vi.fn(() => {
      this.el.remove()
    })
    on = vi.fn((event: string, handler: Handler) => {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
      return this
    })
    emit(event: string, payload?: unknown): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(payload)
      }
    }
  }

  const maplibregl = {
    Map: MockMap,
    Marker: MockMarker,
    AttributionControl: MockAttributionControl,
    ScaleControl: MockScaleControl,
    setWorkerUrl: vi.fn(),
  }
  return { default: maplibregl, ...maplibregl }
})

const PIN_AMS: MapPinObject = {
  id: mapObjectId('0190a000-0000-7000-8000-000000001001'),
  kind: 'pin',
  coordinates: { lat: 52.3702, lng: 4.8952 },
  coordinatesStatus: 'resolved',
  name: 'Amsterdam',
  icon: 'star',
  color: 'red',
  links: {},
  locked: [],
}

const PIN_RTM: MapPinObject = {
  id: mapObjectId('0190a000-0000-7000-8000-000000001002'),
  kind: 'pin',
  coordinates: { lat: 51.9244, lng: 4.4777 },
  coordinatesStatus: 'resolved',
  name: 'Rotterdam',
  icon: '☕',
  color: 'teal',
  links: {},
  locked: [],
}

const LINK_TRAIN: MapLinkObject = {
  id: mapObjectId('0190a000-0000-7000-8000-000000002001'),
  kind: 'link',
  start: PIN_AMS.id,
  end: PIN_RTM.id,
  name: 'Intercity',
  color: 'blue',
  stroke_style: 'dashed',
  arrow: 'end',
  links: {},
  locked: [],
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`Expected ${label}`)
  return value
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

describe('MapBlock (canvas-style multi-pin map, FR-MAP-001–FR-MAP-035)', () => {
  beforeEach(() => {
    localStorage.clear()
    mapMocks.maps.length = 0
    mapMocks.markers.length = 0
    mapMocks.throwOnConstruct = false
    setColorSchemeMeta(null)
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
    setColorSchemeMeta(null)
  })
  it('renders framelessly without a card top bar, fits bounds to all pins, and switches light/dark OpenFreeMap styles', async () => {
    setColorSchemeMeta('light')
    const { container } = render(MapBlock, {
      props: {
        sectionId: 'map-1',
        objects: [PIN_AMS, PIN_RTM, LINK_TRAIN],
        canWrite: true,
        networkOnline: true,
      },
    })
    expect(container.querySelector('.map-card-header')).toBeNull()
    expect(
      container.querySelector('button[aria-label="Expand map to full screen"]'),
    ).not.toBeNull()

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = must(mapMocks.maps[0], 'mock map')
    expect(map.options.style).toContain('/positron')
    expect(map.fitBounds).toHaveBeenCalled()
    map.emit('style.load')
    expect(map.setProjection).toHaveBeenCalledWith({ type: 'mercator' })
    expect(map.setLayoutProperty).toHaveBeenCalledWith(
      '3d-buildings',
      'visibility',
      'none',
    )
    await waitFor(() => expect(mapMocks.markers).toHaveLength(2))
    expect(
      container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
    ).not.toBeNull()
    const rtmPinEl = container.querySelector(
      `[data-map-pin-id="${PIN_RTM.id}"] .map-pin-glyph`,
    )
    expect(rtmPinEl?.textContent).toBe('☕')
    expect(
      container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
    ).not.toBeNull()
    expect(
      container.querySelector('.map-link-label')?.textContent?.trim(),
    ).toBe('Intercity')
    setColorSchemeMeta('dark')
    await waitFor(() =>
      expect(map.setStyle).toHaveBeenCalledWith(
        expect.stringContaining('/dark'),
      ),
    )
  })
  it('supports writer toolbar keyboard navigation, placing pins, editing icon/color/name/coords, dragging pins, and linking two pins', async () => {
    const newPinId = mapObjectId('0190a000-0000-7000-8000-000000001099')
    const newLinkId = mapObjectId('0190a000-0000-7000-8000-000000002099')
    const oncreatepin = vi.fn(async () => newPinId)
    const oncreatelink = vi.fn(async () => newLinkId)
    const onchange = vi.fn()
    const onlink = vi.fn()

    const { container } = render(MapBlock, {
      props: {
        sectionId: 'map-2',
        objects: [PIN_AMS, PIN_RTM],
        canWrite: true,
        networkOnline: true,
        oncreatepin,
        oncreatelink,
        onchange,
        onlink,
      },
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = must(mapMocks.maps[0], 'mock map')
    const toolbar = must(
      container.querySelector<HTMLElement>('[role="toolbar"]'),
      'toolbar',
    )
    expect(toolbar.getAttribute('focusgroup')).toBe('toolbar wrap')
    const addPageBtn = container.querySelector<HTMLButtonElement>(
      '[data-map-add-page]',
    )
    expect(addPageBtn?.hasAttribute('aria-pressed')).toBe(false)

    const selectBtn = must(
      container.querySelector<HTMLButtonElement>('[data-map-tool="select"]'),
      'select tool',
    )
    const pinBtn = must(
      container.querySelector<HTMLButtonElement>('[data-map-tool="pin"]'),
      'pin tool',
    )
    const linkBtn = must(
      container.querySelector<HTMLButtonElement>('[data-map-tool="link"]'),
      'link tool',
    )
    selectBtn.focus()
    await fireEvent.keyDown(toolbar, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(pinBtn)
    expect(pinBtn.tabIndex).toBe(0)
    expect(selectBtn.tabIndex).toBe(-1)
    await fireEvent.click(pinBtn)
    expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
    map.emit('click', { lngLat: { lat: 52.1, lng: 5.1 } })
    await waitFor(() =>
      expect(oncreatepin).toHaveBeenCalledWith(
        expect.objectContaining({
          coordinates: { lat: 52.1, lng: 5.1 },
        }),
      ),
    )
    const amsBtn = must(
      container.querySelector<HTMLButtonElement>(
        `[data-map-pin-id="${PIN_AMS.id}"]`,
      ),
      'Amsterdam pin button',
    )
    await fireEvent.click(amsBtn)
    const nameInput = must(
      container.querySelector<HTMLInputElement>(
        'input[placeholder="Pin name"]',
      ),
      'pin name input',
    )
    expect(nameInput.value).toBe('Amsterdam')
    await fireEvent.input(nameInput, { target: { value: 'Amsterdam CS' } })
    await fireEvent.keyDown(nameInput, { key: 'Enter' })
    expect(onchange).toHaveBeenCalledWith([
      { id: PIN_AMS.id, values: { name: 'Amsterdam CS' } },
    ])
    const coffeeIcon = must(
      container.querySelector<HTMLButtonElement>('[data-map-icon="coffee"]'),
      'coffee icon button',
    )
    await fireEvent.click(coffeeIcon)
    expect(onchange).toHaveBeenCalledWith([
      { id: PIN_AMS.id, values: { icon: 'coffee' } },
    ])

    const greenColor = must(
      container.querySelector<HTMLButtonElement>('[data-map-color="green"]'),
      'green color swatch',
    )
    await fireEvent.click(greenColor)
    expect(onchange).toHaveBeenCalledWith([
      { id: PIN_AMS.id, values: { color: 'green' } },
    ])
    const linkNameBtn = must(
      container.querySelector<HTMLButtonElement>('[data-map-link="name"]'),
      'link name button',
    )
    await fireEvent.click(linkNameBtn)
    expect(onlink).toHaveBeenCalledWith(
      PIN_AMS.id,
      'name',
      expect.stringContaining('[data-map-link="name"]'),
    )
    const amsMarker = must(
      mapMocks.markers.find((m) => m.el.dataset.mapPinId === PIN_AMS.id),
      'Amsterdam marker',
    )
    amsMarker.lat = 52.5
    amsMarker.lng = 4.95
    amsMarker.emit('dragend')
    expect(onchange).toHaveBeenCalledWith([
      { id: PIN_AMS.id, values: { coordinates: { lat: 52.5, lng: 4.95 } } },
    ])
    await fireEvent.click(linkBtn)
    await fireEvent.click(amsBtn)
    const rtmBtn = must(
      container.querySelector<HTMLButtonElement>(
        `[data-map-pin-id="${PIN_RTM.id}"]`,
      ),
      'Rotterdam pin button',
    )
    await fireEvent.click(rtmBtn)
    await waitFor(() =>
      expect(oncreatelink).toHaveBeenCalledWith(
        expect.objectContaining({ start: PIN_AMS.id, end: PIN_RTM.id }),
      ),
    )
  })
  it('supports Fit all pins, ZoomControl, HistoryControls, full-screen expand with presence, unplaced pin pill, and two-level keyboard entry', async () => {
    const unplacedPin: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001055'),
      kind: 'pin',
      coordinates: null,
      coordinatesStatus: 'redacted',
      name: 'Secret Office',
      icon: 'pin',
      color: 'grey',
      links: {
        coordinates: {
          $ref: documentId('0190a000-0000-7000-8000-000000000099'),
          property: 'loc',
        },
      },
      locked: ['coordinates'],
    }
    const onundo = vi.fn()
    const onredo = vi.fn()
    const onexit = vi.fn(() => true)
    const onblockend = vi.fn(() => true)

    const { container } = render(MapBlock, {
      props: {
        sectionId: 'map-3',
        objects: [PIN_AMS, PIN_RTM, unplacedPin] as MapObject[],
        canWrite: true,
        networkOnline: true,
        canUndo: true,
        canRedo: true,
        onundo,
        onredo,
        onexit,
        onblockend,
        people: [
          {
            clientId: 1,
            id: userId('0190a000-0000-7000-8000-000000000007'),
            name: 'Ada',
            color: '#1971c2',
          },
        ],
      },
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = must(mapMocks.maps[0], 'mock map')
    const unplacedPill = must(
      container.querySelector<HTMLButtonElement>('.map-unplaced-pill'),
      'unplaced pill',
    )
    expect(unplacedPill.textContent).toContain('1 unplaced linked pin')
    await fireEvent.click(unplacedPill)
    const unplacedItem = must(
      container.querySelector<HTMLButtonElement>('.map-unplaced-item'),
      'unplaced item',
    )
    await fireEvent.click(unplacedItem)
    expect(
      container.querySelector('.map-card-field-hint')?.textContent,
    ).toContain('redacted')
    const undoBtn = must(
      container.querySelector<HTMLButtonElement>('button[aria-label="Undo"]'),
      'undo button',
    )
    const redoBtn = must(
      container.querySelector<HTMLButtonElement>('button[aria-label="Redo"]'),
      'redo button',
    )
    await fireEvent.click(undoBtn)
    await fireEvent.click(redoBtn)
    expect(onundo).toHaveBeenCalledTimes(1)
    expect(onredo).toHaveBeenCalledTimes(1)
    map.fitBounds.mockClear()
    const fitBtn = must(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Fit all pins"]',
      ),
      'fit button',
    )
    await fireEvent.click(fitBtn)
    expect(map.fitBounds).toHaveBeenCalled()
    const expandBtn = must(
      container.querySelector<HTMLButtonElement>('.map-card-expand'),
      'expand button',
    )
    await fireEvent.click(expandBtn)
    expect(container.querySelector('.map-card.expanded')).not.toBeNull()
    expect(container.querySelector('.map-presence')).not.toBeNull()
    expect(map.resize).toHaveBeenCalled()
    const surface = must(
      container.querySelector<HTMLElement>('.map-surface'),
      'map surface',
    )
    expandBtn.focus()
    await fireEvent.keyDown(expandBtn, { key: 'Escape' })
    await fireEvent.keyDown(expandBtn, { key: 'Escape' })
    await fireEvent.keyDown(expandBtn, { key: 'Escape' })
    expect(container.querySelector('.map-card.expanded')).toBeNull()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(onexit).toHaveBeenCalledWith(1)
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(onblockend).toHaveBeenCalled()
    onexit.mockClear()
    await fireEvent.keyDown(surface, { key: 'Enter' })
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(map.panBy).toHaveBeenCalled()
    expect(onexit).not.toHaveBeenCalled()
  })
  it('renders read-only mode without writer tools and renders zero-network offline fallback with offline pin creation', async () => {
    const loadsBefore = mapMocks.loadedCount
    const oncreatepin = vi.fn(async () =>
      mapObjectId('0190a000-0000-7000-8000-000000001088'),
    )
    const { container, rerender } = render(MapBlock, {
      props: {
        sectionId: 'map-offline',
        objects: [PIN_AMS, PIN_RTM, LINK_TRAIN],
        canWrite: true,
        networkOnline: false,
        oncreatepin,
      },
    })

    expect(mapMocks.maps).toHaveLength(0)
    expect(mapMocks.loadedCount).toBe(loadsBefore)
    expect(container.querySelector('.map-card-header')).toBeNull()
    expect(
      container.querySelector('.map-card-offline-banner')?.textContent,
    ).toContain('internet connection')
    expect(container.querySelectorAll('.map-offline-pin')).toHaveLength(2)
    expect(container.querySelectorAll('.map-offline-link-item')).toHaveLength(1)
    const addBtn = must(
      [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Add pin'),
      ),
      'offline Add pin button',
    )
    await fireEvent.click(addBtn)
    const nameField = must(
      container.querySelector<HTMLInputElement>('input[aria-label="Pin name"]'),
      'offline name input',
    )
    const locField = must(
      container.querySelector<HTMLInputElement>('input[aria-label="Location"]'),
      'offline location input',
    )
    await fireEvent.input(nameField, { target: { value: 'Utrecht' } })
    await fireEvent.input(locField, { target: { value: '52.0907, 5.1214' } })
    await fireEvent.submit(
      must(
        container.querySelector('.map-offline-add-form'),
        'offline add form',
      ),
    )
    await waitFor(() =>
      expect(oncreatepin).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Utrecht',
          coordinates: { lat: 52.0907, lng: 5.1214 },
        }),
      ),
    )
    await rerender({
      sectionId: 'map-offline',
      objects: [PIN_AMS],
      canWrite: false,
      networkOnline: true,
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    expect(container.querySelector('[role="toolbar"]')).toBeNull()
    expect(container.querySelector('.map-height-handle')).toBeNull()
    const pinEl = must(
      container.querySelector<HTMLButtonElement>(
        `[data-map-pin-id="${PIN_AMS.id}"]`,
      ),
      'read-only pin button',
    )
    await fireEvent.click(pinEl)
    expect(container.querySelector('.map-reader-card')).not.toBeNull()
    expect(container.querySelector('input[placeholder="Pin name"]')).toBeNull()
    expect(
      container.querySelector('.canvas-panel-head strong')?.textContent?.trim(),
    ).toBe('Pin')
  })
  it('validates location edits/IME, supports context menu keyboard navigation, link inspector, offline linking, WebGL fallback, height drag, and manual viewport stability', async () => {
    const onchange = vi.fn()
    const oncreatelink = vi.fn(async () =>
      mapObjectId('0190a000-0000-7000-8000-000000002055'),
    )
    const onremove = vi.fn()
    const onheight = vi.fn()
    const onexit = vi.fn(() => false)
    const onblockend = vi.fn(() => true)

    const { container, rerender } = render(MapBlock, {
      props: {
        sectionId: 'map-interactions',
        objects: [PIN_AMS, PIN_RTM, LINK_TRAIN] as MapObject[],
        height: 420,
        canWrite: true,
        networkOnline: true,
        onchange,
        oncreatelink,
        onremove,
        onheight,
        onexit,
        onblockend,
      },
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = must(mapMocks.maps[0], 'mock map')
    const surface = must(
      container.querySelector<HTMLElement>('.map-surface'),
      'map surface',
    )
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(onexit).toHaveBeenCalledWith(1)
    expect(onblockend).toHaveBeenCalledTimes(1)
    const amsBtn = must(
      container.querySelector<HTMLButtonElement>(
        `[data-map-pin-id="${PIN_AMS.id}"]`,
      ),
      'Amsterdam pin',
    )
    await fireEvent.click(amsBtn)
    expect(amsBtn.classList.contains('maplibregl-marker')).toBe(true)
    expect(amsBtn.classList.contains('selected')).toBe(true)
    const locInput = must(
      container.querySelector<HTMLInputElement>(
        'input[placeholder="52.3702, 4.8952 or map URL"]',
      ),
      'location input',
    )
    await fireEvent.input(locInput, { target: { value: 'not-a-location' } })
    await fireEvent.keyDown(locInput, { key: 'Enter', isComposing: true })
    expect(locInput.getAttribute('aria-invalid')).toBe('false')
    await fireEvent.keyDown(locInput, { key: 'Enter' })
    expect(locInput.getAttribute('aria-invalid')).toBe('true')
    const errId = locInput.getAttribute('aria-describedby')
    expect(errId).toBeTruthy()
    expect(locInput.value).toBe('not-a-location')
    expect(
      container.querySelector(`#${CSS.escape(errId ?? '')}`)?.textContent,
    ).toContain('Enter coordinates')

    await fireEvent.input(locInput, {
      target: {
        value: 'https://www.openstreetmap.org/?mlat=48.8566&mlon=2.3522',
      },
    })
    await fireEvent.keyDown(locInput, { key: 'Enter' })
    expect(onchange).toHaveBeenCalledWith([
      {
        id: PIN_AMS.id,
        values: { coordinates: { lat: 48.8566, lng: 2.3522 } },
      },
    ])
    await fireEvent.contextMenu(amsBtn, { clientX: 120, clientY: 120 })
    const menu = must(
      container.querySelector<HTMLElement>('[role="menu"]'),
      'context menu',
    )
    const menuItems = [
      ...menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ]
    expect(menuItems.length).toBeGreaterThanOrEqual(4)
    expect(document.activeElement).toBe(menuItems[0])
    await fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(menuItems[1])
    await fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(menuItems.at(-1))
    await fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(menuItems[0])
    await fireEvent.keyDown(menu, { key: 'Escape' })
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(surface)
    const linkLabelBtn = must(
      container.querySelector<HTMLButtonElement>('.map-link-label'),
      'link label button',
    )
    await fireEvent.click(linkLabelBtn)
    expect(
      container.querySelector('.canvas-panel-head strong')?.textContent?.trim(),
    ).toBe('Link')
    const reverseBtn = must(
      [
        ...container.querySelectorAll<HTMLButtonElement>('.map-panel button'),
      ].find((b) => b.textContent?.includes('Reverse')),
      'reverse link button',
    )
    await fireEvent.click(reverseBtn)
    expect(onchange).toHaveBeenCalledWith([
      {
        id: LINK_TRAIN.id,
        values: { start: LINK_TRAIN.end, end: LINK_TRAIN.start },
      },
    ])
    const dottedBtn = must(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dotted line"]',
      ),
      'dotted line button',
    )
    await fireEvent.click(dottedBtn)
    expect(onchange).toHaveBeenCalledWith([
      { id: LINK_TRAIN.id, values: { stroke_style: 'dotted' } },
    ])
    await fireEvent.contextMenu(linkLabelBtn, { clientX: 100, clientY: 100 })
    const linkMenuText =
      container.querySelector('[role="menu"]')?.textContent ?? ''
    expect(linkMenuText).not.toContain('Duplicate')
    await fireEvent.keyDown(
      must(container.querySelector<HTMLElement>('[role="menu"]'), 'link menu'),
      { key: 'Escape' },
    )
    await fireEvent.click(linkLabelBtn)
    const activeDottedBtn = must(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dotted line"]',
      ),
      'reopened dotted line button',
    )
    await fireEvent.keyDown(activeDottedBtn, { key: 'Delete' })
    expect(onremove).toHaveBeenCalledWith([LINK_TRAIN.id])
    map.emit('dragstart')
    map.fitBounds.mockClear()
    await rerender({
      sectionId: 'map-interactions',
      objects: [
        { ...PIN_AMS, coordinates: { lat: 52.4, lng: 4.9 } },
        PIN_RTM,
        LINK_TRAIN,
      ] as MapObject[],
      height: 420,
      canWrite: true,
      networkOnline: true,
      onchange,
      oncreatelink,
      onremove,
      onheight,
      onexit,
      onblockend,
    })
    expect(map.fitBounds).not.toHaveBeenCalled()
    const handle = must(
      container.querySelector<HTMLElement>('.map-height-handle'),
      'height handle',
    )
    await fireEvent.pointerDown(handle, { pointerId: 1, clientY: 400 })
    await fireEvent.pointerMove(handle, { pointerId: 1, clientY: 500 })
    await fireEvent.pointerUp(handle, { pointerId: 1, clientY: 500 })
    expect(onheight).toHaveBeenCalledWith(520)
    await rerender({
      sectionId: 'map-interactions',
      objects: [PIN_AMS, PIN_RTM, LINK_TRAIN] as MapObject[],
      height: 420,
      canWrite: true,
      networkOnline: false,
      onchange,
      oncreatelink,
      onremove,
      onheight,
      onexit,
      onblockend,
    })
    const offlinePins = [
      ...container.querySelectorAll<HTMLButtonElement>('.map-offline-pin-main'),
    ]
    await fireEvent.click(must(offlinePins[0], 'first offline pin'))
    const linkToPinBtn = must(
      [
        ...container.querySelectorAll<HTMLButtonElement>('.map-panel button'),
      ].find((b) => b.textContent?.includes('Link to pin')),
      'offline link to pin button',
    )
    await fireEvent.click(linkToPinBtn)
    expect(
      container.querySelector('.map-offline-linking-banner'),
    ).not.toBeNull()
    await fireEvent.click(must(offlinePins[1], 'second offline pin'))
    await waitFor(() =>
      expect(oncreatelink).toHaveBeenCalledWith(
        expect.objectContaining({ start: PIN_AMS.id, end: PIN_RTM.id }),
      ),
    )
    const offlineLinkBtn = must(
      container.querySelector<HTMLButtonElement>('.map-offline-link-btn'),
      'offline link item button',
    )
    await fireEvent.click(offlineLinkBtn)
    expect(
      container.querySelector('.canvas-panel-head strong')?.textContent?.trim(),
    ).toBe('Link')
    cleanup()
    mapMocks.maps.length = 0
    mapMocks.throwOnConstruct = true
    const webglFail = render(MapBlock, {
      props: {
        sectionId: 'map-no-webgl',
        objects: [PIN_AMS] as MapObject[],
        canWrite: true,
        networkOnline: true,
      },
    })
    await waitFor(() =>
      expect(
        webglFail.container.querySelector('.map-card-offline-banner')
          ?.textContent,
      ).toContain('WebGL'),
    )
  })
  it('opens preset popups on second toolbar press or shortcut, closes on third press keeping settings, and dismisses popups on outside click or blur', async () => {
    const oncreatepin = vi.fn(async () =>
      mapObjectId('0190a000-0000-7000-8000-000000001099'),
    )
    const outside = document.createElement('div')
    outside.textContent = 'Outside map card'
    document.body.append(outside)
    const otherBlockPopover = document.createElement('div')
    otherBlockPopover.className = 'table-cell-setup floating'
    document.body.append(otherBlockPopover)

    const unplacedPin: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001009'),
      kind: 'pin',
      coordinates: null,
      coordinatesStatus: 'invalid',
      name: 'Unplaced HQ',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }

    try {
      const { container } = render(MapBlock, {
        props: {
          sectionId: 'map-popups',
          objects: [PIN_AMS, PIN_RTM, LINK_TRAIN, unplacedPin] as MapObject[],
          canWrite: true,
          networkOnline: true,
          oncreatepin,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      const surface = must(
        container.querySelector<HTMLElement>('.map-surface'),
        'map surface',
      )
      const pinBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="pin"]'),
        'pin tool button',
      )
      const linkBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="link"]'),
        'link tool button',
      )
      await fireEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      await fireEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-expanded')).toBe('true')
      const pinPanel = must(
        container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
        'pin preset panel',
      )
      expect(pinPanel.getAttribute('aria-label')).toBe('Style of the next pin')
      const purpleBtn = must(
        pinPanel.querySelector<HTMLButtonElement>(
          'button[aria-label="Color purple"]',
        ),
        'purple color swatch',
      )
      const starBtn = must(
        pinPanel.querySelector<HTMLButtonElement>(
          'button[aria-label="Icon Star"]',
        ),
        'star icon button',
      )
      await fireEvent.click(purpleBtn)
      await fireEvent.click(starBtn)
      await fireEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      map.emit('click', { lngLat: { lat: 52.1, lng: 4.7 } })
      await waitFor(() =>
        expect(oncreatepin).toHaveBeenCalledWith(
          expect.objectContaining({
            color: 'purple',
            icon: 'star',
          }),
        ),
      )
      await fireEvent.keyDown(surface, { key: 'l' })
      expect(linkBtn.getAttribute('aria-pressed')).toBe('true')
      expect(linkBtn.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()

      await fireEvent.keyDown(surface, { key: 'l' })
      const linkPanel = must(
        container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
        'link preset panel',
      )
      expect(linkPanel.getAttribute('aria-label')).toBe(
        'Style of the next link',
      )
      await fireEvent.keyDown(surface, { key: 'l' })
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      expect(linkBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.keyDown(surface, { key: 'l' })
      const reopenedLinkPanel = must(
        container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
        'reopened link panel',
      )
      reopenedLinkPanel.focus()
      await fireEvent.keyDown(reopenedLinkPanel, { key: 'Escape' })
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      expect(linkBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.click(linkBtn)
      expect(
        container.querySelector('.map-panel.tool-preset-panel'),
      ).not.toBeNull()
      const linkHit = must(
        container.querySelector<SVGElement>(
          `[data-map-link-id="${LINK_TRAIN.id}"]`,
        ),
        'rendered map link',
      )
      await fireEvent.click(linkHit)
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      expect(container.querySelector('.map-panel')).not.toBeNull()
      await fireEvent.click(
        must(
          container.querySelector<HTMLButtonElement>(
            'button[aria-label="Close properties panel"]',
          ),
          'close link inspector',
        ),
      )
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      await fireEvent.click(pinBtn)
      await fireEvent.click(pinBtn)
      expect(
        container.querySelector('.map-panel.tool-preset-panel'),
      ).not.toBeNull()
      map.emit('dragstart')
      await waitFor(() =>
        expect(
          container.querySelector('.map-panel.tool-preset-panel'),
        ).toBeNull(),
      )
      await fireEvent.click(pinBtn)
      const emojiBtn = must(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Choose emoji icon"]',
        ),
        'choose emoji icon button',
      )
      await fireEvent.click(emojiBtn)
      await waitFor(() =>
        expect(
          document.body.querySelector('.emoji-picker-popover'),
        ).not.toBeNull(),
      )
      await fireEvent.click(emojiBtn)
      await waitFor(() =>
        expect(document.body.querySelector('.emoji-picker-portal')).toBeNull(),
      )
      expect(
        container.querySelector('.map-panel.tool-preset-panel'),
      ).not.toBeNull()
      await fireEvent.click(emojiBtn)
      await waitFor(() =>
        expect(
          document.body.querySelector('.emoji-picker-popover'),
        ).not.toBeNull(),
      )
      await fireEvent.pointerDown(outside)
      await waitFor(() =>
        expect(document.body.querySelector('.emoji-picker-portal')).toBeNull(),
      )
      expect(
        container.querySelector('.map-panel.tool-preset-panel'),
      ).not.toBeNull()

      await fireEvent.pointerDown(otherBlockPopover)
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
      await fireEvent.click(pinBtn)
      await fireEvent.click(pinBtn)
      const reopened = must(
        container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
        'reopened pin panel',
      )
      expect(
        reopened
          .querySelector<HTMLButtonElement>('button[aria-label="Color purple"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true')
      await fireEvent.focusOut(reopened, { relatedTarget: outside })
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
      await fireEvent.click(pinBtn)
      await fireEvent.click(pinBtn)
      expect(
        container.querySelector('.map-panel.tool-preset-panel'),
      ).not.toBeNull()
      const markerBtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${PIN_AMS.id}"]`,
        ),
        'amsterdam pin marker',
      )
      await fireEvent.contextMenu(markerBtn, { clientX: 80, clientY: 90 })
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      expect(container.querySelector('.map-menu')).not.toBeNull()
      await fireEvent.pointerDown(outside)
      expect(container.querySelector('.map-menu')).toBeNull()
      const selectBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="select"]'),
        'select tool button',
      )
      await fireEvent.click(selectBtn)
      await fireEvent.click(markerBtn)
      expect(container.querySelector('.map-panel')).not.toBeNull()
      await fireEvent.pointerDown(outside)
      expect(container.querySelector('.map-panel')).toBeNull()

      const unplacedPill = must(
        container.querySelector<HTMLButtonElement>('.map-unplaced-pill'),
        'unplaced pins pill',
      )
      await fireEvent.click(unplacedPill)
      expect(container.querySelector('.map-unplaced-popover')).not.toBeNull()
      await fireEvent.pointerDown(outside)
      expect(container.querySelector('.map-unplaced-popover')).toBeNull()
    } finally {
      outside.remove()
      otherBlockPopover.remove()
    }
  })
  it('configures satellite basemap, globe projection, 3D layers, labels, and scale for writers and locally for readers', async () => {
    const ondisplaychange = vi.fn()
    const farPin: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001055'),
      kind: 'pin',
      coordinates: { lat: -52.3702, lng: -175.1048 },
      coordinatesStatus: 'resolved',
      name: 'Antipode',
      icon: 'pin',
      color: 'orange',
      links: {},
      locked: [],
    }
    const farLink: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000002055'),
      kind: 'link',
      start: PIN_AMS.id,
      end: farPin.id,
      name: 'Long haul',
      color: 'orange',
      stroke_style: 'solid',
      arrow: 'none',
      links: {},
      locked: [],
    }

    const writer = render(MapBlock, {
      props: {
        sectionId: 'map-display-writer',
        objects: [PIN_AMS, PIN_RTM, farPin, LINK_TRAIN, farLink],
        canWrite: true,
        networkOnline: true,
        ondisplaychange,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const writerMap = must(mapMocks.maps[0], 'writer map')

    const layersBtn = must(
      writer.container.querySelector<HTMLButtonElement>(
        '.map-card-controls-island .map-card-layers-btn',
      ),
      'map layers button inside bottom-left controls island',
    )
    expect(layersBtn.getAttribute('aria-keyshortcuts')).toBe('m')
    expect(layersBtn.getAttribute('aria-expanded')).toBe('false')
    const surface = must(
      writer.container.querySelector<HTMLElement>('.map-surface'),
      'map surface',
    )
    await fireEvent.keyDown(surface, { key: 'Enter' })
    await fireEvent.keyDown(surface, { key: 'm' })
    expect(layersBtn.getAttribute('aria-expanded')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'm' })
    expect(layersBtn.getAttribute('aria-expanded')).toBe('false')

    await fireEvent.click(layersBtn)
    expect(layersBtn.getAttribute('aria-expanded')).toBe('true')
    const popover = must(
      writer.container.querySelector<HTMLElement>('.map-display-popover'),
      'map display popover',
    )
    await fireEvent.click(
      must(
        popover.querySelector<HTMLButtonElement>('[data-basemap="satellite"]'),
        'satellite basemap button',
      ),
    )
    expect(ondisplaychange).toHaveBeenCalledWith({ basemap: 'satellite' })
    await writer.rerender({
      sectionId: 'map-display-writer',
      objects: [PIN_AMS, PIN_RTM, farPin, LINK_TRAIN, farLink],
      canWrite: true,
      networkOnline: true,
      display: {
        basemap: 'satellite',
        mapTheme: 'auto',
        projection: 'globe',
        labels: false,
        buildings3d: false,
        terrain: true,
        tilt3d: true,
        pinLabels: false,
        scale: 'metric',
      },
      ondisplaychange,
    })

    await waitFor(() => expect(writerMap.setStyle).toHaveBeenCalled())
    const styleArg = writerMap.setStyle.mock.calls.at(-1)?.[0] as {
      sources?: Record<string, unknown>
    }
    expect(styleArg?.sources?.['esri-imagery']).toBeDefined()
    expect(writerMap.setProjection).toHaveBeenCalledWith({ type: 'globe' })
    expect(writerMap.setSky).toHaveBeenCalled()
    expect(writerMap.setTerrain).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'planrs-terrain-dem' }),
    )
    expect(writerMap.setMaxPitch).toHaveBeenCalledWith(60)
    expect(writerMap.dragRotate.enable).toHaveBeenCalled()
    expect(
      writer.container.querySelector('.maplibregl-ctrl-scale')?.textContent,
    ).toBe('50 km')
    expect(writer.container.querySelectorAll('.map-pin-label')).toHaveLength(0)
    const buildingsSwitch = must(
      writer.container.querySelector<HTMLButtonElement>(
        '.map-display-toggle:has(span)',
      ) &&
        [
          ...writer.container.querySelectorAll<HTMLButtonElement>(
            '.map-display-toggle',
          ),
        ].find((btn) => btn.textContent?.includes('3D buildings')),
      '3D buildings toggle',
    )
    expect(buildingsSwitch.disabled).toBe(true)
    writerMap.center = { lat: 52.3702, lng: 4.8952 }
    writerMap.bearing = 35
    writerMap.pitch = 45
    writerMap.emit('rotate')
    await waitFor(() =>
      expect(
        writer.container.querySelector('.map-card-compass-btn'),
      ).not.toBeNull(),
    )
    expect(
      writer.container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
    ).not.toBeNull()
    expect(
      writer.container.querySelector(`[data-map-link-id="${farLink.id}"]`),
    ).toBeNull()

    await fireEvent.click(
      must(
        writer.container.querySelector<HTMLButtonElement>(
          '.map-card-compass-btn',
        ),
        'reset north compass',
      ),
    )
    expect(writerMap.bearing).toBe(0)
    expect(writerMap.pitch).toBe(0)
    const readerOnChange = vi.fn()
    const reader = render(MapBlock, {
      props: {
        sectionId: 'map-display-reader',
        objects: [PIN_AMS],
        canWrite: false,
        networkOnline: true,
        ondisplaychange: readerOnChange,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(2))
    const readerMap = must(mapMocks.maps[1], 'reader map')

    await fireEvent.click(
      must(
        reader.container.querySelector<HTMLButtonElement>(
          '.map-card-layers-btn',
        ),
        'reader layers button',
      ),
    )
    expect(reader.container.textContent).toContain('Local view only')
    await fireEvent.click(
      must(
        reader.container.querySelector<HTMLButtonElement>(
          '[data-basemap="topo"]',
        ),
        'topo basemap button',
      ),
    )
    expect(readerOnChange).not.toHaveBeenCalled()
    await waitFor(() => expect(readerMap.setStyle).toHaveBeenCalled())
    const topoArg = readerMap.setStyle.mock.calls.at(-1)?.[0] as {
      sources?: Record<string, unknown>
    }
    expect(topoArg?.sources?.opentopomap).toBeDefined()
    const resetBtn = must(
      reader.container.querySelector<HTMLButtonElement>('.map-display-reset'),
      'reader reset button',
    )
    expect(resetBtn.textContent?.trim()).toBe('Reset to map default')
    await fireEvent.click(resetBtn)
    expect(readerOnChange).not.toHaveBeenCalled()
  })
  it('applies display toggles while tiles stream, matches Layers accessible name, and omits around on globe wheel zoom', async () => {
    const ondisplaychange = vi.fn()
    const baseProps = {
      sectionId: 'map-display-streaming',
      objects: [PIN_AMS],
      canWrite: true,
      networkOnline: true,
      ondisplaychange,
    }
    const { container, getByRole, rerender } = render(MapBlock, {
      props: baseProps,
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = must(mapMocks.maps[0], 'map instance')
    map.emit('style.load')
    map.isStyleLoaded = vi.fn(() => false)
    map.setProjection = vi.fn()
    map.easeTo = vi.fn()

    const layersBtn = getByRole('button', { name: 'Map layers' })
    expect(layersBtn).toBeInTheDocument()
    await fireEvent.click(layersBtn)

    await fireEvent.click(getByRole('button', { name: 'Globe' }))
    expect(ondisplaychange).toHaveBeenCalledWith({ projection: 'globe' })
    await rerender({
      ...baseProps,
      display: { ...DEFAULT_MAP_DISPLAY, projection: 'globe' },
    })
    await waitFor(() =>
      expect(map.setProjection).toHaveBeenCalledWith({ type: 'globe' }),
    )
    const popover = must(
      container.querySelector<HTMLElement>('.map-display-popover'),
      'map display popover',
    )
    await fireEvent.wheel(popover, { deltaY: -120, ctrlKey: true })
    expect(map.easeTo).not.toHaveBeenCalled()
    expect(container.querySelector('.map-display-popover')).not.toBeNull()
    const viewport = must(
      container.querySelector<HTMLElement>('.map-card-viewport'),
      'map viewport',
    )
    await fireEvent.wheel(viewport, { deltaY: -120, ctrlKey: true })
    expect(map.easeTo).toHaveBeenCalled()
    const easeArg = (map.easeTo as ReturnType<typeof vi.fn>).mock.calls.at(
      -1,
    )?.[0] as Record<string, unknown> | undefined
    expect(easeArg?.around).toBeUndefined()
  })
  it('resets Pin and Link tools (and pending link starts) to Select when an inline map loses focus or receives an outside click, while preserving expanded tools', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Outside map button'
    document.body.append(outside)
    const oncreatepin = vi.fn(async () => null)

    try {
      const { container, getByRole } = render(MapBlock, {
        props: {
          sectionId: 'map-tool-reset',
          objects: [PIN_AMS, PIN_RTM],
          canWrite: true,
          networkOnline: true,
          oncreatepin,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map instance')
      const surface = must(
        container.querySelector<HTMLElement>('.map-surface'),
        'map surface',
      )
      const selectBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="select"]'),
        'select button',
      )
      const pinBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="pin"]'),
        'pin button',
      )
      const linkBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="link"]'),
        'link button',
      )
      const expandBtn = getByRole('button', {
        name: 'Expand map to full screen',
      })
      await fireEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
      map.emit('click', {
        lngLat: { lng: 4.9, lat: 52.37 },
        point: { x: 200, y: 150 },
        originalEvent: new MouseEvent('click'),
      })
      expect(oncreatepin).not.toHaveBeenCalled()
      await fireEvent.click(linkBtn)
      const amsMarker = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${PIN_AMS.id}"]`,
        ),
        'amsterdam pin marker',
      )
      await fireEvent.click(amsMarker)
      expect(amsMarker.classList.contains('link-source')).toBe(true)
      await fireEvent.focusOut(surface, { relatedTarget: outside })
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(linkBtn.getAttribute('aria-pressed')).toBe('false')
      expect(amsMarker.classList.contains('link-source')).toBe(false)
      await fireEvent.click(expandBtn)
      await fireEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.focusOut(surface, { relatedTarget: outside })
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
    } finally {
      outside.remove()
    }
  })
  it('renders larger curated vector icons inside map pin heads and offline pin badges', async () => {
    const emojiPin: MapPinObject = {
      ...PIN_RTM,
      icon: '☕',
    }
    const { container, rerender } = render(MapBlock, {
      props: {
        sectionId: 'map-pin-icon-size',
        objects: [PIN_AMS, emojiPin],
        canWrite: true,
        networkOnline: true,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

    const amsSvg = must(
      container.querySelector<SVGSVGElement>(
        `[data-map-pin-id="${PIN_AMS.id}"] .map-pin-glyph svg`,
      ),
      'built-in pin SVG icon',
    )
    expect(amsSvg.getAttribute('width')).toBe('20')
    expect(amsSvg.getAttribute('height')).toBe('20')

    const emojiGlyph = must(
      container.querySelector<HTMLElement>(
        `[data-map-pin-id="${PIN_RTM.id}"] .map-pin-glyph.is-emoji`,
      ),
      'emoji pin glyph',
    )
    expect(emojiGlyph.textContent).toBe('☕')
    await rerender({
      sectionId: 'map-pin-icon-size',
      objects: [PIN_AMS, emojiPin],
      canWrite: true,
      networkOnline: false,
    })
    const offlineSvg = must(
      container.querySelector<SVGSVGElement>('.map-reader-badge svg'),
      'offline pin badge SVG icon',
    )
    expect(offlineSvg.getAttribute('width')).toBe('16')
    expect(offlineSvg.getAttribute('height')).toBe('16')
    await rerender({
      sectionId: 'map-pin-icon-size',
      objects: [PIN_AMS, emojiPin],
      canWrite: false,
      networkOnline: true,
    })
    await waitFor(() =>
      expect(
        container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
      ).not.toBeNull(),
    )
    const amsBtn = must(
      container.querySelector<HTMLButtonElement>(
        `[data-map-pin-id="${PIN_AMS.id}"]`,
      ),
      'read-only pin marker',
    )
    await fireEvent.click(amsBtn)
    const readerCardSvg = must(
      container.querySelector<SVGSVGElement>(
        '.map-reader-card .map-reader-badge svg',
      ),
      'reader popover badge SVG icon',
    )
    expect(readerCardSvg.getAttribute('width')).toBe('16')
    expect(readerCardSvg.getAttribute('height')).toBe('16')
  })

  it('omits the floating empty-pin banner and remembers the last local viewport when a map has no pins', async () => {
    const first = render(MapBlock, {
      props: {
        sectionId: 'map-empty-a',
        objects: [],
        canWrite: true,
        networkOnline: true,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    expect(first.container.querySelector('.map-hint')).toBeNull()
    expect(first.container.textContent).not.toContain('Pick the Pin tool')

    const mapA = must(mapMocks.maps[0], 'first empty map')
    mapA.emit('dragstart')
    mapA.center = { lat: 52.3702, lng: 4.8952 }
    mapA.zoom = 11.5
    mapA.emit('moveend')

    first.unmount()
    mapMocks.maps.length = 0

    const reopenedA = render(MapBlock, {
      props: {
        sectionId: 'map-empty-a',
        objects: [],
        canWrite: false,
        networkOnline: true,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    expect(reopenedA.container.querySelector('.map-hint')).toBeNull()
    const restoredA = must(mapMocks.maps[0], 'reopened empty map A')
    expect(restoredA.center).toEqual({ lat: 52.3702, lng: 4.8952 })
    expect(restoredA.zoom).toBe(11.5)
    reopenedA.unmount()
    mapMocks.maps.length = 0

    const emptyB = render(MapBlock, {
      props: {
        sectionId: 'map-empty-b',
        objects: [],
        canWrite: true,
        networkOnline: true,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const mapB = must(mapMocks.maps[0], 'new empty map B')
    expect(mapB.center).toEqual({ lat: 52.3702, lng: 4.8952 })
    expect(mapB.zoom).toBe(11.5)

    mapB.emit('dragstart')
    mapB.center = { lat: 35.6762, lng: 139.6503 }
    mapB.zoom = 9.25
    mapB.emit('moveend')
    emptyB.unmount()
    mapMocks.maps.length = 0

    const reopenedAAgain = render(MapBlock, {
      props: {
        sectionId: 'map-empty-a',
        objects: [],
        canWrite: true,
        networkOnline: true,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    expect(mapMocks.maps[0]?.center).toEqual({ lat: 52.3702, lng: 4.8952 })
    expect(mapMocks.maps[0]?.zoom).toBe(11.5)
    reopenedAAgain.unmount()
    mapMocks.maps.length = 0

    const pinned = render(MapBlock, {
      props: {
        sectionId: 'map-with-pins',
        objects: [PIN_AMS, PIN_RTM],
        canWrite: true,
        networkOnline: true,
      },
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    expect(mapMocks.maps[0]?.fitBounds).toHaveBeenCalled()
    pinned.unmount()
  })

  it('defers MapLibre initialization off-screen, unmounts markers while hidden, and evicts/restores WebGL far off-screen', async () => {
    interface ObservedEntry {
      callback: IntersectionObserverCallback
      rootMargin: string
    }
    const observed: ObservedEntry[] = []
    class MockIntersectionObserver {
      callback: IntersectionObserverCallback
      rootMargin: string
      constructor(
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        this.callback = callback
        this.rootMargin = options?.rootMargin ?? '0px'
        observed.push({ callback, rootMargin: this.rootMargin })
      }
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)

    try {
      const { container } = render(MapBlock, {
        props: {
          sectionId: 'map-io-lifecycle',
          objects: [PIN_AMS, PIN_RTM, LINK_TRAIN] as MapObject[],
          canWrite: true,
          networkOnline: true,
        },
      })

      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(mapMocks.maps).toHaveLength(0)

      const activeObs = must(
        observed.find((entry) => entry.rootMargin === '250px 0px'),
        'active observer',
      )
      const retainObs = must(
        observed.find((entry) => entry.rootMargin === '1200px 0px'),
        'retain observer',
      )

      activeObs.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const firstMap = must(mapMocks.maps[0], 'first map instance')
      await waitFor(() =>
        expect(container.querySelectorAll('.map-pin-marker')).toHaveLength(2),
      )

      firstMap.emit('dragstart')
      firstMap.center = { lat: 48.8566, lng: 2.3522 }
      firstMap.zoom = 11.25
      firstMap.emit('moveend')

      activeObs.callback(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await waitFor(() =>
        expect(container.querySelectorAll('.map-pin-marker')).toHaveLength(0),
      )
      expect(firstMap.remove).not.toHaveBeenCalled()

      retainObs.callback(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await waitFor(() => expect(firstMap.remove).toHaveBeenCalledTimes(1))

      activeObs.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await waitFor(() => expect(mapMocks.maps).toHaveLength(2))
      const restoredMap = must(mapMocks.maps[1], 'restored map instance')
      expect(restoredMap.center).toEqual({ lat: 48.8566, lng: 2.3522 })
      expect(restoredMap.zoom).toBe(11.25)
      expect(restoredMap.fitBounds).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('virtualizes off-screen pins and links, keeps crossing links and dragged pins mounted, and ignores idle Mercator render events', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(400)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(320)

    const pinTokyo: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001101'),
      kind: 'pin',
      coordinates: { lat: 35.6762, lng: 139.6503 },
      coordinatesStatus: 'resolved',
      name: 'Tokyo',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }
    const pinOsaka: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001102'),
      kind: 'pin',
      coordinates: { lat: 34.6937, lng: 135.5023 },
      coordinatesStatus: 'resolved',
      name: 'Osaka',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }
    const pinWest: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001103'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: -30 },
      coordinatesStatus: 'resolved',
      name: 'West',
      icon: 'pin',
      color: 'green',
      links: {},
      locked: [],
    }
    const pinEast: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001104'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 40 },
      coordinatesStatus: 'resolved',
      name: 'East',
      icon: 'pin',
      color: 'green',
      links: {},
      locked: [],
    }
    const linkFar: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000002101'),
      kind: 'link',
      start: pinTokyo.id,
      end: pinOsaka.id,
      name: 'Shinkansen',
      color: 'red',
      stroke_style: 'solid',
      arrow: 'end',
      links: {},
      locked: [],
    }
    const linkCrossing: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000002102'),
      kind: 'link',
      start: pinWest.id,
      end: pinEast.id,
      name: 'Transcontinental',
      color: 'green',
      stroke_style: 'solid',
      arrow: 'none',
      links: {},
      locked: [],
    }

    const onchange = vi.fn()
    try {
      const initialObjects: MapObject[] = [
        PIN_AMS,
        PIN_RTM,
        pinTokyo,
        pinOsaka,
        pinWest,
        pinEast,
        LINK_TRAIN,
        linkFar,
        linkCrossing,
      ]
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-virtualize',
          objects: initialObjects,
          canWrite: true,
          networkOnline: true,
          onchange,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      map.emit('dragstart')
      map.center = { lat: 52.3702, lng: 4.8952 }
      map.zoom = 13
      map.emit('moveend')

      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-pin-id="${PIN_RTM.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-pin-id="${pinTokyo.id}"]`),
        ).toBeNull()
        expect(
          container.querySelector(`[data-map-pin-id="${pinOsaka.id}"]`),
        ).toBeNull()
        expect(
          container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-link-id="${linkCrossing.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-link-id="${linkFar.id}"]`),
        ).toBeNull()
      })

      map.project.mockClear()
      map.emit('render')
      expect(map.project).not.toHaveBeenCalled()

      const amsBtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${PIN_AMS.id}"]`,
        ),
        'Amsterdam pin button',
      )
      expect(amsBtn.dataset.lod).toBe('dot')
      expect(amsBtn.querySelector('.map-pin-shape')).toBeNull()
      await fireEvent.click(amsBtn)
      expect(amsBtn.classList.contains('selected')).toBe(true)
      expect(amsBtn.dataset.lod).toBe('full')
      const svgAfterSelect = must(
        amsBtn.querySelector('.map-pin-shape'),
        'promoted pin shape',
      )
      await fireEvent.click(amsBtn)
      expect(amsBtn.querySelector('.map-pin-shape')).toBe(svgAfterSelect)

      const amsMarker = must(
        mapMocks.markers.find(
          (entry) => entry.el.dataset.mapPinId === PIN_AMS.id,
        ),
        'Amsterdam marker instance',
      )
      amsMarker.emit('dragstart')
      amsMarker.lat = 52.45
      amsMarker.lng = 5.05
      amsMarker.emit('drag')
      amsMarker.setLngLat.mockClear()

      await rerender({
        sectionId: 'map-virtualize',
        objects: initialObjects.map((entry) =>
          entry.id === PIN_AMS.id
            ? { ...PIN_AMS, coordinates: { lat: 35.6762, lng: 139.6503 } }
            : entry,
        ),
        canWrite: true,
        networkOnline: true,
        onchange,
      })

      expect(
        container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
      ).not.toBeNull()
      expect(amsMarker.setLngLat).not.toHaveBeenCalled()

      amsMarker.emit('dragend')
      expect(onchange).toHaveBeenCalledWith([
        {
          id: PIN_AMS.id,
          values: { coordinates: { lat: 52.45, lng: 5.05 } },
        },
      ])

      onchange.mockClear()
      const rtmMarker = must(
        mapMocks.markers.find(
          (entry) => entry.el.dataset.mapPinId === PIN_RTM.id,
        ),
        'Rotterdam marker instance',
      )
      rtmMarker.emit('dragstart')
      await rerender({
        sectionId: 'map-virtualize',
        objects: initialObjects.filter(
          (entry) => entry.id !== PIN_RTM.id && entry.id !== LINK_TRAIN.id,
        ),
        canWrite: true,
        networkOnline: true,
        onchange,
      })
      expect(
        container.querySelector(`[data-map-pin-id="${PIN_RTM.id}"]`),
      ).toBeNull()
      rtmMarker.emit('drag')
      rtmMarker.emit('dragend')
      expect(onchange).not.toHaveBeenCalled()
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('supports layout gear inside card, dual center resize handles, edge width resize, and keyboard resize mode for width and height', async () => {
    localStorage.clear()
    const onheight = vi.fn()
    const { container } = render(MapBlock, {
      sectionId: 'map-layout-gear',
      objects: [],
      height: 420,
      canWrite: true,
      networkOnline: false,
      onheight,
    })
    const slot = must(
      container.querySelector<HTMLElement>('.map-card-slot'),
      'map card slot',
    )
    const card = must(
      container.querySelector<HTMLElement>('.map-card'),
      'map card',
    )
    const gear = must(
      card.querySelector<HTMLButtonElement>(
        'button[aria-label="Layout settings"]',
      ),
      'layout gear inside card',
    )
    const leftHandle = must(
      card.querySelector<HTMLButtonElement>(
        'button[aria-label="Resize map width from left"]',
      ),
      'map left width handle',
    )
    const rightHandle = must(
      card.querySelector<HTMLButtonElement>(
        'button[aria-label="Resize map width from right"]',
      ),
      'map right width handle',
    )
    const heightHandle = must(
      card.querySelector<HTMLElement>('.map-height-handle'),
      'map height handle',
    )

    expect(slot.dataset.align).toBe('center')
    expect(leftHandle.dataset.side).toBe('start')
    expect(rightHandle.dataset.side).toBe('end')
    expect(leftHandle.getAttribute('tabindex')).toBe('-1')
    expect(rightHandle.getAttribute('tabindex')).toBe('-1')
    expect(heightHandle.getAttribute('tabindex')).toBeNull()

    vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 600,
      height: 420,
      top: 0,
      right: 600,
      bottom: 420,
      left: 0,
      toJSON: () => ({}),
    })

    await fireEvent.pointerDown(leftHandle, {
      button: 0,
      pointerId: 1,
      clientX: 0,
    })
    await fireEvent.pointerMove(leftHandle, { pointerId: 1, clientX: 30 })
    await fireEvent.pointerUp(leftHandle, { pointerId: 1, clientX: 30 })
    expect(slot.style.getPropertyValue('--map-frame-width')).toBe('540px')

    await fireEvent.pointerDown(rightHandle, {
      button: 0,
      pointerId: 2,
      clientX: 600,
    })
    await fireEvent.pointerMove(rightHandle, { pointerId: 2, clientX: 570 })
    await fireEvent.pointerUp(rightHandle, { pointerId: 2, clientX: 570 })
    expect(slot.style.getPropertyValue('--map-frame-width')).toBe('540px')

    await fireEvent.click(gear)
    await fireEvent.click(
      must(
        document.querySelector<HTMLButtonElement>(
          'button[aria-label="Align right"]',
        ),
        'align right button',
      ),
    )
    expect(slot.dataset.align).toBe('right')
    expect(card.querySelectorAll('button.block-resize-handle')).toHaveLength(1)
    const widthHandle = must(
      card.querySelector<HTMLButtonElement>('button.block-resize-handle'),
      'map width handle',
    )
    expect(widthHandle.dataset.side).toBe('start')

    await fireEvent.pointerDown(widthHandle, {
      button: 0,
      pointerId: 3,
      clientX: 0,
    })
    await fireEvent.pointerMove(widthHandle, { pointerId: 3, clientX: 40 })
    await fireEvent.pointerUp(widthHandle, { pointerId: 3, clientX: 40 })
    expect(slot.style.getPropertyValue('--map-frame-width')).toBe('560px')

    await fireEvent.click(gear)
    await fireEvent.click(
      must(
        [
          ...document.querySelectorAll<HTMLButtonElement>(
            '.block-layout-menu button',
          ),
        ].find((btn) => btn.textContent?.includes('Resize')),
        'resize mode button',
      ),
    )
    await tick()

    expect(gear.classList.contains('is-resizing')).toBe(true)
    expect(widthHandle.getAttribute('tabindex')).toBe('0')
    expect(heightHandle.getAttribute('tabindex')).toBe('0')

    await fireEvent.keyDown(gear, { key: 'ArrowLeft' })
    expect(slot.style.getPropertyValue('--map-frame-width')).toBe('624px')

    await fireEvent.keyDown(gear, { key: 'ArrowDown' })
    expect(onheight).toHaveBeenCalledWith(444)

    heightHandle.focus()
    await fireEvent.keyDown(heightHandle, { key: 'ArrowUp' })
    expect(onheight).toHaveBeenCalledWith(396)

    await fireEvent.keyDown(heightHandle, { key: 'Escape' })
    await tick()
    expect(gear.classList.contains('is-resizing')).toBe(false)
    expect(document.activeElement).toBe(gear)

    const readOnly = render(MapBlock, {
      sectionId: 'map-layout-ro',
      objects: [],
      height: 420,
      canWrite: false,
      networkOnline: false,
    })
    expect(
      readOnly.container.querySelector('button[aria-label="Layout settings"]'),
    ).toBeNull()
    expect(
      readOnly.container.querySelector('button.block-resize-handle'),
    ).toBeNull()
    localStorage.clear()
  })

  it('toggles pin labels in place without rebuilding pin shape or body SVGs', async () => {
    const { container, rerender } = render(MapBlock, {
      sectionId: 'map-label-surgical',
      objects: [PIN_AMS, PIN_RTM],
      display: { ...DEFAULT_MAP_DISPLAY, pinLabels: true },
      canWrite: true,
      networkOnline: true,
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

    const amsBtn = must(
      container.querySelector<HTMLButtonElement>(
        `[data-map-pin-id="${PIN_AMS.id}"]`,
      ),
      'Amsterdam pin button',
    )
    const bodyBefore = must(amsBtn.querySelector('.map-pin-body'), 'pin body')
    const shapeBefore = must(
      amsBtn.querySelector('.map-pin-shape'),
      'pin shape',
    )
    expect(amsBtn.querySelector('.map-pin-label')?.textContent).toBe(
      'Amsterdam',
    )

    await rerender({
      sectionId: 'map-label-surgical',
      objects: [PIN_AMS, PIN_RTM],
      display: { ...DEFAULT_MAP_DISPLAY, pinLabels: false },
      canWrite: true,
      networkOnline: true,
    })

    expect(amsBtn.querySelector('.map-pin-label')).toBeNull()
    expect(amsBtn.querySelector('.map-pin-body')).toBe(bodyBefore)
    expect(amsBtn.querySelector('.map-pin-shape')).toBe(shapeBefore)

    await rerender({
      sectionId: 'map-label-surgical',
      objects: [PIN_AMS, PIN_RTM],
      display: { ...DEFAULT_MAP_DISPLAY, pinLabels: true },
      canWrite: true,
      networkOnline: true,
    })

    expect(amsBtn.querySelector('.map-pin-label')?.textContent).toBe(
      'Amsterdam',
    )
    expect(amsBtn.querySelector('.map-pin-body')).toBe(bodyBefore)
    expect(amsBtn.querySelector('.map-pin-shape')).toBe(shapeBefore)
  })

  it('clips long links to viewport overscan, preserves dash phase, suppresses clipped arrowheads, and positions labels with transform', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(600)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const pinFar: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000001901'),
        kind: 'pin',
        coordinates: { lat: 35.6762, lng: 139.6503 },
        coordinatesStatus: 'resolved',
        name: 'Tokyo',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const linkOut: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000002901'),
        kind: 'link',
        start: PIN_AMS.id,
        end: pinFar.id,
        name: '',
        color: 'red',
        stroke_style: 'dashed',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const linkIn: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000002902'),
        kind: 'link',
        start: pinFar.id,
        end: PIN_AMS.id,
        name: '',
        color: 'purple',
        stroke_style: 'dotted',
        arrow: 'both',
        links: {},
        locked: [],
      }
      const pinEast: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000001902'),
        kind: 'pin',
        coordinates: { lat: 52.3702, lng: 14.8952 },
        coordinatesStatus: 'resolved',
        name: 'East Hub',
        icon: 'star',
        color: 'green',
        links: {},
        locked: [],
      }
      const linkWide: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000002903'),
        kind: 'link',
        start: PIN_AMS.id,
        end: pinEast.id,
        name: 'North Corridor',
        color: 'teal',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const { container } = render(MapBlock, {
        sectionId: 'map-clip-links',
        objects: [
          PIN_AMS,
          PIN_RTM,
          pinEast,
          pinFar,
          LINK_TRAIN,
          linkWide,
          linkOut,
          linkIn,
        ],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      map.emit('dragstart')
      map.center = { lat: 52.3702, lng: 4.8952 }
      map.zoom = 13
      map.emit('moveend')

      await waitFor(() => {
        const outGroup = container.querySelector<SVGGElement>(
          `[data-map-link-id="${linkOut.id}"]`,
        )
        const inGroup = container.querySelector<SVGGElement>(
          `[data-map-link-id="${linkIn.id}"]`,
        )
        expect(outGroup).not.toBeNull()
        expect(inGroup).not.toBeNull()

        const outLine = must(
          outGroup?.querySelector<SVGLineElement>('.map-link-stroke'),
          'out stroke',
        )
        const outCoords = [
          Number(outLine.getAttribute('x1')),
          Number(outLine.getAttribute('y1')),
          Number(outLine.getAttribute('x2')),
          Number(outLine.getAttribute('y2')),
        ]
        expect(outCoords[0]).toBeGreaterThanOrEqual(-96.1)
        expect(outCoords[0]).toBeLessThanOrEqual(696.1)
        expect(outCoords[2]).toBeGreaterThanOrEqual(-96.1)
        expect(outCoords[2]).toBeLessThanOrEqual(696.1)
        expect(outCoords[1]).toBeGreaterThanOrEqual(-96.1)
        expect(outCoords[1]).toBeLessThanOrEqual(516.1)
        expect(outCoords[3]).toBeGreaterThanOrEqual(-96.1)
        expect(outCoords[3]).toBeLessThanOrEqual(516.1)
        expect(outGroup?.querySelectorAll('.map-link-arrow')).toHaveLength(0)

        const inLine = must(
          inGroup?.querySelector<SVGLineElement>('.map-link-stroke'),
          'in stroke',
        )
        const inX1 = Number(inLine.getAttribute('x1'))
        const inX2 = Number(inLine.getAttribute('x2'))
        expect(inX1).toBeGreaterThanOrEqual(-96.1)
        expect(inX1).toBeLessThanOrEqual(696.1)
        expect(inX2).toBeGreaterThanOrEqual(-96.1)
        expect(inX2).toBeLessThanOrEqual(696.1)
        const dashOffset = inLine.getAttribute('stroke-dashoffset')
        expect(dashOffset).not.toBeNull()
        expect(Number.isFinite(Number(dashOffset))).toBe(true)
        expect(inGroup?.querySelectorAll('.map-link-arrow')).toHaveLength(1)

        const linkLabel = must(
          container.querySelector<HTMLButtonElement>(
            `[data-map-link-label-id="${linkWide.id}"]`,
          ),
          'link label button',
        )
        expect(linkLabel.style.transform).toContain('translate3d(')
        expect(
          container.querySelector(`[data-map-link-label-id="${LINK_TRAIN.id}"]`),
        ).toBeNull()
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('computes exact stroke-dashoffset phase on clipped dashed and dotted links', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(600)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const amsCoords = must(PIN_AMS.coordinates, 'Amsterdam coords')
      const pinWest: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000001911'),
        kind: 'pin',
        coordinates: { lat: amsCoords.lat, lng: amsCoords.lng - 50.15 },
        coordinatesStatus: 'resolved',
        name: 'Far West',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const dashedLink: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000002911'),
        kind: 'link',
        start: pinWest.id,
        end: PIN_AMS.id,
        name: '',
        color: 'red',
        stroke_style: 'dashed',
        arrow: 'none',
        links: {},
        locked: [],
      }
      const dottedLink: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000002912'),
        kind: 'link',
        start: pinWest.id,
        end: PIN_AMS.id,
        name: '',
        color: 'purple',
        stroke_style: 'dotted',
        arrow: 'none',
        links: {},
        locked: [],
      }
      const { container } = render(MapBlock, {
        sectionId: 'map-dash-phase',
        objects: [PIN_AMS, pinWest, dashedLink, dottedLink],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      map.emit('dragstart')
      map.center = { ...amsCoords }
      map.zoom = 13
      map.emit('moveend')

      await waitFor(() => {
        const dashedStroke = must(
          container.querySelector<SVGLineElement>(
            `[data-map-link-id="${dashedLink.id}"] .map-link-stroke`,
          ),
          'dashed stroke',
        )
        const dottedStroke = must(
          container.querySelector<SVGLineElement>(
            `[data-map-link-id="${dottedLink.id}"] .map-link-stroke`,
          ),
          'dotted stroke',
        )
        expect(Number(dashedStroke.getAttribute('x1'))).toBe(-96)
        expect(Number(dashedStroke.getAttribute('x2'))).toBe(200)
        expect(
          Number(dashedStroke.getAttribute('stroke-dashoffset')),
        ).toBeCloseTo(7, 2)
        expect(
          Number(dottedStroke.getAttribute('stroke-dashoffset')),
        ).toBeCloseTo(3, 2)
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('defers off-screen marker and link removal during drag while immediately removing deleted objects', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(600)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const { container, rerender } = render(MapBlock, {
        sectionId: 'map-defer-drag',
        objects: [PIN_AMS, PIN_RTM, LINK_TRAIN],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
        ).not.toBeNull()
      })

      await fireEvent.click(
        must(
          container.querySelector<SVGGElement>(
            `[data-map-link-id="${LINK_TRAIN.id}"]`,
          ),
          'train link',
        ),
      )
      expect(
        container
          .querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`)
          ?.classList.contains('selected'),
      ).toBe(true)

      map.emit('dragstart')
      map.center = { lat: 0, lng: -120 }
      map.zoom = 12
      map.emit('move')

      await waitFor(() => {
        const linkEl = container.querySelector<SVGGElement>(
          `[data-map-link-id="${LINK_TRAIN.id}"]`,
        )
        expect(linkEl).not.toBeNull()
        expect(linkEl?.style.display).toBe('none')
        expect(
          container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-pin-id="${PIN_RTM.id}"]`),
        ).not.toBeNull()
      })

      map.emit('click', { lngLat: { lat: 0, lng: -120 } })
      await waitFor(() => {
        expect(
          container
            .querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`)
            ?.classList.contains('selected'),
        ).toBe(false)
      })

      await rerender({
        sectionId: 'map-defer-drag',
        objects: [PIN_AMS],
        canWrite: true,
        networkOnline: true,
      })

      expect(
        container.querySelector(`[data-map-pin-id="${PIN_RTM.id}"]`),
      ).toBeNull()
      expect(
        container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
      ).toBeNull()

      map.emit('moveend')
      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
        ).toBeNull()
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('keeps link hit targets synced immediately after wheel zoom and allows clicking before settle', async () => {
    const { container } = render(MapBlock, {
      sectionId: 'map-wheel-hit',
      objects: [PIN_AMS, PIN_RTM, LINK_TRAIN],
      canWrite: true,
      networkOnline: true,
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = must(mapMocks.maps[0], 'map')
    map.project.mockImplementation(([lng, lat]: [number, number]) => ({
      x: 200 + (lng - map.center.lng) * 20 * map.zoom,
      y: 160 - (lat - map.center.lat) * 20 * map.zoom,
    }))
    map.emit('moveend')

    const viewport = must(
      container.querySelector<HTMLElement>('.map-card-viewport'),
      'map viewport',
    )
    await fireEvent.wheel(viewport, {
      deltaY: -240,
      ctrlKey: true,
      clientX: 200,
      clientY: 160,
    })

    const linkGroup = must(
      container.querySelector<SVGGElement>(
        `[data-map-link-id="${LINK_TRAIN.id}"]`,
      ),
      'link group',
    )
    const stroke = must(
      linkGroup.querySelector<SVGLineElement>('.map-link-stroke'),
      'link stroke',
    )
    const hit = must(
      linkGroup.querySelector<SVGLineElement>('.map-link-hit'),
      'link hit',
    )
    expect(hit.getAttribute('x1')).toBe(stroke.getAttribute('x1'))
    expect(hit.getAttribute('y1')).toBe(stroke.getAttribute('y1'))
    expect(hit.getAttribute('x2')).toBe(stroke.getAttribute('x2'))
    expect(hit.getAttribute('y2')).toBe(stroke.getAttribute('y2'))

    await fireEvent.click(hit)
    expect(linkGroup.getAttribute('aria-pressed')).toBe('true')
  })

  it('recovers stuck pin drag on pointercancel, blur, outside pointerup, pending outside release, and disabling draggable mid-drag', async () => {
    const amsCoords = must(PIN_AMS.coordinates, 'Amsterdam coords')
    const onchange = vi.fn()
    const { container, rerender } = render(MapBlock, {
      sectionId: 'map-stuck-drag',
      objects: [PIN_AMS, PIN_RTM, LINK_TRAIN],
      canWrite: true,
      networkOnline: true,
      onchange,
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const latestMarker = (id: string) => {
      const matches = mapMocks.markers.filter(
        (entry) => entry.el.dataset.mapPinId === id,
      )
      return must(matches[matches.length - 1], `marker ${id}`)
    }

    const linkLayer = must(
      container.querySelector<SVGSVGElement>('.map-link-layer'),
      'link layer',
    )
    const linkLabels = must(
      container.querySelector<HTMLDivElement>('.map-link-labels'),
      'link labels',
    )

    const m0 = latestMarker(PIN_AMS.id)
    m0.el.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    )
    window.dispatchEvent(new Event('pointerup'))
    await waitFor(() => {
      expect(m0.remove).toHaveBeenCalled()
    })
    const m1 = latestMarker(PIN_AMS.id)
    expect(m1).not.toBe(m0)

    m1.emit('dragstart')
    await tick()
    expect(linkLayer.classList.contains('is-pin-dragging')).toBe(true)
    expect(linkLabels.classList.contains('is-pin-dragging')).toBe(true)
    m1.lat = 52.8
    m1.lng = 5.4
    m1.emit('drag')
    window.dispatchEvent(new Event('pointercancel'))
    await tick()
    expect(m1.remove).toHaveBeenCalled()
    expect(linkLayer.classList.contains('is-pin-dragging')).toBe(false)
    expect(linkLabels.classList.contains('is-pin-dragging')).toBe(false)
    const m2 = latestMarker(PIN_AMS.id)
    expect(m2.lat).toBeCloseTo(amsCoords.lat, 5)
    expect(m2.lng).toBeCloseTo(amsCoords.lng, 5)

    m2.emit('dragstart')
    m2.lat = 52.9
    m2.lng = 5.5
    m2.emit('drag')
    window.dispatchEvent(new Event('blur'))
    expect(m2.remove).toHaveBeenCalled()
    const m3 = latestMarker(PIN_AMS.id)
    expect(m3.lat).toBeCloseTo(amsCoords.lat, 5)

    m3.emit('dragstart')
    m3.lat = 53.0
    m3.lng = 5.6
    m3.emit('drag')
    window.dispatchEvent(new Event('pointerup'))
    await waitFor(() => {
      expect(m3.remove).toHaveBeenCalled()
    })
    const m4 = latestMarker(PIN_AMS.id)
    expect(m4.lat).toBeCloseTo(amsCoords.lat, 5)

    const rtmMarker = latestMarker(PIN_RTM.id)
    rtmMarker.emit('dragstart')
    rtmMarker.lat = 51.95
    rtmMarker.lng = 4.55
    rtmMarker.emit('drag')
    rtmMarker.emit('dragend')
    expect(onchange).toHaveBeenCalledWith([
      {
        id: PIN_RTM.id,
        values: { coordinates: { lat: 51.95, lng: 4.55 } },
      },
    ])

    m4.emit('dragstart')
    m4.lat = 53.1
    m4.lng = 5.7
    m4.emit('drag')
    await rerender({
      sectionId: 'map-stuck-drag',
      objects: [{ ...PIN_AMS, locked: ['coordinates'] }, PIN_RTM, LINK_TRAIN],
      canWrite: true,
      networkOnline: true,
      onchange,
    })
    expect(m4.setDraggable).toHaveBeenCalledWith(false)
    expect(m4.remove).toHaveBeenCalled()
    const m5 = latestMarker(PIN_AMS.id)
    expect(m5.lat).toBeCloseTo(amsCoords.lat, 5)

    const updatedCoords = { lat: 52.41, lng: 4.95 }
    await rerender({
      sectionId: 'map-stuck-drag',
      objects: [
        { ...PIN_AMS, coordinates: updatedCoords, locked: ['coordinates'] },
        PIN_RTM,
        LINK_TRAIN,
      ],
      canWrite: true,
      networkOnline: true,
      onchange,
    })
    expect(m5.lat).toBeCloseTo(updatedCoords.lat, 5)
    expect(m5.lng).toBeCloseTo(updatedCoords.lng, 5)
  })

  it('performs final forced cull when camera pans away and reverses back to the prior settled position', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(600)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    let fakeNow = 1000
    const nowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => fakeNow)
    try {
      const amsCoords = must(PIN_AMS.coordinates, 'Amsterdam coords')
      const tokyoCoords = { lat: 35.6762, lng: 139.6503 }
      const pinTokyo: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000001921'),
        kind: 'pin',
        coordinates: tokyoCoords,
        coordinatesStatus: 'resolved',
        name: 'Tokyo',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const { container } = render(MapBlock, {
        sectionId: 'map-reverse-cull',
        objects: [PIN_AMS, pinTokyo],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      map.emit('dragstart')
      map.center = { ...amsCoords }
      map.zoom = 13
      map.emit('moveend')
      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-pin-id="${pinTokyo.id}"]`),
        ).toBeNull()
      })

      map.emit('dragstart')
      fakeNow += 500
      map.center = { ...tokyoCoords }
      map.emit('move')
      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-pin-id="${pinTokyo.id}"]`),
        ).not.toBeNull()
      })

      fakeNow += 50
      map.center = { ...amsCoords }
      map.emit('move')
      await tick()
      map.emit('moveend')

      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-pin-id="${pinTokyo.id}"]`),
        ).toBeNull()
      })

      map.center = { ...tokyoCoords }
      map.emit('move')
      map.center = { ...amsCoords }
      map.emit('move')
      map.project.mockClear()
      map.emit('moveend')
      expect(map.project).toHaveBeenCalled()
    } finally {
      nowSpy.mockRestore()
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('syncs globe maplibregl-marker-covered occlusion via microtask and idle events', async () => {
    const { container } = render(MapBlock, {
      sectionId: 'map-globe-covered',
      objects: [PIN_AMS, PIN_RTM, LINK_TRAIN],
      display: { ...DEFAULT_MAP_DISPLAY, projection: 'globe' },
      canWrite: true,
      networkOnline: true,
    })
    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = must(mapMocks.maps[0], 'map')

    const amsBtn = must(
      container.querySelector<HTMLButtonElement>(
        `[data-map-pin-id="${PIN_AMS.id}"]`,
      ),
      'Amsterdam pin button',
    )
    await waitFor(() => {
      expect(
        container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
      ).not.toBeNull()
    })

    amsBtn.classList.add('maplibregl-marker-covered')
    map.emit('idle')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
      ).toBeNull()
    })

    amsBtn.classList.remove('maplibregl-marker-covered')
    map.emit('idle')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-map-link-id="${LINK_TRAIN.id}"]`),
      ).not.toBeNull()
    })
  })

  it('updates --map-pin-fg in place on theme switches without rebuilding markers', async () => {
    const meta = document.createElement('meta')
    meta.name = 'color-scheme'
    meta.content = 'light'
    document.head.append(meta)
    try {
      const pinBlue: MapPinObject = {
        ...PIN_AMS,
        id: mapObjectId('0190a000-0000-7000-8000-000000001931'),
        color: 'blue',
      }
      const { container } = render(MapBlock, {
        sectionId: 'map-theme-fg',
        objects: [pinBlue],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

      const btn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinBlue.id}"]`,
        ),
        'blue pin button',
      )
      const shapeBefore = btn.querySelector('.map-pin-shape')
      expect(btn.style.getPropertyValue('--map-pin-fg')).toBe('#ffffff')

      meta.content = 'dark'
      window.dispatchEvent(new Event('planrs:theme-change'))
      await waitFor(() => {
        expect(btn.style.getPropertyValue('--map-pin-fg')).toBe('#000000')
      })
      expect(btn.querySelector('.map-pin-shape')).toBe(shapeBefore)
    } finally {
      meta.remove()
    }
  })

  it('debounces viewport persistence during wheel zoom and flushes cleanly on unmount', async () => {
    localStorage.clear()
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    try {
      const { container, unmount } = render(MapBlock, {
        sectionId: 'map-wheel-debounce',
        objects: [PIN_AMS, PIN_RTM, LINK_TRAIN],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')
      const viewport = must(
        container.querySelector<HTMLElement>('.map-card-viewport'),
        'map viewport',
      )
      setItemSpy.mockClear()

      for (let i = 0; i < 3; i += 1) {
        await fireEvent.wheel(viewport, {
          deltaY: -120,
          ctrlKey: true,
          clientX: 200,
          clientY: 200,
        })
      }

      expect(map.easeTo).toHaveBeenCalledTimes(3)
      expect(setItemSpy).not.toHaveBeenCalled()

      unmount()
      expect(setItemSpy).toHaveBeenCalledTimes(1)
    } finally {
      setItemSpy.mockRestore()
      localStorage.clear()
    }
  })

  it('clusters dense pins with click-to-zoom, excludes selected pins, hides intra-cluster links, and aggregates parallel cluster links', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const clusterPins: MapPinObject[] = [0, 1, 2, 3, 4].map((i) => ({
        id: mapObjectId(`0190a000-0000-7000-8000-00000000310${i}`),
        kind: 'pin',
        coordinates: { lat: 52.37 + i * 0.05, lng: 4.89 + i * 0.05 },
        coordinatesStatus: 'resolved',
        name: `Hub Pin ${i}`,
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }))
      const distantPin: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003199'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 14.89 },
        coordinatesStatus: 'resolved',
        name: 'Berlin Hub',
        icon: 'star',
        color: 'green',
        links: {},
        locked: [],
      }
      const p0 = must(clusterPins[0], 'p0')
      const p1 = must(clusterPins[1], 'p1')
      const intraLink: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003201'),
        kind: 'link',
        start: p0.id,
        end: p1.id,
        name: 'Internal Shuttle',
        color: 'red',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const outLink1: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003202'),
        kind: 'link',
        start: p0.id,
        end: distantPin.id,
        name: 'Corridor A',
        color: 'indigo',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const outLink2: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003203'),
        kind: 'link',
        start: p1.id,
        end: distantPin.id,
        name: 'Corridor B',
        color: 'teal',
        stroke_style: 'dashed',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const objects: MapObject[] = [
        ...clusterPins,
        distantPin,
        intraLink,
        outLink1,
        outLink2,
      ]
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-lod-cluster',
          objects,
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      await waitFor(() => {
        const clusterBtn = container.querySelector<HTMLButtonElement>(
          '.map-cluster-marker',
        )
        expect(clusterBtn).not.toBeNull()
        expect(clusterBtn?.textContent).toBe('5')
        expect(clusterBtn?.getAttribute('aria-label')).toBe('Cluster of 5 pins')
        expect(
          container.querySelector(`[data-map-pin-id="${p0.id}"]`),
        ).toBeNull()
        expect(
          container.querySelector(`[data-map-pin-id="${distantPin.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-link-id="${intraLink.id}"]`),
        ).toBeNull()
        const agg = container.querySelector(
          '.map-link-group.is-aggregated[data-aggregate-count="2"]',
        )
        expect(agg).not.toBeNull()
      })

      map.fitBounds.mockClear()
      const clusterBtn = must(
        container.querySelector<HTMLButtonElement>('.map-cluster-marker'),
        'cluster button',
      )
      await fireEvent.click(clusterBtn)
      expect(map.fitBounds).toHaveBeenCalled()

      await rerender({
        sectionId: 'map-lod-cluster',
        objects,
        canWrite: true,
        networkOnline: true,
        selectRequest: { ids: [p0.id], key: 1, fit: false },
      })

      await waitFor(() => {
        const selectedPinEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${p0.id}"]`,
        )
        expect(selectedPinEl).not.toBeNull()
        expect(selectedPinEl?.dataset.lod).toBe('full')
        expect(selectedPinEl?.querySelector('.map-pin-shape')).not.toBeNull()
        const updatedCluster = container.querySelector<HTMLButtonElement>(
          '.map-cluster-marker',
        )
        expect(updatedCluster?.textContent).toBe('4')
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('renders close pairs as lightweight dot markers and promotes in place on hover and click', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const pinA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003301'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 4.89 },
        coordinatesStatus: 'resolved',
        name: 'Close Alpha',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinB: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003302'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 5.79 },
        coordinatesStatus: 'resolved',
        name: 'Close Beta',
        icon: 'star',
        color: 'red',
        links: {},
        locked: [],
      }
      const { container } = render(MapBlock, {
        props: {
          sectionId: 'map-lod-dots',
          objects: [pinA, pinB],
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

      await waitFor(() => {
        const aEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinA.id}"]`,
        )
        const bEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinB.id}"]`,
        )
        expect(aEl?.dataset.lod).toBe('dot')
        expect(bEl?.dataset.lod).toBe('dot')
        expect(container.querySelectorAll('.map-pin-shape')).toHaveLength(0)
        expect(container.querySelectorAll('.map-pin-label')).toHaveLength(0)
      })

      const aBtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinA.id}"]`,
        ),
        'pin A button',
      )
      await fireEvent.pointerEnter(aBtn)
      await waitFor(() => {
        expect(aBtn.dataset.lod).toBe('full')
        expect(aBtn.querySelector('.map-pin-shape')).not.toBeNull()
        expect(aBtn.querySelector('.map-pin-label')?.textContent).toBe(
          'Close Alpha',
        )
      })

      await fireEvent.pointerLeave(aBtn)
      await waitFor(() => {
        expect(aBtn.dataset.lod).toBe('dot')
        expect(aBtn.querySelector('.map-pin-shape')).toBeNull()
      })

      await fireEvent.click(aBtn)
      await waitFor(() => {
        expect(aBtn.dataset.lod).toBe('full')
        expect(aBtn.classList.contains('selected')).toBe(true)
        expect(aBtn.querySelector('.map-pin-shape')).not.toBeNull()
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('auto-hides overlapping pin labels with selection priority and preserves pin SVGs on pinLabels toggle', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const pinLeft: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003401'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'Central Station Alpha',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinMid: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003402'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 2.2 },
        coordinatesStatus: 'resolved',
        name: 'Central Station Beta',
        icon: 'star',
        color: 'red',
        links: {},
        locked: [],
      }
      const pinRight: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003403'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 14 },
        coordinatesStatus: 'resolved',
        name: 'Far East Terminal',
        icon: 'flag',
        color: 'green',
        links: {},
        locked: [],
      }
      const objects: MapObject[] = [pinLeft, pinMid, pinRight]
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-lod-labels',
          objects,
          canWrite: true,
          networkOnline: true,
          display: { ...DEFAULT_MAP_DISPLAY, pinLabels: true },
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

      await waitFor(() => {
        const leftEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinLeft.id}"]`,
        )
        const midEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinMid.id}"]`,
        )
        const rightEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinRight.id}"]`,
        )
        expect(leftEl?.dataset.lod).toBe('full')
        expect(midEl?.dataset.lod).toBe('full')
        expect(rightEl?.dataset.lod).toBe('full')
        expect(leftEl?.querySelector('.map-pin-label')).not.toBeNull()
        expect(midEl?.querySelector('.map-pin-label')).toBeNull()
        expect(rightEl?.querySelector('.map-pin-label')).not.toBeNull()
      })

      const midBtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinMid.id}"]`,
        ),
        'mid pin button',
      )
      const leftBtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinLeft.id}"]`,
        ),
        'left pin button',
      )
      const midShape = must(midBtn.querySelector('.map-pin-shape'), 'mid shape')

      await fireEvent.click(midBtn)
      await waitFor(() => {
        expect(midBtn.querySelector('.map-pin-label')?.textContent).toBe(
          'Central Station Beta',
        )
        expect(leftBtn.querySelector('.map-pin-label')).toBeNull()
      })

      await rerender({
        sectionId: 'map-lod-labels',
        objects,
        canWrite: true,
        networkOnline: true,
        display: { ...DEFAULT_MAP_DISPLAY, pinLabels: false },
      })
      await waitFor(() => {
        expect(container.querySelectorAll('.map-pin-label')).toHaveLength(0)
        expect(midBtn.querySelector('.map-pin-shape')).toBe(midShape)
      })

      await rerender({
        sectionId: 'map-lod-labels',
        objects,
        canWrite: true,
        networkOnline: true,
        display: { ...DEFAULT_MAP_DISPLAY, pinLabels: true },
      })
      await waitFor(() => {
        expect(midBtn.querySelector('.map-pin-label')?.textContent).toBe(
          'Central Station Beta',
        )
        expect(leftBtn.querySelector('.map-pin-label')).toBeNull()
        expect(midBtn.querySelector('.map-pin-shape')).toBe(midShape)
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('promotes dot pins on focus, demotes prior hover-promoted pins on direct A-to-B pointerenter, and keeps cluster links synced on blur', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const pinA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003501'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'Dot A',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinB: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003502'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 0.7 },
        coordinatesStatus: 'resolved',
        name: 'Dot B',
        icon: 'star',
        color: 'red',
        links: {},
        locked: [],
      }
      const pinC: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003503'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 0.35 },
        coordinatesStatus: 'resolved',
        name: 'Dot C',
        icon: 'flag',
        color: 'teal',
        links: {},
        locked: [],
      }
      const pinFar: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003504'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 14 },
        coordinatesStatus: 'resolved',
        name: 'Far Full Pin',
        icon: 'home',
        color: 'green',
        links: {},
        locked: [],
      }
      const edgeToFar: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003511'),
        kind: 'link',
        start: pinA.id,
        end: pinFar.id,
        name: 'Cluster Corridor',
        color: 'indigo',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-lod-focus-hover',
          objects: [pinA, pinB, pinFar],
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

      await waitFor(() => {
        const aEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinA.id}"]`,
        )
        const farEl = container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinFar.id}"]`,
        )
        expect(aEl?.dataset.lod).toBe('dot')
        expect(farEl?.dataset.lod).toBe('full')
      })

      const aBtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinA.id}"]`,
        ),
        'pin A button',
      )
      const farBtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinFar.id}"]`,
        ),
        'far pin button',
      )

      await fireEvent.focus(aBtn)
      await waitFor(() => {
        expect(aBtn.dataset.lod).toBe('full')
        expect(aBtn.querySelector('.map-pin-shape')).not.toBeNull()
      })
      await fireEvent.blur(aBtn)
      await waitFor(() => {
        expect(aBtn.dataset.lod).toBe('dot')
        expect(aBtn.querySelector('.map-pin-shape')).toBeNull()
      })

      await fireEvent.pointerEnter(aBtn)
      await waitFor(() => expect(aBtn.dataset.lod).toBe('full'))
      await fireEvent.pointerEnter(farBtn)
      await waitFor(() => {
        expect(aBtn.dataset.lod).toBe('dot')
        expect(farBtn.classList.contains('is-hovered')).toBe(true)
      })
      await fireEvent.pointerLeave(farBtn)

      await fireEvent.focus(aBtn)
      await waitFor(() => expect(aBtn.dataset.lod).toBe('full'))

      await rerender({
        sectionId: 'map-lod-focus-hover',
        objects: [pinA, pinB, pinC, pinFar, edgeToFar],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => {
        expect(container.querySelector('.map-cluster-marker')).toBeNull()
        expect(
          container.querySelector(`[data-map-link-id="${edgeToFar.id}"]`),
        ).not.toBeNull()
      })

      await fireEvent.blur(aBtn)
      await waitFor(() => {
        const clusterBtn = container.querySelector<HTMLButtonElement>(
          '.map-cluster-marker',
        )
        expect(clusterBtn?.textContent).toBe('3')
        expect(
          container.querySelector(`[data-map-link-id="${edgeToFar.id}"]`),
        ).not.toBeNull()
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('zooms into coincident clusters with easeTo and uses min-zoom-in fallback when cameraForBounds barely zooms', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const coincidentPins: MapPinObject[] = [0, 1, 2].map((i) => ({
        id: mapObjectId(`0190a000-0000-7000-8000-00000000360${i}`),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 4.89 },
        coordinatesStatus: 'resolved',
        name: `Same Spot ${i}`,
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }))
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-lod-coincident-zoom',
          objects: coincidentPins,
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')

      const clusterBtn = await waitFor(() =>
        must(
          container.querySelector<HTMLButtonElement>('.map-cluster-marker'),
          'coincident cluster',
        ),
      )
      map.easeTo.mockClear()
      map.fitBounds.mockClear()
      await fireEvent.click(clusterBtn)
      expect(map.fitBounds).not.toHaveBeenCalled()
      expect(map.easeTo).toHaveBeenCalledWith(
        expect.objectContaining({
          zoom: expect.any(Number),
        }),
      )
      const easeArg = map.easeTo.mock.calls[0]?.[0] as { zoom?: number }
      expect(easeArg.zoom).toBeGreaterThanOrEqual(13)

      const spreadPins: MapPinObject[] = [0, 1, 2].map((i) => ({
        id: mapObjectId(`0190a000-0000-7000-8000-00000000361${i}`),
        kind: 'pin',
        coordinates: { lat: 52.37 + i * 0.1, lng: 4.89 + i * 0.1 },
        coordinatesStatus: 'resolved',
        name: `Spread ${i}`,
        icon: 'pin',
        color: 'red',
        links: {},
        locked: [],
      }))
      await rerender({
        sectionId: 'map-lod-coincident-zoom',
        objects: spreadPins,
        canWrite: true,
        networkOnline: true,
      })
      const spreadCluster = await waitFor(() =>
        must(
          container.querySelector<HTMLButtonElement>('.map-cluster-marker'),
          'spread cluster',
        ),
      )
      map.zoom = 8
      ;(
        map as unknown as {
          cameraForBounds?: ReturnType<typeof vi.fn>
        }
      ).cameraForBounds = vi.fn(() => ({ zoom: 8.2 }))
      map.easeTo.mockClear()
      map.fitBounds.mockClear()
      await fireEvent.click(spreadCluster)
      expect(map.fitBounds).not.toHaveBeenCalled()
      expect(map.easeTo).toHaveBeenCalledWith(
        expect.objectContaining({ zoom: 10 }),
      )
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('culls colliding and short link labels, reveals on hover/focus/select without recreating siblings, and responds to pinLabels toggle', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(500)
    try {
      const pinWest: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003701'),
        kind: 'pin',
        coordinates: { lat: 52, lng: -5 },
        coordinatesStatus: 'resolved',
        name: 'West',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinEast: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003702'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 15 },
        coordinatesStatus: 'resolved',
        name: 'East',
        icon: 'pin',
        color: 'green',
        links: {},
        locked: [],
      }
      const pinShortA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003703'),
        kind: 'pin',
        coordinates: { lat: 47, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'Short A',
        icon: 'pin',
        color: 'red',
        links: {},
        locked: [],
      }
      const pinShortB: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003704'),
        kind: 'pin',
        coordinates: { lat: 47, lng: 2 },
        coordinatesStatus: 'resolved',
        name: 'Short B',
        icon: 'pin',
        color: 'orange',
        links: {},
        locked: [],
      }
      const pinMidBlocker: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003705'),
        kind: 'pin',
        coordinates: { lat: 52.8, lng: 5 },
        coordinatesStatus: 'resolved',
        name: 'Center Label Blocker',
        icon: 'star',
        color: 'purple',
        links: {},
        locked: [],
      }
      const pinSouthWest: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003706'),
        kind: 'pin',
        coordinates: { lat: 43, lng: -4 },
        coordinatesStatus: 'resolved',
        name: 'SW',
        icon: 'pin',
        color: 'teal',
        links: {},
        locked: [],
      }
      const pinSouthEast: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003707'),
        kind: 'pin',
        coordinates: { lat: 43, lng: 14 },
        coordinatesStatus: 'resolved',
        name: 'SE',
        icon: 'pin',
        color: 'indigo',
        links: {},
        locked: [],
      }
      const linkBlockedByPinLabel: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003711'),
        kind: 'link',
        start: pinWest.id,
        end: pinEast.id,
        name: 'AMS-BER',
        color: 'blue',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const linkShort: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003712'),
        kind: 'link',
        start: pinShortA.id,
        end: pinShortB.id,
        name: 'SAO-RIO',
        color: 'red',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const linkClear: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003713'),
        kind: 'link',
        start: pinSouthWest.id,
        end: pinSouthEast.id,
        name: 'NYC-LON',
        color: 'teal',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const objects: MapObject[] = [
        pinWest,
        pinEast,
        pinShortA,
        pinShortB,
        pinMidBlocker,
        pinSouthWest,
        pinSouthEast,
        linkBlockedByPinLabel,
        linkShort,
        linkClear,
      ]
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-link-label-cull',
          objects,
          display: { ...DEFAULT_MAP_DISPLAY, pinLabels: true },
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')
      map.center = { lat: 48, lng: 5 }
      map.emit('moveend')

      await waitFor(() => {
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkClear.id}"]`,
          ),
        ).not.toBeNull()
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkShort.id}"]`,
          ),
        ).toBeNull()
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkBlockedByPinLabel.id}"]`,
          ),
        ).toBeNull()
      })

      const clearLabelBefore = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-link-label-id="${linkClear.id}"]`,
        ),
        'clear link label',
      )
      const shortLinkGroup = must(
        container.querySelector<SVGGElement>(
          `[data-map-link-id="${linkShort.id}"]`,
        ),
        'short link group',
      )

      await fireEvent.pointerEnter(shortLinkGroup)
      await waitFor(() => {
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkShort.id}"]`,
          ),
        ).not.toBeNull()
      })
      expect(
        container.querySelector(`[data-map-link-label-id="${linkClear.id}"]`),
      ).toBe(clearLabelBefore)

      await fireEvent.pointerLeave(shortLinkGroup)
      await waitFor(() => {
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkShort.id}"]`,
          ),
        ).toBeNull()
      })

      await fireEvent.focus(shortLinkGroup)
      await waitFor(() => {
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkShort.id}"]`,
          ),
        ).not.toBeNull()
      })
      await fireEvent.blur(shortLinkGroup)
      await waitFor(() => {
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkShort.id}"]`,
          ),
        ).toBeNull()
      })

      await rerender({
        sectionId: 'map-link-label-cull',
        objects,
        display: { ...DEFAULT_MAP_DISPLAY, pinLabels: false },
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => {
        expect(
          container.querySelector(
            `[data-map-link-label-id="${linkBlockedByPinLabel.id}"]`,
          ),
        ).not.toBeNull()
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('coalesces pan LOD updates with GPU-composited link translation and settles cleanly on moveend', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    let fakeNow = 1000
    const nowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => fakeNow)
    try {
      const pinA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003801'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'Alpha',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinB: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003802'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 10 },
        coordinatesStatus: 'resolved',
        name: 'Beta',
        icon: 'star',
        color: 'green',
        links: {},
        locked: [],
      }
      const linkAB: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003811'),
        kind: 'link',
        start: pinA.id,
        end: pinB.id,
        name: 'Alpha-Beta',
        color: 'indigo',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const { container } = render(MapBlock, {
        props: {
          sectionId: 'map-pan-coalesce',
          objects: [pinA, pinB, linkAB],
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')
      map.center = { lat: 52, lng: 5 }
      map.emit('moveend')

      const linkLine = await waitFor(() =>
        must(
          container.querySelector<SVGLineElement>(
            `[data-map-link-id="${linkAB.id}"] .map-link-stroke`,
          ),
          'link stroke',
        ),
      )
      const linkPan = must(
        container.querySelector<HTMLDivElement>('.map-link-pan'),
        'link pan wrapper',
      )
      const labelPan = must(
        container.querySelector<HTMLDivElement>('.map-link-labels-pan'),
        'label pan wrapper',
      )
      const initialX1 = linkLine.getAttribute('x1')

      map.emit('movestart')
      map.project.mockClear()
      for (let step = 1; step <= 5; step += 1) {
        fakeNow += 16
        map.center = { lat: 52, lng: 5 + step * 0.4 }
        map.emit('move')
        await tick()
      }

      expect(linkPan.classList.contains('is-interacting')).toBe(true)
      expect(linkPan.style.transform).toMatch(/translate3d\(-40px, 0px, 0(px)?\)/)
      expect(labelPan.style.transform).toMatch(
        /translate3d\(-40px, 0px, 0(px)?\)/,
      )
      expect(linkLine.getAttribute('x1')).toBe(initialX1)
      expect(map.project.mock.calls.length).toBeLessThanOrEqual(8)

      fakeNow += 16
      map.center = { lat: 52, lng: 9 }
      map.emit('move')
      await tick()
      expect(linkPan.style.transform).toBe('')
      expect(linkLine.getAttribute('x1')).not.toBe(initialX1)

      map.emit('moveend')
      await tick()
      expect(linkPan.classList.contains('is-interacting')).toBe(false)
      expect(linkPan.style.transform).toBe('')
      expect(labelPan.style.transform).toBe('')
    } finally {
      nowSpy.mockRestore()
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('uses lowered single-threshold dot LOD without hysteresis so 26px spacing stays full and restores symmetrically', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const pinA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003901'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'Pin A',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinB26: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000003902'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 1.3 },
        coordinatesStatus: 'resolved',
        name: 'Pin B',
        icon: 'star',
        color: 'red',
        links: {},
        locked: [],
      }
      const pinB18: MapPinObject = {
        ...pinB26,
        coordinates: { lat: 52, lng: 0.9 },
      }
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-lod-no-hysteresis',
          objects: [pinA, pinB26],
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

      await waitFor(() => {
        expect(
          container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${pinA.id}"]`,
          )?.dataset.lod,
        ).toBe('full')
        expect(
          container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${pinB26.id}"]`,
          )?.dataset.lod,
        ).toBe('full')
      })

      await rerender({
        sectionId: 'map-lod-no-hysteresis',
        objects: [pinA, pinB18],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => {
        expect(
          container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${pinA.id}"]`,
          )?.dataset.lod,
        ).toBe('dot')
      })

      await rerender({
        sectionId: 'map-lod-no-hysteresis',
        objects: [pinA, pinB26],
        canWrite: true,
        networkOnline: true,
      })
      await waitFor(() => {
        expect(
          container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${pinA.id}"]`,
          )?.dataset.lod,
        ).toBe('full')
        expect(
          container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${pinB26.id}"]`,
          )?.dataset.lod,
        ).toBe('full')
      })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('bypasses linkPanOffset on tilted pitch, 3D terrain, and active link-start while allowing flat rotated bearing', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    let fakeNow = 1000
    const nowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => fakeNow)
    try {
      const pinA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004001'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'Pin A',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinB: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004002'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 10 },
        coordinatesStatus: 'resolved',
        name: 'Pin B',
        icon: 'star',
        color: 'green',
        links: {},
        locked: [],
      }
      const linkAB: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004011'),
        kind: 'link',
        start: pinA.id,
        end: pinB.id,
        name: 'Corridor',
        color: 'indigo',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const { container, rerender } = render(MapBlock, {
        props: {
          sectionId: 'map-pan-3d-guards',
          objects: [pinA, pinB, linkAB],
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')
      map.center = { lat: 52, lng: 5 }
      map.bearing = 30
      map.pitch = 0
      map.emit('moveend')

      const linkLine = await waitFor(() =>
        must(
          container.querySelector<SVGLineElement>(
            `[data-map-link-id="${linkAB.id}"] .map-link-stroke`,
          ),
          'link stroke',
        ),
      )
      const linkPan = must(
        container.querySelector<HTMLDivElement>('.map-link-pan'),
        'link pan wrapper',
      )

      const x1Rotated = linkLine.getAttribute('x1')
      map.emit('dragstart')
      fakeNow += 16
      map.center = { lat: 52, lng: 6 }
      map.emit('move')
      await tick()
      expect(linkPan.style.transform).toMatch(/translate3d\(-20px, 0px, 0(px)?\)/)
      expect(linkLine.getAttribute('x1')).toBe(x1Rotated)
      map.emit('moveend')
      await tick()

      map.pitch = 45
      map.emit('moveend')
      await tick()
      const x1Pitched = linkLine.getAttribute('x1')
      map.emit('dragstart')
      fakeNow += 16
      map.center = { lat: 52, lng: 7 }
      map.emit('move')
      await tick()
      expect(linkPan.style.transform).toBe('')
      expect(linkLine.getAttribute('x1')).not.toBe(x1Pitched)
      map.emit('moveend')
      await tick()

      map.pitch = 0
      await rerender({
        sectionId: 'map-pan-3d-guards',
        objects: [pinA, pinB, linkAB],
        display: { ...DEFAULT_MAP_DISPLAY, terrain: true },
        canWrite: true,
        networkOnline: true,
      })
      map.emit('moveend')
      await tick()
      const x1Terrain = linkLine.getAttribute('x1')
      map.emit('dragstart')
      fakeNow += 16
      map.center = { lat: 52, lng: 8 }
      map.emit('move')
      await tick()
      expect(linkPan.style.transform).toBe('')
      expect(linkLine.getAttribute('x1')).not.toBe(x1Terrain)
      map.emit('moveend')
      await tick()

      await rerender({
        sectionId: 'map-pan-3d-guards',
        objects: [pinA, pinB, linkAB],
        display: { ...DEFAULT_MAP_DISPLAY, terrain: false },
        canWrite: true,
        networkOnline: true,
      })
      map.emit('moveend')
      await tick()

      const linkToolBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="link"]'),
        'link tool button',
      )
      await fireEvent.click(linkToolBtn)
      const pinABtn = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${pinA.id}"]`,
        ),
        'pin A button',
      )
      await fireEvent.click(pinABtn)
      await tick()
      const x1LinkStart = linkLine.getAttribute('x1')
      map.emit('movestart')
      fakeNow += 16
      map.center = { lat: 52, lng: 9 }
      map.emit('move')
      await tick()
      expect(linkPan.style.transform).toBe('')
      expect(linkLine.getAttribute('x1')).not.toBe(x1LinkStart)
      map.emit('moveend')
    } finally {
      nowSpy.mockRestore()
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('rebases all projected links when dragging a pin during non-zero linkPanOffset and mounts entering links on single-frame >= 64px pan jump', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(640)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    let fakeNow = 1000
    const nowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => fakeNow)
    try {
      const pinA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004101'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'A',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinB: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004102'),
        kind: 'pin',
        coordinates: { lat: 52, lng: 8 },
        coordinatesStatus: 'resolved',
        name: 'B',
        icon: 'star',
        color: 'green',
        links: {},
        locked: [],
      }
      const pinC: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004103'),
        kind: 'pin',
        coordinates: { lat: 48, lng: 0 },
        coordinatesStatus: 'resolved',
        name: 'C',
        icon: 'pin',
        color: 'red',
        links: {},
        locked: [],
      }
      const pinD: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004104'),
        kind: 'pin',
        coordinates: { lat: 48, lng: 8 },
        coordinatesStatus: 'resolved',
        name: 'D',
        icon: 'flag',
        color: 'orange',
        links: {},
        locked: [],
      }
      const pinFarWest: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004105'),
        kind: 'pin',
        coordinates: { lat: 50, lng: 35 },
        coordinatesStatus: 'resolved',
        name: 'Far A',
        icon: 'pin',
        color: 'teal',
        links: {},
        locked: [],
      }
      const pinFarEast: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004106'),
        kind: 'pin',
        coordinates: { lat: 50, lng: 42 },
        coordinatesStatus: 'resolved',
        name: 'Far B',
        icon: 'pin',
        color: 'purple',
        links: {},
        locked: [],
      }
      const linkAB: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004111'),
        kind: 'link',
        start: pinA.id,
        end: pinB.id,
        name: 'AB',
        color: 'blue',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const linkCD: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004112'),
        kind: 'link',
        start: pinC.id,
        end: pinD.id,
        name: 'CD',
        color: 'red',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const linkFar: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000004113'),
        kind: 'link',
        start: pinFarWest.id,
        end: pinFarEast.id,
        name: 'Far Corridor',
        color: 'teal',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const { container } = render(MapBlock, {
        props: {
          sectionId: 'map-pan-drag-and-jump',
          objects: [
            pinA,
            pinB,
            pinC,
            pinD,
            pinFarWest,
            pinFarEast,
            linkAB,
            linkCD,
            linkFar,
          ],
          canWrite: true,
          networkOnline: true,
        },
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = must(mapMocks.maps[0], 'map')
      map.center = { lat: 50, lng: 4 }
      map.emit('moveend')

      const linkPan = must(
        container.querySelector<HTMLDivElement>('.map-link-pan'),
        'link pan wrapper',
      )
      const cdLine = await waitFor(() =>
        must(
          container.querySelector<SVGLineElement>(
            `[data-map-link-id="${linkCD.id}"] .map-link-stroke`,
          ),
          'CD stroke',
        ),
      )
      expect(
        container.querySelector(`[data-map-link-id="${linkFar.id}"]`),
      ).toBeNull()

      const cdX1Before = Number(cdLine.getAttribute('x1'))
      map.emit('movestart')
      fakeNow += 16
      map.center = { lat: 50, lng: 5.5 }
      map.emit('move')
      await tick()
      expect(linkPan.style.transform).toMatch(/translate3d\(-30px, 0px, 0(px)?\)/)
      expect(Number(cdLine.getAttribute('x1'))).toBeCloseTo(cdX1Before, 1)

      const pinAMarker = must(
        mapMocks.markers.findLast((m) => m.el.dataset.mapPinId === pinA.id),
        'pin A marker',
      )
      pinAMarker.emit('dragstart')
      pinAMarker.lat = 52.5
      pinAMarker.lng = 0.5
      pinAMarker.emit('drag')
      await tick()

      expect(linkPan.style.transform).toBe('')
      expect(Number(cdLine.getAttribute('x1'))).toBeCloseTo(cdX1Before - 30, 1)

      pinAMarker.emit('dragend')
      map.emit('moveend')
      await tick()

      map.center = { lat: 50, lng: 8 }
      map.emit('moveend')
      await tick()
      expect(linkPan.style.transform).toBe('')
      expect(
        container.querySelector(`[data-map-link-id="${linkFar.id}"]`),
      ).toBeNull()

      map.emit('dragstart')
      fakeNow += 16
      map.center = { lat: 50, lng: 14 }
      map.emit('move')
      await tick()

      expect(linkPan.style.transform).toBe('')
      expect(
        container.querySelector(`[data-map-link-id="${linkFar.id}"]`),
      ).not.toBeNull()
      map.emit('moveend')
    } finally {
      nowSpy.mockRestore()
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })
})
