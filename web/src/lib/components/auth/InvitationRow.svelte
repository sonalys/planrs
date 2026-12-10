<script lang="ts">
  import Chip, { type ChipTone } from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { formatTime } from '@/lib/utils/format'
  import type { InvitationSummary } from '@/lib/models/types'
  import { groupLabel, sortGroups } from '@/lib/models/workspace/users'

  interface Props {
    invitation: InvitationSummary
    status: string
    archiving: boolean
    onCancel: (invitation: InvitationSummary) => void
    onArchive: (invitation: InvitationSummary) => void
  }

  let { invitation, status, archiving, onCancel, onArchive }: Props = $props()

  const statusTone = $derived<ChipTone>(
    status === 'Active' ? 'good' : status === 'Cancelled' ? 'bad' : 'neutral',
  )
  const groupsTitle = $derived(
    sortGroups(invitation.groups).map(groupLabel).join(', ') || 'Member',
  )
</script>

<li class="invitation-row">
  <span class="invitation-icon" aria-hidden="true">
    <Icon name="link" />
  </span>
  <div class="invitation-info">
    <div class="invitation-title">
      <strong>{groupsTitle} invitation</strong>
      <Chip tone={statusTone} size="sm" uppercase>
        {status}
      </Chip>
    </div>
    <div class="invitation-meta">
      {#if invitation.username}
        <span>
          {invitation.username_pinned
            ? 'Pinned username'
            : 'Suggested username'}:
          <strong>{invitation.username}</strong>
        </span>
        <span class="invitation-meta-dot">·</span>
      {/if}
      <span>Created {formatTime(invitation.created_at)}</span>
      {#if status === 'Active'}
        <span class="invitation-meta-dot">·</span>
        <span>Expires {formatTime(invitation.expires_at)}</span>
      {:else if invitation.used_at}
        <span class="invitation-meta-dot">·</span>
        <span>Used {formatTime(invitation.used_at)}</span>
      {/if}
    </div>
  </div>
  <div class="invitation-actions">
    {#if status === 'Active'}
      <button
        class="secondary small danger-text"
        onclick={() => onCancel(invitation)}
      >
        Cancel
      </button>
    {:else}
      <button
        class="secondary small"
        onclick={() => onArchive(invitation)}
        disabled={archiving}
      >
        {archiving ? 'Archiving…' : 'Archive'}
      </button>
    {/if}
  </div>
</li>
