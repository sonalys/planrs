<script module lang="ts">
  export const MAX_ANIMATED_WIRE_EDGES = 32;
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { PortKind } from "@/lib/models/automations/flowGraph";
  import {
    type FlowEdgeLod,
    simplifyEdgePath,
  } from "@/lib/models/automations/flowLayout";

  export interface FlowEdgeRenderItem {
    id: string;
    kind: PortKind;
    fromId: string;
    fromPortId: string;
    toId: string;
    toPortId: string;
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    path: string;
    midX: number;
    midY: number;
    tooltipPlacement?: "above" | "below";
    label?: string;
    valueTypeName?: string;

    error?: boolean;

    errorFocused?: boolean;

    traceState?: "taken" | "error" | "dimmed";

    insertable?: boolean;
    insertAriaLabel?: string;

    disconnectable?: boolean;
    disconnectAriaLabel?: string;
  }

  export interface FlowDraftWire {
    d: string;
    kind: PortKind;
    valueTypeName?: string;
    incompatible?: boolean;
    feedback?: { x: number; y: number; text: string };
  }

  interface Props {
    edges: readonly FlowEdgeRenderItem[];
    draftWire?: FlowDraftWire | null;
    selectedNodeId?: string | null;
    focusedNodeId?: string | null;
    highlightedNodeId: string | null;
    canEdit: boolean;

    animateFlow?: boolean;
    mountAllActions?: boolean;
    edgeLod?: FlowEdgeLod;
    checkInsertable?: (edgeId: string) => boolean;
    oninsert?: (edge: FlowEdgeRenderItem, anchor: HTMLElement) => void;
    ondisconnect?: (edge: FlowEdgeRenderItem) => void;
  }

  let {
    edges,
    draftWire = null,
    selectedNodeId = null,
    focusedNodeId = null,
    highlightedNodeId,
    canEdit,
    animateFlow = true,
    mountAllActions = false,
    edgeLod = "full",
    checkInsertable,
    oninsert,
    ondisconnect,
  }: Props = $props();
  const uid = $props.id();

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

  const showAnimatedWires = $derived(
    animateFlow &&
      !prefersReducedMotion &&
      edges.length <= MAX_ANIMATED_WIRE_EDGES,
  );

  let hoveredEdgeId = $state<string | null>(null);
  let selectedEdgeId = $state<string | null>(null);
  let focusedEdgeId = $state<string | null>(null);
  let leaveTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelLeaveTimer(): void {
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  }

  function setHoveredEdge(edgeId: string): void {
    if (edgeLod === "minimal") return;
    cancelLeaveTimer();
    hoveredEdgeId = edgeId;
  }

  function scheduleHoverClear(edgeId: string): void {
    cancelLeaveTimer();
    leaveTimer = setTimeout(() => {
      leaveTimer = null;
      if (hoveredEdgeId === edgeId) hoveredEdgeId = null;
    }, 120);
  }
  $effect(() => {
    void edges;
    if (!hoveredEdgeId && !selectedEdgeId && !focusedEdgeId) return;
    if (hoveredEdgeId && !edgeCellMap.has(hoveredEdgeId)) hoveredEdgeId = null;
    if (selectedEdgeId && !edgeCellMap.has(selectedEdgeId))
      selectedEdgeId = null;
    if (focusedEdgeId && !edgeCellMap.has(focusedEdgeId)) focusedEdgeId = null;
  });

  $effect(() => {
    if (edgeLod === "minimal") {
      cancelLeaveTimer();
      hoveredEdgeId = null;
    }
  });

  $effect(() => {
    if (draftWire) {
      cancelLeaveTimer();
      hoveredEdgeId = null;
      selectedEdgeId = null;
    }
  });
  $effect(() => {
    const activeId = selectedEdgeId;
    if (!activeId) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(
          `[data-edge-hit-id="${CSS.escape(activeId)}"], [data-edge-actions-id="${CSS.escape(activeId)}"]`,
        )
      ) {
        return;
      }
      selectedEdgeId = null;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") selectedEdgeId = null;
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  });

  $effect(() => {
    return () => cancelLeaveTimer();
  });

  function isEdgeInsertable(edge: FlowEdgeRenderItem): boolean {
    if (edge.insertable !== undefined) return edge.insertable;
    return checkInsertable ? checkInsertable(edge.id) : false;
  }

  function hasEdgeControls(edge: FlowEdgeRenderItem): boolean {
    if (!canEdit) return false;
    if (edge.disconnectable && ondisconnect) return true;
    return Boolean(oninsert && isEdgeInsertable(edge));
  }

  function isSelectedOrFocusedNodeEdge(edge: FlowEdgeRenderItem): boolean {
    if (
      selectedNodeId &&
      (edge.fromId === selectedNodeId || edge.toId === selectedNodeId)
    ) {
      return true;
    }
    if (
      focusedNodeId &&
      (edge.fromId === focusedNodeId || edge.toId === focusedNodeId)
    ) {
      return true;
    }
    return false;
  }
  const hasDraftWire = $derived(draftWire !== null);
  const EMPTY_EDGE_LIST: readonly FlowEdgeRenderItem[] = [];

  function isActionsVisible(edge: FlowEdgeRenderItem): boolean {
    if (hasDraftWire || !hasEdgeControls(edge)) return false;
    return (
      selectedEdgeId === edge.id ||
      focusedEdgeId === edge.id ||
      isSelectedOrFocusedNodeEdge(edge)
    );
  }

  function shouldMountActions(edge: FlowEdgeRenderItem): boolean {
    if (hasDraftWire || !hasEdgeControls(edge)) return false;
    if (edgeLod === "minimal") {
      return (
        mountAllActions ||
        selectedEdgeId === edge.id ||
        focusedEdgeId === edge.id ||
        isSelectedOrFocusedNodeEdge(edge)
      );
    }
    return (
      mountAllActions ||
      hoveredEdgeId === edge.id ||
      selectedEdgeId === edge.id ||
      focusedEdgeId === edge.id ||
      isSelectedOrFocusedNodeEdge(edge)
    );
  }

  function isTypeTooltipVisible(edge: FlowEdgeRenderItem): boolean {
    if (hasDraftWire) return false;
    if (edgeLod === "minimal") {
      return selectedEdgeId === edge.id || focusedEdgeId === edge.id;
    }
    return (
      hoveredEdgeId === edge.id ||
      selectedEdgeId === edge.id ||
      focusedEdgeId === edge.id
    );
  }

  const visibleTooltipEdges = $derived.by<readonly FlowEdgeRenderItem[]>(() => {
    if (hasDraftWire) return EMPTY_EDGE_LIST;
    if (edgeLod === "minimal") {
      if (!selectedEdgeId && !focusedEdgeId) return EMPTY_EDGE_LIST;
    } else if (!hoveredEdgeId && !selectedEdgeId && !focusedEdgeId) {
      return EMPTY_EDGE_LIST;
    }
    const out: FlowEdgeRenderItem[] = [];
    for (let i = 0; i < edges.length; i += 1) {
      const edge = edges[i];
      if (
        edge.label &&
        isTypeTooltipVisible(edge) &&
        (edge.kind === "data" || edge.fromPortId === "else")
      ) {
        out.push(edge);
      }
    }
    return out.length > 0 ? out : EMPTY_EDGE_LIST;
  });

  const mountedActionEdges = $derived.by<readonly FlowEdgeRenderItem[]>(() => {
    if (!canEdit || hasDraftWire) return EMPTY_EDGE_LIST;
    if (
      !mountAllActions &&
      (edgeLod === "minimal" || !hoveredEdgeId) &&
      !selectedEdgeId &&
      !focusedEdgeId &&
      !selectedNodeId &&
      !focusedNodeId
    ) {
      return EMPTY_EDGE_LIST;
    }
    const out: FlowEdgeRenderItem[] = [];
    for (let i = 0; i < edges.length; i += 1) {
      const edge = edges[i];
      if (shouldMountActions(edge)) out.push(edge);
    }
    return out.length > 0 ? out : EMPTY_EDGE_LIST;
  });

  function isHighlightedFor(
    edge: FlowEdgeRenderItem,
    selNodeId: string | null,
    focNodeId: string | null,
    hlNodeId: string | null,
    hovEdgeId: string | null,
    selEdgeId: string | null,
    focEdgeId: string | null,
  ): boolean {
    if (
      hovEdgeId === edge.id ||
      selEdgeId === edge.id ||
      focEdgeId === edge.id
    ) {
      return true;
    }
    if (selNodeId && (edge.fromId === selNodeId || edge.toId === selNodeId)) {
      return true;
    }
    if (focNodeId && (edge.fromId === focNodeId || edge.toId === focNodeId)) {
      return true;
    }
    if (!hlNodeId) return false;
    return edge.fromId === hlNodeId || edge.toId === hlNodeId;
  }

  function handleEdgePointerDown(
    edge: FlowEdgeRenderItem,
    event: PointerEvent,
  ): void {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if (!hasEdgeControls(edge)) return;
    event.stopPropagation();
    selectedEdgeId = selectedEdgeId === edge.id ? null : edge.id;
  }

  type DataColorBucket =
    | "text"
    | "number"
    | "boolean"
    | "time"
    | "list"
    | "object"
    | "default";

  const DATA_MARKERS: ReadonlyArray<{
    bucket: DataColorBucket;
    colorVar: string;
  }> = [
    { bucket: "text", colorVar: "--flow-type-text" },
    { bucket: "number", colorVar: "--flow-type-number" },
    { bucket: "boolean", colorVar: "--flow-type-boolean" },
    { bucket: "time", colorVar: "--flow-type-time" },
    { bucket: "list", colorVar: "--flow-type-list" },
    { bucket: "object", colorVar: "--flow-type-object" },
    { bucket: "default", colorVar: "--flow-type-default" },
  ];

  function dataTypeBucket(typeName?: string): DataColorBucket {
    switch (typeName) {
      case "string":
      case "url":
        return "text";
      case "integer":
      case "float":
        return "number";
      case "boolean":
        return "boolean";
      case "time":
      case "duration":
        return "time";
      case "list":
        return "list";
      case "record":
      case "dict":
      case "reference":
      case "user":
      case "coordinates":
      case "color":
        return "object";
      default:
        return "default";
    }
  }

  function dataColorVar(typeName?: string): string {
    return `var(--flow-type-${dataTypeBucket(typeName)})`;
  }

  function markerFor(edge: FlowEdgeRenderItem, active: boolean): string {
    if (edge.traceState === "error" || edge.error || edge.errorFocused) {
      return `url(#${uid}-arrow-error)`;
    }
    if (edge.traceState === "taken") {
      return `url(#${uid}-arrow-trace-ok)`;
    }
    if (edge.kind === "bool") {
      return `url(#${uid}-${active ? "arrow-bool-active" : "arrow-bool"})`;
    }
    return `url(#${uid}-arrow-data-${dataTypeBucket(edge.valueTypeName)})`;
  }

  function edgeBaseColor(edge: FlowEdgeRenderItem, active: boolean): string {
    if (edge.traceState === "error" || edge.error || edge.errorFocused)
      return "var(--bad)";
    if (edge.traceState === "taken") return "var(--good)";
    if (edge.kind === "bool") {
      return active ? "var(--flow-edge-bool-active)" : "var(--flow-edge-bool)";
    }
    return dataColorVar(edge.valueTypeName);
  }

  function edgeStyleKey(edge: FlowEdgeRenderItem, active: boolean): string {
    if (edge.traceState === "error" || edge.error || edge.errorFocused) {
      return active ? "err-1" : "err-0";
    }
    if (edge.traceState === "taken") {
      return active ? "ok-1" : "ok-0";
    }
    if (edge.kind === "bool") {
      return active ? "bool-1" : "bool-0";
    }
    return `data-${dataTypeBucket(edge.valueTypeName)}-${active ? "1" : "0"}`;
  }

  interface EdgeGradientDef {
    id: string;
    units: "objectBoundingBox" | "userSpaceOnUse";
    x1: string | number;
    y1: string | number;
    x2: string | number;
    y2: string | number;
    troughColor: string;
    baseColor: string;
  }

  class EdgeRenderCell {
    id: string;
    edge = $state.raw<FlowEdgeRenderItem>(
      undefined as unknown as FlowEdgeRenderItem,
    );
    active = $state.raw<boolean>(false);
    gradientId = $state.raw<string>("");
    constructor(edge: FlowEdgeRenderItem, active: boolean, gradientId: string) {
      this.id = edge.id;
      this.edge = edge;
      this.active = active;
      this.gradientId = gradientId;
    }
  }

  const edgeCellMap = new Map<string, EdgeRenderCell>();
  let gradientDefPool = new Map<string, EdgeGradientDef>();
  let orderedEdgeCells = $state.raw<readonly EdgeRenderCell[]>([]);
  let gradientDefs = $state.raw<readonly EdgeGradientDef[]>([]);

  function computeGradientSpec(
    edge: FlowEdgeRenderItem,
    active: boolean,
  ): {
    key: string;
    units: "objectBoundingBox" | "userSpaceOnUse";
    x1: string | number;
    y1: string | number;
    x2: string | number;
    y2: string | number;
  } {
    const styleKey = edgeStyleKey(edge, active);
    const hasVerticalSpan = edge.fromY !== edge.toY || edge.midY !== edge.fromY;
    const hasHorizontalSpan =
      edge.fromX !== edge.toX || edge.midX !== edge.fromX;

    if (hasVerticalSpan && hasHorizontalSpan) {
      if (edge.fromX < edge.toX) {
        return {
          key: `obb-${styleKey}-lr`,
          units: "objectBoundingBox",
          x1: "0%",
          y1: "0%",
          x2: "100%",
          y2: "0%",
        };
      }
      if (edge.fromX > edge.toX) {
        return {
          key: `obb-${styleKey}-rl`,
          units: "objectBoundingBox",
          x1: "100%",
          y1: "0%",
          x2: "0%",
          y2: "0%",
        };
      }
      if (edge.fromY <= edge.toY) {
        return {
          key: `obb-${styleKey}-tb`,
          units: "objectBoundingBox",
          x1: "0%",
          y1: "0%",
          x2: "0%",
          y2: "100%",
        };
      }
      return {
        key: `obb-${styleKey}-bt`,
        units: "objectBoundingBox",
        x1: "0%",
        y1: "100%",
        x2: "0%",
        y2: "0%",
      };
    }
    if (!hasVerticalSpan) {
      const x1 = edge.fromX;
      const x2 = edge.fromX === edge.toX ? edge.toX + 1 : edge.toX;
      return {
        key: `h-${styleKey}-${x1}-${x2}`,
        units: "userSpaceOnUse",
        x1,
        y1: 0,
        x2,
        y2: 0,
      };
    }
    const y1 = edge.fromY;
    const y2 = edge.fromY === edge.toY ? edge.toY + 1 : edge.toY;
    return {
      key: `v-${styleKey}-${y1}-${y2}`,
      units: "userSpaceOnUse",
      x1: 0,
      y1,
      x2: 0,
      y2,
    };
  }

  function sameRefArray<T>(a: readonly T[], b: readonly T[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function syncEdgeCells(
    list: readonly FlowEdgeRenderItem[],
    selNodeId: string | null,
    focNodeId: string | null,
    hlNodeId: string | null,
    hovEdgeId: string | null,
    selEdgeId: string | null,
    focEdgeId: string | null,
    currentEdgeLod: FlowEdgeLod,
  ): void {
    const useGradients = currentEdgeLod === "full";
    const seenIds = new Set<string>();
    const nextDefsByKey = new Map<string, EdgeGradientDef>();
    const b0: EdgeRenderCell[] = [];
    const b1: EdgeRenderCell[] = [];
    const b2: EdgeRenderCell[] = [];
    const b3: EdgeRenderCell[] = [];
    const b4: EdgeRenderCell[] = [];

    for (let i = 0; i < list.length; i += 1) {
      const edge = list[i];
      seenIds.add(edge.id);
      const active = isHighlightedFor(
        edge,
        selNodeId,
        focNodeId,
        hlNodeId,
        hovEdgeId,
        selEdgeId,
        focEdgeId,
      );
      let gradId = "";
      if (useGradients) {
        const spec = computeGradientSpec(edge, active);
        let def = nextDefsByKey.get(spec.key);
        if (!def) {
          const pooled = gradientDefPool.get(spec.key);
          def = pooled ?? {
            id: `${uid}-edge-grad-${spec.key.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
            units: spec.units,
            x1: spec.x1,
            y1: spec.y1,
            x2: spec.x2,
            y2: spec.y2,
            troughColor: edgeGradientTroughColor(edge, active),
            baseColor: edgeBaseColor(edge, active),
          };
          nextDefsByKey.set(spec.key, def);
        }
        gradId = def.id;
      }

      let cell = edgeCellMap.get(edge.id);
      if (!cell) {
        cell = new EdgeRenderCell(edge, active, gradId);
        edgeCellMap.set(edge.id, cell);
      } else {
        if (cell.edge !== edge) cell.edge = edge;
        if (cell.active !== active) cell.active = active;
        if (cell.gradientId !== gradId) cell.gradientId = gradId;
      }

      if (
        hovEdgeId === edge.id ||
        selEdgeId === edge.id ||
        focEdgeId === edge.id
      ) {
        b4.push(cell);
      } else if (
        selNodeId &&
        (edge.fromId === selNodeId || edge.toId === selNodeId)
      ) {
        b3.push(cell);
      } else if (
        hlNodeId &&
        (edge.fromId === hlNodeId || edge.toId === hlNodeId)
      ) {
        b2.push(cell);
      } else if (
        edge.traceState === "taken" ||
        edge.traceState === "error" ||
        edge.error ||
        edge.errorFocused
      ) {
        b1.push(cell);
      } else {
        b0.push(cell);
      }
    }

    for (const id of edgeCellMap.keys()) {
      if (!seenIds.has(id)) edgeCellMap.delete(id);
    }

    gradientDefPool = nextDefsByKey;
    const nextDefs = useGradients ? [...nextDefsByKey.values()] : [];
    if (!sameRefArray(gradientDefs, nextDefs)) {
      gradientDefs = nextDefs;
    }

    const nextOrder =
      b1.length === 0 && b2.length === 0 && b3.length === 0 && b4.length === 0
        ? b0
        : [...b0, ...b1, ...b2, ...b3, ...b4];
    if (!sameRefArray(orderedEdgeCells, nextOrder)) {
      orderedEdgeCells = nextOrder;
    }
  }

  untrack(() =>
    syncEdgeCells(
      edges,
      selectedNodeId,
      focusedNodeId,
      highlightedNodeId,
      hoveredEdgeId,
      selectedEdgeId,
      focusedEdgeId,
      edgeLod,
    ),
  );

  $effect.pre(() => {
    syncEdgeCells(
      edges,
      selectedNodeId,
      focusedNodeId,
      highlightedNodeId,
      hoveredEdgeId,
      selectedEdgeId,
      focusedEdgeId,
      edgeLod,
    );
  });

  function edgeGradientTroughColor(
    edge: FlowEdgeRenderItem,
    active: boolean,
  ): string {
    const base = edgeBaseColor(edge, active);
    const mix = active ? 74 : 66;
    return `color-mix(in oklab, ${base} ${mix}%, var(--flow-canvas-bg))`;
  }

  function edgeGradientCrestColor(
    edge: FlowEdgeRenderItem,
    active: boolean,
  ): string {
    const base = edgeBaseColor(edge, active);
    const mix = active ? 58 : 66;
    return `color-mix(in oklab, ${base} ${mix}%, var(--flow-edge-crest-tint))`;
  }
</script>

<svg
  class="flow-edges-svg"
  data-edge-lod={edgeLod}
  width="1"
  height="1"
  aria-hidden="true"
>
  <defs>
        <marker
      id={`${uid}-arrow-bool`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 0.5 1 L 9.5 5 L 0.5 9 z" fill="var(--flow-edge-bool)" />
    </marker>
    <marker
      id={`${uid}-arrow-bool-active`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 0.5 1 L 9.5 5 L 0.5 9 z" fill="var(--flow-edge-bool-active)" />
    </marker>
    <marker
      id={`${uid}-arrow-error`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 0.5 1 L 9.5 5 L 0.5 9 z" fill="var(--bad)" />
    </marker>
    <marker
      id={`${uid}-arrow-trace-ok`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 0.5 1 L 9.5 5 L 0.5 9 z" fill="var(--good)" />
    </marker>
    {#each DATA_MARKERS as item (item.bucket)}
      <marker
        id={`${uid}-arrow-data-${item.bucket}`}
        viewBox="0 0 16 10"
        refX="15"
        refY="5"
        markerWidth="16"
        markerHeight="10"
        markerUnits="userSpaceOnUse"
        orient="auto"
      >
        <path d="M 1.5 2 L 9 5 L 1.5 8 z" fill={`var(${item.colorVar})`} />
      </marker>
    {/each}
    {#each gradientDefs as grad (grad.id)}
      <linearGradient
        id={grad.id}
        gradientUnits={grad.units}
        x1={grad.x1}
        y1={grad.y1}
        x2={grad.x2}
        y2={grad.y2}
      >
        <stop offset="0%" style:stop-color={grad.troughColor} />
        <stop offset="100%" style:stop-color={grad.baseColor} />
      </linearGradient>
    {/each}
  </defs>

  {#each orderedEdgeCells as cell (cell.id)}
    {@const edge = cell.edge}
    {@const active = cell.active}
    {@const animateThisEdge =
      edgeLod === "full" && showAnimatedWires && edge.traceState !== "dimmed"}
    {@const useSimplePath =
      edgeLod === "minimal" &&
      !active &&
      !edge.error &&
      !edge.errorFocused &&
      edge.traceState !== "error" &&
      edge.traceState !== "taken"}
    {@const edgePath = useSimplePath
      ? simplifyEdgePath(edge.fromX, edge.fromY, edge.toX, edge.toY)
      : edge.path}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <g
      onpointerenter={(event) => {
        if (event.pointerType !== "touch" && edgeLod !== "minimal") {
          setHoveredEdge(cell.id);
        }
      }}
      onpointerleave={(event) => {
        if (event.pointerType !== "touch") scheduleHoverClear(cell.id);
      }}
      onpointerdown={(event) => handleEdgePointerDown(cell.edge, event)}
    >
      <path
        class="flow-edge-hit"
        class:interactive={hasEdgeControls(edge)}
        data-edge-hit-id={edge.id}
        d={edgePath}
      />
      <path
        class="flow-edge-path"
        class:flow-edge-bool={edge.kind === "bool"}
        class:flow-edge-data={edge.kind === "data"}
        class:flow-edge-animated={animateThisEdge}
        class:highlighted={active}
        class:has-error={Boolean(edge.error)}
        class:error-focused={Boolean(edge.errorFocused)}
        class:trace-taken={edge.traceState === "taken"}
        class:trace-error={edge.traceState === "error"}
        class:trace-dimmed={edge.traceState === "dimmed"}
        data-edge-id={edge.id}
        data-trace-state={edge.traceState ?? undefined}
        data-edge-kind={edge.kind}
        data-from-node={edge.fromId}
        data-from-port={edge.fromPortId}
        data-to-node={edge.toId}
        data-to-port={edge.toPortId}
        data-value-type={edge.valueTypeName ?? ""}
        d={edgePath}
        style:stroke={edgeLod === "full"
          ? `url(#${cell.gradientId})`
          : edgeBaseColor(edge, active)}
        marker-end={markerFor(edge, active)}
      />
      {#if animateThisEdge && edge.kind === "bool"}
        <path
          class="flow-edge-pulse"
          class:highlighted={active}
          d={edgePath}
          style:stroke={edgeGradientCrestColor(edge, active)}
        />
      {/if}
    </g>
  {/each}

  {#if draftWire}
    <path
      class="flow-edge-path flow-edge-draft"
      class:flow-edge-bool={draftWire.kind === "bool"}
      class:flow-edge-data={draftWire.kind === "data"}
      class:incompatible={Boolean(draftWire.incompatible)}
      data-value-type={draftWire.valueTypeName ?? ""}
      d={draftWire.d}
    />
  {/if}
</svg>

{#each visibleTooltipEdges as edge (edge.id)}
  {@const edgeColor =
    edge.error || edge.errorFocused
      ? "var(--bad)"
      : edge.kind === "data"
        ? dataColorVar(edge.valueTypeName)
        : "var(--flow-edge-bool)"}
  <div
    class="flow-edge-type-tooltip"
    class:below={edge.tooltipPlacement === "below"}
    data-edge-tooltip-id={edge.id}
    style:--edge-data-color={edgeColor}
    style:left={`${edge.midX}px`}
    style:top={`${edge.tooltipPlacement === "below" ? edge.midY + 22 : edge.midY - 22}px`}
    aria-hidden="true"
  >
    {edge.label}
  </div>
{/each}

{#if draftWire?.feedback}
  <div
    class="flow-wire-feedback"
    role="status"
    style:left={`${draftWire.feedback.x}px`}
    style:top={`${draftWire.feedback.y}px`}
  >
    {draftWire.feedback.text}
  </div>
{/if}

{#each mountedActionEdges as edge (edge.id)}
  {@const showInsert = Boolean(oninsert && isEdgeInsertable(edge))}
  {@const showDisconnect = Boolean(edge.disconnectable && ondisconnect)}
  {#if showInsert || showDisconnect}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-edge-actions"
      class:has-insert={showInsert}
      class:visible={isActionsVisible(edge)}
      data-edge-actions-id={edge.id}
      style:left={`${edge.midX}px`}
      style:top={`${edge.midY}px`}
      onpointerenter={(event) => {
        if (event.pointerType !== "touch") setHoveredEdge(edge.id);
      }}
      onpointerleave={(event) => {
        if (event.pointerType !== "touch") scheduleHoverClear(edge.id);
      }}
      onfocusin={() => {
        cancelLeaveTimer();
        focusedEdgeId = edge.id;
      }}
      onfocusout={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!next || !event.currentTarget.contains(next)) {
          if (focusedEdgeId === edge.id) focusedEdgeId = null;
        }
      }}
    >
      {#if showInsert && oninsert}
        <button
          type="button"
          class="flow-edge-insert-btn"
          class:flow-edge-insert-bool={edge.kind === "bool"}
          class:flow-edge-insert-data={edge.kind === "data"}
          data-edge-id={edge.id}
          data-edge-kind={edge.kind}
          data-from-node={edge.fromId}
          data-to-node={edge.toId}
          data-to-port={edge.toPortId}
          aria-label={edge.insertAriaLabel ?? "Insert step"}
          title={edge.insertAriaLabel ?? "Insert step"}
          onpointerdown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation();
            cancelLeaveTimer();
            hoveredEdgeId = null;
            selectedEdgeId = null;
            oninsert(edge, event.currentTarget);
          }}
        >
          <Icon name="plus" size={12} />
        </button>
      {/if}
      {#if showDisconnect && ondisconnect}
        <button
          type="button"
          class="flow-edge-disconnect-btn"
          data-disconnect-edge-id={edge.id}
          aria-label={edge.disconnectAriaLabel ?? "Disconnect wire"}
          title={edge.disconnectAriaLabel ?? "Disconnect wire"}
          onpointerdown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation();
            cancelLeaveTimer();
            hoveredEdgeId = null;
            selectedEdgeId = null;
            ondisconnect(edge);
          }}
        >
          <Icon name="close" size={11} />
        </button>
      {/if}
    </div>
  {/if}
{/each}
