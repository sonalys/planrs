<script lang="ts">
  import { loadedRichTextEditor } from "@/lib/components/editor/lazyRichTextEditor.svelte";
  import type { ComponentProps } from "svelte";
  import {
    entryLabels,
    labelDocElement,
  } from "@/lib/collab/entryLabels.svelte";
  import { PARAGRAPH_NODE } from "@/lib/editor/storedNames";
  import { remoteSelectionRects } from "@/lib/collab/textSelection";
  import type { ChecklistItemState } from "@/lib/models/page/checklist";
  import type { ChecklistClipboardEntry } from "@/lib/editor/checklistClipboard";
  import type { RichTextSelectionHandle } from "@/lib/editor/richTextSelection";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type RichTextEditorComponent from "@/lib/components/editor/RichTextEditor.svelte";
  import BlockPlaceholder, {
    reportBlockError,
  } from "@/lib/components/page/BlockPlaceholder.svelte";
  import type { ChecklistRowState } from "./checklistRowState.svelte";

  type RichTextEditorProps = ComponentProps<typeof RichTextEditorComponent>;

  interface Props {
    row: ChecklistRowState;
    onRemove: (item: ChecklistItemState) => void;
    onEnterItem: (item: ChecklistItemState) => "keep" | undefined;
    onBackspaceEmptyItem?: (item: ChecklistItemState) => void;
    onReferencesChange: (
      item: ChecklistItemState,
      references: Parameters<
        NonNullable<RichTextEditorProps["onreferenceschange"]>
      >[0],
    ) => void;
    onPasteEntries: (
      item: ChecklistItemState,
      entries: ChecklistClipboardEntry[],
    ) => void;
    onFocusAdjacent: (
      item: ChecklistItemState,
      direction: -1 | 1,
      axis?: ArrowAxis,
    ) => void;
    onRegisterSelectionHandle: (
      key: string,
      handle: RichTextSelectionHandle | null,
    ) => void;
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
  }: Props = $props();

  const RichTextEditor = $derived(loadedRichTextEditor());

  const item = $derived(row.item);
  const selectionKey = $derived(`checklist:${row.item.targetId}`);
  const rowSelections = $derived(row.remoteSelections[selectionKey] ?? []);
  const editable = $derived(row.canWriteSource && row.itemCanWrite);

  const collaboration = $derived(
    row.config.collaborationFor(`checklist:${item.targetId}`),
  );
  const labelDoc = $derived.by(() => {
    if (!collaboration) return null;
    const label = entryLabels(collaboration.doc).label(item.targetId);
    return label ? labelDocElement(label) : null;
  });
  const plainDoc = $derived({
    type: "doc",
    content: [
      {
        type: PARAGRAPH_NODE,
        ...(item.label
          ? { content: [{ type: "text", text: item.label }] }
          : {}),
      },
    ],
  });
  const labelCollaboration = $derived(
    labelDoc && collaboration
      ? { ...collaboration, fragment: labelDoc, onSchemaBlocked: undefined }
      : null,
  );
</script>

<svelte:boundary
  onerror={(error) => reportBlockError(row.item.targetId, "entry", error)}
>
  <div
    class="check-label-editor"
    data-focus-key={`checklist:${item.targetId}`}
    data-selection-key={selectionKey}
    data-selection-private="true"
    use:remoteSelectionRects={rowSelections}
    ondragstartcapture={(event) => {
      event.preventDefault();
      event.stopPropagation();
    }}
  >
    {#if RichTextEditor}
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
          groups={row.config.groups}
          currentUser={row.config.currentUser}
          referenceValueResolver={row.config.resolveReferenceValue}
          referencePropertyValueResolver={row.config
            .resolveReferencePropertyValue}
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
                  direction === "previous" ? -1 : 1,
                  axis,
                )
              : onFocusAdjacent(row.item, direction === "previous" ? -1 : 1)}
          onchange={() => {}}
          onEnter={() => onEnterItem(row.item)}
          onBackspaceEmpty={() => {
            if (!onBackspaceEmptyItem) return false;
            onBackspaceEmptyItem(row.item);
            return true;
          }}
        />
      {/key}
    {:else}
      <div class="rich-text-loading skeleton" aria-hidden="true"></div>
    {/if}
  </div>
  {#if editable}
    <div class="check-row-actions">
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
