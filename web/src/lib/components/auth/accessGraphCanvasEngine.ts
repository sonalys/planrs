import { drawCanvasGridLines } from '@/lib/components/canvas/canvasDraw'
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
  fontSans: string
}

interface VectorIconDef {
  viewSize: number
  strokeWidth: number
  paths: readonly Path2D[]
}

const DASH_RESTRICTED: number[] = [6, 4]
const DASH_PUBLIC: number[] = [4, 3]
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
    text,
    muted,
    accent,
    accentSoft,
    good,
    bad,
    warn,
    targetFill: mixOpaque(accent, 0.06, page),
    targetBorder: mixOpaque(accent, 0.45, border),
    isolatedFill: mixOpaque(warn, 0.08, page),
    isolatedBorder: mixOpaque(warn, 0.55, border),
    pillAccentBg: mixOpaque(accent, 0.14, page),
    pillAccentBorder: mixOpaque(accent, 0.45, border),
    pillGoodBg: mixOpaque(good, 0.14, page),
    pillGoodBorder: mixOpaque(good, 0.45, border),
    pillBadBg: mixOpaque(bad, 0.14, page),
    pillBadBorder: mixOpaque(bad, 0.48, border),
    pillDimBorder: mixOpaque(border, 0.55, page),
    pillDimText: mixOpaque(muted, 0.4, page),
    cardShadow: isDark ? 'rgba(0, 0, 0, 0.34)' : 'rgba(15, 15, 15, 0.07)',
    cardShadowElevated: isDark
      ? 'rgba(0, 0, 0, 0.5)'
      : 'rgba(15, 15, 15, 0.12)',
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
        strokeWidth: 1.8,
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
        strokeWidth: 1.8,
        paths: [
          new Path2D('M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1'),
          new Path2D('M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1'),
        ],
      }
      break
    case 'folder':
      def = {
        viewSize: 16,
        strokeWidth: 1.5,
        paths: [new Path2D('M2 4h4l1.5 2H14v6.5H2Z')],
      }
      break
    case 'page':
      def = {
        viewSize: 16,
        strokeWidth: 1.5,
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
        strokeWidth: 1.7,
        paths: [
          new Path2D('M8 3v10'),
          new Path2D('M4.25 9.25 8 13l3.75-3.75'),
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
  x: number,
  y: number,
  size: number,
  color: string,
): void {
  const def = getVectorIcon(name)
  if (!def) return
  const scale = size / def.viewSize
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(scale, scale)
  ctx.strokeStyle = color
  ctx.lineWidth = def.strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let i = 0; i < def.paths.length; i += 1) {
    ctx.stroke(def.paths[i])
  }
  ctx.restore()
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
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
    border: palette.border,
    text: palette.muted,
  }
}

function traceSegment(
  ctx: CanvasRenderingContext2D,
  seg: AccessGraphSegmentVisual,
): void {
  ctx.beginPath()
  if (seg.kind === 'to-hub') {
    ctx.moveTo(seg.x1, seg.y1)
    ctx.bezierCurveTo(seg.cx1, seg.cy1, seg.cx2, seg.cy2, seg.ax, seg.ay)
    ctx.lineTo(seg.x2, seg.y2)
  } else {
    ctx.moveTo(seg.x1, seg.y1)
    ctx.lineTo(seg.ax, seg.ay)
    ctx.bezierCurveTo(seg.cx1, seg.cy1, seg.cx2, seg.cy2, seg.x2, seg.y2)
  }
}

const engineBySurface = new WeakMap<HTMLElement, AccessGraphCanvasEngine>()

export function getAccessGraphCanvasEngine(
  surface: HTMLElement | null,
): AccessGraphCanvasEngine | null {
  return surface ? (engineBySurface.get(surface) ?? null) : null
}

export class AccessGraphCanvasEngine {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D | null
  private hostEl: HTMLElement | null
  private palette: AccessGraphPalette
  private viewport: Viewport = { x: 36, y: 28, zoom: 1 }
  private width = 900
  private height = 520
  private dpr = 1
  private paused = false
  private dirty = true
  private rafId: number | null = null
  private scene: AccessGraphSceneInput | null = null
  private textCache = new Map<string, string>()
  private avatarToneCache = new Map<string, { bg: string; fg: string }>()

  constructor(canvas: HTMLCanvasElement, hostEl: HTMLElement | null) {
    this.canvas = canvas
    const isJsdom =
      typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)
    this.ctx =
      !isJsdom && typeof canvas.getContext === 'function'
        ? canvas.getContext('2d', { alpha: false })
        : null
    this.hostEl = hostEl
    this.palette = resolveAccessGraphPalette(hostEl)
    if (hostEl) {
      engineBySurface.set(hostEl, this)
    }
  }

  measureHubLabelWidth(label: string): number {
    const ctx = this.ctx
    if (!ctx) return label.length * 6.4
    ctx.save()
    ctx.font = `700 10.5px ${this.palette.fontSans}`
    const w = ctx.measureText(label).width
    ctx.restore()
    return w
  }

  refreshTheme(): void {
    this.palette = resolveAccessGraphPalette(this.hostEl)
    this.textCache.clear()
    this.avatarToneCache.clear()
    this.dirty = true
    this.scheduleRender()
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) {
      if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.rafId)
        this.rafId = null
      }
    } else if (this.dirty) {
      this.scheduleRender()
    }
  }

  setSize(width: number, height: number, dpr: number): void {
    const safeW = Math.max(1, Math.round(width))
    const safeH = Math.max(1, Math.round(height))
    const safeDpr = Math.max(1, Math.min(3, dpr || 1))
    const pixelW = Math.round(safeW * safeDpr)
    const pixelH = Math.round(safeH * safeDpr)
    const resized =
      this.canvas.width !== pixelW || this.canvas.height !== pixelH
    const changed =
      safeW !== this.width ||
      safeH !== this.height ||
      safeDpr !== this.dpr ||
      resized

    this.width = safeW
    this.height = safeH
    this.dpr = safeDpr
    if (resized) {
      this.canvas.width = pixelW
      this.canvas.height = pixelH
    }
    this.canvas.style.width = `${safeW}px`
    this.canvas.style.height = `${safeH}px`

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
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.renderNow()
  }

  destroy(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    if (this.hostEl) {
      engineBySurface.delete(this.hostEl)
    }
    this.scene = null
    this.ctx = null
  }

  private scheduleRender(): void {
    if (this.paused || !this.ctx) {
      this.dirty = false
      return
    }
    if (this.rafId !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      this.renderNow()
      return
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null
      this.renderNow()
    })
  }

  private avatarColors(rawColor: string): { bg: string; fg: string } {
    const cached = this.avatarToneCache.get(rawColor)
    if (cached) return cached
    const bg = mixOpaque(rawColor, 0.2, this.palette.page)
    const fg = this.palette.canvas.isDark
      ? mixOpaque(rawColor, 0.65, '#ffffff')
      : rawColor
    const entry = { bg, fg }
    this.avatarToneCache.set(rawColor, entry)
    return entry
  }

  private renderNow(): void {
    this.dirty = false
    const ctx = this.ctx
    if (!ctx) return

    const { width, height, dpr, viewport, palette, scene } = this

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = palette.bg
    ctx.fillRect(0, 0, width, height)

    drawCanvasGridLines(
      ctx,
      viewport.x,
      viewport.y,
      viewport.zoom,
      palette.canvas,
      0,
      0,
      width,
      height,
    )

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

    ctx.translate(viewport.x, viewport.y)
    ctx.scale(viewport.zoom, viewport.zoom)

    this.drawColumnHeaders(ctx, layout, palette)
    this.drawChainConnectors(ctx, layout, palette)
    this.drawEdges(ctx, layout, highlight, focusedSubject, palette)
    this.drawNodes(ctx, layout, highlight, hoveredId, pinnedId, palette)
    this.drawHubs(
      ctx,
      layout,
      highlight,
      hoveredId,
      pinnedId,
      focusedSubject,
      palette,
    )

    ctx.restore()
  }

  private drawColumnHeaders(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    palette: AccessGraphPalette,
  ): void {
    ctx.save()
    ctx.font = `700 11px ${palette.fontSans}`
    ctx.fillStyle = palette.muted
    ctx.textBaseline = 'top'
    ctx.textAlign = 'left'
    if (layout.hasSubjects) {
      ctx.fillText('PEOPLE & GROUPS', layout.colSubjectsX + 4, layout.headerY + 2)
    }
    ctx.fillText('RESOURCES', layout.colScopesX + 4, layout.headerY + 2)
    ctx.restore()
  }

  private drawChainConnectors(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    palette: AccessGraphPalette,
  ): void {
    ctx.save()
    ctx.strokeStyle = palette.borderStrong
    ctx.lineWidth = 2
    ctx.lineCap = 'round'
    ctx.beginPath()
    for (let i = 0; i < layout.chainLinks.length; i += 1) {
      const link = layout.chainLinks[i]
      ctx.moveTo(link.x, link.y1)
      ctx.lineTo(link.x, link.y2)
    }
    if (layout.inheritBadge) {
      ctx.moveTo(layout.inheritBadge.x, layout.inheritBadge.top)
      ctx.lineTo(layout.inheritBadge.x, layout.inheritBadge.bottom)
    }
    ctx.stroke()

    if (layout.inheritBadge) {
      const label = 'INHERITS'
      ctx.font = `700 10px ${palette.fontSans}`
      const textW = ctx.measureText(label).width
      const iconSize = 11
      const gap = 4
      const padX = 9
      const pillW = Math.ceil(padX * 2 + iconSize + gap + textW)
      const pillH = 20
      const px = layout.inheritBadge.x - pillW / 2
      const py = layout.inheritBadge.y - pillH / 2

      traceRoundedRect(ctx, px, py, pillW, pillH, pillH / 2)
      ctx.fillStyle = palette.page
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = palette.border
      ctx.stroke()

      drawVectorIcon(
        ctx,
        'arrow-down',
        px + padX,
        py + (pillH - iconSize) / 2,
        iconSize,
        palette.muted,
      )
      ctx.fillStyle = palette.muted
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      ctx.fillText(label, px + padX + iconSize + gap, layout.inheritBadge.y + 0.5)
    }
    ctx.restore()
  }

  private drawEdges(
    ctx: CanvasRenderingContext2D,
    layout: AccessGraphLayout,
    highlight: ReturnType<typeof computeAccessGraphHighlight>,
    focusedSubject: AccessGraphNodeVisual['subject'] | null,
    palette: AccessGraphPalette,
  ): void {
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    const activeSegments: AccessGraphSegmentVisual[] = []

    for (let i = 0; i < layout.segments.length; i += 1) {
      const seg = layout.segments[i]
      if (highlight.active && highlight.segments.has(seg.id)) {
        activeSegments.push(seg)
        continue
      }
      const style = edgeStyleFor(seg.status, seg.level, palette)
      ctx.globalAlpha = highlight.active ? 0.12 : 0.85
      ctx.strokeStyle = style.color
      ctx.lineWidth = highlight.active ? 1.75 : 2
      ctx.setLineDash(style.dashed ? DASH_RESTRICTED : DASH_EMPTY)
      traceSegment(ctx, seg)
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
      ctx.lineWidth = 2.6
      ctx.setLineDash(style.dashed ? DASH_RESTRICTED : DASH_EMPTY)
      traceSegment(ctx, seg)
      ctx.stroke()

      ctx.setLineDash(DASH_EMPTY)
      ctx.fillStyle = style.color
      ctx.beginPath()
      if (seg.kind === 'to-hub') {
        ctx.arc(seg.x1, seg.y1, 3, 0, Math.PI * 2)
      } else {
        ctx.arc(seg.x2, seg.y2, 3, 0, Math.PI * 2)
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
  ): void {
    const r = 8
    for (let i = 0; i < layout.nodes.length; i += 1) {
      const node = layout.nodes[i]
      const isPinned = pinnedId === node.id
      const isHovered = hoveredId === node.id
      const isHighlighted = highlight.active && highlight.nodes.has(node.id)
      const isDimmed = highlight.active && !isHighlighted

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
        ctx.shadowBlur = isPinned || isHovered ? 12 : 4
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = isPinned || isHovered ? 3 : 1
        traceRoundedRect(ctx, node.x, node.y, node.w, node.h, r)
        ctx.fillStyle = bg
        ctx.fill()
        ctx.restore()
      } else {
        traceRoundedRect(ctx, node.x, node.y, node.w, node.h, r)
        ctx.fillStyle = bg
        ctx.fill()
      }

      if (isPinned) {
        traceRoundedRect(ctx, node.x - 1.5, node.y - 1.5, node.w + 3, node.h + 3, r + 1.5)
        ctx.lineWidth = 3
        ctx.strokeStyle = palette.accentSoft
        ctx.stroke()

        traceRoundedRect(ctx, node.x + 0.5, node.y + 0.5, node.w - 1, node.h - 1, r - 0.5)
        ctx.lineWidth = 1.75
        ctx.strokeStyle = palette.accent
        ctx.stroke()
      } else {
        traceRoundedRect(ctx, node.x + 0.5, node.y + 0.5, node.w - 1, node.h - 1, r - 0.5)
        ctx.lineWidth = 1
        if (node.isPublic) ctx.setLineDash(DASH_PUBLIC)
        ctx.strokeStyle = isHovered || isHighlighted
          ? palette.borderStrong
          : node.isTarget
            ? node.isIsolated
              ? palette.isolatedBorder
              : palette.targetBorder
            : palette.border
        ctx.stroke()
        if (node.isPublic) ctx.setLineDash(DASH_EMPTY)
      }

      const badgeSize = 26
      const badgeX = node.x + 11
      const badgeY = node.y + (node.h - badgeSize) / 2

      if (node.icon === 'avatar') {
        const tone = node.avatarColor
          ? this.avatarColors(node.avatarColor)
          : { bg: palette.sidebar, fg: palette.muted }
        ctx.beginPath()
        ctx.arc(
          badgeX + badgeSize / 2,
          badgeY + badgeSize / 2,
          badgeSize / 2,
          0,
          Math.PI * 2,
        )
        ctx.fillStyle = tone.bg
        ctx.fill()

        ctx.font = `700 11px ${palette.fontSans}`
        ctx.fillStyle = tone.fg
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(
          node.avatarInitial ?? '?',
          badgeX + badgeSize / 2,
          badgeY + badgeSize / 2 + 0.5,
        )
      } else if (node.icon === 'link') {
        ctx.beginPath()
        ctx.arc(
          badgeX + badgeSize / 2,
          badgeY + badgeSize / 2,
          badgeSize / 2,
          0,
          Math.PI * 2,
        )
        ctx.fillStyle = palette.sidebar
        ctx.fill()
        drawVectorIcon(
          ctx,
          'link',
          badgeX + (badgeSize - 13) / 2,
          badgeY + (badgeSize - 13) / 2,
          13,
          palette.muted,
        )
      } else {
        traceRoundedRect(ctx, badgeX, badgeY, badgeSize, badgeSize, 6)
        ctx.fillStyle = node.isTarget ? palette.accentSoft : palette.sidebar
        ctx.fill()
        drawVectorIcon(
          ctx,
          node.icon,
          badgeX + (badgeSize - 14) / 2,
          badgeY + (badgeSize - 14) / 2,
          14,
          node.isTarget ? palette.accent : palette.muted,
        )
      }

      const textX = badgeX + badgeSize + 10
      const maxTextW = Math.max(24, node.x + node.w - textX - 11)

      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'

      ctx.font = `600 12px ${palette.fontSans}`
      ctx.fillStyle = palette.text
      const titleText = truncateText(ctx, node.title, maxTextW, this.textCache)
      if (titleText) {
        ctx.fillText(titleText, textX, node.y + node.h / 2 - 8)
      }

      ctx.font = `400 11px ${palette.fontSans}`
      ctx.fillStyle = palette.muted
      const subText = truncateText(ctx, node.subtitle, maxTextW, this.textCache)
      if (subText) {
        ctx.fillText(subText, textX, node.y + node.h / 2 + 9)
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
  ): void {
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

      const px = hub.x - hub.halfWidth
      const py = hub.y - hub.h / 2
      const radius = hub.h / 2

      ctx.save()

      if (!isDimmed) {
        ctx.save()
        ctx.shadowColor =
          isPinned || isHovered || isHighlighted
            ? palette.cardShadowElevated
            : palette.cardShadow
        ctx.shadowBlur = isPinned || isHovered || isHighlighted ? 8 : 3
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = 1
        traceRoundedRect(ctx, px, py, hub.w, hub.h, radius)
        ctx.fillStyle = colors.bg
        ctx.fill()
        ctx.restore()
      } else {
        traceRoundedRect(ctx, px, py, hub.w, hub.h, radius)
        ctx.fillStyle = colors.bg
        ctx.fill()
      }

      if (isPinned) {
        traceRoundedRect(ctx, px - 1.5, py - 1.5, hub.w + 3, hub.h + 3, radius + 1.5)
        ctx.lineWidth = 3
        ctx.strokeStyle = palette.accentSoft
        ctx.stroke()

        traceRoundedRect(ctx, px + 0.5, py + 0.5, hub.w - 1, hub.h - 1, radius - 0.5)
        ctx.lineWidth = 1.5
        ctx.strokeStyle = palette.accent
        ctx.stroke()
      } else {
        traceRoundedRect(ctx, px + 0.5, py + 0.5, hub.w - 1, hub.h - 1, radius - 0.5)
        ctx.lineWidth = 1
        ctx.strokeStyle = isHovered ? palette.borderStrong : colors.border
        ctx.stroke()
      }

      ctx.font = `700 10.5px ${palette.fontSans}`
      ctx.fillStyle = colors.text
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(hub.relationLabel, hub.x, hub.y + 0.5)

      ctx.restore()
    }
  }
}
