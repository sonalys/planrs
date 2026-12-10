import { untrack } from 'svelte'
import { cacheJson, readJson } from '@/lib/api/offline'

const SIDEBAR_DEFAULT_WIDTH = 260

const SIDEBAR_MIN_WIDTH = 200

const SIDEBAR_MAX_WIDTH = 520

const SIDEBAR_MOBILE_BREAKPOINT = 860

function isMobileViewport(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(`(max-width: ${SIDEBAR_MOBILE_BREAKPOINT}px)`).matches
  )
}

function initialTocOpen(): boolean {
  if (typeof window === 'undefined') return false
  if (isMobileViewport()) return false
  return readJson<boolean>('tocOpen', false)
}

class LayoutState {
  sidebarWidth = $state(
    clampSidebarWidth(readJson<number>('sidebarWidth', SIDEBAR_DEFAULT_WIDTH)),
  )
  sidebarResizing = $state(false)
  mobileSidebarOpen = $state(false)
  tocOpen = $state(initialTocOpen())
  tocAvailable = $state(false)
  // Firefox cancels an in-progress text selection when the route hash changes
  // mid-gesture. Focus arrives on pointer-down, so hold the hash update until
  // the pointer is released.
  pointerGestureActive = $state(false)
}

export const layoutState = new LayoutState()

let sidebarResizeStartX = 0

let sidebarResizeStartWidth = SIDEBAR_DEFAULT_WIDTH

function clampSidebarWidth(width: number): number {
  const max =
    typeof window === 'undefined'
      ? SIDEBAR_MAX_WIDTH
      : Math.max(
          SIDEBAR_MIN_WIDTH,
          Math.min(SIDEBAR_MAX_WIDTH, Math.floor(window.innerWidth / 2)),
        )
  return Math.round(Math.max(SIDEBAR_MIN_WIDTH, Math.min(width, max)))
}

function persistSidebarWidth(): void {
  cacheJson('sidebarWidth', layoutState.sidebarWidth)
}

export function beginSidebarResize(event: PointerEvent): void {
  if (window.innerWidth <= SIDEBAR_MOBILE_BREAKPOINT) return
  event.preventDefault()
  layoutState.sidebarResizing = true
  sidebarResizeStartX = event.clientX
  const sidebar = document.querySelector<HTMLElement>('.sidebar')
  sidebarResizeStartWidth =
    sidebar?.getBoundingClientRect().width ?? layoutState.sidebarWidth
  const target = event.currentTarget as HTMLElement
  try {
    target.setPointerCapture(event.pointerId)
  } catch {
    // Pointer capture is best-effort; resizing still works over the handle.
  }
}

export function moveSidebarResize(event: PointerEvent): void {
  if (!layoutState.sidebarResizing) return
  layoutState.sidebarWidth = clampSidebarWidth(
    sidebarResizeStartWidth + event.clientX - sidebarResizeStartX,
  )
}

export function endSidebarResize(event: PointerEvent): void {
  if (!layoutState.sidebarResizing) return
  layoutState.sidebarResizing = false
  try {
    ;(event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId)
  } catch {
    // The pointer may already have been released.
  }
  persistSidebarWidth()
}

export function resetSidebarWidth(): void {
  layoutState.sidebarWidth = clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
  persistSidebarWidth()
}

export function handleSidebarResizeKeydown(event: KeyboardEvent): void {
  if (
    event.key !== 'ArrowLeft' &&
    event.key !== 'ArrowRight' &&
    event.key !== 'Home'
  ) {
    return
  }
  event.preventDefault()
  if (event.key === 'Home') {
    resetSidebarWidth()
    return
  }
  const step = event.shiftKey ? 32 : 8
  layoutState.sidebarWidth = clampSidebarWidth(
    layoutState.sidebarWidth + (event.key === 'ArrowRight' ? step : -step),
  )
  persistSidebarWidth()
}

export function setContentsOpen(next: boolean): void {
  const opening = next && !untrack(() => layoutState.tocOpen)
  if (opening) layoutState.mobileSidebarOpen = false
  layoutState.tocOpen = next
  if (!isMobileViewport()) cacheJson('tocOpen', next)
}

export function toggleContents(): void {
  setContentsOpen(!layoutState.tocOpen)
}

/**
 * Record what the contents panel reports. FR-SECTION-104: on a narrow screen
 * the sidebar and the contents are both drawers, and the one opened last
 * stays, so the contents opening closes the sidebar. (The sidebar opening
 * closes the contents in `PageToc.svelte`.)
 */
export function noteContentsState(state: {
  open: boolean
  available: boolean
}): void {
  // Read without tracking: the panel reports from inside its own effect.
  const opening = state.open && !untrack(() => layoutState.tocOpen)
  if (opening) layoutState.mobileSidebarOpen = false
  layoutState.tocOpen = state.open
  layoutState.tocAvailable = state.available
}

export function handleWindowResize(): void {
  if (
    window.innerWidth > SIDEBAR_MOBILE_BREAKPOINT &&
    layoutState.mobileSidebarOpen
  ) {
    layoutState.mobileSidebarOpen = false
  }
}
