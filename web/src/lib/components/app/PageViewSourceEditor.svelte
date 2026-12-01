<script lang="ts">
  import ViewSourceEditorPanel from '@/lib/components/table/ViewSourceEditorPanel.svelte'
  import {
    chooseViewSourceBlock,
    chooseViewSourcePage,
    closeViewSourceEditor,
    saveViewSource,
    unlinkViewSource,
    viewSourceCandidates,
    viewSourceCanUnlink,
    viewSourceEditorUnpublished,
    viewSourceState,
  } from '@/lib/app/viewSource.svelte'
  import { viewSourceState as sourceOf } from '@/lib/app/viewSources.svelte'
</script>

{#if viewSourceState.viewSourceEditor}
  {@const editor = viewSourceState.viewSourceEditor}
  <!-- FR-SECTION-054, FR-SECTION-078: choose a page, then one of its blocks. -->
  <ViewSourceEditorPanel
    {editor}
    pageOptions={viewSourceState.viewSourcePageOptions}
    source={editor.docId ? sourceOf(editor.docId) : null}
    candidates={viewSourceCandidates(editor)}
    showUnlink={viewSourceCanUnlink(editor)}
    unlinkTitle="Copy the entries into this page and stop following the source"
    unpublished={viewSourceEditorUnpublished(editor)}
    onclose={() => closeViewSourceEditor()}
    onChoosePage={chooseViewSourcePage}
    onChooseBlock={chooseViewSourceBlock}
    onClear={() => void unlinkViewSource()}
    onSave={() => void saveViewSource()}
  />
{/if}
