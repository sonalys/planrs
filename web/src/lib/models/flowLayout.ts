/**
 * Deterministic left-to-right DAG auto-layout and SVG cubic bezier wire
 * geometry for the Visual Automation Flow Canvas (DR-0076, FR-AUTO-231).
 *
 * Pure geometry: outputs node rects, cubic bezier paths + inline `+` midpoints,
 * and total bounding box ready for `revealViewport()` in `canvas.ts`.
 */
import type { Point, Rect } from './canvas'
import type { FlowEdge, FlowGraph, FlowNode } from './flowGraph'

export const NODE_WIDTH = 264
export const NODE_HEIGHT = 96
export const NODE_PORT_Y = NODE_HEIGHT / 2
const LOOP_HEADER_HEIGHT = 56
export const LOOP_PORT_Y = LOOP_HEADER_HEIGHT / 2
const LOOP_PAD_X = 24
const LOOP_PAD_TOP = 12
const LOOP_PAD_BOTTOM = 28
const LOOP_BODY_GAP = 56
const COL_GAP = 88
const ROW_GAP = 36
const LANE_GAP = 84
const CANVAS_ORIGIN_X = 48
const CANVAS_ORIGIN_Y = 48

interface NodeRect extends Rect {
  id: string
  /** Vertical offset from `y` to the node's input/output `.flow-port` centers. */
  portY: number
  /** Whether this node's position came from persisted manual `ui` coordinates. */
  manual: boolean
}

interface LaidOutEdge {
  edge: FlowEdge
  from: Point
  to: Point
  /** SVG cubic bezier `d` path string. */
  d: string
  /** Midpoint on the curve for the inline `+` insert button or data wire badge. */
  mid: Point
}

export interface FlowLayout {
  nodes: Record<string, NodeRect>
  edges: LaidOutEdge[]
  /** Bounding box enclosing every node, for `revealViewport()` / Fit to view. */
  bounds: Rect
}

/** Smooth horizontal cubic bezier curve between two ports (`from` -> `to`) plus midpoint at `t = 0.5`. */
export function cubicBezierPath(
  from: Point,
  to: Point,
): { d: string; mid: Point } {
  const dx = to.x - from.x
  const curve = Math.max(48, Math.min(220, Math.abs(dx) * 0.5 + 24))
  const c1x = from.x + curve
  const c1y = from.y
  const c2x = to.x - curve
  const c2y = to.y
  const d = `M ${r(from.x)} ${r(from.y)} C ${r(c1x)} ${r(c1y)}, ${r(c2x)} ${r(c2y)}, ${r(to.x)} ${r(to.y)}`
  // Cubic bezier evaluated at t = 0.5: (P0 + 3*P1 + 3*P2 + P3) / 8
  const mid: Point = {
    x: r((from.x + 3 * c1x + 3 * c2x + to.x) / 8),
    y: r((from.y + 3 * c1y + 3 * c2y + to.y) / 8),
  }
  return { d, mid }
}

function r(n: number): number {
  return Math.round(n * 10) / 10
}

/** Computes dimensions and port anchor offset of a single node (expanded for For-Each loop containers). */
function nodeSize(node: FlowNode): {
  width: number
  height: number
  portY: number
} {
  if (node.kind === 'for_each') {
    const count = Math.max(1, node.bodyNodeIds.length)
    const innerWidth =
      count * NODE_WIDTH + Math.max(0, count - 1) * LOOP_BODY_GAP
    return {
      width: Math.max(NODE_WIDTH + LOOP_PAD_X * 2, innerWidth + LOOP_PAD_X * 2),
      height: LOOP_HEADER_HEIGHT + LOOP_PAD_TOP + NODE_HEIGHT + LOOP_PAD_BOTTOM,
      portY: LOOP_PORT_Y,
    }
  }
  return { width: NODE_WIDTH, height: NODE_HEIGHT, portY: NODE_PORT_Y }
}

/** Computes deterministic left-to-right layout merged with persisted manual `graph.ui.nodes`. */
export function computeFlowLayout(graph: FlowGraph): FlowLayout {
  const rects: Record<string, NodeRect> = {}
  let cursorY = CANVAS_ORIGIN_Y

  for (const lane of graph.lanes) {
    const laneTop = cursorY
    let cursorX = CANVAS_ORIGIN_X
    const loopOffsetY = NODE_PORT_Y - LOOP_PORT_Y
    let mainRowHeight = NODE_HEIGHT

    // Compute tallest main-chain item while keeping main-spine ports horizontally collinear
    // (regular nodes sit at `laneTop` with port at `NODE_PORT_Y`; For-Each sits at
    // `laneTop + loopOffsetY` so its header port at `LOOP_PORT_Y` meets the same Y line).
    for (const aid of lane.actionNodeIds) {
      const node = graph.nodes[aid]
      if (!node) continue
      const size = nodeSize(node)
      const neededHeight =
        node.kind === 'for_each' ? loopOffsetY + size.height : size.height
      mainRowHeight = Math.max(mainRowHeight, neededHeight)
    }

    const place = (
      id: string,
      autoX: number,
      autoY: number,
      width: number,
      height: number,
      portY: number,
      deltaX = 0,
      deltaY = 0,
    ): NodeRect => {
      const saved = graph.ui.nodes[id]
      const rect: NodeRect = saved
        ? { id, x: saved.x, y: saved.y, width, height, portY, manual: true }
        : {
            id,
            x: r(autoX + deltaX),
            y: r(autoY + deltaY),
            width,
            height,
            portY,
            manual: false,
          }
      rects[id] = rect
      return rect
    }

    // Main horizontal execution spine: Trigger -> Conditions -> Actions
    const mainY = laneTop
    const triggerNode = graph.nodes[lane.triggerNodeId]
    if (triggerNode) {
      place(
        triggerNode.id,
        cursorX,
        mainY,
        NODE_WIDTH,
        NODE_HEIGHT,
        NODE_PORT_Y,
      )
      cursorX += NODE_WIDTH + COL_GAP
    }

    for (const cid of lane.conditionNodeIds) {
      if (!graph.nodes[cid]) continue
      place(cid, cursorX, mainY, NODE_WIDTH, NODE_HEIGHT, NODE_PORT_Y)
      cursorX += NODE_WIDTH + COL_GAP
    }

    // Place transforms in a clean data-helper track directly beneath the condition/trigger zone
    let laneBottom = laneTop + mainRowHeight
    if (lane.transformNodeIds.length > 0) {
      const txY = laneTop + mainRowHeight + ROW_GAP
      let txX = CANVAS_ORIGIN_X + NODE_WIDTH + COL_GAP
      for (const txId of lane.transformNodeIds) {
        if (!graph.nodes[txId]) continue
        place(txId, txX, txY, NODE_WIDTH, NODE_HEIGHT, NODE_PORT_Y)
        txX += NODE_WIDTH + COL_GAP
      }
      laneBottom = txY + NODE_HEIGHT
    }

    for (const aid of lane.actionNodeIds) {
      const node = graph.nodes[aid]
      if (!node) continue
      const size = nodeSize(node)
      const autoY = node.kind === 'for_each' ? laneTop + loopOffsetY : mainY
      const rect = place(
        aid,
        cursorX,
        autoY,
        size.width,
        size.height,
        size.portY,
      )
      if (node.kind === 'for_each') {
        // Position inner loop body cards inside the For-Each container (shifting with it if dragged).
        const dx = rect.x - cursorX
        const dy = rect.y - autoY
        let innerX = cursorX + LOOP_PAD_X
        const innerY = autoY + LOOP_HEADER_HEIGHT + LOOP_PAD_TOP
        for (const bid of node.bodyNodeIds) {
          if (!graph.nodes[bid]) continue
          place(
            bid,
            innerX,
            innerY,
            NODE_WIDTH,
            NODE_HEIGHT,
            NODE_PORT_Y,
            dx,
            dy,
          )
          innerX += NODE_WIDTH + LOOP_BODY_GAP
        }
      }
      cursorX += size.width + COL_GAP
    }

    cursorY = laneBottom + LANE_GAP
  }

  // Build SVG cubic bezier paths anchored to exact `.flow-port` centers.
  const laidEdges: LaidOutEdge[] = []
  for (const edge of graph.edges) {
    const fromRect = rects[edge.fromNodeId]
    const toRect = rects[edge.toNodeId]
    if (!fromRect || !toRect) continue
    const from: Point = {
      x: r(fromRect.x + fromRect.width),
      y: r(fromRect.y + fromRect.portY),
    }
    const to: Point = {
      x: r(toRect.x),
      y: r(toRect.y + toRect.portY),
    }
    const { d, mid } = cubicBezierPath(from, to)
    laidEdges.push({ edge, from, to, d, mid })
  }

  // Total bounding box for Fit-to-View (`revealViewport`).
  const all = Object.values(rects)
  let bounds: Rect = {
    x: 0,
    y: 0,
    width: NODE_WIDTH + CANVAS_ORIGIN_X * 2,
    height: NODE_HEIGHT + CANVAS_ORIGIN_Y * 2,
  }
  if (all.length > 0) {
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const rect of all) {
      if (rect.x < minX) minX = rect.x
      if (rect.y < minY) minY = rect.y
      if (rect.x + rect.width > maxX) maxX = rect.x + rect.width
      if (rect.y + rect.height > maxY) maxY = rect.y + rect.height
    }
    bounds = {
      x: r(minX),
      y: r(minY),
      width: r(Math.max(1, maxX - minX)),
      height: r(Math.max(1, maxY - minY)),
    }
  }

  return { nodes: rects, edges: laidEdges, bounds }
}
