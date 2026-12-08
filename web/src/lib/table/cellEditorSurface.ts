import { tableColumnType } from '@/lib/models/page/properties'

export interface SurfaceBox {
  left: number
  top: number
  width: number
  height: number
}

export interface SurfacePlacement {
  left: number
  top: number
  width: number
  minHeight: number
  maxHeight: number
}

/** Space kept between the surface and the viewport edge. */
const MARGIN = 8

/**
 * The narrowest surface a value of `type` can be edited in. A cell wider than
 * this keeps its own width.
 */
export function cellEditorMinWidth(type: string): number {
  const value = tableColumnType(type)
  if (value === 'list' || value === 'dict') return 320
  // A colour cell holds the whole colour picker beside the link action.
  if (value === 'reference' || value === 'color') return 260
  return 220
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

/** Compact minimum height when a floating editor widens past a narrow wrapped cell. */
const WIDENED_EDITOR_MIN_HEIGHT = 40

/**
 * Where an open cell editor sits: over its cell, at least as wide as `minWidth`
 * and inside the viewport. When a narrow column wraps tall text into a high
 * cell, widening the editor lets the text take far fewer lines, so `minHeight`
 * caps to a compact single-line floor instead of locking in the narrow cell's
 * wrapped height. `contentHeight` is the height the editor's content asks for
 * at the returned width.
 */
export function cellEditorPlacement(
  cell: SurfaceBox,
  viewport: SurfaceBox,
  minWidth: number,
  contentHeight: number,
): SurfacePlacement {
  const maxWidth = Math.max(0, viewport.width - MARGIN * 2)
  const width = Math.min(Math.max(cell.width, minWidth), maxWidth)
  const minLeft = viewport.left + MARGIN
  const left = clamp(
    cell.left,
    minLeft,
    Math.max(minLeft, viewport.left + viewport.width - MARGIN - width),
  )
  const maxHeight = Math.max(0, viewport.height - MARGIN * 2)
  const minHeight =
    width > cell.width
      ? Math.min(cell.height, WIDENED_EDITOR_MIN_HEIGHT, maxHeight)
      : Math.min(cell.height, maxHeight)
  const height = clamp(contentHeight, minHeight, maxHeight)
  const minTop = viewport.top + MARGIN
  const top = clamp(
    cell.top,
    minTop,
    Math.max(minTop, viewport.top + viewport.height - MARGIN - height),
  )
  return { left, top, width, minHeight, maxHeight }
}

function visibleViewport(): SurfaceBox {
  const visual = window.visualViewport
  if (visual) {
    return {
      left: visual.offsetLeft,
      top: visual.offsetTop,
      width: visual.width,
      height: visual.height,
    }
  }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
}

type Axis = 'x' | 'y'

function canScroll(element: HTMLElement, axis: Axis, delta: number): boolean {
  const style = getComputedStyle(element)
  const overflow = axis === 'y' ? style.overflowY : style.overflowX
  if (overflow !== 'auto' && overflow !== 'scroll') return false
  const position = axis === 'y' ? element.scrollTop : element.scrollLeft
  const limit =
    axis === 'y'
      ? element.scrollHeight - element.clientHeight
      : element.scrollWidth - element.clientWidth
  return delta < 0 ? position > 0 : position < limit - 1
}

/** The nearest element from `start` up to `stop` that can take this scroll. */
function scrollTarget(
  start: Element | null,
  stop: Element | null,
  axis: Axis,
  delta: number,
): HTMLElement | null {
  for (
    let element = start;
    element && element !== stop;
    element = element.parentElement
  ) {
    if (element instanceof HTMLElement && canScroll(element, axis, delta)) {
      return element
    }
  }
  return null
}

/**
 * Scroll the nearest container of `start` that moves. A container can report
 * a pixel of overflow it cannot actually scroll through, so one that does not
 * move hands the scroll on to the next.
 */
function scrollOutward(
  start: Element,
  axis: Axis,
  delta: number,
  pixels: (page: number) => number,
): void {
  let from: Element | null = start
  for (;;) {
    const target = scrollTarget(from, null, axis, delta)
    // The document scrolls on its own when the wheel reaches it.
    if (
      !target ||
      target === document.body ||
      target === document.documentElement
    ) {
      return
    }
    const before = axis === 'y' ? target.scrollTop : target.scrollLeft
    const amount = pixels(axis === 'y' ? target.clientHeight : target.clientWidth)
    target.scrollBy(
      axis === 'y'
        ? { top: amount, behavior: 'instant' }
        : { left: amount, behavior: 'instant' },
    )
    const after = axis === 'y' ? target.scrollTop : target.scrollLeft
    if (Math.abs(after - before) >= 1) return
    from = target.parentElement
  }
}

function wheelPixels(event: WheelEvent, delta: number, page: number): number {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return delta * 16
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return delta * page
  return delta
}

/**
 * Action for an open table cell editor. The editor is laid over its cell as a
 * surface that can be wider and taller than the cell, so a narrow column does
 * not decide how much room there is to edit in. It follows the cell while the
 * page or the table scrolls.
 */
export function floatCellEditor(node: HTMLElement, minWidth: number) {
  const cell = node.parentElement
  if (!cell) return {}
  let width = minWidth
  let frame = 0

  // The top layer keeps the surface clear of the table's scroll container,
  // which would clip it. Without it the surface is still fixed over the cell.
  if (typeof node.showPopover === 'function') {
    node.setAttribute('popover', 'manual')
    try {
      node.showPopover()
    } catch {
      node.removeAttribute('popover')
    }
  }
  node.classList.add('floating')

  const place = () => {
    const box = cell.getBoundingClientRect()
    const viewport = visibleViewport()
    const sized = cellEditorPlacement(box, viewport, width, 0)
    // The content's height depends on the width, so the width goes first.
    node.style.width = `${sized.width}px`
    node.style.minHeight = `${sized.minHeight}px`
    node.style.maxHeight = `${sized.maxHeight}px`
    const placed = cellEditorPlacement(box, viewport, width, node.offsetHeight)
    node.style.left = `${placed.left}px`
    node.style.top = `${placed.top}px`
  }

  const schedule = () => {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => {
      frame = 0
      place()
    })
  }

  // The surface sits outside the page's scroll containers, so a wheel over it
  // would scroll nothing. What the surface and its fields cannot scroll
  // themselves goes to the container that scrolls the cell.
  const forwardWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.defaultPrevented) return
    // A picker opened from the editor is placed where it opened; scrolling
    // the page from over it would leave it behind.
    if (event.target instanceof Element && event.target.closest('.reference-picker')) {
      return
    }
    // Some browsers report a Shift+wheel as a vertical turn with Shift held.
    const sideways = event.shiftKey && event.deltaX === 0
    for (const axis of ['y', 'x'] as const) {
      const turned = axis === 'y' ? event.deltaY : event.deltaX
      const delta = sideways ? (axis === 'x' ? event.deltaY : 0) : turned
      if (delta === 0) continue
      const inside =
        event.target instanceof Element
          ? scrollTarget(event.target, node.parentElement, axis, delta)
          : null
      if (inside) continue
      scrollOutward(cell, axis, delta, (page) =>
        wheelPixels(event, delta, page),
      )
    }
  }

  place()
  // DR-0057: a cell of a table on a canvas moves with the canvas's pan and
  // zoom, which neither scroll nor resize anything; follow it each frame
  // while the editor is open.
  let follow = 0
  if (cell.closest('[data-canvas-embed]')) {
    let last = ''
    const track = () => {
      const box = cell.getBoundingClientRect()
      const at = `${box.left} ${box.top} ${box.width} ${box.height}`
      if (at !== last) {
        last = at
        place()
      }
      follow = requestAnimationFrame(track)
    }
    follow = requestAnimationFrame(track)
  }
  const observer = new ResizeObserver(schedule)
  observer.observe(node)
  observer.observe(cell)
  window.addEventListener('scroll', schedule, true)
  window.addEventListener('resize', schedule)
  window.visualViewport?.addEventListener('resize', schedule)
  window.visualViewport?.addEventListener('scroll', schedule)
  node.addEventListener('wheel', forwardWheel, { passive: true })

  return {
    update(next: number) {
      width = next
      schedule()
    },
    destroy() {
      if (frame !== 0) cancelAnimationFrame(frame)
      if (follow !== 0) cancelAnimationFrame(follow)
      observer.disconnect()
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
      node.removeEventListener('wheel', forwardWheel)
    },
  }
}
