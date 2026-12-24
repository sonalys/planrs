<script lang="ts">
  import '@/styles/incoming-share.css'
  import { untrack } from 'svelte'
  import type { CellContext, HeaderContext } from '@tanstack/svelte-table'
  import type { WasmCrdtDocument } from '@/lib/api/wasm'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PageCanvas from './PageCanvas.svelte'
  import PageMap from './PageMap.svelte'
  import PageTableCell from './PageTableCell.svelte'
  import PageTableColumnEditor from './PageTableColumnEditor.svelte'
  import PageTableColumnHeader from './PageTableColumnHeader.svelte'
  import PageTableRowActions from './PageTableRowActions.svelte'
  import PageViewSourceEditor from './PageViewSourceEditor.svelte'
  import ViewCanvas from './ViewCanvas.svelte'
  import ViewMap from './ViewMap.svelte'
  import PageViewTableCell from './PageViewTableCell.svelte'
  import PageSections from '@/lib/components/page/PageSections.svelte'
  import {
    cacheBlobData,
    hasQueuedUpload,
    queuedImageStatus,
    readQueuedImage,
    watchBlobQueue,
  } from '@/lib/api/blobQueue'
  import { blobUrl } from '@/lib/api/client'
  import type { ColumnId, DocumentId } from '@/lib/models/ids'
  import { showError } from '@/lib/app/core/notices.svelte'
  import { refreshCollabSelection } from '@/lib/app/page/presence'
  import type {
    PageSectionEntry,
    TableColumnConfig,
    TableRowConfig,
    TableSectionConfig,
  } from '@/lib/models/types'
  import { setTableBodyEventHandlers } from '@/lib/table/tableBodyEvents'
  import { accessState, checklistItemCanWrite } from '@/lib/app/core/access.svelte'
  import { arrangeState, togglePageReorderMode } from '@/lib/app/page/arrange.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { documentsState } from '@/lib/app/core/documents.svelte'
  import { blockChecklistItems } from '@/lib/app/page/blockChecklists.svelte'
  import {
    addComment,
    blockComments,
    deleteComment,
    editComment,
    toggleCommentDislike,
    toggleCommentLike,
    toggleCommentReaction,
    toggleCommentResolved,
    updateCommentsConfig,
  } from '@/lib/app/page/blockComments.svelte'
  import {
    addPollOption,
    blockPollOptions,
    removePollOption,
    renamePollOption,
    togglePollVote,
    updatePollConfig,
  } from '@/lib/app/page/blockPolls.svelte'
  import {
    addRecurringTask,
    blockRecurringTasks,
    completeRecurringTask,
    nextRecurringOccurrence,
    previewRecurringSchedule,
    removeRecurringTask,
    undoRecurringCompletion,
    updateRecurringTask,
  } from '@/lib/app/page/blockRecurring.svelte'
  import { blockTableConfig } from '@/lib/app/page/blockTables.svelte'
  import { canvasClipboardConfig } from '@/lib/app/canvas/canvas.svelte'
  import { mapClipboardConfig } from '@/lib/app/map/map.svelte'
  import {
    backspaceChecklistEntryStart,
    backspaceEmptyChecklistEntry,
    beginChecklistDraft,
    checklistEntriesState,
    commitChecklistDraft,
    focusAdjacentChecklistEntry,
    handleChecklistDraftEnter,
    indentChecklistDraft,
    navigateChecklistDraft,
    setChecklistDraftLabel,
  } from '@/lib/app/page/checklistEntries.svelte'
  import {
    addChecklistItemAfter,
    checklistItemsState,
    cutChecklistSelection,
    registerPageCutUndo,
    removeChecklistItem,
    toggleChecklist,
  } from '@/lib/app/page/checklistItems.svelte'
  import {
    pasteChecklistEntries,
    pasteChecklistSection,
  } from '@/lib/app/page/checklistPaste'
  import {
    beginChecklistDrag,
    checklistReorderState,
    dragOverChecklistSlot,
    dropChecklistSlot,
    endChecklistDrag,
    handleChecklistReorderKeydown,
    indentChecklistItem,
  } from '@/lib/app/page/checklistReorder.svelte'
  import { fileUploadState } from '@/lib/app/page/fileUpload.svelte'
  import {
    imageUploadState,
    pasteImageFiles,
  } from '@/lib/app/page/imageUpload.svelte'
  import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
  import {
    linkBlockAdded,
    requestLinkBlockPreview,
    setLinkBlockAlign,
    setLinkBlockLayout,
    setLinkBlockLink,
    showLinkBlockAsLink,
  } from '@/lib/app/page/linkBlocks'
  import { linkPreviewPending } from '@/lib/app/page/linkPreviews'
  import { setImageLayout } from '@/lib/app/page/imageBlocks'
  import {
    setEmbedBlockConfig,
    setMathBlockConfig,
  } from '@/lib/app/page/richBlocks'
  import { membersState } from '@/lib/app/workspace/members.svelte'
  import {
    collaborationFor,
    pageDocumentState,
  } from '@/lib/app/page/pageDocument.svelte'
  import {
    addSectionAfter,
    addSectionBefore,
    confirmRemoveSection,
    discardEmptySection,
    focusAdjacentPageSection,
    handleMovedPageBlocks,
    pageSectionLabel,
    pageSectionsState,
    pastePageBlocks,
    pruneEmptyPageSections,
    removeBlockAtEnd,
    removeCoveredSections,
    removeEmptyTextSection,
    saveHeadingSection,
    saveSection,
    scheduleHeadingSave,
    scheduleSectionSave,
    setHeadingLevel,
  } from '@/lib/app/page/pageSections.svelte'
  import {
    loadReferenceTarget,
    referencesState,
    resolveReferencePropertyValue,
    resolveReferenceValue,
    updateRichTextReferences,
  } from '@/lib/app/page/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
    routingState,
  } from '@/lib/app/core/routing.svelte'
  import {
    applyTextSectionCommand,
    availableNewSectionCommands,
    chooseNewSectionCommand,
    commitNewSection,
    handleNewSectionKeydown,
    sectionCommandsState,
  } from '@/lib/app/page/sectionCommands.svelte'
  import {
    beginPageSectionDrag,
    dragOverPageSection,
    dragOverPageSectionBody,
    dropPageSection,
    dropPageSectionBody,
    endPageSectionDrag,
    sectionDragState,
  } from '@/lib/app/page/sectionDrag.svelte'
  import {
    activateTableSection,
    createPageTableCellHandlers,
    tableCellsState,
    tableFeatureSet,
  } from '@/lib/app/page/tableCells.svelte'
  import {
    beginTableColumnDrag,
    dragOverTableColumn,
    dropTableColumn,
    endTableColumnDrag,
    tableColumnsState,
  } from '@/lib/app/page/tableColumns.svelte'
  import { tableDataState } from '@/lib/app/page/tableData.svelte'
  import {
    addTableRow,
    beginTableRowDrag,
    dragOverTableRow,
    dropTableRow,
    endTableRowDrag,
    openTableRowMenu,
    tableRowsState,
  } from '@/lib/app/page/tableRows.svelte'
  import { pageTableSortLookups } from '@/lib/app/page/tableSort.svelte'
  import {
    incomingShareState,
    isIncomingShareSlotPickingOnPage,
    placeIncomingShareAtPageSlot,
  } from '@/lib/app/workspace/incomingShare.svelte'
  import {
    type SharePlacementSlot,
    shareSlotAriaLabel,
  } from '@/lib/models/workspace/incomingShare'
  import {
    discardViewDraft,
    openViewSourceEditor,
    resolveViewTarget,
    viewBlockAdded,
  } from '@/lib/app/page/viewSource.svelte'

  setTableBodyEventHandlers(createPageTableCellHandlers())

  const sharePlacementActive = $derived(isIncomingShareSlotPickingOnPage())

  let prunedCrdt: WasmCrdtDocument | null = null

  $effect(() => {
    const crdt = pageDocumentState.crdt
    const ready =
      crdt !== null &&
      pageDocumentState.initialLoaded &&
      pageDocumentState.socket !== null &&
      pageSectionsState.isTemplatePage &&
      accessState.pageCanWrite &&
      !accessState.pageSnapshotReadOnly &&
      !arrangeState.pageReorderMode
    if (!ready || crdt === prunedCrdt) return
    prunedCrdt = crdt
    untrack(() => {
      void pruneEmptyPageSections()
    })
  })
</script>

{#snippet tableHeaderSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableColumnHeader config={args.config} context={args.context} />
{/snippet}

{#snippet tableRowHandleSnippet(args: {
  sectionId: string
  row: TableRowConfig
  firstColumnId: ColumnId | null
  sorted: boolean
})}
  <PageTableRowActions
    sectionId={args.sectionId}
    row={args.row}
    firstColumnId={args.firstColumnId}
    sorted={args.sorted}
  />
{/snippet}

{#snippet tableCellSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  column?: TableColumnConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableCell
    sectionId={args.sectionId}
    config={args.config}
    column={args.column}
    context={args.context}
  />
{/snippet}

{#snippet viewTableHeaderSnippet(args: {
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableColumnHeader config={args.config} context={args.context} readOnly />
{/snippet}

{#snippet viewTableCellSnippet(args: {
  config: TableSectionConfig
  column?: TableColumnConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageViewTableCell
    config={args.config}
    column={args.column}
    context={args.context}
  />
{/snippet}

{#snippet tableColumnEditorPanel()}<PageTableColumnEditor />{/snippet}

{#snippet viewSourceEditorPanel()}<PageViewSourceEditor />{/snippet}


{#snippet canvasBlock(section: PageSectionEntry)}<PageCanvas {section} />{/snippet}

{#snippet mapBlock(section: PageSectionEntry)}<PageMap {section} />{/snippet}

{#snippet viewCanvasBlock(section: PageSectionEntry, canvas: PageSectionEntry)}
  <ViewCanvas {section} {canvas} />
{/snippet}

{#snippet viewMapBlock(section: PageSectionEntry, mapSection: PageSectionEntry)}
  <ViewMap {section} {mapSection} />
{/snippet}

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

{#snippet shareSlot(slot: SharePlacementSlot)}
  {@const label = shareSlotAriaLabel(slot, (sectionIndex) => {
    const entry = pageSectionsState.pageSections[sectionIndex]
    return entry ? pageSectionLabel(entry) : 'block'
  })}
  <div class="share-slot-row" data-share-slot={slot.insertIndex}>
    <button
      type="button"
      class="share-slot-handle"
      aria-label={label}
      title={label}
      disabled={incomingShareState.placing}
      onclick={() => void placeIncomingShareAtPageSlot(slot.insertIndex)}
    >
      <span class="share-slot-line" aria-hidden="true"></span>
      <span class="share-slot-plus" aria-hidden="true">
        <Icon name="plus" size={14} />
      </span>
      <span class="share-slot-line" aria-hidden="true"></span>
    </button>
  </div>
{/snippet}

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
  sharePlacementMode={sharePlacementActive}
  {shareSlot}
  checklistItemsFor={blockChecklistItems}
  tableConfigFor={blockTableConfig}
  canvasConfigFor={canvasClipboardConfig}
  mapConfigFor={mapClipboardConfig}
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
  {pasteImageFiles}
  imageUploads={imageUploadState.uploading}
  fileUploads={fileUploadState.uploading}
  pollOptionsFor={blockPollOptions}
  onPollVote={togglePollVote}
  onUpdatePollConfig={updatePollConfig}
  onAddPollOption={addPollOption}
  onRenamePollOption={renamePollOption}
  onRemovePollOption={removePollOption}
  onSetMathConfig={setMathBlockConfig}
  onSetEmbedConfig={setEmbedBlockConfig}
  commentsFor={blockComments}
  focusedBlockId={routingState.focusedSectionKey}
  onAddComment={addComment}
  onEditComment={editComment}
  onToggleCommentResolved={toggleCommentResolved}
  onToggleCommentLike={toggleCommentLike}
  onToggleCommentDislike={toggleCommentDislike}
  onToggleCommentReaction={toggleCommentReaction}
  onDeleteComment={deleteComment}
  onUpdateCommentsConfig={updateCommentsConfig}
  recurringTasksFor={blockRecurringTasks}
  recurringWritableUserIds={documentsState.pageWriters}
  {nextRecurringOccurrence}
  {previewRecurringSchedule}
  onAddRecurringTask={addRecurringTask}
  onUpdateRecurringTask={updateRecurringTask}
  onRemoveRecurringTask={removeRecurringTask}
  onCompleteRecurringTask={completeRecurringTask}
  onUndoRecurringCompletion={undoRecurringCompletion}
  {linkPreviewPending}
  networkOnline={connectionState.networkOnline}
  {blobUrl}
  {hasQueuedUpload}
  {readQueuedImage}
  readOfflineOwnedBlob={(id: DocumentId) => workspace.readOwnedCachedBlob(id)}
  {queuedImageStatus}
  {watchBlobQueue}
  onBlobDownloaded={(id: DocumentId, data: Blob) => {
    void cacheBlobData(id, data, { owner: workspace.deviceOwner() })
  }}
  restoreMissingBlob={(id: DocumentId) => {
    const page = routingState.selectedId
    return page ? workspace.restoreMissingBlob(id, page) : Promise.resolve(false)
  }}
  onError={showError}
  onSelectionChange={() => refreshCollabSelection()}
  {requestLinkBlockPreview}
  {showLinkBlockAsLink}
  {setLinkBlockLink}
  {setLinkBlockLayout}
  {setLinkBlockAlign}
  {linkBlockAdded}
  currentDocumentId={routingState.selectedId}
  {viewBlockAdded}
  {setImageLayout}
  checklistIndent={(item, direction, sectionId) =>
    void indentChecklistItem(item, direction, sectionId)}
  checklistPasteSection={pasteChecklistSection}
  {collaborationFor}
  remoteSelections={pageDocumentState.remoteSelections}
  linkOptions={referencesState.linkOptions}
  currentUserSummary={authState.currentUserSummary}
  userDirectory={membersState.userDirectory}
  groups={membersState.groups}
  referenceValues={referencesState.referenceValues}
  {resolveReferenceValue}
  {resolveReferencePropertyValue}
  {openDocumentReference}
  {openUserProfile}
  {loadReferenceTarget}
  {tableHeaderSnippet}
  {tableCellSnippet}
  {tableRowHandleSnippet}
  tableSortLookups={pageTableSortLookups()}
  {activateTableSection}
  {addTableRow}
  openTableRowMenu={(sectionId, rowRef, point) =>
    openTableRowMenu(sectionId, rowRef, { point })}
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
  collabDoc={pageDocumentState.crdt}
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
  {canvasBlock}
  {mapBlock}
  resolveView={resolveViewTarget}
  {viewCanvasBlock}
  {viewMapBlock}
  tableColumnEditor={tableColumnEditorPanel}
  viewSourceEditor={viewSourceEditorPanel}
  {addChecklistItemAfter}
  {beginChecklistDraft}
  {addSectionAfter}
  {addSectionBefore}
  {applyTextSectionCommand}
  {beginChecklistDrag}
  {beginTableColumnDrag}
  {beginTableRowDrag}
  {chooseNewSectionCommand}
  {commitChecklistDraft}
  {setChecklistDraftLabel}
  {commitNewSection}
  {discardEmptySection}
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
  {backspaceChecklistEntryStart}
  backspaceEmptyChecklistEntry={(sectionId, item) =>
    void backspaceEmptyChecklistEntry(sectionId, item)}
  {handleChecklistReorderKeydown}
  {handleNewSectionKeydown}
  {pageSectionLabel}
  {removeChecklistItem}
  {cutChecklistSelection}
  {registerPageCutUndo}
  onMovePageBlocks={handleMovedPageBlocks}
  onRemoveBlockEnd={removeBlockAtEnd}
  {saveHeadingSection}
  {saveSection}
  {scheduleHeadingSave}
  {scheduleSectionSave}
  {setHeadingLevel}
  {toggleChecklist}
  {togglePageReorderMode}
  {updateRichTextReferences}
/>
