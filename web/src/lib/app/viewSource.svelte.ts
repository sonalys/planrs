import { errorText } from '@/lib/api/wasm'
import type { DocumentId, SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import type { ViewSourceEditorState } from '@/lib/table/tableEditors'
import {
  accessState,
  canWriteReference,
  requirePageWrite,
} from './access.svelte'
import { unlinkChecklistBlock } from './checklistPaste'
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
import { fetchPageSections } from './tableData.svelte'

class ViewSourceState {
  viewSourcePageOptions = $derived(
    pagePropertiesState.propertyDocumentOptions.filter(
      (option) => option.id !== routingState.selectedId,
    ),
  )
  viewSourceEditor = $state<ViewSourceEditorState | null>(null)
  viewDraftSection = $state<string | null>(null)
}

export const viewSourceState = new ViewSourceState()

export function pageSectionFocusKey(key: PageSectionKey): string | null {
  if (isPageSectionKey(key)) return key
  return null
}

export function openViewSourceEditor(sectionId: SectionId): void {
  if (!accessState.pageCanWrite) return
  const section = pageSectionsState.pageSections.find(
    (entry) => entry.id === sectionId,
  )
  const link = section?.view ?? null
  const docId = link?.$ref ?? null
  viewSourceState.viewSourceEditor = {
    anchor: `[data-view-link="${sectionId}"]`,
    sectionId,
    docId,
    section: link?.section ?? 'checklist',
    availableSections: ['checklist', 'table'],
    loading: false,
    loadingSections: false,
    error: '',
  }
  if (docId) void refreshViewSourceSections(docId)
}

/** Close the source picker, discarding a view that never got a source. */
export function closeViewSourceEditor(discardDraft = true): void {
  const editor = viewSourceState.viewSourceEditor
  viewSourceState.viewSourceEditor = null
  if (!discardDraft || !editor) return
  discardViewDraft(editor.sectionId)
}

export function discardViewDraft(sectionId: string): void {
  // The source picker may temporarily take focus outside the draft.
  if (viewSourceState.viewSourceEditor?.sectionId === sectionId) return
  const section = findPageSection(sectionId)
  // Only a draft is discarded. A stored view without a source of its own
  // (it shows the page's linked checklist) must survive a cancelled picker.
  if (section?.type !== 'view' || section.view || !section.draft) {
    return
  }
  if (viewSourceState.viewDraftSection === sectionId)
    viewSourceState.viewDraftSection = null
  void removeSection(section)
}

export async function refreshViewSourceSections(
  docId: DocumentId,
): Promise<void> {
  const editor = viewSourceState.viewSourceEditor
  if (!editor) return
  editor.loadingSections = true
  editor.error = ''
  try {
    const sections = await fetchPageSections(docId)
    if (viewSourceState.viewSourceEditor !== editor || editor.docId !== docId)
      return
    const available: Array<'checklist' | 'table'> = []
    if (sections.some((section) => section.type === 'checklist')) {
      available.push('checklist')
    }
    if (sections.some((section) => section.type === 'table' && section.table)) {
      available.push('table')
    }
    editor.availableSections = available
    const first = available[0]
    if (first !== undefined && !available.includes(editor.section)) {
      editor.section = first
    }
  } catch (error) {
    if (viewSourceState.viewSourceEditor === editor && editor.docId === docId) {
      editor.error = errorText(error)
    }
  } finally {
    if (viewSourceState.viewSourceEditor === editor) {
      editor.loadingSections = false
    }
  }
}

/**
 * FR-SECTION-054: point a view block at its source. A view that already had
 * a source is re-bound in place, and that change is undoable.
 */
export async function saveViewSource(): Promise<void> {
  const editor = viewSourceState.viewSourceEditor
  if (!editor || editor.loading || editor.loadingSections) return
  if (!requirePageWrite()) return
  if (!editor.docId) {
    editor.error = 'Choose a page.'
    return
  }
  const section = pageSectionsState.pageSections.find(
    (entry) => entry.id === editor.sectionId,
  )
  if (section?.type !== 'view') return
  const sectionId = section.id
  const previous = section.view ?? null
  const next = { $ref: editor.docId, section: editor.section }
  if (previous?.$ref === next.$ref && previous.section === next.section) {
    viewSourceState.viewSourceEditor = null
    return
  }
  editor.loading = true
  editor.error = ''
  try {
    if (next.section === 'checklist') {
      if (!editor.availableSections.includes('checklist')) {
        editor.error = 'That page has no checklist section.'
        return
      }
    } else {
      const sections = await fetchPageSections(next.$ref)
      if (!sections.some((entry) => entry.type === 'table' && entry.table)) {
        editor.error = 'That page has no table section.'
        return
      }
    }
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
      viewSourceState.viewSourceEditor = null
    if (!previous) return
    const rebind = async (view: typeof next): Promise<void> => {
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

/**
 * The picker's Unlink, offered for a checklist view: the block becomes this
 * page's own copy of the list (FR-SECTION-014, FR-CHECK-045).
 */
export async function unlinkViewSource(): Promise<void> {
  const editor = viewSourceState.viewSourceEditor
  if (!editor) return
  const section = findPageSection(editor.sectionId)
  if (section?.view?.section !== 'checklist') return
  viewSourceState.viewSourceEditor = null
  await unlinkChecklistBlock(section.id)
}

function viewEditorLink(
  editor: NonNullable<typeof viewSourceState.viewSourceEditor>,
): PageSectionEntry['view'] | null {
  return (
    pageSectionsState.pageSections.find(
      (entry) => entry.id === editor.sectionId,
    )?.view ?? null
  )
}

/**
 * FR-SECTION-014: unlinking copies the source's list, which takes write
 * access to the source; a writer without it is not offered the action.
 */
export function viewSourceCanUnlink(
  editor: NonNullable<typeof viewSourceState.viewSourceEditor>,
): boolean {
  const link = viewEditorLink(editor)
  return link?.section === 'checklist' && canWriteReference(link.$ref)
}

export function viewSourceEditorUnpublished(
  editor: NonNullable<typeof viewSourceState.viewSourceEditor>,
): boolean {
  const link = viewEditorLink(editor)
  return (
    (editor.docId ?? '') !== (link?.$ref ?? '') ||
    editor.section !== (link?.section ?? 'checklist')
  )
}
