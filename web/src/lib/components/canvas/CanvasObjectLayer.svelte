<script lang="ts" module>
  import type { ComponentProps } from 'svelte'
  import PropertyValueDisplay from '@/lib/components/properties/PropertyValueDisplay.svelte'
  import type PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'
  import type { CanvasShape, Rect } from '@/lib/models/canvas/canvas'
  import type { CanvasObjectId } from '@/lib/models/ids'

  type DisplayProps = ComponentProps<typeof PropertyValueDisplay>
  type EditorProps = ComponentProps<typeof PropertyValueEditor>

  export interface CanvasValueContext {
    documents: DisplayProps['documents']
    users?: DisplayProps['users']
    referenceValues?: DisplayProps['referenceValues']
    referenceAccess?: DisplayProps['referenceAccess']
    linkOptions?: EditorProps['documents']
    loadReferenceTarget?: EditorProps['loadReferenceTarget']
  }

  export interface CanvasEditingState {
    id: CanvasObjectId
    value: string
    titlePrefix?: string
  }

  export interface DrawingPreview extends Rect {
    shape: CanvasShape
  }
</script>

<script lang="ts">
  import type { Snippet } from 'svelte'
  import type { AwarenessCanvasSelection } from '@/lib/collab/awareness'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    arrowHead,
    type ArrowRoute,
    CANVAS_DEFAULTS,
    CANVAS_HANDLES,
    type CanvasLink,
    type CanvasObject,
    type CanvasStyle,
    type CanvasValues,
    canvasBlockTitle,
    canvasFontMetrics,
    canvasPaint,
    canvasPlainText,
    diamondClipPaths,
    diamondCorners,
    pathBounds,
    type PathSegment,
    pathSegments,
    type Point,
  } from '@/lib/models/canvas/canvas'
  import {
    CANVAS_BLOCK_LABELS,
    type CanvasBlockValue,
    type CanvasEmbedContext,
  } from '@/lib/models/canvas/canvasBlock'
  import { BLOCK_ICONS } from './CanvasInsertMenu.svelte'
  import { blockContentBox, isLocked } from './canvasGestures'

  interface Props {
    sectionId: string
    shown: CanvasObject[]
    paths: ReadonlyMap<string, readonly Point[]>
    routes: ReadonlyMap<string, ArrowRoute>
    selection: CanvasObjectId[]
    selections: AwarenessCanvasSelection[]
    hiddenArrowId: CanvasObjectId | null
    canWrite: boolean
    inView: boolean
    viewportZoom: number
    barHeight: number
    editing: CanvasEditingState | null
    values: CanvasValueContext
    linkLabel: (link: CanvasLink) => string
    blockContent?: Snippet<[CanvasEmbedContext]>
    ghosts: Array<{ key: number } & Partial<CanvasValues>>
    drawing: DrawingPreview | null
    style: CanvasStyle
    selectionBounds: Rect | null
    selectedGroup: boolean
    selectedShapes: CanvasObject[]
    onEditInput: (value: string) => void
    onEditorKeydown: (event: KeyboardEvent) => void
    onTitleKeydown: (event: KeyboardEvent) => void
    onCommitEditing: () => void
    onCollapseExpanded: () => void
  }

  let {
    sectionId,
    shown,
    paths,
    routes,
    selection,
    selections,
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
  }: Props = $props()

  function curveDashArray(
    strokeStyle: CanvasValues['stroke_style'],
    strokeWidth: number,
  ): string | undefined {
    if (strokeStyle === 'dashed') return `${strokeWidth * 3.5} ${strokeWidth * 2.5}`
    if (strokeStyle === 'dotted') return `0.5 ${strokeWidth * 2.4}`
    return undefined
  }

  const ALIGN = { left: 'flex-start', center: 'center', right: 'flex-end' }
  const VALIGN = { top: 'flex-start', middle: 'center', bottom: 'flex-end' }

  // FR-CANVAS-063: an outline in another person's colour around each object
  // they have selected, their name beside the first. When several people
  // select one object, each later outline is a ring outside the one before.
  const remoteFrames = $derived.by(() => {
    const rings = new Map<string, number>()
    const frames: Array<
      Rect & { key: string; color: string; ring: number; name: string | null }
    > = []
    for (const person of selections) {
      const chosen = new Set<string>(person.ids)
      let named = false
      for (const object of shown) {
        if (!chosen.has(object.id)) continue
        const box =
          object.shape === 'arrow'
            ? pathBounds(paths.get(object.id) ?? [])
            : object
        if (!box) continue
        const ring = rings.get(object.id) ?? 0
        rings.set(object.id, ring + 1)
        frames.push({
          key: `${person.clientId}:${object.id}`,
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          color: person.color,
          ring,
          name: named ? null : person.name,
        })
        named = true
      }
    }
    return frames
  })

  function focusEditor(node: HTMLTextAreaElement): void {
    node.focus({ preventScroll: true })
    node.select()
  }

  /** FR-CANVAS-175: what a block object's content is drawn with. */
  function embedContext(
    object: CanvasObject,
    block: CanvasBlockValue,
  ): CanvasEmbedContext {
    const link = object.links.text
    return {
      sectionId,
      objectId: object.id,
      block,
      text: object.text,
      ...(object.textValue !== undefined ? { textValue: object.textValue } : {}),
      ...(link ? { linkedProperty: link.property } : {}),
      // FR-CANVAS-188: nothing is changed through a view of the canvas.
      canWrite: canWrite && !inView && !isLocked(object, 'shape'),
      inView,
      ...blockContentBox(object, barHeight),
      // FR-CANVAS-200: the content is drawn enlarged by its scale too.
      zoom: viewportZoom * object.scale,
      selected: selection.includes(object.id),
    }
  }

  /** FR-CANVAS-175, FR-CANVAS-191: the title in a block object's top bar. */
  function blockTitle(object: CanvasObject, block: CanvasBlockValue): string {
    return canvasBlockTitle(object, block, linkLabel)
  }

  /**
   * FR-CANVAS-211, FR-CANVAS-212: accessible name and tooltip for a linked
   * object's badge naming the linked page, property, and sync direction.
   */
  function linkedBadgeLabel(object: CanvasObject): string {
    const link = object.links.text
    if (!link) return ''
    const target = linkLabel(link)
    const writable = canWrite && !inView && !isLocked(object, 'text')
    return writable
      ? `Linked to ${target} — edits update the page. Open page`
      : `Linked to ${target} (read-only). Open page`
  }

  /** A plain reading of a typed value, with names looked up. */
  function typedValueText(value: unknown): string {
    const entry = value as { type?: unknown; value?: unknown } | null
    const inner = (entry?.value ?? null) as {
      $ref?: unknown
      $user?: unknown
    } | null
    if (entry?.type === 'reference' && typeof inner?.$ref === 'string') {
      return (
        values.documents.find((document) => document.id === inner.$ref)
          ?.title ?? ''
      )
    }
    if (entry?.type === 'user' && typeof inner?.$user === 'string') {
      const name = values.users?.find((user) => user.id === inner.$user)
      return `@${name?.username ?? inner.$user}`
    }
    return canvasPlainText(value)
  }

  function shapeLabel(
    object: Pick<CanvasObject, 'shape' | 'text' | 'textValue'>,
  ): string {
    if (object.shape === 'arrow') return 'Arrow'
    const text =
      object.textValue !== undefined
        ? typedValueText(object.textValue)
        : object.text
    return text.trim() === '' ? object.shape : text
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
  {@const ink = canvasPaint(shapeValues.stroke, 'stroke')}
  {@const fill = canvasPaint(shapeValues.fill, 'fill')}
  {#if shapeValues.shape === 'diamond' && shapeValues.stroke_style === 'solid'}
    {@const clipPaths = diamondClipPaths(
      shapeValues.width,
      shapeValues.height,
      shapeValues.stroke_width,
    )}
    {#if clipPaths.fill}
      <span
        class="canvas-shape"
        style:background={fill}
        style:clip-path={clipPaths.fill}
      ></span>
    {/if}
    <span
      class="canvas-shape"
      style:background={ink}
      style:clip-path={clipPaths.stroke}
    ></span>
  {:else if shapeValues.shape === 'diamond'}
    <!-- A broken line cannot be cut out of a band, so each side is a line. -->
    {@const corners = diamondCorners(box, shapeValues.stroke_width / 2)}
    <span
      class="canvas-shape"
      style:background={fill}
      style:clip-path={diamondClipPaths(shapeValues.width, shapeValues.height, 0)
        .fill}
    ></span>
    <!-- FR-CANVAS-158: no border draws the background alone. -->
    {#if shapeValues.stroke_style !== 'none'}
      {@render strokes(
        pathSegments([...corners, corners[0] as Point]),
        ink,
        shapeValues.stroke_width,
        shapeValues.stroke_style,
      )}
    {/if}
  {:else if shapeValues.shape === 'rectangle' || shapeValues.shape === 'ellipse' || shapeValues.shape === 'block'}
    <!-- FR-CANVAS-175: a block object whose value cannot be read is drawn as
         a rectangle, so it can still be seen, moved, and removed. -->
    <span
      class="canvas-shape"
      class:ellipse={shapeValues.shape === 'ellipse'}
      class:sharp={shapeValues.corner === 'sharp'}
      style:background={fill}
      style:border={shapeValues.stroke_style === 'none'
        ? 'none'
        : `${shapeValues.stroke_width}px ${shapeValues.stroke_style} ${ink}`}
    ></span>
  {/if}
{/snippet}

{#each shown as object (object.id)}
  {#if object.shape === 'arrow'}
    {@const route = routes.get(object.id)}
    {@const path = route?.path}
    {#if route && path && hiddenArrowId !== object.id}
      <div
        class="canvas-object canvas-arrow"
        class:selected={selection.includes(object.id)}
        data-canvas-object={object.id}
        data-shape="arrow"
        data-arrow-style={object.arrow_style}
        role="img"
        aria-label="Arrow"
      >
        {#if route.svgPath}
          <svg
            class="canvas-arrow-curve"
            width="1"
            height="1"
            aria-hidden="true"
          >
            <path
              class="canvas-curve-path"
              d={route.svgPath}
              fill="none"
              stroke={canvasPaint(object.stroke, 'stroke')}
              stroke-width={object.stroke_width}
              stroke-dasharray={curveDashArray(
                object.stroke_style,
                object.stroke_width,
              )}
              stroke-linecap="round"
            />
          </svg>
        {:else}
          {@render strokes(
            pathSegments(path),
            canvasPaint(object.stroke, 'stroke'),
            object.stroke_width,
            object.stroke_style,
          )}
        {/if}
        {@render strokes(
          arrowHead(path, object.stroke_width),
          canvasPaint(object.stroke, 'stroke'),
          object.stroke_width,
          'solid',
        )}
      </div>
    {/if}
  {:else if object.shape === 'block' && object.block}
    <!-- FR-CANVAS-175: a frame with a top bar and the content below
         it, edge to edge. The bar is pressed and dragged as any
         object is; the content is the block's own (FR-CANVAS-176). -->
    {@const block = object.block}
    {@const kind = CANVAS_BLOCK_LABELS[block.type]}
    {@const title = blockTitle(object, block)}
    <div
      class="canvas-object canvas-block-object"
      class:selected={selection.includes(object.id)}
      class:sharp={object.corner === 'sharp'}
      class:tinted={object.fill !== 'transparent'}
      class:inked={object.stroke !== 'ink' && object.stroke_style !== 'none'}
      data-canvas-object={object.id}
      data-shape="block"
      data-block={block.type}
      role="group"
      aria-label={title === kind ? kind : `${kind}: ${title}`}
      style:left={`${object.x}px`}
      style:top={`${object.y}px`}
      style:width={`${object.width}px`}
      style:height={`${object.height}px`}
      style:--block-stroke={canvasPaint(object.stroke, 'stroke')}
      style:--block-border-width={`${object.stroke_width}px`}
      style:--block-border-style={object.stroke_style === 'none'
        ? 'solid'
        : object.stroke_style}
      style:--block-fill={object.fill === 'transparent'
        ? undefined
        : canvasPaint(object.fill, 'fill')}
      style:--block-bar={`${barHeight}px`}
      style:--block-scale={object.scale}
    >
      <!-- FR-CANVAS-200: the bar and the content are laid out at the
           size the scale divides the box by, then enlarged by it, so
           they keep their layout at any scale. -->
      <div
        class="canvas-block-frame"
        style:width={`${object.width / object.scale}px`}
        style:height={`${object.height / object.scale}px`}
        style:transform={`scale(${object.scale})`}
      >
        <div class="canvas-block-bar" data-canvas-block-bar={object.id}>
          <!-- The bar is the handle the object is moved by. -->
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
              value={editing?.value ?? ''}
              oninput={(event) => onEditInput(event.currentTarget.value)}
              use:focusEditor
              onkeydown={onTitleKeydown}
              onblur={() => onCommitEditing()}
            ></textarea>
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
                if (event.button === 0) event.stopPropagation()
              }}
              onclick={(event) => {
                event.stopPropagation()
                onCollapseExpanded()
              }}
            >
              <Icon name="link" size={10} />
            </a>
          {/if}
        </div>
        <div
          class="canvas-block-content"
          data-canvas-block-content={object.id}
        >
          {@render blockContent?.(embedContext(object, block))}
        </div>
      </div>
    </div>
  {:else}
    {@const font = canvasFontMetrics(object.font_size)}
    <div
      class="canvas-object"
      class:selected={selection.includes(object.id)}
      class:text-shape={object.shape === 'text'}
      data-canvas-object={object.id}
      data-shape={object.shape}
      data-font-size={object.font_size}
      role="img"
      aria-label={shapeLabel(object)}
      style:left={`${object.x}px`}
      style:top={`${object.y}px`}
      style:width={`${object.width}px`}
      style:height={`${object.height}px`}
      style:color={canvasPaint(object.text_color, 'stroke')}
      style:--canvas-text-size={`${font.px}px`}
      style:--canvas-text-leading={`${font.lineHeight}px`}
      style:justify-content={ALIGN[object.text_align]}
      style:align-items={VALIGN[object.text_valign]}
      style:text-align={object.text_align}
    >
      {@render shapeArt(object)}
      {#if editing?.id === object.id}
        <textarea
          class="canvas-text-editor"
          aria-label="Object text"
          value={editing?.value ?? ''}
          oninput={(event) => onEditInput(event.currentTarget.value)}
          use:focusEditor
          onkeydown={onEditorKeydown}
          onblur={() => onCommitEditing()}
        ></textarea>
      {:else if object.textValue !== undefined}
        <!-- FR-CANVAS-130: the value as its type shows it. -->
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
      {:else if object.text !== ''}
        <div class="canvas-object-text">{object.text}</div>
      {/if}
      {#if object.links.text}
        {@const badge = linkedBadgeLabel(object)}
        <a
          class="canvas-object-linked"
          href={`#/p/${encodeURIComponent(object.links.text.$ref)}`}
          aria-label={badge}
          title={badge}
          onpointerdown={(event) => {
            if (event.button === 0) event.stopPropagation()
          }}
          onclick={(event) => {
            event.stopPropagation()
            onCollapseExpanded()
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
    class:text-shape={ghostValues.shape === 'text'}
    style:left={`${ghostValues.x}px`}
    style:top={`${ghostValues.y}px`}
    style:width={`${ghostValues.width}px`}
    style:height={`${ghostValues.height}px`}
  >
    {@render shapeArt(ghostValues)}
  </div>
{/each}

{#if drawing && drawing.shape !== 'text'}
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
    style:left={`${frame.x}px`}
    style:top={`${frame.y}px`}
    style:width={`${frame.width}px`}
    style:height={`${frame.height}px`}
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
    data-canvas-group={selectedGroup ? '' : undefined}
    style:left={`${selectionBounds.x}px`}
    style:top={`${selectionBounds.y}px`}
    style:width={`${selectionBounds.width}px`}
    style:height={`${selectionBounds.height}px`}
  >
    {#if selectedGroup}
      <!-- FR-CANVAS-217: visual cue distinguishing a permanent group
           (Ctrl+G) from a temporary multi-selection. -->
      <span class="canvas-group-badge" aria-hidden="true">Group</span>
      {#each selectedShapes as member (member.id)}
        <span
          class="canvas-group-member"
          aria-hidden="true"
          style:left={`${member.x - selectionBounds.x}px`}
          style:top={`${member.y - selectionBounds.y}px`}
          style:width={`${member.width}px`}
          style:height={`${member.height}px`}
        ></span>
      {/each}
    {/if}
    {#if canWrite}
      <!-- FR-CANVAS-227: selection frame shows resize handles only; arrow dots
           are proposed directly on shape borders on hover without selection. -->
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
