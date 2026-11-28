export interface FloatingPanelOptions {
  /**
   * `anchor` keeps the panel as wide as its anchor; `panel` keeps at least the
   * panel's natural width. Both clamp to the viewport.
   */
  width?: 'anchor' | 'panel'
  minWidth?: number
}

export interface FloatingPanelHandle {
  refresh(): void
  destroy(): void
}

const MARGIN = 10
const GAP = 6

export function positionFloatingPanel(
  node: HTMLElement,
  getAnchor: () => HTMLElement | null,
  options: FloatingPanelOptions = {},
): FloatingPanelHandle {
  let frame = 0
  node.style.visibility = 'hidden'

  const update = () => {
    const anchor = getAnchor()
    if (!anchor) return
    const anchorRect = anchor.getBoundingClientRect()
    const availableWidth = window.innerWidth - MARGIN * 2
    const width =
      options.width === 'anchor'
        ? Math.min(anchorRect.width, availableWidth)
        : Math.min(
            Math.max(node.offsetWidth, options.minWidth ?? 300),
            availableWidth,
          )
    const height = Math.min(node.offsetHeight, window.innerHeight - MARGIN * 2)
    const left = Math.max(
      MARGIN,
      Math.min(anchorRect.left, window.innerWidth - width - MARGIN),
    )
    let top = anchorRect.bottom + GAP
    if (top + height > window.innerHeight - MARGIN) {
      top = anchorRect.top - height - GAP
    }
    top = Math.max(
      MARGIN,
      Math.min(top, window.innerHeight - height - MARGIN),
    )
    node.style.left = `${left}px`
    node.style.top = `${top}px`
    node.style.width = `${width}px`
    node.style.visibility = ''
  }

  const schedule = () => {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => {
      frame = 0
      update()
    })
  }

  const observer = new ResizeObserver(schedule)
  observer.observe(node)
  schedule()
  window.addEventListener('scroll', schedule, true)
  window.addEventListener('resize', schedule)

  return {
    refresh: schedule,
    destroy() {
      if (frame !== 0) cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
    },
  }
}
