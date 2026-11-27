<script lang="ts">
  type IconName =
    | 'grip'
    | 'pencil'
    | 'plus'
    | 'trash'
    | 'close'
    | 'share'
    | 'copy'
    | 'offline'
    | 'clip'
    | 'more'
    | 'page'
    | 'folder'
    | 'folder-plus'
    | 'palette'
    | 'refresh'
    | 'settings'
    | 'check'
    | 'pin'
    | 'clock'
    | 'cloud-off'

  interface Props {
    name: IconName
    saved?: boolean
    class?: string
  }

  let { name, saved = false, class: className = '' }: Props = $props()
</script>

{#if name === 'grip'}
  <svg
    viewBox="0 0 12 20"
    width="12"
    height="20"
    fill="currentColor"
    aria-hidden="true"
  >
    <circle cx="3.5" cy="3.5" r="1.2" />
    <circle cx="8.5" cy="3.5" r="1.2" />
    <circle cx="3.5" cy="10" r="1.2" />
    <circle cx="8.5" cy="10" r="1.2" />
    <circle cx="3.5" cy="16.5" r="1.2" />
    <circle cx="8.5" cy="16.5" r="1.2" />
  </svg>
{:else if name === 'pencil'}
  <svg
    class={className || 'pencil-icon'}
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
{:else if name === 'plus'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <path d="M8 2v12M2 8h12" />
  </svg>
{:else if name === 'trash'}
  <svg
    class={className}
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M4 7h16" />
    <path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
    <path d="M6 7v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7" />
  </svg>
{:else if name === 'close'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
{:else if name === 'share'}
  <svg
    class={className}
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
{:else if name === 'copy'}
  <svg
    class={className}
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15V5a2 2 0 0 1 2-2h10" />
  </svg>
{:else if name === 'offline'}
  <svg
    class={className}
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M4.4 15.3A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.4 8.3" />
    {#if saved}
      <path d="m8 17 3 3 5-6" />
    {:else}
      <path d="M12 13v8" />
      <path d="m8 17 4 4 4-4" />
    {/if}
  </svg>
{:else if name === 'more'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="currentColor"
    aria-hidden="true"
  >
    <circle cx="3" cy="8" r="1.4" />
    <circle cx="8" cy="8" r="1.4" />
    <circle cx="13" cy="8" r="1.4" />
  </svg>
{:else if name === 'clip'}
  <svg
    class={className}
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path
      d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"
    />
    <path
      d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
    />
  </svg>
{:else if name === 'page'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M4 2h5l3 3v9H4Z" />
    <path d="M9 2v3h3" />
    <path d="M6 8h4M6 11h4" />
  </svg>
{:else if name === 'folder'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2 4h4l1.5 2H14v6.5H2Z" />
  </svg>
{:else if name === 'folder-plus'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2 4h4l1.5 2H14v6.5H2Z" />
    <path d="M8 8.5v3M6.5 10h3" />
  </svg>
{:else if name === 'palette'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M8 2a6 6 0 1 0 0 12c1 0 1.5-.7 1.5-1.5S8.8 11 8.8 10.2 9.5 9 10.5 9H12a2 2 0 0 0 2-2A5 5 0 0 0 8 2Z" />
    <circle cx="5.5" cy="6" r=".8" fill="currentColor" stroke="none" />
    <circle cx="8" cy="4.6" r=".8" fill="currentColor" stroke="none" />
    <circle cx="10.6" cy="6" r=".8" fill="currentColor" stroke="none" />
  </svg>
{:else if name === 'refresh'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M13 6.5A5.5 5.5 0 0 0 3 4" />
    <path d="M3 2v3h3" />
    <path d="M3 9.5A5.5 5.5 0 0 0 13 12" />
    <path d="M13 14v-3h-3" />
  </svg>
{:else if name === 'settings'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v1.4M8 12.8v1.4M2.8 8H1.4M14.6 8h-1.4M4.3 4.3l-1-1M12.7 12.7l-1-1M11.7 4.3l1-1M3.3 12.7l1-1" />
  </svg>
{:else if name === 'check'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="m3 8.5 3 3 7-7" />
  </svg>
{:else if name === 'pin'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="m6 2 4 0-1 4 2.5 2.5H6.5L8 15 4.5 8.5H2L4.5 6Z" />
  </svg>
{:else if name === 'clock'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="6" />
    <path d="M8 4.5V8l2.5 1.5" />
  </svg>
{:else if name === 'cloud-off'}
  <svg
    class={className}
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M4.3 10.7A3.5 3.5 0 0 1 5 4.1a4.5 4.5 0 0 1 7 1.6 3 3 0 0 1 1 5.3" />
    <path d="m2.5 2.5 11 11" />
  </svg>
{/if}
