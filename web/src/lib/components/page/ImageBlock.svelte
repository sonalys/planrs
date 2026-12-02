<script lang="ts">
  import { blobUrl } from '@/lib/api/client'
  import { imageDimension } from '@/lib/models/image'
  import { isDocumentId } from '@/lib/models/ids'
  import type { ImageBlockConfig } from '@/lib/models/types'

  interface Props {
    image: ImageBlockConfig | null | undefined
    /**
     * Load the image at once, for a block near the top of the page, where it
     * may be the largest thing shown first. Other images load when they come
     * near the screen.
     */
    eager?: boolean
  }

  let { image, eager = false }: Props = $props()

  const blob = $derived(image && isDocumentId(image.blob) ? image.blob : null)
  const src = $derived(blob ? blobUrl(blob) : null)
  // FR-IMAGE-010: the natural size reserves the image's space before it
  // loads; CSS scales it down to the page width.
  const width = $derived(imageDimension(image?.width))
  const height = $derived(imageDimension(image?.height))
  const sized = $derived(width !== undefined && height !== undefined)
  // FR-IMAGE-011
  const alt = $derived(
    typeof image?.alt === 'string' && image.alt.trim() !== ''
      ? image.alt
      : 'Image',
  )
  let failed = $state<string | null>(null)
  let figure = $state<HTMLElement | null>(null)
  let selected = $state(false)

  // FR-IMAGE-012: an image that could not be loaded is tried again once the
  // browser is back online, and at growing intervals while it is shown, so
  // an image uploaded later from another device appears.
  function retry(): void {
    if (failed !== null) failed = null
  }

  const FIRST_RETRY_MS = 5_000
  const LAST_RETRY_MS = 5 * 60_000
  let retryDelay = FIRST_RETRY_MS
  $effect(() => {
    if (failed === null) return
    const timer = setTimeout(() => {
      retryDelay = Math.min(retryDelay * 2, LAST_RETRY_MS)
      retry()
    }, retryDelay)
    return () => clearTimeout(timer)
  })

  // FR-IMAGE-024, FR-IMAGE-028: a selection that holds the whole block shows
  // it as selected, as focus does.
  function trackSelection(): void {
    const selection = document.getSelection()
    const next =
      figure !== null &&
      selection !== null &&
      !selection.isCollapsed &&
      selection.containsNode(figure)
    if (next !== selected) selected = next
  }
</script>

<svelte:window ononline={retry} />
<svelte:document onselectionchange={trackSelection} />

<!-- The blob and the text alternative stay readable when the image is not. -->
<figure
  class="image-block"
  bind:this={figure}
  data-blob={blob ?? undefined}
  data-alt={alt}
  data-selected={selected ? '' : undefined}
>
  <!-- FR-IMAGE-028: the image takes focus when it is clicked or reached
       with the arrow keys; it is not a Tab stop of its own. -->
  {#if src && failed !== src}
    <img
      class="image-block-focus"
      {src}
      {alt}
      width={sized ? width : undefined}
      height={sized ? height : undefined}
      loading={eager ? undefined : 'lazy'}
      decoding="async"
      draggable="false"
      tabindex="-1"
      onload={() => (retryDelay = FIRST_RETRY_MS)}
      onerror={() => (failed = src)}
    />
  {:else}
    <!-- FR-IMAGE-012: no broken image when the bytes cannot be read; with a
         known size the message takes the image's box. -->
    <p
      class="image-block-unavailable image-block-focus"
      class:sized
      style:inline-size={sized ? `${width}px` : undefined}
      style:aspect-ratio={sized ? `${width} / ${height}` : undefined}
      tabindex="-1"
    >
      Image unavailable
    </p>
  {/if}
</figure>
