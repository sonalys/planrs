<script lang="ts">
  import { nameInitial, safeAvatarUrl } from '@/lib/models/workspace/users'

  /*
   * The inside of a member's avatar bubble: the account's picture, or the
   * first letter of the shown name when there is none or it fails to load,
   * for example offline (FR-PROFILE-061, FR-PRESENCE-018). The bubble around
   * it keeps each surface's own size, shape, and colour.
   */
  interface Props {
    /** The member's shown name (FR-PROFILE-060). */
    name: string
    /** The account's picture; only an absolute http(s) URL loads. */
    avatarUrl?: string | null
  }

  let { name, avatarUrl = null }: Props = $props()

  let source = $derived(safeAvatarUrl(avatarUrl))
  let failedSource = $state<string | null>(null)
</script>

{#if source && failedSource !== source}
  <img
    class="member-avatar-picture"
    src={source}
    alt=""
    referrerpolicy="no-referrer"
    loading="lazy"
    decoding="async"
    draggable="false"
    onerror={() => (failedSource = source)}
  />
{:else}
  {nameInitial(name)}
{/if}

<style>
  .member-avatar-picture {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    object-fit: cover;
    pointer-events: none;
  }
</style>
