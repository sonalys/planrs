import {
  anchorPoint,
  arrowPathMaxDeviation,
  arrowRenderStrokeWidth,
  type ArrowRoute,
  CANVAS_HANDLES,
  type CanvasAnchor,
  type CanvasHandle,
  type CanvasObject,
  type CanvasShape,
  type CanvasSnapGuide,
  type CanvasValues,
  canvasBlockTitle,
  canvasFontMetrics,
  type Point,
  type Rect,
  resolveArrowBendCollapsed,
  resolveArrowDashHidden,
  resolveArrowHeadHidden,
  resolveShapeTextHidden,
} from '@/lib/models/canvas/canvas'
import {
  type CanvasBlockValue,
  isFramelessCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import { type CanvasBlockTheme, resolveInkColor } from './canvasTheme'

export type CanvasCtx =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D

export interface CanvasRemoteFrame {
  key: string
  objectId: string
  x: number
  y: number
  width: number
  height: number
  color: string
  ring: number
  name: string | null
}

export interface CanvasRemotePointerVisual {
  clientId: number
  name: string
  color: string
  avatar?: string
  x: number
  y: number
}

export interface CanvasArrowPreviewVisual {
  path: readonly Point[]
  bounds: Rect | null
  svgPath?: string
  stroke: CanvasValues['stroke']
  stroke_width: number
  stroke_style: CanvasValues['stroke_style']
  detached: boolean
}

export interface CanvasAnchorViewVisual {
  object: CanvasObject
  anchors: readonly CanvasAnchor[]
  active: CanvasAnchor | null
}

export interface CanvasHoverConnectorVisual {
  object: CanvasObject
  anchor: CanvasAnchor
  at: Point
}

export interface DrawingPreview extends Rect {
  shape: CanvasShape
}

export interface CanvasHoveredControl {
  kind: 'handle' | 'end' | 'point' | 'midpoint' | 'connector'
  handle?: CanvasHandle
  end?: 'start' | 'end'
  index?: number
  leg?: number
}

interface CachedWrapLayout {
  lines: string[]
  maxLineW: number
}

interface CachedArrowRouteGeom {
  shaftPath2d: Path2D | null
  collapsedPath2d: Path2D | null
  maxDeviation: number
  totalLength: number
  spanWorld: number
}

export interface DrawStyleState {
  font: string
  textAlign: CanvasTextAlign | ''
  textBaseline: CanvasTextBaseline | ''
  fillStyle: string
  strokeStyle: string
  lineWidth: number
  lineCap: CanvasLineCap | ''
  lineJoin: CanvasLineJoin | ''
  dashed: boolean
}

export function createDrawStyleState(): DrawStyleState {
  return {
    font: '',
    textAlign: '',
    textBaseline: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: -1,
    lineCap: '',
    lineJoin: '',
    dashed: false,
  }
}

export function resetDrawStyleState(state: DrawStyleState): void {
  state.font = ''
  state.textAlign = ''
  state.textBaseline = ''
  state.fillStyle = ''
  state.strokeStyle = ''
  state.lineWidth = -1
  state.lineCap = ''
  state.lineJoin = ''
  state.dashed = false
}

const EMPTY_DASH: number[] = []
const borderDashCache = new Map<string, number[]>()
const arrowDashCache = new Map<string, number[]>()
const plainTextCache = new Map<string, CachedWrapLayout>()
const CURSOR_SVG_PATH = 'M2 1l11 6.5-5 1.2L6 14z'
let cachedCursorPath2d: Path2D | null | undefined

function getCursorPath2d(): Path2D | null {
  if (cachedCursorPath2d !== undefined) return cachedCursorPath2d
  cachedCursorPath2d =
    typeof Path2D !== 'undefined' ? new Path2D(CURSOR_SVG_PATH) : null
  return cachedCursorPath2d
}

function applyFill(
  ctx: CanvasCtx,
  color: string,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.fillStyle === color) return
    state.fillStyle = color
  }
  ctx.fillStyle = color
}

function applyStroke(
  ctx: CanvasCtx,
  color: string,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.strokeStyle === color) return
    state.strokeStyle = color
  }
  ctx.strokeStyle = color
}

function applyLineWidth(
  ctx: CanvasCtx,
  width: number,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.lineWidth === width) return
    state.lineWidth = width
  }
  ctx.lineWidth = width
}

function applyFont(
  ctx: CanvasCtx,
  font: string,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.font === font) return
    state.font = font
  }
  ctx.font = font
}

function applyTextAlign(
  ctx: CanvasCtx,
  align: CanvasTextAlign,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.textAlign === align) return
    state.textAlign = align
  }
  ctx.textAlign = align
}

function applyTextBaseline(
  ctx: CanvasCtx,
  baseline: CanvasTextBaseline,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.textBaseline === baseline) return
    state.textBaseline = baseline
  }
  ctx.textBaseline = baseline
}

function applyLineCap(
  ctx: CanvasCtx,
  cap: CanvasLineCap,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.lineCap === cap) return
    state.lineCap = cap
  }
  ctx.lineCap = cap
}

function applyLineJoin(
  ctx: CanvasCtx,
  join: CanvasLineJoin,
  state?: DrawStyleState,
): void {
  if (state) {
    if (state.lineJoin === join) return
    state.lineJoin = join
  }
  ctx.lineJoin = join
}

function applyLineDash(
  ctx: CanvasCtx,
  dash: number[] | null,
  state?: DrawStyleState,
): void {
  if (dash) {
    ctx.setLineDash(dash)
    if (state) state.dashed = true
  } else if (!state || state.dashed) {
    ctx.setLineDash(EMPTY_DASH)
    if (state) state.dashed = false
  }
}

const measuredWidthCache = new Map<string, number>()
const wrappedTextCache = new Map<string, CachedWrapLayout>()
const truncatedTextCache = new Map<string, string>()
const arrowGeomCache = new WeakMap<ArrowRoute, CachedArrowRouteGeom>()
const avatarImageCache = new Map<
  string,
  { img: HTMLImageElement; loaded: boolean; failed: boolean }
>()

let gridPatternTile: OffscreenCanvas | HTMLCanvasElement | null = null
let gridPatternKey = ''
let gridPatternObj: CanvasPattern | null = null

export function clearCanvasDrawCaches(): void {
  measuredWidthCache.clear()
  wrappedTextCache.clear()
  truncatedTextCache.clear()
  plainTextCache.clear()
  gridPatternTile = null
  gridPatternKey = ''
  gridPatternObj = null
}

function measureTextWidthCached(
  ctx: CanvasCtx,
  text: string,
  fontKey?: string,
): number {
  if (text.length === 0) return 0
  const key = `${fontKey ?? ctx.font}\u0000${text}`
  const cached = measuredWidthCache.get(key)
  if (cached !== undefined) return cached
  const w = ctx.measureText(text).width
  if (measuredWidthCache.size > 4096) measuredWidthCache.clear()
  measuredWidthCache.set(key, w)
  return w
}

function truncateTextCached(
  ctx: CanvasCtx,
  text: string,
  maxWidth: number,
  fontKey?: string,
): string {
  if (maxWidth <= 4 || text.length === 0) return ''
  const bucketW = Math.floor(maxWidth)
  const fk = fontKey ?? ctx.font
  const key = `${fk}\u0000${bucketW}\u0000${text}`
  const cached = truncatedTextCache.get(key)
  if (cached !== undefined) return cached
  let result: string
  if (measureTextWidthCached(ctx, text, fk) <= maxWidth) {
    result = text
  } else {
    const ellipsis = '…'
    const ellW = measureTextWidthCached(ctx, ellipsis, fk)
    if (ellW >= maxWidth) {
      result = ''
    } else {
      let lo = 0
      let hi = text.length
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (measureTextWidthCached(ctx, text.slice(0, mid), fk) + ellW <= maxWidth) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      result = lo > 0 ? `${text.slice(0, lo)}${ellipsis}` : ''
    }
  }
  if (truncatedTextCache.size > 4096) truncatedTextCache.clear()
  truncatedTextCache.set(key, result)
  return result
}

function breakLongToken(
  ctx: CanvasCtx,
  token: string,
  maxWidth: number,
  outLines: string[],
  fontKey: string,
): string {
  let current = ''
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i] as string
    const next = current + ch
    if (
      current.length > 0 &&
      measureTextWidthCached(ctx, next, fontKey) > maxWidth
    ) {
      outLines.push(current)
      current = ch
    } else {
      current = next
    }
  }
  return current
}

function plainTextLayoutCached(
  ctx: CanvasCtx,
  text: string,
  fontKey: string,
): CachedWrapLayout {
  const key = `${fontKey}\u0000${text}`
  const cached = plainTextCache.get(key)
  if (cached) return cached
  const lines = text.split('\n')
  let maxLineW = 0
  for (let i = 0; i < lines.length; i += 1) {
    const lw = measureTextWidthCached(ctx, lines[i] as string, fontKey)
    if (lw > maxLineW) maxLineW = lw
  }
  const result: CachedWrapLayout = { lines, maxLineW }
  if (plainTextCache.size > 4096) plainTextCache.clear()
  plainTextCache.set(key, result)
  return result
}

function wrapTextCached(
  ctx: CanvasCtx,
  text: string,
  maxWidth: number,
  fontKey: string,
): CachedWrapLayout {
  const bucketW = Math.max(1, Math.floor(maxWidth))
  const key = `${fontKey}\u0000${bucketW}\u0000${text}`
  const cached = wrappedTextCache.get(key)
  if (cached) return cached

  const paragraphs = text.split('\n')
  const lines: string[] = []
  let maxLineW = 0

  for (let p = 0; p < paragraphs.length; p += 1) {
    const para = paragraphs[p] as string
    if (para.length === 0) {
      lines.push('')
      continue
    }
    const paraW = measureTextWidthCached(ctx, para, fontKey)
    if (paraW <= maxWidth) {
      lines.push(para)
      if (paraW > maxLineW) maxLineW = paraW
      continue
    }

    const tokens = para.match(/\S+|\s+/g) ?? [para]
    let current = ''
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t] as string
      const candidate = current + tok
      if (measureTextWidthCached(ctx, candidate, fontKey) <= maxWidth) {
        current = candidate
        continue
      }
      if (current.length > 0) {
        const trimmed = current.trimEnd()
        lines.push(trimmed)
        const tw = measureTextWidthCached(ctx, trimmed, fontKey)
        if (tw > maxLineW) maxLineW = tw
        current = ''
        if (/^\s+$/.test(tok)) continue
      }
      if (measureTextWidthCached(ctx, tok, fontKey) <= maxWidth) {
        current = tok
      } else {
        current = breakLongToken(ctx, tok, maxWidth, lines, fontKey)
      }
    }
    if (current.length > 0) {
      lines.push(current)
      const cw = measureTextWidthCached(ctx, current, fontKey)
      if (cw > maxLineW) maxLineW = cw
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const lw = measureTextWidthCached(ctx, lines[i] as string, fontKey)
    if (lw > maxLineW) maxLineW = lw
  }

  const result: CachedWrapLayout = { lines, maxLineW }
  if (wrappedTextCache.size > 4096) wrappedTextCache.clear()
  wrappedTextCache.set(key, result)
  return result
}

function traceRoundedRect(
  ctx: CanvasCtx,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath()
  if (r <= 0.01) {
    ctx.rect(x, y, w, h)
    return
  }
  const radius = Math.min(r, w * 0.5, h * 0.5)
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

export function drawCanvasGridLines(
  ctx: CanvasCtx,
  viewportX: number,
  viewportY: number,
  zoom: number,
  theme: CanvasBlockTheme,
  clipMinX: number,
  clipMinY: number,
  clipMaxX: number,
  clipMaxY: number,
): void {
  const baseStep = zoom < 0.5 ? 100 : 20
  const step = Math.max(4, baseStep * zoom)
  const ox = ((viewportX % step) + step) % step
  const oy = ((viewportY % step) + step) % step
  const clipW = clipMaxX - clipMinX
  const clipH = clipMaxY - clipMinY
  if (clipW <= 0 || clipH <= 0) return

  const intStep = Math.round(step)
  if (
    Math.abs(step - intStep) <= 0.01 &&
    intStep >= 4 &&
    intStep <= 256 &&
    typeof ctx.createPattern === 'function'
  ) {
    const tileRepeats = Math.max(1, Math.min(8, Math.floor(200 / intStep)))
    const tileSize = intStep * tileRepeats
    const key = `${theme.version}:${tileSize}:${intStep}:${theme.gridLine}`
    if (gridPatternKey !== key || !gridPatternTile) {
      const tile =
        typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(tileSize, tileSize)
          : (() => {
              const c = document.createElement('canvas')
              c.width = tileSize
              c.height = tileSize
              return c
            })()
      const tctx = tile.getContext('2d')
      if (tctx) {
        tctx.clearRect(0, 0, tileSize, tileSize)
        tctx.fillStyle = theme.gridLine
        for (let i = 0; i < tileSize; i += intStep) {
          tctx.fillRect(i, 0, 1, tileSize)
          tctx.fillRect(0, i, tileSize, 1)
        }
        gridPatternTile = tile
        gridPatternObj = ctx.createPattern(tile, 'repeat')
        gridPatternKey = key
      }
    }
    if (gridPatternObj) {
      const tx = Math.round(ox)
      const ty = Math.round(oy)
      ctx.save()
      ctx.translate(tx, ty)
      ctx.fillStyle = gridPatternObj
      ctx.fillRect(clipMinX - tx, clipMinY - ty, clipW, clipH)
      ctx.restore()
      return
    }
  }

  ctx.beginPath()
  const startX = Math.floor((clipMinX - ox) / step) * step + ox
  const startY = Math.floor((clipMinY - oy) / step) * step + oy
  for (let x = startX; x <= clipMaxX; x += step) {
    if (x < clipMinX - 1) continue
    const gx = Math.round(x) + 0.5
    ctx.moveTo(gx, clipMinY)
    ctx.lineTo(gx, clipMaxY)
  }
  for (let y = startY; y <= clipMaxY; y += step) {
    if (y < clipMinY - 1) continue
    const gy = Math.round(y) + 0.5
    ctx.moveTo(clipMinX, gy)
    ctx.lineTo(clipMaxX, gy)
  }
  ctx.strokeStyle = theme.gridLine
  ctx.lineWidth = 1
  ctx.stroke()
}

function getBorderDash(
  style: CanvasValues['stroke_style'],
  sw: number,
): number[] | null {
  if (style !== 'dashed' && style !== 'dotted') return null
  const q = Math.round(sw * 10)
  const key = `${style}:${q}`
  const cached = borderDashCache.get(key)
  if (cached) return cached
  const arr =
    style === 'dashed'
      ? [Math.max(2, sw * 3), Math.max(2, sw * 2)]
      : [Math.max(1, sw), Math.max(1, sw)]
  if (borderDashCache.size > 256) borderDashCache.clear()
  borderDashCache.set(key, arr)
  return arr
}

function getArrowDash(
  style: CanvasValues['stroke_style'],
  sw: number,
): number[] | null {
  if (style !== 'dashed' && style !== 'dotted') return null
  const q = Math.round(sw * 20)
  const key = `${style}:${q}`
  const cached = arrowDashCache.get(key)
  if (cached) return cached
  const arr =
    style === 'dashed'
      ? [sw * 3.5, sw * 2.5]
      : [Math.max(0.1, sw * 0.1), sw * 2.4]
  if (arrowDashCache.size > 256) arrowDashCache.clear()
  arrowDashCache.set(key, arr)
  return arr
}

export function drawShapeDragShadow(
  ctx: CanvasCtx,
  object: CanvasObject,
  x: number,
  y: number,
  theme: CanvasBlockTheme,
): void {
  const w = Math.max(1, object.width)
  const h = Math.max(1, object.height)
  const shape = object.shape
  if (shape === 'arrow' || shape === 'text' || shape === 'pin') return
  const vs = object.visualScale ?? 1
  const keyAlpha = theme.isDark ? 0.28 : 0.1
  const ambAlpha = theme.isDark ? 0.18 : 0.06
  const prevAlpha = ctx.globalAlpha
  ctx.fillStyle = '#000000'
  const drawSil = (ox: number, oy: number, pad: number) => {
    const sx = x + ox * vs - pad * vs
    const sy = y + oy * vs - pad * vs
    const sw = w + pad * vs * 2
    const sh = h + pad * vs * 2
    if (shape === 'ellipse') {
      ctx.beginPath()
      ctx.ellipse(sx + sw * 0.5, sy + sh * 0.5, sw * 0.5, sh * 0.5, 0, 0, Math.PI * 2)
      ctx.fill()
      return
    }
    if (shape === 'diamond') {
      const a = sw * 0.5
      const b = sh * 0.5
      ctx.beginPath()
      ctx.moveTo(sx + a, sy)
      ctx.lineTo(sx + sw, sy + b)
      ctx.lineTo(sx + a, sy + sh)
      ctx.lineTo(sx, sy + b)
      ctx.closePath()
      ctx.fill()
      return
    }
    const baseR =
      object.corner === 'sharp' || isFramelessCanvasBlock(object.block)
        ? 0
        : shape === 'block'
          ? Math.min(8 * object.scale, sw * 0.5, sh * 0.5)
          : Math.min(6 * vs, sw * 0.5, sh * 0.5)
    traceRoundedRect(ctx, sx, sy, sw, sh, baseR > 0 ? baseR + pad * vs : 0)
    ctx.fill()
  }
  ctx.globalAlpha = prevAlpha * ambAlpha
  drawSil(0, 6, 3)
  ctx.globalAlpha = prevAlpha * keyAlpha
  drawSil(0, 2, 1)
  ctx.globalAlpha = prevAlpha
}

export function drawShapeGeometry(
  ctx: CanvasCtx,
  values: Pick<
    CanvasValues,
    | 'shape'
    | 'width'
    | 'height'
    | 'fill'
    | 'stroke'
    | 'stroke_width'
    | 'stroke_style'
    | 'corner'
  > & { visualScale?: number },
  x: number,
  y: number,
  theme: CanvasBlockTheme,
  zoom = 1,
  state?: DrawStyleState,
): void {
  if (values.shape === 'pin') return
  const vs = values.visualScale ?? 1
  const w = Math.max(1, values.width)
  const h = Math.max(1, values.height)
  const fillColor = resolveInkColor(theme, values.fill, 'fill')
  const strokeColor = resolveInkColor(theme, values.stroke, 'stroke')
  const hasFill = fillColor !== 'transparent'
  const sw =
    values.stroke_style === 'none'
      ? 0
      : Math.max(0, values.stroke_width) * vs

  if (values.shape === 'diamond') {
    const a = w * 0.5
    const b = h * 0.5
    if (values.stroke_style === 'solid' && sw > 0) {
      const side = Math.hypot(a, b)
      const ix = a > 0 && b > 0 ? (sw * side) / b : a
      const iy = a > 0 && b > 0 ? (sw * side) / a : b
      if (ix >= a || iy >= b) {
        ctx.beginPath()
        ctx.moveTo(x + a, y)
        ctx.lineTo(x + w, y + b)
        ctx.lineTo(x + a, y + h)
        ctx.lineTo(x, y + b)
        ctx.closePath()
        applyFill(ctx, strokeColor, state)
        ctx.fill()
        return
      }
      if (hasFill) {
        ctx.beginPath()
        ctx.moveTo(x + a, y + iy)
        ctx.lineTo(x + w - ix, y + b)
        ctx.lineTo(x + a, y + h - iy)
        ctx.lineTo(x + ix, y + b)
        ctx.closePath()
        applyFill(ctx, fillColor, state)
        ctx.fill()
      }
      ctx.beginPath()
      ctx.moveTo(x + a, y)
      ctx.lineTo(x + w, y + b)
      ctx.lineTo(x + a, y + h)
      ctx.lineTo(x, y + b)
      ctx.closePath()
      ctx.moveTo(x + a, y + iy)
      ctx.lineTo(x + ix, y + b)
      ctx.lineTo(x + a, y + h - iy)
      ctx.lineTo(x + w - ix, y + b)
      ctx.closePath()
      applyFill(ctx, strokeColor, state)
      ctx.fill('evenodd')
      return
    }

    if (hasFill) {
      ctx.beginPath()
      ctx.moveTo(x + a, y)
      ctx.lineTo(x + w, y + b)
      ctx.lineTo(x + a, y + h)
      ctx.lineTo(x, y + b)
      ctx.closePath()
      applyFill(ctx, fillColor, state)
      ctx.fill()
    }
    if (sw > 0) {
      const side = Math.hypot(a, b)
      const half = sw * 0.5
      const ix = a > 0 && b > 0 ? Math.min(a, (half * side) / b) : 0
      const iy = a > 0 && b > 0 ? Math.min(b, (half * side) / a) : 0
      const dash = getBorderDash(values.stroke_style, sw)
      ctx.beginPath()
      ctx.moveTo(x + a, y + iy)
      ctx.lineTo(x + w - ix, y + b)
      ctx.lineTo(x + a, y + h - iy)
      ctx.lineTo(x + ix, y + b)
      ctx.closePath()
      applyStroke(ctx, strokeColor, state)
      applyLineWidth(ctx, sw, state)
      applyLineJoin(ctx, 'miter', state)
      applyLineCap(ctx, 'butt', state)
      applyLineDash(ctx, dash, state)
      ctx.stroke()
      if (dash) applyLineDash(ctx, null, state)
    }
    return
  }

  if (values.shape === 'ellipse') {
    const cx = x + w * 0.5
    const cy = y + h * 0.5
    const rx = w * 0.5
    const ry = h * 0.5
    if (hasFill) {
      ctx.beginPath()
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
      applyFill(ctx, fillColor, state)
      ctx.fill()
    }
    if (sw > 0) {
      const irx = Math.max(0.5, rx - sw * 0.5)
      const iry = Math.max(0.5, ry - sw * 0.5)
      const dash = getBorderDash(values.stroke_style, sw)
      ctx.beginPath()
      ctx.ellipse(cx, cy, irx, iry, 0, 0, Math.PI * 2)
      applyStroke(ctx, strokeColor, state)
      applyLineWidth(ctx, sw, state)
      applyLineCap(ctx, 'butt', state)
      applyLineDash(ctx, dash, state)
      ctx.stroke()
      if (dash) applyLineDash(ctx, null, state)
    }
    return
  }

  if (values.shape === 'rectangle' || values.shape === 'block') {
    const r = values.corner === 'sharp' ? 0 : Math.min(6 * vs, w * 0.5, h * 0.5)
    const fastRect = r <= 0.01 || r * zoom < 0.9
    if (hasFill) {
      applyFill(ctx, fillColor, state)
      if (fastRect) {
        ctx.fillRect(x, y, w, h)
      } else {
        traceRoundedRect(ctx, x, y, w, h, r)
        ctx.fill()
      }
    }
    if (sw > 0) {
      const half = Math.min(sw * 0.5, w * 0.5, h * 0.5)
      const ir = Math.max(0, r - half)
      const dash = getBorderDash(values.stroke_style, sw)
      applyStroke(ctx, strokeColor, state)
      applyLineWidth(ctx, sw, state)
      applyLineCap(ctx, 'butt', state)
      applyLineDash(ctx, dash, state)
      if (fastRect || ir <= 0.01) {
        ctx.strokeRect(
          x + half,
          y + half,
          Math.max(0.5, w - sw),
          Math.max(0.5, h - sw),
        )
      } else {
        traceRoundedRect(
          ctx,
          x + half,
          y + half,
          Math.max(0.5, w - sw),
          Math.max(0.5, h - sw),
          ir,
        )
        ctx.stroke()
      }
      if (dash) applyLineDash(ctx, null, state)
    }
  }
}

export function drawShapeText(
  ctx: CanvasCtx,
  object: CanvasObject,
  x: number,
  y: number,
  zoom: number,
  theme: CanvasBlockTheme,
  preserveDetail: boolean,
  isEditing: boolean,
  state?: DrawStyleState,
): void {
  if (
    isEditing ||
    object.shape === 'pin' ||
    object.textValue !== undefined ||
    object.text === ''
  ) {
    return
  }
  const vs = object.visualScale ?? 1
  if (vs !== 1) {
    if (vs <= 1e-4) return
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(vs, vs)
    const unscaled: CanvasObject = {
      ...object,
      x: 0,
      y: 0,
      width: object.width / vs,
      height: object.height / vs,
      visualScale: 1,
    }
    drawShapeText(ctx, unscaled, 0, 0, zoom * vs, theme, preserveDetail, false)
    ctx.restore()
    if (state) resetDrawStyleState(state)
    return
  }
  const font = canvasFontMetrics(object.font_size)
  if (
    resolveShapeTextHidden(
      font.px,
      object.width,
      object.height,
      zoom,
      object.shape !== 'text',
      preserveDetail,
    )
  ) {
    return
  }

  const w = object.width
  const h = object.height
  const padX = 6
  const padY = 4
  const fontKey = object.font_size
  const fontStr = theme.fonts[fontKey] ?? `${font.px}px ${theme.fontSans}`
  const baselineOffset =
    theme.fontBaselines[fontKey] ?? (font.lineHeight + font.px * 0.72) * 0.5
  applyFont(ctx, fontStr, state)
  applyFill(ctx, resolveInkColor(theme, object.text_color, 'stroke'), state)
  applyTextBaseline(ctx, 'alphabetic', state)
  applyTextAlign(ctx, object.text_align, state)

  if (object.shape === 'text') {
    const layout = plainTextLayoutCached(ctx, object.text, fontKey)
    const lines = layout.lines
    const boxW = layout.maxLineW + padX * 2
    const boxH = lines.length * font.lineHeight + padY * 2
    const boxX =
      object.text_align === 'left'
        ? x
        : object.text_align === 'right'
          ? x + w - boxW
          : x + (w - boxW) * 0.5
    const boxY =
      object.text_valign === 'top'
        ? y
        : object.text_valign === 'bottom'
          ? y + h - boxH
          : y + (h - boxH) * 0.5
    const drawX =
      object.text_align === 'left'
        ? boxX + padX
        : object.text_align === 'right'
          ? boxX + boxW - padX
          : boxX + boxW * 0.5
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] as string
      if (line.length === 0) continue
      ctx.fillText(line, drawX, boxY + padY + i * font.lineHeight + baselineOffset)
    }
    return
  }

  const maxContainerW = object.shape === 'diamond' ? w * 0.6 : w
  const maxContainerH = object.shape === 'diamond' ? h * 0.56 : h
  const innerW = Math.max(1, maxContainerW - padX * 2)
  const wrapped = wrapTextCached(ctx, object.text, innerW, fontKey)
  const naturalW = wrapped.maxLineW + padX * 2
  const naturalH = wrapped.lines.length * font.lineHeight + padY * 2
  const boxW = Math.min(maxContainerW, naturalW)
  const boxH = Math.min(maxContainerH, naturalH)

  const boxX =
    object.text_align === 'left'
      ? x
      : object.text_align === 'right'
        ? x + w - boxW
        : x + (w - boxW) * 0.5
  const boxY =
    object.text_valign === 'top'
      ? y
      : object.text_valign === 'bottom'
        ? y + h - boxH
        : y + (h - boxH) * 0.5

  const needsClip =
    naturalH > maxContainerH + 0.5 || naturalW > maxContainerW + 0.5
  if (needsClip) {
    const sw =
      object.stroke_style === 'none' || object.shape === 'diamond'
        ? 0
        : Math.max(0, object.stroke_width)
    const clipX = Math.max(boxX, x + sw)
    const clipY = Math.max(boxY, y + sw)
    const clipR = Math.min(boxX + boxW, x + w - sw)
    const clipB = Math.min(boxY + boxH, y + h - sw)
    ctx.save()
    ctx.beginPath()
    ctx.rect(clipX, clipY, Math.max(0, clipR - clipX), Math.max(0, clipB - clipY))
    ctx.clip()
  }

  const drawX =
    object.text_align === 'left'
      ? boxX + padX
      : object.text_align === 'right'
        ? boxX + boxW - padX
        : boxX + boxW * 0.5

  for (let i = 0; i < wrapped.lines.length; i += 1) {
    const line = wrapped.lines[i] as string
    const lineTop = boxY + padY + i * font.lineHeight
    if (needsClip && lineTop > boxY + boxH) break
    if (line.length === 0) continue
    ctx.fillText(line, drawX, lineTop + baselineOffset)
  }

  if (needsClip) {
    ctx.restore()
    if (state) resetDrawStyleState(state)
  }
}

export function drawSkeletonBlockObject(
  ctx: CanvasCtx,
  object: CanvasObject,
  block: CanvasBlockValue,
  x: number,
  y: number,
  barHeight: number,
  zoom: number,
  theme: CanvasBlockTheme,
  linkLabel: (link: NonNullable<CanvasObject['links']['text']>) => string,
  drawShadow: boolean,
  state?: DrawStyleState,
): void {
  const w = object.width
  const h = object.height
  if (isFramelessCanvasBlock(block)) {
    applyFill(ctx, theme.skeletonBar, state)
    ctx.fillRect(x, y, w, h)
    return
  }
  const scale = object.scale
  const sharp = object.corner === 'sharp'
  const r = sharp ? 0 : Math.min(8 * scale, w * 0.5, h * 0.5)
  const fastRect = r <= 0.01 || r * zoom < 0.9

  if (drawShadow) {
    applyFill(ctx, theme.blockShadowKey, state)
    if (fastRect) {
      ctx.fillRect(x, y + 2 * scale, w, h + 1 * scale)
    } else {
      traceRoundedRect(ctx, x, y + 2 * scale, w, h + 1 * scale, r)
      ctx.fill()
    }
  }

  applyFill(ctx, theme.page, state)
  if (fastRect) {
    ctx.fillRect(x, y, w, h)
  } else {
    traceRoundedRect(ctx, x, y, w, h, r)
    ctx.fill()
  }

  const barH = Math.min(barHeight * scale, h)
  const tinted = object.fill !== 'transparent'
  if (tinted && barH > 0.5) {
    const fillColor = resolveInkColor(theme, object.fill, 'fill')
    applyFill(ctx, fillColor, state)
    if (fastRect) {
      ctx.fillRect(x, y, w, barH)
    } else if (barH < h && typeof ctx.roundRect === 'function') {
      ctx.beginPath()
      ctx.roundRect(x, y, w, barH, [r, r, 0, 0])
      ctx.fill()
    } else {
      traceRoundedRect(ctx, x, y, w, barH, r)
      ctx.fill()
    }
  }

  if (barH < h - 0.5) {
    ctx.beginPath()
    ctx.moveTo(x, y + barH)
    ctx.lineTo(x + w, y + barH)
    applyStroke(ctx, theme.border, state)
    applyLineWidth(ctx, Math.max(0.5, scale), state)
    applyLineDash(ctx, null, state)
    ctx.stroke()
  }

  const titlePx = 12 * scale
  if (titlePx * zoom >= 4 && w > 28 * scale) {
    const title = canvasBlockTitle(object, block, linkLabel)
    const titleFont = `500 ${titlePx}px ${theme.fontSans}`
    const titleKey = `bt:${Math.round(titlePx * 10)}`
    applyFont(ctx, titleFont, state)
    applyFill(ctx, tinted ? theme.text : theme.muted, state)
    applyTextBaseline(ctx, 'middle', state)
    applyTextAlign(ctx, 'left', state)
    const textX = x + 12 * scale
    const availW = w - 20 * scale
    const label = truncateTextCached(ctx, title, availW, titleKey)
    if (label) {
      ctx.fillText(label, textX, y + barH * 0.5)
    }
  }

  const bodyH = h - barH
  if (bodyH >= 16 * scale && w >= 24 * scale) {
    const padX = Math.min(16 * scale, w * 0.12)
    const padY = Math.min(14 * scale, bodyH * 0.18)
    const lineH = Math.max(2, Math.min(10 * scale, (bodyH - padY * 2) * 0.22))
    if (lineH * zoom >= 0.75) {
      const gap = Math.max(2, Math.min(10 * scale, lineH))
      const innerW = Math.max(4, w - padX * 2)
      const barR = lineH * 0.5
      const fastBar = barR * zoom < 1
      applyFill(ctx, theme.skeletonBar, state)
      for (let i = 0; i < 3; i += 1) {
        const ly = y + barH + padY + i * (lineH + gap)
        if (ly + lineH > y + h - 2 * scale) break
        const ratio = i === 0 ? 0.82 : i === 1 ? 0.64 : 0.44
        if (fastBar) {
          ctx.fillRect(x + padX, ly, innerW * ratio, lineH)
        } else {
          traceRoundedRect(ctx, x + padX, ly, innerW * ratio, lineH, barR)
          ctx.fill()
        }
      }
    }
  }

  const inked = object.stroke !== 'ink' && object.stroke_style !== 'none'
  const bw = inked ? object.stroke_width * scale : 1 * scale
  const bStyle = inked ? object.stroke_style : 'solid'
  const bColor = inked
    ? resolveInkColor(theme, object.stroke, 'stroke')
    : theme.borderStrong
  if (bw > 0) {
    const half = bw * 0.5
    const dash = getBorderDash(bStyle, bw)
    applyStroke(ctx, bColor, state)
    applyLineWidth(ctx, bw, state)
    applyLineDash(ctx, dash, state)
    if (fastRect) {
      ctx.strokeRect(
        x + half,
        y + half,
        Math.max(0.5, w - bw),
        Math.max(0.5, h - bw),
      )
    } else {
      traceRoundedRect(
        ctx,
        x + half,
        y + half,
        Math.max(0.5, w - bw),
        Math.max(0.5, h - bw),
        Math.max(0, r - half),
      )
      ctx.stroke()
    }
    if (dash) applyLineDash(ctx, null, state)
  }
}

function getCachedArrowGeom(route: ArrowRoute): CachedArrowRouteGeom {
  const existing = arrowGeomCache.get(route)
  if (existing) return existing

  const path = route.path
  let shaftPath2d: Path2D | null = null
  let collapsedPath2d: Path2D | null = null
  if (typeof Path2D !== 'undefined') {
    if (route.svgPath) {
      shaftPath2d = new Path2D(route.svgPath)
    } else if (path.length >= 2) {
      const p = new Path2D()
      const first = path[0] as Point
      p.moveTo(first.x, first.y)
      for (let i = 1; i < path.length; i += 1) {
        const pt = path[i] as Point
        p.lineTo(pt.x, pt.y)
      }
      shaftPath2d = p
    }
    if (path.length > 2) {
      const first = path[0] as Point
      const last = path[path.length - 1] as Point
      const c = new Path2D()
      c.moveTo(first.x, first.y)
      c.lineTo(last.x, last.y)
      collapsedPath2d = c
    }
  }

  let totalLength = 0
  for (let i = 1; i < path.length; i += 1) {
    const prev = path[i - 1] as Point
    const curr = path[i] as Point
    totalLength += Math.hypot(curr.x - prev.x, curr.y - prev.y)
  }
  const spanWorld = route.bounds
    ? Math.max(route.bounds.width, route.bounds.height)
    : 0
  const maxDeviation = path.length > 2 ? arrowPathMaxDeviation(path) : 0

  const entry: CachedArrowRouteGeom = {
    shaftPath2d,
    collapsedPath2d,
    maxDeviation,
    totalLength,
    spanWorld,
  }
  arrowGeomCache.set(route, entry)
  return entry
}

function traceArrowHead(
  ctx: CanvasCtx,
  tip: Point,
  before: Point,
  strokeWidth: number,
  totalLength: number,
): boolean {
  const tipDx = tip.x - before.x
  const tipDy = tip.y - before.y
  if (Math.hypot(tipDx, tipDy) <= 0.001) return false
  const rawLength = 8 + strokeWidth * 2
  const back = Math.atan2(before.y - tip.y, before.x - tip.x)
  const spread = (26 * Math.PI) / 180
  const length = Math.min(rawLength, Math.max(8, totalLength * 0.75))
  const leftX = tip.x + Math.cos(back - spread) * length
  const leftY = tip.y + Math.sin(back - spread) * length
  const rightX = tip.x + Math.cos(back + spread) * length
  const rightY = tip.y + Math.sin(back + spread) * length
  ctx.moveTo(leftX, leftY)
  ctx.lineTo(tip.x, tip.y)
  ctx.lineTo(rightX, rightY)
  return true
}

function strokePolylineFallback(ctx: CanvasCtx, path: readonly Point[]): void {
  if (path.length < 2) return
  ctx.beginPath()
  const first = path[0] as Point
  ctx.moveTo(first.x, first.y)
  for (let i = 1; i < path.length; i += 1) {
    const pt = path[i] as Point
    ctx.lineTo(pt.x, pt.y)
  }
  ctx.stroke()
}

export function drawCanvasArrow(
  ctx: CanvasCtx,
  object: CanvasObject,
  route: ArrowRoute,
  zoom: number,
  theme: CanvasBlockTheme,
  isSelected: boolean,
  preserveDetail: boolean,
  draggingMany: boolean,
  translateDx = 0,
  translateDy = 0,
  state?: DrawStyleState,
): void {
  const path = route.path
  if (path.length < 2) return
  const geom = getCachedArrowGeom(route)
  const strokeWidth = arrowRenderStrokeWidth(object.stroke_width, zoom)
  if (strokeWidth <= 0) return

  const strokeColor =
    object.customStrokeColor ?? resolveInkColor(theme, object.stroke, 'stroke')
  const arrowHeads = object.arrowHeads ?? 'end'
  const showEndHead = arrowHeads !== 'none'
  const showStartHead = arrowHeads === 'both'
  const hideHead = resolveArrowHeadHidden(
    geom.spanWorld,
    strokeWidth,
    zoom,
    preserveDetail,
  )
  const hideDash = resolveArrowDashHidden(
    object.stroke_style,
    geom.spanWorld,
    strokeWidth,
    zoom,
    preserveDetail,
  )
  const collapseBend =
    object.arrow_style === 'elbow' &&
    path.length > 2 &&
    object.points.length === 0 &&
    resolveArrowBendCollapsed(geom.maxDeviation, false, zoom, preserveDetail)

  const dash = hideDash ? null : getArrowDash(object.stroke_style, strokeWidth)
  const shifted = translateDx !== 0 || translateDy !== 0
  if (shifted) {
    ctx.save()
    ctx.translate(translateDx, translateDy)
  }

  applyLineCap(ctx, 'round', state)
  applyLineJoin(ctx, 'round', state)

  const tip = path[path.length - 1] as Point
  const before = collapseBend
    ? (path[0] as Point)
    : (path[path.length - 2] as Point)
  const startTip = path[0] as Point
  const afterStart = collapseBend ? tip : (path[1] as Point)
  const headLen = collapseBend
    ? Math.hypot(tip.x - before.x, tip.y - before.y)
    : geom.totalLength

  if (isSelected && !draggingMany) {
    const inv = 1 / Math.max(0.05, zoom)
    applyStroke(ctx, theme.accentArrowGlow, state)
    applyLineWidth(ctx, strokeWidth + 3 * inv, state)
    applyLineDash(ctx, null, state)
    if (collapseBend && geom.collapsedPath2d) {
      ctx.stroke(geom.collapsedPath2d)
    } else if (!collapseBend && geom.shaftPath2d) {
      ctx.stroke(geom.shaftPath2d)
    } else {
      strokePolylineFallback(ctx, collapseBend ? [before, tip] : path)
    }
    if (!hideHead) {
      ctx.beginPath()
      let drewHead = false
      if (showEndHead && traceArrowHead(ctx, tip, before, strokeWidth, headLen)) {
        drewHead = true
      }
      if (
        showStartHead &&
        traceArrowHead(ctx, startTip, afterStart, strokeWidth, headLen)
      ) {
        drewHead = true
      }
      if (drewHead) ctx.stroke()
    }
  }

  applyStroke(ctx, strokeColor, state)
  applyLineWidth(ctx, strokeWidth, state)
  applyLineDash(ctx, dash, state)

  if (collapseBend && geom.collapsedPath2d) {
    ctx.stroke(geom.collapsedPath2d)
  } else if (!collapseBend && geom.shaftPath2d) {
    ctx.stroke(geom.shaftPath2d)
  } else {
    strokePolylineFallback(ctx, collapseBend ? [before, tip] : path)
  }

  if (dash) applyLineDash(ctx, null, state)

  if (!hideHead) {
    ctx.beginPath()
    let drewHead = false
    if (showEndHead && traceArrowHead(ctx, tip, before, strokeWidth, headLen)) {
      drewHead = true
    }
    if (
      showStartHead &&
      traceArrowHead(ctx, startTip, afterStart, strokeWidth, headLen)
    ) {
      drewHead = true
    }
    if (drewHead) ctx.stroke()
  }

  const label = object.text.trim()
  if (label !== '' && geom.totalLength * zoom >= 44) {
    const halfDist = geom.totalLength * 0.5
    let acc = 0
    let midX = (startTip.x + tip.x) * 0.5
    let midY = (startTip.y + tip.y) * 0.5
    for (let i = 1; i < path.length; i += 1) {
      const a = path[i - 1] as Point
      const b = path[i] as Point
      const seg = Math.hypot(b.x - a.x, b.y - a.y)
      if (acc + seg >= halfDist && seg > 1e-6) {
        const t = (halfDist - acc) / seg
        midX = a.x + (b.x - a.x) * t
        midY = a.y + (b.y - a.y) * t
        break
      }
      acc += seg
    }
    const inv = 1 / Math.max(0.05, zoom)
    ctx.save()
    ctx.translate(midX, midY)
    ctx.scale(inv, inv)
    const fontStr = `500 11px ${theme.fontSans}`
    ctx.font = fontStr
    const shownText = truncateTextCached(ctx, label, 142, 'arrow-label:11')
    if (shownText !== '') {
      const tw = measureTextWidthCached(ctx, shownText, 'arrow-label:11')
      const pillW = tw + 14
      const pillH = 20
      traceRoundedRect(ctx, -pillW * 0.5, -pillH * 0.5, pillW, pillH, 10)
      ctx.fillStyle = theme.island
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = isSelected ? theme.accent : theme.border
      ctx.stroke()
      ctx.fillStyle = theme.text
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(shownText, 0, 0.5)
    }
    ctx.restore()
    if (state) resetDrawStyleState(state)
  }

  if (shifted) {
    ctx.restore()
    if (state) resetDrawStyleState(state)
  }
}

export function drawArrowPreview(
  ctx: CanvasCtx,
  preview: CanvasArrowPreviewVisual,
  zoom: number,
  theme: CanvasBlockTheme,
): void {
  const path = preview.path
  if (path.length < 2) return
  const strokeWidth = arrowRenderStrokeWidth(preview.stroke_width, zoom)
  if (strokeWidth <= 0) return
  const strokeColor = resolveInkColor(theme, preview.stroke, 'stroke')
  const dash = getArrowDash(preview.stroke_style, strokeWidth)

  ctx.save()
  ctx.globalAlpha = preview.detached ? 0.35 : 0.55
  ctx.strokeStyle = strokeColor
  ctx.lineWidth = strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (dash) ctx.setLineDash(dash)
  if (preview.svgPath && typeof Path2D !== 'undefined') {
    ctx.stroke(new Path2D(preview.svgPath))
  } else {
    strokePolylineFallback(ctx, path)
  }
  if (dash) ctx.setLineDash([])

  let totalLength = 0
  for (let i = 1; i < path.length; i += 1) {
    const a = path[i - 1] as Point
    const b = path[i] as Point
    totalLength += Math.hypot(b.x - a.x, b.y - a.y)
  }
  const tip = path[path.length - 1] as Point
  const before = path[path.length - 2] as Point
  ctx.beginPath()
  if (traceArrowHead(ctx, tip, before, strokeWidth, totalLength)) {
    ctx.stroke()
  }
  ctx.restore()
}

export function drawAnchorView(
  ctx: CanvasCtx,
  view: CanvasAnchorViewVisual,
  zoom: number,
  theme: CanvasBlockTheme,
): void {
  const inv = 1 / Math.max(0.05, zoom)
  for (let i = 0; i < view.anchors.length; i += 1) {
    const anchor = view.anchors[i] as CanvasAnchor
    const at = anchorPoint(view.object, anchor)
    const active = view.active === anchor
    const radius = (active ? 5.5 : 3.5) * inv
    if (active) {
      ctx.beginPath()
      ctx.arc(at.x, at.y, radius + 4 * inv, 0, Math.PI * 2)
      ctx.fillStyle = theme.accentAnchorHalo
      ctx.fill()
    }
    ctx.beginPath()
    ctx.arc(at.x, at.y, radius, 0, Math.PI * 2)
    ctx.fillStyle = active ? theme.accent : theme.island
    ctx.fill()
    ctx.lineWidth = 1.5 * inv
    ctx.strokeStyle = theme.accent
    ctx.stroke()
  }
}

export function drawHoverConnector(
  ctx: CanvasCtx,
  connector: CanvasHoverConnectorVisual,
  zoom: number,
  theme: CanvasBlockTheme,
  hovered: boolean,
): void {
  const inv = 1 / Math.max(0.05, zoom)
  const scale = hovered ? 1.25 : 1
  const r = 5 * inv * scale
  ctx.beginPath()
  ctx.arc(connector.at.x, connector.at.y, r + 1 * inv, 0, Math.PI * 2)
  ctx.fillStyle = theme.accent
  ctx.fill()

  ctx.beginPath()
  ctx.arc(connector.at.x, connector.at.y, r, 0, Math.PI * 2)
  ctx.fillStyle = theme.accent
  ctx.fill()
  ctx.lineWidth = 2 * inv
  ctx.strokeStyle = theme.paper
  ctx.stroke()
}

export function drawEditedArrowHandles(
  ctx: CanvasCtx,
  arrow: CanvasObject,
  route: ArrowRoute,
  zoom: number,
  coarse: boolean,
  theme: CanvasBlockTheme,
  hoveredControl: CanvasHoveredControl | null,
): void {
  const inv = 1 / Math.max(0.05, zoom)
  const dotR = (coarse ? 7.5 : 5.5) * inv
  const ghostR = (coarse ? 6 : 4.5) * inv
  const path = route.path
  const midpoints = route.midpoints

  for (let i = 0; i < midpoints.length; i += 1) {
    const mp = midpoints[i]
    if (!mp || mp.span * zoom < 36) continue
    const isHover =
      hoveredControl?.kind === 'midpoint' && hoveredControl.leg === mp.leg
    const r = ghostR * (isHover ? 1.35 : 1)
    ctx.beginPath()
    ctx.arc(mp.point.x, mp.point.y, r + 2 * inv, 0, Math.PI * 2)
    ctx.fillStyle = theme.paper
    ctx.fill()

    ctx.beginPath()
    ctx.arc(mp.point.x, mp.point.y, r, 0, Math.PI * 2)
    ctx.fillStyle = isHover ? theme.accent : theme.island
    ctx.fill()
    ctx.lineWidth = 1.5 * inv
    ctx.strokeStyle = theme.accent
    if (!isHover) ctx.setLineDash([2.5 * inv, 2 * inv])
    ctx.stroke()
    if (!isHover) ctx.setLineDash([])
  }

  const endPoints: Array<{ pt: Point | undefined; end: 'start' | 'end' }> = [
    { pt: path[0], end: 'start' },
    { pt: path[path.length - 1], end: 'end' },
  ]
  for (let i = 0; i < endPoints.length; i += 1) {
    const entry = endPoints[i]
    if (!entry?.pt) continue
    const isHover =
      hoveredControl?.kind === 'end' && hoveredControl.end === entry.end
    const r = dotR * (isHover ? 1.35 : 1)
    ctx.beginPath()
    ctx.arc(entry.pt.x, entry.pt.y, r + 2 * inv, 0, Math.PI * 2)
    ctx.fillStyle = theme.paper
    ctx.fill()

    ctx.beginPath()
    ctx.arc(entry.pt.x, entry.pt.y, r, 0, Math.PI * 2)
    ctx.fillStyle = theme.accent
    ctx.fill()
    ctx.lineWidth = 2 * inv
    ctx.strokeStyle = theme.accent
    ctx.stroke()
  }

  for (let i = 0; i < arrow.points.length; i += 1) {
    const pt = arrow.points[i]
    if (!pt) continue
    const isHover =
      hoveredControl?.kind === 'point' && hoveredControl.index === i
    const r = dotR * (isHover ? 1.35 : 1)
    ctx.beginPath()
    ctx.arc(pt.x, pt.y, r + 2 * inv, 0, Math.PI * 2)
    ctx.fillStyle = theme.paper
    ctx.fill()

    ctx.beginPath()
    ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2)
    ctx.fillStyle = isHover ? theme.accent : theme.island
    ctx.fill()
    ctx.lineWidth = 2 * inv
    ctx.strokeStyle = theme.accent
    ctx.stroke()
  }
}

export function selectionHandleWorldPosition(
  bounds: Rect,
  handle: CanvasHandle,
  zoom: number,
): Point {
  const pad = 4 / Math.max(0.05, zoom)
  const left = bounds.x - pad
  const right = bounds.x + bounds.width + pad
  const cx = bounds.x + bounds.width * 0.5
  const top = bounds.y - pad
  const bottom = bounds.y + bounds.height + pad
  const cy = bounds.y + bounds.height * 0.5
  switch (handle) {
    case 'nw':
      return { x: left, y: top }
    case 'n':
      return { x: cx, y: top }
    case 'ne':
      return { x: right, y: top }
    case 'e':
      return { x: right, y: cy }
    case 'se':
      return { x: right, y: bottom }
    case 's':
      return { x: cx, y: bottom }
    case 'sw':
      return { x: left, y: bottom }
    case 'w':
      return { x: left, y: cy }
  }
}

export function drawSelectionOverlay(
  ctx: CanvasCtx,
  bounds: Rect,
  selectedGroup: boolean,
  selectedShapes: readonly CanvasObject[],
  movingShapeIds: ReadonlySet<string> | undefined,
  moveOffset: { dx: number; dy: number } | null,
  translateSelectionBox: boolean,
  canWrite: boolean,
  zoom: number,
  coarse: boolean,
  theme: CanvasBlockTheme,
  canResize = true,
): void {
  const inv = 1 / Math.max(0.05, zoom)
  const dx = translateSelectionBox && moveOffset ? moveOffset.dx : 0
  const dy = translateSelectionBox && moveOffset ? moveOffset.dy : 0
  const bx = bounds.x + dx
  const by = bounds.y + dy
  const bw = bounds.width
  const bh = bounds.height
  const offset = 4 * inv

  ctx.strokeStyle = theme.accent
  ctx.lineWidth = 1 * inv
  ctx.strokeRect(
    bx - offset,
    by - offset,
    bw + offset * 2,
    bh + offset * 2,
  )

  if (selectedGroup) {
    ctx.save()
    ctx.strokeStyle = theme.accentGroupStroke
    ctx.lineWidth = 1 * inv
    ctx.setLineDash([4 * inv, 3 * inv])
    for (let i = 0; i < selectedShapes.length; i += 1) {
      const m = selectedShapes[i]
      if (!m) continue
      const mx =
        m.x +
        (moveOffset && (translateSelectionBox || movingShapeIds?.has(m.id))
          ? moveOffset.dx
          : 0)
      const my =
        m.y +
        (moveOffset && (translateSelectionBox || movingShapeIds?.has(m.id))
          ? moveOffset.dy
          : 0)
      ctx.strokeRect(
        mx - 1 * inv,
        my - 1 * inv,
        m.width + 2 * inv,
        m.height + 2 * inv,
      )
    }
    ctx.setLineDash([])
    ctx.restore()

    ctx.save()
    ctx.translate(bx - 4 * inv, by - 7 * inv)
    ctx.scale(inv, inv)
    ctx.font = `500 11px ${theme.fontSans}`
    const label = 'Group'
    const textW = measureTextWidthCached(ctx, label)
    const pillW = textW + 12
    const pillH = 17
    traceRoundedRect(ctx, 0, -pillH, pillW, pillH, 6)
    ctx.fillStyle = theme.accent
    ctx.fill()
    ctx.fillStyle = theme.onAccent
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillText(label, 6, -pillH * 0.5)
    ctx.restore()
  }

  if (canWrite && canResize) {
    const size = (coarse ? 12 : 8) * inv
    const half = size * 0.5
    const r = 2 * inv
    const effBounds: Rect = { x: bx, y: by, width: bw, height: bh }
    ctx.fillStyle = theme.island
    ctx.strokeStyle = theme.accent
    ctx.lineWidth = 1 * inv
    for (let i = 0; i < CANVAS_HANDLES.length; i += 1) {
      const handle = CANVAS_HANDLES[i] as CanvasHandle
      const pos = selectionHandleWorldPosition(effBounds, handle, zoom)
      traceRoundedRect(ctx, pos.x - half, pos.y - half, size, size, r)
      ctx.fill()
      ctx.stroke()
    }
  }
}

export function drawSnapGuides(
  ctx: CanvasCtx,
  guides: readonly CanvasSnapGuide[],
  zoom: number,
  theme: CanvasBlockTheme,
): void {
  if (guides.length === 0) return
  const inv = 1 / Math.max(0.05, zoom)
  ctx.fillStyle = theme.accent
  for (let i = 0; i < guides.length; i += 1) {
    const g = guides[i]
    if (!g) continue
    if (g.axis === 'x') {
      ctx.fillRect(
        g.at - 0.5 * inv,
        g.from,
        1 * inv,
        Math.max(1, g.to - g.from),
      )
    } else {
      ctx.fillRect(
        g.from,
        g.at - 0.5 * inv,
        Math.max(1, g.to - g.from),
        1 * inv,
      )
    }
  }
}

export function drawMarqueeRect(
  ctx: CanvasCtx,
  rect: Rect,
  zoom: number,
  theme: CanvasBlockTheme,
): void {
  const inv = 1 / Math.max(0.05, zoom)
  ctx.fillStyle = theme.accentMarqueeFill
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height)
  ctx.strokeStyle = theme.accent
  ctx.lineWidth = 1 * inv
  ctx.strokeRect(rect.x, rect.y, rect.width, rect.height)
}

export function drawRemoteSelectionFrames(
  ctx: CanvasCtx,
  frames: readonly CanvasRemoteFrame[],
  movingShapeIds: ReadonlySet<string> | undefined,
  rigidArrowIds: ReadonlySet<string> | undefined,
  moveOffset: { dx: number; dy: number } | null,
  zoom: number,
  theme: CanvasBlockTheme,
): void {
  const inv = 1 / Math.max(0.05, zoom)
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]
    if (!frame) continue
    const shifted =
      moveOffset !== null &&
      (movingShapeIds?.has(frame.objectId) ||
        rigidArrowIds?.has(frame.objectId))
    const fx = frame.x + (shifted ? moveOffset.dx : 0)
    const fy = frame.y + (shifted ? moveOffset.dy : 0)
    const gap = (4 + frame.ring * 4) * inv

    ctx.strokeStyle = frame.color
    ctx.lineWidth = 2 * inv
    ctx.strokeRect(
      fx - gap,
      fy - gap,
      frame.width + gap * 2,
      frame.height + gap * 2,
    )

    if (frame.name) {
      ctx.save()
      ctx.translate(fx - gap, fy - gap - 3 * inv)
      ctx.scale(inv, inv)
      ctx.font = `500 11px ${theme.fontSans}`
      const textW = measureTextWidthCached(ctx, frame.name)
      const pillW = textW + 12
      const pillH = 18
      traceRoundedRect(ctx, 0, -pillH, pillW, pillH, 8)
      ctx.fillStyle = frame.color
      ctx.fill()
      ctx.fillStyle = '#ffffff'
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'left'
      ctx.fillText(frame.name, 6, -pillH * 0.5)
      ctx.restore()
    }
  }
}

export function drawRemotePointers(
  ctx: CanvasCtx,
  pointers: readonly CanvasRemotePointerVisual[],
  zoom: number,
  theme: CanvasBlockTheme,
  onAvatarReady: () => void,
): void {
  if (pointers.length === 0) return
  const inv = 1 / Math.max(0.05, zoom)
  for (let i = 0; i < pointers.length; i += 1) {
    const ptr = pointers[i]
    if (!ptr) continue
    ctx.save()
    ctx.translate(ptr.x, ptr.y)
    ctx.scale(inv, inv)

    ctx.fillStyle = ptr.color
    const cursorPath = getCursorPath2d()
    if (cursorPath) {
      ctx.fill(cursorPath)
    } else {
      ctx.beginPath()
      ctx.moveTo(2, 1)
      ctx.lineTo(13, 7.5)
      ctx.lineTo(8, 8.7)
      ctx.lineTo(6, 14)
      ctx.closePath()
      ctx.fill()
    }

    ctx.font = `500 11px ${theme.fontSans}`
    const labelW = measureTextWidthCached(ctx, ptr.name)
    const pillX = 10
    const pillY = 14
    const pillH = 18
    const pillW = 2 + 14 + 4 + labelW + 6
    traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 8)
    ctx.fillStyle = ptr.color
    ctx.fill()

    const avX = pillX + 2
    const avY = pillY + 2
    const avSize = 14
    let drewImg = false
    if (ptr.avatar && typeof Image !== 'undefined') {
      let cached = avatarImageCache.get(ptr.avatar)
      if (!cached) {
        const img = new Image()
        cached = { img, loaded: false, failed: false }
        avatarImageCache.set(ptr.avatar, cached)
        img.onload = () => {
          if (cached) cached.loaded = true
          onAvatarReady()
        }
        img.onerror = () => {
          if (cached) cached.failed = true
        }
        img.src = ptr.avatar
      }
      if (cached.loaded && !cached.failed) {
        ctx.save()
        ctx.beginPath()
        ctx.arc(avX + avSize * 0.5, avY + avSize * 0.5, avSize * 0.5, 0, Math.PI * 2)
        ctx.clip()
        ctx.drawImage(cached.img, avX, avY, avSize, avSize)
        ctx.restore()
        drewImg = true
      }
    }

    if (!drewImg) {
      ctx.beginPath()
      ctx.arc(avX + avSize * 0.5, avY + avSize * 0.5, avSize * 0.5, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.25)'
      ctx.fill()
      const initial = (ptr.name.trim()[0] ?? '?').toUpperCase()
      ctx.font = `700 9px ${theme.fontSans}`
      ctx.fillStyle = '#ffffff'
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'center'
      ctx.fillText(initial, avX + avSize * 0.5, avY + avSize * 0.5 + 0.5)
    }

    ctx.font = `500 11px ${theme.fontSans}`
    ctx.fillStyle = '#ffffff'
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillText(ptr.name, avX + avSize + 4, pillY + pillH * 0.5)

    ctx.restore()
  }
}
