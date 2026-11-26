<script lang="ts">
  import { onMount, tick, untrack } from 'svelte'
  import { ApiError, api } from './lib/api'
  import { graphqlMe, graphqlUsers } from './lib/graphql'
  import { CHUNK_SIZE } from './lib/chunks'
  import {
    cacheJson,
    hasCachedState,
    isNetworkError,
    queuePropertyPatch,
    readCachedSnapshot,
    readCachedState,
    readJson,
    readPropertyPatches,
    removePropertyPatch,
  } from './lib/offline'
  import {
    cacheRoute,
    parseRoute,
    profileRouteHash,
    readCachedRoute,
    routeHash,
    type AppRoute,
  } from './lib/router'
  import PropertyValueEditor from './lib/PropertyValueEditor.svelte'
  import PropertyValueDisplay from './lib/PropertyValueDisplay.svelte'
  import FieldDropdown from './lib/FieldDropdown.svelte'
  import PagePicker from './lib/PagePicker.svelte'
  import Breadcrumb from './lib/Breadcrumb.svelte'
  import PresenceAvatars from './lib/PresenceAvatars.svelte'
  import PageToc from './lib/PageToc.svelte'
  import UserProfile from './lib/UserProfile.svelte'
  import {
    createTable,
    FlexRender,
    renderSnippet,
    tableFeatures,
    type CellContext,
    type ColumnDef,
    type HeaderContext,
  } from '@tanstack/svelte-table'
  import { isRichTextEmpty, richTextToPlainText } from './lib/richText'
  import { fuzzyScore } from './lib/search'
  import {
    accessObjectId,
    documentId,
    folderKey,
    isDocumentId,
    isSectionId,
    isTableRowKey,
    isUuid,
    isSubjectId,
    isUserId,
    newColumnId,
    newLocalRowId,
    newSectionId,
    isLocalRowId,
    subjectId,
    tryDocumentId,
    tryFolderKey,
    trySectionId,
    tryUserId,
    userId,
    uuidv7,
  } from './lib/ids'
  import type {
    ColumnId,
    DocumentId,
    FolderKey,
    LocalRowId,
    SectionId,
    SubjectId,
    TableRowKey,
    UserId,
    Uuid,
  } from './lib/ids'
  import {
    DocumentSocket,
    parseSections,
    reconnectAccess,
    type DocumentEventMessage,
    type SectionEventMessage,
    type LogEntry,
    type SocketStatus,
    type SubscriptionMode,
  } from './lib/socket'
  import { WorkspaceClient } from './lib/workspaceSocket'
  import { mergeQueuedMutations } from './lib/workspaceQueue'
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
    type AccessRelation,
    type PageSectionEntry,
    type TableColumnConfig,
    type TableRowConfig,
    type TableCellConfig,
    type TableSectionConfig,
    type ViewSectionConfig,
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

  interface ChecklistEntryOptions {
    label: string
    done: boolean
  }

  interface ChecklistEntryMapping {
    label: string
    done: string
  }

  interface ChecklistItemState {
    key: string
    index: number
    targetId: DocumentId
    mapping: ChecklistEntryMapping
    values?: Record<string, unknown>
    labelIsProperty: boolean
    label: string
    done: boolean
    loaded: boolean
    status: ReferenceState['status']
    error?: string
  }

  interface PageTemplateOptions {
    title: string
    icon: string
    intro: string
    introHeading?: string
    introHeadingLevel?: HeadingLevel
    checklist: ChecklistEntryOptions[]
    extraText?: Array<{
      value: string
      heading?: string
      level?: HeadingLevel
    }>
    table?: TableSectionConfig
    tableHeading?: string
    tableHeadingLevel?: HeadingLevel
    linkedChecklist?: { id: DocumentId; section: string }
    includeChecklist?: boolean
    properties?: Record<string, string>
    userProperties?: Record<string, unknown>
  }

  type PageSectionKey = string
  type PageSectionType = 'text' | 'heading' | 'checklist' | 'view' | 'table'
  type HeadingLevel = 1 | 2 | 3
  const HEADING_LEVELS: HeadingLevel[] = [1, 2, 3]

  interface PageReference {
    id: DocumentId
    section: string | null
    property: string | null
  }

  interface LocalAuth {
    user_id: UserId
    username: string
    role: string
    salt: string
    verifier: string
  }

  type ContextTarget =
    | { kind: 'page'; pageId: DocumentId; folderId: string }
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

  interface IndexNode {
    name: string
    icon?: string
    filter: Record<string, string>
    children?: IndexNode[]
  }

  interface IndexTree {
    nodes: IndexNode[]
  }

  interface ResolvedFolder {
    id: string
    name: string
    icon: string
    depth: number
    filter: Record<string, string>
    pages: DocumentSummary[]
    children: ResolvedFolder[]
  }

  type SidebarRow =
    | { kind: 'folder'; id: string; depth: number; folder: ResolvedFolder }
    | {
        kind: 'page'
        id: DocumentId
        depth: number
        folderId: string
        page: DocumentSummary
      }
    | {
        kind: 'new-folder'
        id: string
        depth: number
        parentId: string
      }

  const PAGE_CONTENT_TYPE = 'page'
  const INDEX_CONTENT_TYPE = 'workspace-index'
  const INDEX_TEMPLATE_SECTIONS: Record<string, SectionType> = {
    title: 'string',
    tree: 'string',
    scratch: 'string',
  }
  const DEFAULT_INDEX_TREE: IndexTree = {
    nodes: [
      {
        name: 'Workspace',
        icon: '🏠',
        filter: { folder: 'workspace' },
        children: [
          {
            name: 'Projects',
            icon: '🚀',
            filter: { folder: 'workspace/projects' },
            children: [],
          },
          {
            name: 'Resources',
            icon: '🌐',
            filter: { folder: 'workspace/resources' },
            children: [],
          },
        ],
      },
    ],
  }
  const DEFAULT_INDEX_TREE_TEXT = JSON.stringify(DEFAULT_INDEX_TREE, null, 2)
  const TRASH_RETENTION_DAYS = 30
  const DEV_TOOLS_ENABLED =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).has('devtools')
  const PAGE_SECTION_TYPES: PageSectionType[] = [
    'text',
    'heading',
    'checklist',
    'view',
    'table',
  ]
  const PROPERTY_TYPES = [
    'string',
    'url',
    'reference',
    'user',
    'integer',
    'float',
    'date',
    'list',
    'dict',
    'coordinates',
  ] as const
  type PropertyType = (typeof PROPERTY_TYPES)[number]
  const LIST_ITEM_TYPES = [
    'string',
    'url',
    'reference',
    'user',
    'integer',
    'float',
    'date',
    'coordinates',
  ] as const
  type ListItemType = (typeof LIST_ITEM_TYPES)[number]

  const STRUCTURAL_PROPERTY_KEYS = new Set([
    'content_type',
    'folder',
    'parent',
  ])
  const INTERNAL_PROPERTY_KEYS = new Set([
    ...STRUCTURAL_PROPERTY_KEYS,
    'checklist_created',
    'table_created',
  ])
  const PROPERTY_LABELS: Record<string, string> = {
    title: 'Title',
    content_type: 'Content type',
    folder: 'Folder',
    parent: 'Parent',
    checklist_created: 'Checklist created',
    table_created: 'Table created',
    done: 'Done',
  }

  function propertyLabel(name: string): string {
    const segments = name.split('.').filter((segment) => segment !== '')
    const last = segments[segments.length - 1] ?? name
    return PROPERTY_LABELS[name] ?? PROPERTY_LABELS[last] ?? name
  }
  const PAGE_SECTION_LABELS: Record<PageSectionType, string> = {
    text: 'Text',
    heading: 'Heading',
    checklist: 'Checklist',
    view: 'View',
    table: 'Table',
  }
  const NEW_SECTION_COMMANDS = [
    {
      command: 'text',
      type: 'text',
      label: 'Text',
      icon: '¶',
      aliases: 'text paragraph p',
    },
    {
      command: 'heading1',
      type: 'heading',
      level: 1,
      label: 'Heading 1',
      icon: 'H1',
      aliases: 'h1 heading1 heading-1 title',
    },
    {
      command: 'heading2',
      type: 'heading',
      level: 2,
      label: 'Heading 2',
      icon: 'H2',
      aliases: 'h2 heading2 heading-2 subtitle',
    },
    {
      command: 'heading3',
      type: 'heading',
      level: 3,
      label: 'Heading 3',
      icon: 'H3',
      aliases: 'h3 heading3 heading-3',
    },
    {
      command: 'checklist',
      type: 'checklist',
      label: 'Checklist',
      icon: '☑',
      aliases: 'checklist todo task',
    },
    {
      command: 'view',
      type: 'view',
      label: 'View',
      icon: '▤',
      aliases: 'view linked table checklist',
    },
    {
      command: 'table',
      type: 'table',
      label: 'Table',
      icon: '▦',
      aliases: 'table grid',
    },
  ] as const
  type NewSectionCommand = (typeof NEW_SECTION_COMMANDS)[number]
  type NewSectionCommandId = NewSectionCommand['command']
  const PAGE_TEMPLATE_SECTIONS: Record<string, SectionType> = {
    checklist: 'array',
    scratch: 'string',
  }
  const EMOJI_PICKER_WIDTH = 336
  const EMOJI_PICKER_HEIGHT = 420
  const EMOJI_PICKER_MARGIN = 8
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

  const COLLAB_COLORS = [
    '#e11d48',
    '#7c3aed',
    '#2563eb',
    '#0d9488',
    '#d97706',
    '#db2777',
    '#4f46e5',
    '#0891b2',
  ]
  let collabDoc = $state.raw<Y.Doc | null>(null)
  let collabAwareness = $state.raw<Awareness | null>(null)
  let collabUser = $state<{ id?: UserId; name: string; color: string } | null>(null)
  let collabUpdateTarget: { socket: DocumentSocket; token: number } | null = null
  let collabUpdateBuffer: Uint8Array[] = []
  let collabUpdateTimer: ReturnType<typeof setTimeout> | null = null
  const COLLAB_SEND_DELAY = 40
  let awarenessUsers = $state<
    Array<{ clientId: number; id?: UserId; name: string; color: string }>
  >([])
  let pageActivity = $state<DocumentActivity | null>(null)

  let documents = $state<DocumentSummary[]>(
    readJson<DocumentSummary[]>('documents', []),
  )
  let selectedId = $state<DocumentId | null>(null)
  let pageCanWrite = $state(true)
  let pageAccessCache = $state<
    Record<DocumentId, { read: boolean; write: boolean }>
  >(readJson('pageAccess', {}))
  let offlineDocumentIds = $state<DocumentId[]>(
    readJson<string[]>('offlineDocuments', []).filter(isDocumentId),
  )
  let offlineStatus = $state<
    Record<DocumentId, 'idle' | 'caching' | 'cached' | 'error'>
  >({})
  let offlineBusy = $state(false)
  let offlineSearch = $state('')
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
  let seeding = $state(false)
  let seededOnce = $state(false)
  let seedError = $state('')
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
  let indexTreeDraft = $state('')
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
      showNotice(`Access change rejected: ${errorText(error)}`)
      void refreshAccessRelations(true)
    },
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
  let newFolderName = $state('')
  let renamingFolderId = $state<string | null>(null)
  let renameDraft = $state('')
  let renamingPageId = $state<DocumentId | null>(null)
  let pageRenameDraft = $state('')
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
  type EmojiTarget =
    | { kind: 'page'; pageId: DocumentId }
    | { kind: 'folder'; folderId: string }
  let emojiPicker = $state<{
    x: number
    y: number
    target: EmojiTarget
  } | null>(null)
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
  let settingsTab = $state<'user' | 'users' | 'offline'>('user')
  let managedUsers = $state<UserSummary[]>([])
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
  let newUsername = $state('')
  let newPassword = $state('')
  let newUserRole = $state<'admin' | 'member'>('member')
  let creatingUser = $state(false)
  let editingUser = $state<{
    id: UserId
    username: string
    password: string
    role: 'admin' | 'member'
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
  let shareSaving = $state<string | null>(null)
  let shareError = $state('')
  let shareNotice = $state('')

  let connectionStatus = $state<SocketStatus | 'idle'>('idle')
  let connectionDetail = $state('')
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
  let noticeTimer: ReturnType<typeof setTimeout> | null = null
  let rawSnapshot = $state('')
  let showRawSnapshot = $state(false)

  let titleDraft = $state('')
  let titleEditing = $state(false)
  let checklistDragKey = $state<string | null>(null)
  let checklistDrop = $state<{
    key: string
    after: boolean
  } | null>(null)
  let pageSectionDrag = $state<PageSectionKey | null>(null)
  let pageSectionDrop = $state<{ index: number } | null>(null)
  let newSectionAfterKey = $state<PageSectionKey | null>(null)
  let newSectionDraft = $state('')
  let newSectionMenuIndex = $state(0)
  let richTextReferences = $state<Record<string, PageReference[]>>({})
  let referenceValues = $state<Record<string, string>>({})
  const referenceValueSockets = new Map<string, DocumentSocket>()
  const referenceRawValues = new Map<string, unknown>()
  const referenceDependencies = new Map<string, string[]>()
  let sectionDrafts = $state<Record<string, string>>({})
  let headingDrafts = $state<Record<string, string>>({})
  const sectionSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let propertyDrafts = $state<Record<string, string>>({})
  let editingProperty = $state<string | null>(null)
  let newPropertyName = $state('')
  let newPropertyValue = $state('')
  let newPropertyType = $state<PropertyType>('string')
  let titleSaveTimer: ReturnType<typeof setTimeout> | null = null

  let shapeName = $state('page')
  let shapeSections = $state<{ name: string; type: SimpleSectionType }[]>([
    { name: 'title', type: 'string' },
  ])
  let selectedSection = $state('')
  let valueDraft = $state('')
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
  let offlineCandidates = $derived(
    [...documents]
      .filter(
        (document) =>
          document.deleted_at == null &&
          (resolvedPageIds.length === 0 ||
            resolvedPageIds.includes(document.id)),
      )
      .sort((left, right) => pageTitle(left.id).localeCompare(pageTitle(right.id))),
  )
  let offlineFilteredCandidates = $derived(
    offlineSearch.trim() === ''
      ? offlineCandidates
      : offlineCandidates.filter((document) =>
          pageTitle(document.id)
            .toLowerCase()
            .includes(offlineSearch.trim().toLowerCase()),
        ),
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
  let pageSections = $derived(normalizePageSections(snapshot.page_sections))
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
  let checklistEntryEditor = $state<{
    mode: 'new' | 'edit'
    key: string | null
    index: number | null
    targetId: DocumentId | null
    loading: boolean
    fields: Array<{ path: string; label: string; type: string }>
    label: string
    done: string
    newPropertyOpen: boolean
    newPropertyName: string
    error: string
  } | null>(null)
  let checklistMigrationPage = $state<DocumentId | null>(null)
  let pendingChecklistFocus = $state<string | null>(null)
  let checklistDraft = $state<{
    key: string
    label: string
    creating: boolean
  } | null>(null)
  const ownedChecklistPages = new Set<DocumentId>()
  let tableDocValues = $state<Record<DocumentId, Record<string, unknown>>>({})
  let tableDocRedacted = $state<Record<DocumentId, boolean>>({})
  const tableDocSockets = new Map<DocumentId, DocumentSocket>()
  let tableCellEdit = $state<{
    rowRef: TableRowKey
    columnId: ColumnId
  } | null>(null)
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
  let tableRowSearch = $state<{
    query: string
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
  let isTemplatePage = $derived(
    snapshot.shape !== null && 'checklist' in snapshot.shape.sections,
  )
  let pageTitleValue = $derived(
    typeof pageProperties.title === 'string' ? pageProperties.title : '',
  )

  function checklistValueIsProperty(
    values: Record<string, unknown> | undefined,
    path: string,
  ): boolean {
    const properties = values?.properties
    if (
      properties &&
      typeof properties === 'object' &&
      !Array.isArray(properties)
    ) {
      if (
        propertyValueAtPath(properties as Record<string, unknown>, path) !==
        undefined
      ) {
        return true
      }
    }
    if (values && path in values) return false
    return true
  }

  function checklistEntryMapping(
    annotation: ReferenceAnnotation,
  ): ChecklistEntryMapping {
    const properties = annotation.properties
    if (properties && !Array.isArray(properties)) {
      return {
        label:
          typeof properties.label === 'string' ? properties.label : '',
        done: typeof properties.done === 'string' ? properties.done : '',
      }
    }
    return { label: 'label', done: 'done' }
  }

  function checklistEntryValue(
    values: Record<string, unknown> | undefined,
    path: string,
  ): unknown {
    if (!values || path === '') return undefined
    const properties = values.properties
    if (
      properties &&
      typeof properties === 'object' &&
      !Array.isArray(properties)
    ) {
      const value = propertyValueAtPath(
        properties as Record<string, unknown>,
        path,
      )
      if (value !== undefined) return value
    }
    return values[path]
  }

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
  let tableRowLinkOptions = $derived.by(() => {
    if (!tableRowSearch) return []
    const existing = new Set(tableConfig.rows.map((row) => row.$ref))
    const query = tableRowSearch.query.trim()
    const pages = sortedDocuments.filter(
      (document) =>
        document.id !== selectedId &&
        !existing.has(document.id) &&
        canReadReference(document.id),
    )
    if (query === '') {
      return pages.slice(0, 12).map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      }))
    }
    return pages
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
        score: fuzzyScore(pageTitle(document.id), query),
      }))
      .filter((option) => option.score !== null)
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0) ||
          left.title.localeCompare(right.title),
      )
      .slice(0, 12)
      .map(({ id, title }) => ({ id, title }))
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
    }> = [
      {
        id: 'workspace',
        label: workspaceTitle,
        ...(pageTree[0] ? { documents: folderDocuments(pageTree[0]) } : {}),
      },
    ]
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
    } else if (items.length === 1) {
      items.push({ id: 'pages', label: 'Pages' })
    }
    return items
  })
  let isAdmin = $derived(
    accessControl ? accessControl.isAdmin() : session?.role === 'admin',
  )
  let isGuest = $derived(publicMode && !session)

  function log(entry: LogEntry): void {
    logEntries = [entry, ...logEntries].slice(0, 200)
  }

  function showNotice(message: string): void {
    editorNotice = message
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => {
      editorNotice = ''
      noticeTimer = null
    }, 4000)
  }

  function requireOnline(action: string): boolean {
    if (
      networkOnline &&
      (typeof navigator === 'undefined' || navigator.onLine)
    ) {
      return true
    }
    showNotice(
      `${action} needs a connection. Other edits are saved on this device and will sync automatically.`,
    )
    return false
  }

  function requirePageWrite(): boolean {
    if (pageCanWrite) return true
    showNotice('You have read-only access to this page.')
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

  function copySectionLink(focusKey: string): void {
    focusedSectionKey = focusKey
    const folder = findFolderById(pageTree, selectedFolderId)
    const hash = routeHash(folderRouteKey(folder), selectedId, focusKey)
    applyRouteUrl(hash)
    restoreFocusKey(focusKey)
    void copyLinkHash(hash, 'Section link copied.')
  }

  function openPageFocus(focusKey: string): void {
    if (!selectedId || focusKey === '') return
    pushRoute(selectedId, selectedFolderId, focusKey)
    focusedSectionKey = focusKey
    restoreFocusKey(focusKey)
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

  async function loginOffline(): Promise<boolean> {    if (!localAuth) {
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

  interface DocumentMetaJson {
    id: string
    content_type: string
    folder: string | null
    parent: string | null
  }

  interface OfflineAccessSnapshot {
    userId: string
    role: string
    relations: AccessRelation[]
    documents: DocumentMetaJson[]
    savedAt: number
  }

  function documentMeta(
    id: string,
    properties?: Record<string, unknown>,
  ): DocumentMetaJson {
    return {
      id,
      content_type:
        typeof properties?.content_type === 'string'
          ? properties.content_type
          : '',
      folder:
        typeof properties?.folder === 'string' ? properties.folder : null,
      parent:
        typeof properties?.parent === 'string' ? properties.parent : null,
    }
  }

  const REDACTED_REFERENCE = '[Redacted]'
  const REDACTED_REASON = 'You do not have access to this document.'
  const CIRCULAR_REFERENCE = '[CIRCULAR REF]'
  const LINK_UNAVAILABLE = 'This link is not available.'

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
    try {
      return new WasmAccessControl(
        session?.role ?? (publicMode ? 'public' : 'member'),
        JSON.stringify(relations),
        JSON.stringify(accessDocumentMetas(source, extra)),
      )
    } catch {
      return null
    }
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
   * the WASM model. Selecting documents narrows this snapshot; with no
   * selection we keep every page that has already been cached.
   */
  function persistOfflineAccess(
    relations: AccessRelation[] = accessRelations,
  ): void {
    const subject = session?.user_id ?? (publicMode ? '*' : '')
    const keep = new Set<DocumentId>(offlineDocumentIds)
    if (keep.size === 0) {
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

  /**
   * When an offline set exists, only selected pages (and the ancestors needed
   * to resolve inheritance) are exposed while disconnected.
   */
  function offlineFilteredDocuments(
    cached: DocumentSummary[],
  ): DocumentSummary[] {
    if (offlineDocumentIds.length === 0) return cached
    const keep = new Set<DocumentId>(offlineDocumentIds)
    for (const id of [...keep]) addCachedAncestors(id, keep, cached)
    return cached.filter((document) => keep.has(document.id))
  }

  function toggleOfflineDocument(id: DocumentId): void {
    const next = offlineDocumentIds.includes(id)
      ? offlineDocumentIds.filter((item) => item !== id)
      : [...offlineDocumentIds, id]
    offlineDocumentIds = next
    cacheJson('offlineDocuments', next)
    persistOfflineAccess()
    if (next.includes(id) && networkOnline) {
      void prefetchOfflineDocuments([id])
    }
  }

  async function refreshOfflineStatus(): Promise<void> {
    const next = { ...offlineStatus }
    for (const id of offlineDocumentIds) {
      if (next[id] === 'caching') continue
      next[id] = (await hasCachedState(id)) ? 'cached' : 'idle'
    }
    offlineStatus = next
  }

  function collectReferenceIds(
    value: unknown,
    out: Set<DocumentId> = new Set(),
  ): Set<DocumentId> {
    if (Array.isArray(value)) {
      for (const item of value) collectReferenceIds(item, out)
      return out
    }
    if (!value || typeof value !== 'object') return out
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (
        (key === '$ref' || key === 'targetId') &&
        typeof item === 'string' &&
        item.trim() !== ''
      ) {
        const id = tryDocumentId(item.trim())
        if (id) out.add(id)
      } else {
        collectReferenceIds(item, out)
      }
    }
    return out
  }

  /**
   * Download the selected pages (and their direct references) into
   * IndexedDB. Sequential on purpose: a burst of full-state downloads would
   * compete with the editor's own socket.
   */
  async function prefetchOfflineDocuments(
    ids: DocumentId[] = offlineDocumentIds,
  ): Promise<void> {
    if (!networkOnline || ids.length === 0) return
    offlineBusy = true
    const queue = [...ids]
    const seen = new Set<DocumentId>()
    try {
      while (queue.length > 0 && seen.size < 250) {
        const id = queue.shift()!
        if (seen.has(id)) continue
        seen.add(id)
        offlineStatus = { ...offlineStatus, [id]: 'caching' }
        const socket = new DocumentSocket(id, { kind: 'stream' }, {
          onError: () => {
            offlineStatus = { ...offlineStatus, [id]: 'error' }
          },
        })
        try {
          socket.connect()
          await socket.waitForInitial(20_000)
          offlineStatus = { ...offlineStatus, [id]: 'cached' }
          const snapshot = await readCachedSnapshot(id)
          if (snapshot) {
            for (const ref of collectReferenceIds(snapshot)) {
              if (!seen.has(ref) && !queue.includes(ref)) queue.push(ref)
            }
          }
        } catch {
          offlineStatus = { ...offlineStatus, [id]: 'error' }
        } finally {
          socket.close()
        }
      }
      persistOfflineAccess()
    } finally {
      offlineBusy = false
    }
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
    showNotice(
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

  function canWriteFolderKey(key: string | null | undefined): boolean {
    if (isAdmin) return true
    if (!key) return false
    const control = createAccessControl()
    if (!control) return false
    try {
      return control.canWriteFolder(key)
    } catch {
      return false
    }
  }

  function filterReadableDocuments(
    source: DocumentSummary[],
  ): DocumentSummary[] {
    if (session?.role === 'admin') return source
    if (accessRelations.length === 0) return isGuest ? [] : source
    const control = createAccessControl(source)
    if (!control) return source
    return source.filter((document) => {
      try {
        return control.canReadDocument(
          JSON.stringify(documentMeta(document.id, document.properties)),
        )
      } catch {
        return true
      }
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

  function normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return value.map((item) =>
      typeof item === 'string' ? item : String(item ?? ''),
    )
  }

  function defaultPageSections(): PageSectionEntry[] {
    return [
      { id: newSectionId(), type: 'text', value: '' },
      { id: newSectionId(), type: 'checklist' },
    ]
  }

  function normalizeTableConfig(value: unknown): TableSectionConfig {
    const config: TableSectionConfig = { columns: [], rows: [], cells: {} }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return config
    }
    const record = value as Record<string, unknown>
    const columns = Array.isArray(record.columns) ? record.columns : []
    const columnIds = new Set<string>()
    for (const item of columns) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const column = item as Record<string, unknown>
      const id = typeof column.id === 'string' ? column.id.trim() : ''
      const name = typeof column.name === 'string' ? column.name.trim() : ''
      if (!isUuid(id) || columnIds.has(id)) continue
      columnIds.add(id)
      config.columns.push({
        id: id as ColumnId,
        name: name || 'Untitled',
        type:
          typeof column.type === 'string' && column.type.trim() !== ''
            ? column.type
            : 'string',
      })
    }
    const rows = Array.isArray(record.rows) ? record.rows : []
    const rowIds = new Set<string>()
    for (const item of rows) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      const ref = typeof row.$ref === 'string' ? row.$ref.trim() : ''
      if (!isTableRowKey(ref) || rowIds.has(ref)) continue
      rowIds.add(ref)
      config.rows.push({ $ref: ref })
    }
    const cells =
      record.cells && typeof record.cells === 'object' && !Array.isArray(record.cells)
        ? (record.cells as Record<string, unknown>)
        : {}
    for (const [key, item] of Object.entries(cells)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const cell = item as Record<string, unknown>
      const ref = typeof cell.$ref === 'string' ? cell.$ref.trim() : ''
      const path = typeof cell.path === 'string' ? cell.path.trim() : ''
      if (!isDocumentId(ref)) continue
      config.cells[key] = { $ref: ref, path }
    }
    return config
  }

  function normalizeViewSection(
    value: unknown,
  ): ViewSectionConfig | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined
    }
    const record = value as Record<string, unknown>
    const ref = typeof record.$ref === 'string' ? record.$ref.trim() : ''
    const section =
      record.section === 'checklist' || record.section === 'table'
        ? record.section
        : null
    if (!isDocumentId(ref) || section === null) return undefined
    return { $ref: ref, section }
  }

  function normalizePageSections(value: unknown): PageSectionEntry[] {
    if (!Array.isArray(value)) return defaultPageSections()
    const sections: PageSectionEntry[] = []
    const seenIds = new Set<string>()
    const seenTypes = new Set<PageSectionType>()
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const record = item as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      const type =
        typeof record.type === 'string' &&
        PAGE_SECTION_TYPES.includes(record.type as PageSectionType)
          ? (record.type as PageSectionType)
          : null
      if (!isSectionId(id) || type === null || seenIds.has(id)) continue
      if (type !== 'text' && type !== 'heading') {
        if (seenTypes.has(type)) continue
        seenTypes.add(type)
      }
      seenIds.add(id)
      const section: PageSectionEntry = { id, type }
      if (type === 'text' || type === 'heading') {
        section.value = typeof record.value === 'string' ? record.value : ''
        if (type === 'heading') {
          section.level =
            record.level === 1 || record.level === 3
              ? record.level
              : 2
        }
      } else if (type === 'table') {
        section.table = normalizeTableConfig(record.table)
      } else if (type === 'view') {
        section.view = normalizeViewSection(record.view)
      }
      sections.push(section)
    }
    return sections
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
    focusSectionTarget(target, direction)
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
      focusAdjacentPageSection(sectionId, direction)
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

  function normalizeBooleanArray(value: unknown, length: number): boolean[] {
    const values = Array.isArray(value) ? value.map((item) => item === true) : []
    while (values.length < length) values.push(false)
    return values.slice(0, length)
  }

  function normalizeIcon(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') return '📄'
    return Array.from(value.trim()).slice(0, 2).join('')
  }

  const PAGE_NAME_EMOJI =
    /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*/u

  function splitPageName(name: string): { icon: string; title: string } {
    const match = name.match(PAGE_NAME_EMOJI)
    if (!match) return { icon: '📄', title: name.trim() }
    return {
      icon: match[1] ?? '📄',
      title: name.slice(match[0].length),
    }
  }

  function pageNameWithIcon(name: string, icon: string): string {
    const title = splitPageName(name).title.trim()
    return `${normalizeIcon(icon)} ${title}`.trim()
  }

  function normalizeFolderIcon(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') return '📁'
    return Array.from(value.trim()).slice(0, 2).join('')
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

  function nestedPropertyPaths(
    value: unknown,
    prefix: string,
    seen: Set<string>,
  ): string[] {
    const entry = propertyEntry(value)
    if (
      entry.type !== 'dict' ||
      !entry.value ||
      typeof entry.value !== 'object' ||
      Array.isArray(entry.value)
    ) {
      return []
    }
    const paths: string[] = []
    for (const [key, child] of Object.entries(
      entry.value as Record<string, unknown>,
    )) {
      const path = `${prefix}.${key}`
      if (seen.has(path)) continue
      seen.add(path)
      paths.push(path)
      paths.push(...nestedPropertyPaths(child, path, seen))
    }
    return paths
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
    return paths.sort().map((path) => {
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

  function findFolderById(
    folders: ResolvedFolder[],
    id: string | null,
  ): ResolvedFolder | null {
    if (!id) return null
    for (const folder of folders) {
      if (folder.id === id) return folder
      const found = findFolderById(folder.children, id)
      if (found) return found
    }
    return null
  }

  function folderTrail(
    folders: ResolvedFolder[],
    id: string | null,
  ): ResolvedFolder[] {
    if (!id) return []
    for (const folder of folders) {
      if (folder.id === id) return [folder]
      const trail = folderTrail(folder.children, id)
      if (trail.length > 0) return [folder, ...trail]
    }
    return []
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

  function firstFolderWithFilter(
    folders: ResolvedFolder[],
  ): ResolvedFolder | null {    for (const folder of folders) {
      if (Object.keys(folder.filter).length > 0) return folder
      const found = firstFolderWithFilter(folder.children)
      if (found) return found
    }
    return null
  }

  function flattenFolders(folders: ResolvedFolder[]): ResolvedFolder[] {
    const result: ResolvedFolder[] = []
    for (const folder of folders) {
      result.push(folder)
      result.push(...flattenFolders(folder.children))
    }
    return result
  }

  function filterFoldersForSearch(
    folders: ResolvedFolder[],
    matched: Set<string>,
  ): ResolvedFolder[] {
    const result: ResolvedFolder[] = []
    for (const folder of folders) {
      const pages = folder.pages.filter((page) => matched.has(page.id))
      const children = filterFoldersForSearch(folder.children, matched)
      if (pages.length > 0 || children.length > 0) {
        result.push({ ...folder, pages, children })
      }
    }
    return result
  }

  function buildSidebarRows(
    folders: ResolvedFolder[],
    topLevel = true,
  ): SidebarRow[] {    const rows: SidebarRow[] = []
    if (topLevel && creatingFolderParentId === 'root') {
      rows.push({
        kind: 'new-folder',
        id: 'new-folder:root',
        depth: 0,
        parentId: 'root',
      })
    }
    for (const folder of folders) {
      rows.push({ kind: 'folder', id: folder.id, depth: folder.depth, folder })
      if (creatingFolderParentId === folder.id) {
        rows.push({
          kind: 'new-folder',
          id: `new-folder:${folder.id}`,
          depth: folder.depth + 1,
          parentId: folder.id,
        })
      }
      for (const page of folder.pages) {
        rows.push({
          kind: 'page',
          id: page.id,
          depth: folder.depth + 1,
          folderId: folder.id,
          page,
        })
      }
      rows.push(...buildSidebarRows(folder.children, false))
    }
    return rows
  }

  function focusOnMount(node: HTMLElement): void {
    node.focus()
  }

  function focusOnMountAfterLayout(node: HTMLElement): void {
    requestAnimationFrame(() => node.focus())
  }

  function floatChecklistEntryPanel(node: HTMLElement): {
    destroy(): void
  } {
    let frame = 0
    node.style.visibility = 'hidden'
    const update = () => {
      const editor = checklistEntryEditor
      if (!editor) return
      const block = node.closest('.checklist-block')
      const anchor =
        editor.mode === 'edit' && editor.key !== null
          ? document.querySelector<HTMLElement>(
              `[data-checklist-key="${CSS.escape(editor.key)}"]`,
            )
          : block?.querySelector<HTMLElement>('.add-row-actions')
      if (!anchor) return
      const anchorRect = anchor.getBoundingClientRect()
      const margin = 10
      const gap = 6
      const width = Math.min(
        anchorRect.width,
        window.innerWidth - margin * 2,
      )
      const height = Math.min(
        node.offsetHeight,
        window.innerHeight - margin * 2,
      )
      let left = anchorRect.left
      left = Math.max(
        margin,
        Math.min(left, window.innerWidth - width - margin),
      )
      let top = anchorRect.bottom + gap
      if (top + height > window.innerHeight - margin) {
        top = anchorRect.top - height - gap
      }
      top = Math.max(
        margin,
        Math.min(top, window.innerHeight - height - margin),
      )
      node.style.left = `${left}px`
      node.style.top = `${top}px`
      node.style.width = `${width}px`
      node.style.visibility = ''
    }
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        update()
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(node)
    schedule()
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    return {
      destroy() {
        if (frame !== 0) cancelAnimationFrame(frame)
        observer.disconnect()
        window.removeEventListener('scroll', schedule, true)
        window.removeEventListener('resize', schedule)
      },
    }
  }

  function floatAnchoredPanel(
    node: HTMLElement,
    anchorSelector: string,
  ): {
    update(next: string): void
    destroy(): void
  } {
    let frame = 0
    let selector = anchorSelector
    node.style.visibility = 'hidden'
    const update = () => {
      const anchor = document.querySelector<HTMLElement>(selector)
      if (!anchor) return
      const anchorRect = anchor.getBoundingClientRect()
      const margin = 10
      const gap = 6
      const height = Math.min(
        node.offsetHeight,
        window.innerHeight - margin * 2,
      )
      const width = Math.min(
        Math.max(node.offsetWidth, 300),
        window.innerWidth - margin * 2,
      )
      let left = anchorRect.left
      left = Math.max(
        margin,
        Math.min(left, window.innerWidth - width - margin),
      )
      let top = anchorRect.bottom + gap
      if (top + height > window.innerHeight - margin) {
        top = anchorRect.top - height - gap
      }
      top = Math.max(
        margin,
        Math.min(top, window.innerHeight - height - margin),
      )
      node.style.left = `${left}px`
      node.style.top = `${top}px`
      node.style.width = `${width}px`
      node.style.visibility = ''
    }
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        update()
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(node)
    schedule()
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    return {
      update(next: string) {
        selector = next
        schedule()
      },
      destroy() {
        if (frame !== 0) cancelAnimationFrame(frame)
        observer.disconnect()
        window.removeEventListener('scroll', schedule, true)
        window.removeEventListener('resize', schedule)
      },
    }
  }

  function shouldAbortRename(event: FocusEvent): boolean {
    const next = event.relatedTarget as HTMLElement | null
    return (
      !next ||
      (!next.closest('.folder-edit-row') && !next.closest('.block-title-edit'))
    )
  }

  function cloneTree(tree: IndexTree): IndexTree {
    return JSON.parse(JSON.stringify(tree)) as IndexTree
  }

  function treeStructureKey(nodes: IndexNode[]): string {
    return JSON.stringify(
      nodes.map((node) => ({
        filter: node.filter,
        children: treeStructureKey(node.children ?? []),
      })),
    )
  }

  function renameResolvedFolders(
    nodes: IndexNode[],
    folders: ResolvedFolder[],
  ): ResolvedFolder[] {
    return folders.map((folder, index) => {
      const node = nodes[index]
      if (!node) return folder
      return {
        ...folder,
        name: node.name,
        icon: normalizeFolderIcon(node.icon),
        children: renameResolvedFolders(node.children ?? [], folder.children),
      }
    })
  }

  function findParentNode(
    nodes: IndexNode[],
    path: string,
  ): { parentArray: IndexNode[]; index: number; node: IndexNode } | null {
    const parts = path.split('.').map(Number)
    const [head, ...rest] = parts
    if (!Number.isInteger(head) || head < 0 || head >= nodes.length) {
      return null
    }
    if (rest.length === 0) {
      return { parentArray: nodes, index: head, node: nodes[head] }
    }
    return findParentNode(nodes[head].children ?? [], rest.join('.'))
  }

  function findNodeAtPath(nodes: IndexNode[], path: string): IndexNode | null {
    return findParentNode(nodes, path)?.node ?? null
  }

  function removeNodeAtPath(nodes: IndexNode[], path: string): IndexNode | null {
    const found = findParentNode(nodes, path)
    if (!found) return null
    return found.parentArray.splice(found.index, 1)[0] ?? null
  }

  function collectFolderKeys(nodes: IndexNode[]): string[] {
    const keys: string[] = []
    for (const node of nodes) {
      const key = node.filter.folder
      if (typeof key === 'string' && key !== '') keys.push(key)
      keys.push(...collectFolderKeys(node.children ?? []))
    }
    return keys
  }

  function slugifyFolderName(name: string): string {
    return (
      name
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'folder'
    )
  }

  function nextFolderKey(
    parentFilter: Record<string, string>,
    name: string,
    tree: IndexTree,
  ): string {
    const parentKey =
      typeof parentFilter.folder === 'string' ? parentFilter.folder.trim() : ''
    const base = parentKey
      ? `${parentKey}/${slugifyFolderName(name)}`
      : slugifyFolderName(name)
    const used = new Set(collectFolderKeys(tree.nodes))
    let key = base
    let suffix = 2
    while (used.has(key)) {
      key = `${base}-${suffix}`
      suffix += 1
    }
    return key
  }

  function findFolderByFilterKey(
    folders: ResolvedFolder[],
    key: string,
  ): ResolvedFolder | null {
    for (const folder of flattenFolders(folders)) {
      if (folder.filter.folder === key) return folder
    }
    return null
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
    const wrapper = document.querySelector<HTMLElement>(
      `[data-focus-key="${CSS.escape(key)}"]`,
    )
    if (!wrapper) return null
    return wrapper.querySelector<HTMLElement>('.rich-text-content') ?? wrapper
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

  function restoreFocusKey(key: string | null, attempt = 0): void {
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
    flashTarget(element.closest<HTMLElement>('[data-focus-key]') ?? element)
    if (document.activeElement === element) return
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

  function handleSectionFocusIn(event: FocusEvent): void {
    const key = focusKeyFromTarget(event.target)
    if (key !== null) focusedSectionKey = key
  }

  function handleSectionFocusOut(event: FocusEvent): void {
    if (keepsSectionFocus(event.relatedTarget)) return
    window.setTimeout(() => {
      if (Date.now() < suppressFocusClearUntil) return
      if (!keepsSectionFocus(document.activeElement)) {
        focusedSectionKey = null
      }
    }, 0)
  }

  async function applyRoute(route: AppRoute | null): Promise<boolean> {
    if (!route) return false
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
    const route = parseRoute(hash)
    if (!route) {
      const fallback = currentRouteHash()
      window.history.replaceState(null, '', fallback)
      lastAppliedHash = fallback
      cacheRoute(fallback)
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
      cacheRoute(nextHash)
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
    if (!initialRouteDone || routeApplying) return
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

  let workspaceCacheTimer: ReturnType<typeof setTimeout> | null = null
  $effect(() => {
    const cachedDocuments = documents
    const cachedTitles = pageTitles
    const cachedTree = indexReady ? indexTree : null
    const cachedIndexId = indexId
    const cachedIndexTitle = indexTitle
    if (workspaceCacheTimer) clearTimeout(workspaceCacheTimer)
    workspaceCacheTimer = setTimeout(() => {
      workspaceCacheTimer = null
      cacheJson('documents', cachedDocuments)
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
    let hash = 0
    for (let index = 0; index < id.length; index += 1) {
      hash = (hash * 31 + id.charCodeAt(index)) >>> 0
    }
    return {
      ...(session?.user_id ? { id: session.user_id } : {}),
      name: username || `User ${id.slice(0, 6)}`,
      color: COLLAB_COLORS[hash % COLLAB_COLORS.length]!,
    }
  }

  function displayUsername(): string {
    return collaborationIdentity().name
  }

  function refreshAwarenessUsers(awareness: Awareness): void {
    const seen = new Set<string>()
    const users: Array<{
      clientId: number
      id?: UserId
      name: string
      color: string
    }> = []
    for (const [clientId, state] of awareness.getStates()) {
      if (clientId === awareness.clientID) continue
      const user = state.user as
        | { id?: unknown; name?: unknown; color?: unknown }
        | undefined
      const name =
        typeof user?.name === 'string' ? user.name.trim() : ''
      if (name === '') continue
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      users.push({
        clientId,
        ...(tryUserId(user?.id) ? { id: tryUserId(user?.id)! } : {}),
        name,
        color:
          typeof user?.color === 'string'
            ? user.color
            : COLLAB_COLORS[0]!,
      })
    }
    awarenessUsers = users
      .sort((left, right) => left.name.localeCompare(right.name))
      .slice(0, 8)
  }

  function activityName(person: ActivityPerson | null | undefined): string {
    if (!person) return 'Unknown'
    if (person.id === '*') return 'Guest'
    return person.username?.trim() || `User ${person.id.slice(0, 6)}`
  }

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
    awarenessUsers = []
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
    collabUser = user
    collabDoc = doc
    collabAwareness = awareness
    refreshAwarenessUsers(awareness)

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
    sectionDrafts = {}
    headingDrafts = {}
    propertyDrafts = {}
    editingProperty = null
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
    crdt = null
    initialLoaded = false
    snapshot = { shape: null, sections: {}, properties: {}, page_sections: null }
    watchedSections = {}
    deltaCount = 0
    documentEventCount = 0
    sectionEventCount = 0
    editorError = ''
    editorNotice = ''
    rawSnapshot = ''
    showRawSnapshot = false
    titleDraft = ''
    titleEditing = false
    if (selectedId !== id) focusedSectionKey = null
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
    if (!titleEditing) titleDraft = nextTitle

    if (selectedId) {
      const sidebarTitle = nextTitle.trim() || '📄 Untitled'
      if (pageTitles[selectedId] !== sidebarTitle) {
        pageTitles = { ...pageTitles, [selectedId]: sidebarTitle }
      }
    }

    if (!snapshot.shape) {
      selectedSection = ''
      valueDraft = ''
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
      valueDraft = ''
      return
    }
    const type = snapshot.shape.sections[selectedSection]
    const value = snapshot.sections[selectedSection]
    if (value === undefined) {
      valueDraft =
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
      valueDraft = JSON.stringify(value)
      rawJson = value.sections !== undefined
      return
    }
    if (typeof value === 'string') {
      valueDraft = value
      return
    }
    valueDraft = JSON.stringify(value, null, 2)
    rawJson = true
  }

  function selectSection(name: string): void {
    selectedSection = name
    resetDraft()
  }

  function buildValueJson(type: SectionType): string {
    if (rawJson) return valueDraft
    switch (type) {
      case 'string':
      case 'date':
      case 'datetime_tz':
        return JSON.stringify(valueDraft)
      case 'number': {
        const text = valueDraft.trim()
        const number = Number(text)
        if (text === '' || !Number.isFinite(number)) {
          throw new Error('Enter a finite number')
        }
        return JSON.stringify(number)
      }
      case 'boolean':
        return valueDraft === 'true' ? 'true' : 'false'
      case 'array':
        return JSON.stringify(JSON.parse(valueDraft))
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
        return JSON.stringify(JSON.parse(valueDraft))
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
    if (selectedId) {
      pageTitles = { ...pageTitles, [selectedId]: titleDraft.trim() || '📄 Untitled' }
    }
    if (titleDraft === pageTitleValue) return
    void savePageProperties({ title: titleDraft })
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

  function fitEmojiPicker(x: number, y: number): { x: number; y: number } {
    const maxX = window.innerWidth - EMOJI_PICKER_WIDTH - EMOJI_PICKER_MARGIN
    const maxY = window.innerHeight - EMOJI_PICKER_HEIGHT - EMOJI_PICKER_MARGIN
    return {
      x: Math.max(EMOJI_PICKER_MARGIN, Math.min(x, maxX)),
      y: Math.max(EMOJI_PICKER_MARGIN, Math.min(y, maxY)),
    }
  }

  function openEmojiPickerAt(
    x: number,
    y: number,
    target: EmojiTarget,
  ): void {
    const position = fitEmojiPicker(x, y)
    emojiPicker = { ...position, target }
  }

  function openEmojiPickerFor(
    anchor: HTMLElement,
    target: EmojiTarget,
  ): void {
    const rect = anchor.getBoundingClientRect()
    openEmojiPickerAt(rect.left, rect.bottom + 8, target)
  }

  function openPageIconPicker(event: MouseEvent): void {
    if (!selectedId) return
    openEmojiPickerFor(event.currentTarget as HTMLElement, {
      kind: 'page',
      pageId: selectedId,
    })
  }

  function openFolderIconPicker(event: Event, folderId: string): void {
    openEmojiPickerFor(event.currentTarget as HTMLElement, {
      kind: 'folder',
      folderId,
    })
  }

  async function setPageIcon(id: DocumentId, emoji: string): Promise<void> {
    const next = pageNameWithIcon(pageTitles[id] ?? '📄 Untitled', emoji)
    if (id === selectedId && crdt) {
      titleDraft = next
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
    const tree = cloneTree(indexTree)
    const node = findNodeAtPath(tree.nodes, folderId)
    if (!node || node.icon === emoji) return
    node.icon = emoji
    await saveTree(tree)
  }

  async function chooseEmoji(emoji: string): Promise<void> {
    const picker = emojiPicker
    emojiPicker = null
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
      showNotice('You have read-only access to this checklist.')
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

  function checklistEntryPathIsProperty(
    item: ChecklistItemState,
    path: string,
  ): boolean {
    return checklistValueIsProperty(item.values, path)
  }

  function checklistPropertyValue(
    item: ChecklistItemState,
    path: string,
    value: unknown,
  ): unknown {
    const properties = item.values?.properties
    if (
      !properties ||
      typeof properties !== 'object' ||
      Array.isArray(properties)
    ) {
      return value
    }
    const segments = path.split('.').filter((segment) => segment !== '')
    if (segments.length !== 1) return value
    const existing = (properties as Record<string, unknown>)[segments[0]!]
    if (
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      'type' in existing
    ) {
      return {
        ...(existing as Record<string, unknown>),
        value,
      }
    }
    return value
  }

  async function updateChecklistValue(
    item: ChecklistItemState,
    path: string,
    value: unknown,
  ): Promise<void> {
    if (path === '') return
    if (!checklistItemCanWrite(item)) {
      showNotice('You have read-only access to this checklist item.')
      return
    }
    const isProperty = checklistEntryPathIsProperty(item, path)
    const next = isProperty
      ? checklistPropertyValue(item, path, value)
      : value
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
        return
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
    } catch (error) {
      editorError = errorText(error)
    }
  }

  function addChecklistItem(): void {
    if (!requirePageWrite()) return
    if (!checklistSourceCanWrite()) {
      showNotice('You have read-only access to this checklist.')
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
        await updateLinkedChecklistArray([
          ...linkedChecklistAnnotations,
          reference,
        ])
      } else {
        const items = [
          ...checklistRefs.map((item) => item.annotation),
          reference,
        ]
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

  function openNewChecklistEntryEditor(): void {
    if (!checklistSourceCanWrite()) {
      showNotice('You have read-only access to this checklist.')
      return
    }
    checklistEntryEditor = {
      mode: 'new',
      key: null,
      index: null,
      targetId: null,
      loading: false,
      fields: [],
      label: '',
      done: '',
      newPropertyOpen: false,
      newPropertyName: '',
      error: '',
    }
  }

  function openEditChecklistEntryEditor(item: ChecklistItemState): void {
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
      editor.done === ''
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
      if (editor.mode === 'edit' && editor.index !== null) {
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
      } else {
        if (checklistSourceId) {
          await updateLinkedChecklistArray([
            ...linkedChecklistAnnotations,
            annotation,
          ])
        } else {
          applySectionValues([
            [
              'checklist',
              [...checklistRefs.map((entry) => entry.annotation), annotation],
            ],
          ])
        }
        pendingChecklistFocus = editor.targetId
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
    await updateChecklistValue(item, item.mapping.label, next)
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

  function withChecklistEntryMapping(
    annotation: ReferenceAnnotation,
  ): ReferenceAnnotation {
    if (annotation.section !== undefined) return annotation
    if (annotation.properties && !Array.isArray(annotation.properties)) {
      return annotation
    }
    return {
      $ref: annotation.$ref,
      properties: { label: 'label', done: 'done' },
    }
  }

  function tableColumnType(value: string): PropertyType {
    return (PROPERTY_TYPES as readonly string[]).includes(value)
      ? (value as PropertyType)
      : 'string'
  }

  function defaultTablePropertyValue(type: string): unknown {
    const value = tableColumnType(type)
    if (value === 'list') return { type: value, item_type: 'string', value: [] }
    if (value === 'dict') return { type: value, value: {} }
    if (value === 'integer' || value === 'float') {
      return { type: value, value: 0 }
    }
    if (value === 'reference' || value === 'user' || value === 'coordinates') {
      return { type: value, value: null }
    }
    return { type: value, value: '' }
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

  function tableCellKey(rowRef: TableRowKey, columnId: ColumnId): string {
    return `${rowRef}|${columnId}`
  }

  function tableCellConfig(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): TableCellConfig | null {
    return tableConfig.cells[tableCellKey(rowRef, column.id)] ?? null
  }

  function tableCellSourceId(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): DocumentId | null {
    return tableCellConfig(rowRef, column)?.$ref ?? null
  }

  function tableCellValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown {
    const cell = tableCellConfig(rowRef, column)
    if (!cell) return undefined
    if (cell.path === '' || cell.path === 'title') {
      return { type: 'reference', value: { $ref: cell.$ref } }
    }
    return propertyValueAtPath(tableDocValues[cell.$ref] ?? {}, cell.path)
  }

  function viewTableCellValue(
    config: TableSectionConfig,
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown {
    const cell = config.cells[tableCellKey(rowRef, column.id)]
    if (!cell) return undefined
    if (cell.path === '' || cell.path === 'title') {
      return { type: 'reference', value: { $ref: cell.$ref } }
    }
    return propertyValueAtPath(tableDocValues[cell.$ref] ?? {}, cell.path)
  }

  function tableCellEditorValue(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): unknown {
    const value = tableCellValue(rowRef, column)
    return value === undefined
      ? defaultTablePropertyValue(column.type)
      : value
  }

  function tableCellCanWrite(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): boolean {
    const source = tableCellSourceId(rowRef, column)
    return source !== null && canWriteReference(source)
  }

  function startTableCellEdit(
    rowRef: TableRowKey,
    column: TableColumnConfig,
  ): void {
    if (!requirePageWrite()) return
    const cell = tableCellConfig(rowRef, column)
    if (!cell) {
      openTableCellSetup(rowRef, column)
      return
    }
    if (cell.path === '' || cell.path === 'title') {
      return
    }
    if (!tableCellCanWrite(rowRef, column)) {
      showNotice('You do not have write access to that document.')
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

  function finishTableCellEdit(): void {
    tableCellEdit = null
  }

  function focusAdjacentTableCell(
    rowRef: string,
    column: TableColumnConfig,
    direction: -1 | 1,
  ): void {
    const rowIndex = tableConfig.rows.findIndex(
      (row) => row.$ref === rowRef,
    )
    const targetRow = tableConfig.rows[rowIndex + direction]
    if (!targetRow) {
      finishTableCellEdit()
      focusAdjacentPageSection('table', direction)
      return
    }
    finishTableCellEdit()
    const element = document.querySelector<HTMLElement>(
      `[data-table-cell="${CSS.escape(
        tableCellKey(targetRow.$ref, column.id),
      )}"]`,
    )
    if (!element) return
    scrollToTarget(element)
    element.focus()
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
    if (!canWriteReference(cell.$ref)) {
      showNotice('You do not have write access to that document.')
      return
    }
    const existing = tableDocValues[cell.$ref]?.[cell.path]
    const existingIsTyped =
      !!existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      'type' in existing
    const scalar = propertyEntry(value).value
    const next =
      cell.path === 'title'
        ? typeof scalar === 'string'
          ? scalar
          : String(scalar ?? '')
        : existing !== undefined && !existingIsTyped
          ? scalar
          : value
    try {
      await withDocumentSocket(
        cell.$ref,
        (document, socket) => {
          const update = document.setProperty(
            cell.path,
            JSON.stringify(next),
          )
          if (update.length > 0) socket.sendUpdate(update)
        },
        'properties',
      )
      tableDocValues = {
        ...tableDocValues,
        [cell.$ref]: {
          ...(tableDocValues[cell.$ref] ?? {}),
          [cell.path]: next,
        },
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
      if (tableDocSockets.has(id)) continue
      if (!canReadReference(id, selectedId ?? undefined)) {
        tableDocRedacted = { ...tableDocRedacted, [id]: true }
        continue
      }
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
      const sections = normalizePageSections(snapshot.page_sections)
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
      return normalizePageSections(parseSnapshot(document).page_sections)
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
  ): Promise<DocumentId> {
    const document = await workspace.createDocument({
      content_type: PAGE_CONTENT_TYPE,
      ...(parentId ? { parent: parentId } : {}),
    })
    await withDocumentSocket(
      document.id,
      (tableDocument, tableSocket) => {
        const titleUpdate = tableDocument.setProperty(
          'title',
          JSON.stringify(''),
        )
        if (titleUpdate.length > 0) tableSocket.sendUpdate(titleUpdate)
        const createdUpdate = tableDocument.setProperty(
          'table_created',
          JSON.stringify(true),
        )
        if (createdUpdate.length > 0) tableSocket.sendUpdate(createdUpdate)
      },
      'properties',
    )
    ownedTablePages.add(document.id)
    documents = [
      {
        ...document,
        properties: {
          ...document.properties,
          title: '',
          table_created: true,
        },
      },
      ...documents.filter((entry) => entry.id !== document.id),
    ]
    pageTitles = { ...pageTitles, [document.id]: '' }
    return document.id
  }

  async function createTableRowPage(): Promise<void> {
    const setup = tableCellSetup
    if (!setup || !isLocalTableRow(setup.rowRef)) return
    if (!requireOnline('Creating a row page')) return
    setup.error = ''
    try {
      const id = await createTableRowDocument(selectedId ?? undefined)
      const sourceRef = setup.rowRef
      const rows: TableRowConfig[] = tableConfig.rows.map((row) =>
        row.$ref === sourceRef ? { $ref: id } : row,
      )
      const cells: TableSectionConfig['cells'] = {}
      for (const [key, cell] of Object.entries(tableConfig.cells)) {
        const separator = key.indexOf('|')
        const rowRef = separator >= 0 ? key.slice(0, separator) : key
        const suffix = separator >= 0 ? key.slice(separator) : ''
        cells[rowRef === sourceRef ? `${id}${suffix}` : key] = cell
      }
      const saved = await saveTableConfig({ ...tableConfig, rows, cells })
      if (!saved) {
        setup.error = 'Could not create the page.'
        return
      }
      if (tableCellSetup !== setup) return
      setup.rowRef = id
      setup.anchor = `[data-table-cell="${CSS.escape(
        tableCellKey(id, setup.columnId),
      )}"]`
      setup.docId = id
      await loadTableCellFields(id)
    } catch (error) {
      setup.error = errorText(error)
    }
  }

  function addTableRow(): void {
    if (!requirePageWrite()) return
    if (!tableSection) return
    const rowRef = newLocalRowId()
    void saveTableConfig({
      ...tableConfig,
      rows: [...tableConfig.rows, { $ref: rowRef }],
    })
    tableRowSearch = null
  }

  function openTableRowSearch(): void {
    if (!requirePageWrite()) return
    tableRowSearch = { query: '' }
    void tick().then(() => {
      document
        .querySelector<HTMLInputElement>('.table-row-link-input')
        ?.focus()
    })
  }

  function closeTableRowSearch(): void {
    tableRowSearch = null
  }

  function linkTableRow(id: DocumentId): void {
    if (id === '') return
    if (tableConfig.rows.some((row) => row.$ref === id)) {
      closeTableRowSearch()
      return
    }
    void saveTableConfig({
      ...tableConfig,
      rows: [...tableConfig.rows, { $ref: id }],
    })
    closeTableRowSearch()
  }

  async function removeTableRow(row: TableRowConfig): Promise<void> {
    if (!requirePageWrite()) return
    const cells = Object.fromEntries(
      Object.entries(tableConfig.cells).filter(
        ([key]) => !key.startsWith(`${row.$ref}|`),
      ),
    )
    await saveTableConfig({
      ...tableConfig,
      rows: tableConfig.rows.filter((entry) => entry.$ref !== row.$ref),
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
    if (!editor?.columnId) return
    const columnId = editor.columnId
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
      showNotice('You have read-only access to this checklist.')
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

  function reorderChecklist(
    sourceKey: string,
    targetKey: string,
    after: boolean,
  ): void {
    if (!checklistSourceCanWrite()) {
      showNotice('You have read-only access to this checklist.')
      return
    }
    if (checklistSourceId) {
      const sourceIndex = linkedChecklistAnnotations.findIndex(
        (annotation) => `linked:${annotation.$ref}` === sourceKey,
      )
      const targetIndex = linkedChecklistAnnotations.findIndex(
        (annotation) => `linked:${annotation.$ref}` === targetKey,
      )
      if (
        sourceIndex < 0 ||
        targetIndex < 0 ||
        sourceIndex === targetIndex
      ) {
        return
      }
      const items = [...linkedChecklistAnnotations]
      const [moved] = items.splice(sourceIndex, 1)
      if (!moved) return
      let insertIndex = after ? targetIndex + 1 : targetIndex
      if (sourceIndex < insertIndex) insertIndex -= 1
      items.splice(insertIndex, 0, moved)
      void updateLinkedChecklistArray(items)
      return
    }
    const sourceIndex = checklistRefs.findIndex(
      (item) => item.key === sourceKey,
    )
    const targetIndex = checklistRefs.findIndex(
      (item) => item.key === targetKey,
    )
    if (
      sourceIndex < 0 ||
      targetIndex < 0 ||
      sourceIndex === targetIndex
    ) {
      return
    }
    const items = checklistRefs.map((item) => item.annotation)
    const [moved] = items.splice(sourceIndex, 1)
    if (!moved) return
    let insertIndex = after ? targetIndex + 1 : targetIndex
    if (sourceIndex < insertIndex) insertIndex -= 1
    items.splice(insertIndex, 0, moved)
    applySectionValues([['checklist', items]])
  }

  function beginChecklistDrag(event: DragEvent, key: string): void {
    if (!checklistSourceCanWrite()) return
    checklistDragKey = key
    checklistDrop = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', key)
    }
  }

  function endChecklistDrag(): void {
    checklistDragKey = null
    checklistDrop = null
  }

  function dragOverChecklistRow(event: DragEvent, key: string): void {
    if (!checklistDragKey || checklistDragKey === key) return
    event.preventDefault()
    const row = event.currentTarget as HTMLElement
    const rect = row.getBoundingClientRect()
    checklistDrop = {
      key,
      after: event.clientY > rect.top + rect.height / 2,
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropChecklistRow(event: DragEvent, key: string): void {
    if (!checklistDragKey) return
    event.preventDefault()
    const sourceKey = checklistDragKey
    const drop = checklistDrop
    endChecklistDrag()
    reorderChecklist(
      sourceKey,
      key,
      drop?.key === key ? drop.after : false,
    )
  }

  async function moveChecklistItem(
    key: string,
    offset: number,
  ): Promise<void> {
    const index = checklistRefs.findIndex((item) => item.key === key)
    const target = index + offset
    if (index < 0 || target < 0 || target >= checklistRefs.length) return
    const targetId = checklistRefs[index].annotation.$ref
    const items = checklistRefs.map((item) => item.annotation)
    const [moved] = items.splice(index, 1)
    if (!moved) return
    items.splice(target, 0, moved)
    applySectionValues([['checklist', items]])
    await tick()
    const handle = document.querySelector<HTMLElement>(
      `[data-checklist-handle="${CSS.escape(targetId)}"]`,
    )
    handle?.focus()
  }

  function handleChecklistHandleKeydown(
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
        if (JSON.stringify(current[key]) === JSON.stringify(value)) continue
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
    return writePageProperties({
      ...pageProperties,
      ...properties,
    })
  }

  function beginPropertyRowEdit(event: MouseEvent, name: string): void {
    if (!pageCanWrite || editingProperty === name) return
    const target = event.target as HTMLElement | null
    if (target?.closest('a, button, input, select, textarea')) return
    void startPropertyEdit(name)
  }

  async function startPropertyEdit(name: string): Promise<void> {
    if (!pageCanWrite) return
    editingProperty = name
    await tick()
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
    editingProperty = null
  }

  function referenceIdOf(value: unknown): string {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
    const entry = propertyEntry(value)
    const reference = entry.value as { $ref?: unknown } | null
    const id = reference?.$ref
    return typeof id === 'string' ? id : ''
  }

  function propertyEntry(value: unknown): {
    type: PropertyType
    value: unknown
    itemType: ListItemType
  } {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      if (
        typeof record.type === 'string' &&
        (PROPERTY_TYPES as readonly string[]).includes(record.type)
      ) {
        const itemType =
          typeof record.item_type === 'string' &&
          (LIST_ITEM_TYPES as readonly string[]).includes(record.item_type)
            ? (record.item_type as ListItemType)
            : 'string'
        return {
          type: record.type as PropertyType,
          value: record.value,
          itemType,
        }
      }
    }
    return { type: 'string', value, itemType: 'string' }
  }

  function propertyInputValue(value: unknown): string {
    const entry = propertyEntry(value)
    if (entry.type === 'reference') {
      const reference = entry.value as { $ref?: unknown } | null
      return typeof reference?.$ref === 'string' ? reference.$ref : ''
    }
    if (entry.type === 'user') {
      const user = entry.value as { $user?: unknown } | null
      return typeof user?.$user === 'string' ? user.$user : ''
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

  function propertyValueAtPath(
    properties: Record<string, unknown>,
    path: string,
  ): unknown {
    const segments = path.split('.').filter((segment) => segment !== '')
    if (segments.length === 0) return undefined
    let current: unknown = properties
    for (const segment of segments) {
      const value = propertyEntry(current).value
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return undefined
      }
      current = (value as Record<string, unknown>)[segment]
    }
    return current
  }

  function propertyPathLabel(
    properties: Record<string, unknown>,
    path: string,
  ): string {
    return propertyReferenceLabel(propertyValueAtPath(properties, path))
  }

  function propertyReferenceLabel(value: unknown): string {
    const entry = propertyEntry(value)
    if (entry.type === 'reference') {
      const reference = entry.value as { $ref?: unknown } | null
      const ref = tryDocumentId(reference?.$ref)
      return ref
        ? pageTitle(ref)
        : ''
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

  function parsePropertyValue(type: PropertyType, raw: string): unknown {
    const text = raw.trim()
    if (type === 'string') return raw
    if (type === 'url') {
      if (text === '') return ''
      let url: URL
      try {
        url = new URL(text)
      } catch {
        throw new Error('Enter a valid URL')
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('URL must start with http:// or https://')
      }
      return url.toString()
    }
    if (type === 'reference') {
      if (text === '') return null
      return { $ref: text }
    }
    if (type === 'user') {
      if (text === '') return null
      return { $user: text }
    }
    if (type === 'date') {
      if (text === '') return ''
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        throw new Error('Enter a date as YYYY-MM-DD')
      }
      const parsed = new Date(`${text}T00:00:00Z`)
      if (Number.isNaN(parsed.getTime())) {
        throw new Error('Enter a valid date')
      }
      return text
    }
    if (type === 'list') {
      if (text === '') return []
      const parsed = JSON.parse(text) as unknown
      if (!Array.isArray(parsed)) throw new Error('Enter a JSON list')
      return parsed
    }
    if (type === 'dict') {
      if (text === '') return {}
      const parsed = JSON.parse(text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Enter a JSON object')
      }
      return parsed
    }
    if (type === 'coordinates') {
      if (text === '') return null
      const [lat, lng, ...rest] = text.split(',').map((part) => part.trim())
      if (rest.length > 0 || lat === undefined || lng === undefined) {
        throw new Error('Enter coordinates as "lat, lng"')
      }
      const latitude = Number(lat)
      const longitude = Number(lng)
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        throw new Error('Enter numeric coordinates')
      }
      if (latitude < -90 || latitude > 90) {
        throw new Error('Latitude must be between -90 and 90')
      }
      if (longitude < -180 || longitude > 180) {
        throw new Error('Longitude must be between -180 and 180')
      }
      return { lat: latitude, lng: longitude }
    }
    if (text === '') return null
    const number = Number(text)
    if (!Number.isFinite(number)) {
      throw new Error('Enter a number')
    }
    if (type === 'integer' && !Number.isInteger(number)) {
      throw new Error('Enter a whole number')
    }
    return number
  }

  function propertyValueFor(name: string, type: PropertyType): unknown {
    const raw =
      propertyDrafts[name] ?? propertyInputValue(pageProperties[name])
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

  async function savePropertyValue(name: string): Promise<void> {
    try {
      const entry = propertyEntry(pageProperties[name])
      const value = propertyValueFor(name, entry.type)
      const saved = await savePageProperties({ [name]: value })
      if (!saved) return
      const drafts = { ...propertyDrafts }
      delete drafts[name]
      propertyDrafts = drafts
    } catch (error) {
      showNotice(errorText(error))
    }
  }

  function schedulePropertyValue(name: string, value: string): void {
    propertyDrafts = { ...propertyDrafts, [name]: value }
  }

  async function changePropertyType(
    name: string,
    type: PropertyType,
    event: Event,
  ): Promise<void> {
    if (name === 'title') return
    try {
      const value = propertyValueFor(name, type)
      if (!(await savePageProperties({ [name]: value }))) return
      const drafts = { ...propertyDrafts }
      delete drafts[name]
      propertyDrafts = drafts
    } catch (error) {
      const current = propertyEntry(pageProperties[name])
      ;(event.currentTarget as HTMLSelectElement).value = current.type
      showNotice(errorText(error))
    }
  }

  async function addPageProperty(): Promise<void> {
    const name = newPropertyName.trim()
    if (name === '') return
    if (INTERNAL_PROPERTY_KEYS.has(name)) {
      showNotice('That property name is reserved.')
      return
    }
    if (name in pageProperties) {
      showNotice('That property already exists.')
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
      newPropertyType = 'string'
    } catch (error) {
      showNotice(errorText(error))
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
        const drafts = { ...propertyDrafts }
        delete drafts[name]
        propertyDrafts = drafts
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

  function initializePageSections(
    sections: PageSectionEntry[],
  ): Promise<boolean> {
    return applyPageSectionUpdate((document) =>
      document.setPageSections(JSON.stringify(sections)),
    )
  }

  function startNewSectionAfter(afterKey: PageSectionKey): void {
    if (!requirePageWrite()) return
    newSectionAfterKey = afterKey
    newSectionDraft = ''
    newSectionMenuIndex = 0
  }

  function cancelNewSection(): void {
    newSectionAfterKey = null
    newSectionDraft = ''
    newSectionMenuIndex = 0
  }

  function availableNewSectionCommands() {
    const draft = newSectionDraft.trim()
    if (!draft.startsWith('/')) return []
    const query = draft.slice(1).trim().toLowerCase()
    const hasTable = pageSections.some((section) => section.type === 'table')
    return NEW_SECTION_COMMANDS.filter((command) => {
      if (command.command === 'table' && hasTable) return false
      if (query === '') return true
      return `${command.label} ${command.aliases}`
        .toLowerCase()
        .includes(query)
    })
  }

  async function insertBuiltInBlockAfter(
    commandId: NewSectionCommandId,
    afterKey: PageSectionKey,
  ): Promise<void> {
    const command = NEW_SECTION_COMMANDS.find(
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
        showNotice('This page already has a view.')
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
      showNotice(`${command.label} already exists.`)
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
            table: { columns: [], rows: [], cells: {} },
          }
        : { id: sectionId, type: command.type },
    )
  }

  function chooseNewSectionCommand(commandId: NewSectionCommandId): void {
    const afterKey = newSectionAfterKey
    cancelNewSection()
    if (!afterKey) return
    void insertBuiltInBlockAfter(commandId, afterKey)
  }

  async function commitNewSection(): Promise<void> {
    const afterKey = newSectionAfterKey
    if (!afterKey) return
    const draft = newSectionDraft.trim()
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
    if (newSectionDraft.trim().startsWith('/')) {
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

  function referenceValueKey(
    id: string,
    section: string | null,
    property: string | null = null,
  ): string {
    return `${id}|${section ?? ''}|${property ?? ''}`
  }

  function referenceDisplayValue(value: unknown): string {
    if (value === undefined || value === null) return ''
    if (typeof value === 'string') return richTextToPlainText(value)
    if (typeof value === 'object') return JSON.stringify(value)
    return String(value)
  }

  function nestedReferences(value: unknown): PageReference[] {
    if (typeof value !== 'string' || !value.includes('data-doc-ref')) {
      return []
    }
    const container = document.createElement('div')
    container.innerHTML = value
    const references: PageReference[] = []
    const seen = new Set<string>()
    for (const element of container.querySelectorAll('[data-doc-ref]')) {
      const id = element.getAttribute('data-doc-ref') ?? ''
      if (!isDocumentId(id)) continue
      const section = element.getAttribute('data-doc-section') || null
      const property = element.getAttribute('data-doc-property') || null
      const key = referenceValueKey(id, section, property)
      if (seen.has(key)) continue
      seen.add(key)
      references.push({ id, section, property })
    }
    return references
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
    const targetSection = reference.property
      ? 'properties'
      : (reference.section ?? 'title')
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
    for (const references of Object.values(richTextReferences)) {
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
    sectionDrafts = { ...sectionDrafts, [id]: html }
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

  function saveSection(id: string, html: string): void {
    const timer = sectionSaveTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      sectionSaveTimers.delete(id)
    }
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
    if (saved && headingDrafts[id] === value) {
      const next = { ...headingDrafts }
      delete next[id]
      headingDrafts = next
    }
  }

  function scheduleHeadingSave(id: string, value: string): void {
    headingDrafts = { ...headingDrafts, [id]: value }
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
    const drafts = { ...sectionDrafts }
    delete drafts[section.id]
    sectionDrafts = drafts
    const headingDraftsNext = { ...headingDrafts }
    delete headingDraftsNext[section.id]
    headingDrafts = headingDraftsNext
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
      tableRowSearch = null
      stopTableSubscriptions()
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
    if (!event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    void movePageSection(key, event.key === 'ArrowUp' ? -1 : 1)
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

  function referenceSections(value: ReferenceAnnotation): string[] {
    const properties = value.properties
    if (properties && !Array.isArray(properties)) {
      const paths = Object.values(properties).filter(
        (path) => path.trim() !== '',
      )
      return [...new Set(['properties', ...paths])]
    }
    if (value.sections && value.sections.length > 0) return [...value.sections]
    if (value.section) return [value.section]
    return []
  }

  function referenceKey(
    sourceSection: string,
    sourceIndex: number | null,
    value: ReferenceAnnotation,
  ): string {
    return `${sourceSection}|${sourceIndex ?? ''}|${value.$ref}|${JSON.stringify(
      referenceSections(value),
    )}|${value.property ?? ''}`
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
  ): Promise<DocumentSummary[]> {
    const pages: DocumentSummary[] = []
    let cursor: DocumentId | null = null
    for (let page = 0; page < 20; page += 1) {
      const result = await workspace.listDocuments(properties, cursor, 100)
      pages.push(...result.items)
      if (!result.next_cursor) break
      cursor = tryDocumentId(result.next_cursor)
      if (!cursor) break
    }
    return pages
  }

  async function loadAllPagesIntoState(): Promise<DocumentSummary[]> {
    try {
      const all = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
      documents = all
      documentsSyncedAt = Date.now()
      // A local fallback may have returned only the offline subset; never
      // overwrite the full cache with it.
      if (networkOnline) cacheJson('documents', all)
      if (networkOnline) syncPageTitles(all)
      rebuildAccessControl()
      if (offlineDocumentIds.length > 0) persistOfflineAccess()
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

  function parseIndexNode(value: unknown, path: string): IndexNode {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${path} must be an object`)
    }
    const node = value as Record<string, unknown>
    const name = typeof node.name === 'string' ? node.name.trim() : ''
    if (name === '') throw new Error(`${path}.name must not be empty`)
    const rawFilter = node.filter
    if (!rawFilter || typeof rawFilter !== 'object' || Array.isArray(rawFilter)) {
      throw new Error(`${path}.filter must be an object`)
    }
    const filter: Record<string, string> = {}
    for (const [key, filterValue] of Object.entries(rawFilter)) {
      if (key.trim() === '') throw new Error(`${path}.filter has an empty name`)
      if (key === 'content_type') {
        throw new Error(`${path}.filter may not set content_type; pages are queried as content_type=page`)
      }
      if (['limit', 'before', 'trash'].includes(key)) {
        throw new Error(`${path}.filter.${key} uses a reserved query parameter`)
      }
      if (typeof filterValue !== 'string') {
        throw new Error(`${path}.filter.${key} must be a string`)
      }
      filter[key] = filterValue
    }
    if (Object.keys(filter).length === 0) {
      throw new Error(`${path}.filter must have at least one property`)
    }
    let children: IndexNode[] = []
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) {
        throw new Error(`${path}.children must be an array`)
      }
      children = node.children.map((child, index) =>
        parseIndexNode(child, `${path}.children[${index}]`),
      )
    }
    const icon = normalizeFolderIcon(node.icon)
    return { name, icon, filter, children }
  }

  function parseIndexTree(raw: string): IndexTree {
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Index tree must be a JSON object')
    }
    const nodesValue = (value as Record<string, unknown>).nodes
    if (!Array.isArray(nodesValue)) {
      throw new Error('Index tree must have a nodes array')
    }
    const nodes = nodesValue.map((node, index) =>
      parseIndexNode(node, `nodes[${index}]`),
    )
    if (nodes.length === 0) {
      throw new Error('Index tree must have at least one folder')
    }
    return { nodes }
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
      'title',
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
        indexTreeDraft = JSON.stringify(cachedTree, null, 2)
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
      indexTreeDraft = ''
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
      indexTreeDraft = JSON.stringify(tree, null, 2)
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

  function matchesFolderFilter(
    page: DocumentSummary,
    filter: Record<string, string>,
  ): boolean {
    return Object.entries(filter).every(
      ([key, value]) => page.properties?.[key] === value,
    )
  }

  function resolveFolderNodes(
    nodes: IndexNode[],
    prefix: string,
    depth: number,
    seen: Set<string>,
    folderMap: Record<string, string>,
    allPages: DocumentSummary[],
  ): ResolvedFolder[] {
    const folders: ResolvedFolder[] = []
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index]
      const id = `${prefix}${index}`
      const pages = allPages.filter(
        (page) =>
          !seen.has(page.id) && matchesFolderFilter(page, node.filter),
      )
      for (const page of pages) {
        seen.add(page.id)
        folderMap[page.id] = id
      }
      pages.sort(
        (left, right) =>
          Date.parse(right.updated_at) - Date.parse(left.updated_at),
      )
      const children = resolveFolderNodes(
        node.children ?? [],
        `${id}.`,
        depth + 1,
        seen,
        folderMap,
        allPages,
      )
      folders.push({
        id,
        name: node.name,
        icon: normalizeFolderIcon(node.icon),
        depth,
        filter: node.filter,
        pages,
        children,
      })
    }
    return folders
  }

  function closeSelectedPage(): void {
    destroyCollaboration()
    socket?.close()
    socket = null
    connectToken += 1
    selectedId = null
    focusedSectionKey = null
    crdt = null
    initialLoaded = false
    pageActivity = null
    pageCanWrite = true
    snapshot = { shape: null, sections: {}, properties: {}, page_sections: null }
    titleDraft = ''
    watchedSections = {}
    sectionDrafts = {}
    headingDrafts = {}
    propertyDrafts = {}
    editingProperty = null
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
    const seen = new Set<string>()
    const folderMap: Record<string, string> = {}
    try {
      const all = await syncDocuments(refetch)
      if (token !== treeResolveToken) return
      const folders = resolveFolderNodes(
        indexTree.nodes,
        '',
        0,
        seen,
        folderMap,
        all,
      )
      pageTree = folders
      pageFolderMap = folderMap
      resolvedPageIds = [...seen].filter(isDocumentId).sort()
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
          cacheRoute(hash)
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
      const tree = parseIndexTree(indexTreeDraft)
      void saveTree(tree).then((ok) => {
        if (ok) showNotice('Page index saved.')
      })
    } catch (error) {
      treeError = errorText(error)
    }
  }

  function startCreateFolder(parentId: string): void {
    creatingFolderParentId = parentId
    newFolderName = ''
    renamingFolderId = null
    renameDraft = ''
    renamingPageId = null
    pageRenameDraft = ''
    contextMenu = null
  }

  function cancelFolderEdit(): void {
    creatingFolderParentId = null
    newFolderName = ''
    renamingFolderId = null
    renameDraft = ''
  }

  async function createFolder(parentId: string): Promise<void> {
    const name = newFolderName.trim()
    if (name === '') return
    const tree = cloneTree(indexTree)
    let parentNode: IndexNode | null = null
    if (parentId !== 'root') {
      parentNode = findNodeAtPath(tree.nodes, parentId)
      if (!parentNode) return
    }
    const key = nextFolderKey(parentNode?.filter ?? {}, name, tree)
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
    newFolderName = ''
    const saved = await saveTree(tree)
    if (!saved) return
    selectedFolderId = newPath
    pushRoute(selectedId, newPath)
    showNotice(`Folder "${name}" created.`)
  }

  function startFolderRename(folder: ResolvedFolder): void {
    renamingFolderId = folder.id
    renameDraft = folder.name
    creatingFolderParentId = null
    newFolderName = ''
    renamingPageId = null
    pageRenameDraft = ''
    contextMenu = null
  }

  async function saveFolderRename(): Promise<void> {
    if (!renamingFolderId) return
    const name = renameDraft.trim()
    if (name === '') return
    const tree = cloneTree(indexTree)
    const node = findNodeAtPath(tree.nodes, renamingFolderId)
    renamingFolderId = null
    if (!node) return
    node.name = name
    const saved = await saveTree(tree)
    if (saved) showNotice(`Folder renamed to "${name}".`)
  }

  function startPageRename(id: DocumentId): void {
    renamingPageId = id
    const current = pageTitles[id]
    pageRenameDraft = current ?? ''
    renamingFolderId = null
    renameDraft = ''
    creatingFolderParentId = null
    newFolderName = ''
    contextMenu = null
  }

  function cancelPageRename(): void {
    renamingPageId = null
    pageRenameDraft = ''
  }

  async function savePageRename(): Promise<void> {
    if (!renamingPageId) return
    const id = renamingPageId
    const title = pageRenameDraft
    renamingPageId = null
    pageRenameDraft = ''
    await renamePage(id, title)
  }

  async function renamePage(id: DocumentId, title: string): Promise<void> {
    if (!requireLocalWrite(id)) return
    const previous = pageTitles[id] ?? '📄 Untitled'
    const optimistic = title.trim() || '📄 Untitled'
    pageTitles = { ...pageTitles, [id]: optimistic }
    if (id === selectedId && !titleEditing) titleDraft = title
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
      target.kind === 'page' ? 200 : target.kind === 'folder' ? 190 : 130
    contextMenu = {
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8)),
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
    if (target.kind === 'page') return pageTitle(target.pageId)
    if (target.kind === 'pages') {
      return `${target.pageIds.length} pages selected`
    }
    if (target.kind === 'folder') {
      return findFolderById(pageTree, target.folderId)?.name ?? 'Folder'
    }
    if (target.kind === 'folders') {
      return `${target.folderIds.length} folders selected`
    }
    return 'Pages'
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
    const saved = await saveTree(tree)
    if (saved) showNotice(`Folder "${folder.name}" deleted.`)
  }

  async function deleteFolders(folderIds: string[]): Promise<void> {
    const ids = topLevelFolderIds(folderIds)
    if (ids.length === 0) return
    const tree = cloneTree(indexTree)
    for (const id of sortPathsDescending(ids)) {
      removeNodeAtPath(tree.nodes, id)
    }
    selectedFolderIds = []
    folderSelectionAnchorId = null
    const saved = await saveTree(tree)
    if (saved) {
      showNotice(
        `Deleted ${ids.length} folder${
          ids.length === 1 ? '' : 's'
        }. Pages inside may have moved to Trash.`,
      )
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
    mobileSidebarOpen = false
    devToolsOpen = false
    settingsOpen = false
    trashOpen = true
    await loadTrash()
  }

  function openSettings(
    tab: 'user' | 'users' | 'offline' = 'user',
  ): void {
    if (!session) return
    mobileSidebarOpen = false
    trashOpen = false
    devToolsOpen = false
    settingsOpen = true
    settingsTab = tab === 'users' && !isAdmin ? 'user' : tab
    profileError = ''
    passwordError = ''
    profilePassword = ''
    profilePasswordConfirm = ''
    if (settingsTab === 'user') {
      profileUsername = session?.username ?? ''
    } else if (settingsTab === 'users') {
      void loadUsers()
    } else {
      void refreshOfflineStatus()
    }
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
      session = { ...session, username: updated.username }
      cacheJson('session', session)
      updateLocalAuthIdentity()
      profileUsername = updated.username
      refreshCollaborationIdentity()
      showNotice('Name updated.')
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

  function userAvatarColor(id: string): string {
    let hash = 0
    for (let index = 0; index < id.length; index += 1) {
      hash = (hash * 31 + id.charCodeAt(index)) >>> 0
    }
    return COLLAB_COLORS[hash % COLLAB_COLORS.length] ?? 'var(--accent)'
  }

  function userInitial(user: UserSummary): string {
    const name = user.username.trim()
    return (name.slice(0, 1) || '?').toUpperCase()
  }

  async function loadUsers(): Promise<void> {
    if (!networkOnline) {
      usersError = 'User management needs a connection.'
      return
    }
    usersLoading = true
    usersError = ''
    try {
      managedUsers = await api.listUsers()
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

  async function createUser(): Promise<void> {
    const username = newUsername.trim()
    if (username === '' || newPassword === '') {
      usersError = 'Enter a username and password.'
      return
    }
    if (!isAdmin) {
      usersError = 'Only admins can manage users.'
      return
    }
    if (!requireOnline('Adding a user')) {
      usersError = 'Adding a user needs a connection.'
      return
    }
    creatingUser = true
    usersError = ''
    try {
      const created = await api.createUser(
        username,
        newPassword,
        newUserRole,
      )
      managedUsers = [...managedUsers, created].sort((left, right) =>
        left.username.localeCompare(right.username),
      )
      newUsername = ''
      newPassword = ''
      newUserRole = 'member'
      showNotice(`Added ${created.username}.`)
      void refreshUserDirectory()
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeSettings()
        return
      }
      usersError = errorText(error)
    } finally {
      creatingUser = false
    }
  }

  function startUserEdit(user: UserSummary): void {
    editingUser = {
      id: user.id,
      username: user.username,
      password: '',
      role: user.role === 'admin' ? 'admin' : 'member',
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
      managedUsers = managedUsers
        .map((user) => (user.id === updated.id ? updated : user))
        .sort((left, right) => left.username.localeCompare(right.username))
      if (session?.user_id === updated.id) {
        session = { ...session, username: updated.username }
        cacheJson('session', session)
        updateLocalAuthIdentity()
        if (edit.password !== '') saveLocalAuth(edit.password)
        profileUsername = updated.username
        refreshCollaborationIdentity()
      }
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
        'Their sessions will be signed out. Document history keeps the old user id.',
      confirmLabel: 'Remove user',
      action: async () => {
        try {
          await api.deleteUser(user.id)
          managedUsers = managedUsers.filter((entry) => entry.id !== user.id)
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

  function shareCurrentPage(): void {
    if (!selectedId) return
    sharePageById(selectedId)
  }

  function sharePageById(pageId: DocumentId): void {
    if (!isAdmin) return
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
      showNotice('This folder has no folder key to share.')
      return
    }
    void openShare({ kind: 'folder', id: key, label: folder.name })
  }

  async function openShare(target: {
    kind: 'document' | 'folder'
    id: DocumentId | FolderKey
    label: string
  }): Promise<void> {
    if (!isAdmin) return
    shareTarget = target
    shareError = ''
    shareNotice = networkOnline
      ? ''
      : 'Offline — showing cached sharing state.'
    shareRelations = {}
    if (networkOnline) await loadUsers()
    if (!shareTarget || shareTarget.id !== target.id) return
    try {
      const relations = await workspace.objectRelations(
        target.kind,
        target.id,
      )
      const map: Record<string, string> = {}
      for (const relation of relations) {
        map[relation.subject_id] = relation.relation
      }
      shareRelations = map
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
    shareSaving = null
    shareError = ''
    shareNotice = ''
  }

  async function refreshShareRelations(target: {
    kind: 'document' | 'folder'
    id: DocumentId | FolderKey
  }): Promise<void> {
    try {
      const relations = await workspace.objectRelations(target.kind, target.id)
      const map: Record<string, string> = {}
      for (const relation of relations) {
        map[relation.subject_id] = relation.relation
      }
      shareRelations = map
    } catch {
      // Keep the optimistic map if the authoritative read also fails.
    }
  }

  async function updateShareRelation(
    user: UserSummary,
    relation: string,
  ): Promise<void> {
    const target = shareTarget
    if (!target) return
    shareSaving = user.id
    shareError = ''
    shareNotice = ''
    try {
      if (relation === '') {
        await workspace.deleteRelation(user.id, target.kind, target.id)
        const next = { ...shareRelations }
        delete next[user.id]
        shareRelations = next
      } else if (
        relation === 'viewer' ||
        relation === 'editor' ||
        relation === 'blocked'
      ) {
        await workspace.setRelation(
          user.id,
          target.kind,
          target.id,
          relation,
        )
        shareRelations = { ...shareRelations, [user.id]: relation }
      }
      if (workspace.pendingMutations() > 0) {
        shareNotice = 'Saved on this device; syncing when online.'
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      shareError = errorText(error)
      await refreshShareRelations(target)
    } finally {
      shareSaving = null
      void refreshUserDirectory()
    }
  }

  async function updatePublicShareRelation(relation: string): Promise<void> {
    const target = shareTarget
    if (!target) return
    shareSaving = '*'
    shareError = ''
    shareNotice = ''
    try {
      if (relation === '') {
        await workspace.deleteRelation('*', target.kind, target.id)
        const next = { ...shareRelations }
        delete next['*']
        shareRelations = next
      } else if (
        relation === 'viewer' ||
        relation === 'editor' ||
        relation === 'blocked'
      ) {
        await workspace.setRelation('*', target.kind, target.id, relation)
        shareRelations = { ...shareRelations, '*': relation }
      }
      if (workspace.pendingMutations() > 0) {
        shareNotice = 'Saved on this device; syncing when online.'
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      shareError = errorText(error)
      await refreshShareRelations(target)
    } finally {
      shareSaving = null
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
    tree: IndexTree,
  ): Promise<void> {
    const key = nextFolderKey(parentFilter, name, tree)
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
        tree,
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
          tree,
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
          if (id === selectedId && !titleEditing) titleDraft = title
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
    tableRowSearch = null
    await connectDocument(id)
    await loadHistory(null, false)
  }

  async function openDocumentReference(
    id: DocumentId,
    section: string | null = null,
    _property: string | null = null,
  ): Promise<void> {
    if (!canReadReference(id)) {
      showNotice('You do not have access to this document.')
      return
    }
    if (id === selectedId) {
      mobileSidebarOpen = false
      return
    }
    const folderId = pageFolderMap[id] ?? null
    const focus = section ? pageSectionFocusKey(section) : null
    // Push the new location before changing selection: the route effect would
    // otherwise replace the current entry when selectedId updates.
    pushRoute(id, folderId, focus)
    await selectPage(id)
    mobileSidebarOpen = false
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

  async function setPageUserProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<void> {
    await withPageSocket(id, (document, pageSocket) => {
      writeTemplateProperties(document, pageSocket, properties)
    })
  }

  async function newPage(targetFolder?: ResolvedFolder): Promise<void> {
    if (!requireOnline('Creating a page')) return
    if (creatingPage || seeding) return
    const folder =
      targetFolder ?? selectedFolder ?? firstFolderWithFilter(pageTree)
    if (!folder) {
      editorError = 'The page index has no folder with a filter'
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

  function richTextReference(
    id: string,
    label: string,
    options: { section?: string; property?: string } = {},
  ): string {
    const property =
      options.property ?? (options.section ? undefined : 'title')
    const attrs = [
      `data-doc-ref="${id}"`,
      options.section ? `data-doc-section="${options.section}"` : '',
      property ? `data-doc-property="${property}"` : '',
      'class="document-reference"',
    ]
      .filter(Boolean)
      .join(' ')
    return `<span ${attrs}>${label}</span>`
  }

  async function seedStarterWorkspace(): Promise<void> {
    if (seeding || seededOnce) return
    const folders = flattenFolders(pageTree).filter(
      (folder) => Object.keys(folder.filter).length > 0,
    )
    if (folders.length === 0) {
      seedError = 'The page index has no folder filters to seed into.'
      return
    }
    seeding = true
    seedError = ''
    try {
      const workspaceFolder = folders[0]
      const projectFolder =
        folders.find((folder) => folder.name.toLowerCase().includes('project')) ??
        workspaceFolder
      const resourcesFolder =
        folders.find((folder) => folder.name.toLowerCase().includes('resource')) ??
        projectFolder
      const owner = session?.username?.trim() || 'Workspace admin'
      const docsUrl = 'https://github.com/sonalys/planrs'

      const launch = await createTemplatePage({
        title: 'Launch checklist',
        icon: '🚀',
        intro:
          '<p>This page owns the checklist that the <strong>Project hub</strong> renders as a live view. Toggle an item here or on the hub and both pages stay in sync.</p>',
        checklist: [
          { label: 'Ship the generic page-section model', done: true },
          { label: 'Verify offline edits replay', done: true },
          { label: 'Review sharing rules', done: false },
          { label: 'Publish the demo workspace', done: false },
        ],
        userProperties: {
          Status: { type: 'string', value: 'In progress' },
          Due: { type: 'date', value: '2026-12-15' },
        },
        properties: { ...projectFolder.filter },
      })

      const tour = await createTemplatePage({
        title: 'Feature tour',
        icon: '🧭',
        introHeading: 'A tour of the page model',
        intro: `<p>Every block is a generic <code>page_sections</code> entry addressed by id. Use the <strong>+</strong> handle beside a block to add another, or drag the handle to reorder. This page links to the ${richTextReference(launch.id, '🚀 Launch checklist')}.</p>`,
        extraText: [
          {
            heading: 'Views and checklists',
            value:
              '<p>The Project hub does not own its checklist. It renders a <strong>view</strong> of the Launch checklist page, so both stay in sync. Add one with <code>/view</code> at the start of a new block and choose its source. The same page model supports other view content types.</p>',
          },
          {
            heading: 'References and mentions',
            value:
              '<p>Type <code>#</code> in a text block to insert a reference to a page, a section, or a property. Type <code>@</code> to mention a workspace member, or <code>@me</code> to tag yourself. Labels resolve live and redact when the target is not readable.</p>',
          },
          {
            heading: 'Offline first',
            value:
              '<p>Disconnect the network, type an edit, then reconnect. The pending Yrs update replays over the shared WebSocket and the server acknowledges it.</p>',
          },
        ],
        checklist: [
          { label: 'Read the page-section model', done: true },
          { label: 'Insert a reference with #', done: false },
          { label: 'Reorder a block with its handle', done: false },
        ],
        userProperties: {
          'Related page': { type: 'reference', value: { $ref: launch.id } },
          Status: { type: 'string', value: 'Draft' },
          Confidence: { type: 'float', value: 0.85 },
          Components: {
            type: 'list',
            item_type: 'string',
            value: ['text', 'checklist', 'view'],
          },
          Meta: { type: 'dict', value: { stage: 'beta', owner } },
          Region: {
            type: 'coordinates',
            value: { lat: -23.5505, lng: -46.6333 },
          },
        },
        properties: { ...projectFolder.filter },
      })

      const project = await createTemplatePage({
        title: 'Project hub',
        icon: '📚',
        intro: `<p>This page lives in a sub-folder and links back to the ${richTextReference(tour.id, '🧭 Feature tour')}. Its checklist is a live view of the Launch checklist, not a local copy.</p>`,
        linkedChecklist: { id: launch.id, section: 'checklist' },
        checklist: [],
        userProperties: {
          'Related page': { type: 'reference', value: { $ref: tour.id } },
          Status: { type: 'string', value: 'Active' },
          Teams: {
            type: 'list',
            item_type: 'string',
            value: ['Design', 'Engineering'],
          },
          'Launch date': { type: 'date', value: '2026-12-15' },
          Docs: { type: 'url', value: docsUrl },
        },
        properties: { ...projectFolder.filter },
      })

      const tracker = await createTemplatePage({
        title: 'Release tracker',
        icon: '📊',
        intro:
          '<p>Each row is a page and each cell independently links the property it shows. The cells below pull Status and Due from different documents, so one table can combine properties from several pages. Click a cell to edit the linked value, or use the link action to relink it.</p>',
        tableHeading: 'Tracked releases',
        checklist: [],
        includeChecklist: false,
        table: (() => {
          const titleColumn = newColumnId()
          const statusColumn = newColumnId()
          const dueColumn = newColumnId()
          return {
            columns: [
              { id: titleColumn, name: 'Title', type: 'reference' },
              { id: statusColumn, name: 'Status', type: 'string' },
              { id: dueColumn, name: 'Due', type: 'date' },
            ],
            rows: [{ $ref: launch.id }, { $ref: project.id }],
            cells: {
              [`${launch.id}|${titleColumn}`]: {
                $ref: launch.id,
                path: 'title',
              },
              [`${launch.id}|${statusColumn}`]: {
                $ref: launch.id,
                path: 'Status',
              },
              [`${launch.id}|${dueColumn}`]: {
                $ref: launch.id,
                path: 'Due',
              },
              [`${project.id}|${titleColumn}`]: {
                $ref: project.id,
                path: 'title',
              },
              [`${project.id}|${statusColumn}`]: {
                $ref: project.id,
                path: 'Status',
              },
              [`${project.id}|${dueColumn}`]: {
                $ref: project.id,
                path: 'Launch date',
              },
            },
          }
        })(),
        properties: { ...projectFolder.filter },
      })

      const privateNotes = await createTemplatePage({
        title: 'Private notes',
        icon: '🔒',
        intro:
          '<p>This page lives in a publicly shared folder but is <strong>blocked</strong> for the public subject. Only workspace members can read it. Open it as a guest to see the reference redact.</p>',
        checklist: [
          { label: 'Confirm the public block', done: false },
          { label: 'Ask an admin for access', done: false },
        ],
        userProperties: {
          Visibility: { type: 'string', value: 'Workspace only' },
        },
        properties: { ...resourcesFolder.filter },
      })

      const shared = await createTemplatePage({
        title: 'Shared resources',
        icon: '🌐',
        intro: `<p>This page lives in a folder shared with <strong>anyone who has the link</strong>. The ${richTextReference(privateNotes.id, '🔒 Private notes')} page in the same folder is blocked for public access, so guests see it as <em>Redacted</em>.</p>`,
        checklist: [
          { label: 'Open this page through its public link', done: false },
          { label: 'Compare it with Private notes as a guest', done: false },
        ],
        userProperties: {
          Visibility: { type: 'string', value: 'Anyone with the link' },
        },
        properties: { ...resourcesFolder.filter },
      })

      const welcome = await createTemplatePage({
        title: 'Welcome to planrs',
        icon: '👋',
        introHeading: 'Welcome to the planrs demo',
        intro: `<p>This workspace shows the full page model: generic sections, live views, typed properties, references, offline editing, and ReBAC sharing. Start with the ${richTextReference(tour.id, '🧭 Feature tour')} or open the ${richTextReference(project.id, '📚 Project hub')}.</p><p>The Project hub is currently ${richTextReference(project.id, 'Active', { property: 'Status' })} and its checklist is a live view of the ${richTextReference(launch.id, '🚀 Launch checklist')}.</p>`,
        extraText: [
          {
            heading: 'Try these features',
            value: `<ul><li>Type <code>/</code> in a new block to add a heading, a checklist, or a table.</li><li>Type <code>@</code> to mention a teammate, or <code>@me</code> to tag yourself.</li><li>Select text to format it or insert a link.</li><li>Toggle a checklist item and watch the linked view update.</li><li>Open the ${richTextReference(tracker.id, '📊 Release tracker')} to see table cells linking properties from different documents.</li><li>Open the ${richTextReference(shared.id, '🌐 Shared resources')} page through its public link.</li><li>Compare it with ${richTextReference(privateNotes.id, '🔒 Private notes')} while signed out.</li></ul>`,
          },
          {
            heading: 'Sharing model',
            value:
              '<p>The <strong>Resources</strong> folder is shared with anyone who has the link. <strong>Private notes</strong> overrides that with a blocked public relation. Everything else is workspace-only. Access checks run in the WASM ReBAC core offline and on the server online.</p>',
          },
        ],
        checklist: [
          { label: 'Open the Feature tour from the sidebar', done: false },
          { label: 'Toggle a checklist item', done: false },
          { label: 'Open the Related page property', done: false },
          { label: 'Insert a reference with #', done: false },
          { label: 'Select text to format it', done: true },
        ],
        userProperties: {
          'Related page': { type: 'reference', value: { $ref: project.id } },
          Status: { type: 'string', value: 'Ready' },
          Docs: { type: 'url', value: docsUrl },
          Release: { type: 'date', value: '2026-12-15' },
          Priority: { type: 'integer', value: 1 },
          Tags: {
            type: 'list',
            item_type: 'string',
            value: ['CRDT', 'offline', 'ReBAC'],
          },
          Owner: session?.user_id
            ? { type: 'user', value: { $user: session.user_id } }
            : { type: 'string', value: owner },
          Visibility: { type: 'string', value: 'Workspace members' },
        },
        properties: { ...workspaceFolder.filter },
      })

      const publicLink = `${location.origin}${location.pathname}#/p/${shared.id}`
      seededOnce = true
      try {
        await setPageUserProperties(shared.id, {
          'Public link': { type: 'url', value: publicLink },
        })
        await setPageUserProperties(welcome.id, {
          'Public demo': { type: 'url', value: publicLink },
        })
      } catch (error) {
        showNotice(`Demo link properties were not seeded: ${errorText(error)}`)
      }
      if (isAdmin) {
        try {
          const folderKey = tryFolderKey(resourcesFolder.filter.folder)
          if (folderKey) {
            await workspace.setRelation('*', 'folder', folderKey, 'viewer')
          }
          await workspace.setRelation(
            '*',
            'document',
            privateNotes.id,
            'blocked',
          )
        } catch (error) {
          showNotice(`Sharing demo access was not seeded: ${errorText(error)}`)
        }
      }

      await resolvePageTree(true)
      selectedFolderId = workspaceFolder.id
      await selectPage(welcome.id)
      showNotice('Starter workspace created.')
    } catch (error) {
      seedError = errorText(error)
    } finally {
      seeding = false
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
    indexTreeDraft = ''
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
      if (indexInfo.created && indexInfo.pageCount === 0) {
        await seedStarterWorkspace()
      }
      void loadTrash()
    } catch (error) {
      indexError = errorText(error)
    }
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

  function formatTime(value: string): string {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
  }

  function updateBytes(base64: string): number {
    if (base64.length === 0) return 0
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
    return Math.floor((base64.length * 3) / 4) - padding
  }

  function displayValue(value: unknown): string {
    if (value === undefined) return '—'
    const text =
      typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    if (text.length <= 2000) return text
    return `${text.slice(0, 2000)}… (${text.length.toLocaleString()} chars)`
  }

  function logTone(direction: LogEntry['direction']): string {
    return direction === 'out'
      ? 'out'
      : direction === 'in'
        ? 'in'
        : direction === 'error'
          ? 'error'
          : 'info'
  }

  function handleBrowserOnline(): void {
    networkOnline = true
    void (async () => {
      await refreshAccessRelations(true)
      await flushQueuedProperties()
      await resolvePageTree(true)
    })()
  }

  function handleBrowserOffline(): void {
    networkOnline = false
    // Honor the user's offline set as soon as the connection drops.
    documents = filterReadableDocuments(offlineFilteredDocuments(documents))
    rebuildAccessControl()
  }

  onMount(() => {
    const onlineListener = () => handleBrowserOnline()
    const offlineListener = () => handleBrowserOffline()
    const hashListener = () => void handleHashChange()
    const focusInListener = (event: FocusEvent) => handleSectionFocusIn(event)
    const focusOutListener = (event: FocusEvent) => handleSectionFocusOut(event)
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
    document.addEventListener('focusin', focusInListener)
    document.addEventListener('focusout', focusOutListener)
    // Keep the WASM authorization model subscribed to authoritative relation
    // snapshots even when no document is open.
    const unsubscribeAccess = workspace.subscribeAccess(applyAccessRelations)

    void (async () => {
      try {
        await initWasm()
      } catch (error) {
        bootError = `WASM failed to load: ${errorText(error)}`
      }
      // An access snapshot may have arrived while WASM was loading.
      rebuildAccessControl()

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
      window.removeEventListener('online', onlineListener)
      window.removeEventListener('offline', offlineListener)
      window.removeEventListener('hashchange', hashListener)
      window.removeEventListener('resize', resizeListener)
      window.removeEventListener('storage', storageListener)
      document.removeEventListener('focusin', focusInListener)
      document.removeEventListener('focusout', focusOutListener)
      unsubscribeAccess()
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

{#snippet gripIcon()}
  <svg
    viewBox="0 0 12 20"
    width="12"
    height="20"
    fill="currentColor"
    aria-hidden="true"
  >
    <circle cx="3.5" cy="3.5" r="1.2" />
    <circle cx="8.5" cy="3.5" r="1.2" />
    <circle cx="3.5" cy="10" r="1.2" />
    <circle cx="8.5" cy="10" r="1.2" />
    <circle cx="3.5" cy="16.5" r="1.2" />
    <circle cx="8.5" cy="16.5" r="1.2" />
  </svg>
{/snippet}

{#snippet pencilIcon()}
  <svg
    class="pencil-icon"
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
{/snippet}

{#snippet plusIcon()}
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <path d="M8 2v12M2 8h12" />
  </svg>
{/snippet}

{#snippet checklistEntryEditorPanel()}
  {#if checklistEntryEditor}
    <div
      class="check-entry-mapping floating"
      role="group"
      aria-label={checklistEntryEditor.mode === 'edit'
        ? 'Checklist entry properties'
        : 'New checklist entry'}
      use:floatChecklistEntryPanel
    >
      <PagePicker
        value={checklistEntryEditor.targetId}
        options={checklistEntryPageOptions}
        placeholder="Search pages…"
        ariaLabel="Search pages"
        autoOpen={checklistEntryEditor.mode === 'new'}
        onchange={chooseChecklistEntryPage}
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
            {checklistEntryEditor.mode === 'edit' ? 'Save' : 'Add entry'}
          </button>
        {/if}
      </div>
    </div>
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
          class="table-column-button"
          data-table-column={column.id}
          title="Edit column"
          aria-label={`Edit column ${column.name}`}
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
      class="row-action table-row-delete"
      title="Remove row"
      aria-label="Remove table row"
      onclick={() => void removeTableRow(row)}
    >
      {@render trashIcon()}
    </button>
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
    <div class="table-cell">
      {#if cellValue === undefined}
        <span class="muted">—</span>
      {:else}
        <PropertyValueDisplay
          value={cellValue}
          documents={propertyDocumentOptions}
          users={propertyUserOptions}
          onOpenDocument={(id) => void openDocumentReference(id)}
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
    {@const editing =
      tableCellEdit?.rowRef === row.$ref &&
      tableCellEdit.columnId === column.id}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="table-cell"
      class:is-editing={editing}
      data-table-cell={tableCellKey(row.$ref, column.id)}
      role={editing ? undefined : 'button'}
      tabindex={editing ? -1 : 0}
      onclick={(event) => {
        if (editing) return
        const target = event.target as HTMLElement | null
        if (target?.closest('a, button, input, select, textarea')) return
        startTableCellEdit(row.$ref, column)
      }}
      onkeydown={(event) => {
        if (editing || event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          startTableCellEdit(row.$ref, column)
        }
      }}
    >
      {#if cellValue === undefined}
        <span class="muted">—</span>
      {:else}
        <PropertyValueDisplay
          value={cellValue}
          documents={propertyDocumentOptions}
          users={propertyUserOptions}
          onOpenDocument={(id) => void openDocumentReference(id)}
          onOpenUser={openUserProfile}
        />
      {/if}
      {#if tableCellConfig(row.$ref, column) && pageCanWrite}
        <button
          type="button"
          class="table-cell-link-action"
          title="Change linked property"
          aria-label="Change linked property"
          onclick={(event) => {
            event.stopPropagation()
            openTableCellSetup(row.$ref, column)
          }}
        >
          {@render clipIcon()}
        </button>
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
              finishTableCellEdit()
            }
          }}
        >
          <PropertyValueEditor
            value={tableCellEditorValue(row.$ref, column)}
            documents={propertyDocumentOptions}
            users={propertyUserOptions}
            readOnly={!tableCellCanWrite(row.$ref, column)}
            showType={false}
            multiline
            onNavigate={(direction) =>
              focusAdjacentTableCell(row.$ref, column, direction)}
            onchange={(next) => void saveTableCell(row.$ref, column, next)}
          />
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet tableColumnEditorPanel()}
  {#if tableColumnEditor}
    <div
      class="table-column-editor floating"
      role="group"
      aria-label={tableColumnEditor.mode === 'edit'
        ? 'Edit table column'
        : 'New table column'}
      use:floatAnchoredPanel={tableColumnEditor.anchor}
      onfocusout={(event) => {
        const next = event.relatedTarget as Node | null
        if (next && event.currentTarget.contains(next)) return
        if (
          next instanceof HTMLElement &&
          tableColumnEditor &&
          next.matches(tableColumnEditor.anchor)
        ) {
          return
        }
        closeTableColumnEditor()
      }}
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
        <select
          value={tableColumnEditor.type}
          aria-label="Column type"
          onchange={(event) => {
            if (tableColumnEditor) {
              tableColumnEditor.type = tableColumnType(
                event.currentTarget.value,
              )
            }
          }}
        >
          {#each PROPERTY_TYPES as type (type)}
            <option value={type}>{type}</option>
          {/each}
        </select>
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
    </div>
  {/if}
{/snippet}

{#snippet tableCellSetupPanel()}
  {#if tableCellSetup}
    <div
      class="table-cell-setup floating"
      role="group"
      aria-label="Link a table cell value"
      tabindex="-1"
      use:floatAnchoredPanel={tableCellSetup.anchor}
      use:focusOnMountAfterLayout
      onfocusout={(event) => {
        const next = event.relatedTarget as Node | null
        if (next && event.currentTarget.contains(next)) return
        if (next instanceof HTMLElement) {
          const setup = tableCellSetup
          if (setup) {
            const key = tableCellKey(setup.rowRef, setup.columnId)
            if (
              next.closest(`[data-table-cell="${CSS.escape(key)}"]`)
            ) {
              return
            }
          }
        }
        closeTableCellSetup()
      }}
    >
      <PagePicker
        value={tableCellSetup.docId}
        options={tableCellDocOptions}
        placeholder="Search pages…"
        ariaLabel="Search pages"
        onchange={chooseTableCellDoc}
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
          <select
            bind:value={tableCellSetup.newPropertyType}
            aria-label="New property type"
          >
            {#each PROPERTY_TYPES as type (type)}
              <option value={type}>{type}</option>
            {/each}
          </select>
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
    </div>
  {/if}
{/snippet}

{#snippet viewSourceEditorPanel()}
  {#if viewSourceEditor}
    <div
      class="table-cell-setup floating"
      role="group"
      aria-label="Link view source"
      use:floatAnchoredPanel={viewSourceEditor.anchor}
    >
      <label class="checklist-page-field">
        <span>Source document</span>
        <PagePicker
          value={viewSourceEditor.docId}
          options={viewSourcePageOptions}
          placeholder="Search pages…"
          ariaLabel="Search view source pages"
          onchange={(id) => {
            if (!viewSourceEditor) return
            viewSourceEditor.docId = id
            viewSourceEditor.error = ''
            viewSourceEditor.availableSections = []
            if (id !== '') void refreshViewSourceSections(id)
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
    </div>
  {/if}
{/snippet}

{#snippet tableRowSearchPanel()}
  {#if tableRowSearch}
    <div
      class="table-row-link floating"
      role="group"
      aria-label="Link a row"
      use:floatAnchoredPanel={'[data-table-link-row]'}
    >
      <input
        class="table-row-link-input"
        bind:value={tableRowSearch.query}
        placeholder="Search pages…"
        aria-label="Search pages for a row"
        autocomplete="off"
        use:focusOnMount
        onkeydown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            closeTableRowSearch()
          } else if (event.key === 'Enter') {
            const option = tableRowLinkOptions[0]
            if (!option) return
            event.preventDefault()
            linkTableRow(option.id)
          }
        }}
      />
      <div class="table-row-link-list" role="listbox">
        {#if tableRowLinkOptions.length === 0}
          <p class="muted small">No pages found.</p>
        {:else}
          {#each tableRowLinkOptions as option (option.id)}
            <button
              type="button"
              role="option"
              aria-selected="false"
              onmousedown={(event) => event.preventDefault()}
              onclick={() => linkTableRow(option.id)}
            >
              {option.title}
            </button>
          {/each}
        {/if}
      </div>
    </div>
  {/if}
{/snippet}

{#snippet trashIcon()}
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M4 7h16" />
    <path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
    <path d="M6 7v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7" />
  </svg>
{/snippet}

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

{#snippet closeIcon()}
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
{/snippet}

{#snippet shareIcon()}
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
{/snippet}

{#snippet copyIcon()}
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15V5a2 2 0 0 1 2-2h10" />
  </svg>
{/snippet}

{#snippet clipIcon()}
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path
      d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"
    />
    <path
      d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
    />
  </svg>
{/snippet}

{#snippet pageSectionActions(
  key: PageSectionKey,
  showViewLink = false,
)}
  {@const focusKey = pageSectionFocusKey(key)}
  <div class="page-block-actions">
    <button
      type="button"
      class="page-block-actions-trigger"
      title="Section actions"
      aria-label="Section actions"
      aria-haspopup="menu"
    >
      <svg
        viewBox="0 0 12 20"
        width="12"
        height="20"
        fill="currentColor"
        aria-hidden="true"
      >
        <circle cx="6" cy="3.5" r="1.2" />
        <circle cx="6" cy="10" r="1.2" />
        <circle cx="6" cy="16.5" r="1.2" />
      </svg>
    </button>
    <div class="page-block-actions-menu" role="menu" aria-label="Section actions">
      {#if showViewLink && pageCanWrite}
        <button
          type="button"
          class="page-block-link"
          role="menuitem"
          data-view-link={key}
          title="Change linked source"
          aria-label="Change linked source"
          onclick={() => {
            const id = trySectionId(key)
            if (id) openViewSourceEditor(id)
          }}
        >
          {@render clipIcon()}
        </button>
      {/if}
      {#if focusKey}
        <button
          type="button"
          class="page-block-copy"
          role="menuitem"
          title="Copy link to this section"
          aria-label="Copy link to this section"
          onmousedown={(event) => event.preventDefault()}
          onclick={() => copySectionLink(focusKey)}
        >
          {@render copyIcon()}
        </button>
      {/if}
      {#if pageCanWrite}
        <button
          type="button"
          class="page-block-remove"
          role="menuitem"
          title="Delete section"
          aria-label="Delete section"
          onclick={() => confirmRemoveSection(key)}
        >
          {@render trashIcon()}
        </button>
      {/if}
    </div>
  </div>
{/snippet}

{#snippet pageSectionRail(key: PageSectionKey)}
  {@const section = findPageSection(key)}
  {#if pageCanWrite}
    <div class="page-block-rail">
      <button
        type="button"
        class="page-block-drag"
        draggable="true"
        data-page-block-handle={key}
        title={`Reorder ${pageSectionLabel(key)} (Alt+↑/↓)`}
        aria-label={`Reorder ${pageSectionLabel(key)}`}
        ondragstart={(event) => beginPageSectionDrag(event, key)}
        ondragend={endPageSectionDrag}
        onkeydown={(event) => handlePageSectionHandleKeydown(event, key)}
      >
        {@render gripIcon()}
      </button>
      {#if section && section.type !== 'text' && section.type !== 'heading'}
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
    if (event.key === 'Escape') {
      if (mobileSidebarOpen) {
        mobileSidebarOpen = false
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
      if (tableRowSearch) {
        closeTableRowSearch()
        return
      }
      if (tableCellEdit) {
        finishTableCellEdit()
        return
      }
      if (emojiPicker) {
        emojiPicker = null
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
      devToolsOpen = false
      trashOpen = false
      contextMenu = null
    }
  }}
/>

<div
  class="app-shell"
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
            seeding ||
            !selectedFolder ||
            !canWriteFolderKey(selectedFolder.filter.folder)}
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
        {#if seeding}
          <div class="sidebar-placeholder">Setting up your workspace…</div>
        {:else if indexError}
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
                <div
                  class="folder-edit-row"
                  style={`padding-left: ${8 + row.depth * 14}px`}
                >
                  <span class="page-list-icon">{row.folder.icon}</span>
                  <input
                    class="inline-input"
                    bind:value={renameDraft}
                    use:focusOnMount
                    aria-label="Folder name"
                    oncontextmenu={(event) => event.stopPropagation()}
                    onblur={(event) => {
                      if (shouldAbortRename(event)) cancelFolderEdit()
                    }}
                    onkeydown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void saveFolderRename()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelFolderEdit()
                      }
                    }}
                  />
                  <button
                    class="tree-action confirm"
                    title="Save rename"
                    onclick={() => void saveFolderRename()}
                  >
                    ✓
                  </button>
                  <button
                    class="tree-action"
                    title="Cancel rename"
                    onclick={cancelFolderEdit}
                  >
                    ×
                  </button>
                </div>
              {:else}
                <div
                  class="folder-row"
                  class:drop-target={dropTargetId === row.folder.id}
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
                    class:selected-folder={row.folder.id === selectedFolderId}
                    class:checked={selectedFolderIds.includes(row.folder.id)}
                    class:dragging={dragging?.kind === 'folders' &&
                      dragging.ids.includes(row.folder.id)}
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
                    <span class="page-list-title">{row.folder.name}</span>
                    {#if selectedFolderIds.includes(row.folder.id)}
                      <span class="selection-check" aria-hidden="true">✓</span>
                    {/if}
                  </div>
                </div>
              {/if}
            {:else if row.kind === 'new-folder'}
              <div
                class="folder-edit-row"
                style={`padding-left: ${8 + row.depth * 14}px`}
              >
                <span class="page-list-icon">📁</span>
                <input
                  class="inline-input"
                  bind:value={newFolderName}
                  use:focusOnMount
                  placeholder="Folder name"
                  aria-label="New folder name"
                  oncontextmenu={(event) => event.stopPropagation()}
                  onblur={(event) => {
                    if (shouldAbortRename(event)) cancelFolderEdit()
                  }}
                  onkeydown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void createFolder(row.parentId)
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      cancelFolderEdit()
                    }
                  }}
                />
                <button
                  class="tree-action confirm"
                  title="Create folder"
                  onclick={() => void createFolder(row.parentId)}
                >
                  ✓
                </button>
                <button
                  class="tree-action"
                  title="Cancel"
                  onclick={cancelFolderEdit}
                >
                  ×
                </button>
              </div>
            {:else}
              {#if renamingPageId === row.page.id}
                <div
                  class="folder-edit-row"
                  style={`padding-left: ${8 + row.depth * 14}px`}
                >
                  <input
                    class="inline-input"
                    bind:value={pageRenameDraft}
                    use:focusOnMount
                    aria-label="Page title"
                    oncontextmenu={(event) => event.stopPropagation()}
                    onblur={(event) => {
                      if (shouldAbortRename(event)) cancelPageRename()
                    }}
                    onkeydown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void savePageRename()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelPageRename()
                      }
                    }}
                  />
                  <button
                    class="tree-action confirm"
                    title="Save title"
                    onclick={() => void savePageRename()}
                  >
                    ✓
                  </button>
                  <button
                    class="tree-action"
                    title="Cancel rename"
                    onclick={cancelPageRename}
                  >
                    ×
                  </button>
                </div>
              {:else}
                <button
                  class="page-list-item"
                  class:selected={row.page.id === selectedId}
                  class:checked={selectedPageIds.includes(row.page.id)}
                  class:dragging={dragging?.kind === 'pages' &&
                    dragging.ids.includes(row.page.id)}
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
          <span class="trash-chevron" aria-hidden="true">
            {trashOpen ? '▾' : '▸'}
          </span>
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
          <span class="sidebar-user-name" title={session?.user_id}>
            {displayUsername()}
          </span>
          <span
            class="connection-dot"
            class:online={connectionStatus === 'open'}
            class:pending={connectionStatus === 'connecting'}
            class:offline={connectionStatus === 'offline'}
            title={connectionDetail || connectionStatus}
          ></span>
        </button>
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
        {#if selectedId && !profileUserId}
          {#if isAdmin}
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
        {:else if selectedFolder && !profileUserId}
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

    {#if bootError}
      <div class="banner error-banner">
        {bootError}
        <button class="banner-close" onclick={() => (bootError = '')}>×</button>
      </div>
    {/if}
    {#if editorError}
      <div class="banner error-banner">
        {editorError}
        <button class="banner-close" onclick={() => (editorError = '')}>×</button>
      </div>
    {/if}
    {#if editorNotice}
      <div class="banner notice-banner">{editorNotice}</div>
    {/if}

    {#if booting}
      <div class="splash">
        <div class="splash-mark">p</div>
        <p>Loading your workspace…</p>
      </div>
    {:else if !session && !publicMode}
      <section class="login-card">
        <div class="splash-mark">p</div>
        <h1>Sign in to planrs</h1>
        <p class="muted">
          Use the bootstrap user from the server logs, or any user in the
          development database.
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
    {:else if seeding}
      <div class="splash">
        <div class="splash-mark">✦</div>
        <h2>Setting up your workspace…</h2>
        <p class="muted">Creating a welcome page, a checklist, and a reference property.</p>
      </div>
    {:else if profileUserId}
      {#key profileUserId}
        <UserProfile
          userId={profileUserId}
          username={userLabel(profileUserId)}
          color={userAvatarColor(profileUserId)}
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
                  disabled={creatingPage}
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
                {#each selectedFolder.pages as page (page.id)}
                  <li>
                    <button
                      type="button"
                      class="folder-document"
                      onclick={() => void openDocumentReference(page.id)}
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
          {#if seedError}
            <p class="error">{seedError}</p>
          {/if}
          {#if session && !seededOnce}
            <div class="folder-view-actions">
              <button
                class="secondary"
                onclick={() => void seedStarterWorkspace()}
                disabled={seeding}
              >
                Create starter pages
              </button>
              {#if DEV_TOOLS_ENABLED}
                <button
                  class="secondary button-with-icon"
                  onclick={openDevTools}
                >
                  {@render pencilIcon()}
                  Edit page index
                </button>
              {/if}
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
          {#if seedError}
            <p class="error">{seedError}</p>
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
      <article class="page">
        <div class="page-title-row">
          {#if initialLoaded}
            <input
              class="page-title-input"
              data-focus-key="title"
              bind:value={titleDraft}
              placeholder="📄 Untitled"
              aria-label="Page title"
              readonly={!pageCanWrite}
              onfocus={() => (titleEditing = true)}
              oninput={scheduleTitleCommit}
              onblur={saveTitle}
              onkeydown={(event) => {
                if (event.key === 'Enter') {
                  ;(event.currentTarget as HTMLInputElement).blur()
                }
              }}
            />
          {/if}
        </div>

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
                        class:property-editing={editingProperty === name}
                        class:property-row-editable={pageCanWrite &&
                          editingProperty !== name}
                        onclick={(event) => beginPropertyRowEdit(event, name)}
                        onfocusout={(event) => {
                          if (editingProperty !== name) return
                          if (
                            !event.currentTarget.contains(
                              event.relatedTarget as Node | null,
                            )
                          ) {
                            finishPropertyEdit()
                          }
                        }}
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
                        <td><code>{name}</code></td>
                        <td>
                          {#if editingProperty === name && pageCanWrite}
                            <select
                              value={entry.type}
                              aria-label={`Type of ${name}`}
                              onchange={(event) =>
                                void changePropertyType(
                                  name,
                                  event.currentTarget.value as PropertyType,
                                  event,
                                )}
                            >
                              {#each PROPERTY_TYPES as type (type)}
                                <option value={type}>{type}</option>
                              {/each}
                            </select>
                          {:else}
                            <span class="property-type-label">{entry.type}</span>
                          {/if}
                        </td>
                        <td>
                          {#if editingProperty === name && pageCanWrite}
                            <div
                              class="property-editor-shell"
                              data-property-editor={name}
                            >
                              <PropertyValueEditor
                                value={value}
                                documents={propertyDocumentOptions}
                                users={propertyUserOptions}
                                readOnly={!pageCanWrite}
                                showType={false}
                                onchange={(next) =>
                                  void savePageProperties({ [name]: next })}
                              />
                            </div>
                          {:else}
                            <PropertyValueDisplay
                              {value}
                              documents={propertyDocumentOptions}
                              users={propertyUserOptions}
                              onOpenDocument={(id) =>
                                void openDocumentReference(id)}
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
                            placeholder="property-name"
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
                          <select
                            bind:value={newPropertyType}
                            aria-label="New property type"
                          >
                            {#each PROPERTY_TYPES as type (type)}
                              <option value={type}>{type}</option>
                            {/each}
                          </select>
                        </td>
                        <td>
                          {#if newPropertyType === 'reference'}
                            <select
                              bind:value={newPropertyValue}
                              aria-label="New property value"
                            >
                              <option value="">Choose a document…</option>
                              {#each propertyDocumentOptions as option (option.id)}
                                <option value={option.id}>{option.title}</option>
                              {/each}
                            </select>
                          {:else if newPropertyType === 'user'}
                            <select
                              bind:value={newPropertyValue}
                              aria-label="New property value"
                            >
                              <option value="">Choose a user…</option>
                              {#each propertyUserOptions as option (option.id)}
                                <option value={option.id}>@{option.username}</option>
                              {/each}
                            </select>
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
            {#each pageSections as section, index (section.id)}
              {@render pageSectionDropzone(index)}
              {#if section.type === 'checklist' ||
                (section.type === 'view' && !viewTableSourceId)}
                <section
                  class="block checklist-block page-block"
                  class:view-block={section.type === 'view'}
                  class:dragging={pageSectionDrag === section.id}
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
                  >
                    {#if checklistSupported}
                <div class="checklist" role="list">
                  {#each checklistItems as item (item.key)}
                    {@const itemLabel = richTextToPlainText(item.label)}
                    <div
                      class="check-row"
                      role="listitem"
                      data-checklist-key={item.key}
                      class:done={item.done}
                      class:redacted={item.label === REDACTED_REFERENCE}
                      class:dragging={checklistDragKey === item.key}
                      class:drop-before={checklistDrop?.key === item.key &&
                        !checklistDrop.after}
                      class:drop-after={checklistDrop?.key === item.key &&
                        checklistDrop.after}
                      title={item.label === REDACTED_REFERENCE
                        ? REDACTED_REASON
                        : item.error}
                      ondragover={(event) =>
                        dragOverChecklistRow(event, item.key)}
                      ondrop={(event) => dropChecklistRow(event, item.key)}
                    >
                      {#if checklistItemCanWrite(item) && checklistSourceCanWrite()}
                        <button
                          type="button"
                          class="check-drag"
                          draggable="true"
                          data-checklist-handle={item.targetId}
                          title="Drag to reorder (Alt+↑/↓)"
                          aria-label="Reorder checklist item"
                          ondragstart={(event) =>
                            beginChecklistDrag(event, item.key)}
                          ondragend={endChecklistDrag}
                          onkeydown={(event) =>
                            handleChecklistHandleKeydown(event, item.key)}
                        >
                          {@render gripIcon()}
                        </button>
                      {/if}
                      <input
                        type="checkbox"
                        checked={item.done}
                        disabled={!checklistItemCanWrite(item)}
                        aria-label={`Mark ${
                          itemLabel || checklistLabelName
                        } complete`}
                        onchange={() => void toggleChecklist(item)}
                      />
                      <div
                        class="check-label-editor"
                        data-focus-key={`checklist:${item.targetId}`}
                      >
                        {#if item.label === REDACTED_REFERENCE}
                          <div
                            class="redacted-checklist-label"
                            title={REDACTED_REASON}
                          >{REDACTED_REFERENCE}</div>
                        {:else if item.loaded}
                          {#await import('./lib/RichTextEditor.svelte')}
                            <div
                              class="rich-text-loading"
                              aria-hidden="true"
                            ></div>
                          {:then { default: RichTextEditor }}
                            <RichTextEditor
                              value={item.label}
                              collaboration={item.labelIsProperty
                                ? null
                                : collaborationFor(
                                    `checklist:${item.targetId}`,
                                  )}
                              readOnly={!checklistItemCanWrite(item)}
                              compact
                              inlineOnly
                              singleLine
                              placeholder={checklistLabelName}
                              ariaLabel={checklistLabelName}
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
                                updateRichTextReferences(
                                  `checklist:${item.targetId}`,
                                  ids,
                                )}
                              onNavigateSection={(direction) =>
                                focusAdjacentChecklistEntry(
                                  item,
                                  direction === 'previous' ? -1 : 1,
                                  section.id,
                                )}
                              onchange={() => {}}
                              onblur={(html) =>
                                void saveChecklistLabel(
                                  item,
                                  isRichTextEmpty(html) ? '' : html,
                                )}
                            />
                          {/await}
                        {:else}
                          <div
                            class="rich-text-loading"
                            aria-hidden="true"
                          ></div>
                        {/if}
                      </div>
                      {#if checklistItemCanWrite(item) && checklistSourceCanWrite()}
                        <button
                          type="button"
                          class="row-action check-entry-props"
                          class:active={checklistEntryEditor?.mode ===
                            'edit' && checklistEntryEditor.key === item.key}
                          title="Edit entry"
                          aria-label="Edit entry"
                          onclick={() => openEditChecklistEntryEditor(item)}
                        >
                          {@render pencilIcon()}
                        </button>
                        <button
                          class="row-action"
                          title="Remove item"
                          aria-label="Remove checklist item"
                          onclick={() => void removeChecklistItem(item)}
                        >
                          {@render trashIcon()}
                        </button>
                      {/if}
                    </div>
                    {#if checklistEntryEditor?.mode === 'edit' &&
                      checklistEntryEditor.key === item.key}
                      {@render checklistEntryEditorPanel()}
                    {/if}
                  {/each}
                  {#if checklistDraft && checklistSourceCanWrite()}
                    <div
                      class="check-row checklist-draft"
                      role="listitem"
                      data-checklist-key={checklistDraft.key}
                      data-focus-key="checklist:draft"
                    >
                      <input
                        type="checkbox"
                        disabled
                        aria-label={checklistLabelName}
                      />
                      <div class="check-label-editor">
                        {#await import('./lib/RichTextEditor.svelte')}
                          <div
                            class="rich-text-loading"
                            aria-hidden="true"
                          ></div>
                        {:then { default: RichTextEditor }}
                          <RichTextEditor
                            value={checklistDraft?.label ?? ''}
                            collaboration={null}
                            compact
                            inlineOnly
                            singleLine
                            placeholder={checklistLabelName}
                            ariaLabel={checklistLabelName}
                            referenceOptions={linkOptions}
                            users={userDirectory}
                            currentUser={currentUserSummary}
                            referenceValueResolver={resolveReferenceValue}
                            referencePropertyValueResolver={resolveReferencePropertyValue}
                            onOpenReference={openDocumentReference}
                            onOpenUser={openUserProfile}
                            loadReferenceTarget={loadReferenceTarget}
                            referenceValues={referenceValues}
                            onchange={(html) => {
                              if (checklistDraft) {
                                checklistDraft.label = html
                              }
                            }}
                            onblur={(html) => void commitChecklistDraft(html)}
                          />
                        {/await}
                      </div>
                    </div>
                  {/if}
                </div>
                {#if checklistSourceCanWrite()}
                  <div class="add-row-actions">
                    <button
                      type="button"
                      class="add-row"
                      onclick={() => void addChecklistItem()}
                    >
                      <span class="add-row-label">+ Add</span>
                    </button>
                    <button
                      type="button"
                      class="add-row-page"
                      title="Add from an existing page"
                      aria-label="Add from an existing page"
                      onclick={openNewChecklistEntryEditor}
                    >
                      #
                    </button>
                  </div>
                  {#if checklistEntryEditor?.mode === 'new'}
                    {@render checklistEntryEditorPanel()}
                  {/if}
                {/if}
              {:else}
                <p class="muted small">
                  This page uses an older checklist format. Create a new page to
                  use document-backed checklist items.
                </p>
              {/if}
                </div>
                {@render pageSectionActions(section.id, section.type === 'view')}
                </section>
              {:else if section.type === 'view'}
                <section
                  class="block table-block page-block view-block"
                  class:dragging={pageSectionDrag === section.id}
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
                  <div class="page-block-content" data-focus-key={section.id}>
                    {#if viewTableStatus === 'error'}
                      <p class="muted small">{viewTableError}</p>
                    {:else if viewTableConfig}
                      <div class="data-table-wrap">
                        <table class="data-table">
                          <thead>
                            {#each viewDataTable.getHeaderGroups() as group (group.id)}
                              <tr>
                                {#each group.headers as header (header.id)}
                                  {#if !header.isPlaceholder}
                                    <th>
                                      <FlexRender {header} />
                                    </th>
                                  {/if}
                                {/each}
                              </tr>
                            {/each}
                          </thead>
                          <tbody>
                            {#each viewDataTable.getRowModel().rows as row (row.id)}
                              <tr>
                                {#each row.getAllCells() as cell (cell.id)}
                                  <td>
                                    <FlexRender {cell} />
                                  </td>
                                {/each}
                              </tr>
                            {/each}
                          </tbody>
                        </table>
                      </div>
                    {:else}
                      <p class="muted small">Loading linked table…</p>
                    {/if}
                  </div>
                  {@render pageSectionActions(section.id, section.type === 'view')}
                </section>
              {:else if section.type === 'table'}
                <section
                  class="block table-block page-block"
                  class:dragging={pageSectionDrag === section.id}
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
                  <div class="page-block-content" data-focus-key={section.id}>
                    <div class="data-table-wrap">
                      <table class="data-table">
                        <thead>
                          {#each dataTable.getHeaderGroups() as group (group.id)}
                            <tr>
                              {#each group.headers as header (header.id)}
                                {#if !header.isPlaceholder}
                                  <th
                                    class:table-tools-head={header.column.id ===
                                      '__tools'}
                                  >
                                    <FlexRender {header} />
                                  </th>
                                {/if}
                              {/each}
                            </tr>
                          {/each}
                        </thead>
                        <tbody>
                          {#each dataTable.getRowModel().rows as row (row.id)}
                            <tr>
                              {#each row.getAllCells() as cell (cell.id)}
                                <td
                                  class:table-tools-cell={cell.column.id ===
                                    '__tools'}
                                >
                                  <FlexRender {cell} />
                                </td>
                              {/each}
                              {#if row.getAllCells().length === 0}
                                <td class="table-empty-row-cell"></td>
                              {/if}
                            </tr>
                          {/each}
                          {#if pageCanWrite}
                            <tr class="table-ghost-row">
                              <td
                                class="table-ghost-row-cell"
                                colspan={Math.max(
                                  1,
                                  tableConfig.columns.length + 1,
                                )}
                              >
                                <div class="table-ghost-row-actions">
                                  <button
                                    type="button"
                                    class="table-ghost-add"
                                    onclick={() => void addTableRow()}
                                  >
                                    + New row
                                  </button>
                                  <button
                                    type="button"
                                    class="table-ghost-link"
                                    data-table-link-row
                                    title="Link an existing page as a row"
                                    aria-label="Link an existing page as a row"
                                    onclick={openTableRowSearch}
                                  >
                                    # Link page
                                  </button>
                                </div>
                              </td>
                            </tr>
                          {/if}
                        </tbody>
                      </table>
                    </div>
                    {@render tableRowSearchPanel()}
                  </div>
                  {@render pageSectionActions(section.id)}
                  {@render tableColumnEditorPanel()}
                  {@render tableCellSetupPanel()}
                </section>
              {:else if section.type === 'heading'}
                {@const headingLevel = section.level ?? 2}
                <section
                  class="block heading-block page-block"
                  class:dragging={pageSectionDrag === section.id}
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
                  <div class="page-block-content">
                    <div class="heading-editor">
                      <input
                        class="heading-input"
                        class:level-1={headingLevel === 1}
                        class:level-2={headingLevel === 2}
                        class:level-3={headingLevel === 3}
                        data-focus-key={section.id}
                        data-heading-level={headingLevel}
                        value={headingDrafts[section.id] ?? section.value ?? ''}
                        placeholder="Heading"
                        aria-label={`Heading ${headingLevel}`}
                        readonly={!pageCanWrite}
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
                  {@render pageSectionActions(section.id)}
                </section>
              {:else}
                <section
                  class="block text-block page-block"
                  class:dragging={pageSectionDrag === section.id}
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
                  <div class="page-block-content">
                  <div
                    class="section-editor"
                    data-focus-key={section.id}
                    data-page-section={section.id}
                  >
                    {#await import('./lib/RichTextEditor.svelte')}
                      <div class="rich-text-loading" aria-hidden="true"></div>
                    {:then { default: RichTextEditor }}
                      <RichTextEditor
                        value={sectionDrafts[section.id] ?? section.value ?? ''}
                        collaboration={collaborationFor(section.id)}
                        readOnly={!pageCanWrite}
                        placeholder="Type something…"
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
                        onNavigateSection={(direction) => {
                          focusAdjacentPageSection(
                            section.id,
                            direction === 'previous' ? -1 : 1,
                          )
                        }}
                        onchange={(html) => {
                          if (collabDoc) {
                            if (sectionDrafts[section.id] === html) return
                            sectionDrafts = {
                              ...sectionDrafts,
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
                  {@render pageSectionActions(section.id)}
                </section>
              {/if}
              {#if newSectionAfterKey === section.id}
                <div class="block new-block-draft">
                  <input
                    class="new-block-input"
                    bind:value={newSectionDraft}
                    use:focusOnMount
                    placeholder="Type / for commands, or start writing…"
                    aria-label="New section"
                    oninput={() => (newSectionMenuIndex = 0)}
                    onblur={() => void commitNewSection()}
                    onkeydown={handleNewSectionKeydown}
                  />
                  {#if newSectionDraft.trim().startsWith('/')}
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
        onstatechange={(state) => {
          tocOpen = state.open
          tocAvailable = state.available
        }}
        onopen={openPageFocus}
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
      disabled={bulkBusy}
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
  <button
    type="button"
    class="context-menu-backdrop"
    aria-label="Close context menu"
    onclick={closeContextMenu}
  ></button>
  <div
    class="context-menu"
    style={`left: ${menu.x}px; top: ${menu.y}px`}
    role="menu"
    tabindex="-1"
    oncontextmenu={(event) => {
      event.preventDefault()
      event.stopPropagation()
    }}
  >
    <div class="context-menu-title">{contextMenuTitle(menu.target)}</div>
    {#if menu.target.kind === 'page'}
      {@const target = menu.target}
      {@const pageFolder = findFolderById(pageTree, target.folderId)}
      {@const pageWritable =
        isAdmin || canWriteReference(target.pageId)}
      {@const canRenamePage =
        pageWritable && renamingPageId !== target.pageId}
      {@const canOpenPage = selectedId !== target.pageId}
      {@const canCreatePageHere =
        !!pageFolder &&
        canWriteFolderKey(pageFolder.filter.folder) &&
        !creatingPage &&
        !seeding}
      {#if pageWritable}
        <button
          role="menuitem"
          onclick={() => {
            const pageId = target.pageId
            const x = menu.x
            const y = menu.y
            closeContextMenu()
            openEmojiPickerAt(x, y, { kind: 'page', pageId })
          }}
        >
          Change icon
        </button>
      {/if}
      {#if isAdmin}
        <button
          role="menuitem"
          onclick={() => {
            const pageId = target.pageId
            sharePageById(pageId)
            setTimeout(closeContextMenu, 0)
          }}
        >
          Share page
        </button>
      {/if}
      {#if canRenamePage}
        <button
          role="menuitem"
          onclick={() => {
            const pageId = target.pageId
            closeContextMenu()
            startPageRename(pageId)
          }}
        >
          Rename page
        </button>
      {/if}
      {#if canOpenPage}
        <button
          role="menuitem"
          onclick={() => {
            const pageId = target.pageId
            closeContextMenu()
            void selectPage(pageId)
          }}
        >
          Open page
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
          New page
        </button>
      {/if}
      {#if pageWritable}
        <hr />
        <button
          role="menuitem"
          class="danger"
          onclick={() => {
            const pageId = target.pageId
            closeContextMenu()
            confirmTrashPage(pageId)
          }}
        >
          Move to trash
        </button>
      {/if}
    {:else if menu.target.kind === 'pages'}
      {@const target = menu.target}
      {@const pagesWritable =
        isAdmin ||
        target.pageIds.every((pageId) => canWriteReference(pageId))}
      {#if pagesWritable}
        <button
          role="menuitem"
          onclick={() => {
            const pageIds = [...target.pageIds]
            closeContextMenu()
            void duplicatePages(pageIds)
          }}
        >
          Duplicate {target.pageIds.length} pages
        </button>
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
          Move {target.pageIds.length} pages to trash
        </button>
      {/if}
      <button
        role="menuitem"
        onclick={() => {
          closeContextMenu()
          clearSelection()
        }}
      >
        Clear selection
      </button>
    {:else if menu.target.kind === 'folders'}
      {@const target = menu.target as {
        kind: 'folders'
        folderIds: string[]
      }}
      <button
        role="menuitem"
        onclick={() => {
          const folderIds = [...target.folderIds]
          closeContextMenu()
          void duplicateFolders(folderIds)
        }}
      >
        Duplicate {target.folderIds.length} folders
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
        Delete {target.folderIds.length} folders
      </button>
      <button
        role="menuitem"
        onclick={() => {
          closeContextMenu()
          clearSelection()
        }}
      >
        Clear selection
      </button>
    {:else if menu.target.kind === 'folder'}
      {@const target = menu.target as {
        kind: 'folder'
        folderId: string
      }}
      {@const folder = findFolderById(pageTree, target.folderId)}
      {@const canNewPage =
        !!folder &&
        canWriteFolderKey(folder.filter.folder) &&
        !creatingPage &&
        !seeding}
      {@const canNewSubfolder =
        isAdmin && !!folder && !seeding &&
        creatingFolderParentId !== target.folderId}
      {@const canRenameFolder =
        isAdmin && !!folder && !seeding && renamingFolderId !== target.folderId}
      {@const canDeleteFolder =
        isAdmin &&
        !!folder &&
        !creatingPage &&
        !seeding &&
        (target.folderId.includes('.') || indexTree.nodes.length > 1)}
      {#if canNewPage}
        <button
          role="menuitem"
          onclick={() => {
            const folderId = target.folderId
            closeContextMenu()
            newPageInFolder(folderId)
          }}
        >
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
          New subfolder
        </button>
      {/if}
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
            openEmojiPickerAt(x, y, { kind: 'folder', folderId })
          }}
        >
          Change icon
        </button>
        <button
          role="menuitem"
          onclick={() => {
            if (!folder) return
            const selected = folder
            shareFolder(selected)
            setTimeout(closeContextMenu, 0)
          }}
        >
          Share folder
        </button>
      {/if}
      {#if canDeleteFolder}
        <hr />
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
          Delete folder
        </button>
      {/if}
    {:else}
      {@const canNewPage =
        !!selectedFolder &&
        canWriteFolderKey(selectedFolder.filter.folder) &&
        !creatingPage &&
        !seeding}
      {@const canNewFolder = isAdmin && indexReady && !seeding}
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
          Resolve folders
        </button>
      {/if}
    {/if}
  </div>
{/if}

{#if emojiPicker}
  {#await import('./lib/EmojiPicker.svelte') then { default: EmojiPicker }}
    <EmojiPicker
      x={emojiPicker.x}
      y={emojiPicker.y}
      onpick={(emoji) => void chooseEmoji(emoji)}
      onclose={() => (emojiPicker = null)}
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

{#if settingsOpen}
  <div
    class="drawer-backdrop"
    role="presentation"
    onclick={closeSettings}
  ></div>
  <aside class="dev-drawer settings-drawer" aria-label="Settings">
    <header class="settings-header">
      <div>
        <h2>Settings</h2>
        <p class="muted small">Your user and workspace members.</p>
      </div>
      <button
        class="drawer-close"
        onclick={closeSettings}
        aria-label="Close settings"
      >
        ×
      </button>
    </header>
    <div class="settings-tabs" role="tablist" aria-label="Settings sections">
      <button
        type="button"
        role="tab"
        aria-selected={settingsTab === 'user'}
        class:active={settingsTab === 'user'}
        onclick={() => {
          settingsTab = 'user'
          profileUsername = session?.username ?? ''
          profileError = ''
          passwordError = ''
        }}
      >
        User
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={settingsTab === 'offline'}
        class:active={settingsTab === 'offline'}
        onclick={() => {
          settingsTab = 'offline'
          void refreshOfflineStatus()
        }}
      >
        Offline
      </button>
      {#if isAdmin}
        <button
          type="button"
          role="tab"
          aria-selected={settingsTab === 'users'}
          class:active={settingsTab === 'users'}
          onclick={() => {
            settingsTab = 'users'
            void loadUsers()
          }}
        >
          Members
        </button>
      {/if}
    </div>
    <div class="drawer-content settings-content">
      {#if settingsTab === 'user' && session}
        <section class="settings-profile">
          <span
            class="settings-avatar"
            style={`--avatar-color: ${userAvatarColor(session.user_id)}`}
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
                onclick={() => {
                  settingsTab = 'users'
                  void loadUsers()
                }}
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
              <h3>Offline documents</h3>
              <p class="muted small">
                Choose pages to keep on this device. Relations, page metadata,
                and reference targets are saved so access is evaluated by the
                same WASM model while offline.
              </p>
            </div>
            <button
              class="secondary small"
              disabled={offlineBusy || !networkOnline}
              onclick={() => void prefetchOfflineDocuments()}
            >
              {offlineBusy ? 'Downloading…' : 'Download selected'}
            </button>
          </div>
          <div class="settings-row">
            <span>Selected</span>
            <span>
              {offlineDocumentIds.length}
              {offlineDocumentIds.length === 1 ? 'page' : 'pages'}
            </span>
          </div>
          <input
            class="offline-search"
            bind:value={offlineSearch}
            placeholder="Search pages"
            aria-label="Search pages for offline use"
          />
          {#if offlineFilteredCandidates.length === 0}
            <p class="muted small">No pages match.</p>
          {:else}
            <ul class="offline-list">
              {#each offlineFilteredCandidates as document (document.id)}
                {@const status = offlineStatus[document.id] ?? 'idle'}
                <li class="offline-row">
                  <label class="offline-check">
                    <input
                      type="checkbox"
                      checked={offlineDocumentIds.includes(document.id)}
                      onchange={() => toggleOfflineDocument(document.id)}
                    />
                    <span class="offline-title">{pageTitle(document.id)}</span>
                  </label>
                  <span
                    class="offline-state"
                    class:cached={status === 'cached'}
                    class:error={status === 'error'}
                  >
                    {status === 'cached'
                      ? 'Saved'
                      : status === 'caching'
                        ? 'Saving…'
                        : status === 'error'
                          ? 'Unavailable'
                          : 'Not saved'}
                  </span>
                </li>
              {/each}
            </ul>
          {/if}
          {#if !networkOnline}
            <p class="muted small">
              Reconnect to download newly selected pages. The existing offline
              set remains available.
            </p>
          {/if}
        </section>
      {:else if isAdmin}
        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Add member</h3>
              <p class="muted small">
                They can sign in immediately with the password you set.
              </p>
            </div>
          </div>
          <form
            class="settings-password-form"
            onsubmit={(event) => {
              event.preventDefault()
              void createUser()
            }}
          >
            <div class="settings-form-grid">
              <label>
                Username
                <input
                  bind:value={newUsername}
                  autocomplete="off"
                  placeholder="username"
                  required
                />
              </label>
              <label>
                Password
                <input
                  bind:value={newPassword}
                  type="password"
                  autocomplete="new-password"
                  placeholder="password"
                  required
                />
              </label>
              <label>
                Role
                <select bind:value={newUserRole}>
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
            </div>
            <div class="settings-form-actions">
              <button type="submit" disabled={creatingUser}>
                {creatingUser ? 'Adding…' : 'Add member'}
              </button>
            </div>
          </form>
        </section>

        <section class="settings-members">
          <div class="settings-section-head">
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
            <div class="card settings-empty">No members yet.</div>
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
                      style={`--avatar-color: ${userAvatarColor(user.id)}`}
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
                      </div>
                      <div class="user-meta">
                        <span
                          class="role-badge"
                          class:admin={user.role === 'admin'}
                        >
                          {user.role}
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
                            <option value="member">Member</option>
                            <option value="admin">Admin</option>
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
  </aside>
{/if}

{#if shareTarget}
  <button
    type="button"
    class="modal-backdrop"
    aria-label="Close sharing"
    onclick={closeShare}
  ></button>
  <div
    class="share-dialog"
    role="dialog"
    aria-modal="true"
    aria-label={`Share ${shareTarget.label}`}
  >
    <div class="share-header">
      <div>
        <h2>Share “{shareTarget.label}”</h2>
        <p class="muted small">
          {shareTarget.kind === 'folder'
            ? 'Folder access is inherited by subfolders and pages. Blocked entries stop inheritance.'
            : 'Document access overrides inherited folder access.'}
        </p>
      </div>
      <button class="drawer-close" onclick={closeShare}>×</button>
    </div>
    {#if shareError}
      <p class="error">{shareError}</p>
    {/if}
    {#if shareNotice}
      <p class="muted small">{shareNotice}</p>
    {/if}
    {#if usersLoading}
      <p class="muted">Loading users…</p>
    {:else}
      <ul class="share-list">
        <li class="share-row public-share-row">
          <div class="user-identity">
            <strong>Anyone with the link</strong>
            <span class="muted small">Public access</span>
          </div>
          <select
            aria-label="Public access"
            value={shareRelations['*'] ?? ''}
            disabled={shareSaving === '*'}
            onchange={(event) =>
              void updatePublicShareRelation(event.currentTarget.value)}
          >
            <option value="">No public access</option>
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
            <option value="blocked">Blocked</option>
          </select>
        </li>
        {#each managedUsers as user (user.id)}
          <li class="share-row">
            <div class="user-identity">
              <button
                type="button"
                class="inline-user-link user-name-link"
                onclick={() => openUserProfile(user.id)}
              >
                {user.username}
              </button>
              <span class="muted small">
                {user.role}{user.id === session?.user_id ? ' · you' : ''}
              </span>
            </div>
            <select
              aria-label={`Access for ${user.username}`}
              value={shareRelations[user.id] ?? ''}
              disabled={shareSaving === user.id}
              onchange={(event) =>
                void updateShareRelation(user, event.currentTarget.value)}
            >
              <option value="">Inherited / no direct access</option>
              <option value="viewer">Can view</option>
              <option value="editor">Can edit</option>
              <option value="blocked">Blocked</option>
            </select>
          </li>
        {/each}
      </ul>
    {/if}
    <div class="share-footer">
      <button class="secondary" onclick={closeShare}>Done</button>
    </div>
  </div>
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
        {#if seedError}
          <p class="error">{seedError}</p>
        {/if}
        {#if orphanStatus}
          <p class="muted small">{orphanStatus}</p>
        {/if}
        <div class="row wrap">
          <button onclick={() => void newPage()} disabled={creatingPage || seeding}>
            New page
          </button>
          <button
            class="secondary"
            onclick={() => void seedStarterWorkspace()}
            disabled={seeding || seededOnce}
          >
            Create starter pages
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
            bind:value={indexTreeDraft}
            rows="10"
            spellcheck="false"
            placeholder={'{"nodes":[{"name":"Workspace","filter":{"folder":"workspace"}}]}'}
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
                  bind:value={valueDraft}
                  rows="4"
                  spellcheck="false"
                  placeholder={'null, {"nested": true}, "2026-02-30"'}
                ></textarea>
              </label>
              <div class="row wrap">
                <span class="muted small">Invalid-value samples:</span>
                <button class="secondary small" onclick={() => (valueDraft = 'null')}>null</button>
                <button class="secondary small" onclick={() => (valueDraft = '{"nested":true}')}>
                  embedded object
                </button>
                <button class="secondary small" onclick={() => (valueDraft = '"2026-02-30"')}>
                  invalid date
                </button>
                <button
                  class="secondary small"
                  onclick={() => (valueDraft = '"2026-11-24T21:00:00"')}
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
                <select bind:value={valueDraft}>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'array'}
              <label>
                Value JSON array
                <textarea
                  bind:value={valueDraft}
                  rows="3"
                  spellcheck="false"
                  placeholder={'["one", 2, {"$ref":"<document-uuid>","section":"title"}]'}
                ></textarea>
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'number'}
              <label>
                Value
                <input type="number" step="any" bind:value={valueDraft} />
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'date'}
              <label>
                Value
                <input type="date" bind:value={valueDraft} />
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'datetime_tz'}
              <label>
                Value (RFC 3339 with timezone)
                <input bind:value={valueDraft} placeholder="2026-11-24T21:00:00+01:00" />
              </label>
            {:else}
              <label>
                Value
                <input bind:value={valueDraft} />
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
