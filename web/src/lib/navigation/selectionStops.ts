import { caretRangeAtPoint } from './caretColumn'

/**
 * Keyboard selection across editors.
 *
 * A page is one editor for its text plus one small editor per checklist
 * label. The browser extends a keyboard selection only inside the editor that
 * holds the caret, so Shift+Arrow stops at the edge of a label. These helpers
 * move a selection's focus over the page's "stops" instead: its text blocks
 * and checklist labels, in page order. Tables are not stops; their cells are
 * not text a selection can end in.
 */

export interface SelectionPoint {
  node: Node
  offset: number
}

type StepDirection = 'backward' | 'forward'

const STOP_SELECTOR = [
  ':scope > .flow-section :is(p, h1, h2, h3, h4, h5, h6, pre)',
  ':scope > [data-section-widget-frame] .check-row .rich-text-content',
].join(', ')

/** A reference or mention: one unit of text that a selection never splits. */
const ATOM_SELECTOR = '[data-doc-ref], [data-user-id]'

/** Chrome inside a stop that holds no selectable text of its own. */
const CHROME_SELECTOR =
  '[aria-hidden="true"], button, .rich-text-toolbar, .remote-selection-rects'

/** The places a keyboard selection can rest inside the page editor. */
export function selectionStops(pageEditor: HTMLElement): HTMLElement[] {
  return [...pageEditor.querySelectorAll<HTMLElement>(STOP_SELECTOR)]
}

function stopIndex(stops: readonly HTMLElement[], node: Node): number {
  return stops.findIndex((stop) => stop.contains(node))
}

function textNodes(stop: HTMLElement): Text[] {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(stop, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.parentElement?.closest(CHROME_SELECTOR)) continue
    nodes.push(node)
  }
  return nodes
}

function startOf(stop: HTMLElement): SelectionPoint {
  const first = textNodes(stop)[0]
  return first ? { node: first, offset: 0 } : { node: stop, offset: 0 }
}

function endOf(stop: HTMLElement): SelectionPoint {
  const last = textNodes(stop).at(-1)
  return last ? { node: last, offset: last.length } : { node: stop, offset: 0 }
}

/**
 * Bring a point that rests on page chrome (a row, a gap between blocks) to
 * the stop it belongs to: the label of its own checklist row, or else the
 * stop before it. Returns null when the page has no stop at all.
 */
export function resolveSelectionPoint(
  stops: readonly HTMLElement[],
  point: SelectionPoint,
): SelectionPoint | null {
  if (stopIndex(stops, point.node) >= 0) return point
  const side = (stop: HTMLElement): number => {
    const range = document.createRange()
    range.selectNodeContents(stop)
    try {
      return range.comparePoint(point.node, point.offset)
    } catch {
      return 1
    }
  }
  const element =
    point.node instanceof Element ? point.node : point.node.parentElement
  const row = element?.closest('.check-row')
  const label = row ? stops.find((stop) => row.contains(stop)) : undefined
  if (label) return side(label) < 0 ? startOf(label) : endOf(label)
  const after = stops.findIndex((stop) => side(stop) < 0)
  const before = after < 0 ? stops.at(-1) : stops[after - 1]
  if (before) return endOf(before)
  const next = stops[after]
  return next ? startOf(next) : null
}

/** Characters of the stop's text that lie before `point`. */
function offsetWithin(
  stop: HTMLElement,
  nodes: readonly Text[],
  point: SelectionPoint,
): number {
  const range = document.createRange()
  range.setStart(stop, 0)
  try {
    range.setEnd(point.node, point.offset)
  } catch {
    return 0
  }
  let total = 0
  for (const node of nodes) {
    if (node === point.node) return total + point.offset
    // A node the range ends before contributes nothing.
    if (range.comparePoint(node, 0) > 0) break
    total += node.length
  }
  return total
}

function pointAt(
  stop: HTMLElement,
  nodes: readonly Text[],
  offset: number,
): SelectionPoint {
  let passed = 0
  for (const node of nodes) {
    if (offset <= passed + node.length) {
      return { node, offset: offset - passed }
    }
    passed += node.length
  }
  return endOf(stop)
}

const graphemes =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

/**
 * Length of the character before or after `offset`, as a user sees it: an
 * emoji made of several code points is one character.
 */
function characterLength(
  text: string,
  offset: number,
  direction: StepDirection,
): number {
  const at = direction === 'backward' ? offset - 1 : offset
  const segment = graphemes?.segment(text).containing(at)
  if (segment) {
    return direction === 'backward'
      ? offset - segment.index
      : segment.index + segment.segment.length - offset
  }
  const lead = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
  const trail = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff
  if (direction === 'backward') {
    return offset >= 2 &&
      trail(text.charCodeAt(offset - 1)) &&
      lead(text.charCodeAt(offset - 2))
      ? 2
      : 1
  }
  return offset + 1 < text.length &&
    lead(text.charCodeAt(offset)) &&
    trail(text.charCodeAt(offset + 1))
    ? 2
    : 1
}

/** Move a point that fell inside a reference or mention to its far edge. */
function pastAtom(
  stop: HTMLElement,
  point: SelectionPoint,
  direction: StepDirection,
): SelectionPoint {
  const element =
    point.node instanceof Element ? point.node : point.node.parentElement
  let atom = element?.closest(ATOM_SELECTOR) ?? null
  // Take the outermost one inside the stop.
  for (
    let outer = atom?.parentElement?.closest(ATOM_SELECTOR);
    outer && stop.contains(outer);
    outer = outer.parentElement?.closest(ATOM_SELECTOR)
  ) {
    atom = outer
  }
  const parent = atom?.parentNode
  if (!atom || !parent || !stop.contains(atom)) return point
  const index = [...parent.childNodes].indexOf(atom)
  return { node: parent, offset: direction === 'backward' ? index : index + 1 }
}

/**
 * Move a selection focus by one character; a reference or mention counts as
 * one. At the edge of a stop it moves to the end of the stop before it or the
 * start of the stop after it; at either end of the page it stays where it is
 * and null is returned.
 */
export function stepSelectionPoint(
  stops: readonly HTMLElement[],
  point: SelectionPoint,
  direction: StepDirection,
): SelectionPoint | null {
  const index = stopIndex(stops, point.node)
  const stop = stops[index]
  if (!stop) return null
  const nodes = textNodes(stop)
  const text = nodes.map((node) => node.data).join('')
  const offset = offsetWithin(stop, nodes, point)
  if (direction === 'backward') {
    if (offset > 0) {
      // The character stepped over decides: `pointAt` names the node that
      // holds it, so a step into a reference lands inside the reference.
      const length = characterLength(text, offset, direction)
      const inside = pointAt(stop, nodes, offset - length + 1)
      const moved = pastAtom(stop, inside, direction)
      if (moved !== inside) return moved
      // The step ended right after a reference: `pointAt` names the earlier
      // node at a boundary, which is the reference's own text. Stay outside
      // it, or a copy or cut would take a reference that is not selected.
      return pastAtom(stop, pointAt(stop, nodes, offset - length), 'forward')
    }
    const previous = stops[index - 1]
    return previous ? endOf(previous) : null
  }
  if (offset < text.length) {
    const length = characterLength(text, offset, direction)
    const target = pointAt(stop, nodes, offset + length)
    return pastAtom(stop, target, direction)
  }
  const next = stops[index + 1]
  return next ? startOf(next) : null
}

function caretRect(point: SelectionPoint): DOMRect {
  const range = document.createRange()
  try {
    range.setStart(point.node, point.offset)
    range.collapse(true)
    const rect = range.getClientRects()[0]
    if (rect && rect.height > 0) return rect
  } catch {
    // Fall through to the element's own box.
  }
  const element =
    point.node instanceof Element ? point.node : point.node.parentElement
  const box = element?.getBoundingClientRect() ?? new DOMRect()
  return new DOMRect(box.left, box.top, 0, box.height)
}

/** Every box a caret at `point` may be drawn in, in reading order. */
function caretRects(point: SelectionPoint): DOMRect[] {
  const range = document.createRange()
  try {
    range.setStart(point.node, point.offset)
    range.collapse(true)
  } catch {
    return []
  }
  return [...range.getClientRects()].filter((rect) => rect.height > 0)
}

/** Two boxes are on one line when each spans the other's middle. */
function sameLine(a: DOMRect, b: DOMRect): boolean {
  const middleA = (a.top + a.bottom) / 2
  const middleB = (b.top + b.bottom) / 2
  return middleA > b.top && middleA < b.bottom && middleB > a.top && middleB < a.bottom
}

/** The block of text a point's line belongs to. */
const LINE_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, pre, .rich-text-content'

/**
 * The position before the spaces and tabs just before `point`, in the same
 * block of text and outside references and mentions; null when no space or
 * tab is there.
 */
function beforeSpaces(point: SelectionPoint): SelectionPoint | null {
  if (!(point.node instanceof Text)) return null
  const block = point.node.parentElement?.closest(LINE_BLOCK_SELECTOR)
  const nodes = block ? textNodes(block as HTMLElement) : [point.node]
  let index = nodes.indexOf(point.node)
  if (index < 0) return null
  let offset = point.offset
  let found: SelectionPoint | null = null
  for (;;) {
    const node = nodes[index]
    if (!node) break
    if (offset > 0) {
      const character = node.data.charAt(offset - 1)
      if (character !== ' ' && character !== '\t') break
      offset -= 1
      found = { node, offset }
      continue
    }
    const previous = nodes[index - 1]
    if (!previous || previous.parentElement?.closest(ATOM_SELECTOR)) break
    index -= 1
    offset = previous.length
  }
  return found
}

/**
 * FR-SECTION-116: the end of a line as a caret position drawn on that line
 * alone.
 *
 * A line that wraps after a space ends, in the document, where the next line
 * starts: after that space. A caret there may be drawn at the end of the one
 * line or at the start of the next, as the browser chooses, and Chromium
 * draws a caret a script places there at the start of the next line. Before
 * the spaces the line ends with is the same end of the line, drawn only
 * there. A point drawn on one line only, or with no space before it, is
 * returned as it is.
 */
export function lineEndOnItsLine(point: SelectionPoint): SelectionPoint {
  const [line, ...others] = caretRects(point)
  if (!line || others.every((rect) => sameLine(rect, line))) return point
  const before = beforeSpaces(point)
  if (!before) return point
  const drawn = caretRects(before)
  return drawn.length > 0 && drawn.every((rect) => sameLine(rect, line))
    ? before
    : point
}

function lineHeightOf(element: Element, fallback: number): number {
  const value = Number.parseFloat(getComputedStyle(element).lineHeight)
  return Number.isFinite(value) && value > 0 ? value : fallback || 20
}

/**
 * Move a selection focus by one line, keeping the horizontal position
 * `column` (the caret's own when omitted). Within a stop that wraps it moves
 * to the line above or below; from its first or last line it moves into the
 * neighboring stop. With no stop in that direction it moves to the start or
 * end of the current one, as a text field does.
 *
 * This reads layout, so it only works for rendered content.
 */
export function lineSelectionPoint(
  stops: readonly HTMLElement[],
  point: SelectionPoint,
  direction: StepDirection,
  column?: number,
): SelectionPoint | null {
  const index = stopIndex(stops, point.node)
  const stop = stops[index]
  if (!stop) return null
  const up = direction === 'backward'
  const caret = caretRect(point)
  const x = column ?? caret.left
  const lineHeight = lineHeightOf(stop, caret.height)
  const box = stop.getBoundingClientRect()
  const within = up
    ? caret.top - lineHeight / 2
    : caret.bottom + lineHeight / 2
  if (within > box.top && within < box.bottom) {
    const range = caretRangeAtPoint(
      Math.min(Math.max(x, box.left + 1), box.right - 1),
      within,
    )
    if (range && stop.contains(range.startContainer)) {
      const found = { node: range.startContainer, offset: range.startOffset }
      // A hit on the same line (a tall inline box) is not a line move.
      if (Math.abs(caretRect(found).top - caret.top) > 2) return found
    }
  }
  const neighbor = stops[index + (up ? -1 : 1)]
  if (!neighbor) return up ? startOf(stop) : endOf(stop)
  // The hit test below only answers for what is on screen.
  neighbor.scrollIntoView({ block: 'nearest' })
  const target = neighbor.getBoundingClientRect()
  const inset = Math.min(lineHeightOf(neighbor, lineHeight), target.height) / 2
  const range = caretRangeAtPoint(
    Math.min(Math.max(x, target.left + 1), target.right - 1),
    up ? target.bottom - inset : target.top + inset,
  )
  if (range && neighbor.contains(range.startContainer)) {
    return { node: range.startContainer, offset: range.startOffset }
  }
  return up ? endOf(neighbor) : startOf(neighbor)
}

/**
 * The caret in `stop` on the line at height `y`, nearest to `x`, found from
 * the layout of its text. Unlike a hit test it also answers for text that
 * something covers (a bar over the page) or that is scrolled out of view.
 * Null when the stop has no text, or runs right to left: the search below
 * reads left to right.
 */
function caretByLayout(
  stop: HTMLElement,
  x: number,
  y: number,
): SelectionPoint | null {
  const style = getComputedStyle(stop)
  if (style.direction === 'rtl') return null
  const nodes = textNodes(stop)
  // Every offset of every text node, in reading order. The end of one node
  // and the start of the next are two carets: a line break may lie between.
  const carets: SelectionPoint[] = []
  const firsts: number[] = []
  let count = 0
  for (const node of nodes) {
    firsts.push(count)
    count += node.length + 1
  }
  if (count === 0) return null
  const pointOf = (index: number): SelectionPoint => {
    const known = carets[index]
    if (known) return known
    let at = nodes.length - 1
    while (at > 0 && (firsts[at] ?? 0) > index) at -= 1
    const point = { node: nodes[at] ?? stop, offset: index - (firsts[at] ?? 0) }
    carets[index] = point
    return point
  }
  // A caret is as tall as its font, a line as tall as its line height: take
  // the line, so a pointer between two lines of text is still on one.
  const declared = Number.parseFloat(style.lineHeight)
  const lineOf = (index: number) => {
    const rect = caretRect(pointOf(index))
    const height =
      Number.isFinite(declared) && declared > rect.height
        ? declared
        : rect.height
    const middle = (rect.top + rect.bottom) / 2
    return {
      top: middle - height / 2,
      bottom: middle + height / 2,
      left: rect.left,
    }
  }
  // Text runs in reading order: a caret comes before the pointer when its
  // line is above it, or it is on the pointer's line and left of it.
  const before = (index: number): boolean => {
    const line = lineOf(index)
    if (line.bottom <= y) return true
    if (line.top > y) return false
    return line.left <= x
  }
  let low = 0
  let high = count - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (before(middle)) low = middle
    else high = middle - 1
  }
  // `low` is the last caret before the pointer; the one after it is nearer
  // when the pointer is past the middle of the character between them.
  const nearer = (left: number, right: number): boolean =>
    Math.abs(right - x) < Math.abs(left - x)
  if (low < count - 1) {
    const here = lineOf(low)
    const next = lineOf(low + 1)
    const sameLine = next.top < here.bottom && next.bottom > here.top
    const onLine = here.top <= y && here.bottom > y
    if (sameLine && onLine && nearer(here.left, next.left)) low += 1
  }
  let point = pointOf(low)
  // Not inside a character made of several code units, such as an emoji.
  if (point.node instanceof Text) {
    const text = point.node.data
    if (point.offset > 0 && point.offset < text.length) {
      const rest = characterLength(text, point.offset, 'forward')
      const end = point.offset + rest
      const whole = characterLength(text, end, 'backward')
      if (whole > rest) {
        const start = { node: point.node, offset: end - whole }
        const after = { node: point.node, offset: end }
        point = nearer(caretRect(start).left, caretRect(after).left)
          ? after
          : start
      }
    }
  }
  // A reference or mention is one unit: rest beside it, not inside.
  const side = pastAtom(stop, point, 'backward')
  if (side === point) return point
  const atom = side.node.childNodes[side.offset]
  const box = atom instanceof Element ? atom.getBoundingClientRect() : null
  return box && x > box.left + box.width / 2
    ? pastAtom(stop, point, 'forward')
    : side
}

/**
 * The selection point for a pointer that is beside, above, or below the text,
 * or over something that covers it: the caret on the line of the stop nearest
 * to the pointer's height, at the pointer's horizontal position clamped into
 * that line. A pointer left of the text gives the start of the line and one
 * right of it the end, so a drag in the page margin selects whole lines, as
 * it does in any text field.
 *
 * This reads layout, so it only works for rendered content.
 */
export function selectionPointNear(
  stops: readonly HTMLElement[],
  x: number,
  y: number,
): SelectionPoint | null {
  let nearest: HTMLElement | null = null
  let box: DOMRect | null = null
  let distance = Number.POSITIVE_INFINITY
  for (const stop of stops) {
    const rect = stop.getBoundingClientRect()
    if (rect.height <= 0) continue
    const gap =
      y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
    if (gap < distance) {
      nearest = stop
      box = rect
      distance = gap
    }
    // Stops are in page order, so nothing further down can be nearer.
    if (rect.top > y) break
  }
  if (!nearest || !box) return null
  const column = Math.min(Math.max(x, box.left + 1), box.right - 1)
  const height = Math.min(Math.max(y, box.top + 1), box.bottom - 1)
  const range = caretRangeAtPoint(column, height)
  if (range && nearest.contains(range.startContainer)) {
    return { node: range.startContainer, offset: range.startOffset }
  }
  // Off screen, or the hit test answered with what covers the text: the
  // same caret, from where the text is laid out.
  const laidOut = caretByLayout(nearest, column, height)
  if (laidOut) return laidOut
  const before = y < box.top || (y <= box.bottom && x <= box.left)
  return before ? startOf(nearest) : endOf(nearest)
}
