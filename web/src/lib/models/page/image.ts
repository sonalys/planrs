import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import type { ImageAlign, ImageBlockConfig } from '@/lib/models/types'
import type { LinkBlockEditor } from './link'

/** What an image queued on this device is doing (FR-IMAGE-038). */
export type QueuedImageStatus = 'waiting' | 'uploading'

/** A change to one queued image, for the blocks that show it. */
export type BlobQueueEvent = 'uploading' | 'waiting' | 'sent' | 'dropped'

/** Fallback blob download URL when no custom resolver is injected. */
export function defaultBlobUrl(id: DocumentId): string {
  return `/api/blobs/${encodeURIComponent(id)}`
}

/** A change of an image's layout; a field left out keeps its value. */
export interface ImageLayout {
  /** The width in CSS pixels, or null for the natural size again. */
  displayWidth?: number | null
  /** Where the image sits; `left` is the absence of an alignment. */
  align?: ImageAlign | 'left'
}

/**
 * The page editor as it is when the change is made, or null without one:
 * its history holds the page's block list (DR-0026).
 */
export type ImageBlockEditorSource = () => Pick<
  LinkBlockEditor,
  'writePageBlock'
> | null

/** The largest natural width or height an image block records, in pixels. */
const MAX_IMAGE_DIMENSION = 100_000
/** FR-IMAGE-043: the narrowest a writer can make an image, in pixels. */
export const MIN_IMAGE_DISPLAY_WIDTH = 48
/** The longest text alternative an image block keeps, in characters. */
const IMAGE_ALT_LIMIT = 500

/** A natural width or height worth recording: a positive pixel count. */
export function imageDimension(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded >= 1 && rounded <= MAX_IMAGE_DIMENSION ? rounded : undefined
}

/**
 * FR-IMAGE-048: a display width worth keeping: a whole number of pixels from
 * 48 to 100000 (DR-0049).
 */
export function imageDisplayWidth(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_IMAGE_DISPLAY_WIDTH &&
    value <= MAX_IMAGE_DIMENSION
    ? value
    : undefined
}

/** FR-IMAGE-048: an alignment worth keeping; left is the absence of one. */
export function imageAlign(value: unknown): ImageAlign | undefined {
  return value === 'center' || value === 'right' ? value : undefined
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
  const displayWidth = imageDisplayWidth(record.displayWidth)
  const align = imageAlign(record.align)
  return {
    blob,
    ...(width !== undefined && height !== undefined ? { width, height } : {}),
    ...(alt !== '' ? { alt } : {}),
    ...(displayWidth !== undefined ? { displayWidth } : {}),
    ...(align !== undefined ? { align } : {}),
  }
}
