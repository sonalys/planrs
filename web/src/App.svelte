<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { ApiError, api } from './lib/api'
  import { CHUNK_SIZE } from './lib/chunks'
  import EmojiPicker from './lib/EmojiPicker.svelte'
  import {
    cacheJson,
    isNetworkError,
    queuePropertyPatch,
    readCachedState,
    readJson,
    readPropertyPatches,
    removePropertyPatch,
  } from './lib/offline'
  import {
    cacheRoute,
    parseRoute,
    readCachedRoute,
    routeHash,
    type AppRoute,
  } from './lib/router'
  import PropertyValueEditor from './lib/PropertyValueEditor.svelte'
  import { isRichTextEmpty, richTextToPlainText } from './lib/richText'
  import { fuzzyScore } from './lib/search'
  import {
    DocumentSocket,
    parseSections,
    type DocumentEventMessage,
    type SectionEventMessage,
    type LogEntry,
    type SocketStatus,
    type SubscriptionMode,
  } from './lib/socket'
  import {
    SECTION_TYPES,
    sectionTypeLabel,
    isChecklistView,
    isReferenceAnnotation,
    SIMPLE_SECTION_TYPES,
    viewReferenceSections,
    type ActivityPerson,
    type DocumentActivity,
    type DocumentSummary,
    type SectionType,
    type HistoryEvent,
    type ReferenceAnnotation,
    type SimpleSectionType,
    type Snapshot,
    type ViewSectionType,
    type WhoAmI,
    type AccountSummary,
    type AccessRelation,
    type AuditEntry,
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
    targetId: string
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

  interface ChecklistItemState {
    key: string
    index: number
    targetId: string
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
    checklist: ChecklistEntryOptions[]
    properties?: Record<string, string>
    userProperties?: Record<string, unknown>
  }

  type PageSectionKey = string
  type PageSectionType = 'text' | 'checklist' | 'view'

  interface PageSectionEntry {
    id: string
    type: PageSectionType
    value?: string
  }

  interface PageReference {
    id: string
    section: string | null
    property: string | null
  }

  interface LocalAuth {
    account_id: string
    username: string
    role: string
    salt: string
    verifier: string
  }

  type ContextTarget =
    | { kind: 'page'; pageId: string; folderId: string }
    | { kind: 'pages'; pageIds: string[] }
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
        id: string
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
        ],
      },
    ],
  }
  const DEFAULT_INDEX_TREE_TEXT = JSON.stringify(DEFAULT_INDEX_TREE, null, 2)
  const TRASH_RETENTION_DAYS = 30
  const DEV_TOOLS_ENABLED =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).has('devtools')
  const PAGE_SECTION_TYPES: PageSectionType[] = ['text', 'checklist', 'view']
  const DEFAULT_PAGE_SECTIONS: PageSectionEntry[] = [
    { id: 'text', type: 'text', value: '' },
    { id: 'checklist', type: 'checklist' },
  ]
  const CHECKLIST_HEADING_HTML = '<h1>☑ Checklist</h1>'
  const PROPERTY_TYPES = [
    'string',
    'url',
    'reference',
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
  const INTERNAL_PROPERTY_KEYS = new Set([...STRUCTURAL_PROPERTY_KEYS])
  const PAGE_SECTION_LABELS: Record<PageSectionType, string> = {
    text: 'Text',
    checklist: 'Checklist',
    view: 'View',
  }
  const NEW_SECTION_COMMANDS = [
    { id: 'text', label: 'Text', icon: '¶' },
    { id: 'checklist', label: 'Checklist', icon: '☑' },
  ] as const
  type NewSectionCommandId = (typeof NEW_SECTION_COMMANDS)[number]['id']
  const CHECKLIST_CONTENT_TYPE = 'checklist'
  const CHECKLIST_SECTION: ViewSectionType = {
    type: 'view',
    content_type: CHECKLIST_CONTENT_TYPE,
    sections: {
      label: { name: 'Label', type: 'string', target: 'label' },
      done: { name: 'Done', type: 'boolean', target: 'done' },
    },
  }
  const PAGE_TEMPLATE_SECTIONS: Record<string, SectionType> = {
    checklist: CHECKLIST_SECTION,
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
  let collabUser = $state<{ name: string; color: string } | null>(null)
  let collabUpdateTarget: { socket: DocumentSocket; token: number } | null = null
  let collabUpdateBuffer: Uint8Array[] = []
  let collabUpdateTimer: ReturnType<typeof setTimeout> | null = null
  const COLLAB_SEND_DELAY = 40
  let awarenessUsers = $state<Array<{ clientId: number; name: string; color: string }>>(
    [],
  )
  let pageActivity = $state<DocumentActivity | null>(null)
  let activityOpen = $state(false)
  let auditEntries = $state<AuditEntry[]>([])
  let auditActors = $state<ActivityPerson[]>([])
  let auditActorFilter = $state('')
  let auditLoading = $state(false)
  let auditError = $state('')
  let auditRequest = 0

  let documents = $state<DocumentSummary[]>(
    readJson<DocumentSummary[]>('documents', []),
  )
  let selectedId = $state<string | null>(null)
  let pageCanWrite = $state(true)
  let pageAccessCache = $state<
    Record<string, { read: boolean; write: boolean }>
  >(readJson('pageAccess', {}))
  let documentMetadata = $state<Record<string, DocumentSummary>>({})
  let documentDeletedAt = $state<Record<string, string | null>>({})

  let pageTitles = $state<Record<string, string>>(
    readJson<Record<string, string>>('pageTitles', {}),
  )
  const metadataSockets = new Map<string, DocumentSocket>()
  let seeding = $state(false)
  let seededOnce = $state(false)
  let seedError = $state('')
  let creatingPage = $state(false)
  let devToolsOpen = $state(false)

  let indexId = $state<string | null>(readJson<string | null>('indexId', null))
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
  let pageFolderMap = $state<Record<string, string>>({})
  let selectedFolderId = $state<string | null>(null)
  let networkOnline = $state(
    typeof navigator === 'undefined' || navigator.onLine,
  )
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
  let renamingPageId = $state<string | null>(null)
  let pageRenameDraft = $state('')
  let selectedPageIds = $state<string[]>([])
  let selectionAnchorId = $state<string | null>(null)
  let selectedFolderIds = $state<string[]>([])
  let folderSelectionAnchorId = $state<string | null>(null)
  let bulkBusy = $state(false)
  let contextMenu = $state<{
    x: number
    y: number
    target: ContextTarget
  } | null>(null)
  type EmojiTarget =
    | { kind: 'page'; pageId: string }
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
    | { kind: 'pages'; ids: string[] }
    | { kind: 'folders'; ids: string[] }
    | null
  >(null)
  let dropTargetId = $state<string | null>(null)
  let treeResolving = $state(false)
  let treeError = $state('')
  let orphanStatus = $state('')
  let orphanRunning = $state(false)
  let resolvedPageIds = $state<string[]>([])
  let treeResolveToken = 0

  let trashOpen = $state(false)
  let trashDocuments = $state<DocumentSummary[]>([])
  let trashLoading = $state(false)
  let trashError = $state('')

  let documentSearchQuery = $state('')

  let settingsOpen = $state(false)
  let settingsTab = $state<'account' | 'users'>('account')
  let accountUsers = $state<AccountSummary[]>([])
  let settingsUsers = $derived(
    [...accountUsers].sort((left, right) => {
      const leftSelf = left.id === session?.account_id
      const rightSelf = right.id === session?.account_id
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
    id: string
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
    id: string
    label: string
  } | null>(null)
  let shareRelations = $state<Record<string, string>>({})
  let shareSaving = $state<string | null>(null)
  let shareError = $state('')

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
  let pageSectionDrop = $state<{
    key: PageSectionKey
    after: boolean
  } | null>(null)
  let newSectionAfterKey = $state<PageSectionKey | null>(null)
  let newSectionDraft = $state('')
  let newSectionMenuIndex = $state(0)
  let richTextReferences = $state<Record<string, PageReference[]>>({})
  let referenceValues = $state<Record<string, string>>({})
  const referenceValueSockets = new Map<string, DocumentSocket>()
  const referenceRawValues = new Map<string, unknown>()
  const referenceDependencies = new Map<string, string[]>()
  let sectionDrafts = $state<Record<string, string>>({})
  const sectionSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let propertyDrafts = $state<Record<string, string>>({})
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
  let checklistSourceId = $derived(checklistSourceRef?.$ref ?? '')
  let checklistSourceSection = $derived(
    checklistSourceRef?.section ?? 'checklist',
  )
  let linkedChecklistAnnotations = $state<ReferenceAnnotation[]>([])
  let linkedChecklistItemValues = $state<
    Record<string, { label: string; done: boolean }>
  >({})
  let linkedChecklistSocket: DocumentSocket | null = null
  const linkedChecklistItemSockets = new Map<string, DocumentSocket>()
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
  let localChecklistItems = $derived.by(() => {
    const config = checklistSection
    return checklistRefs.map(({ index, annotation, key }) => {
      const state = references.find((item) => item.key === key)
      const documentValue = state?.value as Snapshot | undefined
      const values = state?.values ?? documentValue?.sections
      const label =
        config && values ? values[config.sections.label.target] : undefined
      const done =
        config && values ? values[config.sections.done.target] : undefined
      return {
        key,
        index,
        targetId: annotation.$ref,
        label: state?.redacted
          ? REDACTED_REFERENCE
          : typeof label === 'string'
            ? label
            : '',
        done: state?.redacted ? false : done === true,
        loaded: values !== undefined || state?.redacted === true,
        status: state?.status ?? 'connecting',
        error: state?.error,
      }
    })
  })
  let linkedChecklistItems = $derived(
    linkedChecklistAnnotations.map((annotation, index) => {
      const values = linkedChecklistItemValues[annotation.$ref]
      return {
        key: `linked:${annotation.$ref}`,
        index,
        targetId: annotation.$ref,
        label: values?.label ?? '',
        done: values?.done === true,
        loaded: values !== undefined,
        status: values ? ('live' as const) : ('connecting' as const),
        error: undefined,
      }
    }),
  )
  let checklistItems = $derived(
    checklistSourceId ? linkedChecklistItems : localChecklistItems,
  )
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

  function copySectionLink(focusKey: string): void {
    focusedSectionKey = focusKey
    const folder = findFolderById(pageTree, selectedFolderId)
    const hash = routeHash(folderRouteKey(folder), selectedId, focusKey)
    applyRouteUrl(hash)
    restoreFocusKey(focusKey)
    void copyLinkHash(hash, 'Section link copied.')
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
      const salt = crypto.randomUUID()
      const verifier = localCredentialVerifier(password, salt)
      localAuth = {
        account_id: session.account_id,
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
      account_id: localAuth.account_id,
      username: localAuth.username,
      role: localAuth.role,
    }
    networkOnline = false
    offlineLoginAvailable = false
    publicMode = false
    loginError = ''
    cacheJson('session', session)
    refreshCollaborationIdentity()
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
          content_type: 'checklist',
          parent: checklistSourceId || selectedId || undefined,
        }),
      )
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
      let allowed = false
      if (route.pageId) {
        const access = await api.getDocumentAccess(route.pageId)
        allowed = access.read
      }
      const relations = await api.getMyAccessRelations()
      if (
        !allowed &&
        route.folderKey &&
        !route.folderKey.startsWith('node~')
      ) {
        const control = new WasmAccessControl(
          'public',
          JSON.stringify(relations),
          '[]',
        )
        allowed = control.canReadFolder(route.folderKey)
      }
      if (!allowed) {
        loginError = LINK_UNAVAILABLE
        return false
      }
      accessRelations = relations
      publicMode = true
      networkOnline = true
      pendingRoute = route
      refreshCollaborationIdentity()
      rebuildAccessControl()
      await loadPublicWorkspace()
      return true
    } catch {
      publicMode = false
      accessRelations = []
      loginError = LINK_UNAVAILABLE
      rebuildAccessControl()
      return false
    }
  }

  async function refreshAccessRelations(): Promise<void> {
    if (!networkOnline || (!session && !publicMode)) {
      if (!session && !publicMode) accessRelations = []
      rebuildAccessControl()
      return
    }
    try {
      accessRelations = await api.getMyAccessRelations()
      cacheJson('accessRelations', accessRelations)
    } catch (error) {
      if (handleUnauthorized(error)) return
      if (isNetworkError(error)) networkOnline = false
    }
    rebuildAccessControl()
  }

  function documentSummary(documentId: string): DocumentSummary | null {
    return (
      documentsById.get(documentId) ??
      documentMetadata[documentId] ??
      (selectedId === documentId ? selectedDocument : null)
    )
  }

  function isDocumentTrashed(documentId: string): boolean {
    if (documentId in documentDeletedAt) {
      return documentDeletedAt[documentId] != null
    }
    return documentSummary(documentId)?.deleted_at != null
  }

  function cachedWriteAccess(documentId: string): boolean {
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
  function canWriteLocally(documentId: string | null | undefined = selectedId): boolean {
    if (!documentId) return false
    if (isDocumentTrashed(documentId)) return false
    return canWriteReference(documentId)
  }

  function requireLocalWrite(
    documentId: string | null | undefined = selectedId,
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
   * Resolve access for a document that may not be in the cached document list
   * yet (for example a checklist item or a reference target). `undefined`
   * means the WASM core is unavailable, `null` means no metadata was found.
   */
  function referenceAccessControl(
    id: string,
    parentId?: string,
  ): WasmAccessControl | null | undefined {
    const extra: DocumentMetaJson[] = parentId
      ? [
          documentMeta(id, {
            content_type: 'checklist',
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
    id: string | null | undefined,
    parentId?: string,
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
    id: string | null | undefined,
    parentId?: string,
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
    return DEFAULT_PAGE_SECTIONS.map((section) => ({ ...section }))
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
      if (id === '' || type === null || seenIds.has(id)) continue
      if (type !== 'text') {
        if (id !== type || seenTypes.has(type)) continue
        seenTypes.add(type)
      }
      seenIds.add(id)
      const section: PageSectionEntry = { id, type }
      if (type === 'text') {
        section.value = typeof record.value === 'string' ? record.value : ''
      }
      sections.push(section)
    }
    return sections
  }

  function pageSectionLabel(section: PageSectionEntry | PageSectionKey): string {
    const entry =
      typeof section === 'string' ? findPageSection(section) : section
    return entry ? (PAGE_SECTION_LABELS[entry.type] ?? 'Text') : 'Section'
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

  function pageTitle(id: string): string {
    const known = pageTitles[id]
    if (known) return known
    const title = documentSummary(id)?.properties.title
    return typeof title === 'string' && title.trim() !== ''
      ? title.trim()
      : '📄 Untitled'
  }

  async function resolveReferenceValue(
    id: string,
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
    id: string,
    property: string,
  ): Promise<string> {
    if (!canReadReference(id)) return REDACTED_REFERENCE
    let summary = documentSummary(id)
    if (!summary) {
      try {
        summary = await api.getDocument(id)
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
      return {
        path,
        label:
          depth === 0
            ? (segments[0] ?? path)
            : (segments[segments.length - 1] ?? path),
        depth,
        value: propertyPathLabel(properties, path),
        type: propertyEntry(propertyValueAtPath(properties, path)).type,
      }
    })
  }

  function referenceProperties(id: string) {
    const properties = (documentSummary(id)?.properties ?? {}) as Record<
      string,
      unknown
    >
    return referencePropertyOptions(properties)
  }

  async function loadReferenceTarget(id: string): Promise<{
    properties: ReturnType<typeof referencePropertyOptions>
    sections: Array<{ key: string; label: string; value: string }>
  }> {
    let summary = documentSummary(id)
    try {
      summary = await api.getDocument(id)
      documentMetadata = { ...documentMetadata, [id]: summary }
    } catch {
      // Fall back to the cached summary.
    }
    const properties = (summary?.properties ?? {}) as Record<string, unknown>
    let sections: Array<{ key: string; label: string; value: string }> = []
    try {
      const state = await readPageState(id)
      const document = new WasmCrdtDocument()
      document.loadSnapshot(state)
      const snapshot = parseSnapshot(document)
      const shapeSections = snapshot.shape?.sections ?? {}
      sections = Object.keys(snapshot.sections)
        .filter(
          (key) =>
            key !== 'properties' &&
            key !== 'scratch' &&
            key !== 'icon' &&
            key !== 'title',
        )
        .filter((key) => {
          const shape = shapeSections[key]
          if (shape !== undefined) return shape === 'string'
          return typeof snapshot.sections[key] === 'string'
        })
        .map((key) => {
          const label = key === 'checklist' ? 'Checklist' : `Section ${key.slice(0, 8)}`
          const raw = snapshot.sections[key]
          const value =
            typeof raw === 'string'
              ? richTextToPlainText(raw).replace(/\s+/g, ' ').trim()
              : ''
          return { key, label, value }
        })
    } catch {
      sections = []
    }
    return {
      properties: referencePropertyOptions(properties),
      sections,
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

  function firstFolderWithFilter(
    folders: ResolvedFolder[],
  ): ResolvedFolder | null {
    for (const folder of folders) {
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
          id: `${folder.id}:${page.id}`,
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

  function folderRouteKey(folder: ResolvedFolder | null): string | null {
    if (!folder) return null
    const key = folder.filter.folder
    return typeof key === 'string' && key.trim() !== ''
      ? key
      : `node~${folder.id}`
  }

  function findFolderByRouteKey(key: string): ResolvedFolder | null {
    if (key.startsWith('node~')) {
      return findFolderById(pageTree, key.slice('node~'.length))
    }
    return findFolderByFilterKey(pageTree, key)
  }

  function currentRouteHash(): string {
    const folder = findFolderById(pageTree, selectedFolderId)
    return routeHash(
      folderRouteKey(folder),
      selectedId,
      selectedId ? focusedSectionKey : null,
    )
  }

  function pushRoute(
    pageId: string | null,
    folderId: string | null,
    focus: string | null = null,
  ): void {
    const folder = findFolderById(pageTree, folderId)
    const hash = routeHash(folderRouteKey(folder), pageId, focus)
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
        '[data-focus-key], .tiptap-bubble-menu, .rich-text-toolbar, .rich-text-link-panel, .rich-text-colors',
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

  function restoreFocusKey(key: string | null, attempt = 0): void {
    if (!key || focusedSectionKey !== key) return
    const element = focusElementForKey(key)
    if (!element) {
      if (attempt < 40) {
        setTimeout(() => restoreFocusKey(key, attempt + 1), 50)
      }
      return
    }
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
      if (route.pageId) {
        try {
          const access = await api.getDocumentAccess(route.pageId)
          if (!access.read) {
            leavePublicMode()
            loginError = LINK_UNAVAILABLE
            return false
          }
        } catch {
          leavePublicMode()
          loginError = LINK_UNAVAILABLE
          return false
        }
      } else if (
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
          const summary = await api.getDocument(route.pageId)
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
    if (!initialRouteDone || routeApplying) return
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
          if (collabAwareness) {
            sendLocalAwareness(token)
            socket?.requestAwareness()
          }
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

  function collaborationIdentity(): { name: string; color: string } {
    const id = session?.account_id ?? 'public'
    const username =
      session?.username?.trim() || (publicMode ? 'Guest' : '')
    let hash = 0
    for (let index = 0; index < id.length; index += 1) {
      hash = (hash * 31 + id.charCodeAt(index)) >>> 0
    }
    return {
      name: username || `User ${id.slice(0, 6)}`,
      color: COLLAB_COLORS[hash % COLLAB_COLORS.length]!,
    }
  }

  function displayUsername(): string {
    return collaborationIdentity().name
  }

  function refreshAwarenessUsers(awareness: Awareness): void {
    const seen = new Set<string>()
    const users: Array<{ clientId: number; name: string; color: string }> = []
    for (const [clientId, state] of awareness.getStates()) {
      if (clientId === awareness.clientID) continue
      const user = state.user as
        | { name?: unknown; color?: unknown }
        | undefined
      const name =
        typeof user?.name === 'string' ? user.name.trim() : ''
      if (name === '') continue
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      users.push({
        clientId,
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
    if (settingsOpen && settingsTab === 'account') {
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

  async function connectDocument(id: string, kind: ModeKind = mode): Promise<void> {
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
    propertyDrafts = {}
    newPropertyName = ''
    newPropertyValue = ''
    newPropertyType = 'string'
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
      let writeAccess = pageCanWrite
      try {
        const access = await api.getDocumentAccess(id)
        if (token !== connectToken) return
        documentDeletedAt = {
          ...documentDeletedAt,
          [id]: access.deleted_at,
        }
        writeAccess = access.write && access.deleted_at === null
        pageAccessCache = {
          ...pageAccessCache,
          [id]: { read: access.read, write: writeAccess },
        }
        cacheJson('pageAccess', pageAccessCache)
      } catch (error) {
        if (handleUnauthorized(error)) return
        // Offline or a transient failure: resolve from the WASM auth core
        // using cached roles, relations, and document metadata. The API still
        // enforces permissions when updates sync.
        writeAccess = cachedWriteAccess(id)
      }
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
        const target = refTarget.trim()
        if (target === '') {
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

  async function setPageIcon(id: string, emoji: string): Promise<void> {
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
    config: ViewSectionType,
    label: string,
    done: boolean,
    parentId?: string,
  ): Promise<ReferenceAnnotation> {
    const labelSection = config.sections.label
    const doneSection = config.sections.done
    if (!labelSection || !doneSection) {
      throw new Error('Checklist view needs label and done sections')
    }
    const document = await api.createDocument({
      content_type: config.content_type,
      ...(parentId ? { parent: parentId } : {}),
    })
    const sections: Record<string, SimpleSectionType> = {}
    for (const section of Object.values(config.sections)) {
      sections[section.target] = section.type
    }
    await withDocumentSocket(
      document.id,
      (checklistDocument, checklistSocket) => {
        const shapeUpdate = checklistDocument.defineShape(
          'checklist-item',
          JSON.stringify(sections),
        )
        if (shapeUpdate.length > 0) checklistSocket.sendUpdate(shapeUpdate)
        writeTemplateSection(
          checklistDocument,
          checklistSocket,
          labelSection.target,
          label,
        )
        writeTemplateSection(
          checklistDocument,
          checklistSocket,
          doneSection.target,
          done,
        )
      },
      labelSection.target,
    )
    return {
      $ref: document.id,
      sections: viewReferenceSections(config),
    }
  }

  function stopLinkedChecklist(): void {
    linkedChecklistSocket?.close()
    linkedChecklistSocket = null
    for (const socket of linkedChecklistItemSockets.values()) socket.close()
    linkedChecklistItemSockets.clear()
    linkedChecklistAnnotations = []
    linkedChecklistItemValues = {}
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
    }
    for (const id of active) {
      if (linkedChecklistItemSockets.has(id)) continue
      if (!canReadReference(id, checklistSourceId || selectedId || undefined)) {
        linkedChecklistItemValues = {
          ...linkedChecklistItemValues,
          [id]: { label: REDACTED_REFERENCE, done: false },
        }
        continue
      }
      const socket = new DocumentSocket(
        id,
        {
          kind: 'sections',
          sections: [
            CHECKLIST_SECTION.sections.label.target,
            CHECKLIST_SECTION.sections.done.target,
          ],
        },
        {
          canWrite: () => false,
          onSectionEvent(event) {
            const values = { ...linkedChecklistItemValues }
            const current = values[id] ?? { label: '', done: false }
            if (event.section === CHECKLIST_SECTION.sections.label.target) {
              current.label =
                typeof event.value === 'string'
                  ? event.value
                  : current.label
            } else if (event.section === CHECKLIST_SECTION.sections.done.target) {
              current.done = event.value === true
            } else {
              return
            }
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
    sourceId: string,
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
    connectLinkedChecklist(source, sourceSection)
    return () => stopLinkedChecklist()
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

  async function updateChecklistSection(
    item: ChecklistItemState,
    section: string,
    value: unknown,
  ): Promise<void> {
    if (!checklistItemCanWrite(item)) {
      showNotice('You have read-only access to this checklist item.')
      return
    }
    const resolver = resolvers.get(item.key)
    if (resolver && item.status === 'live') {
      try {
        resolver.send({
          type: 'set_section',
          operation: { section, value },
        })
        const current = references.find((entry) => entry.key === item.key)
        if (current) {
          if (current.sections.length > 1) {
            patchReference(item.key, {
              values: { ...(current.values ?? {}), [section]: value },
            })
          } else if (current.sections.length === 1) {
            patchReference(item.key, { value, present: true })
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
          const update = checklistDocument.setSection(
            section,
            JSON.stringify(value),
          )
          if (update.length > 0) checklistSocket.sendUpdate(update)
        },
        section,
      )
    } catch (error) {
      editorError = errorText(error)
    }
  }

  async function addChecklistItem(): Promise<void> {
    if (!requirePageWrite()) return
    if (!checklistSourceCanWrite()) {
      showNotice('You have read-only access to this checklist.')
      return
    }
    if (!requireOnline('Adding a checklist item')) return
    const config = checklistSourceId ? CHECKLIST_SECTION : checklistSection
    if (!isTemplatePage || !config) return
    try {
      const reference = await createChecklistDocument(
        config,
        'New task',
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
      await tick()
      const inputs = document.querySelectorAll<HTMLElement>(
        '.check-label-editor .rich-text-content',
      )
      const lastInput = inputs[inputs.length - 1]
      lastInput?.focus()
      if (lastInput) {
        const range = document.createRange()
        range.selectNodeContents(lastInput)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
      }
    } catch (error) {
      editorError = errorText(error)
    }
  }

  async function toggleChecklist(item: ChecklistItemState): Promise<void> {
    const config = checklistSourceId ? CHECKLIST_SECTION : checklistSection
    if (!config) return
    await updateChecklistSection(item, config.sections.done.target, !item.done)
  }

  async function saveChecklistLabel(
    item: ChecklistItemState,
    value: string,
  ): Promise<void> {
    const config = checklistSourceId ? CHECKLIST_SECTION : checklistSection
    if (!config || item.label === value) return
    await updateChecklistSection(item, config.sections.label.target, value)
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
    try {
      await api.deleteDocument(item.targetId)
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
    id: string,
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
    id: string,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary | null> {
    if (!requireLocalWrite(id)) return null
    if (!networkOnline) {
      applyLocalProperties(id, properties)
      queuePropertyPatch(id, properties)
      return documents.find((document) => document.id === id) ?? null
    }
    try {
      const updated = await api.updateDocumentProperties(id, properties)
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
          const updated = await api.updateDocumentProperties(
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
      return typeof reference?.$ref === 'string'
        ? pageTitle(reference.$ref)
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
    if (type === 'reference') {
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
    return NEW_SECTION_COMMANDS.filter((command) => {
      if (
        command.id !== 'text' &&
        pageSections.some((section) => section.type === command.id)
      ) {
        return false
      }
      return query === '' || command.label.toLowerCase().includes(query)
    })
  }

  async function insertBuiltInBlockAfter(
    id: NewSectionCommandId,
    afterKey: PageSectionKey,
  ): Promise<void> {
    if (id === 'text') {
      await addSectionAfter(afterKey)
      return
    }
    if (pageSections.some((section) => section.type === id)) {
      showNotice(`${pageSectionLabel(id)} already exists.`)
      return
    }
    const index = pageSectionIndex(afterKey)
    await insertPageSection(
      index >= 0 ? index + 1 : pageSections.length,
      { id, type: id },
    )
  }

  function chooseNewSectionCommand(id: NewSectionCommandId): void {
    const afterKey = newSectionAfterKey
    cancelNewSection()
    if (!afterKey) return
    void insertBuiltInBlockAfter(id, afterKey)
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
        if (command) chooseNewSectionCommand(command.id)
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
      if (id === '') continue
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
    if (path.has(key) || path.size > 8) {
      return referenceDisplayValue(raw)
    }
    if (typeof raw === 'string' && raw.includes('data-doc-ref')) {
      const container = document.createElement('div')
      container.innerHTML = raw
      const nextPath = new Set(path)
      nextPath.add(key)
      for (const element of container.querySelectorAll('[data-doc-ref]')) {
        const id = element.getAttribute('data-doc-ref') ?? ''
        if (id === '') continue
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
    if (key === 'checklist') return 'checklist:heading'
    if (isPageSectionKey(key)) return key
    return null
  }

  function linkChecklistSource(option: { id: string; title: string }): void {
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

  async function addSectionAfter(
    afterKey: PageSectionKey,
    value = '',
  ): Promise<void> {
    if (!requirePageWrite()) return
    const id = crypto.randomUUID()
    const index = pageSectionIndex(afterKey)
    const saved = await insertPageSection(
      index >= 0 ? index + 1 : pageSections.length,
      { id, type: 'text', value },
    )
    if (!saved) return
    await tick()
    document
      .querySelector<HTMLElement>(
        `[data-page-section="${CSS.escape(id)}"] .rich-text-content`,
      )
      ?.focus()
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

  async function removeSection(section: PageSectionEntry): Promise<void> {
    const timer = sectionSaveTimers.get(section.id)
    if (timer) {
      clearTimeout(timer)
      sectionSaveTimers.delete(section.id)
    }
    const drafts = { ...sectionDrafts }
    delete drafts[section.id]
    sectionDrafts = drafts
    removeRichTextReferences(section.id)
    if (section.type === 'checklist') {
      removeRichTextReferences('checklist:heading')
      for (const item of checklistItems) {
        removeRichTextReferences(`checklist:${item.targetId}`)
      }
    }
    await removePageSection(section.id)
  }

  function confirmRemoveSection(id: PageSectionKey): void {
    if (!requirePageWrite()) return
    const section = findPageSection(id)
    if (!section) return
    if (section.type === 'text') {
      if (isRichTextEmpty(section.value ?? '')) {
        void removeSection(section)
        return
      }
      requestConfirm({
        title: 'Remove section?',
        message: 'The text in this section will be removed from the page.',
        confirmLabel: 'Remove section',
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

  function reorderPageSection(
    sourceKey: PageSectionKey,
    targetKey: PageSectionKey,
    after: boolean,
  ): void {
    const sourceIndex = pageSectionIndex(sourceKey)
    const targetIndex = pageSectionIndex(targetKey)
    if (
      sourceIndex < 0 ||
      targetIndex < 0 ||
      sourceIndex === targetIndex
    ) {
      return
    }
    let insertIndex = after ? targetIndex + 1 : targetIndex
    if (sourceIndex < insertIndex) insertIndex -= 1
    insertIndex = Math.min(insertIndex, pageSections.length - 1)
    void movePageSectionTo(sourceKey, insertIndex)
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

  function dragOverPageSection(event: DragEvent, key: PageSectionKey): void {
    if (!pageSectionDrag || pageSectionDrag === key) return
    event.preventDefault()
    const block = event.currentTarget as HTMLElement
    const rect = block.getBoundingClientRect()
    pageSectionDrop = {
      key,
      after: event.clientY > rect.top + rect.height / 2,
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function dropPageSection(event: DragEvent, key: PageSectionKey): void {
    if (!pageSectionDrag) return
    event.preventDefault()
    const sourceKey = pageSectionDrag
    const drop = pageSectionDrop
    endPageSectionDrag()
    reorderPageSection(
      sourceKey,
      key,
      drop?.key === key ? drop.after : false,
    )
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
        state = {
          key,
          sourceSection: info.sourceSection,
          sourceIndex: info.sourceIndex,
          targetId: info.targetId,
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
        if (status === 'open') patchReference(key, { status: 'live' })
        else if (status === 'error') patchReference(key, { status: 'error' })
        else if (status === 'closed') patchReference(key, { status: 'closed' })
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
    let cursor: string | null = null
    for (let page = 0; page < 20; page += 1) {
      const result = await api.listDocuments(cursor, 100, properties)
      pages.push(...result.items)
      if (!result.next_cursor) break
      cursor = result.next_cursor
    }
    return pages
  }

  async function loadAllPagesIntoState(): Promise<DocumentSummary[]> {
    try {
      const all = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
      documents = all
      cacheJson('documents', all)
      if (networkOnline) syncPageTitles(all)
      rebuildAccessControl()
      return all
    } catch (error) {
      if (!isNetworkError(error)) throw error
      const cached = readJson<DocumentSummary[]>('documents', [])
      if (cached.length === 0) {
        throw new Error('The workspace has not been cached for offline use yet.')
      }
      documents = filterReadableDocuments(cached)
      rebuildAccessControl()
      return documents
    }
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

    const pages = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
    let index: DocumentSummary
    try {
      index = await api.createDocument({ content_type: INDEX_CONTENT_TYPE })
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

  async function connectIndex(id: string): Promise<void> {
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
      await resolvePageTree()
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
        await resolvePageTree()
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
    propertyDrafts = {}
    newPropertyName = ''
    newPropertyValue = ''
    newPropertyType = 'string'
    stopReferenceValueSubscriptions()
    stopReferenceResolvers(true)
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
      const orphans = pages.filter((page) => !resolved.has(page.id))
      if (orphans.length === 0) {
        orphanStatus = 'No orphaned pages.'
        return
      }
      const deleted: string[] = []
      for (const page of orphans) {
        try {
          await api.deleteDocument(page.id)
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

  async function resolvePageTree(): Promise<void> {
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
      const all = await loadAllPagesIntoState()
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
      resolvedPageIds = [...seen].sort()
      if (networkOnline) {
        await cleanupOrphanedPages(seen, all)
      }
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
      if (!findFolderById(folders, selectedFolderId)) {
        selectedFolderId = firstFolderWithFilter(folders)?.id ?? null
      }
      if (!selectedId) {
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

  function startPageRename(id: string): void {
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

  async function renamePage(id: string, title: string): Promise<void> {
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

  function confirmTrashPage(id: string): void {
    requestConfirm({
      title: 'Move page to trash?',
      message: `"${pageTitle(id)}" will be moved to Trash. Trashed pages are permanently deleted after 30 days.`,
      confirmLabel: 'Move to trash',
      action: () => trashPageById(id),
    })
  }

  function confirmTrashPages(ids: string[]): void {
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
    pageIds: string[],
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

  function beginPageDrag(event: DragEvent, pageId: string): void {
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
    await resolvePageTree()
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
      const page = await api.listDocuments(
        null,
        100,
        { content_type: PAGE_CONTENT_TYPE },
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

  function openSettings(tab: 'account' | 'users' = 'account'): void {
    if (!session) return
    mobileSidebarOpen = false
    trashOpen = false
    devToolsOpen = false
    settingsOpen = true
    settingsTab = tab === 'users' && !isAdmin ? 'account' : tab
    profileError = ''
    passwordError = ''
    profilePassword = ''
    profilePasswordConfirm = ''
    if (settingsTab === 'account') {
      profileUsername = session?.username ?? ''
    } else {
      void loadUsers()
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
      const updated = await api.updateAccount(session.account_id, {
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
      await api.updateAccount(session.account_id, {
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

  function accountAvatarColor(id: string): string {
    let hash = 0
    for (let index = 0; index < id.length; index += 1) {
      hash = (hash * 31 + id.charCodeAt(index)) >>> 0
    }
    return COLLAB_COLORS[hash % COLLAB_COLORS.length] ?? 'var(--accent)'
  }

  function accountInitial(user: AccountSummary): string {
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
      accountUsers = await api.listAccounts()
      if (!accountUsers.some((user) => user.id === session?.account_id)) {
        await api.whoami().then((fresh) => {
          session = fresh
          cacheJson('session', fresh)
        })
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
      const created = await api.createAccount(
        username,
        newPassword,
        newUserRole,
      )
      accountUsers = [...accountUsers, created].sort((left, right) =>
        left.username.localeCompare(right.username),
      )
      newUsername = ''
      newPassword = ''
      newUserRole = 'member'
      showNotice(`Added ${created.username}.`)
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

  function startUserEdit(user: AccountSummary): void {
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
        edit.id !== session?.account_id &&
        edit.role !==
          accountUsers.find((user) => user.id === edit.id)?.role
      const updated = await api.updateAccount(edit.id, {
        username,
        ...(edit.password !== '' ? { password: edit.password } : {}),
        ...(roleChange ? { role: edit.role } : {}),
      })
      accountUsers = accountUsers
        .map((user) => (user.id === updated.id ? updated : user))
        .sort((left, right) => left.username.localeCompare(right.username))
      if (session?.account_id === updated.id) {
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

  function removeUser(user: AccountSummary): void {
    if (!isAdmin) {
      usersError = 'Only admins can remove users.'
      return
    }
    if (user.id === session?.account_id) {
      usersError = 'You cannot remove your own account.'
      return
    }
    if (accountUsers.length <= 1) {
      usersError = 'At least one account is required.'
      return
    }
    requestConfirm({
      title: `Remove ${user.username}?`,
      message:
        'Their sessions will be signed out. Document history keeps the old account id.',
      confirmLabel: 'Remove user',
      action: async () => {
        try {
          await api.deleteAccount(user.id)
          accountUsers = accountUsers.filter((entry) => entry.id !== user.id)
          if (editingUser?.id === user.id) editingUser = null
          showNotice(`Removed ${user.username}.`)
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

  function sharePageById(pageId: string): void {
    if (!isAdmin) return
    void openShare({
      kind: 'document',
      id: pageId,
      label: pageTitle(pageId),
    })
  }

  function shareFolder(folder: ResolvedFolder): void {
    if (!isAdmin) return
    const key = folder.filter.folder
    if (!key) {
      showNotice('This folder has no folder key to share.')
      return
    }
    void openShare({ kind: 'folder', id: key, label: folder.name })
  }

  async function openShare(target: {
    kind: 'document' | 'folder'
    id: string
    label: string
  }): Promise<void> {
    if (!isAdmin) return
    if (
      !networkOnline ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    ) {
      showNotice('Sharing changes require a connection.')
      return
    }
    shareTarget = target
    shareError = ''
    shareRelations = {}
    await loadUsers()
    if (!shareTarget || shareTarget.id !== target.id) return
    try {
      const relations = await api.listAccessRelations(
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
      shareError = isNetworkError(error)
        ? 'Sharing needs a connection.'
        : errorText(error)
    }
  }

  function closeShare(): void {
    shareTarget = null
    shareRelations = {}
    shareSaving = null
    shareError = ''
  }

  async function updateShareRelation(
    user: AccountSummary,
    relation: string,
  ): Promise<void> {
    const target = shareTarget
    if (!target) return
    if (
      !networkOnline ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    ) {
      shareError = 'Sharing changes require a connection.'
      return
    }
    shareSaving = user.id
    shareError = ''
    try {
      if (relation === '') {
        await api.deleteAccessRelation(target.kind, target.id, user.id)
        const next = { ...shareRelations }
        delete next[user.id]
        shareRelations = next
      } else if (
        relation === 'viewer' ||
        relation === 'editor' ||
        relation === 'blocked'
      ) {
        await api.setAccessRelation(
          target.kind,
          target.id,
          user.id,
          relation,
        )
        shareRelations = { ...shareRelations, [user.id]: relation }
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      shareError = errorText(error)
    } finally {
      shareSaving = null
    }
  }

  async function updatePublicShareRelation(relation: string): Promise<void> {
    const target = shareTarget
    if (!target) return
    if (
      !networkOnline ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    ) {
      shareError = 'Sharing changes require a connection.'
      return
    }
    shareSaving = '*'
    shareError = ''
    try {
      if (relation === '') {
        await api.deleteAccessRelation(target.kind, target.id, '*')
        const next = { ...shareRelations }
        delete next['*']
        shareRelations = next
      } else if (
        relation === 'viewer' ||
        relation === 'editor' ||
        relation === 'blocked'
      ) {
        await api.setAccessRelation(
          target.kind,
          target.id,
          '*',
          relation,
        )
        shareRelations = { ...shareRelations, '*': relation }
      }
    } catch (error) {
      if (handleUnauthorized(error)) {
        closeShare()
        return
      }
      shareError = errorText(error)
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

  async function restoreTrashedPage(id: string): Promise<void> {
    if (!requireOnline('Restoring a page')) return
    try {
      const restored = await api.restoreDocument(id)
      documentMetadata = { ...documentMetadata, [id]: restored }
      documentDeletedAt = {
        ...documentDeletedAt,
        [id]: restored.deleted_at,
      }
      trashDocuments = trashDocuments.filter((page) => page.id !== id)
      await resolvePageTree()
      await loadTrash()
      if (selectedId === id) {
        await connectDocument(id, mode)
      }
      showNotice('Page restored. It reappears only if it matches a folder filter.')
    } catch (error) {
      trashError = errorText(error)
    }
  }

  async function deletePageIds(ids: string[]): Promise<void> {
    if (!requireOnline('Moving pages to trash')) return
    const unique = [...new Set(ids)]
    if (unique.length === 0) return
    bulkBusy = true
    const deleted: string[] = []
    let lastError = ''
    try {
      for (const id of unique) {
        try {
          await api.deleteDocument(id)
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
      await resolvePageTree()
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

  async function trashPageById(id: string): Promise<void> {
    await deletePageIds([id])
  }

  async function trashPagesByIds(ids: string[]): Promise<void> {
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

  function pageOrder(): string[] {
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

  function togglePageSelection(id: string): void {
    selectedPageIds = selectedPageIds.includes(id)
      ? selectedPageIds.filter((pageId) => pageId !== id)
      : [...selectedPageIds, id]
    selectionAnchorId = id
  }

  function selectPageRange(targetId: string): void {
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
    pageId: string,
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
    clearSelection()
    selectedFolderId = folder.id
    folderSelectionAnchorId = folder.id
    pushRoute(selectedId, folder.id)
    mobileSidebarOpen = false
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
    pageId: string,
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

  async function readPageState(id: string): Promise<Uint8Array> {
    const sourceSocket = new DocumentSocket(id, { kind: 'stream' }, {})
    sourceSocket.connect()
    try {
      return await sourceSocket.waitForInitial(15_000)
    } finally {
      sourceSocket.close()
    }
  }

  async function duplicatePage(
    id: string,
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
    const copy = await api.createDocument({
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
        await api.deleteDocument(copy.id)
      } catch {
        // Best-effort cleanup of the failed copy.
      }
      throw error
    }
  }

  async function duplicatePages(ids: string[]): Promise<void> {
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
      await resolvePageTree()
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

  function ensurePageMetadata(id: string): DocumentSocket {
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

  async function loadPageActivity(id: string): Promise<void> {
    try {
      const activity = await api.getDocumentActivity(id)
      if (selectedId === id) pageActivity = activity
    } catch (error) {
      if (selectedId === id) pageActivity = null
      handleUnauthorized(error)
    }
  }

  function openActivity(): void {
    if (!selectedId) return
    activityOpen = true
    auditActorFilter = ''
    void loadAudit(selectedId)
  }

  function closeActivity(): void {
    activityOpen = false
    auditRequest += 1
  }

  async function loadAudit(id: string): Promise<void> {
    if (!networkOnline) {
      auditEntries = []
      auditActors = []
      auditError = 'The audit trail needs a connection.'
      auditLoading = false
      return
    }
    const request = ++auditRequest
    auditLoading = true
    auditError = ''
    try {
      const audit = await api.getDocumentAudit(
        id,
        auditActorFilter || undefined,
      )
      if (request !== auditRequest || selectedId !== id) return
      auditEntries = audit.entries
      auditActors = audit.actors
    } catch (error) {
      if (request !== auditRequest || selectedId !== id) return
      if (handleUnauthorized(error)) return
      auditError = isNetworkError(error)
        ? 'The audit trail needs a connection.'
        : errorText(error)
    } finally {
      if (request === auditRequest) auditLoading = false
    }
  }

  function selectAuditActor(event: Event): void {
    auditActorFilter = (event.currentTarget as HTMLSelectElement).value
    if (selectedId) void loadAudit(selectedId)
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
      const page = await api.listEvents(id, cursor, 10)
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

  async function selectPage(id: string): Promise<void> {
    const folderId = pageFolderMap[id]
    if (folderId) selectedFolderId = folderId
    await connectDocument(id)
    await loadHistory(null, false)
    if (activityOpen) {
      auditActorFilter = ''
      void loadAudit(id)
    }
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
    id: string,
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
    id: string,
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
    const page = await api.createDocument({
      ...(options.properties ?? {}),
      content_type: PAGE_CONTENT_TYPE,
    })
    const name = pageNameWithIcon(options.title, options.icon)
    await withPageSocket(page.id, async (document, pageSocket) => {
      definePageTemplate(document, pageSocket)
      writeTemplateProperties(document, pageSocket, {
        title: name,
        ...(options.userProperties ?? {}),
      })
      writeTemplatePageSections(document, pageSocket, [
        { id: 'text', type: 'text', value: options.intro },
        { id: 'checklist', type: 'checklist' },
      ])
      const checklist: ReferenceAnnotation[] = []
      for (const entry of options.checklist) {
        checklist.push(
          await createChecklistDocument(
            CHECKLIST_SECTION,
            entry.label,
            entry.done,
            page.id,
          ),
        )
      }
      writeTemplateSection(document, pageSocket, 'checklist', checklist)
    })
    pageTitles = {
      ...pageTitles,
      [page.id]: name || '📄 Untitled',
    }
    return page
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
      await resolvePageTree()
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
      const target = await createTemplatePage({
        title: 'Project hub',
        icon: '📚',
        intro:
          'This page lives in a sub-folder. Rename it and watch the link on the welcome page update.',
        checklist: [
          { label: 'Read the welcome page', done: true },
          { label: 'Change this page title', done: false },
        ],
        properties: { ...projectFolder.filter },
      })
      const welcome = await createTemplatePage({
        title: 'Welcome to planrs',
        icon: '👋',
        intro:
          'This is a Notion-like page backed by Axum and a Yrs CRDT. The page index resolves folders with backend property filters. Check off a task, add a new one, or open the related page from the properties table.',
        checklist: [
          { label: 'Create a page from the sidebar', done: false },
          { label: 'Toggle a checklist item', done: false },
          { label: 'Open the related page property', done: false },
        ],
        userProperties: {
          'Related page': {
            type: 'reference',
            value: { $ref: target.id },
          },
        },
        properties: { ...workspaceFolder.filter },
      })
      seededOnce = true
      await resolvePageTree()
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
    await resolvePageTree()
  }

  async function loadWorkspace(): Promise<void> {
    try {
      const indexInfo = await ensureIndexDocument()
      await connectIndex(indexInfo.id)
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
      session = await api.whoami()
      networkOnline = true
      publicMode = false
      cacheJson('session', session)
      saveLocalAuth(loginPassword)
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
      await refreshAccessRelations()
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

  function relativeTime(value: string): string {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return value
    const seconds = Math.round((Date.now() - date.getTime()) / 1000)
    if (seconds < 45) return 'just now'
    const minutes = Math.round(seconds / 60)
    if (minutes < 60) return `${minutes}m ago`
    const hours = Math.round(minutes / 60)
    if (hours < 24) return `${hours}h ago`
    const days = Math.round(hours / 24)
    if (days < 7) return `${days}d ago`
    const sameYear = date.getFullYear() === new Date().getFullYear()
    return date.toLocaleDateString(
      undefined,
      sameYear
        ? { month: 'short', day: 'numeric' }
        : { month: 'short', day: 'numeric', year: 'numeric' },
    )
  }

  function auditActorName(entry: AuditEntry): string {
    if (!entry.actor) return 'Someone'
    return activityName(entry.actor)
  }

  function auditDescription(entry: AuditEntry): string {
    switch (entry.action) {
      case 'created':
        return 'created the page'
      case 'edited':
        return 'edited the page'
      case 'renamed':
        return entry.detail
          ? `renamed the page to “${entry.detail}”`
          : 'removed the page title'
      case 'properties':
        return entry.detail
          ? `updated properties: ${entry.detail}`
          : 'updated the page properties'
      case 'section_added':
        return 'added a section'
      case 'section_removed':
        return 'removed a section'
      case 'moved':
        return 'moved the page'
      case 'trashed':
        return 'moved the page to the trash'
      case 'restored':
        return 'restored the page from the trash'
      case 'shared':
        return entry.detail ?? 'updated sharing'
      default:
        return entry.detail ?? entry.action.replaceAll('_', ' ')
    }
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
      await refreshAccessRelations()
      await flushQueuedProperties()
      await resolvePageTree()
    })()
  }

  function handleBrowserOffline(): void {
    networkOnline = false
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
          void refreshAccessRelations()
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

    void (async () => {
      try {
        await initWasm()
      } catch (error) {
        bootError = `WASM failed to load: ${errorText(error)}`
      }

      // Offline-first boot: when a previous session is cached, render the
      // local workspace immediately and validate the session in the
      // background. The server becomes the source of truth again as sockets
      // reconnect and merge their state.
      const cachedSession = readJson<WhoAmI | null>('session', null)
      if (cachedSession) {
        session = cachedSession
        updateLocalAuthIdentity()
        await refreshAccessRelations()
        rebuildAccessControl()
        try {
          await loadWorkspace()
        } finally {
          booting = false
        }
        try {
          const fresh = await api.whoami()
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
        session = await api.whoami()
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
      d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
    />
  </svg>
{/snippet}

{#snippet pageSectionRemoveButton(key: PageSectionKey)}
  {#if pageCanWrite}
    <button
      type="button"
      class="page-block-remove"
      title="Delete section"
      aria-label="Delete section"
      onclick={() => confirmRemoveSection(key)}
    >
      {@render closeIcon()}
    </button>
  {/if}
{/snippet}

{#snippet pageSectionCopyButton(key: PageSectionKey)}
  {@const focusKey = pageSectionFocusKey(key)}
  {#if focusKey}
    <button
      type="button"
      class="page-block-copy"
      title="Copy link to this section"
      aria-label="Copy link to this section"
      onmousedown={(event) => event.preventDefault()}
      onclick={() => copySectionLink(focusKey)}
    >
      {@render clipIcon()}
    </button>
  {/if}
{/snippet}

{#snippet pageSectionRail(key: PageSectionKey)}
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
      <button
        type="button"
        class="page-block-add"
        title="Add section below"
        aria-label="Add section below"
        onclick={() => startNewSectionAfter(key)}
      >
        {@render plusIcon()}
      </button>
    </div>
  {/if}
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
      if (activityOpen) {
        closeActivity()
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
        <div class="account-row">
          <span class="avatar" aria-hidden="true">
            {displayUsername().slice(0, 1).toUpperCase()}
          </span>
          <span class="account-name" title={session?.account_id}>
            {displayUsername()}
          </span>
          <span
            class="connection-dot"
            class:online={connectionStatus === 'open'}
            class:pending={connectionStatus === 'connecting'}
            class:offline={connectionStatus === 'offline'}
            title={connectionDetail || connectionStatus}
          ></span>
        </div>
        {#if session}
        <button
          class="sidebar-action with-icon"
          onclick={() => openSettings('account')}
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
        <div class="breadcrumb">
          <span class="breadcrumb-root">{workspaceTitle}</span>
          <span class="breadcrumb-separator">/</span>
          <span>
            {selectedDocument
              ? pageTitle(selectedDocument.id)
              : (selectedFolder?.name ?? 'Pages')}
          </span>
        </div>
        {#if awarenessUsers.length > 0}
          <div
            class="collaborator-stack"
            aria-label="People viewing this page"
          >
            {#each awarenessUsers as user (user.clientId)}
              <span
                class="collaborator-avatar"
                style={`background: ${user.color}`}
                title={`${user.name} is viewing this page`}
              >
                {user.name.slice(0, 1).toUpperCase()}
              </span>
            {/each}
          </div>
        {/if}
      </div>
      <div class="topbar-actions">
        {#if selectedId}
          {#if session}
            <button
              class="icon-button"
              title="Page activity"
              aria-label="Page activity"
              onclick={openActivity}
            >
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
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <path d="M3 3v5h5" />
                <path d="M12 7v5l3 2" />
              </svg>
            </button>
          {/if}
          {#if isAdmin}
            <button
              class="icon-button"
              title="Share page"
              aria-label="Share page"
              onclick={shareCurrentPage}
            >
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
            </button>
          {/if}
          <button
            class="icon-button"
            title="Copy link to page"
            aria-label="Copy link to page"
            onmousedown={(event) => event.preventDefault()}
            onclick={copyPageLink}
          >
            {@render clipIcon()}
          </button>
          {#if session && pageCanWrite}
          <button
            class="icon-button danger"
            title="Move to trash"
            aria-label="Move to trash"
            disabled={bulkBusy}
            onclick={() => void trashCurrentPage()}
          >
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
              <path d="M3 6h18" />
              <path d="M8 6V4h8v2" />
              <path d="M19 6l-1 14H6L5 6" />
              <path d="M10 11v5M14 11v5" />
            </svg>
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
          Use the bootstrap account from the server logs, or any account in the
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
    {:else if !selectedId}
      <div class="empty-workspace">
        <div class="empty-icon">📄</div>
        <h2>No page selected</h2>
        <p class="muted">
          {#if selectedFolder}
            Create a page in <strong>{selectedFolder.name}</strong> or open one
            from the sidebar.
          {:else}
            The page index has no folders yet. Create a folder from the
            sidebar to get started.
          {/if}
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
        {#if session}
          <div class="row">
            <button
              onclick={() => void newPage()}
              disabled={creatingPage || !selectedFolder}
            >
              New page
            </button>
            <button
              class="secondary"
              onclick={() => void seedStarterWorkspace()}
              disabled={seeding || seededOnce || !selectedFolder}
            >
              Create starter pages
            </button>
            {#if DEV_TOOLS_ENABLED}
              <button class="secondary" onclick={openDevTools}>
                Edit page index
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {:else}
      {#key selectedId}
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
                Created by {activityName(pageActivity.author)}
                {#if pageActivity.author_at}
                  at {formatTime(pageActivity.author_at)}
                {/if}
              </span>
            {/if}
            {#if pageActivity?.last_editor}
              <span>
                Last edited by {activityName(pageActivity.last_editor)}
                {#if pageActivity.last_editor_at}
                  at {formatTime(pageActivity.last_editor_at)}
                {/if}
              </span>
            {:else if pageEditedLabel && !selectedDeletedAt}
              <span>Edited {pageEditedLabel}</span>
            {/if}
            {#if selectedDeletedAt}
              <span>
                <strong class="trash-meta-label">In Trash</strong>
                ·
                {#if pageActivity?.deleted_by}
                  Deleted by {activityName(pageActivity.deleted_by)}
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
            <section class="page-properties" aria-label="Page properties">
              <h2>Properties</h2>
              <table>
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
                    <tr>
                      <td><code>{name}</code></td>
                      <td>
                        <select
                          value={entry.type}
                          disabled={!pageCanWrite || name === 'title'}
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
                      </td>
                      <td>
                        <PropertyValueEditor
                          value={value}
                          documents={propertyDocumentOptions}
                          readOnly={!pageCanWrite}
                          showType={false}
                          onchange={(next) =>
                            void savePageProperties({ [name]: next })}
                        />
                      </td>
                      <td>
                        {#if pageCanWrite}
                          <button
                            class="row-action"
                            title={`Delete property ${name}`}
                            aria-label={`Delete property ${name}`}
                            onclick={() => confirmRemovePageProperty(name)}
                          >
                            ×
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
            </section>
          {/if}

          {#if isTemplatePage}
            {#each pageSections as section (section.id)}
              {#if section.type === 'checklist'}
                <section
                  class="block checklist-block page-block"
                  class:dragging={pageSectionDrag === section.id}
                  class:drop-before={pageSectionDrop?.key === section.id &&
                    !pageSectionDrop.after}
                  class:drop-after={pageSectionDrop?.key === section.id &&
                    pageSectionDrop.after}
                  role="group"
                  aria-label={pageSectionLabel(section)}
                  ondragover={(event) =>
                    dragOverPageSection(event, section.id)}
                  ondrop={(event) => dropPageSection(event, section.id)}
                >
                  {@render pageSectionRail(section.id)}
                  <div class="page-block-content">
                  <div
                    class="block-heading block-heading-rich"
                    data-focus-key="checklist:heading"
                  >
                    {#await import('./lib/RichTextEditor.svelte')}
                      <div class="rich-text-loading" aria-hidden="true"></div>
                    {:then { default: RichTextEditor }}
                      <RichTextEditor
                        value={CHECKLIST_HEADING_HTML}
                        collaboration={collaborationFor('checklist:heading')}
                        readOnly={!pageCanWrite}
                        compact
                        singleLine
                        placeholder="Checklist title"
                        ariaLabel="Checklist heading"
                        referenceOptions={linkOptions}
                        onDocumentReferencePick={linkChecklistSource}
                        referenceValueResolver={resolveReferenceValue}
                      referencePropertyValueResolver={resolveReferencePropertyValue}
                      loadReferenceTarget={loadReferenceTarget}
                        referenceValues={referenceValues}
                        onreferenceschange={(ids) =>
                          updateRichTextReferences(
                            'checklist:heading',
                            ids,
                          )}
                        onchange={() => {}}
                      />
                    {/await}
                  </div>
              {#if checklistSection}
                <div class="checklist" role="list">
                  {#each checklistItems as item (item.key)}
                    {@const itemLabel = richTextToPlainText(item.label)}
                    <div
                      class="check-row"
                      role="listitem"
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
                          itemLabel || checklistSection.sections.label.name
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
                              collaboration={collaborationFor(
                                `checklist:${item.targetId}`,
                              )}
                              readOnly={!checklistItemCanWrite(item)}
                              compact
                              inlineOnly
                              singleLine
                              placeholder={checklistSection.sections.label.name}
                              ariaLabel={checklistSection.sections.label.name}
                              referenceOptions={linkOptions}
                        referenceValueResolver={resolveReferenceValue}
                      referencePropertyValueResolver={resolveReferencePropertyValue}
                      loadReferenceTarget={loadReferenceTarget}
                        referenceValues={referenceValues}
                              onreferenceschange={(ids) =>
                                updateRichTextReferences(
                                  `checklist:${item.targetId}`,
                                  ids,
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
                          class="row-action"
                          title="Remove item"
                          aria-label="Remove checklist item"
                          onclick={() => void removeChecklistItem(item)}
                        >
                          ×
                        </button>
                      {/if}
                    </div>
                  {/each}
                </div>
                {#if checklistSourceCanWrite()}
                  <button
                    class="add-row"
                    onclick={() => void addChecklistItem()}
                  >
                    + Add a task
                  </button>
                {/if}
              {:else}
                <p class="muted small">
                  This page uses an older checklist format. Create a new page to
                  use document-backed checklist items.
                </p>
              {/if}
                </div>
                {@render pageSectionCopyButton(section.id)}
                {@render pageSectionRemoveButton(section.id)}
                </section>
              {:else}
                <section
                  class="block text-block page-block"
                  class:dragging={pageSectionDrag === section.id}
                  class:drop-before={pageSectionDrop?.key === section.id &&
                    !pageSectionDrop.after}
                  class:drop-after={pageSectionDrop?.key === section.id &&
                    pageSectionDrop.after}
                  role="group"
                  aria-label={pageSectionLabel(section)}
                  ondragover={(event) =>
                    dragOverPageSection(event, section.id)}
                  ondrop={(event) => dropPageSection(event, section.id)}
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
                      referenceValueResolver={resolveReferenceValue}
                      referencePropertyValueResolver={resolveReferencePropertyValue}
                      loadReferenceTarget={loadReferenceTarget}
                      referenceValues={referenceValues}
                        onreferenceschange={(ids) =>
                          updateRichTextReferences(section.id, ids)}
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
                  {@render pageSectionCopyButton(section.id)}
                  {@render pageSectionRemoveButton(section.id)}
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
                      {#each availableNewSectionCommands() as command, index (command.id)}
                        <button
                          type="button"
                          class:active={index === newSectionMenuIndex}
                          onmouseenter={() => (newSectionMenuIndex = index)}
                          onclick={() => chooseNewSectionCommand(command.id)}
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
      {@const target = menu.target as {
        kind: 'page'
        pageId: string
        folderId: string
      }}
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
      {@const target = menu.target as {
        kind: 'pages'
        pageIds: string[]
      }}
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
  <EmojiPicker
    x={emojiPicker.x}
    y={emojiPicker.y}
    onpick={(emoji) => void chooseEmoji(emoji)}
    onclose={() => (emojiPicker = null)}
  />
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

{#if activityOpen}
  <div
    class="drawer-backdrop"
    role="presentation"
    onclick={closeActivity}
  ></div>
  <aside class="dev-drawer activity-drawer" aria-label="Page activity">
    <header class="settings-header">
      <div>
        <h2>Activity</h2>
        <p class="muted small">Who changed what on this page.</p>
      </div>
      <button
        class="drawer-close"
        onclick={closeActivity}
        aria-label="Close activity"
      >
        ×
      </button>
    </header>
    <div class="drawer-content activity-content">
      {#if auditActors.length > 0}
        <div class="activity-toolbar">
          <label class="activity-filter">
            <span>Show</span>
            <select
              value={auditActorFilter}
              onchange={selectAuditActor}
              aria-label="Filter activity by member"
            >
              <option value="">All members</option>
              {#each auditActors as actor (actor.id)}
                <option value={actor.id}>{activityName(actor)}</option>
              {/each}
            </select>
          </label>
        </div>
      {/if}
      {#if auditLoading && auditEntries.length === 0}
        <p class="muted small">Loading activity…</p>
      {:else if auditError}
        <p class="error small">{auditError}</p>
        <div>
          <button
            class="secondary small"
            onclick={() => selectedId && void loadAudit(selectedId)}
          >
            Try again
          </button>
        </div>
      {:else if auditEntries.length === 0}
        <div class="activity-empty">
          <div class="activity-empty-icon" aria-hidden="true">🕘</div>
          <h3>
            {auditActorFilter
              ? 'No activity from this member'
              : 'No activity yet'}
          </h3>
          <p class="muted small">
            Edits, sharing changes, and moves will appear here.
          </p>
        </div>
      {:else}
        <ol class="audit-list">
          {#each auditEntries as entry (entry.id)}
            <li class="audit-item">
              <span
                class="audit-avatar"
                style={`--avatar-color: ${
                  entry.actor
                    ? accountAvatarColor(entry.actor.id)
                    : 'var(--muted)'
                }`}
                aria-hidden="true"
              >
                {auditActorName(entry).slice(0, 1).toUpperCase()}
              </span>
              <div class="audit-body">
                <p>
                  <strong>{auditActorName(entry)}</strong>
                  {auditDescription(entry)}
                </p>
                <time
                  datetime={entry.created_at}
                  title={formatTime(entry.created_at)}
                >
                  {relativeTime(entry.created_at)}
                </time>
              </div>
            </li>
          {/each}
        </ol>
        <p class="muted small">
          Showing the latest 100 changes. Only signed-in members can see this
          trail.
        </p>
      {/if}
    </div>
  </aside>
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
        <p class="muted small">Your account and workspace members.</p>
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
        aria-selected={settingsTab === 'account'}
        class:active={settingsTab === 'account'}
        onclick={() => {
          settingsTab = 'account'
          profileUsername = session?.username ?? ''
          profileError = ''
          passwordError = ''
        }}
      >
        Account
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
      {#if settingsTab === 'account' && session}
        <section class="settings-profile">
          <span
            class="settings-avatar"
            style={`--avatar-color: ${accountAvatarColor(session.account_id)}`}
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
              Remove accounts and change roles from the Members tab. Removing an
              account keeps document history.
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
              <span class="count-pill">{accountUsers.length}</span>
            </h3>
            {#if usersLoading}
              <span class="muted small">Loading…</span>
            {/if}
          </div>
          {#if usersError}
            <p class="error small">{usersError}</p>
          {/if}
          {#if !usersLoading && accountUsers.length === 0}
            <div class="card settings-empty">No members yet.</div>
          {:else}
            <ul class="user-list">
              {#each settingsUsers as user (user.id)}
                {@const isSelf = user.id === session?.account_id}
                <li
                  class="user-row"
                  class:editing={editingUser?.id === user.id}
                >
                  <div class="user-main">
                    <span
                      class="user-avatar"
                      style={`--avatar-color: ${accountAvatarColor(user.id)}`}
                      aria-hidden="true"
                    >
                      {accountInitial(user)}
                    </span>
                    <div class="user-identity">
                      <div class="user-name-line">
                        <strong>{user.username}</strong>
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
                          class="secondary small"
                          onclick={() => startUserEdit(user)}
                        >
                          Edit
                        </button>
                        <button
                          class="secondary small danger-text"
                          onclick={() => removeUser(user)}
                          disabled={isSelf || accountUsers.length <= 1}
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
        {#each accountUsers as user (user.id)}
          <li class="share-row">
            <div class="user-identity">
              <strong>{user.username}</strong>
              <span class="muted small">
                {user.role}{user.id === session?.account_id ? ' · you' : ''}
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
          <p class="muted small">Signed in as <code>{session.account_id}</code>.</p>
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
            onclick={() => void resolvePageTree()}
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
