import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { clearThemePreview, setThemePreview } from '@/lib/app/core/theme.svelte'
import { mapObjectId, type SectionId } from '@/lib/models/ids'
import type {
  MapLinkObject,
  MapObject,
  MapPinObject,
} from '@/lib/models/map/map'
import { DEFAULT_MAP_DISPLAY } from '@/lib/models/map/mapDisplay'
import {
  serializeMapObjectsClipboard,
} from '@/lib/editor/pageClipboard'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import MapBlock from './MapBlock.svelte'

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
      this.fitBounds = vi.fn((bounds: [[number, number], [number, number]]) => {
        this.center = {
          lat: (bounds[0][1] + bounds[1][1]) / 2,
          lng: (bounds[0][0] + bounds[1][0]) / 2,
        }
        this.zoom = 13
        this.__emit('move')
        return this
      })
      this.project = vi.fn(([pLng, pLat]: [number, number]) => {
        const w = this.container.clientWidth || 400
        const h = this.container.clientHeight || 320
        return {
          x: w / 2 + (pLng - this.center.lng) * 80,
          y: h / 2 - (pLat - this.center.lat) * 80,
        }
      })
      this.unproject = vi.fn(([x, y]: [number, number]) => {
        const w = this.container.clientWidth || 400
        const h = this.container.clientHeight || 320
        return {
          lat: this.center.lat - (y - h / 2) / 80,
          lng: this.center.lng + (x - w / 2) / 80,
        }
      })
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
    draggable: boolean
    handlers = new Map<string, EventHandler[]>()
    map: {
      container?: HTMLElement
      project?: (coords: [number, number]) => { x: number; y: number }
      unproject?: (pt: [number, number]) => { lat: number; lng: number }
    } | null = null
    dragState: 'inactive' | 'pending' | 'active' = 'inactive'
    onDown: ((e: MouseEvent) => void) | null = null
    onMove: ((e: MouseEvent) => void) | null = null
    onUp: (() => void) | null = null
    anchor: string
    constructor(
      options: {
        element?: HTMLElement
        draggable?: boolean
        anchor?: string
      } = {},
    ) {
      this.el = options.element ?? document.createElement('div')
      this.draggable = Boolean(options.draggable)
      this.anchor = options.anchor ?? 'bottom'
      this.el.classList.add('maplibregl-marker')
    }
    anchorTransform(): string {
      return this.anchor === 'center'
        ? 'translate(-50%, -50%)'
        : 'translate(-50%, -100%)'
    }
    emit(event: string): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler()
      }
    }
    setLngLat = vi.fn(([lng, lat]: [number, number]) => {
      this.lat = lat
      this.lng = lng
      if (this.map?.project) {
        const pos = this.map.project([this.lng, this.lat])
        this.el.style.transform = `${this.anchorTransform()} translate(${Math.round(pos.x)}px, ${Math.round(pos.y)}px)`
      }
      return this
    })
    getLngLat = vi.fn(() => ({ lat: this.lat, lng: this.lng }))
    getElement = vi.fn(() => this.el)
    setDraggable = vi.fn((next: boolean) => {
      this.draggable = Boolean(next)
      return this
    })
    addTo = vi.fn(
      (map: {
        container?: HTMLElement
        project?: (coords: [number, number]) => { x: number; y: number }
        unproject?: (pt: [number, number]) => { lat: number; lng: number }
      }) => {
        this.map = map
        this.el.style.position = 'absolute'
        this.el.style.top = '0'
        this.el.style.left = '0'
        const pos = map.project?.([this.lng, this.lat]) ?? { x: 220, y: 110 }
        this.el.style.transform = `${this.anchorTransform()} translate(${Math.round(pos.x)}px, ${Math.round(pos.y)}px)`
        map.container?.append(this.el)
        const container = map.container
        if (container) {
          this.onMove = (event: MouseEvent) => {
            const rect = container.getBoundingClientRect()
            const x = event.clientX - rect.left
            const y = event.clientY - rect.top
            if (map.unproject) {
              const next = map.unproject([x, y])
              this.lat = next.lat
              this.lng = next.lng
            }
            this.el.style.transform = `translate(-50%, -100%) translate(${Math.round(x)}px, ${Math.round(y)}px)`
            this.el.style.pointerEvents = 'none'
            if (this.dragState === 'pending') {
              this.dragState = 'active'
              this.emit('dragstart')
            }
            this.emit('drag')
          }
          this.onUp = () => {
            this.el.style.pointerEvents = 'auto'
            if (this.onMove)
              container.removeEventListener('mousemove', this.onMove)
            if (this.onUp) container.removeEventListener('mouseup', this.onUp)
            const wasActive = this.dragState === 'active'
            this.dragState = 'inactive'
            if (wasActive) this.emit('dragend')
          }
          this.onDown = (event: MouseEvent) => {
            if (!this.draggable || event.button !== 0) return
            if (!this.el.contains(event.target as Node | null)) return
            event.preventDefault()
            this.dragState = 'pending'
            if (this.onMove)
              container.addEventListener('mousemove', this.onMove)
            if (this.onUp) container.addEventListener('mouseup', this.onUp)
          }
          container.addEventListener('mousedown', this.onDown)
        }
        return this
      },
    )
    remove = vi.fn(() => {
      const container = this.map?.container
      if (container) {
        if (this.onDown) container.removeEventListener('mousedown', this.onDown)
        if (this.onMove) container.removeEventListener('mousemove', this.onMove)
        if (this.onUp) container.removeEventListener('mouseup', this.onUp)
      }
      this.map = null
      this.el.remove()
    })
    on = vi.fn((event: string, handler: EventHandler) => {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
      return this
    })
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
    localStorage.clear()
    mockMaps.length = 0
    setColorSchemeMeta(null)
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
    setColorSchemeMeta(null)
  })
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
    const expandInPage = must(
      mapCard.querySelector<HTMLButtonElement>('.map-card-expand'),
      'expand button in page',
    )
    await userEvent.click(expandInPage)
    await waitFor(() =>
      expect(mapCard.classList.contains('expanded')).toBe(true),
    )
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(mapCard.classList.contains('expanded')).toBe(false),
    )
  })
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
      expect(mapInstance.fitBounds).toHaveBeenCalled()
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
      mapInstance.zoom = 13
      await userEvent.click(zoomInBtn)
      expect(resetZoomBtn.textContent?.trim()).toBe('125%')
      await userEvent.click(resetZoomBtn)
      expect(resetZoomBtn.textContent?.trim()).toBe('100%')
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
      mapInstance.fitBounds.mockClear()
      await userEvent.click(fitBtn)
      expect(mapInstance.fitBounds).toHaveBeenCalled()
      mapInstance.fitBounds.mockClear()
      await userEvent.keyboard('f')
      expect(mapInstance.fitBounds).toHaveBeenCalled()
      const pinShape = must(
        container.querySelector<SVGSVGElement>('.map-pin-shape'),
        'unified teardrop pin svg',
      )
      expect(pinShape.querySelector('.map-pin-border')).not.toBeNull()
      expect(pinShape.querySelector('.map-pin-selection-ring')).not.toBeNull()
      expect(pinShape.querySelector('.map-pin-fill')).not.toBeNull()
      card.style.setProperty('--radius-lg', '18px')
      expect(getComputedStyle(viewport).borderRadius).toBe('17px')
      expect(getComputedStyle(card, '::after').borderRadius).toBe('17px')
      card.style.removeProperty('--radius-lg')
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
                  light_tokens: {
                    '--map-bg': '#fbf2ee',
                    '--map-water': '#dfc3e3',
                  },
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
                  light_tokens: {
                    '--map-bg': '#fbf2ee',
                    '--map-water': '#dfc3e3',
                  },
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
      mapInstance.resize.mockClear()
      await userEvent.click(expandBtn)
      await waitFor(() => {
        expect(card.classList.contains('expanded')).toBe(true)
        const rect = card.getBoundingClientRect()
        expect(Math.round(rect.width)).toBe(window.innerWidth)
        expect(Math.round(rect.height)).toBe(window.innerHeight)
      })
      expect(mapInstance.resize).toHaveBeenCalled()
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
      expect(attrib.open).toBe(false)
      expect(getComputedStyle(card).containerType).toBe('normal')
      const markerStyle = document.createElement('style')
      markerStyle.textContent =
        '.maplibregl-marker { position: absolute; top: 0; left: 0; }'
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
        expect(
          shortPanel.getBoundingClientRect().height,
        ).toBeGreaterThanOrEqual(80)
      } finally {
        markerStyle.remove()
      }

      expect(consoleErrors).toEqual([])
    } finally {
      console.error = origError
    }
  })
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
      expect(getComputedStyle(toolbar).opacity).toBe('0')
      expect(getComputedStyle(toolbar).pointerEvents).toBe('none')
      expect(getComputedStyle(fitReveal).opacity).toBe('0')
      expect(fitReveal.getBoundingClientRect().width).toBeLessThanOrEqual(1)
      expect(zoomIsland.getBoundingClientRect().width).toBeGreaterThan(40)
      mapSurface.focus()
      await waitFor(() => {
        expect(getComputedStyle(toolbar).pointerEvents).toBe('auto')
        expect(fitReveal.getBoundingClientRect().width).toBeGreaterThan(20)
      })

      const pinBtn = must(
        container.querySelector<HTMLButtonElement>('[data-map-tool="pin"]'),
        'pin tool button',
      )
      await userEvent.click(pinBtn)
      expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
      expect(pinBtn.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('.map-panel.tool-preset-panel')).toBeNull()
      await userEvent.click(pinBtn)
      const panel = must(
        container.querySelector<HTMLElement>('.map-panel.tool-preset-panel'),
        'anchored map preset panel',
      )
      const panelStyle = getComputedStyle(panel)
      expect(panelStyle.position).toBe('fixed')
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
      const vectorSvg = must(
        container.querySelector<SVGSVGElement>(
          `[data-map-pin-id="${PIN_AMS.id}"] .map-pin-glyph svg`,
        ),
        'vector pin icon svg',
      )
      const vectorRect = vectorSvg.getBoundingClientRect()
      expect(Math.round(vectorRect.width)).toBe(20)
      expect(Math.round(vectorRect.height)).toBe(20)
      expect(
        Number.parseFloat(getComputedStyle(vectorSvg).strokeWidth),
      ).toBeCloseTo(1.1, 2)
      const emojiGlyph = must(
        container.querySelector<HTMLElement>(
          `[data-map-pin-id="${PIN_RTM.id}"] .map-pin-glyph.is-emoji`,
        ),
        'emoji pin glyph',
      )
      expect(getComputedStyle(emojiGlyph).fontSize).toBe('18px')
      mapCard.style.setProperty(
        '--popover-backdrop',
        'blur(28px) saturate(190%)',
      )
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
      const mapHeightHandle = must(
        container.querySelector<HTMLElement>('.map-height-handle'),
        'map height handle',
      )
      const mapLayoutControl = must(
        container.querySelector<HTMLElement>('.map-layout-control'),
        'map layout control',
      )
      expect(selStyle.position).toBe('fixed')
      expect(Number(selStyle.zIndex)).toBeGreaterThan(focusAfterZ)
      expect(Number(selStyle.zIndex)).toBeGreaterThan(
        Number(getComputedStyle(mapHeightHandle).zIndex),
      )
      expect(Number(selStyle.zIndex)).toBeGreaterThan(
        Number(getComputedStyle(mapLayoutControl).zIndex),
      )
      for (const handle of container.querySelectorAll<HTMLElement>(
        '.block-resize-handle',
      )) {
        expect(Number(selStyle.zIndex)).toBeGreaterThan(
          Number(getComputedStyle(handle).zIndex),
        )
      }
      expect(Number(selStyle.zIndex)).toBeLessThan(5)
      expect(selStyle.backdropFilter).toContain('blur(28px)')
      mockMaps[0]?.__emit('dragstart')
      await waitFor(() => {
        expect(container.querySelector('.map-panel.selection-panel')).toBeNull()
      })
      await userEvent.click(pinMarker)
      expect(
        container.querySelector('.map-panel.selection-panel'),
      ).not.toBeNull()
      await userEvent.click(outside)
      expect(container.querySelector('.map-panel.selection-panel')).toBeNull()
      mapCard.style.removeProperty('--popover-backdrop')
    } finally {
      outside.remove()
      markerStyle.remove()
    }
  })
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
        mapCard.querySelector<HTMLButtonElement>(
          '.map-card-recenter-btn:not(.map-card-layers-btn)',
        ),
        'fit button',
      )
      const layersBtn = must(
        mapCard.querySelector<HTMLButtonElement>(
          'button[aria-label="Map layers"]',
        ),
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
      const wheelEvent = new WheelEvent('wheel', {
        deltaY: 60,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      popover.dispatchEvent(wheelEvent)
      expect(container.querySelector('.map-display-popover')).not.toBeNull()
      await userEvent.keyboard('{Escape}')
      const mapToolbar = must(
        mapCard.querySelector<HTMLElement>('.map-toolbar'),
        'map toolbar',
      )
      await expect
        .poll(() => getComputedStyle(mapToolbar).transform)
        .toBe('none')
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

  it('defers MapLibre mounting below the fold until scrolled near the viewport and virtualizes far off-screen pins in Chromium', async () => {
    await page.viewport(1280, 720)
    const pinTokyo: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-00000000a099'),
      kind: 'pin',
      coordinates: { lat: 35.6762, lng: 139.6503 },
      coordinatesStatus: 'resolved',
      name: 'Tokyo',
      icon: 'pin',
      color: 'red',
      links: {},
      locked: [],
    }
    const host = document.createElement('div')
    host.style.cssText = 'padding-top: 2600px; width: 640px;'
    document.body.append(host)
    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-virtual',
          objects: [PIN_AMS, PIN_RTM, pinTokyo, LINK_INTERCITY],
          height: 320,
          canWrite: true,
          networkOnline: true,
        },
      })

      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(mockMaps).toHaveLength(0)

      const slot = must(
        container.querySelector<HTMLElement>('.map-card-slot'),
        'map card slot',
      )
      slot.scrollIntoView()

      await waitFor(() => expect(mockMaps).toHaveLength(1))
      const map = must(mockMaps[0], 'lazy mounted map')
      map.__emit('dragstart')
      map.center = { lat: 52.3702, lng: 4.8952 }
      map.zoom = 13
      map.__emit('moveend')

      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-pin-id="${PIN_AMS.id}"]`),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-map-pin-id="${pinTokyo.id}"]`),
        ).toBeNull()
      })
    } finally {
      window.scrollTo(0, 0)
      host.remove()
    }
  })

  it('keeps the pin context menu open after lifting a touch hold and lets the user tap Properties', async () => {
    await page.viewport(800, 600)
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const toFrame = (cx: number, cy: number) => {
      const frame = window.frameElement?.getBoundingClientRect()
      const scale =
        frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
      return {
        x: Math.round((frame?.left ?? 0) + cx * scale),
        y: Math.round((frame?.top ?? 0) + cy * scale),
      }
    }
    const host = document.createElement('div')
    host.style.cssText = 'width: 640px; padding: 16px;'
    document.body.append(host)
    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-touch-menu',
          objects: [PIN_AMS, PIN_RTM],
          height: 360,
          canWrite: true,
          networkOnline: true,
        },
      })

      const pin = await waitFor(() =>
        must(
          container.querySelector<HTMLElement>(
            `[data-map-pin-id="${PIN_AMS.id}"]`,
          ),
          'amsterdam pin',
        ),
      )
      const box = pin.getBoundingClientRect()
      const cx = box.left + box.width / 2
      const cy = box.top + box.height / 2
      const holdPt = toFrame(cx, cy)

      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...holdPt, id: 1 }],
      })
      pin.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: cx,
          clientY: cy,
        }),
      )

      const menu = await waitFor(() => {
        const el = container.querySelector<HTMLElement>('.map-menu')
        if (!el?.matches(':popover-open')) {
          throw new Error('map context menu did not open while held')
        }
        return el
      })

      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(menu.matches(':popover-open')).toBe(true)
      expect(container.querySelector('.map-panel')).toBeNull()

      const propsBtn = must(
        menu.querySelector<HTMLButtonElement>('[role="menuitem"]'),
        'Properties item',
      )
      const btnBox = propsBtn.getBoundingClientRect()
      const tapPt = toFrame(
        btnBox.left + btnBox.width / 2,
        btnBox.top + btnBox.height / 2,
      )
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...tapPt, id: 2 }],
      })
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })

      await waitFor(() => {
        expect(container.querySelector('.map-panel')).not.toBeNull()
        expect(container.querySelector('.map-menu')).toBeNull()
      })
    } finally {
      await session
        .send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        })
        .catch(() => undefined)
      host.remove()
    }
  })

  it('recovers from outside-container pin drag release and commits subsequent connected pin drag without snap-back', async () => {
    if (!/Chrome|Chromium/i.test(navigator.userAgent)) return
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const toFrame = (cx: number, cy: number) => {
      const frame = window.frameElement?.getBoundingClientRect()
      const scale =
        frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
      return {
        x: Math.round((frame?.left ?? 0) + cx * scale),
        y: Math.round((frame?.top ?? 0) + cy * scale),
      }
    }
    const pinWest: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001701'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 3.5 },
      coordinatesStatus: 'resolved',
      name: 'West',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }
    const pinEast: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001702'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 6.5 },
      coordinatesStatus: 'resolved',
      name: 'East',
      icon: 'pin',
      color: 'red',
      links: {},
      locked: [],
    }
    const pinSouth: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000001703'),
      kind: 'pin',
      coordinates: { lat: 51.4, lng: 5.0 },
      coordinatesStatus: 'resolved',
      name: 'South',
      icon: 'pin',
      color: 'green',
      links: {},
      locked: [],
    }
    const linkWestEast: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000002701'),
      kind: 'link',
      start: pinWest.id,
      end: pinEast.id,
      name: 'Cross',
      color: 'blue',
      stroke_style: 'dashed',
      arrow: 'end',
      links: {},
      locked: [],
    }
    const host = document.createElement('div')
    host.style.cssText = 'width: 720px; padding: 64px 16px 16px 64px;'
    document.body.append(host)
    let currentObjects: MapObject[] = [pinWest, pinEast, pinSouth, linkWestEast]
    const committedIds: string[] = []
    let rerenderMap:
      | ((props: Record<string, unknown>) => Promise<void>)
      | null = null
    const handleChange = (
      changes: ReadonlyArray<{
        id: string
        values: { coordinates?: { lat: number; lng: number } }
      }>,
    ) => {
      for (const change of changes) {
        committedIds.push(change.id)
        if (change.values.coordinates) {
          currentObjects = currentObjects.map((obj) =>
            obj.id === change.id && obj.kind === 'pin'
              ? { ...obj, coordinates: change.values.coordinates ?? null }
              : obj,
          )
        }
      }
      void rerenderMap?.({
        sectionId: 'map-browser-outside-drag',
        objects: currentObjects,
        height: 360,
        canWrite: true,
        networkOnline: true,
        onchange: handleChange,
      })
    }
    try {
      const { container, rerender } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-outside-drag',
          objects: currentObjects,
          height: 360,
          canWrite: true,
          networkOnline: true,
          onchange: handleChange,
        },
      })
      rerenderMap = rerender

      const waitPin = (id: string) =>
        waitFor(() =>
          must(
            container.querySelector<HTMLElement>(`[data-map-pin-id="${id}"]`),
            `pin ${id}`,
          ),
        )

      const westPin0 = await waitPin(pinWest.id)
      const eastPin0 = await waitPin(pinEast.id)
      await waitFor(() =>
        expect(
          container.querySelector(`[data-map-link-id="${linkWestEast.id}"]`),
        ).not.toBeNull(),
      )
      const westTransformBefore = westPin0.style.transform
      const eastTransformBefore = eastPin0.style.transform

      const wBox = westPin0.getBoundingClientRect()
      const wStart = toFrame(wBox.left + wBox.width / 2, wBox.top + 18)
      const outside = toFrame(4, 4)

      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...wStart,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        clickCount: 1,
        ...wStart,
      })
      for (let step = 1; step <= 5; step += 1) {
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          button: 'left',
          buttons: 1,
          x: Math.round(wStart.x + ((outside.x - wStart.x) * step) / 5),
          y: Math.round(wStart.y + ((outside.y - wStart.y) * step) / 5),
        })
      }
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        clickCount: 1,
        ...outside,
      })
      await new Promise((resolve) => setTimeout(resolve, 120))

      const eastPin1 = await waitPin(pinEast.id)
      const eBox = eastPin1.getBoundingClientRect()
      const eStart = toFrame(eBox.left + eBox.width / 2, eBox.top + 18)
      const eEnd = toFrame(eBox.left + eBox.width / 2 - 40, eBox.top + 18 + 35)

      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...eStart,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        clickCount: 1,
        ...eStart,
      })
      for (let step = 1; step <= 6; step += 1) {
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          button: 'left',
          buttons: 1,
          x: Math.round(eStart.x + ((eEnd.x - eStart.x) * step) / 6),
          y: Math.round(eStart.y + ((eEnd.y - eStart.y) * step) / 6),
        })
      }
      const eastTransformMid = (await waitPin(pinEast.id)).style.transform
      expect(eastTransformMid).not.toBe(eastTransformBefore)

      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        clickCount: 1,
        ...eEnd,
      })
      await new Promise((resolve) => setTimeout(resolve, 160))

      const eastTransformAfter = (await waitPin(pinEast.id)).style.transform
      const westTransformAfter = (await waitPin(pinWest.id)).style.transform
      expect(committedIds).toEqual([pinEast.id])
      expect(eastTransformAfter).not.toBe(eastTransformBefore)
      expect(westTransformAfter).toBe(westTransformBefore)
    } finally {
      host.remove()
    }
  })

  it('keeps cluster badge center stationary on hover without multiplying MapLibre translate', async () => {
    await page.viewport(1280, 900)
    const host = document.createElement('div')
    host.style.width = '760px'
    host.style.margin = '24px auto'
    document.body.append(host)

    const clusterPins: MapPinObject[] = [0, 1, 2, 3].map((i) => ({
      id: mapObjectId(`0190a000-0000-7000-8000-00000000510${i}`),
      kind: 'pin',
      coordinates: { lat: 52.37 + i * 0.02, lng: 4.89 + i * 0.02 },
      coordinatesStatus: 'resolved',
      name: `Cluster Member ${i}`,
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }))
    const farPin: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000005199'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 6.5 },
      coordinatesStatus: 'resolved',
      name: 'East Station',
      icon: 'star',
      color: 'red',
      links: {},
      locked: [],
    }
    const objects: MapObject[] = [...clusterPins, farPin]

    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-cluster-hover',
          objects,
          height: 440,
          canWrite: true,
          networkOnline: true,
        },
      })
      const clusterBtn = await waitFor(() =>
        must(
          container.querySelector<HTMLButtonElement>('.map-cluster-marker'),
          'cluster marker button',
        ),
      )
      expect(clusterBtn.textContent).toBe('4')
      const before = clusterBtn.getBoundingClientRect()
      const beforeCx = before.left + before.width / 2
      const beforeCy = before.top + before.height / 2

      await userEvent.hover(clusterBtn)
      await new Promise((resolve) => setTimeout(resolve, 60))

      const after = clusterBtn.getBoundingClientRect()
      const afterCx = after.left + after.width / 2
      const afterCy = after.top + after.height / 2
      expect(Math.abs(afterCx - beforeCx)).toBeLessThan(0.5)
      expect(Math.abs(afterCy - beforeCy)).toBeLessThan(0.5)
    } finally {
      host.remove()
    }
  })

  it('hides layout gear until focus-within while keeping top-layer menu clickable, and removes rectangular focus outline on teardrop pins', async () => {
    await page.viewport(1280, 900)
    const outside = document.createElement('button')
    outside.type = 'button'
    outside.textContent = 'Outside focus target'
    document.body.prepend(outside)
    const host = document.createElement('div')
    host.style.width = '760px'
    host.style.margin = '24px auto'
    document.body.append(host)

    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-focus-gear',
          objects: [PIN_AMS, PIN_RTM],
          height: 440,
          canWrite: true,
          networkOnline: true,
        },
      })
      const slot = await waitFor(() =>
        must(
          container.querySelector<HTMLElement>('.map-card-slot'),
          'map card slot',
        ),
      )
      const mapSurface = must(
        container.querySelector<HTMLElement>('.map-surface'),
        'map surface',
      )
      const gear = must(
        container.querySelector<HTMLButtonElement>('.block-layout-gear'),
        'layout gear button',
      )
      const pinBtn = await waitFor(() =>
        must(
          container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${PIN_AMS.id}"]`,
          ),
          'amsterdam pin button',
        ),
      )

      outside.focus()
      await waitFor(() => {
        const gearStyle = getComputedStyle(gear)
        expect(gearStyle.opacity).toBe('0')
        expect(gearStyle.pointerEvents).toBe('none')
      })

      mapSurface.focus()
      await waitFor(() => {
        const gearStyle = getComputedStyle(gear)
        expect(gearStyle.opacity).toBe('1')
        expect(gearStyle.pointerEvents).toBe('auto')
      })

      await userEvent.click(gear)
      const menu = await waitFor(() =>
        must(
          document.querySelector<HTMLElement>('.block-layout-menu'),
          'block layout menu',
        ),
      )
      expect(menu.matches(':popover-open')).toBe(true)
      const alignRightBtn = must(
        menu.querySelector<HTMLButtonElement>(
          'button[aria-label="Align right"]',
        ),
        'align right button',
      )
      await userEvent.click(alignRightBtn)
      await waitFor(() => {
        expect(slot.dataset.align).toBe('right')
      })
      await userEvent.keyboard('{Escape}')

      await userEvent.keyboard('{Tab}')
      pinBtn.focus()
      await waitFor(() => {
        expect(document.activeElement).toBe(pinBtn)
        expect(pinBtn.matches(':focus-visible')).toBe(true)
        expect(getComputedStyle(pinBtn).outlineStyle).toBe('none')
        const ring = must(
          pinBtn.querySelector<SVGPathElement>('.map-pin-selection-ring'),
          'pin selection ring',
        )
        expect(getComputedStyle(ring).opacity).toBe('1')
      })

      const dotProbe = document.createElement('button')
      dotProbe.type = 'button'
      dotProbe.className = 'map-pin-marker is-dot'
      host.append(dotProbe)
      dotProbe.focus()
      await waitFor(() => {
        expect(dotProbe.matches(':focus-visible')).toBe(true)
        expect(getComputedStyle(dotProbe).outlineStyle).toBe('none')
        const afterStyle = getComputedStyle(dotProbe, '::after')
        expect(afterStyle.outlineStyle).toBe('solid')
        expect(Number.parseFloat(afterStyle.outlineWidth)).toBeGreaterThanOrEqual(
          2,
        )
      })
      dotProbe.remove()
    } finally {
      outside.remove()
      host.remove()
    }
  })

  it('prevents real DOM bounding-box overlaps on rendered link labels across pins, clusters, and sibling links', async () => {
    await page.viewport(1280, 900)
    const markerStyle = document.createElement('style')
    markerStyle.textContent =
      '.maplibregl-marker { position: absolute; top: 0; left: 0; }'
    document.head.append(markerStyle)
    const host = document.createElement('div')
    host.style.width = '800px'
    host.style.margin = '24px auto'
    document.body.append(host)

    const p1: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000006101'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 3.5 },
      coordinatesStatus: 'resolved',
      name: 'West Hub',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }
    const p2: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000006102'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 6.5 },
      coordinatesStatus: 'resolved',
      name: 'East Hub',
      icon: 'star',
      color: 'green',
      links: {},
      locked: [],
    }
    const p3: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000006103'),
      kind: 'pin',
      coordinates: { lat: 51.4, lng: 3.5 },
      coordinatesStatus: 'resolved',
      name: 'South West',
      icon: 'pin',
      color: 'red',
      links: {},
      locked: [],
    }
    const p4: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000006104'),
      kind: 'pin',
      coordinates: { lat: 51.4, lng: 6.5 },
      coordinatesStatus: 'resolved',
      name: 'South East',
      icon: 'flag',
      color: 'orange',
      links: {},
      locked: [],
    }
    const crossA: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000006201'),
      kind: 'link',
      start: p1.id,
      end: p4.id,
      name: 'AMS-RTM',
      color: 'blue',
      stroke_style: 'solid',
      arrow: 'end',
      links: {},
      locked: [],
    }
    const crossB: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000006202'),
      kind: 'link',
      start: p2.id,
      end: p3.id,
      name: 'BUE-SCL',
      color: 'red',
      stroke_style: 'solid',
      arrow: 'end',
      links: {},
      locked: [],
    }
    const topLink: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000006203'),
      kind: 'link',
      start: p1.id,
      end: p2.id,
      name: 'NYC-LON',
      color: 'teal',
      stroke_style: 'solid',
      arrow: 'end',
      links: {},
      locked: [],
    }

    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-link-cull',
          objects: [p1, p2, p3, p4, crossA, crossB, topLink],
          height: 460,
          display: { ...DEFAULT_MAP_DISPLAY, pinLabels: true },
          canWrite: true,
          networkOnline: true,
        },
      })

      await waitFor(() => {
        const visibleLabels = [
          ...container.querySelectorAll<HTMLButtonElement>('.map-link-label'),
        ].filter((el) => getComputedStyle(el).display !== 'none')
        expect(visibleLabels.length).toBeGreaterThanOrEqual(2)
      })

      const visibleLabels = [
        ...container.querySelectorAll<HTMLButtonElement>('.map-link-label'),
      ].filter((el) => getComputedStyle(el).display !== 'none')
      expect(
        container.querySelector(`[data-map-link-label-id="${crossA.id}"]`),
      ).not.toBeNull()
      expect(
        container.querySelector(`[data-map-link-label-id="${crossB.id}"]`),
      ).toBeNull()

      const rectsOverlap = (a: DOMRect, b: DOMRect) =>
        a.left < b.right &&
        a.right > b.left &&
        a.top < b.bottom &&
        a.bottom > b.top

      const labelRects = visibleLabels.map((el) => el.getBoundingClientRect())
      for (let i = 0; i < labelRects.length; i += 1) {
        const a = labelRects[i]
        if (!a) continue
        for (let j = i + 1; j < labelRects.length; j += 1) {
          const b = labelRects[j]
          if (!b) continue
          expect(rectsOverlap(a, b)).toBe(false)
        }
      }
      const obstacleEls = [
        ...container.querySelectorAll<HTMLElement>(
          '.map-pin-marker, .map-pin-label, .map-cluster-marker',
        ),
      ]
      for (const lblRect of labelRects) {
        for (const obsEl of obstacleEls) {
          expect(rectsOverlap(lblRect, obsEl.getBoundingClientRect())).toBe(
            false,
          )
        }
      }
    } finally {
      markerStyle.remove()
      host.remove()
    }
  })

  it('unmounts cleanly without Svelte state_unsafe_mutation or derived_inert warnings while a pin marker or link label has focus', async () => {
    await page.viewport(1280, 900)
    const host = document.createElement('div')
    host.style.width = '760px'
    host.style.margin = '24px auto'
    document.body.append(host)

    const errors: unknown[] = []
    const warnings: unknown[] = []
    const origError = console.error
    const origWarn = console.warn
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
      origError(...args)
    }
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
      origWarn(...args)
    }
    const onWindowError = (event: ErrorEvent) => {
      errors.push(event.error ?? event.message)
    }
    window.addEventListener('error', onWindowError)

    const pinFirst: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000007100'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 4.89 },
      coordinatesStatus: 'resolved',
      name: 'Cluster Pin 0',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }
    const pinSoloWide: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000007199'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 10.5 },
      coordinatesStatus: 'resolved',
      name: 'Solo Pin',
      icon: 'star',
      color: 'green',
      links: {},
      locked: [],
    }
    const linkToSolo: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000007201'),
      kind: 'link',
      start: pinFirst.id,
      end: pinSoloWide.id,
      name: 'Teardown',
      color: 'indigo',
      stroke_style: 'solid',
      arrow: 'end',
      links: {},
      locked: [],
    }

    try {
      const pinDotA: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000007301'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 4.89 },
        coordinatesStatus: 'resolved',
        name: 'Dot A',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      }
      const pinDotB: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000007302'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 4.91 },
        coordinatesStatus: 'resolved',
        name: 'Dot B',
        icon: 'star',
        color: 'red',
        links: {},
        locked: [],
      }
      const pinDotC: MapPinObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000007303'),
        kind: 'pin',
        coordinates: { lat: 52.37, lng: 4.9 },
        coordinatesStatus: 'resolved',
        name: 'Dot C',
        icon: 'flag',
        color: 'teal',
        links: {},
        locked: [],
      }
      const linkDot: MapLinkObject = {
        id: mapObjectId('0190a000-0000-7000-8000-000000007311'),
        kind: 'link',
        start: pinDotA.id,
        end: pinSoloWide.id,
        name: 'Dot Route',
        color: 'indigo',
        stroke_style: 'solid',
        arrow: 'end',
        links: {},
        locked: [],
      }
      const mapSection: PageSectionEntry = {
        id: 'map:teardown-focus' as SectionId,
        type: 'map',
        height: 440,
      }
      const renderedPin = render(PageSectionsHarness, {
        target: host,
        props: {
          sections: [mapSection],
          newSectionAfterKey: null,
          mapObjects: [pinDotA, pinDotB, pinSoloWide, linkDot],
          networkOnline: true,
        },
      })
      const focusedPin = await waitFor(() =>
        must(
          renderedPin.container.querySelector<HTMLButtonElement>(
            `[data-map-pin-id="${pinDotA.id}"]`,
          ),
          'dot pin marker',
        ),
      )
      focusedPin.focus()
      expect(document.activeElement).toBe(focusedPin)
      await renderedPin.rerender({
        sections: [mapSection],
        newSectionAfterKey: null,
        mapObjects: [pinDotA, pinDotB, pinDotC, pinSoloWide, linkDot],
        networkOnline: true,
      })
      expect(document.activeElement).toBe(focusedPin)
      await renderedPin.rerender({
        sections: [],
        newSectionAfterKey: null,
        mapObjects: [],
        networkOnline: true,
      })
      renderedPin.unmount()

      const renderedLink = render(PageSectionsHarness, {
        target: host,
        props: {
          sections: [mapSection],
          newSectionAfterKey: null,
          mapObjects: [pinFirst, pinSoloWide, linkToSolo],
          networkOnline: true,
        },
      })
      const linkLabel = await waitFor(() =>
        must(
          renderedLink.container.querySelector<HTMLButtonElement>(
            `[data-map-link-label-id="${linkToSolo.id}"]`,
          ),
          'link label button',
        ),
      )
      linkLabel.focus()
      expect(document.activeElement).toBe(linkLabel)
      await renderedLink.rerender({
        sections: [],
        newSectionAfterKey: null,
        mapObjects: [],
        networkOnline: true,
      })
      renderedLink.unmount()

      expect(errors).toEqual([])
      expect(
        warnings.filter((w) => String(w).includes('derived_inert')),
      ).toEqual([])
    } finally {
      window.removeEventListener('error', onWindowError)
      console.error = origError
      console.warn = origWarn
      host.remove()
    }
  })

  it('preserves a culled link label across focus handoff from link group to label button and hides it again on blur away', async () => {
    await page.viewport(1280, 900)
    const outside = document.createElement('button')
    outside.type = 'button'
    outside.textContent = 'Outside focus'
    document.body.prepend(outside)
    const host = document.createElement('div')
    host.style.width = '760px'
    host.style.margin = '24px auto'
    document.body.append(host)

    const pinShortA: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000007401'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 4.89 },
      coordinatesStatus: 'resolved',
      name: 'Short A',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }
    const pinShortB: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000007402'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 5.25 },
      coordinatesStatus: 'resolved',
      name: 'Short B',
      icon: 'star',
      color: 'red',
      links: {},
      locked: [],
    }
    const shortLink: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000007411'),
      kind: 'link',
      start: pinShortA.id,
      end: pinShortB.id,
      name: 'SAO-RIO',
      color: 'indigo',
      stroke_style: 'solid',
      arrow: 'end',
      links: {},
      locked: [],
    }

    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-link-focus-handoff',
          objects: [pinShortA, pinShortB, shortLink],
          height: 440,
          canWrite: true,
          networkOnline: true,
        },
      })

      const linkGroup = await waitFor(() =>
        must(
          container.querySelector<SVGGElement>(
            `[data-map-link-id="${shortLink.id}"]`,
          ),
          'short link group',
        ),
      )
      expect(
        container.querySelector(`[data-map-link-label-id="${shortLink.id}"]`),
      ).toBeNull()

      linkGroup.focus()
      const labelBtn = await waitFor(() =>
        must(
          container.querySelector<HTMLButtonElement>(
            `[data-map-link-label-id="${shortLink.id}"]`,
          ),
          'revealed link label button',
        ),
      )

      labelBtn.focus()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(document.activeElement).toBe(labelBtn)
      expect(
        container.querySelector(`[data-map-link-label-id="${shortLink.id}"]`),
      ).toBe(labelBtn)

      outside.focus()
      await waitFor(() => {
        expect(
          container.querySelector(`[data-map-link-label-id="${shortLink.id}"]`),
        ).toBeNull()
      })
    } finally {
      outside.remove()
      host.remove()
    }
  })

  it('copies, cuts, and pastes selected map pins with Ctrl+C, Ctrl+X, and Ctrl+V inside an outer contenteditable page flow', async () => {
    await page.viewport(960, 680)
    const flow = document.createElement('div')
    flow.contentEditable = 'true'
    const before = document.createElement('p')
    before.textContent = 'Page text before map'
    const host = document.createElement('div')
    host.contentEditable = 'false'
    host.style.cssText = 'width: 680px;'
    flow.append(before, host)
    document.body.prepend(flow)

    const pinA: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-000000007501'),
      kind: 'pin',
      coordinates: { lat: 52.37, lng: 4.89 },
      coordinatesStatus: 'resolved',
      name: 'Amsterdam',
      icon: 'pin',
      color: 'blue',
      links: {},
      locked: [],
    }
    const pasted1 = mapObjectId('0190a000-0000-7000-8000-000000007502')
    const pasted2 = mapObjectId('0190a000-0000-7000-8000-000000007503')
    const payload = serializeMapObjectsClipboard(
      [
        {
          id: pinA.id,
          fields: {
            kind: { type: 'string', value: 'pin' },
            name: { type: 'string', value: 'Amsterdam' },
            coordinates: {
              type: 'map',
              value: { lat: 52.37, lng: 4.89 },
            },
          },
        },
      ],
      'map-browser-clipboard',
    )
    const oncopyobjects = vi.fn(() => ({
      payload,
      plain: 'Amsterdam (52.37000, 4.89000)',
    }))
    let pasteCount = 0
    const onpasteobjects = vi.fn(
      async (
        _payload: unknown,
        _options: {
          center: unknown
          viewportBounds: unknown
          step: number
        },
      ) => {
        pasteCount += 1
        return [pasteCount === 1 ? pasted1 : pasted2]
      },
    )
    const onremove = vi.fn()

    try {
      const { container } = render(MapBlock, {
        target: host,
        props: {
          sectionId: 'map-browser-clipboard',
          objects: [pinA],
          height: 400,
          canWrite: true,
          networkOnline: true,
          oncopyobjects,
          onpasteobjects,
          onremove,
        },
      })

      const marker = await waitFor(() =>
        must(
          container.querySelector<HTMLElement>(
            `[data-map-pin-id="${pinA.id}"]`,
          ),
          'pin marker',
        ),
      )
      await userEvent.click(marker)
      await expect
        .poll(() =>
          container.querySelector(`[data-map-pin-id="${pinA.id}"]`)?.getAttribute('aria-pressed'),
        )
        .toBe('true')

      const surface = must(
        container.querySelector<HTMLElement>('.map-surface'),
        'map surface',
      )
      surface.focus()
      await userEvent.keyboard('{Control>}c{/Control}')
      await expect.poll(() => oncopyobjects.mock.calls.length).toBe(1)
      expect(oncopyobjects).toHaveBeenCalledWith([pinA.id])

      await userEvent.keyboard('{Control>}v{/Control}')
      await expect.poll(() => onpasteobjects.mock.calls.length).toBe(1)
      expect(onpasteobjects.mock.calls[0]?.[1].step).toBe(1)
      expect(before.textContent).toBe('Page text before map')

      await userEvent.keyboard('{Control>}v{/Control}')
      await expect.poll(() => onpasteobjects.mock.calls.length).toBe(2)
      expect(onpasteobjects.mock.calls[1]?.[1].step).toBe(2)

      await userEvent.click(marker)
      surface.focus()
      await userEvent.keyboard('{Control>}x{/Control}')
      await expect.poll(() => onremove.mock.calls.length).toBe(1)
      expect(onremove).toHaveBeenCalledWith([pinA.id])
    } finally {
      flow.remove()
    }
  })
})
