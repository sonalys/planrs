<script lang="ts">
  import { tick } from 'svelte'
  import type { UserId } from '@/lib/models/ids'
  import MemberAvatar from './MemberAvatar.svelte'

  export interface PresenceUser {
    clientId: number
    /** The member's shown name (FR-PROFILE-060). */
    name: string
    color: string
    id?: UserId
    /** The member's picture; the bubble shows the initial without one. */
    avatar?: string
  }

  interface Props {
    users: PresenceUser[]
    avatarSize?: number
    overlap?: number
    onopenuser?: (id: UserId) => void
    /**
     * FR-CANVAS-065: picking a person does this instead of opening their
     * card; `picked` is the client whose avatar shows as picked.
     */
    onpick?: (user: PresenceUser) => void
    picked?: number | null
    pickLabel?: (user: PresenceUser, picked: boolean) => string
  }

  let {
    users,
    avatarSize = 24,
    overlap = 5,
    onopenuser,
    onpick,
    picked = null,
    pickLabel = (user, isPicked) =>
      isPicked ? `Stop following ${user.name}` : `Follow ${user.name}`,
  }: Props = $props()

  let host = $state<HTMLDivElement | null>(null)
  let counterButton = $state<HTMLButtonElement | null>(null)
  let cardElement = $state<HTMLDivElement | null>(null)
  let cardTrigger = $state<HTMLButtonElement | null>(null)
  let available = $state(0)
  let open = $state(false)
  let cardUser = $state<PresenceUser | null>(null)
  let cardPosition = $state({ top: 0, left: 0 })

  let step = $derived(avatarSize - overlap)

  $effect(() => {
    const node = host
    if (!node) return
    const update = () => {
      const parent = node.parentElement
      const parentRect = parent?.getBoundingClientRect()
      if (!parent || !parentRect) {
        available = node.getBoundingClientRect().width
        return
      }
      const previous = node.previousElementSibling
      if (!(previous instanceof HTMLElement)) {
        available = parentRect.width
        return
      }
      const previousRect = previous.getBoundingClientRect()
      // The breadcrumb fills the row, so its box width is not the room the
      // avatars can use. Its hidden measure element holds the intrinsic path
      // width; leave that much space and let the avatars take the rest.
      const measure = previous.querySelector<HTMLElement>(
        '.breadcrumb-measure',
      )
      const contentWidth = Math.min(
        measure?.getBoundingClientRect().width ?? previousRect.width,
        previousRect.width,
      )
      const gap = Number.parseFloat(
        getComputedStyle(parent).columnGap || getComputedStyle(parent).gap,
      )
      const start = previousRect.left + contentWidth + (gap || 0)
      available = Math.max(0, parentRect.right - start)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(() => {
          frame = 0
          update()
        })
      } else {
        update()
      }
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(node)
    if (node.parentElement) observer.observe(node.parentElement)
    if (node.previousElementSibling instanceof HTMLElement) {
      observer.observe(node.previousElementSibling)
    }
    const measure = node.parentElement?.querySelector<HTMLElement>(
      '.breadcrumb-measure',
    )
    if (measure) observer.observe(measure)
    return () => {
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
      }
      observer.disconnect()
    }
  })

  let visibleCount = $derived.by(() => {
    const total = users.length
    if (total === 0) return 0
    if (available <= 0) return total
    const natural = avatarSize + (total - 1) * step
    if (natural <= available) return total
    const fit = Math.floor((available - avatarSize) / step)
    return Math.max(0, Math.min(total - 1, fit))
  })

  let visibleUsers = $derived(users.slice(0, visibleCount))
  let hiddenUsers = $derived(users.slice(visibleCount))
  let showList = $derived(open && hiddenUsers.length > 0)

  $effect(() => {
    if (hiddenUsers.length === 0 && open) open = false
    const current = cardUser
    if (current && !users.some((user) => user.clientId === current.clientId)) {
      cardUser = null
    }
  })

  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node)
    return {
      destroy() {
        node.remove()
      },
    }
  }

  function toggleList(event: MouseEvent): void {
    event.stopPropagation()
    cardUser = null
    open = !open
  }

  function closeCard(restoreFocus = false): void {
    if (!cardUser) return
    cardUser = null
    if (restoreFocus) cardTrigger?.focus()
  }

  function openCard(event: MouseEvent, user: PresenceUser): void {
    event.stopPropagation()
    if (cardUser?.clientId === user.clientId) {
      closeCard(true)
      return
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const width = 236
    const viewportWidth = window.innerWidth || 0
    const left = Math.max(
      8,
      Math.min(rect.right - width, viewportWidth - width - 8),
    )
    open = false
    cardUser = user
    cardPosition = { top: rect.bottom + 8, left }
    cardTrigger = event.currentTarget as HTMLButtonElement
    void tick().then(() => cardElement?.focus())
  }

  function openProfile(user: PresenceUser): void {
    if (!user.id || !onopenuser) return
    closeCard()
    onopenuser(user.id)
  }

  function handleWindowClick(event: MouseEvent): void {
    const target = event.target
    if (target instanceof Element) {
      if (target.closest('.presence-card')) return
      if (target.closest('.presence-avatar-button')) return
      if (target.closest('.presence')) {
        return
      }
    }
    if (open) open = false
    if (cardUser) closeCard()
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return
    if (cardUser) {
      event.preventDefault()
      closeCard(true)
      return
    }
    if (!open) return
    event.preventDefault()
    open = false
    counterButton?.focus()
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<div
  class="presence"
  bind:this={host}
  style={`--presence-size: ${avatarSize}px; --presence-overlap: ${overlap}px`}
>
  <div class="presence-row" aria-label="People viewing this page">
    {#each visibleUsers as user (user.clientId)}
      {#if onpick}
        {@const isPicked = picked === user.clientId}
        <button
          type="button"
          class="presence-avatar presence-avatar-button"
          class:picked={isPicked}
          style={`background: ${user.color}; --presence-color: ${user.color}`}
          title={pickLabel(user, isPicked)}
          aria-label={pickLabel(user, isPicked)}
          aria-pressed={isPicked}
          onclick={(event) => {
            event.stopPropagation()
            onpick(user)
          }}
        >
          <!-- FR-PRESENCE-018: the picture, or the initial on the colour. -->
          <MemberAvatar name={user.name} avatarUrl={user.avatar} />
        </button>
      {:else}
        <button
          type="button"
          class="presence-avatar presence-avatar-button"
          class:open={cardUser?.clientId === user.clientId}
          style={`background: ${user.color}`}
          title={`${user.name} is viewing this page`}
          aria-label={`${user.name} is viewing this page. Open user info`}
          aria-haspopup="dialog"
          aria-expanded={cardUser?.clientId === user.clientId}
          onclick={(event) => openCard(event, user)}
        >
          <!-- FR-PRESENCE-018: the picture, or the initial on the colour. -->
          <MemberAvatar name={user.name} avatarUrl={user.avatar} />
        </button>
      {/if}
    {/each}
    {#if hiddenUsers.length > 0}
      <button
        type="button"
        class="presence-counter"
        class:open={showList}
        bind:this={counterButton}
        title={`${hiddenUsers.length} more ${
          hiddenUsers.length === 1 ? 'person' : 'people'
        } viewing this page`}
        aria-label={`Show ${hiddenUsers.length} more ${
          hiddenUsers.length === 1 ? 'person' : 'people'
        } viewing this page`}
        aria-haspopup="true"
        aria-expanded={showList}
        onclick={toggleList}
      >
        +{hiddenUsers.length}
      </button>
    {/if}
  </div>
  {#if showList}
    <div class="presence-popover" role="dialog" aria-label="People viewing this page">
      <p class="presence-popover-heading">Viewing this page</p>
      <ul class="presence-list">
        {#each users as user (user.clientId)}
          {@const personId = user.id ?? null}
          <li class="presence-person">
            <span
              class="presence-person-avatar"
              style={`background: ${user.color}`}
              aria-hidden="true"
            >
              <MemberAvatar name={user.name} avatarUrl={user.avatar} />
            </span>
            {#if onpick}
              <button
                type="button"
                class="presence-person-name presence-person-link"
                title={pickLabel(user, picked === user.clientId)}
                aria-pressed={picked === user.clientId}
                onclick={() => {
                  open = false
                  onpick(user)
                }}
              >
                {user.name}
              </button>
            {:else if onopenuser && personId}
              <button
                type="button"
                class="presence-person-name presence-person-link"
                title={user.name}
                onclick={() => {
                  open = false
                  onopenuser(personId)
                }}
              >
                {user.name}
              </button>
            {:else}
              <span class="presence-person-name" title={user.name}>
                {user.name}
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</div>

{#if cardUser}
  <div
    class="presence-card"
    role="dialog"
    aria-label={`${cardUser.name} is viewing this page`}
    tabindex="-1"
    style={`top: ${cardPosition.top}px; left: ${cardPosition.left}px`}
    bind:this={cardElement}
    use:portal
  >
    <div class="presence-card-identity">
      <span
        class="presence-card-avatar"
        style={`background: ${cardUser.color}`}
        aria-hidden="true"
      >
        <MemberAvatar name={cardUser.name} avatarUrl={cardUser.avatar} />
      </span>
      <div class="presence-card-meta">
        <p class="presence-card-name">{cardUser.name}</p>
        <p class="presence-card-status">
          <span class="presence-card-dot" aria-hidden="true"></span>
          Viewing this page
        </p>
      </div>
    </div>
    {#if cardUser.id && onopenuser}
      <button
        type="button"
        class="presence-card-action"
        onclick={() => cardUser && openProfile(cardUser)}
      >
        View profile
        <span aria-hidden="true">→</span>
      </button>
    {:else}
      <p class="presence-card-note">Profile unavailable for this guest.</p>
    {/if}
  </div>
{/if}

<style>
  .presence {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex: 0 0 auto;
    max-width: 100%;
    margin-left: auto;
    min-width: 0;
  }

  .presence-row {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    min-width: 0;
    /* The count already limits rendered avatars, so keep overflow visible to
       avoid clipping the hover ring on the first and last avatar. */
    overflow: visible;
  }

  .presence-row > :first-child {
    margin-left: 0;
  }

  .presence-avatar,
  .presence-counter {
    display: grid;
    place-items: center;
    flex: none;
    width: var(--presence-size);
    height: var(--presence-size);
    margin-left: calc(var(--presence-overlap) * -1);
    border: 2px solid var(--bg);
    border-radius: 50%;
    font-family: inherit;
    font-size: 10px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
    user-select: none;
  }

  .presence-avatar {
    position: relative;
    z-index: 0;
    overflow: hidden;
    padding: 0;
    color: #fff;
    cursor: pointer;
    transition:
      transform 120ms ease,
      box-shadow 120ms ease,
      z-index 0s;
  }

  .presence-avatar:hover,
  .presence-avatar:focus-visible,
  /* FR-CANVAS-065: the person being followed. */
  .presence-avatar.picked {
    z-index: 2;
    box-shadow:
      0 0 0 2px var(--page),
      0 0 0 4px var(--presence-color, var(--accent));
  }

  .presence-avatar.open {
    z-index: 2;
    transform: translateY(-1px);
    box-shadow:
      0 0 0 2px var(--page),
      0 0 0 4px var(--accent);
    outline: none;
  }

  .presence-counter {
    background: var(--border);
    color: var(--text);
    padding: 0;
    font-family: inherit;
    cursor: pointer;
  }

  .presence-counter:hover,
  .presence-counter:focus-visible,
  .presence-counter.open {
    background: var(--border-strong);
  }

  .presence-popover {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    left: auto;
    z-index: 40;
    min-width: 200px;
    max-width: min(280px, 70vw);
    max-height: 260px;
    overflow: auto;
    padding: 6px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--page);
    box-shadow: var(--shadow);
  }

  .presence-popover-heading {
    margin: 4px 8px 6px;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .presence-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .presence-person {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 5px 6px;
    border-radius: 6px;
  }

  .presence-person:hover {
    background: var(--hover);
  }

  .presence-person-avatar {
    display: grid;
    place-items: center;
    flex: none;
    width: 22px;
    height: 22px;
    overflow: hidden;
    border-radius: 50%;
    color: #fff;
    font-size: 10px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
  }

  .presence-person-name {
    min-width: 0;
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .presence-person-link {
    padding: 0;
    border: 0;
    background: transparent;
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }

  .presence-person-link:hover,
  .presence-person-link:focus-visible {
    color: var(--accent);
    outline: none;
  }

  .presence-card {
    position: fixed;
    z-index: 120;
    display: flex;
    flex-direction: column;
    gap: 12px;
    width: 236px;
    padding: 14px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--page);
    box-shadow: var(--shadow);
    outline: none;
  }

  .presence-card-identity {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .presence-card-avatar {
    display: grid;
    place-items: center;
    flex: none;
    width: 38px;
    height: 38px;
    overflow: hidden;
    border-radius: 50%;
    color: #fff;
    font-size: 15px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
  }

  .presence-card-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .presence-card-name {
    overflow: hidden;
    margin: 0;
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .presence-card-status {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    color: var(--muted);
    font-size: 12px;
  }

  .presence-card-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--good);
  }

  .presence-card-action {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
    cursor: pointer;
  }

  .presence-card-action:hover,
  .presence-card-action:focus-visible {
    border-color: var(--border-strong);
    background: var(--hover);
    outline: none;
  }

  .presence-card-note {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
  }
</style>
