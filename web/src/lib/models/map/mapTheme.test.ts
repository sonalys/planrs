import { describe, expect, it, vi } from 'vitest'
import {
  applyMapThemeToStyle,
  contrastInkForColor,
  MAP_STYLE_URLS,
  type MapLibreStyleLayerLike,
  type OriginalLayerPaints,
  readMapThemeFromElement,
  resolveMapStyleName,
  resolvePinContrastInk,
} from './mapTheme'

describe('mapTheme', () => {
  it('resolves allowlisted OpenFreeMap styles and falls back to positron/dark', () => {
    expect(resolveMapStyleName('bright', false)).toBe('bright')
    expect(resolveMapStyleName('DARK', true)).toBe('dark')
    expect(resolveMapStyleName('liberty', true)).toBe('liberty')
    expect(resolveMapStyleName('fiord', true)).toBe('fiord')
    expect(resolveMapStyleName('https://evil.example/s.json', false)).toBe(
      'positron',
    )
    expect(resolveMapStyleName('', true)).toBe('dark')
    expect(resolveMapStyleName(null, false)).toBe('positron')
  })

  it('uses built-in Default Light and Default Dark palettes when --map-style is unset and merges overrides', () => {
    const el = document.createElement('div')
    document.body.append(el)
    try {
      const lightDefault = readMapThemeFromElement(el, false)
      expect(lightDefault.styleName).toBe('positron')
      expect(lightDefault.styleUrl).toBe(MAP_STYLE_URLS.positron)
      expect(lightDefault.palette).toEqual({
        bg: '#f3f2ed',
        water: '#a4cce6',
        park: '#c4dec5',
        building: '#c0beb4',
        road: '#78756d',
        label: '#2e2c27',
      })

      const darkDefault = readMapThemeFromElement(el, true)
      expect(darkDefault.styleName).toBe('dark')
      expect(darkDefault.styleUrl).toBe(MAP_STYLE_URLS.dark)
      expect(darkDefault.palette).toEqual({
        bg: '#1b1b1a',
        water: '#1e354f',
        park: '#1f3526',
        building: '#3c3c37',
        road: '#75756d',
        label: '#ecece8',
      })
      el.style.setProperty('--map-water', '#88c4f4')
      const merged = readMapThemeFromElement(el, false)
      expect(merged.palette.water).toBe('#88c4f4')
      expect(merged.palette.road).toBe('#78756d')
    } finally {
      el.remove()
    }
  })

  it('reads explicit --map-style and --map-* tokens without leaking built-in defaults', () => {
    const el = document.createElement('div')
    el.style.setProperty('--map-style', 'liberty')
    el.style.setProperty('--map-bg', '#edf3fc')
    el.style.setProperty('--map-water', '#b8d7fb')
    document.body.append(el)
    try {
      const resolved = readMapThemeFromElement(el, true)
      expect(resolved.styleName).toBe('liberty')
      expect(resolved.styleUrl).toBe(MAP_STYLE_URLS.liberty)
      expect(resolved.palette).toEqual({
        bg: '#edf3fc',
        water: '#b8d7fb',
        park: null,
        building: null,
        road: null,
        label: null,
      })
      el.style.color = '#123456'
      el.style.setProperty('--map-bg', 'light-dark(#f5f5f2, #171717)')
      el.style.setProperty('--map-label', 'currentColor')
      el.style.setProperty('--map-road', 'color-mix(in oklab, red, blue)')
      const darkNormalized = readMapThemeFromElement(el, true)
      expect(['#171717', 'rgb(23, 23, 23)']).toContain(
        darkNormalized.palette.bg,
      )
      expect(darkNormalized.palette.label).toBe('rgb(18, 52, 86)')
      expect(
        darkNormalized.palette.road === null ||
          !/color-mix\(/i.test(darkNormalized.palette.road),
      ).toBe(true)
      const lightNormalized = readMapThemeFromElement(el, false)
      expect(['#f5f5f2', 'rgb(245, 245, 242)']).toContain(
        lightNormalized.palette.bg,
      )
    } finally {
      el.remove()
    }
  })

  it('applies semantic vector layer overrides and restores original paints when cleared', () => {
    const layers: MapLibreStyleLayerLike[] = [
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
      {
        id: 'waterway_river',
        type: 'line',
        'source-layer': 'waterway',
        paint: { 'line-color': '#aad' },
      },
      {
        id: 'park_green',
        type: 'fill',
        'source-layer': 'park',
        paint: { 'fill-color': '#ada' },
      },
      {
        id: 'landcover_grass',
        type: 'fill',
        'source-layer': 'landcover',
        paint: { 'fill-color': '#bdb' },
      },
      {
        id: 'landcover_ice',
        type: 'fill',
        'source-layer': 'landcover',
        paint: { 'fill-color': '#fff' },
      },
      {
        id: 'building',
        type: 'fill',
        'source-layer': 'building',
        paint: {
          'fill-color': '#ccc',
          'fill-outline-color': '#bbb',
          'fill-opacity': 0.4,
        },
      },
      {
        id: 'road_primary',
        type: 'line',
        'source-layer': 'transportation',
        paint: { 'line-color': '#ffa' },
      },
      {
        id: 'road_primary_casing',
        type: 'line',
        'source-layer': 'transportation',
        paint: { 'line-color': '#888' },
      },
      {
        id: 'place_city',
        type: 'symbol',
        layout: { 'text-field': '{name}' },
        paint: { 'text-color': '#111', 'text-halo-color': '#fff' },
      },
      {
        id: 'highway_shield',
        type: 'symbol',
        layout: { 'text-field': '{ref}' },
        paint: { 'text-color': '#222' },
      },
    ]

    const currentPaints = new Map<string, Record<string, unknown>>(
      layers.map((layer) => [layer.id, { ...(layer.paint ?? {}) }]),
    )
    const setPaintProperty = vi.fn(
      (layerId: string, prop: string, value: unknown) => {
        const entry = currentPaints.get(layerId) ?? {}
        entry[prop] = value
        currentPaints.set(layerId, entry)
      },
    )
    const map = {
      getStyle: () => ({ layers }),
      getPaintProperty: (layerId: string, prop: string) =>
        currentPaints.get(layerId)?.[prop],
      setPaintProperty,
    }
    const originals: OriginalLayerPaints = new Map()
    applyMapThemeToStyle(
      map,
      {
        bg: null,
        water: null,
        park: null,
        building: null,
        road: null,
        label: null,
      },
      originals,
    )
    expect(setPaintProperty).not.toHaveBeenCalled()
    applyMapThemeToStyle(
      map,
      {
        bg: '#101726',
        water: '#162e54',
        park: '#132829',
        building: '#1a253b',
        road: '#283754',
        label: '#dce7fb',
      },
      originals,
    )

    expect(currentPaints.get('background')?.['background-color']).toBe(
      '#101726',
    )
    expect(currentPaints.get('water')?.['fill-color']).toBe('#162e54')
    expect(currentPaints.get('waterway_river')?.['line-color']).toBe('#162e54')
    expect(currentPaints.get('park_green')?.['fill-color']).toBe('#132829')
    expect(currentPaints.get('landcover_grass')?.['fill-color']).toBe('#132829')
    expect(currentPaints.get('landcover_ice')?.['fill-color']).toBe('#fff')
    expect(currentPaints.get('building')?.['fill-color']).toBe('#1a253b')
    expect(currentPaints.get('building')?.['fill-outline-color']).toBe(
      '#101726',
    )
    expect(currentPaints.get('building')?.['fill-opacity']).toBe(0.92)
    expect(currentPaints.get('road_primary')?.['line-color']).toBe('#283754')
    expect(currentPaints.get('road_primary_casing')?.['line-color']).toBe(
      '#888',
    )
    expect(currentPaints.get('place_city')?.['text-color']).toBe('#dce7fb')
    expect(currentPaints.get('place_city')?.['text-halo-color']).toBe('#101726')
    expect(currentPaints.get('highway_shield')?.['text-color']).toBe('#222')
    applyMapThemeToStyle(
      map,
      {
        bg: null,
        water: null,
        park: null,
        building: null,
        road: null,
        label: null,
      },
      originals,
    )
    expect(currentPaints.get('background')?.['background-color']).toBe('#eee')
    expect(currentPaints.get('water')?.['fill-color']).toBe('#aad')
    expect(currentPaints.get('building')?.['fill-color']).toBe('#ccc')
    expect(currentPaints.get('building')?.['fill-outline-color']).toBe('#bbb')
    expect(currentPaints.get('building')?.['fill-opacity']).toBe(0.4)
    expect(currentPaints.get('road_primary')?.['line-color']).toBe('#ffa')
    expect(currentPaints.get('place_city')?.['text-color']).toBe('#111')
    expect(currentPaints.get('place_city')?.['text-halo-color']).toBe('#fff')
    expect(originals.size).toBe(0)
  })

  it('computes WCAG D65 contrast ink for hex, rgb, light/dark built-in inks, and theme overrides', () => {
    expect(contrastInkForColor('#000000')).toBe('#ffffff')
    expect(contrastInkForColor('#ffffff')).toBe('#000000')
    expect(contrastInkForColor('#1971c2')).toBe('#ffffff')
    expect(contrastInkForColor('#ffd43b')).toBe('#000000')
    expect(contrastInkForColor('rgb(255, 255, 255)')).toBe('#000000')
    expect(contrastInkForColor('rgb(15, 23, 42)')).toBe('#ffffff')
    expect(contrastInkForColor('rgb(100%, 100%, 0%)')).toBe('#000000')
    expect(contrastInkForColor('rgb(10% 10% 10%)')).toBe('#ffffff')
    expect(contrastInkForColor('color(srgb 1 1 0)')).toBe('#000000')
    expect(contrastInkForColor('color(srgb 0.05 0.08 0.15)')).toBe('#ffffff')
    expect(contrastInkForColor('hsl(60, 100%, 50%)')).toBe('#000000')
    expect(contrastInkForColor('hsl(240 100% 25%)')).toBe('#ffffff')
    expect(contrastInkForColor('oklch(0.92 0.14 100)')).toBe('#000000')
    expect(contrastInkForColor('oklch(0.3 0.1 260)')).toBe('#ffffff')
    expect(contrastInkForColor('oklab(0.92 -0.02 0.12)')).toBe('#000000')
    expect(contrastInkForColor('#1g2z3q')).toBe('#ffffff')

    const el = document.createElement('div')
    document.body.append(el)
    try {
      expect(resolvePinContrastInk('ink', el, false)).toBe('#ffffff')
      expect(resolvePinContrastInk('ink', el, true)).toBe('#000000')
      expect(resolvePinContrastInk('blue', el, false)).toBe('#ffffff')
      expect(resolvePinContrastInk('blue', el, true)).toBe('#000000')
      expect(resolvePinContrastInk('#f8fafc', el, false)).toBe('#000000')
      expect(resolvePinContrastInk('#1e293b', el, true)).toBe('#ffffff')
      expect(resolvePinContrastInk('gold', el, false)).toBe('#000000')
      expect(resolvePinContrastInk('white', el, false)).toBe('#000000')
      expect(resolvePinContrastInk('hsl(60, 100%, 50%)', el, false)).toBe(
        '#000000',
      )

      el.style.setProperty('--ink-blue-stroke', 'light-dark(#f8fafc, #111827)')
      expect(resolvePinContrastInk('blue', el, false)).toBe('#000000')
      expect(resolvePinContrastInk('blue', el, true)).toBe('#ffffff')

      el.style.setProperty('--ink-blue-stroke', 'gold')
      expect(resolvePinContrastInk('blue', el, false)).toBe('#000000')
      el.style.setProperty('--ink-blue-stroke', 'white')
      expect(resolvePinContrastInk('blue', el, false)).toBe('#000000')
      el.style.setProperty('--ink-blue-stroke', 'hsl(60, 100%, 50%)')
      expect(resolvePinContrastInk('blue', el, false)).toBe('#000000')
      el.style.setProperty('--ink-blue-stroke', 'rgb(100%, 100%, 0%)')
      expect(resolvePinContrastInk('blue', el, false)).toBe('#000000')
      el.style.setProperty('--ink-yellow-stroke', '#1g2z3q')
      expect(resolvePinContrastInk('yellow', el, false)).toBe('#000000')
      el.style.setProperty('--ink-blue-stroke', '#1g2z3q')
      expect(resolvePinContrastInk('blue', el, false)).toBe('#ffffff')
    } finally {
      el.remove()
    }
  })
})
