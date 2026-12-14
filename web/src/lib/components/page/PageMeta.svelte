<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import { formatTime } from '@/lib/utils/format'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import type { ActivityPerson, DocumentActivity, WhoAmI } from '@/lib/models/types'

  type OfflineStatus = 'idle' | 'caching' | 'cached' | 'error'

  interface Props {
    pageActivity: DocumentActivity | null
    pageEditedLabel: string
    selectedDeletedAt: string | null
    session: WhoAmI | null
    isAdmin: boolean
    canWriteReference: (
      id: DocumentId | null | undefined,
      parentId?: DocumentId,
    ) => boolean
    selectedId: DocumentId | null
    networkOnline: boolean
    restoreTrashedPage: (id: DocumentId) => Promise<void>
    pageCanWrite: boolean
    activityName: (person: ActivityPerson | null | undefined) => string
    openUserProfile: (userId: UserId | null | undefined) => void
    canSharePage?: boolean
    selectedOffline?: boolean
    selectedOfflineLabel?: string
    selectedOfflineStatus?: OfflineStatus
    offlineMenuOpen?: boolean
    bulkBusy?: boolean
    automationsErrored?: boolean
    favorited?: boolean
    ontogglefavorite?: () => void
    onsharepage?: () => void
    onopenautomations?: () => void
    oncopypagelink?: () => void
    onopenofflinemenu?: (event: MouseEvent) => void
    ontrashpage?: () => void
  }

  let {
    pageActivity,
    pageEditedLabel,
    selectedDeletedAt,
    session,
    isAdmin,
    canWriteReference,
    selectedId,
    networkOnline,
    restoreTrashedPage,
    pageCanWrite,
    activityName,
    openUserProfile,
    canSharePage = false,
    selectedOffline = false,
    selectedOfflineLabel = 'Will be available offline after it loads',
    selectedOfflineStatus = 'idle',
    offlineMenuOpen = false,
    bulkBusy = false,
    automationsErrored = false,
    favorited = false,
    ontogglefavorite,
    onsharepage,
    onopenautomations,
    oncopypagelink,
    onopenofflinemenu,
    ontrashpage,
  }: Props = $props()

  const showActions = $derived(
    Boolean(
      (session && !selectedDeletedAt && ontogglefavorite) ||
        (canSharePage && onsharepage) ||
        (session && !selectedDeletedAt && onopenautomations) ||
        oncopypagelink ||
        (!selectedDeletedAt && onopenofflinemenu) ||
        (session && pageCanWrite && ontrashpage),
    ),
  )
</script>

{#snippet personLink(person: ActivityPerson | null | undefined)}
  {#if person && person.id !== '*' && person.username}
    <button
      type="button"
      class="inline-user-link"
      onclick={() => openUserProfile(person.id)}
    >
      {activityName(person)}
    </button>
  {:else}
    {activityName(person)}
  {/if}
{/snippet}

<div class="page-meta">
  {#if pageActivity?.author}
    <span>
      Created by {@render personLink(pageActivity.author)}
      {#if pageActivity.author_at}
        at {formatTime(pageActivity.author_at)}
      {/if}
    </span>
  {/if}
  {#if pageActivity?.last_editor}
    <span>
      Updated by {@render personLink(pageActivity.last_editor)}
      {#if pageActivity.last_editor_at}
        at {formatTime(pageActivity.last_editor_at)}
      {/if}
    </span>
  {:else if pageEditedLabel && !selectedDeletedAt}
    <span>Updated {pageEditedLabel}</span>
  {/if}
  {#if selectedDeletedAt}
    <span>
      <strong class="trash-meta-label">In Trash</strong>
      ·
      {#if pageActivity?.deleted_by}
        Deleted by {@render personLink(pageActivity.deleted_by)}
      {:else}
        Deleted
      {/if}
      at {formatTime(selectedDeletedAt)}
    </span>
    <span>
      This page is read-only.
      {#if session && (isAdmin || canWriteReference(selectedId))}
        <button
          type="button"
          class="meta-action"
          disabled={!networkOnline}
          onclick={() => {
            if (selectedId) void restoreTrashedPage(selectedId)
          }}
        >
          Restore
        </button>
      {/if}
    </span>
  {:else if !pageCanWrite}
    <span class="muted">Read-only</span>
  {/if}
  {#if showActions}
    <div class="page-actions" role="group" aria-label="Page actions">
      {#if session && !selectedDeletedAt && ontogglefavorite}
        <button
          type="button"
          class="icon-button borderless"
          class:favorite-active={favorited}
          aria-pressed={favorited}
          title={favorited ? 'Remove from Favorites' : 'Add to Favorites'}
          aria-label={favorited ? 'Remove from Favorites' : 'Add to Favorites'}
          onclick={ontogglefavorite}
        >
          <Icon name={favorited ? 'star-filled' : 'star'} />
        </button>
      {/if}
      {#if oncopypagelink}
        <button
          type="button"
          class="icon-button borderless"
          title="Copy link to page"
          aria-label="Copy link to page"
          onmousedown={(event) => event.preventDefault()}
          onclick={oncopypagelink}
        >
          <Icon name="copy" />
        </button>
      {/if}
      {#if canSharePage && onsharepage}
        <button
          type="button"
          class="icon-button borderless"
          title="Share page"
          aria-label="Share page"
          onclick={onsharepage}
        >
          <Icon name="share" />
        </button>
      {/if}
      {#if session && !selectedDeletedAt && onopenautomations}
        <button
          type="button"
          class="icon-button borderless automations-toggle"
          class:has-error={automationsErrored}
          title={automationsErrored ? 'Automations — last run failed' : 'Automations'}
          aria-label={automationsErrored ? 'Automations — last run failed' : 'Automations'}
          onclick={onopenautomations}
        >
          <Icon name="bolt" />
          {#if automationsErrored}
            <span class="page-action-error-dot" aria-hidden="true"></span>
          {/if}
        </button>
      {/if}
      {#if !selectedDeletedAt && onopenofflinemenu}
        <button
          type="button"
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
      {#if session && pageCanWrite && ontrashpage}
        <button
          type="button"
          class="icon-button danger"
          title="Move to trash"
          aria-label="Move to trash"
          disabled={bulkBusy}
          onclick={ontrashpage}
        >
          <Icon name="trash" />
        </button>
      {/if}
    </div>
  {/if}
</div>
