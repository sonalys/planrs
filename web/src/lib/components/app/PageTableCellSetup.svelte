<script lang="ts">
  import TableCellSetupPanel from '@/lib/components/table/TableCellSetupPanel.svelte'
  import { tableCellKey, tableColumnIsReference } from '@/lib/table/tableCells'
  import {
    cellSetupState,
    chooseTableCellDoc,
    chooseTableCellProperty,
    clearTableCellProperty,
    closeTableCellNewProperty,
    closeTableCellSetup,
    createTableCellProperty,
    linkTableCellProperty,
    openTableCellNewProperty,
    tableCellSetupUnpublished,
  } from '@/lib/app/cellSetup.svelte'
  import { tableDataState } from '@/lib/app/tableData.svelte'
  import { createTableRowPage } from '@/lib/app/tableRows.svelte'
</script>

{#if cellSetupState.tableCellSetup}
  <TableCellSetupPanel
    editor={cellSetupState.tableCellSetup}
    pageOptions={cellSetupState.tableCellDocOptions}
    fieldOptions={cellSetupState.tableCellAttributeOptions}
    linked={Boolean(
      tableDataState.tableConfig.cells[
        tableCellKey(cellSetupState.tableCellSetup.rowRef, cellSetupState.tableCellSetup.columnId)
      ],
    )}
    propertyRequired={tableDataState.tableConfig.columns.some(
      (column) =>
        column.id === cellSetupState.tableCellSetup?.columnId &&
        !tableColumnIsReference(column),
    )}
    unpublished={tableCellSetupUnpublished(cellSetupState.tableCellSetup)}
    onclose={closeTableCellSetup}
    onChooseDoc={chooseTableCellDoc}
    onChooseProperty={chooseTableCellProperty}
    onCreateRowPage={() => void createTableRowPage()}
    onOpenNewProperty={openTableCellNewProperty}
    onClearProperty={() => void clearTableCellProperty()}
    onCreateProperty={() => void createTableCellProperty()}
    onCloseNewProperty={closeTableCellNewProperty}
    onLink={() => void linkTableCellProperty()}
  />
{/if}
