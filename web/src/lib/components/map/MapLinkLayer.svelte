<script lang="ts">
  import type { MapObjectId } from "@/lib/models/ids";
  import {
    clipSegmentToMapViewport,
    isPointInMapViewport,
    MAP_LINK_OVERSCAN_PX,
    type MapColor,
    type MapLinkArrow,
    type MapLinkObject,
    type MapLinkStrokeStyle,
    type MapViewportSize,
    mapColorCss,
  } from "@/lib/models/map/map";

  export interface ScreenPoint {
    x: number;
    y: number;
  }

  interface Props {
    links: readonly MapLinkObject[];
    pinPoints: ReadonlyMap<MapObjectId, ScreenPoint>;
    viewportSize?: MapViewportSize;
    selectedIds: readonly MapObjectId[];
    canWrite: boolean;
    interacting?: boolean;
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
    viewportSize = { width: 0, height: 0 },
    selectedIds,
    canWrite,
    interacting = false,
    mountEpoch = 0,
    pendingLink = null,
    onSelectLink,
    onContextMenuLink,
  }: Props = $props();

  interface ProjectedLink {
    link: MapLinkObject;
    strokeColor: string;
    dash: string | undefined;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    hitX1: number;
    hitY1: number;
    hitX2: number;
    hitY2: number;
    midX: number;
    midY: number;
    dashOffset: number | undefined;
    renderEndArrow: boolean;
    renderStartArrow: boolean;
    endArrowPoints: string | null;
    startArrowPoints: string | null;
    selected: boolean;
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

  let retainedLinks = new Map<MapObjectId, ProjectedLink>();
  let retainedLabels = new Map<MapObjectId, ProjectedLink>();
  let lastMountEpoch = 0;

  const projectedState = $derived.by(() => {
    const isInteracting = interacting;
    const allowNewMounts = !isInteracting || mountEpoch !== lastMountEpoch;
    lastMountEpoch = mountEpoch;
    if (links.length === 0 || (!isInteracting && pinPoints.size === 0)) {
      retainedLinks = new Map();
      retainedLabels = new Map();
      return { items: [] as ProjectedLink[], labels: [] as ProjectedLink[] };
    }
    const selectedSet =
      selectedIds.length > 0 ? new Set<string>(selectedIds) : null;
    const nextLinks = new Map<MapObjectId, ProjectedLink>();
    const nextLabels = new Map<MapObjectId, ProjectedLink>();
    const items: ProjectedLink[] = [];
    const labels: ProjectedLink[] = [];
    for (const link of links) {
      const prev = retainedLinks.get(link.id);
      const prevLabel = retainedLabels.get(link.id);
      const start = pinPoints.get(link.start);
      const end = pinPoints.get(link.end);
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
            prev.visible || prev.showLabel
              ? { ...prev, visible: false, showLabel: false }
              : prev;
          nextLinks.set(link.id, hiddenItem);
          items.push(hiddenItem);
          if (prevLabel) {
            nextLabels.set(link.id, hiddenItem);
            labels.push(hiddenItem);
          }
        }
        continue;
      }
      if (isInteracting && !prev && !allowNewMounts) {
        continue;
      }
      const selected = Boolean(selectedSet?.has(link.id));
      const x1 = roundCoord(clipped.x1);
      const y1 = roundCoord(clipped.y1);
      const x2 = roundCoord(clipped.x2);
      const y2 = roundCoord(clipped.y2);
      const period = dashPeriod(link.stroke_style);
      let dashOffset: number | undefined;
      if (period > 0 && clipped.t0 > 0) {
        const fullLength = Math.hypot(end.x - start.x, end.y - start.y);
        dashOffset =
          Math.round(((clipped.t0 * fullLength) % period) * 100) / 100;
      }
      const midX = roundCoord((start.x + end.x) / 2);
      const midY = roundCoord((start.y + end.y) / 2);
      const hasEndArrow = link.arrow === "end" || link.arrow === "both";
      const hasStartArrow = link.arrow === "both";
      const endArrowPoints =
        hasEndArrow && clipped.t1 === 1
          ? arrowPolygon(start.x, start.y, end.x, end.y, 10)
          : null;
      const startArrowPoints =
        hasStartArrow && clipped.t0 === 0
          ? arrowPolygon(end.x, end.y, start.x, start.y, 10)
          : null;
      const renderEndArrow = !isInteracting
        ? endArrowPoints !== null
        : Boolean(prev?.renderEndArrow) ||
          (allowNewMounts && endArrowPoints !== null);
      const renderStartArrow = !isInteracting
        ? startArrowPoints !== null
        : Boolean(prev?.renderStartArrow) ||
          (allowNewMounts && startArrowPoints !== null);
      const labelVisible =
        Boolean(link.name) &&
        isPointInMapViewport(
          { x: midX, y: midY },
          viewportSize,
          MAP_LINK_OVERSCAN_PX,
        );
      const showLabel =
        labelVisible &&
        (!isInteracting || prevLabel !== undefined || allowNewMounts);
      const item: ProjectedLink = {
        link,
        strokeColor: mapColorCss(link.color),
        dash: dashArray(link.stroke_style),
        x1,
        y1,
        x2,
        y2,
        hitX1: isInteracting && prev ? prev.hitX1 : x1,
        hitY1: isInteracting && prev ? prev.hitY1 : y1,
        hitX2: isInteracting && prev ? prev.hitX2 : x2,
        hitY2: isInteracting && prev ? prev.hitY2 : y2,
        midX,
        midY,
        dashOffset,
        renderEndArrow,
        renderStartArrow,
        endArrowPoints,
        startArrowPoints,
        selected,
        visible: true,
        showLabel,
      };
      nextLinks.set(link.id, item);
      items.push(item);
      if (showLabel || (isInteracting && prevLabel)) {
        nextLabels.set(link.id, item);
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
</script>

<svg class="map-link-layer" aria-label="Pin connections" role="group">
  {#each projectedLinks as item (item.link.id)}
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
      oncontextmenu={(event) => handleLinkContextMenu(item.link.id, event)}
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
        x1={item.hitX1}
        y1={item.hitY1}
        x2={item.hitX2}
        y2={item.hitY2}
      />
    </g>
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
        <polygon points={previewLine.endArrowPoints} fill={previewLine.color} />
      {/if}
    </g>
  {/if}
</svg>

<div class="map-link-labels">
  {#each projectedLabels as item (item.link.id)}
    <div
      class="map-link-label-pos"
      style:display={item.showLabel ? undefined : "none"}
      style:transform={`translate3d(${item.midX}px, ${item.midY}px, 0) translate(-50%, -50%)`}
    >
      <button
        type="button"
        class="map-link-label"
        class:selected={item.selected}
        tabindex="-1"
        onclick={(event) => handleLinkClick(item.link.id, event)}
        oncontextmenu={(event) => handleLinkContextMenu(item.link.id, event)}
      >
        {item.link.name}
      </button>
    </div>
  {/each}
</div>
