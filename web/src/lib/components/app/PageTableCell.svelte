<script lang="ts">
  import type { CellContext } from '@tanstack/svelte-table'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import PropertyValueDisplay from '@/lib/components/properties/PropertyValueDisplay.svelte'
  import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import {
    defaultTablePropertyValue,
    propertyEntry,
    tableColumnType,
  } from '@/lib/models/page/properties'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import { focusTableCellEditorOnMount } from '@/lib/navigation/focusNavigation'
  import {
    cellEditorMinWidth,
    floatCellEditor,
  } from '@/lib/table/cellEditorSurface'
  import {
    glueLeadingIcon,
    tableCellDisplayEmpty,
    tableCellKey,
    tableCellSelectionText,
    tableCellValueForColumn,
  } from '@/lib/table/tableCells'
  import { accessState, referenceDisplayAccess } from '@/lib/app/core/access.svelte'
  import {
    linkPreviewKey,
    linkPreviewPending,
  } from '@/lib/app/page/linkPreviews'
  import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import {
    loadReferenceTarget,
    referencesState,
  } from '@/lib/app/page/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
    routingState,
  } from '@/lib/app/core/routing.svelte'
  import {
    finishTableCellEdit,
    focusAdjacentTableCell,
    handleTableCellClick,
    handleTableCellClickCapture,
    handleTableCellEditorKeydown,
    handleTableCellKeydown,
    handleTableCellPointerDown,
    saveTableCell,
    tableCellCanWrite,
    tableCellDraftInvalid,
    tableCellEditorValue,
    tableCellRedactedValue,
    tableCellSaves,
    tableCellValueFrom,
    tableCellsState,
    tableFeatureSet,
  } from '@/lib/app/page/tableCells.svelte'

  let {
    sectionId,
    config,
    context,
  }: {
    sectionId: string
    config: TableSectionConfig
    context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
  } = $props()

  const currentRow = () => context.row.original
  const currentColumn = () =>
    config.columns.find((entry) => entry.id === context.column.id)

  const row = $derived(currentRow())
  const column = $derived(currentColumn())
  const displayDocuments = $derived(
    pagePropertiesState.propertyDocumentOptions.map((entry) => ({
      ...entry,
      title: glueLeadingIcon(entry.title),
    })),
  )
  const displayReferenceValues = $derived(
    Object.fromEntries(
      Object.entries(referencesState.referenceValues).map(([key, text]) => [
        key,
        glueLeadingIcon(text),
      ]),
    ),
  )
</script>

{#if column}
  {@const cellValue = tableCellValueFrom(config, row.id, column)}
  {@const cellRedacted = tableCellRedactedValue(cellValue)}
  {@const cellSelectionKey = tableCellKey(row.id, column.id)}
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
  {@const canWrite = tableCellCanWrite(sectionId)}
  {@const editing =
    canWrite &&
    tableCellsState.tableCellEdit?.sectionId === sectionId &&
    tableCellsState.tableCellEdit.rowRef === row.id &&
    tableCellsState.tableCellEdit.columnId === column.id}
  {@const cellTypeMismatch =
    !cellRedacted &&
    tableCellValueForColumn(cellValue, column.type).mismatch}
  {@const cellDisplayValue =
    cellValue === undefined && canWrite && column.type === 'boolean'
      ? defaultTablePropertyValue(column.type)
      : cellValue}
  {@const cellDisplayEntry = propertyEntry(cellDisplayValue)}
  {@const cellShowsLink =
    !cellRedacted &&
    !tableCellDisplayEmpty(cellDisplayValue) &&
    (cellDisplayEntry.type === 'reference' || cellDisplayEntry.type === 'url')}
  {@const pageId = routingState.selectedId}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="table-cell"
    class:is-editing={editing}
    class:read-only={!accessState.pageCanWrite}
    class:is-redacted={cellRedacted}
    class:remote-cell-focus={cellFocusUsers.length > 0}
    class:remote-selection-tint={cellReferenceColor !== null}
    class:type-mismatch={cellTypeMismatch}
    title={cellTypeMismatch
      ? `This value is not a valid ${tableColumnType(column.type)}. Edit the cell to replace it.`
      : canWrite && cellShowsLink
        ? 'Click link again to open, or press Enter to edit'
        : undefined}
    data-table-cell={cellSelectionKey}
    data-table-row-ref={row.id}
    data-table-column-id={column.id}
    data-selection-key={cellSelectionKey}
    data-selection-private="true"
    style:--cell-focus-color={cellFocusUsers[0]?.color}
    style:--remote-selection-color={cellReferenceColor ?? undefined}
    role={accessState.pageCanWrite && !editing ? 'button' : undefined}
    tabindex={editing ? -1 : 0}
    onpointerdown={handleTableCellPointerDown}
    onclickcapture={(event) => {
      const targetColumn = currentColumn()
      if (!targetColumn) return
      const targetRow = currentRow()
      const isEditing =
        tableCellCanWrite(sectionId) &&
        tableCellsState.tableCellEdit?.sectionId === sectionId &&
        tableCellsState.tableCellEdit.rowRef === targetRow.id &&
        tableCellsState.tableCellEdit.columnId === targetColumn.id
      handleTableCellClickCapture(
        event,
        targetRow.id,
        targetColumn,
        isEditing,
        sectionId,
      )
    }}
    onclick={(event) => {
      const targetColumn = currentColumn()
      if (!targetColumn) return
      const targetRow = currentRow()
      const isEditing =
        tableCellCanWrite(sectionId) &&
        tableCellsState.tableCellEdit?.sectionId === sectionId &&
        tableCellsState.tableCellEdit.rowRef === targetRow.id &&
        tableCellsState.tableCellEdit.columnId === targetColumn.id
      handleTableCellClick(
        event,
        targetRow.id,
        targetColumn,
        isEditing,
        false,
        sectionId,
      )
    }}
    onkeydown={(event) => {
      const targetColumn = currentColumn()
      if (!targetColumn) return
      const targetRow = currentRow()
      const isEditing =
        tableCellCanWrite(sectionId) &&
        tableCellsState.tableCellEdit?.sectionId === sectionId &&
        tableCellsState.tableCellEdit.rowRef === targetRow.id &&
        tableCellsState.tableCellEdit.columnId === targetColumn.id
      if (isEditing) return
      handleTableCellKeydown(event, targetRow.id, targetColumn, sectionId)
    }}
  >
    {#if cellSelections.length > 0}
      <RemoteTextSelection
        text={cellSelectionText ?? ''}
        selections={cellSelections}
        fallback="chip"
        mode={cellSelectionText === null ? 'chip' : 'both'}
      />
    {/if}
    {#if tableCellDisplayEmpty(cellDisplayValue) && !cellRedacted}
      <span class="muted">—</span>
    {:else}
      <PropertyValueDisplay
        value={cellDisplayValue}
        documents={displayDocuments}
        users={pagePropertiesState.propertyUserOptions}
        referenceValues={displayReferenceValues}
        referenceAccess={referenceDisplayAccess}
        booleanLabel={column.name}
        linkLoading={pageId !== null &&
          linkPreviewPending(linkPreviewKey(pageId, cellSelectionKey))}
        onToggleBoolean={canWrite
          ? (next) => {
              const targetColumn = currentColumn()
              if (!targetColumn) return
              saveTableCell(
                currentRow().id,
                targetColumn,
                { type: 'boolean', value: next },
                sectionId,
              )
            }
          : undefined}
        onOpenDocument={(id, section, property) =>
          void openDocumentReference(id, section, property)}
        onOpenUser={openUserProfile}
      />
    {/if}
    {#if editing}
      {@const pendingEdit = tableCellSaves.pending(cellSelectionKey)}
      <!-- The surface is shown before its field is focused: a field in a
           surface that is not displayed yet cannot take focus. It is
           focusable itself so a press on its blank part keeps focus inside
           the editor instead of closing it. -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="table-cell-editor"
        role="group"
        aria-label="Edit cell value"
        tabindex="-1"
        use:floatCellEditor={cellEditorMinWidth(
          propertyEntry(tableCellEditorValue(row.id, column, config)).type,
        )}
        use:focusTableCellEditorOnMount
        onfocusout={(event) => {
          if (!event.currentTarget.isConnected) return
          if (!tableCellsState.tableCellEdit) return
          if (
            event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            return
          }
          // Closing would drop a draft that could not be saved, with its
          // reason. The writer is free to leave; the editor just stays.
          if (tableCellDraftInvalid()) return
          finishTableCellEdit()
        }}
        onkeydown={(event) => {
          const targetColumn = currentColumn()
          if (!targetColumn) return
          handleTableCellEditorKeydown(
            event,
            currentRow().id,
            targetColumn,
            sectionId,
          )
        }}
      >
        <PropertyValueEditor
          value={pendingEdit
            ? pendingEdit.value
            : tableCellEditorValue(row.id, column, config)}
          documents={referencesState.linkOptions}
          users={pagePropertiesState.propertyUserOptions}
          readOnly={!canWrite}
          showType={false}
          multiline
          commitInPlace
          colorInline
          linkDisplayToggle
          ondone={() => finishTableCellEdit(true)}
          oninvalid={(field) => {
            tableCellsState.tableCellInvalidDraft = {
              field,
              raw:
                field instanceof HTMLInputElement ||
                field instanceof HTMLTextAreaElement
                  ? field.value
                  : '',
            }
          }}
          loadReferenceTarget={(id) =>
            loadReferenceTarget(id as DocumentId)}
          onNavigate={(direction) => {
            const targetColumn = currentColumn()
            if (!targetColumn) return
            focusAdjacentTableCell(
              currentRow().id,
              targetColumn,
              direction,
              sectionId,
            )
          }}
          onchange={(next) => {
            const targetColumn = currentColumn()
            if (!targetColumn) return
            const targetRow = currentRow()
            const key = tableCellKey(targetRow.id, targetColumn.id)
            void tableCellSaves.save(key, next, async (value) => {
              saveTableCell(targetRow.id, targetColumn, value, sectionId)
            })
          }}
        />
      </div>
    {/if}
  </div>
{/if}
