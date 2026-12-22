import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { packClipboardHtml } from '@/lib/editor/clipboardCommands'
import {
  CANVAS_CLIPBOARD_MIME,
  MAP_CLIPBOARD_MIME,
  PAGE_CLIPBOARD_MIME,
  serializeCanvasObjectsClipboard,
  serializeMapObjectsClipboard,
  serializePageClipboard,
} from '@/lib/editor/pageClipboard'
import {
  CANVAS_DEFAULTS,
  type CanvasObject,
  type CanvasObjectInit,
} from '@/lib/models/canvas/canvas'
import {
  canvasObjectId,
  documentId,
  mapObjectId,
  userId,
} from '@/lib/models/ids'
import {
  DEFAULT_MAP_DISPLAY,
  lngLatToMercator,
  type MapObject,
  type MapPinObject,
} from '@/lib/models/map/map'
import { jsonStorageKey } from '@/lib/storage/jsonCache'
import CanvasBlock, {
  type CanvasMapConfig,
} from '@/lib/components/canvas/CanvasBlock.svelte'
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
  getSource: ReturnType<typeof vi.fn>
  addSource: ReturnType<typeof vi.fn>
  removeSource: ReturnType<typeof vi.fn>
  getLayer: ReturnType<typeof vi.fn>
  addLayer: ReturnType<typeof vi.fn>
  removeLayer: ReturnType<typeof vi.fn>
  setLayoutProperty: ReturnType<typeof vi.fn>
  easeTo: ReturnType<typeof vi.fn>
  jumpTo: ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>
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
  getBounds: ReturnType<typeof vi.fn>
  addControl: ReturnType<typeof vi.fn>
  removeControl: ReturnType<typeof vi.fn>
  emit: (event: string, payload?: unknown) => void
}

const mapMocks = vi.hoisted(() => ({
  maps: [] as MockMapInstance[],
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
    getBounds = vi.fn(() => ({
      getWest: () => this.center.lng - 1,
      getSouth: () => this.center.lat - 1,
      getEast: () => this.center.lng + 1,
      getNorth: () => this.center.lat + 1,
    }))
    project = vi.fn(([lng, lat]: [number, number]) => ({
      x: 320 + (lng - this.center.lng) * 40,
      y: 210 - (lat - this.center.lat) * 40,
    }))
    unproject = vi.fn(([x, y]: [number, number]) => ({
      lat: this.center.lat - (y - 210) * 0.025,
      lng: this.center.lng + (x - 320) * 0.025,
    }))
    panBy = vi.fn(([dx, dy]: [number, number]) => {
      this.center = {
        lat: this.center.lat - dy * 0.01,
        lng: this.center.lng + dx * 0.01,
      }
      this.emit('move')
      return this
    })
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
    fitBounds = vi.fn((bounds: [[number, number], [number, number]]) => {
      this.center = {
        lat: (bounds[0][1] + bounds[1][1]) / 2,
        lng: (bounds[0][0] + bounds[1][0]) / 2,
      }
      this.zoom = 12
      this.emit('move')
      return this
    })
    isStyleLoaded = vi.fn(() => true)
    hasImage = vi.fn(() => true)
    addImage = vi.fn()

    constructor(options: Record<string, unknown>) {
      if (mapMocks.throwOnConstruct) {
        throw new Error('WebGL unavailable')
      }
      this.options = options
      this.container = options.container as HTMLElement
      const [lng, lat] = (options.center as [number, number]) ?? [0, 20]
      this.center = { lat, lng }
      this.zoom = (options.zoom as number) ?? 12
      this.bearing = (options.bearing as number) ?? 0
      this.pitch = (options.pitch as number) ?? 0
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

  const maplibregl = {
    Map: MockMap,
    AttributionControl: MockAttributionControl,
    ScaleControl: MockScaleControl,
    setWorkerUrl: vi.fn(),
  }
  return { default: maplibregl, ...maplibregl }
})

function makePin(
  id: string,
  lat: number | null,
  lng: number | null,
  overrides: Partial<MapPinObject> = {},
): MapPinObject {
  return {
    id: mapObjectId(id),
    kind: 'pin',
    coordinates: lat !== null && lng !== null ? { lat, lng } : null,
    coordinatesStatus: lat !== null && lng !== null ? 'resolved' : 'invalid',
    name: overrides.name ?? 'Pin',
    icon: overrides.icon ?? 'pin',
    color: overrides.color ?? 'blue',
    links: overrides.links ?? {},
    locked: overrides.locked ?? [],
  }
}

function makeCanvasShape(
  id: string,
  lat: number,
  lng: number,
  overrides: Partial<CanvasObject> = {},
): CanvasObject {
  const m = lngLatToMercator({ lat, lng })
  return {
    ...CANVAS_DEFAULTS,
    id: canvasObjectId(id),
    shape: 'rectangle',
    x: m.mx,
    y: m.my,
    width: 140,
    height: 80,
    ref_zoom: 12,
    text: 'Zone',
    links: {},
    locked: [],
    start: null,
    end: null,
    start_anchor: null,
    end_anchor: null,
    points: [],
    group: null,
    ...overrides,
  }
}

describe('MapBlock unified with CanvasBlock', () => {
  beforeEach(() => {
    mapMocks.maps.length = 0
    mapMocks.throwOnConstruct = false
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('mounts MapLibre non-interactively behind transparent canvas and renders full canvas+pin toolbar', async () => {
    const pinA = makePin('0190a000-0000-7000-8000-000000000001', 52.37, 4.89, {
      name: 'Amsterdam',
      icon: 'star',
      color: 'red',
    })
    const pinB = makePin('0190a000-0000-7000-8000-000000000002', 51.92, 4.48, {
      name: 'Rotterdam',
    })
    const { container } = render(MapBlock, {
      sectionId: 'map-sec-1',
      objects: [pinA, pinB],
      canWrite: true,
      networkOnline: true,
      oncreatepin: vi.fn(async () => null),
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = mapMocks.maps[0]!
    expect(map.options.interactive).toBe(false)
    expect(map.options.dragPan).toBe(false)
    expect(map.fitBounds).toHaveBeenCalled()

    expect(container.querySelector('.canvas-root[data-map="map-sec-1"]')).not.toBeNull()
    expect(container.querySelector('.canvas-surface[data-map-mode]')).not.toBeNull()
    expect(container.querySelector('.canvas-hint')).toBeNull()

    for (const tool of [
      'select',
      'hand',
      'pin',
      'rectangle',
      'diamond',
      'ellipse',
      'arrow',
      'text',
    ]) {
      expect(
        container.querySelector(`[data-canvas-tool="${tool}"]`),
        `toolbar button for ${tool}`,
      ).not.toBeNull()
    }

    await waitFor(() => {
      expect(
        container.querySelector(`[data-map-pin-id="${pinA.id}"]`),
      ).not.toBeNull()
      expect(
        container.querySelector(`[data-map-pin-id="${pinB.id}"]`),
      ).not.toBeNull()
    })
  })

  it('places pins, opens preset popup on 2nd press, and edits pin name/location/icon/color', async () => {
    const createdId = mapObjectId('0190a000-0000-7000-8000-000000000010')
    let objects: MapObject[] = []
    const oncreatepin = vi.fn(async (init) => {
      objects = [
        ...objects,
        makePin(createdId, init.coordinates.lat, init.coordinates.lng, {
          name: init.name ?? '',
          icon: init.icon ?? 'pin',
          color: init.color ?? 'blue',
        }),
      ]
      return createdId
    })
    const onchange = vi.fn()
    const { container, rerender } = render(MapBlock, {
      sectionId: 'map-sec-2',
      objects,
      canWrite: true,
      networkOnline: true,
      oncreatepin,
      onchange,
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

    const pinBtn = container.querySelector<HTMLButtonElement>(
      '[data-canvas-tool="pin"]',
    )!
    await fireEvent.click(pinBtn)
    expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.canvas-panel.tool-preset-panel')).toBeNull()

    await fireEvent.click(pinBtn)
    expect(
      container.querySelector('.canvas-panel.tool-preset-panel'),
    ).not.toBeNull()
    await fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-map-icon="coffee"]')!,
    )
    await fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-map-color="orange"]')!,
    )

    await fireEvent.click(pinBtn)
    expect(container.querySelector('.canvas-panel.tool-preset-panel')).toBeNull()

    const surface = container.querySelector<HTMLElement>('.canvas-surface')!
    await fireEvent.pointerDown(surface, {
      button: 0,
      clientX: 320,
      clientY: 210,
    })
    await waitFor(() => expect(oncreatepin).toHaveBeenCalledTimes(1))
    expect(oncreatepin.mock.calls[0]?.[0]).toMatchObject({
      icon: 'coffee',
      color: 'orange',
    })

    await rerender({ objects })
    await tick()
    await waitFor(() => {
      expect(
        container.querySelector<HTMLInputElement>('input[placeholder="Pin name"]'),
      ).not.toBeNull()
    })

    const nameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="Pin name"]',
    )!
    await waitFor(() => expect(document.activeElement).toBe(nameInput))
    await fireEvent.input(nameInput, { target: { value: 'Roastery' } })
    await fireEvent.blur(nameInput)
    expect(onchange).toHaveBeenCalledWith([
      { id: createdId, values: { name: 'Roastery' } },
    ])

    const locInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="52.3702, 4.8952 or map URL"]',
    )!
    await fireEvent.input(locInput, { target: { value: 'not valid coords' } })
    await fireEvent.keyDown(locInput, { key: 'Enter' })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Enter coordinates',
    )

    await fireEvent.input(locInput, { target: { value: '48.8566, 2.3522' } })
    await fireEvent.keyDown(locInput, { key: 'Enter' })
    expect(onchange).toHaveBeenCalledWith([
      {
        id: createdId,
        values: { coordinates: { lat: 48.8566, lng: 2.3522 } },
      },
    ])
  })

  it('draws shapes on map with Mercator coordinates and ref_zoom, and supports Layers popover for writers and readers', async () => {
    const oncreate = vi.fn(async () =>
      canvasObjectId('0190a000-0000-7000-8000-000000000099'),
    )
    const onDisplayChange = vi.fn()
    const mapConfig: CanvasMapConfig = {
      display: { ...DEFAULT_MAP_DISPLAY },
      networkOnline: true,
      onCreatePin: vi.fn(async () => null),
      onDisplayChange,
    }
    const { container } = render(CanvasBlock, {
      sectionId: 'map-sec-3',
      objects: [
        makeCanvasShape('0190a000-0000-7000-8000-000000000050', 52.37, 4.89),
      ],
      height: 420,
      canWrite: true,
      oncreate,
      onchange: vi.fn(),
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      map: mapConfig,
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))

    const rectBtn = container.querySelector<HTMLButtonElement>(
      '[data-canvas-tool="rectangle"]',
    )!
    await fireEvent.click(rectBtn)
    const surface = container.querySelector<HTMLElement>('.canvas-surface')!
    await fireEvent.pointerDown(surface, {
      button: 0,
      clientX: 200,
      clientY: 150,
    })
    await fireEvent.pointerMove(surface, {
      button: 0,
      clientX: 340,
      clientY: 230,
    })
    await fireEvent.pointerUp(surface, {
      button: 0,
      clientX: 340,
      clientY: 230,
    })

    await waitFor(() => expect(oncreate).toHaveBeenCalledTimes(1))
    const init = (oncreate.mock.calls as unknown as Array<[CanvasObjectInit]>)[0]?.[0]
    expect(init?.shape).toBe('rectangle')
    expect(init?.ref_zoom).toBeTypeOf('number')
    expect(init?.x).toBeGreaterThan(0)
    expect(init?.x).toBeLessThan(1)
    expect(init?.y).toBeGreaterThan(0)
    expect(init?.y).toBeLessThan(1)

    const layersBtn = container.querySelector<HTMLButtonElement>(
      '.map-card-layers-btn',
    )!
    await fireEvent.click(layersBtn)
    const satBtn = document.querySelector<HTMLButtonElement>(
      '[data-basemap="satellite"]',
    )!
    expect(satBtn).not.toBeNull()
    await fireEvent.click(satBtn)
    expect(onDisplayChange).toHaveBeenCalledWith({ basemap: 'satellite' })

    const globeBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.map-display-segment'),
    ).find((b) => b.textContent?.trim() === 'Globe')!
    await fireEvent.click(globeBtn)
    expect(onDisplayChange).toHaveBeenCalledWith({ projection: 'globe' })
  })

  it('supports Hand pan, wheel zoom (omitting around on globe), 3D tilt/rotate with compass reset, and ZoomControl/Fit', async () => {
    const { container } = render(MapBlock, {
      sectionId: 'map-sec-4',
      objects: [],
      display: { ...DEFAULT_MAP_DISPLAY, tilt3d: true, projection: 'globe' },
      canWrite: true,
      networkOnline: true,
      oncreatepin: vi.fn(async () => null),
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = mapMocks.maps[0]!
    const surface = container.querySelector<HTMLElement>('.canvas-surface')!

    const handBtn = container.querySelector<HTMLButtonElement>(
      '[data-canvas-tool="hand"]',
    )!
    await fireEvent.click(handBtn)
    await fireEvent.pointerDown(surface, {
      button: 0,
      clientX: 200,
      clientY: 200,
    })
    await fireEvent.pointerMove(surface, {
      button: 0,
      clientX: 250,
      clientY: 220,
    })
    await fireEvent.pointerUp(surface, {
      button: 0,
      clientX: 250,
      clientY: 220,
    })
    expect(map.panBy).toHaveBeenCalledWith([-50, -20], expect.anything())

    map.panBy.mockClear()
    surface.focus()
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(map.panBy).toHaveBeenCalledWith([40, 0], expect.anything())

    map.easeTo.mockClear()
    await fireEvent.wheel(surface, { deltaY: -120, ctrlKey: true })
    expect(map.easeTo).toHaveBeenCalled()
    expect(map.easeTo.mock.calls[0]?.[0]?.around).toBeUndefined()

    await waitFor(() => {
      expect(
        container.querySelector('.map-card-compass-btn'),
      ).not.toBeNull()
    })
    await fireEvent.click(
      container.querySelector<HTMLButtonElement>('.map-card-compass-btn')!,
    )
    expect(map.easeTo).toHaveBeenCalledWith(
      expect.objectContaining({ bearing: 0, pitch: 0 }),
    )

    const zoomIn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Zoom in"]',
    )!
    await fireEvent.click(zoomIn)
    expect(map.easeTo).toHaveBeenCalled()
  })

  it('renders unplaced linked pins pill, read-only mode, offline fallback, WebGL fallback, and clipboard copy/paste', async () => {
    const unplaced = makePin(
      '0190a000-0000-7000-8000-000000000021',
      null,
      null,
      {
        name: 'Missing HQ',
        links: {
          coordinates: {
            $ref: documentId('0190a000-0000-7000-8000-0000000000aa'),
            property: 'location',
          },
        },
        locked: ['coordinates'],
      },
    )
    const placed = makePin(
      '0190a000-0000-7000-8000-000000000022',
      52.37,
      4.89,
      { name: 'Office' },
    )
    const onPasteMapObjects = vi.fn(async () => [
      canvasObjectId('0190a000-0000-7000-8000-000000000077'),
    ])
    const { container, rerender } = render(CanvasBlock, {
      sectionId: 'map-sec-5',
      objects: [
        {
          ...CANVAS_DEFAULTS,
          id: unplaced.id as unknown as ReturnType<typeof canvasObjectId>,
          shape: 'pin',
          x: 0,
          y: 0,
          width: 38,
          height: 47,
          text: unplaced.name,
          links: {},
          locked: [],
          start: null,
          end: null,
          start_anchor: null,
          end_anchor: null,
          points: [],
          group: null,
          pin: {
            name: unplaced.name,
            coordinates: null,
            coordinatesStatus: 'invalid',
            icon: unplaced.icon,
            color: unplaced.color,
            links: unplaced.links,
            locked: unplaced.locked,
          },
        },
      ],
      height: 400,
      canWrite: true,
      people: [
        {
          clientId: 1,
          id: userId('0190a000-0000-7000-8000-0000000000bb'),
          name: 'Ada',
          color: '#1971c2',
        },
      ],
      oncreate: vi.fn(async () => null),
      onchange: vi.fn(),
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      map: {
        display: { ...DEFAULT_MAP_DISPLAY },
        networkOnline: true,
        onCreatePin: vi.fn(async () => null),
        onPasteMapObjects,
      },
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const pill = container.querySelector<HTMLButtonElement>('.map-unplaced-pill')!
    expect(pill).not.toBeNull()
    expect(pill.textContent).toContain('1 unplaced pin')
    await fireEvent.click(pill)
    const menuItem = document.querySelector<HTMLButtonElement>('.map-unplaced-item')!
    expect(menuItem.textContent).toContain('Missing HQ')
    await fireEvent.click(menuItem)
    await waitFor(() => {
      expect(
        container.querySelector<HTMLInputElement>('input[placeholder="Pin name"]'),
      ).not.toBeNull()
    })

    const mapPayload = serializeMapObjectsClipboard([
      {
        id: placed.id,
        fields: {
          kind: 'pin',
          name: 'Pasted Pin',
          coordinates: { lat: 52.37, lng: 4.89 },
        },
      },
    ])
    const surface = container.querySelector<HTMLElement>('.canvas-surface')!
    surface.focus()
    const mapPasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(mapPasteEvent, 'clipboardData', {
      value: {
        types: [MAP_CLIPBOARD_MIME],
        getData: (mime: string) =>
          mime === MAP_CLIPBOARD_MIME ? mapPayload : '',
        files: [],
        items: [],
      },
    })
    surface.dispatchEvent(mapPasteEvent)
    await waitFor(() => expect(onPasteMapObjects).toHaveBeenCalledTimes(1))

    const canvasPayload = serializeCanvasObjectsClipboard([
      {
        id: canvasObjectId('0190a000-0000-7000-8000-000000000088'),
        type: 'canvas_object',
        fields: { shape: 'rectangle', x: 10, y: 10, width: 120, height: 80 },
      },
    ])
    const canvasPasteEvent = new Event('paste', {
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(canvasPasteEvent, 'clipboardData', {
      value: {
        types: [CANVAS_CLIPBOARD_MIME],
        getData: (mime: string) =>
          mime === CANVAS_CLIPBOARD_MIME ? canvasPayload : '',
        files: [],
        items: [],
      },
    })
    surface.dispatchEvent(canvasPasteEvent)
    await waitFor(() => expect(onPasteMapObjects).toHaveBeenCalledTimes(2))

    await rerender({
      map: {
        display: { ...DEFAULT_MAP_DISPLAY },
        networkOnline: false,
        onCreatePin: vi.fn(async () => null),
        onPasteMapObjects,
      },
    })
    expect(container.querySelector('.map-card-offline-banner')?.textContent).toContain(
      'internet connection',
    )

    cleanup()
    mapMocks.throwOnConstruct = true
    const webglFail = render(MapBlock, {
      sectionId: 'map-sec-6',
      objects: [placed],
      canWrite: false,
      networkOnline: true,
    })
    await waitFor(() => {
      expect(
        webglFail.container.querySelector('.map-card-offline-banner')
          ?.textContent,
      ).toContain('WebGL')
    })
    expect(
      webglFail.container.querySelector('[data-canvas-tool="pin"]'),
    ).toBeNull()
  })

  it('clusters dense pins and zooms in on cluster click', async () => {
    const pins: MapPinObject[] = [
      makePin('0190a000-0000-7000-8000-000000000031', 52.37, 4.89, { name: 'A' }),
      makePin('0190a000-0000-7000-8000-000000000032', 52.37001, 4.89001, {
        name: 'B',
      }),
      makePin('0190a000-0000-7000-8000-000000000033', 52.37002, 4.89002, {
        name: 'C',
      }),
    ]
    const { container } = render(MapBlock, {
      sectionId: 'map-sec-7',
      objects: pins,
      canWrite: true,
      networkOnline: true,
    })

    await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
    const map = mapMocks.maps[0]!
    map.jumpTo({ center: [4.89, 52.37], zoom: 4 })
    await tick()

    await waitFor(() => {
      expect(container.querySelector('.map-cluster-marker')).not.toBeNull()
    })
    const clusterBtn = container.querySelector<HTMLButtonElement>(
      '.map-cluster-marker',
    )!
    expect(clusterBtn.textContent?.trim()).toBe('3')
    await fireEvent.click(clusterBtn)
    expect(map.fitBounds.mock.calls.length + map.easeTo.mock.calls.length).toBeGreaterThan(0)
  })

  it('remembers Hand vs Selection separately for maps and restores it on leave, Escape, and remount without affecting canvases', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Outside map block'
    document.body.append(outside)

    try {
      const placedId = mapObjectId('0190a000-0000-7000-8000-000000000099')
      const oncreatepin = vi.fn(async () => placedId)
      const mapView = render(MapBlock, {
        sectionId: 'map-pointer-pref',
        objects: [],
        canWrite: true,
        networkOnline: true,
        oncreatepin,
      })
      await waitFor(() => expect(mapMocks.maps).toHaveLength(1))
      const map = mapMocks.maps[0]!
      const mapRoot = mapView.container.querySelector<HTMLElement>('.canvas-root')!
      const mapSurface =
        mapView.container.querySelector<HTMLElement>('.canvas-surface')!
      const handBtn = mapView.container.querySelector<HTMLButtonElement>(
        '[data-canvas-tool="hand"]',
      )!
      const selectBtn = mapView.container.querySelector<HTMLButtonElement>(
        '[data-canvas-tool="select"]',
      )!
      const pinBtn = mapView.container.querySelector<HTMLButtonElement>(
        '[data-canvas-tool="pin"]',
      )!

      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')

      await fireEvent.click(handBtn)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(
        JSON.parse(
          localStorage.getItem(jsonStorageKey('mapPointerTool')) ?? 'null',
        ),
      ).toBe('hand')
      expect(localStorage.getItem(jsonStorageKey('canvasPointerTool'))).toBeNull()

      await fireEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
      expect(mapRoot.hasAttribute('data-canvas-entered')).toBe(false)

      map.panBy.mockClear()
      await fireEvent.pointerDown(mapSurface, {
        button: 0,
        clientX: 200,
        clientY: 200,
      })
      await fireEvent.pointerMove(mapSurface, {
        button: 0,
        clientX: 240,
        clientY: 230,
      })
      await fireEvent.pointerUp(mapSurface, {
        button: 0,
        clientX: 240,
        clientY: 230,
      })
      expect(oncreatepin).not.toHaveBeenCalled()
      expect(map.panBy).toHaveBeenCalledWith([-40, -30], expect.anything())

      await fireEvent.click(pinBtn)
      await fireEvent.focusOut(mapSurface, { relatedTarget: outside })
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')

      mapSurface.focus()
      await fireEvent.keyDown(mapSurface, { key: 'p' })
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.keyDown(mapSurface, { key: 'Escape' })
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(mapRoot.hasAttribute('data-canvas-entered')).toBe(true)
      await fireEvent.keyDown(mapSurface, { key: 'Escape' })
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(mapRoot.hasAttribute('data-canvas-entered')).toBe(false)

      await fireEvent.click(pinBtn)
      await fireEvent.pointerDown(mapSurface, {
        button: 0,
        clientX: 160,
        clientY: 140,
      })
      await fireEvent.pointerUp(mapSurface, {
        button: 0,
        clientX: 160,
        clientY: 140,
      })
      await waitFor(() => expect(oncreatepin).toHaveBeenCalledOnce())
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')

      mapView.unmount()

      const remountedMap = render(MapBlock, {
        sectionId: 'map-pointer-pref-2',
        objects: [],
        canWrite: true,
        networkOnline: true,
        oncreatepin,
      })
      const canvasView = render(CanvasBlock, {
        sectionId: 'canvas-alongside-map',
        objects: [],
        height: 360,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
      })

      expect(
        remountedMap.container
          .querySelector<HTMLButtonElement>('[data-canvas-tool="hand"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true')
      expect(
        canvasView.container
          .querySelector<HTMLButtonElement>('[data-canvas-tool="select"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true')

      await fireEvent.click(
        remountedMap.container.querySelector<HTMLButtonElement>(
          '[data-canvas-tool="select"]',
        )!,
      )
      expect(
        JSON.parse(
          localStorage.getItem(jsonStorageKey('mapPointerTool')) ?? 'null',
        ),
      ).toBe('select')
    } finally {
      outside.remove()
    }
  })

  it('pastes clipboard image files, data-URI HTML, copied page images, and empty-map Paste menu into MapBlock without requiring onpasteobjects', async () => {
    const onpastefiles = vi.fn()
    const onpasteimageblocks = vi.fn()
    const { container } = render(MapBlock, {
      sectionId: 'map-paste-images',
      objects: [],
      canWrite: true,
      networkOnline: true,
      onpastefiles,
      onpasteimageblocks,
    })
    await waitFor(() => expect(mapMocks.maps.length).toBeGreaterThanOrEqual(1))
    const surface = container.querySelector<HTMLElement>('.canvas-surface')!
    expect(surface.hasAttribute('data-canvas-paste')).toBe(true)
    surface.focus()

    const shot = new File(['png'], 'map-shot.png', { type: 'image/png' })
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [shot],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => shot }],
        types: ['Files'],
        getData: () => '',
      },
    })
    await fireEvent(surface, pasteEvent)
    expect(pasteEvent.defaultPrevented).toBe(true)
    expect(onpastefiles).toHaveBeenCalledTimes(1)
    expect(onpastefiles.mock.calls[0]?.[0]).toEqual([shot])

    const dataPaste = new Event('paste', { bubbles: true, cancelable: true })
    const dataHtml =
      '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" alt="MapClip">'
    Object.defineProperty(dataPaste, 'clipboardData', {
      value: {
        files: [],
        items: [],
        types: ['text/html'],
        getData: (type: string) => (type === 'text/html' ? dataHtml : ''),
      },
    })
    await fireEvent(surface, dataPaste)
    expect(dataPaste.defaultPrevented).toBe(true)
    expect(onpastefiles).toHaveBeenCalledTimes(2)
    expect(
      (onpastefiles.mock.calls[1]?.[0] as File[] | undefined)?.[0]?.name,
    ).toBe('MapClip.png')

    const blobId = documentId('0190a000-0000-7000-8000-00000000e551')
    const copiedHtml = packClipboardHtml('<img src="/api/blobs/x">', {
      [PAGE_CLIPBOARD_MIME]: serializePageClipboard([
        {
          type: 'image',
          image: { blob: blobId, width: 400, height: 300, alt: 'Aerial' },
        },
      ]),
    })
    const blockPaste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(blockPaste, 'clipboardData', {
      value: {
        files: [],
        items: [],
        types: ['text/html'],
        getData: (type: string) => (type === 'text/html' ? copiedHtml : ''),
      },
    })
    await fireEvent(surface, blockPaste)
    expect(blockPaste.defaultPrevented).toBe(true)
    expect(onpasteimageblocks).toHaveBeenCalledTimes(1)
    expect(onpasteimageblocks.mock.calls[0]?.[0]).toEqual([
      { blob: blobId, width: 400, height: 300, alt: 'Aerial' },
    ])

    const clipBlob = new Blob([new Uint8Array([9, 8, 7])], {
      type: 'image/png',
    })
    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn(async () => [
          {
            types: ['image/png'],
            getType: vi.fn(async () => clipBlob),
          },
        ]),
      },
    })
    try {
      await fireEvent(
        surface,
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 140,
          clientY: 160,
        }),
      )
      const menu = screen.getByRole('menu', { name: 'Map actions' })
      await fireEvent.click(
        within(menu).getByRole('menuitem', { name: /Paste/ }),
      )
      await waitFor(() => expect(onpastefiles).toHaveBeenCalledTimes(3))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows drop preview slots on dragover and forwards dropped files to ondropfiles in MapBlock', async () => {
    const ondropfiles = vi.fn()
    const { container } = render(MapBlock, {
      sectionId: 'map-drop-slot-test',
      objects: [],
      canWrite: true,
      networkOnline: true,
      ondropfiles,
    })
    await waitFor(() => expect(mapMocks.maps.length).toBeGreaterThanOrEqual(1))
    const surface = container.querySelector<HTMLElement>('.canvas-surface')!
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 800, 420)

    const img = new File(['png'], 'aerial.png', { type: 'image/png' })
    const pdf = new File(['pdf'], 'route.pdf', { type: 'application/pdf' })
    const dragOver = new MouseEvent('dragover', {
      bubbles: true,
      cancelable: true,
      clientX: 300,
      clientY: 200,
    })
    Object.defineProperty(dragOver, 'dataTransfer', {
      value: {
        files: [],
        items: [
          { kind: 'file', type: 'image/png' },
          { kind: 'file', type: 'application/pdf' },
        ],
        types: ['Files'],
        dropEffect: 'none',
      },
    })
    await fireEvent(surface, dragOver)
    expect(dragOver.defaultPrevented).toBe(true)
    const slots = container.querySelectorAll<HTMLElement>('[data-canvas-drop-slot]')
    expect(slots).toHaveLength(2)
    expect(slots[0]?.dataset.canvasDropSlot).toBe('image')
    expect(slots[1]?.dataset.canvasDropSlot).toBe('file')

    const dropped = new MouseEvent('drop', {
      bubbles: true,
      cancelable: true,
      clientX: 300,
      clientY: 200,
    })
    Object.defineProperty(dropped, 'dataTransfer', {
      value: {
        files: [img, pdf],
        items: [],
        types: ['Files'],
      },
    })
    await fireEvent(surface, dropped)
    expect(dropped.defaultPrevented).toBe(true)
    expect(container.querySelector('[data-canvas-drop-preview]')).toBeNull()
    expect(ondropfiles).toHaveBeenCalledTimes(1)
    expect(ondropfiles.mock.calls[0]?.[0]).toEqual([img, pdf])
  })
})
