<script lang="ts">
  import '@/styles/incoming-share.css'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import type { DocumentId } from '@/lib/models/ids'
  import { formatCoordinates } from '@/lib/models/map/map'
  import {
    fileCategory,
    fileCategoryLabel,
    fileExtension,
    formatFileSize,
  } from '@/lib/models/page/file'
  import { splitTitleEmoji } from '@/lib/models/page/pageModel'
  import {
    buildSharePageGroups,
    filterShareFolders,
    type IncomingShareImagePlacement,
    type IncomingShareTargetMode,
    isShareImageItem,
    type ShareDestinationFolder,
    type ShareDestinationPage,
    shareDialogHeading,
  } from '@/lib/models/workspace/incomingShare'
  import type {
    AndroidIncomingShareItem,
    AndroidIncomingSharePreview,
  } from '@/lib/utils/androidBridge'

  interface Props {
    items: readonly AndroidIncomingShareItem[]
    skippedCount: number
    targetMode: IncomingShareTargetMode
    pages: readonly ShareDestinationPage[]
    folders: readonly ShareDestinationFolder[]
    selectedPageId: DocumentId | null
    selectedFolderId: string | null
    imagePlacement: IncomingShareImagePlacement
    newPageTitle: string
    query: string
    networkOnline: boolean
    placing: boolean
    progressText: string
    error: string | null
    readPreview?: (
      itemId: string,
    ) => Promise<AndroidIncomingSharePreview | null>
    onRemoveItem: (itemId: string) => void
    onTargetModeChange: (mode: IncomingShareTargetMode) => void
    onSelectPage: (id: DocumentId) => void
    onSelectFolder: (id: string) => void
    onImagePlacementChange: (placement: IncomingShareImagePlacement) => void
    onNewPageTitleChange: (title: string) => void
    onQueryChange: (query: string) => void
    onDismissError: () => void
    onPlace: () => void
    onCancel: () => void
  }

  let {
    items,
    skippedCount,
    targetMode,
    pages,
    folders,
    selectedPageId,
    selectedFolderId,
    imagePlacement,
    newPageTitle,
    query,
    networkOnline,
    placing,
    progressText,
    error,
    readPreview,
    onRemoveItem,
    onTargetModeChange,
    onSelectPage,
    onSelectFolder,
    onImagePlacementChange,
    onNewPageTitleChange,
    onQueryChange,
    onDismissError,
    onPlace,
    onCancel,
  }: Props = $props()

  const uid = $props.id()
  const titleId = `${uid}-title`
  const searchId = `${uid}-search`
  const newTitleId = `${uid}-new-page-title`

  let dialogEl = $state<HTMLDialogElement | null>(null)
  let previews = $state<Record<string, string>>({})
  let failedPreviews = $state<Record<string, boolean>>({})
  const requestedPreviewIds = new Set<string>()
  let unmounted = false

  const heading = $derived(shareDialogHeading(items))
  const validItems = $derived(items.filter((item) => !item.error))
  const hasValidImages = $derived(validItems.some(isShareImageItem))
  const pageGroups = $derived(buildSharePageGroups(pages, query))
  const visiblePages = $derived(pageGroups.flatMap((group) => group.items))
  const filteredFolders = $derived(filterShareFolders(folders, query))
  const trimmedQuery = $derived(query.trim())

  const selectedPageAvailable = $derived(
    selectedPageId !== null &&
      pages.some((page) => page.id === selectedPageId && !page.offlineExcluded),
  )
  const selectedFolderAvailable = $derived(
    selectedFolderId !== null &&
      folders.some((folder) => folder.id === selectedFolderId),
  )
  const canSubmit = $derived(
    !placing &&
      validItems.length > 0 &&
      (targetMode === 'existing-page'
        ? selectedPageAvailable
        : selectedFolderAvailable),
  )

  function handleDialogClose(): void {
    if (placing) return
    onCancel()
  }

  $effect(() => {
    if (!dialogEl) return
    dialogEl.setAttribute('closedby', placing ? 'none' : 'any')
  })

  $effect(() => {
    const loader = readPreview
    if (!loader) return
    for (const item of items) {
      if (item.error || !isShareImageItem(item)) continue
      if (requestedPreviewIds.has(item.id)) continue
      requestedPreviewIds.add(item.id)
      void loader(item.id)
        .then((result) => {
          if (unmounted || !result?.dataUrl) return
          previews = { ...previews, [item.id]: result.dataUrl }
        })
        .catch(() => {})
    }
  })

  $effect(() => () => {
    unmounted = true
  })

  function previewSrc(item: AndroidIncomingShareItem): string | null {
    const src = previews[item.id] ?? null
    if (!src || failedPreviews[item.id]) return null
    return src
  }

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') {
      return
    }
    if (targetMode === 'existing-page') {
      const selectable = visiblePages.filter((page) => !page.offlineExcluded)
      if (selectable.length === 0) return
      if (event.key === 'Enter') {
        if (canSubmit) {
          event.preventDefault()
          onPlace()
        }
        return
      }
      event.preventDefault()
      const currentIndex = selectable.findIndex(
        (page) => page.id === selectedPageId,
      )
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const nextIndex =
        currentIndex < 0
          ? 0
          : (currentIndex + delta + selectable.length) % selectable.length
      onSelectPage(selectable[nextIndex].id)
      return
    }
    if (filteredFolders.length === 0) return
    if (event.key === 'Enter') {
      if (canSubmit) {
        event.preventDefault()
        onPlace()
      }
      return
    }
    event.preventDefault()
    const currentIndex = filteredFolders.findIndex(
      (folder) => folder.id === selectedFolderId,
    )
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const nextIndex =
      currentIndex < 0
        ? 0
        : (currentIndex + delta + filteredFolders.length) %
          filteredFolders.length
    onSelectFolder(filteredFolders[nextIndex].id)
  }

  function handleNewTitleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && canSubmit) {
      event.preventDefault()
      onPlace()
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="incoming-share-dialog"
  aria-labelledby={titleId}
  use:modalDialog={handleDialogClose}
>
  <header class="incoming-share-header">
    <h1 id={titleId} class="incoming-share-title">{heading}</h1>
    <button
      type="button"
      class="drawer-close"
      aria-label="Cancel sharing"
      disabled={placing}
      onclick={handleDialogClose}
    >
      <Icon name="close" size={18} />
    </button>
  </header>

  <div class="incoming-share-items" aria-label="Shared items">
    {#each items as item (item.id)}
      {@const imageItem = isShareImageItem(item)}
      {@const src = previewSrc(item)}
      {@const category = fileCategory(item.mimeType, item.name)}
      {@const ext = fileExtension(item.name, item.mimeType)}
      <div
        class="incoming-share-item"
        class:has-error={Boolean(item.error)}
        data-category={category}
        data-share-item={item.id}
      >
        {#if imageItem && src}
          <img
            class="incoming-share-thumb"
            {src}
            alt=""
            decoding="async"
            draggable="false"
            onerror={() => {
              failedPreviews = { ...failedPreviews, [item.id]: true }
            }}
          />
        {:else}
          <span class="incoming-share-file-icon" aria-hidden="true">
            <Icon name={imageItem ? 'image' : 'file'} size={17} />
            {#if ext}
              <span class="incoming-share-file-ext">{ext}</span>
            {/if}
          </span>
        {/if}

        <div class="incoming-share-item-body">
          <span class="incoming-share-item-name">{item.name}</span>
          {#if item.error}
            <span class="incoming-share-item-error">{item.error}</span>
          {:else}
            <span class="incoming-share-item-meta">
              <span>{formatFileSize(item.size)}</span>
              <span aria-hidden="true">·</span>
              <span>{fileCategoryLabel(category)}</span>
              {#if item.coordinates}
                <span aria-hidden="true">·</span>
                <span class="incoming-share-item-location">
                  <Icon name="map-pin" size={11} />
                  <span>
                    {formatCoordinates(item.coordinates.lat, item.coordinates.lng)}
                  </span>
                </span>
              {/if}
            </span>
          {/if}
        </div>

        {#if items.length > 1}
          <button
            type="button"
            class="incoming-share-item-remove"
            aria-label={`Remove ${item.name}`}
            disabled={placing}
            onclick={() => onRemoveItem(item.id)}
          >
            <Icon name="close" size={15} />
          </button>
        {/if}
      </div>
    {/each}
  </div>

  {#if skippedCount > 0}
    <div class="incoming-share-banner info" role="status">
      <Icon name="alert-circle" size={15} />
      <span>
        {skippedCount === 1
          ? '1 additional item was skipped (maximum 50 at once).'
          : `${skippedCount} additional items were skipped (maximum 50 at once).`}
      </span>
    </div>
  {/if}

  {#if !networkOnline}
    <div class="incoming-share-banner warn" role="status">
      <Icon name="cloud-off" size={15} />
      <span>
        Offline · Files will be saved on this device and uploaded when you
        reconnect.
      </span>
    </div>
  {/if}

  {#if error}
    <div class="incoming-share-banner error" role="alert">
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

  <div
    class="incoming-share-mode-bar"
    role="tablist"
    aria-label="Destination type"
  >
    <button
      type="button"
      role="tab"
      class="incoming-share-mode-tab"
      class:active={targetMode === 'existing-page'}
      aria-selected={targetMode === 'existing-page'}
      disabled={placing}
      onclick={() => onTargetModeChange('existing-page')}
    >
      <Icon name="page" size={15} />
      <span>Add to page</span>
    </button>
    <button
      type="button"
      role="tab"
      class="incoming-share-mode-tab"
      class:active={targetMode === 'new-page'}
      aria-selected={targetMode === 'new-page'}
      disabled={placing}
      onclick={() => onTargetModeChange('new-page')}
    >
      <Icon name="folder-plus" size={15} />
      <span>New page</span>
    </button>
  </div>

  <div class="incoming-share-controls">
    {#if targetMode === 'existing-page'}
      <div class="incoming-share-search-wrap">
        <label class="visually-hidden" for={searchId}>
          Search destination pages
        </label>
        <span class="incoming-share-search-icon" aria-hidden="true">
          <Icon name="search" size={15} />
        </span>
        <!-- svelte-ignore a11y_autofocus -->
        <input
          id={searchId}
          class="incoming-share-search"
          type="search"
          value={query}
          placeholder="Search pages or folders…"
          autocomplete="off"
          spellcheck="false"
          disabled={placing}
          autofocus
          oninput={(event) =>
            onQueryChange((event.currentTarget as HTMLInputElement).value)}
          onkeydown={handleSearchKeydown}
        />
      </div>
    {:else}
      <div class="incoming-share-field">
        <label class="incoming-share-label" for={newTitleId}>Page title</label>
        <input
          id={newTitleId}
          class="incoming-share-title-input"
          type="text"
          value={newPageTitle}
          maxlength={200}
          placeholder="Untitled"
          disabled={placing}
          oninput={(event) =>
            onNewPageTitleChange((event.currentTarget as HTMLInputElement).value)}
          onkeydown={handleNewTitleKeydown}
        />
      </div>
      {#if folders.length > 5}
        <div class="incoming-share-search-wrap">
          <label class="visually-hidden" for={searchId}>
            Search destination folders
          </label>
          <span class="incoming-share-search-icon" aria-hidden="true">
            <Icon name="search" size={15} />
          </span>
          <input
            id={searchId}
            class="incoming-share-search"
            type="search"
            value={query}
            placeholder="Filter folders…"
            autocomplete="off"
            spellcheck="false"
            disabled={placing}
            oninput={(event) =>
              onQueryChange((event.currentTarget as HTMLInputElement).value)}
            onkeydown={handleSearchKeydown}
          />
        </div>
      {/if}
    {/if}
  </div>

  <div class="incoming-share-list-wrap">
    {#if targetMode === 'existing-page'}
      {#if pageGroups.length === 0}
        <div class="incoming-share-empty">
          {#if trimmedQuery !== ''}
            <p>No writable pages match “{trimmedQuery}”.</p>
            <button
              type="button"
              class="secondary small"
              disabled={placing}
              onclick={() => onQueryChange('')}
            >
              Clear search
            </button>
          {:else}
            <p>No writable pages available yet.</p>
            {#if folders.length > 0}
              <button
                type="button"
                class="secondary small"
                disabled={placing}
                onclick={() => onTargetModeChange('new-page')}
              >
                Create a new page instead
              </button>
            {/if}
          {/if}
        </div>
      {:else}
        {#each pageGroups as group (group.key)}
          <div class="incoming-share-group">
            <div class="incoming-share-group-heading" aria-hidden="true">
              {group.label}
            </div>
            <ul
              class="incoming-share-listbox"
              role="listbox"
              aria-label={group.label}
            >
              {#each group.items as page (page.id)}
                {@const parts = splitTitleEmoji(page.title)}
                {@const selected = selectedPageId === page.id && !page.offlineExcluded}
                <li role="presentation">
                  <button
                    type="button"
                    role="option"
                    class="incoming-share-option"
                    class:selected
                    aria-selected={selected}
                    disabled={placing || Boolean(page.offlineExcluded)}
                    data-target-page={page.id}
                    onclick={() => onSelectPage(page.id)}
                  >
                    <span class="incoming-share-option-icon" aria-hidden="true">
                      {#if parts.emoji}
                        {parts.emoji}
                      {:else}
                        <Icon name="page" size={16} />
                      {/if}
                    </span>
                    <span class="incoming-share-option-body">
                      <span class="incoming-share-option-top">
                        <span class="incoming-share-option-title">
                          {parts.text || page.title}
                        </span>
                        {#if page.isCurrent}
                          <span class="incoming-share-option-badge">Current</span>
                        {/if}
                        {#if page.offlineExcluded}
                          <span class="incoming-share-option-badge">Offline</span>
                        {/if}
                      </span>
                      {#if page.folderPath}
                        <span class="incoming-share-option-subtitle">
                          {page.folderPath}
                        </span>
                      {/if}
                    </span>
                    {#if selected}
                      <span class="incoming-share-option-check" aria-hidden="true">
                        <Icon name="check" size={16} />
                      </span>
                    {/if}
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/each}
      {/if}
    {:else if filteredFolders.length === 0}
      <div class="incoming-share-empty">
        {#if trimmedQuery !== ''}
          <p>No writable folders match “{trimmedQuery}”.</p>
          <button
            type="button"
            class="secondary small"
            disabled={placing}
            onclick={() => onQueryChange('')}
          >
            Clear search
          </button>
        {:else}
          <p>You do not have permission to create pages in any folder.</p>
        {/if}
      </div>
    {:else}
      <div class="incoming-share-group">
        <div class="incoming-share-group-heading" aria-hidden="true">
          Folder
        </div>
        <ul
          class="incoming-share-listbox"
          role="listbox"
          aria-label="Destination folders"
        >
          {#each filteredFolders as folder (folder.id)}
            {@const parts = splitTitleEmoji(folder.name)}
            {@const selected = selectedFolderId === folder.id}
            {@const indentPx = trimmedQuery === '' ? Math.min(folder.depth, 4) * 14 : 0}
            <li role="presentation">
              <button
                type="button"
                role="option"
                class="incoming-share-option"
                class:selected
                aria-selected={selected}
                disabled={placing}
                data-target-folder={folder.id}
                style={indentPx > 0 ? `padding-inline-start: ${10 + indentPx}px` : undefined}
                onclick={() => onSelectFolder(folder.id)}
              >
                <span class="incoming-share-option-icon" aria-hidden="true">
                  {#if parts.emoji}
                    {parts.emoji}
                  {:else}
                    <Icon name="folder" size={16} />
                  {/if}
                </span>
                <span class="incoming-share-option-body">
                  <span class="incoming-share-option-title">
                    {parts.text || folder.name}
                  </span>
                  {#if folder.path && folder.path !== folder.name}
                    <span class="incoming-share-option-subtitle">
                      {folder.path}
                    </span>
                  {/if}
                </span>
                {#if selected}
                  <span class="incoming-share-option-check" aria-hidden="true">
                    <Icon name="check" size={16} />
                  </span>
                {/if}
              </button>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  </div>

  {#if hasValidImages}
    <div class="incoming-share-options-bar">
      <div class="incoming-share-option-group">
        <span class="incoming-share-option-group-label">Images as</span>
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
      </div>
    </div>
  {/if}

  <footer class="incoming-share-footer">
    <button
      type="button"
      class="secondary"
      disabled={placing}
      onclick={handleDialogClose}
    >
      Cancel
    </button>
    <button
      type="button"
      class="primary incoming-share-submit"
      disabled={!canSubmit}
      aria-busy={placing ? 'true' : undefined}
      onclick={onPlace}
    >
      {#if placing}
        <span class="incoming-share-spinner" aria-hidden="true"></span>
        <span>{progressText || 'Placing…'}</span>
      {:else if targetMode === 'new-page'}
        <span>Create page</span>
      {:else}
        <span>Choose spot</span>
      {/if}
    </button>
  </footer>
</dialog>
