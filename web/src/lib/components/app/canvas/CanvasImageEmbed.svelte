<script lang="ts">
  import {
    cacheBlobData,
    queuedImageStatus,
    readQueuedImage,
    restoreMissingBlob,
    watchBlobQueue,
  } from '@/lib/api/blobQueue'
  import { blobUrl } from '@/lib/api/client'
  import { setCanvasImageFit } from '@/lib/app/canvas/canvasMediaObjects'
  import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
  import { routingState } from '@/lib/app/core/routing.svelte'
  import { shownImage } from '@/lib/editor/shownImages'
  import type { DocumentId } from '@/lib/models/ids'
  import Icon from '@/lib/components/common/Icon.svelte'
  import ImageBlock from '@/lib/components/media/ImageBlock.svelte'
  import {
    CANVAS_IMAGE_FITS,
    type CanvasEmbedContext,
    type CanvasImageFit,
    canvasImageFit,
  } from '@/lib/models/canvas/canvasBlock'
  import type { ImageBlockConfig } from '@/lib/models/types'

  /**
   * The content of an image block object on a canvas (FR-CANVAS-179,
   * DR-0057): the image block's own image, with its loading, uploading,
   * offline, and failed states and its Download button (FR-IMAGE-036–
   * FR-IMAGE-041), fitted inside the content box from edge to edge, or
   * filling it (FR-CANVAS-196). The box's size is the object's, so the page
   * column's width and alignment (FR-IMAGE-043–FR-IMAGE-047) have no place
   * here; only a writer's fit choice changes the object (FR-CANVAS-188).
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()

  const config = $derived(ctx.block.type === 'image' ? ctx.block.image : null)
  const canWrite = $derived(ctx.canWrite && !ctx.inView)
  const fit = $derived<CanvasImageFit>(
    ctx.block.type === 'image' ? canvasImageFit(ctx.block) : 'fit',
  )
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

  /** FR-CANVAS-196: kept in the object, so every reader sees it. */
  function choose(next: CanvasImageFit): void {
    if (canWrite && next !== fit) void setCanvasImageFit(ctx.objectId, next)
  }
</script>

<!-- FR-CANVAS-179: an image on a canvas loads once the canvas is shown. The
     page's "near the screen" test (FR-IMAGE-036) never sees it: the canvas
     scales and clips its objects, so the image block's observer never
     reports it as intersecting, and it stayed a placeholder. -->
<div
  class="canvas-image-embed"
  data-canvas-embed="image"
  data-fit={fit}
  tabindex="-1"
>
  <ImageBlock
    {image}
    eager
    {canWrite}
    networkOnline={connectionState.networkOnline}
    {blobUrl}
    {readQueuedImage}
    {queuedImageStatus}
    {watchBlobQueue}
    onBlobDownloaded={(id: DocumentId, data: Blob) => {
      void cacheBlobData(id, data, { owner: workspace.deviceOwner() })
    }}
    restoreMissingBlob={(id: DocumentId) => {
      const page = routingState.selectedId
      return page
        ? restoreMissingBlob(id, page, workspace.deviceOwner(), shownImage)
        : Promise.resolve(false)
    }}
  />
  {#if canWrite && image}
    <!-- FR-CANVAS-196: the fit, chosen on the image as a link object's
         layout is on its card (FR-LINK-042): the same row of icon buttons,
         one pressed. -->
    <div class="canvas-image-actions">
      <div class="link-layout-choice" role="group" aria-label="Image fit">
        {#each CANVAS_IMAGE_FITS as choice (choice.value)}
          <button
            type="button"
            aria-label={choice.label}
            aria-pressed={fit === choice.value}
            title={choice.label}
            data-fit-choice={choice.value}
            onclick={() => choose(choice.value)}
          >
            <Icon name={`image-${choice.value}`} size={16} />
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  /* FR-CANVAS-179: the content fills its box with no space around it; the
     image is fitted inside it (contain), so the box's letterboxing is the
     only space beside it. FR-CANVAS-196: filled, it covers the box, cropped
     about its centre. */
  .canvas-image-embed {
    position: relative;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    overflow: hidden;
  }

  .canvas-image-embed:focus {
    outline: none;
  }

  .canvas-image-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  @media (forced-colors: active) {
    .canvas-image-embed:focus-visible {
      outline-color: Highlight;
    }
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
    object-position: center;
    border-radius: 0;
  }

  .canvas-image-embed[data-fit='fill'] :global(.image-block img) {
    object-fit: cover;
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

  /* FR-CANVAS-196: the fit choice, in a bar like a link card's actions, in
     the bottom corner Download leaves free; shown, and taking the pointer,
     while the image is hovered or holds focus. */
  .canvas-image-actions {
    position: absolute;
    z-index: 1;
    inset-block-end: 6px;
    inset-inline-end: 6px;
    display: flex;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--page);
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.14);
    opacity: 0;
    pointer-events: none;
    transition: opacity 120ms ease;
  }

  .canvas-image-embed:is(:hover, :focus-within) > .canvas-image-actions {
    opacity: 1;
  }

  .canvas-image-embed:is(:hover, :focus-within) > .canvas-image-actions button {
    pointer-events: auto;
  }

  /* Where nothing can hover, or under a finger, it always shows. */
  @media (hover: none), (pointer: coarse) {
    .canvas-image-actions {
      opacity: 1;
    }

    .canvas-image-actions button {
      pointer-events: auto;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .canvas-image-actions {
      transition: none;
    }
  }
</style>
