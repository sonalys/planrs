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

export function keepWheelInContent(node: HTMLElement) {
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) return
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
