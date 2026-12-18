<script lang="ts">
  import type { CellContext } from "@tanstack/svelte-table";
  import RemoteTextSelection from "@/lib/components/editor/RemoteTextSelection.svelte";
  import PropertyValueDisplay from "@/lib/components/properties/PropertyValueDisplay.svelte";
  import PropertyValueEditor from "@/lib/components/properties/PropertyValueEditor.svelte";
  import type { DocumentId } from "@/lib/models/ids";
  import {
    defaultTablePropertyValue,
    isTextualColumnType,
    propertyEntry,
    tableColumnType,
  } from "@/lib/models/page/properties";
  import type {
    TableColumnConfig,
    TableRowConfig,
    TableSectionConfig,
  } from "@/lib/models/types";
  import { getTableBodyEventHandlers } from "@/lib/table/tableBodyEvents";
  import { focusTableCellEditorOnMount } from "@/lib/navigation/focusNavigation";
  import {
    cellEditorMinWidth,
    floatCellEditor,
  } from "@/lib/table/cellEditorSurface";
  import {
    tableCellDisplayEmpty,
    tableCellKey,
    tableCellSelectionText,
    tableCellValueForColumn,
  } from "@/lib/table/tableCells";
  import {
    accessState,
    referenceDisplayAccess,
  } from "@/lib/app/core/access.svelte";
  import {
    linkPreviewKey,
    linkPreviewPending,
  } from "@/lib/app/page/linkPreviews";
  import { pageDocumentState } from "@/lib/app/page/pageDocument.svelte";
  import { pagePropertiesState } from "@/lib/app/page/pageProperties.svelte";
  import {
    loadReferenceTarget,
    referencesState,
  } from "@/lib/app/page/references.svelte";
  import {
    openDocumentReference,
    openUserProfile,
    routingState,
  } from "@/lib/app/core/routing.svelte";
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
    tableCellsState,
    tableFeatureSet,
  } from "@/lib/app/page/tableCells.svelte";

  let {
    sectionId,
    config,
    column: columnProp,
    context,
  }: {
    sectionId: string;
    config: TableSectionConfig;
    column?: TableColumnConfig;
    context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>;
  } = $props();

  const delegatedBody = getTableBodyEventHandlers() !== null;
  const currentRow = () => context.row.original;
  const currentColumn = () =>
    columnProp ?? config.columns.find((entry) => entry.id === context.column.id);

  function handleOpenDocument(
    id: DocumentId,
    section?: string | null,
    property?: string | null,
  ): void {
    void openDocumentReference(id, section, property);
  }

  const row = $derived(currentRow());
  const column = $derived(currentColumn());
  const cellValue = $derived(column ? row.cells[column.id] : undefined);
</script>

{#if column}
  {@const cellRedacted = tableCellRedactedValue(cellValue)}
  {@const cellSelectionKey = tableCellKey(row.id, column.id)}
  {@const cellSelections = cellRedacted
    ? []
    : (pageDocumentState.remoteSelections[cellSelectionKey] ?? [])}
  {@const cellFocusUsers =
    pageDocumentState.remoteCellFocus[cellSelectionKey] ?? []}
  {@const cellReferenceColor =
    cellSelections.find(
      (selection) =>
        selection.references.length > 0 && selection.ranges.length === 0,
    )?.color ?? null}
  {@const cellSelectionText =
    cellSelections.length > 0
      ? tableCellSelectionText(cellValue, {
          documents: pagePropertiesState.propertyDocumentOptions,
          users: pagePropertiesState.propertyUserOptions,
        })
      : null}
  {@const canWrite = tableCellCanWrite(sectionId)}
  {@const editing =
    canWrite &&
    tableCellsState.tableCellEdit?.sectionId === sectionId &&
    tableCellsState.tableCellEdit.rowRef === row.id &&
    tableCellsState.tableCellEdit.columnId === column.id}
  {@const cellTypeMismatch =
    !cellRedacted &&
    cellValue !== undefined &&
    cellValue !== null &&
    tableCellValueForColumn(cellValue, column.type).mismatch}
  {@const cellDisplayValue =
    cellValue === undefined && canWrite && column.type === "boolean"
      ? defaultTablePropertyValue(column.type)
      : cellValue}
  {@const cellEmpty = tableCellDisplayEmpty(cellDisplayValue)}
  {@const cellDisplayEntry = cellEmpty ? null : propertyEntry(cellDisplayValue)}
  {@const cellNoWrap =
    isTextualColumnType(column.type) && column.wrap === false}
  {@const cellShowsLink =
    !cellRedacted &&
    cellDisplayEntry !== null &&
    (cellDisplayEntry.type === "reference" || cellDisplayEntry.type === "url")}
  {@const pageId = routingState.selectedId}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="table-cell"
    class:is-editing={editing}
    class:no-wrap={cellNoWrap}
    class:read-only={!accessState.pageCanWrite}
    class:is-redacted={cellRedacted}
    class:remote-cell-focus={cellFocusUsers.length > 0}
    class:remote-selection-tint={cellReferenceColor !== null}
    class:type-mismatch={cellTypeMismatch}
    title={cellTypeMismatch
      ? `This value is not a valid ${tableColumnType(column.type)}. Edit the cell to replace it.`
      : canWrite && cellShowsLink
        ? "Click link again to open, or click outside link to edit"
        : undefined}
    data-table-cell={cellSelectionKey}
    data-table-section-id={sectionId}
    data-table-row-ref={row.id}
    data-table-column-id={column.id}
    data-selection-key={cellSelectionKey}
    data-selection-private="true"
    style:--cell-focus-color={cellFocusUsers[0]?.color}
    style:--remote-selection-color={cellReferenceColor ?? undefined}
    role={accessState.pageCanWrite && !editing ? "button" : undefined}
    tabindex={editing ? -1 : 0}
    onpointerdown={delegatedBody ? undefined : handleTableCellPointerDown}
    onclickcapture={delegatedBody
      ? undefined
      : (event) => {
          const targetColumn = currentColumn();
          if (!targetColumn) return;
          const targetRow = currentRow();
          const isEditing =
            tableCellCanWrite(sectionId) &&
            tableCellsState.tableCellEdit?.sectionId === sectionId &&
            tableCellsState.tableCellEdit.rowRef === targetRow.id &&
            tableCellsState.tableCellEdit.columnId === targetColumn.id;
          handleTableCellClickCapture(
            event,
            targetRow.id,
            targetColumn,
            isEditing,
            sectionId,
          );
        }}
    onclick={delegatedBody
      ? undefined
      : (event) => {
          const targetColumn = currentColumn();
          if (!targetColumn) return;
          const targetRow = currentRow();
          const isEditing =
            tableCellCanWrite(sectionId) &&
            tableCellsState.tableCellEdit?.sectionId === sectionId &&
            tableCellsState.tableCellEdit.rowRef === targetRow.id &&
            tableCellsState.tableCellEdit.columnId === targetColumn.id;
          handleTableCellClick(
            event,
            targetRow.id,
            targetColumn,
            isEditing,
            false,
            sectionId,
          );
        }}
    onkeydown={delegatedBody
      ? undefined
      : (event) => {
          const targetColumn = currentColumn();
          if (!targetColumn) return;
          const targetRow = currentRow();
          const isEditing =
            tableCellCanWrite(sectionId) &&
            tableCellsState.tableCellEdit?.sectionId === sectionId &&
            tableCellsState.tableCellEdit.rowRef === targetRow.id &&
            tableCellsState.tableCellEdit.columnId === targetColumn.id;
          if (isEditing) return;
          handleTableCellKeydown(event, targetRow.id, targetColumn, sectionId);
        }}
  >
    {#if cellSelections.length > 0}
      <RemoteTextSelection
        text={cellSelectionText ?? ""}
        selections={cellSelections}
        fallback="chip"
        mode={cellSelectionText === null ? "chip" : "both"}
      />
    {/if}
    {#if cellEmpty && !cellRedacted}
      <span class="muted">—</span>
    {:else}
      <PropertyValueDisplay
        value={cellDisplayValue}
        documents={pagePropertiesState.displayDocumentOptions}
        users={pagePropertiesState.propertyUserOptions}
        referenceValues={referencesState.displayReferenceValues}
        referenceAccess={referenceDisplayAccess}
        booleanLabel={column.name}
        linkLoading={pageId !== null &&
          linkPreviewPending(linkPreviewKey(pageId, cellSelectionKey))}
        onToggleBoolean={canWrite
          ? (next) => {
              const targetColumn = currentColumn();
              if (!targetColumn) return;
              saveTableCell(
                currentRow().id,
                targetColumn,
                { type: "boolean", value: next },
                sectionId,
              );
            }
          : undefined}
        onOpenDocument={handleOpenDocument}
        onOpenUser={openUserProfile}
      />
    {/if}
    {#if editing}
      {@const pendingEdit = tableCellSaves.pending(cellSelectionKey)}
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
          if (!event.currentTarget.isConnected) return;
          if (!tableCellsState.tableCellEdit) return;
          if (
            event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            return;
          }
          if (tableCellDraftInvalid()) return;
          finishTableCellEdit();
        }}
        onkeydown={(event) => {
          const targetColumn = currentColumn();
          if (!targetColumn) return;
          handleTableCellEditorKeydown(
            event,
            currentRow().id,
            targetColumn,
            sectionId,
          );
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
                  : "",
            };
          }}
          loadReferenceTarget={(id) => loadReferenceTarget(id as DocumentId)}
          onNavigate={(direction) => {
            const targetColumn = currentColumn();
            if (!targetColumn) return;
            focusAdjacentTableCell(
              currentRow().id,
              targetColumn,
              direction,
              sectionId,
            );
          }}
          onchange={(next) => {
            const targetColumn = currentColumn();
            if (!targetColumn) return;
            const targetRow = currentRow();
            const key = tableCellKey(targetRow.id, targetColumn.id);
            void tableCellSaves.save(key, next, async (value) => {
              saveTableCell(targetRow.id, targetColumn, value, sectionId);
            });
          }}
        />
      </div>
    {/if}
  </div>
{/if}
