<!--
  @component
  Graph-First interactive pan/zoom Visual Automation Flow Canvas (DR-0077,
  FR-AUTO-229–FR-AUTO-237):
  - Explicit non-moving node coordinates on a 20px dot grid (`FLOW_GRID_SIZE`,
    `Alt` bypasses snap) and explicit port-to-port edges
  - Distinct WCAG-verified category & data-type accents across Value cards,
    magnetic ports, wires, and per-type SVG arrowheads
  - Bidirectional drag-to-connect (`out -> in` AND pull-out `in -> out` or empty
    space to open `FlowValuePickerPopover`) plus click/keyboard port wiring and
    type-checked `+` wire splicing (`flowCanvasGestures.ts`)
  - Floating bottom `FlowToolbar` (`-`/`+`/`F`/`T` single Tidy + Block Add Bar
    with `1`–`8` shortcuts and corner keycaps)
  - FR-AUTO-235 real-time Flow Awareness (pointers, multi-user selection rings, Follow)
-->
<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { announceStatus } from '@/lib/app/core/notices.svelte'
  import type {
    AwarenessFlowPointer,
    AwarenessFlowSelection,
    AwarenessFlowView,
  } from '@/lib/collab/awareness'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import type { AutomationProblem, DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type AddableNodeKind,
    type ConditionOperator,
    canConnectPorts,
    compactTypeLabel,
    compareNodeIds,
    type DataPill,
    type DroppableStep,
    droppableStepsForPort,
    type FlowGraph,
    findLoopEndNode,
    findLoopStartNode,
    flowTypeLabel,
    type InsertableStep,
    insertableStepsBetween,
    isLoopContainerNode,
    isLoopReadOnly,
    loopContainerItemName,
    MAX_FLOW_NODES,
    type NodePosition,
    nodeSummary,
    type PortKind,
    resolveMapListOutputType,
    type SlotValue,
    type ValuePortCreateOption,
    type ValueRef,
  } from '@/lib/models/automations/flowGraph'
  import {
    cubicBezierPath,
    FLOW_GRID_SIZE,
    type FlowLayout,
    NODE_HEIGHT,
    NODE_PORT_Y,
    NODE_WIDTH,
    snapToFlowGrid,
    VALUE_NODE_HEIGHT,
    VALUE_NODE_WIDTH,
  } from '@/lib/models/automations/flowLayout'
  import {
    followViewport,
    type Point,
    type Rect,
    recenter,
    revealViewport,
    type Viewport,
    viewOf,
  } from '@/lib/models/canvas/canvas'
  import FlowEdgeSvg, {
    type FlowDraftWire,
    type FlowEdgeRenderItem,
  } from './FlowEdgeSvg.svelte'
  import FlowIcon from './FlowIcon.svelte'
  import FlowLoopContainer from './FlowLoopContainer.svelte'
  import FlowNodeCard from './FlowNodeCard.svelte'
  import FlowNodePalette, { buildPaletteOptions } from './FlowNodePalette.svelte'
  import FlowToolbar from './FlowToolbar.svelte'
  import FlowValuePickerPopover, {
    type FlowAnchorBox,
    type FlowValuePickerState,
  } from './FlowValuePickerPopover.svelte'
  import {
    bridgeStepsBetween,
    computeEnsureNodeVisibleViewport,
    createFlowCanvasGestures,
    type FlowNodeDragState,
    type FlowPendingConnect,
    type FlowWireDragState,
    findSpatialNeighbor,
  } from './flowCanvasGestures'
  import {
    cardCategory,
    cardIcon,
    cardOutputTypeLabel,
    cardOutputTypeTitle,
    cardSummary,
    cardValueTypeName,
    cardVariant,
    containerInnerChildren,
    edgeEndLabel,
    isDeletableNode,
    nodeKindLabel,
    nodeTitle,
    problemSummary,
  } from './flowCanvasPresentation'
  import type { FlowPortVisualState, FlowRemoteSelector } from './flowCardTypes'

  interface PaletteTarget {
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
    errorNodeIds?: ReadonlySet<string>
    errorEdgeIds?: ReadonlySet<string>
    focusedErrorNodeIds?: ReadonlySet<string>
    focusedErrorEdgeIds?: ReadonlySet<string>
    collisionNodeIds: ReadonlySet<string>
    selectedNodeId: string | null
    canEdit: boolean
    /** FR-AUTO-235: remote collaborators' live pointers, selections, and followed view. */
    remotePointers?: readonly AwarenessFlowPointer[]
    remoteSelections?: readonly AwarenessFlowSelection[]
    followed?: AwarenessFlowView | null
    onselect: (nodeId: string | null) => void
    onaddstep: (
      target: { parentLoopId?: string; afterNodeId?: string; pos?: NodePosition },
      kind: AddableNodeKind,
    ) => void
    onaddtrigger: () => void
    oncreatedropnode?: (
      anchorNodeId: string,
      anchorPortId: string,
      direction: 'out' | 'in',
      step: DroppableStep,
      dropPos: NodePosition,
    ) => void
    onspawnvalueforport?: (
      targetNodeId: string,
      targetPortId: string,
      ref: ValueRef,
      dropPos?: NodePosition,
    ) => boolean | undefined
    onspawnconstantforport?: (
      targetNodeId: string,
      targetPortId: string,
      slotValue: SlotValue,
      recordType?: DslType,
      dropPos?: NodePosition,
    ) => boolean | undefined
    oninsertstep: (edgeId: string, step: InsertableStep) => void
    oninsertbridge?: (
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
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
    onmovenodestart?: (nodeId: string) => void
    onmovenodeend?: (nodeId: string) => void
    onrenameport?: (nodeId: string, portId: string, name: string) => void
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
    errorNodeIds = new Set(),
    errorEdgeIds = new Set(),
    focusedErrorNodeIds = new Set(),
    focusedErrorEdgeIds = new Set(),
    collisionNodeIds,
    selectedNodeId,
    canEdit,
    remotePointers = [],
    remoteSelections = [],
    followed = null,
    onselect,
    onaddstep,
    onaddtrigger,
    oncreatedropnode,
    onspawnvalueforport,
    onspawnconstantforport,
    oninsertstep,
    oninsertbridge,
    onconnectports,
    ondisconnectedge,
    onremovenode,
    onmovenode,
    onmovenodestart,
    onmovenodeend,
    onrenameport,
    ontidy,
    onpointer,
    onview,
    onstopfollow,
  }: Props = $props()

  let surface = $state<HTMLDivElement | null>(null)
  let toolbarRef = $state<FlowToolbar | null>(null)
  let surfaceSize = $state({ width: 960, height: 560 })
  let viewport = $state<Viewport>({ x: 32, y: 40, zoom: 1 })
  let hasInitialFit = false

  let spaceHeld = $state(false)
  let panning = $state(false)
  let wireMotionPaused = $state(false)
  let prefersReducedMotion = $state(false)

  $effect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    prefersReducedMotion = mq.matches
    const onChange = (event: MediaQueryListEvent) => {
      prefersReducedMotion = event.matches
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  })

  let draggingNode = $state<FlowNodeDragState | null>(null)
  let wireDrag = $state<FlowWireDragState | null>(null)
  let pendingConnect = $state<FlowPendingConnect | null>(null)

  let wireNotice = $state<string | null>(null)
  let wireNoticeTimer: ReturnType<typeof setTimeout> | null = null

  let hoveredNodeId = $state<string | null>(null)
  let focusedNodeId = $state<string | null>(null)
  let touchDeleteNodeId = $state<string | null>(null)
  let lastSelectedId = untrack(() => selectedNodeId)
  let lastNodeCount = untrack(() => Object.keys(graph.nodes).length)

  // Searchable Connect-a-Value popover state (pull-out from data input port or click on input port)
  let valuePicker = $state<FlowValuePickerState | null>(null)
  let valuePickerTriggerEl: HTMLElement | null = null

  // + Add Step / Wire Splice / Data->Bool Bridge popover state
  let paletteOpen = $state(false)
  let paletteTarget = $state<PaletteTarget | null>(null)
  let paletteSpliceEdgeId = $state<string | null>(null)
  let paletteBridge = $state<{
    fromNodeId: string
    fromPortId: string
    toNodeId: string
    toPortId: string
    steps: readonly InsertableStep[]
  } | null>(null)
  let paletteDrop = $state<{
    direction: 'out' | 'in'
    anchorNodeId: string
    anchorPortId: string
    portKind: PortKind
    portValueTypeName?: string
    anchorCanvas: Point
    dropCanvas: Point
  } | null>(null)
  let paletteAnchor = $state<FlowAnchorBox | null>(null)
  let paletteTriggerEl: HTMLElement | null = null

  const isFormula = $derived(graph.mode === 'formula')
  const atNodeLimit = $derived(Object.keys(graph.nodes).length >= MAX_FLOW_NODES)

  function showWireNotice(message: string): void {
    wireNotice = message
    announceStatus(message)
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    wireNoticeTimer = setTimeout(() => {
      wireNotice = null
    }, 4500)
  }

  function anchorForButtonOrSurface(btn: HTMLElement | null): HTMLElement {
    return btn ?? surface ?? document.body
  }

  const gestures = createFlowCanvasGestures({
    getSurface: () => surface,
    getSurfaceSize: () => surfaceSize,
    getViewport: () => viewport,
    setViewport: (next) => {
      viewport = next
    },
    getGraph: () => graph,
    getLayout: () => layout,
    getValues: () => values,
    getCatalog: () => catalog,
    canEdit: () => canEdit,
    isFormula: () => isFormula,
    atNodeLimit: () => atNodeLimit,
    isFollowing: () => followed !== null,
    hasInsertBridge: () => Boolean(oninsertbridge),
    hasCreateDropNode: () => Boolean(oncreatedropnode),
    getSelectedNodeId: () => selectedNodeId,
    isPaletteOpen: () => paletteOpen,
    isValuePickerOpen: () => valuePicker !== null,
    getSpaceHeld: () => spaceHeld,
    setSpaceHeld: (held) => {
      spaceHeld = held
    },
    getPanning: () => panning,
    setPanning: (next) => {
      panning = next
    },
    getDraggingNode: () => draggingNode,
    setDraggingNode: (next) => {
      draggingNode = next
    },
    getWireDrag: () => wireDrag,
    setWireDrag: (next) => {
      wireDrag = next
    },
    getPendingConnect: () => pendingConnect,
    setPendingConnect: (next) => {
      pendingConnect = next
    },
    getTouchDeleteNodeId: () => touchDeleteNodeId,
    setTouchDeleteNodeId: (next) => {
      touchDeleteNodeId = next
    },
    clearWireNotice: () => {
      wireNotice = null
    },
    showWireNotice,
    announce: announceStatus,
    onSelect: (id) => onselect(id),
    onConnectPorts: (fromNodeId, fromPortId, toNodeId, toPortId) =>
      onconnectports(fromNodeId, fromPortId, toNodeId, toPortId),
    onMoveNode: (nodeId, pos) => onmovenode(nodeId, pos),
    onMoveNodeStart: (nodeId) => onmovenodestart?.(nodeId),
    onMoveNodeEnd: (nodeId) => onmovenodeend?.(nodeId),
    onRemoveNode: handleRemoveNode,
    onAddTrigger: () => onaddtrigger(),
    onAddStep: (kind) => onaddstep({}, kind),
    onFit: handleFitClick,
    onTidy: handleTidy,
    onPointer: (pt) => onpointer?.(pt),
    onStopFollow: () => onstopfollow?.(),
    openFilteredPalette: (filterKinds, toolbarBtn) =>
      openPalette(
        { filterKinds },
        anchorForButtonOrSurface(toolbarRef?.getButtonAnchor(toolbarBtn) ?? null),
      ),
    openBridgePalette,
    openWireDropPalette,
    openValuePickerForPort,
    openPulledValuePicker: (picker, triggerEl) => {
      closePalette(false)
      valuePickerTriggerEl = triggerEl
      valuePicker = picker
    },
    closePalette,
    closeValuePicker,
  })

  const topLevelNodes = $derived.by(() =>
    Object.values(graph.nodes)
      .filter((n) => !n.parentLoopId || !graph.nodes[n.parentLoopId])
      .sort((a, b) => compareNodeIds(a.id, b.id)),
  )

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

  const activeFocusId = $derived.by(() => {
    if (focusedNodeId && graph.nodes[focusedNodeId]) return focusedNodeId
    if (selectedNodeId && graph.nodes[selectedNodeId]) return selectedNodeId
    return topLevelNodes[0]?.id ?? null
  })

  const highlightedNodeId = $derived(hoveredNodeId ?? selectedNodeId ?? activeFocusId)

  const paletteOptions = $derived(
    paletteTarget
      ? buildPaletteOptions(graph, {
          parentLoopId: paletteTarget.parentLoopId,
          afterNodeId: paletteTarget.afterNodeId,
          catalog,
          filterKinds: paletteTarget.filterKinds,
        })
      : [],
  )

  const paletteSpliceSteps = $derived<readonly InsertableStep[] | null>(
    paletteBridge
      ? paletteBridge.steps
      : paletteSpliceEdgeId
        ? insertableStepsBetween(graph, paletteSpliceEdgeId, values, catalog)
        : null,
  )

  const paletteDropSteps = $derived<readonly DroppableStep[] | null>(
    paletteDrop
      ? droppableStepsForPort(
          graph,
          paletteDrop.anchorNodeId,
          paletteDrop.anchorPortId,
          paletteDrop.direction,
          values,
          catalog,
        )
      : null,
  )

  const canvasBoundsRect = $derived.by(() => {
    if (!paletteOpen || !surface) return null
    const r = surface.getBoundingClientRect()
    return r.width > 0 && r.height > 0
      ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
      : null
  })

  // Compute port highlight states across all nodes while dragging or keyboard-connecting a wire
  const portStatesByNode = $derived.by(() => {
    const byNode: Record<string, Record<string, FlowPortVisualState>> = {}

    if (wireDrag?.direction === 'in') {
      byNode[wireDrag.anchorNodeId] = { [`in:${wireDrag.anchorPortId}`]: 'active' }
      for (const [nodeId, rect] of Object.entries(layout.nodes)) {
        for (const port of rect.ports) {
          if (port.side !== 'out') continue
          const check = canConnectPorts(
            graph,
            nodeId,
            port.id,
            wireDrag.anchorNodeId,
            wireDrag.anchorPortId,
            values,
            catalog,
          )
          let map = byNode[nodeId]
          if (!map) {
            map = {}
            byNode[nodeId] = map
          }
          map[`out:${port.id}`] = check.ok ? 'compatible' : 'incompatible'
        }
      }
      return byNode
    }

    const src =
      wireDrag?.direction === 'out'
        ? { fromNodeId: wireDrag.anchorNodeId, fromPortId: wireDrag.anchorPortId }
        : pendingConnect
          ? { fromNodeId: pendingConnect.fromNodeId, fromPortId: pendingConnect.fromPortId }
          : null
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
          bridgeStepsBetween(
            graph,
            values,
            catalog,
            Boolean(oninsertbridge),
            src.fromNodeId,
            src.fromPortId,
            nodeId,
            port.id,
          ) !== null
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

  // FR-AUTO-255: highlight offending input ports directly on cards when an error edge terminates there.
  const errorPortsByNode = $derived.by(() => {
    const byNode: Record<string, Record<string, string>> = {}
    if (errorEdgeIds.size === 0) return byNode
    for (const laid of layout.edges) {
      if (!errorEdgeIds.has(laid.edge.id)) continue
      const targetId = laid.edge.toNodeId
      const targetProblems = problemsByNode[targetId] ?? []
      const msg =
        targetProblems[0]?.message ??
        (laid.dataType ? `Incompatible connection (${laid.dataType})` : 'Connection issue')
      let map = byNode[targetId]
      if (!map) {
        map = {}
        byNode[targetId] = map
      }
      map[`in:${laid.toPortId}`] = msg
    }
    return byNode
  })

  const draftWire = $derived.by<FlowDraftWire | null>(() => {
    if (wireDrag?.moved) {
      const targetPoint =
        wireDrag.hoverTarget?.check.ok
          ? wireDrag.hoverTarget.snapCanvas
          : wireDrag.currentCanvas
      const { d } =
        wireDrag.direction === 'out'
          ? cubicBezierPath(wireDrag.anchorCanvas, targetPoint)
          : cubicBezierPath(targetPoint, wireDrag.anchorCanvas)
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
        valueTypeName: wireDrag.portValueTypeName,
        incompatible,
        feedback,
      }
    }
    if (paletteDrop) {
      const { d } =
        paletteDrop.direction === 'out'
          ? cubicBezierPath(paletteDrop.anchorCanvas, paletteDrop.dropCanvas)
          : cubicBezierPath(paletteDrop.dropCanvas, paletteDrop.anchorCanvas)
      return {
        d,
        kind: paletteDrop.portKind,
        valueTypeName: paletteDrop.portValueTypeName,
        incompatible: false,
      }
    }
    if (valuePicker?.ghostWire) {
      const { d } = cubicBezierPath(
        valuePicker.ghostWire.dropCanvas,
        valuePicker.ghostWire.anchorCanvas,
      )
      return {
        d,
        kind: 'data',
        valueTypeName: valuePicker.ghostWire.valueTypeName,
        incompatible: false,
      }
    }
    return null
  })

  const renderEdges = $derived.by((): FlowEdgeRenderItem[] =>
    layout.edges.map((laid) => {
      const fromNode = graph.nodes[laid.edge.fromNodeId]
      const toNode = graph.nodes[laid.edge.toNodeId]
      const steps = canEdit
        ? insertableStepsBetween(graph, laid.edge.id, values, catalog)
        : []
      const fromName = edgeEndLabel(graph, values, fromNode)
      const toName = edgeEndLabel(graph, values, toNode)
      const isInnerLoopChain =
        laid.edge.kind === 'bool' &&
        Boolean(fromNode?.parentLoopId && fromNode.parentLoopId === toNode?.parentLoopId)
      return {
        id: laid.edge.id,
        kind: laid.edge.kind,
        fromId: laid.edge.fromNodeId,
        fromPortId: laid.fromPortId,
        toId: laid.edge.toNodeId,
        toPortId: laid.toPortId,
        fromX: laid.from.x,
        fromY: laid.from.y,
        toX: laid.to.x,
        toY: laid.to.y,
        path: laid.d,
        midX: laid.mid.x,
        midY: laid.mid.y,
        label: laid.dataType ?? laid.label,
        valueTypeName: laid.valueType?.type,
        error: errorEdgeIds.has(laid.edge.id),
        errorFocused: focusedErrorEdgeIds.has(laid.edge.id),
        insertable: steps.length > 0,
        insertAriaLabel: `Insert step between ${fromName} and ${toName}`,
        disconnectable: !isInnerLoopChain,
        disconnectAriaLabel: `Disconnect ${fromName} from ${toName}`,
      }
    }),
  )

  onMount(() => {
    if (!surface) return
    const updateSize = () => {
      if (!surface) return
      const rect = surface.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const next = { width: rect.width, height: rect.height }
        const prev = surfaceSize
        surfaceSize = next
        if (!hasInitialFit) {
          hasInitialFit = true
          if (!followed) fitToView()
        } else if (
          !followed &&
          prev.width > 0 &&
          prev.height > 0 &&
          (prev.width !== next.width || prev.height !== next.height)
        ) {
          viewport = recenter(viewport, prev, next)
        }
      }
    }
    updateSize()
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSize) : null
    observer?.observe(surface)

    document.addEventListener('keydown', gestures.handleWindowKeyDown)
    document.addEventListener('keyup', gestures.handleWindowKeyUp)
    window.addEventListener('blur', gestures.handleWindowBlur)

    return () => {
      observer?.disconnect()
      document.removeEventListener('keydown', gestures.handleWindowKeyDown)
      document.removeEventListener('keyup', gestures.handleWindowKeyUp)
      window.removeEventListener('blur', gestures.handleWindowBlur)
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

  // Clear any stale click-to-connect state whenever graph topology changes.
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

  // Dismiss touch-held floating delete pill when tapping outside that card, dragging, or deleting it.
  $effect(() => {
    const activeId = touchDeleteNodeId
    if (!activeId) return
    if (!graph.nodes[activeId]) {
      touchDeleteNodeId = null
      return
    }
    const onDocPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest(`[data-node-id="${CSS.escape(activeId)}"]`)) return
      touchDeleteNodeId = null
    }
    window.addEventListener('pointerdown', onDocPointerDown, true)
    return () => window.removeEventListener('pointerdown', onDocPointerDown, true)
  })

  // Ensure a pending card or wire drag before 4px pointer-capture cleans up if released outside the canvas.
  $effect(() => {
    const activePointerId = draggingNode?.pointerId ?? wireDrag?.pointerId
    if (activePointerId === undefined) return
    const cleanup = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return
      gestures.cancelUnmovedPointer(activePointerId)
    }
    window.addEventListener('pointerup', cleanup)
    window.addEventListener('pointercancel', cleanup)
    return () => {
      window.removeEventListener('pointerup', cleanup)
      window.removeEventListener('pointercancel', cleanup)
    }
  })

  onDestroy(() => {
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer)
    onpointer?.(null)
    onview?.(null)
  })

  function bottomBarClearance(): number {
    return toolbarRef?.getClearance() ?? 76
  }

  /** Bounding box covering all laid-out flow blocks. */
  function canvasContentBounds(): Rect {
    const base = layout.bounds
    const minX = base.x
    const minY = base.y - 16
    const maxX = base.x + base.width
    const maxY = base.y + base.height
    return {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    }
  }

  export function fitToView(): void {
    let size = surfaceSize
    if (surface) {
      const box = surface.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        size = { width: box.width, height: box.height }
        surfaceSize = size
      }
    }
    const clearance = bottomBarClearance()
    const usable = {
      width: size.width,
      height: Math.max(160, size.height - clearance),
    }
    viewport = revealViewport({ x: 0, y: 0, zoom: 1 }, canvasContentBounds(), usable, 32, 24)
  }

  /** Opens the searchable `Connect a value` popover anchored to a port or inspector button. */
  export function openValuePickerForPort(
    nodeId: string,
    portId: string,
    anchorEl?: HTMLElement | null,
    explicitDropPos?: NodePosition,
  ): void {
    if (!canEdit) return
    const rect = layout.nodes[nodeId]
    if (!rect) return
    const port = rect.ports.find((p) => p.side === 'in' && p.id === portId && p.kind === 'data')
    if (!port) return
    closePalette(false)
    const fallbackEl =
      anchorEl ??
      surface?.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(nodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(portId)}"]`,
      ) ??
      surface
    valuePickerTriggerEl = fallbackEl ?? null
    const box = fallbackEl?.getBoundingClientRect() ?? {
      left: 120,
      top: 120,
      bottom: 140,
      right: 140,
    }
    const dropPos =
      explicitDropPos ??
      snapToFlowGrid({
        x: rect.x - VALUE_NODE_WIDTH - 80,
        y: rect.y + port.offsetY - VALUE_NODE_HEIGHT / 2,
      })
    valuePicker = {
      nodeId,
      portId,
      dropPos,
      anchorRect: { left: box.left, top: box.top, bottom: box.bottom, right: box.right },
    }
  }

  function closeValuePicker(restoreFocus = true): void {
    valuePicker = null
    if (restoreFocus && valuePickerTriggerEl) {
      const el = valuePickerTriggerEl
      valuePickerTriggerEl = null
      void tick().then(() => el.focus())
    }
  }

  function chooseValuePickerPill(pill: DataPill): void {
    if (!valuePicker) return
    const { nodeId, portId, dropPos } = valuePicker
    closeValuePicker(false)
    if (pill.ref.kind === 'transform_output') {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : 'out'
      const check = canConnectPorts(
        graph,
        pill.ref.nodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      )
      if (!check.ok) {
        showWireNotice(check.reason)
        return
      }
      if (check.noop) return
      onconnectports(pill.ref.nodeId, fromPortId, nodeId, portId)
      announceStatus(`Connected ${pill.label}`)
      return
    }
    if (pill.ref.kind === 'call_result' && !pill.ref.field && pill.sourceNodeId) {
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        'result',
        nodeId,
        portId,
        values,
        catalog,
      )
      if (!check.ok) {
        showWireNotice(check.reason)
        return
      }
      if (check.noop) return
      onconnectports(pill.sourceNodeId, 'result', nodeId, portId)
      announceStatus(`Connected ${pill.label}`)
      return
    }
    if (pill.ref.kind === 'item_field') {
      const targetNode = graph.nodes[nodeId]
      const startNode = targetNode?.parentLoopId
        ? findLoopStartNode(graph, targetNode.parentLoopId)
        : undefined
      if (startNode) {
        const fromPortId = pill.ref.column
          ? `col_out:${pill.ref.column}`
          : pill.ref.field
            ? `field_out:${pill.ref.field}`
            : 'item'
        const check = canConnectPorts(
          graph,
          startNode.id,
          fromPortId,
          nodeId,
          portId,
          values,
          catalog,
        )
        if (check.ok) {
          if (check.noop) return
          onconnectports(startNode.id, fromPortId, nodeId, portId)
          announceStatus(`Connected ${pill.label}`)
          return
        }
      }
    }
    if (onspawnvalueforport) {
      const ok = onspawnvalueforport(nodeId, portId, pill.ref, dropPos)
      if (ok === false) {
        showWireNotice('Could not connect value block')
      }
    }
  }

  function chooseValuePickerCreate(opt: ValuePortCreateOption): void {
    if (!valuePicker) return
    const { nodeId, portId, dropPos, ghostWire } = valuePicker
    closeValuePicker(false)
    if (opt.action.kind === 'drop') {
      if (!oncreatedropnode) return
      const dropCanvas = ghostWire?.dropCanvas ?? {
        x: dropPos.x + VALUE_NODE_WIDTH,
        y: dropPos.y + VALUE_NODE_HEIGHT / 2,
      }
      oncreatedropnode(nodeId, portId, 'in', opt.action.step, dropCanvas)
      return
    }
    if (!onspawnconstantforport) return
    const ok = onspawnconstantforport(
      nodeId,
      portId,
      opt.action.slotValue,
      opt.action.recordType,
      dropPos,
    )
    if (ok === false) {
      showWireNotice('Could not create and connect value block')
    }
  }

  function handleFitClick(): void {
    if (followed) onstopfollow?.()
    fitToView()
  }

  function handleTidy(): void {
    if (followed) onstopfollow?.()
    ontidy()
    void tick().then(() => {
      fitToView()
      announceStatus('Flow layout tidied')
    })
  }

  function handleTouchDeleteOpen(nodeId: string): void {
    gestures.cancelUnmovedNodeDrag()
    touchDeleteNodeId = nodeId
  }

  function openPalette(target: PaletteTarget, anchorEl: HTMLElement): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteDrop = null
    paletteTarget = target
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function openEdgeSplicePalette(edgeId: string, anchorEl: HTMLElement): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteTarget = null
    paletteBridge = null
    paletteDrop = null
    paletteSpliceEdgeId = edgeId
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function openBridgePalette(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
    steps: readonly InsertableStep[],
    anchorEl: HTMLElement,
  ): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl = anchorEl
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteDrop = null
    paletteBridge = { fromNodeId, fromPortId, toNodeId, toPortId, steps }
    const rect = anchorEl.getBoundingClientRect()
    paletteAnchor = { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
    paletteOpen = true
  }

  function openWireDropPalette(
    drag: FlowWireDragState,
    dropCanvas: Point,
    anchor: FlowAnchorBox,
  ): void {
    if (!canEdit) return
    closeValuePicker(false)
    paletteTriggerEl =
      surface?.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(drag.anchorNodeId)}"][data-port-side="${drag.direction}"][data-port-id="${CSS.escape(drag.anchorPortId)}"]`,
      ) ?? surface
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteDrop = {
      direction: drag.direction,
      anchorNodeId: drag.anchorNodeId,
      anchorPortId: drag.anchorPortId,
      portKind: drag.portKind,
      portValueTypeName: drag.portValueTypeName,
      anchorCanvas: drag.anchorCanvas,
      dropCanvas,
    }
    paletteAnchor = anchor
    paletteOpen = true
  }

  function closePalette(restoreFocus = true): void {
    paletteOpen = false
    paletteTarget = null
    paletteSpliceEdgeId = null
    paletteBridge = null
    paletteDrop = null
    if (restoreFocus && paletteTriggerEl) {
      const el = paletteTriggerEl
      paletteTriggerEl = null
      void tick().then(() => el.focus())
    }
  }

  function handlePaletteDropSelect(step: DroppableStep): void {
    const drop = paletteDrop
    closePalette(false)
    if (!drop || !oncreatedropnode) return
    oncreatedropnode(
      drop.anchorNodeId,
      drop.anchorPortId,
      drop.direction,
      step,
      drop.dropCanvas,
    )
  }

  function handlePaletteSelect(kind: AddableNodeKind): void {
    const target = paletteTarget
    closePalette(false)
    if (!target) return
    onaddstep(
      {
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
        oninsertbridge(
          bridge.fromNodeId,
          bridge.fromPortId,
          bridge.toNodeId,
          bridge.toPortId,
          operator,
        )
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

  function ensureNodeVisible(rect: Rect, cancelFollow = true): void {
    const next = computeEnsureNodeVisibleViewport(viewport, surfaceSize, bottomBarClearance(), rect)
    if (!next) return
    if (cancelFollow) gestures.moveView(next)
    else viewport = next
  }

  export function focusNode(nodeId: string): void {
    focusNodeById(nodeId)
  }

  export function openAddStepPalette(
    parentLoopId: string,
    anchorEl?: HTMLElement | null,
  ): void {
    if (!canEdit) return
    openPalette({ parentLoopId }, anchorForButtonOrSurface(anchorEl ?? null))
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

  function handleNodeKeyDown(nodeId: string, event: KeyboardEvent): void {
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp'
    ) {
      const next = findSpatialNeighbor(layout, graph, nodeId, event.key)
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
        event.stopPropagation()
        openPalette(
          {
            parentLoopId: isLoopContainerNode(node) ? node.id : node.parentLoopId,
            afterNodeId: isLoopContainerNode(node) ? undefined : node.id,
          },
          el,
        )
      }
      return
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && canEdit) {
      event.stopPropagation()
      const node = graph.nodes[nodeId]
      if (node && isDeletableNode(graph, node)) {
        event.preventDefault()
        const fallbackFocus = topLevelNodes.find((n) => n.id !== nodeId)?.id ?? null
        handleRemoveNode(nodeId)
        if (fallbackFocus) focusNodeById(fallbackFocus)
      }
    }
  }
</script>

<div
  class="flow-canvas-shell"
  class:following={followed !== null}
  class:connecting={Boolean(wireDrag || pendingConnect)}
  style:--flow-follow={followed?.color}
>
  <div
    class="flow-canvas-surface"
    class:space-pan={spaceHeld}
    class:panning
    class:dragging-node={Boolean(draggingNode?.moved)}
    class:dragging-wire={Boolean(wireDrag?.moved)}
    role="grid"
    tabindex="-1"
    aria-label="Automation flow canvas"
    bind:this={surface}
    style:--flow-grid-size={`${Math.max(10, FLOW_GRID_SIZE * viewport.zoom)}px`}
    style:--flow-grid-x={`${viewport.x}px`}
    style:--flow-grid-y={`${viewport.y}px`}
    use:gestures.wheel
    use:gestures.twoFingers
    onauxclick={gestures.handleAuxClick}
    onpointerdown={gestures.handleSurfacePointerDown}
    onpointermove={gestures.handlePointerMove}
    onpointerup={gestures.handlePointerUp}
    onpointercancel={gestures.handlePointerUp}
    onpointerleave={gestures.handlePointerLeave}
    onclick={gestures.handleSurfaceClick}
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
        animateFlow={!wireMotionPaused && !prefersReducedMotion}
        oninsert={handleEdgeInsert}
        ondisconnect={handleEdgeDisconnect}
      />

      <div role="row" aria-label={isFormula ? 'Formula flow' : 'Automation flow blocks'}>
        {#each topLevelNodes as node (node.id)}
          {@const rect = layout.nodes[node.id] ?? {
            id: node.id,
            x: node.pos.x,
            y: node.pos.y,
            width: NODE_WIDTH,
            height: NODE_HEIGHT,
            portY: NODE_PORT_Y,
            ports: [],
          }}
          {@const problems = problemsByNode[node.id] ?? []}
          {#if node.kind === 'for_each' || node.kind === 'map_list'}
            {@const mapOutType =
              node.kind === 'map_list'
                ? resolveMapListOutputType(node, graph, values, catalog)
                : null}
            {@const hasAnchors = Boolean(
              findLoopStartNode(graph, node.id) || findLoopEndNode(graph, node.id),
            )}
            <FlowLoopContainer
              id={node.id}
              kind={node.kind}
              title={nodeTitle(graph, values, node)}
              summary={nodeSummary(node, values, graph)}
              itemName={loopContainerItemName(node)}
              readOnlyItems={node.kind === 'for_each' ? isLoopReadOnly(graph, node.id) : false}
              outputTypeLabel={mapOutType ? compactTypeLabel(mapOutType) : null}
              outputTypeTitle={mapOutType ? flowTypeLabel(mapOutType) : null}
              {hasAnchors}
              x={rect.x}
              y={rect.y}
              width={rect.width}
              height={rect.height}
              portY={rect.portY}
              ports={rect.ports}
              portStates={portStatesByNode[node.id] ?? {}}
              errorPorts={errorPortsByNode[node.id] ?? {}}
              selected={selectedNodeId === node.id}
              focused={activeFocusId === node.id}
              {canEdit}
              touchDeleteOpen={touchDeleteNodeId === node.id}
              errorCount={problems.length}
              errorSummary={problemSummary(problems)}
              errorRelated={errorNodeIds.has(node.id)}
              errorFocused={focusedErrorNodeIds.has(node.id)}
              innerCount={node.bodyNodeIds.length}
              remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
              {onselect}
              onfocus={(id) => (focusedNodeId = id)}
              ondelete={(id) => {
                if (touchDeleteNodeId === id) touchDeleteNodeId = null
                handleRemoveNode(id)
              }}
              ontouchdeleteopen={handleTouchDeleteOpen}
              onaddinner={(loopId, anchor) =>
                openPalette({ parentLoopId: loopId }, anchor)}
              onpointerdragstart={gestures.handleNodeDragStart}
              onportpointerdown={gestures.handlePortPointerDown}
              onportclick={gestures.handlePortClick}
              onhover={(id) => (hoveredNodeId = id)}
              onkeydown={handleNodeKeyDown}
            />
            {#each containerInnerChildren(graph, node) as child (child.id)}
              {@const childRect = layout.nodes[child.id]}
              {#if childRect}
                {@const childProblems = problemsByNode[child.id] ?? []}
                {@const childAnchor =
                  child.kind === 'loop_start'
                    ? 'start'
                    : child.kind === 'loop_end'
                      ? 'end'
                      : null}
                <FlowNodeCard
                  id={child.id}
                  category={cardCategory(graph, child)}
                  variant={cardVariant(child)}
                  anchor={childAnchor}
                  icon={cardIcon(graph, child)}
                  kindLabel={nodeKindLabel(graph, child)}
                  title={nodeTitle(graph, values, child)}
                  summary={cardSummary(graph, values, child)}
                  outputTypeLabel={cardOutputTypeLabel(graph, values, catalog, child)}
                  outputTypeTitle={cardOutputTypeTitle(graph, values, catalog, child)}
                  valueTypeName={cardValueTypeName(graph, values, catalog, child)}
                  x={childRect.x}
                  y={childRect.y}
                  width={childRect.width}
                  height={childRect.height}
                  portY={childRect.portY}
                  ports={childRect.ports}
                  portStates={portStatesByNode[child.id] ?? {}}
                  errorPorts={errorPortsByNode[child.id] ?? {}}
                  selected={selectedNodeId === child.id}
                  focused={activeFocusId === child.id}
                  {canEdit}
                  deletable={isDeletableNode(graph, child)}
                  touchDeleteOpen={touchDeleteNodeId === child.id}
                  errorCount={childProblems.length}
                  errorSummary={problemSummary(childProblems)}
                  errorRelated={errorNodeIds.has(child.id)}
                  errorFocused={focusedErrorNodeIds.has(child.id)}
                  collisionText={collisionNodeIds.has(child.id)
                    ? 'Multiple branches write this same target'
                    : null}
                  remoteSelectors={remoteSelectorsByNode.get(child.id) ?? []}
                  {onselect}
                  onfocus={(id) => (focusedNodeId = id)}
                  ondelete={(id) => {
                    if (touchDeleteNodeId === id) touchDeleteNodeId = null
                    handleRemoveNode(id)
                  }}
                  ontouchdeleteopen={handleTouchDeleteOpen}
                  {onrenameport}
                  onportpointerdown={gestures.handlePortPointerDown}
                  onportclick={gestures.handlePortClick}
                  onhover={(id) => (hoveredNodeId = id)}
                  onkeydown={handleNodeKeyDown}
                />
              {/if}
            {/each}
          {:else}
            <FlowNodeCard
              id={node.id}
              category={cardCategory(graph, node)}
              variant={cardVariant(node)}
              icon={cardIcon(graph, node)}
              kindLabel={nodeKindLabel(graph, node)}
              title={nodeTitle(graph, values, node)}
              summary={cardSummary(graph, values, node)}
              outputTypeLabel={cardOutputTypeLabel(graph, values, catalog, node)}
              outputTypeTitle={cardOutputTypeTitle(graph, values, catalog, node)}
              valueTypeName={cardValueTypeName(graph, values, catalog, node)}
              x={rect.x}
              y={rect.y}
              width={rect.width}
              height={rect.height}
              portY={rect.portY}
              ports={rect.ports}
              portStates={portStatesByNode[node.id] ?? {}}
              errorPorts={errorPortsByNode[node.id] ?? {}}
              selected={selectedNodeId === node.id}
              focused={activeFocusId === node.id}
              {canEdit}
              deletable={isDeletableNode(graph, node)}
              touchDeleteOpen={touchDeleteNodeId === node.id}
              errorCount={problems.length}
              errorSummary={problemSummary(problems)}
              errorRelated={errorNodeIds.has(node.id)}
              errorFocused={focusedErrorNodeIds.has(node.id)}
              collisionText={collisionNodeIds.has(node.id)
                ? 'Multiple branches write this same target'
                : null}
              remoteSelectors={remoteSelectorsByNode.get(node.id) ?? []}
              {onselect}
              onfocus={(id) => (focusedNodeId = id)}
              ondelete={(id) => {
                if (touchDeleteNodeId === id) touchDeleteNodeId = null
                handleRemoveNode(id)
              }}
              ontouchdeleteopen={handleTouchDeleteOpen}
              {onrenameport}
              onpointerdragstart={gestures.handleNodeDragStart}
              onportpointerdown={gestures.handlePortPointerDown}
              onportclick={gestures.handlePortClick}
              onhover={(id) => (hoveredNodeId = id)}
              onkeydown={handleNodeKeyDown}
            />
          {/if}
        {/each}
      </div>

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

  <FlowToolbar
    bind:this={toolbarRef}
    {graph}
    {catalog}
    zoom={viewport.zoom}
    {canEdit}
    {isFormula}
    {atNodeLimit}
    {prefersReducedMotion}
    {wireMotionPaused}
    onzoomstep={gestures.zoomStep}
    onresetzoom={gestures.resetZoom}
    onfit={handleFitClick}
    ontidy={handleTidy}
    ontogglewiremotion={() => (wireMotionPaused = !wireMotionPaused)}
    {onaddtrigger}
    onaddstep={(kind) => onaddstep({}, kind)}
    onopenfilteredpalette={(filterKinds, anchor) => openPalette({ filterKinds }, anchor)}
  />

  <FlowNodePalette
    open={paletteOpen}
    options={paletteOptions}
    spliceSteps={paletteSpliceSteps}
    dropSteps={paletteDropSteps}
    anchorRect={paletteAnchor}
    boundsRect={canvasBoundsRect}
    onselect={handlePaletteSelect}
    onselectstep={handlePaletteSpliceSelect}
    onselectdrop={handlePaletteDropSelect}
    onclose={() => closePalette(true)}
  />

  <FlowValuePickerPopover
    picker={valuePicker}
    {graph}
    {values}
    {catalog}
    {surface}
    canSpawnConstant={Boolean(onspawnconstantforport)}
    allowBlockDrop={Boolean(oncreatedropnode)}
    onselectpill={chooseValuePickerPill}
    onselectcreate={chooseValuePickerCreate}
    onclose={closeValuePicker}
  />
</div>
