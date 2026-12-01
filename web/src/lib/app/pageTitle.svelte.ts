import { createDraft } from '@/lib/forms/draft.svelte'
import type { DocumentId } from '@/lib/models/ids'
import { cloneTree, findNodeAtPath } from '@/lib/models/indexTree'
import { pageNameWithIcon } from '@/lib/models/pageModel'
import { committedTitle } from '@/lib/models/pageTitle'
import { accessState, canWriteLocally } from './access.svelte'
import { authState } from './auth.svelte'
import { emojiDrawer } from './dialogs.svelte'
import { documentsState } from './documents.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import {
  pagePropertiesState,
  savePageProperties,
} from './pageProperties.svelte'
import { routingState } from './routing.svelte'
import { saveTree, workspaceIndexState } from './workspaceIndex.svelte'
import { renamePage } from './workspaceTree.svelte'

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
  const tree = cloneTree(workspaceIndexState.indexTree)
  const node = findNodeAtPath(tree.nodes, folderId)
  if (!node || node.icon === emoji) return
  node.icon = emoji
  await saveTree(tree)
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
