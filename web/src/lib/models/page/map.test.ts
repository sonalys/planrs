import { describe, expect, it } from 'vitest'
import { documentId } from '@/lib/models/ids'
import {
  DEFAULT_MAP_CONFIG,
  formatCoordinates,
  formatDecimalCoordinates,
  MAP_ZOOM_SCALES,
  MAX_MAP_HEIGHT,
  MAX_MAP_LABEL_LENGTH,
  MAX_MAP_ZOOM,
  MIN_MAP_HEIGHT,
  MIN_MAP_ZOOM,
  mapZoomToScale,
  osmExternalUrl,
  parseLocationInput,
  parseMapConfig,
} from './map'

describe('map model (DR-0099)', () => {
  // FR-MAP-001, FR-MAP-003
  it('exposes the default configuration and documented bounds', () => {
    expect(DEFAULT_MAP_CONFIG).toEqual({
      lat: 52.3702,
      lng: 4.8952,
      zoom: 13,
      height: 320,
    })
    expect(MIN_MAP_ZOOM).toBe(1)
    expect(MAX_MAP_ZOOM).toBe(19)
    expect(MIN_MAP_HEIGHT).toBe(200)
    expect(MAX_MAP_HEIGHT).toBe(640)
    expect(MAX_MAP_LABEL_LENGTH).toBe(200)
  })

  describe('parseMapConfig (FR-MAP-003, DR-0067)', () => {
    // FR-MAP-003
    it('parses a complete valid map configuration', () => {
      expect(
        parseMapConfig({
          lat: 52.3702,
          lng: 4.8952,
          zoom: 14,
          label: '  Amsterdam Centraal  ',
          height: 400,
        }),
      ).toEqual({
        lat: 52.3702,
        lng: 4.8952,
        zoom: 14,
        label: 'Amsterdam Centraal',
        height: 400,
      })
    })

    // FR-MAP-003
    it('accepts boundary coordinates and normalizes -0', () => {
      expect(parseMapConfig({ lat: -90, lng: -180 })).toEqual({
        lat: -90,
        lng: -180,
      })
      expect(parseMapConfig({ lat: 90, lng: 180 })).toEqual({
        lat: 90,
        lng: 180,
      })
      const zero = parseMapConfig({ lat: -0, lng: -0 })
      expect(zero).toEqual({ lat: 0, lng: 0 })
      expect(Object.is(zero?.lat, 0)).toBe(true)
      expect(Object.is(zero?.lng, 0)).toBe(true)
    })

    // FR-MAP-003
    it('rejects non-records, missing coordinates, non-finite values, and out-of-range coordinates', () => {
      expect(parseMapConfig(null)).toBeUndefined()
      expect(parseMapConfig(undefined)).toBeUndefined()
      expect(parseMapConfig('52.3702, 4.8952')).toBeUndefined()
      expect(parseMapConfig([52.3702, 4.8952])).toBeUndefined()
      expect(parseMapConfig({ lat: 52.3702 })).toBeUndefined()
      expect(parseMapConfig({ lng: 4.8952 })).toBeUndefined()
      expect(parseMapConfig({ lat: '52.3702', lng: 4.8952 })).toBeUndefined()
      expect(parseMapConfig({ lat: Number.NaN, lng: 4.8952 })).toBeUndefined()
      expect(
        parseMapConfig({ lat: Number.POSITIVE_INFINITY, lng: 4.8952 }),
      ).toBeUndefined()
      expect(parseMapConfig({ lat: 90.0001, lng: 0 })).toBeUndefined()
      expect(parseMapConfig({ lat: -90.1, lng: 0 })).toBeUndefined()
      expect(parseMapConfig({ lat: 0, lng: 180.0001 })).toBeUndefined()
      expect(parseMapConfig({ lat: 0, lng: -180.1 })).toBeUndefined()
    })

    // FR-MAP-003
    it('clamps optional finite zoom and height and ignores invalid optional fields', () => {
      expect(
        parseMapConfig({
          lat: 48.8566,
          lng: 2.3522,
          zoom: 0,
          height: 100,
        }),
      ).toEqual({
        lat: 48.8566,
        lng: 2.3522,
        zoom: MIN_MAP_ZOOM,
        height: MIN_MAP_HEIGHT,
      })

      expect(
        parseMapConfig({
          lat: 48.8566,
          lng: 2.3522,
          zoom: 99,
          height: 2000,
        }),
      ).toEqual({
        lat: 48.8566,
        lng: 2.3522,
        zoom: MAX_MAP_ZOOM,
        height: MAX_MAP_HEIGHT,
      })

      expect(
        parseMapConfig({
          lat: 48.8566,
          lng: 2.3522,
          zoom: 12.6,
          height: 320.4,
        }),
      ).toEqual({
        lat: 48.8566,
        lng: 2.3522,
        zoom: 13,
        height: 320,
      })

      expect(
        parseMapConfig({
          lat: 48.8566,
          lng: 2.3522,
          zoom: '14',
          height: Number.NaN,
          label: '   ',
          extraUnknownField: 'kept-elsewhere',
        }),
      ).toEqual({
        lat: 48.8566,
        lng: 2.3522,
      })
    })

    // FR-MAP-003
    it('bounds long labels to 200 characters without mutating the input record', () => {
      const raw = {
        lat: 35.6762,
        lng: 139.6503,
        label: `  ${'東京'.repeat(120)}  `,
      }
      const snapshot = { ...raw }
      const parsed = parseMapConfig(raw)
      expect(parsed?.label).toBeDefined()
      expect(Array.from(parsed?.label ?? '').length).toBe(MAX_MAP_LABEL_LENGTH)
      expect(raw).toEqual(snapshot)
    })

    // FR-MAP-003, FR-MAP-013
    it('parses optional linked location references tolerantly with or without stored coordinates', () => {
      const targetId = documentId('0190a000-0000-7000-8000-00000000aa11')

      expect(
        parseMapConfig({
          lat: 48.8566,
          lng: 2.3522,
          zoom: 14,
          ref: { $ref: targetId, property: '  venue.location  ' },
        }),
      ).toEqual({
        lat: 48.8566,
        lng: 2.3522,
        zoom: 14,
        ref: { $ref: targetId, property: 'venue.location' },
      })

      // Valid ref without lat/lng falls back to DEFAULT_MAP_CONFIG coordinates.
      expect(
        parseMapConfig({
          ref: { $ref: targetId, property: 'location' },
          label: 'Office',
        }),
      ).toEqual({
        lat: DEFAULT_MAP_CONFIG.lat,
        lng: DEFAULT_MAP_CONFIG.lng,
        label: 'Office',
        ref: { $ref: targetId, property: 'location' },
      })

      // Invalid refs are dropped while preserving valid coordinates.
      expect(
        parseMapConfig({
          lat: 52.3702,
          lng: 4.8952,
          ref: { $ref: 'not-a-uuid', property: 'location' },
        }),
      ).toEqual({
        lat: 52.3702,
        lng: 4.8952,
      })
      expect(
        parseMapConfig({
          lat: 52.3702,
          lng: 4.8952,
          ref: { $ref: targetId, property: '   ' },
        }),
      ).toEqual({
        lat: 52.3702,
        lng: 4.8952,
      })
      expect(
        parseMapConfig({
          lat: 52.3702,
          lng: 4.8952,
          ref: { $ref: targetId, property: 'bad\u0007prop' },
        }),
      ).toEqual({
        lat: 52.3702,
        lng: 4.8952,
      })

      // Invalid ref without valid coordinates is rejected.
      expect(
        parseMapConfig({
          ref: { $ref: 'not-a-uuid', property: 'location' },
        }),
      ).toBeUndefined()
      expect(
        parseMapConfig({
          ref: { $ref: targetId, property: '' },
        }),
      ).toBeUndefined()
    })
  })

  describe('parseLocationInput (FR-MAP-008)', () => {
    // FR-MAP-008
    it('parses comma-separated and whitespace-separated decimal coordinates', () => {
      expect(parseLocationInput('52.3702, 4.8952')).toEqual({
        lat: 52.3702,
        lng: 4.8952,
      })
      expect(parseLocationInput('-33.8688,151.2093')).toEqual({
        lat: -33.8688,
        lng: 151.2093,
      })
      expect(parseLocationInput('  40.7128   -74.006  ')).toEqual({
        lat: 40.7128,
        lng: -74.006,
      })
      expect(parseLocationInput('+52.3702, -4.8952')).toEqual({
        lat: 52.3702,
        lng: -4.8952,
      })
    })

    // FR-MAP-008
    it('round-trips formatted cardinal coordinates', () => {
      expect(parseLocationInput('52.3702° N, 4.8952° E')).toEqual({
        lat: 52.3702,
        lng: 4.8952,
      })
      expect(parseLocationInput('33.8688° S, 74.0060° W')).toEqual({
        lat: -33.8688,
        lng: -74.006,
      })
    })

    // FR-MAP-008
    it('parses OpenStreetMap #map= and ?mlat=&mlon= URLs', () => {
      expect(
        parseLocationInput(
          'https://www.openstreetmap.org/#map=15/52.3702/4.8952',
        ),
      ).toEqual({
        lat: 52.3702,
        lng: 4.8952,
        zoom: 15,
      })

      expect(
        parseLocationInput(
          'https://www.openstreetmap.org/?mlat=48.8566&mlon=2.3522#map=16/48.8500/2.3500',
        ),
      ).toEqual({
        lat: 48.8566,
        lng: 2.3522,
        zoom: 16,
      })

      expect(
        parseLocationInput(
          'https://openstreetmap.org/?mlat=-33.8688&mlon=151.2093',
        ),
      ).toEqual({
        lat: -33.8688,
        lng: 151.2093,
      })
    })

    // FR-MAP-008
    it('parses Google Maps @lat,lng,Zz and ?q=lat,lng URLs', () => {
      expect(
        parseLocationInput(
          'https://www.google.com/maps/place/Amsterdam/@52.3702,4.8952,14z/data=!3m1!4b1',
        ),
      ).toEqual({
        lat: 52.3702,
        lng: 4.8952,
        zoom: 14,
      })

      expect(
        parseLocationInput('https://maps.google.com/?q=35.6762,139.6503'),
      ).toEqual({
        lat: 35.6762,
        lng: 139.6503,
      })

      expect(
        parseLocationInput(
          'https://www.google.co.uk/maps?q=loc:51.5074,-0.1278&z=12',
        ),
      ).toEqual({
        lat: 51.5074,
        lng: -0.1278,
        zoom: 12,
      })

      expect(
        parseLocationInput(
          'https://www.google.com/maps/@37.7749,-122.4194,25z',
        ),
      ).toEqual({
        lat: 37.7749,
        lng: -122.4194,
        zoom: MAX_MAP_ZOOM,
      })
    })

    // FR-MAP-008
    it('parses geo: URIs with optional altitude and zoom', () => {
      expect(parseLocationInput('geo:52.3702,4.8952')).toEqual({
        lat: 52.3702,
        lng: 4.8952,
      })
      expect(parseLocationInput('GEO:-33.8688,151.2093,42?z=16')).toEqual({
        lat: -33.8688,
        lng: 151.2093,
        zoom: 16,
      })
      expect(parseLocationInput('geo:40.7128,-74.006;u=25?z=11')).toEqual({
        lat: 40.7128,
        lng: -74.006,
        zoom: 11,
      })
    })

    // FR-MAP-008
    it('rejects malformed, out-of-range, or unrelated inputs', () => {
      expect(parseLocationInput('')).toBeNull()
      expect(parseLocationInput('   ')).toBeNull()
      expect(parseLocationInput('Amsterdam')).toBeNull()
      expect(parseLocationInput('52.3702')).toBeNull()
      expect(parseLocationInput('52.3702, 4.8952, 13')).toBeNull()
      expect(parseLocationInput('91, 4.8952')).toBeNull()
      expect(parseLocationInput('52.3702, 181')).toBeNull()
      expect(parseLocationInput('geo:95,10')).toBeNull()
      expect(parseLocationInput('geo:52.3702')).toBeNull()
      expect(
        parseLocationInput('https://example.com/@52.3702,4.8952,13z'),
      ).toBeNull()
      expect(
        parseLocationInput(
          'https://evil-openstreetmap.org/#map=13/52.3702/4.8952',
        ),
      ).toBeNull()
      expect(parseLocationInput('javascript:alert(1)')).toBeNull()
    })
  })

  describe('formatCoordinates & osmExternalUrl (FR-MAP-002)', () => {
    // FR-MAP-002
    it('formats coordinates with four decimals and N/S E/W hemispheres', () => {
      expect(formatCoordinates(52.3702, 4.8952)).toBe('52.3702° N, 4.8952° E')
      expect(formatCoordinates(-33.8688, 151.2093)).toBe(
        '33.8688° S, 151.2093° E',
      )
      expect(formatCoordinates(40.7128, -74.006)).toBe('40.7128° N, 74.0060° W')
      expect(formatCoordinates(-22.9068, -43.1729)).toBe(
        '22.9068° S, 43.1729° W',
      )
      expect(formatCoordinates(0, 0)).toBe('0.0000° N, 0.0000° E')
    })

    // FR-MAP-002
    it('formats decimal coordinates cleanly for clipboard and editor prefill', () => {
      expect(formatDecimalCoordinates(52.3702, 4.8952)).toBe('52.3702, 4.8952')
      expect(formatDecimalCoordinates(52.370212345, -4.895298765)).toBe(
        '52.370212, -4.895299',
      )
    })

    // FR-MAP-002
    it('builds a valid external OpenStreetMap URL that round-trips through parseLocationInput', () => {
      const url = osmExternalUrl(52.3702, 4.8952, 15)
      expect(url).toBe(
        'https://www.openstreetmap.org/?mlat=52.3702&mlon=4.8952#map=15/52.3702/4.8952',
      )
      expect(parseLocationInput(url)).toEqual({
        lat: 52.3702,
        lng: 4.8952,
        zoom: 15,
      })

      expect(osmExternalUrl(52.3702, 4.8952)).toBe(
        'https://www.openstreetmap.org/?mlat=52.3702&mlon=4.8952#map=13/52.3702/4.8952',
      )
      expect(osmExternalUrl(52.3702, 4.8952, 99)).toBe(
        'https://www.openstreetmap.org/?mlat=52.3702&mlon=4.8952#map=19/52.3702/4.8952',
      )
    })
  })

  describe('mapZoomToScale (FR-MAP-021)', () => {
    // FR-MAP-021
    it('maps integer zoom levels 1..19 monotonically onto 10%..400% anchored at 100% for default zoom', () => {
      expect(MAP_ZOOM_SCALES).toHaveLength(MAX_MAP_ZOOM - MIN_MAP_ZOOM + 1)
      expect(mapZoomToScale(MIN_MAP_ZOOM)).toBe(0.1)
      expect(mapZoomToScale(DEFAULT_MAP_CONFIG.zoom ?? 13)).toBe(1)
      expect(mapZoomToScale(14)).toBe(1.25)
      expect(mapZoomToScale(12)).toBe(0.9)
      expect(mapZoomToScale(MAX_MAP_ZOOM)).toBe(4)

      for (let z = MIN_MAP_ZOOM; z < MAX_MAP_ZOOM; z += 1) {
        expect(mapZoomToScale(z + 1)).toBeGreaterThan(mapZoomToScale(z))
      }
    })

    // FR-MAP-021
    it('interpolates fractional wheel zoom smoothly and clamps out-of-range or non-finite values', () => {
      expect(mapZoomToScale(13.4)).toBeCloseTo(1.1, 6)
      expect(mapZoomToScale(12.5)).toBeCloseTo(0.95, 6)
      expect(mapZoomToScale(0)).toBe(0.1)
      expect(mapZoomToScale(-10)).toBe(0.1)
      expect(mapZoomToScale(25)).toBe(4)
      expect(mapZoomToScale(Number.NaN)).toBe(1)
      expect(mapZoomToScale(Number.POSITIVE_INFINITY)).toBe(1)
    })
  })
})
