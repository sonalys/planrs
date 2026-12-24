<script lang="ts">
  import type { ComponentProps, Snippet } from "svelte";
  import { mount, onDestroy, onMount, unmount, untrack } from "svelte";
  import type { WasmCrdtDocument } from "@/lib/api/wasm";
  import type { NewPageBlock } from "@/lib/collab/pageBlocks";
  import { PAGE_BODY_ROOT } from "@/lib/collab/pageBody";
  import type ChecklistBlock from "@/lib/components/checklist/ChecklistBlock.svelte";
  import { loadRichTextEditor } from "@/lib/components/editor/lazyRichTextEditor.svelte";
  import type LinkedTableView from "@/lib/components/table/LinkedTableView.svelte";
  import type LocalTableView from "@/lib/components/table/LocalTableView.svelte";
  import type TableBlock from "@/lib/components/table/TableBlock.svelte";
  import {
    clearBlockCaret,
    hideBlockCaret,
    refuseBlockCaretInput,
    showBlockCaret,
  } from "@/lib/editor/blockCaret";
  import type { ChecklistClipboardEntry } from "@/lib/editor/checklistClipboard";
  import { registerClipboardOwner } from "@/lib/editor/clipboardCommands";
  import { createPageBlockCaretNav } from "@/lib/editor/pageBlockCaretNav";
  import { createPageBlockClipboard } from "@/lib/editor/pageBlockClipboard";
  import type {
    CanvasClipboardConfig,
    MapClipboardConfig,
    PageClipboardBlock,
  } from "@/lib/editor/pageClipboard";
  import { createPageFileDrop } from "@/lib/editor/pageFileDrop";
  import {
    createPageSelectionBridge,
    isOpaqueSection,
  } from "@/lib/editor/pageSelectionBridge";
  import type { RichTextSelectionHandle } from "@/lib/editor/richTextSelection";
  import { isBlankTextOrHeadingSection } from "@/lib/editor/sectionContent";
  import type {
    FlowSectionInput,
    SerializedFlowSection,
  } from "@/lib/editor/virtualSections";
  import type {
    SchedulePreview,
    ScheduleTrigger,
  } from "@/lib/models/automations/automations";
  import type {
    ColumnId,
    DocumentId,
    SectionId,
    TableRowKey,
    UserId,
  } from "@/lib/models/ids";
  import type { ChecklistItemState } from "@/lib/models/page/checklist";
  import type {
    CommentEntryState,
    CommentsBlockConfig,
  } from "@/lib/models/page/comments";
  import type { EmbedBlockConfig } from "@/lib/models/page/embed";
  import {
    type BlobQueueEvent,
    defaultBlobUrl,
    type ImageBlockEditorSource,
    type ImageLayout,
    type QueuedImageStatus,
  } from "@/lib/models/page/image";
  import type {
    LinkBlockEditor,
    LinkBlockEditorSource,
    LinkCardAlign,
    LinkCardLayout,
  } from "@/lib/models/page/link";
  import type { MathBlockConfig } from "@/lib/models/page/math";
  import type {
    PollBlockConfig,
    PollOptionState,
  } from "@/lib/models/page/poll";
  import type {
    RecurringTaskInput,
    RecurringTaskState,
    ScheduleNextOccurrenceFn,
  } from "@/lib/models/page/recurring";
  import type { PageReference } from "@/lib/models/page/references";
  import type {
    SectionCommand,
    SectionCommandId,
  } from "@/lib/models/page/sectionCommands";
  import { EMPTY_TABLE_CONFIG } from "@/lib/models/page/tableView";
  import type {
    PageSectionEntry,
    Snapshot,
    TableSectionConfig,
    ViewBlockConfig,
    ViewTarget,
  } from "@/lib/models/types";
  import {
    buildSharePlacementLayout,
    type SharePlacementSlot,
  } from "@/lib/models/workspace/incomingShare";
  import { installArrowTrail } from "@/lib/navigation/arrowTrail";
  import {
    focusBlockEnd,
    focusBlockStart,
  } from "@/lib/navigation/focusNavigation";
  import type {
    AdjacentSectionOptions,
    ArrowAxis,
  } from "@/lib/navigation/pageSectionFocus";
  import { installReadOnlyCaret } from "@/lib/navigation/readOnlyCaret";
  import type { Draft } from "@/lib/utils/draft.svelte";
  import PageArrangeTextBlock from "./PageArrangeTextBlock.svelte";
  import PageBlockRenderer from "./PageBlockRenderer.svelte";
  import PageSectionHost from "./PageSectionHost.svelte";
  import type { PageSectionHostContext } from "./pageSectionHostContext";
  import { preloadPageBlockTypes } from "./lazyBlocks";

  type PageSectionKey = string;
  type HeadingLevel = 1 | 2 | 3;

  type ChecklistProps = ComponentProps<typeof ChecklistBlock>;
  type TableProps = ComponentProps<typeof TableBlock>;

  interface Props {
    awaitCollaboration?: boolean;
    pageSections: NonNullable<Snapshot["blocks"]>;
    flowRevision: number;
    viewTableConfigs: Record<string, TableSectionConfig>;
    viewTableStatuses: Record<string, "idle" | "loading" | "ready" | "error">;
    viewTableErrors: Record<string, string>;
    viewTableHeaderSnippet: ComponentProps<
      typeof LinkedTableView
    >["headerSnippet"];
    viewTableCellSnippet: ComponentProps<typeof LinkedTableView>["cellSnippet"];
    discardViewDraft: (sectionId: string) => void;
    pageCanWrite: boolean;
    pageReorderMode: boolean;
    sharePlacementMode?: boolean;
    shareSlot?: Snippet<[SharePlacementSlot]>;
    arrangeActiveSection: string | null;
    arrangeActiveEntry: PageSectionEntry | null;
    arrangeSelection: string[];
    checklistItemsFor: (sectionId: string) => ChecklistProps["items"];
    tableConfigFor?: (sectionId: string) => TableSectionConfig;
    canvasConfigFor?: (sectionId: string) => CanvasClipboardConfig;
    mapConfigFor?: (sectionId: string) => MapClipboardConfig;
    checklistDraft: ChecklistProps["draft"];
    checklistDraftIndent: (direction: -1 | 1) => void;
    checklistSupported: ChecklistProps["supported"];
    checklistLabelName: string;
    checklistDragKey: string | null;
    checklistDrop: { index: number } | null;
    checklistDragSection: string | null;
    checklistItemCanWrite: ChecklistProps["itemCanWrite"];
    checklistPasteEntries: (
      item: ChecklistItemState,
      entries: ChecklistClipboardEntry[],
      sectionId?: string,
    ) => void;
    checklistIndent: (
      item: ChecklistItemState,
      direction: -1 | 1,
      sectionId?: string,
    ) => void;
    checklistPasteSection: (
      sectionId: PageSectionKey,
      entries: ChecklistClipboardEntry[],
    ) => void;

    pastePageBlocks?: (
      sectionId: PageSectionKey,
      blocks: PageClipboardBlock[],
      replaceEmpty: boolean,

      insert: (
        sections: PageSectionEntry[],
        replaceEmpty: boolean,
        inside: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => void;

    pasteImageFiles?: (
      sectionId: PageSectionKey,
      files: File[],
      replaceEmpty: boolean,
      insert: (
        sections: PageSectionEntry[],
        replaceEmpty: boolean,
      ) => { replaced: boolean } | null,
    ) => void;

    imageUploads?: number;

    fileUploads?: number;

    pollOptionsFor?: (sectionId: string) => readonly PollOptionState[];
    onPollVote?: (sectionId: SectionId, optionId: SectionId) => unknown;
    onUpdatePollConfig?: (
      sectionId: SectionId,
      next: PollBlockConfig,
    ) => unknown;
    onAddPollOption?: (sectionId: SectionId, label: string) => unknown;
    onRenamePollOption?: (
      sectionId: SectionId,
      optionId: SectionId,
      label: string,
    ) => unknown;
    onRemovePollOption?: (sectionId: SectionId, optionId: SectionId) => unknown;
    onSetMathConfig?: (
      sectionId: SectionId,
      next: MathBlockConfig,
      editor: ImageBlockEditorSource,
    ) => unknown;
    onSetEmbedConfig?: (
      sectionId: SectionId,
      next: EmbedBlockConfig,
      editor: ImageBlockEditorSource,
    ) => unknown;
    commentsFor?: (sectionId: string) => readonly CommentEntryState[];
    onAddComment?: (
      sectionId: SectionId,
      body: string,
      replyTo?: SectionId,
    ) => unknown;
    onEditComment?: (
      sectionId: SectionId,
      commentId: SectionId,
      body: string,
    ) => unknown;
    onToggleCommentResolved?: (
      sectionId: SectionId,
      commentId: SectionId,
    ) => unknown;
    onToggleCommentLike?: (
      sectionId: SectionId,
      commentId: SectionId,
    ) => unknown;
    onToggleCommentDislike?: (
      sectionId: SectionId,
      commentId: SectionId,
    ) => unknown;
    onToggleCommentReaction?: (
      sectionId: SectionId,
      commentId: SectionId,
      emoji: string,
    ) => unknown;
    onDeleteComment?: (sectionId: SectionId, commentId: SectionId) => unknown;
    onUpdateCommentsConfig?: (
      sectionId: SectionId,
      next: CommentsBlockConfig,
    ) => unknown;
    focusedBlockId?: string | null;
    recurringTasksFor?: (sectionId: string) => readonly RecurringTaskState[];
    recurringWritableUserIds?: readonly UserId[] | null;
    nextRecurringOccurrence?: ScheduleNextOccurrenceFn;
    previewRecurringSchedule?: (trigger: ScheduleTrigger) => SchedulePreview;
    onAddRecurringTask?: (
      sectionId: SectionId,
      input: RecurringTaskInput,
    ) => unknown;
    onUpdateRecurringTask?: (
      sectionId: SectionId,
      taskId: SectionId,
      input: RecurringTaskInput,
    ) => unknown;
    onRemoveRecurringTask?: (
      sectionId: SectionId,
      taskId: SectionId,
    ) => unknown;
    onCompleteRecurringTask?: (
      sectionId: SectionId,
      taskId: SectionId,
    ) => unknown;
    onUndoRecurringCompletion?: (
      sectionId: SectionId,
      taskId: SectionId,
      completionId: SectionId,
    ) => unknown;

    linkPreviewPending?: (id: string) => boolean;

    networkOnline?: boolean;

    blobUrl?: (id: DocumentId) => string;

    hasQueuedUpload?: (id: DocumentId) => Promise<boolean>;

    readQueuedImage?: (id: DocumentId) => Promise<Blob | null>;

    readOfflineOwnedBlob?: (id: DocumentId) => Promise<Blob | null>;

    queuedImageStatus?: (id: DocumentId) => QueuedImageStatus | null;

    watchBlobQueue?: (
      listener: (blob: DocumentId, event: BlobQueueEvent) => void,
    ) => () => void;

    onBlobDownloaded?: (id: DocumentId, data: Blob) => void;

    restoreMissingBlob?: (id: DocumentId) => Promise<boolean>;

    onError?: (message: string) => void;
    onSelectionChange?: () => void;

    requestLinkBlockPreview?: (
      id: SectionId,
      editor: LinkBlockEditorSource,
    ) => unknown;

    showLinkBlockAsLink?: (
      id: SectionId,
      editor: LinkBlockEditorSource,
      override?: { href: string; label?: string },
    ) => unknown;

    setLinkBlockLink?: (
      id: SectionId,
      rawHref: string,
      rawLabel: string | undefined,
      layout: LinkCardLayout,
      editor: LinkBlockEditorSource,
    ) => unknown;

    setLinkBlockLayout?: (
      id: SectionId,
      layout: LinkCardLayout,
      editor: LinkBlockEditorSource,
    ) => unknown;

    setLinkBlockAlign?: (
      id: SectionId,
      align: LinkCardAlign,
      editor: LinkBlockEditorSource,
    ) => unknown;

    linkBlockAdded?: (
      id: string,
      replaced: string | null,
      editor: LinkBlockEditorSource,
    ) => void;

    currentDocumentId?: string | null;

    viewBlockAdded?: (replaced: string | null) => void;

    setImageLayout?: (
      id: SectionId,
      layout: ImageLayout,
      editor: ImageBlockEditorSource,
    ) => unknown;
    collaborationFor: ChecklistProps["collaborationFor"];
    remoteSelections: ChecklistProps["remoteSelections"];
    linkOptions: ChecklistProps["linkOptions"];
    currentUserSummary: ChecklistProps["currentUser"];
    userDirectory: ChecklistProps["users"];
    groups?: ChecklistProps["groups"];
    referenceValues: ChecklistProps["referenceValues"];
    resolveReferenceValue: ChecklistProps["resolveReferenceValue"];
    resolveReferencePropertyValue: ChecklistProps["resolveReferencePropertyValue"];
    openDocumentReference: ChecklistProps["openDocumentReference"];
    openUserProfile: ChecklistProps["openUser"];
    loadReferenceTarget: ChecklistProps["loadReferenceTarget"];
    tableHeaderSnippet: ComponentProps<typeof LocalTableView>["headerSnippet"];
    tableCellSnippet: ComponentProps<typeof LocalTableView>["cellSnippet"];
    tableRowHandleSnippet?: ComponentProps<
      typeof LocalTableView
    >["rowHandleSnippet"];
    tableSortLookups?: ComponentProps<typeof LocalTableView>["sortLookups"];
    activateTableSection: (sectionId: string) => void;
    addTableRow?: (
      sectionId: string,
      options?: {
        allowBlank?: boolean;
        beforeRowId?: TableRowKey | null;
        afterRowId?: TableRowKey | null;
      },
    ) => void;
    openTableRowMenu?: (
      sectionId: string,
      rowRef: TableRowKey,
      point: { x: number; y: number },
    ) => void;
    tableColumnDrag: TableProps["columnDrag"];
    tableColumnDrop: TableProps["columnDrop"];
    tableRowDrag: TableProps["rowDrag"];
    tableRowDragSection: string | null;
    tableRowDrop: TableProps["rowDrop"];
    tableCellEdit: { rowRef: TableRowKey; columnId: ColumnId } | null;
    newSectionAfterKey: string | null;
    newSectionDraft: Draft<string>;
    newSectionMenuIndex: number;
    pageSectionDragKeys: string[];
    beginPageSectionDrag: (event: DragEvent, key: string) => void;
    endPageSectionDrag: () => void;
    sectionDrafts: Draft<Record<string, string>>;
    headingDrafts: Draft<Record<string, string>>;
    collabDoc: WasmCrdtDocument | null;
    editorSectionCommands: readonly SectionCommand[];
    availableNewSectionCommands: () => SectionCommand[];
    dropzone: Snippet<[number]>;
    tableColumnEditor: Snippet<[]>;
    viewSourceEditor: Snippet<[]>;
    addChecklistItemAfter: (
      item: ChecklistItemState,
      sectionId: string,
    ) => "keep" | undefined;
    beginChecklistDraft?: (
      afterTargetId: DocumentId | null,
      sectionId: string,
    ) => void;
    addSectionAfter: (afterKey: string, value?: string) => Promise<void>;

    addSectionBefore?: (beforeKey: string) => Promise<void>;
    applyTextSectionCommand: (
      sectionId: string,
      commandId: SectionCommandId,
      html: string,

      insert?: (
        sections: PageSectionEntry[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => (() => void) | undefined;
    beginChecklistDrag: (
      event: DragEvent,
      key: string,
      sectionId: string,
    ) => void;
    beginTableColumnDrag: (event: DragEvent, columnId: ColumnId) => void;
    beginTableRowDrag: (event: DragEvent, rowRef: TableRowKey) => void;
    chooseNewSectionCommand: (commandId: SectionCommandId) => void;
    commitChecklistDraft: (html: string, key?: string) => Promise<void>;
    setChecklistDraftLabel: (html: string, key: string) => void;
    commitNewSection: () => Promise<void>;
    discardEmptySection?: (id: string) => void;
    removeEmptyTextSection: (id: string) => void;

    removeCoveredSections: (
      sections: SerializedFlowSection[],
      options?: { placeholder?: string; recorded?: boolean },
    ) => (() => void) | boolean | undefined;
    dragOverChecklistSlot: (
      event: DragEvent,
      sectionId: string,
      index: number,
    ) => void;
    dragOverTableColumn: (event: DragEvent, columnId: string) => void;
    dragOverTableRow: (event: DragEvent, rowRef: TableRowKey) => void;
    dropChecklistSlot: (
      event: DragEvent,
      sectionId: string,
      index: number,
    ) => void;
    dropTableColumn: (event: DragEvent, columnId: string) => void;
    dropTableRow: (event: DragEvent, rowRef: TableRowKey) => void;
    endChecklistDrag: () => void;
    endTableColumnDrag: () => void;
    endTableRowDrag: () => void;
    focusAdjacentChecklistEntry: (
      item: ChecklistItemState,
      direction: -1 | 1,
      sectionId: string,
      axis?: ArrowAxis,
    ) => void;

    focusAdjacentPageSection: (
      id: string,
      direction: -1 | 1,
      options?: boolean | AdjacentSectionOptions,
    ) => boolean;
    handleChecklistDraftEnter: (
      sectionId: string,
      html: string,
    ) => "clear" | undefined;
    navigateChecklistDraft: (direction: -1 | 1, sectionId: string) => void;

    backspaceChecklistEntryStart?: (
      sectionId: string,
      item: ChecklistProps["items"][number] | null,
      html?: string,
    ) => boolean;
    backspaceEmptyChecklistEntry?: (
      sectionId: string,
      item: ChecklistProps["items"][number] | null,
    ) => void;
    handleChecklistReorderKeydown: (
      event: KeyboardEvent,
      key: string,
      sectionId?: string,
    ) => void;
    handleNewSectionKeydown: (event: KeyboardEvent) => void;
    pageSectionLabel: (section: PageSectionEntry | PageSectionKey) => string;
    removeChecklistItem: (
      item: ChecklistItemState,
      sectionId?: string,
    ) => Promise<void>;

    cutChecklistSelection: (
      removed: ChecklistItemState[],
      sectionId?: string,
    ) => void;

    registerPageCutUndo: (undo: () => void) => void;

    onMovePageBlocks?: (
      ids: readonly string[],
      direction: -1 | 1,
      recorded: boolean,
    ) => void;
    onRemoveBlockEnd: (id: PageSectionKey) => void;
    saveHeadingSection: (id: string, value: string) => void;
    saveSection: (id: string, html: string) => void;
    scheduleHeadingSave: (id: string, value: string) => void;
    scheduleSectionSave: (id: string, html: string) => void;
    setHeadingLevel: (
      section: PageSectionEntry,
      level: HeadingLevel,
    ) => Promise<void>;
    toggleChecklist: (
      item: ChecklistItemState,
      sectionId?: string,
    ) => Promise<void>;
    togglePageReorderMode: () => void;
    openViewSourceEditor: (id: SectionId) => void;
    confirmRemoveSection: (key: string) => void;
    dragOverPageSectionBody: (event: DragEvent, index: number) => void;
    dropPageSectionBody: (event: DragEvent, index: number) => void;

    canvasBlock?: Snippet<[PageSectionEntry]>;

    mapBlock?: Snippet<[PageSectionEntry]>;

    resolveView: (view: ViewBlockConfig) => ViewTarget;

    viewCanvasBlock?: Snippet<[PageSectionEntry, PageSectionEntry]>;
    viewMapBlock?: Snippet<[PageSectionEntry, PageSectionEntry]>;
    updateRichTextReferences: (
      key: string,
      references: PageReference[],
    ) => void;
  }

  let {
    awaitCollaboration = false,
    pageSections,
    flowRevision = 0,
    viewTableConfigs,
    viewTableStatuses,
    viewTableErrors,
    viewTableHeaderSnippet,
    viewTableCellSnippet,
    discardViewDraft,
    pageCanWrite,
    pageReorderMode,
    sharePlacementMode = false,
    shareSlot,
    arrangeActiveSection,
    arrangeSelection,
    checklistItemsFor,
    tableConfigFor = () => EMPTY_TABLE_CONFIG,
    canvasConfigFor = () => ({ objects: [] }),
    mapConfigFor = () => ({ objects: [] }),
    checklistDraft,
    checklistDraftIndent,
    checklistSupported,
    checklistLabelName,
    checklistDragKey,
    checklistDrop,
    checklistDragSection,
    checklistItemCanWrite,
    checklistPasteEntries,
    checklistIndent,
    checklistPasteSection,
    pastePageBlocks,
    pasteImageFiles,
    imageUploads = 0,
    fileUploads = 0,
    pollOptionsFor,
    onPollVote,
    onUpdatePollConfig,
    onAddPollOption,
    onRenamePollOption,
    onRemovePollOption,
    onSetMathConfig,
    onSetEmbedConfig,
    commentsFor,
    onAddComment,
    onEditComment,
    onToggleCommentResolved,
    onToggleCommentLike,
    onToggleCommentDislike,
    onToggleCommentReaction,
    onDeleteComment,
    onUpdateCommentsConfig,
    focusedBlockId = null,
    recurringTasksFor,
    recurringWritableUserIds,
    nextRecurringOccurrence,
    previewRecurringSchedule,
    onAddRecurringTask,
    onUpdateRecurringTask,
    onRemoveRecurringTask,
    onCompleteRecurringTask,
    onUndoRecurringCompletion,
    linkPreviewPending,
    networkOnline = true,
    blobUrl = defaultBlobUrl,
    hasQueuedUpload,
    readQueuedImage,
    readOfflineOwnedBlob,
    queuedImageStatus,
    watchBlobQueue,
    onBlobDownloaded,
    restoreMissingBlob,
    onError,
    requestLinkBlockPreview,
    showLinkBlockAsLink,
    setLinkBlockLink,
    setLinkBlockLayout,
    setLinkBlockAlign,
    linkBlockAdded,
    currentDocumentId = null,
    viewBlockAdded,
    setImageLayout,
    collaborationFor,
    remoteSelections,
    linkOptions,
    currentUserSummary,
    userDirectory,
    groups = [],
    referenceValues,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    openUserProfile,
    loadReferenceTarget,
    tableHeaderSnippet,
    tableCellSnippet,
    tableRowHandleSnippet,
    tableSortLookups,
    activateTableSection,
    addTableRow,
    openTableRowMenu,
    tableColumnDrag,
    tableColumnDrop,
    tableRowDrag,
    tableRowDragSection,
    tableRowDrop,
    tableCellEdit,
    newSectionAfterKey,
    newSectionDraft,
    newSectionMenuIndex = $bindable(),
    pageSectionDragKeys,
    beginPageSectionDrag,
    endPageSectionDrag,
    sectionDrafts,
    headingDrafts,
    collabDoc,
    editorSectionCommands,
    availableNewSectionCommands,
    dropzone,
    tableColumnEditor,
    viewSourceEditor,
    addChecklistItemAfter,
    beginChecklistDraft,
    addSectionAfter,
    addSectionBefore,
    applyTextSectionCommand,
    beginChecklistDrag,
    beginTableColumnDrag,
    beginTableRowDrag,
    chooseNewSectionCommand,
    commitChecklistDraft,
    setChecklistDraftLabel,
    commitNewSection,
    discardEmptySection,
    removeEmptyTextSection,
    removeCoveredSections,
    dragOverChecklistSlot,
    dragOverTableColumn,
    dragOverTableRow,
    dropChecklistSlot,
    dropTableColumn,
    dropTableRow,
    endChecklistDrag,
    endTableColumnDrag,
    endTableRowDrag,
    focusAdjacentChecklistEntry,
    focusAdjacentPageSection,
    handleChecklistDraftEnter,
    navigateChecklistDraft,
    backspaceChecklistEntryStart,
    backspaceEmptyChecklistEntry,
    handleChecklistReorderKeydown,
    handleNewSectionKeydown,
    pageSectionLabel,
    removeChecklistItem,
    cutChecklistSelection,
    registerPageCutUndo,
    onMovePageBlocks,
    onRemoveBlockEnd,
    saveHeadingSection,
    saveSection,
    scheduleHeadingSave,
    scheduleSectionSave,
    setHeadingLevel,
    toggleChecklist,
    openViewSourceEditor,
    confirmRemoveSection,
    dragOverPageSectionBody,
    dropPageSectionBody,
    canvasBlock,
    mapBlock,
    resolveView,
    viewCanvasBlock,
    viewMapBlock,
    updateRichTextReferences,
    onSelectionChange,
  }: Props = $props();
  const uid = $props.id();

  let selectionBridgeElement = $state<HTMLDivElement | null>(null);
  let selectionBridgeActive = $state(false);
  const flowSelectionHandles = new Map<string, RichTextSelectionHandle>();
  const usePageRoot = $derived(!pageReorderMode && !sharePlacementMode);
  const pageBodyCollaboration = $derived(collaborationFor(PAGE_BODY_ROOT));
  const sharePlacementLayout = $derived.by(() => {
    if (!sharePlacementMode || !shareSlot) return null;
    void flowRevision;
    const drafts = sectionDrafts.value;
    const headings = headingDrafts.value;
    return buildSharePlacementLayout(pageSections, (section) =>
      isBlankTextOrHeadingSection(section, {
        collabDoc,
        allSections: pageSections,
        sectionDrafts: drafts,
        headingDrafts: headings,
      }),
    );
  });

  function hasBlockCarets(section: PageSectionEntry | undefined): boolean {
    return isOpaqueSection(section);
  }

  const caretNav = createPageBlockCaretNav({
    getBridgeElement: () => selectionBridgeElement,
    isPageCanWrite: () => pageCanWrite,
    isPageReorderMode: () => pageReorderMode,
    isBridgeActive: () => bridge.isActive(),
    getPageSections: () => pageSections,
    getFlowSelectionHandles: () => flowSelectionHandles,
    focusAdjacentPageSection: (id, direction, options) =>
      focusAdjacentPageSection(id, direction, options),
    hasBlockCarets,
    addSectionAfter: (afterKey, value) => addSectionAfter(afterKey, value),
    addSectionBefore: (beforeKey) => {
      void addSectionBefore?.(beforeKey);
    },
    removeEmptyTextSection: (id) => removeEmptyTextSection(id),
    onRemoveBlockEnd: (id) => onRemoveBlockEnd(id),
    registerPageCutUndo: (undo) => registerPageCutUndo(undo),
    onMovePageBlocks: (ids, direction, recorded) =>
      onMovePageBlocks?.(ids, direction, recorded),
  });

  const bridge = createPageSelectionBridge({
    getElement: () => selectionBridgeElement,
    isUsePageRoot: () => usePageRoot,
    isPageCanWrite: () => pageCanWrite,
    getPageSections: () => pageSections,
    getFlowSelectionHandles: () => flowSelectionHandles,
    onActiveChange: (active) => {
      selectionBridgeActive = active;
    },
    onSelectWholeBlock: caretNav.selectWholeBlock,
  });

  const clipboard = createPageBlockClipboard({
    getBridgeElement: () => selectionBridgeElement,
    isBridgeActive: () => bridge.isActive(),
    getBridgeAnchor: () => bridge.getAnchor(),
    deactivateBridge: (force) => bridge.deactivate(force),
    isUsePageRoot: () => usePageRoot,
    isPageCanWrite: () => pageCanWrite,
    getPageSections: () => pageSections,
    getFlowSelectionHandles: () => flowSelectionHandles,
    tableConfigFor: (sectionId) => tableConfigFor(sectionId),
    canvasConfigFor: (sectionId) => canvasConfigFor(sectionId),
    mapConfigFor: (sectionId) => mapConfigFor(sectionId),
    pollOptionsFor: (sectionId) => pollOptionsFor?.(sectionId) ?? [],
    commentsFor: (sectionId) => commentsFor?.(sectionId) ?? [],
    recurringTasksFor: (sectionId) => recurringTasksFor?.(sectionId) ?? [],
    resolveView: (view) => resolveView(view),
    blobUrl: (id) => blobUrl(id),
    getReadQueuedImage: () => readQueuedImage,
    registerPageCutUndo: (undo) => registerPageCutUndo(undo),
  });

  const fileDrop = createPageFileDrop({
    getBridgeElement: () => selectionBridgeElement,
    isPageCanWrite: () => pageCanWrite,
    getFlowSelectionHandles: () => flowSelectionHandles,
  });

  onMount(() => {
    const detachGuard = bridge.attachSelectionChangeGuard();
    return () => {
      detachGuard();
      fileDrop.dispose();
    };
  });
  $effect(() =>
    registerClipboardOwner(document.documentElement, {
      order: "outer",
      copy: clipboard.copyPageSelection,
      paste: clipboard.pasteOutsidePageText,
    }),
  );
  $effect(() => {
    const element = selectionBridgeElement;
    if (!element) return;
    return installArrowTrail(element.closest<HTMLElement>(".page") ?? element);
  });
  $effect(() => {
    const element = selectionBridgeElement;
    if (!element) return;
    return installReadOnlyCaret(element);
  });

  function registerFlowSelectionHandle(
    key: string,
    handle: RichTextSelectionHandle | null,
  ): void {
    if (handle) flowSelectionHandles.set(key, handle);
    else flowSelectionHandles.delete(key);
  }

  function linkBlockEditor(): LinkBlockEditor | null {
    const handle = flowSelectionHandles.get("page-root");
    const { writePageBlock, showBlockAsLink } = handle ?? {};
    return writePageBlock && showBlockAsLink
      ? { writePageBlock, showBlockAsLink }
      : null;
  }
  let linkPreviewFailed = $state<Record<string, boolean>>({});

  async function handleLoadLinkPreview(sectionId: SectionId): Promise<void> {
    if (!requestLinkBlockPreview) return;
    if (linkPreviewFailed[sectionId]) {
      const next = { ...linkPreviewFailed };
      delete next[sectionId];
      linkPreviewFailed = next;
    }
    const stored = await requestLinkBlockPreview(sectionId, linkBlockEditor);
    if (stored === false) {
      linkPreviewFailed = { ...linkPreviewFailed, [sectionId]: true };
    }
  }

  function focusOnMount(node: HTMLElement): void {
    node.focus();
  }

  function startSectionDrag(event: DragEvent, key: string): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (
      target === event.currentTarget ||
      target.closest("[data-page-block-handle]")
    ) {
      beginPageSectionDrag(event, key);
    }
  }

  let headingLevelDrafts = $state<Record<string, number>>({});

  function sectionFlowInput(section: PageSectionEntry): FlowSectionInput {
    if (section.type === "heading") {
      return {
        id: section.id,
        type: "heading",
        value: headingDrafts.value[section.id] ?? section.value ?? "",
        level: headingLevelDrafts[section.id] ?? section.level ?? 2,
      };
    }
    if (section.type === "text") {
      return {
        id: section.id,
        type: "text",
        value: sectionDrafts.value[section.id] ?? section.value ?? "",
      };
    }
    return {
      id: section.id,
      type: "widget",
      widget: section.type || "unknown",
    };
  }

  const pageFlowInputs = $derived(pageSections.map(sectionFlowInput));
  const initialFlowEditorPromise = Promise.all([
    loadRichTextEditor(),
    preloadPageBlockTypes(untrack(() => pageSections)),
  ]).then(([editor]) => editor);

  $effect.pre(() => {
    void preloadPageBlockTypes(pageSections);
  });

  const sectionEntryById = $derived.by(() => {
    const entries = new Map<
      string,
      { section: PageSectionEntry; index: number }
    >();
    for (let index = 0; index < pageSections.length; index += 1) {
      const entry = pageSections[index];
      if (entry) entries.set(entry.id, { section: entry, index });
    }
    return entries;
  });

  const flowDraftTargets = new Map<string, HTMLElement>();
  let flowDraftTargetRevision = $state(0);

  function registerFlowDraftHost(
    sectionId: string,
    container: HTMLElement,
  ): () => void {
    flowDraftTargets.set(sectionId, container);
    if (untrack(() => newSectionAfterKey) === sectionId) {
      flowDraftTargetRevision += 1;
    }
    return () => {
      if (flowDraftTargets.get(sectionId) === container) {
        flowDraftTargets.delete(sectionId);
      }
    };
  }

  const mountedSectionHosts = new Set<() => void>();

  const flowSectionContext: PageSectionHostContext = {
    widget: sectionWidget,
    draft: sectionDraft,
    registerDraftHost: registerFlowDraftHost,
    disposed: false,
    registerHost(teardown) {
      mountedSectionHosts.add(teardown);
      return () => {
        mountedSectionHosts.delete(teardown);
      };
    },
  };

  function disposeSectionHosts(): void {
    flowSectionContext.disposed = true;
    for (const teardown of [...mountedSectionHosts]) {
      teardown();
    }
    mountedSectionHosts.clear();
  }

  onDestroy(disposeSectionHosts);

  $effect(() => {
    flowSectionContext.disposed = false;
    return disposeSectionHosts;
  });

  $effect(() => {
    void flowDraftTargetRevision;
    if (flowSectionContext.disposed || !usePageRoot || !newSectionAfterKey) {
      return;
    }
    const sectionId = newSectionAfterKey;
    const container = flowDraftTargets.get(sectionId);
    if (!container) return;
    const host = document.createElement("div");
    host.className = "page-section-draft-host";
    host.dataset.sectionHost = "draft";
    container.append(host);
    const instance = mount(PageSectionHost, {
      target: host,
      props: { ctx: flowSectionContext, sectionId, role: "draft" },
    });
    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      unregister?.();
      void unmount(instance);
      host.remove();
    };
    const unregister = flowSectionContext.registerHost?.(teardown);
    return teardown;
  });

  function handleFlowChange(sections: SerializedFlowSection[]): void {
    for (const section of sections) {
      if (section.type === "widget") continue;
      if (section.type === "heading") {
        const source = sectionEntryById.get(section.id)?.section;
        const level = section.level ?? 2;
        if (
          pageCanWrite &&
          source?.type === "heading" &&
          (headingLevelDrafts[section.id] ?? source.level ?? 2) !== level
        ) {
          headingLevelDrafts = {
            ...headingLevelDrafts,
            [section.id]: level,
          };
          void setHeadingLevel(source, level as 1 | 2 | 3);
        }
        if (pageBodyCollaboration) continue;
        if (headingDrafts.value[section.id] === section.value) continue;
        scheduleHeadingSave(section.id, section.value);
        continue;
      }
      if (pageBodyCollaboration) continue;
      if (sectionDrafts.value[section.id] === section.value) continue;
      scheduleSectionSave(section.id, section.value);
    }
  }

  function handleFlowBlur(sections: SerializedFlowSection[]): void {
    for (const section of sections) {
      if (section.type === "widget") continue;
      if (section.type === "heading") {
        saveHeadingSection(section.id, section.value);
      } else {
        saveSection(section.id, section.value);
      }
    }
  }

  function handleFlowReferences(
    references: PageReference[],
    sectionId?: string,
  ): void {
    if (sectionId) updateRichTextReferences(sectionId, references);
  }

  function handleFlowCommand(
    commandId: SectionCommandId,
    html: string,
    sectionId?: string,
    insert?: (
      sections: FlowSectionInput[],
      blocks: readonly object[],
      replaceEmpty: boolean,
      inside?: readonly NewPageBlock[],
    ) => { replaced: boolean } | null,
  ): (() => void) | undefined {
    if (!sectionId) return;
    return applyTextSectionCommand(
      sectionId,
      commandId,
      html,
      insert
        ? (sections, replaceEmpty, inside) =>
            insert(
              sections.map(sectionFlowInput),
              sections,
              replaceEmpty,
              inside,
            )
        : undefined,
    );
  }

  function handleFlowEnter(sectionId?: string): void {
    if (sectionId) void addSectionAfter(sectionId);
  }

  function handleFlowNavigate(
    direction: "previous" | "next",
    sectionId?: string,
    axis: ArrowAxis = "line",
  ): void {
    if (!sectionId) return;
    const delta: -1 | 1 = direction === "previous" ? -1 : 1;
    focusAdjacentPageSection(
      sectionId,
      delta,
      axis === "character"
        ? { blocksOnly: delta < 0, columnX: null }
        : undefined,
    );
  }

  function leaveViewedText(
    sectionId: string,
    direction: -1 | 1,
    axis: ArrowAxis,
  ): void {
    if (axis === "character") {
      if (
        direction < 0
          ? focusBlockStart(sectionId, -1)
          : focusBlockEnd(sectionId, 1)
      ) {
        return;
      }
      focusAdjacentPageSection(sectionId, direction, {
        blocksOnly: direction < 0,
        columnX: null,
      });
      return;
    }
    if (focusAdjacentPageSection(sectionId, direction)) return;
    if (direction > 0) focusBlockEnd(sectionId, 1);
    else focusBlockStart(sectionId, -1);
  }

  function leaveRecurringSection(
    sectionId: string,
    direction: -1 | 1,
    axis: ArrowAxis,
  ): void {
    if (axis === "character") {
      if (
        direction < 0
          ? focusBlockStart(sectionId, -1)
          : focusBlockEnd(sectionId, 1)
      ) {
        return;
      }
      focusAdjacentPageSection(sectionId, direction, {
        blocksOnly: direction < 0,
        columnX: null,
      });
      return;
    }
    if (focusAdjacentPageSection(sectionId, direction)) return;
    if (direction > 0) focusBlockEnd(sectionId, 1);
  }
</script>

{#snippet sectionDraft(sectionId: string)}
  {#if newSectionAfterKey === sectionId}
    <div class="block new-block-draft">
      <input
        class="new-block-input"
        bind:value={newSectionDraft.value}
        use:focusOnMount
        placeholder="Type / for commands, or start writing…"
        aria-label="New section"
        oninput={() => (newSectionMenuIndex = 0)}
        onblur={() => void commitNewSection()}
        onkeydown={handleNewSectionKeydown}
      />
      {#if newSectionDraft.value.trim().startsWith("/")}
        <div
          class="new-block-menu"
          role="listbox"
          tabindex="-1"
          aria-label="Section types"
          onmousedown={(event) => event.preventDefault()}
        >
          {#each availableNewSectionCommands() as command, commandIndex (command.command)}
            <button
              type="button"
              class:active={commandIndex === newSectionMenuIndex}
              onmouseenter={() => (newSectionMenuIndex = commandIndex)}
              onclick={() => chooseNewSectionCommand(command.command)}
            >
              <span class="new-block-menu-icon">{command.icon}</span>
              <span>{command.label}</span>
            </button>
          {:else}
            <div class="new-block-empty">No sections found</div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet blockEndCaret(sectionId: PageSectionKey)}
  {#if pageCanWrite && hasBlockCarets(sectionEntryById.get(sectionId)?.section)}
    <div
      class="block-end-caret"
      role="textbox"
      aria-multiline="false"
      contenteditable="true"
      inputmode="none"
      spellcheck="false"
      tabindex="-1"
      data-block-end={sectionId}
      aria-label="After block"
      onfocus={(event) => showBlockCaret(event.currentTarget)}
      onblur={(event) => hideBlockCaret(event.currentTarget)}
      onbeforeinput={refuseBlockCaretInput}
      oninput={(event) => clearBlockCaret(event.currentTarget, event)}
      oncompositionend={(event) => clearBlockCaret(event.currentTarget, event)}
      onkeydown={(event) => caretNav.blockEndKeydown(event, sectionId)}
    ></div>
  {/if}
{/snippet}

{#snippet renderedSection(section: PageSectionEntry, index: number)}
  <PageBlockRenderer
    {section}
    {index}
    {pageCanWrite}
    {pageReorderMode}
    {sharePlacementMode}
    {arrangeActiveSection}
    {arrangeSelection}
    {pageSectionDragKeys}
    {blockEndCaret}
    {pageSectionLabel}
    {startSectionDrag}
    {endPageSectionDrag}
    {dragOverPageSectionBody}
    {dropPageSectionBody}
    {confirmRemoveSection}
    removePlaceholderBlock={caretNav.removePlaceholderBlock}
    blockStartKeydown={caretNav.blockStartKeydown}
    {viewTableConfigs}
    {viewTableStatuses}
    {viewTableErrors}
    {viewTableHeaderSnippet}
    {viewTableCellSnippet}
    {discardViewDraft}
    {openViewSourceEditor}
    {resolveView}
    {viewCanvasBlock}
    {viewMapBlock}
    {canvasBlock}
    {mapBlock}
    {checklistItemsFor}
    {checklistDraft}
    {checklistDraftIndent}
    {checklistSupported}
    {checklistLabelName}
    {checklistDragKey}
    {checklistDrop}
    {checklistDragSection}
    {checklistItemCanWrite}
    {checklistPasteEntries}
    {checklistIndent}
    {addChecklistItemAfter}
    {beginChecklistDraft}
    {beginChecklistDrag}
    {commitChecklistDraft}
    {setChecklistDraftLabel}
    {dragOverChecklistSlot}
    {dropChecklistSlot}
    {endChecklistDrag}
    {focusAdjacentChecklistEntry}
    {leaveViewedText}
    {leaveRecurringSection}
    {handleChecklistDraftEnter}
    {navigateChecklistDraft}
    {backspaceChecklistEntryStart}
    {backspaceEmptyChecklistEntry}
    {handleChecklistReorderKeydown}
    {removeChecklistItem}
    {cutChecklistSelection}
    {toggleChecklist}
    {tableConfigFor}
    {tableHeaderSnippet}
    {tableCellSnippet}
    {tableRowHandleSnippet}
    {tableSortLookups}
    {activateTableSection}
    {addTableRow}
    {openTableRowMenu}
    {tableColumnDrag}
    {tableColumnDrop}
    {tableRowDrag}
    {tableRowDragSection}
    {tableRowDrop}
    {tableCellEdit}
    {beginTableColumnDrag}
    {beginTableRowDrag}
    {dragOverTableColumn}
    {dragOverTableRow}
    {dropTableColumn}
    {dropTableRow}
    {endTableColumnDrag}
    {endTableRowDrag}
    {networkOnline}
    {blobUrl}
    {hasQueuedUpload}
    {readQueuedImage}
    {readOfflineOwnedBlob}
    {queuedImageStatus}
    {watchBlobQueue}
    {onBlobDownloaded}
    {restoreMissingBlob}
    {setImageLayout}
    {linkBlockEditor}
    {linkPreviewPending}
    linkPreviewFailed={Boolean(linkPreviewFailed[section.id])}
    onLoadLinkPreview={requestLinkBlockPreview
      ? (id) => void handleLoadLinkPreview(id)
      : undefined}
    {showLinkBlockAsLink}
    {setLinkBlockLink}
    {setLinkBlockLayout}
    {setLinkBlockAlign}
    {pollOptionsFor}
    {onPollVote}
    {onUpdatePollConfig}
    {onAddPollOption}
    {onRenamePollOption}
    {onRemovePollOption}
    {onSetMathConfig}
    {onSetEmbedConfig}
    {commentsFor}
    {onAddComment}
    {onEditComment}
    {onToggleCommentResolved}
    {onToggleCommentLike}
    {onToggleCommentDislike}
    {onToggleCommentReaction}
    {onDeleteComment}
    {onUpdateCommentsConfig}
    {focusedBlockId}
    {recurringTasksFor}
    {recurringWritableUserIds}
    {nextRecurringOccurrence}
    {previewRecurringSchedule}
    {onAddRecurringTask}
    {onUpdateRecurringTask}
    {onRemoveRecurringTask}
    {onCompleteRecurringTask}
    {onUndoRecurringCompletion}
    pressImageBlock={bridge.pressImageBlock}
    clickImageBlock={bridge.clickImageBlock}
    selectWholeBlock={caretNav.selectWholeBlock}
    imageBlockKeydown={caretNav.imageBlockKeydown}
    {collaborationFor}
    {remoteSelections}
    {linkOptions}
    {currentUserSummary}
    {userDirectory}
    {groups}
    {referenceValues}
    {resolveReferenceValue}
    {resolveReferencePropertyValue}
    {openDocumentReference}
    {openUserProfile}
    {loadReferenceTarget}
    {onError}
    {updateRichTextReferences}
  />
{/snippet}

{#snippet sectionWidget(sectionId: string)}
  {@const entry = sectionEntryById.get(sectionId)}
  {#if entry}
    {@render renderedSection(entry.section, entry.index)}
  {/if}
{/snippet}

{#snippet flowEditor(key: string, inputs: FlowSectionInput[])}
  <section
    class="block flow-run page-block"
    data-page-root
    role="group"
    aria-label="Page text"
  >
    <div class="page-block-content">
      {#await initialFlowEditorPromise}
        <div class="rich-text-loading skeleton" aria-hidden="true"></div>
      {:then RichTextEditor}
        {@const collaboration = pageBodyCollaboration}
        {#key collaboration?.doc ?? null}
          <RichTextEditor
            value=""
            flowSections={inputs}
            {flowRevision}
            {collaboration}
            readOnly={!pageCanWrite}
            placeholder="Type / for commands, or start writing…"
            ariaLabel="Page text"
            referenceOptions={linkOptions}
            users={userDirectory}
            {groups}
            currentUser={currentUserSummary}
            referenceValueResolver={resolveReferenceValue}
            referencePropertyValueResolver={resolveReferencePropertyValue}
            onOpenReference={openDocumentReference}
            onOpenUser={openUserProfile}
            {loadReferenceTarget}
            {onError}
            {referenceValues}
            sectionContext={flowSectionContext}
            onFlowSectionsChange={handleFlowChange}
            onFlowBlur={handleFlowBlur}
            onDiscardEmptySection={discardEmptySection}
            onBackspaceEmptySection={caretNav.handleBackspaceEmptySection}
            onDeleteEmptySection={removeEmptyTextSection}
            onRemoveCoveredSections={removeCoveredSections}
            onreferenceschange={handleFlowReferences}
            onEnterAtEnd={handleFlowEnter}
            sectionCommands={editorSectionCommands}
            onSectionCommand={handleFlowCommand}
            onNavigateSection={handleFlowNavigate}
            onpastechecklist={(entries, sectionId) =>
              checklistPasteSection(sectionId ?? inputs[0]?.id ?? "", entries)}
            onpastepage={pastePageBlocks
              ? (blocks, target, insert) =>
                  pastePageBlocks(
                    target.sectionId,
                    blocks,
                    target.empty,
                    (sections, replaceEmpty, inside) =>
                      insert(
                        sections.map(sectionFlowInput),
                        sections,
                        replaceEmpty,
                        inside,
                      ),
                  )
              : undefined}
            onpastefiles={pasteImageFiles
              ? (files, target, insert) =>
                  pasteImageFiles(
                    target.sectionId,
                    files,
                    target.empty,
                    (sections, replaceEmpty) =>
                      insert(
                        sections.map(sectionFlowInput),
                        sections,
                        replaceEmpty,
                      ),
                  )
              : undefined}
            onlinkblockadded={linkBlockAdded
              ? (id, replaced) => linkBlockAdded(id, replaced, linkBlockEditor)
              : undefined}
            {currentDocumentId}
            onviewblockadded={viewBlockAdded}
            onselectionhandle={(handle) =>
              registerFlowSelectionHandle(key, handle)}
            {onSelectionChange}
            onchange={() => {}}
          />
        {/key}
      {/await}
    </div>
  </section>
{/snippet}

<svelte:window
  onpointerdowncapture={bridge.beginPointerGesture}
  onmousedowncapture={bridge.placeCaretBesideContent}
  onpointerupcapture={bridge.endPointerGesture}
  onpointercancelcapture={bridge.endPointerGesture}
  onpointerup={bridge.release}
  onpointercancel={bridge.deactivate}
  onkeydowncapture={bridge.extendWithKeyboard}
  onpointermovecapture={bridge.extendBesideContent}
  onscrollcapture={bridge.selectBesideContent}
  ondragovercapture={fileDrop.noteFileDragOver}
  ondragover={fileDrop.guardFileDragOver}
  ondragleave={fileDrop.leaveFileDrag}
  ondragend={fileDrop.hideFileDropPreview}
  ondrop={fileDrop.guardFileDrop}
  ondropcapture={fileDrop.noteFileDrop}
/>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="page-selection-bridge"
  bind:this={selectionBridgeElement}
  contenteditable={selectionBridgeActive ? "true" : undefined}
  data-selection-bridge={selectionBridgeActive ? "true" : undefined}
  onpointerdowncapture={bridge.activate}
  onmousedowncapture={bridge.activate}
  onpointermovecapture={bridge.extend}
  onbeforeinputcapture={bridge.protectBridgedSelection}
  onkeydown={caretNav.movePageBlockKeydown}
>
  {#if usePageRoot && pageFlowInputs.length > 0}
    {#if awaitCollaboration && !pageBodyCollaboration}
      <section
        class="block flow-run page-block"
        data-page-root
        role="group"
        aria-label="Page text"
      >
        <div class="page-block-content">
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        </div>
      </section>
    {:else}
      {@render flowEditor("page-root", pageFlowInputs)}
    {/if}
  {:else if sharePlacementMode && shareSlot && sharePlacementLayout}
    {#each sharePlacementLayout.entries as entry (entry.section.id)}
      {@render shareSlot(entry.beforeSlot)}
      {#if isOpaqueSection(entry.section)}
        {@render renderedSection(entry.section, entry.sectionIndex)}
      {:else}
        <PageArrangeTextBlock
          section={entry.section}
          index={entry.sectionIndex}
          {pageCanWrite}
          {pageReorderMode}
          {sharePlacementMode}
          {arrangeActiveSection}
          {arrangeSelection}
          {pageSectionDragKeys}
          {pageSectionLabel}
          {startSectionDrag}
          {endPageSectionDrag}
          {dragOverPageSectionBody}
          {dropPageSectionBody}
          {confirmRemoveSection}
          {remoteSelections}
          {linkOptions}
          {currentUserSummary}
          {userDirectory}
          {groups}
          {referenceValues}
          {resolveReferenceValue}
          {resolveReferencePropertyValue}
          {openDocumentReference}
          {openUserProfile}
          {loadReferenceTarget}
          {onError}
          {updateRichTextReferences}
          {sectionDrafts}
          {headingDrafts}
          {collabDoc}
          {editorSectionCommands}
          {addSectionAfter}
          {applyTextSectionCommand}
          {focusAdjacentPageSection}
          {saveHeadingSection}
          {saveSection}
          {scheduleHeadingSave}
          {scheduleSectionSave}
          {setHeadingLevel}
        />
      {/if}
    {/each}
    {@render shareSlot(sharePlacementLayout.trailingSlot)}
  {:else}
    {#each pageSections as section, index (section.id)}
      {@render dropzone(index)}
      {#if isOpaqueSection(section)}
        {@render renderedSection(section, index)}
      {:else}
        <PageArrangeTextBlock
          {section}
          {index}
          {pageCanWrite}
          {pageReorderMode}
          {sharePlacementMode}
          {arrangeActiveSection}
          {arrangeSelection}
          {pageSectionDragKeys}
          {pageSectionLabel}
          {startSectionDrag}
          {endPageSectionDrag}
          {dragOverPageSectionBody}
          {dropPageSectionBody}
          {confirmRemoveSection}
          {remoteSelections}
          {linkOptions}
          {currentUserSummary}
          {userDirectory}
          {groups}
          {referenceValues}
          {resolveReferenceValue}
          {resolveReferencePropertyValue}
          {openDocumentReference}
          {openUserProfile}
          {loadReferenceTarget}
          {onError}
          {updateRichTextReferences}
          {sectionDrafts}
          {headingDrafts}
          {collabDoc}
          {editorSectionCommands}
          {addSectionAfter}
          {applyTextSectionCommand}
          {focusAdjacentPageSection}
          {saveHeadingSection}
          {saveSection}
          {scheduleHeadingSave}
          {scheduleSectionSave}
          {setHeadingLevel}
        />
      {/if}
      {#if !pageReorderMode}{@render sectionDraft(section.id)}{/if}
    {/each}
  {/if}
</div>
{#if imageUploads + fileUploads > 0}
  {@const totalUploads = imageUploads + fileUploads}
  <div class="image-upload-status">
    <progress
      class="image-upload-spinner"
      aria-labelledby={`${uid}-image-uploads`}
    ></progress>
    <span id={`${uid}-image-uploads`}>
      {#if fileUploads === 0}
        {imageUploads === 1
          ? "Uploading image…"
          : `Uploading ${imageUploads} images…`}
      {:else if imageUploads === 0}
        {fileUploads === 1
          ? "Uploading file…"
          : `Uploading ${fileUploads} files…`}
      {:else}
        {`Uploading ${totalUploads} files…`}
      {/if}
    </span>
  </div>
{/if}
{@render tableColumnEditor()}
{@render viewSourceEditor()}
{#if !sharePlacementMode}{@render dropzone(pageSections.length)}{/if}
