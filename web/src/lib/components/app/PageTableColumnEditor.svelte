<script lang="ts">
  import TableColumnEditorPanel from '@/lib/components/table/TableColumnEditorPanel.svelte'
  import TableColumnMenu from '@/lib/components/table/TableColumnMenu.svelte'
  import {
    closeTableColumnMenu,
    dismissTableColumnEditor,
    removeTableColumn,
    runTableColumnMenuAction,
    saveTableColumn,
    tableColumnEditorUnpublished,
    tableColumnTypeChangeChoicesFor,
    tableColumnsState,
  } from '@/lib/app/page/tableColumns.svelte'
  import { tableDataState } from '@/lib/app/page/tableData.svelte'
</script>

{#if tableColumnsState.tableColumnEditor}
  <TableColumnEditorPanel
    editor={tableColumnsState.tableColumnEditor}
    unpublished={tableColumnEditorUnpublished(tableColumnsState.tableColumnEditor)}
    choices={tableColumnTypeChangeChoicesFor(tableColumnsState.tableColumnEditor)}
    onclose={dismissTableColumnEditor}
    onchange={(draft) => {
      if (!tableColumnsState.tableColumnEditor) return
      Object.assign(tableColumnsState.tableColumnEditor, draft, { error: '' })
    }}
    onSave={() => void saveTableColumn()}
    onRemove={() => removeTableColumn()}
  />
{/if}
{#if tableColumnsState.tableColumnMenu}
  {@const menuIndex = tableDataState.tableConfig.columns.findIndex(
    (entry) => entry.id === tableColumnsState.tableColumnMenu?.columnId,
  )}
  {#if menuIndex !== -1}
    <!-- The values fall back instead of failing: a prop can still be read
         while the menu is being taken down, after its state is cleared. -->
    <TableColumnMenu
      anchor={tableColumnsState.tableColumnMenu?.anchor ?? ''}
      name={tableDataState.tableConfig.columns[menuIndex]?.name ?? ''}
      enter={tableColumnsState.tableColumnMenu?.enter ?? false}
      canMoveLeft={menuIndex > 0}
      canMoveRight={menuIndex < tableDataState.tableConfig.columns.length - 1}
      hasWidth={tableColumnsState.tableColumnMenu?.hasWidth ?? false}
      anyWidth={tableColumnsState.tableColumnMenu?.anyWidth ?? false}
      onclose={closeTableColumnMenu}
      onaction={runTableColumnMenuAction}
    />
  {/if}
{/if}
