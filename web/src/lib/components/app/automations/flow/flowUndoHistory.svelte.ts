import type { FlowGraph } from '@/lib/models/automations/flowGraph'

const MAX_FLOW_HISTORY = 100
const DEFAULT_COALESCE_WINDOW_MS = 500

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

export interface FlowUndoCommitOptions {
  coalesceKey?: string
  coalesceWindowMs?: number
}

export interface FlowUndoHistoryOptions {
  getGraph: () => FlowGraph
  setGraph: (next: FlowGraph) => void
  canEdit: () => boolean
  onRestore?: (restored: FlowGraph) => void
  onAnnounce?: (message: string) => void
  now?: () => number
}

export interface FlowUndoHistory {
  readonly canUndo: boolean
  readonly canRedo: boolean
  commit(next: FlowGraph, commitOptions?: FlowUndoCommitOptions): boolean
  beginDrag(): void
  moveDuringDrag(next: FlowGraph): void
  endDrag(nodeId: string): void
  undo(): void
  redo(): void
}

export function createFlowUndoHistory(
  options: FlowUndoHistoryOptions,
): FlowUndoHistory {
  const getNow = options.now ?? Date.now
  let undoStack = $state.raw<FlowGraph[]>([])
  let redoStack = $state.raw<FlowGraph[]>([])
  let dragOriginGraph: FlowGraph | null = null
  let lastCoalesceKey: string | null = null
  let lastCoalesceAt = 0

  const canUndo = $derived(options.canEdit() && undoStack.length > 0)
  const canRedo = $derived(options.canEdit() && redoStack.length > 0)

  function clearCoalesce(): void {
    lastCoalesceKey = null
    lastCoalesceAt = 0
  }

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

  function commit(
    next: FlowGraph,
    commitOptions?: FlowUndoCommitOptions,
  ): boolean {
    const current = options.getGraph()
    if (next === current) return false
    dragOriginGraph = null
    const coalesceKey = commitOptions?.coalesceKey ?? null
    const windowMs =
      commitOptions?.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS
    const timestamp = coalesceKey ? getNow() : 0
    if (
      coalesceKey &&
      lastCoalesceKey === coalesceKey &&
      undoStack.length > 0 &&
      timestamp - lastCoalesceAt <= windowMs
    ) {
      redoStack = []
      lastCoalesceAt = timestamp
      options.setGraph(next)
      return true
    }
    pushUndoSnapshot(structuredClone($state.snapshot(current)))
    if (coalesceKey) {
      lastCoalesceKey = coalesceKey
      lastCoalesceAt = timestamp
    } else {
      clearCoalesce()
    }
    options.setGraph(next)
    return true
  }

  function beginDrag(): void {
    if (!options.canEdit()) return
    clearCoalesce()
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
    clearCoalesce()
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
    clearCoalesce()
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
    clearCoalesce()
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
