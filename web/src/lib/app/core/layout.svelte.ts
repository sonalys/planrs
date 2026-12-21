import { untrack } from 'svelte'
import { cacheJson, readJson } from '@/lib/api/offline'
import {
  popOverlayHistory,
  pushOverlayHistory,
} from '@/lib/navigation/overlayHistory'

const SIDEBAR_DEFAULT_WIDTH = 260

const SIDEBAR_MIN_WIDTH = 200

const SIDEBAR_MAX_WIDTH = 520

const SIDEBAR_MOBILE_BREAKPOINT = 860

let mobileSidebarOverlayToken: number | null = null

export function setMobileSidebarOpen(open: boolean): void {
  if (open) {
    layoutState.mobileSidebarOpen = true
    if (!isMobileViewport() || mobileSidebarOverlayToken !== null) return
    mobileSidebarOverlayToken = pushOverlayHistory(() => {
      mobileSidebarOverlayToken = null
      layoutState.mobileSidebarOpen = false
    })
    return
  }
  layoutState.mobileSidebarOpen = false
  const token = mobileSidebarOverlayToken
  mobileSidebarOverlayToken = null
  popOverlayHistory(token)
}

export function toggleMobileSidebar(): void {
  setMobileSidebarOpen(!layoutState.mobileSidebarOpen)
}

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
  } catch {}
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
  } catch {}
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
  if (opening) setMobileSidebarOpen(false)
  layoutState.tocOpen = next
  if (!isMobileViewport()) cacheJson('tocOpen', next)
}

export function toggleContents(): void {
  setContentsOpen(!layoutState.tocOpen)
}

export function noteContentsState(state: {
  open: boolean
  available: boolean
}): void {
  const opening = state.open && !untrack(() => layoutState.tocOpen)
  if (opening) setMobileSidebarOpen(false)
  layoutState.tocOpen = state.open
  layoutState.tocAvailable = state.available
}

export function handleWindowResize(): void {
  if (
    window.innerWidth > SIDEBAR_MOBILE_BREAKPOINT &&
    layoutState.mobileSidebarOpen
  ) {
    setMobileSidebarOpen(false)
  }
}
