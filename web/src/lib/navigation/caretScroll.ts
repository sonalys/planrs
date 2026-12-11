import { isBlockCaret } from '@/lib/editor/blockCaret'
import { nextInlineRect, selectedInlineAtom } from '@/lib/editor/caretColumn'

/** Viewport-space bounding box of a caret or focused control. */
export interface CaretViewportRect {
  top: number
  bottom: number
  left?: number
  right?: number
}

/**
 * Vertical movement direction for caret scrolling:
 * - `-1`: moving upward
 * - `1`: moving downward
 * - `0`: horizontal/neutral (only scroll vertically if genuinely outside the
 *   visible scrollport, never nudging inside top/bottom breathing margins)
 */
export type ScrollDirection = -1 | 0 | 1

// Aligned with `shell.css` (`scroll-padding-top: 52px` = 44px topbar + 8px) and
// `properties.css` (`scroll-margin-top: 52px`).
const CARET_TOP_MARGIN = 8
const CARET_BOTTOM_MARGIN = 16
const CARET_HORIZONTAL_MARGIN = 12
const TALL_TARGET_SLICE = 80

let cancelScrollTracking: (() => void) | null = null

/** Register or replace the active post-load layout-settle scroll canceler. */
export function registerScrollTrackingCanceler(
  stop: (() => void) | null,
): void {
  cancelScrollTracking = stop
}

/** Clear `stop` only when it is still the registered canceler. */
export function clearScrollTrackingCanceler(stop: () => void): void {
  if (cancelScrollTracking === stop) cancelScrollTracking = null
}

/** Cancel any active post-load layout-settle scroll alignment. */
export function stopScrollTracking(): void {
  cancelScrollTracking?.()
  cancelScrollTracking = null
}

/**
 * Pixels at the top of `container` covered by an overlaying `.topbar`
 * (`FR-NAV-005`, `FR-SECTION-152`). Returns 0 outside `.app-shell > .main` or
 * when the top bar is hidden.
 */
export function topOcclusionInset(container: HTMLElement): number {
  if (!container.classList.contains('main')) return 0
  const shell = container.closest('.app-shell')
  const topbar = shell?.querySelector<HTMLElement>(':scope > .topbar')
  if (!topbar) return 0
  const barRect = topbar.getBoundingClientRect()
  if (barRect.height <= 0) return 0
  const containerRect = container.getBoundingClientRect()
  return Math.max(0, barRect.bottom - containerRect.top)
}

function nonEmptyRect(rect: DOMRect): CaretViewportRect | null {
  return rect.height > 0 || rect.width > 0 ? rect : null
}

function measureTextCharRect(text: Text, index: number): CaretViewportRect | null {
  if (text.length === 0) return null
  const at = Math.max(0, Math.min(index, text.length - 1))
  const charRange = document.createRange()
  charRange.setStart(text, at)
  charRange.setEnd(text, at + 1)
  const rect = charRange.getClientRects()[0] ?? charRange.getBoundingClientRect()
  return rect.height > 0 ? rect : null
}

/**
 * Resolve the innermost DOM Element containing the active caret inside
 * `fallback` so scrollable descendants such as `<pre>` code blocks are included
 * in the ancestor scroll walk.
 */
function caretAnchorElement(fallback: HTMLElement): Element {
  if (
    isBlockCaret(fallback) ||
    fallback instanceof HTMLInputElement ||
    fallback instanceof HTMLTextAreaElement
  ) {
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

/**
 * Measure the viewport rect of the active caret inside `fallback`, or of
 * `fallback` itself when focus is on a whole control (table cell, column
 * header, input, canvas, image, property row, or block-edge caret).
 */
export function measureCaretRect(
  fallback: HTMLElement,
): CaretViewportRect | null {
  if (isBlockCaret(fallback)) {
    return nonEmptyRect(fallback.getBoundingClientRect())
  }
  if (
    fallback instanceof HTMLInputElement ||
    fallback instanceof HTMLTextAreaElement
  ) {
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
          // FR-SECTION-146: at a soft-wrap boundary right after whitespace
          // (including right before a wrapped inline sibling such as `<code>`
          // or `<strong>`), the browser draws the caret at the start of the
          // wrapped line while a collapsed range reports the previous line end.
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

  // A control taller than the visible band (such as a canvas, image, or tall
  // block-edge caret on a compact viewport): reveal only the entering edge and
  // never scroll against the movement direction while it is already visible.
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

  // Only scroll in the direction of movement when approaching the leading edge;
  // never nudge backwards or vertically while a target sits inside the visible
  // scrollport `[rawTop, rawBottom]`.
  const triggerTop =
    direction === 1 || direction === 0 ? rawTop : safeTop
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
    } catch {
      // Fall back to direct property assignment in environments without
      // ScrollToOptions support (such as jsdom).
    }
  }
  container.scrollTop = clampedTop
  container.scrollLeft = clampedLeft
}

/**
 * Synchronously scroll the enclosing scroll container(s) by the minimum amount
 * needed to keep `rect` inside the visible region below any overlaying top bar
 * (`FR-SECTION-152`). Cancels any active layout-settle tracking and never uses
 * smooth scrolling so rapid arrow-key navigation stays locked to the caret.
 */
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
      anchor instanceof HTMLElement ? anchor : anchor.parentElement;
    current && current !== document.body && current !== document.documentElement;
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
        const topInset = topOcclusionInset(current)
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
      if (canScrollX && cRect.width > 0 && curLeft !== null && curRight !== null) {
        const rawLeft = cRect.left
        const rawRight = Math.min(
          cRect.right,
          cRect.left + current.clientWidth * scaleX,
        )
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

    // A `fixed` subtree is viewport-pinned and does not scroll with ancestors
    // or `document.scrollingElement`. A `sticky` element (such as a table
    // header inside a canvas table embed) still belongs to its enclosing
    // scrollers, so keep walking past `sticky`.
    if (style.position === 'fixed') {
      fixed = true
      break
    }
    current =
      style.position === 'absolute' && current.offsetParent instanceof HTMLElement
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
        } catch {
          // Ignore in non-scrolling test environments (jsdom).
        }
      }
    }
  }
}

/**
 * Reveal the current caret inside `fallback` (or `fallback` itself) inside the
 * page's visible viewport without scrolling unnecessarily (`FR-SECTION-152`).
 */
export function revealCaretInView(
  fallback: HTMLElement,
  direction?: ScrollDirection,
): void {
  const rect = measureCaretRect(fallback)
  if (!rect) return
  revealRectInView(caretAnchorElement(fallback), rect, direction)
}
