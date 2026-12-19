<script lang="ts">
  import { tick } from "svelte";
  import ChecklistBlock from "@/lib/components/checklist/ChecklistBlock.svelte";
  import { focusChecklistDraftLabel } from "@/lib/navigation/focusNavigation";
  import {
    accessState,
    checklistItemCanWrite,
  } from "@/lib/app/core/access.svelte";
  import { authState } from "@/lib/app/core/auth.svelte";
  import { showError } from "@/lib/app/core/notices.svelte";
  import { blockChecklistItems } from "@/lib/app/page/blockChecklists.svelte";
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
  } from "@/lib/app/page/checklistEntries.svelte";
  import {
    addChecklistItemAfter,
    checklistItemsState,
    cutChecklistSelection,
    removeChecklistItem,
    toggleChecklist,
  } from "@/lib/app/page/checklistItems.svelte";
  import { pasteChecklistEntries } from "@/lib/app/page/checklistPaste";
  import {
    beginChecklistDrag,
    checklistReorderState,
    dragOverChecklistSlot,
    dropChecklistSlot,
    endChecklistDrag,
    handleChecklistReorderKeydown,
    indentChecklistItem,
  } from "@/lib/app/page/checklistReorder.svelte";
  import { membersState } from "@/lib/app/workspace/members.svelte";
  import {
    collaborationFor,
    pageDocumentState,
  } from "@/lib/app/page/pageDocument.svelte";
  import {
    loadReferenceTarget,
    referencesState,
    resolveReferencePropertyValue,
    resolveReferenceValue,
    updateRichTextReferences,
  } from "@/lib/app/page/references.svelte";
  import {
    openDocumentReference,
    openUserProfile,
  } from "@/lib/app/core/routing.svelte";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import { keepWheelInContent } from "./embedScroll";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();

  const id = $derived(ctx.objectId as string);
  const readOnly = $derived(!ctx.canWrite);
  const items = $derived(blockChecklistItems(id));
  const draft = $derived(
    checklistEntriesState.checklistDraft?.sectionId === id
      ? checklistEntriesState.checklistDraft
      : null,
  );
  const name = $derived(ctx.text.trim() || "Checklist");
  const canAdd = $derived(
    !readOnly && checklistItemsState.checklistSupported && draft === null,
  );

  let embedEl = $state<HTMLElement | null>(null);

  function addEntry(event: MouseEvent): void {
    event.stopPropagation();
    embedEl?.focus({ preventScroll: true });
    beginChecklistDraft(items.at(-1)?.targetId ?? null, id);
    const draftKey = checklistEntriesState.checklistDraft?.key;
    if (draftKey) {
      void tick().then(() => {
        focusChecklistDraftLabel(id, draftKey);
      });
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<section
  bind:this={embedEl}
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
    dragKey={checklistReorderState.checklistDragKey}
    drop={checklistReorderState.checklistDrop}
    dropActive={!readOnly && checklistReorderState.checklistDragSection === id}
    reorderable={!readOnly}
    canWriteSource={() => !readOnly && accessState.pageCanWrite}
    itemCanWrite={(item) => !readOnly && checklistItemCanWrite(item)}
    onPasteEntries={(item, entries) => pasteChecklistEntries(item, entries, id)}
    onIndent={(item, direction) =>
      void indentChecklistItem(item, direction, id)}
    {collaborationFor}
    remoteSelections={pageDocumentState.remoteSelections}
    linkOptions={referencesState.linkOptions}
    currentUser={authState.currentUserSummary}
    users={membersState.userDirectory}
    groups={membersState.groups}
    referenceValues={referencesState.referenceValues}
    {resolveReferenceValue}
    {resolveReferencePropertyValue}
    {openDocumentReference}
    openUser={openUserProfile}
    {loadReferenceTarget}
    onError={showError}
    onToggle={(item) => void toggleChecklist(item, id)}
    onRemove={(item) => void removeChecklistItem(item, id)}
    onCutSelection={(removed) => cutChecklistSelection(removed, id)}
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
    onFocusAdjacent={(item, direction, axis) =>
      focusAdjacentChecklistEntry(item, direction, id, axis)}
    onDragStart={(event, key) => beginChecklistDrag(event, key, id)}
    onDragEnd={endChecklistDrag}
    onSlotDragOver={(event, slotIndex) =>
      dragOverChecklistSlot(event, id, slotIndex)}
    onSlotDrop={(event, slotIndex) => dropChecklistSlot(event, id, slotIndex)}
    onReorderKeydown={(event, key) =>
      handleChecklistReorderKeydown(event, key, id)}
  />
  {#if canAdd}
    <button
      type="button"
      class="canvas-checklist-add"
      data-canvas-checklist-add={id}
      onpointerdown={(event) => event.stopPropagation()}
      onclick={addEntry}
    >
      <span aria-hidden="true">+</span> Add entry
    </button>
  {/if}
</section>

<style>
  .canvas-checklist-embed {
    display: block;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;

    padding: 6px 8px;
    overflow: auto;
    overscroll-behavior: contain;
    background: var(--page);
  }

  .canvas-checklist-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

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

  @media (hover: hover) {
    .canvas-checklist-add:hover {
      background: var(--hover);
      color: var(--text);

    }
  }

  .canvas-checklist-add:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
</style>
