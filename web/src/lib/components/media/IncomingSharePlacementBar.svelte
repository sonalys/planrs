<script lang="ts">
  import '@/styles/incoming-share.css'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type IncomingShareImagePlacement,
    isShareImageItem,
    sharePlacementSummary,
  } from '@/lib/models/workspace/incomingShare'
  import type { AndroidIncomingShareItem } from '@/lib/utils/androidBridge'

  interface Props {
    items: readonly AndroidIncomingShareItem[]
    imagePlacement: IncomingShareImagePlacement
    onWritablePage: boolean
    networkOnline: boolean
    placing: boolean
    progressText: string
    error: string | null
    onImagePlacementChange: (placement: IncomingShareImagePlacement) => void
    onChangePage: () => void
    onDismissError: () => void
    onCancel: () => void
  }

  let {
    items,
    imagePlacement,
    onWritablePage,
    networkOnline,
    placing,
    progressText,
    error,
    onImagePlacementChange,
    onChangePage,
    onDismissError,
    onCancel,
  }: Props = $props()

  const validItems = $derived(items.filter((item) => !item.error))
  const hasValidImages = $derived(validItems.some(isShareImageItem))
  const summary = $derived(sharePlacementSummary(items))

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented || placing) return
    const target = event.target
    if (
      target instanceof Element &&
      target.closest('dialog, input, textarea, [contenteditable="true"]') !==
        null
    ) {
      return
    }
    event.preventDefault()
    onChangePage()
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<aside
  class="incoming-share-dock"
  aria-label="Choose where to place shared files"
  data-share-placement-dock
>
  {#if error}
    <div class="incoming-share-dock-error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span>{error}</span>
      <button
        type="button"
        class="secondary small"
        disabled={placing}
        onclick={onDismissError}
      >
        Dismiss
      </button>
    </div>
  {/if}

  <div class="incoming-share-dock-bar">
    <div class="incoming-share-dock-info">
      {#if placing}
        <span class="incoming-share-spinner" aria-hidden="true"></span>
      {:else}
        <span class="incoming-share-dock-badge" aria-hidden="true">
          <Icon name="plus" size={14} />
        </span>
      {/if}
      <div class="incoming-share-dock-text">
        <span class="incoming-share-dock-title">
          {#if placing}
            {progressText || 'Placing…'}
          {:else if onWritablePage}
            Tap + to place {summary}
          {:else}
            Open a writable page to place {summary}
          {/if}
        </span>
        {#if !networkOnline && !placing}
          <span class="incoming-share-dock-sub">
            <Icon name="cloud-off" size={12} />
            <span>Offline · uploads when reconnected</span>
          </span>
        {/if}
      </div>
    </div>

    <div class="incoming-share-dock-actions">
      {#if hasValidImages}
        <div
          class="incoming-share-pills"
          role="group"
          aria-label="Image block format"
        >
          <button
            type="button"
            class="incoming-share-pill"
            class:active={imagePlacement === 'image'}
            aria-pressed={imagePlacement === 'image'}
            disabled={placing}
            onclick={() => onImagePlacementChange('image')}
          >
            Image
          </button>
          <button
            type="button"
            class="incoming-share-pill"
            class:active={imagePlacement === 'file'}
            aria-pressed={imagePlacement === 'file'}
            disabled={placing}
            onclick={() => onImagePlacementChange('file')}
          >
            File
          </button>
        </div>
      {/if}

      <button
        type="button"
        class="secondary small"
        disabled={placing}
        onclick={onChangePage}
      >
        Pages
      </button>
      <button
        type="button"
        class="secondary small"
        disabled={placing}
        onclick={onCancel}
      >
        Cancel
      </button>
    </div>
  </div>
</aside>
