<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte'
  import { isRichTextEmpty, richTextToPlainText } from './richText'
  import { REDACTED_REASON, REDACTED_REFERENCE } from './references'
  import type {
    ChecklistDraft,
    ChecklistEntryEditor,
    ChecklistItemState,
  } from './checklist'
  import type RichTextEditor from './RichTextEditor.svelte'
  import type { AwarenessSelection } from './awareness'
  import { remoteSelectionRects } from './textSelection'
  import Icon from './Icon.svelte'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

  interface Props {
    items: ChecklistItemState[]
    draft: ChecklistDraft | null
    supported: boolean
    labelName: string
    editor: ChecklistEntryEditor | null
    dragKey: string | null
    drop: { key: string; after: boolean } | null
    canWriteSource: () => boolean
    itemCanWrite: (item: ChecklistItemState) => boolean
    collaborationFor: (key: string) => RichTextEditorProps['collaboration']
    remoteSelections: Record<string, AwarenessSelection[]>
    linkOptions: RichTextEditorProps['referenceOptions']
    currentUser: RichTextEditorProps['currentUser']
    users: RichTextEditorProps['users']
    referenceValues: RichTextEditorProps['referenceValues']
    resolveReferenceValue: NonNullable<
      RichTextEditorProps['referenceValueResolver']
    >
    resolveReferencePropertyValue: NonNullable<
      RichTextEditorProps['referencePropertyValueResolver']
    >
    openDocumentReference: NonNullable<RichTextEditorProps['onOpenReference']>
    openUser: NonNullable<RichTextEditorProps['onOpenUser']>
    loadReferenceTarget: NonNullable<
      RichTextEditorProps['loadReferenceTarget']
    >
    onToggle: (item: ChecklistItemState) => void
    onSaveLabel: (item: ChecklistItemState, html: string) => void
    onEdit: (item: ChecklistItemState) => void
    onRemove: (item: ChecklistItemState) => void
    onAdd: () => void
    onOpenNewEntry: () => void
    onEnterItem: (item: ChecklistItemState) => void
    onDraftEnter: (html: string) => void
    onDraftLabel: (html: string) => void
    onDraftBlur: (html: string) => void
    onReferencesChange: (
      item: ChecklistItemState,
      references: Parameters<
        NonNullable<RichTextEditorProps['onreferenceschange']>
      >[0],
    ) => void
    onFocusAdjacent: (item: ChecklistItemState, direction: -1 | 1) => void
    onDragStart: (event: DragEvent, key: string) => void
    onDragEnd: () => void
    onDragOver: (event: DragEvent, key: string) => void
    onDrop: (event: DragEvent, key: string) => void
    onHandleKeydown: (event: KeyboardEvent, key: string) => void
    editorPanel: Snippet
  }

  let {
    items,
    draft,
    supported,
    labelName,
    editor,
    dragKey,
    drop,
    canWriteSource,
    itemCanWrite,
    collaborationFor,
    remoteSelections,
    linkOptions,
    currentUser,
    users,
    referenceValues,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    openUser,
    loadReferenceTarget,
    onToggle,
    onSaveLabel,
    onEdit,
    onRemove,
    onAdd,
    onOpenNewEntry,
    onEnterItem,
    onDraftEnter,
    onDraftLabel,
    onDraftBlur,
    onReferencesChange,
    onFocusAdjacent,
    onDragStart,
    onDragEnd,
    onDragOver,
    onDrop,
    onHandleKeydown,
    editorPanel,
  }: Props = $props()

  let draftAnchored = $derived(
    draft?.afterTargetId
      ? items.some((entry) => entry.targetId === draft?.afterTargetId)
      : false,
  )
</script>

{#if supported}
  <div class="checklist" role="list">
    {#snippet draftRow()}
      {#if draft && canWriteSource()}
        <div
          class="check-row checklist-draft"
          role="listitem"
          data-checklist-key={draft.key}
          data-focus-key="checklist:draft"
        >
          <input type="checkbox" disabled aria-label={labelName} />
          <div class="check-label-editor">
            {#await import('./RichTextEditor.svelte')}
              <div class="rich-text-loading" aria-hidden="true"></div>
            {:then { default: RichTextEditor }}
              <RichTextEditor
                value={draft.label}
                collaboration={null}
                compact
                inlineOnly
                singleLine
                placeholder={labelName}
                ariaLabel={labelName}
                referenceOptions={linkOptions}
                users={users}
                currentUser={currentUser}
                referenceValueResolver={resolveReferenceValue}
                referencePropertyValueResolver={resolveReferencePropertyValue}
                onOpenReference={openDocumentReference}
                onOpenUser={openUser}
                loadReferenceTarget={loadReferenceTarget}
                referenceValues={referenceValues}
                onchange={onDraftLabel}
                onEnter={onDraftEnter}
                onblur={onDraftBlur}
              />
            {/await}
          </div>
        </div>
      {/if}
    {/snippet}
    {#each items as item (item.key)}
      {@const itemLabel = richTextToPlainText(item.label)}
      {@const selectionKey = item.labelIsProperty
        ? `checklist:${item.targetId}`
        : null}
      {@const rowSelections =
        selectionKey && item.label !== REDACTED_REFERENCE
          ? (remoteSelections[selectionKey] ?? [])
          : []}
      <div
        class="check-row"
        role="listitem"
        data-checklist-key={item.key}
        class:done={item.done}
        class:redacted={item.label === REDACTED_REFERENCE}
        class:dragging={dragKey === item.key}
        class:drop-before={drop?.key === item.key && !drop.after}
        class:drop-after={drop?.key === item.key && drop.after}
        title={item.label === REDACTED_REFERENCE ? REDACTED_REASON : item.error}
        ondragover={(event) => onDragOver(event, item.key)}
        ondrop={(event) => onDrop(event, item.key)}
      >
        {#if itemCanWrite(item) && canWriteSource()}
          <button
            type="button"
            class="check-drag"
            draggable="true"
            data-checklist-handle={item.targetId}
            title="Drag to reorder (Alt+↑/↓)"
            aria-label="Reorder checklist item"
            ondragstart={(event) => onDragStart(event, item.key)}
            ondragend={onDragEnd}
            onkeydown={(event) => onHandleKeydown(event, item.key)}
          >
            <Icon name="grip" />
          </button>
        {/if}
        <input
          type="checkbox"
          checked={item.done}
          disabled={!itemCanWrite(item)}
          aria-label={`Mark ${itemLabel || labelName} complete`}
          onchange={() => onToggle(item)}
        />
        <div
          class="check-label-editor"
          data-focus-key={`checklist:${item.targetId}`}
          data-selection-key={selectionKey ?? undefined}
          data-selection-private={selectionKey ? 'true' : undefined}
          use:remoteSelectionRects={rowSelections}
        >
          {#if item.label === REDACTED_REFERENCE}
            <div class="redacted-checklist-label" title={REDACTED_REASON}>
              {REDACTED_REFERENCE}
            </div>
          {:else if item.loaded}
            {#await import('./RichTextEditor.svelte')}
              <div class="rich-text-loading" aria-hidden="true"></div>
            {:then { default: RichTextEditor }}
              <RichTextEditor
                value={item.label}
                collaboration={item.labelIsProperty
                  ? null
                  : collaborationFor(`checklist:${item.targetId}`)}
                readOnly={!itemCanWrite(item)}
                compact
                inlineOnly
                singleLine
                placeholder={labelName}
                ariaLabel={labelName}
                referenceOptions={linkOptions}
                users={users}
                currentUser={currentUser}
                referenceValueResolver={resolveReferenceValue}
                referencePropertyValueResolver={resolveReferencePropertyValue}
                onOpenReference={openDocumentReference}
                onOpenUser={openUser}
                loadReferenceTarget={loadReferenceTarget}
                referenceValues={referenceValues}
                onreferenceschange={(ids) =>
                  onReferencesChange(item, ids)}
                onNavigateSection={(direction) =>
                  onFocusAdjacent(
                    item,
                    direction === 'previous' ? -1 : 1,
                  )}
                onchange={() => {}}
                onEnter={() => onEnterItem(item)}
                onblur={(html) =>
                  onSaveLabel(item, isRichTextEmpty(html) ? '' : html)}
              />
            {/await}
          {:else}
            <div class="rich-text-loading" aria-hidden="true"></div>
          {/if}
        </div>
        {#if itemCanWrite(item) && canWriteSource()}
          <button
            type="button"
            class="row-action check-entry-props"
            class:active={editor?.mode === 'edit' && editor.key === item.key}
            title="Edit entry"
            aria-label="Edit entry"
            onclick={() => onEdit(item)}
          >
            <Icon name="pencil" />
          </button>
          <button
            class="row-action"
            title="Remove item"
            aria-label="Remove checklist item"
            onclick={() => onRemove(item)}
          >
            <Icon name="trash" />
          </button>
        {/if}
      </div>
      {#if editor?.mode === 'edit' && editor.key === item.key}
        {@render editorPanel()}
      {/if}
      {#if draft && draft.afterTargetId === item.targetId}
        {@render draftRow()}
      {/if}
    {/each}
    {#if draft && !draftAnchored}
      {@render draftRow()}
    {/if}
  </div>
  {#if canWriteSource()}
    <div class="add-row-actions">
      <button type="button" class="add-row" onclick={onAdd}>
        <span class="add-row-label">+ Add</span>
      </button>
      <button
        type="button"
        class="add-row-page"
        title="Add from an existing page"
        aria-label="Add from an existing page"
        onclick={onOpenNewEntry}
      >
        #
      </button>
    </div>
    {#if editor?.mode === 'new'}
      {@render editorPanel()}
    {/if}
  {/if}
{:else}
  <p class="muted small">
    This page uses an older checklist format. Create a new page to use
    document-backed checklist items.
  </p>
{/if}
