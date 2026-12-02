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

  const src = $derived(
    image && isDocumentId(image.blob) ? blobUrl(image.blob) : null,
  )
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

  // FR-IMAGE-012: an image that could not be loaded is tried again once the
  // browser is back online.
  function retry(): void {
    if (failed !== null) failed = null
  }
</script>

<svelte:window ononline={retry} />

<figure class="image-block">
  {#if src && failed !== src}
    <img
      {src}
      {alt}
      width={sized ? width : undefined}
      height={sized ? height : undefined}
      loading={eager ? undefined : 'lazy'}
      decoding="async"
      draggable="false"
      onerror={() => (failed = src)}
    />
  {:else}
    <!-- FR-IMAGE-012: no broken image when the bytes cannot be read. -->
    <p class="image-block-unavailable">Image unavailable</p>
  {/if}
</figure>
