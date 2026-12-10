<script lang="ts">
  import Breadcrumb, { type BreadcrumbItem } from './Breadcrumb.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PresenceAvatars from '@/lib/components/common/PresenceAvatars.svelte'
  import type { AwarenessPresence } from '@/lib/collab/awareness'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'
  import type { DocumentId, UserId } from '@/lib/models/ids'

  interface Props {
    mobileSidebarOpen: boolean
    breadcrumbItems: BreadcrumbItem[]
    awarenessUsers: AwarenessPresence[]
    selectedId: DocumentId | null
    profileUserId: UserId | null
    settingsOpen: boolean
    tocAvailable?: boolean
    tocOpen?: boolean
    folder: ResolvedFolder | null
    isAdmin: boolean
    onmobiletoggle: () => void
    ontoggletoc?: () => void
    onnavigatebreadcrumb: (item: BreadcrumbItem) => void
    onopenbreadcrumbpage: (pageId: DocumentId) => void
    onopenuserprofile: (id: UserId) => void
    onsharefolder: (folder: ResolvedFolder) => void
    oncopyfolderlink: (folder: ResolvedFolder) => void
    ondeletefolder: (folder: ResolvedFolder) => void
  }

  let {
    mobileSidebarOpen,
    breadcrumbItems,
    awarenessUsers,
    selectedId,
    profileUserId,
    settingsOpen,
    tocAvailable = false,
    tocOpen = false,
    folder,
    isAdmin,
    onmobiletoggle,
    ontoggletoc,
    onnavigatebreadcrumb,
    onopenbreadcrumbpage,
    onopenuserprofile,
    onsharefolder,
    oncopyfolderlink,
    ondeletefolder,
  }: Props = $props()
</script>

<header class="topbar">
  <div class="topbar-left">
    <button
      type="button"
      class="icon-button mobile-sidebar-toggle"
      aria-label={mobileSidebarOpen ? 'Close sidebar' : 'Open sidebar'}
      aria-expanded={mobileSidebarOpen}
      aria-controls="primary-sidebar"
      aria-keyshortcuts="Control+["
      title={`${mobileSidebarOpen ? 'Close sidebar' : 'Open sidebar'} (Ctrl+[)`}
      onclick={onmobiletoggle}
    >
      <Icon name="menu" />
    </button>
    <Breadcrumb
      items={breadcrumbItems}
      onselect={onnavigatebreadcrumb}
      onopenpage={onopenbreadcrumbpage}
    />
    {#if awarenessUsers.length > 0}
      <PresenceAvatars users={awarenessUsers} onopenuser={onopenuserprofile} />
    {/if}
  </div>
  <div class="topbar-actions">
    {#if selectedId && !profileUserId && !settingsOpen}
      {#if tocAvailable}
        <button
          type="button"
          class="icon-button borderless toc-toggle"
          class:active={tocOpen}
          aria-expanded={tocOpen}
          aria-controls="page-toc-panel"
          aria-label={tocOpen ? 'Collapse contents' : 'Open contents'}
          aria-keyshortcuts="Control+]"
          title={`${tocOpen ? 'Collapse contents' : 'Open contents'} (Ctrl+])`}
          onclick={ontoggletoc}
        >
          <Icon name="list" />
        </button>
      {/if}
    {:else if folder && !profileUserId && !settingsOpen}
      {#if isAdmin}
        <button
          class="icon-button borderless"
          title="Share folder"
          aria-label="Share folder"
          onclick={() => onsharefolder(folder)}
        >
          <Icon name="share" />
        </button>
      {/if}
      <button
        class="icon-button borderless"
        title="Copy link to folder"
        aria-label="Copy link to folder"
        onmousedown={(event) => event.preventDefault()}
        onclick={() => oncopyfolderlink(folder)}
      >
        <Icon name="copy" />
      </button>
      {#if isAdmin}
        <button
          class="icon-button danger"
          title="Delete folder"
          aria-label="Delete folder"
          onclick={() => ondeletefolder(folder)}
        >
          <Icon name="trash" />
        </button>
      {/if}
    {/if}
  </div>
</header>
