<script lang="ts">
  import {
    cacheBlobData,
    hasQueuedUpload,
    queuedImageStatus,
    readQueuedImage,
    watchBlobQueue,
  } from "@/lib/api/blobQueue";
  import { blobUrl } from "@/lib/api/client";
  import { connectionState, workspace } from "@/lib/app/core/connection.svelte";
  import { routingState } from "@/lib/app/core/routing.svelte";
  import FileBlock from "@/lib/components/media/FileBlock.svelte";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import type { DocumentId } from "@/lib/models/ids";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();

  const file = $derived(ctx.block.type === "file" ? ctx.block.file : null);
  const canWrite = $derived(ctx.canWrite && !ctx.inView);
</script>

<div class="canvas-file-embed" data-canvas-embed="file" tabindex="-1">
  <FileBlock
    {file}
    eager
    {canWrite}
    networkOnline={connectionState.networkOnline}
    {blobUrl}
    {hasQueuedUpload}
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
  />
</div>

<style>
  .canvas-file-embed {
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    overflow: auto;
    background: var(--surface);
  }

  .canvas-file-embed:focus {
    outline: none;
  }

  .canvas-file-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .canvas-file-embed :global(.file-card) {
    box-sizing: border-box;
    min-block-size: 100%;
    border: none;
    border-radius: 0;
  }

  @media (forced-colors: active) {
    .canvas-file-embed:focus-visible {
      outline-color: Highlight;
    }
  }
</style>
