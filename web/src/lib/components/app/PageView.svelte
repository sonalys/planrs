<script lang="ts">
  import type { CellContext, HeaderContext } from '@tanstack/svelte-table'
  import Icon from '@/lib/components/common/Icon.svelte'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import ChecklistEntryEditorPanel from '@/lib/components/page/ChecklistEntryEditorPanel.svelte'
  import PageMeta from '@/lib/components/page/PageMeta.svelte'
  import PageProperties from '@/lib/components/page/PageProperties.svelte'
  import PageSections from '@/lib/components/page/PageSections.svelte'
  import PageTitle from '@/lib/components/page/PageTitle.svelte'
  import PageToc from '@/lib/components/page/PageToc.svelte'
  import PropertyValueDisplay from '@/lib/components/page/PropertyValueDisplay.svelte'
  import PropertyValueEditor from '@/lib/components/page/PropertyValueEditor.svelte'
  import TableCellSetupPanel from '@/lib/components/table/TableCellSetupPanel.svelte'
  import TableColumnEditorPanel from '@/lib/components/table/TableColumnEditorPanel.svelte'
  import TableColumnMenu from '@/lib/components/table/TableColumnMenu.svelte'
  import ViewSourceEditorPanel from '@/lib/components/table/ViewSourceEditorPanel.svelte'
  import ViewTableCell from '@/lib/components/table/ViewTableCell.svelte'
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
    tableCellConfig as linkedTableCellConfig,
    tableCellDisplayEmpty,
    tableCellIsColumnBinding,
    tableCellKey,
    tableCellReferenceDisplay,
    tableCellSelectionText,
    tableCellValueForColumn,
  } from '@/lib/table/tableCells'
  import { activityName, displayValue } from '@/lib/utils/format'
  import {
    accessState,
    canWriteReference,
    checklistItemCanWrite,
    checklistSourceCanWrite,
    referenceDisplayAccess,
  } from '@/lib/app/access.svelte'
  import {
    arrangeState,
    handleArrangePointerDown,
    handleArrangePointerUp,
    noteArrangeTarget,
    togglePageReorderMode,
  } from '@/lib/app/arrange.svelte'
  import { authState } from '@/lib/app/auth.svelte'
  import { blockChecklistItems } from '@/lib/app/blockChecklists.svelte'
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
    openTableCellSetup,
    tableCellSetupUnpublished,
  } from '@/lib/app/cellSetup.svelte'
  import {
    backspaceEmptyChecklistEntry,
    checklistEntriesState,
    commitChecklistDraft,
    focusAdjacentChecklistEntry,
    handleChecklistDraftEnter,
    indentChecklistDraft,
    navigateChecklistDraft,
    setChecklistDraftLabel,
  } from '@/lib/app/checklistEntries.svelte'
  import {
    checklistEntryEditorState,
    checklistEntryEditorUnpublished,
    chooseChecklistEntryPage,
    closeChecklistEntryEditor,
    closeChecklistEntryNewProperty,
    createChecklistEntryBooleanProperty,
    openChecklistEntryNewProperty,
    openEditChecklistEntryEditor,
    saveChecklistEntryEditor,
  } from '@/lib/app/checklistEntryEditor.svelte'
  import {
    addChecklistItemAfter,
    checklistItemsState,
    cutChecklistSelection,
    registerPageCutUndo,
    removeChecklistItem,
    saveChecklistLabel,
    toggleChecklist,
  } from '@/lib/app/checklistItems.svelte'
  import {
    pasteChecklistEntries,
    pasteChecklistSection,
  } from '@/lib/app/checklistPaste'
  import {
    beginChecklistDrag,
    checklistReorderState,
    dragOverChecklistSlot,
    dropChecklistSlot,
    endChecklistDrag,
    handleChecklistReorderKeydown,
    indentChecklistItem,
  } from '@/lib/app/checklistReorder.svelte'
  import { connectionState } from '@/lib/app/connection.svelte'
  import { documentsState, pageTitle } from '@/lib/app/documents.svelte'
  import { layoutState } from '@/lib/app/layout.svelte'
  import { membersState } from '@/lib/app/members.svelte'
  import {
    collaborationFor,
    pageDocumentState,
  } from '@/lib/app/pageDocument.svelte'
  import {
    addPageProperty,
    beginPropertyRowEdit,
    changePropertyType,
    confirmRemovePageProperty,
    finishPropertyEdit,
    handlePropertyRowFocusOut,
    pagePropertiesState,
    renamePageProperty,
    savePageProperties,
    startPropertyEdit,
    toggleProperties,
  } from '@/lib/app/pageProperties.svelte'
  import {
    addSectionAfter,
    confirmRemoveSection,
    focusAdjacentPageSection,
    focusFirstPageSection,
    ownsChecklistView,
    pageSectionLabel,
    pageSectionsState,
    pastePageBlocks,
    removeBlockAtEnd,
    removeCoveredSections,
    removeEmptyTextSection,
    saveHeadingSection,
    saveSection,
    scheduleHeadingSave,
    scheduleSectionSave,
    setHeadingLevel,
  } from '@/lib/app/pageSections.svelte'
  import {
    handleTitleValue,
    openPageIconPicker,
    pageTitleState,
    saveTitle,
  } from '@/lib/app/pageTitle.svelte'
  import {
    loadReferenceTarget,
    referencesState,
    resolveReferencePropertyValue,
    resolveReferenceValue,
    updateRichTextReferences,
  } from '@/lib/app/references.svelte'
  import {
    openDocumentReference,
    openPageFocus,
    openUserProfile,
    routingState,
  } from '@/lib/app/routing.svelte'
  import {
    applyTextSectionCommand,
    availableNewSectionCommands,
    chooseNewSectionCommand,
    commitNewSection,
    handleNewSectionKeydown,
    sectionCommandsState,
  } from '@/lib/app/sectionCommands.svelte'
  import {
    beginPageSectionDrag,
    dragOverPageSection,
    dragOverPageSectionBody,
    dropPageSection,
    dropPageSectionBody,
    endPageSectionDrag,
    sectionDragState,
  } from '@/lib/app/sectionDrag.svelte'
  import {
    activateTableSection,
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
    tableCellSaves,
    tableCellSaveTarget,
    tableCellsState,
    tableCellValueFrom,
    tableFeatureSet,
    tableRowLabel,
    viewTableCellValue,
  } from '@/lib/app/tableCells.svelte'
  import {
    beginTableColumnDrag,
    closeTableColumnMenu,
    dismissTableColumnEditor,
    dragOverTableColumn,
    dropTableColumn,
    endTableColumnDrag,
    handleTableColumnHeaderKeydown,
    openNewTableColumn,
    removeTableColumn,
    runTableColumnMenuAction,
    saveTableColumn,
    tableColumnEditorUnpublished,
    tableColumnsState,
    toggleTableColumnMenu,
  } from '@/lib/app/tableColumns.svelte'
  import { tableDataState } from '@/lib/app/tableData.svelte'
  import {
    addTableRow,
    beginTableRowDrag,
    createTableRowPage,
    dragOverTableRow,
    dropTableRow,
    endTableRowDrag,
    handleTableRowReorderKeydown,
    moveViewTableCellFocus,
    removeTableRow,
    tableRowsState,
  } from '@/lib/app/tableRows.svelte'
  import { restoreTrashedPage } from '@/lib/app/trash.svelte'
  import {
    closeViewSourceEditor,
    discardViewDraft,
    openViewSourceEditor,
    refreshViewSourceSections,
    saveViewSource,
    unlinkViewSource,
    viewSourceCanUnlink,
    viewSourceEditorUnpublished,
    viewSourceState,
  } from '@/lib/app/viewSource.svelte'

  // The page on screen. The shell renders this view only while one is open.
  let { pageId }: { pageId: DocumentId } = $props()
</script>

{#snippet gripIcon()}<Icon name="grip" />{/snippet}

{#snippet checklistEntryEditorPanel()}
  {#if checklistEntryEditorState.checklistEntryEditor}
    <ChecklistEntryEditorPanel
      editor={checklistEntryEditorState.checklistEntryEditor}
      pageOptions={checklistEntryEditorState.checklistEntryPageOptions}
      labelOptions={checklistEntryEditorState.checklistEntryLabelOptions}
      doneOptions={checklistEntryEditorState.checklistEntryDoneOptions}
      unpublished={checklistEntryEditorUnpublished(checklistEntryEditorState.checklistEntryEditor)}
      canWriteTarget={canWriteReference}
      onclose={closeChecklistEntryEditor}
      onChoosePage={chooseChecklistEntryPage}
      onOpenNewProperty={openChecklistEntryNewProperty}
      onCloseNewProperty={closeChecklistEntryNewProperty}
      onCreateProperty={() => void createChecklistEntryBooleanProperty()}
      onSave={() => void saveChecklistEntryEditor()}
    />
  {/if}
{/snippet}

{#snippet tableHeaderSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const column = args.config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    <div class="table-column-head">
      {#if accessState.pageCanWrite}
        <!-- The header is one control: a press opens the column's menu, and a
             press that travels drags the column instead (FR-TABLE-049,
             FR-TABLE-053). A mouse drag takes the synthetic path because a
             browser's own drag does not start from a button everywhere. -->
        <button
          type="button"
          class="table-column-button"
          data-table-column={column.id}
          data-mouse-drag-fallback={tableCellsState.tableCellEdit === null ? '' : undefined}
          aria-haspopup="menu"
          aria-expanded={tableColumnsState.tableColumnMenu?.columnId === column.id}
          aria-controls={tableColumnsState.tableColumnMenu?.columnId === column.id
            ? 'table-column-menu'
            : undefined}
          title="Column actions"
          onkeydown={(event) =>
            handleTableColumnHeaderKeydown(event, column.id)}
          onclick={(event) =>
            toggleTableColumnMenu(
              event.currentTarget,
              column.id,
              event.detail === 0,
            )}
        >
          <span class="table-column-name">{column.name}</span>
          <span class="table-column-meta-row">
            <span class="table-column-meta">{column.type}</span>
            <span class="table-column-more" aria-hidden="true">⋯</span>
          </span>
        </button>
      {:else}
        <div class="table-column-button">
          <span class="table-column-name">{column.name}</span>
          <span class="table-column-meta">{column.type}</span>
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet tableToolsHeaderSnippet(args: { sectionId: string })}
  {#if accessState.pageCanWrite}
    <button
      type="button"
      class="table-ghost-add"
      data-table-add-column={args.sectionId}
      title="Add column"
      aria-label="Add column"
      onclick={() =>
        openNewTableColumn(
          null,
          `[data-table-add-column="${args.sectionId}"]`,
        )}
    >
      +
    </button>
  {/if}
{/snippet}

{#snippet tableActionsSnippet(args: {
  sectionId: string
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const row = args.context.row.original}
  {#if accessState.pageCanWrite}
    <button
      type="button"
      class="table-row-drag table-row-drag-outside"
      tabindex="-1"
      draggable={tableCellsState.tableCellEdit === null}
      data-touch-drag={tableCellsState.tableCellEdit === null ? 'immediate' : undefined}
      data-mouse-drag-fallback
      data-table-row-drag={row.$ref}
      title={`Reorder row ${tableRowLabel(row.$ref)} (Alt+↑/↓)`}
      aria-label={`Reorder row ${tableRowLabel(row.$ref)}`}
      onkeydown={(event) => handleTableRowReorderKeydown(event, row.$ref)}
    >
      {@render gripIcon()}
    </button>
    <div class="table-row-tools">
      <button
        type="button"
        class="row-action table-row-delete"
        data-touch-drag-ignore
        title="Remove row"
        aria-label="Remove table row"
        onclick={() => void removeTableRow(row)}
      >
        {@render trashIcon()}
      </button>
    </div>
  {/if}
{/snippet}

{#snippet viewTableHeaderSnippet(args: {
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const column = args.config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    <div class="table-column-head">
      <div class="table-column-button">
        <span class="table-column-name">{column.name}</span>
        <span class="table-column-meta">{column.type}</span>
      </div>
    </div>
  {/if}
{/snippet}

{#snippet viewTableCellSnippet(args: {
  config: TableSectionConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const config = args.config}
  {@const row = args.context.row.original}
  {@const column = config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    {@const cellValue = viewTableCellValue(config, row.$ref, column)}
    {@const cellRedacted = tableCellRedacted(config, row.$ref, column)}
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
{/snippet}

{#snippet tableCellSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const row = args.context.row.original}
  {@const column = args.config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    {@const cellValue = tableCellValueFrom(args.config, row.$ref, column)}
    {@const cellRedacted = tableCellRedacted(args.config, row.$ref, column)}
    {@const cellReference = tableCellReferenceDisplay(
      args.config,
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
    {@const editing =
      accessState.pageCanWrite &&
      tableCellsState.tableCellEdit?.sectionId === args.sectionId &&
      tableCellsState.tableCellEdit.rowRef === row.$ref &&
      tableCellsState.tableCellEdit.columnId === column.id}
    {@const cellBinding = linkedTableCellConfig(args.config, row.$ref, column)}
    {@const hasLinkAction = accessState.pageCanWrite && cellBinding !== null}
    {@const cellTypeMismatch =
      cellBinding !== null &&
      !cellRedacted &&
      tableCellIsColumnBinding(cellBinding, row.$ref, column) &&
      tableCellValueForColumn(cellValue, column.type).mismatch}
    {@const cellDisplayValue =
      cellValue === undefined && hasLinkAction && column.type === 'boolean'
        ? defaultTablePropertyValue(column.type)
        : cellValue}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="table-cell"
      class:is-editing={editing}
      class:remote-cell-focus={cellFocusUsers.length > 0}
      class:remote-selection-tint={cellReferenceColor !== null}
      class:has-link-action={hasLinkAction}
      class:type-mismatch={cellTypeMismatch}
      title={cellTypeMismatch
        ? `This value is not a valid ${tableColumnType(column.type)}. Edit the cell to replace it.`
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
      onclickcapture={(event) =>
        handleTableCellClickCapture(event, row.$ref, column, editing)}
      onclick={(event) =>
        handleTableCellClick(event, row.$ref, column, editing)}
      onkeydown={(event) => {
        if (editing) return
        handleTableCellKeydown(event, row.$ref, column)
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
          documents={pagePropertiesState.propertyDocumentOptions}
          users={pagePropertiesState.propertyUserOptions}
          referenceValues={referencesState.referenceValues}
          redacted={cellRedacted}
          referenceTarget={cellReference?.$ref ?? null}
          referenceProperty={cellReference?.path}
          referenceAccess={referenceDisplayAccess}
          booleanLabel={column.name}
          onToggleBoolean={tableCellCanWrite(row.$ref, column)
            ? (next) =>
                void saveTableCell(row.$ref, column, {
                  type: 'boolean',
                  value: next,
                })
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
          onkeydown={(event) =>
            handleTableCellEditorKeydown(event, row.$ref, column)}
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
            onNavigate={(direction) =>
              focusAdjacentTableCell(row.$ref, column, direction)}
            onchange={(next) => {
              const target = tableCellSaveTarget(row.$ref, column)
              if (!target) return
              void tableCellSaves.save(cellSelectionKey, next, (value) =>
                storeTableCell(target, value),
              )
            }}
          />
          {#if hasLinkAction}
            <button
              type="button"
              class="table-cell-link-action"
              title="Change linked property"
              aria-label="Change linked property"
              onpointerdown={(event) => event.preventDefault()}
              onclick={(event) => {
                event.stopPropagation()
                openTableCellSetup(row.$ref, column)
              }}
            >
              {@render clipIcon()}
            </button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet tableColumnEditorPanel()}
  {#if tableColumnsState.tableColumnEditor}
    <TableColumnEditorPanel
      editor={tableColumnsState.tableColumnEditor}
      unpublished={tableColumnEditorUnpublished(tableColumnsState.tableColumnEditor)}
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
{/snippet}

{#snippet tableCellSetupPanel()}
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
{/snippet}

{#snippet viewSourceEditorPanel()}
  {#if viewSourceState.viewSourceEditor}
    <ViewSourceEditorPanel
      editor={viewSourceState.viewSourceEditor}
      pageOptions={viewSourceState.viewSourcePageOptions}
      showUnlink={viewSourceCanUnlink(viewSourceState.viewSourceEditor)}
      unlinkTitle="Copy the entries into this page and stop following the source"
      unpublished={viewSourceEditorUnpublished(viewSourceState.viewSourceEditor)}
      onclose={() => closeViewSourceEditor()}
      onChoosePage={(id) => void refreshViewSourceSections(id)}
      onClear={() => void unlinkViewSource()}
      onSave={() => void saveViewSource()}
    />
  {/if}
{/snippet}

{#snippet trashIcon()}<Icon name="trash" />{/snippet}

{#snippet clipIcon()}<Icon name="clip" />{/snippet}

{#snippet pageSectionDropzone(index: number)}
  <div
    class="page-section-dropzone"
    class:available={sectionDragState.pageSectionDrag !== null}
    class:active={sectionDragState.pageSectionDrop?.index === index}
    data-drop-proxy
    aria-hidden="true"
    ondragover={(event) => dragOverPageSection(event, index)}
    ondrop={(event) => dropPageSection(event, index)}
  ></div>
{/snippet}

{#key pageId}
<div
  class="page-shell"
  class:toc-visible={layoutState.tocAvailable}
  class:toc-open={layoutState.tocAvailable && layoutState.tocOpen}
>
<article
  class="page"
  class:reordering={arrangeState.pageReorderMode}
  onpointerdown={handleArrangePointerDown}
  onpointerup={handleArrangePointerUp}
  onfocusin={(event) => noteArrangeTarget(event.target)}
>
  {#if pageDocumentState.initialLoaded}
    <PageTitle
      value={pageTitleState.titleDraft.value}
      editable={accessState.pageCanWrite}
      onchange={handleTitleValue}
      oncommit={saveTitle}
      onenter={focusFirstPageSection}
      onfocus={() => (pageTitleState.titleEditing = true)}
      oniconclick={openPageIconPicker}
    />
  {/if}

  {#if !pageDocumentState.initialLoaded}
    <div class="page-loading">Loading page…</div>
  {:else}
    <PageMeta
      pageActivity={documentsState.pageActivity}
      pageEditedLabel={documentsState.pageEditedLabel}
      selectedDeletedAt={documentsState.selectedDeletedAt}
      session={authState.session}
      isAdmin={authState.isAdmin}
      {canWriteReference}
      selectedId={routingState.selectedId}
      networkOnline={connectionState.networkOnline}
      {restoreTrashedPage}
      pageCanWrite={accessState.pageCanWrite}
      {activityName}
      {openUserProfile}
    />

    {#if pagePropertiesState.userPageProperties.length > 0 || accessState.pageCanWrite}
      <PageProperties
        bind:propertyNameDraft={pagePropertiesState.propertyNameDraft}
        bind:newPropertyName={pageDocumentState.newPropertyName}
        bind:newPropertyType={pagePropertiesState.newPropertyType}
        bind:newPropertyValue={pagePropertiesState.newPropertyValue}
        bind:newPropertyReference={pagePropertiesState.newPropertyReference}
        properties={pagePropertiesState.userPageProperties}
        pageCanWrite={accessState.pageCanWrite}
        propertiesOpen={pagePropertiesState.propertiesOpen}
        editingProperty={pagePropertiesState.editingProperty}
        linkOptions={referencesState.linkOptions}
        propertyUserOptions={pagePropertiesState.propertyUserOptions}
        propertyDocumentOptions={pagePropertiesState.propertyDocumentOptions}
        referenceValues={referencesState.referenceValues}
        referenceAccess={referenceDisplayAccess}
        onOpenDocument={(
          id: DocumentId,
          section: string | null | undefined,
          property: string | null | undefined,
        ) => void openDocumentReference(id, section, property)}
        onOpenUser={openUserProfile}
        {loadReferenceTarget}
        {toggleProperties}
        {beginPropertyRowEdit}
        {handlePropertyRowFocusOut}
        {finishPropertyEdit}
        {renamePageProperty}
        {changePropertyType}
        {savePageProperties}
        {confirmRemovePageProperty}
        {startPropertyEdit}
        {addPageProperty}
      />
    {/if}

    {#if pageSectionsState.isTemplatePage}
      <PageSections
        pageSections={pageSectionsState.pageSections}
        flowRevision={pageSectionsState.flowRevision}
        viewTableConfigs={tableDataState.viewTableConfigs}
        viewTableStatuses={tableDataState.viewTableStatuses}
        viewTableErrors={tableDataState.viewTableErrors}
        {viewTableHeaderSnippet}
        {viewTableCellSnippet}
        {discardViewDraft}
        pageCanWrite={accessState.pageCanWrite}
        pageReorderMode={arrangeState.pageReorderMode}
        checklistItems={checklistItemsState.checklistItems}
        checklistItemsFor={blockChecklistItems}
        checklistDraft={checklistEntriesState.checklistDraft}
        checklistDraftIndent={indentChecklistDraft}
        checklistSupported={checklistItemsState.checklistSupported}
        checklistLabelName={checklistItemsState.checklistLabelName}
        checklistDragKey={checklistReorderState.checklistDragKey}
        checklistDrop={checklistReorderState.checklistDrop}
        checklistDragSection={checklistReorderState.checklistDragSection}
        {checklistItemCanWrite}
        checklistPasteEntries={pasteChecklistEntries}
        {pastePageBlocks}
        checklistIndent={(item, direction, sectionId) =>
          void indentChecklistItem(item, direction, sectionId)}
        checklistPasteSection={pasteChecklistSection}
        {checklistSourceCanWrite}
        {collaborationFor}
        remoteSelections={pageDocumentState.remoteSelections}
        linkOptions={referencesState.linkOptions}
        currentUserSummary={authState.currentUserSummary}
        userDirectory={membersState.userDirectory}
        referenceValues={referencesState.referenceValues}
        {resolveReferenceValue}
        {resolveReferencePropertyValue}
        {openDocumentReference}
        {openUserProfile}
        {loadReferenceTarget}
        {tableHeaderSnippet}
        {tableCellSnippet}
        {tableActionsSnippet}
        {tableToolsHeaderSnippet}
        {activateTableSection}
        {addTableRow}
        tableColumnDrag={tableColumnsState.tableColumnDrag}
        tableColumnDrop={tableColumnsState.tableColumnDrop}
        tableRowDrag={tableRowsState.tableRowDrag}
        tableRowDragSection={tableRowsState.tableRowDragSection}
        tableRowDrop={tableRowsState.tableRowDrop}
        tableCellEdit={tableCellsState.tableCellEdit}
        newSectionAfterKey={sectionCommandsState.newSectionAfterKey}
        newSectionDraft={sectionCommandsState.newSectionDraft}
        bind:newSectionMenuIndex={sectionCommandsState.newSectionMenuIndex}
        pageSectionDragKeys={sectionDragState.pageSectionDragKeys}
        {beginPageSectionDrag}
        {endPageSectionDrag}
        arrangeSelection={arrangeState.arrangeSelection}
        sectionDrafts={pageSectionsState.sectionDrafts}
        headingDrafts={pageSectionsState.headingDrafts}
        collabDoc={pageDocumentState.collabDoc}
        awaitCollaboration={true}
        editorSectionCommands={sectionCommandsState.editorSectionCommands}
        {availableNewSectionCommands}
        arrangeActiveSection={arrangeState.arrangeActiveSection}
        arrangeActiveEntry={arrangeState.arrangeActiveEntry}
        {openViewSourceEditor}
        {confirmRemoveSection}
        {dragOverPageSectionBody}
        {dropPageSectionBody}
        dropzone={pageSectionDropzone}
        tableColumnEditor={tableColumnEditorPanel}
        tableCellSetup={tableCellSetupPanel}
        viewSourceEditor={viewSourceEditorPanel}
        checklistEntryEditor={checklistEntryEditorState.checklistEntryEditor}
        checklistEntryEditorPanel={checklistEntryEditorPanel}
        {addChecklistItemAfter}
        {addSectionAfter}
        {applyTextSectionCommand}
        {beginChecklistDrag}
        {beginTableColumnDrag}
        {beginTableRowDrag}
        {chooseNewSectionCommand}
        {commitChecklistDraft}
        {setChecklistDraftLabel}
        {commitNewSection}
        {removeEmptyTextSection}
        {removeCoveredSections}
        {dragOverChecklistSlot}
        {dragOverTableColumn}
        {dragOverTableRow}
        {dropChecklistSlot}
        {dropTableColumn}
        {dropTableRow}
        {endChecklistDrag}
        {endTableColumnDrag}
        {endTableRowDrag}
        {focusAdjacentChecklistEntry}
        {focusAdjacentPageSection}
        {handleChecklistDraftEnter}
        {navigateChecklistDraft}
        {ownsChecklistView}
        backspaceEmptyChecklistEntry={(sectionId, item) =>
          void backspaceEmptyChecklistEntry(sectionId, item)}
        {handleChecklistReorderKeydown}
        {handleNewSectionKeydown}
        {openEditChecklistEntryEditor}
        {pageSectionLabel}
        {removeChecklistItem}
        {cutChecklistSelection}
        {registerPageCutUndo}
        onRemoveBlockEnd={removeBlockAtEnd}
        {saveChecklistLabel}
        {saveHeadingSection}
        {saveSection}
        {scheduleHeadingSave}
        {scheduleSectionSave}
        {setHeadingLevel}
        {toggleChecklist}
        {togglePageReorderMode}
        {updateRichTextReferences}
      />
    {:else}
      <section class="block legacy-block">
        <div class="block-heading">
          <span class="block-heading-icon">🧩</span>
          <span>Document</span>
        </div>
        <p class="muted">
          This document uses the <code>{pageDocumentState.snapshot.shape?.name ?? 'unknown'}</code>
          shape. The page controls above are available for documents with
          the <code>page</code> template.
        </p>
        <div class="legacy-sections">
          {#each Object.entries(pageDocumentState.snapshot.sections) as [section, value] (section)}
            <div class="legacy-section">
              <span class="legacy-section-name">{section}</span>
              <span class="legacy-section-value">{displayValue(value)}</span>
            </div>
          {/each}
        </div>
      </section>
    {/if}
  {/if}
</article>
<PageToc
  {pageId}
  pageName={pageTitleState.titleDraft.value || pageTitle(pageId)}
  onstatechange={(state) => {
    layoutState.tocOpen = state.open
    layoutState.tocAvailable = state.available
  }}
  onopen={(focusKey) => openPageFocus(focusKey, false)}
/>
</div>
{/key}
