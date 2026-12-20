import { closeHistory } from '@tiptap/pm/history'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state'
import type { PmEditor as Editor } from './pmEditor'
import { yrsEditorSyncPluginKey } from './yrsEditorBinding'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import { type DocumentId, isDocumentId } from '@/lib/models/ids'
import {
  clampTableCellPosition,
  filterReferencePickerRows,
  filterReferenceTable,
  findReferenceTableCell,
  type ReferenceDocumentOption,
  type ReferencePickerRow,
  type ReferenceTableCellPosition,
  type ReferenceTableOption,
  type ReferenceTargetDetails,
  referencePickerRows,
  referencePickerRowTypes,
  referencePickerTables,
  stepTableCellNavigation,
} from '@/lib/models/page/referencePicker'
import {
  buildReferenceSearchGroups,
  type BuildReferenceSearchResult,
  type ReferenceSearchCategory,
  type ReferenceSearchItem,
  type ReferenceSearchProvider,
  type RemoteReferenceDocumentHit,
} from '@/lib/models/page/referenceSearch'
import {
  filterSectionCommands,
  type SectionCommand,
  type SectionCommandId,
} from '@/lib/models/page/sectionCommands'
import {
  groupMentionId,
  type MentionGroup,
  type MentionOption,
  type MentionUser,
  mentionOptions,
} from '@/lib/models/workspace/users'
import {
  type FlowSyncController,
  flowSectionTextEnd,
  inlineTextSelection,
  ownsDOMPosition,
} from './flowSync'
import { withoutForbidden } from './formatConstraints'
import { canBeHeadingAt } from './pmCommands'
import {
  HEADING_NODE,
  MENTION_NODE,
  MENTION_USER_ATTR,
  REF_DOC_ATTR,
  REF_NODE,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
} from './storedNames'
import {
  type FlowSectionInput,
  sectionIdAt,
  sectionRange,
} from './virtualSections'

const REFERENCE_TRIGGER = '$'
const REFERENCE_SEARCH_DEBOUNCE_MS = 120

interface PickerAnchor {
  left: number
  right: number
  top: number
  bottom: number
}

export interface PickerState {
  referenceOpen: boolean
  referenceStage: 'document' | 'section' | 'table'
  referenceQuery: string
  referenceCategory: ReferenceSearchCategory
  referenceSearching: boolean
  referenceSearchError: string
  referenceRemoteHits: RemoteReferenceDocumentHit[]
  referenceCachedDetails: ReadonlyMap<string, ReferenceTargetDetails>
  referenceSectionQuery: string
  referenceSectionType: string | null
  referenceAnchor: PickerAnchor | null
  referenceIndex: number
  referenceDoc: ReferenceDocumentOption | null
  referenceSectionIndex: number
  referenceTableId: string | null
  referenceTableCell: ReferenceTableCellPosition
  referenceTableQuery: string
  referenceFallbackSection: string | null
  referenceFallbackProperty: string | null
  referenceLoading: boolean
  referenceEditing: boolean
  referenceLoadError: string
  referenceDetails: ReferenceTargetDetails | null
  mentionOpen: boolean
  mentionQuery: string
  mentionIndex: number
  mentionPosition: { x: number; y: number }
  mentionAnchor: PickerAnchor | null
  slashOpen: boolean
  slashQuery: string
  slashIndex: number
  slashPosition: { x: number; y: number }
  slashAnchor: PickerAnchor | null
}

export function createInitialPickerState(): PickerState {
  return {
    referenceOpen: false,
    referenceStage: 'document',
    referenceQuery: '',
    referenceCategory: 'all',
    referenceSearching: false,
    referenceSearchError: '',
    referenceRemoteHits: [],
    referenceCachedDetails: new Map(),
    referenceSectionQuery: '',
    referenceSectionType: null,
    referenceAnchor: null,
    referenceIndex: 0,
    referenceDoc: null,
    referenceSectionIndex: 0,
    referenceTableId: null,
    referenceTableCell: { row: 0, col: 0 },
    referenceTableQuery: '',
    referenceFallbackSection: null,
    referenceFallbackProperty: null,
    referenceLoading: false,
    referenceEditing: false,
    referenceLoadError: '',
    referenceDetails: null,
    mentionOpen: false,
    mentionQuery: '',
    mentionIndex: 0,
    mentionPosition: { x: 0, y: 0 },
    mentionAnchor: null,
    slashOpen: false,
    slashQuery: '',
    slashIndex: 0,
    slashPosition: { x: 0, y: 0 },
    slashAnchor: null,
  }
}

interface CommandUndoEntry {
  sectionId: string | null
  from: number
  text: string
  cancel: () => void
}

function computePickerPosition(
  picker: HTMLElement,
  anchor: PickerAnchor,
  currentPlacement: 'above' | 'below' | null,
  fallbackSize: { width: number; height: number },
): { x: number; y: number; placement: 'above' | 'below' } {
  const margin = 10
  const gap = 8
  picker.style.maxHeight = ''
  const rect = picker.getBoundingClientRect()
  const width = rect.width || picker.offsetWidth || fallbackSize.width
  const naturalHeight = rect.height || picker.offsetHeight || fallbackSize.height
  let x = anchor.left
  if (x + width > window.innerWidth - margin) x = anchor.right - width
  x = Math.max(margin, Math.min(x, window.innerWidth - width - margin))
  const roomBelow = Math.max(0, window.innerHeight - margin - (anchor.bottom + gap))
  const roomAbove = Math.max(0, anchor.top - gap - margin)
  let placement = currentPlacement
  if (placement === null) {
    const belowFits = naturalHeight <= roomBelow
    const aboveFits = naturalHeight <= roomAbove
    placement =
      belowFits || (!aboveFits && roomBelow >= roomAbove) ? 'below' : 'above'
  }
  const available = placement === 'above' ? roomAbove : roomBelow
  const maxHeight = Math.max(
    120,
    Math.min(Math.floor(available || window.innerHeight - margin * 2), window.innerHeight - margin * 2),
  )
  picker.style.maxHeight = `${maxHeight}px`
  const height = Math.min(naturalHeight, maxHeight)
  let y = placement === 'above' ? anchor.top - height - gap : anchor.bottom + gap
  y = Math.max(margin, Math.min(y, window.innerHeight - height - margin))
  return { x, y, placement }
}

function applyFormatSlashCommand(
  current: Editor,
  command: SectionCommand,
  range: { from: number; to: number },
): void {
  const chain = current.chain().focus().deleteRange(range)
  switch (command.command) {
    case 'h1':
      chain.setHeading({ level: 1 }).run()
      break
    case 'h2':
      chain.setHeading({ level: 2 }).run()
      break
    case 'h3':
      chain.setHeading({ level: 3 }).run()
      break
    case 'bullet-list':
      chain.toggleBulletList().run()
      break
    case 'numbered-list':
      chain.toggleOrderedList().run()
      break
    case 'quote':
      chain.toggleBlockquote().run()
      break
    case 'code-block':
      chain.toggleCodeBlock().run()
      break
    default:
      chain.run()
      break
  }
}

export interface PickerTriggersHost {
  state: PickerState
  getEditor: () => Editor | null
  isFlowMode: () => boolean
  isInlineOnly: () => boolean
  isLocked: () => boolean
  getReferenceOptions: () => ReferenceDocumentOption[]
  getUsers: () => MentionUser[]
  getGroups?: () => readonly MentionGroup[]
  getCurrentUser: () => MentionUser | null
  getSectionCommands: () => readonly SectionCommand[]
  getReferencePickerElement?: () => HTMLDivElement | null
  getMentionPickerElement: () => HTMLDivElement | null
  getSlashPickerElement: () => HTMLDivElement | null
  getOnDocumentReferencePick: () =>
    | ((option: ReferenceDocumentOption) => void)
    | undefined
  getLoadReferenceTarget: () =>
    | ((id: DocumentId) => Promise<ReferenceTargetDetails>)
    | undefined
  getReferenceValueResolver: () =>
    | ((id: DocumentId, section: string) => Promise<string>)
    | undefined
  getReferencePropertyValueResolver: () =>
    | ((id: DocumentId, property: string) => Promise<string>)
    | undefined
  getOnSectionCommand: () =>
    | ((
        commandId: SectionCommandId,
        html: string,
        sectionId?: string,
        insert?: (
          sections: FlowSectionInput[],
          blocks: readonly object[],
          replaceEmpty: boolean,
          inside?: readonly NewPageBlock[],
        ) => { replaced: boolean } | null,
      ) => (() => void) | undefined)
    | undefined
  getCurrentDocumentId?: () => string | null
  getReferenceSearchProvider?: () => ReferenceSearchProvider | null
  focusReferenceSearch?: () => boolean
  isReferenceSearchFocused?: () => boolean
  canPlaceViewBlock?: () => boolean
  placeViewBlock?: (
    from: number,
    to: number,
    docId: string,
    blockId: string,
  ) => { id: string; replaced: string | null } | null
  flowSync: FlowSyncController
  reportReferences: () => void
}

export interface PickerTriggersController {
  isAnyOpen: () => boolean
  currentReferenceOptions: () => ReferenceDocumentOption[]
  currentReferenceSearch: () => BuildReferenceSearchResult
  isReferenceSearchOnline: () => boolean
  setReferenceQuery: (value: string) => void
  setReferenceCategory: (category: ReferenceSearchCategory) => void
  triggerImmediateReferenceSearch: () => void
  selectReferenceSearchItem: (item: ReferenceSearchItem) => void
  referenceSectionOptions: () => ReferencePickerRow[]
  referenceSectionTypes: () => string[]
  activeReferenceTable: () => ReferenceTableOption | null
  currentReferenceTableId: () => string | null
  currentMentionOptions: () => MentionOption[]
  currentSectionCommandOptions: () => SectionCommand[]
  closeReferencePicker: (dismiss?: boolean) => void
  closeMentionPicker: (dismiss?: boolean) => void
  closeSlashPicker: (dismiss?: boolean) => void
  closeAllPickers: () => void
  positionMentionPicker: () => void
  positionSlashPicker: () => void
  chooseReferenceDocument: (option: ReferenceDocumentOption) => void
  backToReferenceDocuments: () => void
  selectReferenceRow: (row: ReferencePickerRow) => void
  openReferenceEditor: (
    element: HTMLElement,
    range: { from: number; to: number },
    clientX: number,
    clientY: number,
  ) => void
  editReference: (event: Event) => void
  detectTriggers: (current: Editor) => void
  syncOpenPickersOnSelectionUpdate: (current: Editor) => void
  mapPositions: (transaction: Transaction) => void
  insertMention: (option: MentionOption) => void
  insertReference: (
    option: ReferenceDocumentOption,
    section?: string | null,
    property?: string | null,
  ) => Promise<void>
  chooseSectionCommand: (command: SectionCommand) => void
  handleCommandUndoKeyDown: (
    event: KeyboardEvent,
    undoShortcut: boolean,
  ) => boolean
  handlePickerKeyDown: (event: KeyboardEvent) => boolean
  clearCommandUndo: () => void
}

export function createPickerTriggersController(
  host: PickerTriggersHost,
): PickerTriggersController {
  const { state } = host
  let referenceStart: number | null = null
  let referenceEnd: number | null = null
  let referenceOriginalDocId: string | null = null
  let referenceLoadToken = 0
  let referenceSearchSeq = 0
  let referenceSearchTimer: ReturnType<typeof setTimeout> | null = null
  let referenceSearchAbort: AbortController | null = null
  let mentionStart: number | null = null
  let slashStart: number | null = null
  let dismissedReferenceAt: number | null = null
  let dismissedMentionAt: number | null = null
  let dismissedSlashAt: number | null = null
  let mentionPlacement: 'above' | 'below' | null = null
  let slashPlacement: 'above' | 'below' | null = null
  let commandUndo: CommandUndoEntry | null = null

  function mergeDetailsMap(
    base: ReadonlyMap<string, ReferenceTargetDetails>,
    incoming: ReadonlyMap<string, ReferenceTargetDetails>,
  ): Map<string, ReferenceTargetDetails> {
    const next = new Map(base)
    for (const [id, details] of incoming) {
      next.set(id, details)
    }
    return next
  }

  function cancelPendingSearchTimers(): void {
    referenceSearchSeq += 1
    if (referenceSearchTimer !== null) {
      clearTimeout(referenceSearchTimer)
      referenceSearchTimer = null
    }
    referenceSearchAbort?.abort()
    referenceSearchAbort = null
  }

  function cancelReferenceSearch(): void {
    cancelPendingSearchTimers()
    if (state.referenceSearching) state.referenceSearching = false
    if (state.referenceSearchError !== '') state.referenceSearchError = ''
  }

  function refreshCachedReferenceDetails(): void {
    const provider = host.getReferenceSearchProvider?.() ?? null
    if (!provider) {
      state.referenceCachedDetails = new Map()
      return
    }
    state.referenceCachedDetails = provider.getCachedDetails(
      host.getReferenceOptions().map((option) => option.id),
    )
  }

  function isReferenceSearchOnline(): boolean {
    return host.getReferenceSearchProvider?.()?.isOnline() ?? true
  }

  function currentReferenceSearch(): BuildReferenceSearchResult {
    const provider = host.getReferenceSearchProvider?.() ?? null
    return buildReferenceSearchGroups({
      query: state.referenceQuery,
      category: state.referenceCategory,
      documents: host.getReferenceOptions(),
      remoteHits: state.referenceRemoteHits,
      detailsByDocId: state.referenceCachedDetails,
      recentDocIds: provider?.recentDocumentIds(),
      folderNameByDocId: provider?.folderNameByDocId(),
      allowViewBlocks:
        !state.referenceEditing && Boolean(host.canPlaceViewBlock?.()),
      currentDocumentId: host.getCurrentDocumentId?.() ?? null,
      documentOnly:
        !state.referenceEditing && Boolean(host.getOnDocumentReferencePick()),
      online: provider?.isOnline() ?? true,
    })
  }

  function currentReferenceOptions(): ReferenceDocumentOption[] {
    return currentReferenceSearch()
      .items.filter((item) => item.kind === 'page')
      .map((item) => item.doc)
  }

  async function runReferenceSearch(query: string): Promise<void> {
    const provider = host.getReferenceSearchProvider?.() ?? null
    if (!provider) {
      state.referenceSearching = false
      return
    }
    const seq = ++referenceSearchSeq
    referenceSearchAbort?.abort()
    const controller = new AbortController()
    referenceSearchAbort = controller
    state.referenceSearching = true
    state.referenceSearchError = ''
    try {
      const result = await provider.searchGlobalReferences(query, {
        signal: controller.signal,
        limit: 20,
        onProgress(partial) {
          if (seq !== referenceSearchSeq || controller.signal.aborted) return
          state.referenceRemoteHits = partial.remoteHits
          state.referenceCachedDetails = mergeDetailsMap(
            state.referenceCachedDetails,
            partial.detailsByDocId,
          )
          const items = currentReferenceSearch().items
          if (state.referenceIndex >= items.length) state.referenceIndex = 0
        },
      })
      if (seq !== referenceSearchSeq || controller.signal.aborted) return
      state.referenceRemoteHits = result.remoteHits
      state.referenceCachedDetails = mergeDetailsMap(
        state.referenceCachedDetails,
        result.detailsByDocId,
      )
      state.referenceSearching = false
      const items = currentReferenceSearch().items
      if (state.referenceIndex >= items.length) state.referenceIndex = 0
      if (
        state.referenceOpen &&
        !state.referenceEditing &&
        state.referenceStage === 'document' &&
        !host.isReferenceSearchFocused?.() &&
        query !== '' &&
        /\s/.test(state.referenceQuery) &&
        items.length === 0
      ) {
        closeReferencePicker(true)
      }
    } catch (error) {
      if (seq !== referenceSearchSeq || controller.signal.aborted) return
      state.referenceRemoteHits = []
      state.referenceSearchError =
        error instanceof Error ? error.message : String(error)
      state.referenceSearching = false
    }
  }

  function triggerReferenceSearch(query: string, immediate = false): void {
    state.referenceQuery = query
    cancelReferenceSearch()
    const trimmed = query.trim()
    if (trimmed === '') {
      state.referenceRemoteHits = []
      state.referenceSearching = false
      state.referenceSearchError = ''
      refreshCachedReferenceDetails()
      return
    }
    const provider = host.getReferenceSearchProvider?.() ?? null
    if (!provider) {
      state.referenceRemoteHits = []
      state.referenceSearching = false
      state.referenceSearchError = ''
      return
    }
    state.referenceSearching = true
    state.referenceSearchError = ''
    if (immediate) {
      void runReferenceSearch(trimmed)
      return
    }
    referenceSearchTimer = setTimeout(() => {
      referenceSearchTimer = null
      void runReferenceSearch(trimmed)
    }, REFERENCE_SEARCH_DEBOUNCE_MS)
  }

  function setReferenceQuery(value: string): void {
    state.referenceIndex = 0
    triggerReferenceSearch(value)
  }

  function setReferenceCategory(category: ReferenceSearchCategory): void {
    state.referenceCategory = category
    state.referenceIndex = 0
  }

  function triggerImmediateReferenceSearch(): void {
    const trimmed = state.referenceQuery.trim()
    if (trimmed === '') return
    if (referenceSearchTimer !== null) {
      clearTimeout(referenceSearchTimer)
      referenceSearchTimer = null
      void runReferenceSearch(trimmed)
    }
  }

  function referenceTables(): ReferenceTableOption[] {
    return referencePickerTables(state.referenceDetails)
  }

  function allReferenceSectionOptions(): ReferencePickerRow[] {
    return referencePickerRows(
      state.referenceDetails,
      state.referenceDoc,
      state.referenceFallbackSection,
      state.referenceFallbackProperty,
      {
        allowViewBlocks:
          !state.referenceEditing && Boolean(host.canPlaceViewBlock?.()),
        currentDocumentId: host.getCurrentDocumentId?.() ?? null,
      },
    )
  }

  function referenceSectionTypes(): string[] {
    return referencePickerRowTypes(allReferenceSectionOptions())
  }

  function referenceSectionOptions(): ReferencePickerRow[] {
    return filterReferencePickerRows(
      allReferenceSectionOptions(),
      state.referenceSectionQuery,
      referenceTables(),
      state.referenceSectionType,
    )
  }

  function activeReferenceTable(): ReferenceTableOption | null {
    if (!state.referenceTableId) return null
    return (
      referenceTables().find((table) => table.id === state.referenceTableId) ??
      null
    )
  }

  function currentReferenceTableId(): string | null {
    return (
      findReferenceTableCell(referenceTables(), state.referenceFallbackSection)
        ?.table.id ?? null
    )
  }

  function openReferenceTable(tableId: string): void {
    const table = referenceTables().find((entry) => entry.id === tableId)
    if (!table) return
    const match = findReferenceTableCell(
      [table],
      state.referenceFallbackSection,
    )
    state.referenceTableId = table.id
    state.referenceTableQuery = ''
    state.referenceTableCell = match
      ? { row: match.rowIndex, col: match.colIndex }
      : { row: 0, col: 0 }
    state.referenceStage = 'table'
  }

  function closeReferencePicker(dismiss = false): void {
    const editor = host.getEditor()
    const wasEditing = state.referenceEditing
    cancelReferenceSearch()
    if (dismiss) {
      dismissedReferenceAt =
        referenceStart ?? (editor ? editor.state.selection.from - 1 : null)
    }
    state.referenceOpen = false
    state.referenceStage = 'document'
    state.referenceQuery = ''
    state.referenceCategory = 'all'
    state.referenceRemoteHits = []
    state.referenceCachedDetails = new Map()
    state.referenceSectionQuery = ''
    state.referenceSectionType = null
    referenceStart = null
    referenceEnd = null
    referenceOriginalDocId = null
    state.referenceIndex = 0
    state.referenceDoc = null
    state.referenceSectionIndex = 0
    state.referenceTableId = null
    state.referenceTableCell = { row: 0, col: 0 }
    state.referenceTableQuery = ''
    state.referenceFallbackSection = null
    state.referenceFallbackProperty = null
    state.referenceLoading = false
    state.referenceEditing = false
    state.referenceLoadError = ''
    state.referenceDetails = null
    referenceLoadToken += 1
    if (
      dismiss &&
      wasEditing &&
      editor &&
      !editor.isDestroyed &&
      editor.state.selection instanceof NodeSelection
    ) {
      const after = TextSelection.near(
        editor.state.doc.resolve(editor.state.selection.to),
        1,
      )
      editor.view.dispatch(
        editor.state.tr.setSelection(after).setMeta('addToHistory', false),
      )
    }
  }

  function openReferencePicker(current: Editor): void {
    closeMentionPicker()
    cancelReferenceSearch()
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    dismissedReferenceAt = null
    referenceStart = from - 1
    referenceEnd = null
    referenceOriginalDocId = null
    state.referenceQuery = ''
    state.referenceCategory = 'all'
    state.referenceRemoteHits = []
    refreshCachedReferenceDetails()
    state.referenceSectionQuery = ''
    state.referenceSectionType = null
    state.referenceIndex = 0
    state.referenceDoc = null
    state.referenceSectionIndex = 0
    state.referenceTableId = null
    state.referenceTableCell = { row: 0, col: 0 }
    state.referenceTableQuery = ''
    state.referenceFallbackSection = null
    state.referenceFallbackProperty = null
    state.referenceLoading = false
    state.referenceEditing = false
    state.referenceLoadError = ''
    state.referenceDetails = null
    referenceLoadToken += 1
    state.referenceStage = 'document'
    state.referenceAnchor = {
      left: coords.left,
      right: coords.left,
      top: coords.top,
      bottom: coords.bottom,
    }
    state.referenceOpen = true
  }

  async function loadReferenceDetails(
    option: ReferenceDocumentOption,
    targetSection: string | null = null,
    targetProperty: string | null = null,
    targetTableId: string | null = null,
  ): Promise<void> {
    const token = ++referenceLoadToken
    const loadReferenceTarget = host.getLoadReferenceTarget()
    state.referenceLoading = loadReferenceTarget !== undefined
    state.referenceLoadError = ''
    state.referenceDetails = null
    if (loadReferenceTarget) {
      try {
        const details = await loadReferenceTarget(option.id as DocumentId)
        if (token !== referenceLoadToken) return
        state.referenceDetails = details
      } catch (error) {
        if (token !== referenceLoadToken) return
        state.referenceLoadError =
          error instanceof Error ? error.message : String(error)
      } finally {
        if (token === referenceLoadToken) state.referenceLoading = false
      }
    }
    if (token !== referenceLoadToken) return
    state.referenceFallbackSection = targetSection
    state.referenceFallbackProperty = targetProperty
    const sections = referenceSectionOptions()
    if (targetTableId) {
      const targetTable = referenceTables().find(
        (entry) => entry.id === targetTableId,
      )
      if (targetTable) {
        const tableRowIndex = sections.findIndex(
          (entry) => entry.tableId === targetTable.id,
        )
        state.referenceSectionIndex = Math.max(tableRowIndex, 0)
        openReferenceTable(targetTable.id)
        return
      }
    }
    const tableMatch = findReferenceTableCell(referenceTables(), targetSection)
    if (tableMatch) {
      const tableRowIndex = sections.findIndex(
        (entry) => entry.tableId === tableMatch.table.id,
      )
      state.referenceSectionIndex = Math.max(tableRowIndex, 0)
      state.referenceTableId = tableMatch.table.id
      state.referenceTableCell = {
        row: tableMatch.rowIndex,
        col: tableMatch.colIndex,
      }
      state.referenceTableQuery = ''
      state.referenceStage = 'table'
      return
    }
    const index = sections.findIndex(
      (entry) =>
        entry.section === targetSection && entry.property === targetProperty,
    )
    state.referenceSectionIndex = Math.max(index, 0)
  }

  function chooseReferenceDocument(option: ReferenceDocumentOption): void {
    const onDocumentReferencePick = host.getOnDocumentReferencePick()
    const editor = host.getEditor()
    if (!state.referenceEditing && onDocumentReferencePick) {
      const start = referenceStart
      const end = editor?.state.selection.from
      if (editor && start !== null && end !== undefined) {
        editor.chain().focus().deleteRange({ from: start, to: end }).run()
      }
      closeReferencePicker()
      onDocumentReferencePick(option)
      return
    }
    cancelReferenceSearch()
    state.referenceDoc = option
    state.referenceStage = 'section'
    state.referenceSectionIndex = 0
    state.referenceSectionQuery = ''
    state.referenceSectionType = null
    state.referenceTableId = null
    state.referenceTableCell = { row: 0, col: 0 }
    state.referenceTableQuery = ''
    state.referenceFallbackSection = null
    state.referenceFallbackProperty = null
    state.referenceQuery = ''
    state.referenceCategory = 'all'
    state.referenceRemoteHits = []
    void loadReferenceDetails(option)
  }

  function openDirectReferenceTable(
    option: ReferenceDocumentOption,
    tableId: string,
  ): void {
    cancelReferenceSearch()
    const cached = state.referenceCachedDetails.get(option.id) ?? null
    state.referenceDoc = option
    state.referenceSectionIndex = 0
    state.referenceSectionQuery = ''
    state.referenceSectionType = null
    state.referenceFallbackSection = null
    state.referenceFallbackProperty = null
    state.referenceQuery = ''
    state.referenceCategory = 'all'
    state.referenceRemoteHits = []
    if (
      cached &&
      referencePickerTables(cached).some((table) => table.id === tableId)
    ) {
      state.referenceDetails = cached
      state.referenceLoading = false
      state.referenceLoadError = ''
      openReferenceTable(tableId)
      return
    }
    state.referenceStage = 'section'
    state.referenceTableId = null
    state.referenceTableCell = { row: 0, col: 0 }
    state.referenceTableQuery = ''
    void loadReferenceDetails(option, null, null, tableId)
  }

  function selectReferenceSearchItem(item: ReferenceSearchItem): void {
    if (item.kind === 'page') {
      chooseReferenceDocument(item.doc)
      return
    }
    if (item.kind === 'table' && item.tableId) {
      openDirectReferenceTable(item.doc, item.tableId)
      return
    }
    if (item.insertAsView && item.section) {
      insertViewForReference(item.doc, item.section)
      return
    }
    void insertReference(item.doc, item.section, item.property)
  }

  function backToReferenceDocuments(): void {
    if (state.referenceStage === 'table') {
      const previousTableId = state.referenceTableId
      state.referenceStage = 'section'
      state.referenceTableId = null
      state.referenceTableCell = { row: 0, col: 0 }
      state.referenceTableQuery = ''
      if (previousTableId) {
        const index = referenceSectionOptions().findIndex(
          (entry) => entry.tableId === previousTableId,
        )
        if (index >= 0) state.referenceSectionIndex = index
      }
      return
    }
    cancelReferenceSearch()
    state.referenceStage = 'document'
    state.referenceQuery = ''
    state.referenceCategory = 'all'
    state.referenceRemoteHits = []
    refreshCachedReferenceDetails()
    state.referenceSectionQuery = ''
    state.referenceSectionType = null
    state.referenceSectionIndex = 0
    state.referenceTableId = null
    state.referenceTableCell = { row: 0, col: 0 }
    state.referenceTableQuery = ''
  }

  function openReferenceEditor(
    element: HTMLElement,
    range: { from: number; to: number },
    _clientX: number,
    _clientY: number,
  ): void {
    const referenceElement = element.closest('[data-doc-ref]') ?? element
    const docId = referenceElement.getAttribute('data-doc-ref') ?? ''
    if (!isDocumentId(docId)) return
    cancelReferenceSearch()
    const docSection = referenceElement.getAttribute('data-doc-section') || null
    const docProperty =
      referenceElement.getAttribute('data-doc-property') ||
      (docSection === null ? 'title' : null)
    const option: ReferenceDocumentOption = host
      .getReferenceOptions()
      .find((entry) => entry.id === docId) ?? {
      id: docId,
      title: referenceElement.textContent?.trim() || 'Document',
    }
    state.referenceDoc = option
    state.referenceStage = 'section'
    state.referenceEditing = true
    state.referenceQuery = ''
    state.referenceCategory = 'all'
    state.referenceRemoteHits = []
    refreshCachedReferenceDetails()
    state.referenceSectionQuery = ''
    state.referenceSectionType = null
    state.referenceSectionIndex = 0
    state.referenceTableId = null
    state.referenceTableCell = { row: 0, col: 0 }
    state.referenceTableQuery = ''
    state.referenceFallbackSection = null
    state.referenceFallbackProperty = null
    referenceStart = range.from
    referenceEnd = range.to
    referenceOriginalDocId = docId
    const rect = referenceElement.getBoundingClientRect()
    state.referenceAnchor = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    }
    state.referenceOpen = true
    void loadReferenceDetails(option, docSection, docProperty)
  }

  function detectReferenceTrigger(current: Editor): void {
    if (!current.isFocused) return
    if (state.referenceOpen && state.referenceEditing) {
      const { selection } = current.state
      if (
        !(selection instanceof NodeSelection) ||
        referenceStart === null ||
        referenceEnd === null ||
        selection.from !== referenceStart ||
        selection.to !== referenceEnd
      ) {
        closeReferencePicker()
      }
      return
    }
    if (state.referenceOpen && !state.referenceEditing) {
      const { from, to } = current.state.selection
      if (from !== to || referenceStart === null || from < referenceStart) {
        closeReferencePicker()
        return
      }
      const text = current.state.doc.textBetween(
        referenceStart,
        from,
        '\n',
        '\0',
      )
      if (!text.startsWith(REFERENCE_TRIGGER)) {
        closeReferencePicker()
        return
      }
      if (state.referenceStage === 'document') {
        const query = text.slice(1)
        if (query !== state.referenceQuery) {
          triggerReferenceSearch(query)
        }
        const items = currentReferenceSearch().items
        if (
          query.trim() !== '' &&
          /\s/.test(query) &&
          items.length === 0 &&
          !state.referenceSearching
        ) {
          closeReferencePicker(true)
          return
        }
        if (state.referenceIndex >= items.length) state.referenceIndex = 0
      }
      return
    }
    const { selection } = current.state
    if (!selection.empty || selection.from <= 0) return
    if (dismissedReferenceAt !== null) {
      const end = Math.min(selection.from, current.state.doc.content.size)
      const token =
        end > dismissedReferenceAt
          ? current.state.doc.textBetween(dismissedReferenceAt, end, '\n', '\0')
          : ''
      if (
        selection.from <= dismissedReferenceAt ||
        !token.startsWith(REFERENCE_TRIGGER) ||
        /\s/.test(token.slice(1))
      ) {
        dismissedReferenceAt = null
      } else {
        return
      }
    }
    const from = selection.from
    const previous = current.state.doc.textBetween(from - 1, from)
    if (previous !== REFERENCE_TRIGGER) return
    const before =
      from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    if (before !== '' && !/[\s([{"']/.test(before)) return
    openReferencePicker(current)
  }

  function currentMentionOptions(): MentionOption[] {
    return mentionOptions(
      host.getUsers(),
      host.getGroups?.() ?? [],
      state.mentionQuery,
      host.getCurrentUser(),
    )
  }

  function closeMentionPicker(dismiss = false): void {
    const editor = host.getEditor()
    if (dismiss) {
      dismissedMentionAt =
        mentionStart ?? (editor ? editor.state.selection.from - 1 : null)
    }
    state.mentionOpen = false
    state.mentionQuery = ''
    mentionStart = null
    state.mentionIndex = 0
    state.mentionAnchor = null
    mentionPlacement = null
  }

  function positionMentionPicker(): void {
    const picker = host.getMentionPickerElement()
    const anchor = state.mentionAnchor
    if (!picker || !anchor) return
    const positioned = computePickerPosition(picker, anchor, mentionPlacement, {
      width: 260,
      height: 240,
    })
    mentionPlacement = positioned.placement
    state.mentionPosition = { x: positioned.x, y: positioned.y }
  }

  function openMentionPicker(current: Editor): void {
    closeReferencePicker()
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    dismissedMentionAt = null
    mentionStart = from - 1
    state.mentionQuery = ''
    state.mentionIndex = 0
    mentionPlacement = null
    state.mentionAnchor = {
      left: coords.left,
      right: coords.left,
      top: coords.top,
      bottom: coords.bottom,
    }
    state.mentionPosition = { x: coords.left, y: coords.bottom + 6 }
    state.mentionOpen = true
  }

  function detectMentionTrigger(current: Editor): void {
    if (!current.isFocused) {
      if (!state.mentionOpen) return
      const active = document.activeElement
      if (
        !(
          active instanceof globalThis.Node &&
          host.getMentionPickerElement()?.contains(active)
        )
      ) {
        closeMentionPicker()
      }
      return
    }
    if (state.mentionOpen) {
      const { from, to } = current.state.selection
      if (from !== to || mentionStart === null || from <= mentionStart) {
        closeMentionPicker()
        return
      }
      const text = current.state.doc.textBetween(mentionStart, from, '\n', '\0')
      if (!text.startsWith('@') || /\s/.test(text.slice(1))) {
        closeMentionPicker()
        return
      }
      state.mentionQuery = text.slice(1)
      const options = currentMentionOptions()
      if (state.mentionIndex >= options.length) state.mentionIndex = 0
      return
    }
    const { selection } = current.state
    if (!selection.empty || selection.from <= 0) return
    if (dismissedMentionAt !== null) {
      const end = Math.min(selection.from, current.state.doc.content.size)
      const token =
        end > dismissedMentionAt
          ? current.state.doc.textBetween(dismissedMentionAt, end, '\n', '\0')
          : ''
      if (
        selection.from <= dismissedMentionAt ||
        !token.startsWith('@') ||
        /\s/.test(token.slice(1))
      ) {
        dismissedMentionAt = null
      } else {
        return
      }
    }
    const from = selection.from
    if (current.state.doc.textBetween(from - 1, from) !== '@') return
    const before =
      from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    if (before !== '' && !/\s/.test(before)) return
    openMentionPicker(current)
  }

  function currentSectionCommandOptions(): SectionCommand[] {
    const editor = host.getEditor()
    const hasHeading = Boolean(editor?.state.schema.nodes[HEADING_NODE])
    const canHeading = Boolean(
      editor && hasHeading && canBeHeadingAt(editor.state.selection.$from, true),
    )
    const inlineOnly = host.isInlineOnly()
    const flowMode = host.isFlowMode()
    const available = host.getSectionCommands().filter((command) => {
      if (command.type !== 'format') return true
      if (inlineOnly) return false
      if (
        (command.command === 'h1' ||
          command.command === 'h2' ||
          command.command === 'h3') &&
        (!flowMode || !canHeading)
      ) {
        return false
      }
      return true
    })
    return filterSectionCommands(available, state.slashQuery)
  }

  function closeSlashPicker(dismiss = false): void {
    const editor = host.getEditor()
    if (dismiss) {
      dismissedSlashAt =
        slashStart ?? (editor ? editor.state.selection.from - 1 : null)
    }
    state.slashOpen = false
    state.slashQuery = ''
    slashStart = null
    state.slashIndex = 0
    state.slashAnchor = null
    slashPlacement = null
  }

  function positionSlashPicker(): void {
    const picker = host.getSlashPickerElement()
    const anchor = state.slashAnchor
    if (!picker || !anchor) return
    const positioned = computePickerPosition(picker, anchor, slashPlacement, {
      width: 280,
      height: 260,
    })
    slashPlacement = positioned.placement
    state.slashPosition = { x: positioned.x, y: positioned.y }
  }

  function openSlashPicker(current: Editor): void {
    closeReferencePicker()
    closeMentionPicker()
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    dismissedSlashAt = null
    slashStart = from - 1
    state.slashQuery = ''
    state.slashIndex = 0
    slashPlacement = null
    state.slashAnchor = {
      left: coords.left,
      right: coords.left,
      top: coords.top,
      bottom: coords.bottom,
    }
    state.slashPosition = { x: coords.left, y: coords.bottom + 6 }
    state.slashOpen = true
  }

  function detectSlashTrigger(current: Editor): void {
    if (!host.getOnSectionCommand()) return
    if (!current.isFocused) return
    if (state.slashOpen) {
      const { from, to } = current.state.selection
      if (from !== to || slashStart === null || from <= slashStart) {
        closeSlashPicker()
        return
      }
      const text = current.state.doc.textBetween(slashStart, from, '\n', '\0')
      if (!text.startsWith('/') || /\s/.test(text.slice(1))) {
        closeSlashPicker()
        return
      }
      state.slashQuery = text.slice(1)
      const options = currentSectionCommandOptions()
      if (state.slashIndex >= options.length) state.slashIndex = 0
      return
    }
    const { selection } = current.state
    if (!selection.empty || selection.from <= 0) return
    if (dismissedSlashAt !== null) {
      const end = Math.min(selection.from, current.state.doc.content.size)
      const token =
        end > dismissedSlashAt
          ? current.state.doc.textBetween(dismissedSlashAt, end, '\n', '\0')
          : ''
      if (
        selection.from <= dismissedSlashAt ||
        !token.startsWith('/') ||
        /\s/.test(token.slice(1))
      ) {
        dismissedSlashAt = null
      } else {
        return
      }
    }
    const from = selection.from
    if (current.state.doc.textBetween(from - 1, from) !== '/') return
    const before =
      from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    if (before !== '' && !/\s/.test(before)) return
    openSlashPicker(current)
  }

  function isInCodeBlock(current: Editor): boolean {
    const { $from, $to } = current.state.selection
    return Boolean($from.parent.type.spec.code || $to.parent.type.spec.code)
  }

  function closeCodeBlockPickers(): void {
    if (state.slashOpen) closeSlashPicker()
    if (state.mentionOpen) closeMentionPicker()
    if (state.referenceOpen && !state.referenceEditing) closeReferencePicker()
  }

  function detectTriggers(current: Editor): void {
    if (isInCodeBlock(current)) {
      closeCodeBlockPickers()
      return
    }
    detectReferenceTrigger(current)
    detectMentionTrigger(current)
    detectSlashTrigger(current)
  }

  function syncOpenPickersOnSelectionUpdate(current: Editor): void {
    if (isInCodeBlock(current)) {
      closeCodeBlockPickers()
      return
    }
    if (state.slashOpen) {
      const { from, to } = current.state.selection
      if (slashStart === null || from !== to || from <= slashStart) {
        closeSlashPicker()
      } else {
        const text = current.state.doc.textBetween(slashStart, from, '\n', '\0')
        if (!text.startsWith('/') || /\s/.test(text.slice(1))) {
          closeSlashPicker()
        } else {
          state.slashQuery = text.slice(1)
        }
      }
    }
    if (state.mentionOpen) {
      const { from, to } = current.state.selection
      if (mentionStart === null || from !== to || from <= mentionStart) {
        closeMentionPicker()
      } else {
        const text = current.state.doc.textBetween(
          mentionStart,
          from,
          '\n',
          '\0',
        )
        if (!text.startsWith('@') || /\s/.test(text.slice(1))) {
          closeMentionPicker()
        } else {
          state.mentionQuery = text.slice(1)
        }
      }
    }
    if (state.referenceOpen && state.referenceEditing) {
      const { selection } = current.state
      if (
        !(selection instanceof NodeSelection) ||
        referenceStart === null ||
        referenceEnd === null ||
        selection.from !== referenceStart ||
        selection.to !== referenceEnd
      ) {
        closeReferencePicker()
      }
      return
    }
    if (state.referenceOpen && !state.referenceEditing) {
      const { from, to } = current.state.selection
      if (referenceStart === null || from !== to || from < referenceStart) {
        closeReferencePicker()
      } else {
        const text = current.state.doc.textBetween(
          referenceStart,
          from,
          '\n',
          '\0',
        )
        if (!text.startsWith(REFERENCE_TRIGGER)) closeReferencePicker()
        else if (state.referenceStage === 'document') {
          const nextQuery = text.slice(1)
          if (nextQuery !== state.referenceQuery) {
            triggerReferenceSearch(nextQuery)
          }
        }
      }
    }
  }

  function resolveSlashTokenRange(
    doc: ProseMirrorNode,
    anchorStart: number,
    selectionFrom: number,
  ): { from: number; to: number } | null {
    const size = doc.content.size
    const clampedSel = Math.max(0, Math.min(selectionFrom, size))
    const clampedAnchor = Math.max(0, Math.min(anchorStart, size))
    const $anchor = doc.resolve(clampedAnchor)
    const $probe = doc.resolve(clampedSel)
    const $block = $anchor.parent.isTextblock
      ? $anchor
      : $probe.parent.isTextblock
        ? $probe
        : null
    if (!$block) return null
    const blockStart = $block.start()
    const blockEnd = $block.end()
    let from: number | null = null
    if (
      clampedAnchor >= blockStart &&
      clampedAnchor < blockEnd &&
      doc.textBetween(clampedAnchor, clampedAnchor + 1, '\n', '\0') === '/'
    ) {
      const before =
        clampedAnchor > blockStart
          ? doc.textBetween(clampedAnchor - 1, clampedAnchor, '\n', '\0')
          : ''
      if (before !== '' && !/\s/.test(before)) return null
      from = clampedAnchor
    } else {
      let scan = Math.max(blockStart, Math.min(clampedSel, blockEnd))
      while (scan > blockStart) {
        const ch = doc.textBetween(scan - 1, scan, '\n', '\0')
        if (/\s/.test(ch)) break
        scan -= 1
        if (ch === '/') {
          const before =
            scan > blockStart
              ? doc.textBetween(scan - 1, scan, '\n', '\0')
              : ''
          if (before === '' || /\s/.test(before)) {
            from = scan
            break
          }
        }
      }
    }
    if (from === null) return null
    let to = from + 1
    while (to < blockEnd) {
      const ch = doc.textBetween(to, to + 1, '\n', '\0')
      if (ch === '' || ch === '\0' || !/[A-Za-z0-9_-]/.test(ch)) break
      to += 1
    }
    return { from, to }
  }

  function mapPositions(transaction: Transaction): void {
    if (!transaction.docChanged) return
    if (slashStart !== null) {
      slashStart = transaction.mapping.map(slashStart, 1)
    }
    if (mentionStart !== null) {
      mentionStart = transaction.mapping.map(mentionStart, 1)
    }
    if (referenceStart !== null) {
      referenceStart = transaction.mapping.map(referenceStart, 1)
    }
    if (referenceEnd !== null) {
      referenceEnd = transaction.mapping.map(referenceEnd, -1)
    }
    if (dismissedSlashAt !== null) {
      dismissedSlashAt = transaction.mapping.map(dismissedSlashAt, 1)
    }
    if (dismissedMentionAt !== null) {
      dismissedMentionAt = transaction.mapping.map(dismissedMentionAt, 1)
    }
    if (dismissedReferenceAt !== null) {
      dismissedReferenceAt = transaction.mapping.map(dismissedReferenceAt, 1)
    }
  }

  function chooseSectionCommand(command: SectionCommand): void {
    const editor = host.getEditor()
    if (!editor || slashStart === null) return
    const savedStart = slashStart
    const savedSelectionFrom = editor.state.selection.from
    if (savedSelectionFrom < savedStart) {
      closeSlashPicker()
      return
    }
    const flowMode = host.isFlowMode()
    const resolved = resolveSlashTokenRange(
      editor.state.doc,
      savedStart,
      savedSelectionFrom,
    )
    if (!resolved) {
      closeSlashPicker()
      return
    }
    const { from: start, to: end } = resolved
    if (command.type === 'format') {
      closeSlashPicker()
      commandUndo = null
      applyFormatSlashCommand(editor, command, { from: start, to: end })
      if (flowMode) host.flowSync.emitFlowSections()
      return
    }
    const text = editor.state.doc.textBetween(start, end, '\n', '\0')
    const sectionId = flowMode
      ? sectionIdAt(editor.state.doc, start)
      : undefined
    closeSlashPicker()
    commandUndo = null
    editor.view.focus()
    const afterFocus = resolveSlashTokenRange(
      editor.state.doc,
      start,
      editor.state.selection.from,
    )
    if (!afterFocus) return
    const deleteFrom = Math.max(
      0,
      Math.min(afterFocus.from, editor.state.doc.content.size),
    )
    const deleteTo = Math.max(
      deleteFrom,
      Math.min(afterFocus.to, editor.state.doc.content.size),
    )
    if (deleteTo > deleteFrom) {
      const tr = editor.state.tr.delete(deleteFrom, deleteTo)
      tr.setSelection(
        TextSelection.near(
          tr.doc.resolve(Math.min(deleteFrom, tr.doc.content.size)),
        ),
      )
      editor.view.dispatch(tr)
    }
    const onSectionCommand = host.getOnSectionCommand()
    if (flowMode) {
      const source = host.flowSync
        .currentFlowSections()
        .find((section) => section.id === sectionId)
      const caretAfterDelete = Math.min(
        deleteFrom,
        editor.state.doc.content.size,
      )
      const cancel = onSectionCommand?.(
        command.command,
        source?.value ?? '',
        sectionId ?? undefined,
        sectionId
          ? (sections, blocks, replaceEmpty, inside) =>
              host.flowSync.insertPageSections(
                sectionId,
                sections,
                blocks,
                replaceEmpty,
                caretAfterDelete,
                inside,
              )
          : undefined,
      )
      host.flowSync.emitFlowSections()
      if (typeof cancel === 'function') {
        commandUndo = {
          sectionId: sectionId ?? null,
          from: deleteFrom,
          text,
          cancel,
        }
      }
      return
    }
    const cancel = onSectionCommand?.(command.command, editor.getHTML())
    if (typeof cancel === 'function') {
      commandUndo = { sectionId: null, from: deleteFrom, text, cancel }
    }
  }

  function undoSectionCommand(pending: CommandUndoEntry): void {
    const current = host.getEditor()
    if (current && pending.text !== '') {
      const { doc } = current.state
      const range = pending.sectionId
        ? sectionRange(doc, pending.sectionId)
        : null
      if (!pending.sectionId || range) {
        let position = pending.from
        const inline =
          range !== null &&
          position >= range.from &&
          position < range.contentTo &&
          doc.resolve(position).parent.isTextblock
        if (range && !inline) position = flowSectionTextEnd(doc, range)
        position = Math.max(0, Math.min(position, doc.content.size))
        let text = pending.text
        if (range && !inline) {
          const resolved = doc.resolve(position)
          const before = resolved.parent.textBetween(
            Math.max(0, resolved.parentOffset - 1),
            resolved.parentOffset,
            '\n',
            '\0',
          )
          if (before !== '' && !/\s/.test(before)) text = ` ${text}`
        }
        const transaction = current.state.tr.insertText(text, position)
        const selection = inlineTextSelection(
          transaction.doc,
          position + text.length,
        )
        if (selection) transaction.setSelection(selection)
        current.view.dispatch(transaction.scrollIntoView())
      }
    }
    if (host.isFlowMode()) {
      host.flowSync.allowPruneTemporarily(2000)
    }
    pending.cancel()
  }

  function closeHistoryBoundary(editor: Editor): void {
    const bridge = yrsEditorSyncPluginKey.getState(editor.state)?.bridge
    if (bridge) {
      bridge.stopCapturing()
      return
    }
    editor.view.dispatch(closeHistory(editor.state.tr))
  }

  function replaceRangeWithInlineNodes(
    editor: Editor,
    from: number,
    to: number,
    content: readonly Record<string, unknown>[],
  ): void {
    const nodes = content.map((item) => editor.state.schema.nodeFromJSON(item))
    closeHistoryBoundary(editor)
    const tr = editor.state.tr.replaceWith(from, to, nodes)
    const insertedSize = nodes.reduce((sum, node) => sum + node.nodeSize, 0)
    const caretPos = Math.max(
      0,
      Math.min(from + insertedSize, tr.doc.content.size),
    )
    tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos), -1))
    editor.view.focus()
    editor.view.dispatch(tr.scrollIntoView())
    closeHistoryBoundary(editor)
  }

  function insertMention(option: MentionOption): void {
    const editor = host.getEditor()
    if (!editor || mentionStart === null) return
    const start = mentionStart
    const end = editor.state.selection.from
    const after = editor.state.doc.textBetween(
      end,
      Math.min(end + 1, editor.state.doc.content.size),
      '\n',
      '\0',
    )
    const needsSpace = after === '' || !/\s/.test(after)
    closeMentionPicker()
    const targetId =
      option.kind === 'group' ? groupMentionId(option.name) : option.user.id
    const targetLabel =
      option.kind === 'group' ? option.name : option.user.username
    replaceRangeWithInlineNodes(editor, start, end, [
      {
        type: MENTION_NODE,
        attrs: {
          [MENTION_USER_ATTR]: targetId,
          label: withoutForbidden(targetLabel),
        },
      },
      ...(needsSpace ? [{ type: 'text' as const, text: ' ' }] : []),
    ])
  }

  async function insertReference(
    option: ReferenceDocumentOption,
    section: string | null = null,
    property: string | null = null,
  ): Promise<void> {
    const editorBefore = host.getEditor()
    if (!editorBefore || referenceStart === null) return
    const start = referenceStart
    const originalEnd = referenceEnd
    const originalDocId = referenceOriginalDocId
    const editing = originalEnd !== null
    const selectionEnd = editorBefore.state.selection.from
    let text = option.title || 'Untitled'
    closeReferencePicker()
    const referencePropertyValueResolver =
      host.getReferencePropertyValueResolver()
    const referenceValueResolver = host.getReferenceValueResolver()
    if (property && referencePropertyValueResolver) {
      try {
        const value = await referencePropertyValueResolver(
          option.id as DocumentId,
          property,
        )
        const cleaned = value.replace(/\s+/g, ' ').trim()
        if (cleaned !== '') text = cleaned
      } catch {}
    } else if (section && section !== 'title' && referenceValueResolver) {
      try {
        const value = await referenceValueResolver(
          option.id as DocumentId,
          section,
        )
        const cleaned = value.replace(/\s+/g, ' ').trim()
        if (cleaned !== '') text = cleaned
      } catch {}
    }
    const editor = host.getEditor()
    if (!editor) return
    const referenceNodeType = editor.state.schema.nodes[REF_NODE]
    if (!referenceNodeType) return
    if (editing) {
      const node = editor.state.doc.nodeAt(start)
      if (
        node?.type !== referenceNodeType ||
        (originalDocId !== null && node.attrs[REF_DOC_ATTR] !== originalDocId)
      ) {
        return
      }
    } else {
      if (
        !editor.state.selection.empty ||
        editor.state.selection.from !== selectionEnd ||
        start < 0 ||
        selectionEnd < start ||
        selectionEnd > editor.state.doc.content.size
      ) {
        return
      }
      const query = editor.state.doc.textBetween(
        start,
        Math.min(selectionEnd, editor.state.doc.content.size),
        '\n',
        '\0',
      )
      if (!query.startsWith(REFERENCE_TRIGGER)) return
    }
    const reference = {
      type: REF_NODE,
      attrs: {
        [REF_DOC_ATTR]: option.id,
        [REF_SECTION_ATTR]: section,
        [REF_PROPERTY_ATTR]: property,
        label: withoutForbidden(text),
      },
    }
    const content = editing
      ? [reference]
      : [reference, { type: 'text' as const, text: ' ' }]
    replaceRangeWithInlineNodes(
      editor,
      start,
      editing ? (originalEnd ?? selectionEnd) : selectionEnd,
      content,
    )
    host.reportReferences()
  }

  function insertViewForReference(
    option: ReferenceDocumentOption,
    section: string,
  ): void {
    const editor = host.getEditor()
    if (!editor || referenceStart === null || referenceEnd !== null) return
    const start = referenceStart
    const selectionEnd = editor.state.selection.from
    if (
      !editor.state.selection.empty ||
      start < 0 ||
      selectionEnd < start ||
      selectionEnd > editor.state.doc.content.size
    ) {
      return
    }
    const query = editor.state.doc.textBetween(
      start,
      Math.min(selectionEnd, editor.state.doc.content.size),
      '\n',
      '\0',
    )
    if (!query.startsWith(REFERENCE_TRIGGER)) return
    closeReferencePicker()
    host.placeViewBlock?.(start, selectionEnd, option.id, section)
  }

  function selectReferenceRow(row: ReferencePickerRow): void {
    if (row.tableId) {
      openReferenceTable(row.tableId)
      return
    }
    const option = state.referenceDoc
    if (!option) return
    if (row.insertAsView && row.section) {
      insertViewForReference(option, row.section)
      return
    }
    void insertReference(option, row.section, row.property)
  }

  function insertSelectedReferenceSection(): boolean {
    const option = state.referenceDoc
    if (!option) return false
    const sections = referenceSectionOptions()
    const selected = sections[state.referenceSectionIndex]
    if (!selected) return false
    if (selected.tableId) {
      openReferenceTable(selected.tableId)
      return true
    }
    if (selected.insertAsView && selected.section) {
      insertViewForReference(option, selected.section)
      return true
    }
    void insertReference(
      option,
      selected.section ?? null,
      selected.property ?? null,
    )
    return true
  }

  function insertSelectedReferenceCell(): boolean {
    const option = state.referenceDoc
    const rawTable = activeReferenceTable()
    if (!option || !rawTable) return false
    const filtered = filterReferenceTable(rawTable, state.referenceTableQuery)
    if (filtered.rows.length === 0 || filtered.columns.length === 0) {
      return false
    }
    const position = clampTableCellPosition(filtered, state.referenceTableCell)
    const cell = filtered.rows[position.row]?.cells[position.col]
    if (!cell) return false
    void insertReference(option, cell.key, null)
    return true
  }

  function editReference(event: Event): void {
    const editor = host.getEditor()
    if (!editor || host.isLocked()) return
    if (
      !(event.target instanceof Element) ||
      !ownsDOMPosition(event.target, editor.view.dom)
    ) {
      return
    }
    const detail = (
      event as CustomEvent<{
        position: number
        clientX: number
        clientY: number
      }>
    ).detail
    if (!detail || typeof detail.position !== 'number') return
    const nodeType = editor.state.schema.nodes[REF_NODE]
    let start = detail.position
    let node = editor.state.doc.nodeAt(start)
    for (const offset of [-1, 1, -2, 2, -3, 3]) {
      if (node?.type === nodeType) break
      start = detail.position + offset
      node = editor.state.doc.nodeAt(start)
    }
    if (node?.type !== nodeType) return
    state.referenceEditing = true
    editor.chain().focus().setNodeSelection(start).run()
    openReferenceEditor(
      event.target as HTMLElement,
      {
        from: start,
        to: start + node.nodeSize,
      },
      detail.clientX,
      detail.clientY,
    )
  }

  function handleCommandUndoKeyDown(
    event: KeyboardEvent,
    undoShortcut: boolean,
  ): boolean {
    if (!commandUndo) return false
    if (undoShortcut) {
      const pending = commandUndo
      commandUndo = null
      event.preventDefault()
      undoSectionCommand(pending)
      return true
    }
    if (!['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) {
      commandUndo = null
    }
    return false
  }

  function dismissReferenceForTab(): void {
    const pickerEl = host.getReferencePickerElement?.() ?? null
    const editor = host.getEditor()
    const active = document.activeElement
    if (pickerEl && active instanceof Node && pickerEl.contains(active)) {
      editor?.view.focus()
    }
    if (pickerEl) {
      pickerEl.inert = true
    }
    closeReferencePicker(true)
  }

  function handlePickerKeyDown(event: KeyboardEvent): boolean {
    if (event.isComposing || event.keyCode === 229) return false
    if (state.slashOpen) {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeSlashPicker(true)
        return true
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const options = currentSectionCommandOptions()
        if (options.length === 0) return true
        const offset = event.key === 'ArrowDown' ? 1 : -1
        state.slashIndex =
          (state.slashIndex + offset + options.length) % options.length
        return true
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        const command = currentSectionCommandOptions()[state.slashIndex]
        if (!command) {
          if (event.key === 'Enter') {
            closeSlashPicker(true)
            return false
          }
          event.preventDefault()
          return true
        }
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        chooseSectionCommand(command)
        return true
      }
    }
    if (state.mentionOpen) {
      const currentUser = host.getCurrentUser()
      if (
        event.key === ' ' &&
        state.mentionQuery.trim().toLowerCase() === 'me' &&
        currentUser
      ) {
        event.preventDefault()
        insertMention({ kind: 'user', user: currentUser })
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMentionPicker(true)
        return true
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const options = currentMentionOptions()
        if (options.length === 0) return true
        const offset = event.key === 'ArrowDown' ? 1 : -1
        state.mentionIndex =
          (state.mentionIndex + offset + options.length) % options.length
        return true
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        const option = currentMentionOptions()[state.mentionIndex]
        if (!option) {
          if (event.key === 'Enter') {
            closeMentionPicker(true)
            return false
          }
          event.preventDefault()
          return true
        }
        event.preventDefault()
        insertMention(option)
        return true
      }
    }
    if (state.referenceOpen) {
      if (
        event.key === '/' &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        if (host.focusReferenceSearch?.()) {
          return true
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (state.referenceStage === 'table') {
          if (state.referenceTableQuery.trim() !== '') {
            state.referenceTableQuery = ''
            state.referenceTableCell = { row: 0, col: 0 }
          } else {
            backToReferenceDocuments()
          }
        } else if (state.referenceStage === 'section') {
          if (
            state.referenceSectionQuery.trim() !== '' ||
            state.referenceSectionType !== null
          ) {
            state.referenceSectionQuery = ''
            state.referenceSectionType = null
            state.referenceSectionIndex = 0
          } else {
            backToReferenceDocuments()
          }
        } else {
          closeReferencePicker(true)
        }
        return true
      }
      if (
        event.key === 'Tab' &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        dismissReferenceForTab()
        return false
      }
      const isPlainTab =
        event.key === 'Tab' &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      if (state.referenceStage === 'table') {
        if (!event.altKey && !event.ctrlKey && !event.metaKey) {
          const rawTable = activeReferenceTable()
          if (rawTable) {
            const filtered = filterReferenceTable(
              rawTable,
              state.referenceTableQuery,
            )
            const next = stepTableCellNavigation(
              filtered,
              state.referenceTableCell,
              event.key,
            )
            if (next) {
              event.preventDefault()
              state.referenceTableCell = next
              return true
            }
          }
          if (
            event.key === 'ArrowDown' ||
            event.key === 'ArrowUp' ||
            event.key === 'ArrowLeft' ||
            event.key === 'ArrowRight' ||
            event.key === 'Home' ||
            event.key === 'End'
          ) {
            event.preventDefault()
            return true
          }
        }
        if (event.key === 'Enter' || isPlainTab) {
          if (!insertSelectedReferenceCell()) {
            if (isPlainTab) {
              dismissReferenceForTab()
              return false
            }
            event.preventDefault()
            return true
          }
          event.preventDefault()
          if (isPlainTab) {
            event.stopPropagation()
            event.stopImmediatePropagation()
          }
          return true
        }
        return false
      }
      if (
        state.referenceStage === 'section' &&
        event.key === 'ArrowRight' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        const selected = referenceSectionOptions()[state.referenceSectionIndex]
        if (selected?.tableId) {
          event.preventDefault()
          openReferenceTable(selected.tableId)
          return true
        }
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const offset = event.key === 'ArrowDown' ? 1 : -1
        if (state.referenceStage === 'document') {
          const items = currentReferenceSearch().items
          if (items.length === 0) return true
          state.referenceIndex =
            (state.referenceIndex + offset + items.length) % items.length
        } else {
          const sections = referenceSectionOptions()
          if (sections.length === 0) return true
          state.referenceSectionIndex =
            (state.referenceSectionIndex + offset + sections.length) %
            sections.length
        }
        return true
      }
      if (
        (event.key === 'Home' || event.key === 'End') &&
        event.ctrlKey &&
        !event.altKey &&
        !event.metaKey
      ) {
        if (state.referenceStage === 'document') {
          const items = currentReferenceSearch().items
          if (items.length === 0) return true
          event.preventDefault()
          state.referenceIndex = event.key === 'Home' ? 0 : items.length - 1
          return true
        }
        const sections = referenceSectionOptions()
        if (sections.length === 0) return true
        event.preventDefault()
        state.referenceSectionIndex =
          event.key === 'Home' ? 0 : sections.length - 1
        return true
      }
      if (event.key === 'Enter' || isPlainTab) {
        if (state.referenceStage === 'document') {
          const item = currentReferenceSearch().items[state.referenceIndex]
          if (!item) {
            if (isPlainTab) {
              dismissReferenceForTab()
              return false
            }
            if (event.target instanceof HTMLInputElement) {
              event.preventDefault()
              triggerImmediateReferenceSearch()
              return true
            }
            closeReferencePicker(true)
            return false
          }
          event.preventDefault()
          if (isPlainTab) {
            event.stopPropagation()
            event.stopImmediatePropagation()
          }
          selectReferenceSearchItem(item)
          return true
        }
        if (state.referenceLoading) {
          event.preventDefault()
          if (isPlainTab) {
            event.stopPropagation()
            event.stopImmediatePropagation()
          }
          return true
        }
        if (!insertSelectedReferenceSection()) {
          if (isPlainTab) {
            dismissReferenceForTab()
            return false
          }
          if (event.target instanceof HTMLInputElement) {
            event.preventDefault()
            return true
          }
          closeReferencePicker(true)
          return false
        }
        event.preventDefault()
        if (isPlainTab) {
          event.stopPropagation()
          event.stopImmediatePropagation()
        }
        return true
      }
    }
    return false
  }

  function closeAllPickers(): void {
    cancelPendingSearchTimers()
    if (state.referenceOpen) closeReferencePicker()
    if (state.mentionOpen) closeMentionPicker()
    if (state.slashOpen) closeSlashPicker()
  }

  return {
    isAnyOpen: () =>
      state.referenceOpen || state.mentionOpen || state.slashOpen,
    currentReferenceOptions,
    currentReferenceSearch,
    isReferenceSearchOnline,
    setReferenceQuery,
    setReferenceCategory,
    triggerImmediateReferenceSearch,
    selectReferenceSearchItem,
    referenceSectionOptions,
    referenceSectionTypes,
    activeReferenceTable,
    currentReferenceTableId,
    currentMentionOptions,
    currentSectionCommandOptions,
    closeReferencePicker,
    closeMentionPicker,
    closeSlashPicker,
    closeAllPickers,
    positionMentionPicker,
    positionSlashPicker,
    chooseReferenceDocument,
    backToReferenceDocuments,
    selectReferenceRow,
    openReferenceEditor,
    editReference,
    detectTriggers,
    syncOpenPickersOnSelectionUpdate,
    mapPositions,
    insertMention,
    insertReference,
    chooseSectionCommand,
    handleCommandUndoKeyDown,
    handlePickerKeyDown,
    clearCommandUndo: () => {
      commandUndo = null
    },
  }
}
