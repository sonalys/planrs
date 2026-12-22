import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import { isColumnBlock, isRowBlock } from '@/lib/models/page/blockFields'
import { type FileBlockConfig, parseFileConfig } from '@/lib/models/page/file'
import { imageDimension } from '@/lib/models/page/image'
import type { CanvasObjectId, ColumnId, TableRowKey } from '@/lib/models/ids'
import type {
  CoreBlock,
  ImageBlockConfig,
  LinkBlockConfig,
  ViewBlockConfig,
} from '@/lib/models/types'

export const CANVAS_BLOCK_KINDS = [
  'image',
  'file',
  'link',
  'table',
  'checklist',
  'view',
  'list',
  'dict',
] as const
export type CanvasBlockKind = (typeof CANVAS_BLOCK_KINDS)[number]

export type CanvasLinkConfig = Omit<LinkBlockConfig, 'layout' | 'align'> & {
  layout?: 'stacked' | 'side'
}

export type CanvasImageFit = 'fit' | 'fill'

export const CANVAS_IMAGE_FITS: ReadonlyArray<{
  value: CanvasImageFit
  label: string
}> = [
  { value: 'fit', label: 'Fit image' },
  { value: 'fill', label: 'Fill with image' },
]

export function canvasImageFit(block: { fit?: unknown }): CanvasImageFit {
  return block.fit === 'fill' ? 'fill' : 'fit'
}

export function canvasImageNaturalSize(
  block?: CanvasBlockValue | null,
): { width: number; height: number } | null {
  if (block?.type !== 'image') return null
  const width = imageDimension(block.image.width)
  const height = imageDimension(block.image.height)
  if (width === undefined || height === undefined) return null
  return { width, height }
}

export function fittedCanvasImageRect(
  rect: { x: number; y: number; width: number; height: number },
  natural: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return { ...rect }
  }
  const scale = Math.min(
    rect.width / natural.width,
    rect.height / natural.height,
  )
  const width = natural.width * scale
  const height = natural.height * scale
  return {
    x: rect.x + (rect.width - width) / 2,
    y: rect.y + (rect.height - height) / 2,
    width,
    height,
  }
}

const CANVAS_LINK_STACKED_RATIO = 0.7

export function canvasLinkLayout(
  link: CanvasLinkConfig | null,
  width: number,
  height: number,
): 'stacked' | 'side' {
  if (link?.layout === 'side' || link?.layout === 'stacked') return link.layout
  return height >= width * CANVAS_LINK_STACKED_RATIO ? 'stacked' : 'side'
}

export type CanvasBlockValue =
  | { type: 'image'; image: ImageBlockConfig; fit?: 'fill' }
  | { type: 'file'; file: FileBlockConfig }
  | { type: 'link'; link: CanvasLinkConfig | null }
  | { type: 'table' }
  | { type: 'checklist' }
  | { type: 'view'; view: ViewBlockConfig | null }
  | { type: 'list' }
  | { type: 'dict' }

export const CANVAS_BLOCK_PROPERTY = 'block'

export const CANVAS_BLOCK_BAR_HEIGHT = 28

export const CANVAS_BLOCK_BAR_HEIGHT_COARSE = 36

export function canvasBlockBarHeight(coarse: boolean): number {
  return coarse ? CANVAS_BLOCK_BAR_HEIGHT_COARSE : CANVAS_BLOCK_BAR_HEIGHT
}

export const CANVAS_BLOCK_MIN_SIZE = { width: 120, height: 72 } as const

export const CANVAS_BLOCK_DEFAULT_SIZE: Record<
  CanvasBlockKind,
  { width: number; height: number }
> = {
  image: { width: 320, height: 240 },
  file: { width: 380, height: 120 },
  link: { width: 360, height: 168 },
  table: { width: 440, height: 220 },
  checklist: { width: 300, height: 220 },
  view: { width: 400, height: 260 },
  list: { width: 260, height: 120 },
  dict: { width: 300, height: 160 },
}

export const CANVAS_BLOCK_LABELS: Record<CanvasBlockKind, string> = {
  image: 'Image',
  file: 'File',
  link: 'Link',
  table: 'Table',
  checklist: 'Checklist',
  view: 'View',
  list: 'List',
  dict: 'Dictionary',
}

export function canvasBlockRect(
  kind: CanvasBlockKind,
  at: { x: number; y: number },
): { x: number; y: number; width: number; height: number } {
  const size = CANVAS_BLOCK_DEFAULT_SIZE[kind]
  return {
    x: Math.round(at.x - size.width / 2),
    y: Math.round(at.y - size.height / 2),
    width: size.width,
    height: size.height,
  }
}

export function isFramelessCanvasBlock(
  block?: CanvasBlockValue | null,
): boolean {
  return block?.type === 'image'
}

export function inCanvasBlockContent(
  object: {
    x: number
    y: number
    width: number
    height: number
    scale?: number
    block?: CanvasBlockValue | null
  },
  point: { x: number; y: number },
  barHeight: number,
): boolean {
  if (isFramelessCanvasBlock(object.block)) return false
  const bar = barHeight * (object.scale ?? 1)
  return (
    point.x >= object.x &&
    point.x <= object.x + object.width &&
    point.y >= object.y + Math.min(bar, object.height) &&
    point.y <= object.y + object.height
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readCanvasBlock(raw: unknown): CanvasBlockValue | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null
  switch (raw.type) {
    case 'image':
      return isRecord(raw.image) && typeof raw.image.blob === 'string'
        ? {
            type: 'image',
            image: raw.image as unknown as ImageBlockConfig,
            ...(raw.fit === 'fill' ? { fit: 'fill' as const } : {}),
          }
        : null
    case 'file': {
      const file = parseFileConfig(raw.file)
      return file ? { type: 'file', file } : null
    }
    case 'link':
      return raw.link === null ||
        raw.link === undefined ||
        (isRecord(raw.link) && typeof raw.link.href === 'string')
        ? ({ type: 'link', link: raw.link ?? null } as CanvasBlockValue)
        : null
    case 'table':
      return { type: 'table' }
    case 'checklist':
      return { type: 'checklist' }
    case 'view':
      return raw.view === null ||
        raw.view === undefined ||
        (isRecord(raw.view) &&
          typeof raw.view.$ref === 'string' &&
          typeof raw.view.block === 'string')
        ? ({ type: 'view', view: raw.view ?? null } as CanvasBlockValue)
        : null
    case 'list':
      return { type: 'list' }
    case 'dict':
      return { type: 'dict' }
    default:
      return null
  }
}

export function canvasObjectBlockType(
  block?: CanvasBlockValue | null,
): 'canvas_object' | 'checklist' | 'table' {
  if (block?.type === 'checklist') return 'checklist'
  if (block?.type === 'table') return 'table'
  return 'canvas_object'
}

export function isCanvasObjectBlock(block: CoreBlock): boolean {
  if (block.type === 'canvas_object') return true
  return (
    (block.type === 'checklist' || block.type === 'table') &&
    readCanvasBlock(block[CANVAS_BLOCK_PROPERTY]) !== null
  )
}

export function canvasChecklistCopy(
  entries: readonly CoreBlock[],
  copyId: string,
  newId?: () => string,
  labelOf?: (entryId: string) => string | undefined,
): NewPageBlock[] {
  if (entries.length === 0) return []
  return entries.map(({ parent: _parent, ...whole }) => {
    const label = whole.type === 'entry' ? labelOf?.(whole.id) : undefined
    return {
      block: newId ? { ...whole, id: newId() } : whole,
      parent: copyId,
      ...(label === undefined ? {} : { label }),
    }
  })
}

export function canvasTableCopy(
  blocks: readonly CoreBlock[],
  copyId: string,
  newIds?: {
    column: () => ColumnId
    row: () => TableRowKey
  },
): NewPageBlock[] {
  const tableBlocks = blocks.filter(
    (block) => isColumnBlock(block) || isRowBlock(block),
  )
  if (tableBlocks.length === 0) return []
  const columnMap = new Map<string, string>()
  if (newIds) {
    for (const block of tableBlocks) {
      if (isColumnBlock(block)) columnMap.set(block.id, newIds.column())
    }
  }
  const copied: NewPageBlock[] = []
  for (const block of tableBlocks) {
    if (isColumnBlock(block)) {
      const { parent: _parent, ...whole } = block
      copied.push({
        block: newIds
          ? {
              ...structuredClone(whole),
              id: columnMap.get(block.id) ?? newIds.column(),
            }
          : structuredClone(whole),
        parent: copyId,
      })
      continue
    }
    const cells: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(block)) {
      if (key === 'id' || key === 'type' || key === 'parent') continue
      if (value === undefined) continue
      const mapped = newIds ? (columnMap.get(key) ?? key) : key
      cells[mapped] = structuredClone(value)
    }
    copied.push({
      block: {
        id: newIds ? newIds.row() : block.id,
        type: 'row',
        ...cells,
      },
      parent: copyId,
    })
  }
  return copied
}

export function canvasBlockStoredValue(value: CanvasBlockValue): unknown {
  return JSON.parse(JSON.stringify(value))
}

export type CreateCanvasBlock = (
  value: CanvasBlockValue,
  rect: { x: number; y: number; width: number; height: number },
  init?: {
    text?: unknown
    id?: CanvasObjectId
    blocks?: readonly NewPageBlock[]
    ref_zoom?: number
  },
) => Promise<CanvasObjectId | null>

export interface CanvasImageDownload {
  url: string
  filename: string
  alt: string
}

export interface CanvasEmbedContext {
  sectionId: string
  objectId: CanvasObjectId
  block: CanvasBlockValue

  text: string

  textValue?: unknown

  linkedProperty?: string

  canWrite: boolean

  inView: boolean
  width: number
  height: number
  zoom: number
  selected: boolean
  inViewport?: boolean
  onImageNaturalSize?: (width: number, height: number) => void
  onImageDownload?: (download: CanvasImageDownload | null) => void
}
