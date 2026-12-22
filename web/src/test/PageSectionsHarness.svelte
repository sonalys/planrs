<script lang="ts">
  import type { ComponentProps } from "svelte";
  import CanvasBlock from "@/lib/components/canvas/CanvasBlock.svelte";
  import MapBlock from "@/lib/components/map/MapBlock.svelte";
  import PageSections from "@/lib/components/page/PageSections.svelte";
  import { createDraft } from "@/lib/utils/draft.svelte";
  import type { ChecklistClipboardEntry } from "@/lib/editor/checklistClipboard";
  import type { CanvasChange, CanvasObject } from "@/lib/models/canvas/canvas";
  import type { MapChange, MapObject } from "@/lib/models/map/map";
  import type { ChecklistItemState } from "@/lib/models/page/checklist";
  import type { SectionCommand } from "@/lib/models/page/sectionCommands";
  import type { PageSectionEntry } from "@/lib/models/types";
  import type { SharePlacementSlot } from "@/lib/models/workspace/incomingShare";
  import { focusBlockEnd } from "@/lib/navigation/focusNavigation";
  import { checklistDocument } from "./checklistLabels";
  import {
    focusAdjacentChecklistEntry as focusAdjacentChecklist,
    focusAdjacentPageSection,
  } from "@/lib/navigation/pageSectionFocus";

  interface Props {
    awaitCollaboration?: boolean;
    sections: PageSectionEntry[];
    newSectionAfterKey: string | null;
    commands?: SectionCommand[];
    initialIndex?: number;
    onToggleArrange?: () => void;
    pageCanWrite?: boolean;
    pageReorderMode?: boolean;
    sharePlacementMode?: boolean;
    onShareSlot?: (index: number) => void;
    onShareCanvasPlace?: (sectionId: string, at: { x: number; y: number }) => void;
    onShareMapPlace?: (
      sectionId: string,
      atScreen: { x: number; y: number },
      toStoredRect: (rect: {
        x: number;
        y: number;
        width: number;
        height: number;
      }) => {
        x: number;
        y: number;
        width: number;
        height: number;
        ref_zoom: number;
      },
      zoom: number,
    ) => void;
    onDiscardViewDraft?: (sectionId: string) => void;
    onRemoveEmptyTextSection?: (sectionId: string) => void;
    onRemoveCoveredSections?: ComponentProps<
      typeof PageSections
    >["removeCoveredSections"];
    onCutChecklistSelection?: (removed: ChecklistItemState[]) => void;
    onRegisterPageCutUndo?: (undo: () => void) => void;
    onActivateTable?: (sectionId: string) => void;
    onRemoveBlockEnd?: (sectionId: string) => void;
    onAddSectionAfter?: (sectionId: string) => void;
    onAddSectionBefore?: (sectionId: string) => void;
    checklistItems?: ChecklistItemState[];
    checklistSupported?: boolean;
    tableRowDrag?: ComponentProps<typeof PageSections>["tableRowDrag"];
    tableRowDragSection?: ComponentProps<
      typeof PageSections
    >["tableRowDragSection"];
    tableRowDrop?: ComponentProps<typeof PageSections>["tableRowDrop"];
    collabDoc?: ComponentProps<typeof PageSections>["collabDoc"];
    collaborationFor?: ComponentProps<typeof PageSections>["collaborationFor"];
    onScheduleSectionSave?: (id: string, html: string) => void;
    onScheduleHeadingSave?: (id: string, value: string) => void;
    onPasteChecklistSection?: (
      sectionId: string,
      entries: ChecklistClipboardEntry[],
    ) => void;
    onOpenViewSource?: (sectionId: string) => void;
    onToggleChecklist?: (item: ChecklistItemState) => void;

    flowRevision?: number;

    checklistItemsFor?: (sectionId: string) => ChecklistItemState[];

    tableConfigFor?: ComponentProps<typeof PageSections>["tableConfigFor"];
    tableCellSnippet?: ComponentProps<typeof PageSections>["tableCellSnippet"];
    tableHeaderSnippet?: ComponentProps<
      typeof PageSections
    >["tableHeaderSnippet"];
    viewTableCellSnippet?: ComponentProps<
      typeof PageSections
    >["viewTableCellSnippet"];
    viewTableHeaderSnippet?: ComponentProps<
      typeof PageSections
    >["viewTableHeaderSnippet"];
    onPastePageBlocks?: ComponentProps<typeof PageSections>["pastePageBlocks"];
    viewTableConfigs?: ComponentProps<typeof PageSections>["viewTableConfigs"];
    viewTableStatuses?: ComponentProps<
      typeof PageSections
    >["viewTableStatuses"];

    resolveView?: ComponentProps<typeof PageSections>["resolveView"];

    editorCommands?: readonly SectionCommand[];
    onTextSectionCommand?: ComponentProps<
      typeof PageSections
    >["applyTextSectionCommand"];
    onPasteImageFiles?: ComponentProps<typeof PageSections>["pasteImageFiles"];
    imageUploads?: number;

    realCanvas?: boolean;

    canvasObjects?: CanvasObject[];
    onCanvasChange?: (changes: CanvasChange[]) => void;

    mapObjects?: MapObject[];
    onMapChange?: (changes: MapChange[]) => void;

    linkPreviewPending?: ComponentProps<
      typeof PageSections
    >["linkPreviewPending"];
    onRequestLinkBlockPreview?: ComponentProps<
      typeof PageSections
    >["requestLinkBlockPreview"];
    onShowLinkBlockAsLink?: ComponentProps<
      typeof PageSections
    >["showLinkBlockAsLink"];
    onSetLinkBlockLayout?: ComponentProps<
      typeof PageSections
    >["setLinkBlockLayout"];
    onSetLinkBlockAlign?: ComponentProps<
      typeof PageSections
    >["setLinkBlockAlign"];
    onLinkBlockAdded?: ComponentProps<typeof PageSections>["linkBlockAdded"];
    currentDocumentId?: ComponentProps<typeof PageSections>["currentDocumentId"];
    onViewBlockAdded?: ComponentProps<typeof PageSections>["viewBlockAdded"];
    linkOptions?: ComponentProps<typeof PageSections>["linkOptions"];
    loadReferenceTarget?: ComponentProps<
      typeof PageSections
    >["loadReferenceTarget"];

    onSetImageLayout?: ComponentProps<typeof PageSections>["setImageLayout"];
    networkOnline?: ComponentProps<typeof PageSections>["networkOnline"];
    pollOptionsFor?: ComponentProps<typeof PageSections>["pollOptionsFor"];
    commentsFor?: ComponentProps<typeof PageSections>["commentsFor"];
    onAddComment?: ComponentProps<typeof PageSections>["onAddComment"];
    recurringTasksFor?: ComponentProps<
      typeof PageSections
    >["recurringTasksFor"];
    onAddRecurringTask?: ComponentProps<
      typeof PageSections
    >["onAddRecurringTask"];
    onNewSectionKeydown?: ComponentProps<
      typeof PageSections
    >["handleNewSectionKeydown"];
    blobUrl?: ComponentProps<typeof PageSections>["blobUrl"];
    readQueuedImage?: ComponentProps<typeof PageSections>["readQueuedImage"];
    queuedImageStatus?: ComponentProps<
      typeof PageSections
    >["queuedImageStatus"];
    watchBlobQueue?: ComponentProps<typeof PageSections>["watchBlobQueue"];
  }

  let {
    awaitCollaboration = false,
    sections,
    newSectionAfterKey,
    commands = [],
    initialIndex = 0,
    onToggleArrange,
    pageCanWrite = true,
    pageReorderMode = false,
    sharePlacementMode = false,
    onShareSlot,
    onShareCanvasPlace,
    onShareMapPlace,
    onDiscardViewDraft,
    onRemoveEmptyTextSection,
    onRemoveCoveredSections,
    onCutChecklistSelection,
    onRegisterPageCutUndo,
    onActivateTable,
    onRemoveBlockEnd,
    onAddSectionAfter,
    onAddSectionBefore,
    checklistItems = [],
    checklistSupported = false,
    tableRowDrag = null,
    tableRowDragSection = null,
    tableRowDrop = null,
    collabDoc = null,
    collaborationFor = pageCollaborationFor,
    onScheduleSectionSave,
    onScheduleHeadingSave,
    onPasteChecklistSection,
    onOpenViewSource,
    onToggleChecklist,
    flowRevision = 0,
    checklistItemsFor,
    tableConfigFor,
    tableCellSnippet,
    tableHeaderSnippet,
    viewTableCellSnippet,
    viewTableHeaderSnippet,
    onPastePageBlocks,
    viewTableConfigs = {},
    viewTableStatuses = {},
    resolveView = () => ({ status: "loading" }),
    editorCommands = [],
    onTextSectionCommand,
    onPasteImageFiles,
    imageUploads = 0,
    realCanvas = false,
    canvasObjects = [],
    onCanvasChange,
    mapObjects = [],
    onMapChange,
    linkPreviewPending,
    onRequestLinkBlockPreview,
    onShowLinkBlockAsLink,
    onSetLinkBlockLayout,
    onSetLinkBlockAlign,
    onLinkBlockAdded,
    currentDocumentId = null,
    onViewBlockAdded,
    linkOptions = [],
    loadReferenceTarget,
    onSetImageLayout,
    networkOnline,
    pollOptionsFor,
    commentsFor,
    onAddComment,
    recurringTasksFor,
    onAddRecurringTask,
    onNewSectionKeydown,
    blobUrl,
    readQueuedImage,
    queuedImageStatus,
    watchBlobQueue,
  }: Props = $props();
  const checklistPage = checklistDocument();
  $effect.pre(() => {
    checklistPage.label(checklistItems);
  });
  function pageCollaborationFor(section: string) {
    return section.startsWith("checklist:")
      ? checklistPage.collaborationFor(section)
      : (undefined as never);
  }
  // svelte-ignore state_referenced_locally
  let newSectionMenuIndex = $state(initialIndex);
  const newSectionDraft = createDraft("/");
  const sectionDrafts = createDraft<Record<string, string>>({});
  const headingDrafts = createDraft<Record<string, string>>({});

  type PageSectionsProps = ComponentProps<typeof PageSections>;
  type HarnessProps = Omit<
    PageSectionsProps,
    | "newSectionMenuIndex"
    | "flowRevision"
    | "viewTableConfigs"
    | "viewTableStatuses"
    | "resolveView"
    | "dropzone"
    | "tableColumnEditor"
    | "viewSourceEditor"
  >;

  // svelte-ignore state_referenced_locally
  const pageProps: HarnessProps = {
    pageSections: sections,
    viewTableErrors: {},
    viewTableHeaderSnippet: (viewTableHeaderSnippet ?? (() => {})) as never,
    viewTableCellSnippet: (viewTableCellSnippet ?? (() => {})) as never,
    discardViewDraft: (id) => onDiscardViewDraft?.(id),
    pageCanWrite,
    pageReorderMode,
    arrangeActiveSection: null,
    arrangeActiveEntry: null,
    arrangeSelection: [],
    checklistItemsFor: (sectionId) =>
      checklistItemsFor?.(sectionId) ?? checklistItems,
    tableConfigFor: (sectionId) =>
      tableConfigFor?.(sectionId) ?? { columns: [], rows: [] },
    pastePageBlocks: (sectionId, blocks, replaceEmpty, insert) =>
      onPastePageBlocks?.(sectionId, blocks, replaceEmpty, insert),
    onRemoveBlockEnd: (id) => onRemoveBlockEnd?.(id),
    checklistDraft: null,
    checklistDraftIndent: () => {},
    checklistSupported,
    checklistLabelName: "Label",
    checklistDragKey: null,
    checklistDrop: null,
    checklistDragSection: null,
    checklistItemCanWrite: () => true,
    checklistPasteEntries: () => {},
    checklistIndent: () => {},
    checklistPasteSection: (sectionId, entries) =>
      onPasteChecklistSection?.(sectionId, entries),
    collaborationFor,
    remoteSelections: {},
    linkOptions,
    currentUserSummary: null as never,
    userDirectory: [],
    referenceValues: {},
    resolveReferenceValue: async () => "",
    resolveReferencePropertyValue: async () => "",
    openDocumentReference: async () => {},
    openUserProfile: () => {},
    loadReferenceTarget:
      loadReferenceTarget ??
      (async () => ({
        properties: [],
        sections: [],
      })),
    tableHeaderSnippet: (tableHeaderSnippet ?? (() => {})) as never,
    tableCellSnippet: (tableCellSnippet ?? (() => {})) as never,
    tableRowHandleSnippet: undefined,
    activateTableSection: (id) => onActivateTable?.(id),
    tableColumnDrag: null,
    tableColumnDrop: null,
    tableRowDrag: tableRowDrag,
    tableRowDragSection: tableRowDragSection,
    tableRowDrop: tableRowDrop,
    tableCellEdit: null,
    newSectionAfterKey,
    newSectionDraft,
    pageSectionDragKeys: [],
    beginPageSectionDrag: () => {},
    endPageSectionDrag: () => {},
    sectionDrafts,
    headingDrafts,
    collabDoc,
    editorSectionCommands: editorCommands,
    availableNewSectionCommands: () => commands,
    addChecklistItemAfter: () => {},
    addSectionAfter: async (id) => {
      onAddSectionAfter?.(id);
    },
    addSectionBefore: async (id) => {
      onAddSectionBefore?.(id);
    },
    applyTextSectionCommand: (sectionId, commandId, html, insert) =>
      onTextSectionCommand?.(sectionId, commandId, html, insert),
    pasteImageFiles: onPasteImageFiles,
    linkPreviewPending,
    requestLinkBlockPreview: onRequestLinkBlockPreview,
    showLinkBlockAsLink: onShowLinkBlockAsLink,
    setLinkBlockLayout: onSetLinkBlockLayout,
    setLinkBlockAlign: onSetLinkBlockAlign,
    linkBlockAdded: onLinkBlockAdded,
    currentDocumentId,
    viewBlockAdded: onViewBlockAdded,
    setImageLayout: onSetImageLayout,
    beginChecklistDrag: () => {},
    beginTableColumnDrag: () => {},
    beginTableRowDrag: () => {},
    chooseNewSectionCommand: () => {},
    commitChecklistDraft: async () => {},
    setChecklistDraftLabel: () => {},
    commitNewSection: async () => {},
    removeEmptyTextSection: (id) => onRemoveEmptyTextSection?.(id),
    removeCoveredSections: (covered, options) =>
      options
        ? onRemoveCoveredSections?.(covered, options)
        : onRemoveCoveredSections?.(covered),
    dragOverChecklistSlot: () => {},
    dragOverTableColumn: () => {},
    dragOverTableRow: () => {},
    dropChecklistSlot: () => {},
    dropTableColumn: () => {},
    dropTableRow: () => {},
    endChecklistDrag: () => {},
    endTableColumnDrag: () => {},
    endTableRowDrag: () => {},
    focusAdjacentChecklistEntry: (item, direction, sectionId, axis) =>
      focusAdjacentChecklist({
        sections,
        sectionId,
        items: checklistItemsFor?.(sectionId) ?? checklistItems,
        itemKey: item.key,
        direction,
        axis,
      }),
    focusAdjacentPageSection: (id, direction, options) =>
      focusAdjacentPageSection(
        sections,
        id,
        direction,
        typeof options === "boolean" ? { blocksOnly: options } : options,
      ),
    handleChecklistDraftEnter: () => undefined,
    handleChecklistReorderKeydown: () => {},
    handleNewSectionKeydown: (event) => onNewSectionKeydown?.(event),
    navigateChecklistDraft: () => {},
    pageSectionLabel: (section) =>
      typeof section === "string" ? section : section.id,
    removeChecklistItem: async () => {},
    cutChecklistSelection: (removed) => onCutChecklistSelection?.(removed),
    registerPageCutUndo: (undo) => onRegisterPageCutUndo?.(undo),
    saveHeadingSection: () => {},
    saveSection: () => {},
    scheduleHeadingSave: (id, value) => onScheduleHeadingSave?.(id, value),
    scheduleSectionSave: (id, html) => onScheduleSectionSave?.(id, html),
    setHeadingLevel: async () => {},
    toggleChecklist: async (item) => onToggleChecklist?.(item),
    togglePageReorderMode: onToggleArrange ?? (() => {}),
    openViewSourceEditor: (id) => onOpenViewSource?.(id),
    confirmRemoveSection: () => {},
    dragOverPageSectionBody: () => {},
    dropPageSectionBody: () => {},
    updateRichTextReferences: () => {},
  };

  let canvasRef = $state<CanvasBlock | null>(null);

  export function getCanvasViewport() {
    return canvasRef?.getViewport() ?? null;
  }
</script>

{#snippet dropzone(_index: number)}{/snippet}
{#snippet shareSlot(slot: SharePlacementSlot)}
  <button
    type="button"
    data-share-slot={slot.insertIndex}
    onclick={() => onShareSlot?.(slot.insertIndex)}
  >
    Place at {slot.insertIndex}
  </button>
{/snippet}
{#snippet tableColumnEditor()}{/snippet}
{#snippet viewSourceEditor()}{/snippet}
{#snippet canvasBlock(section: PageSectionEntry)}
  <CanvasBlock
    bind:this={canvasRef}
    sectionId={section.id}
    objects={canvasObjects}
    height={240}
    canWrite={pageCanWrite}
    oncreate={async () => null}
    onchange={(changes) => onCanvasChange?.(changes)}
    onremove={() => {}}
    onduplicate={async () => []}
    onlayer={() => {}}
    onheight={() => {}}
    onlink={() => {}}
    onunlink={() => {}}
    onexit={(direction, sideways) =>
      focusAdjacentPageSection(sections, section.id, direction, {
        blocksOnly: sideways,
        columnX: null,
      })}
    onblockend={() => focusBlockEnd(section.id, 1)}
    sharePlacementActive={sharePlacementMode}
    onshareplace={(at) => onShareCanvasPlace?.(section.id, at)}
  />
{/snippet}
{#snippet mapBlock(section: PageSectionEntry)}
  <MapBlock
    sectionId={section.id}
    objects={mapObjects}
    height={section.height ?? 320}
    canWrite={pageCanWrite && !pageReorderMode}
    networkOnline={networkOnline ?? true}
    onchange={(changes) => onMapChange?.(changes)}
    onexit={(direction, sideways) =>
      focusAdjacentPageSection(sections, section.id, direction, {
        blocksOnly: sideways,
        columnX: null,
      })}
    onblockend={() => focusBlockEnd(section.id, 1)}
    sharePlacementActive={sharePlacementMode}
    onshareplace={(atScreen, toStoredRect, zoom) =>
      onShareMapPlace?.(section.id, atScreen, toStoredRect, zoom)}
  />
{/snippet}
{#snippet viewCanvasBlock(section: PageSectionEntry, _canvas: PageSectionEntry)}
  <CanvasBlock
    bind:this={canvasRef}
    sectionId={section.id}
    objects={canvasObjects}
    height={240}
    canWrite={false}
    inView
    oncreate={async () => null}
    onchange={() => {}}
    onremove={() => {}}
    onduplicate={async () => []}
    onlayer={() => {}}
    onheight={() => {}}
    onlink={() => {}}
    onunlink={() => {}}
    onexit={(direction, sideways) =>
      focusAdjacentPageSection(sections, section.id, direction, {
        blocksOnly: sideways,
        columnX: null,
      })}
    onblockend={() => focusBlockEnd(section.id, 1)}
  />
{/snippet}

{#snippet viewMapBlock(section: PageSectionEntry, _map: PageSectionEntry)}
  <MapBlock
    sectionId={section.id}
    objects={mapObjects}
    height={section.height ?? 240}
    canWrite={false}
    networkOnline={networkOnline ?? true}
    onchange={() => {}}
    onexit={(direction, sideways) =>
      focusAdjacentPageSection(sections, section.id, direction, {
        blocksOnly: sideways,
        columnX: null,
      })}
    onblockend={() => focusBlockEnd(section.id, 1)}
  />
{/snippet}

<PageSections
  {...pageProps}
  {awaitCollaboration}
  {pageReorderMode}
  {sharePlacementMode}
  shareSlot={sharePlacementMode ? shareSlot : undefined}
  pageSections={sections}
  {flowRevision}
  {viewTableConfigs}
  {viewTableStatuses}
  {resolveView}
  {imageUploads}
  {networkOnline}
  {pollOptionsFor}
  {commentsFor}
  {onAddComment}
  {recurringTasksFor}
  {onAddRecurringTask}
  {blobUrl}
  {readQueuedImage}
  {queuedImageStatus}
  {watchBlobQueue}
  bind:newSectionMenuIndex
  {dropzone}
  {tableColumnEditor}
  {viewSourceEditor}
  canvasBlock={realCanvas ? canvasBlock : undefined}
  {mapBlock}
  viewCanvasBlock={realCanvas ? viewCanvasBlock : undefined}
  {viewMapBlock}
/>

<p data-testid="index">{newSectionMenuIndex}</p>
