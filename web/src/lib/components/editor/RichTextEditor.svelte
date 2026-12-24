<script lang="ts">
  import { GapCursor } from "@tiptap/pm/gapcursor";
  import { redoDepth, undoDepth } from "@tiptap/pm/history";
  import type { ResolvedPos } from "@tiptap/pm/model";
  import {
    NodeSelection,
    Plugin,
    Selection,
    TextSelection,
  } from "@tiptap/pm/state";
  import type { EditorView, NodeViewConstructor } from "@tiptap/pm/view";
  import { flushSync, untrack } from "svelte";
  import type { WasmEditorBridge } from "@/lib/api/wasm";
  import {
    onCrdtExternalChange,
    registerFlowUndoBridge,
  } from "@/lib/collab/crdtBus";
  import type { NewPageBlock } from "@/lib/collab/pageBlocks";
  import { richTextRoot } from "@/lib/collab/pageBody";
  import { iconMarkup } from "@/lib/components/common/icons";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import LinkActionSheet from "@/lib/components/media/LinkActionSheet.svelte";
  import LinkLayoutChoice from "@/lib/components/media/LinkLayoutChoice.svelte";
  import type { PageSectionHostContext } from "@/lib/components/page/pageSectionHostContext";
  import ReferencePicker from "@/lib/components/properties/ReferencePicker.svelte";
  import { getReferenceSearchProvider } from "@/lib/components/properties/referenceSearchContext";
  import {
    isInternalDrag,
    suppressInternalDrag,
  } from "@/lib/drag/internalDrag";
  import { isEnterKey, suppressNextEnterChar } from "@/lib/utils/enterGuard";
  import type { ChecklistClipboardEntry } from "@/lib/editor/checklistClipboard";
  import { registerClipboardOwner } from "@/lib/editor/clipboardCommands";
  import { createEditorBubbleMenuController } from "@/lib/editor/editorBubbleMenu";
  import {
    createEditorClipboardController,
    emptyTextSection,
    isValidLinkInput,
    normalizeLinkHref,
    safeLinkHref,
  } from "@/lib/editor/editorClipboard";
  import {
    acquireLabelUndo,
    type CollaborationConfig,
    createCollaborationCaretPlugins,
    createTrailingBreakCaretPlugin,
    createOpaqueInlineMarksPlugin,
    flowContentSchema,
    seedCollaborationFragment,
    suspendLabelUndoAfterDestroy,
    takePreservedLabelBridge,
  } from "@/lib/editor/editorCollaboration";
  import {
    createDocumentReferenceNodeView,
    createUserMentionNodeView,
    decorateReferenceLabels,
    decorateUserMentionLabels,
    extractReferencesFromNode,
    hideReferenceTooltips,
    type ReferenceSelection,
    selectionCoversOnlyAtom,
    selectionTouchesReference,
    syncReferenceLabels,
  } from "@/lib/editor/editorReferences";
  import {
    cachedEditorSchema,
    createEditorPlugins,
  } from "@/lib/editor/editorSchema";
  import {
    adoptFocusSelection,
    adoptNativeSelection,
    createFlowSyncController,
    editorIsYBound,
    exitTrailingCodeBlockBelow,
    focusViewSelection,
    ownsDOMPosition,
    sectionTextRange,
    selectFlowCaretAtPoint,
    selectFlowGapPointer,
  } from "@/lib/editor/flowSync";
  import { imageDropPreviewPlugin } from "@/lib/editor/imageDropPreview";
  import type { PageClipboardBlock } from "@/lib/editor/pageClipboard";
  import {
    createInitialPickerState,
    createPickerTriggersController,
    type PickerState,
  } from "@/lib/editor/pickerTriggers";
  import {
    canBeHeadingAt,
    exitInlineCodeMark,
  } from "@/lib/editor/pmCommands";
  import { PmEditor as Editor } from "@/lib/editor/pmEditor";
  import { createPlaceholderPlugin } from "@/lib/editor/pmPlaceholder";
  import { getMarkRange, type JSONContent } from "@/lib/editor/pmTypes";
  import { isRichTextEmpty, normalizeRichText } from "@/lib/editor/richText";
  import { clipboardTextFromSlice } from "@/lib/editor/richTextClipboard";
  import {
    PLACE_CARET_EVENT,
    type PlaceCaretDetail,
    type RichTextSelectionHandle,
  } from "@/lib/editor/richTextSelection";
  import {
    lenientPmDocFromRawXml,
    rawXmlTreeFromJson,
    richTextContentMisfit,
  } from "@/lib/editor/schemaFit";
  import {
    createYrsCollaborationPlugins,
    hydrateDocFromBridge,
    isWasmChangeOrigin,
    isYrsEditorUndo,
    yrsEditorSyncPluginKey,
  } from "@/lib/editor/yrsEditorBinding";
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
    MENTION_NODE,
    ORDERED_LIST_NODE,
    QUOTE_NODE,
    REF_NODE,
    SECTION_NODE,
    STRIKE_MARK,
    UNDERLINE_MARK,
    WIDGET_NODE,
  } from "@/lib/editor/storedNames";
  import {
    selectionTextAlign,
    type TextAlignChoice,
  } from "@/lib/editor/textAlign";
  import { pageUndoTimeline } from "@/lib/editor/undoTimeline";
  import {
    createPageFlowSectionNodeView,
    createPageSectionWidgetNodeView,
    type FlowSectionInput,
    flowDocumentJSON,
    type SerializedFlowSection,
    sectionIdAt,
  } from "@/lib/editor/virtualSections";
  import { revealRectInView } from "@/lib/navigation/caretScroll";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import {
    isReadOnlyField,
    moveReadOnlyCaret,
  } from "@/lib/navigation/readOnlyCaret";
  import {
    type DocumentId,
    isDocumentId,
    isUserId,
    type UserId,
  } from "@/lib/models/ids";
  import {
    type LinkCardLayout,
    type LinkShownAs,
    linkHost,
    linkHref,
  } from "@/lib/models/page/link";
  import type {
    ReferenceDocumentOption,
    ReferenceTargetDetails,
  } from "@/lib/models/page/referencePicker";
  import type { ReferenceSearchProvider } from "@/lib/models/page/referenceSearch";
  import {
    SECTION_COMMANDS,
    type SectionCommand,
    type SectionCommandId,
  } from "@/lib/models/page/sectionCommands";
  import {
    groupMentionMembers,
    groupNameFromMentionId,
    type MentionGroup,
    type MentionUser,
  } from "@/lib/models/workspace/users";
  import { watchLongPress } from "@/lib/utils/longPress";
  import AlignmentMenu from "./AlignmentMenu.svelte";
  import CodeBlockExitPill from "./CodeBlockExitPill.svelte";
  import GroupMentionPopover from "./GroupMentionPopover.svelte";
  import LinkHoverPopup from "./LinkHoverPopup.svelte";
  import MentionPicker from "./MentionPicker.svelte";
  import SlashCommandMenu from "./SlashCommandMenu.svelte";

  const PENCIL_ICON = iconMarkup("pencil", { size: 12 });

  interface Props {
    value: string;

    doc?: JSONContent | null;
    mountTarget?: HTMLElement | null;
    placeholder?: string;
    ariaLabel?: string;
    compact?: boolean;
    inlineOnly?: boolean;
    singleLine?: boolean;
    allowHeadings?: boolean;

    characterNavigation?: boolean;
    readOnly?: boolean;
    nativeSelection?: boolean;
    collaboration?: CollaborationConfig | null;
    referenceOptions?: ReferenceDocumentOption[];
    users?: MentionUser[];
    groups?: readonly MentionGroup[];
    currentUser?: MentionUser | null;
    onDocumentReferencePick?: (option: ReferenceDocumentOption) => void;
    onOpenReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void;
    onOpenUser?: (id: UserId) => void;
    referenceValueResolver?: (
      id: DocumentId,
      section: string,
    ) => Promise<string>;
    referencePropertyValueResolver?: (
      id: DocumentId,
      property: string,
    ) => Promise<string>;
    loadReferenceTarget?: (id: DocumentId) => Promise<ReferenceTargetDetails>;
    referenceSearchProvider?: ReferenceSearchProvider | null;
    referenceValues?: Record<string, string>;

    flowSections?: FlowSectionInput[] | null;

    flowRevision?: number;

    sectionContext?: PageSectionHostContext | null;
    onreferenceschange?: (
      references: ReferenceSelection[],
      sectionId?: string,
    ) => void;
    onEnterAtEnd?: (sectionId?: string) => void;

    onEnter?: (html: string) => "keep" | "clear" | undefined;

    onEscape?: () => void;
    onNavigateSection?: (
      direction: "previous" | "next",
      sectionId?: string,
      axis?: ArrowAxis,
    ) => void;
    sectionCommands?: readonly SectionCommand[];
    onSectionCommand?: (
      commandId: SectionCommandId,
      html: string,
      sectionId?: string,

      insert?: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => (() => void) | undefined;
    onFlowSectionsChange?: (sections: SerializedFlowSection[]) => void;

    onDiscardEmptySection?: (sectionId: string) => void;

    onBackspaceEmptySection?: (sectionId: string) => boolean;

    onDeleteEmptySection?: (sectionId: string) => void;

    onBackspaceStart?: (html: string) => boolean;

    onBackspaceEmpty?: () => boolean;

    onRemoveCoveredSections?: (
      sections: SerializedFlowSection[],

      options?: { placeholder?: string; recorded?: boolean },
    ) => (() => void) | boolean | undefined;
    onFlowBlur?: (sections: SerializedFlowSection[]) => void;
    onchange?: (html: string) => void;
    onfocus?: () => void;
    onblur?: (html: string) => void;

    onpastepage?: (
      blocks: PageClipboardBlock[],
      target: { sectionId: string; empty: boolean },

      insert: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => void;

    onpastechecklist?: (
      entries: ChecklistClipboardEntry[],
      sectionId?: string,
    ) => void;

    onpastefiles?: (
      files: File[],
      target: { sectionId: string; empty: boolean },
      insert: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
      ) => { replaced: boolean } | null,
    ) => void;

    onlinkblockadded?: (id: string, replaced: string | null) => void;

    currentDocumentId?: string | null;

    onviewblockadded?: (replaced: string | null) => void;

    onselectionhandle?: (handle: RichTextSelectionHandle | null) => void;
    onSelectionChange?: () => void;

    onError?: (message: string) => void;
  }

  let {
    value,
    doc = null,
    mountTarget = null,
    placeholder = "",
    ariaLabel = "Rich text",
    compact = false,
    inlineOnly = false,
    singleLine = false,
    allowHeadings = false,
    characterNavigation = false,
    readOnly = false,
    nativeSelection = false,
    collaboration = null,
    referenceOptions = [],
    users = [],
    groups = [],
    currentUser = null,
    onDocumentReferencePick,
    onOpenReference,
    onOpenUser,
    referenceValueResolver,
    referencePropertyValueResolver,
    loadReferenceTarget,
    referenceSearchProvider,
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
    onDeleteEmptySection,
    onBackspaceStart,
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
    currentDocumentId = null,
    onviewblockadded,
    onselectionhandle,
    onSelectionChange,
    onError,
  }: Props = $props();

  const flowMode = $derived(flowSections !== null);
  let lastSectionReferenceKeys = new Map<string, string>();

  const TEXT_COLORS = [
    { name: "Gray", value: "#787774" },
    { name: "Brown", value: "#9f6b53" },
    { name: "Orange", value: "#d9730d" },
    { name: "Yellow", value: "#cb912f" },
    { name: "Green", value: "#448361" },
    { name: "Blue", value: "#337ea9" },
    { name: "Purple", value: "#9065b0" },
    { name: "Pink", value: "#c14c8a" },
    { name: "Red", value: "#d44c47" },
  ];

  let editorElement = $state<HTMLDivElement | null>(null);
  const editorHost = $derived<HTMLElement | null>(mountTarget ?? editorElement);
  let rootElement = $state<HTMLDivElement | null>(null);
  let toolbarElement = $state<HTMLDivElement | null>(null);
  const contextReferenceSearchProvider = getReferenceSearchProvider();
  const effectiveReferenceSearchProvider = $derived(
    referenceSearchProvider !== undefined
      ? referenceSearchProvider
      : contextReferenceSearchProvider,
  );
  let referencePickerElement = $state<HTMLDivElement | null>(null);
  let referencePickerComponent = $state<{
    focusSearch: () => boolean;
    isSearchFocused: () => boolean;
  } | null>(null);
  let mentionPickerElement = $state<HTMLDivElement | null>(null);
  let slashPickerElement = $state<HTMLDivElement | null>(null);
  let editor: Editor | null = null;
  let ready = $state(false);
  let revision = $state(0);
  let colorOpen = $state(false);
  let colorTriggerEl = $state<HTMLButtonElement | null>(null);
  let colorBelow = $state(false);

  let alignOpen = $state(false);
  let alignBelow = $state(false);
  let linkBelow = $state(false);

  const alignUid = $props.id();
  const alignMenuId = `${alignUid}-align`;

  let schemaBlocked = $state(false);
  const isLocked = (): boolean => readOnly || schemaBlocked;
  const locked = $derived(readOnly || schemaBlocked);
  let writableSession = $state(untrack(() => !readOnly));
  let toolbarRequested = $state(false);
  const mountToolbar = $derived(
    ready &&
      !locked &&
      writableSession &&
      (!(compact || inlineOnly) || toolbarRequested),
  );
  const schemaNoteId = `${alignUid}-schema-note`;

  let schemaBlockUnknown = $state(true);
  const SCHEMA_BLOCKED_NOTICE =
    "This page was edited with a newer version of the app. Reload to update.";
  const ARRANGEMENT_BLOCKED_NOTICE =
    "This text cannot be edited as it is now. Reload the page to continue.";

  let linkOpen = $state(false);
  let linkTriggerEl = $state<HTMLButtonElement | null>(null);
  let linkLabel = $state("");
  let linkUrl = $state("");
  let codeBlockAnchor = $state<HTMLElement | null>(null);
  let codeBlockAnchorVersion = $state(0);
  let codeBlockExitElement = $state<HTMLDivElement | null>(null);
  const pickerState = $state<PickerState>(createInitialPickerState());
  let pointerPlacingSelection = false;
  let lastReferenceIds = "";
  let syncing = false;
  let pendingExternalValue: string | null = null;
  let appliedDoc: JSONContent | null = null;
  let editedSinceFocus = false;

  const storedReferenceLabels = new WeakMap<HTMLElement, string>();

  function blockUnknownSchema(unknown = true): void {
    if (schemaBlocked) return;
    schemaBlocked = true;
    schemaBlockUnknown = unknown;
    editor?.setEditable(false, false);
    collaboration?.onSchemaBlocked?.();
    onError?.(unknown ? SCHEMA_BLOCKED_NOTICE : ARRANGEMENT_BLOCKED_NOTICE);
  }

  const createSchemaBlockGuardPlugin = (): Plugin =>
    new Plugin({
      filterTransaction: (transaction) =>
        !schemaBlocked ||
        !transaction.docChanged ||
        isWasmChangeOrigin(transaction),
    });
  let boundUnitRemoved = false;
  const createBoundUnitGuardPlugin = (): Plugin =>
    new Plugin({ filterTransaction: () => !boundUnitRemoved });

  const documentReferenceNodeView = createDocumentReferenceNodeView({
    pencilIconHtml: PENCIL_ICON,
    isReadOnly: () => readOnly,
    isReferenceOpen: () => pickerState.referenceOpen,
    getReferenceOptions: () => referenceOptions,
    getReferenceValues: () => referenceValues,
    getOnOpenReference: () => onOpenReference,
    getEditor: () => editor,
    storedReferenceLabels,
  });

  const userMentionNodeView = createUserMentionNodeView({
    getUsers: () => users,
    getCurrentUser: () => currentUser,
  });
  let activeGroupMention = $state<{
    name: string;
    anchor: HTMLElement;
  } | null>(null);
  const activeGroupMembers = $derived(
    activeGroupMention ? groupMentionMembers(activeGroupMention.name, users) : [],
  );
  const defaultHistoryOwner = {};
  let activeHistoryOwner: object = defaultHistoryOwner;
  let activeHistoryStep: (direction: "undo" | "redo") => void = stepOwnHistory;
  let historyUndoDepth = 0;
  let historyRedoDepth = 0;

  function historyDepths(current: Editor): [number, number] {
    const bridge = yrsEditorSyncPluginKey.getState(current.state)?.bridge;
    if (bridge) return [bridge.undoDepth(), bridge.redoDepth()];
    return [undoDepth(current.state), redoDepth(current.state)];
  }

  function stepOwnHistory(direction: "undo" | "redo"): void {
    if (!editor || schemaBlocked) return;
    if (direction === "undo") editor.commands.undo();
    else editor.commands.redo();
    trackHistory(editor);
  }

  function trackHistory(current: Editor): void {
    const [undoNow, redoNow] = historyDepths(current);
    if (!pageUndoTimeline.replaying) {
      if (
        undoNow === historyUndoDepth + 1 &&
        redoNow === historyRedoDepth - 1
      ) {
        pageUndoTimeline.moved(activeHistoryOwner, "redo");
      } else if (undoNow > historyUndoDepth) {
        for (let step = historyUndoDepth; step < undoNow; step += 1) {
          pageUndoTimeline.record(activeHistoryOwner, activeHistoryStep);
        }
      } else {
        for (let step = undoNow; step < historyUndoDepth; step += 1) {
          pageUndoTimeline.moved(activeHistoryOwner, "undo");
        }
      }
    }
    historyUndoDepth = undoNow;
    historyRedoDepth = redoNow;
  }

  const sectionReferencesCache = new WeakMap<
    object,
    { references: ReferenceSelection[]; key: string }
  >();

  function reportReferences(): void {
    if (!editor || !onreferenceschange) return;
    if (flowMode) {
      const next = new Map<string, string>();
      editor.state.doc.forEach((section) => {
        if (
          section.type.name !== WIDGET_NODE &&
          section.type.name !== SECTION_NODE
        ) {
          return;
        }
        const id = String(section.attrs.id ?? "");
        if (id === "") return;
        let cached = sectionReferencesCache.get(section);
        if (!cached) {
          const references =
            section.type.name === SECTION_NODE &&
            section.attrs.kind !== "heading"
              ? extractReferencesFromNode(section)
              : [];
          const key =
            references.length === 0 ? "[]" : JSON.stringify(references);
          cached = { references, key };
          sectionReferencesCache.set(section, cached);
        }
        next.set(id, cached.key);
        if (lastSectionReferenceKeys.get(id) !== cached.key) {
          onreferenceschange(cached.references, id);
        }
      });
      for (const id of lastSectionReferenceKeys.keys()) {
        if (!next.has(id)) onreferenceschange([], id);
      }
      lastSectionReferenceKeys = next;
      return;
    }
    const references = extractReferencesFromNode(editor.state.doc);
    const key = references.length === 0 ? "[]" : JSON.stringify(references);
    if (key === lastReferenceIds) return;
    lastReferenceIds = key;
    onreferenceschange(references);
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
      syncing = next;
    },
    reportReferences,
    trackHistory,
    clearCommandUndo: () => pickers.clearCommandUndo(),
    getOnFlowSectionsChange: () => onFlowSectionsChange,
    getOnDiscardEmptySection: () => onDiscardEmptySection,
    getOnBackspaceEmptySection: () => onBackspaceEmptySection,
    getOnDeleteEmptySection: () => onDeleteEmptySection,
    getOnEnterAtEnd: () => onEnterAtEnd,
    getOnNavigateSection: () => onNavigateSection,
    getOnRemoveCoveredSections: () => onRemoveCoveredSections,
  });

  const pickers = createPickerTriggersController({
    state: pickerState,
    getEditor: () => editor,
    isFlowMode: () => flowMode,
    isInlineOnly: () => inlineOnly,
    isLocked,
    getReferenceOptions: () => referenceOptions,
    getUsers: () => users,
    getGroups: () => groups,
    getCurrentUser: () => currentUser,
    getSectionCommands: () => sectionCommands,
    getReferencePickerElement: () => referencePickerElement,
    getMentionPickerElement: () => mentionPickerElement,
    getSlashPickerElement: () => slashPickerElement,
    getOnDocumentReferencePick: () => onDocumentReferencePick,
    getLoadReferenceTarget: () => loadReferenceTarget,
    getReferenceValueResolver: () => referenceValueResolver,
    getReferencePropertyValueResolver: () => referencePropertyValueResolver,
    getOnSectionCommand: () => onSectionCommand,
    getCurrentDocumentId: () => currentDocumentId,
    getReferenceSearchProvider: () => effectiveReferenceSearchProvider,
    focusReferenceSearch: () => referencePickerComponent?.focusSearch() ?? false,
    isReferenceSearchFocused: () =>
      referencePickerComponent?.isSearchFocused() ?? false,
    canPlaceViewBlock: () => clipboard.canPlaceViewBlock(),
    placeViewBlock: (from, to, docId, blockId) => {
      const placed = clipboard.placeViewBlock(from, to, docId, blockId);
      if (placed) pickers.clearCommandUndo();
      return placed;
    },
    flowSync,
    reportReferences,
  });

  const clipboard = createEditorClipboardController({
    getEditor: () => editor,
    isFlowMode: () => flowMode,
    isReadOnly: () => readOnly,
    hasSectionContext: () => Boolean(sectionContext),
    getUsers: () => users,
    getGroups: () => groups,
    flowSync,
    clearCommandUndo: () => pickers.clearCommandUndo(),
    getOnPastePage: () => onpastepage,
    getOnPasteChecklist: () => onpastechecklist,
    getOnPasteFiles: () => onpastefiles,
    getOnLinkBlockAdded: () => onlinkblockadded,
    getOnViewBlockAdded: () => onviewblockadded,
  });

  function activateToolbarSync(): void {
    if (!ready || readOnly || schemaBlocked || !writableSession) return;
    if (!(compact || inlineOnly) || toolbarRequested) return;
    try {
      flushSync(() => {
        toolbarRequested = true;
      });
    } catch {
      toolbarRequested = true;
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
      toolbarRequested = false;
    },
    isAnyPopoverOpen: () => linkOpen || colorOpen || alignOpen,
    isAnyPickerOpen: () => pickers.isAnyOpen(),
    isBoundUnitRemoved: () => boundUnitRemoved,
    bumpRevision: () => {
      revision += 1;
    },
  });

  export function focusSection(
    id: string,
    atEnd = false,
    columnX: number | null = null,
  ): boolean {
    return flowSync.focusSection(id, atEnd, columnX);
  }

  function isActive(name: string): boolean {
    revision;
    return editor?.isActive(name) ?? false;
  }

  function isHeading(level: number): boolean {
    revision;
    return editor?.isActive(HEADING_NODE, { level }) ?? false;
  }

  function canToggleHeading(): boolean {
    revision;
    return Boolean(editor && canBeHeadingAt(editor.state.selection.$from, true));
  }

  function currentColor(): string {
    revision;
    const color = editor?.getAttributes(COLOR_MARK)[COLOR_VALUE_ATTR];
    return typeof color === "string" ? color : "";
  }

  function canUndo(): boolean {
    revision;
    const can = editor?.can() as { undo?: () => boolean } | undefined;
    return typeof can?.undo === "function" ? can.undo() : false;
  }

  function canRedo(): boolean {
    revision;
    const can = editor?.can() as { redo?: () => boolean } | undefined;
    return typeof can?.redo === "function" ? can.redo() : false;
  }

  const toolbarCanUndo = $derived(canUndo());
  const toolbarCanRedo = $derived(canRedo());

  function run(action: (current: Editor) => void): void {
    if (!editor) return;
    action(editor);
    if (bubbleMenu.isAttached()) revision += 1;
  }

  function focusInput(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  function setTextColor(value: string): void {
    run((current) => current.chain().focus().setColor(value).run());
    colorOpen = false;
  }

  function resetTextColor(): void {
    run((current) => current.chain().focus().unsetColor().run());
    colorOpen = false;
  }

  function currentTextAlign(): TextAlignChoice {
    revision;
    return editor ? selectionTextAlign(editor.state) : "left";
  }

  function shouldOpenToolbarPopoverBelow(minSpaceAbove: number): boolean {
    const rect = toolbarElement?.getBoundingClientRect();
    if (!rect) return false;
    if (rect.top >= minSpaceAbove) return false;
    const spaceBelow = window.innerHeight - rect.bottom;
    return spaceBelow >= minSpaceAbove || spaceBelow > rect.top;
  }

  function applyTextAlign(value: TextAlignChoice): void {
    run((current) => current.chain().focus().setTextAlign(value).run());
    alignOpen = false;
  }

  function openLinkEditor(): void {
    if (!editor || isLocked()) return;
    activateToolbarSync();
    const current = editor;
    const { state } = current;
    const linkType = state.schema.marks[LINK_MARK];
    const href = current.getAttributes(LINK_MARK).href;
    let from = state.selection.from;
    let to = state.selection.to;
    if (linkType && current.isActive(LINK_MARK)) {
      const range = getMarkRange(state.doc.resolve(from), linkType);
      if (range) {
        from = range.from;
        to = range.to;
      }
    }
    linkLabel = state.doc.textBetween(from, to, " ");
    linkUrl = typeof href === "string" ? href : "";
    linkBelow = shouldOpenToolbarPopoverBelow(190);
    linkOpen = true;
    colorOpen = false;
    alignOpen = false;
  }

  function applyLink(): void {
    if (!editor || !isValidLinkInput(linkUrl)) return;
    const href = normalizeLinkHref(linkUrl);
    const linkType = editor.state.schema.marks[LINK_MARK];
    if (href === "" || !linkType) return;
    const current = editor;
    const { state } = current;
    let from = state.selection.from;
    let to = state.selection.to;
    if (current.isActive(LINK_MARK)) {
      const range = getMarkRange(state.doc.resolve(from), linkType);
      if (range) {
        from = range.from;
        to = range.to;
      }
    }
    const selected = state.doc.textBetween(from, to, " ");
    const label = linkLabel.trim() || selected || linkUrl.trim() || href;
    const mark = linkType.create({ href });
    const transaction = state.tr;
    if (selected !== label) {
      transaction.insertText(label, from, to);
      transaction.addMark(from, from + label.length, mark);
    } else {
      transaction.addMark(from, to, mark);
    }
    current.view.dispatch(transaction.scrollIntoView());
    current.commands.focus();
    if (bubbleMenu.isAttached()) revision += 1;
    linkOpen = false;
  }

  function removeLink(): void {
    run((current) => current.chain().focus().unsetLink().run());
    linkOpen = false;
  }

  let linkPopup = $state<{
    left: number;
    top: number;
    href: string;
    canPreview: boolean;
  } | null>(null);
  let linkPopupAnchor: HTMLAnchorElement | null = null;
  let linkPopupTimer: ReturnType<typeof setTimeout> | null = null;
  let linkPopupSuppressedAt: { x: number; y: number } | null = null;
  let lastEditorPointer: { x: number; y: number } | null = null;

  function trackEditorPointer(event: PointerEvent): void {
    lastEditorPointer = { x: event.clientX, y: event.clientY };
    if (
      linkPopupSuppressedAt &&
      Math.hypot(
        event.clientX - linkPopupSuppressedAt.x,
        event.clientY - linkPopupSuppressedAt.y,
      ) >= 2
    ) {
      linkPopupSuppressedAt = null;
    }
  }

  function suppressLinkPopupAfterEdit(): void {
    hideLinkPopup();
    if (lastEditorPointer) {
      linkPopupSuppressedAt = { ...lastEditorPointer };
    }
  }

  function linkRangeAt(
    anchor: HTMLAnchorElement,
  ): { from: number; to: number; href: string } | null {
    if (!editor || readOnly || !editor.view.editable) return null;
    const { state } = editor;
    const linkType = state.schema.marks[LINK_MARK];
    if (!linkType || !anchor.isConnected) return null;
    let position: number;
    try {
      position = editor.view.posAtDOM(anchor, 0);
    } catch {
      return null;
    }
    const range = getMarkRange(state.doc.resolve(position), linkType);
    const rawHref = anchor.getAttribute("href")?.trim() ?? "";
    if (!range || rawHref === "" || !safeLinkHref(rawHref)) return null;
    return { from: range.from, to: range.to, href: rawHref };
  }

  function previewableLinkAt(
    anchor: HTMLAnchorElement,
  ): { from: number; to: number; href: string; label?: string } | null {
    if (!onlinkblockadded || !editor || readOnly || !editor.view.editable) {
      return null;
    }
    const { state } = editor;
    const linkType = state.schema.marks[LINK_MARK];
    if (!linkType || !anchor.isConnected) return null;
    let position: number;
    try {
      position = editor.view.posAtDOM(anchor, 0);
    } catch {
      return null;
    }
    const range = getMarkRange(state.doc.resolve(position), linkType);
    const href = linkHref(anchor.getAttribute("href"));
    if (!range || !href || !clipboard.linkBlockPlace(range.from, range.to)) {
      return null;
    }
    const label = state.doc.textBetween(range.from, range.to, " ").trim();
    return {
      from: range.from,
      to: range.to,
      href,
      ...(label && label !== href ? { label } : {}),
    };
  }

  function keepLinkPopup(): void {
    if (linkPopupTimer) clearTimeout(linkPopupTimer);
    linkPopupTimer = null;
  }

  function hideLinkPopup(): void {
    keepLinkPopup();
    linkPopup = null;
    linkPopupAnchor = null;
  }

  function leaveLinkPopup(): void {
    keepLinkPopup();
    linkPopupTimer = setTimeout(hideLinkPopup, 250);
  }

  function enterLink(event: PointerEvent): void {
    if (event.pointerType !== "mouse" || !(event.target instanceof Element)) {
      return;
    }
    if (
      event.buttons !== 0 ||
      event.shiftKey ||
      bubbleMenu.isPointerOrShiftDown()
    ) {
      return;
    }
    if (linkPopupSuppressedAt) {
      const moved =
        (event.clientX === 0 && event.clientY === 0) ||
        Math.hypot(
          event.clientX - linkPopupSuppressedAt.x,
          event.clientY - linkPopupSuppressedAt.y,
        ) >= 2;
      if (!moved) return;
      linkPopupSuppressedAt = null;
    }
    const anchor = event.target.closest("a");
    if (
      !(anchor instanceof HTMLAnchorElement) ||
      !editorHost?.contains(anchor)
    ) {
      return;
    }
    const previewable = previewableLinkAt(anchor);
    const link = previewable ?? linkRangeAt(anchor);
    if (!link) return;
    keepLinkPopup();
    const lines = anchor.getClientRects();
    const end = lines[lines.length - 1] ?? anchor.getBoundingClientRect();
    linkPopupAnchor = anchor;
    linkPopup = {
      left: Math.max(144, Math.min(end.right, window.innerWidth - 8)),
      top: end.bottom + 8,
      href: link.href,
      canPreview: previewable !== null,
    };
  }

  function editFromLinkPopup(): void {
    const anchor = linkPopupAnchor;
    hideLinkPopup();
    if (!anchor || !editor || readOnly) return;
    const range = linkRangeAt(anchor);
    if (!range) return;
    editor.view.focus();
    editor.commands.setTextSelection({ from: range.from, to: range.to });
    openLinkEditor();
  }

  function unlinkFromLinkPopup(): void {
    const anchor = linkPopupAnchor;
    hideLinkPopup();
    if (!anchor || !editor || readOnly) return;
    const range = linkRangeAt(anchor);
    const linkType = editor.state.schema.marks[LINK_MARK];
    if (!range || !linkType) return;
    editor.view.dispatch(
      editor.state.tr.removeMark(range.from, range.to, linkType),
    );
    editor.commands.focus();
    if (bubbleMenu.isAttached()) revision += 1;
  }

  function leaveLink(event: PointerEvent): void {
    if (!linkPopupAnchor || !(event.target instanceof Element)) return;
    if (event.target.closest("a") !== linkPopupAnchor) return;
    const next = event.relatedTarget;
    if (next instanceof globalThis.Node && linkPopupAnchor.contains(next)) {
      return;
    }
    leaveLinkPopup();
  }

  let linkSheet = $state<{ anchor: HTMLAnchorElement; href: string } | null>(
    null,
  );

  function heldLink(target: Element): HTMLAnchorElement | null {
    const anchor = target.closest("a");
    if (
      !(anchor instanceof HTMLAnchorElement) ||
      !editorHost?.contains(anchor)
    ) {
      return null;
    }
    if (anchor.closest("[data-section-widget-frame], .link-card")) return null;
    return previewableLinkAt(anchor) ? anchor : null;
  }

  function chooseFromLinkSheet(
    anchor: HTMLAnchorElement,
    choice: LinkShownAs,
  ): void {
    if (choice === "link") return;
    showLinkPreview(choice, previewableLinkAt(anchor));
  }

  function chooseFromLinkPopup(choice: LinkShownAs): void {
    const anchor = linkPopupAnchor;
    hideLinkPopup();
    if (choice === "link" || !anchor) return;
    showLinkPreview(choice, previewableLinkAt(anchor));
  }

  function linkToPreview(): {
    from: number;
    to: number;
    href: string;
    label?: string;
  } | null {
    revision;
    if (!onlinkblockadded || !editor?.isActive(LINK_MARK)) return null;
    const { state } = editor;
    const linkType = state.schema.marks[LINK_MARK];
    if (!linkType) return null;
    const range = getMarkRange(
      state.doc.resolve(state.selection.from),
      linkType,
    );
    const href = linkHref(editor.getAttributes(LINK_MARK).href);
    if (!range || !href || !clipboard.linkBlockPlace(range.from, range.to)) {
      return null;
    }
    const label = state.doc.textBetween(range.from, range.to, " ").trim();
    return {
      from: range.from,
      to: range.to,
      href,
      ...(label && label !== href ? { label } : {}),
    };
  }

  function draftLinkToPreview(): {
    from: number;
    to: number;
    href: string;
    label?: string;
  } | null {
    revision;
    if (!onlinkblockadded || !editor) return null;
    const existing = linkToPreview();
    if (existing && linkUrl.trim() === "") return existing;
    if (!isValidLinkInput(linkUrl)) return existing;
    const href = linkHref(normalizeLinkHref(linkUrl));
    if (!href) return null;
    const { state } = editor;
    const linkType = state.schema.marks[LINK_MARK];
    let from = state.selection.from;
    let to = state.selection.to;
    if (linkType && editor.isActive(LINK_MARK)) {
      const range = getMarkRange(state.doc.resolve(from), linkType);
      if (range) {
        from = range.from;
        to = range.to;
      }
    }
    if (!clipboard.linkBlockPlace(from, to)) return null;
    const label =
      linkLabel.trim() || state.doc.textBetween(from, to, " ").trim();
    return {
      from,
      to,
      href,
      ...(label && label !== href ? { label } : {}),
    };
  }

  function showLinkPreview(
    layout: LinkCardLayout,
    link: {
      from: number;
      to: number;
      href: string;
      label?: string;
    } | null = linkToPreview(),
  ): void {
    if (!link || !onlinkblockadded) return;
    const placed = clipboard.placeLinkBlock(
      link.from,
      link.to,
      link.href,
      layout,
      link.label,
    );
    if (!placed) return;
    pickers.clearCommandUndo();
    linkOpen = false;
    editor?.commands.focus();
    if (bubbleMenu.isAttached()) revision += 1;
    onlinkblockadded(placed.id, placed.replaced);
  }

  function ownsElement(node: Node | null): boolean {
    return Boolean(
      node &&
        (rootElement?.contains(node) ||
          mountTarget?.contains(node) ||
          mentionPickerElement?.contains(node) ||
          slashPickerElement?.contains(node) ||
          codeBlockExitElement?.contains(node)),
    );
  }

  function ownsOverlay(node: Node | null): boolean {
    return Boolean(
      node &&
        (referencePickerElement?.contains(node) ||
          mentionPickerElement?.contains(node) ||
          slashPickerElement?.contains(node) ||
          toolbarElement?.contains(node) ||
          codeBlockExitElement?.contains(node)),
    );
  }

  function staysInEditableSurface(
    node: Node | null,
    viewDom: HTMLElement | undefined = editor?.view.dom,
  ): boolean {
    if (!node || !viewDom) return false;
    if (node === viewDom) return true;
    if (!viewDom.contains(node)) return false;
    if (!ownsDOMPosition(node, viewDom)) return false;
    const element = node instanceof Element ? node : node.parentElement;
    if (!element) return false;
    return (
      element.closest(
        'button, input, textarea, select, a, [contenteditable="false"], [data-section-widget-frame], .heading-level-menu',
      ) === null
    );
  }

  function syncCodeBlockExitAnchor(current: Editor | null): void {
    if (
      !current ||
      current.isDestroyed ||
      isLocked() ||
      singleLine ||
      inlineOnly ||
      !current.isFocused
    ) {
      codeBlockAnchor = null;
      return;
    }
    const { $from: fromPos, empty } = current.state.selection;
    if (!empty || fromPos.parent.type.name !== CODE_BLOCK_NODE) {
      codeBlockAnchor = null;
      return;
    }
    try {
      const dom = current.view.nodeDOM(fromPos.before());
      if (dom instanceof HTMLElement) {
        codeBlockAnchor = dom;
        codeBlockAnchorVersion += 1;
        return;
      }
    } catch {}
    codeBlockAnchor = null;
  }

  function exitCodeBlockFromPill(): void {
    if (!editor || isLocked()) return;
    editor.chain().focus().exitCodeBlock().run();
    syncCodeBlockExitAnchor(editor);
  }

  function mountEditor(host: HTMLElement, writable: boolean): () => void {
    const useMount = mountTarget !== null && host === mountTarget;
    if (useMount) {
      host.textContent = "";
      host.className = "";
    }
    const editorSchema = cachedEditorSchema(
      flowMode,
      !!sectionContext,
      flowMode || allowHeadings,
    );
    const sharedSchema = collaboration ? editorSchema : null;
    const boundLabelId = collaboration?.labelId ?? null;
    const preservedUndo =
      collaboration && boundLabelId && writable
        ? acquireLabelUndo(collaboration.doc, boundLabelId)
        : null;
    let collabBridge: WasmEditorBridge | null = null;
    if (collaboration) {
      if (boundLabelId) {
        const reused = preservedUndo
          ? takePreservedLabelBridge(preservedUndo)
          : null;
        if (reused) {
          collabBridge = reused;
        } else if (collaboration.doc.hasLabel(boundLabelId)) {
          collabBridge = collaboration.doc.createLabelBridge(boundLabelId);
        } else {
          boundUnitRemoved = true;
        }
      } else {
        collabBridge = collaboration.doc.createEditorBridge(
          richTextRoot(collaboration.section),
          flowMode,
        );
      }
    }
    const checkBridgeSchema = (): boolean => {
      if (!collabBridge || !sharedSchema) return false;
      const tree = rawXmlTreeFromJson(collabBridge.rawXmlTreeJson());
      return tree !== null && richTextContentMisfit(tree, sharedSchema) !== null;
    };
    const initialHydrated =
      collabBridge && sharedSchema
        ? hydrateDocFromBridge(collabBridge, sharedSchema)
        : null;
    if (initialHydrated?.invalid) {
      blockUnknownSchema(checkBridgeSchema());
    }
    activeHistoryOwner = preservedUndo
      ? preservedUndo.owner
      : defaultHistoryOwner;
    activeHistoryStep = preservedUndo ? preservedUndo.step : stepOwnHistory;
    const plugins: Plugin[] = [
      ...(collaboration ? [createSchemaBlockGuardPlugin()] : []),
      ...(collaboration?.labelId ? [createBoundUnitGuardPlugin()] : []),
      ...(collaboration && collabBridge
        ? [
            ...createYrsCollaborationPlugins({
              bridge: collabBridge,
              doc: collaboration.doc,
              labelId: boundLabelId,
              initialHydrated: Boolean(initialHydrated && !initialHydrated.invalid),
              isSchemaBlocked: () => schemaBlocked || boundUnitRemoved,
              onUnitRemoved: () => {
                boundUnitRemoved = true;
              },
              onInvalidContent: () => {
                if (boundUnitRemoved) return;
                if (
                  flowMode &&
                  collabBridge &&
                  !collabBridge.hasContent() &&
                  !boundLabelId &&
                  !collaboration.doc.isSectionSeeded(collaboration.section)
                ) {
                  return;
                }
                blockUnknownSchema(checkBridgeSchema());
              },
            }),
            ...createCollaborationCaretPlugins(collaboration, flowMode),
          ]
        : []),
      ...createEditorPlugins(editorSchema, {
        writable,
        undoRedo: !collaboration && writable,
        inputRules: writable,
        pasteRules: writable,
        autolink: writable,
        linkOnPaste: writable,
        dropCursor: writable,
        listKeymap: writable,
        hasSectionHostContext: Boolean(sectionContext),
      }),
      createTrailingBreakCaretPlugin(),
      ...(writable ? [createOpaqueInlineMarksPlugin()] : []),
      ...(writable && flowMode ? [imageDropPreviewPlugin(emptyTextSection)] : []),
      ...(writable
        ? [
            createPlaceholderPlugin({
              isEditable: () => !isLocked(),
              placeholder: ({ node }) =>
                flowMode && node.type.name === HEADING_NODE
                  ? "Heading"
                  : placeholder,
            }),
          ]
        : []),
    ];
    const nodeViews: Record<string, NodeViewConstructor> = {
      [REF_NODE]: documentReferenceNodeView,
      [MENTION_NODE]: userMentionNodeView,
      ...(flowMode
        ? { [SECTION_NODE]: createPageFlowSectionNodeView(sectionContext) }
        : {}),
      ...(sectionContext
        ? { [WIDGET_NODE]: createPageSectionWidgetNodeView(sectionContext) }
        : {}),
    };
    editor = new Editor({
      element: useMount ? { mount: host } : host,
      schema: editorSchema,
      editable: !isLocked(),
      plugins,
      nodeViews,
      content:
        collaboration && collabBridge && schemaBlocked && sharedSchema
          ? lenientPmDocFromRawXml(
              rawXmlTreeFromJson(collabBridge.rawXmlTreeJson()) ?? [],
              sharedSchema,
            )
          : collaboration
            ? (initialHydrated?.doc ??
              (flowMode && flowSections && flowSections.length > 0
                ? flowDocumentJSON(flowSections, flowContentSchema())
                : ""))
            : flowMode
              ? flowDocumentJSON(flowSections ?? [], flowContentSchema())
              : (doc ?? normalizeRichText(value)),
      editorProps: {
        handleScrollToSelection: (view) => {
          try {
            const { selection } = view.state;
            if (selection instanceof NodeSelection) {
              const dom = view.nodeDOM(selection.from);
              if (!(dom instanceof HTMLElement)) return false;
              revealRectInView(dom, dom.getBoundingClientRect());
              return true;
            }
            const rect = view.coordsAtPos(selection.head);
            const domNode = view.domAtPos(selection.head).node;
            const anchor =
              domNode instanceof Element
                ? domNode
                : (domNode.parentElement ?? view.dom);
            revealRectInView(anchor, rect);
            return true;
          } catch {
            return false;
          }
        },

        adjustSelectionFromDOM: (view, selection) => {
          if (!sectionContext || selection.$from.doc !== view.state.doc) {
            return selection;
          }
          if (pointerPlacingSelection) return selection;
          const domSelection = window.getSelection();
          if (!domSelection || domSelection.rangeCount === 0) {
            return selection;
          }
          const range = domSelection.getRangeAt(0);
          const insideOpaqueEditor = (
            node: globalThis.Node | null,
          ): boolean => {
            const element =
              node instanceof Element ? node : (node?.parentElement ?? null);
            const editorNode = element?.closest(".rich-text-content");
            if (!editorNode || editorNode === view.dom) return false;
            return editorNode.closest("[data-section-widget-frame]") !== null;
          };
          if (
            insideOpaqueEditor(range.startContainer) ||
            insideOpaqueEditor(range.endContainer)
          ) {
            return view.state.selection;
          }
          return selection;
        },
        handleClick: (view, position, event) => {
          if (!flowMode || !view.editable) return false;
          const isValidGap = (
            GapCursor as unknown as {
              valid: (position: ResolvedPos) => boolean;
            }
          ).valid(view.state.doc.resolve(position));
          if (!isValidGap) return false;
          return selectFlowCaretAtPoint(view, event);
        },
        clipboardTextSerializer: (slice) =>
          clipboardTextFromSlice(
            slice,
            (userId, label) =>
              users.find((user) => user.id === userId)?.username || label,
          ),
        handleDOMEvents: {
          focus: (view) => {
            adoptFocusSelection(view, pointerPlacingSelection);
            return false;
          },
          keydown: (view, event) => {
            if (view.editable || !onNavigateSection) return false;
            if (!isReadOnlyField(view.dom)) return false;
            return moveReadOnlyCaret(view.dom, event, (direction, axis) =>
              onNavigateSection(direction, undefined, axis),
            );
          },
          mousedown: (view, event) => {
            const target = event.target;
            if (
              target instanceof Element &&
              target.closest(".rich-text-content") === view.dom
            ) {
              pointerPlacingSelection = true;
              queueMicrotask(() => {
                pointerPlacingSelection = false;
              });
            }
            const native =
              readOnly ||
              nativeSelection ||
              Boolean(view.dom.closest("[data-selection-bridge]"));
            if (native && !readOnly) {
              setTimeout(() => adoptNativeSelection(view), 0);
            }
            if (
              !native &&
              flowMode &&
              view.editable &&
              event.button === 0 &&
              !event.shiftKey
            ) {
              const input = (
                view as EditorView & { input?: { lastTouch?: number } }
              ).input;
              const recentTouch =
                typeof input?.lastTouch === "number" &&
                Date.now() - input.lastTouch < 500;
              if (!recentTouch && selectFlowGapPointer(view, event)) {
                event.preventDefault();
                return true;
              }
            }
            return native;
          },
          click: (view, event) => {
            if (readOnly || !flowMode || !view.editable) return false;
            const input = (
              view as EditorView & { input?: { lastTouch?: number } }
            ).input;
            const recentTouch =
              typeof input?.lastTouch === "number" &&
              Date.now() - input.lastTouch < 1000;
            if (!recentTouch) return false;
            return selectFlowGapPointer(view, event);
          },
          dragover: (_view, event) =>
            isInternalDrag(event.dataTransfer ?? null),
          drop: (_view, event) => suppressInternalDrag(event as DragEvent),
          beforeinput: (view, event) => {
            const { inputType } = event as InputEvent;
            if (inputType !== "historyUndo" && inputType !== "historyRedo") {
              return false;
            }
            event.preventDefault();
            if (!view.editable) return true;
            const direction = inputType === "historyUndo" ? "undo" : "redo";
            if (pageUndoTimeline.can(direction)) {
              void pageUndoTimeline.step(direction);
            } else {
              stepOwnHistory(direction);
            }
            return true;
          },
        },
        handleDrop: (view, event, _slice, moved) =>
          clipboard.handleDrop(view, event, moved),
        handlePaste: (view, event, slice) =>
          clipboard.handlePaste(view, event, slice),
        handleTextInput: (view, from, to, text) =>
          flowSync.replaceSelectionAcrossSections(view, from, to, text),
        handleKeyDown: (view, event) => {
          const keyTarget = event.target;
          if (keyTarget instanceof Element) {
            const owningEditor = keyTarget.closest(".rich-text-content");
            if (owningEditor && owningEditor !== view.dom) return false;
          }
          const viewInput = (
            view as EditorView & { input?: { lastFocus?: number } }
          ).input;
          if (
            viewInput &&
            typeof viewInput.lastFocus === "number" &&
            viewInput.lastFocus > 0 &&
            (event.key === "Home" ||
              event.key === "ArrowLeft" ||
              event.key === "ArrowUp")
          ) {
            viewInput.lastFocus = 0;
          }
          const undoShortcut =
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "z";
          if (pickers.handleCommandUndoKeyDown(event, undoShortcut)) {
            return true;
          }
          if (flowSync.handleCoveredSectionsUndoKeyDown(event, undoShortcut)) {
            return true;
          }
          const redoShortcut =
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            ((event.shiftKey && event.key.toLowerCase() === "z") ||
              (!event.shiftKey && event.key.toLowerCase() === "y"));
          if ((undoShortcut || redoShortcut) && view.editable) {
            const direction = undoShortcut ? "undo" : "redo";
            if (pageUndoTimeline.can(direction)) {
              event.preventDefault();
              void pageUndoTimeline.step(direction);
              return true;
            }
          }
          if (undoShortcut && view.editable && !canUndo()) {
            event.preventDefault();
          }
          if (
            (event.key === "Backspace" || event.key === "Delete") &&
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
            event.preventDefault();
            return true;
          }
          if (
            !pickerState.referenceOpen &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            selectionTouchesReference(view.state) &&
            (event.key.length === 1 ||
              event.key === "Backspace" ||
              event.key === "Delete" ||
              event.key === "Enter")
          ) {
            event.preventDefault();
            return true;
          }
          if (
            (event.key === "Backspace" || event.key === "Delete") &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection instanceof TextSelection &&
            flowSync.replaceSelectionAcrossSections(
              view,
              view.state.selection.from,
              view.state.selection.to,
              "",
            )
          ) {
            event.preventDefault();
            return true;
          }
          if (pickers.handlePickerKeyDown(event)) return true;
          if (
            event.key === "Escape" &&
            !event.isComposing &&
            event.keyCode !== 229
          ) {
            if (linkOpen || colorOpen || alignOpen) {
              event.preventDefault();
              event.stopPropagation();
              linkOpen = false;
              colorOpen = false;
              alignOpen = false;
              return true;
            }
            if (onEscape) {
              event.preventDefault();
              event.stopPropagation();
              onEscape();
              return true;
            }
          }
          if (
            !readOnly &&
            (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.isComposing &&
            event.keyCode !== 229 &&
            exitInlineCodeMark(event.key === "ArrowLeft" ? "left" : "right")(
              view.state,
              view.dispatch,
              view,
            )
          ) {
            event.preventDefault();
            return true;
          }
          if (flowSync.handleArrowNavigation(view, event)) return true;
          if (
            !flowMode &&
            !readOnly &&
            event.key === "Backspace" &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.isComposing &&
            event.keyCode !== 229 &&
            !pickers.isAnyOpen() &&
            view.state.selection.empty
          ) {
            if (
              onBackspaceStart &&
              view.state.selection instanceof TextSelection &&
              view.state.selection.from <=
                Selection.atStart(view.state.doc).from &&
              onBackspaceStart(editor?.getHTML() ?? "")
            ) {
              event.preventDefault();
              return true;
            }
            if (
              onBackspaceEmpty &&
              isRichTextEmpty(editor?.getHTML() ?? "") &&
              onBackspaceEmpty()
            ) {
              event.preventDefault();
              return true;
            }
          }
          if (
            flowMode &&
            !readOnly &&
            (event.key === "Backspace" || event.key === "ArrowLeft") &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection.empty &&
            flowSync.focusBlockEndBefore(view, event.key === "Backspace")
          ) {
            event.preventDefault();
            return true;
          }
          if (
            flowMode &&
            !readOnly &&
            (event.key === "Delete" || event.key === "ArrowRight") &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection.empty &&
            flowSync.focusBlockStartAfter(view, event.key === "Delete")
          ) {
            event.preventDefault();
            return true;
          }
          if (flowSync.handleBackspaceEmptySection(view, event)) return true;
          if (flowSync.handleDeleteEmptyNextLine(view, event)) return true;
          if (flowSync.handleEnterAtEnd(view, event, singleLine)) return true;
          if (singleLine && event.key === "Enter" && !event.shiftKey) {
            if (event.isComposing || event.keyCode === 229) return false;
            event.preventDefault();
            const html = editor?.getHTML() ?? view.dom.innerHTML;
            const outcome = onEnter?.(html);
            if (outcome === "keep") return true;
            if (outcome === "clear") {
              editor?.commands.clearContent(true);
              return true;
            }
            view.dom.blur();
            return true;
          }
          return false;
        },
        attributes: () => ({
          class: "rich-text-content",
          ...(flowMode ? { "data-flow-editor": "" } : {}),
          role: "textbox",
          "aria-label": ariaLabel,
          "aria-multiline": singleLine ? "false" : "true",
          spellcheck: "true",
          ...(schemaBlocked ? { "aria-describedby": schemaNoteId } : {}),
        }),
      },
      onUpdate: ({ editor: current, transaction }) => {
        pickers.mapPositions(transaction);
        if (
          isWasmChangeOrigin(transaction) &&
          !isYrsEditorUndo(transaction)
        ) {
          reportReferences();
          decorateReferenceLabels(
            editor,
            ready,
            referenceValues,
            storedReferenceLabels,
          );
          decorateUserMentionLabels(editor, ready, users, currentUser);
          return;
        }
        if (!syncing && !schemaBlocked) {
          if (transaction.docChanged && current.isFocused) {
            editedSinceFocus = true;
          }
          if (flowMode) flowSync.emitFlowSections();
          else onchange?.(current.getHTML());
        }
        const isHistoryTransaction =
          transaction.getMeta("history$") !== undefined ||
          isYrsEditorUndo(transaction);
        if (!isLocked() && !current.view.composing) {
          if (isHistoryTransaction) pickers.closeAllPickers();
          else pickers.detectTriggers(current);
        }
        syncCodeBlockExitAnchor(current);
        reportReferences();
        decorateReferenceLabels(
          editor,
          ready,
          referenceValues,
          storedReferenceLabels,
        );
      },
      onSelectionUpdate: ({ editor: current }) => {
        if (isLocked() || syncing) return;
        if (current.state.selection.empty) {
          colorOpen = false;
          alignOpen = false;
          linkOpen = false;
        }
        pickers.syncOpenPickersOnSelectionUpdate(current);
        if (flowMode) flowSync.trackFlowSectionFocus(current);
        syncCodeBlockExitAnchor(current);
        onSelectionChange?.();
      },
      onFocus: ({ editor: current }) => {
        editedSinceFocus = false;
        flowSync.setLastSelectionSection(
          flowMode
            ? sectionIdAt(current.state.doc, current.state.selection.from)
            : null,
        );
        if (!isLocked()) activateToolbarSync();
        syncCodeBlockExitAnchor(current);
        onfocus?.();
      },
      onBlur: ({ editor: current, event }) => {
        flowSync.flushPendingFlowOnBlur();
        if (
          pendingExternalValue !== null &&
          !editedSinceFocus &&
          pendingExternalValue !== current.getHTML()
        ) {
          syncing = true;
          current
            .chain()
            .setMeta("addToHistory", false)
            .setContent(pendingExternalValue, { emitUpdate: false })
            .run();
          syncing = false;
          reportReferences();
        }
        pendingExternalValue = null;
        if (!schemaBlocked) {
          if (flowMode) {
            const sections = flowSync.blurFlowSections();
            onFlowBlur?.(sections);
          }
          onblur?.(current.getHTML());
        }
        if (!isLocked()) {
          const related = event?.relatedTarget;
          if (
            related instanceof Node &&
            (ownsOverlay(related) ||
              staysInEditableSurface(related, current.view.dom))
          ) {
            if (
              pickerState.referenceOpen &&
              !staysInEditableSurface(related, current.view.dom) &&
              !(referencePickerElement?.contains(related) ?? false)
            ) {
              pickers.closeReferencePicker(true);
            }
            return;
          }
          queueMicrotask(() => {
            const active = document.activeElement;
            if (
              active instanceof Node &&
              (ownsOverlay(active) ||
                staysInEditableSurface(active, current.view.dom))
            ) {
              if (
                pickerState.referenceOpen &&
                !staysInEditableSurface(active, current.view.dom) &&
                !(referencePickerElement?.contains(active) ?? false)
              ) {
                pickers.closeReferencePicker(true);
              }
              return;
            }
            pickers.closeAllPickers();
            codeBlockAnchor = null;
            if (editor === current) flowSync.blurEmptySection(current);
          });
          bubbleMenu.scheduleToolbarRelease();
        }
      },
      onTransaction: ({ editor: current, transaction }) => {
        if (
          writable &&
          !isLocked() &&
          (transaction.docChanged ||
            transaction.getMeta("history$") !== undefined ||
            isYrsEditorUndo(transaction))
        ) {
          trackHistory(current);
        }
        if (!syncing) bubbleMenu.scheduleRevisionBump();
      },
    });
    let atomPointerDown: {
      x: number;
      y: number;
      pointerType: string;
      atom: Element | null;
    } | null = null;
    const recordAtomPointerDown = (event: PointerEvent) => {
      const target = event.target;
      atomPointerDown = {
        x: event.clientX,
        y: event.clientY,
        pointerType: event.pointerType,
        atom:
          target instanceof Element
            ? target.closest("[data-user-id], [data-doc-ref]")
            : null,
      };
    };
    const openLink = (event: MouseEvent) => {
      const target = event.target;
      const down = atomPointerDown;
      atomPointerDown = null;
      if (
        !(target instanceof Element) ||
        !editor ||
        !ownsDOMPosition(target, editor.view.dom)
      ) {
        return;
      }
      const currentSelection = window.getSelection();
      const mention = target.closest("[data-user-id]");
      const reference = target.closest("[data-doc-ref]");
      const atom = mention ?? reference;
      if (atom) {
        const clickedAtomDirectly =
          down !== null &&
          down.atom === atom &&
          Math.hypot(event.clientX - down.x, event.clientY - down.y) <= 5;
        const dragged =
          down !== null &&
          ((down.atom !== null && down.atom !== atom) ||
            Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5);
        if (
          dragged ||
          !selectionCoversOnlyAtom(
            editor,
            currentSelection,
            atom,
            clickedAtomDirectly,
          )
        ) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      } else if (
        currentSelection &&
        currentSelection.rangeCount > 0 &&
        !currentSelection.isCollapsed
      ) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (
        mention &&
        editorHost?.contains(mention) &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        const rawMentionId = mention.getAttribute("data-user-id") ?? "";
        const groupName = groupNameFromMentionId(rawMentionId);
        if (groupName) {
          event.preventDefault();
          event.stopPropagation();
          if (
            activeGroupMention &&
            activeGroupMention.anchor === mention &&
            activeGroupMention.name === groupName
          ) {
            activeGroupMention = null;
          } else {
            activeGroupMention = {
              name: groupName,
              anchor: mention as HTMLElement,
            };
          }
          return;
        }
        if (onOpenUser && isUserId(rawMentionId)) {
          event.preventDefault();
          event.stopPropagation();
          onOpenUser(rawMentionId);
          return;
        }
      }
      if (reference && editorHost?.contains(reference) && editor) {
        const rawDocId = reference.getAttribute("data-doc-ref") ?? "";
        const docId = isDocumentId(rawDocId) ? rawDocId : null;
        if (docId && onOpenReference) {
          event.preventDefault();
          event.stopPropagation();
          onOpenReference(
            docId,
            reference.getAttribute("data-doc-section") || null,
            reference.getAttribute("data-doc-property") || null,
          );
          return;
        }
        if (readOnly) return;
        const current = editor;
        const nodeType = current.state.schema.nodes[REF_NODE];
        if (nodeType) {
          const position = current.view.posAtDOM(reference, 0);
          const candidate = current.state.doc.nodeAt(position);
          const start = candidate?.type === nodeType ? position : position - 1;
          const node =
            candidate?.type === nodeType
              ? candidate
              : current.state.doc.nodeAt(start);
          if (node?.type === nodeType) {
            event.preventDefault();
            const range = { from: start, to: start + node.nodeSize };
            current.chain().focus().setNodeSelection(start).run();
            pickers.openReferenceEditor(
              reference as HTMLElement,
              range,
              event.clientX,
              event.clientY,
            );
            return;
          }
        }
      }
      const anchor = target?.closest("a");
      if (!anchor || !editorHost?.contains(anchor)) return;
      const href = anchor.getAttribute("href");
      if (!href) return;
      event.preventDefault();
      const fromTouch = down?.pointerType === "touch";
      if (
        editor.view.editable &&
        !event.metaKey &&
        !event.ctrlKey &&
        !fromTouch
      ) {
        const previewable = previewableLinkAt(anchor);
        const link = previewable ?? linkRangeAt(anchor);
        if (link) {
          keepLinkPopup();
          const lines = anchor.getClientRects();
          const end = lines[lines.length - 1] ?? anchor.getBoundingClientRect();
          linkPopupAnchor = anchor;
          linkPopup = {
            left: Math.max(144, Math.min(end.right, window.innerWidth - 8)),
            top: end.bottom + 8,
            href: link.href,
            canPreview: previewable !== null,
          };
        }
        return;
      }
      if (!safeLinkHref(href)) return;
      window.open(
        href,
        anchor.getAttribute("target") || "_blank",
        "noopener,noreferrer",
      );
    };
    const placeCaret = (event: Event): void => {
      const view = editor?.view;
      const detail = (event as CustomEvent<Partial<PlaceCaretDetail>>).detail;
      if (!view || !detail?.node || typeof detail.offset !== "number") return;
      const element =
        detail.node instanceof Element
          ? detail.node
          : detail.node.parentElement;
      if (element?.closest(".rich-text-content") !== view.dom) return;
      const frame = element.closest("[data-section-widget-frame]");
      if (frame && view.dom.contains(frame)) return;
      if (!view.editable && !isReadOnlyField(view.dom)) return;
      if (detail.selectNode && detail.node instanceof HTMLElement) {
        try {
          const pos = view.posAtDOM(detail.node, 0);
          const atomPos = view.state.doc.nodeAt(pos)?.isAtom
            ? pos
            : pos > 0 && view.state.doc.nodeAt(pos - 1)?.isAtom
              ? pos - 1
              : -1;
          if (atomPos >= 0) {
            focusViewSelection(
              view,
              NodeSelection.create(view.state.doc, atomPos),
            );
            event.stopPropagation();
            detail.placed = true;
          }
        } catch {}
        return;
      }
      const range = document.createRange();
      try {
        range.setStart(detail.node, detail.offset);
      } catch {
        return;
      }
      range.collapse(true);
      if (!clipboard.selectionHandle(view).focusRange(range, detail.inlineCode))
        return;
      event.stopPropagation();
      detail.placed = true;
    };
    const selectAllContent = () => {
      if (!editor) return;
      const { $from: fromPos, $to: toPos, from, to } = editor.state.selection;
      if (
        fromPos.parent.type.name === CODE_BLOCK_NODE &&
        toPos.parent.type.name === CODE_BLOCK_NODE &&
        fromPos.sameParent(toPos)
      ) {
        const start = fromPos.start();
        const end = fromPos.end();
        if (start < end && (from !== start || to !== end)) {
          editor.chain().focus().setTextSelection({ from: start, to: end }).run();
          return;
        }
      }
      if (flowMode) {
        const id = sectionIdAt(editor.state.doc, editor.state.selection.from);
        const range = id ? sectionTextRange(editor.state.doc, id) : null;
        if (range) {
          editor.chain().focus().setTextSelection(range).run();
          return;
        }
      }
      editor.chain().focus().selectAll().run();
    };
    const focusSectionListener = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          id?: string;
          atEnd?: boolean;
          columnX?: number | null;
        }>
      ).detail;
      if (!detail?.id) return;
      event.preventDefault();
      focusSection(detail.id, detail.atEnd ?? false, detail.columnX ?? null);
    };
    const trailingClickScope = host.closest<HTMLElement>(".page") ?? host;
    let trailingPointerDown: { x: number; y: number } | null = null;
    const recordTrailingPointerDown = (event: PointerEvent) => {
      trailingPointerDown = { x: event.clientX, y: event.clientY };
    };
    const handleTrailingCodeBlockClick = (event: MouseEvent) => {
      const down = trailingPointerDown;
      trailingPointerDown = null;
      if (
        !editor ||
        editor.isDestroyed ||
        isLocked() ||
        singleLine ||
        inlineOnly ||
        !editor.view.editable
      ) {
        return;
      }
      if (
        event.button !== 0 ||
        event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (trailingClickScope.classList.contains("reordering")) return;
      if (
        down !== null &&
        Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5
      ) {
        return;
      }
      const selection = window.getSelection();
      if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
        return;
      }
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          'pre, button, a, input, textarea, select, [role="button"], [role="dialog"], [role="menu"], [role="listbox"], .code-block-exit-pill, .rich-text-toolbar, [data-section-widget-frame]',
        )
      ) {
        return;
      }
      if (exitTrailingCodeBlockBelow(editor.view, event.clientY, flowMode)) {
        syncCodeBlockExitAnchor(editor);
      }
    };
    document.addEventListener(
      "selectionchange",
      clipboard.syncNativeSelectionToView,
    );
    trailingClickScope.addEventListener(
      "pointerdown",
      recordTrailingPointerDown,
    );
    trailingClickScope.addEventListener("click", handleTrailingCodeBlockClick);
    host.addEventListener("pointerdown", recordAtomPointerDown);
    host.addEventListener("click", openLink);
    host.addEventListener("planrs-select-all", selectAllContent);
    host.addEventListener(PLACE_CARET_EVENT, placeCaret);
    if (useMount) host.addEventListener("focusout", handleRootFocusOut);
    const releaseFlowUndo =
      flowMode && collaboration && collabBridge
        ? registerFlowUndoBridge(collaboration.doc, collabBridge, () => {
            if (editor) trackHistory(editor);
          })
        : null;
    const clipboardView = editor.view;
    const guardHandledEnter = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        isEnterKey(event)
      ) {
        suppressNextEnterChar();
      }
    };
    clipboardView.dom.addEventListener("keydown", guardHandledEnter);
    const releaseClipboard = registerClipboardOwner(clipboardView.dom, {
      order: "target",
      copy: ({ target, cut, data }) =>
        clipboard.copySelectionToClipboard(clipboardView, data, cut, target),
      paste: (request) => clipboard.pasteFromClipboard(clipboardView, request),
    });
    host.addEventListener("planrs-focus-section", focusSectionListener);
    if (preservedUndo && editor) {
      preservedUndo.stepMounted = stepOwnHistory;
      [historyUndoDepth, historyRedoDepth] = historyDepths(editor);
    } else {
      historyUndoDepth = 0;
      historyRedoDepth = 0;
    }
    ready = true;
    if (useMount && document.activeElement === host && !isLocked()) {
      toolbarRequested = true;
    }
    if (flowMode) flowSync.syncHeadingLevelsSignature();
    if (editor) onselectionhandle?.(clipboard.selectionHandle(editor.view));
    reportReferences();
    const seedAbort = new AbortController();
    let seedInFlight = false;
    const runSeed = () => {
      if (
        seedInFlight ||
        seedAbort.signal.aborted ||
        !collaboration ||
        boundLabelId ||
        schemaBlocked
      ) {
        return;
      }
      seedInFlight = true;
      void seedCollaborationFragment(
        collaboration,
        () =>
          flowMode
            ? flowDocumentJSON(flowSections ?? [], flowContentSchema())
            : value,
        flowMode,
        editor?.state.schema ?? null,
        seedAbort.signal,
      ).finally(() => {
        seedInFlight = false;
      });
    };
    const unsubSeedWatch =
      collaboration && !boundLabelId
        ? onCrdtExternalChange(collaboration.doc, (origin) => {
            if (
              origin !== "remote" ||
              seedInFlight ||
              seedAbort.signal.aborted ||
              !collaboration ||
              boundLabelId ||
              schemaBlocked
            ) {
              return;
            }
            if (collaboration.doc.hasSectionSeedEntry(collaboration.section)) {
              return;
            }
            if (
              collaboration.doc.rootHasContent(
                richTextRoot(collaboration.section),
              )
            ) {
              return;
            }
            runSeed();
          })
        : null;
    if (collaboration && !boundLabelId && !schemaBlocked) {
      runSeed();
    }
    return () => {
      ready = false;
      colorOpen = false;
      alignOpen = false;
      linkOpen = false;
      codeBlockAnchor = null;
      bubbleMenu.resetOnUnmount();
      pickers.closeAllPickers();
      pickers.clearCommandUndo();
      appliedDoc = null;
      lastReferenceIds = "";
      lastSectionReferenceKeys = new Map();
      document.removeEventListener(
        "selectionchange",
        clipboard.syncNativeSelectionToView,
      );
      trailingClickScope.removeEventListener(
        "pointerdown",
        recordTrailingPointerDown,
      );
      trailingClickScope.removeEventListener(
        "click",
        handleTrailingCodeBlockClick,
      );
      host.removeEventListener("pointerdown", recordAtomPointerDown);
      host.removeEventListener("click", openLink);
      hideLinkPopup();
      linkPopupSuppressedAt = null;
      lastEditorPointer = null;
      host.removeEventListener("planrs-select-all", selectAllContent);
      host.removeEventListener(PLACE_CARET_EVENT, placeCaret);
      if (useMount) host.removeEventListener("focusout", handleRootFocusOut);
      clipboardView.dom.removeEventListener("keydown", guardHandledEnter);
      releaseClipboard();
      host.removeEventListener("planrs-focus-section", focusSectionListener);
      seedAbort.abort();
      releaseFlowUndo?.();
      unsubSeedWatch?.();
      if (writable && flowMode && editor && !schemaBlocked) {
        onFlowBlur?.(flowSync.blurFlowSections());
      }
      if (preservedUndo && collabBridge && !boundUnitRemoved) {
        collabBridge.stopCapturing();
      }
      onselectionhandle?.(null);
      editor?.destroy();
      editor = null;
      const keptUndo =
        preservedUndo !== null &&
        suspendLabelUndoAfterDestroy(
          preservedUndo,
          collabBridge,
          !boundUnitRemoved && writable,
        );
      if (!keptUndo) {
        if (!preservedUndo) collabBridge?.free();
        pageUndoTimeline.forget(activeHistoryOwner);
      }
      if (useMount) {
        host.className = "rich-text-content";
        host.removeAttribute("translate");
      }
    };
  }

  $effect(() => {
    if (!readOnly && !writableSession) {
      writableSession = true;
    }
  });

  $effect(() => {
    const host = editorHost;
    const writable = writableSession;
    if (!host) return;
    return untrack(() => mountEditor(host, writable));
  });

  $effect(() => {
    const shouldAttach = ready && mountToolbar && toolbarElement !== null;
    const element = toolbarElement;
    if (!shouldAttach || !element) return;
    return untrack(() => bubbleMenu.attachBubbleMenu(element));
  });

  $effect(() => {
    const host = editorHost;
    if (!ready || !host || locked) return;
    return untrack(() => {
      host.addEventListener(
        "pointerdown",
        bubbleMenu.handleLazyBubblePointerDown,
        true,
      );
      document.addEventListener(
        "planrs-show-bubble-menu",
        bubbleMenu.showBubbleForAnchor,
      );
      host.addEventListener("pointermove", trackEditorPointer);
      host.addEventListener("pointerdown", trackEditorPointer);
      host.addEventListener("pointerover", enterLink);
      host.addEventListener("pointerout", leaveLink);
      host.addEventListener("pointerdown", hideLinkPopup);
      const stopLinkHold = watchLongPress(host, {
        accept: heldLink,
        onLongPress: (anchor) => {
          const href = linkHref(anchor.getAttribute("href"));
          if (href) linkSheet = { anchor, href };
        },
      });
      host.addEventListener("keydown", suppressLinkPopupAfterEdit);
      host.addEventListener("paste", suppressLinkPopupAfterEdit);
      host.addEventListener("planrs-edit-reference", pickers.editReference);
      return () => {
        host.removeEventListener(
          "pointerdown",
          bubbleMenu.handleLazyBubblePointerDown,
          true,
        );
        document.removeEventListener(
          "planrs-show-bubble-menu",
          bubbleMenu.showBubbleForAnchor,
        );
        host.removeEventListener("pointermove", trackEditorPointer);
        host.removeEventListener("pointerdown", trackEditorPointer);
        host.removeEventListener("pointerover", enterLink);
        host.removeEventListener("pointerout", leaveLink);
        host.removeEventListener("pointerdown", hideLinkPopup);
        stopLinkHold();
        host.removeEventListener("keydown", suppressLinkPopupAfterEdit);
        host.removeEventListener("paste", suppressLinkPopupAfterEdit);
        host.removeEventListener(
          "planrs-edit-reference",
          pickers.editReference,
        );
      };
    });
  });

  $effect(() => {
    if (!locked) return;
    untrack(() => {
      toolbarRequested = false;
      colorOpen = false;
      alignOpen = false;
      linkOpen = false;
      codeBlockAnchor = null;
      hideLinkPopup();
      linkSheet = null;
      pickers.closeAllPickers();
    });
  });

  $effect(() => {
    const isReady = ready;
    const isLockedNow = locked;
    const isFlow = flowMode;
    if (!isReady || !editor) return;
    untrack(() => {
      if (!editor) return;
      if (boundUnitRemoved) return;
      editor.setEditable(!isLockedNow);
      if (isFlow) {
        for (const menu of editor.view.dom.querySelectorAll<HTMLElement>(
          ".heading-level-menu",
        )) {
          menu.hidden = isLockedNow || menu.closest(".flow-heading") === null;
        }
      }
      if (isLockedNow) editor.view.dom.setAttribute("tabindex", "0");
      else editor.view.dom.removeAttribute("tabindex");
    });
  });

  $effect(() => {
    const isFlow = flowMode;
    const isReady = ready;
    const collab = collaboration;
    if (isFlow) {
      const next = flowSections ?? [];
      const currentRevision = flowRevision;
      if (!isReady || !editor) return;
      untrack(() => {
        flowSync.syncFlowSectionsEffect(next, currentRevision, collab);
      });
      return;
    }
    const nextDocProp = doc;
    const nextValueProp = value;
    if (!isReady || !editor || collab) return;
    untrack(() => {
      if (!editor || editorIsYBound(editor)) return;
      if (nextDocProp) {
        if (nextDocProp === appliedDoc) return;
        appliedDoc = nextDocProp;
        syncing = true;
        editor
          .chain()
          .setMeta("addToHistory", false)
          .setContent(nextDocProp, { emitUpdate: false })
          .run();
        syncing = false;
        reportReferences();
        return;
      }
      appliedDoc = null;
      const next = normalizeRichText(nextValueProp);
      if (next === editor.getHTML()) {
        pendingExternalValue = null;
        return;
      }
      if (editor.isFocused) {
        pendingExternalValue = next;
        return;
      }
      pendingExternalValue = null;
      syncing = true;
      editor
        .chain()
        .setMeta("addToHistory", false)
        .setContent(next, { emitUpdate: false })
        .run();
      syncing = false;
      reportReferences();
    });
  });

  $effect(() => {
    if (!pickerState.referenceOpen) return;
    hideReferenceTooltips();
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (referencePickerElement?.contains(target)) return;
      if (!pickerState.referenceEditing && ownsElement(target)) return;
      pickers.closeReferencePicker(true);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", handlePointerDown, true);
  });

  $effect(() => {
    if (!pickerState.mentionOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (ownsElement(target)) return;
      pickers.closeMentionPicker(true);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", handlePointerDown, true);
  });

  $effect(() => {
    if (!pickerState.mentionOpen) return;
    pickerState.mentionQuery;
    mentionPickerElement;
    pickerState.mentionAnchor;
    queueMicrotask(pickers.positionMentionPicker);
    if (typeof requestAnimationFrame === "undefined") return;
    const frame = requestAnimationFrame(() => {
      if (pickerState.mentionOpen) pickers.positionMentionPicker();
    });
    return () => cancelAnimationFrame(frame);
  });

  $effect(() => {
    if (!pickerState.slashOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (ownsElement(target)) return;
      pickers.closeSlashPicker(true);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", handlePointerDown, true);
  });

  $effect(() => {
    if (!pickerState.slashOpen) return;
    pickerState.slashQuery;
    slashPickerElement;
    pickerState.slashAnchor;
    queueMicrotask(pickers.positionSlashPicker);
    if (typeof requestAnimationFrame === "undefined") return;
    const frame = requestAnimationFrame(() => {
      if (pickerState.slashOpen) pickers.positionSlashPicker();
    });
    return () => cancelAnimationFrame(frame);
  });

  function handleRootFocusOut(event: FocusEvent): void {
    if (isLocked()) return;
    const next = event.relatedTarget;
    if (
      next === null &&
      event.target instanceof Element &&
      !event.target.isConnected
    ) {
      queueMicrotask(() => {
        const active = document.activeElement;
        if (pickerState.referenceOpen) {
          if (
            active instanceof Node &&
            (referencePickerElement?.contains(active) ||
              (!pickerState.referenceEditing && staysInEditableSurface(active)))
          ) {
            return;
          }
          pickers.closeReferencePicker(true);
        }
        if (
          active instanceof Element &&
          (ownsOverlay(active) || staysInEditableSurface(active))
        ) {
          return;
        }
        bubbleMenu.hideForFocusOut();
        if (colorOpen) colorOpen = false;
        if (alignOpen) alignOpen = false;
        if (linkOpen) linkOpen = false;
        if (codeBlockAnchor) codeBlockAnchor = null;
        pickers.closeAllPickers();
        bubbleMenu.scheduleToolbarRelease();
      });
      return;
    }
    const staysInEditor =
      next instanceof Node && staysInEditableSurface(next);
    const staysInReferencePicker = Boolean(
      next instanceof Node && referencePickerElement?.contains(next),
    );
    if (
      pickerState.referenceOpen &&
      !staysInReferencePicker &&
      (!staysInEditor || pickerState.referenceEditing)
    ) {
      pickers.closeReferencePicker(true);
      if (staysInEditor || (next instanceof Element && ownsOverlay(next))) {
        return;
      }
    }
    if (next instanceof Element && (ownsOverlay(next) || staysInEditor)) return;
    bubbleMenu.hideForFocusOut();
    if (colorOpen) colorOpen = false;
    if (alignOpen) alignOpen = false;
    if (linkOpen) linkOpen = false;
    if (codeBlockAnchor) codeBlockAnchor = null;
    pickers.closeAllPickers();
    bubbleMenu.scheduleToolbarRelease();
  }

  $effect(() => {
    referenceValues;
    users;
    currentUser;
    if (!ready || !editor) return;
    untrack(() => {
      syncReferenceLabels(editor, ready, referenceValues);
      decorateReferenceLabels(
        editor,
        ready,
        referenceValues,
        storedReferenceLabels,
      );
      decorateUserMentionLabels(editor, ready, users, currentUser);
    });
  });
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
    choices={["link", "side", "stacked"]}
    onchoose={(choice) => chooseFromLinkSheet(sheet.anchor, choice)}
    onclose={() => (linkSheet = null)}
  />
{/if}

<div
  class={mountTarget ? "rich-text-overlay-host" : "rich-text-section"}
  class:compact={!mountTarget && compact}
  class:inline-only={!mountTarget && inlineOnly}
  class:read-only={!mountTarget && readOnly}
  style:display={mountTarget ? "contents" : undefined}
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
        <span class="mono">{"</>"}</span>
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
            class={`rich-text-link-panel${linkBelow ? " below" : ""}`}
            anchor={linkTriggerEl}
            placement={linkBelow ? "bottom-center" : "top-center"}
            gap={6}
            mode="dialog"
            initialFocus="none"
            restoreFocus="none"
            keepFocus={[".rich-text-toolbar"]}
            ariaLabel="Edit link"
            onclose={(reason) => {
              linkOpen = false;
              if (reason === "escape") editor?.commands.focus();
            }}
          >
            <form
              class="rich-text-link-form"
              onsubmit={(event) => {
                event.preventDefault();
                applyLink();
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
                  aria-invalid={linkUrl.trim() !== "" &&
                  !isValidLinkInput(linkUrl)
                    ? "true"
                    : undefined}
                />
              </label>
              {#if linkUrl.trim() !== "" && !isValidLinkInput(linkUrl)}
                <p class="rich-text-link-error" role="alert">
                  Enter a valid URL, email, or phone number.
                </p>
              {/if}
              {#if draftLinkToPreview()}
                <div class="rich-text-link-row">
                  <span aria-hidden="true">Show</span>
                  <LinkLayoutChoice
                    current="link"
                    label="Show link as"
                    onchoose={(choice) => {
                      const target = draftLinkToPreview();
                      if (choice !== "link" && target) {
                        showLinkPreview(choice, target);
                      }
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
            disabled={!canToggleHeading()}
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
            disabled={!canToggleHeading()}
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
            disabled={!canToggleHeading()}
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
              const next = !alignOpen;
              if (next) alignBelow = shouldOpenToolbarPopoverBelow(64);
              alignOpen = next;
              colorOpen = false;
              linkOpen = false;
            }}
            onclose={() => {
              alignOpen = false;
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
          {"{ }"}
        </button>
      {/if}
      <span class="rich-text-separator"></span>
      <div class="rich-text-color-control">
        <button
          bind:this={colorTriggerEl}
          type="button"
          class:active={colorOpen || currentColor() !== ""}
          title="Text color"
          aria-label="Text color"
          aria-expanded={colorOpen}
          onclick={() => {
            const next = !colorOpen;
            if (next) {
              const triggerRect = colorTriggerEl?.getBoundingClientRect();
              if (triggerRect) {
                const spaceAbove = triggerRect.top;
                const spaceBelow = window.innerHeight - triggerRect.bottom;
                colorBelow = spaceAbove < 136 && spaceBelow > spaceAbove;
              } else {
                colorBelow = shouldOpenToolbarPopoverBelow(136);
              }
            }
            colorOpen = next;
            alignOpen = false;
            linkOpen = false;
          }}
        >
          <span
            class="rich-text-color-a"
            style={`--rich-color:${currentColor() || "var(--text)"}`}
          >
            A
          </span>
        </button>
        {#if colorOpen}
          <FloatingMenu
            class={`rich-text-colors${colorBelow ? " below" : ""}`}
            anchor={colorTriggerEl}
            placement={colorBelow ? "bottom-center" : "top-center"}
            gap={6}
            mode="group"
            initialFocus="none"
            restoreFocus="escape"
            keepFocus={[".rich-text-toolbar"]}
            ariaLabel="Text color"
            onclose={() => {
              colorOpen = false;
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
  {#if !mountTarget}
    <div class="rich-text-editor" bind:this={editorElement}></div>
  {/if}
  {#if schemaBlocked}
        <p class="rich-text-schema-note" id={schemaNoteId}>
      {schemaBlockUnknown
        ? "Read only: edited with a newer version of the app. Reload to update."
        : "Read only: this text cannot be edited as it is now. Reload to continue."}
    </p>
  {/if}
  {#if !locked && pickerState.referenceOpen && pickerState.referenceAnchor}
    {@const referenceSearch = pickers.currentReferenceSearch()}
    <ReferencePicker
      bind:this={referencePickerComponent}
      bind:element={referencePickerElement}
      editing={pickerState.referenceEditing}
      stage={pickerState.referenceStage}
      target={pickerState.referenceDoc}
      documents={pickers.currentReferenceOptions()}
      searchGroups={referenceSearch.groups}
      searchItems={referenceSearch.items}
      availableCategories={referenceSearch.availableCategories}
      category={pickerState.referenceCategory}
      searching={pickerState.referenceSearching}
      searchError={pickerState.referenceSearchError}
      networkOnline={pickers.isReferenceSearchOnline()}
      rows={pickers.referenceSectionOptions()}
      availableTypes={pickers.referenceSectionTypes()}
      sectionQuery={pickerState.referenceSectionQuery}
      sectionType={pickerState.referenceSectionType}
      activeTable={pickers.activeReferenceTable()}
      activeCell={pickerState.referenceTableCell}
      tableQuery={pickerState.referenceTableQuery}
      currentTableId={pickers.currentReferenceTableId()}
      query={pickerState.referenceQuery}
      loading={pickerState.referenceLoading}
      error={pickerState.referenceLoadError}
      activeIndex={pickerState.referenceStage === "document"
        ? pickerState.referenceIndex
        : pickerState.referenceSectionIndex}
      currentDocId={pickerState.referenceEditing
        ? (pickerState.referenceDoc?.id ?? null)
        : null}
      fallbackSection={pickerState.referenceFallbackSection}
      fallbackProperty={pickerState.referenceFallbackProperty}
      anchor={pickerState.referenceAnchor}
      onquery={pickers.setReferenceQuery}
      oncategory={pickers.setReferenceCategory}
      onImmediateSearch={pickers.triggerImmediateReferenceSearch}
      onsectionquery={(value) => {
        pickerState.referenceSectionQuery = value;
        pickerState.referenceSectionIndex = 0;
      }}
      onsectiontype={(type) => {
        pickerState.referenceSectionType = type;
        pickerState.referenceSectionIndex = 0;
      }}
      ontablequery={(value) => {
        pickerState.referenceTableQuery = value;
        pickerState.referenceTableCell = { row: 0, col: 0 };
      }}
      onactive={(index) => {
        if (pickerState.referenceStage === "document") {
          pickerState.referenceIndex = index;
        } else {
          pickerState.referenceSectionIndex = index;
        }
      }}
      onactiveCell={(position) => {
        pickerState.referenceTableCell = position;
      }}
      onchooseDocument={pickers.chooseReferenceDocument}
      onselectItem={pickers.selectReferenceSearchItem}
      onback={pickers.backToReferenceDocuments}
      onselectRow={pickers.selectReferenceRow}
      onkeydown={(event) => {
        const wasOpen = pickerState.referenceOpen;
        if (pickers.handlePickerKeyDown(event)) {
          event.stopPropagation();
          if (wasOpen && !pickerState.referenceOpen) {
            editor?.commands.focus();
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
      hasGroups={groups.length > 0}
      bind:element={mentionPickerElement}
      onqueryinput={() => (pickerState.mentionIndex = 0)}
      onactivechange={(index) => (pickerState.mentionIndex = index)}
      onselect={pickers.insertMention}
      ondismiss={() => {
        pickers.closeMentionPicker(true);
        editor?.commands.focus();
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
  {#if !locked && codeBlockAnchor}
    <CodeBlockExitPill
      anchor={codeBlockAnchor}
      version={codeBlockAnchorVersion}
      bind:element={codeBlockExitElement}
      onexit={exitCodeBlockFromPill}
    />
  {/if}
  {#if activeGroupMention}
    <GroupMentionPopover
      groupName={activeGroupMention.name}
      members={activeGroupMembers}
      currentUserId={currentUser?.id ?? null}
      anchor={activeGroupMention.anchor}
      {onOpenUser}
      onClose={() => {
        activeGroupMention = null;
      }}
    />
  {/if}
</div>

<style>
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
