<script lang="ts">
  import { lazyViewSourceEditorPanel } from './lazyRoutes'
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

  const activeEditor = $derived(viewSourceState.viewSourceEditor)
  const activePicker = $derived(
    activeEditor ? null : canvasViewPickerState.picker,
  )
  const ViewSourceEditorPanel = $derived(
    activeEditor || activePicker ? lazyViewSourceEditorPanel.get() : null,
  )
</script>

{#if activeEditor && ViewSourceEditorPanel}
  {#key activeEditor.sectionId}
    <ViewSourceEditorPanel
      editor={activeEditor}
      pageOptions={viewSourceState.viewSourcePageOptions}
      source={activeEditor.docId ? sourceOf(activeEditor.docId) : null}
      candidates={viewSourceCandidates(activeEditor)}
      showUnlink={viewSourceCanUnlink(activeEditor)}
      unlinkTitle="Copy the entries into this page and stop following the source"
      unpublished={viewSourceEditorUnpublished(activeEditor)}
      onclose={() => closeViewSourceEditor()}
      onChoosePage={chooseViewSourcePage}
      onChooseBlock={chooseViewSourceBlock}
      onClear={() => void unlinkViewSource()}
      onSave={() => void saveViewSource()}
    />
  {/key}
{:else if activePicker && ViewSourceEditorPanel}
  {#key activePicker.editor?.anchor ?? ''}
    <ViewSourceEditorPanel
      editor={activePicker.editor}
      pageOptions={viewSourceState.viewSourcePageOptions}
      source={activePicker.editor?.docId
        ? sourceOf(activePicker.editor.docId)
        : null}
      candidates={viewSourceCandidates(activePicker.editor)}
      showUnlink={false}
      unpublished={canvasViewPickerUnpublished(activePicker)}
      onclose={() => closeCanvasViewPicker()}
      onChoosePage={chooseCanvasViewPage}
      onChooseBlock={chooseCanvasViewBlock}
      onClear={() => {}}
      onSave={() => void saveCanvasViewPicker()}
    />
  {/key}
{/if}
