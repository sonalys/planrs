<script lang="ts" module>
  import type { ComponentProps } from "svelte";
  import PropertyValueDisplay from "@/lib/components/properties/PropertyValueDisplay.svelte";
  import type PropertyValueEditor from "@/lib/components/properties/PropertyValueEditor.svelte";
  import type { CanvasShape, Rect } from "@/lib/models/canvas/canvas";
  import type { CanvasObjectId } from "@/lib/models/ids";

  type DisplayProps = ComponentProps<typeof PropertyValueDisplay>;
  type EditorProps = ComponentProps<typeof PropertyValueEditor>;

  export interface CanvasValueContext {
    documents: DisplayProps["documents"];
    users?: DisplayProps["users"];
    referenceValues?: DisplayProps["referenceValues"];
    referenceAccess?: DisplayProps["referenceAccess"];
    linkOptions?: EditorProps["documents"];
    loadReferenceTarget?: EditorProps["loadReferenceTarget"];
  }

  export interface CanvasEditingState {
    id: CanvasObjectId;
    value: string;
  }

  export interface DrawingPreview extends Rect {
    shape: CanvasShape;
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import type { AwarenessCanvasSelection } from "@/lib/collab/awareness";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    arrowDashArray,
    arrowHeadSvgPath,
    arrowPathMaxDeviation,
    arrowPolylineSvgPath,
    arrowRenderStrokeWidth,
    type ArrowRoute,
    arrowSvgBox,
    CANVAS_DEFAULTS,
    CANVAS_HANDLES,
    CANVAS_LOD_BIT,
    type CanvasLink,
    type CanvasLodCache,
    type CanvasObject,
    type CanvasStyle,
    type CanvasValues,
    canvasBlockTitle,
    canvasFontMetrics,
    canvasPaint,
    canvasPlainText,
    diamondClipPaths,
    diamondCorners,
    type PathSegment,
    pathSegments,
    type Point,
    readCanvasLodBit,
    resolveArrowBendCollapsed,
    resolveArrowDashHidden,
    resolveArrowHeadHidden,
    resolveBlockSkeleton,
    resolveShapeTextHidden,
    writeCanvasLodBit,
  } from "@/lib/models/canvas/canvas";
  import {
    CANVAS_BLOCK_LABELS,
    type CanvasBlockValue,
    type CanvasEmbedContext,
  } from "@/lib/models/canvas/canvasBlock";
  import { BLOCK_ICONS } from "./CanvasInsertMenu.svelte";
  import { blockContentBox, isLocked } from "./canvasGestures";

  interface Props {
    sectionId: string;
    shown: CanvasObject[];
    routes: ReadonlyMap<string, ArrowRoute>;
    inViewportIds: ReadonlySet<string> | null;
    selectionSet: ReadonlySet<string>;
    selections: AwarenessCanvasSelection[];
    draggingSelfIds: ReadonlySet<string>;
    draggingRemoteIds: ReadonlySet<string>;
    lodCache?: CanvasLodCache;
    detailObjectIds?: ReadonlySet<string>;
    zoomPinnedBlockIds?: ReadonlySet<string>;
    zoomActive?: boolean;
    richBlockViewportIds?: ReadonlySet<string> | null;
    focusedBlockId?: CanvasObjectId | null;
    pendingBlockId?: CanvasObjectId | null;
    moveOffset?: { dx: number; dy: number } | null;
    movingShapeIds?: ReadonlySet<string>;
    rigidArrowIds?: ReadonlySet<string>;
    boundaryArrowIds?: ReadonlySet<string>;
    boundaryRoutes?: ReadonlyMap<string, ArrowRoute> | null;
    translateSelectionBox?: boolean;
    hiddenArrowId: CanvasObjectId | null;
    canWrite: boolean;
    inView: boolean;
    viewportZoom: number;
    barHeight: number;
    editing: CanvasEditingState | null;
    values: CanvasValueContext;
    linkLabel: (link: CanvasLink) => string;
    blockContent?: Snippet<[CanvasEmbedContext]>;
    ghosts: Array<{ key: number } & Partial<CanvasValues>>;
    drawing: DrawingPreview | null;
    style: CanvasStyle;
    selectionBounds: Rect | null;
    selectedGroup: boolean;
    selectedShapes: CanvasObject[];
    onEditInput: (value: string) => void;
    onEditorKeydown: (event: KeyboardEvent) => void;
    onTitleKeydown: (event: KeyboardEvent) => void;
    onCommitEditing: () => void;
    onCollapseExpanded: () => void;
  }

  let {
    sectionId,
    shown,
    routes,
    inViewportIds,
    selectionSet,
    selections,
    draggingSelfIds,
    draggingRemoteIds,
    lodCache,
    detailObjectIds,
    zoomPinnedBlockIds,
    zoomActive = false,
    richBlockViewportIds = null,
    focusedBlockId = null,
    pendingBlockId = null,
    moveOffset = null,
    movingShapeIds,
    rigidArrowIds,
    boundaryArrowIds,
    boundaryRoutes = null,
    translateSelectionBox = false,
    hiddenArrowId,
    canWrite,
    inView,
    viewportZoom,
    barHeight,
    editing,
    values,
    linkLabel,
    blockContent,
    ghosts,
    drawing,
    style,
    selectionBounds,
    selectedGroup,
    selectedShapes,
    onEditInput,
    onEditorKeydown,
    onTitleKeydown,
    onCommitEditing,
    onCollapseExpanded,
  }: Props = $props();

  const canvasInverse = $derived(1 / viewportZoom);
  const dragTransform = $derived(
    moveOffset
      ? `translate3d(${moveOffset.dx}px, ${moveOffset.dy}px, 0px)`
      : undefined,
  );
  const documentTitles = $derived.by(() => {
    const map = new Map<string, string>();
    for (const document of values.documents) {
      map.set(document.id, document.title);
    }
    return map;
  });
  const userNames = $derived.by(() => {
    const map = new Map<string, string>();
    if (!values.users) return map;
    for (const user of values.users) {
      map.set(user.id, user.username);
    }
    return map;
  });
  const ALIGN = { left: "flex-start", center: "center", right: "flex-end" };
  const VALIGN = { top: "flex-start", middle: "center", bottom: "flex-end" };
  const remoteFrames = $derived.by(() => {
    if (selections.length === 0) return [];
    const rings = new Map<string, number>();
    const frames: Array<
      Rect & {
        key: string;
        objectId: string;
        color: string;
        ring: number;
        name: string | null;
      }
    > = [];
    for (const person of selections) {
      const chosen = new Set<string>(person.ids);
      let named = false;
      for (const object of shown) {
        if (!chosen.has(object.id)) continue;
        const box =
          object.shape === "arrow"
            ? ((boundaryRoutes?.get(object.id) ?? routes.get(object.id))
                ?.bounds ?? null)
            : object;
        if (!box) continue;
        const ring = rings.get(object.id) ?? 0;
        rings.set(object.id, ring + 1);
        frames.push({
          key: `${person.clientId}:${object.id}`,
          objectId: object.id,
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          color: person.color,
          ring,
          name: named ? null : person.name,
        });
        named = true;
      }
    }
    return frames;
  });

  function focusEditor(node: HTMLTextAreaElement): void {
    node.focus({ preventScroll: true });
    node.select();
  }

  function embedContext(
    object: CanvasObject,
    block: CanvasBlockValue,
    selected: boolean,
  ): CanvasEmbedContext {
    const link = object.links.text;
    return {
      sectionId,
      objectId: object.id,
      block,
      text: object.text,
      ...(object.textValue !== undefined
        ? { textValue: object.textValue }
        : {}),
      ...(link ? { linkedProperty: link.property } : {}),
      canWrite: canWrite && !inView && !isLocked(object, "shape"),
      inView,
      ...blockContentBox(object, barHeight),
      zoom: viewportZoom * object.scale,
      selected,
      inViewport: inViewportIds === null ? true : inViewportIds.has(object.id),
    };
  }

  function arrowHeadHidden(
    id: string,
    spanWorld: number,
    strokeWidth: number,
    preserveDetail: boolean,
  ): boolean {
    const prev = readCanvasLodBit(
      lodCache,
      id,
      CANVAS_LOD_BIT.arrowHeadHidden,
    );
    const next = resolveArrowHeadHidden(
      prev,
      spanWorld,
      strokeWidth,
      viewportZoom,
      preserveDetail,
    );
    if (!preserveDetail) {
      writeCanvasLodBit(lodCache, id, CANVAS_LOD_BIT.arrowHeadHidden, next);
    }
    return next;
  }

  function arrowDashHidden(
    id: string,
    strokeStyle: CanvasValues["stroke_style"],
    spanWorld: number,
    strokeWidth: number,
    preserveDetail: boolean,
  ): boolean {
    const prev = readCanvasLodBit(
      lodCache,
      id,
      CANVAS_LOD_BIT.arrowDashHidden,
    );
    const next = resolveArrowDashHidden(
      prev,
      strokeStyle,
      spanWorld,
      strokeWidth,
      viewportZoom,
      preserveDetail,
    );
    if (!preserveDetail) {
      writeCanvasLodBit(lodCache, id, CANVAS_LOD_BIT.arrowDashHidden, next);
    }
    return next;
  }

  function arrowBendCollapsed(
    object: CanvasObject,
    path: readonly Point[],
    preserveDetail: boolean,
  ): boolean {
    if (
      object.arrow_style !== "elbow" ||
      path.length <= 2 ||
      object.points.length > 0
    ) {
      if (object.arrow_style !== "elbow" || object.points.length > 0) {
        writeCanvasLodBit(
          lodCache,
          object.id,
          CANVAS_LOD_BIT.arrowBendCollapsed,
          false,
        );
      }
      return false;
    }
    const prev = readCanvasLodBit(
      lodCache,
      object.id,
      CANVAS_LOD_BIT.arrowBendCollapsed,
    );
    const next = resolveArrowBendCollapsed(
      prev,
      arrowPathMaxDeviation(path),
      false,
      viewportZoom,
      preserveDetail,
    );
    if (!preserveDetail) {
      writeCanvasLodBit(
        lodCache,
        object.id,
        CANVAS_LOD_BIT.arrowBendCollapsed,
        next,
      );
    }
    return next;
  }

  function blockUsesSkeleton(
    object: CanvasObject,
    block: CanvasBlockValue,
  ): boolean {
    const preserveDetail =
      editing?.id === object.id ||
      focusedBlockId === object.id ||
      pendingBlockId === object.id ||
      (zoomPinnedBlockIds?.has(object.id) ?? false);
    if (preserveDetail) return false;
    if (
      block.type !== "image" &&
      richBlockViewportIds !== null &&
      !richBlockViewportIds.has(object.id)
    ) {
      writeCanvasLodBit(
        lodCache,
        object.id,
        CANVAS_LOD_BIT.blockOffscreenSkeleton,
        true,
      );
      return true;
    }
    const prevSize = readCanvasLodBit(
      lodCache,
      object.id,
      CANVAS_LOD_BIT.blockSkeleton,
    );
    const prevOffscreen = readCanvasLodBit(
      lodCache,
      object.id,
      CANVAS_LOD_BIT.blockOffscreenSkeleton,
    );
    if ((prevSize || prevOffscreen) && zoomActive && block.type !== "image") {
      return true;
    }
    writeCanvasLodBit(
      lodCache,
      object.id,
      CANVAS_LOD_BIT.blockOffscreenSkeleton,
      false,
    );
    const next = resolveBlockSkeleton(
      prevSize,
      block.type,
      object.width,
      object.height,
      viewportZoom,
      false,
    );
    writeCanvasLodBit(lodCache, object.id, CANVAS_LOD_BIT.blockSkeleton, next);
    return next;
  }

  function shapeTextHidden(
    object: CanvasObject,
    fontPx: number,
  ): boolean {
    if (editing?.id === object.id) return false;
    const preserveDetail = detailObjectIds?.has(object.id) ?? false;
    const prev = readCanvasLodBit(
      lodCache,
      object.id,
      CANVAS_LOD_BIT.textHidden,
    );
    const next = resolveShapeTextHidden(
      prev,
      fontPx,
      object.width,
      object.height,
      viewportZoom,
      object.shape !== "text",
      preserveDetail,
    );
    if (!preserveDetail) {
      writeCanvasLodBit(lodCache, object.id, CANVAS_LOD_BIT.textHidden, next);
    }
    return next;
  }

  function blockTitle(object: CanvasObject, block: CanvasBlockValue): string {
    return canvasBlockTitle(object, block, linkLabel);
  }

  function linkedBadgeLabel(object: CanvasObject): string {
    const link = object.links.text;
    if (!link) return "";
    const target = linkLabel(link);
    const writable = canWrite && !inView && !isLocked(object, "text");
    return writable
      ? `Linked to ${target} — edits update the page. Open page`
      : `Linked to ${target} (read-only). Open page`;
  }

  function typedValueText(value: unknown): string {
    const entry = value as { type?: unknown; value?: unknown } | null;
    const inner = (entry?.value ?? null) as {
      $ref?: unknown;
      $user?: unknown;
    } | null;
    if (entry?.type === "reference" && typeof inner?.$ref === "string") {
      return documentTitles.get(inner.$ref) ?? "";
    }
    if (entry?.type === "user" && typeof inner?.$user === "string") {
      return `@${userNames.get(inner.$user) ?? inner.$user}`;
    }
    return canvasPlainText(value);
  }

  function shapeLabel(
    object: Pick<CanvasObject, "shape" | "text" | "textValue">,
  ): string {
    if (object.shape === "arrow") return "Arrow";
    const text =
      object.textValue !== undefined
        ? typedValueText(object.textValue)
        : object.text;
    return text.trim() === "" ? object.shape : text;
  }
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

{#snippet shapeArt(shapeValues: CanvasValues)}
  {@const box = {
    x: 0,
    y: 0,
    width: shapeValues.width,
    height: shapeValues.height,
  }}
  {@const ink = canvasPaint(shapeValues.stroke, "stroke")}
  {@const fill = canvasPaint(shapeValues.fill, "fill")}
  {#if shapeValues.shape === "diamond" && shapeValues.stroke_style === "solid"}
    {@const clipPaths = diamondClipPaths(
      shapeValues.width,
      shapeValues.height,
      shapeValues.stroke_width,
    )}
    {#if clipPaths.fill}
      <span
        class="canvas-shape sharp"
        style:background={fill}
        style:clip-path={clipPaths.fill}
      ></span>
    {/if}
    <span
      class="canvas-shape sharp"
      style:background={ink}
      style:clip-path={clipPaths.stroke}
    ></span>
  {:else if shapeValues.shape === "diamond"}
        {@const corners = diamondCorners(box, shapeValues.stroke_width / 2)}
    <span
      class="canvas-shape sharp"
      style:background={fill}
      style:clip-path="polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)"
    ></span>
        {#if shapeValues.stroke_style !== "none"}
      {@render strokes(
        pathSegments([...corners, corners[0] as Point]),
        ink,
        shapeValues.stroke_width,
        shapeValues.stroke_style,
      )}
    {/if}
  {:else if shapeValues.shape === "rectangle" || shapeValues.shape === "ellipse" || shapeValues.shape === "block"}
    <span
      class="canvas-shape"
      class:ellipse={shapeValues.shape === "ellipse"}
      class:sharp={shapeValues.corner === "sharp"}
      style:background={fill}
      style:border={shapeValues.stroke_style === "none"
        ? "none"
        : `${shapeValues.stroke_width}px ${shapeValues.stroke_style} ${ink}`}
    ></span>
  {/if}
{/snippet}

{#each shown as object (object.id)}
  {@const dragSelf = draggingSelfIds.has(object.id)}
  {@const dragRemote = !dragSelf && draggingRemoteIds.has(object.id)}
  {@const dragState = dragSelf ? "self" : dragRemote ? "remote" : undefined}
  {#if object.shape === "arrow"}
    {@const isSelected = selectionSet.has(object.id)}
    {@const isRigidMove = rigidArrowIds?.has(object.id) ?? false}
    {@const isBoundaryMove = boundaryArrowIds?.has(object.id) ?? false}
    {@const route = isBoundaryMove
      ? (boundaryRoutes?.get(object.id) ?? routes.get(object.id))
      : routes.get(object.id)}
    {@const path = route?.path}
    {#if route && path && hiddenArrowId !== object.id}
      {@const preserveArrowDetail = detailObjectIds?.has(object.id) ?? false}
      {@const spanWorld = route.bounds
        ? Math.max(route.bounds.width, route.bounds.height)
        : 0}
      {@const strokeWidth = arrowRenderStrokeWidth(
        object.stroke_width,
        viewportZoom,
      )}
      {@const strokeColor = canvasPaint(object.stroke, "stroke")}
      {@const hideHead = arrowHeadHidden(
        object.id,
        spanWorld,
        strokeWidth,
        preserveArrowDetail,
      )}
      {@const hideDash = arrowDashHidden(
        object.id,
        object.stroke_style,
        spanWorld,
        strokeWidth,
        preserveArrowDetail,
      )}
      {@const collapseBend = arrowBendCollapsed(
        object,
        path,
        preserveArrowDetail,
      )}
      {@const renderPath = collapseBend
        ? [path[0] as Point, path[path.length - 1] as Point]
        : path}
      {@const shaftPath = collapseBend
        ? arrowPolylineSvgPath(renderPath)
        : (route.svgPath ?? arrowPolylineSvgPath(path))}
      {@const headPath = hideHead ? "" : arrowHeadSvgPath(renderPath, strokeWidth)}
      {@const dashArray = hideDash
        ? undefined
        : arrowDashArray(object.stroke_style, strokeWidth)}
      {@const svgBox = arrowSvgBox(route.bounds, strokeWidth)}
      <div
        class="canvas-object canvas-arrow"
        class:selected={isSelected}
        class:dragging-self={dragSelf}
        class:dragging-remote={dragRemote}
        data-canvas-object={object.id}
        data-canvas-dragging={dragState}
        data-shape="arrow"
        data-arrow-style={object.arrow_style}
        role="img"
        aria-label="Arrow"
        style:--canvas-inverse={isSelected ? canvasInverse : undefined}
        style:transform={isRigidMove ? dragTransform : undefined}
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
              stroke-dasharray={dashArray}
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
  {:else if object.shape === "block" && object.block}
    {@const block = object.block}
    {@const isSelected = selectionSet.has(object.id)}
    {@const blockSkeleton = blockUsesSkeleton(object, block)}
    {@const kind = CANVAS_BLOCK_LABELS[block.type]}
    {@const title = blockTitle(object, block)}
    <div
      class="canvas-object canvas-block-object"
      class:selected={isSelected}
      class:dragging-self={dragSelf}
      class:dragging-remote={dragRemote}
      class:sharp={object.corner === "sharp"}
      class:tinted={object.fill !== "transparent"}
      class:inked={object.stroke !== "ink" && object.stroke_style !== "none"}
      data-canvas-object={object.id}
      data-canvas-dragging={dragState}
      data-shape="block"
      data-block={block.type}
      role="group"
      aria-label={title === kind ? kind : `${kind}: ${title}`}
      style:left={`${object.x}px`}
      style:top={`${object.y}px`}
      style:width={`${object.width}px`}
      style:height={`${object.height}px`}
      style:transform={movingShapeIds?.has(object.id) ? dragTransform : undefined}
      style:--block-stroke={canvasPaint(object.stroke, "stroke")}
      style:--block-border-width={`${object.stroke_width}px`}
      style:--block-border-style={object.stroke_style === "none"
        ? "solid"
        : object.stroke_style}
      style:--block-fill={object.fill === "transparent"
        ? undefined
        : canvasPaint(object.fill, "fill")}
      style:--block-bar={`${barHeight}px`}
      style:--block-scale={object.scale}
    >
      <div
        class="canvas-block-frame"
        style:width={`${object.width / object.scale}px`}
        style:height={`${object.height / object.scale}px`}
        style:transform={`scale(${object.scale})`}
      >
        <div class="canvas-block-bar" data-canvas-block-bar={object.id}>
          <span class="canvas-block-grip" aria-hidden="true">
            <Icon name="grip" size={12} />
          </span>
          <span class="canvas-block-icon" aria-hidden="true">
            <Icon name={BLOCK_ICONS[block.type]} size={14} />
          </span>
          {#if editing?.id === object.id}
            <textarea
              class="canvas-text-editor canvas-block-title-editor"
              aria-label="Object title"
              rows="1"
              value={editing?.value ?? ""}
              oninput={(event) => onEditInput(event.currentTarget.value)}
              use:focusEditor
              onkeydown={onTitleKeydown}
              onblur={() => onCommitEditing()}></textarea>
          {:else}
            <span class="canvas-block-title">{title}</span>
          {/if}
          {#if object.links.text}
            {@const badge = linkedBadgeLabel(object)}
            <a
              class="canvas-block-linked"
              href={`#/p/${encodeURIComponent(object.links.text.$ref)}`}
              aria-label={badge}
              title={badge}
              onpointerdown={(event) => {
                if (event.button === 0) event.stopPropagation();
              }}
              onclick={(event) => {
                event.stopPropagation();
                onCollapseExpanded();
              }}
            >
              <Icon name="link" size={10} />
            </a>
          {/if}
        </div>
        <div
          class="canvas-block-content"
          data-canvas-block-content={object.id}
          data-canvas-block-skeleton={blockSkeleton ? block.type : undefined}
        >
          {#if blockSkeleton}
            <div class="canvas-block-skeleton" aria-hidden="true">
              <span class="canvas-block-skeleton-line wide"></span>
              <span class="canvas-block-skeleton-line medium"></span>
              <span class="canvas-block-skeleton-line short"></span>
            </div>
          {:else}
            {@render blockContent?.(embedContext(object, block, isSelected))}
          {/if}
        </div>
      </div>
    </div>
  {:else}
    {@const font = canvasFontMetrics(object.font_size)}
    {@const hideText = shapeTextHidden(object, font.px)}
    <div
      class="canvas-object"
      class:selected={selectionSet.has(object.id)}
      class:dragging-self={dragSelf}
      class:dragging-remote={dragRemote}
      class:text-shape={object.shape === "text"}
      data-canvas-object={object.id}
      data-canvas-dragging={dragState}
      data-shape={object.shape}
      data-font-size={object.font_size}
      role="img"
      aria-label={shapeLabel(object)}
      style:left={`${object.x}px`}
      style:top={`${object.y}px`}
      style:width={`${object.width}px`}
      style:height={`${object.height}px`}
      style:transform={movingShapeIds?.has(object.id) ? dragTransform : undefined}
      style:color={canvasPaint(object.text_color, "stroke")}
      style:--canvas-text-size={`${font.px}px`}
      style:--canvas-text-leading={`${font.lineHeight}px`}
      style:justify-content={ALIGN[object.text_align]}
      style:align-items={VALIGN[object.text_valign]}
      style:text-align={object.text_align}
    >
      {@render shapeArt(object)}
      {#if editing?.id === object.id}
        <div
          class="canvas-text-editor-wrap"
          data-replicated-value={editing.value}
        >
          <textarea
            class="canvas-text-editor"
            aria-label="Object text"
            rows="1"
            value={editing.value}
            oninput={(event) => onEditInput(event.currentTarget.value)}
            use:focusEditor
            onkeydown={onEditorKeydown}
            onblur={() => onCommitEditing()}></textarea>
        </div>
      {:else if !hideText && object.textValue !== undefined}
        <div class="canvas-object-value" data-canvas-value>
          <PropertyValueDisplay
            value={object.textValue}
            documents={values.documents}
            users={values.users}
            referenceValues={values.referenceValues}
            referenceAccess={values.referenceAccess}
            booleanLabel={object.links.text?.property}
            compactLinks
            onOpenDocument={() => undefined}
          />
        </div>
      {:else if !hideText && object.text !== ""}
        <div class="canvas-object-text">{object.text}</div>
      {/if}
      {#if object.links.text}
        {@const badge = linkedBadgeLabel(object)}
        <a
          class="canvas-object-linked"
          href={`#/p/${encodeURIComponent(object.links.text.$ref)}`}
          aria-label={badge}
          title={badge}
          style:--canvas-inverse={canvasInverse}
          onpointerdown={(event) => {
            if (event.button === 0) event.stopPropagation();
          }}
          onclick={(event) => {
            event.stopPropagation();
            onCollapseExpanded();
          }}
        >
          <Icon name="link" size={10} />
        </a>
      {/if}
    </div>
  {/if}
{/each}

{#each ghosts as ghost (ghost.key)}
  {@const ghostValues = { ...CANVAS_DEFAULTS, ...ghost }}
  <div
    class="canvas-object pending"
    class:text-shape={ghostValues.shape === "text"}
    style:left={`${ghostValues.x}px`}
    style:top={`${ghostValues.y}px`}
    style:width={`${ghostValues.width}px`}
    style:height={`${ghostValues.height}px`}
  >
    {@render shapeArt(ghostValues)}
  </div>
{/each}

{#if drawing && drawing.shape !== "text"}
  <div
    class="canvas-object pending"
    style:left={`${drawing.x}px`}
    style:top={`${drawing.y}px`}
    style:width={`${Math.max(1, drawing.width)}px`}
    style:height={`${Math.max(1, drawing.height)}px`}
  >
    {@render shapeArt({
      ...CANVAS_DEFAULTS,
      ...style,
      shape: drawing.shape,
      width: Math.max(1, drawing.width),
      height: Math.max(1, drawing.height),
    })}
  </div>
{/if}

{#each remoteFrames as frame (frame.key)}
  <div
    class="canvas-remote-selection"
    data-canvas-remote-selection={frame.key}
    style:--canvas-inverse={canvasInverse}
    style:left={`${frame.x}px`}
    style:top={`${frame.y}px`}
    style:width={`${frame.width}px`}
    style:height={`${frame.height}px`}
    style:transform={movingShapeIds?.has(frame.objectId) ||
    rigidArrowIds?.has(frame.objectId)
      ? dragTransform
      : undefined}
    style:--person={frame.color}
    style:--ring={frame.ring}
  >
    {#if frame.name}
      <span class="canvas-remote-name" style:background={frame.color}>
        {frame.name}
      </span>
    {/if}
  </div>
{/each}

{#if selectionBounds && !editing}
  <div
    class="canvas-selection"
    class:grouped={selectedGroup}
    data-canvas-group={selectedGroup ? "" : undefined}
    style:--canvas-inverse={canvasInverse}
    style:left={`${selectionBounds.x}px`}
    style:top={`${selectionBounds.y}px`}
    style:width={`${selectionBounds.width}px`}
    style:height={`${selectionBounds.height}px`}
    style:transform={translateSelectionBox ? dragTransform : undefined}
  >
    {#if selectedGroup}
      <span class="canvas-group-badge" aria-hidden="true">Group</span>
      {#each selectedShapes as member (member.id)}
        <span
          class="canvas-group-member"
          aria-hidden="true"
          style:left={`${member.x - selectionBounds.x}px`}
          style:top={`${member.y - selectionBounds.y}px`}
          style:width={`${member.width}px`}
          style:height={`${member.height}px`}
          style:transform={!translateSelectionBox &&
          movingShapeIds?.has(member.id)
            ? dragTransform
            : undefined}
        ></span>
      {/each}
    {/if}
    {#if canWrite}
      {#each CANVAS_HANDLES as handle (handle)}
        <span
          class="canvas-handle"
          data-canvas-handle={handle}
          aria-hidden="true"
        ></span>
      {/each}
    {/if}
  </div>
{/if}
