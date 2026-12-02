<script lang="ts">
  import { blobUrl } from '@/lib/api/client'
  import { imageDimension } from '@/lib/models/image'
  import { isDocumentId } from '@/lib/models/ids'
  import type { ImageBlockConfig } from '@/lib/models/types'

  interface Props {
    image: ImageBlockConfig | null | undefined
  }

  let { image }: Props = $props()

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
</script>

<figure class="image-block">
  {#if src && failed !== src}
    <img
      {src}
      {alt}
      width={sized ? width : undefined}
      height={sized ? height : undefined}
      loading="lazy"
      decoding="async"
      draggable="false"
      onerror={() => (failed = src)}
    />
  {:else}
    <!-- FR-IMAGE-012: no broken image when the bytes cannot be read. -->
    <p class="image-block-unavailable">Image unavailable</p>
  {/if}
</figure>
