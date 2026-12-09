import { isBlockCaret } from '@/lib/editor/blockCaret'
import {
  leafPoint,
  measuredCaretColumnX,
  setGoalColumn,
} from '@/lib/editor/caretColumn'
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
  /** The caret in a text field, when the element is one. */
  field: number | null
}

interface Step {
  key: string
  from: CaretSpot
  /** Where the move left the caret; null until its key is released. */
  to: CaretSpot | null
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
    return { element, caret: null, field: caret }
  }
  const selection = window.getSelection()
  const anchor = selection?.anchorNode ?? null
  const focus = selection?.focusNode ?? null
  const inside =
    anchor !== null &&
    focus !== null &&
    (element.contains(anchor) || element.contains(focus))
  if (!selection || !inside) return { element, caret: null, field: null }
  if (!selection.isCollapsed) return 'selection'
  if (!focus || !element.contains(focus)) {
    return { element, caret: null, field: null }
  }
  return { element, caret: leafPoint(focus, selection.focusOffset), field: null }
}

/** Whether two spots are the same place. */
function sameCaretSpot(a: CaretSpot, b: CaretSpot): boolean {
  return (
    a.element === b.element &&
    a.field === b.field &&
    a.caret?.node === b.caret?.node &&
    a.caret?.offset === b.caret?.offset
  )
}

/**
 * Put the caret back at `spot`; false when it is no longer on the page.
 *
 * FR-SECTION-142: for a rich-text editor, hand the caret directly to the
 * editor before focusing so `focus()` never momentarily places the caret at
 * position 0 or schedules ProseMirror's stale-selection sync.
 */
function restoreCaretSpot(spot: CaretSpot): boolean {
  const { element, caret, field } = spot
  if (!(element instanceof HTMLElement) || !element.isConnected) return false
  if (caret && !caret.node.isConnected) return false
  if (field !== null && isTextField(element)) {
    element.focus({ preventScroll: true })
    element.setSelectionRange(field, field)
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
  const shown =
    caret?.node instanceof Element ? caret.node : caret?.node.parentElement
  ;(shown ?? element).scrollIntoView({ block: 'nearest', inline: 'nearest' })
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
  const clear = (): void => {
    steps = []
    pending = null
    setGoalColumn(null)
  }

  const isVertical = (key: string): boolean =>
    key === 'ArrowUp' || key === 'ArrowDown'

  /** The column a vertical run starting here keeps; null without a caret. */
  const columnHere = (spot: CaretSpot): number | null => {
    const inside =
      spot.field !== null ||
      (spot.caret !== null &&
        !isBlockCaret(spot.element) &&
        spot.element.contains(spot.caret.node))
    return inside ? measuredCaretColumnX() : null
  }

  const onKeyUp = (event: KeyboardEvent): void => {
    if (!pending || event.key !== pending.key) return
    const here = caretSpot()
    pending.to = here === null || here === 'selection' ? null : here
    pending = null
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (MODIFIERS.has(event.key)) return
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
          '[role="dialog"], [role="menu"], [role="listbox"], [data-canvas-entered]',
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
    // A run of ArrowUp and ArrowDown keeps the column it started at.
    if (!isVertical(event.key)) setGoalColumn(null)
    else if (!continues || !last || !isVertical(last.key)) {
      setGoalColumn(columnHere(here))
    }
    if (last && !continues) {
      // Something other than the arrow keys moved the caret since (code
      // that focused another field, a change to the page): start over.
      const column = isVertical(event.key) ? columnHere(here) : null
      clear()
      setGoalColumn(column)
    } else if (last && last.key === opposite) {
      if (restoreCaretSpot(last.from)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        steps.pop()
        return
      }
      clear()
    }
    const step: Step = { key: event.key, from: here, to: null }
    steps.push(step)
    pending = step
    if (steps.length > MAX_STEPS) steps.shift()
  }

  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('pointerdown', clear, true)
  window.addEventListener('beforeinput', clear, true)
  window.addEventListener('compositionstart', clear, true)
  return () => {
    clear()
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('pointerdown', clear, true)
    window.removeEventListener('beforeinput', clear, true)
    window.removeEventListener('compositionstart', clear, true)
  }
}
