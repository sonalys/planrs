type Axis = 'x' | 'y'

function canScroll(element: HTMLElement, axis: Axis, delta: number): boolean {
  const position = axis === 'y' ? element.scrollTop : element.scrollLeft
  const limit =
    axis === 'y'
      ? element.scrollHeight - element.clientHeight
      : element.scrollWidth - element.clientWidth
  if (limit < 1) return false
  return delta < 0 ? position > 0 : position < limit - 1
}

/**
 * FR-CANVAS-181, FR-CANVAS-182: a wheel turned over a block object's content
 * that can still scroll that way scrolls the content and never reaches the
 * canvas, so the canvas does not pan or zoom under it. A Ctrl or Meta wheel
 * (a pinch) and a wheel the content cannot take still go to the canvas.
 */
export function keepWheelInContent(node: HTMLElement) {
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) return
    // Some browsers report a Shift+wheel as a vertical turn with Shift held.
    const sideways = event.shiftKey && event.deltaX === 0
    const x = sideways ? event.deltaY : event.deltaX
    const y = sideways ? 0 : event.deltaY
    if (
      (y !== 0 && canScroll(node, 'y', y)) ||
      (x !== 0 && canScroll(node, 'x', x))
    ) {
      event.stopPropagation()
    }
  }
  node.addEventListener('wheel', onWheel, { passive: true })
  return {
    destroy() {
      node.removeEventListener('wheel', onWheel)
    },
  }
}

/**
 * DR-0056: a panel a block's content opens (the checklist entry editor) is
 * placed against the window with fixed positioning. Inside the canvas's
 * scaled world that would place it against the world instead, so the
 * element is lifted into the top layer, where it is drawn against the
 * window again. Without the Popover API it stays where it is.
 */
export function liftToTopLayer(node: HTMLElement) {
  if (typeof node.showPopover !== 'function') return {}
  node.setAttribute('popover', 'manual')
  try {
    node.showPopover()
  } catch {
    node.removeAttribute('popover')
  }
  return {}
}
