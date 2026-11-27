<script module lang="ts">
  // One cleanup per module load keeps repeated logins from re-listing the
  // whole workspace.
  let danglingWorkspaceCleanupStarted = false
</script>

<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import { ApiError, api } from './lib/api'
  import { graphqlMe, graphqlUsers } from './lib/graphql'
  import { CHUNK_SIZE } from './lib/chunks'
  import {
    cacheJson,
    clampOfflineDocumentLimit,
    effectiveOfflineDocumentIds,
    forgetSyncedDocument,
    isNetworkError,
    listCachedDocumentIds,
    normalizeOfflinePagePolicy,
    OFFLINE_DOCUMENT_LIMIT_OPTIONS,
    pendingDocumentUpdateCount,
    pruneSyncedOfflineDocuments,
    queuePropertyPatch,
    readCachedState,
    readJson,
    readOfflineDependencyIds,
    readOfflineDocumentLimit,
    readOfflineDocumentUsage,
    readOfflinePagePolicies,
    readPropertyPatches,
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
  } from './lib/offline'
  import {
    forgetUserLocalData,
    pruneWorkspaceCaches,
  } from './lib/cleanup'
  import {
    cacheRoute,
    invitationLink,
    parseRoute,
    profileRouteHash,
    readCachedRoute,
    routeHash,
    settingsRouteHash,
    type AppRoute,
    type SettingsTab,
  } from './lib/router'
  import PropertyValueEditor from './lib/PropertyValueEditor.svelte'
  import PropertyValueDisplay from './lib/PropertyValueDisplay.svelte'
  import FieldDropdown from './lib/FieldDropdown.svelte'
  import Select from './lib/Select.svelte'
  import InlineForm from './lib/InlineForm.svelte'
  import PopupForm from './lib/PopupForm.svelte'
  import PageTitle from './lib/PageTitle.svelte'
  import Icon from './lib/Icon.svelte'
  import SidebarMenuButton from './lib/SidebarMenuButton.svelte'
  import ContextMenu from './lib/ContextMenu.svelte'
  import ShareDialog from './lib/ShareDialog.svelte'
  import RemoteTextSelection from './lib/RemoteTextSelection.svelte'
  import { folderMenuAvailable, pageMenuAvailable } from './lib/sidebarMenus'
  import ChecklistBlock from './lib/ChecklistBlock.svelte'
  import TableBlock from './lib/TableBlock.svelte'
  import ViewTableBlock from './lib/ViewTableBlock.svelte'
  import SearchPicker from './lib/SearchPicker.svelte'
  import { createDraft, sameRecord } from './lib/draft.svelte'
  import Breadcrumb from './lib/Breadcrumb.svelte'
  import PresenceAvatars from './lib/PresenceAvatars.svelte'
  import PageToc from './lib/PageToc.svelte'
  import UserProfile from './lib/UserProfile.svelte'
  import {
    createTable,
    renderSnippet,
    tableFeatures,
    type CellContext,
    type ColumnDef,
    type HeaderContext,
  } from '@tanstack/svelte-table'
  import { isRichTextEmpty, richTextToPlainText } from './lib/richText'
  import { nextFolderDocumentIndex } from './lib/folderNavigation'
  import {
    SECTION_COMMANDS,
    filterSectionCommands,
    type SectionCommandId,
  } from './lib/sectionCommands'
  import { fuzzyScore } from './lib/search'
  import {
    replaceDirectoryUser,
    replaceManagedUser,
  } from './lib/users'
  import {
    documentId,
    isDocumentId,
    isLocalRowId,
    isRoleSubject,
    isUuidFolderPath,
    roleSubject,
    newColumnId,
    newLocalRowId,
    newSectionId,
    tryColumnId,
    tryDocumentId,
    tryFolderKey,
    trySectionId,
    tryTableRowKey,
    tryUserId,
    uuidv7,
  } from './lib/ids'
  import type {
    ColumnId,
    DocumentId,
    FolderKey,
    LocalRowId,
    SectionId,
    TableRowKey,
    UserId,
  } from './lib/ids'
  import {
    pageNameWithIcon,
    PAGE_SECTION_LABELS,
  } from './lib/pageModel'
  import { committedTitle } from './lib/pageTitle'
  import { sameValue } from './lib/equality'
  import {
    preserveTextSelection,
    selectAllScope,
    selectAllSelectionScope,
    selectAllWithin,
    selectStartScope,
    selectionOffsetWithin,
    withoutRemoteOverlays,
  } from './lib/textSelection'
  import { installTouchDrag } from './lib/touchDrag'
  import {
    CELL_FOCUS_FIELD,
    collectAwarenessPresence,
    MAX_SELECTION_CONTEXT,
    MAX_SELECTION_TEXT,
    selectionField,
    type AwarenessPresence,
    type AwarenessSelection,
  } from './lib/awareness'
  import {
    createDocumentAccessControl,
    documentMeta,
    filterReadableDocuments as filterReadableSourceDocuments,
    type DocumentMetaJson,
  } from './lib/documentAccess'
  import {
    buildSidebarRows,
    filterFoldersForSearch,
    findFolderByFilterKey,
    findFolderById,
    firstFolderWithFilter,
    folderTrail,
    resolveFolderTree,
    type ResolvedFolder,
  } from './lib/folders'
  import {
    cloneTree,
    collectFolderKeys,
    DEFAULT_INDEX_TREE_TEXT,
    findNodeAtPath,
    findParentNode,
    nextFolderKey,
    parseIndexTree,
    removeNodeAtPath,
    renameResolvedFolders,
    treeStructureKey,
    type IndexNode,
    type IndexTree,
  } from './lib/indexTree'
  import {
    applyPropertyPatch,
    defaultTablePropertyValue,
    nestedPropertyPaths,
    parsePropertyValue,
    propertyEntry,
    propertyInputValue,
    propertyLabel,
    propertyValueAtPath,
    renamePropertyKey,
    tableColumnType,
    INTERNAL_PROPERTY_KEYS,
    PROPERTY_TYPES,
    STRUCTURAL_PROPERTY_KEYS,
    type PropertyType,
  } from './lib/properties'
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
  } from './lib/references'
  import { linkedDocumentIds } from './lib/offlineLinks'
  import { positionFloatingPanel } from './lib/floatingPanel'
  import {
    adjacentTableCell,
    parseTableCellClipboard,
    parseTableCellFocusKey,
    TABLE_CELL_CLIPBOARD_MIME,
    TABLE_CELL_FOCUS_PREFIX,
    tableCellCanWrite as linkedTableCellCanWrite,
    tableCellClipboardHtml,
    tableCellClipboardText,
    tableCellConfig as linkedTableCellConfig,
    tableCellFocusKey,
    tableCellKey,
    tableCellNextValue,
    tableCellPastedValue,
    tableCellRedacted as linkedTableCellRedacted,
    tableCellReferenceDisplay,
    tableCellSelectionText,
    tableCellValueUnchanged,
    tableDocValuesAfterSave,
    tableOwnedPageIds,
    tableRowBinding,
    serializeTableCellClipboard,
    type TableCellDirection,
    type TableCellPosition,
  } from './lib/tableCells'
  import { avatarColor } from './lib/avatar'
  import { createEmojiDrawer } from './lib/emojiDrawer.svelte'
  import {
    displayValue,
    formatBytes,
    formatTime,
    logTone,
    updateBytes,
  } from './lib/format'
  import { arrangeMoveOffset } from './lib/arrange'
  import {
    moveItemByOffset,
    moveItemToIndex,
    reorderItems,
  } from './lib/reorder'
  import {
    checklistEntryMapping,
    checklistEntryPathIsProperty,
    checklistEntryValue,
    checklistPropertyValue,
    checklistValueIsProperty,
    checklistValueMatches,
    withChecklistEntryMapping,
    type ChecklistDraft,
    type ChecklistEntryEditor,
    type ChecklistItemState,
  } from './lib/checklist'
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
  } from './lib/socket'
  import { WorkspaceClient } from './lib/workspaceSocket'
  import {
    forgetObjectRelationsCache,
    mergeQueuedMutations,
  } from './lib/workspaceQueue'
  import {
    SECTION_TYPES,
    sectionTypeLabel,
    isChecklistView,
    isReferenceAnnotation,
    SIMPLE_SECTION_TYPES,
    type ActivityPerson,
    type DocumentActivity,
    type DocumentSummary,
    type SectionType,
    type HistoryEvent,
    type ReferenceAnnotation,
    type SimpleSectionType,
    type Snapshot,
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
  } from './lib/types'
  import {
    WasmAccessControl,
    WasmCrdtDocument,
    errorText,
    initWasm,
    localCredentialVerifier,
    parseSnapshot,
    verifyLocalCredential,
  } from './lib/wasm'
  import {
    Awareness,
    applyAwarenessUpdate,
    encodeAwarenessUpdate,
  } from 'y-protocols/awareness'
  import * as Y from 'yjs'

  type ModeKind = 'stream' | 'document' | 'sections'

  interface WatchedSection {
    id: number
    present: boolean
    value?: unknown
  }

  interface ReferenceState {
    key: string
    sourceSection: string
    sourceIndex: number | null
    targetId: DocumentId
    sections: string[]
    property: string | null
    status: 'connecting' | 'live' | 'error' | 'closed'
    value?: unknown
    values?: Record<string, unknown>
    present?: boolean
    eventId?: number
    error?: string
    redacted?: boolean
  }

  type PageSectionKey = string
  type HeadingLevel = 1 | 2 | 3
  const HEADING_LEVELS: HeadingLevel[] = [1, 2, 3]

  interface LocalAuth {
    user_id: UserId
    username: string
    role: string
    salt: string
    verifier: string
  }

  type ContextTarget =
    | { kind: 'page'; pageId: DocumentId; folderId: string }
    | { kind: 'offline-page'; pageId: DocumentId }
    | { kind: 'pages'; pageIds: DocumentId[] }
    | { kind: 'folder'; folderId: string }
    | { kind: 'folders'; folderIds: string[] }
    | { kind: 'root' }

  interface ConfirmOptions {
    title: string
    message: string
    confirmLabel: string
    action: () => void | Promise<void>
  }

  const PAGE_CONTENT_TYPE = 'page'
  const INDEX_CONTENT_TYPE = 'workspace-index'
  const PROPERTY_TYPE_OPTIONS = PROPERTY_TYPES.map((type) => ({
    value: type,
    label: type,
  }))
  const PROPERTY_TYPE_RESERVE = PROPERTY_TYPE_OPTIONS.reduce(
    (widest, option) =>
      option.label.length > widest.length ? option.label : widest,
    '',
  )
  const INDEX_TEMPLATE_SECTIONS: Record<string, SectionType> = {
    title: 'string',
    tree: 'string',
    scratch: 'string',
  }
  const TRASH_RETENTION_DAYS = 30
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
    readJson<AccessRelation[]>('accessRelations', []),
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
  let collabUpdateTarget: { socket: DocumentSocket; token: number } | null = null
  let collabUpdateBuffer: Uint8Array[] = []
  let collabUpdateTimer: ReturnType<typeof setTimeout> | null = null
  const COLLAB_SEND_DELAY = 40
  let awarenessUsers = $state<AwarenessPresence[]>([])
  let focusedSections = $state.raw<Record<string, AwarenessPresence[]>>({})
  let remoteCellFocus = $state.raw<Record<string, AwarenessPresence[]>>({})
  let remoteSelections = $state.raw<Record<string, AwarenessSelection[]>>({})
  let collabFocusKey: string | null = null
  let collabCellFocusKey: string | null = null
  let collabSelectionKey: string | null = null
  let collabSelectionSignature = ''
  let pointerSelectAllContainer: HTMLElement | null = null
  let pageActivity = $state<DocumentActivity | null>(null)

  let documents = $state<DocumentSummary[]>(
    readJson<DocumentSummary[]>('documents', []),
  )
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
  // Keep the last member list so the share dialog still lists people offline.
  let managedUsers = $state<UserSummary[]>(
    readJson<UserSummary[]>('userSummaries', []),
  )
  let userDirectory = $state<UserDirectoryEntry[]>(
    readJson<UserDirectoryEntry[]>('users', []),
  )
  let settingsUsers = $derived(
    [...managedUsers].sort((left, right) => {
      const leftSelf = left.id === session?.user_id
      const rightSelf = right.id === session?.user_id
      if (leftSelf !== rightSelf) return leftSelf ? -1 : 1
      return left.username.localeCompare(right.username)
    }),
  )
  let usersLoading = $state(false)
  let usersError = $state('')
  let roles = $state<RoleSummary[]>([])
  let roleOptions = $derived.by(() => {
    // Keep the built-in roles selectable even before the role list loads, and
    // merge custom roles from the server without duplicating admin/member.
    const merged = new Map<string, RoleSummary>([
      ['admin', { name: 'admin', is_admin: true }],
      ['member', { name: 'member', is_admin: false }],
    ])
    for (const role of roles) merged.set(role.name, role)
    return [...merged.values()].sort((left, right) => {
      if (left.is_admin !== right.is_admin) return left.is_admin ? -1 : 1
      return left.name.localeCompare(right.name)
    })
  })
  let inviteRoleDraft = $state('member')
  let inviteUsernameDraft = $state('')
  let pinInviteUsername = $state(false)
  let creatingInvitation = $state(false)
  let invitations = $state<InvitationSummary[]>([])
  let activeInvitations = $derived(
    invitations.filter(
      (invitation) => invitationStatus(invitation) === 'Active',
    ),
  )
  let pastInvitations = $derived(
    invitations.filter(
      (invitation) => invitationStatus(invitation) !== 'Active',
    ),
  )
  let invitationsLoading = $state(false)
  let invitationsError = $state('')
  let invitationNotice = $state('')
  let archivingInvitationId = $state<string | null>(null)
  let createdInvitation = $state<CreatedInvitation | null>(null)
  let createdInvitationLink = $state('')
  let editingUser = $state<{
    id: UserId
    username: string
    password: string
    role: string
  } | null>(null)
  let savingUser = $state(false)
  let profileUsername = $state('')
  let profileError = $state('')
  let savingProfile = $state(false)
  let profilePassword = $state('')
  let profilePasswordConfirm = $state('')
  let passwordError = $state('')
  let savingPassword = $state(false)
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
  let initialLoaded = $state(false)
  let snapshot = $state<Snapshot>({ shape: null, sections: {}, properties: {}, page_sections: null })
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
  let pageSectionDrop = $state<{ index: number } | null>(null)
  let pageReorderMode = $state(false)
  let arrangeActiveSection = $state<PageSectionKey | null>(null)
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
    [...documents].sort(
      (left, right) =>
        Date.parse(right.updated_at) - Date.parse(left.updated_at),
    ),
  )
  let documentsById = $derived(
    new Map(documents.map((document) => [document.id, document])),
  )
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
        items: [...items].sort((left, right) =>
          documentDisplayTitle(left).localeCompare(documentDisplayTitle(right)),
        ),
      }))
      .sort((left, right) => left.label.localeCompare(right.label))
  })
  let propertyDocumentOptions = $derived(
    [...documents]
      .filter((document) => canReadReference(document.id))
      .sort((left, right) => pageTitle(left.id).localeCompare(pageTitle(right.id)))
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      })),
  )
  let propertyUserOptions = $derived(
    [...userDirectory].sort((left, right) =>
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
  let pageSections = $derived(snapshot.page_sections ?? [])
  let editorSectionCommands = $derived(
    SECTION_COMMANDS.filter(
      (command) =>
        command.command !== 'table' ||
        !pageSections.some((section) => section.type === 'table'),
    ),
  )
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
  let viewSection = $derived(
    pageSections.find((section) => section.type === 'view') ?? null,
  )
  let viewLink = $derived(viewSection?.view ?? null)
  let viewSourceId = $derived<DocumentId | null>(
    viewLink?.$ref ?? checklistSourceId,
  )
  let viewSourceKind = $derived(viewLink?.section ?? 'checklist')
  let viewTableSourceId = $derived<DocumentId | null>(
    viewSourceKind === 'table' ? viewSourceId : null,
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
  const ownedChecklistPages = new Set<DocumentId>()
  let tableDocValues = $state<Record<DocumentId, Record<string, unknown>>>({})
  let tableDocRedacted = $state<Record<DocumentId, boolean>>({})
  const tableDocSockets = new Map<DocumentId, DocumentSocket>()
  let tableCellEdit = $state<{
    rowRef: TableRowKey
    columnId: ColumnId
  } | null>(null)
  let tableCellPointerTarget: HTMLElement | null = null
  let tableCellClipboardSnapshot: {
    text: string
    html: string
    value: unknown
    at: number
  } | null = null
  let tableColumnEditor = $state<{
    mode: 'new' | 'edit'
    columnId: ColumnId | null
    anchor: string
    name: string
    type: PropertyType
    insertIndex: number | null
    error: string
  } | null>(null)
  let tableCellSetup = $state<{
    rowRef: TableRowKey
    columnId: ColumnId
    anchor: string
    docId: DocumentId | null
    loading: boolean
    fields: Array<{ path: string; label: string; type: string }>
    path: string
    newPropertyOpen: boolean
    newPropertyName: string
    newPropertyType: PropertyType
    error: string
  } | null>(null)
  let tableColumnDrag = $state<ColumnId | null>(null)
  let tableColumnDrop = $state<{
    columnId: ColumnId
    after: boolean
  } | null>(null)
  let tableRowDrag = $state<TableRowKey | null>(null)
  let tableRowDrop = $state<{
    rowRef: TableRowKey
    after: boolean
  } | null>(null)
  let viewTableConfig = $state<TableSectionConfig | null>(null)
  let viewTableStatus = $state<'idle' | 'loading' | 'ready' | 'error'>('idle')
  let viewTableError = $state('')
  let viewTableSocket: DocumentSocket | null = null
  let viewTableDocument: WasmCrdtDocument | null = null
  let viewSourceEditor = $state<{
    anchor: string
    docId: DocumentId | null
    section: 'checklist' | 'table'
    availableSections: Array<'checklist' | 'table'>
    loading: boolean
    loadingSections: boolean
    error: string
  } | null>(null)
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
      snapshot.shape?.sections.checklist === 'array',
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
        targetId: annotation.$ref,
        mapping,
        values,
        labelIsProperty: checklistValueIsProperty(values, mapping.label),
        label: state?.redacted
          ? REDACTED_REFERENCE
          : typeof label === 'string'
            ? label
            : '',
        done: state?.redacted ? false : done === true,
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
        targetId: annotation.$ref,
        mapping,
        values,
        labelIsProperty: checklistValueIsProperty(values, mapping.label),
        label: redacted
          ? REDACTED_REFERENCE
          : typeof label === 'string'
            ? label
            : '',
        done: redacted ? false : done === true,
        loaded: values !== undefined || redacted,
        status: values ? ('live' as const) : ('connecting' as const),
        error: undefined,
      }
    }),
  )
  let checklistItems = $derived(
    checklistSourceId ? linkedChecklistItems : localChecklistItems,
  )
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
    return [...editor.fields].sort((left, right) => {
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
    return [...setup.fields]
      .sort((left, right) => {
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
  let tableSection = $derived(
    pageSections.find((section) => section.type === 'table') ?? null,
  )
  let tableConfig = $derived<TableSectionConfig>(
    tableSection?.table ?? { columns: [], rows: [], cells: {} },
  )
  const tableFeatureSet = tableFeatures({})
  let tableColumns = $derived.by(() => {
    const columns: Array<ColumnDef<typeof tableFeatureSet, TableRowConfig>> =
      tableConfig.columns.map((column) => ({
        id: column.id,
        header: (context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>) =>
          renderSnippet(tableHeaderSnippet, context),
        cell: (context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>) =>
          renderSnippet(tableCellSnippet, context),
      }))
    if (pageCanWrite) {
      columns.push({
        id: '__tools',
        header: () => renderSnippet(tableToolsHeaderSnippet),
        cell: (context) => renderSnippet(tableActionsSnippet, context),
      })
    }
    return columns
  })
  const dataTable = createTable({
    features: tableFeatureSet,
    get columns() {
      return tableColumns
    },
    get data() {
      return tableConfig.rows
    },
  })
  let viewTableColumns = $derived.by(() => {
    const config = viewTableConfig
    if (!config) {
      return [] as Array<
        ColumnDef<typeof tableFeatureSet, TableRowConfig>
      >
    }
    return config.columns.map((column) => ({
      id: column.id,
      header: (
        context: HeaderContext<
          typeof tableFeatureSet,
          TableRowConfig,
          unknown
        >,
      ) => renderSnippet(viewTableHeaderSnippet, context),
      cell: (
        context: CellContext<
          typeof tableFeatureSet,
          TableRowConfig,
          unknown
        >,
      ) => renderSnippet(viewTableCellSnippet, context),
    }))
  })
  const viewDataTable = createTable({
    features: tableFeatureSet,
    get columns() {
      return viewTableColumns
    },
    get data() {
      return viewTableConfig?.rows ?? []
    },
  })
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
  let sidebarRows = $derived(
    buildSidebarRows(
      searchActive
        ? filterFoldersForSearch(pageTree, searchPageMatches)
        : pageTree,
      creatingFolderParentId,
      !searchActive,
    ),
  )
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
  let isAdmin = $derived(accessControl?.isAdmin() ?? false)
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

  function copyTextFallback(text: string): void {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const copied = document.execCommand('copy')
    textarea.remove()
    if (!copied) throw new Error('Copy failed')
  }

  function copyRichFallback(html: string): void {
    const host = document.createElement('div')
    host.contentEditable = 'true'
    host.style.position = 'fixed'
    host.style.top = '0'
    host.style.left = '-10000px'
    host.innerHTML = html
    document.body.appendChild(host)
    const selection = window.getSelection()
    const previous =
      selection && selection.rangeCount > 0
        ? selection.getRangeAt(0).cloneRange()
        : null
    const range = document.createRange()
    range.selectNodeContents(host)
    selection?.removeAllRanges()
    selection?.addRange(range)
    const copied = document.execCommand('copy')
    selection?.removeAllRanges()
    if (previous) selection?.addRange(previous)
    host.remove()
    if (!copied) throw new Error('Copy failed')
  }

  interface ClipboardContents {
    text: string
    html?: string
    custom?: Record<string, string>
  }

  interface ClipboardReadResult {
    text: string
    html: string
    custom: Record<string, string>
  }

  function clipboardItemEntries(
    contents: ClipboardContents,
    includeCustom: boolean,
  ): Record<string, Blob> {
    const entries: Record<string, Blob> = {
      'text/plain': new Blob([contents.text], { type: 'text/plain' }),
    }
    if (contents.html) {
      entries['text/html'] = new Blob([contents.html], { type: 'text/html' })
    }
    if (includeCustom) {
      for (const [type, value] of Object.entries(contents.custom ?? {})) {
        entries[type] = new Blob([value], { type })
      }
    }
    return entries
  }

  async function writeClipboardContents(
    contents: ClipboardContents,
  ): Promise<boolean> {
    const hasCustom = Object.keys(contents.custom ?? {}).length > 0
    try {
      if (
        (contents.html || hasCustom) &&
        navigator.clipboard?.write &&
        typeof ClipboardItem !== 'undefined'
      ) {
        try {
          await navigator.clipboard.write([
            new ClipboardItem(clipboardItemEntries(contents, true)),
          ])
        } catch (error) {
          if (!hasCustom) throw error
          // Some browsers reject unknown MIME types. Keep the standard
          // flavours and fall back to the in-memory cell snapshot.
          await navigator.clipboard.write([
            new ClipboardItem(clipboardItemEntries(contents, false)),
          ])
        }
        return true
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(contents.text)
        return true
      }
    } catch {
      // Fall through to the legacy path when the async clipboard API is
      // unavailable or denied.
    }
    try {
      if (contents.html) copyRichFallback(contents.html)
      else copyTextFallback(contents.text)
      return true
    } catch {
      editorError = 'Could not copy the cell value.'
      return false
    }
  }

  async function readClipboardContents(): Promise<ClipboardReadResult | null> {
    const clipboard = navigator.clipboard
    if (clipboard?.read) {
      try {
        const items = await clipboard.read()
        for (const item of items) {
          const result: ClipboardReadResult = {
            text: '',
            html: '',
            custom: {},
          }
          for (const type of item.types) {
            const custom = type.startsWith('application/x-planrs')
            if (!type.startsWith('text/') && !custom) continue
            try {
              const text = await (await item.getType(type)).text()
              if (type === 'text/plain') result.text = text
              else if (type === 'text/html') result.html = text
              else result.custom[type] = text
            } catch {
              // Ignore flavours the browser cannot materialize.
            }
          }
          if (
            result.text !== '' ||
            result.html !== '' ||
            Object.keys(result.custom).length > 0
          ) {
            return result
          }
        }
        // The clipboard was readable but held no text-like content. Do not
        // fall back to a stale in-memory snapshot in that case.
        return { text: '', html: '', custom: {} }
      } catch {
        // Permission denied or unavailable; try the text-only read below.
      }
    }
    if (clipboard?.readText) {
      try {
        return { text: await clipboard.readText(), html: '', custom: {} }
      } catch {
        // Clipboard access is blocked.
      }
    }
    return null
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
    for (const item of checklistItems) {
      metas.set(
        item.targetId,
        documentMeta(item.targetId, {
          content_type: PAGE_CONTENT_TYPE,
          parent: checklistSourceId || selectedId || undefined,
        }),
      )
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
      viewLink,
      tableConfig,
      viewTableConfig,
    )
  }

  let offlineDependencyTimer: ReturnType<typeof setTimeout> | null = null
  $effect(() => {
    // Track every input that can reveal a new linked document.
    void snapshot
    void richTextReferences
    void linkedChecklistAnnotations
    void viewLink
    void tableConfig
    void viewTableConfig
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
      const candidates = [...autoEntries].sort(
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

  function canReadReference(
    id: DocumentId | null | undefined,
    parentId?: DocumentId,
  ): boolean {
    if (!id) return false
    const control = referenceAccessControl(id, parentId)
    if (control === undefined) return true
    if (control === null) return false
    try {
      return control.canReadDocumentById(id)
    } catch {
      return true
    }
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
    const control = createAccessControl()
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
    return PAGE_SECTION_LABELS[entry.type] ?? 'Text'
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
    const index = pageSectionIndex(id)
    const next = pageSections[index + direction]
    if (!next) return false
    const wrapper = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(next.id)}"]`,
    )
    if (!wrapper) return false
    const content =
      wrapper.querySelector<HTMLElement>('.page-block-content') ?? wrapper
    const candidates = [
      ...content.querySelectorAll<HTMLElement>(
        '.rich-text-content, .heading-input, .table-cell',
      ),
    ]
    const target =
      direction < 0 ? candidates[candidates.length - 1] : candidates[0]
    if (!target) return false
    scrollToTarget(wrapper)
    // A heading is a single-line field. Arriving from either direction should
    // put the caret after its text rather than at index 0.
    const caretAtEnd =
      direction < 0 || target.classList.contains('heading-input')
    focusSectionTarget(target, caretAtEnd ? -1 : 1)
    return true
  }

  function focusSectionTarget(target: HTMLElement, direction: -1 | 1): void {
    target.focus()
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement
    ) {
      const position = direction < 0 ? target.value.length : 0
      target.setSelectionRange(position, position)
    } else if (target.isContentEditable) {
      const range = document.createRange()
      range.selectNodeContents(target)
      range.collapse(direction > 0)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
  }

  function focusAdjacentChecklistEntry(
    item: ChecklistItemState,
    direction: -1 | 1,
    sectionId: string,
  ): void {
    const index = checklistItems.findIndex((entry) => entry.key === item.key)
    const target = checklistItems[index + direction]
    if (!target) {
      if (focusAdjacentPageSection(sectionId, direction)) return
      if (
        direction > 0 &&
        !pageSections[pageSectionIndex(sectionId) + direction]
      ) {
        void addSectionAfter(sectionId)
      }
      return
    }
    const wrapper = document.querySelector<HTMLElement>(
      `[data-focus-key="checklist:${CSS.escape(target.targetId)}"]`,
    )
    const editor = wrapper?.querySelector<HTMLElement>('.rich-text-content')
    if (!wrapper || !editor) return
    scrollToTarget(wrapper)
    focusSectionTarget(editor, direction)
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
      .filter(
        (document) =>
          document.id !== selectedId &&
          canReadReference(document.id),
      )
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

  function handleFolderDocumentKeydown(
    event: KeyboardEvent,
    index: number,
  ): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.folder-document-list .folder-document',
      ),
    )
    if (buttons.length === 0) return
    event.preventDefault()
    const offset = event.key === 'ArrowDown' ? 1 : -1
    const next = nextFolderDocumentIndex(index, buttons.length, offset)
    if (next >= 0) buttons[next]?.focus()
  }

  function focusOnMount(node: HTMLElement): void {
    node.focus()
  }

  function floatChecklistEntryPanel(node: HTMLElement) {
    return positionFloatingPanel(
      node,
      () => {
        const key = checklistEntryEditor?.key
        if (!key) return null
        return document.querySelector<HTMLElement>(
          `[data-checklist-key="${CSS.escape(key)}"]`,
        )
      },
      { width: 'anchor' },
    )
  }

  function floatAnchoredPanel(node: HTMLElement, anchorSelector: string) {
    let selector = anchorSelector
    const panel = positionFloatingPanel(node, () =>
      document.querySelector<HTMLElement>(selector),
    )
    return {
      update(next: string) {
        selector = next
        panel.refresh()
      },
      destroy() {
        panel.destroy()
      },
    }
  }

  function folderRouteKey(folder: ResolvedFolder | null): FolderKey | null {
    if (!folder) return null
    const key = folder.filter.folder
    return tryFolderKey(
      typeof key === 'string' && key.trim() !== '' ? key : `node~${folder.id}`,
    )
  }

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

  function focusKeyFromTarget(target: EventTarget | null): string | null {
    if (!(target instanceof Element)) return null
    const element = target.closest<HTMLElement>('[data-focus-key]')
    return element?.dataset.focusKey ?? null
  }

  /**
   * Resolve the table cell behind a focus target. The identity is built from
   * the row and column UUIDs, never their current order, so deep links and
   * awareness markers follow the logical cell when the table is reordered.
   */
  function tableCellPositionFromTarget(
    target: EventTarget | null,
    includeEditor = false,
  ): TableCellPosition | null {
    if (!(target instanceof Element)) return null
    const cell = target.closest<HTMLElement>('[data-table-cell]')
    if (!cell) return null
    if (!includeEditor && target.closest('.table-cell-editor')) return null
    const rowRef = tryTableRowKey(cell.dataset.tableRowRef)
    const columnId = tryColumnId(cell.dataset.tableColumnId)
    if (!rowRef || !columnId) return null
    return { rowRef, columnId }
  }

  /**
   * Cell focus is reported separately from text selections. While a cell's
   * editor has focus, the normal caret/selection awareness represents it
   * instead.
   */
  function cellFocusKeyFromTarget(target: EventTarget | null): string | null {
    const position = tableCellPositionFromTarget(target)
    return position ? tableCellKey(position.rowRef, position.columnId) : null
  }

  function keepsSectionFocus(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false
    return Boolean(
      target.closest(
        '[data-focus-key], .floating, .tiptap-bubble-menu, .rich-text-toolbar, .rich-text-link-panel, .rich-text-colors',
      ),
    )
  }

  function focusElementForKey(key: string): HTMLElement | null {
    if (key === 'title') {
      return document.querySelector<HTMLElement>('.page-title-input')
    }
    const cellPosition = parseTableCellFocusKey(key)
    if (cellPosition) {
      return document.querySelector<HTMLElement>(
        `[data-table-cell="${CSS.escape(
          tableCellKey(cellPosition.rowRef, cellPosition.columnId),
        )}"]`,
      )
    }
    const wrapper = document.querySelector<HTMLElement>(
      `[data-focus-key="${CSS.escape(key)}"]`,
    )
    if (!wrapper) return null
    return (
      wrapper.querySelector<HTMLElement>(
        '.rich-text-content, .heading-input',
      ) ?? wrapper
    )
  }

  const flashTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>()

  function flashTarget(element: HTMLElement): void {
    const existing = flashTimers.get(element)
    if (existing) clearTimeout(existing)
    element.classList.remove('section-target-flash')
    void element.offsetWidth
    element.classList.add('section-target-flash')
    flashTimers.set(
      element,
      setTimeout(() => {
        element.classList.remove('section-target-flash')
        flashTimers.delete(element)
      }, 1600),
    )
  }

  function scrollToTarget(element: HTMLElement): void {
    const host = document.querySelector<HTMLElement>('.main')
    if (!host) {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    const top =
      element.getBoundingClientRect().top -
      host.getBoundingClientRect().top +
      host.scrollTop -
      82
    host.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }

  function restoreFocusKey(
    key: string | null,
    attempt = 0,
    focusEditor = true,
  ): void {
    if (!key || focusedSectionKey !== key) return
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
    if (collabFocusKey === key) return
    collabFocusKey = key
    collabAwareness?.setLocalStateField(
      'focus',
      key ? { key } : null,
    )
  }

  function publishCollabCellFocus(key: string | null): void {
    if (collabCellFocusKey === key) return
    collabCellFocusKey = key
    collabAwareness?.setLocalStateField(
      CELL_FOCUS_FIELD,
      key ? { key } : null,
    )
  }

  interface CollabTextSelection {
    key: string
    anchor: number
    head: number
    text: string
    prefix: string
    suffix: string
  }

  function selectionContext(
    value: string,
    start: number,
    end: number,
  ): { prefix: string; suffix: string } {
    return {
      prefix: value.slice(
        Math.max(0, start - MAX_SELECTION_CONTEXT),
        start,
      ),
      suffix: value.slice(end, end + MAX_SELECTION_CONTEXT),
    }
  }

  function selectionHolder(node: Node | null): HTMLElement | null {
    const element =
      node instanceof Element ? node : (node?.parentElement ?? null)
    return element?.closest<HTMLElement>('[data-selection-key]') ?? null
  }

  function privateSelectionHolder(holder: HTMLElement): boolean {
    return (
      holder.matches('.table-cell') ||
      holder.dataset.selectionPrivate === 'true'
    )
  }


  function activeInputSelection(): CollabTextSelection | null {
    const active = document.activeElement
    if (
      !(active instanceof HTMLInputElement) &&
      !(active instanceof HTMLTextAreaElement)
    ) {
      return null
    }
    const holder = selectionHolder(active)
    const key = holder?.dataset.selectionKey
    const start = active.selectionStart
    const end = active.selectionEnd
    if (!key || !holder || start === null || end === null) return null
    const backward = active.selectionDirection === 'backward'
    const from = Math.min(start, end)
    const to = Math.max(start, end)
    // Table cells and linked checklist labels may belong to a source page the
    // receiver cannot read. Publish offsets only; readers map them onto their
    // own readable copy.
    const privateText = privateSelectionHolder(holder)
    return {
      key,
      anchor: backward ? end : start,
      head: backward ? start : end,
      text: privateText
        ? ''
        : active.value.slice(from, to).slice(0, MAX_SELECTION_TEXT),
      ...(privateText
        ? { prefix: '', suffix: '' }
        : selectionContext(active.value, from, to)),
    }
  }

  function activeDomSelection(): CollabTextSelection | null {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null
    }
    const anchorNode = selection.anchorNode
    const focusNode = selection.focusNode
    if (!anchorNode || !focusNode) return null
    const holder = selectionHolder(anchorNode)
    const key = holder?.dataset.selectionKey
    if (!holder || !key || !holder.contains(focusNode)) return null
    const anchor = selectionOffsetWithin(
      holder,
      anchorNode,
      selection.anchorOffset,
    )
    const head = selectionOffsetWithin(holder, focusNode, selection.focusOffset)
    if (anchor === null || head === null) return null
    const from = Math.min(anchor, head)
    const to = Math.max(anchor, head)
    const value = withoutRemoteOverlays(holder).textContent ?? ''
    const privateText = privateSelectionHolder(holder)
    return {
      key,
      anchor,
      head,
      text: privateText
        ? ''
        : value.slice(from, to).slice(0, MAX_SELECTION_TEXT),
      ...(privateText
        ? { prefix: '', suffix: '' }
        : selectionContext(value, from, to)),
    }
  }

  function activeTextSelection(): CollabTextSelection | null {
    return activeInputSelection() ?? activeDomSelection()
  }

  function publishCollabSelection(next: CollabTextSelection | null): void {
    if (!collabAwareness) return
    if (!next) {
      if (!collabSelectionKey) return
      collabAwareness.setLocalStateField(
        selectionField(collabSelectionKey),
        null,
      )
      collabSelectionKey = null
      collabSelectionSignature = ''
      return
    }
    const signature = `${next.key}\u0000${next.anchor}\u0000${next.head}\u0000${next.text}\u0000${next.prefix}\u0000${next.suffix}`
    if (collabSelectionKey === next.key && collabSelectionSignature === signature) {
      return
    }
    if (collabSelectionKey && collabSelectionKey !== next.key) {
      collabAwareness.setLocalStateField(
        selectionField(collabSelectionKey),
        null,
      )
    }
    collabSelectionKey = next.key
    collabSelectionSignature = signature
    collabAwareness.setLocalStateField(selectionField(next.key), {
      anchor: next.anchor,
      head: next.head,
      text: next.text,
      prefix: next.prefix,
      suffix: next.suffix,
    })
  }

  function refreshCollabSelection(): void {
    if (!collabAwareness) return
    publishCollabSelection(activeTextSelection())
  }

  function handleSectionFocusIn(event: FocusEvent): void {
    const key = focusKeyFromTarget(event.target)
    const cellPosition = tableCellPositionFromTarget(event.target, true)
    if (cellPosition) {
      focusedSectionKey = tableCellFocusKey(
        cellPosition.rowRef,
        cellPosition.columnId,
      )
    } else if (key !== null) {
      focusedSectionKey = key
    }
    if (key !== null) publishCollabFocus(key)
    publishCollabCellFocus(cellFocusKeyFromTarget(event.target))
    refreshCollabSelection()
  }

  function handleSectionFocusOut(_event: FocusEvent): void {
    window.setTimeout(() => {
      if (Date.now() < suppressFocusClearUntil) return
      const active = document.activeElement
      if (!keepsSectionFocus(active)) {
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
      Array.isArray(snapshot.page_sections) &&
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

  function firstPageInTree(folders: ResolvedFolder[]): DocumentSummary | null {
    for (const folder of folders) {
      if (folder.pages.length > 0) return folder.pages[0]
      const found = firstPageInTree(folder.children)
      if (found) return found
    }
    return null
  }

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
        connectionStatus = status
        connectionDetail = detail ?? ''
        if (status === 'open') {
          networkOnline = true
          void flushQueuedProperties()
        }
      },
      onLog(entry: LogEntry) {
        if (token !== connectToken) return
        log(entry)
      },
      onUpdate(update: Uint8Array, event: DocumentEventMessage | null) {
        if (token !== connectToken || !crdt) return
        try {
          if (collabDoc) Y.applyUpdate(collabDoc, update, 'remote')
          crdt.applyUpdate(update)
          deltaCount += 1
          if (event) {
            documentEventCount += 1
            scheduleHistoryRefresh()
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
    const presence = collectAwarenessPresence(
      awareness.getStates(),
      awareness.clientID,
    )
    awarenessUsers = presence.users
    focusedSections = presence.focused
    remoteCellFocus = presence.cells
    remoteSelections = presence.selections
  }

  function activityName(person: ActivityPerson | null | undefined): string {
    if (!person) return 'Unknown'
    if (person.id === '*') return 'Guest'
    return person.username?.trim() || `User ${person.id.slice(0, 6)}`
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
    if (settingsOpen && settingsTab === 'user') {
      profileUsername = session?.username ?? ''
    }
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
    if (collabUpdateTimer !== null) {
      clearTimeout(collabUpdateTimer)
      collabUpdateTimer = null
    }
    const target = collabUpdateTarget
    const updates = collabUpdateBuffer
    collabUpdateBuffer = []
    if (!target || updates.length === 0) return
    if (target.token !== connectToken || target.socket !== socket) return
    try {
      const merged = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates)
      target.socket.sendUpdate(merged)
    } catch {
      for (const update of updates) target.socket.sendUpdate(update)
    }
  }

  function queueCollabUpdate(
    update: Uint8Array,
    pageSocket: DocumentSocket,
    token: number,
  ): void {
    collabUpdateTarget = { socket: pageSocket, token }
    collabUpdateBuffer.push(update)
    if (collabUpdateTimer !== null) return
    collabUpdateTimer = setTimeout(() => {
      collabUpdateTimer = null
      flushCollabUpdates()
    }, COLLAB_SEND_DELAY)
  }

  function destroyCollaboration(): void {
    flushCollabUpdates()
    const doc = collabDoc
    const awareness = collabAwareness
    if (doc) doc.destroy()
    else awareness?.destroy()
    collabAwareness = null
    collabDoc = null
    collabUser = null
    collabFocusKey = null
    collabCellFocusKey = null
    collabSelectionKey = null
    collabSelectionSignature = ''
    awarenessUsers = []
    focusedSections = {}
    remoteCellFocus = {}
    remoteSelections = {}
  }

  if (typeof window !== 'undefined') {
    const flush = () => flushCollabUpdates()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)

    // The emoji picker is a lazy chunk. Warm it while idle so the first open
    // is instant and the service worker has it cached for offline use.
    const prefetchEmojiPicker = () => {
      void import('./lib/EmojiPicker.svelte').catch(() => {})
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
    if (activeFocus !== null) {
      collabFocusKey = activeFocus
      awareness.setLocalStateField('focus', { key: activeFocus })
    }
    const activeCellFocus = cellFocusKeyFromTarget(document.activeElement)
    if (activeCellFocus !== null) {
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
        refreshAwarenessUsers(awareness)
        if (origin === 'remote') return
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
    snapshot = { shape: null, sections: {}, properties: {}, page_sections: null }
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

    const nextSocket = new DocumentSocket(
      id,
      subscriptionMode(kind),
      makeHandlers(token),
    )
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
      refreshSnapshot()
      recordOfflineAccess(id)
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
      snapshot = { shape: null, sections: {}, properties: {}, page_sections: null }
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
  ): Promise<ReferenceAnnotation> {
    const document = await workspace.createDocument({
      content_type: PAGE_CONTENT_TYPE,
      ...(parentId ? { parent: parentId } : {}),
    })
    await withDocumentSocket(
      document.id,
      (checklistDocument, checklistSocket) => {
        const titleUpdate = checklistDocument.setProperty(
          'title',
          JSON.stringify(label),
        )
        if (titleUpdate.length > 0) checklistSocket.sendUpdate(titleUpdate)
        const doneUpdate = checklistDocument.setProperty(
          'done',
          JSON.stringify(done),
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
          title: label,
          done,
          checklist_created: true,
        },
      },
      ...documents.filter((entry) => entry.id !== document.id),
    ]
    pageTitles = { ...pageTitles, [document.id]: label }
    return {
      $ref: document.id,
      properties: { label: 'title', done: 'done' },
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
      if (focusChecklistDraftLabel()) return
      attempts -= 1
      if (attempts > 0) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
    return () => {
      cancelled = true
    }
  })

  async function updateLinkedChecklistArray(
    annotations: ReferenceAnnotation[],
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
        const update = document.setSection(
          sourceSection,
          JSON.stringify(annotations),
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
  ): Promise<boolean> {
    if (path === '') return false
    if (!checklistItemCanWrite(item)) {
      showWarning('You have read-only access to this checklist item.')
      return false
    }
    const isProperty = checklistEntryPathIsProperty(item, path)
    const next = isProperty
      ? checklistPropertyValue(item, path, value)
      : value
    if (checklistValueMatches(item, path, next)) return true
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

  function addChecklistItemAfter(item: ChecklistItemState): void {
    beginChecklistDraft(item.targetId)
  }

  function handleChecklistDraftEnter(
    sectionId: PageSectionKey,
    html: string,
  ): void {
    if (!isRichTextEmpty(html)) return
    const draft = checklistDraft
    const last = checklistItems[checklistItems.length - 1]
    const isLast =
      !draft?.afterTargetId || draft.afterTargetId === last?.targetId
    checklistDraft = null
    if (isLast) void addSectionAfter(sectionId)
  }

  function beginChecklistDraft(afterTargetId: DocumentId | null): void {
    if (!requirePageWrite()) return
    if (!checklistSourceCanWrite()) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    if (!requireOnline('Adding a checklist item')) return
    if (!isTemplatePage) return
    if (checklistDraft) {
      void tick().then(() => focusChecklistDraftLabel())
      return
    }
    checklistDraft = {
      key: `draft:${uuidv7()}`,
      label: '',
      creating: false,
      afterTargetId,
    }
  }

  function focusChecklistDraftLabel(): boolean {
    const editor = document.querySelector<HTMLElement>(
      '[data-focus-key="checklist:draft"] .rich-text-content',
    )
    if (!editor) return false
    if (document.activeElement === editor) return true
    editor.focus()
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return true
  }

  async function commitChecklistDraft(html: string): Promise<void> {
    const draft = checklistDraft
    if (!draft || draft.creating) return
    const label = isRichTextEmpty(html) ? '' : html
    const plain = richTextToPlainText(label)
    if (plain.trim() === '') {
      checklistDraft = null
      return
    }
    draft.creating = true
    try {
      const reference = await createChecklistDocument(
        plain,
        false,
        checklistSourceId || selectedId || undefined,
      )
      if (checklistSourceId) {
        const annotations = [...linkedChecklistAnnotations]
        const index = draft.afterTargetId
          ? annotations.findIndex(
              (annotation) => annotation.$ref === draft.afterTargetId,
            )
          : -1
        annotations.splice(
          index >= 0 ? index + 1 : annotations.length,
          0,
          reference,
        )
        await updateLinkedChecklistArray(annotations)
      } else {
        const items = checklistRefs.map((item) => item.annotation)
        const index = draft.afterTargetId
          ? items.findIndex((item) => item.$ref === draft.afterTargetId)
          : -1
        items.splice(index >= 0 ? index + 1 : items.length, 0, reference)
        applySectionValues([['checklist', items]])
      }
      if (checklistDraft === draft) checklistDraft = null
    } catch (error) {
      draft.creating = false
      editorError = errorText(error)
    }
  }

  function focusChecklistLabel(targetId: DocumentId): boolean {
    const editor = document.querySelector<HTMLElement>(
      `[data-focus-key="checklist:${CSS.escape(targetId)}"] .rich-text-content`,
    )
    if (!editor) return false
    editor.focus()
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return true
  }

  function openEditChecklistEntryEditor(item: ChecklistItemState): void {
    if (!requirePageWrite()) return
    if (!checklistItemCanWrite(item)) {
      showWarning('You have read-only access to this checklist item.')
      return
    }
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
            JSON.stringify(false),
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

  async function toggleChecklist(item: ChecklistItemState): Promise<void> {
    if (item.mapping.done === '') return
    await updateChecklistValue(item, item.mapping.done, !item.done)
  }

  async function saveChecklistLabel(
    item: ChecklistItemState,
    value: string,
  ): Promise<void> {
    if (item.mapping.label === '' || item.label === value) return
    const isProperty = checklistEntryPathIsProperty(
      item,
      item.mapping.label,
    )
    const next = isProperty ? richTextToPlainText(value) : value
    if (!(await updateChecklistValue(item, item.mapping.label, next))) return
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
    const values = isDocumentId(ref) ? (tableDocValues[ref] ?? {}) : {}
    const title = propertyValueAtPath(values, 'title')
    const text = typeof title === 'string' ? richTextToPlainText(title) : ''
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
      return { type: 'string', value: tableRowLabel(rowRef) }
    }
    const value = tableCellValue(rowRef, column)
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
      canReadReference,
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
    const cell = tableCellConfig(rowRef, column)
    if (!cell) {
      if (isLocalTableRow(rowRef)) {
        const id = await materializeTableRow(rowRef)
        if (!id) return
        await tick()
        if (!tableCellConfig(id, column)) return
        await startTableCellEdit(id, column)
        return
      }
      openTableCellSetup(rowRef, column)
      return
    }
    if (cell.path === '') {
      return
    }
    if (!tableCellCanWrite(rowRef, column)) {
      showWarning('You do not have write access to that document.')
      return
    }
    tableCellSetup = null
    tableCellEdit = { rowRef, columnId: column.id }
    void tick().then(() =>
      focusTableCellEditor(rowRef, column.id),
    )
  }

  function focusTableCellEditor(rowRef: TableRowKey, columnId: ColumnId): void {
    const cell = document.querySelector<HTMLElement>(
      `[data-table-cell="${CSS.escape(tableCellKey(rowRef, columnId))}"]`,
    )
    const editor = cell?.querySelector<HTMLElement>('.table-cell-editor')
    const field = editor?.querySelector<HTMLElement>(
      'textarea, input:not([type="hidden"]), select',
    )
    if (!field) return
    field.focus()
    if (
      field instanceof HTMLInputElement ||
      field instanceof HTMLTextAreaElement
    ) {
      const position = field.value.length
      field.setSelectionRange(position, position)
    }
  }

  function finishTableCellEdit(restoreFocus = false): void {
    const edit = tableCellEdit
    tableCellEdit = null
    if (restoreFocus && edit) {
      void tick().then(() => {
        focusTableCell(edit.rowRef, edit.columnId)
      })
    }
  }

  function focusAdjacentTableCell(
    rowRef: TableRowKey,
    column: TableColumnConfig,
    direction: -1 | 1,
  ): void {
    moveTableCellFocus(rowRef, column, direction < 0 ? 'up' : 'down')
  }

  function focusTableCell(rowRef: TableRowKey, columnId: ColumnId): boolean {
    const element = document.querySelector<HTMLElement>(
      `[data-table-cell="${CSS.escape(tableCellKey(rowRef, columnId))}"]`,
    )
    if (!element) return false
    element.focus()
    element.scrollIntoView?.({ block: 'nearest' })
    return true
  }

  function moveTableCellFocus(
    rowRef: TableRowKey,
    column: TableColumnConfig,
    direction: TableCellDirection,
  ): void {
    finishTableCellEdit()
    const next = adjacentTableCell(tableConfig, rowRef, column.id, direction)
    if (next) {
      focusTableCell(next.rowRef, next.columnId)
      return
    }
    const sectionId = tableSection?.id
    if (direction === 'up') {
      if (sectionId) focusAdjacentPageSection(sectionId, -1)
      return
    }
    if (direction === 'down') {
      if (!pageCanWrite) {
        if (sectionId) focusAdjacentPageSection(sectionId, 1)
        return
      }
      // A blank draft row at the end acts as the table's exit: moving past it
      // continues into the next section instead of creating endless rows.
      if (isTableRowDraftEmpty(rowRef)) {
        if (sectionId && !focusAdjacentPageSection(sectionId, 1)) {
          void addSectionAfter(sectionId)
        }
        return
      }
      void addTableRowAndFocus(column)
    }
  }

  function handleTableCellPointerDown(event: PointerEvent): void {
    tableCellPointerTarget = null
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
    const target = event.target as HTMLElement | null
    if (!target?.closest('a')) return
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
        void moveTableRow(rowRef, event.key === 'ArrowUp' ? -1 : 1)
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        void moveTableColumn(column.id, event.key === 'ArrowLeft' ? -1 : 1)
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

  function tableCellEmptyValue(value: unknown): unknown {
    const type = propertyEntry(value).type
    if (type === 'integer' || type === 'float') return { type, value: null }
    return defaultTablePropertyValue(type)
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
    return writeClipboardContents({
      text,
      html,
      custom:
        value === undefined
          ? undefined
          : {
              [TABLE_CELL_CLIPBOARD_MIME]: serializeTableCellClipboard(value),
            },
    })
  }

  async function copyTableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): Promise<void> {
    await writeTableCellClipboard(rowRef, column)
  }

  function tableCellValueFromHtml(html: string): unknown | undefined {
    if (html.trim() === '') return undefined
    const container = document.createElement('div')
    container.innerHTML = html
    const reference = container.querySelector('[data-doc-ref]')
    if (reference) {
      const id = tryDocumentId(reference.getAttribute('data-doc-ref'))
      if (id) return { type: 'reference', value: { $ref: id } }
    }
    const mention = container.querySelector('[data-user-id]')
    if (mention) {
      const id = tryUserId(mention.getAttribute('data-user-id'))
      if (id) return { type: 'user', value: { $user: id } }
    }
    return undefined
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
    const targetType = cell.path === 'title' ? 'string' : column.type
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

  async function saveTableCell(
    rowRef: TableRowKey,
    column: TableColumnConfig,
    value: unknown,
  ): Promise<void> {
    const cell = tableCellConfig(rowRef, column)
    if (!cell) {
      openTableCellSetup(rowRef, column)
      return
    }
    if (!tableCellCanWrite(rowRef, column)) {
      showWarning('You do not have write access to that document.')
      return
    }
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
      if (!canReadReference(id, selectedId ?? undefined)) {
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
        },
      )
      tableDocSockets.set(id, socket)
      socket.connect()
    }
  }

  $effect(() => {
    const page = selectedId
    const section = tableSection
    const config = tableConfig
    const view = viewTableConfig
    accessRelations
    accessControl
    tableDocValues
    if (!page || (!section && !view)) {
      stopTableSubscriptions()
      return
    }
    syncTableSubscriptions(config, ...(view ? [view] : []))
  })

  $effect(() => {
    selectedId
    return () => stopTableSubscriptions()
  })

  function stopViewTable(): void {
    viewTableSocket?.close()
    viewTableSocket = null
    viewTableDocument = null
    viewTableConfig = null
    viewTableStatus = 'idle'
    viewTableError = ''
  }

  function refreshViewTable(): void {
    const document = viewTableDocument
    if (!document) return
    try {
      const snapshot = parseSnapshot(document)
      const sections = snapshot.page_sections ?? []
      const table = sections.find(
        (section) => section.type === 'table' && section.table,
      )
      if (!table?.table) {
        viewTableConfig = null
        viewTableStatus = 'error'
        viewTableError = 'The linked page has no table section.'
        return
      }
      viewTableConfig = table.table
      viewTableStatus = 'ready'
      viewTableError = ''
    } catch (error) {
      viewTableConfig = null
      viewTableStatus = 'error'
      viewTableError = errorText(error)
    }
  }

  function startViewTable(id: DocumentId): void {
    stopViewTable()
    viewTableStatus = 'loading'
    const socket = new DocumentSocket(
      id,
      { kind: 'stream' },
      {
        canWrite: () => false,
        onInitial(state) {
          if (viewTableSocket !== socket) return
          try {
            const document = new WasmCrdtDocument()
            document.loadSnapshot(state)
            viewTableDocument = document
            refreshViewTable()
          } catch (error) {
            viewTableStatus = 'error'
            viewTableError = errorText(error)
          }
        },
        onUpdate(update) {
          if (viewTableSocket !== socket) return
          if (!viewTableDocument) return
          try {
            viewTableDocument.applyUpdate(update)
            refreshViewTable()
          } catch (error) {
            viewTableStatus = 'error'
            viewTableError = errorText(error)
          }
        },
        onError(message) {
          if (viewTableSocket !== socket) return
          viewTableStatus = 'error'
          viewTableError = message
        },
      },
    )
    viewTableSocket = socket
    socket.connect()
  }

  $effect(() => {
    const page = selectedId
    const source = viewTableSourceId
    untrack(() => {
      if (!page || !source) {
        stopViewTable()
        return
      }
      startViewTable(source)
    })
    return () => untrack(stopViewTable)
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
      return parseSnapshot(document).page_sections ?? []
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
    if (!requireOnline('Creating a row page')) return null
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
    focusTableCell(rowRef, column.id)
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
    const name = editor.name.trim()
    if (name === '') {
      editor.error = 'Give the column a name.'
      return
    }
    const column: TableColumnConfig = {
      id: editor.columnId ?? newColumnId(),
      name,
      type: editor.type,
    }
    let columns: TableColumnConfig[]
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
    }
    const saved = await saveTableConfig({ ...tableConfig, columns })
    if (saved) closeTableColumnEditor()
    else editor.error = 'Could not save the column.'
  }

  function removeTableColumn(): void {
    const editor = tableColumnEditor
    const section = tableSection
    if (!editor?.columnId || !section) return
    const columnId = editor.columnId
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
      },
    })
  }

  async function moveTableColumn(
    columnId: ColumnId,
    offset: number,
  ): Promise<void> {
    if (!requirePageWrite()) return
    const columns = moveItemByOffset(
      tableConfig.columns,
      tableConfig.columns.findIndex((column) => column.id === columnId),
      offset,
    )
    if (!columns) return
    await saveTableConfig({ ...tableConfig, columns })
  }

  function beginTableColumnDrag(
    event: DragEvent,
    columnId: ColumnId,
  ): void {
    if (!requirePageWrite()) return
    if (!tableConfig.columns.some((column) => column.id === columnId)) return
    tableColumnDrag = columnId
    tableColumnDrop = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', columnId)
    }
  }

  function endTableColumnDrag(): void {
    tableColumnDrag = null
    tableColumnDrop = null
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

  function handleTableColumnReorderKeydown(
    event: KeyboardEvent,
    columnId: ColumnId,
  ): void {
    if (!event.altKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    void moveTableColumn(columnId, event.key === 'ArrowLeft' ? -1 : 1)
  }

  async function moveTableRow(
    rowRef: TableRowKey,
    offset: number,
  ): Promise<void> {
    if (!requirePageWrite()) return
    const rows = moveItemByOffset(
      tableConfig.rows,
      tableConfig.rows.findIndex((row) => row.$ref === rowRef),
      offset,
    )
    if (!rows) return
    await saveTableConfig({ ...tableConfig, rows })
  }

  function handleTableRowReorderKeydown(
    event: KeyboardEvent,
    rowRef: TableRowKey,
  ): void {
    if (!event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    void moveTableRow(rowRef, event.key === 'ArrowUp' ? -1 : 1)
  }

  function beginTableRowDrag(event: DragEvent, rowRef: TableRowKey): void {
    if (!requirePageWrite()) return
    if (!tableConfig.rows.some((row) => row.$ref === rowRef)) return
    tableRowDrag = rowRef
    tableRowDrop = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', rowRef)
    }
  }

  function endTableRowDrag(): void {
    tableRowDrag = null
    tableRowDrop = null
  }

  function dragOverTableRow(event: DragEvent, rowRef: TableRowKey): void {
    if (!pageCanWrite || !tableRowDrag || tableRowDrag === rowRef) return
    event.preventDefault()
    event.stopPropagation()
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    tableRowDrop = {
      rowRef,
      after: event.clientY > rect.top + rect.height / 2,
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropTableRow(event: DragEvent, rowRef: TableRowKey): void {
    if (!pageCanWrite || !tableRowDrag) return
    event.preventDefault()
    event.stopPropagation()
    const sourceRef = tableRowDrag
    const drop = tableRowDrop
    endTableRowDrag()
    reorderTableRow(
      sourceRef,
      rowRef,
      drop?.rowRef === rowRef ? drop.after : false,
    )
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
    tableCellEdit = referenceLink ? null : { rowRef, columnId }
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
  ): Promise<void> {
    if (!checklistSourceCanWrite() || !checklistItemCanWrite(item)) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    if (!requireOnline('Removing a checklist item')) return
    if (checklistSourceId) {
      await updateLinkedChecklistArray(
        linkedChecklistAnnotations.filter(
          (annotation) => annotation.$ref !== item.targetId,
        ),
      )
    } else {
      const items = checklistRefs
        .filter((entry) => entry.key !== item.key)
        .map((entry) => entry.annotation)
      applySectionValues([['checklist', items]])
    }
    removeRichTextReferences(`checklist:${item.targetId}`)
    if (
      checklistEntryEditor?.mode === 'edit' &&
      checklistEntryEditor.key === item.key
    ) {
      closeChecklistEntryEditor()
    }
    const properties = item.values?.properties as
      | Record<string, unknown>
      | undefined
    const ownsPage =
      ownedChecklistPages.has(item.targetId) ||
      properties?.checklist_created === true ||
      properties?.content_type === 'checklist'
    if (!ownsPage) return
    try {
      await workspace.deleteDocument(item.targetId)
      ownedChecklistPages.delete(item.targetId)
      documents = documents.filter(
        (document) => document.id !== item.targetId,
      )
      const titles = { ...pageTitles }
      delete titles[item.targetId]
      pageTitles = titles
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        editorError = errorText(error)
      }
    }
  }

  function reorderChecklist(sourceKey: string, insertIndex: number): void {
    if (!checklistSourceCanWrite()) {
      showWarning('You have read-only access to this checklist.')
      return
    }
    if (checklistSourceId) {
      const sourceIndex = linkedChecklistAnnotations.findIndex(
        (annotation, index) => `linked:${index}:${annotation.$ref}` === sourceKey,
      )
      const moved = linkedChecklistAnnotations[sourceIndex]
      const items = moveItemToIndex(
        linkedChecklistAnnotations,
        sourceIndex,
        insertIndex,
      )
      if (!items || moved === undefined) return
      void updateLinkedChecklistArray(items)
      const newIndex = items.indexOf(moved)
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
    const items = moveItemToIndex(
      checklistRefs.map((item) => item.annotation),
      sourceIndex,
      insertIndex,
    )
    if (!items || moved === undefined) return
    applySectionValues([['checklist', items]])
    const newIndex = items.indexOf(moved)
    if (newIndex >= 0) {
      pendingChecklistReorderFocus = {
        targetId: moved.$ref,
        key: referenceKey('checklist', newIndex, moved),
      }
    }
  }

  function beginChecklistDrag(
    event: DragEvent,
    key: string,
    sectionId: PageSectionKey,
  ): void {
    if (!checklistSourceCanWrite()) return
    checklistDragKey = key
    checklistDragSection = sectionId
    checklistDrop = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', key)
    }
  }

  function endChecklistDrag(): void {
    checklistDragKey = null
    checklistDragSection = null
    checklistDrop = null
  }

  function dragOverChecklistSlot(
    event: DragEvent,
    sectionId: PageSectionKey,
    index: number,
  ): void {
    if (!checklistDragKey || checklistDragSection !== sectionId) return
    event.preventDefault()
    event.stopPropagation()
    checklistDrop = { index }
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
    reorderChecklist(sourceKey, index)
  }

  async function moveChecklistItem(
    key: string,
    offset: number,
  ): Promise<void> {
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
      await updateLinkedChecklistArray(items)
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
      const items = moveItemByOffset(
        checklistRefs.map((item) => item.annotation),
        index,
        offset,
      )
      if (!items || moved === undefined) return
      applySectionValues([['checklist', items]])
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
  ): void {
    if (!event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    void moveChecklistItem(key, event.key === 'ArrowUp' ? -1 : 1)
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
    const patches = readPropertyPatches()
    if (patches.length === 0) return false
    flushingProperties = true
    let changed = false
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
    if (changed) await resolvePageTree()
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
      finishPropertyEdit()
    }, 0)
  }

  function handlePropertyPointerDown(event: PointerEvent): void {
    if (editingProperty === null) return
    const target = event.target
    if (!(target instanceof Node)) return
    const row = document.querySelector<HTMLElement>('tr.property-editing')
    if (row?.contains(target)) return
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
    if (INTERNAL_PROPERTY_KEYS.has(nextName)) {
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
    return { type, value: parsePropertyValue(type, raw) }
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
    if (INTERNAL_PROPERTY_KEYS.has(name)) {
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
    const current = findPageSection(section.id)
    if (current && sameValue(current, section)) {
      return Promise.resolve(true)
    }
    return applyPageSectionUpdate((document) =>
      document.setPageSection(section.id, JSON.stringify(section)),
    )
  }

  function insertPageSection(
    index: number,
    section: PageSectionEntry,
  ): Promise<boolean> {
    return applyPageSectionUpdate((document) =>
      document.insertPageSection(index, JSON.stringify(section)),
    )
  }

  function removePageSection(id: string): Promise<boolean> {
    return applyPageSectionUpdate((document) => document.removePageSection(id))
  }

  function movePageSectionTo(id: string, index: number): Promise<boolean> {
    return applyPageSectionUpdate((document) =>
      document.movePageSection(id, index),
    )
  }

  function startNewSectionAfter(afterKey: PageSectionKey): void {
    if (!requirePageWrite()) return
    newSectionAfterKey = afterKey
    newSectionDraft.value = ''
    newSectionMenuIndex = 0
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
    const hasTable = pageSections.some((section) => section.type === 'table')
    const commands = SECTION_COMMANDS.filter(
      (command) => command.command !== 'table' || !hasTable,
    )
    return filterSectionCommands(commands, query)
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
    if (command.type === 'heading') {
      const index = pageSectionIndex(afterKey)
      const sectionId = newSectionId()
      const saved = await insertPageSection(
        index >= 0 ? index + 1 : pageSections.length,
        {
          id: sectionId,
          type: 'heading',
          level: 'level' in command ? command.level : 2,
          value: '',
        },
      )
      if (!saved) return
      await tick()
      document
        .querySelector<HTMLElement>(
          `[data-page-section="${CSS.escape(sectionId)}"] .heading-input`,
        )
        ?.focus()
      return
    }
    if (command.type === 'view') {
      if (pageSections.some((section) => section.type === 'view')) {
        showError('This page already has a view.')
        return
      }
      const checklist = pageSections.find(
        (section) => section.type === 'checklist',
      )
      if (checklist) {
        const checklistIndex = pageSectionIndex(checklist.id)
        await removeSection(checklist)
        await insertPageSection(
          Math.max(0, Math.min(checklistIndex, pageSections.length)),
          { id: newSectionId(), type: 'view' },
        )
        return
      }
      const index = pageSectionIndex(afterKey)
      await insertPageSection(
        index >= 0 ? index + 1 : pageSections.length,
        { id: newSectionId(), type: 'view' },
      )
      return
    }
    if (pageSections.some((section) => section.type === command.type)) {
      showWarning(`${command.label} already exists.`)
      return
    }
    const index = pageSectionIndex(afterKey)
    const sectionId = newSectionId()
    await insertPageSection(
      index >= 0 ? index + 1 : pageSections.length,
      command.type === 'table'
        ? {
            id: sectionId,
            type: command.type,
            table: {
              columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
              rows: [{ $ref: newLocalRowId() }],
              cells: {},
            },
          }
        : { id: sectionId, type: command.type },
    )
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
  ): void {
    if (!requirePageWrite()) return
    const command = SECTION_COMMANDS.find(
      (entry) => entry.command === commandId,
    )
    if (!command || command.type === 'text') return
    const beforeIds = new Set(pageSections.map((section) => section.id))
    void insertBuiltInBlockAfter(commandId, sectionId).then(() => {
      const inserted = pageSections.some(
        (section) => !beforeIds.has(section.id),
      )
      if (!inserted || !isRichTextEmpty(html)) return
      // The source text held only the command; drop it so the page does not
      // keep an empty text block above the inserted section.
      const source = findPageSection(sectionId)
      if (source?.type === 'text') void removeSection(source)
    })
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
    const docId = viewSourceId
    viewSourceEditor = {
      anchor: `[data-view-link="${sectionId}"]`,
      docId,
      section: viewSourceKind,
      availableSections: ['checklist', 'table'],
      loading: false,
      loadingSections: false,
      error: '',
    }
    if (docId) void refreshViewSourceSections(docId)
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
    const section = viewSection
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
      if (saved) viewSourceEditor = null
    } catch (error) {
      editor.error = errorText(error)
    } finally {
      editor.loading = false
    }
  }

  async function clearViewSource(): Promise<void> {
    const section = viewSection
    if (!section) return
    if (checklistSourceId) {
      void applySectionValues([['checklist', []]])
    }
    const saved = await savePageSection({ id: section.id, type: 'view' })
    if (saved) viewSourceEditor = null
  }

  function viewSourceEditorUnpublished(
    editor: NonNullable<typeof viewSourceEditor>,
  ): boolean {
    return (
      (editor.docId ?? '') !== (viewSourceId ?? '') ||
      editor.section !== viewSourceKind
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

  async function focusTextSection(id: string, attempt = 0): Promise<void> {
    await tick()
    const element = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(id)}"] .rich-text-content`,
    )
    if (element) {
      element.focus()
      return
    }
    if (attempt < 20) {
      setTimeout(() => void focusTextSection(id, attempt + 1), 50)
    }
  }

  async function persistSection(id: string, html: string): Promise<void> {
    const value = isRichTextEmpty(html) ? '' : html
    const section = findPageSection(id)
    if (!section || section.value === value) return
    await savePageSection({ ...section, value })
  }

  function scheduleSectionSave(id: string, html: string): void {
    sectionDrafts.value = { ...sectionDrafts.value, [id]: html }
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
    return true
  }

  function saveSection(id: string, html: string): void {
    const timer = sectionSaveTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      sectionSaveTimers.delete(id)
    }
    if (isRichTextEmpty(html) && discardEmptyLastSection(id)) return
    void persistSection(id, html)
  }

  async function persistHeadingSection(
    id: string,
    value: string,
  ): Promise<void> {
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
      tableCellSetup = null
      tableColumnDrag = null
      tableColumnDrop = null
      tableRowDrag = null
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
    await removePageSection(section.id)
  }

  function confirmRemoveSection(id: PageSectionKey): void {
    if (!requirePageWrite()) return
    const section = findPageSection(id)
    if (!section) return
    if (section.type === 'text' || section.type === 'heading') {
      if ((section.value ?? '').trim() === '') {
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
      pageReorderMode = false
      arrangeActiveSection = null
      endPageSectionDrag()
      return
    }
    // Arrange mode makes section content inert; close any open inline editor
    // first so it does not stay half-active underneath the layout mode.
    if (checklistEntryEditor) closeChecklistEntryEditor()
    if (tableColumnEditor) closeTableColumnEditor()
    if (tableCellSetup) closeTableCellSetup()
    if (tableCellEdit) finishTableCellEdit(true)
    viewSourceEditor = null
    pageReorderMode = true
    arrangeActiveSection =
      focusedSectionKey && isPageSectionKey(focusedSectionKey)
        ? focusedSectionKey
        : (pageSections[0]?.id ?? null)
  }

  function noteArrangeTarget(target: EventTarget | null): void {
    if (!pageReorderMode) return
    if (!(target instanceof Element)) return
    const section = target.closest<HTMLElement>('[data-page-section]')
    const key = section?.dataset.pageSection
    if (key && isPageSectionKey(key)) arrangeActiveSection = key
  }

  function arrangeShortcutsBlocked(): boolean {
    return Boolean(
      confirmDialog ||
        settingsOpen ||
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
    pageSectionDrag = key
    pageSectionDrop = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', key)
    }
  }

  function endPageSectionDrag(): void {
    pageSectionDrag = null
    pageSectionDrop = null
  }

  function dragOverPageSection(event: DragEvent, index: number): void {
    if (!pageSectionDrag) return
    event.preventDefault()
    event.stopPropagation()
    pageSectionDrop = { index }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropPageSection(event: DragEvent, index: number): void {
    if (!pageSectionDrag) return
    event.preventDefault()
    event.stopPropagation()
    const sourceKey = pageSectionDrag
    const sourceIndex = pageSectionIndex(sourceKey)
    const targetIndex = sourceIndex < index ? index - 1 : index
    const clamped = Math.min(
      Math.max(targetIndex, 0),
      Math.max(pageSections.length - 1, 0),
    )
    endPageSectionDrag()
    if (sourceIndex < 0 || sourceIndex === clamped) return
    void movePageSectionTo(sourceKey, clamped)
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

  function handlePageSectionHandleKeydown(
    event: KeyboardEvent,
    key: PageSectionKey,
  ): void {
    const offset = arrangeMoveOffset(event)
    if (offset === null) return
    event.preventDefault()
    void movePageSection(key, offset)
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
      const cached = readJson<DocumentSummary[]>('documents', [])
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
        pageCount: readJson<DocumentSummary[]>('documents', []).length,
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
        pageCount: readJson<DocumentSummary[]>('documents', []).length,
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
    snapshot = { shape: null, sections: {}, properties: {}, page_sections: null }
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
    stopViewTable()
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

  function startCreateFolder(parentId: string): void {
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

  function contextMenuTitle(target: ContextTarget): string {
    // A single page or folder is already identified by the row that opened the
    // menu, so repeating its name as a menu heading is just noise.
    if (target.kind === 'page' || target.kind === 'folder') return ''
    if (target.kind === 'offline-page') return 'Offline cache'
    if (target.kind === 'pages') {
      return `${target.pageIds.length} pages selected`
    }
    if (target.kind === 'folders') {
      return `${target.folderIds.length} folders selected`
    }
    return 'Pages'
  }

  /**
   * Folder keys covered by removed subtrees, minus any key still present in
   * the saved tree. Duplicated filters elsewhere in the tree keep their key.
   */
  function removedFolderKeys(
    removed: IndexNode[],
    tree: IndexTree,
  ): FolderKey[] {
    const remaining = new Set(collectFolderKeys(tree.nodes))
    return [...new Set(removed.flatMap((node) => collectFolderKeys([node])))]
      .filter((key) => !remaining.has(key))
      .map((key) => tryFolderKey(key))
      .filter((key): key is FolderKey => key !== null)
  }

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
    if (!selectedPageIds.includes(pageId)) {
      selectedPageIds = [pageId]
      selectionAnchorId = pageId
    }
    selectedFolderIds = []
    folderSelectionAnchorId = null
    const ids = [...selectedPageIds]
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
    if (!selectedFolderIds.includes(folderId)) {
      selectedFolderIds = [folderId]
      folderSelectionAnchorId = folderId
    }
    selectedPageIds = []
    selectionAnchorId = null
    const ids = [...selectedFolderIds]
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
  }

  function dragOverFolder(event: DragEvent, folderId: string): void {
    if (!dragging) return
    event.preventDefault()
    dropTargetId = folderId
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropOnFolder(
    event: DragEvent,
    folder: ResolvedFolder,
  ): void {
    if (!dragging) return
    event.preventDefault()
    const current = dragging
    endDrag()
    if (current.kind === 'pages') {
      void movePagesToFolder(current.ids, folder)
    } else {
      void moveFoldersToFolder(current.ids, folder.id)
    }
  }

  function dragOverRoot(event: DragEvent): void {
    if (dragging?.kind !== 'folders') return
    event.preventDefault()
    dropTargetId = 'root'
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropOnRoot(event: DragEvent): void {
    if (dragging?.kind !== 'folders') return
    event.preventDefault()
    const ids = [...dragging.ids]
    endDrag()
    void moveFoldersToRoot(ids)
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
    if (key === 'root' || key === '') return 'Top level'
    const folder = findFolderByFilterKey(pageTree, key)
    if (folder) return folder.name
    const segment = key.split('/').pop()
    return segment && segment !== '' ? segment : key
  }

  function clearDocumentSearch(): void {
    documentSearchQuery = ''
  }

  async function loadTrash(): Promise<void> {
    if (!networkOnline) {
      trashDocuments = []
      trashError = 'Trash needs a connection.'
      return
    }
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
        trashDocuments = []
        trashError = 'Trash needs a connection.'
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
    profileError = ''
    passwordError = ''
    profilePassword = ''
    profilePasswordConfirm = ''
    offlineStorageError = ''
    offlineStorageNotice = ''
    if (settingsTab === 'user') {
      profileUsername = session?.username ?? ''
    } else if (settingsTab === 'offline') {
      void loadOfflineStorage()
    } else {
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
    profileError = ''
    passwordError = ''
    profilePassword = ''
    profilePasswordConfirm = ''
  }

  async function saveProfileName(): Promise<void> {
    if (!session) return
    const username = profileUsername.trim()
    if (username === '') {
      profileError = 'Enter a name.'
      return
    }
    if (username === displayUsername()) {
      profileError = ''
      return
    }
    if (!requireOnline('Changing your name')) {
      profileError = 'Changing your name needs a connection.'
      return
    }
    savingProfile = true
    profileError = ''
    try {
      const updated = await api.updateUser(session.user_id, {
        username,
      })
      applyUserSummary(updated)
      void refreshUserDirectory()
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      profileError = errorText(error)
    } finally {
      savingProfile = false
    }
  }

  async function saveProfilePassword(): Promise<void> {
    if (!session) return
    if (profilePassword.length < 8) {
      passwordError = 'Use at least 8 characters.'
      return
    }
    if (profilePassword !== profilePasswordConfirm) {
      passwordError = 'Passwords do not match.'
      return
    }
    if (!requireOnline('Changing your password')) {
      passwordError = 'Changing your password needs a connection.'
      return
    }
    savingPassword = true
    passwordError = ''
    try {
      await api.updateUser(session.user_id, {
        password: profilePassword,
      })
      saveLocalAuth(profilePassword)
      profilePassword = ''
      profilePasswordConfirm = ''
      showNotice('Password updated.')
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      passwordError = errorText(error)
    } finally {
      savingPassword = false
    }
  }

  function userInitial(user: UserSummary): string {
    const name = user.username.trim()
    return (name.slice(0, 1) || '?').toUpperCase()
  }

  function roleLabel(role: string): string {
    const label = role.trim()
    return label === '' ? 'Member' : label.charAt(0).toUpperCase() + label.slice(1)
  }

  const USERNAME_RULE =
    'Use only letters, numbers, hyphens, and underscores'

  function validUsername(value: string): boolean {
    return /^[A-Za-z0-9_-]+$/.test(value)
  }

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
      profileUsername = updated.username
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

  function invitationStatus(invitation: InvitationSummary): string {
    if (invitation.used_at) return 'Used'
    if (invitation.revoked_at) return 'Cancelled'
    if (Date.parse(invitation.expires_at) <= Date.now()) return 'Expired'
    return 'Active'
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

  /** Folder keys from the nearest parent up to the workspace root. */
  function folderShareChain(
    start: string,
    includeStart: boolean,
  ): FolderKey[] {
    const chain: FolderKey[] = []
    let current = start.trim().replace(/^\/+|\/+$/g, '')
    let first = true
    while (current !== '') {
      if (includeStart || !first) {
        const key = tryFolderKey(current)
        if (key) chain.push(key)
      }
      first = false
      const index = current.lastIndexOf('/')
      if (index < 0) break
      current = current.slice(0, index)
    }
    return chain
  }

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
    const lists = await Promise.all(
      chain.map(async (folder) => {
        try {
          return await workspace.objectRelations('folder', folder)
        } catch {
          return []
        }
      }),
    )
    const inherited = new Map<string, InheritedAccess>()
    chain.forEach((folder, index) => {
      for (const relation of lists[index] ?? []) {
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
    if (networkOnline) void loadUsers()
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
      for (const subject of changes) {
        const subjectValue =
          subject === '*' || isRoleSubject(subject)
            ? subject
            : tryUserId(subject)
        if (!subjectValue) continue
        const relation = shareDraft.value[subject] ?? ''
        if (relation === '') {
          await workspace.deleteRelation(subjectValue, target.kind, target.id)
          const applied = { ...shareRelations }
          delete applied[subject]
          shareRelations = applied
        } else if (relation === 'viewer' || relation === 'editor') {
          await workspace.setRelation(
            subjectValue,
            target.kind,
            target.id,
            relation,
          )
          shareRelations = { ...shareRelations, [subject]: relation }
        }
      }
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
    if (!requireOnline('Restoring a page')) return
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
    if (!requireOnline('Moving pages to trash')) return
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

  function topLevelFolderIds(ids: string[]): string[] {
    const unique = [...new Set(ids)]
    return unique.filter(
      (id) =>
        !unique.some(
          (other) => other !== id && id.startsWith(`${other}.`),
        ),
    )
  }

  function sortPathsDescending(ids: string[]): string[] {
    return [...ids].sort((left, right) => {
      const a = left.split('.').map(Number)
      const b = right.split('.').map(Number)
      const length = Math.max(a.length, b.length)
      for (let index = 0; index < length; index += 1) {
        const difference = (b[index] ?? -1) - (a[index] ?? -1)
        if (difference !== 0) return difference
      }
      return 0
    })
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

  function isTextEntryTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false
    const input = target.closest('input')
    if (input instanceof HTMLInputElement) {
      // Checkboxes and radios have no text of their own; Ctrl+A on one should
      // fall through to the checklist entry that contains it.
      return input.type !== 'checkbox' && input.type !== 'radio'
    }
    return (
      target.closest('textarea, [contenteditable="true"]') !== null
    )
  }

  function applySelectAllScope(
    scope: ReturnType<typeof selectAllScope>,
  ): void {
    if (!scope) return
    if (scope.editor) {
      scope.editor.focus()
      scope.editor.dispatchEvent(
        new Event('planrs-select-all', { bubbles: true }),
      )
      return
    }
    selectAllWithin(scope.rangeRoot)
  }

  /**
   * Keep Ctrl/Cmd+A local to the block under the caret. Cells, checklist
   * entries, and text sections contain their own text, so select just that
   * content instead of the whole page. Mouse drags are untouched, which keeps
   * cross-section and heading selections working.
   */
  function handleTextSelectAll(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey)) return
    if (event.altKey || event.shiftKey) return
    if (event.key.toLowerCase() !== 'a') return
    const target = event.target
    if (!(target instanceof Element)) return
    if (isTextEntryTarget(target)) return
    const scope = selectAllScope(target)
    if (!scope) return
    event.preventDefault()
    applySelectAllScope(scope)
  }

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

  async function readPageState(id: DocumentId): Promise<Uint8Array> {
    const sourceSocket = new DocumentSocket(id, { kind: 'stream' }, {})
    sourceSocket.connect()
    try {
      return await sourceSocket.waitForInitial(15_000)
    } finally {
      sourceSocket.close()
    }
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
    let copyTitle = sourceTitle
    let titleDelta: Uint8Array | null = null
    try {
      copyTitle = `${baseTitle} copy`
      titleDelta = sourceDocument.setProperty(
        'title',
        JSON.stringify(copyTitle),
      )
    } catch {
      copyTitle = sourceTitle
      titleDelta = null
    }
    const copy = await workspace.createDocument({
      ...source.properties,
      ...(propertiesOverride ?? {}),
    })
    try {
      await withPageSocket(copy.id, (_document, pageSocket) => {
        pageSocket.sendUpdate(state)
        if (titleDelta && titleDelta.length > 0) {
          pageSocket.sendUpdate(titleDelta)
        }
      })
      pageTitles = { ...pageTitles, [copy.id]: copyTitle || '📄 Untitled' }
    } catch (error) {
      try {
        await workspace.deleteDocument(copy.id)
      } catch {
        // Best-effort cleanup of the failed copy.
      }
      throw error
    }
  }

  async function duplicatePages(ids: DocumentId[]): Promise<void> {
    if (!requireOnline('Duplicating pages')) return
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

  function copyFolderFilter(
    sourceFilter: Record<string, string>,
    targetFilter: Record<string, string>,
  ): Record<string, unknown> {
    const properties: Record<string, unknown> = {}
    for (const key of Object.keys(sourceFilter)) {
      if (!(key in targetFilter)) properties[key] = null
    }
    Object.assign(properties, targetFilter)
    return properties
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
    if (!requireOnline('Duplicating folders')) return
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

  function scheduleHistoryRefresh(): void {
    if (!selectedId) return
    if (historyTimer) clearTimeout(historyTimer)
    historyTimer = setTimeout(() => {
      historyTimer = null
      if (!selectedId) return
      const id = selectedId
      void loadHistory(null, false)
      void loadPageActivity(id)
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
    tableCellSetup = null
    await connectDocument(id)
    await loadHistory(null, false)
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

  function writeTemplateProperties(
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
    properties: Record<string, unknown>,
  ): void {
    for (const [name, value] of Object.entries(properties)) {
      const update = document.setProperty(name, JSON.stringify(value))
      if (update.length > 0) pageSocket.sendUpdate(update)
    }
  }

  function writeTemplatePageSections(
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
    sections: PageSectionEntry[],
  ): void {
    const update = document.setPageSections(JSON.stringify(sections))
    if (update.length > 0) pageSocket.sendUpdate(update)
  }

  async function withDocumentSocket(
    id: DocumentId,
    action: (
      document: WasmCrdtDocument,
      pageSocket: DocumentSocket,
    ) => void | Promise<void>,
    barrierSection?: string,
  ): Promise<void> {
    const pageSocket = new DocumentSocket(id, { kind: 'stream' }, {})
    pageSocket.connect()
    try {
      const initial = await pageSocket.waitForInitial(30_000)
      const document = new WasmCrdtDocument()
      document.loadSnapshot(initial)
      await action(document, pageSocket)
      if (barrierSection) await pageSocket.requestSection(barrierSection)
    } finally {
      pageSocket.close()
    }
  }

  async function withPageSocket(
    id: DocumentId,
    action: (
      document: WasmCrdtDocument,
      pageSocket: DocumentSocket,
    ) => void | Promise<void>,
    barrierSection = 'properties',
  ): Promise<void> {
    await withDocumentSocket(id, action, barrierSection)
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
      pageSections.push({
        id: newSectionId(),
        type: 'heading',
        level: options.introHeadingLevel ?? 2,
        value: options.introHeading,
      })
    }
    pageSections.push({
      id: newSectionId(),
      type: 'text',
      value: options.intro,
    })
    for (const section of options.extraText ?? []) {
      if (section.heading) {
        pageSections.push({
          id: newSectionId(),
          type: 'heading',
          level: section.level ?? 2,
          value: section.heading,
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
        pageSections.push({
          id: newSectionId(),
          type: 'heading',
          level: options.tableHeadingLevel ?? 2,
          value: options.tableHeading,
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
      writeTemplatePageSections(document, pageSocket, pageSections)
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
    if (!requireOnline('Creating a page')) return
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
    const onlineListener = () => handleBrowserOnline()
    const offlineListener = () => handleBrowserOffline()
    const hashListener = () => void handleHashChange()
    const focusInListener = (event: FocusEvent) => handleSectionFocusIn(event)
    const focusOutListener = (event: FocusEvent) => handleSectionFocusOut(event)
    const selectionChangeListener = () => {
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
    document.addEventListener('selectstart', selectStartListener, true)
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
      window.removeEventListener('online', onlineListener)
      window.removeEventListener('offline', offlineListener)
      window.removeEventListener('hashchange', hashListener)
      window.removeEventListener('resize', resizeListener)
      window.removeEventListener('storage', storageListener)
      window.removeEventListener('pointerdown', pointerDownListener, true)
      document.removeEventListener('focusin', focusInListener)
      document.removeEventListener('focusout', focusOutListener)
      document.removeEventListener('selectionchange', selectionChangeListener)
      document.removeEventListener('selectstart', selectStartListener, true)
      unsubscribeAccess()
      unsubscribeConnection()
      if (historyTimer) clearTimeout(historyTimer)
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

{#snippet pencilIcon()}<Icon name="pencil" />{/snippet}

{#snippet plusIcon()}<Icon name="plus" />{/snippet}

{#snippet checklistEntryEditorPanel()}
  {#if checklistEntryEditor}
    <PopupForm
      class="check-entry-mapping"
      ariaLabel="Checklist entry properties"
      position={(node) => floatChecklistEntryPanel(node)}
      unpublished={checklistEntryEditorUnpublished(checklistEntryEditor)}
      onclose={closeChecklistEntryEditor}
    >
      <SearchPicker
        value={checklistEntryEditor.targetId}
        options={checklistEntryPageOptions}
        placeholder="Search pages…"
        ariaLabel="Search pages"
        onchange={(id) => chooseChecklistEntryPage(id as DocumentId)}
      />
      {#if checklistEntryEditor.targetId !== ''}
        {#if checklistEntryEditor.loading}
          <p class="muted small">Loading properties…</p>
        {:else if checklistEntryEditor.fields.length === 0}
          <p class="muted small">This page has no properties to use.</p>
        {:else}
          <label>
            <span>Label</span>
            <FieldDropdown
              value={checklistEntryEditor.label}
              options={checklistEntryLabelOptions}
              placeholder="Choose a property…"
              ariaLabel="Label property"
              onchange={(value) => {
                if (checklistEntryEditor) checklistEntryEditor.label = value
              }}
            />
          </label>
          <div class="checklist-page-field">
            <span>Checked</span>
            <div class="checklist-page-field-row">
              <FieldDropdown
                value={checklistEntryEditor.done}
                options={checklistEntryDoneOptions}
                placeholder="Choose a property…"
                ariaLabel="Checked property"
                onchange={(value) => {
                  if (checklistEntryEditor) checklistEntryEditor.done = value
                }}
              />
              {#if canWriteReference(checklistEntryEditor.targetId)}
                <button
                  type="button"
                  class="secondary small"
                  onclick={openChecklistEntryNewProperty}
                >
                  New
                </button>
              {/if}
            </div>
          </div>
          {#if checklistEntryEditor.newPropertyOpen}
            <div class="checklist-page-new-property">
              <input
                bind:value={checklistEntryEditor.newPropertyName}
                placeholder="done"
                aria-label="New boolean property name"
                use:focusOnMount
              />
              <button
                type="button"
                class="small"
                disabled={checklistEntryEditor.newPropertyName.trim() === ''}
                onclick={() => void createChecklistEntryBooleanProperty()}
              >
                Create
              </button>
              <button
                type="button"
                class="secondary small"
                onclick={closeChecklistEntryNewProperty}
              >
                Cancel
              </button>
            </div>
          {/if}
        {/if}
        {#if checklistEntryEditor.error}
          <p class="error small">{checklistEntryEditor.error}</p>
        {/if}
      {/if}
      <div class="checklist-page-actions">
        <button
          type="button"
          class="secondary small"
          onclick={closeChecklistEntryEditor}
        >
          Cancel
        </button>
        {#if checklistEntryEditor.targetId !== ''}
          <button
            type="button"
            class="small"
            disabled={!checklistEntryEditor.label ||
              !checklistEntryEditor.done ||
              checklistEntryEditor.loading}
            onclick={() => void saveChecklistEntryEditor()}
          >
            Save
          </button>
        {/if}
      </div>
    </PopupForm>
  {/if}
{/snippet}

{#snippet tableHeaderSnippet(context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>)}
  {@const column = tableConfig.columns.find(
    (entry) => entry.id === context.column.id,
  )}
  {@const columnIndex = tableConfig.columns.findIndex(
    (entry) => entry.id === context.column.id,
  )}
  {#if column}
    <div class="table-column-head">
      {#if pageCanWrite}
        <button
          type="button"
          class="table-column-drag"
          draggable={tableCellEdit === null}
          data-touch-drag={tableCellEdit === null ? 'immediate' : undefined}
          data-table-column-drag={column.id}
          title={`Reorder column ${column.name} (Alt+←/→)`}
          aria-label={`Reorder column ${column.name}`}
          onkeydown={(event) =>
            handleTableColumnReorderKeydown(event, column.id)}
        >
          {@render gripIcon()}
        </button>
      {/if}
      {#if pageCanWrite}
        <button
          type="button"
          class="table-column-button"
          data-table-column={column.id}
          title="Edit column"
          aria-label={`Edit column ${column.name}`}
          onkeydown={(event) =>
            handleTableColumnReorderKeydown(event, column.id)}
          onclick={() => openEditTableColumn(column)}
        >
          <span class="table-column-name">{column.name}</span>
          <span class="table-column-meta">{column.type}</span>
        </button>
      {:else}
        <div class="table-column-button">
          <span class="table-column-name">{column.name}</span>
          <span class="table-column-meta">{column.type}</span>
        </div>
      {/if}
    </div>
    {#if pageCanWrite &&
      columnIndex >= 0 &&
      columnIndex < tableConfig.columns.length - 1}
      <button
        type="button"
        class="table-column-handle"
        data-table-column-handle={columnIndex}
        data-touch-drag-ignore
        title="Add column here"
        aria-label={`Add column after ${column.name}`}
        onclick={() =>
          openNewTableColumn(
            columnIndex + 1,
            `[data-table-column-handle="${columnIndex}"]`,
          )}
      >
        +
      </button>
    {/if}
  {/if}
{/snippet}

{#snippet tableToolsHeaderSnippet()}
  {#if pageCanWrite}
    <button
      type="button"
      class="table-ghost-add"
      data-table-add-column
      title="Add column"
      aria-label="Add column"
      onclick={() => openNewTableColumn()}
    >
      +
    </button>
  {/if}
{/snippet}

{#snippet tableActionsSnippet(context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>)}
  {@const row = context.row.original}
  {#if pageCanWrite}
    <button
      type="button"
      class="table-row-drag table-row-drag-outside"
      draggable={tableCellEdit === null}
      data-touch-drag={tableCellEdit === null ? 'immediate' : undefined}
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

{#snippet viewTableHeaderSnippet(context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>)}
  {@const config = viewTableConfig}
  {@const column = config?.columns.find(
    (entry) => entry.id === context.column.id,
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

{#snippet viewTableCellSnippet(context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>)}
  {@const config = viewTableConfig}
  {@const row = context.row.original}
  {@const column = config?.columns.find(
    (entry) => entry.id === context.column.id,
  )}
  {#if config && column}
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
    {@const cellSelectionText = tableCellSelectionText(cellValue, {
      documents: propertyDocumentOptions,
      users: propertyUserOptions,
    })}
    <div
      class="table-cell"
      data-selection-key={cellSelectionKey}
      data-selection-private="true"
    >
      {#if cellSelections.length > 0}
        <RemoteTextSelection
          text={cellSelectionText ?? ''}
          selections={cellSelections}
          fallback="chip"
          mode={cellSelectionText === null ? 'chip' : 'both'}
        />
      {/if}
      {#if cellValue === undefined && !cellRedacted}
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
          onOpenDocument={(id, section, property) =>
            void openDocumentReference(id, section, property)}
          onOpenUser={openUserProfile}
        />
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet tableCellSnippet(context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>)}
  {@const row = context.row.original}
  {@const column = tableConfig.columns.find(
    (entry) => entry.id === context.column.id,
  )}
  {#if column}
    {@const cellValue = tableCellValue(row.$ref, column)}
    {@const cellRedacted = tableCellRedacted(tableConfig, row.$ref, column)}
    {@const cellReference = tableCellReferenceDisplay(
      tableConfig,
      row.$ref,
      column,
      tableRowPageIds,
    )}
    {@const cellSelectionKey = tableCellKey(row.$ref, column.id)}
    {@const cellSelections = cellRedacted
      ? []
      : (remoteSelections[cellSelectionKey] ?? [])}
    {@const cellFocusUsers = remoteCellFocus[cellSelectionKey] ?? []}
    {@const cellSelectionText = tableCellSelectionText(cellValue, {
      documents: propertyDocumentOptions,
      users: propertyUserOptions,
    })}
    {@const editing =
      pageCanWrite &&
      tableCellEdit?.rowRef === row.$ref &&
      tableCellEdit.columnId === column.id}
    {@const hasLinkAction = pageCanWrite &&
      tableCellConfig(row.$ref, column) !== null}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="table-cell"
      class:is-editing={editing}
      class:remote-cell-focus={cellFocusUsers.length > 0}
      class:has-link-action={hasLinkAction}
      data-table-cell={cellSelectionKey}
      data-table-row-ref={row.$ref}
      data-table-column-id={column.id}
      data-selection-key={cellSelectionKey}
      data-selection-private="true"
      style:--cell-focus-color={cellFocusUsers[0]?.color}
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
      {#if cellValue === undefined && !cellRedacted}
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
          onOpenDocument={(id, section, property) =>
            void openDocumentReference(id, section, property)}
          onOpenUser={openUserProfile}
        />
      {/if}
      {#if editing}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="table-cell-editor"
          role="group"
          aria-label="Edit cell value"
          onfocusout={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget as Node | null)
            ) {
              finishTableCellEdit()
            }
          }}
          onkeydown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              finishTableCellEdit(true)
            }
          }}
        >
          <PropertyValueEditor
            value={tableCellEditorValue(row.$ref, column)}
            documents={linkOptions}
            users={propertyUserOptions}
            readOnly={!tableCellCanWrite(row.$ref, column)}
            showType={false}
            multiline
            loadReferenceTarget={(id) =>
              loadReferenceTarget(id as DocumentId)}
            onNavigate={(direction) =>
              focusAdjacentTableCell(row.$ref, column, direction)}
            onchange={(next) => void saveTableCell(row.$ref, column, next)}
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
    <PopupForm
      class="table-column-editor"
      ariaLabel={tableColumnEditor.mode === 'edit'
        ? 'Edit table column'
        : 'New table column'}
      position={(node) => floatAnchoredPanel(node, tableColumnEditor!.anchor)}
      keepFocus={[tableColumnEditor!.anchor]}
      unpublished={tableColumnEditorUnpublished(tableColumnEditor)}
      onclose={closeTableColumnEditor}
    >
      <label class="checklist-page-field">
        <span>Column name</span>
        <input
          bind:value={tableColumnEditor.name}
          placeholder="Status"
          aria-label="Column name"
          use:focusOnMount
        />
      </label>
      <label class="checklist-page-field">
        <span>Type</span>
        <Select
          ariaLabel="Column type"
          value={tableColumnEditor.type}
          options={PROPERTY_TYPE_OPTIONS}
          onchange={(value) => {
            if (tableColumnEditor) {
              tableColumnEditor.type = tableColumnType(value)
            }
          }}
        />
      </label>
      {#if tableColumnEditor.error}
        <p class="error small">{tableColumnEditor.error}</p>
      {/if}
      <div class="checklist-page-actions">
        {#if tableColumnEditor.mode === 'edit'}
          <button
            type="button"
            class="secondary small"
            onclick={removeTableColumn}
          >
            Delete
          </button>
        {/if}
        <button
          type="button"
          class="secondary small"
          onclick={closeTableColumnEditor}
        >
          Cancel
        </button>
        <button
          type="button"
          class="small"
          disabled={tableColumnEditor.name.trim() === ''}
          onclick={() => void saveTableColumn()}
        >
          {tableColumnEditor.mode === 'edit' ? 'Save' : 'Add column'}
        </button>
      </div>
    </PopupForm>
  {/if}
{/snippet}

{#snippet tableCellSetupPanel()}
  {#if tableCellSetup}
    <PopupForm
      class="table-cell-setup"
      ariaLabel="Link a table cell value"
      position={(node) => floatAnchoredPanel(node, tableCellSetup!.anchor)}
      keepFocus={[
        `[data-table-cell="${CSS.escape(
          tableCellKey(tableCellSetup!.rowRef, tableCellSetup!.columnId),
        )}"]`,
      ]}
      unpublished={tableCellSetupUnpublished(tableCellSetup)}
      focusPanel
      onclose={closeTableCellSetup}
    >
      <SearchPicker
        value={tableCellSetup.docId}
        options={tableCellDocOptions}
        placeholder="Search pages…"
        ariaLabel="Search pages"
        onchange={(id) => chooseTableCellDoc(id as DocumentId)}
      />
      {#if tableCellSetup.loading}
        <p class="muted small">Loading properties…</p>
      {:else}
        <label class="checklist-page-field">
          <span>Property</span>
          <FieldDropdown
            value={tableCellSetup.path}
            options={tableCellAttributeOptions}
            placeholder="Choose a property…"
            ariaLabel="Cell property"
            onchange={chooseTableCellProperty}
          />
        </label>
        <div class="table-cell-setup-actions">
          {#if isLocalTableRow(tableCellSetup.rowRef)}
            <button
              type="button"
              class="secondary small"
              onclick={() => void createTableRowPage()}
            >
              New page
            </button>
          {/if}
          <button
            type="button"
            class="secondary small"
            disabled={tableCellSetup.docId === ''}
            onclick={openTableCellNewProperty}
          >
            New property
          </button>
          {#if tableConfig.cells[
            tableCellKey(tableCellSetup.rowRef, tableCellSetup.columnId)
          ]}
            <button
              type="button"
              class="secondary small"
              onclick={() => void clearTableCellProperty()}
            >
              Unlink
            </button>
          {/if}
        </div>
      {/if}
      {#if tableCellSetup.newPropertyOpen}
        <div class="checklist-page-new-property">
          <input
            bind:value={tableCellSetup.newPropertyName}
            placeholder="property"
            aria-label="New property name"
            use:focusOnMount
          />
          <Select
            ariaLabel="New property type"
            value={tableCellSetup.newPropertyType}
            options={PROPERTY_TYPE_OPTIONS}
            onchange={(value) => {
              if (tableCellSetup) {
                tableCellSetup.newPropertyType = value as PropertyType
              }
            }}
          />
          <button
            type="button"
            class="small"
            disabled={tableCellSetup.newPropertyName.trim() === ''}
            onclick={() => void createTableCellProperty()}
          >
            Create
          </button>
          <button
            type="button"
            class="secondary small"
            onclick={closeTableCellNewProperty}
          >
            Cancel
          </button>
        </div>
      {/if}
      {#if tableCellSetup.error}
        <p class="error small">{tableCellSetup.error}</p>
      {/if}
      <div class="checklist-page-actions">
        <button
          type="button"
          class="secondary small"
          onclick={closeTableCellSetup}
        >
          Cancel
        </button>
        <button
          type="button"
          class="small"
          disabled={tableCellSetup.loading || tableCellSetup.docId === ''}
          onclick={() => void linkTableCellProperty()}
        >
          {tableCellSetup.path === '' ? 'Link reference' : 'Link property'}
        </button>
      </div>
    </PopupForm>
  {/if}
{/snippet}

{#snippet viewSourceEditorPanel()}
  {#if viewSourceEditor}
    <PopupForm
      class="table-cell-setup"
      ariaLabel="Link view source"
      position={(node) => floatAnchoredPanel(node, viewSourceEditor!.anchor)}
      keepFocus={[viewSourceEditor!.anchor]}
      unpublished={viewSourceEditorUnpublished(viewSourceEditor)}
      onclose={() => (viewSourceEditor = null)}
    >
      <label class="checklist-page-field">
        <span>Source document</span>
        <SearchPicker
          value={viewSourceEditor.docId}
          options={viewSourcePageOptions}
          placeholder="Search pages…"
          ariaLabel="Search view source pages"
          onchange={(id) => {
            if (!viewSourceEditor) return
            viewSourceEditor.docId = id as DocumentId
            viewSourceEditor.error = ''
            viewSourceEditor.availableSections = []
            if (id !== '') void refreshViewSourceSections(id as DocumentId)
          }}
        />
      </label>
      <label class="checklist-page-field">
        <span>Section</span>
        <FieldDropdown
          value={viewSourceEditor.section}
          options={viewSourceEditor.availableSections.map((value) => ({
            value,
            label: value === 'table' ? 'Table' : 'Checklist',
          }))}
          placeholder={
            viewSourceEditor.loadingSections
              ? 'Loading sections…'
              : 'No sections'
          }
          disabled={
            viewSourceEditor.loadingSections ||
            viewSourceEditor.availableSections.length === 0
          }
          showType={false}
          allowEmpty={false}
          ariaLabel="View source section"
          onchange={(value) => {
            if (viewSourceEditor) {
              viewSourceEditor.section =
                value === 'table' ? 'table' : 'checklist'
              viewSourceEditor.error = ''
            }
          }}
        />
      </label>
      {#if viewSourceEditor.loadingSections}
        <p class="muted small">Reading sections…</p>
      {/if}
      {#if viewSourceEditor.error}
        <p class="error small">{viewSourceEditor.error}</p>
      {/if}
      <div class="checklist-page-actions">
        {#if viewSourceId !== ''}
          <button
            type="button"
            class="secondary small"
            onclick={() => void clearViewSource()}
          >
            Unlink
          </button>
        {/if}
        <button
          type="button"
          class="secondary small"
          onclick={() => (viewSourceEditor = null)}
        >
          Cancel
        </button>
        <button
          type="button"
          class="small"
          disabled={viewSourceEditor.loading ||
            viewSourceEditor.loadingSections ||
            viewSourceEditor.docId === '' ||
            viewSourceEditor.availableSections.length === 0}
          onclick={() => void saveViewSource()}
        >
          Link
        </button>
      </div>
    </PopupForm>
  {/if}
{/snippet}

{#snippet trashIcon()}<Icon name="trash" />{/snippet}

{#snippet personLink(person: ActivityPerson | null | undefined)}
  {#if person && person.id !== '*' && person.username}
    <button
      type="button"
      class="inline-user-link"
      onclick={() => openUserProfile(person.id)}
    >
      {activityName(person)}
    </button>
  {:else}
    {activityName(person)}
  {/if}
{/snippet}

{#snippet closeIcon()}<Icon name="close" />{/snippet}

{#snippet shareIcon()}<Icon name="share" />{/snippet}

{#snippet copyIcon()}<Icon name="copy" />{/snippet}

{#snippet offlineIcon(saved: boolean)}<Icon name="offline" saved={saved} />{/snippet}

{#snippet offlinePolicyItems(pageId: DocumentId)}
  {@const policy = offlinePolicyFor(pageId)}
  {#if pageId === indexId}
    <div class="context-menu-title">The workspace index is always kept.</div>
  {:else}
  <button
    role="menuitemradio"
    aria-checked={policy === 'auto'}
    class="menu-radio"
    onclick={() => {
      setOfflinePolicy(pageId, 'auto')
      closeContextMenu()
    }}
  >
    <Icon name="clock" />
    <span class="context-menu-label">Rotate with recent pages</span>
    {#if policy === 'auto'}
      <span class="menu-check" aria-hidden="true">✓</span>
    {/if}
  </button>
  <button
    role="menuitemradio"
    aria-checked={policy === 'pinned'}
    class="menu-radio"
    onclick={() => {
      setOfflinePolicy(pageId, 'pinned')
      closeContextMenu()
    }}
  >
    <Icon name="pin" />
    <span class="context-menu-label">Always keep offline</span>
    {#if policy === 'pinned'}
      <span class="menu-check" aria-hidden="true">✓</span>
    {/if}
  </button>
  <button
    role="menuitemradio"
    aria-checked={policy === 'excluded'}
    class="menu-radio"
    onclick={() => {
      setOfflinePolicy(pageId, 'excluded')
      closeContextMenu()
    }}
  >
    <Icon name="cloud-off" />
    <span class="context-menu-label">Never cache offline</span>
    {#if policy === 'excluded'}
      <span class="menu-check" aria-hidden="true">✓</span>
    {/if}
  </button>
  {/if}
{/snippet}

{#snippet clipIcon()}<Icon name="clip" />{/snippet}

{#snippet pageSectionRail(key: PageSectionKey)}
  {@const section = findPageSection(key)}
  {#if pageCanWrite}
    <div class="page-block-rail">
      <button
        type="button"
        class="page-block-drag"
        draggable="true"
        data-touch-drag="immediate"
        data-page-block-handle={key}
        tabindex={pageReorderMode ? 0 : -1}
        title={`Reorder ${pageSectionLabel(key)} (Alt+↑/↓)`}
        aria-label={`Reorder ${pageSectionLabel(key)}`}
        ondragstart={(event) => beginPageSectionDrag(event, key)}
        ondragend={endPageSectionDrag}
        onkeydown={(event) => handlePageSectionHandleKeydown(event, key)}
      >
        {@render gripIcon()}
      </button>
      {#if section &&
      section.type !== 'text' &&
      section.type !== 'heading' &&
      section.type !== 'checklist' &&
      section.type !== 'table' &&
      section.view?.section !== 'checklist'}
        <button
          type="button"
          class="page-block-add"
          title="Add section below"
          aria-label="Add section below"
          onclick={() => startNewSectionAfter(key)}
        >
          {@render plusIcon()}
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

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
  oncontextmenu={() => {
    if (contextMenu) closeContextMenu()
  }}
  onkeydown={(event) => {
    handleSidebarKeydown(event)
    if (event.defaultPrevented) return
    handleTextSelectAll(event)
    if (event.defaultPrevented) return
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
      if (settingsOpen) {
        closeSettings()
        return
      }
      if (pageReorderMode) {
        pageReorderMode = false
        arrangeActiveSection = null
        endPageSectionDrag()
        return
      }
      devToolsOpen = false
      trashOpen = false
      contextMenu = null
    }
  }}
/>

{#snippet invitationRow(invitation: InvitationSummary, status: string)}
  <li class="invitation-row">
    <span class="invitation-icon" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1" />
        <path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1" />
      </svg>
    </span>
    <div class="invitation-info">
      <div class="invitation-title">
        <strong>{roleLabel(invitation.role)} invitation</strong>
        <span
          class="invitation-status"
          class:active={status === 'Active'}
          class:used={status === 'Used'}
          class:cancelled={status === 'Cancelled'}
          class:expired={status === 'Expired'}
        >
          {status}
        </span>
      </div>
      <div class="invitation-meta">
        {#if invitation.username}
          <span>
            {invitation.username_pinned
              ? 'Pinned username'
              : 'Suggested username'}:
            <strong>{invitation.username}</strong>
          </span>
          <span class="invitation-meta-dot">·</span>
        {/if}
        <span>Created {formatTime(invitation.created_at)}</span>
        {#if status === 'Active'}
          <span class="invitation-meta-dot">·</span>
          <span>Expires {formatTime(invitation.expires_at)}</span>
        {:else if invitation.used_at}
          <span class="invitation-meta-dot">·</span>
          <span>Used {formatTime(invitation.used_at)}</span>
        {/if}
      </div>
    </div>
    <div class="invitation-actions">
      {#if status === 'Active'}
        <button
          class="secondary small danger-text"
          onclick={() => cancelInvitation(invitation)}
        >
          Cancel
        </button>
      {:else}
        <button
          class="secondary small"
          onclick={() => archiveInvitation(invitation)}
          disabled={archivingInvitationId === invitation.id}
        >
          {archivingInvitationId === invitation.id ? 'Archiving…' : 'Archive'}
        </button>
      {/if}
    </div>
  </li>
{/snippet}

<div
  class="app-shell"
  class:auth-mode={authMode}
  class:sidebar-resizing={sidebarResizing}
  class:sidebar-open={mobileSidebarOpen}
  style={`--sidebar-width: ${sidebarWidth}px`}
>
  <aside
    id="primary-sidebar"
    class="sidebar"
    class:mobile-open={mobileSidebarOpen}
  >
    <button
      type="button"
      class="sidebar-mobile-close"
      aria-label="Close sidebar"
      onclick={() => (mobileSidebarOpen = false)}
    >
      {@render closeIcon()}
    </button>
    <div class="workspace-brand">
      <div class="workspace-mark">p</div>
      <div>
        <strong>{workspaceTitle}</strong>
        <span class="workspace-subtitle">Workspace</span>
      </div>
    </div>

    {#if session || publicMode}
      {#if session}
        <button
          class="new-page-button"
          onclick={() => void newPage()}
          disabled={creatingPage ||
            !selectedFolder ||
            !canCreateFolderKey(selectedFolder.filter.folder)}
        >
          <span class="plus">+</span>
          <span>{creatingPage ? 'Creating page…' : 'New page'}</span>
        </button>
        <div class="sidebar-search">
          <svg
            class="sidebar-search-icon"
            viewBox="0 0 24 24"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m16.5 16.5 4 4" />
          </svg>
          <input
            type="text"
            value={documentSearchQuery}
            oninput={(event) => (documentSearchQuery = event.currentTarget.value)}
            onkeydown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                clearDocumentSearch()
              }
            }}
            placeholder="Search pages and folders"
            aria-label="Search pages and folders"
            autocomplete="off"
          />
          {#if documentSearchQuery !== ''}
            <button
              type="button"
              class="sidebar-search-clear"
              aria-label="Clear search"
              onclick={clearDocumentSearch}
            >
              ×
            </button>
          {/if}
        </div>
      {/if}

      <div
        class="sidebar-section-header"
        class:drop-target-root={dropTargetId === 'root'}
        role="group"
        aria-label="Pages"
        title={dragging?.kind === 'folders'
          ? 'Drop here to move the folders to the top level'
          : undefined}
        ondragover={dragOverRoot}
        ondrop={dropOnRoot}
        oncontextmenu={(event) =>
          openContextMenu(event, { kind: 'root' })}
      >
        <span class="sidebar-section-label">
          {dragging?.kind === 'folders' ? 'Drop for top level' : 'Pages'}
        </span>
        {#if isAdmin}
          <button
            class="sidebar-icon-action"
            title="New folder"
            aria-label="New folder"
            onclick={() => startCreateFolder('root')}
            disabled={!indexReady}
          >
            +
          </button>
        {/if}
      </div>
      <nav
        class="page-list"
        aria-label="Pages"
        onscroll={closeContextMenu}
        oncontextmenu={(event) =>
          openContextMenu(event, { kind: 'root' })}
      >
        {#if indexError}
          <div class="sidebar-placeholder error-text">{indexError}</div>
        {:else if !indexReady}
          <div class="sidebar-placeholder">Connecting page index…</div>
        {:else if sidebarRows.length === 0}
          <div class="sidebar-placeholder">
            {searchActive
              ? 'No readable pages match.'
              : 'The page index has no folders.'}
          </div>
        {:else}
          {#each sidebarRows as row (row.id)}
            {#if row.kind === 'folder'}
              {#if renamingFolderId === row.folder.id}
                <InlineForm
                  initialValue={row.folder.name}
                  ariaLabel="Folder name"
                  icon={row.folder.icon}
                  confirmLabel="Save rename"
                  cancelLabel="Cancel rename"
                  style={`padding-left: ${8 + row.depth * 14}px`}
                  onsubmit={(name) => void saveFolderRename(name)}
                  oncancel={cancelFolderEdit}
                />
              {:else}
                <div
                  class="folder-row"
                  class:drop-target={dropTargetId === row.folder.id}
                  class:selected-folder={row.folder.id === selectedFolderId}
                  class:checked={selectedFolderIds.includes(row.folder.id)}
                  class:dragging={dragging?.kind === 'folders' &&
                    dragging.ids.includes(row.folder.id)}
                  role="group"
                  aria-label={`Folder ${row.folder.name}`}
                  ondragover={(event) =>
                    dragOverFolder(event, row.folder.id)}
                  ondrop={(event) => dropOnFolder(event, row.folder)}
                  oncontextmenu={(event) =>
                    openFolderContextMenu(event, row.folder.id)}
                >
                  <div
                    class="page-list-item folder-main"
                    style={`padding-left: ${8 + row.depth * 14}px`}
                    role="button"
                    tabindex="0"
                    aria-label={`Folder ${row.folder.name}`}
                    draggable={isAdmin}
                    ondragstart={(event) =>
                      beginFolderDrag(event, row.folder.id)}
                    onclick={(event) =>
                      handleFolderClick(event, row.folder)}
                    ondblclick={() => {
                      if (isAdmin) startFolderRename(row.folder)
                    }}
                    onkeydown={(event) => {
                      if (event.target !== event.currentTarget) return
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      handleFolderClick(event, row.folder)
                    }}
                  >
                    {#if isAdmin}
                      <button
                        type="button"
                        class="page-list-icon folder-icon"
                        title="Change folder icon"
                        aria-label={`Change icon for ${row.folder.name}`}
                        onclick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          openFolderIconPicker(event, row.folder.id)
                        }}
                      >
                        {row.folder.icon}
                      </button>
                    {:else}
                      <span
                        class="page-list-icon folder-icon static"
                        aria-hidden="true"
                      >
                        {row.folder.icon}
                      </span>
                    {/if}
                    <span class="page-list-title">{row.folder.name}</span>
                    {#if selectedFolderIds.includes(row.folder.id)}
                      <span class="selection-check" aria-hidden="true">✓</span>
                    {/if}
                  </div>
                  {#if folderMenuVisible(row.folder)}
                    <SidebarMenuButton
                      label={`Folder menu for ${row.folder.name}`}
                      title="Folder menu"
                      onopen={(event) =>
                        openFolderContextMenu(event, row.folder.id)}
                    />
                  {/if}
                </div>
              {/if}
            {:else if row.kind === 'new-folder'}
              <InlineForm
                initialValue=""
                ariaLabel="New folder name"
                placeholder="Folder name"
                icon="📁"
                confirmLabel="Create folder"
                cancelLabel="Cancel"
                style={`padding-left: ${8 + row.depth * 14}px`}
                onsubmit={(name) => void createFolder(row.parentId, name)}
                oncancel={cancelFolderEdit}
              />
            {:else}
              {#if renamingPageId === row.page.id}
                <InlineForm
                  initialValue={pageTitle(row.page.id)}
                  ariaLabel="Page title"
                  confirmLabel="Save title"
                  cancelLabel="Cancel rename"
                  style={`padding-left: ${8 + row.depth * 14}px`}
                  onsubmit={(title) => void savePageRename(title)}
                  oncancel={cancelPageRename}
                />
              {:else}
                <div
                  class="page-row"
                  class:selected={row.page.id === selectedId}
                  class:checked={selectedPageIds.includes(row.page.id)}
                  class:dragging={dragging?.kind === 'pages' &&
                    dragging.ids.includes(row.page.id)}
                >
                  <button
                    class="page-list-item"
                    style={`padding-left: ${8 + row.depth * 14}px`}
                    draggable={isAdmin ||
                      (!!session && canWriteReference(row.page.id))}
                    ondragstart={(event) =>
                      beginPageDrag(event, row.page.id)}
                    ondblclick={() => {
                      if (isAdmin || canWriteReference(row.page.id)) {
                        startPageRename(row.page.id)
                      }
                    }}
                    oncontextmenu={(event) =>
                      openPageContextMenu(event, row.page.id, row.folderId)}
                    onclick={(event) =>
                      handlePageClick(event, row.page.id, row.folderId)}
                  >
                    <span class="page-list-title">{pageTitle(row.page.id)}</span>
                    {#if selectedPageIds.includes(row.page.id)}
                      <span class="selection-check" aria-hidden="true">✓</span>
                    {/if}
                  </button>
                  {#if pageMenuVisible(row.page.id, row.folderId)}
                    <SidebarMenuButton
                      label={`Page menu for ${pageTitle(row.page.id)}`}
                      title="Page menu"
                      onopen={(event) =>
                        openPageContextMenu(event, row.page.id, row.folderId)}
                    />
                  {/if}
                </div>
              {/if}
            {/if}
          {/each}
          {#if treeResolving}
            <div class="sidebar-placeholder">Resolving folders…</div>
          {/if}
        {/if}
      </nav>

      <div class="sidebar-trash" class:expanded={trashOpen}>
        <button
          type="button"
          class="sidebar-section-header trash-toggle"
          aria-expanded={trashOpen}
          aria-controls="sidebar-trash-panel"
          onclick={() => void toggleTrash()}
        >
          <span class="trash-toggle-label">
            <svg
              viewBox="0 0 24 24"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M3 6h18" />
              <path d="M8 6V4h8v2" />
              <path d="M19 6l-1 14H6L5 6" />
              <path d="M10 11v5M14 11v5" />
            </svg>
            <span class="sidebar-section-label">Trash</span>
          </span>
          {#if trashLoading}
            <span class="trash-count">…</span>
          {:else if trashDocuments.length > 0}
            <span class="trash-count">{trashDocuments.length}</span>
          {/if}
          <span class="trash-chevron" aria-hidden="true">▸</span>
        </button>
        {#if trashOpen}
          <div class="sidebar-trash-panel" id="sidebar-trash-panel">
            {#if trashLoading && trashDocuments.length === 0}
              <p class="sidebar-placeholder">Loading trash…</p>
            {:else if trashError}
              <p class="sidebar-placeholder error-text">{trashError}</p>
            {:else if trashGroups.length === 0}
              <p class="sidebar-placeholder">The trash is empty.</p>
            {:else}
              {#each trashGroups as group (group.key)}
                <div class="trash-group">
                  <div class="trash-group-label">
                    <span>{group.label}</span>
                    <span>{group.items.length}</span>
                  </div>
                  {#each group.items as page (page.id)}
                    <div class="trash-row">
                      <button
                        type="button"
                        class="trash-row-open"
                        title="Open trashed page"
                        onclick={() => void openTrashedPage(page)}
                      >
                        <span class="trash-row-title">
                          {documentDisplayTitle(page)}
                        </span>
                        <span class="trash-row-meta">
                          {page.deleted_at
                            ? `Deleted ${formatTime(page.deleted_at)}`
                            : 'Deleted'}
                        </span>
                      </button>
                      <button
                        type="button"
                        class="tree-action trash-restore"
                        title="Restore page"
                        aria-label={`Restore ${documentDisplayTitle(page)}`}
                        onclick={() => void restoreTrashedPage(page.id)}
                      >
                        ↺
                      </button>
                    </div>
                  {/each}
                </div>
              {/each}
            {/if}
            <p class="sidebar-placeholder small">
              Pages are permanently removed after {TRASH_RETENTION_DAYS} days.
            </p>
          </div>
        {/if}
      </div>

      <div class="sidebar-footer">
        <div class="sidebar-user-row">
          <button
            type="button"
            class="sidebar-user"
            title={session ? `View ${displayUsername()}'s profile` : undefined}
            disabled={!session}
            onclick={() => openUserProfile(session?.user_id)}
          >
            <span class="avatar" aria-hidden="true">
              {displayUsername().slice(0, 1).toUpperCase()}
            </span>
            <span class="sidebar-user-name">
              {displayUsername()}
            </span>
          </button>
          <details
            class="connection-menu"
            open={connectionMenuOpen}
            ontoggle={handleConnectionToggle}
          >
            <summary
              class="connection-trigger"
              title={transportDetail || connectionDetail || connectionLabel}
              aria-label={`${connectionLabel}. ${pendingSyncLabel}`}
            >
              <span
                class="connection-dot"
                class:online={connectionOnline}
                aria-hidden="true"
              ></span>
            </summary>
            <div class="connection-popover" role="status" aria-live="polite">
              <strong>{connectionLabel}</strong>
              <p>{pendingSyncLabel}</p>
              {#if transportDetail || connectionDetail}
                <p class="muted small">{transportDetail || connectionDetail}</p>
              {/if}
            </div>
          </details>
        </div>
        {#if session}
        <button
          class="sidebar-action with-icon"
          onclick={() => openSettings('user')}
        >
          <svg
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path
              d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
            />
          </svg>
          <span>Settings</span>
        </button>
        {:else}
        <button class="sidebar-action with-icon" onclick={leavePublicMode}>
          <span>Sign in</span>
        </button>
        {/if}
      </div>
    {:else}
      <div class="sidebar-placeholder">Sign in to see pages.</div>
    {/if}
    <button
      type="button"
      class="sidebar-resizer"
      aria-label={`Resize sidebar (${sidebarWidth}px)`}
      title="Drag to resize sidebar; double-click to reset"
      onpointerdown={beginSidebarResize}
      onpointermove={moveSidebarResize}
      onpointerup={endSidebarResize}
      onpointercancel={endSidebarResize}
      onlostpointercapture={endSidebarResize}
      ondblclick={resetSidebarWidth}
      onkeydown={handleSidebarResizeKeydown}
    ></button>
  </aside>

  {#if mobileSidebarOpen}
    <button
      type="button"
      class="sidebar-backdrop"
      aria-label="Close sidebar"
      onclick={() => (mobileSidebarOpen = false)}
    ></button>
  {/if}

  <main class="main">
    <header class="topbar">
      <div class="topbar-left">
        <button
          type="button"
          class="icon-button mobile-sidebar-toggle"
          aria-label={mobileSidebarOpen ? 'Close sidebar' : 'Open sidebar'}
          aria-expanded={mobileSidebarOpen}
          aria-controls="primary-sidebar"
          onclick={() => (mobileSidebarOpen = !mobileSidebarOpen)}
        >
          <svg
            viewBox="0 0 24 24"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>
        <Breadcrumb
          items={breadcrumbItems}
          onselect={navigateBreadcrumb}
          onopenpage={openBreadcrumbPage}
        />
        {#if awarenessUsers.length > 0}
          <PresenceAvatars users={awarenessUsers} onopenuser={openUserProfile} />
        {/if}
      </div>
      <div class="topbar-actions">
        {#if selectedId && !profileUserId && !settingsOpen}
          {#if selectedId && canSharePage(selectedId)}
            <button
              class="icon-button borderless"
              title="Share page"
              aria-label="Share page"
              onclick={shareCurrentPage}
            >
              {@render shareIcon()}
            </button>
          {/if}
          <button
            class="icon-button borderless"
            title="Copy link to page"
            aria-label="Copy link to page"
            onmousedown={(event) => event.preventDefault()}
            onclick={copyPageLink}
          >
            {@render copyIcon()}
          </button>
          {#if !selectedDeletedAt}
            <button
              class="icon-button borderless offline-toggle"
              class:active={selectedOffline}
              class:error={selectedOffline && selectedOfflineStatus === 'error'}
              class:caching={selectedOfflineStatus === 'caching'}
              title={selectedOfflineLabel}
              aria-label={selectedOfflineLabel}
              aria-haspopup="menu"
              aria-expanded={contextMenu?.target.kind === 'offline-page'}
              disabled={!session}
              onclick={(event) => {
                if (!selectedId) return
                openContextMenu(event, {
                  kind: 'offline-page',
                  pageId: selectedId,
                })
              }}
            >
              {@render offlineIcon(selectedOffline)}
            </button>
          {/if}
          {#if session && pageCanWrite}
          <button
            class="icon-button danger"
            title="Move to trash"
            aria-label="Move to trash"
            disabled={bulkBusy}
            onclick={() => void trashCurrentPage()}
          >
            {@render trashIcon()}
          </button>
          {/if}
        {:else if selectedFolder && !profileUserId && !settingsOpen}
          {#if isAdmin}
            <button
              class="icon-button borderless"
              title="Share folder"
              aria-label="Share folder"
              onclick={() => shareFolder(selectedFolder)}
            >
              {@render shareIcon()}
            </button>
          {/if}
          <button
            class="icon-button borderless"
            title="Copy link to folder"
            aria-label="Copy link to folder"
            onmousedown={(event) => event.preventDefault()}
            onclick={() => copyFolderLink(selectedFolder)}
          >
            {@render copyIcon()}
          </button>
          {#if isAdmin}
            <button
              class="icon-button danger"
              title="Delete folder"
              aria-label="Delete folder"
              onclick={() => confirmDeleteFolder(selectedFolder)}
            >
              {@render trashIcon()}
            </button>
          {/if}
        {/if}
        {#if DEV_TOOLS_ENABLED}
          <button class="topbar-button" onclick={openDevTools}>
            Dev tools
          </button>
        {/if}
      </div>
    </header>

    <div class="banner-stack" aria-live="polite">
      {#if bootError}
        <div class="banner error-banner">
          {bootError}
          <button class="banner-close" onclick={() => (bootError = '')}>
            ×
          </button>
        </div>
      {/if}
      {#if editorError}
        <div class="banner error-banner">
          {editorError}
          <button class="banner-close" onclick={() => (editorError = '')}>
            ×
          </button>
        </div>
      {/if}
      {#if editorNotice}
        <div
          class="banner notice-banner"
          class:warning={noticeTone === 'warning'}
          class:error={noticeTone === 'error'}
        >
          {editorNotice}
        </div>
      {/if}
    </div>

    {#if booting}
      <div class="splash">
        <div class="splash-mark">p</div>
        <p>Loading your workspace…</p>
      </div>
    {:else if setupRequired}
      <section class="login-card">
        <div class="splash-mark">p</div>
        <h1>Create your admin account</h1>
        <p class="muted">
          This workspace is brand new. The first account becomes its
          administrator and can invite everyone else.
        </p>
        <form
          novalidate
          onsubmit={(event) => {
            event.preventDefault()
            void submitSetup()
          }}
        >
          <label>
            Username
            <input
              bind:value={setupUsername}
              autocomplete="username"
              placeholder="admin"
              class:invalid={setupUsernameError !== ''}
              aria-invalid={setupUsernameError !== ''}
              aria-describedby={setupUsernameError
                ? 'setup-username-error'
                : undefined}
              oninput={() => (setupUsernameError = '')}
            />
            <span class="field-error" id="setup-username-error">
              {setupUsernameError}
            </span>
          </label>
          <label>
            Password
            <input
              bind:value={setupPassword}
              type="password"
              autocomplete="new-password"
              class:invalid={setupPasswordError !== ''}
              aria-invalid={setupPasswordError !== ''}
              aria-describedby={setupPasswordError
                ? 'setup-password-error'
                : undefined}
              oninput={(event) => {
                const value = event.currentTarget.value
                setupPasswordError = ''
                if (setupPasswordConfirm !== '') {
                  setupPasswordConfirmError =
                    value !== setupPasswordConfirm
                      ? 'Passwords do not match.'
                      : ''
                }
              }}
            />
            <div
              class="password-progress"
              role="progressbar"
              aria-label="Password length"
              aria-valuemin={0}
              aria-valuemax={8}
              aria-valuenow={Math.min(setupPassword.length, 8)}
            >
              <span
                class:ready={setupPassword.length >= 8}
                style={`width: ${Math.min(100, (setupPassword.length / 8) * 100)}%`}
              ></span>
            </div>
            <span class="field-error" id="setup-password-error">
              {setupPasswordError}
            </span>
          </label>
          <label>
            Confirm password
            <input
              bind:value={setupPasswordConfirm}
              type="password"
              autocomplete="new-password"
              class:invalid={setupPasswordConfirmError !== ''}
              aria-invalid={setupPasswordConfirmError !== ''}
              aria-describedby={setupPasswordConfirmError
                ? 'setup-password-confirm-error'
                : undefined}
              oninput={(event) => {
                const value = event.currentTarget.value
                setupPasswordConfirmError =
                  value !== '' && value !== setupPassword
                    ? 'Passwords do not match.'
                    : ''
              }}
            />
            <span class="field-error" id="setup-password-confirm-error">
              {setupPasswordConfirmError}
            </span>
          </label>
          <button type="submit" class="button-spinner" disabled={setupBusy}>
            {#if setupBusy}<span class="spinner" aria-hidden="true"></span>{/if}
            {setupBusy ? 'Creating account…' : 'Create admin account'}
          </button>
        </form>
      </section>
    {:else if invitationCode}
      <section class="login-card">
        <div class="splash-mark">p</div>
        <h1>Join planrs</h1>
        {#if invitationLoading}
          <p class="muted">Checking your invitation…</p>
        {:else if invitationError}
          <p class="error">{invitationError}</p>
          <button class="secondary" onclick={leaveInvitation}>
            Back to sign in
          </button>
        {:else}
          <p class="muted">Create your account to accept the invitation.</p>
          <form
            novalidate
            onsubmit={(event) => {
              event.preventDefault()
              void joinWithInvitation()
            }}
          >
            <label>
              Username
              <input
                bind:value={invitationUsername}
                autocomplete="username"
                placeholder="your-name"
                disabled={invitationUsernamePinned}
                title={invitationUsernamePinned
                  ? 'Username is fixed by this invitation'
                  : undefined}
                class:invalid={invitationUsernameError !== ''}
                aria-invalid={invitationUsernameError !== ''}
                aria-describedby={invitationUsernameError
                  ? 'invitation-username-error'
                  : undefined}
                oninput={() => (invitationUsernameError = '')}
              />
              <span class="field-error" id="invitation-username-error">
                {invitationUsernameError}
              </span>
            </label>
            <label>
              Password
              <input
                bind:value={invitationPassword}
                type="password"
                autocomplete="new-password"
                class:invalid={invitationPasswordError !== ''}
                aria-invalid={invitationPasswordError !== ''}
                aria-describedby={invitationPasswordError
                  ? 'invitation-password-error'
                  : undefined}
                oninput={(event) => {
                  const value = event.currentTarget.value
                  invitationPasswordError = ''
                  if (invitationPasswordConfirm !== '') {
                    invitationPasswordConfirmError =
                      value !== invitationPasswordConfirm
                        ? 'Passwords do not match.'
                        : ''
                  }
                }}
              />
              <div
                class="password-progress"
                role="progressbar"
                aria-label="Password length"
                aria-valuemin={0}
                aria-valuemax={8}
                aria-valuenow={Math.min(invitationPassword.length, 8)}
              >
                <span
                  class:ready={invitationPassword.length >= 8}
                  style={`width: ${Math.min(100, (invitationPassword.length / 8) * 100)}%`}
                ></span>
              </div>
              <span class="field-error" id="invitation-password-error">
                {invitationPasswordError}
              </span>
            </label>
            <label>
              Confirm password
              <input
                bind:value={invitationPasswordConfirm}
                type="password"
                autocomplete="new-password"
                class:invalid={invitationPasswordConfirmError !== ''}
                aria-invalid={invitationPasswordConfirmError !== ''}
                aria-describedby={invitationPasswordConfirmError
                  ? 'invitation-password-confirm-error'
                  : undefined}
                oninput={(event) => {
                  const value = event.currentTarget.value
                  invitationPasswordConfirmError =
                    value !== '' && value !== invitationPassword
                      ? 'Passwords do not match.'
                      : ''
                }}
              />
              <span class="field-error" id="invitation-password-confirm-error">
                {invitationPasswordConfirmError}
              </span>
            </label>
            <button
              type="submit"
              class="button-spinner"
              disabled={invitationBusy}
            >
              {#if invitationBusy}
                <span class="spinner" aria-hidden="true"></span>
              {/if}
              {invitationBusy ? 'Registering…' : 'Register'}
            </button>
          </form>
        {/if}
      </section>
    {:else if !session && !publicMode}
      <section class="login-card">
        <div class="splash-mark">p</div>
        <h1>Sign in to planrs</h1>
        <p class="muted">
          Use your account, or ask an administrator for an invitation link.
        </p>
        {#if offlineLoginAvailable && localAuth}
          <p class="offline-login-note">
            Offline sign-in for <strong>{localAuth.username}</strong> uses the
            password last verified on this device. The API revalidates the
            session when the connection returns.
          </p>
        {/if}
        <form onsubmit={(event) => { event.preventDefault(); void login() }}>
          <label>
            Username
            <input bind:value={loginUsername} autocomplete="username" required />
          </label>
          <label>
            Password
            <input
              bind:value={loginPassword}
              type="password"
              autocomplete="current-password"
              required
            />
          </label>
          <button type="submit" disabled={loggingIn}>
            {loggingIn ? 'Signing in…' : 'Continue'}
          </button>
        </form>
        {#if loginError}
          <p class="error">{loginError}</p>
        {/if}
      </section>
    {:else if settingsOpen}
      {@render settingsPage()}
    {:else if profileUserId}
      {#key profileUserId}
        <UserProfile
          userId={profileUserId}
          username={userLabel(profileUserId)}
          color={avatarColor(profileUserId)}
          workspace={workspace}
          onOpenDocument={(id) => void openDocumentReference(id)}
        />
      {/key}
    {:else if !selectedId}
      {#if selectedFolder}
        <section class="folder-view">
          <header class="folder-view-header">
            <span class="folder-view-icon" aria-hidden="true"
              >{selectedFolder.icon}</span
            >
            <div class="folder-view-heading">
              <h2>{selectedFolder.name}</h2>
              <p class="muted">
                {selectedFolder.pages.length}
                {selectedFolder.pages.length === 1 ? 'document' : 'documents'}
              </p>
            </div>
            <div class="folder-view-toolbar">
              {#if session}
                <button
                  class="folder-view-new"
                  onclick={() => void newPage()}
                  disabled={creatingPage ||
                    !canCreateFolderKey(selectedFolder.filter.folder)}
                >
                  + New page
                </button>
              {/if}
            </div>
          </header>
          {#if selectedFolder.children.length > 0}
            <section class="folder-section">
              <h3 class="folder-section-title">Subfolders</h3>
              <div class="folder-card-grid">
                {#each selectedFolder.children as child (child.id)}
                  <button
                    type="button"
                    class="folder-card"
                    onclick={() => openFolder(child)}
                  >
                    <span class="folder-card-icon" aria-hidden="true"
                      >{child.icon}</span
                    >
                    <span class="folder-card-body">
                      <span class="folder-card-name">{child.name}</span>
                      <span class="folder-card-count">
                        {child.pages.length}
                        {child.pages.length === 1
                          ? 'document'
                          : 'documents'}
                      </span>
                    </span>
                  </button>
                {/each}
              </div>
            </section>
          {/if}
          <section class="folder-section">
            <h3 class="folder-section-title">Documents</h3>
            {#if selectedFolder.pages.length === 0}
              <p class="folder-view-empty muted">
                No documents in this folder yet.
              </p>
            {:else}
              <ul class="folder-document-list">
                {#each selectedFolder.pages as page, index (page.id)}
                  <li>
                    <button
                      type="button"
                      class="folder-document"
                      data-page-id={page.id}
                      onclick={() => void openDocumentReference(page.id)}
                      onkeydown={(event) =>
                        handleFolderDocumentKeydown(event, index)}
                    >
                      <span class="folder-document-title"
                        >{pageTitle(page.id)}</span
                      >
                      <span class="folder-document-meta"
                        >{formatTime(page.updated_at)}</span
                      >
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          </section>
          {#if indexError}
            <p class="error">{indexError}</p>
          {/if}
          {#if treeError}
            <p class="error">{treeError}</p>
          {/if}
          {#if DEV_TOOLS_ENABLED}
            <div class="folder-view-actions">
              <button
                class="secondary button-with-icon"
                onclick={openDevTools}
              >
                {@render pencilIcon()}
                Edit page index
              </button>
            </div>
          {/if}
        </section>
      {:else}
        <div class="empty-workspace">
          <div class="empty-icon">📁</div>
          <h2>No folders yet</h2>
          <p class="muted">
            The page index has no folders yet. Create a folder from the sidebar
            to get started.
          </p>
          {#if indexError}
            <p class="error">{indexError}</p>
          {/if}
          {#if treeError}
            <p class="error">{treeError}</p>
          {/if}
          {#if DEV_TOOLS_ENABLED}
            <div class="row">
              <button
                class="secondary button-with-icon"
                onclick={openDevTools}
              >
                {@render pencilIcon()}
                Edit page index
              </button>
            </div>
          {/if}
        </div>
      {/if}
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
        onpointerdown={(event) => noteArrangeTarget(event.target)}
        onfocusin={(event) => noteArrangeTarget(event.target)}
      >
        {#if initialLoaded}
          <PageTitle
            value={titleDraft.value}
            editable={pageCanWrite}
            onchange={handleTitleValue}
            oncommit={saveTitle}
            onfocus={() => (titleEditing = true)}
            oniconclick={openPageIconPicker}
          />
        {/if}

        {#if !initialLoaded}
          <div class="page-loading">Loading page…</div>
        {:else}
          <div class="page-meta">
            {#if pageActivity?.author}
              <span>
                Created by {@render personLink(pageActivity.author)}
                {#if pageActivity.author_at}
                  at {formatTime(pageActivity.author_at)}
                {/if}
              </span>
            {/if}
            {#if pageActivity?.last_editor}
              <span>
                Updated by {@render personLink(pageActivity.last_editor)}
                {#if pageActivity.last_editor_at}
                  at {formatTime(pageActivity.last_editor_at)}
                {/if}
              </span>
            {:else if pageEditedLabel && !selectedDeletedAt}
              <span>Updated {pageEditedLabel}</span>
            {/if}
            {#if selectedDeletedAt}
              <span>
                <strong class="trash-meta-label">In Trash</strong>
                ·
                {#if pageActivity?.deleted_by}
                  Deleted by {@render personLink(pageActivity.deleted_by)}
                {:else}
                  Deleted
                {/if}
                at {formatTime(selectedDeletedAt)}
              </span>
              <span>
                This page is read-only.
                {#if session && (isAdmin || canWriteReference(selectedId))}
                  <button
                    class="meta-action"
                    disabled={!networkOnline}
                    onclick={() => {
                      if (selectedId) void restoreTrashedPage(selectedId)
                    }}
                  >
                    Restore
                  </button>
                {/if}
              </span>
            {:else if !pageCanWrite}
              <span class="muted">Read-only</span>
            {/if}
          </div>

          {#if userPageProperties.length > 0 || pageCanWrite}
            <section
              class="page-properties"
              class:collapsed={!propertiesOpen}
              aria-label="Page properties"
            >
              <h2>
                <button
                  type="button"
                  class="page-properties-toggle"
                  aria-expanded={propertiesOpen}
                  aria-controls="page-properties-table"
                  onclick={() => toggleProperties()}
                >
                  <svg
                    class="properties-chevron"
                    viewBox="0 0 16 16"
                    width="12"
                    height="12"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.7"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M6 4l4 4-4 4" />
                  </svg>
                  <span>Properties</span>
                </button>
              </h2>
              {#if propertiesOpen}
                <table id="page-properties-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Type</th>
                      <th>Value</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each userPageProperties as [name, value] (name)}
                      {@const entry = propertyEntry(value)}
                      <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
                      <tr
                        data-property-row={name}
                        class:property-editing={editingProperty === name}
                        class:property-row-editable={pageCanWrite &&
                          editingProperty !== name}
                        onclick={(event) => beginPropertyRowEdit(event, name)}
                        onfocusout={(event) =>
                          handlePropertyRowFocusOut(event, name)}
                        onkeydown={(event) => {
                          if (
                            editingProperty === name &&
                            event.key === 'Escape'
                          ) {
                            event.preventDefault()
                            finishPropertyEdit()
                          }
                        }}
                      >
                        <td data-property-name-cell>
                          {#if editingProperty === name && pageCanWrite}
                            <input
                              class="property-name-input"
                              data-property-name-input={name}
                              bind:value={propertyNameDraft}
                              size={Math.max(1, name.length)}
                              aria-label={`Property name ${name}`}
                              onfocusout={(event) => {
                                const related = event.relatedTarget as
                                  | HTMLElement
                                  | null
                                const keepEditing =
                                  related !== null &&
                                  event.currentTarget
                                    .closest('tr')
                                    ?.contains(related) === true
                                void renamePageProperty(
                                  name,
                                  event.currentTarget.value,
                                  keepEditing,
                                )
                              }}
                              onkeydown={(event) => {
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  void renamePageProperty(
                                    name,
                                    event.currentTarget.value,
                                    true,
                                  )
                                } else if (event.key === 'Escape') {
                                  event.preventDefault()
                                  propertyNameDraft = name
                                  finishPropertyEdit()
                                }
                              }}
                            />
                          {:else}
                            <code>{name}</code>
                          {/if}
                        </td>
                        <td>
                          <span class="property-type-cell">
                            <span
                              class="property-type-reserve"
                              aria-hidden="true"
                            >
                              {PROPERTY_TYPE_RESERVE}
                            </span>
                            {#if editingProperty === name && pageCanWrite}
                              <Select
                                ariaLabel={`Type of ${name}`}
                                value={entry.type}
                                options={PROPERTY_TYPE_OPTIONS}
                                onchange={(value) =>
                                  void changePropertyType(
                                    name,
                                    value as PropertyType,
                                  )}
                              />
                            {:else}
                              <span
                                class="property-type-label"
                                title={entry.type}
                              >
                                {entry.type}
                              </span>
                            {/if}
                          </span>
                        </td>
                        <td class="property-value-cell">
                          {#if editingProperty === name && pageCanWrite}
                            <div
                              class="property-editor-shell"
                              data-property-editor={name}
                            >
                              <PropertyValueEditor
                                value={value}
                                documents={linkOptions}
                                users={propertyUserOptions}
                                readOnly={!pageCanWrite}
                                showType={false}
                                loadReferenceTarget={(id) =>
                                  loadReferenceTarget(id as DocumentId)}
                                onchange={(next) =>
                                  void savePageProperties({ [name]: next })}
                              />
                            </div>
                          {:else}
                            <PropertyValueDisplay
                              {value}
                              documents={propertyDocumentOptions}
                              users={propertyUserOptions}
                              referenceValues={referenceValues}
                              onOpenDocument={(id, section, property) =>
                                void openDocumentReference(id, section, property)}
                              onOpenUser={openUserProfile}
                            />
                          {/if}
                        </td>
                        <td>
                          {#if editingProperty === name && pageCanWrite}
                            <button
                              class="row-action property-row-delete"
                              title={`Delete property ${name}`}
                              aria-label={`Delete property ${name}`}
                              onclick={() => confirmRemovePageProperty(name)}
                            >
                              {@render trashIcon()}
                            </button>
                          {:else if pageCanWrite}
                            <button
                              class="row-action property-row-edit"
                              title={`Edit ${name}`}
                              aria-label={`Edit ${name}`}
                              onclick={(event) => {
                                event.stopPropagation()
                                void startPropertyEdit(name)
                              }}
                            >
                              {@render pencilIcon()}
                            </button>
                          {/if}
                        </td>
                      </tr>
                    {/each}
                    {#if pageCanWrite}
                      <tr class="new-property-row">
                        <td>
                          <input
                            bind:value={newPropertyName}
                            size="1"
                            placeholder="Name"
                            aria-label="New property name"
                            onkeydown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault()
                                void addPageProperty()
                              }
                            }}
                          />
                        </td>
                        <td>
                          <span class="property-type-cell">
                            <span
                              class="property-type-reserve"
                              aria-hidden="true"
                            >
                              {PROPERTY_TYPE_RESERVE}
                            </span>
                            <Select
                              ariaLabel="New property type"
                              variant="inline"
                              value={newPropertyType}
                              options={PROPERTY_TYPE_OPTIONS}
                              onchange={(value) =>
                                (newPropertyType = value as PropertyType)}
                            />
                          </span>
                        </td>
                        <td class="property-value-cell">
                          {#if newPropertyType === 'reference'}
                            <PropertyValueEditor
                              value={{
                                type: 'reference',
                                value: newPropertyReference,
                              }}
                              documents={linkOptions}
                              users={propertyUserOptions}
                              showType={false}
                              loadReferenceTarget={(id) =>
                                loadReferenceTarget(id as DocumentId)}
                              onchange={(next) => {
                                const entry = propertyEntry(next)
                                newPropertyReference = entry.value
                                const reference = entry.value as {
                                  $ref?: unknown
                                } | null
                                newPropertyValue =
                                  typeof reference?.$ref === 'string'
                                    ? reference.$ref
                                    : ''
                              }}
                            />
                          {:else if newPropertyType === 'user'}
                            <Select
                              ariaLabel="New property value"
                              value={newPropertyValue}
                              options={[
                                { value: '', label: 'Choose a user…' },
                                ...propertyUserOptions.map((option) => ({
                                  value: option.id,
                                  label: `@${option.username}`,
                                })),
                              ]}
                              onchange={(value) => (newPropertyValue = value)}
                            />
                          {:else if newPropertyType === 'list' || newPropertyType === 'dict'}
                            <span class="muted small">
                              Add, then fill the children below.
                            </span>
                          {:else}
                            <input
                              type={newPropertyType === 'date'
                                ? 'date'
                                : 'text'}
                              bind:value={newPropertyValue}
                              placeholder="value"
                              aria-label="New property value"
                              onkeydown={(event) => {
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  void addPageProperty()
                                }
                              }}
                            />
                          {/if}
                        </td>
                        <td>
                          <button
                            class="secondary small"
                            onclick={() => void addPageProperty()}
                            disabled={newPropertyName.trim() === ''}
                          >
                            Add
                          </button>
                        </td>
                      </tr>
                    {/if}
                  </tbody>
                </table>
              {/if}
            </section>
          {/if}

          {#if isTemplatePage}
            {#if pageCanWrite && pageSections.length > 0}
              {#if pageReorderMode}
                <div
                  class="page-reorder-bar"
                  role="region"
                  aria-label="Section arrangement"
                >
                  <span class="page-reorder-hint">
                    <span class="page-reorder-mark">
                      {@render gripIcon()}
                    </span>
                    <span>Drag a grip to reorder.</span>
                    <span class="muted page-reorder-keys">
                      Alt+↑/↓ moves the active section.
                    </span>
                  </span>
                  <span
                    class="page-reorder-target"
                    title={arrangeActiveEntry
                      ? pageSectionLabel(arrangeActiveEntry)
                      : ''}
                  >
                    {arrangeActiveEntry
                      ? pageSectionLabel(arrangeActiveEntry)
                      : 'Choose a section'}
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
                      class="page-reorder-action page-reorder-delete"
                      title="Delete section"
                      aria-label="Delete section"
                      disabled={!arrangeActiveSection}
                      onclick={() => {
                        if (arrangeActiveSection) {
                          confirmRemoveSection(arrangeActiveSection)
                        }
                      }}
                    >
                      <Icon name="trash" />
                    </button>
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
                    {@render gripIcon()}
                    <span>Arrange sections</span>
                  </button>
                </div>
              {/if}
            {/if}
            {#each pageSections as section, index (section.id)}
              {@render pageSectionDropzone(index)}
              {#if section.type === 'checklist' ||
                (section.type === 'view' && !viewTableSourceId)}
                <section
                  class="block checklist-block page-block"
                  class:view-block={section.type === 'view'}
                  class:dragging={pageSectionDrag === section.id}
                  class:arrange-active={pageReorderMode &&
                    arrangeActiveSection === section.id}
                  data-page-section={section.id}
                  role="group"
                  aria-label={pageSectionLabel(section)}
                  ondragover={(event) => {
                    if (pageSectionDrag) event.preventDefault()
                  }}
                  ondrop={(event) => {
                    if (!pageSectionDrag) return
                    event.preventDefault()
                    endPageSectionDrag()
                  }}
                >
                  {@render pageSectionRail(section.id)}
                  <div
                    class="page-block-content"
                    data-focus-key={section.id}
                    inert={pageReorderMode}
                  >
                    <ChecklistBlock
                      items={checklistItems}
                      draft={checklistDraft}
                      supported={checklistSupported}
                      labelName={checklistLabelName}
                      editor={checklistEntryEditor}
                      dragKey={checklistDragKey}
                      drop={checklistDrop}
                      dropActive={checklistDragSection === section.id}
                      canWriteSource={() =>
                        pageCanWrite && checklistSourceCanWrite()}
                      itemCanWrite={checklistItemCanWrite}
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
                      onEnterItem={(item) => addChecklistItemAfter(item)}
                      onDraftEnter={(html) =>
                        handleChecklistDraftEnter(section.id, html)}
                      onDraftLabel={(html) => {
                        if (checklistDraft) checklistDraft.label = html
                      }}
                      onDraftBlur={(html) => void commitChecklistDraft(html)}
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
                </section>
              {:else if section.type === 'view'}
                <section
                  class="block table-block page-block view-block"
                  class:dragging={pageSectionDrag === section.id}
                  class:arrange-active={pageReorderMode &&
                    arrangeActiveSection === section.id}
                  data-page-section={section.id}
                  role="group"
                  aria-label={pageSectionLabel(section)}
                  ondragover={(event) => {
                    if (pageSectionDrag) event.preventDefault()
                  }}
                  ondrop={(event) => {
                    if (!pageSectionDrag) return
                    event.preventDefault()
                    endPageSectionDrag()
                  }}
                >
                  {@render pageSectionRail(section.id)}
                  <div
                    class="page-block-content"
                    data-focus-key={section.id}
                    inert={pageReorderMode}
                  >
                    <ViewTableBlock
                      table={viewDataTable}
                      config={viewTableConfig}
                      status={viewTableStatus}
                      error={viewTableError}
                    />
                  </div>
                </section>
              {:else if section.type === 'table'}
                <section
                  class="block table-block page-block"
                  class:dragging={pageSectionDrag === section.id}
                  class:arrange-active={pageReorderMode &&
                    arrangeActiveSection === section.id}
                  data-page-section={section.id}
                  role="group"
                  aria-label={pageSectionLabel(section)}
                  ondragover={(event) => {
                    if (pageSectionDrag) event.preventDefault()
                  }}
                  ondrop={(event) => {
                    if (!pageSectionDrag) return
                    event.preventDefault()
                    endPageSectionDrag()
                  }}
                >
                  {@render pageSectionRail(section.id)}
                  <div
                    class="page-block-content"
                    data-focus-key={section.id}
                    inert={pageReorderMode}
                  >
                    <TableBlock
                      table={dataTable}
                      pageCanWrite={pageCanWrite}
                      dragEnabled={pageCanWrite && tableCellEdit === null}
                      columnDrag={tableColumnDrag}
                      columnDrop={tableColumnDrop}
                      rowDrag={tableRowDrag}
                      rowDrop={tableRowDrop}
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
                    />
                  </div>
                  {@render tableColumnEditorPanel()}
                  {@render tableCellSetupPanel()}
                </section>
              {:else if section.type === 'heading'}
                {@const headingLevel = section.level ?? 2}
                {@const headingValue =
                  headingDrafts.value[section.id] ?? section.value ?? ''}
                {@const headingSelections = remoteSelections[section.id] ?? []}
                <section
                  class="block heading-block page-block"
                  class:dragging={pageSectionDrag === section.id}
                  class:arrange-active={pageReorderMode &&
                    arrangeActiveSection === section.id}
                  data-page-section={section.id}
                  role="group"
                  aria-label={pageSectionLabel(section)}
                  ondragover={(event) => {
                    if (pageSectionDrag) event.preventDefault()
                  }}
                  ondrop={(event) => {
                    if (!pageSectionDrag) return
                    event.preventDefault()
                    endPageSectionDrag()
                  }}
                >
                  {@render pageSectionRail(section.id)}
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
                </section>
              {:else}
                <section
                  class="block text-block page-block"
                  class:dragging={pageSectionDrag === section.id}
                  class:arrange-active={pageReorderMode &&
                    arrangeActiveSection === section.id}
                  data-page-section={section.id}
                  role="group"
                  aria-label={pageSectionLabel(section)}
                  ondragover={(event) => {
                    if (pageSectionDrag) event.preventDefault()
                  }}
                  ondrop={(event) => {
                    if (!pageSectionDrag) return
                    event.preventDefault()
                    endPageSectionDrag()
                  }}
                >
                  {@render pageSectionRail(section.id)}
                  <div class="page-block-content" inert={pageReorderMode}>
                  <div
                    class="section-editor"
                    data-focus-key={section.id}
                    data-page-section={section.id}
                  >
                    {#await import('./lib/RichTextEditor.svelte')}
                      <div class="rich-text-loading" aria-hidden="true"></div>
                    {:then { default: RichTextEditor }}
                      <RichTextEditor
                        value={sectionDrafts.value[section.id] ?? section.value ?? ''}
                        collaboration={collaborationFor(section.id)}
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
                        onreferenceschange={(ids) =>
                          updateRichTextReferences(section.id, ids)}
                        onEnterAtEnd={() => void addSectionAfter(section.id)}
                        sectionCommands={editorSectionCommands}
                        onSectionCommand={(commandId, html) =>
                          applyTextSectionCommand(section.id, commandId, html)}
                        onNavigateSection={(direction) => {
                          focusAdjacentPageSection(
                            section.id,
                            direction === 'previous' ? -1 : 1,
                          )
                        }}
                        onchange={(html) => {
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
                        onblur={(html) => saveSection(section.id, html)}
                      />
                    {/await}
                  </div>
                  </div>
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
            {/each}
            {@render viewSourceEditorPanel()}
            {@render pageSectionDropzone(pageSections.length)}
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
  <div class="selection-toolbar" role="toolbar" aria-label="Selected items">
    <span class="selection-count">{selectionCountLabel()}</span>
    <button
      class="danger"
      onclick={confirmDeleteSelection}
      disabled={bulkBusy}
    >
      {bulkBusy
        ? 'Working…'
        : selectedFolderIds.length > 0
          ? 'Delete'
          : 'Move to trash'}
    </button>
    <button
      onclick={() => void duplicateSelection()}
      disabled={bulkBusy || !canDuplicateSelection()}
    >
      Duplicate
    </button>
    <button class="secondary" onclick={clearSelection} disabled={bulkBusy}>
      Clear
    </button>
  </div>
{/if}

{#if contextMenu}
  {@const menu = contextMenu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    title={contextMenuTitle(menu.target)}
    onclose={closeContextMenu}
  >
    {#if menu.target.kind === 'page'}
      {@const target = menu.target}
      {@const pageFolder = findFolderById(pageTree, target.folderId)}
      {@const pageWritable =
        isAdmin || canWriteReference(target.pageId)}
      {@const canRenamePage =
        pageWritable && renamingPageId !== target.pageId}
      {@const canCreatePageHere =
        !!pageFolder &&
        canCreateFolderKey(pageFolder.filter.folder) &&
        !creatingPage}
      {#if canRenamePage}
        <button
          role="menuitem"
          onclick={() => {
            const pageId = target.pageId
            closeContextMenu()
            startPageRename(pageId)
          }}
        >
          <Icon name="pencil" />
          Rename page
        </button>
      {/if}
      {#if pageWritable}
        <button
          role="menuitem"
          onclick={() => {
            const pageId = target.pageId
            const x = menu.x
            const y = menu.y
            closeContextMenu()
            emojiDrawer.openAt(x, y, { kind: 'page', pageId })
          }}
        >
          <Icon name="palette" />
          Change icon
        </button>
      {/if}
      {#if canCreatePageHere}
        <button
          role="menuitem"
          onclick={() => {
            const folderId = target.folderId
            closeContextMenu()
            newPageInFolder(folderId)
          }}
        >
          <Icon name="page" />
          New page
        </button>
      {/if}
      <hr />
      <div class="context-menu-title">Offline cache</div>
      {@render offlinePolicyItems(target.pageId)}
      {#if pageWritable || canSharePage(target.pageId)}
        <hr />
      {/if}
      {#if canSharePage(target.pageId)}
        <button
          role="menuitem"
          onclick={() => {
            const pageId = target.pageId
            sharePageById(pageId)
            setTimeout(closeContextMenu, 0)
          }}
        >
          <Icon name="share" />
          Share page
        </button>
      {/if}
      {#if pageWritable}
        <button
          role="menuitem"
          class="danger"
          onclick={() => {
            const pageId = target.pageId
            closeContextMenu()
            confirmTrashPage(pageId)
          }}
        >
          <Icon name="trash" />
          Move to trash
        </button>
      {/if}
    {:else if menu.target.kind === 'offline-page'}
      {@const target = menu.target}
      {@render offlinePolicyItems(target.pageId)}
      <hr />
      <button
        role="menuitem"
        onclick={() => {
          closeContextMenu()
          openSettings('offline')
        }}
      >
        <Icon name="settings" />
        Manage offline storage
      </button>
    {:else if menu.target.kind === 'pages'}
      {@const target = menu.target}
      {@const pagesWritable =
        isAdmin ||
        target.pageIds.every((pageId) => canWriteReference(pageId))}
      {@const pagesDuplicatable =
        target.pageIds.every(canCreateInPageFolder)}
      {#if pagesWritable && pagesDuplicatable}
        <button
          role="menuitem"
          onclick={() => {
            const pageIds = [...target.pageIds]
            closeContextMenu()
            void duplicatePages(pageIds)
          }}
        >
          <Icon name="copy" />
          Duplicate {target.pageIds.length} pages
        </button>
      {/if}
      <button
        role="menuitem"
        onclick={() => {
          closeContextMenu()
          clearSelection()
        }}
      >
        <Icon name="close" />
        Clear selection
      </button>
      {#if pagesWritable}
        <hr />
        <button
          role="menuitem"
          class="danger"
          onclick={() => {
            const pageIds = [...target.pageIds]
            closeContextMenu()
            confirmTrashPages(pageIds)
          }}
        >
          <Icon name="trash" />
          Move {target.pageIds.length} pages to trash
        </button>
      {/if}
    {:else if menu.target.kind === 'folders'}
      {@const target = menu.target as {
        kind: 'folders'
        folderIds: string[]
      }}
      {#if isAdmin}
        <button
          role="menuitem"
          onclick={() => {
            const folderIds = [...target.folderIds]
            closeContextMenu()
            void duplicateFolders(folderIds)
          }}
        >
          <Icon name="copy" />
          Duplicate {target.folderIds.length} folders
        </button>
      {/if}
      <button
        role="menuitem"
        onclick={() => {
          closeContextMenu()
          clearSelection()
        }}
      >
        <Icon name="close" />
        Clear selection
      </button>
      <hr />
      <button
        role="menuitem"
        class="danger"
        onclick={() => {
          const folderIds = [...target.folderIds]
          closeContextMenu()
          confirmDeleteFolders(folderIds)
        }}
      >
        <Icon name="trash" />
        Delete {target.folderIds.length} folders
      </button>
    {:else if menu.target.kind === 'folder'}
      {@const target = menu.target as {
        kind: 'folder'
        folderId: string
      }}
      {@const folder = findFolderById(pageTree, target.folderId)}
      {@const canNewPage =
        !!folder &&
        canCreateFolderKey(folder.filter.folder) &&
        !creatingPage}
      {@const canNewSubfolder =
        isAdmin && !!folder &&
        creatingFolderParentId !== target.folderId}
      {@const canRenameFolder =
        isAdmin && !!folder && renamingFolderId !== target.folderId}
      {@const canDeleteFolder =
        isAdmin &&
        !!folder &&
        !creatingPage &&
        (target.folderId.includes('.') || indexTree.nodes.length > 1)}
      {#if canRenameFolder}
        <button
          role="menuitem"
          onclick={() => {
            if (!folder) return
            const selected = folder
            closeContextMenu()
            startFolderRename(selected)
          }}
        >
          <Icon name="pencil" />
          Rename folder
        </button>
      {/if}
      {#if isAdmin}
        <button
          role="menuitem"
          onclick={() => {
            const folderId = target.folderId
            const x = menu.x
            const y = menu.y
            closeContextMenu()
            emojiDrawer.openAt(x, y, { kind: 'folder', folderId })
          }}
        >
          <Icon name="palette" />
          Change icon
        </button>
      {/if}
      {#if canNewPage}
        <button
          role="menuitem"
          onclick={() => {
            const folderId = target.folderId
            closeContextMenu()
            newPageInFolder(folderId)
          }}
        >
          <Icon name="page" />
          New page
        </button>
      {/if}
      {#if canNewSubfolder}
        <button
          role="menuitem"
          onclick={() => {
            const folderId = target.folderId
            closeContextMenu()
            startCreateFolder(folderId)
          }}
        >
          <Icon name="folder-plus" />
          New subfolder
        </button>
      {/if}
      {#if isAdmin || canDeleteFolder}
        <hr />
      {/if}
      {#if isAdmin}
        <button
          role="menuitem"
          onclick={() => {
            if (!folder) return
            const selected = folder
            shareFolder(selected)
            setTimeout(closeContextMenu, 0)
          }}
        >
          <Icon name="share" />
          Share folder
        </button>
      {/if}
      {#if canDeleteFolder}
        <button
          role="menuitem"
          class="danger"
          onclick={() => {
            if (!folder) return
            const selected = folder
            closeContextMenu()
            confirmDeleteFolder(selected)
          }}
        >
          <Icon name="trash" />
          Delete folder
        </button>
      {/if}
    {:else}
      {@const canNewPage =
        !!selectedFolder &&
        canCreateFolderKey(selectedFolder.filter.folder) &&
        !creatingPage}
      {@const canNewFolder = isAdmin && indexReady}
      {@const canSelectAll = sidebarRows.length > 0}
      {@const canResolve = indexReady && !treeResolving}
      {#if canNewPage}
        <button
          role="menuitem"
          onclick={() => {
            closeContextMenu()
            void newPage()
          }}
        >
          <Icon name="page" />
          New page
        </button>
      {/if}
      {#if canNewFolder}
        <button
          role="menuitem"
          onclick={() => {
            closeContextMenu()
            startCreateFolder('root')
          }}
        >
          <Icon name="folder-plus" />
          New folder
        </button>
      {/if}
      {#if canSelectAll}
        <button
          role="menuitem"
          onclick={() => {
            closeContextMenu()
            selectAllItems()
          }}
        >
          <Icon name="check" />
          Select all
        </button>
      {/if}
      {#if canResolve}
        <button
          role="menuitem"
          onclick={() => {
            closeContextMenu()
            void refreshWorkspace()
          }}
        >
          <Icon name="refresh" />
          Resolve folders
        </button>
      {/if}
    {/if}
  </ContextMenu>
{/if}

{#if emojiDrawer.open}
  {#await import('./lib/EmojiPicker.svelte') then { default: EmojiPicker }}
    <EmojiPicker
      x={emojiDrawer.open.x}
      y={emojiDrawer.open.y}
      onpick={(emoji) => void chooseEmoji(emoji)}
      onclose={() => emojiDrawer.close()}
    />
  {/await}
{/if}

{#if confirmDialog}
  <button
    type="button"
    class="modal-backdrop"
    aria-label="Cancel"
    onclick={closeConfirm}
  ></button>
  <div
    class="confirm-dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="confirm-dialog-title"
  >
    <h2 id="confirm-dialog-title" class="confirm-title">
      {confirmDialog.title}
    </h2>
    <p class="confirm-message">{confirmDialog.message}</p>
    <div class="confirm-actions">
      <button
        type="button"
        class="secondary"
        onclick={closeConfirm}
        disabled={confirmBusy}
        use:focusOnMount
      >
        Cancel
      </button>
      <button
        type="button"
        class="danger"
        onclick={() => void runConfirm()}
        disabled={confirmBusy}
      >
        {confirmBusy ? 'Working…' : confirmDialog.confirmLabel}
      </button>
    </div>
  </div>
{/if}

{#snippet settingsPage()}
  <section class="settings-page" aria-label="Settings">
    <header class="settings-header">
      <div>
        <h2>Settings</h2>
        <p class="muted small">
          Manage your account, offline pages, and workspace access.
        </p>
      </div>
      <button
        type="button"
        class="settings-back"
        title="Back to workspace"
        onclick={closeSettings}
      >
        <svg
          viewBox="0 0 24 24"
          width="12"
          height="12"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M19 12H5M11 18l-6-6 6-6" />
        </svg>
        <span>Back</span>
      </button>
    </header>
    <div class="settings-tabs" role="tablist" aria-label="Settings sections">
      <button
        type="button"
        role="tab"
        aria-selected={settingsTab === 'user'}
        class:active={settingsTab === 'user'}
        onclick={() => setSettingsTab('user')}
      >
        User
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={settingsTab === 'offline'}
        class:active={settingsTab === 'offline'}
        onclick={() => setSettingsTab('offline')}
      >
        Offline
      </button>
      {#if isAdmin}
        <button
          type="button"
          role="tab"
          aria-selected={settingsTab === 'users'}
          class:active={settingsTab === 'users'}
          onclick={() => setSettingsTab('users')}
        >
          Members
        </button>
      {/if}
    </div>
    <div class="settings-content settings-page-content">
      {#if settingsTab === 'user' && session}
        <section class="settings-profile">
          <span
            class="settings-avatar"
            style={`--avatar-color: ${avatarColor(session.user_id)}`}
            aria-hidden="true"
          >
            {displayUsername().slice(0, 1).toUpperCase()}
          </span>
          <div class="settings-profile-info">
            <h3>{displayUsername()}</h3>
            <div class="settings-profile-meta">
              <span
                class="role-badge"
                class:admin={session.role === 'admin'}
              >
                {session.role ?? 'member'}
              </span>
            </div>
          </div>
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Display name</h3>
              <p class="muted small">Shown on cursors and in activity.</p>
            </div>
          </div>
          <form
            class="settings-inline-form"
            onsubmit={(event) => {
              event.preventDefault()
              void saveProfileName()
            }}
          >
            <input
              bind:value={profileUsername}
              autocomplete="username"
              placeholder="username"
              aria-label="Display name"
              required
            />
            <button
              type="submit"
              disabled={savingProfile ||
                profileUsername.trim() === '' ||
                profileUsername.trim() === displayUsername()}
            >
              {savingProfile ? 'Saving…' : 'Save'}
            </button>
          </form>
          {#if profileError}
            <p class="error small">{profileError}</p>
          {/if}
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Change password</h3>
              <p class="muted small">
                Used for online and offline sign-in on this device.
              </p>
            </div>
          </div>
          <form
            class="settings-password-form"
            onsubmit={(event) => {
              event.preventDefault()
              void saveProfilePassword()
            }}
          >
            <label>
              New password
              <input
                bind:value={profilePassword}
                type="password"
                autocomplete="new-password"
                placeholder="At least 8 characters"
                minlength="8"
                required
              />
            </label>
            <label>
              Confirm new password
              <input
                bind:value={profilePasswordConfirm}
                type="password"
                autocomplete="new-password"
                placeholder="Repeat password"
                minlength="8"
                required
              />
            </label>
            {#if passwordError}
              <p class="error small">{passwordError}</p>
            {/if}
            <div class="settings-form-actions">
              <button
                type="submit"
                disabled={savingPassword ||
                  profilePassword === '' ||
                  profilePasswordConfirm === ''}
              >
                {savingPassword ? 'Updating…' : 'Update password'}
              </button>
            </div>
          </form>
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <h3>Workspace</h3>
            {#if isAdmin}
              <button
                class="secondary small"
                onclick={() => setSettingsTab('users')}
              >
                Manage members
              </button>
            {/if}
          </div>
          <div class="settings-rows">
            <div class="settings-row">
              <span>Role</span>
              <span
                class="role-badge"
                class:admin={session.role === 'admin'}
              >
                {session.role ?? 'member'}
              </span>
            </div>
            <div class="settings-row">
              <span>Connection</span>
              <span class="settings-status" class:online={networkOnline}>
                {networkOnline ? 'Online' : 'Offline — edits sync later'}
              </span>
            </div>
          </div>
          {#if isAdmin}
            <p class="muted small">
              Remove users and change roles from the Members tab. Removing an
              user keeps document history.
            </p>
          {/if}
        </section>
      {:else if settingsTab === 'offline'}
        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Offline pages</h3>
              <p class="muted small">
                Recently opened pages stay on this device, up to your limit.
              </p>
            </div>
            <button
              class="secondary small"
              onclick={() => void loadOfflineStorage()}
              disabled={offlineStorageLoading}
            >
              {offlineStorageLoading ? 'Checking…' : 'Refresh'}
            </button>
          </div>
          <div class="settings-rows">
            <div class="settings-row">
              <span>Pages cached</span>
              <strong>{offlineStoragePageCount}</strong>
            </div>
            <div class="settings-row">
              <span>Offline data</span>
              <strong>{formatBytes(offlineStorageBytes)}</strong>
            </div>
            {#if Object.keys(offlinePolicies).length > 0}
              <div class="settings-row">
                <span>Page rules</span>
                <strong>{Object.keys(offlinePolicies).length}</strong>
              </div>
            {/if}
            {#if offlineStorageQuota && offlineStorageQuota.quota > 0}
              <div class="settings-row">
                <span>Site storage</span>
                <strong>
                  {formatBytes(offlineStorageQuota.usage)} of {formatBytes(
                    offlineStorageQuota.quota,
                  )}
                </strong>
              </div>
            {/if}
          </div>
          <label class="settings-limit">
            Keep the last
            <select
              value={offlineLimit}
              onchange={(event) => setOfflineLimit(event.currentTarget.value)}
            >
              {#each OFFLINE_DOCUMENT_LIMIT_OPTIONS as option}
                <option value={option}>{option} pages</option>
              {/each}
              {#if !(OFFLINE_DOCUMENT_LIMIT_OPTIONS as readonly number[]).includes(offlineLimit)}
                <option value={offlineLimit}>{offlineLimit} pages</option>
              {/if}
            </select>
            rotating pages offline
          </label>
          <p class="muted small">
            “Always keep” pages are not counted toward the limit. Pages with
            unsynced edits stay until they reach the server, and the workspace
            index is kept so offline startup still works.
          </p>
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Offline pages</h3>
              <p class="muted small">
                Most recently opened first. Set a rule per page.
              </p>
            </div>
            <button
              class="secondary small"
              onclick={() => void pruneUnusedOfflinePages()}
              disabled={offlineStorageBusy !== null}
            >
              {offlineStorageBusy === 'prune' ? 'Pruning…' : 'Prune unused'}
            </button>
          </div>
          {#if offlineStorageError}
            <p class="error small" role="alert">{offlineStorageError}</p>
          {/if}
          {#if offlineStorageNotice}
            <p class="muted small" role="status" aria-live="polite">
              {offlineStorageNotice}
            </p>
          {/if}
          {#if offlineStorageLoading}
            <p class="muted small">Checking local storage…</p>
          {:else if offlineStorageRows.length === 0}
            <p class="settings-empty">No pages cached offline yet.</p>
          {:else}
            <ul class="offline-pages">
              {#each offlineStorageRows as entry (entry.id)}
                <li class="offline-page-row">
                  <div class="offline-page-info">
                    <span class="offline-page-title">{entry.title}</span>
                    <span class="offline-page-meta">
                      <span>
                        {formatBytes(entry.stateBytes + entry.pendingBytes)}
                      </span>
                      {#if entry.pendingCount > 0}
                        <span class="settings-status">
                          {entry.pendingCount} unsynced
                        </span>
                      {:else if entry.isIndex}
                        <span>Kept for offline startup</span>
                      {:else if entry.policy === 'excluded'}
                        <span>Never cached</span>
                      {:else if entry.policy === 'pinned'}
                        <span>Always kept</span>
                      {:else if entry.inRotation}
                        <span>
                          Last opened {formatTime(
                            new Date(entry.accessedAt).toISOString(),
                          )}
                        </span>
                      {:else}
                        <span>Not in rotation</span>
                      {/if}
                    </span>
                  </div>
                  {#if !entry.isIndex}
                    <select
                      class="offline-policy-select"
                      value={entry.policy}
                      aria-label={`Offline policy for ${entry.title}`}
                      disabled={offlineStorageBusy !== null}
                      onchange={(event) =>
                        setOfflinePolicy(entry.id, event.currentTarget.value)}
                    >
                      <option value="auto">Rotate</option>
                      <option value="pinned">Always keep</option>
                      <option value="excluded">Never cache</option>
                    </select>
                    {#if entry.stateBytes > 0 || entry.pendingBytes > 0}
                      <button
                        class="secondary small"
                        disabled={offlineStorageBusy !== null}
                        aria-label={`Remove offline copy of ${entry.title}`}
                        onclick={() => void removeOfflinePage(entry.id)}
                      >
                        {offlineStorageBusy === entry.id
                          ? 'Removing…'
                          : 'Remove copy'}
                      </button>
                    {/if}
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Clear offline copies</h3>
              <p class="muted small">
                Resets page rules. Pages with unsynced edits are kept so no
                work is lost.
              </p>
            </div>
            <button
              class="secondary small danger-text"
              onclick={confirmClearOfflinePages}
              disabled={offlineStorageBusy !== null}
            >
              {offlineStorageBusy === 'clear'
                ? 'Clearing…'
                : 'Clear offline pages'}
            </button>
          </div>
        </section>
      {:else if isAdmin}
        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Invite member</h3>
              <p class="muted small">
                Create a single-use link. Choose the role before sharing it.
              </p>
            </div>
          </div>
          <form
            class="settings-password-form"
            onsubmit={(event) => {
              event.preventDefault()
              void createInvitation()
            }}
          >
            <div class="settings-form-grid">
              <label>
                Role
                <Select
                  ariaLabel="Invitation role"
                  value={inviteRoleDraft}
                  options={roleOptions.map((role) => ({
                    value: role.name,
                    label:
                      role.is_admin && role.name !== 'admin'
                        ? `${role.name} (admin)`
                        : role.name,
                  }))}
                  onchange={(value) => (inviteRoleDraft = value)}
                />
              </label>
              <label>
                Username
                <input
                  bind:value={inviteUsernameDraft}
                  autocomplete="off"
                  placeholder="Suggest a username (optional)"
                />
              </label>
            </div>
            <label class="settings-checkbox">
              <input type="checkbox" bind:checked={pinInviteUsername} />
              <span>Pin username (cannot be changed when they register)</span>
            </label>
            <div class="settings-form-actions">
              <button type="submit" disabled={creatingInvitation}>
                {creatingInvitation ? 'Creating…' : 'Create invitation link'}
              </button>
            </div>
          </form>
          {#if createdInvitation}
            <div class="invitation-created">
              <p class="muted small">
                Share this link ({createdInvitation.invitation.role}, expires
                {formatTime(createdInvitation.invitation.expires_at)}). It can
                be used once.
              </p>
              <div class="invite-link-row">
                <input
                  readonly
                  value={createdInvitationLink}
                  aria-label="Invitation link"
                  onfocus={(event) => event.currentTarget.select()}
                />
                <button
                  type="button"
                  class="secondary small"
                  onclick={() => void copyCreatedInvitation()}
                >
                  Copy link
                </button>
              </div>
            </div>
          {/if}
          {#if invitationsError}
            <p class="error small" role="alert">{invitationsError}</p>
          {/if}
          {#if invitationNotice}
            <p class="muted small" role="status">{invitationNotice}</p>
          {/if}
        </section>

        <section class="card settings-card settings-members">
          <div class="settings-card-head">
            <h3>
              Invitations
              <span class="count-pill">{invitations.length}</span>
            </h3>
            {#if invitationsLoading}
              <span class="muted small">Loading…</span>
            {/if}
          </div>
          {#if !invitationsLoading && invitations.length === 0}
            <p class="settings-empty">No invitations yet.</p>
          {:else if activeInvitations.length === 0}
            <p class="settings-empty">No active invitations.</p>
          {:else}
            <details class="invitation-group">
              <summary>
                <span>Active invitations</span>
                <span class="count-pill">{activeInvitations.length}</span>
              </summary>
              <ul class="invitation-list">
                {#each activeInvitations as invitation (invitation.id)}
                  {@render invitationRow(
                    invitation,
                    invitationStatus(invitation),
                  )}
                {/each}
              </ul>
            </details>
          {/if}
          {#if pastInvitations.length > 0}
            <details class="invitation-group">
              <summary>
                <span>Past invitations</span>
                <span class="count-pill">{pastInvitations.length}</span>
              </summary>
              <ul class="invitation-list">
                {#each pastInvitations as invitation (invitation.id)}
                  {@render invitationRow(
                    invitation,
                    invitationStatus(invitation),
                  )}
                {/each}
              </ul>
            </details>
          {/if}
        </section>

        <section class="card settings-card settings-members">
          <div class="settings-card-head">
            <h3>
              Members
              <span class="count-pill">{managedUsers.length}</span>
            </h3>
            {#if usersLoading}
              <span class="muted small">Loading…</span>
            {/if}
          </div>
          {#if usersError}
            <p class="error small">{usersError}</p>
          {/if}
          {#if !usersLoading && managedUsers.length === 0}
            <p class="settings-empty">No members yet.</p>
          {:else}
            <ul class="user-list">
              {#each settingsUsers as user (user.id)}
                {@const isSelf = user.id === session?.user_id}
                <li
                  class="user-row"
                  class:editing={editingUser?.id === user.id}
                >
                  <div class="user-main">
                    <span
                      class="user-avatar"
                      style={`--avatar-color: ${avatarColor(user.id)}`}
                      aria-hidden="true"
                    >
                      {userInitial(user)}
                    </span>
                    <div class="user-identity">
                      <div class="user-name-line">
                        <button
                          type="button"
                          class="inline-user-link user-name-link"
                          onclick={() => openUserProfile(user.id)}
                        >
                          {user.username}
                        </button>
                        {#if isSelf}
                          <span class="you-pill">You</span>
                        {/if}
                        <span
                          class="role-badge"
                          class:admin={user.role === 'admin'}
                        >
                          {roleLabel(user.role)}
                        </span>
                      </div>
                    </div>
                    {#if editingUser?.id !== user.id}
                      <div class="user-actions">
                        <button
                          class="secondary small button-with-icon"
                          onclick={() => startUserEdit(user)}
                        >
                          {@render pencilIcon()}
                          Edit
                        </button>
                        <button
                          class="secondary small danger-text"
                          onclick={() => removeUser(user)}
                          disabled={isSelf || managedUsers.length <= 1}
                        >
                          Remove
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if editingUser && editingUser.id === user.id}
                    <div class="user-edit">
                      <div class="settings-form-grid">
                        <label>
                          Username
                          <input bind:value={editingUser.username} />
                        </label>
                        <label>
                          New password
                          <input
                            bind:value={editingUser.password}
                            type="password"
                            autocomplete="new-password"
                            placeholder="Leave blank to keep"
                          />
                        </label>
                        <label>
                          Role
                          <select
                            bind:value={editingUser.role}
                            disabled={isSelf}
                          >
                            {#each roleOptions as role (role.name)}
                              <option value={role.name}>{role.name}</option>
                            {/each}
                          </select>
                        </label>
                      </div>
                      <div class="user-actions">
                        <button
                          class="small"
                          onclick={() => void saveUserEdit()}
                          disabled={savingUser}
                        >
                          {savingUser ? 'Saving…' : 'Save changes'}
                        </button>
                        <button
                          class="secondary small"
                          onclick={cancelUserEdit}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}
    </div>
  </section>
{/snippet}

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
    onReloadUsers={() => void loadUsers()}
    onClose={closeShare}
    onSave={() => void saveShareChanges()}
  />
{/if}

{#if devToolsOpen}
  <div
    class="drawer-backdrop"
    role="presentation"
    onclick={() => (devToolsOpen = false)}
  ></div>
  <aside class="dev-drawer" aria-label="Developer tools">
    <div class="drawer-header">
      <div>
        <h2>Dev tools</h2>
        <p class="muted small">
          Protocol, section inspector, history, and stress checks.
        </p>
      </div>
      <button class="drawer-close" onclick={() => (devToolsOpen = false)}>
        ×
      </button>
    </div>

    <div class="drawer-content">
      <details class="card instructions">
        <summary>Setup and acceptance checks</summary>
        <div class="instruction-body">
          <p>Start PostgreSQL and the Axum server, then the Vite page:</p>
          <pre>docker compose up --build
cd web
bun install
bun run dev</pre>
          <p>
            Open <code>http://localhost:5173</code>. The Vite proxy forwards
            <code>/login</code>, <code>/whoami</code>, <code>/documents</code> and
            <code>/ws</code> to <code>127.0.0.1:3000</code>.
          </p>
          <p>
            The WASM package is generated into <code>web/src/wasm</code>.
            Rebuild it with <code>bun run build:wasm</code>.
          </p>
        </div>
      </details>

      <section class="card workspace-card">
        <div class="card-head">
          <h2>Workspace</h2>
          <button
            class="secondary"
            onclick={() => void refreshWorkspace()}
            disabled={treeResolving}
          >
            Resolve folders
          </button>
        </div>
        <p class="muted small">
          The sidebar follows the page index document. Each folder is a backend
          property filter resolved on the client.
        </p>
        {#if indexError}
          <p class="error">{indexError}</p>
        {/if}
        {#if orphanStatus}
          <p class="muted small">{orphanStatus}</p>
        {/if}
        <div class="row wrap">
          <button onclick={() => void newPage()} disabled={creatingPage ||
            !selectedFolder ||
            !canCreateFolderKey(selectedFolder.filter.folder)}>
            New page
          </button>
          <button
            class="secondary"
            onclick={() => void cleanupOrphanedPages(new Set(resolvedPageIds))}
            disabled={orphanRunning || !indexReady}
          >
            Move orphans to trash
          </button>
        </div>
        {#if session}
          <p class="muted small">Signed in as <code>{session.user_id}</code>.</p>
        {/if}
      </section>

      <section class="card index-card">
        <div class="card-head">
          <h2>Page index</h2>
          <span class="pill">{indexStatus}</span>
        </div>
        <p class="muted small">
          The index document defines folders. Every folder filter is queried
          with <code>GET /documents?property=value&amp;content_type=page</code>.
          Pages that match no folder are moved to trash.
        </p>
        {#if indexId}
          <p class="muted small">Index document: <code>{indexId}</code></p>
        {/if}
        {#if treeError}
          <p class="error">{treeError}</p>
        {/if}
        <label>
          Tree JSON
          <textarea
            bind:value={indexTreeDraft.value}
            rows="10"
            spellcheck="false"
            placeholder={'{"nodes":[{"name":"Workspace","filter":{"folder":"<root-uuid>"}}]}'}
          ></textarea>
        </label>
        <div class="row wrap">
          <button onclick={saveIndexTree} disabled={!indexDocument}>Save tree</button>
          <button
            class="secondary"
            onclick={() => void resolvePageTree(true)}
            disabled={treeResolving}
          >
            Resolve filters
          </button>
        </div>
        <p class="muted small">
          {resolvedPageIds.length} page(s) matched.
          {#if treeResolving}Resolving…{/if}
        </p>
      </section>

      <section class="card inspector-card">
        <div class="card-head">
          <h2>Section inspector</h2>
          {#if selectedId}
            <code class="doc-id">{selectedId}</code>
          {/if}
        </div>
        {#if editorError}
          <p class="error">{editorError}</p>
        {/if}
        {#if !selectedId}
          <p class="muted">Select a page to inspect its CRDT sections.</p>
        {:else if !initialLoaded}
          <p class="muted">Waiting for initial Yrs state…</p>
        {:else if !snapshot.shape}
          <div class="define-shape">
            <h3>Define the document shape</h3>
            <p class="muted">
              The shape is immutable. Section types:
              <code>{SECTION_TYPES.map(sectionTypeLabel).join(', ')}</code>.
            </p>
            <label>
              Shape name
              <input bind:value={shapeName} placeholder="page" />
            </label>
            <div class="shape-sections">
              {#each shapeSections as row, index (index)}
                <div class="shape-section-row">
                  <input bind:value={row.name} placeholder="section name" />
                  <select bind:value={row.type}>
                    {#each SIMPLE_SECTION_TYPES as type (type)}
                      <option value={type}>{type}</option>
                    {/each}
                  </select>
                  <button
                    class="secondary"
                    onclick={() => {
                      shapeSections = shapeSections.filter((_, item) => item !== index)
                    }}
                    disabled={shapeSections.length === 1}
                  >
                    Remove
                  </button>
                </div>
              {/each}
            </div>
            <div class="row">
              <button
                class="secondary"
                onclick={() => {
                  shapeSections = [...shapeSections, { name: '', type: 'string' }]
                }}
              >
                Add section
              </button>
              <button onclick={defineShape}>defineShape</button>
            </div>
          </div>
        {:else}
          <div class="shape-summary">
            <div>
              <span class="muted small">shape</span>
              <strong>{snapshot.shape.name}</strong>
            </div>
            <div class="section-chips">
              {#each Object.entries(snapshot.shape.sections) as [section, type] (section)}
                <span class="chip"><code>{section}</code> {sectionTypeLabel(type)}</span>
              {/each}
            </div>
          </div>

          <div class="section-editor">
            <div class="row">
              <label>
                Section
                <select
                  value={selectedSection}
                  onchange={(event) => selectSection(event.currentTarget.value)}
                >
                  {#each Object.entries(snapshot.shape.sections) as [section, type] (section)}
                    <option value={section}>{section} ({sectionTypeLabel(type)})</option>
                  {/each}
                </select>
              </label>
              <label class="checkbox">
                <input type="checkbox" bind:checked={rawJson} />
                Raw JSON
              </label>
              <button class="secondary" onclick={resetDraft}>Load current</button>
            </div>

            {#if rawJson}
              <label>
                Value JSON
                <textarea
                  bind:value={valueDraft.value}
                  rows="4"
                  spellcheck="false"
                  placeholder={'null, {"nested": true}, "2026-02-30"'}
                ></textarea>
              </label>
              <div class="row wrap">
                <span class="muted small">Invalid-value samples:</span>
                <button class="secondary small" onclick={() => (valueDraft.value = 'null')}>null</button>
                <button class="secondary small" onclick={() => (valueDraft.value = '{"nested":true}')}>
                  embedded object
                </button>
                <button class="secondary small" onclick={() => (valueDraft.value = '"2026-02-30"')}>
                  invalid date
                </button>
                <button
                  class="secondary small"
                  onclick={() => (valueDraft.value = '"2026-11-24T21:00:00"')}
                >
                  datetime without TZ
                </button>
              </div>
            {:else if snapshot.shape.sections[selectedSection] === 'reference'}
              <div class="row">
                <label>
                  Target document ID
                  <input bind:value={refTarget} placeholder="document UUID" />
                </label>
                <label>
                  Target section (optional)
                  <input bind:value={refSection} placeholder="displayName" />
                </label>
              </div>
              <p class="muted small">
                Stored as <code>{'{"$ref":"<document-uuid>","section":"<section>"}'}</code>;
                no version is added.
              </p>
            {:else if snapshot.shape.sections[selectedSection] === 'boolean'}
              <label>
                Value
                <select bind:value={valueDraft.value}>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'array'}
              <label>
                Value JSON array
                <textarea
                  bind:value={valueDraft.value}
                  rows="3"
                  spellcheck="false"
                  placeholder={'["one", 2, {"$ref":"<document-uuid>","section":"title"}]'}
                ></textarea>
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'number'}
              <label>
                Value
                <input type="number" step="any" bind:value={valueDraft.value} />
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'date'}
              <label>
                Value
                <input type="date" bind:value={valueDraft.value} />
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'datetime_tz'}
              <label>
                Value (RFC 3339 with timezone)
                <input bind:value={valueDraft.value} placeholder="2026-11-24T21:00:00+01:00" />
              </label>
            {:else}
              <label>
                Value
                <input bind:value={valueDraft.value} />
              </label>
            {/if}

            <div class="row wrap">
              <button onclick={setSection}>setSection</button>
              <button class="secondary" onclick={readSectionWasm}>getSection (WASM)</button>
              <button class="secondary" onclick={() => void readSectionServer()}>
                get_section (server)
              </button>
              <button class="secondary" onclick={takeSnapshot}>snapshot</button>
            </div>
          </div>

          <div class="sections-table">
            <table>
              <thead>
                <tr><th>Section</th><th>Type</th><th>Value</th></tr>
              </thead>
              <tbody>
                {#each Object.entries(snapshot.shape.sections) as [section, type] (section)}
                  <tr>
                    <td><code>{section}</code></td>
                    <td>{sectionTypeLabel(type)}</td>
                    <td>
                      {#if section in snapshot.sections}
                        <span class="value">{displayValue(snapshot.sections[section])}</span>
                      {:else}
                        <span class="muted">absent</span>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>

          {#if showRawSnapshot}
            <details open>
              <summary>WASM snapshot</summary>
              <pre class="snapshot">{rawSnapshot}</pre>
            </details>
          {/if}
        {/if}
      </section>

      <section class="card subscriptions">
        <div class="card-head">
          <h2>Subscriptions</h2>
          {#if selectedId}
            <button
              class="secondary"
              onclick={() => {
                if (selectedId) void connectDocument(selectedId, mode)
              }}
            >
              Reconnect
            </button>
          {/if}
        </div>
        <div class="row wrap">
          <label class="radio">
            <input
              type="radio"
              name="mode"
              checked={mode === 'stream'}
              onchange={() => changeMode('stream')}
            />
            Binary stream
          </label>
          <label class="radio">
            <input
              type="radio"
              name="mode"
              checked={mode === 'document'}
              onchange={() => changeMode('document')}
            />
            Document events
          </label>
          <label class="radio">
            <input
              type="radio"
              name="mode"
              checked={mode === 'sections'}
              onchange={() => changeMode('sections')}
            />
            Sections only
          </label>
        </div>
        {#if mode === 'sections'}
          <label>
            Sections (comma separated)
            <input bind:value={sectionNames} placeholder="title, intro" />
          </label>
          <button class="secondary" onclick={() => changeMode('sections')}>
            Re-subscribe
          </button>
        {/if}
        <p class="muted small">
          Changing mode reconnects so the full initial state is reloaded. The
          unsubscribed binary stream has no metadata; document events pair a
          JSON event ID with each binary delta; section mode sends no binary
          deltas after the initial state.
        </p>
        <div class="counters">
          <span>document deltas: <strong>{deltaCount}</strong></span>
          <span>document events: <strong>{documentEventCount}</strong></span>
          <span>section events: <strong>{sectionEventCount}</strong></span>
        </div>
        {#if Object.keys(watchedSections).length > 0}
          <table>
            <thead>
              <tr><th>Section</th><th>Event</th><th>Value</th></tr>
            </thead>
            <tbody>
              {#each Object.entries(watchedSections) as [section, watched] (section)}
                <tr>
                  <td><code>{section}</code></td>
                  <td>#{watched.id}</td>
                  <td>
                    {#if watched.present}
                      <span class="value">{displayValue(watched.value)}</span>
                    {:else}
                      <span class="removed">removed</span>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </section>

      <section class="card references">
        <h2>References</h2>
        {#if references.length === 0}
          <p class="muted">
            No reference sections point at another document. Set a
            <code>reference</code> section to
            <code>{'{"$ref":"<target-uuid>"}'}</code>.
          </p>
        {:else}
          {#each references as reference (reference.key)}
            <div class="reference-row">
              <div class="reference-head">
                <div>
                  <strong>
                    {reference.sourceSection}{reference.sourceIndex !== null
                      ? `[${reference.sourceIndex}]`
                      : ''}
                  </strong>
                  <span class="muted">→</span>
                  <code>{reference.targetId}</code>
                  {#if reference.sections.length > 0}
                    <span class="muted">.</span>
                    <code>{reference.sections.join(', ')}</code>
                  {/if}
                </div>
                <div class="row">
                  <span
                    class="pill small"
                    class:good={reference.status === 'live'}
                    class:warn={reference.status === 'connecting'}
                    class:bad={reference.status === 'error' || reference.status === 'closed'}
                  >
                    {reference.status}
                  </span>
                  <button
                    class="secondary small"
                    onclick={() => void selectPage(reference.targetId)}
                  >
                    Open target
                  </button>
                </div>
              </div>
              {#if reference.error}
                <p class="error">{reference.error}</p>
              {:else if reference.sections.length > 1}
                <pre class="reference-value">{displayValue(reference.values ?? {})}</pre>
              {:else if reference.sections.length === 1}
                {#if reference.present === false}
                  <p class="removed">
                    removed{#if reference.eventId} (event #{reference.eventId}){/if}
                  </p>
                {:else if reference.present}
                  <pre class="reference-value">{displayValue(reference.value)}</pre>
                  {#if reference.eventId}
                    <p class="muted small">event #{reference.eventId}</p>
                  {/if}
                {:else}
                  <p class="muted">Waiting for the target section…</p>
                {/if}
              {:else if reference.value}
                <pre class="reference-value">{displayValue(reference.value)}</pre>
              {:else}
                <p class="muted">Loading the target document’s latest state…</p>
              {/if}
            </div>
          {/each}
        {/if}
        <p class="muted small">
          References are resolved through a second WebSocket. Section references
          subscribe to the target section, so edits in another tab appear live.
        </p>
      </section>

      <section class="card history">
        <div class="card-head">
          <h2>Event history</h2>
          <button
            class="secondary"
            onclick={() => void loadHistory(null, false)}
            disabled={historyLoading || !selectedId}
          >
            First page
          </button>
        </div>
        {#if historyError}
          <p class="error">{historyError}</p>
        {/if}
        {#if historyLoading && history.length === 0}
          <p class="muted">Loading events…</p>
        {:else if history.length === 0}
          <p class="muted">No events yet.</p>
        {:else}
          <table>
            <thead>
              <tr><th>Event ID</th><th>Created</th><th>Actor</th><th>Update</th></tr>
            </thead>
            <tbody>
              {#each history as event (event.id)}
                <tr>
                  <td>#{event.id}</td>
                  <td>{formatTime(event.created_at)}</td>
                  <td><code>{event.actor_id}</code></td>
                  <td>{updateBytes(event.update_base64).toLocaleString()} B</td>
                </tr>
              {/each}
            </tbody>
          </table>
          <button
            class="secondary"
            onclick={() => void loadHistory(historyCursor, true)}
            disabled={historyLoading || !historyCursor}
          >
            {historyLoading ? 'Loading…' : 'Older events'}
          </button>
        {/if}
      </section>

      <section class="card stress">
        <h2>Stress checks</h2>
        <label>
          String section
          <select bind:value={stressSection} disabled={stringSections.length === 0}>
            {#each stringSections as section (section)}
              <option value={section}>{section}</option>
            {/each}
          </select>
        </label>
        {#if stringSections.length === 0}
          <p class="muted small">Add a string section to run the stress checks.</p>
        {/if}
        <div class="row wrap">
          <label>
            Updates
            <input type="number" min="1" max="200" bind:value={stressCount} />
          </label>
          <button onclick={() => void runManyUpdates()} disabled={stressRunning || largeRunning}>
            {stressRunning ? 'Running…' : 'Many updates + reconnect'}
          </button>
          <button
            class="secondary"
            onclick={() => void runLargeUpdate()}
            disabled={stressRunning || largeRunning}
          >
            {largeRunning ? 'Running…' : 'Large update (>256 KiB)'}
          </button>
        </div>
        {#if stressStatus}
          <p class={stressStatus.startsWith('FAIL') ? 'error' : 'notice'}>{stressStatus}</p>
        {/if}
        {#if largeStatus}
          <p class={largeStatus.startsWith('FAIL') ? 'error' : 'notice'}>{largeStatus}</p>
        {/if}
        <p class="muted small">
          Timing is informational. Reconnecting proves the latest state was
          restored; it does not prove O(1) lookup. The backend’s full-state
          decode still costs proportional to document size.
        </p>
      </section>

      <section class="card protocol-log">
        <div class="card-head">
          <h2>Protocol log</h2>
          <button class="secondary" onclick={() => (logEntries = [])}>Clear</button>
        </div>
        {#if logEntries.length === 0}
          <p class="muted">No protocol traffic yet.</p>
        {:else}
          <ol class="log-list">
            {#each logEntries as entry, index (index)}
              <li class={logTone(entry.direction)}>
                <span class="log-time">{new Date(entry.at).toLocaleTimeString()}</span>
                <span class="log-direction">{entry.direction}</span>
                <span class="log-text">{entry.text}</span>
              </li>
            {/each}
          </ol>
        {/if}
      </section>
    </div>
  </aside>
{/if}
