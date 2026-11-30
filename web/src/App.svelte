<script module lang="ts">
  // One cleanup per module load keeps repeated logins from re-listing the
  // whole workspace.
  let danglingWorkspaceCleanupStarted = false
</script>

<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import { ApiError, api } from './lib/api/client'
  import { graphqlMe, graphqlShareUsers, graphqlUsers } from './lib/api/graphql'
  import { CHUNK_SIZE } from './lib/api/chunks'
  import {
    cacheJson,
    clampOfflineDocumentLimit,
    effectiveOfflineDocumentIds,
    forgetSyncedDocument,
    isNetworkError,
    listCachedDocumentIds,
    normalizeOfflinePagePolicy,
    pendingDocumentUpdateCount,
    pruneSyncedOfflineDocuments,
    queuePropertyPatch,
    readCachedState,
    readJson,
    readJsonArray,
    readOfflineDependencyIds,
    readOfflineDocumentLimit,
    readOfflineDocumentUsage,
    readOfflinePagePolicies,
    forgetDocument,
    readPropertyPatches,
    unsyncedDocumentIds,
    readRecentOfflineDocuments,
    removePropertyPatch,
    resetWorkspaceCaches,
    touchRecentDocument,
    writeOfflineDependencyIds,
    writeOfflineDocumentIds,
    writeOfflinePagePolicies,
    writeRecentOfflineDocuments,
    type OfflineDocumentUsage,
    type OfflinePagePolicy,
    type RecentOfflineDocument,
  } from './lib/api/offline'
  import {
    forgetUserLocalData,
    pruneWorkspaceCaches,
  } from './lib/api/cleanup'
  import {
    cacheRoute,
    invitationLink,
    parseRoute,
    profileRouteHash,
    readCachedRoute,
    routeHash,
    settingsRouteHash,
    tabTitle,
    type AppRoute,
    type SettingsTab,
  } from './lib/navigation/router'
  import PropertyValueEditor from './lib/components/page/PropertyValueEditor.svelte'
  import PropertyValueDisplay from './lib/components/page/PropertyValueDisplay.svelte'
  import PageTitle from './lib/components/page/PageTitle.svelte'
  import Icon from './lib/components/common/Icon.svelte'
  import ShareDialog from './lib/components/auth/ShareDialog.svelte'
  import RemoteTextSelection from './lib/components/editor/RemoteTextSelection.svelte'
  import { folderMenuAvailable, pageMenuAvailable } from './lib/navigation/sidebarMenus'
  import { sidebarDragIds } from './lib/navigation/sidebarDrag'
  import { createDraft, sameRecord } from './lib/forms/draft.svelte'
  import PageToc from './lib/components/page/PageToc.svelte'
  import UserProfile from './lib/components/auth/UserProfile.svelte'
  import Banners from './lib/components/common/Banners.svelte'
  import ConfirmDialog from './lib/components/common/ConfirmDialog.svelte'
  import EmojiPickerHost from './lib/components/common/EmojiPickerHost.svelte'
  import FolderView from './lib/components/page/FolderView.svelte'
  import InvitationScreen from './lib/components/auth/InvitationScreen.svelte'
  import SelectionToolbar from './lib/components/editor/SelectionToolbar.svelte'
  import SetupScreen from './lib/components/auth/SetupScreen.svelte'
  import SignInScreen from './lib/components/auth/SignInScreen.svelte'
  import Topbar from './lib/components/navigation/Topbar.svelte'
  import Sidebar from './lib/components/navigation/Sidebar.svelte'
  import PageMeta from './lib/components/page/PageMeta.svelte'
  import PageProperties from './lib/components/page/PageProperties.svelte'
  import PageSections from './lib/components/page/PageSections.svelte'
  import ChecklistEntryEditorPanel from './lib/components/page/ChecklistEntryEditorPanel.svelte'
  import TableColumnEditorPanel from './lib/components/table/TableColumnEditorPanel.svelte'
  import TableColumnMenu, {
    type ColumnMenuAction,
  } from './lib/components/table/TableColumnMenu.svelte'
  import TableCellSetupPanel from './lib/components/table/TableCellSetupPanel.svelte'
  import ViewTableCell from './lib/components/table/ViewTableCell.svelte'
  import ViewSourceEditorPanel from './lib/components/table/ViewSourceEditorPanel.svelte'
  import SettingsPage from './lib/components/auth/SettingsPage.svelte'
  import DevToolsDrawer from './lib/components/common/DevToolsDrawer.svelte'
  import AppContextMenu from './lib/components/common/AppContextMenu.svelte'
  import { contextMenuTitle, type ContextTarget } from './lib/navigation/contextTarget'
  import type { ConfirmOptions } from './lib/utils/confirm'
  import {
    tableFeatures,
    type CellContext,
    type HeaderContext,
  } from '@tanstack/svelte-table'
  import {
    type ChecklistClipboardEntry,
    CHECKLIST_CLIPBOARD_MIME,
    insertChecklistEntriesAfter,
    parseChecklistClipboard,
    removeChecklistEntries,
    replayChecklistMove,
  } from './lib/editor/checklistClipboard'
  import { isRichTextEmpty, richTextToPlainText } from './lib/editor/richText'
  import type { SerializedFlowSection } from './lib/editor/virtualSections'
  import { pageUndoTimeline } from './lib/editor/undoTimeline'
  import { planDeepClone } from './lib/models/deepClone'
  import { handleFolderDocumentKeydown } from './lib/navigation/folderNavigation'
  import {
    SECTION_COMMANDS,
    filterSectionCommands,
    type SectionCommandId,
  } from './lib/models/sectionCommands'
  import { fuzzyScore } from './lib/navigation/search'
  import {
    isOwnProfile,
    replaceDirectoryUser,
    replaceManagedUser,
    validUsername,
    type AccountControls,
    type UserEditState,
  } from './lib/models/users'
  import {
    documentId,
    isDocumentId,
    isLocalRowId,
    isRoleSubject,
    isUuidFolderPath,
    roleSubject,
    newColumnId,
    newDocumentId,
    newLocalRowId,
    newSectionId,
    tryDocumentId,
    tryFolderKey,
    tryTableRowKey,
    tryUserId,
    uuidv7,
  } from './lib/models/ids'
  import type {
    ColumnId,
    DocumentId,
    FolderKey,
    LocalRowId,
    SectionId,
    TableRowKey,
    UserId,
  } from './lib/models/ids'
  import type {
    TableCellSetupState,
    TableColumnEditorState,
    ViewSourceEditorState,
  } from './lib/table/tableEditors'
  import {
    pageNameWithIcon,
    PAGE_SECTION_LABELS,
  } from './lib/models/pageModel'
  import { committedTitle } from './lib/models/pageTitle'
  import { sameValue } from './lib/utils/equality'
  import {
    selectAllScope,
    selectAllSelectionScope,
    selectStartScope,
  } from './lib/collab/textSelection'
  import { installTouchDrag } from './lib/drag/touchDrag'
  import {
    CELL_FOCUS_FIELD,
    SELECTION_FIELD,
    collectAwarenessPresence,
    type AwarenessBlockSelection,
    type AwarenessPresence,
    type AwarenessSelectionReport,
  } from './lib/collab/awareness'
  import {
    CARET_ACTIVATED_EVENT,
    caretPublishingAllowed,
    installCaretActivationGuard,
  } from './lib/collab/caretActivation'
  import { UpdateBatcher } from './lib/collab/updateBatcher'
  import {
    createDocumentAccessControl,
    documentMeta,
    filterReadableDocuments as filterReadableSourceDocuments,
    type DocumentMetaJson,
  } from './lib/models/documentAccess'
  import {
    referenceAccessKind,
    referenceVisibility,
    type ReferenceAccessKind,
  } from './lib/models/referenceAccess'
  import {
    buildSidebarRows,
    copyFolderFilter,
    filterFoldersForSearch,
    findFolderByFilterKey,
    findFolderById,
    firstFolderWithFilter,
    firstPageInTree,
    folderRouteKey,
    folderShareChain,
    folderTrail,
    resolveFolderTree,
    sortPathsDescending,
    topLevelFolderIds,
    type ResolvedFolder,
  } from './lib/models/folders'
  import {
    cloneTree,
    collectFolderKeys,
    DEFAULT_INDEX_TREE_TEXT,
    findNodeAtPath,
    findParentNode,
    nextFolderKey,
    parseIndexTree,
    removeNodeAtPath,
    removedFolderKeys,
    renameResolvedFolders,
    treeStructureKey,
    type IndexNode,
    type IndexTree,
  } from './lib/models/indexTree'
  import {
    applyPropertyPatch,
    defaultTablePropertyValue,
    isReservedPropertyName,
    nestedPropertyPaths,
    parsePropertyValue,
    propertyEntry,
    propertyInputValue,
    propertyLabel,
    propertyValueAtPath,
    renamePropertyKey,
    tableColumnType,
    INTERNAL_PROPERTY_KEYS,
    STRUCTURAL_PROPERTY_KEYS,
    type PropertyType,
  } from './lib/models/properties'
  import {
    nestedPropertyReferences,
    nestedReferences,
    referenceDisplayValue,
    referenceKey,
    referenceSection,
    referenceSections,
    referenceValueKey,
    CIRCULAR_REFERENCE,
    LINK_UNAVAILABLE,
    REDACTED_REASON,
    REDACTED_REFERENCE,
    type PageReference,
  } from './lib/models/references'
  import { linkedDocumentIds } from './lib/api/offlineLinks'
  import {
    movedReferences,
    referenceIdentity,
    type ReferenceState,
  } from './lib/models/referenceState'
  import { caretColumnX } from './lib/navigation/caretColumn'
  import {
    checklistLabelEditor,
    focusAdjacentChecklistEntry as focusAdjacentChecklist,
    focusAdjacentPageSection as focusAdjacentSection,
  } from './lib/navigation/pageSectionFocus'
  import {
    cellFocusKeyFromTarget,
    flashTarget,
    focusBlockEnd,
    focusChecklistDraftLabel,
    focusChecklistLabel,
    focusElementForKey,
    focusKeyFromSelection,
    focusKeyFromTarget,
    focusSectionTarget,
    focusTableCell,
    focusTableCellEditorOnMount,
    focusTextSection,
    isTextEntryTarget,
    routeFocusKeyFromTarget,
    shouldClearSectionFocus,
    scrollToTarget,
    tableCellPositionFromTarget,
  } from './lib/navigation/focusNavigation'
  import {
    adjacentTableCell,
    parseTableCellClipboard,
    parseTableCellFocusKey,
    TABLE_CELL_CLIPBOARD_MIME,
    TABLE_CELL_FOCUS_PREFIX,
    tableCellCanWrite as linkedTableCellCanWrite,
    tableCellChecklistSource,
    tableCellClipboardHtml,
    tableCellClipboardText,
    tableCellConfig as linkedTableCellConfig,
    tableCellEmptyValue,
    tableCellFocusKey,
    tableCellKey,
    tableCellNextValue,
    tableCellPastedValue,
    tableCellRedacted as linkedTableCellRedacted,
    tableCellReferenceDisplay,
    tableCellSelectionText,
    tableCellValueFromHtml,
    tableCellValueUnchanged,
    tableDocValuesAfterSave,
    tableOwnedPageIds,
    tableRowBinding,
    tableRowStoredTitle,
    tabAdjacentTableCell,
    tableCellDisplayEmpty,
    tableCellIsColumnBinding,
    tableCellValueForColumn,
    tableColumnNameConflict,
    tableColumnPathHolder,
    serializeTableCellClipboard,
    type TableCellDirection,
  } from './lib/table/tableCells'
  import {
    cellEditorMinWidth,
    floatCellEditor,
  } from './lib/table/cellEditorSurface'
  import { CellEditSaves } from './lib/table/cellEditSaves.svelte'
  import { requestColumnWidthReset } from './lib/table/columnResize.svelte'
  import { avatarColor } from './lib/utils/avatar'
  import {
    applySelectAllScope,
    handleTextSelectAll,
  } from './lib/navigation/selectAll'
  import { activeSelectionReport } from './lib/collab/textSelectionState'
  import {
    readPageState,
    syncPendingUpdates,
    withDocumentSocket,
    withPageSocket,
    writeTemplatePageBlocks,
    writeTemplateProperties,
  } from './lib/api/documentSockets'
  import {
    copyTextFallback,
    readClipboardContents,
    writeClipboardContents,
  } from './lib/utils/clipboard'
  import { createEmojiDrawer } from './lib/components/common/emojiDrawer.svelte'
  import {
    activityName,
    displayValue,
    formatTime,
  } from './lib/utils/format'
  import {
    arrangeMoveOffset,
    arrangeSelectionOffset,
    nearestDropCenter,
    pageSectionDropIndexAt,
    planSectionGroupMove,
    rowDropTargetAtY,
  } from './lib/drag/arrange'
  import { setDragPreview } from './lib/drag/dragImage'
  import {
    beginInternalDrag,
    endInternalDrag,
    suppressInternalDrag,
  } from './lib/drag/internalDrag'
  import {
    isSameInsertion,
    moveItemByOffset,
    reorderItems,
  } from './lib/drag/reorder'
  import {
    checklistDoneProperty,
    checklistDoneState,
    checklistEntryMapping,
    checklistEntryPathIsProperty,
    checklistEntryValue,
    checklistLabelValue,
    checklistPropertyValue,
    checklistValueIsProperty,
    checklistValueMatches,
    withChecklistEntryMapping,
    type ChecklistDraft,
    type ChecklistEntryEditor,
    type ChecklistItemState,
  } from './lib/models/checklist'
  import {
    MAX_CHECKLIST_INDENT,
    checklistIndent,
    checklistSubtreeEnd,
    indentChecklistEntries,
    moveChecklistSubtree,
    normalizeChecklistIndents,
  } from './lib/models/checklistIndent'
  import { checklistViewItems } from './lib/models/checklistView'
  import {
    DocumentSocket,
    markTransportOffline,
    markTransportOnline,
    parseSections,
    reconnectAccess,
    subscribeConnectionStatus,
    type DocumentEventMessage,
    type SectionEventMessage,
    type LogEntry,
    type SocketStatus,
    type SubscriptionMode,
  } from './lib/api/socket'
  import {
    WorkspaceClient,
    type DocumentBatchOperation,
  } from './lib/api/workspaceSocket'
  import {
    forgetObjectRelationsCache,
    mergeQueuedMutations,
    type RelationMutation,
  } from './lib/api/workspaceQueue'
  import {
    isChecklistView,
    isReferenceAnnotation,
    type ActivityPerson,
    type DocumentActivity,
    type DocumentSummary,
    type ModeKind,
    type SectionType,
    type HistoryEvent,
    type ReferenceAnnotation,
    type SimpleSectionType,
    type Snapshot,
    type WatchedSection,
    type WhoAmI,
    type UserSummary,
    type UserDirectoryEntry,
    type CreatedInvitation,
    type InvitationSummary,
    type RoleSummary,
    type AccessRelation,
    type InheritedAccess,
    type PageSectionEntry,
    type PageTemplateOptions,
    type TableColumnConfig,
    type TableRowConfig,
    type TableCellConfig,
    type TableSectionConfig,
  } from './lib/models/types'
  import {
    WasmAccessControl,
    WasmCrdtDocument,
    errorText,
    initWasm,
    localCredentialVerifier,
    parseSnapshot,
    verifyLocalCredential,
  } from './lib/api/wasm'
  import {
    Awareness,
    applyAwarenessUpdate,
    encodeAwarenessUpdate,
  } from 'y-protocols/awareness'
  import * as Y from 'yjs'

  type PageSectionKey = string
  type HeadingLevel = 1 | 2 | 3

  interface LocalAuth {
    user_id: UserId
    username: string
    role: string
    salt: string
    verifier: string
  }

  const PAGE_CONTENT_TYPE = 'page'
  const INDEX_CONTENT_TYPE = 'workspace-index'
  const INDEX_TEMPLATE_SECTIONS: Record<string, SectionType> = {
    title: 'string',
    tree: 'string',
    scratch: 'string',
  }
  const DEV_TOOLS_ENABLED =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).has('devtools')
  const PAGE_TEMPLATE_SECTIONS: Record<string, SectionType> = {
    checklist: 'array',
    scratch: 'string',
  }
  const SIDEBAR_DEFAULT_WIDTH = 260
  const SIDEBAR_MIN_WIDTH = 200
  const SIDEBAR_MAX_WIDTH = 520
  const SIDEBAR_MOBILE_BREAKPOINT = 860

  let sidebarWidth = $state(
    clampSidebarWidth(readJson<number>('sidebarWidth', SIDEBAR_DEFAULT_WIDTH)),
  )
  let sidebarResizing = $state(false)
  let sidebarResizeStartX = 0
  let sidebarResizeStartWidth = SIDEBAR_DEFAULT_WIDTH
  let mobileSidebarOpen = $state(false)
  let tocOpen = $state(false)
  let tocAvailable = $state(false)

  let booting = $state(true)
  let bootError = $state('')
  let session = $state<WhoAmI | null>(null)
  let publicMode = $state(false)
  let loginUsername = $state('')
  let loginPassword = $state('')
  let loginError = $state('')
  let localAuth = $state<LocalAuth | null>(
    readJson<LocalAuth | null>('localAuth', null),
  )
  let accessRelations = $state<AccessRelation[]>(
    readJsonArray<AccessRelation>('accessRelations'),
  )
  let accessControl = $state.raw<WasmAccessControl | null>(null)
  let accessRelationsFetchedAt = 0
  let accessRelationsFetchedFor = ''
  let offlineLoginAvailable = $state(false)
  let loggingIn = $state(false)

  let setupRequired = $state(false)
  let setupUsername = $state('')
  let setupPassword = $state('')
  let setupPasswordConfirm = $state('')
  let setupUsernameError = $state('')
  let setupPasswordError = $state('')
  let setupPasswordConfirmError = $state('')
  let setupBusy = $state(false)

  let invitationCode = $state<string | null>(null)
  let invitationLoading = $state(false)
  let invitationError = $state('')
  let invitationUsername = $state('')
  let invitationUsernamePinned = $state(false)
  let invitationPassword = $state('')
  let invitationPasswordConfirm = $state('')
  let invitationUsernameError = $state('')
  let invitationPasswordError = $state('')
  let invitationPasswordConfirmError = $state('')
  let invitationBusy = $state(false)

  let collabDoc = $state.raw<Y.Doc | null>(null)
  let collabAwareness = $state.raw<Awareness | null>(null)
  let collabUser = $state<{ id?: UserId; name: string; color: string } | null>(null)
  const collabUpdateBatchers = new Map<DocumentSocket, UpdateBatcher>()
  let awarenessUsers = $state<AwarenessPresence[]>([])
  let focusedSections = $state.raw<Record<string, AwarenessPresence[]>>({})
  let remoteCellFocus = $state.raw<Record<string, AwarenessPresence[]>>({})
  let remoteSelections = $state.raw<
    Record<string, AwarenessBlockSelection[]>
  >({})
  let collabFocusKey: string | null = null
  let collabCellFocusKey: string | null = null
  let collabSelectionSignature = ''
  let collabSelectionFrame = 0
  let pointerSelectAllContainer: HTMLElement | null = null
  let pageActivity = $state<DocumentActivity | null>(null)

  let documents = $state<DocumentSummary[]>(
    readJsonArray<DocumentSummary>('documents'),
  )
  // Pages fetched on demand because a reference or a table cell points at them
  // before the workspace list includes them (for example a page created in
  // another tab). Kept separate from `documents`, which mirrors the list.
  let hydratedDocuments = $state<Record<DocumentId, DocumentSummary>>({})
  // Targets the server answered as missing or unreadable. Kept until the
  // access snapshot changes so a denied page is not requested on every render.
  let deniedReferenceIds = $state<Record<DocumentId, true>>({})
  // Bumped whenever memoized reference decisions are dropped, so render paths
  // that read `canReadReference` re-evaluate instead of keeping a stale denial.
  let referenceAccessVersion = $state(0)
  const pendingDocumentRequests = new Set<DocumentId>()
  // Retry backoff for metadata requests that failed transiently, so a flaky
  // server does not trigger a request on every render.
  const failedDocumentRequests = new Map<DocumentId, number>()
  // True only while `documents` mirrors a full online list. The offline view
  // is deliberately filtered and must not replace the cached full list.
  let documentsComplete = $state(false)
  let selectedId = $state<DocumentId | null>(null)
  let pageCanWrite = $state(true)
  let pageAccessCache = $state<
    Record<DocumentId, { read: boolean; write: boolean }>
  >(readJson('pageAccess', {}))
  // Pages rotate through the offline cache by access time. Per-page policies
  // can pin a page into the set or exclude it entirely. `offlineDocuments` is
  // still written from the effective set for the local workspace and WASM
  // core.
  let offlineRecent = $state<RecentOfflineDocument[]>(
    readRecentOfflineDocuments(),
  )
  let offlinePolicies = $state<Record<string, OfflinePagePolicy>>(
    readOfflinePagePolicies(),
  )
  let offlineCacheConfigured = $state(
    readJson<unknown>('offlineRecent', null) !== null ||
      Object.keys(readOfflinePagePolicies()).length > 0,
  )
  let offlineDocumentIds = $derived(
    effectiveOfflineDocumentIds(offlineRecent, offlinePolicies),
  )
  // Linked pages (reference targets, view sources, checklist items, table
  // cells) kept cached and authorized alongside the rotation.
  let offlineDependencyIds = $state<DocumentId[]>(readOfflineDependencyIds())
  let offlineLimit = $state(readOfflineDocumentLimit())
  let offlineStatus = $state<
    Record<DocumentId, 'idle' | 'caching' | 'cached' | 'error'>
  >({})
  let offlineAccessMetas = $state<DocumentMetaJson[]>(
    readJson<{ documents?: DocumentMetaJson[] }>('offlineAccess', {})
      .documents ?? [],
  )
  let documentMetadata = $state<Record<DocumentId, DocumentSummary>>({})
  let documentDeletedAt = $state<Record<DocumentId, string | null>>({})

  let pageTitles = $state<Record<DocumentId, string>>(
    readJson<Record<string, string>>('pageTitles', {}),
  )
  const metadataSockets = new Map<DocumentId, DocumentSocket>()
  let creatingPage = $state(false)
  let devToolsOpen = $state(false)

  let indexId = $state<DocumentId | null>(
    tryDocumentId(readJson<string | null>('indexId', null)),
  )
  let indexTitle = $state('planrs')
  let indexStatus = $state<SocketStatus | 'idle'>('idle')
  let indexError = $state('')
  let indexReady = $state(false)
  let indexTree = $state<IndexTree>(
    readJson<IndexTree>('indexTree', { nodes: [] }),
  )
  let indexTreeDraft = createDraft('')
  let indexDocument = $state.raw<WasmCrdtDocument | null>(null)
  let indexSocket: DocumentSocket | null = null
  let indexSnapshot: Snapshot | null = null
  let lastIndexStructure = ''
  let indexResolveTimer: ReturnType<typeof setTimeout> | null = null

  let pageTree = $state<ResolvedFolder[]>([])
  let pageFolderMap = $state<Record<DocumentId, string>>({})
  const storedSidebarCollapsedFolders = readJson<unknown>(
    'sidebarCollapsedFolders',
    [],
  )
  let sidebarCollapsedFolders = $state<string[]>(
    Array.isArray(storedSidebarCollapsedFolders)
      ? storedSidebarCollapsedFolders.filter(
          (id): id is string => typeof id === 'string',
        )
      : [],
  )
  const collapsedFolderIdSet = $derived(new Set(sidebarCollapsedFolders))
  let selectedFolderId = $state<string | null>(null)
  let profileUserId = $state<UserId | null>(null)
  let networkOnline = $state(
    typeof navigator === 'undefined' || navigator.onLine,
  )
  // Feature code uses this socket; it never branches on connectivity itself.
  const workspace = new WorkspaceClient({
    isOnline: () => networkOnline,
    onOffline: () => {
      networkOnline = false
    },
    onMutationRejected: (error) => {
      showError(`Access change rejected: ${errorText(error)}`)
      void refreshAccessRelations(true)
    },
    // DR-0022: a document made offline is now on the server. Send what was
    // written to it meanwhile, whether or not it is on screen.
    onDocumentSynced: (id) => {
      void syncPendingUpdates(id).catch(() => undefined)
    },
    onTrashRejected: (_id, action, error) => {
      // Already in that state or gone: nothing the user needs to act on.
      if (/not found/i.test(errorText(error))) return
      showError(
        action === 'delete'
          ? `A page moved to the trash offline could not be trashed on the server: ${errorText(error)}`
          : `A page restored offline could not be restored on the server: ${errorText(error)}`,
      )
    },
    onDocumentRejected: (id, error) => {
      // The server will never hold this document, so its local copy and the
      // edits queued for it cannot be kept.
      documents = documents.filter((document) => document.id !== id)
      void forgetDocument(id)
      showError(
        `Something created offline could not be saved to the server and was removed: ${errorText(error)}`,
      )
    },
  })

  // When an API call has proven the network is down, stop waiting on the
  // WebSocket and let reference, checklist, and table subscriptions read the
  // local cache immediately. Clear that state when connectivity returns so an
  // already-open socket is not left reporting itself as offline.
  $effect(() => {
    if (networkOnline) markTransportOnline()
    else markTransportOffline()
  })
  const cachedRouteHash = readCachedRoute()
  const parsedHashRoute = location.hash ? parseRoute(location.hash) : null
  let pendingRoute =
    parsedHashRoute ??
    (cachedRouteHash ? parseRoute(cachedRouteHash) : null)
  let initialRouteDone = $state(false)
  let routeApplying = $state(false)
  let lastAppliedHash = location.hash
  let focusedSectionKey = $state<string | null>(
    pendingRoute?.pageId ? pendingRoute.focus : null,
  )
  // Firefox cancels an in-progress text selection when the route hash changes
  // mid-gesture. Focus arrives on pointer-down, so hold the hash update until
  // the pointer is released.
  let pointerGestureActive = $state(false)
  let suppressFocusClearUntil = 0
  let flushingProperties = false
  let creatingFolderParentId = $state<string | null>(null)
  let renamingFolderId = $state<string | null>(null)
  let renamingPageId = $state<DocumentId | null>(null)
  let selectedPageIds = $state<DocumentId[]>([])
  let selectionAnchorId = $state<DocumentId | null>(null)
  let selectedFolderIds = $state<string[]>([])
  let folderSelectionAnchorId = $state<string | null>(null)
  let bulkBusy = $state(false)
  let contextMenu = $state<{
    x: number
    y: number
    target: ContextTarget
  } | null>(null)
  const emojiDrawer = createEmojiDrawer()
  let confirmDialog = $state<ConfirmOptions | null>(null)
  let confirmBusy = $state(false)
  const pendingPageRenames = new Map<string, string>()
  let dragging = $state<
    | { kind: 'pages'; ids: DocumentId[] }
    | { kind: 'folders'; ids: string[] }
    | null
  >(null)
  let dropTargetId = $state<string | null>(null)
  let dropPosition = $state<'inside' | 'before' | 'after'>('inside')
  let treeResolving = $state(false)
  let treeError = $state('')
  let orphanStatus = $state('')
  let orphanRunning = $state(false)
  let resolvedPageIds = $state<DocumentId[]>([])
  let treeResolveToken = 0
  let documentsSyncedAt = 0
  let documentsSyncPromise: Promise<DocumentSummary[]> | null = null

  let trashOpen = $state(false)
  let trashDocuments = $state<DocumentSummary[]>([])
  let trashLoading = $state(false)
  let trashError = $state('')

  let documentSearchQuery = $state('')

  let settingsOpen = $state(false)
  let settingsTab = $state<SettingsTab>('user')
  let offlineStorage = $state<OfflineDocumentUsage[]>([])
  let offlineStorageLoading = $state(false)
  let offlineStorageError = $state('')
  let offlineStorageNotice = $state('')
  let offlineStorageQuota = $state<{
    usage: number
    quota: number
  } | null>(null)
  let offlineStorageBusy = $state<string | null>(null)
  // Cached local storage may come from an older build or another browser
  // profile. Treat a non-array value as empty rather than letting a component
  // crash while rendering the share dialog.
  // Keep the last member list so the share dialog still lists people offline.
  let managedUsers = $state<UserSummary[]>(
    readJsonArray<UserSummary>('userSummaries'),
  )
  let userDirectory = $state<UserDirectoryEntry[]>(
    readJsonArray<UserDirectoryEntry>('users'),
  )
  let usersLoading = $state(false)
  let usersError = $state('')
  let roles = $state<RoleSummary[]>([])
  let inviteRoleDraft = $state('member')
  let inviteUsernameDraft = $state('')
  let pinInviteUsername = $state(false)
  let creatingInvitation = $state(false)
  let invitations = $state<InvitationSummary[]>([])
  let invitationsLoading = $state(false)
  let invitationsError = $state('')
  let invitationNotice = $state('')
  let archivingInvitationId = $state<string | null>(null)
  let createdInvitation = $state<CreatedInvitation | null>(null)
  let createdInvitationLink = $state('')
  let editingUser = $state<UserEditState | null>(null)
  let savingUser = $state(false)
  let shareTarget = $state<{
    kind: 'document' | 'folder'
    id: DocumentId | FolderKey
    label: string
  } | null>(null)
  let shareRelations = $state<Record<string, string>>({})
  let shareOwnerId = $state<UserId | null>(null)
  let shareInherited = $state<InheritedAccess[]>([])
  let shareDraft = createDraft<Record<string, string>>({}, sameRecord)
  let shareSaving = $state(false)
  let shareError = $state('')
  let shareNotice = $state('')
  let shareDirty = $derived(shareDraft.dirty)
  let shareRoles = $derived(
    [
      ...new Set([
        'admin',
        'member',
        ...managedUsers
          .map((user) => user.role)
          .filter((role) => role.trim() !== ''),
      ]),
    ].sort((left, right) => {
      if (left === right) return 0
      if (left === 'admin') return -1
      if (right === 'admin') return 1
      return left.localeCompare(right)
    }),
  )

  let connectionStatus = $state<SocketStatus | 'idle'>('idle')
  let connectionDetail = $state('')
  let transportStatus = $state<SocketStatus | 'idle'>('idle')
  let transportDetail = $state('')
  let connectionMenuOpen = $state(false)
  let pendingSyncCount = $state(0)
  let pendingSyncLoading = $state(false)
  let pendingSyncLoaded = $state(false)
  let connectionOnline = $derived(transportStatus === 'open' && networkOnline)
  let connectionLabel = $derived(
    connectionOnline
      ? 'Connected'
      : transportStatus === 'connecting' && networkOnline
        ? 'Connecting…'
        : 'Offline',
  )
  let pendingSyncLabel = $derived.by(() => {
    if (pendingSyncLoading) return 'Checking pending changes…'
    if (pendingSyncCount === 0) return 'Everything is synced.'
    return `${pendingSyncCount} change${pendingSyncCount === 1 ? '' : 's'} queued to sync.`
  })
  let mode = $state<ModeKind>('document')
  let sectionNames = $state('')
  let watchedSections = $state<Record<string, WatchedSection>>({})
  let deltaCount = $state(0)
  let documentEventCount = $state(0)
  let sectionEventCount = $state(0)

  let crdt: WasmCrdtDocument | null = null
  let socket: DocumentSocket | null = null
  let connectToken = 0
  // The connection whose document is installed in `crdt`, and the updates
  // that arrived for the current connection before that happened.
  let loadedToken = -1
  let earlyUpdates: Array<{ token: number; update: Uint8Array }> = []
  let initialLoaded = $state(false)
  let snapshot = $state<Snapshot>({ shape: null, sections: {}, properties: {}, blocks: null })
  let editorError = $state('')
  let editorNotice = $state('')
  let noticeTone = $state<'success' | 'warning' | 'error'>('success')
  let noticeTimer: ReturnType<typeof setTimeout> | null = null
  let rawSnapshot = $state('')
  let showRawSnapshot = $state(false)

  let titleDraft = createDraft('')
  let titleEditing = $state(false)
  let checklistDragKey = $state<string | null>(null)
  let checklistDragSection = $state<PageSectionKey | null>(null)
  let checklistDrop = $state<{ index: number } | null>(null)
  let pendingChecklistReorderFocus = $state<{
    targetId: string
    key: string
  } | null>(null)
  let pageSectionDrag = $state<PageSectionKey | null>(null)
  let pageSectionDragKeys = $state<PageSectionKey[]>([])
  let pageSectionDrop = $state<{ index: number } | null>(null)
  let pageReorderMode = $state(false)
  let arrangeActiveSection = $state<PageSectionKey | null>(null)
  let arrangeSelection = $state<PageSectionKey[]>([])
  let arrangeActiveEntry = $derived(
    arrangeActiveSection ? findPageSection(arrangeActiveSection) : null,
  )
  let newSectionAfterKey = $state<PageSectionKey | null>(null)
  let newSectionDraft = createDraft('')
  let newSectionMenuIndex = $state(0)
  let richTextReferences = $state<Record<string, PageReference[]>>({})
  let referenceValues = $state<Record<string, string>>({})
  const referenceValueSockets = new Map<string, DocumentSocket>()
  const referenceRawValues = new Map<string, unknown>()
  const referenceDependencies = new Map<string, string[]>()
  let sectionDrafts = createDraft<Record<string, string>>({}, sameRecord)
  let headingDrafts = createDraft<Record<string, string>>({}, sameRecord)
  const sectionSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // The block a slash command just inserted, while Ctrl+Z can still take the
  // command back. Typing or choosing another command clears it.
  let pendingSectionCommandUndo: (() => void) | null = null
  // Also holds the undo of a cut that removed checklist entries or crossed
  // blocks: its parts live in different histories, so the next Ctrl+Z on the
  // page runs them together.
  let pendingChecklistPasteUndo: (() => void) | null = null
  // Indenting and reordering happen outside the label editor, so the next undo
  // (and then redo) in that editor must reach the page history instead of the
  // editor's own text history. Typing, or any other page action, clears it.
  let pendingChecklistIndentHistory: 'undo' | 'redo' | null = null
  /** Page-level history for opaque block and checklist operations. */
  interface PageHistoryEntry {
    undo: () => Promise<void> | void
    redo: () => Promise<void> | void
  }
  let pageHistory: PageHistoryEntry[] = []
  let pageRedoHistory: PageHistoryEntry[] = []
  let replayingPageHistory = false
  // While set, history entries are gathered here instead of pushed, so a
  // multi-part operation can record them as one step.
  let pageHistoryGroup: PageHistoryEntry[] | null = null
  const pageHistoryOwner = {}
  function pushPageHistory(entry: PageHistoryEntry): void {
    if (replayingPageHistory) return
    if (pageHistoryGroup) {
      pageHistoryGroup.push(entry)
      return
    }
    pageHistory = [...pageHistory.slice(-99), entry]
    pageRedoHistory = []
    pendingChecklistIndentHistory = null
    // FR-SECTION-051: place this step among the text edits around it.
    pageUndoTimeline.record(pageHistoryOwner, stepPageHistory)
  }

  /**
   * A cut removes several entries synchronously. Batch those inverse
   * operations into one history step so a single Ctrl+Z restores the whole cut.
   */
  let pendingHistoryBatch: PageHistoryEntry[] = []
  let historyBatchScheduled = false
  function pushPageHistoryBatched(entry: PageHistoryEntry): void {
    if (replayingPageHistory) return
    if (pageHistoryGroup) {
      pageHistoryGroup.push(entry)
      return
    }
    pendingHistoryBatch = [...pendingHistoryBatch, entry]
    if (historyBatchScheduled) return
    historyBatchScheduled = true
    queueMicrotask(() => {
      historyBatchScheduled = false
      const entries = pendingHistoryBatch
      pendingHistoryBatch = []
      if (entries.length === 0) return
      if (entries.length === 1) {
        const only = entries[0]
        if (only) pushPageHistory(only)
        return
      }
      pushPageHistory({
        undo: async () => {
          for (const item of entries.toReversed()) await item.undo()
        },
        redo: async () => {
          for (const item of entries) await item.redo()
        },
      })
    })
  }
  async function stepPageHistory(direction: 'undo' | 'redo'): Promise<void> {
    const stack = direction === 'undo' ? pageHistory : pageRedoHistory
    const entry = stack.at(-1)
    if (!entry) return
    // A direct step (not one the timeline asked for) still moves in its order.
    pageUndoTimeline.moved(pageHistoryOwner, direction)
    replayingPageHistory = true
    try {
      if (direction === 'undo') {
        pageHistory = pageHistory.slice(0, -1)
        await entry.undo()
        pageRedoHistory = [...pageRedoHistory, entry]
      } else {
        pageRedoHistory = pageRedoHistory.slice(0, -1)
        await entry.redo()
        pageHistory = [...pageHistory, entry]
      }
    } finally {
      replayingPageHistory = false
    }
  }
  function handlePageHistoryShortcut(event: KeyboardEvent): boolean {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return false
    const key = event.key.toLowerCase()
    const undo = key === 'z' && !event.shiftKey
    const redo = (key === 'z' && event.shiftKey) || key === 'y'
    if (!undo && !redo) return false
    const target = event.target
    const editable =
      target instanceof Element
        ? target.closest(
            '.rich-text-content, textarea, input:not([type="checkbox"])',
          )
        : null
    // Checklist, table, and view blocks render inside the page editor's root.
    // A row or checkbox there is block chrome, not text the editor can undo.
    const blockChrome =
      editable?.matches('[data-flow-editor]') === true &&
      target instanceof Element &&
      target.closest('[data-section-widget-frame]') !== null
    if (editable && !blockChrome) return false
    const direction = undo ? 'undo' : 'redo'
    if (!pageUndoTimeline.can(direction)) return false
    event.preventDefault()
    event.stopPropagation()
    void pageUndoTimeline.step(direction)
    return true
  }
  // Bumped when an undo makes the section list authoritative again, so flow
  // editors drop virtual section nodes the command left behind.
  let flowRevision = $state(0)
  let propertyDrafts = createDraft<Record<string, string>>({}, sameRecord)
  let editingProperty = $state<string | null>(null)
  let propertyNameDraft = $state('')
  let propertyRenamePending: string | null = null
  let propertyBlurTimer: ReturnType<typeof setTimeout> | null = null
  let newPropertyName = $state('')
  let newPropertyValue = $state('')
  let newPropertyReference = $state<unknown>(null)
  let newPropertyType = $state<PropertyType>('string')
  let titleSaveTimer: ReturnType<typeof setTimeout> | null = null

  let shapeName = $state('page')
  let shapeSections = $state<{ name: string; type: SimpleSectionType }[]>([
    { name: 'title', type: 'string' },
  ])
  let selectedSection = $state('')
  let valueDraft = createDraft('')
  let rawJson = $state(false)
  let refTarget = $state('')
  let refSection = $state('')

  let references = $state<ReferenceState[]>([])
  let resolvers = new Map<string, DocumentSocket>()
  let referenceEpoch = 0

  let history = $state<HistoryEvent[]>([])
  let historyCursor = $state<string | null>(null)
  let historyLoading = $state(false)
  let historyError = $state('')
  let historyRequest = 0
  let historyTimer: ReturnType<typeof setTimeout> | null = null
  let pageMetaRefreshTimer: ReturnType<typeof setTimeout> | null = null

  let stressCount = $state(20)
  let stressSection = $state('')
  let stressStatus = $state('')
  let stressRunning = $state(false)
  let largeStatus = $state('')
  let largeRunning = $state(false)

  let logEntries = $state<LogEntry[]>([])

  let stringSections = $derived(
    snapshot.shape
      ? Object.entries(snapshot.shape.sections)
          .filter(([, type]) => type === 'string')
          .map(([name]) => name)
      : [],
  )
  let sortedDocuments = $derived(
    documents.toSorted(
      (left, right) =>
        Date.parse(right.updated_at) - Date.parse(left.updated_at),
    ),
  )
  let documentsById = $derived.by(() => {
    const map = new Map(documents.map((document) => [document.id, document]))
    for (const document of Object.values(hydratedDocuments)) {
      if (!map.has(document.id)) map.set(document.id, document)
    }
    return map
  })
  let selectedDocument = $derived(
    (selectedId ? documentsById.get(selectedId) : undefined) ??
      (selectedId ? (documentMetadata[selectedId] ?? null) : null),
  )
  let selectedDeletedAt = $derived(
    selectedId
      ? selectedId in documentDeletedAt
        ? (documentDeletedAt[selectedId] ?? null)
        : (selectedDocument?.deleted_at ?? null)
      : null,
  )
  let selectedOffline = $derived(
    selectedId ? offlineDocumentIds.includes(selectedId) : false,
  )
  let selectedOfflinePolicy = $derived<OfflinePagePolicy>(
    selectedId ? (offlinePolicies[selectedId] ?? 'auto') : 'auto',
  )
  let selectedOfflineStatus = $derived(
    selectedOfflinePolicy === 'excluded'
      ? 'idle'
      : selectedId
        ? (offlineStatus[selectedId] ??
            (selectedOffline ? 'cached' : 'idle'))
        : 'idle',
  )
  let selectedOfflineLabel = $derived(
    selectedOfflinePolicy === 'excluded'
      ? 'Excluded from offline cache · Change offline options'
      : selectedOfflinePolicy === 'pinned'
        ? selectedOfflineStatus === 'caching'
          ? 'Saving pinned page for offline use…'
          : selectedOfflineStatus === 'error'
            ? 'Pinned page; offline copy failed and will retry when online'
            : 'Always available offline · Change offline options'
        : !selectedOffline
          ? networkOnline
            ? 'Will be available offline after it loads'
            : 'Not cached for offline use'
          : selectedOfflineStatus === 'caching'
            ? 'Saving page for offline use…'
            : selectedOfflineStatus === 'error'
              ? 'Offline copy failed; open the page again when online'
              : session
                ? 'Available offline · Change offline options'
                : 'Available offline',
  )
  let offlineStorageRows = $derived.by(() => {
    const access = new Map<string, number>(
      offlineRecent.map((entry) => [entry.id, entry.accessedAt]),
    )
    const usage = new Map<string, OfflineDocumentUsage>(
      offlineStorage.map((entry) => [entry.id, entry]),
    )
    // Page rules must stay visible even when the page has no cached state yet.
    for (const [id, policy] of Object.entries(offlinePolicies)) {
      if (policy === 'auto' || !isDocumentId(id) || usage.has(id)) continue
      usage.set(id, {
        id,
        stateBytes: 0,
        pendingCount: 0,
        pendingBytes: 0,
        updatedAt: 0,
      })
    }
    return [...usage.values()]
      .map((entry) => ({
        ...entry,
        accessedAt: access.get(entry.id) ?? entry.updatedAt,
        inRotation: access.has(entry.id),
        isIndex: entry.id === indexId,
        policy: normalizeOfflinePagePolicy(offlinePolicies[entry.id]),
        title:
          entry.id === indexId
            ? 'Workspace index'
            : isDocumentId(entry.id)
              ? pageTitle(entry.id)
              : entry.id,
      }))
      .sort((left, right) => right.accessedAt - left.accessedAt)
  })
  let offlineStoragePageCount = $derived(
    offlineStorage.filter((entry) => entry.id !== indexId).length,
  )
  let offlineStorageBytes = $derived(
    offlineStorage.reduce(
      (total, entry) => total + entry.stateBytes + entry.pendingBytes,
      0,
    ),
  )
  let propertiesOpen = $state(readJson<boolean>('propertiesOpen', true))
  let pageProperties = $derived.by(() => {
    const stored = selectedDocument?.properties ?? {}
    const crdt = snapshot.properties
    if (crdt && typeof crdt === 'object' && !Array.isArray(crdt)) {
      return {
        ...stored,
        ...(crdt as Record<string, unknown>),
      }
    }
    return stored
  })
  let userPageProperties = $derived(
    Object.entries(pageProperties)
      .filter(
        ([key]) => key !== 'title' && !INTERNAL_PROPERTY_KEYS.has(key),
      )
      .sort(([left], [right]) => left.localeCompare(right)),
  )
  let pagePropertyReferences = $derived(
    nestedPropertyReferences(pageProperties),
  )
  function toggleProperties(): void {
    propertiesOpen = !propertiesOpen
    cacheJson('propertiesOpen', propertiesOpen)
  }
  let trashGroups = $derived.by(() => {
    const groups = new Map<string, DocumentSummary[]>()
    for (const document of trashDocuments) {
      const folder =
        typeof document.properties.folder === 'string'
          ? document.properties.folder
          : ''
      const key = folder || 'root'
      const group = groups.get(key) ?? []
      group.push(document)
      groups.set(key, group)
    }
    return [...groups.entries()]
      .map(([key, items]) => ({
        key,
        label: trashFolderLabel(key),
        items: items.toSorted((left, right) =>
          documentDisplayTitle(left).localeCompare(documentDisplayTitle(right)),
        ),
      }))
      .sort((left, right) => left.label.localeCompare(right.label))
  })
  let propertyDocumentOptions = $derived(
    [...documentsById.values()]
      .filter((document) => canReadReference(document.id))
      .sort((left, right) => pageTitle(left.id).localeCompare(pageTitle(right.id)))
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      })),
  )
  let propertyUserOptions = $derived(
    userDirectory.toSorted((left, right) =>
      left.username.localeCompare(right.username),
    ),
  )
  let currentUserSummary = $derived(
    session
      ? {
          id: session.user_id,
          username: session.username?.trim() || session.user_id,
        }
      : null,
  )
  let pageSections = $derived(snapshot.blocks ?? [])
  let editorSectionCommands = $derived(SECTION_COMMANDS)
  let checklistSourceRef = $derived.by(() => {
    const value = snapshot.sections.checklist
    if (
      isReferenceAnnotation(value) &&
      typeof value.section === 'string'
    ) {
      return value
    }
    if (Array.isArray(value) && value.length === 1) {
      const first = value[0]
      if (
        isReferenceAnnotation(first) &&
        typeof first.section === 'string'
      ) {
        return first
      }
    }
    return null
  })
  let checklistSourceId = $derived<DocumentId | null>(
    checklistSourceRef?.$ref ?? null,
  )
  let checklistSourceSection = $derived(
    checklistSourceRef?.section ?? 'checklist',
  )
  let viewLinks = $derived(
    pageSections.flatMap((section) =>
      section.type === 'view' && section.view ? [section.view] : [],
    ),
  )
  let viewSourcePageOptions = $derived(
    propertyDocumentOptions.filter((option) => option.id !== selectedId),
  )
  let linkedChecklistAnnotations = $state<ReferenceAnnotation[]>([])
  let linkedChecklistItemValues = $state<
    Record<DocumentId, Record<string, unknown>>
  >({})
  let linkedChecklistItemRedacted = $state<Record<DocumentId, boolean>>({})
  let linkedChecklistSocket: DocumentSocket | null = null
  const linkedChecklistItemSockets = new Map<DocumentId, DocumentSocket>()
  let checklistEntryEditor = $state<ChecklistEntryEditor | null>(null)
  let checklistMigrationPage = $state<DocumentId | null>(null)
  let pendingChecklistFocus = $state<string | null>(null)
  let checklistDraft = $state<ChecklistDraft | null>(null)
  // Entries are created one at a time and in the order they were entered, so a
  // fast typist's second entry cannot land above the first.
  let checklistEntryQueue: Promise<void> = Promise.resolve()
  // The label save an Enter in an existing entry must wait for.
  let checklistLabelSave: Promise<void> = Promise.resolve()
  const ownedChecklistPages = new Set<DocumentId>()
  let tableDocValues = $state<Record<DocumentId, Record<string, unknown>>>({})
  let tableDocRedacted = $state<Record<DocumentId, boolean>>({})
  const tableDocSockets = new Map<DocumentId, DocumentSocket>()
  let tableCellEdit = $state<{
    sectionId: string
    rowRef: TableRowKey
    columnId: ColumnId
  } | null>(null)
  let tableCellPointerTarget: HTMLElement | null = null
  // The field whose draft the shared value editor refused to save, with the
  // refused text. While the field still holds that text the cell editor stays
  // open, so the reason stays in front of the writer.
  let tableCellInvalidDraft: { field: HTMLElement; raw: string } | null = null
  // FR-TABLE-047: an open editor builds on its own latest value while the
  // saves before it are still on their way to the row's page.
  const tableCellSaves = new CellEditSaves()
  let tableCellPointerType: string | null = null
  let tableCellClipboardSnapshot: {
    text: string
    html: string
    value: unknown
    at: number
  } | null = null
  let tableColumnEditor = $state<TableColumnEditorState | null>(null)
  // The column whose header menu is open (FR-TABLE-049). The widths are read
  // from the header when the menu opens: they belong to the table block.
  let tableColumnMenu = $state<{
    columnId: ColumnId
    anchor: string
    enter: boolean
    hasWidth: boolean
    anyWidth: boolean
  } | null>(null)
  let tableCellSetup = $state<TableCellSetupState | null>(null)
  let tableColumnDrag = $state<ColumnId | null>(null)
  let tableColumnDrop = $state<{
    columnId: ColumnId
    after: boolean
  } | null>(null)
  let tableRowDrag = $state<TableRowKey | null>(null)
  let tableRowDragSection = $state<string | null>(null)
  let tableRowDrop = $state<{
    rowRef: TableRowKey
    after: boolean
  } | null>(null)
  let viewTableConfigs = $state<Record<string, TableSectionConfig>>({})
  let viewTableStatuses = $state<
    Record<string, 'idle' | 'loading' | 'ready' | 'error'>
  >({})
  let viewTableErrors = $state<Record<string, string>>({})
  const viewTableSockets = new Map<DocumentId, DocumentSocket>()
  const viewTableDocuments = new Map<DocumentId, WasmCrdtDocument>()
  let viewSourceEditor = $state<ViewSourceEditorState | null>(null)
  let viewDraftSection = $state<string | null>(null)
  const ownedTablePages = new Set<DocumentId>()
  // Pages created only to back table rows keep normal value rendering. Every
  // field pulled from any other page renders as a reference to that page.
  let tableRowPageIds = $derived(
    tableOwnedPageIds(documents, tableDocValues),
  )
  let isTemplatePage = $derived(
    snapshot.shape !== null && 'checklist' in snapshot.shape.sections,
  )
  let pageTitleValue = $derived(
    typeof pageProperties.title === 'string' ? pageProperties.title : '',
  )

  let checklistSection = $derived(
    isChecklistView(snapshot.shape?.sections.checklist)
      ? snapshot.shape.sections.checklist
      : null,
  )
  let checklistSupported = $derived(
    checklistSection !== null ||
      snapshot.shape?.sections.checklist === 'array' ||
      pageSections.some(
        (section) =>
          section.type === 'view' && section.view?.section === 'checklist',
      ),
  )
  let checklistLabelName = $derived(
    checklistSection?.sections.label.name ?? 'Label',
  )
  let checklistRefs = $derived(
    Array.isArray(snapshot.sections.checklist)
      ? snapshot.sections.checklist.flatMap((value, index) => {
          if (!isReferenceAnnotation(value) || value.section !== undefined) {
            return []
          }
          return [
            {
              index,
              annotation: value,
              key: referenceKey('checklist', index, value),
            },
          ]
        })
      : [],
  )
  let localChecklistItems = $derived.by(() =>
    checklistRefs.map(({ index, annotation, key }) => {
      const state = references.find((item) => item.key === key)
      const documentValue = state?.value as Snapshot | undefined
      const values =
        state?.values ??
        (documentValue
          ? {
              ...documentValue.sections,
              properties: documentValue.properties,
            }
          : undefined)
      const mapping = checklistEntryMapping(annotation)
      const label = checklistEntryValue(values, mapping.label)
      const done = checklistEntryValue(values, mapping.done)
      return {
        key,
        index,
        indent: checklistIndent(annotation),
        targetId: annotation.$ref,
        mapping,
        values,
        labelIsProperty: checklistValueIsProperty(values, mapping.label),
        ...(state?.redacted
          ? { label: REDACTED_REFERENCE }
          : checklistLabelValue(label, propertyDocumentOptions)),
        done: state?.redacted ? false : checklistDoneState(done),
        loaded: values !== undefined || state?.redacted === true,
        status: state?.status ?? ('connecting' as const),
        error: state?.error,
      }
    }),
  )
  let linkedChecklistItems = $derived(
    linkedChecklistAnnotations.map((annotation, index) => {
      const values = linkedChecklistItemValues[annotation.$ref]
      const redacted =
        linkedChecklistItemRedacted[annotation.$ref] === true
      const mapping = checklistEntryMapping(annotation)
      const label = checklistEntryValue(values, mapping.label)
      const done = checklistEntryValue(values, mapping.done)
      return {
        key: `linked:${index}:${annotation.$ref}`,
        index,
        indent: checklistIndent(annotation),
        targetId: annotation.$ref,
        mapping,
        values,
        labelIsProperty: checklistValueIsProperty(values, mapping.label),
        ...(redacted
          ? { label: REDACTED_REFERENCE }
          : checklistLabelValue(label, propertyDocumentOptions)),
        done: redacted ? false : checklistDoneState(done),
        loaded: values !== undefined || redacted,
        status: values ? ('live' as const) : ('connecting' as const),
        error: undefined,
      }
    }),
  )
  let checklistItems = $derived(
    checklistSourceId ? linkedChecklistItems : localChecklistItems,
  )
  /**
   * Per-block checklist content for view blocks that point at their own
   * checklist document. Direct checklist blocks keep using the page-level
   * source above.
   */
  interface BlockChecklistState {
    sourceId: DocumentId
    section: string
    sectionId: string
    annotations: ReferenceAnnotation[]
    items: ChecklistItemState[]
  }

  function blockChecklistKey(sourceId: DocumentId, section: string) {
    return `${sourceId}|${section}`
  }

  function blockChecklist(sourceId: DocumentId, section: string) {
    return blockChecklists[blockChecklistKey(sourceId, section)] ?? null
  }

  function blockChecklistMaps(key: string): {
    values: Map<DocumentId, Record<string, unknown>>
    redacted: Set<DocumentId>
  } {
    let values = blockChecklistItemValues.get(key)
    if (!values) {
      values = new Map()
      blockChecklistItemValues.set(key, values)
    }
    let redacted = blockChecklistItemRedacted.get(key)
    if (!redacted) {
      redacted = new Set()
      blockChecklistItemRedacted.set(key, redacted)
    }
    return { values, redacted }
  }

  /** Recompute a view's rows from the item values already received. */
  function refreshBlockChecklistItems(key: string): void {
    const state = blockChecklists[key]
    if (!state) return
    const { values, redacted } = blockChecklistMaps(key)
    const items = checklistViewItems(
      state.sectionId,
      state.annotations,
      values,
      redacted,
      propertyDocumentOptions,
    )
    blockChecklists = {
      ...blockChecklists,
      [key]: { ...state, items },
    }
  }

  /**
   * Keep every linked checklist view live. A view reads its source array and
   * each entry page; without these sockets a row added, removed, relabelled, or
   * toggled in the source never reaches an open view.
   */
  function syncBlockChecklistItemSockets(
    key: string,
    sourceId: DocumentId,
    annotations: ReferenceAnnotation[],
  ): void {
    const { values, redacted } = blockChecklistMaps(key)
    let sockets = blockChecklistItemSockets.get(key)
    if (!sockets) {
      sockets = new Map()
      blockChecklistItemSockets.set(key, sockets)
    }
    const active = new Set(annotations.map((annotation) => annotation.$ref))
    for (const [id, socket] of sockets) {
      if (active.has(id)) continue
      socket.close()
      sockets.delete(id)
      values.delete(id)
      redacted.delete(id)
    }
    for (const annotation of annotations) {
      const id = annotation.$ref
      if (sockets.has(id)) continue
      if (!canReadReference(id, sourceId)) {
        redacted.add(id)
        values.set(id, {})
        continue
      }
      const paths = new Set<string>()
      for (const entry of annotations) {
        if (entry.$ref !== id) continue
        const mapping = checklistEntryMapping(entry)
        if (mapping.label !== '') paths.add(mapping.label)
        if (mapping.done !== '') paths.add(mapping.done)
      }
      const socket = new DocumentSocket(
        id,
        { kind: 'sections', sections: ['properties', ...paths] },
        {
          canWrite: () => false,
          onSectionEvent(event) {
            const current = { ...(values.get(id) ?? {}) }
            if (event.present) current[event.section] = event.value
            else delete current[event.section]
            values.set(id, current)
            redacted.delete(id)
            refreshBlockChecklistItems(key)
          },
        },
      )
      sockets.set(id, socket)
      socket.connect()
    }
  }

  /**
   * Show a block checklist's new list of entries. Used for changes that arrive
   * from the list document and for the ones this session writes, so a local
   * change never waits on reading the document back: that read can run ahead
   * of the server saving the write and return the list as it was before.
   */
  function applyBlockChecklistAnnotations(
    key: string,
    sourceId: DocumentId,
    annotations: ReferenceAnnotation[],
  ): void {
    const state = blockChecklists[key]
    if (!state) return
    blockChecklistRevisions.set(key, (blockChecklistRevisions.get(key) ?? 0) + 1)
    blockChecklists = {
      ...blockChecklists,
      [key]: { ...state, annotations },
    }
    syncBlockChecklistItemSockets(key, sourceId, annotations)
    refreshBlockChecklistItems(key)
    void readBlockChecklistItemValues(key, annotations)
      .then(() => refreshBlockChecklistItems(key))
      .catch((error) => {
        editorError = errorText(error)
      })
  }

  function connectBlockChecklistSource(
    key: string,
    sourceId: DocumentId,
    section: string,
  ): void {
    if (blockChecklistSourceSockets.has(key)) return
    const socket = new DocumentSocket(
      sourceId,
      { kind: 'sections', sections: [section] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          if (event.section !== section) return
          applyBlockChecklistAnnotations(
            key,
            sourceId,
            Array.isArray(event.value)
              ? event.value.filter(isReferenceAnnotation)
              : [],
          )
        },
      },
    )
    blockChecklistSourceSockets.set(key, socket)
    socket.connect()
  }

  async function readBlockChecklistItemValues(
    key: string,
    annotations: ReferenceAnnotation[],
  ): Promise<void> {
    const { values, redacted } = blockChecklistMaps(key)
    await Promise.all(
      annotations.map(async (annotation) => {
        if (
          values.has(annotation.$ref) ||
          redacted.has(annotation.$ref)
        ) {
          return
        }
        try {
          const itemInitial = await readPageState(annotation.$ref)
          const itemDocument = new WasmCrdtDocument()
          itemDocument.loadSnapshot(itemInitial)
          const itemSnapshot = parseSnapshot(itemDocument)
          values.set(annotation.$ref, {
            ...itemSnapshot.sections,
            properties: itemSnapshot.properties,
          })
          redacted.delete(annotation.$ref)
        } catch {
          redacted.add(annotation.$ref)
          values.set(annotation.$ref, {})
        }
      }),
    )
  }

  function stopBlockChecklist(key: string): void {
    blockChecklistSourceSockets.get(key)?.close()
    blockChecklistSourceSockets.delete(key)
    const sockets = blockChecklistItemSockets.get(key)
    if (sockets) {
      for (const socket of sockets.values()) socket.close()
      blockChecklistItemSockets.delete(key)
    }
    blockChecklistItemValues.delete(key)
    blockChecklistItemRedacted.delete(key)
    if (key in blockChecklists) {
      const next = { ...blockChecklists }
      delete next[key]
      blockChecklists = next
    }
  }

  function stopAllBlockChecklists(): void {
    for (const key of new Set([
      ...blockChecklistSourceSockets.keys(),
      ...blockChecklistItemSockets.keys(),
      ...Object.keys(blockChecklists),
    ])) {
      stopBlockChecklist(key)
    }
  }

  /**
   * Build the rendered rows for a checklist block from a known annotation
   * list. Writers use this with the annotations they just wrote, so a block
   * never has to read back a document that was created moments ago.
   */
  async function buildBlockChecklistItems(
    sectionId: string,
    annotations: ReferenceAnnotation[],
    key: string,
  ): Promise<ChecklistItemState[]> {
    await readBlockChecklistItemValues(key, annotations)
    const { values, redacted } = blockChecklistMaps(key)
    return checklistViewItems(
      sectionId,
      annotations,
      values,
      redacted,
      propertyDocumentOptions,
    )
  }

  function primeBlockChecklist(
    sourceId: DocumentId,
    section: string,
    sectionId: string,
    annotations: ReferenceAnnotation[],
    items: ChecklistItemState[],
  ): void {
    const key = blockChecklistKey(sourceId, section)
    blockChecklistRevisions.set(key, (blockChecklistRevisions.get(key) ?? 0) + 1)
    blockChecklists = {
      ...blockChecklists,
      [key]: {
        sourceId,
        section,
        sectionId,
        annotations,
        items,
      },
    }
  }

  async function loadBlockChecklist(
    sectionId: string,
    sourceId: DocumentId,
    section: string,
  ): Promise<void> {
    const key = blockChecklistKey(sourceId, section)
    if (blockChecklistLoads.has(key)) return
    blockChecklistLoads.add(key)
    try {
      const revision = blockChecklistRevisions.get(key) ?? 0
      const initial = await readPageState(sourceId)
      if ((blockChecklistRevisions.get(key) ?? 0) !== revision) {
        // The list was set while this read was under way (a paste primes it,
        // a write or a live event replaces it). The read may predate that, so
        // keep what is there and only make sure it stays live.
        const current = blockChecklists[key]
        connectBlockChecklistSource(key, sourceId, section)
        if (current) {
          syncBlockChecklistItemSockets(key, sourceId, current.annotations)
          refreshBlockChecklistItems(key)
        }
        return
      }
      const document = new WasmCrdtDocument()
      document.loadSnapshot(initial)
      const source = parseSnapshot(document)
      const raw = source.sections[section]
      const annotations = Array.isArray(raw)
        ? raw.filter(isReferenceAnnotation)
        : []
      // A first load shows placeholder rows until the entries resolve. A
      // reload keeps the resolved rows and swaps them once the new ones exist.
      const reloading = blockChecklists[key] !== undefined
      if (!reloading) {
        primeBlockChecklist(
          sourceId,
          section,
          sectionId,
          annotations,
          checklistViewItems(
            sectionId,
            annotations,
            new Map(),
            new Set(),
            propertyDocumentOptions,
          ),
        )
      }
      const loaded = blockChecklistRevisions.get(key) ?? 0
      connectBlockChecklistSource(key, sourceId, section)
      syncBlockChecklistItemSockets(key, sourceId, annotations)
      const items = await buildBlockChecklistItems(
        sectionId,
        annotations,
        key,
      )
      const current = blockChecklists[key]
      if (current && (blockChecklistRevisions.get(key) ?? 0) === loaded) {
        blockChecklists = {
          ...blockChecklists,
          [key]: reloading
            ? { ...current, annotations, items }
            : { ...current, items },
        }
      } else if (current) {
        // Replaced while the entries were resolving: show the newer list.
        refreshBlockChecklistItems(key)
      }
    } catch (error) {
      editorError = errorText(error)
    } finally {
      blockChecklistLoads.delete(key)
    }
  }

  function blockChecklistItems(sectionId: string): ChecklistItemState[] {
    const section = pageSections.find((entry) => entry.id === sectionId)
    if (section?.type !== 'view' || section.draft) return checklistItems
    if (section.view?.section !== 'checklist') return checklistItems
    return blockChecklist(section.view.$ref, 'checklist')?.items ?? []
  }

  function blockChecklistForSection(
    sectionId: string,
  ): BlockChecklistState | null {
    const section = pageSections.find((entry) => entry.id === sectionId)
    if (section?.type !== 'view' || section.draft) return null
    if (section.view?.section !== 'checklist') return null
    return blockChecklist(section.view.$ref, 'checklist')
  }

  async function refreshBlockChecklist(sectionId: string): Promise<void> {
    const state = blockChecklistForSection(sectionId)
    if (!state) return
    const key = blockChecklistKey(state.sourceId, state.section)
    blockChecklistItemValues.delete(key)
    blockChecklistItemRedacted.delete(key)
    // Keep the rendered entries while the reload runs. Dropping them unmounts
    // every label editor and the entry being typed, and takes focus with them.
    await loadBlockChecklist(sectionId, state.sourceId, state.section)
  }

  function checklistListFor(sectionId?: string): ReferenceAnnotation[] {
    const block = sectionId ? blockChecklistForSection(sectionId) : null
    if (block) return block.annotations
    if (checklistSourceId) return linkedChecklistAnnotations
    return checklistRefs.map((entry) => entry.annotation)
  }

  async function setChecklistList(
    sectionId: string | undefined,
    next: ReferenceAnnotation[],
  ): Promise<boolean> {
    // Every write to a checklist array goes through here or through the
    // paste/draft paths, so normalize once to keep removed parents from
    // leaving orphaned indents.
    const normalized = normalizeChecklistIndents(next)
    if (sectionId && blockChecklistForSection(sectionId)) {
      return updateBlockChecklistArray(sectionId, () => normalized)
    }
    if (checklistSourceId) {
      await updateLinkedChecklistArray(normalized)
      return true
    }
    applySectionValues([['checklist', normalized]])
    return true
  }

  async function updateBlockChecklistArray(
    sectionId: string,
    change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
  ): Promise<boolean> {
    const state = blockChecklistForSection(sectionId)
    if (!state) return false
    const next = change(state.annotations)
    try {
      await withDocumentSocket(
        state.sourceId,
        (document, socket) => {
          const update = document.setSection(
            state.section,
            JSON.stringify(next),
          )
          if (update.length > 0) socket.sendUpdate(update)
        },
        state.section,
      )
      applyBlockChecklistAnnotations(
        blockChecklistKey(state.sourceId, state.section),
        state.sourceId,
        next,
      )
      return true
    } catch (error) {
      editorError = errorText(error)
      return false
    }
  }
  let checklistEntryPageOptions = $derived.by(() => {
    const editor = checklistEntryEditor
    if (!editor) return []
    const existing = new Set(
      checklistItems
        .filter((item) => item.key !== editor.key)
        .map((item) => item.targetId),
    )
    return sortedDocuments
      .filter(
        (document) =>
          document.id !== selectedId &&
          !existing.has(document.id) &&
          canReadReference(document.id),
      )
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      }))
  })
  let checklistEntryLabelFields = $derived.by(() => {
    const editor = checklistEntryEditor
    if (!editor) return []
    return editor.fields.toSorted((left, right) => {
      const rank = (field: { path: string; type: string }) =>
        field.path === 'title' ? 0 : field.type === 'string' ? 1 : 2
      return (
        rank(left) - rank(right) || left.label.localeCompare(right.label)
      )
    })
  })
  let checklistEntryDoneFields = $derived.by(() => {
    const editor = checklistEntryEditor
    if (!editor) return []
    const fields = editor.fields.filter(
      (field) => field.type === 'boolean',
    )
    if (
      editor.done !== '' &&
      !fields.some((field) => field.path === editor.done)
    ) {
      fields.push(
        editor.fields.find((field) => field.path === editor.done) ?? {
          path: editor.done,
          label: editor.done,
          type: 'field',
        },
      )
    }
    return fields.sort((left, right) => {
      const rank = (field: { path: string }) =>
        field.path === 'done' ? 0 : 1
      return (
        rank(left) - rank(right) || left.label.localeCompare(right.label)
      )
    })
  })
  let checklistEntryLabelOptions = $derived(
    checklistEntryLabelFields.map((field) => ({
      value: field.path,
      label: field.label,
      type: field.type,
      note: field.path.includes('.') ? field.path : '',
    })),
  )
  let checklistEntryDoneOptions = $derived(
    checklistEntryDoneFields.map((field) => ({
      value: field.path,
      label: field.label,
      type: field.type,
      note: field.path.includes('.') ? field.path : '',
    })),
  )
  let tableCellAttributeOptions = $derived.by(() => {
    const setup = tableCellSetup
    if (!setup) return []
    return setup.fields
      .toSorted((left, right) => {
        const rank = (field: { path: string; type: string }) =>
          field.path === 'title' ? 0 : field.type === 'string' ? 1 : 2
        return (
          rank(left) - rank(right) || left.label.localeCompare(right.label)
        )
      })
      .map((field) => ({
        value: field.path,
        label: field.label,
        type: field.type,
        note: field.path.includes('.') ? field.path : '',
      }))
  })
  let activeTableSectionId = $state<string | null>(null)
  let tableSection = $derived(
    pageSections.find(
      (section) =>
        section.id === activeTableSectionId && section.type === 'table',
    ) ??
      pageSections.find((section) => section.type === 'table') ??
      null,
  )
  let tableConfig = $derived<TableSectionConfig>(
    tableSection?.table ?? { columns: [], rows: [], cells: {} },
  )
  let tableConfigs = $derived(
    pageSections.flatMap((section) =>
      section.type === 'table'
        ? [section.table ?? { columns: [], rows: [], cells: {} }]
        : [],
    ),
  )
  const tableFeatureSet = tableFeatures({})
  let tableCellDocOptions = $derived.by(() => {
    const setup = tableCellSetup
    if (!setup) return []
    const options = sortedDocuments
      .filter((document) => canReadReference(document.id))
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      }))
    if (setup.docId && !options.some((option) => option.id === setup.docId)) {
      options.unshift({
        id: setup.docId,
        title: tableRowLabel(setup.docId),
      })
    }
    return options
  })
  let linkOptions = $derived(buildLinkOptions())
  let pageEditedLabel = $derived(
    selectedDocument ? formatTime(selectedDocument.updated_at) : '',
  )
  let selectedFolder = $derived(
    findFolderById(pageTree, selectedFolderId) ?? firstFolderWithFilter(pageTree),
  )
  let searchActive = $derived(documentSearchQuery.trim() !== '')
  let searchPageMatches = $derived.by(() => {
    const query = documentSearchQuery.trim()
    const matched = new Set<string>()
    if (query === '') return matched
    const visit = (folders: ResolvedFolder[]) => {
      for (const folder of folders) {
        const folderKey =
          typeof folder.filter.folder === 'string'
            ? folder.filter.folder
            : ''
        const folderMatches =
          fuzzyScore(folder.name, query) !== null ||
          fuzzyScore(folderKey, query) !== null
        for (const page of folder.pages) {
          if (!canReadReference(page.id)) continue
          if (
            folderMatches ||
            fuzzyScore(pageTitle(page.id), query) !== null
          ) {
            matched.add(page.id)
          }
        }
        visit(folder.children)
      }
    }
    visit(pageTree)
    return matched
  })
  const sidebarRenderRows = $derived(
    buildSidebarRows(
      searchActive
        ? filterFoldersForSearch(pageTree, searchPageMatches)
        : pageTree,
      creatingFolderParentId,
      !searchActive,
      searchActive ? undefined : collapsedFolderIdSet,
      true,
    ),
  )
  let sidebarRows = $derived(sidebarRenderRows.filter((row) => !row.hidden))
  let workspaceTitle = $derived(indexTitle || 'planrs')
  let breadcrumbItems = $derived.by(() => {
    const items: Array<{
      id: string
      label: string
      icon?: string
      documents?: Array<{ id: DocumentId; label: string }>
    }> = []
    if (settingsOpen) {
      items.push({
        id: 'settings',
        label: 'Settings',
        icon: '⚙️',
      })
      return items
    }
    if (profileUserId) {
      items.push({
        id: `profile:${profileUserId}`,
        label: userLabel(profileUserId),
      })
      return items
    }
    const pageId = selectedDocument?.id ?? null
    const folderId = pageId
      ? (pageFolderMap[pageId] ?? null)
      : (selectedFolder?.id ?? null)
    for (const folder of folderTrail(pageTree, folderId)) {
      items.push({
        id: `folder:${folder.id}`,
        label: folder.name,
        icon: folder.icon,
        documents: folderDocuments(folder),
      })
    }
    if (pageId) {
      items.push({ id: `page:${pageId}`, label: pageTitle(pageId) })
    } else if (items.length === 0) {
      items.push({ id: 'pages', label: 'Pages' })
    }
    return items
  })
  $effect(() => {
    // FR-NAV-004
    document.title = tabTitle(authMode ? null : breadcrumbItems.at(-1)?.label)
  })
  let isAdmin = $derived(accessControl?.isAdmin() ?? false)
  // FR-PROFILE-010, FR-PROFILE-011: only the signed-in user's own profile gets
  // the account controls.
  let ownProfileAccount = $derived<AccountControls | null>(
    session && isOwnProfile(session.user_id, profileUserId)
      ? {
          role: session.role ?? 'member',
          online: networkOnline,
          onSaveUsername: saveProfileName,
          onSavePassword: saveProfilePassword,
        }
      : null,
  )
  let isGuest = $derived(publicMode && !session)
  let authMode = $derived(
    booting ||
      setupRequired ||
      invitationCode !== null ||
      (!session && !publicMode),
  )

  function log(entry: LogEntry): void {
    logEntries = [entry, ...logEntries].slice(0, 200)
  }

  function showNotice(
    message: string,
    tone: 'success' | 'warning' | 'error' = 'success',
  ): void {
    editorNotice = message
    noticeTone = tone
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => {
      editorNotice = ''
      noticeTone = 'success'
      noticeTimer = null
    }, 4000)
  }

  function showWarning(message: string): void {
    showNotice(message, 'warning')
  }

  function showError(message: string): void {
    showNotice(message, 'error')
  }

  function requireOnline(action: string): boolean {
    if (
      networkOnline &&
      (typeof navigator === 'undefined' || navigator.onLine)
    ) {
      return true
    }
    showWarning(
      `${action} needs a connection. Other edits are saved on this device and will sync automatically.`,
    )
    return false
  }

  function requirePageWrite(): boolean {
    if (pageCanWrite) return true
    showWarning('You have read-only access to this page.')
    return false
  }

  async function copyLinkHash(hash: string, label: string): Promise<void> {
    const link = `${location.origin}${location.pathname}${location.search}${hash}`
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link)
      } else {
        copyTextFallback(link)
      }
      showNotice(label)
    } catch {
      try {
        copyTextFallback(link)
        showNotice(label)
      } catch {
        editorError = 'Could not copy the link.'
      }
    }
  }

  function applyRouteUrl(hash: string): void {
    if (location.hash !== hash) {
      window.history.replaceState(null, '', hash)
    }
    lastAppliedHash = hash
    cacheRoute(hash)
  }

  function copyPageLink(): void {
    focusedSectionKey = null
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement.closest('[data-focus-key]')
    ) {
      document.activeElement.blur()
    }
    const folder = findFolderById(pageTree, selectedFolderId)
    const hash = routeHash(folderRouteKey(folder), selectedId)
    applyRouteUrl(hash)
    void copyLinkHash(hash, 'Page link copied.')
  }

  function copyFolderLink(folder: ResolvedFolder): void {
    const hash = routeHash(folderRouteKey(folder), null)
    void copyLinkHash(hash, 'Folder link copied.')
  }

  function openPageFocus(focusKey: string, focusEditor = true): void {
    if (!selectedId || focusKey === '') return
    pushRoute(selectedId, selectedFolderId, focusKey)
    focusedSectionKey = focusKey
    restoreFocusKey(focusKey, 0, focusEditor)
  }

  function handleUnauthorized(error: unknown): boolean {
    if (error instanceof ApiError && error.status === 401) {
      session = null
      publicMode = false
      accessRelations = []
      hydratedDocuments = {}
      deniedReferenceIds = {}
      failedDocumentRequests.clear()
      if (localAuth) {
        offlineLoginAvailable = true
        loginUsername = localAuth.username
      }
      cacheJson('session', null)
      cacheJson('accessRelations', [])
      rebuildAccessControl()
      return true
    }
    return false
  }

  function saveLocalAuth(password: string): void {
    if (!session) return
    try {
      const salt = uuidv7()
      const verifier = localCredentialVerifier(password, salt)
      localAuth = {
        user_id: session.user_id,
        username: session.username ?? '',
        role: session.role ?? 'member',
        salt,
        verifier,
      }
      cacheJson('localAuth', localAuth)
    } catch {
      // Local offline sign-in is optional; the session still works online.
    }
  }

  function updateLocalAuthIdentity(): void {
    if (!localAuth || !session) return
    localAuth = {
      ...localAuth,
      username: session.username ?? localAuth.username,
      role: session.role ?? localAuth.role,
    }
    cacheJson('localAuth', localAuth)
  }

  async function loginOffline(): Promise<boolean> {
    if (!localAuth) {
      loginError = 'Offline sign-in is not available on this device.'
      return false
    }
    if (loginUsername.trim() !== localAuth.username) {
      loginError = `Offline sign-in only works for ${localAuth.username}.`
      return false
    }
    if (
      !verifyLocalCredential(
        loginPassword,
        localAuth.salt,
        localAuth.verifier,
      )
    ) {
      loginError = 'Invalid username or password'
      return false
    }
    session = {
      user_id: localAuth.user_id,
      username: localAuth.username,
      role: localAuth.role,
    }
    networkOnline = false
    offlineLoginAvailable = false
    publicMode = false
    loginError = ''
    cacheJson('session', session)
    refreshCollaborationIdentity()
    applyOfflineAccessContext()
    rebuildAccessControl()
    await loadWorkspace()
    return true
  }

  interface OfflineAccessSnapshot {
    userId: string
    role: string
    relations: AccessRelation[]
    documents: DocumentMetaJson[]
    savedAt: number
  }

  let blockChecklists = $state<Record<string, BlockChecklistState>>({})
  const blockChecklistLoads = new Set<string>()
  // Bumped whenever a block checklist's list is set from something this
  // session knows to be current (a paste, a local write, a live event), so a
  // slower read of the list document cannot put an older list back.
  const blockChecklistRevisions = new Map<string, number>()
  const blockChecklistSourceSockets = new Map<string, DocumentSocket>()
  const blockChecklistItemSockets = new Map<
    string,
    Map<DocumentId, DocumentSocket>
  >()
  const blockChecklistItemValues = new Map<
    string,
    Map<DocumentId, Record<string, unknown>>
  >()
  const blockChecklistItemRedacted = new Map<string, Set<DocumentId>>()

  function checklistAccessTargets(): DocumentId[] {
    const ids = new Set<DocumentId>()
    for (const { annotation } of checklistRefs) ids.add(annotation.$ref)
    for (const annotation of linkedChecklistAnnotations) {
      ids.add(annotation.$ref)
    }
    for (const state of Object.values(blockChecklists)) {
      for (const annotation of state.annotations) ids.add(annotation.$ref)
    }
    return [...ids]
  }

  function accessDocumentMetas(
    source: DocumentSummary[] = documents,
    extra: DocumentMetaJson[] = [],
  ): DocumentMetaJson[] {
    const metas = new Map<string, DocumentMetaJson>()
    for (const document of source) {
      metas.set(
        document.id,
        documentMeta(document.id, document.properties),
      )
    }
    if (selectedDocument) {
      metas.set(
        selectedDocument.id,
        documentMeta(selectedDocument.id, selectedDocument.properties),
      )
    }
    for (const id of checklistAccessTargets()) {
      metas.set(
        id,
        documentMeta(id, {
          content_type: PAGE_CONTENT_TYPE,
          parent: checklistSourceId || selectedId || undefined,
        }),
      )
    }
    // Pages fetched on demand are fresh from the server, so they beat the
    // offline snapshot but never the live list or the current page.
    for (const document of Object.values(hydratedDocuments)) {
      if (!metas.has(document.id)) {
        metas.set(
          document.id,
          documentMeta(document.id, document.properties),
        )
      }
    }
    // Metadata captured when the offline set was saved, including ancestors
    // that may no longer be in the live page list. Never overwrite fresher
    // live metadata.
    for (const meta of offlineAccessMetas) {
      if (!metas.has(meta.id)) metas.set(meta.id, meta)
    }
    for (const meta of extra) metas.set(meta.id, meta)
    return [...metas.values()]
  }

  function createAccessControl(
    source: DocumentSummary[] = documents,
    relations: AccessRelation[] = accessRelations,
    extra: DocumentMetaJson[] = [],
  ): WasmAccessControl | null {
    return createDocumentAccessControl(
      session?.role ?? (publicMode ? 'public' : 'member'),
      relations,
      accessDocumentMetas(source, extra),
    )
  }

  // The sidebar asks about a folder for every row it draws. Building the model
  // serializes every document, so share one model per change of its inputs
  // instead of building one per row: with a few hundred pages the per-row
  // builds froze the page for seconds after each edit.
  const folderAccessControl = $derived.by(() => createAccessControl())

  function rebuildAccessControl(): void {
    invalidateReferenceAccess()
    accessControl = createAccessControl()
    if (snapshot.shape) {
      syncReferenceValueSubscriptions()
      syncReferences()
    }
    if (checklistSourceId) {
      syncLinkedChecklistItemSockets(linkedChecklistAnnotations)
    }
  }

  async function enterPublicMode(): Promise<boolean> {
    const route = pendingRoute ?? parseRoute(location.hash)
    if (!route || (!route.pageId && !route.folderKey)) return false
    if (typeof navigator !== 'undefined' && !navigator.onLine) return false
    try {
      const relations = await workspace.relations()
      accessRelations = relations
      hydratedDocuments = {}
      deniedReferenceIds = {}
      failedDocumentRequests.clear()
      publicMode = true
      networkOnline = true
      pendingRoute = route
      refreshCollaborationIdentity()
      rebuildAccessControl()
      await loadPublicWorkspace()
      // The public page list is already filtered by the server; the final
      // allow/deny decision is the same WASM model used offline.
      let allowed = true
      if (route.pageId) {
        allowed = canReadReference(route.pageId)
      } else if (
        route.folderKey &&
        !route.folderKey.startsWith('node~')
      ) {
        const control = createAccessControl()
        allowed = control?.canReadFolder(route.folderKey) ?? false
      }
      if (!allowed) {
        publicMode = false
        accessRelations = []
        loginError = LINK_UNAVAILABLE
        rebuildAccessControl()
        return false
      }
      reconnectAccess()
      return true
    } catch {
      publicMode = false
      accessRelations = []
      loginError = LINK_UNAVAILABLE
      rebuildAccessControl()
      return false
    }
  }

  async function refreshAccessRelations(force = false): Promise<void> {
    if (!networkOnline || (!session && !publicMode)) {
      if (!session && !publicMode) accessRelations = []
      rebuildAccessControl()
      return
    }
    // Boot validates a cached session and then refreshes access a moment
    // later. The second request almost always returns the same relations, so
    // collapse rapid duplicates for the same identity (online/storage events
    // and identity changes still force through).
    const subject = session?.user_id ?? (publicMode ? '*' : '')
    if (
      !force &&
      subject === accessRelationsFetchedFor &&
      Date.now() - accessRelationsFetchedAt < 750
    ) {
      rebuildAccessControl()
      return
    }
    try {
      applyAccessRelations(await workspace.relations())
      return
    } catch (error) {
      if (handleUnauthorized(error)) return
      if (isNetworkError(error)) networkOnline = false
    }
    rebuildAccessControl()
  }

  /**
   * Authoritative relation snapshot from the WebSocket (initial connect and
   * every admin grant change). This is the only ongoing source of truth for
   * the WASM auth model; there is no polling.
   */
  function applyAccessRelations(relations: AccessRelation[]): void {
    const subject = session?.user_id ?? (publicMode ? '*' : '')
    const nextRelations = mergeQueuedMutations(relations)
    const changed =
      JSON.stringify(accessRelations) !== JSON.stringify(nextRelations)
    accessRelations = nextRelations
    accessRelationsFetchedAt = Date.now()
    accessRelationsFetchedFor = subject
    // A grant may make a page readable again; let the next render re-resolve a
    // target the server previously denied.
    if (changed) {
      deniedReferenceIds = {}
      failedDocumentRequests.clear()
    }
    cacheJson('accessRelations', nextRelations)
    persistOfflineAccess(nextRelations)
    rebuildAccessControl()
    // A grant may add pages that were filtered out of the current list, and a
    // revoke removes them. Refetch once per real change, never on connect.
    if (changed && networkOnline) void resolvePageTree(true)
    // A reconnect may deliver a fresh snapshot before queued edits flush.
    if (networkOnline && workspace.pendingMutations() > 0) {
      void workspace.flushMutations()
    }
  }

  /**
   * Count every local operation that still needs to reach the server: CRDT
   * updates, queued property patches, and relation mutations. The connection
   * popover reads this on demand so watching it does not add background work.
   */
  async function refreshPendingSyncCount(): Promise<void> {
    if (!pendingSyncLoaded) pendingSyncLoading = true
    try {
      const documentUpdates = await pendingDocumentUpdateCount().catch(() => 0)
      pendingSyncCount =
        documentUpdates +
        workspace.pendingMutations() +
        readPropertyPatches().length
      pendingSyncLoaded = true
    } finally {
      pendingSyncLoading = false
    }
  }

  function handleConnectionToggle(event: Event): void {
    const details = event.currentTarget as HTMLDetailsElement
    connectionMenuOpen = details.open
    if (details.open) {
      pendingSyncLoaded = false
      void refreshPendingSyncCount()
    }
  }

  $effect(() => {
    if (!connectionMenuOpen) return
    const interval = setInterval(() => void refreshPendingSyncCount(), 1_200)
    return () => clearInterval(interval)
  })

  function accessMetaFor(id: DocumentId): DocumentMetaJson | null {
    const summary = documentSummary(id)
    if (summary) return documentMeta(summary.id, summary.properties)
    return offlineAccessMetas.find((meta) => meta.id === id) ?? null
  }

  function addAncestorIds(id: DocumentId, keep: Set<DocumentId>): void {
    let current = accessMetaFor(id)
    let depth = 0
    while (current && depth < 16) {
      const parent = tryDocumentId(current.parent)
      if (!parent || keep.has(parent)) break
      keep.add(parent)
      current = accessMetaFor(parent)
      depth += 1
    }
  }

  /**
   * Persist the exact authorization context used for offline reads: the
   * authoritative relation list plus the document/ancestor metadata needed by
   * the WASM model. The effective offline set narrows this snapshot; until a
   * set is configured we keep every page that has already been cached.
   */
  function persistOfflineAccess(
    relations: AccessRelation[] = accessRelations,
  ): void {
    const subject = session?.user_id ?? (publicMode ? '*' : '')
    const keep = new Set<DocumentId>(offlineDocumentIds)
    for (const id of offlineDependencyIds) {
      if (offlinePolicyFor(id) !== 'excluded') keep.add(id)
    }
    if (
      !offlineCacheConfigured &&
      offlineRecent.length === 0 &&
      Object.keys(offlinePolicies).length === 0
    ) {
      for (const document of documents) keep.add(document.id)
    } else {
      for (const id of [...keep]) addAncestorIds(id, keep)
    }
    const metas: DocumentMetaJson[] = []
    for (const id of keep) {
      const meta = accessMetaFor(id)
      if (meta) metas.push(meta)
    }
    const snapshot: OfflineAccessSnapshot = {
      userId: subject,
      role: session?.role ?? (publicMode ? 'public' : 'member'),
      relations,
      documents: metas,
      savedAt: Date.now(),
    }
    cacheJson('offlineAccess', snapshot)
    offlineAccessMetas = metas
  }

  /** Load the saved offline authorization snapshot after a reload. */
  function applyOfflineAccessContext(): void {
    const snapshot = readJson<OfflineAccessSnapshot | null>(
      'offlineAccess',
      null,
    )
    if (!snapshot) return
    const subject = session?.user_id ?? (publicMode ? '*' : '')
    if (snapshot.userId !== subject) return
    accessRelations = snapshot.relations
    accessRelationsFetchedAt = Date.now()
    accessRelationsFetchedFor = subject
    offlineAccessMetas = snapshot.documents
    rebuildAccessControl()
  }

  function addCachedAncestors(
    id: DocumentId,
    keep: Set<DocumentId>,
    cached: DocumentSummary[],
  ): void {
    let current =
      cached.find((document) => document.id === id) ?? documentSummary(id)
    let depth = 0
    while (current && depth < 16) {
      const parent = tryDocumentId(current.properties.parent)
      if (!parent || keep.has(parent)) break
      keep.add(parent)
      current =
        cached.find((document) => document.id === parent) ??
        documentSummary(parent)
      depth += 1
    }
  }

  function offlinePolicyFor(id: DocumentId): OfflinePagePolicy {
    return offlinePolicies[id] ?? 'auto'
  }

  /** Persist the access order and the effective id-only offline set. */
  function persistOfflineSet(): void {
    writeRecentOfflineDocuments(offlineRecent)
    writeOfflineDocumentIds(offlineDocumentIds)
    offlineCacheConfigured = true
  }

  /**
   * While disconnected, expose only the effective offline set (and the
   * ancestors needed to resolve inheritance). Until a set has been configured
   * for the first time, legacy behavior exposes everything already cached.
   */
  function offlineFilteredDocuments(
    cached: DocumentSummary[],
  ): DocumentSummary[] {
    if (
      !offlineCacheConfigured &&
      offlineRecent.length === 0 &&
      Object.keys(offlinePolicies).length === 0
    ) {
      return cached
    }
    const keep = new Set<DocumentId>(offlineDocumentIds)
    for (const id of [...keep]) addCachedAncestors(id, keep, cached)
    return cached.filter((document) => keep.has(document.id))
  }

  /**
   * Remember the documents linked from the open page so their cached state
   * and authorization metadata survive for offline use.
   */
  function rememberOfflineDependencies(
    ids: readonly DocumentId[],
    prefetch = true,
  ): void {
    const known = new Set(offlineDependencyIds)
    const added: DocumentId[] = []
    for (const id of ids) {
      if (id === selectedId || id === indexId || known.has(id)) continue
      if (offlinePolicyFor(id) === 'excluded') continue
      known.add(id)
      added.push(id)
    }
    if (added.length === 0) return
    offlineDependencyIds = [...offlineDependencyIds, ...added]
    writeOfflineDependencyIds(offlineDependencyIds)
    persistOfflineAccess()
    if (prefetch && networkOnline) void prefetchOfflineDocuments(added)
  }

  function currentPageDependencies(): DocumentId[] {
    if (!selectedId) return []
    return linkedDocumentIds(
      snapshot,
      Object.values(richTextReferences),
      linkedChecklistAnnotations,
      viewLinks,
      tableConfigs,
      viewTableConfigs,
    )
  }

  let offlineDependencyTimer: ReturnType<typeof setTimeout> | null = null
  $effect(() => {
    // Track every input that can reveal a new linked document.
    void snapshot
    void richTextReferences
    void linkedChecklistAnnotations
    void viewLinks
    void tableConfigs
    void viewTableConfigs
    void selectedId
    if (offlineDependencyTimer) clearTimeout(offlineDependencyTimer)
    offlineDependencyTimer = setTimeout(() => {
      offlineDependencyTimer = null
      rememberOfflineDependencies(currentPageDependencies())
    }, 200)
    return () => {
      if (offlineDependencyTimer) {
        clearTimeout(offlineDependencyTimer)
        offlineDependencyTimer = null
      }
    }
  })

  /**
   * Keep the last opened pages available offline. Opening a page moves it to
   * the newest end of the rotation; the oldest auto pages are evicted once the
   * configured limit is exceeded. Pinned and excluded pages are not counted.
   */
  function recordOfflineAccess(id: DocumentId): void {
    if (offlinePolicyFor(id) === 'excluded') return
    offlineRecent = touchRecentDocument(offlineRecent, id)
    persistOfflineSet()
    persistOfflineAccess()
    rememberOfflineDependencies(currentPageDependencies())
    void readCachedState(id)
      .then((state) => {
        offlineStatus = { ...offlineStatus, [id]: state ? 'cached' : 'error' }
      })
      .catch(() => {
        offlineStatus = { ...offlineStatus, [id]: 'error' }
      })
    void trimOfflineRotation()
  }

  function setOfflinePolicy(pageId: string, value: string): void {
    if (!isDocumentId(pageId) || pageId === indexId) return
    const policy = normalizeOfflinePagePolicy(value)
    const next = { ...offlinePolicies }
    if (policy === 'auto') delete next[pageId]
    else next[pageId] = policy
    offlinePolicies = next
    writeOfflinePagePolicies(next)

    if (policy === 'excluded') {
      offlineRecent = offlineRecent.filter((entry) => entry.id !== pageId)
      if (offlineDependencyIds.includes(pageId)) {
        offlineDependencyIds = offlineDependencyIds.filter(
          (id) => id !== pageId,
        )
        writeOfflineDependencyIds(offlineDependencyIds)
      }
      if (pageId === selectedId) {
        showNotice(
          'Its cached copy will be removed when you navigate away.',
        )
      } else {
        void forgetSyncedDocument(pageId).then((removed) => {
          if (!removed) {
            showNotice(
              'This page has unsynced edits; its offline copy stays until they sync.',
            )
          }
          if (settingsOpen && settingsTab === 'offline') {
            void loadOfflineStorage()
          }
        })
      }
    } else if (policy === 'auto') {
      offlineRecent = touchRecentDocument(offlineRecent, pageId)
    }

    persistOfflineSet()
    persistOfflineAccess()
    void trimOfflineRotation()
    if (policy !== 'excluded') {
      if (networkOnline) {
        void prefetchOfflineDocuments([pageId]).then(() => {
          if (settingsOpen && settingsTab === 'offline') {
            void loadOfflineStorage()
          }
        })
      } else if (policy === 'pinned') {
        showNotice('Pinned page will download when you reconnect.')
      }
    }
    if (settingsOpen && settingsTab === 'offline') {
      void loadOfflineStorage()
    }
  }

  /** Remove cached copies of pages the user excluded, once they are closed. */
  async function cleanupExcludedOfflinePages(): Promise<void> {
    let removed = false
    const keptDependencies = offlineDependencyIds.filter(
      (id) => offlinePolicyFor(id) !== 'excluded',
    )
    if (keptDependencies.length !== offlineDependencyIds.length) {
      offlineDependencyIds = keptDependencies
      writeOfflineDependencyIds(offlineDependencyIds)
      removed = true
    }
    for (const [id, policy] of Object.entries(offlinePolicies)) {
      if (policy !== 'excluded' || id === selectedId || !isDocumentId(id)) {
        continue
      }
      if (await forgetSyncedDocument(id)) removed = true
    }
    if (!removed) return
    persistOfflineAccess()
    if (settingsOpen && settingsTab === 'offline') {
      void loadOfflineStorage()
    }
  }

  let offlineTrimPromise: Promise<void> | null = null
  let offlinePrefetchQueue: Promise<void> = Promise.resolve()

  async function trimOfflineRotation(): Promise<void> {
    if (offlineTrimPromise) return offlineTrimPromise
    offlineTrimPromise = (async () => {
      const autoEntries = offlineRecent.filter(
        (entry) => offlinePolicyFor(entry.id) === 'auto',
      )
      if (autoEntries.length <= offlineLimit) return
      const candidates = autoEntries.toSorted(
        (left, right) => left.accessedAt - right.accessedAt,
      )
      let remaining = autoEntries.length
      const evictedIds = new Set<DocumentId>()
      for (const entry of candidates) {
        if (remaining <= offlineLimit) break
        if (entry.id === selectedId || entry.id === indexId) continue
        // A page referenced by a kept page must stay cached for offline links.
        if (offlineDependencyIds.includes(entry.id)) continue
        const current = offlineRecent.find((item) => item.id === entry.id)
        // A page may have been pinned, excluded, or removed while this pass
        // was running; it no longer counts toward the auto-page limit.
        if (offlinePolicyFor(entry.id) !== 'auto' || !current) {
          remaining -= 1
          continue
        }
        // Skip pages that were touched again while older candidates were
        // being evicted.
        if (current.accessedAt !== entry.accessedAt) continue
        // Never drop a page with local edits that have not reached the server.
        if (await forgetSyncedDocument(entry.id)) {
          evictedIds.add(entry.id)
          remaining -= 1
        }
      }
      if (evictedIds.size === 0) return
      offlineRecent = offlineRecent.filter(
        (entry) => !evictedIds.has(entry.id),
      )
      persistOfflineSet()
      const nextStatus = { ...offlineStatus }
      for (const id of evictedIds) delete nextStatus[id]
      offlineStatus = nextStatus
      persistOfflineAccess()
      if (settingsOpen && settingsTab === 'offline') {
        void loadOfflineStorage()
      }
    })().finally(() => {
      offlineTrimPromise = null
    })
    return offlineTrimPromise
  }

  function setOfflineLimit(value: unknown): void {
    const next = clampOfflineDocumentLimit(value)
    offlineLimit = next
    cacheJson('offlineLimit', next)
    void (async () => {
      // If a pass was already running it used the old limit; run again once it
      // settles so lowering the limit always converges.
      await trimOfflineRotation()
      await trimOfflineRotation()
    })()
  }

  /**
   * Re-download recently opened pages that are missing from IndexedDB, for
   * example after the browser reclaimed storage or the user cleared site data.
   */
  async function warmOfflineCache(): Promise<void> {
    if (
      !networkOnline ||
      (offlineDocumentIds.length === 0 && offlineDependencyIds.length === 0)
    ) {
      return
    }
    const cached = new Set(await listCachedDocumentIds())
    // Pinned pages are in the set without necessarily appearing in the
    // rotation, and linked pages are needed by references, views, and
    // checklists even though they are not sidebar entries.
    const missing = [...offlineDocumentIds, ...offlineDependencyIds].filter(
      (id) => !cached.has(id),
    )
    if (missing.length > 0) await prefetchOfflineDocuments(missing)
  }

  /**
   * Download pages into IndexedDB. Calls are serialized so a burst of full
   * state downloads cannot compete with the editor's own socket.
   */
  function prefetchOfflineDocuments(ids: DocumentId[]): Promise<void> {
    const next = offlinePrefetchQueue.then(() =>
      prefetchOfflineDocumentsNow(ids),
    )
    offlinePrefetchQueue = next.catch(() => undefined)
    return next
  }

  async function prefetchOfflineDocumentsNow(ids: DocumentId[]): Promise<void> {
    if (!networkOnline || ids.length === 0) return
    const seen = new Set<DocumentId>()
    const queue = [...ids]
    // Follow the link graph so a pinned or recently opened page also brings
    // its references, linked checklist items, view source, and table cells.
    while (queue.length > 0 && seen.size < 500) {
      const id = queue.shift()!
      if (seen.has(id) || offlinePolicyFor(id) === 'excluded') continue
      seen.add(id)
      offlineStatus = { ...offlineStatus, [id]: 'caching' }
      const socket = new DocumentSocket(id, { kind: 'stream' }, {
        onError: () => {
          offlineStatus = { ...offlineStatus, [id]: 'error' }
        },
      })
      let excludedDuringLoad = false
      let linked: DocumentId[] = []
      try {
        socket.connect()
        const initial = await socket.waitForInitial(20_000)
        excludedDuringLoad = offlinePolicyFor(id) === 'excluded'
        if (!excludedDuringLoad) {
          offlineStatus = { ...offlineStatus, [id]: 'cached' }
          const document = new WasmCrdtDocument()
          document.loadSnapshot(initial)
          linked = linkedDocumentIds(parseSnapshot(document))
        }
      } catch {
        offlineStatus = { ...offlineStatus, [id]: 'error' }
      } finally {
        socket.close()
      }
      if (excludedDuringLoad) {
        // The page was excluded while it was downloading. Delete only after
        // the socket is closed so a late update cannot recreate the copy.
        await forgetSyncedDocument(id)
        const nextStatus = { ...offlineStatus }
        delete nextStatus[id]
        offlineStatus = nextStatus
        continue
      }
      if (linked.length > 0) {
        rememberOfflineDependencies(linked, false)
        for (const dependency of linked) {
          if (!seen.has(dependency)) queue.push(dependency)
        }
      }
    }
    persistOfflineAccess()
  }

  async function loadOfflineStorage(): Promise<void> {
    if (offlineStorageLoading) return
    offlineStorageLoading = true
    offlineStorageError = ''
    try {
      offlineStorage = await readOfflineDocumentUsage()
      const manager =
        typeof navigator === 'undefined' ? null : navigator.storage
      if (manager?.estimate) {
        const estimate = await manager.estimate()
        offlineStorageQuota = {
          usage: estimate.usage ?? 0,
          quota: estimate.quota ?? 0,
        }
      }
    } catch (error) {
      offlineStorageError = errorText(error)
    } finally {
      offlineStorageLoading = false
    }
  }

  async function removeOfflinePage(id: string): Promise<void> {
    if (!isDocumentId(id) || id === indexId) return
    offlineStorageBusy = id
    offlineStorageNotice = ''
    offlineStorageError = ''
    try {
      if (!(await forgetSyncedDocument(id))) {
        offlineStorageNotice =
          'That page has unsynced edits and stays cached until they sync.'
        return
      }
      offlineRecent = offlineRecent.filter((entry) => entry.id !== id)
      if (offlineDependencyIds.includes(id)) {
        offlineDependencyIds = offlineDependencyIds.filter(
          (entry) => entry !== id,
        )
        writeOfflineDependencyIds(offlineDependencyIds)
      }
      persistOfflineSet()
      const nextStatus = { ...offlineStatus }
      delete nextStatus[id]
      offlineStatus = nextStatus
      persistOfflineAccess()
      await loadOfflineStorage()
      offlineStorageNotice =
        offlinePolicyFor(id) === 'pinned'
          ? 'Removed the copy. This page is pinned, so it will download again when online.'
          : 'Removed the offline copy.'
    } catch (error) {
      offlineStorageError = errorText(error)
    } finally {
      offlineStorageBusy = null
    }
  }

  /** Drop cached documents that are no longer part of the rotation. */
  async function pruneUnusedOfflinePages(): Promise<void> {
    offlineStorageBusy = 'prune'
    offlineStorageNotice = ''
    offlineStorageError = ''
    try {
      const keep = new Set<string>(offlineDocumentIds)
      for (const id of offlineDependencyIds) keep.add(id)
      if (indexId) keep.add(indexId)
      const removed = await pruneSyncedOfflineDocuments(keep)
      await loadOfflineStorage()
      offlineStorageNotice =
        removed.length > 0
          ? `Removed ${removed.length} unused offline ${
              removed.length === 1 ? 'copy' : 'copies'
            }.`
          : 'Every cached page is part of the rotation.'
    } catch (error) {
      offlineStorageError = errorText(error)
    } finally {
      offlineStorageBusy = null
    }
  }

  async function clearOfflinePages(): Promise<void> {
    offlineStorageBusy = 'clear'
    offlineStorageError = ''
    offlineStorageNotice = ''
    try {
      const keep = new Set<string>()
      // The workspace index is not a page; keep its state for offline boot.
      if (indexId) keep.add(indexId)
      // Unsynced documents are retained by the safe prune.
      await pruneSyncedOfflineDocuments(keep)
      const cached = new Set(await listCachedDocumentIds())
      offlineRecent = offlineRecent.filter((entry) => cached.has(entry.id))
      offlinePolicies = {}
      offlineDependencyIds = []
      writeOfflineDependencyIds([])
      writeOfflinePagePolicies({})
      persistOfflineSet()
      offlineStatus = {}
      persistOfflineAccess()
      await loadOfflineStorage()
      const keptPages = [...cached].filter((id) => id !== indexId).length
      offlineStorageNotice =
        keptPages > 0
          ? `Cleared offline pages; kept ${keptPages} with unsynced edits.`
          : 'Offline pages cleared.'
    } catch (error) {
      offlineStorageError = errorText(error)
    } finally {
      offlineStorageBusy = null
    }
  }

  function confirmClearOfflinePages(): void {
    requestConfirm({
      title: 'Clear offline pages?',
      message:
        'Cached page copies will be removed from this device. Pages with unsynced edits stay so no work is lost.',
      confirmLabel: 'Clear offline pages',
      action: clearOfflinePages,
    })
  }

  function documentSummary(documentId: DocumentId): DocumentSummary | null {
    return (
      documentsById.get(documentId) ??
      documentMetadata[documentId] ??
      (selectedId === documentId ? selectedDocument : null)
    )
  }

  function isDocumentTrashed(documentId: DocumentId): boolean {
    if (documentId in documentDeletedAt) {
      return documentDeletedAt[documentId] != null
    }
    return documentSummary(documentId)?.deleted_at != null
  }

  function cachedWriteAccess(documentId: DocumentId): boolean {
    const summary = documentSummary(documentId)
    if (isDocumentTrashed(documentId)) return false
    if (!summary) return pageAccessCache[documentId]?.write ?? true
    const control = createAccessControl()
    if (!control) return pageAccessCache[documentId]?.write ?? true
    try {
      return control.canWriteDocument(
        JSON.stringify(documentMeta(summary.id, summary.properties)),
      )
    } catch {
      return pageAccessCache[documentId]?.write ?? true
    }
  }

  /**
   * Local write guard backed by the WASM access control model. Every local
   * mutation goes through this so offline and online edits agree on access.
   */
  function canWriteLocally(documentId: DocumentId | null | undefined = selectedId): boolean {
    if (!documentId) return false
    if (isDocumentTrashed(documentId)) return false
    return canWriteReference(documentId)
  }

  function requireLocalWrite(
    documentId: DocumentId | null | undefined = selectedId,
  ): boolean {
    if (canWriteLocally(documentId)) return true
    showWarning(
      documentId && isDocumentTrashed(documentId)
        ? 'This page is in the trash and is read-only.'
        : 'You have read-only access to this page.',
    )
    return false
  }

  /**
   * Access for reference targets and checklist items is resolved repeatedly
   * (sidebar badges, pickers, every checklist row). Building a fresh WASM
   * model serializes the whole document list, so cache the per-target result
   * until authorization inputs change.
   */
  const referenceAccessCache = new Map<
    string,
    WasmAccessControl | null | undefined
  >()

  function invalidateReferenceAccess(): void {
    referenceAccessCache.clear()
    // Render paths memoize decisions through this cache; the generation makes
    // them re-evaluate after the authorization inputs change. Bump it untracked:
    // this function runs inside the effect that watches the authorization
    // inputs, and a tracked read of the generation would make that effect
    // retrigger itself forever.
    untrack(() => {
      referenceAccessVersion += 1
    })
  }

  /**
   * Resolve access for a document that may not be in the cached document list
   * yet (for example a checklist item or a reference target). `undefined`
   * means the WASM core is unavailable, `null` means no metadata was found.
   */
  function referenceAccessControl(
    id: DocumentId,
    parentId?: DocumentId,
  ): WasmAccessControl | null | undefined {
    void referenceAccessVersion
    const key = `${id}|${parentId ?? ''}`
    if (referenceAccessCache.has(key)) {
      return referenceAccessCache.get(key)
    }
    const resolved = computeReferenceAccessControl(id, parentId)
    referenceAccessCache.set(key, resolved)
    return resolved
  }

  function computeReferenceAccessControl(
    id: DocumentId,
    parentId?: DocumentId,
  ): WasmAccessControl | null | undefined {
    const extra: DocumentMetaJson[] = parentId
      ? [
          documentMeta(id, {
            content_type: PAGE_CONTENT_TYPE,
            parent: parentId,
          }),
        ]
      : []
    if (!parentId) {
      const current = accessControl ?? createAccessControl()
      if (!current) return undefined
      try {
        if (current.hasDocument(id)) return current
      } catch {
        return undefined
      }
    }
    const fresh = createAccessControl(undefined, undefined, extra)
    if (!fresh) return undefined
    try {
      if (fresh.hasDocument(id)) return fresh
    } catch {
      return undefined
    }
    return null
  }

  /**
   * Read access for a reference target. A missing target is `unknown`, which
   * is not the same as a denial: the server filters the document list, so a
   * readable page may simply not be loaded yet.
   */
  function referenceAccess(
    id: DocumentId,
    parentId?: DocumentId,
  ): ReferenceAccessKind {
    return referenceAccessKind(referenceAccessControl(id, parentId), id)
  }

  function canReadReference(
    id: DocumentId | null | undefined,
    parentId?: DocumentId,
  ): boolean {
    if (!id) return false
    const access = referenceAccess(id, parentId)
    return access === 'readable' || access === 'unavailable'
  }

  function referenceVisible(
    id: DocumentId,
    access: ReferenceAccessKind,
  ): { visible: boolean; request: boolean } {
    return referenceVisibility(access, {
      denied: deniedReferenceIds[id] === true,
      online: networkOnline,
    })
  }

  /**
   * Ask the server for a page the local authorization snapshot does not know
   * yet. The server enforces access: a summary means the page is readable, a
   * null answer means it is missing or denied. Without this, a reference to a
   * page that is simply absent from the loaded list stays redacted until a
   * full reload refetches the list.
   */
  function ensureReferenceMetadata(id: DocumentId): void {
    if (!networkOnline || (!session && !publicMode)) return
    if (hydratedDocuments[id] || deniedReferenceIds[id]) return
    if (pendingDocumentRequests.has(id)) return
    if ((failedDocumentRequests.get(id) ?? 0) > Date.now()) return
    pendingDocumentRequests.add(id)
    void workspace
      .getDocument(id)
      .then((document) => {
        if (document && document.id === id && document.deleted_at == null) {
          hydratedDocuments = { ...hydratedDocuments, [id]: document }
          failedDocumentRequests.delete(id)
          rebuildAccessControl()
          return
        }
        deniedReferenceIds = { ...deniedReferenceIds, [id]: true }
        rebuildAccessControl()
      })
      .catch((error) => {
        if (handleUnauthorized(error)) return
        if (isNetworkError(error)) {
          networkOnline = false
          return
        }
        // A transient failure must not become a permanent denial; retry after
        // a short backoff instead.
        failedDocumentRequests.set(id, Date.now() + 30_000)
      })
      .finally(() => pendingDocumentRequests.delete(id))
  }

  /**
   * How a rendered reference may be shown. Unknown targets are resolved on
   * demand while online but stay hidden until the server confirms the page, so
   * a denied target never renders as a link.
   */
  function referenceDisplayAccess(
    id: DocumentId,
  ): 'readable' | 'unreadable' | 'unknown' {
    const access = referenceAccess(id)
    const { visible, request } = referenceVisible(id, access)
    if (request) ensureReferenceMetadata(id)
    if (visible) return 'readable'
    return access === 'unknown' ? 'unknown' : 'unreadable'
  }

  /**
   * Read access used when subscribing to a table cell source. Unknown metadata
   * stays hidden while the on-demand fetch resolves it, so no subscription is
   * opened for an id the local snapshot cannot vouch for.
   */
  function tableDocumentReadable(id: DocumentId): boolean {
    const access = referenceAccess(id)
    const { visible, request } = referenceVisible(id, access)
    if (request) ensureReferenceMetadata(id)
    return visible
  }

  function canWriteReference(
    id: DocumentId | null | undefined,
    parentId?: DocumentId,
  ): boolean {
    if (!id) return false
    const control = referenceAccessControl(id, parentId)
    if (control === undefined || control === null) return pageCanWrite
    try {
      return control.canWriteDocumentById(id)
    } catch {
      return pageCanWrite
    }
  }

  function checklistItemCanWrite(item: ChecklistItemState): boolean {
    if (!pageCanWrite) return false
    const parentId = checklistSourceId || selectedId || undefined
    const control = referenceAccessControl(item.targetId, parentId)
    if (control === undefined) return true
    if (control === null) {
      return checklistSourceId
        ? canWriteReference(checklistSourceId)
        : pageCanWrite
    }
    try {
      return control.canWriteDocumentById(item.targetId)
    } catch {
      return pageCanWrite
    }
  }

  function checklistSourceCanWrite(): boolean {
    return checklistSourceId
      ? canWriteReference(checklistSourceId)
      : pageCanWrite
  }

  function canCreateFolderKey(key: string | null | undefined): boolean {
    if (!key || !isUuidFolderPath(key)) return false
    const control = folderAccessControl
    if (!control) return false
    try {
      return control.canCreateFolder(key)
    } catch {
      return false
    }
  }

  function canCreateInPageFolder(pageId: DocumentId): boolean {
    const folder = documentSummary(pageId)?.properties.folder
    if (typeof folder !== 'string') return isAdmin
    return canCreateFolderKey(folder)
  }

  function canDuplicateSelection(): boolean {
    const folders = topLevelFolderIds(selectedFolderIds)
    if (folders.length > 0 && !isAdmin) return false
    const pages = selectedPageIds.filter((id) => {
      const folderPath = pageFolderMap[id]
      if (!folderPath) return true
      return !folders.some(
        (folder) =>
          folderPath === folder || folderPath.startsWith(`${folder}.`),
      )
    })
    return pages.every(canCreateInPageFolder)
  }

  function filterReadableDocuments(
    source: DocumentSummary[],
  ): DocumentSummary[] {
    return filterReadableSourceDocuments(source, {
      role: session?.role,
      relations: accessRelations,
      isGuest,
      control: createAccessControl(source),
    })
  }

  function clampSidebarWidth(width: number): number {
    const max =
      typeof window === 'undefined'
        ? SIDEBAR_MAX_WIDTH
        : Math.max(
            SIDEBAR_MIN_WIDTH,
            Math.min(SIDEBAR_MAX_WIDTH, Math.floor(window.innerWidth / 2)),
          )
    return Math.round(Math.max(SIDEBAR_MIN_WIDTH, Math.min(width, max)))
  }

  function persistSidebarWidth(): void {
    cacheJson('sidebarWidth', sidebarWidth)
  }

  function beginSidebarResize(event: PointerEvent): void {
    if (window.innerWidth <= SIDEBAR_MOBILE_BREAKPOINT) return
    event.preventDefault()
    sidebarResizing = true
    sidebarResizeStartX = event.clientX
    const sidebar = document.querySelector<HTMLElement>('.sidebar')
    sidebarResizeStartWidth =
      sidebar?.getBoundingClientRect().width ?? sidebarWidth
    const target = event.currentTarget as HTMLElement
    try {
      target.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best-effort; resizing still works over the handle.
    }
  }

  function moveSidebarResize(event: PointerEvent): void {
    if (!sidebarResizing) return
    sidebarWidth = clampSidebarWidth(
      sidebarResizeStartWidth + event.clientX - sidebarResizeStartX,
    )
  }

  function endSidebarResize(event: PointerEvent): void {
    if (!sidebarResizing) return
    sidebarResizing = false
    try {
      ;(event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId)
    } catch {
      // The pointer may already have been released.
    }
    persistSidebarWidth()
  }

  function resetSidebarWidth(): void {
    sidebarWidth = clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    persistSidebarWidth()
  }

  function handleSidebarResizeKeydown(event: KeyboardEvent): void {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home'
    ) {
      return
    }
    event.preventDefault()
    if (event.key === 'Home') {
      resetSidebarWidth()
      return
    }
    const step = event.shiftKey ? 32 : 8
    sidebarWidth = clampSidebarWidth(
      sidebarWidth + (event.key === 'ArrowRight' ? step : -step),
    )
    persistSidebarWidth()
  }

  function handleWindowResize(): void {
    if (
      window.innerWidth > SIDEBAR_MOBILE_BREAKPOINT &&
      mobileSidebarOpen
    ) {
      mobileSidebarOpen = false
    }
  }

  function pageSectionLabel(section: PageSectionEntry | PageSectionKey): string {
    const entry =
      typeof section === 'string' ? findPageSection(section) : section
    if (!entry) return 'Section'
    if (entry.type === 'heading') return `Heading ${entry.level ?? 2}`
    if (ownsChecklistView(entry)) return PAGE_SECTION_LABELS.checklist
    return PAGE_SECTION_LABELS[entry.type] ?? 'Text'
  }

  /**
   * FR-CHECK-041: a pasted checklist is stored as a view of a list document
   * that is a child of this page. It is this page's own content, so it is
   * presented as a checklist, with nothing to unlink.
   */
  function ownsChecklistView(section: PageSectionEntry): boolean {
    if (section.type !== 'view' || section.draft) return false
    if (section.view?.section !== 'checklist') return false
    const parent = documentSummary(section.view.$ref)?.properties.parent
    return selectedId !== null && parent === selectedId
  }

  function findPageSection(id: string): PageSectionEntry | null {
    return pageSections.find((section) => section.id === id) ?? null
  }

  function pageSectionIndex(id: string): number {
    return pageSections.findIndex((section) => section.id === id)
  }

  function isPageSectionKey(key: string): boolean {
    return pageSections.some((section) => section.id === key)
  }

  function isFocusKeyAllowed(key: string): boolean {
    return (
      key === 'title' ||
      key.startsWith('toc:') ||
      key.startsWith('checklist:') ||
      key.startsWith(TABLE_CELL_FOCUS_PREFIX) ||
      isPageSectionKey(key)
    )
  }

  function focusAdjacentPageSection(id: string, direction: -1 | 1): boolean {
    return focusAdjacentSection(pageSections, id, direction)
  }

  /**
   * FR-SECTION-023: the first block is "after" a section that is not there.
   * A page that was just created renders its first block a moment after its
   * title, so keep trying for a short while instead of giving up.
   */
  function focusFirstPageSection(): void {
    const pageId = selectedId
    let attempts = 240
    const attempt = () => {
      if (selectedId !== pageId) return
      if (focusAdjacentSection(pageSections, '', 1)) return
      attempts -= 1
      if (attempts > 0) requestAnimationFrame(attempt)
    }
    attempt()
  }

  /** FR-SECTION-022: a new page starts with its placeholder title selected. */
  function selectPageTitleText(): void {
    const input = document.querySelector<HTMLInputElement>('.page-title-input')
    if (!input || input.readOnly) return
    input.focus()
    input.select()
  }

  function focusAdjacentChecklistEntry(
    item: ChecklistItemState,
    direction: -1 | 1,
    sectionId: string,
  ): void {
    focusAdjacentChecklist({
      sections: pageSections,
      sectionId,
      // FR-CHECK-033: a page can hold several checklists and views; walk the
      // entries of the one the key came from, not the page's own checklist.
      items: blockChecklistItems(sectionId),
      itemKey: item.key,
      direction,
    })
  }

  /** Arrow out of the checklist draft; discard it when it is still empty. */
  function navigateChecklistDraft(
    direction: -1 | 1,
    sectionId: PageSectionKey,
  ): void {
    const draft = checklistDraft
    if (!draft || draft.creating) return
    if (isRichTextEmpty(draft.label)) checklistDraft = null
    const anchor = draft.afterTargetId
      ? checklistItems.findIndex(
          (item) => item.targetId === draft.afterTargetId,
        )
      : -1
    const item =
      direction > 0
        ? checklistItems[anchor + 1]
        : checklistItems[anchor >= 0 ? anchor : checklistItems.length - 1]
    if (item) {
      const editor = checklistLabelEditor(sectionId, item.targetId)
      if (editor) {
        focusSectionTarget(editor, direction, caretColumnX())
        return
      }
    }
    if (focusAdjacentPageSection(sectionId, direction)) return
    // FR-SECTION-029: arrows never add a block; stop after this one instead.
    if (direction > 0) focusBlockEnd(sectionId)
  }

  /** Put the caret at the end of an entry's label. */
  function focusChecklistLabelEnd(
    sectionId: string,
    targetId: DocumentId,
  ): boolean {
    const editor = checklistLabelEditor(sectionId, targetId)
    if (!editor) return false
    editor.focus({ preventScroll: true })
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return true
  }

  /** FR-CHECK-037: a checklist block left with no entries goes with them. */
  async function removeEmptyChecklistBlock(sectionId: string): Promise<void> {
    const section = findPageSection(sectionId)
    // A view shows another page's entries; emptying it is no reason to drop it.
    if (!section || section.type !== 'checklist') return
    if (!requirePageWrite()) return
    // Land in a neighboring block first: this one is about to disappear.
    if (!focusAdjacentPageSection(sectionId, -1)) {
      focusAdjacentPageSection(sectionId, 1)
    }
    await removeBlockAtEnd(sectionId)
  }

  /**
   * FR-CHECK-035, FR-CHECK-037: Backspace in an entry that holds no text
   * removes the entry and moves the caret to the end of the one before it.
   * `item` is null for the new-entry row, which is only closed.
   */
  async function backspaceEmptyChecklistEntry(
    sectionId: string,
    item: ChecklistItemState | null,
  ): Promise<void> {
    if (item === null) {
      const draft = checklistDraft
      if (!draft || draft.creating || draft.sectionId !== sectionId) return
      // Entries typed just before this may still be on their way to the list.
      await checklistEntryQueue
      if (checklistDraft?.key !== draft.key) return
      const anchorId = checklistDraft.afterTargetId
      const items = blockChecklistItems(sectionId)
      checklistDraft = null
      if (items.length === 0) {
        await removeEmptyChecklistBlock(sectionId)
        return
      }
      const anchor = anchorId
        ? items.findIndex((entry) => entry.targetId === anchorId)
        : -1
      const previous = items[anchor >= 0 ? anchor : items.length - 1]
      await tick()
      if (previous) focusChecklistLabelEnd(sectionId, previous.targetId)
      return
    }
    const items = blockChecklistItems(sectionId)
    const index = items.findIndex((entry) => entry.key === item.key)
    if (index < 0) return
    const neighbor = items[index - 1] ?? items[index + 1]
    await removeChecklistItem(item, sectionId)
    const remaining = blockChecklistItems(sectionId)
    // The removal can be refused (read-only, offline); leave the caret alone.
    if (remaining.some((entry) => entry.targetId === item.targetId)) return
    if (!neighbor) {
      await removeEmptyChecklistBlock(sectionId)
      return
    }
    await tick()
    focusChecklistLabelEnd(sectionId, neighbor.targetId)
  }

  function pageTitle(id: DocumentId): string {
    const known = pageTitles[id]
    if (known) return known
    const title = documentSummary(id)?.properties.title
    return typeof title === 'string' && title.trim() !== ''
      ? title.trim()
      : '📄 Untitled'
  }

  function userLabel(id: UserId): string {
    if (id === '') return ''
    return userDirectory.find((user) => user.id === id)?.username ?? id
  }

  async function resolveReferenceValue(
    id: DocumentId,
    section: string,
  ): Promise<string> {
    if (!canReadReference(id)) return REDACTED_REFERENCE
    if (section === 'title') return pageTitle(id)
    const referenceSocket = new DocumentSocket(
      id,
      { kind: 'sections', sections: [section] },
      { canWrite: () => false },
    )
    referenceSocket.connect()
    try {
      await referenceSocket.waitForInitial(15_000)
      const message = await referenceSocket.requestSection(section)
      if (!message.present || message.value === undefined) return ''
      if (typeof message.value === 'string') {
        return richTextToPlainText(message.value)
      }
      if (message.value === null) return ''
      return typeof message.value === 'object'
        ? JSON.stringify(message.value)
        : String(message.value)
    } catch {
      return ''
    } finally {
      referenceSocket.close()
    }
  }

  async function resolveReferencePropertyValue(
    id: DocumentId,
    property: string,
  ): Promise<string> {
    if (!canReadReference(id)) return REDACTED_REFERENCE
    let summary = documentSummary(id)
    if (!summary) {
      try {
        summary = await workspace.getDocument(id)
        if (!summary) return ''
        documentMetadata = {
          ...documentMetadata,
          [summary.id]: summary,
        }
      } catch {
        return ''
      }
    }
    return propertyPathLabel(
      summary.properties as Record<string, unknown>,
      property,
    )
  }

  function touchSelectedDocument(): void {
    if (!selectedId) return
    const now = new Date().toISOString()
    documents = documents.map((document) =>
      document.id === selectedId
        ? { ...document, updated_at: now }
        : document,
    )
  }

  function activityPerson(id: UserId): ActivityPerson {
    const username = userDirectory.find((entry) => entry.id === id)?.username
    return { id, username: username?.trim() || null }
  }

  /**
   * Keep the visible page metadata current from the subscription instead of
   * asking the server for the activity again after every persisted update.
   */
  function applySubscriptionActivity(event: DocumentEventMessage): void {
    if (!event.actor_id) return
    const actor = tryUserId(event.actor_id)
    if (!actor) return
    pageActivity = {
      author: pageActivity?.author ?? null,
      author_at: pageActivity?.author_at ?? null,
      last_editor: activityPerson(actor),
      last_editor_at: event.created_at ?? new Date().toISOString(),
      deleted_by: pageActivity?.deleted_by ?? null,
      deleted_at: pageActivity?.deleted_at ?? null,
    }
  }

  function referencePropertyOptions(
    properties: Record<string, unknown>,
  ): Array<{
    path: string
    label: string
    depth: number
    value: string
    type: string
  }> {
    const seen = new Set<string>()
    const paths: string[] = []
    for (const [key, value] of Object.entries(properties)) {
      if (INTERNAL_PROPERTY_KEYS.has(key)) continue
      seen.add(key)
      paths.push(key)
      paths.push(...nestedPropertyPaths(value, key, seen))
    }
    return paths
      .sort((left, right) => {
        if (left === 'title') return -1
        if (right === 'title') return 1
        return left.localeCompare(right)
      })
      .map((path) => {
        const segments = path.split('.')
        const depth = Math.max(0, segments.length - 1)
        const raw = propertyValueAtPath(properties, path)
        return {
          path,
          label: propertyLabel(
            depth === 0
              ? (segments[0] ?? path)
              : (segments[segments.length - 1] ?? path),
          ),
          depth,
          value: propertyPathLabel(properties, path),
          type:
            typeof raw === 'boolean'
              ? 'boolean'
              : typeof raw === 'number'
                ? Number.isInteger(raw)
                  ? 'integer'
                  : 'float'
                : propertyEntry(raw).type,
        }
      })
  }

  function referenceProperties(id: DocumentId) {
    const properties = (documentSummary(id)?.properties ?? {}) as Record<
      string,
      unknown
    >
    return referencePropertyOptions(properties)
  }

  async function loadReferenceTarget(id: DocumentId): Promise<{
    properties: ReturnType<typeof referencePropertyOptions>
    sections: Array<{ key: string; label: string; value: string }>
    fields: Array<{ path: string; label: string; type: string }>
  }> {
    let summary = documentSummary(id)
    try {
      summary = (await workspace.getDocument(id)) ?? summary
      if (summary) documentMetadata = { ...documentMetadata, [id]: summary }
    } catch {
      // Fall back to the cached summary.
    }
    let properties = (summary?.properties ?? {}) as Record<string, unknown>
    let sections: Array<{ key: string; label: string; value: string }> = []
    let sectionFields: Array<{ path: string; label: string; type: string }> = []
    try {
      const state = await readPageState(id)
      const document = new WasmCrdtDocument()
      document.loadSnapshot(state)
      const snapshot = parseSnapshot(document)
      properties = { ...properties, ...snapshot.properties }
      const shapeSections = snapshot.shape?.sections ?? {}
      const sectionKeys = Object.keys(snapshot.sections).filter(
        (key) =>
          key !== 'properties' &&
          key !== 'scratch' &&
          key !== 'icon' &&
          key !== 'title',
      )
      sectionFields = sectionKeys.map((key) => {
        const shape = shapeSections[key]
        const raw = snapshot.sections[key]
        return {
          path: key,
          label:
            key === 'checklist'
              ? 'Checklist'
              : key === 'label'
                ? 'Label'
                : propertyLabel(key),
          type: typeof shape === 'string' ? shape : typeof raw,
        }
      })
      sections = sectionKeys
        .filter((key) => {
          const shape = shapeSections[key]
          if (shape !== undefined) return shape === 'string'
          return typeof snapshot.sections[key] === 'string'
        })
        .map((key) => {
          const label =
            key === 'checklist' ? 'Checklist' : `Section ${key.slice(0, 8)}`
          const raw = snapshot.sections[key]
          const value =
            typeof raw === 'string'
              ? richTextToPlainText(raw).replace(/\s+/g, ' ').trim()
              : ''
          return { key, label, value }
        })
    } catch {
      sections = []
      sectionFields = []
    }
    const fields: Array<{ path: string; label: string; type: string }> = []
    const seenFields = new Set<string>()
    for (const field of [
      ...referencePropertyOptions(properties).map((property) => ({
        path: property.path,
        label: property.label,
        type: property.type,
      })),
      ...sectionFields,
    ]) {
      if (seenFields.has(field.path)) continue
      seenFields.add(field.path)
      fields.push(field)
    }
    return {
      properties: referencePropertyOptions(properties),
      sections,
      fields,
    }
  }

  function buildLinkOptions() {
    return sortedDocuments
      .filter((document) => canReadReference(document.id))
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
        properties: referenceProperties(document.id),
      }))
  }

  function folderDocuments(
    folder: ResolvedFolder | null,
  ): Array<{ id: DocumentId; label: string }> {
    if (!folder) return []
    return folder.pages.map((page) => ({
      id: page.id,
      label: pageTitle(page.id),
    }))
  }

  let folderDocumentFocusKey: string | null = null
  $effect(() => {
    const folderId = selectedFolderId
    if (!folderId || selectedId) {
      if (selectedId) folderDocumentFocusKey = null
      return
    }
    if (folderDocumentFocusKey === folderId) return
    const first = selectedFolder?.pages[0]
    if (!first) return
    folderDocumentFocusKey = folderId
    void tick().then(() => {
      if (selectedId || selectedFolderId !== folderId) return
      document
        .querySelector<HTMLElement>(
          `.folder-document[data-page-id="${CSS.escape(first.id)}"]`,
        )
        ?.focus()
    })
  })

  function findFolderByRouteKey(key: string): ResolvedFolder | null {
    if (key.startsWith('node~')) {
      return findFolderById(pageTree, key.slice('node~'.length))
    }
    return findFolderByFilterKey(pageTree, key)
  }

  function currentRouteHash(): string {
    if (settingsOpen) return settingsRouteHash(settingsTab)
    if (profileUserId) return profileRouteHash(profileUserId)
    const folder = findFolderById(pageTree, selectedFolderId)
    return routeHash(
      folderRouteKey(folder),
      selectedId,
      selectedId ? focusedSectionKey : null,
    )
  }

  function pushRoute(
    pageId: DocumentId | null,
    folderId: string | null,
    focus: string | null = null,
  ): void {
    settingsOpen = false
    profileUserId = null
    const folder = findFolderById(pageTree, folderId)
    const hash = routeHash(folderRouteKey(folder), pageId, focus)
    if (hash !== location.hash) window.history.pushState(null, '', hash)
    lastAppliedHash = hash
    cacheRoute(hash)
  }

  function openUserProfile(userId: UserId | null | undefined): void {
    if (!userId || userId === '*') return
    if (publicMode && !session) return
    settingsOpen = false
    if (selectedId) closeSelectedPage()
    profileUserId = userId
    focusedSectionKey = null
    selectedFolderId = null
    mobileSidebarOpen = false
    const hash = profileRouteHash(userId)
    if (hash !== location.hash) window.history.pushState(null, '', hash)
    lastAppliedHash = hash
    cacheRoute(hash)
  }

  /**
   * Resolve the table cell behind a focus target. The identity is built from
   * the row and column UUIDs, never their current order, so deep links and
   * awareness markers follow the logical cell when the table is reordered.
   */

  /**
   * Cell focus is reported separately from text selections. While a cell's
   * editor has focus, the normal caret/selection awareness represents it
   * instead.
   */

  function restoreFocusKey(
    key: string | null,
    attempt = 0,
    focusEditor = true,
  ): void {
    if (!key || focusedSectionKey !== key) return
    const flowSection = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(key)}"]`,
    )
    const flowEditor = flowSection?.closest<HTMLElement>(
      '[data-flow-editor]',
    )
    if (flowSection && flowEditor) {
      scrollToTarget(flowSection)
      flashTarget(flowSection)
      if (focusEditor) {
        flowEditor.dispatchEvent(
          new CustomEvent('planrs-focus-section', {
            bubbles: true,
            detail: { id: key },
          }),
        )
      }
      return
    }
    if (key.startsWith('toc:')) {
      const [, sectionId = '', indexValue = '0'] = key.split(':')
      const section = document.querySelector<HTMLElement>(
        `[data-page-section="${CSS.escape(sectionId)}"]`,
      )
      const headings = section
        ? [...section.querySelectorAll<HTMLElement>('h1, h2, h3')].filter(
            (element) => (element.textContent ?? '').trim() !== '',
          )
        : []
      const target = headings[Number(indexValue)] ?? null
      if (!target) {
        if (attempt < 40) {
          setTimeout(() => restoreFocusKey(key, attempt + 1), 50)
        }
        return
      }
      scrollToTarget(target)
      flashTarget(target.closest<HTMLElement>('[data-focus-key]') ?? target)
      return
    }
    const element = focusElementForKey(key)
    if (!element) {
      if (attempt < 40) {
        setTimeout(() => restoreFocusKey(key, attempt + 1), 50)
      }
      return
    }
    scrollToTarget(element)
    flashTarget(
      parseTableCellFocusKey(key)
        ? element
        : (element.closest<HTMLElement>('[data-focus-key]') ?? element),
    )
    if (!focusEditor || document.activeElement === element) return
    element.focus()
    suppressFocusClearUntil = Date.now() + 250
    if (element instanceof HTMLInputElement) {
      const end = element.value.length
      element.setSelectionRange(end, end)
    } else if (element.isContentEditable) {
      const range = document.createRange()
      range.selectNodeContents(element)
      range.collapse(false)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
  }

  function publishCollabFocus(key: string | null): void {
    // A touch swipe may focus an editor without asking to edit it. Keep the
    // existing marker until that gesture proves to be a deliberate tap.
    if (key !== null && !caretPublishingAllowed()) return
    if (collabFocusKey === key) return
    collabFocusKey = key
    collabAwareness?.setLocalStateField(
      'focus',
      key ? { key } : null,
    )
  }

  function publishCollabCellFocus(key: string | null): void {
    if (key !== null && !caretPublishingAllowed()) return
    if (collabCellFocusKey === key) return
    collabCellFocusKey = key
    collabAwareness?.setLocalStateField(
      CELL_FOCUS_FIELD,
      key ? { key } : null,
    )
  }

  function publishCollabSelection(
    next: AwarenessSelectionReport | null,
  ): void {
    if (!collabAwareness) return
    // Presence keeps the last caret/selection while the writer stays on the
    // page. Clearing it on blur or idle made remote selections flicker out
    // even though the writer never left. A new activation replaces the whole
    // report below; leaving the page destroys the awareness state.
    if (!next) return
    if (!caretPublishingAllowed()) return
    const signature = JSON.stringify(next.parts)
    if (
      collabSelectionSignature === signature &&
      collabAwareness.getLocalState()?.[SELECTION_FIELD]
    ) {
      return
    }
    collabSelectionSignature = signature
    collabAwareness.setLocalStateField(SELECTION_FIELD, next)
  }

  /**
   * Coalesce selection publishing to one report per frame. Building the report
   * reads real DOM and can touch every block the drag crosses; doing that
   * synchronously inside `selectionchange` makes the browser re-seat the
   * native range and breaks drags across text, checklists, and views.
   */
  function refreshCollabSelection(): void {
    if (!collabAwareness) return
    if (typeof requestAnimationFrame !== 'function') {
      publishCollabSelection(activeSelectionReport())
      return
    }
    if (collabSelectionFrame) return
    collabSelectionFrame = requestAnimationFrame(() => {
      collabSelectionFrame = 0
      if (!collabAwareness) return
      publishCollabSelection(activeSelectionReport())
    })
  }

  /**
   * Publish the focus and caret that a deliberate touch tap has just placed.
   * While the finger was down the activation guard held these back, so this
   * runs after the gesture is known to be a tap or a native text selection.
   */
  function publishActiveTextAwareness(): void {
    const active = document.activeElement
    let key = focusKeyFromTarget(active)
    if (
      key === null &&
      active instanceof Element &&
      active.closest('[data-flow-editor]')
    ) {
      key = focusKeyFromSelection()
    }
    if (key !== null) {
      focusedSectionKey = routeFocusKeyFromTarget(active) ?? key
      publishCollabFocus(key)
    }
    publishCollabCellFocus(cellFocusKeyFromTarget(active))
    refreshCollabSelection()
  }

  function handleSectionFocusIn(event: FocusEvent): void {
    let key = focusKeyFromTarget(event.target)
    if (
      key === null &&
      event.target instanceof Element &&
      event.target.closest('[data-flow-editor]')
    ) {
      key = focusKeyFromSelection()
    }
    const routeKey = routeFocusKeyFromTarget(event.target) ?? key
    const cellPosition = tableCellPositionFromTarget(event.target, true)
    if (cellPosition) {
      focusedSectionKey = tableCellFocusKey(
        cellPosition.rowRef,
        cellPosition.columnId,
      )
    } else if (routeKey !== null) {
      focusedSectionKey = routeKey
    }
    if (key !== null) publishCollabFocus(key)
    publishCollabCellFocus(cellFocusKeyFromTarget(event.target))
    refreshCollabSelection()
  }

  function syncFlowSectionFocus(): void {
    const active = document.activeElement
    if (
      !(active instanceof Element) ||
      !active.closest('[data-flow-editor]')
    ) {
      return
    }
    const key = focusKeyFromSelection()
    if (!key || key === focusedSectionKey) return
    focusedSectionKey = key
    publishCollabFocus(key)
  }

  function handleSectionFocusOut(_event: FocusEvent): void {
    window.setTimeout(() => {
      if (Date.now() < suppressFocusClearUntil) return
      const active = document.activeElement
      // A checklist toggle or another section control can re-render itself and
      // leave focus on the body. Keep the section anchor while the user is
      // still working in that section instead of stripping it from the URL.
      if (shouldClearSectionFocus(active)) {
        focusedSectionKey = null
        publishCollabFocus(null)
      }
      publishCollabCellFocus(cellFocusKeyFromTarget(active))
      refreshCollabSelection()
    }, 0)
  }

  async function applyRoute(route: AppRoute | null): Promise<boolean> {
    if (!route) return false
    tableCellClipboardSnapshot = null
    if (route.settingsTab) {
      if (!session) return false
      openSettings(route.settingsTab)
      return true
    }
    settingsOpen = false
    if (publicMode && !session) {
      if (route.profileId) {
        leavePublicMode()
        loginError = LINK_UNAVAILABLE
        return false
      }
      if (route.pageId && !canReadReference(route.pageId)) {
        leavePublicMode()
        loginError = LINK_UNAVAILABLE
        return false
      }
      if (
        !route.pageId &&
        route.folderKey &&
        !route.folderKey.startsWith('node~')
      ) {
        const control = createAccessControl()
        if (!control || !control.canReadFolder(route.folderKey)) {
          leavePublicMode()
          loginError = LINK_UNAVAILABLE
          return false
        }
      }
    }
    if (route.profileId) {
      if (selectedId) closeSelectedPage()
      profileUserId = route.profileId
      selectedFolderId = null
      focusedSectionKey = null
      return true
    }
    profileUserId = null
    if (!route.folderKey && !route.pageId) {
      if (selectedId) closeSelectedPage()
      selectedFolderId = null
      focusedSectionKey = null
      return true
    }
    if (
      route.pageId &&
      (!networkOnline ||
        (typeof navigator !== 'undefined' && !navigator.onLine)) &&
      offlinePolicyFor(route.pageId) === 'excluded'
    ) {
      return false
    }

    let folderId: string | null = null
    if (route.folderKey) {
      const folder = findFolderByRouteKey(route.folderKey)
      if (folder) {
        folderId = folder.id
        selectedFolderId = folder.id
      } else if (!route.pageId) {
        return false
      }
    }

    if (!route.pageId) {
      if (selectedId) closeSelectedPage()
      focusedSectionKey = null
      return folderId !== null
    }

    let known = documents.some((document) => document.id === route.pageId)
    if (!known) {
      let cached = false
      try {
        cached = (await readCachedState(route.pageId)) !== null
      } catch {
        cached = false
      }
      if (!cached && networkOnline) {
        try {
          const summary = await workspace.getDocument(route.pageId)
          if (!summary) throw new Error('Page not found')
          documentMetadata = {
            ...documentMetadata,
            [summary.id]: summary,
          }
          documentDeletedAt = {
            ...documentDeletedAt,
            [summary.id]: summary.deleted_at,
          }
          known = true
        } catch (error) {
          if (handleUnauthorized(error)) return false
        }
      }
      if (!cached && !known) return false
    }

    if (route.pageId !== selectedId) {
      await selectPage(route.pageId)
    }
    if (!initialLoaded) return false
    if (folderId) {
      selectedFolderId = folderId
    } else if (pageFolderMap[route.pageId]) {
      selectedFolderId = pageFolderMap[route.pageId]
    }
    focusedSectionKey = route.focus
    restoreFocusKey(route.focus)
    return true
  }

  async function handleHashChange(): Promise<void> {
    if (!initialRouteDone || routeApplying) return
    const hash = location.hash
    if (hash === lastAppliedHash) return
    const invite = parseRoute(hash)?.inviteCode
    if (invite) {
      invitationCode = invite
      invitationUsername = ''
      invitationUsernamePinned = false
      invitationPassword = ''
      invitationPasswordConfirm = ''
      invitationUsernameError = ''
      invitationPasswordError = ''
      invitationPasswordConfirmError = ''
      await loadInvitation(invite)
      lastAppliedHash = hash
      return
    }
    if (invitationCode) {
      invitationCode = null
      invitationError = ''
    }
    const route = parseRoute(hash)
    if (!route) {
      const fallback = currentRouteHash()
      window.history.replaceState(null, '', fallback)
      lastAppliedHash = fallback
      if (!settingsOpen) cacheRoute(fallback)
      return
    }
    routeApplying = true
    try {
      const applied = await applyRoute(route)
      const nextHash = applied ? location.hash : currentRouteHash()
      if (!applied && nextHash !== location.hash) {
        window.history.replaceState(null, '', nextHash)
      }
      lastAppliedHash = nextHash
      if (!settingsOpen) cacheRoute(nextHash)
    } finally {
      routeApplying = false
    }
  }

  $effect(() => {
    // Authorization inputs changed: drop memoized reference decisions.
    void documents
    void accessRelations
    void session
    invalidateReferenceAccess()
  })

  $effect(() => {
    if (
      pointerGestureActive ||
      !initialRouteDone ||
      routeApplying ||
      invitationCode ||
      setupRequired ||
      settingsOpen
    )
      return
    const focus = focusedSectionKey
    if (
      focus &&
      Array.isArray(snapshot.blocks) &&
      !isFocusKeyAllowed(focus)
    ) {
      focusedSectionKey = null
      return
    }
    const hash = currentRouteHash()
    cacheRoute(hash)
    if (hash === location.hash) {
      lastAppliedHash = hash
      return
    }
    window.history.replaceState(null, '', hash)
    lastAppliedHash = hash
  })

  let ensuringMinimumPageSection = false
  $effect(() => {
    // A page is never allowed to have zero sections: recover pages that were
    // created or edited before the invariant existed, or that lost their last
    // section through a concurrent edit.
    if (!initialLoaded || !isTemplatePage || !pageCanWrite) return
    if (mode === 'sections') return
    if (pageSections.length > 0) return
    if (!crdt || !socket) return
    if (ensuringMinimumPageSection) return
    ensuringMinimumPageSection = true
    void insertPageSection(0, {
      id: newSectionId(),
      type: 'text',
      value: '',
    }).finally(() => {
      ensuringMinimumPageSection = false
    })
  })

  $effect(() => {
    // Leave layout mode when the page can no longer be edited or has no
    // sections left to arrange, and keep the active target valid.
    if (!pageReorderMode) return
    if (!pageCanWrite || pageSections.length === 0) {
      pageReorderMode = false
      arrangeActiveSection = null
      return
    }
    if (
      !arrangeActiveSection ||
      !pageSections.some((section) => section.id === arrangeActiveSection)
    ) {
      arrangeActiveSection = pageSections[0]?.id ?? null
    }
  })

  $effect(() => {
    // Linked checklists update from another document's socket. Wait for the
    // moved row to reappear (its key includes the new index) before restoring
    // focus, otherwise the re-render would drop it.
    const pending = pendingChecklistReorderFocus
    if (!pending) return
    const ready = checklistItems.some(
      (item) => item.key === pending.key && item.targetId === pending.targetId,
    )
    if (!ready) return
    pendingChecklistReorderFocus = null
    void tick().then(() => {
      const row = document.querySelector<HTMLElement>(
        `[data-checklist-target="${CSS.escape(pending.targetId)}"]`,
      )
      if (row && !row.contains(document.activeElement)) row.focus()
    })
  })

  let workspaceCacheTimer: ReturnType<typeof setTimeout> | null = null
  $effect(() => {
    const cachedDocuments = documents
    const cachedTitles = pageTitles
    const cachedTree = indexReady ? indexTree : null
    const cachedIndexId = indexId
    const cachedIndexTitle = indexTitle
    const complete = documentsComplete
    if (workspaceCacheTimer) clearTimeout(workspaceCacheTimer)
    workspaceCacheTimer = setTimeout(() => {
      workspaceCacheTimer = null
      // While offline `documents` only holds the filtered sidebar subset.
      // Keep the full online list so reference targets and page metadata are
      // still available on the next offline boot.
      if (complete) cacheJson('documents', cachedDocuments)
      cacheJson('pageTitles', cachedTitles)
      if (cachedTree) cacheJson('indexTree', cachedTree)
      if (cachedIndexId) cacheJson('indexId', cachedIndexId)
      cacheJson('indexTitle', cachedIndexTitle)
    }, 300)
  })

  function subscriptionMode(kind: ModeKind): SubscriptionMode {
    if (kind === 'stream') return { kind: 'stream' }
    if (kind === 'sections') {
      return { kind: 'sections', sections: parseSections(sectionNames) }
    }
    return { kind: 'document' }
  }

  function makeHandlers(token: number) {
    return {
      canWrite: () => token === connectToken && pageCanWrite,
      onStatus(status: SocketStatus, detail?: string) {
        if (token !== connectToken) return
        const wasOffline =
          connectionStatus === 'offline' ||
          connectionStatus === 'closed' ||
          connectionStatus === 'error'
        connectionStatus = status
        connectionDetail = detail ?? ''
        if (status === 'open') {
          networkOnline = true
          void flushQueuedProperties()
          if (wasOffline) schedulePageMetaRefresh()
        }
      },
      onLog(entry: LogEntry) {
        if (token !== connectToken) return
        log(entry)
      },
      onUpdate(update: Uint8Array, event: DocumentEventMessage | null) {
        if (token !== connectToken) return
        // FR-COLLAB-015: an update can land between the first state and the
        // moment this page's document is installed. Hold it; dropping it loses
        // content the server will not send again.
        if (loadedToken !== token || !crdt) {
          earlyUpdates.push({ token, update })
          return
        }
        try {
          if (collabDoc) Y.applyUpdate(collabDoc, update, 'remote')
          crdt.applyUpdate(update)
          deltaCount += 1
          if (event) {
            documentEventCount += 1
            if (event.resync) {
              schedulePageMetaRefresh()
            } else {
              applySubscriptionActivity(event)
            }
            scheduleHistoryRefresh()
          } else {
            schedulePageMetaRefresh()
          }
          scheduleSnapshotRefresh()
          touchSelectedDocument()
          if (event?.resync) showNotice('Full state resynced.')
        } catch (error) {
          editorError = errorText(error)
        }
      },
      onSectionEvent(event: SectionEventMessage) {
        if (token !== connectToken) return
        sectionEventCount += 1
        watchedSections = {
          ...watchedSections,
          [event.section]: {
            id: event.id,
            present: event.present,
            value: event.value,
          },
        }
        scheduleHistoryRefresh()
        touchSelectedDocument()
      },
      onSubscribed() {
        if (token !== connectToken) return
        // The server has now registered the subscription, so document-scoped
        // commands and awareness are safe to send.
        if (collabAwareness) {
          sendLocalAwareness(token)
          socket?.requestAwareness()
        }
      },
      onAwareness(update: Uint8Array) {
        if (token !== connectToken || !collabAwareness) return
        try {
          applyAwarenessUpdate(collabAwareness, update, 'remote')
        } catch (error) {
          log({
            at: Date.now(),
            direction: 'error',
            text: `awareness: ${
              error instanceof Error ? error.message : String(error)
            }`,
          })
        }
      },
      onAwarenessRequest() {
        if (token !== connectToken) return
        sendLocalAwareness(token)
      },
      onError(message: string) {
        if (token !== connectToken) return
        editorError = message
      },
    }
  }

  function collaborationIdentity(): {
    id?: UserId
    name: string
    color: string
  } {
    const id = session?.user_id ?? 'public'
    const username =
      session?.username?.trim() || (publicMode ? 'Guest' : '')
    return {
      ...(session?.user_id ? { id: session.user_id } : {}),
      name: username || `User ${id.slice(0, 6)}`,
      color: avatarColor(id),
    }
  }

  function displayUsername(): string {
    return collaborationIdentity().name
  }

  function refreshAwarenessUsers(awareness: Awareness): void {
    const meta = awareness.meta
    const presence = collectAwarenessPresence(
      awareness.getStates(),
      awareness.clientID,
      (clientId) => meta.get(clientId)?.lastUpdated ?? 0,
    )
    awarenessUsers = presence.users
    focusedSections = presence.focused
    remoteCellFocus = presence.cells
    remoteSelections = presence.selections
  }

  $effect(() => {
    const focusMap = focusedSections
    pageSections
    for (const element of document.querySelectorAll<HTMLElement>(
      '[data-focus-key]',
    )) {
      const key = element.dataset.focusKey ?? ''
      const users = focusMap[key] ?? []
      if (users.length === 0) {
        element.classList.remove('section-remote-focus')
        element.removeAttribute('data-section-focus-label')
        element.style.removeProperty('--section-focus-color')
        continue
      }
      element.classList.add('section-remote-focus')
      element.dataset.sectionFocusLabel = users
        .map((entry) => entry.name)
        .join(', ')
      element.style.setProperty('--section-focus-color', users[0]!.color)
    }
  })

  function refreshCollaborationIdentity(): void {
    if (!collabAwareness) return
    const user = collaborationIdentity()
    collabUser = user
    collabAwareness.setLocalStateField('user', user)
    refreshAwarenessUsers(collabAwareness)
  }

  function collaborationFor(section: string) {
    if (!collabDoc || !collabAwareness || !collabUser) return null
    return {
      doc: collabDoc,
      section,
      awareness: collabAwareness,
      user: collabUser,
    }
  }

  function flushCollabUpdates(): void {
    for (const batcher of collabUpdateBatchers.values()) batcher.flush()
  }

  function queueCollabUpdate(
    update: Uint8Array,
    pageSocket: DocumentSocket,
    token: number,
  ): void {
    let batcher = collabUpdateBatchers.get(pageSocket)
    if (!batcher) {
      batcher = new UpdateBatcher({
        onFlush: (merged) => {
          if (token !== connectToken || pageSocket !== socket) return
          pageSocket.sendUpdate(merged)
        },
      })
      collabUpdateBatchers.set(pageSocket, batcher)
    }
    batcher.push(update)
  }

  function destroyCollaboration(): void {
    for (const batcher of collabUpdateBatchers.values()) {
      batcher.flush()
      batcher.dispose()
    }
    collabUpdateBatchers.clear()
    const doc = collabDoc
    const awareness = collabAwareness
    if (doc) doc.destroy()
    else awareness?.destroy()
    collabAwareness = null
    collabDoc = null
    collabUser = null
    collabFocusKey = null
    collabCellFocusKey = null
    collabSelectionSignature = ''
    if (collabSelectionFrame) {
      cancelAnimationFrame(collabSelectionFrame)
      collabSelectionFrame = 0
    }
    awarenessUsers = []
    focusedSections = {}
    remoteCellFocus = {}
    remoteSelections = {}
  }

  if (typeof window !== 'undefined') {
    const flush = () => flushCollabUpdates()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })

    // The emoji picker is a lazy chunk. Warm it while idle so the first open
    // is instant and the service worker has it cached for offline use.
    const prefetchEmojiPicker = () => {
      void import('./lib/components/common/EmojiPicker.svelte').catch(() => {})
    }
    const idleWindow = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number
    }
    if (idleWindow.requestIdleCallback) {
      idleWindow.requestIdleCallback(prefetchEmojiPicker, { timeout: 5_000 })
    } else {
      setTimeout(prefetchEmojiPicker, 3_000)
    }
  }

  function sendLocalAwareness(
    token: number,
    target: DocumentSocket | null = socket,
  ): void {
    if (token !== connectToken || !collabAwareness) return
    target?.sendAwareness(
      encodeAwarenessUpdate(collabAwareness, [collabAwareness.clientID]),
    )
  }

  function createCollaboration(
    initial: Uint8Array,
    token: number,
    pageSocket: DocumentSocket,
  ): void {
    destroyCollaboration()
    const doc = new Y.Doc()
    Y.applyUpdate(doc, initial)
    const awareness = new Awareness(doc)
    const user = collaborationIdentity()
    awareness.setLocalStateField('user', user)
    const activeFocus = focusKeyFromTarget(document.activeElement)
    if (activeFocus !== null && caretPublishingAllowed()) {
      collabFocusKey = activeFocus
      awareness.setLocalStateField('focus', { key: activeFocus })
    }
    const activeCellFocus = cellFocusKeyFromTarget(document.activeElement)
    if (activeCellFocus !== null && caretPublishingAllowed()) {
      collabCellFocusKey = activeCellFocus
      awareness.setLocalStateField(CELL_FOCUS_FIELD, { key: activeCellFocus })
    }
    collabUser = user
    collabDoc = doc
    collabAwareness = awareness
    refreshAwarenessUsers(awareness)
    refreshCollabSelection()

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (token !== connectToken || collabDoc !== doc) return
      if (origin === 'remote') return
      try {
        crdt?.applyUpdate(update)
      } catch (error) {
        editorError = errorText(error)
      }
      queueCollabUpdate(update, pageSocket, token)
    })

    awareness.on(
      'update',
      (
        changes: {
          added: number[]
          updated: number[]
          removed: number[]
        },
        origin: unknown,
      ) => {
        if (token !== connectToken || collabAwareness !== awareness) return
        // Only remote updates can change the visible presence and remote
        // selections. Rebuilding them on every local caret move made the page
        // re-render during a drag and disturbed the native selection.
        if (origin === 'remote') {
          refreshAwarenessUsers(awareness)
          return
        }
        const clients = [
          ...changes.added,
          ...changes.updated,
          ...changes.removed,
        ]
        if (clients.length === 0) return
        pageSocket.sendAwareness(
          encodeAwarenessUpdate(awareness, clients),
        )
      },
    )

    sendLocalAwareness(token, pageSocket)
    pageSocket.requestAwareness()
  }

  async function connectDocument(id: DocumentId, kind: ModeKind = mode): Promise<void> {
    destroyCollaboration()
    const previousId = selectedId
    const token = ++connectToken
    if (historyTimer) {
      clearTimeout(historyTimer)
      historyTimer = null
    }
    if (pageMetaRefreshTimer) {
      clearTimeout(pageMetaRefreshTimer)
      pageMetaRefreshTimer = null
    }
    if (noticeTimer) {
      clearTimeout(noticeTimer)
      noticeTimer = null
    }
    if (titleSaveTimer) {
      clearTimeout(titleSaveTimer)
      titleSaveTimer = null
    }
    for (const timer of sectionSaveTimers.values()) clearTimeout(timer)
    sectionSaveTimers.clear()
    sectionDrafts.value = {}
    headingDrafts.value = {}
    propertyDrafts.value = {}
    if (propertyBlurTimer) {
      clearTimeout(propertyBlurTimer)
      propertyBlurTimer = null
    }
    editingProperty = null
    propertyNameDraft = ''
    propertyRenamePending = null
    newPropertyName = ''
    newPropertyValue = ''
    newPropertyType = 'string'
    closeChecklistEntryEditor()
    checklistMigrationPage = null
    checklistDraft = null
    pendingChecklistFocus = null
    stopReferenceValueSubscriptions()
    richTextReferences = {}
    stopReferenceResolvers(true)
    socket?.close()
    socket = null
    if (
      previousId &&
      previousId !== id &&
      offlinePolicyFor(previousId) === 'excluded'
    ) {
      void forgetSyncedDocument(previousId)
    }
    crdt = null
    initialLoaded = false
    snapshot = { shape: null, sections: {}, properties: {}, blocks: null }
    watchedSections = {}
    deltaCount = 0
    documentEventCount = 0
    sectionEventCount = 0
    editorError = ''
    editorNotice = ''
    noticeTone = 'success'
    rawSnapshot = ''
    showRawSnapshot = false
    titleDraft.value = ''
    titleEditing = false
    if (selectedId !== id) {
      focusedSectionKey = null
      pageReorderMode = false
      arrangeActiveSection = null
      pendingChecklistReorderFocus = null
      endChecklistDrag()
    }
    selectedId = id
    mode = kind
    connectionStatus = 'connecting'
    connectionDetail = ''
    pageActivity = null
    pageCanWrite = cachedWriteAccess(id)
    void loadPageActivity(id)

    const handlers = makeHandlers(token)
    earlyUpdates = []
    const nextSocket = new DocumentSocket(id, subscriptionMode(kind), handlers)
    socket = nextSocket
    nextSocket.connect()

    try {
      const initial = await nextSocket.waitForInitial(30_000)
      if (token !== connectToken) return
      const nextDocument = new WasmCrdtDocument()
      nextDocument.loadSnapshot(initial)
      // Reads/writes are decided by the same WASM model online and offline.
      // The server still enforces every subscription and update.
      const summary = documentSummary(id)
      const deletedAt = summary?.deleted_at ?? documentDeletedAt[id] ?? null
      if (summary) {
        documentDeletedAt = { ...documentDeletedAt, [id]: summary.deleted_at }
      }
      const readAccess = canReadReference(id)
      const writeAccess = !deletedAt && canWriteReference(id)
      pageAccessCache = {
        ...pageAccessCache,
        [id]: { read: readAccess, write: writeAccess },
      }
      cacheJson('pageAccess', pageAccessCache)
      if (token !== connectToken) return
      crdt = nextDocument
      pageCanWrite = writeAccess
      createCollaboration(initial, token, nextSocket)
      initialLoaded = true
      loadedToken = token
      for (const early of earlyUpdates.splice(0)) {
        if (early.token === token) handlers.onUpdate(early.update, null)
      }
      refreshSnapshot()
      recordOfflineAccess(id)
      if (devToolsOpen) void loadHistory(null, false)
    } catch (error) {
      if (token !== connectToken) return
      editorError = errorText(error)
    }
  }

  let snapshotRefreshFrame: number | null = null

  function scheduleSnapshotRefresh(): void {
    if (snapshotRefreshFrame !== null) return
    snapshotRefreshFrame = requestAnimationFrame(() => {
      snapshotRefreshFrame = null
      refreshSnapshot()
    })
  }

  function refreshSnapshot(): void {
    if (snapshotRefreshFrame !== null) {
      cancelAnimationFrame(snapshotRefreshFrame)
      snapshotRefreshFrame = null
    }
    if (!crdt) {
      snapshot = { shape: null, sections: {}, properties: {}, blocks: null }
      return
    }
    try {
      snapshot = parseSnapshot(crdt)
    } catch (error) {
      editorError = errorText(error)
      return
    }
    initialLoaded = true

    const storedProperties =
      snapshot.properties &&
      typeof snapshot.properties === 'object' &&
      !Array.isArray(snapshot.properties)
        ? (snapshot.properties as Record<string, unknown>)
        : {}
    const nextTitle =
      typeof storedProperties.title === 'string'
        ? storedProperties.title
        : typeof selectedDocument?.properties.title === 'string'
          ? selectedDocument.properties.title
          : ''
    if (!titleEditing) titleDraft.value = nextTitle

    if (selectedId) {
      const sidebarTitle = nextTitle.trim() || '📄 Untitled'
      if (pageTitles[selectedId] !== sidebarTitle) {
        pageTitles = { ...pageTitles, [selectedId]: sidebarTitle }
      }
    }

    if (!snapshot.shape) {
      selectedSection = ''
      valueDraft.value = ''
      rawJson = false
      return
    }

    const names = Object.keys(snapshot.shape.sections)
    const nextSection = names.includes(selectedSection)
      ? selectedSection
      : (names[0] ?? '')
    if (nextSection !== selectedSection) {
      selectedSection = nextSection
      resetDraft()
    }

    const preferredStress =
      ['scratch', 'title'].find((section) => stringSections.includes(section)) ??
      stringSections[0] ??
      ''
    if (!stringSections.includes(stressSection)) {
      stressSection = preferredStress
    }
    if (sectionNames.trim() === '') {
      const preferred = ['title', 'scratch'].filter((section) =>
        names.includes(section),
      )
      sectionNames = (preferred.length > 0 ? preferred : names.slice(0, 3)).join(
        ', ',
      )
    }
    syncReferences()
  }

  function resetDraft(): void {
    rawJson = false
    refTarget = ''
    refSection = ''
    if (!snapshot.shape || !selectedSection) {
      valueDraft.value = ''
      return
    }
    const type = snapshot.shape.sections[selectedSection]
    const value = snapshot.sections[selectedSection]
    if (value === undefined) {
      valueDraft.value =
        type === 'number'
          ? '0'
          : type === 'boolean'
            ? 'true'
            : type === 'array'
              ? '[]'
              : ''
      return
    }
    if (type === 'reference' && isReferenceAnnotation(value)) {
      refTarget = value.$ref
      refSection = value.section ?? ''
      valueDraft.value = JSON.stringify(value)
      rawJson = value.sections !== undefined
      return
    }
    if (typeof value === 'string') {
      valueDraft.value = value
      return
    }
    valueDraft.value = JSON.stringify(value, null, 2)
    rawJson = true
  }

  function selectSection(name: string): void {
    selectedSection = name
    resetDraft()
  }

  function buildValueJson(type: SectionType): string {
    if (rawJson) return valueDraft.value
    switch (type) {
      case 'string':
      case 'date':
      case 'datetime_tz':
        return JSON.stringify(valueDraft.value)
      case 'number': {
        const text = valueDraft.value.trim()
        const number = Number(text)
        if (text === '' || !Number.isFinite(number)) {
          throw new Error('Enter a finite number')
        }
        return JSON.stringify(number)
      }
      case 'boolean':
        return valueDraft.value === 'true' ? 'true' : 'false'
      case 'array':
        return JSON.stringify(JSON.parse(valueDraft.value))
      case 'reference': {
        const target = tryDocumentId(refTarget.trim())
        if (!target) {
          throw new Error('Reference target document ID is required')
        }
        const annotation: ReferenceAnnotation = { $ref: target }
        if (refSection.trim() !== '') annotation.section = refSection.trim()
        return JSON.stringify(annotation)
      }
      default:
        return JSON.stringify(JSON.parse(valueDraft.value))
    }
  }

  function applySectionValues(entries: Array<[string, unknown]>): void {
    if (!crdt) return
    if (!requireLocalWrite()) return
    if (!socket) {
      editorError = 'Connect to a page before editing'
      return
    }
    editorError = ''
    try {
      let changed = false
      for (const [section, value] of entries) {
        if (sameValue(snapshot.sections[section], value)) continue
        const update = crdt.setSection(section, JSON.stringify(value))
        if (update.length > 0) {
          socket.sendUpdate(update)
          changed = true
        }
      }
      if (changed) {
        refreshSnapshot()
        touchSelectedDocument()
      }
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function commitTitle(): void {
    if (!crdt || !initialLoaded) return
    const value = committedTitle(titleDraft.value)
    if (titleDraft.value !== value) titleDraft.value = value
    if (selectedId) {
      pageTitles = { ...pageTitles, [selectedId]: value.trim() }
    }
    if (value === pageTitleValue) return
    void savePageProperties({ title: value })
  }

  function scheduleTitleCommit(): void {
    if (titleSaveTimer) clearTimeout(titleSaveTimer)
    titleSaveTimer = setTimeout(() => {
      titleSaveTimer = null
      commitTitle()
    }, 600)
  }

  function saveTitle(): void {
    titleEditing = false
    if (titleSaveTimer) {
      clearTimeout(titleSaveTimer)
      titleSaveTimer = null
    }
    commitTitle()
  }

  function openTitleEmojiPicker(anchor: HTMLElement): void {
    if (!selectedId || !pageCanWrite) return
    emojiDrawer.openFor(anchor, { kind: 'page', pageId: selectedId })
  }

  function handleTitleValue(
    value: string,
    source: 'input' | 'shortcut',
  ): void {
    if (!pageCanWrite) return
    titleDraft.value = value
    if (source === 'input') scheduleTitleCommit()
  }

  function openPageIconPicker(anchor: HTMLElement): void {
    openTitleEmojiPicker(anchor)
  }

  function openFolderIconPicker(event: Event, folderId: string): void {
    if (!isAdmin) return
    emojiDrawer.openFor(event.currentTarget as HTMLElement, {
      kind: 'folder',
      folderId,
    })
  }

  async function setPageIcon(id: DocumentId, emoji: string): Promise<void> {
    if (!canWriteLocally(id)) return
    const base =
      id === selectedId && initialLoaded
        ? titleDraft.value
        : (pageTitles[id] ?? '📄 Untitled')
    const next = pageNameWithIcon(base, emoji)
    if (next === base) return
    if (id === selectedId && crdt) {
      titleDraft.value = next
      pageTitles = { ...pageTitles, [id]: next }
      await savePageProperties({ title: next })
      return
    }
    await renamePage(id, next)
  }

  async function setFolderIcon(
    folderId: string,
    emoji: string,
  ): Promise<void> {
    if (!isAdmin) return
    const tree = cloneTree(indexTree)
    const node = findNodeAtPath(tree.nodes, folderId)
    if (!node || node.icon === emoji) return
    node.icon = emoji
    await saveTree(tree)
  }

  async function chooseEmoji(emoji: string): Promise<void> {
    const picker = emojiDrawer.take()
    if (!picker) return
    if (picker.target.kind === 'page') {
      await setPageIcon(picker.target.pageId, emoji)
    } else {
      await setFolderIcon(picker.target.folderId, emoji)
    }
  }

  async function createChecklistDocument(
    label: string,
    done: boolean,
    parentId?: string,
    richLabel?: string,
  ): Promise<ReferenceAnnotation> {
    const document = await workspace.createDocument({
      content_type: PAGE_CONTENT_TYPE,
      ...(parentId ? { parent: parentId } : {}),
    })
    const labelPath = richLabel ? 'checklist_label' : 'title'
    const title = richLabel ? richTextToPlainText(label) : label
    await withDocumentSocket(
      document.id,
      (checklistDocument, checklistSocket) => {
        const titleUpdate = checklistDocument.setProperty(
          'title',
          JSON.stringify(title),
        )
        if (titleUpdate.length > 0) checklistSocket.sendUpdate(titleUpdate)
        if (richLabel) {
          const labelUpdate = checklistDocument.setProperty(
            labelPath,
            JSON.stringify(richLabel),
          )
          if (labelUpdate.length > 0) checklistSocket.sendUpdate(labelUpdate)
        }
        const doneUpdate = checklistDocument.setProperty(
          'done',
          JSON.stringify(checklistDoneProperty(done)),
        )
        if (doneUpdate.length > 0) checklistSocket.sendUpdate(doneUpdate)
        const createdUpdate = checklistDocument.setProperty(
          'checklist_created',
          JSON.stringify(true),
        )
        if (createdUpdate.length > 0) checklistSocket.sendUpdate(createdUpdate)
      },
      'properties',
    )
    ownedChecklistPages.add(document.id)
    documents = [
      {
        ...document,
        properties: {
          ...document.properties,
          title,
          ...(richLabel ? { [labelPath]: richLabel } : {}),
          done: checklistDoneProperty(done),
          checklist_created: true,
        },
      },
      ...documents.filter((entry) => entry.id !== document.id),
    ]
    pageTitles = { ...pageTitles, [document.id]: title }
    return {
      $ref: document.id,
      properties: { label: labelPath, done: 'done' },
    }
  }

  function stopLinkedChecklist(): void {
    linkedChecklistSocket?.close()
    linkedChecklistSocket = null
    for (const socket of linkedChecklistItemSockets.values()) socket.close()
    linkedChecklistItemSockets.clear()
    linkedChecklistAnnotations = []
    linkedChecklistItemValues = {}
    linkedChecklistItemRedacted = {}
  }

  function syncLinkedChecklistItemSockets(
    annotations: ReferenceAnnotation[],
  ): void {
    const active = new Set(annotations.map((annotation) => annotation.$ref))
    for (const [id, socket] of linkedChecklistItemSockets) {
      if (active.has(id)) continue
      socket.close()
      linkedChecklistItemSockets.delete(id)
      const values = { ...linkedChecklistItemValues }
      delete values[id]
      linkedChecklistItemValues = values
      const redacted = { ...linkedChecklistItemRedacted }
      delete redacted[id]
      linkedChecklistItemRedacted = redacted
    }
    for (const id of active) {
      if (linkedChecklistItemSockets.has(id)) continue
      if (!canReadReference(id, checklistSourceId || selectedId || undefined)) {
        linkedChecklistItemRedacted = {
          ...linkedChecklistItemRedacted,
          [id]: true,
        }
        linkedChecklistItemValues = {
          ...linkedChecklistItemValues,
          [id]: {},
        }
        continue
      }
      const paths = new Set<string>()
      for (const annotation of annotations) {
        if (annotation.$ref !== id) continue
        const mapping = checklistEntryMapping(annotation)
        if (mapping.label !== '') paths.add(mapping.label)
        if (mapping.done !== '') paths.add(mapping.done)
      }
      const sections = ['properties', ...paths]
      const socket = new DocumentSocket(
        id,
        { kind: 'sections', sections },
        {
          canWrite: () => false,
          onSectionEvent(event) {
            const values = { ...linkedChecklistItemValues }
            const current = { ...(values[id] ?? {}) }
            if (event.present) current[event.section] = event.value
            else delete current[event.section]
            values[id] = current
            linkedChecklistItemValues = values
          },
        },
      )
      linkedChecklistItemSockets.set(id, socket)
      socket.connect()
    }
  }

  function connectLinkedChecklist(
    sourceId: DocumentId,
    sourceSection: string,
  ): void {
    stopLinkedChecklist()
    const socket = new DocumentSocket(
      sourceId,
      { kind: 'sections', sections: [sourceSection] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          if (event.section !== sourceSection) return
          const annotations = Array.isArray(event.value)
            ? event.value.filter(isReferenceAnnotation)
            : []
          linkedChecklistAnnotations = annotations
          syncLinkedChecklistItemSockets(annotations)
        },
      },
    )
    linkedChecklistSocket = socket
    socket.connect()
  }

  $effect(() => {
    const page = selectedId
    if (!page) return
    const wanted = new Set<string>()
    for (const section of pageSections) {
      if (section.type !== 'view' || section.draft) continue
      if (section.view?.section !== 'checklist') continue
      const key = blockChecklistKey(section.view.$ref, 'checklist')
      wanted.add(key)
      const state = blockChecklists[key]
      if (state) {
        connectBlockChecklistSource(key, state.sourceId, state.section)
        syncBlockChecklistItemSockets(
          key,
          state.sourceId,
          state.annotations,
        )
        continue
      }
      void loadBlockChecklist(section.id, section.view.$ref, 'checklist')
    }
    const stale = Object.keys(blockChecklists).filter(
      (key) => !wanted.has(key),
    )
    for (const key of stale) stopBlockChecklist(key)
  })

  $effect(() => {
    const page = selectedId
    void page
    return () =>
      untrack(() => {
        stopAllBlockChecklists()
      })
  })

  $effect(() => {
    const source = checklistSourceId
    const sourceSection = checklistSourceSection
    const page = selectedId
    if (!source || source === page) {
      stopLinkedChecklist()
      return
    }
    // The hub may replay cached section values on a microtask; keep the
    // connection setup out of the effect's tracking window as well.
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      connectLinkedChecklist(source, sourceSection)
    })
    return () => {
      cancelled = true
      stopLinkedChecklist()
    }
  })

  $effect(() => {
    if (!selectedId || !pageCanWrite || !checklistSupported) return
    if (checklistMigrationPage === selectedId) return
    if (checklistSourceId) {
      if (!checklistSourceCanWrite()) return
      if (linkedChecklistAnnotations.length === 0) return
      if (
        linkedChecklistAnnotations.every(
          (annotation) =>
            annotation.properties && !Array.isArray(annotation.properties),
        )
      ) {
        checklistMigrationPage = selectedId
        return
      }
      checklistMigrationPage = selectedId
      void updateLinkedChecklistArray(
        linkedChecklistAnnotations.map(withChecklistEntryMapping),
      ).catch((error) => {
        editorError = errorText(error)
      })
      return
    }
    if (checklistRefs.length === 0) {
      checklistMigrationPage = selectedId
      return
    }
    if (
      checklistRefs.every(
        ({ annotation }) =>
          annotation.properties && !Array.isArray(annotation.properties),
      )
    ) {
      checklistMigrationPage = selectedId
      return
    }
    checklistMigrationPage = selectedId
    void applySectionValues([
      [
        'checklist',
        checklistRefs.map(({ annotation }) =>
          withChecklistEntryMapping(annotation),
        ),
      ],
    ])
  })

  $effect(() => {
    const targetId = tryDocumentId(pendingChecklistFocus)
    if (!targetId) return
    const item = checklistItems.find((entry) => entry.targetId === targetId)
    if (!item?.loaded) return
    let cancelled = false
    let attempts = 120
    const attempt = () => {
      if (cancelled) return
      if (focusChecklistLabel(targetId)) {
        pendingChecklistFocus = null
        return
      }
      attempts -= 1
      if (attempts > 0) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
    return () => {
      cancelled = true
    }
  })

  $effect(() => {
    const draft = checklistDraft
    if (!draft) return
    let cancelled = false
    let attempts = 120
    const attempt = () => {
      if (cancelled || checklistDraft !== draft) return
      if (focusChecklistDraftLabel(draft.sectionId, draft.key)) return
      attempts -= 1
      if (attempts > 0) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
    return () => {
      cancelled = true
    }
  })

  async function updateLinkedChecklistArray(
    annotations: ReferenceAnnotation[] | ((current: ReferenceAnnotation[]) => ReferenceAnnotation[]),
  ): Promise<void> {
    const sourceId = checklistSourceId
    const sourceSection = checklistSourceSection
    if (!sourceId) return
    if (!checklistSourceCanWrite()) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    await withDocumentSocket(
      sourceId,
      (document, pageSocket) => {
        let next = annotations
        if (typeof annotations === 'function') {
          const current: unknown = JSON.parse(document.getSection(sourceSection) || 'null')
          next = annotations(Array.isArray(current) ? current.filter(isReferenceAnnotation) : [])
        }
        const update = document.setSection(
          sourceSection,
          JSON.stringify(next),
        )
        if (update.length > 0) pageSocket.sendUpdate(update)
      },
      sourceSection,
    )
  }

  async function updateChecklistValue(
    item: ChecklistItemState,
    path: string,
    value: unknown,
    force = false,
    booleanProperty = false,
  ): Promise<boolean> {
    if (path === '') return false
    if (!checklistItemCanWrite(item)) return false
    const isProperty = checklistEntryPathIsProperty(item, path)
    const next =
      isProperty && booleanProperty
        ? checklistDoneProperty(value === true)
        : isProperty
          ? checklistPropertyValue(item, path, value)
          : value
    if (!force && checklistValueMatches(item, path, next)) return true
    const resolver = isProperty ? undefined : resolvers.get(item.key)
    if (resolver && item.status === 'live') {
      try {
        resolver.send({
          type: 'set_section',
          operation: { section: path, value: next },
        })
        const current = references.find((entry) => entry.key === item.key)
        if (current) {
          if (current.sections.length > 1) {
            patchReference(item.key, {
              values: { ...(current.values ?? {}), [path]: next },
            })
          } else if (current.sections.length === 1) {
            patchReference(item.key, { value: next, present: true })
          }
        }
        return true
      } catch {
        // Fall back to a one-off socket if the subscription is not writable.
      }
    }
    try {
      await withDocumentSocket(
        item.targetId,
        (checklistDocument, checklistSocket) => {
          const update = isProperty
            ? checklistDocument.setProperty(path, JSON.stringify(next))
            : checklistDocument.setSection(path, JSON.stringify(next))
          if (update.length > 0) checklistSocket.sendUpdate(update)
        },
        isProperty ? 'properties' : path,
      )
      return true
    } catch (error) {
      editorError = errorText(error)
      return false
    }
  }

  function addChecklistItemAfter(
    item: ChecklistItemState,
    sectionId: string,
  ): 'keep' {
    // FR-CHECK-028: open the next entry and leave the label editor focused.
    // The new row takes focus once it is mounted, and that blur saves an
    // edited label. Blurring here instead would start the save while the new
    // row is still being rendered, which can leave the row out of the list.
    beginChecklistDraft(item.targetId, sectionId, item.indent)
    return 'keep'
  }

  /** Fold the updates one document received into the single one a batch carries. */
  function mergedUpdate(updates: Uint8Array[]): Uint8Array | undefined {
    const present = updates.filter((update) => update.length > 0)
    if (present.length === 0) return undefined
    return present.length === 1 ? present[0] : Y.mergeUpdates(present)
  }

  /**
   * The documents a pasted set of entries needs, and the list entries that
   * will point at them. Nothing is sent: the caller applies the operations as
   * one all-or-nothing batch (FR-SYNC-014), with the list itself when it is
   * new. With `cloneWhole` off every entry is recreated from its copied label.
   */
  function planPastedChecklistEntries(
    entries: ChecklistClipboardEntry[],
    parentId: string | undefined,
    cloneWhole = true,
  ): {
    operations: DocumentBatchOperation[]
    annotations: ReferenceAnnotation[]
    titles: Array<[DocumentId, string]>
  } {
    const operations: DocumentBatchOperation[] = []
    const annotations: ReferenceAnnotation[] = []
    const titles: Array<[DocumentId, string]> = []
    const placement = {
      content_type: PAGE_CONTENT_TYPE,
      ...(parentId ? { parent: parentId } : {}),
    }
    for (const entry of entries) {
      const rich = entry.html.trim() !== '' ? entry.html : entry.text
      const plain = richTextToPlainText(rich)
      if (plain.trim() === '') continue
      const indent = entry.indent ?? 0
      const indentFields = indent > 0 ? { indent } : {}
      const id = newDocumentId()
      titles.push([id, plain])
      const source = entry.reference
        ? tryDocumentId(entry.reference.$ref)
        : null
      if (cloneWhole && entry.reference && source && canReadReference(source)) {
        // FR-CHECK-040: an entry copied or cut whole is cloned with all of
        // its data, so the pasted entry shares nothing with it.
        operations.push({ id, sourceId: source, properties: placement })
        annotations.push({
          $ref: id,
          properties: {
            label: entry.reference.label,
            done: entry.reference.done,
          },
          ...indentFields,
        })
        continue
      }
      // A partly selected entry, or one whose item cannot be cloned.
      const item = new WasmCrdtDocument()
      const update = mergedUpdate([
        item.setProperty('title', JSON.stringify(plain)),
        item.setProperty('checklist_label', JSON.stringify(rich)),
        item.setProperty(
          'done',
          JSON.stringify(checklistDoneProperty(entry.done === true)),
        ),
        item.setProperty('checklist_created', JSON.stringify(true)),
      ])
      operations.push({ id, properties: placement, ...(update ? { update } : {}) })
      annotations.push({
        $ref: id,
        properties: { label: 'checklist_label', done: 'done' },
        ...indentFields,
      })
    }
    return { operations, annotations, titles }
  }

  /** Record documents a batch made, as the single-document paths do. */
  function adoptBatchDocuments(
    created: DocumentSummary[],
    titles: Array<[DocumentId, string]>,
  ): void {
    const ids = new Set(created.map((document) => document.id))
    for (const id of ids) ownedChecklistPages.add(id)
    documents = [
      ...created,
      ...documents.filter((document) => !ids.has(document.id)),
    ]
    pageTitles = { ...pageTitles, ...Object.fromEntries(titles) }
  }

  /**
   * Make the item documents for entries pasted into an existing list, as one
   * all-or-nothing request (FR-CHECK-043).
   */
  async function createPastedChecklistEntries(
    entries: ChecklistClipboardEntry[],
    parentId?: string,
  ): Promise<ReferenceAnnotation[]> {
    let plan = planPastedChecklistEntries(entries, parentId)
    if (plan.operations.length === 0) return []
    let created: DocumentSummary[]
    try {
      created = await workspace.applyDocumentBatch(plan.operations)
    } catch {
      // A source could not be cloned (gone, unreadable, or not on this device
      // while offline): recreate every entry from its copied label instead.
      plan = planPastedChecklistEntries(entries, parentId, false)
      created = await workspace.applyDocumentBatch(plan.operations)
    }
    adoptBatchDocuments(created, plan.titles)
    return plan.annotations
  }

  /**
   * Recreate copied checklist entries after the row that received the paste.
   * Each copied label is a value: the new entry owns its label, and references
   * inside that label keep pointing at their original targets.
   */
  function pasteChecklistEntries(
    item: ChecklistItemState,
    entries: ChecklistClipboardEntry[],
    sectionId?: string,
  ): void {
    pasteChecklist(entries, { afterItem: item.targetId, sectionId })
  }

  /**
   * Make a pasted checklist: its list document and every entry, stored as one
   * all-or-nothing batch, so a failure never leaves a half-built list behind.
   */
  async function createChecklistSourceDocument(
    entries: ChecklistClipboardEntry[],
    parentId?: DocumentId,
  ): Promise<{
    id: DocumentId
    annotations: ReferenceAnnotation[]
  } | null> {
    const listId = newDocumentId()
    const title = '📋 Copied checklist'
    const plan = (cloneWhole: boolean) => {
      const items = planPastedChecklistEntries(entries, listId, cloneWhole)
      const annotations = normalizeChecklistIndents(items.annotations)
      const list = new WasmCrdtDocument()
      const update = mergedUpdate([
        list.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS)),
        list.setProperty('title', JSON.stringify(title)),
        // Read by a later duplication of the page: this list is part of it.
        list.setProperty('checklist_list_created', JSON.stringify(true)),
        list.setSection('checklist', JSON.stringify(annotations)),
      ])
      const operations: DocumentBatchOperation[] = [
        {
          id: listId,
          properties: {
            content_type: PAGE_CONTENT_TYPE,
            ...(parentId ? { parent: parentId } : {}),
          },
          ...(update ? { update } : {}),
        },
        ...items.operations,
      ]
      return { operations, annotations, titles: items.titles }
    }
    let planned = plan(true)
    if (planned.annotations.length === 0) return null
    let created: DocumentSummary[]
    try {
      created = await workspace.applyDocumentBatch(planned.operations)
    } catch {
      // See createPastedChecklistEntries: fall back to the copied labels.
      planned = plan(false)
      created = await workspace.applyDocumentBatch(planned.operations)
    }
    adoptBatchDocuments(created, [[listId, title], ...planned.titles])
    ownedChecklistPages.delete(listId)
    return { id: listId, annotations: planned.annotations }
  }

  /**
   * Pasting copied checklist entries always creates a new checklist block. Its
   * content lives in a checklist document of its own, so the copied rows are
   * independent of the page's existing checklist or linked view.
   */
  function pasteChecklistSection(
    sectionId: PageSectionKey,
    entries: ChecklistClipboardEntry[],
  ): void {
    if (!requirePageWrite()) return
    if (!isTemplatePage) return
    const pageId = selectedId
    const work = (async () => {
      const createdSource = await createChecklistSourceDocument(
        entries,
        pageId ?? undefined,
      )
      if (!createdSource) return null
      if (selectedId !== pageId) return null
      const index = pageSectionIndex(sectionId)
      const block: PageSectionEntry = {
        id: newSectionId(),
        type: 'view',
        view: { $ref: createdSource.id, section: 'checklist' },
      }
      const inserted = await insertPageSection(index + 1, block)
      if (!inserted) return null
      // Seed the block from the annotations just written. Reading the new
      // document back over a fresh socket can race the server persistence.
      const items = await buildBlockChecklistItems(
        block.id,
        createdSource.annotations,
        blockChecklistKey(createdSource.id, 'checklist'),
      )
      primeBlockChecklist(
        createdSource.id,
        'checklist',
        block.id,
        createdSource.annotations,
        items,
      )
      return block
    })()
    void work.then((block) => {
      if (!block) return
      pushPageHistory({
        undo: async () => {
          if (selectedId !== pageId) return
          const current = findPageSection(block.id)
          if (current) await removeSection(current)
        },
        redo: async () => {
          if (selectedId !== pageId) return
          const index = pageSectionIndex(sectionId)
          await insertPageSection(index + 1, block)
          const source = block.view?.$ref
          if (source) void loadBlockChecklist(block.id, source, 'checklist')
        },
      })
    }).catch((error) => {
      editorError = errorText(error)
    })
  }

  /**
   * Break a checklist block's source reference by cloning the referenced list
   * and its item documents. The original source and every other block that
   * references it stay untouched.
   */
  async function unlinkChecklistBlock(sectionId: PageSectionKey): Promise<void> {
    const section = findPageSection(sectionId)
    if (section?.type !== 'view' || !section.view) return
    if (section.view.section !== 'checklist') return
    if (!requirePageWrite()) return
    const oldView = section.view
    if (!canWriteReference(oldView.$ref)) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    try {
      const annotations = blockChecklistForSection(sectionId)?.annotations ?? []
      // FR-CHECK-045: the list and every entry are cloned in one
      // all-or-nothing request. Cloning goes through the server, so each copy
      // keeps its source author and direct grants (DR-0016).
      const list = new WasmCrdtDocument()
      list.loadSnapshot(await readPageState(oldView.$ref))
      const listId = newDocumentId()
      const cloned: ReferenceAnnotation[] = []
      const entries: DocumentBatchOperation[] = []
      for (const annotation of annotations) {
        const id = newDocumentId()
        entries.push({
          id,
          sourceId: annotation.$ref,
          properties: { content_type: PAGE_CONTENT_TYPE, parent: listId },
        })
        // Keep the original mapping paths; only the target document changes.
        cloned.push({ ...annotation, $ref: id })
      }
      const update = mergedUpdate([
        list.setProperty('checklist_list_created', JSON.stringify(true)),
        list.setSection(oldView.section, JSON.stringify(cloned)),
      ])
      const created = await workspace.applyDocumentBatch([
        {
          id: listId,
          sourceId: oldView.$ref,
          properties: {
            content_type: PAGE_CONTENT_TYPE,
            ...(selectedId ? { parent: selectedId } : {}),
          },
          ...(update ? { update } : {}),
        },
        ...entries,
      ])
      const createdIds = new Set(created.map((document) => document.id))
      documents = [
        ...created,
        ...documents.filter((document) => !createdIds.has(document.id)),
      ]
      const clone = { id: listId }
      const newView = { $ref: clone.id, section: oldView.section }
      const clonedItems = await buildBlockChecklistItems(
        sectionId,
        cloned,
        blockChecklistKey(clone.id, oldView.section),
      )
      primeBlockChecklist(
        clone.id,
        oldView.section,
        sectionId,
        cloned,
        clonedItems,
      )
      const saved = await savePageSection({ ...section, view: newView })
      if (!saved) return
      pushPageHistory({
        undo: async () => {
          const current = findPageSection(sectionId)
          if (current) {
            await savePageSection({ ...current, view: oldView })
          }
        },
        redo: async () => {
          const current = findPageSection(sectionId)
          if (current) {
            await savePageSection({ ...current, view: newView })
          }
        },
      })
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function pasteChecklist(
    entries: ChecklistClipboardEntry[],
    target:
      | { afterItem: DocumentId; sectionId?: string }
      | { afterSection: PageSectionKey },
  ): void {
    if (!requirePageWrite()) return
    if (!checklistSourceCanWrite()) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    if (!isTemplatePage) return
    const pageId = selectedId
    const sourceId = checklistSourceId
    const sourceSection = checklistSourceSection
    const blockSectionId =
      'afterItem' in target ? target.sectionId : undefined
    const blockState = blockSectionId
      ? blockChecklistForSection(blockSectionId)
      : null
    const sameChecklist = () =>
      selectedId === pageId && checklistSourceId === sourceId &&
      checklistSourceSection === sourceSection
    let createdBlock: PageSectionEntry | null = null
    let undone = false

    async function updateEntries(
      change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
    ): Promise<void> {
      if (blockState && blockSectionId) {
        await updateBlockChecklistArray(blockSectionId, change)
      } else if (sourceId) {
        await updateLinkedChecklistArray(change)
      } else {
        applySectionValues([
          ['checklist', change(checklistRefs.map((entry) => entry.annotation))],
        ])
      }
    }

    const work = (async () => {
      const created = await createPastedChecklistEntries(entries, sourceId || pageId || undefined)
      if (undone || !sameChecklist() || created.length === 0) return []
      if ('afterSection' in target && !pageSections.some((section) =>
        section.type === 'checklist' ||
        (section.type === 'view' && !section.draft && section.view?.section === 'checklist'),
      )) {
        const index = pageSectionIndex(target.afterSection)
        const block: PageSectionEntry = { id: newSectionId(), type: 'checklist' }
        if (!await insertPageSection(index >= 0 ? index + 1 : pageSections.length, block)) return []
        createdBlock = block
      }
      if (undone || !sameChecklist()) return []
      await updateEntries((current) =>
        normalizeChecklistIndents(
          insertChecklistEntriesAfter(
            current,
            'afterItem' in target ? target.afterItem : null,
            created,
          ),
        ),
      )
      return created
    })()

    const undo = (): void => {
      pendingChecklistPasteUndo = null
      undone = true
      void work.then(async (created) => {
        if (!sameChecklist() || !requirePageWrite() || !checklistSourceCanWrite()) return
        const blockNow = blockSectionId
          ? blockChecklistForSection(blockSectionId)
          : null
        let empty = blockNow
          ? blockNow.annotations.length === 0
          : sourceId
            ? linkedChecklistAnnotations.length === 0
            : checklistRefs.length === 0
        if (created.length > 0) {
          const ids = new Set(created.map((entry) => entry.$ref))
          await updateEntries((current) => {
            const remaining = removeChecklistEntries(current, ids)
            empty = remaining.length === 0
            return remaining
          })
        }
        if (sameChecklist() && empty && createdBlock && pageSections.length > 1 && findPageSection(createdBlock.id)) {
          await removeSection(createdBlock)
        }
      }).catch((error) => { editorError = errorText(error) })
    }
    pendingSectionCommandUndo = null
    pendingChecklistPasteUndo = undo
    void work.then((created) => {
      if (created.length === 0 && pendingChecklistPasteUndo === undo) pendingChecklistPasteUndo = null
    }, (error) => {
      if (pendingChecklistPasteUndo === undo) pendingChecklistPasteUndo = null
      editorError = errorText(error)
    })
  }

  function handleChecklistDraftEnter(
    sectionId: PageSectionKey,
    html: string,
  ): 'clear' | undefined {
    const draft = checklistDraft
    if (draft && !draft.creating && !isRichTextEmpty(html)) {
      // FR-CHECK-027: keep the caret in this row for the next entry and create
      // the entered one in the background. The row never unmounts, so typing
      // does not wait for the server and no keystroke is lost.
      const indent = draft.indent
      draft.label = ''
      queueChecklistEntry(draft, html, indent)
      return 'clear'
    }
    const last = checklistItems[checklistItems.length - 1]
    const isLast =
      !draft?.afterTargetId || draft.afterTargetId === last?.targetId
    checklistDraft = null
    if (isLast) void addSectionAfter(sectionId)
    return undefined
  }

  function indentChecklistDraft(direction: -1 | 1): void {
    const draft = checklistDraft
    if (!draft) return
    const list = checklistListFor(draft.sectionId)
    const anchor = draft.afterTargetId
      ? list.findIndex((annotation) => annotation.$ref === draft.afterTargetId)
      : -1
    const previousIndex =
      anchor >= 0 ? checklistSubtreeEnd(list, anchor) - 1 : list.length - 1
    const previous = list[previousIndex]
    const max = Math.min(
      (previous ? checklistIndent(previous) : -1) + 1,
      MAX_CHECKLIST_INDENT,
    )
    const next = Math.max(
      0,
      Math.min(draft.indent + direction, max),
    )
    if (next !== draft.indent) draft.indent = next
  }

  function beginChecklistDraft(
    afterTargetId: DocumentId | null,
    sectionId: string,
    indent = 0,
  ): void {
    if (!requirePageWrite()) return
    const block = blockChecklistForSection(sectionId)
    if (block ? !canWriteReference(block.sourceId) : !checklistSourceCanWrite()) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    if (!isTemplatePage) return
    if (checklistDraft) {
      void tick().then(() =>
        focusChecklistDraftLabel(checklistDraft?.sectionId, checklistDraft?.key),
      )
      return
    }
    checklistDraft = {
      key: `draft:${uuidv7()}`,
      label: '',
      creating: false,
      afterTargetId,
      indent,
      sectionId,
    }
  }

  function setChecklistDraftLabel(html: string, key: string): void {
    if (checklistDraft?.key === key) checklistDraft.label = html
  }

  /**
   * Creates one checklist entry and inserts it after `draft.afterTargetId`,
   * then moves the draft below it so later entries keep their order.
   */
  async function createChecklistEntry(
    draft: ChecklistDraft,
    plain: string,
    indent: number,
  ): Promise<void> {
    const block = blockChecklistForSection(draft.sectionId)
    const reference = await createChecklistDocument(
      plain,
      false,
      block?.sourceId || checklistSourceId || selectedId || undefined,
    )
    const entry = { ...reference, indent }
    const placed = (annotations: ReferenceAnnotation[]) => {
      const next = [...annotations]
      const index = draft.afterTargetId
        ? next.findIndex(
            (annotation) => annotation.$ref === draft.afterTargetId,
          )
        : -1
      next.splice(
        index >= 0 ? checklistSubtreeEnd(next, index) : next.length,
        0,
        entry,
      )
      return normalizeChecklistIndents(next)
    }
    if (block) {
      await updateBlockChecklistArray(draft.sectionId, placed)
    } else if (checklistSourceId) {
      await updateLinkedChecklistArray(placed(linkedChecklistAnnotations))
    } else {
      applySectionValues([
        ['checklist', placed(checklistRefs.map((item) => item.annotation))],
      ])
    }
    const created = tryDocumentId(reference.$ref)
    if (created) draft.afterTargetId = created
    // FR-CHECK-039: a new entry is one step of the page history. The item
    // document is kept, so redo puts the same entry back.
    const sectionId = draft.sectionId
    pushPageHistory({
      undo: async () => {
        await setChecklistList(
          sectionId,
          checklistListFor(sectionId).filter(
            (annotation) => annotation.$ref !== entry.$ref,
          ),
        )
      },
      redo: async () => {
        const list = checklistListFor(sectionId)
        if (list.some((annotation) => annotation.$ref === entry.$ref)) return
        await setChecklistList(sectionId, placed(list))
      },
    })
  }

  /** Queues an entry for creation and reports a failure with its text. */
  function queueChecklistEntry(
    draft: ChecklistDraft,
    html: string,
    indent: number,
  ): Promise<void> {
    const plain = richTextToPlainText(html)
    const job = checklistEntryQueue.then(() =>
      createChecklistEntry(draft, plain, indent),
    )
    checklistEntryQueue = job.catch((error) => {
      editorError = `Could not add "${plain}": ${errorText(error)}`
    })
    return checklistEntryQueue
  }

  async function commitChecklistDraft(
    html: string,
    key?: string,
  ): Promise<void> {
    const draft = checklistDraft
    if (!draft || draft.creating) return
    // A retired draft row can still blur while it is torn down.
    if (key !== undefined && key !== draft.key) return
    const label = isRichTextEmpty(html) ? '' : html
    const plain = richTextToPlainText(label)
    if (plain.trim() === '') {
      // A blur can fire while the draft row is being mounted or moved during a
      // render. Defer the clear so it does not mutate state in that phase.
      queueMicrotask(() => {
        if (checklistDraft === draft) checklistDraft = null
      })
      return
    }
    draft.creating = true
    await queueChecklistEntry(draft, label, draft.indent)
    if (checklistDraft === draft) checklistDraft = null
  }

  function openEditChecklistEntryEditor(item: ChecklistItemState): void {
    if (!requirePageWrite()) return
    if (!checklistItemCanWrite(item)) return
    if (
      checklistEntryEditor?.mode === 'edit' &&
      checklistEntryEditor.key === item.key
    ) {
      closeChecklistEntryEditor()
      return
    }
    checklistEntryEditor = {
      mode: 'edit',
      key: item.key,
      index: item.index,
      targetId: item.targetId,
      loading: true,
      fields: [],
      label: item.mapping.label,
      done: item.mapping.done,
      newPropertyOpen: false,
      newPropertyName: '',
      error: '',
    }
    void loadChecklistEntryTarget(item.targetId, true)
  }

  function closeChecklistEntryEditor(): void {
    checklistEntryEditor = null
  }

  function checklistEntryEditorUnpublished(
    editor: NonNullable<typeof checklistEntryEditor>,
  ): boolean {
    const item =
      editor.index !== null
        ? checklistItems[editor.index]
        : checklistItems.find((entry) => entry.key === editor.key)
    if (!item) return true
    return (
      item.targetId !== editor.targetId ||
      item.mapping.label !== editor.label ||
      item.mapping.done !== editor.done
    )
  }

  async function loadChecklistEntryTarget(
    targetId: DocumentId,
    preserve: boolean,
  ): Promise<void> {
    const editor = checklistEntryEditor
    if (!editor) return
    editor.loading = true
    editor.error = ''
    try {
      const details = await loadReferenceTarget(targetId)
      if (checklistEntryEditor !== editor || editor.targetId !== targetId) {
        return
      }
      const fields = [...details.fields]
      for (const path of [editor.label, editor.done]) {
        if (path === '' || fields.some((field) => field.path === path)) continue
        fields.push({ path, label: propertyLabel(path), type: 'field' })
      }
      editor.fields = fields
      if (!preserve) {
        const labelField =
          details.fields.find(
            (field) => field.path === 'title' && field.type === 'string',
          ) ??
          details.fields.find((field) => field.type === 'string') ??
          details.fields[0]
        const doneField =
          details.fields.find(
            (field) => field.path === 'done' && field.type === 'boolean',
          ) ?? details.fields.find((field) => field.type === 'boolean')
        editor.label = labelField?.path ?? ''
        editor.done = doneField?.path ?? ''
      }
    } catch (error) {
      if (checklistEntryEditor === editor && editor.targetId === targetId) {
        editor.error = errorText(error)
      }
    } finally {
      if (checklistEntryEditor === editor && editor.targetId === targetId) {
        editor.loading = false
      }
    }
  }

  function chooseChecklistEntryPage(targetId: DocumentId): void {
    const editor = checklistEntryEditor
    if (!editor) return
    editor.targetId = targetId
    editor.fields = []
    editor.label = ''
    editor.done = ''
    editor.newPropertyOpen = false
    editor.newPropertyName = ''
    editor.error = ''
    void loadChecklistEntryTarget(targetId, false)
  }

  function openChecklistEntryNewProperty(): void {
    const editor = checklistEntryEditor
    if (!editor) return
    const existing = new Set(editor.fields.map((field) => field.path))
    let name = 'done'
    let index = 2
    while (existing.has(name)) {
      name = `done-${index}`
      index += 1
    }
    editor.newPropertyName = name
    editor.newPropertyOpen = true
    editor.error = ''
  }

  function closeChecklistEntryNewProperty(): void {
    if (!checklistEntryEditor) return
    checklistEntryEditor.newPropertyOpen = false
    checklistEntryEditor.error = ''
  }

  async function createChecklistEntryBooleanProperty(): Promise<void> {
    const editor = checklistEntryEditor
    if (!editor) return
    const pageId = editor.targetId
    const name = editor.newPropertyName.trim()
    if (!pageId || name === '') return
    if (!canWriteReference(pageId)) {
      editor.error = 'You do not have write access to this page.'
      return
    }
    if (editor.fields.some((field) => field.path === name)) {
      editor.error = 'That property already exists.'
      return
    }
    editor.error = ''
    try {
      await withDocumentSocket(
        pageId,
        (document, socket) => {
          const update = document.setProperty(
            name,
            JSON.stringify(checklistDoneProperty(false)),
          )
          if (update.length > 0) socket.sendUpdate(update)
        },
        'properties',
      )
      if (checklistEntryEditor !== editor) return
      await loadChecklistEntryTarget(pageId, true)
      if (checklistEntryEditor !== editor) return
      editor.done = name
      editor.newPropertyOpen = false
    } catch (error) {
      editor.error = errorText(error)
    }
  }

  async function saveChecklistEntryEditor(): Promise<void> {
    const editor = checklistEntryEditor
    if (!editor) return
    if (
      !editor.targetId ||
      editor.label === '' ||
      editor.done === '' ||
      editor.index === null
    ) {
      editor.error = 'Choose a page, label property, and checked property.'
      return
    }
    editor.error = ''
    const annotation: ReferenceAnnotation = {
      $ref: editor.targetId,
      properties: {
        label: editor.label,
        done: editor.done,
      },
    }
    try {
      if (checklistSourceId) {
        const next = linkedChecklistAnnotations.map((current, index) =>
          index === editor.index ? annotation : current,
        )
        await updateLinkedChecklistArray(next)
      } else {
        const next = checklistRefs.map(({ index, annotation: current }) =>
          index === editor.index ? annotation : current,
        )
        await applySectionValues([['checklist', next]])
      }
      closeChecklistEntryEditor()
    } catch (error) {
      editor.error = errorText(error)
    }
  }

  async function toggleChecklist(
    item: ChecklistItemState,
    sectionId?: string,
  ): Promise<void> {
    if (item.mapping.done === '') return
    const path = item.mapping.done
    if (await updateChecklistValue(item, path, !item.done, false, true)) {
      if (sectionId) await refreshBlockChecklist(sectionId)
      pushPageHistory({
        undo: async () => {
          await updateChecklistValue(item, path, item.done, true, true)
          if (sectionId) await refreshBlockChecklist(sectionId)
        },
        redo: async () => {
          await updateChecklistValue(item, path, !item.done, true, true)
          if (sectionId) await refreshBlockChecklist(sectionId)
        },
      })
    }
  }

  function saveChecklistLabel(
    item: ChecklistItemState,
    value: string,
    sectionId?: string,
  ): Promise<void> {
    const save = checklistLabelSave.then(() =>
      writeChecklistLabel(item, value, sectionId),
    )
    checklistLabelSave = save.catch(() => {})
    return save
  }

  async function writeChecklistLabel(
    item: ChecklistItemState,
    value: string,
    sectionId?: string,
  ): Promise<void> {
    if (item.mapping.label === '' || item.label === value) return
    // A cut removes the entry and then blurs its label editor. Do not save a
    // label for an entry that is no longer in the list; that would push a late
    // history entry and become the target of the next Ctrl+Z.
    if (
      !checklistListFor(sectionId).some(
        (annotation) => annotation.$ref === item.targetId,
      )
    ) {
      return
    }
    const isProperty = checklistEntryPathIsProperty(
      item,
      item.mapping.label,
    )
    const next =
      isProperty && item.mapping.label !== 'checklist_label'
        ? richTextToPlainText(value)
        : value
    // The editor reports HTML, so compare what would be stored: an untouched
    // plain-text label must not be saved, refreshed, and pushed to history.
    if (next === item.label) return
    const previous = item.values
      ? checklistEntryValue(item.values, item.mapping.label)
      : undefined
    if (!(await updateChecklistValue(item, item.mapping.label, next))) return
    if (sectionId) await refreshBlockChecklist(sectionId)
    if (previous !== undefined) {
      const path = item.mapping.label
      pushPageHistory({
        undo: async () => {
          await updateChecklistValue(item, path, previous, true)
          if (sectionId) await refreshBlockChecklist(sectionId)
        },
        redo: async () => {
          await updateChecklistValue(item, path, next, true)
          if (sectionId) await refreshBlockChecklist(sectionId)
        },
      })
    }
    if (isProperty && item.mapping.label === 'title') {
      const title = typeof next === 'string' ? next : ''
      pageTitles = { ...pageTitles, [item.targetId]: title }
      documents = documents.map((document) =>
        document.id === item.targetId
          ? {
              ...document,
              properties: { ...document.properties, title },
            }
          : document,
      )
    }
  }

  function tableRowLabel(ref: TableRowKey): string {
    if (isDocumentId(ref) && tableDocRedacted[ref]) return REDACTED_REFERENCE
    const text = isDocumentId(ref)
      ? tableRowStoredTitle(tableDocValues[ref])
      : ''
    if (text.trim() !== '') return text
    return isDocumentId(ref) ? pageTitle(ref) : 'New row'
  }

  function isLocalTableRow(rowRef: TableRowKey): rowRef is LocalRowId {
    return isLocalRowId(rowRef)
  }

  function tableCellConfig(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): TableCellConfig | null {
    return linkedTableCellConfig(tableConfig, rowRef, column)
  }

  function tableCellValueFrom(
    config: TableSectionConfig,
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown {
    const cell = linkedTableCellConfig(config, rowRef, column)
    if (!cell) return undefined
    if (cell.path === '' || cell.path === 'title') {
      return { type: 'reference', value: { $ref: cell.$ref } }
    }
    return propertyValueAtPath(tableDocValues[cell.$ref] ?? {}, cell.path)
  }

  function tableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown {
    return tableCellValueFrom(tableConfig, rowRef, column)
  }

  function viewTableCellValue(
    config: TableSectionConfig,
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown {
    return tableCellValueFrom(config, rowRef, column)
  }

  function tableCellEditorValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown {
    const cell = tableCellConfig(rowRef, column)
    if (cell?.path === 'title') {
      // The "Untitled" label is only how an empty title is displayed. Editing
      // starts from what is stored, so typing does not append to the label.
      return {
        type: 'string',
        value: tableRowStoredTitle(tableDocValues[cell.$ref]),
      }
    }
    const value = tableCellValue(rowRef, column)
    if (cell && tableCellIsColumnBinding(cell, rowRef, column)) {
      // The column's type decides the editor, so a cell keeps up when the
      // column type is changed after it was filled in.
      return tableCellValueForColumn(value, column.type).value
    }
    return value === undefined
      ? defaultTablePropertyValue(column.type)
      : value
  }

  function tableCellCanWrite(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): boolean {
    return (
      pageCanWrite &&
      linkedTableCellCanWrite(
        tableConfig,
        rowRef,
        column,
        canWriteReference,
      )
    )
  }

  function tableCellRedacted(
    config: TableSectionConfig,
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): boolean {
    return linkedTableCellRedacted(
      config,
      rowRef,
      column,
      tableDocumentReadable,
      tableDocRedacted,
    )
  }

  function tableCellCanEnterEdit(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): boolean {
    if (!pageCanWrite) return false
    const cell = tableCellConfig(rowRef, column)
    if (!cell) return true
    if (cell.path === '') return false
    return tableCellCanWrite(rowRef, column)
  }

  function tableCellValueEditable(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): boolean {
    const cell = tableCellConfig(rowRef, column)
    return !!cell && cell.path !== '' && tableCellCanWrite(rowRef, column)
  }

  async function startTableCellEdit(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<void> {
    if (!requirePageWrite()) return
    let target = rowRef
    if (!tableCellConfig(rowRef, column) && isLocalTableRow(rowRef)) {
      const id = await materializeTableRow(rowRef)
      if (!id) return
      // The row page has to be rendered under its new identity before the
      // edit state names it, otherwise the editor opens on a row that is
      // about to be replaced.
      await tick()
      target = id
    }
    const cell = tableCellConfig(target, column)
    if (!cell) {
      openTableCellSetup(target, column)
      return
    }
    if (cell.path === '') {
      return
    }
    if (!tableCellCanWrite(target, column)) {
      showWarning('You do not have write access to that document.')
      return
    }
    const current = propertyEntry(tableCellEditorValue(target, column))
    const targetCell = tableCellConfig(target, column)
    // FR-TABLE-030: a stored value the column cannot read stays until the
    // writer replaces it on purpose, so do not flip it from a key press.
    const unreadable =
      targetCell !== null &&
      targetCell !== undefined &&
      tableCellIsColumnBinding(targetCell, target, column) &&
      tableCellValueForColumn(tableCellValue(target, column), column.type)
        .mismatch
    if (current.type === 'boolean' && !unreadable) {
      // A checkbox has no draft to type, so activating the cell flips it
      // instead of opening a second checkbox on top of the first. A row that
      // was only just created keeps its default; the press that created it
      // was aimed at an empty cell, not at a checkbox.
      if (target === rowRef) {
        await saveTableCell(target, column, {
          type: 'boolean',
          value: current.value !== true,
        })
      } else {
        focusTableCell(target, column.id, tableSection?.id)
      }
      return
    }
    tableCellSetup = null
    tableCellEdit = {
      sectionId: tableSection?.id ?? '',
      rowRef: target,
      columnId: column.id,
    }
  }

  /** Editing state belongs to one table; switching tables closes it. */
  function activateTableSection(sectionId: string): void {
    if (tableSection?.id === sectionId) return
    finishTableCellEdit()
    tableCellSetup = null
    tableColumnEditor = null
    tableColumnMenu = null
    tableColumnDrag = null
    tableColumnDrop = null
    tableRowDrag = null
    tableRowDragSection = null
    tableRowDrop = null
    activeTableSectionId = sectionId
  }

  function finishTableCellEdit(restoreFocus = false): void {
    const edit = tableCellEdit
    tableCellEdit = null
    tableCellInvalidDraft = null
    if (restoreFocus && edit) {
      void tick().then(() => {
        focusTableCell(edit.rowRef, edit.columnId, edit.sectionId)
      })
    }
  }

  function tableCellDraftInvalid(): boolean {
    const draft = tableCellInvalidDraft
    if (!draft) return false
    const field = draft.field
    const text =
      field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
        ? field.value
        : null
    if (field.isConnected && text === draft.raw) return true
    tableCellInvalidDraft = null
    return false
  }

  /**
   * Save the open cell editor's draft before focus moves on. Leaving the field
   * is what saves it, through the shared value editor. Returns false when the
   * draft could not be saved; focus then goes back to the field, next to the
   * reason, instead of moving away from a value that would be lost.
   */
  function commitTableCellEditor(): boolean {
    const field = document.activeElement
    if (
      !(field instanceof HTMLElement) ||
      !field.closest('.table-cell-editor')
    ) {
      return true
    }
    field.blur()
    if (!tableCellDraftInvalid()) return true
    field.focus()
    return false
  }

  function handleTableCellEditorKeydown(
    event: KeyboardEvent,
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): void {
    if (event.key === 'Escape') {
      // The field has already put the stored value back, so closing saves
      // nothing.
      event.preventDefault()
      finishTableCellEdit(true)
      return
    }
    if (
      event.key !== 'Tab' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return
    }
    // An editor can hold several controls (list items, dictionary entries, a
    // date picker, the link action). Tab walks those first and moves to the
    // next cell only from the editor's edge.
    const editor = event.currentTarget
    if (editor instanceof HTMLElement) {
      const stops = [
        ...editor.querySelectorAll<HTMLElement>(
          'input, select, textarea, button, [contenteditable="true"], [tabindex]',
        ),
      ].filter(
        (element) =>
          element.tabIndex >= 0 &&
          !(element as HTMLInputElement).disabled &&
          element.getClientRects().length > 0,
      )
      const edge = event.shiftKey ? stops[0] : stops.at(-1)
      const active = document.activeElement
      if (edge && active !== edge && editor.contains(active)) return
    }
    const sectionId = tableCellEdit?.sectionId ?? tableSection?.id
    const next = tabAdjacentTableCell(
      tableConfig,
      rowRef,
      column.id,
      event.shiftKey ? -1 : 1,
    )
    // Past the first or last cell Tab keeps its normal meaning, so the table
    // is never a keyboard trap.
    if (!next) return
    event.preventDefault()
    if (!commitTableCellEditor()) return
    focusTableCell(next.rowRef, next.columnId, sectionId)
  }

  function focusAdjacentTableCell(
    rowRef: TableRowKey,
    column: TableColumnConfig,
    direction: -1 | 1,
  ): void {
    if (!commitTableCellEditor()) return
    moveTableCellFocus(rowRef, column, direction < 0 ? 'up' : 'down')
  }

  function moveTableCellFocus(
    rowRef: TableRowKey,
    column: TableColumnConfig,
    direction: TableCellDirection,
  ): void {
    finishTableCellEdit()
    const sectionId = tableSection?.id
    // A blank draft row at the end is disposable: arrowing out of it drops it
    // instead of leaving an empty row behind.
    const trailingDraft =
      pageCanWrite &&
      (direction === 'up' || direction === 'down') &&
      tableConfig.rows[tableConfig.rows.length - 1]?.$ref === rowRef &&
      isTableRowDraftEmpty(rowRef)
    if (trailingDraft) void removeTableRow({ $ref: rowRef })
    const next = adjacentTableCell(tableConfig, rowRef, column.id, direction)
    if (next) {
      // The same row can also be shown by a view of this table elsewhere on
      // the page; stay in the table the key was pressed in.
      focusTableCell(next.rowRef, next.columnId, sectionId)
      return
    }
    if (direction === 'up') {
      if (sectionId) focusAdjacentPageSection(sectionId, -1)
      return
    }
    if (direction === 'down') {
      if (!pageCanWrite) {
        if (sectionId) focusAdjacentPageSection(sectionId, 1)
        return
      }
      // FR-SECTION-029: arrows never add a row or a block. Past the last row
      // the caret moves to the next block, or stops after the table.
      if (sectionId && !focusAdjacentPageSection(sectionId, 1)) {
        focusBlockEnd(sectionId)
      }
    }
  }

  function handleTableCellPointerDown(event: PointerEvent): void {
    tableCellPointerTarget = null
    tableCellPointerType = event.pointerType
    if (event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, input, select, textarea')) return
    const cell = event.currentTarget as HTMLElement
    if (!cell.contains(document.activeElement)) {
      tableCellPointerTarget = cell
    }
  }

  function handleTableCellClick(
    event: MouseEvent,
    rowRef: TableRowKey,
    column: TableColumnConfig,
    editing: boolean,
    allowAnchor = false,
  ): void {
    if (!pageCanWrite || editing) return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, input, select, textarea')) return
    if (!allowAnchor && target?.closest('a')) return
    const cell = event.currentTarget as HTMLElement
    const firstClick = tableCellPointerTarget === cell
    tableCellPointerTarget = null
    if (firstClick) {
      if (isLocalTableRow(rowRef) && !tableCellConfig(rowRef, column)) {
        // A draft row has nothing to inspect, so the first click should start
        // filling it instead of needing a second click.
        void startTableCellEdit(rowRef, column)
        return
      }
      cell.focus()
      return
    }
    void startTableCellEdit(rowRef, column)
  }

  function handleTableCellClickCapture(
    event: MouseEvent,
    rowRef: TableRowKey,
    column: TableColumnConfig,
    editing: boolean,
  ): void {
    // Keyboard activation and modified clicks still follow the reference link.
    if (event.detail === 0) return
    if (event.ctrlKey || event.metaKey || event.shiftKey) return
    if (!tableCellCanEnterEdit(rowRef, column)) return
    const pointerType = tableCellPointerType
    tableCellPointerType = null
    const target = event.target as HTMLElement | null
    if (!target?.closest('a')) return
    // Touch has no modifier key for "follow the link", so let the tap open the
    // reference instead of starting cell selection. Tapping off the link still
    // selects and edits the cell as usual.
    if (pointerType === 'touch' || pointerType === 'pen') return
    event.preventDefault()
    event.stopPropagation()
    handleTableCellClick(event, rowRef, column, editing, true)
  }

  function handleTableCellKeydown(
    event: KeyboardEvent,
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): void {
    if (event.target !== event.currentTarget) return
    if (event.altKey) {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault()
        void moveTableRow(
          rowRef,
          event.key === 'ArrowUp' ? -1 : 1,
          tableCellSelector(rowRef, column.id),
        )
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        void moveTableColumn(
          column.id,
          event.key === 'ArrowLeft' ? -1 : 1,
          tableCellSelector(rowRef, column.id),
        )
      }
      return
    }

    if (event.ctrlKey || event.metaKey) {
      if (event.key === 'c' || event.key === 'C') {
        event.preventDefault()
        void copyTableCellValue(rowRef, column)
      } else if (event.key === 'x' || event.key === 'X') {
        event.preventDefault()
        void cutTableCellValue(rowRef, column)
      } else if (event.key === 'v' || event.key === 'V') {
        event.preventDefault()
        void pasteTableCellValue(rowRef, column)
      }
      return
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      void deleteTableCellValue(rowRef, column)
      return
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveTableCellFocus(rowRef, column, 'up')
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveTableCellFocus(rowRef, column, 'down')
      return
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      moveTableCellFocus(rowRef, column, 'left')
      return
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      moveTableCellFocus(rowRef, column, 'right')
      return
    }
    if ((event.key === 'Enter' || event.key === ' ') && pageCanWrite) {
      event.preventDefault()
      void startTableCellEdit(rowRef, column)
    }
  }

  function tableCellCopyText(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): string {
    if (tableCellRedacted(tableConfig, rowRef, column)) return ''
    return tableCellClipboardText(tableCellValue(rowRef, column), {
      documents: propertyDocumentOptions,
      users: propertyUserOptions,
    })
  }

  function tableCellCopyHtml(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): string {
    if (tableCellRedacted(tableConfig, rowRef, column)) return ''
    return tableCellClipboardHtml(tableCellValue(rowRef, column), {
      documents: propertyDocumentOptions,
      users: propertyUserOptions,
    })
  }

  function tableCellCopyValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown | undefined {
    if (tableCellRedacted(tableConfig, rowRef, column)) return undefined
    const cell = tableCellConfig(rowRef, column)
    if (!cell) return undefined
    if (cell.path === 'title') {
      return { type: 'string', value: tableRowLabel(rowRef) }
    }
    return tableCellValue(rowRef, column)
  }

  async function writeTableCellClipboard(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<boolean> {
    const value = tableCellCopyValue(rowRef, column)
    const text = tableCellCopyText(rowRef, column)
    const html = tableCellCopyHtml(rowRef, column)
    tableCellClipboardSnapshot = { text, html, value, at: Date.now() }
    const copied = await writeClipboardContents({
      text,
      html,
      custom:
        value === undefined
          ? undefined
          : {
              [TABLE_CELL_CLIPBOARD_MIME]: serializeTableCellClipboard(value),
            },
    })
    if (!copied) editorError = 'Could not copy the cell value.'
    return copied
  }

  async function copyTableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<void> {
    await writeTableCellClipboard(rowRef, column)
  }

  async function pasteTableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<void> {
    if (!tableCellValueEditable(rowRef, column)) return
    const cell = tableCellConfig(rowRef, column)
    if (!cell) return
    const clipboard = await readClipboardContents()
    const snapshot = tableCellClipboardSnapshot
    const freshSnapshot =
      snapshot && Date.now() - snapshot.at < 60_000 ? snapshot : null
    const targetType = cell.path === 'title' ? 'string' : column.type
    let source: unknown | undefined
    if (clipboard) {
      if (
        freshSnapshot &&
        freshSnapshot.text === clipboard.text &&
        freshSnapshot.html === clipboard.html
      ) {
        source = freshSnapshot.value
      }
      if (source === undefined) {
        const encoded = clipboard.custom[TABLE_CELL_CLIPBOARD_MIME]
        if (encoded !== undefined) {
          source = parseTableCellClipboard(encoded)
        }
      }
      if (source === undefined) {
        const checklist = parseChecklistClipboard(
          clipboard.custom[CHECKLIST_CLIPBOARD_MIME] ?? '',
        )
        if (checklist) {
          source = tableCellChecklistSource(checklist, targetType)
        }
      }
      if (source === undefined) source = tableCellValueFromHtml(clipboard.html)
      if (source === undefined) {
        const text = clipboard.text.trim()
        if (text !== '') source = text
      }
    }
    if (source === undefined && clipboard === null && freshSnapshot) {
      source = freshSnapshot.value
    }
    if (source === undefined) return
    const next = tableCellPastedValue(source, targetType, {
      documents: propertyDocumentOptions,
      users: propertyUserOptions,
    })
    if (next === undefined) {
      showError(
        `That value is not compatible with the ${column.name} column.`,
      )
      return
    }
    await saveTableCell(rowRef, column, next)
  }

  async function clearTableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<void> {
    if (!tableCellValueEditable(rowRef, column)) return
    const value = tableCellValue(rowRef, column)
    if (value === undefined) return
    await saveTableCell(rowRef, column, tableCellEmptyValue(value))
  }

  async function cutTableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<void> {
    const copied = await writeTableCellClipboard(rowRef, column)
    if (copied) await clearTableCellValue(rowRef, column)
  }

  async function deleteTableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<void> {
    await clearTableCellValue(rowRef, column)
  }

  /**
   * The property a cell edit is stored in, or `null` when the cell cannot be
   * written; the writer is told why. It is looked up when the edit is made:
   * a save can wait behind another one, and by the time it runs a different
   * table may be the active one.
   */
  function tableCellSaveTarget(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): TableCellConfig | null {
    const cell = tableCellConfig(rowRef, column)
    if (!cell) {
      openTableCellSetup(rowRef, column)
      return null
    }
    if (!tableCellCanWrite(rowRef, column)) {
      showWarning('You do not have write access to that document.')
      return null
    }
    return cell
  }

  async function saveTableCell(
    rowRef: TableRowKey,
    column: TableColumnConfig,
    value: unknown,
  ): Promise<void> {
    const cell = tableCellSaveTarget(rowRef, column)
    if (cell) await storeTableCell(cell, value)
  }

  async function storeTableCell(
    cell: TableCellConfig,
    value: unknown,
  ): Promise<void> {
    const existing = tableDocValues[cell.$ref]?.[cell.path]
    const scalar = propertyEntry(value).value
    if (tableCellValueUnchanged(cell.path, existing, value, scalar)) return
    const next = tableCellNextValue(cell.path, existing, value, scalar)
    try {
      let savedProperties: Record<string, unknown> | null = null
      await withDocumentSocket(
        cell.$ref,
        (document, socket) => {
          const update = document.setProperty(
            cell.path,
            JSON.stringify(next),
          )
          if (update.length > 0) socket.sendUpdate(update)
          try {
            const section = JSON.parse(document.getSection('properties'))
            if (
              section &&
              typeof section === 'object' &&
              !Array.isArray(section)
            ) {
              savedProperties = section as Record<string, unknown>
            }
          } catch {
            savedProperties = null
          }
        },
        'properties',
      )
      // The section event for this write can arrive with a stale projection.
      // Keep the full properties map from the document we just edited so other
      // cells in the same row never disappear.
      tableDocValues = {
        ...tableDocValues,
        [cell.$ref]: tableDocValuesAfterSave(
          tableDocValues[cell.$ref],
          savedProperties,
          cell.path,
          next,
        ),
      }
      if (cell.path === 'title') {
        const title = typeof next === 'string' ? next : ''
        pageTitles = {
          ...pageTitles,
          [cell.$ref]: title.trim() === '' ? '📄 Untitled' : title,
        }
        documents = documents.map((document) =>
          document.id === cell.$ref
            ? {
                ...document,
                properties: { ...document.properties, title: next },
              }
            : document,
        )
      }
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function stopTableSubscriptions(): void {
    if (
      tableDocSockets.size === 0 &&
      Object.keys(tableDocValues).length === 0 &&
      Object.keys(tableDocRedacted).length === 0
    ) {
      return
    }
    for (const socket of tableDocSockets.values()) socket.close()
    tableDocSockets.clear()
    tableDocValues = {}
    tableDocRedacted = {}
  }

  function syncTableSubscriptions(
    ...configs: TableSectionConfig[]
  ): void {
    const required = new Set<DocumentId>()
    for (const config of configs) {
      for (const row of config.rows) {
        if (!isLocalTableRow(row.$ref)) required.add(row.$ref)
      }
      for (const cell of Object.values(config.cells)) {
        required.add(cell.$ref)
      }
    }
    for (const [id, socket] of [...tableDocSockets]) {
      if (required.has(id)) continue
      socket.close()
      tableDocSockets.delete(id)
      const values = { ...tableDocValues }
      delete values[id]
      tableDocValues = values
      const redacted = { ...tableDocRedacted }
      delete redacted[id]
      tableDocRedacted = redacted
    }
    for (const id of required) {
      // Resolve against the real metadata, not the current page as a synthetic
      // parent: until the server confirms the page, the cell must stay hidden
      // instead of opening a subscription the local snapshot cannot vouch for.
      const access = referenceAccess(id)
      const { visible, request } = referenceVisible(id, access)
      // The local snapshot may not know the page yet; resolve its metadata
      // before subscribing. The cell stays redacted until the server confirms
      // the page, so an unknown id never renders cached content.
      if (request) ensureReferenceMetadata(id)
      if (!visible) {
        const existing = tableDocSockets.get(id)
        if (existing) {
          existing.close()
          tableDocSockets.delete(id)
          const values = { ...tableDocValues }
          delete values[id]
          tableDocValues = values
        }
        if (!tableDocRedacted[id]) {
          tableDocRedacted = { ...tableDocRedacted, [id]: true }
        }
        continue
      }
      if (tableDocRedacted[id]) {
        const redacted = { ...tableDocRedacted }
        delete redacted[id]
        tableDocRedacted = redacted
      }
      if (tableDocSockets.has(id)) continue
      const socket = new DocumentSocket(
        id,
        { kind: 'sections', sections: ['properties'] },
        {
          canWrite: () => false,
          onSectionEvent(event) {
            if (event.section !== 'properties') return
            const properties =
              event.present &&
              event.value &&
              typeof event.value === 'object' &&
              !Array.isArray(event.value)
                ? (event.value as Record<string, unknown>)
                : {}
            tableDocValues = { ...tableDocValues, [id]: properties }
            if (tableDocRedacted[id]) {
              const redacted = { ...tableDocRedacted }
              delete redacted[id]
              tableDocRedacted = redacted
            }
          },
          onError(message) {
            // The local snapshot could resolve the cell but the server denied
            // it (or the page is gone): hide the values and redact the cell.
            if (!/forbidden|not found/i.test(message)) return
            const active = tableDocSockets.get(id)
            if (active) {
              active.close()
              tableDocSockets.delete(id)
            }
            const values = { ...tableDocValues }
            delete values[id]
            tableDocValues = values
            tableDocRedacted = { ...tableDocRedacted, [id]: true }
            // Remember the denial so the next sync does not reconnect to the
            // same forbidden document.
            deniedReferenceIds = { ...deniedReferenceIds, [id]: true }
          },
          onStatus(status) {
            // A fatal hub close drops the subscription without an error text.
            // Hide the values, remember the denial, and let the next sync skip
            // this target instead of reconnecting to a dead document.
            if (status !== 'closed') return
            const active = tableDocSockets.get(id)
            if (active) {
              tableDocSockets.delete(id)
              active.close()
            }
            const values = { ...tableDocValues }
            delete values[id]
            tableDocValues = values
            tableDocRedacted = { ...tableDocRedacted, [id]: true }
            deniedReferenceIds = { ...deniedReferenceIds, [id]: true }
          },
        },
      )
      tableDocSockets.set(id, socket)
      socket.connect()
    }
  }

  $effect(() => {
    const page = selectedId
    const tables = tableConfigs
    const views = Object.values(viewTableConfigs)
    accessRelations
    accessControl
    tableDocValues
    void documents
    void hydratedDocuments
    if (!page || (tables.length === 0 && views.length === 0)) {
      stopTableSubscriptions()
      return
    }
    syncTableSubscriptions(...tables, ...views)
  })

  $effect(() => {
    selectedId
    return () => stopTableSubscriptions()
  })

  function setViewTableStatus(
    id: DocumentId,
    status: 'idle' | 'loading' | 'ready' | 'error',
    error = '',
  ): void {
    viewTableStatuses = { ...viewTableStatuses, [id]: status }
    viewTableErrors = { ...viewTableErrors, [id]: error }
  }

  function stopViewTable(id: DocumentId): void {
    viewTableSockets.get(id)?.close()
    viewTableSockets.delete(id)
    viewTableDocuments.delete(id)
    if (id in viewTableConfigs) {
      const configs = { ...viewTableConfigs }
      delete configs[id]
      viewTableConfigs = configs
    }
    setViewTableStatus(id, 'idle')
  }

  function refreshViewTable(id: DocumentId): void {
    const document = viewTableDocuments.get(id)
    if (!document) return
    try {
      const snapshot = parseSnapshot(document)
      const sections = snapshot.blocks ?? []
      const table = sections.find(
        (section) => section.type === 'table' && section.table,
      )
      if (!table?.table) {
        const configs = { ...viewTableConfigs }
        delete configs[id]
        viewTableConfigs = configs
        setViewTableStatus(id, 'error', 'The linked page has no table section.')
        return
      }
      viewTableConfigs = { ...viewTableConfigs, [id]: table.table }
      setViewTableStatus(id, 'ready')
    } catch (error) {
      setViewTableStatus(id, 'error', errorText(error))
    }
  }

  function startViewTable(id: DocumentId): void {
    if (viewTableSockets.has(id)) return
    setViewTableStatus(id, 'loading')
    const socket = new DocumentSocket(
      id,
      { kind: 'stream' },
      {
        canWrite: () => false,
        onInitial(state) {
          if (viewTableSockets.get(id) !== socket) return
          try {
            const document = new WasmCrdtDocument()
            document.loadSnapshot(state)
            viewTableDocuments.set(id, document)
            refreshViewTable(id)
          } catch (error) {
            setViewTableStatus(id, 'error', errorText(error))
          }
        },
        onUpdate(update) {
          if (viewTableSockets.get(id) !== socket) return
          const document = viewTableDocuments.get(id)
          if (!document) return
          try {
            document.applyUpdate(update)
            refreshViewTable(id)
          } catch (error) {
            setViewTableStatus(id, 'error', errorText(error))
          }
        },
        onError(message) {
          if (viewTableSockets.get(id) !== socket) return
          setViewTableStatus(id, 'error', message)
        },
      },
    )
    viewTableSockets.set(id, socket)
    socket.connect()
  }

  let viewTableSourceKey = $derived.by(() => {
    const sources = new Set<string>()
    for (const section of pageSections) {
      if (section.type === 'view' && section.view?.section === 'table') {
        sources.add(section.view.$ref)
      }
    }
    return [...sources].sort().join(',')
  })

  $effect(() => {
    const page = selectedId
    const key = viewTableSourceKey
    void page
    void key
    untrack(() => {
      const sources = new Set(
        (key === '' ? [] : key.split(',')) as DocumentId[],
      )
      for (const id of [...viewTableSockets.keys()]) {
        if (!sources.has(id)) stopViewTable(id)
      }
      for (const id of sources) startViewTable(id)
    })
    return () =>
      untrack(() => {
        for (const id of [...viewTableSockets.keys()]) stopViewTable(id)
      })
  })

  async function fetchPageSections(id: DocumentId): Promise<PageSectionEntry[]> {
    if (!canReadReference(id)) {
      throw new Error('You do not have access to that page.')
    }
    const socket = new DocumentSocket(id, { kind: 'stream' }, {
      canWrite: () => false,
    })
    socket.connect()
    try {
      const initial = await socket.waitForInitial(15_000)
      const document = new WasmCrdtDocument()
      document.loadSnapshot(initial)
      return parseSnapshot(document).blocks ?? []
    } finally {
      socket.close()
    }
  }

  async function saveTableConfig(
    config: TableSectionConfig,
  ): Promise<boolean> {
    const section = tableSection
    if (!section) return false
    return savePageSection({ id: section.id, type: 'table', table: config })
  }

  async function createTableRowDocument(
    parentId?: DocumentId,
    columns: TableColumnConfig[] = tableConfig.columns,
  ): Promise<{ id: DocumentId; properties: Record<string, unknown> }> {
    const document = await workspace.createDocument({
      content_type: PAGE_CONTENT_TYPE,
      ...(parentId ? { parent: parentId } : {}),
    })
    const binding = tableRowBinding(document.id, columns)
    const properties: Record<string, unknown> = {
      title: '',
      table_created: true,
      ...binding.properties,
    }
    await withDocumentSocket(
      document.id,
      (tableDocument, tableSocket) => {
        for (const [path, value] of Object.entries(properties)) {
          const update = tableDocument.setProperty(path, JSON.stringify(value))
          if (update.length > 0) tableSocket.sendUpdate(update)
        }
      },
      'properties',
    )
    ownedTablePages.add(document.id)
    documents = [
      {
        ...document,
        properties: {
          ...document.properties,
          ...properties,
        },
      },
      ...documents.filter((entry) => entry.id !== document.id),
    ]
    pageTitles = { ...pageTitles, [document.id]: '' }
    return { id: document.id, properties }
  }

  async function materializeTableRow(
    rowRef: LocalRowId,
  ): Promise<DocumentId | null> {
    if (!requirePageWrite()) return null
    try {
      const { id, properties } = await createTableRowDocument(
        selectedId ?? undefined,
        tableConfig.columns,
      )
      const binding = tableRowBinding(id, tableConfig.columns)
      const prefix = `${rowRef}|`
      const cells: TableSectionConfig['cells'] = {}
      for (const [key, cell] of Object.entries(tableConfig.cells)) {
        cells[
          key.startsWith(prefix) ? `${id}${key.slice(prefix.length)}` : key
        ] = cell
      }
      for (const [key, cell] of Object.entries(binding.cells)) {
        if (!(key in cells)) cells[key] = cell
      }
      const rows = tableConfig.rows.map((row) =>
        row.$ref === rowRef ? { $ref: id } : row,
      )
      const saved = await saveTableConfig({ ...tableConfig, rows, cells })
      if (!saved) return null
      tableDocValues = {
        ...tableDocValues,
        [id]: { ...properties, ...(tableDocValues[id] ?? {}) },
      }
      if (tableCellSetup?.rowRef === rowRef) {
        tableCellSetup.rowRef = id
        tableCellSetup.docId = id
        tableCellSetup.anchor = `[data-table-cell="${CSS.escape(
          tableCellKey(id, tableCellSetup.columnId),
        )}"]`
      }
      return id
    } catch (error) {
      showError(errorText(error))
      return null
    }
  }

  async function createTableRowPage(): Promise<void> {
    const setup = tableCellSetup
    if (!setup || !isLocalTableRow(setup.rowRef)) return
    setup.error = ''
    const id = await materializeTableRow(setup.rowRef)
    if (!id) {
      if (tableCellSetup === setup) setup.error = 'Could not create the page.'
      return
    }
    if (tableCellSetup !== setup) return
    await loadTableCellFields(id)
  }

  function isTableRowDraftEmpty(rowRef: TableRowKey): boolean {
    if (!isLocalTableRow(rowRef)) return false
    const prefix = `${rowRef}|`
    return !Object.keys(tableConfig.cells).some((key) =>
      key.startsWith(prefix),
    )
  }

  async function addTableRowAndFocus(
    column: TableColumnConfig,
  ): Promise<void> {
    if (!requirePageWrite()) return
    if (!tableSection) return
    const rowRef = newLocalRowId()
    const saved = await saveTableConfig({
      ...tableConfig,
      rows: [...tableConfig.rows, { $ref: rowRef }],
    })
    if (!saved) return
    await tick()
    focusTableCell(rowRef, column.id, tableSection?.id)
  }

  /** The "Add row" control: continue in the trailing blank row, or add one. */
  function addTableRow(sectionId: string): void {
    if (!requirePageWrite()) return
    activateTableSection(sectionId)
    const column = tableConfig.columns[0]
    if (!column) return
    const last = tableConfig.rows[tableConfig.rows.length - 1]
    if (last && isTableRowDraftEmpty(last.$ref)) {
      focusTableCell(last.$ref, column.id, sectionId)
      return
    }
    void addTableRowAndFocus(column)
  }

  function tableCellSelector(rowRef: TableRowKey, columnId: ColumnId): string {
    return `[data-table-cell="${CSS.escape(tableCellKey(rowRef, columnId))}"]`
  }

  /**
   * Put focus back on the control that asked for a reorder or a column save.
   * The browser drops focus when the focused element is moved or replaced, so
   * without this the next key press would go to the page instead.
   */
  async function refocusInTable(
    sectionId: string | undefined,
    selector: string,
  ): Promise<void> {
    await tick()
    document
      .querySelector<HTMLElement>(
        sectionId
          ? `[data-page-section="${CSS.escape(sectionId)}"] ${selector}`
          : selector,
      )
      ?.focus()
  }

  function moveViewTableCellFocus(
    config: TableSectionConfig,
    rowRef: TableRowKey,
    column: TableColumnConfig,
    direction: TableCellDirection,
    cell: HTMLElement,
  ): void {
    const sectionId = cell.closest<HTMLElement>('[data-page-section]')?.dataset
      .pageSection
    const next = adjacentTableCell(config, rowRef, column.id, direction)
    if (next) {
      focusTableCell(next.rowRef, next.columnId, sectionId)
      return
    }
    if (!sectionId) return
    if (direction === 'up') focusAdjacentPageSection(sectionId, -1)
    else if (direction === 'down') focusAdjacentPageSection(sectionId, 1)
  }

  async function removeTableRow(row: TableRowConfig): Promise<void> {
    if (!requirePageWrite()) return
    const cells = Object.fromEntries(
      Object.entries(tableConfig.cells).filter(
        ([key]) => !key.startsWith(`${row.$ref}|`),
      ),
    )
    const remaining = tableConfig.rows.filter(
      (entry) => entry.$ref !== row.$ref,
    )
    // Keep one blank draft so an emptied table can still be continued with
    // the arrow-key row flow.
    const rows = remaining.length > 0 ? remaining : [{ $ref: newLocalRowId() }]
    await saveTableConfig({
      ...tableConfig,
      rows,
      cells,
    })
    if (tableCellEdit?.rowRef === row.$ref) tableCellEdit = null
    if (tableCellSetup?.rowRef === row.$ref) tableCellSetup = null
    const properties = isDocumentId(row.$ref)
      ? (tableDocValues[row.$ref] ?? {})
      : {}
    const ownsPage =
      isDocumentId(row.$ref) &&
      (ownedTablePages.has(row.$ref) || properties.table_created === true)
    if (!ownsPage) return
    try {
      if (!isDocumentId(row.$ref)) return
      await workspace.deleteDocument(row.$ref)
      ownedTablePages.delete(row.$ref)
      documents = documents.filter((document) => document.id !== row.$ref)
      const titles = { ...pageTitles }
      delete titles[row.$ref]
      pageTitles = titles
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        editorError = errorText(error)
      }
    }
  }

  function openNewTableColumn(
    insertIndex: number | null = null,
    anchor = '[data-table-add-column]',
  ): void {
    if (!requirePageWrite()) return
    if (
      tableColumnEditor?.mode === 'new' &&
      tableColumnEditor.insertIndex === insertIndex &&
      tableColumnEditor.anchor === anchor
    ) {
      closeTableColumnEditor()
      return
    }
    tableColumnEditor = {
      mode: 'new',
      columnId: null,
      anchor,
      name: '',
      type: 'string',
      insertIndex,
      error: '',
    }
  }

  function openEditTableColumn(column: TableColumnConfig): void {
    if (!pageCanWrite) return
    if (tableColumnEditor?.columnId === column.id) {
      closeTableColumnEditor()
      return
    }
    tableColumnEditor = {
      mode: 'edit',
      columnId: column.id,
      anchor: `[data-table-column="${CSS.escape(column.id)}"]`,
      name: column.name,
      type: tableColumnType(column.type),
      insertIndex: null,
      error: '',
    }
  }

  function closeTableColumnEditor(): void {
    tableColumnEditor = null
  }

  function tableColumnHeaderSelector(columnId: ColumnId): string {
    return `[data-table-column="${CSS.escape(columnId)}"]`
  }

  /**
   * Open the menu of a column header, or close it when it is already open.
   * `enter` moves focus to the first action, as a keyboard open does.
   */
  function toggleTableColumnMenu(
    header: HTMLElement,
    columnId: ColumnId,
    enter: boolean,
  ): void {
    if (!pageCanWrite) return
    if (tableColumnMenu?.columnId === columnId) {
      // Focus is inside the menu that is going away.
      closeTableColumnMenu(true)
      return
    }
    if (tableColumnEditor) closeTableColumnEditor()
    const cell = header.closest('th')
    tableColumnMenu = {
      columnId,
      anchor: tableColumnHeaderSelector(columnId),
      enter,
      hasWidth: cell !== null && cell.style.width !== '',
      anyWidth: header.closest('table')?.classList.contains('fixed-columns') === true,
    }
  }

  // A menu whose column is gone, or whose page can no longer be written, has
  // nothing left to act on.
  $effect(() => {
    const menu = tableColumnMenu
    if (!menu) return
    if (
      !pageCanWrite ||
      !tableConfig.columns.some((column) => column.id === menu.columnId)
    ) {
      tableColumnMenu = null
    }
  })

  /**
   * Close the column dialog from inside it (Cancel or Escape) and hand focus
   * back to the control it was opened from. A dialog that closed because
   * focus already went elsewhere leaves focus there.
   */
  function dismissTableColumnEditor(): void {
    const editor = tableColumnEditor
    const inside =
      document.activeElement?.closest('.table-column-editor') != null
    closeTableColumnEditor()
    if (!editor || !inside) return
    const anchor = editor.anchor
    // Once the dialog is gone: moving focus while it is still there would
    // run its own focus handling against state that was just cleared.
    void tick().then(() => {
      document.querySelector<HTMLElement>(anchor)?.focus()
    })
  }

  function closeTableColumnMenu(restoreFocus: boolean): void {
    const menu = tableColumnMenu
    tableColumnMenu = null
    if (restoreFocus && menu) {
      document.querySelector<HTMLElement>(menu.anchor)?.focus()
    }
  }

  /**
   * Perform an action chosen from the column menu (FR-TABLE-051). The menu
   * closes first and hands focus back to the header, so a dialog the action
   * opens, or the focus it moves, comes last.
   */
  function runTableColumnMenuAction(action: ColumnMenuAction): void {
    const menu = tableColumnMenu
    if (!menu) return
    const index = tableConfig.columns.findIndex(
      (entry) => entry.id === menu.columnId,
    )
    const column = tableConfig.columns[index]
    closeTableColumnMenu(true)
    if (!column) return
    const header = document.querySelector(menu.anchor)
    switch (action) {
      case 'edit':
        openEditTableColumn(column)
        break
      case 'insert-left':
        openNewTableColumn(index, menu.anchor)
        break
      case 'insert-right':
        openNewTableColumn(index + 1, menu.anchor)
        break
      case 'move-left':
        void moveTableColumn(column.id, -1, menu.anchor)
        break
      case 'move-right':
        void moveTableColumn(column.id, 1, menu.anchor)
        break
      case 'reset-width':
        if (header) requestColumnWidthReset(header, column.id)
        break
      case 'reset-all-widths':
        if (header) requestColumnWidthReset(header, null)
        break
      case 'delete':
        removeTableColumn(column.id)
        break
    }
  }

  function handleTableColumnHeaderKeydown(
    event: KeyboardEvent,
    columnId: ColumnId,
  ): void {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.altKey) {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      tableColumnMenu = null
      void moveTableColumn(
        columnId,
        event.key === 'ArrowLeft' ? -1 : 1,
        tableColumnHeaderSelector(columnId),
      )
      return
    }
    // Down opens the menu on its first action, as Enter and Space do.
    if (event.key !== 'ArrowDown') return
    event.preventDefault()
    if (tableColumnMenu?.columnId === columnId) return
    toggleTableColumnMenu(event.currentTarget as HTMLElement, columnId, true)
  }

  function tableColumnEditorUnpublished(
    editor: NonNullable<typeof tableColumnEditor>,
  ): boolean {
    if (editor.mode === 'new') {
      return editor.name !== '' || editor.type !== 'string'
    }
    const column = tableConfig.columns.find(
      (entry) => entry.id === editor.columnId,
    )
    return (
      !column ||
      column.name !== editor.name.trim() ||
      tableColumnType(column.type) !== editor.type
    )
  }

  async function saveTableColumn(): Promise<void> {
    const editor = tableColumnEditor
    if (!editor) return
    const sectionId = tableSection?.id
    const name = editor.name.trim()
    if (name === '') {
      editor.error = 'Give the column a name.'
      return
    }
    const existing = tableConfig.columns.find(
      (current) => current.id === editor.columnId,
    )
    // A column keeps a name it already has, so a table saved before this
    // check can still have its other settings edited.
    const conflict =
      existing?.name === name
        ? null
        : tableColumnNameConflict(tableConfig.columns, name, editor.columnId)
    // A renamed column keeps reading the property it was created with, so a
    // new column must not claim that property either.
    const holder =
      conflict || existing?.name === name
        ? null
        : tableColumnPathHolder(tableConfig, name, editor.columnId)
    if (holder) {
      editor.error = `"${name}" would show the same value as the "${holder.name}" column. Choose another name.`
      return
    }
    if (conflict) {
      editor.error =
        conflict.name.toLowerCase() === name.toLowerCase()
          ? `This table already has a column named "${conflict.name}".`
          : `"${name}" would show the same value as the "${conflict.name}" column. Choose another name.`
      return
    }
    const column: TableColumnConfig = {
      id: editor.columnId ?? newColumnId(),
      name,
      type: editor.type,
    }
    let columns: TableColumnConfig[]
    let cells = tableConfig.cells
    if (editor.mode === 'edit' && editor.columnId) {
      columns = tableConfig.columns.map((current) =>
        current.id === editor.columnId ? column : current,
      )
    } else {
      columns = [...tableConfig.columns]
      const index = Math.max(
        0,
        Math.min(editor.insertIndex ?? columns.length, columns.length),
      )
      columns.splice(index, 0, column)
      // Rows that already have a page get the new column linked to it, the
      // way a new row is linked to every column, so the cell can be typed
      // into right away.
      cells = { ...cells }
      for (const row of tableConfig.rows) {
        if (!isDocumentId(row.$ref)) continue
        Object.assign(cells, tableRowBinding(row.$ref, [column]).cells)
      }
    }
    const saved = await saveTableConfig({ ...tableConfig, columns, cells })
    if (!saved) {
      editor.error = 'Could not save the column.'
      return
    }
    closeTableColumnEditor()
    void refocusInTable(
      sectionId,
      `[data-table-column="${CSS.escape(column.id)}"]`,
    )
  }

  function removeTableColumn(
    columnId: ColumnId | null = tableColumnEditor?.columnId ?? null,
  ): void {
    if (!requirePageWrite()) return
    const section = tableSection
    if (!columnId || !section) return
    if (tableConfig.columns.length <= 1) {
      requestConfirm({
        title: 'Remove table?',
        message:
          'A table needs at least one column. Removing the last column removes the table from the page.',
        confirmLabel: 'Remove table',
        action: () => removeSection(section),
      })
      return
    }
    const position = tableConfig.columns.findIndex(
      (column) => column.id === columnId,
    )
    const neighbor =
      tableConfig.columns[position + 1]?.id ??
      tableConfig.columns[position - 1]?.id ??
      null
    requestConfirm({
      title: 'Remove column?',
      message:
        'The column is removed from the table. Property values on the row documents are kept.',
      confirmLabel: 'Remove column',
      action: async () => {
        const cells = Object.fromEntries(
          Object.entries(tableConfig.cells).filter(
            ([key]) => !key.endsWith(`|${columnId}`),
          ),
        )
        await saveTableConfig({
          ...tableConfig,
          columns: tableConfig.columns.filter(
            (column) => column.id !== columnId,
          ),
          cells,
        })
        if (tableColumnEditor?.columnId === columnId) {
          closeTableColumnEditor()
        }
        if (tableCellSetup?.columnId === columnId) tableCellSetup = null
        if (tableCellEdit?.columnId === columnId) tableCellEdit = null
        // The header the confirmation would return focus to is gone with its
        // column; the column that took its place gets it instead.
        if (neighbor) {
          setTimeout(() => {
            void refocusInTable(section.id, tableColumnHeaderSelector(neighbor))
          }, 0)
        }
      },
    })
  }

  async function moveTableColumn(
    columnId: ColumnId,
    offset: number,
    refocus?: string,
  ): Promise<void> {
    if (!requirePageWrite()) return
    const sectionId = tableSection?.id
    const columns = moveItemByOffset(
      tableConfig.columns,
      tableConfig.columns.findIndex((column) => column.id === columnId),
      offset,
    )
    if (!columns) return
    const saved = await saveTableConfig({ ...tableConfig, columns })
    if (saved && refocus) await refocusInTable(sectionId, refocus)
  }

  function beginTableColumnDrag(
    event: DragEvent,
    columnId: ColumnId,
  ): void {
    if (!requirePageWrite()) return
    if (!tableConfig.columns.some((column) => column.id === columnId)) return
    // A menu left open would stay where its header was.
    tableColumnMenu = null
    tableColumnDrag = columnId
    tableColumnDrop = null
    beginInternalDrag(event.dataTransfer)
  }

  function endTableColumnDrag(): void {
    tableColumnDrag = null
    tableColumnDrop = null
    endInternalDrag()
  }

  function dragOverTableColumn(event: DragEvent, columnId: string): void {
    if (!pageCanWrite || !tableColumnDrag) return
    const column = tableConfig.columns.find((entry) => entry.id === columnId)
    if (!column || column.id === tableColumnDrag) return
    event.preventDefault()
    event.stopPropagation()
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    tableColumnDrop = {
      columnId: column.id,
      after: event.clientX > rect.left + rect.width / 2,
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropTableColumn(event: DragEvent, columnId: string): void {
    if (!pageCanWrite || !tableColumnDrag) return
    const column = tableConfig.columns.find((entry) => entry.id === columnId)
    if (!column) return
    event.preventDefault()
    event.stopPropagation()
    const sourceId = tableColumnDrag
    const drop = tableColumnDrop
    endTableColumnDrag()
    reorderTableColumn(
      sourceId,
      column.id,
      drop?.columnId === column.id ? drop.after : false,
    )
  }

  function reorderTableColumn(
    sourceId: ColumnId,
    targetId: ColumnId,
    after: boolean,
  ): void {
    if (!requirePageWrite()) return
    const columns = reorderItems(
      tableConfig.columns,
      tableConfig.columns.findIndex((column) => column.id === sourceId),
      tableConfig.columns.findIndex((column) => column.id === targetId),
      after,
    )
    if (!columns) return
    void saveTableConfig({ ...tableConfig, columns })
  }

  async function moveTableRow(
    rowRef: TableRowKey,
    offset: number,
    refocus?: string,
  ): Promise<void> {
    if (!requirePageWrite()) return
    const sectionId = tableSection?.id
    const rows = moveItemByOffset(
      tableConfig.rows,
      tableConfig.rows.findIndex((row) => row.$ref === rowRef),
      offset,
    )
    if (!rows) return
    const saved = await saveTableConfig({ ...tableConfig, rows })
    if (saved && refocus) await refocusInTable(sectionId, refocus)
  }

  function handleTableRowReorderKeydown(
    event: KeyboardEvent,
    rowRef: TableRowKey,
  ): void {
    if (!event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    void moveTableRow(
      rowRef,
      event.key === 'ArrowUp' ? -1 : 1,
      `[data-table-row-drag="${CSS.escape(rowRef)}"]`,
    )
  }

  function beginTableRowDrag(event: DragEvent, rowRef: TableRowKey): void {
    if (!requirePageWrite()) return
    if (!tableConfig.rows.some((row) => row.$ref === rowRef)) return
    const row =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget
        : null
    if (row) setDragPreview(event, row)
    tableRowDrag = rowRef
    tableRowDragSection =
      row
        ?.closest<HTMLElement>('[data-page-section]')
        ?.getAttribute('data-page-section') ??
      tableSection?.id ??
      null
    tableRowDrop = null
    beginInternalDrag(event.dataTransfer)
  }

  function endTableRowDrag(): void {
    tableRowDrag = null
    tableRowDragSection = null
    tableRowDrop = null
    endInternalDrag()
  }

  function dragOverTableRow(
    event: DragEvent,
    _rowRef: TableRowKey,
  ): void {
    if (!pageCanWrite || !tableRowDrag) return
    event.preventDefault()
    event.stopPropagation()
    tableRowDrop = tableRowDropAtY(event.clientY)
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  /**
   * The row under the pointer is decided by the pointer's height alone, so a
   * drop works over any column or the row gutter. A row drag only targets the
   * table it started from: once the pointer leaves that table vertically, the
   * placeholder disappears instead of following the pointer over other blocks.
   */
  function tableRowDropAtY(clientY: number): {
    rowRef: TableRowKey
    after: boolean
  } | null {
    if (!tableRowDrag) return null
    const source = tableRowDragSection
      ? document.querySelector<HTMLElement>(
          `section[data-page-section="${CSS.escape(tableRowDragSection)}"] tr[data-table-row-ref="${CSS.escape(tableRowDrag)}"]`,
        )
      : document.querySelector<HTMLElement>(
          `tr[data-table-row-ref="${CSS.escape(tableRowDrag)}"]`,
        )
    const table = source?.closest('table')
    if (!table) return null
    const bounds = table.getBoundingClientRect()
    if (clientY < bounds.top || clientY > bounds.bottom) return null
    const rows = Array.from(
      table.querySelectorAll<HTMLElement>('tbody tr[data-table-row-ref]'),
    ).flatMap((row) => {
      const rowRef = tryTableRowKey(row.dataset.tableRowRef)
      if (!rowRef) return []
      const rect = row.getBoundingClientRect()
      return [{ value: rowRef, top: rect.top, height: rect.height }]
    })
    const target = rowDropTargetAtY(rows, clientY)
    return target
      ? { rowRef: target.value, after: target.after }
      : null
  }

  function dropTableRow(event: DragEvent, _rowRef: TableRowKey): void {
    if (!pageCanWrite || !tableRowDrag) return
    event.preventDefault()
    event.stopPropagation()
    dropTableRowAtY(event.clientY)
  }

  function dropTableRowAtY(clientY: number): void {
    if (!pageCanWrite || !tableRowDrag) return
    const sourceRef = tableRowDrag
    const drop = tableRowDropAtY(clientY)
    endTableRowDrag()
    if (!drop) return
    reorderTableRow(sourceRef, drop.rowRef, drop.after)
  }

  function reorderTableRow(
    sourceRef: TableRowKey,
    targetRef: TableRowKey,
    after: boolean,
  ): void {
    if (!requirePageWrite()) return
    const rows = reorderItems(
      tableConfig.rows,
      tableConfig.rows.findIndex((row) => row.$ref === sourceRef),
      tableConfig.rows.findIndex((row) => row.$ref === targetRef),
      after,
    )
    if (!rows) return
    void saveTableConfig({ ...tableConfig, rows })
  }

  function openTableCellSetup(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): void {
    if (!requirePageWrite()) return
    if (!tableSection) return
    if (
      tableCellSetup?.rowRef === rowRef &&
      tableCellSetup.columnId === column.id
    ) {
      closeTableCellSetup()
      return
    }
    const existing = tableCellConfig(rowRef, column)
    tableCellEdit = null
    tableCellSetup = {
      rowRef,
      columnId: column.id,
      anchor: `[data-table-cell="${CSS.escape(
        tableCellKey(rowRef, column.id),
      )}"]`,
      docId: existing?.$ref ?? (isLocalTableRow(rowRef) ? null : rowRef),
      loading: true,
      fields: [],
      path: existing?.path ?? '',
      newPropertyOpen: false,
      newPropertyName: '',
      newPropertyType: 'string',
      error: '',
    }
    void loadTableCellFields(tableCellSetup.docId)
  }

  function closeTableCellSetup(): void {
    tableCellSetup = null
  }

  function tableCellSetupUnpublished(
    setup: NonNullable<typeof tableCellSetup>,
  ): boolean {
    const column = tableConfig.columns.find(
      (entry) => entry.id === setup.columnId,
    )
    if (!column) return false
    const existing = tableCellConfig(setup.rowRef, column)
    const initialDocId =
      existing?.$ref ?? (isLocalTableRow(setup.rowRef) ? null : setup.rowRef)
    return (
      (setup.docId ?? '') !== (initialDocId ?? '') ||
      setup.path !== (existing?.path ?? '')
    )
  }

  async function loadTableCellFields(docId: DocumentId | null): Promise<void> {
    const setup = tableCellSetup
    if (!setup) return
    if (!docId) {
      setup.fields = []
      setup.loading = false
      return
    }
    if (!canReadReference(docId)) {
      setup.fields = []
      setup.loading = false
      setup.error = 'You do not have access to that page.'
      return
    }
    setup.loading = true
    setup.error = ''
    try {
      const details = await loadReferenceTarget(docId)
      if (tableCellSetup !== setup) return
      setup.fields = details.properties
        .filter((field) => !field.path.includes('.'))
        .map((field) => ({
          path: field.path,
          label: field.label,
          type: field.type,
        }))
      if (
        setup.path !== '' &&
        !setup.fields.some((field) => field.path === setup.path)
      ) {
        setup.fields.push({
          path: setup.path,
          label: propertyLabel(setup.path),
          type: 'field',
        })
      }
    } catch (error) {
      if (tableCellSetup === setup) setup.error = errorText(error)
    } finally {
      if (tableCellSetup === setup) setup.loading = false
    }
  }

  function chooseTableCellDoc(id: DocumentId): void {
    const setup = tableCellSetup
    if (!setup) return
    setup.docId = id
    setup.path = ''
    setup.error = ''
    void loadTableCellFields(id)
  }

  function chooseTableCellProperty(path: string): void {
    const setup = tableCellSetup
    if (!setup) return
    setup.path = path
    setup.error = ''
  }

  function openTableCellNewProperty(): void {
    const setup = tableCellSetup
    if (!setup) return
    if (setup.docId === '') {
      setup.error = 'Choose a page.'
      return
    }
    const existing = new Set(setup.fields.map((field) => field.path))
    let name = 'property'
    let index = 2
    while (existing.has(name)) {
      name = `property-${index}`
      index += 1
    }
    setup.newPropertyName = name
    setup.newPropertyType = 'string'
    setup.newPropertyOpen = true
    setup.error = ''
  }

  function closeTableCellNewProperty(): void {
    if (!tableCellSetup) return
    tableCellSetup.newPropertyOpen = false
    tableCellSetup.error = ''
  }

  async function createTableCellProperty(): Promise<void> {
    const setup = tableCellSetup
    if (!setup) return
    const name = setup.newPropertyName.trim()
    if (name === '') return
    if (INTERNAL_PROPERTY_KEYS.has(name)) {
      setup.error = 'That property name is reserved.'
      return
    }
    if (setup.fields.some((field) => field.path === name)) {
      setup.error = 'That property already exists.'
      return
    }
    if (!canWriteReference(setup.docId)) {
      setup.error = 'You do not have write access to that page.'
      return
    }
    const type = setup.newPropertyType
    setup.error = ''
    try {
      if (!setup.docId) return
      await withDocumentSocket(
        setup.docId,
        (document, socket) => {
          const update = document.setProperty(
            name,
            JSON.stringify(defaultTablePropertyValue(type)),
          )
          if (update.length > 0) socket.sendUpdate(update)
        },
        'properties',
      )
      if (tableCellSetup !== setup) return
      setup.newPropertyOpen = false
      await loadTableCellFields(setup.docId)
      if (tableCellSetup !== setup) return
      setup.path = name
    } catch (error) {
      if (tableCellSetup === setup) setup.error = errorText(error)
    }
  }

  async function linkTableCellProperty(): Promise<void> {
    const setup = tableCellSetup
    if (!setup) return
    const documentOnly = setup.path === ''
    const referenceLink = documentOnly || setup.path === 'title'
    if (setup.docId === '') {
      setup.error = 'Choose a page.'
      return
    }
    const field = documentOnly
      ? undefined
      : setup.fields.find((entry) => entry.path === setup.path)
    if (!setup.docId) {
      setup.error = 'Choose a page first.'
      return
    }
    const key = tableCellKey(setup.rowRef, setup.columnId)
    const cells: Record<string, TableCellConfig> = {
      ...tableConfig.cells,
      [key]: {
        $ref: setup.docId,
        path: documentOnly ? '' : setup.path,
      },
    }
    const columns = tableConfig.columns.map((column) => {
      if (column.id !== setup.columnId) return column
      if (documentOnly) return { ...column, type: 'reference' }
      if (!field) return column
      if (field.path === 'title') return { ...column, type: 'reference' }
      return { ...column, type: tableColumnType(field.type) }
    })
    const saved = await saveTableConfig({
      ...tableConfig,
      cells,
      columns,
    })
    if (!saved) {
      setup.error = 'Could not link the cell.'
      return
    }
    const rowRef = setup.rowRef
    const columnId = setup.columnId
    tableCellSetup = null
    tableCellEdit = referenceLink
      ? null
      : { sectionId: tableSection?.id ?? '', rowRef, columnId }
  }

  async function clearTableCellProperty(): Promise<void> {
    const setup = tableCellSetup
    if (!setup) return
    const key = tableCellKey(setup.rowRef, setup.columnId)
    const cells = { ...tableConfig.cells }
    delete cells[key]
    await saveTableConfig({ ...tableConfig, cells })
    closeTableCellSetup()
    if (
      tableCellEdit?.rowRef === setup.rowRef &&
      tableCellEdit.columnId === setup.columnId
    ) {
      tableCellEdit = null
    }
  }

  async function removeChecklistItem(
    item: ChecklistItemState,
    sectionId?: string,
  ): Promise<void> {
    if (!checklistSourceCanWrite() || !checklistItemCanWrite(item)) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    const current = checklistListFor(sectionId)
    const removedAt = current.findIndex(
      (annotation) => annotation.$ref === item.targetId,
    )
    if (removedAt < 0) return
    const removed = current[removedAt]
    if (!removed) return
    const next = current.filter(
      (annotation) => annotation.$ref !== item.targetId,
    )
    if (!await setChecklistList(sectionId, next)) return
    removeRichTextReferences(`checklist:${item.targetId}`)
    if (!replayingPageHistory) {
      pushPageHistoryBatched({
        undo: async () => {
          const list = checklistListFor(sectionId).filter(
            (annotation) => annotation.$ref !== removed.$ref,
          )
          const at = Math.min(removedAt, list.length)
          const restored = [
            ...list.slice(0, at),
            removed,
            ...list.slice(at),
          ]
          await setChecklistList(sectionId, restored)
        },
        redo: async () => {
          const list = checklistListFor(sectionId)
          await setChecklistList(
            sectionId,
            list.filter((annotation) => annotation.$ref !== removed.$ref),
          )
        },
      })
    }
    if (
      checklistEntryEditor?.mode === 'edit' &&
      checklistEntryEditor.key === item.key
    ) {
      closeChecklistEntryEditor()
    }
    // Keep the item document so undo can restore the reference without
    // recreating its label and checked state.
  }

  // The parts of the cut being handled in the current event.
  let pageCutUndoParts: Array<() => Promise<void> | void> | null = null

  /**
   * Add one part of a cut to the undo that the next Ctrl+Z on the page runs.
   * Every part registered while the same cut event is handled joins one undo.
   */
  function registerPageCutUndo(part: () => Promise<void> | void): void {
    if (!pageCutUndoParts) {
      const parts: Array<() => Promise<void> | void> = []
      pageCutUndoParts = parts
      queueMicrotask(() => {
        if (pageCutUndoParts === parts) pageCutUndoParts = null
      })
      pendingSectionCommandUndo = null
      pendingChecklistPasteUndo = () => {
        pendingChecklistPasteUndo = null
        void (async () => {
          for (const undo of parts) await undo()
        })().catch((error) => {
          editorError = errorText(error)
        })
      }
    }
    pageCutUndoParts.push(part)
  }

  /**
   * Apply a cut inside a checklist: save the labels it trimmed and remove the
   * entries it wholly covered, as one page history step.
   */
  function cutChecklistSelection(
    removed: ChecklistItemState[],
    trimmed: Array<{ item: ChecklistItemState; html: string }>,
    sectionId?: string,
  ): void {
    const work = (async (): Promise<boolean> => {
      const group: PageHistoryEntry[] = []
      pageHistoryGroup = group
      try {
        // Labels first: removing an entry re-renders the rows after it.
        for (const { item, html } of trimmed) {
          await saveChecklistLabel(item, html, sectionId)
        }
        for (const item of removed) await removeChecklistItem(item, sectionId)
      } finally {
        pageHistoryGroup = null
      }
      if (group.length === 0) return false
      pushPageHistory({
        undo: async () => {
          for (const entry of group.toReversed()) await entry.undo()
        },
        redo: async () => {
          for (const entry of group) await entry.redo()
        },
      })
      return true
    })()
    registerPageCutUndo(async () => {
      if (await work) await stepPageHistory('undo')
    })
  }

  /**
   * Record one row reorder in the page history. Both orders are replayed
   * through the normal checklist write path so a linked source and a local
   * list stay consistent with what the reorder itself wrote.
   */
  function recordChecklistReorder(
    before: ReferenceAnnotation[],
    after: ReferenceAnnotation[],
    moved: ReferenceAnnotation,
    sectionId?: string,
  ): void {
    if (replayingPageHistory) return
    const linked = checklistSourceId !== null
    // The move carries the row's indented descendants with it.
    const movedRefs = new Set<string>([moved.$ref])
    const from = before.findIndex((entry) => entry.$ref === moved.$ref)
    const depth = before[from]?.indent ?? 0
    for (let index = from + 1; index < before.length; index += 1) {
      const entry = before[index]
      if (!entry || (entry.indent ?? 0) <= depth) break
      movedRefs.add(entry.$ref)
    }
    const apply = async (order: ReferenceAnnotation[]): Promise<void> => {
      // FR-SECTION-053: replay only this move on the list as it is now, so
      // entries another writer changed meanwhile are left alone.
      const list = normalizeChecklistIndents(
        replayChecklistMove(checklistListFor(sectionId), order, movedRefs),
      )
      await setChecklistList(sectionId, list)
      if (sectionId) {
        await tick()
        focusChecklistLabelEnd(sectionId, moved.$ref as DocumentId)
        return
      }
      // A row's key includes its index, so the moved row is rendered anew;
      // follow it with focus as the reorder itself does.
      const index = list.findIndex(
        (annotation) => annotation.$ref === moved.$ref,
      )
      if (index < 0) return
      pendingChecklistReorderFocus = {
        targetId: moved.$ref,
        key: linked
          ? `linked:${index}:${moved.$ref}`
          : referenceKey('checklist', index, moved),
      }
    }
    pushPageHistory({
      undo: () => apply(before),
      redo: () => apply(after),
    })
    // Focus returns to the moved row's label, whose editor has its own history.
    pendingChecklistIndentHistory = 'undo'
  }

  /**
   * FR-CHECK-042: reorder a checklist that lives in its own list document (a
   * pasted checklist). Same moves as the page's own list, written to that
   * document.
   */
  async function reorderBlockChecklist(
    sectionId: string,
    sourceKey: string,
    move: (
      list: ReferenceAnnotation[],
      index: number,
    ) => ReferenceAnnotation[] | null,
  ): Promise<void> {
    const block = blockChecklistForSection(sectionId)
    if (!block) return
    if (!canWriteReference(block.sourceId)) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    const item = block.items.find((entry) => entry.key === sourceKey)
    if (!item) return
    const current = block.annotations
    const index =
      current[item.index]?.$ref === item.targetId
        ? item.index
        : current.findIndex((entry) => entry.$ref === item.targetId)
    const moved = current[index]
    const next = moved ? move(current, index) : null
    if (!next || !moved) return
    if (!await setChecklistList(sectionId, next)) return
    recordChecklistReorder(current, next, moved, sectionId)
    await tick()
    focusChecklistLabelEnd(sectionId, item.targetId)
  }

  function reorderChecklist(
    sourceKey: string,
    insertIndex: number,
    sectionId?: string,
  ): void {
    if (sectionId && blockChecklistForSection(sectionId)) {
      void reorderBlockChecklist(sectionId, sourceKey, (list, index) =>
        moveChecklistSubtree(list, index, insertIndex),
      )
      return
    }
    if (!checklistSourceCanWrite()) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    if (checklistSourceId) {
      const sourceIndex = linkedChecklistAnnotations.findIndex(
        (annotation, index) => `linked:${index}:${annotation.$ref}` === sourceKey,
      )
      const moved = linkedChecklistAnnotations[sourceIndex]
      const items = moveChecklistSubtree(
        linkedChecklistAnnotations,
        sourceIndex,
        insertIndex,
      )
      if (!items || moved === undefined) return
      void updateLinkedChecklistArray(items)
      recordChecklistReorder(linkedChecklistAnnotations, items, moved)
      const newIndex = items.findIndex(
        (annotation) => annotation.$ref === moved.$ref,
      )
      if (newIndex >= 0) {
        pendingChecklistReorderFocus = {
          targetId: moved.$ref,
          key: `linked:${newIndex}:${moved.$ref}`,
        }
      }
      return
    }
    const sourceIndex = checklistRefs.findIndex(
      (item) => item.key === sourceKey,
    )
    const moved = checklistRefs[sourceIndex]?.annotation
    const current = checklistRefs.map((item) => item.annotation)
    const items = moveChecklistSubtree(current, sourceIndex, insertIndex)
    if (!items || moved === undefined) return
    applySectionValues([['checklist', items]])
    recordChecklistReorder(current, items, moved)
    const newIndex = items.findIndex(
      (annotation) => annotation.$ref === moved.$ref,
    )
    if (newIndex >= 0) {
      pendingChecklistReorderFocus = {
        targetId: moved.$ref,
        key: referenceKey('checklist', newIndex, moved),
      }
    }
  }

  async function indentChecklistItem(
    item: ChecklistItemState,
    direction: -1 | 1,
    sectionId?: string,
  ): Promise<void> {
    if (!checklistSourceCanWrite() || !checklistItemCanWrite(item)) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    const current = checklistListFor(sectionId)
    const index =
      current[item.index]?.$ref === item.targetId
        ? item.index
        : current.findIndex((annotation) => annotation.$ref === item.targetId)
    const next = indentChecklistEntries(current, index, direction)
    if (!next) return
    if (!await setChecklistList(sectionId, next)) return
    if (!replayingPageHistory) {
      // FR-SECTION-053: replay only the indents this step changed, on the
      // list as it is now, so another writer's entries are left alone.
      const indents = (from: ReferenceAnnotation[], to: ReferenceAnnotation[]) => {
        const was = new Map(from.map((entry) => [entry.$ref, entry.indent ?? 0]))
        return new Map(
          to
            .filter((entry) => was.get(entry.$ref) !== (entry.indent ?? 0))
            .map((entry) => [entry.$ref, entry.indent ?? 0]),
        )
      }
      const applyIndents = async (changed: Map<string, number>) => {
        await setChecklistList(
          sectionId,
          normalizeChecklistIndents(
            checklistListFor(sectionId).map((entry) => {
              const indent = changed.get(entry.$ref)
              if (indent === undefined) return entry
              const { indent: _dropped, ...rest } = entry
              return indent > 0 ? { ...rest, indent } : rest
            }),
          ),
        )
      }
      const undoIndents = indents(next, current)
      const redoIndents = indents(current, next)
      pushPageHistory({
        undo: () => applyIndents(undoIndents),
        redo: () => applyIndents(redoIndents),
      })
      pendingChecklistIndentHistory = 'undo'
    }
  }

  function beginChecklistDrag(
    event: DragEvent,
    key: string,
    sectionId: PageSectionKey,
  ): void {
    const block = blockChecklistForSection(sectionId)
    if (block ? !canWriteReference(block.sourceId) : !checklistSourceCanWrite()) {
      return
    }
    // Preview the entry row, not the grip that started the drag.
    if (event.currentTarget instanceof HTMLElement) {
      setDragPreview(event, event.currentTarget)
    }
    checklistDragKey = key
    checklistDragSection = sectionId
    checklistDrop = null
    beginInternalDrag(event.dataTransfer)
  }

  function endChecklistDrag(): void {
    checklistDragKey = null
    checklistDragSection = null
    checklistDrop = null
    endInternalDrag()
  }

  function checklistDropAt(index: number): { index: number } | null {
    if (!checklistDragKey) return null
    const items = checklistDragSection
      ? blockChecklistItems(checklistDragSection)
      : checklistItems
    const sourceIndex = items.findIndex(
      (item) => item.key === checklistDragKey,
    )
    return isSameInsertion(sourceIndex, index) ? null : { index }
  }

  function dragOverChecklistSlot(
    event: DragEvent,
    sectionId: PageSectionKey,
    index: number,
  ): void {
    if (!checklistDragKey || checklistDragSection !== sectionId) return
    event.preventDefault()
    event.stopPropagation()
    checklistDrop = checklistDropAt(index)
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropChecklistSlot(
    event: DragEvent,
    sectionId: PageSectionKey,
    index: number,
  ): void {
    if (!checklistDragKey || checklistDragSection !== sectionId) return
    event.preventDefault()
    event.stopPropagation()
    const sourceKey = checklistDragKey
    endChecklistDrag()
    reorderChecklist(sourceKey, index, sectionId)
  }

  async function moveChecklistItem(
    key: string,
    offset: number,
    sectionId?: string,
  ): Promise<void> {
    if (pageCanWrite && sectionId && blockChecklistForSection(sectionId)) {
      await reorderBlockChecklist(sectionId, key, (list, index) =>
        moveItemByOffset(list, index, offset),
      )
      return
    }
    if (!pageCanWrite || !checklistSourceCanWrite()) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    const targetId = checklistItems.find((item) => item.key === key)?.targetId
    if (targetId === undefined) return
    if (checklistSourceId) {
      const index = linkedChecklistAnnotations.findIndex(
        (_, itemIndex) => `linked:${itemIndex}:${targetId}` === key,
      )
      const moved = linkedChecklistAnnotations[index]
      const items = moveItemByOffset(
        linkedChecklistAnnotations,
        index,
        offset,
      )
      if (!items || moved === undefined) return
      const current = linkedChecklistAnnotations
      await updateLinkedChecklistArray(items)
      recordChecklistReorder(current, items, moved)
      const newIndex = items.indexOf(moved)
      if (newIndex >= 0) {
        pendingChecklistReorderFocus = {
          targetId,
          key: `linked:${newIndex}:${targetId}`,
        }
      }
    } else {
      const index = checklistRefs.findIndex((item) => item.key === key)
      const moved = checklistRefs[index]?.annotation
      const current = checklistRefs.map((item) => item.annotation)
      const items = moveItemByOffset(current, index, offset)
      if (!items || moved === undefined) return
      applySectionValues([['checklist', items]])
      recordChecklistReorder(current, items, moved)
      const newIndex = items.indexOf(moved)
      if (newIndex >= 0) {
        pendingChecklistReorderFocus = {
          targetId,
          key: referenceKey('checklist', newIndex, moved),
        }
      }
    }
  }

  function handleChecklistReorderKeydown(
    event: KeyboardEvent,
    key: string,
    sectionId?: string,
  ): void {
    if (!event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    void moveChecklistItem(key, event.key === 'ArrowUp' ? -1 : 1, sectionId)
  }

  function applyLocalProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): void {
    const apply = (document: DocumentSummary): DocumentSummary => ({
      ...document,
      updated_at: new Date().toISOString(),
      properties: {
        ...document.properties,
        ...properties,
      },
    })
    documents = documents.map((document) =>
      document.id === id ? apply(document) : document,
    )
    const summary = documentMetadata[id]
    if (summary) {
      documentMetadata = {
        ...documentMetadata,
        [id]: apply(summary),
      }
    }
  }

  async function updateDocumentProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary | null> {
    if (!requireLocalWrite(id)) return null
    if (!networkOnline) {
      applyLocalProperties(id, properties)
      queuePropertyPatch(id, properties)
      return documents.find((document) => document.id === id) ?? null
    }
    try {
      const updated = await workspace.updateDocumentProperties(id, properties)
      documents = documents.map((document) =>
        document.id === id ? updated : document,
      )
      if (documentMetadata[id]) {
        documentMetadata = {
          ...documentMetadata,
          [id]: updated,
        }
      }
      return updated
    } catch (error) {
      if (!isNetworkError(error)) throw error
      applyLocalProperties(id, properties)
      queuePropertyPatch(id, properties)
      networkOnline = false
      return documents.find((document) => document.id === id) ?? null
    }
  }

  async function flushQueuedProperties(): Promise<boolean> {
    if (flushingProperties || !networkOnline) return false
    // DR-0022: documents made offline go first; property patches and content
    // updates may be addressed to them.
    let changed = await workspace.flushDocumentMutations()
    const patches = readPropertyPatches()
    if (patches.length === 0) {
      // The page list was read before these reached the server.
      if (changed) await resolvePageTree(true)
      return changed
    }
    flushingProperties = true
    try {
      for (const patch of patches) {
        try {
          const updated = await workspace.updateDocumentProperties(
            patch.id,
            patch.properties,
          )
          documents = documents.map((document) =>
            document.id === patch.id ? updated : document,
          )
          removePropertyPatch(patch)
          changed = true
        } catch (error) {
          if (handleUnauthorized(error) || isNetworkError(error)) break
          // A permanently invalid patch must not block later user changes.
          removePropertyPatch(patch)
          editorError = errorText(error)
        }
      }
    } finally {
      flushingProperties = false
    }
    if (changed) await resolvePageTree(true)
    return changed
  }

  async function writePageProperties(
    properties: Record<string, unknown>,
  ): Promise<boolean> {
    if (!selectedId) return false
    if (!requireLocalWrite()) return false
    if (!crdt || !socket) {
      editorError = 'Connect to a page before editing'
      return false
    }
    try {
      const next = { ...properties }
      for (const key of STRUCTURAL_PROPERTY_KEYS) delete next[key]
      const current = parseSnapshot(crdt).properties
      const updates: Uint8Array[] = []
      for (const [key, value] of Object.entries(next)) {
        if (sameValue(current[key], value)) continue
        updates.push(crdt.setProperty(key, JSON.stringify(value)))
      }
      for (const key of Object.keys(current)) {
        if (Object.prototype.hasOwnProperty.call(next, key)) continue
        updates.push(crdt.removeProperty(key))
      }
      const sent = updates.filter((update) => update.length > 0)
      for (const update of sent) socket.sendUpdate(update)
      if (sent.length > 0) {
        refreshSnapshot()
        touchSelectedDocument()
        // Read the applied values back from WASM so local caches never diverge
        // from the CRDT's property map.
        const applied = parseSnapshot(crdt).properties
        const apply = (document: DocumentSummary): DocumentSummary => {
          const structural: Record<string, unknown> = {}
          for (const key of STRUCTURAL_PROPERTY_KEYS) {
            if (key in document.properties) {
              structural[key] = document.properties[key]
            }
          }
          return {
            ...document,
            properties: { ...structural, ...applied },
          }
        }
        documents = documents.map((document) =>
          document.id === selectedId ? apply(document) : document,
        )
        if (documentMetadata[selectedId]) {
          documentMetadata = {
            ...documentMetadata,
            [selectedId]: apply(documentMetadata[selectedId]),
          }
        }
      }
      return true
    } catch (error) {
      editorError = errorText(error)
      return false
    }
  }

  async function savePageProperties(
    properties: Record<string, unknown>,
    replace = false,
  ): Promise<boolean> {
    // Fundamental properties are REST-authoritative and must never enter the
    // CRDT. Every other property is applied through the WASM property map.
    const structural: Record<string, unknown> = {}
    for (const key of STRUCTURAL_PROPERTY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        structural[key] = properties[key]
      }
    }
    if (Object.keys(structural).length > 0) {
      if (!selectedId) return false
      const updated = await updateDocumentProperties(selectedId, structural)
      if (!updated) return false
    }
    return writePageProperties(
      applyPropertyPatch(pageProperties, properties, replace),
    )
  }

  function beginPropertyRowEdit(event: MouseEvent, name: string): void {
    if (!pageCanWrite || editingProperty === name) return
    const target = event.target as HTMLElement | null
    if (target?.closest('a, button, input, select, textarea')) return
    const focusName = target?.closest('[data-property-name-cell]') !== null
    void startPropertyEdit(name, focusName)
  }

  async function startPropertyEdit(
    name: string,
    focusName = false,
  ): Promise<void> {
    if (!pageCanWrite) return
    editingProperty = name
    propertyNameDraft = name
    await tick()
    if (focusName) {
      document
        .querySelector<HTMLInputElement>(
          `[data-property-name-input="${CSS.escape(name)}"]`,
        )
        ?.focus()
      return
    }
    const shell = document.querySelector<HTMLElement>(
      `[data-property-editor="${CSS.escape(name)}"]`,
    )
    const target =
      shell?.querySelector<HTMLElement>(
        'input:not([readonly]), select, textarea',
      ) ?? shell?.querySelector<HTMLElement>('button')
    target?.focus()
  }

  function finishPropertyEdit(): void {
    if (propertyBlurTimer) {
      clearTimeout(propertyBlurTimer)
      propertyBlurTimer = null
    }
    editingProperty = null
    propertyNameDraft = ''
  }

  function handlePropertyRowFocusOut(event: FocusEvent, name: string): void {
    if (editingProperty !== name) return
    if (propertyRenamePending === name) return
    const row = event.currentTarget as HTMLElement
    const related = event.relatedTarget as Node | null
    if (related !== null && row.contains(related)) return
    if (propertyBlurTimer) clearTimeout(propertyBlurTimer)
    // Opening a row replaces the focused pencil button with the editor, which
    // fires a focusout before the editor can take focus. Let focus settle
    // before deciding that the row was left, so opening never closes itself.
    propertyBlurTimer = setTimeout(() => {
      propertyBlurTimer = null
      if (editingProperty !== name) return
      if (propertyRenamePending === name) return
      const current = document.querySelector<HTMLElement>(
        `tr[data-property-row="${CSS.escape(name)}"]`,
      )
      const active = document.activeElement
      if (current && active instanceof Node && current.contains(active)) return
      // A modal opened from the row (the delete confirmation) borrows focus
      // and returns it to its opener, which must still be there to take it.
      if (active instanceof Element && active.closest('dialog[open]')) return
      finishPropertyEdit()
    }, 0)
  }

  function handlePropertyPointerDown(event: PointerEvent): void {
    if (editingProperty === null) return
    const target = event.target
    if (!(target instanceof Node)) return
    const row = document.querySelector<HTMLElement>('tr.property-editing')
    if (row?.contains(target)) return
    if (target instanceof Element && target.closest('dialog[open]')) return
    const active = document.activeElement
    if (row && active instanceof HTMLElement && row.contains(active)) {
      // Some controls cancel the default focus change on press. Blur the row
      // explicitly so its draft still commits and the row closes.
      active.blur()
      return
    }
    finishPropertyEdit()
  }

  async function renamePageProperty(
    oldName: string,
    rawName: string,
    keepEditing: boolean,
  ): Promise<void> {
    if (propertyRenamePending !== null) return
    const nextName = rawName.trim()
    if (nextName === oldName) {
      propertyNameDraft = oldName
      if (!keepEditing && editingProperty === oldName) {
        finishPropertyEdit()
      }
      return
    }
    if (nextName === '') {
      propertyNameDraft = oldName
      showError('Property names cannot be empty.')
      return
    }
    if (isReservedPropertyName(nextName)) {
      propertyNameDraft = oldName
      showError('That property name is reserved.')
      return
    }
    if (nextName in pageProperties) {
      propertyNameDraft = oldName
      showError('That property already exists.')
      return
    }
    const renamed = renamePropertyKey(pageProperties, oldName, nextName)
    if (!renamed) {
      propertyNameDraft = oldName
      return
    }
    propertyRenamePending = oldName
    try {
      if (!(await savePageProperties(renamed, true))) {
        propertyNameDraft = oldName
        return
      }
      const drafts = { ...propertyDrafts.value }
      if (Object.prototype.hasOwnProperty.call(drafts, oldName)) {
        drafts[nextName] = drafts[oldName] ?? ''
        delete drafts[oldName]
        propertyDrafts.value = drafts
      }
      propertyNameDraft = nextName
      if (keepEditing) {
        await startPropertyEdit(nextName)
      } else if (editingProperty === oldName) {
        finishPropertyEdit()
      }
    } catch (error) {
      propertyNameDraft = oldName
      showError(errorText(error))
    } finally {
      propertyRenamePending = null
    }
  }

  function propertyPathLabel(
    properties: Record<string, unknown>,
    path: string,
  ): string {
    return propertyReferenceLabel(propertyValueAtPath(properties, path))
  }

  function propertyReferenceLabel(
    value: unknown,
    seen: Set<string> = new Set(),
  ): string {
    const entry = propertyEntry(value)
    if (entry.type === 'reference') {
      const reference = entry.value as {
        $ref?: unknown
        section?: unknown
        property?: unknown
      } | null
      const ref = tryDocumentId(reference?.$ref)
      if (!ref) return ''
      const section =
        typeof reference?.section === 'string' && reference.section !== ''
          ? reference.section
          : null
      const property =
        typeof reference?.property === 'string' && reference.property !== ''
          ? reference.property
          : null
      if (section === null && property === null) return pageTitle(ref)
      const key = referenceValueKey(ref, section, property)
      if (seen.has(key)) return CIRCULAR_REFERENCE
      seen.add(key)
      if (property !== null) {
        const summary = documentSummary(ref)
        return propertyReferenceLabel(
          propertyValueAtPath(summary?.properties ?? {}, property),
          seen,
        )
      }
      return pageTitle(ref)
    }
    if (entry.type === 'user') {
      const user = entry.value as { $user?: unknown } | null
      const mention = tryUserId(user?.$user)
      return mention
        ? `@${userLabel(mention)}`
        : ''
    }
    if (entry.type === 'coordinates') {
      const point = entry.value as { lat?: unknown; lng?: unknown } | null
      return typeof point?.lat === 'number' && typeof point?.lng === 'number'
        ? `${point.lat}, ${point.lng}`
        : ''
    }
    if (entry.type === 'list' || entry.type === 'dict') {
      return entry.value === undefined ? '' : JSON.stringify(entry.value)
    }
    if (entry.value === undefined || entry.value === null) return ''
    return typeof entry.value === 'string'
      ? entry.value
      : String(entry.value)
  }

  function propertyValueFor(name: string, type: PropertyType): unknown {
    const raw =
      propertyDrafts.value[name] ?? propertyInputValue(pageProperties[name])
    if (name === 'title') return raw
    if (type === 'list') {
      return { type, item_type: 'string', value: [] }
    }
    if (type === 'dict') {
      return { type, value: {} }
    }
    if (type === 'reference' || type === 'user') {
      return { type, value: null }
    }
    if (type === 'boolean') return { type, value: false }
    try {
      return { type, value: parsePropertyValue(type, raw) }
    } catch {
      // A value the new type cannot read must not block the type change;
      // start from that type's empty value instead.
      return { type, value: parsePropertyValue(type, '') }
    }
  }

  async function changePropertyType(
    name: string,
    type: PropertyType,
  ): Promise<void> {
    if (name === 'title') return
    try {
      const value = propertyValueFor(name, type)
      if (!(await savePageProperties({ [name]: value }))) return
      const drafts = { ...propertyDrafts.value }
      delete drafts[name]
      propertyDrafts.value = drafts
    } catch (error) {
      showError(errorText(error))
    }
  }

  async function addPageProperty(): Promise<void> {
    const name = newPropertyName.trim()
    if (name === '') return
    if (isReservedPropertyName(name)) {
      showError('That property name is reserved.')
      return
    }
    if (name in pageProperties) {
      showError('That property already exists.')
      return
    }
    try {
      const value =
        name === 'title'
          ? newPropertyValue
          : newPropertyType === 'list'
            ? {
                type: 'list',
                item_type: 'string',
                value: [],
              }
            : newPropertyType === 'dict'
              ? { type: 'dict', value: {} }
              : newPropertyType === 'reference'
                ? {
                    type: 'reference',
                    value:
                      newPropertyReference ??
                      (newPropertyValue === ''
                        ? null
                        : { $ref: newPropertyValue }),
                  }
                : {
                    type: newPropertyType,
                    value: parsePropertyValue(
                      newPropertyType,
                      newPropertyValue,
                    ),
                  }
      const saved = await savePageProperties({ [name]: value })
      if (!saved) return
      newPropertyName = ''
      newPropertyValue = ''
      newPropertyReference = null
      newPropertyType = 'string'
    } catch (error) {
      showError(errorText(error))
    }
  }

  function confirmRemovePageProperty(name: string): void {
    requestConfirm({
      title: `Delete property "${name}"?`,
      message: 'The property and its value will be removed from this page.',
      confirmLabel: 'Delete property',
      action: async () => {
        const next = { ...pageProperties }
        delete next[name]
        const drafts = { ...propertyDrafts.value }
        delete drafts[name]
        propertyDrafts.value = drafts
        await writePageProperties(next)
        if (editingProperty === name) finishPropertyEdit()
        // The row that opened the dialog is gone, so once the dialog has
        // closed focus continues at the add row instead of the page.
        setTimeout(() => {
          document
            .querySelector<HTMLElement>('.new-property-row input')
            ?.focus()
        }, 0)
      },
    })
  }

  async function applyPageSectionUpdate(
    build: (document: WasmCrdtDocument) => Uint8Array,
  ): Promise<boolean> {
    if (!requireLocalWrite()) return false
    if (!crdt || !socket) {
      editorError = 'Connect to a page before editing'
      return false
    }
    try {
      const update = build(crdt)
      if (update.length > 0) {
        socket.sendUpdate(update)
        refreshSnapshot()
        touchSelectedDocument()
      }
      return true
    } catch (error) {
      editorError = errorText(error)
      return false
    }
  }

  function savePageSection(section: PageSectionEntry): Promise<boolean> {
    const index = pageSectionIndex(section.id)
    if (index < 0) return Promise.resolve(false)
    const current = pageSections[index]
    if (current && sameValue(current, section)) {
      return Promise.resolve(true)
    }
    return applyPageSectionUpdate((document) =>
      document.setPageBlock(index, JSON.stringify(section)),
    )
  }

  function insertPageSection(
    index: number,
    section: PageSectionEntry,
  ): Promise<boolean> {
    return applyPageSectionUpdate((document) =>
      document.insertPageBlock(index, JSON.stringify(section)),
    )
  }

  function removePageSection(id: string): Promise<boolean> {
    const index = pageSectionIndex(id)
    if (index < 0) return Promise.resolve(false)
    return applyPageSectionUpdate((document) =>
      document.removePageBlock(index),
    )
  }

  /**
   * Legacy arrange helper kept for the dormant keyboard path. The product no
   * longer exposes section reordering; if it is ever called it rewrites the
   * ordered block array in one update.
   */
  function movePageSectionTo(id: string, index: number): Promise<boolean> {
    const from = pageSectionIndex(id)
    if (from < 0) return Promise.resolve(false)
    const next = [...pageSections]
    const [moved] = next.splice(from, 1)
    if (!moved) return Promise.resolve(false)
    next.splice(Math.min(index, next.length), 0, moved)
    // Reordering is not in the page history: applying a whole-array snapshot
    // would rebuild the editor document and move the caret. Drag remains a
    // direct operation.
    return applyPageSectionUpdate((document) =>
      document.setPageBlocks(JSON.stringify(next)),
    )
  }

  function cancelNewSection(): void {
    newSectionAfterKey = null
    newSectionDraft.value = ''
    newSectionMenuIndex = 0
  }

  function availableNewSectionCommands() {
    const draft = newSectionDraft.value.trim()
    if (!draft.startsWith('/')) return []
    const query = draft.slice(1).trim().toLowerCase()
    return filterSectionCommands(SECTION_COMMANDS, query)
  }

  async function insertBuiltInBlockAfter(
    commandId: SectionCommandId,
    afterKey: PageSectionKey,
  ): Promise<void> {
    const command = SECTION_COMMANDS.find(
      (entry) => entry.command === commandId,
    )
    if (!command) return
    if (command.type === 'text') {
      await addSectionAfter(afterKey)
      return
    }
    if (command.type === 'view') {
      const index = pageSectionIndex(afterKey)
      const sectionId = newSectionId()
      const saved = await insertPageSection(
        index >= 0 ? index + 1 : pageSections.length,
        { id: sectionId, type: 'view', draft: true },
      )
      if (!saved) return
      viewDraftSection = sectionId
      await tick()
      // Skip the extra click: open the source picker straight away.
      openViewSourceEditor(sectionId)
      return
    }
    const index = pageSectionIndex(afterKey)
    const sectionId = newSectionId()
    const firstColumnId = newColumnId()
    const firstRowRef = newLocalRowId()
    await insertPageSection(
      index >= 0 ? index + 1 : pageSections.length,
      command.type === 'table'
        ? {
            id: sectionId,
            type: command.type,
            table: {
              columns: [{ id: firstColumnId, name: 'Name', type: 'string' }],
              rows: [{ $ref: firstRowRef }],
              cells: {},
            },
          }
        : { id: sectionId, type: command.type },
    )
    if (command.type === 'table') {
      // FR-SECTION-024: a new table takes the caret, so typing does not continue in
      // the text above it. The cell mounts a moment after the section.
      let attempts = 180
      const focusFirstCell = () => {
        if (focusTableCell(firstRowRef, firstColumnId)) return
        attempts -= 1
        if (attempts > 0) requestAnimationFrame(focusFirstCell)
      }
      await tick()
      focusFirstCell()
    }
    if (command.type === 'checklist') {
      // FR-CHECK-026: an empty checklist has no row to type in, so open its
      // first entry instead of leaving the caret in the text above it.
      await tick()
      beginChecklistDraft(null, sectionId)
    }
  }

  function chooseNewSectionCommand(commandId: SectionCommandId): void {
    const afterKey = newSectionAfterKey
    cancelNewSection()
    if (!afterKey) return
    void insertBuiltInBlockAfter(commandId, afterKey)
  }

  /**
   * Runs a slash command typed directly inside a text section. The editor has
   * already removed the `/query` text before calling this.
   */
  function applyTextSectionCommand(
    sectionId: PageSectionKey,
    commandId: SectionCommandId,
    html: string,
  ): (() => void) | undefined {
    if (!requirePageWrite()) return
    pendingChecklistPasteUndo = null
    const command = SECTION_COMMANDS.find(
      (entry) => entry.command === commandId,
    )
    if (!command || command.type === 'text') return
    const pageId = selectedDocument?.id ?? null
    const before = pageSections.map((section) => ({ ...section }))
    const beforeIds = new Set(before.map((section) => section.id))
    let createdIds: string[] = []
    let undone = false
    let settled = false
    let restoring = false

    // Take the command back: drop the section it inserted and reinstate any
    // section it replaced (the view command swaps a checklist out).
    const restore = async (): Promise<void> => {
      if (restoring) return
      restoring = true
      try {
        // Reinstate replaced or removed sections first. Removing a created
        // section while it is the page's only section would otherwise insert
        // an extra empty text section.
        for (const [index, section] of before.entries()) {
          if (findPageSection(section.id)) continue
          await insertPageSection(
            Math.min(index, pageSections.length),
            section,
          )
        }
        for (const section of [...pageSections]) {
          if (!createdIds.includes(section.id)) continue
          await removeSection(section)
        }
        flowRevision += 1
      } finally {
        restoring = false
      }
    }

    const work = (async () => {
      await insertBuiltInBlockAfter(commandId, sectionId)
      if (undone) return
      createdIds = pageSections
        .filter((section) => !beforeIds.has(section.id))
        .map((section) => section.id)
      if (createdIds.length === 0 || !isRichTextEmpty(html)) return
      // The source text held only the command; drop it so the page does not
      // keep an empty text block above the inserted section.
      const source = findPageSection(sectionId)
      if (source?.type === 'text') await removeSection(source)
    })()

    const undo = (): void => {
      if (pendingSectionCommandUndo === undo) {
        pendingSectionCommandUndo = null
      }
      // Never take a command back on a page the user has since left.
      if ((selectedDocument?.id ?? null) !== pageId) return
      undone = true
      if (settled) void restore()
    }

    const settle = (): void => {
      settled = true
      if (undone) void restore()
    }
    void work.then(settle, settle)
    pendingSectionCommandUndo = undo
    return undo
  }

  async function commitNewSection(): Promise<void> {
    const afterKey = newSectionAfterKey
    if (!afterKey) return
    const draft = newSectionDraft.value.trim()
    if (draft === '' || draft.startsWith('/')) {
      cancelNewSection()
      return
    }
    cancelNewSection()
    await addSectionAfter(afterKey, draft)
  }

  function handleNewSectionKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelNewSection()
      return
    }
    const commands = availableNewSectionCommands()
    if (newSectionDraft.value.trim().startsWith('/')) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (commands.length === 0) return
        const offset = event.key === 'ArrowDown' ? 1 : -1
        newSectionMenuIndex =
          (newSectionMenuIndex + offset + commands.length) % commands.length
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        const command = commands[newSectionMenuIndex] ?? commands[0]
        if (command) chooseNewSectionCommand(command.command)
        return
      }
    } else if (event.key === 'Enter') {
      event.preventDefault()
      void commitNewSection()
    }
  }

  function stopReferenceValueSubscriptions(): void {
    for (const socket of referenceValueSockets.values()) socket.close()
    referenceValueSockets.clear()
    referenceRawValues.clear()
    referenceDependencies.clear()
    referenceValues = {}
  }

  function ensureReferenceSubscription(
    key: string,
    reference: PageReference,
  ): void {
    if (!canReadReference(reference.id)) {
      const existing = referenceValueSockets.get(key)
      if (existing) {
        existing.close()
        referenceValueSockets.delete(key)
      }
      referenceRawValues.delete(key)
      return
    }
    if (referenceValueSockets.has(key)) return
    const targetSection = referenceSection(reference)
    const socket = new DocumentSocket(
      reference.id,
      { kind: 'sections', sections: [targetSection] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          if (event.section !== targetSection) return
          let value = event.present ? event.value : undefined
          if (reference.property) {
            value =
              value &&
              typeof value === 'object' &&
              !Array.isArray(value)
                ? propertyPathLabel(
                    value as Record<string, unknown>,
                    reference.property,
                  )
                : undefined
          }
          referenceRawValues.set(key, value)
          refreshReferenceGraph()
        },
      },
    )
    referenceValueSockets.set(key, socket)
    socket.connect()
  }

  function resolveReferenceLabel(
    key: string,
    path: Set<string>,
  ): string {
    const raw = referenceRawValues.get(key)
    if (raw === undefined) return ''
    if (path.has(key)) return CIRCULAR_REFERENCE
    if (path.size > 8) return referenceDisplayValue(raw)
    if (typeof raw === 'string' && raw.includes('data-doc-ref')) {
      const container = document.createElement('div')
      container.innerHTML = raw
      const nextPath = new Set(path)
      nextPath.add(key)
      for (const element of container.querySelectorAll('[data-doc-ref]')) {
        const id = element.getAttribute('data-doc-ref') ?? ''
        if (!isDocumentId(id)) continue
        if (!canReadReference(id)) {
          element.textContent = REDACTED_REFERENCE
          continue
        }
        const section = element.getAttribute('data-doc-section') || null
        const property = element.getAttribute('data-doc-property') || null
        const nested = resolveReferenceLabel(
          referenceValueKey(id, section, property),
          nextPath,
        )
        if (nested !== '') element.textContent = nested
      }
      return (container.textContent ?? '').replace(/\s+/g, ' ').trim()
    }
    return referenceDisplayValue(raw)
  }

  function refreshReferenceGraph(): void {
    const roots = new Map<string, PageReference>()
    for (const references of [
      ...Object.values(richTextReferences),
      pagePropertyReferences,
    ]) {
      for (const reference of references) {
        roots.set(
          referenceValueKey(
            reference.id,
            reference.section,
            reference.property,
          ),
          reference,
        )
      }
    }
    const reachable = new Set<string>()
    const referenceByKey = new Map<string, PageReference>()
    const stack = [...roots.entries()]
    while (stack.length > 0) {
      const entry = stack.pop()
      if (!entry) continue
      const [key, reference] = entry
      if (reachable.has(key)) continue
      reachable.add(key)
      referenceByKey.set(key, reference)
      ensureReferenceSubscription(key, reference)
      const dependencies = nestedReferences(referenceRawValues.get(key))
      referenceDependencies.set(
        key,
        dependencies.map((dependency) =>
          referenceValueKey(
            dependency.id,
            dependency.section,
            dependency.property,
          ),
        ),
      )
      for (const dependency of dependencies) {
        const dependencyKey = referenceValueKey(
          dependency.id,
          dependency.section,
          dependency.property,
        )
        if (reachable.has(dependencyKey)) continue
        referenceByKey.set(dependencyKey, dependency)
        ensureReferenceSubscription(dependencyKey, dependency)
        stack.push([dependencyKey, dependency])
      }
    }

    for (const [key, socket] of referenceValueSockets) {
      if (reachable.has(key)) continue
      socket.close()
      referenceValueSockets.delete(key)
      referenceRawValues.delete(key)
      referenceDependencies.delete(key)
    }

    const nextValues: Record<string, string> = {}
    for (const key of reachable) {
      const reference = referenceByKey.get(key)
      if (!reference || !canReadReference(reference.id)) {
        nextValues[key] = REDACTED_REFERENCE
        continue
      }
      const label = resolveReferenceLabel(key, new Set())
      if (label !== '') nextValues[key] = label
    }
    if (JSON.stringify(nextValues) !== JSON.stringify(referenceValues)) {
      referenceValues = nextValues
    }
  }

  function syncReferenceValueSubscriptions(): void {
    refreshReferenceGraph()
  }

  function updateRichTextReferences(
    key: string,
    references: PageReference[],
  ): void {
    const previous = richTextReferences[key] ?? []
    if (JSON.stringify(previous) === JSON.stringify(references)) return
    richTextReferences = { ...richTextReferences, [key]: references }
    syncReferenceValueSubscriptions()
  }

  function removeRichTextReferences(key: string): void {
    if (!(key in richTextReferences)) return
    const next = { ...richTextReferences }
    delete next[key]
    richTextReferences = next
    syncReferenceValueSubscriptions()
  }

  $effect(() => {
    pagePropertyReferences
    refreshReferenceGraph()
  })

  function pageSectionFocusKey(key: PageSectionKey): string | null {
    if (isPageSectionKey(key)) return key
    return null
  }

  function linkChecklistSource(option: { id: DocumentId; title: string }): void {
    const linked = {
      $ref: option.id,
      section: 'checklist',
    } satisfies ReferenceAnnotation
    applySectionValues([
      [
        'checklist',
        checklistSection ? linked : [linked],
      ],
    ])
  }

  function openViewSourceEditor(sectionId: SectionId): void {
    if (!pageCanWrite) return
    const section = pageSections.find((entry) => entry.id === sectionId)
    const link = section?.view ?? null
    const docId = link?.$ref ?? null
    viewSourceEditor = {
      anchor: `[data-view-link="${sectionId}"]`,
      sectionId,
      docId,
      section: link?.section ?? 'checklist',
      availableSections: ['checklist', 'table'],
      loading: false,
      loadingSections: false,
      error: '',
    }
    if (docId) void refreshViewSourceSections(docId)
  }

  /** Close the source picker, discarding a view that never got a source. */
  function closeViewSourceEditor(discardDraft = true): void {
    const editor = viewSourceEditor
    viewSourceEditor = null
    if (!discardDraft || !editor) return
    discardViewDraft(editor.sectionId)
  }

  function discardViewDraft(sectionId: string): void {
    // The source picker may temporarily take focus outside the draft.
    if (viewSourceEditor?.sectionId === sectionId) return
    const section = findPageSection(sectionId)
    if (!section || section.type !== 'view' || section.view) return
    if (viewDraftSection === sectionId) viewDraftSection = null
    void removeSection(section)
  }

  async function refreshViewSourceSections(docId: DocumentId): Promise<void> {
    const editor = viewSourceEditor
    if (!editor) return
    editor.loadingSections = true
    editor.error = ''
    try {
      const sections = await fetchPageSections(docId)
      if (viewSourceEditor !== editor || editor.docId !== docId) return
      const available: Array<'checklist' | 'table'> = []
      if (sections.some((section) => section.type === 'checklist')) {
        available.push('checklist')
      }
      if (sections.some((section) => section.type === 'table' && section.table)) {
        available.push('table')
      }
      editor.availableSections = available
      if (
        available.length > 0 &&
        !available.includes(editor.section)
      ) {
        editor.section = available[0]!
      }
    } catch (error) {
      if (viewSourceEditor === editor && editor.docId === docId) {
        editor.error = errorText(error)
      }
    } finally {
      if (viewSourceEditor === editor) {
        editor.loadingSections = false
      }
    }
  }

  async function applyViewChecklistSource(
    option: { id: DocumentId; title: string },
    sectionId: SectionId,
  ): Promise<void> {
    const editor = viewSourceEditor
    if (editor) {
      editor.loading = true
      editor.error = ''
    }
    linkChecklistSource(option)
    const saved = await savePageSection({
      id: sectionId,
      type: 'view',
      view: { $ref: option.id, section: 'checklist' },
    })
    if (saved) {
      if (viewDraftSection === sectionId) viewDraftSection = null
      viewSourceEditor = null
    } else if (editor) {
      editor.loading = false
      editor.error = 'Could not update the view.'
    }
  }

  async function saveViewSource(): Promise<void> {
    const editor = viewSourceEditor
    if (!editor || editor.loading || editor.loadingSections) return
    if (!editor.docId) {
      editor.error = 'Choose a page.'
      return
    }
    const section = pageSections.find((entry) => entry.id === editor.sectionId)
    if (!section) return
    const option = { id: editor.docId, title: pageTitle(editor.docId) }
    if (editor.section === 'checklist') {
      if (!editor.availableSections.includes('checklist')) {
        editor.error = 'That page has no checklist section.'
        return
      }
      if (!checklistSourceId && checklistRefs.length > 0) {
        requestConfirm({
          title: 'Use a source checklist?',
          message:
            'The local checklist entries on this page will be replaced by the source checklist.',
          confirmLabel: 'Use source',
          action: () => void applyViewChecklistSource(option, section.id),
        })
        return
      }
      await applyViewChecklistSource(option, section.id)
      return
    }
    editor.loading = true
    editor.error = ''
    try {
      const sections = await fetchPageSections(editor.docId)
      if (!sections.some((entry) => entry.type === 'table' && entry.table)) {
        editor.error = 'That page has no table section.'
        return
      }
      const saved = await savePageSection({
        id: section.id,
        type: 'view',
        view: { $ref: editor.docId, section: 'table' },
      })
      if (saved) {
        if (viewDraftSection === section.id) viewDraftSection = null
        viewSourceEditor = null
      }
    } catch (error) {
      editor.error = errorText(error)
    } finally {
      editor.loading = false
    }
  }

  async function clearViewSource(): Promise<void> {
    const editor = viewSourceEditor
    if (!editor) return
    const section = pageSections.find((entry) => entry.id === editor.sectionId)
    if (!section) return
    if (checklistSourceId) {
      void applySectionValues([['checklist', []]])
    }
    const saved = await savePageSection({ id: section.id, type: 'view' })
    if (saved) viewSourceEditor = null
  }

  function viewEditorLink(
    editor: NonNullable<typeof viewSourceEditor>,
  ): PageSectionEntry['view'] | null {
    return (
      pageSections.find((entry) => entry.id === editor.sectionId)?.view ?? null
    )
  }

  function viewSourceEditorUnpublished(
    editor: NonNullable<typeof viewSourceEditor>,
  ): boolean {
    const link = viewEditorLink(editor)
    return (
      (editor.docId ?? '') !== (link?.$ref ?? '') ||
      editor.section !== (link?.section ?? 'checklist')
    )
  }

  async function addSectionAfter(
    afterKey: PageSectionKey,
    value = '',
  ): Promise<void> {
    if (!requirePageWrite()) return
    const id = newSectionId()
    const index = pageSectionIndex(afterKey)
    const saved = await insertPageSection(
      index >= 0 ? index + 1 : pageSections.length,
      { id, type: 'text', value },
    )
    if (!saved) return
    await tick()
    void focusTextSection(id)
  }

  async function persistSection(id: string, html: string): Promise<void> {
    // Live pages keep authored text in the page's Yjs fragments. Writing the
    // whole block value here would turn each pause or blur into a
    // last-writer-wins rewrite of the entire block.
    if (collabDoc) return
    const value = isRichTextEmpty(html) ? '' : html
    const section = findPageSection(id)
    if (!section || section.value === value) return
    await savePageSection({ ...section, value })
  }

  function scheduleSectionSave(id: string, html: string): void {
    sectionDrafts.value = { ...sectionDrafts.value, [id]: html }
    if (collabDoc) return
    const timer = sectionSaveTimers.get(id)
    if (timer) clearTimeout(timer)
    sectionSaveTimers.set(
      id,
      setTimeout(() => {
        sectionSaveTimers.delete(id)
        void persistSection(id, html)
      }, 600),
    )
  }

  /** Drop an empty last text/heading section when its editor loses focus. */
  function discardEmptyLastSection(id: string): boolean {
    if (!pageCanWrite) return false
    const section = findPageSection(id)
    if (!section) return false
    if (section.type !== 'text' && section.type !== 'heading') return false
    // The only section is the page's minimum content and must stay in place.
    if (pageSections.length <= 1) return false
    if (pageSections[pageSections.length - 1]?.id !== id) return false
    void removeSection(section)
    // Flow editors keep virtual section nodes until the app says the list is
    // authoritative, so let them prune this one.
    flowRevision += 1
    return true
  }

  /**
   * Remove an empty text section after Backspace at its start. Section
   * navigation and the first-section guard live in PageSections.
   */
  function removeEmptyTextSection(id: string): void {
    if (!requirePageWrite()) return
    const section = findPageSection(id)
    if (!section || section.type !== 'text') return
    void removeSection(section)
  }

  /**
   * Remove the text and heading sections that a cross-section deletion wholly
   * covered. The editor holds their current content, which `page_blocks` may
   * not have yet, so the returned callback restores them from those values.
   */
  function removeCoveredSections(
    covered: SerializedFlowSection[],
  ): (() => void) | undefined {
    if (!requirePageWrite()) return undefined
    const removed = covered.flatMap((entry) => {
      const section = findPageSection(entry.id)
      if (!section) return []
      if (section.type !== 'text' && section.type !== 'heading') return []
      const restored: PageSectionEntry =
        section.type === 'heading'
          ? {
              ...section,
              value: entry.value,
              level: (entry.level ?? section.level ?? 2) as HeadingLevel,
            }
          : { ...section, value: entry.value }
      return [{ index: pageSectionIndex(entry.id), section, restored }]
    })
    if (removed.length === 0) return undefined
    const removal = (async () => {
      for (const { section } of removed) await removeSection(section)
    })()
    return () => {
      void removal.then(async () => {
        for (const { index, restored } of removed) {
          if (findPageSection(restored.id)) continue
          await insertPageSection(
            Math.min(index, pageSections.length),
            restored,
          )
        }
        flowRevision += 1
      })
    }
  }

  function saveSection(id: string, html: string): void {
    const timer = sectionSaveTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      sectionSaveTimers.delete(id)
    }
    if (isRichTextEmpty(html) && discardEmptyLastSection(id)) return
    if (collabDoc) {
      flushCollabUpdates()
      return
    }
    void persistSection(id, html)
  }

  async function persistHeadingSection(
    id: string,
    value: string,
  ): Promise<void> {
    if (collabDoc) return
    const section = findPageSection(id)
    if (!section || section.type !== 'heading') return
    if ((section.value ?? '') === value) return
    const saved = await savePageSection({ ...section, value })
    if (saved && headingDrafts.value[id] === value) {
      const next = { ...headingDrafts.value }
      delete next[id]
      headingDrafts.value = next
    }
  }

  function scheduleHeadingSave(id: string, value: string): void {
    headingDrafts.value = { ...headingDrafts.value, [id]: value }
    if (collabDoc) return
    const timer = sectionSaveTimers.get(id)
    if (timer) clearTimeout(timer)
    sectionSaveTimers.set(
      id,
      setTimeout(() => {
        sectionSaveTimers.delete(id)
        persistHeadingSection(id, value)
      }, 600),
    )
  }

  function saveHeadingSection(id: string, value: string): void {
    const timer = sectionSaveTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      sectionSaveTimers.delete(id)
    }
    if (value.trim() === '' && discardEmptyLastSection(id)) return
    if (collabDoc) {
      flushCollabUpdates()
      return
    }
    persistHeadingSection(id, value)
  }

  async function setHeadingLevel(
    section: PageSectionEntry,
    level: HeadingLevel,
  ): Promise<void> {
    if ((section.level ?? 2) === level) return
    await savePageSection({ ...section, level })
  }

  async function removeSection(section: PageSectionEntry): Promise<void> {
    const timer = sectionSaveTimers.get(section.id)
    if (timer) {
      clearTimeout(timer)
      sectionSaveTimers.delete(section.id)
    }
    const drafts = { ...sectionDrafts.value }
    delete drafts[section.id]
    sectionDrafts.value = drafts
    const headingDraftsNext = { ...headingDrafts.value }
    delete headingDraftsNext[section.id]
    headingDrafts.value = headingDraftsNext
    removeRichTextReferences(section.id)
    if (section.type === 'checklist' || section.type === 'view') {
      for (const item of checklistItems) {
        removeRichTextReferences(`checklist:${item.targetId}`)
      }
    }
    if (section.type === 'table') {
      tableCellEdit = null
      tableColumnEditor = null
      tableColumnMenu = null
      tableCellSetup = null
      tableColumnDrag = null
      tableColumnDrop = null
      tableRowDrag = null
      tableRowDragSection = null
      tableRowDrop = null
      stopTableSubscriptions()
    }
    // Never leave the page with zero sections. Clearing the only text section
    // keeps its id stable; any other final section is replaced with the
    // minimum: an empty text section at the same position.
    const isOnlySection =
      pageSections.length === 1 && pageSections[0]?.id === section.id
    if (isOnlySection) {
      if (section.type === 'text') {
        await savePageSection({ ...section, value: '' })
        return
      }
      const inserted = await insertPageSection(0, {
        id: newSectionId(),
        type: 'text',
        value: '',
      })
      if (!inserted) return
    }
    if (await removePageSection(section.id)) {
      // Let flow editors drop the virtual section node instead of leaving its
      // blank block behind.
      flowRevision += 1
    }
  }

  async function removeBlockAtEnd(id: PageSectionKey): Promise<void> {
    const section = findPageSection(id)
    if (!section) return
    const index = pageSectionIndex(id)
    await removeSection(section)
    pushPageHistory({
      undo: async () => {
        const inserted = await insertPageSection(index, section)
        if (!inserted) return
        await tick()
        document
          .querySelector<HTMLElement>(
            `[data-page-block-handle="${CSS.escape(id)}"]`,
          )
          ?.focus({ preventScroll: true })
      },
      redo: async () => {
        const current = findPageSection(id)
        if (current) await removeSection(current)
      },
    })
    // The caret is back in the page text, whose editor has its own history;
    // the next undo there must restore the block, not an earlier edit.
    pendingChecklistIndentHistory = 'undo'
  }

  function confirmRemoveSection(id: PageSectionKey): void {
    if (!requirePageWrite()) return
    const section = findPageSection(id)
    if (!section) return
    if (section.type === 'text' || section.type === 'heading') {
      const currentValue =
        section.type === 'heading'
          ? (headingDrafts.value[section.id] ?? section.value ?? '')
          : (sectionDrafts.value[section.id] ?? section.value ?? '')
      if (currentValue.trim() === '') {
        void removeSection(section)
        return
      }
      requestConfirm({
        title:
          section.type === 'heading' ? 'Remove heading?' : 'Remove section?',
        message:
          section.type === 'heading'
            ? 'The heading text will be removed from the page.'
            : 'The text in this section will be removed from the page.',
        confirmLabel:
          section.type === 'heading' ? 'Remove heading' : 'Remove section',
        action: () => removeSection(section),
      })
      return
    }
    requestConfirm({
      title: `Delete ${pageSectionLabel(section)}?`,
      message:
        'This removes the section from the page layout. The underlying document data is kept.',
      confirmLabel: 'Delete section',
      action: () => removeSection(section),
    })
  }

  function togglePageReorderMode(): void {
    if (!requirePageWrite()) return
    if (pageReorderMode) {
      exitArrangeMode()
      return
    }
    // Arrange mode makes section content inert; close any open inline editor
    // first so it does not stay half-active underneath the layout mode.
    if (checklistEntryEditor) closeChecklistEntryEditor()
    if (tableColumnEditor) closeTableColumnEditor()
    tableColumnMenu = null
    if (tableCellSetup) closeTableCellSetup()
    if (tableCellEdit) finishTableCellEdit(true)
    if (editingProperty) finishPropertyEdit()
    viewSourceEditor = null
    pageReorderMode = true
    arrangeActiveSection =
      focusedSectionKey && isPageSectionKey(focusedSectionKey)
        ? focusedSectionKey
        : (pageSections[0]?.id ?? null)
    arrangeSelection = arrangeActiveSection ? [arrangeActiveSection] : []
  }

  function exitArrangeMode(): void {
    if (!pageReorderMode) return
    pageReorderMode = false
    arrangeActiveSection = null
    arrangeSelection = []
    endPageSectionDrag()
  }

  function noteArrangeTarget(target: EventTarget | null): void {
    if (!pageReorderMode) return
    if (!(target instanceof Element)) return
    const section = target.closest<HTMLElement>('[data-page-section]')
    const key = section?.dataset.pageSection
    if (key && isPageSectionKey(key)) arrangeActiveSection = key
  }

  function sectionKeyFromTarget(target: EventTarget | null): PageSectionKey | null {
    if (!(target instanceof Element)) return null
    const section = target.closest<HTMLElement>('[data-page-section]')
    const key = section?.dataset.pageSection
    return key && isPageSectionKey(key) ? key : null
  }

  function setArrangeSelection(keys: PageSectionKey[]): void {
    const wanted = new Set(keys)
    arrangeSelection = pageSections
      .map((section) => section.id)
      .filter((id) => wanted.has(id))
  }

  function toggleArrangeSelection(key: PageSectionKey): void {
    if (!arrangeSelection.includes(key)) {
      setArrangeSelection([...arrangeSelection, key])
      return
    }
    const remaining = arrangeSelection.filter((id) => id !== key)
    setArrangeSelection(remaining.length > 0 ? remaining : [key])
  }

  function extendArrangeSelection(key: PageSectionKey): void {
    const anchor = arrangeActiveSection ?? key
    const anchorIndex = pageSectionIndex(anchor)
    const keyIndex = pageSectionIndex(key)
    if (anchorIndex < 0 || keyIndex < 0) {
      setArrangeSelection([key])
      return
    }
    const start = Math.min(anchorIndex, keyIndex)
    const end = Math.max(anchorIndex, keyIndex)
    setArrangeSelection(
      pageSections.slice(start, end + 1).map((section) => section.id),
    )
  }

  let arrangeTapStart: {
    key: PageSectionKey
    x: number
    y: number
    time: number
  } | null = null
  let arrangeClickStart: {
    key: PageSectionKey
    x: number
    y: number
    wasSelected: boolean
  } | null = null

  function handleArrangePointerDown(event: PointerEvent): void {
    if (!pageReorderMode) return
    const key = sectionKeyFromTarget(event.target)
    if (!key) return
    if (event.pointerType === 'touch') {
      const target = event.target
      const interactive =
        target instanceof Element &&
        target.closest(
          'button, a, input, textarea, select, [contenteditable="true"]',
        )
      arrangeTapStart = interactive
        ? null
        : {
            key,
            x: event.clientX,
            y: event.clientY,
            time: Date.now(),
          }
      arrangeActiveSection = key
      return
    }
    arrangeTapStart = null
    if (event.metaKey || event.ctrlKey) {
      arrangeClickStart = null
      toggleArrangeSelection(key)
    } else if (event.shiftKey) {
      arrangeClickStart = null
      extendArrangeSelection(key)
    } else {
      // A plain press keeps an existing multi-selection intact so the whole
      // group can be dragged. If the pointer comes up without moving, treat it
      // as a normal click and select just this section.
      const wasSelected = arrangeSelection.includes(key)
      arrangeClickStart = {
        key,
        x: event.clientX,
        y: event.clientY,
        wasSelected,
      }
      if (!wasSelected) setArrangeSelection([key])
    }
    arrangeActiveSection = key
  }

  function handleArrangePointerUp(event: PointerEvent): void {
    const tap = arrangeTapStart
    const click = arrangeClickStart
    arrangeTapStart = null
    arrangeClickStart = null
    if (!pageReorderMode) return
    if (event.pointerType === 'touch') {
      if (!tap) return
      const dx = event.clientX - tap.x
      const dy = event.clientY - tap.y
      if (dx * dx + dy * dy > 64) return
      if (Date.now() - tap.time > 500) return
      toggleArrangeSelection(tap.key)
      arrangeActiveSection = tap.key
      return
    }
    if (!click || pageSectionDrag) return
    const dx = event.clientX - click.x
    const dy = event.clientY - click.y
    if (dx * dx + dy * dy > 64) return
    if (click.wasSelected && arrangeSelection.length > 1) {
      setArrangeSelection([click.key])
    }
  }

  function moveArrangeSelection(offset: -1 | 1): void {
    if (!pageReorderMode) return
    const index = arrangeActiveSection
      ? pageSectionIndex(arrangeActiveSection)
      : -1
    const nextIndex = Math.min(
      Math.max(index + offset, 0),
      Math.max(pageSections.length - 1, 0),
    )
    if (nextIndex === index) return
    const next = pageSections[nextIndex]
    if (!next) return
    arrangeActiveSection = next.id
    setArrangeSelection([next.id])
    void tick().then(() => {
      document
        .querySelector<HTMLElement>(
          `[data-page-block-handle="${CSS.escape(next.id)}"]`,
        )
        ?.focus({ preventScroll: true })
      document
        .querySelector<HTMLElement>(
          `[data-page-section="${CSS.escape(next.id)}"]`,
        )
        ?.scrollIntoView({ block: 'nearest' })
    })
  }

  function arrangeShortcutsBlocked(): boolean {
    return Boolean(
      mobileSidebarOpen ||
        connectionMenuOpen ||
        contextMenu ||
        confirmDialog ||
        settingsOpen ||
        devToolsOpen ||
        trashOpen ||
        editingProperty ||
        viewSourceEditor ||
        checklistEntryEditor ||
        tableColumnEditor ||
        tableCellSetup ||
        tableCellEdit ||
        emojiDrawer.open,
    )
  }

  function beginPageSectionDrag(
    event: DragEvent,
    key: PageSectionKey,
  ): void {
    // The grip and the section both receive dragstart; the first call starts
    // the drag and the second is the same gesture bubbling up.
    if (pageSectionDrag === key) return
    // Preview the section itself, not the grip that started the drag.
    setDragPreview(
      event,
      document.querySelector<HTMLElement>(
        `section[data-page-section="${CSS.escape(key)}"]`,
      ),
    )
    if (!arrangeSelection.includes(key)) setArrangeSelection([key])
    arrangeActiveSection = key
    pageSectionDrag = key
    pageSectionDragKeys = arrangeSelection.includes(key)
      ? arrangeSelection
      : [key]
    pageSectionDrop = null
    beginInternalDrag(event.dataTransfer)
  }

  function endPageSectionDrag(): void {
    pageSectionDrag = null
    pageSectionDragKeys = []
    pageSectionDrop = null
    endInternalDrag()
  }

  function dragOverPageSection(event: DragEvent, index: number): void {
    if (!pageSectionDrag) return
    event.preventDefault()
    event.stopPropagation()
    pageSectionDrop = pageSectionDropAt(index)
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function pageSectionDropAt(index: number): { index: number } | null {
    if (!pageSectionDrag) return null
    const keys = pageSectionDragKeys.length
      ? pageSectionDragKeys
      : [pageSectionDrag]
    return planSectionGroupMove(
      pageSections.map((section) => section.id),
      keys,
      index,
    )
      ? { index }
      : null
  }

  function dragOverPageSectionBody(event: DragEvent, index: number): void {
    if (!pageSectionDrag) return
    event.preventDefault()
    event.stopPropagation()
    pageSectionDrop = pageSectionDropAt(pageSectionDropIndexAt(event, index))
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropPageSectionAt(index: number): void {
    if (!pageSectionDrag) return
    const keys = pageSectionDragKeys.length
      ? pageSectionDragKeys
      : [pageSectionDrag]
    const anchor = pageSectionDrag
    const plan = planSectionGroupMove(
      pageSections.map((section) => section.id),
      keys,
      index,
    )
    endPageSectionDrag()
    if (!plan) return
    void movePageSectionsTo(plan.keys, plan.insertAt, anchor)
  }

  /**
   * Move the planned group one section at a time. Moving down is applied from
   * the last key so the earlier inserts do not shift the later targets.
   */
  async function movePageSectionsTo(
    keys: PageSectionKey[],
    insertAt: number,
    anchor: PageSectionKey,
  ): Promise<void> {
    const targets = keys.map((key, offset) => ({
      key,
      index: insertAt + offset,
    }))
    const firstIndex = Math.min(
      ...keys.map((key) => pageSectionIndex(key)).filter((index) => index >= 0),
    )
    const sequence = insertAt > firstIndex ? targets.reverse() : targets
    for (const target of sequence) {
      const moved = await movePageSectionTo(target.key, target.index)
      if (!moved) return
    }
    await tick()
    document
      .querySelector<HTMLElement>(
        `[data-page-block-handle="${CSS.escape(anchor)}"]`,
      )
      ?.focus({ preventScroll: true })
  }

  function dropPageSection(event: DragEvent, index: number): void {
    if (!pageSectionDrag) return
    event.preventDefault()
    event.stopPropagation()
    dropPageSectionAt(index)
  }

  function dropPageSectionBody(event: DragEvent, index: number): void {
    if (!pageSectionDrag) return
    event.preventDefault()
    event.stopPropagation()
    dropPageSectionAt(pageSectionDropIndexAt(event, index))
  }

  /* The slots below the pointer decide where a dragged block lands, so the
     page-wide handlers only look at the vertical position. */
  function pageSectionDropIndexAtY(clientY: number): number {
    let index = 0
    for (const section of pageSections) {
      const element = document.querySelector<HTMLElement>(
        `section[data-page-section="${CSS.escape(section.id)}"]`,
      )
      if (element) {
        const rect = element.getBoundingClientRect()
        if (clientY < rect.top + rect.height / 2) return index
      }
      index += 1
    }
    return index
  }

  function checklistDropIndexAtY(clientY: number): number | null {
    if (!checklistDragSection) return null
    const section = document.querySelector<HTMLElement>(
      `section[data-page-section="${CSS.escape(checklistDragSection)}"]`,
    )
    const slots = section?.querySelectorAll<HTMLElement>('.check-slot')
    if (!slots || slots.length === 0) return null
    const centers = Array.from(slots, (slot) => {
      const rect = slot.getBoundingClientRect()
      return rect.top + rect.height / 2
    })
    return nearestDropCenter(centers, clientY)
  }

  function handlePageDragOver(event: DragEvent): void {
    if (!pageSectionDrag && !checklistDragKey && !tableRowDrag) return
    if (pageSectionDrag) {
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      pageSectionDrop = pageSectionDropAt(
        pageSectionDropIndexAtY(event.clientY),
      )
      return
    }
    if (checklistDragKey) {
      const index = checklistDropIndexAtY(event.clientY)
      if (index === null) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      checklistDrop = checklistDropAt(index)
      return
    }
    if (tableRowDrag) {
      // A row drag is only valid over its own table. Refusing the drag
      // everywhere else keeps text sections from advertising a drop zone.
      const drop = tableRowDropAtY(event.clientY)
      tableRowDrop = drop
      if (!drop) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    }
  }

  function handlePageDrop(event: DragEvent): void {
    if (pageSectionDrag) {
      event.preventDefault()
      event.stopPropagation()
      dropPageSectionAt(
        pageSectionDrop?.index ?? pageSectionDropIndexAtY(event.clientY),
      )
      return
    }
    if (checklistDragKey && checklistDragSection) {
      const index =
        checklistDrop?.index ?? checklistDropIndexAtY(event.clientY)
      if (index === null) return
      event.preventDefault()
      event.stopPropagation()
      dropChecklistSlot(event, checklistDragSection, index)
      return
    }
    if (tableRowDrag) {
      if (!tableRowDropAtY(event.clientY)) return
      event.preventDefault()
      event.stopPropagation()
      dropTableRowAtY(event.clientY)
    }
  }

  async function movePageSection(
    key: PageSectionKey,
    offset: number,
  ): Promise<void> {
    const index = pageSectionIndex(key)
    const target = index + offset
    if (index < 0 || target < 0 || target >= pageSections.length) return
    await movePageSectionTo(key, target)
    await tick()
    const handle = document.querySelector<HTMLElement>(
      `[data-page-block-handle="${key}"]`,
    )
    handle?.focus()
  }

  function setSection(): void {
    if (!crdt || !snapshot.shape || !selectedSection) return
    if (!requireLocalWrite()) return
    if (!socket || connectionStatus !== 'open') {
      editorError = 'Connect to a document before editing'
      return
    }
    editorError = ''
    const type = snapshot.shape.sections[selectedSection]
    let valueJson: string
    try {
      valueJson = buildValueJson(type)
    } catch (error) {
      editorError = errorText(error)
      return
    }
    try {
      const update = crdt.setSection(selectedSection, valueJson)
      if (update.length > 0) socket.sendUpdate(update)
      refreshSnapshot()
      touchSelectedDocument()
      showNotice(`setSection(${selectedSection}) made a ${update.length} byte update.`)
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function defineShape(): void {
    if (!crdt) return
    if (!requireLocalWrite()) return
    if (!socket || connectionStatus !== 'open') {
      editorError = 'Connect to a document before defining a shape'
      return
    }
    editorError = ''
    const name = shapeName.trim()
    if (name === '') {
      editorError = 'Shape name must not be empty'
      return
    }
    const sections: Record<string, SectionType> = {}
    for (const row of shapeSections) {
      const section = row.name.trim()
      if (section === '') {
        editorError = 'Every section needs a name'
        return
      }
      if (section in sections) {
        editorError = `Duplicate section: ${section}`
        return
      }
      sections[section] = row.type
    }
    try {
      const update = crdt.defineShape(name, JSON.stringify(sections))
      if (update.length > 0) socket.sendUpdate(update)
      refreshSnapshot()
      touchSelectedDocument()
      showNotice(`defineShape(${name}) made a ${update.length} byte update.`)
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function readSectionWasm(): void {
    if (!crdt || !selectedSection) return
    try {
      showNotice(`WASM getSection(${selectedSection}) = ${crdt.getSection(selectedSection)}`)
    } catch (error) {
      editorError = errorText(error)
    }
  }

  async function readSectionServer(): Promise<void> {
    if (!socket || !selectedSection) return
    try {
      const reply = await socket.requestSection(selectedSection)
      showNotice(
        `Server get_section(${selectedSection}) = ${
          reply.present ? JSON.stringify(reply.value) : 'absent'
        }`,
      )
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function takeSnapshot(): void {
    if (!crdt) return
    try {
      rawSnapshot = JSON.stringify(JSON.parse(crdt.snapshot()), null, 2)
      showRawSnapshot = true
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function changeMode(kind: ModeKind): void {
    if (!selectedId) return
    if (kind === 'sections' && parseSections(sectionNames).length === 0) {
      editorError = 'Enter at least one section name for a section subscription'
      return
    }
    void connectDocument(selectedId, kind)
  }

  function stopReferenceResolvers(bumpEpoch = false): void {
    if (bumpEpoch) referenceEpoch += 1
    for (const resolver of resolvers.values()) resolver.close()
    resolvers.clear()
    references = []
  }

  function syncReferences(): void {
    if (!snapshot.shape) {
      stopReferenceResolvers()
      return
    }
    const found = new Map<
      string,
      {
        sourceSection: string
        sourceIndex: number | null
        targetId: string
        sections: string[]
        property: string | null
      }
    >()
    const add = (
      sourceSection: string,
      sourceIndex: number | null,
      value: ReferenceAnnotation,
    ) => {
      const key = referenceKey(sourceSection, sourceIndex, value)
      if (found.has(key)) return
      found.set(key, {
        sourceSection,
        sourceIndex,
        targetId: value.$ref,
        sections: referenceSections(value),
        property: value.property ?? null,
      })
    }
    for (const [sourceSection, type] of Object.entries(snapshot.shape.sections)) {
      const value = snapshot.sections[sourceSection]
      if (type === 'reference' && isReferenceAnnotation(value)) {
        add(sourceSection, null, value)
        continue
      }
      if (!Array.isArray(value)) continue
      value.forEach((entry, index) => {
        if (isReferenceAnnotation(entry)) add(sourceSection, index, entry)
      })
    }

    for (const [key, resolver] of resolvers) {
      if (!found.has(key)) {
        resolver.close()
        resolvers.delete(key)
      }
    }

    // FR-CHECK-030: entries re-keyed by an insert, removal, or reorder keep
    // the values they already resolved.
    const moved = movedReferences(references, found)

    const next: ReferenceState[] = []
    const pending: ReferenceState[] = []
    for (const [key, info] of found) {
      let state = references.find((item) => item.key === key)
      if (!state || state.redacted) {
        const existing = resolvers.get(key)
        if (existing) {
          existing.close()
          resolvers.delete(key)
        }
        const targetId = tryDocumentId(info.targetId)
        if (!targetId) continue
        state = {
          key,
          sourceSection: info.sourceSection,
          sourceIndex: info.sourceIndex,
          targetId,
          sections: info.sections,
          property: info.property,
          status: 'connecting',
        }
        const carried = moved.get(referenceIdentity(state))
        if (carried) {
          state.value = carried.value
          state.values = carried.values
          state.present = carried.present
        }
        pending.push(state)
      }
      next.push(state)
    }
    references = next
    for (const state of pending) startReferenceResolver(state)
  }

  function patchReference(key: string, patch: Partial<ReferenceState>): void {
    references = references.map((item) =>
      item.key === key ? { ...item, ...patch } : item,
    )
  }

  function startReferenceResolver(state: ReferenceState): void {
    const epoch = referenceEpoch
    const key = state.key
    const targetId = state.targetId
    const checklistParent =
      state.sourceSection === 'checklist' &&
      checklistRefs.some((entry) => entry.annotation.$ref === targetId)
        ? (selectedId ?? undefined)
        : undefined
    if (!canReadReference(targetId, checklistParent)) {
      // A target missing from the local snapshot may be readable; resolve it
      // on demand and retry once the metadata arrives. A known denial stays
      // redacted.
      if (!deniedReferenceIds[targetId] && networkOnline) {
        ensureReferenceMetadata(targetId)
      }
      state.status = 'error'
      state.error = REDACTED_REASON
      state.present = false
      state.redacted = true
      return
    }
    const sections = state.property ? ['properties'] : state.sections
    const subscription: SubscriptionMode =
      sections.length > 0
        ? { kind: 'sections', sections }
        : { kind: 'document' }
    let targetDocument: WasmCrdtDocument | null = null

    const resolver = new DocumentSocket(targetId, subscription, {
      canWrite: () => false,
      onStatus(status) {
        if (epoch !== referenceEpoch) return
        if (status === 'error') patchReference(key, { status: 'error' })
        else if (status === 'closed') patchReference(key, { status: 'closed' })
      },
      onSubscribed() {
        if (epoch !== referenceEpoch) return
        patchReference(key, { status: 'live' })
      },
      onInitial(bytes) {
        if (epoch !== referenceEpoch || sections.length > 0 || state.property) {
          return
        }
        try {
          targetDocument = new WasmCrdtDocument()
          targetDocument.loadSnapshot(bytes)
          patchReference(key, {
            value: parseSnapshot(targetDocument),
            present: true,
            status: 'live',
            redacted: false,
          })
        } catch (error) {
          patchReference(key, { status: 'error', error: errorText(error) })
        }
      },
      onUpdate(bytes) {
        if (
          epoch !== referenceEpoch ||
          sections.length > 0 ||
          state.property ||
          !targetDocument
        ) {
          return
        }
        try {
          targetDocument.applyUpdate(bytes)
          patchReference(key, { value: parseSnapshot(targetDocument) })
        } catch (error) {
          patchReference(key, { status: 'error', error: errorText(error) })
        }
      },
      onSectionEvent(event) {
        if (epoch !== referenceEpoch) return
        if (sections.length === 0 || !sections.includes(event.section)) return
        if (state.property) {
          const properties =
            event.present &&
            event.value &&
            typeof event.value === 'object' &&
            !Array.isArray(event.value)
              ? (event.value as Record<string, unknown>)
              : {}
          patchReference(key, {
            present: propertyValueAtPath(properties, state.property) !== undefined,
            value: propertyPathLabel(properties, state.property),
            eventId: event.id,
            status: 'live',
            error: undefined,
            redacted: false,
          })
          return
        }
        if (sections.length === 1) {
          patchReference(key, {
            present: event.present,
            value: event.present ? event.value : undefined,
            eventId: event.id,
            status: 'live',
            error: undefined,
            redacted: false,
          })
          return
        }
        const current = references.find((item) => item.key === key)
        const values = { ...(current?.values ?? {}) }
        if (event.present) values[event.section] = event.value
        else delete values[event.section]
        patchReference(key, {
          values,
          eventId: event.id,
          status: 'live',
          error: undefined,
          redacted: false,
        })
      },
      onError(message) {
        if (epoch !== referenceEpoch) return
        if (/forbidden|not found/i.test(message)) {
          const current = resolvers.get(key)
          if (current) {
            current.close()
            resolvers.delete(key)
          }
          patchReference(key, {
            status: 'error',
            error: REDACTED_REASON,
            present: false,
            redacted: true,
          })
          return
        }
        patchReference(key, { status: 'error', error: message })
      },
    })
    resolvers.set(key, resolver)
    resolver.connect()
  }

  async function fetchAllPages(
    properties: Record<string, string>,
    trashed = false,
    requireComplete = false,
  ): Promise<DocumentSummary[]> {
    const pages: DocumentSummary[] = []
    // Cleanup must never prune based on a truncated list, so it asks for a much
    // higher bound and skips pruning when the workspace exceeds it.
    const maxPages = requireComplete ? 1000 : 20
    let cursor: DocumentId | null = null
    for (let page = 0; page < maxPages; page += 1) {
      const result = await workspace.listDocuments(
        properties,
        cursor,
        100,
        trashed,
      )
      pages.push(...result.items)
      if (!result.next_cursor) return pages
      cursor = tryDocumentId(result.next_cursor)
      if (!cursor) {
        if (requireComplete) throw new Error('Invalid document cursor')
        break
      }
    }
    if (requireComplete) {
      throw new Error('Workspace document list is too large to prune safely')
    }
    return pages
  }

  async function loadAllPagesIntoState(): Promise<DocumentSummary[]> {
    try {
      const all = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
      documents = all
      documentsSyncedAt = Date.now()
      // WorkspaceClient switches to the local adapter (and flips
      // `networkOnline`) when the remote list fails, so only a still-online
      // result is a complete server snapshot.
      documentsComplete = networkOnline
      // A local fallback may have returned only the offline subset; never
      // overwrite the full cache with it.
      if (documentsComplete) cacheJson('documents', all)
      if (documentsComplete) syncPageTitles(all)
      rebuildAccessControl()
      if (offlineCacheConfigured || offlineDocumentIds.length > 0) {
        persistOfflineAccess()
      }
      return all
    } catch (error) {
      if (!isNetworkError(error)) throw error
      const cached = readJsonArray<DocumentSummary>('documents')
      if (cached.length === 0) {
        throw new Error('The workspace has not been cached for offline use yet.')
      }
      // Restore the saved authorization snapshot first so filtering uses the
      // relations and metadata captured for the offline set.
      applyOfflineAccessContext()
      documents = filterReadableDocuments(offlineFilteredDocuments(cached))
      documentsSyncedAt = Date.now()
      documentsComplete = false
      rebuildAccessControl()
      return documents
    }
  }

  /**
   * Reuse the documents already in memory; only hit the list endpoint when the
   * caller asks for fresh data or the cache is older than a short window. This
   * keeps routine tree re-resolves (each local mutation) off the network.
   */
  async function syncDocuments(force = false): Promise<DocumentSummary[]> {
    if (
      !force &&
      documents.length > 0 &&
      Date.now() - documentsSyncedAt < 30_000
    ) {
      return documents
    }
    if (documentsSyncPromise) return documentsSyncPromise
    documentsSyncPromise = loadAllPagesIntoState().finally(() => {
      documentsSyncPromise = null
    })
    return documentsSyncPromise
  }

  async function ensureIndexDocument(): Promise<{
    id: string
    created: boolean
    pageCount: number
  }> {
    try {
      const info = await ensureIndexDocumentOnline()
      cacheJson('indexId', info.id)
      return info
    } catch (error) {
      if (!isNetworkError(error)) throw error
      const cached = readJson<string | null>('indexId', null)
      if (!cached) {
        throw new Error('The workspace has not been cached for offline use yet.')
      }
      return {
        id: cached,
        created: false,
        pageCount: readJsonArray<DocumentSummary>('documents').length,
      }
    }
  }

  async function ensureIndexDocumentOnline(): Promise<{
    id: string
    created: boolean
    pageCount: number
  }> {
    const existing = await fetchAllPages({
      content_type: INDEX_CONTENT_TYPE,
    })
    if (existing.length > 0) {
      const primary = existing[0]
      pageTitles = { ...pageTitles, [primary.id]: 'planrs' }
      return { id: primary.id, created: false, pageCount: 0 }
    }

    // The local core seeds from cached page metadata, not the index document,
    // so an offline list never returns the index. Reuse the cached id instead
    // of trying to create a new index without a connection.
    const cachedIndex = readJson<string | null>('indexId', null)
    if (cachedIndex && !networkOnline) {
      pageTitles = {
        ...pageTitles,
        [cachedIndex]: readJson<string>('indexTitle', 'planrs'),
      }
      return {
        id: cachedIndex,
        created: false,
        pageCount: readJsonArray<DocumentSummary>('documents').length,
      }
    }

    const pages = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
    let index: DocumentSummary
    try {
      index = await workspace.createDocument({ content_type: INDEX_CONTENT_TYPE })
    } catch (error) {
      // A concurrent tab may have created the single workspace index first.
      const retry = await fetchAllPages({ content_type: INDEX_CONTENT_TYPE })
      if (retry.length === 0) throw error
      const primary = retry[0]
      pageTitles = { ...pageTitles, [primary.id]: 'planrs' }
      return { id: primary.id, created: false, pageCount: 0 }
    }

    await withPageSocket(
      index.id,
      (document, pageSocket) => {
      const shapeUpdate = document.defineShape(
        'workspace-index',
        JSON.stringify(INDEX_TEMPLATE_SECTIONS),
      )
      if (shapeUpdate.length > 0) pageSocket.sendUpdate(shapeUpdate)
      writeTemplateSection(document, pageSocket, 'title', 'planrs')
      writeTemplateSection(document, pageSocket, 'tree', DEFAULT_INDEX_TREE_TEXT)
      writeTemplateSection(document, pageSocket, 'scratch', '')
      },
      'tree',
    )
    pageTitles = { ...pageTitles, [index.id]: 'planrs' }
    return { id: index.id, created: true, pageCount: pages.length }
  }

  async function connectIndex(id: DocumentId): Promise<void> {
    if (indexResolveTimer) {
      clearTimeout(indexResolveTimer)
      indexResolveTimer = null
    }
    indexSocket?.close()
    indexSocket = null
    indexDocument = null
    indexSnapshot = null
    indexReady = false
    indexError = ''
    indexStatus = 'connecting'
    indexId = id

    const metadataSocket = new DocumentSocket(id, { kind: 'stream' }, {
      canWrite: () => isAdmin,
      onStatus(status, detail) {
        indexStatus = status
        if (status === 'error' && detail) indexError = detail
        if (status === 'open') {
          networkOnline = true
          void flushQueuedProperties()
        }
      },
      onError(message) {
        indexError = message
      },
      onUpdate(update) {
        if (indexSocket !== metadataSocket || !indexDocument) return
        try {
          indexDocument.applyUpdate(update)
          if (refreshIndexSnapshot()) scheduleResolveTree()
        } catch (error) {
          indexError = errorText(error)
        }
      },
    })
    indexSocket = metadataSocket
    metadataSocket.connect()

    try {
      const initial = await metadataSocket.waitForInitial(30_000)
      if (indexSocket !== metadataSocket) return
      const document = new WasmCrdtDocument()
      document.loadSnapshot(initial)
      indexDocument = document
      refreshIndexSnapshot()
      await resolvePageTree(true)
    } catch (error) {
      if (indexSocket !== metadataSocket) return
      const cachedTree = readJson<IndexTree | null>('indexTree', null)
      if (cachedTree && cachedTree.nodes.length > 0) {
        indexTitle = readJson<string>('indexTitle', 'planrs')
        indexTree = cachedTree
        indexTreeDraft.value = JSON.stringify(cachedTree, null, 2)
        indexReady = true
        treeError = ''
        indexError = ''
        await resolvePageTree(true)
        return
      }
      indexError = errorText(error)
    }
  }

  function refreshIndexSnapshot(): boolean {
    if (!indexDocument) return false
    try {
      indexSnapshot = parseSnapshot(indexDocument)
    } catch (error) {
      indexError = errorText(error)
      return false
    }
    indexTitle =
      typeof indexSnapshot.sections.title === 'string' &&
      indexSnapshot.sections.title.trim() !== ''
        ? indexSnapshot.sections.title
        : 'planrs'
    const raw =
      typeof indexSnapshot.sections.tree === 'string'
        ? indexSnapshot.sections.tree
        : ''
    if (raw.trim() === '') {
      indexReady = false
      indexTree = { nodes: [] }
      indexTreeDraft.value = ''
      lastIndexStructure = ''
      treeError = 'The page index has no tree.'
      return false
    }
    try {
      const tree = parseIndexTree(raw)
      const structure = treeStructureKey(tree.nodes)
      const changed = structure !== lastIndexStructure
      lastIndexStructure = structure
      indexTree = tree
      indexTreeDraft.value = JSON.stringify(tree, null, 2)
      treeError = ''
      indexReady = true
      if (!changed && pageTree.length > 0) {
        pageTree = renameResolvedFolders(tree.nodes, pageTree)
      }
      return changed
    } catch (error) {
      indexReady = false
      indexTree = { nodes: [] }
      lastIndexStructure = ''
      treeError = errorText(error)
      return false
    }
  }

  function scheduleResolveTree(): void {
    if (indexResolveTimer) clearTimeout(indexResolveTimer)
    indexResolveTimer = setTimeout(() => {
      indexResolveTimer = null
      void resolvePageTree()
    }, 120)
  }

  function closeSelectedPage(): void {
    destroyCollaboration()
    const closedId = selectedId
    socket?.close()
    socket = null
    connectToken += 1
    if (closedId && offlinePolicyFor(closedId) === 'excluded') {
      void forgetSyncedDocument(closedId)
    }
    selectedId = null
    focusedSectionKey = null
    pageReorderMode = false
    arrangeActiveSection = null
    pendingChecklistReorderFocus = null
    endChecklistDrag()
    crdt = null
    initialLoaded = false
    pageActivity = null
    pageCanWrite = true
    snapshot = { shape: null, sections: {}, properties: {}, blocks: null }
    titleDraft.value = ''
    watchedSections = {}
    sectionDrafts.value = {}
    headingDrafts.value = {}
    propertyDrafts.value = {}
    if (propertyBlurTimer) {
      clearTimeout(propertyBlurTimer)
      propertyBlurTimer = null
    }
    editingProperty = null
    propertyNameDraft = ''
    propertyRenamePending = null
    newPropertyName = ''
    newPropertyValue = ''
    newPropertyType = 'string'
    closeChecklistEntryEditor()
    checklistMigrationPage = null
    checklistDraft = null
    pendingChecklistFocus = null
    stopReferenceValueSubscriptions()
    stopReferenceResolvers(true)
    for (const id of [...viewTableSockets.keys()]) stopViewTable(id)
    stopTableSubscriptions()
    viewSourceEditor = null
  }

  async function cleanupOrphanedPages(
    resolved: Set<string>,
    all?: DocumentSummary[],
  ): Promise<void> {
    if (!isAdmin) return
    if (!networkOnline) return
    if (!indexReady || indexTree.nodes.length === 0) return
    if (orphanRunning) return
    orphanRunning = true
    try {
      const pages =
        all ?? (await fetchAllPages({ content_type: PAGE_CONTENT_TYPE }))
      const orphans = pages.filter(
        (page) =>
          !resolved.has(page.id) &&
          typeof page.properties.parent !== 'string',
      )
      if (orphans.length === 0) {
        orphanStatus = 'No orphaned pages.'
        return
      }
      const deleted: DocumentId[] = []
      for (const page of orphans) {
        try {
          await workspace.deleteDocument(page.id)
          deleted.push(page.id)
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) {
            orphanStatus = `Could not move ${page.id} to trash: ${errorText(error)}`
          }
        }
      }
      if (deleted.length === 0) return
      const deletedSet = new Set(deleted)
      documents = documents.filter((document) => !deletedSet.has(document.id))
      selectedPageIds = selectedPageIds.filter(
        (id) => !deletedSet.has(id),
      )
      if (selectedPageIds.length === 0) selectionAnchorId = null
      if (selectedId && deletedSet.has(selectedId)) {
        closeSelectedPage()
      }
      orphanStatus = `Moved ${deleted.length} orphaned page${
        deleted.length === 1 ? '' : 's'
      } to trash.`
      showNotice(orphanStatus)
      void loadTrash()
    } catch (error) {
      treeError = errorText(error)
    } finally {
      orphanRunning = false
    }
  }

  async function resolvePageTree(refetch = false): Promise<void> {
    if (!indexReady || indexTree.nodes.length === 0) {
      pageTree = []
      pageFolderMap = {}
      resolvedPageIds = []
      return
    }
    const token = ++treeResolveToken
    treeResolving = true
    treeError = ''
    try {
      const all = await syncDocuments(refetch)
      if (token !== treeResolveToken) return
      const { folders, folderMap, resolvedPageIds: resolved } =
        resolveFolderTree(indexTree.nodes, all)
      pageTree = folders
      pageFolderMap = folderMap
      resolvedPageIds = resolved
      if (token !== treeResolveToken) return
      if (!initialRouteDone) {
        initialRouteDone = true
        const route = pendingRoute
        pendingRoute = null
        if (await applyRoute(route)) {
          const hash = currentRouteHash()
          if (location.hash !== hash) {
            window.history.replaceState(null, '', hash)
          }
          lastAppliedHash = hash
          if (!settingsOpen) cacheRoute(hash)
          return
        }
      }
      if (!profileUserId && !findFolderById(folders, selectedFolderId)) {
        selectedFolderId = firstFolderWithFilter(folders)?.id ?? null
      }
      if (!selectedId && !profileUserId) {
        const first = firstPageInTree(folders)
        if (first) {
          selectedFolderId = folderMap[first.id] ?? selectedFolderId
          await selectPage(first.id)
        }
      }
    } catch (error) {
      if (token === treeResolveToken) treeError = errorText(error)
    } finally {
      if (token === treeResolveToken) treeResolving = false
    }
  }

  async function saveTree(tree: IndexTree): Promise<boolean> {
    if (!indexDocument || !indexSocket) {
      indexError = 'The page index is not connected'
      return false
    }
    try {
      const text = JSON.stringify(tree, null, 2)
      const validated = parseIndexTree(text)
      if (sameValue(validated, indexTree)) return true
      const update = indexDocument.setSection(
        'tree',
        JSON.stringify(JSON.stringify(validated, null, 2)),
      )
      if (update.length > 0) indexSocket.sendUpdate(update)
      const changed = refreshIndexSnapshot()
      if (changed) await resolvePageTree()
      return true
    } catch (error) {
      treeError = errorText(error)
      return false
    }
  }

  function saveIndexTree(): void {
    try {
      const tree = parseIndexTree(indexTreeDraft.value)
      void saveTree(tree).then((ok) => {
        if (ok) showNotice('Page index saved.')
      })
    } catch (error) {
      treeError = errorText(error)
    }
  }

  function toggleSidebarFolder(folderId: string): void {
    sidebarCollapsedFolders = sidebarCollapsedFolders.includes(folderId)
      ? sidebarCollapsedFolders.filter((id) => id !== folderId)
      : [...sidebarCollapsedFolders, folderId]
    cacheJson('sidebarCollapsedFolders', sidebarCollapsedFolders)
  }

  function expandSidebarFolderPath(folderId: string | null | undefined): void {
    if (!folderId) return
    const trail = folderTrail(pageTree, folderId)
    if (trail.length === 0) return
    const collapsed = new Set(
      trail
        .map((folder) => folder.id)
        .filter((id) => sidebarCollapsedFolders.includes(id)),
    )
    if (collapsed.size === 0) return
    sidebarCollapsedFolders = sidebarCollapsedFolders.filter(
      (id) => !collapsed.has(id),
    )
    cacheJson('sidebarCollapsedFolders', sidebarCollapsedFolders)
  }

  function startCreateFolder(parentId: string): void {
    expandSidebarFolderPath(parentId === 'root' ? null : parentId)
    creatingFolderParentId = parentId
    renamingFolderId = null
    renamingPageId = null
    contextMenu = null
  }

  function cancelFolderEdit(): void {
    creatingFolderParentId = null
    renamingFolderId = null
  }

  async function createFolder(
    parentId: string,
    draftName: string,
  ): Promise<void> {
    const name = draftName.trim()
    if (name === '') return
    const tree = cloneTree(indexTree)
    let parentNode: IndexNode | null = null
    if (parentId !== 'root') {
      parentNode = findNodeAtPath(tree.nodes, parentId)
      if (!parentNode) return
    }
    const key = nextFolderKey(parentNode?.filter ?? {})
    const node: IndexNode = {
      name,
      icon: '📁',
      filter: { folder: key },
      children: [],
    }
    let newPath: string
    if (parentNode) {
      parentNode.children = [...(parentNode.children ?? []), node]
      newPath = `${parentId}.${parentNode.children.length - 1}`
    } else {
      tree.nodes.push(node)
      newPath = String(tree.nodes.length - 1)
    }
    creatingFolderParentId = null
    const saved = await saveTree(tree)
    if (!saved) return
    selectedFolderId = newPath
    pushRoute(selectedId, newPath)
    showNotice(`Folder "${name}" created.`)
  }

  function startFolderRename(folder: ResolvedFolder): void {
    renamingFolderId = folder.id
    creatingFolderParentId = null
    renamingPageId = null
    contextMenu = null
  }

  async function saveFolderRename(draftName: string): Promise<void> {
    if (!renamingFolderId) return
    const name = draftName.trim()
    if (name === '') return
    const tree = cloneTree(indexTree)
    const node = findNodeAtPath(tree.nodes, renamingFolderId)
    renamingFolderId = null
    if (!node || node.name === name) return
    node.name = name
    const saved = await saveTree(tree)
    if (saved) showNotice(`Folder renamed to "${name}".`)
  }

  function startPageRename(id: DocumentId): void {
    renamingPageId = id
    renamingFolderId = null
    creatingFolderParentId = null
    contextMenu = null
  }

  function cancelPageRename(): void {
    renamingPageId = null
  }

  async function savePageRename(draftTitle: string): Promise<void> {
    if (!renamingPageId) return
    const id = renamingPageId
    renamingPageId = null
    await renamePage(id, draftTitle)
  }

  async function renamePage(id: DocumentId, title: string): Promise<void> {
    if (!requireLocalWrite(id)) return
    const stored = documents.find((document) => document.id === id)
      ?.properties.title
    if (typeof stored === 'string' && stored === title) return
    const previous = pageTitles[id] ?? '📄 Untitled'
    const optimistic = title.trim() || '📄 Untitled'
    pageTitles = { ...pageTitles, [id]: optimistic }
    if (id === selectedId && !titleEditing) titleDraft.value = title
    pendingPageRenames.set(id, previous)
    try {
      await withDocumentSocket(
        id,
        (document, pageSocket) => {
          const update = document.setProperty('title', JSON.stringify(title))
          if (update.length > 0) pageSocket.sendUpdate(update)
        },
        'properties',
      )
      pendingPageRenames.delete(id)
    } catch (error) {
      pendingPageRenames.delete(id)
      pageTitles = { ...pageTitles, [id]: previous }
      editorError = errorText(error)
    }
  }

  function newPageInFolder(folderId: string): void {
    const folder = findFolderById(pageTree, folderId)
    if (folder) void newPage(folder)
  }

  function openContextMenu(event: MouseEvent, target: ContextTarget): void {
    event.preventDefault()
    event.stopPropagation()
    if (isGuest) return
    if (target.kind === 'root' && !indexReady) return
    if (
      target.kind === 'folder' &&
      !findFolderById(pageTree, target.folderId)
    ) {
      return
    }
    const width = 220
    const height =
      target.kind === 'page'
        ? 300
        : target.kind === 'offline-page'
          ? 180
          : target.kind === 'folder'
            ? 190
            : 130
    // Keyboard activation reports client coordinates as 0; anchor the menu to
    // the triggering control instead.
    const rect =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget.getBoundingClientRect()
        : null
    const x = event.clientX > 0 ? event.clientX : (rect?.left ?? 8)
    const y = event.clientY > 0 ? event.clientY : (rect?.bottom ?? 8)
    contextMenu = {
      x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
      target,
    }
  }

  function closeContextMenu(): void {
    contextMenu = null
  }

  function requestConfirm(options: ConfirmOptions): void {
    confirmDialog = options
    confirmBusy = false
  }

  function closeConfirm(): void {
    if (confirmBusy) return
    confirmDialog = null
  }

  async function runConfirm(): Promise<void> {
    if (!confirmDialog || confirmBusy) return
    const dialog = confirmDialog
    confirmBusy = true
    try {
      await dialog.action()
    } catch (error) {
      editorError = errorText(error)
    } finally {
      confirmBusy = false
      confirmDialog = null
    }
  }

  function confirmTrashPage(id: DocumentId): void {
    requestConfirm({
      title: 'Move page to trash?',
      message: `"${pageTitle(id)}" will be moved to Trash. Trashed pages are permanently deleted after 30 days.`,
      confirmLabel: 'Move to trash',
      action: () => trashPageById(id),
    })
  }

  function confirmTrashPages(ids: DocumentId[]): void {
    const unique = [...new Set(ids)]
    if (unique.length === 0) return
    requestConfirm({
      title: `Move ${unique.length} page${
        unique.length === 1 ? '' : 's'
      } to trash?`,
      message:
        'The selected pages will be moved to Trash. Trashed pages are permanently deleted after 30 days.',
      confirmLabel: 'Move to trash',
      action: () => trashPagesByIds(unique),
    })
  }

  function confirmDeleteFolder(folder: ResolvedFolder): void {
    if (!folder.id.includes('.') && indexTree.nodes.length === 1) {
      editorError = 'At least one folder is required'
      return
    }
    requestConfirm({
      title: `Delete folder "${folder.name}"?`,
      message:
        'Its sub-folders will be removed too. Pages that no longer match any folder will be moved to Trash.',
      confirmLabel: 'Delete folder',
      action: () => deleteFolder(folder),
    })
  }

  function confirmDeleteFolders(folderIds: string[]): void {
    const ids = topLevelFolderIds(folderIds)
    if (ids.length === 0) return
    const roots = ids.filter((id) => !id.includes('.'))
    if (roots.length === indexTree.nodes.length) {
      editorError = 'At least one folder is required'
      return
    }
    requestConfirm({
      title: `Delete ${ids.length} folder${
        ids.length === 1 ? '' : 's'
      }?`,
      message:
        'Their sub-folders will be removed too. Pages that no longer match any folder will be moved to Trash.',
      confirmLabel: 'Delete folders',
      action: () => deleteFolders(ids),
    })
  }

  function confirmDeleteSelection(): void {
    const pages = [...selectedPageIds]
    const folders = topLevelFolderIds(selectedFolderIds)
    if (pages.length === 0 && folders.length === 0) return
    const roots = folders.filter((id) => !id.includes('.'))
    if (
      folders.length > 0 &&
      roots.length === indexTree.nodes.length
    ) {
      editorError = 'At least one folder is required'
      return
    }
    const parts: string[] = []
    if (pages.length > 0) {
      parts.push(`${pages.length} page${pages.length === 1 ? '' : 's'}`)
    }
    if (folders.length > 0) {
      parts.push(
        `${folders.length} folder${folders.length === 1 ? '' : 's'}`,
      )
    }
    requestConfirm({
      title:
        folders.length > 0
          ? 'Delete selected items?'
          : `Move ${parts.join(' and ')} to trash?`,
      message:
        folders.length > 0
          ? `${parts.join(
              ' and ',
            )} will be removed. Pages inside deleted folders will move to Trash.`
          : `${parts.join(
              ' and ',
            )} will be moved to Trash. Trashed pages are permanently deleted after 30 days.`,
      confirmLabel: folders.length > 0 ? 'Delete' : 'Move to trash',
      action: async () => {
        if (pages.length > 0) await deletePageIds(pages)
        if (folders.length > 0) await deleteFolders(folders)
      },
    })
  }

  /**
   * Folder keys covered by removed subtrees, minus any key still present in
   * the saved tree. Duplicated filters elsewhere in the tree keep their key.
   */

  /**
   * Remove server relation rows and local relation caches for folders that no
   * longer exist. Best-effort: a failed request never blocks the deletion.
   */
  async function cleanupRemovedFolderRelations(
    keys: FolderKey[],
  ): Promise<void> {
    for (const key of keys) forgetObjectRelationsCache('folder', key)
    if (keys.length === 0 || !isAdmin || !networkOnline) return
    for (const key of keys) {
      try {
        const relations = await workspace.objectRelations('folder', key)
        for (const relation of relations) {
          try {
            await workspace.deleteRelation(
              relation.subject_id,
              'folder',
              key,
            )
          } catch {
            // A stale relation row must not block the folder deletion.
          }
        }
      } catch {
        // Offline or already gone; the local cache was cleared above.
      }
      // objectRelations() re-caches the snapshot it just fetched.
      forgetObjectRelationsCache('folder', key)
    }
  }

  async function deleteFolder(folder: ResolvedFolder): Promise<void> {
    const isOnlyRoot =
      !folder.id.includes('.') && indexTree.nodes.length === 1
    if (isOnlyRoot) {
      editorError = 'At least one folder is required'
      return
    }
    const tree = cloneTree(indexTree)
    const removed = removeNodeAtPath(tree.nodes, folder.id)
    if (!removed) return
    const removedKeys = removedFolderKeys([removed], tree)
    const saved = await saveTree(tree)
    if (saved) {
      showNotice(`Folder "${folder.name}" deleted.`)
      await cleanupOrphanedPages(new Set(resolvedPageIds))
      void cleanupRemovedFolderRelations(removedKeys)
    }
  }

  async function deleteFolders(folderIds: string[]): Promise<void> {
    const ids = topLevelFolderIds(folderIds)
    if (ids.length === 0) return
    const tree = cloneTree(indexTree)
    const removed: IndexNode[] = []
    for (const id of sortPathsDescending(ids)) {
      const node = removeNodeAtPath(tree.nodes, id)
      if (node) removed.push(node)
    }
    const removedKeys = removedFolderKeys(removed, tree)
    selectedFolderIds = []
    folderSelectionAnchorId = null
    const saved = await saveTree(tree)
    if (saved) {
      showNotice(
        `Deleted ${ids.length} folder${
          ids.length === 1 ? '' : 's'
        }. Pages inside may have moved to Trash.`,
      )
      await cleanupOrphanedPages(new Set(resolvedPageIds))
      void cleanupRemovedFolderRelations(removedKeys)
    }
  }

  async function movePagesToFolder(
    pageIds: DocumentId[],
    target: ResolvedFolder,
  ): Promise<void> {
    if (pageIds.length === 0 || Object.keys(target.filter).length === 0) return
    bulkBusy = true
    editorError = ''
    try {
      for (const pageId of pageIds) {
        const sourceFilter =
          findFolderById(pageTree, pageFolderMap[pageId] ?? '')?.filter ?? {}
        const updates: Record<string, unknown> = {}
        for (const key of Object.keys(sourceFilter)) {
          if (!(key in target.filter)) updates[key] = null
        }
        Object.assign(updates, target.filter)
        await updateDocumentProperties(pageId, updates)
      }
      selectedFolderId = target.id
      selectedPageIds = []
      selectionAnchorId = null
      await resolvePageTree()
      showNotice(
        `Moved ${pageIds.length} page${
          pageIds.length === 1 ? '' : 's'
        } to ${target.name}.`,
      )
    } catch (error) {
      editorError = errorText(error)
    } finally {
      bulkBusy = false
    }
  }

  async function moveFoldersToFolder(
    folderIds: string[],
    targetId: string,
  ): Promise<void> {
    const ids = topLevelFolderIds(folderIds)
    if (ids.length === 0) return
    if (
      ids.some(
        (id) => targetId === id || targetId.startsWith(`${id}.`),
      )
    ) {
      return
    }
    const tree = cloneTree(indexTree)
    const targetNode = findNodeAtPath(tree.nodes, targetId)
    if (!targetNode) return
    targetNode.children = targetNode.children ?? []
    for (const id of sortPathsDescending(ids)) {
      const sourceFound = findParentNode(tree.nodes, id)
      if (!sourceFound) continue
      const sourceNode = sourceFound.parentArray.splice(
        sourceFound.index,
        1,
      )[0]
      if (sourceNode) targetNode.children.push(sourceNode)
    }
    selectedFolderIds = []
    folderSelectionAnchorId = null
    const saved = await saveTree(tree)
    if (saved) {
      showNotice(
        `Moved ${ids.length} folder${ids.length === 1 ? '' : 's'}.`,
      )
    }
  }

  async function moveFoldersToRoot(folderIds: string[]): Promise<void> {
    const ids = topLevelFolderIds(folderIds)
    if (ids.length === 0) return
    const tree = cloneTree(indexTree)
    let moved = 0
    for (const id of sortPathsDescending(ids)) {
      const found = findParentNode(tree.nodes, id)
      if (!found || found.parentArray === tree.nodes) continue
      const sourceNode = found.parentArray.splice(found.index, 1)[0]
      if (!sourceNode) continue
      tree.nodes.push(sourceNode)
      moved += 1
    }
    if (moved === 0) return
    selectedFolderIds = []
    folderSelectionAnchorId = null
    const saved = await saveTree(tree)
    if (saved) {
      showNotice(
        `Moved ${moved} folder${moved === 1 ? '' : 's'} to the top level.`,
      )
    }
  }

  function beginPageDrag(event: DragEvent, pageId: DocumentId): void {
    if (isGuest) return
    // Dragging must not select the row it starts from; it only reuses an
    // existing selection when the pressed page is already part of it.
    const ids = sidebarDragIds(selectedPageIds, pageId)
    dragging = { kind: 'pages', ids }
    dropTargetId = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(
        'text/plain',
        JSON.stringify({ kind: 'pages', ids }),
      )
    }
  }

  function beginFolderDrag(event: DragEvent, folderId: string): void {
    if (isGuest) return
    // Dragging must not select the row it starts from; it only reuses an
    // existing selection when the pressed folder is already part of it.
    const ids = sidebarDragIds(selectedFolderIds, folderId)
    dragging = { kind: 'folders', ids }
    dropTargetId = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(
        'text/plain',
        JSON.stringify({ kind: 'folders', ids }),
      )
    }
  }

  function endDrag(): void {
    dragging = null
    dropTargetId = null
    dropPosition = 'inside'
    endInternalDrag()
  }

  function dropEdgeAt(event: DragEvent): 'before' | 'inside' | 'after' {
    const element = event.currentTarget as HTMLElement | null
    if (!element) return 'inside'
    const rect = element.getBoundingClientRect()
    if (rect.height <= 0) return 'inside'
    const ratio = (event.clientY - rect.top) / rect.height
    if (ratio < 0.28) return 'before'
    if (ratio > 0.72) return 'after'
    return 'inside'
  }

  function dragOverFolder(event: DragEvent, folderId: string): void {
    if (!dragging) return
    event.preventDefault()
    dropTargetId = folderId
    // Folders can be nested by dropping on the middle of a row, or reordered
    // among siblings by dropping near its top or bottom edge. Pages always
    // move into the folder.
    dropPosition =
      dragging.kind === 'folders' ? dropEdgeAt(event) : 'inside'
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropOnFolder(
    event: DragEvent,
    folder: ResolvedFolder,
  ): void {
    if (!dragging) return
    event.preventDefault()
    const current = dragging
    const position = dropPosition
    endDrag()
    if (position === 'inside') {
      if (current.kind === 'pages') {
        void movePagesToFolder(current.ids, folder)
      } else {
        void moveFoldersToFolder(current.ids, folder.id)
      }
      return
    }
    if (current.kind === 'folders') {
      void reorderFolders(current.ids, folder.id, position === 'after')
    }
  }

  function dragOverPage(event: DragEvent, pageId: DocumentId): void {
    if (dragging?.kind !== 'pages') return
    event.preventDefault()
    dropTargetId = pageId
    dropPosition = dropEdgeAt(event) === 'after' ? 'after' : 'before'
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropOnPage(
    event: DragEvent,
    pageId: DocumentId,
    folderId: string,
  ): void {
    if (dragging?.kind !== 'pages') return
    event.preventDefault()
    const current = dragging
    const after = dropPosition === 'after'
    endDrag()
    void reorderPages(current.ids, pageId, folderId, after)
  }

  function dragOverRoot(event: DragEvent): void {
    if (dragging?.kind !== 'folders') return
    event.preventDefault()
    dropTargetId = 'root'
    dropPosition = 'inside'
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropOnRoot(event: DragEvent): void {
    if (dragging?.kind !== 'folders') return
    event.preventDefault()
    const ids = [...dragging.ids]
    endDrag()
    void moveFoldersToRoot(ids)
  }

  /**
   * Reorder folders among the siblings of the target folder. The target's
   * current tree position decides the insertion point; a folder can never be
   * moved into its own subtree.
   */
  async function reorderFolders(
    folderIds: string[],
    targetId: string,
    after: boolean,
  ): Promise<void> {
    const ids = topLevelFolderIds(folderIds)
    if (ids.length === 0) return
    if (
      ids.some(
        (id) => targetId === id || targetId.startsWith(`${id}.`),
      )
    ) {
      return
    }
    const visualOrder = folderOrder()
    const ordered = ids.toSorted(
      (left, right) =>
        visualOrder.indexOf(left) - visualOrder.indexOf(right),
    )
    const tree = cloneTree(indexTree)
    const moving = ordered
      .map((id) => findParentNode(tree.nodes, id)?.node)
      .filter((node): node is IndexNode => node !== undefined)
    if (moving.length === 0) return
    for (const id of sortPathsDescending(ordered)) {
      removeNodeAtPath(tree.nodes, id)
    }
    const target = findParentNode(tree.nodes, targetId)
    if (!target) return
    const insert = target.index + (after ? 1 : 0)
    target.parentArray.splice(insert, 0, ...moving)
    await saveTree(tree)
  }

  /**
   * Reorder pages inside a folder. Dropping a page from another folder first
   * moves it into the target folder, then applies the manual order.
   */
  async function reorderPages(
    pageIds: DocumentId[],
    targetPageId: DocumentId,
    folderId: string,
    after: boolean,
  ): Promise<void> {
    const folder = findFolderById(pageTree, folderId)
    if (!folder) return
    const moved = pageIds.filter((id) => pageFolderMap[id] !== folderId)
    if (moved.length > 0) {
      await movePagesToFolder(moved, folder)
    }
    const current = findFolderById(pageTree, folderId)
    const targetOrder = current?.pages.map((page) => page.id) ?? []
    if (targetOrder.length === 0) return
    if (!targetOrder.includes(targetPageId)) return
    const moving = targetOrder.filter((id) => pageIds.includes(id))
    const remaining = targetOrder.filter((id) => !pageIds.includes(id))
    const targetIndex = remaining.indexOf(targetPageId)
    if (targetIndex < 0 || moving.length === 0) return
    const insert = targetIndex + (after ? 1 : 0)
    const tree = cloneTree(indexTree)
    const node = findNodeAtPath(tree.nodes, folderId)
    if (!node) return
    node.order = [
      ...remaining.slice(0, insert),
      ...moving,
      ...remaining.slice(insert),
    ]
    await saveTree(tree)
  }

  async function refreshWorkspace(): Promise<void> {
    await resolvePageTree(true)
  }

  function documentDisplayTitle(document: DocumentSummary): string {
    const title = document.properties.title
    if (typeof title === 'string' && title.trim() !== '') return title
    return pageTitle(document.id)
  }

  function trashFolderLabel(key: string): string {
    return folderDisplayName(key)
  }

  function clearDocumentSearch(): void {
    documentSearchQuery = ''
  }

  async function loadTrash(): Promise<void> {
    // DR-0022: offline, the list comes from this device: pages trashed here,
    // and trashed pages that were already cached.
    trashLoading = true
    trashError = ''
    try {
      const page = await workspace.listDocuments(
        { content_type: PAGE_CONTENT_TYPE },
        null,
        100,
        true,
      )
      trashDocuments = page.items
      if (networkOnline) syncPageTitles(page.items)
    } catch (error) {
      if (handleUnauthorized(error)) return
      if (isNetworkError(error)) {
        networkOnline = false
        return
      }
      trashError = errorText(error)
    } finally {
      trashLoading = false
    }
  }

  function openDevTools(): void {
    mobileSidebarOpen = false
    trashOpen = false
    settingsOpen = false
    devToolsOpen = true
    // History is only fetched while its view is open.
    if (selectedId) void loadHistory(null, false)
  }

  async function toggleTrash(): Promise<void> {
    if (trashOpen) {
      trashOpen = false
      return
    }
    devToolsOpen = false
    settingsOpen = false
    trashOpen = true
    await loadTrash()
  }

  function setSettingsTab(tab: SettingsTab): void {
    settingsTab = tab === 'users' && !isAdmin ? 'user' : tab
    offlineStorageError = ''
    offlineStorageNotice = ''
    if (settingsTab === 'offline') {
      void loadOfflineStorage()
    } else if (settingsTab === 'users') {
      loadMembers()
    }
    // Tabs are deep links: keep the address bar in sync without adding a
    // history entry per tab when settings is embedded in a larger navigation.
    const hash = settingsRouteHash(settingsTab)
    if (settingsOpen && location.hash !== hash) {
      window.history.pushState(null, '', hash)
    }
    lastAppliedHash = hash
  }

  function openSettings(tab: SettingsTab = 'user'): void {
    if (!session) return
    mobileSidebarOpen = false
    trashOpen = false
    devToolsOpen = false
    settingsOpen = true
    setSettingsTab(tab)
  }

  function closeSettings(): void {
    settingsOpen = false
    editingUser = null
    usersError = ''
  }

  const SIGNED_OUT_REASON = 'You are signed out. Sign in and try again.'

  function accountOnline(): boolean {
    return networkOnline && (typeof navigator === 'undefined' || navigator.onLine)
  }

  /**
   * Own-profile account saves resolve to `null` on success or to the reason
   * shown in the change form; they never throw (FR-PROFILE-041).
   */
  async function saveProfileName(username: string): Promise<string | null> {
    if (!session) return SIGNED_OUT_REASON
    if (!accountOnline()) return 'Changing your username needs a connection.'
    let updated: UserSummary
    try {
      updated = await api.updateUser(session.user_id, { username })
    } catch (error) {
      if (handleUnauthorized(error)) return SIGNED_OUT_REASON
      return errorText(error)
    }
    // The server accepted the change; a local refresh problem is not a
    // rejection.
    applyUserSummary(updated)
    void refreshUserDirectory()
    return null
  }

  async function saveProfilePassword(password: string): Promise<string | null> {
    if (!session) return SIGNED_OUT_REASON
    if (!accountOnline()) return 'Changing your password needs a connection.'
    try {
      await api.updateUser(session.user_id, { password })
    } catch (error) {
      if (handleUnauthorized(error)) return SIGNED_OUT_REASON
      return errorText(error)
    }
    // FR-PROFILE-034: the offline sign-in follows the new password.
    saveLocalAuth(password)
    return null
  }

  const USERNAME_RULE =
    'Use only letters, numbers, hyphens, and underscores'

  function setManagedUsers(next: UserSummary[]): void {
    managedUsers = next
    cacheJson('userSummaries', next)
  }

  /// Keep every cached representation of the user in sync after a rename so the
  /// profile route, mentions, and management list update without a reload.
  function applyUserSummary(updated: UserSummary): void {
    setManagedUsers(replaceManagedUser(managedUsers, updated))
    userDirectory = replaceDirectoryUser(userDirectory, updated)
    cacheJson('users', userDirectory)
    if (session?.user_id === updated.id) {
      session = { ...session, username: updated.username }
      cacheJson('session', session)
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
    }
  }

  async function loadUsers(): Promise<void> {
    if (!networkOnline) {
      usersError = 'User management needs a connection.'
      return
    }
    usersLoading = true
    usersError = ''
    try {
      setManagedUsers(await api.listUsers())
      if (!managedUsers.some((user) => user.id === session?.user_id)) {
        const fresh = await graphqlMe()
        if (fresh) {
          session = fresh
          cacheJson('session', fresh)
        }
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      usersError = isNetworkError(error)
        ? 'User management needs a connection.'
        : errorText(error)
    } finally {
      usersLoading = false
    }
  }

  /**
   * Share dialogs are available to document owners as well as admins. The REST
   * user list is admin-only, so owners use the authenticated GraphQL directory,
   * which also carries the workspace role the dialog displays.
   */
  async function loadShareUsers(): Promise<void> {
    if (!networkOnline) {
      usersError = 'Sharing needs a connection.'
      return
    }
    usersLoading = true
    usersError = ''
    if (managedUsers.length === 0 && userDirectory.length > 0) {
      // The boot directory has names even before the share-specific request
      // finishes, so the dialog never opens with an apparently empty list.
      setManagedUsers(
        userDirectory.map((user) => ({
          id: user.id,
          username: user.username,
          role: '',
        })),
      )
    }
    try {
      // Use the authenticated GraphQL directory for everyone. It works for
      // document owners and admins alike, and avoids the admin-only REST list
      // that can be unavailable behind a deployment's route policy.
      setManagedUsers(await graphqlShareUsers())
      if (!managedUsers.some((user) => user.id === session?.user_id)) {
        const fresh = await graphqlMe()
        if (fresh) {
          session = fresh
          cacheJson('session', fresh)
        }
      }
      if (isAdmin) {
        // Admins may share with accounts that are not workspace members yet;
        // merge the full user list in the background without blocking the
        // dialog's first render.
        void api
          .listUsers()
          .then((users) => setManagedUsers(users))
          .catch(() => {
            // The GraphQL directory already rendered; keep it.
          })
      }
    } catch (error) {
      if (isAdmin) {
        try {
          setManagedUsers(await api.listUsers())
          return
        } catch {
          // Fall through to the original error.
        }
      }
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      usersError = isNetworkError(error)
        ? 'Sharing needs a connection.'
        : errorText(error)
    } finally {
      usersLoading = false
    }
  }

  async function loadRoles(): Promise<void> {
    if (!networkOnline) return
    try {
      roles = await api.listRoles()
      const available = new Set([
        'admin',
        'member',
        ...roles.map((role) => role.name),
      ])
      if (!available.has(inviteRoleDraft)) {
        inviteRoleDraft = available.has('member')
          ? 'member'
          : [...available][0]
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      // Role options fall back to admin/member; invitations still validate
      // the role on the server.
    }
  }

  async function loadInvitations(): Promise<void> {
    if (!networkOnline) {
      invitationsError = 'Invitations need a connection.'
      return
    }
    invitationsLoading = true
    invitationsError = ''
    try {
      invitations = await api.listInvitations()
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      invitationsError = isNetworkError(error)
        ? 'Invitations need a connection.'
        : errorText(error)
    } finally {
      invitationsLoading = false
    }
  }

  function loadMembers(): void {
    void Promise.all([loadUsers(), loadRoles(), loadInvitations()])
  }

  async function createInvitation(): Promise<void> {
    if (!isAdmin) {
      invitationsError = 'Only admins can invite members.'
      return
    }
    if (!requireOnline('Creating an invitation')) {
      invitationsError = 'Creating an invitation needs a connection.'
      return
    }
    const username = inviteUsernameDraft.trim()
    if (pinInviteUsername && username === '') {
      invitationsError = 'Enter a username before pinning it.'
      return
    }
    if (username !== '' && !validUsername(username)) {
      invitationsError = USERNAME_RULE
      return
    }
    creatingInvitation = true
    invitationsError = ''
    invitationNotice = ''
    createdInvitation = null
    createdInvitationLink = ''
    try {
      const created = await api.createInvitation(
        inviteRoleDraft,
        username === '' ? null : username,
        pinInviteUsername,
      )
      inviteUsernameDraft = ''
      pinInviteUsername = false
      createdInvitation = created
      createdInvitationLink = invitationLink(created.code, location.origin)
      invitationNotice = created.invitation.username
        ? `Invitation link ready with username ${created.invitation.username}.`
        : `Invitation link ready for the ${created.invitation.role} role.`
      await loadInvitations()
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      invitationsError = errorText(error)
    } finally {
      creatingInvitation = false
    }
  }

  async function copyCreatedInvitation(): Promise<void> {
    if (!createdInvitationLink) return
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(createdInvitationLink)
      } else {
        copyTextFallback(createdInvitationLink)
      }
      invitationNotice = 'Invitation link copied.'
    } catch {
      invitationsError = 'Could not copy the link. Select it and copy manually.'
    }
  }

  function cancelInvitation(invitation: InvitationSummary): void {
    requestConfirm({
      title: `Cancel the ${invitation.role} invitation?`,
      message:
        'The link will stop working immediately. This cannot be undone; create a new link to invite someone.',
      confirmLabel: 'Cancel invitation',
      action: async () => {
        try {
          await api.revokeInvitation(invitation.id)
          invitations = invitations.filter(
            (entry) => entry.id !== invitation.id,
          )
          if (createdInvitation?.invitation.id === invitation.id) {
            createdInvitation = null
            createdInvitationLink = ''
          }
          invitationNotice = 'Invitation cancelled.'
        } catch (error) {
          if (handleUnauthorized(error)) {
            closeSettings()
            return
          }
          invitationsError = errorText(error)
        }
      },
    })
  }

  function archiveInvitation(invitation: InvitationSummary): void {
    requestConfirm({
      title: 'Archive this invitation?',
      message:
        'It will be hidden from this list. The member and their history stay untouched.',
      confirmLabel: 'Archive',
      action: async () => {
        archivingInvitationId = invitation.id
        try {
          await api.archiveInvitation(invitation.id)
          invitations = invitations.filter(
            (entry) => entry.id !== invitation.id,
          )
          invitationNotice = 'Invitation archived.'
        } catch (error) {
          if (handleUnauthorized(error)) {
            closeSettings()
            return
          }
          invitationsError = errorText(error)
        } finally {
          archivingInvitationId = null
        }
      },
    })
  }

  function startUserEdit(user: UserSummary): void {
    editingUser = {
      id: user.id,
      username: user.username,
      password: '',
      role: user.role,
    }
    usersError = ''
  }

  function cancelUserEdit(): void {
    editingUser = null
    usersError = ''
  }

  async function saveUserEdit(): Promise<void> {
    const edit = editingUser
    if (!edit) return
    const username = edit.username.trim()
    if (username === '') {
      usersError = 'Username must not be empty.'
      return
    }
    if (!requireOnline('Updating a user')) {
      usersError = 'Updating a user needs a connection.'
      return
    }
    savingUser = true
    usersError = ''
    try {
      const roleChange =
        edit.id !== session?.user_id &&
        edit.role !==
          managedUsers.find((user) => user.id === edit.id)?.role
      const updated = await api.updateUser(edit.id, {
        username,
        ...(edit.password !== '' ? { password: edit.password } : {}),
        ...(roleChange ? { role: edit.role } : {}),
      })
      applyUserSummary(updated)
      if (session?.user_id === updated.id && edit.password !== '') {
        saveLocalAuth(edit.password)
      }
      void refreshUserDirectory()
      editingUser = null
      showNotice(`Updated ${updated.username}.`)
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      usersError = errorText(error)
    } finally {
      savingUser = false
    }
  }

  function removeUser(user: UserSummary): void {
    if (!isAdmin) {
      usersError = 'Only admins can remove users.'
      return
    }
    if (user.id === session?.user_id) {
      usersError = 'You cannot remove your own user.'
      return
    }
    if (managedUsers.length <= 1) {
      usersError = 'At least one user is required.'
      return
    }
    requestConfirm({
      title: `Remove ${user.username}?`,
      message:
        'Their sessions will be signed out. The account is soft-deleted, so its history and document ownership are kept for a future restore.',
      confirmLabel: 'Remove user',
      action: async () => {
        try {
          await api.deleteUser(user.id)
          forgetUserLocalData(user.id)
          setManagedUsers(
            managedUsers.filter((entry) => entry.id !== user.id),
          )
          if (editingUser?.id === user.id) editingUser = null
          showNotice(`Removed ${user.username}.`)
          void refreshUserDirectory()
        } catch (error) {
          if (handleUnauthorized(error)) {
            closeSettings()
            return
          }
          usersError = errorText(error)
        }
      },
    })
  }

  function isDocumentOwner(pageId: DocumentId): boolean {
    const userId = session?.user_id
    if (!userId) return false
    return accessRelations.some(
      (relation) =>
        relation.object_type === 'document' &&
        relation.object_id === pageId &&
        relation.subject_id === userId &&
        relation.relation === 'owner',
    )
  }

  function canSharePage(pageId: DocumentId): boolean {
    return isAdmin || isDocumentOwner(pageId)
  }

  function shareCurrentPage(): void {
    if (!selectedId) return
    sharePageById(selectedId)
  }

  function sharePageById(pageId: DocumentId): void {
    if (!canSharePage(pageId)) return
    void openShare({
      kind: 'document',
      id: pageId,
      label: pageTitle(pageId),
    })
  }

  function shareFolder(folder: ResolvedFolder): void {
    if (!isAdmin) return
    const key = tryFolderKey(folder.filter.folder)
    if (!key) {
      showWarning('This folder has no folder key to share.')
      return
    }
    void openShare({ kind: 'folder', id: key, label: folder.name })
  }

  function applyShareRelations(
    relations: { subject_id: string; relation: string }[],
  ): void {
    const map: Record<string, string> = {}
    let ownerId: UserId | null = null
    for (const relation of relations) {
      if (relation.relation === 'owner') {
        ownerId = tryUserId(relation.subject_id)
        continue
      }
      map[relation.subject_id] = relation.relation
    }
    shareOwnerId = ownerId
    shareRelations = map
    shareDraft.publish({ ...map })
  }

  function folderDisplayName(key: string): string {
    if (key === 'root' || key === '') return 'Top level'
    return findFolderByFilterKey(pageTree, key)?.name ?? 'Unknown folder'
  }

  /** Folder keys from the nearest parent up to the workspace root. */

  async function loadInheritedAccess(target: {
    kind: 'document' | 'folder'
    id: DocumentId | FolderKey
  }): Promise<InheritedAccess[]> {
    let start = ''
    let includeStart = true
    if (target.kind === 'document') {
      start =
        (documentSummary(target.id as DocumentId)?.properties.folder as
          | string
          | undefined) ?? ''
    } else {
      const folder = target.id as string
      const index = folder.lastIndexOf('/')
      start = index < 0 ? '' : folder.slice(0, index)
      includeStart = true
    }
    const chain = folderShareChain(start, includeStart)
    if (chain.length === 0) return []
    // One request for the whole ancestor chain. The server authorizes the
    // admin capability once and reads the relations in a single query.
    let relations: AccessRelation[] = []
    try {
      relations = await workspace.folderRelations(chain)
    } catch {
      relations = []
    }
    const byFolder = new Map<string, AccessRelation[]>()
    for (const relation of relations) {
      if (relation.object_type !== 'folder') continue
      const key = relation.object_id
      const list = byFolder.get(key) ?? []
      list.push(relation)
      byFolder.set(key, list)
    }
    const inherited = new Map<string, InheritedAccess>()
    chain.forEach((folder) => {
      for (const relation of byFolder.get(folder) ?? []) {
        if (relation.relation === 'owner') continue
        const current = inherited.get(relation.subject_id)
        const rank = (value: string) => (value === 'editor' ? 2 : 1)
        if (current && rank(current.relation) >= rank(relation.relation)) {
          continue
        }
        // Folder grants are combined; keep the strongest and nearest source.
        // The dialog hides a row when the document has a direct grant for the
        // same subject, because that grant overrides the inherited access.
        inherited.set(relation.subject_id, {
          subject_id: relation.subject_id,
          relation: relation.relation,
          folder,
          folderLabel: folderDisplayName(folder),
        })
      }
    })
    return [...inherited.values()]
  }

  async function openShare(target: {
    kind: 'document' | 'folder'
    id: DocumentId | FolderKey
    label: string
  }): Promise<void> {
    if (target.kind === 'folder' && !isAdmin) return
    if (target.kind === 'document' && !canSharePage(target.id as DocumentId)) {
      return
    }
    shareTarget = target
    shareError = ''
    shareNotice = networkOnline
      ? ''
      : 'Offline — showing cached sharing state.'
    shareRelations = {}
    shareOwnerId = null
    shareInherited = []
    shareDraft.publish({})
    if (networkOnline) void loadShareUsers()
    if (!shareTarget || shareTarget.id !== target.id) return
    try {
      const relations = await workspace.objectRelations(
        target.kind,
        target.id,
      )
      if (!shareTarget || shareTarget.id !== target.id) return
      applyShareRelations(relations)
      const inherited = await loadInheritedAccess(target)
      if (!shareTarget || shareTarget.id !== target.id) return
      shareInherited = inherited
      if (!networkOnline) {
        // An empty cache is not the same as an empty share list, so say which
        // one the dialog is showing instead of looking silently inaccessible.
        shareNotice =
          relations.length === 0
            ? 'Offline — no sharing details cached for this item yet. Changes are saved on this device.'
            : 'Offline — showing cached sharing state. Changes are saved on this device.'
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      shareError = errorText(error)
    }
  }

  function closeShare(): void {
    shareTarget = null
    shareRelations = {}
    shareOwnerId = null
    shareInherited = []
    shareDraft.publish({})
    shareSaving = false
    shareError = ''
    shareNotice = ''
  }

  function setShareDraft(subject: string, relation: string): void {
    const next = { ...shareDraft.value }
    if (relation === '') delete next[subject]
    else next[subject] = relation
    shareDraft.value = next
    shareError = ''
  }

  function requestOwnerTransfer(id: UserId): void {
    const target = shareTarget
    if (!target || target.kind !== 'document' || shareSaving) return
    if (id === shareOwnerId) return
    const name =
      managedUsers.find((user) => user.id === id)?.username ?? 'this member'
    requestConfirm({
      title: 'Transfer ownership?',
      message: `${name} will own “${target.label}” and can manage its sharing. Make sure you still have access through a folder or direct grant.`,
      confirmLabel: 'Transfer owner',
      action: () => transferShareOwner(target.id as DocumentId, id, name),
    })
  }

  async function transferShareOwner(
    documentId: DocumentId,
    ownerId: UserId,
    ownerName: string,
  ): Promise<void> {
    shareSaving = true
    shareError = ''
    try {
      await workspace.setRelation(ownerId, 'document', documentId, 'owner')
      const [relations, ownRelations] = await Promise.all([
        workspace.objectRelations('document', documentId),
        workspace.relations(),
      ])
      if (shareTarget?.id === documentId) applyShareRelations(relations)
      applyAccessRelations(ownRelations)
      showNotice(`${ownerName} is now the owner of this document.`)
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      shareError = errorText(error)
    } finally {
      shareSaving = false
    }
  }

  async function saveShareChanges(): Promise<void> {
    const target = shareTarget
    if (!target || shareSaving) return
    const subjects = new Set([
      ...Object.keys(shareRelations),
      ...Object.keys(shareDraft.value),
    ])
    const changes = [...subjects].filter(
      (subject) =>
        (shareRelations[subject] ?? '') !== (shareDraft.value[subject] ?? ''),
    )
    if (changes.length === 0) {
      closeShare()
      return
    }
    shareSaving = true
    shareError = ''
    try {
      const mutations: RelationMutation[] = []
      for (const subject of changes) {
        const subjectValue =
          subject === '*' || isRoleSubject(subject)
            ? subject
            : tryUserId(subject)
        if (!subjectValue) continue
        const relation = shareDraft.value[subject] ?? ''
        if (relation === '') {
          mutations.push({
            kind: 'delete_relation',
            subject_id: subjectValue,
            object_type: target.kind,
            object_id: target.id,
          })
        } else if (relation === 'viewer' || relation === 'editor') {
          mutations.push({
            kind: 'set_relation',
            subject_id: subjectValue,
            object_type: target.kind,
            object_id: target.id,
            relation,
          })
        }
      }
      if (mutations.length === 0) {
        closeShare()
        return
      }
      // One request for the whole dialog save; the server validates each edit.
      await workspace.applyRelationChanges(mutations)
      const applied = { ...shareRelations }
      for (const mutation of mutations) {
        if (mutation.kind === 'set_relation') {
          applied[mutation.subject_id] = mutation.relation
        } else {
          delete applied[mutation.subject_id]
        }
      }
      shareRelations = applied
      const pending = workspace.pendingMutations() > 0
      closeShare()
      if (pending) {
        showWarning('Sharing changes saved on this device; syncing when online.')
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      shareError = errorText(error)
    } finally {
      shareSaving = false
      void refreshUserDirectory()
    }
  }

  async function openTrashedPage(page: DocumentSummary): Promise<void> {
    documentMetadata = { ...documentMetadata, [page.id]: page }
    documentDeletedAt = {
      ...documentDeletedAt,
      [page.id]: page.deleted_at,
    }
    trashOpen = false
    mobileSidebarOpen = false
    await selectPage(page.id)
    pushRoute(page.id, null)
  }

  async function restoreTrashedPage(id: DocumentId): Promise<void> {
    try {
      const restored = await workspace.restoreDocument(id)
      documentMetadata = { ...documentMetadata, [id]: restored }
      documentDeletedAt = {
        ...documentDeletedAt,
        [id]: restored.deleted_at,
      }
      trashDocuments = trashDocuments.filter((page) => page.id !== id)
      await resolvePageTree(true)
      await loadTrash()
      if (selectedId === id) {
        await connectDocument(id, mode)
      }
      showNotice('Page restored. It reappears only if it matches a folder filter.')
    } catch (error) {
      trashError = errorText(error)
    }
  }

  async function deletePageIds(ids: DocumentId[]): Promise<void> {
    const unique = [...new Set(ids)]
    if (unique.length === 0) return
    bulkBusy = true
    const deleted: DocumentId[] = []
    let lastError = ''
    try {
      for (const id of unique) {
        try {
          await workspace.deleteDocument(id)
          deleted.push(id)
          documentDeletedAt = {
            ...documentDeletedAt,
            [id]: new Date().toISOString(),
          }
          const metadataSocket = metadataSockets.get(id)
          if (metadataSocket) {
            metadataSockets.delete(id)
            metadataSocket.close()
          }
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) {
            lastError = errorText(error)
          }
        }
      }
      if (selectedId && deleted.includes(selectedId)) closeSelectedPage()
      selectedPageIds = selectedPageIds.filter(
        (id) => !deleted.includes(id),
      )
      if (selectedPageIds.length === 0) selectionAnchorId = null
      await resolvePageTree(true)
      await loadTrash()
      if (deleted.length > 0) {
        showNotice(
          `Moved ${deleted.length} page${
            deleted.length === 1 ? '' : 's'
          } to the trash.`,
        )
      }
      if (lastError) editorError = lastError
    } finally {
      bulkBusy = false
    }
  }

  async function trashPageById(id: DocumentId): Promise<void> {
    await deletePageIds([id])
  }

  async function trashPagesByIds(ids: DocumentId[]): Promise<void> {
    await deletePageIds([...new Set(ids)])
  }

  function trashCurrentPage(): void {
    if (selectedId) confirmTrashPage(selectedId)
  }

  function clearSelection(): void {
    selectedPageIds = []
    selectionAnchorId = null
    selectedFolderIds = []
    folderSelectionAnchorId = null
  }

  function selectionCountLabel(): string {
    const parts: string[] = []
    if (selectedPageIds.length > 0) {
      parts.push(
        `${selectedPageIds.length} page${
          selectedPageIds.length === 1 ? '' : 's'
        }`,
      )
    }
    if (selectedFolderIds.length > 0) {
      parts.push(
        `${selectedFolderIds.length} folder${
          selectedFolderIds.length === 1 ? '' : 's'
        }`,
      )
    }
    return parts.join(', ')
  }

  function pageOrder(): DocumentId[] {
    return sidebarRows
      .filter((row) => row.kind === 'page')
      .map((row) => row.page.id)
  }

  function folderOrder(): string[] {
    return sidebarRows
      .filter((row) => row.kind === 'folder')
      .map((row) => row.folder.id)
  }

  function toggleFolderSelection(id: string): void {
    selectedFolderIds = selectedFolderIds.includes(id)
      ? selectedFolderIds.filter((folderId) => folderId !== id)
      : [...selectedFolderIds, id]
    folderSelectionAnchorId = id
  }

  function togglePageSelection(id: DocumentId): void {
    selectedPageIds = selectedPageIds.includes(id)
      ? selectedPageIds.filter((pageId) => pageId !== id)
      : [...selectedPageIds, id]
    selectionAnchorId = id
  }

  function selectPageRange(targetId: DocumentId): void {
    const order = pageOrder()
    const anchor = selectionAnchorId ?? targetId
    const start = order.indexOf(anchor)
    const end = order.indexOf(targetId)
    if (start < 0 || end < 0) {
      selectedPageIds = [targetId]
      selectionAnchorId = targetId
      return
    }
    const [from, to] = start <= end ? [start, end] : [end, start]
    selectedPageIds = order.slice(from, to + 1)
  }

  function selectFolderRange(targetId: string): void {
    const order = folderOrder()
    const anchor = folderSelectionAnchorId ?? targetId
    const start = order.indexOf(anchor)
    const end = order.indexOf(targetId)
    if (start < 0 || end < 0) {
      selectedFolderIds = [targetId]
      folderSelectionAnchorId = targetId
      return
    }
    const [from, to] = start <= end ? [start, end] : [end, start]
    selectedFolderIds = order.slice(from, to + 1)
  }

  function selectAllItems(): void {
    const rows = sidebarRows
    selectedPageIds = rows
      .filter((row) => row.kind === 'page')
      .map((row) => row.page.id)
    selectedFolderIds = rows
      .filter((row) => row.kind === 'folder')
      .map((row) => row.folder.id)
    selectionAnchorId =
      rows.find((row) => row.kind === 'page')?.page.id ?? null
    folderSelectionAnchorId =
      rows.find((row) => row.kind === 'folder')?.folder.id ?? null
  }

  function handleSidebarKeydown(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey)) return
    if (event.key.toLowerCase() !== 'a') return
    const target = event.target as HTMLElement | null
    if (!target || !target.closest('.page-list')) return
    if (
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable
    ) {
      return
    }
    event.preventDefault()
    selectAllItems()
  }

  /**
   * Keep Ctrl/Cmd+A local to the block under the caret. Cells, checklist
   * entries, and text sections contain their own text, so select just that
   * content instead of the whole page. Mouse drags are untouched, which keeps
   * cross-section and heading selections working.
   */

  /**
   * Mobile browsers expose "Select all" in the long-press menu with no
   * keyboard event. When that selection escapes the page article, clamp it to
   * the cell, checklist entry, or text section the user pressed on. Normal
   * drag selections stay inside the article and are left untouched.
   */
  function containEscapedSelectAll(): void {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return
    }
    const page = document.querySelector<HTMLElement>('.page')
    const preferred =
      (pointerSelectAllContainer?.isConnected
        ? pointerSelectAllContainer
        : null) ?? document.activeElement
    const scope = selectAllSelectionScope(selection, page, preferred)
    if (!scope) return
    applySelectAllScope(scope)
  }

  /**
   * Native select-all starts a selection at the document root. Catch that
   * before the browser paints the whole page, then apply the contained
   * selection immediately. Falling back to the selectionchange clamp would
   * flash the full-page highlight before the contained selection appears.
   */
  function handleSelectStart(event: Event): void {
    const scope = selectStartScope(
      event.target,
      document.activeElement,
      pointerSelectAllContainer,
    )
    if (!scope) return
    event.preventDefault()
    applySelectAllScope(scope)
  }

  function handlePageClick(
    event: MouseEvent,
    pageId: DocumentId,
    folderId: string,
  ): void {
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault()
      togglePageSelection(pageId)
      return
    }
    if (event.shiftKey) {
      event.preventDefault()
      selectPageRange(pageId)
      return
    }
    clearSelection()
    selectionAnchorId = pageId
    selectedFolderId = folderId
    pushRoute(pageId, folderId)
    mobileSidebarOpen = false
    void selectPage(pageId)
  }

  function openFolder(folder: ResolvedFolder): void {
    if (selectedId) closeSelectedPage()
    clearSelection()
    selectedFolderId = folder.id
    folderSelectionAnchorId = folder.id
    pushRoute(null, folder.id)
    mobileSidebarOpen = false
  }

  function openBreadcrumbPage(pageId: DocumentId): void {
    void openDocumentReference(pageId)
  }

  function navigateBreadcrumb(item: { id: string }): void {
    if (item.id === 'workspace') {
      const folder = pageTree[0] ?? null
      if (folder) openFolder(folder)
      return
    }
    if (!item.id.startsWith('folder:')) return
    const folder = findFolderById(
      pageTree,
      item.id.slice('folder:'.length),
    )
    if (folder) openFolder(folder)
  }

  function handleFolderClick(
    event: MouseEvent | KeyboardEvent,
    folder: ResolvedFolder,
  ): void {
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault()
      toggleFolderSelection(folder.id)
      return
    }
    if (event.shiftKey) {
      event.preventDefault()
      selectFolderRange(folder.id)
      return
    }
    openFolder(folder)
  }

  function openFolderContextMenu(
    event: MouseEvent,
    folderId: string,
  ): void {
    if (
      selectedFolderIds.length > 1 &&
      selectedFolderIds.includes(folderId)
    ) {
      openContextMenu(event, {
        kind: 'folders',
        folderIds: [...selectedFolderIds],
      })
      return
    }
    if (!selectedFolderIds.includes(folderId)) clearSelection()
    openContextMenu(event, { kind: 'folder', folderId })
  }

  function pageMenuVisible(pageId: DocumentId, folderId: string): boolean {
    const folder = findFolderById(pageTree, folderId)
    return pageMenuAvailable({
      writable: isAdmin || canWriteReference(pageId),
      canCreatePage:
        !!folder &&
        canCreateFolderKey(folder.filter.folder) &&
        !creatingPage,
    })
  }

  function folderMenuVisible(folder: ResolvedFolder): boolean {
    return folderMenuAvailable({
      admin: isAdmin,
      canCreatePage:
        canCreateFolderKey(folder.filter.folder) && !creatingPage,
    })
  }

  function openPageContextMenu(
    event: MouseEvent,
    pageId: DocumentId,
    folderId: string,
  ): void {
    if (selectedPageIds.length > 1 && selectedPageIds.includes(pageId)) {
      openContextMenu(event, {
        kind: 'pages',
        pageIds: [...selectedPageIds],
      })
      return
    }
    if (!selectedPageIds.includes(pageId)) clearSelection()
    openContextMenu(event, { kind: 'page', pageId, folderId })
  }

  async function duplicatePage(
    id: DocumentId,
    propertiesOverride?: Record<string, unknown>,
  ): Promise<void> {
    const source = documents.find((document) => document.id === id)
    if (!source) throw new Error('The source page is not loaded')
    const sourceFolder =
      typeof source.properties?.folder === 'string'
        ? source.properties.folder
        : null
    const targetFolder =
      typeof propertiesOverride?.folder === 'string'
        ? propertiesOverride.folder
        : sourceFolder
    if (targetFolder ? !canCreateFolderKey(targetFolder) : !isAdmin) {
      throw new Error(
        targetFolder
          ? `You do not have permission to create pages in ${targetFolder}.`
          : 'You do not have permission to create pages at the workspace root.',
      )
    }
    const state = await readPageState(id)
    const sourceDocument = new WasmCrdtDocument()
    sourceDocument.loadSnapshot(state)
    const sourceSnapshot = parseSnapshot(sourceDocument)
    const sourceTitle =
      typeof sourceSnapshot.properties.title === 'string'
        ? sourceSnapshot.properties.title
        : (pageTitles[id] ?? '📄 Untitled')
    const baseTitle = sourceTitle.trim() || '📄 Untitled'
    const copyTitle = `${baseTitle} copy`
    // FR-DOC-011: copy the page with the documents that are only parts of it,
    // as one all-or-nothing batch, whether or not the user may edit it.
    // Cloning goes through the server, so every copy keeps its source's
    // author and grants (DR-0016).
    const plan = await planDeepClone({
      rootId: id,
      rootProperties: { ...(propertiesOverride ?? {}) },
      ...(copyTitle !== sourceTitle ? { rootTitle: copyTitle } : {}),
      state: (documentId) =>
        documentId === id
          ? Promise.resolve(state)
          : readPageState(documentId).catch(() => null),
      parentOf: async (documentId) => {
        const known =
          documentSummary(documentId) ??
          (await workspace.getDocument(documentId).catch(() => null))
        const parent = known?.properties.parent
        return typeof parent === 'string' ? parent : null
      },
      newId: newDocumentId,
    })
    if (!plan) throw new Error('The source page could not be read')
    const created = await workspace.applyDocumentBatch(plan.operations)
    const createdIds = new Set(created.map((document) => document.id))
    documents = [
      ...created,
      ...documents.filter((document) => !createdIds.has(document.id)),
    ]
    pageTitles = {
      ...pageTitles,
      [plan.rootId]: copyTitle || '📄 Untitled',
    }
  }

  async function duplicatePages(ids: DocumentId[]): Promise<void> {
    const unique = [...new Set(ids)]
    if (unique.length === 0) return
    bulkBusy = true
    editorError = ''
    try {
      let copied = 0
      for (const id of unique) {
        try {
          await duplicatePage(id)
          copied += 1
        } catch (error) {
          editorError = errorText(error)
        }
      }
      selectedPageIds = []
      selectionAnchorId = null
      await resolvePageTree(true)
      if (copied > 0) {
        showNotice(
          `Duplicated ${copied} page${copied === 1 ? '' : 's'}.`,
        )
      }
    } finally {
      bulkBusy = false
    }
  }

  async function cloneFolderSubtree(
    source: ResolvedFolder,
    parentArray: IndexNode[],
    parentFilter: Record<string, string>,
    name: string,
  ): Promise<void> {
    const key = nextFolderKey(parentFilter)
    const node: IndexNode = {
      name,
      icon: source.icon,
      filter: { folder: key },
      children: [],
    }
    parentArray.push(node)
    for (const page of source.pages) {
      await duplicatePage(
        page.id,
        copyFolderFilter(source.filter, node.filter),
      )
    }
    for (const child of source.children) {
      await cloneFolderSubtree(
        child,
        node.children!,
        node.filter,
        child.name,
      )
    }
  }

  async function duplicateFolders(folderIds: string[]): Promise<void> {
    const ids = topLevelFolderIds(folderIds)
    if (ids.length === 0) return
    bulkBusy = true
    editorError = ''
    try {
      const tree = cloneTree(indexTree)
      let copied = 0
      for (const id of ids) {
        const source = findFolderById(pageTree, id)
        if (!source) continue
        const parentPath = id.includes('.')
          ? id.slice(0, id.lastIndexOf('.'))
          : ''
        const parentNode = parentPath
          ? findNodeAtPath(tree.nodes, parentPath)
          : null
        let parentArray: IndexNode[]
        if (parentNode) {
          parentNode.children = parentNode.children ?? []
          parentArray = parentNode.children
        } else {
          parentArray = tree.nodes
        }
        await cloneFolderSubtree(
          source,
          parentArray,
          parentNode?.filter ?? {},
          `${source.name} copy`,
        )
        copied += 1
      }
      if (copied === 0) return
      selectedFolderIds = []
      folderSelectionAnchorId = null
      await saveTree(tree)
      showNotice(
        `Duplicated ${copied} folder${copied === 1 ? '' : 's'}.`,
      )
    } catch (error) {
      editorError = errorText(error)
    } finally {
      bulkBusy = false
    }
  }

  async function duplicateSelection(): Promise<void> {
    const folders = topLevelFolderIds(selectedFolderIds)
    const pages = selectedPageIds.filter((id) => {
      const folderPath = pageFolderMap[id]
      if (!folderPath) return true
      return !folders.some(
        (folder) =>
          folderPath === folder || folderPath.startsWith(`${folder}.`),
      )
    })
    if (pages.length) await duplicatePages(pages)
    if (folders.length) await duplicateFolders(folders)
    selectedPageIds = []
    selectionAnchorId = null
    selectedFolderIds = []
    folderSelectionAnchorId = null
  }

  function syncPageTitles(items: DocumentSummary[]): void {
    if (!networkOnline) return
    // Titles are already projected into the document summaries returned by the
    // list endpoint. Seed them directly instead of opening one long-lived
    // metadata WebSocket per page, which does not scale with workspace size.
    const next = { ...pageTitles }
    for (const document of items) {
      const title =
        typeof document.properties.title === 'string'
          ? document.properties.title.trim()
          : ''
      if (title !== '') {
        if (!pendingPageRenames.has(document.id)) {
          next[document.id] = title
        }
        continue
      }
      ensurePageMetadata(document.id)
    }
    pageTitles = next
  }

  function ensurePageMetadata(id: DocumentId): DocumentSocket {
    const existing = metadataSockets.get(id)
    if (existing) return existing
    let metadataSocket: DocumentSocket | null = null
    metadataSocket = new DocumentSocket(
      id,
      { kind: 'sections', sections: ['properties'] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          if (event.section !== 'properties') return
          const properties =
            event.value &&
            typeof event.value === 'object' &&
            !Array.isArray(event.value)
              ? (event.value as Record<string, unknown>)
              : {}
          const title =
            typeof properties.title === 'string'
              ? properties.title.trim()
              : ''
          pageTitles = { ...pageTitles, [id]: title || '📄 Untitled' }
          pendingPageRenames.delete(id)
          if (id === selectedId && !titleEditing) titleDraft.value = title
        },
        onStatus(status) {
          if (status !== 'closed' && status !== 'error') return
          if (metadataSockets.get(id) === metadataSocket) {
            metadataSockets.delete(id)
          }
          const previous = pendingPageRenames.get(id)
          if (previous !== undefined) {
            pendingPageRenames.delete(id)
            pageTitles = { ...pageTitles, [id]: previous }
          }
        },
        onError(message) {
          if (!pendingPageRenames.has(id)) return
          const previous = pendingPageRenames.get(id)
          pendingPageRenames.delete(id)
          if (previous !== undefined) {
            pageTitles = { ...pageTitles, [id]: previous }
          }
          editorError = message
          if (metadataSockets.get(id) === metadataSocket) {
            metadataSockets.delete(id)
            metadataSocket?.close()
            ensurePageMetadata(id)
          }
        },
      },
    )
    metadataSockets.set(id, metadataSocket)
    metadataSocket.connect()
    return metadataSocket
  }

  /**
   * Re-read page activity after a reconnect or resync. Normal edits update the
   * last editor from the subscription event instead of asking the server.
   */
  function schedulePageMetaRefresh(): void {
    if (!selectedId) return
    if (pageMetaRefreshTimer) clearTimeout(pageMetaRefreshTimer)
    pageMetaRefreshTimer = setTimeout(() => {
      pageMetaRefreshTimer = null
      const id = selectedId
      if (!id) return
      void loadPageActivity(id)
      if (devToolsOpen) void loadHistory(null, false)
    }, 150)
  }

  function scheduleHistoryRefresh(): void {
    if (!selectedId || !devToolsOpen) return
    if (historyTimer) clearTimeout(historyTimer)
    historyTimer = setTimeout(() => {
      historyTimer = null
      if (!selectedId || !devToolsOpen) return
      void loadHistory(null, false)
    }, 250)
  }

  async function loadPageActivity(id: DocumentId): Promise<void> {
    try {
      const activity = await workspace.documentActivity(id)
      if (selectedId === id) pageActivity = activity
    } catch (error) {
      if (selectedId === id) pageActivity = null
      handleUnauthorized(error)
    }
  }

  async function loadHistory(cursor: string | null, append: boolean): Promise<void> {
    if (!selectedId) return
    if (!networkOnline) {
      history = []
      historyCursor = null
      historyError = ''
      historyLoading = false
      return
    }
    const id = selectedId
    const request = ++historyRequest
    historyLoading = true
    historyError = ''
    try {
      const page = await workspace.documentEvents(id, cursor, 10)
      if (request !== historyRequest || selectedId !== id) return
      history = append ? [...history, ...page.items] : page.items
      historyCursor = page.next_cursor
    } catch (error) {
      if (request !== historyRequest || selectedId !== id) return
      if (handleUnauthorized(error)) return
      if (isNetworkError(error)) {
        history = []
        historyCursor = null
        historyError = ''
        return
      }
      historyError = errorText(error)
    } finally {
      if (request === historyRequest) historyLoading = false
    }
  }

  async function selectPage(id: DocumentId): Promise<void> {
    const folderId = pageFolderMap[id]
    if (folderId) selectedFolderId = folderId
    closeChecklistEntryEditor()
    checklistMigrationPage = null
    checklistDraft = null
    pendingChecklistFocus = null
    tableCellEdit = null
    tableColumnEditor = null
    tableColumnMenu = null
    tableCellSetup = null
    await connectDocument(id)
  }

  async function openDocumentReference(
    id: DocumentId,
    section: string | null = null,
    property: string | null = null,
  ): Promise<void> {
    if (!canReadReference(id)) {
      showWarning('You do not have access to this document.')
      return
    }
    if (id === selectedId) {
      mobileSidebarOpen = false
      if (property !== null) await focusPropertyReference(property)
      return
    }
    const folderId = pageFolderMap[id] ?? null
    const focus = section ? pageSectionFocusKey(section) : null
    // Push the new location before changing selection: the route effect would
    // otherwise replace the current entry when selectedId updates.
    pushRoute(id, folderId, focus)
    await selectPage(id)
    mobileSidebarOpen = false
    if (property !== null) await focusPropertyReference(property)
  }

  async function focusPropertyReference(path: string): Promise<void> {
    const name = path.split('.')[0]
    if (!name) return
    if (!propertiesOpen) {
      propertiesOpen = true
      cacheJson('propertiesOpen', propertiesOpen)
    }
    await tick()
    const row = document.querySelector<HTMLElement>(
      `[data-property-row="${CSS.escape(name)}"]`,
    )
    if (!row) return
    row.scrollIntoView({ block: 'center', behavior: 'smooth' })
    row.classList.add('property-row-target')
    setTimeout(() => row.classList.remove('property-row-target'), 1600)
  }

  function definePageTemplate(
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
  ): void {
    const update = document.defineShape(
      'page',
      JSON.stringify(PAGE_TEMPLATE_SECTIONS),
    )
    if (update.length > 0) pageSocket.sendUpdate(update)
  }

  function writeTemplateSection(
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
    section: string,
    value: unknown,
  ): void {
    const update = document.setSection(section, JSON.stringify(value))
    if (update.length > 0) pageSocket.sendUpdate(update)
  }

  async function createTemplatePage(
    options: PageTemplateOptions,
  ): Promise<DocumentSummary> {
    const page = await workspace.createDocument({
      ...(options.properties ?? {}),
      content_type: PAGE_CONTENT_TYPE,
    })
    const name = pageNameWithIcon(options.title, options.icon)
    const pageSections: PageSectionEntry[] = []
    if (options.introHeading) {
      const level = options.introHeadingLevel ?? 2
      pageSections.push({
        id: newSectionId(),
        type: 'text',
        value: `<h${level}>${options.introHeading}</h${level}>`,
      })
    }
    pageSections.push({
      id: newSectionId(),
      type: 'text',
      value: options.intro,
    })
    for (const section of options.extraText ?? []) {
      if (section.heading) {
        const level = section.level ?? 2
        pageSections.push({
          id: newSectionId(),
          type: 'text',
          value: `<h${level}>${section.heading}</h${level}>`,
        })
      }
      pageSections.push({
        id: newSectionId(),
        type: 'text',
        value: section.value,
      })
    }
    if (options.table) {
      if (options.tableHeading) {
        const level = options.tableHeadingLevel ?? 2
        pageSections.push({
          id: newSectionId(),
          type: 'text',
          value: `<h${level}>${options.tableHeading}</h${level}>`,
        })
      }
      pageSections.push({
        id: newSectionId(),
        type: 'table',
        table: options.table,
      })
    }
    if (options.includeChecklist !== false) {
      pageSections.push(
        options.linkedChecklist
          ? { id: newSectionId(), type: 'view' }
          : { id: newSectionId(), type: 'checklist' },
      )
    }
    await withPageSocket(page.id, async (document, pageSocket) => {
      definePageTemplate(document, pageSocket)
      writeTemplateProperties(document, pageSocket, {
        title: name,
        ...(options.userProperties ?? {}),
      })
      writeTemplatePageBlocks(document, pageSocket, pageSections)
      if (options.includeChecklist === false) return
      if (options.linkedChecklist) {
        writeTemplateSection(document, pageSocket, 'checklist', [
          {
            $ref: options.linkedChecklist.id,
            section: options.linkedChecklist.section,
          },
        ])
      } else {
        const checklist: ReferenceAnnotation[] = []
        for (const entry of options.checklist) {
          checklist.push(
            await createChecklistDocument(entry.label, entry.done, page.id),
          )
        }
        writeTemplateSection(document, pageSocket, 'checklist', checklist)
      }
    })
    pageTitles = {
      ...pageTitles,
      [page.id]: name || '📄 Untitled',
    }
    return page
  }

  async function newPage(targetFolder?: ResolvedFolder): Promise<void> {
    if (creatingPage) return
    const folder =
      targetFolder ?? selectedFolder ?? firstFolderWithFilter(pageTree)
    if (!folder) {
      editorError = 'The page index has no folder with a filter'
      return
    }
    if (!canCreateFolderKey(folder.filter.folder)) {
      editorError = `You do not have permission to create pages in ${folder.name}.`
      return
    }
    expandSidebarFolderPath(folder.id)
    creatingPage = true
    editorError = ''
    try {
      const page = await createTemplatePage({
        title: 'Untitled',
        icon: '📄',
        intro: '',
        checklist: [],
        includeChecklist: false,
        properties: { ...folder.filter },
      })
      await resolvePageTree(true)
      selectedFolderId = folder.id
      await selectPage(page.id)
      pushRoute(page.id, folder.id)
      mobileSidebarOpen = false
      showNotice(`Page created in ${folder.name}.`)
      await tick()
      selectPageTitleText()
    } catch (error) {
      editorError = errorText(error)
    } finally {
      creatingPage = false
    }
  }

  async function loadPublicWorkspace(): Promise<void> {
    indexId = null
    indexError = ''
    treeError = ''
    indexTitle = 'planrs'
    indexReady = true
    indexTree = {
      nodes: [
        {
          name: 'Shared pages',
          icon: '🌐',
          filter: {},
          children: [],
        },
      ],
    }
    indexTreeDraft.value = ''
    await resolvePageTree(true)
  }

  async function refreshUserDirectory(): Promise<void> {
    try {
      const users = await graphqlUsers()
      userDirectory = users
      cacheJson('users', users)
    } catch {
      // Keep the cached directory so offline mentions still resolve.
    }
  }

  async function loadWorkspace(): Promise<void> {
    void refreshUserDirectory()
    try {
      const indexInfo = await ensureIndexDocument()
      await connectIndex(documentId(indexInfo.id))
      void loadTrash()
      void cleanupDanglingWorkspaceData()
      void cleanupExcludedOfflinePages()
      void warmOfflineCache()
    } catch (error) {
      indexError = errorText(error)
    }
  }

  /**
   * Drop local state that references documents, folders, or relations that no
   * longer exist on the server. Both the active and trashed lists are fetched:
   * a trashed document is still readable/restorable and must keep its local
   * CRDT state and sharing relations. The cleanup runs at most once per app
   * load and never blocks boot when the server cannot answer.
   */
  async function cleanupDanglingWorkspaceData(): Promise<void> {
    if (danglingWorkspaceCleanupStarted) return
    if (publicMode || !networkOnline || !indexReady) return
    danglingWorkspaceCleanupStarted = true
    try {
      const [active, trashed] = await Promise.all([
        fetchAllPages({}, false, true),
        fetchAllPages({}, true, true),
      ])
      // WorkspaceClient falls back to the local cache on a network error. Never
      // prune from that partial snapshot.
      if (!networkOnline) return
      const keepDocumentIds = new Set<string>()
      for (const document of [...active, ...trashed]) {
        keepDocumentIds.add(document.id)
      }
      if (indexId) keepDocumentIds.add(indexId)
      if (selectedId) keepDocumentIds.add(selectedId)
      // Not on the server yet, so absent from its list; they are not stale.
      for (const id of unsyncedDocumentIds()) keepDocumentIds.add(id)
      const folderKeys = new Set(collectFolderKeys(indexTree.nodes))
      await pruneWorkspaceCaches({ keepDocumentIds, folderKeys })
      refreshLocalWorkspaceState(keepDocumentIds, folderKeys)
    } catch {
      // Cleanup is opportunistic; offline fallbacks and partial caches must
      // keep working when the server cannot answer.
    }
  }

  /** Mirror the cleaned caches into the reactive state used by the UI. */
  function refreshLocalWorkspaceState(
    keepDocumentIds: ReadonlySet<string>,
    folderKeys: ReadonlySet<string>,
  ): void {
    const relationKept = (relation: AccessRelation) => {
      if (relation.object_type === 'document') {
        return keepDocumentIds.has(relation.object_id)
      }
      if (relation.object_type === 'folder') {
        return folderKeys.has(relation.object_id)
      }
      return true
    }
    const nextRelations = accessRelations.filter(relationKept)
    const relationsChanged = nextRelations.length !== accessRelations.length
    accessRelations = nextRelations

    pageTitles = Object.fromEntries(
      Object.entries(pageTitles).filter(([id]) => keepDocumentIds.has(id)),
    ) as Record<DocumentId, string>
    pageAccessCache = Object.fromEntries(
      Object.entries(pageAccessCache).filter(([id]) =>
        keepDocumentIds.has(id),
      ),
    ) as Record<DocumentId, { read: boolean; write: boolean }>
    offlineRecent = offlineRecent.filter(
      (entry) =>
        keepDocumentIds.has(entry.id) &&
        offlinePolicyFor(entry.id) !== 'excluded',
    )
    offlineDependencyIds = offlineDependencyIds.filter((id) =>
      keepDocumentIds.has(id),
    )
    writeOfflineDependencyIds(offlineDependencyIds)
    offlinePolicies = Object.fromEntries(
      Object.entries(offlinePolicies).filter(([id]) =>
        keepDocumentIds.has(id),
      ),
    )
    if (
      offlineCacheConfigured ||
      offlineRecent.length > 0 ||
      Object.keys(offlinePolicies).length > 0
    ) {
      writeOfflinePagePolicies(offlinePolicies)
      persistOfflineSet()
    }
    offlineAccessMetas = offlineAccessMetas.filter((meta) =>
      keepDocumentIds.has(meta.id),
    )

    rebuildAccessControl()
    if (relationsChanged && indexReady) void resolvePageTree(true)
  }

  function leavePublicMode(): void {
    publicMode = false
    loginError = ''
    accessRelations = []
    hydratedDocuments = {}
    deniedReferenceIds = {}
    failedDocumentRequests.clear()
    localAuth = readJson<LocalAuth | null>('localAuth', null)
    offlineLoginAvailable = localAuth !== null
    if (localAuth) loginUsername = localAuth.username
    rebuildAccessControl()
  }

  /// A fresh server must not inherit cached workspace state from a previous
  /// database on the same origin. IndexedDB is cleared by
  /// `resetWorkspaceCaches`; this mirrors that reset in reactive state.
  function resetDeviceStateForSetup(): void {
    pendingRoute = null
    session = null
    localAuth = null
    publicMode = false
    accessRelations = []
    hydratedDocuments = {}
    deniedReferenceIds = {}
    failedDocumentRequests.clear()
    accessRelationsFetchedAt = 0
    accessRelationsFetchedFor = ''
    offlineLoginAvailable = false
    loginUsername = ''
    loginPassword = ''
    documents = []
    documentsComplete = false
    selectedId = null
    selectedFolderId = null
    profileUserId = null
    pageTitles = {}
    pageAccessCache = {}
    documentMetadata = {}
    documentDeletedAt = {}
    indexId = null
    indexTitle = 'planrs'
    indexTree = { nodes: [] }
    indexSnapshot = null
    indexReady = false
    offlineRecent = []
    offlinePolicies = {}
    offlineDependencyIds = []
    offlineAccessMetas = []
    offlineCacheConfigured = false
    managedUsers = []
    userDirectory = []
    settingsOpen = false
    rebuildAccessControl()
    if (location.hash !== '' && location.hash !== '#/') {
      window.history.replaceState(null, '', '#/')
    }
    lastAppliedHash = '#/'
  }

  /// Shared sign-in continuation for setup, invitation redemption, and login.
  async function finishSignIn(user: WhoAmI, password?: string): Promise<void> {
    session = user
    networkOnline = true
    publicMode = false
    accessRelations = []
    hydratedDocuments = {}
    deniedReferenceIds = {}
    failedDocumentRequests.clear()
    loginError = ''
    reconnectAccess()
    cacheJson('session', session)
    if (password !== undefined) saveLocalAuth(password)
    updateLocalAuthIdentity()
    refreshCollaborationIdentity()
    await refreshAccessRelations(true)
    await flushQueuedProperties()
    await loadWorkspace()
  }

  function validateSetupFields(): boolean {
    const username = setupUsername.trim()
    setupUsernameError =
      username === ''
        ? 'Enter a username.'
        : !validUsername(username)
          ? USERNAME_RULE
          : ''
    setupPasswordError =
      setupPassword.length < 8 ? 'Use at least 8 characters.' : ''
    setupPasswordConfirmError =
      setupPassword !== setupPasswordConfirm ? 'Passwords do not match.' : ''
    return (
      setupUsernameError === '' &&
      setupPasswordError === '' &&
      setupPasswordConfirmError === ''
    )
  }

  async function submitSetup(): Promise<void> {
    if (!validateSetupFields()) return
    const username = setupUsername.trim()
    if (!navigator.onLine) {
      showError('Connect to the network to create the administrator account.')
      return
    }
    setupBusy = true
    try {
      const user = await api.completeSetup(username, setupPassword)
      setupRequired = false
      window.history.replaceState(null, '', '#/')
      lastAppliedHash = '#/'
      await finishSignIn(
        { user_id: user.id, username: user.username, role: user.role },
        setupPassword,
      )
    } catch (error) {
      showError(
        isNetworkError(error)
          ? 'Creating the administrator needs a connection.'
          : errorText(error),
      )
    } finally {
      setupBusy = false
    }
  }

  async function loadInvitation(code: string): Promise<void> {
    invitationLoading = true
    invitationError = ''
    try {
      const details = await api.getInvitation(code)
      invitationUsername = details.username ?? ''
      invitationUsernamePinned = details.username_pinned
    } catch (error) {
      invitationError =
        error instanceof ApiError && (error.status === 404 || error.status === 410)
          ? 'This invitation is invalid, expired, or was cancelled.'
          : isNetworkError(error)
            ? 'Checking the invitation needs a connection.'
            : errorText(error)
    } finally {
      invitationLoading = false
    }
  }

  function validateInvitationFields(): boolean {
    const username = invitationUsername.trim()
    invitationUsernameError =
      username === ''
        ? 'Enter a username.'
        : !validUsername(username)
          ? USERNAME_RULE
          : ''
    invitationPasswordError =
      invitationPassword.length < 8 ? 'Use at least 8 characters.' : ''
    invitationPasswordConfirmError =
      invitationPassword !== invitationPasswordConfirm
        ? 'Passwords do not match.'
        : ''
    return (
      invitationUsernameError === '' &&
      invitationPasswordError === '' &&
      invitationPasswordConfirmError === ''
    )
  }

  async function joinWithInvitation(): Promise<void> {
    if (!validateInvitationFields()) return
    const code = invitationCode
    if (!code) return
    const username = invitationUsername.trim()
    if (!navigator.onLine) {
      showError('Joining a workspace needs a connection.')
      return
    }
    invitationBusy = true
    const password = invitationPassword
    try {
      const user = await api.acceptInvitation(code, username, password)
      invitationCode = null
      invitationUsername = ''
      invitationUsernamePinned = false
      invitationPassword = ''
      invitationPasswordConfirm = ''
      invitationUsernameError = ''
      invitationPasswordError = ''
      invitationPasswordConfirmError = ''
      window.history.replaceState(null, '', '#/')
      lastAppliedHash = '#/'
      await finishSignIn(
        { user_id: user.id, username: user.username, role: user.role },
        password,
      )
    } catch (error) {
      showError(
        error instanceof ApiError && error.status === 404
          ? 'This invitation is no longer available.'
          : isNetworkError(error)
            ? 'Joining a workspace needs a connection.'
            : errorText(error),
      )
    } finally {
      invitationBusy = false
    }
  }

  function leaveInvitation(): void {
    invitationCode = null
    invitationError = ''
    invitationUsername = ''
    invitationUsernamePinned = false
    invitationPassword = ''
    invitationPasswordConfirm = ''
    invitationUsernameError = ''
    invitationPasswordError = ''
    invitationPasswordConfirmError = ''
    window.history.replaceState(null, '', '#/')
    lastAppliedHash = '#/'
  }

  async function login(): Promise<void> {
    loggingIn = true
    loginError = ''
    if (!navigator.onLine) {
      try {
        await loginOffline()
      } finally {
        loggingIn = false
      }
      return
    }
    try {
      await api.login(loginUsername, loginPassword)
      const fresh = await graphqlMe()
      if (!fresh) throw new ApiError(401, 'Invalid username or password')
      session = fresh
      networkOnline = true
      publicMode = false
      reconnectAccess()
      cacheJson('session', session)
      saveLocalAuth(loginPassword)
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
      await refreshAccessRelations(true)
      await flushQueuedProperties()
      await loadWorkspace()
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        loginError = 'Invalid username or password'
      } else if (isNetworkError(error)) {
        networkOnline = false
        offlineLoginAvailable = localAuth !== null
        if (localAuth && (await loginOffline())) {
          return
        }
        loginError =
          'You are offline. Sign in again when the connection returns.'
      } else {
        loginError = errorText(error)
      }
    } finally {
      loggingIn = false
    }
  }

  async function runManyUpdates(): Promise<void> {
    if (!selectedId || !stressSection) {
      stressStatus = 'Select a page with a string section first'
      return
    }
    if (!requireLocalWrite()) return
    stressRunning = true
    stressStatus = 'Resyncing the latest state before writing…'
    const section = stressSection
    const count = Math.max(1, Math.min(200, Math.floor(Number(stressCount) || 0)))
    let expected = ''
    try {
      await connectDocument(selectedId, 'document')
      const activeDocument = crdt
      const activeSocket = socket
      if (!activeDocument || !activeSocket || connectionStatus !== 'open') {
        throw new Error('the reconnect did not finish loading the latest state')
      }
      for (let index = 0; index < count; index += 1) {
        expected = `stress-${Date.now()}-${index}`
        const update = activeDocument.setSection(section, JSON.stringify(expected))
        if (update.length > 0) activeSocket.sendUpdate(update)
      }
      refreshSnapshot()
      const reply = await activeSocket.requestSection(section)
      if (!reply.present || reply.value !== expected) {
        throw new Error(
          `server has ${JSON.stringify(reply.value)}, expected ${JSON.stringify(expected)}`,
        )
      }
      stressStatus = `Server confirmed ${expected} after ${count} updates. Reconnecting…`
      activeSocket.close()
      connectToken += 1
      await new Promise((resolve) => setTimeout(resolve, 150))
      await connectDocument(selectedId, 'document')
      const restored = snapshot.sections[section]
      if (restored !== expected) {
        throw new Error(
          `reconnected state has ${JSON.stringify(restored)}, expected ${JSON.stringify(expected)}`,
        )
      }
      stressStatus = `PASS: reconnect restored ${expected} after ${count} updates.`
    } catch (error) {
      stressStatus = `FAIL: ${errorText(error)}`
      editorError = errorText(error)
    } finally {
      stressRunning = false
    }
  }

  async function runLargeUpdate(): Promise<void> {
    if (!selectedId || !stressSection) {
      largeStatus = 'Select a page with a string section first'
      return
    }
    if (!requireLocalWrite()) return
    largeRunning = true
    largeStatus = 'Resyncing the latest state before writing…'
    const section = stressSection
    const value = 'L'.repeat(320 * 1024)
    try {
      await connectDocument(selectedId, 'document')
      const activeDocument = crdt
      const activeSocket = socket
      if (!activeDocument || !activeSocket || connectionStatus !== 'open') {
        throw new Error('the reconnect did not finish loading the latest state')
      }
      const update = activeDocument.setSection(section, JSON.stringify(value))
      if (update.length === 0) throw new Error('the local update was empty')
      largeStatus = `Local update is ${update.length.toLocaleString()} bytes; ${
        update.length > CHUNK_SIZE ? 'sending YRSCHNK1 chunks' : 'sending one frame'
      }…`
      activeSocket.sendUpdate(update)
      refreshSnapshot()
      const reply = await activeSocket.requestSection(section, 60_000)
      if (typeof reply.value !== 'string' || reply.value.length !== value.length) {
        throw new Error('server did not return the full large section value')
      }
      largeStatus = `Server received ${reply.value.length.toLocaleString()} bytes. Reconnecting to verify the chunked initial state…`
      activeSocket.close()
      connectToken += 1
      await new Promise((resolve) => setTimeout(resolve, 150))
      await connectDocument(selectedId, 'document')
      const restored = snapshot.sections[section]
      if (typeof restored !== 'string' || restored.length !== value.length) {
        throw new Error('reconnected state did not contain the full large section value')
      }
      largeStatus = `PASS: ${update.length.toLocaleString()} byte update reassembled; reconnect restored ${restored.length.toLocaleString()} bytes.`
    } catch (error) {
      largeStatus = `FAIL: ${errorText(error)}`
      editorError = errorText(error)
    } finally {
      largeRunning = false
    }
  }

  function handleBrowserOnline(): void {
    networkOnline = true
    void (async () => {
      await refreshAccessRelations(true)
      await flushQueuedProperties()
      await resolvePageTree(true)
      await cleanupExcludedOfflinePages()
      await warmOfflineCache()
    })()
  }

  function handleBrowserOffline(): void {
    // Flush the last full list before replacing it with the filtered subset.
    if (workspaceCacheTimer) {
      clearTimeout(workspaceCacheTimer)
      workspaceCacheTimer = null
    }
    if (documentsComplete) cacheJson('documents', documents)
    documentsComplete = false
    networkOnline = false
    // Restrict the sidebar to the rotating offline set as soon as the
    // connection drops.
    documents = filterReadableDocuments(offlineFilteredDocuments(documents))
    rebuildAccessControl()
  }

  onMount(() => {
    if (
      offlineCacheConfigured ||
      offlineRecent.length > 0 ||
      Object.keys(offlinePolicies).length > 0
    ) {
      persistOfflineSet()
    }
    const uninstallTouchDrag = installTouchDrag()
    const uninstallCaretActivation = installCaretActivationGuard()
    const onlineListener = () => handleBrowserOnline()
    const offlineListener = () => handleBrowserOffline()
    const hashListener = () => void handleHashChange()
    const focusInListener = (event: FocusEvent) => handleSectionFocusIn(event)
    const focusOutListener = (event: FocusEvent) => handleSectionFocusOut(event)
    const caretActivationListener = () => publishActiveTextAwareness()
    const selectionChangeListener = () => {
      syncFlowSectionFocus()
      refreshCollabSelection()
      containEscapedSelectAll()
    }
    const pointerDownListener = (event: PointerEvent) => {
      pointerSelectAllContainer =
        selectAllScope(event.target)?.container ?? null
      handlePropertyPointerDown(event)
    }
    const selectStartListener = (event: Event) => handleSelectStart(event)
    const resizeListener = () => handleWindowResize()
    const internalDragListener = (event: DragEvent) =>
      suppressInternalDrag(event)
    const storageListener = (event: StorageEvent) => {
      if (event.key !== 'planrs:offline:session') return
      try {
        const next = event.newValue
          ? (JSON.parse(event.newValue) as WhoAmI)
          : null
        session = next
        if (next) {
          updateLocalAuthIdentity()
          refreshCollaborationIdentity()
          void refreshAccessRelations(true)
        } else {
          closeSettings()
        }
      } catch {
        // Ignore malformed cross-tab session data.
      }
    }
    window.addEventListener('online', onlineListener)
    window.addEventListener('offline', offlineListener)
    window.addEventListener('hashchange', hashListener)
    window.addEventListener('resize', resizeListener)
    window.addEventListener('storage', storageListener)
    window.addEventListener('pointerdown', pointerDownListener, true)
    document.addEventListener('focusin', focusInListener)
    document.addEventListener('focusout', focusOutListener)
    document.addEventListener('selectionchange', selectionChangeListener)
    document.addEventListener(CARET_ACTIVATED_EVENT, caretActivationListener)
    document.addEventListener('selectstart', selectStartListener, true)
    // Reorder drags must never fall back to the browser's text drop.
    document.addEventListener('drop', internalDragListener, true)
    // Keep the WASM authorization model subscribed to authoritative relation
    // snapshots even when no document is open.
    const unsubscribeAccess = workspace.subscribeAccess(applyAccessRelations)
    // The sidebar dot represents the physical socket, not the currently open
    // page, so it stays accurate on folder screens and while pages reconnect.
    const unsubscribeConnection = subscribeConnectionStatus((status, detail) => {
      transportStatus = status
      transportDetail = detail
      if (connectionMenuOpen) void refreshPendingSyncCount()
    })

    void (async () => {
      try {
        await initWasm()
      } catch (error) {
        bootError = `WASM failed to load: ${errorText(error)}`
      }
      // An access snapshot may have arrived while WASM was loading.
      rebuildAccessControl()

      // A fresh workspace belongs to the first visitor. The setup screen is
      // shown before any login or cached-session path so no generated
      // credentials are ever needed.
      try {
        setupRequired = (await api.setupStatus()).required
      } catch (error) {
        if (isNetworkError(error)) networkOnline = false
      }
      if (setupRequired) {
        // A workspace without accounts cannot own any cached page, route, or
        // session on this device. Drop them before the admin screen so the
        // first authenticated load starts from the freshly seeded workspace.
        await resetWorkspaceCaches()
        resetDeviceStateForSetup()
        booting = false
        return
      }

      // An invitation link is redeemable before signing in and always wins
      // over a cached session so the visitor can create their own account.
      const pendingInvite = pendingRoute?.inviteCode ?? null
      if (pendingInvite) {
        invitationCode = pendingInvite
        await loadInvitation(pendingInvite)
        booting = false
        return
      }

      // Offline-first boot: when a previous session is cached, render the
      // local workspace immediately and validate the session in the
      // background. The server becomes the source of truth again as sockets
      // reconnect and merge their state.
      const cachedSession = readJson<WhoAmI | null>('session', null)
      if (cachedSession) {
        session = cachedSession
        updateLocalAuthIdentity()
        applyOfflineAccessContext()
        await refreshAccessRelations()
        rebuildAccessControl()
        try {
          await loadWorkspace()
        } finally {
          booting = false
        }
        try {
          const fresh = await graphqlMe()
          if (!fresh) throw new ApiError(401, 'Session expired')
          networkOnline = true
          session = fresh
          cacheJson('session', fresh)
          updateLocalAuthIdentity()
          refreshCollaborationIdentity()
          await refreshAccessRelations()
          void flushQueuedProperties()
        } catch (error) {
          if (handleUnauthorized(error)) {
            if (await enterPublicMode()) return
            // The cached session is stale; the login form takes over.
          } else if (isNetworkError(error)) {
            networkOnline = false
          }
        }
        return
      }

      try {
        const fresh = await graphqlMe()
        if (!fresh) throw new ApiError(401, 'Unauthorized')
        session = fresh
        networkOnline = true
        cacheJson('session', session)
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
        await refreshAccessRelations()
        await flushQueuedProperties()
        await loadWorkspace()
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          if (await enterPublicMode()) return
          handleUnauthorized(error)
        } else if (isNetworkError(error)) {
          networkOnline = false
          if (localAuth) {
            offlineLoginAvailable = true
            loginUsername = localAuth.username
          } else {
            bootError =
              'You are offline and this workspace has not been cached yet.'
          }
        } else {
          bootError = errorText(error)
        }
      } finally {
        booting = false
      }
    })()
    return () => {
      uninstallTouchDrag()
      uninstallCaretActivation()
      window.removeEventListener('online', onlineListener)
      window.removeEventListener('offline', offlineListener)
      window.removeEventListener('hashchange', hashListener)
      window.removeEventListener('resize', resizeListener)
      window.removeEventListener('storage', storageListener)
      window.removeEventListener('pointerdown', pointerDownListener, true)
      document.removeEventListener('focusin', focusInListener)
      document.removeEventListener('focusout', focusOutListener)
      document.removeEventListener('selectionchange', selectionChangeListener)
      document.removeEventListener(
        CARET_ACTIVATED_EVENT,
        caretActivationListener,
      )
      document.removeEventListener('selectstart', selectStartListener, true)
      document.removeEventListener('drop', internalDragListener, true)
      unsubscribeAccess()
      unsubscribeConnection()
      if (historyTimer) clearTimeout(historyTimer)
      if (pageMetaRefreshTimer) clearTimeout(pageMetaRefreshTimer)
      if (noticeTimer) clearTimeout(noticeTimer)
      if (titleSaveTimer) clearTimeout(titleSaveTimer)
      if (indexResolveTimer) clearTimeout(indexResolveTimer)
      if (workspaceCacheTimer) clearTimeout(workspaceCacheTimer)
      socket?.close()
      indexSocket?.close()
      for (const metadataSocket of metadataSockets.values()) {
        metadataSocket.close()
      }
      metadataSockets.clear()
      stopReferenceValueSubscriptions()
      stopReferenceResolvers(true)
      stopTableSubscriptions()
      destroyCollaboration()
    }
  })
</script>

{#snippet gripIcon()}<Icon name="grip" />{/snippet}

{#snippet checklistEntryEditorPanel()}
  {#if checklistEntryEditor}
    <ChecklistEntryEditorPanel
      editor={checklistEntryEditor}
      pageOptions={checklistEntryPageOptions}
      labelOptions={checklistEntryLabelOptions}
      doneOptions={checklistEntryDoneOptions}
      unpublished={checklistEntryEditorUnpublished(checklistEntryEditor)}
      canWriteTarget={canWriteReference}
      onclose={closeChecklistEntryEditor}
      onChoosePage={chooseChecklistEntryPage}
      onOpenNewProperty={openChecklistEntryNewProperty}
      onCloseNewProperty={closeChecklistEntryNewProperty}
      onCreateProperty={() => void createChecklistEntryBooleanProperty()}
      onSave={() => void saveChecklistEntryEditor()}
    />
  {/if}
{/snippet}

{#snippet tableHeaderSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const column = args.config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    <div class="table-column-head">
      {#if pageCanWrite}
        <!-- The header is one control: a press opens the column's menu, and a
             press that travels drags the column instead (FR-TABLE-049,
             FR-TABLE-053). A mouse drag takes the synthetic path because a
             browser's own drag does not start from a button everywhere. -->
        <button
          type="button"
          class="table-column-button"
          data-table-column={column.id}
          data-mouse-drag-fallback={tableCellEdit === null ? '' : undefined}
          aria-haspopup="menu"
          aria-expanded={tableColumnMenu?.columnId === column.id}
          aria-controls={tableColumnMenu?.columnId === column.id
            ? 'table-column-menu'
            : undefined}
          title="Column actions"
          onkeydown={(event) =>
            handleTableColumnHeaderKeydown(event, column.id)}
          onclick={(event) =>
            toggleTableColumnMenu(
              event.currentTarget,
              column.id,
              event.detail === 0,
            )}
        >
          <span class="table-column-name">{column.name}</span>
          <span class="table-column-meta-row">
            <span class="table-column-meta">{column.type}</span>
            <span class="table-column-more" aria-hidden="true">⋯</span>
          </span>
        </button>
      {:else}
        <div class="table-column-button">
          <span class="table-column-name">{column.name}</span>
          <span class="table-column-meta">{column.type}</span>
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet tableToolsHeaderSnippet(args: { sectionId: string })}
  {#if pageCanWrite}
    <button
      type="button"
      class="table-ghost-add"
      data-table-add-column={args.sectionId}
      title="Add column"
      aria-label="Add column"
      onclick={() =>
        openNewTableColumn(
          null,
          `[data-table-add-column="${args.sectionId}"]`,
        )}
    >
      +
    </button>
  {/if}
{/snippet}

{#snippet tableActionsSnippet(args: {
  sectionId: string
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const row = args.context.row.original}
  {#if pageCanWrite}
    <button
      type="button"
      class="table-row-drag table-row-drag-outside"
      tabindex="-1"
      draggable={tableCellEdit === null}
      data-touch-drag={tableCellEdit === null ? 'immediate' : undefined}
      data-mouse-drag-fallback
      data-table-row-drag={row.$ref}
      title={`Reorder row ${tableRowLabel(row.$ref)} (Alt+↑/↓)`}
      aria-label={`Reorder row ${tableRowLabel(row.$ref)}`}
      onkeydown={(event) => handleTableRowReorderKeydown(event, row.$ref)}
    >
      {@render gripIcon()}
    </button>
    <div class="table-row-tools">
      <button
        type="button"
        class="row-action table-row-delete"
        data-touch-drag-ignore
        title="Remove row"
        aria-label="Remove table row"
        onclick={() => void removeTableRow(row)}
      >
        {@render trashIcon()}
      </button>
    </div>
  {/if}
{/snippet}

{#snippet viewTableHeaderSnippet(args: {
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const column = args.config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    <div class="table-column-head">
      <div class="table-column-button">
        <span class="table-column-name">{column.name}</span>
        <span class="table-column-meta">{column.type}</span>
      </div>
    </div>
  {/if}
{/snippet}

{#snippet viewTableCellSnippet(args: {
  config: TableSectionConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const config = args.config}
  {@const row = args.context.row.original}
  {@const column = config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    {@const cellValue = viewTableCellValue(config, row.$ref, column)}
    {@const cellRedacted = tableCellRedacted(config, row.$ref, column)}
    {@const cellReference = tableCellReferenceDisplay(
      config,
      row.$ref,
      column,
      tableRowPageIds,
    )}
    {@const cellSelectionKey = tableCellKey(row.$ref, column.id)}
    {@const cellSelections = cellRedacted
      ? []
      : (remoteSelections[cellSelectionKey] ?? [])}
    {@const cellFocusUsers = remoteCellFocus[cellSelectionKey] ?? []}
    {@const cellReferenceColor =
      cellSelections.find(
        (selection) =>
          selection.references.length > 0 && selection.ranges.length === 0,
      )?.color ?? null}
    {@const cellSelectionText = tableCellSelectionText(cellValue, {
      documents: propertyDocumentOptions,
      users: propertyUserOptions,
    })}
    <ViewTableCell
      rowRef={row.$ref}
      columnId={column.id}
      remoteFocused={cellFocusUsers.length > 0}
      remoteFocusColor={cellFocusUsers[0]?.color}
      remoteSelectionColor={cellReferenceColor}
      onNavigate={(direction, cell) =>
        moveViewTableCellFocus(config, row.$ref, column, direction, cell)}
    >
      {#if cellSelections.length > 0}
        <RemoteTextSelection
          text={cellSelectionText ?? ''}
          selections={cellSelections}
          fallback="chip"
          mode={cellSelectionText === null ? 'chip' : 'both'}
        />
      {/if}
      {#if tableCellDisplayEmpty(cellValue) && !cellRedacted}
        <span class="muted">—</span>
      {:else}
        <PropertyValueDisplay
          value={cellValue}
          documents={propertyDocumentOptions}
          users={propertyUserOptions}
          referenceValues={referenceValues}
          redacted={cellRedacted}
          referenceTarget={cellReference?.$ref ?? null}
          referenceProperty={cellReference?.path}
          referenceAccess={referenceDisplayAccess}
          booleanLabel={column.name}
          onOpenDocument={(id, section, property) =>
            void openDocumentReference(id, section, property)}
          onOpenUser={openUserProfile}
        />
      {/if}
    </ViewTableCell>
  {/if}
{/snippet}

{#snippet tableCellSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  {@const row = args.context.row.original}
  {@const column = args.config.columns.find(
    (entry) => entry.id === args.context.column.id,
  )}
  {#if column}
    {@const cellValue = tableCellValueFrom(args.config, row.$ref, column)}
    {@const cellRedacted = tableCellRedacted(args.config, row.$ref, column)}
    {@const cellReference = tableCellReferenceDisplay(
      args.config,
      row.$ref,
      column,
      tableRowPageIds,
    )}
    {@const cellSelectionKey = tableCellKey(row.$ref, column.id)}
    {@const cellSelections = cellRedacted
      ? []
      : (remoteSelections[cellSelectionKey] ?? [])}
    {@const cellFocusUsers = remoteCellFocus[cellSelectionKey] ?? []}
    {@const cellReferenceColor =
      cellSelections.find(
        (selection) =>
          selection.references.length > 0 && selection.ranges.length === 0,
      )?.color ?? null}
    {@const cellSelectionText = tableCellSelectionText(cellValue, {
      documents: propertyDocumentOptions,
      users: propertyUserOptions,
    })}
    {@const editing =
      pageCanWrite &&
      tableCellEdit?.sectionId === args.sectionId &&
      tableCellEdit.rowRef === row.$ref &&
      tableCellEdit.columnId === column.id}
    {@const cellBinding = linkedTableCellConfig(args.config, row.$ref, column)}
    {@const hasLinkAction = pageCanWrite && cellBinding !== null}
    {@const cellTypeMismatch =
      cellBinding !== null &&
      !cellRedacted &&
      tableCellIsColumnBinding(cellBinding, row.$ref, column) &&
      tableCellValueForColumn(cellValue, column.type).mismatch}
    {@const cellDisplayValue =
      cellValue === undefined && hasLinkAction && column.type === 'boolean'
        ? defaultTablePropertyValue(column.type)
        : cellValue}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="table-cell"
      class:is-editing={editing}
      class:remote-cell-focus={cellFocusUsers.length > 0}
      class:remote-selection-tint={cellReferenceColor !== null}
      class:has-link-action={hasLinkAction}
      class:type-mismatch={cellTypeMismatch}
      title={cellTypeMismatch
        ? `This value is not a valid ${tableColumnType(column.type)}. Edit the cell to replace it.`
        : undefined}
      data-table-cell={cellSelectionKey}
      data-table-row-ref={row.$ref}
      data-table-column-id={column.id}
      data-selection-key={cellSelectionKey}
      data-selection-private="true"
      style:--cell-focus-color={cellFocusUsers[0]?.color}
      style:--remote-selection-color={cellReferenceColor ?? undefined}
      role={pageCanWrite && !editing ? 'button' : undefined}
      tabindex={editing ? -1 : 0}
      onpointerdown={handleTableCellPointerDown}
      onclickcapture={(event) =>
        handleTableCellClickCapture(event, row.$ref, column, editing)}
      onclick={(event) =>
        handleTableCellClick(event, row.$ref, column, editing)}
      onkeydown={(event) => {
        if (editing) return
        handleTableCellKeydown(event, row.$ref, column)
      }}
    >
      {#if cellSelections.length > 0}
        <RemoteTextSelection
          text={cellSelectionText ?? ''}
          selections={cellSelections}
          fallback="chip"
          mode={cellSelectionText === null ? 'chip' : 'both'}
        />
      {/if}
      {#if tableCellDisplayEmpty(cellDisplayValue) && !cellRedacted}
        <span class="muted">—</span>
      {:else}
        <PropertyValueDisplay
          value={cellDisplayValue}
          documents={propertyDocumentOptions}
          users={propertyUserOptions}
          referenceValues={referenceValues}
          redacted={cellRedacted}
          referenceTarget={cellReference?.$ref ?? null}
          referenceProperty={cellReference?.path}
          referenceAccess={referenceDisplayAccess}
          booleanLabel={column.name}
          onToggleBoolean={tableCellCanWrite(row.$ref, column)
            ? (next) =>
                void saveTableCell(row.$ref, column, {
                  type: 'boolean',
                  value: next,
                })
            : undefined}
          onOpenDocument={(id, section, property) =>
            void openDocumentReference(id, section, property)}
          onOpenUser={openUserProfile}
        />
      {/if}
      {#if editing}
        {@const pendingEdit = tableCellSaves.pending(cellSelectionKey)}
        <!-- The surface is shown before its field is focused: a field in a
             surface that is not displayed yet cannot take focus. It is
             focusable itself so a press on its blank part keeps focus inside
             the editor instead of closing it. -->
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="table-cell-editor"
          role="group"
          aria-label="Edit cell value"
          tabindex="-1"
          use:floatCellEditor={cellEditorMinWidth(
            propertyEntry(tableCellEditorValue(row.$ref, column)).type,
          )}
          use:focusTableCellEditorOnMount
          onfocusout={(event) => {
            if (
              event.currentTarget.contains(event.relatedTarget as Node | null)
            ) {
              return
            }
            // Closing would drop a draft that could not be saved, with its
            // reason. The writer is free to leave; the editor just stays.
            if (tableCellDraftInvalid()) return
            finishTableCellEdit()
          }}
          onkeydown={(event) =>
            handleTableCellEditorKeydown(event, row.$ref, column)}
        >
          <PropertyValueEditor
            value={pendingEdit
              ? pendingEdit.value
              : tableCellEditorValue(row.$ref, column)}
            documents={linkOptions}
            users={propertyUserOptions}
            readOnly={!tableCellCanWrite(row.$ref, column)}
            showType={false}
            multiline
            commitInPlace
            ondone={() => finishTableCellEdit(true)}
            oninvalid={(field) => {
              tableCellInvalidDraft = {
                field,
                raw:
                  field instanceof HTMLInputElement ||
                  field instanceof HTMLTextAreaElement
                    ? field.value
                    : '',
              }
            }}
            loadReferenceTarget={(id) =>
              loadReferenceTarget(id as DocumentId)}
            onNavigate={(direction) =>
              focusAdjacentTableCell(row.$ref, column, direction)}
            onchange={(next) => {
              const target = tableCellSaveTarget(row.$ref, column)
              if (!target) return
              void tableCellSaves.save(cellSelectionKey, next, (value) =>
                storeTableCell(target, value),
              )
            }}
          />
          {#if hasLinkAction}
            <button
              type="button"
              class="table-cell-link-action"
              title="Change linked property"
              aria-label="Change linked property"
              onpointerdown={(event) => event.preventDefault()}
              onclick={(event) => {
                event.stopPropagation()
                openTableCellSetup(row.$ref, column)
              }}
            >
              {@render clipIcon()}
            </button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet tableColumnEditorPanel()}
  {#if tableColumnEditor}
    <TableColumnEditorPanel
      editor={tableColumnEditor}
      unpublished={tableColumnEditorUnpublished(tableColumnEditor)}
      onclose={dismissTableColumnEditor}
      onchange={(draft) => {
        if (!tableColumnEditor) return
        Object.assign(tableColumnEditor, draft, { error: '' })
      }}
      onSave={() => void saveTableColumn()}
      onRemove={() => removeTableColumn()}
    />
  {/if}
  {#if tableColumnMenu}
    {@const menuIndex = tableConfig.columns.findIndex(
      (entry) => entry.id === tableColumnMenu?.columnId,
    )}
    {#if menuIndex !== -1}
      <!-- The values fall back instead of failing: a prop can still be read
           while the menu is being taken down, after its state is cleared. -->
      <TableColumnMenu
        anchor={tableColumnMenu?.anchor ?? ''}
        name={tableConfig.columns[menuIndex]?.name ?? ''}
        enter={tableColumnMenu?.enter ?? false}
        canMoveLeft={menuIndex > 0}
        canMoveRight={menuIndex < tableConfig.columns.length - 1}
        hasWidth={tableColumnMenu?.hasWidth ?? false}
        anyWidth={tableColumnMenu?.anyWidth ?? false}
        onclose={closeTableColumnMenu}
        onaction={runTableColumnMenuAction}
      />
    {/if}
  {/if}
{/snippet}

{#snippet tableCellSetupPanel()}
  {#if tableCellSetup}
    <TableCellSetupPanel
      editor={tableCellSetup}
      pageOptions={tableCellDocOptions}
      fieldOptions={tableCellAttributeOptions}
      linked={Boolean(
        tableConfig.cells[
          tableCellKey(tableCellSetup.rowRef, tableCellSetup.columnId)
        ],
      )}
      unpublished={tableCellSetupUnpublished(tableCellSetup)}
      onclose={closeTableCellSetup}
      onChooseDoc={chooseTableCellDoc}
      onChooseProperty={chooseTableCellProperty}
      onCreateRowPage={() => void createTableRowPage()}
      onOpenNewProperty={openTableCellNewProperty}
      onClearProperty={() => void clearTableCellProperty()}
      onCreateProperty={() => void createTableCellProperty()}
      onCloseNewProperty={closeTableCellNewProperty}
      onLink={() => void linkTableCellProperty()}
    />
  {/if}
{/snippet}

{#snippet viewSourceEditorPanel()}
  {#if viewSourceEditor}
    <ViewSourceEditorPanel
      editor={viewSourceEditor}
      pageOptions={viewSourcePageOptions}
      showUnlink={viewEditorLink(viewSourceEditor) !== null}
      unpublished={viewSourceEditorUnpublished(viewSourceEditor)}
      onclose={() => closeViewSourceEditor()}
      onChoosePage={(id) => void refreshViewSourceSections(id)}
      onClear={() => void clearViewSource()}
      onSave={() => void saveViewSource()}
    />
  {/if}
{/snippet}

{#snippet trashIcon()}<Icon name="trash" />{/snippet}

{#snippet clipIcon()}<Icon name="clip" />{/snippet}

{#snippet pageSectionDropzone(index: number)}
  <div
    class="page-section-dropzone"
    class:available={pageSectionDrag !== null}
    class:active={pageSectionDrop?.index === index}
    data-drop-proxy
    aria-hidden="true"
    ondragover={(event) => dragOverPageSection(event, index)}
    ondrop={(event) => dropPageSection(event, index)}
  ></div>
{/snippet}

<svelte:window
  ondragend={endDrag}
  onpointerdown={() => {
    pointerGestureActive = true
  }}
  onpointerup={() => {
    pointerGestureActive = false
  }}
  onpointercancel={() => {
    pointerGestureActive = false
  }}
  onblur={() => {
    pointerGestureActive = false
  }}
  onbeforeinput={() => {
    // Typing is a newer edit than a section command or a checklist paste.
    pendingSectionCommandUndo = null
    pendingChecklistPasteUndo = null
    pendingChecklistIndentHistory = null
  }}
  onpastecapture={() => { pendingChecklistPasteUndo = null }}
  onkeydowncapture={(event) => {
    if (event.defaultPrevented) return
    const pendingIndentHistory = pendingChecklistIndentHistory
    if (pendingIndentHistory) {
      const target = event.target
      // A pointer reorder can leave focus in the page text instead of a label.
      const insideLabel =
        target instanceof Element &&
        target.closest('.checklist .rich-text-content, [data-flow-editor]') !==
          null
      const key = event.key.toLowerCase()
      const undo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        key === 'z'
      const redo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        (key === 'y' || (key === 'z' && event.shiftKey))
      if (
        insideLabel &&
        ((undo && pendingIndentHistory === 'undo') ||
          (redo && pendingIndentHistory === 'redo'))
      ) {
        event.preventDefault()
        event.stopPropagation()
        pendingChecklistIndentHistory = undo ? 'redo' : 'undo'
        void stepPageHistory(undo ? 'undo' : 'redo')
        return
      }
      // Keys the editor handles itself, such as Enter, never reach
      // beforeinput, yet they are newer edits than the pending step.
      if (
        !undo &&
        !redo &&
        !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)
      ) {
        pendingChecklistIndentHistory = null
      }
    }
    if (!pendingChecklistPasteUndo) return
    const undoShortcut = (event.metaKey || event.ctrlKey) && !event.altKey &&
      !event.shiftKey && event.key.toLowerCase() === 'z'
    // Keys the editor handles itself never reach beforeinput, yet they are
    // newer edits than the pending paste or cut.
    if (
      !undoShortcut &&
      !(event.metaKey || event.ctrlKey) &&
      !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)
    ) {
      pendingChecklistPasteUndo = null
      return
    }
    const target = event.target
    const insidePage = target instanceof Element &&
      (target === document.body || Boolean(target.closest('.page-selection-bridge'))) &&
      !target.closest('input, textarea')
    if (!undoShortcut || !insidePage) return
    event.preventDefault()
    event.stopPropagation()
    pendingChecklistPasteUndo()
  }}
  oncontextmenu={() => {
    if (contextMenu) closeContextMenu()
  }}
  onkeydown={(event) => {
    if (handlePageHistoryShortcut(event)) return
    if (pendingSectionCommandUndo) {
      const commandUndo = pendingSectionCommandUndo
      const undoShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'z'
      const target = event.target
      const typingField =
        target instanceof Element &&
        target.closest('input, textarea') !== null
      if (undoShortcut && !event.defaultPrevented && !typingField) {
        // A focused editor handles this itself so it can also restore the
        // command text. This path covers a command that moved focus to a new
        // section editor or removed the source section entirely.
        event.preventDefault()
        commandUndo()
        return
      }
    }
    if (
      event.key === 'Escape' &&
      pageReorderMode &&
      !arrangeShortcutsBlocked()
    ) {
      event.preventDefault()
      exitArrangeMode()
      return
    }
    handleSidebarKeydown(event)
    if (event.defaultPrevented) return
    handleTextSelectAll(event)
    if (event.defaultPrevented) return
    const selectionOffset = arrangeSelectionOffset(event)
    if (
      pageReorderMode &&
      !arrangeShortcutsBlocked() &&
      !isTextEntryTarget(event.target) &&
      selectionOffset !== null
    ) {
      event.preventDefault()
      moveArrangeSelection(selectionOffset)
      return
    }
    const arrangeOffset = arrangeMoveOffset(event)
    if (
      pageReorderMode &&
      arrangeActiveSection &&
      !arrangeShortcutsBlocked() &&
      !isTextEntryTarget(event.target) &&
      arrangeOffset !== null
    ) {
      event.preventDefault()
      void movePageSection(arrangeActiveSection, arrangeOffset)
      return
    }
    if (event.key === 'Escape') {
      if (mobileSidebarOpen) {
        mobileSidebarOpen = false
        return
      }
      if (connectionMenuOpen) {
        connectionMenuOpen = false
        return
      }
      if (checklistEntryEditor) {
        closeChecklistEntryEditor()
        return
      }
      if (tableColumnMenu) {
        closeTableColumnMenu(true)
        return
      }
      if (tableColumnEditor) {
        closeTableColumnEditor()
        return
      }
      if (tableCellSetup) {
        closeTableCellSetup()
        return
      }
      if (tableCellEdit) {
        finishTableCellEdit(true)
        return
      }
      if (emojiDrawer.open) {
        emojiDrawer.close()
        return
      }
      if (confirmDialog) {
        closeConfirm()
        return
      }
      // The share dialog handles its own dismissal; Escape inside it must not
      // also clear the selection or collapse panels behind it.
      if (shareTarget) return
      if (settingsOpen) {
        closeSettings()
        return
      }
      if (pageReorderMode && !arrangeShortcutsBlocked()) {
        exitArrangeMode()
        return
      }
      devToolsOpen = false
      trashOpen = false
      contextMenu = null
      if (selectedPageIds.length > 0 || selectedFolderIds.length > 0) {
        clearSelection()
      }
    }
  }}
/>

<div
  class="app-shell"
  class:auth-mode={authMode}
  class:sidebar-resizing={sidebarResizing}
  class:sidebar-open={mobileSidebarOpen}
  style={`--sidebar-width: ${sidebarWidth}px`}
>
  <Sidebar
    bind:mobileSidebarOpen
    bind:documentSearchQuery
    {connectionDetail}
    {connectionLabel}
    {connectionMenuOpen}
    {connectionOnline}
    {creatingPage}
    {dragging}
    {dropTargetId}
    {dropPosition}
    {indexError}
    {indexReady}
    {isAdmin}
    {pendingSyncLabel}
    {publicMode}
    {renamingFolderId}
    {renamingPageId}
    {searchActive}
    {selectedFolder}
    {selectedFolderId}
    {selectedFolderIds}
    selectedId={settingsOpen ? null : selectedId}
    {selectedPageIds}
    {session}
    sidebarRows={sidebarRenderRows}
    {sidebarWidth}
    {transportDetail}
    {trashDocuments}
    {trashError}
    {trashGroups}
    {trashLoading}
    {trashOpen}
    {treeResolving}
    {workspaceTitle}
    {beginFolderDrag}
    {beginPageDrag}
    {beginSidebarResize}
    {cancelFolderEdit}
    {cancelPageRename}
    {canCreateFolderKey}
    {canWriteReference}
    {clearDocumentSearch}
    {clearSelection}
    {closeContextMenu}
    {createFolder}
    {displayUsername}
    {documentDisplayTitle}
    {dragOverFolder}
    {dragOverPage}
    {dragOverRoot}
    {dropOnFolder}
    {dropOnPage}
    {dropOnRoot}
    {endSidebarResize}
    {folderMenuVisible}
    {handleConnectionToggle}
    {handleFolderClick}
    {handlePageClick}
    {handleSidebarResizeKeydown}
    {leavePublicMode}
    {moveSidebarResize}
    {newPage}
    {openContextMenu}
    {openFolderContextMenu}
    {openFolderIconPicker}
    {openPageContextMenu}
    {openSettings}
    {openTrashedPage}
    {openUserProfile}
    {pageMenuVisible}
    {pageTitle}
    {resetSidebarWidth}
    {restoreTrashedPage}
    {saveFolderRename}
    {savePageRename}
    {startCreateFolder}
    {startFolderRename}
    {startPageRename}
    collapsedFolderIds={sidebarCollapsedFolders}
    toggleFolderCollapsed={toggleSidebarFolder}
    {toggleTrash}
  />

  {#if mobileSidebarOpen}
    <button
      type="button"
      class="sidebar-backdrop"
      aria-label="Close sidebar"
      onclick={() => {
        clearSelection()
        mobileSidebarOpen = false
      }}
    ></button>
  {/if}

  <main
    class="main"
    ondragovercapture={handlePageDragOver}
    ondropcapture={handlePageDrop}
  >
    <Topbar
      {mobileSidebarOpen}
      {breadcrumbItems}
      {awarenessUsers}
      {selectedId}
      {profileUserId}
      {settingsOpen}
      canSharePage={selectedId ? canSharePage(selectedId) : false}
      {selectedDeletedAt}
      {selectedOffline}
      {selectedOfflineLabel}
      {selectedOfflineStatus}
      offlineMenuOpen={contextMenu?.target.kind === 'offline-page'}
      {session}
      {pageCanWrite}
      {bulkBusy}
      folder={selectedFolder ?? null}
      {isAdmin}
      devToolsEnabled={DEV_TOOLS_ENABLED}
      onmobiletoggle={() => (mobileSidebarOpen = !mobileSidebarOpen)}
      onnavigatebreadcrumb={navigateBreadcrumb}
      onopenbreadcrumbpage={openBreadcrumbPage}
      onopenuserprofile={openUserProfile}
      onsharepage={shareCurrentPage}
      oncopypagelink={copyPageLink}
      onopenofflinemenu={(event) => {
        if (!selectedId) return
        openContextMenu(event, { kind: 'offline-page', pageId: selectedId })
      }}
      ontrashpage={trashCurrentPage}
      onsharefolder={shareFolder}
      oncopyfolderlink={copyFolderLink}
      ondeletefolder={confirmDeleteFolder}
      onopendevtools={openDevTools}
    />

    <Banners bind:bootError bind:editorError {editorNotice} {noticeTone} />

    {#if booting}
      <div class="splash">
        <div class="splash-mark">p</div>
        <p>Loading your workspace…</p>
      </div>
    {:else if setupRequired}
      <SetupScreen
        bind:setupUsername
        bind:setupPassword
        bind:setupPasswordConfirm
        bind:setupUsernameError
        bind:setupPasswordError
        bind:setupPasswordConfirmError
        {setupBusy}
        onsubmit={() => void submitSetup()}
      />
    {:else if invitationCode}
      <InvitationScreen
        bind:invitationUsername
        bind:invitationPassword
        bind:invitationPasswordConfirm
        bind:invitationUsernameError
        bind:invitationPasswordError
        bind:invitationPasswordConfirmError
        {invitationUsernamePinned}
        {invitationLoading}
        {invitationError}
        {invitationBusy}
        onjoin={() => void joinWithInvitation()}
        onleave={leaveInvitation}
      />
    {:else if !session && !publicMode}
      <SignInScreen
        bind:loginUsername
        bind:loginPassword
        {loginError}
        {loggingIn}
        {offlineLoginAvailable}
        {localAuth}
        onsubmit={() => void login()}
      />
    {:else if settingsOpen}
      <SettingsPage
        {session}
        {isAdmin}
        {networkOnline}
        {displayUsername}
        {settingsTab}
        onSelectTab={setSettingsTab}
        onClose={closeSettings}
        {offlineStorageLoading}
        {offlineStoragePageCount}
        {offlineStorageBytes}
        {offlinePolicies}
        {offlineStorageQuota}
        {offlineLimit}
        {offlineStorageBusy}
        {offlineStorageError}
        {offlineStorageNotice}
        {offlineStorageRows}
        onLoadOfflineStorage={() => void loadOfflineStorage()}
        onSetOfflineLimit={setOfflineLimit}
        onSetOfflinePolicy={setOfflinePolicy}
        onRemoveOfflinePage={(id) => void removeOfflinePage(id)}
        onPruneUnusedOfflinePages={() => void pruneUnusedOfflinePages()}
        onConfirmClearOfflinePages={confirmClearOfflinePages}
        {roles}
        bind:inviteRoleDraft
        bind:inviteUsernameDraft
        bind:pinInviteUsername
        {creatingInvitation}
        {createdInvitation}
        {createdInvitationLink}
        {invitationsError}
        {invitationNotice}
        {invitations}
        {invitationsLoading}
        {archivingInvitationId}
        onCreateInvitation={() => void createInvitation()}
        onCopyCreatedInvitation={() => void copyCreatedInvitation()}
        onCancelInvitation={cancelInvitation}
        onArchiveInvitation={archiveInvitation}
        {managedUsers}
        {usersLoading}
        {usersError}
        {editingUser}
        {savingUser}
        onOpenUserProfile={openUserProfile}
        onStartUserEdit={startUserEdit}
        onCancelUserEdit={cancelUserEdit}
        onSaveUserEdit={() => void saveUserEdit()}
        onRemoveUser={removeUser}
      />
    {:else if profileUserId}
      {#key profileUserId}
        <UserProfile
          userId={profileUserId}
          username={ownProfileAccount
            ? displayUsername()
            : userLabel(profileUserId)}
          color={avatarColor(profileUserId)}
          workspace={workspace}
          onOpenDocument={(id) => void openDocumentReference(id)}
          account={ownProfileAccount}
        />
      {/key}
    {:else if !selectedId}
      <FolderView
        folder={selectedFolder ?? null}
        showNewPage={session !== null}
        {creatingPage}
        canCreatePage={selectedFolder
          ? canCreateFolderKey(selectedFolder.filter.folder)
          : false}
        {indexError}
        {treeError}
        devToolsEnabled={DEV_TOOLS_ENABLED}
        {pageTitle}
        onnewpage={() => void newPage()}
        onopenfolder={openFolder}
        onopenpage={(id) => void openDocumentReference(id)}
        onkeydown={handleFolderDocumentKeydown}
        onopendevtools={openDevTools}
      />
    {:else}
      {#key selectedId}
      <div
        class="page-shell"
        class:toc-visible={tocAvailable}
        class:toc-open={tocAvailable && tocOpen}
      >
      <article
        class="page"
        class:reordering={pageReorderMode}
        onpointerdown={handleArrangePointerDown}
        onpointerup={handleArrangePointerUp}
        onfocusin={(event) => noteArrangeTarget(event.target)}
      >
        {#if initialLoaded}
          <PageTitle
            value={titleDraft.value}
            editable={pageCanWrite}
            onchange={handleTitleValue}
            oncommit={saveTitle}
            onenter={focusFirstPageSection}
            onfocus={() => (titleEditing = true)}
            oniconclick={openPageIconPicker}
          />
        {/if}

        {#if !initialLoaded}
          <div class="page-loading">Loading page…</div>
        {:else}
          <PageMeta
            {pageActivity}
            {pageEditedLabel}
            {selectedDeletedAt}
            {session}
            {isAdmin}
            {canWriteReference}
            {selectedId}
            {networkOnline}
            {restoreTrashedPage}
            {pageCanWrite}
            {activityName}
            {openUserProfile}
          />

          {#if userPageProperties.length > 0 || pageCanWrite}
            <PageProperties
              bind:propertyNameDraft
              bind:newPropertyName
              bind:newPropertyType
              bind:newPropertyValue
              bind:newPropertyReference
              properties={userPageProperties}
              {pageCanWrite}
              {propertiesOpen}
              {editingProperty}
              {linkOptions}
              {propertyUserOptions}
              {propertyDocumentOptions}
              {referenceValues}
              referenceAccess={referenceDisplayAccess}
              onOpenDocument={(
                id: DocumentId,
                section: string | null | undefined,
                property: string | null | undefined,
              ) => void openDocumentReference(id, section, property)}
              onOpenUser={openUserProfile}
              {loadReferenceTarget}
              {toggleProperties}
              {beginPropertyRowEdit}
              {handlePropertyRowFocusOut}
              {finishPropertyEdit}
              {renamePageProperty}
              {changePropertyType}
              {savePageProperties}
              {confirmRemovePageProperty}
              {startPropertyEdit}
              {addPageProperty}
            />
          {/if}

          {#if isTemplatePage}
            <PageSections
              {pageSections}
              {flowRevision}
              {viewTableConfigs}
              {viewTableStatuses}
              {viewTableErrors}
              {viewTableHeaderSnippet}
              {viewTableCellSnippet}
              {discardViewDraft}
              {pageCanWrite}
              {pageReorderMode}
              {checklistItems}
              checklistItemsFor={blockChecklistItems}
              {checklistDraft}
              checklistDraftIndent={indentChecklistDraft}
              {checklistSupported}
              {checklistLabelName}
              {checklistDragKey}
              {checklistDrop}
              {checklistDragSection}
              {checklistItemCanWrite}
              checklistPasteEntries={pasteChecklistEntries}
              checklistIndent={(item, direction, sectionId) =>
                void indentChecklistItem(item, direction, sectionId)}
              checklistPasteSection={pasteChecklistSection}
              {checklistSourceCanWrite}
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
              {newSectionAfterKey}
              {newSectionDraft}
              bind:newSectionMenuIndex
              {pageSectionDragKeys}
              {beginPageSectionDrag}
              {endPageSectionDrag}
              {arrangeSelection}
              {sectionDrafts}
              {headingDrafts}
              {collabDoc}
              awaitCollaboration={true}
              {editorSectionCommands}
              {availableNewSectionCommands}
              {arrangeActiveSection}
              {arrangeActiveEntry}
              {openViewSourceEditor}
              {confirmRemoveSection}
              {dragOverPageSectionBody}
              {dropPageSectionBody}
              dropzone={pageSectionDropzone}
              tableColumnEditor={tableColumnEditorPanel}
              tableCellSetup={tableCellSetupPanel}
              viewSourceEditor={viewSourceEditorPanel}
              {checklistEntryEditor}
              checklistEntryEditorPanel={checklistEntryEditorPanel}
              {addChecklistItemAfter}
              {addSectionAfter}
              {applyTextSectionCommand}
              {beginChecklistDrag}
              {beginTableColumnDrag}
              {beginTableRowDrag}
              {chooseNewSectionCommand}
              {commitChecklistDraft}
              {setChecklistDraftLabel}
              {commitNewSection}
              {removeEmptyTextSection}
              {removeCoveredSections}
              {dragOverChecklistSlot}
              {dragOverTableColumn}
              {dragOverTableRow}
              {dropChecklistSlot}
              {dropTableColumn}
              {dropTableRow}
              {endChecklistDrag}
              {endTableColumnDrag}
              {endTableRowDrag}
              {focusAdjacentChecklistEntry}
              {focusAdjacentPageSection}
              {handleChecklistDraftEnter}
              {navigateChecklistDraft}
              {ownsChecklistView}
              backspaceEmptyChecklistEntry={(sectionId, item) =>
                void backspaceEmptyChecklistEntry(sectionId, item)}
              {handleChecklistReorderKeydown}
              {handleNewSectionKeydown}
              {openEditChecklistEntryEditor}
              {pageSectionLabel}
              {removeChecklistItem}
              {cutChecklistSelection}
              {registerPageCutUndo}
              onRemoveBlockEnd={removeBlockAtEnd}
              onUnlinkChecklist={unlinkChecklistBlock}
              {saveChecklistLabel}
              {saveHeadingSection}
              {saveSection}
              {scheduleHeadingSave}
              {scheduleSectionSave}
              {setHeadingLevel}
              {toggleChecklist}
              {togglePageReorderMode}
              {updateRichTextReferences}
            />
          {:else}
            <section class="block legacy-block">
              <div class="block-heading">
                <span class="block-heading-icon">🧩</span>
                <span>Document</span>
              </div>
              <p class="muted">
                This document uses the <code>{snapshot.shape?.name ?? 'unknown'}</code>
                shape. The page controls above are available for documents with
                the <code>page</code> template.
              </p>
              <div class="legacy-sections">
                {#each Object.entries(snapshot.sections) as [section, value] (section)}
                  <div class="legacy-section">
                    <span class="legacy-section-name">{section}</span>
                    <span class="legacy-section-value">{displayValue(value)}</span>
                  </div>
                {/each}
              </div>
              {#if DEV_TOOLS_ENABLED}
                <button class="secondary" onclick={openDevTools}>
                  Open Dev tools
                </button>
              {/if}
            </section>
          {/if}
        {/if}
      </article>
      <PageToc
        pageId={selectedId}
        pageName={titleDraft.value || pageTitle(selectedId)}
        onstatechange={(state) => {
          tocOpen = state.open
          tocAvailable = state.available
        }}
        onopen={(focusKey) => openPageFocus(focusKey, false)}
      />
      </div>
      {/key}
    {/if}
  </main>
</div>

{#if session && (selectedPageIds.length > 0 || selectedFolderIds.length > 0)}
  <SelectionToolbar
    countLabel={selectionCountLabel()}
    folderSelection={selectedFolderIds.length > 0}
    busy={bulkBusy}
    canDuplicate={canDuplicateSelection()}
    ondelete={confirmDeleteSelection}
    onduplicate={() => void duplicateSelection()}
    onclear={clearSelection}
  />
{/if}

{#if contextMenu}
  <AppContextMenu
    menu={contextMenu}
    title={contextMenuTitle(contextMenu.target)}
    {pageTree}
    {indexTree}
    {selectedFolder}
    {indexId}
    {indexReady}
    sidebarRowCount={sidebarRows.length}
    {treeResolving}
    {isAdmin}
    {creatingPage}
    {renamingPageId}
    {renamingFolderId}
    {creatingFolderParentId}
    {canCreateFolderKey}
    {canCreateInPageFolder}
    {canWriteReference}
    {canSharePage}
    {offlinePolicyFor}
    onClose={closeContextMenu}
    onStartPageRename={startPageRename}
    onOpenIconPicker={(x, y, target) => emojiDrawer.openAt(x, y, target)}
    onNewPageInFolder={newPageInFolder}
    onOpenSettings={openSettings}
    onSetOfflinePolicy={setOfflinePolicy}
    onSharePage={sharePageById}
    onConfirmTrashPage={confirmTrashPage}
    onDuplicatePages={(ids) => void duplicatePages(ids)}
    onConfirmTrashPages={confirmTrashPages}
    onClearSelection={clearSelection}
    onDuplicateFolders={(ids) => void duplicateFolders(ids)}
    onConfirmDeleteFolders={confirmDeleteFolders}
    onStartFolderRename={startFolderRename}
    onStartCreateFolder={startCreateFolder}
    onShareFolder={shareFolder}
    onConfirmDeleteFolder={confirmDeleteFolder}
    onNewPage={() => void newPage()}
    onSelectAllItems={selectAllItems}
    onRefreshWorkspace={() => void refreshWorkspace()}
  />
{/if}

{#if emojiDrawer.open}
  <EmojiPickerHost
    drawer={emojiDrawer}
    onpick={(emoji) => void chooseEmoji(emoji)}
  />
{/if}

{#if confirmDialog}
  <ConfirmDialog
    dialog={confirmDialog}
    busy={confirmBusy}
    onclose={closeConfirm}
    onconfirm={() => void runConfirm()}
  />
{/if}

{#if shareTarget}
  <ShareDialog
    {shareTarget}
    users={managedUsers}
    relations={shareDraft.value}
    roles={shareRoles}
    ownerId={shareOwnerId}
    inherited={shareInherited}
    currentUserId={session?.user_id}
    saving={shareSaving}
    dirty={shareDirty}
    loading={usersLoading}
    error={shareError}
    membersError={usersError}
    notice={shareNotice}
    onPublicChange={(relation) => setShareDraft('*', relation)}
    onRoleChange={(role, relation) =>
      setShareDraft(roleSubject(role), relation)}
    onUserChange={(id, relation) => setShareDraft(id, relation)}
    onOwnerChange={requestOwnerTransfer}
    onOpenUser={openUserProfile}
    onReloadUsers={() => void loadShareUsers()}
    onClose={closeShare}
    onSave={() => void saveShareChanges()}
  />
{/if}

{#if devToolsOpen}
  <DevToolsDrawer
    {snapshot}
    {initialLoaded}
    {selectedId}
    {editorError}
    {session}
    {indexId}
    {indexStatus}
    {indexError}
    {indexReady}
    {indexDocument}
    {indexTreeDraft}
    {treeError}
    {treeResolving}
    {resolvedPageIds}
    {orphanStatus}
    {orphanRunning}
    {creatingPage}
    {selectedFolder}
    {canCreateFolderKey}
    onclose={() => (devToolsOpen = false)}
    onRefreshWorkspace={() => void refreshWorkspace()}
    onNewPage={() => void newPage()}
    onCleanupOrphans={() =>
      void cleanupOrphanedPages(new Set(resolvedPageIds))}
    onSaveIndexTree={saveIndexTree}
    onResolveTree={() => void resolvePageTree(true)}
    bind:shapeName
    bind:shapeSections
    {valueDraft}
    bind:selectedSection
    bind:rawJson
    bind:refTarget
    bind:refSection
    {showRawSnapshot}
    {rawSnapshot}
    onDefineShape={defineShape}
    onSelectSection={selectSection}
    onResetDraft={resetDraft}
    onSetSection={setSection}
    onReadSectionWasm={readSectionWasm}
    onReadSectionServer={() => void readSectionServer()}
    onTakeSnapshot={takeSnapshot}
    {mode}
    bind:sectionNames
    {deltaCount}
    {documentEventCount}
    {sectionEventCount}
    {watchedSections}
    onChangeMode={changeMode}
    onReconnect={() => {
      if (selectedId) void connectDocument(selectedId, mode)
    }}
    {references}
    onSelectPage={(id) => void selectPage(id)}
    {history}
    {historyCursor}
    {historyLoading}
    {historyError}
    onLoadHistory={(cursor, append) => void loadHistory(cursor, append)}
    {stringSections}
    bind:stressSection
    bind:stressCount
    {stressRunning}
    {largeRunning}
    {stressStatus}
    {largeStatus}
    onRunManyUpdates={() => void runManyUpdates()}
    onRunLargeUpdate={() => void runLargeUpdate()}
    {logEntries}
    onClearLog={() => (logEntries = [])}
  />
{/if}
