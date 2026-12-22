import type { Viewport } from '@/lib/models/canvas/canvas'

export type CanvasCtx =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D

export interface CanvasSurfaceSize {
  width: number
  height: number
  dpr: number
  devicePixelWidth?: number
  devicePixelHeight?: number
}

export interface CanvasSurfaceSyncResult {
  changed: boolean
  resized: boolean
  pixelWidth: number
  pixelHeight: number
}

export interface CanvasScreenBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export interface OffscreenSurface {
  canvas: OffscreenCanvas | HTMLCanvasElement
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
}

export interface ObserveCanvasSurfaceOptions {
  canvas: HTMLCanvasElement
  host: HTMLElement
  visibilityTarget?: HTMLElement | null
  contentVisibilityTarget?: HTMLElement | null
  onResize: (size: CanvasSurfaceSize) => void
  onThemeChange?: () => void
  onFontLoad?: () => void
  onVisibilityChange?: (hidden: boolean) => void
  onIntersectingChange?: (intersecting: boolean) => void
  onContentVisibilityChange?: (skipped: boolean) => void
  observeWindowResize?: boolean
}

export interface CanvasSurfaceObserverHandle {
  syncSizeNow: () => void
  destroy: () => void
}

export interface CanvasHeroExpandToggleOptions {
  slot: HTMLElement | null
  target: HTMLElement | null
  expanded: boolean
  isDestroyed: () => boolean
  setExpanded: (expanded: boolean) => void
  afterLayout: () => Promise<void>
  collapsedBorderRadius?: string
  onBeforeToggle?: () => void
  onAfterEnterLayout?: () => void
  onAfterEnterFinish?: () => void
  onAfterExitLayout?: () => void
  onFinally?: () => void
}

export interface CanvasHeroExpander {
  toggle: (options: CanvasHeroExpandToggleOptions) => Promise<void>
  isAnimating: () => boolean
  destroy: () => void
}

const HERO_EXPAND_TIMING: KeyframeAnimationOptions = {
  duration: 280,
  easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
}

function readHeroBorderRadius(
  target: HTMLElement | null,
  fallback: string,
): string {
  if (!target || typeof getComputedStyle !== 'function') return fallback
  const value = getComputedStyle(target).borderRadius.trim()
  if (!value || value === '0px') return fallback
  return value
}

function hasMeasurableRect(rect: DOMRect | undefined): rect is DOMRect {
  return Boolean(rect && rect.width > 0 && rect.height > 0)
}

export function createCanvasHeroExpander(): CanvasHeroExpander {
  let animating = false
  let activeAnimation: Animation | null = null
  let savedRect: DOMRect | null = null
  let savedBorderRadius = '8px'

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
  }

  function destroy(): void {
    if (activeAnimation) {
      try {
        activeAnimation.cancel()
      } catch {}
      activeAnimation = null
    }
    animating = false
    savedRect = null
  }

  async function toggle(
    options: CanvasHeroExpandToggleOptions,
  ): Promise<void> {
    if (animating) return
    const {
      slot,
      target,
      expanded,
      isDestroyed,
      setExpanded,
      afterLayout,
      collapsedBorderRadius = '8px',
      onBeforeToggle,
      onAfterEnterLayout,
      onAfterEnterFinish,
      onAfterExitLayout,
      onFinally,
    } = options

    const liveSlotRect = slot?.getBoundingClientRect()
    const liveTargetRect = !expanded ? target?.getBoundingClientRect() : undefined
    const place = hasMeasurableRect(liveSlotRect)
      ? liveSlotRect
      : hasMeasurableRect(liveTargetRect)
        ? liveTargetRect
        : savedRect

    if (!expanded) {
      savedRect = place ?? null
      savedBorderRadius = readHeroBorderRadius(target, collapsedBorderRadius)
    }

    const moves =
      place !== null &&
      target !== null &&
      typeof target.animate === 'function' &&
      !prefersReducedMotion()

    const radius = savedBorderRadius || collapsedBorderRadius
    const inPlace: Keyframe = {
      top: `${place?.top ?? 0}px`,
      left: `${place?.left ?? 0}px`,
      width: `${place?.width ?? 0}px`,
      height: `${place?.height ?? 0}px`,
      borderRadius: radius,
    }
    const filling: Keyframe = {
      top: '0px',
      left: '0px',
      width: `${typeof window !== 'undefined' ? window.innerWidth : 0}px`,
      height: `${typeof window !== 'undefined' ? window.innerHeight : 0}px`,
      borderRadius: '0px',
    }

    onBeforeToggle?.()

    if (!expanded) {
      setExpanded(true)
      await afterLayout()
      if (isDestroyed()) return
      onAfterEnterLayout?.()
      if (moves && target) {
        animating = true
        const animation = target.animate([inPlace, filling], HERO_EXPAND_TIMING)
        activeAnimation = animation
        void animation.finished
          .catch(() => undefined)
          .finally(() => {
            if (activeAnimation === animation) activeAnimation = null
            animating = false
            if (!isDestroyed()) {
              onAfterEnterFinish?.()
            }
          })
      }
    } else {
      if (moves && target) {
        animating = true
        const animation = target.animate([filling, inPlace], HERO_EXPAND_TIMING)
        activeAnimation = animation
        try {
          await animation.finished
        } catch {
        } finally {
          if (activeAnimation === animation) activeAnimation = null
          animating = false
        }
      }
      if (isDestroyed()) return
      setExpanded(false)
      await afterLayout()
      if (isDestroyed()) return
      onAfterExitLayout?.()
    }

    onFinally?.()
  }

  return {
    toggle,
    isAnimating: () => animating,
    destroy,
  }
}

export function readDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1
  const dpr = window.devicePixelRatio
  return Number.isFinite(dpr) && dpr > 0 ? Math.max(1, Math.min(4, dpr)) : 1
}

export function createOffscreenSurface(
  pixelW: number,
  pixelH: number,
  alpha = false,
): OffscreenSurface | null {
  if (pixelW <= 0 || pixelH <= 0) return null
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(pixelW, pixelH)
      const ctx = canvas.getContext('2d', { alpha })
      if (ctx) return { canvas, ctx }
    }
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas')
      canvas.width = pixelW
      canvas.height = pixelH
      const ctx = canvas.getContext('2d', { alpha })
      if (ctx) return { canvas, ctx }
    }
  } catch {
    return null
  }
  return null
}

export function traceRoundedRect(
  ctx: CanvasCtx,
  x: number,
  y: number,
  w: number,
  h: number,
  radii: number | [number, number, number, number],
): void {
  ctx.beginPath()
  if (typeof radii === 'number') {
    const radius = Math.max(0, Math.min(radii, w / 2, h / 2))
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, w, h, radius)
      return
    }
    ctx.moveTo(x + radius, y)
    ctx.lineTo(x + w - radius, y)
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
    ctx.lineTo(x + w, y + h - radius)
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
    ctx.lineTo(x + radius, y + h)
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
    ctx.lineTo(x, y + radius)
    ctx.quadraticCurveTo(x, y, x + radius, y)
    ctx.closePath()
    return
  }
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radii)
    return
  }
  const [tl, tr, br, bl] = radii
  ctx.moveTo(x + tl, y)
  ctx.lineTo(x + w - tr, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + tr)
  ctx.lineTo(x + w, y + h - br)
  ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h)
  ctx.lineTo(x + bl, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - bl)
  ctx.lineTo(x, y + tl)
  ctx.quadraticCurveTo(x, y, x + tl, y)
  ctx.closePath()
}

export function alignStrokeCenter(coord: number, lineWidthPx: number): number {
  const rounded = Math.round(coord)
  return lineWidthPx % 2 === 1 ? rounded + 0.5 : rounded
}

export function setLetterSpacingIfSupported(
  ctx: CanvasCtx,
  spacing: string,
): void {
  const ext = ctx as CanvasCtx & { letterSpacing?: string }
  if ('letterSpacing' in ext) {
    ext.letterSpacing = spacing
  }
}

export function measureCenterBaselineOffset(
  ctx: CanvasCtx,
  font: string,
  sample: 'Mg' | 'H',
  cache: Map<string, number>,
): number {
  const key = `${font}\u0000${sample}`
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  ctx.font = font
  const m = ctx.measureText(sample)
  let offset: number
  if (
    sample === 'H' &&
    typeof m.actualBoundingBoxAscent === 'number' &&
    m.actualBoundingBoxAscent > 0
  ) {
    offset = m.actualBoundingBoxAscent * 0.5
  } else if (
    typeof m.fontBoundingBoxAscent === 'number' &&
    typeof m.fontBoundingBoxDescent === 'number' &&
    m.fontBoundingBoxAscent > 0
  ) {
    offset = (m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) * 0.5
  } else if (
    typeof m.actualBoundingBoxAscent === 'number' &&
    m.actualBoundingBoxAscent > 0
  ) {
    offset =
      (m.actualBoundingBoxAscent - (m.actualBoundingBoxDescent || 0)) * 0.5
  } else {
    offset = 4
  }
  if (cache.size > 256) cache.clear()
  cache.set(key, offset)
  return offset
}

export function observeCanvasSurface(
  options: ObserveCanvasSurfaceOptions,
): CanvasSurfaceObserverHandle {
  const {
    canvas,
    host,
    visibilityTarget,
    contentVisibilityTarget,
    onResize,
    onThemeChange,
    onFontLoad,
    onVisibilityChange,
    onIntersectingChange,
    onContentVisibilityChange,
    observeWindowResize = false,
  } = options

  let disposed = false
  let lastDpBox: {
    cssW: number
    cssH: number
    dpr: number
    pixelW: number
    pixelH: number
  } | null = null

  const measureAndNotify = (
    devicePixelWidth?: number,
    devicePixelHeight?: number,
  ): void => {
    if (disposed) return
    const cRect = canvas.getBoundingClientRect()
    const width =
      cRect.width > 0
        ? cRect.width
        : host.clientWidth || host.getBoundingClientRect().width
    const height =
      cRect.height > 0
        ? cRect.height
        : host.clientHeight || host.getBoundingClientRect().height
    const dpr = readDevicePixelRatio()
    const expectedW = width * dpr
    const expectedH = height * dpr
    let dpW =
      devicePixelWidth &&
      devicePixelWidth > 0 &&
      Math.abs(devicePixelWidth - expectedW) <= 2
        ? devicePixelWidth
        : undefined
    let dpH =
      devicePixelHeight &&
      devicePixelHeight > 0 &&
      Math.abs(devicePixelHeight - expectedH) <= 2
        ? devicePixelHeight
        : undefined
    if (dpW !== undefined && dpH !== undefined) {
      lastDpBox = { cssW: width, cssH: height, dpr, pixelW: dpW, pixelH: dpH }
    } else if (
      lastDpBox &&
      lastDpBox.dpr === dpr &&
      Math.abs(lastDpBox.cssW - width) < 0.01 &&
      Math.abs(lastDpBox.cssH - height) < 0.01
    ) {
      dpW = lastDpBox.pixelW
      dpH = lastDpBox.pixelH
    }
    onResize({
      width,
      height,
      dpr,
      devicePixelWidth: dpW,
      devicePixelHeight: dpH,
    })
  }

  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver((entries) => {
          const entry =
            Array.isArray(entries) && entries.length > 0
              ? entries[entries.length - 1]
              : undefined
          const dpBox = entry?.devicePixelContentBoxSize?.[0]
          if (dpBox && dpBox.inlineSize > 0 && dpBox.blockSize > 0) {
            measureAndNotify(dpBox.inlineSize, dpBox.blockSize)
          } else {
            measureAndNotify()
          }
        })
      : null
  if (resizeObserver) {
    try {
      resizeObserver.observe(canvas, { box: 'device-pixel-content-box' })
    } catch {
      resizeObserver.observe(canvas)
    }
  }

  let dprMediaQuery: MediaQueryList | null = null
  const handleDprChange = () => {
    lastDpBox = null
    measureAndNotify()
    watchDpr()
  }
  const watchDpr = () => {
    dprMediaQuery?.removeEventListener('change', handleDprChange)
    if (
      disposed ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      dprMediaQuery = null
      return
    }
    const current = readDevicePixelRatio()
    dprMediaQuery = window.matchMedia(`(resolution: ${current}dppx)`)
    dprMediaQuery.addEventListener('change', handleDprChange)
  }
  watchDpr()

  const handleWindowResize = () => {
    measureAndNotify()
  }
  if (observeWindowResize && typeof window !== 'undefined') {
    window.addEventListener('resize', handleWindowResize, { passive: true })
  }

  const handleFontLoad = () => {
    if (disposed) return
    if (onFontLoad) onFontLoad()
    else onThemeChange?.()
  }
  const fontSet = typeof document !== 'undefined' ? document.fonts : null
  if (onFontLoad || onThemeChange) {
    fontSet?.addEventListener?.('loadingdone', handleFontLoad)
  }

  const schemeQuery =
    onThemeChange &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
  const handleTheme = () => {
    if (!disposed) onThemeChange?.()
  }
  schemeQuery?.addEventListener('change', handleTheme)
  if (onThemeChange && typeof window !== 'undefined') {
    window.addEventListener('planrs:theme-change', handleTheme)
  }

  let rootObserver: MutationObserver | null = null
  let headObserver: MutationObserver | null = null
  if (
    onThemeChange &&
    typeof MutationObserver !== 'undefined' &&
    typeof document !== 'undefined'
  ) {
    rootObserver = new MutationObserver(handleTheme)
    rootObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class', 'data-theme'],
    })
    if (document.head) {
      headObserver = new MutationObserver((records) => {
        for (const rec of records) {
          if (
            rec.target instanceof HTMLMetaElement &&
            rec.target.name === 'color-scheme'
          ) {
            handleTheme()
            return
          }
          for (const node of [...rec.addedNodes, ...rec.removedNodes]) {
            if (
              node instanceof HTMLMetaElement &&
              node.name === 'color-scheme'
            ) {
              handleTheme()
              return
            }
          }
        }
      })
      headObserver.observe(document.head, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['content'],
      })
    }
  }

  const handleVisibility = () => {
    if (!disposed) {
      onVisibilityChange?.(
        typeof document !== 'undefined' ? Boolean(document.hidden) : false,
      )
    }
  }
  if (onVisibilityChange && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility)
  }

  const intersectionTarget = visibilityTarget ?? host
  const intersectionObserver =
    onIntersectingChange &&
    intersectionTarget &&
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          if (disposed) return
          const entry =
            Array.isArray(entries) && entries.length > 0
              ? entries[entries.length - 1]
              : undefined
          if (entry) onIntersectingChange(entry.isIntersecting)
        })
      : null
  if (intersectionObserver && intersectionTarget) {
    intersectionObserver.observe(intersectionTarget)
  }

  const cvTarget = contentVisibilityTarget ?? null
  const handleCv = (event: Event) => {
    if (disposed) return
    const skipped = (event as Event & { skipped?: boolean }).skipped
    onContentVisibilityChange?.(Boolean(skipped))
  }
  if (onContentVisibilityChange && cvTarget) {
    cvTarget.addEventListener('contentvisibilityautostatechange', handleCv)
  }

  return {
    syncSizeNow: () => measureAndNotify(),
    destroy: () => {
      disposed = true
      resizeObserver?.disconnect()
      dprMediaQuery?.removeEventListener('change', handleDprChange)
      dprMediaQuery = null
      if (observeWindowResize && typeof window !== 'undefined') {
        window.removeEventListener('resize', handleWindowResize)
      }
      if (onFontLoad || onThemeChange) {
        fontSet?.removeEventListener?.('loadingdone', handleFontLoad)
      }
      schemeQuery?.removeEventListener('change', handleTheme)
      if (onThemeChange && typeof window !== 'undefined') {
        window.removeEventListener('planrs:theme-change', handleTheme)
      }
      rootObserver?.disconnect()
      headObserver?.disconnect()
      if (onVisibilityChange && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
      intersectionObserver?.disconnect()
      if (onContentVisibilityChange && cvTarget) {
        cvTarget.removeEventListener(
          'contentvisibilityautostatechange',
          handleCv,
        )
      }
    },
  }
}

export abstract class CanvasSurfaceEngine {
  protected readonly canvas: HTMLCanvasElement
  protected ctx: CanvasRenderingContext2D | null
  protected readonly hostEl: HTMLElement | null
  protected width: number
  protected height: number
  protected pixelWidth: number
  protected pixelHeight: number
  protected dpr = 1
  protected scaleX = 1
  protected scaleY = 1
  protected paused = false
  protected rafId: number | null = null

  constructor(
    canvas: HTMLCanvasElement,
    hostEl: HTMLElement | null,
    options: {
      alpha?: boolean
      initialWidth?: number
      initialHeight?: number
    } = {},
  ) {
    this.canvas = canvas
    this.hostEl = hostEl
    this.width = options.initialWidth ?? 1
    this.height = options.initialHeight ?? 1
    this.pixelWidth = this.width
    this.pixelHeight = this.height
    const isJsdom =
      typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)
    let ctx: CanvasRenderingContext2D | null = null
    if (!isJsdom && typeof canvas.getContext === 'function') {
      try {
        ctx = canvas.getContext('2d', { alpha: options.alpha ?? false })
      } catch {
        ctx = null
      }
    }
    this.ctx = ctx
  }

  protected syncSurfaceMetrics(
    width: number,
    height: number,
    dpr: number,
    devicePixelW?: number,
    devicePixelH?: number,
  ): CanvasSurfaceSyncResult {
    const safeW = Math.max(1, width)
    const safeH = Math.max(1, height)
    const safeDpr = Math.max(1, Math.min(4, dpr || 1))
    const expectedW = safeW * safeDpr
    const expectedH = safeH * safeDpr
    const pixelW =
      devicePixelW &&
      devicePixelW > 0 &&
      Math.abs(devicePixelW - expectedW) <= 2
        ? Math.round(devicePixelW)
        : Math.max(1, Math.round(expectedW))
    const pixelH =
      devicePixelH &&
      devicePixelH > 0 &&
      Math.abs(devicePixelH - expectedH) <= 2
        ? Math.round(devicePixelH)
        : Math.max(1, Math.round(expectedH))
    const resized =
      this.canvas.width !== pixelW || this.canvas.height !== pixelH
    const changed =
      Math.abs(safeW - this.width) > 0.01 ||
      Math.abs(safeH - this.height) > 0.01 ||
      safeDpr !== this.dpr ||
      pixelW !== this.pixelWidth ||
      pixelH !== this.pixelHeight ||
      resized

    this.width = safeW
    this.height = safeH
    this.pixelWidth = pixelW
    this.pixelHeight = pixelH
    this.dpr = safeDpr
    this.scaleX = pixelW / safeW
    this.scaleY = pixelH / safeH

    if (resized) {
      this.canvas.width = pixelW
      this.canvas.height = pixelH
    }

    return {
      changed,
      resized,
      pixelWidth: pixelW,
      pixelHeight: pixelH,
    }
  }

  protected syncAuxiliaryCanvas(auxCanvas: HTMLCanvasElement): boolean {
    if (
      auxCanvas.width !== this.pixelWidth ||
      auxCanvas.height !== this.pixelHeight
    ) {
      auxCanvas.width = this.pixelWidth
      auxCanvas.height = this.pixelHeight
      return true
    }
    return false
  }

  protected cancelScheduledFrame(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
  }

  protected scheduleFrame(render: () => void): void {
    if (this.paused || !this.ctx) return
    if (this.rafId !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      render()
      return
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null
      render()
    })
  }

  protected flushFrame(render: () => void): void {
    this.cancelScheduledFrame()
    render()
  }

  protected hairlinePx(): number {
    return Math.max(1, Math.round(this.scaleX))
  }

  protected snappedOrigin(viewport: Viewport): { ox: number; oy: number } {
    return {
      ox: Math.round(viewport.x * this.scaleX),
      oy: Math.round(viewport.y * this.scaleY),
    }
  }

  protected applyCssTransform(ctx: CanvasRenderingContext2D): void {
    ctx.setTransform(this.scaleX, 0, 0, this.scaleY, 0, 0)
  }

  protected applyWorldTransform(
    ctx: CanvasRenderingContext2D,
    viewport: Viewport,
  ): void {
    const { ox, oy } = this.snappedOrigin(viewport)
    ctx.setTransform(
      viewport.zoom * this.scaleX,
      0,
      0,
      viewport.zoom * this.scaleY,
      ox,
      oy,
    )
  }

  protected panBlitDelta(
    from: Viewport,
    to: Viewport,
  ): { dxPx: number; dyPx: number; dxCss: number; dyCss: number } {
    const fromO = this.snappedOrigin(from)
    const toO = this.snappedOrigin(to)
    const dxPx = toO.ox - fromO.ox
    const dyPx = toO.oy - fromO.oy
    return {
      dxPx,
      dyPx,
      dxCss: dxPx / this.scaleX,
      dyCss: dyPx / this.scaleY,
    }
  }

  protected screenBoxToDeviceRect(
    box: CanvasScreenBox,
    maxPixelW = this.pixelWidth,
    maxPixelH = this.pixelHeight,
  ): { x: number; y: number; w: number; h: number } {
    const x = Math.max(0, Math.floor(box.minX * this.scaleX))
    const y = Math.max(0, Math.floor(box.minY * this.scaleY))
    const w = Math.min(
      maxPixelW - x,
      Math.ceil((box.maxX - box.minX) * this.scaleX) + 1,
    )
    const h = Math.min(
      maxPixelH - y,
      Math.ceil((box.maxY - box.minY) * this.scaleY) + 1,
    )
    return { x, y, w, h }
  }

  protected drawSurfaceGrid(
    ctx: CanvasRenderingContext2D,
    viewport: Viewport,
    color: string,
    baseGridSize = 20,
    clipMinX = 0,
    clipMinY = 0,
    clipMaxX = this.width,
    clipMaxY = this.height,
  ): void {
    const minPxX = Math.max(0, Math.floor(clipMinX * this.scaleX))
    const minPxY = Math.max(0, Math.floor(clipMinY * this.scaleY))
    const maxPxX = Math.min(this.pixelWidth, Math.ceil(clipMaxX * this.scaleX))
    const maxPxY = Math.min(
      this.pixelHeight,
      Math.ceil(clipMaxY * this.scaleY),
    )
    const clipW = maxPxX - minPxX
    const clipH = maxPxY - minPxY
    if (clipW <= 0 || clipH <= 0) return

    const baseStep = viewport.zoom < 0.5 ? baseGridSize * 5 : baseGridSize
    const stepX = Math.max(4, baseStep * viewport.zoom * this.scaleX)
    const stepY = Math.max(4, baseStep * viewport.zoom * this.scaleY)
    const { ox, oy } = this.snappedOrigin(viewport)
    const modX = ((ox % stepX) + stepX) % stepX
    const modY = ((oy % stepY) + stepY) % stepY
    const startX = Math.floor((minPxX - modX) / stepX) * stepX + modX
    const startY = Math.floor((minPxY - modY) / stepY) * stepY + modY
    const linePx = this.hairlinePx()

    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = color
    for (let x = startX; x <= maxPxX; x += stepX) {
      const px = Math.round(x)
      if (px + linePx > minPxX && px < maxPxX) {
        ctx.fillRect(px, minPxY, linePx, clipH)
      }
    }
    for (let y = startY; y <= maxPxY; y += stepY) {
      const py = Math.round(y)
      if (py + linePx > minPxY && py < maxPxY) {
        ctx.fillRect(minPxX, py, clipW, linePx)
      }
    }
    ctx.restore()
  }

  protected destroySurface(): void {
    this.cancelScheduledFrame()
    this.ctx = null
  }
}
