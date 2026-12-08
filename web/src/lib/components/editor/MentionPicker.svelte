<script lang="ts">
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import {
    hasFullName,
    type MentionUser,
    memberDisplayName,
  } from '@/lib/models/workspace/users'

  interface Props {
    options: readonly MentionUser[]
    query: string
    activeIndex: number
    position: { x: number; y: number }
    currentUser: MentionUser | null
    element?: HTMLDivElement | null
    onqueryinput: () => void
    onactivechange: (index: number) => void
    onselect: (user: MentionUser) => void
    ondismiss: () => void
  }

  let {
    options,
    query = $bindable(),
    activeIndex,
    position,
    currentUser,
    element = $bindable(null),
    onqueryinput,
    onactivechange,
    onselect,
    ondismiss,
  }: Props = $props()

  let lastPointer: { x: number; y: number } | null = null
  let pointerMoved = false
</script>

<div
  class="mention-picker"
  bind:this={element}
  style={`left: ${position.x}px; top: ${position.y}px`}
  role="dialog"
  tabindex="-1"
  aria-label="Mention a user"
  onmousedown={(event) => {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
  }}
>
  <input
    class="mention-picker-search"
    bind:value={query}
    placeholder="Search people…"
    aria-label="Search people"
    oninput={onqueryinput}
    onkeydown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        ondismiss()
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (options.length === 0) return
        const offset = event.key === 'ArrowDown' ? 1 : -1
        onactivechange((activeIndex + offset + options.length) % options.length)
      } else if (event.key === 'Enter') {
        event.preventDefault()
        const user = options[activeIndex]
        if (user) onselect(user)
        else ondismiss()
      }
    }}
  />
  {#if options.length === 0}
    <div class="mention-picker-empty">No people found</div>
  {:else}
    <div class="mention-picker-list" role="listbox">
      {#each options as user, index (user.id)}
        <button
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          class:active={index === activeIndex}
          onpointermove={(event) => {
            if (event.pointerType === 'touch') return
            if (lastPointer === null) {
              lastPointer = { x: event.clientX, y: event.clientY }
              return
            }
            if (
              !pointerMoved &&
              Math.abs(event.clientX - lastPointer.x) < 2 &&
              Math.abs(event.clientY - lastPointer.y) < 2
            ) {
              return
            }
            pointerMoved = true
            lastPointer = { x: event.clientX, y: event.clientY }
            onactivechange(index)
          }}
          onclick={() => onselect(user)}
        >
          <!-- FR-PROFILE-060–062: picture or initial, the shown name,
               and the username beside a full name. The inserted mention
               stays @username. -->
          <span class="mention-picker-avatar" aria-hidden="true">
            <MemberAvatar
              name={memberDisplayName(user) || user.username}
              avatarUrl={user.avatar_url}
            />
          </span>
          {#if hasFullName(user)}
            <span class="mention-picker-name">{memberDisplayName(user)}</span>
            <span class="mention-picker-username">@{user.username}</span>
          {:else}
            <span class="mention-picker-name">@{user.username}</span>
          {/if}
          {#if currentUser?.id === user.id}
            <span class="mention-picker-you">you</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  /* FR-PROFILE-061: the picture fills the mention picker's avatar bubble. */
  .mention-picker-avatar {
    overflow: hidden;
  }

  /* FR-PROFILE-062: the username beside a full name. */
  .mention-picker-username {
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
