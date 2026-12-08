<script module lang="ts">
  /**
   * FR-IMAGE-024, FR-IMAGE-028: every image block on the page follows the
   * selection through one document listener, which looks at the selection
   * once per change; a collapsed one (typing) selects no block.
   */
  type SelectionWatcher = (selection: Selection | null) => void

  const selectionWatchers = new Set<SelectionWatcher>()

  function selectionChanged(): void {
    const selection = document.getSelection()
    const ranged = selection !== null && !selection.isCollapsed ? selection : null
    for (const watch of selectionWatchers) watch(ranged)
  }

  function watchSelection(watch: SelectionWatcher): () => void {
    if (selectionWatchers.size === 0) {
      document.addEventListener('selectionchange', selectionChanged)
    }
    selectionWatchers.add(watch)
    return () => {
      selectionWatchers.delete(watch)
      if (selectionWatchers.size === 0) {
        document.removeEventListener('selectionchange', selectionChanged)
      }
    }
  }
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { rememberShownImage } from '@/lib/editor/shownImages'
  import {
    type BlobQueueEvent,
    type ImageLayout,
    type QueuedImageStatus,
    MIN_IMAGE_DISPLAY_WIDTH,
    defaultBlobUrl,
    imageAlign,
    imageDimension,
    imageDisplayWidth,
  } from '@/lib/models/page/image'
  import { type DocumentId, isDocumentId } from '@/lib/models/ids'
  import { REDACTED_REFERENCE } from '@/lib/models/page/references'
  import type { ImageBlockConfig } from '@/lib/models/types'

  interface Props {
    image: ImageBlockConfig | null | undefined
    /**
     * Load the image at once, for a block near the top of the page, where it
     * may be the largest thing shown first. Other images load when they come
     * near the screen (FR-IMAGE-036).
     */
    eager?: boolean
    /**
     * FR-IMAGE-045: the member can write the page, so the image offers its
     * resize handle and layout panel.
     */
    canWrite?: boolean
    /**
     * FR-IMAGE-044, FR-IMAGE-046: store a new layout; resolves once it is
     * stored or refused.
     */
    onlayout?: (layout: ImageLayout) => unknown
    /** Whether the app currently considers the network reachable (FR-IMAGE-039). */
    networkOnline?: boolean
    /** Resolve a blob id to its download URL. */
    blobUrl?: (id: DocumentId) => string
    /** Read bytes for an image still queued on this device (FR-IMAGE-031). */
    readQueuedImage?: (id: DocumentId) => Promise<Blob | null>
    /** Read current upload status of a queued image (FR-IMAGE-038). */
    queuedImageStatus?: (id: DocumentId) => QueuedImageStatus | null
    /** Observe queued image status transitions (FR-IMAGE-038). */
    watchBlobQueue?: (
      listener: (blob: DocumentId, event: BlobQueueEvent) => void,
    ) => () => void
  }

  let {
    image,
    eager = false,
    canWrite = false,
    onlayout,
    networkOnline = true,
    blobUrl = defaultBlobUrl,
    readQueuedImage,
    queuedImageStatus,
    watchBlobQueue,
  }: Props = $props()

  /** FR-IMAGE-046: the choices of the layout panel, as the canvas has them. */
  const ALIGNMENTS = [
    { value: 'left', label: 'Align left' },
    { value: 'center', label: 'Align centre' },
    { value: 'right', label: 'Align right' },
  ] as const

  /** FR-IMAGE-047: the width slider, in percent of the page column. */
  const MIN_WIDTH_PERCENT = 10
  const MAX_WIDTH_PERCENT = 100

  /** FR-IMAGE-041: the file extension of each image media type. */
  const EXTENSIONS: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/svg+xml': 'svg',
  }

  /**
   * FR-IMAGE-041: the name a downloaded image is saved under: its text
   * alternative and the extension of the bytes' media type, or the text
   * alternative alone for a type without one. A name that already ends with
   * the extension keeps it once.
   */
  function downloadName(name: string, type: string): string {
    const extension = EXTENSIONS[type.split(';')[0]?.trim().toLowerCase() ?? '']
    if (!extension) return name
    const lower = name.toLowerCase()
    const endings = extension === 'jpg' ? ['.jpg', '.jpeg'] : [`.${extension}`]
    return endings.some((ending) => lower.endsWith(ending))
      ? name
      : `${name}.${extension}`
  }

  /** FR-IMAGE-040: the wording of a reference the member cannot read. */
  const REDACTED_IMAGE_REASON =
    'This image was removed, or you do not have access to it.'

  /** The first wait before trying again, doubled up to the last. */
  const FIRST_RETRY_MS = 5_000
  const LAST_RETRY_MS = 5 * 60_000

  /**
   * What the block shows (FR-IMAGE-036–FR-IMAGE-040): nothing asked yet,
   * the bytes arriving, the image, or why it is not shown.
   */
  type View =
    | { state: 'idle' }
    | { state: 'loading'; loaded: number; total: number | null }
    | { state: 'shown'; url: string; type: string }
    | { state: 'uploading' }
    | { state: 'offline' }
    | { state: 'redacted' }
    | { state: 'failed' }

  const uid = $props.id()
  const blob = $derived(image && isDocumentId(image.blob) ? image.blob : null)
  // FR-IMAGE-010, FR-IMAGE-012: the natural size reserves the image's box
  // before it is shown; CSS scales it down to the page width.
  const width = $derived(imageDimension(image?.width))
  const height = $derived(imageDimension(image?.height))
  const sized = $derived(width !== undefined && height !== undefined)
  // FR-IMAGE-011
  const alt = $derived(
    typeof image?.alt === 'string' && image.alt.trim() !== ''
      ? image.alt
      : 'Image',
  )
  // FR-IMAGE-043, FR-IMAGE-046: the width and place a writer gave it.
  const storedWidth = $derived(imageDisplayWidth(image?.displayWidth))
  const align = $derived(imageAlign(image?.align) ?? 'left')
  /** The width shown while a resize is under way, before it is stored. */
  let draftWidth = $state<number | null>(null)
  const shownWidth = $derived(draftWidth ?? storedWidth)
  const editable = $derived(canWrite && onlayout !== undefined)

  let view = $state<View>({ state: 'idle' })
  /** FR-IMAGE-038: an image queued on this device, waiting or uploading. */
  let queued = $state<QueuedImageStatus | null>(null)
  /** The download started; it never goes back to waiting for the screen. */
  let started = $state(false)
  let figure = $state<HTMLElement | null>(null)
  let selected = $state(false)
  /** FR-IMAGE-042: wholly in a selection that holds other content too. */
  let inSelection = $state(false)

  const message = $derived.by(() => {
    switch (view.state) {
      case 'loading':
        return 'Loading image…'
      case 'uploading':
        return 'This image is still being uploaded.'
      case 'offline':
        return 'This image is not available offline.'
      case 'redacted':
        return REDACTED_IMAGE_REASON
      case 'failed':
        return 'This image could not be loaded.'
      default:
        return ''
    }
  })

  let shownBlob: string | null = null
  let objectUrl: string | null = null
  /** Takes the shown bytes back out of the registry a copy reads. */
  let forgetShown: (() => void) | null = null
  let controller: AbortController | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelay = FIRST_RETRY_MS
  /** Bumped by every load and stop; an older load's answer is ignored. */
  let loadToken = 0
  /** The load under way, until it settles or is stopped. */
  let loading: number | null = null

  function offline(): boolean {
    return (
      !networkOnline ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    )
  }

  /** Abandon the load under way and the retry waiting. */
  function stop(): void {
    loadToken += 1
    loading = null
    controller?.abort()
    controller = null
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
  }

  function revoke(): void {
    if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    objectUrl = null
    forgetShown?.()
    forgetShown = null
  }

  /** FR-IMAGE-037, FR-IMAGE-040: try again at growing intervals. */
  function retryLater(atLeast = 0): void {
    if (retryTimer !== null) clearTimeout(retryTimer)
    const delay = Math.max(atLeast, retryDelay)
    retryDelay = Math.min(retryDelay * 2, LAST_RETRY_MS)
    retryTimer = setTimeout(() => {
      retryTimer = null
      void load()
    }, delay)
  }

  function failed(): void {
    view = { state: 'failed' }
    retryLater()
  }

  /** No answer: offline (FR-IMAGE-039), or a dropped connection (FR-IMAGE-040). */
  function unreachable(): void {
    if (offline()) view = { state: 'offline' }
    else failed()
  }

  function focusTarget(): HTMLElement | null {
    return figure?.querySelector<HTMLElement>('.image-block-focus') ?? null
  }

  /** Show the bytes through an object URL, keeping focus on the block. */
  async function show(data: Blob): Promise<void> {
    let url: string
    try {
      url = URL.createObjectURL(data)
    } catch {
      failed()
      return
    }
    const hadFocus = focusTarget() === document.activeElement
    revoke()
    objectUrl = url
    // FR-IMAGE-025: a copy takes these bytes, not a new download.
    if (shownBlob) forgetShown = rememberShownImage(shownBlob, data)
    view = { state: 'shown', url, type: data.type }
    retryDelay = FIRST_RETRY_MS
    if (!hadFocus) return
    await tick()
    focusTarget()?.focus({ preventScroll: true })
  }

  /** FR-BLOB-024: how long the server asks to wait, in milliseconds. */
  function retryAfter(response: Response): number {
    const seconds = Number(response.headers.get('Retry-After'))
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 0
  }

  function contentLength(response: Response): number | null {
    const length = Number(response.headers.get('Content-Length'))
    return Number.isFinite(length) && length > 0 ? length : null
  }

  /** Read the body, saying how much has arrived (FR-IMAGE-036). */
  async function readBody(
    response: Response,
    progress: (loaded: number) => void,
  ): Promise<Blob> {
    const type = response.headers.get('Content-Type') ?? ''
    const reader = response.body?.getReader()
    if (!reader) return response.blob()
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let loaded = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      loaded += value.byteLength
      progress(loaded)
    }
    return new Blob(chunks, { type })
  }

  async function load(): Promise<void> {
    stop()
    const token = loadToken
    loading = token
    try {
      await loadImage(token)
    } finally {
      if (loading === token) loading = null
    }
  }

  async function loadImage(token: number): Promise<void> {
    const id = blob
    if (!id) {
      // FR-IMAGE-012: not a blob id; nothing to ask, now or later.
      view = { state: 'redacted' }
      return
    }
    // FR-IMAGE-031, FR-IMAGE-038: an image queued here shows from the device.
    const local = readQueuedImage
      ? await readQueuedImage(id).catch(() => null)
      : null
    if (token !== loadToken) return
    if (local) {
      queued = queuedImageStatus?.(id) ?? null
      await show(local)
      return
    }
    queued = null
    if (offline()) {
      view = { state: 'offline' }
      return
    }
    const abort = new AbortController()
    controller = abort
    // A redacted image asked again keeps saying so until bytes arrive.
    if (view.state !== 'redacted') {
      view = { state: 'loading', loaded: 0, total: null }
    }
    let response: Response
    try {
      response = await fetch(blobUrl(id), {
        credentials: 'include',
        signal: abort.signal,
      })
    } catch {
      if (token === loadToken) unreachable()
      return
    }
    if (token !== loadToken) return
    if (response.status === 409) {
      // FR-IMAGE-037: still being uploaded from another device.
      view = { state: 'uploading' }
      retryLater(retryAfter(response))
      return
    }
    if (response.status === 404) {
      // FR-IMAGE-040: removed, or not readable; it looks the same. Access
      // can arrive later (FR-IMAGE-022): ask again at growing intervals.
      view = { state: 'redacted' }
      retryLater()
      return
    }
    if (!response.ok) {
      failed()
      return
    }
    const total = contentLength(response)
    view = { state: 'loading', loaded: 0, total }
    let data: Blob
    try {
      data = await readBody(response, (loaded) => {
        if (token === loadToken) view = { state: 'loading', loaded, total }
      })
    } catch {
      if (token === loadToken) unreachable()
      return
    }
    if (token !== loadToken) return
    await show(data)
  }

  /** The image the bytes made cannot be drawn. */
  function undrawable(url: string): void {
    if (view.state !== 'shown' || view.url !== url) return
    // Bytes that draw nothing are not an image to copy.
    forgetShown?.()
    forgetShown = null
    failed()
  }

  /** The connection coming back, and the queue dropping the device's copy. */
  function retryNow(): void {
    retryDelay = FIRST_RETRY_MS
    void load()
  }

  /**
   * FR-IMAGE-040: the **Retry** button. It goes away as the block loads, so
   * focus moves to the image's box first and is not dropped on the page.
   */
  function retryPressed(): void {
    focusTarget()?.focus({ preventScroll: true })
    retryNow()
  }

  // FR-IMAGE-039, FR-IMAGE-040: back online, try what could not be loaded.
  // The app and the browser both say so; a load already under way for one
  // of them is not started over for the other.
  function reconnect(): void {
    if (!started || blob === null || loading !== null) return
    if (
      view.state === 'offline' ||
      view.state === 'failed' ||
      view.state === 'uploading' ||
      view.state === 'redacted'
    ) {
      retryNow()
    }
  }

  $effect(() => {
    if (networkOnline) untrack(reconnect)
  })

  /**
   * The box that scrolls the block, where "near the screen" is measured: an
   * ancestor that scrolls vertically now, or else the viewport. A box that
   * only may scroll would make "a screen" its own small height.
   */
  function scrollRoot(element: Element): Element | null {
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight <= node.clientHeight) continue
      if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node
    }
    return null
  }

  // FR-IMAGE-036: the first blocks load at once; the others when they come
  // within a screen of being shown.
  $effect(() => {
    if (eager || started || !figure) return
    if (typeof IntersectionObserver !== 'function') {
      started = true
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        started = true
      },
      { root: scrollRoot(figure), rootMargin: '100% 0px' },
    )
    observer.observe(figure)
    return () => observer.disconnect()
  })

  /** Once true it stays: a block moved down does not start over. */
  const active = $derived(eager || started)

  $effect(() => {
    const id = blob
    if (!active) return
    untrack(() => {
      started = true
      if (id !== shownBlob) {
        // Another image: its own box, from nothing.
        shownBlob = id
        revoke()
        queued = null
        view = { state: 'idle' }
        retryDelay = FIRST_RETRY_MS
      }
      void load()
    })
    return stop
  })

  // Never leave an object URL behind.
  $effect(() => revoke)

  // FR-IMAGE-038: the label follows the queued image's upload, and goes once
  // the server has it.
  $effect(() => {
    const id = blob
    if (!id || !watchBlobQueue) return
    return watchBlobQueue((changed, event) => {
      if (changed !== id) return
      if (event === 'sent') {
        queued = null
      } else if (event === 'dropped') {
        // The device's copy is gone without reaching the server (refused,
        // FR-IMAGE-032): show what the server has, not the bytes it lacks.
        queued = null
        if (started) retryNow()
      } else if (queued !== null) {
        queued = event
      }
    })
  })

  /** A range around `node`, from just before it to just after it. */
  function rangeAround(node: Node): Range {
    const range = document.createRange()
    range.selectNode(node)
    return range
  }

  /** Whether `outer` reaches from before `inner` starts to after it ends. */
  function encloses(outer: Range, inner: Range): boolean {
    return (
      outer.compareBoundaryPoints(Range.START_TO_START, inner) <= 0 &&
      outer.compareBoundaryPoints(Range.END_TO_END, inner) >= 0
    )
  }

  // FR-IMAGE-024: `selected` while a selection holds the whole block.
  // FR-IMAGE-042: `inSelection` while it does so together with other
  // content, which shows the selection tint; the border is focus's alone
  // (FR-IMAGE-028). Decided from the ranges, as copy and cut read them
  // (FR-SECTION-057): the browser's own `containsNode` answers from the
  // selection it paints, which the page editor's select all hides.
  $effect(() =>
    watchSelection((selection) => {
      const element = figure
      let covered = false
      let shared = false
      if (selection !== null && element?.parentNode) {
        const own = rangeAround(element)
        // A click selects the block's frame on the page, and nothing else.
        const block = rangeAround(
          element.closest('[data-section-widget-frame]') ?? element,
        )
        for (let index = 0; index < selection.rangeCount; index += 1) {
          const range = selection.getRangeAt(index)
          if (!encloses(range, own)) continue
          covered = true
          if (selection.rangeCount > 1 || !encloses(block, range)) shared = true
        }
      }
      if (covered !== selected) selected = covered
      if (shared !== inSelection) inSelection = shared
    }),
  )

  /**
   * FR-IMAGE-043: the widest the image may be, the content width of the box
   * that holds its block (the page column).
   */
  function columnWidth(): number {
    const block = figure?.closest<HTMLElement>('[data-page-section]') ?? figure
    const holder = block?.parentElement
    if (!holder) return figure?.getBoundingClientRect().width ?? 0
    const style = getComputedStyle(holder)
    const padding =
      (Number.parseFloat(style.paddingInlineStart) || 0) +
      (Number.parseFloat(style.paddingInlineEnd) || 0)
    return Math.max(MIN_IMAGE_DISPLAY_WIDTH, holder.clientWidth - padding)
  }

  /** The width the image is shown at now, in pixels. */
  function currentWidth(): number {
    const shown = figure?.querySelector<HTMLElement>('.image-block-focus')
    return shown?.getBoundingClientRect().width ?? shownWidth ?? width ?? 0
  }

  function clampWidth(value: number, column: number): number {
    return Math.round(
      Math.min(Math.max(value, MIN_IMAGE_DISPLAY_WIDTH), Math.max(column, MIN_IMAGE_DISPLAY_WIDTH)),
    )
  }

  /**
   * Counts the resize gestures, so a store that settles late leaves the
   * draft of a gesture that started after it alone.
   */
  let gesture = 0

  /**
   * FR-IMAGE-044: store a layout once, then show what is stored; the draft
   * width stays on screen until then, so the image does not jump back.
   */
  async function storeLayout(layout: ImageLayout): Promise<void> {
    const mine = gesture
    try {
      await onlayout?.(layout)
    } finally {
      if (mine === gesture && !resizing) draftWidth = null
    }
  }

  /** A resize under way with the handle (FR-IMAGE-043). */
  let resizing: {
    pointerId: number
    startX: number
    startWidth: number
    column: number
    /** How the width follows the pointer: both sides of a centred image. */
    factor: number
    /** The pointer moved; a press that did not move resizes nothing. */
    moved: boolean
  } | null = null

  function startResize(event: PointerEvent): void {
    if (!editable || event.button !== 0 || !event.isPrimary) return
    // No text selection, no block selection, and no drag of the block.
    event.preventDefault()
    event.stopPropagation()
    const handle = event.currentTarget as HTMLElement
    gesture += 1
    resizing = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: currentWidth(),
      column: columnWidth(),
      factor: align === 'center' ? 2 : align === 'right' ? -1 : 1,
      moved: false,
    }
    handle.setPointerCapture(event.pointerId)
  }

  function moveResize(event: PointerEvent): void {
    const current = resizing
    if (!current || event.pointerId !== current.pointerId) return
    event.preventDefault()
    const dx = event.clientX - current.startX
    if (!current.moved && Math.abs(dx) < 2) return
    current.moved = true
    draftWidth = clampWidth(current.startWidth + dx * current.factor, current.column)
  }

  function endResize(event: PointerEvent): void {
    const current = resizing
    if (!current || event.pointerId !== current.pointerId) return
    resizing = null
    const next = draftWidth
    // FR-IMAGE-044: one write, when the handle is let go; a press that did
    // not move, or came back where it started, changes nothing.
    if (!current.moved || next === null || next === Math.round(current.startWidth)) {
      draftWidth = null
      return
    }
    void storeLayout({ displayWidth: next })
  }

  /** A gesture the browser took away (a cancel) changes nothing. */
  function cancelResize(): void {
    if (!resizing) return
    resizing = null
    draftWidth = null
  }

  // The handle goes away with write access or in reorder mode: a resize
  // under way ends with it, unstored.
  $effect(() => {
    if (!editable) untrack(cancelResize)
  })

  /** FR-IMAGE-047: the shown width in percent of the page column. */
  let sliderColumn = $state(0)
  /**
   * FR-IMAGE-047: the slider starts at 10 percent, or at the smallest width
   * an image takes (48 pixels) on a narrow column.
   */
  const minPercent = $derived(
    sliderColumn
      ? Math.min(
          MAX_WIDTH_PERCENT,
          Math.max(
            MIN_WIDTH_PERCENT,
            Math.ceil((MIN_IMAGE_DISPLAY_WIDTH / sliderColumn) * 100),
          ),
        )
      : MIN_WIDTH_PERCENT,
  )
  const widthPercent = $derived.by(() => {
    const column = sliderColumn
    const shown = shownWidth ?? width
    if (!column || !shown) return MAX_WIDTH_PERCENT
    return Math.min(
      MAX_WIDTH_PERCENT,
      Math.max(minPercent, Math.round((Math.min(shown, column) / column) * 100)),
    )
  })

  function measureColumn(): void {
    sliderColumn = columnWidth()
  }

  function slideWidth(event: Event): void {
    const percent = Number((event.currentTarget as HTMLInputElement).value)
    // The column may have changed since the panel opened.
    measureColumn()
    gesture += 1
    draftWidth = clampWidth((percent / 100) * sliderColumn, sliderColumn)
  }

  function commitSlider(): void {
    const next = draftWidth
    if (next === null) return
    void storeLayout({ displayWidth: next })
  }

  /**
   * FR-IMAGE-047: the natural size again. The button goes away with the
   * stored width, so focus moves to the image first and the panel stays
   * (FR-IMAGE-045).
   */
  function resetSize(): void {
    draftWidth = null
    figure
      ?.querySelector<HTMLElement>('.image-block-focus')
      ?.focus({ preventScroll: true })
    void storeLayout({ displayWidth: null })
  }

  /**
   * FR-IMAGE-045: the layout panel is open. It opens from its button, as the
   * canvas opens its property editor from a menu, so it covers nothing until
   * asked for; it closes on Escape, from its button, and when focus leaves
   * the block.
   */
  let layoutOpen = $state(false)
  let layoutToggle = $state<HTMLButtonElement | null>(null)

  function toggleLayout(): void {
    layoutOpen = !layoutOpen
    if (layoutOpen) measureColumn()
  }

  function layoutFocusOut(event: FocusEvent): void {
    const to = event.relatedTarget
    if (!(to instanceof Node) || !figure?.contains(to)) layoutOpen = false
  }

  // Where a click does not focus a button (Safari, Firefox on macOS), focus
  // may never be in the block: a press outside it, or Escape anywhere,
  // closes the panel as well.
  $effect(() => {
    if (!layoutOpen) return
    const press = (event: PointerEvent): void => {
      if (event.target instanceof Node && figure?.contains(event.target)) return
      layoutOpen = false
    }
    const key = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      layoutOpen = false
    }
    document.addEventListener('pointerdown', press, true)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', press, true)
      document.removeEventListener('keydown', key)
    }
  })

  function layoutKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !layoutOpen) return
    event.preventDefault()
    event.stopPropagation()
    layoutOpen = false
    layoutToggle?.focus({ preventScroll: true })
  }

  /** FR-IMAGE-046 */
  function chooseAlign(value: (typeof ALIGNMENTS)[number]['value']): void {
    if (value === align) return
    void storeLayout({ align: value })
  }
</script>

<svelte:window ononline={reconnect} />

<!-- The blob and the text alternative stay readable when the image is not. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<figure
  class="image-block"
  bind:this={figure}
  data-blob={blob ?? undefined}
  data-alt={alt}
  data-state={view.state}
  data-selected={selected ? '' : undefined}
  data-in-selection={inSelection ? '' : undefined}
  data-align={align}
  data-resizing={draftWidth !== null ? '' : undefined}
  data-layout-open={layoutOpen ? '' : undefined}
  onfocusout={editable ? layoutFocusOut : undefined}
  onkeydown={editable ? layoutKeydown : undefined}
>
  <!-- FR-IMAGE-028: the image takes focus when it is clicked or reached
       with the arrow keys; it is not a Tab stop of its own. -->
  {#if view.state === 'shown'}
    {@const url = view.url}
    <img
      class="image-block-focus"
      src={url}
      {alt}
      width={sized ? width : undefined}
      height={sized ? height : undefined}
      style:inline-size={shownWidth !== undefined ? `${shownWidth}px` : undefined}
      decoding="async"
      draggable="false"
      tabindex="-1"
      onerror={() => undrawable(url)}
    />
    {#if queued}
      <!-- FR-IMAGE-038 -->
      <span class="image-block-badge" data-queued={queued}>
        {queued === 'uploading' ? 'Uploading…' : 'Waiting to upload'}
      </span>
    {/if}
    <!-- FR-IMAGE-041: saves the bytes the block shows (its object URL), with
         no new request. Shown on hover and focus; it is the block's one Tab
         stop, reached with Tab from the focused image. Not draggable, so a
         press on it never drags the block. Its click is its own: the page
         editor around the block calls off a click while a selection stands
         (the end of a text drag), and the block is selected while it has
         focus (FR-IMAGE-024). -->
    <a
      class="image-block-download"
      href={url}
      download={downloadName(alt, view.type)}
      draggable="false"
      aria-label={`Download ${alt}`}
      onclickcapture={(event) => event.stopPropagation()}
    >
      <Icon name="download" />
    </a>
  {:else}
    <!-- FR-IMAGE-012: never a broken image. The image's box, named by its
         text alternative, says why the image is not shown yet. -->
    <div
      class="image-block-placeholder image-block-focus"
      class:sized
      class:skeleton={view.state === 'idle' || view.state === 'loading'}
      style:inline-size={shownWidth !== undefined
        ? `${shownWidth}px`
        : sized
          ? `${width}px`
          : undefined}
      style:aspect-ratio={sized ? `${width} / ${height}` : undefined}
      role="img"
      aria-label={alt}
      aria-describedby={message ? `${uid}-state` : undefined}
      tabindex="-1"
    ></div>
    <div class="image-block-status" data-state={view.state}>
      {#if view.state === 'loading' && view.total !== null}
        <!-- FR-IMAGE-036: how much has arrived. -->
        <progress
          class="image-block-progress"
          max={view.total}
          value={view.loaded}
          aria-label={`Downloading ${alt}`}
        ></progress>
      {:else if view.state === 'loading' || view.state === 'uploading'}
        <progress
          class="image-upload-spinner"
          aria-label={view.state === 'loading'
            ? `Downloading ${alt}`
            : `${alt} is being uploaded`}
        ></progress>
      {/if}
      {#if view.state === 'redacted'}
        <strong class="image-block-redacted" aria-hidden="true">
          {REDACTED_REFERENCE}
        </strong>
      {/if}
      {#if message}
        <!-- Read as the description of the image's box. -->
        <span class="image-block-message" id={`${uid}-state`} aria-hidden="true">
          {message}
        </span>
      {/if}
      {#if view.state === 'failed'}
        <!-- FR-IMAGE-040 -->
        <button
          type="button"
          class="secondary small image-block-retry"
          aria-label={`Retry ${alt}`}
          onclick={retryPressed}
        >
          Retry
        </button>
      {/if}
    </div>
  {/if}
  {#if editable}
    <!-- FR-IMAGE-043: the handle is for a pointer; the width slider of the
         layout panel is its keyboard and single-click equivalent
         (FR-IMAGE-047), so the handle is no stop of its own. -->
    <span
      class="image-block-resize"
      aria-hidden="true"
      data-side={align === 'right' ? 'start' : 'end'}
      onpointerdown={startResize}
      onpointermove={moveResize}
      onpointerup={endResize}
      onpointercancel={cancelResize}
      onlostpointercapture={cancelResize}
    ></span>
    <!-- FR-IMAGE-045: the button that opens the image's layout, over its
         top-right corner beside Download, shown as Download is
         (FR-IMAGE-041). It draws the
         alignment in force. Not draggable, and its click is its own, as for
         Download. -->
    <button
      type="button"
      class="image-block-layout-toggle"
      bind:this={layoutToggle}
      draggable="false"
      aria-label={`Layout of ${alt}`}
      title="Image layout"
      aria-expanded={layoutOpen}
      aria-controls={`${uid}-layout`}
      onclick={toggleLayout}
    >
      <span class="align-glyph" data-align={align} aria-hidden="true"></span>
    </button>
    <div
      class="image-block-layout"
      id={`${uid}-layout`}
      role="group"
      aria-label={`Layout of ${alt}`}
      hidden={!layoutOpen}
    >
      <div class="image-block-layout-field">
        <span class="image-block-layout-name" id={`${uid}-align`}>Align</span>
        <div
          class="image-block-layout-choices"
          role="group"
          aria-labelledby={`${uid}-align`}
        >
          {#each ALIGNMENTS as choice (choice.value)}
            <button
              type="button"
              class="image-block-choice"
              data-choice={`align:${choice.value}`}
              aria-pressed={align === choice.value}
              aria-label={choice.label}
              title={choice.label}
              onclick={() => chooseAlign(choice.value)}
            >
              <span class="align-glyph" data-align={choice.value} aria-hidden="true"
              ></span>
            </button>
          {/each}
        </div>
      </div>
      <div class="image-block-layout-field">
        <label class="image-block-layout-name" for={`${uid}-width`}>Width</label>
        <input
          id={`${uid}-width`}
          class="image-block-width"
          type="range"
          min={minPercent}
          max={MAX_WIDTH_PERCENT}
          step="1"
          value={widthPercent}
          aria-valuetext={`${widthPercent}% of the page width`}
          onpointerdown={measureColumn}
          oninput={slideWidth}
          onchange={commitSlider}
        />
      </div>
      {#if storedWidth !== undefined}
        <button
          type="button"
          class="image-block-layout-reset"
          onclick={resetSize}
        >
          Original size
        </button>
      {/if}
    </div>
  {/if}
</figure>
