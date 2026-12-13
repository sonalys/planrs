<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte'
  import { onMount } from 'svelte'
  import type * as Y from 'yjs'
  import type { NewPageBlock } from '@/lib/collab/pageBlocks'
  import { PAGE_BODY_ROOT } from '@/lib/collab/pageBody'
  import type ChecklistBlock from '@/lib/components/checklist/ChecklistBlock.svelte'
  import type LinkedTableView from '@/lib/components/table/LinkedTableView.svelte'
  import type LocalTableView from '@/lib/components/table/LocalTableView.svelte'
  import type TableBlock from '@/lib/components/table/TableBlock.svelte'
  import {
    clearBlockCaret,
    hideBlockCaret,
    refuseBlockCaretInput,
    showBlockCaret,
  } from '@/lib/editor/blockCaret'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import { registerClipboardOwner } from '@/lib/editor/clipboardCommands'
  import { createPageBlockCaretNav } from '@/lib/editor/pageBlockCaretNav'
  import { createPageBlockClipboard } from '@/lib/editor/pageBlockClipboard'
  import type {
    CanvasClipboardConfig,
    MapClipboardConfig,
    PageClipboardBlock,
  } from '@/lib/editor/pageClipboard'
  import { createPageFileDrop } from '@/lib/editor/pageFileDrop'
  import {
    createPageSelectionBridge,
    isOpaqueSection,
  } from '@/lib/editor/pageSelectionBridge'
  import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
  import type {
    FlowSectionInput,
    SerializedFlowSection,
  } from '@/lib/editor/virtualSections'
  import type {
    ColumnId,
    DocumentId,
    SectionId,
    TableRowKey,
  } from '@/lib/models/ids'
  import type { ChecklistItemState } from '@/lib/models/page/checklist'
  import type {
    CommentEntryState,
    CommentsBlockConfig,
  } from '@/lib/models/page/comments'
  import type { EmbedBlockConfig } from '@/lib/models/page/embed'
  import {
    type BlobQueueEvent,
    defaultBlobUrl,
    type ImageBlockEditorSource,
    type ImageLayout,
    type QueuedImageStatus,
  } from '@/lib/models/page/image'
  import type {
    LinkBlockEditor,
    LinkBlockEditorSource,
    LinkCardAlign,
    LinkCardLayout,
  } from '@/lib/models/page/link'
  import type { MathBlockConfig } from '@/lib/models/page/math'
  import type {
    PollBlockConfig,
    PollOptionState,
  } from '@/lib/models/page/poll'
  import type { PageReference } from '@/lib/models/page/references'
  import type {
    SectionCommand,
    SectionCommandId,
  } from '@/lib/models/page/sectionCommands'
  import { EMPTY_TABLE_CONFIG } from '@/lib/models/page/tableView'
  import type {
    PageSectionEntry,
    Snapshot,
    TableSectionConfig,
    ViewBlockConfig,
    ViewTarget,
  } from '@/lib/models/types'
  import { installArrowTrail } from '@/lib/navigation/arrowTrail'
  import {
    focusBlockEnd,
    focusBlockStart,
  } from '@/lib/navigation/focusNavigation'
  import type {
    AdjacentSectionOptions,
    ArrowAxis,
  } from '@/lib/navigation/pageSectionFocus'
  import { installReadOnlyCaret } from '@/lib/navigation/readOnlyCaret'
  import type { Draft } from '@/lib/utils/draft.svelte'
  import PageArrangeTextBlock from './PageArrangeTextBlock.svelte'
  import PageBlockRenderer from './PageBlockRenderer.svelte'

  type PageSectionKey = string
  type HeadingLevel = 1 | 2 | 3

  type ChecklistProps = ComponentProps<typeof ChecklistBlock>
  type TableProps = ComponentProps<typeof TableBlock>

  interface Props {
    awaitCollaboration?: boolean
    pageSections: NonNullable<Snapshot['blocks']>
    flowRevision: number
    viewTableConfigs: Record<string, TableSectionConfig>
    viewTableStatuses: Record<string, 'idle' | 'loading' | 'ready' | 'error'>
    viewTableErrors: Record<string, string>
    viewTableHeaderSnippet: ComponentProps<
      typeof LinkedTableView
    >['headerSnippet']
    viewTableCellSnippet: ComponentProps<typeof LinkedTableView>['cellSnippet']
    discardViewDraft: (sectionId: string) => void
    pageCanWrite: boolean
    pageReorderMode: boolean
    arrangeActiveSection: string | null
    arrangeActiveEntry: PageSectionEntry | null
    arrangeSelection: string[]
    checklistItemsFor: (sectionId: string) => ChecklistProps['items']
    tableConfigFor?: (sectionId: string) => TableSectionConfig
    canvasConfigFor?: (sectionId: string) => CanvasClipboardConfig
    mapConfigFor?: (sectionId: string) => MapClipboardConfig
    checklistDraft: ChecklistProps['draft']
    checklistDraftIndent: (direction: -1 | 1) => void
    checklistSupported: ChecklistProps['supported']
    checklistLabelName: string
    checklistDragKey: string | null
    checklistDrop: { index: number } | null
    checklistDragSection: string | null
    checklistItemCanWrite: ChecklistProps['itemCanWrite']
    checklistPasteEntries: (
      item: ChecklistItemState,
      entries: ChecklistClipboardEntry[],
      sectionId?: string,
    ) => void
    checklistIndent: (
      item: ChecklistItemState,
      direction: -1 | 1,
      sectionId?: string,
    ) => void
    checklistPasteSection: (
      sectionId: PageSectionKey,
      entries: ChecklistClipboardEntry[],
    ) => void
    /**
     * A paste carried a run of page blocks: add them after `sectionId`, in
     * place of it when `replaceEmpty` says that block holds nothing.
     */
    pastePageBlocks?: (
      sectionId: PageSectionKey,
      blocks: PageClipboardBlock[],
      replaceEmpty: boolean,
      /**
       * Add the blocks made for the paste after `sectionId`, with the blocks
       * inside them (`inside`: a checklist's entries), as one step of the
       * page editor's history (DR-0026). Null when the editor is not bound to
       * a page document.
       */
      insert: (
        sections: PageSectionEntry[],
        replaceEmpty: boolean,
        inside: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => void
    /**
     * FR-IMAGE-002, FR-IMAGE-003: a paste or drop carried image files.
     * Upload them, then add their blocks with `insert` as a paste adds
     * blocks after `sectionId`.
     */
    pasteImageFiles?: (
      sectionId: PageSectionKey,
      files: File[],
      replaceEmpty: boolean,
      insert: (
        sections: PageSectionEntry[],
        replaceEmpty: boolean,
      ) => { replaced: boolean } | null,
    ) => void
    /** FR-IMAGE-008: how many images are uploading. */
    imageUploads?: number
    /** FR-FILE-004: how many files are uploading. */
    fileUploads?: number
    /** DR-0099: rich opaque block data and mutation handlers. */
    pollOptionsFor?: (sectionId: string) => readonly PollOptionState[]
    onPollVote?: (sectionId: SectionId, optionId: SectionId) => unknown
    onUpdatePollConfig?: (
      sectionId: SectionId,
      next: PollBlockConfig,
    ) => unknown
    onAddPollOption?: (sectionId: SectionId, label: string) => unknown
    onRenamePollOption?: (
      sectionId: SectionId,
      optionId: SectionId,
      label: string,
    ) => unknown
    onRemovePollOption?: (sectionId: SectionId, optionId: SectionId) => unknown
    onSetMathConfig?: (
      sectionId: SectionId,
      next: MathBlockConfig,
      editor: ImageBlockEditorSource,
    ) => unknown
    onSetEmbedConfig?: (
      sectionId: SectionId,
      next: EmbedBlockConfig,
      editor: ImageBlockEditorSource,
    ) => unknown
    commentsFor?: (sectionId: string) => readonly CommentEntryState[]
    onAddComment?: (
      sectionId: SectionId,
      body: string,
      replyTo?: SectionId,
    ) => unknown
    onEditComment?: (
      sectionId: SectionId,
      commentId: SectionId,
      body: string,
    ) => unknown
    onToggleCommentResolved?: (
      sectionId: SectionId,
      commentId: SectionId,
    ) => unknown
    onToggleCommentLike?: (
      sectionId: SectionId,
      commentId: SectionId,
    ) => unknown
    onToggleCommentDislike?: (
      sectionId: SectionId,
      commentId: SectionId,
    ) => unknown
    onToggleCommentReaction?: (
      sectionId: SectionId,
      commentId: SectionId,
      emoji: string,
    ) => unknown
    onDeleteComment?: (sectionId: SectionId, commentId: SectionId) => unknown
    onUpdateCommentsConfig?: (
      sectionId: SectionId,
      next: CommentsBlockConfig,
    ) => unknown
    /** FR-LINK-005: whether link block `id` is waiting for its preview. */
    linkPreviewPending?: (id: string) => boolean
    /** FR-LINK-022: the browser is online, so a preview can be asked for. */
    networkOnline?: boolean
    /** Resolve a blob id to its download URL. */
    blobUrl?: (id: DocumentId) => string
    /** Check whether a blob upload is queued on this device without reading its bytes. */
    hasQueuedUpload?: (id: DocumentId) => Promise<boolean>
    /** Read bytes for an image queued on this device (FR-IMAGE-025, FR-IMAGE-031). */
    readQueuedImage?: (id: DocumentId) => Promise<Blob | null>
    /** Read locally cached bytes offline for blobs owned by the device owner (FR-IMAGE-069, FR-FILE-019). */
    readOfflineOwnedBlob?: (id: DocumentId) => Promise<Blob | null>
    /** Read current upload status of a queued image (FR-IMAGE-038). */
    queuedImageStatus?: (id: DocumentId) => QueuedImageStatus | null
    /** Observe queued image status transitions (FR-IMAGE-038). */
    watchBlobQueue?: (
      listener: (blob: DocumentId, event: BlobQueueEvent) => void,
    ) => () => void
    /** FR-IMAGE-061: persist a downloaded blob locally for offline resync. */
    onBlobDownloaded?: (id: DocumentId, data: Blob) => void
    /** FR-IMAGE-065: attempt to restore a server-cleaned blob from local cache. */
    restoreMissingBlob?: (id: DocumentId) => Promise<boolean>
    /** Surface an editor error notice to the host shell. */
    onError?: (message: string) => void
    /** FR-LINK-022: ask again for the preview of a link block. */
    requestLinkBlockPreview?: (
      id: SectionId,
      editor: LinkBlockEditorSource,
    ) => unknown
    /** FR-LINK-020: turn a link block into a link in the text. */
    showLinkBlockAsLink?: (
      id: SectionId,
      editor: LinkBlockEditorSource,
    ) => unknown
    /** FR-LINK-040: store the card layout of a link block. */
    setLinkBlockLayout?: (
      id: SectionId,
      layout: LinkCardLayout,
      editor: LinkBlockEditorSource,
    ) => unknown
    /** FR-LINK-058: store the card alignment of a link block. */
    setLinkBlockAlign?: (
      id: SectionId,
      align: LinkCardAlign,
      editor: LinkBlockEditorSource,
    ) => unknown
    /**
     * FR-LINK-001, FR-LINK-021: the page editor added link block `id`, in
     * place of the text section `replaced` when it took one away.
     */
    linkBlockAdded?: (
      id: string,
      replaced: string | null,
      editor: LinkBlockEditorSource,
    ) => void
    /** FR-IMAGE-044, FR-IMAGE-046: store an image block's new layout. */
    setImageLayout?: (
      id: SectionId,
      layout: ImageLayout,
      editor: ImageBlockEditorSource,
    ) => unknown
    collaborationFor: ChecklistProps['collaborationFor']
    remoteSelections: ChecklistProps['remoteSelections']
    linkOptions: ChecklistProps['linkOptions']
    currentUserSummary: ChecklistProps['currentUser']
    userDirectory: ChecklistProps['users']
    referenceValues: ChecklistProps['referenceValues']
    resolveReferenceValue: ChecklistProps['resolveReferenceValue']
    resolveReferencePropertyValue: ChecklistProps['resolveReferencePropertyValue']
    openDocumentReference: ChecklistProps['openDocumentReference']
    openUserProfile: ChecklistProps['openUser']
    loadReferenceTarget: ChecklistProps['loadReferenceTarget']
    tableHeaderSnippet: ComponentProps<typeof LocalTableView>['headerSnippet']
    tableCellSnippet: ComponentProps<typeof LocalTableView>['cellSnippet']
    tableActionsSnippet: ComponentProps<
      typeof LocalTableView
    >['actionsSnippet']
    tableToolsHeaderSnippet: ComponentProps<
      typeof LocalTableView
    >['toolsHeaderSnippet']
    activateTableSection: (sectionId: string) => void
    addTableRow?: (sectionId: string) => void
    tableColumnDrag: TableProps['columnDrag']
    tableColumnDrop: TableProps['columnDrop']
    tableRowDrag: TableProps['rowDrag']
    tableRowDragSection: string | null
    tableRowDrop: TableProps['rowDrop']
    tableCellEdit: { rowRef: TableRowKey; columnId: ColumnId } | null
    newSectionAfterKey: string | null
    newSectionDraft: Draft<string>
    newSectionMenuIndex: number
    pageSectionDragKeys: string[]
    beginPageSectionDrag: (event: DragEvent, key: string) => void
    endPageSectionDrag: () => void
    sectionDrafts: Draft<Record<string, string>>
    headingDrafts: Draft<Record<string, string>>
    collabDoc: Y.Doc | null
    editorSectionCommands: readonly SectionCommand[]
    availableNewSectionCommands: () => SectionCommand[]
    dropzone: Snippet<[number]>
    tableColumnEditor: Snippet<[]>
    viewSourceEditor: Snippet<[]>
    addChecklistItemAfter: (
      item: ChecklistItemState,
      sectionId: string,
    ) => 'keep' | undefined
    addSectionAfter: (afterKey: string, value?: string) => Promise<void>
    /** FR-SECTION-096: an empty text block above `beforeKey`. */
    addSectionBefore?: (beforeKey: string) => Promise<void>
    applyTextSectionCommand: (
      sectionId: string,
      commandId: SectionCommandId,
      html: string,
      /** Add blocks at the caret through the page editor (FR-SECTION-075). */
      insert?: (
        sections: PageSectionEntry[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => (() => void) | undefined
    beginChecklistDrag: (
      event: DragEvent,
      key: string,
      sectionId: string,
    ) => void
    beginTableColumnDrag: (event: DragEvent, columnId: ColumnId) => void
    beginTableRowDrag: (event: DragEvent, rowRef: TableRowKey) => void
    chooseNewSectionCommand: (commandId: SectionCommandId) => void
    commitChecklistDraft: (html: string, key?: string) => Promise<void>
    setChecklistDraftLabel: (html: string, key: string) => void
    commitNewSection: () => Promise<void>
    removeEmptyTextSection: (id: string) => void
    /**
     * Remove text and heading sections a cross-section deletion wholly
     * covered. Returns a callback that restores them with the given values.
     */
    removeCoveredSections: (
      sections: SerializedFlowSection[],
      options?: { placeholder?: string; recorded?: boolean },
    ) => (() => void) | boolean | undefined
    dragOverChecklistSlot: (
      event: DragEvent,
      sectionId: string,
      index: number,
    ) => void
    dragOverTableColumn: (event: DragEvent, columnId: string) => void
    dragOverTableRow: (event: DragEvent, rowRef: TableRowKey) => void
    dropChecklistSlot: (
      event: DragEvent,
      sectionId: string,
      index: number,
    ) => void
    dropTableColumn: (event: DragEvent, columnId: string) => void
    dropTableRow: (event: DragEvent, rowRef: TableRowKey) => void
    endChecklistDrag: () => void
    endTableColumnDrag: () => void
    endTableRowDrag: () => void
    focusAdjacentChecklistEntry: (
      item: ChecklistItemState,
      direction: -1 | 1,
      sectionId: string,
      axis?: ArrowAxis,
    ) => void
    /**
     * The block before or after `id`; above the first block, the page title
     * or the properties table (FR-SECTION-109) unless `blocksOnly` is set
     * for a block that is about to be removed (FR-SECTION-110) or a sideways
     * move (FR-SECTION-111).
     */
    focusAdjacentPageSection: (
      id: string,
      direction: -1 | 1,
      options?: boolean | AdjacentSectionOptions,
    ) => boolean
    handleChecklistDraftEnter: (
      sectionId: string,
      html: string,
    ) => 'clear' | undefined
    navigateChecklistDraft: (direction: -1 | 1, sectionId: string) => void
    /** Backspace in an empty entry, or in the empty new-entry row (null). */
    backspaceEmptyChecklistEntry?: (
      sectionId: string,
      item: ChecklistProps['items'][number] | null,
    ) => void
    handleChecklistReorderKeydown: (
      event: KeyboardEvent,
      key: string,
      sectionId?: string,
    ) => void
    handleNewSectionKeydown: (event: KeyboardEvent) => void
    pageSectionLabel: (section: PageSectionEntry | PageSectionKey) => string
    removeChecklistItem: (
      item: ChecklistItemState,
      sectionId?: string,
    ) => Promise<void>
    /** Apply one cut's removed entries as one undo step. */
    cutChecklistSelection: (
      removed: ChecklistItemState[],
      sectionId?: string,
    ) => void
    /** Add one part of the cut in progress to the next undo. */
    registerPageCutUndo: (undo: () => void) => void
    /** FR-SECTION-153: notified after keyboard block movement completes. */
    onMovePageBlocks?: (
      ids: readonly string[],
      direction: -1 | 1,
      recorded: boolean,
    ) => void
    onRemoveBlockEnd: (id: PageSectionKey) => void
    saveHeadingSection: (id: string, value: string) => void
    saveSection: (id: string, html: string) => void
    scheduleHeadingSave: (id: string, value: string) => void
    scheduleSectionSave: (id: string, html: string) => void
    setHeadingLevel: (
      section: PageSectionEntry,
      level: HeadingLevel,
    ) => Promise<void>
    toggleChecklist: (
      item: ChecklistItemState,
      sectionId?: string,
    ) => Promise<void>
    togglePageReorderMode: () => void
    openViewSourceEditor: (id: SectionId) => void
    confirmRemoveSection: (key: string) => void
    dragOverPageSectionBody: (event: DragEvent, index: number) => void
    dropPageSectionBody: (event: DragEvent, index: number) => void
    /** FR-CANVAS-001: what a canvas block renders inside its frame. */
    canvasBlock?: Snippet<[PageSectionEntry]>
    /** FR-MAP-025: what a map block renders inside its frame. */
    mapBlock?: Snippet<[PageSectionEntry]>
    /**
     * DR-0037, FR-SECTION-077: what a view shows, resolved by its block id
     * on its page.
     */
    resolveView: (view: ViewBlockConfig) => ViewTarget
    /**
     * FR-CANVAS-141: the canvas of another page a view shows, drawn for a
     * reader: the view block, then the canvas block it shows.
     */
    viewCanvasBlock?: Snippet<[PageSectionEntry, PageSectionEntry]>
    updateRichTextReferences: (
      key: string,
      references: PageReference[],
    ) => void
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
    setLinkBlockLayout,
    setLinkBlockAlign,
    linkBlockAdded,
    setImageLayout,
    collaborationFor,
    remoteSelections,
    linkOptions,
    currentUserSummary,
    userDirectory,
    referenceValues,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    openUserProfile,
    loadReferenceTarget,
    tableHeaderSnippet,
    tableCellSnippet,
    tableActionsSnippet,
    tableToolsHeaderSnippet,
    activateTableSection,
    addTableRow,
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
    updateRichTextReferences,
  }: Props = $props()
  // Ids of this page's own elements, unique however many are on screen.
  const uid = $props.id()

  let selectionBridgeElement = $state<HTMLDivElement | null>(null)
  let selectionBridgeActive = $state(false)
  const flowSelectionHandles = new Map<string, RichTextSelectionHandle>()
  // The page's text is one editor bound to the page root, but while its
  // blocks are arranged, when each shows read-only in its place.
  const usePageRoot = $derived(!pageReorderMode)
  const pageBodyCollaboration = $derived(collaborationFor(PAGE_BODY_ROOT))

  /**
   * FR-SECTION-138: a view of a text block or heading moves like the block it
   * shows, without carets before or after it.
   */
  function showsText(section: PageSectionEntry | undefined): boolean {
    if (section?.type !== 'view' || section.draft || !section.view) {
      return false
    }
    const target = resolveView(section.view)
    return (
      target.status === 'ready' &&
      (target.block.type === 'text' || target.block.type === 'heading')
    )
  }

  function hasBlockCarets(section: PageSectionEntry | undefined): boolean {
    return isOpaqueSection(section) && !showsText(section)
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
      void addSectionBefore?.(beforeKey)
    },
    removeEmptyTextSection: (id) => removeEmptyTextSection(id),
    onRemoveBlockEnd: (id) => onRemoveBlockEnd(id),
    registerPageCutUndo: (undo) => registerPageCutUndo(undo),
    onMovePageBlocks: (ids, direction, recorded) =>
      onMovePageBlocks?.(ids, direction, recorded),
  })

  const bridge = createPageSelectionBridge({
    getElement: () => selectionBridgeElement,
    isUsePageRoot: () => usePageRoot,
    isPageCanWrite: () => pageCanWrite,
    getPageSections: () => pageSections,
    getFlowSelectionHandles: () => flowSelectionHandles,
    onActiveChange: (active) => {
      selectionBridgeActive = active
    },
    onSelectWholeBlock: caretNav.selectWholeBlock,
  })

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
    resolveView: (view) => resolveView(view),
    blobUrl: (id) => blobUrl(id),
    getReadQueuedImage: () => readQueuedImage,
    registerPageCutUndo: (undo) => registerPageCutUndo(undo),
  })

  const fileDrop = createPageFileDrop({
    getBridgeElement: () => selectionBridgeElement,
    isPageCanWrite: () => pageCanWrite,
    getFlowSelectionHandles: () => flowSelectionHandles,
  })

  onMount(() => {
    const detachGuard = bridge.attachSelectionChangeGuard()
    return () => {
      detachGuard()
      fileDrop.dispose()
    }
  })

  // The page is asked first about any copy, cut, or paste on it.
  $effect(() =>
    registerClipboardOwner(document.documentElement, {
      order: 'outer',
      copy: clipboard.copyPageSelection,
      paste: clipboard.pasteOutsidePageText,
    }),
  )

  // FR-SECTION-134, DR-0085: keep an arrow trail across the whole page
  // (title, properties table, and blocks) so every plain arrow key is retraced
  // by its opposite.
  $effect(() => {
    const element = selectionBridgeElement
    if (!element) return
    return installArrowTrail(element.closest<HTMLElement>('.page') ?? element)
  })

  // FR-SECTION-139, FR-SECTION-140, FR-CHECK-102: draw the caret bar on
  // focused read-only fields (views and read-only checklist entries).
  $effect(() => {
    const element = selectionBridgeElement
    if (!element) return
    return installReadOnlyCaret(element)
  })

  function registerFlowSelectionHandle(
    key: string,
    handle: RichTextSelectionHandle | null,
  ): void {
    if (handle) flowSelectionHandles.set(key, handle)
    else flowSelectionHandles.delete(key)
  }

  /**
   * FR-LINK-023: the page editor, which changes link blocks as steps of its
   * history; read when a change is made, so a reconnect's new editor is used.
   */
  function linkBlockEditor(): LinkBlockEditor | null {
    const handle = flowSelectionHandles.get('page-root')
    const { writePageBlock, showBlockAsLink } = handle ?? {}
    return writePageBlock && showBlockAsLink
      ? { writePageBlock, showBlockAsLink }
      : null
  }

  // FR-SECTION-132: track manual Load preview attempts that returned no preview.
  let linkPreviewFailed = $state<Record<string, boolean>>({})

  async function handleLoadLinkPreview(sectionId: SectionId): Promise<void> {
    if (!requestLinkBlockPreview) return
    if (linkPreviewFailed[sectionId]) {
      const next = { ...linkPreviewFailed }
      delete next[sectionId]
      linkPreviewFailed = next
    }
    const stored = await requestLinkBlockPreview(sectionId, linkBlockEditor)
    if (stored === false) {
      linkPreviewFailed = { ...linkPreviewFailed, [sectionId]: true }
    }
  }

  function focusOnMount(node: HTMLElement): void {
    node.focus()
  }

  function startSectionDrag(event: DragEvent, key: string): void {
    const target = event.target
    if (!(target instanceof Element)) return
    if (
      target === event.currentTarget ||
      target.closest('[data-page-block-handle]')
    ) {
      beginPageSectionDrag(event, key)
    }
  }

  let headingLevelDrafts = $state<Record<string, number>>({})

  /**
   * One page root: every section is a top-level node in document order. Text
   * and heading sections carry inline content; the rest are opaque widgets.
   */
  function sectionFlowInput(section: PageSectionEntry): FlowSectionInput {
    if (section.type === 'heading') {
      return {
        id: section.id,
        type: 'heading',
        value: headingDrafts.value[section.id] ?? section.value ?? '',
        level: headingLevelDrafts[section.id] ?? section.level ?? 2,
      }
    }
    if (section.type === 'text') {
      return {
        id: section.id,
        type: 'text',
        value: sectionDrafts.value[section.id] ?? section.value ?? '',
      }
    }
    // A type the app does not know stays a widget of its own kind; one that
    // names no type is the kind `unknown`, as the editor reads it back
    // (`widgetKind`, FR-SECTION-118).
    return { id: section.id, type: 'widget', widget: section.type || 'unknown' }
  }

  const pageFlowInputs = $derived(pageSections.map(sectionFlowInput))

  const sectionIndex = (id: string): number =>
    pageSections.findIndex((section) => section.id === id)

  function setFlowDraft(section: SerializedFlowSection): void {
    if (section.type === 'heading') {
      if (headingDrafts.value[section.id] === section.value) return
      headingDrafts.value = {
        ...headingDrafts.value,
        [section.id]: section.value,
      }
      return
    }
    if (sectionDrafts.value[section.id] === section.value) return
    sectionDrafts.value = {
      ...sectionDrafts.value,
      [section.id]: section.value,
    }
  }

  function handleFlowChange(sections: SerializedFlowSection[]): void {
    for (const section of sections) {
      // Opaque sections are not part of the page text document.
      if (section.type === 'widget') continue
      if (section.type === 'heading') {
        const source = pageSections.find((entry) => entry.id === section.id)
        const level = section.level ?? 2
        if (
          pageCanWrite &&
          source?.type === 'heading' &&
          (headingLevelDrafts[section.id] ?? source.level ?? 2) !== level
        ) {
          headingLevelDrafts = {
            ...headingLevelDrafts,
            [section.id]: level,
          }
          void setHeadingLevel(source, level as 1 | 2 | 3)
        }
        if (headingDrafts.value[section.id] === section.value) continue
        if (collabDoc) setFlowDraft(section)
        scheduleHeadingSave(section.id, section.value)
        continue
      }
      if (sectionDrafts.value[section.id] === section.value) continue
      if (collabDoc) setFlowDraft(section)
      scheduleSectionSave(section.id, section.value)
    }
  }

  function handleFlowBlur(sections: SerializedFlowSection[]): void {
    for (const section of sections) {
      if (section.type === 'widget') continue
      if (section.type === 'heading') {
        saveHeadingSection(section.id, section.value)
      } else {
        saveSection(section.id, section.value)
      }
    }
  }

  function handleFlowReferences(
    references: PageReference[],
    sectionId?: string,
  ): void {
    if (sectionId) updateRichTextReferences(sectionId, references)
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
    if (!sectionId) return
    return applyTextSectionCommand(
      sectionId,
      commandId,
      html,
      insert
        ? (sections, replaceEmpty, inside) =>
            insert(sections.map(sectionFlowInput), sections, replaceEmpty, inside)
        : undefined,
    )
  }

  function handleFlowEnter(sectionId?: string): void {
    if (sectionId) void addSectionAfter(sectionId)
  }

  function handleFlowNavigate(
    direction: 'previous' | 'next',
    sectionId?: string,
    axis: ArrowAxis = 'line',
  ): void {
    if (!sectionId) return
    const delta: -1 | 1 = direction === 'previous' ? -1 : 1
    focusAdjacentPageSection(
      sectionId,
      delta,
      axis === 'character'
        ? { blocksOnly: delta < 0, columnX: null }
        : undefined,
    )
  }

  /**
   * FR-SECTION-138, FR-SECTION-139: leaving a view of text or a heading moves
   * as leaving the block it shows does — sideways onto a neighbouring block's
   * edge caret when it has one, otherwise into its start or end; vertically
   * keeping the caret column.
   */
  function leaveViewedText(
    sectionId: string,
    direction: -1 | 1,
    axis: ArrowAxis,
  ): void {
    if (axis === 'character') {
      const index = pageSections.findIndex((entry) => entry.id === sectionId)
      const next = index >= 0 ? pageSections[index + direction] : undefined
      if (
        hasBlockCarets(next) &&
        next &&
        (direction > 0
          ? focusBlockStart(next.id, 1)
          : focusBlockEnd(next.id, -1))
      ) {
        return
      }
      focusAdjacentPageSection(sectionId, direction, {
        blocksOnly: direction < 0,
        columnX: null,
      })
      return
    }
    focusAdjacentPageSection(sectionId, direction)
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
      {#if newSectionDraft.value.trim().startsWith('/')}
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
  <!-- FR-SECTION-098, FR-SECTION-138: only an opaque block (not a view of
       text or heading) has a caret position after it; the end of a text or
       heading block is a position in its own text. -->
  {#if pageCanWrite && hasBlockCarets(pageSections.find((entry) => entry.id === sectionId))}
    <!-- FR-SECTION-050, FR-SECTION-097: an empty editing host, so the caret
         shown here is the browser's own and blinks as the caret in text does
         (blockCaret.ts). Nothing is ever typed into it. -->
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
    {beginChecklistDrag}
    {commitChecklistDraft}
    {setChecklistDraftLabel}
    {dragOverChecklistSlot}
    {dropChecklistSlot}
    {endChecklistDrag}
    {focusAdjacentChecklistEntry}
    {leaveViewedText}
    {handleChecklistDraftEnter}
    {navigateChecklistDraft}
    {backspaceEmptyChecklistEntry}
    {handleChecklistReorderKeydown}
    {removeChecklistItem}
    {cutChecklistSelection}
    {toggleChecklist}
    {tableConfigFor}
    {tableHeaderSnippet}
    {tableCellSnippet}
    {tableActionsSnippet}
    {tableToolsHeaderSnippet}
    {activateTableSection}
    {addTableRow}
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
    pressImageBlock={bridge.pressImageBlock}
    clickImageBlock={bridge.clickImageBlock}
    selectWholeBlock={caretNav.selectWholeBlock}
    imageBlockKeydown={caretNav.imageBlockKeydown}
    {collaborationFor}
    {remoteSelections}
    {linkOptions}
    {currentUserSummary}
    {userDirectory}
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
  {@const section = pageSections.find((entry) => entry.id === sectionId)}
  {#if section}
    {@render renderedSection(section, sectionIndex(sectionId))}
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
      {#await import('@/lib/components/editor/RichTextEditor.svelte')}
        <div class="rich-text-loading skeleton" aria-hidden="true"></div>
      {:then { default: RichTextEditor }}
        {@const collaboration = pageBodyCollaboration}
        <!-- A reconnect replaces the Y.Doc. Remount so the editor binds to the
             new document instead of keeping the old awareness and fragment. -->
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
            currentUser={currentUserSummary}
            referenceValueResolver={resolveReferenceValue}
            referencePropertyValueResolver={resolveReferencePropertyValue}
            onOpenReference={openDocumentReference}
            onOpenUser={openUserProfile}
            {loadReferenceTarget}
            {onError}
            {referenceValues}
            sectionContext={{
              widget: sectionWidget,
              dropzone,
              draft: sectionDraft,
              caret: blockEndCaret,
              indexOf: sectionIndex,
            }}
            onFlowSectionsChange={handleFlowChange}
            onFlowBlur={handleFlowBlur}
            onDiscardEmptySection={(id) => saveSection(id, '')}
            onBackspaceEmptySection={caretNav.handleBackspaceEmptySection}
            onRemoveCoveredSections={removeCoveredSections}
            onreferenceschange={handleFlowReferences}
            onEnterAtEnd={handleFlowEnter}
            sectionCommands={editorSectionCommands}
            onSectionCommand={handleFlowCommand}
            onNavigateSection={handleFlowNavigate}
            onpastechecklist={(entries, sectionId) =>
              checklistPasteSection(
                sectionId ?? inputs[0]?.id ?? '',
                entries,
              )}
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
            onselectionhandle={(handle) =>
              registerFlowSelectionHandle(key, handle)}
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
  contenteditable={selectionBridgeActive ? 'true' : undefined}
  data-selection-bridge={selectionBridgeActive ? 'true' : undefined}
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
      {@render flowEditor('page-root', pageFlowInputs)}
    {/if}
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
  <!-- FR-IMAGE-008, FR-FILE-004: a progress element, not a live region, for
       this interim state. -->
  {@const totalUploads = imageUploads + fileUploads}
  <div class="image-upload-status">
    <progress
      class="image-upload-spinner"
      aria-labelledby={`${uid}-image-uploads`}
    ></progress>
    <span id={`${uid}-image-uploads`}>
      {#if fileUploads === 0}
        {imageUploads === 1
          ? 'Uploading image…'
          : `Uploading ${imageUploads} images…`}
      {:else if imageUploads === 0}
        {fileUploads === 1
          ? 'Uploading file…'
          : `Uploading ${fileUploads} files…`}
      {:else}
        {`Uploading ${totalUploads} files…`}
      {/if}
    </span>
  </div>
{/if}
{@render tableColumnEditor()}
{@render viewSourceEditor()}
{@render dropzone(pageSections.length)}
