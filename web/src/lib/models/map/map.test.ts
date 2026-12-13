import { describe, expect, it } from 'vitest'
import { documentId, mapObjectId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import {
  builtinMapPinIconName,
  clampMapHeight,
  clampMapZoom,
  DEFAULT_MAP_DISPLAY,
  DEFAULT_MAP_ZOOM,
  EMPTY_MAP_VIEW,
  ESRI_ATTRIBUTION,
  FIT_MAX_MAP_ZOOM,
  formatCoordinates,
  formatDecimalCoordinates,
  isCompatibleMapPropertyType,
  isDefaultMapDisplay,
  isEmojiPinIcon,
  isGlobePointOccluded,
  linkedMapStoredValue,
  MAP_DEFAULT_HEIGHT,
  MAP_DEFAULT_STYLE,
  MAP_MAX_HEIGHT,
  MAP_MIN_HEIGHT,
  mapBoundsForPins,
  mapColorCss,
  mapColorHex,
  mapDisplayPatchToCrdtFields,
  mapPropertyLinkValue,
  mapStoredValue,
  mapZoomToScale,
  normalizeMapDisplay,
  OPENFREEMAP_STYLES,
  OPENTOPOMAP_ATTRIBUTION,
  offsetDuplicateCoordinates,
  osmExternalUrl,
  parseLocationInput,
  readMapColor,
  readMapDisplayFields,
  readMapIcon,
  readMapStyle,
  remappedMapLinkEnds,
  resolveMapObjects,
  resolveMapStyleSpec,
  SATELLITE_LABELS_LAYER_ID,
} from './map'

/*
 * Requirements: FR-MAP-003, FR-MAP-008, FR-MAP-021, FR-MAP-026, FR-MAP-028,
 * FR-MAP-029, FR-MAP-030, FR-MAP-031, FR-MAP-032, FR-MAP-033, FR-MAP-034,
 * FR-MAP-035.
 */

const DOC_A = documentId('0190a000-0000-7000-8000-0000000000a1')
const DOC_B = documentId('0190a000-0000-7000-8000-0000000000b2')
const PIN_1 = mapObjectId('0190a000-0000-7000-8000-000000001001')
const PIN_2 = mapObjectId('0190a000-0000-7000-8000-000000001002')
const PIN_3 = mapObjectId('0190a000-0000-7000-8000-000000001003')
const LINK_1 = mapObjectId('0190a000-0000-7000-8000-000000002001')
const LINK_2 = mapObjectId('0190a000-0000-7000-8000-000000002002')

describe('mapGeometry — parsing, formatting, zoom scale, and content-driven bounds', () => {
  // FR-MAP-008: coordinate and URL parsers
  it('parses decimal, cardinal, OSM, Google Maps, and geo: URLs while rejecting invalid inputs', () => {
    expect(parseLocationInput('52.3702, 4.8952')).toEqual({
      lat: 52.3702,
      lng: 4.8952,
    })
    expect(parseLocationInput('52.3702° N, 4.8952° E')).toEqual({
      lat: 52.3702,
      lng: 4.8952,
    })
    expect(parseLocationInput('33.8688 S 151.2093 E')).toEqual({
      lat: -33.8688,
      lng: 151.2093,
    })
    expect(
      parseLocationInput(
        'https://www.openstreetmap.org/?mlat=48.8566&mlon=2.3522#map=15/48.8566/2.3522',
      ),
    ).toEqual({ lat: 48.8566, lng: 2.3522, zoom: 15 })
    expect(
      parseLocationInput(
        'https://www.google.com/maps/@35.6762,139.6503,14z',
      ),
    ).toEqual({ lat: 35.6762, lng: 139.6503, zoom: 14 })
    expect(
      parseLocationInput('https://maps.google.com/?q=40.7128,-74.006'),
    ).toEqual({ lat: 40.7128, lng: -74.006 })
    expect(parseLocationInput('geo:51.5074,-0.1278?z=12')).toEqual({
      lat: 51.5074,
      lng: -0.1278,
      zoom: 12,
    })

    // Invalid inputs and unsafe URLs
    expect(parseLocationInput('')).toBeNull()
    expect(parseLocationInput('95, 10')).toBeNull()
    expect(parseLocationInput('10, 200')).toBeNull()
    expect(parseLocationInput('javascript:alert(1)')).toBeNull()
    expect(parseLocationInput('https://evil.example/52.37,4.89')).toBeNull()
  })

  // FR-MAP-008, FR-MAP-021, FR-MAP-026
  it('formats coordinates, builds OSM links, clamps height/zoom, offsets duplicates, and converts zoom to canvas scale', () => {
    expect(formatCoordinates(52.3702, 4.8952)).toBe('52.3702° N, 4.8952° E')
    expect(formatCoordinates(-33.8688, -70.6693)).toBe('33.8688° S, 70.6693° W')
    expect(formatDecimalCoordinates(-0, 0)).toBe('0, 0')
    expect(osmExternalUrl(52.3702, 4.8952, 14)).toBe(
      'https://www.openstreetmap.org/?mlat=52.3702&mlon=4.8952#map=14/52.3702/4.8952',
    )
    expect(clampMapHeight(50)).toBe(MAP_MIN_HEIGHT)
    expect(clampMapHeight(5000)).toBe(MAP_MAX_HEIGHT)
    expect(clampMapHeight(Number.NaN)).toBe(MAP_DEFAULT_HEIGHT)
    expect(clampMapZoom(100)).toBe(19)
    expect(clampMapZoom(-5)).toBe(1)
    expect(mapZoomToScale(DEFAULT_MAP_ZOOM)).toBe(1)
    expect(mapZoomToScale(DEFAULT_MAP_ZOOM + 1)).toBeGreaterThan(1)
    expect(mapZoomToScale(DEFAULT_MAP_ZOOM - 1)).toBeLessThan(1)
    expect(offsetDuplicateCoordinates({ lat: 52.37, lng: 4.89 })).toEqual({
      lat: 52.372,
      lng: 4.892,
    })
  })

  // FR-MAP-032: content-driven viewport bounds for 0, 1, coincident, spread, and antimeridian pins
  it('computes viewport fit for empty, single, coincident, spread, and antimeridian pin sets', () => {
    // 0 pins -> world default
    expect(mapBoundsForPins([])).toEqual({
      kind: 'empty',
      center: [EMPTY_MAP_VIEW.lng, EMPTY_MAP_VIEW.lat],
      zoom: EMPTY_MAP_VIEW.zoom,
    })

    // 1 pin -> centered at default zoom
    expect(
      mapBoundsForPins([{ coordinates: { lat: 52.3702, lng: 4.8952 } }]),
    ).toEqual({
      kind: 'single',
      center: [4.8952, 52.3702],
      zoom: DEFAULT_MAP_ZOOM,
    })

    // Coincident pins -> centered at default zoom
    expect(
      mapBoundsForPins([
        { coordinates: { lat: 52.3702, lng: 4.8952 } },
        { coordinates: { lat: 52.3702, lng: 4.8952 } },
      ]),
    ).toEqual({
      kind: 'single',
      center: [4.8952, 52.3702],
      zoom: DEFAULT_MAP_ZOOM,
    })

    // Spread pins -> bounding box (unplaced null-coordinate pins skipped)
    const spread = mapBoundsForPins([
      { coordinates: { lat: 52.3702, lng: 4.8952 } },
      { coordinates: null },
      { coordinates: { lat: 48.8566, lng: 2.3522 } },
      { coordinates: { lat: 51.5074, lng: -0.1278 } },
    ])
    expect(spread).toEqual({
      kind: 'bounds',
      bounds: [
        [-0.1278, 48.8566],
        [4.8952, 52.3702],
      ],
      maxZoom: FIT_MAX_MAP_ZOOM,
    })

    // Antimeridian pins (Tokyo +139.7 & Honolulu -157.8, Pacific span ~62.5° < Atlantic ~297.5°)
    const pacific = mapBoundsForPins([
      { coordinates: { lat: 35.6762, lng: 139.6503 } },
      { coordinates: { lat: 21.3069, lng: -157.8583 } },
    ])
    expect(pacific.kind).toBe('bounds')
    if (pacific.kind === 'bounds') {
      expect(pacific.bounds[1][0] - pacific.bounds[0][0]).toBeLessThan(100)
      expect(pacific.bounds[0][1]).toBe(21.3069)
      expect(pacific.bounds[1][1]).toBe(35.6762)
    }
  })
})

describe('mapValues — icons, colors, property links, tolerant CRDT resolution, and remapping', () => {
  // FR-MAP-028: curated vector icons, single emoji graphemes, named inks & hex colors
  it('validates pin icons and resolves named inks and hex colors safely', () => {
    expect(readMapIcon('star')).toBe('star')
    expect(builtinMapPinIconName('star')).toBe('pin-star')
    expect(isEmojiPinIcon('☕')).toBe(true)
    expect(readMapIcon('☕')).toBe('☕')
    expect(builtinMapPinIconName('☕')).toBeNull()
    expect(isEmojiPinIcon('👨‍👩‍👧‍👦')).toBe(true)
    expect(readMapIcon('not-an-icon')).toBeNull()
    expect(readMapIcon('ab')).toBeNull()
    expect(isEmojiPinIcon('ab')).toBe(false)

    expect(readMapColor('red')).toBe('red')
    expect(readMapColor('#ff5500')).toBe('#ff5500')
    expect(readMapColor('transparent')).toBeNull()
    expect(readMapColor('not-a-color')).toBeNull()
    expect(mapColorCss('teal')).toBe('var(--ink-teal-stroke)')
    expect(mapColorCss('#123456')).toBe('#123456')
    expect(mapColorHex('blue')).toBe('#1971c2')
    expect(mapColorHex('#abcdef')).toBe('#abcdef')
  })

  // FR-MAP-030, FR-MAP-031: property compatibility and write-through serialization
  it('checks compatible property types and serializes linked write-through values', () => {
    expect(isCompatibleMapPropertyType('coordinates', 'coordinates')).toBe(true)
    expect(isCompatibleMapPropertyType('coordinates', 'string')).toBe(false)
    expect(
      isCompatibleMapPropertyType('coordinates', 'string', '52.3702, 4.8952'),
    ).toBe(true)
    // Non-string properties whose formatted preview looks like coordinates/URL must be rejected.
    expect(
      isCompatibleMapPropertyType('coordinates', 'reference', '52.3702, 4.8952'),
    ).toBe(false)
    expect(
      isCompatibleMapPropertyType(
        'coordinates',
        'url',
        'https://www.openstreetmap.org/?mlat=52.3702&mlon=4.8952',
      ),
    ).toBe(false)
    expect(isCompatibleMapPropertyType('name', 'string')).toBe(true)
    expect(isCompatibleMapPropertyType('name', 'integer')).toBe(true)
    expect(isCompatibleMapPropertyType('name', 'boolean')).toBe(true)
    expect(isCompatibleMapPropertyType('icon', 'string')).toBe(true)
    expect(isCompatibleMapPropertyType('icon', 'color')).toBe(false)
    expect(isCompatibleMapPropertyType('color', 'color')).toBe(true)
    expect(isCompatibleMapPropertyType('color', 'string')).toBe(true)
    expect(isCompatibleMapPropertyType('color', 'coordinates')).toBe(false)

    // System `title` property always serializes as a plain string, even when initially unset or typed.
    expect(linkedMapStoredValue('name', 'Amsterdam HQ', undefined, 'title')).toBe(
      'Amsterdam HQ',
    )
    expect(
      linkedMapStoredValue(
        'name',
        'Amsterdam HQ',
        { type: 'string', value: 'Old' },
        'title',
      ),
    ).toBe('Amsterdam HQ')
    // Deleted/missing non-title user properties are rejected (locked) rather than recreated.
    expect(linkedMapStoredValue('name', 'Foo', undefined, 'custom')).toBeUndefined()
    expect(
      linkedMapStoredValue('coordinates', { lat: 1, lng: 2 }, undefined, 'loc'),
    ).toBeUndefined()
    // Empty writable `coordinates` field (`{ type: 'coordinates', value: null }`) is writable.
    expect(
      linkedMapStoredValue(
        'coordinates',
        { lat: 52.3702, lng: 4.8952 },
        { type: 'coordinates', value: null },
        'hq',
      ),
    ).toEqual({ type: 'coordinates', value: { lat: 52.3702, lng: 4.8952 } })
    expect(mapStoredValue('coordinates', null)).toEqual({
      type: 'coordinates',
      value: null,
    })

    expect(
      linkedMapStoredValue(
        'coordinates',
        { lat: 52.3702, lng: 4.8952 },
        { type: 'coordinates', value: { lat: 0, lng: 0 } },
      ),
    ).toEqual({ type: 'coordinates', value: { lat: 52.3702, lng: 4.8952 } })

    // Named ink written into a `color` page property converts to `#rrggbb`.
    expect(
      linkedMapStoredValue('color', 'red', { type: 'color', value: '#000000' }),
    ).toEqual({ type: 'color', value: '#e03131' })

    // Named ink written into a `string` page property keeps its ink name.
    expect(
      linkedMapStoredValue('color', 'red', { type: 'string', value: 'blue' }),
    ).toEqual({ type: 'string', value: 'red' })

    expect(
      linkedMapStoredValue('icon', '☕', { type: 'string', value: 'pin' }),
    ).toEqual({ type: 'string', value: '☕' })

    expect(mapStoredValue('coordinates', { lat: 52.3702, lng: 4.8952 })).toEqual({
      type: 'coordinates',
      value: { lat: 52.3702, lng: 4.8952 },
    })
  })

  // FR-MAP-003, FR-MAP-029, FR-MAP-030, FR-MAP-031, FR-MAP-033, FR-MAP-035
  it('tolerantly resolves pins, pin-to-pin links, live linked properties, locking, and unplaced statuses', () => {
    const blocks: CoreBlock[] = [
      {
        id: PIN_1,
        type: 'map_object',
        kind: 'pin',
        coordinates: mapPropertyLinkValue({ $ref: DOC_A, property: 'hq' }),
        name: mapPropertyLinkValue({ $ref: DOC_A, property: 'title' }),
        icon: mapPropertyLinkValue({ $ref: DOC_A, property: 'badge' }),
        color: mapPropertyLinkValue({ $ref: DOC_A, property: 'accent' }),
      },
      {
        id: PIN_2,
        type: 'map_object',
        kind: 'pin',
        coordinates: mapPropertyLinkValue({ $ref: DOC_B, property: 'secret' }),
        name: 'Redacted pin',
        icon: 'invalid-icon',
        color: 'invalid-color',
      },
      {
        id: PIN_3,
        type: 'map_object',
        kind: 'pin',
        coordinates: { lat: 48.8566, lng: 2.3522 },
        name: 'Paris',
        icon: 'flag',
        color: 'green',
      },
      {
        id: LINK_1,
        type: 'map_object',
        kind: 'link',
        start: PIN_1,
        end: PIN_3,
        name: mapPropertyLinkValue({ $ref: DOC_A, property: 'route' }),
        color: 'orange',
        stroke_style: 'dashed',
        arrow: 'both',
      },
      // Self-loop or dangling link is ignored tolerantly.
      {
        id: LINK_2,
        type: 'map_object',
        kind: 'link',
        start: PIN_1,
        end: PIN_1,
      },
      // Non-map_object block is ignored.
      { id: '0190a000-0000-7000-8000-000000009999', type: 'text', value: 'hi' },
    ]

    const docAProps: Record<string, unknown> = {
      title: { type: 'string', value: 'HQ Office' },
      hq: { type: 'coordinates', value: { lat: 52.3702, lng: 4.8952 } },
      badge: { type: 'string', value: 'building' },
      accent: { type: 'color', value: '#112233' },
      route: { type: 'string', value: 'Eurostar' },
    }

    const objects = resolveMapObjects(blocks, true, (docId) => {
      if (docId === DOC_A) {
        return {
          writable: false,
          properties: docAProps,
        }
      }
      if (docId === DOC_B) {
        return {
          writable: false,
          redacted: true,
          properties: {},
        }
      }
      return undefined
    })

    expect(objects).toHaveLength(4)

    const pin1 = objects[0]
    expect(pin1?.kind).toBe('pin')
    if (pin1?.kind === 'pin') {
      expect(pin1.coordinates).toEqual({ lat: 52.3702, lng: 4.8952 })
      expect(pin1.coordinatesStatus).toBe('resolved')
      expect(pin1.name).toBe('HQ Office')
      expect(pin1.icon).toBe('building')
      expect(pin1.color).toBe('#112233')
      // DOC_A is read-only -> every linked property is locked.
      expect(pin1.locked).toEqual(['coordinates', 'name', 'icon', 'color'])
    }

    const pin2 = objects[1]
    expect(pin2?.kind).toBe('pin')
    if (pin2?.kind === 'pin') {
      expect(pin2.coordinates).toBeNull()
      expect(pin2.coordinatesStatus).toBe('redacted')
      expect(pin2.icon).toBe('pin')
      expect(pin2.color).toBe('blue')
      expect(pin2.locked).toEqual(['coordinates'])
    }

    const link1 = objects[3]
    expect(link1?.kind).toBe('link')
    if (link1?.kind === 'link') {
      expect(link1.start).toBe(PIN_1)
      expect(link1.end).toBe(PIN_3)
      expect(link1.name).toBe('Eurostar')
      expect(link1.stroke_style).toBe('dashed')
      expect(link1.arrow).toBe('both')
      expect(link1.locked).toEqual(['name'])
    }

    // Empty writable linked `coordinates` (`{ type: 'coordinates', value: null }`) resolves
    // as `waiting` and stays unlocked so writers can populate it from the pin inspector.
    const [emptyLinked] = resolveMapObjects(
      [
        {
          id: PIN_1,
          type: 'map_object',
          kind: 'pin',
          coordinates: mapPropertyLinkValue({ $ref: DOC_A, property: 'emptyLoc' }),
          name: mapPropertyLinkValue({ $ref: DOC_A, property: 'title' }),
        },
      ],
      true,
      () => ({
        writable: true,
        properties: {
          emptyLoc: { type: 'coordinates', value: null },
        },
      }),
    )
    expect(emptyLinked?.kind).toBe('pin')
    if (emptyLinked?.kind === 'pin') {
      expect(emptyLinked.coordinates).toBeNull()
      expect(emptyLinked.coordinatesStatus).toBe('waiting')
      expect(emptyLinked.locked).toEqual([])
    }
  })

  // FR-MAP-034: endpoint remapping on copy/paste and duplication, and style defaults
  it('remaps link endpoints cleanly and persists/reads valid MapStyle defaults', () => {
    const copy2 = mapObjectId('0190a000-0000-7000-8000-000000001009')
    const idMap = new Map([
      [PIN_1, PIN_3],
      [PIN_2, copy2],
    ])
    expect(
      remappedMapLinkEnds(
        { kind: 'link', start: PIN_1, end: PIN_2 },
        (id) => idMap.get(id),
      ),
    ).toEqual({
      start: PIN_3,
      end: copy2,
    })
    expect(
      remappedMapLinkEnds(
        { kind: 'link', start: PIN_1, end: 'missing' },
        (id) => idMap.get(id),
      ),
    ).toEqual({ start: PIN_3 })

    expect(readMapStyle(null)).toEqual(MAP_DEFAULT_STYLE)
    expect(
      readMapStyle({
        pinIcon: '☕',
        pinColor: 'teal',
        linkColor: 'orange',
        linkStrokeStyle: 'dotted',
        linkArrow: 'both',
      }),
    ).toEqual({
      pinIcon: '☕',
      pinColor: 'teal',
      linkColor: 'orange',
      linkStrokeStyle: 'dotted',
      linkArrow: 'both',
    })
  })

  // DR-0107, FR-MAP-042, FR-MAP-043, FR-MAP-046: tolerant display normalization,
  // style specs with provider attributions, compact CRDT diffs, and globe occlusion.
  it('normalizes untrusted display fields, resolves vector/satellite/topo styles, and detects globe occlusion', () => {
    expect(
      normalizeMapDisplay({
        basemap: 'unknown-style',
        mapTheme: 42,
        projection: 'flat-earth',
        labels: 'yes',
        buildings3d: 1,
        terrain: null,
        tilt3d: 'true',
        pinLabels: 0,
        scale: 'nautical',
      }),
    ).toEqual(DEFAULT_MAP_DISPLAY)
    expect(isDefaultMapDisplay(DEFAULT_MAP_DISPLAY)).toBe(true)
    expect(
      readMapDisplayFields({
        basemap: 'satellite',
        projection: 'globe',
        labels: false,
        bogus: 'ignored',
      }),
    ).toEqual({
      basemap: 'satellite',
      projection: 'globe',
      labels: false,
    })

    // Default values serialize as null so CRDT map:fields stays compact.
    expect(
      mapDisplayPatchToCrdtFields({
        basemap: 'satellite',
        projection: 'mercator',
        terrain: true,
        labels: true,
      }),
    ).toEqual({
      basemap: 'satellite',
      projection: null,
      terrain: true,
      labels: null,
    })

    expect(resolveMapStyleSpec(DEFAULT_MAP_DISPLAY, false).style).toBe(
      OPENFREEMAP_STYLES.positron,
    )
    expect(resolveMapStyleSpec(DEFAULT_MAP_DISPLAY, true).style).toBe(
      OPENFREEMAP_STYLES.dark,
    )
    expect(
      resolveMapStyleSpec(
        { ...DEFAULT_MAP_DISPLAY, basemap: 'minimal', mapTheme: 'dark' },
        false,
      ).style,
    ).toBe(OPENFREEMAP_STYLES.dark)
    expect(
      resolveMapStyleSpec(
        { ...DEFAULT_MAP_DISPLAY, basemap: 'detailed' },
        false,
      ).style,
    ).toBe(OPENFREEMAP_STYLES.liberty)
    expect(
      resolveMapStyleSpec(
        { ...DEFAULT_MAP_DISPLAY, basemap: 'detailed' },
        true,
      ).style,
    ).toBe(OPENFREEMAP_STYLES.fiord)
    expect(
      resolveMapStyleSpec(
        { ...DEFAULT_MAP_DISPLAY, basemap: 'detailed', mapTheme: 'light' },
        true,
      ).style,
    ).toBe(OPENFREEMAP_STYLES.liberty)

    const sat = resolveMapStyleSpec(
      { ...DEFAULT_MAP_DISPLAY, basemap: 'satellite', labels: false },
      false,
    )
    expect(sat.isRaster).toBe(true)
    expect(typeof sat.style).toBe('object')
    if (typeof sat.style === 'object') {
      const imagery = sat.style.sources['esri-imagery'] as {
        attribution?: string
      }
      expect(imagery.attribution).toBe(ESRI_ATTRIBUTION)
      const labelLayer = sat.style.layers.find(
        (l) => l.id === SATELLITE_LABELS_LAYER_ID,
      )
      expect(labelLayer?.layout).toEqual({ visibility: 'none' })
    }

    const topo = resolveMapStyleSpec(
      { ...DEFAULT_MAP_DISPLAY, basemap: 'topo' },
      false,
    )
    expect(topo.isRaster).toBe(true)
    if (typeof topo.style === 'object') {
      const src = topo.style.sources.opentopomap as { attribution?: string }
      expect(src.attribution).toBe(OPENTOPOMAP_ATTRIBUTION)
    }

    // Globe far-hemisphere occlusion (FR-MAP-043).
    expect(
      isGlobePointOccluded({ lat: 52, lng: 5 }, { lat: 48, lng: 2 }),
    ).toBe(false)
    expect(
      isGlobePointOccluded({ lat: 52, lng: 5 }, { lat: -52, lng: -175 }),
    ).toBe(true)
  })
})
