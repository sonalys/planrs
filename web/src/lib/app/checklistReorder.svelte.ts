import { tick } from 'svelte'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { isSameInsertion, moveItemByOffset } from '@/lib/drag/reorder'
import { replayChecklistMove } from '@/lib/editor/checklistClipboard'
import type { ChecklistItemState } from '@/lib/models/checklist'
import {
  indentChecklistEntries,
  moveChecklistSubtree,
  normalizeChecklistIndents,
} from '@/lib/models/checklistIndent'
import type { DocumentId } from '@/lib/models/ids'
import { referenceKey } from '@/lib/models/references'
import type { ReferenceAnnotation } from '@/lib/models/types'
import {
  accessState,
  canWriteReference,
  checklistItemCanWrite,
  checklistSourceCanWrite,
} from './access.svelte'
import {
  blockChecklistForSection,
  blockChecklistItems,
  checklistListFor,
  setChecklistList,
} from './blockChecklists.svelte'
import { focusChecklistLabelEnd } from './checklistEntries.svelte'
import { checklistItemsState } from './checklistItems.svelte'
import {
  linkedChecklistState,
  updateLinkedChecklistArray,
} from './linkedChecklist.svelte'
import { showWarning } from './notices.svelte'
import { applySectionValues } from './pageDocument.svelte'
import { pageHistoryState, pushPageHistory } from './pageHistory'
import { isReadOnlyView, type PageSectionKey } from './pageSections.svelte'

class ChecklistReorderState {
  checklistDragKey = $state<string | null>(null)
  checklistDragSection = $state<PageSectionKey | null>(null)
  checklistDrop = $state<{ index: number } | null>(null)
  pendingChecklistReorderFocus = $state<{
    targetId: string
    key: string
  } | null>(null)
  // Indenting and reordering happen outside the label editor, so the next undo
  // (and then redo) in that editor must reach the page history instead of the
  // editor's own text history. Typing, or any other page action, clears it.
  pendingChecklistIndentHistory: 'undo' | 'redo' | null = null
}

export const checklistReorderState = new ChecklistReorderState()

export function restoreChecklistReorderFocus() {
  // Linked checklists update from another document's socket. Wait for the
  // moved row to reappear (its key includes the new index) before restoring
  // focus, otherwise the re-render would drop it.
  const pending = checklistReorderState.pendingChecklistReorderFocus
  if (!pending) return
  const ready = checklistItemsState.checklistItems.some(
    (item) => item.key === pending.key && item.targetId === pending.targetId,
  )
  if (!ready) return
  checklistReorderState.pendingChecklistReorderFocus = null
  void tick().then(() => {
    const row = document.querySelector<HTMLElement>(
      `[data-checklist-target="${CSS.escape(pending.targetId)}"]`,
    )
    if (row && !row.contains(document.activeElement)) row.focus()
  })
}

/**
 * Record one row reorder in the page history. Both orders are replayed
 * through the normal checklist write path so a linked source and a local
 * list stay consistent with what the reorder itself wrote.
 */
function recordChecklistReorder(
  before: ReferenceAnnotation[],
  after: ReferenceAnnotation[],
  moved: ReferenceAnnotation,
  sectionId?: string,
): void {
  if (pageHistoryState.replayingPageHistory) return
  const linked = linkedChecklistState.checklistSourceId !== null
  // The move carries the row's indented descendants with it.
  const movedRefs = new Set<string>([moved.$ref])
  const from = before.findIndex((entry) => entry.$ref === moved.$ref)
  const depth = before[from]?.indent ?? 0
  for (let index = from + 1; index < before.length; index += 1) {
    const entry = before[index]
    if (!entry || (entry.indent ?? 0) <= depth) break
    movedRefs.add(entry.$ref)
  }
  const apply = async (order: ReferenceAnnotation[]): Promise<void> => {
    // FR-SECTION-053: replay only this move on the list as it is now, so
    // entries another writer changed meanwhile are left alone.
    const list = normalizeChecklistIndents(
      replayChecklistMove(checklistListFor(sectionId), order, movedRefs),
    )
    await setChecklistList(sectionId, list)
    if (sectionId) {
      await tick()
      focusChecklistLabelEnd(sectionId, moved.$ref as DocumentId)
      return
    }
    // A row's key includes its index, so the moved row is rendered anew;
    // follow it with focus as the reorder itself does.
    const index = list.findIndex((annotation) => annotation.$ref === moved.$ref)
    if (index < 0) return
    checklistReorderState.pendingChecklistReorderFocus = {
      targetId: moved.$ref,
      key: linked
        ? `linked:${index}:${moved.$ref}`
        : referenceKey('checklist', index, moved),
    }
  }
  pushPageHistory({
    undo: () => apply(before),
    redo: () => apply(after),
  })
  // Focus returns to the moved row's label, whose editor has its own history.
  checklistReorderState.pendingChecklistIndentHistory = 'undo'
}

/**
 * FR-CHECK-042: reorder a checklist that lives in its own list document (a
 * pasted checklist). Same moves as the page's own list, written to that
 * document.
 */
async function reorderBlockChecklist(
  sectionId: string,
  sourceKey: string,
  move: (
    list: ReferenceAnnotation[],
    index: number,
  ) => ReferenceAnnotation[] | null,
): Promise<void> {
  const block = blockChecklistForSection(sectionId)
  if (!block || isReadOnlyView(sectionId)) return
  if (!canWriteReference(block.sourceId)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  const item = block.items.find((entry) => entry.key === sourceKey)
  if (!item) return
  const current = block.annotations
  const index =
    current[item.index]?.$ref === item.targetId
      ? item.index
      : current.findIndex((entry) => entry.$ref === item.targetId)
  const moved = current[index]
  const next = moved ? move(current, index) : null
  if (!next || !moved) return
  if (!(await setChecklistList(sectionId, next))) return
  recordChecklistReorder(current, next, moved, sectionId)
  await tick()
  focusChecklistLabelEnd(sectionId, item.targetId)
}

function reorderChecklist(
  sourceKey: string,
  insertIndex: number,
  sectionId?: string,
): void {
  if (isReadOnlyView(sectionId)) return
  if (sectionId && blockChecklistForSection(sectionId)) {
    void reorderBlockChecklist(sectionId, sourceKey, (list, index) =>
      moveChecklistSubtree(list, index, insertIndex),
    )
    return
  }
  if (!checklistSourceCanWrite()) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  if (linkedChecklistState.checklistSourceId) {
    const sourceIndex =
      linkedChecklistState.linkedChecklistAnnotations.findIndex(
        (annotation, index) =>
          `linked:${index}:${annotation.$ref}` === sourceKey,
      )
    const moved = linkedChecklistState.linkedChecklistAnnotations[sourceIndex]
    const items = moveChecklistSubtree(
      linkedChecklistState.linkedChecklistAnnotations,
      sourceIndex,
      insertIndex,
    )
    if (!items || moved === undefined) return
    void updateLinkedChecklistArray(items)
    recordChecklistReorder(
      linkedChecklistState.linkedChecklistAnnotations,
      items,
      moved,
    )
    const newIndex = items.findIndex(
      (annotation) => annotation.$ref === moved.$ref,
    )
    if (newIndex >= 0) {
      checklistReorderState.pendingChecklistReorderFocus = {
        targetId: moved.$ref,
        key: `linked:${newIndex}:${moved.$ref}`,
      }
    }
    return
  }
  const sourceIndex = checklistItemsState.checklistRefs.findIndex(
    (item) => item.key === sourceKey,
  )
  const moved = checklistItemsState.checklistRefs[sourceIndex]?.annotation
  const current = checklistItemsState.checklistRefs.map(
    (item) => item.annotation,
  )
  const items = moveChecklistSubtree(current, sourceIndex, insertIndex)
  if (!items || moved === undefined) return
  applySectionValues([['checklist', items]])
  recordChecklistReorder(current, items, moved)
  const newIndex = items.findIndex(
    (annotation) => annotation.$ref === moved.$ref,
  )
  if (newIndex >= 0) {
    checklistReorderState.pendingChecklistReorderFocus = {
      targetId: moved.$ref,
      key: referenceKey('checklist', newIndex, moved),
    }
  }
}

export async function indentChecklistItem(
  item: ChecklistItemState,
  direction: -1 | 1,
  sectionId?: string,
): Promise<void> {
  if (isReadOnlyView(sectionId)) return
  if (!checklistSourceCanWrite() || !checklistItemCanWrite(item)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  const current = checklistListFor(sectionId)
  const index =
    current[item.index]?.$ref === item.targetId
      ? item.index
      : current.findIndex((annotation) => annotation.$ref === item.targetId)
  const next = indentChecklistEntries(current, index, direction)
  if (!next) return
  if (!(await setChecklistList(sectionId, next))) return
  if (!pageHistoryState.replayingPageHistory) {
    // FR-SECTION-053: replay only the indents this step changed, on the
    // list as it is now, so another writer's entries are left alone.
    const indents = (
      from: ReferenceAnnotation[],
      to: ReferenceAnnotation[],
    ) => {
      const was = new Map(from.map((entry) => [entry.$ref, entry.indent ?? 0]))
      return new Map(
        to
          .filter((entry) => was.get(entry.$ref) !== (entry.indent ?? 0))
          .map((entry) => [entry.$ref, entry.indent ?? 0]),
      )
    }
    const applyIndents = async (changed: Map<string, number>) => {
      await setChecklistList(
        sectionId,
        normalizeChecklistIndents(
          checklistListFor(sectionId).map((entry) => {
            const indent = changed.get(entry.$ref)
            if (indent === undefined) return entry
            const { indent: _dropped, ...rest } = entry
            return indent > 0 ? { ...rest, indent } : rest
          }),
        ),
      )
    }
    const undoIndents = indents(next, current)
    const redoIndents = indents(current, next)
    pushPageHistory({
      undo: () => applyIndents(undoIndents),
      redo: () => applyIndents(redoIndents),
    })
    checklistReorderState.pendingChecklistIndentHistory = 'undo'
  }
}

export function beginChecklistDrag(
  event: DragEvent,
  key: string,
  sectionId: PageSectionKey,
): void {
  if (isReadOnlyView(sectionId)) return
  const block = blockChecklistForSection(sectionId)
  if (block ? !canWriteReference(block.sourceId) : !checklistSourceCanWrite()) {
    return
  }
  // Preview the entry row, not the grip that started the drag.
  if (event.currentTarget instanceof HTMLElement) {
    setDragPreview(event, event.currentTarget)
  }
  checklistReorderState.checklistDragKey = key
  checklistReorderState.checklistDragSection = sectionId
  checklistReorderState.checklistDrop = null
  beginInternalDrag(event.dataTransfer)
}

export function endChecklistDrag(): void {
  checklistReorderState.checklistDragKey = null
  checklistReorderState.checklistDragSection = null
  checklistReorderState.checklistDrop = null
  endInternalDrag()
}

export function checklistDropAt(index: number): { index: number } | null {
  if (!checklistReorderState.checklistDragKey) return null
  const items = checklistReorderState.checklistDragSection
    ? blockChecklistItems(checklistReorderState.checklistDragSection)
    : checklistItemsState.checklistItems
  const sourceIndex = items.findIndex(
    (item) => item.key === checklistReorderState.checklistDragKey,
  )
  return isSameInsertion(sourceIndex, index) ? null : { index }
}

export function dragOverChecklistSlot(
  event: DragEvent,
  sectionId: PageSectionKey,
  index: number,
): void {
  if (
    !checklistReorderState.checklistDragKey ||
    checklistReorderState.checklistDragSection !== sectionId
  )
    return
  event.preventDefault()
  event.stopPropagation()
  checklistReorderState.checklistDrop = checklistDropAt(index)
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

export function dropChecklistSlot(
  event: DragEvent,
  sectionId: PageSectionKey,
  index: number,
): void {
  if (
    !checklistReorderState.checklistDragKey ||
    checklistReorderState.checklistDragSection !== sectionId
  )
    return
  event.preventDefault()
  event.stopPropagation()
  const sourceKey = checklistReorderState.checklistDragKey
  endChecklistDrag()
  reorderChecklist(sourceKey, index, sectionId)
}

async function moveChecklistItem(
  key: string,
  offset: number,
  sectionId?: string,
): Promise<void> {
  if (isReadOnlyView(sectionId)) return
  if (
    accessState.pageCanWrite &&
    sectionId &&
    blockChecklistForSection(sectionId)
  ) {
    await reorderBlockChecklist(sectionId, key, (list, index) =>
      moveItemByOffset(list, index, offset),
    )
    return
  }
  if (!accessState.pageCanWrite || !checklistSourceCanWrite()) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  const targetId = checklistItemsState.checklistItems.find(
    (item) => item.key === key,
  )?.targetId
  if (targetId === undefined) return
  if (linkedChecklistState.checklistSourceId) {
    const index = linkedChecklistState.linkedChecklistAnnotations.findIndex(
      (_, itemIndex) => `linked:${itemIndex}:${targetId}` === key,
    )
    const moved = linkedChecklistState.linkedChecklistAnnotations[index]
    const items = moveItemByOffset(
      linkedChecklistState.linkedChecklistAnnotations,
      index,
      offset,
    )
    if (!items || moved === undefined) return
    const current = linkedChecklistState.linkedChecklistAnnotations
    await updateLinkedChecklistArray(items)
    recordChecklistReorder(current, items, moved)
    const newIndex = items.indexOf(moved)
    if (newIndex >= 0) {
      checklistReorderState.pendingChecklistReorderFocus = {
        targetId,
        key: `linked:${newIndex}:${targetId}`,
      }
    }
  } else {
    const index = checklistItemsState.checklistRefs.findIndex(
      (item) => item.key === key,
    )
    const moved = checklistItemsState.checklistRefs[index]?.annotation
    const current = checklistItemsState.checklistRefs.map(
      (item) => item.annotation,
    )
    const items = moveItemByOffset(current, index, offset)
    if (!items || moved === undefined) return
    applySectionValues([['checklist', items]])
    recordChecklistReorder(current, items, moved)
    const newIndex = items.indexOf(moved)
    if (newIndex >= 0) {
      checklistReorderState.pendingChecklistReorderFocus = {
        targetId,
        key: referenceKey('checklist', newIndex, moved),
      }
    }
  }
}

export function handleChecklistReorderKeydown(
  event: KeyboardEvent,
  key: string,
  sectionId?: string,
): void {
  if (!event.altKey) return
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
  event.preventDefault()
  void moveChecklistItem(key, event.key === 'ArrowUp' ? -1 : 1, sectionId)
}
