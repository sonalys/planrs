<script lang="ts">
  import {
    Editor,
    Extension,
    getMarkRange,
    getSchema,
    type JSONContent,
  } from '@tiptap/core'
  import Collaboration from '@tiptap/extension-collaboration'
  import Placeholder from '@tiptap/extension-placeholder'
  import { GapCursor } from '@tiptap/pm/gapcursor'
  import { redoDepth, undoDepth } from '@tiptap/pm/history'
  import type { ResolvedPos, Schema } from '@tiptap/pm/model'
  import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state'
  import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap'
  import { flushSync, untrack } from 'svelte'
  import * as Y from 'yjs'
  import { holdLabelsInPageHistory } from '@/lib/collab/entryLabels.svelte'
  import { type NewPageBlock, pageBlockTypes } from '@/lib/collab/pageBlocks'
  import { richTextRoot } from '@/lib/collab/pageBody'
  import { iconMarkup } from '@/lib/components/common/icons'
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import LinkActionSheet from '@/lib/components/media/LinkActionSheet.svelte'
  import LinkLayoutChoice from '@/lib/components/media/LinkLayoutChoice.svelte'
  import type { PageSectionHostContext } from '@/lib/components/page/pageSectionHostContext'
  import ReferencePicker from '@/lib/components/properties/ReferencePicker.svelte'
  import {
    isInternalDrag,
    suppressInternalDrag,
  } from '@/lib/drag/internalDrag'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import { registerClipboardOwner } from '@/lib/editor/clipboardCommands'
  import { createEditorBubbleMenuController } from '@/lib/editor/editorBubbleMenu'
  import {
    createEditorClipboardController,
    emptyTextSection,
    isValidLinkInput,
    normalizeLinkHref,
    safeLinkHref,
  } from '@/lib/editor/editorClipboard'
  import {
    type CollaborationConfig,
    collaborationCaret,
    flowContentExtensions,
    HardBreakFill,
    OpaqueInlineMarks,
    seedCollaborationFragment,
    unitRemoved,
  } from '@/lib/editor/editorCollaboration'
  import {
    createDocumentReferenceExtension,
    createUserMentionExtension,
    decorateReferenceLabels,
    decorateUserMentionLabels,
    extractReferencesFromNode,
    hideReferenceTooltips,
    type ReferenceSelection,
    selectionCoversOnlyAtom,
    selectionTouchesReference,
    syncReferenceLabels,
  } from '@/lib/editor/editorReferences'
  import { editorSchemaExtensions } from '@/lib/editor/editorSchema'
  import {
    adoptNativeSelection,
    createFlowSyncController,
    editorIsYBound,
    focusViewSelection,
    ownsDOMPosition,
    sectionTextRange,
    selectFlowCaretAtPoint,
  } from '@/lib/editor/flowSync'
  import { ImageDropPreviewExtension } from '@/lib/editor/imageDropPreview'
  import type { PageClipboardBlock } from '@/lib/editor/pageClipboard'
  import {
    createInitialPickerState,
    createPickerTriggersController,
    type PickerState,
  } from '@/lib/editor/pickerTriggers'
  import { isRichTextEmpty, normalizeRichText } from '@/lib/editor/richText'
  import { clipboardTextFromSlice } from '@/lib/editor/richTextClipboard'
  import {
    PLACE_CARET_EVENT,
    type PlaceCaretDetail,
    type RichTextSelectionHandle,
  } from '@/lib/editor/richTextSelection'
  import { richTextContentMisfit, richTextMisfit } from '@/lib/editor/schemaFit'
  import {
    BOLD_MARK,
    BULLET_LIST_NODE,
    CODE_BLOCK_NODE,
    CODE_MARK,
    COLOR_MARK,
    COLOR_VALUE_ATTR,
    HEADING_NODE,
    ITALIC_MARK,
    LINK_MARK,
    ORDERED_LIST_NODE,
    PARAGRAPH_NODE,
    QUOTE_NODE,
    REF_NODE,
    SECTION_NODE,
    STRIKE_MARK,
    UNDERLINE_MARK,
    WIDGET_NODE,
  } from '@/lib/editor/storedNames'
  import { selectionTextAlign, type TextAlignChoice } from '@/lib/editor/textAlign'
  import { pageUndoTimeline } from '@/lib/editor/undoTimeline'
  import {
    type FlowSectionInput,
    FlowSectionNode,
    flowDocumentJSON,
    SectionWidgetNode,
    type SerializedFlowSection,
    sectionIdAt,
    serializeFlowSections,
  } from '@/lib/editor/virtualSections'
  import { revealRectInView } from '@/lib/navigation/caretScroll'
  import type { ArrowAxis } from '@/lib/navigation/pageSectionFocus'
  import {
    isReadOnlyField,
    moveReadOnlyCaret,
  } from '@/lib/navigation/readOnlyCaret'
  import {
    type DocumentId,
    isDocumentId,
    isUserId,
    type UserId,
  } from '@/lib/models/ids'
  import {
    type LinkCardLayout,
    type LinkShownAs,
    linkHost,
    linkHref,
  } from '@/lib/models/page/link'
  import type {
    ReferenceDocumentOption,
    ReferenceTargetDetails,
  } from '@/lib/models/page/referencePicker'
  import {
    SECTION_COMMANDS,
    type SectionCommand,
    type SectionCommandId,
  } from '@/lib/models/page/sectionCommands'
  import type { MentionUser } from '@/lib/models/workspace/users'
  import { watchLongPress } from '@/lib/utils/longPress'
  import AlignmentMenu from './AlignmentMenu.svelte'
  import LinkHoverPopup from './LinkHoverPopup.svelte'
  import MentionPicker from './MentionPicker.svelte'
  import SlashCommandMenu from './SlashCommandMenu.svelte'

  const PENCIL_ICON = iconMarkup('pencil', { size: 12 })

  interface Props {
    value: string
    /**
     * Content given as an editor document instead of `value`, for a
     * read-only view of another page's text (FR-SECTION-079). It replaces
     * the content whenever it changes. Ignored with `collaboration` or flow
     * sections.
     */
    doc?: JSONContent | null
    placeholder?: string
    ariaLabel?: string
    compact?: boolean
    inlineOnly?: boolean
    singleLine?: boolean
    /**
     * Step across entries/blocks on ArrowLeft at the start and ArrowRight at
     * the end of a non-flow editor (FR-CHECK-101).
     */
    characterNavigation?: boolean
    readOnly?: boolean
    nativeSelection?: boolean
    collaboration?: CollaborationConfig | null
    referenceOptions?: ReferenceDocumentOption[]
    users?: MentionUser[]
    currentUser?: MentionUser | null
    onDocumentReferencePick?: (option: ReferenceDocumentOption) => void
    onOpenReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void
    onOpenUser?: (id: UserId) => void
    referenceValueResolver?: (
      id: DocumentId,
      section: string,
    ) => Promise<string>
    referencePropertyValueResolver?: (
      id: DocumentId,
      property: string,
    ) => Promise<string>
    loadReferenceTarget?: (
      id: DocumentId,
    ) => Promise<ReferenceTargetDetails>
    referenceValues?: Record<string, string>
    /**
     * Render one editor for several text/heading sections. Section boundaries
     * become virtual top-level nodes instead of separate contenteditables.
     */
    flowSections?: FlowSectionInput[] | null
    /** Bumped by the app when an undo made the section list authoritative. */
    flowRevision?: number
    /**
     * Page chrome for opaque sections. The page root mounts the page's own
     * Svelte block, drop slot, and new-section draft inside the NodeViews, so
     * one editable root keeps the existing controls without mirroring their
     * content into the document.
     */
    sectionContext?: PageSectionHostContext | null
    onreferenceschange?: (
      references: ReferenceSelection[],
      sectionId?: string,
    ) => void
    onEnterAtEnd?: (sectionId?: string) => void
    /**
     * Enter in a single-line editor. Return `'keep'` to leave focus and
     * content as they are, `'clear'` to empty the editor and keep focus for
     * the next value, or nothing to blur as before.
     */
    onEnter?: (html: string) => 'keep' | 'clear' | undefined
    /**
     * Escape in an editable editor when no picker or formatting popover is
     * open (FR-COMMENT-021).
     */
    onEscape?: () => void
    onNavigateSection?: (
      direction: 'previous' | 'next',
      sectionId?: string,
      axis?: ArrowAxis,
    ) => void
    sectionCommands?: readonly SectionCommand[]
    onSectionCommand?: (
      commandId: SectionCommandId,
      html: string,
      sectionId?: string,
      /**
       * Page editor only: add the command's block at the caret as one step
       * of this editor's history, as a paste adds blocks (FR-SECTION-075).
       * Null when this editor is not bound to a page document.
       */
      insert?: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => (() => void) | undefined
    onFlowSectionsChange?: (sections: SerializedFlowSection[]) => void
    /** The caret left an empty trailing flow section; the app may drop it. */
    onDiscardEmptySection?: (sectionId: string) => void
    /**
     * Backspace at the start of an empty text section. Return true when the
     * section was above another one and the app removed it.
     */
    onBackspaceEmptySection?: (sectionId: string) => boolean
    /**
     * Backspace was pressed in this editor while it holds nothing. Return true
     * when the owner handled it, for example by removing the empty entry.
     */
    onBackspaceEmpty?: () => boolean
    /**
     * A deletion or type-over spanned sections and wholly covered these. The
     * app removes them and returns a callback that puts them back.
     */
    onRemoveCoveredSections?: (
      sections: SerializedFlowSection[],
      /**
       * `placeholder`: the sections were the whole page, and the editor put
       * one empty text section with this id in their place.
       * `recorded`: the editor removes the sections itself, as one step of
       * its history; the answer is only whether it may.
       */
      options?: { placeholder?: string; recorded?: boolean },
    ) => (() => void) | boolean | undefined
    onFlowBlur?: (sections: SerializedFlowSection[]) => void
    onchange?: (html: string) => void
    onfocus?: () => void
    onblur?: (html: string) => void
    /**
     * Page editor only: a paste carried a run of page blocks. `sectionId` is
     * the block holding the caret and `empty` says it has no content.
     */
    onpastepage?: (
      blocks: PageClipboardBlock[],
      target: { sectionId: string; empty: boolean },
      /**
       * Add sections after the target as one step of this editor's history,
       * together with their entries (`blocks`) in the page's block list
       * (DR-0026) and the blocks inside them (`inside`: a pasted checklist's
       * entries, DR-0060). `replaceEmpty` removes the target if it is still
       * an empty text section. Null when this editor is not bound to a page
       * document.
       */
      insert: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => void
    /** A copied checklist payload should recreate entries instead of text. */
    onpastechecklist?: (
      entries: ChecklistClipboardEntry[],
      sectionId?: string,
    ) => void
    /**
     * Page editor only (FR-IMAGE-002, FR-IMAGE-003): a paste without plain
     * text, or a drop onto the text, carried image files. `target` and
     * `insert` are as for `onpastepage`; a drop first puts the caret at the
     * drop point.
     */
    onpastefiles?: (
      files: File[],
      target: { sectionId: string; empty: boolean },
      insert: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
      ) => { replaced: boolean } | null,
    ) => void
    /**
     * Page editor only (FR-LINK-001, FR-LINK-021): the editor put link block
     * `id` in the page, as one step of its history, in place of the text
     * section `replaced` when it took one away. Without it, links stay links.
     */
    onlinkblockadded?: (id: string, replaced: string | null) => void
    /** Exposes range serialization for a parent that owns several editors. */
    onselectionhandle?: (handle: RichTextSelectionHandle | null) => void
    /** Surface an editor error notice to the host shell. */
    onError?: (message: string) => void
  }

  let {
    value,
    doc = null,
    placeholder = '',
    ariaLabel = 'Rich text',
    compact = false,
    inlineOnly = false,
    singleLine = false,
    characterNavigation = false,
    readOnly = false,
    nativeSelection = false,
    collaboration = null,
    referenceOptions = [],
    users = [],
    currentUser = null,
    onDocumentReferencePick,
    onOpenReference,
    onOpenUser,
    referenceValueResolver,
    referencePropertyValueResolver,
    loadReferenceTarget,
    referenceValues = {},
    flowSections = null,
    flowRevision = 0,
    sectionContext = null,
    onreferenceschange,
    onEnterAtEnd,
    onEnter,
    onEscape,
    onNavigateSection,
    sectionCommands = SECTION_COMMANDS,
    onSectionCommand,
    onFlowSectionsChange,
    onDiscardEmptySection,
    onBackspaceEmptySection,
    onBackspaceEmpty,
    onRemoveCoveredSections,
    onFlowBlur,
    onchange,
    onfocus,
    onblur,
    onpastepage,
    onpastechecklist,
    onpastefiles,
    onlinkblockadded,
    onselectionhandle,
    onError,
  }: Props = $props()

  const flowMode = $derived(flowSections !== null)
  let lastSectionReferenceKeys = new Map<string, string>()

  const TEXT_COLORS = [
    { name: 'Gray', value: '#787774' },
    { name: 'Brown', value: '#9f6b53' },
    { name: 'Orange', value: '#d9730d' },
    { name: 'Yellow', value: '#cb912f' },
    { name: 'Green', value: '#448361' },
    { name: 'Blue', value: '#337ea9' },
    { name: 'Purple', value: '#9065b0' },
    { name: 'Pink', value: '#c14c8a' },
    { name: 'Red', value: '#d44c47' },
  ]

  let editorElement = $state<HTMLDivElement | null>(null)
  let rootElement = $state<HTMLDivElement | null>(null)
  let toolbarElement = $state<HTMLDivElement | null>(null)
  let mentionPickerElement = $state<HTMLDivElement | null>(null)
  let slashPickerElement = $state<HTMLDivElement | null>(null)
  let editor: Editor | null = null
  let ready = $state(false)
  let revision = $state(0)
  let colorOpen = $state(false)
  let colorTriggerEl = $state<HTMLButtonElement | null>(null)
  let colorBelow = $state(false)
  /** FR-EDITOR-045: the text alignment menu of the toolbar is open. */
  let alignOpen = $state(false)
  let alignBelow = $state(false)
  let linkBelow = $state(false)
  /** Per editor: a page has several toolbars, each with its own menu. */
  const alignUid = $props.id()
  const alignMenuId = `${alignUid}-align`
  /**
   * FR-EDITOR-048: the shared text holds what this build's schema cannot
   * represent. The editor then writes nothing and accepts no edit, for good.
   */
  let schemaBlocked = $state(false)
  const isLocked = (): boolean => readOnly || schemaBlocked
  const locked = $derived(readOnly || schemaBlocked)
  // FR-EDITOR-067: mount read-only editors without editing-only extensions;
  // upgrade once in place if `readOnly` dynamically transitions to false.
  let writableSession = $state(untrack(() => !readOnly))
  // FR-EDITOR-068: compact / inline-only editors (such as checklist rows)
  // defer mounting `.rich-text-toolbar` and `BubbleMenuPlugin` until focused
  // or hosting an active selection gesture.
  let toolbarRequested = $state(false)
  const mountToolbar = $derived(
    ready &&
      !locked &&
      writableSession &&
      (!(compact || inlineOnly) || toolbarRequested),
  )
  const schemaNoteId = `${alignUid}-schema-note`
  /**
   * Whether the text holds something this build does not know (a newer
   * build wrote it), or only an arrangement of known content the schema
   * refuses, as two people's edits can leave: a body with no block at all.
   */
  let schemaBlockUnknown = $state(true)
  const SCHEMA_BLOCKED_NOTICE =
    'This page was edited with a newer version of the app. Reload to update.'
  const ARRANGEMENT_BLOCKED_NOTICE =
    'This text cannot be edited as it is now. Reload the page to continue.'

  let linkOpen = $state(false)
  let linkTriggerEl = $state<HTMLButtonElement | null>(null)
  let linkLabel = $state('')
  let linkUrl = $state('')
  const pickerState = $state<PickerState>(createInitialPickerState())
  // True while a mousedown on this editor's own text is being handled.
  let pointerPlacingSelection = false
  let lastReferenceIds = ''
  let syncing = false
  let pendingExternalValue: string | null = null
  // The `doc` the editor shows; content is only replaced when it changes.
  let appliedDoc: JSONContent | null = null
  // Whether the writer changed the content since the editor took focus.
  let editedSinceFocus = false

  /** The label each reference's node holds, by its label element. */
  const storedReferenceLabels = new WeakMap<HTMLElement, string>()

  function blockUnknownSchema(unknown = true): void {
    if (schemaBlocked) return
    schemaBlocked = true
    schemaBlockUnknown = unknown
    editor?.setEditable(false, false)
    collaboration?.onSchemaBlocked?.()
    onError?.(unknown ? SCHEMA_BLOCKED_NOTICE : ARRANGEMENT_BLOCKED_NOTICE)
  }

  /**
   * FR-EDITOR-048: once blocked, only the Yjs binding's own renders change
   * the document. Anything else (a command, an appended transaction) would
   * be written back over the content this build cannot represent.
   */
  const SchemaBlockGuard = Extension.create({
    name: 'schemaBlockGuard',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          filterTransaction: (transaction) =>
            !schemaBlocked ||
            !transaction.docChanged ||
            transaction.getMeta(ySyncPluginKey) !== undefined,
        }),
      ]
    },
  })

  // FR-CHECK-082 (DR-0068 5d-1): once the element this editor binds is
  // removed (another person removed its label), the editor takes no
  // transaction at all, not even a blur's: the binding would write what it
  // shows into the removed element. Its owner unmounts it next.
  let boundUnitRemoved = false
  const BoundUnitGuard = Extension.create({
    name: 'boundUnitGuard',
    addProseMirrorPlugins() {
      return [new Plugin({ filterTransaction: () => !boundUnitRemoved })]
    },
  })

  const DocumentReference = createDocumentReferenceExtension({
    pencilIconHtml: PENCIL_ICON,
    isReadOnly: () => readOnly,
    isReferenceOpen: () => pickerState.referenceOpen,
    getReferenceOptions: () => referenceOptions,
    getReferenceValues: () => referenceValues,
    getOnOpenReference: () => onOpenReference,
    getEditor: () => editor,
    storedReferenceLabels,
  })

  const UserMention = createUserMentionExtension({
    getUsers: () => users,
  })

  // FR-SECTION-051: this editor's history is one of several on the page. The
  // shared timeline is told whenever it gains or loses a step, so undo walks
  // every editor and the page history in the order the changes were made.
  const historyOwner = {}
  let historyUndoDepth = 0
  let historyRedoDepth = 0

  function historyDepths(current: Editor): [number, number] {
    const manager = yUndoPluginKey.getState(current.state)?.undoManager
    if (manager) return [manager.undoStack.length, manager.redoStack.length]
    return [undoDepth(current.state), redoDepth(current.state)]
  }

  function stepOwnHistory(direction: 'undo' | 'redo'): void {
    // FR-EDITOR-048: the history writes to the shared text past the editor.
    if (!editor || schemaBlocked) return
    if (direction === 'undo') editor.commands.undo()
    else editor.commands.redo()
    trackHistory(editor)
  }

  function trackHistory(current: Editor): void {
    const [undoNow, redoNow] = historyDepths(current)
    if (!pageUndoTimeline.replaying) {
      if (
        undoNow === historyUndoDepth + 1 &&
        redoNow === historyRedoDepth - 1
      ) {
        pageUndoTimeline.moved(historyOwner, 'redo')
      } else if (undoNow > historyUndoDepth) {
        for (let step = historyUndoDepth; step < undoNow; step += 1) {
          pageUndoTimeline.record(historyOwner, stepOwnHistory)
        }
      } else {
        for (let step = undoNow; step < historyUndoDepth; step += 1) {
          pageUndoTimeline.moved(historyOwner, 'undo')
        }
      }
    }
    historyUndoDepth = undoNow
    historyRedoDepth = redoNow
  }

  function reportReferences(): void {
    if (!editor || !onreferenceschange) return
    if (flowMode) {
      const next = new Map<string, string>()
      editor.state.doc.forEach((section) => {
        if (
          section.type.name !== WIDGET_NODE &&
          section.type.name !== SECTION_NODE
        ) {
          return
        }
        const id = String(section.attrs.id ?? '')
        if (id === '') return
        const references =
          section.type.name === SECTION_NODE && section.attrs.kind !== 'heading'
            ? extractReferencesFromNode(section)
            : []
        const key = references.length === 0 ? '[]' : JSON.stringify(references)
        next.set(id, key)
        if (lastSectionReferenceKeys.get(id) !== key) {
          onreferenceschange(references, id)
        }
      })
      for (const id of lastSectionReferenceKeys.keys()) {
        if (!next.has(id)) onreferenceschange([], id)
      }
      lastSectionReferenceKeys = next
      return
    }
    const references = extractReferencesFromNode(editor.state.doc)
    const key = references.length === 0 ? '[]' : JSON.stringify(references)
    if (key === lastReferenceIds) return
    lastReferenceIds = key
    onreferenceschange(references)
  }

  const flowSync = createFlowSyncController({
    getEditor: () => editor,
    isFlowMode: () => flowMode,
    isCharacterNavigation: () => characterNavigation,
    isReadOnly: () => readOnly,
    isSchemaBlocked: () => schemaBlocked,
    hasSectionContext: () => Boolean(sectionContext),
    getCollaboration: () => collaboration,
    setSyncing: (next) => {
      syncing = next
    },
    reportReferences,
    trackHistory,
    clearCommandUndo: () => pickers.clearCommandUndo(),
    getOnFlowSectionsChange: () => onFlowSectionsChange,
    getOnDiscardEmptySection: () => onDiscardEmptySection,
    getOnBackspaceEmptySection: () => onBackspaceEmptySection,
    getOnEnterAtEnd: () => onEnterAtEnd,
    getOnNavigateSection: () => onNavigateSection,
    getOnRemoveCoveredSections: () => onRemoveCoveredSections,
  })

  const pickers = createPickerTriggersController({
    state: pickerState,
    getEditor: () => editor,
    isFlowMode: () => flowMode,
    isInlineOnly: () => inlineOnly,
    isLocked,
    getReferenceOptions: () => referenceOptions,
    getUsers: () => users,
    getCurrentUser: () => currentUser,
    getSectionCommands: () => sectionCommands,
    getMentionPickerElement: () => mentionPickerElement,
    getSlashPickerElement: () => slashPickerElement,
    getOnDocumentReferencePick: () => onDocumentReferencePick,
    getLoadReferenceTarget: () => loadReferenceTarget,
    getReferenceValueResolver: () => referenceValueResolver,
    getReferencePropertyValueResolver: () => referencePropertyValueResolver,
    getOnSectionCommand: () => onSectionCommand,
    flowSync,
    reportReferences,
  })

  const clipboard = createEditorClipboardController({
    getEditor: () => editor,
    isFlowMode: () => flowMode,
    isReadOnly: () => readOnly,
    hasSectionContext: () => Boolean(sectionContext),
    getUsers: () => users,
    flowSync,
    clearCommandUndo: () => pickers.clearCommandUndo(),
    getOnPastePage: () => onpastepage,
    getOnPasteChecklist: () => onpastechecklist,
    getOnPasteFiles: () => onpastefiles,
    getOnLinkBlockAdded: () => onlinkblockadded,
  })

  function activateToolbarSync(): void {
    if (!ready || readOnly || schemaBlocked || !writableSession) return
    if (!(compact || inlineOnly) || toolbarRequested) return
    try {
      flushSync(() => {
        toolbarRequested = true
      })
    } catch {
      toolbarRequested = true
    }
  }

  const bubbleMenu = createEditorBubbleMenuController({
    getEditor: () => editor,
    getToolbarElement: () => toolbarElement,
    isLocked,
    isCompactOrInline: () => compact || inlineOnly,
    isToolbarRequested: () => toolbarRequested,
    activateToolbarSync,
    releaseToolbar: () => {
      toolbarRequested = false
    },
    isAnyPopoverOpen: () => linkOpen || colorOpen || alignOpen,
    isAnyPickerOpen: () => pickers.isAnyOpen(),
    isBoundUnitRemoved: () => boundUnitRemoved,
    bumpRevision: () => {
      revision += 1
    },
  })

  /** Move the caret into a virtual section, keeping the visual column. */
  export function focusSection(
    id: string,
    atEnd = false,
    columnX: number | null = null,
  ): boolean {
    return flowSync.focusSection(id, atEnd, columnX)
  }

  function isActive(name: string): boolean {
    revision
    return editor?.isActive(name) ?? false
  }

  function isHeading(level: number): boolean {
    revision
    return editor?.isActive(HEADING_NODE, { level }) ?? false
  }

  function currentColor(): string {
    revision
    const color = editor?.getAttributes(COLOR_MARK)[COLOR_VALUE_ATTR]
    return typeof color === 'string' ? color : ''
  }

  function canUndo(): boolean {
    revision
    const can = editor?.can() as { undo?: () => boolean } | undefined
    return typeof can?.undo === 'function' ? can.undo() : false
  }

  function canRedo(): boolean {
    revision
    const can = editor?.can() as { redo?: () => boolean } | undefined
    return typeof can?.redo === 'function' ? can.redo() : false
  }

  const toolbarCanUndo = $derived(canUndo())
  const toolbarCanRedo = $derived(canRedo())

  function run(action: (current: Editor) => void): void {
    if (!editor) return
    action(editor)
    if (bubbleMenu.isAttached()) revision += 1
  }

  function focusInput(node: HTMLInputElement): void {
    node.focus()
    node.select()
  }

  function setTextColor(value: string): void {
    run((current) => current.chain().focus().setColor(value).run())
    colorOpen = false
  }

  function resetTextColor(): void {
    run((current) => current.chain().focus().unsetColor().run())
    colorOpen = false
  }

  /** FR-EDITOR-045: the alignment of the selection's first paragraph. */
  function currentTextAlign(): TextAlignChoice {
    revision
    return editor ? selectionTextAlign(editor.state) : 'left'
  }

  /** FR-EDITOR-045: open toolbar sub-popovers above unless near top edge. */
  function shouldOpenToolbarPopoverBelow(minSpaceAbove: number): boolean {
    const rect = toolbarElement?.getBoundingClientRect()
    return rect !== undefined && rect.top < minSpaceAbove
  }

  /** FR-EDITOR-045: align what the selection touches and close the menu. */
  function applyTextAlign(value: TextAlignChoice): void {
    run((current) => current.chain().focus().setTextAlign(value).run())
    alignOpen = false
  }

  function openLinkEditor(): void {
    if (!editor || isLocked()) return
    activateToolbarSync()
    const current = editor
    const { state } = current
    const linkType = state.schema.marks[LINK_MARK]
    const href = current.getAttributes(LINK_MARK).href
    let from = state.selection.from
    let to = state.selection.to
    if (linkType && current.isActive(LINK_MARK)) {
      const range = getMarkRange(state.doc.resolve(from), linkType)
      if (range) {
        from = range.from
        to = range.to
      }
    }
    linkLabel = state.doc.textBetween(from, to, ' ')
    linkUrl = typeof href === 'string' ? href : ''
    linkBelow = shouldOpenToolbarPopoverBelow(190)
    linkOpen = true
    colorOpen = false
    alignOpen = false
  }

  function applyLink(): void {
    if (!editor || !isValidLinkInput(linkUrl)) return
    const href = normalizeLinkHref(linkUrl)
    const linkType = editor.state.schema.marks[LINK_MARK]
    if (href === '' || !linkType) return
    const current = editor
    const { state } = current
    let from = state.selection.from
    let to = state.selection.to
    if (current.isActive(LINK_MARK)) {
      const range = getMarkRange(state.doc.resolve(from), linkType)
      if (range) {
        from = range.from
        to = range.to
      }
    }
    const selected = state.doc.textBetween(from, to, ' ')
    const label = linkLabel.trim() || selected || linkUrl.trim() || href
    const mark = linkType.create({ href })
    const transaction = state.tr
    if (selected !== label) {
      transaction.insertText(label, from, to)
      transaction.addMark(from, from + label.length, mark)
    } else {
      transaction.addMark(from, to, mark)
    }
    current.view.dispatch(transaction.scrollIntoView())
    current.commands.focus()
    if (bubbleMenu.isAttached()) revision += 1
    linkOpen = false
  }

  function removeLink(): void {
    run((current) => current.chain().focus().unsetLink().run())
    linkOpen = false
  }

  /**
   * FR-LINK-046, FR-EDITOR-063: the popup beside the link of the page's text
   * the mouse is over, with where it goes on screen. `linkPopupAnchor` is the
   * link's element, read again when a choice is made.
   */
  let linkPopup = $state<{
    left: number
    top: number
    href: string
    canPreview: boolean
  } | null>(null)
  let linkPopupAnchor: HTMLAnchorElement | null = null
  let linkPopupTimer: ReturnType<typeof setTimeout> | null = null
  let linkPopupSuppressedAt: { x: number; y: number } | null = null
  let lastEditorPointer: { x: number; y: number } | null = null

  function trackEditorPointer(event: PointerEvent): void {
    lastEditorPointer = { x: event.clientX, y: event.clientY }
    if (
      linkPopupSuppressedAt &&
      Math.hypot(
        event.clientX - linkPopupSuppressedAt.x,
        event.clientY - linkPopupSuppressedAt.y,
      ) >= 2
    ) {
      linkPopupSuppressedAt = null
    }
  }

  function suppressLinkPopupAfterEdit(): void {
    hideLinkPopup()
    if (lastEditorPointer) {
      linkPopupSuppressedAt = { ...lastEditorPointer }
    }
  }

  /**
   * FR-EDITOR-063: find the ProseMirror mark range for any safe editable link
   * so Edit link and Remove link work on every inline link.
   */
  function linkRangeAt(
    anchor: HTMLAnchorElement,
  ): { from: number; to: number; href: string } | null {
    if (!editor || readOnly || !editor.view.editable) return null
    const { state } = editor
    const linkType = state.schema.marks[LINK_MARK]
    if (!linkType || !anchor.isConnected) return null
    let position: number
    try {
      position = editor.view.posAtDOM(anchor, 0)
    } catch {
      return null
    }
    const range = getMarkRange(state.doc.resolve(position), linkType)
    const rawHref = anchor.getAttribute('href')?.trim() ?? ''
    if (!range || rawHref === '' || !safeLinkHref(rawHref)) return null
    return { from: range.from, to: range.to, href: rawHref }
  }

  /**
   * FR-LINK-046: the link of the page's text whose element is `anchor`, when
   * a block can be made of it, as for the link editor (FR-LINK-021).
   */
  function previewableLinkAt(
    anchor: HTMLAnchorElement,
  ): { from: number; to: number; href: string } | null {
    if (!onlinkblockadded || !editor || readOnly || !editor.view.editable) {
      return null
    }
    const { state } = editor
    const linkType = state.schema.marks[LINK_MARK]
    if (!linkType || !anchor.isConnected) return null
    let position: number
    try {
      position = editor.view.posAtDOM(anchor, 0)
    } catch {
      return null
    }
    const range = getMarkRange(state.doc.resolve(position), linkType)
    const href = linkHref(anchor.getAttribute('href'))
    if (!range || !href || !clipboard.linkBlockPlace(range.from, range.to)) {
      return null
    }
    return { from: range.from, to: range.to, href }
  }

  function keepLinkPopup(): void {
    if (linkPopupTimer) clearTimeout(linkPopupTimer)
    linkPopupTimer = null
  }

  function hideLinkPopup(): void {
    keepLinkPopup()
    linkPopup = null
    linkPopupAnchor = null
  }

  /** The pointer left the link or the popup; it may be on its way between. */
  function leaveLinkPopup(): void {
    keepLinkPopup()
    linkPopupTimer = setTimeout(hideLinkPopup, 250)
  }

  /** FR-LINK-046, FR-EDITOR-063: a mouse over an editable link shows the popup. */
  function enterLink(event: PointerEvent): void {
    if (event.pointerType !== 'mouse' || !(event.target instanceof Element)) {
      return
    }
    // Like the formatting toolbar, nothing shows while a selection is being
    // made: a button held down, or Shift.
    if (
      event.buttons !== 0 ||
      event.shiftKey ||
      bubbleMenu.isPointerOrShiftDown()
    ) {
      return
    }
    if (linkPopupSuppressedAt) {
      const moved =
        (event.clientX === 0 && event.clientY === 0) ||
        Math.hypot(
          event.clientX - linkPopupSuppressedAt.x,
          event.clientY - linkPopupSuppressedAt.y,
        ) >= 2
      if (!moved) return
      linkPopupSuppressedAt = null
    }
    const anchor = event.target.closest('a')
    if (
      !(anchor instanceof HTMLAnchorElement) ||
      !editorElement?.contains(anchor)
    ) {
      return
    }
    const previewable = previewableLinkAt(anchor)
    const link = previewable ?? linkRangeAt(anchor)
    if (!link) return
    keepLinkPopup()
    // Below the link's last line, its end edge at the link's end (the
    // popup's own CSS moves it back by its width).
    const lines = anchor.getClientRects()
    const end = lines[lines.length - 1] ?? anchor.getBoundingClientRect()
    linkPopupAnchor = anchor
    linkPopup = {
      left: Math.max(144, Math.min(end.right, window.innerWidth - 8)),
      top: end.bottom + 8,
      href: link.href,
      canPreview: previewable !== null,
    }
  }

  /** FR-EDITOR-063: select the hovered link and open the inline link editor. */
  function editFromLinkPopup(): void {
    const anchor = linkPopupAnchor
    hideLinkPopup()
    if (!anchor || !editor || readOnly) return
    const range = linkRangeAt(anchor)
    if (!range) return
    editor
      .chain()
      .focus()
      .setTextSelection({ from: range.from, to: range.to })
      .run()
    openLinkEditor()
  }

  /** FR-EDITOR-063: unlink the hovered link in place while keeping its text. */
  function unlinkFromLinkPopup(): void {
    const anchor = linkPopupAnchor
    hideLinkPopup()
    if (!anchor || !editor || readOnly) return
    const range = linkRangeAt(anchor)
    const linkType = editor.state.schema.marks[LINK_MARK]
    if (!range || !linkType) return
    editor.view.dispatch(
      editor.state.tr.removeMark(range.from, range.to, linkType),
    )
    editor.commands.focus()
    if (bubbleMenu.isAttached()) revision += 1
  }

  function leaveLink(event: PointerEvent): void {
    if (!linkPopupAnchor || !(event.target instanceof Element)) return
    if (event.target.closest('a') !== linkPopupAnchor) return
    const next = event.relatedTarget
    if (next instanceof globalThis.Node && linkPopupAnchor.contains(next)) {
      return
    }
    leaveLinkPopup()
  }

  /**
   * FR-LINK-051: the action sheet of the link of the page's text a finger
   * held, with that link's element, read again when a choice is made.
   */
  let linkSheet = $state<{ anchor: HTMLAnchorElement; href: string } | null>(
    null,
  )

  /** FR-LINK-051: a held link the link editor could turn into a block. */
  function heldLink(target: Element): HTMLAnchorElement | null {
    const anchor = target.closest('a')
    if (
      !(anchor instanceof HTMLAnchorElement) ||
      !editorElement?.contains(anchor)
    ) {
      return null
    }
    // A link block's card has its own sheet (FR-LINK-050).
    if (anchor.closest('[data-section-widget-frame], .link-card')) return null
    return previewableLinkAt(anchor) ? anchor : null
  }

  /** FR-LINK-053: a card choice of the sheet makes a block of its link. */
  function chooseFromLinkSheet(
    anchor: HTMLAnchorElement,
    choice: LinkShownAs,
  ): void {
    if (choice === 'link') return
    showLinkPreview(choice, previewableLinkAt(anchor))
  }

  /** FR-LINK-046: a card choice of the popup makes a block of its link. */
  function chooseFromLinkPopup(choice: LinkShownAs): void {
    const anchor = linkPopupAnchor
    hideLinkPopup()
    if (choice === 'link' || !anchor) return
    showLinkPreview(choice, previewableLinkAt(anchor))
  }

  /**
   * FR-LINK-021: the link the caret is in, when the link editor can make a
   * block of it: an `http` or `https` link in a paragraph of the page's text.
   */
  function linkToPreview(): { from: number; to: number; href: string } | null {
    revision
    if (!onlinkblockadded || !editor?.isActive(LINK_MARK)) return null
    const { state } = editor
    const linkType = state.schema.marks[LINK_MARK]
    if (!linkType) return null
    const range = getMarkRange(state.doc.resolve(state.selection.from), linkType)
    const href = linkHref(editor.getAttributes(LINK_MARK).href)
    if (!range || !href || !clipboard.linkBlockPlace(range.from, range.to)) {
      return null
    }
    return { from: range.from, to: range.to, href }
  }

  /**
   * FR-LINK-021, FR-LINK-042: a card choice of the link editor, or of the
   * popup beside a link (FR-LINK-046), makes a block of the link in that
   * layout.
   */
  function showLinkPreview(
    layout: LinkCardLayout,
    link: { from: number; to: number; href: string } | null = linkToPreview(),
  ): void {
    if (!link || !onlinkblockadded) return
    const placed = clipboard.placeLinkBlock(
      link.from,
      link.to,
      link.href,
      layout,
    )
    if (!placed) return
    pickers.clearCommandUndo()
    linkOpen = false
    editor?.commands.focus()
    if (bubbleMenu.isAttached()) revision += 1
    onlinkblockadded(placed.id, placed.replaced)
  }

  function mountEditor(host: HTMLDivElement, writable: boolean): () => void {
    // FR-EDITOR-048: check the shared text against this build's schema
    // before binding to it, and on every change after. The observer is
    // registered before the binding's, so the editor is blocked before the
    // binding renders a change it could not write back intact.
    // DR-0068 5d-1: a label's `doc` is bound in place of a root, and only
    // what it holds is checked, never the element itself.
    const sharedText = collaboration
      ? (collaboration.fragment ??
        collaboration.doc.getXmlFragment(richTextRoot(collaboration.section)))
      : null
    const sharedSchema = sharedText
      ? getSchema(
          editorSchemaExtensions({
            flow: flowMode,
            sectionWidgets: !!sectionContext,
          }),
        )
      : null
    const sharedMisfit = (
      type: Y.XmlFragment | Y.XmlText,
      schema: Schema,
    ): string | null =>
      type === sharedText
        ? richTextContentMisfit(type, schema)
        : richTextMisfit(type, schema)
    const checkSharedText: Parameters<Y.XmlFragment['observeDeep']>[0] = (
      events,
    ) => {
      if (boundUnitRemoved || schemaBlocked || !sharedSchema) return
      for (const event of events) {
        const target: unknown = event.target
        if (
          (target instanceof Y.XmlFragment || target instanceof Y.XmlText) &&
          sharedMisfit(target, sharedSchema) !== null
        ) {
          blockUnknownSchema()
          return
        }
      }
    }
    if (sharedText && sharedSchema && sharedMisfit(sharedText, sharedSchema)) {
      blockUnknownSchema()
    }
    sharedText?.observeDeep(checkSharedText)
    // FR-CHECK-082: seen before any observer, the binding's among them,
    // reacts to the removal.
    const boundUnit = collaboration?.fragment ?? null
    const watchBoundUnit = () => {
      if (boundUnit && !boundUnitRemoved && unitRemoved(boundUnit)) {
        boundUnitRemoved = true
      }
    }
    if (boundUnit) collaboration?.doc.on('beforeObserverCalls', watchBoundUnit)
    // FR-EDITOR-067: omit editing-only extensions (`Dropcursor`, `ListKeymap`,
    // `UndoRedo`, `Placeholder`, `OpaqueInlineMarks`, `ImageDropPreview`, link
    // autolink/paste plugins, input/paste rules) when mounted read-only while
    // keeping the full rendering schema and collaboration sync intact.
    const schemaExtensions = editorSchemaExtensions({
      flow: flowMode,
      sectionWidgets: !!sectionContext,
      undoRedo: !collaboration && writable,
      nodes: {
        documentReference: DocumentReference,
        userMention: UserMention,
        flowSection: FlowSectionNode.configure({ context: sectionContext }),
        sectionWidget: SectionWidgetNode.configure({
          context: sectionContext,
        }),
      },
    }).flatMap((ext) => {
      if (writable) return [ext]
      if (ext.name === 'listKeymap') return []
      if (ext.name === 'starterKit') {
        return [ext.configure({ dropcursor: false, listKeymap: false })]
      }
      if (ext.name === LINK_MARK) {
        return [ext.configure({ autolink: false, linkOnPaste: false })]
      }
      return [ext]
    })
    editor = new Editor({
      element: host,
      editable: !isLocked(),
      enableInputRules: writable,
      enablePasteRules: writable,
      extensions: [
        ...(collaboration ? [SchemaBlockGuard] : []),
        ...(collaboration?.fragment ? [BoundUnitGuard] : []),
        // FR-WS-016: the schema comes from one list, which
        // `schemaFingerprint.ts` describes.
        ...schemaExtensions,
        HardBreakFill,
        ...(writable ? [OpaqueInlineMarks] : []),
        // FR-IMAGE-050: the page shows where dragged image files would go.
        ...(writable && flowMode
          ? [
              ImageDropPreviewExtension.configure({
                emptyBlock: emptyTextSection,
              }),
            ]
          : []),
        ...(writable
          ? [
              Placeholder.configure({
                placeholder: ({ node }) =>
                  flowMode && node.type.name === HEADING_NODE
                    ? 'Heading'
                    : placeholder,
              }),
            ]
          : []),
        ...(collaboration
          ? [
              Collaboration.configure({
                // DR-0068 5d-1: a label binds its `doc` element, making no
                // root; any other text binds its section's root.
                ...(collaboration.fragment
                  ? { fragment: collaboration.fragment }
                  : {
                      document: collaboration.doc,
                      // NFR-RELIABILITY-025: rich text lives in `text:` roots.
                      field: richTextRoot(collaboration.section),
                    }),
                // FR-EDITOR-048: content the schema cannot represent is
                // reported instead of deleted, and the binding stops writing.
                // The binding also reports known content arranged as the
                // schema refuses; the editor stops the same way, and says
                // what it knows of the reason.
                ySyncOptions: {
                  onInvalidContent: () => {
                    if (boundUnitRemoved) return
                    blockUnknownSchema(
                      !sharedText ||
                        !sharedSchema ||
                        sharedMisfit(sharedText, sharedSchema) !== null,
                    )
                  },
                },
                // DR-0068 (c): an undo keeps a paragraph that still holds
                // text, under the format's name (y-tiptap names Tiptap's).
                yUndoOptions: { protectedNodes: new Set([PARAGRAPH_NODE]) },
              }),
              collaborationCaret(collaboration, flowMode),
            ]
          : []),
      ],
      content: collaboration
        ? ''
        : flowMode
          ? flowDocumentJSON(flowSections ?? [], flowContentExtensions())
          : (doc ?? normalizeRichText(value)),
      editorProps: {
        /**
         * FR-SECTION-152: reveal ProseMirror's selection inside `.main` below
         * the overlaying `.topbar` (and any nested scroller) synchronously
         * instead of ProseMirror's default 5px margin against y = 0.
         */
        handleScrollToSelection: (view) => {
          try {
            const { selection } = view.state
            if (selection instanceof NodeSelection) {
              const dom = view.nodeDOM(selection.from)
              if (!(dom instanceof HTMLElement)) return false
              revealRectInView(dom, dom.getBoundingClientRect())
              return true
            }
            const rect = view.coordsAtPos(selection.head)
            const domNode = view.domAtPos(selection.head).node
            const anchor =
              domNode instanceof Element
                ? domNode
                : (domNode.parentElement ?? view.dom)
            revealRectInView(anchor, rect)
            return true
          } catch {
            return false
          }
        },
        /**
         * Opaque sections host their own editors. A caret inside one is not a
         * position in this document, so keep this editor's selection instead of
         * letting ProseMirror map it to the atom and overwrite the nested
         * editor's caret (or its focus) with a node selection.
         */
        adjustSelectionFromDOM: (view, selection) => {
          if (!sectionContext || selection.$from.doc !== view.state.doc) {
            return selection
          }
          // FR-EDITOR-031: this selection comes from a press on this editor's
          // own text, not from the DOM. Firefox leaves the DOM selection in
          // the field that just lost focus, which is no reason to refuse it.
          if (pointerPlacingSelection) return selection
          const domSelection = window.getSelection()
          if (!domSelection || domSelection.rangeCount === 0) {
            return selection
          }
          const range = domSelection.getRangeAt(0)
          const insideOpaqueEditor = (
            node: globalThis.Node | null,
          ): boolean => {
            const element =
              node instanceof Element ? node : (node?.parentElement ?? null)
            const editorNode = element?.closest('.rich-text-content')
            if (!editorNode || editorNode === view.dom) return false
            return editorNode.closest('[data-section-widget-frame]') !== null
          }
          if (
            insideOpaqueEditor(range.startContainer) ||
            insideOpaqueEditor(range.endContainer)
          ) {
            return view.state.selection
          }
          return selection
        },
        handleClick: (view, position, event) => {
          if (!flowMode || !view.editable) return false
          const isValidGap = (
            GapCursor as unknown as {
              valid: (position: ResolvedPos) => boolean
            }
          ).valid(view.state.doc.resolve(position))
          if (!isValidGap) return false
          // A click in the gap between two isolated sections would otherwise
          // leave ProseMirror's gap cursor (the black horizontal line). Use the
          // browser's nearest caret instead, so clicking there behaves like
          // clicking the adjacent line.
          return selectFlowCaretAtPoint(view, event)
        },
        clipboardTextSerializer: (slice) =>
          clipboardTextFromSlice(
            slice,
            (userId, label) =>
              users.find((user) => user.id === userId)?.username || label,
          ),
        handleDOMEvents: {
          // FR-CHECK-102, FR-SECTION-139: ProseMirror hands keys to
          // `handleKeyDown` only while editable, and browsers move no caret in
          // read-only text. Move a read-only caret through views and read-only
          // checklist labels, and leave at their edges.
          keydown: (view, event) => {
            if (view.editable || !onNavigateSection) return false
            if (!isReadOnlyField(view.dom)) return false
            return moveReadOnlyCaret(view.dom, event, (direction, axis) =>
              onNavigateSection(direction, undefined, axis),
            )
          },
          mousedown: (view, event) => {
            const target = event.target
            if (
              target instanceof Element &&
              target.closest('.rich-text-content') === view.dom
            ) {
              // Covers ProseMirror's own handler, which runs right after this
              // one in the same listener.
              pointerPlacingSelection = true
              queueMicrotask(() => {
                pointerPlacingSelection = false
              })
            }
            // Read-only sections share one native selection with the rest of
            // the page. ProseMirror's mousedown handler prevents the browser's
            // selection and clamps drags to this editor, which stopped readers
            // from selecting text across references, headings, and neighboring
            // sections. Let the browser own selection there; ProseMirror still
            // syncs it back from selectionchange for awareness.
            const native =
              readOnly ||
              nativeSelection ||
              Boolean(view.dom.closest('[data-selection-bridge]'))
            // FR-EDITOR-030: with its own mousedown handler skipped, the
            // editor learns the clicked position only from a later selection
            // change. Firefox places the caret before it focuses the editor,
            // so no change follows, and the editor then writes its previous
            // selection back over the click. Hand it the position first.
            if (native && !readOnly) {
              setTimeout(() => adoptNativeSelection(view), 0)
            }
            return native
          },
          // Reorder drags from checklists and tables move their source item;
          // they must never insert their payload as text here. Refuse to mark
          // the editor as a drop target on dragover, but still claim the drop.
          dragover: (_view, event) =>
            isInternalDrag(event.dataTransfer ?? null),
          drop: (_view, event) => suppressInternalDrag(event as DragEvent),
          // FR-SECTION-066: undo and redo the browser starts itself (its Edit
          // menu) would only take back its own edits of the editable text.
          // They walk the page's history, as the shortcuts do.
          beforeinput: (view, event) => {
            const { inputType } = event as InputEvent
            if (inputType !== 'historyUndo' && inputType !== 'historyRedo') {
              return false
            }
            event.preventDefault()
            if (!view.editable) return true
            const direction = inputType === 'historyUndo' ? 'undo' : 'redo'
            if (pageUndoTimeline.can(direction)) {
              void pageUndoTimeline.step(direction)
            } else {
              stepOwnHistory(direction)
            }
            return true
          },
        },
        handleDrop: (view, event, _slice, moved) =>
          clipboard.handleDrop(view, event, moved),
        handlePaste: (view, event, slice) =>
          clipboard.handlePaste(view, event, slice),
        handleTextInput: (view, from, to, text) =>
          flowSync.replaceSelectionAcrossSections(view, from, to, text),
        handleKeyDown: (view, event) => {
          // A nested editor (checklist label, table cell) inside an opaque page
          // section owns its keys. This outer view must not also interpret the
          // event, or one ArrowDown would move twice.
          const keyTarget = event.target
          if (keyTarget instanceof Element) {
            const owningEditor = keyTarget.closest('.rich-text-content')
            if (owningEditor && owningEditor !== view.dom) return false
          }
          const undoShortcut =
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === 'z'
          if (pickers.handleCommandUndoKeyDown(event, undoShortcut)) {
            return true
          }
          if (flowSync.handleCoveredSectionsUndoKeyDown(event, undoShortcut)) {
            return true
          }
          const redoShortcut =
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            ((event.shiftKey && event.key.toLowerCase() === 'z') ||
              (!event.shiftKey && event.key.toLowerCase() === 'y'))
          if ((undoShortcut || redoShortcut) && view.editable) {
            const direction = undoShortcut ? 'undo' : 'redo'
            if (pageUndoTimeline.can(direction)) {
              // FR-SECTION-051: the newest change may belong to another editor
              // or to the page history, not to the field that has focus.
              event.preventDefault()
              void pageUndoTimeline.step(direction)
              return true
            }
          }
          if (undoShortcut && view.editable && !canUndo()) {
            // An exhausted ProseMirror history must not fall back to native
            // undo of the temporarily editable selection-bridge DOM.
            event.preventDefault()
          }
          if (
            (event.key === 'Backspace' || event.key === 'Delete') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !pickers.isAnyOpen() &&
            flowSync.selectionCoversBlock(view.state) &&
            flowSync.deleteSelectionAcrossBlocks(
              view,
              view.state.selection.from,
              view.state.selection.to,
            )
          ) {
            // FR-SECTION-058. This runs before the guard below: a selection
            // that takes whole blocks is removed with the references in it,
            // as a cut removes it.
            event.preventDefault()
            return true
          }
          if (
            !pickerState.referenceOpen &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            selectionTouchesReference(view.state) &&
            (event.key.length === 1 ||
              event.key === 'Backspace' ||
              event.key === 'Delete' ||
              event.key === 'Enter')
          ) {
            event.preventDefault()
            return true
          }
          if (
            (event.key === 'Backspace' || event.key === 'Delete') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection instanceof TextSelection &&
            flowSync.replaceSelectionAcrossSections(
              view,
              view.state.selection.from,
              view.state.selection.to,
              '',
            )
          ) {
            event.preventDefault()
            return true
          }
          if (pickers.handlePickerKeyDown(event)) return true
          if (
            event.key === 'Escape' &&
            !event.isComposing &&
            event.keyCode !== 229
          ) {
            if (linkOpen || colorOpen || alignOpen) {
              event.preventDefault()
              event.stopPropagation()
              linkOpen = false
              colorOpen = false
              alignOpen = false
              return true
            }
            if (onEscape) {
              // FR-COMMENT-021: let host forms cancel on Escape without
              // ProseMirror's baseKeymap (`selectParentNode`) swallowing it.
              event.preventDefault()
              event.stopPropagation()
              onEscape()
              return true
            }
          }
          if (flowSync.handleArrowNavigation(view, event)) return true
          if (
            !flowMode &&
            !readOnly &&
            onBackspaceEmpty &&
            event.key === 'Backspace' &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.isComposing &&
            view.state.selection.empty &&
            isRichTextEmpty(editor?.getHTML() ?? '') &&
            onBackspaceEmpty()
          ) {
            event.preventDefault()
            return true
          }
          if (
            flowMode &&
            !readOnly &&
            (event.key === 'Backspace' || event.key === 'ArrowLeft') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection.empty &&
            flowSync.focusBlockEndBefore(view, event.key === 'Backspace')
          ) {
            event.preventDefault()
            return true
          }
          if (
            flowMode &&
            !readOnly &&
            (event.key === 'Delete' || event.key === 'ArrowRight') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection.empty &&
            flowSync.focusBlockStartAfter(view, event.key === 'Delete')
          ) {
            event.preventDefault()
            return true
          }
          if (flowSync.handleBackspaceEmptySection(view, event)) return true
          if (flowSync.handleEnterAtEnd(view, event, singleLine)) return true
          if (singleLine && event.key === 'Enter' && !event.shiftKey) {
            // An Enter that confirms an IME composition is the IME's, never
            // the field's (`isComposing`, and Safari's 229 after its
            // `compositionend`): nothing is taken from it.
            if (event.isComposing || event.keyCode === 229) return false
            event.preventDefault()
            const html = editor?.getHTML() ?? view.dom.innerHTML
            const outcome = onEnter?.(html)
            if (outcome === 'keep') return true
            if (outcome === 'clear') {
              editor?.commands.clearContent(true)
              return true
            }
            view.dom.blur()
            return true
          }
          return false
        },
        attributes: () => ({
          class: 'rich-text-content',
          ...(flowMode ? { 'data-flow-editor': '' } : {}),
          role: 'textbox',
          'aria-label': ariaLabel,
          'aria-multiline': singleLine ? 'false' : 'true',
          spellcheck: 'true',
          // FR-EDITOR-048: the lasting note says why it cannot be edited.
          ...(schemaBlocked ? { 'aria-describedby': schemaNoteId } : {}),
        }),
      },
      onUpdate: ({ editor: current, transaction }) => {
        const yChange = transaction.getMeta(ySyncPluginKey) as
          | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
          | undefined
        if (yChange?.isChangeOrigin && !yChange.isUndoRedoOperation) {
          // Remote Yjs changes must not open a suggestion popup, schedule a
          // page save, or echo the remote value back through the parent.
          reportReferences()
          decorateReferenceLabels(
            editor,
            ready,
            referenceValues,
            storedReferenceLabels,
          )
          decorateUserMentionLabels(editor, ready, users)
          return
        }
        // FR-EDITOR-048: a blocked editor shows only part of the text, so
        // it never reports that part as the page's content.
        if (!syncing && !schemaBlocked) {
          if (transaction.docChanged && current.isFocused) {
            editedSinceFocus = true
          }
          if (flowMode) flowSync.emitFlowSections()
          else onchange?.(current.getHTML())
        }
        // Suggestion triggers must not fire while read-only or composing.
        if (!isLocked() && !current.view.composing) {
          pickers.detectTriggers(current)
        }
        reportReferences()
        decorateReferenceLabels(
          editor,
          ready,
          referenceValues,
          storedReferenceLabels,
        )
      },
      onSelectionUpdate: ({ editor: current }) => {
        if (isLocked() || syncing) return
        if (current.state.selection.empty) {
          colorOpen = false
          alignOpen = false
          linkOpen = false
        }
        pickers.syncOpenPickersOnSelectionUpdate(current)
        if (flowMode) flowSync.trackFlowSectionFocus(current)
      },
      onFocus: ({ editor: current }) => {
        editedSinceFocus = false
        flowSync.setLastSelectionSection(
          flowMode
            ? sectionIdAt(current.state.doc, current.state.selection.from)
            : null,
        )
        if (!isLocked()) activateToolbarSync()
        onfocus?.()
      },
      onBlur: ({ editor: current, event }) => {
        flowSync.flushPendingFlowOnBlur()
        // FR-EDITOR-021: a refresh that arrived while the writer was typing
        // must not replace what they typed; the blur below reports their text.
        if (
          pendingExternalValue !== null &&
          !editedSinceFocus &&
          pendingExternalValue !== current.getHTML()
        ) {
          syncing = true
          current
            .chain()
            .setMeta('addToHistory', false)
            .setContent(pendingExternalValue, { emitUpdate: false })
            .run()
          syncing = false
          reportReferences()
        }
        pendingExternalValue = null
        // FR-EDITOR-048: a blocked editor shows part of the text; reporting
        // that as the content would have its owner save or remove blocks.
        if (!schemaBlocked) {
          if (flowMode) {
            const sections = flowSync.emitFlowSections()
            onFlowBlur?.(sections)
          }
          onblur?.(current.getHTML())
        }
        // FR-EDITOR-072: Tiptap reports a blur before `focus` reaches an input
        // inside the floating picker (`relatedTarget` already names it while
        // `document.activeElement` is still `document.body`). Keep pickers open
        // while focus stays within the editor root.
        if (!isLocked()) {
          const related = event?.relatedTarget
          if (related instanceof Node && rootElement?.contains(related)) {
            return
          }
          queueMicrotask(() => {
            const active = document.activeElement
            if (active instanceof Node && rootElement?.contains(active)) return
            pickers.closeAllPickers()
          })
          bubbleMenu.scheduleToolbarRelease()
        }
      },
      onTransaction: ({ editor: current, transaction }) => {
        if (
          writable &&
          !isLocked() &&
          (transaction.docChanged ||
            transaction.getMeta('history$') !== undefined ||
            transaction.getMeta(yUndoPluginKey) !== undefined)
        ) {
          trackHistory(current)
        }
        // A blur can dispatch a transaction while Svelte is rendering. Defer
        // the revision bump so toolbar reactivity never mutates state inside a
        // derived or template update, and skip it completely while the toolbar
        // is hidden or unmounted.
        if (!syncing) bubbleMenu.scheduleRevisionBump()
      },
    })
    let atomPointerDown: {
      x: number
      y: number
      atom: Element | null
    } | null = null
    const recordAtomPointerDown = (event: PointerEvent) => {
      const target = event.target
      atomPointerDown = {
        x: event.clientX,
        y: event.clientY,
        atom:
          target instanceof Element
            ? target.closest('[data-user-id], [data-doc-ref]')
            : null,
      }
    }
    const openLink = (event: MouseEvent) => {
      const target = event.target
      const down = atomPointerDown
      atomPointerDown = null
      if (
        !(target instanceof Element) ||
        !editor ||
        !ownsDOMPosition(target, editor.view.dom)
      ) {
        return
      }
      const currentSelection = window.getSelection()
      const mention = target.closest('[data-user-id]')
      const reference = target.closest('[data-doc-ref]')
      const atom = mention ?? reference
      if (atom) {
        // FR-EDITOR-060: clicking an inline atom in editable prose creates a
        // non-collapsed NodeSelection before `click` fires. Only treat real
        // pointer drags or multi-node selections as non-navigation selections.
        const clickedAtomDirectly =
          down !== null &&
          down.atom === atom &&
          Math.hypot(event.clientX - down.x, event.clientY - down.y) <= 5
        const dragged =
          down !== null &&
          ((down.atom !== null && down.atom !== atom) ||
            Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5)
        if (
          dragged ||
          !selectionCoversOnlyAtom(
            editor,
            currentSelection,
            atom,
            clickedAtomDirectly,
          )
        ) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
      } else if (
        // A click that ends a text-selection drag is not a navigation request.
        currentSelection &&
        currentSelection.rangeCount > 0 &&
        !currentSelection.isCollapsed
      ) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (
        mention &&
        editorElement?.contains(mention) &&
        onOpenUser &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        const userId = mention.getAttribute('data-user-id') ?? ''
        if (isUserId(userId)) {
          event.preventDefault()
          event.stopPropagation()
          onOpenUser(userId)
          return
        }
      }
      if (reference && editorElement?.contains(reference) && editor) {
        const rawDocId = reference.getAttribute('data-doc-ref') ?? ''
        const docId = isDocumentId(rawDocId) ? rawDocId : null
        if (docId && onOpenReference) {
          event.preventDefault()
          event.stopPropagation()
          onOpenReference(
            docId,
            reference.getAttribute('data-doc-section') || null,
            reference.getAttribute('data-doc-property') || null,
          )
          return
        }
        if (readOnly) return
        const current = editor
        const nodeType = current.state.schema.nodes[REF_NODE]
        if (nodeType) {
          const position = current.view.posAtDOM(reference, 0)
          const candidate = current.state.doc.nodeAt(position)
          const start = candidate?.type === nodeType ? position : position - 1
          const node =
            candidate?.type === nodeType
              ? candidate
              : current.state.doc.nodeAt(start)
          if (node?.type === nodeType) {
            event.preventDefault()
            const range = { from: start, to: start + node.nodeSize }
            current.chain().focus().setNodeSelection(start).run()
            pickers.openReferenceEditor(
              reference as HTMLElement,
              range,
              event.clientX,
              event.clientY,
            )
            return
          }
        }
      }
      const anchor = target?.closest('a')
      if (!anchor || !editorElement?.contains(anchor)) return
      const href = anchor.getAttribute('href')
      if (!href) return
      event.preventDefault()
      if (!safeLinkHref(href)) return
      window.open(
        href,
        anchor.getAttribute('target') || '_blank',
        'noopener,noreferrer',
      )
    }
    // The page puts the caret in this editor (`PLACE_CARET_EVENT`). A point
    // in an editor nested in this one's content, or in an opaque block of
    // it, is not one of this editor's.
    const placeCaret = (event: Event): void => {
      const view = editor?.view
      const detail = (event as CustomEvent<Partial<PlaceCaretDetail>>).detail
      if (!view || !detail?.node || typeof detail.offset !== 'number') return
      const element =
        detail.node instanceof Element ? detail.node : detail.node.parentElement
      if (element?.closest('.rich-text-content') !== view.dom) return
      const frame = element.closest('[data-section-widget-frame]')
      if (frame && view.dom.contains(frame)) return
      // FR-SECTION-139, FR-CHECK-102: a read-only field holds a caret too.
      if (!view.editable && !isReadOnlyField(view.dom)) return
      // FR-SECTION-146: restore an inline atom NodeSelection (mention or
      // document reference) without collapsing it to a text caret.
      if (detail.selectNode && detail.node instanceof HTMLElement) {
        try {
          const pos = view.posAtDOM(detail.node, 0)
          const atomPos = view.state.doc.nodeAt(pos)?.isAtom
            ? pos
            : pos > 0 && view.state.doc.nodeAt(pos - 1)?.isAtom
              ? pos - 1
              : -1
          if (atomPos >= 0) {
            focusViewSelection(
              view,
              NodeSelection.create(view.state.doc, atomPos),
            )
            event.stopPropagation()
            detail.placed = true
          }
        } catch {
          // Ignore disconnected or non-ProseMirror nodes.
        }
        return
      }
      const range = document.createRange()
      try {
        range.setStart(detail.node, detail.offset)
      } catch {
        return
      }
      range.collapse(true)
      if (!clipboard.selectionHandle(view).focusRange(range)) return
      event.stopPropagation()
      detail.placed = true
    }
    const selectAllContent = () => {
      if (!editor) return
      if (flowMode) {
        const id = sectionIdAt(editor.state.doc, editor.state.selection.from)
        const range = id ? sectionTextRange(editor.state.doc, id) : null
        if (range) {
          editor.chain().focus().setTextSelection(range).run()
          return
        }
      }
      editor.chain().focus().selectAll().run()
    }
    const focusSectionListener = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          id?: string
          atEnd?: boolean
          columnX?: number | null
        }>
      ).detail
      if (!detail?.id) return
      event.preventDefault()
      focusSection(detail.id, detail.atEnd ?? false, detail.columnX ?? null)
    }
    document.addEventListener(
      'selectionchange',
      clipboard.syncNativeSelectionToView,
    )
    host.addEventListener('pointerdown', recordAtomPointerDown)
    host.addEventListener('click', openLink)
    host.addEventListener('planrs-select-all', selectAllContent)
    host.addEventListener(PLACE_CARET_EVENT, placeCaret)
    // DR-0026: this editor's history also holds the page's block list, so an
    // action that changes text and blocks is one step to undo and to redo.
    if (flowMode && collaboration) {
      const manager = yUndoPluginKey.getState(editor.state)?.undoManager
      manager?.addToScope(pageBlockTypes(collaboration.doc))
      // DR-0068 5d-1: and the labels root, typing inside a label left to
      // the label's own editor.
      if (manager) {
        holdLabelsInPageHistory(collaboration.doc, manager, () => {
          if (editor) trackHistory(editor)
        })
      }
    }
    const clipboardView = editor.view
    const releaseClipboard = registerClipboardOwner(clipboardView.dom, {
      order: 'target',
      copy: ({ cut, data }) =>
        clipboard.copySelectionToClipboard(clipboardView, data, cut),
      paste: (request) => clipboard.pasteFromClipboard(clipboardView, request),
    })
    host.addEventListener('planrs-focus-section', focusSectionListener)
    ready = true
    if (editor) onselectionhandle?.(clipboard.selectionHandle(editor.view))
    reportReferences()
    // DR-0068 5d-2: a label binds its own `doc` (`collaboration.fragment`)
    // and is never seeded; only a root is.
    if (collaboration && !collaboration.fragment && !schemaBlocked) {
      void seedCollaborationFragment(
        collaboration,
        flowMode
          ? flowDocumentJSON(flowSections ?? [], flowContentExtensions())
          : value,
        flowMode,
        editor?.state.schema ?? null,
      )
    }
    return () => {
      ready = false
      colorOpen = false
      alignOpen = false
      linkOpen = false
      bubbleMenu.resetOnUnmount()
      pickers.clearCommandUndo()
      appliedDoc = null
      lastReferenceIds = ''
      lastSectionReferenceKeys = new Map()
      document.removeEventListener(
        'selectionchange',
        clipboard.syncNativeSelectionToView,
      )
      host.removeEventListener('pointerdown', recordAtomPointerDown)
      host.removeEventListener('click', openLink)
      hideLinkPopup()
      linkPopupSuppressedAt = null
      lastEditorPointer = null
      host.removeEventListener('planrs-select-all', selectAllContent)
      host.removeEventListener(PLACE_CARET_EVENT, placeCaret)
      releaseClipboard()
      host.removeEventListener('planrs-focus-section', focusSectionListener)
      sharedText?.unobserveDeep(checkSharedText)
      if (boundUnit) {
        collaboration?.doc.off('beforeObserverCalls', watchBoundUnit)
      }
      if (writable && flowMode && editor && !schemaBlocked) {
        onFlowBlur?.(serializeFlowSections(editor.state.doc))
      }
      onselectionhandle?.(null)
      pageUndoTimeline.forget(historyOwner)
      editor?.destroy()
      editor = null
    }
  }

  $effect(() => {
    if (!readOnly && !writableSession) {
      writableSession = true
    }
  })

  $effect(() => {
    const host = editorElement
    const writable = writableSession
    if (!host) return
    return untrack(() => mountEditor(host, writable))
  })

  $effect(() => {
    const shouldAttach = ready && mountToolbar && toolbarElement !== null
    const element = toolbarElement
    if (!shouldAttach || !element) return
    return untrack(() => bubbleMenu.attachBubbleMenu(element))
  })

  $effect(() => {
    if (!ready || !editorElement || locked) return
    const host = editorElement
    return untrack(() => {
      host.addEventListener(
        'pointerdown',
        bubbleMenu.handleLazyBubblePointerDown,
        true,
      )
      document.addEventListener(
        'planrs-show-bubble-menu',
        bubbleMenu.showBubbleForAnchor,
      )
      // FR-LINK-046: the layout popup beside a link the mouse is over; typing,
      // pasting, scrolling, and Escape put it away.
      host.addEventListener('pointermove', trackEditorPointer)
      host.addEventListener('pointerdown', trackEditorPointer)
      host.addEventListener('pointerover', enterLink)
      host.addEventListener('pointerout', leaveLink)
      host.addEventListener('pointerdown', hideLinkPopup)
      // FR-LINK-051: a finger held on a link opens its action sheet.
      const stopLinkHold = watchLongPress(host, {
        accept: heldLink,
        onLongPress: (anchor) => {
          const href = linkHref(anchor.getAttribute('href'))
          if (href) linkSheet = { anchor, href }
        },
      })
      host.addEventListener('keydown', suppressLinkPopupAfterEdit)
      host.addEventListener('paste', suppressLinkPopupAfterEdit)
      host.addEventListener('planrs-edit-reference', pickers.editReference)
      return () => {
        host.removeEventListener(
          'pointerdown',
          bubbleMenu.handleLazyBubblePointerDown,
          true,
        )
        document.removeEventListener(
          'planrs-show-bubble-menu',
          bubbleMenu.showBubbleForAnchor,
        )
        host.removeEventListener('pointermove', trackEditorPointer)
        host.removeEventListener('pointerdown', trackEditorPointer)
        host.removeEventListener('pointerover', enterLink)
        host.removeEventListener('pointerout', leaveLink)
        host.removeEventListener('pointerdown', hideLinkPopup)
        stopLinkHold()
        host.removeEventListener('keydown', suppressLinkPopupAfterEdit)
        host.removeEventListener('paste', suppressLinkPopupAfterEdit)
        host.removeEventListener('planrs-edit-reference', pickers.editReference)
      }
    })
  })

  $effect(() => {
    if (!locked) return
    untrack(() => {
      toolbarRequested = false
      colorOpen = false
      alignOpen = false
      linkOpen = false
      hideLinkPopup()
      linkSheet = null
      pickers.closeAllPickers()
    })
  })

  $effect(() => {
    const isReady = ready
    const isLockedNow = locked
    const isFlow = flowMode
    if (!isReady || !editor) return
    untrack(() => {
      if (!editor) return
      // FR-CHECK-082 (DR-0068 5d-2): an editor whose bound element was
      // removed takes nothing more, not even a change of whether it is
      // editable, which would tell the editor's update as a change; its owner
      // unmounts it next.
      if (boundUnitRemoved) return
      // FR-EDITOR-048: text the schema cannot represent stays uneditable
      // whatever `readOnly` says.
      editor.setEditable(!isLockedNow)
      if (isFlow) {
        // Heading level controls live outside the NodeView content DOM, so an
        // editable change does not re-render them. Hide them with the editor.
        for (const menu of editor.view.dom.querySelectorAll<HTMLElement>(
          '.heading-level-menu',
        )) {
          menu.hidden =
            isLockedNow || menu.closest('.flow-heading') === null
        }
      }
      // A read-only ProseMirror view is contenteditable=false and therefore not
      // focusable by default. Focus is what lets the awareness cursor plugin
      // publish the local selection, so keep read-only editors in the tab order.
      if (isLockedNow) editor.view.dom.setAttribute('tabindex', '0')
      else editor.view.dom.removeAttribute('tabindex')
    })
  })

  $effect(() => {
    const isFlow = flowMode
    const isReady = ready
    const collab = collaboration
    if (isFlow) {
      const next = flowSections ?? []
      const currentRevision = flowRevision
      if (!isReady || !editor) return
      untrack(() => {
        flowSync.syncFlowSectionsEffect(next, currentRevision, collab)
      })
      return
    }
    const nextDocProp = doc
    const nextValueProp = value
    if (!isReady || !editor || collab) return
    untrack(() => {
      if (!editor || editorIsYBound(editor)) return
      if (nextDocProp) {
        // FR-SECTION-079: a view follows its source block's text.
        if (nextDocProp === appliedDoc) return
        appliedDoc = nextDocProp
        syncing = true
        editor
          .chain()
          .setMeta('addToHistory', false)
          .setContent(nextDocProp, { emitUpdate: false })
          .run()
        syncing = false
        reportReferences()
        return
      }
      // Showing `value` again: a later `doc` must be applied even if it is the
      // one shown before.
      appliedDoc = null
      const next = normalizeRichText(nextValueProp)
      if (next === editor.getHTML()) {
        pendingExternalValue = null
        return
      }
      // Android fires a viewport resize while the keyboard opens. Rewriting the
      // document during that resize makes the browser collapse the caret to the
      // start, so hold external value updates until the editor loses focus.
      // Collaboration carries live remote edits for the editors that need them.
      if (editor.isFocused) {
        pendingExternalValue = next
        return
      }
      pendingExternalValue = null
      syncing = true
      editor
        .chain()
        .setMeta('addToHistory', false)
        .setContent(next, { emitUpdate: false })
        .run()
      syncing = false
      reportReferences()
    })
  })

  $effect(() => {
    if (!pickerState.referenceOpen) return
    hideReferenceTooltips()
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootElement?.contains(target)) return
      pickers.closeReferencePicker(true)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true)
  })

  $effect(() => {
    if (!pickerState.mentionOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootElement?.contains(target)) return
      pickers.closeMentionPicker(true)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true)
  })

  $effect(() => {
    if (!pickerState.mentionOpen) return
    pickerState.mentionQuery
    mentionPickerElement
    pickerState.mentionAnchor
    queueMicrotask(pickers.positionMentionPicker)
  })

  $effect(() => {
    if (!pickerState.slashOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootElement?.contains(target)) return
      pickers.closeSlashPicker(true)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true)
  })

  $effect(() => {
    if (!pickerState.slashOpen) return
    pickerState.slashQuery
    slashPickerElement
    pickerState.slashAnchor
    queueMicrotask(pickers.positionSlashPicker)
  })

  function handleRootFocusOut(event: FocusEvent): void {
    if (isLocked()) return
    const next = event.relatedTarget
    if (next instanceof Element && rootElement?.contains(next)) return
    if (next instanceof Element && toolbarElement?.contains(next)) return
    if (
      next === null &&
      event.target instanceof Element &&
      !event.target.isConnected &&
      pickerState.referenceOpen
    ) {
      queueMicrotask(() => {
        const active = document.activeElement
        if (active instanceof Element && rootElement?.contains(active)) return
        if (active instanceof Element && toolbarElement?.contains(active)) return
        pickers.closeAllPickers()
      })
      return
    }
    bubbleMenu.hideForFocusOut()
    if (colorOpen) colorOpen = false
    if (alignOpen) alignOpen = false
    if (linkOpen) linkOpen = false
    pickers.closeAllPickers()
    bubbleMenu.scheduleToolbarRelease()
  }

  $effect(() => {
    referenceValues
    users
    if (!ready || !editor) return
    untrack(() => {
      syncReferenceLabels(editor, ready, referenceValues)
      decorateReferenceLabels(
        editor,
        ready,
        referenceValues,
        storedReferenceLabels,
      )
      decorateUserMentionLabels(editor, ready, users)
    })
  })
</script>

{#if !locked && linkPopup}
  <LinkHoverPopup
    left={linkPopup.left}
    top={linkPopup.top}
    href={linkPopup.href}
    canPreview={linkPopup.canPreview}
    onkeep={keepLinkPopup}
    onleave={leaveLinkPopup}
    onedit={editFromLinkPopup}
    onunlink={unlinkFromLinkPopup}
    onchoose={chooseFromLinkPopup}
    ondismiss={hideLinkPopup}
  />
{/if}

{#if !locked && linkSheet}
  {@const sheet = linkSheet}
  <LinkActionSheet
    title={linkHost(sheet.href)}
    href={sheet.href}
    current="link"
    choices={['link', 'side', 'stacked']}
    onchoose={(choice) => chooseFromLinkSheet(sheet.anchor, choice)}
    onclose={() => (linkSheet = null)}
  />
{/if}

<div
  class="rich-text-section"
  class:compact
  class:inline-only={inlineOnly}
  class:read-only={readOnly}
  bind:this={rootElement}
  onfocusout={handleRootFocusOut}
>
  {#if mountToolbar}
    <div
      class="rich-text-toolbar"
      role="toolbar"
      aria-label="Text formatting"
      onpointerdowncapture={bubbleMenu.selectToolbarEditorRange}
      bind:this={toolbarElement}
    >
      <button
        type="button"
        class:active={isActive(BOLD_MARK)}
        aria-pressed={isActive(BOLD_MARK)}
        title="Bold"
        aria-label="Bold"
        onclick={() =>
          run((current) => current.chain().focus().toggleBold().run())}
      >
        <strong>B</strong>
      </button>
      <button
        type="button"
        class:active={isActive(ITALIC_MARK)}
        aria-pressed={isActive(ITALIC_MARK)}
        title="Italic"
        aria-label="Italic"
        onclick={() =>
          run((current) => current.chain().focus().toggleItalic().run())}
      >
        <em>I</em>
      </button>
      <button
        type="button"
        class:active={isActive(UNDERLINE_MARK)}
        aria-pressed={isActive(UNDERLINE_MARK)}
        title="Underline"
        aria-label="Underline"
        onclick={() =>
          run((current) => current.chain().focus().toggleUnderline().run())}
      >
        <span class="underline">U</span>
      </button>
      <button
        type="button"
        class:active={isActive(STRIKE_MARK)}
        aria-pressed={isActive(STRIKE_MARK)}
        title="Strikethrough"
        aria-label="Strikethrough"
        onclick={() =>
          run((current) => current.chain().focus().toggleStrike().run())}
      >
        <span class="strike">S</span>
      </button>
      <button
        type="button"
        class:active={isActive(CODE_MARK)}
        aria-pressed={isActive(CODE_MARK)}
        title="Inline code"
        aria-label="Inline code"
        onclick={() =>
          run((current) => current.chain().focus().toggleCode().run())}
      >
        <span class="mono">{'</>'}</span>
      </button>
      <div class="rich-text-link-control">
        <button
          bind:this={linkTriggerEl}
          type="button"
          class:active={linkOpen || isActive(LINK_MARK)}
          title="Link"
          aria-label="Link"
          aria-expanded={linkOpen}
          onclick={openLinkEditor}
        >
          🔗
        </button>
        {#if linkOpen}
          <FloatingMenu
            class={`rich-text-link-panel${linkBelow ? ' below' : ''}`}
            anchor={linkTriggerEl}
            placement={linkBelow ? 'bottom-center' : 'top-center'}
            gap={6}
            mode="dialog"
            initialFocus="none"
            restoreFocus="none"
            keepFocus={['.rich-text-toolbar']}
            ariaLabel="Edit link"
            onclose={(reason) => {
              linkOpen = false
              if (reason === 'escape') editor?.commands.focus()
            }}
          >
            <form
              class="rich-text-link-form"
              onsubmit={(event) => {
                event.preventDefault()
                applyLink()
              }}
            >
              <label class="rich-text-link-row">
                <span>Label</span>
                <input
                  bind:value={linkLabel}
                  placeholder="Link text"
                  aria-label="Link label"
                />
              </label>
              <label class="rich-text-link-row">
                <span>URL</span>
                <input
                  bind:value={linkUrl}
                  use:focusInput
                  placeholder="Paste link, email, or phone"
                  aria-label="Link URL"
                  aria-invalid={linkUrl.trim() !== '' && !isValidLinkInput(linkUrl)
                    ? 'true'
                    : undefined}
                />
              </label>
              {#if linkUrl.trim() !== '' && !isValidLinkInput(linkUrl)}
                <p class="rich-text-link-error" role="alert">
                  Enter a valid URL, email, or phone number.
                </p>
              {/if}
              {#if linkToPreview()}
                <!-- FR-LINK-021, FR-LINK-042: the link is shown as a link; a
                     card choice makes a block of it with its preview. -->
                <div class="rich-text-link-row">
                  <span aria-hidden="true">Show</span>
                  <LinkLayoutChoice
                    current="link"
                    label="Show link as"
                    onchoose={(choice) => {
                      if (choice !== 'link') showLinkPreview(choice)
                    }}
                  />
                </div>
              {/if}
              <div class="rich-text-link-actions">
                <button
                  type="submit"
                  title="Apply link"
                  aria-label="Apply link"
                  disabled={!isValidLinkInput(linkUrl)}
                >
                  Apply
                </button>
                {#if isActive(LINK_MARK)}
                  <button
                    type="button"
                    title="Remove link"
                    aria-label="Remove link"
                    onclick={removeLink}
                  >
                    Remove
                  </button>
                {/if}
              </div>
            </form>
          </FloatingMenu>
        {/if}
      </div>
      {#if !inlineOnly}
        <span class="rich-text-separator"></span>
        {#if flowMode}
          <button
            type="button"
            class:active={isHeading(1)}
            aria-pressed={isHeading(1)}
            title="Heading 1"
            aria-label="Heading 1"
            onclick={() =>
              run((current) =>
                current.chain().focus().toggleHeading({ level: 1 }).run(),
              )}
          >
            H1
          </button>
          <button
            type="button"
            class:active={isHeading(2)}
            aria-pressed={isHeading(2)}
            title="Heading 2"
            aria-label="Heading 2"
            onclick={() =>
              run((current) =>
                current.chain().focus().toggleHeading({ level: 2 }).run(),
              )}
          >
            H2
          </button>
          <button
            type="button"
            class:active={isHeading(3)}
            aria-pressed={isHeading(3)}
            title="Heading 3"
            aria-label="Heading 3"
            onclick={() =>
              run((current) =>
                current.chain().focus().toggleHeading({ level: 3 }).run(),
              )}
          >
            H3
          </button>
          <AlignmentMenu
            open={alignOpen}
            below={alignBelow}
            currentAlign={currentTextAlign()}
            menuId={alignMenuId}
            ontoggle={() => {
              const next = !alignOpen
              if (next) alignBelow = shouldOpenToolbarPopoverBelow(64)
              alignOpen = next
              colorOpen = false
              linkOpen = false
            }}
            onclose={() => {
              alignOpen = false
            }}
            onapply={applyTextAlign}
          />
        {/if}
        <button
          type="button"
          class:active={isActive(BULLET_LIST_NODE)}
          aria-pressed={isActive(BULLET_LIST_NODE)}
          title="Bullet list"
          aria-label="Bullet list"
          onclick={() =>
            run((current) => current.chain().focus().toggleBulletList().run())}
        >
          •≡
        </button>
        <button
          type="button"
          class:active={isActive(ORDERED_LIST_NODE)}
          aria-pressed={isActive(ORDERED_LIST_NODE)}
          title="Numbered list"
          aria-label="Numbered list"
          onclick={() =>
            run((current) => current.chain().focus().toggleOrderedList().run())}
        >
          1≡
        </button>
        <button
          type="button"
          class:active={isActive(QUOTE_NODE)}
          aria-pressed={isActive(QUOTE_NODE)}
          title="Quote"
          aria-label="Quote"
          onclick={() =>
            run((current) => current.chain().focus().toggleBlockquote().run())}
        >
          ❝
        </button>
        <button
          type="button"
          class:active={isActive(CODE_BLOCK_NODE)}
          aria-pressed={isActive(CODE_BLOCK_NODE)}
          title="Code block"
          aria-label="Code block"
          onclick={() =>
            run((current) => current.chain().focus().toggleCodeBlock().run())}
        >
          {'{ }'}
        </button>
      {/if}
      <span class="rich-text-separator"></span>
      <div class="rich-text-color-control">
        <button
          bind:this={colorTriggerEl}
          type="button"
          class:active={colorOpen || currentColor() !== ''}
          title="Text color"
          aria-label="Text color"
          aria-expanded={colorOpen}
          onclick={() => {
            const next = !colorOpen
            if (next) colorBelow = shouldOpenToolbarPopoverBelow(136)
            colorOpen = next
            alignOpen = false
            linkOpen = false
          }}
        >
          <span
            class="rich-text-color-a"
            style={`--rich-color:${currentColor() || 'var(--text)'}`}
          >
            A
          </span>
        </button>
        {#if colorOpen}
          <FloatingMenu
            class={`rich-text-colors${colorBelow ? ' below' : ''}`}
            anchor={colorTriggerEl}
            placement={colorBelow ? 'bottom-center' : 'top-center'}
            gap={6}
            mode="group"
            initialFocus="none"
            restoreFocus="escape"
            keepFocus={['.rich-text-toolbar']}
            ariaLabel="Text color"
            onclose={() => {
              colorOpen = false
            }}
          >
            {#each TEXT_COLORS as color (color.value)}
              <button
                type="button"
                class="rich-text-color-swatch"
                class:active={currentColor() === color.value}
                style={`--swatch:${color.value}`}
                title={color.name}
                aria-label={color.name}
                onclick={() => setTextColor(color.value)}
              ></button>
            {/each}
            <button
              type="button"
              class="rich-text-color-reset"
              onclick={resetTextColor}
            >
              Default
            </button>
          </FloatingMenu>
        {/if}
      </div>
      <!-- FR-EDITOR-071: hide Undo/Redo toolbar controls while both stacks are empty. -->
      {#if toolbarCanUndo || toolbarCanRedo}
        <span class="rich-text-separator"></span>
        <button
          type="button"
          title="Undo"
          aria-label="Undo"
          disabled={!toolbarCanUndo}
          onclick={() => run((current) => current.chain().focus().undo().run())}
        >
          ↶
        </button>
        <button
          type="button"
          title="Redo"
          aria-label="Redo"
          disabled={!toolbarCanRedo}
          onclick={() => run((current) => current.chain().focus().redo().run())}
        >
          ↷
        </button>
      {/if}
    </div>
  {/if}
  <div class="rich-text-editor" bind:this={editorElement}></div>
  {#if schemaBlocked}
    <!-- FR-EDITOR-048: the notice closes after a few seconds; this stays. -->
    <p class="rich-text-schema-note" id={schemaNoteId}>
      {schemaBlockUnknown
        ? 'Read only: edited with a newer version of the app. Reload to update.'
        : 'Read only: this text cannot be edited as it is now. Reload to continue.'}
    </p>
  {/if}
  {#if !locked && pickerState.referenceOpen && pickerState.referenceAnchor}
    <ReferencePicker
      editing={pickerState.referenceEditing}
      stage={pickerState.referenceStage}
      target={pickerState.referenceDoc}
      documents={pickers.currentReferenceOptions()}
      rows={pickers.referenceSectionOptions()}
      query={pickerState.referenceQuery}
      loading={pickerState.referenceLoading}
      error={pickerState.referenceLoadError}
      activeIndex={pickerState.referenceStage === 'document'
        ? pickerState.referenceIndex
        : pickerState.referenceSectionIndex}
      currentDocId={pickerState.referenceEditing
        ? (pickerState.referenceDoc?.id ?? null)
        : null}
      fallbackSection={pickerState.referenceFallbackSection}
      fallbackProperty={pickerState.referenceFallbackProperty}
      anchor={pickerState.referenceAnchor}
      onquery={(value) => {
        pickerState.referenceQuery = value
        pickerState.referenceIndex = 0
      }}
      onactive={(index) => {
        if (pickerState.referenceStage === 'document') {
          pickerState.referenceIndex = index
        } else {
          pickerState.referenceSectionIndex = index
        }
      }}
      onchooseDocument={pickers.chooseReferenceDocument}
      onback={pickers.backToReferenceDocuments}
      onselectRow={(row) =>
        void pickers.insertReference(
          pickerState.referenceDoc!,
          row.section,
          row.property,
        )}
      onkeydown={(event) => {
        const wasOpen = pickerState.referenceOpen
        if (pickers.handlePickerKeyDown(event)) {
          event.stopPropagation()
          if (wasOpen && !pickerState.referenceOpen) {
            editor?.commands.focus()
          }
        }
      }}
    />
  {/if}
  {#if !locked && pickerState.mentionOpen}
    <MentionPicker
      options={pickers.currentMentionOptions()}
      bind:query={pickerState.mentionQuery}
      activeIndex={pickerState.mentionIndex}
      position={pickerState.mentionPosition}
      {currentUser}
      bind:element={mentionPickerElement}
      onqueryinput={() => (pickerState.mentionIndex = 0)}
      onactivechange={(index) => (pickerState.mentionIndex = index)}
      onselect={pickers.insertMention}
      ondismiss={() => {
        pickers.closeMentionPicker(true)
        editor?.commands.focus()
      }}
    />
  {/if}
  {#if !locked && pickerState.slashOpen}
    <SlashCommandMenu
      options={pickers.currentSectionCommandOptions()}
      activeIndex={pickerState.slashIndex}
      position={pickerState.slashPosition}
      bind:element={slashPickerElement}
      onhover={(index) => (pickerState.slashIndex = index)}
      onselect={pickers.chooseSectionCommand}
    />
  {/if}
</div>

<style>
  /* FR-EDITOR-048: the lasting sign that this text cannot be edited here. */
  .rich-text-schema-note {
    margin: 0.25em 0 0;
    padding: 0.25em 0.5em;
    border-radius: 4px;
    background: var(--warn-bg);
    color: var(--warn);
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }
</style>
