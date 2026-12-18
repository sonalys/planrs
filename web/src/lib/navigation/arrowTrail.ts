import { isBlockCaret } from '@/lib/editor/blockCaret'
import {
  currentGoalColumn,
  isInsideInlineCode,
  leafPoint,
  measuredCaretColumnX,
  selectedInlineAtom,
  setGoalColumn,
} from '@/lib/editor/caretColumn'
import { revealCaretInView, type ScrollDirection } from './caretScroll'
import { placeEditorCaret } from './focusNavigation'

export { leafPoint }

const OPPOSITE: Readonly<Record<string, string>> = {
  ArrowLeft: 'ArrowRight',
  ArrowRight: 'ArrowLeft',
  ArrowUp: 'ArrowDown',
  ArrowDown: 'ArrowUp',
}

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'])

const MAX_STEPS = 200

interface CaretSpot {
  element: Element

  caret: { node: Node; offset: number } | null

  inCode: boolean

  atom: HTMLElement | null

  field: number | null
}

interface Step {
  key: string
  from: CaretSpot

  to: CaretSpot | null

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
    return null
  }
}

function caretSpot(): CaretSpot | 'selection' | null {
  const element = document.activeElement
  if (!element || element === document.body) return null
  if (isTextField(element)) {
    const caret = fieldCaret(element)
    if (caret === 'selection') return 'selection'
    return { element, caret: null, inCode: false, atom: null, field: caret }
  }
  const selection = window.getSelection()
  const anchor = selection?.anchorNode ?? null
  const focus = selection?.focusNode ?? null
  const inside =
    anchor !== null &&
    focus !== null &&
    (element.contains(anchor) || element.contains(focus))
  if (!selection || !inside) {
    return { element, caret: null, inCode: false, atom: null, field: null }
  }
  if (!selection.isCollapsed) {
    const atom = selectedInlineAtom(selection)
    if (atom && element.contains(atom)) {
      return { element, caret: null, inCode: false, atom, field: null }
    }
    return 'selection'
  }
  if (!focus || !element.contains(focus)) {
    return { element, caret: null, inCode: false, atom: null, field: null }
  }
  const inCode = element.matches('[data-flow-editor], .rich-text-content')
    ? element.hasAttribute('data-inline-code-active')
    : isInsideInlineCode(focus, element)
  const leaf = leafPoint(focus, selection.focusOffset)
  const caret =
    !inCode && isInsideInlineCode(leaf.node, element)
      ? { node: focus, offset: selection.focusOffset }
      : leaf
  return {
    element,
    caret,
    inCode,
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

function sameCaretSpot(a: CaretSpot, b: CaretSpot): boolean {
  if (
    a.element !== b.element ||
    a.field !== b.field ||
    a.atom !== b.atom ||
    a.inCode !== b.inCode
  ) {
    return false
  }
  if (a.caret?.node === b.caret?.node && a.caret?.offset === b.caret?.offset) {
    return true
  }
  if (!a.caret || !b.caret) return false
  return equivalentCaretPoints(a.element, a.caret, b.caret)
}

function restoreCaretSpot(
  spot: CaretSpot,
  direction: ScrollDirection,
): boolean {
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
    if (!placeEditorCaret(caret.node, caret.offset, false, spot.inCode)) {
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
  revealCaretInView(element, direction)
  return true
}

export function installArrowTrail(root: HTMLElement): () => void {
  let steps: Step[] = []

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

  const scheduleReveal = (
    from: CaretSpot,
    direction: ScrollDirection,
  ): void => {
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
      clear()
      return
    }
    const here = caretSpot()
    if (here === null || here === 'selection') {
      clear()
      return
    }
    if (pending) pending.to = here
    pending = null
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
    if (!isVertical(event.key)) setGoalColumn(null)
    else if (
      !continues ||
      !last ||
      !isVertical(last.key) ||
      previousGoal === null
    ) {
      setGoalColumn(columnHere(here))
    }
    if (last && !continues) {
      const column = isVertical(event.key) ? columnHere(here) : null
      clear()
      setGoalColumn(column)
    } else if (last && last.key === opposite) {
      if (restoreCaretSpot(last.from, direction)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        steps.pop()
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
    scheduleReveal(here, direction)
  }

  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('pointerdown', clear, true)
  window.addEventListener('wheel', cancelReveal, {
    capture: true,
    passive: true,
  })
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
