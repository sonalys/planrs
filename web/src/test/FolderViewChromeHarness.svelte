<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import FolderView from '@/lib/components/workspace/FolderView.svelte'
  import {
    createViewChrome,
    setViewChrome,
  } from '@/lib/components/navigation/viewChrome.svelte'

  let props: ComponentProps<typeof FolderView> = $props()

  const viewChrome = createViewChrome()
  setViewChrome(viewChrome)
</script>

{#if viewChrome.topbarActions}
  <div data-testid="topbar-actions">
    {@render viewChrome.topbarActions()}
  </div>
{/if}
<FolderView {...props} />
