import { errorText } from '@/lib/api/wasm'
import { type DocumentId, type SectionId, trySectionId } from '@/lib/models/ids'
import { isViewable } from '@/lib/models/page/blockType'
import type {
  PageSectionEntry,
  ViewBlockConfig,
  ViewSourceEditorState,
  ViewTarget,
} from '@/lib/models/types'
import {
  accessState,
  canReadReference,
  ensureReferenceMetadata,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import { canvasVirtualSections } from '@/lib/app/canvas/canvasSections.svelte'
import { unlinkChecklistBlock } from './checklistPaste'
import {
  documentSummary,
  isDocumentTrashed,
  pageTitle,
  touchSelectedDocument,
} from '@/lib/app/core/documents.svelte'
import { pushPageHistory } from './pageHistory'
import { pagePropertiesState } from './pageProperties.svelte'
import {
  findPageSection,
  forgetSectionState,
  isPageSectionKey,
  type PageSectionKey,
  pageSectionsState,
  removeSection,
  savePageSection,
} from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  retainViewSource,
  viewSourceBlock,
  viewSourceSectionContent,
  viewSourceState as sourceOf,
} from './viewSources.svelte'

class ViewSourcePickerState {
  viewSourcePageOptions = $derived(
    pagePropertiesState.propertyDocumentOptions.filter((option) => {
      if (option.id === routingState.selectedId) return false
      const properties = documentSummary(option.id)?.properties
      return (
        typeof properties?.folder === 'string' ||
        typeof properties?.parent !== 'string'
      )
    }),
  )
  viewSourceEditor = $state<ViewSourceEditorState | null>(null)
  viewDraftSection = $state<string | null>(null)
}

export const viewSourceState = new ViewSourcePickerState()

export function pageSectionFocusKey(key: PageSectionKey): string | null {
  if (isPageSectionKey(key)) return key
  return null
}

export function unviewableMessage(type: string): string | null {
  if (isViewable(type)) return null
  switch (type) {
    case 'view':
      return 'A view cannot show another view.'
    case 'image':
      return 'A view cannot show an image.'
    case 'link':
      return 'A view cannot show a link.'
    case 'poll':
      return 'A view cannot show a poll.'
    case 'map':
      return 'A view cannot show a map.'
    case 'file':
      return 'A view cannot show a file.'
    case 'math':
      return 'A view cannot show a math block.'
    case 'embed':
      return 'A view cannot show an embed.'
    case 'comments':
      return 'A view cannot show a comments block.'
    default:
      return 'A view cannot show this block.'
  }
}

export function resolveViewTarget(view: ViewBlockConfig): ViewTarget {
  if (isDocumentTrashed(view.$ref)) {
    return { status: 'error', message: 'Source page is in Trash.' }
  }
  const source = sourceOf(view.$ref)
  if (!source || source.status === 'loading') return { status: 'loading' }
  if (source.status === 'error') {
    return { status: 'error', message: source.error }
  }
  const block = source.blocks.find((entry) => entry.id === view.block)
  if (!block) {
    return {
      status: 'error',
      message: `The block this view shows was removed from ${pageTitle(view.$ref)}.`,
    }
  }
  const rejected = unviewableMessage(block.type)
  if (rejected) {
    return { status: 'error', message: rejected }
  }
  return {
    status: 'ready',
    block,
    content:
      block.type === 'text' || block.type === 'heading'
        ? viewSourceSectionContent(view.$ref, view.block)
        : null,
  }
}

export function syncPageViews() {
  const pages = new Set<DocumentId>()
  for (const section of [
    ...pageSectionsState.pageSections,
    ...canvasVirtualSections(),
  ]) {
    if (section.type === 'view' && !section.draft && section.view) {
      pages.add(section.view.$ref)
    }
  }
  const releases = [...pages].map((page) => {
    if (!documentSummary(page) && !isDocumentTrashed(page)) {
      ensureReferenceMetadata(page)
    }
    return retainViewSource(page)
  })
  return () => {
    queueMicrotask(() => {
      for (const release of releases) release()
    })
  }
}
let editorSource: { pageId: DocumentId; release: () => void } | null = null

function holdEditorSource(pageId: DocumentId | null): void {
  if ((editorSource?.pageId ?? null) === pageId) return
  const previous = editorSource
  editorSource = pageId ? { pageId, release: retainViewSource(pageId) } : null
  previous?.release()
}

export function openViewSourceEditor(sectionId: SectionId): void {
  if (!accessState.pageCanWrite) return
  const link = findPageSection(sectionId)?.view ?? null
  const docId = link?.$ref ?? null
  viewSourceState.viewSourceEditor = {
    anchor: `[data-view-remap="${sectionId}"], [data-view-draft="${sectionId}"]`,
    sectionId,
    docId,
    block: link?.block ?? null,
    loading: false,
    error: '',
  }
  holdEditorSource(docId)
}

export function chooseViewSourcePage(id: DocumentId | null): void {
  const editor = viewSourceState.viewSourceEditor
  if (!editor || editor.docId === id) return
  editor.docId = id
  editor.block = null
  editor.error = ''
  holdEditorSource(id)
}

export function chooseViewSourceBlock(blockId: string): void {
  const editor = viewSourceState.viewSourceEditor
  if (!editor) return
  editor.block = blockId
  editor.error = ''
}

export function viewSourceCandidates(
  editor: ViewSourceEditorState,
): PageSectionEntry[] {
  if (!editor.docId) return []
  return (sourceOf(editor.docId)?.blocks ?? []).filter((block) =>
    isViewable(block.type),
  )
}

export function closeViewSourceEditor(discardDraft = true): void {
  const editor = viewSourceState.viewSourceEditor
  viewSourceState.viewSourceEditor = null
  holdEditorSource(null)
  if (!discardDraft || !editor) return
  discardViewDraft(editor.sectionId)
}

export function discardViewDraft(sectionId: string): void {
  if (viewSourceState.viewSourceEditor?.sectionId === sectionId) return
  const section = findPageSection(sectionId)
  if (section?.type !== 'view' || section.view || !section.draft) {
    return
  }
  if (viewSourceState.viewDraftSection === sectionId)
    viewSourceState.viewDraftSection = null
  void removeSection(section)
}

export async function saveViewSource(): Promise<void> {
  const editor = viewSourceState.viewSourceEditor
  if (!editor || editor.loading) return
  if (!requirePageWrite()) return
  if (!editor.docId) {
    editor.error = 'Choose a page.'
    return
  }
  const blockId = trySectionId(editor.block)
  if (!blockId) {
    editor.error = 'Choose a block.'
    return
  }
  const section = findPageSection(editor.sectionId)
  if (section?.type !== 'view') return
  const sectionId = section.id
  const pageId = routingState.selectedId
  const previous = section.view ?? null
  const next: ViewBlockConfig = { $ref: editor.docId, block: blockId }
  if (previous?.$ref === next.$ref && previous.block === next.block) {
    closeViewSourceEditor(false)
    return
  }
  const target = viewSourceBlock(next.$ref, next.block)
  if (!target) {
    editor.error = 'That block is no longer on its page.'
    return
  }
  const rejected = unviewableMessage(target.type)
  if (rejected) {
    editor.error = rejected
    return
  }
  editor.loading = true
  editor.error = ''
  try {
    const saved = await savePageSection({
      id: sectionId,
      type: 'view',
      view: next,
    })
    if (!saved) {
      editor.error = 'Could not update the view.'
      return
    }
    if (viewSourceState.viewDraftSection === sectionId)
      viewSourceState.viewDraftSection = null
    if (viewSourceState.viewSourceEditor === editor)
      closeViewSourceEditor(false)
    if (!previous || routingState.selectedId !== pageId) return
    const rebind = async (view: ViewBlockConfig): Promise<void> => {
      const current = findPageSection(sectionId)
      if (current?.type === 'view') {
        await savePageSection({ id: sectionId, type: 'view', view })
      }
    }
    pushPageHistory({
      undo: () => rebind(previous),
      redo: () => rebind(next),
    })
  } catch (error) {
    editor.error = errorText(error)
  } finally {
    editor.loading = false
  }
}

function viewEditorLink(editor: ViewSourceEditorState): ViewBlockConfig | null {
  return findPageSection(editor.sectionId)?.view ?? null
}

export function viewSourceCanUnlink(editor: ViewSourceEditorState): boolean {
  const link = viewEditorLink(editor)
  if (!link) return false
  const target = viewSourceBlock(link.$ref, link.block)
  if (target?.type !== 'checklist') return false
  return (
    accessState.pageCanWrite &&
    canReadReference(link.$ref) &&
    pageSectionsState.pageSections.some(
      (section) => section.id === editor.sectionId,
    )
  )
}

export async function unlinkViewSource(): Promise<void> {
  const editor = viewSourceState.viewSourceEditor
  if (!editor || !viewSourceCanUnlink(editor)) return
  const unlinked = unlinkChecklistBlock(editor.sectionId)
  closeViewSourceEditor(false)
  await unlinked
}

export function viewBlockAdded(replaced: string | null): void {
  const gone = trySectionId(replaced)
  if (gone) forgetSectionState({ id: gone, type: 'text' })
  touchSelectedDocument()
}

export function viewSourceEditorUnpublished(
  editor: ViewSourceEditorState,
): boolean {
  const link = viewEditorLink(editor)
  return (
    (editor.docId ?? '') !== (link?.$ref ?? '') ||
    (editor.block ?? '') !== (link?.block ?? '')
  )
}
