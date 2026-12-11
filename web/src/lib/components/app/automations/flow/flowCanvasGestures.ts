import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  type AddableNodeKind,
  canConnectPorts,
  canReachNode,
  type FlowGraph,
  type InsertableStep,
  hasWhenGatePort,
  incomingBoolEdges,
  insertableStepsForTypes,
  isLoopContainerNode,
  isTriggerSpecificRef,
  loopContainerItemName,
  type NodePort,
  type NodePosition,
  type PortConnectionCheck,
  type PortKind,
  resolveValueRefType,
  triggerScopeOf,
  upstreamTriggerIds,
  type ValueRef,
} from '@/lib/models/automations/flowGraph'
import {
  type FlowLayout,
  snapToFlowGrid,
  VALUE_NODE_HEIGHT,
  VALUE_NODE_WIDTH,
} from '@/lib/models/automations/flowLayout'
import {
  type Point,
  type Rect,
  stepZoom,
  toCanvasPoint,
  type Viewport,
  zoomAt,
} from '@/lib/models/canvas/canvas'
import type { ToolbarPaletteMode } from './FlowToolbar.svelte'
import type {
  FlowAnchorBox,
  FlowValuePickerState,
} from './FlowValuePickerPopover.svelte'
import { isDeletableNode } from './flowCanvasPresentation'

export interface FlowNodeDragState {
  nodeId: string
  pointerId: number
  startClientX: number
  startClientY: number
  originX: number
  originY: number
  moved: boolean
}

export interface FlowPortHit {
  nodeId: string
  portId: string
  snapCanvas: Point
}

export interface FlowWireDragState {
  direction: 'out' | 'in'
  anchorNodeId: string
  anchorPortId: string
  portKind: PortKind
  portValueTypeName?: string
  pointerId: number
  startClientX: number
  startClientY: number
  anchorCanvas: Point
  currentCanvas: Point
  moved: boolean
  hoverTarget: (FlowPortHit & { check: PortConnectionCheck }) | null
}

export interface FlowPendingConnect {
  fromNodeId: string
  fromPortId: string
  portKind: PortKind
}

function clearTextSelection(): void {
  if (typeof window === 'undefined') return
  const sel = window.getSelection?.()
  if (sel && !sel.isCollapsed) sel.removeAllRanges()
}

function isEditableCanvasTarget(target: EventTarget | null): boolean {
  if (
    typeof document !== 'undefined' &&
    document.querySelector('dialog[open]')
  ) {
    return true
  }
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .flow-inspector',
    ),
  )
}

/**
 * Returns type-checked Condition operators when wiring a data-producing block
 * (`value_source` / `transform` / `map_list`) into a boolean input (`logic_gate`
 * `in:*` or top-level action `gate`), respecting `FR-AUTO-236` shared-trigger gating.
 */
export function bridgeStepsBetween(
  graph: FlowGraph,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
  hasInsertBridge: boolean,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
): InsertableStep[] | null {
  if (!hasInsertBridge || fromNodeId === toNodeId) return null
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return null
  if (graph.mode === 'formula' && !fromNode.parentLoopId) return null
  if ((fromNode.parentLoopId ?? '') !== (toNode.parentLoopId ?? '')) return null
  // FR-AUTO-269: never bridge backward into an ancestor to form a causality loop.
  if (canReachNode(graph.edges, toNodeId, fromNodeId)) return null

  let srcRef: ValueRef | null = null
  if (
    fromNode.kind === 'value_source' &&
    !fromNode.value &&
    fromPortId === 'out'
  ) {
    srcRef = fromNode.ref
  } else if (fromNode.kind === 'loop_start') {
    const parent = graph.nodes[fromNode.parentLoopId]
    const itemName = isLoopContainerNode(parent)
      ? loopContainerItemName(parent)
      : 'item'
    if (fromPortId === 'item') {
      srcRef = { kind: 'item_field', item: itemName, loopId: fromNode.parentLoopId }
    } else if (fromPortId.startsWith('field_out:')) {
      srcRef = {
        kind: 'item_field',
        item: itemName,
        field: fromPortId.slice('field_out:'.length),
        loopId: fromNode.parentLoopId,
      }
    } else if (fromPortId.startsWith('col_out:')) {
      srcRef = {
        kind: 'item_field',
        item: itemName,
        column: fromPortId.slice('col_out:'.length),
        loopId: fromNode.parentLoopId,
      }
    } else {
      return null
    }
  } else if (fromNode.kind === 'map_input') {
    if (fromPortId === 'out') {
      srcRef = {
        kind: 'map_input',
        mapNodeId: fromNode.parentLoopId,
        inputId: fromNode.inputId,
      }
    } else if (fromPortId.startsWith('field_out:')) {
      srcRef = {
        kind: 'map_input',
        mapNodeId: fromNode.parentLoopId,
        inputId: fromNode.inputId,
        field: fromPortId.slice('field_out:'.length),
      }
    } else if (fromPortId.startsWith('col_out:')) {
      srcRef = {
        kind: 'map_input',
        mapNodeId: fromNode.parentLoopId,
        inputId: fromNode.inputId,
        column: fromPortId.slice('col_out:'.length),
      }
    } else {
      return null
    }
  } else if (isLoopContainerNode(fromNode) && fromPortId === 'out') {
    srcRef = { kind: 'transform_output', nodeId: fromNode.id }
  } else if (fromNode.kind === 'transform') {
    if (fromPortId === 'out') {
      srcRef = { kind: 'transform_output', nodeId: fromNode.id }
    } else if (fromPortId.startsWith('field_out:')) {
      srcRef = {
        kind: 'transform_output',
        nodeId: fromNode.id,
        field: fromPortId.slice('field_out:'.length),
      }
    } else if (fromPortId.startsWith('col_out:')) {
      srcRef = {
        kind: 'transform_output',
        nodeId: fromNode.id,
        column: fromPortId.slice('col_out:'.length),
      }
    } else {
      return null
    }
  } else {
    return null
  }

  // Never bridge trigger-specific outputs onto a branch without a single watched value scope (FR-AUTO-236).
  if (
    isTriggerSpecificRef(srcRef) &&
    upstreamTriggerIds(graph, toNodeId).length > 0 &&
    !triggerScopeOf(graph, toNodeId, values)
  ) {
    return null
  }

  const isGateTarget =
    hasWhenGatePort(toNode, graph.mode, values) && toNode.kind !== 'condition'
  const isConditionalWhenTarget =
    toNode.kind === 'transform' &&
    toNode.config.kind === 'conditional' &&
    toPortId === 'when'
  const isFilterLoopEndTarget =
    toNode.kind === 'loop_end' &&
    graph.nodes[toNode.parentLoopId]?.kind === 'filter_list' &&
    (toPortId === 'keep' || toPortId === 'discard') &&
    !graph.edges.some(
      (e) =>
        e.kind === 'bool' &&
        e.toNodeId === toNode.id &&
        e.toPortId === (toPortId === 'keep' ? 'discard' : 'keep'),
    )
  const isValidBoolTarget =
    (toNode.kind === 'logic_gate' &&
      (toPortId === 'in:add' || /^in:\d+$/.test(toPortId)) &&
      !(
        toNode.op === 'not' &&
        toPortId === 'in:add' &&
        incomingBoolEdges(graph, toNode.id).length >= 1
      )) ||
    isConditionalWhenTarget ||
    isFilterLoopEndTarget ||
    (isGateTarget && toPortId === 'gate')
  if (!isValidBoolTarget) return null

  const sourceType = resolveValueRefType(srcRef, graph, values, catalog)
  const steps = insertableStepsForTypes(
    sourceType,
    { type: 'boolean' },
    {
      targetPortKind: 'bool',
      laneIsFormula: false,
      inMapList: Boolean(toNode.parentLoopId),
      values,
      sourceRef: srcRef,
      graph,
      targetNode: toNode,
      targetPortId: toPortId,
      catalog,
    },
  )
  return steps.length > 0 ? steps : null
}

function sharedBridgeBlockReason(
  graph: FlowGraph,
  values: ExpressionValues,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
): string | null {
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return null
  const srcRef: ValueRef | null =
    fromNode.kind === 'value_source' && !fromNode.value && fromPortId === 'out'
      ? fromNode.ref
      : fromNode.kind === 'transform' &&
          (fromPortId === 'out' ||
            fromPortId.startsWith('field_out:') ||
            fromPortId.startsWith('col_out:'))
        ? {
            kind: 'transform_output',
            nodeId: fromNode.id,
            ...(fromPortId.startsWith('field_out:')
              ? { field: fromPortId.slice('field_out:'.length) }
              : {}),
            ...(fromPortId.startsWith('col_out:')
              ? { column: fromPortId.slice('col_out:'.length) }
              : {}),
          }
        : null
  if (!srcRef || !isTriggerSpecificRef(srcRef)) return null
  const isBoolTarget =
    toNode.kind === 'logic_gate' ||
    (hasWhenGatePort(toNode, graph.mode, values) && toPortId === 'gate')
  if (isBoolTarget && canReachNode(graph.edges, toNodeId, fromNodeId)) {
    return 'Cannot connect When backward to form a loop'
  }
  if (
    isBoolTarget &&
    upstreamTriggerIds(graph, toNodeId).length > 0 &&
    !triggerScopeOf(graph, toNodeId, values)
  ) {
    return 'Trigger-specific outputs (old/added/removed/edited) require a single trigger (or triggers watching the same value)'
  }
  return null
}

function findPortAt(
  layout: FlowLayout,
  viewport: Viewport,
  side: 'in' | 'out',
  clientX: number,
  clientY: number,
  canvasPoint: Point,
  eventTarget?: EventTarget | null,
): FlowPortHit | null {
  const selector = side === 'in' ? '.flow-port-in' : '.flow-port-out'
  const directEl =
    eventTarget instanceof HTMLElement
      ? eventTarget.closest<HTMLElement>(selector)
      : null
  const domHit =
    directEl ??
    (typeof document !== 'undefined' &&
    typeof document.elementFromPoint === 'function'
      ? document
          .elementFromPoint(clientX, clientY)
          ?.closest<HTMLElement>(selector)
      : null)
  if (domHit?.dataset.portNodeId && domHit.dataset.portId) {
    const nodeId = domHit.dataset.portNodeId
    const portId = domHit.dataset.portId
    const rect = layout.nodes[nodeId]
    const port = rect?.ports.find((p) => p.side === side && p.id === portId)
    if (rect && port) {
      return {
        nodeId,
        portId,
        snapCanvas: {
          x: side === 'in' ? rect.x : rect.x + rect.width,
          y: rect.y + port.offsetY,
        },
      }
    }
  }

  let best: (FlowPortHit & { dist: number }) | null = null
  const radius = 26 / Math.max(0.5, viewport.zoom)
  for (const [nodeId, rect] of Object.entries(layout.nodes)) {
    for (const port of rect.ports) {
      if (port.side !== side) continue
      const px = side === 'in' ? rect.x : rect.x + rect.width
      const py = rect.y + port.offsetY
      const dist = Math.hypot(canvasPoint.x - px, canvasPoint.y - py)
      if (dist <= radius && (!best || dist < best.dist)) {
        best = { nodeId, portId: port.id, snapCanvas: { x: px, y: py }, dist }
      }
    }
  }
  return best
    ? { nodeId: best.nodeId, portId: best.portId, snapCanvas: best.snapCanvas }
    : null
}

// Spatial keyboard navigation (`spatial-navigation` guide)
export function findSpatialNeighbor(
  layout: FlowLayout,
  graph: FlowGraph,
  currentId: string,
  dir: 'ArrowRight' | 'ArrowLeft' | 'ArrowDown' | 'ArrowUp',
): string | null {
  const cur = layout.nodes[currentId]
  if (!cur) return null
  const tol = 4
  const curCx = cur.x + cur.width / 2
  const curCy = cur.y + cur.height / 2

  type Candidate = { id: string; overlap: boolean; gap: number; perp: number }
  const candidates: Candidate[] = []

  for (const [id, rect] of Object.entries(layout.nodes)) {
    if (id === currentId || !graph.nodes[id]) continue
    const cx = rect.x + rect.width / 2
    const cy = rect.y + rect.height / 2
    let inDir = false
    let gap = 0
    let overlap = false
    let perp = 0

    if (dir === 'ArrowRight') {
      inDir = rect.x >= cur.x + cur.width - tol || cx > curCx + tol
      gap = Math.max(0, rect.x - (cur.x + cur.width))
      overlap = rect.y < cur.y + cur.height && rect.y + rect.height > cur.y
      perp = Math.abs(cy - curCy)
    } else if (dir === 'ArrowLeft') {
      inDir = rect.x + rect.width <= cur.x + tol || cx < curCx - tol
      gap = Math.max(0, cur.x - (rect.x + rect.width))
      overlap = rect.y < cur.y + cur.height && rect.y + rect.height > cur.y
      perp = Math.abs(cy - curCy)
    } else if (dir === 'ArrowDown') {
      inDir = rect.y >= cur.y + cur.height - tol || cy > curCy + tol
      gap = Math.max(0, rect.y - (cur.y + cur.height))
      overlap = rect.x < cur.x + cur.width && rect.x + rect.width > cur.x
      perp = Math.abs(cx - curCx)
    } else {
      inDir = rect.y + rect.height <= cur.y + tol || cy < curCy - tol
      gap = Math.max(0, cur.y - (rect.y + rect.height))
      overlap = rect.x < cur.x + cur.width && rect.x + rect.width > cur.x
      perp = Math.abs(cx - curCx)
    }

    if (inDir) candidates.push({ id, overlap, gap, perp })
  }

  if (candidates.length === 0) return null
  const aligned = candidates.filter((c) => c.overlap)
  const pool = aligned.length > 0 ? aligned : candidates
  pool.sort((a, b) => {
    if (aligned.length > 0) return a.gap - b.gap || a.perp - b.perp
    return a.gap + 2.5 * a.perp - (b.gap + 2.5 * b.perp)
  })
  return pool[0]?.id ?? null
}

export function computeEnsureNodeVisibleViewport(
  viewport: Viewport,
  surfaceSize: { width: number; height: number },
  padBottom: number,
  rect: Rect,
): Viewport | null {
  const padX = 24
  const padTop = 24
  const left = viewport.x + rect.x * viewport.zoom
  const right = viewport.x + (rect.x + rect.width) * viewport.zoom
  const top = viewport.y + rect.y * viewport.zoom
  const bottom = viewport.y + (rect.y + rect.height) * viewport.zoom

  const maxX = Math.max(padX, surfaceSize.width - padX)
  const maxY = Math.max(padTop, surfaceSize.height - padBottom)

  let dx = 0
  if (right - left > maxX - padX || left < padX) {
    dx = padX - left
  } else if (right > maxX) {
    dx = maxX - right
  }

  let dy = 0
  if (bottom - top > maxY - padTop || top < padTop) {
    dy = padTop - top
  } else if (bottom > maxY) {
    dy = maxY - bottom
  }

  if (dx === 0 && dy === 0) return null
  return {
    ...viewport,
    x: viewport.x + dx,
    y: viewport.y + dy,
  }
}

export interface FlowCanvasGestureHost {
  getSurface: () => HTMLDivElement | null
  getSurfaceSize: () => { width: number; height: number }
  getViewport: () => Viewport
  setViewport: (next: Viewport) => void
  getGraph: () => FlowGraph
  getLayout: () => FlowLayout
  getValues: () => ExpressionValues
  getCatalog: () => PluginCatalog | null
  canEdit: () => boolean
  isFormula: () => boolean
  isInMapScope?: () => boolean
  atNodeLimit: () => boolean
  isFollowing: () => boolean
  hasInsertBridge: () => boolean
  hasCreateDropNode: () => boolean
  getSelectedNodeId: () => string | null
  isPaletteOpen: () => boolean
  isValuePickerOpen: () => boolean
  getSpaceHeld: () => boolean
  setSpaceHeld: (held: boolean) => void
  getPanning: () => boolean
  setPanning: (panning: boolean) => void
  getDraggingNode: () => FlowNodeDragState | null
  setDraggingNode: (drag: FlowNodeDragState | null) => void
  getWireDrag: () => FlowWireDragState | null
  setWireDrag: (drag: FlowWireDragState | null) => void
  getPendingConnect: () => FlowPendingConnect | null
  setPendingConnect: (pending: FlowPendingConnect | null) => void
  getTouchDeleteNodeId: () => string | null
  setTouchDeleteNodeId: (id: string | null) => void
  clearWireNotice: () => void
  showWireNotice: (message: string) => void
  announce: (message: string) => void
  onSelect: (nodeId: string | null) => void
  onConnectPorts: (
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ) => void
  onMoveNode: (nodeId: string, pos: NodePosition) => void
  onMoveNodeStart?: (nodeId: string) => void
  onMoveNodeEnd?: (nodeId: string) => void
  onRemoveNode: (nodeId: string) => void
  onAddStep: (kind: AddableNodeKind) => void
  onFit: () => void
  onTidy: () => void
  onPointer?: (point: { x: number; y: number } | null) => void
  onStopFollow?: () => void
  onCloseMap?: () => void
  openAddMenu?: () => void
  openFilteredPalette: (mode: ToolbarPaletteMode) => void
  openBridgePalette: (
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
    steps: readonly InsertableStep[],
    anchorEl: HTMLElement,
  ) => void
  openWireDropPalette: (
    drag: FlowWireDragState,
    dropCanvas: Point,
    anchor: FlowAnchorBox,
  ) => void
  openValuePickerForPort: (
    nodeId: string,
    portId: string,
    anchorEl?: HTMLElement | null,
    explicitDropPos?: NodePosition,
  ) => void
  openPulledValuePicker: (
    picker: FlowValuePickerState,
    triggerEl: HTMLElement | null,
  ) => void
  closePalette: (restoreFocus: boolean) => void
  closeValuePicker: (restoreFocus: boolean) => void
}

/**
 * Pointer, touch pinch, wheel zoom/pan, card drag, bidirectional wire drag,
 * click-to-connect, and canvas keyboard gesture controller for `FlowCanvas`.
 */
export function createFlowCanvasGestures(host: FlowCanvasGestureHost) {
  let panStart: {
    pointerId: number
    button: 0 | 1
    clientX: number
    clientY: number
    x: number
    y: number
    moved: boolean
  } | null = null
  const touches = new Map<number, Point>()
  let pinch: {
    ids: [number, number]
    origin: Viewport
    mid: Point
    distance: number
  } | null = null
  let suppressCanvasClick = false

  function capturePointer(pointerId: number): void {
    try {
      host.getSurface()?.setPointerCapture?.(pointerId)
    } catch {
      // Synthetic PointerEvents or released pointers throw NotFoundError in Chromium.
    }
  }

  function releasePointer(pointerId: number): void {
    try {
      const surface = host.getSurface()
      if (surface?.hasPointerCapture?.(pointerId)) {
        surface.releasePointerCapture(pointerId)
      }
    } catch {
      // Capture may already have been lost.
    }
  }

  function moveView(next: Viewport): void {
    if (host.isFollowing()) host.onStopFollow?.()
    host.setViewport(next)
  }

  function zoomStep(direction: 1 | -1): void {
    const size = host.getSurfaceSize()
    const viewport = host.getViewport()
    const center = { x: size.width / 2, y: size.height / 2 }
    const nextZoom = stepZoom(viewport.zoom, direction)
    moveView(zoomAt(viewport, center, nextZoom))
    host.announce(`Zoom ${Math.round(host.getViewport().zoom * 100)}%`)
  }

  function resetZoom(): void {
    const size = host.getSurfaceSize()
    const center = { x: size.width / 2, y: size.height / 2 }
    moveView(zoomAt(host.getViewport(), center, 1))
    host.announce('Zoom 100%')
  }

  function screenPoint(event: PointerEvent): Point {
    const rect = host.getSurface()?.getBoundingClientRect()
    return {
      x: event.clientX - (rect?.left ?? 0),
      y: event.clientY - (rect?.top ?? 0),
    }
  }

  function startPinch(): void {
    const [a, b] = Array.from(touches.entries())
    if (!a || !b) return
    const drag = host.getDraggingNode()
    if (drag?.moved) host.onMoveNodeEnd?.(drag.nodeId)
    host.setDraggingNode(null)
    host.setWireDrag(null)
    host.setPanning(false)
    panStart = null
    pinch = {
      ids: [a[0], b[0]],
      origin: host.getViewport(),
      mid: { x: (a[1].x + b[1].x) / 2, y: (a[1].y + b[1].y) / 2 },
      distance: Math.max(1, Math.hypot(b[1].x - a[1].x, b[1].y - a[1].y)),
    }
  }

  function wheel(node: HTMLElement) {
    const listener = (event: WheelEvent) => {
      const surface = host.getSurface()
      if (!surface) return
      event.preventDefault()
      const viewport = host.getViewport()
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
      const dx = event.deltaX * scale
      const dy = event.deltaY * scale
      if (event.ctrlKey || event.metaKey) {
        const rect = surface.getBoundingClientRect()
        const screen = {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        }
        const factor = Math.exp(-dy * 0.0015)
        moveView(zoomAt(viewport, screen, viewport.zoom * factor))
      } else {
        const panX = event.shiftKey && dx === 0 ? dy : dx
        const panY = event.shiftKey && dx === 0 ? 0 : dy
        moveView({
          ...viewport,
          x: viewport.x - panX,
          y: viewport.y - panY,
        })
      }
    }
    node.addEventListener('wheel', listener, { passive: false })
    return { destroy: () => node.removeEventListener('wheel', listener) }
  }

  function twoFingers(node: HTMLElement) {
    const listener = (event: TouchEvent) => {
      const onCanvas = Array.from(event.touches).filter(
        (touch) => touch.target instanceof Node && node.contains(touch.target),
      ).length
      if (onCanvas >= 2 && event.cancelable) event.preventDefault()
    }
    node.addEventListener('touchstart', listener, { passive: false })
    node.addEventListener('touchmove', listener, { passive: false })
    return {
      destroy: () => {
        node.removeEventListener('touchstart', listener)
        node.removeEventListener('touchmove', listener)
      },
    }
  }

  function handleAuxClick(event: MouseEvent): void {
    if (event.button !== 1) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, [contenteditable]')) return
    event.preventDefault()
    event.stopPropagation()
  }

  function handleSurfacePointerDown(event: PointerEvent): void {
    suppressCanvasClick = false
    const target = event.target as HTMLElement
    const viewport = host.getViewport()
    if (event.pointerType === 'touch') {
      if (event.isPrimary) touches.clear()
      touches.set(event.pointerId, screenPoint(event))
      if (touches.size >= 2) {
        if (!pinch) startPinch()
        return
      }
    }
    if (event.button === 1) {
      if (target.closest('.flow-canvas-bottom-bar, input, textarea, select'))
        return
      event.preventDefault()
      clearTextSelection()
      host.setPanning(true)
      panStart = {
        pointerId: event.pointerId,
        button: 1,
        clientX: event.clientX,
        clientY: event.clientY,
        x: viewport.x,
        y: viewport.y,
        moved: false,
      }
      capturePointer(event.pointerId)
      return
    }
    if (event.button !== 0) return
    const spaceHeld = host.getSpaceHeld()
    if (
      !spaceHeld &&
      target.closest(
        '.flow-node, .flow-port, button, .flow-canvas-bottom-bar',
      )
    ) {
      return
    }
    if (spaceHeld && target.closest('.flow-canvas-bottom-bar')) return
    clearTextSelection()
    host.setPanning(true)
    panStart = {
      pointerId: event.pointerId,
      button: 0,
      clientX: event.clientX,
      clientY: event.clientY,
      x: viewport.x,
      y: viewport.y,
      moved: false,
    }
    capturePointer(event.pointerId)
  }

  function handleNodeDragStart(nodeId: string, event: PointerEvent): void {
    if (host.getSpaceHeld()) return
    suppressCanvasClick = false
    if (!host.canEdit() || event.button !== 0) return
    const rect = host.getLayout().nodes[nodeId]
    if (!rect) return
    event.stopPropagation()
    const touchDeleteId = host.getTouchDeleteNodeId()
    if (touchDeleteId && touchDeleteId !== nodeId) {
      host.setTouchDeleteNodeId(null)
    }
    host.setDraggingNode({
      nodeId,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: rect.x,
      originY: rect.y,
      moved: false,
    })
  }

  function handlePortPointerDown(
    nodeId: string,
    port: NodePort,
    event: PointerEvent,
  ): void {
    if (host.getSpaceHeld() || !host.canEdit() || event.button !== 0) return
    const rect = host.getLayout().nodes[nodeId]
    if (!rect) return
    if (port.side === 'out') {
      const anchorCanvas: Point = {
        x: rect.x + rect.width,
        y: rect.y + port.offsetY,
      }
      host.setWireDrag({
        direction: 'out',
        anchorNodeId: nodeId,
        anchorPortId: port.id,
        portKind: port.kind,
        portValueTypeName: port.valueType?.type,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        anchorCanvas,
        currentCanvas: anchorCanvas,
        moved: false,
        hoverTarget: null,
      })
      return
    }
    // DR-0077: allow dragging OUT from ANY input port (`data`, `bool`, or `exec`) to reverse-connect
    // or drop in empty canvas space to create & wire a new block!
    // Defer `setPointerCapture` until movement >= 4px so clean clicks fire `onclick` on the port button in Chromium.
    if (port.side === 'in') {
      const anchorCanvas: Point = { x: rect.x, y: rect.y + port.offsetY }
      host.setWireDrag({
        direction: 'in',
        anchorNodeId: nodeId,
        anchorPortId: port.id,
        portKind: port.kind,
        portValueTypeName: port.valueType?.type,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        anchorCanvas,
        currentCanvas: anchorCanvas,
        moved: false,
        hoverTarget: null,
      })
    }
  }

  function handlePortClick(
    nodeId: string,
    port: NodePort,
    event: MouseEvent,
  ): void {
    if (!host.canEdit()) return
    if (suppressCanvasClick) {
      suppressCanvasClick = false
      return
    }
    const pendingConnect = host.getPendingConnect()
    if (port.side === 'out') {
      if (
        pendingConnect &&
        pendingConnect.fromNodeId === nodeId &&
        pendingConnect.fromPortId === port.id
      ) {
        host.setPendingConnect(null)
        host.announce('Connection cancelled')
      } else {
        host.setPendingConnect({
          fromNodeId: nodeId,
          fromPortId: port.id,
          portKind: port.kind,
        })
        host.announce(
          `Connecting from ${port.label}. Choose a highlighted input port or press Escape to cancel.`,
        )
      }
      return
    }
    // Clicking an input port while `pendingConnect` is active completes, bridges, or rejects the wire
    if (pendingConnect) {
      const graph = host.getGraph()
      const values = host.getValues()
      const catalog = host.getCatalog()
      const check = canConnectPorts(
        graph,
        pendingConnect.fromNodeId,
        pendingConnect.fromPortId,
        nodeId,
        port.id,
        values,
        catalog,
      )
      if (check.ok) {
        host.setPendingConnect(null)
        host.clearWireNotice()
        if (!check.noop) {
          host.onConnectPorts(
            pendingConnect.fromNodeId,
            pendingConnect.fromPortId,
            nodeId,
            port.id,
          )
          host.announce('Connected blocks')
        }
        return
      }
      const bridgeSteps = bridgeStepsBetween(
        graph,
        values,
        catalog,
        host.hasInsertBridge(),
        pendingConnect.fromNodeId,
        pendingConnect.fromPortId,
        nodeId,
        port.id,
      )
      if (bridgeSteps) {
        const fromNodeId = pendingConnect.fromNodeId
        const fromPortId = pendingConnect.fromPortId
        host.setPendingConnect(null)
        host.clearWireNotice()
        host.openBridgePalette(
          fromNodeId,
          fromPortId,
          nodeId,
          port.id,
          bridgeSteps,
          event.currentTarget as HTMLElement,
        )
        return
      }
      host.showWireNotice(
        sharedBridgeBlockReason(
          graph,
          values,
          pendingConnect.fromNodeId,
          pendingConnect.fromPortId,
          nodeId,
          port.id,
        ) ?? check.reason,
      )
      return
    }

    // DR-0077: clicking/Enter on any data input port (when not completing a wire) opens Connect-a-Value popover
    if (port.kind === 'data') {
      host.onSelect(nodeId)
      host.openValuePickerForPort(
        nodeId,
        port.id,
        event.currentTarget as HTMLElement,
      )
      return
    }
    host.onSelect(nodeId)
  }

  function reportPointer(event: PointerEvent): void {
    const surface = host.getSurface()
    if (!host.onPointer || !surface) return
    const rect = surface.getBoundingClientRect()
    const point = toCanvasPoint(host.getViewport(), {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    })
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return
    host.onPointer({ x: Math.round(point.x), y: Math.round(point.y) })
  }

  function handlePointerLeave(): void {
    host.onPointer?.(null)
  }

  function handlePointerMove(event: PointerEvent): void {
    reportPointer(event)
    if (event.pointerType === 'touch' && touches.has(event.pointerId)) {
      touches.set(event.pointerId, screenPoint(event))
      if (pinch?.ids.includes(event.pointerId)) {
        const a = touches.get(pinch.ids[0])
        const b = touches.get(pinch.ids[1])
        if (a && b) {
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
          const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
          const shifted: Viewport = {
            ...pinch.origin,
            x: pinch.origin.x + (mid.x - pinch.mid.x),
            y: pinch.origin.y + (mid.y - pinch.mid.y),
          }
          moveView(
            zoomAt(shifted, mid, pinch.origin.zoom * (dist / pinch.distance)),
          )
        }
        return
      }
    }

    const draggingNode = host.getDraggingNode()
    const wireDrag = host.getWireDrag()
    const panning = host.getPanning()

    if (event.pointerType === 'mouse') {
      const primaryUp = (event.buttons & 1) === 0
      const panButtonBit = panStart?.button === 1 ? 4 : 1
      const panButtonUp = panStart
        ? (event.buttons & panButtonBit) === 0
        : primaryUp
      if (primaryUp && draggingNode?.pointerId === event.pointerId) {
        const wasMoved = draggingNode.moved
        const nodeId = draggingNode.nodeId
        releasePointer(event.pointerId)
        host.setDraggingNode(null)
        if (wasMoved) host.onMoveNodeEnd?.(nodeId)
        return
      }
      if (primaryUp && wireDrag?.pointerId === event.pointerId) {
        releasePointer(event.pointerId)
        host.setWireDrag(null)
        return
      }
      if (panButtonUp && panning && panStart?.pointerId === event.pointerId) {
        releasePointer(event.pointerId)
        host.setPanning(false)
        panStart = null
        return
      }
    }

    const surface = host.getSurface()
    const viewport = host.getViewport()
    const graph = host.getGraph()
    const layout = host.getLayout()
    const values = host.getValues()
    const catalog = host.getCatalog()

    if (wireDrag && wireDrag.pointerId === event.pointerId && surface) {
      const dx = event.clientX - wireDrag.startClientX
      const dy = event.clientY - wireDrag.startClientY
      let moved = wireDrag.moved
      if (!moved) {
        if (Math.hypot(dx, dy) < 4) return
        moved = true
        host.setPendingConnect(null)
        clearTextSelection()
        capturePointer(event.pointerId)
      }
      const box = surface.getBoundingClientRect()
      const currentCanvas = toCanvasPoint(viewport, {
        x: event.clientX - box.left,
        y: event.clientY - box.top,
      })
      if (wireDrag.direction === 'out') {
        const hit = findPortAt(
          layout,
          viewport,
          'in',
          event.clientX,
          event.clientY,
          currentCanvas,
          event.target,
        )
        const hoverTarget = hit
          ? (() => {
              const directCheck = canConnectPorts(
                graph,
                wireDrag.anchorNodeId,
                wireDrag.anchorPortId,
                hit.nodeId,
                hit.portId,
                values,
                catalog,
              )
              const canBridge =
                !directCheck.ok &&
                bridgeStepsBetween(
                  graph,
                  values,
                  catalog,
                  host.hasInsertBridge(),
                  wireDrag.anchorNodeId,
                  wireDrag.anchorPortId,
                  hit.nodeId,
                  hit.portId,
                ) !== null
              return {
                ...hit,
                check: canBridge ? ({ ok: true } as const) : directCheck,
              }
            })()
          : null
        host.setWireDrag({ ...wireDrag, moved, currentCanvas, hoverTarget })
      } else {
        const hit = findPortAt(
          layout,
          viewport,
          'out',
          event.clientX,
          event.clientY,
          currentCanvas,
          event.target,
        )
        const hoverTarget = hit
          ? {
              ...hit,
              check: canConnectPorts(
                graph,
                hit.nodeId,
                hit.portId,
                wireDrag.anchorNodeId,
                wireDrag.anchorPortId,
                values,
                catalog,
              ),
            }
          : null
        host.setWireDrag({ ...wireDrag, moved, currentCanvas, hoverTarget })
      }
      return
    }

    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      const dx = event.clientX - draggingNode.startClientX
      const dy = event.clientY - draggingNode.startClientY
      if (!draggingNode.moved) {
        if (Math.hypot(dx, dy) < 4) return
        host.setDraggingNode({ ...draggingNode, moved: true })
        host.onMoveNodeStart?.(draggingNode.nodeId)
        clearTextSelection()
        capturePointer(event.pointerId)
      }
      const rawPos: NodePosition = {
        x: draggingNode.originX + dx / viewport.zoom,
        y: draggingNode.originY + dy / viewport.zoom,
      }
      // DR-0077: magnetically snap to 20px Canvas grid (`Alt` bypasses snap)
      host.onMoveNode(
        draggingNode.nodeId,
        event.altKey ? rawPos : snapToFlowGrid(rawPos),
      )
      return
    }

    if (panning && panStart && panStart.pointerId === event.pointerId) {
      const dx = event.clientX - panStart.clientX
      const dy = event.clientY - panStart.clientY
      if (!panStart.moved && Math.hypot(dx, dy) >= 4) {
        panStart.moved = true
        clearTextSelection()
      }
      moveView({
        ...viewport,
        x: panStart.x + dx,
        y: panStart.y + dy,
      })
    }
  }

  function handlePointerUp(event: PointerEvent): void {
    if (event.pointerType === 'touch') {
      touches.delete(event.pointerId)
      if (pinch?.ids.includes(event.pointerId)) {
        pinch = null
        suppressCanvasClick = true
        return
      }
    }

    const wireDrag = host.getWireDrag()
    const surface = host.getSurface()
    const viewport = host.getViewport()
    const graph = host.getGraph()
    const layout = host.getLayout()
    const values = host.getValues()
    const catalog = host.getCatalog()

    if (wireDrag && wireDrag.pointerId === event.pointerId) {
      const drag = wireDrag
      host.setWireDrag(null)
      releasePointer(event.pointerId)
      if (drag.moved && surface) {
        suppressCanvasClick = true
        const box = surface.getBoundingClientRect()
        const dropCanvas = toCanvasPoint(viewport, {
          x: event.clientX - box.left,
          y: event.clientY - box.top,
        })
        if (drag.direction === 'out') {
          const hit =
            findPortAt(
              layout,
              viewport,
              'in',
              event.clientX,
              event.clientY,
              dropCanvas,
              event.target,
            ) ?? drag.hoverTarget
          if (hit) {
            const check = canConnectPorts(
              graph,
              drag.anchorNodeId,
              drag.anchorPortId,
              hit.nodeId,
              hit.portId,
              values,
              catalog,
            )
            if (check.ok) {
              host.clearWireNotice()
              if (!check.noop) {
                host.onConnectPorts(
                  drag.anchorNodeId,
                  drag.anchorPortId,
                  hit.nodeId,
                  hit.portId,
                )
                host.announce('Connected blocks')
              }
            } else {
              const bridgeSteps = bridgeStepsBetween(
                graph,
                values,
                catalog,
                host.hasInsertBridge(),
                drag.anchorNodeId,
                drag.anchorPortId,
                hit.nodeId,
                hit.portId,
              )
              if (bridgeSteps) {
                host.clearWireNotice()
                const anchorEl =
                  surface.querySelector<HTMLElement>(
                    `[data-port-node-id="${CSS.escape(hit.nodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(hit.portId)}"]`,
                  ) ?? surface
                host.openBridgePalette(
                  drag.anchorNodeId,
                  drag.anchorPortId,
                  hit.nodeId,
                  hit.portId,
                  bridgeSteps,
                  anchorEl,
                )
              } else {
                host.showWireNotice(
                  sharedBridgeBlockReason(
                    graph,
                    values,
                    drag.anchorNodeId,
                    drag.anchorPortId,
                    hit.nodeId,
                    hit.portId,
                  ) ?? check.reason,
                )
              }
            }
          } else if (
            host.hasCreateDropNode() &&
            Math.hypot(
              event.clientX - drag.startClientX,
              event.clientY - drag.startClientY,
            ) >= 12
          ) {
            // Pull-to-create: dragged an output wire into empty canvas space -> open contextual block creator
            host.openWireDropPalette(drag, dropCanvas, {
              left: event.clientX,
              top: event.clientY,
              bottom: event.clientY,
              right: event.clientX,
            })
          }
        } else {
          // Reverse drag from any input port (`data`, `bool`, or `exec`)
          const hit =
            findPortAt(
              layout,
              viewport,
              'out',
              event.clientX,
              event.clientY,
              dropCanvas,
              event.target,
            ) ?? drag.hoverTarget
          if (hit) {
            const check = canConnectPorts(
              graph,
              hit.nodeId,
              hit.portId,
              drag.anchorNodeId,
              drag.anchorPortId,
              values,
              catalog,
            )
            if (check.ok) {
              host.clearWireNotice()
              if (!check.noop) {
                host.onConnectPorts(
                  hit.nodeId,
                  hit.portId,
                  drag.anchorNodeId,
                  drag.anchorPortId,
                )
                host.announce('Connected blocks')
              }
            } else {
              host.showWireNotice(check.reason)
            }
          } else if (
            Math.hypot(
              event.clientX - drag.startClientX,
              event.clientY - drag.startClientY,
            ) >= 12
          ) {
            if (drag.portKind === 'data') {
              // Pull-to-spawn: dropped data input wire in empty canvas space -> open searchable `Connect a value` popover
              const triggerEl =
                surface.querySelector<HTMLElement>(
                  `[data-port-node-id="${CSS.escape(drag.anchorNodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(drag.anchorPortId)}"]`,
                ) ?? surface
              host.openPulledValuePicker(
                {
                  nodeId: drag.anchorNodeId,
                  portId: drag.anchorPortId,
                  dropPos: snapToFlowGrid({
                    x: dropCanvas.x - VALUE_NODE_WIDTH,
                    y: dropCanvas.y - VALUE_NODE_HEIGHT / 2,
                  }),
                  anchorRect: {
                    left: event.clientX,
                    top: event.clientY,
                    bottom: event.clientY,
                    right: event.clientX,
                  },
                  ghostWire: {
                    anchorCanvas: drag.anchorCanvas,
                    dropCanvas,
                    valueTypeName: drag.portValueTypeName,
                  },
                },
                triggerEl,
              )
            } else if (host.hasCreateDropNode()) {
              // Pull-to-create: dropped bool/exec input wire in empty canvas space -> open contextual block creator
              host.openWireDropPalette(drag, dropCanvas, {
                left: event.clientX,
                top: event.clientY,
                bottom: event.clientY,
                right: event.clientX,
              })
            }
          }
        }
      }
      return
    }

    const draggingNode = host.getDraggingNode()
    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      const wasMoved = draggingNode.moved
      const nodeId = draggingNode.nodeId
      host.setDraggingNode(null)
      if (wasMoved) {
        suppressCanvasClick = true
        host.onMoveNodeEnd?.(nodeId)
        host.announce('Node position updated')
        releasePointer(event.pointerId)
      }
      return
    }

    if (
      host.getPanning() &&
      panStart &&
      panStart.pointerId === event.pointerId
    ) {
      if (panStart.moved) suppressCanvasClick = true
      host.setPanning(false)
      panStart = null
      releasePointer(event.pointerId)
    }
  }

  function handleSurfaceClick(): void {
    if (suppressCanvasClick) {
      suppressCanvasClick = false
      return
    }
    if (host.getPendingConnect()) {
      host.setPendingConnect(null)
      return
    }
    if (!host.getDraggingNode()?.moved && !host.getWireDrag()?.moved) {
      host.onSelect(null)
    }
  }

  function cancelUnmovedPointer(pointerId: number): void {
    const drag = host.getDraggingNode()
    if (drag?.pointerId === pointerId && !drag.moved) {
      host.setDraggingNode(null)
    }
    const wire = host.getWireDrag()
    if (wire?.pointerId === pointerId && !wire.moved) {
      host.setWireDrag(null)
    }
  }

  function cancelUnmovedNodeDrag(): void {
    const drag = host.getDraggingNode()
    if (drag && !drag.moved) {
      host.setDraggingNode(null)
    }
  }

  function handleWindowKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented) return
    if (event.key === 'Escape') {
      if (
        (event.target instanceof HTMLElement &&
          event.target.closest('dialog')) ||
        document.querySelector('dialog[open]')
      ) {
        return
      }
      if (host.isPaletteOpen()) {
        event.preventDefault()
        host.closePalette(true)
        return
      }
      if (host.isValuePickerOpen()) {
        event.preventDefault()
        host.closeValuePicker(true)
        return
      }
      if (host.getPendingConnect() || host.getWireDrag()) {
        event.preventDefault()
        host.setPendingConnect(null)
        host.setWireDrag(null)
        host.announce('Connection cancelled')
        return
      }
      if (host.getTouchDeleteNodeId()) {
        event.preventDefault()
        host.setTouchDeleteNodeId(null)
        return
      }
      if (host.getSelectedNodeId() && !isEditableCanvasTarget(event.target)) {
        event.preventDefault()
        host.onSelect(null)
        return
      }
      if (host.isInMapScope?.() && !isEditableCanvasTarget(event.target)) {
        event.preventDefault()
        host.onCloseMap?.()
        return
      }
      return
    }

    if (event.altKey) return
    if (event.ctrlKey || event.metaKey) {
      if (
        host.isPaletteOpen() ||
        host.isValuePickerOpen() ||
        isEditableCanvasTarget(event.target)
      )
        return
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomStep(1)
      } else if (event.key === '-') {
        event.preventDefault()
        zoomStep(-1)
      } else if (event.key === '0') {
        event.preventDefault()
        resetZoom()
      }
      return
    }
    if (host.isPaletteOpen() || host.isValuePickerOpen()) return
    if (isEditableCanvasTarget(event.target)) return

    // Space+drag pan (skip when focus is on interactive buttons/links/gridcells so keyboard activation works)
    if (event.key === ' ' || event.code === 'Space') {
      if (
        !(event.target instanceof HTMLElement) ||
        !event.target.closest(
          'button, a, summary, [role="gridcell"], [role="button"], [role="option"], [role="tab"]',
        )
      ) {
        host.setSpaceHeld(true)
        event.preventDefault()
      }
      return
    }

    const key = event.key.toLowerCase()
    if (key === 'f') {
      event.preventDefault()
      host.onFit()
      return
    }
    if (key === 't' && host.canEdit()) {
      event.preventDefault()
      host.onTidy()
      return
    }
    if (event.key === '+' || event.key === '=') {
      // Note: on a focused gridcell, '+' opens inline add palette via handleNodeKeyDown
      if (
        event.key === '+' &&
        event.target instanceof HTMLElement &&
        event.target.matches('[role="gridcell"]')
      ) {
        return
      }
      event.preventDefault()
      zoomStep(1)
      return
    }
    if (event.key === '-') {
      event.preventDefault()
      zoomStep(-1)
      return
    }
    if (event.key === '0') {
      event.preventDefault()
      resetZoom()
      return
    }

    if (!host.canEdit()) return

    if (event.key === 'Delete' || event.key === 'Backspace') {
      const selectedNodeId = host.getSelectedNodeId()
      if (selectedNodeId) {
        const graph = host.getGraph()
        const targetNode = graph.nodes[selectedNodeId]
        if (targetNode && isDeletableNode(graph, targetNode)) {
          event.preventDefault()
          host.onRemoveNode(selectedNodeId)
        }
      }
      return
    }

    const isFormula = host.isFormula()
    const inMapScope = host.isInMapScope?.() ?? false
    const atNodeLimit = host.atNodeLimit()

    if (key === 'a') {
      if (!atNodeLimit) {
        event.preventDefault()
        host.openAddMenu?.()
      }
      return
    }

    if (event.key === '1') {
      if (!isFormula && !inMapScope && !atNodeLimit) {
        event.preventDefault()
        host.openFilteredPalette('trigger')
      }
    } else if (event.key === '2') {
      if (!atNodeLimit) {
        event.preventDefault()
        host.openFilteredPalette('value')
      }
    } else if (event.key === '3') {
      if (!(isFormula && !inMapScope) && !atNodeLimit) {
        event.preventDefault()
        host.onAddStep('condition')
      }
    } else if (event.key === '4') {
      if (!(isFormula && !inMapScope) && !atNodeLimit) {
        event.preventDefault()
        host.onAddStep('logic_gate')
      }
    } else if (event.key === '5') {
      if (!atNodeLimit) {
        event.preventDefault()
        host.openFilteredPalette('transform')
      }
    } else if (event.key === '6') {
      if (!inMapScope && !atNodeLimit) {
        event.preventDefault()
        host.openFilteredPalette('action')
      }
    }
  }

  function handleWindowKeyUp(event: KeyboardEvent): void {
    if (event.key === ' ' || event.code === 'Space') host.setSpaceHeld(false)
  }

  function handleWindowBlur(): void {
    host.setSpaceHeld(false)
  }

  return {
    moveView,
    zoomStep,
    resetZoom,
    wheel,
    twoFingers,
    handleAuxClick,
    handleSurfacePointerDown,
    handleNodeDragStart,
    handlePortPointerDown,
    handlePortClick,
    handlePointerMove,
    handlePointerUp,
    handlePointerLeave,
    handleSurfaceClick,
    cancelUnmovedPointer,
    cancelUnmovedNodeDrag,
    handleWindowKeyDown,
    handleWindowKeyUp,
    handleWindowBlur,
  }
}
