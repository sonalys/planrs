<script lang="ts" module>
  import type { Viewport } from '@/lib/models/canvas/canvas'

  // FR-CANVAS-022: where a canvas is scrolled and zoomed to is kept on the
  // device, for as long as the app stays open.
  const viewports = new Map<string, Viewport>()
  // FR-CANVAS-173: the last selection request each canvas has taken, so a
  // canvas shown again does not take it a second time.
  const takenSelections = new Map<string, number>()

  // FR-CANVAS-173: the Insert menu is a popover where the browser has them,
  // opened by an invoker command where it has those, and moved through with
  // a focus group where it has one; otherwise script does each.
  const POPOVER =
    typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype
  const INVOKERS =
    typeof HTMLButtonElement !== 'undefined' &&
    'command' in HTMLButtonElement.prototype
  const FOCUSGROUP =
    typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype
</script>

<script lang="ts">
  import { flushSync, onDestroy, type Snippet, tick, untrack } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'
  import PropertyValueDisplay from '@/lib/components/properties/PropertyValueDisplay.svelte'
  import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'
  import type { ComponentProps } from 'svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import PresenceAvatars from '@/lib/components/common/PresenceAvatars.svelte'
  import type {
    AwarenessCanvasSelection,
    AwarenessCanvasView,
    AwarenessPointer,
    AwarenessPresence,
  } from '@/lib/collab/awareness'
  import {
    anchorFacing,
    anchorPoint,
    arrowHead,
    arrowLineStyle,
    arrowRoute,
    type ArrowEnd,
    type ArrowRoute,
    boundsOf,
    canvasPaint,
    canvasPlainText,
    CANVAS_ANCHOR_REACH,
    CANVAS_ANCHORS,
    CANVAS_DEFAULTS,
    CANVAS_HANDLES,
    CANVAS_INKS,
    CANVAS_MAX_HEIGHT,
    CANVAS_MIN_HEIGHT,
    CANVAS_PROPERTY_LABELS,
    CANVAS_STROKE_WIDTHS,
    type CanvasAnchor,
    type CanvasChange,
    type CanvasHandle,
    type CanvasInk,
    type CanvasLayerMove,
    type CanvasLink,
    type CanvasObject,
    type CanvasObjectInit,
    type CanvasProperty,
    type CanvasShape,
    type CanvasStyle,
    type CanvasValues,
    canvasBlockNamedApart,
    canvasBlockTitle,
    canvasObjectAt,
    diamondClipPaths,
    diamondCorners,
    fitTextBox,
    followViewport,
    joinLinkedPageTitle,
    leastUsedInk,
    nearestAnchor,
    pathBounds,
    type PathSegment,
    pathSegments,
    type Point,
    type Rect,
    rectContains,
    readCanvasStyle,
    rectFromPoints,
    resizeRect,
    routeArrow,
    roundCanvas,
    scaleBlockRect,
    scaleRectInto,
    splitLinkedPageTitle,
    stepZoom,
    toCanvasPoint,
    viewOf,
    withGroups,
    recenter,
    revealViewport,
    zoomAt,
    atLeastSize,
  } from '@/lib/models/canvas/canvas'
  import {
    CANVAS_BLOCK_KINDS,
    CANVAS_BLOCK_LABELS,
    CANVAS_BLOCK_MIN_SIZE,
    CANVAS_IMAGE_FITS,
    type CanvasBlockKind,
    type CanvasBlockValue,
    type CanvasEmbedContext,
    type CanvasImageFit,
    type CanvasLinkConfig,
    canvasBlockBarHeight,
    canvasImageFit,
    canvasLinkLayout,
    inCanvasBlockContent,
  } from '@/lib/models/canvas/canvasBlock'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import { loneLink } from '@/lib/models/page/link'
  import { propertyEntry } from '@/lib/models/page/properties'
  import { htmlIsLoneLink } from '@/lib/editor/clipboardHtml'
  import { carriesFiles, transferImageFiles } from '@/lib/editor/imageFiles'

  // There is no tool that draws a block object: Insert adds one.
  type Tool = 'hand' | 'select' | Exclude<CanvasShape, 'block'>
  /** FR-CANVAS-099: where a dragged arrow end would be attached. */
  type Attachment = { id: DocumentId; anchor: CanvasAnchor | null }
  type Draft = Partial<CanvasValues> & { points?: Point[] }
  type Style = CanvasStyle

  interface Props {
    sectionId: string
    /** The objects to draw, bottom to top. */
    objects: CanvasObject[]
    height: number
    canWrite: boolean
    loading?: boolean
    /** Other people's pointers inside this canvas. */
    pointers?: AwarenessPointer[]
    /** FR-CANVAS-063: what other people have selected in this canvas. */
    selections?: AwarenessCanvasSelection[]
    /** FR-CANVAS-075: the other people viewing the page. */
    people?: AwarenessPresence[]
    /** FR-CANVAS-065: where other people are looking in this canvas. */
    views?: AwarenessCanvasView[]
    /** FR-CANVAS-064: where this viewer is looking, as it changes. */
    onview?: (view: { x: number; y: number; zoom: number } | null) => void
    onopenuser?: (id: UserId) => void
    linkLabel?: (link: CanvasLink) => string
    oncreate: (values: CanvasObjectInit) => Promise<DocumentId | null>
    onchange: (changes: CanvasChange[]) => void
    onremove: (ids: DocumentId[]) => void
    onduplicate: (ids: DocumentId[]) => Promise<DocumentId[]>
    onlayer: (ids: DocumentId[], move: CanvasLayerMove) => void
    onheight: (height: number) => void
    /**
     * Open the link form. For a new object (no `objectId`), `init` holds the
     * looks it starts with (FR-CANVAS-166, FR-CANVAS-168).
     */
    onlink: (
      objectId: DocumentId | null,
      property: CanvasProperty,
      anchor: string,
      at: Point,
      init?: Partial<CanvasStyle>,
    ) => void
    /**
     * FR-CANVAS-167: the style the next object gets, as the app remembers
     * it, and where a new choice is sent. Without them the canvas keeps its
     * own while it is shown.
     */
    nextStyle?: CanvasStyle
    onstyle?: (style: CanvasStyle) => void
    onunlink: (objectId: DocumentId, property: CanvasProperty) => void
    onpointer?: (point: Point | null) => void
    /** FR-CANVAS-062: the objects this viewer has selected, as they change. */
    onselection?: (ids: DocumentId[]) => void
    /**
     * Leave the canvas for the block above (-1) or below (1). A `sideways`
     * move (ArrowLeft) stays among the page's blocks; ArrowUp from the first
     * block goes on to the title or the properties table (FR-SECTION-109,
     * FR-SECTION-111).
     */
    onexit?: (direction: -1 | 1, sideways?: boolean) => boolean | void
    /**
     * FR-CANVAS-155: put the caret after the block (FR-SECTION-010); false
     * when the viewer has no such position.
     */
    onblockend?: () => boolean
    /**
     * FR-CANVAS-155: a writer's Enter adds an empty text block below the
     * canvas. Left out for a viewer who may not write the page.
     */
    onenter?: () => void
    linkForm?: Snippet
    /**
     * FR-CANVAS-130: what a linked typed value is shown and edited with:
     * the page's documents and members, resolved references, and the
     * reference picker's options.
     */
    values?: CanvasValueContext
    /** FR-CANVAS-131: store an edited typed value of an object's text. */
    onvalue?: (objectId: DocumentId, value: unknown) => void
    /**
     * FR-CANVAS-191: store the name of a list or dictionary object, which is
     * kept apart from its value. Left out where nothing may be renamed.
     */
    onrename?: (objectId: DocumentId, title: string) => void
    /**
     * FR-CANVAS-195, FR-CANVAS-196: store an image object's fit. Left out
     * where it may not be changed.
     */
    onimagefit?: (objectId: DocumentId, fit: CanvasImageFit) => void
    /**
     * FR-CANVAS-195: store a link object's card layout, for its `link`.
     * Left out where it may not be changed.
     */
    onlinklayout?: (
      objectId: DocumentId,
      link: CanvasLinkConfig,
      layout: 'side' | 'stacked',
    ) => void
    /** FR-CANVAS-175: what a block object's content is drawn with. */
    blockContent?: Snippet<[CanvasEmbedContext]>
    /** FR-CANVAS-141, FR-CANVAS-188: drawn in a view on another page. */
    inView?: boolean
    /**
     * FR-CANVAS-173: add a block object of a kind, centred on a canvas point.
     * Left out where nothing may be added.
     */
    oninsert?: (kind: CanvasBlockKind, at: Point) => void
    /** FR-CANVAS-179: image files pasted or dropped on the canvas, at `at`. */
    onpastefiles?: (files: File[], at: Point) => void
    /** FR-CANVAS-180: a lone link pasted on the canvas, at `at`. */
    onpastelink?: (href: string, at: Point) => void
    /**
     * FR-CANVAS-173: objects made elsewhere for this canvas to select, once
     * they are drawn; each `key` is taken once. FR-CANVAS-194: `reveal`
     * centres the view on them, zooming out until they fit, and focuses the
     * canvas; it leaves out objects that are not drawn once loading is done.
     */
    selectRequest?: { ids: DocumentId[]; key: number; reveal?: boolean } | null
  }

  type DisplayProps = ComponentProps<typeof PropertyValueDisplay>
  type EditorProps = ComponentProps<typeof PropertyValueEditor>
  interface CanvasValueContext {
    documents: DisplayProps['documents']
    users?: DisplayProps['users']
    referenceValues?: DisplayProps['referenceValues']
    referenceAccess?: DisplayProps['referenceAccess']
    linkOptions?: EditorProps['documents']
    loadReferenceTarget?: EditorProps['loadReferenceTarget']
  }

  let {
    sectionId,
    objects,
    height,
    canWrite,
    loading = false,
    pointers = [],
    selections = [],
    people = [],
    views = [],
    onview,
    onopenuser,
    onselection,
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
    onblockend,
    onenter,
    linkForm,
    values = { documents: [] },
    onvalue,
    onrename,
    onimagefit,
    onlinklayout,
    nextStyle,
    onstyle,
    blockContent,
    inView = false,
    oninsert,
    onpastefiles,
    onpastelink,
    selectRequest = null,
  }: Props = $props()

  const uid = $props.id()
  const insertTriggerId = `${uid}-insert`
  const insertMenuId = `${uid}-insert-menu`
  /** FR-CANVAS-173: the key of Insert, after "Add an object from a page". */
  const INSERT_KEY = '8'
  const BLOCK_ICONS: Record<CanvasBlockKind, IconName> = {
    image: 'image',
    link: 'link',
    table: 'table',
    checklist: 'checklist',
    view: 'block-view',
    list: 'list',
    dict: 'dict',
  }
  // The trigger opens the menu with the browser's own command where it can.
  const insertTriggerAttributes: Record<string, string> = INVOKERS
    ? { commandfor: insertMenuId, command: 'toggle-popover' }
    : POPOVER
      ? { popovertarget: insertMenuId }
      : {}
  const FOCUSGROUP_ATTRIBUTES: Record<string, string> = {
    focusgroup: 'menu nomemory',
  }

  const TOOLS: Array<{ tool: Tool; label: string; key: string; digit?: string }> =
    [
      { tool: 'hand', label: 'Hand (panning tool)', key: 'h' },
      { tool: 'select', label: 'Selection', key: 'v', digit: '1' },
      { tool: 'rectangle', label: 'Rectangle', key: 'r', digit: '2' },
      { tool: 'diamond', label: 'Diamond', key: 'd', digit: '3' },
      { tool: 'ellipse', label: 'Ellipse', key: 'o', digit: '4' },
      { tool: 'arrow', label: 'Arrow', key: 'a', digit: '5' },
      { tool: 'text', label: 'Text', key: 't', digit: '6' },
    ]
  /** FR-CANVAS-170: the key of "Add an object from a page", after the tools. */
  const ADD_PAGE_KEY = '7'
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
  /** One choice of a style property, and the icon that draws what it does. */
  type Choice = { value: string; label: string; icon?: IconName }
  // FR-CANVAS-158, FR-CANVAS-160: no border first, as no background is.
  const STROKE_STYLES: ReadonlyArray<
    Choice & { value: CanvasValues['stroke_style'] }
  > = [
    { value: 'none', label: 'No border', icon: 'border-none' },
    { value: 'solid', label: 'Solid border', icon: 'border-solid' },
    { value: 'dashed', label: 'Dashed border', icon: 'border-dashed' },
    { value: 'dotted', label: 'Dotted border', icon: 'border-dotted' },
  ]
  const CORNERS: ReadonlyArray<Choice> = [
    { value: 'round', label: 'Rounded corners', icon: 'corner-round' },
    { value: 'sharp', label: 'Straight corners', icon: 'corner-sharp' },
  ]
  const TEXT_ALIGNS: ReadonlyArray<Choice> = [
    { value: 'left', label: 'Align text left' },
    { value: 'center', label: 'Align text centre' },
    { value: 'right', label: 'Align text right' },
  ]
  const TEXT_VALIGNS: ReadonlyArray<Choice> = [
    { value: 'top', label: 'Align text top' },
    { value: 'middle', label: 'Align text middle' },
    { value: 'bottom', label: 'Align text bottom' },
  ]
  // FR-CANVAS-196: an image object's fit, as its image offers it.
  const IMAGE_FITS: ReadonlyArray<Choice & { value: CanvasImageFit }> =
    CANVAS_IMAGE_FITS.map((choice) => ({
      ...choice,
      icon: `image-${choice.value}` as const,
    }))
  // FR-CANVAS-195: a link object's card layout, as its card offers it
  // (FR-LINK-042).
  const LINK_LAYOUTS: ReadonlyArray<Choice & { value: 'side' | 'stacked' }> = [
    { value: 'side', label: 'Image beside text', icon: 'layout-side' },
    { value: 'stacked', label: 'Image on top', icon: 'layout-stacked' },
  ]
  const ALIGN = { left: 'flex-start', center: 'center', right: 'flex-end' }
  const VALIGN = { top: 'flex-start', middle: 'center', bottom: 'flex-end' }
  // FR-CANVAS-146: the stroke offers every ink; the background also none.
  const STROKE_CHOICES: ReadonlyArray<{ name: CanvasInk; label: string }> =
    CANVAS_INKS
  const FILL_CHOICES: ReadonlyArray<{
    name: CanvasInk | 'transparent'
    label: string
  }> = [{ name: 'transparent', label: 'None' }, ...CANVAS_INKS]
  const GRID = 20
  const DRAG_THRESHOLD = 3
  // Screen pixels a stretch needs before it offers a dot to pull out.
  const MIDPOINT_ROOM = 36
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
        arrows: Array<{ id: DocumentId; points: Point[] }>
        moved: boolean
      }
    | {
        kind: 'arrow'
        from: DocumentId
        anchor: CanvasAnchor | null
        start: Point
        current: Point
        target: Attachment | null
        moved: boolean
      }
    | {
        // FR-CANVAS-102: one end of a selected arrow moved elsewhere.
        kind: 'end'
        id: DocumentId
        end: 'start' | 'end'
        fixed: DocumentId
        start: Point
        current: Point
        target: Attachment | null
        moved: boolean
      }
    | {
        kind: 'point'
        id: DocumentId
        index: number
        points: Point[]
        start: Point
        moved: boolean
      }
    | {
        kind: 'resize'
        handle: CanvasHandle
        start: Point
        bounds: Rect
        // FR-CANVAS-177: a block object has a smallest size of its own, and
        // FR-CANVAS-200 a scale a corner multiplies.
        origins: Array<{ id: DocumentId; block: boolean; scale: number } & Rect>
      }
    | { kind: 'height'; startY: number; origin: number }
    | {
        // FR-CANVAS-151: two fingers scroll and zoom the view.
        kind: 'pinch'
        ids: [number, number]
        origin: Viewport
        mid: Point
        distance: number
      }

  let surface = $state<HTMLDivElement | null>(null)
  let tool = $state<Tool>('select')
  let selection = $state<DocumentId[]>([])
  let viewport = $state<Viewport>({ x: 0, y: 0, zoom: 1 })
  let gesture = $state<Gesture | null>(null)
  let drafts = $state<Record<string, Draft>>({})
  let slot = $state<HTMLDivElement | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  // FR-CANVAS-100: where the property editor was opened, inside the canvas.
  // FR-CANVAS-148: `dot` is the dot the menu was opened on, if any: its
  // arrow, its place in the path, and where it was.
  let menu = $state<
    | (Point & {
        view: 'menu' | 'properties'
        dot?: { arrow: DocumentId; index: number; at: Point }
      })
    | null
  >(null)
  let panelTab = $state<'style' | 'text' | 'image' | 'link' | 'data'>('style')
  let holdStart: Point | null = null
  let animating = false
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  /** The fingers on the canvas, where each one is in the surface's pixels. */
  const touches = new Map<number, Point>()
  /** What was selected before the first finger touched, to go back to. */
  let touchSelection: DocumentId[] = []
  let ghosts = $state<Array<{ key: number } & Partial<CanvasValues>>>([])
  let editing = $state<{
    id: DocumentId
    value: string
    titlePrefix?: string
  } | null>(null)
  let expanded = $state(false)
  // FR-CANVAS-131: the object whose typed value is being edited.
  let editingValue = $state<DocumentId | null>(null)
  // FR-CANVAS-208: writers can collapse the "Next object" style panel while
  // keeping their active drawing tool.
  let nextPanelCollapsed = $state(false)
  let panelEl = $state<HTMLDivElement | null>(null)
  let menuEl = $state<HTMLDivElement | null>(null)
  // FR-CANVAS-215: brief non-blocking feedback when dropping an arrow on empty space.
  let feedback = $state<string | null>(null)
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null
  // FR-CANVAS-214: monotonic counter to cancel stale async text-tool auto-edit.
  let createGeneration = 0
  let destroyed = false
  // FR-CANVAS-189: ProseMirror's captureKeyDown always calls preventDefault()
  // on Escape even when no editor popup was open. Track those plain Escapes
  // during capture so handleContentKeydown can still return focus to canvas.
  const prosemirrorPlainEscapes = new WeakSet<KeyboardEvent>()
  const RICH_TEXT_POPUP_SELECTOR =
    '.slash-picker, .mention-picker, .reference-picker, .rich-text-link-popup, .rich-text-link-panel, .rich-text-aligns, .rich-text-colors'
  let spaceHeld = $state(false)
  let heightDraft = $state<number | null>(null)
  // FR-CANVAS-099: where the arrow tool hovers, to show the points there.
  let hover = $state<{ at: Point; target: Attachment | null } | null>(null)
  // FR-CANVAS-167: the next object's style, as the app remembers it; a
  // canvas given none keeps its own while it is shown.
  let ownStyle = $state<Style>(readCanvasStyle(null))
  const style = $derived(nextStyle ?? ownStyle)
  let ghostKey = 0
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null
  let pointerSentAt = 0
  let pointerTimer: ReturnType<typeof setTimeout> | null = null
  // NFR-CANVAS-003: cached drawing surface bounds, refreshed on gesture start
  // and ResizeObserver and invalidated on scroll, resize, and full-screen
  // transitions so continuous pointermove events never force layout reflows.
  let surfaceRect: DOMRect | null = null
  // NFR-CANVAS-002: latest coalesced pointermove sample and active rAF handle.
  interface PointerMoveSample {
    clientX: number
    clientY: number
    pointerId: number
    pointerType: string
    shiftKey: boolean
  }
  let pendingMove: PointerMoveSample | null = null
  let moveFrameId: number | null = null
  // FR-CANVAS-064: the size of the view, and when this viewer's view was
  // last published.
  let viewSize = $state({ width: 0, height: 0 })
  let viewSentAt = 0
  let viewTimer: ReturnType<typeof setTimeout> | null = null
  let viewSent = ''
  // FR-CANVAS-065: the person being followed, by name as presence lists them.
  let following = $state<string | null>(null)
  // FR-CANVAS-173: the Insert menu, its button, whether it is open, and
  // whether opening it moves the focus into it (a keyboard open does).
  let insertMenu = $state<HTMLDivElement | null>(null)
  let insertTrigger = $state<HTMLButtonElement | null>(null)
  let insertOpen = $state(false)
  let insertEnter = false
  let insertFromKey = false
  // FR-CANVAS-176: a coarse pointer gets a taller top bar on block objects.
  let coarse = $state(false)
  const barHeight = $derived(canvasBlockBarHeight(coarse))

  $effect(() => {
    const query = window.matchMedia?.('(pointer: coarse)')
    if (!query) return
    coarse = query.matches
    const update = () => (coarse = query.matches)
    query.addEventListener?.('change', update)
    return () => query.removeEventListener?.('change', update)
  })

  // FR-CANVAS-173: select what the app made for this canvas once it is drawn.
  $effect(() => {
    const request = selectRequest
    if (!request || takenSelections.get(sectionId) === request.key) return
    const drawn = new Set<string>(objects.map((object) => object.id))
    // FR-CANVAS-194: a link waits for the objects it names, but not for one
    // that never comes, and centres them once the view has a size.
    const ready = request.ids.every((id) => drawn.has(id))
    if (!ready && !(request.reveal && !loading)) return
    if (request.reveal && (viewSize.width === 0 || viewSize.height === 0)) {
      return
    }
    untrack(() => {
      takenSelections.set(sectionId, request.key)
      tool = 'select'
      menu = null
      const picked = request.ids.filter((id) => drawn.has(id))
      selection = withGroups(objects, picked)
      if (request.reveal) {
        revealSelection()
        return
      }
      // FR-CANVAS-213: when a writer inserts a new empty Link block object,
      // focus its URL input immediately so typing enters the address instead
      // of triggering canvas tool shortcuts.
      if (canWrite && !inView && picked.length === 1) {
        const created = objects.find((object) => object.id === picked[0])
        if (created?.block?.type === 'link' && created.block.link === null) {
          const targetId = created.id
          void tick().then(() => {
            if (!destroyed) focusLinkAddressInput(targetId)
          })
        }
      }
    })
  })

  /**
   * FR-CANVAS-194: centre the view on the selection, zooming out until it
   * fits, and focus the canvas. The selection is reported first, so the
   * focus keeps it in the address (FR-CANVAS-193).
   */
  function revealSelection(): void {
    const ids = [...selection]
    reportedSelection = ids.join(',')
    onselection?.(ids)
    const bounds = boundsOf(selectedShapes.length > 0 ? selectedShapes : selected)
    // The objects are shown below the toolbar, not under it.
    const toolbar = root?.querySelector<HTMLElement>('.canvas-toolbar')
    const covered = toolbar ? toolbar.offsetTop + toolbar.offsetHeight : 0
    if (bounds) {
      moveView(revealViewport(viewport, bounds, viewSize, 32, covered))
    }
    surface?.focus({ preventScroll: true })
  }

  // FR-CANVAS-173: the menu's state follows the popover's, and a keyboard
  // open moves the focus to its first item.
  $effect(() => {
    const node = insertMenu
    if (!node) return
    const toggled = (event: Event) => {
      const open = (event as Event & { newState?: string }).newState === 'open'
      insertOpen = open
      if (!open) return
      placeInsertMenu()
      if (insertEnter) insertItems()[0]?.focus({ preventScroll: true })
      insertEnter = false
    }
    node.addEventListener('toggle', toggled)
    return () => node.removeEventListener('toggle', toggled)
  })

  // Without popovers, a press outside the open menu closes it.
  $effect(() => {
    if (POPOVER || !insertOpen) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (insertMenu?.contains(target) || insertTrigger?.contains(target)) return
      insertOpen = false
    }
    window.addEventListener('pointerdown', outside, true)
    return () => window.removeEventListener('pointerdown', outside, true)
  })

  $effect.pre(() => {
    viewport = viewports.get(sectionId) ?? { x: 0, y: 0, zoom: 1 }
  })

  $effect(() => {
    void expanded
    invalidateSurfaceRect()
  })

  // FR-CANVAS-074: when the view changes size (full screen in and out, and
  // every frame of its animation, or the page getting wider) the point at
  // its centre stays there. Dragging the bottom edge keeps the top instead.
  // NFR-CANVAS-003: invalidate cached surface bounds on scroll or window resize
  // and refresh on ResizeObserver so pointermove avoids forced reflows.
  $effect(() => {
    const node = surface
    invalidateSurfaceRect()
    if (!node) return
    let size = { width: node.clientWidth, height: node.clientHeight }
    viewSize = size
    const onScrollOrResize = () => {
      invalidateSurfaceRect()
    }
    window.addEventListener('scroll', onScrollOrResize, {
      capture: true,
      passive: true,
    })
    window.addEventListener('resize', onScrollOrResize, { passive: true })
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (destroyed) return
        surfaceRect = node.getBoundingClientRect()
        const next = { width: node.clientWidth, height: node.clientHeight }
        if (next.width === size.width && next.height === size.height) return
        const from = size
        size = next
        viewSize = next
        // A surface that was hidden has no centre to keep.
        if (from.width === 0 || from.height === 0) return
        if (gesture?.kind === 'height') return
        setViewport(recenter(viewport, from, next))
      })
      observer.observe(node)
    }
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
      observer?.disconnect()
      invalidateSurfaceRect()
    }
  })

  // FR-CANVAS-216: on a narrow viewport, scale an overflowing diagram on
  // first display so shapes are not clipped off-right; desktop 100% framing
  // stays untouched and any saved/user viewport in `viewports` wins.
  $effect(() => {
    if (destroyed || loading || selectRequest?.reveal) return
    if (viewSize.width <= 0 || viewSize.width > 640 || viewSize.height <= 0) {
      return
    }
    if (viewports.has(sectionId)) return
    const shapes = objects.filter((object) => object.shape !== 'arrow')
    const bounds = boundsOf(shapes)
    if (!bounds) return
    if (
      bounds.x >= 0 &&
      bounds.x + bounds.width <= viewSize.width &&
      bounds.width <= viewSize.width - 32
    ) {
      return
    }
    untrack(() => {
      const toolbar = root?.querySelector<HTMLElement>('.canvas-toolbar')
      const covered = toolbar ? toolbar.offsetTop + toolbar.offsetHeight + 8 : 56
      setViewport(
        revealViewport({ x: 0, y: 0, zoom: 1 }, bounds, viewSize, 16, covered),
      )
    })
  })

  function setViewport(next: Viewport): void {
    viewport = next
    viewports.set(sectionId, next)
  }

  /** FR-CANVAS-066: the viewer moves the view, and stops following. */
  function moveView(next: Viewport): void {
    following = null
    setViewport(next)
  }

  // FR-CANVAS-064: the others can see, and follow, where this viewer looks.
  $effect(() => {
    const size = viewSize
    if (size.width === 0 || size.height === 0) return
    const view = viewOf(viewport, size)
    untrack(() => publishView(view))
  })

  function publishView(view: { x: number; y: number; zoom: number }): void {
    if (!onview) return
    const send = () => {
      viewTimer = null
      const key = `${view.x},${view.y},${view.zoom}`
      if (key === viewSent) return
      viewSent = key
      viewSentAt = Date.now()
      onview?.(view)
    }
    if (viewTimer) clearTimeout(viewTimer)
    const wait = 50 - (Date.now() - viewSentAt)
    // The last view of a burst is sent too, a moment later.
    if (wait <= 0) send()
    else viewTimer = setTimeout(send, wait)
  }

  // FR-CANVAS-065: the view of the person followed, while it is known.
  const followed = $derived(
    following === null
      ? null
      : (views.find((view) => view.name.toLowerCase() === following) ?? null),
  )
  $effect(() => {
    if (following === null) return
    const view = followed
    // FR-CANVAS-066: they left this canvas, so there is nothing to follow.
    if (!view) {
      untrack(() => (following = null))
      return
    }
    const size = viewSize
    untrack(() => setViewport(followViewport(view, size)))
  })

  /** FR-CANVAS-065, FR-CANVAS-066: pick a person to follow, or stop. */
  function pickPerson(person: AwarenessPresence): void {
    const key = person.name.toLowerCase()
    if (following === key) {
      following = null
      return
    }
    if (!views.some((view) => view.name.toLowerCase() === key)) return
    following = key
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
  const outlines = $derived(
    new Map(
      shown
        .filter((object) => object.shape !== 'arrow')
        .map((object) => [object.id as string, object]),
    ),
  )
  // FR-CANVAS-090, FR-CANVAS-098, NFR-CANVAS-004: the route each arrow draws
  // between its two objects. A route is worked out again only when what it
  // depends on changes, using structural comparison instead of JSON
  // serialization so a drag reroutes only affected arrows with zero hit-path
  // allocation.
  interface CachedEndDeps {
    shape: CanvasShape
    x: number
    y: number
    width: number
    height: number
  }
  interface ArrowRouteDeps {
    start: CachedEndDeps | null
    end: CachedEndDeps | null
    startAnchor: CanvasAnchor | null
    endAnchor: CanvasAnchor | null
    points: readonly Point[]
  }
  function sameEndDeps(
    prev: CachedEndDeps | null,
    next: CanvasObject | undefined,
  ): boolean {
    if (!prev) return !next
    if (!next) return false
    return (
      prev.shape === next.shape &&
      prev.x === next.x &&
      prev.y === next.y &&
      prev.width === next.width &&
      prev.height === next.height
    )
  }
  function sameRoutePoints(
    prev: readonly Point[],
    next: readonly Point[],
  ): boolean {
    if (prev === next) return true
    if (prev.length !== next.length) return false
    for (let index = 0; index < prev.length; index += 1) {
      if (
        prev[index]?.x !== next[index]?.x ||
        prev[index]?.y !== next[index]?.y
      ) {
        return false
      }
    }
    return true
  }
  function sameArrowRouteDeps(
    prev: ArrowRouteDeps,
    start: CanvasObject | undefined,
    end: CanvasObject | undefined,
    object: CanvasObject,
  ): boolean {
    return (
      prev.startAnchor === object.start_anchor &&
      prev.endAnchor === object.end_anchor &&
      sameEndDeps(prev.start, start) &&
      sameEndDeps(prev.end, end) &&
      sameRoutePoints(prev.points, object.points)
    )
  }
  function snapshotEndDeps(
    end: CanvasObject | undefined,
  ): CachedEndDeps | null {
    return end
      ? {
          shape: end.shape,
          x: end.x,
          y: end.y,
          width: end.width,
          height: end.height,
        }
      : null
  }
  const routeCache = new Map<
    string,
    { deps: ArrowRouteDeps; route: ArrowRoute | null }
  >()
  const routes = $derived.by(() => {
    const lines = new Map<string, ArrowRoute>()
    const seen = new Set<string>()
    for (const object of shown) {
      if (object.shape !== 'arrow') continue
      seen.add(object.id)
      const start = object.start ? outlines.get(object.start) : undefined
      const end = object.end ? outlines.get(object.end) : undefined
      let cached = routeCache.get(object.id)
      if (!cached || !sameArrowRouteDeps(cached.deps, start, end, object)) {
        cached = {
          deps: {
            start: snapshotEndDeps(start),
            end: snapshotEndDeps(end),
            startAnchor: object.start_anchor,
            endAnchor: object.end_anchor,
            points: object.points.map((point) => ({ x: point.x, y: point.y })),
          },
          route: arrowRoute(object, outlines),
        }
        routeCache.set(object.id, cached)
      }
      if (cached.route) lines.set(object.id, cached.route)
    }
    for (const id of routeCache.keys()) {
      if (!seen.has(id)) routeCache.delete(id)
    }
    return lines
  })
  const paths = $derived(
    new Map([...routes].map(([id, route]) => [id, route.path])),
  )
  const selectedShapes = $derived(
    selected.filter((object) => object.shape !== 'arrow'),
  )
  const selectionBounds = $derived(boundsOf(selectedShapes))
  const single = $derived(selected.length === 1 ? (selected[0] ?? null) : null)
  const editedArrow = $derived(
    canWrite && single?.shape === 'arrow' ? single : null,
  )
  const shapeTool = $derived(
    tool !== 'hand' && tool !== 'select' && tool !== 'arrow',
  )
  const menuOpen = $derived(
    menu?.view === 'properties' && canWrite && selected.length > 0,
  )
  // FR-CANVAS-148: the dot the menu was opened on, while it is still that
  // arrow's dot where it was; a change from elsewhere or another selection
  // takes the action away rather than aim it at another dot.
  const menuDot = $derived.by(() => {
    const dot = menu?.dot
    if (!dot || editedArrow?.id !== dot.arrow) return null
    const point = editedArrow.points[dot.index]
    return point && point.x === dot.at.x && point.y === dot.at.y
      ? dot.index
      : null
  })
  // FR-CANVAS-101: the menu of things to do with the selection.
  const actionsOpen = $derived(
    menu?.view === 'menu' && canWrite && selected.length > 0,
  )
  const canGroup = $derived(
    selected.length > 1 &&
      !(
        selected[0]?.group != null &&
        selected.every((object) => object.group === selected[0]?.group)
      ),
  )
  const canUngroup = $derived(selected.some((object) => object.group !== null))
  // FR-CANVAS-217: distinguish a permanent group from a temporary multi-selection.
  const selectedGroup = $derived(
    selected.length > 1 &&
      selected[0]?.group != null &&
      selected.every((object) => object.group === selected[0]?.group),
  )
  const panelTitle = $derived(
    !menuOpen
      ? 'Next object'
      : selected.length > 1
        ? `${selected.length} objects`
        : single?.block
          ? CANVAS_BLOCK_LABELS[single.block.type]
          : (single?.shape ?? '').replace(/^./, (letter) =>
              letter.toUpperCase(),
            ),
  )
  const onlyArrows = $derived(
    menuOpen ? selectedShapes.length === 0 : tool === 'arrow',
  )
  // FR-CANVAS-209: text has only stroke colour in Style; only rectangles and
  // block objects have corners.
  const onlyText = $derived(
    menuOpen
      ? selected.length > 0 && selected.every((object) => object.shape === 'text')
      : tool === 'text',
  )
  const hasCorners = $derived(
    menuOpen
      ? selected.some(
          (object) => object.shape === 'rectangle' || object.shape === 'block',
        )
      : tool === 'rectangle',
  )
  // FR-CANVAS-195: block objects have no text of their own to align.
  const onlyBlocks = $derived(
    menuOpen && selected.length > 0 && selected.every(isBlockObject),
  )
  // FR-CANVAS-195, FR-CANVAS-196: one image object's fit, where it may be
  // changed.
  const panelImage = $derived.by(() => {
    const block = menuOpen && onimagefit && single ? single.block : null
    return block?.type === 'image' && single
      ? { id: single.id, fit: canvasImageFit(block) }
      : null
  })
  // FR-CANVAS-195: one link object's card layout, the stored one or the one
  // its box suits (FR-CANVAS-180), where it may be changed.
  const panelLink = $derived.by(() => {
    const block = menuOpen && onlinklayout && single ? single.block : null
    if (block?.type !== 'link' || !block.link || !single) return null
    const box = blockContentBox(single)
    return {
      id: single.id,
      link: block.link,
      layout: canvasLinkLayout(block.link, box.width, box.height),
    }
  })
  // FR-CANVAS-201: one block object's scale, which may be set back to 100%.
  const panelScale = $derived(
    menuOpen && single && isBlockObject(single)
      ? {
          scale: single.scale,
          fixed: single.scale === 1 || isLocked(single, 'scale'),
        }
      : null,
  )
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
      (CANVAS_ANCHOR_REACH * 3) / viewport.zoom,
    )
    return near ? { object: near.object, active: null } : null
  })
  const panning = $derived(tool === 'hand' || spaceHeld)
  const panelStyle = $derived(
    // A shape first: the border an arrow shows is always a line
    // (FR-CANVAS-165), so it would hide a None the shapes have.
    menuOpen && selected[0] ? ((selectedShapes[0] ?? selected[0]) as Style) : style,
  )
  // FR-CANVAS-195: the alignment shown is a shape's with text, not a block
  // object's, which the alignment does not change.
  const textStyle = $derived(
    menuOpen
      ? ((selectedShapes.find((object) => !isBlockObject(object)) ??
          panelStyle) as Style)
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

  // FR-CANVAS-062: the others see what this viewer has selected.
  let reportedSelection = ''
  $effect(() => {
    const ids = [...selection]
    const key = ids.join(',')
    if (key === reportedSelection) return
    reportedSelection = key
    untrack(() => onselection?.(ids))
  })

  onDestroy(() => {
    destroyed = true
    cancelPendingMoveFrame()
    pendingMove = null
    invalidateSurfaceRect()
    if (holdTimer) clearTimeout(holdTimer)
    if (feedbackTimer) clearTimeout(feedbackTimer)
    flushNudge()
    if (pointerTimer) clearTimeout(pointerTimer)
    onpointer?.(null)
    if (reportedSelection !== '') onselection?.([])
    if (viewTimer) clearTimeout(viewTimer)
    if (viewSent !== '') onview?.(null)
  })

  function showFeedback(message: string): void {
    feedback = message
    if (feedbackTimer) clearTimeout(feedbackTimer)
    feedbackTimer = setTimeout(() => {
      feedbackTimer = null
      if (!destroyed) feedback = null
    }, 2200)
  }

  function isLocked(object: CanvasObject, property: CanvasProperty): boolean {
    return object.locked.includes(property)
  }

  function invalidateSurfaceRect(): void {
    surfaceRect = null
  }

  function refreshSurfaceRect(): DOMRect | null {
    surfaceRect = surface ? surface.getBoundingClientRect() : null
    return surfaceRect
  }

  function readSurfaceRect(): DOMRect | null {
    if (surfaceRect) return surfaceRect
    return refreshSurfaceRect()
  }

  function screenPoint(event: { clientX: number; clientY: number }): Point {
    const rect = readSurfaceRect()
    return {
      x: event.clientX - (rect?.left ?? 0),
      y: event.clientY - (rect?.top ?? 0),
    }
  }

  function canvasPoint(event: { clientX: number; clientY: number }): Point {
    return toCanvasPoint(viewport, screenPoint(event))
  }

  function objectAt(point: Point): CanvasObject | null {
    return canvasObjectAt(shown, point, paths, 6 / viewport.zoom)
  }

  /**
   * FR-CANVAS-176: the content of a block object an event is in, when it
   * goes to the block's own controls: only with the selection tool, and only
   * where that block is the topmost object and below its top bar, by the
   * same measure the bar is drawn with.
   */
  function blockContentAt(event: {
    target: EventTarget | null
    clientX: number
    clientY: number
  }): HTMLElement | null {
    const content =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-canvas-block-content]')
        : null
    if (!content || !surface?.contains(content)) return null
    if (tool !== 'select' || spaceHeld) return null
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (!hit || hit.id !== content.dataset.canvasBlockContent) return null
    return inCanvasBlockContent(hit, point, barHeight) ? content : null
  }

  /** The block content a focused element is in, if any (FR-CANVAS-189). */
  function focusedBlockContent(target: EventTarget | null): HTMLElement | null {
    const content =
      target instanceof Element
        ? target.closest<HTMLElement>('[data-canvas-block-content]')
        : null
    return content && surface?.contains(content) ? content : null
  }

  /**
   * Whether a wheel turn over `target` scrolls something inside the block
   * content, up to and including the content itself.
   */
  function scrollsInside(
    target: EventTarget | null,
    content: HTMLElement,
    event: WheelEvent,
  ): boolean {
    for (
      let node = target instanceof Element ? target : null;
      node;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node)
      const down =
        /(auto|scroll)/.test(style.overflowY) &&
        ((event.deltaY > 0 &&
          node.scrollTop + node.clientHeight < node.scrollHeight - 1) ||
          (event.deltaY < 0 && node.scrollTop > 0))
      const across =
        /(auto|scroll)/.test(style.overflowX) &&
        ((event.deltaX > 0 &&
          node.scrollLeft + node.clientWidth < node.scrollWidth - 1) ||
          (event.deltaX < 0 && node.scrollLeft > 0))
      if (down || across) return true
      if (node === content) break
    }
    return false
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
      ...blockContentBox(object),
      // FR-CANVAS-200: the content is drawn enlarged by its scale too.
      zoom: viewport.zoom * object.scale,
      selected: selection.includes(object.id),
    }
  }

  /**
   * FR-CANVAS-175, FR-CANVAS-200: a block object's content box below its top
   * bar, in the units it is laid out in before its scale enlarges it.
   */
  function blockContentBox(object: CanvasObject): {
    width: number
    height: number
  } {
    const height = object.height / object.scale
    return {
      width: object.width / object.scale,
      height: Math.max(0, height - Math.min(barHeight, height)),
    }
  }

  /** FR-CANVAS-175, FR-CANVAS-191: the title in a block object's top bar. */
  function blockTitle(object: CanvasObject, block: CanvasBlockValue): string {
    return canvasBlockTitle(object, block, linkLabel)
  }

  /**
   * FR-CANVAS-191: whether the viewer may rename a block object from its top
   * bar: a list or a dictionary in its own document, anything else in its
   * text.
   */
  function canRename(object: CanvasObject | null): boolean {
    if (!canWrite || !object?.block) return false
    if (canvasBlockNamedApart(object.block)) {
      return !!onrename && !isLocked(object, 'shape')
    }
    return !isLocked(object, 'text') && object.textValue === undefined
  }

  /** Move the focus to the first control in a block object's content. */
  function focusBlockContent(id: DocumentId): boolean {
    const content = surface?.querySelector<HTMLElement>(
      `[data-canvas-block-content="${CSS.escape(id)}"]`,
    )
    const first = content?.querySelector<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
    )
    if (!first) return false
    first.focus({ preventScroll: true })
    return true
  }

  /** FR-CANVAS-213: focus a newly inserted Link object's URL input. */
  function focusLinkAddressInput(id: DocumentId): boolean {
    const content = surface?.querySelector<HTMLElement>(
      `[data-canvas-block-content="${CSS.escape(id)}"]`,
    )
    const input = content?.querySelector<HTMLInputElement>(
      'input[type="url"]:not([disabled])',
    )
    if (input) {
      input.focus({ preventScroll: true })
      return true
    }
    return focusBlockContent(id)
  }

  /**
   * FR-CANVAS-096, FR-CANVAS-217: place each connector dot outside its
   * connection point, pushing diagonal anchors of small ellipses past the
   * selection frame corner so they never collide with corner resize handles.
   */
  function connectorStyle(
    object: CanvasObject,
    anchor: CanvasAnchor,
    bounds: Rect,
  ): { left: string; top: string } {
    const at = anchorPoint(object, anchor)
    const facing = anchorFacing(anchor)
    let x = at.x - bounds.x
    let y = at.y - bounds.y
    if (object.shape === 'ellipse' && facing.x !== 0 && facing.y !== 0) {
      const reach = 20 / viewport.zoom
      const handleX =
        facing.x > 0 ? bounds.width + 4 / viewport.zoom : -4 / viewport.zoom
      const handleY =
        facing.y > 0 ? bounds.height + 4 / viewport.zoom : -4 / viewport.zoom
      const naiveX = x + facing.x * reach
      const naiveY = y + facing.y * reach
      const distScreen =
        Math.hypot(naiveX - handleX, naiveY - handleY) * viewport.zoom
      if (distScreen < 26) {
        x = facing.x > 0 ? bounds.width : 0
        y = facing.y > 0 ? bounds.height : 0
      }
    }
    return {
      left: `calc(${x}px + ${facing.x} * var(--reach) - var(--handle) / 2)`,
      top: `calc(${y}px + ${facing.y} * var(--reach) - var(--handle) / 2)`,
    }
  }

  /**
   * FR-CANVAS-099: what an arrow end at a point would be attached to: the
   * connection point within reach, or else the shape under the point.
   * `exclude` is the shape at the arrow's other end.
   */
  function attachAt(point: Point, exclude: DocumentId | null): Attachment | null {
    const shapes = shown.filter(
      (object) => object.shape !== 'arrow' && object.id !== exclude,
    )
    const near = nearestAnchor(
      shapes,
      point,
      CANVAS_ANCHOR_REACH / viewport.zoom,
    )
    if (near) return { id: near.object.id, anchor: near.anchor }
    const over = canvasObjectAt(shapes, point)
    return over ? { id: over.id, anchor: null } : null
  }

  // FR-CANVAS-110: an object of a group brings its group with it.
  function grouped(ids: readonly DocumentId[]): DocumentId[] {
    return withGroups(shown, ids)
  }

  function chooseTool(next: Tool): void {
    if (next !== 'hand' && next !== 'select' && !canWrite) return
    cancelPendingMoveFrame()
    pendingMove = null
    createGeneration += 1
    if (editing) commitEditing()
    menu = null
    editingValue = null
    tool = next
    hover = null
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

  // FR-CANVAS-030, FR-CANVAS-214: a new object is shown at once and listed
  // when its document exists; if the writer switched tools, started another
  // gesture, or left the canvas while creation was in flight, do not clobber
  // tool/selection or activate the text editor.
  async function create(
    values: CanvasObjectInit,
    edit = false,
  ): Promise<void> {
    const gen = (createGeneration += 1)
    const ghost = { key: (ghostKey += 1), ...values }
    if (values.shape !== 'arrow') ghosts = [...ghosts, ghost]
    tool = 'select'
    const id = await oncreate(values)
    if (destroyed) return
    ghosts = ghosts.filter((entry) => entry.key !== ghost.key)
    if (!id) return
    const focusLeftCanvas =
      typeof document !== 'undefined' &&
      document.activeElement !== null &&
      document.activeElement !== document.body &&
      !root?.contains(document.activeElement)
    const cancelled = () =>
      destroyed ||
      gen !== createGeneration ||
      tool !== 'select' ||
      gesture !== null ||
      menu !== null ||
      editing !== null ||
      editingValue !== null ||
      (edit && focusLeftCanvas)
    if (cancelled()) {
      if (edit && values.shape === 'text' && (values.text ?? '').trim() === '') {
        onremove([id])
      }
      return
    }
    selection = [id]
    if (edit) {
      await tick()
      if (cancelled()) {
        if (values.shape === 'text' && (values.text ?? '').trim() === '') {
          selection = selection.filter((entry) => entry !== id)
          onremove([id])
        }
        return
      }
      editing = { id, value: values.text ?? '' }
    }
  }

  function finishDraw(shape: CanvasShape, start: Point, end: Point): void {
    const dragged = rectFromPoints(start, end)
    const tiny =
      dragged.width * viewport.zoom < DRAG_THRESHOLD * 2 &&
      dragged.height * viewport.zoom < DRAG_THRESHOLD * 2
    if (shape === 'text') {
      // FR-CANVAS-161: the panel's alignment, with the point the text is
      // aligned to where the writer clicked.
      const box = fitTextBox(
        { ...start, width: 0, height: 0 },
        { width: 120, height: measureText('').height },
        style.text_align,
        style.text_valign,
      )
      void create(
        {
          shape,
          ...rounded(box),
          stroke: style.stroke,
          fill: 'transparent',
          stroke_width: 0,
          text_align: style.text_align,
          text_valign: style.text_valign,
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
    void create({
      shape,
      ...rounded(rect),
      ...style,
      text: '',
    })
  }

  /**
   * FR-CANVAS-199: when the middle button was last pressed or released on
   * the canvas. Linux pastes its primary selection on a middle click, but on
   * a canvas that click pans (FR-CANVAS-022); it never adds an object.
   */
  let middleButtonAt = Number.NEGATIVE_INFINITY
  const MIDDLE_PASTE_MS = 1000

  /**
   * FR-CANVAS-202: a middle click on the canvas only pans it. Taken in the
   * capture phase, so a link in a block object's content does not open in a
   * new tab and no block's own handler gets the click. An object's text
   * being edited keeps it.
   */
  function handleAuxClick(event: MouseEvent): void {
    if (event.button !== 1) return
    const target = event.target as Element | null
    if (target?.closest?.('.canvas-text-editor')) return
    event.preventDefault()
    event.stopPropagation()
  }

  function handlePointerDown(event: PointerEvent): void {
    if (destroyed) return
    flushPointerMove()
    refreshSurfaceRect()
    if (event.button === 1) middleButtonAt = performance.now()
    const target = event.target as HTMLElement | null
    if (target?.closest('.canvas-text-editor')) return
    // FR-CANVAS-176: a press in a block object's content is its own, but for
    // the middle button, which pans from anywhere (FR-CANVAS-202). A finger
    // there still counts toward two: with another one down, the two scroll
    // and zoom the canvas (FR-CANVAS-151).
    if (event.button !== 1 && blockContentAt(event)) {
      if (event.pointerType !== 'touch') return
      if (event.isPrimary) touches.clear()
      touches.set(event.pointerId, screenPoint(event))
      if (touches.size < 2) touchSelection = selection
      else if (gesture?.kind !== 'pinch') startPinch()
      return
    }
    createGeneration += 1
    flushNudge()
    if (editing) commitEditing()
    menu = null
    editingValue = null
    const screen = screenPoint(event)
    const point = toCanvasPoint(viewport, screen)
    if (event.pointerType === 'touch') {
      // The primary touch is the only finger down: forget any whose lift
      // never reached the canvas.
      if (event.isPrimary) touches.clear()
      touches.set(event.pointerId, screen)
      if (touches.size >= 2) {
        if (gesture?.kind !== 'pinch') startPinch()
        return
      }
      touchSelection = selection
    }
    if (event.pointerType === 'touch' && canWrite) {
      // A long press is the right click of a touch screen.
      if (holdTimer) clearTimeout(holdTimer)
      holdStart = screen
      const heldDot = dotAt(event)
      holdTimer = setTimeout(() => {
        holdTimer = null
        // Any movement ended the wait, so the finger is still where it
        // came down: this is a press, not a drag.
        gesture = null
        drafts = {}
        // FR-CANVAS-148: held on a dot, the menu offers to remove it.
        if (heldDot !== null && editedArrow) {
          openMenu(screen, editedArrow, heldDot)
          return
        }
        const hit = objectAt(point)
        if (hit || inSelectionFrame(point)) openMenu(screen, hit)
      }, 550)
    }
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
    if (tool === 'arrow' && canWrite) {
      // FR-CANVAS-091: an arrow starts on an object, at the connection point
      // within reach if there is one.
      const from = attachAt(point, null)
      if (!from) return
      hover = null
      gesture = {
        kind: 'arrow',
        from: from.id,
        anchor: from.anchor,
        start: point,
        current: point,
        target: null,
        moved: false,
      }
      capture()
      return
    }
    const endHandle = target?.closest<HTMLElement>('[data-canvas-end]')
    if (endHandle && editedArrow) {
      // FR-CANVAS-102: drag an end of the selected arrow somewhere else.
      const end = endHandle.dataset.canvasEnd === 'start' ? 'start' : 'end'
      const fixed = end === 'start' ? editedArrow.end : editedArrow.start
      if (!fixed) return
      gesture = {
        kind: 'end',
        id: editedArrow.id,
        end,
        fixed,
        start: point,
        current: point,
        target: null,
        moved: false,
      }
      capture()
      return
    }
    const dot = target?.closest<HTMLElement>(
      '[data-canvas-point], [data-canvas-midpoint]',
    )
    if (dot && editedArrow) {
      // FR-CANVAS-092: drag a dot of the path, or pull a new one out of
      // the middle of a stretch.
      const points = editedArrow.points.map((entry) => ({ ...entry }))
      let index = Number(dot.dataset.canvasPoint)
      if (dot.dataset.canvasMidpoint !== undefined) {
        index = Number(dot.dataset.canvasMidpoint)
        points.splice(index, 0, { x: point.x, y: point.y })
      }
      gesture = {
        kind: 'point',
        id: editedArrow.id,
        index,
        points,
        start: screen,
        moved: false,
      }
      capture()
      return
    }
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
    const connector = target?.closest<HTMLElement>('[data-canvas-connector]')
    if (connector && canWrite && single && single.shape !== 'arrow') {
      // FR-CANVAS-096: pull an arrow out of a connection point of the shape;
      // it starts at that point.
      const anchor = connector.dataset.canvasConnector as CanvasAnchor
      gesture = {
        kind: 'arrow',
        from: single.id,
        anchor,
        start: point,
        current: point,
        target: null,
        moved: false,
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
        origins: selectedShapes.map((object) => ({
          id: object.id,
          block: object.shape === 'block',
          scale: object.scale,
          x: object.x,
          y: object.y,
          width: object.width,
          height: object.height,
        })),
      }
      capture()
      return
    }
    const hit = objectAt(point)
    if (hit) {
      if (event.shiftKey) {
        const whole = grouped([hit.id])
        selection = selection.includes(hit.id)
          ? selection.filter((id) => !whole.includes(id))
          : [...selection, ...whole.filter((id) => !selection.includes(id))]
        return
      }
      if (!selection.includes(hit.id)) selection = grouped([hit.id])
      if (!canWrite) return
      gesture = {
        kind: 'move',
        start: point,
        moved: false,
        origins: shown
          .filter((object) => selection.includes(object.id))
          .filter((object) => object.shape !== 'arrow')
          .filter((object) => !isLocked(object, 'x') || !isLocked(object, 'y'))
          .map((object) => ({ id: object.id, x: object.x, y: object.y })),
        // The dots of a selected arrow travel with the selection.
        arrows: shown
          .filter((object) => selection.includes(object.id))
          .filter((object) => object.shape === 'arrow')
          .map((object) => ({ id: object.id, points: object.points })),
      }
      capture()
      return
    }
    const add = event.shiftKey ? [...selection] : []
    selection = add
    gesture = { kind: 'marquee', start: point, current: point, add }
    capture()
  }

  function reportPointerPoint(point: Point): void {
    if (!onpointer) return
    const send = () => {
      pointerTimer = null
      pointerSentAt = Date.now()
      onpointer?.({ x: Math.round(point.x), y: Math.round(point.y) })
    }
    if (pointerTimer) clearTimeout(pointerTimer)
    const wait = 50 - (Date.now() - pointerSentAt)
    // The last position of a burst is sent too, a moment later.
    if (wait <= 0) send()
    else pointerTimer = setTimeout(send, wait)
  }

  function leavePointer(): void {
    cancelPendingMoveFrame()
    pendingMove = null
    if (pointerTimer) clearTimeout(pointerTimer)
    pointerTimer = null
    hover = null
    onpointer?.(null)
  }

  /** The point between two fingers, and how far apart they are. */
  function between(a: Point, b: Point): { mid: Point; distance: number } {
    return {
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      distance: Math.hypot(a.x - b.x, a.y - b.y),
    }
  }

  // FR-CANVAS-152: a second finger abandons what the first one started and
  // turns the gesture into scrolling and zooming (FR-CANVAS-151).
  function startPinch(): void {
    const [a, b] = [...touches.entries()]
    if (!a || !b) return
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    drafts = {}
    hover = null
    // The first finger's press may have selected or cleared: undo that too.
    selection = touchSelection
    gesture = {
      kind: 'pinch',
      ids: [a[0], b[0]],
      origin: viewport,
      ...between(a[1], b[1]),
    }
    for (const id of [a[0], b[0]]) {
      try {
        surface?.setPointerCapture(id)
      } catch {
        // A synthetic pointer cannot be captured; the gesture still runs.
      }
    }
  }

  function pinchTo(active: Extract<Gesture, { kind: 'pinch' }>): void {
    const a = touches.get(active.ids[0])
    const b = touches.get(active.ids[1])
    if (!a || !b) return
    const now = between(a, b)
    // Carry the point between the fingers along with them, then zoom
    // about where they are now.
    const carried = {
      ...active.origin,
      x: active.origin.x + now.mid.x - active.mid.x,
      y: active.origin.y + now.mid.y - active.mid.y,
    }
    moveView(
      zoomAt(
        carried,
        now.mid,
        (active.origin.zoom * now.distance) / Math.max(1, active.distance),
      ),
    )
  }

  function cancelPendingMoveFrame(): void {
    if (moveFrameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(moveFrameId)
    }
    moveFrameId = null
  }

  function flushPointerMove(): void {
    cancelPendingMoveFrame()
    const sample = pendingMove
    if (!sample) return
    pendingMove = null
    applyPointerMove(sample)
  }

  // NFR-CANVAS-002: coalesce high-frequency pointermove bursts to at most one
  // animation frame pass per display refresh while preserving multi-finger
  // touch positions and flushing synchronously on pointerup/pointercancel.
  function handlePointerMove(event: PointerEvent): void {
    if (destroyed) return
    if (event.pointerType === 'touch' && touches.has(event.pointerId)) {
      touches.set(event.pointerId, screenPoint(event))
    }
    pendingMove = {
      clientX: event.clientX,
      clientY: event.clientY,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      shiftKey: event.shiftKey,
    }
    if (moveFrameId !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      flushPointerMove()
      return
    }
    moveFrameId = requestAnimationFrame(() => {
      moveFrameId = null
      if (destroyed) {
        pendingMove = null
        return
      }
      flushPointerMove()
    })
  }

  function applyPointerMove(sample: PointerMoveSample): void {
    if (destroyed) return
    const screen = screenPoint(sample)
    if (sample.pointerType === 'touch' && touches.has(sample.pointerId)) {
      touches.set(sample.pointerId, screen)
      if (gesture?.kind === 'pinch') {
        pinchTo(gesture)
        return
      }
    }
    const point = toCanvasPoint(viewport, screen)
    reportPointerPoint(point)
    if (holdTimer && holdStart) {
      if (
        Math.hypot(screen.x - holdStart.x, screen.y - holdStart.y) >
        DRAG_THRESHOLD
      ) {
        clearTimeout(holdTimer)
        holdTimer = null
      }
    }
    const active = gesture
    if (!active && tool === 'arrow' && canWrite) {
      // FR-CANVAS-099: show the points the arrow tool would start from.
      hover = { at: point, target: attachAt(point, null) }
      return
    }
    if (!active || active.kind === 'height' || active.kind === 'pinch') return
    if (active.kind === 'arrow' || active.kind === 'end') {
      // FR-CANVAS-091, FR-CANVAS-102: only a drag makes or moves an arrow.
      if (
        !active.moved &&
        Math.hypot(point.x - active.start.x, point.y - active.start.y) *
          viewport.zoom <
          DRAG_THRESHOLD
      ) {
        return
      }
      active.moved = true
      // FR-CANVAS-099: the end catches on a point within reach.
      active.current = point
      active.target = attachAt(
        point,
        active.kind === 'arrow' ? active.from : active.fixed,
      )
      return
    }
    if (active.kind === 'point') {
      // FR-CANVAS-150: a dot moves, or a faint one becomes a dot, only once
      // the pointer has gone 3 pixels; a click or a tap leaves the path.
      if (
        !active.moved &&
        Math.hypot(screen.x - active.start.x, screen.y - active.start.y) <
          DRAG_THRESHOLD
      ) {
        return
      }
      active.moved = true
      // A drag under way is no long press.
      if (holdTimer) clearTimeout(holdTimer)
      holdTimer = null
      active.points[active.index] = {
        x: roundCanvas(point.x),
        y: roundCanvas(point.y),
      }
      drafts = { ...drafts, [active.id]: { points: [...active.points] } }
      return
    }
    if (active.kind === 'pan') {
      moveView({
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
        selection = grouped([
          ...active.add,
          ...shown
            .filter((object) => !active.add.includes(object.id))
            .filter((object) => {
              if (object.shape !== 'arrow') return rectContains(box, object)
              const bounds = pathBounds(paths.get(object.id) ?? [])
              return bounds !== null && rectContains(box, bounds)
            })
            .map((object) => object.id),
        ])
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
      if (holdTimer) clearTimeout(holdTimer)
      holdTimer = null
      const next = { ...drafts }
      for (const origin of active.origins) {
        next[origin.id] = {
          x: roundCanvas(origin.x + dx),
          y: roundCanvas(origin.y + dy),
        }
      }
      for (const arrow of active.arrows) {
        if (arrow.points.length === 0) continue
        next[arrow.id] = {
          points: arrow.points.map((entry) => ({
            x: roundCanvas(entry.x + dx),
            y: roundCanvas(entry.y + dy),
          })),
        }
      }
      drafts = next
      return
    }
    // FR-CANVAS-200: a corner scales the block objects with the box, which
    // keeps its proportions; a side, or a corner of shapes alone, resizes.
    const blocks = active.origins.filter((origin) => origin.block)
    const scaling = active.handle.length === 2 && blocks.length > 0
    const { box, factor } = scaling
      ? scaleBlockRect(
          active.bounds,
          active.handle,
          dx,
          dy,
          blocks.map((origin) => origin.scale),
        )
      : {
          box: resizeRect(active.bounds, active.handle, dx, dy, sample.shiftKey),
          factor: 1,
        }
    const next = { ...drafts }
    for (const origin of active.origins) {
      const rect = rounded(scaleRectInto(origin, active.bounds, box))
      if (!origin.block) next[origin.id] = rect
      else if (scaling) {
        const scale = Math.round(origin.scale * factor * 10000) / 10000
        next[origin.id] = { ...rect, scale }
      } else {
        // FR-CANVAS-177: a block object stops at its smallest size, at its
        // scale.
        const min = {
          width: CANVAS_BLOCK_MIN_SIZE.width * origin.scale,
          height: CANVAS_BLOCK_MIN_SIZE.height * origin.scale,
        }
        next[origin.id] = atLeastSize(rect, min, active.handle)
      }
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
    flushPointerMove()
    if (event.button === 1) middleButtonAt = performance.now()
    touches.delete(event.pointerId)
    // A third finger lifting leaves the two that scroll and zoom.
    if (gesture?.kind === 'pinch' && !gesture.ids.includes(event.pointerId)) {
      return
    }
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    const active = gesture
    if (!active || active.kind === 'height') return
    gesture = null
    if (surface?.hasPointerCapture?.(event.pointerId)) {
      surface.releasePointerCapture(event.pointerId)
    }
    // FR-CANVAS-152: the finger left on the canvas starts nothing.
    if (active.kind === 'pinch') return
    if (active.kind === 'arrow') {
      if (!active.moved) return
      const to = attachAt(canvasPoint(event), active.from)
      if (!to) {
        // FR-CANVAS-215: brief feedback when an arrow is released on empty space.
        showFeedback('Drop on another shape to connect')
        return
      }
      void create({
        shape: 'arrow',
        start: active.from,
        end: to.id,
        ...(active.anchor ? { start_anchor: active.anchor } : {}),
        ...(to.anchor ? { end_anchor: to.anchor } : {}),
        points: [],
        stroke: style.stroke,
        stroke_width: style.stroke_width,
        // FR-CANVAS-164: a new arrow has a line, whatever shapes get.
        stroke_style: arrowLineStyle(style.stroke_style),
      })
      return
    }
    if (active.kind === 'end') {
      // FR-CANVAS-102, FR-CANVAS-215: released away from any shape, or not
      // dragged at all, the arrow stays. Re-attaching to a different shape
      // clears stale manual waypoints in the same change.
      if (!active.moved) return
      const to = attachAt(canvasPoint(event), active.fixed)
      const arrow = shown.find((object) => object.id === active.id)
      if (!arrow) return
      if (!to) {
        showFeedback('Drop on a shape to attach arrow')
        return
      }
      const changedShape =
        active.end === 'start' ? arrow.start !== to.id : arrow.end !== to.id
      const values: CanvasChange['values'] =
        active.end === 'start'
          ? { start: to.id, start_anchor: to.anchor }
          : { end: to.id, end_anchor: to.anchor }
      if (changedShape && arrow.points.length > 0) values.points = []
      const same =
        active.end === 'start'
          ? arrow.start === to.id && arrow.start_anchor === to.anchor
          : arrow.end === to.id && arrow.end_anchor === to.anchor
      if (!same) onchange([{ id: active.id, values }])
      return
    }
    if (active.kind === 'point') {
      commitDrafts()
      return
    }
    if (active.kind === 'draw') {
      finishDraw(active.shape, active.start, canvasPoint(event))
      return
    }
    if (active.kind === 'move' || active.kind === 'resize') commitDrafts()
  }

  function handlePointerCancel(event: PointerEvent): void {
    flushPointerMove()
    touches.delete(event.pointerId)
    if (gesture?.kind === 'pinch' && !gesture.ids.includes(event.pointerId)) {
      return
    }
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    // The browser took the gesture (a touch scroll): nothing is stored.
    gesture = null
    hover = null
    drafts = {}
  }

  function handleDoubleClick(event: MouseEvent): void {
    flushPointerMove()
    refreshSurfaceRect()
    if (!canWrite || tool !== 'select') return
    const target = event.target as HTMLElement | null
    if (target?.closest('.canvas-text-editor')) return
    // FR-CANVAS-176: a double click in a block object's content is its own.
    if (blockContentAt(event)) return
    // FR-CANVAS-092: a double click takes a dot out of the path. The press
    // that started it captured the pointer, so the clicks reach the canvas
    // rather than the dot: the dot is found by where it is.
    const dot = dotAt(event)
    if (dot !== null) {
      removeDots([dot])
      return
    }
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (hit) {
      // FR-CANVAS-191: on a block object, it is on its top bar: a rename.
      if (hit.shape !== 'arrow') startEditing(hit, true)
      return
    }
    // FR-CANVAS-026: a double click on empty canvas starts a text there.
    finishDraw('text', point, point)
  }

  // FR-CANVAS-101: the menu opens where the object was right clicked, kept
  // inside the canvas. `hit` is the object under the pointer; from the
  // keyboard there is none and the selection stays as it is.
  function openMenu(
    screen: Point,
    hit: CanvasObject | null = null,
    dot: number | null = null,
  ): void {
    if (!canWrite) return
    if (hit && !selection.includes(hit.id)) selection = grouped([hit.id])
    if (selection.length === 0) return
    tool = 'select'
    const bounds = surface?.getBoundingClientRect()
    const width = bounds?.width ?? 0
    const height = bounds?.height ?? 0
    menu = {
      view: 'menu',
      x: Math.max(8, Math.min(screen.x, width - 208)),
      y: Math.max(8, Math.min(screen.y, height - 60)),
      ...(dot !== null && editedArrow?.points[dot]
        ? {
            dot: {
              arrow: editedArrow.id,
              index: dot,
              at: { ...editedArrow.points[dot] },
            },
          }
        : {}),
    }
    void tick().then(() => {
      if (!destroyed && actionsOpen) menuEl?.focus({ preventScroll: true })
    })
  }

  /** Screen pixels from a dot's centre that still count as on it. */
  const DOT_REACH = 10

  /**
   * The dot of the selected arrow under the pointer, found by the element
   * pressed or, when the pointer was captured, by position.
   */
  function dotAt(event: {
    target: EventTarget | null
    clientX: number
    clientY: number
  }): number | null {
    if (!editedArrow) return null
    const element = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '[data-canvas-point]',
    )
    // A captured pointer's events reach the canvas: ask the browser what is
    // under the point, which counts a dot's whole hit area.
    const under =
      element ??
      (typeof document.elementFromPoint === 'function'
        ? document
            .elementFromPoint(event.clientX, event.clientY)
            ?.closest<HTMLElement>('[data-canvas-point]')
        : null)
    if (under && surface?.contains(under)) {
      const index = Number(under.dataset.canvasPoint)
      return editedArrow.points[index] ? index : null
    }
    const at = screenPoint(event)
    let nearest: number | null = null
    let best = DOT_REACH
    editedArrow.points.forEach((point, index) => {
      const distance = Math.hypot(
        point.x * viewport.zoom + viewport.x - at.x,
        point.y * viewport.zoom + viewport.y - at.y,
      )
      if (distance <= best) {
        best = distance
        nearest = index
      }
    })
    return nearest
  }

  /**
   * FR-CANVAS-092, FR-CANVAS-148, FR-CANVAS-149: take dots out of the
   * selected arrow's path, as one change.
   */
  function removeDots(indexes: number[] | 'all'): void {
    const arrow = editedArrow
    if (!arrow || arrow.points.length === 0) return
    const points =
      indexes === 'all'
        ? []
        : arrow.points.filter((_, index) => !indexes.includes(index))
    if (points.length === arrow.points.length) return
    onchange([{ id: arrow.id, values: { points } }])
  }

  /** Whether a point is inside the frame drawn around the selection. */
  function inSelectionFrame(point: Point): boolean {
    const frame = selectionBounds
    return (
      frame !== null &&
      point.x >= frame.x &&
      point.y >= frame.y &&
      point.x <= frame.x + frame.width &&
      point.y <= frame.y + frame.height
    )
  }

  /** Top coordinate below the floating canvas toolbar (FR-CANVAS-210). */
  function toolbarClearTop(): number {
    const bar = root?.querySelector<HTMLElement>('.canvas-toolbar')
    const clear = bar ? bar.offsetTop + bar.offsetHeight + 8 : 60
    return Math.max(60, clear)
  }

  // FR-CANVAS-100, FR-CANVAS-210: the property editor opens below the
  // toolbar, to the side opposite the selection where room allows, and moves
  // focus inside itself so Escape dismisses it immediately.
  function openProperties(): void {
    if (!menu) return
    const bounds = surface?.getBoundingClientRect()
    const width = bounds?.width ?? 0
    const panelWidth = Math.min(248, Math.max(180, width - 16))
    const minTop = toolbarClearTop()
    let x = Math.max(8, Math.min(menu.x, Math.max(8, width - panelWidth - 8)))
    let y = Math.max(minTop, menu.y)
    if (width > 0 && selectionBounds) {
      const selLeft = selectionBounds.x * viewport.zoom + viewport.x
      const selRight =
        (selectionBounds.x + selectionBounds.width) * viewport.zoom + viewport.x
      const selTop = selectionBounds.y * viewport.zoom + viewport.y
      const gap = 16
      const rightX = selRight + gap
      const leftX = selLeft - gap - panelWidth
      const fitsRight = rightX + panelWidth <= width - 8
      const fitsLeft = leftX >= 8
      const centerOnLeft = (selLeft + selRight) / 2 < width / 2
      if (fitsRight && (centerOnLeft || !fitsLeft)) {
        x = rightX
      } else if (fitsLeft) {
        x = leftX
      } else {
        const rightRoom = width - 8 - selRight
        const leftRoom = selLeft - 8
        x = rightRoom >= leftRoom ? Math.max(8, width - panelWidth - 8) : 8
      }
      y = Math.max(minTop, Math.min(Math.max(minTop, selTop), menu.y))
    }
    panelTab = 'style'
    menu = {
      view: 'properties',
      x: Math.round(x),
      y: Math.round(y),
    }
    void tick().then(() => {
      if (!destroyed && menuOpen) panelEl?.focus({ preventScroll: true })
    })
  }

  function closePanel(event?: MouseEvent): void {
    event?.stopPropagation()
    if (menuOpen) {
      menu = null
    } else {
      // FR-CANVAS-208: hide "Next object" without leaving the drawing tool.
      nextPanelCollapsed = true
    }
    surface?.focus({ preventScroll: true })
  }

  function act(action: () => void): void {
    menu = null
    action()
    surface?.focus({ preventScroll: true })
  }

  // FR-CANVAS-110: grouped objects are selected, moved, and copied as one.
  function groupSelected(): void {
    if (!canGroup) return
    const group = crypto.randomUUID()
    onchange(selected.map((object) => ({ id: object.id, values: { group } })))
  }

  function ungroupSelected(): void {
    const members = selected.filter((object) => object.group !== null)
    if (members.length === 0) return
    onchange(
      members.map((object) => ({ id: object.id, values: { group: null } })),
    )
  }

  /** Lift the open editor until all of it is inside the canvas. */
  function keepInside(node: HTMLElement, _at: unknown) {
    const fit = () => {
      if (!node.classList.contains('floating') || !surface) return
      const room = surface.getBoundingClientRect().height
      const minTop = node.classList.contains('canvas-panel')
        ? toolbarClearTop()
        : 8
      const over = node.offsetTop + node.offsetHeight + 8 - room
      if (over > 0) {
        node.style.top = `${Math.max(minTop, node.offsetTop - over)}px`
      } else if (node.offsetTop < minTop) {
        node.style.top = `${minTop}px`
      }
    }
    fit()
    return { update: fit }
  }

  function handleContextMenu(event: MouseEvent): void {
    flushPointerMove()
    refreshSurfaceRect()
    // FR-CANVAS-176: the content of a block object keeps the browser's menu.
    if (blockContentAt(event)) return
    if (!canWrite) return
    // FR-CANVAS-148: right-clicked on a dot, the menu offers to remove it.
    const dot = dotAt(event)
    if (dot !== null && editedArrow) {
      event.preventDefault()
      if (editing) commitEditing()
      openMenu(screenPoint(event), editedArrow, dot)
      return
    }
    const point = canvasPoint(event)
    const hit = objectAt(point)
    if (!hit && !inSelectionFrame(point)) return
    event.preventDefault()
    if (editing) commitEditing()
    openMenu(screenPoint(event), hit)
  }

  /**
   * Edit an object's text. `rename` (a double click, or Rename) edits a
   * list's or dictionary's name rather than its value (FR-CANVAS-191).
   */
  function startEditing(object: CanvasObject, rename = false): void {
    if (object.block && canvasBlockNamedApart(object.block)) {
      if (rename) {
        if (!canRename(object)) return
        selection = [object.id]
        menu = null
        editing = { id: object.id, value: object.title ?? '' }
        return
      }
      // FR-CANVAS-184: a list or a dictionary is edited in its content.
      selection = grouped([object.id])
      focusBlockContent(object.id)
      return
    }
    if (!canWrite || isLocked(object, 'text')) return
    selection = [object.id]
    if (object.textValue !== undefined) {
      if (onvalue) editingValue = object.id
      menu = null
      return
    }
    if (object.links.text?.property === 'title') {
      // FR-CANVAS-212: edit the page's title text without exposing its icon.
      const { prefix, title } = splitLinkedPageTitle(object.text)
      editing = { id: object.id, value: title, titlePrefix: prefix }
      return
    }
    editing = { id: object.id, value: object.text }
  }

  function closeValueEditor(): void {
    if (editingValue === null) return
    editingValue = null
    surface?.focus({ preventScroll: true })
  }

  // The typed value editor sits under its object, in the canvas's own
  // pixels, kept inside the canvas.
  function valueEditorPlace(object: CanvasObject): Point {
    const bounds = surface?.getBoundingClientRect()
    const x = object.x * viewport.zoom + viewport.x
    const y = (object.y + object.height) * viewport.zoom + viewport.y + 8
    // A colour is edited with the whole picker in place (FR-PROP-063), which
    // needs far more room below than a field does.
    const height =
      propertyEntry(object.textValue).type === 'color' ? 330 : 120
    return {
      x: Math.max(8, Math.min(x, (bounds?.width ?? 0) - 308)),
      y: Math.max(8, Math.min(y, (bounds?.height ?? 0) - height)),
    }
  }

  function handleValueEditorKeydown(event: KeyboardEvent): void {
    // Keys typed into the editor never reach the canvas or the page.
    event.stopPropagation()
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      closeValueEditor()
    }
  }

  function commitEditing(refocus = false): void {
    const current = editing
    if (!current) return
    editing = null
    if (destroyed) return
    const object = objects.find((entry) => entry.id === current.id)
    if (!object) return
    // Only a commit from the keyboard keeps the focus in the canvas: a blur
    // means the focus is already wanted somewhere else.
    if (refocus) surface?.focus({ preventScroll: true })
    // FR-CANVAS-191: a list or a dictionary keeps its name apart from its
    // value; an unchanged name writes nothing.
    if (object.block && canvasBlockNamedApart(object.block)) {
      if (current.value !== (object.title ?? '')) {
        onrename?.(object.id, current.value)
      }
      return
    }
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
    const nextText = current.titlePrefix
      ? joinLinkedPageTitle(current.titlePrefix, current.value)
      : current.value
    const values: Partial<CanvasValues> = {}
    if (nextText !== object.text) values.text = nextText
    if (object.shape === 'text') {
      // FR-CANVAS-162: the box fits its text and keeps the point the text
      // is aligned to, so the text stays where it was typed. A size that
      // cannot be written stays as it is, and so does a size whose change
      // would need a position that cannot be written.
      const measured = measureText(nextText)
      const keepWidth =
        isLocked(object, 'width') ||
        (isLocked(object, 'x') && object.text_align !== 'left')
      const keepHeight =
        isLocked(object, 'height') ||
        (isLocked(object, 'y') && object.text_valign !== 'top')
      const box = rounded(
        fitTextBox(
          object,
          {
            width: keepWidth ? object.width : measured.width,
            height: keepHeight ? object.height : measured.height,
          },
          object.text_align,
          object.text_valign,
        ),
      )
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        if (box[key] !== object[key] && !isLocked(object, key)) {
          values[key] = box[key]
        }
      }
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
      if (object.shape === 'arrow') {
        if (object.points.length === 0) continue
        next[object.id] = {
          points: object.points.map((entry) => ({
            x: entry.x + dx,
            y: entry.y + dy,
          })),
        }
        continue
      }
      if (isLocked(object, 'x') && isLocked(object, 'y')) continue
      next[object.id] = { x: object.x + dx, y: object.y + dy }
    }
    drafts = next
    if (nudgeTimer) clearTimeout(nudgeTimer)
    nudgeTimer = setTimeout(flushNudge, 350)
  }

  /** Store positions moved by the arrow keys that are still waiting. */
  function flushNudge(): void {
    if (!nudgeTimer) return
    clearTimeout(nudgeTimer)
    nudgeTimer = null
    commitDrafts()
  }

  function removeSelected(): void {
    if (selected.length === 0) return
    onremove(selected.map((object) => object.id))
    selection = []
    menu = null
  }

  async function duplicateSelected(): Promise<void> {
    if (selected.length === 0) return
    const ids = await onduplicate(selected.map((object) => object.id))
    if (!destroyed && ids.length > 0) selection = ids
  }

  /** A block object, drawn as a frame around its content (FR-CANVAS-175). */
  function isBlockObject(object: CanvasObject): boolean {
    return object.shape === 'block' && Boolean(object.block)
  }

  /** FR-CANVAS-195, FR-CANVAS-196: the panel's fit choice; the same is none. */
  function chooseImageFit(value: string): void {
    if (!panelImage || value === panelImage.fit) return
    onimagefit?.(panelImage.id, value as CanvasImageFit)
  }

  /** FR-CANVAS-195: the panel's card layout choice; the same is none. */
  function chooseLinkLayout(value: string): void {
    if (!panelLink || value === panelLink.layout) return
    onlinklayout?.(panelLink.id, panelLink.link, value as 'side' | 'stacked')
  }

  /**
   * FR-CANVAS-201: one block object back at 100%, its box shrunk or grown by
   * as much, with its top left corner where it is: one change, so one step
   * of the history.
   */
  function resetScale(): void {
    if (!single || !panelScale || panelScale.fixed) return
    onchange([
      {
        id: single.id,
        values: {
          width: roundCanvas(single.width / single.scale),
          height: roundCanvas(single.height / single.scale),
          scale: 1,
        },
      },
    ])
  }

  function applyStyle(values: Partial<Style>): void {
    // FR-CANVAS-167: the choice is also the next object's style.
    const next = { ...style, ...values }
    ownStyle = next
    onstyle?.(next)
    if (!menuOpen) return
    const changes = selected.flatMap((object): CanvasChange[] => {
      const rest = { ...values }
      // FR-CANVAS-163: an arrow keeps its line.
      if (object.shape === 'arrow' && rest.stroke_style === 'none') {
        delete rest.stroke_style
      }
      // FR-CANVAS-195: a block object has no text to align.
      if (isBlockObject(object)) {
        delete rest.text_align
        delete rest.text_valign
      }
      return Object.keys(rest).length > 0 ? [{ id: object.id, values: rest }] : []
    })
    if (changes.length > 0) onchange(changes)
  }

  /**
   * FR-CANVAS-189: detect Escape pressed inside a ProseMirror rich-text editor
   * inside block content when no editor popup is open, before ProseMirror's
   * captureKeyDown unconditionally calls preventDefault() on keyCode 27.
   */
  function handleKeydownCapture(event: KeyboardEvent): void {
    if (destroyed || event.key !== 'Escape') return
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const content = focusedBlockContent(target)
    if (!content || !target.closest('.rich-text-content')) return
    if (document.querySelector(RICH_TEXT_POPUP_SELECTOR)) return
    prosemirrorPlainEscapes.add(event)
  }

  /**
   * FR-CANVAS-189: keys in a block object's content are the content's. An
   * Escape it leaves alone hands the focus back to the canvas, with that
   * object selected.
   */
  function handleContentKeydown(event: KeyboardEvent, content: HTMLElement): void {
    if (event.key !== 'Escape') return
    if (event.defaultPrevented && !prosemirrorPlainEscapes.has(event)) return
    event.preventDefault()
    event.stopPropagation()
    const id = content.dataset.canvasBlockContent as DocumentId | undefined
    tool = 'select'
    menu = null
    if (id) selection = grouped([id])
    surface?.focus({ preventScroll: true })
  }

  /**
   * FR-CANVAS-070, FR-CANVAS-208, FR-CANVAS-210: Escape from inside a panel,
   * menu, or toolbar/expand button inside the canvas root closes overlays or
   * exits full screen even when focus is not directly on `.canvas-surface`.
   */
  function handleRootKeydown(event: KeyboardEvent): void {
    if (destroyed || event.key !== 'Escape' || event.defaultPrevented) return
    if (event.target === surface) return
    if (editing || editingValue || focusedBlockContent(event.target)) return
    if (menu) {
      event.preventDefault()
      event.stopPropagation()
      menu = null
      surface?.focus({ preventScroll: true })
      return
    }
    const target = event.target instanceof Element ? event.target : null
    if (
      target?.closest('.canvas-panel') &&
      canWrite &&
      (shapeTool || tool === 'arrow') &&
      !nextPanelCollapsed
    ) {
      event.preventDefault()
      event.stopPropagation()
      nextPanelCollapsed = true
      surface?.focus({ preventScroll: true })
      return
    }
    if (expanded) {
      event.preventDefault()
      event.stopPropagation()
      flushNudge()
      if (gesture) {
        cancelPendingMoveFrame()
        pendingMove = null
        gesture = null
        drafts = {}
        heightDraft = null
      } else if (tool !== 'select') {
        tool = 'select'
      } else if (selection.length > 0) {
        selection = []
      } else {
        void toggleExpanded()
      }
    }
  }

  /** FR-CANVAS-070: while expanded, Escape still exits if focus is on body. */
  function handleWindowKeydown(event: KeyboardEvent): void {
    if (
      destroyed ||
      !expanded ||
      event.key !== 'Escape' ||
      event.defaultPrevented
    ) {
      return
    }
    if (root?.contains(event.target as Node | null)) return
    if (document.querySelector('dialog:modal, [popover]:popover-open')) return
    event.preventDefault()
    event.stopPropagation()
    flushNudge()
    if (menu) menu = null
    else if (gesture) {
      cancelPendingMoveFrame()
      pendingMove = null
      gesture = null
      drafts = {}
      heightDraft = null
    } else if (tool !== 'select') tool = 'select'
    else if (selection.length > 0) selection = []
    else void toggleExpanded()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (destroyed) return
    const content = focusedBlockContent(event.target)
    if (content) {
      handleContentKeydown(event, content)
      return
    }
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
    if (
      (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) &&
      canWrite &&
      selected[0]
    ) {
      // FR-CANVAS-101: the keyboard's way to the menu.
      const first = selected[0]
      const at =
        first.shape === 'arrow'
          ? (paths.get(first.id)?.[0] ?? { x: 0, y: 0 })
          : { x: first.x + first.width / 2, y: first.y + first.height / 2 }
      openMenu({
        x: at.x * viewport.zoom + viewport.x,
        y: at.y * viewport.zoom + viewport.y,
      })
      handled()
      return
    }
    if (event.key === 'Escape') {
      createGeneration += 1
      flushNudge()
      if (menu) menu = null
      else if (gesture) {
        cancelPendingMoveFrame()
        pendingMove = null
        gesture = null
        drafts = {}
        heightDraft = null
      } else if (tool !== 'select') tool = 'select'
      else if (selection.length > 0) selection = []
      else if (expanded) void toggleExpanded()
      else return
      handled()
      return
    }
    if (event.key.startsWith('Arrow')) {
      if (selected.length === 0 || !canWrite) {
        if (expanded) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          if (command || event.altKey) return
          // FR-CANVAS-155: right is the caret position after the block, left
          // the end of the block above; with neither the canvas keeps focus.
          if (event.key === 'ArrowRight') onblockend?.()
          else onexit?.(-1, true)
          handled()
          return
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        // Past the page's last block the caret stops after it (FR-CANVAS-155,
        // FR-SECTION-029). At the edge of the page the key is left to the
        // page.
        if (
          onexit?.(event.key === 'ArrowUp' ? -1 : 1) === false &&
          (event.key === 'ArrowUp' || onblockend?.() !== true)
        ) {
          return
        }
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
      } else if (key === 'g' && canWrite) {
        // FR-CANVAS-110: Ctrl+G groups, Ctrl+Shift+G ungroups.
        if (event.shiftKey) ungroupSelected()
        else groupSelected()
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
    if (event.key === 'Enter' && single && single.shape !== 'arrow') {
      startEditing(single)
      handled()
      return
    }
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      selected.length === 0 &&
      !expanded &&
      onenter
    ) {
      // FR-CANVAS-155: Enter on the canvas starts a new line below it.
      onenter()
      handled()
      return
    }
    const key = event.key.toLowerCase()
    if (key === ADD_PAGE_KEY && canWrite) {
      // FR-CANVAS-170: the key of "Add an object from a page".
      addFromPage()
      handled()
      return
    }
    if (key === INSERT_KEY && canWrite && oninsert) {
      // FR-CANVAS-173: the key of Insert opens its menu, at its first item.
      openInsertMenu(true)
      handled()
      return
    }
    const match = TOOLS.find((entry) => entry.key === key || entry.digit === key)
    if (match) {
      chooseTool(match.tool)
      handled()
    }
  }

  function handleKeyup(event: KeyboardEvent): void {
    if (event.key === ' ') spaceHeld = false
  }

  /**
   * FR-CANVAS-175: Enter keeps a block object's title on one line.
   * FR-CANVAS-191: Escape leaves the title as it was.
   */
  function handleTitleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      commitEditing(true)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      // Cleared first, so the blur that the focus moving brings commits
      // nothing.
      editing = null
      surface?.focus({ preventScroll: true })
      return
    }
    handleEditorKeydown(event)
  }

  /** FR-CANVAS-191: Rename, from the menu, edits the title in the top bar. */
  function renameSelected(): void {
    const object = single
    menu = null
    if (object && canRename(object)) startEditing(object, true)
  }

  // FR-CANVAS-173: the Insert menu (the `menu` pattern: a popover after its
  // button, its items moved through with the arrow keys).

  function insertItems(): HTMLButtonElement[] {
    return [
      ...(insertMenu?.querySelectorAll<HTMLButtonElement>(
        '[data-canvas-insert-kind]',
      ) ?? []),
    ]
  }

  /** Below its button, where the browser cannot anchor it there itself. */
  function placeInsertMenu(): void {
    const node = insertMenu
    const trigger = insertTrigger
    if (!node || !trigger || !POPOVER) return
    if (typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end'))
      return
    const at = trigger.getBoundingClientRect()
    const left = Math.max(
      8,
      Math.min(at.left, window.innerWidth - node.offsetWidth - 8),
    )
    const below = at.bottom + 6
    const top =
      below + node.offsetHeight > window.innerHeight - 8
        ? Math.max(8, at.top - 6 - node.offsetHeight)
        : below
    node.style.left = `${left}px`
    node.style.top = `${top}px`
  }

  function setInsertOpen(open: boolean): void {
    if (!POPOVER) {
      insertOpen = open
      if (open && insertEnter) {
        insertEnter = false
        // Shown first, so its first item can take the focus.
        flushSync()
        insertItems()[0]?.focus({ preventScroll: true })
      }
      return
    }
    const node = insertMenu as
      | (HTMLDivElement & { showPopover(options?: unknown): void })
      | null
    try {
      if (open) node?.showPopover({ source: insertTrigger })
      else node?.hidePopover()
    } catch {
      // Already open or already closed.
    }
  }

  /** Open the menu from the keyboard: its first item takes the focus. */
  function openInsertMenu(fromKey: boolean): void {
    if (!canWrite || !oninsert) return
    insertEnter = true
    insertFromKey = fromKey
    setInsertOpen(true)
  }

  function closeInsertMenu(refocus: 'surface' | 'trigger' | null): void {
    setInsertOpen(false)
    if (refocus === 'surface') surface?.focus({ preventScroll: true })
    else if (refocus === 'trigger') insertTrigger?.focus({ preventScroll: true })
  }

  function chooseInsert(kind: CanvasBlockKind): void {
    closeInsertMenu('surface')
    // FR-CANVAS-173: centred in the middle of the view. Called while the
    // click is handled, so an image can still open the file picker.
    oninsert?.(kind, toCanvasPoint(viewport, viewCenter()))
  }

  function handleInsertTriggerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ' ') {
      // The browser opens it with a click; the click enters it.
      insertEnter = true
      insertFromKey = false
      return
    }
    if (event.key !== 'ArrowDown') return
    event.preventDefault()
    event.stopPropagation()
    if (insertOpen) {
      insertItems()[0]?.focus({ preventScroll: true })
      return
    }
    insertEnter = true
    insertFromKey = false
    if (POPOVER) insertTrigger?.click()
    else setInsertOpen(true)
  }

  function handleInsertTriggerClick(): void {
    // The browser toggles the popover itself where it has them.
    if (POPOVER) return
    if (!insertOpen) insertFromKey = false
    setInsertOpen(!insertOpen)
  }

  function handleInsertKeydown(event: KeyboardEvent): void {
    const items = insertItems()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const roving =
      event.key === 'Home' ||
      event.key === 'End' ||
      (!FOCUSGROUP && (event.key === 'ArrowDown' || event.key === 'ArrowUp'))
    if (roving && current >= 0) {
      event.preventDefault()
      event.stopPropagation()
      const last = items.length - 1
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? last
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) %
              items.length
      items[next]?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'Escape') {
      event.stopPropagation()
      // A popover closes itself on Escape and gives the focus back.
      if (POPOVER) return
      event.preventDefault()
      closeInsertMenu(insertFromKey ? 'surface' : 'trigger')
      return
    }
    if (event.key === 'Tab' && !POPOVER) setInsertOpen(false)
  }

  /** Tabbing out of the menu closes it, as every menu does. */
  function handleInsertFocusout(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null
    if (!next || insertMenu?.contains(next) || insertTrigger?.contains(next)) {
      return
    }
    setInsertOpen(false)
  }

  /** Hover and focus are one item. */
  function hoverInsertItem(event: PointerEvent): void {
    const item = event.currentTarget as HTMLButtonElement
    if (event.pointerType === 'mouse' && document.activeElement !== item) {
      item.focus({ preventScroll: true })
    }
  }

  // FR-CANVAS-179, FR-CANVAS-180: a paste onto the canvas itself (not into
  // a block object's content, nor while a text is being edited).
  function handlePaste(event: ClipboardEvent): void {
    if (event.target !== surface || editing || !canWrite) return
    // FR-CANVAS-199: the primary selection a middle click pastes is not a
    // writer's paste.
    if (performance.now() - middleButtonAt < MIDDLE_PASTE_MS) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const data = event.clipboardData
    const at = toCanvasPoint(viewport, viewCenter())
    const files = transferImageFiles(data)
    if (files.length > 0) {
      if (!onpastefiles) return
      event.preventDefault()
      event.stopPropagation()
      onpastefiles(files, at)
      return
    }
    const href = loneLink(data?.getData('text/plain') ?? '')
    if (!href || !onpastelink) return
    const html = data?.getData('text/html') ?? ''
    if (html && !htmlIsLoneLink(html, href)) return
    event.preventDefault()
    event.stopPropagation()
    onpastelink(href, at)
  }

  // FR-CANVAS-179: image files dropped on the canvas go where they land; the
  // page does not take them as well.
  function takesDrop(event: DragEvent): boolean {
    return canWrite && !!onpastefiles && carriesFiles(event.dataTransfer)
  }

  function handleDragOver(event: DragEvent): void {
    if (!takesDrop(event)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  function handleDrop(event: DragEvent): void {
    if (!takesDrop(event)) return
    flushPointerMove()
    refreshSurfaceRect()
    event.preventDefault()
    event.stopPropagation()
    const files = transferImageFiles(event.dataTransfer)
    if (files.length > 0) onpastefiles?.(files, canvasPoint(event))
  }

  // FR-CANVAS-153: two fingers on the canvas are the canvas's, not the
  // page's: their touches are cancelled so the page neither scrolls nor
  // zooms. One finger is left alone, to scroll the page over a canvas that
  // is not in use. Fingers count wherever on the canvas they landed, a dot
  // or a handle included. Svelte adds touch listeners as passive, so this
  // one is added by hand.
  function twoFingers(node: HTMLElement) {
    const listener = (event: TouchEvent) => {
      const onCanvas = Array.from(event.touches).filter(
        (touch) => touch.target instanceof Node && node.contains(touch.target),
      ).length
      if (onCanvas >= 2 && event.cancelable) event.preventDefault()
    }
    node.addEventListener('touchstart', listener, { passive: false })
    node.addEventListener('touchmove', listener, { passive: false })
    return {
      destroy: () => {
        node.removeEventListener('touchstart', listener)
        node.removeEventListener('touchmove', listener)
      },
    }
  }

  // A wheel listener that may cancel the scroll has to be registered as not
  // passive, which an element attribute does not do.
  function wheel(node: HTMLElement) {
    const listener = (event: WheelEvent) => {
      const command = event.ctrlKey || event.metaKey
      // FR-CANVAS-176: over a block object's content that can scroll that
      // way, the wheel scrolls it; Ctrl or Meta still zooms everywhere.
      const content = command ? null : blockContentAt(event)
      if (content && scrollsInside(event.target, content, event)) return
      // FR-CANVAS-070: a canvas that fills the window zooms with the wheel
      // alone; one in the page leaves the wheel to the page unless Ctrl or
      // Meta is held.
      if (!expanded && !command) return
      // FR-CANVAS-021: zoom about the centre of the view.
      event.preventDefault()
      const factor = Math.exp(-event.deltaY * 0.0015)
      moveView(zoomAt(viewport, viewCenter(), viewport.zoom * factor))
    }
    node.addEventListener('wheel', listener, { passive: false })
    return { destroy: () => node.removeEventListener('wheel', listener) }
  }

  // The shortcuts belong to the surface, so a control hands the focus back.
  function refocus(event: MouseEvent): void {
    if ((event.target as HTMLElement | null)?.closest('summary, input')) {
      return
    }
    surface?.focus({ preventScroll: true })
  }

  /** The centre of the view, in the surface's own pixels. */
  function viewCenter(): Point {
    const rect = surface?.getBoundingClientRect()
    return { x: (rect?.width ?? 0) / 2, y: (rect?.height ?? 0) / 2 }
  }

  function zoomBy(direction: 1 | -1): void {
    moveView(
      zoomAt(viewport, viewCenter(), stepZoom(viewport.zoom, direction)),
    )
  }

  function resetZoom(): void {
    moveView(zoomAt(viewport, viewCenter(), 1))
  }

  // FR-CANVAS-071: the canvas grows out of its place in the page and
  // shrinks back into it.
  async function toggleExpanded(): Promise<void> {
    if (animating) return
    const place = slot?.getBoundingClientRect()
    const moves =
      place !== undefined &&
      root !== null &&
      typeof root.animate === 'function' &&
      !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const inPlace = {
      top: `${place?.top ?? 0}px`,
      left: `${place?.left ?? 0}px`,
      width: `${place?.width ?? 0}px`,
      height: `${place?.height ?? 0}px`,
      borderRadius: '8px',
    }
    const filling = {
      top: '0px',
      left: '0px',
      width: `${window.innerWidth}px`,
      height: `${window.innerHeight}px`,
      borderRadius: '0px',
    }
    const timing = { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
    menu = null
    if (!expanded) {
      expanded = true
      await tick()
      if (destroyed) return
      invalidateSurfaceRect()
      if (moves) {
        const animation = root?.animate([inPlace, filling], timing)
        void animation?.finished
          .catch(() => undefined)
          .finally(() => {
            if (!destroyed) invalidateSurfaceRect()
          })
      }
    } else {
      if (moves && root) {
        animating = true
        try {
          await root.animate([filling, inPlace], timing).finished
        } catch {
          // An interrupted animation still ends in the page.
        }
        animating = false
      }
      if (destroyed) return
      expanded = false
      await tick()
      if (destroyed) return
      invalidateSurfaceRect()
    }
    surface?.focus({ preventScroll: true })
  }

  function startHeightDrag(event: PointerEvent): void {
    if (!canWrite || expanded) return
    event.preventDefault()
    gesture = { kind: 'height', startY: event.clientY, origin: height }
    try {
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
      // A pointer the browser does not track cannot be captured; the drag
      // still follows it while it stays over the handle.
    }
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
    onlink(
      null,
      'text',
      anchor,
      {
        x: roundCanvas(center.x - CANVAS_DEFAULTS.width / 2),
        y: roundCanvas(center.y - CANVAS_DEFAULTS.height / 2),
      },
      // FR-CANVAS-168: the next object's style; FR-CANVAS-166: on the
      // background the canvas uses least.
      { ...style, fill: leastUsedInk(objects) },
    )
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

  /**
   * FR-CANVAS-217: split a `Page · Property` label at its last separator so
   * the page name truncates with an ellipsis while `· Property` stays visible.
   */
  function splitLinkLabel(
    label: string,
  ): { page: string; property: string } | null {
    const index = label.lastIndexOf(' · ')
    if (index <= 0) return null
    return { page: label.slice(0, index), property: label.slice(index + 3) }
  }

  function valueText(object: CanvasObject, property: CanvasProperty): string {
    const value = object[property]
    if (typeof value === 'number') return String(Math.round(value))
    // An ink by the name its swatch shows (FR-CANVAS-146).
    if (property === 'stroke' || property === 'fill') {
      return (
        FILL_CHOICES.find((choice) => choice.name === value)?.label ??
        String(value)
      )
    }
    return value === '' ? '—' : String(value)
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

{#snippet shapeArt(values: CanvasValues)}
  {@const box = { x: 0, y: 0, width: values.width, height: values.height }}
  {@const ink = canvasPaint(values.stroke, 'stroke')}
  {@const fill = canvasPaint(values.fill, 'fill')}
  {#if values.shape === 'diamond' && values.stroke_style === 'solid'}
    {@const paths = diamondClipPaths(
      values.width,
      values.height,
      values.stroke_width,
    )}
    {#if paths.fill}
      <span
        class="canvas-shape"
        style:background={fill}
        style:clip-path={paths.fill}
      ></span>
    {/if}
    <span
      class="canvas-shape"
      style:background={ink}
      style:clip-path={paths.stroke}
    ></span>
  {:else if values.shape === 'diamond'}
    <!-- A broken line cannot be cut out of a band, so each side is a line. -->
    {@const corners = diamondCorners(box, values.stroke_width / 2)}
    <span
      class="canvas-shape"
      style:background={fill}
      style:clip-path={diamondClipPaths(values.width, values.height, 0).fill}
    ></span>
    <!-- FR-CANVAS-158: no border draws the background alone. -->
    {#if values.stroke_style !== 'none'}
      {@render strokes(
        pathSegments([...corners, corners[0] as Point]),
        ink,
        values.stroke_width,
        values.stroke_style,
      )}
    {/if}
  {:else if values.shape === 'rectangle' || values.shape === 'ellipse' || values.shape === 'block'}
    <!-- FR-CANVAS-175: a block object whose value cannot be read is drawn as
         a rectangle, so it can still be seen, moved, and removed. -->
    <span
      class="canvas-shape"
      class:ellipse={values.shape === 'ellipse'}
      class:sharp={values.corner === 'sharp'}
      style:background={fill}
      style:border={values.stroke_style === 'none'
        ? 'none'
        : `${values.stroke_width}px ${values.stroke_style} ${ink}`}
    ></span>
  {/if}
{/snippet}

<!-- FR-CANVAS-146: every ink as a swatch, and no background for a fill. -->
{#snippet inks(part: 'stroke' | 'fill')}
  {@const field = part === 'stroke' ? 'Stroke' : 'Background'}
  <div class="canvas-swatches" role="group" aria-label={field}>
    {#each part === 'fill' ? FILL_CHOICES : STROKE_CHOICES as choice (choice.name)}
      {@const current = panelStyle[part] === choice.name}
      <button
        type="button"
        class="canvas-swatch color-swatch"
        aria-pressed={current}
        aria-label={`${field} ${choice.label.toLowerCase()}`}
        title={choice.label}
        data-ink={choice.name}
        style:--swatch={canvasPaint(choice.name, part)}
        onclick={() =>
          applyStyle(
            part === 'stroke'
              ? { stroke: choice.name as CanvasInk }
              : { fill: choice.name },
          )}
      ></button>
    {/each}
  </div>
{/snippet}

<!-- FR-CANVAS-160: each choice shows what it does, as an icon or, for the
     text alignments, as lines of text drawn in `app.css`. -->
{#snippet choices(
  property: 'stroke_style' | 'corner' | 'text_align' | 'text_valign' | 'fit' | 'layout',
  options: ReadonlyArray<Choice>,
  current: string,
  choose?: (value: string) => void,
)}
  <div class="canvas-swatches">
    {#each options as choice (choice.value)}
      <button
        type="button"
        class="canvas-width canvas-choice"
        class:active={current === choice.value}
        aria-pressed={current === choice.value}
        aria-label={choice.label}
        title={choice.label}
        data-choice={`${property}:${choice.value}`}
        onclick={() =>
          choose ? choose(choice.value) : applyStyle({ [property]: choice.value })}
      >
        {#if choice.icon}
          <Icon name={choice.icon} />
        {:else}
          <span></span>
        {/if}
      </button>
    {/each}
  </div>
{/snippet}

<svelte:window onkeydown={handleWindowKeydown} />

<div
  bind:this={slot}
  class="canvas-slot"
  style:--canvas-height={`${shownHeight}px`}
>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={root}
    class="canvas-root"
    class:expanded
    class:read-only={!canWrite}
    class:following={followed !== null}
    data-canvas={sectionId}
    style:--canvas-inverse={1 / viewport.zoom}
    style:--canvas-follow={followed?.color}
    onkeydown={handleRootKeydown}
  >
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      bind:this={surface}
      class="canvas-surface"
      class:panning
      class:dragging={gesture?.kind === 'pan'}
      class:drawing={shapeTool || tool === 'arrow'}
      tabindex="0"
      role="application"
      aria-label="Canvas"
      aria-roledescription="canvas"
      data-tool={tool}
      style:--canvas-grid={`${(viewport.zoom < 0.5 ? GRID * 5 : GRID) * viewport.zoom}px`}
      style:--canvas-grid-x={`${viewport.x}px`}
      style:--canvas-grid-y={`${viewport.y}px`}
      use:wheel
      use:twoFingers
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={handlePointerUp}
      onpointercancel={handlePointerCancel}
      onpointerleave={leavePointer}
      onauxclickcapture={handleAuxClick}
      ondblclick={handleDoubleClick}
      oncontextmenu={handleContextMenu}
      onkeydowncapture={handleKeydownCapture}
      onkeydown={handleKeydown}
      onkeyup={handleKeyup}
      onblur={() => (spaceHeld = false)}
      onpaste={handlePaste}
      ondragover={handleDragOver}
      ondrop={handleDrop}
      data-canvas-paste={canWrite && (onpastefiles || onpastelink)
        ? ''
        : undefined}
    >
      <div
        class="canvas-world"
        style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
      >
        {#each shown as object (object.id)}
          {#if object.shape === 'arrow'}
            {@const path = paths.get(object.id)}
            {#if path && !(gesture?.kind === 'end' && gesture.moved && gesture.id === object.id)}
              <div
                class="canvas-object canvas-arrow"
                class:selected={selection.includes(object.id)}
                data-canvas-object={object.id}
                data-shape="arrow"
                role="img"
                aria-label="Arrow"
              >
                {@render strokes(
                  pathSegments(path),
                  canvasPaint(object.stroke, 'stroke'),
                  object.stroke_width,
                  object.stroke_style,
                )}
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
              class:inked={object.stroke !== 'ink' &&
                object.stroke_style !== 'none'}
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
                      oninput={(event) => {
                        if (editing) editing.value = event.currentTarget.value
                      }}
                      use:focusEditor
                      onkeydown={handleTitleKeydown}
                      onblur={() => commitEditing()}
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
                        if (expanded) expanded = false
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
              style:color={canvasPaint(object.stroke, 'stroke')}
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
                  oninput={(event) => {
                    if (editing) editing.value = event.currentTarget.value
                  }}
                  use:focusEditor
                  onkeydown={handleEditorKeydown}
                  onblur={() => commitEditing()}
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
                    if (expanded) expanded = false
                  }}
                >
                  <Icon name="link" size={10} />
                </a>
              {/if}
            </div>
          {/if}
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
            {@render shapeArt(values)}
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
              {#each CANVAS_HANDLES as handle (handle)}
                <span
                  class="canvas-handle"
                  data-canvas-handle={handle}
                  aria-hidden="true"
                ></span>
              {/each}
              {#if single && single.shape !== 'arrow'}
                <!-- FR-CANVAS-096, FR-CANVAS-217: a dot beyond each connection
                     point, offset clear of corner resize handles on ellipses. -->
                {#each CANVAS_ANCHORS as anchor (anchor)}
                  {@const pos = connectorStyle(single, anchor, selectionBounds)}
                  <span
                    class="canvas-handle canvas-connector"
                    data-canvas-connector={anchor}
                    title="Drag to another object to draw an arrow"
                    aria-hidden="true"
                    style:left={pos.left}
                    style:top={pos.top}
                  ></span>
                {/each}
              {/if}
            {/if}
          </div>
        {/if}

        {#if editedArrow && !(gesture?.kind === 'end' && gesture.moved)}
          {@const route = routes.get(editedArrow.id)}
          {@const path = route?.path ?? []}
          {#each path.slice(0, -1) as from, index (index)}
            {@const to = path[index + 1] as Point}
            <!-- A stretch too short to hold a dot beside its ends has none. -->
            {#if (Math.abs(to.x - from.x) + Math.abs(to.y - from.y)) * viewport.zoom >= MIDPOINT_ROOM}
              <span
                class="canvas-dot ghost"
                data-canvas-midpoint={route?.legs[index] ?? index}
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
            <Icon name="cursor" />
            <!-- FR-PRESENCE-018: the person's picture, or their initial. -->
            <span class="canvas-pointer-name" style:background={pointer.color}>
              <span class="canvas-pointer-avatar" aria-hidden="true">
                <MemberAvatar name={pointer.name} avatarUrl={pointer.avatar} />
              </span>
              <span class="canvas-pointer-label">{pointer.name}</span>
            </span>
          </div>
        {/each}
      </div>

      {#if loading && objects.length === 0}
        <p class="canvas-hint">Loading canvas…</p>
      {:else if objects.length === 0 && ghosts.length === 0 && !drawing}
        <p class="canvas-hint">
          {canWrite
            ? 'Pick a shape and drag to draw. Double-click to add text. Right-click an object for its properties.'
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
            <Icon name={entry.tool === 'select' ? 'pointer' : entry.tool} />
            <!-- FR-CANVAS-169: the key that chooses it; the hand has no number. -->
            <span class="canvas-tool-key" aria-hidden="true">
              {entry.digit ?? entry.key.toUpperCase()}
            </span>
          </button>
        {/if}
      {/each}
      {#if canWrite}
        <span class="canvas-toolbar-divider" aria-hidden="true"></span>
        <button
          type="button"
          class="canvas-tool"
          aria-label="Add an object from a page"
          title={`Add an object from a page — ${ADD_PAGE_KEY}`}
          data-canvas-add-page
          onclick={addFromPage}
        >
          <Icon name="page" size={16} />
          <span class="canvas-tool-key" aria-hidden="true">{ADD_PAGE_KEY}</span>
        </button>
        {#if oninsert}
          <!-- FR-CANVAS-173: Insert, and the kinds of block object. -->
          <button
            bind:this={insertTrigger}
            id={insertTriggerId}
            type="button"
            class="canvas-tool"
            class:active={insertOpen}
            aria-label="Insert"
            aria-haspopup="menu"
            aria-expanded={insertOpen}
            title={`Insert — ${INSERT_KEY}`}
            data-canvas-insert
            {...insertTriggerAttributes}
            onpointerdown={() => {
              insertEnter = false
              insertFromKey = false
            }}
            onkeydown={handleInsertTriggerKeydown}
            onclick={handleInsertTriggerClick}
          >
            <Icon name="insert" size={16} />
            <span class="canvas-tool-key" aria-hidden="true">{INSERT_KEY}</span>
          </button>
          <div
            bind:this={insertMenu}
            id={insertMenuId}
            class="canvas-insert-menu"
            popover={POPOVER ? 'auto' : undefined}
            hidden={!POPOVER && !insertOpen}
          >
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div
              class="canvas-insert-items"
              {...FOCUSGROUP_ATTRIBUTES}
              role={FOCUSGROUP ? undefined : 'menu'}
              aria-labelledby={insertTriggerId}
              onkeydown={handleInsertKeydown}
              onfocusout={handleInsertFocusout}
            >
              {#each CANVAS_BLOCK_KINDS as kind (kind)}
                <button
                  type="button"
                  role={FOCUSGROUP ? undefined : 'menuitem'}
                  data-canvas-insert-kind={kind}
                  onpointermove={hoverInsertItem}
                  onclick={() => chooseInsert(kind)}
                >
                  <Icon name={BLOCK_ICONS[kind]} size={16} />
                  <span>{CANVAS_BLOCK_LABELS[kind]}</span>
                </button>
              {/each}
            </div>
          </div>
        {/if}
      {/if}
    </div>

    {#if followed}
      <!-- FR-CANVAS-065: whose view this one follows. -->
      <div
        class="canvas-following"
        role="status"
        style:background={followed.color}
      >
        Following {followed.name}
      </div>
    {/if}

    {#if expanded && people.length > 0}
      <!-- FR-CANVAS-075: who else is on the page, while the top bar is covered. -->
      <div class="canvas-presence">
        <PresenceAvatars
          users={people}
          {onopenuser}
          onpick={pickPerson}
          picked={people.find((person) => person.name.toLowerCase() === following)
            ?.clientId ?? null}
        />
      </div>
    {/if}

    <button
      type="button"
      class="canvas-expand"
      aria-label={expanded ? 'Exit full screen' : 'Expand canvas to full screen'}
      title={expanded ? 'Exit full screen (Esc)' : 'Full screen'}
      aria-pressed={expanded}
      onclick={() => void toggleExpanded()}
    >
      <Icon name={expanded ? 'collapse' : 'expand'} />
    </button>

    {#if feedback}
      <div class="canvas-feedback" role="status" aria-live="polite">
        {feedback}
      </div>
    {/if}

    {#if actionsOpen && menu}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <div
        bind:this={menuEl}
        class="canvas-menu floating"
        role="menu"
        tabindex="-1"
        aria-label="Object actions"
        style:left={`${menu.x}px`}
        style:top={`${menu.y}px`}
        use:keepInside={menu}
      >
        {#if menuDot !== null}
          <button
            type="button"
            role="menuitem"
            onclick={() => {
              // Read before `act` closes the menu.
              const dot = menuDot
              if (dot !== null) act(() => removeDots([dot]))
            }}
          >
            <Icon name="close" size={14} />
            <span>Remove dot</span>
          </button>
        {/if}
        {#if editedArrow && editedArrow.points.length > 0}
          <!-- FR-CANVAS-149: straight from end to end again. -->
          <button
            type="button"
            role="menuitem"
            onclick={() => act(() => removeDots('all'))}
          >
            <Icon name="arrow" size={14} />
            <span>Remove all dots</span>
          </button>
          <span class="canvas-menu-divider" role="separator"></span>
        {/if}
        <button type="button" role="menuitem" onclick={openProperties}>
          <Icon name="palette" size={14} />
          <span>Properties…</span>
        </button>
        {#if canRename(single)}
          <!-- FR-CANVAS-191: rename a block object from its top bar. -->
          <button type="button" role="menuitem" onclick={renameSelected}>
            <Icon name="pencil" size={14} />
            <span>Rename</span>
          </button>
        {/if}
        {#if canGroup}
          <button
            type="button"
            role="menuitem"
            onclick={() => act(groupSelected)}
          >
            <Icon name="list" size={14} />
            <span>Group</span>
            <kbd>Ctrl G</kbd>
          </button>
        {/if}
        {#if canUngroup}
          <button
            type="button"
            role="menuitem"
            onclick={() => act(ungroupSelected)}
          >
            <Icon name="list" size={14} />
            <span>Ungroup</span>
            <kbd>Ctrl ⇧ G</kbd>
          </button>
        {/if}
        <button
          type="button"
          role="menuitem"
          onclick={() => act(() => void duplicateSelected())}
        >
          <Icon name="copy" size={14} />
          <span>Duplicate</span>
          <kbd>Ctrl D</kbd>
        </button>
        <span class="canvas-menu-divider" role="separator"></span>
        {#each LAYERS.toReversed() as layer (layer.move)}
          <button
            type="button"
            role="menuitem"
            onclick={() =>
              act(() =>
                onlayer(
                  selected.map((object) => object.id),
                  layer.move,
                ),
              )}
          >
            <span class="canvas-menu-glyph" aria-hidden="true">
              {layer.glyph}
            </span>
            <span>{layer.label}</span>
          </button>
        {/each}
        <span class="canvas-menu-divider" role="separator"></span>
        <button
          type="button"
          role="menuitem"
          class="danger"
          onclick={() => act(removeSelected)}
        >
          <Icon name="trash" size={14} />
          <span>Delete</span>
          <kbd>Del</kbd>
        </button>
      </div>
    {/if}

    {#if canWrite && !menuOpen && (shapeTool || tool === 'arrow') && nextPanelCollapsed}
      <!-- FR-CANVAS-208: compact toggle to reopen the hidden Next object panel. -->
      <button
        type="button"
        class="canvas-panel-reopen"
        aria-label="Show style panel"
        title="Show style panel"
        onclick={() => {
          nextPanelCollapsed = false
        }}
      >
        <Icon name="palette" size={14} />
        <span>Style</span>
      </button>
    {/if}

    {#if canWrite && (menuOpen || ((shapeTool || tool === 'arrow') && !nextPanelCollapsed))}
      {@const tabs = [
        { id: 'style', label: 'Style', show: true },
        // FR-CANVAS-195: block objects alone have no text to align.
        { id: 'text', label: 'Text', show: !onlyArrows && !onlyBlocks },
        { id: 'image', label: 'Image', show: panelImage !== null },
        { id: 'link', label: 'Link', show: panelLink !== null },
        {
          id: 'data',
          label: 'Data',
          show: menuOpen && single !== null && single.shape !== 'arrow',
        },
      ].filter((entry) => entry.show)}
      {@const tab = tabs.some((entry) => entry.id === panelTab)
        ? panelTab
        : 'style'}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <div
        bind:this={panelEl}
        class="canvas-panel"
        class:floating={menuOpen}
        role="group"
        tabindex="-1"
        aria-label={menuOpen ? 'Object properties' : 'Style of the next object'}
        style:left={menuOpen && menu ? `${menu.x}px` : undefined}
        style:top={menuOpen && menu ? `${menu.y}px` : undefined}
        use:keepInside={[menu, panelTab]}
        onclick={refocus}
      >
        <div class="canvas-panel-head">
          <strong>{panelTitle}</strong>
          <button
            type="button"
            class="canvas-panel-close"
            aria-label={menuOpen ? 'Close properties' : 'Hide style panel'}
            title={menuOpen ? 'Close properties (Esc)' : 'Hide style panel'}
            onclick={closePanel}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
        {#if tabs.length > 1}
          <div class="canvas-tabs" role="tablist" aria-label="Properties">
            {#each tabs as entry (entry.id)}
              <button
                type="button"
                role="tab"
                aria-selected={tab === entry.id}
                class:active={tab === entry.id}
                onclick={() => (panelTab = entry.id as typeof panelTab)}
              >
                {entry.label}
              </button>
            {/each}
          </div>
        {/if}

        {#if tab === 'style'}
          <div class="canvas-field wide">
            <span class="canvas-field-name">Stroke</span>
            {@render inks('stroke')}
          </div>
          {#if !onlyArrows && !onlyText}
            <div class="canvas-field wide">
              <span class="canvas-field-name">Background</span>
              {@render inks('fill')}
            </div>
          {/if}
          {#if !onlyText}
            <div class="canvas-field">
              <span class="canvas-field-name">Width</span>
              <div class="canvas-swatches">
                {#each CANVAS_STROKE_WIDTHS as width (width)}
                  <button
                    type="button"
                    class="canvas-width"
                    class:active={panelStyle.stroke_width === width}
                    aria-pressed={panelStyle.stroke_width === width}
                    aria-label={`Stroke width ${width}`}
                    title={`Stroke width ${width}`}
                    onclick={() => applyStyle({ stroke_width: width })}
                  >
                    <span style:height={`${width}px`}></span>
                  </button>
                {/each}
              </div>
            </div>
            <div class="canvas-field">
              <span class="canvas-field-name">Border</span>
              <!-- FR-CANVAS-159: arrows alone are offered no None. -->
              {@render choices(
                'stroke_style',
                onlyArrows
                  ? STROKE_STYLES.filter((choice) => choice.value !== 'none')
                  : STROKE_STYLES,
                onlyArrows
                  ? arrowLineStyle(panelStyle.stroke_style)
                  : panelStyle.stroke_style,
              )}
            </div>
          {/if}
          {#if hasCorners}
            <div class="canvas-field">
              <span class="canvas-field-name">Corners</span>
              {@render choices('corner', CORNERS, panelStyle.corner)}
            </div>
          {/if}
          {#if panelScale}
            <!-- FR-CANVAS-201: a corner handle sets the scale (FR-CANVAS-200). -->
            <div class="canvas-field">
              <span class="canvas-field-name">Scale</span>
              <div class="canvas-scale">
                <span class="canvas-scale-value" data-canvas-scale>
                  {Math.round(panelScale.scale * 100)}%
                </span>
                <button
                  type="button"
                  class="canvas-scale-reset"
                  disabled={panelScale.fixed}
                  onclick={resetScale}
                >
                  Reset to 100%
                </button>
              </div>
            </div>
          {/if}
        {:else if tab === 'text'}
          <div class="canvas-field">
            <span class="canvas-field-name">Horizontal</span>
            {@render choices('text_align', TEXT_ALIGNS, textStyle.text_align)}
          </div>
          <div class="canvas-field">
            <span class="canvas-field-name">Vertical</span>
            {@render choices('text_valign', TEXT_VALIGNS, textStyle.text_valign)}
          </div>
        {:else if tab === 'image' && panelImage}
          <div class="canvas-field">
            <span class="canvas-field-name">Image</span>
            {@render choices('fit', IMAGE_FITS, panelImage.fit, chooseImageFit)}
          </div>
        {:else if tab === 'link' && panelLink}
          <div class="canvas-field">
            <span class="canvas-field-name">Card</span>
            {@render choices(
              'layout',
              LINK_LAYOUTS,
              panelLink.layout,
              chooseLinkLayout,
            )}
          </div>
        {:else if single}
          <p class="canvas-panel-note">
            Link a property to another page. Edits update the page when writable.
          </p>
          {#each DATA_PROPERTIES as property (property)}
            {@const link = single.links[property]}
            {@const formattedLink = link ? linkLabel(link) : null}
            {@const splitLink = formattedLink
              ? splitLinkLabel(formattedLink)
              : null}
            <div class="canvas-data-row" class:linked={Boolean(link)}>
              <span class="canvas-data-name">
                {CANVAS_PROPERTY_LABELS[property]}
              </span>
              <span
                class="canvas-data-value"
                class:split={Boolean(splitLink)}
                title={formattedLink ?? undefined}
              >
                {#if splitLink}
                  <span class="canvas-data-page">{splitLink.page}</span><span
                    class="canvas-data-prop">{` · ${splitLink.property}`}</span
                  >
                {:else}
                  {formattedLink ?? valueText(single, property)}
                {/if}
              </span>
              <button
                type="button"
                class="canvas-data-link"
                class:active={Boolean(link)}
                aria-label={`Link ${CANVAS_PROPERTY_LABELS[property]} to a page property`}
                title={link
                  ? 'Change the linked property'
                  : 'Link to a page property'}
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
        {/if}
      </div>
    {/if}

    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <div class="canvas-zoom" role="group" aria-label="Zoom" onclick={refocus}>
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
        title="Drag to resize canvas height"
        onpointerdown={startHeightDrag}
        onpointermove={moveHeightDrag}
        onpointerup={endHeightDrag}
        onpointercancel={endHeightDrag}
      ></div>
    {/if}

    {#if editingValue}
      {@const object = shown.find((entry) => entry.id === editingValue)}
      {#if object && object.textValue !== undefined}
        {@const place = valueEditorPlace(object)}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="canvas-value-editor"
          role="group"
          aria-label="Edit value"
          style:left={`${place.x}px`}
          style:top={`${place.y}px`}
          onkeydown={handleValueEditorKeydown}
        >
          <div class="canvas-panel-head">
            <strong>
              {object.links.text ? linkLabel(object.links.text) : 'Value'}
            </strong>
            <button
              type="button"
              class="canvas-panel-close"
              aria-label="Close the value editor"
              onclick={closeValueEditor}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
          <PropertyValueEditor
            value={object.textValue}
            documents={values.linkOptions ?? values.documents}
            users={values.users}
            showType={false}
            commitInPlace
            colorInline
            loadReferenceTarget={values.loadReferenceTarget}
            ondone={closeValueEditor}
            onchange={(next) => onvalue?.(object.id, next)}
          />
        </div>
      {/if}
    {/if}

    {@render linkForm?.()}
  </div>
</div>
