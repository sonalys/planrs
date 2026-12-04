<script lang="ts">
  import ChecklistEntryEditorPanel from '@/lib/components/page/ChecklistEntryEditorPanel.svelte'
  import { canWriteReference } from '@/lib/app/access.svelte'
  import {
    checklistEntryEditorPointing,
    checklistEntryEditorState,
    checklistEntryEditorUnpublished,
    chooseChecklistEntryPage,
    closeChecklistEntryEditor,
    closeChecklistEntryNewProperty,
    createChecklistEntryBooleanProperty,
    openChecklistEntryNewProperty,
    saveChecklistEntryEditor,
    unpointChecklistEntryEditor,
  } from '@/lib/app/checklistEntryEditor.svelte'
</script>

{#if checklistEntryEditorState.checklistEntryEditor}
  <ChecklistEntryEditorPanel
    editor={checklistEntryEditorState.checklistEntryEditor}
    pageOptions={checklistEntryEditorState.checklistEntryPageOptions}
    labelOptions={checklistEntryEditorState.checklistEntryLabelOptions}
    doneOptions={checklistEntryEditorState.checklistEntryDoneOptions}
    unpublished={checklistEntryEditorUnpublished(checklistEntryEditorState.checklistEntryEditor)}
    canWriteTarget={canWriteReference}
    onclose={closeChecklistEntryEditor}
    onChoosePage={chooseChecklistEntryPage}
    onOpenNewProperty={openChecklistEntryNewProperty}
    onCloseNewProperty={closeChecklistEntryNewProperty}
    onCreateProperty={() => void createChecklistEntryBooleanProperty()}
    onSave={() => void saveChecklistEntryEditor()}
    onUnpoint={checklistEntryEditorPointing(checklistEntryEditorState.checklistEntryEditor)
      ? unpointChecklistEntryEditor
      : undefined}
  />
{/if}
