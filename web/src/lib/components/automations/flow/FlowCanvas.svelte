<!--
  @component
  Postman Flows-style interactive pan/zoom Visual Automation Flow Canvas v2
  (DR-0076, FR-AUTO-229–FR-AUTO-236):
  - Unified trigger-centric canvas (ZERO "Rule 1 / Rule 2 / + Add rule" chrome)
  - Far-left Value Source blocks, atomic Conditions, explicit AND/OR/NOT Logic
    Gates, Transforms, For-Each containers, and Actions with exact named ports
  - Interactive drag-to-connect & click/keyboard-to-connect with live rubber-band
    Bezier wire, compatible port highlighting (`canConnectPorts`), and rejection reasons
  - Bidirectional type-constrained `+` splicing on every eligible wire (`insertableStepsBetween`)
  - Floating bottom Zoom/Fit/Tidy controls + Block Add Bar (`+ Trigger`, `+ Value`,
    `+ Condition`, `+ AND / OR`, `+ Transform`, `+ Action`, `+ Loop`)
  - Zero accidental text selection during canvas pan, node drag, or wire drag
  - FR-AUTO-235 real-time Flow Awareness (pointers, multi-user selection rings, Follow)
-->
<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { announceStatus } from '@/lib/app/notices.svelte'
  import type {
    AwarenessFlowPointer,
    AwarenessFlowSelection,
    AwarenessFlowView,
  } from '@/lib/collab/awareness'
  import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import {
    type AutomationProblem,
    scheduleDescription,
    scheduleTrigger,
    typeLabel,
  } from '@/lib/models/automations'
  import {
    followViewport,
    type Point,
    type Rect,
    revealViewport,
    stepZoom,
    toCanvasPoint,
    type Viewport,
    viewOf,
    zoomAt,
  } from '@/lib/models/canvas'
  import {
    type AddableNodeKind,
    type ConditionOperator,
    canConnectPorts,
    type FlowGraph,
    type FlowLane,
    type FlowNode,
    type InsertableStep,
    insertableStepsBetween,
    insertableStepsForTypes,
    isLoopReadOnly,
    isSharedTriggerBranch,
    MAX_RULES,
    type NodePort,
    type NodePosition,
    nodeSummary,
    type PortConnectionCheck,
    type PortKind,
    resolveValueRefType,
    type ValueRef,
    valueRefLabel,
  } from '@/lib/models/flowGraph'
  import {
    cubicBezierPath,
    type FlowLayout,
    NODE_HEIGHT,
    NODE_PORT_Y,
    NODE_WIDTH,
  } from '@/lib/models/flowLayout'
  import FlowEdgeSvg, {
    type FlowDraftWire,
    type FlowEdgeRenderItem,
  } from './FlowEdgeSvg.svelte'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'
  import FlowLoopContainer from './FlowLoopContainer.svelte'
  import FlowNodeCard, {
    type FlowCardCategory,
    type FlowPortVisualState,
    type FlowRemoteSelector,
  } from './FlowNodeCard.svelte'
  import FlowNodePalette, { buildPaletteOptions } from './FlowNodePalette.svelte'

  interface PaletteTarget {
    laneIndex: number
    parentLoopId?: string
    afterNodeId?: string
    filterKinds?: readonly AddableNodeKind[]
  }

  interface Props {
    graph: FlowGraph
    layout: FlowLayout
    values: ExpressionValues
    catalog: PluginCatalog | null
    problemsByNode: Readonly<Record<string, AutomationProblem[]>>
    collisionNodeIds: ReadonlySet<string>
    selectedNodeId: string | null
    canEdit: boolean
    /** FR-AUTO-235: remote collaborators' live pointers, selections, and followed view. */
    remotePointers?: readonly AwarenessFlowPointer[]
    remoteSelections?: readonly AwarenessFlowSelection[]
    followed?: AwarenessFlowView | null
    onselect: (nodeId: string | null) => void
    onaddstep: (target: { laneIndex: number; parentLoopId?: string; afterNodeId?: string }, kind: AddableNodeKind) => void
    onaddtrigger: () => void
    oninsertstep: (edgeId: string, step: InsertableStep) => void
    oninsertbridge?: (
      fromNodeId: string,
      toNodeId: string,
      operator: ConditionOperator,
    ) => void
    onconnectports: (
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
    ) => void
    ondisconnectedge: (edgeId: string) => void
    onremovenode: (nodeId: string) => void
    onmovenode: (nodeId: string, pos: NodePosition) => void
    ontidy: () => void
    onpointer?: (point: { x: number; y: number } | null) => void
    onview?: (view: { x: number; y: number; zoom: number } | null) => void
    onstopfollow?: () => void
  }

  let {
    graph,
    layout,
    values,
    catalog,
    problemsByNode,
    collisionNodeIds,
    selectedNodeId,
    canEdit,
    remotePointers = [],
    remoteSelections = [],
    followed = null,
    onselect,
    onaddstep,
    onaddtrigger,
    oninsertstep,
    oninsertbridge,
    onconnectports,
    ondisconnectedge,
    onremovenode,
    onmovenode,
    ontidy,
    onpointer,
    onview,
    onstopfollow,
  }: Props = $props()

  let surface = $state<HTMLDivElement | null>(null)
  let toolbarEl = $state<HTMLDivElement | null>(null)
  let blockBarEl = $state<HTMLDivElement | null>(null)
  let surfaceSize = $state({ width: 960, height: 560 })
  let viewport = $state<Viewport>({ x: 32, y: 40, zoom: 1 })
  let hasInitialFit = false

  let panning = $state(false)
  let panStart: {
    pointerId: number
    clientX: number
    clientY: number
    x: number
    y: number
    moved: boolean
  } | null = null
  let suppressCanvasClick = false

  let draggingNode = $state<{
    nodeId: string
    pointerId: number
    startClientX: number
    startClientY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)

  // Interactive drag-to-connect state
  let wireDrag = $state<{
    fromNodeId: string
    fromPortId: string
    portKind: PortKind
    pointerId: number
    startClientX: number
    startClientY: number
    fromCanvas: Point
    currentCanvas: Point
    moved: boolean
    hoverTarget: {
      nodeId: string
      portId: string
      snapCanvas: Point
      check: PortConnectionCheck
    } | null
  } | null>(null)

  // Keyboard & single-click port connection state (`drag` guide: single-pointer alternative)
  let pendingConnect = $state<{
    fromNodeId: string
    fromPortId: string
    portKind: PortKind
  } | null>(null)

  let wireNotice = $state<string | null>(null)
  let wireNoticeTimer: ReturnType<typeof setTimeout> | null = null

  let hoveredNodeId = $state<string | null>(null)
  let focusedNodeId = $state<string | null>(null)
  let lastSelectedId = untrack(() => selectedNodeId)
  let lastNodeCount = untrack(() => Object.keys(graph.nodes).length)

  function clearTextSelection(): void {
    if (typeof window === 'undefined') return
    const sel = window.getSelection?.()
    if (sel && !sel.isCollapsed) sel.removeAllRanges()
  }

  function capturePointer(pointerId: number): void {
    try {
      surface?.setPointerCapture?.(pointerId)
    } catch {
      // Synthetic PointerEvents or released pointers throw NotFoundError in Chromium.
    }
  }

  function releasePointer(pointerId: number): void {
    try {
      if (surface?.hasPointerCapture?.(pointerId)) {
        surface.releasePointerCapture(pointerId)
      }
    } catch {
      // Capture may already have been lost.
    }
  }

  function showWireNotice(message: string): void {
    wireNotice = message
    announceStatus(message)
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    wireNoticeTimer = setTimeout(() => {
      wireNotice = null
    }, 4500)
  }

  const activeLaneIndex = $derived.by(() => {
    const sel = selectedNodeId ? graph.nodes[selectedNodeId] : undefined
    if (sel && graph.lanes[sel.laneIndex]) return sel.laneIndex
    return 0
  })

  const remoteSelectorsByNode = $derived.by(() => {
    const map = new Map<string, FlowRemoteSelector[]>()
    for (const sel of remoteSelections) {
      const entry: FlowRemoteSelector = {
        clientId: sel.clientId,
        name: sel.name,
        color: sel.color,
        avatar: sel.avatar,
      }
      for (const nodeId of sel.nodeIds) {
        const list = map.get(nodeId)
        if (list) list.push(entry)
        else map.set(nodeId, [entry])
      }
    }
    return map
  })

  // + Add Step / Wire Splice / Data->Bool Bridge popover state
  let paletteOpen = $state(false)
  let paletteTarget = $state<PaletteTarget | null>(null)
  let paletteSpliceEdgeId = $state<string | null>(null)
  let paletteBridge = $state<{
    fromNodeId: string
    toNodeId: string
    steps: readonly InsertableStep[]
  } | null>(null)
  let paletteAnchor = $state<{ left: number; top: number; bottom: number; right: number } | null>(
    null,
  )
  let paletteTriggerEl: HTMLElement | null = null

  function isTriggerSpecificValueRef(ref: ValueRef): boolean {
    if (ref.kind === 'page_value') return Boolean(ref.of)
    if (ref.kind === 'item_field') return Boolean(ref.old)
    return false
  }

  /**
   * Returns type-checked Condition operators when wiring a data-producing block
   * (`value_source` / `transform`) into a boolean input (`logic_gate` `in:*` or
   * `Action 0` `gate`), respecting `FR-AUTO-236` shared-trigger branch gating.
   */
  function bridgeStepsBetween(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): InsertableStep[] | null {
    if (!oninsertbridge || fromNodeId === toNodeId) return null
    const fromNode = graph.nodes[fromNodeId]
    const toNode = graph.nodes[toNodeId]
    if (!fromNode || !toNode || fromNode.laneIndex !== toNode.laneIndex) return null
    const lane = graph.lanes[toNode.laneIndex]
    if (!lane || lane.isFormula) return null
    if (fromNode.parentLoopId || toNode.parentLoopId) return null

    let srcRef: ValueRef | null = null
    if (fromNode.kind === 'value_source' && fromPortId === 'out') {
      srcRef = fromNode.ref
    } else if (fromNode.kind === 'transform' && fromPortId === 'out') {
      srcRef = { kind: 'transform_output', nodeId: fromNode.id }
    } else {
      return null
    }

    // Never bridge trigger-specific outputs on a shared-trigger branch (FR-AUTO-236).
    if (isSharedTriggerBranch(graph, toNodeId) && isTriggerSpecificValueRef(srcRef)) {
      return null
    }

    const isValidBoolTarget =
      (toNode.kind === 'logic_gate' &&
        (toPortId === 'in:add' || /^in:\d+$/.test(toPortId)) &&
        !(toNode.op === 'not' && toPortId === 'in:add' && toNode.inputs.length >= 1)) ||
      (lane.actionNodeIds[0] === toNodeId && toPortId === 'gate')
    if (!isValidBoolTarget) return null

    const sourceType = resolveValueRefType(srcRef, graph, values, catalog)
    const steps = insertableStepsForTypes(sourceType, { type: 'boolean' }, {
      targetPortKind: 'bool',
      laneIsFormula: lane.isFormula,
      inLoop: Boolean(toNode.parentLoopId),
      values,
      sourceRef: srcRef,
      graph,
      targetNode: toNode,
      targetPortId: toPortId,
    })
    return steps.length > 0 ? steps : null
  }

  const activeFocusId = $derived.by(() => {
    if (focusedNodeId && graph.nodes[focusedNodeId]) return focusedNodeId
    if (selectedNodeId && graph.nodes[selectedNodeId]) return selectedNodeId
    return graph.lanes[0]?.triggerNodeId ?? null
  })

  const highlightedNodeId = $derived(hoveredNodeId ?? selectedNodeId ?? activeFocusId)

  const paletteOptions = $derived(
    paletteTarget
      ? buildPaletteOptions(
          graph,
          paletteTarget.laneIndex,
          paletteTarget.parentLoopId,
          catalog,
          paletteTarget.filterKinds,
        )
      : [],
  )

  const paletteSpliceSteps = $derived<readonly InsertableStep[] | null>(
    paletteBridge
      ? paletteBridge.steps
      : paletteSpliceEdgeId
        ? insertableStepsBetween(graph, paletteSpliceEdgeId, values, catalog)
        : null,
  )

  // Compute port highlight states across all nodes while dragging or keyboard-connecting a wire
  const activeConnectSource = $derived(
    wireDrag
      ? { fromNodeId: wireDrag.fromNodeId, fromPortId: wireDrag.fromPortId }
      : pendingConnect
        ? { fromNodeId: pendingConnect.fromNodeId, fromPortId: pendingConnect.fromPortId }
        : null,
  )

  const portStatesByNode = $derived.by(() => {
    const byNode: Record<string, Record<string, FlowPortVisualState>> = {}
    const src = activeConnectSource
    if (!src) return byNode

    byNode[src.fromNodeId] = { [`out:${src.fromPortId}`]: 'active' }
    for (const [nodeId, rect] of Object.entries(layout.nodes)) {
      for (const port of rect.ports) {
        if (port.side !== 'in') continue
        const check = canConnectPorts(
          graph,
          src.fromNodeId,
          src.fromPortId,
          nodeId,
          port.id,
          values,
          catalog,
        )
        const bridgeable =
          !check.ok &&
          bridgeStepsBetween(src.fromNodeId, src.fromPortId, nodeId, port.id) !== null
        let map = byNode[nodeId]
        if (!map) {
          map = {}
          byNode[nodeId] = map
        }
        map[`in:${port.id}`] = check.ok || bridgeable ? 'compatible' : 'incompatible'
      }
    }
    return byNode
  })

  const draftWire = $derived.by<FlowDraftWire | null>(() => {
    if (!wireDrag?.moved) return null
    const targetPoint =
      wireDrag.hoverTarget?.check.ok
        ? wireDrag.hoverTarget.snapCanvas
        : wireDrag.currentCanvas
    const { d } = cubicBezierPath(wireDrag.fromCanvas, targetPoint)
    const incompatible = Boolean(wireDrag.hoverTarget && !wireDrag.hoverTarget.check.ok)
    const feedback =
      wireDrag.hoverTarget && !wireDrag.hoverTarget.check.ok
        ? {
            x: wireDrag.currentCanvas.x,
            y: wireDrag.currentCanvas.y - 24,
            text: wireDrag.hoverTarget.check.reason,
          }
        : undefined
    return {
      d,
      kind: wireDrag.portKind,
      incompatible,
      feedback,
    }
  })

  function edgeEndLabel(node: FlowNode | undefined): string {
    if (!node) return 'block'
    if (node.kind === 'value_source') return valueRefLabel(node.ref, values, graph)
    if (node.kind === 'logic_gate') {
      return node.op === 'and'
        ? 'Match All (AND)'
        : node.op === 'or'
          ? 'Match Any (OR)'
          : 'NOT'
    }
    return nodeTitle(node)
  }

  const renderEdges = $derived.by((): FlowEdgeRenderItem[] =>
    layout.edges.map((laid) => {
      const fromNode = graph.nodes[laid.edge.fromNodeId]
      const toNode = graph.nodes[laid.edge.toNodeId]
      const steps = canEdit
        ? insertableStepsBetween(graph, laid.edge.id, values, catalog)
        : []
      const fromName = edgeEndLabel(fromNode)
      const toName = edgeEndLabel(toNode)
      return {
        id: laid.edge.id,
        kind: laid.edge.kind,
        fromId: laid.edge.fromNodeId,
        fromPortId: laid.fromPortId,
        toId: laid.edge.toNodeId,
        toPortId: laid.toPortId,
        path: laid.d,
        midX: laid.mid.x,
        midY: laid.mid.y,
        label: laid.edge.dataType ?? laid.edge.label,
        valueTypeName: laid.edge.valueType?.type,
        insertable: steps.length > 0,
        insertAriaLabel: `Insert step between ${fromName} and ${toName}`,
        disconnectable: Boolean(laid.edge.disconnectable),
        disconnectAriaLabel: `Disconnect ${fromName} from ${toName}`,
      }
    }),
  )

  function wireToolbarRoving(bar: HTMLDivElement): () => void {
    const getItems = () =>
      [...bar.querySelectorAll<HTMLButtonElement>('button')].filter(
        (b) => b.getAttribute('aria-hidden') !== 'true',
      )
    const items = getItems()
    items.forEach((btn, idx) => {
      btn.tabIndex = idx === 0 ? 0 : -1
    })
    const onFocusIn = (event: FocusEvent) => {
      const list = getItems()
      const target = event.target as HTMLButtonElement | null
      if (target && list.includes(target)) {
        for (const btn of list) btn.tabIndex = btn === target ? 0 : -1
      }
    }
    const onBarKeyDown = (event: KeyboardEvent) => {
      const list = getItems()
      if (list.length === 0) return
      const idx = list.indexOf(document.activeElement as HTMLButtonElement)
      if (idx === -1) return
      const rtl = getComputedStyle(bar).direction === 'rtl'
      let next = -1
      if (event.key === 'ArrowRight') next = (idx + (rtl ? -1 : 1) + list.length) % list.length
      else if (event.key === 'ArrowLeft')
        next = (idx + (rtl ? 1 : -1) + list.length) % list.length
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = list.length - 1
      if (next >= 0) {
        event.preventDefault()
        list.forEach((btn, i) => {
          btn.tabIndex = i === next ? 0 : -1
        })
        list[next]?.focus()
      }
    }
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('keydown', onBarKeyDown)
    return () => {
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('keydown', onBarKeyDown)
    }
  }

  onMount(() => {
    if (!surface) return
    const updateSize = () => {
      if (!surface) return
      const rect = surface.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        surfaceSize = { width: rect.width, height: rect.height }
        if (!hasInitialFit) {
          hasInitialFit = true
          if (!followed) fitToView()
        }
      }
    }
    updateSize()
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSize) : null
    observer?.observe(surface)

    // toolbar guide: roving-tabindex fallback only when native focusgroup is unsupported.
    const cleanups: Array<() => void> = []
    if (!('focusGroup' in HTMLElement.prototype)) {
      if (toolbarEl) cleanups.push(wireToolbarRoving(toolbarEl))
      if (blockBarEl) cleanups.push(wireToolbarRoving(blockBarEl))
    }

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (pendingConnect || wireDrag)) {
        event.preventDefault()
        pendingConnect = null
        wireDrag = null
        announceStatus('Connection cancelled')
      }
    }
    document.addEventListener('keydown', onWindowKeyDown)

    return () => {
      observer?.disconnect()
      for (const cleanup of cleanups) cleanup()
      document.removeEventListener('keydown', onWindowKeyDown)
    }
  })

  // FR-AUTO-235: publish the local flow canvas viewport for teammates / Follow.
  $effect(() => {
    const report = onview
    if (!report) return
    const size = surfaceSize
    if (size.width <= 0 || size.height <= 0) return
    const view = viewOf(viewport, size)
    untrack(() => report(view))
  })

  // FR-AUTO-235: mirror CanvasBlock Follow — glide to the followed collaborator's view.
  $effect(() => {
    const target = followed
    if (!target) return
    const size = surfaceSize
    untrack(() => {
      viewport = followViewport(target, size)
    })
  })

  // Clear any stale click-to-connect state whenever graph topology changes (e.g. removing
  // a converging trigger or disconnecting/adding blocks) so subsequent port clicks start fresh.
  const graphTopologyKey = $derived(
    `${Object.keys(graph.nodes).join(',')}|${graph.edges.map((e) => e.id).join(',')}`,
  )
  let lastTopologyKey = $state<string | null>(null)
  $effect(() => {
    const key = graphTopologyKey
    if (lastTopologyKey !== null && lastTopologyKey !== key) {
      pendingConnect = null
    }
    lastTopologyKey = key
  })

  function handleRemoveNode(nodeId: string): void {
    pendingConnect = null
    onremovenode(nodeId)
  }

  // Keep newly selected or added nodes unobstructed when the docked inspector opens or widens the flow.
  $effect(() => {
    const sel = selectedNodeId
    const nodeCount = Object.keys(graph.nodes).length
    const changedSelection = sel !== lastSelectedId
    const addedNode = nodeCount > lastNodeCount
    lastSelectedId = sel
    lastNodeCount = nodeCount
    if (!sel || (!changedSelection && !addedNode) || followed || draggingNode) return
    void tick().then(() => {
      if (!surface || followed || draggingNode) return
      const box = surface.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        surfaceSize = { width: box.width, height: box.height }
      }
      const rect = layout.nodes[sel]
      if (!rect) return
      ensureNodeVisible(
        {
          x: rect.x,
          y: rect.y - 20,
          width: rect.width,
          height: rect.height + 20,
        },
        false,
      )
    })
  })

  onDestroy(() => {
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    onpointer?.(null)
    onview?.(null)
  })

  function moveView(next: Viewport): void {
    if (followed) onstopfollow?.()
    viewport = next
  }

  /** Bounding box covering all nodes plus trailing `+ Add step` controls and bottom bar clearance. */
  function canvasContentBounds(): Rect {
    const base = layout.bounds
    const minX = base.x
    const minY = base.y - 16
    let maxX = base.x + base.width
    const maxY = base.y + base.height + 72
    if (canEdit) {
      for (const lane of graph.lanes) {
        const trailing = trailingAddPos(lane)
        maxX = Math.max(maxX, trailing.x + 120)
      }
    }
    return {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    }
  }

  export function fitToView(): void {
    viewport = revealViewport({ x: 0, y: 0, zoom: 1 }, canvasContentBounds(), surfaceSize, 32, 24)
  }

  function handleFitClick(): void {
    if (followed) onstopfollow?.()
    fitToView()
  }

  function zoomStep(direction: 1 | -1): void {
    const center = { x: surfaceSize.width / 2, y: surfaceSize.height / 2 }
    const nextZoom = stepZoom(viewport.zoom, direction)
    moveView(zoomAt(viewport, center, nextZoom))
    announceStatus(`Zoom ${Math.round(viewport.zoom * 100)}%`)
  }

  function handleTidy(): void {
    if (followed) onstopfollow?.()
    ontidy()
    void tick().then(() => {
      fitToView()
      announceStatus('Flow layout tidied')
    })
  }

  function handleWheel(event: WheelEvent): void {
    if (!surface) return
    event.preventDefault()
    if (event.ctrlKey || event.metaKey) {
      const rect = surface.getBoundingClientRect()
      const screen = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
      moveView(zoomAt(viewport, screen, viewport.zoom * factor))
    } else {
      moveView({
        ...viewport,
        x: viewport.x - event.deltaX,
        y: viewport.y - event.deltaY,
      })
    }
  }

  function handleSurfacePointerDown(event: PointerEvent): void {
    suppressCanvasClick = false
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (
      target.closest(
        '.flow-node, .flow-loop-container, .flow-port, button, .flow-canvas-bottom-bar',
      )
    ) {
      return
    }
    clearTextSelection()
    panning = true
    panStart = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      x: viewport.x,
      y: viewport.y,
      moved: false,
    }
    capturePointer(event.pointerId)
  }

  function handleNodeDragStart(nodeId: string, event: PointerEvent): void {
    suppressCanvasClick = false
    if (!canEdit || event.button !== 0) return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    event.stopPropagation()
    draggingNode = {
      nodeId,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: rect.x,
      originY: rect.y,
      moved: false,
    }
  }

  function findInputPortAt(
    clientX: number,
    clientY: number,
    canvasPoint: Point,
    eventTarget?: EventTarget | null,
  ): { nodeId: string; portId: string; snapCanvas: Point } | null {
    // 1. Direct DOM hit via event target or elementFromPoint
    const directEl =
      eventTarget instanceof HTMLElement
        ? eventTarget.closest<HTMLElement>('.flow-port-in')
        : null
    const domHit =
      directEl ??
      (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('.flow-port-in')
        : null)
    if (domHit?.dataset.portNodeId && domHit.dataset.portId) {
      const nodeId = domHit.dataset.portNodeId
      const portId = domHit.dataset.portId
      const rect = layout.nodes[nodeId]
      const port = rect?.ports.find((p) => p.side === 'in' && p.id === portId)
      if (rect && port) {
        return {
          nodeId,
          portId,
          snapCanvas: { x: rect.x, y: rect.y + port.offsetY },
        }
      }
    }

    // 2. Magnetic radius hit in canvas coordinates (26px)
    let best: { nodeId: string; portId: string; snapCanvas: Point; dist: number } | null = null
    const radius = 26 / Math.max(0.5, viewport.zoom)
    for (const [nodeId, rect] of Object.entries(layout.nodes)) {
      for (const port of rect.ports) {
        if (port.side !== 'in') continue
        const px = rect.x
        const py = rect.y + port.offsetY
        const dist = Math.hypot(canvasPoint.x - px, canvasPoint.y - py)
        if (dist <= radius && (!best || dist < best.dist)) {
          best = { nodeId, portId: port.id, snapCanvas: { x: px, y: py }, dist }
        }
      }
    }
    return best ? { nodeId: best.nodeId, portId: best.portId, snapCanvas: best.snapCanvas } : null
  }

  function handlePortPointerDown(nodeId: string, port: NodePort, event: PointerEvent): void {
    if (!canEdit || event.button !== 0) return
    if (port.side !== 'out') return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    const fromCanvas: Point = { x: rect.x + rect.width, y: rect.y + port.offsetY }
    wireDrag = {
      fromNodeId: nodeId,
      fromPortId: port.id,
      portKind: port.kind,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      fromCanvas,
      currentCanvas: fromCanvas,
      moved: false,
      hoverTarget: null,
    }
    capturePointer(event.pointerId)
  }

  function handlePortClick(nodeId: string, port: NodePort, event: MouseEvent): void {
    if (!canEdit) return
    if (suppressCanvasClick) {
      suppressCanvasClick = false
      return
    }
    if (port.side === 'out') {
      if (
        pendingConnect &&
        pendingConnect.fromNodeId === nodeId &&
        pendingConnect.fromPortId === port.id
      ) {
        pendingConnect = null
        announceStatus('Connection cancelled')
      } else {
        pendingConnect = { fromNodeId: nodeId, fromPortId: port.id, portKind: port.kind }
        announceStatus(
          `Connecting from ${port.label}. Choose a highlighted input port or press Escape to cancel.`,
        )
      }
      return
    }
    // Clicking an input port while `pendingConnect` is active completes, bridges, or rejects the wire
    if (pendingConnect) {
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
        onconnectports(pendingConnect.fromNodeId, pendingConnect.fromPortId, nodeId, port.id)
        pendingConnect = null
        wireNotice = null
        announceStatus('Connected blocks')
        return
      }
      const bridgeSteps = bridgeStepsBetween(
        pendingConnect.fromNodeId,
        pendingConnect.fromPortId,
        nodeId,
        port.id,
      )
      if (bridgeSteps) {
        const fromNodeId = pendingConnect.fromNodeId
        pendingConnect = null
        wireNotice = null
        openBridgePalette(
          fromNodeId,
          nodeId,
          bridgeSteps,
          event.currentTarget as HTMLElement,
        )
        return
      }
      showWireNotice(check.reason)
    } else {
      onselect(nodeId)
    }
  }

  function reportPointer(event: PointerEvent): void {
    if (!onpointer || !surface) return
    const rect = surface.getBoundingClientRect()
    const point = toCanvasPoint(viewport, {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    })
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return
    onpointer({ x: Math.round(point.x), y: Math.round(point.y) })
  }

  function handlePointerLeave(): void {
    onpointer?.(null)
  }

  function handlePointerMove(event: PointerEvent): void {
    reportPointer(event)
    if (wireDrag && wireDrag.pointerId === event.pointerId && surface) {
      const dx = event.clientX - wireDrag.startClientX
      const dy = event.clientY - wireDrag.startClientY
      if (!wireDrag.moved) {
        if (Math.hypot(dx, dy) < 4) return
        wireDrag.moved = true
        pendingConnect = null
        clearTextSelection()
      }
      const box = surface.getBoundingClientRect()
      const currentCanvas = toCanvasPoint(viewport, {
        x: event.clientX - box.left,
        y: event.clientY - box.top,
      })
      const hit = findInputPortAt(event.clientX, event.clientY, currentCanvas, event.target)
      const hoverTarget = hit
        ? (() => {
            const directCheck = canConnectPorts(
              graph,
              wireDrag.fromNodeId,
              wireDrag.fromPortId,
              hit.nodeId,
              hit.portId,
              values,
              catalog,
            )
            const canBridge =
              !directCheck.ok &&
              bridgeStepsBetween(
                wireDrag.fromNodeId,
                wireDrag.fromPortId,
                hit.nodeId,
                hit.portId,
              ) !== null
            return {
              ...hit,
              check: canBridge ? ({ ok: true } as const) : directCheck,
            }
          })()
        : null
      wireDrag = {
        ...wireDrag,
        currentCanvas,
        hoverTarget,
      }
      return
    }
    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      const dx = event.clientX - draggingNode.startClientX
      const dy = event.clientY - draggingNode.startClientY
      if (!draggingNode.moved) {
        if (Math.hypot(dx, dy) < 4) return
        draggingNode.moved = true
        clearTextSelection()
        capturePointer(event.pointerId)
      }
      const nextX = draggingNode.originX + dx / viewport.zoom
      const nextY = draggingNode.originY + dy / viewport.zoom
      onmovenode(draggingNode.nodeId, { x: nextX, y: nextY })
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
    if (wireDrag && wireDrag.pointerId === event.pointerId) {
      const drag = wireDrag
      wireDrag = null
      releasePointer(event.pointerId)
      if (drag.moved && surface) {
        suppressCanvasClick = true
        const box = surface.getBoundingClientRect()
        const dropCanvas = toCanvasPoint(viewport, {
          x: event.clientX - box.left,
          y: event.clientY - box.top,
        })
        const hit =
          findInputPortAt(event.clientX, event.clientY, dropCanvas, event.target) ??
          drag.hoverTarget
        if (hit) {
          const check = canConnectPorts(
            graph,
            drag.fromNodeId,
            drag.fromPortId,
            hit.nodeId,
            hit.portId,
            values,
            catalog,
          )
          if (check.ok) {
            onconnectports(drag.fromNodeId, drag.fromPortId, hit.nodeId, hit.portId)
            wireNotice = null
            announceStatus('Connected blocks')
          } else {
            const bridgeSteps = bridgeStepsBetween(
              drag.fromNodeId,
              drag.fromPortId,
              hit.nodeId,
              hit.portId,
            )
            if (bridgeSteps) {
              wireNotice = null
              const anchorEl =
                surface.querySelector<HTMLElement>(
                  `[data-port-node-id="${CSS.escape(hit.nodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(hit.portId)}"]`,
                ) ?? surface
              openBridgePalette(drag.fromNodeId, hit.nodeId, bridgeSteps, anchorEl)
            } else {
              showWireNotice(check.reason)
            }
          }
        }
      }
      return
    }
    if (draggingNode && draggingNode.pointerId === event.pointerId) {
      if (draggingNode.moved) {
        suppressCanvasClick = true
        announceStatus('Node position updated')
        releasePointer(event.pointerId)
      }
      draggingNode = null
      return
    }
    if (panning && panStart && panStart.pointerId === event.pointerId) {
      if (panStart.moved) suppressCanvasClick = true
      panning = false
      panStart = null
      releasePointer(event.pointerId)
    }
  }

  function openPalette(target: PaletteTarget, anchorEl: HTMLElement): void {
    if (!canEdit) return
    paletteTriggerEl = anchorEl
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteTarget = target
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function openEdgeSplicePalette(edgeId: string, anchorEl: HTMLElement): void {
    if (!canEdit) return
    paletteTriggerEl = anchorEl
    paletteTarget = null
    paletteBridge = null
    paletteSpliceEdgeId = edgeId
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function openBridgePalette(
    fromNodeId: string,
    toNodeId: string,
    steps: readonly InsertableStep[],
    anchorEl: HTMLElement,
  ): void {
    if (!canEdit) return
    paletteTriggerEl = anchorEl
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteBridge = { fromNodeId, toNodeId, steps }
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function closePalette(restoreFocus = true): void {
    paletteOpen = false
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteBridge = null
    if (restoreFocus && paletteTriggerEl) {
      const el = paletteTriggerEl
      paletteTriggerEl = null
      void tick().then(() => el.focus())
    }
  }

  function handlePaletteSelect(kind: AddableNodeKind): void {
    const target = paletteTarget
    closePalette(false)
    if (!target) return
    onaddstep(
      {
        laneIndex: target.laneIndex,
        parentLoopId: target.parentLoopId,
        afterNodeId: target.afterNodeId,
      },
      kind,
    )
  }

  function handlePaletteSpliceSelect(step: InsertableStep): void {
    const bridge = paletteBridge
    const edgeId = paletteSpliceEdgeId
    closePalette(false)
    if (bridge) {
      const operator = step.preset?.operator
      if (operator && oninsertbridge) {
        oninsertbridge(bridge.fromNodeId, bridge.toNodeId, operator)
      }
      return
    }
    if (!edgeId) return
    oninsertstep(edgeId, step)
  }

  function handleEdgeInsert(edge: FlowEdgeRenderItem, anchor: HTMLElement): void {
    openEdgeSplicePalette(edge.id, anchor)
  }

  function handleEdgeDisconnect(edge: FlowEdgeRenderItem): void {
    ondisconnectedge(edge.id)
  }

  // Spatial keyboard navigation (`spatial-navigation` guide)
  function findSpatialNeighbor(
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

  function ensureNodeVisible(rect: Rect, cancelFollow = true): void {
    const padX = 24
    const padTop = 24
    const padBottom = 76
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

    if (dx !== 0 || dy !== 0) {
      const next: Viewport = {
        ...viewport,
        x: viewport.x + dx,
        y: viewport.y + dy,
      }
      if (cancelFollow) moveView(next)
      else viewport = next
    }
  }

  function focusNodeById(nodeId: string): void {
    focusedNodeId = nodeId
    const rect = layout.nodes[nodeId]
    if (rect) ensureNodeVisible(rect)
    void tick().then(() => {
      surface
        ?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
        ?.focus()
    })
  }

  function isDeletable(node: FlowNode): boolean {
    if (node.kind === 'formula_source') return false
    if (node.kind === 'trigger') {
      const lane = graph.lanes[node.laneIndex]
      return graph.lanes.length > 1 || (lane?.triggerNodeIds.length ?? 0) > 1
    }
    return true
  }

  function handleNodeKeyDown(nodeId: string, event: KeyboardEvent): void {
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp'
    ) {
      const next = findSpatialNeighbor(nodeId, event.key)
      if (!next) return
      event.preventDefault()
      focusNodeById(next)
      return
    }
    if (event.key === '+' && canEdit) {
      const node = graph.nodes[nodeId]
      const el = surface?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
      if (node && el) {
        event.preventDefault()
        openPalette(
          {
            laneIndex: node.laneIndex,
            parentLoopId: node.kind === 'for_each' ? node.id : node.parentLoopId,
            afterNodeId: node.kind === 'for_each' ? undefined : node.id,
          },
          el,
        )
      }
      return
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && canEdit) {
      const node = graph.nodes[nodeId]
      if (node && isDeletable(node)) {
        event.preventDefault()
        const lane = graph.lanes[node.laneIndex]
        handleRemoveNode(nodeId)
        if (lane && lane.triggerNodeId !== nodeId) focusNodeById(lane.triggerNodeId)
      }
    }
  }

  function cardCategory(node: FlowNode): FlowCardCategory {
    switch (node.kind) {
      case 'trigger':
        return 'trigger'
      case 'formula_source':
        return 'formula'
      case 'value_source':
        return 'value_source'
      case 'condition':
        return 'condition'
      case 'logic_gate':
        return 'logic_gate'
      case 'transform':
        return 'transform'
      case 'for_each':
        return 'loop'
      case 'set':
      case 'append':
        return 'action'
      case 'call':
        return 'plugin'
    }
  }

  function cardVariant(node: FlowNode): 'standard' | 'value' | 'gate' {
    if (node.kind === 'value_source') return 'value'
    if (node.kind === 'logic_gate') return 'gate'
    return 'standard'
  }

  function cardIcon(node: FlowNode): FlowIconName {
    switch (node.kind) {
      case 'trigger':
        return node.events.some((e) => e.kind === 'schedule') ? 'schedule' : 'trigger'
      case 'formula_source':
        return 'formula'
      case 'value_source':
        return 'value'
      case 'condition':
        return 'condition'
      case 'logic_gate':
        return 'gate'
      case 'transform':
        return node.config.kind === 'date_calc'
          ? 'schedule'
          : node.config.kind === 'string_op'
            ? 'text'
            : 'transform'
      case 'for_each':
        return 'loop'
      case 'set':
        return 'set'
      case 'append':
        return 'append'
      case 'call':
        return 'plugin'
    }
  }

  function nodeKindLabel(node: FlowNode): string {
    switch (node.kind) {
      case 'trigger':
        return 'Trigger'
      case 'formula_source':
        return 'Formula'
      case 'value_source':
        return 'Value'
      case 'condition':
        return 'Condition'
      case 'logic_gate':
        return node.op.toUpperCase()
      case 'transform':
        return node.config.kind === 'filter_rows'
          ? 'Filter'
          : node.config.kind === 'column_aggregate'
            ? 'Aggregate'
            : node.config.kind === 'math'
              ? 'Math'
              : node.config.kind === 'date_calc'
                ? 'Date'
                : node.config.kind === 'string_op'
                  ? 'Text'
                  : 'Expression'
      case 'for_each':
        return 'For Each'
      case 'set':
        return 'Set Value'
      case 'append':
        return 'Add to List'
      case 'call':
        return 'Plugin Call'
    }
  }

  function nodeTitle(node: FlowNode): string {
    switch (node.kind) {
      case 'trigger': {
        if (node.events.length === 0) return 'Trigger'
        if (node.events.length === 1) {
          const ev = node.events[0]
          if (ev.kind === 'schedule') {
            if (ev.schedule.mode === 'cron') return `Cron ${ev.schedule.cron}`
            return scheduleDescription(ev.schedule)
          }
          if (ev.kind === 'value_change') {
            return `When ${nodeSummary(node, values, graph)}`
          }
          return 'Custom Trigger'
        }
        return 'Trigger'
      }
      case 'formula_source':
        return 'Auto-watched Inputs'
      case 'value_source':
        return valueRefLabel(node.ref, values, graph)
      case 'condition':
        return 'Condition'
      case 'logic_gate':
        return node.op === 'and'
          ? 'Match All'
          : node.op === 'or'
            ? 'Match Any'
            : 'Invert'
      case 'transform':
        return node.label?.trim() || nodeKindLabel(node)
      case 'for_each':
        return `Each ${node.item || 'item'}`
      case 'set':
        return 'Set Value'
      case 'append':
        return 'Add to List'
      case 'call':
        return node.pluginAlias && node.functionName
          ? `${node.pluginAlias}.${node.functionName}`
          : 'Plugin Call'
    }
  }

  function cardSummary(node: FlowNode): string {
    if (node.kind === 'trigger') {
      if (node.events.length === 0) return 'Pick a trigger to start'
      return nodeTitle(node) === 'Trigger' ? nodeSummary(node, values, graph) : nodeTitle(node)
    }
    return nodeSummary(node, values, graph)
  }

  function cardOutputTypeLabel(node: FlowNode): string | null {
    if (node.kind === 'trigger' && node.events.length === 1) {
      const ev = node.events[0]
      if (ev.kind === 'schedule' && ev.schedule.mode !== 'cron') {
        const cron = scheduleTrigger(ev.schedule).cron?.trim()
        if (cron) return cron
      }
      return null
    }
    if (node.kind === 'value_source') {
      return typeLabel(resolveValueRefType(node.ref, graph, values, catalog))
    }
    if (node.kind === 'transform') {
      return typeLabel(node.outputType)
    }
    return null
  }

  function trailingAddPos(lane: FlowLane): { x: number; y: number } {
    const triggerIds =
      lane.triggerNodeIds.length > 0 ? lane.triggerNodeIds : [lane.triggerNodeId]
    const spineIds =
      lane.actionNodeIds.length > 0
        ? [...triggerIds, ...lane.actionNodeIds]
        : [
            ...triggerIds,
            ...lane.conditionNodeIds,
            ...(lane.logicGateNodeIds ?? []),
            ...lane.transformNodeIds,
          ]
    let maxRight = 48
    const primaryTrigRect = layout.nodes[triggerIds[0]]
    let portY = primaryTrigRect ? primaryTrigRect.y + primaryTrigRect.portY : 48 + NODE_PORT_Y
    for (const id of spineIds) {
      const rect = layout.nodes[id]
      if (!rect) continue
      if (rect.x + rect.width >= maxRight) {
        maxRight = rect.x + rect.width
        if (lane.actionNodeIds.includes(id) || triggerIds.includes(id)) {
          portY = rect.y + rect.portY
        }
      }
    }
    return { x: maxRight + 36, y: portY - 18 }
  }

  function laneMainNodes(lane: FlowLane): FlowNode[] {
    const triggerIds =
      lane.triggerNodeIds.length > 0 ? lane.triggerNodeIds : [lane.triggerNodeId]
    const laneValIds = (lane.valueSourceNodeIds ?? []).filter(
      (vid) => !graph.nodes[vid]?.parentLoopId,
    )
    const ids = [
      ...triggerIds,
      ...laneValIds,
      ...lane.conditionNodeIds,
      ...(lane.logicGateNodeIds ?? []),
      ...lane.transformNodeIds,
      ...lane.actionNodeIds,
    ]
    return ids
      .map((id) => graph.nodes[id])
      .filter((node): node is FlowNode => Boolean(node))
  }

  function loopLocalValueNodes(lane: FlowLane, loopId: string): FlowNode[] {
    return (lane.valueSourceNodeIds ?? [])
      .map((vid) => graph.nodes[vid])
      .filter((n): n is FlowNode => Boolean(n && n.parentLoopId === loopId))
  }

  const isFormula = $derived(graph.mode === 'formula')
  const atTriggerBranchLimit = $derived(graph.lanes.length >= MAX_RULES)
</script>

<div
  class="flow-canvas-shell"
  class:following={followed !== null}
  class:connecting={activeConnectSource !== null}
  style:--flow-follow={followed?.color}
>
  <div
    class="flow-canvas-surface"
    class:panning
    class:dragging-node={Boolean(draggingNode?.moved)}
    class:dragging-wire={Boolean(wireDrag?.moved)}
    role="grid"
    tabindex="-1"
    aria-label="Automation flow canvas"
    bind:this={surface}
    style:--flow-grid-size={`${Math.max(10, 24 * viewport.zoom)}px`}
    style:--flow-grid-x={`${viewport.x}px`}
    style:--flow-grid-y={`${viewport.y}px`}
    onwheel={handleWheel}
    onpointerdown={handleSurfacePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    onpointerleave={handlePointerLeave}
    onclick={() => {
      if (suppressCanvasClick) {
        suppressCanvasClick = false
        return
      }
      if (pendingConnect) {
        pendingConnect = null
        return
      }
      if (!draggingNode?.moved && !wireDrag?.moved) onselect(null)
    }}
    onkeydown={(event) => {
      if (event.key === 'Escape' && event.target === event.currentTarget) {
        pendingConnect = null
        onselect(null)
      }
    }}
  >
    <div
      class="flow-world"
      style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
      style:--flow-inverse={1 / viewport.zoom}
    >
      <FlowEdgeSvg
        edges={renderEdges}
        {draftWire}
        {highlightedNodeId}
        {canEdit}
        oninsert={handleEdgeInsert}
        ondisconnect={handleEdgeDisconnect}
      />

      {#each graph.lanes as lane (lane.index)}
        {@const trailing = trailingAddPos(lane)}
        <div
          role="row"
          aria-label={lane.isFormula
            ? 'Formula flow'
            : graph.lanes.length > 1
              ? `Trigger flow ${lane.index + 1}`
              : 'Trigger flow'}
        >
          {#each laneMainNodes(lane) as node (node.id)}
            {@const rect = layout.nodes[node.id] ?? {
              id: node.id,
              x: 48,
              y: 48,
              width: NODE_WIDTH,
              height: NODE_HEIGHT,
              portY: NODE_PORT_Y,
              manual: false,
              ports: [],
            }}
            {@const problems = problemsByNode[node.id] ?? []}
            {#if node.kind === 'for_each'}
              <FlowLoopContainer
                id={node.id}
                title={nodeTitle(node)}
                summary={nodeSummary(node, values, graph)}
                itemName={node.item}
                readOnlyItems={isLoopReadOnly(graph, node.id)}
                x={rect.x}
                y={rect.y}
                width={rect.width}
                height={rect.height}
                portY={rect.portY}
                ports={rect.ports}
                portStates={portStatesByNode[node.id] ?? {}}
                selected={selectedNodeId === node.id}
                focused={activeFocusId === node.id}
                {canEdit}
                errorCount={problems.length}
                innerCount={node.bodyNodeIds.length}
                remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
                {onselect}
                onfocus={(id) => (focusedNodeId = id)}
                ondelete={handleRemoveNode}
                onaddinner={(loopId, anchor) =>
                  openPalette({ laneIndex: lane.index, parentLoopId: loopId }, anchor)}
                onpointerdragstart={handleNodeDragStart}
                onportpointerdown={handlePortPointerDown}
                onportclick={handlePortClick}
                onhover={(id) => (hoveredNodeId = id)}
                onkeydown={handleNodeKeyDown}
              />
              {#each loopLocalValueNodes(lane, node.id) as valNode (valNode.id)}
                {@const valRect = layout.nodes[valNode.id]}
                {#if valRect}
                  {@const valProblems = problemsByNode[valNode.id] ?? []}
                  <FlowNodeCard
                    id={valNode.id}
                    category="value_source"
                    variant="value"
                    icon="value"
                    kindLabel="Value"
                    title={nodeTitle(valNode)}
                    summary={cardSummary(valNode)}
                    outputTypeLabel={cardOutputTypeLabel(valNode)}
                    x={valRect.x}
                    y={valRect.y}
                    width={valRect.width}
                    height={valRect.height}
                    portY={valRect.portY}
                    ports={valRect.ports}
                    portStates={portStatesByNode[valNode.id] ?? {}}
                    selected={selectedNodeId === valNode.id}
                    focused={activeFocusId === valNode.id}
                    {canEdit}
                    deletable={true}
                    errorCount={valProblems.length}
                    remoteSelectors={remoteSelectorsByNode.get(valNode.id) ?? []}
                    {onselect}
                    onfocus={(id) => (focusedNodeId = id)}
                    ondelete={handleRemoveNode}
                    onportpointerdown={handlePortPointerDown}
                    onportclick={handlePortClick}
                    onhover={(id) => (hoveredNodeId = id)}
                    onkeydown={handleNodeKeyDown}
                  />
                {/if}
              {/each}
              {#each node.bodyNodeIds as bodyId (bodyId)}
                {@const child = graph.nodes[bodyId]}
                {@const childRect = layout.nodes[bodyId]}
                {#if child && childRect}
                  {@const childProblems = problemsByNode[bodyId] ?? []}
                  <FlowNodeCard
                    id={child.id}
                    category={cardCategory(child)}
                    variant={cardVariant(child)}
                    icon={cardIcon(child)}
                    kindLabel={nodeKindLabel(child)}
                    title={nodeTitle(child)}
                    summary={cardSummary(child)}
                    x={childRect.x}
                    y={childRect.y}
                    width={childRect.width}
                    height={childRect.height}
                    portY={childRect.portY}
                    ports={childRect.ports}
                    portStates={portStatesByNode[child.id] ?? {}}
                    selected={selectedNodeId === child.id}
                    focused={activeFocusId === child.id}
                    {canEdit}
                    errorCount={childProblems.length}
                    collisionText={collisionNodeIds.has(child.id)
                      ? 'Multiple branches write this same target (FR-AUTO-198)'
                      : null}
                    remoteSelectors={remoteSelectorsByNode.get(child.id) ?? []}
                    {onselect}
                    onfocus={(id) => (focusedNodeId = id)}
                    ondelete={handleRemoveNode}
                    onportpointerdown={handlePortPointerDown}
                    onportclick={handlePortClick}
                    onhover={(id) => (hoveredNodeId = id)}
                    onkeydown={handleNodeKeyDown}
                  />
                {/if}
              {/each}
            {:else}
              <FlowNodeCard
                id={node.id}
                category={cardCategory(node)}
                variant={cardVariant(node)}
                icon={cardIcon(node)}
                kindLabel={nodeKindLabel(node)}
                title={nodeTitle(node)}
                summary={cardSummary(node)}
                outputTypeLabel={cardOutputTypeLabel(node)}
                x={rect.x}
                y={rect.y}
                width={rect.width}
                height={rect.height}
                portY={rect.portY}
                ports={rect.ports}
                portStates={portStatesByNode[node.id] ?? {}}
                selected={selectedNodeId === node.id}
                focused={activeFocusId === node.id}
                {canEdit}
                deletable={isDeletable(node)}
                errorCount={problems.length}
                collisionText={collisionNodeIds.has(node.id)
                  ? 'Multiple branches write this same target (FR-AUTO-198)'
                  : null}
                remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
                {onselect}
                onfocus={(id) => (focusedNodeId = id)}
                ondelete={handleRemoveNode}
                onpointerdragstart={handleNodeDragStart}
                onportpointerdown={handlePortPointerDown}
                onportclick={handlePortClick}
                onhover={(id) => (hoveredNodeId = id)}
                onkeydown={handleNodeKeyDown}
              />
            {/if}
          {/each}

          {#if canEdit}
            <button
              type="button"
              class="flow-add-step-btn"
              style:left={`${trailing.x}px`}
              style:top={`${trailing.y}px`}
              aria-label={graph.lanes.length > 1
                ? `Add step to branch ${lane.index + 1}`
                : 'Add step'}
              onpointerdown={(event) => event.stopPropagation()}
              onclick={(event) => {
                event.stopPropagation()
                openPalette({ laneIndex: lane.index }, event.currentTarget)
              }}
            >
              <Icon name="plus" size={13} />
              <span>Add step</span>
            </button>
          {/if}
        </div>
      {/each}

      {#each remotePointers as pointer (pointer.clientId)}
        <div
          class="flow-remote-pointer"
          data-flow-pointer={pointer.name}
          aria-hidden="true"
          style:transform={`translate(${pointer.x}px, ${pointer.y}px) scale(var(--flow-inverse, 1))`}
          style:color={pointer.color}
        >
          <Icon name="cursor" />
          <span class="flow-remote-pointer-name" style:background={pointer.color}>
            <span class="flow-remote-pointer-avatar">
              <MemberAvatar name={pointer.name} avatarUrl={pointer.avatar} />
            </span>
            <span>{pointer.name}</span>
          </span>
        </div>
      {/each}
    </div>
  </div>

  {#if wireNotice}
    <div class="flow-wire-notice" role="status">
      <Icon name="alert-circle" size={13} />
      <span>{wireNotice}</span>
      <button
        type="button"
        class="flow-node-action-btn"
        aria-label="Dismiss connection message"
        onclick={() => (wireNotice = null)}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  {:else if pendingConnect}
    <div class="flow-wire-notice info" role="status">
      <FlowIcon name="info" size={13} />
      <span>Select a highlighted input port to connect (Esc to cancel)</span>
      <button
        type="button"
        class="flow-node-action-btn"
        aria-label="Cancel connection"
        onclick={() => (pendingConnect = null)}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  {/if}

  {#if followed}
    <!-- FR-AUTO-235: whose flow canvas view this viewer is following. -->
    <div
      class="flow-following-banner"
      role="status"
      style:background={followed.color}
    >
      <span>Following {followed.name}</span>
      <button
        type="button"
        class="flow-following-stop"
        aria-label={`Stop following ${followed.name}`}
        onclick={() => onstopfollow?.()}
      >
        Stop following
      </button>
    </div>
  {/if}

  <!-- Floating Bottom Bar: Zoom / Fit / Tidy + Postman-style Block Add Bar -->
  <div class="flow-canvas-bottom-bar">
    <div
      class="flow-controls-island flow-toolbar"
      role="toolbar"
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      aria-label="Canvas controls"
      bind:this={toolbarEl}
    >
      <div class="flow-controls-group" role="group" aria-label="Zoom">
        <button
          type="button"
          class="flow-tool-btn"
          aria-label="Zoom out"
          title="Zoom out"
          onclick={() => zoomStep(-1)}
        >
          <FlowIcon name="zoom-out" size={15} />
        </button>
        <span class="flow-zoom-readout" aria-live="off">{Math.round(viewport.zoom * 100)}%</span>
        <button
          type="button"
          class="flow-tool-btn"
          aria-label="Zoom in"
          title="Zoom in"
          onclick={() => zoomStep(1)}
        >
          <FlowIcon name="zoom-in" size={15} />
        </button>
        <button
          type="button"
          class="flow-tool-btn"
          aria-label="Fit flow to view"
          title="Fit to view"
          onclick={handleFitClick}
        >
          <FlowIcon name="fit" size={15} />
          <span>Fit</span>
        </button>
      </div>
      {#if canEdit}
        <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
        <div class="flow-controls-group" role="group" aria-label="Layout">
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Tidy flow layout"
            title="Tidy layout (reset manual positions)"
            onclick={handleTidy}
          >
            <FlowIcon name="tidy" size={15} />
            <span>Tidy</span>
          </button>
        </div>
      {/if}
    </div>

    {#if canEdit}
      <div
        class="flow-controls-island flow-block-bar"
        role="toolbar"
        {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
        aria-label="Add blocks"
        bind:this={blockBarEl}
      >
        <div class="flow-controls-group" role="group" aria-label="Triggers and inputs">
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Add Trigger"
            title={isFormula
              ? 'Convert Formula to Flow to add triggers'
              : atTriggerBranchLimit
                ? `Maximum of ${MAX_RULES} trigger branches reached`
                : 'Add a new Trigger branch'}
            aria-disabled={isFormula || atTriggerBranchLimit ? 'true' : undefined}
            onclick={() => {
              if (!isFormula && !atTriggerBranchLimit) onaddtrigger()
            }}
          >
            <Icon name="plus" size={12} />
            <span>Trigger</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Add Value"
            title="Add a far-left typed Value block"
            onclick={() => onaddstep({ laneIndex: activeLaneIndex }, 'value_source')}
          >
            <Icon name="plus" size={12} />
            <span>Value</span>
          </button>
        </div>
        <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
        <div class="flow-controls-group" role="group" aria-label="Logic">
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Add Condition"
            title={isFormula
              ? 'Conditions are not available in Formula mode'
              : 'Add an atomic Condition block'}
            aria-disabled={isFormula ? 'true' : undefined}
            onclick={() => {
              if (!isFormula) onaddstep({ laneIndex: activeLaneIndex }, 'condition')
            }}
          >
            <Icon name="plus" size={12} />
            <span>Condition</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Add Logic Gate (AND / OR)"
            title={isFormula
              ? 'Logic Gates are not available in Formula mode'
              : 'Add an AND / OR / NOT Logic Gate'}
            aria-disabled={isFormula ? 'true' : undefined}
            onclick={() => {
              if (!isFormula) onaddstep({ laneIndex: activeLaneIndex }, 'logic_gate')
            }}
          >
            <Icon name="plus" size={12} />
            <span>AND / OR</span>
          </button>
        </div>
        <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
        <div class="flow-controls-group" role="group" aria-label="Transforms and actions">
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Add Transform"
            title="Add a Data Transform block"
            onclick={(event) =>
              openPalette(
                {
                  laneIndex: activeLaneIndex,
                  filterKinds: [
                    'filter_rows',
                    'column_aggregate',
                    'math',
                    'date_calc',
                    'string_op',
                  ],
                },
                event.currentTarget,
              )}
          >
            <Icon name="plus" size={12} />
            <span>Transform</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Add Action"
            title="Add an Action block"
            onclick={(event) =>
              openPalette(
                {
                  laneIndex: activeLaneIndex,
                  filterKinds: ['set', 'append', 'call'],
                },
                event.currentTarget,
              )}
          >
            <Icon name="plus" size={12} />
            <span>Action</span>
          </button>
          <button
            type="button"
            class="flow-tool-btn"
            aria-label="Add Loop"
            title={isFormula
              ? 'For-Each loops are not available in Formula mode'
              : 'Add a For-Each Loop container'}
            aria-disabled={isFormula ? 'true' : undefined}
            onclick={() => {
              if (!isFormula) onaddstep({ laneIndex: activeLaneIndex }, 'for_each')
            }}
          >
            <Icon name="plus" size={12} />
            <span>Loop</span>
          </button>
        </div>
      </div>
    {/if}
  </div>

  <FlowNodePalette
    open={paletteOpen}
    options={paletteOptions}
    spliceSteps={paletteSpliceSteps}
    anchorRect={paletteAnchor}
    onselect={handlePaletteSelect}
    onselectstep={handlePaletteSpliceSelect}
    onclose={() => closePalette(true)}
  />
</div>
