<script lang="ts">
  import type { CellContext } from '@tanstack/svelte-table'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import PropertyValueDisplay from '@/lib/components/page/PropertyValueDisplay.svelte'
  import ViewTableCell from '@/lib/components/table/ViewTableCell.svelte'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import {
    tableCellDisplayEmpty,
    tableCellKey,
    tableCellReferenceDisplay,
    tableCellSelectionText,
  } from '@/lib/table/tableCells'
  import { referenceDisplayAccess } from '@/lib/app/access.svelte'
  import { pageDocumentState } from '@/lib/app/pageDocument.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import { referencesState } from '@/lib/app/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
  } from '@/lib/app/routing.svelte'
  import {
    tableCellDisplayValueFrom,
    tableCellRedacted,
    tableCellUnavailableOffline,
    tableFeatureSet,
  } from '@/lib/app/tableCells.svelte'
  import {
    moveViewTableCellFocus,
    tableRowsState,
  } from '@/lib/app/tableRows.svelte'

  let {
    config,
    context,
  }: {
    config: TableSectionConfig
    context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
  } = $props()

  const row = $derived(context.row.original)
  const column = $derived(
    config.columns.find((entry) => entry.id === context.column.id),
  )
</script>

{#if column}
  {@const cellValue = tableCellDisplayValueFrom(config, row.$ref, column)}
  {@const cellRedacted = tableCellRedacted(config, row.$ref, column)}
  {@const cellOffline = tableCellUnavailableOffline(config, row.$ref, column)}
  {@const cellReference = tableCellReferenceDisplay(
    config,
    row.$ref,
    column,
    tableRowsState.tableRowPageIds,
  )}
  {@const cellSelectionKey = tableCellKey(row.$ref, column.id)}
  {@const cellSelections = cellRedacted
    ? []
    : (pageDocumentState.remoteSelections[cellSelectionKey] ?? [])}
  {@const cellFocusUsers = pageDocumentState.remoteCellFocus[cellSelectionKey] ?? []}
  {@const cellReferenceColor =
    cellSelections.find(
      (selection) =>
        selection.references.length > 0 && selection.ranges.length === 0,
    )?.color ?? null}
  {@const cellSelectionText = tableCellSelectionText(cellValue, {
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
  })}
  <ViewTableCell
    rowRef={row.$ref}
    columnId={column.id}
    remoteFocused={cellFocusUsers.length > 0}
    remoteFocusColor={cellFocusUsers[0]?.color}
    remoteSelectionColor={cellReferenceColor}
    onNavigate={(direction, cell) =>
      moveViewTableCellFocus(config, row.$ref, column, direction, cell)}
  >
    {#if cellSelections.length > 0}
      <RemoteTextSelection
        text={cellSelectionText ?? ''}
        selections={cellSelections}
        fallback="chip"
        mode={cellSelectionText === null ? 'chip' : 'both'}
      />
    {/if}
    {#if tableCellDisplayEmpty(cellValue) && !cellRedacted}
      <span class="muted">—</span>
    {:else}
      <PropertyValueDisplay
        value={cellValue}
        documents={pagePropertiesState.propertyDocumentOptions}
        users={pagePropertiesState.propertyUserOptions}
        referenceValues={referencesState.referenceValues}
        redacted={cellRedacted}
        unavailableOffline={cellOffline}
        referenceTarget={cellReference?.$ref ?? null}
        referenceProperty={cellReference?.path}
        referenceAccess={referenceDisplayAccess}
        booleanLabel={column.name}
        onOpenDocument={(id, section, property) =>
          void openDocumentReference(id, section, property)}
        onOpenUser={openUserProfile}
      />
    {/if}
  </ViewTableCell>
{/if}
