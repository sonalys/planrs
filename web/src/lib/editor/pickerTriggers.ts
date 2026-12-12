import type { Editor } from '@tiptap/core'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import { type DocumentId, isDocumentId } from '@/lib/models/ids'
import {
  type ReferenceDocumentOption,
  type ReferencePickerRow,
  type ReferenceTargetDetails,
  referencePickerRows,
} from '@/lib/models/page/referencePicker'
import {
  filterSectionCommands,
  type SectionCommand,
  type SectionCommandId,
} from '@/lib/models/page/sectionCommands'
import {
  type MentionUser,
  userMentionOptions,
} from '@/lib/models/workspace/users'
import {
  type FlowSyncController,
  flowSectionTextEnd,
  inlineTextSelection,
  ownsDOMPosition,
} from './flowSync'
import { withoutForbidden } from './formatConstraints'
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

interface PickerAnchor {
  left: number
  right: number
  top: number
  bottom: number
}

export interface PickerState {
  referenceOpen: boolean
  referenceStage: 'document' | 'section'
  referenceQuery: string
  referenceAnchor: PickerAnchor | null
  referenceIndex: number
  referenceDoc: ReferenceDocumentOption | null
  referenceSectionIndex: number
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
    referenceAnchor: null,
    referenceIndex: 0,
    referenceDoc: null,
    referenceSectionIndex: 0,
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
  const width = picker.offsetWidth || fallbackSize.width
  const height = picker.offsetHeight || fallbackSize.height
  let x = anchor.left
  if (x + width > window.innerWidth - margin) x = anchor.right - width
  x = Math.max(margin, Math.min(x, window.innerWidth - width - margin))
  let placement = currentPlacement
  if (placement === null) {
    const belowFits = anchor.bottom + 8 + height <= window.innerHeight - margin
    const aboveFits = anchor.top - height - 8 >= margin
    const roomBelow = window.innerHeight - margin - (anchor.bottom + 8)
    const roomAbove = anchor.top - 8 - margin
    placement =
      belowFits || (!aboveFits && roomBelow >= roomAbove) ? 'below' : 'above'
  }
  let y =
    placement === 'above' ? anchor.top - height - 8 : anchor.bottom + 8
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
  getCurrentUser: () => MentionUser | null
  getSectionCommands: () => readonly SectionCommand[]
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
  flowSync: FlowSyncController
  reportReferences: () => void
}

export interface PickerTriggersController {
  isAnyOpen: () => boolean
  currentReferenceOptions: () => ReferenceDocumentOption[]
  referenceSectionOptions: () => ReferencePickerRow[]
  currentMentionOptions: () => MentionUser[]
  currentSectionCommandOptions: () => SectionCommand[]
  closeReferencePicker: (dismiss?: boolean) => void
  closeMentionPicker: (dismiss?: boolean) => void
  closeSlashPicker: (dismiss?: boolean) => void
  closeAllPickers: () => void
  positionMentionPicker: () => void
  positionSlashPicker: () => void
  chooseReferenceDocument: (option: ReferenceDocumentOption) => void
  backToReferenceDocuments: () => void
  openReferenceEditor: (
    element: HTMLElement,
    range: { from: number; to: number },
    clientX: number,
    clientY: number,
  ) => void
  editReference: (event: Event) => void
  detectTriggers: (current: Editor) => void
  syncOpenPickersOnSelectionUpdate: (current: Editor) => void
  insertMention: (user: MentionUser) => void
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
  let mentionStart: number | null = null
  let slashStart: number | null = null
  let dismissedReferenceAt: number | null = null
  let dismissedMentionAt: number | null = null
  let dismissedSlashAt: number | null = null
  let mentionPlacement: 'above' | 'below' | null = null
  let slashPlacement: 'above' | 'below' | null = null
  // A slash command is the last action, so Ctrl+Z takes it back: restore the
  // typed text and let the app remove the block it inserted. Cleared by the
  // next edit so later undo gestures keep their normal meaning.
  let commandUndo: CommandUndoEntry | null = null

  function currentReferenceOptions(): ReferenceDocumentOption[] {
    const query = state.referenceQuery.trim().toLowerCase()
    // FR-EDITOR-072: allow scrolling past 8 documents in Stage 1 so all pages
    // remain reachable without knowing their exact prefix.
    return host
      .getReferenceOptions()
      .filter(
        (option) => query === '' || option.title.toLowerCase().includes(query),
      )
      .slice(0, 100)
  }

  function referenceSectionOptions(): ReferencePickerRow[] {
    return referencePickerRows(
      state.referenceDetails,
      state.referenceDoc,
      state.referenceFallbackSection,
      state.referenceFallbackProperty,
    )
  }

  function closeReferencePicker(dismiss = false): void {
    const editor = host.getEditor()
    if (dismiss) {
      dismissedReferenceAt =
        referenceStart ?? (editor ? editor.state.selection.from - 1 : null)
    }
    state.referenceOpen = false
    state.referenceStage = 'document'
    state.referenceQuery = ''
    referenceStart = null
    referenceEnd = null
    referenceOriginalDocId = null
    state.referenceIndex = 0
    state.referenceDoc = null
    state.referenceSectionIndex = 0
    state.referenceFallbackSection = null
    state.referenceFallbackProperty = null
    state.referenceLoading = false
    state.referenceEditing = false
    state.referenceLoadError = ''
    state.referenceDetails = null
    referenceLoadToken += 1
  }

  function openReferencePicker(current: Editor): void {
    closeMentionPicker()
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    dismissedReferenceAt = null
    referenceStart = from - 1
    referenceEnd = null
    referenceOriginalDocId = null
    state.referenceQuery = ''
    state.referenceIndex = 0
    state.referenceDoc = null
    state.referenceSectionIndex = 0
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
    state.referenceDoc = option
    state.referenceStage = 'section'
    state.referenceSectionIndex = 0
    state.referenceFallbackSection = null
    state.referenceFallbackProperty = null
    state.referenceQuery = ''
    void loadReferenceDetails(option)
  }

  function backToReferenceDocuments(): void {
    state.referenceStage = 'document'
    state.referenceQuery = ''
    state.referenceSectionIndex = 0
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
    const docSection =
      referenceElement.getAttribute('data-doc-section') || null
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
    state.referenceSectionIndex = 0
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
      if (!text.startsWith('#')) {
        closeReferencePicker()
        return
      }
      if (state.referenceStage === 'document') {
        state.referenceQuery = text.slice(1)
        const options = currentReferenceOptions()
        if (state.referenceIndex >= options.length) state.referenceIndex = 0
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
        !token.startsWith('#') ||
        /\s/.test(token.slice(1))
      ) {
        dismissedReferenceAt = null
      } else {
        return
      }
    }
    const from = selection.from
    const previous = current.state.doc.textBetween(from - 1, from)
    if (previous !== '#') return
    const before =
      from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    // FR-EDITOR-072: trigger `#` at start-of-block, after whitespace, or after
    // opening punctuation (`(`, `[`, `{`, `"`, `'`).
    if (before !== '' && !/[\s([{"']/.test(before)) return
    openReferencePicker(current)
  }

  function currentMentionOptions(): MentionUser[] {
    // FR-PROFILE-060: a member is found by username or shown name.
    return userMentionOptions(
      host.getUsers(),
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
    const positioned = computePickerPosition(
      picker,
      anchor,
      mentionPlacement,
      { width: 260, height: 240 },
    )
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
    // FR-EDITOR-061: never open the mention picker while the editor lacks focus.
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
      const text = current.state.doc.textBetween(
        mentionStart,
        from,
        '\n',
        '\0',
      )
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
    // FR-EDITOR-061: keep Escape dismissal active until the caret leaves the
    // dismissed `@token` or starts a new `@` trigger.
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
    const inlineOnly = host.isInlineOnly()
    const flowMode = host.isFlowMode()
    const available = host.getSectionCommands().filter((command) => {
      if (command.type !== 'format') return true
      if (inlineOnly) return false
      if (
        (command.command === 'h1' ||
          command.command === 'h2' ||
          command.command === 'h3') &&
        (!flowMode || !hasHeading)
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
    // FR-EDITOR-064: anchor placement on open so filtering does not flip the
    // slash menu back and forth above and below the caret while typing.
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

  function detectTriggers(current: Editor): void {
    detectReferenceTrigger(current)
    detectMentionTrigger(current)
    detectSlashTrigger(current)
  }

  function syncOpenPickersOnSelectionUpdate(current: Editor): void {
    if (state.slashOpen) {
      const { from, to } = current.state.selection
      if (slashStart === null || from !== to || from <= slashStart) {
        closeSlashPicker()
      } else {
        const text = current.state.doc.textBetween(
          slashStart,
          from,
          '\n',
          '\0',
        )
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
        if (!text.startsWith('#')) closeReferencePicker()
        else if (state.referenceStage === 'document') {
          state.referenceQuery = text.slice(1)
        }
      }
    }
  }

  function chooseSectionCommand(command: SectionCommand): void {
    const editor = host.getEditor()
    if (!editor || slashStart === null) return
    const start = slashStart
    const end = editor.state.selection.from
    if (end < start) {
      closeSlashPicker()
      return
    }
    const flowMode = host.isFlowMode()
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
    editor.chain().focus().deleteRange({ from: start, to: end }).run()
    const onSectionCommand = host.getOnSectionCommand()
    if (flowMode) {
      const source = host.flowSync
        .currentFlowSections()
        .find((section) => section.id === sectionId)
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
                undefined,
                inside,
              )
          : undefined,
      )
      host.flowSync.emitFlowSections()
      if (typeof cancel === 'function') {
        commandUndo = {
          sectionId: sectionId ?? null,
          from: start,
          text,
          cancel,
        }
      }
      return
    }
    const cancel = onSectionCommand?.(command.command, editor.getHTML())
    if (typeof cancel === 'function') {
      commandUndo = { sectionId: null, from: start, text, cancel }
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
        // The structural sync may have rebuilt the document since the command
        // removed the text, so the recorded position can now fall between
        // blocks. Fall back to the end of the section's last text block.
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
          // The rebuild dropped the whitespace that separated the command
          // from the preceding words; put it back.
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

  function insertMention(user: MentionUser): void {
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
    const needsSpace = after !== '' && !/\s/.test(after)
    closeMentionPicker()
    editor
      .chain()
      .focus()
      .deleteRange({ from: start, to: end })
      .insertContent([
        {
          type: MENTION_NODE,
          // DR-0068 5d-2: a label holds no character XML forbids.
          attrs: {
            [MENTION_USER_ATTR]: user.id,
            label: withoutForbidden(user.username),
          },
        },
        ...(needsSpace ? [{ type: 'text' as const, text: ' ' }] : []),
      ])
      .run()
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
      } catch {
        // Keep the document title when the property cannot be resolved.
      }
    } else if (section && section !== 'title' && referenceValueResolver) {
      try {
        const value = await referenceValueResolver(
          option.id as DocumentId,
          section,
        )
        const cleaned = value.replace(/\s+/g, ' ').trim()
        if (cleaned !== '') text = cleaned
      } catch {
        // Keep the document title when the section cannot be resolved.
      }
    }
    const editor = host.getEditor()
    if (!editor) return
    const referenceNodeType = editor.state.schema.nodes[REF_NODE]
    if (!referenceNodeType) return
    if (editing) {
      const node = editor.state.doc.nodeAt(start)
      // FR-EDITOR-072: verify the existing atom still matches the reference
      // that editing started on (not `option.id`), so switching via Back to a
      // different target document updates the reference cleanly.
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
      if (!query.startsWith('#')) return
    }
    const reference = {
      type: REF_NODE,
      attrs: {
        [REF_DOC_ATTR]: option.id,
        [REF_SECTION_ATTR]: section,
        [REF_PROPERTY_ATTR]: property,
        // DR-0068 5d-2: a label holds no character XML forbids.
        label: withoutForbidden(text),
      },
    }
    // Editing replaces the existing atom in place and keeps the surrounding
    // whitespace. Creating a new reference appends the usual trailing space.
    const content = editing
      ? [reference]
      : [reference, { type: 'text' as const, text: ' ' }]
    editor
      .chain()
      .focus()
      .deleteRange({
        from: start,
        to: editing ? (originalEnd ?? selectionEnd) : selectionEnd,
      })
      .insertContent(content)
      .run()
    host.reportReferences()
  }

  function insertSelectedReferenceSection(): void {
    const option = state.referenceDoc
    if (!option) return
    const sections = referenceSectionOptions()
    const selected = sections[state.referenceSectionIndex]
    void insertReference(
      option,
      selected?.section ?? null,
      selected?.property ?? null,
    )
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
    if (
      !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)
    ) {
      commandUndo = null
    }
    return false
  }

  function handlePickerKeyDown(event: KeyboardEvent): boolean {
    // FR-EDITOR-072: never hijack keys while an IME composition is confirming
    // (including Safari's keyCode 229 post-compositionend Enter).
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
            // FR-EDITOR-064: when no commands match, close and let Enter
            // insert a normal newline instead of swallowing it.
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
        insertMention(currentUser)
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
        const user = currentMentionOptions()[state.mentionIndex]
        if (!user) {
          if (event.key === 'Enter') {
            closeMentionPicker(true)
            return false
          }
          event.preventDefault()
          return true
        }
        event.preventDefault()
        insertMention(user)
        return true
      }
    }
    if (state.referenceOpen) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (state.referenceStage === 'section') {
          // Step back to the document list first, matching the picker's
          // back button. Escape closes only from the root stage.
          backToReferenceDocuments()
        } else {
          closeReferencePicker(true)
        }
        return true
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const offset = event.key === 'ArrowDown' ? 1 : -1
        if (state.referenceStage === 'document') {
          const options = currentReferenceOptions()
          if (options.length === 0) return true
          state.referenceIndex =
            (state.referenceIndex + offset + options.length) % options.length
        } else {
          const sections = referenceSectionOptions()
          if (sections.length === 0) return true
          state.referenceSectionIndex =
            (state.referenceSectionIndex + offset + sections.length) %
            sections.length
        }
        return true
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        if (state.referenceStage === 'document') {
          const option = currentReferenceOptions()[state.referenceIndex]
          if (option) chooseReferenceDocument(option)
        } else if (!state.referenceLoading) {
          insertSelectedReferenceSection()
        }
        return true
      }
    }
    return false
  }

  function closeAllPickers(): void {
    if (state.referenceOpen) closeReferencePicker()
    if (state.mentionOpen) closeMentionPicker()
    if (state.slashOpen) closeSlashPicker()
  }

  return {
    isAnyOpen: () =>
      state.referenceOpen || state.mentionOpen || state.slashOpen,
    currentReferenceOptions,
    referenceSectionOptions,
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
    openReferenceEditor,
    editReference,
    detectTriggers,
    syncOpenPickersOnSelectionUpdate,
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
