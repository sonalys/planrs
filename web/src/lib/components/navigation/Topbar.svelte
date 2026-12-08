<script lang="ts">
  import Breadcrumb, { type BreadcrumbItem } from './Breadcrumb.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PresenceAvatars from '@/lib/components/common/PresenceAvatars.svelte'
  import type { AwarenessPresence } from '@/lib/collab/awareness'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import type { WhoAmI } from '@/lib/models/types'

  type OfflineStatus = 'idle' | 'caching' | 'cached' | 'error'

  interface Props {
    mobileSidebarOpen: boolean
    breadcrumbItems: BreadcrumbItem[]
    awarenessUsers: AwarenessPresence[]
    selectedId: DocumentId | null
    profileUserId: UserId | null
    settingsOpen: boolean
    canSharePage: boolean
    selectedDeletedAt: string | null
    selectedOffline: boolean
    selectedOfflineLabel: string
    selectedOfflineStatus: OfflineStatus
    offlineMenuOpen: boolean
    session: WhoAmI | null
    pageCanWrite: boolean
    bulkBusy: boolean
    folder: ResolvedFolder | null
    isAdmin: boolean
    onmobiletoggle: () => void
    onnavigatebreadcrumb: (item: BreadcrumbItem) => void
    onopenbreadcrumbpage: (pageId: DocumentId) => void
    onopenuserprofile: (id: UserId) => void
    onsharepage: () => void
    /** Opens the page's automations (FR-AUTO-030). */
    onopenautomations: () => void
    oncopypagelink: () => void
    onopenofflinemenu: (event: MouseEvent) => void
    ontrashpage: () => void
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
    canSharePage,
    selectedDeletedAt,
    selectedOffline,
    selectedOfflineLabel,
    selectedOfflineStatus,
    offlineMenuOpen,
    session,
    pageCanWrite,
    bulkBusy,
    folder,
    isAdmin,
    onmobiletoggle,
    onnavigatebreadcrumb,
    onopenbreadcrumbpage,
    onopenuserprofile,
    onsharepage,
    onopenautomations,
    oncopypagelink,
    onopenofflinemenu,
    ontrashpage,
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
      {#if canSharePage}
        <button
          class="icon-button borderless"
          title="Share page"
          aria-label="Share page"
          onclick={onsharepage}
        >
          <Icon name="share" />
        </button>
      {/if}
      {#if session && !selectedDeletedAt}
        <button
          class="icon-button borderless"
          title="Automations"
          aria-label="Automations"
          onclick={onopenautomations}
        >
          <Icon name="bolt" />
        </button>
      {/if}
      <button
        class="icon-button borderless"
        title="Copy link to page"
        aria-label="Copy link to page"
        onmousedown={(event) => event.preventDefault()}
        onclick={oncopypagelink}
      >
        <Icon name="copy" />
      </button>
      {#if !selectedDeletedAt}
        <button
          class="icon-button borderless offline-toggle"
          class:active={selectedOffline}
          class:error={selectedOffline && selectedOfflineStatus === 'error'}
          class:caching={selectedOfflineStatus === 'caching'}
          title={selectedOfflineLabel}
          aria-label={selectedOfflineLabel}
          aria-haspopup="menu"
          aria-expanded={offlineMenuOpen}
          disabled={!session}
          onclick={onopenofflinemenu}
        >
          <Icon name="offline" saved={selectedOffline} />
        </button>
      {/if}
      {#if session && pageCanWrite}
        <button
          class="icon-button danger"
          title="Move to trash"
          aria-label="Move to trash"
          disabled={bulkBusy}
          onclick={ontrashpage}
        >
          <Icon name="trash" />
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
