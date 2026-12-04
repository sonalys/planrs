import { tick } from 'svelte'
import { createLocalDocument } from '@/lib/api/replicas'
import { claimRefusal } from '@/lib/api/socket'
import { errorText } from '@/lib/api/wasm'
import { isRichTextEmpty, richTextToPlainText } from '@/lib/editor/richText'
import {
  type ChecklistDraft,
  checklistDoneProperty,
  type ChecklistItemState,
  ENTRY_BLOCK_MAPPING,
} from '@/lib/models/checklist'
import {
  checklistIndent,
  checklistSubtreeEnd,
  MAX_CHECKLIST_INDENT,
  normalizeChecklistIndents,
} from '@/lib/models/checklistIndent'
import {
  type DocumentId,
  newDocumentId,
  newSectionId,
  tryDocumentId,
  uuidv7,
} from '@/lib/models/ids'
import type { ReferenceAnnotation } from '@/lib/models/types'
import { caretColumnX } from '@/lib/navigation/caretColumn'
import {
  focusBlockEnd,
  focusChecklistDraftLabel,
  focusChecklistLabel,
  focusSectionTarget,
} from '@/lib/navigation/focusNavigation'
import {
  checklistLabelEditor,
  focusAdjacentChecklistEntry as focusAdjacentChecklist,
} from '@/lib/navigation/pageSectionFocus'
import {
  canWriteReference,
  checklistSourceCanWrite,
  requirePageWrite,
} from './access.svelte'
import {
  blockChecklistForSection,
  blockChecklistItems,
  checklistListFor,
  checklistListReady,
  noteRefusedChecklistEntry,
  rememberEntryBlock,
  seedBlockChecklistEntry,
  setChecklistList,
  writeBlockChecklist,
} from './blockChecklists.svelte'
import { isCanvasSection } from './canvasSections.svelte'
import {
  checklistItemsState,
  removeChecklistItem,
} from './checklistItems.svelte'
import {
  createChecklistDocument,
  linkedChecklistState,
  updateLinkedChecklistArray,
} from './linkedChecklist.svelte'
import { documentsState, PAGE_CONTENT_TYPE } from './documents.svelte'
import { noticesState, showWarning } from './notices.svelte'
import { applySectionValues } from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  addSectionAfter,
  findPageSection,
  focusAdjacentPageSection,
  isReadOnlyView,
  type PageSectionKey,
  pageSectionsState,
  removeBlockAtEnd,
} from './pageSections.svelte'
import { routingState } from './routing.svelte'

class ChecklistEntriesState {
  pendingChecklistFocus = $state<string | null>(null)
  checklistDraft = $state<ChecklistDraft | null>(null)
}

export const checklistEntriesState = new ChecklistEntriesState()

// Entries are created one at a time and in the order they were entered, so a
// fast typist's second entry cannot land above the first.
let checklistEntryQueue: Promise<void> = Promise.resolve()

export function focusAdjacentChecklistEntry(
  item: ChecklistItemState,
  direction: -1 | 1,
  sectionId: string,
): void {
  focusAdjacentChecklist({
    // DR-0057: a checklist on a canvas has no neighbouring page block; the
    // caret stays in it.
    sections: isCanvasSection(sectionId) ? [] : pageSectionsState.pageSections,
    sectionId,
    // FR-CHECK-033: a page can hold several checklists and views; walk the
    // entries of the one the key came from, not the page's own checklist.
    items: blockChecklistItems(sectionId),
    itemKey: item.key,
    direction,
  })
}

/** Arrow out of the checklist draft; discard it when it is still empty. */
export function navigateChecklistDraft(
  direction: -1 | 1,
  sectionId: PageSectionKey,
): void {
  const draft = checklistEntriesState.checklistDraft
  if (!draft || draft.creating) return
  if (isRichTextEmpty(draft.label)) checklistEntriesState.checklistDraft = null
  const anchor = draft.afterTargetId
    ? checklistItemsState.checklistItems.findIndex(
        (item) => item.targetId === draft.afterTargetId,
      )
    : -1
  const item =
    direction > 0
      ? checklistItemsState.checklistItems[anchor + 1]
      : checklistItemsState.checklistItems[
          anchor >= 0 ? anchor : checklistItemsState.checklistItems.length - 1
        ]
  if (item) {
    const editor = checklistLabelEditor(sectionId, item.targetId)
    if (editor) {
      focusSectionTarget(editor, direction, caretColumnX())
      return
    }
  }
  if (focusAdjacentPageSection(sectionId, direction)) return
  // FR-SECTION-029: arrows never add a block; stop after this one instead.
  if (direction > 0) focusBlockEnd(sectionId)
}

/** Put the caret at the end of an entry's label. */
export function focusChecklistLabelEnd(
  sectionId: string,
  targetId: DocumentId,
): boolean {
  const editor = checklistLabelEditor(sectionId, targetId)
  if (!editor) return false
  editor.focus({ preventScroll: true })
  const range = document.createRange()
  range.selectNodeContents(editor)
  range.collapse(false)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  return true
}

/** FR-CHECK-037: a checklist block left with no entries goes with them. */
async function removeEmptyChecklistBlock(sectionId: string): Promise<void> {
  const section = findPageSection(sectionId)
  // A view shows another page's entries; emptying it is no reason to drop it.
  if (section?.type !== 'checklist') return
  // DR-0057: a checklist object stays on its canvas when emptied.
  if (isCanvasSection(sectionId)) return
  if (!requirePageWrite()) return
  // Land in a neighboring block first: this one is about to disappear.
  // Never above the page's blocks (FR-SECTION-110).
  if (!focusAdjacentPageSection(sectionId, -1, true)) {
    focusAdjacentPageSection(sectionId, 1, true)
  }
  await removeBlockAtEnd(sectionId)
}

/**
 * FR-CHECK-035, FR-CHECK-037: Backspace in an entry that holds no text
 * removes the entry and moves the caret to the end of the one before it.
 * `item` is null for the new-entry row, which is only closed.
 */
export async function backspaceEmptyChecklistEntry(
  sectionId: string,
  item: ChecklistItemState | null,
): Promise<void> {
  if (item === null) {
    const draft = checklistEntriesState.checklistDraft
    if (!draft || draft.creating || draft.sectionId !== sectionId) return
    // Entries typed just before this may still be on their way to the list.
    await checklistEntryQueue
    if (checklistEntriesState.checklistDraft?.key !== draft.key) return
    const anchorId = checklistEntriesState.checklistDraft.afterTargetId
    const items = blockChecklistItems(sectionId)
    checklistEntriesState.checklistDraft = null
    if (items.length === 0) {
      await removeEmptyChecklistBlock(sectionId)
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
  const remaining = blockChecklistItems(sectionId)
  // The removal can be refused (read-only, offline); leave the caret alone.
  if (remaining.some((entry) => entry.targetId === item.targetId)) return
  if (!neighbor) {
    await removeEmptyChecklistBlock(sectionId)
    return
  }
  await tick()
  focusChecklistLabelEnd(sectionId, neighbor.targetId)
}

export function focusPendingChecklistEntry() {
  const targetId = tryDocumentId(checklistEntriesState.pendingChecklistFocus)
  if (!targetId) return
  const item = checklistItemsState.checklistItems.find(
    (entry) => entry.targetId === targetId,
  )
  if (!item?.loaded) return
  let cancelled = false
  let attempts = 120
  const attempt = () => {
    if (cancelled) return
    if (focusChecklistLabel(targetId)) {
      checklistEntriesState.pendingChecklistFocus = null
      return
    }
    attempts -= 1
    if (attempts > 0) requestAnimationFrame(attempt)
  }
  requestAnimationFrame(attempt)
  return () => {
    cancelled = true
  }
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
  requestAnimationFrame(attempt)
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
    // FR-CHECK-027: keep the caret in this row for the next entry and create
    // the entered one in the background. The row never unmounts, so typing
    // does not wait for the server and no keystroke is lost.
    const indent = draft.indent
    draft.label = ''
    queueChecklistEntry(draft, html, indent)
    return 'clear'
  }
  // FR-CHECK-055: the empty row at the end of this checklist (after its last
  // entry and that entry's indented ones) leaves the list for a new line of
  // text below it. The list is this block's own, not the page's checklist.
  const list = checklistListFor(sectionId)
  const anchor = draft?.afterTargetId
    ? list.findIndex((annotation) => annotation.$ref === draft.afterTargetId)
    : -1
  const isLast =
    !draft?.afterTargetId ||
    anchor < 0 ||
    checklistSubtreeEnd(list, anchor) >= list.length
  checklistEntriesState.checklistDraft = null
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
  if (block ? !canWriteReference(block.sourceId) : !checklistSourceCanWrite()) {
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

/**
 * FR-CHECK-056, DR-0051: make a checklist block's new entry on this device.
 * The entry document is queued for creation at once, with its title and
 * checked state as its first content, so it is usable before the server has
 * it; its row shows what was written here instead of a placeholder.
 */
function makeBlockChecklistEntry(
  sectionId: string,
  listId: DocumentId,
  plain: string,
): { reference: ReferenceAnnotation; created: Promise<unknown> } {
  const id = newDocumentId()
  const done = checklistDoneProperty(false)
  const created = createLocalDocument(
    // DR-0023: an entry is a part of its list.
    { content_type: PAGE_CONTENT_TYPE, parent: listId },
    (document) => [
      document.setProperty('title', JSON.stringify(plain)),
      document.setProperty('done', JSON.stringify(done)),
    ],
    id,
  )
  seedBlockChecklistEntry(sectionId, id, { properties: { title: plain, done } })
  documentsState.pageTitles = { ...documentsState.pageTitles, [id]: plain }
  const listed = created.then((document) => {
    documentsState.documents = [
      {
        ...document,
        properties: { ...document.properties, title: plain, done },
      },
      ...documentsState.documents.filter((entry) => entry.id !== id),
    ]
  })
  return {
    reference: { $ref: id, properties: { label: 'title', done: 'done' } },
    created: listed,
  }
}

/**
 * DR-0060, FR-CHECK-070: a new entry of a checklist whose entries are blocks
 * of the page: an `entry` block with its label (rich text) and its checked
 * state, added inside the checklist block by the list write that places it.
 */
function makeEntryBlock(label: string): ReferenceAnnotation {
  const id = newSectionId() as string as DocumentId
  rememberEntryBlock({ id, type: 'entry', checked: false, label })
  return { $ref: id, properties: { ...ENTRY_BLOCK_MAPPING } }
}

/**
 * Creates one checklist entry and inserts it after `draft.afterTargetId`,
 * then moves the draft below it so later entries keep their order.
 */
async function createChecklistEntry(
  draft: ChecklistDraft,
  html: string,
  indent: number,
): Promise<void> {
  if (isReadOnlyView(draft.sectionId)) return
  const plain = richTextToPlainText(html)
  const block = blockChecklistForSection(draft.sectionId)
  // FR-CHECK-054: an entry is a part of its list, so a list that is still
  // being made must exist before the entry is placed under it.
  if (block && !(await checklistListReady(block.sourceId))) {
    throw new Error('This checklist could not be created')
  }
  const made =
    block && !block.entries
      ? makeBlockChecklistEntry(draft.sectionId, block.sourceId, plain)
      : null
  const reference = block?.entries
    ? makeEntryBlock(html)
    : made
      ? made.reference
      : await createChecklistDocument(
          plain,
          false,
          linkedChecklistState.checklistSourceId ||
            routingState.selectedId ||
            undefined,
        )
  const entry = { ...reference, indent }
  const created = tryDocumentId(reference.$ref)
  // The entry follows the one the row followed when it was entered; redo
  // puts it back there too, wherever the row is by then.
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
  // What became of this entry, for its history step and its notice.
  const step = { refused: false, undone: false }
  if (block) {
    // FR-SYNC-011, FR-SYNC-038: the list names the new entry, so it waits
    // for the entry's creation and goes with it if that is refused.
    const written = await writeBlockChecklist(draft.sectionId, placed, {
      requires: created ? [created] : [],
      // FR-CHECK-027: the row moves on to the new entry in the step that
      // shows the entry, so one render draws the entry above the row and
      // the focused row is never moved.
      applied: () => {
        if (created) draft.afterTargetId = created
      },
    })
    if (!written) throw new Error('The checklist could not be changed')
    // FR-CHECK-057: a final refusal rolls the list back (FR-SYNC-037); say
    // which entry went with it, unless it was already undone.
    const refused = (reason: string) => {
      step.refused = true
      if (created) noteRefusedChecklistEntry(created)
      if (!step.undone) {
        noticesState.editorError = `Could not add "${plain}": ${reason}`
      }
    }
    void written.outcome.then((outcome) => {
      if (outcome !== 'refused') return
      if (written.key) claimRefusal(written.key)
      refused('the server refused it')
    })
    // The device could not keep the entry's document (storage failed).
    made?.created.catch((error: unknown) => refused(errorText(error)))
  } else if (linkedChecklistState.checklistSourceId) {
    await updateLinkedChecklistArray(
      placed(linkedChecklistState.linkedChecklistAnnotations),
    )
  } else {
    applySectionValues([
      [
        'checklist',
        placed(
          checklistItemsState.checklistRefs.map((item) => item.annotation),
        ),
      ],
    ])
  }
  if (created) draft.afterTargetId = created
  // FR-CHECK-039: a new entry is one step of the page history. The item
  // document is kept, so redo puts the same entry back. An entry the server
  // refused is gone for good: its step does nothing, and redo never names a
  // document that will not exist (FR-SYNC-038).
  const sectionId = draft.sectionId
  pushPageHistory({
    undo: async () => {
      step.undone = true
      if (step.refused) return
      await setChecklistList(
        sectionId,
        checklistListFor(sectionId).filter(
          (annotation) => annotation.$ref !== entry.$ref,
        ),
      )
    },
    redo: async () => {
      step.undone = false
      if (step.refused) return
      const list = checklistListFor(sectionId)
      if (list.some((annotation) => annotation.$ref === entry.$ref)) return
      await setChecklistList(sectionId, placed(list), {
        requires: created ? [created] : [],
      })
    },
  })
}

/** Queues an entry for creation and reports a failure with its text. */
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
  // A retired draft row can still blur while it is torn down.
  if (key !== undefined && key !== draft.key) return
  const label = isRichTextEmpty(html) ? '' : html
  const plain = richTextToPlainText(label)
  if (plain.trim() === '') {
    // A blur can fire while the draft row is being mounted or moved during a
    // render. Defer the clear so it does not mutate state in that phase.
    queueMicrotask(() => {
      if (checklistEntriesState.checklistDraft === draft)
        checklistEntriesState.checklistDraft = null
    })
    return
  }
  draft.creating = true
  await queueChecklistEntry(draft, label, draft.indent)
  if (checklistEntriesState.checklistDraft === draft)
    checklistEntriesState.checklistDraft = null
}
