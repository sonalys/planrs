<script lang="ts">
  import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'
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

  const lazyViewSourceEditorPanel = createLazyComponent(
    () => import('@/lib/components/app/view/ViewSourceEditorPanel.svelte'),
  )
</script>

{#if viewSourceState.viewSourceEditor}
  {@const editor = viewSourceState.viewSourceEditor}
  {@const ViewSourceEditorPanel = lazyViewSourceEditorPanel.get()}
  {#if ViewSourceEditorPanel}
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
  {/if}
{:else if canvasViewPickerState.picker}
  {@const picker = canvasViewPickerState.picker}
  {@const ViewSourceEditorPanel = lazyViewSourceEditorPanel.get()}
  {#if ViewSourceEditorPanel}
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
{/if}
