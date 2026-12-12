import { isBlockCaret } from '@/lib/editor/blockCaret'
import {
  currentGoalColumn,
  leafPoint,
  measuredCaretColumnX,
  selectedInlineAtom,
  setGoalColumn,
} from '@/lib/editor/caretColumn'
import { revealCaretInView, type ScrollDirection } from './caretScroll'
import { placeEditorCaret } from './focusNavigation'

export { leafPoint }

/*
 * FR-SECTION-134, DR-0085: an arrow key and its opposite bring the caret back.
 *
 * The caret on a page moves through text, through the fields of blocks, onto
 * the positions before and after a block, and across the page title and
 * expanded properties table, each with its own key handler. Their single steps
 * cannot all be exact inverses (the carets beside a block span all of its
 * lines, and property rows have no caret column), so the page keeps a trail of
 * arrow moves instead: each plain arrow key records where the caret was before
 * the key, and the opposite key, pressed while the caret is still where that
 * move left it, puts it back there and goes no further.
 */

const OPPOSITE: Readonly<Record<string, string>> = {
  ArrowLeft: 'ArrowRight',
  ArrowRight: 'ArrowLeft',
  ArrowUp: 'ArrowDown',
  ArrowDown: 'ArrowUp',
}

/** Keys that only modify another key; pressing one alone changes nothing. */
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'])

/** The trail forgets its oldest steps past this many. */
const MAX_STEPS = 200

/** Where the caret is: the focused element and its caret inside it. */
interface CaretSpot {
  element: Element
  /** The caret in the element's text, when the selection is inside it. */
  caret: { node: Node; offset: number } | null
  /** Selected inline atom (mention/reference NodeSelection), when active. */
  atom: HTMLElement | null
  /** The caret in a text field, when the element is one. */
  field: number | null
}

interface Step {
  key: string
  from: CaretSpot
  /** Where the move left the caret; null until its key is released. */
  to: CaretSpot | null
  /** Vertical goal column active before this step, restored if retraced. */
  goalColumn: number | null
}

function isTextField(
  element: Element,
): element is HTMLInputElement | HTMLTextAreaElement {
  return (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLInputElement
  )
}

function fieldCaret(
  element: HTMLInputElement | HTMLTextAreaElement,
): number | 'selection' | null {
  try {
    const { selectionStart, selectionEnd } = element
    if (selectionStart === null || selectionEnd === null) return null
    return selectionStart === selectionEnd ? selectionStart : 'selection'
  } catch {
    // Inputs such as checkboxes have no text selection.
    return null
  }
}

/**
 * Where the caret is now, or 'selection' when a selection is extended there:
 * an arrow key collapses a selection (FR-CHECK-052), and its opposite must
 * not bring the selection back. Null when nothing on the page has focus.
 */
function caretSpot(): CaretSpot | 'selection' | null {
  const element = document.activeElement
  if (!element || element === document.body) return null
  if (isTextField(element)) {
    const caret = fieldCaret(element)
    if (caret === 'selection') return 'selection'
    return { element, caret: null, atom: null, field: caret }
  }
  const selection = window.getSelection()
  const anchor = selection?.anchorNode ?? null
  const focus = selection?.focusNode ?? null
  const inside =
    anchor !== null &&
    focus !== null &&
    (element.contains(anchor) || element.contains(focus))
  if (!selection || !inside) {
    return { element, caret: null, atom: null, field: null }
  }
  if (!selection.isCollapsed) {
    // FR-SECTION-146: a single selected inline atom (mention or reference
    // NodeSelection) is a caret stop, not an extended user text selection.
    const atom = selectedInlineAtom(selection)
    if (atom && element.contains(atom)) {
      return { element, caret: null, atom, field: null }
    }
    return 'selection'
  }
  if (!focus || !element.contains(focus)) {
    return { element, caret: null, atom: null, field: null }
  }
  return {
    element,
    caret: leafPoint(focus, selection.focusOffset),
    atom: null,
    field: null,
  }
}

const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, pre, blockquote'

function owningBlock(node: Node, scope: Element): Element {
  const element = node instanceof Element ? node : node.parentElement
  const block = element?.closest(BLOCK_SELECTOR)
  return block && scope.contains(block) ? block : scope
}

/**
 * Whether two DOM caret points inside `scope` represent the same visual caret
 * position (for example across an inline mark boundary such as `<code>` or
 * `<strong>` with zero text, breaks, or atoms between them; FR-SECTION-146).
 */
function equivalentCaretPoints(
  scope: Element,
  a: { node: Node; offset: number },
  b: { node: Node; offset: number },
): boolean {
  if (
    !a.node.isConnected ||
    !b.node.isConnected ||
    !scope.contains(a.node) ||
    !scope.contains(b.node)
  ) {
    return false
  }
  if (owningBlock(a.node, scope) !== owningBlock(b.node, scope)) return false
  try {
    const first = document.createRange()
    first.setStart(a.node, a.offset)
    first.collapse(true)
    const second = document.createRange()
    second.setStart(b.node, b.offset)
    second.collapse(true)
    const order = first.compareBoundaryPoints(Range.START_TO_START, second)
    if (order === 0) return true
    const between = document.createRange()
    if (order < 0) {
      between.setStart(a.node, a.offset)
      between.setEnd(b.node, b.offset)
    } else {
      between.setStart(b.node, b.offset)
      between.setEnd(a.node, a.offset)
    }
    if (between.toString().length > 0) return false
    const fragment = between.cloneContents()
    return (
      fragment.querySelector(
        'br, img, hr, [data-doc-ref], [data-user-id], [contenteditable="false"]',
      ) === null
    )
  } catch {
    return false
  }
}

/** Whether two spots are the same place. */
function sameCaretSpot(a: CaretSpot, b: CaretSpot): boolean {
  if (a.element !== b.element || a.field !== b.field || a.atom !== b.atom) {
    return false
  }
  if (a.caret?.node === b.caret?.node && a.caret?.offset === b.caret?.offset) {
    return true
  }
  if (!a.caret || !b.caret) return false
  return equivalentCaretPoints(a.element, a.caret, b.caret)
}

/**
 * Put the caret back at `spot`; false when it is no longer on the page.
 *
 * FR-SECTION-142: for a rich-text editor, hand the caret directly to the
 * editor before focusing so `focus()` never momentarily places the caret at
 * position 0 or schedules ProseMirror's stale-selection sync.
 */
function restoreCaretSpot(spot: CaretSpot, direction: ScrollDirection): boolean {
  const { element, caret, atom, field } = spot
  if (!(element instanceof HTMLElement) || !element.isConnected) return false
  if (atom && !atom.isConnected) return false
  if (caret && !caret.node.isConnected) return false
  if (field !== null && isTextField(element)) {
    element.focus({ preventScroll: true })
    element.setSelectionRange(field, field)
  } else if (atom && !isBlockCaret(element)) {
    if (!placeEditorCaret(atom, 0, true)) {
      const selection = window.getSelection()
      if (!selection) return false
      const range = document.createRange()
      range.selectNode(atom)
      selection.removeAllRanges()
      selection.addRange(range)
      element.focus({ preventScroll: true })
    }
  } else if (caret && !isBlockCaret(element)) {
    if (!placeEditorCaret(caret.node, caret.offset)) {
      const selection = window.getSelection()
      if (!selection) return false
      selection.setBaseAndExtent(
        caret.node,
        caret.offset,
        caret.node,
        caret.offset,
      )
      element.focus({ preventScroll: true })
      if (
        selection.focusNode !== caret.node ||
        selection.focusOffset !== caret.offset ||
        !selection.isCollapsed
      ) {
        selection.setBaseAndExtent(
          caret.node,
          caret.offset,
          caret.node,
          caret.offset,
        )
      }
    }
  } else {
    element.focus({ preventScroll: true })
  }
  // FR-SECTION-152: reveal the exact restored caret rect (never the whole
  // enclosing paragraph, which can scroll downward on ArrowUp when a tall
  // paragraph extends below the viewport) below any overlaying top bar.
  revealCaretInView(element, direction)
  return true
}

/**
 * Keep the trail of arrow moves for the page content under `root`. Returns
 * the function that stops it.
 */
export function installArrowTrail(root: HTMLElement): () => void {
  let steps: Step[] = []
  /** The last move, until its landing is known. */
  let pending: Step | null = null
  let pendingReveal: {
    from: CaretSpot
    direction: ScrollDirection
    frame: number
  } | null = null

  const cancelReveal = (): void => {
    if (!pendingReveal) return
    if (pendingReveal.frame && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingReveal.frame)
    }
    pendingReveal = null
  }

  const flushReveal = (): void => {
    if (!pendingReveal) return
    const { from, direction } = pendingReveal
    cancelReveal()
    const here = caretSpot()
    if (here === null || here === 'selection' || sameCaretSpot(from, here)) {
      return
    }
    if (here.element instanceof HTMLElement && root.contains(here.element)) {
      revealCaretInView(here.element, direction)
    }
  }

  const scheduleReveal = (from: CaretSpot, direction: ScrollDirection): void => {
    cancelReveal()
    const frame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(flushReveal)
        : 0
    pendingReveal = { from, direction, frame }
  }

  const clear = (): void => {
    cancelReveal()
    steps = []
    pending = null
    setGoalColumn(null)
  }

  const isVertical = (key: string): boolean =>
    key === 'ArrowUp' || key === 'ArrowDown'

  const keyDirection = (key: string): ScrollDirection =>
    key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0

  /** The column a vertical run starting here keeps; null without a caret. */
  const columnHere = (spot: CaretSpot): number | null => {
    const inside =
      spot.field !== null ||
      (spot.atom !== null &&
        !isBlockCaret(spot.element) &&
        spot.element.contains(spot.atom)) ||
      (spot.caret !== null &&
        !isBlockCaret(spot.element) &&
        spot.element.contains(spot.caret.node))
    return inside ? measuredCaretColumnX() : null
  }

  const onKeyUp = (event: KeyboardEvent): void => {
    if (!pending || event.key !== pending.key) return
    flushReveal()
    const here = caretSpot()
    pending.to = here === null || here === 'selection' ? null : here
    pending = null
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (MODIFIERS.has(event.key)) return
    flushReveal()
    const opposite = OPPOSITE[event.key]
    const plain =
      opposite !== undefined &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.isComposing
    const target = event.target
    if (
      !plain ||
      !(target instanceof Node) ||
      !root.contains(target) ||
      (target instanceof Element &&
        target.closest(
          '[role="dialog"], [role="menu"], [role="listbox"], [data-canvas-entered], [data-map-entered]',
        ) !== null)
    ) {
      // Any other key (typing, Home, Enter, Shift+arrow), a key outside the
      // page, navigation inside a dialog/menu, or arrow movement captured by
      // an entered canvas (FR-SECTION-144) moves focus some other way; the
      // trail no longer describes it.
      clear()
      return
    }
    const here = caretSpot()
    if (here === null || here === 'selection') {
      clear()
      return
    }
    // A held key repeats without a release between: each repeat starts where
    // the one before left the caret.
    if (pending) pending.to = here
    pending = null
    // A move that left the caret where it was (an open picker, the edge of
    // the page, a canvas nudge) has no way back to retrace.
    while (steps.length > 0) {
      const last = steps[steps.length - 1]
      if (!last?.to || !sameCaretSpot(last.from, last.to)) break
      steps.pop()
    }
    const last = steps[steps.length - 1]
    const continues =
      last !== undefined && last.to !== null && sameCaretSpot(last.to, here)
    const previousGoal = currentGoalColumn()
    const direction = keyDirection(event.key)
    // A run of ArrowUp and ArrowDown keeps the column it started at.
    if (!isVertical(event.key)) setGoalColumn(null)
    else if (!continues || !last || !isVertical(last.key) || previousGoal === null) {
      setGoalColumn(columnHere(here))
    }
    if (last && !continues) {
      // Something other than the arrow keys moved the caret since (code
      // that focused another field, a change to the page): start over.
      const column = isVertical(event.key) ? columnHere(here) : null
      clear()
      setGoalColumn(column)
    } else if (last && last.key === opposite) {
      if (restoreCaretSpot(last.from, direction)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        steps.pop()
        // FR-SECTION-146: undoing a horizontal detour restores any vertical
        // run's goal column that was active before the detour.
        setGoalColumn(last.goalColumn)
        return
      }
      clear()
    }
    const step: Step = {
      key: event.key,
      from: here,
      to: null,
      goalColumn: previousGoal,
    }
    steps.push(step)
    pending = step
    if (steps.length > MAX_STEPS) steps.shift()
    // FR-SECTION-152: ensure native browser caret movement (such as line-to-line
    // ArrowUp inside a multi-line contenteditable paragraph) stays clear of the
    // overlaying top bar before the next paint.
    scheduleReveal(here, direction)
  }

  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('pointerdown', clear, true)
  window.addEventListener('wheel', cancelReveal, { capture: true, passive: true })
  window.addEventListener('beforeinput', clear, true)
  window.addEventListener('compositionstart', clear, true)
  document.addEventListener('selectionchange', flushReveal)
  return () => {
    clear()
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('pointerdown', clear, true)
    window.removeEventListener('wheel', cancelReveal, true)
    window.removeEventListener('beforeinput', clear, true)
    window.removeEventListener('compositionstart', clear, true)
    document.removeEventListener('selectionchange', flushReveal)
  }
}
