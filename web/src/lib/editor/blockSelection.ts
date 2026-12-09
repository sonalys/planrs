/**
 * Shared single-listener selection watcher for opaque page blocks
 * (FR-SECTION-143, FR-IMAGE-024, FR-IMAGE-042, DR-0086).
 *
 * Every opaque block on the page observes document selection changes through
 * one shared listener pair (`selectionchange` + `planrs-bridge-selectionchange`)
 * rather than attaching per-block global listeners. A collapsed selection
 * (typing or placing a caret) selects no block.
 */

export type SelectionWatcher = (selection: Selection | null) => void

export interface BlockSelectionState {
  /** A non-collapsed selection range wholly encloses `element`. */
  selected: boolean
  /** A non-collapsed selection covers `element` together with other content. */
  inSelection: boolean
}

const selectionWatchers = new Set<SelectionWatcher>()

function currentRangedSelection(): Selection | null {
  if (typeof document === 'undefined') return null
  const selection = document.getSelection()
  return selection !== null && !selection.isCollapsed ? selection : null
}

function selectionChanged(): void {
  const ranged = currentRangedSelection()
  for (const watch of selectionWatchers) watch(ranged)
}

export function watchSelection(watch: SelectionWatcher): () => void {
  if (selectionWatchers.size === 0) {
    document.addEventListener('selectionchange', selectionChanged)
    document.addEventListener('planrs-bridge-selectionchange', selectionChanged)
  }
  selectionWatchers.add(watch)
  return () => {
    selectionWatchers.delete(watch)
    if (selectionWatchers.size === 0) {
      document.removeEventListener('selectionchange', selectionChanged)
      document.removeEventListener(
        'planrs-bridge-selectionchange',
        selectionChanged,
      )
    }
  }
}

/** A range around `node`, from just before it to just after it. */
function rangeAround(node: Node): Range {
  const range = document.createRange()
  range.selectNode(node)
  return range
}

/** Whether `outer` reaches from before `inner` starts to after it ends. */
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

/**
 * Determine whether `selection` wholly covers `element` (and whether it also
 * covers content outside `element`'s widget frame).
 *
 * Decided from DOM ranges, as copy and cut read them (FR-SECTION-057): the
 * browser's `containsNode` reflects painted selection, which the page editor's
 * select-all hides on non-editable opaque frames.
 */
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

/**
 * Svelte action that sets `data-in-selection` on an opaque `.page-block-content`
 * element whenever a non-collapsed page selection wholly covers it
 * (FR-SECTION-143, DR-0086).
 */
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
    apply(currentRangedSelection())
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
