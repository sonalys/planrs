<script lang="ts">
  import { untrack } from "svelte";
  import { readQueuedImage } from "@/lib/api/blobQueue";
  import { blobUrl } from "@/lib/api/client";
  import { connectionState, workspace } from "@/lib/app/core/connection.svelte";
  import { routingState } from "@/lib/app/core/routing.svelte";
  import {
    blobPickerState,
    clearBlobPickerUploadError,
    closeBlobPicker,
    loadMoreBlobs,
    refreshBlobPicker,
    selectExistingBlob,
    setBlobPickerQuery,
    uploadNewFromPicker,
  } from "@/lib/app/page/blobPicker.svelte";
  import type { DocumentId } from "@/lib/models/ids";
  import { createLazyComponent } from "@/lib/utils/lazyComponent.svelte";

  const lazyBlobPickerDialog = createLazyComponent(
    () => import("@/lib/components/media/BlobPickerDialog.svelte"),
  );

  async function readLocalPreview(
    id: DocumentId,
    queued: boolean,
  ): Promise<Blob | null> {
    if (queued) {
      const local = await readQueuedImage(id).catch(() => null);
      if (local) return local;
    }
    return workspace.readOwnedCachedBlob(id);
  }
  $effect(() => {
    const selected = routingState.selectedId;
    const targetPage = blobPickerState.open?.page ?? null;
    if (targetPage !== null && selected !== targetPage) {
      untrack(closeBlobPicker);
    }
  });
  $effect(() => {
    const online = connectionState.networkOnline;
    if (online && blobPickerState.open && blobPickerState.offlineMode) {
      untrack(refreshBlobPicker);
    }
  });
</script>

{#if blobPickerState.open}
  {@const BlobPickerDialog = lazyBlobPickerDialog.get()}
  {#if BlobPickerDialog}
    <BlobPickerDialog
      mode={blobPickerState.open.mode}
      items={blobPickerState.items}
      query={blobPickerState.query}
      loading={blobPickerState.loading}
      loadingMore={blobPickerState.loadingMore}
      hasMore={blobPickerState.nextCursor !== null}
      offlineMode={blobPickerState.offlineMode}
      error={blobPickerState.error}
      uploadError={blobPickerState.uploadError}
      onDismissUploadError={clearBlobPickerUploadError}
      {blobUrl}
      {readLocalPreview}
      onQueryChange={setBlobPickerQuery}
      onLoadMore={loadMoreBlobs}
      onRetry={refreshBlobPicker}
      onSelect={(item, dims) => {
        const full = blobPickerState.items.find((entry) => entry.id === item.id);
        if (full) void selectExistingBlob(full, dims);
      }}
      onUploadFiles={uploadNewFromPicker}
      onClose={closeBlobPicker}
    />
  {/if}
{/if}
