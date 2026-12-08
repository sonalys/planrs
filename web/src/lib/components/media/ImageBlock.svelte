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
    defaultBlobUrl,
    imageAlign,
    imageDimension,
    imageDisplayWidth,
  } from '@/lib/models/page/image'
  import { type DocumentId, isDocumentId } from '@/lib/models/ids'
  import { REDACTED_REFERENCE } from '@/lib/models/page/references'
  import type { ImageBlockConfig } from '@/lib/models/types'
  import {
    type ImageView,
    createImageLoader,
    downloadName,
    imageViewMessage,
    observeNearViewport,
  } from './imageLoader'
  import {
    IMAGE_ALIGNMENTS,
    MAX_WIDTH_PERCENT,
    computeMinWidthPercent,
    computeWidthPercent,
    createImageResizeController,
    measureImageColumnWidth,
  } from './imageResize'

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

  let view = $state<ImageView>({ state: 'idle' })
  /** FR-IMAGE-038: an image queued on this device, waiting or uploading. */
  let queued = $state<QueuedImageStatus | null>(null)
  /** The download started; it never goes back to waiting for the screen. */
  let started = $state(false)
  let figure = $state<HTMLElement | null>(null)
  let selected = $state(false)
  /** FR-IMAGE-042: wholly in a selection that holds other content too. */
  let inSelection = $state(false)

  const message = $derived(imageViewMessage(view))
  /** Once true it stays: a block moved down does not start over. */
  const active = $derived(eager || started)

  /** FR-IMAGE-047: the shown width in percent of the page column. */
  let sliderColumn = $state(0)
  const minPercent = $derived(computeMinWidthPercent(sliderColumn))
  const widthPercent = $derived(
    computeWidthPercent(sliderColumn, shownWidth ?? width, minPercent),
  )

  /**
   * FR-IMAGE-045: the layout panel is open. It opens from its button, as the
   * canvas opens its property editor from a menu, so it covers nothing until
   * asked for; it closes on Escape, from its button, and when focus leaves
   * the block.
   */
  let layoutOpen = $state(false)
  let layoutToggle = $state<HTMLButtonElement | null>(null)

  function focusTarget(): HTMLElement | null {
    return figure?.querySelector<HTMLElement>('.image-block-focus') ?? null
  }

  const loader = createImageLoader({
    getBlob: () => blob,
    isNetworkOnline: () => networkOnline,
    blobUrl: (id) => blobUrl(id),
    readQueuedImage: () => readQueuedImage,
    queuedImageStatus: () => queuedImageStatus,
    rememberShownImage,
    getView: () => view,
    setView: (next) => {
      view = next
    },
    getQueued: () => queued,
    setQueued: (status) => {
      queued = status
    },
    isStarted: () => started,
    hasFocus: () => focusTarget() === document.activeElement,
    restoreFocus: async () => {
      await tick()
      focusTarget()?.focus({ preventScroll: true })
    },
  })

  const resize = createImageResizeController({
    isEditable: () => editable,
    getAlign: () => align,
    getFigure: () => figure,
    getFallbackWidth: () => shownWidth ?? width,
    getDraftWidth: () => draftWidth,
    setDraftWidth: (next) => {
      draftWidth = next
    },
    onLayout: () => onlayout,
  })

  /**
   * FR-IMAGE-040: the **Retry** button. It goes away as the block loads, so
   * focus moves to the image's box first and is not dropped on the page.
   */
  function retryPressed(): void {
    focusTarget()?.focus({ preventScroll: true })
    loader.retryNow()
  }

  function measureColumn(): void {
    sliderColumn = measureImageColumnWidth(figure)
  }

  function slideWidth(event: Event): void {
    const percent = Number((event.currentTarget as HTMLInputElement).value)
    // The column may have changed since the panel opened.
    measureColumn()
    resize.slideWidth(percent, sliderColumn)
  }

  function toggleLayout(): void {
    layoutOpen = !layoutOpen
    if (layoutOpen) measureColumn()
  }

  function layoutFocusOut(event: FocusEvent): void {
    const to = event.relatedTarget
    if (!(to instanceof Node) || !figure?.contains(to)) layoutOpen = false
  }

  function layoutKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !layoutOpen) return
    event.preventDefault()
    event.stopPropagation()
    layoutOpen = false
    layoutToggle?.focus({ preventScroll: true })
  }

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

  $effect(() => {
    if (networkOnline) untrack(loader.reconnect)
  })

  // FR-IMAGE-036: the first blocks load at once; the others when they come
  // within a screen of being shown.
  $effect(() => {
    if (eager || started || !figure) return
    return observeNearViewport(figure, () => {
      started = true
    })
  })

  $effect(() => {
    const id = blob
    if (!active) return
    untrack(() => {
      started = true
      loader.activateBlob(id)
    })
    return () => loader.stop()
  })

  // Never leave an object URL behind.
  $effect(() => () => loader.revoke())

  // FR-IMAGE-038: the label follows the queued image's upload, and goes once
  // the server has it.
  $effect(() => {
    const id = blob
    if (!id || !watchBlobQueue) return
    return watchBlobQueue((changed, event) => {
      if (changed === id) loader.handleQueueEvent(event)
    })
  })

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

  // The handle goes away with write access or in reorder mode: a resize
  // under way ends with it, unstored.
  $effect(() => {
    if (!editable) untrack(resize.cancelResize)
  })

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
</script>

<svelte:window ononline={loader.reconnect} />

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
      onerror={() => loader.undrawable(url)}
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
      onpointerdown={resize.startResize}
      onpointermove={resize.moveResize}
      onpointerup={resize.endResize}
      onpointercancel={resize.cancelResize}
      onlostpointercapture={resize.cancelResize}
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
          {#each IMAGE_ALIGNMENTS as choice (choice.value)}
            <button
              type="button"
              class="image-block-choice"
              data-choice={`align:${choice.value}`}
              aria-pressed={align === choice.value}
              aria-label={choice.label}
              title={choice.label}
              onclick={() => resize.chooseAlign(choice.value)}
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
          onchange={resize.commitSlider}
        />
      </div>
      {#if storedWidth !== undefined}
        <button
          type="button"
          class="image-block-layout-reset"
          onclick={resize.resetSize}
        >
          Original size
        </button>
      {/if}
    </div>
  {/if}
</figure>
