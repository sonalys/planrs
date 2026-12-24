export interface GeckoViewportRepaintOptions {
  userAgent?: string
  coarsePointer?: boolean
  settleDelayMs?: number
}

const EXPAND_THRESHOLD_PX = 32
const DEFAULT_SETTLE_DELAY_MS = 240
const REPAINT_MAIN_BG = 'rgba(0, 0, 0, 0.004)'
const REPAINT_BACKDROP_OPACITY = '0.999'

export function isMobileGeckoBrowser(
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  coarsePointer = typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches,
): boolean {
  if (!/Gecko\//i.test(userAgent)) return false
  if (/Chrome|Chromium|Edg|OPR|AppleWebKit/i.test(userAgent)) return false
  return /(Android|Mobile|Tablet)/i.test(userAgent) || coarsePointer
}

export function installGeckoViewportRepaint(
  options?: GeckoViewportRepaintOptions,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }
  const viewport = window.visualViewport
  if (!viewport) return () => {}
  if (!isMobileGeckoBrowser(options?.userAgent, options?.coarsePointer)) {
    return () => {}
  }

  const activeViewport: VisualViewport = viewport
  const settleDelayMs = options?.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS
  let destroyed = false
  let minHeight = activeViewport.height
  let lastWidth = activeViewport.width
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let frame1 = 0
  let frame2 = 0
  let activeMain: HTMLElement | null = null
  let savedMainBg: string | null = null
  let activeBackdrop: HTMLElement | null = null
  let savedBackdropOpacity: string | null = null

  function clearFrames(): void {
    if (frame1 !== 0) {
      cancelAnimationFrame(frame1)
      frame1 = 0
    }
    if (frame2 !== 0) {
      cancelAnimationFrame(frame2)
      frame2 = 0
    }
  }

  function restoreStyles(): void {
    if (activeMain !== null) {
      activeMain.style.backgroundColor = savedMainBg ?? ''
      activeMain = null
      savedMainBg = null
    }
    if (activeBackdrop !== null) {
      activeBackdrop.style.opacity = savedBackdropOpacity ?? ''
      activeBackdrop = null
      savedBackdropOpacity = null
    }
  }

  function clearSettleTimer(): void {
    if (settleTimer !== null) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
  }

  function runRepaint(): void {
    if (destroyed) return
    clearFrames()
    restoreStyles()
    frame1 = requestAnimationFrame(() => {
      frame1 = 0
      if (destroyed) return
      const main = document.querySelector<HTMLElement>('.app-shell > .main')
      const backdrop = document.querySelector<HTMLElement>(
        '.app-shell > .main-backdrop',
      )
      if (!main && !backdrop) return
      if (main) {
        activeMain = main
        savedMainBg = main.style.backgroundColor
        main.style.backgroundColor = REPAINT_MAIN_BG
      }
      if (backdrop) {
        activeBackdrop = backdrop
        savedBackdropOpacity = backdrop.style.opacity
        backdrop.style.opacity = REPAINT_BACKDROP_OPACITY
      }
      frame2 = requestAnimationFrame(() => {
        frame2 = 0
        restoreStyles()
      })
    })
  }

  function scheduleRepaint(): void {
    if (destroyed) return
    runRepaint()
    clearSettleTimer()
    settleTimer = setTimeout(() => {
      settleTimer = null
      runRepaint()
    }, settleDelayMs)
  }

  function onViewportChange(): void {
    if (destroyed) return
    const width = activeViewport.width
    const height = activeViewport.height
    if (Math.abs(width - lastWidth) > 1) {
      lastWidth = width
      minHeight = height
      scheduleRepaint()
      return
    }
    if (height < minHeight) {
      minHeight = height
      return
    }
    if (height >= minHeight + EXPAND_THRESHOLD_PX) {
      minHeight = height
      scheduleRepaint()
    }
  }

  function onOrientationChange(): void {
    if (destroyed) return
    lastWidth = activeViewport.width
    minHeight = activeViewport.height
    scheduleRepaint()
  }

  activeViewport.addEventListener('resize', onViewportChange)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('orientationchange', onOrientationChange)

  return () => {
    if (destroyed) return
    destroyed = true
    clearSettleTimer()
    clearFrames()
    restoreStyles()
    activeViewport.removeEventListener('resize', onViewportChange)
    window.removeEventListener('resize', onViewportChange)
    window.removeEventListener('orientationchange', onOrientationChange)
  }
}
