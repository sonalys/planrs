import { tick } from 'svelte'
import { updateFolder } from '@/lib/collab/indexDocument'
import { createDraft } from '@/lib/utils/draft.svelte'
import { findFolderById } from '@/lib/models/workspace/folders'
import type { DocumentId } from '@/lib/models/ids'
import { setTitleEmoji, splitTitleEmoji } from '@/lib/models/page/pageModel'
import { committedTitle, insertEmojiAt } from '@/lib/models/page/pageTitle'
import { accessState, canWriteLocally } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { emojiDrawer } from '@/lib/app/core/dialogs.svelte'
import type { EmojiTarget } from '@/lib/app/core/emojiDrawer.svelte'
import {
  documentsState,
  isDocumentTrashed,
  pageTitle,
} from '@/lib/app/core/documents.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import {
  pagePropertiesState,
  savePageProperties,
} from './pageProperties.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { workspaceIndexState, writeIndex } from '@/lib/app/workspace/workspaceIndex.svelte'
import { renamePage } from '@/lib/app/workspace/workspaceTree.svelte'

class PageTitleState {
  titleDraft = createDraft('')
  titleEditing = $state(false)
  titleSaveTimer: ReturnType<typeof setTimeout> | null = null
}

export const pageTitleState = new PageTitleState()

let pageTitleValue = $derived(
  typeof pagePropertiesState.pageProperties.title === 'string'
    ? pagePropertiesState.pageProperties.title
    : '',
)

function commitTitle(finalize = false): void {
  if (!pageDocumentState.crdt || !pageDocumentState.initialLoaded) return
  const raw = finalize
    ? pageTitleState.titleDraft.value.trim()
    : pageTitleState.titleDraft.value
  const value = committedTitle(raw)
  if (finalize && pageTitleState.titleDraft.value !== value) {
    pageTitleState.titleDraft.value = value
  }
  if (routingState.selectedId) {
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [routingState.selectedId]: value.trim() || 'Untitled',
    }
  }
  if (value === pageTitleValue) return
  void savePageProperties({ title: value })
}

function scheduleTitleCommit(): void {
  if (pageTitleState.titleSaveTimer) clearTimeout(pageTitleState.titleSaveTimer)
  pageTitleState.titleSaveTimer = setTimeout(() => {
    pageTitleState.titleSaveTimer = null
    commitTitle(false)
  }, 600)
}

export function saveTitle(): void {
  // FR-SECTION-155: opening the emoji drawer (e.g. via `:` shortcut) blurs the
  // title input to focus the picker search box; keep the active draft intact
  // (including trailing whitespace or an empty value) until the drawer closes.
  if (
    emojiDrawer.open?.target.kind === 'page' &&
    emojiDrawer.open.target.pageId === routingState.selectedId
  ) {
    return
  }
  pageTitleState.titleEditing = false
  if (pageTitleState.titleSaveTimer) {
    clearTimeout(pageTitleState.titleSaveTimer)
    pageTitleState.titleSaveTimer = null
  }
  commitTitle(true)
}

export function handleTitleValue(
  value: string,
  source: 'input' | 'shortcut',
): void {
  if (!accessState.pageCanWrite) return
  pageTitleState.titleDraft.value = value
  if (source === 'input') scheduleTitleCommit()
}

function canWritePageTitle(pageId: DocumentId): boolean {
  if (pageId === routingState.selectedId && pageDocumentState.initialLoaded) {
    return accessState.pageCanWrite
  }
  if (!authState.session || isDocumentTrashed(pageId)) return false
  return authState.isAdmin || canWriteLocally(pageId)
}

export function openPageIconPicker(
  anchor: HTMLElement,
  options?: {
    pageId?: DocumentId
    mode?: 'leading' | 'insert'
    caret?: number
    fallbackOpener?: HTMLElement | null
  },
): void {
  const pageId = options?.pageId ?? routingState.selectedId
  if (!pageId || !canWritePageTitle(pageId)) return
  emojiDrawer.openFor(
    anchor,
    {
      kind: 'page',
      pageId,
      mode: options?.mode ?? 'leading',
      caret: options?.caret,
    },
    options?.fallbackOpener ?? null,
  )
}

export function openSidebarPageEmojiPicker(
  event: Event,
  pageId: DocumentId,
  fallbackOpener?: HTMLElement | null,
): void {
  if (!canWritePageTitle(pageId)) return
  openPageIconPicker(event.currentTarget as HTMLElement, {
    pageId,
    mode: 'leading',
    fallbackOpener,
  })
}

export function openFolderIconPicker(
  anchorOrEvent: Event | HTMLElement,
  folderId: string,
  fallbackOpener?: HTMLElement | null,
): void {
  if (!authState.isAdmin) return
  const anchor =
    anchorOrEvent instanceof HTMLElement
      ? anchorOrEvent
      : (anchorOrEvent.currentTarget as HTMLElement)
  emojiDrawer.openFor(anchor, { kind: 'folder', folderId }, fallbackOpener)
}

/**
 * Whether the emoji drawer should show the **Remove emoji** control for
 * `target` (FR-ASSISTIVE-021, FR-INDEX-015). Hidden when inserting mid-title,
 * when no leading emoji exists, or when removing a folder's emoji would leave
 * an empty folder name.
 */
export function canRemoveEmojiForTarget(target: EmojiTarget): boolean {
  if (target.kind === 'page') {
    if (target.mode === 'insert') return false
    const current =
      target.pageId === routingState.selectedId &&
      pageDocumentState.initialLoaded
        ? pageTitleState.titleDraft.value
        : pageTitle(target.pageId)
    return splitTitleEmoji(current.trim()).emoji !== null
  }
  const folder = findFolderById(workspaceIndexState.pageTree, target.folderId)
  if (!folder) return false
  const parts = splitTitleEmoji(folder.name.trim())
  return parts.emoji !== null && parts.text.trim() !== ''
}

async function setPageEmoji(
  id: DocumentId,
  emoji: string,
  mode: 'leading' | 'insert' = 'leading',
  caret?: number,
): Promise<void> {
  if (!canWritePageTitle(id)) return
  const isOpen =
    id === routingState.selectedId && pageDocumentState.initialLoaded
  const base = isOpen
    ? pageTitleState.titleDraft.value
    : pageTitle(id)

  let next: string
  let nextCaret: number | null = null
  if (mode === 'insert' && caret !== undefined) {
    if (emoji.trim() === '') return
    const inserted = insertEmojiAt(base, caret, emoji)
    next = inserted.value
    nextCaret = inserted.caret
  } else {
    const replaced = setTitleEmoji(base, emoji)
    next = committedTitle(replaced)
  }

  if (next === base) return
  if (id === routingState.selectedId && pageDocumentState.crdt) {
    pageTitleState.titleDraft.value = next
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [id]: next.trim() || 'Untitled',
    }
    await savePageProperties({ title: next })
    if (nextCaret !== null && typeof document !== 'undefined') {
      await tick()
      const input = document.querySelector<HTMLInputElement>('.page-title-input')
      if (input && document.activeElement === input) {
        input.setSelectionRange(nextCaret, nextCaret)
      }
    }
    return
  }
  await renamePage(id, next)
}

async function setFolderEmoji(folderId: string, emoji: string): Promise<void> {
  if (!authState.isAdmin) return
  // FR-INDEX-019: the folder the person saw, named by its block id.
  const folder = findFolderById(workspaceIndexState.pageTree, folderId)
  if (!folder?.blockId) return
  const next = setTitleEmoji(folder.name, emoji)
  // FR-INDEX-015: a folder block without a non-empty name is invalid and skipped.
  if (next.trim() === '' || folder.name === next) return
  const blockId = folder.blockId
  await writeIndex((document) =>
    updateFolder(document, blockId, { name: next }),
  )
}

export async function chooseEmoji(emoji: string): Promise<void> {
  const picker = emojiDrawer.take()
  if (!picker) return
  if (picker.target.kind === 'page') {
    await setPageEmoji(
      picker.target.pageId,
      emoji,
      picker.target.mode,
      picker.target.caret,
    )
  } else {
    await setFolderEmoji(picker.target.folderId, emoji)
  }
  await tick()
  emojiDrawer.ensureFocusRestored()
}
