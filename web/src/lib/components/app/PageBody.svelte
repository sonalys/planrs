<script lang="ts">
  import type { CellContext, HeaderContext } from '@tanstack/svelte-table'
  import PageCanvas from './PageCanvas.svelte'
  import PageChecklistEntryEditor from './PageChecklistEntryEditor.svelte'
  import PageTableAddColumn from './PageTableAddColumn.svelte'
  import PageTableCell from './PageTableCell.svelte'
  import PageTableCellSetup from './PageTableCellSetup.svelte'
  import PageTableColumnEditor from './PageTableColumnEditor.svelte'
  import PageTableColumnHeader from './PageTableColumnHeader.svelte'
  import PageTableRowActions from './PageTableRowActions.svelte'
  import PageViewSourceEditor from './PageViewSourceEditor.svelte'
  import ViewCanvas from './ViewCanvas.svelte'
  import PageViewTableCell from './PageViewTableCell.svelte'
  import PageSections from '@/lib/components/page/PageSections.svelte'
  import type {
    PageSectionEntry,
    TableRowConfig,
    TableSectionConfig,
  } from '@/lib/models/types'
  import {
    accessState,
    checklistItemCanWrite,
    checklistSourceCanWrite,
  } from '@/lib/app/access.svelte'
  import { arrangeState, togglePageReorderMode } from '@/lib/app/arrange.svelte'
  import { authState } from '@/lib/app/auth.svelte'
  import { blockChecklistItems } from '@/lib/app/blockChecklists.svelte'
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
    openEditChecklistEntryEditor,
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
  import {
    imageUploadState,
    pasteImageFiles,
  } from '@/lib/app/imageUpload.svelte'
  import { connectionState } from '@/lib/app/connection.svelte'
  import {
    linkBlockAdded,
    requestLinkBlockPreview,
    setLinkBlockAlign,
    setLinkBlockLayout,
    showLinkBlockAsLink,
  } from '@/lib/app/linkBlocks.svelte'
  import { linkPreviewPending } from '@/lib/app/linkPreviews.svelte'
  import { setImageLayout } from '@/lib/app/imageBlocks.svelte'
  import { membersState } from '@/lib/app/members.svelte'
  import {
    collaborationFor,
    pageDocumentState,
  } from '@/lib/app/pageDocument.svelte'
  import {
    addSectionAfter,
    addSectionBefore,
    confirmRemoveSection,
    focusAdjacentPageSection,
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
    loadReferenceTarget,
    referencesState,
    resolveReferencePropertyValue,
    resolveReferenceValue,
    updateRichTextReferences,
  } from '@/lib/app/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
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
    tableCellsState,
    tableFeatureSet,
  } from '@/lib/app/tableCells.svelte'
  import {
    beginTableColumnDrag,
    dragOverTableColumn,
    dropTableColumn,
    endTableColumnDrag,
    tableColumnsState,
  } from '@/lib/app/tableColumns.svelte'
  import { tableDataState } from '@/lib/app/tableData.svelte'
  import {
    addTableRow,
    beginTableRowDrag,
    dragOverTableRow,
    dropTableRow,
    endTableRowDrag,
    tableRowsState,
  } from '@/lib/app/tableRows.svelte'
  import {
    discardViewDraft,
    openViewSourceEditor,
    resolveViewTarget,
  } from '@/lib/app/viewSource.svelte'
</script>

{#snippet tableHeaderSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableColumnHeader config={args.config} context={args.context} />
{/snippet}

{#snippet tableToolsHeaderSnippet(args: { sectionId: string })}
  <PageTableAddColumn sectionId={args.sectionId} />
{/snippet}

{#snippet tableActionsSnippet(args: {
  sectionId: string
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableRowActions context={args.context} />
{/snippet}

{#snippet tableCellSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableCell
    sectionId={args.sectionId}
    config={args.config}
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
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageViewTableCell config={args.config} context={args.context} />
{/snippet}

{#snippet tableColumnEditorPanel()}<PageTableColumnEditor />{/snippet}

{#snippet tableCellSetupPanel()}<PageTableCellSetup />{/snippet}

{#snippet viewSourceEditorPanel()}<PageViewSourceEditor />{/snippet}

{#snippet checklistEntryEditorPanel()}<PageChecklistEntryEditor />{/snippet}

{#snippet canvasBlock(section: PageSectionEntry)}<PageCanvas {section} />{/snippet}

{#snippet viewCanvasBlock(section: PageSectionEntry, canvas: PageSectionEntry)}
  <ViewCanvas {section} {canvas} />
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
  {pasteImageFiles}
  imageUploads={imageUploadState.uploading}
  {linkPreviewPending}
  networkOnline={connectionState.networkOnline}
  {requestLinkBlockPreview}
  {showLinkBlockAsLink}
  {setLinkBlockLayout}
  {setLinkBlockAlign}
  {linkBlockAdded}
  {setImageLayout}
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
  {canvasBlock}
  resolveView={resolveViewTarget}
  {viewCanvasBlock}
  tableColumnEditor={tableColumnEditorPanel}
  tableCellSetup={tableCellSetupPanel}
  viewSourceEditor={viewSourceEditorPanel}
  checklistEntryEditor={checklistEntryEditorState.checklistEntryEditor}
  checklistEntryEditorPanel={checklistEntryEditorPanel}
  {addChecklistItemAfter}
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
