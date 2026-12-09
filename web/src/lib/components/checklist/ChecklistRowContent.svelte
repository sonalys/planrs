<script lang="ts">
  import { loadedRichTextEditor } from '@/lib/components/editor/lazyRichTextEditor.svelte'
  import type { ComponentProps } from 'svelte'
  import {
    entryLabels,
    labelDocElement,
  } from '@/lib/collab/entryLabels.svelte'
  import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
  import { remoteSelectionRects } from '@/lib/collab/textSelection'
  import type { ChecklistItemState } from '@/lib/models/page/checklist'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
  import type { ArrowAxis } from '@/lib/navigation/pageSectionFocus'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type RichTextEditorComponent from '@/lib/components/editor/RichTextEditor.svelte'
  import BlockPlaceholder, { reportBlockError } from '@/lib/components/page/BlockPlaceholder.svelte'
  import type { ChecklistRowState } from './checklistRowState.svelte'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditorComponent>

  interface Props {
    row: ChecklistRowState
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
    onFocusAdjacent: (
      item: ChecklistItemState,
      direction: -1 | 1,
      axis?: ArrowAxis,
    ) => void
    onRegisterSelectionHandle: (
      key: string,
      handle: RichTextSelectionHandle | null,
    ) => void
  }

  let {
    row,
    onRemove,
    onEnterItem,
    onBackspaceEmptyItem,
    onReferencesChange,
    onPasteEntries,
    onFocusAdjacent,
    onRegisterSelectionHandle,
  }: Props = $props()

  const RichTextEditor = $derived(loadedRichTextEditor())

  const item = $derived(row.item)
  const selectionKey = $derived(`checklist:${row.item.targetId}`)
  // FR-CHECK-093: an entry is read with its page, never redacted alone.
  const rowSelections = $derived(row.remoteSelections[selectionKey] ?? [])
  const editable = $derived(row.canWriteSource && row.itemCanWrite)

  const collaboration = $derived(
    row.config.collaborationFor(`checklist:${item.targetId}`),
  )
  // FR-CHECK-079, FR-CHECK-086: the `doc` of the first label naming the
  // entry in the page's labels root, which the editor binds. Null when the
  // entry has no label there, or the checklist is another page's (a view),
  // whose labels this page's document does not hold.
  const labelDoc = $derived.by(() => {
    if (!collaboration) return null
    const label = entryLabels(collaboration.doc).label(item.targetId)
    return label ? labelDocElement(label) : null
  })
  // DR-0068 5d-2: a row whose label is not bound shows the label's plain
  // text, as the core reads it, read-only, since nothing would write what is
  // typed there: a view of another page's checklist, a page whose document
  // is not open, or an entry another client left with no label. Its
  // formatting is not shown.
  const plainDoc = $derived({
    type: 'doc',
    content: [
      {
        type: PARAGRAPH_NODE,
        ...(item.label ? { content: [{ type: 'text', text: item.label }] } : {}),
      },
    ],
  })
  // DR-0068 5d-2 (the 5d-1 review): a label's binding blocks only the label
  // when it holds what the editor cannot represent, never the page.
  const labelCollaboration = $derived(
    labelDoc && collaboration
      ? { ...collaboration, fragment: labelDoc, onSchemaBlocked: undefined }
      : null,
  )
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
  {#if RichTextEditor}
    <!-- FR-SYNC-037: a rollback replaces the page's Y.Doc; a label stored in
         the page rebinds to the new one instead of writing to the old.
         DR-0068 5d-1, FR-CHECK-082: the editor is keyed by the label it
         binds, so a removal unmounts it before it can write into the
         removed label, an undo mounts one on the label put back, and a first
         label of the same entry arriving rebinds it (FR-CHECK-086). -->
    {#key labelDoc ?? collaboration?.doc ?? null}
    <RichTextEditor
      value={item.label}
      doc={labelCollaboration ? null : plainDoc}
      collaboration={labelCollaboration}
      readOnly={!editable || !labelCollaboration}
      nativeSelection
      compact
      inlineOnly
      singleLine
      characterNavigation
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
      onError={row.config.onError}
      referenceValues={row.referenceValues}
      onreferenceschange={(ids) => onReferencesChange(row.item, ids)}
      onpastechecklist={(entries) => onPasteEntries(row.item, entries)}
      onselectionhandle={(handle) =>
        onRegisterSelectionHandle(row.item.key, handle)}
      onNavigateSection={(direction, _sectionId, axis) =>
        axis
          ? onFocusAdjacent(
              row.item,
              direction === 'previous' ? -1 : 1,
              axis,
            )
          : onFocusAdjacent(row.item, direction === 'previous' ? -1 : 1)}
      onchange={() => {}}
      onEnter={() => onEnterItem(row.item)}
      onBackspaceEmpty={() => {
        if (!onBackspaceEmptyItem) return false
        onBackspaceEmptyItem(row.item)
        return true
      }}
    />
    {/key}
  {:else}
    <div class="rich-text-loading skeleton" aria-hidden="true"></div>
  {/if}
</div>
{#if editable}
  <div class="check-row-actions">
    <!-- FR-CHECK-091: an entry holds its own values and points at no page,
         so it has nothing to edit but its label, in place. -->
    <button
      class="row-action"
      data-touch-drag-ignore
      data-row-action="remove"
      title="Remove item"
      aria-label="Remove checklist item"
      onclick={() => onRemove(row.item)}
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
