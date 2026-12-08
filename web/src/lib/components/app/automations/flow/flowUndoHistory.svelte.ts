import type { FlowGraph } from '@/lib/models/automations/flowGraph'

const MAX_FLOW_HISTORY = 100

/**
 * Guard for global undo/redo shortcuts so native browser undo/redo inside text
 * inputs, editors, and modal dialogs is never intercepted (`FR-AUTO-256`).
 */
export function isEditableFocusTarget(target: EventTarget | null): boolean {
  if (
    typeof document !== 'undefined' &&
    document.querySelector('dialog[open]')
  ) {
    return true
  }
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="alertdialog"]',
    ),
  )
}

export interface FlowUndoHistoryOptions {
  getGraph: () => FlowGraph
  setGraph: (next: FlowGraph) => void
  canEdit: () => boolean
  onRestore?: (restored: FlowGraph) => void
  onAnnounce?: (message: string) => void
}

export interface FlowUndoHistory {
  readonly canUndo: boolean
  readonly canRedo: boolean
  commit(next: FlowGraph): boolean
  beginDrag(): void
  moveDuringDrag(next: FlowGraph): void
  endDrag(nodeId: string): void
  undo(): void
  redo(): void
}

/**
 * Svelte 5 runes undo/redo stack for `AutomationFlowEditor` (`FR-AUTO-256`).
 * Stores up to `MAX_FLOW_HISTORY` deep-cloned graph snapshots and coalesces
 * continuous node pointer drags into a single history step.
 */
export function createFlowUndoHistory(
  options: FlowUndoHistoryOptions,
): FlowUndoHistory {
  let undoStack = $state.raw<FlowGraph[]>([])
  let redoStack = $state.raw<FlowGraph[]>([])
  let dragOriginGraph: FlowGraph | null = null

  const canUndo = $derived(options.canEdit() && undoStack.length > 0)
  const canRedo = $derived(options.canEdit() && redoStack.length > 0)

  function pushUndoSnapshot(snapshot: FlowGraph): void {
    undoStack =
      undoStack.length >= MAX_FLOW_HISTORY
        ? [
            ...undoStack.slice(undoStack.length - MAX_FLOW_HISTORY + 1),
            snapshot,
          ]
        : [...undoStack, snapshot]
    redoStack = []
  }

  function commit(next: FlowGraph): boolean {
    const current = options.getGraph()
    if (next === current) return false
    dragOriginGraph = null
    pushUndoSnapshot(structuredClone($state.snapshot(current)))
    options.setGraph(next)
    return true
  }

  function beginDrag(): void {
    if (!options.canEdit()) return
    dragOriginGraph = structuredClone($state.snapshot(options.getGraph()))
  }

  function moveDuringDrag(next: FlowGraph): void {
    if (!options.canEdit()) return
    if (next === options.getGraph()) return
    if (dragOriginGraph !== null) {
      options.setGraph(next)
    } else {
      commit(next)
    }
  }

  function endDrag(nodeId: string): void {
    if (dragOriginGraph === null) return
    const origin = dragOriginGraph
    dragOriginGraph = null
    const prevNode = origin.nodes[nodeId]
    const currNode = options.getGraph().nodes[nodeId]
    if (
      prevNode &&
      currNode &&
      (prevNode.pos.x !== currNode.pos.x || prevNode.pos.y !== currNode.pos.y)
    ) {
      pushUndoSnapshot(origin)
    }
  }

  function undo(): void {
    if (!canUndo) return
    const prev = undoStack[undoStack.length - 1]
    if (!prev) return
    dragOriginGraph = null
    const current = structuredClone($state.snapshot(options.getGraph()))
    redoStack =
      redoStack.length >= MAX_FLOW_HISTORY
        ? [...redoStack.slice(redoStack.length - MAX_FLOW_HISTORY + 1), current]
        : [...redoStack, current]
    undoStack = undoStack.slice(0, -1)
    const restored = structuredClone(prev)
    options.setGraph(restored)
    options.onRestore?.(restored)
    options.onAnnounce?.('Undone')
  }

  function redo(): void {
    if (!canRedo) return
    const next = redoStack[redoStack.length - 1]
    if (!next) return
    dragOriginGraph = null
    const current = structuredClone($state.snapshot(options.getGraph()))
    undoStack =
      undoStack.length >= MAX_FLOW_HISTORY
        ? [...undoStack.slice(undoStack.length - MAX_FLOW_HISTORY + 1), current]
        : [...undoStack, current]
    redoStack = redoStack.slice(0, -1)
    const restored = structuredClone(next)
    options.setGraph(restored)
    options.onRestore?.(restored)
    options.onAnnounce?.('Redone')
  }

  return {
    get canUndo() {
      return canUndo
    },
    get canRedo() {
      return canRedo
    },
    commit,
    beginDrag,
    moveDuringDrag,
    endDrag,
    undo,
    redo,
  }
}
