import { errorText } from '@/lib/api/wasm'
import { createEmojiDrawer } from './emojiDrawer.svelte'
import { findFolderById } from '@/lib/models/workspace/folders'
import type { ContextTarget } from '@/lib/models/workspace/contextTarget'
import type { ConfirmOptions } from '@/lib/utils/confirm'
import { authState } from './auth.svelte'
import { noticesState } from './notices.svelte'
import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'

class DialogsState {
  contextMenu = $state<{
    x: number
    y: number
    target: ContextTarget
  } | null>(null)
  confirmDialog = $state<ConfirmOptions | null>(null)
  confirmBusy = $state(false)
}

export const dialogsState = new DialogsState()

export const emojiDrawer = createEmojiDrawer()

export function openContextMenu(
  event: MouseEvent,
  target: ContextTarget,
): void {
  event.preventDefault()
  event.stopPropagation()
  if (authState.isGuest) return
  if (target.kind === 'root' && !workspaceIndexState.indexReady) return
  if (
    target.kind === 'folder' &&
    !findFolderById(workspaceIndexState.pageTree, target.folderId)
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
  // Keyboard activation reports client coordinates as 0; anchor the menu to
  // the triggering control instead.
  const rect =
    event.currentTarget instanceof HTMLElement
      ? event.currentTarget.getBoundingClientRect()
      : null
  const x = event.clientX > 0 ? event.clientX : (rect?.left ?? 8)
  const y = event.clientY > 0 ? event.clientY : (rect?.bottom ?? 8)
  dialogsState.contextMenu = {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    target,
  }
}

export function closeContextMenu(): void {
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
