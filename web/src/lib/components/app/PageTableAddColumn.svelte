<script lang="ts">
  import { accessState } from '@/lib/app/core/access.svelte'
  import { openNewTableColumn } from '@/lib/app/page/tableColumns.svelte'

  let { sectionId }: { sectionId: string } = $props()
</script>

{#if accessState.pageCanWrite}
  <button
    type="button"
    class="table-ghost-add"
    data-table-add-column={sectionId}
    title="Add column"
    aria-label="Add column"
    onclick={() =>
      openNewTableColumn(
        null,
        `[data-table-add-column="${sectionId}"]`,
      )}
  >
    +
  </button>
{/if}
