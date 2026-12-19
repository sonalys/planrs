import { cacheJson, readJson, removeJson } from '@/lib/storage/jsonCache'

export type BlockAlign = 'left' | 'center' | 'right'

export const BLOCK_ALIGN_CHOICES: ReadonlyArray<{
  value: BlockAlign
  label: string
}> = [
  { value: 'left', label: 'Align left' },
  { value: 'center', label: 'Align center' },
  { value: 'right', label: 'Align right' },
]

const BLOCK_MIN_WIDTH = 280
export const BLOCK_WIDTH_STEP = 24
export const BLOCK_HEIGHT_STEP = 24

const ALIGN_PREFIX = 'blockAlign:'
const WIDTH_PREFIX = 'blockWidth:'

let activeResizeKey: string | null = null
const activeResizeListeners = new Set<(key: string | null) => void>()

export function setActiveResizeBlock(key: string | null): void {
  if (activeResizeKey === key) return
  activeResizeKey = key
  for (const listener of activeResizeListeners) {
    listener(activeResizeKey)
  }
}

export function onActiveResizeBlockChange(
  listener: (key: string | null) => void,
): () => void {
  activeResizeListeners.add(listener)
  return () => {
    activeResizeListeners.delete(listener)
  }
}

function isBlockAlign(value: unknown): value is BlockAlign {
  return value === 'left' || value === 'center' || value === 'right'
}

export function readBlockAlign(
  blockId: string | undefined,
  defaultAlign: BlockAlign = 'left',
): BlockAlign {
  if (!blockId) return defaultAlign
  const stored = readJson<unknown>(`${ALIGN_PREFIX}${blockId}`, null)
  return isBlockAlign(stored) ? stored : defaultAlign
}

export function saveBlockAlign(
  blockId: string | undefined,
  align: BlockAlign,
  defaultAlign: BlockAlign = 'left',
): void {
  if (!blockId) return
  const key = `${ALIGN_PREFIX}${blockId}`
  if (align === defaultAlign) removeJson(key)
  else cacheJson(key, align)
}

export function readBlockWidth(
  blockId: string | undefined,
): number | 'full' | null {
  if (!blockId) return null
  const stored = readJson<unknown>(`${WIDTH_PREFIX}${blockId}`, null)
  if (stored === 'full') return 'full'
  if (typeof stored !== 'number' || !Number.isFinite(stored)) return null
  return Math.max(BLOCK_MIN_WIDTH, Math.round(stored))
}

export function saveBlockWidth(
  blockId: string | undefined,
  width: number | 'full' | null,
): void {
  if (!blockId) return
  const key = `${WIDTH_PREFIX}${blockId}`
  if (width === 'full') cacheJson(key, 'full')
  else if (width === null || !Number.isFinite(width)) removeJson(key)
  else cacheJson(key, Math.max(BLOCK_MIN_WIDTH, Math.round(width)))
}

export function clampBlockWidth(width: number, maxWidth: number): number {
  const safeMax = Math.max(1, Math.floor(maxWidth))
  const min = Math.min(BLOCK_MIN_WIDTH, safeMax)
  return Math.round(Math.max(min, Math.min(width, safeMax)))
}

export function blockContainerMaxWidth(element: HTMLElement | null): number {
  const page = element?.closest<HTMLElement>('.page')
  if (page) {
    const style = getComputedStyle(page)
    const padLeft = Number.parseFloat(style.paddingLeft) || 0
    const padRight = Number.parseFloat(style.paddingRight) || 0
    const inner = page.clientWidth - padLeft - padRight
    if (inner > 0) return inner
  }
  const parent = element?.parentElement
  if (parent) {
    const style = getComputedStyle(parent)
    const padLeft = Number.parseFloat(style.paddingLeft) || 0
    const padRight = Number.parseFloat(style.paddingRight) || 0
    const inner = parent.clientWidth - padLeft - padRight
    if (inner > 0) return inner
  }
  return typeof window !== 'undefined' ? window.innerWidth : 960
}
