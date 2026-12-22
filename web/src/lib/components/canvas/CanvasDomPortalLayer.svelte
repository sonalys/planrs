<script lang="ts" module>
  import type { ComponentProps } from "svelte";
  import PropertyValueDisplay from "@/lib/components/properties/PropertyValueDisplay.svelte";
  import type PropertyValueEditor from "@/lib/components/properties/PropertyValueEditor.svelte";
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
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    type CanvasLink,
    type CanvasObject,
    canvasBlockTitle,
    canvasFontMetrics,
    canvasPaint,
    canvasPlainText,
    resolveShapeTextHidden,
  } from "@/lib/models/canvas/canvas";
  import {
    CANVAS_BLOCK_LABELS,
    type CanvasBlockValue,
    type CanvasEmbedContext,
    type CanvasImageDownload,
    isFramelessCanvasBlock,
  } from "@/lib/models/canvas/canvasBlock";
  import { BLOCK_ICONS } from "./CanvasInsertMenu.svelte";
  import { blockContentBox, isLocked } from "./canvasGestures";

  interface Props {
    sectionId: string;
    liveBlocks: readonly CanvasObject[];
    portalShapes: readonly CanvasObject[];
    editingObject: CanvasObject | null;
    inViewportIds: ReadonlySet<string> | null;
    selectionSet: ReadonlySet<string>;
    draggingSelfIds: ReadonlySet<string>;
    draggingRemoteIds: ReadonlySet<string>;
    detailObjectIds: ReadonlySet<string>;
    moveOffset: { dx: number; dy: number } | null;
    movingShapeIds?: ReadonlySet<string>;
    canWrite: boolean;
    inView: boolean;
    viewportZoom: number;
    barHeight: number;
    editing: CanvasEditingState | null;
    values: CanvasValueContext;
    linkLabel: (link: CanvasLink) => string;
    blockContent?: Snippet<[CanvasEmbedContext]>;
    blockBarActions?: Snippet<[CanvasEmbedContext]>;
    onEditInput: (value: string) => void;
    onEditorKeydown: (event: KeyboardEvent) => void;
    onTitleKeydown: (event: KeyboardEvent) => void;
    onCommitEditing: () => void;
    onCollapseExpanded: () => void;
    onImageNaturalSize?: (
      id: CanvasObjectId,
      width: number,
      height: number,
    ) => void;
    onImageDownload?: (
      id: CanvasObjectId,
      download: CanvasImageDownload | null,
    ) => void;
  }

  let {
    sectionId,
    liveBlocks,
    portalShapes,
    editingObject,
    inViewportIds,
    selectionSet,
    draggingSelfIds,
    draggingRemoteIds,
    detailObjectIds,
    moveOffset,
    movingShapeIds,
    canWrite,
    inView,
    viewportZoom,
    barHeight,
    editing,
    values,
    linkLabel,
    blockContent,
    blockBarActions,
    onEditInput,
    onEditorKeydown,
    onTitleKeydown,
    onCommitEditing,
    onCollapseExpanded,
    onImageNaturalSize,
    onImageDownload,
  }: Props = $props();

  const canvasInverse = $derived(1 / viewportZoom);
  const dragTransform = $derived(
    moveOffset
      ? `translate3d(${moveOffset.dx}px, ${moveOffset.dy}px, 0px)`
      : undefined,
  );
  const ALIGN = { left: "flex-start", center: "center", right: "flex-end" };
  const VALIGN = { top: "flex-start", middle: "center", bottom: "flex-end" };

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
      ...(block.type === "image" && onImageNaturalSize
        ? {
            onImageNaturalSize: (width: number, height: number) =>
              onImageNaturalSize(object.id, width, height),
          }
        : {}),
      ...(block.type === "image" && onImageDownload
        ? {
            onImageDownload: (download: CanvasImageDownload | null) =>
              onImageDownload(object.id, download),
          }
        : {}),
    };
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

  function shapeTextHidden(object: CanvasObject, fontPx: number): boolean {
    if (editing?.id === object.id) return false;
    return resolveShapeTextHidden(
      fontPx,
      object.width,
      object.height,
      viewportZoom,
      object.shape !== "text",
      detailObjectIds.has(object.id),
    );
  }
</script>

{#each liveBlocks as object (object.id)}
  {#if object.block}
    {@const block = object.block}
    {@const frameless = isFramelessCanvasBlock(block)}
    {@const isSelected = selectionSet.has(object.id)}
    {@const dragSelf = draggingSelfIds.has(object.id)}
    {@const dragRemote = !dragSelf && draggingRemoteIds.has(object.id)}
    {@const dragState = dragSelf ? "self" : dragRemote ? "remote" : undefined}
    {@const kind = CANVAS_BLOCK_LABELS[block.type]}
    {@const title = blockTitle(object, block)}
    <div
      class="canvas-object canvas-block-object"
      class:frameless
      class:selected={isSelected}
      class:dragging-self={dragSelf}
      class:dragging-remote={dragRemote}
      class:sharp={object.corner === "sharp"}
      class:tinted={!frameless && object.fill !== "transparent"}
      class:inked={frameless
        ? object.stroke_style !== "none"
        : object.stroke !== "ink" && object.stroke_style !== "none"}
      data-canvas-object={object.id}
      data-canvas-dragging={dragState}
      data-visual-scale={object.visualScale !== undefined ? object.visualScale : undefined}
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
      style:--block-fill={frameless || object.fill === "transparent"
        ? undefined
        : canvasPaint(object.fill, "fill")}
      style:--block-bar={frameless ? undefined : `${barHeight}px`}
      style:--block-scale={object.scale}
    >
      <div
        class="canvas-block-frame"
        style:width={`${object.width / object.scale}px`}
        style:height={`${object.height / object.scale}px`}
        style:transform={`scale(${object.scale})`}
      >
        {#if !frameless}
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
            {@render blockBarActions?.(embedContext(object, block, isSelected))}
          </div>
        {/if}
        <div
          class="canvas-block-content"
          data-canvas-block-content={object.id}
        >
          {@render blockContent?.(embedContext(object, block, isSelected))}
        </div>
      </div>
    </div>
  {/if}
{/each}

{#each portalShapes as object (object.id)}
  {@const font = canvasFontMetrics(object.font_size)}
  {@const vs = object.visualScale ?? 1}
  {@const hideText = shapeTextHidden(object, font.px * vs)}
  {@const showValue =
    editing?.id !== object.id && !hideText && object.textValue !== undefined}
  {@const showLink = Boolean(object.links.text)}
  {#if showValue || showLink}
    {@const dragSelf = draggingSelfIds.has(object.id)}
    {@const dragRemote = !dragSelf && draggingRemoteIds.has(object.id)}
    <div
      class="canvas-object canvas-portal-shape"
      class:text-shape={object.shape === "text"}
      class:dragging-self={dragSelf}
      class:dragging-remote={dragRemote}
      data-canvas-object={object.id}
      data-shape={object.shape}
      role="img"
      aria-label={shapeLabel(object)}
      style:left={`${object.x}px`}
      style:top={`${object.y}px`}
      style:width={`${object.width}px`}
      style:height={`${object.height}px`}
      style:transform={movingShapeIds?.has(object.id) ? dragTransform : undefined}
      style:color={canvasPaint(object.text_color, "stroke")}
      style:--canvas-text-size={`${Math.max(4, Math.min(240, font.px * vs))}px`}
      style:--canvas-text-leading={`${Math.max(5, Math.min(300, font.lineHeight * vs))}px`}
      style:justify-content={ALIGN[object.text_align]}
      style:align-items={VALIGN[object.text_valign]}
      style:text-align={object.text_align}
    >
      {#if showValue}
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
      {/if}
      {#if showLink && object.links.text}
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

{#if editing && editingObject && !(editingObject.shape === "block" && editingObject.block)}
  {@const font = canvasFontMetrics(editingObject.font_size)}
  {@const vs = editingObject.visualScale ?? 1}
  <div
    class="canvas-object canvas-portal-editor"
    class:text-shape={editingObject.shape === "text"}
    data-shape={editingObject.shape}
    data-font-size={editingObject.font_size}
    style:left={`${editingObject.x}px`}
    style:top={`${editingObject.y}px`}
    style:width={`${editingObject.width}px`}
    style:height={`${editingObject.height}px`}
    style:color={canvasPaint(editingObject.text_color, "stroke")}
    style:--canvas-text-size={`${Math.max(4, Math.min(240, font.px * vs))}px`}
    style:--canvas-text-leading={`${Math.max(5, Math.min(300, font.lineHeight * vs))}px`}
    style:justify-content={ALIGN[editingObject.text_align]}
    style:align-items={VALIGN[editingObject.text_valign]}
    style:text-align={editingObject.text_align}
  >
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
  </div>
{/if}
