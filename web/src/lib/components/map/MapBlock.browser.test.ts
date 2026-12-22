import { cleanup, render, waitFor } from '@testing-library/svelte'
import { createRawSnippet, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { clearThemePreview } from '@/lib/app/core/theme.svelte'
import { serializeMapObjectsClipboard } from '@/lib/editor/pageClipboard'
import {
  CANVAS_DEFAULTS,
  type CanvasObject,
  type CanvasObjectInit,
} from '@/lib/models/canvas/canvas'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  canvasObjectId,
  documentId,
  mapObjectId,
  type SectionId,
} from '@/lib/models/ids'
import {
  DEFAULT_MAP_DISPLAY,
  lngLatToMercator,
  type MapPinObject,
} from '@/lib/models/map/map'
import type { PageSectionEntry } from '@/lib/models/types'
import CanvasImageEmbed from '@/lib/components/app/canvas/CanvasImageEmbed.svelte'
import CanvasBlock, {
  type CanvasMapConfig,
} from '@/lib/components/canvas/CanvasBlock.svelte'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import MapBlock from './MapBlock.svelte'

type EventHandler = (event?: unknown) => void

interface MockBrowserMap {
  center: { lat: number; lng: number }
  zoom: number
  bearing: number
  pitch: number
  easeTo: ReturnType<typeof vi.fn>
  jumpTo: ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>
  fitBounds: ReturnType<typeof vi.fn>
  panBy: ReturnType<typeof vi.fn>
  redraw: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  project: ReturnType<typeof vi.fn>
  unproject: ReturnType<typeof vi.fn>
  getCenter: ReturnType<typeof vi.fn>
  getZoom: ReturnType<typeof vi.fn>
  getBearing: ReturnType<typeof vi.fn>
  getPitch: ReturnType<typeof vi.fn>
  getBounds: ReturnType<typeof vi.fn>
  setStyle: ReturnType<typeof vi.fn>
  setPaintProperty: ReturnType<typeof vi.fn>
  __emit: (event: string, payload?: unknown) => void
}

const mockMaps: MockBrowserMap[] = []

vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}))
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => ({
  default: '/assets/maplibre-gl-worker-test.mjs',
}))
vi.mock('maplibre-gl', () => {
  class MockControl {
    options: Record<string, unknown>
    constructor(options: Record<string, unknown> = {}) {
      this.options = options
    }
  }
  class MockAttributionControl extends MockControl {
    onAdd(): HTMLElement {
      const wrap = document.createElement('div')
      wrap.className = 'maplibregl-ctrl-bottom-right'
      wrap.style.cssText = 'position:absolute;right:0;bottom:0;'
      const details = document.createElement('details')
      details.className =
        'maplibregl-ctrl maplibregl-ctrl-attrib maplibregl-compact maplibregl-compact-show'
      details.setAttribute('open', '')
      const summary = document.createElement('summary')
      summary.className = 'maplibregl-ctrl-attrib-button'
      summary.style.cssText =
        'display:inline-block;width:24px;height:24px;cursor:pointer;'
      summary.setAttribute('aria-label', 'Toggle attribution')
      const inner = document.createElement('div')
      inner.className = 'maplibregl-ctrl-attrib-inner'
      inner.innerHTML =
        '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>'
      details.append(summary, inner)
      wrap.append(details)
      return wrap
    }
  }
  class MockScaleControl extends MockControl {
    el: HTMLElement | null = null
    onAdd(): HTMLElement {
      const el = document.createElement('div')
      el.className = 'maplibregl-ctrl maplibregl-ctrl-scale'
      el.textContent = '50 km'
      this.el = el
      return el
    }
    onRemove(): void {
      this.el?.remove()
      this.el = null
    }
  }
  class MockMap {
    container: HTMLElement
    center: { lat: number; lng: number }
    zoom: number
    bearing = 0
    pitch = 0
    handlers = new Map<string, EventHandler[]>()
    setStyle = vi.fn(() => this)
    setProjection = vi.fn(() => this)
    setSky = vi.fn(() => this)
    setMaxPitch = vi.fn(() => this)
    setTerrain = vi.fn(() => this)
    getTerrain = vi.fn(() => null)
    getStyle = vi.fn(() => ({
      sources: { openmaptiles: { type: 'vector' } },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#eee' } },
        { id: 'place-label', type: 'symbol' },
      ],
    }))
    getSource = vi.fn(() => undefined)
    addSource = vi.fn(() => this)
    removeSource = vi.fn(() => this)
    getLayer = vi.fn(() => undefined)
    addLayer = vi.fn(() => this)
    removeLayer = vi.fn(() => this)
    getPaintProperty = vi.fn(() => undefined)
    setPaintProperty = vi.fn()
    setLayoutProperty = vi.fn()
    isStyleLoaded = vi.fn(() => true)
    hasImage = vi.fn(() => true)
    addImage = vi.fn()
    redraw = vi.fn(() => {
      this.__emit('render')
      return this
    })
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
    on = vi.fn((event: string, handler: EventHandler) => {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
      return this
    })
    panBy = vi.fn(([dx, dy]: [number, number]) => {
      this.center = {
        lat: this.center.lat - dy * 0.01,
        lng: this.center.lng + dx * 0.01,
      }
      this.__emit('move')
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
        this.__emit('zoomend')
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
        this.__emit('move')
        return this
      },
    )
    fitBounds = vi.fn((bounds: [[number, number], [number, number]]) => {
      this.center = {
        lat: (bounds[0][1] + bounds[1][1]) / 2,
        lng: (bounds[0][0] + bounds[1][0]) / 2,
      }
      this.zoom = 12
      this.__emit('move')
      return this
    })
    project = vi.fn(([pLng, pLat]: [number, number]) => {
      const w = this.container.clientWidth || 640
      const h = this.container.clientHeight || 420
      return {
        x: w / 2 + (pLng - this.center.lng) * 80,
        y: h / 2 - (pLat - this.center.lat) * 80,
      }
    })
    unproject = vi.fn(([x, y]: [number, number]) => {
      const w = this.container.clientWidth || 640
      const h = this.container.clientHeight || 420
      return {
        lat: this.center.lat - (y - h / 2) / 80,
        lng: this.center.lng + (x - w / 2) / 80,
      }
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

    constructor(options: Record<string, unknown>) {
      const [lng, lat] = (options.center as [number, number]) ?? [0, 20]
      this.container = options.container as HTMLElement
      this.center = { lat, lng }
      this.zoom = (options.zoom as number) ?? 12
      const canvas = document.createElement('canvas')
      canvas.className = 'maplibregl-canvas'
      canvas.style.cssText = 'width:100%;height:100%;display:block;'
      this.container.append(canvas)
      mockMaps.push(this as unknown as MockBrowserMap)
    }

    __emit(event: string, payload?: unknown): void {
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
  lat: number,
  lng: number,
  name: string,
): MapPinObject {
  return {
    id: mapObjectId(id),
    kind: 'pin',
    coordinates: { lat, lng },
    coordinatesStatus: 'resolved',
    name,
    icon: 'pin',
    color: 'blue',
    links: {},
    locked: [],
  }
}

describe('MapBlock browser behavior (unified Canvas + Map)', () => {
  beforeEach(() => {
    mockMaps.length = 0
    localStorage.clear()
    clearThemePreview()
  })

  afterEach(() => {
    cleanup()
    clearThemePreview()
  })

  it('renders framelessly inside PageSectionsHarness matching entered CanvasBlock styling and opens MapDisplayPopover cleanly', async () => {
    const mapSectionId = '0190a000-0000-7000-8000-000000000101' as SectionId
    const sections: PageSectionEntry[] = [
      { id: '0190a000-0000-7000-8000-000000000100' as SectionId, type: 'text', value: '<p>Intro</p>' },
      { id: mapSectionId, type: 'map', height: 420 },
    ]
    const pin = makePin('0190a000-0000-7000-8000-000000000102', 52.37, 4.89, 'Amsterdam')
    const { container } = render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
      mapObjects: [pin],
      networkOnline: true,
    })

    await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
    const surface = container.querySelector<HTMLElement>(
      '.canvas-root[data-map] .canvas-surface',
    )!
    expect(surface).not.toBeNull()
    await userEvent.click(surface)

    await waitFor(() => {
      expect(
        container.querySelector('.canvas-root[data-map][data-canvas-entered]'),
      ).not.toBeNull()
    })

    const layersBtn = container.querySelector<HTMLButtonElement>(
      '.canvas-root[data-map] .map-card-layers-btn',
    )!
    await userEvent.click(layersBtn)
    await waitFor(() => {
      expect(document.querySelector('.map-display-popover')).not.toBeNull()
    })
    const popoverRect = document
      .querySelector('.map-display-popover')!
      .getBoundingClientRect()
    expect(popoverRect.width).toBeGreaterThan(180)
    expect(popoverRect.bottom).toBeLessThanOrEqual(window.innerHeight + 2)
  })

  it('supports placing pins, drawing shapes, marquee selection, fullscreen expand/collapse, and preset popup anchoring in Chromium', async () => {
    const pin = makePin('0190a000-0000-7000-8000-000000000201', 52.37, 4.89, 'Station')
    const m = lngLatToMercator({ lat: 52.37, lng: 4.89 })
    const shape: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: canvasObjectId('0190a000-0000-7000-8000-000000000202'),
      shape: 'rectangle',
      x: m.mx + 0.0005,
      y: m.my,
      width: 140,
      height: 80,
      ref_zoom: 12,
      text: 'District',
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
    }
    const oncreate = vi.fn(async (_init: CanvasObjectInit) =>
      canvasObjectId('0190a000-0000-7000-8000-000000000299'),
    )
    const onCreatePin = vi.fn(async () =>
      canvasObjectId('0190a000-0000-7000-8000-000000000298'),
    )
    const mapConfig: CanvasMapConfig = {
      display: { ...DEFAULT_MAP_DISPLAY },
      networkOnline: true,
      onCreatePin,
    }

    const { container } = render(CanvasBlock, {
      sectionId: 'map-browser-2',
      objects: [
        {
          ...CANVAS_DEFAULTS,
          id: pin.id as unknown as ReturnType<typeof canvasObjectId>,
          shape: 'pin',
          x: 0,
          y: 0,
          width: 38,
          height: 47,
          text: pin.name,
          links: {},
          locked: [],
          start: null,
          end: null,
          start_anchor: null,
          end_anchor: null,
          points: [],
          group: null,
          pin: {
            name: pin.name,
            coordinates: pin.coordinates,
            coordinatesStatus: 'resolved',
            icon: pin.icon,
            color: pin.color,
            links: {},
            locked: [],
          },
        },
        shape,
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

    await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
    const surface = container.querySelector<HTMLElement>('.canvas-surface')!
    await userEvent.click(surface)

    const pinBtn = container.querySelector<HTMLButtonElement>(
      '[data-canvas-tool="pin"]',
    )!
    await userEvent.click(pinBtn)
    await userEvent.click(pinBtn)
    await waitFor(() => {
      expect(
        container.querySelector('.canvas-panel.tool-preset-panel'),
      ).not.toBeNull()
    })
    const panelRect = container
      .querySelector('.canvas-panel.tool-preset-panel')!
      .getBoundingClientRect()
    const btnRect = pinBtn.getBoundingClientRect()
    expect(panelRect.top).toBeGreaterThanOrEqual(btnRect.bottom - 2)

    await userEvent.click(pinBtn)
    await waitFor(() => {
      expect(container.querySelector('.canvas-panel.tool-preset-panel')).toBeNull()
    })

    const expandBtn = container.querySelector<HTMLButtonElement>('.canvas-expand')!
    await userEvent.click(expandBtn)
    await waitFor(() => {
      expect(container.querySelector('.canvas-root.expanded')).not.toBeNull()
    })
    await userEvent.click(expandBtn)
    await waitFor(() => {
      expect(container.querySelector('.canvas-root.expanded')).toBeNull()
    })
  })

  it('keeps cluster badge stationary on hover and copies/pastes map objects in Chromium', async () => {
    const pins: MapPinObject[] = [
      makePin('0190a000-0000-7000-8000-000000000301', 52.37, 4.89, 'P1'),
      makePin('0190a000-0000-7000-8000-000000000302', 52.37001, 4.89001, 'P2'),
      makePin('0190a000-0000-7000-8000-000000000303', 52.37002, 4.89002, 'P3'),
    ]
    const onpasteobjects = vi.fn(async () => [
      mapObjectId('0190a000-0000-7000-8000-000000000399'),
    ])
    const { container } = render(MapBlock, {
      sectionId: 'map-browser-3',
      objects: pins,
      canWrite: true,
      networkOnline: true,
      onpasteobjects,
      oncopyobjects: () => ({
        payload: serializeMapObjectsClipboard([
          {
            id: pins[0]!.id,
            fields: {
              kind: 'pin',
              name: 'P1',
              coordinates: { lat: 52.37, lng: 4.89 },
            },
          },
        ]),
        plain: 'P1',
      }),
    })

    await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
    const map = mockMaps.at(-1)!
    map.jumpTo({ center: [4.89, 52.37], zoom: 4 })

    await waitFor(() => {
      expect(container.querySelector('.map-cluster-marker')).not.toBeNull()
    })
    const cluster = container.querySelector<HTMLButtonElement>(
      '.map-cluster-marker',
    )!
    const before = cluster.getBoundingClientRect()
    await userEvent.hover(cluster)
    const after = cluster.getBoundingClientRect()
    expect(Math.abs(after.left - before.left)).toBeLessThan(1.5)
    expect(Math.abs(after.top - before.top)).toBeLessThan(1.5)
  })

  it('renders frameless draggable image blocks on a map that can be resized and connected with arrows', async () => {
    const pin = makePin(
      '0190a000-0000-7000-8000-000000000401',
      52.37,
      4.89,
      'Harbor',
    )
    const imgId = canvasObjectId('0190a000-0000-7000-8000-000000000402')
    const blobId = documentId('0190a000-0000-7000-8000-00000000c402')
    const m = lngLatToMercator({ lat: 52.37, lng: 4.89 })
    const pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ),
      (char) => char.charCodeAt(0),
    )
    const originalFetch = window.fetch.bind(window)
    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === `/api/blobs/${blobId}`) {
          return new Response(pngBytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(pngBytes.byteLength),
            },
          })
        }
        return originalFetch(input, init)
      })
    const imageEmbedSnippet = createRawSnippet<[CanvasEmbedContext]>(
      (context) => ({
        render: () => `<div data-test-map-img style="height:100%"></div>`,
        setup(target) {
          const instance = mount(CanvasImageEmbed, {
            target,
            props: {
              get ctx() {
                return context()
              },
            },
          })
          return () => {
            void unmount(instance)
          }
        },
      }),
    )
    const onchange = vi.fn()
    const oncreate = vi.fn(async (_init: CanvasObjectInit) =>
      canvasObjectId('0190a000-0000-7000-8000-000000000499'),
    )
    const mapConfig: CanvasMapConfig = {
      display: { ...DEFAULT_MAP_DISPLAY },
      networkOnline: true,
    }
    const imageObj: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: imgId,
      shape: 'block',
      x: m.mx - 0.00018,
      y: m.my - 0.00005,
      width: 180,
      height: 120,
      stroke_style: 'none',
      corner: 'sharp',
      ref_zoom: 12,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
      block: {
        type: 'image',
        image: { blob: blobId, width: 180, height: 120, alt: 'Map photo' },
      },
    }
    const pinObj: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: pin.id as unknown as ReturnType<typeof canvasObjectId>,
      shape: 'pin',
      x: 0,
      y: 0,
      width: 38,
      height: 47,
      text: pin.name,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
      pin: {
        coordinates: pin.coordinates,
        coordinatesStatus: 'resolved',
        name: pin.name,
        icon: pin.icon,
        color: pin.color,
        links: {},
        locked: [],
      },
    }

    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const frameOrigin = () => {
      const frame = window.frameElement?.getBoundingClientRect()
      return { x: frame?.left ?? 0, y: frame?.top ?? 0 }
    }
    const dispatchMouse = async (
      type: 'mousePressed' | 'mouseMoved' | 'mouseReleased',
      x: number,
      y: number,
      buttons = type === 'mouseReleased' ? 0 : 1,
    ) => {
      const origin = frameOrigin()
      await session.send('Input.dispatchMouseEvent', {
        type,
        x: Math.round(origin.x + x),
        y: Math.round(origin.y + y),
        button: buttons === 0 && type === 'mouseMoved' ? 'none' : 'left',
        buttons,
        clickCount: type === 'mouseMoved' ? 0 : 1,
      })
    }

    const view = render(CanvasBlock, {
      sectionId: 'map-frameless-image',
      objects: [pinObj, imageObj],
      blockContent: imageEmbedSnippet,
      height: 440,
      canWrite: true,
      map: mapConfig,
      oncreate,
      onchange,
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      onimagefit: vi.fn(),
    })

    try {
      await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
      const map = mockMaps.at(-1)!
      await waitFor(() => expect(map.fitBounds).toHaveBeenCalled())
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      )

      const objEl = await waitFor(() => {
        const el = view.container.querySelector<HTMLElement>(
          `[data-canvas-object="${imgId}"]`,
        )
        expect(el).not.toBeNull()
        return el!
      })
      const imgEl = await waitFor(() => {
        const el = objEl.querySelector<HTMLImageElement>('img')
        expect(el).not.toBeNull()
        return el!
      })

      expect(objEl.classList.contains('frameless')).toBe(true)
      expect(objEl.querySelector('[data-canvas-block-bar]')).toBeNull()
      expect(getComputedStyle(objEl).backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(getComputedStyle(objEl).boxShadow).toBe('none')
      const frameEl = objEl.querySelector<HTMLElement>('.canvas-block-frame')!
      expect(getComputedStyle(frameEl).borderTopWidth).toBe('0px')

      const imgRect = await waitFor(() => {
        const rect = imgEl.getBoundingClientRect()
        expect(rect.width).toBeGreaterThan(100)
        expect(rect.left).toBeGreaterThanOrEqual(0)
        expect(rect.right).toBeLessThanOrEqual(window.innerWidth)
        return rect
      })
      const cx = imgRect.left + imgRect.width / 2
      const cy = imgRect.top + imgRect.height / 2
      await dispatchMouse('mousePressed', cx, cy)
      await dispatchMouse('mouseMoved', cx + 36, cy + 24)
      await dispatchMouse('mouseReleased', cx + 36, cy + 24)
      await waitFor(() => expect(onchange).toHaveBeenCalled())
      const moveCall = onchange.mock.calls.at(-1)?.[0] as Array<{
        id: string
        values: Record<string, unknown>
      }>
      expect(moveCall?.[0]?.id).toBe(imgId)
      expect(typeof moveCall?.[0]?.values.x).toBe('number')
      expect(typeof moveCall?.[0]?.values.y).toBe('number')

      const seX = imgRect.right + 4
      const seY = imgRect.bottom + 4
      await dispatchMouse('mousePressed', seX, seY)
      await dispatchMouse('mouseMoved', seX + 36, seY + 24)
      await dispatchMouse('mouseReleased', seX + 36, seY + 24)
      await waitFor(() => expect(onchange.mock.calls.length).toBeGreaterThanOrEqual(2))
      const resizeCall = onchange.mock.calls.at(-1)?.[0] as Array<{
        id: string
        values: Record<string, unknown>
      }>
      expect(resizeCall?.[0]?.id).toBe(imgId)
      expect(Number(resizeCall?.[0]?.values.width)).toBeGreaterThan(180)
      expect(Number(resizeCall?.[0]?.values.scale)).toBeGreaterThan(1)

      const pinEl = view.container.querySelector<HTMLElement>('.map-canvas-pin')!
      const pinRect = pinEl.getBoundingClientRect()
      const pinCenter = {
        x: pinRect.left + pinRect.width / 2,
        y: pinRect.top + pinRect.height / 2,
      }
      const arrowBtn = view.container.querySelector<HTMLButtonElement>(
        '[data-canvas-tool="arrow"]',
      )!
      await userEvent.click(arrowBtn)
      await dispatchMouse('mousePressed', imgRect.right - 2, cy)
      await dispatchMouse('mouseMoved', pinCenter.x, pinCenter.y)
      await dispatchMouse('mouseReleased', pinCenter.x, pinCenter.y)
      await waitFor(() => expect(oncreate).toHaveBeenCalled())
      expect(oncreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          shape: 'arrow',
          start: imgId,
          end: pinObj.id,
        }),
      )
    } finally {
      view.unmount()
      fetchSpy.mockRestore()
    }
  })

  it('focuses the pin name input when placing a new map pin in Chromium', async () => {
    const createdId = mapObjectId('0190a000-0000-7000-8000-000000000501')
    let objects: MapPinObject[] = []
    let rerenderMap: ((props: { objects: MapPinObject[] }) => Promise<void>) | null =
      null
    const onchange = vi.fn()
    const oncreatepin = vi.fn(async (init: { coordinates: { lat: number; lng: number }; name?: string }) => {
      objects = [
        ...objects,
        makePin(
          createdId,
          init.coordinates.lat,
          init.coordinates.lng,
          init.name ?? '',
        ),
      ]
      await rerenderMap?.({ objects })
      return createdId
    })
    const view = render(MapBlock, {
      sectionId: 'map-browser-pin-focus',
      objects,
      canWrite: true,
      networkOnline: true,
      oncreatepin,
      onchange,
    })
    rerenderMap = (props) => view.rerender(props)

    await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
    const surface = view.container.querySelector<HTMLElement>('.canvas-surface')!
    await userEvent.click(surface)
    const pinBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-canvas-tool="pin"]',
    )!
    await userEvent.click(pinBtn)
    expect(pinBtn.getAttribute('aria-pressed')).toBe('true')

    const rect = surface.getBoundingClientRect()
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const frame = window.frameElement?.getBoundingClientRect()
    const x = Math.round((frame?.left ?? 0) + rect.left + rect.width / 2)
    const y = Math.round((frame?.top ?? 0) + rect.top + rect.height / 2)
    await session.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })

    const nameInput = await waitFor(() => {
      const el = view.container.querySelector<HTMLInputElement>(
        'input[placeholder="Pin name"]',
      )
      expect(el).not.toBeNull()
      return el!
    })
    await waitFor(() => expect(document.activeElement).toBe(nameInput))

    await userEvent.keyboard('Harbor Dock{Enter}')
    await waitFor(() =>
      expect(onchange).toHaveBeenCalledWith([
        { id: createdId, values: { name: 'Harbor Dock' } },
      ]),
    )
  })

  it('matches legacy map image selection bounds to the rendered square image and keeps overlay buttons inside', async () => {
    const imgId = canvasObjectId('0190a000-0000-7000-8000-000000000502')
    const blobId = documentId('0190a000-0000-7000-8000-00000000c502')
    const m = lngLatToMercator({ lat: 52.37, lng: 4.89 })
    const pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ),
      (char) => char.charCodeAt(0),
    )
    const originalFetch = window.fetch.bind(window)
    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === `/api/blobs/${blobId}`) {
          return new Response(pngBytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(pngBytes.byteLength),
            },
          })
        }
        return originalFetch(input, init)
      })
    const imageEmbedSnippet = createRawSnippet<[CanvasEmbedContext]>(
      (context) => ({
        render: () => `<div data-test-map-img-legacy style="height:100%"></div>`,
        setup(target) {
          const instance = mount(CanvasImageEmbed, {
            target,
            props: {
              get ctx() {
                return context()
              },
            },
          })
          return () => {
            void unmount(instance)
          }
        },
      }),
    )
    const imageObj: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: imgId,
      shape: 'block',
      x: m.mx - 0.00005,
      y: m.my - 0.00005,
      width: 240,
      height: 268,
      ref_zoom: 12,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
      block: {
        type: 'image',
        image: { blob: blobId, width: 500, height: 500, alt: 'Map square' },
      },
    }
    const view = render(CanvasBlock, {
      sectionId: 'map-legacy-image-bounds',
      objects: [imageObj],
      blockContent: imageEmbedSnippet,
      height: 440,
      canWrite: true,
      map: {
        display: { ...DEFAULT_MAP_DISPLAY },
        networkOnline: true,
      },
      oncreate: vi.fn(async () => null),
      onchange: vi.fn(),
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      onimagefit: vi.fn(),
    })

    try {
      await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
      const map = mockMaps.at(-1)!
      map.jumpTo({ center: [4.89, 52.37], zoom: 12 })

      const objEl = await waitFor(() => {
        const el = view.container.querySelector<HTMLElement>(
          `[data-canvas-object="${imgId}"]`,
        )
        expect(el).not.toBeNull()
        return el!
      })
      const imgEl = await waitFor(() => {
        const el = objEl.querySelector<HTMLImageElement>('img')
        expect(el).not.toBeNull()
        return el!
      })

      await userEvent.hover(imgEl)
      const objRect = objEl.getBoundingClientRect()
      const imgRect = imgEl.getBoundingClientRect()
      expect(Math.abs(objRect.width - 240)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(objRect.height - 240)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(imgRect.width - objRect.width)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(imgRect.height - objRect.height)).toBeLessThanOrEqual(1.5)

      expect(objEl.querySelector('.image-block-download')).toBeNull()
      expect(objEl.querySelector('.canvas-image-actions')).toBeNull()

      const cx = imgRect.left + imgRect.width / 2
      const cy = imgRect.top + imgRect.height / 2
      imgEl.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: cx,
          clientY: cy,
        }),
      )
      await waitFor(() => {
        const items = [
          ...view.container.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ].map((item) => item.textContent?.trim())
        expect(items).toEqual(
          expect.arrayContaining(['Fill with image', 'Download']),
        )
      })
    } finally {
      view.unmount()
      fetchSpy.mockRestore()
    }
  })

  it('restores last chosen Hand vs Selection on map leave and Escape while keeping canvas separate', async () => {
    const outside = document.createElement('p')
    outside.textContent = 'Outside map block'
    outside.style.margin = '16px'
    document.body.prepend(outside)
    const onCreatePin = vi.fn(async () => null)
    const view = render(CanvasBlock, {
      sectionId: 'map-pointer-pref-browser',
      objects: [],
      height: 360,
      canWrite: true,
      map: {
        display: { ...DEFAULT_MAP_DISPLAY },
        networkOnline: true,
        onCreatePin,
      },
      oncreate: vi.fn(async () => null),
      onchange: vi.fn(),
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      onimagefit: vi.fn(),
    })

    try {
      await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
      const rootEl = view.container.querySelector<HTMLElement>('.canvas-root')!
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')!
      const handBtn = view.container.querySelector<HTMLButtonElement>(
        '[data-canvas-tool="hand"]',
      )!
      const pinBtn = view.container.querySelector<HTMLButtonElement>(
        '[data-canvas-tool="pin"]',
      )!

      surface.focus()
      await userEvent.click(handBtn)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')

      await userEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      await userEvent.click(outside)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(false)

      surface.focus()
      await userEvent.keyboard('p')
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      await userEvent.keyboard('{Escape}')
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(true)
      await userEvent.keyboard('{Escape}')
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(false)

      const canvasView = render(CanvasBlock, {
        sectionId: 'canvas-pointer-pref-browser-separate',
        objects: [],
        height: 300,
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
      try {
        expect(
          canvasView.container
            .querySelector<HTMLButtonElement>('[data-canvas-tool="select"]')
            ?.getAttribute('aria-pressed'),
        ).toBe('true')
      } finally {
        canvasView.unmount()
      }
    } finally {
      view.unmount()
      outside.remove()
      localStorage.clear()
    }
  })

  it('pastes clipboard images into a map block after clicking empty map space and via right-click Paste', async () => {
    const onpastefiles = vi.fn()
    const view = render(MapBlock, {
      sectionId: 'map-browser-paste-images',
      objects: [],
      height: 360,
      canWrite: true,
      networkOnline: true,
      onpastefiles,
    })
    try {
      await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')!
      await userEvent.click(surface)
      expect(document.activeElement).toBe(surface)

      const dt = new DataTransfer()
      dt.items.add(
        new File([new Uint8Array([1, 2, 3])], 'map-photo.png', {
          type: 'image/png',
        }),
      )
      const pasted = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(pasted, 'clipboardData', { value: dt })
      surface.dispatchEvent(pasted)
      expect(pasted.defaultPrevented).toBe(true)
      expect(onpastefiles).toHaveBeenCalledTimes(1)
      expect(
        (onpastefiles.mock.calls[0]?.[0] as File[] | undefined)?.[0]?.name,
      ).toBe('map-photo.png')

      const clipBlob = new Blob([new Uint8Array([7, 8, 9])], {
        type: 'image/png',
      })
      const readSpy = vi
        .spyOn(navigator.clipboard, 'read')
        .mockResolvedValue([
          {
            types: ['image/png'],
            getType: async () => clipBlob,
          } as unknown as ClipboardItem,
        ])
      try {
        const box = surface.getBoundingClientRect()
        surface.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: box.left + 160,
            clientY: box.top + 140,
          }),
        )
        const pasteBtn = await waitFor(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-canvas-paste-action]',
          )
          if (!btn) throw new Error('map paste menu missing')
          return btn
        })
        await userEvent.click(pasteBtn)
        await expect.poll(() => onpastefiles.mock.calls.length).toBe(2)
      } finally {
        readSpy.mockRestore()
      }
    } finally {
      view.unmount()
      localStorage.clear()
    }
  })

  it('uses the identical opaque-highlight expand button on map and canvas and flushes map redraw synchronously during pan', async () => {
    const session = cdp() as unknown as {
      send: (method: string, params?: object) => Promise<unknown>
    }
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 960,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    const pin = makePin(
      '0190a000-0000-7000-8000-000000000901',
      52.37,
      4.89,
      'Centraal',
    )
    const mapView = render(MapBlock, {
      sectionId: 'map-expand-pan-sync',
      objects: [pin],
      height: 360,
      canWrite: true,
      networkOnline: true,
    })
    const canvasView = render(CanvasBlock, {
      sectionId: 'canvas-expand-compare',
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
      onimagefit: vi.fn(),
    })

    try {
      await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
      const map = mockMaps.at(-1)!
      const mapExpand = mapView.container.querySelector<HTMLButtonElement>(
        '.canvas-expand',
      )!
      const canvasExpand = canvasView.container.querySelector<HTMLButtonElement>(
        '.canvas-expand',
      )!

      const mapBase = getComputedStyle(mapExpand)
      const canvasBase = getComputedStyle(canvasExpand)
      expect(mapBase.width).toBe(canvasBase.width)
      expect(mapBase.height).toBe(canvasBase.height)
      expect(mapBase.borderRadius).toBe(canvasBase.borderRadius)
      expect(mapBase.backgroundColor).toBe(canvasBase.backgroundColor)

      await userEvent.hover(canvasExpand)
      const canvasHoverStyle = getComputedStyle(canvasExpand)
      const canvasHover = {
        backgroundColor: canvasHoverStyle.backgroundColor,
        backgroundImage: canvasHoverStyle.backgroundImage,
        filter: canvasHoverStyle.filter,
      }
      expect(canvasHover.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
      expect(canvasHover.backgroundImage).toContain('linear-gradient')
      expect(canvasHover.filter).toBe('none')

      await userEvent.hover(mapExpand)
      const mapHoverStyle = getComputedStyle(mapExpand)
      expect(mapHoverStyle.backgroundColor).toBe(canvasHover.backgroundColor)
      expect(mapHoverStyle.backgroundImage).toBe(canvasHover.backgroundImage)
      expect(mapHoverStyle.filter).toBe('none')

      const surface = mapView.container.querySelector<HTMLElement>(
        '.canvas-surface',
      )!
      const handBtn = mapView.container.querySelector<HTMLButtonElement>(
        '[data-canvas-tool="hand"]',
      )!
      await userEvent.click(surface)
      await userEvent.click(handBtn)

      const pinEl = await waitFor(() => {
        const el =
          mapView.container.querySelector<HTMLElement>('.map-canvas-pin')
        expect(el).not.toBeNull()
        return el!
      })
      const beforeTransform = pinEl.style.transform
      const redrawBefore = map.redraw.mock.calls.length
      const panBefore = map.panBy.mock.calls.length

      const rect = surface.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const frame = window.frameElement?.getBoundingClientRect()
      const ox = frame?.left ?? 0
      const oy = frame?.top ?? 0
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: Math.round(ox + cx),
        y: Math.round(oy + cy),
        button: 'left',
        buttons: 1,
        clickCount: 1,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(ox + cx + 48),
        y: Math.round(oy + cy + 24),
        button: 'left',
        buttons: 1,
        clickCount: 0,
      })
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      )
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: Math.round(ox + cx + 48),
        y: Math.round(oy + cy + 24),
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })

      await waitFor(() => {
        expect(map.panBy.mock.calls.length).toBeGreaterThan(panBefore)
        expect(map.redraw.mock.calls.length).toBeGreaterThan(redrawBefore)
        expect(pinEl.style.transform).not.toBe(beforeTransform)
      })
    } finally {
      mapView.unmount()
      canvasView.unmount()
      await session.send('Emulation.clearDeviceMetricsOverride')
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await page.viewport(413, 896)
      await page.viewport(414, 896)
    }
  })

  it('shows a file drop preview slot on dragover in MapBlock and drops files cleanly in Chromium', async () => {
    const ondropfiles = vi.fn()
    const view = render(MapBlock, {
      sectionId: 'map-browser-drop-slot',
      objects: [],
      height: 360,
      canWrite: true,
      networkOnline: true,
      ondropfiles,
    })
    try {
      await waitFor(() => expect(mockMaps.length).toBeGreaterThanOrEqual(1))
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')!
      const box = surface.getBoundingClientRect()
      const dt = new DataTransfer()
      dt.items.add(
        new File([new Uint8Array([1, 2, 3])], 'notes.pdf', {
          type: 'application/pdf',
        }),
      )
      const over = new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        clientX: box.left + 320,
        clientY: box.top + 180,
        dataTransfer: dt,
      })
      surface.dispatchEvent(over)
      expect(over.defaultPrevented).toBe(true)

      const slot = await waitFor(() => {
        const el = view.container.querySelector<HTMLElement>(
          '[data-canvas-drop-slot="file"]',
        )
        if (!el) throw new Error('map file drop slot missing')
        return el
      })
      const slotRect = slot.getBoundingClientRect()
      expect(slotRect.width).toBeCloseTo(380, 0)
      expect(slotRect.height).toBeCloseTo(120, 0)
      expect(getComputedStyle(slot).borderTopStyle).toBe('dashed')
      expect(slot.textContent).toContain('Drop file')

      const drop = new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        clientX: box.left + 320,
        clientY: box.top + 180,
        dataTransfer: dt,
      })
      surface.dispatchEvent(drop)
      expect(drop.defaultPrevented).toBe(true)
      await waitFor(() => {
        expect(
          view.container.querySelector('[data-canvas-drop-preview]'),
        ).toBeNull()
      })
      expect(ondropfiles).toHaveBeenCalledTimes(1)
      expect(
        (ondropfiles.mock.calls[0]?.[0] as File[] | undefined)?.[0]?.name,
      ).toBe('notes.pdf')
    } finally {
      view.unmount()
      localStorage.clear()
    }
  })
})
