export type FloatingPlacement =
  | 'bottom-start'
  | 'bottom-end'
  | 'bottom-center'
  | 'top-start'
  | 'top-end'
  | 'top-center'
  | 'right-start'
  | 'left-start'

export interface FloatingPoint {
  x: number
  y: number
  right?: number
}

export interface FloatingPanelOptions {
  width?: 'anchor' | 'panel' | 'auto'
  minWidth?: number
  placement?: FloatingPlacement
  gap?: number
  margin?: number

  avoidTopbar?: boolean

  bounds?: () => DOMRect | null

  sync?: boolean
}

export interface FloatingPanelHandle {
  refresh(): void
  destroy(): void
}

export interface FloatingViewport {
  left: number
  top: number
  width: number
  height: number
  minTop: number
}

export interface FloatingCoords {
  left: number
  top: number
  maxHeight: number
  maxWidth: number
  width?: number
  flippedBlock: boolean
  flippedInline: boolean
}

const DEFAULT_MARGIN = 10
const DEFAULT_GAP = 6

export function topbarMinTop(
  viewportTop = 0,
  margin = DEFAULT_MARGIN,
  anchor?: HTMLElement | null,
): number {
  let minTop = viewportTop + margin
  if (typeof document === 'undefined' || anchor?.closest('.topbar')) {
    return minTop
  }
  const topbar = document.querySelector<HTMLElement>('.topbar')
  const barRect = topbar?.getBoundingClientRect()
  if (
    barRect &&
    barRect.height > 0 &&
    barRect.bottom > viewportTop &&
    barRect.top >= viewportTop - 4 &&
    barRect.top <= viewportTop + 48
  ) {
    minTop = Math.max(minTop, Math.ceil(barRect.bottom) + 4)
  }
  return minTop
}

function readFloatingViewport(
  margin: number,
  avoidTopbar: boolean,
  anchor: HTMLElement | null,
  boundsRect?: DOMRect | null,
): FloatingViewport {
  const vv = typeof window !== 'undefined' ? window.visualViewport : null
  let left = vv?.offsetLeft ?? 0
  let top = vv?.offsetTop ?? 0
  let width =
    vv?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1024)
  let height =
    vv?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 768)

  if (boundsRect && boundsRect.width > 0 && boundsRect.height > 0) {
    const right = Math.min(left + width, boundsRect.right)
    const bottom = Math.min(top + height, boundsRect.bottom)
    left = Math.max(left, boundsRect.left)
    top = Math.max(top, boundsRect.top)
    width = Math.max(0, right - left)
    height = Math.max(0, bottom - top)
  }

  const minTop = avoidTopbar ? topbarMinTop(top, margin, anchor) : top + margin

  return { left, top, width, height, minTop }
}

export function computeFloatingCoords(
  anchorRect: Pick<
    DOMRect,
    'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'
  >,
  panelWidth: number,
  panelHeight: number,
  viewport: FloatingViewport,
  options: Pick<
    FloatingPanelOptions,
    'width' | 'minWidth' | 'placement' | 'gap' | 'margin'
  > = {},
): FloatingCoords {
  const margin = options.margin ?? DEFAULT_MARGIN
  const gap = options.gap ?? DEFAULT_GAP
  const placement = options.placement ?? 'bottom-start'

  const minLeft = viewport.left + margin
  const maxRight = viewport.left + viewport.width - margin
  const minTop = viewport.minTop
  const maxBottom = viewport.top + viewport.height - margin
  const availableWidth = Math.max(0, maxRight - minLeft)
  const availableHeight = Math.max(0, maxBottom - minTop)

  let explicitWidth: number | undefined
  let effectiveWidth: number
  if (options.width === 'anchor') {
    explicitWidth = Math.min(anchorRect.width, availableWidth)
    effectiveWidth = explicitWidth
  } else if (options.width === 'panel') {
    explicitWidth = Math.min(
      Math.max(panelWidth, options.minWidth ?? 300),
      availableWidth,
    )
    effectiveWidth = explicitWidth
  } else {
    effectiveWidth = Math.min(
      Math.max(panelWidth, options.minWidth ?? 0),
      availableWidth,
    )
  }

  const MIN_ANCHORED_HEIGHT = 180
  let left = anchorRect.left
  let top = anchorRect.bottom + gap
  let flippedBlock = false
  let flippedInline = false
  let resolvedMaxHeight = availableHeight

  if (placement === 'right-start' || placement === 'left-start') {
    const effectiveHeight = Math.min(panelHeight, availableHeight)
    const tryRight = anchorRect.right + gap
    const tryLeft = anchorRect.left - effectiveWidth - gap
    if (placement === 'right-start') {
      if (tryRight + effectiveWidth <= maxRight || tryLeft < minLeft) {
        left = tryRight
      } else {
        left = tryLeft
        flippedInline = true
      }
    } else {
      if (tryLeft >= minLeft || tryRight + effectiveWidth > maxRight) {
        left = tryLeft
      } else {
        left = tryRight
        flippedInline = true
      }
    }
    top = anchorRect.top
    if (top + effectiveHeight > maxBottom) {
      top = anchorRect.bottom - effectiveHeight
      flippedBlock = true
    }
    top = Math.max(minTop, Math.min(top, maxBottom - effectiveHeight))
  } else {
    const wantsTop = placement.startsWith('top-')
    const belowTop = anchorRect.bottom + gap
    const clampedBelowTop = Math.max(minTop, belowTop)
    const spaceBelow = Math.max(0, maxBottom - clampedBelowTop)
    const clampedAboveBottom = Math.min(maxBottom, anchorRect.top - gap)
    const spaceAbove = Math.max(0, clampedAboveBottom - minTop)

    if (wantsTop) {
      if (panelHeight <= spaceAbove) {
        top = clampedAboveBottom - panelHeight
        resolvedMaxHeight = spaceAbove
      } else if (panelHeight <= spaceBelow) {
        top = clampedBelowTop
        flippedBlock = true
        resolvedMaxHeight = spaceBelow
      } else if (
        spaceAbove >= MIN_ANCHORED_HEIGHT &&
        spaceAbove >= spaceBelow
      ) {
        resolvedMaxHeight = spaceAbove
        top = clampedAboveBottom - Math.min(panelHeight, resolvedMaxHeight)
      } else if (spaceBelow >= MIN_ANCHORED_HEIGHT) {
        flippedBlock = true
        resolvedMaxHeight = spaceBelow
        top = clampedBelowTop
      } else {
        const effectiveHeight = Math.min(panelHeight, availableHeight)
        top = Math.max(
          minTop,
          Math.min(anchorRect.top - effectiveHeight - gap, maxBottom - effectiveHeight),
        )
      }
    } else {
      if (panelHeight <= spaceBelow) {
        top = clampedBelowTop
        resolvedMaxHeight = spaceBelow
      } else if (panelHeight <= spaceAbove) {
        top = clampedAboveBottom - panelHeight
        flippedBlock = true
        resolvedMaxHeight = spaceAbove
      } else if (
        spaceBelow >= MIN_ANCHORED_HEIGHT &&
        spaceBelow >= spaceAbove
      ) {
        resolvedMaxHeight = spaceBelow
        top = clampedBelowTop
      } else if (spaceAbove >= MIN_ANCHORED_HEIGHT) {
        flippedBlock = true
        resolvedMaxHeight = spaceAbove
        top = clampedAboveBottom - Math.min(panelHeight, resolvedMaxHeight)
      } else {
        const effectiveHeight = Math.min(panelHeight, availableHeight)
        top = Math.max(
          minTop,
          Math.min(belowTop, maxBottom - effectiveHeight),
        )
      }
    }

    const clampedHeight = Math.min(panelHeight, resolvedMaxHeight)
    top = Math.max(minTop, Math.min(top, maxBottom - clampedHeight))

    if (placement.endsWith('-end')) {
      const endLeft = anchorRect.right - effectiveWidth
      const startLeft = anchorRect.left
      if (endLeft >= minLeft || startLeft + effectiveWidth > maxRight) {
        left = endLeft
      } else {
        left = startLeft
        flippedInline = true
      }
    } else if (placement.endsWith('-center')) {
      left = anchorRect.left + (anchorRect.width - effectiveWidth) / 2
    } else {
      const startLeft = anchorRect.left
      const endLeft = anchorRect.right - effectiveWidth
      if (startLeft + effectiveWidth <= maxRight || endLeft < minLeft) {
        left = startLeft
      } else {
        left = endLeft
        flippedInline = true
      }
    }
  }

  left = Math.max(minLeft, Math.min(left, maxRight - effectiveWidth))

  return {
    left: Math.round(left),
    top: Math.round(top),
    maxHeight: Math.max(80, Math.floor(resolvedMaxHeight)),
    maxWidth: Math.max(120, Math.floor(availableWidth)),
    ...(explicitWidth !== undefined
      ? { width: Math.round(explicitWidth) }
      : {}),
    flippedBlock,
    flippedInline,
  }
}

function createPositionedTracker(
  node: HTMLElement,
  resolveAnchor: () => {
    rect: Pick<
      DOMRect,
      'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'
    >
    element: HTMLElement | null
    placementOverride?: FloatingPlacement
  } | null,
  options: FloatingPanelOptions,
): FloatingPanelHandle {
  let frame = 0
  const sync = options.sync === true
  if (!sync) {
    node.style.visibility = 'hidden'
  }

  const update = () => {
    const resolved = resolveAnchor()
    if (!resolved) return
    const margin = options.margin ?? DEFAULT_MARGIN
    const viewport = readFloatingViewport(
      margin,
      options.avoidTopbar !== false,
      resolved.element,
      options.bounds?.() ?? null,
    )
    const coords = computeFloatingCoords(
      resolved.rect,
      node.offsetWidth,
      node.offsetHeight,
      viewport,
      {
        ...options,
        placement: resolved.placementOverride ?? options.placement,
      },
    )
    node.style.left = `${coords.left}px`
    node.style.top = `${coords.top}px`
    node.style.right = ''
    node.style.bottom = ''
    if (coords.width !== undefined) {
      node.style.width = `${coords.width}px`
    }
    node.style.maxHeight = `${coords.maxHeight}px`
    node.style.maxWidth = `${coords.maxWidth}px`
    node.style.visibility = ''
  }

  const schedule = () => {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => {
      frame = 0
      update()
    })
  }

  const observer =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
  observer?.observe(node)
  if (sync) {
    update()
    schedule()
  } else {
    schedule()
  }
  window.addEventListener('scroll', schedule, true)
  window.addEventListener('resize', schedule)
  const vv = window.visualViewport
  vv?.addEventListener('resize', schedule)
  vv?.addEventListener('scroll', schedule)

  return {
    refresh: () => {
      if (sync) update()
      schedule()
    },
    destroy() {
      if (frame !== 0) cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      vv?.removeEventListener('resize', schedule)
      vv?.removeEventListener('scroll', schedule)
    },
  }
}

export function positionFloatingPanel(
  node: HTMLElement,
  getAnchor: () => HTMLElement | null,
  options: FloatingPanelOptions = {},
): FloatingPanelHandle {
  const effectiveOptions: FloatingPanelOptions = {
    width: options.width ?? 'panel',
    ...options,
  }
  let lastValidRect: Pick<
    DOMRect,
    'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'
  > | null = null
  return createPositionedTracker(
    node,
    () => {
      const anchor = getAnchor()
      if (!anchor?.isConnected) {
        return lastValidRect ? { rect: lastValidRect, element: null } : null
      }
      if (
        typeof getComputedStyle === 'function' &&
        getComputedStyle(anchor).display === 'none'
      ) {
        return lastValidRect ? { rect: lastValidRect, element: null } : null
      }
      const rect = anchor.getBoundingClientRect()
      if (rect.width > 0 || rect.height > 0) {
        lastValidRect = {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        }
        return {
          rect: lastValidRect,
          element: anchor,
        }
      }
      if (lastValidRect) {
        return { rect: lastValidRect, element: null }
      }
      return {
        rect,
        element: anchor,
      }
    },
    effectiveOptions,
  )
}

export function positionFloatingRect(
  node: HTMLElement,
  getRect: () => Pick<
    DOMRect,
    'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'
  > | null,
  options: FloatingPanelOptions = {},
): FloatingPanelHandle {
  const effectiveOptions: FloatingPanelOptions = {
    width: options.width ?? 'auto',
    ...options,
  }
  return createPositionedTracker(
    node,
    () => {
      const rect = getRect()
      if (!rect) return null
      return {
        rect,
        element: null,
      }
    },
    effectiveOptions,
  )
}

export function positionFloatingPoint(
  node: HTMLElement,
  getPoint: () => FloatingPoint | null,
  options: FloatingPanelOptions = {},
): FloatingPanelHandle {
  const effectiveOptions: FloatingPanelOptions = {
    width: options.width ?? 'auto',
    gap: options.gap ?? 0,
    ...options,
  }
  return createPositionedTracker(
    node,
    () => {
      const pt = getPoint()
      if (!pt) return null
      if (pt.right !== undefined) {
        const rightEdge = window.innerWidth - pt.right
        return {
          rect: {
            left: rightEdge,
            right: rightEdge,
            top: pt.y,
            bottom: pt.y,
            width: 0,
            height: 0,
          },
          element: null,
          placementOverride: options.placement ?? 'bottom-end',
        }
      }
      return {
        rect: {
          left: pt.x,
          right: pt.x,
          top: pt.y,
          bottom: pt.y,
          width: 0,
          height: 0,
        },
        element: null,
      }
    },
    effectiveOptions,
  )
}
