<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte'
  import type { AwarenessSelection } from '@/lib/collab/awareness'
  import { remoteSelectionRects } from '@/lib/collab/textSelection'
  import { isRichTextEmpty, richTextToPlainText } from '@/lib/editor/richText'
  import type {
    ChecklistDraft,
    ChecklistEntryEditor,
    ChecklistItemState,
  } from '@/lib/models/checklist'
  import { REDACTED_REASON, REDACTED_REFERENCE } from '@/lib/models/references'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

  interface Props {
    items: ChecklistItemState[]
    draft: ChecklistDraft | null
    supported: boolean
    labelName: string
    editor: ChecklistEntryEditor | null
    dragKey: string | null
    drop: { index: number } | null
    dropActive: boolean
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
    onEnterItem: (item: ChecklistItemState) => void
    onDraftEnter: (html: string) => void
    onDraftLabel: (html: string) => void
    onDraftBlur: (html: string) => void
    onDraftNavigate: (direction: -1 | 1) => void
    onReferencesChange: (
      item: ChecklistItemState,
      references: Parameters<
        NonNullable<RichTextEditorProps['onreferenceschange']>
      >[0],
    ) => void
    onFocusAdjacent: (item: ChecklistItemState, direction: -1 | 1) => void
    onDragStart: (event: DragEvent, key: string) => void
    onDragEnd: () => void
    onSlotDragOver: (event: DragEvent, index: number) => void
    onSlotDrop: (event: DragEvent, index: number) => void
    onReorderKeydown: (event: KeyboardEvent, key: string) => void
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
    dropActive,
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
    onEnterItem,
    onDraftEnter,
    onDraftLabel,
    onDraftBlur,
    onDraftNavigate,
    onReferencesChange,
    onFocusAdjacent,
    onDragStart,
    onDragEnd,
    onSlotDragOver,
    onSlotDrop,
    onReorderKeydown,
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
            {#await import('@/lib/components/editor/RichTextEditor.svelte')}
              <div class="rich-text-loading skeleton" aria-hidden="true"></div>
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
                onNavigateSection={(direction) =>
                  onDraftNavigate(direction === 'previous' ? -1 : 1)}
              />
            {/await}
          </div>
        </div>
      {/if}
    {/snippet}
    {#snippet dropSlot(index: number)}
      <div
        class="check-slot"
        class:available={dropActive}
        class:active={drop?.index === index}
        data-drop-proxy
        aria-hidden="true"
        ondragover={(event) => onSlotDragOver(event, index)}
        ondrop={(event) => onSlotDrop(event, index)}
      ></div>
    {/snippet}
    {#each items as item, index (item.key)}
      {@render dropSlot(index)}
      {@const itemLabel = richTextToPlainText(item.label)}
      {@const selectionKey = item.labelIsProperty
        ? `checklist:${item.targetId}`
        : null}
      {@const rowSelections =
        selectionKey && item.label !== REDACTED_REFERENCE
          ? (remoteSelections[selectionKey] ?? [])
          : []}
      <!-- The row is a touch-only drag source so desktop text selection stays
           native; desktop reorders with Alt+↑/↓. It is also a focus fallback
           after a keyboard reorder; the editor inside stays the primary focus
           target. -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="check-row"
        role="listitem"
        data-checklist-key={item.key}
        data-checklist-target={item.targetId}
        data-touch-drag={itemCanWrite(item) && canWriteSource()
          ? 'hold'
          : undefined}
        tabindex="-1"
        class:done={item.done}
        class:redacted={item.label === REDACTED_REFERENCE}
        class:dragging={dragKey === item.key}
        title={item.label === REDACTED_REFERENCE ? REDACTED_REASON : item.error}
        ondragstart={(event) => onDragStart(event, item.key)}
        ondragend={onDragEnd}
        onkeydown={(event) => {
          if (
            !event.altKey ||
            (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
          ) {
            return
          }
          event.preventDefault()
          event.stopPropagation()
          onReorderKeydown(event, item.key)
        }}
      >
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
            {#await import('@/lib/components/editor/RichTextEditor.svelte')}
              <div class="rich-text-loading skeleton" aria-hidden="true"></div>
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
            <div class="rich-text-loading skeleton" aria-hidden="true"></div>
          {/if}
        </div>
        {#if itemCanWrite(item) && canWriteSource()}
          <button
            type="button"
            class="row-action check-entry-props"
            class:active={editor?.mode === 'edit' && editor.key === item.key}
            data-touch-drag-ignore
            title="Edit entry"
            aria-label="Edit entry"
            onclick={() => onEdit(item)}
          >
            <Icon name="pencil" />
          </button>
          <button
            class="row-action"
            data-touch-drag-ignore
            title="Remove item"
            aria-label="Remove checklist item"
            onclick={() => onRemove(item)}
          >
            <Icon name="trash" />
          </button>
        {/if}
        {#if itemCanWrite(item) && canWriteSource()}
          <button
            type="button"
            class="check-drag"
            draggable="true"
            data-touch-drag="immediate"
            data-checklist-handle={item.targetId}
            title="Drag to reorder (Alt+↑/↓)"
            aria-label="Reorder checklist item"
          >
            <Icon name="grip" />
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
    {@render dropSlot(items.length)}
    {#if draft && !draftAnchored}
      {@render draftRow()}
    {/if}
  </div>
{:else}
  <p class="muted small">
    This page uses an older checklist format. Create a new page to use
    document-backed checklist items.
  </p>
{/if}
