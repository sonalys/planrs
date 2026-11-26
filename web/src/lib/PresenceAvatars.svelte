<script lang="ts">
  import type { UserId } from './ids'

  export interface PresenceUser {
    clientId: number
    name: string
    color: string
    id?: UserId
  }

  interface Props {
    users: PresenceUser[]
    avatarSize?: number
    overlap?: number
    onopenuser?: (id: UserId) => void
  }

  let {
    users,
    avatarSize = 24,
    overlap = 5,
    onopenuser,
  }: Props = $props()

  let host = $state<HTMLDivElement | null>(null)
  let counterButton = $state<HTMLButtonElement | null>(null)
  let available = $state(0)
  let open = $state(false)

  let step = $derived(avatarSize - overlap)

  $effect(() => {
    const node = host
    if (!node) return
    const update = () => {
      available = node.getBoundingClientRect().width
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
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
  })

  function toggleList(event: MouseEvent): void {
    event.stopPropagation()
    open = !open
  }

  function handleWindowClick(event: MouseEvent): void {
    if (!open) return
    const target = event.target
    if (target instanceof Node && host?.contains(target)) return
    open = false
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !open) return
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
      <span
        class="presence-avatar"
        style={`background: ${user.color}`}
        title={`${user.name} is viewing this page`}
      >
        {user.name.slice(0, 1).toUpperCase()}
      </span>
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
              {user.name.slice(0, 1).toUpperCase()}
            </span>
            {#if onopenuser && personId}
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

<style>
  .presence {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1 1 auto;
    min-width: 0;
  }

  .presence-row {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    min-width: 0;
    overflow: hidden;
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
    font-size: 10px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
    user-select: none;
  }

  .presence-avatar {
    color: #fff;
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
    left: 0;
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
</style>
