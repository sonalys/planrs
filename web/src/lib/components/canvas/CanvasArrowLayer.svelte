<script lang="ts">
  import {
    anchorPoint,
    arrowDashArray,
    type ArrowEnd,
    arrowHeadSvgPath,
    arrowLineStyle,
    arrowPolylineSvgPath,
    arrowRenderStrokeWidth,
    type ArrowRoute,
    arrowSvgBox,
    CANVAS_ANCHOR_REACH,
    CANVAS_ANCHORS,
    type CanvasObject,
    type CanvasStyle,
    canvasObjectAt,
    canvasPaint,
    isPointOccludedAbove,
    nearestAnchor,
    type Point,
    routeArrow,
  } from "@/lib/models/canvas/canvas";
  import type { CanvasObjectId } from "@/lib/models/ids";
  import type { Attachment, Gesture, Tool } from "./canvasGestures";

  interface Props {
    shown: CanvasObject[];
    outlines: ReadonlyMap<string, CanvasObject>;
    routes: ReadonlyMap<string, ArrowRoute>;
    selection: CanvasObjectId[];
    canWrite: boolean;
    gesture: Gesture | null;
    tool: Tool;
    hover: { at: Point; target: Attachment | null } | null;
    style: CanvasStyle;
    editedArrow: CanvasObject | null;
    zoom: number;
  }

  let {
    shown,
    outlines,
    routes,
    selection,
    canWrite,
    gesture,
    tool,
    hover,
    style,
    editedArrow,
    zoom,
  }: Props = $props();
  const MIDPOINT_ROOM = 36;
  const canvasInverse = $derived(1 / zoom);
  const selectionSet = $derived(new Set(selection));
  const arrowPreview = $derived.by(() => {
    const active = gesture;
    if (active?.kind !== "arrow" && active?.kind !== "end") return null;
    if (!active.moved) return null;
    const target = active.target ? outlines.get(active.target.id) : undefined;
    const moving: ArrowEnd = target
      ? { object: target, anchor: active.target?.anchor ?? null }
      : active.current;
    if (active.kind === "arrow") {
      const from = outlines.get(active.from);
      if (!from || (!target && canvasObjectAt([from], active.current))) {
        return null;
      }
      const route = routeArrow(
        { object: from, anchor: active.anchor },
        [],
        moving,
        style.arrow_style,
      );
      return {
        path: route.path,
        bounds: route.bounds,
        svgPath: route.svgPath,
        ...style,
        stroke_style: arrowLineStyle(style.stroke_style),
        detached: !target,
      };
    }
    const arrow = shown.find((object) => object.id === active.id);
    const fixed = outlines.get(active.fixed);
    if (!arrow || !fixed) return null;
    if (!target && canvasObjectAt([fixed], active.current)) {
      const existing = routes.get(arrow.id);
      return {
        ...arrow,
        path: existing?.path ?? [],
        bounds: existing?.bounds ?? null,
        svgPath: existing?.svgPath,
        detached: false,
      };
    }
    const other: ArrowEnd = {
      object: fixed,
      anchor: active.end === "start" ? arrow.end_anchor : arrow.start_anchor,
    };
    const previousEnd = active.end === "start" ? arrow.start : arrow.end;
    const previewPoints =
      target && target.id !== previousEnd ? [] : arrow.points;
    const route =
      active.end === "start"
        ? routeArrow(moving, previewPoints, other, arrow.arrow_style)
        : routeArrow(other, previewPoints, moving, arrow.arrow_style);
    return {
      ...arrow,
      path: route.path,
      bounds: route.bounds,
      svgPath: route.svgPath,
      detached: !target,
    };
  });
  const anchorView = $derived.by(() => {
    const active = gesture;
    const look =
      active?.kind === "arrow" || active?.kind === "end"
        ? { at: active.current, target: active.target }
        : tool === "arrow"
          ? hover
          : null;
    if (!look) return null;
    const exclude =
      active?.kind === "arrow"
        ? active.from
        : active?.kind === "end"
          ? active.fixed
          : null;
    const object = look.target ? outlines.get(look.target.id) : undefined;
    if (object) {
      const anchors = CANVAS_ANCHORS.filter(
        (anchor) =>
          !isPointOccludedAbove(shown, object.id, anchorPoint(object, anchor)),
      );
      if (anchors.length === 0) return null;
      const activeAnchor =
        look.target?.anchor && anchors.includes(look.target.anchor)
          ? look.target.anchor
          : null;
      return { object, anchors, active: activeAnchor };
    }
    const near = nearestAnchor(
      shown,
      look.at,
      (CANVAS_ANCHOR_REACH * 3) / zoom,
      exclude,
    );
    if (!near) return null;
    const anchors = CANVAS_ANCHORS.filter(
      (anchor) =>
        !isPointOccludedAbove(
          shown,
          near.object.id,
          anchorPoint(near.object, anchor),
        ),
    );
    return anchors.length > 0
      ? { object: near.object, anchors, active: null }
      : null;
  });
  const hoverConnector = $derived.by(() => {
    if (!canWrite || tool !== "select" || gesture || !hover?.target?.anchor) {
      return null;
    }
    const object = outlines.get(hover.target.id);
    if (!object || selectionSet.has(object.id)) return null;
    const at = anchorPoint(object, hover.target.anchor);
    if (isPointOccludedAbove(shown, object.id, at)) return null;
    return {
      object,
      anchor: hover.target.anchor,
      at,
    };
  });

  const hideEditedArrowHandles = $derived(
    gesture?.kind === "end" && gesture.moved,
  );
  const editedRoute = $derived(
    editedArrow ? routes.get(editedArrow.id) : undefined,
  );
</script>

{#if arrowPreview}
  {@const strokeWidth = arrowRenderStrokeWidth(arrowPreview.stroke_width, zoom)}
  {@const strokeColor = canvasPaint(arrowPreview.stroke, "stroke")}
  {@const shaftPath =
    arrowPreview.svgPath ?? arrowPolylineSvgPath(arrowPreview.path)}
  {@const headPath = arrowHeadSvgPath(arrowPreview.path, strokeWidth)}
  {@const svgBox = arrowSvgBox(arrowPreview.bounds, strokeWidth)}
  <div
    class="canvas-object canvas-arrow pending"
    class:detached={arrowPreview.detached}
  >
    <svg
      class="canvas-arrow-svg"
      style:left={`${svgBox.x}px`}
      style:top={`${svgBox.y}px`}
      width={svgBox.width}
      height={svgBox.height}
      viewBox={`${svgBox.x} ${svgBox.y} ${svgBox.width} ${svgBox.height}`}
      aria-hidden="true"
    >
      {#if shaftPath}
        <path
          class="canvas-arrow-path canvas-arrow-shaft"
          d={shaftPath}
          fill="none"
          stroke={strokeColor}
          stroke-width={strokeWidth}
          stroke-dasharray={arrowDashArray(
            arrowPreview.stroke_style,
            strokeWidth,
          )}
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      {/if}
      {#if headPath}
        <path
          class="canvas-arrow-path canvas-arrow-head"
          d={headPath}
          fill="none"
          stroke={strokeColor}
          stroke-width={strokeWidth}
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      {/if}
    </svg>
  </div>
{/if}

{#if anchorView}
    {#each anchorView.anchors as anchor (anchor)}
    {@const at = anchorPoint(anchorView.object, anchor)}
    <span
      class="canvas-anchor"
      class:active={anchorView.active === anchor}
      data-canvas-anchor={anchor}
      aria-hidden="true"
      style:--canvas-inverse={canvasInverse}
      style:left={`${at.x}px`}
      style:top={`${at.y}px`}
    ></span>
  {/each}
{/if}

{#if hoverConnector}
    <span
    class="canvas-connector"
    data-canvas-connector={hoverConnector.anchor}
    data-canvas-connector-object={hoverConnector.object.id}
    title="Drag to another object to draw an arrow"
    aria-hidden="true"
    style:--canvas-inverse={canvasInverse}
    style:left={`${hoverConnector.at.x}px`}
    style:top={`${hoverConnector.at.y}px`}
  ></span>
{/if}

{#if editedArrow && !hideEditedArrowHandles}
  {@const path = editedRoute?.path ?? []}
  {@const midpoints = editedRoute?.midpoints ?? []}
  {#each midpoints as mp, index (index)}
        {#if mp.span * zoom >= MIDPOINT_ROOM}
      <span
        class="canvas-dot ghost"
        data-canvas-midpoint={mp.leg}
        title="Drag to add a waypoint"
        aria-hidden="true"
        style:--canvas-inverse={canvasInverse}
        style:left={`${mp.point.x}px`}
        style:top={`${mp.point.y}px`}
      ></span>
    {/if}
  {/each}
  {#each [path[0], path[path.length - 1]] as at, index (index)}
    {#if at}
            <span
        class="canvas-dot canvas-end"
        data-canvas-end={index === 0 ? "start" : "end"}
        title="Drag to attach this end elsewhere"
        aria-hidden="true"
        style:--canvas-inverse={canvasInverse}
        style:left={`${at.x}px`}
        style:top={`${at.y}px`}
      ></span>
    {/if}
  {/each}
  {#each editedArrow.points as point, index (index)}
    <span
      class="canvas-dot"
      data-canvas-point={index}
      title="Drag to move · Double-click to remove"
      aria-hidden="true"
      style:--canvas-inverse={canvasInverse}
      style:left={`${point.x}px`}
      style:top={`${point.y}px`}
    ></span>
  {/each}
{/if}
