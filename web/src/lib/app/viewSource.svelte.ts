import { errorText } from '@/lib/api/wasm'
import type { SectionContent } from '@/lib/editor/sectionContent'
import {
  type DocumentId,
  type SectionId,
  trySectionId,
} from '@/lib/models/ids'
import type { PageSectionEntry, ViewBlockConfig } from '@/lib/models/types'
import type { ViewSourceEditorState } from '@/lib/table/tableEditors'
import {
  accessState,
  canReadReference,
  canWriteReference,
  requirePageWrite,
} from './access.svelte'
import { canvasVirtualSections } from './canvasSections.svelte'
import { unlinkChecklistBlock } from './checklistPaste'
import { documentSummary, pageTitle } from './documents.svelte'
import { pushPageHistory } from './pageHistory'
import { pagePropertiesState } from './pageProperties.svelte'
import {
  findPageSection,
  isPageSectionKey,
  type PageSectionKey,
  pageSectionsState,
  removeSection,
  savePageSection,
} from './pageSections.svelte'
import { routingState } from './routing.svelte'
import {
  retainViewSource,
  viewSourceBlock,
  viewSourceSectionContent,
  viewSourceState as sourceOf,
} from './viewSources.svelte'

class ViewSourcePickerState {
  // FR-SECTION-082: a view shows a block of a page. A part of a page (a
  // checklist's list or entry, a canvas object, a table row, DR-0023) names
  // its owner in `parent` and is placed in no folder, so it is not offered.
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

/**
 * What a view shows (DR-0037): its block while its page is read, or why
 * there is nothing to show (FR-SECTION-081).
 */
export type ViewTarget =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ready'
      block: PageSectionEntry
      /** A text or heading block's current content, read from its page. */
      content: SectionContent | null
    }

/** FR-SECTION-077, FR-SECTION-081: resolve a view's block by its id. */
export function resolveViewTarget(view: ViewBlockConfig): ViewTarget {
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
  if (block.type === 'view') {
    return { status: 'error', message: 'A view cannot show another view.' }
  }
  if (block.type === 'image') {
    return { status: 'error', message: 'A view cannot show an image.' }
  }
  if (block.type === 'link') {
    return { status: 'error', message: 'A view cannot show a link.' }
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

/**
 * FR-SECTION-079: hold a live copy of every page a view of the open page
 * shows: its view blocks, and the view objects of its canvases
 * (FR-CANVAS-183), which are listed as sections keyed by the object's id.
 * A change of the views or of the page lets go of the pages no view shows any
 * more; a page still shown keeps its stream, because the next run holds it
 * again before this run lets go.
 */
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
  const releases = [...pages].map((page) => retainViewSource(page))
  return () => {
    queueMicrotask(() => {
      for (const release of releases) release()
    })
  }
}

// The page the open picker shows the blocks of, held while it is chosen.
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
    anchor: `[data-view-link="${sectionId}"]`,
    sectionId,
    docId,
    block: link?.block ?? null,
    loading: false,
    error: '',
  }
  holdEditorSource(docId)
}

/**
 * FR-SECTION-078: choose the page whose blocks the picker lists, holding it
 * live while the picker is open; null clears the choice.
 */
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

/**
 * FR-SECTION-078: the blocks of the chosen page a view can show, in order.
 * Never a view, an image (FR-IMAGE-014), or a link (FR-LINK-015).
 */
export function viewSourceCandidates(
  editor: ViewSourceEditorState,
): PageSectionEntry[] {
  if (!editor.docId) return []
  return (sourceOf(editor.docId)?.blocks ?? []).filter(
    (block) =>
      block.type !== 'view' && block.type !== 'image' && block.type !== 'link',
  )
}

/** Close the source picker, discarding a view that never got a source. */
export function closeViewSourceEditor(discardDraft = true): void {
  const editor = viewSourceState.viewSourceEditor
  viewSourceState.viewSourceEditor = null
  holdEditorSource(null)
  if (!discardDraft || !editor) return
  discardViewDraft(editor.sectionId)
}

export function discardViewDraft(sectionId: string): void {
  // The source picker may temporarily take focus outside the draft.
  if (viewSourceState.viewSourceEditor?.sectionId === sectionId) return
  const section = findPageSection(sectionId)
  // Only a draft is discarded; a view with a source survives a cancelled
  // picker.
  if (section?.type !== 'view' || section.view || !section.draft) {
    return
  }
  if (viewSourceState.viewDraftSection === sectionId)
    viewSourceState.viewDraftSection = null
  void removeSection(section)
}

/**
 * FR-SECTION-054: point a view block at one block of another page. A view
 * that already had a source is re-bound in place, and that change is
 * undoable (FR-SECTION-055).
 */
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
  // FR-SECTION-077: the block must still be on its page, and not a view.
  const target = viewSourceBlock(next.$ref, next.block)
  if (!target) {
    editor.error = 'That block is no longer on its page.'
    return
  }
  if (target.type === 'view') {
    editor.error = 'A view cannot show another view.'
    return
  }
  if (target.type === 'image') {
    editor.error = 'A view cannot show an image.'
    return
  }
  if (target.type === 'link') {
    editor.error = 'A view cannot show a link.'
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
    // A step belongs to the page it was made on (FR-SECTION-053).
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

/**
 * FR-SECTION-014: unlinking is offered while the view shows a checklist. A
 * checklist stored in a list document is cloned, which takes write access to
 * the list. A checklist of entry blocks (DR-0060) is copied from what the
 * view reads into this page's own blocks, which takes reading the viewed page
 * and writing this one, and a page block to hold the entries: a view on a
 * canvas is not offered it.
 */
export function viewSourceCanUnlink(editor: ViewSourceEditorState): boolean {
  const link = viewEditorLink(editor)
  if (!link) return false
  const target = viewSourceBlock(link.$ref, link.block)
  if (target?.type !== 'checklist') return false
  if (!target.checklist) {
    return (
      accessState.pageCanWrite &&
      canReadReference(link.$ref) &&
      pageSectionsState.pageSections.some(
        (section) => section.id === editor.sectionId,
      )
    )
  }
  return canWriteReference(target.checklist.$ref)
}

/**
 * The picker's Unlink: the block becomes this page's own copy of the
 * checklist it shows (FR-SECTION-014, FR-CHECK-045).
 */
export async function unlinkViewSource(): Promise<void> {
  const editor = viewSourceState.viewSourceEditor
  if (!editor || !viewSourceCanUnlink(editor)) return
  // The unlink reads the view's block before it lets go of the picker.
  const unlinked = unlinkChecklistBlock(editor.sectionId)
  closeViewSourceEditor(false)
  await unlinked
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
