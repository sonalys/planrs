import type { Point, Rect } from '@/lib/models/canvas/canvas'
import type { DslType, PluginCatalog } from './automations'
import type { ExpressionValues } from './expressionValues'
import {
  dateOpSpec,
  dslTypeOfExpressionValue,
  EMPTY_FLOW_EDGES,
  edgeSourceSlot,
  effectiveActionTarget,
  effectivePortSlot,
  type FlowGraph,
  type FlowNode,
  fieldTypeOnListOrRecord,
  flowTypeLabel,
  getFlowEdgeIndex,
  incomingDataEdge,
  incomingDataEdges,
  isAppendableReferenceNode,
  isLoopContainerNode,
  isSettableReferenceNode,
  isUnwiredReadValueTriggerSource,
  loopContainerItemName,
  loopItemFieldOutputs,
  mapInputFieldOutputs,
  MAX_UI_COORD,
  MIN_UI_COORD,
  mathOpSpec,
  type NodePort,
  type NodePosition,
  operatorSpec,
  resolveBlockTriggerPayload,
  resolveLoopItemType,
  resolveMapInputType,
  resolveMapListOutputType,
  resolvePluginTriggerPayload,
  resolvePortExpectedType,
  resolvePortOutputType,
  resolveSlotValueType,
  resolveTransformOutputType,
  targetExpectedType,
  transformFieldOutputs,
  valueSourceFieldKeys,
} from './flowCatalog'

export const FLOW_GRID_SIZE = 20

export const NODE_WIDTH = 264
export const NODE_HEIGHT = 96
export const VALUE_NODE_WIDTH = 216
export const VALUE_NODE_HEIGHT = 68
export const GATE_NODE_WIDTH = 176
export const GATE_NODE_HEIGHT = 76
export const NODE_HEADER_HEIGHT = 56
export const GATE_HEADER_HEIGHT = 34
export const PORT_ROW_HEIGHT = 28
export const NODE_PAD_BOTTOM = 12
export const NODE_PORT_Y = NODE_HEADER_HEIGHT + PORT_ROW_HEIGHT / 2

export const LOOP_ANCHOR_WIDTH = 220
export const MAP_SUMMARY_HEIGHT = 28

export function r(n: number): number {
  const rounded = Math.round(n * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

function clampCoord(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(MIN_UI_COORD, Math.min(MAX_UI_COORD, n))
}

export function snapToFlowGrid(pos: NodePosition): NodePosition {
  const snap = (v: number): number => {
    const s = Math.round(clampCoord(v) / FLOW_GRID_SIZE) * FLOW_GRID_SIZE
    return Object.is(s, -0) ? 0 : s
  }
  return { x: snap(pos.x), y: snap(pos.y) }
}

export function snapUpGrid(v: number): number {
  const s = Math.ceil(v / FLOW_GRID_SIZE) * FLOW_GRID_SIZE
  return Object.is(s, -0) ? 0 : s
}

function portRowCenter(rowIndex: number): number {
  return r(
    NODE_HEADER_HEIGHT + rowIndex * PORT_ROW_HEIGHT + PORT_ROW_HEIGHT / 2,
  )
}

function gateRowCenter(rowIndex: number): number {
  return r(
    GATE_HEADER_HEIGHT + rowIndex * PORT_ROW_HEIGHT + PORT_ROW_HEIGHT / 2,
  )
}

function pointOnCubic(
  p0: Point,
  p1: Point,
  p2: Point,
  p3: Point,
  t: number,
): Point {
  const u = 1 - t
  const uu = u * u
  const tt = t * t
  const uuu = uu * u
  const ttt = tt * t
  return {
    x: r(uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x),
    y: r(uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y),
  }
}

function actionBoxAt(pt: Point): Rect {
  return {
    x: pt.x - 18,
    y: pt.y - 15,
    width: 54,
    height: 30,
  }
}

function minClearanceFromRects(pt: Point, rects: readonly Rect[]): number {
  let best = Number.POSITIVE_INFINITY
  for (const rect of rects) {
    const dx = Math.max(rect.x - pt.x, 0, pt.x - (rect.x + rect.width))
    const dy = Math.max(rect.y - pt.y, 0, pt.y - (rect.y + rect.height))
    if (dx === 0 && dy === 0) {
      const depth = Math.min(
        pt.x - rect.x,
        rect.x + rect.width - pt.x,
        pt.y - rect.y,
        rect.y + rect.height - pt.y,
      )
      best = Math.min(best, -depth)
    } else {
      best = Math.min(best, Math.hypot(dx, dy))
    }
  }
  return best
}

export interface EdgeDetourChannel {
  minX: number
  maxX: number
  y: number
}

const OBSTACLE_HIT_PAD = 6
const DETOUR_CLEARANCE = 32
const DETOUR_SIDE_PAD = 14
const DETOUR_LANE_GAP = 24

function pointInExpandedRect(pt: Point, rect: Rect, pad: number): boolean {
  return (
    pt.x >= rect.x - pad &&
    pt.x <= rect.x + rect.width + pad &&
    pt.y >= rect.y - pad &&
    pt.y <= rect.y + rect.height + pad
  )
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  )
}

function collectHitRects(
  points: readonly Point[],
  rects: readonly Rect[],
  pad: number,
): Rect[] {
  if (rects.length === 0) return []
  const hits: Rect[] = []
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i]
    const rx1 = rect.x - pad
    const rx2 = rect.x + rect.width + pad
    const ry1 = rect.y - pad
    const ry2 = rect.y + rect.height + pad
    for (let j = 0; j < points.length; j += 1) {
      const pt = points[j]
      if (pt.x >= rx1 && pt.x <= rx2 && pt.y >= ry1 && pt.y <= ry2) {
        hits.push(rect)
        break
      }
    }
  }
  return hits
}

function filterRectsByAabb(
  rects: readonly Rect[],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  pad: number,
): Rect[] {
  const out: Rect[] = []
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i]
    if (
      rect.x + rect.width + pad >= minX &&
      rect.x - pad <= maxX &&
      rect.y + rect.height + pad >= minY &&
      rect.y - pad <= maxY
    ) {
      out.push(rect)
    }
  }
  return out
}

function sampleCubicPoints(
  p0: Point,
  p1: Point,
  p2: Point,
  p3: Point,
  steps: number,
): Point[] {
  const pts: Point[] = []
  for (let i = 1; i < steps; i += 1) {
    pts.push(pointOnCubic(p0, p1, p2, p3, i / steps))
  }
  return pts
}

function sampleSegmentPoints(a: Point, b: Point, steps: number): Point[] {
  const pts: Point[] = []
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    pts.push({ x: r(a.x + (b.x - a.x) * t), y: r(a.y + (b.y - a.y) * t) })
  }
  return pts
}

function computeTooltipPlacement(
  mid: Point,
  obstacles: readonly Rect[],
  preferred: 'above' | 'below' = 'above',
): 'above' | 'below' {
  if (obstacles.length === 0) return preferred
  const halfW = 84
  const aboveBox: Rect = {
    x: mid.x - halfW,
    y: mid.y - 46,
    width: halfW * 2,
    height: 26,
  }
  const belowBox: Rect = {
    x: mid.x - halfW,
    y: mid.y + 20,
    width: halfW * 2,
    height: 26,
  }
  let aboveHits = 0
  let belowHits = 0
  for (let i = 0; i < obstacles.length; i += 1) {
    const o = obstacles[i]
    if (rectsIntersect(aboveBox, o)) aboveHits += 1
    if (rectsIntersect(belowBox, o)) belowHits += 1
  }
  if (preferred === 'below') {
    return belowHits <= aboveHits ? 'below' : 'above'
  }
  return aboveHits > 0 && belowHits < aboveHits ? 'below' : 'above'
}

interface DetourCandidate {
  d: string
  mid: Point
  enterX: number
  exitX: number
  detourY: number
  hits: number
  cost: number
  dir: 'above' | 'below'
}

function buildForwardDetourCandidate(
  from: Point,
  to: Point,
  entryX: number,
  initialHits: readonly Rect[],
  obstacles: readonly Rect[],
  dir: 'above' | 'below',
  usedChannels?: readonly EdgeDetourChannel[],
): DetourCandidate {
  let obsLeft = Number.POSITIVE_INFINITY
  let obsRight = Number.NEGATIVE_INFINITY
  let obsTop = Number.POSITIVE_INFINITY
  let obsBottom = Number.NEGATIVE_INFINITY
  for (const rect of initialHits) {
    if (rect.x < obsLeft) obsLeft = rect.x
    if (rect.x + rect.width > obsRight) obsRight = rect.x + rect.width
    if (rect.y < obsTop) obsTop = rect.y
    if (rect.y + rect.height > obsBottom) obsBottom = rect.y + rect.height
  }

  let detourY =
    dir === 'below' ? obsBottom + DETOUR_CLEARANCE : obsTop - DETOUR_CLEARANCE
  let enterX = from.x + 16
  let exitX = entryX - 16
  let d = ''
  let mid: Point = { x: r((from.x + entryX) / 2), y: r(detourY) }
  let hits = 0

  for (let round = 0; round < 4; round += 1) {
    enterX = r(
      Math.max(from.x + 16, Math.min(entryX - 16, obsLeft - DETOUR_SIDE_PAD)),
    )
    exitX = r(
      Math.min(entryX - 16, Math.max(enterX, obsRight + DETOUR_SIDE_PAD)),
    )

    if (usedChannels && usedChannels.length > 0) {
      let nudges = 0
      while (
        nudges < 8 &&
        usedChannels.some(
          (ch) =>
            ch.minX <= exitX &&
            ch.maxX >= enterX &&
            Math.abs(ch.y - detourY) < DETOUR_LANE_GAP - 2,
        )
      ) {
        detourY += dir === 'below' ? DETOUR_LANE_GAP : -DETOUR_LANE_GAP
        nudges += 1
      }
    }

    const y = r(detourY)
    const dx1 = Math.max(1, enterX - from.x)
    const dx2 = Math.max(1, entryX - exitX)
    const c1 = Math.min(dx1 * 0.55, 120)
    const c2 = Math.min(dx2 * 0.55, 120)

    const p1: Point = { x: r(from.x + c1), y: r(from.y) }
    const p2: Point = { x: r(enterX - c1), y }
    const enterPt: Point = { x: enterX, y }
    const exitPt: Point = { x: exitX, y }
    const q1: Point = { x: r(exitX + c2), y }
    const q2: Point = { x: r(entryX - c2), y: r(to.y) }
    const entryPt: Point = { x: r(entryX), y: r(to.y) }

    const midSeg = exitX > enterX ? ` L ${exitPt.x} ${exitPt.y}` : ''
    d = `M ${r(from.x)} ${r(from.y)} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${enterPt.x} ${enterPt.y}${midSeg} C ${q1.x} ${q1.y}, ${q2.x} ${q2.y}, ${entryPt.x} ${entryPt.y} L ${r(to.x)} ${r(to.y)}`
    mid = { x: r((enterX + exitX) / 2), y }

    const roundMinX = Math.min(from.x, enterX, exitX, entryX)
    const roundMaxX = Math.max(from.x, enterX, exitX, entryX)
    const roundMinY = Math.min(from.y, to.y, y)
    const roundMaxY = Math.max(from.y, to.y, y)
    const roundCandidates = filterRectsByAabb(
      obstacles,
      roundMinX,
      roundMinY,
      roundMaxX,
      roundMaxY,
      OBSTACLE_HIT_PAD,
    )
    if (roundCandidates.length === 0) {
      hits = 0
      break
    }
    const sampled = [
      ...sampleCubicPoints(from, p1, p2, enterPt, 18),
      ...(exitX > enterX
        ? sampleSegmentPoints(enterPt, exitPt, 18)
        : [enterPt]),
      ...sampleCubicPoints(exitPt, q1, q2, entryPt, 18),
    ]
    const roundHits = collectHitRects(
      sampled,
      roundCandidates,
      OBSTACLE_HIT_PAD,
    )
    hits = roundHits.length
    if (hits === 0) break

    for (const rect of roundHits) {
      if (rect.x < obsLeft) obsLeft = rect.x
      if (rect.x + rect.width > obsRight) obsRight = rect.x + rect.width
      if (dir === 'below') {
        detourY = Math.max(detourY, rect.y + rect.height + DETOUR_CLEARANCE)
      } else {
        detourY = Math.min(detourY, rect.y - DETOUR_CLEARANCE)
      }
    }
  }

  const topEdgePenalty = dir === 'above' && detourY < 20 ? 80 : 0
  const cost =
    Math.abs(detourY - from.y) + Math.abs(detourY - to.y) + topEdgePenalty

  return { d, mid, enterX, exitX, detourY: r(detourY), hits, cost, dir }
}

export function cubicBezierPath(
  from: Point,
  to: Point,
  obstacles?: readonly Rect[],
  usedChannels?: EdgeDetourChannel[],
  excludeRects?: readonly [Rect, Rect],
): { d: string; mid: Point; tooltipPlacement: 'above' | 'below' } {
  const leadIn = 18
  const entryX = to.x - leadIn
  const dx = entryX - from.x
  const dy = to.y - from.y
  const curve = Math.max(
    36,
    Math.min(180, Math.abs(dx) * 0.48 + Math.min(72, Math.abs(dy) * 0.16) + 20),
  )
  const p1: Point = { x: from.x + curve, y: from.y }
  const p2: Point = { x: entryX - curve, y: to.y }
  const p3: Point = { x: entryX, y: to.y }
  const defaultD = `M ${r(from.x)} ${r(from.y)} C ${r(p1.x)} ${r(p1.y)}, ${r(p2.x)} ${r(p2.y)}, ${r(p3.x)} ${r(p3.y)} L ${r(to.x)} ${r(to.y)}`
  let mid = pointOnCubic(from, p1, p2, p3, 0.5)

  const ex0 = excludeRects?.[0]
  const ex1 = excludeRects?.[1]
  const relevantObstacles: Rect[] = []
  if (obstacles && obstacles.length > 0) {
    for (let i = 0; i < obstacles.length; i += 1) {
      const rect = obstacles[i]
      if (rect === ex0 || rect === ex1) continue
      if (
        !pointInExpandedRect(from, rect, 1) &&
        !pointInExpandedRect(to, rect, 1)
      ) {
        relevantObstacles.push(rect)
      }
    }
  }

  if (relevantObstacles.length > 0) {
    const curveMinX = Math.min(from.x, p1.x, p2.x, p3.x)
    const curveMaxX = Math.max(from.x, p1.x, p2.x, p3.x)
    const curveMinY = Math.min(from.y, to.y)
    const curveMaxY = Math.max(from.y, to.y)
    const defaultCandidates = filterRectsByAabb(
      relevantObstacles,
      curveMinX,
      curveMinY,
      curveMaxX,
      curveMaxY,
      OBSTACLE_HIT_PAD,
    )
    const defaultHits =
      defaultCandidates.length > 0
        ? collectHitRects(
            sampleCubicPoints(from, p1, p2, p3, 48),
            defaultCandidates,
            OBSTACLE_HIT_PAD,
          )
        : []

    if (defaultHits.length > 0 && entryX > from.x + 32) {
      const below = buildForwardDetourCandidate(
        from,
        to,
        entryX,
        defaultHits,
        relevantObstacles,
        'below',
        usedChannels,
      )
      const above = buildForwardDetourCandidate(
        from,
        to,
        entryX,
        defaultHits,
        relevantObstacles,
        'above',
        usedChannels,
      )
      const winner =
        below.hits !== above.hits
          ? below.hits < above.hits
            ? below
            : above
          : below.cost <= above.cost
            ? below
            : above

      if (usedChannels) {
        usedChannels.push({
          minX: winner.enterX,
          maxX: winner.exitX,
          y: winner.detourY,
        })
      }
      return {
        d: winner.d,
        mid: winner.mid,
        tooltipPlacement: computeTooltipPlacement(
          winner.mid,
          relevantObstacles,
          winner.dir,
        ),
      }
    }
    const nearPad = 40
    const nearRelevant = filterRectsByAabb(
      relevantObstacles,
      curveMinX,
      curveMinY,
      curveMaxX,
      curveMaxY,
      nearPad,
    )
    const nearBlocking: Rect[] = []
    if (obstacles && obstacles.length > 0) {
      for (let i = 0; i < obstacles.length; i += 1) {
        const rect = obstacles[i]
        if (rect === ex0 || rect === ex1) continue
        if (
          rect.x + rect.width + nearPad >= curveMinX &&
          rect.x - nearPad <= curveMaxX &&
          rect.y + rect.height + nearPad >= curveMinY &&
          rect.y - nearPad <= curveMaxY
        ) {
          nearBlocking.push(rect)
        }
      }
    }
    if (nearBlocking.length > 0 || nearRelevant.length > 0) {
      const midBox = actionBoxAt(mid)
      let midBoxHits = 0
      for (let i = 0; i < nearBlocking.length; i += 1) {
        if (rectsIntersect(midBox, nearBlocking[i])) midBoxHits += 1
      }
      const centerClearance =
        nearRelevant.length > 0
          ? minClearanceFromRects(mid, nearRelevant)
          : Number.POSITIVE_INFINITY
      if (midBoxHits > 0 || centerClearance < 14) {
        let bestPoint = mid
        let bestHits = midBoxHits
        let bestScore = Math.min(centerClearance, 36)
        for (let step = 4; step <= 46; step += 1) {
          const t = step / 50
          const pt = pointOnCubic(from, p1, p2, p3, t)
          const box = actionBoxAt(pt)
          let boxHits = 0
          for (let i = 0; i < nearBlocking.length; i += 1) {
            if (rectsIntersect(box, nearBlocking[i])) boxHits += 1
          }
          const clearance =
            nearRelevant.length > 0
              ? minClearanceFromRects(pt, nearRelevant)
              : Number.POSITIVE_INFINITY
          const score = Math.min(clearance, 36) - Math.abs(t - 0.5) * 14
          if (
            boxHits < bestHits ||
            (boxHits === bestHits && score > bestScore)
          ) {
            bestHits = boxHits
            bestScore = score
            bestPoint = pt
          }
        }
        mid = bestPoint
      }
    }
  }

  return {
    d: defaultD,
    mid,
    tooltipPlacement: computeTooltipPlacement(mid, relevantObstacles, 'above'),
  }
}

export function computeNodePorts(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): NodePort[] {
  const showConditionGate = !node.parentLoopId && graph.mode !== 'formula'

  switch (node.kind) {
    case 'formula_source':
      return [
        {
          id: 'out',
          side: 'out',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]

    case 'trigger': {
      const leftPorts: NodePort[] = []
      const rightPorts: NodePort[] = [
        {
          id: 'out',
          side: 'out',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
      if (
        node.events.length === 1 &&
        node.events[0].kind === 'plugin_trigger'
      ) {
        const ev = node.events[0]
        const info = resolvePluginTriggerPayload(node, catalog)
        const trigEdgeIndex = getFlowEdgeIndex(graph.edges)
        let maxWiredArg = -1
        for (const e of trigEdgeIndex.inDataByNode.get(node.id) ??
          EMPTY_FLOW_EDGES) {
          const m = /^arg:(\d+)$/.exec(e.toPortId)
          if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
        }
        const params = info?.trigger.params ?? []
        const argCount = info
          ? params.length
          : Math.max(ev.args?.length ?? 0, maxWiredArg + 1)
        for (let i = 0; i < argCount; i += 1) {
          const param = params[i]
          leftPorts.push({
            id: `arg:${i}`,
            side: 'in',
            kind: 'data',
            label: param?.name ?? `Arg ${i + 1}`,
            valueType: param?.type ?? null,
            offsetY: portRowCenter(leftPorts.length),
          })
        }
        const payloadType = info?.trigger.payload ?? { type: 'any' as const }
        if (payloadType.type !== 'nothing') {
          rightPorts.push({
            id: 'payload',
            side: 'out',
            kind: 'data',
            label: 'trigger',
            valueType: payloadType,
            offsetY: portRowCenter(rightPorts.length),
          })
        }
        const seenLegacyFields = new Set<string>(rightPorts.map((p) => p.id))
        for (const e of trigEdgeIndex.outDataByNode.get(node.id) ??
          EMPTY_FLOW_EDGES) {
          if (
            !e.fromPortId.startsWith('field_out:') ||
            seenLegacyFields.has(e.fromPortId)
          ) {
            continue
          }
          seenLegacyFields.add(e.fromPortId)
          rightPorts.push({
            id: e.fromPortId,
            side: 'out',
            kind: 'data',
            label: e.fromPortId.slice('field_out:'.length),
            valueType: resolvePortOutputType(
              node,
              e.fromPortId,
              graph,
              values,
              catalog,
            ) ?? {
              type: 'any',
            },
            offsetY: portRowCenter(rightPorts.length),
          })
        }
      } else {
        const blockPayload = resolveBlockTriggerPayload(node)
        if (blockPayload) {
          rightPorts.push({
            id: 'payload',
            side: 'out',
            kind: 'data',
            label: 'trigger',
            valueType: blockPayload.schema.payload,
            offsetY: portRowCenter(rightPorts.length),
          })
        }
      }
      return [...leftPorts, ...rightPorts]
    }

    case 'value_source': {
      const ty = resolvePortOutputType(node, 'out', graph, values, catalog)
      if (node.value?.kind === 'record') {
        const keys = valueSourceFieldKeys(graph, node)
        const leftPorts: NodePort[] = keys.map((key, idx) => {
          let fieldType: DslType | null =
            node.recordType?.type === 'record'
              ? (node.recordType.fields[key] ?? null)
              : null
          if (!fieldType && node.value?.kind === 'record') {
            const slot = effectivePortSlot(
              graph,
              node.id,
              `field:${key}`,
              node.value.fields[key],
            )
            if (slot.kind !== 'empty') {
              const resolved = resolveSlotValueType(
                slot,
                graph,
                values ?? { variables: [], values: [], columns: [] },
                catalog,
              )
              if (resolved.type !== 'any') fieldType = resolved
            }
          }
          return {
            id: `field:${key}`,
            side: 'in',
            kind: 'data',
            label: key,
            valueType: fieldType,
            offsetY: portRowCenter(idx),
          }
        })
        return [
          ...leftPorts,
          {
            id: 'out',
            side: 'out',
            kind: 'data',
            label: 'Value',
            valueType: ty,
            offsetY: portRowCenter(0),
          },
        ]
      }
      if (node.value?.kind === 'template') {
        const inputs = node.value.inputs ?? []
        const leftPorts: NodePort[] = [
          {
            id: 'input:__add__',
            side: 'in',
            kind: 'data',
            label: '+ Drop input',
            valueType: null,
            offsetY: portRowCenter(0),
          },
        ]
        inputs.forEach((inp) => {
          const portId = `input:${inp.id}`
          const wiredEdge = incomingDataEdge(graph, node.id, portId)
          let portType: DslType | null = null
          if (wiredEdge && values) {
            const slot = edgeSourceSlot(graph, wiredEdge)
            if (slot) {
              const resolved = resolveSlotValueType(
                slot,
                graph,
                values,
                catalog,
              )
              if (resolved.type !== 'any') portType = resolved
            }
          }
          leftPorts.push({
            id: portId,
            side: 'in',
            kind: 'data',
            label: inp.key,
            valueType: portType,
            offsetY: portRowCenter(leftPorts.length),
            editable: true,
          })
        })
        return [
          ...leftPorts,
          {
            id: 'out',
            side: 'out',
            kind: 'data',
            label: 'Text',
            valueType: { type: 'string' },
            offsetY: portRowCenter(0),
          },
        ]
      }
      const settableRef = isSettableReferenceNode(node, values)
      const appendableRef = isAppendableReferenceNode(
        node,
        graph.mode,
        values,
        graph,
      )
      if (settableRef || appendableRef) {
        const leftPorts: NodePort[] = [
          {
            id: 'gate',
            side: 'in',
            kind: 'bool',
            label: 'When',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(0),
          },
        ]
        if (settableRef) {
          const setExpected = resolvePortExpectedType(
            node,
            'set',
            graph,
            values,
            catalog,
          )
          leftPorts.push({
            id: 'set',
            side: 'in',
            kind: 'data',
            label: 'Set',
            valueType: setExpected ?? ty,
            offsetY: portRowCenter(leftPorts.length),
          })
        }
        if (appendableRef) {
          const appendExpected = resolvePortExpectedType(
            node,
            'append',
            graph,
            values,
            catalog,
          )
          leftPorts.push({
            id: 'append',
            side: 'in',
            kind: 'data',
            label: 'Add item',
            valueType: appendExpected,
            offsetY: portRowCenter(leftPorts.length),
          })
        }
        const unwiredTriggerSource = isUnwiredReadValueTriggerSource(
          graph,
          node,
          values,
        )
        const rightPorts: NodePort[] = [
          {
            id: 'then',
            side: 'out',
            kind: 'bool',
            label: unwiredTriggerSource ? 'When' : 'Then',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(0),
          },
          {
            id: 'out',
            side: 'out',
            kind: 'data',
            label: 'Value',
            valueType: ty,
            offsetY: portRowCenter(1),
          },
        ]
        return [...leftPorts, ...rightPorts]
      }
      return [
        {
          id: 'out',
          side: 'out',
          kind: 'data',
          label: ty ? flowTypeLabel(ty) : 'Value',
          valueType: ty,
          offsetY: r(VALUE_NODE_HEIGHT / 2),
        },
      ]
    }

    case 'condition': {
      let leftType: DslType | null = null
      if (node.row.kind === 'compare' && values) {
        const leftSlot = effectivePortSlot(
          graph,
          node.id,
          'left',
          node.row.left,
        )
        if (leftSlot.kind !== 'empty') {
          const resolved = resolveSlotValueType(
            leftSlot,
            graph,
            values,
            catalog,
          )
          if (resolved.type !== 'any') leftType = resolved
        }
      }
      const ports: NodePort[] = []
      if (showConditionGate) {
        ports.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(ports.length),
        })
      }
      ports.push({
        id: 'left',
        side: 'in',
        kind: 'data',
        label: 'Input',
        valueType: leftType,
        offsetY: portRowCenter(ports.length),
      })
      if (node.row.kind === 'compare') {
        const spec = operatorSpec(
          node.row.operator,
          leftType ?? { type: 'any' },
        )
        const rightEdge = incomingDataEdge(graph, node.id, 'right')
        if (spec.takesRight) {
          let rightType: DslType | null = null
          if (values) {
            if (rightEdge) {
              const rSlot = edgeSourceSlot(graph, rightEdge)
              if (rSlot) {
                const rt = resolveSlotValueType(rSlot, graph, values, catalog)
                if (rt.type !== 'any') rightType = rt
              }
            }
            if (!rightType && leftType) {
              if (spec.rightKind === 'text') rightType = { type: 'string' }
              else if (spec.rightKind === 'item') {
                rightType =
                  leftType.type === 'list' ? (leftType.item ?? null) : null
              } else if (spec.rightKind === 'same') {
                rightType = leftType
              }
            }
          }
          ports.push({
            id: 'right',
            side: 'in',
            kind: 'data',
            label: 'Compare to',
            valueType: rightType,
            offsetY: portRowCenter(ports.length),
          })
        }
      }
      ports.push(
        {
          id: 'out',
          side: 'out',
          kind: 'bool',
          label: 'Match',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
        {
          id: 'else',
          side: 'out',
          kind: 'bool',
          label: 'Not match',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(1),
        },
      )
      return ports
    }

    case 'logic_gate': {
      const ports: NodePort[] = []
      if (node.op === 'not') {
        ports.push({
          id: 'in:0',
          side: 'in',
          kind: 'bool',
          label: 'Input',
          valueType: { type: 'boolean' },
          offsetY: gateRowCenter(0),
        })
      } else {
        const count = Math.max(2, node.inputCount)
        for (let i = 0; i < count; i += 1) {
          ports.push({
            id: `in:${i}`,
            side: 'in',
            kind: 'bool',
            label: `In ${i + 1}`,
            valueType: { type: 'boolean' },
            offsetY: gateRowCenter(i),
          })
        }
        ports.push({
          id: 'in:add',
          side: 'in',
          kind: 'bool',
          label: 'Add input',
          valueType: { type: 'boolean' },
          offsetY: gateRowCenter(count),
        })
      }
      const leftRows = ports.length
      ports.push({
        id: 'out',
        side: 'out',
        kind: 'bool',
        label: 'Out',
        valueType: { type: 'boolean' },
        offsetY: r(GATE_HEADER_HEIGHT + (leftRows * PORT_ROW_HEIGHT) / 2),
      })
      return ports
    }

    case 'transform': {
      const cfg = node.config
      const hasCausality = !node.parentLoopId
      const leftPorts: NodePort[] = []
      if (hasCausality) {
        leftPorts.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      if (cfg.kind === 'filter_rows') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list', item: { type: 'record', fields: {} } },
          offsetY: portRowCenter(leftPorts.length),
        })
        if (incomingDataEdge(graph, node.id, 'predicate')) {
          leftPorts.push({
            id: 'predicate',
            side: 'in',
            kind: 'data',
            label: 'Filter data',
            valueType: null,
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else if (cfg.kind === 'column_aggregate') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list' },
          offsetY: portRowCenter(leftPorts.length),
        })
      } else if (cfg.kind === 'list_item') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list' },
          offsetY: portRowCenter(leftPorts.length),
        })
        if (cfg.mode === 'index') {
          leftPorts.push({
            id: 'index',
            side: 'in',
            kind: 'data',
            label: 'Index',
            valueType: { type: 'integer' },
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else if (cfg.kind === 'object_transform') {
        if (cfg.mode === 'extract') {
          leftPorts.push({
            id: 'source',
            side: 'in',
            kind: 'data',
            label: 'Input',
            valueType: null,
            offsetY: portRowCenter(leftPorts.length),
          })
        } else {
          if (cfg.mode === 'merge') {
            leftPorts.push({
              id: 'source',
              side: 'in',
              kind: 'data',
              label: 'Base',
              valueType: null,
              offsetY: portRowCenter(leftPorts.length),
            })
          }
          leftPorts.push({
            id: 'field:__add__',
            side: 'in',
            kind: 'data',
            label: cfg.mode === 'list' ? '+ Drop item' : '+ Drop field',
            valueType: null,
            offsetY: portRowCenter(leftPorts.length),
          })
          cfg.fields.forEach((row, idx) => {
            const portId = `field:${row.id}`
            const wiredEdges = incomingDataEdges(graph, node.id, portId)
            if ((!row.fromField && !row.fromColumn) || wiredEdges.length > 0) {
              let portType: DslType | null = null
              if (values) {
                const expected = resolvePortExpectedType(
                  node,
                  portId,
                  graph,
                  values,
                  catalog,
                )
                if (expected && expected.type !== 'any') {
                  portType = expected
                } else if (wiredEdges.length > 0) {
                  const slot = effectivePortSlot(
                    graph,
                    node.id,
                    portId,
                    undefined,
                  )
                  if (slot.kind !== 'empty') {
                    const resolved = resolveSlotValueType(
                      slot,
                      graph,
                      values,
                      catalog,
                    )
                    if (resolved.type !== 'any') portType = resolved
                  }
                } else if (row.value.kind !== 'empty') {
                  const resolved = resolveSlotValueType(
                    row.value,
                    graph,
                    values,
                    catalog,
                  )
                  if (resolved.type !== 'any') portType = resolved
                }
              }
              leftPorts.push({
                id: portId,
                side: 'in',
                kind: 'data',
                label: cfg.mode === 'list' ? `Item ${idx + 1}` : row.key,
                valueType: portType,
                offsetY: portRowCenter(leftPorts.length),
                ...(cfg.mode !== 'list' ? { editable: true } : {}),
              })
            }
          })
          if (
            cfg.mode !== 'merge' &&
            (cfg.source !== null ||
              Boolean(incomingDataEdge(graph, node.id, 'source')))
          ) {
            leftPorts.push({
              id: 'source',
              side: 'in',
              kind: 'data',
              label: 'Input',
              valueType: null,
              offsetY: portRowCenter(leftPorts.length),
            })
          }
        }
      } else if (cfg.kind === 'math') {
        leftPorts.push({
          id: 'left',
          side: 'in',
          kind: 'data',
          label: 'Left',
          valueType: { type: 'float' },
          offsetY: portRowCenter(leftPorts.length),
        })
        const arity = mathOpSpec(cfg.op).arity
        if (arity === 'binary') {
          leftPorts.push({
            id: 'right',
            side: 'in',
            kind: 'data',
            label: 'Right',
            valueType: { type: 'float' },
            offsetY: portRowCenter(leftPorts.length),
          })
        } else if (arity === 'ternary') {
          leftPorts.push(
            {
              id: 'min',
              side: 'in',
              kind: 'data',
              label: 'Min',
              valueType: { type: 'float' },
              offsetY: portRowCenter(leftPorts.length),
            },
            {
              id: 'max',
              side: 'in',
              kind: 'data',
              label: 'Max',
              valueType: { type: 'float' },
              offsetY: portRowCenter(leftPorts.length + 1),
            },
          )
        }
      } else if (cfg.kind === 'date_calc') {
        leftPorts.push({
          id: 'base',
          side: 'in',
          kind: 'data',
          label: 'Date',
          valueType: { type: 'time' },
          offsetY: portRowCenter(leftPorts.length),
        })
        if (dateOpSpec(cfg.op).takesAmount) {
          leftPorts.push({
            id: 'amount',
            side: 'in',
            kind: 'data',
            label: 'Amount',
            valueType: { type: 'integer' },
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else if (cfg.kind === 'string_op') {
        leftPorts.push({
          id: 'input',
          side: 'in',
          kind: 'data',
          label: 'Text',
          valueType: { type: 'string' },
          offsetY: portRowCenter(leftPorts.length),
        })
      } else if (cfg.kind === 'conditional') {
        const thenSlot = effectivePortSlot(graph, node.id, 'then', cfg.whenTrue)
        const elseSlot = effectivePortSlot(
          graph,
          node.id,
          'else',
          cfg.whenFalse,
        )
        const thenType =
          values && thenSlot.kind !== 'empty'
            ? resolveSlotValueType(thenSlot, graph, values, catalog)
            : null
        const elseType =
          values && elseSlot.kind !== 'empty'
            ? resolveSlotValueType(elseSlot, graph, values, catalog)
            : null
        const baseIdx = leftPorts.length
        leftPorts.push(
          {
            id: 'when',
            side: 'in',
            kind: 'bool',
            label: hasCausality ? 'Condition' : 'When',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(baseIdx),
          },
          {
            id: 'then',
            side: 'in',
            kind: 'data',
            label: 'Then',
            valueType: thenType && thenType.type !== 'any' ? thenType : null,
            offsetY: portRowCenter(baseIdx + 1),
          },
          {
            id: 'else',
            side: 'in',
            kind: 'data',
            label: 'Else',
            valueType:
              elseType && elseType.type !== 'any'
                ? elseType
                : thenType && thenType.type !== 'any'
                  ? thenType
                  : null,
            offsetY: portRowCenter(baseIdx + 2),
          },
        )
      } else if (cfg.kind === 'plugin_query') {
        const plugin = catalog?.plugins.find(
          (p) => p.id === cfg.pluginInstallationId,
        )
        const fn = plugin?.functions.find(
          (f) => f.name === cfg.functionName && f.kind === 'query',
        )
        let maxWiredArg = -1
        for (const e of getFlowEdgeIndex(graph.edges).inDataByNode.get(
          node.id,
        ) ?? EMPTY_FLOW_EDGES) {
          const m = /^arg:(\d+)$/.exec(e.toPortId)
          if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
        }
        const argCount = fn
          ? fn.params.length
          : Math.max(cfg.args.length, maxWiredArg + 1)
        for (let i = 0; i < argCount; i += 1) {
          const param = fn?.params[i]
          leftPorts.push({
            id: `arg:${i}`,
            side: 'in',
            kind: 'data',
            label: param?.name ?? `Arg ${i + 1}`,
            valueType: param?.type ?? null,
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'Input',
          valueType: null,
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      const outType = resolveTransformOutputType(node, graph, values, catalog)
      const outLabel =
        cfg.kind === 'list_item'
          ? 'Item'
          : cfg.kind === 'object_transform'
            ? cfg.mode === 'list'
              ? 'List'
              : cfg.mode === 'object' || cfg.mode === 'merge'
                ? 'Object'
                : 'Result'
            : 'Result'
      const rightPorts: NodePort[] = []
      if (hasCausality) {
        rightPorts.push({
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(rightPorts.length),
        })
      }
      rightPorts.push({
        id: 'out',
        side: 'out',
        kind: 'data',
        label: outLabel,
        valueType: outType,
        offsetY: portRowCenter(rightPorts.length),
      })
      const fieldOutputs = transformFieldOutputs(node, graph, values, catalog)
      fieldOutputs.forEach((fo) => {
        rightPorts.push({
          id: fo.portId,
          side: 'out',
          kind: 'data',
          label: fo.label,
          valueType: fo.valueType,
          offsetY: portRowCenter(rightPorts.length),
        })
      })
      if (cfg.kind === 'plugin_query') {
        const seenLegacyFields = new Set<string>(rightPorts.map((p) => p.id))
        for (const e of getFlowEdgeIndex(graph.edges).outDataByNode.get(
          node.id,
        ) ?? EMPTY_FLOW_EDGES) {
          if (
            !e.fromPortId.startsWith('field_out:') ||
            seenLegacyFields.has(e.fromPortId)
          ) {
            continue
          }
          seenLegacyFields.add(e.fromPortId)
          rightPorts.push({
            id: e.fromPortId,
            side: 'out',
            kind: 'data',
            label: e.fromPortId.slice('field_out:'.length),
            valueType: resolvePortOutputType(
              node,
              e.fromPortId,
              graph,
              values,
              catalog,
            ) ?? {
              type: 'any',
            },
            offsetY: portRowCenter(rightPorts.length),
          })
        }
      }
      return [...leftPorts, ...rightPorts]
    }

    case 'set':
    case 'append': {
      const effTarget = effectiveActionTarget(graph, node, values)
      const leftPorts: NodePort[] = [
        {
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
        {
          id: 'target',
          side: 'in',
          kind: 'data',
          label: node.kind === 'append' ? 'List' : 'Target',
          valueType: node.kind === 'append' ? { type: 'list' } : null,
          offsetY: portRowCenter(1),
        },
        {
          id: 'value',
          side: 'in',
          kind: 'data',
          label: node.kind === 'append' ? 'Item' : 'Value',
          valueType: values
            ? targetExpectedType(effTarget, node.kind, values)
            : null,
          offsetY: portRowCenter(2),
        },
      ]
      return [
        ...leftPorts,
        {
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
    }

    case 'notify': {
      const leftPorts: NodePort[] = [
        {
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
        {
          id: 'title',
          side: 'in',
          kind: 'data',
          label: 'Title',
          valueType: { type: 'string' },
          offsetY: portRowCenter(1),
        },
        {
          id: 'body',
          side: 'in',
          kind: 'data',
          label: 'Message',
          valueType: { type: 'string' },
          offsetY: portRowCenter(2),
        },
        {
          id: 'recipient',
          side: 'in',
          kind: 'data',
          label: 'Recipients',
          valueType: { type: 'list', item: { type: 'user' } },
          offsetY: portRowCenter(3),
        },
        {
          id: 'action_label',
          side: 'in',
          kind: 'data',
          label: 'Action',
          valueType: { type: 'string' },
          offsetY: portRowCenter(4),
        },
        {
          id: 'link',
          side: 'in',
          kind: 'data',
          label: 'Link',
          valueType: { type: 'reference' },
          offsetY: portRowCenter(5),
        },
      ]
      return [
        ...leftPorts,
        {
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
    }

    case 'call': {
      const leftPorts: NodePort[] = [
        {
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
      const plugin = catalog?.plugins.find(
        (p) => p.id === node.pluginInstallationId,
      )
      const fn = plugin?.functions.find((f) => f.name === node.functionName)
      let maxWiredArg = -1
      for (const e of getFlowEdgeIndex(graph.edges).inDataByNode.get(node.id) ??
        EMPTY_FLOW_EDGES) {
        const m = /^arg:(\d+)$/.exec(e.toPortId)
        if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
      }
      const argCount = fn
        ? fn.params.length
        : Math.max(node.args.length, maxWiredArg + 1)
      for (let i = 0; i < argCount; i += 1) {
        const param = fn?.params[i]
        leftPorts.push({
          id: `arg:${i}`,
          side: 'in',
          kind: 'data',
          label: param?.name ?? `Arg ${i + 1}`,
          valueType: param?.type ?? null,
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      const rightPorts: NodePort[] = [
        {
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
      if (node.as.trim() !== '' && fn?.returns.type !== 'nothing') {
        rightPorts.push({
          id: 'result',
          side: 'out',
          kind: 'data',
          label: node.as.trim(),
          valueType: fn?.returns ?? null,
          offsetY: portRowCenter(1),
        })
      }
      return [...leftPorts, ...rightPorts]
    }

    case 'map_list':
    case 'filter_list': {
      const hasCausality = !node.parentLoopId
      const outType = resolveMapListOutputType(node, graph, values, catalog)
      const listSlot = effectivePortSlot(graph, node.id, 'list', node.list)
      const listType =
        values && listSlot.kind !== 'empty'
          ? resolveSlotValueType(listSlot, graph, values, catalog)
          : { type: 'list' as const }
      const leftPorts: NodePort[] = []
      if (hasCausality) {
        leftPorts.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      leftPorts.push({
        id: 'list',
        side: 'in',
        kind: 'data',
        label: 'List',
        valueType: listType.type === 'list' ? listType : { type: 'list' },
        offsetY: portRowCenter(leftPorts.length),
      })
      for (const inp of node.passInputs ?? []) {
        const passType = resolveMapInputType(
          node.id,
          inp.id,
          graph,
          values,
          catalog,
        )
        leftPorts.push({
          id: `pass:${inp.id}`,
          side: 'in',
          kind: 'data',
          label: inp.key.trim() || inp.id,
          valueType: passType.type !== 'any' ? passType : null,
          offsetY: portRowCenter(leftPorts.length),
          editable: true,
        })
      }
      leftPorts.push({
        id: 'pass:__add__',
        side: 'in',
        kind: 'data',
        label: '+ Drop input',
        valueType: null,
        offsetY: portRowCenter(leftPorts.length),
      })
      const rightPorts: NodePort[] = []
      if (hasCausality) {
        rightPorts.push({
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(rightPorts.length),
        })
      }
      rightPorts.push({
        id: 'out',
        side: 'out',
        kind: 'data',
        label: 'Result',
        valueType: outType,
        offsetY: portRowCenter(rightPorts.length),
      })
      return [...leftPorts, ...rightPorts]
    }

    case 'map_input': {
      const parent = graph.nodes[node.parentLoopId]
      const pass = isLoopContainerNode(parent)
        ? parent.passInputs?.find((p) => p.id === node.inputId)
        : undefined
      const label = pass?.key.trim() || node.inputId
      const inputType = resolveMapInputType(
        node.parentLoopId,
        node.inputId,
        graph,
        values,
        catalog,
      )
      const ports: NodePort[] = [
        {
          id: 'out',
          side: 'out',
          kind: 'data',
          label,
          valueType: inputType,
          offsetY: portRowCenter(0),
        },
      ]
      const seenPortIds = new Set<string>(['out'])
      for (const fo of mapInputFieldOutputs(node, graph, values, catalog)) {
        if (seenPortIds.has(fo.portId)) continue
        seenPortIds.add(fo.portId)
        ports.push({
          id: fo.portId,
          side: 'out',
          kind: 'data',
          label: fo.label,
          valueType: fo.type,
          offsetY: portRowCenter(ports.length),
        })
      }
      return ports
    }

    case 'loop_start': {
      const parent = graph.nodes[node.parentLoopId]
      const container = isLoopContainerNode(parent) ? parent : undefined
      const itemName = container ? loopContainerItemName(container) : 'item'
      const itemType = container
        ? resolveLoopItemType(container, graph, values, catalog)
        : undefined
      const ports: NodePort[] = []
      if (container?.kind === 'filter_list') {
        ports.push({
          id: 'always',
          side: 'out',
          kind: 'bool',
          label: 'Always',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        })
      }
      ports.push({
        id: 'item',
        side: 'out',
        kind: 'data',
        label: itemName,
        valueType: itemType ?? { type: 'any' },
        offsetY: portRowCenter(ports.length),
      })
      const seenPortIds = new Set(ports.map((p) => p.id))
      if (container) {
        for (const fo of loopItemFieldOutputs(
          container,
          graph,
          values,
          catalog,
        )) {
          if (seenPortIds.has(fo.portId)) continue
          seenPortIds.add(fo.portId)
          ports.push({
            id: fo.portId,
            side: 'out',
            kind: 'data',
            label: fo.label,
            valueType: fo.type,
            offsetY: portRowCenter(ports.length),
          })
        }
      }
      if (!values || !itemType || itemType.type === 'any') {
        for (const e of getFlowEdgeIndex(graph.edges).outDataByNode.get(
          node.id,
        ) ?? EMPTY_FLOW_EDGES) {
          if (seenPortIds.has(e.fromPortId)) continue
          if (e.fromPortId.startsWith('field_out:')) {
            const field = e.fromPortId.slice('field_out:'.length)
            seenPortIds.add(e.fromPortId)
            ports.push({
              id: e.fromPortId,
              side: 'out',
              kind: 'data',
              label: field,
              valueType: fieldTypeOnListOrRecord(
                itemType ?? { type: 'any' },
                values ?? { variables: [], values: [], columns: [] },
                undefined,
                field,
              ),
              offsetY: portRowCenter(ports.length),
            })
          } else if (e.fromPortId.startsWith('col_out:')) {
            const colId = e.fromPortId.slice('col_out:'.length)
            const col = values?.columns.find((c) => c.attrs.id === colId)
            seenPortIds.add(e.fromPortId)
            ports.push({
              id: e.fromPortId,
              side: 'out',
              kind: 'data',
              label: col ? `#${col.name}` : '#column',
              valueType:
                col && values
                  ? dslTypeOfExpressionValue(col, values)
                  : { type: 'any' },
              offsetY: portRowCenter(ports.length),
            })
          }
        }
      }
      return ports
    }

    case 'loop_end': {
      const parent = graph.nodes[node.parentLoopId]
      if (parent?.kind === 'filter_list') {
        return [
          {
            id: 'keep',
            side: 'in',
            kind: 'bool',
            label: 'Keep',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(0),
          },
          {
            id: 'discard',
            side: 'in',
            kind: 'bool',
            label: 'Discard',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(1),
          },
        ]
      }
      let resultType: DslType | null = null
      if (values) {
        const resSlot = effectivePortSlot(graph, node.id, 'result', node.result)
        if (resSlot.kind !== 'empty') {
          const resolved = resolveSlotValueType(resSlot, graph, values, catalog)
          if (resolved.type !== 'any') resultType = resolved
        }
      }
      return [
        {
          id: 'result',
          side: 'in',
          kind: 'data',
          label: 'Output',
          valueType: resultType,
          offsetY: portRowCenter(0),
        },
      ]
    }
  }
}

export function primaryPortY(
  node: FlowNode,
  ports: readonly NodePort[],
): number {
  if (
    node.kind === 'value_source' &&
    node.value?.kind !== 'record' &&
    node.value?.kind !== 'template' &&
    !ports.some((p) => p.side === 'in')
  ) {
    return r(VALUE_NODE_HEIGHT / 2)
  }
  if (node.kind === 'logic_gate') {
    return (
      ports.find((p) => p.side === 'out')?.offsetY ?? r(GATE_NODE_HEIGHT / 2)
    )
  }
  return ports[0]?.offsetY ?? NODE_PORT_Y
}
