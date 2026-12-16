<script lang="ts">
  import type { MapObjectId } from "@/lib/models/ids";
  import {
    isPointInMapViewport,
    MAP_LINK_OVERSCAN_PX,
    type MapColor,
    type MapLinkArrow,
    type MapLinkObject,
    type MapLinkStrokeStyle,
    type MapViewportSize,
    mapColorCss,
    segmentIntersectsMapViewport,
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
    pendingLink = null,
    onSelectLink,
    onContextMenuLink,
  }: Props = $props();

  interface ProjectedLink {
    link: MapLinkObject;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    midX: number;
    midY: number;
    endArrowPoints: string | null;
    startArrowPoints: string | null;
    selected: boolean;
    showLabel: boolean;
  }

  function dashArray(style: MapLinkStrokeStyle): string | undefined {
    if (style === "dashed") return "8 6";
    if (style === "dotted") return "2 6";
    return undefined;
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

  const projectedLinks = $derived.by((): ProjectedLink[] => {
    if (links.length === 0 || pinPoints.size === 0) return [];
    const selectedSet = new Set<string>(selectedIds);
    const result: ProjectedLink[] = [];
    for (const link of links) {
      const start = pinPoints.get(link.start);
      const end = pinPoints.get(link.end);
      if (!start || !end) continue;
      const selected = selectedSet.has(link.id);
      if (
        !selected &&
        !segmentIntersectsMapViewport(
          start,
          end,
          viewportSize,
          MAP_LINK_OVERSCAN_PX,
        )
      ) {
        continue;
      }
      const midX = (start.x + end.x) / 2;
      const midY = (start.y + end.y) / 2;
      const endArrowPoints =
        link.arrow === "end" || link.arrow === "both"
          ? arrowPolygon(start.x, start.y, end.x, end.y, 10)
          : null;
      const startArrowPoints =
        link.arrow === "both"
          ? arrowPolygon(end.x, end.y, start.x, start.y, 10)
          : null;
      const showLabel =
        Boolean(link.name) &&
        (selected ||
          isPointInMapViewport(
            { x: midX, y: midY },
            viewportSize,
            MAP_LINK_OVERSCAN_PX,
          ));
      result.push({
        link,
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        midX,
        midY,
        endArrowPoints,
        startArrowPoints,
        selected,
        showLabel,
      });
    }
    return result;
  });

  const previewLine = $derived.by(() => {
    if (!pendingLink) return null;
    const start = pinPoints.get(pendingLink.startId);
    if (!start) return null;
    const end = pendingLink.pointer;
    const endArrowPoints =
      pendingLink.arrow === "end" || pendingLink.arrow === "both"
        ? arrowPolygon(start.x, start.y, end.x, end.y, 4)
        : null;
    return {
      x1: start.x,
      y1: start.y,
      x2: end.x,
      y2: end.y,
      color: mapColorCss(pendingLink.color),
      dash: dashArray(pendingLink.strokeStyle) ?? "6 4",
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
    {@const strokeColor = mapColorCss(item.link.color)}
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
        stroke={strokeColor}
        stroke-dasharray={dashArray(item.link.stroke_style)}
      />
      {#if item.endArrowPoints}
        <polygon
          class="map-link-arrow"
          points={item.endArrowPoints}
          fill={strokeColor}
        />
      {/if}
      {#if item.startArrowPoints}
        <polygon
          class="map-link-arrow"
          points={item.startArrowPoints}
          fill={strokeColor}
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
        stroke-linecap="round"
      />
      {#if previewLine.endArrowPoints}
        <polygon points={previewLine.endArrowPoints} fill={previewLine.color} />
      {/if}
    </g>
  {/if}
</svg>

<div class="map-link-labels">
  {#each projectedLinks as item (item.link.id)}
    {#if item.showLabel}
      <button
        type="button"
        class="map-link-label"
        class:selected={item.selected}
        tabindex="-1"
        style:left={`${item.midX}px`}
        style:top={`${item.midY}px`}
        onclick={(event) => handleLinkClick(item.link.id, event)}
        oncontextmenu={(event) => handleLinkContextMenu(item.link.id, event)}
      >
        {item.link.name}
      </button>
    {/if}
  {/each}
</div>
