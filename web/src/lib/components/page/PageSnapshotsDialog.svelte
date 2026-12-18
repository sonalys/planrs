<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import type { UserId } from '@/lib/models/ids'
  import type {
    ActivityPerson,
    DocumentSnapshotSummary,
  } from '@/lib/models/types'
  import { formatBytes, formatTime } from '@/lib/utils/format'

  interface Props {
    pageTitle: string
    items: readonly DocumentSnapshotSummary[]
    nextCursor: string | null
    loading: boolean
    loadingMore: boolean
    taking: boolean
    openingId: string | null
    restoringId: string | null
    viewingId: string | null
    canWrite: boolean
    networkOnline: boolean
    error: string
    activityName: (person: ActivityPerson | null | undefined) => string
    onOpenUser: (userId: UserId | null | undefined) => void
    onTake: () => void
    onView: (snapshot: DocumentSnapshotSummary) => void
    onRestore: (snapshot: DocumentSnapshotSummary) => void
    onLoadMore: () => void
    onClose: () => void
  }

  let {
    pageTitle,
    items,
    nextCursor,
    loading,
    loadingMore,
    taking,
    openingId,
    restoringId,
    viewingId,
    canWrite,
    networkOnline,
    error,
    activityName,
    onOpenUser,
    onTake,
    onView,
    onRestore,
    onLoadMore,
    onClose,
  }: Props = $props()

  const busy = $derived(openingId !== null || restoringId !== null)
</script>

{#snippet actorLink(person: ActivityPerson | null | undefined)}
  {#if person && person.id !== '*' && person.username}
    <button
      type="button"
      class="inline-user-link"
      onclick={() => onOpenUser(person.id)}
    >
      {activityName(person)}
    </button>
  {:else if person}
    <span>{activityName(person)}</span>
  {:else}
    <span>Unknown</span>
  {/if}
{/snippet}

<dialog
  class="snapshots-dialog"
  aria-labelledby="snapshots-dialog-title"
  use:modalDialog={onClose}
>
  <header class="snapshots-header">
    <div class="snapshots-title-group">
      <h1 id="snapshots-dialog-title">Snapshots</h1>
      <p class="snapshots-subtitle">{pageTitle}</p>
    </div>
    <div class="snapshots-header-actions">
      {#if canWrite}
        <button
          type="button"
          class="primary snapshots-take-button"
          disabled={taking || busy || !networkOnline}
          onclick={onTake}
        >
          {taking ? 'Saving…' : 'Take snapshot'}
        </button>
      {/if}
      <button
        type="button"
        class="icon-button borderless"
        title="Close snapshots"
        aria-label="Close snapshots"
        onclick={onClose}
      >
        <Icon name="close" />
      </button>
    </div>
  </header>

  <div class="snapshots-body">
    {#if error}
      <p class="snapshots-error" role="alert">{error}</p>
    {/if}

    {#if loading && items.length === 0}
      <p class="snapshots-empty" role="status">Loading snapshots…</p>
    {:else if items.length === 0}
      <p class="snapshots-empty">
        {#if canWrite}
          No snapshots yet. Take a snapshot to save the current state of this
          page.
        {:else}
          No snapshots yet. Writers can take snapshots to save versions of this
          page.
        {/if}
      </p>
    {:else}
      <ol class="snapshots-list" role="list">
        {#each items as snapshot (snapshot.id)}
          {@const isViewing = viewingId === snapshot.id}
          <li class="snapshot-row" class:is-viewing={isViewing}>
            <div class="snapshot-info">
              <div class="snapshot-headline">
                <span class="snapshot-counter">#{snapshot.counter}</span>
                {#if isViewing}
                  <span class="snapshot-badge">Viewing</span>
                {/if}
                <time class="snapshot-time" datetime={snapshot.created_at}>
                  {formatTime(snapshot.created_at)}
                </time>
              </div>
              <div class="snapshot-meta">
                <span>Taken by {@render actorLink(snapshot.actor)}</span>
                <span aria-hidden="true">·</span>
                <span class="snapshot-size">
                  {formatBytes(snapshot.size_bytes)}
                </span>
              </div>
            </div>
            <div class="snapshot-actions">
              <button
                type="button"
                class="secondary snapshot-action-button"
                disabled={isViewing || busy || !networkOnline}
                aria-label={`View snapshot #${snapshot.counter}`}
                onclick={() => onView(snapshot)}
              >
                {#if isViewing}
                  Viewing
                {:else if openingId === snapshot.id}
                  Opening…
                {:else}
                  View
                {/if}
              </button>
              {#if canWrite}
                <button
                  type="button"
                  class="secondary snapshot-action-button"
                  disabled={busy || !networkOnline}
                  aria-label={`Restore snapshot #${snapshot.counter}`}
                  onclick={() => onRestore(snapshot)}
                >
                  {restoringId === snapshot.id ? 'Restoring…' : 'Restore'}
                </button>
              {/if}
            </div>
          </li>
        {/each}
      </ol>

      {#if nextCursor}
        <div class="snapshots-more">
          <button
            type="button"
            class="secondary"
            disabled={loadingMore || !networkOnline}
            onclick={onLoadMore}
          >
            {loadingMore ? 'Loading…' : 'Load older snapshots'}
          </button>
        </div>
      {/if}
    {/if}
  </div>
</dialog>
