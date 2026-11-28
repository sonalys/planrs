<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import { formatTime } from '@/lib/utils/format'
  import type { ResolvedFolder } from '@/lib/models/folders'
  import type { DocumentId } from '@/lib/models/ids'

  interface Props {
    folder: ResolvedFolder | null
    showNewPage: boolean
    creatingPage: boolean
    canCreatePage: boolean
    indexError: string
    treeError: string
    devToolsEnabled: boolean
    pageTitle: (id: DocumentId) => string
    onnewpage: () => void
    onopenfolder: (folder: ResolvedFolder) => void
    onopenpage: (id: DocumentId) => void
    onkeydown: (event: KeyboardEvent, index: number) => void
    onopendevtools: () => void
  }

  let {
    folder,
    showNewPage,
    creatingPage,
    canCreatePage,
    indexError,
    treeError,
    devToolsEnabled,
    pageTitle,
    onnewpage,
    onopenfolder,
    onopenpage,
    onkeydown,
    onopendevtools,
  }: Props = $props()
</script>

{#if folder}
  <section class="folder-view">
    <header class="folder-view-header">
      <span class="folder-view-icon" aria-hidden="true">{folder.icon}</span>
      <div class="folder-view-heading">
        <h2>{folder.name}</h2>
        <p class="muted">
          {folder.pages.length}
          {folder.pages.length === 1 ? 'document' : 'documents'}
        </p>
      </div>
      <div class="folder-view-toolbar">
        {#if showNewPage}
          <button
            class="folder-view-new"
            onclick={onnewpage}
            disabled={creatingPage || !canCreatePage}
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
              <span class="folder-card-icon" aria-hidden="true"
                >{child.icon}</span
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
    {#if devToolsEnabled}
      <div class="folder-view-actions">
        <button
          class="secondary button-with-icon"
          onclick={onopendevtools}
        >
          <Icon name="pencil" />
          Edit page index
        </button>
      </div>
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
    {#if devToolsEnabled}
      <div class="row">
        <button class="secondary button-with-icon" onclick={onopendevtools}>
          <Icon name="pencil" />
          Edit page index
        </button>
      </div>
    {/if}
  </div>
{/if}
