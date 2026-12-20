import { tick } from 'svelte'
import { errorText } from '@/lib/api/wasm'
import { entryLabelPayload } from '@/lib/editor/entryLabelXml'
import { isRichTextEmpty, richTextToPlainText } from '@/lib/editor/richText'
import {
  type ChecklistDraft,
  type ChecklistItemState,
  ENTRY_BLOCK_MAPPING,
} from '@/lib/models/page/checklist'
import {
  checklistIndent,
  checklistSubtreeEnd,
  MAX_CHECKLIST_INDENT,
  normalizeChecklistIndents,
} from '@/lib/models/page/checklistIndent'
import {
  type DocumentId,
  newSectionId,
  tryDocumentId,
  uuidv7,
} from '@/lib/models/ids'
import type { ReferenceAnnotation } from '@/lib/models/types'
import { caretColumnX } from '@/lib/editor/caretColumn'
import {
  focusBlockEnd,
  focusChecklistDraftLabel,
  focusSectionTarget,
  focusTextSection,
} from '@/lib/navigation/focusNavigation'
import {
  type ArrowAxis,
  checklistLabelEditor,
  focusAdjacentChecklistEntry as focusAdjacentChecklist,
} from '@/lib/navigation/pageSectionFocus'
import {
  canWriteReference,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import {
  blockChecklistForSection,
  blockChecklistItems,
  checklistListFor,
  rememberEntryBlock,
  setChecklistList,
  writeBlockChecklist,
} from './blockChecklists.svelte'
import { isCanvasSection } from '@/lib/app/canvas/canvasSections.svelte'
import { removeChecklistItem } from './checklistItems.svelte'
import { noticesState, showWarning } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  addSectionAfter,
  captureBlockTreeChildren,
  findPageSection,
  focusAdjacentPageSection,
  insertPageSection,
  isReadOnlyView,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
  removeBlockAtEnd,
  removeSection,
} from './pageSections.svelte'

class ChecklistEntriesState {
  checklistDraft = $state<ChecklistDraft | null>(null)
}

export const checklistEntriesState = new ChecklistEntriesState()
let checklistEntryQueue: Promise<void> = Promise.resolve()

export function focusAdjacentChecklistEntry(
  item: ChecklistItemState,
  direction: -1 | 1,
  sectionId: string,
  axis: ArrowAxis = 'line',
): void {
  focusAdjacentChecklist({
    sections: isCanvasSection(sectionId) ? [] : pageSectionsState.pageSections,
    sectionId,
    items: blockChecklistItems(sectionId),
    itemKey: item.key,
    direction,
    axis,
  })
}

export function navigateChecklistDraft(
  direction: -1 | 1,
  sectionId: PageSectionKey,
): void {
  const draft = checklistEntriesState.checklistDraft
  if (!draft || draft.creating) return
  const empty = isRichTextEmpty(draft.label)
  if (empty) checklistEntriesState.checklistDraft = null
  const items = blockChecklistItems(sectionId)
  const anchor = draft.afterTargetId
    ? items.findIndex((item) => item.targetId === draft.afterTargetId)
    : -1
  const item =
    direction > 0
      ? items[anchor + 1]
      : items[anchor >= 0 ? anchor : items.length - 1]
  if (item) {
    const editor = checklistLabelEditor(sectionId, item.targetId)
    if (editor) {
      focusSectionTarget(editor, direction, caretColumnX())
      return
    }
  }
  const moved = focusAdjacentPageSection(sectionId, direction)
  if (empty && items.length === 0) {
    void removeEmptyChecklistBlock(sectionId, {
      focusNeighbor: !moved,
      recordHistory: false,
    })
    return
  }
  if (moved) return
  if (direction > 0) focusBlockEnd(sectionId, 1)
}

export function focusChecklistLabelEnd(
  sectionId: string,
  targetId: DocumentId,
): boolean {
  const editor = checklistLabelEditor(sectionId, targetId)
  if (!editor) return false
  focusSectionTarget(editor, -1)
  return true
}

export async function removeEmptyChecklistBlock(
  sectionId: string,
  options: { focusNeighbor?: boolean; recordHistory?: boolean } = {},
): Promise<boolean> {
  const { focusNeighbor = true, recordHistory = false } = options
  const section = findPageSection(sectionId)
  if (section?.type !== 'checklist') return false
  if (isCanvasSection(sectionId)) return false
  if (!requirePageWrite()) return false
  let moved = false
  if (focusNeighbor) {
    moved =
      focusAdjacentPageSection(sectionId, -1, true) ||
      focusAdjacentPageSection(sectionId, 1, true)
  }
  if (recordHistory) {
    await removeBlockAtEnd(sectionId)
  } else {
    await removeSection(section)
  }
  if (focusNeighbor && !moved) {
    const only = pageSectionsState.pageSections[0]
    if (pageSectionsState.pageSections.length === 1 && only?.type === 'text') {
      void focusTextSection(only.id)
    }
  }
  return true
}

export async function backspaceEmptyChecklistEntry(
  sectionId: string,
  item: ChecklistItemState | null,
): Promise<void> {
  if (item === null) {
    const draft = checklistEntriesState.checklistDraft
    if (!draft || draft.creating || draft.sectionId !== sectionId) return
    await checklistEntryQueue
    if (checklistEntriesState.checklistDraft?.key !== draft.key) return
    const anchorId = checklistEntriesState.checklistDraft.afterTargetId
    const items = blockChecklistItems(sectionId)
    checklistEntriesState.checklistDraft = null
    if (items.length === 0) {
      await removeEmptyChecklistBlock(sectionId, {
        focusNeighbor: true,
        recordHistory: false,
      })
      return
    }
    const anchor = anchorId
      ? items.findIndex((entry) => entry.targetId === anchorId)
      : -1
    const previous = items[anchor >= 0 ? anchor : items.length - 1]
    await tick()
    if (previous) focusChecklistLabelEnd(sectionId, previous.targetId)
    return
  }
  const items = blockChecklistItems(sectionId)
  const index = items.findIndex((entry) => entry.key === item.key)
  if (index < 0) return
  const neighbor = items[index - 1] ?? items[index + 1]
  await removeChecklistItem(item, sectionId)
  if (!findPageSection(sectionId)) return
  const remaining = blockChecklistItems(sectionId)
  if (remaining.some((entry) => entry.targetId === item.targetId)) return
  if (!neighbor) return
  await tick()
  focusChecklistLabelEnd(sectionId, neighbor.targetId)
}

export function focusChecklistDraft() {
  const draft = checklistEntriesState.checklistDraft
  if (!draft) return
  let cancelled = false
  let attempts = 120
  const attempt = () => {
    if (cancelled || checklistEntriesState.checklistDraft !== draft) return
    if (focusChecklistDraftLabel(draft.sectionId, draft.key)) return
    attempts -= 1
    if (attempts > 0) requestAnimationFrame(attempt)
  }
  void tick().then(() => {
    if (cancelled || checklistEntriesState.checklistDraft !== draft) return
    if (!focusChecklistDraftLabel(draft.sectionId, draft.key)) {
      requestAnimationFrame(attempt)
    }
  })
  return () => {
    cancelled = true
  }
}

export function handleChecklistDraftEnter(
  sectionId: PageSectionKey,
  html: string,
): 'clear' | undefined {
  const draft = checklistEntriesState.checklistDraft
  if (draft && !draft.creating && !isRichTextEmpty(html)) {
    const indent = draft.indent
    draft.label = ''
    queueChecklistEntry(draft, html, indent)
    return 'clear'
  }
  const list = checklistListFor(sectionId)
  const anchor = draft?.afterTargetId
    ? list.findIndex((annotation) => annotation.$ref === draft.afterTargetId)
    : -1
  const isLast =
    !draft?.afterTargetId ||
    anchor < 0 ||
    checklistSubtreeEnd(list, anchor) >= list.length
  checklistEntriesState.checklistDraft = null
  if (list.length === 0) {
    void removeEmptyChecklistBlock(sectionId, {
      focusNeighbor: true,
      recordHistory: false,
    })
    return undefined
  }
  if (isLast) void addSectionAfter(sectionId)
  return undefined
}

export function indentChecklistDraft(direction: -1 | 1): void {
  const draft = checklistEntriesState.checklistDraft
  if (!draft) return
  const list = checklistListFor(draft.sectionId)
  const anchor = draft.afterTargetId
    ? list.findIndex((annotation) => annotation.$ref === draft.afterTargetId)
    : -1
  const previousIndex =
    anchor >= 0 ? checklistSubtreeEnd(list, anchor) - 1 : list.length - 1
  const previous = list[previousIndex]
  const max = Math.min(
    (previous ? checklistIndent(previous) : -1) + 1,
    MAX_CHECKLIST_INDENT,
  )
  const next = Math.max(0, Math.min(draft.indent + direction, max))
  if (next !== draft.indent) draft.indent = next
}

export function beginChecklistDraft(
  afterTargetId: DocumentId | null,
  sectionId: string,
  indent = 0,
): void {
  if (!requirePageWrite()) return
  if (isReadOnlyView(sectionId)) return
  const block = blockChecklistForSection(sectionId)
  if (block && !canWriteReference(block.sourceId)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  if (!pageSectionsState.isTemplatePage) return
  if (checklistEntriesState.checklistDraft) {
    void tick().then(() =>
      focusChecklistDraftLabel(
        checklistEntriesState.checklistDraft?.sectionId,
        checklistEntriesState.checklistDraft?.key,
      ),
    )
    return
  }
  checklistEntriesState.checklistDraft = {
    key: `draft:${uuidv7()}`,
    label: '',
    creating: false,
    afterTargetId,
    indent,
    sectionId,
  }
}

export function setChecklistDraftLabel(html: string, key: string): void {
  if (checklistEntriesState.checklistDraft?.key === key)
    checklistEntriesState.checklistDraft.label = html
}

function makeEntryBlock(label: string): ReferenceAnnotation {
  const id = newSectionId() as string as DocumentId
  const { plain, richText } = entryLabelPayload(label)
  rememberEntryBlock(
    { id, type: 'entry', checked: false, label: plain },
    richText,
  )
  return { $ref: id, properties: { ...ENTRY_BLOCK_MAPPING } }
}

async function createChecklistEntry(
  draft: ChecklistDraft,
  html: string,
  indent: number,
): Promise<void> {
  if (isReadOnlyView(draft.sectionId)) return
  const plain = richTextToPlainText(html)
  const block = blockChecklistForSection(draft.sectionId)
  if (!block) throw new Error('The checklist could not be changed')
  const reference = makeEntryBlock(html)
  const entry = { ...reference, indent }
  const created = tryDocumentId(reference.$ref)
  const after = draft.afterTargetId
  const placed = (annotations: ReferenceAnnotation[]) => {
    const next = [...annotations]
    const index = after
      ? next.findIndex((annotation) => annotation.$ref === after)
      : -1
    next.splice(
      index >= 0 ? checklistSubtreeEnd(next, index) : next.length,
      0,
      entry,
    )
    return normalizeChecklistIndents(next)
  }
  const step = { refused: false, undone: false }
  const written = await writeBlockChecklist(draft.sectionId, placed, {
    applied: () => {
      if (created) draft.afterTargetId = created
    },
  })
  if (!written) throw new Error('The checklist could not be changed')
  const refused = (reason: string) => {
    step.refused = true
    if (!step.undone) {
      noticesState.editorError = `Could not add "${plain}": ${reason}`
    }
  }
  void written.outcome.then((outcome) => {
    if (outcome === 'refused') refused('the server refused it')
  })
  if (created) draft.afterTargetId = created
  const sectionId = draft.sectionId
  let removedBlock: {
    section: NonNullable<ReturnType<typeof findPageSection>>
    index: number
    inside: ReturnType<typeof captureBlockTreeChildren>
  } | null = null
  pushPageHistory({
    undo: async () => {
      step.undone = true
      if (step.refused) return
      const remaining = checklistListFor(sectionId).filter(
        (annotation) => annotation.$ref !== entry.$ref,
      )
      const section = findPageSection(sectionId)
      if (
        remaining.length === 0 &&
        section?.type === 'checklist' &&
        !isCanvasSection(sectionId)
      ) {
        removedBlock = {
          section,
          index: pageSectionIndex(sectionId),
          inside: captureBlockTreeChildren(pageDocumentState.crdt, sectionId),
        }
        await removeEmptyChecklistBlock(sectionId, {
          focusNeighbor: true,
          recordHistory: false,
        })
        return
      }
      await setChecklistList(sectionId, remaining)
    },
    redo: async () => {
      step.undone = false
      if (step.refused) return
      if (!findPageSection(sectionId) && removedBlock) {
        const snapshot = removedBlock
        removedBlock = null
        await insertPageSection(
          snapshot.index,
          snapshot.section,
          snapshot.inside,
        )
        return
      }
      const list = checklistListFor(sectionId)
      if (list.some((annotation) => annotation.$ref === entry.$ref)) return
      await setChecklistList(sectionId, placed(list))
    },
  })
}

function queueChecklistEntry(
  draft: ChecklistDraft,
  html: string,
  indent: number,
): Promise<void> {
  const plain = richTextToPlainText(html)
  const job = checklistEntryQueue.then(() =>
    createChecklistEntry(draft, html, indent),
  )
  checklistEntryQueue = job.catch((error) => {
    noticesState.editorError = `Could not add "${plain}": ${errorText(error)}`
  })
  return checklistEntryQueue
}

export async function commitChecklistDraft(
  html: string,
  key?: string,
): Promise<void> {
  const draft = checklistEntriesState.checklistDraft
  if (!draft || draft.creating) return
  if (key !== undefined && key !== draft.key) return
  const label = isRichTextEmpty(html) ? '' : html
  const plain = richTextToPlainText(label)
  if (plain.trim() === '') {
    const pageId = routingState.selectedId
    queueMicrotask(() => {
      if (
        routingState.selectedId === pageId &&
        checklistEntriesState.checklistDraft === draft
      ) {
        checklistEntriesState.checklistDraft = null
        if (blockChecklistItems(draft.sectionId).length === 0) {
          void removeEmptyChecklistBlock(draft.sectionId, {
            focusNeighbor: false,
            recordHistory: false,
          })
        }
      }
    })
    return
  }
  draft.creating = true
  await queueChecklistEntry(draft, label, draft.indent)
  if (checklistEntriesState.checklistDraft === draft)
    checklistEntriesState.checklistDraft = null
}
