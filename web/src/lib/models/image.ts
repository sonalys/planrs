import { tryDocumentId } from './ids'
import type { ImageBlockConfig } from './types'

/** The largest natural width or height an image block records, in pixels. */
const MAX_IMAGE_DIMENSION = 100_000
/** The longest text alternative an image block keeps, in characters. */
const IMAGE_ALT_LIMIT = 500

/** A natural width or height worth recording: a positive pixel count. */
export function imageDimension(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded >= 1 && rounded <= MAX_IMAGE_DIMENSION ? rounded : undefined
}

/**
 * A text alternative without control characters and without invisible
 * format characters, such as bidirectional overrides that would make it
 * read differently from what it says.
 */
function boundedAlt(alt: string): string {
  return Array.from(alt.replace(/\p{Cc}/gu, ' ').replace(/\p{Cf}/gu, ''))
    .slice(0, IMAGE_ALT_LIMIT)
    .join('')
    .trim()
}

/**
 * FR-IMAGE-011: an image's text alternative is its file name without the
 * extension, or `Image` when the file had no name.
 */
export function imageAltFromName(name: string): string {
  return boundedAlt(name.trim().replace(/\.[^./\\]*$/, '')) || 'Image'
}

/**
 * An image block's value read from untrusted input (the clipboard): null
 * unless it names a blob document by id (FR-IMAGE-021). A size is kept only
 * as a pair of plausible dimensions.
 */
export function parseImageConfig(value: unknown): ImageBlockConfig | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  const blob = tryDocumentId(record.blob)
  if (!blob) return null
  const width = imageDimension(record.width)
  const height = imageDimension(record.height)
  const alt = typeof record.alt === 'string' ? boundedAlt(record.alt) : ''
  return {
    blob,
    ...(width !== undefined && height !== undefined ? { width, height } : {}),
    ...(alt !== '' ? { alt } : {}),
  }
}
