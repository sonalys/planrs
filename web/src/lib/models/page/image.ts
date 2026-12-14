import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import type { ImageAlign, ImageBlockConfig } from '@/lib/models/types'
import type { LinkBlockEditor } from './link'

export type QueuedImageStatus = 'waiting' | 'uploading'

export type BlobQueueEvent = 'uploading' | 'waiting' | 'sent' | 'dropped'

export function defaultBlobUrl(id: DocumentId): string {
  return `/api/blobs/${encodeURIComponent(id)}`
}

export interface ImageLayout {
  displayWidth?: number | null

  align?: ImageAlign | 'left'
}

export type ImageBlockEditorSource = () => Pick<
  LinkBlockEditor,
  'writePageBlock'
> | null

const MAX_IMAGE_DIMENSION = 100_000

export const MIN_IMAGE_DISPLAY_WIDTH = 48

const IMAGE_ALT_LIMIT = 500

export function imageDimension(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded >= 1 && rounded <= MAX_IMAGE_DIMENSION ? rounded : undefined
}

export function imageDisplayWidth(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_IMAGE_DISPLAY_WIDTH &&
    value <= MAX_IMAGE_DIMENSION
    ? value
    : undefined
}

export function imageAlign(value: unknown): ImageAlign | undefined {
  return value === 'center' || value === 'right' ? value : undefined
}

function boundedAlt(alt: string): string {
  return Array.from(alt.replace(/\p{Cc}/gu, ' ').replace(/\p{Cf}/gu, ''))
    .slice(0, IMAGE_ALT_LIMIT)
    .join('')
    .trim()
}

export function imageAltFromName(name: string): string {
  return boundedAlt(name.trim().replace(/\.[^./\\]*$/, '')) || 'Image'
}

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
