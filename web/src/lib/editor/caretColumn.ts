/**
 * Caret column preservation across editors.
 *
 * Arrow keys move between separate editing surfaces on a page (checklist
 * labels, single-line headings, text editors, and the shared flow editor).
 * Browsers keep the horizontal caret position when moving between lines inside
 * one editor, so crossing an editor boundary should behave the same way instead
 * of snapping to the start or end of the target text.
 */

/**
 * The column a run of ArrowUp and ArrowDown keeps, as the browser keeps one
 * inside an editor: set when the run starts, so a move through a field whose
 * text starts further in (a view, an entry after its checkbox) does not pull
 * the caret along (FR-SECTION-141). Null outside such a run.
 */
let goalColumn: number | null = null

/** Start (a number) or end (null) the column a vertical run keeps. */
export function setGoalColumn(x: number | null): void {
  goalColumn = x
}

/**
 * Viewport x the caret keeps when it crosses into another field: the column
 * of a run of ArrowUp and ArrowDown, or else where the caret is.
 */
export function caretColumnX(): number | null {
  return goalColumn ?? measuredCaretColumnX()
}

/** Viewport x of the caret in the currently focused element. */
export function measuredCaretColumnX(): number | null {
  const active = document.activeElement
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement
  ) {
    const index = active.selectionStart
    return index === null ? null : fieldCaretX(active, index)
  }
  return caretColumnXFromSelection()
}

function isSignificantChild(node: Node): boolean {
  if (node.nodeType === Node.ELEMENT_NODE) return true
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent?.length ?? 0) > 0
  }
  return false
}

/**
 * The same caret position at the deepest node: (an element, child i) becomes
 * the start of child i, down to a text node or an empty element. Code that
 * places a caret often names the element (`selectNodeContents`), and the
 * editor then moves the selection into its text, with nothing moving.
 */
export function leafPoint(
  node: Node,
  offset: number,
): { node: Node; offset: number } {
  let current = node
  let at = offset
  while (current.nodeType === Node.ELEMENT_NODE && current.hasChildNodes()) {
    const children = current.childNodes
    if (at < children.length) {
      let child: Node | null = children[at] ?? null
      while (child && !isSignificantChild(child)) {
        child = child.nextSibling
      }
      if (!child) break
      current = child
      at = 0
    } else {
      let child: Node | null = current.lastChild
      while (child && !isSignificantChild(child)) {
        child = child.previousSibling
      }
      if (!child) break
      current = child
      at =
        child.nodeType === Node.TEXT_NODE
          ? (child.textContent?.length ?? 0)
          : child.childNodes.length
    }
  }
  return { node: current, offset: at }
}

/** Viewport x of a collapsed DOM selection. */
function caretColumnXFromSelection(): number | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!range.collapsed) return null
  const rect = range.getBoundingClientRect()
  if (rect.height > 0 || rect.width > 0) return rect.left
  const first = range.getClientRects()[0]
  return first ? first.left : null
}

function mirrorFor(field: HTMLInputElement | HTMLTextAreaElement): HTMLElement {
  const style = getComputedStyle(field)
  const mirror = document.createElement('span')
  mirror.style.cssText =
    'position:fixed;left:-10000px;top:0;visibility:hidden;white-space:pre;'
  mirror.style.fontFamily = style.fontFamily
  mirror.style.fontSize = style.fontSize
  mirror.style.fontWeight = style.fontWeight
  mirror.style.fontStyle = style.fontStyle
  mirror.style.fontVariant = style.fontVariant
  mirror.style.letterSpacing = style.letterSpacing
  mirror.style.textTransform = style.textTransform
  mirror.style.textIndent = style.textIndent
  document.body.append(mirror)
  return mirror
}

function fieldTextLeft(field: HTMLInputElement | HTMLTextAreaElement): number {
  const rect = field.getBoundingClientRect()
  const style = getComputedStyle(field)
  const border = Number.parseFloat(style.borderLeftWidth) || 0
  const padding = Number.parseFloat(style.paddingLeft) || 0
  return rect.left + border + padding - field.scrollLeft
}

/**
 * Viewport x of a caret at `index` in a single-line text field. A mirror span
 * measures the text because inputs expose no caret rectangle API.
 */
export function fieldCaretX(
  field: HTMLInputElement | HTMLTextAreaElement,
  index: number,
): number | null {
  const mirror = mirrorFor(field)
  try {
    mirror.textContent = field.value.slice(0, index)
    return fieldTextLeft(field) + mirror.getBoundingClientRect().width
  } finally {
    mirror.remove()
  }
}

/** Offset whose caret is horizontally closest to `columnX` in a text field. */
export function fieldOffsetForColumn(
  field: HTMLInputElement | HTMLTextAreaElement,
  columnX: number,
): number {
  const mirror = mirrorFor(field)
  try {
    const left = fieldTextLeft(field)
    const value = field.value
    let best = 0
    let bestDistance = Number.POSITIVE_INFINITY
    for (let index = 0; index <= value.length; index += 1) {
      mirror.textContent = value.slice(0, index)
      const distance = Math.abs(
        left + mirror.getBoundingClientRect().width - columnX,
      )
      if (distance < bestDistance) {
        best = index
        bestDistance = distance
      }
    }
    return best
  } finally {
    mirror.remove()
  }
}

interface CaretCandidate {
  node: Text
  offset: number
  left: number
  top: number
  height: number
}

function caretCandidates(target: HTMLElement): CaretCandidate[] {
  const candidates: CaretCandidate[] = []
  const range = document.createRange()
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    for (let offset = 0; offset <= text.length; offset += 1) {
      range.setStart(text, offset)
      range.setEnd(text, offset)
      const rect = range.getBoundingClientRect()
      if (rect.height <= 0) continue
      candidates.push({
        node: text,
        offset,
        left: rect.left,
        top: rect.top,
        height: rect.height,
      })
    }
  }
  return candidates
}

export function caretRangeAtPoint(x: number, y: number): Range | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null
  }
  if (doc.caretRangeFromPoint) return doc.caretRangeFromPoint(x, y)
  const position = doc.caretPositionFromPoint?.(x, y)
  if (!position) return null
  const range = document.createRange()
  range.setStart(position.offsetNode, position.offset)
  range.collapse(true)
  return range
}

/**
 * Compute a collapsed Range at the horizontal position closest to `columnX` on
 * the first (`direction > 0`) or last visual line of a rich-text target without
 * mutating focus or selection (FR-SECTION-142). Returns null when the target
 * has no measurable text.
 */
export function contentEditableCaretRangeAtColumn(
  target: HTMLElement,
  columnX: number,
  direction: -1 | 1,
): Range | null {
  const rect = target.getBoundingClientRect()
  if (rect.height > 0) {
    const style = getComputedStyle(target)
    const measured = Number.parseFloat(style.lineHeight)
    const lineHeight = Number.isFinite(measured) && measured > 0 ? measured : 20
    const y =
      direction > 0 ? rect.top + lineHeight / 2 : rect.bottom - lineHeight / 2
    const point = caretRangeAtPoint(columnX, y)
    if (point && target.contains(point.startContainer)) {
      point.collapse(true)
      return point
    }
  }
  const candidates = caretCandidates(target)
  if (candidates.length === 0) return null
  const lineTop =
    direction > 0
      ? Math.min(...candidates.map((candidate) => candidate.top))
      : Math.max(...candidates.map((candidate) => candidate.top))
  const line = candidates.filter(
    (candidate) => Math.abs(candidate.top - lineTop) < candidate.height / 2,
  )
  const first = line[0]
  if (!first) return null
  let best = first
  for (const candidate of line) {
    if (Math.abs(candidate.left - columnX) < Math.abs(best.left - columnX)) {
      best = candidate
    }
  }
  const range = document.createRange()
  range.setStart(best.node, best.offset)
  range.collapse(true)
  return range
}
