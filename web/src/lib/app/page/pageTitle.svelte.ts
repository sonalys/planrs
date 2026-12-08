import { updateFolder } from '@/lib/collab/indexDocument'
import { createDraft } from '@/lib/utils/draft.svelte'
import { findFolderById } from '@/lib/models/workspace/folders'
import type { DocumentId } from '@/lib/models/ids'
import { pageNameWithIcon } from '@/lib/models/page/pageModel'
import { committedTitle } from '@/lib/models/page/pageTitle'
import { accessState, canWriteLocally } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { emojiDrawer } from '@/lib/app/core/dialogs.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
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

function commitTitle(): void {
  if (!pageDocumentState.crdt || !pageDocumentState.initialLoaded) return
  const value = committedTitle(pageTitleState.titleDraft.value)
  if (pageTitleState.titleDraft.value !== value)
    pageTitleState.titleDraft.value = value
  if (routingState.selectedId) {
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [routingState.selectedId]: value.trim(),
    }
  }
  if (value === pageTitleValue) return
  void savePageProperties({ title: value })
}

function scheduleTitleCommit(): void {
  if (pageTitleState.titleSaveTimer) clearTimeout(pageTitleState.titleSaveTimer)
  pageTitleState.titleSaveTimer = setTimeout(() => {
    pageTitleState.titleSaveTimer = null
    commitTitle()
  }, 600)
}

export function saveTitle(): void {
  pageTitleState.titleEditing = false
  if (pageTitleState.titleSaveTimer) {
    clearTimeout(pageTitleState.titleSaveTimer)
    pageTitleState.titleSaveTimer = null
  }
  commitTitle()
}

function openTitleEmojiPicker(anchor: HTMLElement): void {
  if (!routingState.selectedId || !accessState.pageCanWrite) return
  emojiDrawer.openFor(anchor, { kind: 'page', pageId: routingState.selectedId })
}

export function handleTitleValue(
  value: string,
  source: 'input' | 'shortcut',
): void {
  if (!accessState.pageCanWrite) return
  pageTitleState.titleDraft.value = value
  if (source === 'input') scheduleTitleCommit()
}

export function openPageIconPicker(anchor: HTMLElement): void {
  openTitleEmojiPicker(anchor)
}

export function openFolderIconPicker(event: Event, folderId: string): void {
  if (!authState.isAdmin) return
  emojiDrawer.openFor(event.currentTarget as HTMLElement, {
    kind: 'folder',
    folderId,
  })
}

async function setPageIcon(id: DocumentId, emoji: string): Promise<void> {
  if (!canWriteLocally(id)) return
  const base =
    id === routingState.selectedId && pageDocumentState.initialLoaded
      ? pageTitleState.titleDraft.value
      : (documentsState.pageTitles[id] ?? '📄 Untitled')
  const next = pageNameWithIcon(base, emoji)
  if (next === base) return
  if (id === routingState.selectedId && pageDocumentState.crdt) {
    pageTitleState.titleDraft.value = next
    documentsState.pageTitles = { ...documentsState.pageTitles, [id]: next }
    await savePageProperties({ title: next })
    return
  }
  await renamePage(id, next)
}

async function setFolderIcon(folderId: string, emoji: string): Promise<void> {
  if (!authState.isAdmin) return
  // FR-INDEX-019: the folder the person saw, named by its block id.
  const folder = findFolderById(workspaceIndexState.pageTree, folderId)
  if (!folder?.blockId || folder.icon === emoji) return
  const blockId = folder.blockId
  await writeIndex((document) =>
    updateFolder(document, blockId, { icon: emoji }),
  )
}

export async function chooseEmoji(emoji: string): Promise<void> {
  const picker = emojiDrawer.take()
  if (!picker) return
  if (picker.target.kind === 'page') {
    await setPageIcon(picker.target.pageId, emoji)
  } else {
    await setFolderIcon(picker.target.folderId, emoji)
  }
}
