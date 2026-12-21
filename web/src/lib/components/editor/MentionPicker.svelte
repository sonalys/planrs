<script lang="ts">
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import {
    popOverlayHistory,
    pushOverlayHistory,
  } from "@/lib/navigation/overlayHistory";
  import {
    groupLabel,
    hasFullName,
    MEMBER_GROUP,
    type MentionOption,
    type MentionUser,
    memberDisplayName,
  } from "@/lib/models/workspace/users";

  interface Props {
    options: readonly MentionOption[];
    query: string;
    activeIndex: number;
    position: { x: number; y: number };
    currentUser: MentionUser | null;
    hasGroups?: boolean;
    element?: HTMLDivElement | null;
    onqueryinput: () => void;
    onactivechange: (index: number) => void;
    onselect: (option: MentionOption) => void;
    ondismiss: () => void;
  }

  let {
    options,
    query = $bindable(),
    activeIndex,
    position,
    currentUser,
    hasGroups = false,
    element = $bindable(null),
    onqueryinput,
    onactivechange,
    onselect,
    ondismiss,
  }: Props = $props();

  let lastPointer: { x: number; y: number } | null = null;
  let pointerMoved = false;

  function optionKey(option: MentionOption): string {
    return option.kind === "group" ? `group:${option.name}` : option.user.id;
  }

  const supportsPopover =
    typeof HTMLElement !== "undefined" &&
    typeof HTMLElement.prototype.showPopover === "function";

  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node);
    if (supportsPopover) {
      try {
        node.showPopover();
      } catch {}
    }
    const overlayToken = pushOverlayHistory(() => ondismiss());
    return {
      destroy() {
        popOverlayHistory(overlayToken);
        if (supportsPopover) {
          try {
            node.hidePopover();
          } catch {}
        }
        node.remove();
      },
    };
  }
</script>

<div
  class="mention-picker"
  popover={supportsPopover ? "manual" : undefined}
  bind:this={element}
  use:portal
  style={`left: ${position.x}px; top: ${position.y}px`}
  role="dialog"
  tabindex="-1"
  aria-label="Mention a user"
  onmousedown={(event) => {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  }}
>
  <input
    class="mention-picker-search"
    bind:value={query}
    placeholder={hasGroups ? "Search people or groups…" : "Search people…"}
    aria-label={hasGroups ? "Search people or groups" : "Search people"}
    oninput={onqueryinput}
    onkeydown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        ondismiss();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (options.length === 0) return;
        const offset = event.key === "ArrowDown" ? 1 : -1;
        onactivechange(
          (activeIndex + offset + options.length) % options.length,
        );
      } else if (event.key === "Enter") {
        event.preventDefault();
        const option = options[activeIndex];
        if (option) onselect(option);
        else ondismiss();
      }
    }}
  />
  {#if options.length === 0}
    <div class="mention-picker-empty">
      {hasGroups ? "No people or groups found" : "No people found"}
    </div>
  {:else}
    <div class="mention-picker-list" role="listbox">
      {#each options as option, index (optionKey(option))}
        <button
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          class:active={index === activeIndex}
          onpointermove={(event) => {
            if (event.pointerType === "touch") return;
            if (lastPointer === null) {
              lastPointer = { x: event.clientX, y: event.clientY };
              return;
            }
            if (
              !pointerMoved &&
              Math.abs(event.clientX - lastPointer.x) < 2 &&
              Math.abs(event.clientY - lastPointer.y) < 2
            ) {
              return;
            }
            pointerMoved = true;
            lastPointer = { x: event.clientX, y: event.clientY };
            onactivechange(index);
          }}
          onclick={() => onselect(option)}
        >
          {#if option.kind === "group"}
            <span
              class="mention-picker-avatar mention-picker-group-avatar"
              aria-hidden="true"
            >
              @
            </span>
            <span class="mention-picker-name">@{option.name}</span>
            <span class="mention-picker-username">
              {option.name === MEMBER_GROUP
                ? "All members · @all"
                : groupLabel(option.name)}
            </span>
            <span class="mention-picker-group-badge">
              {option.memberCount > 0
                ? `${option.memberCount} ${option.memberCount === 1 ? "member" : "members"}`
                : "group"}
            </span>
          {:else}
            {@const user = option.user}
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
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .mention-picker-avatar {
    overflow: hidden;
  }

  .mention-picker-username {
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
