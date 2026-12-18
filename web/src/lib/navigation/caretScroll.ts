import { isBlockCaret } from '@/lib/editor/blockCaret'
import { nextInlineRect, selectedInlineAtom } from '@/lib/editor/caretColumn'

export interface CaretViewportRect {
  top: number
  bottom: number
  left?: number
  right?: number
}

export type ScrollDirection = -1 | 0 | 1
const CARET_TOP_MARGIN = 8
const CARET_BOTTOM_MARGIN = 16
const CARET_HORIZONTAL_MARGIN = 24
const TALL_TARGET_SLICE = 80

let cancelScrollTracking: (() => void) | null = null

export function registerScrollTrackingCanceler(
  stop: (() => void) | null,
): void {
  cancelScrollTracking = stop
}

export function clearScrollTrackingCanceler(stop: () => void): void {
  if (cancelScrollTracking === stop) cancelScrollTracking = null
}

export function stopScrollTracking(): void {
  cancelScrollTracking?.()
  cancelScrollTracking = null
}

export function topOcclusionInset(
  container: HTMLElement,
  anchor?: Element,
): number {
  if (container.classList.contains('main')) {
    const shell = container.closest('.app-shell')
    const topbar = shell?.querySelector<HTMLElement>(':scope > .topbar')
    if (!topbar) return 0
    const barRect = topbar.getBoundingClientRect()
    if (barRect.height <= 0) return 0
    const containerRect = container.getBoundingClientRect()
    return Math.max(0, barRect.bottom - containerRect.top)
  }
  if (!anchor || anchor.closest('thead') !== null) return 0
  const stickyHead = container.querySelector<HTMLElement>('thead th')
  if (!stickyHead || getComputedStyle(stickyHead).position !== 'sticky') {
    return 0
  }
  const head = stickyHead.closest('thead')
  if (!head) return 0
  const headRect = head.getBoundingClientRect()
  if (headRect.height <= 0) return 0
  const containerRect = container.getBoundingClientRect()
  return Math.max(0, headRect.bottom - containerRect.top)
}

function rightOcclusionInset(container: HTMLElement, anchor?: Element): number {
  if (
    !anchor ||
    anchor.closest('.table-tools-head, .table-tools-cell') !== null
  ) {
    return 0
  }
  const stickyTools = container.querySelector<HTMLElement>(
    '.table-tools-head, .table-tools-cell',
  )
  if (!stickyTools || getComputedStyle(stickyTools).position !== 'sticky') {
    return 0
  }
  const toolsRect = stickyTools.getBoundingClientRect()
  if (toolsRect.width <= 0) return 0
  const containerRect = container.getBoundingClientRect()
  const visibleRight = Math.min(
    containerRect.right,
    containerRect.left + container.clientLeft + container.clientWidth,
  )
  return Math.max(0, visibleRight - toolsRect.left)
}

function nonEmptyRect(rect: DOMRect): CaretViewportRect | null {
  return rect.height > 0 || rect.width > 0 ? rect : null
}

function measureTextCharRect(
  text: Text,
  index: number,
): CaretViewportRect | null {
  if (text.length === 0) return null
  const at = Math.max(0, Math.min(index, text.length - 1))
  const charRange = document.createRange()
  charRange.setStart(text, at)
  charRange.setEnd(text, at + 1)
  const rect =
    charRange.getClientRects()[0] ?? charRange.getBoundingClientRect()
  return rect.height > 0 ? rect : null
}

function isBoxCaretTarget(fallback: HTMLElement): boolean {
  return (
    isBlockCaret(fallback) ||
    fallback instanceof HTMLInputElement ||
    fallback instanceof HTMLTextAreaElement ||
    fallback instanceof HTMLButtonElement ||
    fallback.matches('.table-cell, [data-table-column]')
  )
}

function caretAnchorElement(fallback: HTMLElement): Element {
  if (isBoxCaretTarget(fallback)) {
    return fallback
  }
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return fallback
  if (!selection.isCollapsed) {
    const atom = selectedInlineAtom(selection)
    if (atom && fallback.contains(atom)) return atom
    return fallback
  }
  const focusNode = selection.focusNode
  if (!focusNode || !fallback.contains(focusNode)) return fallback
  const el = focusNode instanceof Element ? focusNode : focusNode.parentElement
  return el && fallback.contains(el) ? el : fallback
}

export function measureCaretRect(
  fallback: HTMLElement,
): CaretViewportRect | null {
  if (isBoxCaretTarget(fallback)) {
    return nonEmptyRect(fallback.getBoundingClientRect())
  }
  const selection = window.getSelection()
  if (selection && selection.rangeCount > 0) {
    if (!selection.isCollapsed) {
      const atom = selectedInlineAtom(selection)
      if (atom && fallback.contains(atom)) {
        const rect = atom.getClientRects()[0] ?? atom.getBoundingClientRect()
        if (rect.height > 0) return rect
      }
    } else {
      const focusNode = selection.focusNode
      if (focusNode && fallback.contains(focusNode)) {
        const range = selection.getRangeAt(0)
        const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
        if (rect.height > 0) {
          if (focusNode.nodeType === Node.TEXT_NODE) {
            const text = focusNode as Text
            const offset = selection.focusOffset
            if (offset > 0 && /\s/.test(text.data.charAt(offset - 1))) {
              const nextRect = nextInlineRect(text, offset)
              if (nextRect && nextRect.top >= rect.bottom - 2) {
                return nextRect
              }
            }
          }
          return rect
        }
        if (focusNode.nodeType === Node.TEXT_NODE) {
          const charRect = measureTextCharRect(
            focusNode as Text,
            selection.focusOffset,
          )
          if (charRect) return charRect
        }
        if (focusNode instanceof Element) {
          const after = focusNode.childNodes[selection.focusOffset]
          if (after instanceof Element) {
            const afterRect = after.getBoundingClientRect()
            if (afterRect.height > 0) return afterRect
          } else if (after?.nodeType === Node.TEXT_NODE) {
            const charRect = measureTextCharRect(after as Text, 0)
            if (charRect) return charRect
          }
          const before = focusNode.childNodes[selection.focusOffset - 1]
          if (before instanceof Element) {
            const beforeRect = before.getBoundingClientRect()
            if (beforeRect.height > 0) return beforeRect
          } else if (before?.nodeType === Node.TEXT_NODE) {
            const text = before as Text
            const charRect = measureTextCharRect(text, text.length - 1)
            if (charRect) return charRect
          }
          const selfRect = focusNode.getBoundingClientRect()
          if (selfRect.height > 0) return selfRect
        }
        const el =
          focusNode instanceof Element ? focusNode : focusNode.parentElement
        const block = el?.closest<HTMLElement>(
          'p, h1, h2, h3, h4, h5, h6, li, pre, blockquote',
        )
        if (block && fallback.contains(block)) {
          const blockRect = block.getBoundingClientRect()
          if (blockRect.height > 0) return blockRect
        }
      }
    }
  }
  return nonEmptyRect(fallback.getBoundingClientRect())
}

function computeVerticalDelta(
  rectTop: number,
  rectBottom: number,
  rawTop: number,
  rawBottom: number,
  direction?: ScrollDirection,
): number {
  const available = rawBottom - rawTop
  if (available <= 0) return 0
  const height = Math.max(0, rectBottom - rectTop)
  const topMargin = Math.min(
    CARET_TOP_MARGIN,
    Math.max(0, (available - Math.min(height, available)) / 4),
  )
  const bottomMargin = Math.min(
    CARET_BOTTOM_MARGIN,
    Math.max(0, (available - Math.min(height, available)) / 4),
  )
  const safeTop = rawTop + topMargin
  const safeBottom = rawBottom - bottomMargin
  const safeHeight = Math.max(1, safeBottom - safeTop)
  if (height > safeHeight) {
    if (rectTop <= safeTop && rectBottom >= safeBottom) return 0
    const slice = Math.min(TALL_TARGET_SLICE, safeHeight)
    if (direction === 0) {
      if (rectTop < rawBottom && rectBottom > rawTop) return 0
      return rectBottom <= rawTop
        ? rectBottom - slice - safeTop
        : Math.min(rectTop - safeTop, rectTop + slice - safeBottom)
    }
    if (direction === -1) {
      const edgeTop = rectBottom - slice
      const edgeBottom = rectBottom
      if (edgeTop < safeTop) return edgeTop - safeTop
      if (rectTop >= rawBottom) return edgeBottom - safeBottom
      return 0
    }
    const edgeBottom = rectTop + slice
    if (edgeBottom > safeBottom) {
      return Math.min(rectTop - safeTop, edgeBottom - safeBottom)
    }
    if (rectBottom <= rawTop) return rectTop - safeTop
    return 0
  }
  const triggerTop = direction === 1 || direction === 0 ? rawTop : safeTop
  const triggerBottom =
    direction === -1 || direction === 0 ? rawBottom : safeBottom

  if (rectTop < triggerTop) {
    const goalTop = Math.min(safeTop, safeBottom - height)
    return rectTop - goalTop
  }
  if (rectBottom > triggerBottom) {
    const goalBottom = Math.max(safeBottom, safeTop + height)
    return rectBottom - goalBottom
  }
  return 0
}

function computeHorizontalDelta(
  rectLeft: number,
  rectRight: number,
  rawLeft: number,
  rawRight: number,
): number {
  const available = rawRight - rawLeft
  if (available <= 0) return 0
  const width = Math.max(0, rectRight - rectLeft)
  const margin = Math.min(
    CARET_HORIZONTAL_MARGIN,
    Math.max(0, (available - Math.min(width, available)) / 4),
  )
  const safeLeft = rawLeft + margin
  const safeRight = rawRight - margin
  if (rectLeft < safeLeft) return rectLeft - safeLeft
  if (rectRight > safeRight) {
    return width > safeRight - safeLeft
      ? rectLeft - safeLeft
      : rectRight - safeRight
  }
  return 0
}

function scrollContainerInstant(
  container: HTMLElement,
  nextTop: number,
  nextLeft: number,
): void {
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight)
  const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth)
  const clampedTop = Math.max(0, Math.min(nextTop, maxTop))
  const clampedLeft = Math.max(0, Math.min(nextLeft, maxLeft))
  if (typeof container.scrollTo === 'function') {
    try {
      container.scrollTo({
        top: clampedTop,
        left: clampedLeft,
        behavior: 'instant',
      })
      return
    } catch {}
  }
  container.scrollTop = clampedTop
  container.scrollLeft = clampedLeft
}

export function revealRectInView(
  anchor: Element,
  rect: CaretViewportRect,
  direction?: ScrollDirection,
): void {
  stopScrollTracking()
  if (!anchor.isConnected) return
  if (rect.bottom - rect.top <= 0 && rect.top === 0 && rect.bottom === 0) return

  let curTop = rect.top
  let curBottom = rect.bottom
  let curLeft = rect.left ?? null
  let curRight = rect.right ?? null
  let crossedMain = false
  let fixed = false

  for (
    let current: HTMLElement | null =
      anchor instanceof HTMLElement
        ? isBoxCaretTarget(anchor)
          ? anchor.parentElement
          : anchor
        : anchor.parentElement;
    current &&
    current !== document.body &&
    current !== document.documentElement;
  ) {
    const style = getComputedStyle(current)
    if (current.classList.contains('main')) crossedMain = true
    const canScrollY =
      (style.overflowY === 'auto' ||
        style.overflowY === 'scroll' ||
        style.overflowY === 'overlay') &&
      current.scrollHeight > current.clientHeight + 1
    const canScrollX =
      curLeft !== null &&
      curRight !== null &&
      (style.overflowX === 'auto' ||
        style.overflowX === 'scroll' ||
        style.overflowX === 'overlay') &&
      current.scrollWidth > current.clientWidth + 1

    if (canScrollY || canScrollX) {
      const cRect = current.getBoundingClientRect()
      const scaleY =
        current.offsetHeight > 0 && cRect.height > 0
          ? cRect.height / current.offsetHeight
          : 1
      const scaleX =
        current.offsetWidth > 0 && cRect.width > 0
          ? cRect.width / current.offsetWidth
          : 1

      let dy = 0
      if (canScrollY && cRect.height > 0) {
        const topInset = topOcclusionInset(current, anchor)
        const rawTop = cRect.top + topInset
        const rawBottom = Math.min(
          cRect.bottom,
          cRect.top + current.clientHeight * scaleY,
        )
        dy = computeVerticalDelta(
          curTop,
          curBottom,
          rawTop,
          rawBottom,
          direction,
        )
      }

      let dx = 0
      if (
        canScrollX &&
        cRect.width > 0 &&
        curLeft !== null &&
        curRight !== null
      ) {
        const rawLeft = cRect.left + current.clientLeft * scaleX
        const rightInset = rightOcclusionInset(current, anchor)
        const rawRight =
          Math.min(cRect.right, rawLeft + current.clientWidth * scaleX) -
          rightInset
        dx = computeHorizontalDelta(curLeft, curRight, rawLeft, rawRight)
      }

      if (Math.abs(dy) >= 0.5 || Math.abs(dx) >= 0.5) {
        const prevTop = current.scrollTop
        const prevLeft = current.scrollLeft
        scrollContainerInstant(
          current,
          prevTop + dy / scaleY,
          prevLeft + dx / scaleX,
        )
        const movedY = (current.scrollTop - prevTop) * scaleY
        const movedX = (current.scrollLeft - prevLeft) * scaleX
        curTop -= movedY
        curBottom -= movedY
        if (curLeft !== null && curRight !== null) {
          curLeft -= movedX
          curRight -= movedX
        }
      }
    }
    if (style.position === 'fixed') {
      fixed = true
      break
    }
    current =
      style.position === 'absolute' &&
      current.offsetParent instanceof HTMLElement
        ? current.offsetParent
        : current.parentElement
  }

  if (!crossedMain && !fixed) {
    const scroller = document.scrollingElement
    if (scroller && scroller.scrollHeight > window.innerHeight + 1) {
      const dy = computeVerticalDelta(
        curTop,
        curBottom,
        0,
        window.innerHeight,
        direction,
      )
      if (Math.abs(dy) >= 0.5) {
        try {
          window.scrollBy({ top: dy, behavior: 'instant' })
        } catch {}
      }
    }
  }
}

export function revealCaretInView(
  fallback: HTMLElement,
  direction?: ScrollDirection,
): void {
  const rect = measureCaretRect(fallback)
  if (!rect) return
  revealRectInView(caretAnchorElement(fallback), rect, direction)
}
