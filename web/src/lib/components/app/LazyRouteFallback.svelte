<script lang="ts">
  /*
   * FR-SYNC-047: accessible centered recovery view shown when a lazy workspace
   * route fails to load (for example while offline before chunks were cached),
   * reusing `ViewLayout` so it fits cleanly inside `.main` without overflow.
   */
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'

  interface Props {
    title: string
    online: boolean
    onRetry: () => void
    onBack?: (() => void) | null
    backLabel?: string
  }

  let {
    title,
    online,
    onRetry,
    onBack = null,
    backLabel = 'Back to workspace',
  }: Props = $props()
</script>

<ViewLayout layout="centered" class="workspace-empty lazy-route-fallback">
  <h1>{title}</h1>
  <p class="muted" role="status">
    {#if !online}
      {onBack
        ? 'This view isn’t cached on this device yet. Reconnect to load it, or go back.'
        : 'This view isn’t cached on this device yet. Reconnect to load it.'}
    {:else}
      This view couldn’t be loaded right now. Try again, or reload if an update
      is available.
    {/if}
  </p>
  <div class="lazy-route-fallback-actions">
    <button type="button" class="primary" onclick={onRetry}>Try again</button>
    {#if onBack}
      <button type="button" class="secondary" onclick={onBack}>
        {backLabel}
      </button>
    {/if}
  </div>
</ViewLayout>
