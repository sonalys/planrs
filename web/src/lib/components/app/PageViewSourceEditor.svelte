<script lang="ts">
  import ViewSourceEditorPanel from '@/lib/components/table/ViewSourceEditorPanel.svelte'
  import {
    closeViewSourceEditor,
    refreshViewSourceSections,
    saveViewSource,
    unlinkViewSource,
    viewSourceCanUnlink,
    viewSourceEditorUnpublished,
    viewSourceState,
  } from '@/lib/app/viewSource.svelte'
</script>

{#if viewSourceState.viewSourceEditor}
  <ViewSourceEditorPanel
    editor={viewSourceState.viewSourceEditor}
    pageOptions={viewSourceState.viewSourcePageOptions}
    showUnlink={viewSourceCanUnlink(viewSourceState.viewSourceEditor)}
    unlinkTitle="Copy the entries into this page and stop following the source"
    unpublished={viewSourceEditorUnpublished(viewSourceState.viewSourceEditor)}
    onclose={() => closeViewSourceEditor()}
    onChoosePage={(id) => void refreshViewSourceSections(id)}
    onClear={() => void unlinkViewSource()}
    onSave={() => void saveViewSource()}
  />
{/if}
