<script lang="ts">
  import type { MapObjectId } from "@/lib/models/ids";
  import {
    clipSegmentToMapViewport,
    computeMapLinkLabels,
    isPointInMapViewport,
    MAP_LINK_OVERSCAN_PX,
    type MapColor,
    type MapLinkArrow,
    type MapLinkObject,
    type MapLinkStrokeStyle,
    type MapLodLinkLabelInput,
    type MapLodObstacle,
    type MapViewportSize,
    mapColorCss,
    resolveMapLinksForLod,
  } from "@/lib/models/map/map";

  export interface ScreenPoint {
    x: number;
    y: number;
  }

  const EMPTY_CLUSTER_POINTS: ReadonlyMap<string, ScreenPoint> = new Map();
  const EMPTY_PIN_CLUSTER_IDS: ReadonlyMap<MapObjectId, string> = new Map();
  const EMPTY_LABEL_OBSTACLES: readonly MapLodObstacle[] = [];
  const ZERO_PAN_OFFSET: ScreenPoint = { x: 0, y: 0 };

  interface Props {
    links: readonly MapLinkObject[];
    pinPoints: ReadonlyMap<MapObjectId, ScreenPoint>;
    clusterPoints?: ReadonlyMap<string, ScreenPoint>;
    pinClusterIds?: ReadonlyMap<MapObjectId, string>;
    labelObstacles?: readonly MapLodObstacle[];
    panOffset?: ScreenPoint;
    viewportSize?: MapViewportSize;
    selectedIds: readonly MapObjectId[];
    canWrite: boolean;
    interacting?: boolean;
    draggingPin?: boolean;
    mountEpoch?: number;
    pendingLink?: {
      startId: MapObjectId;
      pointer: ScreenPoint;
      color: MapColor;
      strokeStyle: MapLinkStrokeStyle;
      arrow: MapLinkArrow;
    } | null;
    onSelectLink: (id: MapObjectId, additive: boolean) => void;
    onContextMenuLink: (id: MapObjectId, event: MouseEvent) => void;
  }

  let {
    links,
    pinPoints,
    clusterPoints = EMPTY_CLUSTER_POINTS,
    pinClusterIds = EMPTY_PIN_CLUSTER_IDS,
    labelObstacles = EMPTY_LABEL_OBSTACLES,
    panOffset = ZERO_PAN_OFFSET,
    viewportSize = { width: 0, height: 0 },
    selectedIds,
    canWrite,
    interacting = false,
    draggingPin = false,
    mountEpoch = 0,
    pendingLink = null,
    onSelectLink,
    onContextMenuLink,
  }: Props = $props();

  interface ProjectedLink {
    key: string;
    link: MapLinkObject;
    strokeColor: string;
    dash: string | undefined;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    midX: number;
    midY: number;
    dashOffset: number | undefined;
    renderEndArrow: boolean;
    renderStartArrow: boolean;
    endArrowPoints: string | null;
    startArrowPoints: string | null;
    selected: boolean;
    aggregated: boolean;
    count: number;
    visible: boolean;
    showLabel: boolean;
  }

  function dashArray(style: MapLinkStrokeStyle): string | undefined {
    if (style === "dashed") return "8 6";
    if (style === "dotted") return "2 6";
    return undefined;
  }

  function dashPeriod(style: MapLinkStrokeStyle): number {
    if (style === "dashed") return 14;
    if (style === "dotted") return 8;
    return 0;
  }

  function roundCoord(value: number): number {
    return Math.round(value * 10) / 10;
  }

  function arrowPolygon(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    inset = 10,
  ): string | null {
    const dx = toX - fromX;
    const dy = toY - fromY;
    const length = Math.hypot(dx, dy);
    if (length < inset + 8) return null;
    const ux = dx / length;
    const uy = dy / length;
    const tipX = toX - ux * inset;
    const tipY = toY - uy * inset;
    const headLen = 10;
    const headWidth = 5;
    const baseX = tipX - ux * headLen;
    const baseY = tipY - uy * headLen;
    const leftX = baseX - uy * headWidth;
    const leftY = baseY + ux * headWidth;
    const rightX = baseX + uy * headWidth;
    const rightY = baseY - ux * headWidth;
    return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${leftX.toFixed(1)},${leftY.toFixed(1)} ${rightX.toFixed(1)},${rightY.toFixed(1)}`;
  }

  let retainedLinks = new Map<string, ProjectedLink>();
  let retainedLabels = new Map<string, ProjectedLink>();
  let lastMountEpoch = 0;
  let destroyed = false;
  let hoveredLinkId = $state<MapObjectId | null>(null);
  let focusedLinkId = $state<MapObjectId | null>(null);

  $effect(() => {
    destroyed = false;
    return () => {
      destroyed = true;
    };
  });

  $effect(() => {
    if (interacting || draggingPin) {
      hoveredLinkId = null;
    }
  });

  const panTransform = $derived(
    panOffset.x === 0 && panOffset.y === 0
      ? undefined
      : `translate3d(${panOffset.x}px, ${panOffset.y}px, 0)`,
  );

  const resolvedLinks = $derived.by(() => {
    if (links.length === 0) return [];
    const selectedSet =
      selectedIds.length > 0 ? new Set<string>(selectedIds) : null;
    return resolveMapLinksForLod(links, pinClusterIds, selectedSet);
  });

  const projectedState = $derived.by(() => {
    const isInteracting = interacting;
    const allowNewMounts = !isInteracting || mountEpoch !== lastMountEpoch;
    lastMountEpoch = mountEpoch;
    const hoveredId = hoveredLinkId;
    const focusedId = focusedLinkId;
    if (
      resolvedLinks.length === 0 ||
      (!isInteracting && pinPoints.size === 0 && clusterPoints.size === 0)
    ) {
      retainedLinks = new Map();
      retainedLabels = new Map();
      return { items: [] as ProjectedLink[], labels: [] as ProjectedLink[] };
    }
    const nextLinks = new Map<string, ProjectedLink>();
    const nextLabels = new Map<string, ProjectedLink>();
    const items: ProjectedLink[] = [];
    const labels: ProjectedLink[] = [];
    const labelInputs: MapLodLinkLabelInput[] = [];
    const pendingLabelItems: Array<{
      item: ProjectedLink;
      prevLabel: ProjectedLink | undefined;
    }> = [];

    for (const entry of resolvedLinks) {
      const { key, link, aggregated, count, selected } = entry;
      const prev = retainedLinks.get(key);
      const prevLabel = retainedLabels.get(key);
      const start =
        entry.startTarget.kind === "cluster"
          ? clusterPoints.get(entry.startTarget.id)
          : pinPoints.get(entry.startTarget.id);
      const end =
        entry.endTarget.kind === "cluster"
          ? clusterPoints.get(entry.endTarget.id)
          : pinPoints.get(entry.endTarget.id);
      const clipped =
        start && end
          ? clipSegmentToMapViewport(
              start,
              end,
              viewportSize,
              MAP_LINK_OVERSCAN_PX,
            )
          : null;
      if (!start || !end || !clipped) {
        if (isInteracting && prev) {
          const hiddenItem: ProjectedLink =
            prev.visible || prev.showLabel || prev.selected !== selected
              ? { ...prev, visible: false, showLabel: false, selected }
              : prev;
          nextLinks.set(key, hiddenItem);
          items.push(hiddenItem);
          if (prevLabel && !aggregated) {
            nextLabels.set(key, hiddenItem);
            labels.push(hiddenItem);
          }
        }
        continue;
      }
      if (isInteracting && !prev && !allowNewMounts) {
        continue;
      }
      const x1 = roundCoord(clipped.x1);
      const y1 = roundCoord(clipped.y1);
      const x2 = roundCoord(clipped.x2);
      const y2 = roundCoord(clipped.y2);
      const fullLength = Math.hypot(end.x - start.x, end.y - start.y);
      const clippedLength = Math.hypot(
        clipped.x2 - clipped.x1,
        clipped.y2 - clipped.y1,
      );
      const period = aggregated ? 0 : dashPeriod(link.stroke_style);
      let dashOffset: number | undefined;
      if (period > 0 && clipped.t0 > 0) {
        dashOffset =
          Math.round(((clipped.t0 * fullLength) % period) * 100) / 100;
      }
      const midX = roundCoord((start.x + end.x) / 2);
      const midY = roundCoord((start.y + end.y) / 2);
      const endInset = entry.endTarget.kind === "cluster" ? 18 : 10;
      const startInset = entry.startTarget.kind === "cluster" ? 18 : 10;
      const hasEndArrow =
        !aggregated && (link.arrow === "end" || link.arrow === "both");
      const hasStartArrow = !aggregated && link.arrow === "both";
      const endArrowPoints =
        hasEndArrow && clipped.t1 === 1
          ? arrowPolygon(start.x, start.y, end.x, end.y, endInset)
          : null;
      const startArrowPoints =
        hasStartArrow && clipped.t0 === 0
          ? arrowPolygon(end.x, end.y, start.x, start.y, startInset)
          : null;
      const renderEndArrow = !isInteracting
        ? endArrowPoints !== null
        : Boolean(prev?.renderEndArrow) ||
          (allowNewMounts && endArrowPoints !== null);
      const renderStartArrow = !isInteracting
        ? startArrowPoints !== null
        : Boolean(prev?.renderStartArrow) ||
          (allowNewMounts && startArrowPoints !== null);
      const labelEligible =
        !aggregated &&
        Boolean(link.name) &&
        isPointInMapViewport(
          { x: midX, y: midY },
          viewportSize,
          MAP_LINK_OVERSCAN_PX,
        );
      const item: ProjectedLink = {
        key,
        link,
        strokeColor: mapColorCss(link.color),
        dash: aggregated ? undefined : dashArray(link.stroke_style),
        x1,
        y1,
        x2,
        y2,
        midX,
        midY,
        dashOffset,
        renderEndArrow,
        renderStartArrow,
        endArrowPoints,
        startArrowPoints,
        selected,
        aggregated,
        count,
        visible: true,
        showLabel: false,
      };
      nextLinks.set(key, item);
      items.push(item);
      if (labelEligible) {
        labelInputs.push({
          key,
          midX,
          midY,
          name: link.name,
          fullLength,
          clippedLength,
          protected:
            selected || hoveredId === link.id || focusedId === link.id,
        });
        pendingLabelItems.push({ item, prevLabel });
      } else if (isInteracting && prevLabel && !aggregated) {
        nextLabels.set(key, item);
        labels.push(item);
      }
    }

    const visibleLabelKeys = computeMapLinkLabels(
      labelInputs,
      labelObstacles,
      viewportSize,
    );
    for (const { item, prevLabel } of pendingLabelItems) {
      const allowed = visibleLabelKeys.has(item.key);
      const showLabel =
        allowed && (!isInteracting || prevLabel !== undefined || allowNewMounts);
      item.showLabel = showLabel;
      if (showLabel || (isInteracting && prevLabel)) {
        nextLabels.set(item.key, item);
        labels.push(item);
      }
    }

    retainedLinks = nextLinks;
    retainedLabels = nextLabels;
    return { items, labels };
  });
  const projectedLinks = $derived(projectedState.items);
  const projectedLabels = $derived(projectedState.labels);

  const previewLine = $derived.by(() => {
    if (!pendingLink) return null;
    const start = pinPoints.get(pendingLink.startId);
    if (!start) return null;
    const end = pendingLink.pointer;
    const clipped = clipSegmentToMapViewport(
      start,
      end,
      viewportSize,
      MAP_LINK_OVERSCAN_PX,
    );
    if (!clipped) return null;
    const period = dashPeriod(pendingLink.strokeStyle) || 10;
    const dashOffset =
      clipped.t0 > 0
        ? Math.round(
            ((clipped.t0 * Math.hypot(end.x - start.x, end.y - start.y)) %
              period) *
              100,
          ) / 100
        : undefined;
    const endArrowPoints =
      (pendingLink.arrow === "end" || pendingLink.arrow === "both") &&
      clipped.t1 === 1
        ? arrowPolygon(start.x, start.y, end.x, end.y, 4)
        : null;
    return {
      x1: roundCoord(clipped.x1),
      y1: roundCoord(clipped.y1),
      x2: roundCoord(clipped.x2),
      y2: roundCoord(clipped.y2),
      color: mapColorCss(pendingLink.color),
      dash: dashArray(pendingLink.strokeStyle) ?? "6 4",
      dashOffset,
      endArrowPoints,
    };
  });

  function handleLinkClick(id: MapObjectId, event: MouseEvent): void {
    event.stopPropagation();
    onSelectLink(id, event.shiftKey);
  }

  function handleLinkKeydown(id: MapObjectId, event: KeyboardEvent): void {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    onSelectLink(id, event.shiftKey);
  }

  function handleLinkContextMenu(id: MapObjectId, event: MouseEvent): void {
    if (!canWrite) return;
    event.preventDefault();
    event.stopPropagation();
    onContextMenuLink(id, event);
  }

  function handleLinkPointerEnter(id: MapObjectId): void {
    if (interacting || draggingPin) return;
    hoveredLinkId = id;
  }

  function handleLinkPointerLeave(id: MapObjectId, event: PointerEvent): void {
    if (hoveredLinkId !== id) return;
    if (
      event.currentTarget instanceof Element &&
      !event.currentTarget.isConnected
    ) {
      return;
    }
    const related = event.relatedTarget;
    if (
      related instanceof Element &&
      related.closest(
        `[data-map-link-id="${id}"], [data-map-link-label-id="${id}"]`,
      )
    ) {
      return;
    }
    hoveredLinkId = null;
  }

  function handleLinkFocus(id: MapObjectId, event: FocusEvent): void {
    if (
      event.currentTarget instanceof Element &&
      !event.currentTarget.isConnected
    ) {
      return;
    }
    focusedLinkId = id;
  }

  function handleLinkBlur(id: MapObjectId, event: FocusEvent): void {
    if (focusedLinkId !== id) return;
    const blurred = event.currentTarget;
    queueMicrotask(() => {
      if (
        !destroyed &&
        focusedLinkId === id &&
        document.activeElement !== blurred
      ) {
        focusedLinkId = null;
      }
    });
  }
</script>

<div class="map-link-layer-clip">
  <div
    class="map-link-pan"
    class:is-interacting={interacting}
    style:transform={panTransform}
  >
    <svg
      class="map-link-layer"
      class:is-pin-dragging={draggingPin}
      aria-label="Pin connections"
      role="group"
    >
      {#each projectedLinks as item (item.key)}
        {#if item.aggregated}
          <g
            class="map-link-group is-aggregated"
            class:selected={item.selected}
            data-aggregate-count={item.count}
            aria-hidden="true"
            style:display={item.visible ? undefined : "none"}
          >
            {#if item.selected}
              <line
                class="map-link-halo"
                x1={item.x1}
                y1={item.y1}
                x2={item.x2}
                y2={item.y2}
              />
            {/if}
            <line
              class="map-link-stroke"
              x1={item.x1}
              y1={item.y1}
              x2={item.x2}
              y2={item.y2}
              stroke={item.strokeColor}
            />
          </g>
        {:else}
          <g
            class="map-link-group"
            class:selected={item.selected}
            data-map-link-id={item.link.id}
            role="button"
            tabindex="-1"
            aria-label={item.link.name
              ? `Link: ${item.link.name}`
              : "Link between pins"}
            aria-pressed={item.selected}
            style:display={item.visible ? undefined : "none"}
            onclick={(event) => handleLinkClick(item.link.id, event)}
            onkeydown={(event) => handleLinkKeydown(item.link.id, event)}
            oncontextmenu={(event) =>
              handleLinkContextMenu(item.link.id, event)}
            onpointerenter={() => handleLinkPointerEnter(item.link.id)}
            onpointerleave={(event) =>
              handleLinkPointerLeave(item.link.id, event)}
            onfocus={(event) => handleLinkFocus(item.link.id, event)}
            onblur={(event) => handleLinkBlur(item.link.id, event)}
          >
            {#if item.selected}
              <line
                class="map-link-halo"
                x1={item.x1}
                y1={item.y1}
                x2={item.x2}
                y2={item.y2}
              />
            {/if}
            <line
              class="map-link-stroke"
              x1={item.x1}
              y1={item.y1}
              x2={item.x2}
              y2={item.y2}
              stroke={item.strokeColor}
              stroke-dasharray={item.dash}
              stroke-dashoffset={item.dashOffset}
            />
            {#if item.renderEndArrow}
              <polygon
                class="map-link-arrow"
                points={item.endArrowPoints ?? ""}
                fill={item.strokeColor}
                style:display={item.endArrowPoints ? undefined : "none"}
              />
            {/if}
            {#if item.renderStartArrow}
              <polygon
                class="map-link-arrow"
                points={item.startArrowPoints ?? ""}
                fill={item.strokeColor}
                style:display={item.startArrowPoints ? undefined : "none"}
              />
            {/if}
            <line
              class="map-link-hit"
              x1={item.x1}
              y1={item.y1}
              x2={item.x2}
              y2={item.y2}
            />
          </g>
        {/if}
      {/each}

      {#if previewLine}
        <g class="map-link-preview" aria-hidden="true">
          <line
            x1={previewLine.x1}
            y1={previewLine.y1}
            x2={previewLine.x2}
            y2={previewLine.y2}
            stroke={previewLine.color}
            stroke-width="2.5"
            stroke-dasharray={previewLine.dash}
            stroke-dashoffset={previewLine.dashOffset}
            stroke-linecap="round"
          />
          {#if previewLine.endArrowPoints}
            <polygon
              points={previewLine.endArrowPoints}
              fill={previewLine.color}
            />
          {/if}
        </g>
      {/if}
    </svg>
  </div>
</div>

<div class="map-link-labels" class:is-pin-dragging={draggingPin}>
  <div
    class="map-link-labels-pan"
    class:is-interacting={interacting}
    style:transform={panTransform}
  >
    {#each projectedLabels as item (item.key)}
      <button
        type="button"
        class="map-link-label"
        class:selected={item.selected}
        data-map-link-label-id={item.link.id}
        tabindex="-1"
        style:display={item.showLabel ? undefined : "none"}
        style:transform={`translate3d(${item.midX}px, ${item.midY}px, 0) translate(-50%, -50%)`}
        onclick={(event) => handleLinkClick(item.link.id, event)}
        oncontextmenu={(event) => handleLinkContextMenu(item.link.id, event)}
        onpointerenter={() => handleLinkPointerEnter(item.link.id)}
        onpointerleave={(event) => handleLinkPointerLeave(item.link.id, event)}
        onfocus={(event) => handleLinkFocus(item.link.id, event)}
        onblur={(event) => handleLinkBlur(item.link.id, event)}
      >
        {item.link.name}
      </button>
    {/each}
  </div>
</div>
