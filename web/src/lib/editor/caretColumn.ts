let goalColumn: number | null = null

export function setGoalColumn(x: number | null): void {
  goalColumn = x
}

export function currentGoalColumn(): number | null {
  return goalColumn
}

export function caretColumnX(): number | null {
  return goalColumn ?? measuredCaretColumnX()
}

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

function isInlineAtomElement(node: Node): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false
  if (node.matches('.rich-text-content')) return false
  if (node.hasAttribute('data-section-widget-frame')) return false
  if (node.matches('[data-doc-ref], [data-user-id]')) return true
  return (
    node.getAttribute('contenteditable') === 'false' &&
    node.closest('.rich-text-content') !== null
  )
}

export function selectedInlineAtom(
  selection: Selection | null,
): HTMLElement | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null
  }
  const range = selection.getRangeAt(0)
  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === Node.ELEMENT_NODE &&
    range.endOffset === range.startOffset + 1
  ) {
    const child = range.startContainer.childNodes[range.startOffset]
    if (child && isInlineAtomElement(child)) return child
  }
  const common =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement
  const selected = common?.closest<HTMLElement>('.ProseMirror-selectednode')
  if (selected && isInlineAtomElement(selected)) {
    const atomRange = document.createRange()
    atomRange.selectNode(selected)
    if (
      range.compareBoundaryPoints(Range.START_TO_START, atomRange) >= 0 &&
      range.compareBoundaryPoints(Range.END_TO_END, atomRange) <= 0
    ) {
      return selected
    }
  }
  return null
}

export function isInsideInlineCode(node: Node, scope: Element): boolean {
  const element = node instanceof Element ? node : node.parentElement
  const code = element?.closest('code')
  return Boolean(code && scope.contains(code) && !code.closest('pre'))
}

export function leafPoint(
  node: Node,
  offset: number,
): { node: Node; offset: number } {
  let current = node
  let at = offset
  while (current.nodeType === Node.ELEMENT_NODE && current.hasChildNodes()) {
    if (isInlineAtomElement(current)) break
    const children = current.childNodes
    if (at < children.length) {
      let child: Node | null = children[at] ?? null
      while (child && !isSignificantChild(child)) {
        child = child.nextSibling
      }
      if (!child || isInlineAtomElement(child)) break
      current = child
      at = 0
    } else {
      let child: Node | null = current.lastChild
      while (child && !isSignificantChild(child)) {
        child = child.previousSibling
      }
      if (!child || isInlineAtomElement(child)) break
      current = child
      at =
        child.nodeType === Node.TEXT_NODE
          ? (child.textContent?.length ?? 0)
          : child.childNodes.length
    }
  }
  return { node: current, offset: at }
}

export function nextInlineRect(node: Node, offset: number): DOMRect | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node as Text
    if (offset < text.length) {
      const next = document.createRange()
      next.setStart(text, offset)
      next.setEnd(text, offset + 1)
      const rect = next.getClientRects()[0] ?? next.getBoundingClientRect()
      return rect.height > 0 ? rect : null
    }
    const sibling = text.nextSibling
    if (sibling instanceof Element) {
      if (sibling.tagName === 'BR') return null
      const rect =
        sibling.getClientRects()[0] ?? sibling.getBoundingClientRect()
      return rect.height > 0 ? rect : null
    }
    if (
      sibling?.nodeType === Node.TEXT_NODE &&
      (sibling.textContent?.length ?? 0) > 0
    ) {
      const next = document.createRange()
      next.setStart(sibling, 0)
      next.setEnd(sibling, 1)
      const rect = next.getClientRects()[0] ?? next.getBoundingClientRect()
      return rect.height > 0 ? rect : null
    }
    return null
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const child = node.childNodes[offset]
    if (child instanceof Element && child.tagName !== 'BR') {
      const rect = child.getClientRects()[0] ?? child.getBoundingClientRect()
      return rect.height > 0 ? rect : null
    }
    if (
      child?.nodeType === Node.TEXT_NODE &&
      (child.textContent?.length ?? 0) > 0
    ) {
      const next = document.createRange()
      next.setStart(child, 0)
      next.setEnd(child, 1)
      const rect = next.getClientRects()[0] ?? next.getBoundingClientRect()
      return rect.height > 0 ? rect : null
    }
  }
  return null
}

function caretColumnXFromSelection(): number | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!range.collapsed) {
    const atom = selectedInlineAtom(selection)
    if (!atom) return null
    const rect = atom.getClientRects()[0] ?? atom.getBoundingClientRect()
    return rect.height > 0 || rect.width > 0 ? rect.left : null
  }
  const rect = range.getBoundingClientRect()
  const base =
    rect.height > 0 || rect.width > 0
      ? rect
      : (range.getClientRects()[0] ?? null)
  if (!base) return null
  if (range.startContainer.nodeType === Node.TEXT_NODE) {
    const text = range.startContainer as Text
    const offset = range.startOffset
    if (offset > 0 && /\s/.test(text.data.charAt(offset - 1))) {
      const next = nextInlineRect(text, offset)
      if (next && next.top >= base.bottom - 2) {
        return next.left
      }
    }
  }
  return base.left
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
  node: Node
  offset: number
  left: number
  top: number
  height: number
}

function outermostInlineAtom(node: Node, scope: HTMLElement): HTMLElement | null {
  let atom: HTMLElement | null = null
  for (
    let parent = node instanceof Element ? node : node.parentElement;
    parent && parent !== scope;
    parent = parent.parentElement
  ) {
    if (isInlineAtomElement(parent)) atom = parent
  }
  return atom
}

function insideInlineAtom(node: Node, scope: HTMLElement): boolean {
  return outermostInlineAtom(node, scope) !== null
}

function caretCandidates(target: HTMLElement): CaretCandidate[] {
  const candidates: CaretCandidate[] = []
  const range = document.createRange()
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    if (insideInlineAtom(text, target)) continue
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
  for (const element of target.querySelectorAll<HTMLElement>(
    '[data-doc-ref], [data-user-id], [contenteditable="false"]',
  )) {
    if (!isInlineAtomElement(element)) continue
    const parent = element.parentNode
    if (!parent || !target.contains(parent)) continue
    const index = Array.prototype.indexOf.call(parent.childNodes, element)
    const rect = element.getClientRects()[0] ?? element.getBoundingClientRect()
    if (rect.height <= 0) continue
    candidates.push(
      {
        node: parent,
        offset: index,
        left: rect.left,
        top: rect.top,
        height: rect.height,
      },
      {
        node: parent,
        offset: index + 1,
        left: rect.right,
        top: rect.top,
        height: rect.height,
      },
    )
  }
  return candidates
}

export const FLOW_TEXT_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, pre'

export function nearestTextBlock(
  container: HTMLElement,
  y: number,
): HTMLElement | null {
  const blocks = container.matches(FLOW_TEXT_BLOCK_SELECTOR)
    ? [container]
    : [...container.querySelectorAll<HTMLElement>(FLOW_TEXT_BLOCK_SELECTOR)]
  let nearest: HTMLElement | null = null
  let distance = Number.POSITIVE_INFINITY
  for (const block of blocks) {
    const rect = block.getBoundingClientRect()
    if (rect.height <= 0) continue
    const gap =
      y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
    if (gap < distance) {
      distance = gap
      nearest = block
    }
  }
  return nearest
}

export function caretRangeInNearestBlock(
  container: HTMLElement,
  x: number,
  y: number,
): Range | null {
  const block = nearestTextBlock(container, y) ?? container
  const rect = block.getBoundingClientRect()
  if (rect.height <= 0) return null
  const style = getComputedStyle(block)
  const parsedLine = Number.parseFloat(style.lineHeight)
  const parsedFont = Number.parseFloat(style.fontSize)
  const lineHeight =
    Number.isFinite(parsedLine) && parsedLine > 0
      ? parsedLine
      : (Number.isFinite(parsedFont) && parsedFont > 0 ? parsedFont : 16) * 1.2
  const padTop = Number.parseFloat(style.paddingTop) || 0
  const padBottom = Number.parseFloat(style.paddingBottom) || 0
  const topInset = Math.min(padTop + lineHeight / 2, rect.height / 2)
  const bottomInset = Math.min(padBottom + lineHeight / 2, rect.height / 2)
  const minY = rect.top + topInset
  const maxY = Math.max(minY, rect.bottom - bottomInset)
  const probeY = Math.min(Math.max(y, minY), maxY)
  const probeX =
    rect.width > 2 ? Math.min(Math.max(x, rect.left + 1), rect.right - 1) : x
  const range = caretRangeAtPoint(probeX, probeY)
  if (!range || !block.contains(range.startContainer)) return null
  const atom = outermostInlineAtom(range.startContainer, block)
  if (atom?.parentNode && block.contains(atom.parentNode)) {
    const index = Array.prototype.indexOf.call(atom.parentNode.childNodes, atom)
    const atomBox = atom.getBoundingClientRect()
    const snapped = document.createRange()
    snapped.setStart(
      atom.parentNode,
      x > atomBox.left + atomBox.width / 2 ? index + 1 : index,
    )
    snapped.collapse(true)
    return snapped
  }
  range.collapse(true)
  return range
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
    const rawY =
      direction > 0 ? rect.top + lineHeight / 2 : rect.bottom - lineHeight / 2
    const y = Math.min(Math.max(rawY, rect.top + 1), rect.bottom - 1)
    const point = caretRangeAtPoint(columnX, y)
    if (
      point &&
      target.contains(point.startContainer) &&
      !insideInlineAtom(point.startContainer, target)
    ) {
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
