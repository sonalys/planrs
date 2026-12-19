<script lang="ts">
  import TableColumnEditorPanel from '@/lib/components/table/TableColumnEditorPanel.svelte'
  import TableColumnMenu from '@/lib/components/table/TableColumnMenu.svelte'
  import TableRowMenu from '@/lib/components/table/TableRowMenu.svelte'
  import { blockTableConfig } from '@/lib/app/page/blockTables.svelte'
  import { tableRowLabel } from '@/lib/app/page/tableCells.svelte'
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
  import {
    closeTableRowMenu,
    runTableRowMenuAction,
    tableRowsState,
  } from '@/lib/app/page/tableRows.svelte'
  import { isSectionTableSorted } from '@/lib/app/page/tableSort.svelte'
  import { isTextualColumnType } from '@/lib/models/page/properties'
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
  {@const menuColumn =
    menuIndex !== -1 ? tableDataState.tableConfig.columns[menuIndex] : null}
  {#if menuColumn}
    <TableColumnMenu
      anchor={tableColumnsState.tableColumnMenu?.anchor ?? ''}
      name={menuColumn.name}
      enter={tableColumnsState.tableColumnMenu?.enter ?? false}
      canMoveLeft={menuIndex > 0}
      canMoveRight={menuIndex < tableDataState.tableConfig.columns.length - 1}
      canWrap={isTextualColumnType(menuColumn.type)}
      wrapText={menuColumn.wrap !== false}
      hasWidth={tableColumnsState.tableColumnMenu?.hasWidth ?? false}
      anyWidth={tableColumnsState.tableColumnMenu?.anyWidth ?? false}
      onclose={closeTableColumnMenu}
      onaction={runTableColumnMenuAction}
    />
  {/if}
{/if}
{#if tableRowsState.tableRowMenu}
  {@const rowMenu = tableRowsState.tableRowMenu}
  {@const rowConfig = blockTableConfig(rowMenu.sectionId)}
  {@const rowSorted = isSectionTableSorted(rowMenu.sectionId, rowConfig)}
  {@const rowIndex = rowConfig.rows.findIndex(
    (entry) => entry.id === rowMenu.rowRef,
  )}
  {#if rowIndex !== -1}
    <TableRowMenu
      anchor={rowMenu.anchor}
      point={rowMenu.point}
      label={tableRowLabel(rowMenu.rowRef, rowConfig)}
      enter={rowMenu.enter}
      canMoveUp={!rowSorted && rowIndex > 0}
      canMoveDown={!rowSorted && rowIndex < rowConfig.rows.length - 1}
      onclose={closeTableRowMenu}
      onaction={runTableRowMenuAction}
    />
  {/if}
{/if}
