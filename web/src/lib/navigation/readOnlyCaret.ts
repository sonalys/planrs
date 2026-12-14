import { leafPoint } from '@/lib/editor/caretColumn'
import { revealCaretInView, type ScrollDirection } from './caretScroll'
import type { ArrowAxis } from './pageSectionFocus'

const READ_ONLY_CARET_ATTRIBUTE = 'data-read-only-caret'

export const READ_ONLY_CARET_REFRESH_EVENT = 'planrs-refresh-read-only-caret'

const CARET_WIDTH = 2

interface Step {
  direction: 'backward' | 'forward'
  granularity: 'character' | 'line'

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

export function isReadOnlyField(element: Element | null | undefined): boolean {
  return (
    element instanceof HTMLElement &&
    element.matches('.rich-text-content') &&
    !element.isContentEditable &&
    element.closest('.view-block, .check-label-editor') !== null
  )
}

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
    placeReadOnlyCaret(field, step.direction === 'forward' ? 'start' : 'end')
    revealCaretInView(field, scrollDirection)
    return true
  }
  if (!selection.isCollapsed) {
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
    revealCaretInView(field, scrollDirection)
  }
  return true
}

function placeReadOnlyCaret(field: HTMLElement, side: 'start' | 'end'): void {
  const range = document.createRange()
  range.selectNodeContents(field)
  range.collapse(side === 'start')
  const point = leafPoint(range.startContainer, range.startOffset)
  const selection = window.getSelection()
  selection?.setBaseAndExtent(
    point.node,
    point.offset,
    point.node,
    point.offset,
  )
}

function caretBox(selection: Selection): DOMRect | null {
  const range = selection.getRangeAt(0)
  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
  if (rect.height > 0) return rect
  const node = selection.focusNode
  const element = node instanceof Element ? node : node?.parentElement
  const box = element?.getBoundingClientRect()
  return box && box.height > 0 ? box : null
}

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
  document.addEventListener('scroll', schedule, {
    capture: true,
    passive: true,
  })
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
