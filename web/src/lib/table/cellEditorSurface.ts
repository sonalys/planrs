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

const MARGIN = 8

export function cellEditorMinWidth(type: string): number {
  const value = tableColumnType(type)
  if (value === 'list' || value === 'dict') return 320
  if (value === 'url') return 280
  if (value === 'reference' || value === 'color') return 260
  return 220
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

const WIDENED_EDITOR_MIN_HEIGHT = 40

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
  return {
    left: 0,
    top: 0,
    width: window.innerWidth,
    height: window.innerHeight,
  }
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

function scrollOutward(
  start: Element,
  axis: Axis,
  delta: number,
  pixels: (page: number) => number,
): void {
  let from: Element | null = start
  for (;;) {
    const target = scrollTarget(from, null, axis, delta)
    if (
      !target ||
      target === document.body ||
      target === document.documentElement
    ) {
      return
    }
    const before = axis === 'y' ? target.scrollTop : target.scrollLeft
    const amount = pixels(
      axis === 'y' ? target.clientHeight : target.clientWidth,
    )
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

export function floatCellEditor(node: HTMLElement, minWidth: number) {
  const cell = node.parentElement
  if (!cell) return {}
  let width = minWidth
  let frame = 0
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
  const forwardWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.defaultPrevented) return
    if (
      event.target instanceof Element &&
      event.target.closest('.reference-picker')
    ) {
      return
    }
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
