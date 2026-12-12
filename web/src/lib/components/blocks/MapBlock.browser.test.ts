import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import { documentId, type SectionId } from '@/lib/models/ids'
import type { MapBlockConfig } from '@/lib/models/page/map'
import { referenceValueKey } from '@/lib/models/page/references'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import MapBlock from './MapBlock.svelte'

/*
 * Requirements: FR-MAP-002, FR-MAP-017, FR-MAP-018, FR-MAP-019, FR-MAP-020,
 * FR-MAP-021, FR-MAP-022, FR-MAP-023, FR-MAP-024, FR-EMBED-014.
 * Real Chromium verification of canvas-matched selected blue border/halo in
 * light, dark, and forced-colors modes (suppressed under page selection),
 * neutral open-link icon color inside `.rich-text-content` for both MapBlock
 * and EmbedBlock (matching edit button color, not blue `--accent`, zero hover
 * underline), focus containment without stray carets when clicking above Copy
 * coordinates or using shared percentage ZoomControl, edge-to-edge Recenter
 * island hover fill parity with CanvasBlock, non-passive Ctrl/Meta+wheel zoom
 * cancellation vs plain page scroll, viewport center preservation across zoom
 * updates, full-screen expand/collapse with map.resize() and layered Escape
 * unwinding, OSMF-compliant collapsible attribution expand/collapse on load,
 * hover, focus, click, and Escape, and linked reference header hiding raw
 * coordinates.
 */

type EventHandler = (event?: unknown) => void

interface MockBrowserMap {
  center: { lat: number; lng: number }
  zoom: number
  easeTo: ReturnType<typeof vi.fn>
  jumpTo: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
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
  class MockAttributionControl extends MockControl {
    onAdd(): HTMLElement {
      const wrap = document.createElement('div')
      wrap.className = 'maplibregl-ctrl-bottom-right'
      const details = document.createElement('details')
      details.className =
        'maplibregl-ctrl maplibregl-ctrl-attrib maplibregl-compact maplibregl-compact-show'
      details.setAttribute('open', '')
      const summary = document.createElement('summary')
      summary.className = 'maplibregl-ctrl-attrib-button'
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
    AttributionControl: MockAttributionControl,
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

  // FR-MAP-002, FR-EMBED-014: neutral open-link icon color inside `.rich-text-content` in light & dark themes (not blue `--accent`, no hover underline).
  it('renders MapBlock and EmbedBlock open-link icons in neutral muted/text colors inside .rich-text-content without blue accent override or hover underline', async () => {
    const textId = '0190a000-0000-7000-8000-00000000b101' as SectionId
    const mapId = '0190a000-0000-7000-8000-00000000b102' as SectionId
    const embedId = '0190a000-0000-7000-8000-00000000b103' as SectionId

    const sections: PageSectionEntry[] = [
      {
        id: textId,
        type: 'text',
        value: '<p>Prose <a href="https://example.com/prose">link</a></p>',
      },
      { id: mapId, type: 'map', map: AMSTERDAM },
      {
        id: embedId,
        type: 'embed',
        embed: {
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
          provider: 'youtube',
          title: 'Demo Video',
        },
      },
    ]

    const { container } = render(PageSectionsHarness, {
      props: {
        sections,
        newSectionAfterKey: null,
        pageCanWrite: true,
        networkOnline: false,
      },
    })

    const proseLink = await waitFor(() => {
      const el = container.querySelector<HTMLAnchorElement>(
        '.rich-text-content p a',
      )
      if (!el) throw new Error('prose link missing')
      return el
    })
    const mapEditBtn = container.querySelector<HTMLButtonElement>(
      '.map-card-edit-btn',
    )
    const mapOpenLink = container.querySelector<HTMLAnchorElement>(
      '.map-card-external-link',
    )
    const embedEditBtn = container.querySelector<HTMLButtonElement>(
      '.embed-card button.embed-icon-btn',
    )
    const embedOpenLink = container.querySelector<HTMLAnchorElement>(
      '.embed-card a.embed-open-link',
    )
    if (!mapEditBtn || !mapOpenLink || !embedEditBtn || !embedOpenLink) {
      throw new Error('card action controls missing')
    }

    // Confirm both blocks really live inside `.rich-text-content` where prose link rules apply.
    expect(mapOpenLink.closest('.rich-text-content')).not.toBeNull()
    expect(embedOpenLink.closest('.rich-text-content')).not.toBeNull()

    for (const scheme of ['light', 'dark'] as const) {
      setColorSchemeMeta(scheme)
      const accentColor = getComputedStyle(proseLink).color
      const mapEditColor = getComputedStyle(mapEditBtn).color
      const mapOpenStyle = getComputedStyle(mapOpenLink)
      const embedEditColor = getComputedStyle(embedEditBtn).color
      const embedOpenStyle = getComputedStyle(embedOpenLink)

      expect(mapOpenStyle.color, `map ${scheme}`).toBe(mapEditColor)
      expect(mapOpenStyle.color, `map ${scheme} not accent`).not.toBe(accentColor)
      expect(mapOpenStyle.textDecorationLine, `map ${scheme}`).toBe('none')

      expect(embedOpenStyle.color, `embed ${scheme}`).toBe(embedEditColor)
      expect(embedOpenStyle.color, `embed ${scheme} not accent`).not.toBe(
        accentColor,
      )
      expect(embedOpenStyle.textDecorationLine, `embed ${scheme}`).toBe('none')

      // Verify hover keeps text-decoration: none (never re-introduces prose link underline).
      await userEvent.hover(mapOpenLink)
      expect(
        getComputedStyle(mapOpenLink).textDecorationLine,
        `map hover ${scheme}`,
      ).toBe('none')
      await userEvent.hover(embedOpenLink)
      expect(
        getComputedStyle(embedOpenLink).textDecorationLine,
        `embed hover ${scheme}`,
      ).toBe('none')

      // Verify `.map-card-copy-btn[data-copied]` preserves `--good` semantic color while hovered (FR-MAP-002).
      const mapCopyBtn = container.querySelector<HTMLButtonElement>(
        '.map-card-copy-btn',
      )
      if (!mapCopyBtn) throw new Error('map copy button missing')
      mapCopyBtn.setAttribute('data-copied', 'true')
      await userEvent.hover(mapCopyBtn)
      const goodProbe = document.createElement('span')
      goodProbe.style.color = 'var(--good)'
      document.body.append(goodProbe)
      const expectedGoodColor = getComputedStyle(goodProbe).color
      goodProbe.remove()
      await waitFor(() =>
        expect(
          getComputedStyle(mapCopyBtn).color,
          `map copy hovered [data-copied] ${scheme}`,
        ).toBe(expectedGoodColor),
      )
      mapCopyBtn.removeAttribute('data-copied')
    }
  })

  // FR-MAP-017, FR-MAP-020, FR-MAP-021, FR-MAP-022: shared ZoomControl island parity with CanvasBlock, panned-center preservation on click, and full-screen expand/collapse.
  it('matches CanvasBlock bottom-left ZoomControl island, preserves panned center on zoom clicks, and expands/collapses full screen cleanly', async () => {
    const canvasId = '0190a000-0000-7000-8000-00000000c101' as SectionId
    const mapId = '0190a000-0000-7000-8000-00000000c102' as SectionId
    const sections: PageSectionEntry[] = [
      { id: canvasId, type: 'canvas', height: 240 },
      { id: mapId, type: 'map', map: { ...AMSTERDAM } },
    ]

    const { container } = render(PageSectionsHarness, {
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
        expect(container.querySelector('.canvas-zoom.is-island')).not.toBeNull()
        expect(container.querySelector('.map-card-zoom.is-island')).not.toBeNull()
        expect(mockMaps).toHaveLength(1)
      },
      { timeout: 5000 },
    )

    const mapInstance = mockMaps[0]
    const canvasZoom = container.querySelector<HTMLElement>('.canvas-zoom')
    const mapZoom = container.querySelector<HTMLElement>('.map-card-zoom')
    const mapCard = container.querySelector<HTMLElement>('article.map-card')
    const mapViewport = container.querySelector<HTMLElement>('.map-card-viewport')
    const recenterBtn = container.querySelector<HTMLButtonElement>(
      '.map-card-recenter-btn',
    )
    const expandBtn = container.querySelector<HTMLButtonElement>(
      '.map-card-expand',
    )
    const flowEditor = container.querySelector<HTMLElement>('.ProseMirror')
    if (
      !mapInstance ||
      !canvasZoom ||
      !mapZoom ||
      !mapCard ||
      !mapViewport ||
      !recenterBtn ||
      !expandBtn
    ) {
      throw new Error('required map/canvas controls missing')
    }

    // Visual island chrome matches CanvasBlock's ZoomControl (radius, shadow, bottom-left placement).
    for (const scheme of ['light', 'dark'] as const) {
      setColorSchemeMeta(scheme)
      const canvasStyle = getComputedStyle(canvasZoom)
      const mapStyle = getComputedStyle(mapZoom)
      expect(mapStyle.borderTopLeftRadius, scheme).toBe(
        canvasStyle.borderTopLeftRadius,
      )
      expect(mapStyle.boxShadow, scheme).toBe(canvasStyle.boxShadow)
      expect(mapStyle.paddingTop, scheme).toBe(canvasStyle.paddingTop)
    }
    setColorSchemeMeta('light')

    // Recenter button is a direct edge-to-edge island (zero inner padding wrapper)
    // stacked above ZoomControl in the bottom-left corner, Expand in top-right.
    expect(container.querySelector('.map-card-control-island')).toBeNull()
    expect(recenterBtn.parentElement?.classList.contains('map-card-bottom-controls')).toBe(
      true,
    )
    const recenterComputed = getComputedStyle(recenterBtn)
    const expandComputed = getComputedStyle(expandBtn)
    expect(recenterComputed.paddingTop).toBe('0px')
    expect(recenterComputed.paddingLeft).toBe('0px')
    expect(recenterComputed.borderTopLeftRadius).toBe(
      expandComputed.borderTopLeftRadius,
    )
    expect(recenterComputed.width).toBe(expandComputed.width)
    expect(recenterComputed.height).toBe(expandComputed.height)

    // Recenter button matches Expand's opaque island surface across light and dark themes,
    // and fills edge-to-edge with a composited hover tint on hover-capable devices.
    for (const scheme of ['light', 'dark'] as const) {
      setColorSchemeMeta(scheme)
      const restingBg = getComputedStyle(recenterBtn).backgroundColor
      expect(restingBg, `island surface ${scheme}`).toBe(
        getComputedStyle(expandBtn).backgroundColor,
      )
      expect(restingBg, `opaque surface ${scheme}`).not.toBe('rgba(0, 0, 0, 0)')
      if (matchMedia('(hover: hover)').matches) {
        await userEvent.hover(recenterBtn)
        const hoverStyle = getComputedStyle(recenterBtn)
        expect(hoverStyle.backgroundColor, `opaque base ${scheme}`).toBe(
          restingBg,
        )
        expect(
          hoverStyle.backgroundImage,
          `hover tint layer ${scheme}`,
        ).toContain('linear-gradient')
        await userEvent.unhover(recenterBtn)
      }
    }
    setColorSchemeMeta('light')

    const vpBox = mapViewport.getBoundingClientRect()
    const zoomBox = mapZoom.getBoundingClientRect()
    const recenterBox = recenterBtn.getBoundingClientRect()
    const expandBox = expandBtn.getBoundingClientRect()
    expect(recenterBox.bottom).toBeLessThanOrEqual(zoomBox.top)
    expect(zoomBox.left - vpBox.left).toBeLessThan(24)
    expect(vpBox.bottom - zoomBox.bottom).toBeLessThan(24)
    expect(vpBox.right - expandBox.right).toBeLessThan(24)
    expect(expandBox.top - vpBox.top).toBeLessThan(24)

    // Pan away from pin, then click ZoomControl + / Reset: percentage readout matches CanvasBlock,
    // preserves panned center, stays selected, never focuses ProseMirror.
    const pannedCenter = { lat: 51.9244, lng: 4.4777 }
    mapInstance.center = { ...pannedCenter }

    const zoomInBtn = mapZoom.querySelector<HTMLButtonElement>(
      'button[aria-label="Zoom in"]',
    )
    const resetZoomBtn = mapZoom.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset zoom"]',
    )
    if (!zoomInBtn || !resetZoomBtn) throw new Error('zoom buttons missing')

    expect(resetZoomBtn.textContent?.trim()).toBe('100%')
    await userEvent.click(zoomInBtn)
    expect(resetZoomBtn.textContent?.trim()).toBe('125%')
    expect(mapInstance.center).toEqual(pannedCenter)
    expect(mapCard.hasAttribute('data-map-selected')).toBe(true)
    expect(mapCard.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(flowEditor)

    await userEvent.click(resetZoomBtn)
    expect(resetZoomBtn.textContent?.trim()).toBe('100%')
    expect(mapInstance.center).toEqual(pannedCenter)

    // FR-MAP-022: Expand to full screen fills the Chromium viewport, resizes MapLibre, suppresses inline blue halo, and unwinds Escape cleanly.
    mapInstance.resize.mockClear()
    await userEvent.click(expandBtn)
    await waitFor(() => {
      expect(mapCard.classList.contains('expanded')).toBe(true)
      const rect = mapCard.getBoundingClientRect()
      expect(Math.round(rect.top)).toBe(0)
      expect(Math.round(rect.left)).toBe(0)
      expect(Math.round(rect.width)).toBe(window.innerWidth)
      expect(Math.round(rect.height)).toBe(window.innerHeight)
    })
    expect(getComputedStyle(mapCard).position).toBe('fixed')
    expect(getComputedStyle(mapCard).boxShadow).toBe('none')
    expect(mapInstance.resize).toHaveBeenCalled()
    expect(mapInstance.center).toEqual(pannedCenter)

    // A persistent manual popover (such as the app's NoticeStack) must NOT block
    // Escape from collapsing full screen, while an open auto popover defers first.
    const manualNotice = document.createElement('section')
    manualNotice.setAttribute('popover', 'manual')
    document.body.append(manualNotice)
    manualNotice.showPopover?.()

    const autoPopover = document.createElement('div')
    autoPopover.setAttribute('popover', 'auto')
    document.body.append(autoPopover)

    try {
      // Open inline location editor while expanded, then open an auto popover:
      // first Escape dismisses the auto popover only; second closes the editor;
      // third collapses full screen even while the manual notice popover stays open.
      const editBtn = mapCard.querySelector<HTMLButtonElement>('.map-card-edit-btn')
      if (!editBtn) throw new Error('edit button missing')
      await userEvent.click(editBtn)
      await waitFor(() =>
        expect(mapCard.querySelector('input[name="location"]')).not.toBeNull(),
      )
      autoPopover.showPopover?.()
      expect(autoPopover.matches(':popover-open')).toBe(true)

      await userEvent.keyboard('{Escape}')
      await waitFor(() => expect(autoPopover.matches(':popover-open')).toBe(false))
      expect(mapCard.querySelector('input[name="location"]')).not.toBeNull()
      expect(mapCard.classList.contains('expanded')).toBe(true)

      await userEvent.keyboard('{Escape}')
      await waitFor(() =>
        expect(mapCard.querySelector('input[name="location"]')).toBeNull(),
      )
      expect(mapCard.classList.contains('expanded')).toBe(true)

      mapInstance.resize.mockClear()
      await userEvent.keyboard('{Escape}')
      await waitFor(() => expect(mapCard.classList.contains('expanded')).toBe(false))
      expect(getComputedStyle(mapCard).position).toBe('relative')
      expect(mapInstance.resize).toHaveBeenCalled()
      expect(mapInstance.center).toEqual(pannedCenter)
    } finally {
      autoPopover.remove()
      manualNotice.remove()
    }
  })

  // FR-MAP-023, FR-MAP-024: real Chromium verification of collapsible OSMF-compliant attribution
  // (starts expanded, collapses on interaction/click, expands on hover/focus, dismisses on Escape)
  // and linked property references hiding coordinates in the header.
  it('collapses OSM attribution after interaction, expands on hover/focus/Escape, and hides coordinates when linked to a property', async () => {
    const targetId = documentId('0190a000-0000-7000-8000-00000000d101')
    const refKey = referenceValueKey(targetId, null, 'location')
    const { container, rerender } = render(MapBlock, {
      props: {
        map: {
          lat: 52.3702,
          lng: 4.8952,
          zoom: 13,
          height: 280,
          ref: { $ref: targetId, property: 'location' },
        },
        canWrite: true,
        networkOnline: true,
        linkOptions: [{ id: targetId, title: 'Office HQ' }],
        referenceValues: { [refKey]: '48.8566, 2.3522' },
        openDocumentReference: vi.fn(),
      },
    })

    await waitFor(() => expect(mockMaps).toHaveLength(1))
    const mapInstance = mockMaps[0]
    const attrib = container.querySelector<HTMLDetailsElement>(
      '.maplibregl-ctrl-attrib',
    )
    const summary = attrib?.querySelector<HTMLElement>(
      '.maplibregl-ctrl-attrib-button',
    )
    const osmLink = attrib?.querySelector<HTMLAnchorElement>(
      'a[href*="openstreetmap.org"]',
    )
    if (!mapInstance || !attrib || !summary || !osmLink) {
      throw new Error('attribution elements missing')
    }

    // FR-MAP-024: Header hides coordinates display and shows only the linked reference as primary identity.
    expect(container.querySelector('.map-card-coords')).toBeNull()
    expect(container.textContent).not.toContain('48.8566° N')
    expect(container.textContent).not.toContain('52.3702° N')
    const sourceBtn = container.querySelector<HTMLButtonElement>(
      '.map-card-source-link',
    )
    expect(sourceBtn?.classList.contains('map-card-source-primary')).toBe(true)
    expect(sourceBtn?.textContent).toContain('Office HQ')

    // FR-MAP-023: Attribution starts expanded on load per OSMF guidelines.
    expect(attrib.open).toBe(true)
    expect(attrib.classList.contains('maplibregl-compact-show')).toBe(true)
    expect(summary.getAttribute('aria-expanded')).toBe('true')

    // Real click on (i) dismisses initial attribution cleanly without leaking MapLibre's #0096ff focus box-shadow,
    // then next click pins it open and subsequent click collapses it.
    await userEvent.click(summary)
    await waitFor(() => expect(attrib.open).toBe(false))
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(getComputedStyle(summary).boxShadow).toBe('none')

    await userEvent.click(summary)
    await waitFor(() => expect(attrib.open).toBe(true))
    expect(summary.getAttribute('aria-expanded')).toBe('true')

    // Move pointer away (as when moving to drag the map), then map interaction collapses pinned attribution.
    await userEvent.unhover(attrib)
    summary.blur()
    mapInstance.__emit('dragstart')
    await waitFor(() => expect(attrib.open).toBe(false))
    expect(summary.getAttribute('aria-expanded')).toBe('false')

    // Real mouse hover expands attribution and keeps it open when hovering inner links.
    await userEvent.hover(summary)
    await waitFor(() => expect(attrib.open).toBe(true))
    await userEvent.hover(osmLink)
    expect(attrib.open).toBe(true)
    await userEvent.unhover(attrib)
    await waitFor(() => expect(attrib.open).toBe(false))

    // Keyboard focus expands attribution and Escape dismisses it back to the summary button.
    summary.focus()
    await waitFor(() => expect(attrib.open).toBe(true))
    osmLink.focus()
    expect(attrib.open).toBe(true)
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(attrib.open).toBe(false))
    expect(document.activeElement).toBe(summary)

    // Offline fallback still hides coordinates for linked map blocks.
    await rerender({
      map: {
        lat: 52.3702,
        lng: 4.8952,
        zoom: 13,
        height: 280,
        label: 'HQ',
        ref: { $ref: targetId, property: 'location' },
      },
      canWrite: true,
      networkOnline: false,
      linkOptions: [{ id: targetId, title: 'Office HQ' }],
      referenceValues: { [refKey]: '48.8566, 2.3522' },
      openDocumentReference: vi.fn(),
    })
    expect(container.querySelector('.map-card-coords')).toBeNull()
    expect(container.textContent).not.toContain('48.8566° N')
    expect(container.querySelector('.map-card-source-link')).not.toBeNull()
  })
})
