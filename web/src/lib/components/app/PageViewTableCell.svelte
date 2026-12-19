<script lang="ts">
  import type { CellContext } from '@tanstack/svelte-table'
  import PropertyValueDisplay from '@/lib/components/properties/PropertyValueDisplay.svelte'
  import ViewTableCell from '@/lib/components/table/ViewTableCell.svelte'
  import { isTextualColumnType } from '@/lib/models/page/properties'
  import type {
    TableColumnConfig,
    TableRowConfig,
    TableSectionConfig,
  } from '@/lib/models/types'
  import {
    tableCellDisplayEmpty,
    tableCellKey,
  } from '@/lib/table/tableCells'
  import { referenceDisplayAccess } from '@/lib/app/core/access.svelte'
  import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import { referencesState } from '@/lib/app/page/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
  } from '@/lib/app/core/routing.svelte'
  import {
    tableCellRedactedValue,
    tableFeatureSet,
  } from '@/lib/app/page/tableCells.svelte'
  import { moveViewTableCellFocus } from '@/lib/app/page/tableRows.svelte'

  let {
    config,
    column: columnProp,
    context,
  }: {
    config: TableSectionConfig
    column?: TableColumnConfig
    context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
  } = $props()

  const row = $derived(context.row.original)
  const column = $derived(
    columnProp ?? config.columns.find((entry) => entry.id === context.column.id),
  )
  const cellValue = $derived(column ? row.cells[column.id] : undefined)
</script>

{#if column}
  {@const cellRedacted = tableCellRedactedValue(cellValue)}
  {@const cellSelectionKey = tableCellKey(row.id, column.id)}
  {@const cellFocusUsers = pageDocumentState.remoteCellFocus[cellSelectionKey] ?? []}
  {@const cellFocusLabel =
    cellFocusUsers.length > 0
      ? cellFocusUsers.map((user) => user.name).join(', ')
      : null}
  <ViewTableCell
    rowRef={row.id}
    columnId={column.id}
    noWrap={isTextualColumnType(column.type) && column.wrap === false}
    remoteFocused={cellFocusUsers.length > 0}
    remoteFocusColor={cellFocusUsers[0]?.color}
    remoteFocusLabel={cellFocusLabel}
    onNavigate={(direction, cell) =>
      moveViewTableCellFocus(config, row.id, column, direction, cell)}
  >
    {#if tableCellDisplayEmpty(cellValue) && !cellRedacted}
      <span class="muted">—</span>
    {:else}
      <PropertyValueDisplay
        value={cellValue}
        documents={pagePropertiesState.propertyDocumentOptions}
        users={pagePropertiesState.propertyUserOptions}
        referenceValues={referencesState.referenceValues}
        referenceAccess={referenceDisplayAccess}
        booleanLabel={column.name}
        onOpenDocument={(id, section, property) =>
          void openDocumentReference(id, section, property)}
        onOpenUser={openUserProfile}
      />
    {/if}
  </ViewTableCell>
{/if}
