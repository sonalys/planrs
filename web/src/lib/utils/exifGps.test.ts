import { describe, expect, it } from 'vitest'
import {
  extractExifGpsFromBytes,
  extractExifGpsFromFile,
  normalizeExifGpsCoordinates,
} from './exifGps'

function buildTiffWithGps(options: {
  littleEndian: boolean
  latRef: string
  latDms: Array<[number, number]>
  lngRef: string
  lngDms: Array<[number, number]>
}): Uint8Array {
  const { littleEndian, latRef, latDms, lngRef, lngDms } = options
  const totalSize = 256
  const bytes = new Uint8Array(totalSize)
  const view = new DataView(bytes.buffer)

  if (littleEndian) {
    bytes[0] = 0x49
    bytes[1] = 0x49
  } else {
    bytes[0] = 0x4d
    bytes[1] = 0x4d
  }
  view.setUint16(2, 0x002a, littleEndian)
  view.setUint32(4, 8, littleEndian)

  const ifd0Start = 8
  view.setUint16(ifd0Start, 1, littleEndian)
  const gpsIfdStart = 26
  view.setUint16(ifd0Start + 2, 0x8825, littleEndian)
  view.setUint16(ifd0Start + 4, 4, littleEndian)
  view.setUint32(ifd0Start + 6, 1, littleEndian)
  view.setUint32(ifd0Start + 10, gpsIfdStart, littleEndian)
  view.setUint32(ifd0Start + 14, 0, littleEndian)

  view.setUint16(gpsIfdStart, 4, littleEndian)
  const latDataOffset = 80
  const lngDataOffset = 112

  const writeEntry = (
    index: number,
    tag: number,
    type: number,
    count: number,
    valueOrOffset: number,
  ) => {
    const pos = gpsIfdStart + 2 + index * 12
    view.setUint16(pos, tag, littleEndian)
    view.setUint16(pos + 2, type, littleEndian)
    view.setUint32(pos + 4, count, littleEndian)
    view.setUint32(pos + 8, valueOrOffset, littleEndian)
  }

  writeEntry(0, 0x0001, 2, 2, 0)
  bytes[gpsIfdStart + 2 + 8] = latRef.charCodeAt(0)
  bytes[gpsIfdStart + 2 + 9] = 0

  writeEntry(1, 0x0002, 5, latDms.length, latDataOffset)

  writeEntry(2, 0x0003, 2, 2, 0)
  bytes[gpsIfdStart + 2 + 2 * 12 + 8] = lngRef.charCodeAt(0)
  bytes[gpsIfdStart + 2 + 2 * 12 + 9] = 0

  writeEntry(3, 0x0004, 5, lngDms.length, lngDataOffset)
  view.setUint32(gpsIfdStart + 2 + 4 * 12, 0, littleEndian)

  latDms.forEach(([num, den], idx) => {
    view.setUint32(latDataOffset + idx * 8, num, littleEndian)
    view.setUint32(latDataOffset + idx * 8 + 4, den, littleEndian)
  })
  lngDms.forEach(([num, den], idx) => {
    view.setUint32(lngDataOffset + idx * 8, num, littleEndian)
    view.setUint32(lngDataOffset + idx * 8 + 4, den, littleEndian)
  })

  return bytes
}

function wrapJpegExif(tiff: Uint8Array): Uint8Array {
  const segLen = 2 + 6 + tiff.length
  const out = new Uint8Array(2 + 2 + segLen + 2)
  const view = new DataView(out.buffer)
  out[0] = 0xff
  out[1] = 0xd8
  out[2] = 0xff
  out[3] = 0xe1
  view.setUint16(4, segLen, false)
  out.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6)
  out.set(tiff, 12)
  out[out.length - 2] = 0xff
  out[out.length - 1] = 0xd9
  return out
}

function wrapWebpExif(tiff: Uint8Array): Uint8Array {
  const padded = tiff.length + (tiff.length & 1)
  const total = 12 + 8 + padded
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  out.set([0x52, 0x49, 0x46, 0x46], 0)
  view.setUint32(4, total - 8, true)
  out.set([0x57, 0x45, 0x42, 0x50], 8)
  out.set([0x45, 0x58, 0x49, 0x46], 12)
  view.setUint32(16, tiff.length, true)
  out.set(tiff, 20)
  return out
}

function wrapPngExif(tiff: Uint8Array): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const out = new Uint8Array(sig.length + 12 + tiff.length + 12)
  const view = new DataView(out.buffer)
  out.set(sig, 0)
  let pos = sig.length
  view.setUint32(pos, tiff.length, false)
  out.set([0x65, 0x58, 0x49, 0x66], pos + 4)
  out.set(tiff, pos + 8)
  pos += 12 + tiff.length
  view.setUint32(pos, 0, false)
  out.set([0x49, 0x45, 0x4e, 0x44], pos + 4)
  return out
}

describe('exifGps', () => {
  it('extracts GPS coordinates from little-endian and big-endian JPEG, WebP, PNG, and TIFF EXIF headers', async () => {
    const sfTiff = buildTiffWithGps({
      littleEndian: true,
      latRef: 'N',
      latDms: [
        [37, 1],
        [46, 1],
        [2974, 100],
      ],
      lngRef: 'W',
      lngDms: [
        [122, 1],
        [25, 1],
        [989, 100],
      ],
    })
    const jpeg = wrapJpegExif(sfTiff)
    expect(extractExifGpsFromBytes(jpeg)).toEqual({
      lat: 37.774928,
      lng: -122.419414,
    })

    const fileCoords = await extractExifGpsFromFile(
      new File([new Uint8Array(jpeg)], 'sf.jpg', { type: 'image/jpeg' }),
    )
    expect(fileCoords).toEqual({ lat: 37.774928, lng: -122.419414 })

    const sydneyTiff = buildTiffWithGps({
      littleEndian: false,
      latRef: 'S',
      latDms: [
        [33, 1],
        [52, 1],
        [768, 100],
      ],
      lngRef: 'E',
      lngDms: [
        [151, 1],
        [12, 1],
        [3348, 100],
      ],
    })
    expect(extractExifGpsFromBytes(wrapWebpExif(sydneyTiff))).toEqual({
      lat: -33.8688,
      lng: 151.2093,
    })
    expect(extractExifGpsFromBytes(wrapPngExif(sydneyTiff))).toEqual({
      lat: -33.8688,
      lng: 151.2093,
    })
    expect(extractExifGpsFromBytes(sydneyTiff)).toEqual({
      lat: -33.8688,
      lng: 151.2093,
    })
  })

  it('rejects missing GPS, Null Island, division by zero, and truncated buffers safely', () => {
    const nullIsland = wrapJpegExif(
      buildTiffWithGps({
        littleEndian: true,
        latRef: 'N',
        latDms: [
          [0, 1],
          [0, 1],
          [0, 1],
        ],
        lngRef: 'E',
        lngDms: [
          [0, 1],
          [0, 1],
          [0, 1],
        ],
      }),
    )
    expect(extractExifGpsFromBytes(nullIsland)).toBeNull()

    const divZero = wrapJpegExif(
      buildTiffWithGps({
        littleEndian: true,
        latRef: 'N',
        latDms: [
          [48, 0],
          [0, 1],
          [0, 1],
        ],
        lngRef: 'E',
        lngDms: [
          [2, 1],
          [0, 1],
          [0, 1],
        ],
      }),
    )
    expect(extractExifGpsFromBytes(divZero)).toBeNull()

    expect(extractExifGpsFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull()
    expect(extractExifGpsFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04]))).toBeNull()
    expect(normalizeExifGpsCoordinates(91, 0)).toBeNull()
    expect(normalizeExifGpsCoordinates(0, 0)).toBeNull()
    expect(normalizeExifGpsCoordinates(51.5, 0)).toEqual({ lat: 51.5, lng: 0 })
  })
})
