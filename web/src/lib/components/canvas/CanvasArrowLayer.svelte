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
    canvasObjectAt,
    canvasPaint,
    nearestAnchor,
    type PathSegment,
    pathSegments,
    type Point,
    routeArrow,
  } from '@/lib/models/canvas/canvas'
  import type { Attachment, Gesture, Tool } from './canvasGestures'

  interface Props {
    shown: CanvasObject[]
    outlines: ReadonlyMap<string, CanvasObject>
    paths: ReadonlyMap<string, readonly Point[]>
    routes: ReadonlyMap<string, ArrowRoute>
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
    gesture,
    tool,
    hover,
    style,
    editedArrow,
    zoom,
  }: Props = $props()

  // Screen pixels a stretch needs before it offers a dot to pull out.
  const MIDPOINT_ROOM = 36

  // FR-CANVAS-099: the arrow being drawn, or the selected arrow while one of
  // its ends is dragged, to where its end would be attached.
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
      return {
        path: routeArrow({ object: from, anchor: active.anchor }, [], moving)
          .path,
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
      return { ...arrow, path: paths.get(arrow.id) ?? [], detached: false }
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
        ? routeArrow(moving, previewPoints, other)
        : routeArrow(other, previewPoints, moving)
    return { ...arrow, path: route.path, detached: !target }
  })

  // FR-CANVAS-099: the shape whose connection points are shown, and the one
  // a dragged end would catch on.
  const anchorView = $derived.by(() => {
    const active = gesture
    const look =
      active?.kind === 'arrow' || active?.kind === 'end'
        ? { at: active.current, target: active.target }
        : tool === 'arrow'
          ? hover
          : null
    if (!look) return null
    const object = look.target ? outlines.get(look.target.id) : undefined
    if (object) return { object, active: look.target?.anchor ?? null }
    const exclude =
      active?.kind === 'arrow'
        ? active.from
        : active?.kind === 'end'
          ? active.fixed
          : null
    const near = nearestAnchor(
      shown.filter((entry) => entry.id !== exclude),
      look.at,
      (CANVAS_ANCHOR_REACH * 3) / zoom,
    )
    return near ? { object: near.object, active: null } : null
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
    {@render strokes(
      pathSegments(arrowPreview.path),
      canvasPaint(arrowPreview.stroke, 'stroke'),
      arrowPreview.stroke_width,
      arrowPreview.stroke_style,
    )}
    {@render strokes(
      arrowHead(arrowPreview.path, arrowPreview.stroke_width),
      canvasPaint(arrowPreview.stroke, 'stroke'),
      arrowPreview.stroke_width,
      'solid',
    )}
  </div>
{/if}

{#if anchorView}
  <!-- FR-CANVAS-099: the points a dragged end can catch on. -->
  {#each CANVAS_ANCHORS as anchor (anchor)}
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

{#if editedArrow && !hideEditedArrowHandles}
  {@const path = editedRoute?.path ?? []}
  {#each path.slice(0, -1) as from, index (index)}
    {@const to = path[index + 1] as Point}
    <!-- A stretch too short to hold a dot beside its ends has none. -->
    {#if (Math.abs(to.x - from.x) + Math.abs(to.y - from.y)) * zoom >= MIDPOINT_ROOM}
      <span
        class="canvas-dot ghost"
        data-canvas-midpoint={editedRoute?.legs[index] ?? index}
        title="Drag to add a waypoint"
        aria-hidden="true"
        style:left={`${(from.x + to.x) / 2}px`}
        style:top={`${(from.y + to.y) / 2}px`}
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
