<script lang="ts">
  import PageChecklistEntryEditor from '@/lib/components/app/PageChecklistEntryEditor.svelte'
  import ChecklistBlock from '@/lib/components/page/ChecklistBlock.svelte'
  import {
    checklistItemCanWrite,
    checklistSourceCanWrite,
  } from '@/lib/app/access.svelte'
  import { authState } from '@/lib/app/auth.svelte'
  import { blockChecklistItems } from '@/lib/app/blockChecklists.svelte'
  import {
    backspaceEmptyChecklistEntry,
    beginChecklistDraft,
    checklistEntriesState,
    commitChecklistDraft,
    focusAdjacentChecklistEntry,
    handleChecklistDraftEnter,
    indentChecklistDraft,
    navigateChecklistDraft,
    setChecklistDraftLabel,
  } from '@/lib/app/checklistEntries.svelte'
  import {
    checklistEntryEditorState,
    openEditChecklistEntryEditor,
  } from '@/lib/app/checklistEntryEditor.svelte'
  import {
    addChecklistItemAfter,
    checklistItemsState,
    cutChecklistSelection,
    removeChecklistItem,
    saveChecklistLabel,
    toggleChecklist,
  } from '@/lib/app/checklistItems.svelte'
  import { pasteChecklistEntries } from '@/lib/app/checklistPaste'
  import {
    beginChecklistDrag,
    checklistReorderState,
    dragOverChecklistSlot,
    dropChecklistSlot,
    endChecklistDrag,
    handleChecklistReorderKeydown,
    indentChecklistItem,
  } from '@/lib/app/checklistReorder.svelte'
  import { membersState } from '@/lib/app/members.svelte'
  import {
    collaborationFor,
    pageDocumentState,
  } from '@/lib/app/pageDocument.svelte'
  import {
    loadReferenceTarget,
    referencesState,
    resolveReferencePropertyValue,
    resolveReferenceValue,
    updateRichTextReferences,
  } from '@/lib/app/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
  } from '@/lib/app/routing.svelte'
  import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'
  import { keepWheelInContent, liftToTopLayer } from './embedScroll'

  /**
   * The content of a checklist block object on a canvas (FR-CANVAS-182,
   * DR-0056): the page's checklist, edited in place as a checklist block is
   * (FR-CHECK): entries added, checked, edited, indented, and reordered. The
   * object is a virtual section whose id is its document id, so the
   * checklist modules find its list as a block's. It fills the content box
   * and scrolls inside it. A viewer who cannot change it gets the checklist
   * read only (FR-CANVAS-188).
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()

  const id = $derived(ctx.objectId as string)
  const readOnly = $derived(!ctx.canWrite)
  const items = $derived(blockChecklistItems(id))
  const draft = $derived(
    checklistEntriesState.checklistDraft?.sectionId === id
      ? checklistEntriesState.checklistDraft
      : null,
  )
  const name = $derived(ctx.text.trim() || 'Checklist')
  const canAdd = $derived(
    !readOnly && checklistItemsState.checklistSupported && draft === null,
  )

  /** A new entry at the end of the list, as Enter in the last one opens. */
  function addEntry(): void {
    beginChecklistDraft(items.at(-1)?.targetId ?? null, id)
  }
</script>

{#snippet editorPanel()}
  <!-- The entry editor is placed against the window; in the canvas's scaled
       world it is lifted into the top layer to be (DR-0056). -->
  <div class="canvas-embed-layer" use:liftToTopLayer>
    <PageChecklistEntryEditor />
  </div>
{/snippet}

<!-- The scroll box is a named region the keyboard can reach and scroll; the
     element names the virtual section, so moves between entries stay inside
     this checklist (DR-0056). -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<section
  class="canvas-checklist-embed"
  data-canvas-embed="checklist"
  data-page-section={id}
  aria-label={name}
  tabindex="0"
  use:keepWheelInContent
>
  <ChecklistBlock
    {items}
    {draft}
    supported={checklistItemsState.checklistSupported}
    labelName={checklistItemsState.checklistLabelName}
    editor={checklistEntryEditorState.checklistEntryEditor}
    dragKey={checklistReorderState.checklistDragKey}
    drop={checklistReorderState.checklistDrop}
    dropActive={!readOnly && checklistReorderState.checklistDragSection === id}
    reorderable={!readOnly}
    canWriteSource={() => !readOnly && checklistSourceCanWrite()}
    itemCanWrite={(item) => !readOnly && checklistItemCanWrite(item)}
    onPasteEntries={(item, entries) => pasteChecklistEntries(item, entries, id)}
    onIndent={(item, direction) =>
      void indentChecklistItem(item, direction, id)}
    {collaborationFor}
    remoteSelections={pageDocumentState.remoteSelections}
    linkOptions={referencesState.linkOptions}
    currentUser={authState.currentUserSummary}
    users={membersState.userDirectory}
    referenceValues={referencesState.referenceValues}
    {resolveReferenceValue}
    {resolveReferencePropertyValue}
    {openDocumentReference}
    openUser={openUserProfile}
    {loadReferenceTarget}
    onToggle={(item) => void toggleChecklist(item, id)}
    onSaveLabel={(item, html) => void saveChecklistLabel(item, html, id)}
    onEdit={openEditChecklistEntryEditor}
    onRemove={(item) => void removeChecklistItem(item, id)}
    onCutSelection={(removed, trimmed) =>
      cutChecklistSelection(removed, trimmed, id)}
    onEnterItem={(item) => addChecklistItemAfter(item, id)}
    onDraftEnter={(html) => handleChecklistDraftEnter(id, html)}
    onDraftLabel={setChecklistDraftLabel}
    onDraftBlur={(html, key) => void commitChecklistDraft(html, key)}
    onDraftIndent={indentChecklistDraft}
    onDraftNavigate={(direction) => navigateChecklistDraft(direction, id)}
    onBackspaceEmptyItem={(item) => void backspaceEmptyChecklistEntry(id, item)}
    onDraftBackspace={() => void backspaceEmptyChecklistEntry(id, null)}
    onReferencesChange={(item, ids) =>
      updateRichTextReferences(`checklist:${item.targetId}`, ids)}
    onFocusAdjacent={(item, direction) =>
      focusAdjacentChecklistEntry(item, direction, id)}
    onDragStart={(event, key) => beginChecklistDrag(event, key, id)}
    onDragEnd={endChecklistDrag}
    onSlotDragOver={(event, slotIndex) =>
      dragOverChecklistSlot(event, id, slotIndex)}
    onSlotDrop={(event, slotIndex) => dropChecklistSlot(event, id, slotIndex)}
    onReorderKeydown={(event, key) =>
      handleChecklistReorderKeydown(event, key, id)}
    {editorPanel}
  />
  {#if canAdd}
    <!-- FR-CANVAS-182: the box has no line after it to press Enter on, so
         a new entry is opened from here. -->
    <button
      type="button"
      class="canvas-checklist-add"
      data-canvas-checklist-add={id}
      onclick={addEntry}
    >
      <span aria-hidden="true">+</span> Add entry
    </button>
  {/if}
</section>

<style>
  /* FR-CANVAS-182: the checklist fills the content box from edge to edge,
     and the box scrolls when the list is longer. */
  .canvas-checklist-embed {
    display: block;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    /* FR-CANVAS-197: entries are set in from the frame, as page text is. */
    padding: 6px 8px;
    overflow: auto;
    overscroll-behavior: contain;
    background: var(--page);
  }

  .canvas-checklist-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  /* The list's grips hang in its own gutter at its right edge, inside the
     box. */
  .canvas-checklist-embed :global(.checklist) {
    inline-size: 100%;
    margin: 0;
  }

  .canvas-checklist-add {
    display: flex;
    align-items: center;
    gap: 6px;
    inline-size: 100%;
    min-block-size: 30px;
    padding: 4px 10px;
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }

  .canvas-checklist-add:hover {
    background: var(--hover);
    color: var(--text);
  }

  .canvas-checklist-add:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  /* A zero-sized anchor in the top layer: the panel inside it places itself
     against the window. */
  .canvas-embed-layer:global([popover]) {
    position: fixed;
    inset: 0 auto auto 0;
    inline-size: 0;
    block-size: 0;
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    overflow: visible;
  }
</style>
