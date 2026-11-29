<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte'
  import { remoteSelectionRects } from '@/lib/collab/textSelection'
  import { isRichTextEmpty } from '@/lib/editor/richText'
  import type { ChecklistItemState } from '@/lib/models/checklist'
  import { REDACTED_REASON, REDACTED_REFERENCE } from '@/lib/models/references'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
  import type { ChecklistRowState } from './checklistRowState.svelte'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

  interface Props {
    row: ChecklistRowState
    collaborationFor: (key: string) => RichTextEditorProps['collaboration']
    linkOptions: RichTextEditorProps['referenceOptions']
    currentUser: RichTextEditorProps['currentUser']
    users: RichTextEditorProps['users']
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
    onSaveLabel: (item: ChecklistItemState, html: string) => void
    onEdit: (item: ChecklistItemState) => void
    onRemove: (item: ChecklistItemState) => void
    onEnterItem: (item: ChecklistItemState) => void
    onReferencesChange: (
      item: ChecklistItemState,
      references: Parameters<
        NonNullable<RichTextEditorProps['onreferenceschange']>
      >[0],
    ) => void
    onPasteEntries: (
      item: ChecklistItemState,
      entries: ChecklistClipboardEntry[],
    ) => void
    onFocusAdjacent: (item: ChecklistItemState, direction: -1 | 1) => void
    onRegisterSelectionHandle: (
      key: string,
      handle: RichTextSelectionHandle | null,
    ) => void
    editorPanel: Snippet
  }

  let {
    row,
    collaborationFor,
    linkOptions,
    currentUser,
    users,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    openUser,
    loadReferenceTarget,
    onSaveLabel,
    onEdit,
    onRemove,
    onEnterItem,
    onReferencesChange,
    onPasteEntries,
    onFocusAdjacent,
    onRegisterSelectionHandle,
    editorPanel,
  }: Props = $props()

  const item = $derived(row.item)
  const selectionKey = $derived(
    row.item.labelIsProperty ? `checklist:${row.item.targetId}` : null,
  )
  const rowSelections = $derived(
    selectionKey && row.item.label !== REDACTED_REFERENCE
      ? (row.remoteSelections[selectionKey] ?? [])
      : [],
  )
  const editable = $derived(row.canWriteSource && row.itemCanWrite)
</script>

<!-- The native task item owns the checkbox and row container. This component
     provides the reference-backed label, row actions, and entry editor. -->
<div
  class="check-label-editor"
  data-focus-key={`checklist:${item.targetId}`}
  data-selection-key={selectionKey ?? undefined}
  data-selection-private={selectionKey ? 'true' : undefined}
  use:remoteSelectionRects={rowSelections}
  ondragstartcapture={(event) => {
    // Firefox starts an HTML5 text drag when the pointer moves on selected
    // label text, which moves the text and can reach the row reorder handler.
    // Selection already marks the drag start, so cancel the drag here.
    event.preventDefault()
    event.stopPropagation()
  }}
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
        readOnly={item.labelIsReference || !editable}
        nativeSelection
        compact
        inlineOnly
        singleLine
        placeholder="Checklist item"
        ariaLabel="Checklist item"
        referenceOptions={linkOptions}
        users={users}
        currentUser={currentUser}
        referenceValueResolver={resolveReferenceValue}
        referencePropertyValueResolver={resolveReferencePropertyValue}
        onOpenReference={openDocumentReference}
        onOpenUser={openUser}
        loadReferenceTarget={loadReferenceTarget}
        referenceValues={row.referenceValues}
        onreferenceschange={(ids) => onReferencesChange(item, ids)}
        onpastechecklist={(entries) => onPasteEntries(item, entries)}
        onselectionhandle={(handle) =>
          onRegisterSelectionHandle(item.key, handle)}
        onNavigateSection={(direction) =>
          onFocusAdjacent(item, direction === 'previous' ? -1 : 1)}
        onchange={() => {}}
        onEnter={() => onEnterItem(item)}
        onblur={(html) => {
          if (!item.labelIsReference) {
            onSaveLabel(item, isRichTextEmpty(html) ? '' : html)
          }
        }}
      />
    {/await}
  {:else}
    <div class="rich-text-loading skeleton" aria-hidden="true"></div>
  {/if}
</div>
{#if editable}
  <div class="check-row-actions">
    <button
      type="button"
      class="row-action check-entry-props"
      class:active={row.editor?.mode === 'edit' && row.editor.key === item.key}
      data-touch-drag-ignore
      data-row-action="edit"
      title="Edit entry"
      aria-label="Edit entry"
      onclick={() => onEdit(item)}
    >
      <Icon name="pencil" />
    </button>
    <button
      class="row-action"
      data-touch-drag-ignore
      data-row-action="remove"
      title="Remove item"
      aria-label="Remove checklist item"
      onclick={() => onRemove(item)}
    >
      <Icon name="trash" />
    </button>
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
  </div>
{/if}
{#if row.editor?.mode === 'edit' && row.editor.key === item.key}
  <div class="checklist-row-editor">{@render editorPanel()}</div>
{/if}
