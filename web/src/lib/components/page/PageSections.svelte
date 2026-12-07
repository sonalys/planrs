<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte'
  import { onMount } from 'svelte'
  import type * as Y from 'yjs'
  import { preserveTextSelection } from '@/lib/collab/textSelection'
  import { PAGE_BODY_ROOT } from '@/lib/collab/pageBody'
  import type { NewPageBlock } from '@/lib/collab/pageBlocks'
  import {
    CHECKLIST_CLIPBOARD_MIME,
    type ChecklistClipboardEntry,
    PAGE_COVERS_EVENT,
    PAGE_CUT_EVENT,
    type PageCoversDetail,
    parseChecklistClipboard,
  } from '@/lib/editor/checklistClipboard'
  import { readQueuedImage } from '@/lib/api/blobQueue'
  import { blobUrl } from '@/lib/api/client'
  import {
    imageClipboardHtml,
    PAGE_CLIPBOARD_MIME,
    PAGE_COPY_EVENT,
    pageClipboardHasStructure,
    pageClipboardText,
    parsePageClipboard,
    serializePageClipboard,
    type PageClipboardBlock,
    type PageCopyDetail,
  } from '@/lib/editor/pageClipboard'
  import {
    type CopyRequest,
    type PasteRequest,
    registerClipboardOwner,
  } from '@/lib/editor/clipboardCommands'
  import {
    PLACE_CARET_EVENT,
    type PlaceCaretDetail,
    type RichTextSelectionHandle,
  } from '@/lib/editor/richTextSelection'
  import {
    offlinePlaceholdersIn,
    stripOfflinePlaceholders,
    textWithoutOfflinePlaceholders,
  } from '@/lib/editor/offlinePlaceholder'
  import { isRichTextEmpty } from '@/lib/editor/richText'
  import { shownImage } from '@/lib/editor/shownImages'
  import type { FlowSectionInput, SerializedFlowSection } from '@/lib/editor/virtualSections'
  import type { Draft } from '@/lib/forms/draft.svelte'
  import type { ChecklistItemState } from '@/lib/models/checklist'
  import type { ColumnId, SectionId, TableRowKey } from '@/lib/models/ids'
  import { pageFlowRuns } from '@/lib/models/pageFlow'
  import type { PageReference } from '@/lib/models/references'
  import {
    clearBlockCaret,
    hideBlockCaret,
    isBlockCaret,
    refuseBlockCaretInput,
    showBlockCaret,
  } from '@/lib/navigation/blockCaret'
  import { caretRangeAtPoint } from '@/lib/navigation/caretColumn'
  import { focusSectionTarget } from '@/lib/navigation/focusNavigation'
  import {
    lineEndOnItsLine,
    lineSelectionPoint,
    resolveSelectionPoint,
    selectionPointNear,
    selectionStops,
    stepSelectionPoint,
    type SelectionPoint,
  } from '@/lib/navigation/selectionStops'
  import type { SectionCommand, SectionCommandId } from '@/lib/models/sectionCommands'
  import { EMPTY_TABLE_CONFIG } from '@/lib/models/tableView'
  import type {
    PageSectionEntry,
    Snapshot,
    TableSectionConfig,
    ViewBlockConfig,
  } from '@/lib/models/types'
  import type {
    LinkBlockEditor,
    LinkBlockEditorSource,
  } from '@/lib/app/linkBlocks.svelte'
  import type { ViewTarget } from '@/lib/app/viewSource.svelte'
  import {
    linkBlockAlign,
    type LinkCardAlign,
    type LinkCardLayout,
  } from '@/lib/models/link'
  import type {
    ImageBlockEditorSource,
    ImageLayout,
  } from '@/lib/app/imageBlocks.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import type LinkedTableView from '@/lib/components/table/LinkedTableView.svelte'
  import type LocalTableView from '@/lib/components/table/LocalTableView.svelte'
  import type TableBlock from '@/lib/components/table/TableBlock.svelte'
  import {
    lazyLinkedTableView,
    lazyLocalTableView,
  } from '@/lib/components/table/lazyTables.svelte'
  import ViewTextContent from '@/lib/components/view/ViewTextContent.svelte'
  import {
    carriesFiles,
    draggedImageCount,
    transferImageFiles,
  } from '@/lib/editor/imageFiles'
  import BlockPlaceholder, { reportBlockError } from './BlockPlaceholder.svelte'
  import ChecklistBlock from './ChecklistBlock.svelte'
  import ImageBlock from './ImageBlock.svelte'
  import LinkBlock from './LinkBlock.svelte'

  type PageSectionKey = string

  const KEYBOARD_SELECTION_STEPS: Record<
    string,
    { direction: 'backward' | 'forward'; granularity: 'character' | 'line' }
  > = {
    ArrowLeft: { direction: 'backward', granularity: 'character' },
    ArrowRight: { direction: 'forward', granularity: 'character' },
    ArrowUp: { direction: 'backward', granularity: 'line' },
    ArrowDown: { direction: 'forward', granularity: 'line' },
  }
  type HeadingLevel = 1 | 2 | 3
  const HEADING_LEVELS: HeadingLevel[] = [1, 2, 3]

  type ChecklistProps = ComponentProps<typeof ChecklistBlock>
  type TableProps = ComponentProps<typeof TableBlock>

  interface Props {
    singlePageRoot?: boolean
    awaitCollaboration?: boolean
    pageSections: NonNullable<Snapshot['blocks']>
    flowRevision: number
    viewTableConfigs: Record<string, TableSectionConfig>
    viewTableStatuses: Record<
      string,
      'idle' | 'loading' | 'ready' | 'error'
    >
    viewTableErrors: Record<string, string>
    viewTableHeaderSnippet: ComponentProps<
      typeof LinkedTableView
    >['headerSnippet']
    viewTableCellSnippet: ComponentProps<
      typeof LinkedTableView
    >['cellSnippet']
    discardViewDraft: (sectionId: string) => void
    pageCanWrite: boolean
    pageReorderMode: boolean
    arrangeActiveSection: string | null
    arrangeActiveEntry: PageSectionEntry | null
    arrangeSelection: string[]
    checklistItemsFor: (sectionId: string) => ChecklistProps['items']
    tableConfigFor?: (sectionId: string) => TableSectionConfig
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
    /** FR-LINK-005: whether link block `id` is waiting for its preview. */
    linkPreviewPending?: (id: string) => boolean
    /** FR-LINK-022: the browser is online, so a preview can be asked for. */
    networkOnline?: boolean
    /** FR-LINK-022: ask again for the preview of a link block. */
    requestLinkBlockPreview?: (
      id: SectionId,
      editor: LinkBlockEditorSource,
    ) => unknown
    /** FR-LINK-020: turn a link block into a link in the text. */
    showLinkBlockAsLink?: (id: SectionId, editor: LinkBlockEditorSource) => unknown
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
      blocksOnly?: boolean,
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
    /** Apply one cut's removed entries and trimmed labels as one undo step. */
    cutChecklistSelection: (
      removed: ChecklistItemState[],
      trimmed: Array<{ item: ChecklistItemState; html: string }>,
      sectionId?: string,
    ) => void
    /** Add one part of the cut in progress to the next undo. */
    registerPageCutUndo: (undo: () => void) => void
    onRemoveBlockEnd: (id: PageSectionKey) => void
    saveChecklistLabel: (
      item: ChecklistItemState,
      value: string,
      sectionId?: string,
    ) => Promise<void>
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
    singlePageRoot = true,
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
    linkPreviewPending,
    networkOnline = true,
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
    onRemoveBlockEnd,
    saveChecklistLabel,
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
    resolveView,
    viewCanvasBlock,
    updateRichTextReferences,
  }: Props = $props()
  // Ids of this page's own elements, unique however many are on screen.
  const uid = $props.id()

  let selectionBridgeElement = $state<HTMLDivElement | null>(null)
  let selectionBridgeActive = $state(false)
  const flowSelectionHandles = new Map<string, RichTextSelectionHandle>()
  const usePageRoot = $derived(singlePageRoot && !pageReorderMode)
  const pageBodyCollaboration = $derived(collaborationFor(PAGE_BODY_ROOT))
  // Anchor captured on pointer-down. A native drag can be re-seated by the
  // browser when the gesture crosses into a nested editor, so the bridge keeps
  // the true anchor and extends the range itself once the pointer enters a
  // different editor.
  let bridgeAnchor: {
    node: Node
    offset: number
    editor: Element | null
  } | null = null
  let bridgeStart: {
    node: Node
    offset: number
    editor: Element
  } | null = null
  /** The focus the bridge should hold once the browser settles its range. */
  let bridgeFocus: { node: Node; offset: number } | null = null
  let bridgePoint: { x: number; y: number } | null = null
  /** A blank-chrome press that should keep its explicit flow caret on release. */
  let bridgeBlank: Range | null = null
  /** The current gesture has crossed an opaque widget and the bridge owns it. */
  let bridgeCrossedWidget = false
  /** The column a run of Shift+ArrowUp/Down steps keeps. */
  let keyboardSelectionColumn: number | null = null
  /**
   * The browser can clamp a cross-editor range once the editable ancestor
   * appears: the anchor snaps to the widget boundary and the visible selection
   * jumps to the widget's first entry until the next pointer move. Put the
   * intended range back inside the same `selectionchange` turn.
   */
  function restoreBridgeSelection(): void {
    const start = bridgeStart
    if (!selectionBridgeActive || !start || !bridgeFocus) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    if (
      selection.anchorNode === start.node &&
      selection.anchorOffset === start.offset &&
      selection.focusNode === bridgeFocus.node &&
      selection.focusOffset === bridgeFocus.offset
    ) {
      return
    }
    try {
      selection.setBaseAndExtent(
        start.node,
        start.offset,
        bridgeFocus.node,
        bridgeFocus.offset,
      )
      return
    } catch {
      // The focus text node may have been replaced by the clamp.
    }
    if (!bridgePoint) return
    const focus = caretRangeAtPoint(bridgePoint.x, bridgePoint.y)
    if (!focus) return
    bridgeFocus = { node: focus.startContainer, offset: focus.startOffset }
    try {
      selection.setBaseAndExtent(
        start.node,
        start.offset,
        bridgeFocus.node,
        bridgeFocus.offset,
      )
    } catch {
      // The widget is between renders; the next pointer move retries.
    }
  }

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

  function eventElement(event: Event): Element | null {
    const target = event.target
    if (target instanceof Element) return target
    return target instanceof Node ? target.parentElement : null
  }

  function opaqueSelectionBoundary(selection: Selection): boolean {
    const widgetFrame = (node: Node | null): Element | null => {
      const element = node instanceof Element ? node : node?.parentElement
      return element?.closest('[data-section-widget-frame]') ?? null
    }
    const bridge = selectionBridgeElement
    if (!bridge?.contains(selection.anchorNode) || !bridge.contains(selection.focusNode)) return false
    const anchorWidget = widgetFrame(selection.anchorNode)
    const focusWidget = widgetFrame(selection.focusNode)
    if (anchorWidget !== focusWidget) return true
    if (anchorWidget || selection.rangeCount === 0 || selection.isCollapsed) return false
    const range = selection.getRangeAt(0)
    return [...bridge.querySelectorAll('[data-section-widget-frame]')].some((frame) =>
      range.intersectsNode(frame),
    )
  }

  /**
   * A page-level selection can cross a section boundary in either direction,
   * including from a checklist label into neighboring text. While the pointer
   * is down, one editable ancestor lets the browser own that selection; the
   * nested editors keep their own content and sync their ProseMirror state from
   * the DOM selection.
   */
  function openPageSelectionBridge(focusNode?: Node | null): void {
    if (!bridgeStart) return
    if (!selectionBridgeActive) {
      selectionBridgeElement?.setAttribute('contenteditable', 'true')
      selectionBridgeElement?.setAttribute('data-selection-bridge', 'true')
      selectionBridgeActive = true
      bridgeAnchor = {
        node: bridgeStart.node,
        offset: bridgeStart.offset,
        editor: bridgeStart.editor,
      }
    }
    // Opaque NodeViews keep their content behind a non-editable frame so the
    // nested editors stay focusable and keep their own keyboard handling. A
    // selection that crosses that frame needs it open for the gesture only.
    // Open the frames the range actually touches instead of every widget on
    // the page: each frame that becomes editable lets the browser re-seat the
    // native range, and opening unrelated frames multiplies that flicker.
    const frames = new Set<Element>()
    for (const node of [bridgeStart.node, focusNode]) {
      const element =
        node instanceof Element ? node : (node?.parentElement ?? null)
      const frame = element?.closest('[data-section-widget-frame]')
      if (frame) frames.add(frame)
    }
    for (const frame of frames) {
      frame.setAttribute('contenteditable', 'true')
    }
  }

  /**
   * Resolve a blank-space press on the single page root to a caret inside the
   * nearest authored flow section. The browser's own hit test can land on a
   * checklist or table row (or on the floating toolbar's text), which made a
   * click in the gap between blocks jump into an opaque widget.
   */
  function flowSectionCaretAtPoint(x: number, y: number): Range | null {
    const root = selectionBridgeElement?.querySelector<HTMLElement>(
      '[data-page-root] [data-flow-editor]',
    )
    if (!root) return null
    const sections = [
      ...root.querySelectorAll<HTMLElement>(
        '.flow-section[data-section-id]:not([data-section-widget])',
      ),
    ]
    let target: HTMLElement | null = null
    let distance = Number.POSITIVE_INFINITY
    for (const section of sections) {
      const rect = section.getBoundingClientRect()
      if (rect.height <= 0) continue
      const gap =
        y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
      if (gap < distance) {
        distance = gap
        target = section
      }
    }
    if (!target) return null
    const rect = target.getBoundingClientRect()
    const probeY =
      y < rect.top ? rect.top + 1 : y > rect.bottom ? rect.bottom - 1 : y
    const range = caretRangeAtPoint(x, probeY)
    if (range && target.contains(range.startContainer)) return range
    const nodes: Text[] = []
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) nodes.push(walker.currentNode as Text)
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (!first || !last) return null
    const fallback = document.createRange()
    if (y <= rect.top + rect.height / 2) {
      fallback.setStart(first, 0)
    } else {
      fallback.setStart(last, last.data.length)
    }
    fallback.collapse(true)
    return fallback
  }

  function isTouchPointer(event: PointerEvent | MouseEvent): boolean {
    return 'pointerType' in event && event.pointerType === 'touch'
  }

  function activatePageSelectionBridge(
    event: PointerEvent | MouseEvent,
  ): void {
    if (event.button > 0 || !pageCanWrite) return
    // A touch that goes down may become a scroll, which must leave the
    // selection alone. A tap still arrives here as the mousedown the browser
    // sends once the finger lifts without scrolling.
    if (isTouchPointer(event)) return
    // FR-SECTION-083: the press put the caret after a block; a caret placed
    // here would take it back into the page text.
    if (pressedBesideBlock) return
    bridgeCrossedWidget = false
    const target = eventElement(event)
    const sourceEditor = target?.closest('.rich-text-content')
    if (!sourceEditor) return
    if (usePageRoot && event.type === 'mousedown' && bridgeBlank) {
      // FR-SECTION-074: the press was in the blank space between blocks and
      // its caret is placed. The browser's own answer to the press would
      // move it again, into the chrome of the block below, for as long as
      // the button is held.
      event.preventDefault()
      return
    }
    if (usePageRoot && event.type === 'mousedown' && bridgeStart) return
    const start = caretRangeAtPoint(event.clientX, event.clientY)
    // Remember where the gesture started, but leave the native editors alone
    // until the pointer actually crosses into a different one. Making an
    // ancestor editable on a plain press stops Firefox from selecting the word
    // a double click targets.
    bridgeStart =
      start && sourceEditor.contains(start.startContainer)
        ? {
            node: start.startContainer,
            offset: start.startOffset,
            editor: sourceEditor,
          }
        : null
    bridgeBlank = null
    // A press inside an opaque widget belongs to that widget. Opening the
    // bridge here would make the widget frame editable and release would move
    // focus back to the page editor, so widget controls such as table cells
    // could never keep focus for their own click handling.
    const widgetFrame = target?.closest('[data-section-widget-frame]')
    if (widgetFrame && !widgetFrame.contains(sourceEditor)) {
      // The press belongs to the widget. Drop the would-be bridge start so a
      // later move cannot take the range over and steal the widget's focus.
      bridgeStart = null
      return
    }
    // A press on a text block belongs to its own editor; the browser must keep
    // owning that caret so a double click can select the word. A press in the
    // blank space between blocks needs the editable ancestor to place a native
    // caret across the page chrome.
    const textBlock = target?.closest(
      'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, code',
    )
    const insideTextBlock = Boolean(
      textBlock && sourceEditor.contains(textBlock),
    )
    const opensForPageChrome =
      !usePageRoot ||
      sourceEditor.closest('[data-section-widget-frame]') === null
    if (!insideTextBlock && opensForPageChrome) {
      const blank =
        usePageRoot
          ? flowSectionCaretAtPoint(event.clientX, event.clientY)
          : null
      if (usePageRoot && !blank) return
      if (blank && sourceEditor.contains(blank.startContainer)) {
        bridgeStart = {
          node: blank.startContainer,
          offset: blank.startOffset,
          editor: sourceEditor,
        }
        bridgeBlank = blank.cloneRange()
        openPageSelectionBridge(blank.startContainer)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(blank)
        return
      }
      openPageSelectionBridge(start?.startContainer ?? target)
    }
  }

  /**
   * Extend the bridged selection across an editor boundary.
   *
   * The browser can drop or re-seat a drag that leaves a nested editor, so once
   * the pointer enters a different editor the bridge owns the range and asks
   * the browser for the caret at the pointer position.
   */
  function extendPageSelectionBridge(event: PointerEvent): void {
    // Moving a finger scrolls; touch selections grow by their native handles.
    if (isTouchPointer(event)) return
    if (event.type === 'pointermove' && (event.buttons & 1) === 0) return
    // A move the browser's own drag answers must not be undone by the end an
    // earlier move put back (`holdDragEnd`).
    cancelAnimationFrame(dragEndFrame)
    const start = bridgeStart
    if (!start) return
    if (extendToBlockEdge(event, start)) return
    const focus = caretRangeAtPoint(event.clientX, event.clientY)
    if (!focus) return
    const focusElement =
      focus.startContainer instanceof Element
        ? focus.startContainer
        : (focus.startContainer.parentElement ?? null)
    // Checklist labels are rich-text editors nested in a widget. Table and view
    // cells are opaque holders without a `.rich-text-content` of their own; the
    // closest editor is the outer page editor that contains the widget, not the
    // cell. The bridge must own the range in both cases, or the browser snaps
    // the selection to the whole table.
    const widgetHolder = focusElement?.closest(
      '[data-section-widget-frame] [data-selection-key]',
    )
    const nestedEditor = focusElement?.closest('.rich-text-content') ?? null
    const focusEditor =
      widgetHolder && nestedEditor && widgetHolder.contains(nestedEditor)
        ? nestedEditor
        : (widgetHolder ?? nestedEditor)
    const focusWidget = focusElement?.closest('[data-section-widget-frame]')
    // Once a drag that started in page text enters an opaque widget, the bridge
    // owns the endpoint even over table headers or padding. Otherwise the
    // browser selects the whole table for a few frames before a cell is hit.
    const entersWidget = Boolean(
      focusWidget && !focusWidget.contains(start.editor),
    )
    if (entersWidget) bridgeCrossedWidget = true
    // Once the gesture has crossed a widget, keep the bridge in charge for the
    // rest of the drag. Leaving it to the browser after the pointer exits the
    // widget is what snaps the range back to the widget or a neighboring block.
    if (
      !bridgeCrossedWidget &&
      !entersWidget &&
      (!focusEditor || focusEditor === start.editor)
    ) {
      return
    }
    // Open the editable ancestor only once the gesture actually crosses into a
    // different editor, so clicks and same-editor selections stay native.
    openPageSelectionBridge(focus.startContainer)
    // Opening the frames makes the browser re-seat the native range inside the
    // newly editable widget (it jumps to the first checklist item) before this
    // listener resumes. Resolve the caret again against the opened DOM so the
    // explicit range replaces that transient one in the same gesture step.
    const settled = caretRangeAtPoint(event.clientX, event.clientY) ?? focus
    if (!selectionBridgeElement?.contains(settled.startContainer)) return
    const selection = window.getSelection()
    if (!selection) return
    // Suppress the native selection update for this move as well; otherwise the
    // browser can overwrite the range again after the listener returns.
    if (event.cancelable) event.preventDefault()
    const apply = (): boolean => {
      try {
        selection.setBaseAndExtent(
          start.node,
          start.offset,
          settled.startContainer,
          settled.startOffset,
        )
        return true
      } catch {
        return false
      }
    }
    if (!apply()) return
    bridgeFocus = { node: settled.startContainer, offset: settled.startOffset }
    bridgePoint = { x: event.clientX, y: event.clientY }
    document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    holdDragEnd(start, bridgeFocus)
  }

  /**
   * FR-SECTION-084, FR-SECTION-086: a drag over the content whose end the
   * pointer's height decides (`dragEndByHeight`), in the gap between two
   * blocks or on an image or a canvas, not what the browser hits there.
   */
  function extendToBlockEdge(
    event: PointerEvent,
    start: NonNullable<typeof bridgeStart>,
  ): boolean {
    // A press in the blank space between blocks keeps its caret (FR-SECTION-074).
    if (!usePageRoot || bridgeBlank) return false
    // A hand is not still while it presses: a click near a gap stays a click.
    const press = gesturePress
    if (
      press &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 3
    ) {
      return false
    }
    const pageEditor = selectionBridgeElement?.querySelector<HTMLElement>(
      '[data-flow-editor]',
    )
    const edge = pageEditor
      ? dragEndByHeight(pageEditor, event.clientX, event.clientY, start)
      : null
    const selection = window.getSelection()
    if (!edge || !selection) return false
    const end: SelectionPoint = { node: edge.node, offset: edge.offset }
    const endElement = end.node instanceof Element ? end.node : end.node.parentElement
    // An end between two blocks is no editor's (the start's editor would
    // move it into a block of its own text), and one in another editor
    // leaves the start's: the bridge keeps the range from here on, as it
    // does once a drag enters any widget. An end in the start's own editor
    // stays that editor's.
    if (
      end.node === pageEditor ||
      endElement?.closest('.rich-text-content') !== start.editor
    ) {
      bridgeCrossedWidget = true
      openPageSelectionBridge(end.node)
      if (pageEditor) openFramesFor(edge, start, pageEditor)
    }
    if (event.cancelable) event.preventDefault()
    try {
      selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset)
    } catch {
      return true
    }
    if (selectionBridgeActive) {
      bridgeFocus = end
      bridgePoint = null
      document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    }
    holdDragEnd(start, end)
    return true
  }

  /**
   * Open the frames an end between two blocks needs (`blockSide`), and only
   * those besides the start's. The browser shows a range ending between two
   * opaque blocks only while a frame next to the end is open, and moves the
   * end into an open one: one left open from earlier in the drag could take
   * it into the block whose edge it is, which would then show as partly
   * selected.
   */
  function openFramesFor(
    edge: BlockEdge,
    start: SelectionPoint,
    pageEditor: HTMLElement,
  ): void {
    if (edge.node !== pageEditor) {
      for (const frame of edge.frames) openPageSelectionBridge(frame)
      return
    }
    for (const frame of pageEditor.querySelectorAll<HTMLElement>(
      ':scope > [data-section-widget-frame][contenteditable="true"]',
    )) {
      if (edge.frames.includes(frame) || frame.contains(start.node)) continue
      // As the bridge leaves a frame it closes (`deactivatePageSelectionBridge`).
      frame.setAttribute('contenteditable', 'false')
    }
    for (const frame of edge.frames) openPageSelectionBridge(frame)
  }

  let dragEndFrame = 0

  /**
   * FR-SECTION-086: keep the end the page gave a drag selection on screen.
   *
   * The browser's own drag selection, of a press in page text, cannot be
   * cancelled from a pointer move: it moves the end to its own hit test
   * after the page's listeners have run, on the same move. In the gap between
   * blocks that is a place far off or one with no highlight, and the frame
   * painted next showed it before `selectionchange` put the page's end back.
   * Put it back before that frame paints instead.
   */
  function holdDragEnd(start: SelectionPoint, end: SelectionPoint): void {
    cancelAnimationFrame(dragEndFrame)
    dragEndFrame = requestAnimationFrame(() => {
      const selection = window.getSelection()
      if (!selection) return
      if (
        selection.anchorNode === start.node &&
        selection.anchorOffset === start.offset &&
        selection.focusNode === end.node &&
        selection.focusOffset === end.offset
      ) {
        return
      }
      try {
        selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset)
      } catch {
        // The nodes were replaced since the move; the next one resolves again.
      }
    })
  }

  /**
   * FR-CHECK-051: Shift+Arrow grows a selection out of a checklist entry.
   *
   * A label is its own editing host, so the browser stops a keyboard
   * selection at the label's edge. Move the selection's focus by one
   * character or line over the page's text blocks and labels instead, and
   * open the editable ancestor a pointer drag uses once it leaves its editor.
   */
  function extendSelectionWithKeyboard(event: KeyboardEvent): void {
    const step = event.shiftKey
      ? KEYBOARD_SELECTION_STEPS[event.key]
      : undefined
    if (!step || event.ctrlKey || event.metaKey || event.altKey) {
      // Any other key ends a run of vertical steps.
      if (event.key !== 'Shift') keyboardSelectionColumn = null
      collapseCrossEditorSelection(event)
      return
    }
    if (!usePageRoot) return
    const selection = window.getSelection()
    const bridge = selectionBridgeElement
    if (!selection || selection.rangeCount === 0 || !bridge) return
    const { anchorNode, focusNode } = selection
    if (!anchorNode || !focusNode) return
    if (!bridge.contains(anchorNode) || !bridge.contains(focusNode)) return
    // Once a selection has left its editor, focus rests on the page, so the
    // key arrives with no editor as its target. A key typed into a field
    // elsewhere is not about this selection.
    const keyTarget = event.target
    if (
      keyTarget instanceof Element &&
      keyTarget !== document.body &&
      !bridge.contains(keyTarget)
    ) {
      return
    }
    const editorOf = (node: Node): Element | null =>
      (node instanceof Element ? node : node.parentElement)?.closest(
        '.rich-text-content',
      ) ?? null
    const anchorEditor = editorOf(anchorNode)
    const focusEditor = editorOf(focusNode)
    const inLabel = (editor: Element | null): boolean =>
      editor?.closest('[data-section-widget-frame] .check-row') != null
    const crossed = anchorEditor !== focusEditor
    // Page text and table cells keep their own key handling. Inside a label
    // every step is taken here, so the step at the label's edge and the ones
    // before it follow the same rule.
    if (!crossed && !inLabel(focusEditor)) return
    if (crossed && !inLabel(anchorEditor) && !inLabel(focusEditor)) return
    const { anchorOffset, focusOffset } = selection
    const pageEditor = bridge.querySelector<HTMLElement>('[data-flow-editor]')
    if (!anchorEditor || !pageEditor) return
    // The key is spent either way: the nested editors must not also move.
    event.preventDefault()
    event.stopPropagation()
    const stops = selectionStops(pageEditor)
    // A caret handed back by the browser can rest on a row instead of in its
    // label.
    const focus = resolveSelectionPoint(stops, {
      node: focusNode,
      offset: focusOffset,
    })
    if (!focus) return
    let target: SelectionPoint | null
    if (step.granularity === 'line') {
      // Keep one column while the selection walks up or down several lines.
      keyboardSelectionColumn ??= caretRangeRect(focus)?.left ?? null
      target = lineSelectionPoint(
        stops,
        focus,
        step.direction,
        keyboardSelectionColumn ?? undefined,
      )
    } else {
      keyboardSelectionColumn = null
      target = stepSelectionPoint(stops, focus, step.direction)
    }
    if (!target) return
    if (editorOf(target.node) === anchorEditor) {
      // The whole selection is in one editor (again): that editor owns it, so
      // the next key is its own. The editable ancestor must be gone first, or
      // the browser treats the page as one field.
      deactivatePageSelectionBridge(true)
      if (
        anchorEditor instanceof HTMLElement &&
        document.activeElement !== anchorEditor
      ) {
        anchorEditor.focus({ preventScroll: true })
      }
      try {
        selection.setBaseAndExtent(
          anchorNode,
          anchorOffset,
          target.node,
          target.offset,
        )
      } catch {
        // The nodes were replaced under the key; the editor keeps its caret.
      }
      return
    }
    bridgeStart = { node: anchorNode, offset: anchorOffset, editor: anchorEditor }
    openPageSelectionBridge(target.node)
    try {
      selection.setBaseAndExtent(
        anchorNode,
        anchorOffset,
        target.node,
        target.offset,
      )
    } catch {
      deactivatePageSelectionBridge(true)
      return
    }
    bridgeFocus = target
    document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    // Like a finished drag: the range stays for copy and cut.
    deactivatePageSelectionBridge()
  }

  /**
   * FR-CHECK-052: a plain arrow key ends a selection that spans editors, as
   * it ends any selection: the caret goes to the start of the selection for
   * Left and Up and to its end for Right and Down, in the editor that holds
   * that position. While such a selection stands, focus rests on the page and
   * no editor would hear the key.
   */
  function collapseCrossEditorSelection(event: KeyboardEvent): void {
    if (!usePageRoot || !selectionBridgeActive) return
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const step = KEYBOARD_SELECTION_STEPS[event.key]
    const selection = window.getSelection()
    const bridge = selectionBridgeElement
    if (!step || !selection || selection.rangeCount === 0 || !bridge) return
    if (selection.isCollapsed) return
    const keyTarget = event.target
    if (
      keyTarget instanceof Element &&
      keyTarget !== document.body &&
      !bridge.contains(keyTarget)
    ) {
      return
    }
    const range = selection.getRangeAt(0)
    if (
      !bridge.contains(range.startContainer) ||
      !bridge.contains(range.endContainer)
    ) {
      return
    }
    const editorOf = (node: Node): HTMLElement | null =>
      (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
        '.rich-text-content',
      ) ?? null
    if (editorOf(range.startContainer) === editorOf(range.endContainer)) {
      return
    }
    const forward = step.direction === 'forward'
    const node = forward ? range.endContainer : range.startContainer
    const offset = forward ? range.endOffset : range.startOffset
    event.preventDefault()
    event.stopPropagation()
    deactivatePageSelectionBridge(true)
    const editor = editorOf(node)
    if (editor?.isContentEditable) {
      placeCaretInEditor(editor, { node, offset })
      return
    }
    try {
      selection.collapse(node, offset)
    } catch {
      // The node was replaced under the key; the editor keeps its own caret.
    }
  }

  /**
   * FR-LINK-056: where a link block's card sits in the page column, as its
   * block says; the left, the default, is no value.
   */
  function linkAlignAttribute(link: unknown): 'center' | 'right' | undefined {
    const align = linkBlockAlign(link)
    return align === 'left' ? undefined : align
  }

  function caretRangeRect(point: SelectionPoint): DOMRect | null {
    const range = document.createRange()
    try {
      range.setStart(point.node, point.offset)
      range.collapse(true)
    } catch {
      return null
    }
    return range.getClientRects()[0] ?? null
  }

  /**
   * Where a drag selection ends by the pointer's height alone. `frames` are
   * the frames an end between blocks needs open (`openFramesFor`).
   */
  type BlockEdge = SelectionPoint & { frames: HTMLElement[] }

  /** The text blocks of a section of page text: its lines' boxes. */
  const TEXT_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, pre'

  /** A block of the page's column, top to bottom. */
  type ColumnBlock = {
    element: HTMLElement
    box: DOMRect
    /** The index of the block's section among the page editor's nodes. */
    index: number
    /**
     * A line block of page text, a checklist entry's row, or an opaque
     * block taken whole.
     */
    kind: 'line' | 'entry' | 'opaque'
    /**
     * Whether the block's start or end is its opaque section's: an opaque
     * block's, and a checklist's first entry's start and last entry's end.
     * A selection to there selects the section wholly, or none of it.
     */
    startsSection: boolean
    endsSection: boolean
  }

  /**
   * FR-SECTION-084, FR-SECTION-086, FR-SECTION-087: where a drag selection
   * from `start` ends by the blocks the pointer is among, or null where the
   * line, checklist entry, or table row at the pointer decides instead.
   *
   * The page is a column of blocks: the paragraphs, headings, and code
   * blocks of its text, the entries of its checklists, and its other opaque
   * blocks.
   *
   * - The gaps between blocks count for nothing: in one, the selection ends
   *   at the gap's near edge, on the side it started from (the end of the
   *   block above, or the start of the block below), so every block between
   *   the start and the gap is wholly selected and nothing past it.
   * - A block with no text of its own (an image, a canvas) is one unit, as a
   *   character is: at its height the selection ends before it left of the
   *   middle of its own box, and after it right of that middle.
   * - Above the first block the selection ends at its start, and below the
   *   last block at its end, so either can be selected wholly.
   *
   * Left to a hit test, a gap answered with a place in a block far off, or
   * between two blocks where nothing is highlighted; an image block a place
   * inside it, or beside it where it hugs its image (FR-IMAGE-010); and
   * above the first block, a place in the title or none.
   */
  function dragEndByHeight(
    pageEditor: HTMLElement,
    x: number,
    y: number,
    start: SelectionPoint,
  ): BlockEdge | null {
    const edge = blockEdgeAt(pageEditor, x, y, start)
    if (!edge || edge.node !== pageEditor) return edge
    // The browser moves an end between blocks into an open block next to
    // it, and never into a closed one. Open the one past the end, outside
    // the selection, so the blocks inside are selected wholly; with none
    // there, the one inside.
    const range = document.createRange()
    range.setStart(pageEditor, edge.offset)
    let forward = true
    try {
      forward = range.comparePoint(start.node, start.offset) <= 0
    } catch {
      // A start the page no longer holds: the next move resolves again.
    }
    const outside = pageEditor.childNodes[forward ? edge.offset : edge.offset - 1]
    const inside = pageEditor.childNodes[forward ? edge.offset - 1 : edge.offset]
    const open = outside ?? inside
    return {
      ...edge,
      frames:
        open instanceof HTMLElement && open.matches('[data-section-widget-frame]')
          ? [open]
          : [],
    }
  }

  function blockEdgeAt(
    pageEditor: HTMLElement,
    x: number,
    y: number,
    start: SelectionPoint,
  ): BlockEdge | null {
    let above: ColumnBlock | null = null
    const children = pageEditor.childNodes
    for (let index = 0; index < children.length; index += 1) {
      const section = children[index]
      // Overlays and decorations the editor holds are no blocks.
      if (!(section instanceof HTMLElement)) continue
      const opaque = section.matches('[data-section-widget-frame]')
      if (!opaque && !section.matches('.flow-section')) continue
      // A checklist's entries select one by one (FR-SECTION-004): its rows
      // are blocks, and the space around and between them is gaps.
      const entries = opaque
        ? [...section.querySelectorAll<HTMLElement>('.check-row')].filter(
            (row) => row.querySelector('.rich-text-content') !== null,
          )
        : []
      const elements = !opaque
        ? [...section.querySelectorAll<HTMLElement>(TEXT_BLOCK_SELECTOR)]
        : entries.length > 0
          ? entries
          : [section]
      const kind = !opaque ? 'line' : entries.length > 0 ? 'entry' : 'opaque'
      for (const element of elements) {
        const box = element.getBoundingClientRect()
        if (box.height <= 0) continue
        const block: ColumnBlock = {
          element,
          box,
          index,
          kind,
          startsSection: opaque && element === elements[0],
          endsSection: opaque && element === elements.at(-1),
        }
        if (y < box.top) {
          // FR-SECTION-087: above the first block, its start.
          if (!above) return blockSide(pageEditor, block, false)
          // FR-SECTION-086: in the gap between `above` and this block.
          return startsBefore(start, element)
            ? blockSide(pageEditor, above, true)
            : blockSide(pageEditor, block, false)
        }
        if (y <= box.bottom) {
          if (kind !== 'opaque' || !hasNoText(section)) return null
          // FR-SECTION-084: one unit; the middle of its own box decides.
          const own =
            section
              .querySelector<HTMLElement>('[data-page-section]')
              ?.getBoundingClientRect() ?? box
          return blockSide(pageEditor, block, x >= own.left + own.width / 2)
        }
        above = block
      }
    }
    // FR-SECTION-087: below the last block, its end.
    return above ? blockSide(pageEditor, above, true) : null
  }

  /** Whether an opaque block has no text of its own: an image or a canvas. */
  function hasNoText(frame: HTMLElement): boolean {
    const id = frame.dataset.sectionWidgetFrame
    const type = pageSections.find((section) => section.id === id)?.type
    return type === 'image' || type === 'canvas'
  }

  /** Whether a selection's start is above a block: before it, or at it. */
  function startsBefore(start: SelectionPoint, element: HTMLElement): boolean {
    const range = document.createRange()
    range.setStartBefore(element)
    try {
      return range.comparePoint(start.node, start.offset) <= 0
    } catch {
      return false
    }
  }

  /** The end (`after`) or the start of a block of the page's column. */
  function blockSide(
    pageEditor: HTMLElement,
    block: ColumnBlock,
    after: boolean,
  ): BlockEdge | null {
    const { box, index } = block
    if (after ? block.endsSection : block.startsSection) {
      // Which frames this end needs open is the caller's (`dragEndByHeight`).
      return { node: pageEditor, offset: after ? index + 1 : index, frames: [] }
    }
    // The end of its last line, or the start of its first: of an entry,
    // those of its label.
    const element =
      block.kind === 'entry'
        ? (block.element.querySelector<HTMLElement>('.rich-text-content') ??
          block.element)
        : block.element
    const point = after
      ? selectionPointNear([element], box.right, box.bottom)
      : selectionPointNear([element], box.left, box.top)
    return point ? { ...point, frames: [] } : null
  }

  /**
   * FR-SECTION-061: keep a drag selection following the pointer while it is
   * outside the page content.
   *
   * The page editor resolves a pointer position only inside its own box and a
   * checklist label only inside the label, so in the page margin nothing
   * moved the selection: it froze, then jumped when the pointer came back
   * over the text. Here the selection goes to the line at the pointer's
   * height instead, also while the page scrolls under a pointer held still.
   * "Outside" is decided by what the pointer is over, so the top bar and
   * panels that cover the content count too.
   */
  function extendSelectionBesideContent(event: PointerEvent): void {
    if (!usePageRoot || isTouchPointer(event)) return
    if ((event.buttons & 1) === 0) {
      dragBesideContent = null
      return
    }
    const bridge = selectionBridgeElement
    const over = event.target
    const press = pressedBesideContent
    if (press) {
      // FR-SECTION-071: the browser was not given this gesture, so nothing
      // else extends it. The page resolves every move of it, over the
      // content as well, and no editor takes a move for one of its own.
      event.stopPropagation()
      // A hand is not still while it presses: that is not a drag yet.
      press.moved ||=
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > 3
      if (!press.moved) return
      dragBesideContent = { x: event.clientX, y: event.clientY }
      selectBesideContent()
      scrollForDragBesideContent()
      return
    }
    if (!bridge || (over instanceof Node && bridge.contains(over))) {
      // Over the content: the editors and the bridge resolve it themselves.
      dragBesideContent = null
      return
    }
    dragBesideContent = { x: event.clientX, y: event.clientY }
    selectBesideContent()
  }

  /** The pointer of a drag that is outside the content, for scroll updates. */
  let dragBesideContent: { x: number; y: number } | null = null

  /**
   * Where the gesture in progress pressed, when that was beside the content,
   * and whether the pointer has moved off that spot since.
   */
  let pressedBesideContent: { x: number; y: number; moved: boolean } | null =
    null

  /** What kind of pointer the gesture in progress was started with. */
  let gesturePointerType = ''

  /** Where the gesture in progress pressed. */
  let gesturePress: { x: number; y: number } | null = null

  /** The image the gesture in progress pressed on (`pressImageBlock`). */
  let pressedImage: {
    sectionId: string
    image: HTMLElement
    frame: HTMLElement
    x: number
    y: number
  } | null = null

  /**
   * Whether the gesture in progress pressed beside an opaque block and put
   * the caret after it (FR-SECTION-083) or before it (FR-SECTION-090):
   * nothing else answers that press.
   */
  let pressedBesideBlock = false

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

  function viewSourceTitle(section: PageSectionEntry): string {
    const id = section.view?.$ref
    if (!id) return ''
    return linkOptions?.find((entry) => entry.id === id)?.title ?? 'Source page'
  }

  /**
   * FR-SECTION-070: a press beside the content places the caret on the line
   * at the pointer's height, as a drag there ends on it (FR-SECTION-061).
   *
   * "Beside" is the blank space around the content (the page's margins) and
   * the bare box of a checklist row, between and around its controls. Left to
   * the browser, such a press puts the selection wherever its hit test falls:
   * in the chrome of the nearest block, in front of a checkbox, where no
   * editor has it and a key typed next goes nowhere.
   */
  function placeCaretBesideContent(event: MouseEvent): void {
    // A finger scrolls and a pen drags rows; both keep their own gestures.
    if (!usePageRoot || gesturePointerType !== 'mouse') return
    if (event.button !== 0) return
    // A press with a modifier extends or adds to a selection: the browser's.
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const bridge = selectionBridgeElement
    const target = event.target
    if (!bridge || !(target instanceof HTMLElement)) return
    const pageEditor = bridge.querySelector<HTMLElement>('[data-flow-editor]')
    if (!pageEditor) return
    // The box that scrolls the page also holds the blank space beside a page
    // narrower than it; only its scrollbar is the scroller's own.
    if (
      target.contains(bridge) &&
      scrollsItsContent(target) &&
      pressedOnScrollbar(target, event)
    ) {
      return
    }
    // FR-SECTION-085: the browser answers a second press with the word, or
    // the block, its hit test lands on, which beside the content can be at
    // another height. Here a second press selects only what is at its height.
    const repeated = event.detail >= 2
    if (repeated && target.contains(bridge)) event.preventDefault()
    if (!pageCanWrite) return
    if (placeCaretBesideBlock(event, target, pageEditor)) return
    let stops: HTMLElement[]
    if (target.contains(bridge) || target === pageEditor) {
      const box = bridge.getBoundingClientRect()
      if (event.clientY < box.top) return
      const last = pageSections.at(-1)
      const lastElement = last
        ? pageEditor.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(last.id)}"]`,
          )
        : null
      const contentBottom = lastElement
        ? Math.min(box.bottom, lastElement.getBoundingClientRect().bottom)
        : box.bottom
      if (event.clientY > contentBottom) {
        // FR-SECTION-130: clicking whitespace below a trailing opaque block
        // focuses its trailing caret instead of leaving focus on document.body.
        if (repeated) return
        if (!last || !isOpaqueSection(last)) return
        const caret = pageEditor.querySelector<HTMLElement>(
          `[data-block-end="${CSS.escape(last.id)}"]`,
        )
        if (!caret) return
        event.preventDefault()
        pressedBesideBlock = true
        deactivatePageSelectionBridge(true)
        caret.focus({ preventScroll: true })
        showBlockCaret(caret)
        bridgeStart = {
          node: pageEditor,
          offset: pageEditor.childNodes.length,
          editor: pageEditor,
        }
        pressedBesideContent = { x: event.clientX, y: event.clientY, moved: false }
        return
      }
      if (!target.contains(bridge)) return
      stops = selectionStops(pageEditor)
    } else {
      // The bare box of a checklist row: the caret goes to that row's entry.
      const row = target.matches(
        '.check-row, .check-row-content, .check-row-actions',
      )
        ? target.closest('.check-row')
        : null
      const label = row?.querySelector<HTMLElement>('.rich-text-content')
      if (!row || !label || !bridge.contains(row)) return
      stops = [label]
    }
    const near = selectionPointNear(stops, event.clientX, event.clientY)
    // FR-SECTION-116: from the right of a line that wraps, its end, drawn at
    // the end of that line and not at the start of the next.
    const nearCaret = near ? caretRangeRect(near) : null
    const point =
      near && nearCaret && event.clientX > nearCaret.left
        ? lineEndOnItsLine(near)
        : near
    const editor = (
      point?.node instanceof Element ? point.node : point?.node.parentElement
    )?.closest<HTMLElement>('.rich-text-content')
    // A line that cannot be edited takes no caret; the press stays as it was.
    if (!point || !editor?.isContentEditable) return
    // Beside a table or a view there is no line at the pointer's height: the
    // nearest one may be far off, and the caret does not jump there.
    const line =
      caretRangeRect(point) ??
      (point.node instanceof Element
        ? point.node
        : point.node.parentElement
      )?.getBoundingClientRect()
    if (line) {
      const away =
        event.clientY < line.top
          ? line.top - event.clientY
          : event.clientY - line.bottom
      if (away > Math.max(line.height, 16) * 1.5) return
    }
    event.preventDefault()
    deactivatePageSelectionBridge(true)
    if (!placeCaretInEditor(editor, point)) return
    // FR-SECTION-085: the start of the line from its left, its end from its
    // right; a second press selects the word there.
    if (repeated) selectWordAtCaret(!line || event.clientX <= line.left)
    const selection = window.getSelection()
    // A drag from here goes on from this caret, where the editor has it.
    bridgeStart =
      selection?.anchorNode && editor.contains(selection.anchorNode)
        ? { node: selection.anchorNode, offset: selection.anchorOffset, editor }
        : { node: point.node, offset: point.offset, editor }
    pressedBesideContent = { x: event.clientX, y: event.clientY, moved: false }
  }

  /**
   * FR-SECTION-083: a press right of an opaque block, at its height, puts
   * the caret after that block, where Backspace removes it (FR-SECTION-010).
   *
   * The press is in the blank space beside the block when it lands on a box
   * that holds the block: the page margin, or the block's own frame beside an
   * image narrower than the page. Left to the browser, a press in that frame
   * put the browser's text caret inside the block, where no editor has it.
   * Beside a checklist entry the caret goes on the entry's line instead
   * (FR-SECTION-070). FR-SECTION-090: a press left of the block puts the
   * caret before it in the same way.
   */
  function placeCaretBesideBlock(
    event: MouseEvent,
    target: HTMLElement,
    pageEditor: HTMLElement,
  ): boolean {
    const { clientX: x, clientY: y } = event
    for (const frame of pageEditor.querySelectorAll<HTMLElement>(
      ':scope > [data-section-widget-frame]',
    )) {
      const id = frame.dataset.sectionWidgetFrame ?? ''
      const block = frame.querySelector<HTMLElement>(
        `[data-page-section="${CSS.escape(id)}"]`,
      )
      const box = block?.getBoundingClientRect()
      if (!block || !box || box.height <= 0) continue
      if (y < box.top || y > box.bottom) continue
      const side = x > box.right ? 'end' : x < box.left ? 'start' : null
      // Over the block the press is the block's own (FR-SECTION-021).
      if (!side || !target.contains(block)) return false
      const besideEntry = [...block.querySelectorAll('.check-row')].some(
        (row) => {
          const rowBox = row.getBoundingClientRect()
          return (
            y >= rowBox.top &&
            y <= rowBox.bottom &&
            row.querySelector<HTMLElement>('.rich-text-content')
              ?.isContentEditable === true
          )
        },
      )
      if (besideEntry) return false
      const caret = block.querySelector<HTMLElement>(
        `[data-block-${side}="${CSS.escape(id)}"]`,
      )
      if (!caret) return false
      // The browser would put its own caret where the press landed.
      event.preventDefault()
      pressedBesideBlock = true
      deactivatePageSelectionBridge(true)
      caret.focus({ preventScroll: true })
      // FR-SECTION-097: the caret is the browser's own, drawn where the
      // selection is: collapsed inside the position beside the block, and
      // nowhere else. Focus puts it there, but only when focus moves; a
      // selection cleared here stays cleared in some Chromium builds, which
      // leaves the position focused and no caret drawn (FR-SECTION-115).
      showBlockCaret(caret)
      // FR-SECTION-071: a drag from here selects from the position after the
      // block (or before it, FR-SECTION-090), between it and its neighbor,
      // to the pointer.
      const index = Array.prototype.indexOf.call(pageEditor.childNodes, frame)
      bridgeStart = {
        node: pageEditor,
        offset: side === 'end' ? index + 1 : index,
        editor: pageEditor,
      }
      pressedBesideContent = { x, y, moved: false }
      return true
    }
    return false
  }

  function scrollsItsContent(element: HTMLElement): boolean {
    if (element.scrollHeight <= element.clientHeight) return false
    return /auto|scroll/.test(getComputedStyle(element).overflowY)
  }

  /** Whether a press is outside an element's client area: on its scrollbar. */
  function pressedOnScrollbar(element: HTMLElement, event: MouseEvent): boolean {
    const box = element.getBoundingClientRect()
    const left = box.left + element.clientLeft
    const top = box.top + element.clientTop
    return (
      event.clientX < left ||
      event.clientX >= left + element.clientWidth ||
      event.clientY < top ||
      event.clientY >= top + element.clientHeight
    )
  }

  /**
   * FR-SECTION-085: extend the caret a press beside a line put at its start
   * (forward) or its end (backward) over one word, by the browser's own word
   * steps, as its double-click finds a word. An empty line has no word: a
   * step from it would reach into the next line, so the caret stays.
   */
  function selectWordAtCaret(forward: boolean): void {
    const selection = window.getSelection()
    const caret = selection?.focusNode
    if (!selection || !caret || !selection.isCollapsed) return
    const offset = selection.focusOffset
    const line = (
      caret instanceof Element ? caret : caret.parentElement
    )?.closest('p, h1, h2, h3, h4, h5, h6, pre, .rich-text-content')
    selection.modify('extend', forward ? 'forward' : 'backward', 'word')
    const focus = selection.focusNode
    if (!line || !focus || !line.contains(focus) || selection.isCollapsed) {
      selection.collapse(caret, offset)
    }
  }

  /** The box that scrolls the page content, or null when the window does. */
  function contentScroller(): HTMLElement | null {
    for (
      let element = selectionBridgeElement?.parentElement ?? null;
      element && element !== document.documentElement;
      element = element.parentElement
    ) {
      if (scrollsItsContent(element)) return element
    }
    return null
  }

  let besideScrollFrame = 0

  /**
   * FR-SECTION-071: the browser scrolls a selection drag of its own when the
   * pointer reaches the edge of the view. A drag the page resolves gets the
   * same from here: the content scrolls while the pointer is at or past the
   * top or bottom edge, faster the further out it is, and the selection
   * follows through the scroll (`selectBesideContent`).
   */
  function scrollForDragBesideContent(): void {
    cancelAnimationFrame(besideScrollFrame)
    const step = (): void => {
      const point = dragBesideContent
      if (!pressedBesideContent || !point) return
      const scroller = contentScroller()
      const box = scroller?.getBoundingClientRect()
      const top = box?.top ?? 0
      const bottom = box?.bottom ?? window.innerHeight
      const edge = 24
      const past =
        point.y < top + edge
          ? point.y - (top + edge)
          : point.y > bottom - edge
            ? point.y - (bottom - edge)
            : 0
      if (past === 0) return
      const distance = Math.sign(past) * Math.min(24, 4 + Math.abs(past) / 3)
      if (scroller) scroller.scrollTop += distance
      else window.scrollBy(0, distance)
      besideScrollFrame = requestAnimationFrame(step)
    }
    besideScrollFrame = requestAnimationFrame(step)
  }

  /**
   * Put the caret at a point of one of the page's editors. The editor takes
   * it into its own state (`PLACE_CARET_EVENT`); an element that is no such
   * editor gets focus and the caret in the document.
   */
  function placeCaretInEditor(
    editor: HTMLElement,
    point: SelectionPoint,
  ): boolean {
    const detail: PlaceCaretDetail = { ...point, placed: false }
    editor.dispatchEvent(
      new CustomEvent(PLACE_CARET_EVENT, { detail, bubbles: true }),
    )
    if (detail.placed) return true
    editor.focus({ preventScroll: true })
    try {
      window.getSelection()?.collapse(point.node, point.offset)
      return true
    } catch {
      // The node was replaced under the gesture; the editor keeps its caret.
      return false
    }
  }

  /**
   * A press anywhere starts a new gesture. One that lands outside the content
   * (the title, a dialog, the sidebar) is not a selection of the page, and a
   * drag start left over from an earlier, cancelled gesture must not take it.
   */
  function beginPointerGesture(event: PointerEvent): void {
    cancelAnimationFrame(dragEndFrame)
    keyboardSelectionColumn = null
    dragBesideContent = null
    pressedBesideContent = null
    pressedBesideBlock = false
    pressedImage = null
    gesturePointerType = event.pointerType
    gesturePress = { x: event.clientX, y: event.clientY }
    const target = event.target
    if (
      !selectionBridgeActive &&
      !(target instanceof Node && selectionBridgeElement?.contains(target))
    ) {
      bridgeStart = null
    }
  }

  /** The gesture is over, however it ended. */
  function endPointerGesture(event: PointerEvent): void {
    dragBesideContent = null
    pressedBesideContent = null
    cancelAnimationFrame(besideScrollFrame)
    if (event.type === 'pointercancel' && !selectionBridgeActive) {
      // A cancelled press (the browser took it for a drag or a scroll) gets
      // no pointerup, which is where a press normally lets go of its start.
      bridgeStart = null
    }
  }

  function selectBesideContent(): void {
    const point = dragBesideContent
    const bridge = selectionBridgeElement
    const pageEditor = bridge?.querySelector<HTMLElement>('[data-flow-editor]')
    const image = pressedImage
    if (image && point && pageEditor) {
      // FR-SECTION-084: a drag from an image never covers that image; it
      // selects from the image's edge facing the pointer.
      const index = Array.prototype.indexOf.call(pageEditor.childNodes, image.frame)
      if (index >= 0) {
        bridgeStart = {
          node: pageEditor,
          offset: point.y >= image.y ? index + 1 : index,
          editor: pageEditor,
        }
      }
    }
    const start = bridgeStart
    if (!point || !start || !bridge || bridgeBlank) return
    const selection = window.getSelection()
    if (!pageEditor || !selection) return
    // FR-SECTION-084, FR-SECTION-086: in a gap, and on an image or a
    // canvas, the blocks' heights decide, as over the content.
    const edge = dragEndByHeight(pageEditor, point.x, point.y, start)
    // On a checklist entry's row the line at the pointer's height is that
    // entry's, also beside its label (FR-SECTION-072).
    const row = edge
      ? null
      : [...pageEditor.querySelectorAll<HTMLElement>('.check-row')].find(
          (entry) => {
            const box = entry.getBoundingClientRect()
            return point.y >= box.top && point.y <= box.bottom
          },
        )
    const label = row?.querySelector<HTMLElement>('.rich-text-content')
    const target: SelectionPoint | null = edge
      ? { node: edge.node, offset: edge.offset }
      : selectionPointNear(
          label ? [label] : selectionStops(pageEditor),
          point.x,
          point.y,
        )
    if (!target) return
    // FR-SECTION-086: the browser's own drag of a press in page text moves
    // the end after this, also when it is already in place.
    holdDragEnd(start, target)
    if (
      selection.anchorNode === start.node &&
      selection.anchorOffset === start.offset &&
      selection.focusNode === target.node &&
      selection.focusOffset === target.offset
    ) {
      return
    }
    const targetElement =
      target.node instanceof Element ? target.node : target.node.parentElement
    // An end between two blocks is no editor's: the editable ancestor holds
    // it, as it holds one that leaves the start's editor.
    const crosses =
      target.node === pageEditor ||
      targetElement?.closest('.rich-text-content') !== start.editor
    if (pressedBesideBlock) {
      // FR-SECTION-071: a drag from after a block (FR-SECTION-083) selects
      // now; the bar after the block lets go of focus, so a key pressed next
      // no longer removes the block. The range starts between two blocks,
      // where no editor holds a caret: the editable ancestor holds it.
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        active.matches('[data-block-end], [data-block-start]')
      ) {
        active.blur()
      }
    }
    // A range inside one editor is that editor's own; one that leaves it
    // needs the editable ancestor, as when the pointer crosses over content.
    if (crosses || selectionBridgeActive || pressedBesideBlock || image) {
      openPageSelectionBridge(target.node)
      if (edge) openFramesFor(edge, start, pageEditor)
    }
    try {
      selection.setBaseAndExtent(
        start.node,
        start.offset,
        target.node,
        target.offset,
      )
    } catch {
      return
    }
    if (selectionBridgeActive) {
      // The bridge puts its remembered end back on every selection change;
      // left stale, it would undo each step the selection takes out here.
      bridgeFocus = target
      bridgePoint = null
      document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    }
  }

  function releasePageSelectionBridge(event: PointerEvent): void {
    const showBubble = (): void => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
      // Every editor checks the range; only the one that owns the anchor keeps
      // it, so the toolbar belongs to where the gesture started.
      selectionBridgeElement?.dispatchEvent(
        new CustomEvent('planrs-show-bubble-menu', { bubbles: true }),
      )
    }
    if (!usePageRoot || event.pointerType === 'touch') {
      deactivatePageSelectionBridge()
      bridgeStart = null
      return
    }
    const anchor = bridgeAnchor
    if (!selectionBridgeActive || !anchor) {
      // The gesture never crossed into another editor, so the nested editor
      // keeps the native click and caret it already has. A cross range that
      // the browser already finalized still gets its toolbar.
      deactivatePageSelectionBridge()
      const settled = window.getSelection()
      if (settled && opaqueSelectionBoundary(settled)) showBubble()
      bridgeStart = null
      return
    }
    // A press in blank page chrome places one explicit caret and never crosses
    // an editor by dragging. Apply it after the browser's default selection so
    // the hit test cannot move it into a neighboring widget or section.
    if (bridgeBlank) {
      const blank = bridgeBlank
      requestAnimationFrame(() => {
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(blank)
        deactivatePageSelectionBridge()
      })
      bridgeStart = null
      return
    }
    if (!bridgeFocus) {
      deactivatePageSelectionBridge()
      bridgeStart = null
      return
    }
    // Finish after the browser applies mouseup's native selection. Firefox
    // can otherwise replace the cross-editor endpoint with the frame edge.
    requestAnimationFrame(() => {
      if (bridgeAnchor !== anchor) return
      extendPageSelectionBridge(event)
      deactivatePageSelectionBridge()
      showBubble()
    })
    // Some platforms finalize the native range before the next frame. Show the
    // toolbar once now and once after the bridge settles.
    showBubble()
    bridgeStart = null
  }

  // The page editor that should take focus at its own caret after a cut.
  let cutCaretHandle: RichTextSelectionHandle | null = null

  /**
   * Copy or cut a selection that crosses blocks the page editor does not
   * hold. False leaves the selection to the checklist or editor it is in.
   */
  function copyPageSelection({ target, cut, data }: CopyRequest): boolean {
    const selection = window.getSelection()
    if (!selectionBridgeActive && !selectionBridgeElement?.contains(target)) {
      return false
    }
    let taken = false
    if (usePageRoot && selection && opaqueSelectionBoundary(selection)) {
      // FR-SECTION-057: keep the block boundaries of the selection, so a
      // paste rebuilds the same blocks. Read them before a cut removes them.
      const copied = pageSelectionBlocks(selection.getRangeAt(0))
      const [first] = copied.blocks
      const image =
        copied.blocks.length === 1 && first?.type === 'image' ? first.image : null
      const plain = plainTextWithoutImages(selection)
      data.setData(
        'text/plain',
        // FR-IMAGE-025: text next to an image makes other applications paste
        // the text instead of the image.
        image
          ? ''
          : plain.trim() === ''
            ? pageClipboardText(copied.blocks, copied.rendered)
            : plain,
      )
      if (pageClipboardHasStructure(copied.blocks)) {
        data.setData(
          PAGE_CLIPBOARD_MIME,
          serializePageClipboard(copied.blocks),
        )
      }
      if (image) {
        // FR-IMAGE-025: one image block goes as the image too, for other
        // applications, as a browser copies an image.
        const blob = image.blob
        data.setData(
          'text/html',
          imageClipboardHtml(image, new URL(blobUrl(blob), location.href).href),
        )
        // From the bytes the block shows, or the copy queued on this device;
        // never a new download (DR-0046). A block that shows nothing has no
        // queued copy either, and the write goes on without the image.
        const shown = shownImage(blob)
        data.setImage(
          shown
            ? () => Promise.resolve(shown)
            : () =>
                readQueuedImage(blob).then((queued) => {
                  if (!queued) throw new Error('The block shows no image')
                  return queued
                }),
        )
      } else if (!cut) {
        // The page document can't serialize the contents of its widget atoms.
        // Use the rendered selection, leaving out editor controls and node IDs.
        const contents = document.createElement('div')
        contents.append(selection.getRangeAt(0).cloneContents())
        for (const control of contents.querySelectorAll(
          'button:not([data-user-id]), input, .rich-text-toolbar, .heading-level-menu, .page-section-draft-host, .page-section-dropzone-host, .view-block-source, [aria-hidden="true"], .document-reference-tooltip, [data-block-end], [data-block-start]',
        )) control.remove()
        for (const element of contents.querySelectorAll(
          '[data-section-id], [data-section-widget], [data-page-section], [data-focus-key], [contenteditable]',
        )) {
          for (const attribute of [
            'data-section-id',
            'data-section-widget',
            'data-page-section',
            'data-focus-key',
            'data-section-kind',
            'contenteditable',
          ]) {
            element.removeAttribute(attribute)
          }
        }
        for (const reference of contents.querySelectorAll('.reference-redacted')) {
          reference.replaceWith(reference.textContent ?? '')
        }
        // FR-ACCESS-012: a reference not available offline keeps its target
        // and loses the placeholder; other placeholders go entirely.
        stripOfflinePlaceholders(contents)
        data.setData('text/html', contents.innerHTML)
      }
      // The browser must not delete DOM across independently owned editors;
      // each owner removes its own part of the range instead.
      taken = true
      if (cut && pageCanWrite) cutBridgedSelection(selection)
    }
    // Whoever copies or cuts next needs the selection intact. Drop the
    // editable ancestor once that is done, before the next interaction.
    const anchor = bridgeAnchor
    setTimeout(() => {
      if (bridgeAnchor === anchor) deactivatePageSelectionBridge(true)
      cutCaretHandle?.focusSelection?.()
      cutCaretHandle = null
    }, 0)
    return taken
  }

  /** Whether a focused element takes a paste of text itself. */
  function takesTextPaste(element: Element): boolean {
    // A caret position beside a block is editable only to show the caret; a
    // paste there is the page's (FR-SECTION-089).
    if (isBlockCaret(element)) return false
    if (element instanceof HTMLElement && element.isContentEditable) return true
    if (element instanceof HTMLTextAreaElement) return true
    return (
      element instanceof HTMLInputElement &&
      !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(element.type)
    )
  }

  /**
   * A paste while the caret is not in the page text: nothing has focus, or
   * a block of the page such as an image or a table does. Image files are
   * added right after that block, or at the end of the page (FR-IMAGE-027);
   * blocks copied in planrs pasted while a block has focus go there too
   * (FR-IMAGE-026). The page text and text fields take their own pastes. A
   * focused checklist checkbox is its checklist's focus, but copied checklist
   * entries stay the checklist's to paste (FR-CHECK). A paste as plain text
   * (Shift) is text only: no blocks and no images.
   */
  function pasteOutsidePageText({ data, event, plain }: PasteRequest): boolean {
    const bridge = selectionBridgeElement
    const handle = pageEditorHandle()
    if (plain || !pageCanWrite || !bridge || !handle?.pasteAfter) return false
    const active = document.activeElement
    const at = active && active !== document.body ? active : document.body
    if (takesTextPaste(at)) return false
    // FR-CANVAS-179, FR-CANVAS-180: a canvas, and the block objects on it,
    // take their own pastes.
    if (at.closest('[data-canvas-paste]')) return false
    // A paste elsewhere in the app, such as the sidebar, is not the page's.
    const inPage = bridge.contains(at)
    if (!inPage && !at.contains(bridge)) return false
    if (
      inPage &&
      at.closest('.checklist') &&
      parseChecklistClipboard(data.getData(CHECKLIST_CLIPBOARD_MIME))
    ) {
      return false
    }
    const blocks = inPage
      ? parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME))
      : null
    const files = blocks ? [] : transferImageFiles(event?.clipboardData ?? null)
    const text =
      event?.clipboardData?.getData('text/plain') ?? data.getData('text/plain')
    if (!blocks && (files.length === 0 || text.trim() !== '')) return false
    let block = inPage
      ? (at.closest<HTMLElement>('[data-page-section]')?.dataset.pageSection ??
        null)
      : null
    // Before a block (FR-SECTION-089) is right after the block above it.
    if (block !== null && at.matches('[data-block-start]')) {
      const index = pageSections.findIndex((section) => section.id === block)
      block = pageSections[index - 1]?.id ?? block
    }
    return handle.pasteAfter(data, files, block)
  }

  // The page is asked first about any copy, cut, or paste on it.
  $effect(() =>
    registerClipboardOwner(document.documentElement, {
      order: 'outer',
      copy: copyPageSelection,
      paste: pasteOutsidePageText,
    }),
  )

  /**
   * FR-IMAGE-024: select the whole opaque block `sectionId`, as a selection
   * from just before it to just after it, which copy and cut take as a
   * block the selection wholly covers.
   */
  function selectWholeBlock(sectionId: string, focus: HTMLElement): void {
    const frame = widgetFrame(sectionId)
    const selection = window.getSelection()
    const parent = frame?.parentNode
    if (!frame || !parent || !selection) return
    const index = Array.prototype.indexOf.call(parent.childNodes, frame)
    const current = selection.rangeCount === 1 ? selection.getRangeAt(0) : null
    if (
      current?.startContainer !== parent ||
      current.startOffset !== index ||
      current.endContainer !== parent ||
      current.endOffset !== index + 1
    ) {
      const range = document.createRange()
      range.setStart(parent, index)
      range.setEnd(parent, index + 1)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    // A selection placed in the page text takes focus there; the block keeps
    // it (FR-IMAGE-028).
    if (document.activeElement !== focus) focus.focus({ preventScroll: true })
  }

  /**
   * FR-SECTION-118, FR-SECTION-119: Remove on a block's placeholder removes
   * the block as Delete after it does, so the undo shortcut brings it back.
   * The caret lands in a neighbouring block first, never above the page's
   * blocks (FR-SECTION-110).
   */
  function removePlaceholderBlock(sectionId: string): void {
    if (!focusAdjacentPageSection(sectionId, 1, true)) {
      focusAdjacentPageSection(sectionId, -1, true)
    }
    onRemoveBlockEnd(sectionId)
  }

  /**
   * FR-IMAGE-024: Backspace or Delete on a selected block removes it as a
   * cut does, so the undo shortcut brings it back (FR-SECTION-058).
   */
  function removeWholeBlock(sectionId: string): void {
    const frame = widgetFrame(sectionId)
    const handle = frame
      ? [...flowSelectionHandles.values()].find((entry) =>
          entry.dom.contains(frame),
        )
      : undefined
    if (!frame || !handle?.cutPageRange) return
    const range = document.createRange()
    range.setStartBefore(frame)
    range.setEndAfter(frame)
    // Land in a neighboring block first: this one is about to disappear.
    // Never above the page's blocks (FR-SECTION-110).
    if (!focusAdjacentPageSection(sectionId, 1, true)) {
      focusAdjacentPageSection(sectionId, -1, true)
    }
    const undo = handle.cutPageRange(range)
    if (undo) registerPageCutUndo(undo)
  }

  /**
   * FR-IMAGE-024, FR-IMAGE-028: a press on an image starts no selection of
   * the browser's own; the click it becomes focuses and selects its block
   * (`clickImageBlock`). Moved, it is a drag selection the page makes
   * (`selectBesideContent`), which leaves focus where it was.
   */
  function pressImageBlock(event: MouseEvent, sectionId: string): void {
    if (event.button !== 0) return
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const image =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('.image-block-focus')
        : null
    const frame = image?.closest<HTMLElement>('[data-section-widget-frame]')
    if (!image || !frame) return
    event.preventDefault()
    pressedImage = { sectionId, image, frame, x: event.clientX, y: event.clientY }
    if (usePageRoot && gesturePointerType === 'mouse') {
      pressedBesideContent = { x: event.clientX, y: event.clientY, moved: false }
    }
  }

  /**
   * FR-IMAGE-024, FR-IMAGE-028: a click on an image, a press released where
   * it was, focuses and selects its block. A press that moved was a drag.
   */
  function clickImageBlock(event: MouseEvent, sectionId: string): void {
    const press = pressedImage
    pressedImage = null
    if (!press || press.sectionId !== sectionId) return
    if (!(event.target instanceof Node) || !press.image.contains(event.target)) {
      return
    }
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) return
    selectWholeBlock(sectionId, press.image)
  }

  /** The keys of a focused image block, as after a block (FR-SECTION-026). */
  function imageBlockKeydown(event: KeyboardEvent, sectionId: string): void {
    if (
      !(event.target instanceof Element) ||
      !event.target.matches('.image-block-focus') ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      // Right is the caret position after the block; down is the next
      // block, or that position after the page's last block.
      if (event.key === 'ArrowRight' || !focusAdjacentPageSection(sectionId, 1)) {
        document
          .querySelector<HTMLElement>(`[data-block-end="${CSS.escape(sectionId)}"]`)
          ?.focus()
      }
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      // Left is the caret position before the block (FR-SECTION-089); up is
      // the block above.
      // Left stays among the blocks (FR-SECTION-111).
      if (event.key === 'ArrowUp' || !focusBlockStart(sectionId)) {
        focusAdjacentPageSection(sectionId, -1, event.key === 'ArrowLeft')
      }
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      // FR-SECTION-091: as for a selected character, the caret goes to the
      // side the key names; the page does not scroll.
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Home') focusBlockStart(sectionId)
      else focusBlockEndOf(sectionId)
      return
    }
    if (!pageCanWrite) return
    if (event.key === 'Enter' && !event.shiftKey) {
      // FR-SECTION-029: Enter on a block starts a new line below it.
      event.preventDefault()
      event.stopPropagation()
      void addSectionAfter(sectionId)
      return
    }
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault()
      event.stopPropagation()
      removeWholeBlock(sectionId)
    }
  }

  function widgetFrame(id: string): HTMLElement | null {
    return (
      selectionBridgeElement?.querySelector<HTMLElement>(
        `[data-section-widget-frame="${CSS.escape(id)}"]`,
      ) ?? null
    )
  }

  function widgetFrameId(node: Node): string | null {
    const element = node instanceof Element ? node : node.parentElement
    return (
      element?.closest<HTMLElement>('[data-section-widget-frame]')?.dataset
        .sectionWidgetFrame ?? null
    )
  }

  /** The entries of a checklist block that lie inside `range`. */
  /** Whether a view shows a checklist, whose entries copy on their own. */
  function viewShowsChecklist(view: ViewBlockConfig): boolean {
    const target = resolveView(view)
    return target.status === 'ready' && target.block.type === 'checklist'
  }

  function checklistEntriesInRange(
    frame: HTMLElement | null,
    range: Range,
  ): ChecklistClipboardEntry[] {
    const checklist = frame?.querySelector('.checklist')
    if (!checklist) return []
    const detail: PageCopyDetail = { range, entries: [] }
    checklist.dispatchEvent(new CustomEvent(PAGE_COPY_EVENT, { detail }))
    return detail.entries
  }

  /**
   * The blocks a selection that crosses opaque blocks covers, in page order.
   * Page text comes from the page editor. A checklist gives the entries inside
   * the selection, whether the selection covers it or only reaches into it; a
   * table or a view is copied only when the selection covers it wholly.
   */
  function pageSelectionBlocks(range: Range): {
    blocks: PageClipboardBlock[]
    rendered: (index: number) => string
  } {
    const pageEditor = selectionBridgeElement?.querySelector<HTMLElement>(
      '[data-flow-editor]',
    )
    const handle = [...flowSelectionHandles.values()].find(
      (entry) => entry.dom === pageEditor,
    )
    const parts: Array<{ id: string; html: string; widget: boolean; whole: boolean }> =
      (handle?.copyPageRange?.(range) ?? []).map((part) => ({
        id: part.id,
        html: part.html,
        widget: part.widget !== undefined,
        whole: true,
      }))
    // An end of the selection inside a block is not part of the page text;
    // that block is only partly selected.
    const startId = widgetFrameId(range.startContainer)
    const endId = widgetFrameId(range.endContainer)
    if (startId) {
      parts.unshift({ id: startId, html: '', widget: true, whole: false })
    }
    if (endId && endId !== startId) {
      parts.push({ id: endId, html: '', widget: true, whole: false })
    }
    const blocks: PageClipboardBlock[] = []
    const frames: Array<HTMLElement | null> = []
    for (const part of parts) {
      if (!part.widget) {
        blocks.push({ type: 'text', html: part.html })
        frames.push(null)
        continue
      }
      const section = pageSections.find((entry) => entry.id === part.id)
      if (!section || section.draft) continue
      const frame = widgetFrame(part.id)
      if (section.type === 'table') {
        if (!part.whole) continue
        blocks.push({ type: 'table', table: tableConfigFor(section.id) })
        frames.push(frame)
        continue
      }
      if (section.type === 'image') {
        // FR-IMAGE-021: an image copies as its block, naming the same blob.
        if (!part.whole || !section.image) continue
        blocks.push({ type: 'image', image: section.image })
        frames.push(frame)
        continue
      }
      if (section.type === 'link') {
        // FR-LINK-031: a link block copies its link and stored preview.
        if (!part.whole || !section.link) continue
        blocks.push({ type: 'link', link: section.link })
        frames.push(frame)
        continue
      }
      if (section.type === 'canvas') {
        // FR-CANVAS-041: a canvas is copied whole or not at all.
        if (!part.whole || !section.canvas) continue
        blocks.push({ type: 'canvas', canvas: section.canvas })
        frames.push(frame)
        continue
      }
      if (section.type !== 'checklist' && section.type !== 'view') continue
      // FR-CHECK-054: a checklist block copies as its entries, so a paste
      // makes a new list; only a view copies as a link to its source.
      const view = section.type === 'view' ? section.view : undefined
      if (view && (part.whole || !viewShowsChecklist(view))) {
        // A view is a link: copying the whole block copies the link, which
        // names the same block of the same page (DR-0037).
        if (!part.whole) continue
        blocks.push({ type: 'view', view })
        frames.push(frame)
        continue
      }
      const entries = checklistEntriesInRange(frame, range)
      if (entries.length === 0) continue
      blocks.push({ type: 'checklist', entries })
      frames.push(frame)
    }
    return {
      blocks,
      rendered: (index) => renderedBlockText(frames[index] ?? null),
    }
  }

  /**
   * The plain text of a selection, image blocks left out. An image has no
   * text of its own: a shown one adds none to a selection's text, and a block
   * that shows a message in its place (one redacted, or still uploading)
   * adds none either. While the page is editable for a drag (the selection
   * bridge), the browser counts text it is told not to select, so those
   * messages would be copied; laid out without the image blocks for this
   * one read, they are not. Nothing is painted in between.
   */
  function plainTextWithoutImages(selection: Selection): string {
    const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null
    const hidden: Array<[HTMLElement, string]> = []
    for (const block of selectionBridgeElement?.querySelectorAll<HTMLElement>(
      '.image-section[data-page-section]',
    ) ?? []) {
      if (!range?.intersectsNode(block)) continue
      hidden.push([block, block.style.display])
      block.style.display = 'none'
    }
    // FR-ACCESS-012: the not-available-offline text is not copied either.
    for (const placeholder of offlinePlaceholdersIn(selectionBridgeElement, range)) {
      hidden.push([placeholder, placeholder.style.display])
      placeholder.style.display = 'none'
    }
    try {
      return selection.toString()
    } finally {
      for (const [block, display] of hidden) block.style.display = display
    }
  }

  /**
   * The visible text of a table or view block, one line per row. An image
   * block has none (`plainTextWithoutImages`).
   */
  function renderedBlockText(frame: HTMLElement | null): string {
    if (!frame || frame.querySelector('.image-section')) return ''
    const rows = [...frame.querySelectorAll('tr, .check-row')]
    // FR-ACCESS-012: without the not-available-offline text.
    if (rows.length === 0) return textWithoutOfflinePlaceholders(frame).trim()
    return rows
      .map((row) => {
        const cells = [...row.querySelectorAll('th, td')]
        const parts = cells.length > 0 ? cells : [row]
        return parts
          .map((cell) =>
            textWithoutOfflinePlaceholders(cell).replace(/\s+/g, ' ').trim(),
          )
          .join('\t')
      })
      .join('\n')
  }

  /** Whether the page may cut entries out of the checklist in this frame. */
  function ownsChecklistIn(frame: HTMLElement): boolean {
    const owner = pageSections.find(
      (section) => section.id === frame.dataset.sectionWidgetFrame,
    )
    return owner?.type === 'checklist'
  }

  /**
   * FR-SECTION-068: a range that reaches into a checklist of the page from
   * outside and holds every entry of it covers that block, though it ends
   * inside it. Widen the range over the block, so the block goes as one
   * (FR-SECTION-058) and is not left without entries.
   */
  function widenOverCoveredChecklists(range: Range): Element[] {
    const widened: Element[] = []
    for (const end of ['start', 'end'] as const) {
      const node = end === 'start' ? range.startContainer : range.endContainer
      const frame = (
        node instanceof Element ? node : node.parentElement
      )?.closest<HTMLElement>('[data-section-widget-frame]')
      const checklist = frame?.querySelector('.checklist')
      if (!frame || !checklist || !ownsChecklistIn(frame)) continue
      // A selection inside one checklist is that checklist's own to cut.
      const other = end === 'start' ? range.endContainer : range.startContainer
      if (frame.contains(other)) continue
      const detail: PageCoversDetail = { range, covered: false }
      checklist.dispatchEvent(new CustomEvent(PAGE_COVERS_EVENT, { detail }))
      if (!detail.covered) continue
      if (end === 'start') range.setStartBefore(frame)
      else range.setEndAfter(frame)
      widened.push(checklist)
    }
    return widened
  }

  /**
   * Remove a cut selection that crosses opaque blocks. Page text belongs to
   * the page editor and checklist entries to their checklist. A table or a
   * view has no partial cut: it goes only when the selection covers it wholly.
   */
  function cutBridgedSelection(selection: Selection): void {
    const selected = selection.getRangeAt(0).cloneRange()
    const range = selected.cloneRange()
    const widened = widenOverCoveredChecklists(range)
    const pageEditor = selectionBridgeElement?.querySelector<HTMLElement>(
      '[data-flow-editor]',
    )
    const handle = [...flowSelectionHandles.values()].find(
      (entry) => entry.dom === pageEditor,
    )
    // A block the selection wholly covers goes as one block, with everything
    // in it (FR-SECTION-058). Its entries are not also cut one by one: that
    // would be a second step to undo, taken from a block that is gone.
    const wholeBlocks = new Set(
      handle?.cutPageRange
        ? (handle.copyPageRange?.(range) ?? [])
            .filter((part) => part.widget !== undefined)
            .map((part) => part.id)
        : [],
    )
    for (const checklist of selectionBridgeElement?.querySelectorAll(
      '.checklist',
    ) ?? []) {
      if (!range.intersectsNode(checklist)) continue
      const frame = checklist.closest<HTMLElement>(
        '[data-section-widget-frame]',
      )
      if (!frame || wholeBlocks.has(frame.dataset.sectionWidgetFrame ?? '')) {
        continue
      }
      // A view mirrors entries that another checklist owns; a cut that merely
      // passes over it must not remove them there.
      if (!ownsChecklistIn(frame)) continue
      checklist.dispatchEvent(
        new CustomEvent(PAGE_CUT_EVENT, { detail: { range } }),
      )
    }
    const undo = handle?.cutPageRange?.(range)
    if (undo) {
      registerPageCutUndo(undo)
    } else if (wholeBlocks.size > 0) {
      // The page removed nothing, so no block went with it: the entries of a
      // checklist the range was widened over are still that checklist's to
      // cut.
      for (const checklist of widened) {
        checklist.dispatchEvent(
          new CustomEvent(PAGE_CUT_EVENT, { detail: { range: selected } }),
        )
      }
    }
    // Leave one caret where the cut started, as a cut inside one editor does.
    // The page editor already holds it when the cut started in page text; the
    // rendered range cannot be trusted once the cut content is gone.
    const startElement =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement
    if (undo && !startElement?.closest('[data-section-widget-frame]')) {
      cutCaretHandle = handle ?? null
      selection.removeAllRanges()
    } else if (!selection.isCollapsed) {
      selection.collapseToStart()
    }
  }

  function protectBridgedSelection(event: InputEvent): void {
    if (!selectionBridgeActive) return
    const selection = window.getSelection()
    if (
      !eventElement(event)?.closest('.rich-text-content, input, textarea') ||
      (usePageRoot && selection && opaqueSelectionBoundary(selection))
    ) {
      event.preventDefault()
    }
  }

  /**
   * A browser selection can start in page text and end inside an opaque
   * section's nested editor. ProseMirror cannot map that endpoint into a text
   * position, so its selection reader would throw and collapse the selection.
   * While the bridge owns such a range, keep the DOM selection away from the
   * ProseMirror views; they still receive every selection that stays inside one
   * editor.
   */
  onMount(() => {
    const editorHost = (node: Node | null): Element | null => {
      const element =
        node instanceof Element ? node : (node?.parentElement ?? null)
      return element?.closest('.rich-text-content') ?? null
    }
    const guard = (event: Event): void => {
      if (!selectionBridgeActive) return
      restoreBridgeSelection()
      if (!usePageRoot) return
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0) return
      const range = selection.getRangeAt(0)
      const startEditor = editorHost(range.startContainer)
      const endEditor = editorHost(range.endContainer)
      if (startEditor && startEditor === endEditor) return
      const inWidget = (editor: Element | null): boolean => {
        if (!editor) return false
        return editor.closest('[data-section-widget-frame]') !== null
      }
      const crossesWidget = inWidget(startEditor) || inWidget(endEditor)
      if (!crossesWidget) return
      event.stopImmediatePropagation()
      document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    }
    document.addEventListener('selectionchange', guard, true)
    return () => document.removeEventListener('selectionchange', guard, true)
  })

  function deactivatePageSelectionBridge(force: boolean | Event = false): void {
    if (!selectionBridgeActive) return
    bridgeAnchor = null
    bridgeStart = null
    bridgeFocus = null
    bridgePoint = null
    bridgeBlank = null
    bridgeCrossedWidget = false
    const forced = force === true
    const selection = window.getSelection()
    if (!forced && selection && !selection.isCollapsed) {
      // Keep the bridge alive for copy/cut, but do not leave the editable
      // ancestor focused: its focus ring would stay on the page after a
      // cross-section selection.
      if (document.activeElement === selectionBridgeElement) {
        selectionBridgeElement?.blur()
      }
      return
    }
    selectionBridgeActive = false
    selectionBridgeElement?.removeAttribute('contenteditable')
    selectionBridgeElement?.removeAttribute('data-selection-bridge')
    for (const frame of selectionBridgeElement?.querySelectorAll<HTMLElement>(
      '[data-section-widget-frame][contenteditable="true"]',
    ) ?? []) {
      // Restore the non-editable island instead of removing the attribute:
      // an attribute-less frame would inherit editability from the page root
      // and the nested editors would lose their own focus and key handling.
      frame.setAttribute('contenteditable', 'false')
    }
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
      return
    }
    const anchor =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement
    const editor = anchor?.closest<HTMLElement>('.rich-text-content')
    if (!editor) return
    const range = selection.getRangeAt(0).cloneRange()
    const handle = [...flowSelectionHandles.values()].find((entry) => entry.dom === editor)
    if (handle?.focusRange(range)) return
    if (document.activeElement !== editor) {
      editor.focus({ preventScroll: true })
    }
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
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

  const legacyRuns = $derived(new Map(
    pageReorderMode || usePageRoot ? [] : pageFlowRuns(pageSections).flatMap((run) =>
      run.kind === 'flow' ? run.sections.map((section) => [section.id, run] as const) : [],
    ),
  ))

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
        const source = pageSections.find(
          (entry) => entry.id === section.id,
        )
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
  ): void {
    if (!sectionId) return
    focusAdjacentPageSection(sectionId, direction === 'previous' ? -1 : 1)
  }

  /** Step from the caret target after a block into the block's last field. */
  function focusBlockLastControl(sectionId: string, sideways: boolean): void {
    const fields = document.querySelectorAll<HTMLElement>(
      `[data-page-section="${CSS.escape(sectionId)}"] :is(.rich-text-content, .heading-input, [data-table-column], .table-cell, .canvas-surface, .image-block-focus)`,
    )
    const last = fields[fields.length - 1]
    // A block with no field of its own is stepped over; an image block
    // takes focus itself (FR-IMAGE-028).
    if (last) last.focus()
    // Left stays among the blocks (FR-SECTION-111).
    else focusAdjacentPageSection(sectionId, -1, sideways)
  }

  /** Whether a block is an opaque widget, with carets before and after it. */
  function isOpaqueSection(section: PageSectionEntry | undefined): boolean {
    return (
      section !== undefined &&
      section.type !== 'text' &&
      section.type !== 'heading'
    )
  }

  function blockCaret(
    side: 'start' | 'end',
    sectionId: string,
  ): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      `[data-block-${side}="${CSS.escape(sectionId)}"]`,
    )
  }

  /** FR-SECTION-089: put the caret before a block; false without one. */
  function focusBlockStart(sectionId: string): boolean {
    const caret = blockCaret('start', sectionId)
    if (!caret) return false
    caret.focus({ preventScroll: true })
    return true
  }

  /** FR-SECTION-010: put the caret after a block; false without one. */
  function focusBlockEndOf(sectionId: string): boolean {
    const caret = blockCaret('end', sectionId)
    if (!caret) return false
    caret.focus({ preventScroll: true })
    return true
  }

  /**
   * FR-SECTION-092: step from the caret before a block into its first field,
   * or onto the caret after it when it has none.
   */
  function focusBlockFirstControl(sectionId: string): void {
    const first = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(sectionId)}"] :is(.rich-text-content, .heading-input, [data-table-column], .table-cell, .canvas-surface, .image-block-focus)`,
    )
    if (first) focusSectionTarget(first, 1)
    else focusBlockEndOf(sectionId)
  }

  /** Whether the text block `sectionId` shows no text, image, or rule. */
  function textSectionEmpty(sectionId: string): boolean {
    const body = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(sectionId)}"] .rich-text-section`,
    )
    return body !== null && isRichTextEmpty(body.innerHTML)
  }

  /**
   * FR-SECTION-095: Backspace before a block acts on what is above it, as
   * Backspace at the start of a line does.
   */
  function backspaceBeforeBlock(sectionId: string): void {
    const index = pageSections.findIndex((section) => section.id === sectionId)
    const previous = index > 0 ? pageSections[index - 1] : undefined
    if (!previous) return
    if (isOpaqueSection(previous)) {
      focusBlockEndOf(previous.id)
    } else if (previous.type === 'text' && textSectionEmpty(previous.id)) {
      // The caret stays before this block, which moves up into the gap.
      removeEmptyTextSection(previous.id)
    } else {
      focusAdjacentPageSection(sectionId, -1)
    }
  }

  /**
   * FR-SECTION-094: Delete before a block removes it; the caret stays where
   * it was, at the start of what followed it, or else at the end of what was
   * above it.
   */
  function deleteAfterBlockStart(sectionId: string): void {
    const index = pageSections.findIndex((section) => section.id === sectionId)
    const next = pageSections[index + 1]
    const previous = index > 0 ? pageSections[index - 1] : undefined
    // Land in a neighboring block first: this one is about to disappear.
    const landedAfter =
      (isOpaqueSection(next) && focusBlockStart(next?.id ?? '')) ||
      focusAdjacentPageSection(sectionId, 1, true)
    if (!landedAfter) {
      const landedBefore =
        isOpaqueSection(previous) && focusBlockEndOf(previous?.id ?? '')
      // Never above the page's blocks (FR-SECTION-110).
      if (!landedBefore) focusAdjacentPageSection(sectionId, -1, true)
    }
    onRemoveBlockEnd(sectionId)
  }

  /** The keys of the caret before a block (FR-SECTION-091–FR-SECTION-096). */
  function blockStartKeydown(event: KeyboardEvent, sectionId: string): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const handled = (): void => {
      event.preventDefault()
      event.stopPropagation()
    }
    switch (event.key) {
      case 'Home':
        handled()
        return
      case 'End':
        handled()
        focusBlockEndOf(sectionId)
        return
      case 'ArrowRight':
      case 'ArrowDown':
        handled()
        focusBlockFirstControl(sectionId)
        return
      case 'ArrowLeft':
      case 'ArrowUp': {
        handled()
        const index = pageSections.findIndex((entry) => entry.id === sectionId)
        const previous = index > 0 ? pageSections[index - 1] : undefined
        // Before the first block, ArrowLeft stays and ArrowUp goes up into
        // the page title or the properties table (FR-SECTION-092,
        // FR-SECTION-109).
        if (!previous) {
          if (event.key === 'ArrowUp') focusAdjacentPageSection(sectionId, -1)
          return
        }
        if (
          event.key === 'ArrowLeft' &&
          isOpaqueSection(previous) &&
          focusBlockEndOf(previous.id)
        ) {
          return
        }
        focusAdjacentPageSection(sectionId, -1)
        return
      }
      case 'Enter':
        if (event.shiftKey) return
        handled()
        void addSectionBefore?.(sectionId)
        return
      case 'Backspace':
        handled()
        backspaceBeforeBlock(sectionId)
        return
      case 'Delete':
        handled()
        deleteAfterBlockStart(sectionId)
        return
    }
  }

  /**
   * FR-IMAGE-003: whether a drag is over the page's blocks, or over the page
   * body below the last one, where image files may be dropped.
   */
  function overPageBody(event: DragEvent): boolean {
    const bridge = selectionBridgeElement
    if (!pageCanWrite || !bridge) return false
    if (event.target instanceof Node && bridge.contains(event.target)) {
      return true
    }
    const box = bridge.getBoundingClientRect()
    return (
      box.width > 0 &&
      event.clientY >= box.bottom &&
      event.clientX >= box.left &&
      event.clientX <= box.right
    )
  }

  /** The page editor, which adds dropped images to the page. */
  function pageEditorHandle(): RichTextSelectionHandle | null {
    return (
      [...flowSelectionHandles.values()].find(
        (handle) => handle.dropFiles && handle.dom.closest('[data-page-root]'),
      ) ?? null
    )
  }

  /** File drags over the page that reached the page (FR-IMAGE-053). */
  const fileDragsSeen = new WeakSet<DragEvent>()
  let fileDropPreviewClear: ReturnType<typeof setTimeout> | null = null

  function hideFileDropPreview(): void {
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = null
    pageEditorHandle()?.previewFileDrop?.(null)
  }

  /**
   * FR-IMAGE-053: a block that takes dropped files itself, such as a canvas,
   * keeps the drag from the page. Once the browser has handed the drag to
   * everyone, a drag the page did not see hides the preview, before the next
   * frame shows it.
   */
  function noteFileDragOver(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    requestAnimationFrame(() => {
      if (!fileDragsSeen.has(event)) hideFileDropPreview()
    })
  }

  /**
   * FR-IMAGE-056: a drop anywhere ends the drag, also one that a block which
   * takes dropped files itself keeps from the page. The page editor takes
   * the preview's place first, while the drop is handed around.
   */
  function noteFileDrop(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    requestAnimationFrame(hideFileDropPreview)
  }

  /**
   * FR-IMAGE-056: the drag left what it was over. A drag that moves on is
   * over something else at once, which keeps the preview; one that left the
   * window or was cancelled is over nothing, and the preview goes.
   */
  function leaveFileDrag(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = setTimeout(hideFileDropPreview, 60)
  }

  /**
   * FR-IMAGE-050–FR-IMAGE-054, FR-IMAGE-058: show where a drop at the
   * pointer would add the dragged image files, or hide the preview when it
   * would add none.
   */
  function previewFileDrop(
    event: DragEvent,
    handle: RichTextSelectionHandle | null,
    onPage: boolean,
  ): void {
    fileDragsSeen.add(event)
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = null
    if (!handle?.previewFileDrop) return
    const count = draggedImageCount(event.dataTransfer)
    if (count === 0 || !onPage) {
      handle.previewFileDrop(null)
      return
    }
    const target = event.target instanceof Element ? event.target : null
    // Between blocks and in the page's own margin the pointer is beside
    // them, not on any text.
    const text = target?.closest('.flow-section')
    handle.previewFileDrop({
      count,
      x: event.clientX,
      y: event.clientY,
      over: target?.closest('[data-image-drop-preview]')
        ? 'preview'
        : text &&
            handle.dom.contains(text) &&
            !target?.closest('[data-section-widget-frame]')
          ? 'text'
          : 'block',
    })
  }

  /**
   * FR-IMAGE-004: a file dragged over the app outside the page may not be
   * dropped there, so the browser never leaves the app to open it. The page
   * editor takes image files dropped onto its text itself; the page takes
   * them over its blocks and below them (FR-IMAGE-003).
   */
  function guardFileDragOver(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    const handle = pageEditorHandle()
    const onPage = overPageBody(event)
    previewFileDrop(event, handle, onPage)
    if (event.defaultPrevented) return
    event.preventDefault()
    const target = event.target instanceof Element ? event.target : null
    const editable = target?.closest('[contenteditable="true"]')
    const accepted =
      editable?.closest('[data-flow-editor]') || (onPage && handle !== null)
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = accepted ? 'copy' : 'none'
    }
  }

  /**
   * FR-IMAGE-003: image files dropped onto a block (whose frame keeps the
   * drop from the page editor) go right after that block, and dropped below
   * the last block they go at the end. A drop the page editor took on its
   * text is already handled. A drop on the text inside a block, such as a
   * checklist entry, which that text refuses, goes where the preview stands
   * (FR-IMAGE-055).
   */
  function guardFileDrop(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    const handle = pageEditorHandle()
    // Only the text inside a block of the page refuses files it then leaves
    // to the page; anything else that took the drop keeps it.
    const target = event.target instanceof Element ? event.target : null
    const refusedInBlock =
      !!handle?.showsFileDropPreview?.() &&
      !!target?.closest('[data-section-widget-frame]') &&
      handle.dom.contains(target)
    if (event.defaultPrevented && !refusedInBlock) {
      hideFileDropPreview()
      return
    }
    event.preventDefault()
    const files = transferImageFiles(event.dataTransfer)
    if (files.length > 0 && overPageBody(event)) {
      handle?.dropFiles?.(files, event.clientY)
    }
    // FR-IMAGE-056: whatever took the drop, the drag is over.
    hideFileDropPreview()
  }

  /**
   * Backspace at the start of an empty text section removes it and keeps the
   * caret in the section above. The page's first section stays.
   */
  function handleBackspaceEmptySection(sectionId: string): boolean {
    if (!pageCanWrite) return false
    const index = pageSections.findIndex((section) => section.id === sectionId)
    if (index <= 0) return false
    const section = pageSections[index]
    if (section?.type !== 'text') return false
    const previous = pageSections[index - 1]
    // FR-SECTION-027: above an opaque block the caret stops after the block,
    // where the next Backspace removes it, instead of inside its last field.
    const blockEnd =
      previous && previous.type !== 'text' && previous.type !== 'heading'
        ? document.querySelector<HTMLElement>(
            `[data-block-end="${CSS.escape(previous.id)}"]`,
          )
        : null
    if (blockEnd) blockEnd.focus()
    else if (!focusAdjacentPageSection(sectionId, -1)) return false
    removeEmptyTextSection(sectionId)
    return true
  }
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

{#snippet viewSourceControl(section: PageSectionEntry)}
  <!-- FR-SECTION-054: a writer of the page re-binds the view to another
       source from the page gutter; the view's own content is read-only. -->
  {#if pageCanWrite}
    <button
      type="button"
      class="view-source-link"
      title="Change this view's source"
      aria-label="Change view source"
      onclick={() => openViewSourceEditor(section.id)}
    >
      <Icon name="clip" size={14} />
    </button>
  {/if}
{/snippet}

{#snippet viewSourceBanner(
  section: PageSectionEntry,
  viewTarget: ViewTarget | null,
)}
  <!-- FR-SECTION-128: subtle resting live-view indicator with a direct
       "Open source page" link whenever the view's source is readable. -->
  {#if section.type === 'view' && !section.draft && section.view?.$ref}
    {@const sourceId = section.view.$ref}
    {@const sourceBlock = section.view.block ?? null}
    {@const sourceTitle = viewSourceTitle(section)}
    <div class="view-block-source">
      {#if viewTarget?.status !== 'error'}
        <button
          type="button"
          class="view-open-source"
          title={`Open source page: ${sourceTitle}`}
          aria-label={`Open source page: ${sourceTitle}`}
          onclick={() => openDocumentReference(sourceId, sourceBlock, null)}
        >
          <Icon name="clip" size={11} />
          <span class="view-source-label">{sourceTitle}</span>
          <span class="view-source-open-hint" aria-hidden="true">↗</span>
        </button>
      {:else}
        <span class="view-source-static">
          <Icon name="clip" size={11} />
          <span class="view-source-label">Live view</span>
        </span>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet blockPlaceholder(
  section: PageSectionEntry,
  reason: 'failed' | 'unknown',
)}
  <!-- FR-SECTION-118, FR-SECTION-119: what stands in for a block the page
       cannot draw; the block's frame, drag, arrange, and carets stay. -->
  <div
    class="page-block-content"
    data-focus-key={section.id}
    inert={pageReorderMode}
  >
    <BlockPlaceholder
      type={section.type}
      {reason}
      onRemove={pageCanWrite
        ? () => removePlaceholderBlock(section.id)
        : undefined}
    />
  </div>
{/snippet}

{#snippet sectionBlock(section: PageSectionEntry, index: number)}
  {@const viewTarget =
    section.type === 'view' && !section.draft && section.view
      ? resolveView(section.view)
      : null}
  {#if section.type === 'checklist' ||
    (viewTarget?.status === 'ready' && viewTarget.block.type === 'checklist')}
    <!-- FR-CHECK-046, DR-0037: a view of another page's checklist is
         read-only for everyone. A checklist block, pasted or unlinked ones
         too, holds a list of this page and stays editable (FR-CHECK-054). -->
    {@const readOnlyView = section.type === 'view'}
    <section
      class="block checklist-block page-block"
      class:view-block={readOnlyView}
      data-view-link={readOnlyView ? section.id : undefined}
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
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
          inert={pageReorderMode}
        >
          {#if readOnlyView}
            {@render viewSourceBanner(section, viewTarget)}
          {/if}
          <ChecklistBlock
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
            itemCanWrite={(item) =>
              !readOnlyView && checklistItemCanWrite(item)}
            onPasteEntries={(item, entries) =>
              checklistPasteEntries(item, entries, section.id)}
            onIndent={(item, direction) =>
              checklistIndent(item, direction, section.id)}
            collaborationFor={collaborationFor}
            remoteSelections={remoteSelections}
            linkOptions={linkOptions}
            currentUser={currentUserSummary}
            users={userDirectory}
            referenceValues={referenceValues}
            resolveReferenceValue={resolveReferenceValue}
            resolveReferencePropertyValue={resolveReferencePropertyValue}
            openDocumentReference={openDocumentReference}
            openUser={openUserProfile}
            loadReferenceTarget={loadReferenceTarget}
            onToggle={(item) => void toggleChecklist(item, section.id)}
            onSaveLabel={(item, html) =>
              void saveChecklistLabel(item, html, section.id)}
            onRemove={(item) =>
              void removeChecklistItem(item, section.id)}
            onCutSelection={(removed, trimmed) =>
              cutChecklistSelection(removed, trimmed, section.id)}
            onEnterItem={(item) =>
              addChecklistItemAfter(item, section.id)}
            onDraftEnter={(html) =>
              handleChecklistDraftEnter(section.id, html)}
            onDraftLabel={setChecklistDraftLabel}
            onDraftBlur={(html, key) => void commitChecklistDraft(html, key)}
            onDraftIndent={checklistDraftIndent}
            onDraftNavigate={(direction) =>
              navigateChecklistDraft(direction, section.id)}
            onBackspaceEmptyItem={(item) =>
              backspaceEmptyChecklistEntry?.(section.id, item)}
            onDraftBackspace={() =>
              backspaceEmptyChecklistEntry?.(section.id, null)}
            onReferencesChange={(item, ids) =>
              updateRichTextReferences(
                `checklist:${item.targetId}`,
                ids,
              )}
            onFocusAdjacent={(item, direction) =>
              focusAdjacentChecklistEntry(item, direction, section.id)}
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
        </div>
        {#snippet failed()}
          {@render blockPlaceholder(section, 'failed')}
        {/snippet}
      </svelte:boundary>
      {#if readOnlyView}
        {@render viewSourceControl(section)}
      {/if}
      {@render pageSectionArrangeChrome(section.id)}
      {@render blockStartCaret(section.id)}
      {@render blockEndCaret(section.id)}
    </section>
  {:else if section.type === 'view'}
    <section
      class="block page-block view-block"
      class:table-block={viewTarget?.status === 'ready' &&
        viewTarget.block.type === 'table'}
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-view-link={section.id}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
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
          inert={pageReorderMode}
        >
          {@render viewSourceBanner(section, viewTarget)}
          {#if viewTarget?.status === 'loading'}
            <div class="rich-text-loading skeleton" aria-hidden="true"></div>
          {:else if viewTarget?.status === 'error'}
            <!-- FR-SECTION-081: say why there is nothing to show. -->
            <p class="view-block-message" role="status">{viewTarget.message}</p>
          {:else if viewTarget?.block.type === 'table'}
            {@const LinkedTableView = lazyLinkedTableView.get()}
            {#if LinkedTableView}
              <LinkedTableView
                config={viewTableConfigs[section.id] ?? null}
                status={viewTableStatuses[section.id] ?? 'ready'}
                error={viewTableErrors[section.id] ?? ''}
                tableId={section.id}
                headerSnippet={viewTableHeaderSnippet}
                cellSnippet={viewTableCellSnippet}
              />
            {:else}
              <div class="rich-text-loading skeleton" aria-hidden="true"></div>
            {/if}
          {:else if viewTarget?.block.type === 'canvas'}
            {@render viewCanvasBlock?.(section, viewTarget.block)}
          {:else if viewTarget}
            <!-- FR-SECTION-080: a text block or heading of another page,
                 read-only. -->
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
                currentUser: currentUserSummary,
                linkOptions,
              }}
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
                if (event.key === 'Backspace' || event.key === 'Delete') {
                  event.preventDefault()
                  discardViewDraft(section.id)
                }
              }}
              onfocusout={(event) => {
                const next = event.relatedTarget
                if (
                  next instanceof Element &&
                  next.closest('.table-cell-setup')
                ) {
                  return
                }
                discardViewDraft(section.id)
              }}
            >
              <Icon name="clip" />
              <span>Link a view source</span>
            </button>
          {/if}
        </div>
        {#snippet failed()}
          {@render blockPlaceholder(section, 'failed')}
        {/snippet}
      </svelte:boundary>
      {#if viewTarget}
        {@render viewSourceControl(section)}
      {/if}
      {@render pageSectionArrangeChrome(section.id)}
      {@render blockStartCaret(section.id)}
      {@render blockEndCaret(section.id)}
    </section>
  {:else if section.type === 'canvas'}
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
          inert={pageReorderMode}
        >
          {@render canvasBlock?.(section)}
        </div>
        {#snippet failed()}
          {@render blockPlaceholder(section, 'failed')}
        {/snippet}
      </svelte:boundary>
      {@render pageSectionArrangeChrome(section.id)}
      {@render blockStartCaret(section.id)}
      {@render blockEndCaret(section.id)}
    </section>
  {:else if section.type === 'image'}
    <!-- FR-IMAGE-010, FR-IMAGE-013: shown to every reader of the page. -->
    <!-- FR-IMAGE-046: the block sits where its image is aligned. -->
    <section
      class="block image-section page-block"
      data-align={section.image?.align ?? undefined}
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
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
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <!-- The press and the keys belong to the image inside, which takes
             focus (FR-IMAGE-024, FR-IMAGE-028); this only passes them on. -->
        <div
          class="page-block-content"
          data-focus-key={section.id}
          inert={pageReorderMode}
          onmousedown={(event) => pressImageBlock(event, section.id)}
          onclick={(event) => clickImageBlock(event, section.id)}
          onfocusin={(event) => {
            if (
              event.target instanceof HTMLElement &&
              event.target.matches('.image-block-focus')
            ) {
              selectWholeBlock(section.id, event.target)
            }
          }}
          onkeydown={(event) => imageBlockKeydown(event, section.id)}
        >
          <!-- Never lazy-load what may be the largest image shown first. -->
          <ImageBlock
            image={section.image}
            eager={index < 3}
            canWrite={pageCanWrite && !pageReorderMode}
            onlayout={setImageLayout
              ? (layout) => setImageLayout(section.id, layout, linkBlockEditor)
              : undefined}
          />
        </div>
        {#snippet failed()}
          {@render blockPlaceholder(section, 'failed')}
        {/snippet}
      </svelte:boundary>
      {@render pageSectionArrangeChrome(section.id)}
      {@render blockStartCaret(section.id)}
      {@render blockEndCaret(section.id)}
    </section>
  {:else if section.type === 'link'}
    <!-- FR-LINK-010, FR-LINK-014: shown to every reader of the page; only a
         writer of a writable page gets its actions. -->
    <section
      class="block link-section-block page-block"
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-align={linkAlignAttribute(section.link)}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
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
          inert={pageReorderMode}
        >
          <LinkBlock
            link={section.link}
            loading={linkPreviewPending?.(section.id) ?? false}
            canWrite={pageCanWrite}
            online={networkOnline}
            onShowAsLink={showLinkBlockAsLink
              ? () => showLinkBlockAsLink(section.id, linkBlockEditor)
              : undefined}
            onLoadPreview={requestLinkBlockPreview
              ? () => void handleLoadLinkPreview(section.id)
              : undefined}
            onLayoutChange={setLinkBlockLayout
              ? (layout) => setLinkBlockLayout(section.id, layout, linkBlockEditor)
              : undefined}
            onAlignChange={setLinkBlockAlign
              ? (align) => setLinkBlockAlign(section.id, align, linkBlockEditor)
              : undefined}
          />
          {#if linkPreviewFailed[section.id] && !section.link?.preview && !linkPreviewPending?.(section.id)}
            <p class="link-preview-feedback" role="status">
              Preview unavailable for this link.
            </p>
          {/if}
        </div>
        {#snippet failed()}
          {@render blockPlaceholder(section, 'failed')}
        {/snippet}
      </svelte:boundary>
      {@render pageSectionArrangeChrome(section.id)}
      {@render blockStartCaret(section.id)}
      {@render blockEndCaret(section.id)}
    </section>
  {:else if section.type === 'table'}
    <section
      class="block table-block page-block"
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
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
          inert={pageReorderMode}
          onpointerdowncapture={() => activateTableSection(section.id)}
          onfocusincapture={() => activateTableSection(section.id)}
        >
          {#if LocalTableView}
            <LocalTableView
              sectionId={section.id}
              config={tableConfigFor(section.id)}
              pageCanWrite={pageCanWrite}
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
              onColumnDrop={(event, columnId) =>
                dropTableColumn(event, columnId)}
              onRowDragStart={(event, rowRef) =>
                beginTableRowDrag(event, rowRef)}
              onRowDragEnd={endTableRowDrag}
              onRowDragOver={(event, rowRef) =>
                dragOverTableRow(event, rowRef)}
              onRowDrop={(event, rowRef) => dropTableRow(event, rowRef)}
              onAddRow={addTableRow ? () => addTableRow(section.id) : undefined}
              headerSnippet={tableHeaderSnippet}
              cellSnippet={tableCellSnippet}
              actionsSnippet={tableActionsSnippet}
              toolsHeaderSnippet={tableToolsHeaderSnippet}
            />
          {:else}
            <div class="rich-text-loading skeleton" aria-hidden="true"></div>
          {/if}
        </div>
        {#snippet failed()}
          {@render blockPlaceholder(section, 'failed')}
        {/snippet}
      </svelte:boundary>
      {@render pageSectionArrangeChrome(section.id)}
      {@render blockStartCaret(section.id)}
      {@render blockEndCaret(section.id)}
    </section>
  {:else}
    <!-- FR-SECTION-118: a block of a type this app does not know is kept as
         stored, moves and is removed as any block, and shows what it is. -->
    {@const storedType = section.type as string}
    <section
      class="block unknown-block page-block"
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
      ondragstart={pageCanWrite
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageCanWrite ? endPageSectionDrag : undefined}
      role="group"
      aria-label={storedType === ''
        ? 'Block with no type'
        : `Block of unknown type ${storedType}`}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      {@render blockPlaceholder(section, 'unknown')}
      {@render pageSectionArrangeChrome(section.id)}
      {@render blockStartCaret(section.id)}
      {@render blockEndCaret(section.id)}
    </section>
  {/if}
{/snippet}

{#snippet blockEndCaret(sectionId: PageSectionKey)}
  <!-- FR-SECTION-098: only an opaque block has a caret position after it; the
       end of a text or heading block is a position in its own text. -->
  {#if pageCanWrite && isOpaqueSection(pageSections.find((entry) => entry.id === sectionId))}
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
      onkeydown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key === 'Home' || event.key === 'End') {
          // FR-SECTION-091: as at the end of a line of text; never a scroll.
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Home') focusBlockStart(sectionId)
          return
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          // FR-SECTION-029: Enter after a block starts a new line below it.
          event.preventDefault()
          event.stopPropagation()
          void addSectionAfter(sectionId)
          return
        }
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          // FR-SECTION-028: the caret target behaves like a caret position.
          event.preventDefault()
          event.stopPropagation()
          focusAdjacentPageSection(sectionId, 1)
          return
        }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          event.preventDefault()
          event.stopPropagation()
          focusBlockLastControl(sectionId, event.key === 'ArrowLeft')
          return
        }
        if (event.key !== 'Backspace' && event.key !== 'Delete') return
        event.preventDefault()
        event.stopPropagation()
        // Land in a neighboring block first: this one is about to disappear.
        // The caret sat just before the next block, so that is where it stays.
        // Never above the page's blocks (FR-SECTION-110).
        if (!focusAdjacentPageSection(sectionId, 1, true)) {
          focusAdjacentPageSection(sectionId, -1, true)
        }
        onRemoveBlockEnd(sectionId)
      }}
    ></div>
  {/if}
{/snippet}

{#snippet blockStartCaret(sectionId: PageSectionKey)}
  {#if pageCanWrite}
    <!-- FR-SECTION-089, FR-SECTION-097: the caret position before a block,
         shown as the caret after a block is. The only selection while it has
         focus is the collapsed one inside it, where the caret is drawn. -->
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

{#snippet sectionWidget(sectionId: string)}
  {@const section = pageSections.find((entry) => entry.id === sectionId)}
  {#if section}
    {@render sectionBlock(section, sectionIndex(sectionId))}
  {/if}
{/snippet}

{#snippet flowEditor(key: string, inputs: FlowSectionInput[], pageRoot: boolean)}
  <section
    class="block flow-run page-block"
    data-page-root={pageRoot ? '' : undefined}
    data-flow-run={pageRoot ? undefined : key}
    role="group"
    aria-label={pageRoot ? 'Page text' : 'Text flow'}
  >
    <div class="page-block-content">
      {#await import('@/lib/components/editor/RichTextEditor.svelte')}
        <div class="rich-text-loading skeleton" aria-hidden="true"></div>
      {:then { default: RichTextEditor }}
        {@const collaboration = pageRoot
          ? pageBodyCollaboration
          : collaborationFor(key)}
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
          ariaLabel={pageRoot ? 'Page text' : 'Text flow'}
          referenceOptions={linkOptions}
          users={userDirectory}
          currentUser={currentUserSummary}
          referenceValueResolver={resolveReferenceValue}
          referencePropertyValueResolver={resolveReferencePropertyValue}
          onOpenReference={openDocumentReference}
          onOpenUser={openUserProfile}
          loadReferenceTarget={loadReferenceTarget}
          referenceValues={referenceValues}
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
          onBackspaceEmptySection={handleBackspaceEmptySection}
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
          onlinkblockadded={linkBlockAdded && pageRoot
            ? (id, replaced) => linkBlockAdded(id, replaced, linkBlockEditor)
            : undefined}
          onselectionhandle={(handle) => registerFlowSelectionHandle(key, handle)}
          onchange={() => {}}
        />
        {/key}
      {/await}
    </div>
  </section>
{/snippet}

<svelte:window
  onpointerdowncapture={beginPointerGesture}
  onmousedowncapture={placeCaretBesideContent}
  onpointerupcapture={endPointerGesture}
  onpointercancelcapture={endPointerGesture}
  onpointerup={releasePageSelectionBridge}
  onpointercancel={deactivatePageSelectionBridge}
  onkeydowncapture={extendSelectionWithKeyboard}
  onpointermovecapture={extendSelectionBesideContent}
  onscrollcapture={selectBesideContent}
  ondragovercapture={noteFileDragOver}
  ondragover={guardFileDragOver}
  ondragleave={leaveFileDrag}
  ondragend={hideFileDropPreview}
  ondrop={guardFileDrop}
  ondropcapture={noteFileDrop}
/>

<div
  class="page-selection-bridge"
  bind:this={selectionBridgeElement}
  contenteditable={selectionBridgeActive ? 'true' : undefined}
  data-selection-bridge={selectionBridgeActive ? 'true' : undefined}
  onpointerdowncapture={activatePageSelectionBridge}
  onmousedowncapture={activatePageSelectionBridge}
  onpointermovecapture={extendPageSelectionBridge}
  onbeforeinputcapture={protectBridgedSelection}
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
    {@render flowEditor('page-root', pageFlowInputs, true)}
  {/if}
{:else}
  {#each pageSections as section, index (section.id)}
    {@const run = legacyRuns.get(section.id)}
    {#if !run || run.sections[0]?.id === section.id}
      {@render dropzone(index)}
      {#if run}
        {@render flowEditor(run.key, run.sections.map(sectionFlowInput), false)}
      {:else if isOpaqueSection(section)}
        <!-- Every block but text and a heading, one of a type this app does
             not know included (FR-SECTION-118). -->
        {@render sectionBlock(section, index)}
  {:else if section.type === 'heading'}
    {@const headingLevel = section.level ?? 2}
    {@const headingValue =
      headingDrafts.value[section.id] ?? section.value ?? ''}
    {@const headingSelections = remoteSelections[section.id] ?? []}
    <section
      class="block heading-block page-block"
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
      ondragstart={pageCanWrite
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageCanWrite ? endPageSectionDrag : undefined}
      role="group"
      aria-label={pageSectionLabel(section)}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      <div class="page-block-content" inert={pageReorderMode}>
        <div class="heading-editor" data-focus-key={section.id}>
          <div
            class={`heading-field level-${headingLevel}`}
            class:read-only={!pageCanWrite}
          >
            <RemoteTextSelection
              text={headingValue}
              selections={headingSelections}
            />
            {#if pageCanWrite}
              <input
                class="heading-input"
                class:level-1={headingLevel === 1}
                class:level-2={headingLevel === 2}
                class:level-3={headingLevel === 3}
                data-heading-level={headingLevel}
                data-selection-key={section.id}
                value={headingValue}
                placeholder="Heading"
                aria-label={`Heading ${headingLevel}`}
                use:preserveTextSelection
                oninput={(event) =>
                  scheduleHeadingSave(
                    section.id,
                    event.currentTarget.value,
                  )}
                onblur={(event) =>
                  saveHeadingSection(
                    section.id,
                    event.currentTarget.value,
                  )}
                onkeydown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.currentTarget.blur()
                    return
                  }
                  if (
                    (event.key === 'ArrowUp' ||
                      event.key === 'ArrowDown') &&
                    !event.shiftKey &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey &&
                    event.currentTarget.selectionStart ===
                      event.currentTarget.selectionEnd
                  ) {
                    const moved = focusAdjacentPageSection(
                      section.id,
                      event.key === 'ArrowUp' ? -1 : 1,
                    )
                    if (moved) {
                      event.preventDefault()
                      return
                    }
                  }
                  if (
                    event.key !== 'Enter' ||
                    event.shiftKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.altKey ||
                    !pageCanWrite
                  ) {
                    return
                  }
                  event.preventDefault()
                  event.currentTarget.blur()
                  void addSectionAfter(section.id)
                }}
              />
            {:else}
              <div
                class="heading-input read-only"
                class:level-1={headingLevel === 1}
                class:level-2={headingLevel === 2}
                class:level-3={headingLevel === 3}
                data-heading-level={headingLevel}
                data-selection-key={section.id}
                aria-label={`Heading ${headingLevel}`}
              >
                {headingValue}
              </div>
            {/if}
          </div>
          {#if pageCanWrite}
            <div class="heading-level-menu">
              <button
                type="button"
                class="heading-level-trigger"
                title="Heading level"
                aria-label={`Heading level: H${headingLevel}`}
                aria-haspopup="menu"
              >
                H{headingLevel}
              </button>
              <div
                class="heading-level-options"
                role="menu"
                aria-label="Heading level"
              >
                {#each HEADING_LEVELS as level (level)}
                  <button
                    type="button"
                    class:active={headingLevel === level}
                    role="menuitemradio"
                    aria-checked={headingLevel === level}
                    title={`Heading ${level}`}
                    aria-label={`Heading ${level}`}
                    onmousedown={(event) =>
                      event.preventDefault()}
                    onclick={() =>
                      void setHeadingLevel(section, level)}
                  >
                    H{level}
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      </div>
    {@render pageSectionArrangeChrome(section.id)}
    </section>
  {:else}
    <section
      class="block text-block page-block"
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageCanWrite ? 'hold' : undefined}
      ondragstart={pageCanWrite
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageCanWrite ? endPageSectionDrag : undefined}
      role="group"
      aria-label={pageSectionLabel(section)}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      <div class="page-block-content" inert={pageReorderMode}>
      <div
        class="section-editor"
        data-focus-key={section.id}
        data-page-section={section.id}
      >
        {#await import('@/lib/components/editor/RichTextEditor.svelte')}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {:then { default: RichTextEditor }}
          <!-- FR-SYNC-037: a rollback replaces the page's Y.Doc. Remount so
               the editor binds to the new document; a stale binding would
               send its edits nowhere. -->
          {#key collaborationFor(section.id)?.doc ?? null}
          <RichTextEditor
            value={sectionDrafts.value[section.id] ?? section.value ?? ''}
            collaboration={pageReorderMode
              ? null
              : collaborationFor(section.id)}
            readOnly={!pageCanWrite}
            placeholder="Type / for commands, or start writing…"
            ariaLabel="Text section"
            referenceOptions={linkOptions}
          users={userDirectory}
          currentUser={currentUserSummary}
          referenceValueResolver={resolveReferenceValue}
          referencePropertyValueResolver={resolveReferencePropertyValue}
          onOpenReference={openDocumentReference}
          onOpenUser={openUserProfile}
          loadReferenceTarget={loadReferenceTarget}
          referenceValues={referenceValues}
            onreferenceschange={(ids: PageReference[]) =>
              updateRichTextReferences(section.id, ids)}
            onEnterAtEnd={() => void addSectionAfter(section.id)}
            sectionCommands={editorSectionCommands}
            onSectionCommand={(commandId: SectionCommandId, html: string) =>
              applyTextSectionCommand(section.id, commandId, html)}
            onNavigateSection={(direction: 'previous' | 'next') => {
              focusAdjacentPageSection(
                section.id,
                direction === 'previous' ? -1 : 1,
              )
            }}
            onchange={(html: string) => {
              if (collabDoc) {
                if (sectionDrafts.value[section.id] === html) return
                sectionDrafts.value = {
                  ...sectionDrafts.value,
                  [section.id]: html,
                }
              } else {
                scheduleSectionSave(section.id, html)
              }
            }}
            onblur={(html: string) => saveSection(section.id, html)}
          />
          {/key}
        {/await}
      </div>
      </div>
    {@render pageSectionArrangeChrome(section.id)}
    </section>
  {/if}
      {#if !pageReorderMode}{@render sectionDraft(section.id)}{/if}
    {/if}
  {/each}
{/if}
</div>
{#if imageUploads > 0}
  <!-- FR-IMAGE-008: a progress element, not a live region, for this
       interim state. -->
  <div class="image-upload-status">
    <progress
      class="image-upload-spinner"
      aria-labelledby={`${uid}-image-uploads`}
    ></progress>
    <span id={`${uid}-image-uploads`}>
      {imageUploads === 1 ? 'Uploading image…' : `Uploading ${imageUploads} images…`}
    </span>
  </div>
{/if}
{@render tableColumnEditor()}
{@render viewSourceEditor()}
{@render dropzone(pageSections.length)}
