<script lang="ts">
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import type { UserId } from '@/lib/models/ids'
  import {
    hasFullName,
    memberDisplayName,
    type MentionUser,
  } from '@/lib/models/workspace/users'
  import { avatarColor } from '@/lib/utils/avatar'

  interface Props {
    groupName: string
    members: readonly MentionUser[]
    currentUserId?: string | null
    anchor: HTMLElement | null
    onOpenUser?: (id: UserId) => void
    onClose: () => void
  }

  const PREVIEW_LIMIT = 5

  let {
    groupName,
    members,
    currentUserId = null,
    anchor,
    onOpenUser,
    onClose,
  }: Props = $props()

  let expanded = $state(false)

  $effect(() => {
    void groupName
    expanded = false
  })

  const visibleMembers = $derived(
    expanded ? members : members.slice(0, PREVIEW_LIMIT),
  )
  const remainingCount = $derived(
    expanded ? 0 : Math.max(0, members.length - PREVIEW_LIMIT),
  )
</script>

<FloatingMenu
  class="group-mention-popover"
  {anchor}
  placement="bottom-start"
  gap={6}
  mode="panel"
  initialFocus="container"
  restoreFocus="escape"
  ariaLabel={`Members of @${groupName}`}
  onclose={onClose}
>
  <div class="group-mention-popover-shell">
    <div class="group-mention-popover-header">
      <span class="group-mention-popover-title">@{groupName}</span>
      <span class="group-mention-popover-count">
        {members.length} {members.length === 1 ? 'member' : 'members'}
      </span>
    </div>
    {#if members.length === 0}
      <p class="group-mention-popover-empty muted small">
        No members in this group.
      </p>
    {:else}
      <ul class="group-mention-popover-list" class:expanded role="list">
        {#each visibleMembers as member (member.id)}
          {@const displayName = memberDisplayName(member) || member.username}
          {@const isSelf = currentUserId !== null && member.id === currentUserId}
          <li class="group-mention-popover-item">
            {#if onOpenUser}
              <button
                type="button"
                class="group-mention-member-row"
                onclick={() => {
                  onClose()
                  onOpenUser(member.id)
                }}
              >
                <span
                  class="group-mention-member-avatar"
                  aria-hidden="true"
                  style:background={avatarColor(member.id)}
                >
                  <MemberAvatar
                    name={displayName}
                    avatarUrl={member.avatar_url}
                  />
                </span>
                <span class="group-mention-member-text">
                  <span class="group-mention-member-name">
                    {displayName}
                    {#if isSelf}
                      <span class="group-mention-self-tag">you</span>
                    {/if}
                  </span>
                  {#if hasFullName(member)}
                    <span class="group-mention-member-handle">
                      @{member.username}
                    </span>
                  {/if}
                </span>
              </button>
            {:else}
              <div class="group-mention-member-row static">
                <span
                  class="group-mention-member-avatar"
                  aria-hidden="true"
                  style:background={avatarColor(member.id)}
                >
                  <MemberAvatar
                    name={displayName}
                    avatarUrl={member.avatar_url}
                  />
                </span>
                <span class="group-mention-member-text">
                  <span class="group-mention-member-name">
                    {displayName}
                    {#if isSelf}
                      <span class="group-mention-self-tag">you</span>
                    {/if}
                  </span>
                  {#if hasFullName(member)}
                    <span class="group-mention-member-handle">
                      @{member.username}
                    </span>
                  {/if}
                </span>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
      {#if remainingCount > 0}
        <button
          type="button"
          class="group-mention-expand-btn"
          onclick={() => (expanded = true)}
        >
          Show all {members.length} members (+{remainingCount} more)
        </button>
      {/if}
    {/if}
  </div>
</FloatingMenu>
