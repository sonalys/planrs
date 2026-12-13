<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'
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
    onsharefolder?: (folder: ResolvedFolder) => void
    oncopyfolderlink?: (folder: ResolvedFolder) => void
    ondeletefolder?: (folder: ResolvedFolder) => void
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
    onsharefolder,
    oncopyfolderlink,
    ondeletefolder,
    onkeydown,
  }: Props = $props()

  let headingEl = $state<HTMLHeadingElement | null>(null)
</script>

{#snippet folderTopbarActions()}
  {#if folder}
    {#if canEditFolder && onsharefolder}
      <button
        type="button"
        class="icon-button borderless"
        title="Share folder"
        aria-label="Share folder"
        onclick={() => onsharefolder(folder)}
      >
        <Icon name="share" />
      </button>
    {/if}
    {#if oncopyfolderlink}
      <button
        type="button"
        class="icon-button borderless"
        title="Copy link to folder"
        aria-label="Copy link to folder"
        onmousedown={(event) => event.preventDefault()}
        onclick={() => oncopyfolderlink(folder)}
      >
        <Icon name="copy" />
      </button>
    {/if}
    {#if canEditFolder && ondeletefolder}
      <button
        type="button"
        class="icon-button danger"
        title="Delete folder"
        aria-label="Delete folder"
        onclick={() => ondeletefolder(folder)}
      >
        <Icon name="trash" />
      </button>
    {/if}
  {/if}
{/snippet}

{#if folder}
  {@const folderParts = splitTitleEmoji(folder.name)}
  <ViewLayout
    width="narrow"
    bind:headingEl
    titleLabel={canEditFolder && folderParts.emoji && onopenfoldericonpicker
      ? folder.name
      : undefined}
    subtitle={`${folder.pages.length} ${folder.pages.length === 1 ? 'document' : 'documents'}`}
    topbarActions={onsharefolder || oncopyfolderlink || ondeletefolder
      ? folderTopbarActions
      : undefined}
  >
    {#snippet titleContent()}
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
    {/snippet}

    {#snippet headerActions()}
      {#if showNewPage && canCreatePage}
        <button
          type="button"
          class="folder-view-new"
          onclick={onnewpage}
          disabled={creatingPage}
        >
          + New page
        </button>
      {/if}
    {/snippet}

    {#if folder.children.length > 0}
      <section class="folder-section">
        <h2 class="folder-section-title">Subfolders</h2>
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
      <h2 class="folder-section-title">Documents</h2>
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
  </ViewLayout>
{:else}
  <ViewLayout layout="centered" class="workspace-empty">
    <div class="empty-icon" aria-hidden="true">📁</div>
    <h1>No folders yet</h1>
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
  </ViewLayout>
{/if}
