export type SelectionWatcher = (selection: Selection | null) => void

export interface BlockSelectionState {
  selected: boolean

  inSelection: boolean
}

const selectionWatchers = new Set<SelectionWatcher>()
let hasActiveRangedSelection = false

function currentRangedSelection(): Selection | null {
  if (typeof document === 'undefined') return null
  const selection = document.getSelection()
  if (selection === null || selection.rangeCount === 0) return null
  if (
    selection.anchorNode === selection.focusNode &&
    selection.anchorOffset === selection.focusOffset
  ) {
    return null
  }
  return !selection.isCollapsed ? selection : null
}

function selectionChanged(): void {
  const ranged = currentRangedSelection()
  hasActiveRangedSelection = ranged !== null
  for (const watch of selectionWatchers) watch(ranged)
}

export function watchSelection(watch: SelectionWatcher): () => void {
  if (selectionWatchers.size === 0) {
    const selection =
      typeof document !== 'undefined' ? document.getSelection() : null
    hasActiveRangedSelection =
      selection !== null &&
      selection.rangeCount > 0 &&
      (selection.anchorNode !== selection.focusNode ||
        selection.anchorOffset !== selection.focusOffset)
    document.addEventListener('selectionchange', selectionChanged)
    document.addEventListener('planrs-bridge-selectionchange', selectionChanged)
  }
  selectionWatchers.add(watch)
  return () => {
    selectionWatchers.delete(watch)
    if (selectionWatchers.size === 0) {
      hasActiveRangedSelection = false
      document.removeEventListener('selectionchange', selectionChanged)
      document.removeEventListener(
        'planrs-bridge-selectionchange',
        selectionChanged,
      )
    }
  }
}

function rangeAround(node: Node): Range {
  const range = document.createRange()
  range.selectNode(node)
  return range
}

function encloses(outer: Range, inner: Range): boolean {
  try {
    return (
      outer.compareBoundaryPoints(Range.START_TO_START, inner) <= 0 &&
      outer.compareBoundaryPoints(Range.END_TO_END, inner) >= 0
    )
  } catch {
    return false
  }
}

export function blockSelectionState(
  element: HTMLElement | null,
  selection: Selection | null,
): BlockSelectionState {
  if (selection === null || !element?.parentNode) {
    return { selected: false, inSelection: false }
  }
  const own = rangeAround(element)
  const frame = element.closest('[data-section-widget-frame]') ?? element
  const block = frame.parentNode ? rangeAround(frame) : own
  let selected = false
  let inSelection = false
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index)
    if (!encloses(range, own)) continue
    selected = true
    if (selection.rangeCount > 1 || !encloses(block, range)) {
      inSelection = true
    }
  }
  return { selected, inSelection }
}

export function opaqueBlockSelection(
  node: HTMLElement,
  enabled = true,
): { update: (next: boolean) => void; destroy: () => void } {
  let active = enabled
  let stop: (() => void) | null = null

  const apply = (selection: Selection | null): void => {
    const covered = active && blockSelectionState(node, selection).selected
    if (covered) node.setAttribute('data-in-selection', '')
    else node.removeAttribute('data-in-selection')
  }

  const start = (): void => {
    if (stop) return
    stop = watchSelection(apply)
    if (hasActiveRangedSelection) {
      apply(currentRangedSelection())
    }
  }

  const halt = (): void => {
    stop?.()
    stop = null
    node.removeAttribute('data-in-selection')
  }

  if (active) start()

  return {
    update(next: boolean): void {
      active = next
      if (active) start()
      else halt()
    },
    destroy(): void {
      halt()
    },
  }
}
