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
    onBackspaceItemStart?: (item: ChecklistItemState) => boolean;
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
    onBackspaceItemStart,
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
    {onBackspaceItemStart}
    {onBackspaceEmptyItem}
    {onReferencesChange}
    {onPasteEntries}
    {onFocusAdjacent}
    {onRegisterSelectionHandle}
  />
  {#if editable && row.reorderable}
    <div class="check-row-actions">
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
