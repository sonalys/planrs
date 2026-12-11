import { pageUndoTimeline } from '@/lib/editor/undoTimeline'
import { checklistReorderState } from './checklistReorder.svelte'

/** Page-level history for opaque block and checklist operations. */
export interface PageHistoryEntry {
  undo: () => Promise<void> | void
  redo: () => Promise<void> | void
}

let pageHistory: PageHistoryEntry[] = []

let pageRedoHistory: PageHistoryEntry[] = []

class PageHistoryState {
  replayingPageHistory = false
  // While set, history entries are gathered here instead of pushed, so a
  // multi-part operation can record them as one step.
  pageHistoryGroup: PageHistoryEntry[] | null = null
}

export const pageHistoryState = new PageHistoryState()

const pageHistoryOwner = {}

export function pushPageHistory(entry: PageHistoryEntry, own = false): void {
  if (pageHistoryState.replayingPageHistory) return
  // `own`: a step that is not part of the operation being gathered, even
  // when it is recorded while that operation is still under way.
  if (pageHistoryState.pageHistoryGroup && !own) {
    pageHistoryState.pageHistoryGroup.push(entry)
    return
  }
  pageHistory = [...pageHistory.slice(-99), entry]
  pageRedoHistory = []
  checklistReorderState.pendingChecklistIndentHistory = null
  // FR-SECTION-051: place this step among the text edits around it.
  pageUndoTimeline.record(pageHistoryOwner, stepPageHistory)
}

/**
 * A cut removes several entries synchronously. Batch those inverse
 * operations into one history step so a single Ctrl+Z restores the whole cut.
 */
let pendingHistoryBatch: PageHistoryEntry[] = []

let historyBatchScheduled = false

export function pushPageHistoryBatched(entry: PageHistoryEntry): void {
  if (pageHistoryState.replayingPageHistory) return
  if (pageHistoryState.pageHistoryGroup) {
    pageHistoryState.pageHistoryGroup.push(entry)
    return
  }
  pendingHistoryBatch = [...pendingHistoryBatch, entry]
  if (historyBatchScheduled) return
  historyBatchScheduled = true
  queueMicrotask(() => {
    historyBatchScheduled = false
    const entries = pendingHistoryBatch
    pendingHistoryBatch = []
    if (entries.length === 0) return
    if (entries.length === 1) {
      const only = entries[0]
      if (only) pushPageHistory(only)
      return
    }
    pushPageHistory({
      undo: async () => {
        for (const item of entries.toReversed()) await item.undo()
      },
      redo: async () => {
        for (const item of entries) await item.redo()
      },
    })
  })
}

export async function stepPageHistory(
  direction: 'undo' | 'redo',
): Promise<void> {
  const stack = direction === 'undo' ? pageHistory : pageRedoHistory
  const entry = stack.at(-1)
  if (!entry) return
  // A direct step (not one the timeline asked for) still moves in its order.
  pageUndoTimeline.moved(pageHistoryOwner, direction)
  pageHistoryState.replayingPageHistory = true
  try {
    if (direction === 'undo') {
      pageHistory = pageHistory.slice(0, -1)
      await entry.undo()
      pageRedoHistory = [...pageRedoHistory, entry]
    } else {
      pageRedoHistory = pageRedoHistory.slice(0, -1)
      await entry.redo()
      pageHistory = [...pageHistory, entry]
    }
  } finally {
    pageHistoryState.replayingPageHistory = false
  }
}

export function clearPageHistory(): void {
  pageHistory = []
  pageRedoHistory = []
  pendingHistoryBatch = []
  checklistReorderState.pendingChecklistIndentHistory = null
  pageUndoTimeline.clear()
}

export function handlePageHistoryShortcut(event: KeyboardEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false
  const key = event.key.toLowerCase()
  const undo = key === 'z' && !event.shiftKey
  const redo = (key === 'z' && event.shiftKey) || key === 'y'
  if (!undo && !redo) return false
  const target = event.target
  const editable =
    target instanceof Element
      ? target.closest(
          '.rich-text-content, textarea, input:not([type="checkbox"])',
        )
      : null
  // Checklist, table, and view blocks render inside the page editor's root.
  // A row or checkbox there is block chrome, not text the editor can undo.
  const blockChrome =
    editable?.matches('[data-flow-editor]') === true &&
    target instanceof Element &&
    target.closest('[data-section-widget-frame]') !== null
  if (editable && !blockChrome) return false
  const direction = undo ? 'undo' : 'redo'
  if (!pageUndoTimeline.can(direction)) return false
  event.preventDefault()
  event.stopPropagation()
  void pageUndoTimeline.step(direction)
  return true
}
