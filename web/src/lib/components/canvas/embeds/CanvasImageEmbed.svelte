<script lang="ts">
  import ImageBlock from '@/lib/components/page/ImageBlock.svelte'
  import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'
  import type { ImageBlockConfig } from '@/lib/models/types'

  /**
   * The content of an image block object on a canvas (FR-CANVAS-179,
   * DR-0056): the image block's own image, with its loading, uploading,
   * offline, and failed states and its Download button (FR-IMAGE-036–
   * FR-IMAGE-041), fitted inside the content box from edge to edge. The
   * box's size is the object's, so the page column's width and alignment
   * (FR-IMAGE-043–FR-IMAGE-047) have no place here, and nothing in it
   * changes the object (FR-CANVAS-188).
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()

  const config = $derived(ctx.block.type === 'image' ? ctx.block.image : null)
  // FR-CANVAS-179: the image's alt is the object's text alternative; without
  // one, the object's title, as its top bar shows it.
  const image = $derived<ImageBlockConfig | null>(
    config
      ? {
          blob: config.blob,
          ...((config.alt?.trim() || ctx.text.trim())
            ? { alt: config.alt?.trim() || ctx.text.trim() }
            : {}),
        }
      : null,
  )
</script>

<!-- FR-CANVAS-179: an image on a canvas loads once the canvas is shown. The
     page's "near the screen" test (FR-IMAGE-036) never sees it: the canvas
     scales and clips its objects, so the image block's observer never
     reports it as intersecting, and it stayed a placeholder. -->
<div class="canvas-image-embed" data-canvas-embed="image">
  <ImageBlock {image} eager />
</div>

<style>
  /* FR-CANVAS-179: the content fills its box with no space around it; the
     image is fitted inside it (contain), so the box's letterboxing is the
     only space beside it. */
  .canvas-image-embed {
    position: relative;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    overflow: hidden;
  }

  .canvas-image-embed :global(.image-block) {
    block-size: 100%;
    padding: 0;
  }

  .canvas-image-embed :global(.image-block img) {
    inline-size: 100%;
    block-size: 100%;
    max-inline-size: 100%;
    object-fit: contain;
    border-radius: 0;
  }

  .canvas-image-embed :global(.image-block-placeholder) {
    inline-size: 100%;
    block-size: 100%;
    max-inline-size: 100%;
    aspect-ratio: auto;
    border-radius: 0;
  }

  .canvas-image-embed :global(.image-block-status),
  .canvas-image-embed :global(.image-block[data-in-selection]::after) {
    inset: 0;
    border-radius: 0;
  }

  /* The box clips what lies outside it: the focus ring goes inside. */
  .canvas-image-embed :global(img.image-block-focus:focus) {
    outline-offset: -2px;
  }

  .canvas-image-embed :global(:is(.image-block-badge, .image-block-download)) {
    inset-block-start: 6px;
  }
</style>
