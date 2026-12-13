<script lang="ts" module>
  import type { Viewport } from '@/lib/models/canvas/canvas'

  // FR-CANVAS-022: where a canvas is scrolled and zoomed to is kept on the
  // device, for as long as the app stays open.
  const viewports = new Map<string, Viewport>()
  // FR-CANVAS-173: the last selection request each canvas has taken, so a
  // canvas shown again does not take it a second time.
  const takenSelections = new Map<string, number>()
</script>

<script lang="ts">
  import { onDestroy, type Snippet, tick, untrack } from 'svelte'
  import type {
    AwarenessCanvasSelection,
    AwarenessCanvasView,
    AwarenessPointer,
    AwarenessPresence,
  } from '@/lib/collab/awareness'
  import HistoryControls from '@/lib/components/common/HistoryControls.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import PresenceAvatars from '@/lib/components/common/PresenceAvatars.svelte'
  import ZoomControl from '@/lib/components/common/ZoomControl.svelte'
  import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'
  import {
    type ArrowRouteCache,
    boundsOf,
    CANVAS_DEFAULTS,
    type CanvasArrowStyle,
    type CanvasChange,
    type CanvasLayerMove,
    type CanvasLink,
    type CanvasObject,
    type CanvasObjectInit,
    type CanvasProperty,
    type CanvasShape,
    type CanvasStyle,
    type CanvasValues,
    canvasBlockNamedApart,
    fitTextBox,
    followViewport,
    leastUsedInk,
    pathBounds,
    type Point,
    readCanvasStyle,
    type Rect,
    recenter,
    rectFromPoints,
    resolveCachedArrowRoutes,
    revealViewport,
    roundCanvas,
    stepZoom,
    toCanvasPoint,
    viewOf,
    withGroups,
    zoomAt,
  } from '@/lib/models/canvas/canvas'
  import {
    type CanvasBlockKind,
    type CanvasEmbedContext,
    type CanvasImageFit,
    type CanvasLinkConfig,
    canvasBlockBarHeight,
  } from '@/lib/models/canvas/canvasBlock'
  import type { CanvasObjectId, UserId } from '@/lib/models/ids'
  import { propertyEntry } from '@/lib/models/page/properties'
  import CanvasArrowLayer from './CanvasArrowLayer.svelte'
  import CanvasObjectLayer, {
    type CanvasEditingState,
    type CanvasValueContext,
  } from './CanvasObjectLayer.svelte'
  import CanvasPropertyPopover, {
    type CanvasMenuState,
    type PanelTab,
  } from './CanvasPropertyPopover.svelte'
  import CanvasToolbar from './CanvasToolbar.svelte'
  import {
    type Attachment,
    createCanvasGestureController,
    DRAG_THRESHOLD,
    type Draft,
    type Gesture,
    isBlockObject,
    isLocked,
    measureCanvasText,
    rounded,
    type Tool,
  } from './canvasGestures'
  import { createCanvasKeyboardController } from './canvasKeyboard'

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
    oncreate: (values: CanvasObjectInit) => Promise<CanvasObjectId | null>
    onchange: (changes: CanvasChange[]) => void
    onremove: (ids: CanvasObjectId[]) => void
    onduplicate: (ids: CanvasObjectId[]) => Promise<CanvasObjectId[]>
    onlayer: (ids: CanvasObjectId[], move: CanvasLayerMove) => void
    onheight: (height: number) => void
    /**
     * Open the link form. For a new object (no `objectId`), `init` holds the
     * looks it starts with (FR-CANVAS-166, FR-CANVAS-168).
     */
    onlink: (
      objectId: CanvasObjectId | null,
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
    onunlink: (objectId: CanvasObjectId, property: CanvasProperty) => void
    onpointer?: (point: Point | null) => void
    /** FR-CANVAS-062: the objects this viewer has selected, as they change. */
    onselection?: (ids: CanvasObjectId[]) => void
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
    linkForm?: Snippet
    /**
     * FR-CANVAS-130: what a linked typed value is shown and edited with:
     * the page's documents and members, resolved references, and the
     * reference picker's options.
     */
    values?: CanvasValueContext
    /** FR-CANVAS-131: store an edited typed value of an object's text. */
    onvalue?: (objectId: CanvasObjectId, value: unknown) => void
    /**
     * FR-CANVAS-191: store the name of a list or dictionary object, which is
     * kept apart from its value. Left out where nothing may be renamed.
     */
    onrename?: (objectId: CanvasObjectId, title: string) => void
    /**
     * FR-CANVAS-195, FR-CANVAS-196: store an image object's fit. Left out
     * where it may not be changed.
     */
    onimagefit?: (objectId: CanvasObjectId, fit: CanvasImageFit) => void
    /**
     * FR-CANVAS-195: store a link object's card layout, for its `link`.
     * Left out where it may not be changed.
     */
    onlinklayout?: (
      objectId: CanvasObjectId,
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
     * they are drawn; each `key` is taken once. FR-CANVAS-194, FR-CANVAS-241:
     * `reveal` centres the non-maximized canvas viewport on them, zooming out
     * until they fit; `select: false` and `focusSurface: false` centre the
     * hosting object for a nested checklist/table deep link without replacing
     * selection or stealing focus.
     */
    selectRequest?: {
      ids: CanvasObjectId[]
      key: number
      reveal?: boolean
      select?: boolean
      focusSurface?: boolean
    } | null
    /** FR-CANVAS-233: live page undo/redo availability and actions. */
    canUndo?: boolean
    canRedo?: boolean
    onundo?: () => void
    onredo?: () => void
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
    canUndo = false,
    canRedo = false,
    onundo,
    onredo,
  }: Props = $props()

  const uid = $props.id()
  const GRID = 20

  let surface = $state<HTMLDivElement | null>(null)
  let slot = $state<HTMLDivElement | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  let toolbarRef = $state<CanvasToolbar | null>(null)
  let popoverRef = $state<CanvasPropertyPopover | null>(null)

  let tool = $state<Tool>('select')
  let selection = $state<CanvasObjectId[]>([])
  let viewport = $state<Viewport>({ x: 0, y: 0, zoom: 1 })
  let gesture = $state<Gesture | null>(null)
  let drafts = $state<Record<string, Draft>>({})
  let menu = $state<CanvasMenuState | null>(null)
  let panelTab = $state<PanelTab>('card')
  let animating = false
  let ghosts = $state<Array<{ key: number } & Partial<CanvasValues>>>([])
  let editing = $state<CanvasEditingState | null>(null)
  let expanded = $state(false)
  /** FR-CANVAS-224: true while the viewer has entered the canvas (arrows captured). */
  let entered = $state(false)
  let editingValue = $state<CanvasObjectId | null>(null)
  /** FR-CANVAS-246: preset style popup starts closed and toggles on 2nd/3rd press of the active drawing tool. */
  let nextPanelCollapsed = $state(true)
  let feedback = $state<string | null>(null)
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null
  let createGeneration = 0
  let destroyed = false
  let spaceHeld = $state(false)
  let heightDraft = $state<number | null>(null)
  let hover = $state<{ at: Point; target: Attachment | null } | null>(null)
  let ownStyle = $state<Style>(readCanvasStyle(null))
  const style = $derived(nextStyle ?? ownStyle)
  let ghostKey = 0
  let viewSize = $state({ width: 0, height: 0 })
  let viewSentAt = 0
  let viewTimer: ReturnType<typeof setTimeout> | null = null
  let viewSent = ''
  let following = $state<string | null>(null)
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

  // FR-CANVAS-173, FR-CANVAS-241: select or reveal what the app requested once
  // it is drawn and the canvas surface has measured dimensions.
  $effect(() => {
    const request = selectRequest
    if (!request || takenSelections.get(sectionId) === request.key) return
    const drawn = new Set<string>(objects.map((object) => object.id))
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
      if (request.reveal && request.select === false) {
        revealTargetObjects(picked, request.focusSurface ?? false)
        return
      }
      selection = withGroups(objects, picked)
      if (request.reveal) {
        revealSelection(request.focusSurface ?? true)
        return
      }
      if (picked.length > 0) entered = true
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

  function boundsForReveal(targets: readonly CanvasObject[]): Rect | null {
    const rects = targets.map((target) =>
      target.shape === 'arrow'
        ? (pathBounds(paths.get(target.id) ?? []) ?? target)
        : target,
    )
    return boundsOf(rects)
  }

  function centerViewportOn(targets: readonly CanvasObject[]): void {
    const bounds = boundsForReveal(targets)
    const toolbar = root?.querySelector<HTMLElement>('.canvas-toolbar')
    const covered = toolbar ? toolbar.offsetTop + toolbar.offsetHeight : 0
    if (bounds) {
      moveView(revealViewport(viewport, bounds, viewSize, 32, covered))
    }
  }

  function revealTargetObjects(
    ids: readonly CanvasObjectId[],
    focusSurface: boolean,
  ): void {
    const targets = shown.filter((object) => ids.includes(object.id))
    centerViewportOn(targets)
    if (focusSurface) {
      if (ids.length > 0) entered = true
      surface?.focus({ preventScroll: true })
    } else if (ids.length > 0 && root?.contains(document.activeElement)) {
      entered = true
    }
  }

  function revealSelection(focusSurface = true): void {
    const ids = [...selection]
    reportedSelection = ids.join(',')
    onselection?.(ids)
    centerViewportOn(selectedShapes.length > 0 ? selectedShapes : selected)
    if (focusSurface) {
      if (ids.length > 0) entered = true
      surface?.focus({ preventScroll: true })
    } else if (ids.length > 0 && root?.contains(document.activeElement)) {
      entered = true
    }
  }

  $effect.pre(() => {
    viewport = viewports.get(sectionId) ?? { x: 0, y: 0, zoom: 1 }
  })

  $effect(() => {
    void expanded
    gestures.invalidateSurfaceRect()
  })

  // FR-CANVAS-074, NFR-CANVAS-003: keep centre anchored on resize and cache
  // surface bounds across pointermove bursts.
  $effect(() => {
    const node = surface
    gestures.invalidateSurfaceRect()
    if (!node) return
    let size = { width: node.clientWidth, height: node.clientHeight }
    viewSize = size
    const onScrollOrResize = () => {
      gestures.invalidateSurfaceRect()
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
        gestures.setSurfaceRect(node.getBoundingClientRect())
        const next = { width: node.clientWidth, height: node.clientHeight }
        if (next.width === size.width && next.height === size.height) return
        const from = size
        size = next
        viewSize = next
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
      gestures.invalidateSurfaceRect()
    }
  })

  // FR-CANVAS-216: scale an overflowing diagram on narrow viewports on first display.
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

  /** FR-CANVAS-066, FR-CANVAS-248: the viewer moves the view, stops following, and closes floating menus. */
  function moveView(next: Viewport): void {
    following = null
    menu = null
    nextPanelCollapsed = true
    setViewport(next)
  }

  /** FR-CANVAS-225: pan the viewport by screen-pixel deltas. */
  function panBy(dx: number, dy: number): void {
    moveView({ ...viewport, x: viewport.x + dx, y: viewport.y + dy })
  }

  function isPresetTool(candidate: Tool): boolean {
    return (
      candidate === 'rectangle' ||
      candidate === 'ellipse' ||
      candidate === 'diamond' ||
      candidate === 'arrow' ||
      candidate === 'text'
    )
  }

  let pointerInsideRoot = false
  let pointerInsideTimer: ReturnType<typeof setTimeout> | null = null
  let focusOutTimer: ReturnType<typeof setTimeout> | null = null
  let lastFocusedInside: HTMLElement | null = null

  function clearPointerInsideRoot(): void {
    pointerInsideRoot = false
    if (pointerInsideTimer !== null) {
      clearTimeout(pointerInsideTimer)
      pointerInsideTimer = null
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener(
        'pointerup',
        scheduleClearPointerInsideRoot,
        true,
      )
      window.removeEventListener(
        'pointercancel',
        scheduleClearPointerInsideRoot,
        true,
      )
    }
  }

  function scheduleClearPointerInsideRoot(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener(
        'pointerup',
        scheduleClearPointerInsideRoot,
        true,
      )
      window.removeEventListener(
        'pointercancel',
        scheduleClearPointerInsideRoot,
        true,
      )
    }
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer)
    pointerInsideTimer = setTimeout(clearPointerInsideRoot, 0)
  }

  function markPointerInsideRoot(): void {
    pointerInsideRoot = true
    if (pointerInsideTimer !== null) clearTimeout(pointerInsideTimer)
    if (typeof window !== 'undefined') {
      window.addEventListener(
        'pointerup',
        scheduleClearPointerInsideRoot,
        true,
      )
      window.addEventListener(
        'pointercancel',
        scheduleClearPointerInsideRoot,
        true,
      )
    }
    pointerInsideTimer = setTimeout(clearPointerInsideRoot, 1500)
  }

  function handleRootFocusIn(event: FocusEvent): void {
    if (event.target instanceof HTMLElement) {
      lastFocusedInside = event.target
    }
  }

  function dismissPopupsOnLeave(): void {
    if (focusOutTimer !== null) {
      clearTimeout(focusOutTimer)
      focusOutTimer = null
    }
    nextPanelCollapsed = true
    menu = null
    if (!expanded) {
      entered = false
      // FR-CANVAS-256: reset active toolbar tool to Select when leaving an
      // inline canvas card so returning with a click does not draw inadvertently.
      if (tool !== 'select') tool = 'select'
      // FR-CANVAS-251: clear inner object selection when leaving an inline canvas card.
      if (selection.length > 0) selection = []
    }
  }

  /** FR-CANVAS-224, FR-CANVAS-247: leaving the canvas card dismisses open popups and clears entered state. */
  function handleRootFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget
    if (next instanceof Node) {
      if (root?.contains(next)) return
      dismissPopupsOnLeave()
      return
    }
    if (pointerInsideRoot) return
    const leftTarget = event.target instanceof Node ? event.target : null
    if (focusOutTimer !== null) clearTimeout(focusOutTimer)
    focusOutTimer = setTimeout(() => {
      focusOutTimer = null
      if (destroyed || !root || pointerInsideRoot) return
      const active = document.activeElement
      if (active instanceof Node && root.contains(active)) return
      if (
        (leftTarget && !leftTarget.isConnected) ||
        (lastFocusedInside && !lastFocusedInside.isConnected)
      ) {
        // A focused descendant was replaced or unmounted inside the card (e.g.
        // SearchPicker input swap or Unlink button removal); forget it so a
        // subsequent outside click/blur still dismisses popups cleanly.
        lastFocusedInside = null
        return
      }
      dismissPopupsOnLeave()
    }, 0)
  }

  // FR-CANVAS-247, FR-CANVAS-251, FR-CANVAS-256: clicking anywhere outside the
  // canvas card (including non-focusable page background) dismisses open
  // popups, clears inline selection, and resets the active tool to Select.
  $effect(() => {
    const hasOpenPopup =
      (canWrite && !menuOpen && isPresetTool(tool) && !nextPanelCollapsed) ||
      menu !== null ||
      (!expanded && (entered || selection.length > 0 || tool !== 'select'))
    if (!hasOpenPopup) return
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && root?.contains(target)) return
      clearPointerInsideRoot()
      dismissPopupsOnLeave()
    }
    window.addEventListener('pointerdown', handleOutsidePointerDown, true)
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true)
    }
  })

  function handleSurfacePointerDownCapture(event: PointerEvent): void {
    // Non-touch presses inside the canvas enter it immediately so arrow keys
    // stay captured until Escape (FR-CANVAS-224). Single-finger touch may still
    // become a page scroll (FR-CANVAS-153), so touch enters on pointerup.
    if (event.pointerType !== 'touch') entered = true
  }

  function handleSurfacePointerUp(event: PointerEvent): void {
    gestures.handlePointerUp(event)
    if (
      event.pointerType === 'touch' &&
      root?.contains(document.activeElement)
    ) {
      entered = true
    }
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
    if (!view) {
      untrack(() => (following = null))
      return
    }
    const size = viewSize
    untrack(() => setViewport(followViewport(view, size)))
  })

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
  // FR-CANVAS-090, FR-CANVAS-098, NFR-CANVAS-004: structural arrow route cache.
  const routeCache: ArrowRouteCache = new Map()
  const routes = $derived(resolveCachedArrowRoutes(routeCache, shown, outlines))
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
  const panning = $derived(tool === 'hand' || spaceHeld)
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

  // FR-CANVAS-062: the others see what this viewer has selected.
  let reportedSelection = ''
  $effect(() => {
    const ids = [...selection]
    const key = ids.join(',')
    if (key === reportedSelection) return
    reportedSelection = key
    untrack(() => onselection?.(ids))
  })

  const gestures = createCanvasGestureController({
    isDestroyed: () => destroyed,
    getSurface: () => surface,
    getCanWrite: () => canWrite,
    getExpanded: () => expanded,
    getHeight: () => height,
    getTool: () => tool,
    getShapeTool: () => shapeTool,
    getPanning: () => panning,
    getSpaceHeld: () => spaceHeld,
    getViewport: () => viewport,
    moveView,
    getBarHeight: () => barHeight,
    getStyle: () => style,
    getShown: () => shown,
    getPaths: () => paths,
    getSelection: () => selection,
    setSelection: (next) => {
      selection = next
    },
    getSelectedShapes: () => selectedShapes,
    getSelectionBounds: () => selectionBounds,
    getSingle: () => single,
    getEditedArrow: () => editedArrow,
    getGesture: () => gesture,
    setGesture: (next) => {
      gesture = next
    },
    getDrafts: () => drafts,
    setDrafts: (next) => {
      drafts = next
    },
    setHover: (next) => {
      hover = next
    },
    getHeightDraft: () => heightDraft,
    setHeightDraft: (next) => {
      heightDraft = next
    },
    hasEditing: () => editing !== null,
    commitEditing,
    clearOverlays: () => {
      menu = null
      nextPanelCollapsed = true
      editingValue = null
    },
    bumpCreateGeneration: () => {
      createGeneration += 1
    },
    flushNudge: () => keyboard.flushNudge(),
    openMenu,
    startEditing,
    removeDots,
    finishDraw,
    createObject: (init, edit = false) => {
      void create(init, edit)
    },
    showFeedback,
    onChange: (changes) => onchange(changes),
    onHeight: (next) => onheight(next),
    getOnPointer: () => onpointer,
    getOnPasteFiles: () => onpastefiles,
  })

  const keyboard = createCanvasKeyboardController({
    isDestroyed: () => destroyed,
    getRoot: () => root,
    getSurface: () => surface,
    getCanWrite: () => canWrite,
    getExpanded: () => expanded,
    getEntered: () => entered,
    setEntered: (next) => {
      entered = next
    },
    panBy,
    fitToContent,
    getTool: () => tool,
    setTool: (next) => {
      tool = next
    },
    getShapeTool: () => shapeTool,
    getNextPanelCollapsed: () => nextPanelCollapsed,
    setNextPanelCollapsed: (next) => {
      nextPanelCollapsed = next
    },
    setSpaceHeld: (held) => {
      spaceHeld = held
    },
    getViewport: () => viewport,
    viewCenter: () => gestures.viewCenter(),
    getObjects: () => objects,
    getShown: () => shown,
    getSelected: () => selected,
    getSelection: () => selection,
    setSelection: (next) => {
      selection = next
    },
    getSingle: () => single,
    getPaths: () => paths,
    getDrafts: () => drafts,
    setDrafts: (next) => {
      drafts = next
    },
    hasGesture: () => gesture !== null,
    hasMenu: () => menu !== null,
    closeMenu: () => {
      menu = null
    },
    hasArrowBend: () =>
      canWrite && !menuOpen && tool === 'arrow' && !nextPanelCollapsed,
    closeArrowBend: () => {
      nextPanelCollapsed = true
    },
    chooseArrowStyle,
    hasEditing: () => editing !== null,
    cancelEditing: () => {
      editing = null
    },
    commitEditing,
    hasEditingValue: () => editingValue !== null,
    closeValueEditor,
    bumpCreateGeneration: () => {
      createGeneration += 1
    },
    cancelActiveGesture: () => gestures.cancelActiveGesture(),
    commitDrafts: () => gestures.commitDrafts(),
    isRecentMiddleClick: () => gestures.isRecentMiddleClick(),
    openMenu: (screen) => openMenu(screen),
    chooseTool: (next) => chooseTool(next, true),
    groupSelected,
    ungroupSelected,
    duplicateSelected,
    removeSelected,
    startEditing,
    addFromPage,
    canInsert: () => Boolean(oninsert),
    openInsertMenu: (fromKey) => {
      if (!canWrite || !oninsert) return
      nextPanelCollapsed = true
      toolbarRef?.openInsertMenu(fromKey)
    },
    toggleExpanded,
    getOnExit: () => onexit,
    getOnBlockEnd: () => onblockend,
    getOnPasteFiles: () => onpastefiles,
    getOnPasteLink: () => onpastelink,
  })

  onDestroy(() => {
    destroyed = true
    gestures.destroy()
    clearPointerInsideRoot()
    if (focusOutTimer !== null) clearTimeout(focusOutTimer)
    if (feedbackTimer) clearTimeout(feedbackTimer)
    keyboard.flushNudge()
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

  function canRename(object: CanvasObject | null): boolean {
    if (!canWrite || !object?.block) return false
    if (canvasBlockNamedApart(object.block)) {
      return !!onrename && !isLocked(object, 'shape')
    }
    return !isLocked(object, 'text') && object.textValue === undefined
  }

  function focusBlockContent(id: CanvasObjectId): boolean {
    const content = surface?.querySelector<HTMLElement>(
      `[data-canvas-block-content="${CSS.escape(id)}"]`,
    )
    const first =
      content?.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
      ) ??
      content?.querySelector<HTMLElement>('[data-canvas-embed][tabindex="-1"]')
    if (!first) return false
    first.focus({ preventScroll: true })
    return true
  }

  function focusLinkAddressInput(id: CanvasObjectId): boolean {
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

  function grouped(ids: readonly CanvasObjectId[]): CanvasObjectId[] {
    return withGroups(shown, ids)
  }

  function chooseTool(next: Tool, focusSurface = false): void {
    if (next !== 'hand' && next !== 'select' && !canWrite) return
    gestures.clearPendingMove()
    createGeneration += 1
    if (editing) commitEditing()
    menu = null
    editingValue = null
    const wasSame = tool === next
    tool = next
    hover = null
    if (next !== 'select') selection = []
    // FR-CANVAS-246: 1st press selects the tool with the last preset and keeps
    // the style popup closed; 2nd press opens the anchored style popup; 3rd
    // press closes it keeping current settings.
    if (isPresetTool(next)) {
      nextPanelCollapsed = wasSame ? !nextPanelCollapsed : true
    } else {
      nextPanelCollapsed = true
    }
    entered = true
    if (focusSurface) surface?.focus({ preventScroll: true })
  }

  function chooseArrowStyle(nextStyle: CanvasArrowStyle): void {
    nextPanelCollapsed = true
    applyStyle({ arrow_style: nextStyle })
    surface?.focus({ preventScroll: true })
  }

  async function create(init: CanvasObjectInit, edit = false): Promise<void> {
    const gen = (createGeneration += 1)
    const ghost = { key: (ghostKey += 1), ...init }
    if (init.shape !== 'arrow') ghosts = [...ghosts, ghost]
    tool = 'select'
    const id = await oncreate(init)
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
      if (edit && init.shape === 'text' && (init.text ?? '').trim() === '') {
        onremove([id])
      }
      return
    }
    selection = [id]
    if (edit) {
      await tick()
      if (cancelled()) {
        if (init.shape === 'text' && (init.text ?? '').trim() === '') {
          selection = selection.filter((entry) => entry !== id)
          onremove([id])
        }
        return
      }
      editing = { id, value: init.text ?? '' }
    }
  }

  function finishDraw(shape: CanvasShape, start: Point, end: Point): void {
    const dragged = rectFromPoints(start, end)
    const tiny =
      dragged.width * viewport.zoom < DRAG_THRESHOLD * 2 &&
      dragged.height * viewport.zoom < DRAG_THRESHOLD * 2
    if (shape === 'text') {
      const box = fitTextBox(
        { ...start, width: 0, height: 0 },
        { width: 120, height: measureCanvasText('', surface, style.font_size).height },
        style.text_align,
        style.text_valign,
      )
      void create(
        {
          shape,
          ...rounded(box),
          stroke: style.text_color,
          text_color: style.text_color,
          font_size: style.font_size,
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

  function openMenu(
    screen: Point,
    hit: CanvasObject | null = null,
    dot: number | null = null,
  ): void {
    if (!canWrite) return
    entered = true
    if (hit && !selection.includes(hit.id)) selection = grouped([hit.id])
    if (selection.length === 0) return
    tool = 'select'
    nextPanelCollapsed = true
    const bounds = surface?.getBoundingClientRect()
    const width = bounds?.width ?? 0
    const boundsHeight = bounds?.height ?? 0
    // FR-CANVAS-252: keep pointer coordinates anchored at the cursor so
    // FloatingMenu flips and clamps cleanly against viewport edges.
    menu = {
      view: 'menu',
      x: width > 0 ? Math.max(0, Math.min(screen.x, width)) : Math.max(0, screen.x),
      y:
        boundsHeight > 0
          ? Math.max(0, Math.min(screen.y, boundsHeight))
          : Math.max(0, screen.y),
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
      if (!destroyed && actionsOpen) popoverRef?.focusMenu()
    })
  }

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

  function toolbarClearTop(): number {
    const bar = root?.querySelector<HTMLElement>('.canvas-toolbar')
    const clear = bar ? bar.offsetTop + bar.offsetHeight + 8 : 60
    return Math.max(60, clear)
  }

  function openProperties(): void {
    if (!menu) return
    const bounds = surface?.getBoundingClientRect()
    const width = bounds?.width ?? 0
    const height = bounds?.height ?? 0
    const panelWidth = Math.min(248, Math.max(180, window.innerWidth - 16))
    const minTop = toolbarClearTop()
    let x = Math.max(8, Math.min(menu.x, Math.max(8, width - panelWidth - 8)))
    let y = Math.max(minTop, menu.y)
    let yBottom: number | undefined
    if (bounds && width > 0 && height > 0 && selectionBounds) {
      const gap = 16
      let selLeft = selectionBounds.x * viewport.zoom + viewport.x
      let selRight =
        (selectionBounds.x + selectionBounds.width) * viewport.zoom + viewport.x
      let selTop = selectionBounds.y * viewport.zoom + viewport.y
      let selBottom =
        (selectionBounds.y + selectionBounds.height) * viewport.zoom +
        viewport.y

      // FR-CANVAS-248: gently pan the canvas viewport if needed so both the
      // selected object and its side-by-side properties popup are visible.
      let panX = 0
      const margin = 16
      if (selLeft < margin) {
        panX = margin - selLeft
      } else if (selRight > width - margin) {
        panX = width - margin - selRight
      }
      const nextRightScreen = bounds.left + selRight + panX
      const nextLeftScreen = bounds.left + selLeft + panX
      const roomRight = window.innerWidth - 8 - (nextRightScreen + gap)
      const roomLeft = nextLeftScreen - gap - 8
      if (roomRight < panelWidth && roomLeft < panelWidth) {
        const neededLeftShift = panelWidth - roomRight
        const maxSafeShift = Math.max(0, selLeft + panX - margin)
        if (neededLeftShift <= maxSafeShift) {
          panX -= neededLeftShift
        } else {
          const neededRightShift = panelWidth - roomLeft
          const maxRightShift = Math.max(0, width - margin - (selRight + panX))
          if (neededRightShift <= maxRightShift) {
            panX += neededRightShift
          }
        }
      }

      let panY = 0
      if (selTop < minTop) {
        panY = minTop - selTop
      } else if (selBottom > height - 24) {
        panY = Math.max(minTop - selTop, height - 24 - selBottom)
      }

      if (Math.abs(panX) > 2 || Math.abs(panY) > 2) {
        setViewport({
          ...viewport,
          x: Math.round(viewport.x + panX),
          y: Math.round(viewport.y + panY),
        })
        selLeft = selectionBounds.x * viewport.zoom + viewport.x
        selRight =
          (selectionBounds.x + selectionBounds.width) * viewport.zoom +
          viewport.x
        selTop = selectionBounds.y * viewport.zoom + viewport.y
        selBottom =
          (selectionBounds.y + selectionBounds.height) * viewport.zoom +
          viewport.y
      }

      const rightX = selRight + gap
      const leftX = selLeft - gap - panelWidth
      const fitsRight =
        bounds.left + rightX + panelWidth <= window.innerWidth - 8
      const fitsLeft = bounds.left + leftX >= 8
      const centerOnLeft = (selLeft + selRight) / 2 < width / 2
      if (fitsRight && (centerOnLeft || !fitsLeft)) {
        x = rightX
      } else if (fitsLeft) {
        x = leftX
      } else {
        const rightRoom = window.innerWidth - 8 - (bounds.left + selRight)
        const leftRoom = bounds.left + selLeft - 8
        x =
          rightRoom >= leftRoom
            ? Math.round(window.innerWidth - 8 - panelWidth - bounds.left)
            : Math.round(8 - bounds.left)
      }
      y = Math.max(minTop, selTop)
      yBottom = Math.max(y, selBottom)
    }
    const allText =
      selected.length > 0 && selected.every((object) => object.shape === 'text')
    panelTab = allText ? 'text' : 'card'
    nextPanelCollapsed = true
    menu = {
      view: 'properties',
      x: Math.round(x),
      y: Math.round(y),
      ...(yBottom !== undefined ? { yBottom: Math.round(yBottom) } : {}),
    }
    void tick().then(() => {
      if (!destroyed && menuOpen) popoverRef?.focusPanel()
    })
  }

  function closePanel(event?: MouseEvent): void {
    event?.stopPropagation()
    if (menu) {
      menu = null
    } else {
      nextPanelCollapsed = true
    }
    surface?.focus({ preventScroll: true })
  }

  function act(action: () => void): void {
    menu = null
    action()
    surface?.focus({ preventScroll: true })
  }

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

  function startEditing(object: CanvasObject, rename = false): void {
    if (object.block && canvasBlockNamedApart(object.block)) {
      if (rename) {
        if (!canRename(object)) return
        selection = [object.id]
        menu = null
        editing = { id: object.id, value: object.title ?? '' }
        return
      }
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
    editing = { id: object.id, value: object.text }
  }

  function closeValueEditor(): void {
    if (editingValue === null) return
    editingValue = null
    surface?.focus({ preventScroll: true })
  }

  function valueEditorPlace(object: CanvasObject): Point {
    const bounds = surface?.getBoundingClientRect()
    const x = object.x * viewport.zoom + viewport.x
    const y = (object.y + object.height) * viewport.zoom + viewport.y + 8
    const editorHeight =
      propertyEntry(object.textValue).type === 'color' ? 330 : 120
    return {
      x: Math.max(8, Math.min(x, (bounds?.width ?? 0) - 308)),
      y: Math.max(8, Math.min(y, (bounds?.height ?? 0) - editorHeight)),
    }
  }

  function commitEditing(refocus = false): void {
    const current = editing
    if (!current) return
    editing = null
    if (destroyed) return
    const object = objects.find((entry) => entry.id === current.id)
    if (!object) return
    if (refocus) surface?.focus({ preventScroll: true })
    if (object.block && canvasBlockNamedApart(object.block)) {
      if (current.value !== (object.title ?? '')) {
        onrename?.(object.id, current.value)
      }
      return
    }
    if (
      object.shape === 'text' &&
      current.value.trim() === '' &&
      !object.links.text
    ) {
      selection = selection.filter((id) => id !== object.id)
      onremove([object.id])
      return
    }
    const nextText = current.value
    const nextValues: Partial<CanvasValues> = {}
    if (nextText !== object.text) nextValues.text = nextText
    if (object.shape === 'text') {
      const measured = measureCanvasText(nextText, surface, object.font_size)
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
          nextValues[key] = box[key]
        }
      }
    }
    if (Object.keys(nextValues).length > 0) {
      onchange([{ id: object.id, values: nextValues }])
    }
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

  function applyStyle(nextStyleValues: Partial<Style>): void {
    const next = { ...style, ...nextStyleValues }
    ownStyle = next
    onstyle?.(next)
    if (!menuOpen) return
    const changes = selected.flatMap((object): CanvasChange[] => {
      const rest: Partial<CanvasValues> = { ...nextStyleValues }
      if (object.shape === 'arrow') {
        if (rest.stroke_style === 'none') delete rest.stroke_style
        delete rest.text_color
        delete rest.font_size
        delete rest.text_align
        delete rest.text_valign
      } else {
        delete rest.arrow_style
      }
      if (isBlockObject(object)) {
        delete rest.text_color
        delete rest.font_size
        delete rest.text_align
        delete rest.text_valign
      }
      // FR-CANVAS-229: resizing a text object's font refits its box around its alignment anchor.
      if (object.shape === 'text' && rest.font_size) {
        const measured = measureCanvasText(object.text, surface, rest.font_size)
        const box = rounded(
          fitTextBox(
            object,
            measured,
            rest.text_align ?? object.text_align,
            rest.text_valign ?? object.text_valign,
          ),
        )
        for (const key of ['x', 'y', 'width', 'height'] as const) {
          if (box[key] !== object[key]) rest[key] = box[key]
        }
      }
      return Object.keys(rest).length > 0 ? [{ id: object.id, values: rest }] : []
    })
    if (changes.length > 0) onchange(changes)
  }

  function renameSelected(): void {
    const object = single
    menu = null
    if (object && canRename(object)) startEditing(object, true)
  }

  function refocus(event: MouseEvent): void {
    if (event.detail === 0) return
    if ((event.target as HTMLElement | null)?.closest('summary, input')) {
      return
    }
    surface?.focus({ preventScroll: true })
  }

  function zoomBy(direction: 1 | -1): void {
    entered = true
    moveView(
      zoomAt(viewport, gestures.viewCenter(), stepZoom(viewport.zoom, direction)),
    )
  }

  function resetZoom(): void {
    entered = true
    moveView(zoomAt(viewport, gestures.viewCenter(), 1))
  }

  /** FR-CANVAS-249: frame all visible canvas objects inside the viewport (button or F). */
  function fitToContent(): void {
    entered = true
    const bounds = boundsForReveal(shown)
    if (!bounds) {
      moveView({ x: 0, y: 0, zoom: 1 })
      return
    }
    const toolbar = root?.querySelector<HTMLElement>('.canvas-toolbar')
    const covered = toolbar ? toolbar.offsetTop + toolbar.offsetHeight : 0
    const bottomControls = root?.querySelector<HTMLElement>(
      '.canvas-bottom-controls',
    )
    const bottomClearance = bottomControls
      ? Math.min(viewSize.height * 0.35, bottomControls.offsetHeight + 18)
      : 0
    const usable = {
      width: viewSize.width,
      height: Math.max(120, viewSize.height - bottomClearance),
    }
    moveView(revealViewport({ x: 0, y: 0, zoom: 1 }, bounds, usable, 32, covered))
  }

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
    nextPanelCollapsed = true
    if (!expanded) {
      entered = true
      expanded = true
      await tick()
      if (destroyed) return
      gestures.invalidateSurfaceRect()
      if (moves) {
        const animation = root?.animate([inPlace, filling], timing)
        void animation?.finished
          .catch(() => undefined)
          .finally(() => {
            if (!destroyed) gestures.invalidateSurfaceRect()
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
      gestures.invalidateSurfaceRect()
    }
    surface?.focus({ preventScroll: true })
  }

  function linkAnchor(property: CanvasProperty): string {
    return `[data-canvas="${CSS.escape(sectionId)}"] [data-canvas-link="${property}"]`
  }

  function addFromPage(): void {
    nextPanelCollapsed = true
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
      { ...style, fill: leastUsedInk(objects) },
    )
  }

  function wheelAction(node: HTMLElement) {
    return gestures.wheel(node)
  }

  function twoFingersAction(node: HTMLElement) {
    return gestures.twoFingers(node)
  }
</script>

<svelte:window onkeydown={keyboard.handleWindowKeydown} />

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
    data-canvas-entered={entered || expanded ? '' : undefined}
    style:--canvas-inverse={1 / viewport.zoom}
    style:--canvas-follow={followed?.color}
    onkeydown={keyboard.handleRootKeydown}
    onpointerdowncapture={markPointerInsideRoot}
    onfocusin={handleRootFocusIn}
    onfocusout={handleRootFocusOut}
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
      aria-describedby={`${uid}-key-hint`}
      data-tool={tool}
      style:--canvas-grid={`${(viewport.zoom < 0.5 ? GRID * 5 : GRID) * viewport.zoom}px`}
      style:--canvas-grid-x={`${viewport.x}px`}
      style:--canvas-grid-y={`${viewport.y}px`}
      use:wheelAction
      use:twoFingersAction
      onpointerdowncapture={handleSurfacePointerDownCapture}
      onpointerdown={gestures.handlePointerDown}
      onpointermove={gestures.handlePointerMove}
      onpointerup={handleSurfacePointerUp}
      onpointercancel={gestures.handlePointerCancel}
      onpointerleave={gestures.leavePointer}
      onauxclickcapture={gestures.handleAuxClick}
      ondblclick={gestures.handleDoubleClick}
      oncontextmenu={gestures.handleContextMenu}
      onkeydowncapture={keyboard.handleKeydownCapture}
      onkeydown={keyboard.handleKeydown}
      onkeyup={keyboard.handleKeyup}
      onblur={() => (spaceHeld = false)}
      onpaste={keyboard.handlePaste}
      ondragover={gestures.handleDragOver}
      ondrop={gestures.handleDrop}
      data-canvas-paste={canWrite && (onpastefiles || onpastelink)
        ? ''
        : undefined}
    >
      <div
        class="canvas-world"
        style:transform={`translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`}
      >
        <CanvasObjectLayer
          {sectionId}
          {shown}
          {paths}
          {routes}
          {selection}
          {selections}
          hiddenArrowId={gesture?.kind === 'end' && gesture.moved
            ? gesture.id
            : null}
          {canWrite}
          {inView}
          viewportZoom={viewport.zoom}
          {barHeight}
          {editing}
          {values}
          {linkLabel}
          {blockContent}
          {ghosts}
          {drawing}
          {style}
          {selectionBounds}
          {selectedGroup}
          {selectedShapes}
          onEditInput={(value) => {
            if (editing) editing.value = value
          }}
          onEditorKeydown={keyboard.handleEditorKeydown}
          onTitleKeydown={keyboard.handleTitleKeydown}
          onCommitEditing={() => commitEditing()}
          onCollapseExpanded={() => {
            if (expanded) expanded = false
          }}
        />

        <CanvasArrowLayer
          {shown}
          {outlines}
          {paths}
          {routes}
          {selection}
          {canWrite}
          {gesture}
          {tool}
          {hover}
          {style}
          {editedArrow}
          zoom={viewport.zoom}
        />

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

    <CanvasToolbar
      bind:this={toolbarRef}
      {uid}
      {canWrite}
      {tool}
      arrowStyle={style.arrow_style}
      nextPanelOpen={canWrite && !menuOpen && isPresetTool(tool) && !nextPanelCollapsed}
      hasInsert={Boolean(oninsert)}
      onChooseTool={chooseTool}
      onAddFromPage={addFromPage}
      onInsert={(kind) =>
        oninsert?.(kind, toCanvasPoint(viewport, gestures.viewCenter()))}
      onOpenInsertMenu={() => {
        nextPanelCollapsed = true
      }}
      onFocusSurface={() => surface?.focus({ preventScroll: true })}
    />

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

    <CanvasPropertyPopover
      bind:this={popoverRef}
      {uid}
      {canWrite}
      {tool}
      {shapeTool}
      {menu}
      {actionsOpen}
      {menuOpen}
      {editedArrow}
      {single}
      {selected}
      {selectedShapes}
      {selectionBounds}
      {viewport}
      {expanded}
      {style}
      {barHeight}
      canRenameSingle={canRename(single)}
      {canGroup}
      {canUngroup}
      {nextPanelCollapsed}
      {panelTab}
      {linkLabel}
      {linkAnchor}
      getRoot={() => root}
      getSurface={() => surface}
      onAct={act}
      onRemoveDots={removeDots}
      onOpenProperties={openProperties}
      onRenameSelected={renameSelected}
      onGroupSelected={groupSelected}
      onUngroupSelected={ungroupSelected}
      onDuplicateSelected={() => void duplicateSelected()}
      onLayer={onlayer}
      onRemoveSelected={removeSelected}
      onSelectTab={(tab) => {
        panelTab = tab
      }}
      onClosePanel={closePanel}
      onApplyStyle={applyStyle}
      onChange={onchange}
      onImageFit={onimagefit}
      onLinkLayout={onlinklayout}
      onLink={(objectId, property, anchor, at) =>
        onlink(objectId, property, anchor, at)}
      onUnlink={onunlink}
    />

    <div class="canvas-bottom-controls">
      {#if canWrite && onundo && onredo}
        <HistoryControls
          class="canvas-history"
          {canUndo}
          {canRedo}
          {onundo}
          {onredo}
          onclick={refocus}
        />
      {/if}
      <div class="canvas-controls-island">
        <ZoomControl
          variant="inline"
          class="canvas-zoom"
          zoom={viewport.zoom}
          onzoomstep={zoomBy}
          onresetzoom={resetZoom}
          onclick={refocus}
        />
        <div class="canvas-fit-reveal">
          <div class="canvas-fit-reveal-inner">
            <span
              class="canvas-controls-separator"
              aria-hidden="true"
            ></span>
            <button
              type="button"
              class="canvas-fit-btn has-key"
              aria-label="Fit canvas to view"
              aria-keyshortcuts="f"
              title="Fit to view"
              onclick={(event) => {
                fitToContent()
                refocus(event)
              }}
            >
              <Icon name="fit" size={15} />
              <span class="canvas-fit-label">Fit</span>
              <span class="canvas-fit-key" aria-hidden="true">F</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    {#if canWrite && !expanded}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="canvas-height-handle"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize canvas height"
        title="Drag to resize canvas height"
        onpointerdown={gestures.startHeightDrag}
        onpointermove={gestures.moveHeightDrag}
        onpointerup={gestures.endHeightDrag}
        onpointercancel={gestures.endHeightDrag}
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
          onkeydown={keyboard.handleValueEditorKeydown}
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

    <span id={`${uid}-key-hint`} class="visually-hidden">
      {entered || expanded
        ? 'Inside canvas; use arrow keys to pan or move selection, press Escape to exit.'
        : 'Press Enter to enter the canvas; use arrow keys to move between blocks.'}
    </span>
    {@render linkForm?.()}
  </div>
</div>
