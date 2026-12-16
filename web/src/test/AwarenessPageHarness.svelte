<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import type { WasmCrdtDocument } from '@/lib/api/wasm'
  import { Awareness } from '@/lib/collab/collabAwareness'
  import {
    type AwarenessBlockSelection,
    type AwarenessCanvasSelection,
    type AwarenessPointer,
    type AwarenessPresence,
    collectAwarenessPresence,
  } from '@/lib/collab/awareness'
  import CanvasBlock from '@/lib/components/canvas/CanvasBlock.svelte'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import MapBlock from '@/lib/components/map/MapBlock.svelte'
  import PageSections from '@/lib/components/page/PageSections.svelte'
  import PageTitle from '@/lib/components/page/PageTitle.svelte'
  import type { CanvasObject } from '@/lib/models/canvas/canvas'
  import type { MapObject } from '@/lib/models/map/map'
  import type { ChecklistItemState } from '@/lib/models/page/checklist'
  import type { CommentEntryState } from '@/lib/models/page/comments'
  import type { PollOptionState } from '@/lib/models/page/poll'
  import type { ReferenceDocumentOption } from '@/lib/models/page/referencePicker'
  import type {
    PageSectionEntry,
    TableSectionConfig,
    UserDirectoryEntry,
    ViewBlockConfig,
    ViewTarget,
  } from '@/lib/models/types'
  import { createDraft } from '@/lib/utils/draft.svelte'
  import { labelItems } from './checklistLabels'

  interface Props {
    title: string
    sections: PageSectionEntry[]
    doc: WasmCrdtDocument
    awareness: Awareness
    checklistItems: ChecklistItemState[]
    tableConfigs: Record<string, TableSectionConfig>
    canvasObjects: CanvasObject[]
    mapObjects: MapObject[]
    pollOptions: Record<string, PollOptionState[]>
    comments: Record<string, CommentEntryState[]>
    resolveView: (view: ViewBlockConfig) => ViewTarget
    blobUrl: ComponentProps<typeof PageSections>['blobUrl']
    userDirectory: UserDirectoryEntry[]
    currentUserSummary: UserDirectoryEntry
    linkOptions: ReferenceDocumentOption[]
    referenceValues: Record<string, string>
  }

  let {
    title,
    sections,
    doc,
    awareness,
    checklistItems,
    tableConfigs,
    canvasObjects,
    mapObjects,
    pollOptions,
    comments,
    resolveView,
    blobUrl,
    userDirectory,
    currentUserSummary,
    linkOptions,
    referenceValues,
  }: Props = $props()

  let pageRoot = $state<HTMLElement | null>(null)
  let newSectionMenuIndex = $state(0)
  const newSectionDraft = createDraft('')
  const sectionDrafts = createDraft<Record<string, string>>({})
  const headingDrafts = createDraft<Record<string, string>>({})

  let remoteUsers = $state<AwarenessPresence[]>([])
  let remoteSelections = $state<Record<string, AwarenessBlockSelection[]>>({})
  let focusedSections = $state<Record<string, AwarenessPresence[]>>({})
  let focusedCells = $state<Record<string, AwarenessPresence[]>>({})
  let canvasPointers = $state<Record<string, AwarenessPointer[]>>({})
  let canvasSelections = $state<Record<string, AwarenessCanvasSelection[]>>({})

  const localUser = { name: 'Alice', color: '#2563eb' }

  $effect.pre(() => {
    labelItems(doc, checklistItems)
  })

  $effect(() => {
    const sync = () => {
      const presence = collectAwarenessPresence(
        awareness.getStates(),
        awareness.clientID,
      )
      remoteUsers = presence.users
      remoteSelections = presence.selections
      focusedSections = presence.focused
      focusedCells = presence.cells
      canvasPointers = presence.pointers
      canvasSelections = presence.canvasSelections
    }
    sync()
    awareness.on('change', sync)
    return () => {
      awareness.off('change', sync)
    }
  })

  $effect(() => {
    const root = pageRoot
    const focusMap = focusedSections
    void sections
    if (!root) return
    for (const element of root.querySelectorAll<HTMLElement>(
      '[data-focus-key]',
    )) {
      const key = element.dataset.focusKey ?? ''
      const users = focusMap[key] ?? []
      const first = users[0]
      if (!first) {
        element.classList.remove('section-remote-focus')
        element.removeAttribute('data-section-focus-label')
        element.style.removeProperty('--section-focus-color')
        continue
      }
      element.classList.add('section-remote-focus')
      element.dataset.sectionFocusLabel = users
        .map((entry) => entry.name)
        .join(', ')
      element.style.setProperty('--section-focus-color', first.color)
    }
  })

  function collaborationFor(section: string) {
    return {
      doc,
      section,
      awareness,
      user: localUser,
    }
  }

  function formatCellValue(value: unknown): string {
    if (value === null || value === undefined) return ''
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value)
    }
    if (typeof value === 'object' && 'value' in value) {
      return formatCellValue((value as { value?: unknown }).value)
    }
    return ''
  }

  const noop = () => {}
  const noopFalse = () => false
  const noopUndef = () => undefined
  const noopAsync = async () => {}

  type TableHeaderArg = Parameters<
    ComponentProps<typeof PageSections>['tableHeaderSnippet']
  >[0]
  type TableCellArg = Parameters<
    ComponentProps<typeof PageSections>['tableCellSnippet']
  >[0]
</script>

{#snippet dropzone(_index: number)}{/snippet}
{#snippet tableColumnEditor()}{/snippet}
{#snippet viewSourceEditor()}{/snippet}
{#snippet tableActionsSnippet()}{/snippet}
{#snippet tableToolsHeaderSnippet()}{/snippet}

{#snippet tableHeaderSnippet({ config, context }: TableHeaderArg)}
  {@const column = config.columns.find((item) => item.id === context.column.id)}
  <span class="table-column-name">{column?.name ?? context.column.id}</span>
{/snippet}

{#snippet tableCellSnippet({ sectionId, config, context }: TableCellArg)}
  {@const column = config.columns.find((item) => item.id === context.column.id)}
  {@const row = context.row.original}
  {@const cellKey = `table:${sectionId}:${row.id}:${context.column.id}`}
  {@const text = column ? formatCellValue(row.cells[column.id]) : ''}
  {@const cellFocusUsers = focusedCells[cellKey] ?? []}
  {@const cellSelections = remoteSelections[cellKey] ?? []}
  <div
    class="table-cell"
    class:cell-remote-focus={cellFocusUsers.length > 0}
    data-cell-focus-label={cellFocusUsers.length > 0
      ? cellFocusUsers.map((entry) => entry.name).join(', ')
      : undefined}
    data-table-cell={cellKey}
    data-selection-key={cellKey}
    data-selection-private="true"
    style:--cell-focus-color={cellFocusUsers[0]?.color}
  >
    {#if cellSelections.length > 0}
      <RemoteTextSelection
        {text}
        selections={cellSelections}
        fallback="chip"
        mode="both"
      />
    {/if}
    <span>{text || '—'}</span>
  </div>
{/snippet}

{#snippet canvasBlock(section: PageSectionEntry)}
  <CanvasBlock
    sectionId={section.id}
    objects={canvasObjects}
    height={240}
    canWrite={true}
    pointers={canvasPointers[section.id] ?? []}
    selections={canvasSelections[section.id] ?? []}
    people={remoteUsers}
    oncreate={async () => null}
    onchange={noop}
    onremove={noop}
    onduplicate={async () => []}
    onlayer={noop}
    onheight={noop}
    onlink={noop}
    onunlink={noop}
    onexit={noopUndef}
    onblockend={noopFalse}
  />
{/snippet}

{#snippet mapBlock(section: PageSectionEntry)}
  <MapBlock
    sectionId={section.id}
    objects={mapObjects}
    height={section.height ?? 280}
    canWrite={true}
    networkOnline={true}
    onchange={noop}
    onexit={noopUndef}
    onblockend={noopFalse}
  />
{/snippet}

<article
  bind:this={pageRoot}
  class="page"
  data-testid="awareness-page-root"
  style="width: 760px; margin: 0 auto;"
>
  <PageTitle
    value={title}
    editable={true}
    onchange={noop}
    oncommit={noop}
    onfocus={noop}
    oniconclick={noop}
  />

  <PageSections
    pageSections={sections}
    flowRevision={0}
    viewTableConfigs={{}}
    viewTableStatuses={{}}
    viewTableErrors={{}}
    viewTableHeaderSnippet={tableHeaderSnippet as never}
    viewTableCellSnippet={tableCellSnippet as never}
    discardViewDraft={noop}
    pageCanWrite={true}
    pageReorderMode={false}
    arrangeActiveSection={null}
    arrangeActiveEntry={null}
    arrangeSelection={[]}
    checklistItemsFor={() => checklistItems}
    tableConfigFor={(sectionId) =>
      tableConfigs[sectionId] ?? { columns: [], rows: [] }}
    checklistDraft={null}
    checklistDraftIndent={noop}
    checklistSupported={true}
    checklistLabelName="Label"
    checklistDragKey={null}
    checklistDrop={null}
    checklistDragSection={null}
    checklistItemCanWrite={() => true}
    checklistPasteEntries={noop}
    checklistIndent={noop}
    checklistPasteSection={noop}
    {collaborationFor}
    {remoteSelections}
    {linkOptions}
    {currentUserSummary}
    {userDirectory}
    {referenceValues}
    resolveReferenceValue={async () => ''}
    resolveReferencePropertyValue={async () => ''}
    openDocumentReference={noopAsync}
    openUserProfile={noop}
    loadReferenceTarget={async () => ({ properties: [], sections: [] })}
    {tableHeaderSnippet}
    {tableCellSnippet}
    {tableActionsSnippet}
    {tableToolsHeaderSnippet}
    activateTableSection={noop}
    tableColumnDrag={null}
    tableColumnDrop={null}
    tableRowDrag={null}
    tableRowDragSection={null}
    tableRowDrop={null}
    tableCellEdit={null}
    newSectionAfterKey={null}
    {newSectionDraft}
    bind:newSectionMenuIndex
    pageSectionDragKeys={[]}
    beginPageSectionDrag={noop}
    endPageSectionDrag={noop}
    {sectionDrafts}
    {headingDrafts}
    collabDoc={doc}
    editorSectionCommands={[]}
    availableNewSectionCommands={() => []}
    {dropzone}
    {tableColumnEditor}
    {viewSourceEditor}
    addChecklistItemAfter={() => undefined}
    addSectionAfter={noopAsync}
    addSectionBefore={noopAsync}
    applyTextSectionCommand={noopUndef}
    beginChecklistDrag={noop}
    beginTableColumnDrag={noop}
    beginTableRowDrag={noop}
    chooseNewSectionCommand={noop}
    commitChecklistDraft={noopAsync}
    setChecklistDraftLabel={noop}
    commitNewSection={noopAsync}
    removeEmptyTextSection={noop}
    removeCoveredSections={noopFalse}
    dragOverChecklistSlot={noop}
    dragOverTableColumn={noop}
    dragOverTableRow={noop}
    dropChecklistSlot={noop}
    dropTableColumn={noop}
    dropTableRow={noop}
    endChecklistDrag={noop}
    endTableColumnDrag={noop}
    endTableRowDrag={noop}
    focusAdjacentChecklistEntry={noop}
    focusAdjacentPageSection={noopFalse}
    handleChecklistDraftEnter={() => undefined}
    handleChecklistReorderKeydown={noop}
    handleNewSectionKeydown={noop}
    navigateChecklistDraft={noop}
    pageSectionLabel={(section) =>
      typeof section === 'string' ? section : section.id}
    removeChecklistItem={noopAsync}
    cutChecklistSelection={noop}
    registerPageCutUndo={noop}
    onRemoveBlockEnd={noop}
    saveHeadingSection={noop}
    saveSection={noop}
    scheduleHeadingSave={noop}
    scheduleSectionSave={noop}
    setHeadingLevel={noopAsync}
    toggleChecklist={noopAsync}
    togglePageReorderMode={noop}
    openViewSourceEditor={noop}
    confirmRemoveSection={noop}
    dragOverPageSectionBody={noop}
    dropPageSectionBody={noop}
    updateRichTextReferences={noop}
    networkOnline={false}
    pollOptionsFor={(sectionId) => pollOptions[sectionId] ?? []}
    commentsFor={(sectionId) => comments[sectionId] ?? []}
    {blobUrl}
    {resolveView}
    {canvasBlock}
    {mapBlock}
  />
</article>
