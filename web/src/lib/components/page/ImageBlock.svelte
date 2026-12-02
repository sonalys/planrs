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
  import {
    type QueuedImageStatus,
    queuedImageStatus,
    readQueuedImage,
    watchBlobQueue,
  } from '@/lib/api/blobQueue'
  import { blobUrl } from '@/lib/api/client'
  import { connectionState } from '@/lib/app/connection.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { rememberShownImage } from '@/lib/editor/shownImages'
  import { imageDimension } from '@/lib/models/image'
  import { isDocumentId } from '@/lib/models/ids'
  import { REDACTED_REFERENCE } from '@/lib/models/references'
  import type { ImageBlockConfig } from '@/lib/models/types'

  interface Props {
    image: ImageBlockConfig | null | undefined
    /**
     * Load the image at once, for a block near the top of the page, where it
     * may be the largest thing shown first. Other images load when they come
     * near the screen (FR-IMAGE-036).
     */
    eager?: boolean
  }

  let { image, eager = false }: Props = $props()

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
      !connectionState.networkOnline ||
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
    const local = await readQueuedImage(id).catch(() => null)
    if (token !== loadToken) return
    if (local) {
      queued = queuedImageStatus(id)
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
    if (connectionState.networkOnline) untrack(reconnect)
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
    if (!id) return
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
</script>

<svelte:window ononline={reconnect} />

<!-- The blob and the text alternative stay readable when the image is not. -->
<figure
  class="image-block"
  bind:this={figure}
  data-blob={blob ?? undefined}
  data-alt={alt}
  data-state={view.state}
  data-selected={selected ? '' : undefined}
  data-in-selection={inSelection ? '' : undefined}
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
      style:inline-size={sized ? `${width}px` : undefined}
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
</figure>
