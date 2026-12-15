<script lang="ts">
  import type { ComponentProps } from "svelte";
  import type { ChecklistItemState } from "@/lib/models/page/checklist";
  import type { ChecklistClipboardEntry } from "@/lib/editor/checklistClipboard";
  import type { RichTextSelectionHandle } from "@/lib/editor/richTextSelection";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type RichTextEditorComponent from "@/lib/components/editor/RichTextEditor.svelte";
  import BlockPlaceholder, {
    reportBlockError,
  } from "@/lib/components/page/BlockPlaceholder.svelte";
  import ChecklistRowLabel from "./ChecklistRowLabel.svelte";
  import type { ChecklistRowState } from "./checklistRowState.svelte";

  type RichTextEditorProps = ComponentProps<typeof RichTextEditorComponent>;

  interface Props {
    row: ChecklistRowState;
    onActivate: (key: string) => void;
    onDeactivate: (key: string) => void;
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
    onActivate,
    onDeactivate,
    onRemove,
    onEnterItem,
    onBackspaceEmptyItem,
    onReferencesChange,
    onPasteEntries,
    onFocusAdjacent,
    onRegisterSelectionHandle,
  }: Props = $props();

  const item = $derived(row.item);
  const editable = $derived(row.canWriteSource && row.itemCanWrite);
</script>

<svelte:boundary
  onerror={(error) => reportBlockError(row.item.targetId, "entry", error)}
>
  <ChecklistRowLabel
    {row}
    {onActivate}
    {onDeactivate}
    {onEnterItem}
    {onBackspaceEmptyItem}
    {onReferencesChange}
    {onPasteEntries}
    {onFocusAdjacent}
    {onRegisterSelectionHandle}
  />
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
