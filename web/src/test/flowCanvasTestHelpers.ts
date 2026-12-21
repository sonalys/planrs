import { fireEvent } from '@testing-library/svelte'
import type {
  CanvasEdgeVisual,
  CanvasNodeVisual,
} from '@/lib/components/app/automations/flow/flowCanvasDraw'
import {
  type FlowCanvasEngine,
  getFlowCanvasEngine,
} from '@/lib/components/app/automations/flow/flowCanvasEngine'
import type { FlowCardCategory } from '@/lib/components/app/automations/flow/flowCardTypes'

let nextPointerId = 100

export function getFlowSurface(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('.flow-canvas-surface')
  if (!el) throw new Error('expected .flow-canvas-surface element')
  return el
}

export function getCanvasEngine(container: HTMLElement): FlowCanvasEngine {
  const surface = getFlowSurface(container)
  const engine = getFlowCanvasEngine(surface)
  if (!engine) throw new Error('expected FlowCanvasEngine bound to surface')
  return engine
}

export function canvasNodes(container: HTMLElement): readonly CanvasNodeVisual[] {
  return getCanvasEngine(container).getBuiltNodes()
}

export function canvasNode(
  container: HTMLElement,
  nodeId: string,
): CanvasNodeVisual | undefined {
  return getCanvasEngine(container).getBuiltNode(nodeId)
}

export function requireCanvasNode(
  container: HTMLElement,
  nodeId: string,
): CanvasNodeVisual {
  const node = canvasNode(container, nodeId)
  if (!node) throw new Error(`expected canvas node ${nodeId}`)
  return node
}

export function canvasNodesByCategory(
  container: HTMLElement,
  category: FlowCardCategory,
): CanvasNodeVisual[] {
  return canvasNodes(container).filter((n) => n.category === category)
}

export function canvasMapNodes(container: HTMLElement): CanvasNodeVisual[] {
  return canvasNodes(container).filter((n) => n.isMapList)
}

export function canvasErrorNodes(container: HTMLElement): CanvasNodeVisual[] {
  return canvasNodes(container).filter(
    (n) => n.errorCount > 0 || n.errorRelated || n.collision,
  )
}

export function canvasFocusedErrorNodes(
  container: HTMLElement,
): CanvasNodeVisual[] {
  return canvasNodes(container).filter((n) => n.errorFocused)
}

export function canvasEdges(container: HTMLElement): readonly CanvasEdgeVisual[] {
  return getCanvasEngine(container).getBuiltEdges()
}

export function worldToClient(
  container: HTMLElement,
  wx: number,
  wy: number,
): { x: number; y: number } {
  const surface = getFlowSurface(container)
  const engine = getCanvasEngine(container)
  const vp = engine.getViewport()
  const rect = surface.getBoundingClientRect()
  return {
    x: rect.left + vp.x + wx * vp.zoom,
    y: rect.top + vp.y + wy * vp.zoom,
  }
}

export function nodeCenterClient(
  container: HTMLElement,
  nodeId: string,
): { x: number; y: number } {
  const node = requireCanvasNode(container, nodeId)
  return worldToClient(
    container,
    node.x + node.width / 2,
    node.y + node.height / 2,
  )
}

export function portClient(
  container: HTMLElement,
  nodeId: string,
  side: 'in' | 'out',
  portId: string,
): { x: number; y: number } {
  const node = requireCanvasNode(container, nodeId)
  const port = node.ports.find((p) => p.side === side && p.id === portId)
  if (!port) {
    throw new Error(`expected port ${nodeId}:${side}:${portId}`)
  }
  const wx = side === 'in' ? node.x : node.x + node.width
  const wy = node.y + port.offsetY
  return worldToClient(container, wx, wy)
}

export async function clickCanvasNode(
  container: HTMLElement,
  nodeId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  const pt = nodeCenterClient(container, nodeId)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.click(surface, {
    button: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
}

export async function clickCanvasMapOpen(
  container: HTMLElement,
  nodeId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  const node = requireCanvasNode(container, nodeId)
  const pt = worldToClient(container, node.x + node.width - 18, node.y + 20)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
}

export async function clickCanvasPort(
  container: HTMLElement,
  nodeId: string,
  side: 'in' | 'out',
  portId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  const pt = portClient(container, nodeId, side, portId)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
}

export async function dragCanvasPortToPort(
  container: HTMLElement,
  fromNodeId: string,
  fromSide: 'in' | 'out',
  fromPortId: string,
  toNodeId: string,
  toSide: 'in' | 'out',
  toPortId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  const start = portClient(container, fromNodeId, fromSide, fromPortId)
  const end = portClient(container, toNodeId, toSide, toPortId)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: start.x,
    clientY: start.y,
  })
  await fireEvent.pointerMove(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: end.x,
    clientY: end.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: end.x,
    clientY: end.y,
  })
}

export async function dragCanvasPortToWorld(
  container: HTMLElement,
  fromNodeId: string,
  fromSide: 'in' | 'out',
  fromPortId: string,
  targetWorldX: number,
  targetWorldY: number,
): Promise<void> {
  const surface = getFlowSurface(container)
  const start = portClient(container, fromNodeId, fromSide, fromPortId)
  const end = worldToClient(container, targetWorldX, targetWorldY)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: start.x,
    clientY: start.y,
  })
  await fireEvent.pointerMove(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: end.x,
    clientY: end.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: end.x,
    clientY: end.y,
  })
}

export async function dragCanvasNodeBy(
  container: HTMLElement,
  nodeId: string,
  dxClient: number,
  dyClient: number,
  opts?: { altKey?: boolean },
): Promise<void> {
  const surface = getFlowSurface(container)
  const start = nodeCenterClient(container, nodeId)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: start.x,
    clientY: start.y,
    altKey: opts?.altKey,
  })
  await fireEvent.pointerMove(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: start.x + dxClient,
    clientY: start.y + dyClient,
    altKey: opts?.altKey,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: start.x + dxClient,
    clientY: start.y + dyClient,
    altKey: opts?.altKey,
  })
}

export async function hoverCanvasEdge(
  container: HTMLElement,
  edgeId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  const edge = canvasEdges(container).find((e) => e.id === edgeId)
  if (!edge) throw new Error(`expected canvas edge ${edgeId}`)
  const pt = worldToClient(container, edge.midX, edge.midY)
  await fireEvent.pointerMove(surface, {
    pointerId: nextPointerId++,
    pointerType: 'mouse',
    clientX: pt.x,
    clientY: pt.y,
  })
}

export async function clickCanvasEdge(
  container: HTMLElement,
  edgeId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  const edge = canvasEdges(container).find((e) => e.id === edgeId)
  if (!edge) throw new Error(`expected canvas edge ${edgeId}`)
  const pt = worldToClient(container, edge.midX, edge.midY)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
}

export function hasCanvasNodeError(
  container: HTMLElement,
  nodeId: string,
): boolean {
  const node = requireCanvasNode(container, nodeId)
  return node.errorCount > 0 || node.errorRelated
}

export async function clickCanvasEditablePort(
  container: HTMLElement,
  nodeId: string,
  portId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  const node = requireCanvasNode(container, nodeId)
  const port = node.inPorts.find((p) => p.id === portId && p.editable)
  if (!port) {
    throw new Error(`expected editable in port ${nodeId}:${portId}`)
  }
  const pt = worldToClient(container, node.x + 48, node.y + port.offsetY)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
}

export async function clickCanvasEmpty(
  container: HTMLElement,
  wx = -400,
  wy = -400,
): Promise<void> {
  const surface = getFlowSurface(container)
  const pt = worldToClient(container, wx, wy)
  const pointerId = nextPointerId++
  await fireEvent.pointerDown(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.click(surface, {
    button: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
}
