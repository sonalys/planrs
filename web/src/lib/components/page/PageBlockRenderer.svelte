<script lang="ts">
  import type { ComponentProps, Snippet } from "svelte";
  import type ChecklistBlock from "@/lib/components/checklist/ChecklistBlock.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    lazyLinkedTableView,
    lazyLocalTableView,
  } from "@/lib/components/table/lazyTables";
  import {
    lazyChecklistBlock,
    lazyCommentsBlock,
    lazyEmbedBlock,
    lazyFileBlock,
    lazyImageBlock,
    lazyLinkBlock,
    lazyMathBlock,
    lazyPollBlock,
    lazyRecurringTasksBlock,
  } from "./lazyBlocks";
  import type LinkedTableView from "@/lib/components/table/LinkedTableView.svelte";
  import type LocalTableView from "@/lib/components/table/LocalTableView.svelte";
  import type TableBlock from "@/lib/components/table/TableBlock.svelte";
  import {
    clearBlockCaret,
    hideBlockCaret,
    refuseBlockCaretInput,
    showBlockCaret,
  } from "@/lib/editor/blockCaret";
  import { opaqueBlockSelection } from "@/lib/editor/blockSelection";
  import type { ChecklistClipboardEntry } from "@/lib/editor/checklistClipboard";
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
  import type {
    BlobQueueEvent,
    ImageBlockEditorSource,
    ImageLayout,
    QueuedImageStatus,
  } from "@/lib/models/page/image";
  import {
    type LinkBlockEditorSource,
    type LinkCardAlign,
    type LinkCardLayout,
    linkBlockAlign,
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
    PageSectionEntry,
    TableSectionConfig,
    ViewBlockConfig,
    ViewTarget,
  } from "@/lib/models/types";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import BlockPlaceholder, {
    reportBlockError,
  } from "./BlockPlaceholder.svelte";
  import ViewTextContent from "./ViewTextContent.svelte";

  type PageSectionKey = string;

  type ChecklistProps = ComponentProps<typeof ChecklistBlock>;
  type TableProps = ComponentProps<typeof TableBlock>;

  interface Props {
    section: PageSectionEntry;
    index: number;
    pageCanWrite: boolean;
    pageReorderMode: boolean;
    sharePlacementMode?: boolean;
    arrangeActiveSection: string | null;
    arrangeSelection: string[];
    pageSectionDragKeys: string[];
    blockEndCaret: Snippet<[string]>;
    pageSectionLabel: (section: PageSectionEntry | PageSectionKey) => string;
    startSectionDrag: (event: DragEvent, key: string) => void;
    endPageSectionDrag: () => void;
    dragOverPageSectionBody: (event: DragEvent, index: number) => void;
    dropPageSectionBody: (event: DragEvent, index: number) => void;
    confirmRemoveSection: (key: string) => void;
    removePlaceholderBlock: (sectionId: string) => void;
    blockStartKeydown: (event: KeyboardEvent, sectionId: string) => void;
    viewTableConfigs: Record<string, TableSectionConfig>;
    viewTableStatuses: Record<string, "idle" | "loading" | "ready" | "error">;
    viewTableErrors: Record<string, string>;
    viewTableHeaderSnippet: ComponentProps<
      typeof LinkedTableView
    >["headerSnippet"];
    viewTableCellSnippet: ComponentProps<typeof LinkedTableView>["cellSnippet"];
    discardViewDraft: (sectionId: string) => void;
    openViewSourceEditor: (id: SectionId) => void;
    resolveView: (view: ViewBlockConfig) => ViewTarget;
    viewCanvasBlock?: Snippet<[PageSectionEntry, PageSectionEntry]>;
    viewMapBlock?: Snippet<[PageSectionEntry, PageSectionEntry]>;
    canvasBlock?: Snippet<[PageSectionEntry]>;
    mapBlock?: Snippet<[PageSectionEntry]>;
    checklistItemsFor: (sectionId: string) => ChecklistProps["items"];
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
    addChecklistItemAfter: (
      item: ChecklistItemState,
      sectionId: string,
    ) => "keep" | undefined;
    beginChecklistDrag: (
      event: DragEvent,
      key: string,
      sectionId: string,
    ) => void;
    commitChecklistDraft: (html: string, key?: string) => Promise<void>;
    setChecklistDraftLabel: (html: string, key: string) => void;
    dragOverChecklistSlot: (
      event: DragEvent,
      sectionId: string,
      index: number,
    ) => void;
    dropChecklistSlot: (
      event: DragEvent,
      sectionId: string,
      index: number,
    ) => void;
    endChecklistDrag: () => void;
    focusAdjacentChecklistEntry: (
      item: ChecklistItemState,
      direction: -1 | 1,
      sectionId: string,
      axis?: ArrowAxis,
    ) => void;
    leaveViewedText?: (
      sectionId: string,
      direction: -1 | 1,
      axis: ArrowAxis,
    ) => void;
    leaveRecurringSection?: (
      sectionId: string,
      direction: -1 | 1,
      axis: ArrowAxis,
    ) => void;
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
    removeChecklistItem: (
      item: ChecklistItemState,
      sectionId?: string,
    ) => Promise<void>;
    cutChecklistSelection: (
      removed: ChecklistItemState[],
      sectionId?: string,
    ) => void;
    beginChecklistDraft?: (
      afterTargetId: DocumentId | null,
      sectionId: string,
    ) => void;
    toggleChecklist: (
      item: ChecklistItemState,
      sectionId?: string,
    ) => Promise<void>;
    tableConfigFor: (sectionId: string) => TableSectionConfig;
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
    beginTableColumnDrag: (event: DragEvent, columnId: ColumnId) => void;
    beginTableRowDrag: (event: DragEvent, rowRef: TableRowKey) => void;
    dragOverTableColumn: (event: DragEvent, columnId: string) => void;
    dragOverTableRow: (event: DragEvent, rowRef: TableRowKey) => void;
    dropTableColumn: (event: DragEvent, columnId: string) => void;
    dropTableRow: (event: DragEvent, rowRef: TableRowKey) => void;
    endTableColumnDrag: () => void;
    endTableRowDrag: () => void;
    networkOnline: boolean;
    blobUrl: (id: DocumentId) => string;
    hasQueuedUpload?: (id: DocumentId) => Promise<boolean>;
    readQueuedImage?: (id: DocumentId) => Promise<Blob | null>;
    readOfflineOwnedBlob?: (id: DocumentId) => Promise<Blob | null>;
    queuedImageStatus?: (id: DocumentId) => QueuedImageStatus | null;
    watchBlobQueue?: (
      listener: (blob: DocumentId, event: BlobQueueEvent) => void,
    ) => () => void;
    onBlobDownloaded?: (id: DocumentId, data: Blob) => void;
    restoreMissingBlob?: (id: DocumentId) => Promise<boolean>;
    setImageLayout?: (
      id: SectionId,
      layout: ImageLayout,
      editor: ImageBlockEditorSource,
    ) => unknown;
    linkBlockEditor: LinkBlockEditorSource;
    linkPreviewPending?: (id: string) => boolean;
    linkPreviewFailed: boolean;
    onLoadLinkPreview?: (sectionId: SectionId) => void;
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
    pressImageBlock: (event: MouseEvent, sectionId: string) => void;
    clickImageBlock: (event: MouseEvent, sectionId: string) => void;
    selectWholeBlock: (sectionId: string, focus: HTMLElement) => void;
    imageBlockKeydown: (event: KeyboardEvent, sectionId: string) => void;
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
    onError?: (message: string) => void;
    updateRichTextReferences: (
      key: string,
      references: PageReference[],
    ) => void;
  }

  let {
    section,
    index,
    pageCanWrite,
    pageReorderMode,
    sharePlacementMode = false,
    arrangeActiveSection,
    arrangeSelection,
    pageSectionDragKeys,
    blockEndCaret,
    pageSectionLabel,
    startSectionDrag,
    endPageSectionDrag,
    dragOverPageSectionBody,
    dropPageSectionBody,
    confirmRemoveSection,
    removePlaceholderBlock,
    blockStartKeydown,
    viewTableConfigs,
    viewTableStatuses,
    viewTableErrors,
    viewTableHeaderSnippet,
    viewTableCellSnippet,
    discardViewDraft,
    openViewSourceEditor,
    resolveView,
    viewCanvasBlock,
    viewMapBlock,
    canvasBlock,
    mapBlock,
    checklistItemsFor,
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
    addChecklistItemAfter,
    beginChecklistDrag,
    commitChecklistDraft,
    setChecklistDraftLabel,
    dragOverChecklistSlot,
    dropChecklistSlot,
    endChecklistDrag,
    focusAdjacentChecklistEntry,
    leaveViewedText,
    leaveRecurringSection,
    handleChecklistDraftEnter,
    navigateChecklistDraft,
    backspaceChecklistEntryStart,
    backspaceEmptyChecklistEntry,
    handleChecklistReorderKeydown,
    removeChecklistItem,
    cutChecklistSelection,
    toggleChecklist,
    tableConfigFor,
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
    beginTableColumnDrag,
    beginTableRowDrag,
    dragOverTableColumn,
    dragOverTableRow,
    dropTableColumn,
    dropTableRow,
    endTableColumnDrag,
    endTableRowDrag,
    networkOnline,
    blobUrl,
    hasQueuedUpload,
    readQueuedImage,
    readOfflineOwnedBlob,
    queuedImageStatus,
    watchBlobQueue,
    onBlobDownloaded,
    restoreMissingBlob,
    setImageLayout,
    linkBlockEditor,
    linkPreviewPending,
    linkPreviewFailed,
    onLoadLinkPreview,
    showLinkBlockAsLink,
    setLinkBlockLink,
    setLinkBlockLayout,
    setLinkBlockAlign,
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
    pressImageBlock,
    clickImageBlock,
    selectWholeBlock,
    imageBlockKeydown,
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
    onError,
    updateRichTextReferences,
  }: Props = $props();

  function linkAlignAttribute(link: unknown): "center" | "right" | undefined {
    const align = linkBlockAlign(link);
    return align === "left" ? undefined : align;
  }

  function viewSourceTitle(entry: PageSectionEntry): string {
    const id = entry.view?.$ref;
    if (!id) return "";
    return (
      linkOptions?.find((option) => option.id === id)?.title ?? "Source page"
    );
  }

  const viewTarget = $derived(
    section.type === "view" && !section.draft && section.view
      ? resolveView(section.view)
      : null,
  );
  const showsTextView = $derived(
    viewTarget?.status === "ready" &&
      (viewTarget.block.type === "text" || viewTarget.block.type === "heading"),
  );
  const blockInert = $derived(
    pageReorderMode ||
      (sharePlacementMode &&
        section.type !== "canvas" &&
        section.type !== "map"),
  );
</script>

{#snippet pageSectionArrangeChrome(key: PageSectionKey)}
  {#if pageReorderMode && pageCanWrite}
    {#if arrangeSelection.includes(key)}
      <div class="page-block-arrange-frame" aria-hidden="true"></div>
    {/if}
    <div class="page-block-rail-right">
      <button
        type="button"
        class="page-block-arrange-delete"
        title="Delete section"
        aria-label="Delete section"
        onclick={() => confirmRemoveSection(key)}
      >
        <Icon name="trash" />
      </button>
    </div>
  {/if}
{/snippet}

{#snippet viewSourceBanner(entry: PageSectionEntry, target: ViewTarget | null)}
  {#if entry.type === "view" && !entry.draft && (entry.view?.$ref || target)}
    {@const sourceId = entry.view?.$ref ?? null}
    {@const sourceBlock = entry.view?.block ?? null}
    {@const sourceTitle = viewSourceTitle(entry)}
    <div class="view-block-source">
      {#if pageCanWrite}
        <button
          type="button"
          class="view-source-link"
          data-view-remap={entry.id}
          title="Change this view's source"
          aria-label="Change view source"
          onclick={() => openViewSourceEditor(entry.id)}
        >
          <Icon name="clip" size={12} />
        </button>
        {#if target?.status === "error"}
          <span class="view-source-broken-icon" aria-hidden="true">
            <Icon name="alert-circle" size={12} />
          </span>
        {/if}
      {:else}
        <span
          class="view-source-icon"
          class:view-source-broken={target?.status === "error"}
          aria-hidden="true"
        >
          <Icon
            name={target?.status === "error" ? "alert-circle" : "clip"}
            size={12}
          />
        </span>
      {/if}
      {#if sourceId && target?.status !== "error"}
        <button
          type="button"
          class="view-open-source"
          title={`Open source page: ${sourceTitle}`}
          aria-label={`Open source page: ${sourceTitle}`}
          onclick={() => openDocumentReference(sourceId, sourceBlock, null)}
        >
          <span class="view-source-label">{sourceTitle}</span>
          <span class="view-source-open-hint" aria-hidden="true">↗</span>
        </button>
      {:else if target?.status === "error"}
        <span class="view-source-static view-source-broken">
          <span class="view-source-label">Broken view</span>
        </span>
      {:else}
        <span class="view-source-static">
          <span class="view-source-label">Live view</span>
        </span>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet blockPlaceholder(
  entry: PageSectionEntry,
  reason: "failed" | "unknown",
)}
  <div
    class="page-block-content"
    data-focus-key={entry.id}
    inert={blockInert}
    use:opaqueBlockSelection
  >
    <BlockPlaceholder
      type={entry.type}
      {reason}
      onRemove={pageCanWrite
        ? () => removePlaceholderBlock(entry.id)
        : undefined}
    />
  </div>
{/snippet}

{#snippet blockStartCaret(sectionId: PageSectionKey)}
  {#if pageCanWrite}
    <div
      class="block-start-caret"
      role="textbox"
      aria-multiline="false"
      contenteditable="true"
      inputmode="none"
      spellcheck="false"
      tabindex="-1"
      data-block-start={sectionId}
      aria-label="Before block"
      onfocus={(event) => showBlockCaret(event.currentTarget)}
      onblur={(event) => hideBlockCaret(event.currentTarget)}
      onbeforeinput={refuseBlockCaretInput}
      oninput={(event) => clearBlockCaret(event.currentTarget, event)}
      oncompositionend={(event) => clearBlockCaret(event.currentTarget, event)}
      onkeydown={(event) => blockStartKeydown(event, sectionId)}
    ></div>
  {/if}
{/snippet}

{#if section.type === "checklist" || (viewTarget?.status === "ready" && viewTarget.block.type === "checklist")}
  {@const readOnlyView = section.type === "view"}
  <section
    class="block checklist-block page-block"
    class:view-block={readOnlyView}
    data-view-link={readOnlyView ? section.id : undefined}
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const ChecklistBlockComp = lazyChecklistBlock.get()}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="page-block-content"
        data-focus-key={section.id}
        tabindex={readOnlyView ? -1 : undefined}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if readOnlyView}
          {@render viewSourceBanner(section, viewTarget)}
        {/if}
        {#if ChecklistBlockComp}
          <ChecklistBlockComp
            items={checklistItemsFor(section.id)}
            draft={checklistDraft?.sectionId === section.id
              ? checklistDraft
              : null}
            supported={checklistSupported}
            labelName={checklistLabelName}
            dragKey={checklistDragKey}
            drop={checklistDrop}
            dropActive={!readOnlyView && checklistDragSection === section.id}
            reorderable={!readOnlyView}
            canWriteSource={() => !readOnlyView && pageCanWrite}
            itemCanWrite={(item) => !readOnlyView && checklistItemCanWrite(item)}
            onPasteEntries={(item, entries) =>
              checklistPasteEntries(item, entries, section.id)}
            onIndent={(item, direction) =>
              checklistIndent(item, direction, section.id)}
            collaborationFor={readOnlyView
              ? (key) => {
                  const entry = collaborationFor(key);
                  return entry ? { ...entry, disableAwareness: true } : null;
                }
              : collaborationFor}
            remoteSelections={readOnlyView ? {} : remoteSelections}
            {linkOptions}
            currentUser={currentUserSummary}
            users={userDirectory}
            {groups}
            {referenceValues}
            {resolveReferenceValue}
            {resolveReferencePropertyValue}
            {openDocumentReference}
            openUser={openUserProfile}
            {loadReferenceTarget}
            {onError}
            onToggle={(item) => void toggleChecklist(item, section.id)}
            onRemove={(item) => void removeChecklistItem(item, section.id)}
            onCutSelection={(removed) =>
              cutChecklistSelection(removed, section.id)}
            onEnterItem={(item) => addChecklistItemAfter(item, section.id)}
            onDraftEnter={(html) => handleChecklistDraftEnter(section.id, html)}
            onDraftLabel={setChecklistDraftLabel}
            onDraftBlur={(html, key) => void commitChecklistDraft(html, key)}
            onDraftIndent={checklistDraftIndent}
            onDraftNavigate={(direction) =>
              navigateChecklistDraft(direction, section.id)}
            onBackspaceItemStart={readOnlyView
              ? undefined
              : (item) =>
                  backspaceChecklistEntryStart?.(section.id, item) ?? false}
            onBackspaceEmptyItem={(item) =>
              backspaceEmptyChecklistEntry?.(section.id, item)}
            onDraftBackspaceStart={readOnlyView
              ? undefined
              : (html) =>
                  backspaceChecklistEntryStart?.(section.id, null, html) ??
                  false}
            onDraftBackspace={() =>
              backspaceEmptyChecklistEntry?.(section.id, null)}
            onReferencesChange={(item, ids) =>
              updateRichTextReferences(`checklist:${item.targetId}`, ids)}
            onFocusAdjacent={(item, direction, axis) =>
              focusAdjacentChecklistEntry(item, direction, section.id, axis)}
            onDragStart={(event, key) =>
              beginChecklistDrag(event, key, section.id)}
            onDragEnd={endChecklistDrag}
            onSlotDragOver={(event, slotIndex) =>
              dragOverChecklistSlot(event, section.id, slotIndex)}
            onSlotDrop={(event, slotIndex) =>
              dropChecklistSlot(event, section.id, slotIndex)}
            onReorderKeydown={(event, key) =>
              handleChecklistReorderKeydown(event, key, section.id)}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "view"}
  <section
    class="block page-block view-block"
    class:view-block-broken={viewTarget?.status === "error"}
    class:table-block={viewTarget?.status === "ready" &&
      viewTarget.block.type === "table"}
    class:canvas-view-block={viewTarget?.status === "ready" &&
      viewTarget.block.type === "canvas"}
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-view-link={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      <div
        class="page-block-content"
        data-focus-key={section.id}
        tabindex="-1"
        inert={blockInert}
        use:opaqueBlockSelection={!showsTextView}
      >
        {@render viewSourceBanner(section, viewTarget)}
        {#if viewTarget?.status === "loading"}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {:else if viewTarget?.status === "error"}
          <p class="view-block-message view-block-error" role="alert"><Icon name="alert-circle" size={14} /><span>{viewTarget.message}</span></p>
        {:else if viewTarget?.block.type === "table"}
          {@const LinkedTableView = lazyLinkedTableView.get()}
          {#if LinkedTableView}
            <LinkedTableView
              config={viewTableConfigs[section.id] ?? null}
              status={viewTableStatuses[section.id] ?? "ready"}
              error={viewTableErrors[section.id] ?? ""}
              tableId={section.id}
              headerSnippet={viewTableHeaderSnippet}
              cellSnippet={viewTableCellSnippet}
              sortLookups={tableSortLookups}
            />
          {:else}
            <div class="rich-text-loading skeleton" aria-hidden="true"></div>
          {/if}
        {:else if viewTarget?.block.type === "canvas"}
          {@render viewCanvasBlock?.(section, viewTarget.block)}
        {:else if viewTarget?.block.type === "map"}
          {@render viewMapBlock?.(section, viewTarget.block)}
        {:else if viewTarget}
          <ViewTextContent
            content={viewTarget.content}
            editorProps={{
              referenceValues,
              resolveReferenceValue,
              resolveReferencePropertyValue,
              openDocumentReference,
              openUser: openUserProfile,
              loadReferenceTarget,
              users: userDirectory,
              groups,
              currentUser: currentUserSummary,
              linkOptions,
            }}
            onNavigate={leaveViewedText
              ? (direction, axis) =>
                  leaveViewedText(
                    section.id,
                    direction === "previous" ? -1 : 1,
                    axis,
                  )
              : undefined}
          />
        {:else}
          <button
            type="button"
            class="view-source-draft"
            data-view-draft={section.id}
            aria-label="Link a view source"
            onmousedown={(event) => event.preventDefault()}
            onclick={() => openViewSourceEditor(section.id)}
            onkeydown={(event) => {
              if (event.key === "Backspace" || event.key === "Delete") {
                event.preventDefault();
                discardViewDraft(section.id);
              }
            }}
            onfocusout={(event) => {
              const next = event.relatedTarget;
              if (
                next instanceof Element &&
                next.closest(".table-cell-setup")
              ) {
                return;
              }
              discardViewDraft(section.id);
            }}
          >
            <Icon name="clip" />
            <span>Link a view source</span>
          </button>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "canvas"}
  <section
    class="block canvas-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {@render canvasBlock?.(section)}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "image"}
      <section
    class="block image-section page-block"
    data-align={section.image?.align ?? undefined}
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const ImageBlockComp = lazyImageBlock.get()}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        onmousedown={(event) => pressImageBlock(event, section.id)}
        onclick={(event) => clickImageBlock(event, section.id)}
        onfocusin={(event) => {
          if (
            event.target instanceof HTMLElement &&
            event.target.matches(".image-block-focus")
          ) {
            selectWholeBlock(section.id, event.target);
          }
        }}
        onkeydown={(event) => imageBlockKeydown(event, section.id)}
      >
        {#if ImageBlockComp}
          <ImageBlockComp
            image={section.image}
            eager={index < 3}
            canWrite={pageCanWrite && !pageReorderMode}
            {networkOnline}
            {blobUrl}
            {readQueuedImage}
            {readOfflineOwnedBlob}
            {queuedImageStatus}
            {watchBlobQueue}
            {onBlobDownloaded}
            {restoreMissingBlob}
            onlayout={setImageLayout
              ? (layout) => setImageLayout(section.id, layout, linkBlockEditor)
              : undefined}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "link"}
  <section
    class="block link-section-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-align={linkAlignAttribute(section.link)}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const LinkBlockComp = lazyLinkBlock.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if LinkBlockComp}
          <LinkBlockComp
            link={section.link}
            loading={linkPreviewPending?.(section.id) ?? false}
            canWrite={pageCanWrite}
            online={networkOnline}
            {blobUrl}
            onShowAsLink={showLinkBlockAsLink
              ? (override) =>
                  showLinkBlockAsLink(section.id, linkBlockEditor, override)
              : undefined}
            onSetLink={setLinkBlockLink
              ? (href, label, layout) =>
                  setLinkBlockLink(
                    section.id,
                    href,
                    label,
                    layout,
                    linkBlockEditor,
                  )
              : undefined}
            onLoadPreview={onLoadLinkPreview
              ? () => onLoadLinkPreview(section.id)
              : undefined}
            onLayoutChange={setLinkBlockLayout
              ? (layout) =>
                  setLinkBlockLayout(section.id, layout, linkBlockEditor)
              : undefined}
            onAlignChange={setLinkBlockAlign
              ? (align) => setLinkBlockAlign(section.id, align, linkBlockEditor)
              : undefined}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
        {#if linkPreviewFailed && !section.link?.preview && !linkPreviewPending?.(section.id)}
          <p class="link-preview-feedback" role="status">
            Preview unavailable for this link.
          </p>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "table"}
  <section
    class="block table-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const LocalTableView = lazyLocalTableView.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
        onpointerdowncapture={() => activateTableSection(section.id)}
        onfocusincapture={() => activateTableSection(section.id)}
      >
        {#if LocalTableView}
          <LocalTableView
            sectionId={section.id}
            config={tableConfigFor(section.id)}
            {pageCanWrite}
            dragEnabled={pageCanWrite && tableCellEdit === null}
            columnDrag={tableColumnDrag}
            columnDrop={tableColumnDrop}
            rowDrag={tableRowDragSection === section.id ? tableRowDrag : null}
            rowDrop={tableRowDragSection === section.id ? tableRowDrop : null}
            onColumnDragStart={(event, columnId) =>
              beginTableColumnDrag(event, columnId as ColumnId)}
            onColumnDragEnd={endTableColumnDrag}
            onColumnDragOver={(event, columnId) =>
              dragOverTableColumn(event, columnId)}
            onColumnDrop={(event, columnId) => dropTableColumn(event, columnId)}
            onRowDragStart={(event, rowRef) => beginTableRowDrag(event, rowRef)}
            onRowDragEnd={endTableRowDrag}
            onRowDragOver={(event, rowRef) => dragOverTableRow(event, rowRef)}
            onRowDrop={(event, rowRef) => dropTableRow(event, rowRef)}
            onAddRow={addTableRow
              ? (options) => addTableRow(section.id, options)
              : undefined}
            onOpenRowMenu={openTableRowMenu
              ? (rowRef, point) => openTableRowMenu(section.id, rowRef, point)
              : undefined}
            headerSnippet={tableHeaderSnippet}
            cellSnippet={tableCellSnippet}
            rowHandleSnippet={tableRowHandleSnippet}
            sortLookups={tableSortLookups}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "poll"}
    <section
    class="block poll-section page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const PollBlockComp = lazyPollBlock.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if PollBlockComp}
          <PollBlockComp
            poll={section.poll}
            options={pollOptionsFor?.(section.id) ?? []}
            canWrite={pageCanWrite && !pageReorderMode}
            {networkOnline}
            currentUserId={currentUserSummary?.id ?? null}
            users={userDirectory}
            {linkOptions}
            {referenceValues}
            {loadReferenceTarget}
            {openDocumentReference}
            onVote={onPollVote
              ? (optionId) => onPollVote(section.id, optionId)
              : undefined}
            onUpdatePoll={onUpdatePollConfig
              ? (next) => onUpdatePollConfig(section.id, next)
              : undefined}
            onAddOption={onAddPollOption
              ? (label) => onAddPollOption(section.id, label)
              : undefined}
            onRenameOption={onRenamePollOption
              ? (optionId, label) =>
                  onRenamePollOption(section.id, optionId, label)
              : undefined}
            onRemoveOption={onRemovePollOption
              ? (optionId) => onRemovePollOption(section.id, optionId)
              : undefined}
            onOpenUser={openUserProfile}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "map"}
    <section
    class="block map-section page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {@render mapBlock?.(section)}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "file"}
    <section
    class="block file-section-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const FileBlockComp = lazyFileBlock.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if FileBlockComp}
          <FileBlockComp
            file={section.file}
            eager={index < 3}
            canWrite={pageCanWrite && !pageReorderMode}
            {networkOnline}
            {blobUrl}
            {hasQueuedUpload}
            {readQueuedImage}
            {readOfflineOwnedBlob}
            {queuedImageStatus}
            {watchBlobQueue}
            {onBlobDownloaded}
            {restoreMissingBlob}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "math"}
    <section
    class="block math-section page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const MathBlockComp = lazyMathBlock.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if MathBlockComp}
          <MathBlockComp
            math={section.math}
            canWrite={pageCanWrite && !pageReorderMode}
            onChange={onSetMathConfig
              ? (next) => onSetMathConfig(section.id, next, linkBlockEditor)
              : undefined}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "embed"}
    <section
    class="block embed-section-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const EmbedBlockComp = lazyEmbedBlock.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if EmbedBlockComp}
          <EmbedBlockComp
            embed={section.embed}
            canWrite={pageCanWrite && !pageReorderMode}
            {networkOnline}
            onChange={onSetEmbedConfig
              ? (next) => onSetEmbedConfig(section.id, next, linkBlockEditor)
              : undefined}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "comments"}
    <section
    class="block comments-section page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const CommentsBlockComp = lazyCommentsBlock.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if CommentsBlockComp}
          <CommentsBlockComp
            commentsConfig={section.comments}
            comments={commentsFor?.(section.id) ?? []}
            focusedCommentId={focusedBlockId}
            sectionFocused={focusedBlockId === section.id}
            canWrite={pageCanWrite && !pageReorderMode}
            currentUserId={currentUserSummary?.id ?? null}
            currentUser={currentUserSummary}
            users={userDirectory}
            {groups}
            {linkOptions}
            {referenceValues}
            {resolveReferenceValue}
            {resolveReferencePropertyValue}
            {openDocumentReference}
            {loadReferenceTarget}
            {onError}
            onReferencesChange={(commentId, refs) =>
              updateRichTextReferences(`comment:${commentId}`, refs)}
            onAddComment={onAddComment
              ? (body, replyTo) => onAddComment(section.id, body, replyTo)
              : undefined}
            onEditComment={onEditComment
              ? (commentId, body) => onEditComment(section.id, commentId, body)
              : undefined}
            onToggleResolved={onToggleCommentResolved
              ? (commentId) => onToggleCommentResolved(section.id, commentId)
              : undefined}
            onToggleLike={onToggleCommentLike
              ? (commentId) => onToggleCommentLike(section.id, commentId)
              : undefined}
            onToggleDislike={onToggleCommentDislike
              ? (commentId) => onToggleCommentDislike(section.id, commentId)
              : undefined}
            onToggleReaction={onToggleCommentReaction
              ? (commentId, emoji) =>
                  onToggleCommentReaction(section.id, commentId, emoji)
              : undefined}
            onDeleteComment={onDeleteComment
              ? (commentId) => onDeleteComment(section.id, commentId)
              : undefined}
            onUpdateConfig={onUpdateCommentsConfig
              ? (next) => onUpdateCommentsConfig(section.id, next)
              : undefined}
            onOpenUser={openUserProfile}
            onNavigate={leaveRecurringSection
              ? (direction, axis) =>
                  leaveRecurringSection(section.id, direction, axis)
              : undefined}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else if section.type === "recurring"}
  <section
    class="block recurring-section page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <svelte:boundary
      onerror={(error) => reportBlockError(section.id, section.type, error)}
    >
      {@const RecurringTasksBlockComp = lazyRecurringTasksBlock.get()}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={blockInert}
        use:opaqueBlockSelection
      >
        {#if RecurringTasksBlockComp}
          <RecurringTasksBlockComp
            blockId={section.id}
            tasks={recurringTasksFor?.(section.id) ?? []}
            canWrite={pageCanWrite && !pageReorderMode}
            currentUserId={currentUserSummary?.id ?? null}
            users={userDirectory}
            {groups}
            writableUserIds={recurringWritableUserIds}
            nextOccurrence={nextRecurringOccurrence}
            previewSchedule={previewRecurringSchedule}
            onAddTask={onAddRecurringTask
              ? (input) => onAddRecurringTask(section.id, input)
              : undefined}
            onUpdateTask={onUpdateRecurringTask
              ? (taskId, input) => onUpdateRecurringTask(section.id, taskId, input)
              : undefined}
            onRemoveTask={onRemoveRecurringTask
              ? (taskId) => onRemoveRecurringTask(section.id, taskId)
              : undefined}
            onCompleteTask={onCompleteRecurringTask
              ? (taskId) => onCompleteRecurringTask(section.id, taskId)
              : undefined}
            onUndoCompletion={onUndoRecurringCompletion
              ? (taskId, completionId) =>
                  onUndoRecurringCompletion(section.id, taskId, completionId)
              : undefined}
            onOpenUser={openUserProfile}
            onNavigate={leaveRecurringSection
              ? (direction, axis) =>
                  leaveRecurringSection(section.id, direction, axis)
              : undefined}
          />
        {:else}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {/if}
      </div>
      {#snippet failed()}
        {@render blockPlaceholder(section, "failed")}
      {/snippet}
    </svelte:boundary>
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{:else}
  {@const storedType = section.type as string}
  <section
    class="block unknown-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? "hold" : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={storedType === ""
      ? "Block with no type"
      : `Block of unknown type ${storedType}`}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    {@render blockPlaceholder(section, "unknown")}
    {@render pageSectionArrangeChrome(section.id)}
    {@render blockStartCaret(section.id)}
    {@render blockEndCaret(section.id)}
  </section>
{/if}
