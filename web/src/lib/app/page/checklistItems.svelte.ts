import { errorText } from '@/lib/api/wasm'
import {
  type ChecklistItemState,
  checklistValueMatches,
} from '@/lib/models/page/checklist'
import { isChecklistView } from '@/lib/models/types'
import { checklistItemCanWrite } from '@/lib/app/core/access.svelte'
import {
  checklistListFor,
  setChecklistEntryFields,
  setChecklistList,
} from './blockChecklists.svelte'
import { beginChecklistDraft } from './checklistEntries.svelte'
import { checklistPasteState } from './checklistPaste'
import { noticesState, showWarning } from '@/lib/app/core/notices.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import {
  type PageHistoryEntry,
  pageHistoryState,
  pushPageHistory,
  pushPageHistoryBatched,
  stepPageHistory,
} from './pageHistory'
import { isReadOnlyView, pageSectionsState } from './pageSections.svelte'
import { removeRichTextReferences } from './references.svelte'
import { sectionCommandsState } from './sectionCommands.svelte'
import { viewSourceBlock } from './viewSources.svelte'

let checklistSection = $derived(
  isChecklistView(pageDocumentState.snapshot.shape?.sections.checklist)
    ? pageDocumentState.snapshot.shape.sections.checklist
    : null,
)

class ChecklistItemsState {
  checklistSupported = $derived(
    checklistSection !== null ||
      pageDocumentState.snapshot.shape?.sections.checklist === 'array' ||
      // DR-0057: a checklist or view object on one of the page's canvases.
      pageSectionsState.pageAndCanvasSections.some(
        (section) =>
          // FR-CHECK-054: a checklist block that names its own list, or,
          // DR-0060, holds its entries as blocks inside it.
          section.type === 'checklist' ||
          // DR-0037: a view whose block is a checklist of another page.
          (section.type === 'view' &&
            !section.draft &&
            section.view !== undefined &&
            viewSourceBlock(section.view.$ref, section.view.block)?.type ===
              'checklist'),
      ),
  )
  checklistLabelName = $derived(
    checklistSection?.sections.label.name ?? 'Label',
  )
}

export const checklistItemsState = new ChecklistItemsState()

function updateChecklistValue(
  item: ChecklistItemState,
  path: string,
  value: unknown,
  force = false,
): boolean {
  if (path === '') return false
  if (!checklistItemCanWrite(item)) return false
  // DR-0060: a field of the entry's block, in one update of the page.
  if (!force && checklistValueMatches(item, path, value)) return true
  return setChecklistEntryFields(item.targetId, { [path]: value })
}

export function addChecklistItemAfter(
  item: ChecklistItemState,
  sectionId: string,
): 'keep' {
  // FR-CHECK-028: open the next entry and leave the label editor focused.
  // The new row takes focus once it is mounted, and that blur saves an
  // edited label. Blurring here instead would start the save while the new
  // row is still being rendered, which can leave the row out of the list.
  beginChecklistDraft(item.targetId, sectionId, item.indent)
  return 'keep'
}

export async function toggleChecklist(
  item: ChecklistItemState,
  sectionId?: string,
): Promise<void> {
  if (item.mapping.done === '' || isReadOnlyView(sectionId)) return
  const path = item.mapping.done
  // FR-CHECK-058: the entry's field changes with the page, shown at once.
  const set = (done: boolean, force: boolean): boolean =>
    updateChecklistValue(item, path, done, force)
  if (set(!item.done, false)) {
    pushPageHistory({
      undo: () => {
        set(item.done, true)
      },
      redo: () => {
        set(!item.done, true)
      },
    })
  }
}

export async function removeChecklistItem(
  item: ChecklistItemState,
  sectionId?: string,
): Promise<void> {
  if (isReadOnlyView(sectionId)) return
  if (!checklistItemCanWrite(item)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  const current = checklistListFor(sectionId)
  const removedAt = current.findIndex(
    (annotation) => annotation.$ref === item.targetId,
  )
  if (removedAt < 0) return
  const removed = current[removedAt]
  if (!removed) return
  const next = current.filter((annotation) => annotation.$ref !== item.targetId)
  if (!(await setChecklistList(sectionId, next))) return
  removeRichTextReferences(`checklist:${item.targetId}`)
  if (!pageHistoryState.replayingPageHistory) {
    pushPageHistoryBatched({
      undo: async () => {
        const list = checklistListFor(sectionId).filter(
          (annotation) => annotation.$ref !== removed.$ref,
        )
        const at = Math.min(removedAt, list.length)
        const restored = [...list.slice(0, at), removed, ...list.slice(at)]
        await setChecklistList(sectionId, restored)
      },
      redo: async () => {
        const list = checklistListFor(sectionId)
        await setChecklistList(
          sectionId,
          list.filter((annotation) => annotation.$ref !== removed.$ref),
        )
      },
    })
  }
  // Keep the item document so undo can restore the reference without
  // recreating its label and checked state.
}

// The parts of the cut being handled in the current event.
let pageCutUndoParts: Array<() => Promise<void> | void> | null = null

/**
 * Add one part of a cut to the undo that the next Ctrl+Z on the page runs.
 * Every part registered while the same cut event is handled joins one undo.
 */
export function registerPageCutUndo(part: () => Promise<void> | void): void {
  if (!pageCutUndoParts) {
    const parts: Array<() => Promise<void> | void> = []
    pageCutUndoParts = parts
    queueMicrotask(() => {
      if (pageCutUndoParts === parts) pageCutUndoParts = null
    })
    sectionCommandsState.pendingSectionCommandUndo = null
    checklistPasteState.pendingChecklistPasteUndo = () => {
      checklistPasteState.pendingChecklistPasteUndo = null
      void (async () => {
        for (const undo of parts) await undo()
      })().catch((error) => {
        noticesState.editorError = errorText(error)
      })
    }
  }
  pageCutUndoParts.push(part)
}

/**
 * Apply a cut inside a checklist: remove the entries it wholly covered, as
 * one page history step. The labels it trimmed were written by their own
 * editors as the cut deleted their text (DR-0068 5d-1, FR-CHECK-087).
 */
export function cutChecklistSelection(
  removed: ChecklistItemState[],
  sectionId?: string,
): void {
  const work = (async (): Promise<boolean> => {
    const group: PageHistoryEntry[] = []
    pageHistoryState.pageHistoryGroup = group
    try {
      for (const item of removed) await removeChecklistItem(item, sectionId)
    } finally {
      pageHistoryState.pageHistoryGroup = null
    }
    if (group.length === 0) return false
    pushPageHistory({
      undo: async () => {
        for (const entry of group.toReversed()) await entry.undo()
      },
      redo: async () => {
        for (const entry of group) await entry.redo()
      },
    })
    return true
  })()
  registerPageCutUndo(async () => {
    if (await work) await stepPageHistory('undo')
  })
}
