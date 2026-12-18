<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { UserId } from '@/lib/models/ids'
  import type {
    ActivityPerson,
    DocumentSnapshotSummary,
  } from '@/lib/models/types'
  import { formatBytes, formatTime } from '@/lib/utils/format'

  interface Props {
    snapshot: DocumentSnapshotSummary
    canWrite: boolean
    networkOnline: boolean
    restoring: boolean
    activityName: (person: ActivityPerson | null | undefined) => string
    onOpenUser: (userId: UserId | null | undefined) => void
    onOpenSnapshots: () => void
    onRestore: () => void
    onExit: () => void
  }

  let {
    snapshot,
    canWrite,
    networkOnline,
    restoring,
    activityName,
    onOpenUser,
    onOpenSnapshots,
    onRestore,
    onExit,
  }: Props = $props()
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

<aside
  class="snapshot-banner"
  aria-label={`Viewing snapshot #${snapshot.counter} in read-only mode`}
>
  <div class="snapshot-banner-details">
    <span class="snapshot-banner-title">
      <Icon name="history" />
      <strong>Snapshot #{snapshot.counter}</strong>
      <span class="snapshot-banner-readonly">Read-only</span>
    </span>
    <span class="snapshot-banner-meta">
      Taken
      <time datetime={snapshot.created_at}>
        {formatTime(snapshot.created_at)}
      </time>
      by {@render actorLink(snapshot.actor)}
      <span aria-hidden="true">·</span>
      {formatBytes(snapshot.size_bytes)}
    </span>
  </div>
  <div class="snapshot-banner-actions">
    <button
      type="button"
      class="secondary snapshot-banner-button"
      onclick={onOpenSnapshots}
    >
      Snapshots
    </button>
    {#if canWrite}
      <button
        type="button"
        class="secondary snapshot-banner-button"
        disabled={restoring || !networkOnline}
        aria-label={`Restore snapshot #${snapshot.counter}`}
        onclick={onRestore}
      >
        {restoring ? 'Restoring…' : 'Restore'}
      </button>
    {/if}
    <button
      type="button"
      class="primary snapshot-banner-button"
      onclick={onExit}
    >
      Back to live
    </button>
  </div>
</aside>
