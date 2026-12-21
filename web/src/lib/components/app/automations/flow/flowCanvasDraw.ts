import {
  formatTraceDuration,
  type TraceStepStatus,
} from '@/lib/models/automations/automations'
import {
  compactTypeLabel,
  type NodePort,
  type PortKind,
} from '@/lib/models/automations/flowGraph'
import {
  FLOW_GRID_SIZE,
  type FlowEdgeLod,
  type FlowNodeLod,
  GATE_HEADER_HEIGHT,
  MAP_SUMMARY_HEIGHT,
  NODE_HEADER_HEIGHT,
  PORT_ROW_HEIGHT,
} from '@/lib/models/automations/flowLayout'
import type { FlowIconName } from './FlowIcon.svelte'
import type {
  FlowCardCategory,
  FlowPortVisualState,
  FlowRemoteSelector,
} from './flowCardTypes'
import { drawFlowIcon } from './flowCanvasIcons'
import {
  dataTypeBucket,
  type FlowCanvasTheme,
  nodeAccentColors,
} from './flowCanvasTheme'

export type CanvasCtx =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D

export type RefTextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'ref'; name: string }

const REF_STOP_RE =
  /\s+(?:(?:==|!=|>=|<=|[=><+→])(?=\s|$)|closed(?=\s+or\b|$)|(?:comment added|reply added|reaction added|reaction removed|like added|like removed|dislike added|dislike removed|vote added|vote removed|deadline reached|task completed|task due|changed|changes|added|removed|equals|does not equal|contains|does not contain|greater than|greater or equal|less than|less or equal|after|on or after|before|on or before|is empty|is not empty|is set|starts with|ends with|matches|any item|every item)\b)|\s*[›()[\]{},"#]|\.(?:checked|label|changed|added|removed|comment_added|reply_added|reaction_added|reaction_removed|like_added|like_removed|dislike_added|dislike_removed|vote_added|vote_removed|closed|deadline|task_completed|task_due|trim|lower|upper|length|count|sum|first|last|nth|map|filter)\b/i

export function parseRefTextSegments(text: string): RefTextSegment[] {
  if (!text.includes('#')) return [{ kind: 'text', text }]
  const out: RefTextSegment[] = []
  let cursor = 0
  while (cursor < text.length) {
    const hashIdx = text.indexOf('#', cursor)
    if (hashIdx === -1) {
      out.push({ kind: 'text', text: text.slice(cursor) })
      break
    }
    if (text[hashIdx + 1] === '{') {
      out.push({ kind: 'text', text: text.slice(cursor, hashIdx + 2) })
      cursor = hashIdx + 2
      continue
    }
    if (hashIdx > cursor) {
      out.push({ kind: 'text', text: text.slice(cursor, hashIdx) })
    }
    const rest = text.slice(hashIdx + 1)
    const stopMatch = REF_STOP_RE.exec(rest)
    const rawToken = (
      stopMatch ? rest.slice(0, stopMatch.index) : rest
    ).trimEnd()
    if (!rawToken) {
      out.push({ kind: 'text', text: '#' })
      cursor = hashIdx + 1
      continue
    }
    const name = rawToken
      .replace(/^(?:Checklist|Table|Comments|Poll|Recurring tasks):\s*/i, '')
      .trim()
    out.push({ kind: 'ref', name: name || rawToken })
    cursor = hashIdx + 1 + rawToken.length
  }
  return out
}

export interface CanvasNodeVisual {
  id: string
  category: FlowCardCategory
  variant: 'standard' | 'value' | 'gate'
  anchor: 'start' | 'end' | 'input' | null
  isMapList: boolean
  canOpenMap: boolean
  mapSummary: string | null
  icon: FlowIconName
  kindLabel: string
  upperKind: string
  title: string
  summary: string
  displayTitle: string
  refSegments: readonly RefTextSegment[]
  outputTypeLabel: string | null
  valueTypeName: string | null
  x: number
  y: number
  width: number
  height: number
  ports: readonly NodePort[]
  inPorts: readonly NodePort[]
  outPorts: readonly NodePort[]
  portTypeLabels: Readonly<Record<string, string>>
  errorCount: number
  errorRelated: boolean
  errorFocused: boolean
  errorPorts: Readonly<Record<string, string>>
  hasPortErrors: boolean
  collision: boolean
  selected: boolean
  hovered: boolean
  focused: boolean
  traceActive: boolean
  traceVisited: boolean
  traceStatus: TraceStepStatus | null
  traceDurationUs: number | null
  traceFocused: boolean
  remoteSelectors: readonly FlowRemoteSelector[]
  accentColor: string
  accentBg: string
  iconBg: string
  iconBorder: string
  skeletonBorder: string
  skeletonBar: string
  spriteKey: string
}

export interface CanvasEdgeVisual {
  id: string
  kind: PortKind
  fromId: string
  fromPortId: string
  toId: string
  toPortId: string
  fromX: number
  fromY: number
  toX: number
  toY: number
  midX: number
  midY: number
  tooltipPlacement: 'above' | 'below'
  d: string
  label?: string
  valueTypeName?: string
  colorBucket: ReturnType<typeof dataTypeBucket>
  error: boolean
  errorFocused: boolean
  traceState?: 'taken' | 'error' | 'dimmed'
  active: boolean
  minX: number
  minY: number
  maxX: number
  maxY: number
  segments: readonly EdgeCurveSegment[]
  path2d: Path2D | null
}

export type EdgeCurveSegment =
  | {
      kind: 'cubic'
      x0: number
      y0: number
      cx1: number
      cy1: number
      cx2: number
      cy2: number
      x3: number
      y3: number
    }
  | {
      kind: 'line'
      x0: number
      y0: number
      x1: number
      y1: number
    }

export interface CanvasDraftWireVisual {
  fromX: number
  fromY: number
  toX: number
  toY: number
  d: string
  kind: PortKind
  valueTypeName?: string
  incompatible: boolean
  feedback?: { x: number; y: number; text: string }
}

function appendRoundedRect(
  ctx: CanvasCtx,
  x: number,
  y: number,
  w: number,
  h: number,
  radii: number | [number, number, number, number],
): void {
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radii)
    return
  }
  const [tl, tr, br, bl] =
    typeof radii === 'number' ? [radii, radii, radii, radii] : radii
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

function traceRoundedRect(
  ctx: CanvasCtx,
  x: number,
  y: number,
  w: number,
  h: number,
  radii: number | [number, number, number, number],
): void {
  ctx.beginPath()
  appendRoundedRect(ctx, x, y, w, h, radii)
}

const truncatedTextCache = new Map<string, string>()
const measuredWidthCache = new Map<string, number>()

export function clearTextMeasureCache(): void {
  truncatedTextCache.clear()
  measuredWidthCache.clear()
}

function measureTextWidthCached(ctx: CanvasCtx, text: string): number {
  if (text.length === 0) return 0
  const key = `${ctx.font}\u0000${text}`
  const cached = measuredWidthCache.get(key)
  if (cached !== undefined) return cached
  const w = ctx.measureText(text).width
  if (measuredWidthCache.size > 4096) {
    measuredWidthCache.clear()
  }
  measuredWidthCache.set(key, w)
  return w
}

function truncateCanvasText(
  ctx: CanvasCtx,
  text: string,
  maxWidth: number,
  useCache = true,
): string {
  if (maxWidth <= 4 || text.length === 0) return ''
  const bucketW = Math.floor(maxWidth)
  const key = useCache ? `${ctx.font}\u0000${bucketW}\u0000${text}` : ''
  if (useCache) {
    const cached = truncatedTextCache.get(key)
    if (cached !== undefined) return cached
  }
  const measure = useCache
    ? (s: string) => measureTextWidthCached(ctx, s)
    : (s: string) => ctx.measureText(s).width
  let result: string
  if (measure(text) <= maxWidth) {
    result = text
  } else {
    const ellipsis = '…'
    const ellW = measure(ellipsis)
    if (ellW >= maxWidth) {
      result = ''
    } else {
      let lo = 0
      let hi = text.length
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (measure(text.slice(0, mid)) + ellW <= maxWidth) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      result = lo > 0 ? `${text.slice(0, lo)}${ellipsis}` : ''
    }
  }
  if (useCache) {
    if (truncatedTextCache.size > 4096) {
      truncatedTextCache.clear()
    }
    truncatedTextCache.set(key, result)
  }
  return result
}

function drawCanvasGrid(
  ctx: CanvasCtx,
  viewportX: number,
  viewportY: number,
  zoom: number,
  width: number,
  height: number,
  theme: FlowCanvasTheme,
  clipMinX = 0,
  clipMinY = 0,
  clipMaxX = width,
  clipMaxY = height,
): void {
  const step = Math.max(
    4,
    (zoom < 0.5 ? FLOW_GRID_SIZE * 5 : FLOW_GRID_SIZE) * zoom,
  )
  const ox = ((viewportX % step) + step) % step
  const oy = ((viewportY % step) + step) % step
  const startX = Math.floor((clipMinX - ox) / step) * step + ox
  const startY = Math.floor((clipMinY - oy) / step) * step + oy

  ctx.fillStyle = theme.gridDot
  const dotSize = zoom < 0.5 ? 1.25 : 1.5
  for (let y = startY; y <= clipMaxY; y += step) {
    if (y < clipMinY - dotSize) continue
    for (let x = startX; x <= clipMaxX; x += step) {
      if (x < clipMinX - dotSize) continue
      ctx.fillRect(x, y, dotSize, dotSize)
    }
  }
}

const RADII_DEFAULT: [number, number, number, number] = [10, 10, 10, 10]
const RADII_TRIGGER: [number, number, number, number] = [14, 10, 10, 14]
const RADII_END: [number, number, number, number] = [10, 14, 14, 10]

const RADII_BORDER_DEFAULT: [number, number, number, number] = [9.5, 9.5, 9.5, 9.5]
const RADII_BORDER_TRIGGER: [number, number, number, number] = [13.5, 9.5, 9.5, 13.5]
const RADII_BORDER_END: [number, number, number, number] = [9.5, 13.5, 13.5, 9.5]

const RADII_SHADOW_DEFAULT: [number, number, number, number] = [11, 11, 11, 11]
const RADII_SHADOW_TRIGGER: [number, number, number, number] = [15, 11, 11, 15]
const RADII_SHADOW_END: [number, number, number, number] = [11, 15, 15, 11]

const RADII_FOOTER_DEFAULT: [number, number, number, number] = [0, 0, 10, 0]
const RADII_FOOTER_END: [number, number, number, number] = [0, 0, 14, 0]

function appendLeftAccentStripe(
  ctx: CanvasCtx,
  x: number,
  y: number,
  h: number,
  stripeW: number,
  rTop: number,
  rBot: number,
): void {
  const maxR = Math.min(rTop, h * 0.5)
  const maxB = Math.min(rBot, h * 0.5)
  if (stripeW < maxR) {
    const aTop = Math.acos((maxR - stripeW) / maxR)
    ctx.moveTo(x + stripeW, y + maxR - Math.sin(aTop) * maxR)
    ctx.arc(x + maxR, y + maxR, maxR, Math.PI + aTop, Math.PI, true)
  } else {
    ctx.moveTo(x + stripeW, y)
    ctx.lineTo(x + maxR, y)
    ctx.arc(x + maxR, y + maxR, maxR, Math.PI * 1.5, Math.PI, true)
  }
  ctx.lineTo(x, y + h - maxB)
  if (stripeW < maxB) {
    const aBot = Math.acos((maxB - stripeW) / maxB)
    ctx.arc(x + maxB, y + h - maxB, maxB, Math.PI, Math.PI - aBot, true)
  } else {
    ctx.arc(x + maxB, y + h - maxB, maxB, Math.PI, Math.PI * 0.5, true)
    ctx.lineTo(x + stripeW, y + h)
  }
  ctx.closePath()
}

function drawLeftAccentStripe(
  ctx: CanvasCtx,
  x: number,
  y: number,
  h: number,
  stripeW: number,
  rTop: number,
  rBot: number,
  color: string,
): void {
  ctx.fillStyle = color
  ctx.beginPath()
  appendLeftAccentStripe(ctx, x, y, h, stripeW, rTop, rBot)
  ctx.fill()
}

const RADII_RING3_DEFAULT: [number, number, number, number] = [13, 13, 13, 13]
const RADII_RING3_TRIGGER: [number, number, number, number] = [17, 13, 13, 17]
const RADII_RING3_END: [number, number, number, number] = [13, 17, 17, 13]

const RADII_RING1_DEFAULT: [number, number, number, number] = [11, 11, 11, 11]
const RADII_RING1_TRIGGER: [number, number, number, number] = [15, 11, 11, 15]
const RADII_RING1_END: [number, number, number, number] = [11, 15, 15, 11]

function cardRadii(
  node: CanvasNodeVisual,
): [number, number, number, number] {
  if (node.category === 'trigger') return RADII_TRIGGER
  if (node.anchor === 'end') return RADII_END
  return RADII_DEFAULT
}

function cardBorderRadii(
  node: CanvasNodeVisual,
): [number, number, number, number] {
  if (node.category === 'trigger') return RADII_BORDER_TRIGGER
  if (node.anchor === 'end') return RADII_BORDER_END
  return RADII_BORDER_DEFAULT
}

function cardShadowRadii(
  node: CanvasNodeVisual,
): [number, number, number, number] {
  if (node.category === 'trigger') return RADII_SHADOW_TRIGGER
  if (node.anchor === 'end') return RADII_SHADOW_END
  return RADII_SHADOW_DEFAULT
}

function cardRingRadii(
  node: CanvasNodeVisual,
  pad: 1 | 3,
): [number, number, number, number] {
  if (pad === 1) {
    if (node.category === 'trigger') return RADII_RING1_TRIGGER
    if (node.anchor === 'end') return RADII_RING1_END
    return RADII_RING1_DEFAULT
  }
  if (node.category === 'trigger') return RADII_RING3_TRIGGER
  if (node.anchor === 'end') return RADII_RING3_END
  return RADII_RING3_DEFAULT
}

export function drawNodePorts(
  ctx: CanvasCtx,
  node: CanvasNodeVisual,
  theme: FlowCanvasTheme,
  portStates: Readonly<Record<string, FlowPortVisualState>> | undefined,
  hoveredPortKey: string | null,
  onlyCompatible: boolean,
): void {
  const r = 5.2
  for (let i = 0; i < node.ports.length; i += 1) {
    const port = node.ports[i]
    const key = `${port.side}:${port.id}`
    const st = portStates?.[key]
    if (onlyCompatible && st !== 'compatible' && st !== 'active') continue
    const px = port.side === 'in' ? node.x : node.x + node.width
    const py = node.y + port.offsetY
    const hasError = Boolean(node.errorPorts[key])
    const isHover = hoveredPortKey === `${node.id}:${key}`

    const baseColor =
      port.kind === 'bool'
        ? theme.edgeBool
        : theme.dataColors[dataTypeBucket(port.valueType?.type)].fg

    let stroke = baseColor
    let fill =
      port.kind === 'bool' || port.side === 'out' ? baseColor : theme.portBg
    let halo: string | null = null
    let alpha = 1

    if (st === 'incompatible') {
      alpha = 0.35
    } else if (st === 'active') {
      stroke = theme.accent
      fill = theme.accent
      halo = theme.accentSoft
    } else if (st === 'compatible') {
      stroke = theme.good
      fill = port.side === 'in' && port.kind === 'data' ? theme.goodBg : theme.good
      halo = theme.goodHalo
    } else if (hasError) {
      stroke = theme.bad
      fill = port.side === 'in' && port.kind === 'data' ? theme.badBg : theme.bad
      halo = theme.badHalo
    } else if (isHover) {
      stroke = theme.accent
      fill =
        port.side === 'in' && port.kind === 'data'
          ? theme.accentSoft
          : theme.accent
    }

    if (alpha < 1) {
      ctx.save()
      ctx.globalAlpha = alpha
    }
    if (halo) {
      ctx.beginPath()
      ctx.arc(px, py, r + 4, 0, Math.PI * 2)
      ctx.fillStyle = halo
      ctx.fill()
    }
    ctx.beginPath()
    ctx.arc(px, py, r, 0, Math.PI * 2)
    ctx.fillStyle = fill
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = stroke
    ctx.stroke()
    if (alpha < 1) {
      ctx.restore()
    }
  }
}

export function drawNodeBody(
  ctx: CanvasCtx,
  node: CanvasNodeVisual,
  lod: FlowNodeLod,
  theme: FlowCanvasTheme,
  drawShadow: boolean,
  offsetX = node.x,
  offsetY = node.y,
  fastShadow = false,
  fastDrawPath = false,
  drawSelection = true,
  forceElevated = false,
): void {
  const x = offsetX
  const y = offsetY
  const w = node.width
  const h = node.height
  const radii = cardRadii(node)
  const borderRadii = cardBorderRadii(node)
  const hasErr = node.errorCount > 0 || node.errorRelated || node.collision
  const stripeColor = hasErr || node.errorFocused ? theme.bad : node.accentColor

  if (node.traceActive && !node.traceVisited) {
    ctx.save()
    ctx.globalAlpha = 0.48
  }

  if (lod === 'skeleton') {
    traceRoundedRect(ctx, x, y, w, h, radii)
    ctx.fillStyle = hasErr ? theme.cardBgError : theme.cardBg
    ctx.fill()

    traceRoundedRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, borderRadii)
    ctx.lineWidth = 1.5
    ctx.strokeStyle = hasErr ? theme.bad : theme.borderStrong
    ctx.stroke()

    if (fastDrawPath) {
      drawLeftAccentStripe(ctx, x, y, h, 4, radii[0], radii[3], stripeColor)
    } else {
      ctx.save()
      traceRoundedRect(ctx, x, y, w, h, radii)
      ctx.clip()
      ctx.fillStyle = stripeColor
      ctx.fillRect(x, y, 4, h)
      ctx.restore()
    }

    const barW = Math.max(24, (w - 28) * 0.68)
    traceRoundedRect(ctx, x + 16, y + (h - 12) / 2, barW, 12, 4)
    ctx.fillStyle = hasErr ? theme.badHalo : theme.border
    ctx.fill()

    if (node.traceActive && !node.traceVisited) ctx.restore()
    return
  }

  if (lod === 'compact') {
    traceRoundedRect(ctx, x, y, w, h, radii)
    ctx.fillStyle = hasErr ? theme.cardBgError : theme.cardBg
    ctx.fill()

    traceRoundedRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, borderRadii)
    ctx.lineWidth = 1
    ctx.strokeStyle = hasErr
      ? theme.bad
      : drawSelection && node.selected
        ? theme.accent
        : theme.borderStrong
    ctx.stroke()

    if (fastDrawPath) {
      drawLeftAccentStripe(ctx, x, y, h, 4, radii[0], radii[3], stripeColor)
    } else {
      ctx.save()
      traceRoundedRect(ctx, x, y, w, h, radii)
      ctx.clip()
      ctx.fillStyle = stripeColor
      ctx.fillRect(x, y, 4, h)
      ctx.restore()
    }

    ctx.font = `600 13px ${theme.fontSans}`
    ctx.fillStyle = node.errorCount > 0 ? theme.bad : theme.text
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    const label = truncateCanvasText(ctx, node.title, w - 28, fastDrawPath)
    if (label) {
      ctx.fillText(label, x + 14, y + h / 2)
    }

    if (node.traceActive && !node.traceVisited) ctx.restore()
    return
  }

  const elevated =
    forceElevated ||
    (drawSelection && (node.hovered || node.selected || node.errorFocused))

  if (drawShadow && fastShadow && !elevated) {
    if (fastDrawPath) {
      traceRoundedRect(ctx, x, y + 2, w, h + 1, radii)
      ctx.fillStyle = theme.cardShadowColor
      ctx.fill()
    } else {
      traceRoundedRect(ctx, x - 1, y + 3, w + 2, h + 1, cardShadowRadii(node))
      ctx.fillStyle = theme.cardShadowColor
      ctx.fill()
      traceRoundedRect(ctx, x, y + 1.5, w, h, radii)
      ctx.fillStyle = theme.cardShadowColor
      ctx.fill()
    }
    traceRoundedRect(ctx, x, y, w, h, radii)
    ctx.fillStyle = node.errorFocused
      ? theme.cardBgErrorFocused
      : hasErr
        ? theme.cardBgError
        : theme.cardBg
    ctx.fill()
  } else if (drawShadow) {
    ctx.save()
    ctx.shadowColor = elevated ? theme.cardShadowHoverColor : theme.cardShadowColor
    ctx.shadowBlur = elevated ? theme.cardShadowHoverBlur : theme.cardShadowBlur
    ctx.shadowOffsetX = 0
    ctx.shadowOffsetY = elevated
      ? theme.cardShadowHoverOffsetY
      : theme.cardShadowOffsetY
    traceRoundedRect(ctx, x, y, w, h, radii)
    ctx.fillStyle = node.errorFocused
      ? theme.cardBgErrorFocused
      : hasErr
        ? theme.cardBgError
        : theme.cardBg
    ctx.fill()
    ctx.restore()
  } else {
    traceRoundedRect(ctx, x, y, w, h, radii)
    ctx.fillStyle = node.errorFocused
      ? theme.cardBgErrorFocused
      : hasErr
        ? theme.cardBgError
        : theme.cardBg
    ctx.fill()
  }

  if (node.isMapList) {
    const footerY = y + h - MAP_SUMMARY_HEIGHT
    if (fastDrawPath) {
      traceRoundedRect(
        ctx,
        x + 4,
        footerY,
        w - 4,
        MAP_SUMMARY_HEIGHT,
        node.anchor === 'end' ? RADII_FOOTER_END : RADII_FOOTER_DEFAULT,
      )
      ctx.fillStyle = theme.surface
      ctx.fill()
    } else {
      ctx.save()
      traceRoundedRect(ctx, x, y, w, h, radii)
      ctx.clip()
      ctx.fillStyle = theme.surface
      ctx.fillRect(x + 4, footerY, w - 4, MAP_SUMMARY_HEIGHT)
      ctx.restore()
    }
    ctx.strokeStyle = theme.border
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(x + 4, footerY + 0.5)
    ctx.lineTo(x + w - 1, footerY + 0.5)
    ctx.stroke()
  }

  const showSel = drawSelection && node.selected
  const showFoc = drawSelection && node.focused
  traceRoundedRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, borderRadii)
  ctx.lineWidth = 1
  if (node.category === 'formula') ctx.setLineDash([4, 3])
  ctx.strokeStyle =
    hasErr || node.errorFocused
      ? theme.bad
      : showSel
        ? theme.accent
        : theme.borderStrong
  ctx.stroke()
  if (node.category === 'formula') ctx.setLineDash([])

  if (fastDrawPath) {
    drawLeftAccentStripe(ctx, x, y, h, 4, radii[0], radii[3], stripeColor)
  } else {
    ctx.save()
    traceRoundedRect(ctx, x, y, w, h, radii)
    ctx.clip()
    ctx.fillStyle = stripeColor
    ctx.fillRect(x, y, 4, h)
    ctx.restore()
  }

  if (showSel) {
    traceRoundedRect(ctx, x - 1, y - 1, w + 2, h + 2, cardRingRadii(node, 1))
    ctx.lineWidth = 2
    ctx.strokeStyle = showFoc ? theme.accent : theme.accentSoft
    ctx.stroke()
  } else if (node.errorFocused) {
    traceRoundedRect(ctx, x - 1, y - 1, w + 2, h + 2, cardRingRadii(node, 1))
    ctx.lineWidth = 2
    ctx.strokeStyle = theme.badHalo
    ctx.stroke()
  } else if (showFoc) {
    traceRoundedRect(ctx, x - 3, y - 3, w + 6, h + 6, cardRingRadii(node, 3))
    ctx.lineWidth = 2
    ctx.strokeStyle = theme.accent
    ctx.stroke()
  }

  if (node.variant === 'gate') {
    drawGateHeader(ctx, node, theme, x, y, w, hasErr, fastDrawPath)
    drawGatePortRows(ctx, node, theme, x, y + GATE_HEADER_HEIGHT, w)
  } else if (node.variant === 'value') {
    drawStandardHeader(
      ctx,
      node,
      theme,
      x,
      y,
      w,
      h,
      hasErr,
      false,
      fastDrawPath,
    )
  } else {
    drawStandardHeader(
      ctx,
      node,
      theme,
      x,
      y,
      w,
      NODE_HEADER_HEIGHT,
      hasErr,
      true,
      fastDrawPath,
    )
    drawStandardPortRows(
      ctx,
      node,
      theme,
      x,
      y + NODE_HEADER_HEIGHT,
      w,
      fastDrawPath,
    )
    if (node.isMapList) {
      const footerY = y + h - MAP_SUMMARY_HEIGHT
      ctx.font = `500 10.5px ${theme.fontSans}`
      ctx.fillStyle = theme.muted
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'left'
      const sumText = truncateCanvasText(
        ctx,
        node.mapSummary || 'Each item',
        w - 26,
        fastDrawPath,
      )
      if (sumText) {
        ctx.fillText(sumText, x + 13, footerY + MAP_SUMMARY_HEIGHT / 2)
      }
    }
  }

  if (
    node.traceActive &&
    (node.traceDurationUs !== null || node.traceStatus !== null)
  ) {
    drawTraceBadge(ctx, node, theme, x, y, w)
  }

  if (node.remoteSelectors.length > 0) {
    for (let i = 0; i < node.remoteSelectors.length; i += 1) {
      const sel = node.remoteSelectors[i]
      const pad = 2 + i * 3
      traceRoundedRect(ctx, x - pad, y - pad, w + pad * 2, h + pad * 2, [
        radii[0] + pad,
        radii[1] + pad,
        radii[2] + pad,
        radii[3] + pad,
      ])
      ctx.lineWidth = 2
      ctx.strokeStyle = sel.color
      ctx.stroke()
    }
  }

  if (node.traceActive && !node.traceVisited) ctx.restore()
}

function drawGateHeader(
  ctx: CanvasCtx,
  node: CanvasNodeVisual,
  theme: FlowCanvasTheme,
  x: number,
  y: number,
  w: number,
  hasErr: boolean,
  fastDrawPath: boolean,
): void {
  ctx.strokeStyle = hasErr ? theme.borderError : theme.border
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(x + 4, y + GATE_HEADER_HEIGHT - 0.5)
  ctx.lineTo(x + w - 1, y + GATE_HEADER_HEIGHT - 0.5)
  ctx.stroke()

  ctx.font = `800 10px ${theme.fontMono}`
  const labelW = fastDrawPath
    ? measureTextWidthCached(ctx, node.kindLabel)
    : ctx.measureText(node.kindLabel).width
  const badgeW = Math.ceil(labelW) + 12
  const badgeX = x + 12
  const badgeY = y + (GATE_HEADER_HEIGHT - 18) / 2
  traceRoundedRect(ctx, badgeX, badgeY, badgeW, 18, 4)
  ctx.fillStyle = node.iconBg
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = node.iconBorder
  ctx.stroke()

  ctx.fillStyle = node.accentColor
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillText(node.kindLabel, badgeX + 6, y + GATE_HEADER_HEIGHT / 2 + 0.5)

  ctx.font = `600 12px ${theme.fontSans}`
  ctx.fillStyle =
    node.errorCount > 0 && !node.hasPortErrors ? theme.bad : theme.text
  const titleX = badgeX + badgeW + 6
  const titleMaxW = w - (titleX - x) - 10
  const label = truncateCanvasText(ctx, node.title, titleMaxW, fastDrawPath)
  if (label) {
    ctx.fillText(label, titleX, y + GATE_HEADER_HEIGHT / 2 + 0.5)
  }
}

function drawGatePortRows(
  ctx: CanvasCtx,
  node: CanvasNodeVisual,
  theme: FlowCanvasTheme,
  x: number,
  startY: number,
  w: number,
): void {
  ctx.font = `600 10.5px ${theme.fontSans}`
  ctx.textBaseline = 'middle'
  const midIdx = Math.floor(node.inPorts.length / 2)
  const outPort = node.outPorts[0]
  for (let i = 0; i < node.inPorts.length; i += 1) {
    const p = node.inPorts[i]
    const cy = startY + i * PORT_ROW_HEIGHT + PORT_ROW_HEIGHT / 2
    const isAdd = p.id === 'in:add'
    const hasErr = Boolean(node.errorPorts[`in:${p.id}`])
    ctx.textAlign = 'left'
    ctx.fillStyle = hasErr ? theme.bad : isAdd ? theme.accent : theme.muted
    ctx.fillText(isAdd ? '+ Add' : p.label, x + 14, cy)

    if (i === midIdx && outPort) {
      const outErr = Boolean(node.errorPorts[`out:${outPort.id}`])
      ctx.textAlign = 'right'
      ctx.fillStyle = outErr ? theme.bad : theme.muted
      ctx.fillText(outPort.label, x + w - 12, cy)
    }
  }
}

function drawStandardHeader(
  ctx: CanvasCtx,
  node: CanvasNodeVisual,
  theme: FlowCanvasTheme,
  x: number,
  y: number,
  w: number,
  headerH: number,
  hasErr: boolean,
  drawDivider: boolean,
  fastDrawPath: boolean,
): void {
  if (drawDivider) {
    ctx.strokeStyle = hasErr ? theme.borderError : theme.border
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(x + 4, y + headerH - 0.5)
    ctx.lineTo(x + w - 1, y + headerH - 0.5)
    ctx.stroke()
  }

  const iconBoxSize = node.anchor ? 22 : 26
  const iconX = x + 13
  const iconY = y + (headerH - iconBoxSize) / 2
  traceRoundedRect(ctx, iconX, iconY, iconBoxSize, iconBoxSize, 6)
  ctx.fillStyle = node.iconBg
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = node.iconBorder
  ctx.stroke()

  const iconInner = node.variant === 'value' ? 14 : 15
  drawFlowIcon(
    ctx,
    node.icon,
    iconX + (iconBoxSize - iconInner) / 2,
    iconY + (iconBoxSize - iconInner) / 2,
    iconInner,
    node.accentColor,
  )

  const textX = iconX + iconBoxSize + 8
  const rightReserve = node.isMapList ? 36 : 12
  const maxTextW = Math.max(24, w - (textX - x) - rightReserve)

  const kindY = y + (node.variant === 'value' ? 21 : 17)
  ctx.font = `700 10px ${theme.fontSans}`
  ctx.fillStyle = node.accentColor
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  const upperKind = node.upperKind
  ctx.fillText(upperKind, textX, kindY)

  const kindW = fastDrawPath
    ? measureTextWidthCached(ctx, upperKind)
    : ctx.measureText(upperKind).width
  let cursorX = textX + kindW + 6
  if (node.outputTypeLabel && cursorX + 24 < x + w - rightReserve) {
    ctx.font = `600 10px ${theme.fontMono}`
    const pillMax = x + w - rightReserve - cursorX - 12
    const pillText = truncateCanvasText(
      ctx,
      node.outputTypeLabel,
      pillMax,
      fastDrawPath,
    )
    if (pillText) {
      const ptw = fastDrawPath
        ? measureTextWidthCached(ctx, pillText)
        : ctx.measureText(pillText).width
      const pillW = Math.ceil(ptw) + 12
      traceRoundedRect(ctx, cursorX, kindY - 8, pillW, 16, 8)
      ctx.fillStyle = theme.surface
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = theme.border
      ctx.stroke()
      ctx.fillStyle = theme.muted
      ctx.fillText(pillText, cursorX + 6, kindY + 0.5)
      cursorX += pillW + 4
    }
  }

  if (node.collision && cursorX + 42 < x + w - rightReserve) {
    ctx.font = `600 10px ${theme.fontSans}`
    const badgeW = 48
    traceRoundedRect(ctx, cursorX, kindY - 8, badgeW, 16, 8)
    ctx.fillStyle = theme.warnBg
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = theme.warnBorder
    ctx.stroke()
    ctx.fillStyle = theme.warn
    ctx.fillText('Conflict', cursorX + 6, kindY + 0.5)
  }

  const titleY = y + (node.variant === 'value' ? 43 : 37)
  const titleHasError = node.errorCount > 0 && !node.hasPortErrors
  drawRefTitle(
    ctx,
    node.refSegments,
    textX,
    titleY,
    maxTextW,
    theme,
    titleHasError,
    fastDrawPath,
  )

  if (node.isMapList) {
    const btnX = x + w - 32
    const btnY = y + 8
    traceRoundedRect(ctx, btnX, btnY, 24, 24, 5)
    ctx.fillStyle = node.canOpenMap ? node.iconBg : theme.surface
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = node.canOpenMap ? node.iconBorder : theme.border
    ctx.stroke()
    drawFlowIcon(
      ctx,
      'expand',
      btnX + 5.5,
      btnY + 5.5,
      13,
      node.canOpenMap ? node.accentColor : theme.muted,
    )
  }
}

function drawRefTitle(
  ctx: CanvasCtx,
  segments: readonly RefTextSegment[],
  startX: number,
  cy: number,
  maxWidth: number,
  theme: FlowCanvasTheme,
  hasError: boolean,
  fastDrawPath: boolean,
): void {
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  if (segments.length === 1 && segments[0].kind === 'text') {
    ctx.font = `600 13px ${theme.fontSans}`
    ctx.fillStyle = hasError ? theme.bad : theme.text
    const text = truncateCanvasText(ctx, segments[0].text, maxWidth, fastDrawPath)
    if (text) ctx.fillText(text, startX, cy)
    return
  }

  let curX = startX
  const limitX = startX + maxWidth
  for (let i = 0; i < segments.length && curX < limitX - 6; i += 1) {
    const seg = segments[i]
    const avail = limitX - curX
    if (seg.kind === 'text') {
      ctx.font = `600 13px ${theme.fontSans}`
      ctx.fillStyle = hasError ? theme.bad : theme.text
      const txt = truncateCanvasText(ctx, seg.text, avail, fastDrawPath)
      if (txt) {
        ctx.fillText(txt, curX, cy)
        curX += fastDrawPath
          ? measureTextWidthCached(ctx, txt)
          : ctx.measureText(txt).width
      }
    } else {
      ctx.font = `600 12px ${theme.fontSans}`
      const chipText = truncateCanvasText(
        ctx,
        `#${seg.name}`,
        Math.min(avail - 10, maxWidth * 0.72),
        fastDrawPath,
      )
      if (!chipText) break
      const tw = fastDrawPath
        ? measureTextWidthCached(ctx, chipText)
        : ctx.measureText(chipText).width
      const chipW = Math.min(avail, tw + 10)
      traceRoundedRect(ctx, curX, cy - 9, chipW, 18, 4)
      ctx.fillStyle = theme.accentSoft
      ctx.fill()
      ctx.fillStyle = theme.accent
      ctx.fillText(chipText, curX + 5, cy + 0.5)
      curX += chipW + 2
    }
  }
}

function drawStandardPortRows(
  ctx: CanvasCtx,
  node: CanvasNodeVisual,
  theme: FlowCanvasTheme,
  x: number,
  startY: number,
  w: number,
  fastDrawPath: boolean,
): void {
  const rowCount = Math.max(1, node.inPorts.length, node.outPorts.length)
  ctx.textBaseline = 'middle'
  for (let i = 0; i < rowCount; i += 1) {
    const left = node.inPorts[i]
    const right = node.outPorts[i]
    const cy = startY + i * PORT_ROW_HEIGHT + PORT_ROW_HEIGHT / 2

    if (left) {
      const leftErr = Boolean(node.errorPorts[`in:${left.id}`])
      const isAdd =
        left.id === 'field:__add__' ||
        left.id === 'input:__add__' ||
        left.id === 'pass:__add__'
      const maxLeftW = right ? w * 0.48 : w - 28
      let curX = x + 13

      if (left.editable) {
        const boxW = Math.min(104, maxLeftW)
        traceRoundedRect(ctx, curX, cy - 10, boxW, 20, 4)
        ctx.fillStyle = theme.surface
        ctx.fill()
        ctx.font = `600 10.5px ${theme.fontMono}`
        ctx.textAlign = 'left'
        ctx.fillStyle = leftErr ? theme.bad : theme.text
        const txt = truncateCanvasText(
          ctx,
          left.label || 'field',
          boxW - 10,
          fastDrawPath,
        )
        ctx.fillText(txt, curX + 5, cy + 0.5)
        curX += boxW + 5
      } else {
        ctx.font = `600 11px ${theme.fontSans}`
        ctx.textAlign = 'left'
        ctx.fillStyle = leftErr ? theme.bad : isAdd ? theme.accent : theme.muted
        const label = truncateCanvasText(ctx, left.label, maxLeftW, fastDrawPath)
        ctx.fillText(label, curX, cy)
        curX +=
          (fastDrawPath
            ? measureTextWidthCached(ctx, label)
            : ctx.measureText(label).width) + 5
      }

      const typeLabel = node.portTypeLabels[`in:${left.id}`]
      if (typeLabel && curX < x + 13 + maxLeftW - 16) {
        ctx.font = `500 10px ${theme.fontMono}`
        ctx.fillStyle = leftErr ? theme.bad : theme.muted
        ctx.globalAlpha = 0.78
        const tText = truncateCanvasText(
          ctx,
          typeLabel,
          x + 13 + maxLeftW - curX,
          fastDrawPath,
        )
        if (tText) ctx.fillText(tText, curX, cy + 0.5)
        ctx.globalAlpha = 1
      }
    }

    if (right) {
      const rightErr = Boolean(node.errorPorts[`out:${right.id}`])
      const maxRightW = left ? w * 0.48 : w - 28
      ctx.font = `600 11px ${theme.fontSans}`
      ctx.textAlign = 'right'
      ctx.fillStyle = rightErr ? theme.bad : theme.muted
      const label = truncateCanvasText(ctx, right.label, maxRightW, fastDrawPath)
      ctx.fillText(label, x + w - 12, cy)
      const labelW = fastDrawPath
        ? measureTextWidthCached(ctx, label)
        : ctx.measureText(label).width

      const typeLabel = node.portTypeLabels[`out:${right.id}`]
      if (typeLabel && labelW + 18 < maxRightW) {
        ctx.font = `500 10px ${theme.fontMono}`
        ctx.fillStyle = rightErr ? theme.bad : theme.muted
        ctx.globalAlpha = 0.78
        const tText = truncateCanvasText(
          ctx,
          typeLabel,
          maxRightW - labelW - 6,
          fastDrawPath,
        )
        if (tText) ctx.fillText(tText, x + w - 12 - labelW - 5, cy + 0.5)
        ctx.globalAlpha = 1
      }
    }
  }
}

function drawTraceBadge(
  ctx: CanvasCtx,
  node: CanvasNodeVisual,
  theme: FlowCanvasTheme,
  x: number,
  y: number,
  w: number,
): void {
  const text =
    node.traceDurationUs !== null
      ? formatTraceDuration(node.traceDurationUs)
      : node.traceStatus === 'error'
        ? 'Error'
        : node.traceStatus === 'skipped'
          ? 'Skipped'
          : 'Ran'
  ctx.font = `600 10px ${theme.fontMono}`
  const tw = ctx.measureText(text).width
  const pillW = Math.ceil(tw) + 22
  const pillH = 18
  const px = x + w - pillW - 6
  const py = y - 10
  const isErr = node.traceStatus === 'error'
  const isSkip = node.traceStatus === 'skipped'
  traceRoundedRect(ctx, px, py, pillW, pillH, 9)
  ctx.fillStyle = isErr ? theme.badBg : isSkip ? theme.surface : theme.goodBg
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = isErr ? theme.bad : isSkip ? theme.borderStrong : theme.good
  ctx.stroke()
  drawFlowIcon(
    ctx,
    isErr ? 'alert' : isSkip ? 'clock' : 'timer',
    px + 5,
    py + 4,
    10,
    isErr ? theme.bad : isSkip ? theme.muted : theme.good,
  )
  ctx.fillStyle = isErr ? theme.bad : isSkip ? theme.muted : theme.good
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillText(text, px + 17, py + pillH / 2 + 0.5)
}

function edgeStrokeColor(
  edge: CanvasEdgeVisual,
  theme: FlowCanvasTheme,
  isActive = edge.active,
): string {
  if (edge.traceState === 'error' || edge.error || edge.errorFocused) {
    return theme.bad
  }
  if (edge.traceState === 'taken') return theme.good
  if (edge.kind === 'bool') {
    return isActive ? theme.edgeBoolActive : theme.edgeBool
  }
  return theme.dataColors[edge.colorBucket].fg
}

function edgeTroughColor(
  edge: CanvasEdgeVisual,
  theme: FlowCanvasTheme,
  isActive = edge.active,
): string {
  if (edge.traceState === 'error' || edge.error || edge.errorFocused) {
    return theme.edgeErrorTrough
  }
  if (edge.traceState === 'taken') return theme.edgeGoodTrough
  if (edge.kind === 'bool') {
    return isActive ? theme.edgeBoolActiveTrough : theme.edgeBoolTrough
  }
  const bucket = theme.dataColors[edge.colorBucket]
  return isActive ? bucket.activeTrough : bucket.trough
}

function edgeLineWidth(
  edge: CanvasEdgeVisual,
  isActive = edge.active,
): number {
  if (edge.errorFocused) return 3.6
  if (edge.error) return 2.85
  if (edge.kind === 'bool') return isActive ? 3.4 : 2.75
  return isActive ? 2.25 : 1.65
}

function drawArrowhead(
  ctx: CanvasCtx,
  toX: number,
  toY: number,
  kind: PortKind,
  color: string,
): void {
  ctx.fillStyle = color
  ctx.beginPath()
  if (kind === 'bool') {
    ctx.moveTo(toX - 14.5, toY - 4)
    ctx.lineTo(toX - 5.5, toY)
    ctx.lineTo(toX - 14.5, toY + 4)
  } else {
    ctx.moveTo(toX - 13.5, toY - 3)
    ctx.lineTo(toX - 6, toY)
    ctx.lineTo(toX - 13.5, toY + 3)
  }
  ctx.closePath()
  ctx.fill()
}

export function drawSingleEdge(
  ctx: CanvasCtx,
  edge: CanvasEdgeVisual,
  edgeLod: FlowEdgeLod,
  theme: FlowCanvasTheme,
  usePathCache: boolean,
  dashOffset = 0,
  ignoreActive = false,
): void {
  const isActive = !ignoreActive && edge.active
  const baseColor = edgeStrokeColor(edge, theme, isActive)
  const useSimple =
    edgeLod === 'minimal' &&
    !isActive &&
    !edge.error &&
    !edge.errorFocused &&
    edge.traceState !== 'error' &&
    edge.traceState !== 'taken'

  const alpha =
    edge.traceState === 'dimmed'
      ? 0.28
      : edge.kind === 'data' && !isActive && !edge.error
        ? 0.78
        : 1

  ctx.save()
  if (alpha < 1) ctx.globalAlpha = alpha
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = edgeLineWidth(edge, isActive)

  if (edgeLod === 'full' && !useSimple) {
    const grad = ctx.createLinearGradient(edge.fromX, edge.fromY, edge.toX, edge.toY)
    grad.addColorStop(0, edgeTroughColor(edge, theme, isActive))
    grad.addColorStop(1, baseColor)
    ctx.strokeStyle = grad
  } else {
    ctx.strokeStyle = baseColor
  }

  if (edge.kind === 'data' && edgeLod !== 'minimal') {
    ctx.setLineDash([5, 3.5])
    if (dashOffset !== 0 && edgeLod === 'full') {
      ctx.lineDashOffset = dashOffset
    }
  }

  if (useSimple) {
    ctx.beginPath()
    ctx.moveTo(edge.fromX, edge.fromY)
    ctx.lineTo(edge.toX, edge.toY)
    ctx.stroke()
  } else if (usePathCache && edge.path2d) {
    ctx.stroke(edge.path2d)
  } else {
    ctx.stroke(new Path2D(edge.d))
  }

  if (edgeLod !== 'minimal') {
    ctx.setLineDash([])
    drawArrowhead(ctx, edge.toX, edge.toY, edge.kind, baseColor)
  }
  ctx.restore()
}

export function drawDraftWire(
  ctx: CanvasCtx,
  draft: CanvasDraftWireVisual,
  theme: FlowCanvasTheme,
): void {
  const color = draft.incompatible
    ? theme.bad
    : draft.kind === 'bool'
      ? theme.edgeBoolActive
      : theme.dataColors[dataTypeBucket(draft.valueTypeName)].fg

  ctx.save()
  ctx.strokeStyle = color
  ctx.lineWidth = 2.25
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.setLineDash([5, 4])
  ctx.globalAlpha = 0.92
  if (typeof Path2D !== 'undefined' && draft.d) {
    ctx.stroke(new Path2D(draft.d))
  } else {
    const dx = Math.abs(draft.toX - draft.fromX)
    const cpOffset = Math.max(48, Math.min(180, dx * 0.45))
    ctx.beginPath()
    ctx.moveTo(draft.fromX, draft.fromY)
    ctx.bezierCurveTo(
      draft.fromX + cpOffset,
      draft.fromY,
      draft.toX - cpOffset,
      draft.toY,
      draft.toX,
      draft.toY,
    )
    ctx.stroke()
  }
  ctx.setLineDash([])

  if (draft.feedback) {
    ctx.globalAlpha = 1
    ctx.font = `600 12px ${theme.fontSans}`
    const tw = measureTextWidthCached(ctx, draft.feedback.text)
    const pw = tw + 18
    const ph = 24
    const bx = draft.feedback.x - pw / 2
    const by = draft.feedback.y - ph
    traceRoundedRect(ctx, bx, by, pw, ph, 6)
    ctx.fillStyle = theme.badBg
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = theme.bad
    ctx.stroke()
    ctx.fillStyle = theme.bad
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    ctx.fillText(draft.feedback.text, draft.feedback.x, by + ph / 2)
  }
  ctx.restore()
}

export function buildPortTypeLabels(
  ports: readonly NodePort[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < ports.length; i += 1) {
    const p = ports[i]
    if (p.kind === 'data' && p.valueType && p.valueType.type !== 'any') {
      out[`${p.side}:${p.id}`] = compactTypeLabel(p.valueType)
    }
  }
  return out
}

interface CachedGridPattern {
  themeVersion: number
  stepPx: number
  dotSize: number
  pattern: CanvasPattern
}

let gridPatternCache: CachedGridPattern | null = null
let gridTileCanvas: OffscreenCanvas | HTMLCanvasElement | null = null
let gridTileCtx: CanvasCtx | null = null

export function drawCanvasGridPattern(
  ctx: CanvasCtx,
  viewportX: number,
  viewportY: number,
  zoom: number,
  width: number,
  height: number,
  theme: FlowCanvasTheme,
  clipMinX = 0,
  clipMinY = 0,
  clipMaxX = width,
  clipMaxY = height,
): void {
  const step = Math.max(
    4,
    (zoom < 0.5 ? FLOW_GRID_SIZE * 5 : FLOW_GRID_SIZE) * zoom,
  )
  const stepPx = Math.max(4, Math.round(step))
  const dotSize = zoom < 0.5 ? 1.25 : 1.5

  if (
    !gridPatternCache ||
    gridPatternCache.themeVersion !== theme.version ||
    gridPatternCache.stepPx !== stepPx ||
    gridPatternCache.dotSize !== dotSize
  ) {
    if (!gridTileCanvas) {
      if (typeof OffscreenCanvas !== 'undefined') {
        gridTileCanvas = new OffscreenCanvas(stepPx, stepPx)
      } else if (typeof document !== 'undefined') {
        const c = document.createElement('canvas')
        c.width = stepPx
        c.height = stepPx
        gridTileCanvas = c
      }
      gridTileCtx = (gridTileCanvas?.getContext('2d') as CanvasCtx | null) ?? null
    }
    if (gridTileCanvas && gridTileCtx) {
      if (gridTileCanvas.width !== stepPx || gridTileCanvas.height !== stepPx) {
        gridTileCanvas.width = stepPx
        gridTileCanvas.height = stepPx
      } else {
        gridTileCtx.clearRect(0, 0, stepPx, stepPx)
      }
      gridTileCtx.fillStyle = theme.gridDot
      gridTileCtx.fillRect(0, 0, 1, stepPx)
      gridTileCtx.fillRect(1, 0, stepPx - 1, 1)
      const pat = ctx.createPattern(gridTileCanvas, 'repeat')
      if (pat) {
        gridPatternCache = {
          themeVersion: theme.version,
          stepPx,
          dotSize,
          pattern: pat,
        }
      }
    }
  }

  if (!gridPatternCache) {
    drawCanvasGrid(
      ctx,
      viewportX,
      viewportY,
      zoom,
      width,
      height,
      theme,
      clipMinX,
      clipMinY,
      clipMaxX,
      clipMaxY,
    )
    return
  }

  const ox = ((viewportX % stepPx) + stepPx) % stepPx
  const oy = ((viewportY % stepPx) + stepPx) % stepPx
  ctx.save()
  ctx.translate(ox, oy)
  ctx.fillStyle = gridPatternCache.pattern
  ctx.fillRect(
    clipMinX - ox,
    clipMinY - oy,
    clipMaxX - clipMinX,
    clipMaxY - clipMinY,
  )
  ctx.restore()
}

function traceEdgeSegmentsIntoPath(
  ctx: CanvasCtx,
  edge: CanvasEdgeVisual,
): void {
  const segs = edge.segments
  if (segs.length === 0) {
    ctx.moveTo(edge.fromX, edge.fromY)
    ctx.lineTo(edge.toX, edge.toY)
    return
  }
  const first = segs[0]
  ctx.moveTo(first.x0, first.y0)
  for (let i = 0; i < segs.length; i += 1) {
    const s = segs[i]
    if (s.kind === 'cubic') {
      ctx.bezierCurveTo(s.cx1, s.cy1, s.cx2, s.cy2, s.x3, s.y3)
    } else {
      ctx.lineTo(s.x1, s.y1)
    }
  }
}

interface EdgeBatchBucket {
  color: string
  width: number
  dashed: boolean
  alpha: number
  simple: boolean
  list: CanvasEdgeVisual[]
}

const reusableEdgeBuckets = new Map<string, EdgeBatchBucket>()
const activeEdgeBuckets: EdgeBatchBucket[] = []
const DASH_DATA = [5, 3.5]
const DASH_EMPTY: number[] = []

export function drawBatchedEdges(
  ctx: CanvasCtx,
  edges: readonly CanvasEdgeVisual[],
  edgeIndices: readonly number[],
  edgeLod: FlowEdgeLod,
  theme: FlowCanvasTheme,
  skipPredicate?: (edge: CanvasEdgeVisual) => boolean,
  ignoreActive = false,
  dashOffset = 0,
): void {
  activeEdgeBuckets.length = 0

  for (let i = 0; i < edgeIndices.length; i += 1) {
    const edge = edges[edgeIndices[i]]
    if (skipPredicate?.(edge)) continue
    const isActive = !ignoreActive && edge.active
    const useSimple =
      edgeLod === 'minimal' &&
      !isActive &&
      !edge.error &&
      !edge.errorFocused &&
      edge.traceState !== 'error' &&
      edge.traceState !== 'taken'
    const color = edgeStrokeColor(edge, theme, isActive)
    const width = edgeLineWidth(edge, isActive)
    const dashed = edge.kind === 'data' && edgeLod !== 'minimal'
    const alpha =
      edge.traceState === 'dimmed'
        ? 0.28
        : edge.kind === 'data' && !isActive && !edge.error
          ? 0.78
          : 1
    const key = `${color}|${width}|${dashed ? 1 : 0}|${alpha}|${useSimple ? 1 : 0}`
    let bucket = reusableEdgeBuckets.get(key)
    if (!bucket) {
      bucket = { color, width, dashed, alpha, simple: useSimple, list: [] }
      reusableEdgeBuckets.set(key, bucket)
    }
    if (bucket.list.length === 0) {
      activeEdgeBuckets.push(bucket)
    }
    bucket.list.push(edge)
  }

  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  for (let b = 0; b < activeEdgeBuckets.length; b += 1) {
    const bucket = activeEdgeBuckets[b]
    ctx.globalAlpha = bucket.alpha
    ctx.strokeStyle = bucket.color
    ctx.lineWidth = bucket.width
    ctx.setLineDash(bucket.dashed ? DASH_DATA : DASH_EMPTY)
    ctx.lineDashOffset = bucket.dashed && edgeLod === 'full' ? dashOffset : 0

    ctx.beginPath()
    const list = bucket.list
    if (bucket.simple) {
      for (let i = 0; i < list.length; i += 1) {
        const e = list[i]
        ctx.moveTo(e.fromX, e.fromY)
        ctx.lineTo(e.toX, e.toY)
      }
    } else {
      for (let i = 0; i < list.length; i += 1) {
        traceEdgeSegmentsIntoPath(ctx, list[i])
      }
    }
    ctx.stroke()

    if (edgeLod !== 'minimal') {
      ctx.setLineDash(DASH_EMPTY)
      ctx.fillStyle = bucket.color
      ctx.beginPath()
      for (let i = 0; i < list.length; i += 1) {
        const e = list[i]
        if (e.kind === 'bool') {
          ctx.moveTo(e.toX - 14.5, e.toY - 4)
          ctx.lineTo(e.toX - 5.5, e.toY)
          ctx.lineTo(e.toX - 14.5, e.toY + 4)
        } else {
          ctx.moveTo(e.toX - 13.5, e.toY - 3)
          ctx.lineTo(e.toX - 6, e.toY)
          ctx.lineTo(e.toX - 13.5, e.toY + 3)
        }
        ctx.closePath()
      }
      ctx.fill()
    }
    list.length = 0
  }
  activeEdgeBuckets.length = 0
  ctx.setLineDash(DASH_EMPTY)
  ctx.globalAlpha = 1
}

interface ColorNodeBucket {
  color: string
  list: CanvasNodeVisual[]
}

function createReusableColorPool() {
  const byColor = new Map<string, ColorNodeBucket>()
  const active: ColorNodeBucket[] = []
  return {
    push(color: string, node: CanvasNodeVisual) {
      let bucket = byColor.get(color)
      if (!bucket) {
        bucket = { color, list: [] }
        byColor.set(color, bucket)
      }
      if (bucket.list.length === 0) active.push(bucket)
      bucket.list.push(node)
    },
    active,
    reset() {
      for (let i = 0; i < active.length; i += 1) {
        active[i].list.length = 0
      }
      active.length = 0
    },
  }
}

const poolBg = createReusableColorPool()
const poolAccent = createReusableColorPool()
const poolBar = createReusableColorPool()
const poolBorder = createReusableColorPool()

export function drawBatchedSkeletonNodes(
  ctx: CanvasCtx,
  nodes: readonly CanvasNodeVisual[],
  nodeIndices: readonly number[],
  theme: FlowCanvasTheme,
): void {
  for (let i = 0; i < nodeIndices.length; i += 1) {
    const node = nodes[nodeIndices[i]]
    const hasErr = node.errorCount > 0 || node.errorRelated || node.collision
    poolBg.push(hasErr ? theme.cardBgError : theme.cardBg, node)
    poolAccent.push(hasErr ? theme.bad : node.accentColor, node)
    poolBar.push(hasErr ? theme.badHalo : theme.border, node)
    poolBorder.push(hasErr ? theme.bad : theme.borderStrong, node)
  }

  for (let b = 0; b < poolBg.active.length; b += 1) {
    const { color, list } = poolBg.active[b]
    ctx.fillStyle = color
    ctx.beginPath()
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]
      appendRoundedRect(ctx, n.x, n.y, n.width, n.height, cardRadii(n))
    }
    ctx.fill()
  }
  ctx.lineWidth = 1.5
  for (let b = 0; b < poolBorder.active.length; b += 1) {
    const { color, list } = poolBorder.active[b]
    ctx.strokeStyle = color
    ctx.beginPath()
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]
      appendRoundedRect(
        ctx,
        n.x + 0.5,
        n.y + 0.5,
        n.width - 1,
        n.height - 1,
        cardBorderRadii(n),
      )
    }
    ctx.stroke()
  }
  for (let b = 0; b < poolAccent.active.length; b += 1) {
    const { color, list } = poolAccent.active[b]
    ctx.fillStyle = color
    ctx.beginPath()
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]
      const r = cardRadii(n)
      appendLeftAccentStripe(ctx, n.x, n.y, n.height, 4, r[0], r[3])
    }
    ctx.fill()
  }
  for (let b = 0; b < poolBar.active.length; b += 1) {
    const { color, list } = poolBar.active[b]
    ctx.fillStyle = color
    ctx.beginPath()
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]
      const barW = Math.max(24, (n.width - 28) * 0.68)
      appendRoundedRect(ctx, n.x + 16, n.y + (n.height - 12) / 2, barW, 12, 4)
    }
    ctx.fill()
  }

  poolBg.reset()
  poolAccent.reset()
  poolBar.reset()
  poolBorder.reset()
}

export function drawBatchedCompactNodes(
  ctx: CanvasCtx,
  nodes: readonly CanvasNodeVisual[],
  nodeIndices: readonly number[],
  theme: FlowCanvasTheme,
  fastDrawPath = true,
): void {
  for (let i = 0; i < nodeIndices.length; i += 1) {
    const node = nodes[nodeIndices[i]]
    const hasErr = node.errorCount > 0 || node.errorRelated || node.collision
    poolBg.push(hasErr ? theme.cardBgError : theme.cardBg, node)
    poolAccent.push(hasErr ? theme.bad : node.accentColor, node)
    poolBorder.push(hasErr ? theme.bad : theme.borderStrong, node)
  }

  for (let b = 0; b < poolBg.active.length; b += 1) {
    const { color, list } = poolBg.active[b]
    ctx.fillStyle = color
    ctx.beginPath()
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]
      appendRoundedRect(ctx, n.x, n.y, n.width, n.height, cardRadii(n))
    }
    ctx.fill()
  }
  ctx.lineWidth = 1
  for (let b = 0; b < poolBorder.active.length; b += 1) {
    const { color, list } = poolBorder.active[b]
    ctx.strokeStyle = color
    ctx.beginPath()
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]
      appendRoundedRect(
        ctx,
        n.x + 0.5,
        n.y + 0.5,
        n.width - 1,
        n.height - 1,
        cardBorderRadii(n),
      )
    }
    ctx.stroke()
  }
  for (let b = 0; b < poolAccent.active.length; b += 1) {
    const { color, list } = poolAccent.active[b]
    ctx.fillStyle = color
    ctx.beginPath()
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]
      const r = cardRadii(n)
      appendLeftAccentStripe(ctx, n.x, n.y, n.height, 4, r[0], r[3])
    }
    ctx.fill()
  }

  poolBg.reset()
  poolAccent.reset()
  poolBorder.reset()

  ctx.font = `600 13px ${theme.fontSans}`
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillStyle = theme.text
  let anyErrorText = false
  for (let i = 0; i < nodeIndices.length; i += 1) {
    const n = nodes[nodeIndices[i]]
    if (n.errorCount > 0) {
      anyErrorText = true
      continue
    }
    const label = truncateCanvasText(ctx, n.title, n.width - 28, fastDrawPath)
    if (label) ctx.fillText(label, n.x + 14, n.y + n.height / 2)
  }
  if (anyErrorText) {
    ctx.fillStyle = theme.bad
    for (let i = 0; i < nodeIndices.length; i += 1) {
      const n = nodes[nodeIndices[i]]
      if (n.errorCount === 0) continue
      const label = truncateCanvasText(ctx, n.title, n.width - 28, fastDrawPath)
      if (label) ctx.fillText(label, n.x + 14, n.y + n.height / 2)
    }
  }
}

export function computeNodeAccentColorsForVisual(
  theme: FlowCanvasTheme,
  category: FlowCardCategory,
  valueTypeName?: string | null,
) {
  return nodeAccentColors(theme, category, valueTypeName)
}
