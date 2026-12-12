import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import type { SectionId } from '@/lib/models/ids'
import type { MapBlockConfig } from '@/lib/models/page/map'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import MapBlock from './MapBlock.svelte'

/*
 * Requirements: FR-MAP-018, FR-MAP-019, FR-MAP-020.
 * Real Chromium verification of canvas-matched selected blue border/halo in
 * light, dark, and forced-colors modes (suppressed under page selection),
 * focus containment without stray carets when clicking above Copy coordinates,
 * non-passive Ctrl/Meta+wheel zoom cancellation vs plain page scroll, and
 * viewport center preservation when zooming after panning away from the pin.
 */

type EventHandler = (event?: unknown) => void

interface MockBrowserMap {
  center: { lat: number; lng: number }
  zoom: number
  easeTo: ReturnType<typeof vi.fn>
  jumpTo: ReturnType<typeof vi.fn>
  unproject: ReturnType<typeof vi.fn>
  getCenter: ReturnType<typeof vi.fn>
  getZoom: ReturnType<typeof vi.fn>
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
  class MockMap {
    container: HTMLElement
    center: { lat: number; lng: number }
    zoom: number
    handlers = new Map<string, EventHandler[]>()
    touchZoomRotate = { disableRotation: vi.fn() }
    easeTo: ReturnType<typeof vi.fn>
    jumpTo: ReturnType<typeof vi.fn>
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
    getStyle = vi.fn(() => ({ layers: [] }))
    setLayoutProperty = vi.fn()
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
          this.__emit('zoomend')
          return this
        },
      )
      this.unproject = vi.fn(([x, y]: [number, number]) => ({
        lat: this.center.lat - (y - 160) * 0.0001,
        lng: this.center.lng + (x - 160) * 0.0001,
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
    }
    setLngLat = vi.fn(([lng, lat]: [number, number]) => {
      this.lat = lat
      this.lng = lng
      return this
    })
    getLngLat = vi.fn(() => ({ lat: this.lat, lng: this.lng }))
    getElement = vi.fn(() => this.el)
    setDraggable = vi.fn(() => this)
    addTo = vi.fn(() => this)
    on = vi.fn(() => this)
  }
  const maplibregl = {
    Map: MockMap,
    Marker: MockMarker,
    AttributionControl: MockControl,
    NavigationControl: MockControl,
    setWorkerUrl: vi.fn(),
  }
  return { default: maplibregl, ...maplibregl }
})

const AMSTERDAM: MapBlockConfig = {
  lat: 52.3702,
  lng: 4.8952,
  zoom: 13,
  label: 'Amsterdam Centraal',
  height: 280,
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

describe('MapBlock browser behavior (FR-MAP-018, FR-MAP-019, FR-MAP-020)', () => {
  beforeEach(() => {
    mockMaps.length = 0
    setColorSchemeMeta(null)
  })

  afterEach(() => {
    cleanup()
    setColorSchemeMeta(null)
  })

  // FR-MAP-018: selected blue border parity with CanvasBlock across online/offline, light/dark, forced-colors, and [data-in-selection], plus zero stray caret leak to ProseMirror.
  it('matches selected CanvasBlock blue border across themes and keeps focus/caret out of the page editor', async () => {
    const textId = '0190a000-0000-7000-8000-00000000a101' as SectionId
    const canvasId = '0190a000-0000-7000-8000-00000000a102' as SectionId
    const mapId = '0190a000-0000-7000-8000-00000000a103' as SectionId
    const afterId = '0190a000-0000-7000-8000-00000000a104' as SectionId

    const sections: PageSectionEntry[] = [
      { id: textId, type: 'text', value: '<p>Before blocks</p>' },
      { id: canvasId, type: 'canvas', height: 240 },
      { id: mapId, type: 'map', map: AMSTERDAM },
      { id: afterId, type: 'text', value: '<p>After blocks</p>' },
    ]

    const { container, rerender } = render(PageSectionsHarness, {
      props: {
        sections,
        newSectionAfterKey: null,
        pageCanWrite: true,
        realCanvas: true,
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

    const canvasRoot = container.querySelector<HTMLElement>('.canvas-root')
    const canvasSurface = container.querySelector<HTMLElement>('.canvas-surface')
    const mapCard = container.querySelector<HTMLElement>('article.map-card')
    const mapContent = container.querySelector<HTMLElement>(
      `[data-page-section="${mapId}"] > .page-block-content`,
    )
    const copyBtn = container.querySelector<HTMLElement>('.map-card-copy-btn')
    const beforeParagraph = container.querySelector<HTMLElement>(
      '[data-flow-editor] p',
    )
    if (
      !canvasRoot ||
      !canvasSurface ||
      !mapCard ||
      !mapContent ||
      !copyBtn ||
      !beforeParagraph
    ) {
      throw new Error('required blocks missing')
    }

    let expectedLightBorderColor = ''
    let expectedLightBoxShadow = ''

    // Light and dark themes: selected map card matches selected canvas card exactly.
    for (const scheme of ['light', 'dark'] as const) {
      setColorSchemeMeta(scheme)

      // Enter canvas via non-touch pointerdown + focus (matching desktop click).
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
      if (scheme === 'light') {
        expectedLightBorderColor = expectedBorderColor
        expectedLightBoxShadow = expectedBoxShadow
      }

      // Click directly above the Copy coordinates button (header padding).
      const copyBox = copyBtn.getBoundingClientRect()
      const header = mapCard.querySelector<HTMLElement>('.map-card-header')
      if (!header) throw new Error('map header missing')
      const clickX = copyBox.left + copyBox.width / 2
      const clickY = copyBox.top - 2
      await userEvent.click(header, {
        position: {
          x: Math.max(2, clickX - header.getBoundingClientRect().left),
          y: Math.max(2, clickY - header.getBoundingClientRect().top),
        },
      })

      await waitFor(() =>
        expect(mapCard.hasAttribute('data-map-selected')).toBe(true),
      )

      // Focus stays inside .map-card (never leaks to outer contenteditable ProseMirror).
      const flowEditor = container.querySelector<HTMLElement>('.ProseMirror')
      expect(mapCard.contains(document.activeElement)).toBe(true)
      expect(document.activeElement).not.toBe(flowEditor)
      expect(flowEditor?.classList.contains('ProseMirror-focused')).toBe(false)
      expect(getComputedStyle(mapCard).caretColor).toBe('rgba(0, 0, 0, 0)')

      // Exact blue border & halo parity with CanvasBlock.
      const mapStyle = getComputedStyle(mapCard)
      expect(mapStyle.borderTopColor, scheme).toBe(expectedBorderColor)
      expect(mapStyle.boxShadow, scheme).toBe(expectedBoxShadow)
      expect(mapStyle.borderTopLeftRadius, scheme).toBe(expectedRadius)
      expect(getComputedStyle(mapCard, '::after').boxShadow, scheme).toContain(
        expectedBorderColor,
      )
    }

    // Inline editor inputs restore a visible text caret inside the card.
    const editBtn = container.querySelector<HTMLElement>('.map-card-edit-btn')
    if (!editBtn) throw new Error('edit button missing')
    await userEvent.click(editBtn)
    const locationInput = container.querySelector<HTMLInputElement>(
      'input[name="location"]',
    )
    if (!locationInput) throw new Error('location input missing')
    expect(getComputedStyle(locationInput).caretColor).not.toBe(
      'rgba(0, 0, 0, 0)',
    )
    await userEvent.keyboard('{Escape}')

    // Forced-colors active preserves an explicit Highlight outline fallback,
    // and suppresses it when the block is covered by [data-in-selection].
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
        expect(getComputedStyle(mapCard, '::after').display).toBe('none')
        mapContent.removeAttribute('data-in-selection')
      } finally {
        mapContent.removeAttribute('data-in-selection')
        await session.send('Emulation.setEmulatedMedia', { features: [] })
      }
    }

    // Whole-page selection (Ctrl+A) suppresses the selected blue frame in favor of the Highlight tint.
    await userEvent.click(beforeParagraph)
    await waitFor(() =>
      expect(mapCard.hasAttribute('data-map-selected')).toBe(false),
    )
    expect(getComputedStyle(mapCard).boxShadow).toBe('none')

    await userEvent.keyboard('{Control>}a{/Control}')
    await waitFor(() =>
      expect(mapContent.hasAttribute('data-in-selection')).toBe(true),
    )
    expect(getComputedStyle(mapCard).boxShadow).toBe('none')
    expect(getComputedStyle(mapCard, '::after').content).toBe('none')

    // Even if data-map-selected is present while covered by [data-in-selection],
    // the blue frame and inset pseudo-element stay suppressed.
    mapCard.setAttribute('data-map-selected', '')
    expect(getComputedStyle(mapCard).boxShadow).toBe('none')
    expect(getComputedStyle(mapCard, '::after').display).toBe('none')
    mapCard.removeAttribute('data-map-selected')

    // Offline fallback map card shows the exact same selected blue border & halo as CanvasBlock.
    setColorSchemeMeta('light')
    await userEvent.click(beforeParagraph)
    await rerender({
      sections,
      newSectionAfterKey: null,
      pageCanWrite: true,
      realCanvas: true,
      networkOnline: false,
    })
    const offlineBody = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.map-card-offline-body')
      if (!el) throw new Error('offline body missing')
      return el
    })
    await userEvent.click(offlineBody)
    await waitFor(() =>
      expect(mapCard.hasAttribute('data-map-selected')).toBe(true),
    )
    const offlineSelectedStyle = getComputedStyle(mapCard)
    expect(offlineSelectedStyle.borderTopColor).toBe(expectedLightBorderColor)
    expect(offlineSelectedStyle.boxShadow).toBe(expectedLightBoxShadow)
    expect(getComputedStyle(mapCard, '::after').boxShadow).toContain(
      expectedLightBorderColor,
    )
  })

  // FR-MAP-019, FR-MAP-020: real non-passive Ctrl/Meta+wheel zoom without page zoom and panned-center preservation.
  it('cancels browser page zoom on Ctrl+wheel with a non-passive listener and preserves panned center across zoom persistence', async () => {
    let currentMap: MapBlockConfig = { ...AMSTERDAM }
    const consoleErrors: string[] = []
    const origError = console.error
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(' '))
      origError(...args)
    }

    try {
      const onChange = vi.fn((next: MapBlockConfig) => {
        currentMap = next
      })
      const { container, rerender } = render(MapBlock, {
        props: {
          map: currentMap,
          canWrite: true,
          networkOnline: true,
          onChange,
        },
      })

      await waitFor(() => expect(mockMaps).toHaveLength(1))
      const mapInstance = mockMaps[0]
      const card = container.querySelector<HTMLElement>('article.map-card')
      const viewport = container.querySelector<HTMLElement>('.map-card-viewport')
      if (!mapInstance || !card || !viewport) {
        throw new Error('map viewport missing')
      }

      // Select card and pan away from the Amsterdam pin to Rotterdam.
      await userEvent.click(viewport)
      await waitFor(() =>
        expect(card.hasAttribute('data-map-selected')).toBe(true),
      )
      const pannedCenter = { lat: 51.9244, lng: 4.4777 }
      mapInstance.center = { ...pannedCenter }

      // Plain wheel without Ctrl/Meta never prevents page scroll.
      const plainWheel = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: 120,
      })
      viewport.dispatchEvent(plainWheel)
      expect(plainWheel.defaultPrevented).toBe(false)
      expect(mapInstance.easeTo).not.toHaveBeenCalled()

      // Ctrl+wheel cancels browser page zoom (non-passive listener) and zooms anchored at pointer.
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
      expect(mapInstance.easeTo).toHaveBeenCalledTimes(1)
      expect(mapInstance.zoom).toBeCloseTo(13.6, 4)

      // Persisted zoom echoed back via props must NOT snap back to pin coordinates.
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ zoom: 14, lat: AMSTERDAM.lat, lng: AMSTERDAM.lng }),
      )
      await rerender({
        map: currentMap,
        canWrite: true,
        networkOnline: true,
        onChange,
      })
      expect(mapInstance.jumpTo).not.toHaveBeenCalled()
      expect(mapInstance.center).toEqual(pannedCenter)
      expect(consoleErrors).toEqual([])
    } finally {
      console.error = origError
    }
  })
})
