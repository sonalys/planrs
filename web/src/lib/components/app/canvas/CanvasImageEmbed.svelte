<script lang="ts">
  import {
    cacheBlobData,
    queuedImageStatus,
    readQueuedImage,
    watchBlobQueue,
  } from "@/lib/api/blobQueue";
  import { blobUrl } from "@/lib/api/client";
  import { setCanvasImageFit } from "@/lib/app/canvas/canvasMediaObjects";
  import { connectionState, workspace } from "@/lib/app/core/connection.svelte";
  import { routingState } from "@/lib/app/core/routing.svelte";
  import type { DocumentId } from "@/lib/models/ids";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ImageBlock from "@/lib/components/media/ImageBlock.svelte";
  import {
    CANVAS_IMAGE_FITS,
    type CanvasEmbedContext,
    type CanvasImageFit,
    canvasImageFit,
    canvasImageNaturalSize,
    fittedCanvasImageRect,
  } from "@/lib/models/canvas/canvasBlock";
  import type { ImageBlockConfig } from "@/lib/models/types";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();

  const config = $derived(ctx.block.type === "image" ? ctx.block.image : null);
  const canWrite = $derived(ctx.canWrite && !ctx.inView);
  const deferred = $derived(ctx.inViewport === false);
  const fit = $derived<CanvasImageFit>(
    ctx.block.type === "image" ? canvasImageFit(ctx.block) : "fit",
  );
  const image = $derived<ImageBlockConfig | null>(
    config
      ? {
          blob: config.blob,
          ...(config.alt?.trim() || ctx.text.trim()
            ? { alt: config.alt?.trim() || ctx.text.trim() }
            : {}),
        }
      : null,
  );

  let measured = $state<{
    blob: string;
    width: number;
    height: number;
  } | null>(null);
  const naturalSize = $derived(
    canvasImageNaturalSize(ctx.block) ??
      (config && measured && measured.blob === config.blob
        ? { width: measured.width, height: measured.height }
        : null),
  );
  const stageSize = $derived.by(() => {
    if (fit !== "fit" || !naturalSize || ctx.width <= 0 || ctx.height <= 0) {
      return null;
    }
    const fitted = fittedCanvasImageRect(
      { x: 0, y: 0, width: ctx.width, height: ctx.height },
      naturalSize,
    );
    return { width: fitted.width, height: fitted.height };
  });

  function handleNaturalSize(width: number, height: number): void {
    if (config) measured = { blob: config.blob, width, height };
    ctx.onImageNaturalSize?.(width, height);
  }

  function choose(next: CanvasImageFit): void {
    if (canWrite && next !== fit) void setCanvasImageFit(ctx.objectId, next);
  }
</script>

<div
  class="canvas-image-embed"
  data-canvas-embed="image"
  data-fit={fit}
  data-selected={ctx.selected ? "" : undefined}
  tabindex="-1"
>
  <div
    class="canvas-image-stage"
    style:width={stageSize ? `${stageSize.width}px` : undefined}
    style:height={stageSize ? `${stageSize.height}px` : undefined}
  >
    <ImageBlock
      {image}
      eager
      {deferred}
      {canWrite}
      networkOnline={connectionState.networkOnline}
      {blobUrl}
      {readQueuedImage}
      readOfflineOwnedBlob={(id: DocumentId) => workspace.readOwnedCachedBlob(id)}
      {queuedImageStatus}
      {watchBlobQueue}
      onBlobDownloaded={(id: DocumentId, data: Blob) => {
        void cacheBlobData(id, data, { owner: workspace.deviceOwner() });
      }}
      restoreMissingBlob={(id: DocumentId) => {
        const page = routingState.selectedId;
        return page
          ? workspace.restoreMissingBlob(id, page)
          : Promise.resolve(false);
      }}
      onNaturalSize={handleNaturalSize}
    />
    {#if canWrite && image}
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
</div>

<style>
  .canvas-image-embed {
    position: relative;
    display: grid;
    place-items: center;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    overflow: hidden;
  }

  .canvas-image-stage {
    position: relative;
    container-type: size;
    inline-size: 100%;
    block-size: 100%;
    max-inline-size: 100%;
    max-block-size: 100%;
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
    inline-size: 100%;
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

  .canvas-image-embed[data-fit="fill"] :global(.image-block img) {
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

  .canvas-image-embed :global(img.image-block-focus:focus) {
    outline-offset: -2px;
  }

  .canvas-image-embed :global(:is(.image-block-badge, .image-block-download)) {
    inset-block-start: 6px;
  }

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

  .canvas-image-embed:is(:hover, :focus-within) .canvas-image-actions {
    opacity: 1;
  }

  .canvas-image-embed:is(:hover, :focus-within) .canvas-image-actions button {
    pointer-events: auto;
  }

  @container (block-size < 76px) {
    .canvas-image-actions {
      inset-block-start: 6px;
      inset-block-end: auto;
      inset-inline-end: 38px;
    }
  }

  @container (block-size < 44px) {
    .canvas-image-stage :global(.image-block-badge) {
      inset-block-start: 2px;
      inset-inline-start: 2px;
    }

    .canvas-image-stage :global(.image-block-download) {
      inset-block-start: 2px;
      inset-inline-end: 2px;
    }

    .canvas-image-actions {
      inset-block-start: 2px;
      inset-block-end: auto;
      inset-inline-end: 34px;
    }
  }

  @media (hover: none) {
    .canvas-image-embed[data-selected] :global(.image-block-download) {
      opacity: 1;
      pointer-events: auto;
    }
  }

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
