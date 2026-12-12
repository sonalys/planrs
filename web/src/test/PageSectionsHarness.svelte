<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import CanvasBlock from '@/lib/components/canvas/CanvasBlock.svelte'
  import MapBlock from '@/lib/components/map/MapBlock.svelte'
  import PageSections from '@/lib/components/page/PageSections.svelte'
  import { createDraft } from '@/lib/utils/draft.svelte'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import type { CanvasChange, CanvasObject } from '@/lib/models/canvas/canvas'
  import type { MapChange, MapObject } from '@/lib/models/map/map'
  import type { ChecklistItemState } from '@/lib/models/page/checklist'
  import type { SectionCommand } from '@/lib/models/page/sectionCommands'
  import type { PageSectionEntry } from '@/lib/models/types'
  import { focusBlockEnd } from '@/lib/navigation/focusNavigation'
  import { checklistDocument } from './checklistLabels'
  import {
    focusAdjacentChecklistEntry as focusAdjacentChecklist,
    focusAdjacentPageSection,
  } from '@/lib/navigation/pageSectionFocus'

  interface Props {
    awaitCollaboration?: boolean
    sections: PageSectionEntry[]
    newSectionAfterKey: string | null
    commands?: SectionCommand[]
    initialIndex?: number
    onToggleArrange?: () => void
    pageCanWrite?: boolean
    pageReorderMode?: boolean
    onDiscardViewDraft?: (sectionId: string) => void
    onRemoveEmptyTextSection?: (sectionId: string) => void
    onRemoveCoveredSections?: ComponentProps<
      typeof PageSections
    >['removeCoveredSections']
    onCutChecklistSelection?: (removed: ChecklistItemState[]) => void
    onRegisterPageCutUndo?: (undo: () => void) => void
    onActivateTable?: (sectionId: string) => void
    onRemoveBlockEnd?: (sectionId: string) => void
    onAddSectionAfter?: (sectionId: string) => void
    onAddSectionBefore?: (sectionId: string) => void
    checklistItems?: ChecklistItemState[]
    checklistSupported?: boolean
    tableRowDrag?: ComponentProps<typeof PageSections>['tableRowDrag']
    tableRowDragSection?: ComponentProps<
      typeof PageSections
    >['tableRowDragSection']
    tableRowDrop?: ComponentProps<typeof PageSections>['tableRowDrop']
    collabDoc?: ComponentProps<typeof PageSections>['collabDoc']
    collaborationFor?: ComponentProps<typeof PageSections>['collaborationFor']
    onScheduleSectionSave?: (id: string, html: string) => void
    onScheduleHeadingSave?: (id: string, value: string) => void
    onPasteChecklistSection?: (
      sectionId: string,
      entries: ChecklistClipboardEntry[],
    ) => void
    onOpenViewSource?: (sectionId: string) => void
    onToggleChecklist?: (item: ChecklistItemState) => void
    /** Bumped by a test page model when it changes the block list itself. */
    flowRevision?: number
    /** The entries of one checklist block, when blocks differ. */
    checklistItemsFor?: (sectionId: string) => ChecklistItemState[]
    /** The columns and rows of a table block, when blocks differ. */
    tableConfigFor?: ComponentProps<typeof PageSections>['tableConfigFor']
    tableCellSnippet?: ComponentProps<typeof PageSections>['tableCellSnippet']
    tableHeaderSnippet?: ComponentProps<
      typeof PageSections
    >['tableHeaderSnippet']
    viewTableCellSnippet?: ComponentProps<
      typeof PageSections
    >['viewTableCellSnippet']
    viewTableHeaderSnippet?: ComponentProps<
      typeof PageSections
    >['viewTableHeaderSnippet']
    onPastePageBlocks?: ComponentProps<typeof PageSections>['pastePageBlocks']
    viewTableConfigs?: ComponentProps<typeof PageSections>['viewTableConfigs']
    viewTableStatuses?: ComponentProps<
      typeof PageSections
    >['viewTableStatuses']
    /** What each view shows; every view is loading unless given. */
    resolveView?: ComponentProps<typeof PageSections>['resolveView']
    /** The page editor's slash commands; none unless given. */
    editorCommands?: readonly SectionCommand[]
    onTextSectionCommand?: ComponentProps<
      typeof PageSections
    >['applyTextSectionCommand']
    onPasteImageFiles?: ComponentProps<typeof PageSections>['pasteImageFiles']
    imageUploads?: number
    /**
     * Render each canvas block as a real, empty canvas wired as the page
     * wires it (`PageCanvas.svelte`); without it a canvas is an empty frame.
     */
    realCanvas?: boolean
    /** Optional objects rendered inside real canvases (`realCanvas: true`). */
    canvasObjects?: CanvasObject[]
    onCanvasChange?: (changes: CanvasChange[]) => void
    /** Optional objects rendered inside map blocks. */
    mapObjects?: MapObject[]
    onMapChange?: (changes: MapChange[]) => void
    /** FR-LINK: what the app does for link blocks; nothing unless given. */
    linkPreviewPending?: ComponentProps<typeof PageSections>['linkPreviewPending']
    onRequestLinkBlockPreview?: ComponentProps<
      typeof PageSections
    >['requestLinkBlockPreview']
    onShowLinkBlockAsLink?: ComponentProps<
      typeof PageSections
    >['showLinkBlockAsLink']
    onSetLinkBlockLayout?: ComponentProps<
      typeof PageSections
    >['setLinkBlockLayout']
    onSetLinkBlockAlign?: ComponentProps<
      typeof PageSections
    >['setLinkBlockAlign']
    onLinkBlockAdded?: ComponentProps<typeof PageSections>['linkBlockAdded']
    /** FR-IMAGE-044, FR-IMAGE-046: store an image's layout; none unless given. */
    onSetImageLayout?: ComponentProps<typeof PageSections>['setImageLayout']
    networkOnline?: ComponentProps<typeof PageSections>['networkOnline']
    pollOptionsFor?: ComponentProps<typeof PageSections>['pollOptionsFor']
    commentsFor?: ComponentProps<typeof PageSections>['commentsFor']
    onAddComment?: ComponentProps<typeof PageSections>['onAddComment']
    onNewSectionKeydown?: ComponentProps<
      typeof PageSections
    >['handleNewSectionKeydown']
    blobUrl?: ComponentProps<typeof PageSections>['blobUrl']
    readQueuedImage?: ComponentProps<typeof PageSections>['readQueuedImage']
    queuedImageStatus?: ComponentProps<typeof PageSections>['queuedImageStatus']
    watchBlobQueue?: ComponentProps<typeof PageSections>['watchBlobQueue']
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
    resolveView = () => ({ status: 'loading' }),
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
    onSetImageLayout,
    networkOnline,
    pollOptionsFor,
    commentsFor,
    onAddComment,
    onNewSectionKeydown,
    blobUrl,
    readQueuedImage,
    queuedImageStatus,
    watchBlobQueue,
  }: Props = $props()

  // DR-0068 5d-2: a checklist's rows bind their labels in the page's
  // document, which holds one per item, as a page's does; text sections
  // stay unbound here.
  const checklistPage = checklistDocument()
  $effect.pre(() => {
    checklistPage.label(checklistItems)
  })
  function pageCollaborationFor(section: string) {
    return section.startsWith('checklist:')
      ? checklistPage.collaborationFor(section)
      : (undefined as never)
  }

  // The harness only seeds the initial values; the component owns the rest.
  // svelte-ignore state_referenced_locally
  let newSectionMenuIndex = $state(initialIndex)
  const newSectionDraft = createDraft('/')
  const sectionDrafts = createDraft<Record<string, string>>({})
  const headingDrafts = createDraft<Record<string, string>>({})

  type PageSectionsProps = ComponentProps<typeof PageSections>
  type HarnessProps = Omit<
    PageSectionsProps,
    | 'newSectionMenuIndex'
    | 'flowRevision'
    | 'viewTableConfigs'
    | 'viewTableStatuses'
    | 'resolveView'
    | 'dropzone'
    | 'tableColumnEditor'
    | 'viewSourceEditor'
  >

  const pageProps: HarnessProps = {
    // svelte-ignore state_referenced_locally
    pageSections: sections,
    viewTableErrors: {},
    // svelte-ignore state_referenced_locally
    viewTableHeaderSnippet: (viewTableHeaderSnippet ?? (() => {})) as never,
    // svelte-ignore state_referenced_locally
    viewTableCellSnippet: (viewTableCellSnippet ?? (() => {})) as never,
    discardViewDraft: (id) => onDiscardViewDraft?.(id),
    // svelte-ignore state_referenced_locally
    pageCanWrite,
    // svelte-ignore state_referenced_locally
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
    // svelte-ignore state_referenced_locally
    checklistSupported,
    checklistLabelName: 'Label',
    checklistDragKey: null,
    checklistDrop: null,
    checklistDragSection: null,
    checklistItemCanWrite: () => true,
    checklistPasteEntries: () => {},
    checklistIndent: () => {},
    checklistPasteSection: (sectionId, entries) =>
      onPasteChecklistSection?.(sectionId, entries),
    // svelte-ignore state_referenced_locally
    collaborationFor,
    remoteSelections: {},
    linkOptions: [],
    currentUserSummary: null as never,
    userDirectory: [],
    referenceValues: {},
    resolveReferenceValue: async () => '',
    resolveReferencePropertyValue: async () => '',
    openDocumentReference: async () => {},
    openUserProfile: () => {},
    loadReferenceTarget: async () => ({
      properties: [],
      sections: [],
    }),
    // svelte-ignore state_referenced_locally
    tableHeaderSnippet: (tableHeaderSnippet ?? (() => {})) as never,
    // svelte-ignore state_referenced_locally
    tableCellSnippet: (tableCellSnippet ?? (() => {})) as never,
    tableActionsSnippet: (() => {}) as never,
    tableToolsHeaderSnippet: (() => {}) as never,
    activateTableSection: (id) => onActivateTable?.(id),
    tableColumnDrag: null,
    tableColumnDrop: null,
    // svelte-ignore state_referenced_locally
    tableRowDrag: tableRowDrag,
    // svelte-ignore state_referenced_locally
    tableRowDragSection: tableRowDragSection,
    // svelte-ignore state_referenced_locally
    tableRowDrop: tableRowDrop,
    tableCellEdit: null,
    // svelte-ignore state_referenced_locally
    newSectionAfterKey,
    newSectionDraft,
    pageSectionDragKeys: [],
    beginPageSectionDrag: () => {},
    endPageSectionDrag: () => {},
    sectionDrafts,
    headingDrafts,
    // svelte-ignore state_referenced_locally
    collabDoc,
    // svelte-ignore state_referenced_locally
    editorSectionCommands: editorCommands,
    availableNewSectionCommands: () => commands,
    addChecklistItemAfter: () => {},
    addSectionAfter: async (id) => {
      onAddSectionAfter?.(id)
    },
    addSectionBefore: async (id) => {
      onAddSectionBefore?.(id)
    },
    applyTextSectionCommand: (sectionId, commandId, html, insert) =>
      onTextSectionCommand?.(sectionId, commandId, html, insert),
    // svelte-ignore state_referenced_locally
    pasteImageFiles: onPasteImageFiles,
    // svelte-ignore state_referenced_locally
    linkPreviewPending,
    // svelte-ignore state_referenced_locally
    requestLinkBlockPreview: onRequestLinkBlockPreview,
    // svelte-ignore state_referenced_locally
    showLinkBlockAsLink: onShowLinkBlockAsLink,
    // svelte-ignore state_referenced_locally
    setLinkBlockLayout: onSetLinkBlockLayout,
    // svelte-ignore state_referenced_locally
    setLinkBlockAlign: onSetLinkBlockAlign,
    // svelte-ignore state_referenced_locally
    linkBlockAdded: onLinkBlockAdded,
    // svelte-ignore state_referenced_locally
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
        typeof options === 'boolean' ? { blocksOnly: options } : options,
      ),
    handleChecklistDraftEnter: () => undefined,
    handleChecklistReorderKeydown: () => {},
    handleNewSectionKeydown: (event) => onNewSectionKeydown?.(event),
    navigateChecklistDraft: () => {},
    pageSectionLabel: (section) =>
      typeof section === 'string' ? section : section.id,
    removeChecklistItem: async () => {},
    cutChecklistSelection: (removed) => onCutChecklistSelection?.(removed),
    registerPageCutUndo: (undo) => onRegisterPageCutUndo?.(undo),
    saveHeadingSection: () => {},
    saveSection: () => {},
    scheduleHeadingSave: (id, value) => onScheduleHeadingSave?.(id, value),
    scheduleSectionSave: (id, html) => onScheduleSectionSave?.(id, html),
    setHeadingLevel: async () => {},
    toggleChecklist: async (item) => onToggleChecklist?.(item),
    // svelte-ignore state_referenced_locally
    togglePageReorderMode: onToggleArrange ?? (() => {}),
    openViewSourceEditor: (id) => onOpenViewSource?.(id),
    confirmRemoveSection: () => {},
    dragOverPageSectionBody: () => {},
    dropPageSectionBody: () => {},
    updateRichTextReferences: () => {},
  }
</script>

{#snippet dropzone(_index: number)}{/snippet}
{#snippet tableColumnEditor()}{/snippet}
{#snippet viewSourceEditor()}{/snippet}
{#snippet canvasBlock(section: PageSectionEntry)}
  <CanvasBlock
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
  />
{/snippet}
{#snippet viewCanvasBlock(
  section: PageSectionEntry,
  _canvas: PageSectionEntry,
)}
  <CanvasBlock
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

<PageSections
  {...pageProps}
  {awaitCollaboration}
  {pageReorderMode}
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
/>

<p data-testid="index">{newSectionMenuIndex}</p>
