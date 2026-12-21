<script lang="ts">
  import "@/styles/automations.css";
  import "@/styles/automation-flow.css";
  import { flushSync, onDestroy, onMount, tick, untrack } from "svelte";
  import type { PluginCatalog } from "@/lib/api/plugins";
  import { announceStatus } from "@/lib/app/core/notices.svelte";
  import type {
    AwarenessFlowPointer,
    AwarenessFlowSelection,
    AwarenessFlowView,
  } from "@/lib/collab/awareness";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import {
    type DslType,
    formatTraceDuration,
  } from "@/lib/models/automations/automations";
  import type { ExpressionValues } from "@/lib/models/automations/expressionValues";
  import {
    type AddableNodeKind,
    aggregatedProblemsForScope,
    type ConditionOperator,
    canConnectPorts,
    canOpenMapList,
    compactTypeLabel,
    compareNodeIds,
    type DataPill,
    type DroppableStep,
    droppableStepsForPort,
    type FlowGraph,
    type FlowPaletteGroup,
    type FlowProblem,
    type FlowTraceOverlay,
    findLoopStartNode,
    flowTypeLabel,
    type InsertableStep,
    insertableStepsBetween,
    isLoopContainerNode,
    isNodeInScope,
    isReferenceWriteGate,
    MAX_FLOW_NODES,
    mapAncestorIds,
    type NodePosition,
    type PortKind,
    resolveLoopItemType,
    resolveMapListOutputType,
    resolvePortOutputType,
    type SlotValue,
    type TransformConfig,
    type TriggerEvent,
    type ValuePortCreateOption,
    type ValueRef,
  } from "@/lib/models/automations/flowGraph";
  import {
    cubicBezierPath,
    FLOW_GRID_SIZE,
    type FlowEdgeLod,
    type FlowLayout,
    type FlowNodeLod,
    NODE_HEIGHT,
    NODE_PORT_Y,
    NODE_WIDTH,
    resolveEffectiveNodeLod,
    resolveFlowLod,
    snapToFlowGrid,
    VALUE_NODE_HEIGHT,
    VALUE_NODE_WIDTH,
  } from "@/lib/models/automations/flowLayout";
  import {
    followViewport,
    type Point,
    type Rect,
    revealViewport,
    type Viewport,
    viewOf,
  } from "@/lib/models/canvas/canvas";
  import FlowEdgeSvg, {
    type FlowDraftWire,
    type FlowEdgeRenderItem,
    MAX_ANIMATED_WIRE_EDGES,
  } from "./FlowEdgeSvg.svelte";
  import FlowIcon from "./FlowIcon.svelte";
  import FlowNodeCard from "./FlowNodeCard.svelte";
  import FlowNodePalette, {
    buildPaletteOptions,
    type FlowPaletteOption,
  } from "./FlowNodePalette.svelte";
  import FlowToolbar, {
    type ToolbarPaletteMode,
    toolbarPaletteGroupsFor,
  } from "./FlowToolbar.svelte";
  import FlowValuePickerPopover, {
    type FlowAnchorBox,
    type FlowValuePickerState,
  } from "./FlowValuePickerPopover.svelte";
  import {
    bridgeStepsBetween,
    computeEnsureNodeVisibleViewport,
    createFlowCanvasGestures,
    type FlowNodeDragState,
    type FlowPendingConnect,
    type FlowWireDragState,
    findSpatialNeighbor,
  } from "./flowCanvasGestures";
  import {
    cardCategory,
    cardIcon,
    cardMapSummary,
    cardOutputTypeLabel,
    cardOutputTypeTitle,
    cardSummary,
    cardValueTypeName,
    cardVariant,
    edgeEndLabel,
    isDeletableNode,
    mapScopeBreadcrumbLabel,
    nodeKindLabel,
    nodeTitle,
    problemSummary,
  } from "./flowCanvasPresentation";
  import type {
    FlowPortVisualState,
    FlowRemoteSelector,
  } from "./flowCardTypes";

  interface PaletteTarget {
    parentLoopId?: string;
    afterNodeId?: string;
    filterGroups?: readonly FlowPaletteGroup[];
    filterKinds?: readonly AddableNodeKind[];
  }

  interface Props {
    graph: FlowGraph;
    flowName?: string;
    layout: FlowLayout;
    values: ExpressionValues;
    catalog: PluginCatalog | null;
    problemsByNode: Readonly<Record<string, FlowProblem[]>>;
    errorNodeIds?: ReadonlySet<string>;
    errorEdgeIds?: ReadonlySet<string>;
    focusedErrorNodeIds?: ReadonlySet<string>;
    focusedErrorEdgeIds?: ReadonlySet<string>;
    collisionNodeIds: ReadonlySet<string>;
    selectedNodeId: string | null;

    mapStack?: readonly string[];
    canEdit: boolean;
    expanded?: boolean;
    canUndo?: boolean;
    canRedo?: boolean;
    isMacPlatform?: boolean;

    remotePointers?: readonly AwarenessFlowPointer[];
    remoteSelections?: readonly AwarenessFlowSelection[];
    remoteViews?: readonly AwarenessFlowView[];
    followed?: AwarenessFlowView | null;

    traceOverlay?: FlowTraceOverlay | null;

    traceFocusedNodeId?: string | null;
    onselect: (nodeId: string | null) => void;

    oneditnode?: (nodeId: string) => void;
    onopenmap?: (mapNodeId: string) => void;
    onclosemap?: () => void;
    onjumptoscope?: (depth: number) => void;
    onaddstep: (
      target: {
        parentLoopId?: string;
        afterNodeId?: string;
        pos?: NodePosition;
        ref?: ValueRef;
        value?: SlotValue;
        transformConfig?: TransformConfig;
        connectGate?: boolean;
        pluginInstallationId?: string;
        functionName?: string;
        triggerName?: string;
        events?: TriggerEvent[];
      },
      kind: AddableNodeKind,
    ) => void;
    oncreatedropnode?: (
      anchorNodeId: string,
      anchorPortId: string,
      direction: "out" | "in",
      step: DroppableStep,
      dropPos: NodePosition,
    ) => void;
    onspawnvalueforport?: (
      targetNodeId: string,
      targetPortId: string,
      ref: ValueRef,
      dropPos?: NodePosition,
    ) => boolean | undefined;
    onspawnconstantforport?: (
      targetNodeId: string,
      targetPortId: string,
      slotValue: SlotValue,
      recordType?: DslType,
      dropPos?: NodePosition,
    ) => boolean | undefined;
    oninsertstep: (edgeId: string, step: InsertableStep) => void;
    oninsertbridge?: (
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
      operator: ConditionOperator,
    ) => void;
    onconnectports: (
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
    ) => void;
    ondisconnectedge: (edgeId: string) => void;
    onremovenode: (nodeId: string) => void;
    onmovenode: (nodeId: string, pos: NodePosition) => void;
    onmovenodestart?: (nodeId: string) => void;
    onmovenodeend?: (nodeId: string) => void;
    onrenameport?: (nodeId: string, portId: string, name: string) => void;
    ontidy: () => void;
    ontoggleexpanded?: () => void;
    onundo?: () => void;
    onredo?: () => void;
    onpointer?: (point: { x: number; y: number } | null) => void;
    onview?: (view: { x: number; y: number; zoom: number } | null) => void;
    onstopfollow?: () => void;
  }

  let {
    graph,
    flowName,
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
    mapStack = [],
    canEdit,
    expanded = false,
    canUndo = false,
    canRedo = false,
    isMacPlatform = false,
    remotePointers = [],
    remoteSelections = [],
    remoteViews = [],
    followed = null,
    traceOverlay = null,
    traceFocusedNodeId = null,
    onselect,
    oneditnode,
    onopenmap,
    onclosemap,
    onjumptoscope,
    onaddstep,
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
    ontoggleexpanded,
    onundo,
    onredo,
    onpointer,
    onview,
    onstopfollow,
  }: Props = $props();

  function readRootFontSizePx(): number {
    if (
      typeof document === "undefined" ||
      typeof getComputedStyle !== "function"
    ) {
      return 16;
    }
    const parsed = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
  }

  function readDevicePixelRatio(): number {
    if (typeof window === "undefined") return 1;
    const dpr = window.devicePixelRatio;
    return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  }

  let surface = $state<HTMLDivElement | null>(null);
  let toolbarRef = $state<FlowToolbar | null>(null);
  let surfaceSize = $state({ width: 960, height: 560 });
  let hasMeasuredSurfaceSize = false;
  let rootFontSizePx = $state(readRootFontSizePx());
  let devicePixelRatio = $state(readDevicePixelRatio());
  let viewport = $state<Viewport>({ x: 32, y: 40, zoom: 1 });
  const currentZoom = $derived(viewport.zoom);
  const inverseZoom = $derived(1 / currentZoom);
  const ZOOM_SETTLE_MS = 150;
  let zoomActive = $state(false);
  let zoomSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  function clearZoomActivity(): void {
    if (zoomSettleTimer !== null) {
      clearTimeout(zoomSettleTimer);
      zoomSettleTimer = null;
    }
    if (zoomActive) zoomActive = false;
  }

  function markZoomActivity(): void {
    if (destroyed) return;
    if (typeof document !== "undefined" && document.hidden) {
      clearZoomActivity();
      return;
    }
    if (!zoomActive) zoomActive = true;
    if (zoomSettleTimer !== null) clearTimeout(zoomSettleTimer);
    zoomSettleTimer = setTimeout(() => {
      zoomSettleTimer = null;
      if (destroyed) return;
      zoomActive = false;
    }, ZOOM_SETTLE_MS);
  }

  let lastLod: { nodeLod: FlowNodeLod; edgeLod: FlowEdgeLod } | undefined;
  const lodState = $derived.by(() => {
    const next = resolveFlowLod(
      {
        zoom: currentZoom,
        rootFontSizePx,
        devicePixelRatio,
      },
      lastLod,
      zoomActive,
    );
    lastLod = { nodeLod: next.nodeLod, edgeLod: next.edgeLod };
    return next;
  });
  const baseNodeLod = $derived(lodState.nodeLod);
  const baseEdgeLod = $derived(lodState.edgeLod);
  const gridStep = $derived(
    Math.max(
      1,
      (currentZoom < 0.5 ? FLOW_GRID_SIZE * 5 : FLOW_GRID_SIZE) * currentZoom,
    ),
  );
  const gridOffsetX = $derived(
    Math.min(
      0,
      Math.max(
        -gridStep,
        (((viewport.x % gridStep) + gridStep) % gridStep) - gridStep,
      ),
    ),
  );
  const gridOffsetY = $derived(
    Math.min(
      0,
      Math.max(
        -gridStep,
        (((viewport.y % gridStep) + gridStep) % gridStep) - gridStep,
      ),
    ),
  );
  let hasInitialFit = false;
  let viewportAutoFitted = true;
  const scopeViewports = new Map<
    string,
    { viewport: Viewport; autoFitted: boolean }
  >();
  let heroCardNodeId = $state<string | null>(null);
  let heroStageActive = $state(false);
  let scopeTransitioning = $state(false);
  let transitionGen = 0;

  const activeScopeId = $derived<string | null>(
    mapStack.length > 0 ? (mapStack[mapStack.length - 1] ?? null) : null,
  );
  const inMapScope = $derived(activeScopeId !== null);
  const activeMapNode = $derived(
    activeScopeId ? (graph.nodes[activeScopeId] ?? null) : null,
  );
  const activeScopeTypePill = $derived.by(() => {
    if (!isLoopContainerNode(activeMapNode)) return null;
    const inItem = resolveLoopItemType(
      activeMapNode,
      graph,
      values,
      catalog,
    ) ?? {
      type: "any" as const,
    };
    const outList = resolveMapListOutputType(
      activeMapNode,
      graph,
      values,
      catalog,
    );
    const inLabel = compactTypeLabel({ type: "list", item: inItem });
    const outLabel = compactTypeLabel(outList);
    return `${inLabel} → ${outLabel}`;
  });
  const activeScopeTypeTitle = $derived.by(() => {
    if (!isLoopContainerNode(activeMapNode)) return null;
    const inItem = resolveLoopItemType(
      activeMapNode,
      graph,
      values,
      catalog,
    ) ?? {
      type: "any" as const,
    };
    const outList = resolveMapListOutputType(
      activeMapNode,
      graph,
      values,
      catalog,
    );
    return activeMapNode.kind === "filter_list"
      ? `Filters ${flowTypeLabel({ type: "list", item: inItem })}`
      : `Maps ${flowTypeLabel({ type: "list", item: inItem })} to ${flowTypeLabel(outList)}`;
  });

  const activeScopeTrace = $derived.by(() => {
    if (!inMapScope || !activeScopeId || !traceOverlay) return null;
    const status = traceOverlay.statusByNodeId.get(activeScopeId) ?? null;
    const durationUs = traceOverlay.durationByNodeId.get(activeScopeId) ?? null;
    const visited = traceOverlay.visitedNodeIds.has(activeScopeId);
    return {
      status: status ?? (visited ? "ok" : "unvisited"),
      durationUs,
    } as const;
  });

  let spaceHeld = $state(false);
  let panning = $state(false);
  let wireMotionPaused = $state(false);
  let prefersReducedMotion = $state(false);

  $effect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    prefersReducedMotion = mq.matches;
    const onChange = (event: MediaQueryListEvent) => {
      prefersReducedMotion = event.matches;
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  });

  let draggingNode = $state<FlowNodeDragState | null>(null);
  let wireDrag = $state<FlowWireDragState | null>(null);
  let pendingConnect = $state<FlowPendingConnect | null>(null);

  let wireNotice = $state<string | null>(null);
  let wireNoticeTimer: ReturnType<typeof setTimeout> | null = null;

  let hoveredNodeId = $state<string | null>(null);
  let focusedNodeId = $state<string | null>(null);
  let domFocusedNodeId = $state<string | null>(null);
  let keyboardEdgeActions = $state(false);
  let lastSelectedId = untrack(() => selectedNodeId);
  let lastNodeCount = untrack(() => Object.keys(graph.nodes).length);
  let preInspectorViewport: Viewport | null = null;
  let valuePicker = $state<FlowValuePickerState | null>(null);
  let valuePickerTriggerEl: HTMLElement | null = null;
  let paletteOpen = $state(false);
  let paletteOpenedByKey = $state<string | null>(null);
  let paletteTarget = $state<PaletteTarget | null>(null);
  let paletteSpliceEdgeId = $state<string | null>(null);
  let paletteBridge = $state<{
    fromNodeId: string;
    fromPortId: string;
    toNodeId: string;
    toPortId: string;
    steps: readonly InsertableStep[];
  } | null>(null);
  let paletteDrop = $state<{
    direction: "out" | "in";
    anchorNodeId: string;
    anchorPortId: string;
    portKind: PortKind;
    portValueTypeName?: string;
    anchorCanvas: Point;
    dropCanvas: Point;
  } | null>(null);
  let paletteAnchor = $state<FlowAnchorBox | null>(null);
  let paletteTriggerEl: HTMLElement | null = null;

  const isFormula = $derived(graph.mode === "formula");
  const atNodeLimit = $derived(
    Object.keys(graph.nodes).length >= MAX_FLOW_NODES,
  );

  function showWireNotice(message: string): void {
    wireNotice = message;
    announceStatus(message);
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer);
    wireNoticeTimer = setTimeout(() => {
      wireNotice = null;
    }, 4500);
  }

  function anchorForButtonOrSurface(btn: HTMLElement | null): HTMLElement {
    return btn ?? surface ?? document.body;
  }

  let cameraAnimFrame: number | null = null;

  function cancelCameraAnimation(): void {
    if (
      cameraAnimFrame !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(cameraAnimFrame);
    }
    cameraAnimFrame = null;
  }

  function animateViewportTo(target: Viewport, durationMs = 260): void {
    clearZoomActivity();
    cancelCameraAnimation();
    gestures.cancelPendingMoveView();
    if (
      prefersReducedMotion ||
      typeof requestAnimationFrame !== "function" ||
      durationMs <= 0
    ) {
      gestures.moveView(target, true);
      return;
    }
    const start = { ...viewport };
    if (
      Math.abs(target.x - start.x) < 0.5 &&
      Math.abs(target.y - start.y) < 0.5 &&
      Math.abs(target.zoom - start.zoom) < 0.002
    ) {
      gestures.moveView(target, true);
      return;
    }
    preInspectorViewport = null;
    const startedAt = performance.now();
    const step = (now: number) => {
      const elapsed = now - startedAt;
      const rawT = Math.min(1, Math.max(0, elapsed / durationMs));
      const eased = 1 - (1 - rawT) ** 3;
      viewport = {
        x: start.x + (target.x - start.x) * eased,
        y: start.y + (target.y - start.y) * eased,
        zoom: start.zoom + (target.zoom - start.zoom) * eased,
      };
      if (rawT < 1) {
        cameraAnimFrame = requestAnimationFrame(step);
      } else {
        cameraAnimFrame = null;
      }
    };
    cameraAnimFrame = requestAnimationFrame(step);
  }

  const gestures = createFlowCanvasGestures({
    getSurface: () => surface,
    getSurfaceSize: () => surfaceSize,
    getViewport: () => viewport,
    setViewport: (next, programmatic = false) => {
      cancelCameraAnimation();
      preInspectorViewport = null;
      if (!programmatic) viewportAutoFitted = false;
      viewport = next;
    },
    onZoomActivity: markZoomActivity,
    onZoomClear: clearZoomActivity,
    getGraph: () => graph,
    getLayout: () => layout,
    getValues: () => values,
    getCatalog: () => catalog,
    canEdit: () => canEdit,
    isFormula: () => isFormula,
    isInMapScope: () => inMapScope,
    atNodeLimit: () => atNodeLimit,
    isFollowing: () => followed !== null,
    hasInsertBridge: () => Boolean(oninsertbridge),
    hasCreateDropNode: () => Boolean(oncreatedropnode),
    getSelectedNodeId: () => selectedNodeId,
    isPaletteOpen: () => paletteOpen,
    isValuePickerOpen: () => valuePicker !== null,
    getSpaceHeld: () => spaceHeld,
    setSpaceHeld: (held) => {
      spaceHeld = held;
    },
    getPanning: () => panning,
    setPanning: (next) => {
      panning = next;
    },
    getDraggingNode: () => draggingNode,
    setDraggingNode: (next) => {
      draggingNode = next;
    },
    getWireDrag: () => wireDrag,
    setWireDrag: (next) => {
      wireDrag = next;
    },
    getPendingConnect: () => pendingConnect,
    setPendingConnect: (next) => {
      pendingConnect = next;
    },
    clearWireNotice: () => {
      wireNotice = null;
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
    onAddStep: (kind) => {
      toolbarRef?.closeCompactAddMenu();
      onaddstep(activeScopeId ? { parentLoopId: activeScopeId } : {}, kind);
    },
    onFit: handleFitClick,
    onTidy: handleTidy,
    onPointer: (pt) => onpointer?.(pt),
    onStopFollow: () => onstopfollow?.(),
    onCloseMap: () => onclosemap?.(),
    openAddMenu: (openedByKey?: string) => {
      if (toolbarRef?.openCompactAddMenu()) return;
      openPalette(
        { parentLoopId: activeScopeId ?? undefined },
        anchorForButtonOrSurface(
          toolbarRef?.getButtonAnchor("trigger") ?? null,
        ),
        openedByKey ?? null,
      );
    },
    openFilteredPalette: (mode: ToolbarPaletteMode, openedByKey?: string) => {
      toolbarRef?.closeCompactAddMenu();
      openPalette(
        {
          parentLoopId: activeScopeId ?? undefined,
          filterGroups: toolbarPaletteGroupsFor(mode),
        },
        anchorForButtonOrSurface(toolbarRef?.getButtonAnchor(mode) ?? null),
        openedByKey ?? null,
      );
    },
    openBridgePalette,
    openWireDropPalette,
    openValuePickerForPort,
    openPulledValuePicker: (picker, triggerEl) => {
      closePalette(false);
      valuePickerTriggerEl = triggerEl;
      valuePicker = picker;
    },
    closePalette,
    closeValuePicker,
  });

  const scopeNodes = $derived.by(() =>
    Object.values(graph.nodes)
      .filter((n) => isNodeInScope(n, activeScopeId))
      .sort((a, b) => compareNodeIds(a.id, b.id)),
  );

  const scopedRemotePointers = $derived(
    remotePointers.filter((p) => (p.scope ?? null) === activeScopeId),
  );

  const remoteSelectorsByNode = $derived.by(() => {
    const map = new Map<string, FlowRemoteSelector[]>();
    for (const sel of remoteSelections) {
      const entry: FlowRemoteSelector = {
        clientId: sel.clientId,
        name: sel.name,
        color: sel.color,
        avatar: sel.avatar,
      };
      for (const nodeId of sel.nodeIds) {
        const list = map.get(nodeId);
        if (list) list.push(entry);
        else map.set(nodeId, [entry]);
      }
    }
    return map;
  });
  const remoteEditingInsideByMap = $derived.by(() => {
    const byMap = new Map<string, FlowRemoteSelector[]>();
    const add = (mapId: string, person: FlowRemoteSelector) => {
      let list = byMap.get(mapId);
      if (!list) {
        list = [];
        byMap.set(mapId, list);
      }
      if (!list.some((existing) => existing.clientId === person.clientId)) {
        list.push(person);
      }
    };
    const markAncestors = (
      targetNodeId: string,
      person: FlowRemoteSelector,
      includeSelf: boolean,
    ) => {
      if (includeSelf && isLoopContainerNode(graph.nodes[targetNodeId])) {
        add(targetNodeId, person);
      }
      for (const ancId of mapAncestorIds(graph, targetNodeId)) {
        add(ancId, person);
      }
    };
    for (const sel of remoteSelections) {
      const person: FlowRemoteSelector = {
        clientId: sel.clientId,
        name: sel.name,
        color: sel.color,
        avatar: sel.avatar,
      };
      for (const nodeId of sel.nodeIds) {
        markAncestors(nodeId, person, false);
      }
    }
    for (const ptr of remotePointers) {
      if (!ptr.scope) continue;
      markAncestors(
        ptr.scope,
        {
          clientId: ptr.clientId,
          name: ptr.name,
          color: ptr.color,
          avatar: ptr.avatar,
        },
        true,
      );
    }
    for (const view of remoteViews) {
      if (!view.scope) continue;
      markAncestors(
        view.scope,
        {
          clientId: view.clientId,
          name: view.name,
          color: view.color,
          avatar: view.avatar,
        },
        true,
      );
    }
    return byMap;
  });

  const activeFocusId = $derived.by(() => {
    if (
      focusedNodeId &&
      graph.nodes[focusedNodeId] &&
      isNodeInScope(graph.nodes[focusedNodeId], activeScopeId)
    ) {
      return focusedNodeId;
    }
    if (
      selectedNodeId &&
      graph.nodes[selectedNodeId] &&
      isNodeInScope(graph.nodes[selectedNodeId], activeScopeId)
    ) {
      return selectedNodeId;
    }
    return scopeNodes[0]?.id ?? null;
  });

  const activeDomFocusId = $derived(
    domFocusedNodeId &&
      graph.nodes[domFocusedNodeId] &&
      isNodeInScope(graph.nodes[domFocusedNodeId], activeScopeId)
      ? domFocusedNodeId
      : null,
  );

  const highlightedNodeId = $derived(
    hoveredNodeId ?? selectedNodeId ?? activeDomFocusId,
  );

  const paletteOptions = $derived(
    paletteTarget
      ? buildPaletteOptions(graph, {
          parentLoopId: paletteTarget.parentLoopId,
          afterNodeId: paletteTarget.afterNodeId,
          values,
          catalog,
          filterGroups: paletteTarget.filterGroups,
          filterKinds: paletteTarget.filterKinds,
        })
      : [],
  );

  const paletteSpliceSteps = $derived<readonly InsertableStep[] | null>(
    paletteBridge
      ? paletteBridge.steps
      : paletteSpliceEdgeId
        ? insertableStepsBetween(graph, paletteSpliceEdgeId, values, catalog)
        : null,
  );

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
  );

  const canvasBoundsRect = $derived.by(() => {
    if (!paletteOpen || !surface) return null;
    const r = surface.getBoundingClientRect();
    return r.width > 0 && r.height > 0
      ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
      : null;
  });
  const EMPTY_PORT_STATES: Record<string, FlowPortVisualState> = {};
  const EMPTY_PORT_STATES_BY_NODE: Record<
    string,
    Record<string, FlowPortVisualState>
  > = {};
  const EMPTY_ERROR_PORTS: Record<string, string> = {};
  const EMPTY_PROBLEMS: readonly FlowProblem[] = [];
  const EMPTY_REMOTE_SELECTORS: readonly FlowRemoteSelector[] = [];

  const isConnecting = $derived(Boolean(wireDrag || pendingConnect));
  const isDraggingWire = $derived(Boolean(wireDrag?.moved));
  const isDraggingNode = $derived(Boolean(draggingNode?.moved));
  const draggingNodeId = $derived(
    draggingNode?.moved ? draggingNode.nodeId : null,
  );
  const wireAnchorNodeId = $derived(
    wireDrag?.anchorNodeId ?? pendingConnect?.fromNodeId ?? null,
  );
  const wireHoverNodeId = $derived(wireDrag?.hoverTarget?.nodeId ?? null);
  const activeGesturePointerId = $derived(
    draggingNode?.pointerId ?? wireDrag?.pointerId ?? null,
  );
  const portCompatKey = $derived(
    wireDrag
      ? `${wireDrag.direction}\u0000${wireDrag.anchorNodeId}\u0000${wireDrag.anchorPortId}`
      : pendingConnect
        ? `out\u0000${pendingConnect.fromNodeId}\u0000${pendingConnect.fromPortId}`
        : "",
  );
  const portStatesByNode = $derived.by(() => {
    if (!portCompatKey) return EMPTY_PORT_STATES_BY_NODE;
    const sep1 = portCompatKey.indexOf("\u0000");
    const sep2 = portCompatKey.indexOf("\u0000", sep1 + 1);
    const direction = portCompatKey.slice(0, sep1) as "in" | "out";
    const anchorNodeId = portCompatKey.slice(sep1 + 1, sep2);
    const anchorPortId = portCompatKey.slice(sep2 + 1);
    const byNode: Record<string, Record<string, FlowPortVisualState>> = {};

    if (direction === "in") {
      byNode[anchorNodeId] = {
        [`in:${anchorPortId}`]: "active",
      };
      for (const [nodeId, rect] of Object.entries(layout.nodes)) {
        for (const port of rect.ports) {
          if (port.side !== "out") continue;
          const check = canConnectPorts(
            graph,
            nodeId,
            port.id,
            anchorNodeId,
            anchorPortId,
            values,
            catalog,
          );
          let map = byNode[nodeId];
          if (!map) {
            map = {};
            byNode[nodeId] = map;
          }
          map[`out:${port.id}`] = check.ok ? "compatible" : "incompatible";
        }
      }
      return byNode;
    }

    byNode[anchorNodeId] = { [`out:${anchorPortId}`]: "active" };
    for (const [nodeId, rect] of Object.entries(layout.nodes)) {
      for (const port of rect.ports) {
        if (port.side !== "in") continue;
        const check = canConnectPorts(
          graph,
          anchorNodeId,
          anchorPortId,
          nodeId,
          port.id,
          values,
          catalog,
        );
        const bridgeable =
          !check.ok &&
          bridgeStepsBetween(
            graph,
            values,
            catalog,
            Boolean(oninsertbridge),
            anchorNodeId,
            anchorPortId,
            nodeId,
            port.id,
          ) !== null;
        let map = byNode[nodeId];
        if (!map) {
          map = {};
          byNode[nodeId] = map;
        }
        map[`in:${port.id}`] =
          check.ok || bridgeable ? "compatible" : "incompatible";
      }
    }
    return byNode;
  });
  const errorPortsByNode = $derived.by(() => {
    const byNode: Record<string, Record<string, string>> = {};
    const markPort = (
      nodeId: string,
      side: "in" | "out",
      portId: string,
      message: string,
    ) => {
      let map = byNode[nodeId];
      if (!map) {
        map = {};
        byNode[nodeId] = map;
      }
      const key = `${side}:${portId}`;
      if (!map[key]) map[key] = message;
    };
    if (errorEdgeIds.size > 0) {
      for (const edge of graph.edges) {
        if (!errorEdgeIds.has(edge.id)) continue;
        const targetId = edge.toNodeId;
        const targetProblems = problemsByNode[targetId] ?? [];
        let msg = targetProblems[0]?.message;
        if (!msg) {
          let dataType: string | undefined;
          if (edge.kind === "bool") {
            dataType = "bool";
          } else {
            const fromNode = graph.nodes[edge.fromNodeId];
            if (fromNode) {
              const vt = resolvePortOutputType(
                fromNode,
                edge.fromPortId,
                graph,
                values,
                catalog,
              );
              if (vt) dataType = flowTypeLabel(vt);
            }
          }
          msg = dataType
            ? `Incompatible connection (${dataType})`
            : "Connection issue";
        }
        markPort(targetId, "in", edge.toPortId, msg);
      }
    }
    for (const [nodeId, probs] of Object.entries(problemsByNode)) {
      const node = graph.nodes[nodeId];
      if (!node) continue;
      for (const prob of probs) {
        const side = prob.portSide ?? "in";
        if (prob.portId) {
          markPort(nodeId, side, prob.portId, prob.message);
        }
        if (prob.portIds) {
          for (const pid of prob.portIds) {
            markPort(nodeId, side, pid, prob.message);
          }
        }
      }
      if (node.kind === "set" || node.kind === "append") {
        const targetProb = probs.find((p) =>
          /target|list or checklist/i.test(p.message),
        );
        if (targetProb) markPort(nodeId, "in", "target", targetProb.message);
      }
      if (
        node.kind === "value_source" &&
        isReferenceWriteGate(graph, node, values)
      ) {
        const setProb = probs.find((p) =>
          /Connect a value to Set/i.test(p.message),
        );
        if (setProb) markPort(nodeId, "in", "set", setProb.message);
        const appendProb = probs.find((p) =>
          /Connect an item to Add item|Add item is not available/i.test(
            p.message,
          ),
        );
        if (appendProb) markPort(nodeId, "in", "append", appendProb.message);
      }
      if (!node.parentLoopId) {
        const whenProb = probs.find((p) => /^Connect When\b/i.test(p.message));
        if (whenProb) markPort(nodeId, "in", "gate", whenProb.message);
      }
    }
    return byNode;
  });

  const draftWire = $derived.by<FlowDraftWire | null>(() => {
    if (wireDrag?.moved) {
      const targetPoint = wireDrag.hoverTarget?.check.ok
        ? wireDrag.hoverTarget.snapCanvas
        : wireDrag.currentCanvas;
      const { d } =
        wireDrag.direction === "out"
          ? cubicBezierPath(wireDrag.anchorCanvas, targetPoint)
          : cubicBezierPath(targetPoint, wireDrag.anchorCanvas);
      const incompatible = Boolean(
        wireDrag.hoverTarget && !wireDrag.hoverTarget.check.ok,
      );
      const feedback =
        wireDrag.hoverTarget && !wireDrag.hoverTarget.check.ok
          ? {
              x: wireDrag.currentCanvas.x,
              y: wireDrag.currentCanvas.y - 24,
              text: wireDrag.hoverTarget.check.reason,
            }
          : undefined;
      return {
        d,
        kind: wireDrag.portKind,
        valueTypeName: wireDrag.portValueTypeName,
        incompatible,
        feedback,
      };
    }
    if (paletteDrop) {
      const { d } =
        paletteDrop.direction === "out"
          ? cubicBezierPath(paletteDrop.anchorCanvas, paletteDrop.dropCanvas)
          : cubicBezierPath(paletteDrop.dropCanvas, paletteDrop.anchorCanvas);
      return {
        d,
        kind: paletteDrop.portKind,
        valueTypeName: paletteDrop.portValueTypeName,
        incompatible: false,
      };
    }
    if (valuePicker?.ghostWire) {
      const { d } = cubicBezierPath(
        valuePicker.ghostWire.dropCanvas,
        valuePicker.ghostWire.anchorCanvas,
      );
      return {
        d,
        kind: "data",
        valueTypeName: valuePicker.ghostWire.valueTypeName,
        incompatible: false,
      };
    }
    return null;
  });

  const edgeInsertableCache = $derived.by(() => {
    void graph;
    void values;
    void catalog;
    return new Map<string, boolean>();
  });

  function checkEdgeInsertable(edgeId: string): boolean {
    const cached = edgeInsertableCache.get(edgeId);
    if (cached !== undefined) return cached;
    const result =
      insertableStepsBetween(graph, edgeId, values, catalog).length > 0;
    edgeInsertableCache.set(edgeId, result);
    return result;
  }

  const edgeEndLabelCache = $derived.by(() => {
    void graph;
    void values;
    void catalog;
    return new Map<string, string>();
  });

  function cachedEdgeEndLabel(nodeId: string): string {
    const cached = edgeEndLabelCache.get(nodeId);
    if (cached !== undefined) return cached;
    const label = edgeEndLabel(graph, values, graph.nodes[nodeId], catalog);
    edgeEndLabelCache.set(nodeId, label);
    return label;
  }

  const renderEdgeMetaCache = $derived.by(() => {
    void graph;
    void values;
    void catalog;
    void errorEdgeIds;
    void focusedErrorEdgeIds;
    void traceOverlay;
    return new WeakMap<(typeof layout.edges)[number], FlowEdgeRenderItem>();
  });

  const renderEdges = $derived.by((): FlowEdgeRenderItem[] => {
    const cache = renderEdgeMetaCache;
    return layout.edges.map((laid) => {
      const cached = cache.get(laid);
      if (cached) return cached;
      const fromName = cachedEdgeEndLabel(laid.edge.fromNodeId);
      const toName = cachedEdgeEndLabel(laid.edge.toNodeId);
      const traceState: FlowEdgeRenderItem["traceState"] = traceOverlay
        ? traceOverlay.erroredEdgeIds.has(laid.edge.id)
          ? "error"
          : traceOverlay.visitedEdgeIds.has(laid.edge.id)
            ? "taken"
            : "dimmed"
        : undefined;
      const item: FlowEdgeRenderItem = {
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
        tooltipPlacement: laid.tooltipPlacement,
        label: laid.dataType ?? laid.label,
        valueTypeName: laid.valueType?.type,
        error: errorEdgeIds.has(laid.edge.id),
        errorFocused: focusedErrorEdgeIds.has(laid.edge.id),
        traceState,
        insertAriaLabel: `Insert step between ${fromName} and ${toName}`,
        disconnectable: true,
        disconnectAriaLabel: `Disconnect ${fromName} from ${toName}`,
      };
      cache.set(laid, item);
      return item;
    });
  });

  type LayoutNodeRect = FlowLayout["nodes"][string];
  class NodeRectCell {
    rect = $state.raw<LayoutNodeRect>(undefined as unknown as LayoutNodeRect);
    constructor(initial: LayoutNodeRect) {
      this.rect = initial;
    }
  }
  const nodeRectCellMap = new Map<string, NodeRectCell>();

  function fallbackNodeRect(node: FlowGraph["nodes"][string]): LayoutNodeRect {
    return {
      id: node.id,
      x: node.pos.x,
      y: node.pos.y,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      portY: NODE_PORT_Y,
      ports: [],
    };
  }

  function getNodeRectCell(node: FlowGraph["nodes"][string]): NodeRectCell {
    let cell = nodeRectCellMap.get(node.id);
    if (!cell) {
      cell = new NodeRectCell(
        untrack(() => layout.nodes[node.id]) ?? fallbackNodeRect(node),
      );
      nodeRectCellMap.set(node.id, cell);
    }
    return cell;
  }

  $effect.pre(() => {
    const nodes = layout.nodes;
    const graphNodes = graph.nodes;
    for (const [id, nextRect] of Object.entries(nodes)) {
      const cell = nodeRectCellMap.get(id);
      if (!cell) {
        nodeRectCellMap.set(id, new NodeRectCell(nextRect));
      } else if (cell.rect !== nextRect) {
        cell.rect = nextRect;
      }
    }
    for (const id of nodeRectCellMap.keys()) {
      if (!(id in nodes) && !(id in graphNodes)) {
        nodeRectCellMap.delete(id);
      }
    }
  });

  function handleCardEdit(id: string): void {
    if (oneditnode) oneditnode(id);
    else onselect(id);
  }

  function handleCardOpenMap(id: string): void {
    onopenmap?.(id);
  }

  function handleCardFocus(id: string): void {
    focusedNodeId = id;
  }

  function handleCardHover(id: string | null): void {
    hoveredNodeId = id;
  }

  onMount(() => {
    if (!surface) return;
    const updateSize = () => {
      if (!surface) return;
      gestures.invalidatePanRect();
      const nextRootFont = readRootFontSizePx();
      if (nextRootFont !== rootFontSizePx) rootFontSizePx = nextRootFont;
      const nextDpr = readDevicePixelRatio();
      if (nextDpr !== devicePixelRatio) devicePixelRatio = nextDpr;
      const rect = surface.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const prevWidth = surfaceSize.width;
        const prevHeight = surfaceSize.height;
        surfaceSize = { width: rect.width, height: rect.height };
        hasMeasuredSurfaceSize = true;
        if (!hasInitialFit) {
          hasInitialFit = true;
          if (!followed) fitToView();
        } else if (
          viewportAutoFitted &&
          !followed &&
          !draggingNode &&
          !wireDrag &&
          !panning &&
          (Math.abs(rect.width - prevWidth) > 1 ||
            Math.abs(rect.height - prevHeight) > 1)
        ) {
          fitToView();
        }
      } else if (hasMeasuredSurfaceSize) {
        clearZoomActivity();
      }
    };
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        clearZoomActivity();
      }
    };
    updateSize();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(updateSize)
        : null;
    observer?.observe(surface);

    document.addEventListener("keydown", gestures.handleWindowKeyDown);
    document.addEventListener("keyup", gestures.handleWindowKeyUp);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", gestures.handleWindowBlur);

    return () => {
      observer?.disconnect();
      document.removeEventListener("keydown", gestures.handleWindowKeyDown);
      document.removeEventListener("keyup", gestures.handleWindowKeyUp);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", gestures.handleWindowBlur);
    };
  });
  $effect(() => {
    const report = onview;
    void activeScopeId;
    if (!report) return;
    const size = surfaceSize;
    if (size.width <= 0 || size.height <= 0) return;
    const view = viewOf(viewport, size);
    untrack(() => report(view));
  });
  $effect(() => {
    const target = followed;
    if (!target) return;
    const size = surfaceSize;
    untrack(() => {
      clearZoomActivity();
      gestures.cancelPendingMoveView();
      preInspectorViewport = null;
      viewport = followViewport(target, size);
    });
  });
  const graphTopologyKey = $derived(
    `${Object.keys(graph.nodes).join(",")}|${graph.edges.map((e) => e.id).join(",")}`,
  );
  let lastTopologyKey = $state<string | null>(null);
  $effect(() => {
    const key = graphTopologyKey;
    if (lastTopologyKey !== null && lastTopologyKey !== key) {
      pendingConnect = null;
    }
    lastTopologyKey = key;
  });

  function handleRemoveNode(nodeId: string): void {
    pendingConnect = null;
    onremovenode(nodeId);
  }
  $effect(() => {
    const sel = selectedNodeId;
    const nodeCount = Object.keys(graph.nodes).length;
    const prevSel = lastSelectedId;
    const changedSelection = sel !== prevSel;
    const addedNode = nodeCount > lastNodeCount;
    lastSelectedId = sel;
    lastNodeCount = nodeCount;
    if (!sel) {
      if (changedSelection && preInspectorViewport && !followed) {
        gestures.cancelPendingMoveView();
        viewport = { ...preInspectorViewport };
        preInspectorViewport = null;
      }
      return;
    }
    if ((!changedSelection && !addedNode) || followed || draggingNode) return;
    void tick().then(() => {
      if (!surface || followed || draggingNode || selectedNodeId !== sel)
        return;
      if (!hasMeasuredSurfaceSize) {
        const box = surface.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) {
          surfaceSize = { width: box.width, height: box.height };
          hasMeasuredSurfaceSize = true;
        }
      }
      if (surfaceSize.width <= 639 && !addedNode) return;
      const rect = layout.nodes[sel];
      if (!rect) return;
      const next = computeEnsureNodeVisibleViewport(
        viewport,
        surfaceSize,
        bottomBarClearance(),
        {
          x: rect.x,
          y: rect.y - 20,
          width: rect.width,
          height: rect.height + 20,
        },
      );
      if (!next) return;
      if (!preInspectorViewport) {
        preInspectorViewport = { ...viewport };
      }
      gestures.cancelPendingMoveView();
      viewport = next;
    });
  });
  $effect(() => {
    const activePointerId = activeGesturePointerId;
    if (activePointerId === null) return;
    const cleanup = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      gestures.cancelUnmovedPointer(activePointerId);
    };
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    return () => {
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
    };
  });

  onDestroy(() => {
    destroyed = true;
    clearZoomActivity();
    cancelCameraAnimation();
    gestures.destroy();
    if (wireNoticeTimer) clearTimeout(wireNoticeTimer);
    onpointer?.(null);
    onview?.(null);
  });

  function bottomBarClearance(): number {
    return toolbarRef?.getClearance() ?? 76;
  }

  function canvasContentBounds(): Rect {
    const base = layout.bounds;
    const minX = base.x;
    const minY = base.y - 16;
    const maxX = base.x + base.width;
    const maxY = base.y + base.height;
    return {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    };
  }

  export function getViewport(): Viewport {
    return viewport;
  }

  export function fitToView(): void {
    let size = surfaceSize;
    if (surface) {
      const box = surface.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        size = { width: box.width, height: box.height };
        surfaceSize = size;
      }
    }
    const clearance = bottomBarClearance();
    const usable = {
      width: size.width,
      height: Math.max(80, size.height - clearance),
    };
    clearZoomActivity();
    gestures.cancelPendingMoveView();
    preInspectorViewport = null;
    viewportAutoFitted = true;
    viewport = revealViewport(
      { x: 0, y: 0, zoom: 1 },
      canvasContentBounds(),
      usable,
      size.width <= 639 ? 16 : 32,
      size.width <= 639 ? 16 : 24,
    );
  }

  export function openValuePickerForPort(
    nodeId: string,
    portId: string,
    anchorEl?: HTMLElement | null,
    explicitDropPos?: NodePosition,
  ): void {
    if (!canEdit) return;
    const rect = layout.nodes[nodeId];
    if (!rect) return;
    const port = rect.ports.find(
      (p) => p.side === "in" && p.id === portId && p.kind === "data",
    );
    if (!port) return;
    closePalette(false);
    const fallbackEl =
      anchorEl ??
      surface?.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(nodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(portId)}"]`,
      ) ??
      surface;
    valuePickerTriggerEl = fallbackEl ?? null;
    const box = fallbackEl?.getBoundingClientRect() ?? {
      left: 120,
      top: 120,
      bottom: 140,
      right: 140,
    };
    const dropPos =
      explicitDropPos ??
      snapToFlowGrid({
        x: rect.x - VALUE_NODE_WIDTH - 80,
        y: rect.y + port.offsetY - VALUE_NODE_HEIGHT / 2,
      });
    valuePicker = {
      nodeId,
      portId,
      dropPos,
      anchorRect: {
        left: box.left,
        top: box.top,
        bottom: box.bottom,
        right: box.right,
      },
    };
  }

  function closeValuePicker(restoreFocus = true): void {
    valuePicker = null;
    if (restoreFocus && valuePickerTriggerEl) {
      const el = valuePickerTriggerEl;
      valuePickerTriggerEl = null;
      void tick().then(() => el.focus());
    }
  }

  function chooseValuePickerPill(pill: DataPill): void {
    if (!valuePicker) return;
    const { nodeId, portId, dropPos } = valuePicker;
    closeValuePicker(false);
    if (pill.ref.kind === "transform_output") {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : "out";
      const check = canConnectPorts(
        graph,
        pill.ref.nodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      );
      if (!check.ok) {
        showWireNotice(check.reason);
        return;
      }
      if (check.noop) return;
      onconnectports(pill.ref.nodeId, fromPortId, nodeId, portId);
      announceStatus(`Connected ${pill.label}`);
      return;
    }
    if (pill.ref.kind === "trigger_payload" && pill.sourceNodeId) {
      const fromPortId = pill.ref.field
        ? `field_out:${pill.ref.field}`
        : "payload";
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      );
      if (!check.ok) {
        showWireNotice(check.reason);
        return;
      }
      if (check.noop) return;
      onconnectports(pill.sourceNodeId, fromPortId, nodeId, portId);
      announceStatus(`Connected ${pill.label}`);
      return;
    }
    if (
      pill.ref.kind === "call_result" &&
      !pill.ref.field &&
      pill.sourceNodeId
    ) {
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        "result",
        nodeId,
        portId,
        values,
        catalog,
      );
      if (!check.ok) {
        showWireNotice(check.reason);
        return;
      }
      if (check.noop) return;
      onconnectports(pill.sourceNodeId, "result", nodeId, portId);
      announceStatus(`Connected ${pill.label}`);
      return;
    }
    if (pill.ref.kind === "map_input" && pill.sourceNodeId) {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : "out";
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      );
      if (!check.ok) {
        showWireNotice(check.reason);
        return;
      }
      if (check.noop) return;
      onconnectports(pill.sourceNodeId, fromPortId, nodeId, portId);
      announceStatus(`Connected ${pill.label}`);
      return;
    }
    if (pill.ref.kind === "item_field") {
      const targetNode = graph.nodes[nodeId];
      const startNode = targetNode?.parentLoopId
        ? findLoopStartNode(graph, targetNode.parentLoopId)
        : undefined;
      if (startNode) {
        const fromPortId = pill.ref.column
          ? `col_out:${pill.ref.column}`
          : pill.ref.field
            ? `field_out:${pill.ref.field}`
            : "item";
        const check = canConnectPorts(
          graph,
          startNode.id,
          fromPortId,
          nodeId,
          portId,
          values,
          catalog,
        );
        if (check.ok) {
          if (check.noop) return;
          onconnectports(startNode.id, fromPortId, nodeId, portId);
          announceStatus(`Connected ${pill.label}`);
          return;
        }
      }
    }
    if (onspawnvalueforport) {
      const ok = onspawnvalueforport(nodeId, portId, pill.ref, dropPos);
      if (ok === false) {
        showWireNotice("Could not connect value block");
      }
    }
  }

  function chooseValuePickerCreate(opt: ValuePortCreateOption): void {
    if (!valuePicker) return;
    const { nodeId, portId, dropPos, ghostWire } = valuePicker;
    closeValuePicker(false);
    if (opt.action.kind === "drop") {
      if (!oncreatedropnode) return;
      const dropCanvas = ghostWire?.dropCanvas ?? {
        x: dropPos.x + VALUE_NODE_WIDTH,
        y: dropPos.y + VALUE_NODE_HEIGHT / 2,
      };
      oncreatedropnode(nodeId, portId, "in", opt.action.step, dropCanvas);
      return;
    }
    if (!onspawnconstantforport) return;
    const ok = onspawnconstantforport(
      nodeId,
      portId,
      opt.action.slotValue,
      opt.action.recordType,
      dropPos,
    );
    if (ok === false) {
      showWireNotice("Could not create and connect value block");
    }
  }

  function handleFitClick(): void {
    if (followed) onstopfollow?.();
    fitToView();
  }

  function handleTidy(): void {
    if (followed) onstopfollow?.();
    ontidy();
    void tick().then(() => {
      fitToView();
      announceStatus("Flow layout tidied");
    });
  }

  function openPalette(
    target: PaletteTarget,
    anchorEl: HTMLElement,
    openedByKey: string | null = null,
  ): void {
    if (!canEdit) return;
    closeValuePicker(false);
    paletteTriggerEl = anchorEl;
    paletteOpenedByKey = openedByKey;
    paletteSpliceEdgeId = null;
    paletteBridge = null;
    paletteDrop = null;
    paletteTarget = target;
    const rect = anchorEl.getBoundingClientRect();
    paletteAnchor = {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      right: rect.right,
    };
    paletteOpen = true;
  }

  function openEdgeSplicePalette(edgeId: string, anchorEl: HTMLElement): void {
    if (!canEdit) return;
    closeValuePicker(false);
    paletteTriggerEl = anchorEl;
    paletteOpenedByKey = null;
    paletteTarget = null;
    paletteBridge = null;
    paletteDrop = null;
    paletteSpliceEdgeId = edgeId;
    const rect = anchorEl.getBoundingClientRect();
    paletteAnchor = {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      right: rect.right,
    };
    paletteOpen = true;
  }

  function openBridgePalette(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
    steps: readonly InsertableStep[],
    anchorEl: HTMLElement,
  ): void {
    if (!canEdit) return;
    closeValuePicker(false);
    paletteTriggerEl = anchorEl;
    paletteOpenedByKey = null;
    paletteTarget = null;
    paletteSpliceEdgeId = null;
    paletteDrop = null;
    paletteBridge = { fromNodeId, fromPortId, toNodeId, toPortId, steps };
    const rect = anchorEl.getBoundingClientRect();
    paletteAnchor = {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      right: rect.right,
    };
    paletteOpen = true;
  }

  function openWireDropPalette(
    drag: FlowWireDragState,
    dropCanvas: Point,
    anchor: FlowAnchorBox,
  ): void {
    if (!canEdit) return;
    closeValuePicker(false);
    paletteTriggerEl =
      surface?.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(drag.anchorNodeId)}"][data-port-side="${drag.direction}"][data-port-id="${CSS.escape(drag.anchorPortId)}"]`,
      ) ?? surface;
    paletteOpenedByKey = null;
    paletteTarget = null;
    paletteSpliceEdgeId = null;
    paletteBridge = null;
    paletteDrop = {
      direction: drag.direction,
      anchorNodeId: drag.anchorNodeId,
      anchorPortId: drag.anchorPortId,
      portKind: drag.portKind,
      portValueTypeName: drag.portValueTypeName,
      anchorCanvas: drag.anchorCanvas,
      dropCanvas,
    };
    paletteAnchor = anchor;
    paletteOpen = true;
  }

  function closePalette(restoreFocus = true): void {
    paletteOpen = false;
    paletteOpenedByKey = null;
    paletteTarget = null;
    paletteSpliceEdgeId = null;
    paletteBridge = null;
    paletteDrop = null;
    if (restoreFocus && paletteTriggerEl) {
      const el = paletteTriggerEl;
      paletteTriggerEl = null;
      void tick().then(() => el.focus());
    }
  }

  function handlePaletteDropSelect(step: DroppableStep): void {
    const drop = paletteDrop;
    closePalette(false);
    if (!drop || !oncreatedropnode) return;
    oncreatedropnode(
      drop.anchorNodeId,
      drop.anchorPortId,
      drop.direction,
      step,
      drop.dropCanvas,
    );
  }

  function handlePaletteSelect(option: FlowPaletteOption): void {
    const target = paletteTarget;
    closePalette(false);
    if (!target) return;
    onaddstep(
      {
        parentLoopId: target.parentLoopId,
        afterNodeId: target.afterNodeId,
        ...(option.preset ?? {}),
      },
      option.kind,
    );
  }

  function handlePaletteSpliceSelect(step: InsertableStep): void {
    const bridge = paletteBridge;
    const edgeId = paletteSpliceEdgeId;
    closePalette(false);
    if (bridge) {
      const operator = step.preset?.operator;
      if (operator && oninsertbridge) {
        oninsertbridge(
          bridge.fromNodeId,
          bridge.fromPortId,
          bridge.toNodeId,
          bridge.toPortId,
          operator,
        );
      }
      return;
    }
    if (!edgeId) return;
    oninsertstep(edgeId, step);
  }

  function handleEdgeInsert(
    edge: FlowEdgeRenderItem,
    anchor: HTMLElement,
  ): void {
    openEdgeSplicePalette(edge.id, anchor);
  }

  function handleEdgeDisconnect(edge: FlowEdgeRenderItem): void {
    ondisconnectedge(edge.id);
  }

  function ensureNodeVisible(rect: Rect, cancelFollow = true): void {
    const next = computeEnsureNodeVisibleViewport(
      viewport,
      surfaceSize,
      bottomBarClearance(),
      rect,
    );
    if (!next) return;
    if (cancelFollow) gestures.moveView(next, true);
    else {
      gestures.cancelPendingMoveView();
      viewport = next;
    }
  }

  function restoreOrFitScopeViewport(scopeKey: string): void {
    clearZoomActivity();
    gestures.cancelPendingMoveView();
    const saved = scopeViewports.get(scopeKey);
    if (saved) {
      viewport = { ...saved.viewport };
      viewportAutoFitted = saved.autoFitted;
    } else {
      fitToView();
    }
  }

  export function restoreScopeViewport(scopeId: string | null): void {
    restoreOrFitScopeViewport(scopeId ?? "__root__");
  }

  export async function transitionScope(opts: {
    nextScopeId: string | null;
    heroNodeId?: string | null;
    direction: "open" | "close" | "jump";
    apply: () => void;
  }): Promise<void> {
    const gen = ++transitionGen;
    const prevKey = activeScopeId ?? "__root__";
    const nextKey = opts.nextScopeId ?? "__root__";
    gestures.endPan(true);
    preInspectorViewport = null;
    scopeViewports.set(prevKey, {
      viewport: { ...viewport },
      autoFitted: viewportAutoFitted,
    });
    closePalette(false);
    closeValuePicker(false);
    pendingConnect = null;
    wireDrag = null;

    const routePostTransitionFocus = async (): Promise<void> => {
      await tick();
      if (gen !== transitionGen) return;
      if (paletteOpen || valuePicker !== null || selectedNodeId !== null)
        return;
      if (opts.direction === "open") {
        const startId = opts.nextScopeId
          ? findLoopStartNode(graph, opts.nextScopeId)?.id
          : null;
        if (startId) focusNodeById(startId);
        else surface?.focus();
      } else if (opts.heroNodeId && graph.nodes[opts.heroNodeId]) {
        focusNodeById(opts.heroNodeId);
      } else {
        surface?.focus();
      }
    };

    const canAnimate =
      typeof document !== "undefined" &&
      typeof document.startViewTransition === "function" &&
      !prefersReducedMotion &&
      Boolean(opts.heroNodeId);

    if (!canAnimate) {
      heroCardNodeId = null;
      heroStageActive = false;
      scopeTransitioning = false;
      opts.apply();
      await tick();
      if (gen !== transitionGen) return;
      restoreOrFitScopeViewport(nextKey);
      await routePostTransitionFocus();
      return;
    }

    scopeTransitioning = true;
    if (opts.direction === "open") {
      heroCardNodeId = opts.heroNodeId ?? null;
      heroStageActive = false;
    } else {
      heroCardNodeId = null;
      heroStageActive = true;
    }
    await tick();
    if (gen !== transitionGen) return;

    let vt: ViewTransition;
    try {
      vt = document.startViewTransition(async () => {
        if (gen !== transitionGen) return;
        if (opts.direction === "open") {
          heroCardNodeId = null;
          heroStageActive = true;
        } else {
          heroStageActive = false;
          heroCardNodeId = opts.heroNodeId ?? null;
        }
        opts.apply();
        await tick();
        if (gen !== transitionGen) return;
        restoreOrFitScopeViewport(nextKey);
        await tick();
      });
    } catch {
      if (gen !== transitionGen) return;
      heroCardNodeId = null;
      heroStageActive = false;
      scopeTransitioning = false;
      opts.apply();
      await tick();
      if (gen !== transitionGen) return;
      restoreOrFitScopeViewport(nextKey);
      await routePostTransitionFocus();
      return;
    }

    await vt.finished
      .catch(() => undefined)
      .finally(() => {
        if (gen !== transitionGen) return;
        heroCardNodeId = null;
        heroStageActive = false;
        scopeTransitioning = false;
      });
    if (gen !== transitionGen) return;
    await routePostTransitionFocus();
  }

  export function focusNode(
    nodeId: string,
    opts?: { pan?: boolean },
  ): boolean {
    return focusNodeById(nodeId, opts);
  }

  export function revealNode(
    nodeId: string,
    opts?: { center?: boolean; smooth?: boolean },
  ): void {
    focusedNodeId = nodeId;
    const rect = layout.nodes[nodeId];
    if (!rect) return;
    if (opts?.center && surfaceSize.width > 0 && surfaceSize.height > 0) {
      const usableHeight = Math.max(
        120,
        surfaceSize.height - bottomBarClearance(),
      );
      const maxFitZoom = Math.min(
        1.2,
        (surfaceSize.width - 96) / Math.max(1, rect.width),
        (usableHeight - 96) / Math.max(1, rect.height),
      );
      const targetZoom = Math.max(
        0.5,
        Math.min(Math.max(viewport.zoom, 0.85), maxFitZoom),
      );
      const target: Viewport = {
        zoom: targetZoom,
        x: surfaceSize.width / 2 - (rect.x + rect.width / 2) * targetZoom,
        y: usableHeight / 2 - (rect.y + rect.height / 2) * targetZoom,
      };
      clearZoomActivity();
      if (opts.smooth) animateViewportTo(target);
      else gestures.moveView(target, true);
      return;
    }
    ensureNodeVisible(rect);
  }

  function focusNodeById(nodeId: string, opts?: { pan?: boolean }): boolean {
    focusedNodeId = nodeId;
    const rect = layout.nodes[nodeId];
    if (rect && opts?.pan !== false) ensureNodeVisible(rect);
    const immediate = surface?.querySelector<HTMLElement>(
      `[data-node-id="${CSS.escape(nodeId)}"]`,
    );
    if (immediate) {
      immediate.focus({ preventScroll: true });
      return document.activeElement === immediate;
    }
    void tick().then(() => {
      surface
        ?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
        ?.focus({ preventScroll: true });
    });
    return Boolean(rect);
  }

  function handleNodeKeyDown(nodeId: string, event: KeyboardEvent): void {
    if (
      event.key === "ArrowRight" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowUp"
    ) {
      const next = findSpatialNeighbor(layout, graph, nodeId, event.key);
      if (!next) return;
      event.preventDefault();
      if (selectedNodeId && selectedNodeId !== next) {
        onselect(null);
      }
      focusNodeById(next);
      return;
    }
    if (event.key === "+" && canEdit && !traceOverlay) {
      const node = graph.nodes[nodeId];
      const el = surface?.querySelector<HTMLElement>(
        `[data-node-id="${CSS.escape(nodeId)}"]`,
      );
      if (node && el) {
        event.preventDefault();
        event.stopPropagation();
        openPalette(
          {
            parentLoopId: activeScopeId ?? undefined,
            afterNodeId: node.id,
          },
          el,
          event.key,
        );
      }
      return;
    }
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      canEdit &&
      !traceOverlay
    ) {
      event.stopPropagation();
      const node = graph.nodes[nodeId];
      if (node && isDeletableNode(graph, node)) {
        event.preventDefault();
        const fallbackFocus =
          scopeNodes.find((n) => n.id !== nodeId)?.id ?? null;
        handleRemoveNode(nodeId);
        if (fallbackFocus) focusNodeById(fallbackFocus);
      }
    }
  }
</script>

<div
  class="flow-canvas-shell"
  class:in-map-scope={inMapScope}
  class:scope-transitioning={scopeTransitioning}
  class:following={followed !== null}
  class:connecting={isConnecting}
  class:trace-active={traceOverlay !== null}
  style:--flow-follow={followed?.color}
>
  {#if inMapScope}
    {@const closeScopeLabel =
      activeMapNode?.kind === "filter_list"
        ? "Close filter canvas"
        : "Close map canvas"}
    <div class="flow-map-scope-bar">
      <nav class="flow-map-breadcrumbs" aria-label="Map scope">
        <ol>
          <li>
            <button
              type="button"
              class="flow-map-crumb"
              onclick={() => onjumptoscope?.(0)}
            >
              {(flowName ?? graph.name).trim() || "Flow"}
            </button>
          </li>
          {#each mapStack as mid, idx (mid)}
            {@const mNode = graph.nodes[mid]}
            {@const isCurrent = idx === mapStack.length - 1}
            {@const label = isLoopContainerNode(mNode)
              ? mapScopeBreadcrumbLabel(mNode, values, graph)
              : "Map List"}
            <li>
              {#if isCurrent}
                <span class="flow-map-crumb current" aria-current="page">
                  {label}
                </span>
              {:else}
                <button
                  type="button"
                  class="flow-map-crumb"
                  onclick={() => onjumptoscope?.(idx + 1)}
                >
                  {label}
                </button>
              {/if}
            </li>
          {/each}
        </ol>
      </nav>

      {#if activeScopeTypePill}
        <span
          class="flow-map-scope-type"
          title={activeScopeTypeTitle ?? undefined}
        >
          {activeScopeTypePill}
        </span>
      {/if}

      {#if activeScopeTrace}
        {@const scopeTraceTone =
          activeScopeTrace.status === "error"
            ? "bad"
            : activeScopeTrace.status === "ok"
              ? "good"
              : "neutral"}
        {@const scopeTraceIcon =
          activeScopeTrace.status === "error"
            ? "alert-circle"
            : activeScopeTrace.status === "ok"
              ? "timer"
              : "clock"}
        {@const scopeTraceTitle =
          activeScopeTrace.status === "skipped"
            ? "Skipped — 0 items ran"
            : activeScopeTrace.status === "unvisited"
              ? "Not run in this trace"
              : activeScopeTrace.status === "error"
                ? activeScopeTrace.durationUs !== null
                  ? `Failed in ${formatTraceDuration(activeScopeTrace.durationUs)}`
                  : "Failed"
                : activeScopeTrace.durationUs !== null
                  ? `Ran in ${formatTraceDuration(activeScopeTrace.durationUs)}`
                  : "Ran"}
        <Chip
          tone={scopeTraceTone}
          size="sm"
          icon={scopeTraceIcon}
          tabular
          title={scopeTraceTitle}
          class="flow-map-scope-trace"
        >
          {#if activeScopeTrace.status === "skipped"}
            Skipped
          {:else if activeScopeTrace.status === "unvisited"}
            Not run
          {:else if activeScopeTrace.status === "error"}
            {activeScopeTrace.durationUs !== null
              ? `Failed · ${formatTraceDuration(activeScopeTrace.durationUs)}`
              : "Failed"}
          {:else if activeScopeTrace.durationUs !== null}
            <span class="visually-hidden">{"Ran · "}</span>{formatTraceDuration(
              activeScopeTrace.durationUs,
            )}
          {:else}
            Ran
          {/if}
        </Chip>
      {/if}

      <button
        type="button"
        class="flow-map-scope-close"
        aria-label={closeScopeLabel}
        title={`${closeScopeLabel} (Esc)`}
        onclick={() => onclosemap?.()}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  {/if}

  <div
    class="flow-canvas-surface"
    class:space-pan={spaceHeld}
    class:panning
    class:dragging-node={isDraggingNode}
    class:dragging-wire={isDraggingWire}
    data-node-lod={baseNodeLod}
    data-edge-lod={baseEdgeLod}
    role="grid"
    tabindex="-1"
    aria-label={inMapScope
      ? activeMapNode?.kind === "filter_list"
        ? "Filter List flow canvas"
        : "Map List flow canvas"
      : "Automation flow canvas"}
    bind:this={surface}
    style:view-transition-name={heroStageActive ? "map-scope-hero" : undefined}
    use:gestures.wheel
    use:gestures.twoFingers
    onauxclick={gestures.handleAuxClick}
    onpointerdown={(event) => {
      keyboardEdgeActions = false;
      gestures.handleSurfacePointerDown(event);
    }}
    onpointermove={gestures.handlePointerMove}
    onpointerup={gestures.handlePointerUp}
    onpointercancel={gestures.handlePointerUp}
    onlostpointercapture={gestures.handleLostPointerCapture}
    onpointerleave={gestures.handlePointerLeave}
    onclick={gestures.handleSurfaceClick}
    onfocusin={(event) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.matches(":focus-visible")) {
        keyboardEdgeActions = true;
      }
      if (target?.closest("[data-edge-actions-id]")) return;
      const card = target?.closest<HTMLElement>("[data-node-id]");
      domFocusedNodeId = card?.dataset.nodeId ?? null;
    }}
    onfocusout={(event) => {
      const next =
        event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
      if (!next || !surface?.contains(next)) {
        keyboardEdgeActions = false;
      }
      if (next?.closest("[data-edge-actions-id]")) return;
      const card = next?.closest<HTMLElement>("[data-node-id]");
      domFocusedNodeId = card?.dataset.nodeId ?? null;
    }}
    onkeydown={(event) => {
      if (event.key === "Tab" && !keyboardEdgeActions) {
        flushSync(() => {
          keyboardEdgeActions = true;
        });
      }
      if (event.key === "Escape" && event.target === event.currentTarget) {
        if (selectedNodeId) {
          event.preventDefault();
          pendingConnect = null;
          onselect(null);
        } else if (inMapScope) {
          event.preventDefault();
          onclosemap?.();
        } else {
          pendingConnect = null;
          onselect(null);
        }
      }
    }}
  >
    <div
      class="flow-canvas-grid"
      aria-hidden="true"
      style:--flow-grid-size={`${gridStep}px`}
      style:transform={`translate3d(${gridOffsetX}px, ${gridOffsetY}px, 0)`}
    ></div>
    <div
      class="flow-world"
      style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
    >
      <div
        role="row"
        aria-label={inMapScope
          ? "Map List inner blocks"
          : isFormula
            ? "Formula flow"
            : "Automation flow blocks"}
      >
        {#each scopeNodes as node (node.id)}
          {@const rectCell = getNodeRectCell(node)}
          {@const rect = rectCell.rect}
          {@const isMapNode = isLoopContainerNode(node)}
          {@const problems = isMapNode
            ? aggregatedProblemsForScope(graph, node.id, problemsByNode)
            : (problemsByNode[node.id] ?? EMPTY_PROBLEMS)}
          {@const nodeAnchor =
            node.kind === "loop_start"
              ? "start"
              : node.kind === "loop_end"
                ? "end"
                : node.kind === "map_input"
                  ? "input"
                  : null}
          {@const openable = isMapNode
            ? canOpenMapList(node, graph, values, catalog)
            : false}
          {@const nodeRemoteSelectors =
            remoteSelectorsByNode.get(node.id) ?? EMPTY_REMOTE_SELECTORS}
          {@const isNodeSelected = !traceOverlay && selectedNodeId === node.id}
          {@const isNodeFocused = activeFocusId === node.id}
          {@const isNodeDomFocused = activeDomFocusId === node.id}
          {@const isNodeTraceFocused = traceFocusedNodeId === node.id}
          {@const isNodeErrorFocused = focusedErrorNodeIds.has(node.id)}
          {@const nodeLod =
            baseNodeLod === "full"
              ? "full"
              : resolveEffectiveNodeLod(baseNodeLod, {
                  selected: isNodeSelected,
                  focused: isNodeDomFocused,
                  dragging: draggingNodeId === node.id,
                  wireAnchor:
                    wireAnchorNodeId === node.id ||
                    wireHoverNodeId === node.id,
                  traceFocused: isNodeTraceFocused,
                  errorFocused: isNodeErrorFocused,
                  widthPx: rect.width,
                  heightPx: rect.height,
                  zoom: baseNodeLod === "skeleton" ? currentZoom : 0,
                  rootFontSizePx,
                  devicePixelRatio,
                })}
          <FlowNodeCard
            id={node.id}
            category={cardCategory(graph, node, values)}
            variant={cardVariant(node, values, graph.mode)}
            anchor={nodeAnchor}
            isMapList={isMapNode}
            mapSummary={cardMapSummary(graph, values, node)}
            canOpenMap={openable}
            openMapDisabledHint={isMapNode && !openable
              ? "Connect a list first"
              : null}
            heroTransitionName={heroCardNodeId === node.id
              ? "map-scope-hero"
              : null}
            icon={cardIcon(graph, node, values)}
            kindLabel={nodeKindLabel(graph, node, values)}
            title={nodeTitle(graph, values, node, catalog)}
            summary={cardSummary(graph, values, node, catalog)}
            outputTypeLabel={cardOutputTypeLabel(graph, values, catalog, node)}
            outputTypeTitle={cardOutputTypeTitle(graph, values, catalog, node)}
            valueTypeName={cardValueTypeName(graph, values, catalog, node)}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={rect.height}
            portY={rect.portY}
            ports={rect.ports}
            portStates={portStatesByNode[node.id] ?? EMPTY_PORT_STATES}
            errorPorts={errorPortsByNode[node.id] ?? EMPTY_ERROR_PORTS}
            selected={isNodeSelected}
            focused={isNodeFocused}
            {canEdit}
            errorCount={problems.length}
            errorSummary={problemSummary(problems)}
            errorRelated={errorNodeIds.has(node.id) ||
              (isMapNode && problems.length > 0)}
            errorFocused={isNodeErrorFocused}
            collisionText={collisionNodeIds.has(node.id)
              ? "Multiple branches write this same target"
              : null}
            remoteSelectors={nodeRemoteSelectors}
            remoteSelectorScale={nodeRemoteSelectors.length > 0
              ? inverseZoom
              : 1}
            remoteEditingInside={isMapNode
              ? (remoteEditingInsideByMap.get(node.id) ?? EMPTY_REMOTE_SELECTORS)
              : EMPTY_REMOTE_SELECTORS}
            traceActive={traceOverlay !== null}
            traceVisited={traceOverlay
              ? traceOverlay.visitedNodeIds.has(node.id)
              : false}
            traceStatus={traceOverlay
              ? (traceOverlay.statusByNodeId.get(node.id) ?? null)
              : null}
            traceDurationUs={traceOverlay
              ? (traceOverlay.durationByNodeId.get(node.id) ?? null)
              : null}
            traceFocused={isNodeTraceFocused}
            lod={nodeLod}
            onlyCompatiblePorts={nodeLod !== "full" && isConnecting}
            {onselect}
            onedit={handleCardEdit}
            onopenmap={handleCardOpenMap}
            onfocus={handleCardFocus}
            {onrenameport}
            onpointerdragstart={gestures.handleNodeDragStart}
            onportpointerdown={gestures.handlePortPointerDown}
            onportclick={gestures.handlePortClick}
            onhover={handleCardHover}
            onkeydown={handleNodeKeyDown}
          />
        {/each}
      </div>

      <FlowEdgeSvg
        edges={renderEdges}
        {draftWire}
        selectedNodeId={traceOverlay ? null : selectedNodeId}
        focusedNodeId={traceOverlay
          ? null
          : (activeDomFocusId ?? (inMapScope ? activeFocusId : null))}
        {highlightedNodeId}
        canEdit={canEdit && !traceOverlay}
        animateFlow={!wireMotionPaused && !prefersReducedMotion}
        mountAllActions={keyboardEdgeActions}
        edgeLod={baseEdgeLod}
        checkInsertable={canEdit && !traceOverlay
          ? checkEdgeInsertable
          : undefined}
        oninsert={handleEdgeInsert}
        ondisconnect={handleEdgeDisconnect}
      />

      {#each scopedRemotePointers as pointer (pointer.clientId)}
        <div
          class="flow-remote-pointer"
          data-flow-pointer={pointer.name}
          aria-hidden="true"
          style:transform={`translate(${pointer.x}px, ${pointer.y}px) scale(${inverseZoom})`}
          style:color={pointer.color}
        >
          <Icon name="cursor" />
          <span
            class="flow-remote-pointer-name"
            style:background={pointer.color}
          >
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

  {#if ontoggleexpanded}
    <button
      type="button"
      class="flow-expand-btn"
      aria-label={expanded ? "Exit fullscreen" : "Fullscreen"}
      aria-pressed={expanded ? "true" : "false"}
      title={expanded ? "Exit fullscreen (Esc)" : "Fullscreen"}
      onclick={ontoggleexpanded}
    >
      <Icon name={expanded ? "collapse" : "expand"} size={16} />
    </button>
  {/if}

  <FlowToolbar
    bind:this={toolbarRef}
    zoom={viewport.zoom}
    {canEdit}
    {canUndo}
    {canRedo}
    {isMacPlatform}
    {isFormula}
    {inMapScope}
    {atNodeLimit}
    {prefersReducedMotion}
    {wireMotionPaused}
    wireAnimationAvailable={renderEdges.length <= MAX_ANIMATED_WIRE_EDGES}
    onzoomstep={gestures.zoomStep}
    onresetzoom={gestures.resetZoom}
    onfit={handleFitClick}
    ontidy={handleTidy}
    {onundo}
    {onredo}
    ontogglewiremotion={() => (wireMotionPaused = !wireMotionPaused)}
    onaddstep={(kind) =>
      onaddstep(activeScopeId ? { parentLoopId: activeScopeId } : {}, kind)}
    onopenfilteredpalette={(mode, anchor) =>
      openPalette(
        {
          parentLoopId: activeScopeId ?? undefined,
          filterGroups: toolbarPaletteGroupsFor(mode),
        },
        anchor,
      )}
  />

  <FlowNodePalette
    open={paletteOpen}
    openedByKey={paletteOpenedByKey}
    options={paletteOptions}
    {values}
    graphMode={graph.mode}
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
