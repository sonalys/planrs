<script lang="ts">
  import { nameInitial, safeAvatarUrl } from "@/lib/models/workspace/users";

  interface Props {
    name: string;

    avatarUrl?: string | null;
  }

  let { name, avatarUrl = null }: Props = $props();

  let source = $derived(safeAvatarUrl(avatarUrl));
  let failedSource = $state<string | null>(null);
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
