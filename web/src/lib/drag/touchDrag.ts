import {
  hasDragPreview,
  hideDragPreview,
  moveDragPreview,
  showDragPreview,
} from './dragPreview'

const DRAGGABLE_SELECTOR = '[draggable="true"], [data-touch-drag]'
const INTERACTIVE_SELECTOR = 'input, textarea, select, [contenteditable="true"]'
const CONTROL_SELECTOR = 'button, a, [role="button"], summary'
const HOLD_IGNORE_SELECTOR = 'a, [data-touch-drag-ignore]'
const LONG_PRESS_MS = 320
const MOVE_CANCEL_PX = 8
const DRAG_START_PX = 6
const CLICK_SUPPRESS_MS = 250
const SCROLL_EDGE_PX = 72
const SCROLL_STEP_PX = 18

interface DragCandidate {
  handle: HTMLElement
  pointerId: number
  startX: number
  startY: number
  timer: ReturnType<typeof setTimeout> | null
  armed: boolean
  /** A mouse fallback for drag sources the browser's native drag refuses. */
  mouse: boolean
}

interface ActiveDrag {
  handle: HTMLElement
  pointerId: number
  dataTransfer: DataTransfer | null
  target: Element | null
  lastX: number
  lastY: number
  scroller: HTMLElement | null
  frame: number | null
}

function scrollableParent(element: HTMLElement): HTMLElement | null {
  let node = element.parentElement
  while (node) {
    const overflowY = getComputedStyle(node).overflowY
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight
    ) {
      return node
    }
    node = node.parentElement
  }
  return null
}

function createDataTransfer(): DataTransfer | null {
  try {
    return new DataTransfer()
  } catch {
    return null
  }
}

function dragEvent(
  type: string,
  x: number,
  y: number,
  dataTransfer: DataTransfer | null,
): DragEvent {
  if (typeof DragEvent === 'function') {
    try {
      return new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        dataTransfer,
      })
    } catch {
      // Fall through to the plain event shape below for older browsers.
    }
  }
  const event = new Event(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
  })
  Object.defineProperties(event, {
    clientX: { value: x },
    clientY: { value: y },
    dataTransfer: { value: dataTransfer },
  })
  return event as DragEvent
}

function nearestDropProxy(x: number, y: number): Element | null {
  let nearest: Element | null = null
  let best = Number.POSITIVE_INFINITY
  for (const proxy of document.querySelectorAll(
    '[data-drop-proxy].available',
  )) {
    const rect = proxy.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue
    const dx = x - (rect.left + rect.width / 2)
    const dy = y - (rect.top + rect.height / 2)
    const distance = dx * dx + dy * dy
    if (distance < best) {
      best = distance
      nearest = proxy
    }
  }
  return nearest
}

/**
 * Give HTML5 drag handlers a touch path. Dedicated drag handles opt in with
 * `data-touch-drag="immediate"`; other draggable rows start after a long press
 * so a normal swipe still scrolls the page. Every non-mouse pointer gets the
 * long-press gesture; a mouse keeps the browser's native drag, except on a
 * source that opts into `data-mouse-drag-fallback`.
 */
export function installTouchDrag(): () => void {
  let candidate: DragCandidate | null = null
  let active: ActiveDrag | null = null
  let suppressedClick: { target: Element; until: number } | null = null

  const clearCandidate = (): void => {
    if (candidate?.timer) clearTimeout(candidate.timer)
    candidate?.handle.classList.remove('touch-drag-pending')
    candidate = null
  }

  const finish = (): void => {
    const drag = active
    active = null
    document.body.classList.remove('touch-dragging')
    hideDragPreview()
    if (!drag) return
    if (drag.frame !== null) cancelAnimationFrame(drag.frame)
    drag.handle.classList.remove('touch-drag-pending')
    const endTarget = drag.handle.isConnected ? drag.handle : document
    endTarget.dispatchEvent(dragEvent('dragend', 0, 0, drag.dataTransfer))
    suppressedClick = {
      target: drag.handle,
      until: Date.now() + CLICK_SUPPRESS_MS,
    }
  }

  const hover = (drag: ActiveDrag, x: number, y: number): void => {
    drag.lastX = x
    drag.lastY = y
    moveDragPreview(x, y)
    let general: Element | null = null
    // jsdom only implements `elementFromPoint`; browsers that support pointer
    // events also expose `elementsFromPoint`, which lets the preview be skipped
    // without hiding the element underneath it.
    const stack =
      typeof document.elementsFromPoint === 'function'
        ? document.elementsFromPoint(x, y)
        : [document.elementFromPoint(x, y)].filter(
            (entry): entry is Element => entry !== null,
          )
    const element =
      stack.find((entry) => entry.closest('.drag-preview') === null) ?? null
    // Ignore only the drag source itself and its descendants. An ancestor that
    // contains the handle is still a valid drop target: a table row handle is
    // inside the row, and the row must receive dragover/drop while reordering.
    const ownElement = element !== null && drag.handle.contains(element)
    if (element && !ownElement) {
      const event = dragEvent('dragover', x, y, drag.dataTransfer)
      element.dispatchEvent(event)
      if (event.defaultPrevented) general = element
    }
    const proxy = nearestDropProxy(x, y)
    if (proxy) {
      const event = dragEvent('dragover', x, y, drag.dataTransfer)
      proxy.dispatchEvent(event)
      if (event.defaultPrevented) {
        drag.target = proxy
        return
      }
    }
    drag.target = general
  }

  /** Keep dragging while the finger rests near the top or bottom edge. */
  const startAutoScroll = (drag: ActiveDrag): void => {
    if (!drag.scroller || drag.frame !== null) return
    const step = (): void => {
      drag.frame = null
      if (active !== drag || !drag.scroller) return
      const rect = drag.scroller.getBoundingClientRect()
      const edge = Math.min(
        SCROLL_EDGE_PX,
        Math.max(SCROLL_EDGE_PX / 2, rect.height / 4),
      )
      const topZone = rect.top + edge
      const bottomZone = rect.bottom - edge
      let delta = 0
      if (drag.lastY < topZone) {
        delta = -Math.ceil(
          SCROLL_STEP_PX * Math.min(1, (topZone - drag.lastY) / edge),
        )
      } else if (drag.lastY > bottomZone) {
        delta = Math.ceil(
          SCROLL_STEP_PX * Math.min(1, (drag.lastY - bottomZone) / edge),
        )
      }
      if (delta === 0) return
      const before = drag.scroller.scrollTop
      drag.scroller.scrollTop += delta
      if (drag.scroller.scrollTop === before) return
      hover(drag, drag.lastX, drag.lastY)
      drag.frame = requestAnimationFrame(step)
    }
    drag.frame = requestAnimationFrame(step)
  }

  const begin = (
    handle: HTMLElement,
    pointerId: number,
    x: number,
    y: number,
  ): void => {
    clearCandidate()
    const dataTransfer = createDataTransfer()
    active = {
      handle,
      pointerId,
      dataTransfer,
      target: null,
      lastX: x,
      lastY: y,
      scroller: scrollableParent(handle),
      frame: null,
    }
    document.body.classList.add('touch-dragging')
    handle.classList.add('touch-drag-pending')
    // A long press on an editor may already have focused it and started a
    // text selection. Leave edit mode before the gesture becomes a drag.
    const focused = document.activeElement
    if (
      focused instanceof HTMLElement &&
      focused !== handle &&
      handle.contains(focused)
    ) {
      focused.blur()
    }
    window.getSelection()?.removeAllRanges()
    handle.dispatchEvent(dragEvent('dragstart', x, y, dataTransfer))
    if (!hasDragPreview()) {
      // Drag sources that do not choose a preview still get something that
      // follows the finger instead of the browser's default ghost.
      showDragPreview(
        handle.closest<HTMLElement>('tr') ??
          handle.closest<HTMLElement>('[data-page-section]') ??
          handle,
        x,
        y,
      )
    }
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse') {
      if (event.button !== 0 || active || candidate) return
      const target = event.target
      if (!(target instanceof Element)) return
      const handle = target.closest<HTMLElement>(
        '[data-mouse-drag-fallback]',
      )
      if (!handle) return
      // Native HTML5 drag is unreliable for a handle positioned in a table's
      // scroll gutter, and does not start from a button in every browser, as
      // a table column header is. Take over the mouse gesture and emit the
      // same drag events the native path would.
      event.preventDefault()
      candidate = {
        handle,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        timer: null,
        armed: true,
        mouse: true,
      }
      return
    }
    if (event.button !== 0) return
    if (active || candidate) return
    const target = event.target
    if (!(target instanceof Element)) return
    const handle = target.closest<HTMLElement>(DRAGGABLE_SELECTOR)
    if (!handle) return
    // "hold" rows and headers stay draggable even when the press starts on
    // their inputs or editors; a tap still reaches the control because the
    // gesture only becomes a drag after the long press and movement.
    const hold = handle.dataset.touchDrag === 'hold'
    // An explicit grip is rendered inside the page editor, so its ancestor
    // chain always contains the editable flow. The grip itself owns the
    // gesture; otherwise a grip wrapped by an editor could never start a drag.
    const explicit = !hold && handle.dataset.touchDrag !== undefined
    if (hold && target.closest(HOLD_IGNORE_SELECTOR)) return
    if (!hold && !explicit && target.closest(INTERACTIVE_SELECTOR)) return
    const control = target.closest<HTMLElement>(CONTROL_SELECTOR)
    if (
      !hold &&
      control &&
      control !== handle &&
      handle.dataset.touchDrag === undefined
    ) {
      return
    }
    if (handle.dataset.touchDrag === 'immediate') {
      event.preventDefault()
      begin(handle, event.pointerId, event.clientX, event.clientY)
      return
    }
    candidate = {
      handle,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      armed: false,
      mouse: false,
      timer: setTimeout(() => {
        if (!candidate) return
        candidate.armed = true
        candidate.handle.classList.add('touch-drag-pending')
      }, LONG_PRESS_MS),
    }
  }

  const onPointerMove = (event: PointerEvent): void => {
    if (candidate && event.pointerId === candidate.pointerId) {
      const dx = event.clientX - candidate.startX
      const dy = event.clientY - candidate.startY
      const distance = dx * dx + dy * dy
      if (candidate.armed) {
        if (distance <= DRAG_START_PX * DRAG_START_PX) return
        begin(
          candidate.handle,
          candidate.pointerId,
          event.clientX,
          event.clientY,
        )
        if (active) {
          if (event.cancelable) event.preventDefault()
          hover(active, event.clientX, event.clientY)
          startAutoScroll(active)
        }
        return
      }
      if (distance > MOVE_CANCEL_PX * MOVE_CANCEL_PX) clearCandidate()
      return
    }
    if (!active || event.pointerId !== active.pointerId) return
    if (event.cancelable) event.preventDefault()
    hover(active, event.clientX, event.clientY)
    startAutoScroll(active)
  }

  const onPointerUp = (event: PointerEvent): void => {
    if (candidate && event.pointerId === candidate.pointerId) {
      clearCandidate()
      return
    }
    if (!active || event.pointerId !== active.pointerId) return
    const drag = active
    if (drag.target?.isConnected) {
      drag.target.dispatchEvent(
        dragEvent('drop', event.clientX, event.clientY, drag.dataTransfer),
      )
    }
    finish()
  }

  const onPointerCancel = (event: PointerEvent): void => {
    if (candidate && event.pointerId === candidate.pointerId) {
      clearCandidate()
      return
    }
    if (active && event.pointerId === active.pointerId) finish()
  }

  /**
   * FR-DRAG-018: Escape cancels a drag in progress, as it cancels the
   * browser's native drag. The drag ends without a drop, so nothing moves;
   * the pointer still held is ignored until it lifts, and the key goes no
   * further, so it does not also close or undo something else.
   */
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!active || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    finish()
  }

  const onTouchMove = (event: TouchEvent): void => {
    if (active && event.cancelable) event.preventDefault()
  }

  const onContextMenu = (event: Event): void => {
    if (!active && !candidate?.armed) return
    event.preventDefault()
  }

  const onNativeDragStart = (event: DragEvent): void => {
    // Some mobile browsers also start a native long-press drag. Keep the
    // synthetic gesture authoritative so handlers do not run twice.
    if ((!active && !candidate) || !event.isTrusted) return
    event.preventDefault()
    event.stopPropagation()
  }

  const onClick = (event: MouseEvent): void => {
    const suppressed = suppressedClick
    if (!suppressed) return
    suppressedClick = null
    if (Date.now() >= suppressed.until) return
    const target = event.target
    if (
      target instanceof Node &&
      suppressed.target.contains(target)
    ) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointermove', onPointerMove, true)
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('pointercancel', onPointerCancel, true)
  document.addEventListener('touchmove', onTouchMove, { passive: false })
  document.addEventListener('contextmenu', onContextMenu, true)
  document.addEventListener('dragstart', onNativeDragStart, true)
  document.addEventListener('click', onClick, true)
  window.addEventListener('keydown', onKeyDown, true)

  return () => {
    clearCandidate()
    finish()
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('pointercancel', onPointerCancel, true)
    document.removeEventListener('touchmove', onTouchMove)
    document.removeEventListener('contextmenu', onContextMenu, true)
    document.removeEventListener('dragstart', onNativeDragStart, true)
    document.removeEventListener('click', onClick, true)
    window.removeEventListener('keydown', onKeyDown, true)
  }
}
