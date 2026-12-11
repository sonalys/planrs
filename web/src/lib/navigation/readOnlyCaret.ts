import { leafPoint } from '@/lib/editor/caretColumn'
import { revealCaretInView, type ScrollDirection } from './caretScroll'
import type { ArrowAxis } from './pageSectionFocus'

/*
 * FR-SECTION-139, FR-SECTION-140, FR-CHECK-102: a view moves the caret as the
 * block it shows, only read-only. The browser draws no caret in text that
 * cannot be edited and moves none with the arrow keys there (it scrolls the
 * page instead), so a read-only field gets both from here: the arrow keys move
 * a collapsed selection with `Selection.modify`, as they move the caret in
 * editable text, and the field draws a caret bar where that selection is.
 */

/** Attribute on the read-only field that shows the caret. */
const READ_ONLY_CARET_ATTRIBUTE = 'data-read-only-caret'

/** Dispatched on the caret host root when a block moves without scrolling. */
export const READ_ONLY_CARET_REFRESH_EVENT = 'planrs-refresh-read-only-caret'

const CARET_WIDTH = 2

interface Step {
  direction: 'backward' | 'forward'
  granularity: 'character' | 'line'
  /** Where the caret goes when the move would take it out of the field. */
  leave: 'previous' | 'next'
  axis: ArrowAxis
}

const STEPS: Readonly<Record<string, Step>> = {
  ArrowLeft: {
    direction: 'backward',
    granularity: 'character',
    leave: 'previous',
    axis: 'character',
  },
  ArrowRight: {
    direction: 'forward',
    granularity: 'character',
    leave: 'next',
    axis: 'character',
  },
  ArrowUp: {
    direction: 'backward',
    granularity: 'line',
    leave: 'previous',
    axis: 'line',
  },
  ArrowDown: {
    direction: 'forward',
    granularity: 'line',
    leave: 'next',
    axis: 'line',
  },
}

/**
 * Whether `element` is a field of read-only text the caret moves through: a
 * checklist entry whose label cannot be edited (FR-CHECK-102), or the text a
 * view shows (FR-SECTION-139). A reader's page text is read-only too, and
 * holds no caret, as before.
 */
export function isReadOnlyField(
  element: Element | null | undefined,
): boolean {
  return (
    element instanceof HTMLElement &&
    element.matches('.rich-text-content') &&
    !element.isContentEditable &&
    element.closest('.view-block, .check-label-editor') !== null
  )
}

/**
 * Move the caret in the read-only field `field` for a plain arrow key, as the
 * browser moves it in editable text, or call `leave` when the move would take
 * it out of the field. Returns whether the key was taken.
 */
export function moveReadOnlyCaret(
  field: HTMLElement,
  event: KeyboardEvent,
  leave: (direction: 'previous' | 'next', axis: ArrowAxis) => void,
): boolean {
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
    return false
  }
  const step = STEPS[event.key]
  if (!step) return false
  event.preventDefault()
  const scrollDirection: ScrollDirection =
    step.axis === 'character' ? 0 : step.leave === 'previous' ? -1 : 1
  const selection = window.getSelection()
  const node = selection?.focusNode ?? null
  if (!selection || !node || !field.contains(node)) {
    // The field has focus without a caret (a press, or Tab): the key puts the
    // caret at the side it moves away from, as a first press into text does.
    placeReadOnlyCaret(field, step.direction === 'forward' ? 'start' : 'end')
    revealCaretInView(field, scrollDirection)
    return true
  }
  if (!selection.isCollapsed) {
    // As in editable text, an arrow ends a selection at the side it names.
    if (step.direction === 'backward') selection.collapseToStart()
    else selection.collapseToEnd()
    revealCaretInView(field, scrollDirection)
    return true
  }
  const offset = selection.focusOffset
  const before = leafPoint(node, offset)
  selection.modify('move', step.direction, step.granularity)
  const moved = selection.focusNode
  const after = moved ? leafPoint(moved, selection.focusOffset) : null
  const stayed =
    after !== null &&
    after.node === before.node &&
    after.offset === before.offset
  if (!moved || stayed || !field.contains(moved)) {
    selection.collapse(node, offset)
    leave(step.leave, step.axis)
  } else {
    // FR-SECTION-152: the browser does not auto-scroll Selection.modify inside
    // a non-editable view; reveal the landed caret synchronously.
    revealCaretInView(field, scrollDirection)
  }
  return true
}

/** Put a collapsed caret at the start or end of a read-only field. */
function placeReadOnlyCaret(
  field: HTMLElement,
  side: 'start' | 'end',
): void {
  const range = document.createRange()
  range.selectNodeContents(field)
  range.collapse(side === 'start')
  const point = leafPoint(range.startContainer, range.startOffset)
  const selection = window.getSelection()
  selection?.setBaseAndExtent(point.node, point.offset, point.node, point.offset)
}

/** The box of a collapsed caret at the selection, in viewport pixels. */
function caretBox(selection: Selection): DOMRect | null {
  const range = selection.getRangeAt(0)
  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
  if (rect.height > 0) return rect
  // A caret between elements has no box of its own: measure the character
  // after it, or the element it is in.
  const node = selection.focusNode
  const element = node instanceof Element ? node : node?.parentElement
  const box = element?.getBoundingClientRect()
  return box && box.height > 0 ? box : null
}

/**
 * Draw the caret of the focused read-only field under `root`. Returns the
 * function that stops it.
 */
export function installReadOnlyCaret(root: HTMLElement): () => void {
  let holder: HTMLElement | null = null
  let frame = 0

  const erase = (): void => {
    holder?.removeAttribute(READ_ONLY_CARET_ATTRIBUTE)
    holder?.style.removeProperty('--read-only-caret-x')
    holder?.style.removeProperty('--read-only-caret-y')
    holder?.style.removeProperty('--read-only-caret-height')
    holder = null
  }

  const draw = (): void => {
    frame = 0
    const field = document.activeElement
    const selection = window.getSelection()
    const node = selection?.focusNode ?? null
    if (
      !(field instanceof HTMLElement) ||
      !isReadOnlyField(field) ||
      !root.contains(field) ||
      !selection?.isCollapsed ||
      selection.rangeCount === 0 ||
      !node ||
      !field.contains(node)
    ) {
      erase()
      return
    }
    const box = caretBox(selection)
    if (!box) {
      erase()
      return
    }
    if (holder !== field) erase()
    holder = field
    field.setAttribute(READ_ONLY_CARET_ATTRIBUTE, '')
    field.style.setProperty(
      '--read-only-caret-x',
      `${box.left - CARET_WIDTH / 2}px`,
    )
    field.style.setProperty('--read-only-caret-y', `${box.top}px`)
    field.style.setProperty('--read-only-caret-height', `${box.height}px`)
  }

  const schedule = (): void => {
    if (frame) return
    frame = requestAnimationFrame(draw)
  }

  document.addEventListener('selectionchange', schedule)
  document.addEventListener('focusin', schedule)
  document.addEventListener('focusout', schedule)
  document.addEventListener('scroll', schedule, { capture: true, passive: true })
  root.addEventListener(READ_ONLY_CARET_REFRESH_EVENT, schedule)
  return () => {
    if (frame) cancelAnimationFrame(frame)
    document.removeEventListener('selectionchange', schedule)
    document.removeEventListener('focusin', schedule)
    document.removeEventListener('focusout', schedule)
    document.removeEventListener('scroll', schedule, { capture: true })
    root.removeEventListener(READ_ONLY_CARET_REFRESH_EVENT, schedule)
    erase()
  }
}
