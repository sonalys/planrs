import {
  alignStrokeCenter,
  CanvasSurfaceEngine,
  measureCenterBaselineOffset,
  setLetterSpacingIfSupported,
  traceRoundedRect,
} from '@/lib/components/canvas/canvasSurface'
import {
  type CanvasBlockTheme,
  resolveCanvasBlockTheme,
} from '@/lib/components/canvas/canvasTheme'
import type { Point, Viewport } from '@/lib/models/canvas/canvas'
import type {
  AccessPathStatus,
  EffectiveAccessLevel,
} from '@/lib/models/workspace/accessGraph'
import {
  type AccessGraphHitResult,
  type AccessGraphHubVisual,
  type AccessGraphLayout,
  type AccessGraphNodeIcon,
  type AccessGraphNodeVisual,
  type AccessGraphSegmentVisual,
  computeAccessGraphHighlight,
  hitTestAccessGraph,
} from './accessGraphLayout'

interface AccessGraphSceneInput {
  layout: AccessGraphLayout
  hoveredId: string | null
  pinnedId: string | null
  expanded: boolean
}

interface AccessGraphPalette {
  canvas: CanvasBlockTheme
  bg: string
  page: string
  sidebar: string
  border: string
  borderStrong: string
  cardBorder: string
  cardBorderHover: string
  badgeBorder: string
  targetBadgeBorder: string
  text: string
  muted: string
  accent: string
  accentSoft: string
  good: string
  bad: string
  warn: string
  targetFill: string
  targetBorder: string
  isolatedFill: string
  isolatedBorder: string
  pillAccentBg: string
  pillAccentBorder: string
  pillGoodBg: string
  pillGoodBorder: string
  pillBadBg: string
  pillBadBorder: string
  pillDimBorder: string
  pillDimText: string
  cardShadow: string
  cardShadowElevated: string
  pillShadow: string
  fontSans: string
}

interface VectorIconDef {
  viewSize: number
  paths: readonly Path2D[]
}

const DASH_EMPTY: number[] = []

let colorProbeCtx:
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D
  | null
  | undefined

function getColorProbeCtx():
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D
  | null {
  if (colorProbeCtx !== undefined) return colorProbeCtx
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
    colorProbeCtx = null
    return null
  }
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      colorProbeCtx = new OffscreenCanvas(1, 1).getContext('2d', {
        willReadFrequently: true,
      })
      if (colorProbeCtx) return colorProbeCtx
    }
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas')
      c.width = 1
      c.height = 1
      colorProbeCtx = c.getContext('2d', { willReadFrequently: true })
      return colorProbeCtx
    }
  } catch {
    colorProbeCtx = null
  }
  colorProbeCtx = null
  return null
}

function parseColorToRgba(
  cssColor: string,
  fallback: [number, number, number, number],
): [number, number, number, number] {
  const ctx = getColorProbeCtx()
  if (!ctx) return fallback
  try {
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = '#000000'
    ctx.fillStyle = cssColor
    ctx.fillRect(0, 0, 1, 1)
    const data = ctx.getImageData(0, 0, 1, 1).data
    return [
      data[0] ?? fallback[0],
      data[1] ?? fallback[1],
      data[2] ?? fallback[2],
      (data[3] ?? 255) / 255,
    ]
  } catch {
    return fallback
  }
}

function mixOpaque(colorA: string, weightA: number, colorB: string): string {
  const a = parseColorToRgba(colorA, [128, 128, 128, 1])
  const b = parseColorToRgba(colorB, [255, 255, 255, 1])
  const wb = 1 - weightA
  const r = Math.round(a[0] * weightA + b[0] * wb)
  const g = Math.round(a[1] * weightA + b[1] * wb)
  const bl = Math.round(a[2] * weightA + b[2] * wb)
  return `rgb(${r},${g},${bl})`
}

function resolveCssColors(
  host: HTMLElement | null,
  entries: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const result: Record<string, string> = {}
  const style =
    host && typeof getComputedStyle === 'function'
      ? getComputedStyle(host)
      : typeof document !== 'undefined' && typeof getComputedStyle === 'function'
        ? getComputedStyle(document.documentElement)
        : null

  const toProbe: Array<{ name: string; fallback: string; el: HTMLSpanElement }> =
    []

  for (let i = 0; i < entries.length; i += 1) {
    const [name, fallback] = entries[i]
    const raw = style?.getPropertyValue(name).trim() || ''
    if (
      raw &&
      !raw.includes('light-dark(') &&
      !raw.includes('var(') &&
      !raw.includes('color-mix(')
    ) {
      result[name] = raw
    } else if (typeof document === 'undefined') {
      result[name] = fallback
    } else {
      const el = document.createElement('span')
      el.style.color = `var(${name})`
      toProbe.push({ name, fallback, el })
    }
  }

  if (toProbe.length > 0 && typeof document !== 'undefined') {
    const parent = host?.isConnected ? host : document.documentElement
    const container = document.createElement('div')
    container.style.display = 'none'
    const frag = document.createDocumentFragment()
    for (let i = 0; i < toProbe.length; i += 1) {
      frag.appendChild(toProbe[i].el)
    }
    container.appendChild(frag)
    parent.appendChild(container)
    for (let i = 0; i < toProbe.length; i += 1) {
      const item = toProbe[i]
      const computed = getComputedStyle(item.el).color
      result[item.name] =
        computed && computed !== '' && !computed.includes('light-dark(')
          ? computed
          : item.fallback
    }
    container.remove()
  }

  return result
}

function resolveAccessGraphPalette(host: HTMLElement | null): AccessGraphPalette {
  const canvas = resolveCanvasBlockTheme(host)
  const isDark = canvas.isDark

  const probed = resolveCssColors(host, [
    ['--card-bg', isDark ? '#2b2b29' : '#fafaf8'],
    ['--page', isDark ? '#252525' : '#ffffff'],
    ['--sidebar', isDark ? '#1d1d1d' : '#f7f7f5'],
    ['--border', isDark ? '#363633' : '#e5e5e1'],
    ['--border-strong', isDark ? '#52524e' : '#c8c8c3'],
    ['--text', isDark ? '#e9e9e7' : '#37352f'],
    ['--muted', isDark ? '#a1a19e' : '#676662'],
    ['--accent', isDark ? '#6ea8ff' : '#1a6fc7'],
    [
      '--accent-soft',
      isDark ? 'rgba(110, 168, 255, 0.22)' : 'rgba(26, 111, 199, 0.14)',
    ],
    ['--good', isDark ? '#7cd8a7' : '#0f7b4f'],
    ['--bad', isDark ? '#ff9b91' : '#b42318'],
    ['--warn', isDark ? '#f0c374' : '#8c580a'],
  ])

  const bg = probed['--card-bg']
  const page = probed['--page']
  const sidebar = probed['--sidebar']
  const border = probed['--border']
  const borderStrong = probed['--border-strong']
  const text = probed['--text']
  const muted = probed['--muted']
  const accent = probed['--accent']
  const accentSoft = probed['--accent-soft']
  const good = probed['--good']
  const bad = probed['--bad']
  const warn = probed['--warn']

  return {
    canvas,
    bg,
    page,
    sidebar,
    border,
    borderStrong,
    cardBorder: mixOpaque(borderStrong, 0.68, border),
    cardBorderHover: mixOpaque(text, 0.24, borderStrong),
    badgeBorder: mixOpaque(borderStrong, 0.55, border),
    targetBadgeBorder: mixOpaque(accent, 0.34, border),
    text,
    muted,
    accent,
    accentSoft,
    good,
    bad,
    warn,
    targetFill: mixOpaque(accent, 0.06, page),
    targetBorder: mixOpaque(accent, 0.58, borderStrong),
    isolatedFill: mixOpaque(warn, 0.08, page),
    isolatedBorder: mixOpaque(warn, 0.62, borderStrong),
    pillAccentBg: mixOpaque(accent, 0.12, page),
    pillAccentBorder: mixOpaque(accent, 0.54, borderStrong),
    pillGoodBg: mixOpaque(good, 0.12, page),
    pillGoodBorder: mixOpaque(good, 0.54, borderStrong),
    pillBadBg: mixOpaque(bad, 0.12, page),
    pillBadBorder: mixOpaque(bad, 0.56, borderStrong),
    pillDimBorder: mixOpaque(border, 0.65, page),
    pillDimText: mixOpaque(muted, 0.45, page),
    cardShadow: isDark ? 'rgba(0, 0, 0, 0.30)' : 'rgba(15, 15, 15, 0.055)',
    cardShadowElevated: isDark
      ? 'rgba(0, 0, 0, 0.46)'
      : 'rgba(15, 15, 15, 0.10)',
    pillShadow: isDark ? 'rgba(0, 0, 0, 0.26)' : 'rgba(15, 15, 15, 0.045)',
    fontSans: canvas.fontSans,
  }
}

const vectorIconCache = new Map<string, VectorIconDef>()

function getVectorIcon(
  name: Exclude<AccessGraphNodeIcon, 'avatar'> | 'arrow-down',
): VectorIconDef | null {
  if (typeof Path2D === 'undefined') return null
  const cached = vectorIconCache.get(name)
  if (cached) return cached

  let def: VectorIconDef
  switch (name) {
    case 'users': {
      const head = new Path2D()
      head.arc(9, 8.5, 3.5, 0, Math.PI * 2)
      def = {
        viewSize: 24,
        paths: [
          head,
          new Path2D('M2.5 20a6.5 6.5 0 0 1 13 0'),
          new Path2D('M16 5.5a3 3 0 0 1 0 6'),
          new Path2D('M17.5 14.5a5 5 0 0 1 4 5.5'),
        ],
      }
      break
    }
    case 'link':
      def = {
        viewSize: 24,
        paths: [
          new Path2D('M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1'),
          new Path2D('M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1'),
        ],
      }
      break
    case 'folder':
      def = {
        viewSize: 16,
        paths: [new Path2D('M2 4h4l1.5 2H14v6.5H2Z')],
      }
      break
    case 'page':
      def = {
        viewSize: 16,
        paths: [
          new Path2D('M4 2h5l3 3v9H4Z'),
          new Path2D('M9 2v3h3'),
          new Path2D('M6 8h4M6 11h4'),
        ],
      }
      break
    case 'arrow-down':
      def = {
        viewSize: 16,
        paths: [
          new Path2D('M8 3.25v9.5'),
          new Path2D('M4.5 9.25 8 12.75l3.5-3.5'),
        ],
      }
      break
  }

  vectorIconCache.set(name, def)
  return def
}

function drawVectorIcon(
  ctx: CanvasRenderingContext2D,
  name: Exclude<AccessGraphNodeIcon, 'avatar'> | 'arrow-down',
  xPx: number,
  yPx: number,
  sizePx: number,
  strokePx: number,
  color: string,
): void {
  const def = getVectorIcon(name)
  if (!def || sizePx <= 1) return
  const scale = sizePx / def.viewSize
  ctx.save()
  ctx.translate(Math.round(xPx), Math.round(yPx))
  ctx.scale(scale, scale)
  ctx.strokeStyle = color
  ctx.lineWidth = strokePx / scale
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let i = 0; i < def.paths.length; i += 1) {
    ctx.stroke(def.paths[i])
  }
  ctx.restore()
}

function truncateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  cache: Map<string, string>,
): string {
  if (maxWidth <= 4 || text.length === 0) return ''
  const key = `${ctx.font}\u0000${Math.floor(maxWidth)}\u0000${text}`
  const cached = cache.get(key)
  if (cached !== undefined) return cached

  let result: string
  if (ctx.measureText(text).width <= maxWidth) {
    result = text
  } else {
    const ellipsis = '…'
    const ellW = ctx.measureText(ellipsis).width
    if (ellW >= maxWidth) {
      result = ''
    } else {
      let lo = 0
      let hi = text.length
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (ctx.measureText(text.slice(0, mid)).width + ellW <= maxWidth) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      result = lo > 0 ? `${text.slice(0, lo)}${ellipsis}` : ''
    }
  }

  if (cache.size > 1024) cache.clear()
  cache.set(key, result)
  return result
}

function edgeStyleFor(
  status: AccessPathStatus,
  level: EffectiveAccessLevel,
  palette: AccessGraphPalette,
): { color: string; dashed: boolean } {
  if (status === 'blocked' || status === 'restricted') {
    return { color: palette.bad, dashed: true }
  }
  if (status === 'effective') {
    if (level === 'owner' || level === 'editor') {
      return { color: palette.accent, dashed: false }
    }
    if (level === 'viewer') {
      return { color: palette.good, dashed: false }
    }
  }
  return { color: palette.borderStrong, dashed: false }
}

function hubColorsFor(
  status: AccessPathStatus,
  level: EffectiveAccessLevel,
  palette: AccessGraphPalette,
): { bg: string; border: string; text: string } {
  if (status === 'blocked' || status === 'restricted') {
    return {
      bg: palette.pillBadBg,
      border: palette.pillBadBorder,
      text: palette.bad,
    }
  }
  if (status === 'effective') {
    if (level === 'owner' || level === 'editor') {
      return {
        bg: palette.pillAccentBg,
        border: palette.pillAccentBorder,
        text: palette.accent,
      }
    }
    if (level === 'viewer') {
      return {
        bg: palette.pillGoodBg,
        border: palette.pillGoodBorder,
        text: palette.good,
      }
    }
  }
  return {
    bg: palette.page,
    border: palette.cardBorder,
    text: palette.muted,
  }
}

function traceSegmentPx(
  ctx: CanvasRenderingContext2D,
  seg: AccessGraphSegmentVisual,
  ox: number,
  oy: number,
  sx: number,
  sy: number,
  lineWidthPx: number,
): void {
  const isHorizontal =
    Math.abs(seg.y1 - seg.y2) < 0.01 &&
    Math.abs(seg.cy1 - seg.y1) < 0.01 &&
    Math.abs(seg.cy2 - seg.y2) < 0.01

  ctx.beginPath()
  if (isHorizontal) {
    const y = alignStrokeCenter(oy + seg.y1 * sy, lineWidthPx)
    ctx.moveTo(ox + seg.x1 * sx, y)
    ctx.lineTo(ox + seg.x2 * sx, y)
    return
  }

  const x1 = ox + seg.x1 * sx
  const y1 = oy + seg.y1 * sy
  const cx1 = ox + seg.cx1 * sx
  const cy1 = oy + seg.cy1 * sy
  const cx2 = ox + seg.cx2 * sx
  const cy2 = oy + seg.cy2 * sy
  const ax = ox + seg.ax * sx
  const ay = oy + seg.ay * sy
  const x2 = ox + seg.x2 * sx
  const y2 = oy + seg.y2 * sy

  if (seg.kind === 'to-hub') {
    ctx.moveTo(x1, y1)
    ctx.bezierCurveTo(cx1, cy1, cx2, cy2, ax, ay)
    ctx.lineTo(x2, y2)
  } else {
    ctx.moveTo(x1, y1)
    ctx.lineTo(ax, ay)
    ctx.bezierCurveTo(cx1, cy1, cx2, cy2, x2, y2)
  }
}

const engineBySurface = new WeakMap<HTMLElement, AccessGraphCanvasEngine>()

export function getAccessGraphCanvasEngine(
  surface: HTMLElement | null,
): AccessGraphCanvasEngine | null {
  return surface ? (engineBySurface.get(surface) ?? null) : null
}

export class AccessGraphCanvasEngine extends CanvasSurfaceEngine {
  private palette: AccessGraphPalette
  private viewport: Viewport = { x: 36, y: 28, zoom: 1 }
  private dirty = true
  private scene: AccessGraphSceneInput | null = null
  private textCache = new Map<string, string>()
  private baselineCache = new Map<string, number>()
  private avatarToneCache = new Map<
    string,
    { bg: string; border: string; fg: string }
  >()

  constructor(canvas: HTMLCanvasElement, hostEl: HTMLElement | null) {
    super(canvas, hostEl, {
      alpha: false,
      initialWidth: 900,
      initialHeight: 520,
    })
    this.palette = resolveAccessGraphPalette(hostEl)
    if (hostEl) {
      engineBySurface.set(hostEl, this)
    }
  }

  measureHubLabelWidth(label: string): number {
    const ctx = this.ctx
    if (!ctx) return label.length * 6.5
    ctx.save()
    ctx.font = `600 11px ${this.palette.fontSans}`
    const w = ctx.measureText(label).width
    ctx.restore()
    return w
  }

  refreshTheme(): void {
    this.palette = resolveAccessGraphPalette(this.hostEl)
    this.textCache.clear()
    this.baselineCache.clear()
    this.avatarToneCache.clear()
    this.dirty = true
    this.scheduleRender()
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) {
      this.cancelScheduledFrame()
    } else if (this.dirty) {
      this.scheduleRender()
    }
  }

  setSize(
    width: number,
    height: number,
    dpr: number,
    devicePixelW?: number,
    devicePixelH?: number,
  ): void {
    const { changed, resized } = this.syncSurfaceMetrics(
      width,
      height,
      dpr,
      devicePixelW,
      devicePixelH,
    )
    if (changed) {
      this.dirty = true
      if (resized && !this.paused && this.ctx) {
        this.flushSync()
      } else {
        this.scheduleRender()
      }
    }
  }

  setViewport(viewport: Viewport): void {
    if (
      this.viewport.x === viewport.x &&
      this.viewport.y === viewport.y &&
      this.viewport.zoom === viewport.zoom
    ) {
      return
    }
    this.viewport = viewport
    this.dirty = true
    this.scheduleRender()
  }

  setScene(scene: AccessGraphSceneInput): void {
    this.scene = scene
    this.dirty = true
    this.scheduleRender()
  }

  setFocusFast(hoveredId: string | null, pinnedId: string | null): void {
    const scene = this.scene
    if (!scene) return
    if (scene.hoveredId === hoveredId && scene.pinnedId === pinnedId) return
    scene.hoveredId = hoveredId
    scene.pinnedId = pinnedId
    this.dirty = true
    this.scheduleRender()
  }

  getViewport(): Viewport {
    return this.viewport
  }

  getScene(): AccessGraphSceneInput | null {
    return this.scene
  }

  getNodes(): readonly AccessGraphNodeVisual[] {
    return this.scene?.layout.nodes ?? []
  }

  getHubs(): readonly AccessGraphHubVisual[] {
    return this.scene?.layout.hubs ?? []
  }

  getSegments(): readonly AccessGraphSegmentVisual[] {
    return this.scene?.layout.segments ?? []
  }

  hitTest(worldPoint: Point): AccessGraphHitResult {
    const layout = this.scene?.layout
    if (!layout) return { kind: 'empty' }
    return hitTestAccessGraph(layout, worldPoint)
  }

  flushSync(): void {
    this.flushFrame(() => this.renderNow())
  }

  destroy(): void {
    if (this.hostEl) {
      engineBySurface.delete(this.hostEl)
    }
    this.scene = null
    this.destroySurface()
  }

  private scheduleRender(): void {
    if (this.paused || !this.ctx) {
      this.dirty = false
      return
    }
    this.scheduleFrame(() => this.renderNow())
  }

  private centerBaselineOffset(
    ctx: CanvasRenderingContext2D,
    font: string,
    sample: 'Mg' | 'H',
  ): number {
    return measureCenterBaselineOffset(ctx, font, sample, this.baselineCache)
  }

  private avatarColors(rawColor: string): {
    bg: string
    border: string
    fg: string
  } {
    const cached = this.avatarToneCache.get(rawColor)
    if (cached) return cached
    const bg = mixOpaque(rawColor, 0.16, this.palette.page)
    const border = mixOpaque(rawColor, 0.34, this.palette.border)
    const fg = this.palette.canvas.isDark
      ? mixOpaque(rawColor, 0.72, '#ffffff')
      : rawColor
    const entry = { bg, border, fg }
    this.avatarToneCache.set(rawColor, entry)
    return entry
  }

  private renderNow(): void {
    this.dirty = false
    const ctx = this.ctx
    if (!ctx) return

    const { pixelWidth, pixelHeight, scaleX, scaleY, viewport, palette, scene } =
      this
    const { ox, oy } = this.snappedOrigin(viewport)
    const sx = viewport.zoom * scaleX
    const sy = viewport.zoom * scaleY
    const hairline = this.hairlinePx()

    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = palette.bg
    ctx.fillRect(0, 0, pixelWidth, pixelHeight)

    this.drawSurfaceGrid(ctx, viewport, palette.canvas.gridLine, 20)

    if (!scene) {
      ctx.restore()
      return
    }

    const { layout, hoveredId, pinnedId } = scene
    const activeFocusId =
      pinnedId &&
      (layout.nodeById.has(pinnedId) || layout.hubById.has(pinnedId))
        ? pinnedId
        : null
    const highlight = computeAccessGraphHighlight(layout, activeFocusId)
    const focusedSubject = activeFocusId
      ? (layout.nodeById.get(activeFocusId)?.subject ?? null)
      : null

    this.drawColumnHeaders(ctx, layout, palette, ox, oy, sx, sy)
    this.drawChainConnectors(
      ctx,
      layout,
      palette,
      ox,
      oy,
      sx,
      sy,
      scaleX,
      hairline,
    )
    this.drawEdges(
      ctx,
      layout,
      highlight,
      focusedSubject,
      palette,
      ox,
      oy,
      sx,
      sy,
    )
    this.drawNodes(
      ctx,
      layout,
      highlight,
      hoveredId,
      pinnedId,
      palette,
      ox,
      oy,
      sx,
      sy,
      scaleX,
      hairline,
    )
    this.drawHubs(
      ctx,
      layout,
      highlight,
      hoveredId,
      pinnedId,
      focusedSubject,
      palette,
      ox,
      oy,
      sx,
      sy,
      scaleX,
      hairline,
    )

    ctx.restore()
  }

  private drawColumnHeaders(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    palette: AccessGraphPalette,
    ox: number,
    oy: number,
    sx: number,
    sy: number,
  ): void {
    const fontPx = Math.max(4, Math.round(11 * sy))
    const font = `600 ${fontPx}px ${palette.fontSans}`
    const baselineOffset = this.centerBaselineOffset(ctx, font, 'H')
    const cy = oy + (layout.headerY + 11) * sy
    const ty = Math.round(cy + baselineOffset)

    ctx.save()
    ctx.font = font
    setLetterSpacingIfSupported(ctx, `${(fontPx * 0.04).toFixed(2)}px`)
    ctx.fillStyle = palette.muted
    ctx.textBaseline = 'alphabetic'
    ctx.textAlign = 'left'
    if (layout.hasSubjects) {
      ctx.fillText(
        'PEOPLE & GROUPS',
        Math.round(ox + (layout.colSubjectsX + 2) * sx),
        ty,
      )
    }
    ctx.fillText('RESOURCES', Math.round(ox + (layout.colScopesX + 2) * sx), ty)
    ctx.restore()
  }

  private drawChainConnectors(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    palette: AccessGraphPalette,
    ox: number,
    oy: number,
    sx: number,
    sy: number,
    scaleX: number,
    hairline: number,
  ): void {
    ctx.save()
    const stemW = Math.max(1, Math.round(1.5 * scaleX))
    ctx.strokeStyle = palette.borderStrong
    ctx.lineWidth = stemW
    ctx.lineCap = 'butt'
    ctx.beginPath()
    for (let i = 0; i < layout.chainLinks.length; i += 1) {
      const link = layout.chainLinks[i]
      const x = alignStrokeCenter(ox + link.x * sx, stemW)
      ctx.moveTo(x, Math.round(oy + link.y1 * sy))
      ctx.lineTo(x, Math.round(oy + link.y2 * sy))
    }
    if (layout.inheritBadge) {
      const x = alignStrokeCenter(ox + layout.inheritBadge.x * sx, stemW)
      ctx.moveTo(x, Math.round(oy + layout.inheritBadge.top * sy))
      ctx.lineTo(x, Math.round(oy + layout.inheritBadge.bottom * sy))
    }
    ctx.stroke()

    if (layout.inheritBadge) {
      const label = 'INHERITS'
      const fontPx = Math.max(4, Math.round(10 * sy))
      const font = `600 ${fontPx}px ${palette.fontSans}`
      ctx.font = font
      setLetterSpacingIfSupported(ctx, `${(fontPx * 0.04).toFixed(2)}px`)
      const textW = ctx.measureText(label).width
      const iconPx = Math.max(4, Math.round(12 * sx))
      const gapPx = Math.round(4 * sx)
      const padX = Math.round(9 * sx)
      const rawW = Math.ceil(padX * 2 + iconPx + gapPx + textW)
      const pillW = rawW + (rawW % 2)
      const rawH = Math.max(8, Math.round(22 * sy))
      const pillH = rawH + (rawH % 2)
      const cx = Math.round(ox + layout.inheritBadge.x * sx)
      const cy = Math.round(oy + layout.inheritBadge.y * sy)
      const x0 = Math.round(cx - pillW / 2)
      const y0 = Math.round(cy - pillH / 2)
      const radius = pillH / 2
      const half = hairline / 2

      traceRoundedRect(ctx, x0, y0, pillW, pillH, radius)
      ctx.fillStyle = palette.page
      ctx.fill()

      traceRoundedRect(
        ctx,
        x0 + half,
        y0 + half,
        pillW - hairline,
        pillH - hairline,
        Math.max(0, radius - half),
      )
      ctx.lineWidth = hairline
      ctx.strokeStyle = palette.cardBorder
      ctx.stroke()

      const contentW = iconPx + gapPx + textW
      const contentX = Math.round(cx - contentW / 2)
      drawVectorIcon(
        ctx,
        'arrow-down',
        contentX,
        Math.round(cy - iconPx / 2),
        iconPx,
        Math.max(1.2, 1.45 * sx),
        palette.muted,
      )

      const baselineOffset = this.centerBaselineOffset(ctx, font, 'H')
      ctx.fillStyle = palette.muted
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(
        label,
        Math.round(contentX + iconPx + gapPx),
        Math.round(cy + baselineOffset),
      )
    }
    ctx.restore()
  }

  private drawEdges(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    highlight: ReturnType<typeof computeAccessGraphHighlight>,
    focusedSubject: AccessGraphNodeVisual['subject'] | null,
    palette: AccessGraphPalette,
    ox: number,
    oy: number,
    sx: number,
    sy: number,
  ): void {
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    const baseWidth = Math.max(1, Math.round(1.75 * sx))
    const dimmedWidth = Math.max(1, Math.round(1.5 * sx))
    const activeWidth = Math.max(2, Math.round(2.4 * sx))
    const dashRestricted = [Math.round(6 * sx), Math.round(4 * sx)]
    const activeSegments: AccessGraphSegmentVisual[] = []

    for (let i = 0; i < layout.segments.length; i += 1) {
      const seg = layout.segments[i]
      if (highlight.active && highlight.segments.has(seg.id)) {
        activeSegments.push(seg)
        continue
      }
      const style = edgeStyleFor(seg.status, seg.level, palette)
      const lw = highlight.active ? dimmedWidth : baseWidth
      ctx.globalAlpha = highlight.active ? 0.14 : 1
      ctx.strokeStyle = style.color
      ctx.lineWidth = lw
      ctx.setLineDash(style.dashed ? dashRestricted : DASH_EMPTY)
      traceSegmentPx(ctx, seg, ox, oy, sx, sy, lw)
      ctx.stroke()
    }

    for (let i = 0; i < activeSegments.length; i += 1) {
      const seg = activeSegments[i]
      let status = seg.status
      if (seg.kind === 'from-hub' && focusedSubject) {
        const match = focusedSubject.paths.find(
          (path) =>
            path.scopeId === seg.scopeId &&
            `hub:${path.scopeId}|${path.relationLabel}` === seg.hubId,
        )
        if (match) status = match.status
      }
      const style = edgeStyleFor(status, seg.level, palette)
      ctx.globalAlpha = 1
      ctx.strokeStyle = style.color
      ctx.lineWidth = activeWidth
      ctx.setLineDash(style.dashed ? dashRestricted : DASH_EMPTY)
      traceSegmentPx(ctx, seg, ox, oy, sx, sy, activeWidth)
      ctx.stroke()

      ctx.setLineDash(DASH_EMPTY)
      ctx.fillStyle = style.color
      const dotR = Math.max(2.5, 3 * sx)
      ctx.beginPath()
      if (seg.kind === 'to-hub') {
        ctx.arc(ox + seg.x1 * sx, oy + seg.y1 * sy, dotR, 0, Math.PI * 2)
      } else {
        ctx.arc(ox + seg.x2 * sx, oy + seg.y2 * sy, dotR, 0, Math.PI * 2)
      }
      ctx.fill()
    }

    ctx.setLineDash(DASH_EMPTY)
    ctx.globalAlpha = 1
    ctx.restore()
  }

  private drawNodes(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    highlight: ReturnType<typeof computeAccessGraphHighlight>,
    hoveredId: string | null,
    pinnedId: string | null,
    palette: AccessGraphPalette,
    ox: number,
    oy: number,
    sx: number,
    sy: number,
    scaleX: number,
    hairline: number,
  ): void {
    const rPx = Math.round(8 * sx)
    const half = hairline / 2
    const pinnedBw = Math.max(2, Math.round(1.5 * scaleX))
    const pinnedHalf = pinnedBw / 2
    const ringW = Math.max(2, Math.round(3 * scaleX))
    const dashPublic = [Math.round(4 * sx), Math.round(3 * sx)]

    const titleFontPx = Math.max(4, Math.round(13 * sy))
    const titleFont = `600 ${titleFontPx}px ${palette.fontSans}`
    const titleBaseline = this.centerBaselineOffset(ctx, titleFont, 'Mg')

    const subFontPx = Math.max(4, Math.round(12 * sy))
    const subFont = `400 ${subFontPx}px ${palette.fontSans}`
    const subBaseline = this.centerBaselineOffset(ctx, subFont, 'Mg')

    const avatarFontPx = Math.max(4, Math.round(12 * sy))
    const avatarFont = `700 ${avatarFontPx}px ${palette.fontSans}`
    const avatarBaseline = this.centerBaselineOffset(ctx, avatarFont, 'H')

    const rawBadgePx = Math.max(8, Math.round(28 * sx))
    const badgePx = rawBadgePx + (rawBadgePx % 2)
    const badgeRadius = Math.round(6 * sx)
    const icon16Px = Math.max(6, Math.round(16 * sx))
    const iconLinkPx = Math.max(6, Math.round(15 * sx))
    const iconStrokePx = Math.max(1, 1.5 * sx)

    for (let i = 0; i < layout.nodes.length; i += 1) {
      const node = layout.nodes[i]
      const isPinned = pinnedId === node.id
      const isHovered = hoveredId === node.id
      const isHighlighted = highlight.active && highlight.nodes.has(node.id)
      const isDimmed = highlight.active && !isHighlighted

      const x0 = Math.round(ox + node.x * sx)
      const y0 = Math.round(oy + node.y * sy)
      const x1 = Math.round(ox + (node.x + node.w) * sx)
      const y1 = Math.round(oy + (node.y + node.h) * sy)
      const pw = x1 - x0
      const ph = y1 - y0

      ctx.save()
      if (isDimmed) {
        ctx.globalAlpha = 0.3
      }

      const bg = node.isTarget
        ? node.isIsolated
          ? palette.isolatedFill
          : palette.targetFill
        : palette.page

      if (!isDimmed) {
        ctx.save()
        ctx.shadowColor =
          isPinned || isHovered ? palette.cardShadowElevated : palette.cardShadow
        ctx.shadowBlur = Math.round((isPinned || isHovered ? 10 : 3) * scaleX)
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = Math.round((isPinned || isHovered ? 3 : 1) * scaleX)
        traceRoundedRect(ctx, x0, y0, pw, ph, rPx)
        ctx.fillStyle = bg
        ctx.fill()
        ctx.restore()
      } else {
        traceRoundedRect(ctx, x0, y0, pw, ph, rPx)
        ctx.fillStyle = bg
        ctx.fill()
      }

      if (isPinned) {
        const ringPad = ringW / 2
        traceRoundedRect(
          ctx,
          x0 - ringPad,
          y0 - ringPad,
          pw + ringW,
          ph + ringW,
          rPx + ringPad,
        )
        ctx.lineWidth = ringW
        ctx.strokeStyle = palette.accentSoft
        ctx.stroke()

        traceRoundedRect(
          ctx,
          x0 + pinnedHalf,
          y0 + pinnedHalf,
          pw - pinnedBw,
          ph - pinnedBw,
          Math.max(0, rPx - pinnedHalf),
        )
        ctx.lineWidth = pinnedBw
        ctx.strokeStyle = palette.accent
        ctx.stroke()
      } else {
        traceRoundedRect(
          ctx,
          x0 + half,
          y0 + half,
          pw - hairline,
          ph - hairline,
          Math.max(0, rPx - half),
        )
        ctx.lineWidth = hairline
        if (node.isPublic) ctx.setLineDash(dashPublic)
        ctx.strokeStyle =
          isHovered || isHighlighted
            ? palette.cardBorderHover
            : node.isTarget
              ? node.isIsolated
                ? palette.isolatedBorder
                : palette.targetBorder
              : node.isPublic
                ? palette.borderStrong
                : palette.cardBorder
        ctx.stroke()
        if (node.isPublic) ctx.setLineDash(DASH_EMPTY)
      }

      const badgeX = x0 + Math.round(12 * sx)
      const badgeY = y0 + Math.round((ph - badgePx) / 2)
      const badgeCx = badgeX + badgePx / 2
      const badgeCy = badgeY + badgePx / 2

      if (node.icon === 'avatar') {
        const tone = node.avatarColor
          ? this.avatarColors(node.avatarColor)
          : {
              bg: palette.sidebar,
              border: palette.badgeBorder,
              fg: palette.muted,
            }
        ctx.beginPath()
        ctx.arc(badgeCx, badgeCy, badgePx / 2, 0, Math.PI * 2)
        ctx.fillStyle = tone.bg
        ctx.fill()

        ctx.beginPath()
        ctx.arc(badgeCx, badgeCy, badgePx / 2 - half, 0, Math.PI * 2)
        ctx.lineWidth = hairline
        ctx.strokeStyle = tone.border
        ctx.stroke()

        const initial = node.avatarInitial ?? '?'
        ctx.font = avatarFont
        ctx.fillStyle = tone.fg
        ctx.textAlign = 'left'
        ctx.textBaseline = 'alphabetic'
        const tw = ctx.measureText(initial).width
        ctx.fillText(
          initial,
          Math.round(badgeCx - tw / 2),
          Math.round(badgeCy + avatarBaseline),
        )
      } else if (node.icon === 'link') {
        ctx.beginPath()
        ctx.arc(badgeCx, badgeCy, badgePx / 2, 0, Math.PI * 2)
        ctx.fillStyle = palette.sidebar
        ctx.fill()

        ctx.beginPath()
        ctx.arc(badgeCx, badgeCy, badgePx / 2 - half, 0, Math.PI * 2)
        ctx.lineWidth = hairline
        ctx.strokeStyle = palette.badgeBorder
        ctx.stroke()

        drawVectorIcon(
          ctx,
          'link',
          Math.round(badgeCx - iconLinkPx / 2),
          Math.round(badgeCy - iconLinkPx / 2),
          iconLinkPx,
          iconStrokePx,
          palette.muted,
        )
      } else {
        traceRoundedRect(ctx, badgeX, badgeY, badgePx, badgePx, badgeRadius)
        ctx.fillStyle = node.isTarget ? palette.accentSoft : palette.sidebar
        ctx.fill()

        traceRoundedRect(
          ctx,
          badgeX + half,
          badgeY + half,
          badgePx - hairline,
          badgePx - hairline,
          Math.max(0, badgeRadius - half),
        )
        ctx.lineWidth = hairline
        ctx.strokeStyle = node.isTarget
          ? palette.targetBadgeBorder
          : palette.badgeBorder
        ctx.stroke()

        drawVectorIcon(
          ctx,
          node.icon,
          Math.round(badgeCx - icon16Px / 2),
          Math.round(badgeCy - icon16Px / 2),
          icon16Px,
          iconStrokePx,
          node.isTarget ? palette.accent : palette.muted,
        )
      }

      const textX = badgeX + badgePx + Math.round(10 * sx)
      const maxTextW = Math.max(24, x1 - textX - Math.round(12 * sx))

      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'

      ctx.font = titleFont
      ctx.fillStyle = palette.text
      const titleText = truncateText(ctx, node.title, maxTextW, this.textCache)
      if (titleText) {
        ctx.fillText(
          titleText,
          textX,
          Math.round(y0 + ph * 0.36 + titleBaseline),
        )
      }

      ctx.font = subFont
      ctx.fillStyle = palette.muted
      const subText = truncateText(ctx, node.subtitle, maxTextW, this.textCache)
      if (subText) {
        ctx.fillText(subText, textX, Math.round(y0 + ph * 0.69 + subBaseline))
      }

      ctx.restore()
    }
  }

  private drawHubs(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    highlight: ReturnType<typeof computeAccessGraphHighlight>,
    hoveredId: string | null,
    pinnedId: string | null,
    focusedSubject: AccessGraphNodeVisual['subject'] | null,
    palette: AccessGraphPalette,
    ox: number,
    oy: number,
    sx: number,
    sy: number,
    scaleX: number,
    hairline: number,
  ): void {
    const half = hairline / 2
    const pinnedBw = Math.max(2, Math.round(1.5 * scaleX))
    const pinnedHalf = pinnedBw / 2
    const ringW = Math.max(2, Math.round(3 * scaleX))
    const fontPx = Math.max(4, Math.round(11 * sy))
    const font = `600 ${fontPx}px ${palette.fontSans}`
    const baselineOffset = this.centerBaselineOffset(ctx, font, 'Mg')

    for (let i = 0; i < layout.hubs.length; i += 1) {
      const hub = layout.hubs[i]
      const isPinned = pinnedId === hub.id
      const isHovered = hoveredId === hub.id
      const isHighlighted = highlight.active && highlight.hubs.has(hub.id)
      const isDimmed = highlight.active && !isHighlighted

      let displayStatus = hub.status
      if (focusedSubject) {
        const match = focusedSubject.paths.find(
          (path) =>
            path.scopeId === hub.scopeId &&
            path.relationLabel === hub.relationLabel,
        )
        if (match) displayStatus = match.status
      }

      const colors = isDimmed
        ? {
            bg: palette.page,
            border: palette.pillDimBorder,
            text: palette.pillDimText,
          }
        : hubColorsFor(displayStatus, hub.level, palette)

      ctx.save()
      ctx.font = font
      const labelW = ctx.measureText(hub.relationLabel).width
      const minW = Math.ceil(labelW) + Math.round(18 * sx)
      const rawW = Math.max(Math.round(hub.w * sx), minW)
      const pw = rawW + (rawW % 2)
      const rawH = Math.max(8, Math.round(hub.h * sy))
      const ph = rawH + (rawH % 2)
      const cx = Math.round(ox + hub.x * sx)
      const cy = Math.round(oy + hub.y * sy)
      const x0 = Math.round(cx - pw / 2)
      const y0 = Math.round(cy - ph / 2)
      const radius = ph / 2

      if (!isDimmed && (isPinned || isHovered || isHighlighted)) {
        ctx.save()
        ctx.shadowColor = palette.cardShadowElevated
        ctx.shadowBlur = Math.round(6 * scaleX)
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = Math.round(2 * scaleX)
        traceRoundedRect(ctx, x0, y0, pw, ph, radius)
        ctx.fillStyle = colors.bg
        ctx.fill()
        ctx.restore()
      } else if (!isDimmed) {
        ctx.save()
        ctx.shadowColor = palette.pillShadow
        ctx.shadowBlur = Math.round(2 * scaleX)
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = Math.round(1 * scaleX)
        traceRoundedRect(ctx, x0, y0, pw, ph, radius)
        ctx.fillStyle = colors.bg
        ctx.fill()
        ctx.restore()
      } else {
        traceRoundedRect(ctx, x0, y0, pw, ph, radius)
        ctx.fillStyle = colors.bg
        ctx.fill()
      }

      if (isPinned) {
        const ringPad = ringW / 2
        traceRoundedRect(
          ctx,
          x0 - ringPad,
          y0 - ringPad,
          pw + ringW,
          ph + ringW,
          radius + ringPad,
        )
        ctx.lineWidth = ringW
        ctx.strokeStyle = palette.accentSoft
        ctx.stroke()

        traceRoundedRect(
          ctx,
          x0 + pinnedHalf,
          y0 + pinnedHalf,
          pw - pinnedBw,
          ph - pinnedBw,
          Math.max(0, radius - pinnedHalf),
        )
        ctx.lineWidth = pinnedBw
        ctx.strokeStyle = palette.accent
        ctx.stroke()
      } else {
        traceRoundedRect(
          ctx,
          x0 + half,
          y0 + half,
          pw - hairline,
          ph - hairline,
          Math.max(0, radius - half),
        )
        ctx.lineWidth = hairline
        ctx.strokeStyle = isHovered ? palette.cardBorderHover : colors.border
        ctx.stroke()
      }

      ctx.fillStyle = colors.text
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(
        hub.relationLabel,
        Math.round(cx - labelW / 2),
        Math.round(cy + baselineOffset),
      )

      ctx.restore()
    }
  }
}
