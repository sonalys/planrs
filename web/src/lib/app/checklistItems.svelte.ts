import {
  errorText,
  labelsInRoot,
  readLabelRichText,
  writeEntryLabel,
} from '@/lib/api/wasm'
import { RICH_TEXT_START } from '@/lib/collab/entryLabels.svelte'
import {
  checklistEntryValue,
  type ChecklistItemState,
  checklistValueMatches,
} from '@/lib/models/checklist'
import { isChecklistView } from '@/lib/models/types'
import { checklistItemCanWrite } from './access.svelte'
import {
  checklistListFor,
  setChecklistEntryFields,
  setChecklistList,
} from './blockChecklists.svelte'
import { beginChecklistDraft } from './checklistEntries.svelte'
import { checklistPasteState } from './checklistPaste'
import { noticesState, showWarning } from './notices.svelte'
import {
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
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

// The label save an Enter in an existing entry must wait for.
let checklistLabelSave: Promise<void> = Promise.resolve()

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

export function saveChecklistLabel(
  item: ChecklistItemState,
  value: string,
  sectionId?: string,
): Promise<void> {
  const save = checklistLabelSave.then(() =>
    writeChecklistLabel(item, value, sectionId),
  )
  checklistLabelSave = save.catch(() => {})
  return save
}

async function writeChecklistLabel(
  item: ChecklistItemState,
  value: string,
  sectionId?: string,
): Promise<void> {
  if (item.mapping.label === '' || item.label === value) return
  if (isReadOnlyView(sectionId)) return
  // A cut removes the entry and then blurs its label editor. Do not save a
  // label for an entry that is no longer in the list; that would push a late
  // history entry and become the target of the next Ctrl+Z.
  if (
    !checklistListFor(sectionId).some(
      (annotation) => annotation.$ref === item.targetId,
    )
  ) {
    return
  }
  if (labelsInRoot()) {
    storeEntryLabel(item, value)
    return
  }
  // DR-0060: an entry block holds its label as rich text.
  const next = value
  const previous = item.values
    ? checklistEntryValue(item.values, item.mapping.label)
    : undefined
  if (!updateChecklistValue(item, item.mapping.label, next)) return
  if (previous !== undefined) {
    const path = item.mapping.label
    pushPageHistory({
      undo: () => {
        updateChecklistValue(item, path, previous, true)
      },
      redo: () => {
        updateChecklistValue(item, path, next, true)
      },
    })
  }
}

/**
 * DR-0068 5d-1 (FR-CHECK-087): with labels in `text:labels`, a label is
 * written by its own editor as it is typed, and nothing on a blur or a
 * cut's trim (the editor wrote that already). Only an editor showing a label
 * still in its field hands its content, as the XML text form
 * (`entryLabelXml`): its first edit writes the label into the root and
 * removes the field in one update, one step of the page's history whose undo
 * writes back the text the field showed (FR-CHECK-081); an edit made before
 * its editor rebinds writes over that label.
 */
function storeEntryLabel(item: ChecklistItemState, value: string): void {
  const document = pageDocumentState.crdt
  if (!document || !value.startsWith(RICH_TEXT_START)) return
  const first = readLabelRichText(document, item.targetId) === undefined
  const write = (label: string, rich: boolean): boolean =>
    writePageBlocksOutcome((page, made) => {
      made(writeEntryLabel(page, item.targetId, label, rich))
    }).sent
  if (!write(value, true) || !first) return
  const shown = item.label
  pushPageHistory({
    undo: () => {
      write(shown, false)
    },
    redo: () => {
      write(value, true)
    },
  })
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
 * Apply a cut inside a checklist: save the labels it trimmed and remove the
 * entries it wholly covered, as one page history step.
 */
export function cutChecklistSelection(
  removed: ChecklistItemState[],
  trimmed: Array<{ item: ChecklistItemState; html: string }>,
  sectionId?: string,
): void {
  const work = (async (): Promise<boolean> => {
    const group: PageHistoryEntry[] = []
    pageHistoryState.pageHistoryGroup = group
    try {
      // Labels first: removing an entry re-renders the rows after it.
      for (const { item, html } of trimmed) {
        await saveChecklistLabel(item, html, sectionId)
      }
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
