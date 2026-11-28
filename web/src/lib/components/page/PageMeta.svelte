<script lang="ts">
  import { formatTime } from '../../utils/format'
  import type { DocumentId, UserId } from '../../models/ids'
  import type { ActivityPerson, DocumentActivity, WhoAmI } from '../../models/types'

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
  }: Props = $props()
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
</div>
