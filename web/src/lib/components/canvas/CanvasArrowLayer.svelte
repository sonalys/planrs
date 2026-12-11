<script lang="ts">
  import {
    anchorPoint,
    type ArrowEnd,
    arrowHead,
    arrowLineStyle,
    type ArrowRoute,
    CANVAS_ANCHOR_REACH,
    CANVAS_ANCHORS,
    type CanvasObject,
    type CanvasStyle,
    type CanvasValues,
    canvasObjectAt,
    canvasPaint,
    isPointOccludedAbove,
    nearestAnchor,
    type PathSegment,
    pathSegments,
    type Point,
    routeArrow,
  } from '@/lib/models/canvas/canvas'
  import type { CanvasObjectId } from '@/lib/models/ids'
  import type { Attachment, Gesture, Tool } from './canvasGestures'

  interface Props {
    shown: CanvasObject[]
    outlines: ReadonlyMap<string, CanvasObject>
    paths: ReadonlyMap<string, readonly Point[]>
    routes: ReadonlyMap<string, ArrowRoute>
    selection: CanvasObjectId[]
    canWrite: boolean
    gesture: Gesture | null
    tool: Tool
    hover: { at: Point; target: Attachment | null } | null
    style: CanvasStyle
    editedArrow: CanvasObject | null
    zoom: number
  }

  let {
    shown,
    outlines,
    paths,
    routes,
    selection,
    canWrite,
    gesture,
    tool,
    hover,
    style,
    editedArrow,
    zoom,
  }: Props = $props()

  // Screen pixels a stretch needs before it offers a dot to pull out.
  const MIDPOINT_ROOM = 36

  function curveDashArray(
    strokeStyle: CanvasValues['stroke_style'],
    strokeWidth: number,
  ): string | undefined {
    if (strokeStyle === 'dashed') return `${strokeWidth * 3.5} ${strokeWidth * 2.5}`
    if (strokeStyle === 'dotted') return `0.5 ${strokeWidth * 2.4}`
    return undefined
  }

  // FR-CANVAS-099, FR-CANVAS-228: the arrow being drawn, or the selected arrow
  // while one of its ends is dragged, to where its end would be attached.
  const arrowPreview = $derived.by(() => {
    const active = gesture
    if (active?.kind !== 'arrow' && active?.kind !== 'end') return null
    if (!active.moved) return null
    const target = active.target ? outlines.get(active.target.id) : undefined
    const moving: ArrowEnd = target
      ? { object: target, anchor: active.target?.anchor ?? null }
      : active.current
    if (active.kind === 'arrow') {
      const from = outlines.get(active.from)
      // Still inside the shape it starts from: nothing to draw yet.
      if (!from || (!target && canvasObjectAt([from], active.current))) {
        return null
      }
      const route = routeArrow(
        { object: from, anchor: active.anchor },
        [],
        moving,
        style.arrow_style,
      )
      return {
        path: route.path,
        svgPath: route.svgPath,
        ...style,
        stroke_style: arrowLineStyle(style.stroke_style),
        detached: !target,
      }
    }
    const arrow = shown.find((object) => object.id === active.id)
    const fixed = outlines.get(active.fixed)
    if (!arrow || !fixed) return null
    // Over the shape at its other end, a release changes nothing: the arrow
    // is shown as it is.
    if (!target && canvasObjectAt([fixed], active.current)) {
      const existing = routes.get(arrow.id)
      return {
        ...arrow,
        path: existing?.path ?? paths.get(arrow.id) ?? [],
        svgPath: existing?.svgPath,
        detached: false,
      }
    }
    const other: ArrowEnd = {
      object: fixed,
      anchor: active.end === 'start' ? arrow.end_anchor : arrow.start_anchor,
    }
    // FR-CANVAS-215: re-attaching an end to another shape clears stale manual
    // dots, so preview the clean route between the new ends.
    const previousEnd = active.end === 'start' ? arrow.start : arrow.end
    const previewPoints =
      target && target.id !== previousEnd ? [] : arrow.points
    const route =
      active.end === 'start'
        ? routeArrow(moving, previewPoints, other, arrow.arrow_style)
        : routeArrow(other, previewPoints, moving, arrow.arrow_style)
    return {
      ...arrow,
      path: route.path,
      svgPath: route.svgPath,
      detached: !target,
    }
  })

  // FR-CANVAS-099, FR-CANVAS-244: the shape whose unoccluded connection points
  // are shown, and the one a dragged end would catch on.
  const anchorView = $derived.by(() => {
    const active = gesture
    const look =
      active?.kind === 'arrow' || active?.kind === 'end'
        ? { at: active.current, target: active.target }
        : tool === 'arrow'
          ? hover
          : null
    if (!look) return null
    const exclude =
      active?.kind === 'arrow'
        ? active.from
        : active?.kind === 'end'
          ? active.fixed
          : null
    const object = look.target ? outlines.get(look.target.id) : undefined
    if (object) {
      const anchors = CANVAS_ANCHORS.filter(
        (anchor) =>
          !isPointOccludedAbove(shown, object.id, anchorPoint(object, anchor)),
      )
      if (anchors.length === 0) return null
      const activeAnchor =
        look.target?.anchor && anchors.includes(look.target.anchor)
          ? look.target.anchor
          : null
      return { object, anchors, active: activeAnchor }
    }
    const near = nearestAnchor(
      shown,
      look.at,
      (CANVAS_ANCHOR_REACH * 3) / zoom,
      exclude,
    )
    if (!near) return null
    const anchors = CANVAS_ANCHORS.filter(
      (anchor) =>
        !isPointOccludedAbove(
          shown,
          near.object.id,
          anchorPoint(near.object, anchor),
        ),
    )
    return anchors.length > 0 ? { object: near.object, anchors, active: null } : null
  })

  // FR-CANVAS-227, FR-CANVAS-244: hovering near the border of an unselected
  // shape with the selection tool proposes a single border connector dot
  // directly on its outline, suppressed if hidden beneath a higher object.
  const hoverConnector = $derived.by(() => {
    if (!canWrite || tool !== 'select' || gesture || !hover?.target?.anchor) {
      return null
    }
    const object = outlines.get(hover.target.id)
    if (!object || selection.includes(object.id)) return null
    const at = anchorPoint(object, hover.target.anchor)
    if (isPointOccludedAbove(shown, object.id, at)) return null
    return {
      object,
      anchor: hover.target.anchor,
      at,
    }
  })

  const hideEditedArrowHandles = $derived(
    gesture?.kind === 'end' && gesture.moved,
  )
  const editedRoute = $derived(
    editedArrow ? routes.get(editedArrow.id) : undefined,
  )
</script>

{#snippet strokes(
  segments: PathSegment[],
  stroke: string,
  strokeWidth: number,
  strokeStyle: string,
)}
  {#each segments as segment, index (index)}
    <span
      class="canvas-line"
      style:left={`${segment.x}px`}
      style:top={`${segment.y - strokeWidth / 2}px`}
      style:width={`${segment.length}px`}
      style:border-top={`${strokeWidth}px ${strokeStyle} ${stroke}`}
      style:transform={`rotate(${segment.angle}deg)`}
    ></span>
  {/each}
{/snippet}

{#if arrowPreview}
  <div
    class="canvas-object canvas-arrow pending"
    class:detached={arrowPreview.detached}
  >
    {#if arrowPreview.svgPath}
      <svg class="canvas-arrow-curve" width="1" height="1" aria-hidden="true">
        <path
          class="canvas-curve-path"
          d={arrowPreview.svgPath}
          fill="none"
          stroke={canvasPaint(arrowPreview.stroke, 'stroke')}
          stroke-width={arrowPreview.stroke_width}
          stroke-dasharray={curveDashArray(
            arrowPreview.stroke_style,
            arrowPreview.stroke_width,
          )}
          stroke-linecap="round"
        />
      </svg>
    {:else}
      {@render strokes(
        pathSegments(arrowPreview.path),
        canvasPaint(arrowPreview.stroke, 'stroke'),
        arrowPreview.stroke_width,
        arrowPreview.stroke_style,
      )}
    {/if}
    {@render strokes(
      arrowHead(arrowPreview.path, arrowPreview.stroke_width),
      canvasPaint(arrowPreview.stroke, 'stroke'),
      arrowPreview.stroke_width,
      'solid',
    )}
  </div>
{/if}

{#if anchorView}
  <!-- FR-CANVAS-099, FR-CANVAS-244: the unoccluded points a dragged end can catch on. -->
  {#each anchorView.anchors as anchor (anchor)}
    {@const at = anchorPoint(anchorView.object, anchor)}
    <span
      class="canvas-anchor"
      class:active={anchorView.active === anchor}
      data-canvas-anchor={anchor}
      aria-hidden="true"
      style:left={`${at.x}px`}
      style:top={`${at.y}px`}
    ></span>
  {/each}
{/if}

{#if hoverConnector}
  <!-- FR-CANVAS-227: hover-proposed border connector dot on an unselected shape. -->
  <span
    class="canvas-connector"
    data-canvas-connector={hoverConnector.anchor}
    data-canvas-connector-object={hoverConnector.object.id}
    title="Drag to another object to draw an arrow"
    aria-hidden="true"
    style:left={`${hoverConnector.at.x}px`}
    style:top={`${hoverConnector.at.y}px`}
  ></span>
{/if}

{#if editedArrow && !hideEditedArrowHandles}
  {@const path = editedRoute?.path ?? []}
  {@const midpoints = editedRoute?.midpoints ?? []}
  {#each midpoints as mp, index (index)}
    <!-- A stretch too short to hold a dot beside its ends has none. -->
    {#if mp.span * zoom >= MIDPOINT_ROOM}
      <span
        class="canvas-dot ghost"
        data-canvas-midpoint={mp.leg}
        title="Drag to add a waypoint"
        aria-hidden="true"
        style:left={`${mp.point.x}px`}
        style:top={`${mp.point.y}px`}
      ></span>
    {/if}
  {/each}
  {#each [path[0], path[path.length - 1]] as at, index (index)}
    {#if at}
      <!-- FR-CANVAS-102: the ends, to attach elsewhere. -->
      <span
        class="canvas-dot canvas-end"
        data-canvas-end={index === 0 ? 'start' : 'end'}
        title="Drag to attach this end elsewhere"
        aria-hidden="true"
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
      style:left={`${point.x}px`}
      style:top={`${point.y}px`}
    ></span>
  {/each}
{/if}
