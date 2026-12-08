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
  // FR-ASSISTIVE-017: remember the control that opened the picker so Escape or
  // choosing an icon restores focus to it rather than dropping focus to body.
  let opener: HTMLElement | null = null

  function restoreOpener(): void {
    const target = opener
    opener = null
    if (target?.isConnected) target.focus()
  }

  function openWithOpener(
    x: number,
    y: number,
    target: EmojiTarget,
    trigger: HTMLElement | null,
  ): void {
    opener = trigger
    const maxX = window.innerWidth - PICKER_WIDTH - PICKER_MARGIN
    const maxY = window.innerHeight - PICKER_HEIGHT - PICKER_MARGIN
    open = {
      x: Math.max(PICKER_MARGIN, Math.min(x, maxX)),
      y: Math.max(PICKER_MARGIN, Math.min(y, maxY)),
      target,
    }
  }

  function openAt(x: number, y: number, target: EmojiTarget): void {
    const active =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    openWithOpener(x, y, target, active)
  }

  function openFor(anchor: HTMLElement, target: EmojiTarget): void {
    const rect = anchor.getBoundingClientRect()
    openWithOpener(rect.left, rect.bottom + 8, target, anchor)
  }

  return {
    get open() {
      return open
    },
    openAt,
    openFor,
    close() {
      open = null
      restoreOpener()
    },
    take() {
      const current = open
      open = null
      restoreOpener()
      return current
    },
  }
}
