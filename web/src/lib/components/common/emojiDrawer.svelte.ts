import type { DocumentId } from '@/lib/models/ids'

const PICKER_WIDTH = 336
const PICKER_HEIGHT = 420
const PICKER_MARGIN = 8

export type EmojiTarget =
  | { kind: 'page'; pageId: DocumentId }
  | { kind: 'folder'; folderId: string }

interface EmojiDrawerState {
  x: number
  y: number
  target: EmojiTarget
}

export interface EmojiDrawer {
  readonly open: EmojiDrawerState | null
  openAt(x: number, y: number, target: EmojiTarget): void
  openFor(anchor: HTMLElement, target: EmojiTarget): void
  close(): void
  take(): EmojiDrawerState | null
}

export function createEmojiDrawer(): EmojiDrawer {
  let open = $state<EmojiDrawerState | null>(null)

  function openAt(x: number, y: number, target: EmojiTarget): void {
    const maxX = window.innerWidth - PICKER_WIDTH - PICKER_MARGIN
    const maxY = window.innerHeight - PICKER_HEIGHT - PICKER_MARGIN
    open = {
      x: Math.max(PICKER_MARGIN, Math.min(x, maxX)),
      y: Math.max(PICKER_MARGIN, Math.min(y, maxY)),
      target,
    }
  }

  function openFor(anchor: HTMLElement, target: EmojiTarget): void {
    const rect = anchor.getBoundingClientRect()
    openAt(rect.left, rect.bottom + 8, target)
  }

  return {
    get open() {
      return open
    },
    openAt,
    openFor,
    close() {
      open = null
    },
    take() {
      const current = open
      open = null
      return current
    },
  }
}
