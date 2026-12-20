import { errorText } from '@/lib/api/wasm'
import { isRichTextEmpty } from '@/lib/editor/richText'
import {
  type ChecklistItemState,
  checklistValueMatches,
} from '@/lib/models/page/checklist'
import { isChecklistView } from '@/lib/models/types'
import {
  accessState,
  checklistItemCanWrite,
} from '@/lib/app/core/access.svelte'
import { isCanvasSection } from '@/lib/app/canvas/canvasSections.svelte'
import {
  checklistListFor,
  setChecklistEntryFields,
  setChecklistList,
} from './blockChecklists.svelte'
import {
  beginChecklistDraft,
  checklistEntriesState,
  removeEmptyChecklistBlock,
} from './checklistEntries.svelte'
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
import {
  findPageSection,
  isReadOnlyView,
  pageSectionsState,
} from './pageSections.svelte'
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
      pageSectionsState.pageAndCanvasSections.some(
        (section) =>
          section.type === 'checklist' ||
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
  if (!force && checklistValueMatches(item, path, value)) return true
  return setChecklistEntryFields(item.targetId, { [path]: value })
}

export function addChecklistItemAfter(
  item: ChecklistItemState,
  sectionId: string,
): 'keep' {
  beginChecklistDraft(item.targetId, sectionId, item.indent)
  return 'keep'
}

export async function toggleChecklist(
  item: ChecklistItemState,
  sectionId?: string,
): Promise<void> {
  if (item.mapping.done === '' || isReadOnlyView(sectionId)) return
  const path = item.mapping.done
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
  if (
    sectionId &&
    next.length === 0 &&
    !isCanvasSection(sectionId) &&
    accessState.pageCanWrite &&
    findPageSection(sectionId)?.type === 'checklist'
  ) {
    const draft = checklistEntriesState.checklistDraft
    const hasLiveDraft =
      draft?.sectionId === sectionId &&
      (draft.creating || !isRichTextEmpty(draft.label))
    if (!hasLiveDraft) {
      if (draft?.sectionId === sectionId) {
        checklistEntriesState.checklistDraft = null
      }
      await removeEmptyChecklistBlock(sectionId, {
        focusNeighbor: true,
        recordHistory: true,
      })
      return
    }
  }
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
}
let pageCutUndoParts: Array<() => Promise<void> | void> | null = null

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
