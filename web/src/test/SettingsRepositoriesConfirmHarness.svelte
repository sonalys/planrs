<script lang="ts">
  import ConfirmDialog from '@/lib/components/common/ConfirmDialog.svelte'
  import SettingsRepositoriesTab from '@/lib/components/app/settings/SettingsRepositoriesTab.svelte'
  import { closeConfirm, dialogsState, runConfirm } from '@/lib/app/core/dialogs.svelte'

  interface Props {
    online?: boolean
  }

  let { online = true }: Props = $props()
</script>

<div class="settings-content">
  <SettingsRepositoriesTab {online} />
</div>

{#if dialogsState.confirmDialog}
  <ConfirmDialog
    dialog={dialogsState.confirmDialog}
    busy={dialogsState.confirmBusy}
    onclose={closeConfirm}
    onconfirm={() => void runConfirm()}
  />
{/if}
