<script lang="ts" module>
  import type { Viewport } from '@/lib/models/canvas'

  // FR-CANVAS-022: where a canvas is scrolled and zoomed to is kept on the
  // device, for as long as the app stays open.
  const viewports = new Map<string, Viewport>()
</script>

<script lang="ts">
  import { onDestroy, type Snippet, tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { AwarenessPointer } from '@/lib/collab/awareness'
  import {
    boundsOf,
    CANVAS_DEFAULTS,
    CANVAS_FILL_COLORS,
    CANVAS_HANDLES,
    CANVAS_MAX_HEIGHT,
    CANVAS_MIN_HEIGHT,
    CANVAS_PROPERTY_LABELS,
    CANVAS_STROKE_COLORS,
    CANVAS_STROKE_WIDTHS,
    type CanvasChange,
    type CanvasHandle,
    type CanvasLayerMove,
    type CanvasLink,
    type CanvasObject,
    type CanvasProperty,
    type CanvasShape,
    type CanvasValues,
    canvasObjectAt,
    type Point,
    type Rect,
    rectContains,
    rectFromPoints,
    resizeRect,
    roundCanvas,
    scaleRectInto,
    stepZoom,
    toCanvasPoint,
    zoomAt,
  } from '@/lib/models/canvas'
  import type { DocumentId } from '@/lib/models/ids'

  type Tool = 'hand' | 'select' | CanvasShape

  interface Props {
    sectionId: string
    /** The objects to draw, bottom to top. */
    objects: CanvasObject[]
    height: number
    canWrite: boolean
    loading?: boolean
    /** Other people's pointers inside this canvas. */
    pointers?: AwarenessPointer[]
    linkLabel?: (link: CanvasLink) => string
    oncreate: (values: Partial<CanvasValues>) => Promise<DocumentId | null>
    onchange: (changes: CanvasChange[]) => void
    onremove: (ids: DocumentId[]) => void
    onduplicate: (ids: DocumentId[]) => Promise<DocumentId[]>
    onlayer: (ids: DocumentId[], move: CanvasLayerMove) => void
    onheight: (height: number) => void
    onlink: (
      objectId: DocumentId | null,
      property: CanvasProperty,
      anchor: string,
      at: Point,
    ) => void
    onunlink: (objectId: DocumentId, property: CanvasProperty) => void
    onpointer?: (point: Point | null) => void
    /** Leave the canvas for the block above (-1) or below (1). */
    onexit?: (direction: -1 | 1) => void
    linkForm?: Snippet
  }

  let {
    sectionId,
    objects,
    height,
    canWrite,
    loading = false,
    pointers = [],
    linkLabel = (link) => link.property,
    oncreate,
    onchange,
    onremove,
    onduplicate,
    onlayer,
    onheight,
    onlink,
    onunlink,
    onpointer,
    onexit,
    linkForm,
  }: Props = $props()

  const TOOLS: Array<{ tool: Tool; label: string; key: string; digit?: string }> =
    [
      { tool: 'hand', label: 'Hand (panning tool)', key: 'h' },
      { tool: 'select', label: 'Selection', key: 'v', digit: '1' },
      { tool: 'rectangle', label: 'Rectangle', key: 'r', digit: '2' },
      { tool: 'diamond', label: 'Diamond', key: 'd', digit: '3' },
      { tool: 'ellipse', label: 'Ellipse', key: 'o', digit: '4' },
      { tool: 'text', label: 'Text', key: 't', digit: '5' },
    ]
  const LAYERS: Array<{ move: CanvasLayerMove; label: string; glyph: string }> =
    [
      { move: 'back', label: 'Send to back', glyph: '⤓' },
      { move: 'backward', label: 'Send backward', glyph: '↓' },
      { move: 'forward', label: 'Bring forward', glyph: '↑' },
      { move: 'front', label: 'Bring to front', glyph: '⤒' },
    ]
  const DATA_PROPERTIES: CanvasProperty[] = [
    'text',
    'x',
    'y',
    'width',
    'height',
    'fill',
    'stroke',
  ]
  const DRAG_THRESHOLD = 3
  const TEXT_FONT_SIZE = 16
  const TEXT_LINE_HEIGHT = 20

  type Gesture =
    | { kind: 'pan'; start: Point; origin: Viewport }
    | { kind: 'draw'; shape: CanvasShape; start: Point; current: Point }
    | { kind: 'marquee'; start: Point; current: Point; add: DocumentId[] }
    | {
        kind: 'move'
        start: Point
        origins: Array<{ id: DocumentId; x: number; y: number }>
        moved: boolean
      }
    | {
        kind: 'resize'
        handle: CanvasHandle
        start: Point
        bounds: Rect
        origins: Array<{ id: DocumentId } & Rect>
      }
    | { kind: 'height'; startY: number; origin: number }

  let surface = $state<HTMLDivElement | null>(null)
  let tool = $state<Tool>('select')
  let selection = $state<DocumentId[]>([])
  let viewport = $state<Viewport>({ x: 0, y: 0, zoom: 1 })
  let gesture = $state<Gesture | null>(null)
  let drafts = $state<Record<string, Partial<CanvasValues>>>({})
  let ghosts = $state<Array<{ key: number } & Partial<CanvasValues>>>([])
  let editing = $state<{ id: DocumentId; value: string } | null>(null)
  let expanded = $state(false)
  let spaceHeld = $state(false)
  let heightDraft = $state<number | null>(null)
  let dataOpen = $state(false)
  let style = $state({
    stroke: CANVAS_DEFAULTS.stroke,
    fill: CANVAS_DEFAULTS.fill,
    stroke_width: CANVAS_DEFAULTS.stroke_width,
  })
  let ghostKey = 0
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null
  let pointerSentAt = 0

  $effect.pre(() => {
    viewport = viewports.get(sectionId) ?? { x: 0, y: 0, zoom: 1 }
  })

  function setViewport(next: Viewport): void {
    viewport = next
    viewports.set(sectionId, next)
  }

  const shown = $derived(
    objects.map((object) => {
      const draft = drafts[object.id]
      return draft ? { ...object, ...draft } : object
    }),
  )
  const selected = $derived(
    shown.filter((object) => selection.includes(object.id)),
  )
  const selectionBounds = $derived(boundsOf(selected))
  const single = $derived(selected.length === 1 ? (selected[0] ?? null) : null)
  const shapeTool = $derived(tool !== 'hand' && tool !== 'select')
  const panning = $derived(tool === 'hand' || spaceHeld)
  const panelStyle = $derived(
    selected[0]
      ? {
          stroke: selected[0].stroke,
          fill: selected[0].fill,
          stroke_width: selected[0].stroke_width,
        }
      : style,
  )
  const marquee = $derived(
    gesture?.kind === 'marquee'
      ? rectFromPoints(gesture.start, gesture.current)
      : null,
  )
  const drawing = $derived(
    gesture?.kind === 'draw'
      ? {
          shape: gesture.shape,
          ...rectFromPoints(gesture.start, gesture.current),
        }
      : null,
  )
  const shownHeight = $derived(heightDraft ?? height)

  onDestroy(() => {
    if (nudgeTimer) clearTimeout(nudgeTimer)
    onpointer?.(null)
  })

  function isLocked(object: CanvasObject, property: CanvasProperty): boolean {
    return object.locked.includes(property)
  }

  function screenPoint(event: { clientX: number; clientY: number }): Point {
    const rect = surface?.getBoundingClientRect()
    return {
      x: event.clientX - (rect?.left ?? 0),
      y: event.clientY - (rect?.top ?? 0),
    }
  }

  function canvasPoint(event: { clientX: number; clientY: number }): Point {
    return toCanvasPoint(viewport, screenPoint(event))
  }

  function chooseTool(next: Tool): void {
    if (next !== 'hand' && next !== 'select' && !canWrite) return
    tool = next
    if (next !== 'select') selection = []
    surface?.focus({ preventScroll: true })
  }

  function rounded(rect: Rect): Rect {
    return {
      x: roundCanvas(rect.x),
      y: roundCanvas(rect.y),
      width: roundCanvas(rect.width),
      height: roundCanvas(rect.height),
    }
  }

  function measureText(text: string): { width: number; height: number } {
    const lines = text === '' ? [''] : text.split('\n')
    let width = 0
    try {
      const context = document.createElement('canvas').getContext('2d')
      if (context && surface) {
        context.font = `${TEXT_FONT_SIZE}px ${getComputedStyle(surface).fontFamily}`
        for (const line of lines) {
          width = Math.max(width, context.measureText(line).width)
        }
      }
    } catch {
      width = 0
    }
    if (width === 0) {
      width = Math.max(...lines.map((line) => line.length)) * 8.5
    }
    return {
      width: Math.max(24, Math.ceil(width) + 12),
      height: lines.length * TEXT_LINE_HEIGHT + 8,
    }
  }

  // FR-CANVAS-030: a new object is shown at once and listed when its
  // document exists.
  async function create(
    values: Partial<CanvasValues>,
    edit = false,
  ): Promise<void> {
    const ghost = { key: (ghostKey += 1), ...values }
    ghosts = [...ghosts, ghost]
    tool = 'select'
    const id = await oncreate(values)
    ghosts = ghosts.filter((entry) => entry.key !== ghost.key)
    if (!id) return
    selection = [id]
    if (edit) {
      await tick()
      editing = { id, value: values.text ?? '' }
    }
  }

  function finishDraw(shape: CanvasShape, start: Point, end: Point): void {
    const dragged = rectFromPoints(start, end)
    const tiny =
      dragged.width * viewport.zoom < DRAG_THRESHOLD * 2 &&
      dragged.height * viewport.zoom < DRAG_THRESHOLD * 2
    if (shape === 'text') {
      const size = measureText('')
      void create(
        {
          shape,
          ...rounded({ x: start.x, y: start.y, width: 120, height: size.height }),
          stroke: style.stroke,
          fill: 'transparent',
          stroke_width: 0,
          text: '',
        },
        true,
      )
      return
    }
    const rect = tiny
      ? {
          x: start.x - CANVAS_DEFAULTS.width / 2,
          y: start.y - CANVAS_DEFAULTS.height / 2,
          width: CANVAS_DEFAULTS.width,
          height: CANVAS_DEFAULTS.height,
        }
      : dragged
    void create({ shape, ...rounded(rect), ...style, text: '' })
  }

  function handlePointerDown(event: PointerEvent): void {
    const target = event.target as HTMLElement | null
    if (target?.closest('.canvas-text-editor')) return
    if (editing) commitEditing()
    const screen = screenPoint(event)
    const point = toCanvasPoint(viewport, screen)
    const capture = () => {
      try {
        surface?.setPointerCapture(event.pointerId)
      } catch {
        // A synthetic pointer cannot be captured; the gesture still runs.
      }
    }
    if (event.button === 1 || (event.button === 0 && panning)) {
      event.preventDefault()
      gesture = { kind: 'pan', start: screen, origin: viewport }
      capture()
      return
    }
    if (event.button !== 0) return
    if (shapeTool && canWrite) {
      gesture = {
        kind: 'draw',
        shape: tool as CanvasShape,
        start: point,
        current: point,
      }
      capture()
      return
    }
    const handle = target?.closest<HTMLElement>('[data-canvas-handle]')
    if (handle && canWrite && selectionBounds) {
      gesture = {
        kind: 'resize',
        handle: handle.dataset.canvasHandle as CanvasHandle,
        start: point,
        bounds: selectionBounds,
        origins: selected.map((object) => ({
          id: object.id,
          x: object.x,
          y: object.y,
          width: object.width,
          height: object.height,
        })),
      }
      capture()
      return
    }
    const hit = canvasObjectAt(shown, point)
    if (hit) {
      if (event.shiftKey) {
        selection = selection.includes(hit.id)
          ? selection.filter((id) => id !== hit.id)
          : [...selection, hit.id]
        return
      }
      if (!selection.includes(hit.id)) selection = [hit.id]
      if (!canWrite) return
      gesture = {
        kind: 'move',
        start: point,
        moved: false,
        origins: shown
          .filter((object) => selection.includes(object.id))
          .filter((object) => !isLocked(object, 'x') || !isLocked(object, 'y'))
          .map((object) => ({ id: object.id, x: object.x, y: object.y })),
      }
      capture()
      return
    }
    const add = event.shiftKey ? [...selection] : []
    selection = add
    gesture = { kind: 'marquee', start: point, current: point, add }
    capture()
  }

  function reportPointer(event: PointerEvent): void {
    if (!onpointer) return
    const now = Date.now()
    if (now - pointerSentAt < 50) return
    pointerSentAt = now
    const point = canvasPoint(event)
    onpointer({ x: Math.round(point.x), y: Math.round(point.y) })
  }

  function handlePointerMove(event: PointerEvent): void {
    reportPointer(event)
    const active = gesture
    if (!active || active.kind === 'height') return
    const screen = screenPoint(event)
    const point = toCanvasPoint(viewport, screen)
    if (active.kind === 'pan') {
      setViewport({
        ...active.origin,
        x: active.origin.x + screen.x - active.start.x,
        y: active.origin.y + screen.y - active.start.y,
      })
      return
    }
    if (active.kind === 'draw' || active.kind === 'marquee') {
      active.current = point
      if (active.kind === 'marquee') {
        const box = rectFromPoints(active.start, point)
        selection = [
          ...active.add,
          ...shown
            .filter((object) => !active.add.includes(object.id))
            .filter((object) => rectContains(box, object))
            .map((object) => object.id),
        ]
      }
      return
    }
    const dx = point.x - active.start.x
    const dy = point.y - active.start.y
    if (active.kind === 'move') {
      if (
        !active.moved &&
        Math.hypot(dx, dy) * viewport.zoom < DRAG_THRESHOLD
      ) {
        return
      }
      active.moved = true
      const next = { ...drafts }
      for (const origin of active.origins) {
        next[origin.id] = {
          x: roundCanvas(origin.x + dx),
          y: roundCanvas(origin.y + dy),
        }
      }
      drafts = next
      return
    }
    const box = resizeRect(
      active.bounds,
      active.handle,
      dx,
      dy,
      event.shiftKey,
    )
    const next = { ...drafts }
    for (const origin of active.origins) {
      next[origin.id] = rounded(scaleRectInto(origin, active.bounds, box))
    }
    drafts = next
  }

  function commitDrafts(): void {
    const changes = Object.entries(drafts).map(([id, values]) => ({
      id: id as DocumentId,
      values,
    }))
    if (changes.length > 0) onchange(changes)
    drafts = {}
  }

  function handlePointerUp(event: PointerEvent): void {
    const active = gesture
    if (!active || active.kind === 'height') return
    gesture = null
    if (surface?.hasPointerCapture?.(event.pointerId)) {
      surface.releasePointerCapture(event.pointerId)
    }
    if (active.kind === 'draw') {
      finishDraw(active.shape, active.start, canvasPoint(event))
      return
    }
    if (active.kind === 'move' || active.kind === 'resize') commitDrafts()
  }

  function handlePointerCancel(): void {
    // The browser took the gesture (a touch scroll): nothing is stored.
    gesture = null
    drafts = {}
  }

  function handleDoubleClick(event: MouseEvent): void {
    if (!canWrite || tool !== 'select') return
    if ((event.target as HTMLElement | null)?.closest('.canvas-text-editor'))
      return
    const point = canvasPoint(event)
    const hit = canvasObjectAt(shown, point)
    if (hit) {
      startEditing(hit)
      return
    }
    // FR-CANVAS-026: a double click on empty canvas starts a text there.
    finishDraw('text', point, point)
  }

  function startEditing(object: CanvasObject): void {
    if (!canWrite || isLocked(object, 'text')) return
    selection = [object.id]
    editing = { id: object.id, value: object.text }
  }

  function commitEditing(refocus = false): void {
    const current = editing
    if (!current) return
    editing = null
    const object = objects.find((entry) => entry.id === current.id)
    if (!object) return
    // Only a commit from the keyboard keeps the focus in the canvas: a blur
    // means the focus is already wanted somewhere else.
    if (refocus) surface?.focus({ preventScroll: true })
    // FR-CANVAS-026: a text that is left empty is not kept.
    if (
      object.shape === 'text' &&
      current.value.trim() === '' &&
      !object.links.text
    ) {
      selection = selection.filter((id) => id !== object.id)
      onremove([object.id])
      return
    }
    const values: Partial<CanvasValues> = {}
    if (current.value !== object.text) values.text = current.value
    if (object.shape === 'text') {
      const size = measureText(current.value)
      if (size.width !== object.width) values.width = size.width
      if (size.height !== object.height) values.height = size.height
    }
    if (Object.keys(values).length > 0) onchange([{ id: object.id, values }])
  }

  function handleEditorKeydown(event: KeyboardEvent): void {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      commitEditing(true)
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      commitEditing(true)
    }
  }

  function focusEditor(node: HTMLTextAreaElement): void {
    node.focus({ preventScroll: true })
    node.select()
  }

  function nudge(dx: number, dy: number): void {
    const next = { ...drafts }
    for (const object of selected) {
      if (isLocked(object, 'x') && isLocked(object, 'y')) continue
      next[object.id] = { x: object.x + dx, y: object.y + dy }
    }
    drafts = next
    if (nudgeTimer) clearTimeout(nudgeTimer)
    nudgeTimer = setTimeout(() => {
      nudgeTimer = null
      if (!gesture) commitDrafts()
    }, 350)
  }

  function removeSelected(): void {
    if (selected.length === 0) return
    onremove(selected.map((object) => object.id))
    selection = []
  }

  async function duplicateSelected(): Promise<void> {
    if (selected.length === 0) return
    const ids = await onduplicate(selected.map((object) => object.id))
    if (ids.length > 0) selection = ids
  }

  function applyStyle(values: Partial<typeof style>): void {
    style = { ...style, ...values }
    if (selected.length === 0) return
    onchange(selected.map((object) => ({ id: object.id, values })))
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.target !== surface) return
    const handled = () => {
      event.preventDefault()
      event.stopPropagation()
    }
    const command = event.ctrlKey || event.metaKey
    if (event.key === ' ') {
      spaceHeld = true
      handled()
      return
    }
    if (event.key === 'Escape') {
      if (gesture) {
        gesture = null
        drafts = {}
      } else if (tool !== 'select') tool = 'select'
      else if (selection.length > 0) selection = []
      else if (expanded) expanded = false
      else return
      handled()
      return
    }
    if (event.key.startsWith('Arrow')) {
      if (selected.length === 0 || !canWrite) {
        if (expanded) return
        if (event.key === 'ArrowUp') onexit?.(-1)
        else if (event.key === 'ArrowDown') onexit?.(1)
        else return
        handled()
        return
      }
      const step = event.shiftKey ? 10 : 1
      if (event.key === 'ArrowLeft') nudge(-step, 0)
      else if (event.key === 'ArrowRight') nudge(step, 0)
      else if (event.key === 'ArrowUp') nudge(0, -step)
      else nudge(0, step)
      handled()
      return
    }
    if (command) {
      const key = event.key.toLowerCase()
      if (key === 'a') {
        tool = 'select'
        selection = objects.map((object) => object.id)
        handled()
      } else if (key === 'd' && canWrite) {
        void duplicateSelected()
        handled()
      }
      return
    }
    if (event.altKey) return
    if ((event.key === 'Delete' || event.key === 'Backspace') && canWrite) {
      if (selected.length === 0) return
      removeSelected()
      handled()
      return
    }
    if (event.key === 'Enter' && single) {
      startEditing(single)
      handled()
      return
    }
    const key = event.key.toLowerCase()
    const match = TOOLS.find((entry) => entry.key === key || entry.digit === key)
    if (match) {
      chooseTool(match.tool)
      handled()
    }
  }

  function handleKeyup(event: KeyboardEvent): void {
    if (event.key === ' ') spaceHeld = false
  }

  // A wheel listener that may cancel the scroll has to be registered as not
  // passive, which an element attribute does not do.
  function wheel(node: HTMLElement) {
    const listener = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        // FR-CANVAS-021: zoom about the pointer.
        event.preventDefault()
        const factor = Math.exp(-event.deltaY * 0.0015)
        setViewport(zoomAt(viewport, screenPoint(event), viewport.zoom * factor))
        return
      }
      // FR-CANVAS-070: a canvas that fills the window scrolls itself; one in
      // the page leaves the wheel to the page.
      if (!expanded) return
      event.preventDefault()
      setViewport({
        ...viewport,
        x: viewport.x - (event.shiftKey ? event.deltaY : event.deltaX),
        y: viewport.y - (event.shiftKey ? 0 : event.deltaY),
      })
    }
    node.addEventListener('wheel', listener, { passive: false })
    return { destroy: () => node.removeEventListener('wheel', listener) }
  }

  function zoomBy(direction: 1 | -1): void {
    const rect = surface?.getBoundingClientRect()
    const center = {
      x: (rect?.width ?? 0) / 2,
      y: (rect?.height ?? 0) / 2,
    }
    setViewport(zoomAt(viewport, center, stepZoom(viewport.zoom, direction)))
  }

  function resetZoom(): void {
    const rect = surface?.getBoundingClientRect()
    setViewport(
      zoomAt(
        viewport,
        { x: (rect?.width ?? 0) / 2, y: (rect?.height ?? 0) / 2 },
        1,
      ),
    )
  }

  function toggleExpanded(): void {
    expanded = !expanded
    surface?.focus({ preventScroll: true })
  }

  function startHeightDrag(event: PointerEvent): void {
    if (!canWrite || expanded) return
    event.preventDefault()
    gesture = { kind: 'height', startY: event.clientY, origin: height }
    ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  }

  function moveHeightDrag(event: PointerEvent): void {
    if (gesture?.kind !== 'height') return
    heightDraft = Math.min(
      CANVAS_MAX_HEIGHT,
      Math.max(
        CANVAS_MIN_HEIGHT,
        gesture.origin + event.clientY - gesture.startY,
      ),
    )
  }

  function endHeightDrag(): void {
    if (gesture?.kind !== 'height') return
    gesture = null
    if (heightDraft !== null && heightDraft !== height) onheight(heightDraft)
    heightDraft = null
  }

  function linkAnchor(property: CanvasProperty): string {
    return `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-link="${property}"]`
  }

  function addFromPage(): void {
    const rect = surface?.getBoundingClientRect()
    const center = toCanvasPoint(viewport, {
      x: (rect?.width ?? 0) / 2,
      y: (rect?.height ?? 0) / 2,
    })
    const anchor = `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-add-page]`
    onlink(null, 'text', anchor, {
      x: roundCanvas(center.x - CANVAS_DEFAULTS.width / 2),
      y: roundCanvas(center.y - CANVAS_DEFAULTS.height / 2),
    })
  }

  function valueText(object: CanvasObject, property: CanvasProperty): string {
    const value = object[property]
    if (typeof value === 'number') return String(Math.round(value))
    return value === '' ? '—' : value
  }

  function shapeLabel(object: Pick<CanvasValues, 'shape' | 'text'>): string {
    return object.text.trim() === '' ? object.shape : object.text
  }
</script>

{#snippet shapeArt(
  shape: CanvasShape,
  width: number,
  height: number,
  fill: string,
  stroke: string,
  strokeWidth: number,
)}
  {@const inset = strokeWidth / 2}
  {#if shape !== 'text'}
    <svg
      class="canvas-shape"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {#if shape === 'ellipse'}
        <ellipse
          cx={width / 2}
          cy={height / 2}
          rx={Math.max(0, width / 2 - inset)}
          ry={Math.max(0, height / 2 - inset)}
          {fill}
          {stroke}
          stroke-width={strokeWidth}
        />
      {:else if shape === 'diamond'}
        <polygon
          points={`${width / 2},${inset} ${width - inset},${height / 2} ${width / 2},${height - inset} ${inset},${height / 2}`}
          {fill}
          {stroke}
          stroke-width={strokeWidth}
          stroke-linejoin="round"
        />
      {:else}
        <rect
          x={inset}
          y={inset}
          width={Math.max(0, width - strokeWidth)}
          height={Math.max(0, height - strokeWidth)}
          rx="6"
          {fill}
          {stroke}
          stroke-width={strokeWidth}
        />
      {/if}
    </svg>
  {/if}
{/snippet}

{#snippet toolIcon(entry: Tool)}
  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
    {#if entry === 'hand'}
      <path
        d="M7 10V4.5a1.2 1.2 0 0 1 2.4 0V9m0-4.8V3.4a1.2 1.2 0 0 1 2.4 0V9m0-4.6a1.2 1.2 0 0 1 2.4 0V10m0-3.2a1.2 1.2 0 0 1 2.3 0v5.4c0 3-2 5.3-5 5.3-2.3 0-3.5-.9-4.700-2.800L4.2 11.7a1.2 1.2 0 0 1 2-1.300L7 11.5"
        fill="none"
        stroke="currentColor"
        stroke-width="1.4"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    {:else if entry === 'select'}
      <path
        d="M5 3l10 7-4.4.9L13 16l-2 .9-2.3-5L5.5 15z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.4"
        stroke-linejoin="round"
      />
    {:else if entry === 'rectangle'}
      <rect
        x="3.5"
        y="4.5"
        width="13"
        height="11"
        rx="2"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
      />
    {:else if entry === 'diamond'}
      <path
        d="M10 3l7 7-7 7-7-7z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linejoin="round"
      />
    {:else if entry === 'ellipse'}
      <ellipse
        cx="10"
        cy="10"
        rx="7"
        ry="6"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
      />
    {:else}
      <path
        d="M4.5 6V4.5h11V6M10 4.5v11m-2 0h4"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    {/if}
  </svg>
{/snippet}

<div
  class="canvas-root"
  class:expanded
  class:read-only={!canWrite}
  data-canvas={sectionId}
  style:--canvas-height={`${shownHeight}px`}
  style:--canvas-inverse={1 / viewport.zoom}
>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={surface}
    class="canvas-surface"
    class:panning
    class:dragging={gesture?.kind === 'pan'}
    class:drawing={shapeTool}
    tabindex="0"
    role="application"
    aria-label="Canvas"
    aria-roledescription="canvas"
    data-tool={tool}
    use:wheel
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerCancel}
    onpointerleave={() => onpointer?.(null)}
    ondblclick={handleDoubleClick}
    onkeydown={handleKeydown}
    onkeyup={handleKeyup}
    onblur={() => (spaceHeld = false)}
  >
    <div
      class="canvas-world"
      style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
    >
      {#each shown as object (object.id)}
        <div
          class="canvas-object"
          class:selected={selection.includes(object.id)}
          class:text-shape={object.shape === 'text'}
          data-canvas-object={object.id}
          data-shape={object.shape}
          role="img"
          aria-label={shapeLabel(object)}
          style:left={`${object.x}px`}
          style:top={`${object.y}px`}
          style:width={`${object.width}px`}
          style:height={`${object.height}px`}
          style:color={object.stroke}
        >
          {@render shapeArt(
            object.shape,
            object.width,
            object.height,
            object.fill,
            object.stroke,
            object.stroke_width,
          )}
          {#if editing?.id === object.id}
            <textarea
              class="canvas-text-editor"
              aria-label="Object text"
              value={editing?.value ?? ''}
              oninput={(event) => {
                if (editing) editing.value = event.currentTarget.value
              }}
              use:focusEditor
              onkeydown={handleEditorKeydown}
              onblur={() => commitEditing()}
            ></textarea>
          {:else if object.text !== ''}
            <div class="canvas-object-text">{object.text}</div>
          {/if}
          {#if object.links.text}
            <span class="canvas-object-linked" title="Text is read from another page">
              <Icon name="link" size={10} />
            </span>
          {/if}
        </div>
      {/each}

      {#each ghosts as ghost (ghost.key)}
        {@const values = { ...CANVAS_DEFAULTS, ...ghost }}
        <div
          class="canvas-object pending"
          class:text-shape={values.shape === 'text'}
          style:left={`${values.x}px`}
          style:top={`${values.y}px`}
          style:width={`${values.width}px`}
          style:height={`${values.height}px`}
        >
          {@render shapeArt(
            values.shape,
            values.width,
            values.height,
            values.fill,
            values.stroke,
            values.stroke_width,
          )}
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
          {@render shapeArt(
            drawing.shape,
            Math.max(1, drawing.width),
            Math.max(1, drawing.height),
            style.fill,
            style.stroke,
            style.stroke_width,
          )}
        </div>
      {/if}

      {#if selectionBounds && !editing}
        <div
          class="canvas-selection"
          style:left={`${selectionBounds.x}px`}
          style:top={`${selectionBounds.y}px`}
          style:width={`${selectionBounds.width}px`}
          style:height={`${selectionBounds.height}px`}
        >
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

      {#if marquee}
        <div
          class="canvas-marquee"
          style:left={`${marquee.x}px`}
          style:top={`${marquee.y}px`}
          style:width={`${marquee.width}px`}
          style:height={`${marquee.height}px`}
        ></div>
      {/if}

      {#each pointers as pointer (pointer.clientId)}
        <div
          class="canvas-pointer"
          data-canvas-pointer={pointer.name}
          style:left={`${pointer.x}px`}
          style:top={`${pointer.y}px`}
          style:color={pointer.color}
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path d="M2 1l11 6.5-5 1.2L6 14z" fill="currentColor" />
          </svg>
          <span class="canvas-pointer-name" style:background={pointer.color}>
            {pointer.name}
          </span>
        </div>
      {/each}
    </div>

    {#if loading && objects.length === 0}
      <p class="canvas-hint">Loading canvas…</p>
    {:else if objects.length === 0 && ghosts.length === 0 && !drawing}
      <p class="canvas-hint">
        {canWrite
          ? 'Pick a shape and drag to draw. Double-click to add text.'
          : 'This canvas is empty.'}
      </p>
    {/if}
  </div>

  <div class="canvas-toolbar" role="toolbar" aria-label="Canvas tools">
    {#each TOOLS as entry (entry.tool)}
      {#if canWrite || entry.tool === 'hand' || entry.tool === 'select'}
        <button
          type="button"
          class="canvas-tool"
          class:active={tool === entry.tool}
          aria-pressed={tool === entry.tool}
          aria-label={entry.label}
          title={`${entry.label} — ${entry.key.toUpperCase()}${entry.digit ? ` or ${entry.digit}` : ''}`}
          data-canvas-tool={entry.tool}
          onclick={() => chooseTool(entry.tool)}
        >
          {@render toolIcon(entry.tool)}
          {#if entry.digit}
            <span class="canvas-tool-key" aria-hidden="true">{entry.digit}</span>
          {/if}
        </button>
      {/if}
    {/each}
    {#if canWrite}
      <span class="canvas-toolbar-divider" aria-hidden="true"></span>
      <button
        type="button"
        class="canvas-tool"
        aria-label="Add an object from a page"
        title="Add an object from a page"
        data-canvas-add-page
        onclick={addFromPage}
      >
        <Icon name="page" size={16} />
      </button>
    {/if}
  </div>

  <button
    type="button"
    class="canvas-expand"
    aria-label={expanded ? 'Exit full screen' : 'Expand canvas to full screen'}
    title={expanded ? 'Exit full screen (Esc)' : 'Full screen'}
    aria-pressed={expanded}
    onclick={toggleExpanded}
  >
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      {#if expanded}
        <path
          d="M8 3v5H3m14 0h-5V3M3 12h5v5m4 0v-5h5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      {:else}
        <path
          d="M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      {/if}
    </svg>
  </button>

  {#if canWrite && (selected.length > 0 || shapeTool)}
    <div class="canvas-panel" role="group" aria-label="Object style">
      <fieldset>
        <legend>Stroke</legend>
        <div class="canvas-swatches">
          {#each CANVAS_STROKE_COLORS as color (color)}
            <button
              type="button"
              class="canvas-swatch"
              class:active={panelStyle.stroke === color}
              aria-pressed={panelStyle.stroke === color}
              aria-label={`Stroke ${color}`}
              style:background={color}
              onclick={() => applyStyle({ stroke: color })}
            ></button>
          {/each}
        </div>
      </fieldset>
      <fieldset>
        <legend>Background</legend>
        <div class="canvas-swatches">
          {#each CANVAS_FILL_COLORS as color (color)}
            <button
              type="button"
              class="canvas-swatch"
              class:transparent={color === 'transparent'}
              class:active={panelStyle.fill === color}
              aria-pressed={panelStyle.fill === color}
              aria-label={`Background ${color}`}
              style:background={color === 'transparent' ? undefined : color}
              onclick={() => applyStyle({ fill: color })}
            ></button>
          {/each}
        </div>
      </fieldset>
      <fieldset>
        <legend>Stroke width</legend>
        <div class="canvas-swatches">
          {#each CANVAS_STROKE_WIDTHS as width (width)}
            <button
              type="button"
              class="canvas-width"
              class:active={panelStyle.stroke_width === width}
              aria-pressed={panelStyle.stroke_width === width}
              aria-label={`Stroke width ${width}`}
              onclick={() => applyStyle({ stroke_width: width })}
            >
              <span style:height={`${width}px`}></span>
            </button>
          {/each}
        </div>
      </fieldset>
      {#if selected.length > 0}
        <fieldset>
          <legend>Layers and actions</legend>
          <div class="canvas-swatches">
            {#each LAYERS as layer (layer.move)}
              <button
                type="button"
                class="canvas-width"
                aria-label={layer.label}
                title={layer.label}
                onclick={() =>
                  onlayer(
                    selected.map((object) => object.id),
                    layer.move,
                  )}
              >
                {layer.glyph}
              </button>
            {/each}
            <button
              type="button"
              class="canvas-width"
              aria-label="Duplicate"
              title="Duplicate — Ctrl+D"
              onclick={() => void duplicateSelected()}
            >
              <Icon name="copy" size={14} />
            </button>
            <button
              type="button"
              class="canvas-width"
              aria-label="Delete"
              title="Delete — Del"
              onclick={removeSelected}
            >
              <Icon name="trash" size={14} />
            </button>
          </div>
        </fieldset>
      {/if}
      {#if single}
        <details class="canvas-data" bind:open={dataOpen}>
          <summary>Data</summary>
          {#each DATA_PROPERTIES as property (property)}
            {@const link = single.links[property]}
            <div class="canvas-data-row" class:linked={Boolean(link)}>
              <span class="canvas-data-name">
                {CANVAS_PROPERTY_LABELS[property]}
              </span>
              <span
                class="canvas-data-value"
                title={link ? linkLabel(link) : undefined}
              >
                {link ? linkLabel(link) : valueText(single, property)}
              </span>
              <button
                type="button"
                class="canvas-data-link"
                class:active={Boolean(link)}
                aria-label={`Link ${CANVAS_PROPERTY_LABELS[property]} to a page property`}
                title={link
                  ? 'Change the linked property'
                  : 'Read this from a page property'}
                data-canvas-link={property}
                onclick={() =>
                  onlink(single.id, property, linkAnchor(property), {
                    x: single.x,
                    y: single.y,
                  })}
              >
                <Icon name="link" size={12} />
              </button>
              {#if link}
                <button
                  type="button"
                  class="canvas-data-link"
                  aria-label={`Unlink ${CANVAS_PROPERTY_LABELS[property]}`}
                  title="Unlink and keep the value"
                  onclick={() => onunlink(single.id, property)}
                >
                  <Icon name="close" size={12} />
                </button>
              {/if}
            </div>
          {/each}
        </details>
      {/if}
    </div>
  {/if}

  <div class="canvas-zoom" role="group" aria-label="Zoom">
    <button
      type="button"
      aria-label="Zoom out"
      title="Zoom out"
      onclick={() => zoomBy(-1)}
    >
      −
    </button>
    <button
      type="button"
      class="canvas-zoom-value"
      aria-label="Reset zoom"
      title="Reset zoom"
      onclick={resetZoom}
    >
      {Math.round(viewport.zoom * 100)}%
    </button>
    <button
      type="button"
      aria-label="Zoom in"
      title="Zoom in"
      onclick={() => zoomBy(1)}
    >
      +
    </button>
  </div>

  {#if canWrite && !expanded}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="canvas-height-handle"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize canvas height"
      onpointerdown={startHeightDrag}
      onpointermove={moveHeightDrag}
      onpointerup={endHeightDrag}
      onpointercancel={endHeightDrag}
    ></div>
  {/if}

  {@render linkForm?.()}
</div>
