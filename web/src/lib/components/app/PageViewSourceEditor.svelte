<script lang="ts">
  import ViewSourceEditorPanel from '@/lib/components/app/view/ViewSourceEditorPanel.svelte'
  import {
    canvasViewPickerState,
    canvasViewPickerUnpublished,
    chooseCanvasViewBlock,
    chooseCanvasViewPage,
    closeCanvasViewPicker,
    saveCanvasViewPicker,
  } from '@/lib/app/canvas/canvasViewObjects.svelte'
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
  } from '@/lib/app/page/viewSource.svelte'
  import { viewSourceState as sourceOf } from '@/lib/app/page/viewSources.svelte'
</script>

{#if viewSourceState.viewSourceEditor}
  {@const editor = viewSourceState.viewSourceEditor}
  <!-- FR-SECTION-054, FR-SECTION-078, FR-SECTION-151: choose a page, then one
       of its blocks. Keyed by sectionId so switching directly between two live
       views remounts and re-anchors the picker to the newly clicked button. -->
  {#key editor.sectionId}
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
  {/key}
{:else if canvasViewPickerState.picker}
  {@const picker = canvasViewPickerState.picker}
  <!-- FR-CANVAS-183: a view object's picker, drawn outside the canvas's
       scaled world and floated against the object's button. -->
  {#key picker.editor.anchor}
    <ViewSourceEditorPanel
      editor={picker.editor}
      pageOptions={viewSourceState.viewSourcePageOptions}
      source={picker.editor.docId ? sourceOf(picker.editor.docId) : null}
      candidates={viewSourceCandidates(picker.editor)}
      showUnlink={false}
      unpublished={canvasViewPickerUnpublished(picker)}
      onclose={() => closeCanvasViewPicker()}
      onChoosePage={chooseCanvasViewPage}
      onChooseBlock={chooseCanvasViewBlock}
      onClear={() => {}}
      onSave={() => void saveCanvasViewPicker()}
    />
  {/key}
{/if}
