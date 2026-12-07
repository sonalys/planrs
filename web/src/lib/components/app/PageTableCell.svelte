<script lang="ts">
  import type { CellContext } from '@tanstack/svelte-table'
  import Icon from '@/lib/components/common/Icon.svelte'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import PropertyValueDisplay from '@/lib/components/page/PropertyValueDisplay.svelte'
  import PropertyValueEditor from '@/lib/components/page/PropertyValueEditor.svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import {
    defaultTablePropertyValue,
    propertyEntry,
    tableColumnType,
  } from '@/lib/models/properties'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import { focusTableCellEditorOnMount } from '@/lib/navigation/focusNavigation'
  import {
    cellEditorMinWidth,
    floatCellEditor,
  } from '@/lib/table/cellEditorSurface'
  import {
    glueLeadingIcon,
    tableCellConfig as linkedTableCellConfig,
    tableCellDisplayEmpty,
    tableCellIsColumnBinding,
    tableCellKey,
    tableCellReferenceDisplay,
    tableCellSelectionText,
    tableCellNeedsLink,
    tableCellValueForColumn,
    tableColumnLinksByHand,
  } from '@/lib/table/tableCells'
  import { accessState, referenceDisplayAccess } from '@/lib/app/access.svelte'
  import { openTableCellSetup } from '@/lib/app/cellSetup.svelte'
  import {
    linkPreviewKey,
    linkPreviewPending,
  } from '@/lib/app/linkPreviews.svelte'
  import { pageDocumentState } from '@/lib/app/pageDocument.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import {
    loadReferenceTarget,
    referencesState,
  } from '@/lib/app/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
  } from '@/lib/app/routing.svelte'
  import {
    finishTableCellEdit,
    focusAdjacentTableCell,
    handleTableCellClick,
    handleTableCellClickCapture,
    handleTableCellEditorKeydown,
    handleTableCellKeydown,
    handleTableCellPointerDown,
    saveTableCell,
    storeTableCell,
    tableCellCanWrite,
    tableCellDraftInvalid,
    tableCellEditorValue,
    tableCellRedacted,
    tableCellUnavailableOffline,
    tableCellSaveTarget,
    tableCellDisplayValueFrom,
    tableCellSaves,
    tableCellValueFrom,
    tableCellsState,
    tableFeatureSet,
  } from '@/lib/app/tableCells.svelte'
  import { tableRowsState } from '@/lib/app/tableRows.svelte'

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
  {@const cellValue = tableCellValueFrom(config, row.$ref, column)}
  {@const cellShownValue = tableCellDisplayValueFrom(config, row.$ref, column)}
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
  {@const cellSelectionText = tableCellSelectionText(cellShownValue, {
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
  })}
  {@const editing =
    accessState.pageCanWrite &&
    tableCellsState.tableCellEdit?.sectionId === sectionId &&
    tableCellsState.tableCellEdit.rowRef === row.$ref &&
    tableCellsState.tableCellEdit.columnId === column.id}
  {@const cellBinding = linkedTableCellConfig(config, row.$ref, column)}
  {@const cellBoundWritable = accessState.pageCanWrite && cellBinding !== null}
  {@const hasLinkAction = cellBoundWritable && tableColumnLinksByHand(column)}
  {@const cellNeedsLink =
    accessState.pageCanWrite && tableCellNeedsLink(config, row.$ref, column)}
  {@const cellTypeMismatch =
    cellBinding !== null &&
    !cellRedacted &&
    tableCellIsColumnBinding(cellBinding, row.$ref, column) &&
    tableCellValueForColumn(cellValue, column.type).mismatch}
  {@const cellDisplayValue =
    cellShownValue === undefined && cellBoundWritable && column.type === 'boolean'
      ? defaultTablePropertyValue(column.type)
      : cellShownValue}
  {@const cellDisplayEntry = propertyEntry(cellDisplayValue)}
  {@const cellShowsLink =
    !cellRedacted &&
    !cellNeedsLink &&
    !tableCellDisplayEmpty(cellDisplayValue) &&
    (cellDisplayEntry.type === 'reference' ||
      cellDisplayEntry.type === 'url' ||
      cellReference !== null)}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="table-cell"
    class:is-editing={editing}
    class:read-only={!accessState.pageCanWrite}
    class:is-redacted={cellRedacted}
    class:remote-cell-focus={cellFocusUsers.length > 0}
    class:remote-selection-tint={cellReferenceColor !== null}
    class:has-link-action={hasLinkAction}
    class:type-mismatch={cellTypeMismatch}
    class:needs-link={cellNeedsLink}
    title={cellTypeMismatch
      ? `This value is not a valid ${tableColumnType(column.type)}. Edit the cell to replace it.`
      : cellNeedsLink
        ? 'Link this cell before it takes a value.'
        : accessState.pageCanWrite && cellShowsLink
          ? 'Click link again to open, or press Enter to edit'
          : undefined}
    data-table-cell={cellSelectionKey}
    data-table-row-ref={row.$ref}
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
        accessState.pageCanWrite &&
        tableCellsState.tableCellEdit?.sectionId === sectionId &&
        tableCellsState.tableCellEdit.rowRef === targetRow.$ref &&
        tableCellsState.tableCellEdit.columnId === targetColumn.id
      handleTableCellClickCapture(event, targetRow.$ref, targetColumn, isEditing)
    }}
    onclick={(event) => {
      const targetColumn = currentColumn()
      if (!targetColumn) return
      const targetRow = currentRow()
      const isEditing =
        accessState.pageCanWrite &&
        tableCellsState.tableCellEdit?.sectionId === sectionId &&
        tableCellsState.tableCellEdit.rowRef === targetRow.$ref &&
        tableCellsState.tableCellEdit.columnId === targetColumn.id
      handleTableCellClick(event, targetRow.$ref, targetColumn, isEditing)
    }}
    onkeydown={(event) => {
      const targetColumn = currentColumn()
      if (!targetColumn) return
      const targetRow = currentRow()
      const isEditing =
        accessState.pageCanWrite &&
        tableCellsState.tableCellEdit?.sectionId === sectionId &&
        tableCellsState.tableCellEdit.rowRef === targetRow.$ref &&
        tableCellsState.tableCellEdit.columnId === targetColumn.id
      if (isEditing) return
      handleTableCellKeydown(event, targetRow.$ref, targetColumn)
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
    {#if cellNeedsLink && !editing}
      <!-- FR-TABLE-082: not an empty value, a cell to link first. -->
      <span class="table-cell-unlinked">
        <Icon name="clip" size={12} />
        Not linked
      </span>
    {:else if tableCellDisplayEmpty(cellDisplayValue) && !cellRedacted}
      <span class="muted">—</span>
    {:else}
      <PropertyValueDisplay
        value={cellDisplayValue}
        documents={displayDocuments}
        users={pagePropertiesState.propertyUserOptions}
        referenceValues={displayReferenceValues}
        redacted={cellRedacted}
        unavailableOffline={cellOffline}
        referenceTarget={cellReference?.$ref ?? null}
        referenceProperty={cellReference?.path}
        referenceAccess={referenceDisplayAccess}
        booleanLabel={column.name}
        linkLoading={cellBinding !== null &&
          linkPreviewPending(linkPreviewKey(cellBinding.$ref, cellBinding.path))}
        onToggleBoolean={tableCellCanWrite(row.$ref, column)
          ? (next) => {
              const targetColumn = currentColumn()
              if (!targetColumn) return
              void saveTableCell(currentRow().$ref, targetColumn, {
                type: 'boolean',
                value: next,
              })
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
          propertyEntry(tableCellEditorValue(row.$ref, column)).type,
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
          handleTableCellEditorKeydown(event, currentRow().$ref, targetColumn)
        }}
      >
        <PropertyValueEditor
          value={pendingEdit
            ? pendingEdit.value
            : tableCellEditorValue(row.$ref, column)}
          documents={referencesState.linkOptions}
          users={pagePropertiesState.propertyUserOptions}
          readOnly={!tableCellCanWrite(row.$ref, column)}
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
            focusAdjacentTableCell(currentRow().$ref, targetColumn, direction)
          }}
          onchange={(next) => {
            const targetColumn = currentColumn()
            if (!targetColumn) return
            const targetRow = currentRow()
            const target = tableCellSaveTarget(targetRow.$ref, targetColumn)
            if (!target) return
            const key = tableCellKey(targetRow.$ref, targetColumn.id)
            void tableCellSaves.save(key, next, (value) =>
              storeTableCell(target, value),
            )
          }}
        />
        {#if hasLinkAction}
          <button
            type="button"
            class="table-cell-link-action"
            title="Change linked page or property"
            aria-label="Change linked property"
            onpointerdown={(event) => event.preventDefault()}
            onclick={(event) => {
              event.stopPropagation()
              const targetColumn = currentColumn()
              if (!targetColumn) return
              openTableCellSetup(currentRow().$ref, targetColumn)
            }}
          >
            <Icon name="clip" />
          </button>
        {/if}
      </div>
    {/if}
  </div>
{/if}
