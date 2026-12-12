<script lang="ts">
  import { formatTime } from '@/lib/utils/format'
  import { splitTitleEmoji } from '@/lib/models/page/pageModel'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'
  import type { DocumentId } from '@/lib/models/ids'

  interface Props {
    folder: ResolvedFolder | null
    showNewPage: boolean
    creatingPage: boolean
    canCreatePage: boolean
    canEditFolder?: boolean
    indexError: string
    treeError: string
    pageTitle: (id: DocumentId) => string
    onnewpage: () => void
    onopenfolder: (folder: ResolvedFolder) => void
    onopenfoldericonpicker?: (
      anchor: HTMLElement,
      folderId: string,
      fallbackOpener?: HTMLElement | null,
    ) => void
    onopenpage: (id: DocumentId) => void
    onkeydown: (event: KeyboardEvent, index: number) => void
  }

  let {
    folder,
    showNewPage,
    creatingPage,
    canCreatePage,
    canEditFolder = false,
    indexError,
    treeError,
    pageTitle,
    onnewpage,
    onopenfolder,
    onopenfoldericonpicker,
    onopenpage,
    onkeydown,
  }: Props = $props()

  let headingEl = $state<HTMLHeadingElement | null>(null)
</script>

{#if folder}
  {@const folderParts = splitTitleEmoji(folder.name)}
  <section class="folder-view">
    <header class="folder-view-header">
      <div class="folder-view-heading">
        <h2
          class="folder-view-title"
          bind:this={headingEl}
          tabindex="-1"
          aria-label={canEditFolder && folderParts.emoji && onopenfoldericonpicker
            ? folder.name
            : undefined}
        >
          {#if canEditFolder && folderParts.emoji && onopenfoldericonpicker}
            <button
              type="button"
              class="folder-view-emoji"
              aria-label={`Change emoji for ${folder.name}`}
              title="Change folder emoji"
              onclick={(event) =>
                onopenfoldericonpicker(
                  event.currentTarget as HTMLElement,
                  folder.id,
                  headingEl,
                )}
            >{folderParts.emoji}</button><span class="folder-view-name"
              >{folderParts.separator}{folderParts.text}</span
            >
          {:else}
            <span class="folder-view-name">{folder.name}</span>
          {/if}
        </h2>
        <p class="muted">
          {folder.pages.length}
          {folder.pages.length === 1 ? 'document' : 'documents'}
        </p>
      </div>
      <div class="folder-view-toolbar">
        {#if showNewPage && canCreatePage}
          <button
            class="folder-view-new"
            onclick={onnewpage}
            disabled={creatingPage}
          >
            + New page
          </button>
        {/if}
      </div>
    </header>
    {#if folder.children.length > 0}
      <section class="folder-section">
        <h3 class="folder-section-title">Subfolders</h3>
        <div class="folder-card-grid">
          {#each folder.children as child (child.id)}
            <button
              type="button"
              class="folder-card"
              onclick={() => onopenfolder(child)}
            >
              <span class="folder-card-body">
                <span class="folder-card-name">{child.name}</span>
                <span class="folder-card-count">
                  {child.pages.length}
                  {child.pages.length === 1 ? 'document' : 'documents'}
                </span>
              </span>
            </button>
          {/each}
        </div>
      </section>
    {/if}
    <section class="folder-section">
      <h3 class="folder-section-title">Documents</h3>
      {#if folder.pages.length === 0}
        <p class="folder-view-empty muted">
          No documents in this folder yet.
        </p>
      {:else}
        <ul class="folder-document-list">
          {#each folder.pages as page, index (page.id)}
            <li>
              <button
                type="button"
                class="folder-document"
                data-page-id={page.id}
                onclick={() => onopenpage(page.id)}
                onkeydown={(event) => onkeydown(event, index)}
              >
                <span class="folder-document-title"
                  >{pageTitle(page.id)}</span
                >
                <span class="folder-document-meta"
                  >{formatTime(page.updated_at)}</span
                >
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
    {#if indexError}
      <p class="error">{indexError}</p>
    {/if}
    {#if treeError}
      <p class="error">{treeError}</p>
    {/if}
  </section>
{:else}
  <div class="empty-workspace">
    <div class="empty-icon">📁</div>
    <h2>No folders yet</h2>
    <p class="muted">
      The page index has no folders yet. Create a folder from the sidebar to get
      started.
    </p>
    {#if indexError}
      <p class="error">{indexError}</p>
    {/if}
    {#if treeError}
      <p class="error">{treeError}</p>
    {/if}
  </div>
{/if}
