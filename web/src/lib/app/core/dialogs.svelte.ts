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

type AnchorRectSnapshot = Pick<
  DOMRect,
  'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'
>

let contextMenuAnchor: HTMLElement | null = null
let contextMenuAnchorRect: AnchorRectSnapshot | null = null
let contextMenuEnter = false

export function getContextMenuAnchor(): HTMLElement | null {
  return contextMenuAnchor
}

export function getContextMenuAnchorRect(): AnchorRectSnapshot | null {
  return contextMenuAnchorRect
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
  const anchor =
    event.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : event.target instanceof Element
        ? event.target.closest('button')
        : null
  const rect = anchor?.getBoundingClientRect() ?? null
  const anchorToButton = event.type === 'click' && rect !== null
  const gap = 6
  const x = anchorToButton
    ? Math.round(rect.left)
    : event.clientX > 0
      ? event.clientX
      : Math.round(rect?.left ?? 8)
  const y = anchorToButton
    ? Math.round(rect.bottom + gap)
    : event.clientY > 0
      ? event.clientY
      : Math.round(rect?.bottom ?? 8)
  const alignEnd =
    anchorToButton &&
    rect.right > window.innerWidth / 2 &&
    rect.left > window.innerWidth / 2
  const right = alignEnd
    ? Math.max(8, Math.round(window.innerWidth - rect.right))
    : undefined
  contextMenuAnchor = anchorToButton ? anchor : null
  contextMenuAnchorRect =
    anchorToButton && rect && (rect.width > 0 || rect.height > 0)
      ? {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        }
      : null
  contextMenuEnter = event.type === 'click' && event.detail === 0
  dialogsState.contextMenu = {
    x,
    y,
    ...(right !== undefined ? { right } : {}),
    target,
  }
}

export function closeContextMenu(): void {
  contextMenuAnchor = null
  contextMenuAnchorRect = null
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
