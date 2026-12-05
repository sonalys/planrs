<script lang="ts">
  import { loadedRichTextEditor } from '@/lib/components/editor/lazyRichTextEditor.svelte'
  import type { ComponentProps, Snippet } from 'svelte'
  import { remoteSelectionRects } from '@/lib/collab/textSelection'
  import { isRichTextEmpty } from '@/lib/editor/richText'
  import type { ChecklistItemState } from '@/lib/models/checklist'
  import { OFFLINE_PLACEHOLDER_ATTRIBUTE } from '@/lib/editor/offlinePlaceholder'
  import {
    OFFLINE_REASON,
    OFFLINE_REFERENCE,
    REDACTED_REASON,
    REDACTED_REFERENCE,
  } from '@/lib/models/references'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type RichTextEditorComponent from '@/lib/components/editor/RichTextEditor.svelte'
  import BlockPlaceholder, { reportBlockError } from './BlockPlaceholder.svelte'
  import type { ChecklistRowState } from './checklistRowState.svelte'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditorComponent>

  interface Props {
    row: ChecklistRowState
    onSaveLabel: (item: ChecklistItemState, html: string) => void
    onEdit: (item: ChecklistItemState) => void
    onRemove: (item: ChecklistItemState) => void
    onEnterItem: (item: ChecklistItemState) => 'keep' | undefined
    onBackspaceEmptyItem?: (item: ChecklistItemState) => void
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
    onSaveLabel,
    onEdit,
    onRemove,
    onEnterItem,
    onBackspaceEmptyItem,
    onReferencesChange,
    onPasteEntries,
    onFocusAdjacent,
    onRegisterSelectionHandle,
    editorPanel,
  }: Props = $props()

  const RichTextEditor = $derived(loadedRichTextEditor())

  const item = $derived(row.item)
  const selectionKey = $derived(`checklist:${row.item.targetId}`)
  const rowSelections = $derived(
    row.item.label !== REDACTED_REFERENCE && !row.item.offline
      ? (row.remoteSelections[selectionKey] ?? [])
      : [],
  )
  const editable = $derived(row.canWriteSource && row.itemCanWrite)
</script>

<!-- The native task item owns the checkbox and row container. This component
     provides the reference-backed label, row actions, and entry editor.
     FR-CHECK-075: a row that cannot be drawn shows a placeholder with Remove;
     the other rows are drawn. -->
<svelte:boundary
  onerror={(error) => reportBlockError(row.item.targetId, 'entry', error)}
>
<div
  class="check-label-editor"
  data-focus-key={`checklist:${item.targetId}`}
  data-selection-key={selectionKey}
  data-selection-private="true"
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
  {:else if item.offline}
    <!-- FR-CHECK-063: no copy on this device while offline. Visible text,
         not a redaction; the entry fills in when the connection returns. -->
    <div
      class="offline-checklist-label"
      title={OFFLINE_REASON}
      {...{ [OFFLINE_PLACEHOLDER_ATTRIBUTE]: '' }}
    >
      {OFFLINE_REFERENCE}
    </div>
  {:else if item.loaded}
    {#if RichTextEditor}
      <!-- FR-SYNC-037: a rollback replaces the page's Y.Doc; a label stored in
           the page rebinds to the new one instead of writing to the old. -->
      {#key item.labelIsProperty
        ? null
        : (row.config.collaborationFor(`checklist:${item.targetId}`)?.doc ??
          null)}
      <RichTextEditor
        value={item.label}
        collaboration={item.labelIsProperty
          ? null
          : row.config.collaborationFor(`checklist:${item.targetId}`)}
        readOnly={item.labelIsReference || !editable}
        nativeSelection
        compact
        inlineOnly
        singleLine
        placeholder={row.config.labelName}
        ariaLabel={row.config.labelName}
        referenceOptions={row.config.linkOptions}
        users={row.config.users}
        currentUser={row.config.currentUser}
        referenceValueResolver={row.config.resolveReferenceValue}
        referencePropertyValueResolver={row.config.resolveReferencePropertyValue}
        onOpenReference={row.config.openDocumentReference}
        onOpenUser={row.config.openUser}
        loadReferenceTarget={row.config.loadReferenceTarget}
        referenceValues={row.referenceValues}
        onreferenceschange={(ids) => onReferencesChange(item, ids)}
        onpastechecklist={(entries) => onPasteEntries(item, entries)}
        onselectionhandle={(handle) =>
          onRegisterSelectionHandle(item.key, handle)}
        onNavigateSection={(direction) =>
          onFocusAdjacent(item, direction === 'previous' ? -1 : 1)}
        onchange={() => {}}
        onEnter={() => onEnterItem(item)}
        onBackspaceEmpty={() => {
          if (!onBackspaceEmptyItem) return false
          onBackspaceEmptyItem(item)
          return true
        }}
        onblur={(html) => {
          if (!item.labelIsReference) {
            onSaveLabel(item, isRichTextEmpty(html) ? '' : html)
          }
        }}
      />
      {/key}
    {:else}
      <div class="rich-text-loading skeleton" aria-hidden="true"></div>
    {/if}
  {:else}
    <div class="rich-text-loading skeleton" aria-hidden="true"></div>
  {/if}
</div>
{#if editable}
  <div class="check-row-actions">
    <!-- FR-CHECK-091: an entry block holds its own values and points at no
         page, so it has nothing to edit; a document entry of a list
         document (a canvas checklist object's) picks its page here. -->
    {#if !item.entryBlock}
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
    {/if}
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
    {#if row.reorderable}
      <button
        type="button"
        class="check-drag"
        tabindex="-1"
        draggable="true"
        data-touch-drag="immediate"
        data-mouse-drag-fallback
        data-checklist-handle={item.targetId}
        title="Drag to reorder (Alt+↑/↓)"
        aria-label="Reorder checklist item"
      >
        <Icon name="grip" />
      </button>
    {/if}
  </div>
{/if}
{#if row.editor?.mode === 'edit' && row.editor.key === item.key}
  <div class="checklist-row-editor">{@render editorPanel()}</div>
{/if}
{#snippet failed()}
  <BlockPlaceholder
    type="entry"
    reason="failed"
    onRemove={row.canWriteSource && row.itemCanWrite
      ? () => onRemove(row.item)
      : undefined}
  />
{/snippet}
</svelte:boundary>
