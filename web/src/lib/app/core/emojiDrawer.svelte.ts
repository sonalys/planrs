import type { DocumentId } from '@/lib/models/ids'

const PICKER_WIDTH = 336
const PICKER_HEIGHT = 420
const PICKER_MARGIN = 8

export type EmojiTarget =
  | {
      kind: 'page'
      pageId: DocumentId
      mode?: 'leading' | 'insert'
      caret?: number
    }
  | { kind: 'folder'; folderId: string }

interface EmojiDrawerState {
  x: number
  y: number
  anchor?: HTMLElement
  target: EmojiTarget
}

export interface EmojiDrawer {
  readonly open: EmojiDrawerState | null
  openAt(
    x: number,
    y: number,
    target: EmojiTarget,
    fallbackOpener?: HTMLElement | null,
  ): void
  openFor(
    anchor: HTMLElement,
    target: EmojiTarget,
    fallbackOpener?: HTMLElement | null,
  ): void
  close(): void
  take(): EmojiDrawerState | null
  /**
   * FR-ASSISTIVE-021: if removing an emoji unmounted the opener button after
   * `take()` ran, move focus to the fallback title control instead of dropping
   * it to `document.body`.
   */
  ensureFocusRestored(): void
}

export function createEmojiDrawer(): EmojiDrawer {
  let open = $state<EmojiDrawerState | null>(null)
  // FR-ASSISTIVE-017, FR-ASSISTIVE-021: remember both the trigger control and
  // its fallback title control so Escape or choosing/removing an emoji always
  // restores focus cleanly even if removing an emoji unmounts the trigger.
  let opener: HTMLElement | null = null
  let fallbackOpener: HTMLElement | null = null
  let lastOpener: HTMLElement | null = null
  let lastFallback: HTMLElement | null = null

  function restoreOpener(): void {
    const target = opener
    const fallback = fallbackOpener
    opener = null
    fallbackOpener = null
    lastOpener = target
    lastFallback = fallback
    if (target?.isConnected) {
      target.focus()
      return
    }
    if (fallback?.isConnected) fallback.focus()
  }

  function ensureFocusRestored(): void {
    if (open !== null) return
    const target = lastOpener
    const fallback = lastFallback
    lastOpener = null
    lastFallback = null
    if (target?.isConnected) return
    if (
      fallback?.isConnected &&
      (document.activeElement === null ||
        document.activeElement === document.body)
    ) {
      fallback.focus()
    }
  }

  function openWithOpener(
    x: number,
    y: number,
    target: EmojiTarget,
    trigger: HTMLElement | null,
    fallback: HTMLElement | null = null,
    anchorElement: HTMLElement | null = null,
  ): void {
    opener = trigger
    fallbackOpener = fallback
    lastOpener = null
    lastFallback = null
    const maxX = window.innerWidth - PICKER_WIDTH - PICKER_MARGIN
    const maxY = window.innerHeight - PICKER_HEIGHT - PICKER_MARGIN
    open = {
      x: Math.max(PICKER_MARGIN, Math.min(x, maxX)),
      y: Math.max(PICKER_MARGIN, Math.min(y, maxY)),
      ...(anchorElement ? { anchor: anchorElement } : {}),
      target,
    }
  }

  function openAt(
    x: number,
    y: number,
    target: EmojiTarget,
    fallback: HTMLElement | null = null,
  ): void {
    const active =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    openWithOpener(x, y, target, active, fallback)
  }

  function openFor(
    anchor: HTMLElement,
    target: EmojiTarget,
    fallback: HTMLElement | null = null,
  ): void {
    const rect = anchor.getBoundingClientRect()
    openWithOpener(rect.left, rect.bottom + 8, target, anchor, fallback, anchor)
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
    ensureFocusRestored,
  }
}
