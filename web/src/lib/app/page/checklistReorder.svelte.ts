import { tick } from 'svelte'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { replayChecklistMove } from '@/lib/editor/checklistClipboard'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  checklistIndent,
  checklistSubtreeEnd,
  indentChecklistEntries,
  moveChecklistSubtree,
  normalizeChecklistIndents,
} from '@/lib/models/page/checklistIndent'
import type { DocumentId } from '@/lib/models/ids'
import type { ReferenceAnnotation } from '@/lib/models/types'
import {
  accessState,
  canWriteReference,
  checklistItemCanWrite,
} from '@/lib/app/core/access.svelte'
import {
  blockChecklistForSection,
  checklistListFor,
  setChecklistList,
} from './blockChecklists.svelte'
import { focusChecklistLabelEnd } from './checklistEntries.svelte'
import { showWarning } from '@/lib/app/core/notices.svelte'
import { pageHistoryState, pushPageHistory } from './pageHistory'
import { isReadOnlyView, type PageSectionKey } from './pageSections.svelte'

class ChecklistReorderState {
  checklistDragKey = $state<string | null>(null)
  checklistDragSection = $state<PageSectionKey | null>(null)
  checklistDrop = $state<{ index: number } | null>(null)
  // Indenting and reordering happen outside the label editor, so the next undo
  // (and then redo) in that editor must reach the page history instead of the
  // editor's own text history. Typing, or any other page action, clears it.
  pendingChecklistIndentHistory: 'undo' | 'redo' | null = null
}

export const checklistReorderState = new ChecklistReorderState()

// Rapid Tab / Shift+Tab keypresses can arrive before entryChecklistsState
// reflects the previous synchronous write; carry the written list forward
// while the reactive snapshot is unchanged so consecutive steps never drop.
const pendingChecklistBase = new Map<
  string,
  { source: ReferenceAnnotation[]; written: ReferenceAnnotation[] }
>()

/** Clear any pending rapid-indent snapshot for `sectionId`. */
function clearPendingChecklistBase(sectionId?: string): void {
  if (sectionId) pendingChecklistBase.delete(sectionId)
}

/**
 * Record one row reorder in the page history. Both orders are replayed
 * through the normal checklist write path so the list stays consistent with
 * what the reorder itself wrote.
 */
function recordChecklistReorder(
  before: ReferenceAnnotation[],
  after: ReferenceAnnotation[],
  moved: ReferenceAnnotation,
  sectionId: string,
): void {
  if (pageHistoryState.replayingPageHistory) return
  // The move carries the row's indented descendants with it, and a row that
  // is no entry among them (FR-CHECK-074), as the move itself did.
  const from = before.findIndex((entry) => entry.$ref === moved.$ref)
  const movedRefs = new Set<string>(
    from < 0
      ? [moved.$ref]
      : before.slice(from, checklistSubtreeEnd(before, from)).map((entry) => entry.$ref),
  )
  const apply = async (order: ReferenceAnnotation[]): Promise<void> => {
    clearPendingChecklistBase(sectionId)
    // FR-SECTION-053: replay only this move on the list as it is now, so
    // entries another writer changed meanwhile are left alone.
    const list = normalizeChecklistIndents(
      replayChecklistMove(checklistListFor(sectionId), order, movedRefs),
    )
    await setChecklistList(sectionId, list)
    await tick()
    focusChecklistLabelEnd(sectionId, moved.$ref as DocumentId)
  }
  pushPageHistory({
    undo: () => apply(before),
    redo: () => apply(after),
  })
  // Focus returns to the moved row's label, whose editor has its own history.
  checklistReorderState.pendingChecklistIndentHistory = 'undo'
}

/**
 * FR-CHECK-042: reorder the entries a checklist block shows, written to
 * the page that holds them or to the list document the block names.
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
  clearPendingChecklistBase(sectionId)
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
  }
}

export async function indentChecklistItem(
  item: ChecklistItemState,
  direction: -1 | 1,
  sectionId?: string,
): Promise<void> {
  if (isReadOnlyView(sectionId)) return
  if (!checklistItemCanWrite(item)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  const snapshot = checklistListFor(sectionId)
  const pending = sectionId ? pendingChecklistBase.get(sectionId) : undefined
  const current =
    pending && pending.source === snapshot ? pending.written : snapshot
  if (sectionId && pending && pending.source !== snapshot) {
    pendingChecklistBase.delete(sectionId)
  }
  const index =
    current[item.index]?.$ref === item.targetId
      ? item.index
      : current.findIndex((annotation) => annotation.$ref === item.targetId)
  const next = indentChecklistEntries(current, index, direction)
  if (!next) return
  if (sectionId) {
    pendingChecklistBase.set(sectionId, { source: snapshot, written: next })
  }
  if (!(await setChecklistList(sectionId, next))) {
    if (sectionId && pendingChecklistBase.get(sectionId)?.written === next) {
      pendingChecklistBase.delete(sectionId)
    }
    return
  }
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
      clearPendingChecklistBase(sectionId)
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
  if (!block || !canWriteReference(block.sourceId)) return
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

function isForeignChecklistRow(value: ReferenceAnnotation): boolean {
  return (value as { foreign?: true }).foreign === true
}

/**
 * FR-CHECK-018: move an entry together with its indented descendants by one
 * sibling step for Alt+ArrowUp / Alt+ArrowDown, matching drag-and-drop
 * subtree movement (`moveChecklistSubtree`).
 */
export function moveChecklistSubtreeByOffset(
  list: readonly ReferenceAnnotation[],
  index: number,
  offset: number,
): ReferenceAnnotation[] | null {
  if (offset === 0 || index < 0 || index >= list.length) return null
  const moved = list[index]
  if (!moved) return null
  const end = checklistSubtreeEnd(list, index)
  const base = checklistIndent(moved)
  const foreign = isForeignChecklistRow(moved)
  if (offset > 0) {
    if (end >= list.length) return null
    const after = list[end]
    if (!after) return null
    // Step past the following sibling's entire subtree so moving a parent down
    // does not split the next sibling away from its children.
    const insertIndex =
      !foreign &&
      !isForeignChecklistRow(after) &&
      checklistIndent(after) >= base
        ? checklistSubtreeEnd(list, end)
        : end + 1
    return moveChecklistSubtree(list, index, insertIndex)
  }
  if (index === 0) return null
  let insertIndex = index - 1
  let skippedDeeper = false
  while (insertIndex > 0) {
    const candidate = list[insertIndex]
    if (!candidate) break
    if (isForeignChecklistRow(candidate)) {
      if (!skippedDeeper) break
      insertIndex -= 1
      continue
    }
    if (!foreign && checklistIndent(candidate) > base) {
      skippedDeeper = true
      insertIndex -= 1
      continue
    }
    break
  }
  return moveChecklistSubtree(list, index, insertIndex)
}

export function checklistDropAt(index: number): { index: number } | null {
  if (!checklistReorderState.checklistDragKey) return null
  const sectionId = checklistReorderState.checklistDragSection
  if (!sectionId) return null
  const block = blockChecklistForSection(sectionId)
  if (!block) return null
  const item = block.items.find(
    (entry) => entry.key === checklistReorderState.checklistDragKey,
  )
  if (!item) return null
  const list = block.annotations
  const sourceIndex =
    list[item.index]?.$ref === item.targetId
      ? item.index
      : list.findIndex((entry) => entry.$ref === item.targetId)
  if (sourceIndex < 0) return null
  const end = checklistSubtreeEnd(list, sourceIndex)
  // FR-CHECK-018: reject no-op slots before/after the dragged subtree as well
  // as slots inside the dragged parent's own subtree.
  if (index >= sourceIndex && index <= end) return null
  return { index }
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
      moveChecklistSubtreeByOffset(list, index, offset),
    )
    return
  }
  if (!accessState.pageCanWrite) {
    showWarning('You have read-only access to this checklist.')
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
