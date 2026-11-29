<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte'
  import type * as Y from 'yjs'
  import { preserveTextSelection } from '@/lib/collab/textSelection'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
  import type {
    FlowSectionInput,
    SerializedFlowSection,
  } from '@/lib/editor/virtualSections'
  import type { Draft } from '@/lib/forms/draft.svelte'
  import type { ChecklistItemState } from '@/lib/models/checklist'
  import type { ColumnId, SectionId, TableRowKey } from '@/lib/models/ids'
  import { trySectionId } from '@/lib/models/ids'
  import { type PageFlowRun, pageFlowRuns } from '@/lib/models/pageFlow'
  import type { PageReference } from '@/lib/models/references'
  import type { SectionCommand, SectionCommandId } from '@/lib/models/sectionCommands'
  import type {
    PageSectionEntry,
    Snapshot,
    TableSectionConfig,
  } from '@/lib/models/types'
  import Icon from '@/lib/components/common/Icon.svelte'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import LinkedTableView from '@/lib/components/table/LinkedTableView.svelte'
  import LocalTableView from '@/lib/components/table/LocalTableView.svelte'
  import TableBlock from '@/lib/components/table/TableBlock.svelte'
  import ChecklistBlock from './ChecklistBlock.svelte'

  type PageSectionKey = string
  type HeadingLevel = 1 | 2 | 3
  const HEADING_LEVELS: HeadingLevel[] = [1, 2, 3]

  type ChecklistProps = ComponentProps<typeof ChecklistBlock>
  type TableProps = ComponentProps<typeof TableBlock>

  interface Props {
    pageSections: NonNullable<Snapshot['page_sections']>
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
    checklistItems: ChecklistProps['items']
    checklistDraft: ChecklistProps['draft']
    checklistSupported: ChecklistProps['supported']
    checklistLabelName: string
    checklistDragKey: string | null
    checklistDrop: { index: number } | null
    checklistDragSection: string | null
    checklistItemCanWrite: ChecklistProps['itemCanWrite']
    checklistPasteEntries: ChecklistProps['onPasteEntries']
    checklistPasteSection: (
      sectionId: PageSectionKey,
      entries: ChecklistClipboardEntry[],
    ) => void
    checklistSourceCanWrite: () => boolean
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
    rail: Snippet<[string]>
    dropzone: Snippet<[number]>
    tableColumnEditor: Snippet<[]>
    tableCellSetup: Snippet<[]>
    viewSourceEditor: Snippet<[]>
    checklistEntryEditor: ChecklistProps['editor']
    checklistEntryEditorPanel: Snippet<[]>
    addChecklistItemAfter: (
      item: ChecklistItemState,
      sectionId: string,
    ) => void
    addSectionAfter: (afterKey: string, value?: string) => Promise<void>
    applyTextSectionCommand: (
      sectionId: string,
      commandId: SectionCommandId,
      html: string,
    ) => (() => void) | undefined
    beginChecklistDrag: (
      event: DragEvent,
      key: string,
      sectionId: string,
    ) => void
    beginTableColumnDrag: (event: DragEvent, columnId: ColumnId) => void
    beginTableRowDrag: (event: DragEvent, rowRef: TableRowKey) => void
    chooseNewSectionCommand: (commandId: SectionCommandId) => void
    commitChecklistDraft: (html: string) => Promise<void>
    commitNewSection: () => Promise<void>
    removeEmptyTextSection: (id: string) => void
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
    focusAdjacentPageSection: (id: string, direction: -1 | 1) => boolean
    handleChecklistDraftEnter: (sectionId: string, html: string) => void
    navigateChecklistDraft: (direction: -1 | 1, sectionId: string) => void
    handleChecklistReorderKeydown: (event: KeyboardEvent, key: string) => void
    handleNewSectionKeydown: (event: KeyboardEvent) => void
    openEditChecklistEntryEditor: (item: ChecklistItemState) => void
    pageSectionLabel: (section: PageSectionEntry | PageSectionKey) => string
    removeChecklistItem: (item: ChecklistItemState) => Promise<void>
    saveChecklistLabel: (
      item: ChecklistItemState,
      value: string,
    ) => Promise<void>
    saveHeadingSection: (id: string, value: string) => void
    saveSection: (id: string, html: string) => void
    scheduleHeadingSave: (id: string, value: string) => void
    scheduleSectionSave: (id: string, html: string) => void
    setHeadingLevel: (
      section: PageSectionEntry,
      level: HeadingLevel,
    ) => Promise<void>
    toggleChecklist: (item: ChecklistItemState) => Promise<void>
    togglePageReorderMode: () => void
    openViewSourceEditor: (id: SectionId) => void
    confirmRemoveSection: (key: string) => void
    dragOverPageSectionBody: (event: DragEvent, index: number) => void
    dropPageSectionBody: (event: DragEvent, index: number) => void
    updateRichTextReferences: (
      key: string,
      references: PageReference[],
    ) => void
  }

  let {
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
    arrangeActiveEntry,
    arrangeSelection,
    checklistItems,
    checklistDraft,
    checklistSupported,
    checklistLabelName,
    checklistDragKey,
    checklistDrop,
    checklistDragSection,
    checklistItemCanWrite,
    checklistPasteEntries,
    checklistPasteSection,
    checklistSourceCanWrite,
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
    rail,
    dropzone,
    tableColumnEditor,
    tableCellSetup,
    viewSourceEditor,
    checklistEntryEditor,
    checklistEntryEditorPanel,
    addChecklistItemAfter,
    addSectionAfter,
    applyTextSectionCommand,
    beginChecklistDrag,
    beginTableColumnDrag,
    beginTableRowDrag,
    chooseNewSectionCommand,
    commitChecklistDraft,
    commitNewSection,
    removeEmptyTextSection,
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
    handleChecklistReorderKeydown,
    handleNewSectionKeydown,
    openEditChecklistEntryEditor,
    pageSectionLabel,
    removeChecklistItem,
    saveChecklistLabel,
    saveHeadingSection,
    saveSection,
    scheduleHeadingSave,
    scheduleSectionSave,
    setHeadingLevel,
    toggleChecklist,
    togglePageReorderMode,
    openViewSourceEditor,
    confirmRemoveSection,
    dragOverPageSectionBody,
    dropPageSectionBody,
    updateRichTextReferences,
  }: Props = $props()

  let selectionBridgeElement = $state<HTMLDivElement | null>(null)
  let selectionBridgeActive = $state(false)
  const flowSelectionHandles = new Map<string, RichTextSelectionHandle>()

  function registerFlowSelectionHandle(
    key: string,
    handle: RichTextSelectionHandle | null,
  ): void {
    if (handle) flowSelectionHandles.set(key, handle)
    else flowSelectionHandles.delete(key)
  }

  function eventElement(event: Event): Element | null {
    const target = event.target
    if (target instanceof Element) return target
    return target instanceof Node ? target.parentElement : null
  }

  /**
   * A page-level selection can cross a section boundary in either direction,
   * including from a checklist label into neighboring text. While the pointer
   * is down, one editable ancestor lets the browser own that selection; the
   * nested editors keep their own content and sync their ProseMirror state from
   * the DOM selection.
   */
  function activatePageSelectionBridge(
    event: PointerEvent | MouseEvent,
  ): void {
    if (event.button > 0 || !pageCanWrite) return
    const target = eventElement(event)
    if (!target?.closest('.rich-text-content')) return
    selectionBridgeElement?.setAttribute('contenteditable', 'true')
    selectionBridgeElement?.setAttribute('data-selection-bridge', 'true')
    selectionBridgeActive = true
  }

  function finishPageSelectionClipboard(): void {
    // Let the browser finish its default copy/cut with the selection intact,
    // then drop the editable ancestor before the next interaction.
    setTimeout(() => deactivatePageSelectionBridge(true), 0)
  }

  function deactivatePageSelectionBridge(force: boolean | Event = false): void {
    if (!selectionBridgeActive) return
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
    const handle = [...flowSelectionHandles.values()].find(
      (entry) => entry.dom === editor,
    )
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

  const flowRuns = $derived(pageFlowRuns(pageSections))
  const flowRunByStart = $derived(
    new Map(
      flowRuns
        .filter(
          (run): run is Extract<PageFlowRun, { kind: 'flow' }> =>
            run.kind === 'flow',
        )
        .map((run) => [run.sections[0]?.id ?? '', run]),
    ),
  )
  const flowSectionIds = $derived(
    new Set(
      flowRuns.flatMap((run) =>
        run.kind === 'flow'
          ? run.sections.map((section) => section.id)
          : [],
      ),
    ),
  )

  function flowRunStartingAt(id: SectionId) {
    return flowRunByStart.get(id) ?? null
  }

  function flowRunOwns(id: SectionId): boolean {
    return flowSectionIds.has(id)
  }

  function flowInputs(
    run: Extract<PageFlowRun, { kind: 'flow' }>,
  ): FlowSectionInput[] {
    return run.sections.map((section) =>
      section.type === 'heading'
        ? {
            id: section.id,
            type: 'heading',
            value:
              headingDrafts.value[section.id] ?? section.value ?? '',
            level:
              headingLevelDrafts[section.id] ?? section.level ?? 2,
          }
        : {
            id: section.id,
            type: 'text',
            value:
              sectionDrafts.value[section.id] ?? section.value ?? '',
          },
    )
  }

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
        else scheduleHeadingSave(section.id, section.value)
        continue
      }
      if (sectionDrafts.value[section.id] === section.value) continue
      if (collabDoc) setFlowDraft(section)
      else scheduleSectionSave(section.id, section.value)
    }
  }

  function handleFlowBlur(sections: SerializedFlowSection[]): void {
    for (const section of sections) {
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
  ): (() => void) | undefined {
    if (!sectionId) return
    return applyTextSectionCommand(sectionId, commandId, html)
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
    if (!focusAdjacentPageSection(sectionId, -1)) return false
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

{#if pageCanWrite && pageSections.length > 0}
  {#if pageReorderMode}
    <div
      class="page-reorder-bar"
      role="region"
      aria-label="Section arrangement"
    >
      <span class="page-reorder-hint">
        <span class="page-reorder-mark">
          <Icon name="grip" />
        </span>
        <span>Drag a grip to reorder.</span>
        <span class="muted page-reorder-keys">
          ↑/↓ selects a section, Alt+↑/↓ moves it.
        </span>
      </span>
      <div class="page-reorder-actions">
        {#if arrangeActiveEntry?.type === 'view'}
          <button
            type="button"
            class="page-reorder-action"
            title="Change linked source"
            aria-label="Change linked source"
            onclick={() => {
              if (!arrangeActiveSection) return
              const id = trySectionId(arrangeActiveSection)
              if (id) openViewSourceEditor(id)
            }}
          >
            <Icon name="clip" />
          </button>
        {/if}
        <button
          type="button"
          class="secondary small page-reorder-done"
          onclick={togglePageReorderMode}
        >
          Done
        </button>
      </div>
    </div>
  {:else}
    <div class="page-arrange-row">
      <button
        type="button"
        class="page-reorder-toggle"
        onclick={togglePageReorderMode}
      >
        <Icon name="grip" />
        <span>Rearrange sections</span>
      </button>
    </div>
  {/if}
{/if}

<svelte:window
  onpointerup={deactivatePageSelectionBridge}
  onpointercancel={deactivatePageSelectionBridge}
  oncopycapture={finishPageSelectionClipboard}
  oncutcapture={finishPageSelectionClipboard}
/>

<div
  class="page-selection-bridge"
  bind:this={selectionBridgeElement}
  contenteditable={selectionBridgeActive ? 'true' : undefined}
  data-selection-bridge={selectionBridgeActive ? 'true' : undefined}
  onpointerdowncapture={activatePageSelectionBridge}
  onmousedowncapture={activatePageSelectionBridge}
>
{#each pageSections as section, index (section.id)}
  {@const flowRun = !pageReorderMode ? flowRunStartingAt(section.id) : null}
  {#if !pageReorderMode && flowRunOwns(section.id) && !flowRun}
    <!-- Rendered by the flow editor owned by the run's first section. -->
  {:else}
    {@render dropzone(index)}
    {#if flowRun}
      <section
        class="block flow-run page-block"
        data-flow-run={flowRun.key}
        role="group"
        aria-label="Text flow"
      >
        <div class="page-block-content">
          {#await import('@/lib/components/editor/RichTextEditor.svelte')}
            <div class="rich-text-loading skeleton" aria-hidden="true"></div>
          {:then { default: RichTextEditor }}
            <RichTextEditor
              value=""
              flowSections={flowInputs(flowRun)}
              {flowRevision}
              collaboration={collaborationFor(flowRun.key)}
              readOnly={!pageCanWrite}
              placeholder="Type / for commands, or start writing…"
              ariaLabel="Text flow"
              referenceOptions={linkOptions}
              users={userDirectory}
              currentUser={currentUserSummary}
              referenceValueResolver={resolveReferenceValue}
              referencePropertyValueResolver={resolveReferencePropertyValue}
              onOpenReference={openDocumentReference}
              onOpenUser={openUserProfile}
              loadReferenceTarget={loadReferenceTarget}
              referenceValues={referenceValues}
              onFlowSectionsChange={handleFlowChange}
              onFlowBlur={handleFlowBlur}
              onDiscardEmptySection={(id) => saveSection(id, '')}
              onBackspaceEmptySection={handleBackspaceEmptySection}
              onreferenceschange={handleFlowReferences}
              onEnterAtEnd={handleFlowEnter}
              sectionCommands={editorSectionCommands}
              onSectionCommand={handleFlowCommand}
              onNavigateSection={handleFlowNavigate}
              onpastechecklist={(entries, sectionId) =>
                checklistPasteSection(sectionId ?? section.id, entries)}
              onselectionhandle={(handle) =>
                registerFlowSelectionHandle(flowRun.key, handle)}
              onchange={() => {}}
            />
          {/await}
        </div>
      </section>
    {:else if section.type === 'checklist' ||
      (section.type === 'view' &&
        !section.draft &&
        section.view?.section !== 'table')}
    <section
      class="block checklist-block page-block"
      class:view-block={section.type === 'view'}
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageReorderMode && pageCanWrite ? 'hold' : undefined}
      ondragstart={pageReorderMode
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageReorderMode ? endPageSectionDrag : undefined}
      role="group"
      aria-label={pageSectionLabel(section)}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      {@render rail(section.id)}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={pageReorderMode}
      >
        <ChecklistBlock
          items={checklistItems}
          draft={checklistDraft?.sectionId === section.id
            ? checklistDraft
            : null}
          supported={checklistSupported}
          labelName={checklistLabelName}
          editor={checklistEntryEditor}
          dragKey={checklistDragKey}
          drop={checklistDrop}
          dropActive={checklistDragSection === section.id}
          canWriteSource={() =>
            pageCanWrite && checklistSourceCanWrite()}
          itemCanWrite={checklistItemCanWrite}
          onPasteEntries={checklistPasteEntries}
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
          onToggle={(item) => void toggleChecklist(item)}
          onSaveLabel={(item, html) =>
            void saveChecklistLabel(item, html)}
          onEdit={openEditChecklistEntryEditor}
          onRemove={(item) => void removeChecklistItem(item)}
          onEnterItem={(item) =>
            addChecklistItemAfter(item, section.id)}
          onDraftEnter={(html) =>
            handleChecklistDraftEnter(section.id, html)}
          onDraftLabel={(html) => {
            if (checklistDraft) checklistDraft.label = html
          }}
          onDraftBlur={(html) => void commitChecklistDraft(html)}
          onDraftNavigate={(direction) =>
            navigateChecklistDraft(direction, section.id)}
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
          onSlotDragOver={(event, index) =>
            dragOverChecklistSlot(event, section.id, index)}
          onSlotDrop={(event, index) =>
            dropChecklistSlot(event, section.id, index)}
          onReorderKeydown={(event, key) =>
            handleChecklistReorderKeydown(event, key)}
          editorPanel={checklistEntryEditorPanel}
        />
    </div>
    {@render pageSectionArrangeChrome(section.id)}
    </section>
  {:else if section.type === 'view'}
    {@const link = section.view}
    <section
      class="block table-block page-block view-block"
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-view-link={section.id}
      data-touch-drag={pageReorderMode && pageCanWrite ? 'hold' : undefined}
      ondragstart={pageReorderMode
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageReorderMode ? endPageSectionDrag : undefined}
      role="group"
      aria-label={pageSectionLabel(section)}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      {@render rail(section.id)}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={pageReorderMode}
      >
        {#if link?.section === 'table'}
          <LinkedTableView
            config={viewTableConfigs[link.$ref] ?? null}
            status={viewTableStatuses[link.$ref] ?? 'idle'}
            error={viewTableErrors[link.$ref] ?? ''}
            headerSnippet={viewTableHeaderSnippet}
            cellSnippet={viewTableCellSnippet}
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
    {@render pageSectionArrangeChrome(section.id)}
    </section>
  {:else if section.type === 'table'}
    <section
      class="block table-block page-block"
      class:dragging={pageSectionDragKeys.includes(section.id)}
      class:arrange-active={pageReorderMode &&
        arrangeActiveSection === section.id}
      data-page-section={section.id}
      data-touch-drag={pageReorderMode && pageCanWrite ? 'hold' : undefined}
      ondragstart={pageReorderMode
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageReorderMode ? endPageSectionDrag : undefined}
      role="group"
      aria-label={pageSectionLabel(section)}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      {@render rail(section.id)}
      <div
        class="page-block-content"
        data-focus-key={section.id}
        inert={pageReorderMode}
        onpointerdowncapture={() => activateTableSection(section.id)}
        onfocusincapture={() => activateTableSection(section.id)}
      >
        <LocalTableView
          sectionId={section.id}
          config={section.table ?? { columns: [], rows: [], cells: {} }}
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
          headerSnippet={tableHeaderSnippet}
          cellSnippet={tableCellSnippet}
          actionsSnippet={tableActionsSnippet}
          toolsHeaderSnippet={tableToolsHeaderSnippet}
        />
      </div>
    {@render pageSectionArrangeChrome(section.id)}
    </section>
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
      data-touch-drag={pageReorderMode && pageCanWrite ? 'hold' : undefined}
      ondragstart={pageReorderMode
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageReorderMode ? endPageSectionDrag : undefined}
      role="group"
      aria-label={pageSectionLabel(section)}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      {@render rail(section.id)}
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
      data-touch-drag={pageReorderMode && pageCanWrite ? 'hold' : undefined}
      ondragstart={pageReorderMode
        ? (event) => startSectionDrag(event, section.id)
        : undefined}
      ondragend={pageReorderMode ? endPageSectionDrag : undefined}
      role="group"
      aria-label={pageSectionLabel(section)}
      ondragover={(event) => dragOverPageSectionBody(event, index)}
      ondrop={(event) => dropPageSectionBody(event, index)}
    >
      {@render rail(section.id)}
      <div class="page-block-content" inert={pageReorderMode}>
      <div
        class="section-editor"
        data-focus-key={section.id}
        data-page-section={section.id}
      >
        {#await import('@/lib/components/editor/RichTextEditor.svelte')}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {:then { default: RichTextEditor }}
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
        {/await}
      </div>
      </div>
    {@render pageSectionArrangeChrome(section.id)}
    </section>
  {/if}
  {#if newSectionAfterKey === section.id && !pageReorderMode}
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
          {#each availableNewSectionCommands() as command, index (command.command)}
            <button
              type="button"
              class:active={index === newSectionMenuIndex}
              onmouseenter={() => (newSectionMenuIndex = index)}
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
  {/if}
{/each}
</div>
{@render tableColumnEditor()}
{@render tableCellSetup()}
{@render viewSourceEditor()}
{@render dropzone(pageSections.length)}
