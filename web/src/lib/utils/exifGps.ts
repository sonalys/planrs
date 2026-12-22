export interface ExifGpsCoordinates {
  lat: number
  lng: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] as const

function roundCoordinate(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return rounded === 0 ? 0 : rounded
}

export function normalizeExifGpsCoordinates(
  lat: number,
  lng: number,
): ExifGpsCoordinates | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null
  if (Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6) return null
  const roundedLat = roundCoordinate(lat)
  const roundedLng = roundCoordinate(lng)
  if (Math.abs(roundedLat) < 1e-6 && Math.abs(roundedLng) < 1e-6) return null
  return { lat: roundedLat, lng: roundedLng }
}

function matchesBytes(
  bytes: Uint8Array,
  offset: number,
  expected: readonly number[],
): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) return false
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected[index]) return false
  }
  return true
}

function readAsciiFourCC(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset + 4 > bytes.length) return ''
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  )
}

function readGpsAsciiRef(
  view: DataView,
  tiffStart: number,
  tiffLength: number,
  entryOffset: number,
  type: number,
  count: number,
  littleEndian: boolean,
): string | null {
  if (type !== 2 || count < 1) return null
  let valueStart: number
  if (count <= 4) {
    valueStart = entryOffset + 8
  } else {
    const rel = view.getUint32(tiffStart + entryOffset + 8, littleEndian)
    if (rel + count > tiffLength) return null
    valueStart = rel
  }
  const limit = Math.min(count, tiffLength - valueStart)
  for (let index = 0; index < limit; index += 1) {
    const code = view.getUint8(tiffStart + valueStart + index)
    if (code === 0 || code <= 0x20) continue
    return String.fromCharCode(code).toUpperCase()
  }
  return null
}

function readGpsDms(
  view: DataView,
  tiffStart: number,
  tiffLength: number,
  entryOffset: number,
  type: number,
  count: number,
  littleEndian: boolean,
): number | null {
  if ((type !== 5 && type !== 10) || count < 1 || count > 3) return null
  const valueOffset = view.getUint32(tiffStart + entryOffset + 8, littleEndian)
  if (valueOffset + count * 8 > tiffLength) return null
  const parts: number[] = []
  for (let index = 0; index < count; index += 1) {
    const pos = tiffStart + valueOffset + index * 8
    const numerator =
      type === 5
        ? view.getUint32(pos, littleEndian)
        : view.getInt32(pos, littleEndian)
    const denominator =
      type === 5
        ? view.getUint32(pos + 4, littleEndian)
        : view.getInt32(pos + 4, littleEndian)
    if (numerator < 0 || denominator <= 0) return null
    const value = numerator / denominator
    if (!Number.isFinite(value) || value < 0) return null
    parts.push(value)
  }
  const degrees = parts[0] ?? 0
  const minutes = parts[1] ?? 0
  const seconds = parts[2] ?? 0
  if (minutes > 60 || seconds > 60) return null
  return degrees + minutes / 60 + seconds / 3600
}

function parseTiffGps(
  view: DataView,
  tiffStart: number,
  tiffLength: number,
): ExifGpsCoordinates | null {
  if (tiffStart < 0 || tiffLength < 8 || tiffStart + tiffLength > view.byteLength) {
    return null
  }
  const byteOrder = view.getUint16(tiffStart, false)
  let littleEndian: boolean
  if (byteOrder === 0x4949) {
    littleEndian = true
  } else if (byteOrder === 0x4d4d) {
    littleEndian = false
  } else {
    return null
  }
  if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) return null

  const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian)
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiffLength) return null

  const ifd0Count = view.getUint16(tiffStart + ifd0Offset, littleEndian)
  let gpsIfdOffset: number | null = null
  for (let index = 0; index < ifd0Count; index += 1) {
    const entryOffset = ifd0Offset + 2 + index * 12
    if (entryOffset + 12 > tiffLength) break
    const tag = view.getUint16(tiffStart + entryOffset, littleEndian)
    if (tag !== 0x8825) continue
    const type = view.getUint16(tiffStart + entryOffset + 2, littleEndian)
    const count = view.getUint32(tiffStart + entryOffset + 4, littleEndian)
    if ((type === 4 || type === 13) && count >= 1) {
      gpsIfdOffset = view.getUint32(tiffStart + entryOffset + 8, littleEndian)
    }
    break
  }

  if (
    gpsIfdOffset === null ||
    gpsIfdOffset < 8 ||
    gpsIfdOffset + 2 > tiffLength
  ) {
    return null
  }

  const gpsCount = view.getUint16(tiffStart + gpsIfdOffset, littleEndian)
  let latRef: string | null = null
  let lngRef: string | null = null
  let latDms: number | null = null
  let lngDms: number | null = null

  for (let index = 0; index < gpsCount; index += 1) {
    const entryOffset = gpsIfdOffset + 2 + index * 12
    if (entryOffset + 12 > tiffLength) break
    const tag = view.getUint16(tiffStart + entryOffset, littleEndian)
    const type = view.getUint16(tiffStart + entryOffset + 2, littleEndian)
    const count = view.getUint32(tiffStart + entryOffset + 4, littleEndian)
    if (tag === 0x0001) {
      latRef = readGpsAsciiRef(
        view,
        tiffStart,
        tiffLength,
        entryOffset,
        type,
        count,
        littleEndian,
      )
    } else if (tag === 0x0002) {
      latDms = readGpsDms(
        view,
        tiffStart,
        tiffLength,
        entryOffset,
        type,
        count,
        littleEndian,
      )
    } else if (tag === 0x0003) {
      lngRef = readGpsAsciiRef(
        view,
        tiffStart,
        tiffLength,
        entryOffset,
        type,
        count,
        littleEndian,
      )
    } else if (tag === 0x0004) {
      lngDms = readGpsDms(
        view,
        tiffStart,
        tiffLength,
        entryOffset,
        type,
        count,
        littleEndian,
      )
    }
  }

  if ((latRef !== 'N' && latRef !== 'S') || (lngRef !== 'E' && lngRef !== 'W')) {
    return null
  }
  if (latDms === null || lngDms === null) return null

  const lat = latRef === 'S' ? -latDms : latDms
  const lng = lngRef === 'W' ? -lngDms : lngDms
  return normalizeExifGpsCoordinates(lat, lng)
}

function parseJpegGps(bytes: Uint8Array, view: DataView): ExifGpsCoordinates | null {
  let offset = 2
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) break
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1
    }
    if (offset >= bytes.length) break
    const marker = bytes[offset]
    offset += 1
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue
    }
    if (offset + 2 > bytes.length) break
    const segmentLength = view.getUint16(offset, false)
    if (segmentLength < 2 || offset + segmentLength > bytes.length) break
    if (
      marker === 0xe1 &&
      segmentLength >= 8 &&
      matchesBytes(bytes, offset + 2, EXIF_HEADER)
    ) {
      const found = parseTiffGps(view, offset + 8, segmentLength - 8)
      if (found) return found
    }
    offset += segmentLength
  }
  return null
}

function parseWebpGps(bytes: Uint8Array, view: DataView): ExifGpsCoordinates | null {
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const fourCC = readAsciiFourCC(bytes, offset)
    const chunkSize = view.getUint32(offset + 4, true)
    const dataStart = offset + 8
    if (dataStart + chunkSize > bytes.length) break
    if (fourCC === 'EXIF') {
      const hasPrefix =
        chunkSize >= EXIF_HEADER.length &&
        matchesBytes(bytes, dataStart, EXIF_HEADER)
      const tiffStart = hasPrefix ? dataStart + EXIF_HEADER.length : dataStart
      const tiffLength = hasPrefix ? chunkSize - EXIF_HEADER.length : chunkSize
      const found = parseTiffGps(view, tiffStart, tiffLength)
      if (found) return found
    }
    offset = dataStart + chunkSize + (chunkSize & 1)
  }
  return null
}

function parsePngGps(bytes: Uint8Array, view: DataView): ExifGpsCoordinates | null {
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const chunkLength = view.getUint32(offset, false)
    const chunkType = readAsciiFourCC(bytes, offset + 4)
    const dataStart = offset + 8
    if (dataStart + chunkLength + 4 > bytes.length) break
    if (chunkType === 'eXIf') {
      const found = parseTiffGps(view, dataStart, chunkLength)
      if (found) return found
    }
    if (chunkType === 'IEND') break
    offset = dataStart + chunkLength + 4
  }
  return null
}

export function extractExifGpsFromBytes(
  bytes: Uint8Array,
): ExifGpsCoordinates | null {
  if (bytes.byteLength < 8) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return parseJpegGps(bytes, view)
  }
  if (
    bytes.byteLength >= 12 &&
    readAsciiFourCC(bytes, 0) === 'RIFF' &&
    readAsciiFourCC(bytes, 8) === 'WEBP'
  ) {
    return parseWebpGps(bytes, view)
  }
  if (matchesBytes(bytes, 0, PNG_SIGNATURE)) {
    return parsePngGps(bytes, view)
  }
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d)
  ) {
    return parseTiffGps(view, 0, bytes.byteLength)
  }
  return null
}

export async function extractExifGpsFromFile(
  file: Blob,
): Promise<ExifGpsCoordinates | null> {
  try {
    const buffer = await file.arrayBuffer()
    return extractExifGpsFromBytes(new Uint8Array(buffer))
  } catch {
    return null
  }
}
