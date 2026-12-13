import { errorText } from '@/lib/api/wasm'
import { createEmojiDrawer } from './emojiDrawer.svelte'
import { findFolderById } from '@/lib/models/workspace/folders'
import type { ContextTarget } from '@/lib/models/workspace/contextTarget'
import type { ConfirmOptions } from '@/lib/utils/confirm'
import { authState } from './auth.svelte'
import { coreLifecycle } from './lifecycle'
import { noticesState } from './notices.svelte'

class DialogsState {
  contextMenu = $state<{
    x: number
    y: number
    right?: number
    target: ContextTarget
  } | null>(null)
  confirmDialog = $state<ConfirmOptions | null>(null)
  confirmBusy = $state(false)
}

export const dialogsState = new DialogsState()

let contextMenuAnchor: HTMLElement | null = null
let contextMenuEnter = false

export function getContextMenuAnchor(): HTMLElement | null {
  return contextMenuAnchor
}

export function getContextMenuEnter(): boolean {
  return contextMenuEnter
}

export const emojiDrawer = createEmojiDrawer()

export function openContextMenu(
  event: MouseEvent,
  target: ContextTarget,
): void {
  event.preventDefault()
  event.stopPropagation()
  if (authState.isGuest) return
  if (target.kind === 'root' && !coreLifecycle.isIndexReady()) return
  if (
    target.kind === 'folder' &&
    !findFolderById(coreLifecycle.getPageTree(), target.folderId)
  ) {
    return
  }
  const width = 220
  const height =
    target.kind === 'page'
      ? 300
      : target.kind === 'offline-page'
        ? 180
        : target.kind === 'folder'
          ? 190
          : 130
  // Button clicks (e.g., topbar offline cache or sidebar row actions) anchor
  // the menu below the triggering button instead of popping over the trigger
  // and its neighbouring icons. Right-click context menus open at the pointer
  // (falling back to the target element on keyboard ContextMenu activation).
  const anchor =
    event.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : event.target instanceof Element
        ? event.target.closest('button')
        : null
  const rect = anchor?.getBoundingClientRect() ?? null
  const anchorToButton = event.type === 'click' && rect !== null
  const gap = 6
  let x: number
  let y: number
  let right: number | undefined
  if (anchorToButton) {
    if (rect.left + width + 8 <= window.innerWidth) {
      x = rect.left
    } else if (rect.right - width >= 8) {
      right = Math.max(8, Math.round(window.innerWidth - rect.right))
      x = rect.right - width
    } else {
      right = 8
      x = Math.max(8, window.innerWidth - width - 8)
    }
    const belowY = rect.bottom + gap
    const aboveY = rect.top - height - gap
    y =
      belowY + height + 8 <= window.innerHeight || aboveY < 8
        ? belowY
        : aboveY
  } else {
    x = event.clientX > 0 ? event.clientX : (rect?.left ?? 8)
    y = event.clientY > 0 ? event.clientY : (rect?.bottom ?? 8)
  }
  contextMenuAnchor = anchorToButton ? anchor : null
  contextMenuEnter = event.type === 'click' && event.detail === 0
  dialogsState.contextMenu = {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    ...(right !== undefined ? { right } : {}),
    target,
  }
}

export function closeContextMenu(): void {
  contextMenuAnchor = null
  contextMenuEnter = false
  dialogsState.contextMenu = null
}

export function requestConfirm(options: ConfirmOptions): void {
  dialogsState.confirmDialog = options
  dialogsState.confirmBusy = false
}

export function closeConfirm(): void {
  if (dialogsState.confirmBusy) return
  dialogsState.confirmDialog = null
}

export async function runConfirm(): Promise<void> {
  if (!dialogsState.confirmDialog || dialogsState.confirmBusy) return
  const dialog = dialogsState.confirmDialog
  dialogsState.confirmBusy = true
  try {
    await dialog.action()
  } catch (error) {
    noticesState.editorError = errorText(error)
  } finally {
    dialogsState.confirmBusy = false
    dialogsState.confirmDialog = null
  }
}
