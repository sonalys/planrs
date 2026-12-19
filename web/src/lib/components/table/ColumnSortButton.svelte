<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import { supportsInvokerCommands } from "@/lib/table/tableSort.svelte";

  interface Props {
    columnId: string;
    name: string;
    tableElementId: string;
    onToggle: (columnId: string) => void;
  }

  let { columnId, name, tableElementId, onToggle }: Props = $props();

  const sortButtonAttrs: Record<string, string> = {
    "aria-description": "Sortable",
  };
</script>

<button
  type="button"
  class="table-column-sort"
  commandfor={tableElementId}
  command="--sort"
  data-column-sort={columnId}
  data-touch-drag-ignore
  draggable="false"
  aria-label={`Sort by ${name.trim() || "column"}`}
  {...sortButtonAttrs}
  onpointerdown={(event) => event.stopPropagation()}
  ondragstart={(event) => {
    event.preventDefault();
    event.stopPropagation();
  }}
  onclick={(event) => {
    event.stopPropagation();
    if (!supportsInvokerCommands()) {
      onToggle(columnId);
    }
  }}
>
  <span class="sort-icon sort-icon-idle" aria-hidden="true">
    <Icon name="arrow-up-down" size={13} />
  </span>
  <span class="sort-icon sort-icon-asc" aria-hidden="true">
    <Icon name="arrow-up" size={13} />
  </span>
  <span class="sort-icon sort-icon-desc" aria-hidden="true">
    <Icon name="arrow-down" size={13} />
  </span>
</button>
