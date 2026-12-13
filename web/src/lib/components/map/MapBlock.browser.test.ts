import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { mapObjectId, type SectionId } from '@/lib/models/ids'
import { DEFAULT_MAP_DISPLAY } from '@/lib/models/map/mapDisplay'
import {
  clearThemePreview,
  setThemePreview,
} from '@/lib/app/core/theme.svelte'
import type { MapLinkObject, MapObject, MapPinObject } from '@/lib/models/map/map'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import MapBlock from './MapBlock.svelte'

/*
 * Requirements: FR-MAP-017, FR-MAP-018, FR-MAP-019, FR-MAP-020, FR-MAP-021,
 * FR-MAP-022, FR-MAP-023, FR-MAP-025, FR-MAP-027, FR-MAP-028, FR-MAP-029,
 * FR-MAP-032.
 * Real Chromium verification of frameless canvas-like map card (no top bar),
 * entered blue accent frame parity with CanvasBlock in light/dark/forced-colors
 * (suppressed under [data-in-selection]), floating toolbar + Fit + ZoomControl
 * island parity, projected SVG pin-to-pin links, non-passive Ctrl+wheel zoom
 * vs plain page scroll, full-screen expand/collapse with map.resize() and
 * layered Escape unwinding, and OSMF collapsible attribution.
 */

type EventHandler = (event?: unknown) => void

interface MockBrowserMap {
  center: { lat: number; lng: number }
  zoom: number
  easeTo: ReturnType<typeof vi.fn>
  jumpTo: ReturnType<typeof vi.fn>
  fitBounds: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  project: ReturnType<typeof vi.fn>
  unproject: ReturnType<typeof vi.fn>
  getCenter: ReturnType<typeof vi.fn>
  getZoom: ReturnType<typeof vi.fn>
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
      summary.setAttribute('title', 'Toggle attribution')
      summary.setAttribute('aria-label', 'Toggle attribution')
      const inner = document.createElement('div')
      inner.className = 'maplibregl-ctrl-attrib-inner'
      inner.innerHTML =
        '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank">© OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>'
      details.append(summary, inner)
      wrap.append(details)
      return wrap
    }
  }
  class MockMap {
    container: HTMLElement
    center: { lat: number; lng: number }
    zoom: number
    handlers = new Map<string, EventHandler[]>()
    touchZoomRotate = { disableRotation: vi.fn() }
    easeTo: ReturnType<typeof vi.fn>
    jumpTo: ReturnType<typeof vi.fn>
    fitBounds: ReturnType<typeof vi.fn>
    project: ReturnType<typeof vi.fn>
    unproject: ReturnType<typeof vi.fn>
    getCenter: ReturnType<typeof vi.fn>
    getZoom: ReturnType<typeof vi.fn>
    addControl = vi.fn((control: unknown) => {
      if (
        control &&
        typeof control === 'object' &&
        'onAdd' in control &&
        typeof (control as { onAdd: (map: unknown) => HTMLElement }).onAdd ===
          'function'
      ) {
        this.container.append(
          (control as { onAdd: (map: unknown) => HTMLElement }).onAdd(this),
        )
      }
      return this
    })
    setStyle = vi.fn(() => this)
    setProjection = vi.fn(() => this)
    getStyle = vi.fn(() => ({
      layers: [
        {
          id: 'background',
          type: 'background',
          paint: { 'background-color': '#eee' },
        },
        {
          id: 'water',
          type: 'fill',
          'source-layer': 'water',
          paint: { 'fill-color': '#aad' },
        },
      ],
    }))
    getPaintProperty = vi.fn(() => undefined)
    setPaintProperty = vi.fn()
    setLayoutProperty = vi.fn()
    panBy = vi.fn(() => this)
    resize = vi.fn(() => this)
    remove = vi.fn()
    on = vi.fn((event: string, handler: EventHandler) => {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
      return this
    })

    constructor(options: Record<string, unknown>) {
      const [lng, lat] = (options.center as [number, number]) ?? [0, 0]
      this.container = options.container as HTMLElement
      this.center = { lat, lng }
      this.zoom = (options.zoom as number) ?? 13
      const canvas = document.createElement('canvas')
      canvas.className = 'maplibregl-canvas'
      canvas.tabIndex = 0
      canvas.style.cssText = 'width:100%;height:100%;display:block;'
      this.container.append(canvas)

      this.easeTo = vi.fn(
        (opts: {
          center?: [number, number]
          zoom?: number
          around?: { lat: number; lng: number }
          duration?: number
        }) => {
          if (opts.center) {
            this.center = { lat: opts.center[1], lng: opts.center[0] }
          }
          if (opts.zoom !== undefined) this.zoom = opts.zoom
          this.__emit('zoomend')
          return this
        },
      )
      this.jumpTo = vi.fn(
        (opts: { center?: [number, number]; zoom?: number }) => {
          if (opts.center) {
            this.center = { lat: opts.center[1], lng: opts.center[0] }
          }
          if (opts.zoom !== undefined) this.zoom = opts.zoom
          this.__emit('move')
          return this
        },
      )
      this.fitBounds = vi.fn(
        (bounds: [[number, number], [number, number]]) => {
          this.center = {
            lat: (bounds[0][1] + bounds[1][1]) / 2,
            lng: (bounds[0][0] + bounds[1][0]) / 2,
          }
          this.zoom = 13
          this.__emit('move')
          return this
        },
      )
      this.project = vi.fn(([pLng, pLat]: [number, number]) => {
        const w = this.container.clientWidth || 400
        const h = this.container.clientHeight || 320
        return {
          x: w / 2 + (pLng - this.center.lng) * 80,
          y: h / 2 - (pLat - this.center.lat) * 80,
        }
      })
      this.unproject = vi.fn(([x, y]: [number, number]) => ({
        lat: this.center.lat - (y - 160) * 0.0001,
        lng: this.center.lng + (x - 200) * 0.0001,
      }))
      this.getCenter = vi.fn(() => this.center)
      this.getZoom = vi.fn(() => this.zoom)

      mockMaps.push(this as unknown as MockBrowserMap)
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
    el: HTMLElement
    constructor(options: { element?: HTMLElement } = {}) {
      this.el = options.element ?? document.createElement('div')
      this.el.classList.add('maplibregl-marker')
    }
    setLngLat = vi.fn(([lng, lat]: [number, number]) => {
      this.lat = lat
      this.lng = lng
      return this
    })
    getLngLat = vi.fn(() => ({ lat: this.lat, lng: this.lng }))
    getElement = vi.fn(() => this.el)
    setDraggable = vi.fn(() => this)
    addTo = vi.fn(
      (map: {
        container?: HTMLElement
        project?: (coords: [number, number]) => { x: number; y: number }
      }) => {
        // Mirror MapLibre's projected transform so distinct pins sit at distinct screen positions.
        const pos = map.project?.([this.lng, this.lat]) ?? { x: 220, y: 110 }
        this.el.style.transform = `translate(${Math.round(pos.x)}px, ${Math.round(pos.y)}px)`
        map.container?.append(this.el)
        return this
      },
    )
    remove = vi.fn(() => {
      this.el.remove()
    })
    on = vi.fn(() => this)
  }
  const maplibregl = {
    Map: MockMap,
    Marker: MockMarker,
    AttributionControl: MockAttributionControl,
    NavigationControl: MockControl,
    setWorkerUrl: vi.fn(),
  }
  return { default: maplibregl, ...maplibregl }
})

const PIN_AMS: MapPinObject = {
  id: mapObjectId('0190a000-0000-7000-8000-00000000a001'),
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
  id: mapObjectId('0190a000-0000-7000-8000-00000000a002'),
  kind: 'pin',
  coordinates: { lat: 51.9244, lng: 4.4777 },
  coordinatesStatus: 'resolved',
  name: 'Rotterdam',
  icon: 'pin',
  color: 'blue',
  links: {},
  locked: [],
}

const LINK_INTERCITY: MapLinkObject = {
  id: mapObjectId('0190a000-0000-7000-8000-00000000a003'),
  kind: 'link',
  start: PIN_AMS.id,
  end: PIN_RTM.id,
  name: 'Intercity',
  color: 'blue',
  stroke_style: 'solid',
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

describe('MapBlock browser behavior (FR-MAP-017–FR-MAP-032)', () => {
  beforeEach(() => {
    mockMaps.length = 0
    setColorSchemeMeta(null)
  })

  afterEach(() => {
    cleanup()
    setColorSchemeMeta(null)
  })

  // FR-MAP-018, FR-MAP-025: frameless map card matches entered CanvasBlock border/halo across themes and forced-colors, suppressed under [data-in-selection].
  it('renders without a card top bar and matches entered CanvasBlock blue border across themes without leaking focus to ProseMirror', async () => {
    const textId = '0190a000-0000-7000-8000-00000000a101' as SectionId
    const canvasId = '0190a000-0000-7000-8000-00000000a102' as SectionId
    const mapId = '0190a000-0000-7000-8000-00000000a103' as SectionId
    const afterId = '0190a000-0000-7000-8000-00000000a104' as SectionId

    const sections: PageSectionEntry[] = [
      { id: textId, type: 'text', value: '<p>Before blocks</p>' },
      { id: canvasId, type: 'canvas', height: 240 },
      { id: mapId, type: 'map', height: 320 },
      { id: afterId, type: 'text', value: '<p>After blocks</p>' },
    ]

    const { container } = render(PageSectionsHarness, {
      props: {
        sections,
        newSectionAfterKey: null,
        pageCanWrite: true,
        realCanvas: true,
        mapObjects: [PIN_AMS, PIN_RTM, LINK_INTERCITY],
        networkOnline: true,
      },
    })

    await waitFor(
      () => {
        expect(container.querySelector('.canvas-root')).not.toBeNull()
        expect(
          container.querySelector('.map-card .maplibregl-canvas'),
        ).not.toBeNull()
      },
      { timeout: 5000 },
    )

    const canvasRoot = must(
      container.querySelector<HTMLElement>('.canvas-root'),
      'canvas root',
    )
    const canvasSurface = must(
      container.querySelector<HTMLElement>('.canvas-surface'),
      'canvas surface',
    )
    const mapCard = must(
      container.querySelector<HTMLElement>('article.map-card'),
      'map card',
    )
    const mapSurface = must(
      container.querySelector<HTMLElement>('.map-surface'),
      'map surface',
    )
    const mapContent = must(
      container.querySelector<HTMLElement>(
        `[data-page-section="${mapId}"] > .page-block-content`,
      ),
      'map content',
    )
    const beforeParagraph = must(
      container.querySelector<HTMLElement>('[data-flow-editor] p'),
      'before paragraph',
    )

    // FR-MAP-025: zero top bar; floating toolbar, expand, pins, and projected SVG link present.
    expect(mapCard.querySelector('.map-card-header')).toBeNull()
    expect(mapCard.querySelector('[role="toolbar"]')).not.toBeNull()
    expect(mapCard.querySelector('.map-card-expand')).not.toBeNull()
    expect(
      mapCard.querySelector(`[data-map-link-id="${LINK_INTERCITY.id}"]`),
    ).not.toBeNull()

    for (const scheme of ['light', 'dark'] as const) {
      setColorSchemeMeta(scheme)

      canvasSurface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
          button: 0,
        }),
      )
      canvasSurface.focus()
      await waitFor(() =>
        expect(canvasRoot.hasAttribute('data-canvas-entered')).toBe(true),
      )
      const canvasStyle = getComputedStyle(canvasRoot)
      const expectedBorderColor = canvasStyle.borderTopColor
      const expectedBoxShadow = canvasStyle.boxShadow
      const expectedRadius = canvasStyle.borderTopLeftRadius

      await userEvent.click(mapSurface, { position: { x: 40, y: 120 } })
      await waitFor(() =>
        expect(mapCard.hasAttribute('data-map-entered')).toBe(true),
      )

      const flowEditor = container.querySelector<HTMLElement>('.ProseMirror')
      expect(mapCard.contains(document.activeElement)).toBe(true)
      expect(document.activeElement).not.toBe(flowEditor)
      expect(flowEditor?.classList.contains('ProseMirror-focused')).toBe(false)
      expect(getComputedStyle(mapCard).caretColor).toBe('rgba(0, 0, 0, 0)')

      const mapStyle = getComputedStyle(mapCard)
      expect(mapStyle.borderTopColor, scheme).toBe(expectedBorderColor)
      expect(mapStyle.boxShadow, scheme).toBe(expectedBoxShadow)
      expect(mapStyle.borderTopLeftRadius, scheme).toBe(expectedRadius)
    }

    if (/Chrome|Chromium/i.test(navigator.userAgent)) {
      const session = cdp() as unknown as {
        send: (method: string, params: object) => Promise<unknown>
      }
      try {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'forced-colors', value: 'active' }],
        })
        await waitFor(() =>
          expect(matchMedia('(forced-colors: active)').matches).toBe(true),
        )
        const forcedStyle = getComputedStyle(mapCard)
        expect(forcedStyle.outlineStyle).toBe('solid')
        expect(forcedStyle.outlineWidth).toBe('2px')

        mapContent.setAttribute('data-in-selection', '')
        const forcedInSelectionStyle = getComputedStyle(mapCard)
        expect(forcedInSelectionStyle.outlineStyle).toBe('none')
        expect(forcedInSelectionStyle.boxShadow).toBe('none')
        mapContent.removeAttribute('data-in-selection')
      } finally {
        mapContent.removeAttribute('data-in-selection')
        await session.send('Emulation.setEmulatedMedia', { features: [] })
      }
    }

    await userEvent.click(beforeParagraph)
    await waitFor(() =>
      expect(mapCard.hasAttribute('data-map-entered')).toBe(false),
    )
    expect(getComputedStyle(mapCard).boxShadow).toBe('none')

    // FR-MAP-022 inside real ProseMirror [contenteditable="true"]: Expand + Escape
    // must exit full screen cleanly (ancestor contenteditable must never swallow Escape).
    const expandInPage = must(
      mapCard.querySelector<HTMLButtonElement>('.map-card-expand'),
      'expand button in page',
    )
    await userEvent.click(expandInPage)
    await waitFor(() => expect(mapCard.classList.contains('expanded')).toBe(true))
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(mapCard.classList.contains('expanded')).toBe(false),
    )
  })

  // FR-MAP-017, FR-MAP-019, FR-MAP-021, FR-MAP-022, FR-MAP-023, FR-MAP-032
  it('supports Ctrl+wheel zoom, Fit all pins, ZoomControl island parity, full-screen expand/collapse, and OSMF attribution', async () => {
    const consoleErrors: string[] = []
    const origError = console.error
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(' '))
      origError(...args)
    }

    try {
      const { container } = render(MapBlock, {
        props: {
          sectionId: 'map-browser-2',
          objects: [PIN_AMS, PIN_RTM, LINK_INTERCITY] as MapObject[],
          canWrite: true,
          networkOnline: true,
        },
      })

      await waitFor(() => expect(mockMaps).toHaveLength(1))
      const mapInstance = must(mockMaps[0], 'mock map')
      const card = must(
        container.querySelector<HTMLElement>('article.map-card'),
        'map card',
      )
      const viewport = must(
        container.querySelector<HTMLElement>('.map-card-viewport'),
        'map viewport',
      )
      const expandBtn = must(
        container.querySelector<HTMLButtonElement>('.map-card-expand'),
        'expand button',
      )
      const fitBtn = must(
        container.querySelector<HTMLButtonElement>('.map-card-recenter-btn'),
        'fit button',
      )
      const zoomInBtn = must(
        container.querySelector<HTMLButtonElement>(
          '.map-card-zoom button[aria-label="Zoom in"]',
        ),
        'zoom in button',
      )
      const resetZoomBtn = must(
        container.querySelector<HTMLButtonElement>(
          '.map-card-zoom button[aria-label="Reset zoom"]',
        ),
        'reset zoom button',
      )

      // Initial fit covered all children via fitBounds.
      expect(mapInstance.fitBounds).toHaveBeenCalled()

      // OSMF collapsible attribution starts expanded on load, collapses on click, and re-opens.
      const attrib = must(
        container.querySelector<HTMLDetailsElement>('.maplibregl-ctrl-attrib'),
        'attribution details',
      )
      const attribSummary = must(
        attrib.querySelector<HTMLElement>('.maplibregl-ctrl-attrib-button'),
        'attribution summary',
      )
      expect(attrib.open).toBe(true)
      await userEvent.click(attribSummary)
      expect(attrib.open).toBe(false)
      await userEvent.click(attribSummary)
      expect(attrib.open).toBe(true)

      // Plain wheel never prevents page scroll; Ctrl+wheel prevents page zoom and zooms map.
      const plainWheel = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: 120,
      })
      viewport.dispatchEvent(plainWheel)
      expect(plainWheel.defaultPrevented).toBe(false)

      const box = viewport.getBoundingClientRect()
      const ctrlWheel = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -240,
        clientX: box.left + 80,
        clientY: box.top + 90,
      })
      viewport.dispatchEvent(ctrlWheel)
      expect(ctrlWheel.defaultPrevented).toBe(true)
      expect(mapInstance.easeTo).toHaveBeenCalled()

      // ZoomControl + / Reset updates percentage readout without moving center.
      mapInstance.zoom = 13
      await userEvent.click(zoomInBtn)
      expect(resetZoomBtn.textContent?.trim()).toBe('125%')
      await userEvent.click(resetZoomBtn)
      expect(resetZoomBtn.textContent?.trim()).toBe('100%')

      // Fit all pins button sits right of ZoomControl with matching height and the shared fit icon (FR-MAP-017).
      const zoomControl = must(
        container.querySelector<HTMLElement>('.map-card-zoom'),
        'zoom control',
      )
      const zoomRect = zoomControl.getBoundingClientRect()
      const fitRect = fitBtn.getBoundingClientRect()
      expect(fitRect.left).toBeGreaterThanOrEqual(zoomRect.right)
      expect(
        Math.abs(
          (fitRect.top + fitRect.bottom) / 2 -
            (zoomRect.top + zoomRect.bottom) / 2,
        ),
      ).toBeLessThanOrEqual(1)
      expect(fitBtn.querySelector('svg path')?.getAttribute('d')).toBe(
        'M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10',
      )
      expect(fitBtn.querySelector('.map-recenter-key')?.textContent).toBe('F')
      expect(fitBtn.getAttribute('aria-keyshortcuts')).toBe('f')

      // Fit all pins button triggers fitBounds again and enters the map card.
      mapInstance.fitBounds.mockClear()
      await userEvent.click(fitBtn)
      expect(mapInstance.fitBounds).toHaveBeenCalled()

      // Pressing F while entered also fits all pins (FR-MAP-017).
      mapInstance.fitBounds.mockClear()
      await userEvent.keyboard('f')
      expect(mapInstance.fitBounds).toHaveBeenCalled()

      // Unified SVG teardrop pin carries continuous --page border and teardrop selection ring (FR-MAP-028).
      const pinShape = must(
        container.querySelector<SVGSVGElement>('.map-pin-shape'),
        'unified teardrop pin svg',
      )
      expect(pinShape.querySelector('.map-pin-border')).not.toBeNull()
      expect(pinShape.querySelector('.map-pin-selection-ring')).not.toBeNull()
      expect(pinShape.querySelector('.map-pin-fill')).not.toBeNull()

      // Entered focus ring and viewport follow themed --radius-lg concentrically across all four corners (FR-MAP-018).
      card.style.setProperty('--radius-lg', '18px')
      expect(getComputedStyle(viewport).borderRadius).toBe('17px')
      expect(getComputedStyle(card, '::after').borderRadius).toBe('17px')
      card.style.removeProperty('--radius-lg')

      // Reactive basemap theme switching via --map-style token (FR-MAP-012, FR-MAP-040).
      mapInstance.setStyle.mockClear()
      card.style.setProperty('--map-style', 'liberty')
      await waitFor(() => {
        expect(mapInstance.setStyle).toHaveBeenCalledWith(
          'https://tiles.openfreemap.org/styles/liberty',
        )
      })
      card.style.removeProperty('--map-style')
      await waitFor(() => {
        expect(mapInstance.setStyle).toHaveBeenCalledWith(
          'https://tiles.openfreemap.org/styles/positron',
        )
      })

      // Live adoptedStyleSheets theme & option palette updates react without remounting (FR-MAP-040).
      mapInstance.setPaintProperty.mockClear()
      setThemePreview(
        {
          schema: 'planrs:theme@1',
          id: 'test.live-map-palette',
          name: 'Live Map Palette',
          version: '1.0.0',
          schemes: 'both',
          variants: {
            light: {
              tokens: {
                '--map-style': 'positron',
                '--map-bg': '#edf3fc',
                '--map-water': '#94d5f4',
              },
            },
            dark: {
              tokens: {
                '--map-style': 'dark',
                '--map-bg': '#101726',
                '--map-water': '#15325e',
              },
            },
          },
          options: [
            {
              key: 'palette',
              label: 'Palette',
              kind: 'choice',
              default: 'aurora',
              choices: [
                { value: 'aurora', label: 'Aurora' },
                {
                  value: 'sunset',
                  label: 'Sunset',
                  light_tokens: { '--map-bg': '#fbf2ee', '--map-water': '#dfc3e3' },
                },
              ],
            },
          ],
        },
        { palette: 'aurora' },
      )
      await waitFor(() => {
        expect(mapInstance.setPaintProperty).toHaveBeenCalledWith(
          'background',
          'background-color',
          '#edf3fc',
        )
        expect(mapInstance.setPaintProperty).toHaveBeenCalledWith(
          'water',
          'fill-color',
          '#94d5f4',
        )
      })

      mapInstance.setPaintProperty.mockClear()
      setThemePreview(
        {
          schema: 'planrs:theme@1',
          id: 'test.live-map-palette',
          name: 'Live Map Palette',
          version: '1.0.0',
          schemes: 'both',
          variants: {
            light: {
              tokens: {
                '--map-style': 'positron',
                '--map-bg': '#edf3fc',
                '--map-water': '#94d5f4',
              },
            },
          },
          options: [
            {
              key: 'palette',
              label: 'Palette',
              kind: 'choice',
              default: 'aurora',
              choices: [
                { value: 'aurora', label: 'Aurora' },
                {
                  value: 'sunset',
                  label: 'Sunset',
                  light_tokens: { '--map-bg': '#fbf2ee', '--map-water': '#dfc3e3' },
                },
              ],
            },
          ],
        },
        { palette: 'sunset' },
      )
      await waitFor(() => {
        expect(mapInstance.setPaintProperty).toHaveBeenCalledWith(
          'background',
          'background-color',
          '#fbf2ee',
        )
        expect(mapInstance.setPaintProperty).toHaveBeenCalledWith(
          'water',
          'fill-color',
          '#dfc3e3',
        )
      })
      clearThemePreview()

      // Forced Colors Mode pairs .map-pin-glyph with .map-pin-shape (FR-MAP-028).
      if (/Chrome|Chromium/i.test(navigator.userAgent)) {
        const session = cdp() as unknown as {
          send: (method: string, params: object) => Promise<unknown>
        }
        try {
          await session.send('Emulation.setEmulatedMedia', {
            features: [{ name: 'forced-colors', value: 'active' }],
          })
          const pinGlyph = card.querySelector<HTMLElement>('.map-pin-glyph')
          expect(pinGlyph).not.toBeNull()
          expect(getComputedStyle(pinShape).forcedColorAdjust).toBe('none')
          expect(getComputedStyle(pinGlyph!).forcedColorAdjust).toBe('none')
        } finally {
          await session.send('Emulation.setEmulatedMedia', {
            features: [{ name: 'forced-colors', value: 'none' }],
          })
        }
      }

      // Expand fills the entire Chromium viewport and calls map.resize().
      mapInstance.resize.mockClear()
      await userEvent.click(expandBtn)
      await waitFor(() => {
        expect(card.classList.contains('expanded')).toBe(true)
        const rect = card.getBoundingClientRect()
        expect(Math.round(rect.width)).toBe(window.innerWidth)
        expect(Math.round(rect.height)).toBe(window.innerHeight)
      })
      expect(mapInstance.resize).toHaveBeenCalled()

      // Escape collapses full screen (and persistent manual popovers never block it).
      const manualNotice = document.createElement('section')
      manualNotice.setAttribute('popover', 'manual')
      document.body.append(manualNotice)
      manualNotice.showPopover?.()
      try {
        await userEvent.keyboard('{Escape}')
        await waitFor(() =>
          expect(card.classList.contains('expanded')).toBe(false),
        )
      } finally {
        manualNotice.remove()
      }

      // First map interaction collapsed the attribution control (FR-MAP-023).
      expect(attrib.open).toBe(false)

      // Regression checks:
      // 1. `.map-card` has no `container-type: inline-size` so `position: fixed` popups
      //    (like MapLinkPanel / PopupForm) are positioned against the viewport, never clipped.
      expect(getComputedStyle(card).containerType).toBe('normal')

      // 2. Selecting a pin preserves MapLibre's `.maplibregl-marker` class and does not
      //    force `position: relative` over MapLibre's absolute marker positioning.
      const markerStyle = document.createElement('style')
      markerStyle.textContent = '.maplibregl-marker { position: absolute; top: 0; left: 0; }'
      document.head.append(markerStyle)
      try {
        const amsPin = must(
          container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${PIN_AMS.id}"]`,
          ),
          'Amsterdam pin marker',
        )
        await userEvent.click(amsPin)
        expect(amsPin.classList.contains('maplibregl-marker')).toBe(true)
        expect(amsPin.classList.contains('selected')).toBe(true)
        expect(getComputedStyle(amsPin).position).toBe('absolute')

        // 3. `.map-panel` button rules win over `canvas.css` (non-transparent chip background).
        const iconChoice = must(
          container.querySelector<HTMLButtonElement>(
            '.map-panel button.map-icon-choice[data-map-icon="coffee"]',
          ),
          'coffee icon button',
        )
        expect(getComputedStyle(iconChoice).backgroundColor).not.toBe(
          'rgba(0, 0, 0, 0)',
        )
        const actionBtn = must(
          container.querySelector<HTMLButtonElement>(
            '.map-panel .map-panel-actions > button',
          ),
          'panel action button',
        )
        expect(getComputedStyle(actionBtn).borderTopWidth).toBe('1px')
        expect(getComputedStyle(actionBtn).backgroundColor).not.toBe(
          'rgba(0, 0, 0, 0)',
        )

        // 4. Short resized map (`height: 160px`) still renders a visible scrollable `.map-panel`.
        cleanup()
        const shortRender = render(MapBlock, {
          props: {
            sectionId: 'map-browser-short',
            objects: [PIN_AMS] as MapObject[],
            height: 160,
            canWrite: true,
            networkOnline: true,
          },
        })
        await waitFor(() =>
          expect(
            shortRender.container.querySelector(
              `[data-map-pin-id="${PIN_AMS.id}"]`,
            ),
          ).not.toBeNull(),
        )
        await userEvent.click(
          must(
            shortRender.container.querySelector<HTMLButtonElement>(
              `[data-map-pin-id="${PIN_AMS.id}"]`,
            ),
            'short map pin',
          ),
        )
        const shortPanel = must(
          shortRender.container.querySelector<HTMLElement>('.map-panel'),
          'short map panel',
        )
        expect(shortPanel.getBoundingClientRect().height).toBeGreaterThanOrEqual(
          80,
        )
      } finally {
        markerStyle.remove()
      }

      expect(consoleErrors).toEqual([])
    } finally {
      console.error = origError
    }
  })

  // FR-MAP-036, FR-MAP-037, FR-MAP-048, FR-MAP-049
  it('anchors the map tool preset popup below the active toolbar button, closes on 3rd press keeping settings, resets tools on outside click, and renders larger pin icons', async () => {
    const outside = document.createElement('p')
    outside.textContent = 'Outside map paragraph'
    outside.style.margin = '16px'
    document.body.prepend(outside)
    const markerStyle = document.createElement('style')
    markerStyle.textContent =
      '.maplibregl-marker { position: absolute; top: 0; left: 0; }'
    document.head.append(markerStyle)

    try {
      const emojiPin: MapPinObject = { ...PIN_RTM, icon: '☕' }
      const oncreatepin = vi.fn(async () => null)
      const { container } = render(MapBlock, {
        props: {
          sectionId: 'map-browser-popups',
          objects: [PIN_AMS, emojiPin] as MapObject[],
          height: 220,
          canWrite: true,
          networkOnline: true,
          oncreatepin,
        },
      })
      await waitFor(() => expect(mockMaps).toHaveLength(1))
      const mapCard = must(
        container.querySelector<HTMLElement>('.map-card'),
        'map card',
      )
      const mapSurface = must(
        container.querySelector<HTMLElement>('.map-surface'),
        'map surface',
      )
      const toolbar = must(
        container.querySelector<HTMLElement>('.map-toolbar'),
        'map toolbar',
      )
      const fitReveal = must(
        container.querySelector<HTMLElement>('.map-fit-reveal'),
        'map fit reveal',
      )
      const zoomIsland = must(
        container.querySelector<HTMLElement>('.map-card-zoom'),
        'map zoom control',
      )

      // FR-MAP-039: toolbar and Fit stay hidden until focus while Zoom remains visible.
      expect(getComputedStyle(toolbar).opacity).toBe('0')
      expect(getComputedStyle(toolbar).pointerEvents).toBe('none')
      expect(getComputedStyle(fitReveal).opacity).toBe('0')
      expect(fitReveal.getBoundingClientRect().width).toBeLessThanOrEqual(1)
      expect(zoomIsland.getBoundingClientRect().width).toBeGreaterThan(40)

      // Focusing the map reveals toolbar and Fit.
      mapSurface.focus()
      await waitFor(() => {
        expect(getComputedStyle(toolbar).pointerEvents).toBe('auto')
        expect(fitReveal.getBoundingClientRect().width).toBeGreaterThan(20)
      })

      const pinBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="pin"]'),
        'pin tool button',
      )

      // 1st click selects Pin using last preset; popup remains closed.
      await userEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()

      // 2nd click opens the anchored preset popup directly below the Pin button.
      await userEvent.click(pinBtn)
      const panel = must(
        container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
        'anchored map preset panel',
      )
      const panelStyle = getComputedStyle(panel)
      expect(panelStyle.position).toBe('fixed')
      // Inline preset popup stays below the sticky topbar (--z-topbar: 5).
      expect(Number(panelStyle.zIndex)).toBeLessThan(5)

      const btnRect = pinBtn.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      expect(panelRect.top).toBeGreaterThanOrEqual(btnRect.bottom - 1)
      expect(panelRect.top - btnRect.bottom).toBeLessThanOrEqual(24)
      expect(panelRect.left).toBeGreaterThanOrEqual(0)
      expect(panelRect.right).toBeLessThanOrEqual(window.innerWidth + 1)
      expect(panelRect.height).toBeGreaterThanOrEqual(160)
      const btnCenter = btnRect.left + btnRect.width / 2
      const panelCenter = panelRect.left + panelRect.width / 2
      expect(Math.abs(panelCenter - btnCenter)).toBeLessThanOrEqual(
        panelRect.width / 2 + 12,
      )

      // Choose Green color and click Pin a 3rd time to close keeping settings.
      const greenSwatch = must(
        panel.querySelector<HTMLButtonElement>(
          'button[aria-label="Color green"]',
        ),
        'green color swatch',
      )
      await userEvent.click(greenSwatch)
      await userEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()

      // Reopen to verify Green remained selected, then click outside card to dismiss.
      await userEvent.click(pinBtn)
      const reopened = must(
        container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
        'reopened map preset panel',
      )
      expect(
        reopened
          .querySelector<HTMLButtonElement>('button[aria-label="Color green"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true')
      await userEvent.click(outside)
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      // FR-MAP-048: clicking outside resets Pin tool to Select while hiding toolbar.
      const selectBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="select"]'),
        'select tool button',
      )
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
      mockMaps[0]?.__emit('click', {
        lngLat: { lng: 4.9, lat: 52.37 },
        point: { x: 180, y: 120 },
        originalEvent: new MouseEvent('click'),
      })
      expect(oncreatepin).not.toHaveBeenCalled()

      // FR-MAP-049: curated vector pin SVG renders at 20x20 with refined thinner
      // stroke weight and emoji glyph at 18px inside 28px head.
      const vectorSvg = must(
        container.querySelector<SVGSVGElement>(
          `[data-map-pin-id="${PIN_AMS.id}"] .map-pin-glyph svg`,
        ),
        'vector pin icon svg',
      )
      const vectorRect = vectorSvg.getBoundingClientRect()
      expect(Math.round(vectorRect.width)).toBe(20)
      expect(Math.round(vectorRect.height)).toBe(20)
      expect(Number.parseFloat(getComputedStyle(vectorSvg).strokeWidth)).toBeCloseTo(
        1.1,
        2,
      )
      const emojiGlyph = must(
        container.querySelector<HTMLElement>(
          `[data-map-pin-id="${PIN_RTM.id}"] .map-pin-glyph.is-emoji`,
        ),
        'emoji pin glyph',
      )
      expect(getComputedStyle(emojiGlyph).fontSize).toBe('18px')

      // FR-MAP-038: open anchored pin inspector, verify fixed z-index > entered focus border,
      // frosted glass backdrop-filter, and dismissal when user moves the viewport.
      mapCard.style.setProperty('--popover-backdrop', 'blur(28px) saturate(190%)')
      mapSurface.focus()
      const pinMarker = must(
        container.querySelector<HTMLButtonElement>(
          `[data-map-pin-id="${PIN_AMS.id}"]`,
        ),
        'amsterdam pin marker',
      )
      await userEvent.click(pinMarker)
      const selectionPanel = must(
        container.querySelector<HTMLElement>('.map-panel.selection-panel'),
        'pin selection inspector panel',
      )
      const selStyle = getComputedStyle(selectionPanel)
      const focusAfterZ = Number(getComputedStyle(mapCard, '::after').zIndex)
      expect(selStyle.position).toBe('fixed')
      expect(Number(selStyle.zIndex)).toBeGreaterThan(focusAfterZ)
      expect(Number(selStyle.zIndex)).toBeLessThan(5)
      expect(selStyle.backdropFilter).toContain('blur(28px)')

      // Manual viewport drag closes the open pin inspector (FR-MAP-038).
      mockMaps[0]?.__emit('dragstart')
      await waitFor(() => {
        expect(container.querySelector('.map-panel.selection-panel')).toBeNull()
      })

      // Reopen and verify outside click also dismisses it.
      await userEvent.click(pinMarker)
      expect(container.querySelector('.map-panel.selection-panel')).not.toBeNull()
      await userEvent.click(outside)
      expect(container.querySelector('.map-panel.selection-panel')).toBeNull()
      mapCard.style.removeProperty('--popover-backdrop')
    } finally {
      outside.remove()
      markerStyle.remove()
    }
  })

  // FR-MAP-041–045 (DR-0107), FR-MAP-047: Layers trigger sits beside Fit in the
  // bottom-left controls island, opens MapDisplayPopover without clipping Reset
  // display on desktop, preserves scrolling inside the popover, centers toolbar
  // and unplaced-pins wrapper without translateX(-50%) so anchored popups align,
  // and omits redundant shortcut suffixes from keycap button tooltips.
  it('opens MapDisplayPopover from the bottom-left Layers button without clipping Reset display and anchors toolbar/unplaced popups (FR-MAP-041–045, FR-MAP-047)', async () => {
    await page.viewport(1280, 900)
    const unplacedPin: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-00000000a009'),
      kind: 'pin',
      coordinates: null,
      coordinatesStatus: 'waiting',
      name: 'Unplaced HQ',
      icon: 'pin',
      color: 'orange',
      links: {},
      locked: [],
    }
    const host = document.createElement('div')
    host.style.cssText = 'margin: 0 240px; width: 640px;'
    document.body.append(host)
    const ondisplaychange = vi.fn()
    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-display',
          objects: [PIN_AMS, unplacedPin],
          display: {
            ...DEFAULT_MAP_DISPLAY,
            basemap: 'detailed',
            scale: 'metric',
          },
          canWrite: true,
          networkOnline: true,
          ondisplaychange,
        },
      })

      await waitFor(() => expect(mockMaps.length).toBe(1))
      const mapCard = must(
        container.querySelector<HTMLElement>('.map-card'),
        'map card',
      )
      const mapSurface = must(
        container.querySelector<HTMLElement>('.map-surface'),
        'map surface',
      )
      mapSurface.focus()

      const fitBtn = must(
        mapCard.querySelector<HTMLButtonElement>('.map-card-recenter-btn:not(.map-card-layers-btn)'),
        'fit button',
      )
      const layersBtn = must(
        mapCard.querySelector<HTMLButtonElement>('button[aria-label="Map layers"]'),
        'layers button',
      )
      await waitFor(() => {
        const fitRect = fitBtn.getBoundingClientRect()
        const layersRect = layersBtn.getBoundingClientRect()
        expect(fitRect.width).toBeGreaterThan(20)
        expect(layersRect.left).toBeGreaterThanOrEqual(fitRect.right - 1)
      })

      await userEvent.click(layersBtn)
      const popover = must(
        container.querySelector<HTMLElement>('.map-display-popover'),
        'map display popover',
      )
      const resetBtn = must(
        popover.querySelector<HTMLButtonElement>('.map-display-reset'),
        'reset display button',
      )
      const popRect = popover.getBoundingClientRect()
      const resetRect = resetBtn.getBoundingClientRect()
      expect(resetRect.bottom).toBeLessThanOrEqual(popRect.bottom + 1)
      expect(popRect.bottom).toBeLessThanOrEqual(window.innerHeight)
      expect(popRect.top).toBeGreaterThanOrEqual(0)

      // Wheel inside popover must neither dismiss it nor trigger map zoom.
      const wheelEvent = new WheelEvent('wheel', {
        deltaY: 60,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      popover.dispatchEvent(wheelEvent)
      expect(container.querySelector('.map-display-popover')).not.toBeNull()

      // FR-MAP-047: map toolbar and unplaced-pins wrapper center without a
      // horizontal transform, anchored popups align directly to their triggers,
      // and keycap buttons expose aria-keyshortcuts without redundant title suffixes.
      await userEvent.keyboard('{Escape}')
      const mapToolbar = must(
        mapCard.querySelector<HTMLElement>('.map-toolbar'),
        'map toolbar',
      )
      await expect.poll(() => getComputedStyle(mapToolbar).transform).toBe('none')
      expect(fitBtn.getAttribute('title')).toBe('Fit all pins')
      expect(fitBtn.getAttribute('aria-keyshortcuts')).toBe('f')
      expect(layersBtn.getAttribute('title')).toBe('Map layers')
      expect(layersBtn.getAttribute('aria-keyshortcuts')).toBe('m')
      const mapToolButtons = [
        ...mapToolbar.querySelectorAll<HTMLButtonElement>('.map-tool'),
      ]
      for (const btn of mapToolButtons) {
        expect(btn.getAttribute('title') ?? '').not.toContain('—')
        expect(btn.getAttribute('aria-keyshortcuts')).toBeTruthy()
      }

      // 2nd click on Pin opens Next pin centered directly beneath the Pin button.
      const pinBtn = must(
        mapToolbar.querySelector<HTMLButtonElement>('[data-map-tool="pin"]'),
        'pin tool button',
      )
      await userEvent.click(pinBtn)
      await userEvent.click(pinBtn)
      const presetPanel = await waitFor(() =>
        must(
          container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
          'map preset panel',
        ),
      )
      const pinRect = pinBtn.getBoundingClientRect()
      const presetRect = presetPanel.getBoundingClientRect()
      expect(
        Math.abs(
          presetRect.left +
            presetRect.width / 2 -
            (pinRect.left + pinRect.width / 2),
        ),
      ).toBeLessThanOrEqual(16)
      expect(presetRect.top).toBeGreaterThanOrEqual(pinRect.bottom - 1)
      await userEvent.keyboard('{Escape}')

      // Unplaced pins wrapper centers without transform and opens its FloatingMenu
      // anchored via CSS directly above the pill trigger.
      const unplacedWrap = must(
        mapCard.querySelector<HTMLElement>('.map-unplaced-wrap'),
        'unplaced wrap',
      )
      expect(getComputedStyle(unplacedWrap).transform).toBe('none')
      const unplacedPill = must(
        unplacedWrap.querySelector<HTMLButtonElement>('.map-unplaced-pill'),
        'unplaced pill',
      )
      await userEvent.click(unplacedPill)
      const unplacedPopover = await waitFor(() =>
        must(
          container.querySelector<HTMLElement>('.map-unplaced-popover'),
          'unplaced popover',
        ),
      )
      expect(unplacedPopover.dataset.floatingAnchored).toBe('css')
      const pillRect = unplacedPill.getBoundingClientRect()
      const unplacedPopRect = unplacedPopover.getBoundingClientRect()
      expect(
        Math.abs(
          unplacedPopRect.left +
            unplacedPopRect.width / 2 -
            (pillRect.left + pillRect.width / 2),
        ),
      ).toBeLessThanOrEqual(20)
      expect(unplacedPopRect.bottom).toBeLessThanOrEqual(pillRect.top + 1)
    } finally {
      host.remove()
    }
  })
})
