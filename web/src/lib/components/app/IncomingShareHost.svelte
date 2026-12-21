<script lang="ts">
  import { untrack } from 'svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { connectionState } from '@/lib/app/core/connection.svelte'
  import { documentsState } from '@/lib/app/core/documents.svelte'
  import { routingState } from '@/lib/app/core/routing.svelte'
  import { sessionState } from '@/lib/app/core/session.svelte'
  import {
    clearIncomingShareError,
    consumeEmptyIncomingShareIfNeeded,
    dismissIncomingShare,
    incomingShareState,
    isIncomingShareActive,
    isIncomingShareSlotPicking,
    isIncomingShareSlotPickingOnPage,
    listShareDestinationFolders,
    listShareDestinationPages,
    notifyIncomingShareRequiresSignIn,
    placeIncomingShare,
    readIncomingShareItemPreview,
    removeIncomingShareItem,
    returnToIncomingShareDestinationPicker,
    setIncomingShareImagePlacement,
    setIncomingShareNewPageTitle,
    setIncomingShareQuery,
    setIncomingShareSelectedFolder,
    setIncomingShareSelectedPage,
    setIncomingShareTargetMode,
    syncIncomingShareDefaults,
    visibleIncomingShareItems,
  } from '@/lib/app/workspace/incomingShare.svelte'
  import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import IncomingSharePlacementBar from '@/lib/components/media/IncomingSharePlacementBar.svelte'
  import { lazyIncomingShareDialog } from './lazyRoutes'

  const shareActive = $derived(isIncomingShareActive())
  const slotPicking = $derived(isIncomingShareSlotPicking())
  const dialogVisible = $derived(shareActive && !slotPicking)
  const onWritablePage = $derived(isIncomingShareSlotPickingOnPage())

  const visibleItems = $derived(shareActive ? visibleIncomingShareItems() : [])
  const destinationPages = $derived(
    dialogVisible ? listShareDestinationPages() : [],
  )
  const destinationFolders = $derived(
    dialogVisible ? listShareDestinationFolders() : [],
  )

  $effect(() => {
    const booting = authState.booting
    const pending = incomingShareState.pending
    const signedIn = authState.session !== null
    const setupRequired = authState.setupRequired
    const invite = authState.invitationCode
    const otherAccount = sessionState.otherAccount
    if (booting || !pending) return
    if (pending.items.length === 0) {
      untrack(consumeEmptyIncomingShareIfNeeded)
      return
    }
    if (!signedIn && !setupRequired && invite === null && otherAccount === null) {
      untrack(notifyIncomingShareRequiresSignIn)
    }
  })

  $effect(() => {
    if (!dialogVisible) return
    void incomingShareState.pending?.id
    void documentsState.documents
    void workspaceIndexState.pageTree
    void routingState.selectedId
    void connectionState.networkOnline
    untrack(syncIncomingShareDefaults)
  })
</script>

{#if dialogVisible && incomingShareState.pending}
  {@const IncomingShareDialog = lazyIncomingShareDialog.get()}
  {#if IncomingShareDialog}
    <IncomingShareDialog
      items={visibleItems}
      skippedCount={incomingShareState.pending.skippedCount ?? 0}
      targetMode={incomingShareState.targetMode}
      pages={destinationPages}
      folders={destinationFolders}
      selectedPageId={incomingShareState.selectedPageId}
      selectedFolderId={incomingShareState.selectedFolderId}
      imagePlacement={incomingShareState.imagePlacement}
      newPageTitle={incomingShareState.newPageTitle}
      query={incomingShareState.query}
      networkOnline={connectionState.networkOnline}
      placing={incomingShareState.placing}
      progressText={incomingShareState.progressText}
      error={incomingShareState.error}
      readPreview={readIncomingShareItemPreview}
      onRemoveItem={removeIncomingShareItem}
      onTargetModeChange={setIncomingShareTargetMode}
      onSelectPage={setIncomingShareSelectedPage}
      onSelectFolder={setIncomingShareSelectedFolder}
      onImagePlacementChange={setIncomingShareImagePlacement}
      onNewPageTitleChange={setIncomingShareNewPageTitle}
      onQueryChange={setIncomingShareQuery}
      onDismissError={clearIncomingShareError}
      onPlace={() => void placeIncomingShare()}
      onCancel={dismissIncomingShare}
    />
  {:else if lazyIncomingShareDialog.failed}
    <dialog
      class="confirm-dialog"
      aria-labelledby="incoming-share-fallback-title"
      use:modalDialog={dismissIncomingShare}
    >
      <h1 id="incoming-share-fallback-title" class="confirm-title">
        Could not open share placement
      </h1>
      <p class="confirm-message" role="status">
        {connectionState.networkOnline
          ? 'The share placement screen could not be loaded right now. Try again, or reload if an update is available.'
          : 'The share placement screen isn’t cached on this device yet. Reconnect to place your shared files.'}
      </p>
      <div class="confirm-actions">
        <button
          type="button"
          class="secondary"
          onclick={dismissIncomingShare}
        >
          Cancel
        </button>
        <button
          type="button"
          class="primary"
          onclick={() => void lazyIncomingShareDialog.retry()}
        >
          Try again
        </button>
      </div>
    </dialog>
  {/if}
{:else if slotPicking}
  <IncomingSharePlacementBar
    items={visibleItems}
    imagePlacement={incomingShareState.imagePlacement}
    {onWritablePage}
    networkOnline={connectionState.networkOnline}
    placing={incomingShareState.placing}
    progressText={incomingShareState.progressText}
    error={incomingShareState.error}
    onImagePlacementChange={setIncomingShareImagePlacement}
    onChangePage={returnToIncomingShareDestinationPicker}
    onDismissError={clearIncomingShareError}
    onCancel={dismissIncomingShare}
  />
{/if}
