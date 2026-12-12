<script lang="ts">
  import ConfirmDialog from '@/lib/components/common/ConfirmDialog.svelte'
  import PluginsTab from '@/lib/components/app/plugins/PluginsTab.svelte'
  import { closeConfirm, dialogsState, runConfirm } from '@/lib/app/core/dialogs.svelte'
  import type { PluginsRoute } from '@/lib/navigation/router'

  interface Props {
    online?: boolean
    pluginsRoute?: PluginsRoute
  }

  let { online = true, pluginsRoute }: Props = $props()
</script>

<!-- Mirrors App.svelte render order: SettingsPage/PluginsTab before AppOverlays/ConfirmDialog. -->
<div class="settings-content">
  <PluginsTab {online} {pluginsRoute} />
</div>

{#if dialogsState.confirmDialog}
  <ConfirmDialog
    dialog={dialogsState.confirmDialog}
    busy={dialogsState.confirmBusy}
    onclose={closeConfirm}
    onconfirm={() => void runConfirm()}
  />
{/if}
