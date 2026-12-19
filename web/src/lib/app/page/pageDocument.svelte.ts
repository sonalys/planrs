import { tick, untrack } from 'svelte'
import type { Awareness } from '@/lib/collab/collabAwareness'
import { reportLocalChanges } from '@/lib/api/automationReports'
import { cacheJson, forgetSyncedDocument } from '@/lib/api/offline'
import { declareFromRow, loadedCopy } from '@/lib/api/pageDeclaration'
import {
  addsNothing,
  type DocumentEventMessage,
  type DocumentResetMessage,
  DocumentSocket,
  type SocketStatus,
} from '@/lib/api/socket'
import {
  errorText,
  initWasm,
  mergeUpdatesWasm,
  parseSnapshot,
  propertySchemaVersions,
  readsPropertiesById,
  setPropertySchemaContext,
  skimPropertySchemaVersions,
  takeAutomationTracesChanged,
  validateIncomingUpdateWithSchema,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import type {
  AwarenessBlockSelection,
  AwarenessCanvasDrag,
  AwarenessCanvasSelection,
  AwarenessCanvasView,
  AwarenessFlowPointer,
  AwarenessFlowSelection,
  AwarenessFlowView,
  AwarenessPointer,
  AwarenessPresence,
} from '@/lib/collab/awareness'
import {
  disposeCrdtChannel,
  notifyCrdtExternalChange,
} from '@/lib/collab/crdtBus'
import { BLOCK_CARET_SELECTOR } from '@/lib/editor/blockCaret'
import { workspaceCoreUpdateDocumentProperties } from '@/lib/api/workspaceCore'
import { STRUCTURAL_PROPERTY_KEYS } from '@/lib/models/page/properties'
import type { DocumentId } from '@/lib/models/ids'
import type { CoreBlock, Snapshot } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { announceAutomationRuns } from '@/lib/app/automations/automationRuns'
import {
  accessState,
  cachedWriteAccess,
  canReadReference,
  canWriteReference,
  requireLocalWrite,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  connectionState,
  flushWorkspaceQueues,
} from '@/lib/app/core/connection.svelte'
import {
  automationGroupMembers,
  automationUserNames,
} from '@/lib/app/core/automationUsers'
import {
  applySubscriptionActivity,
  documentsState,
  documentSummary,
  loadPageActivity,
  loadPageWriters,
  schedulePageMetaRefresh,
  touchSelectedDocument,
} from '@/lib/app/core/documents.svelte'
import {
  clearNotices,
  noticesState,
  showNotice,
} from '@/lib/app/core/notices.svelte'
import {
  offlinePolicyFor,
  recordOfflineAccess,
} from '@/lib/app/core/offline.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  customEffectiveEntries,
  effectiveSchemaVersionFor,
} from '@/lib/models/workspace/propertySchemas'
import {
  ensureFolderPropertySchemaVersion,
  loadFolderPropertySchemas,
  propertySchemasState,
  resolvedSchemaForFolder,
} from '@/lib/app/workspace/propertySchemas.svelte'
import { arrangeState } from './arrange.svelte'
import { checklistEntriesState } from './checklistEntries.svelte'
import { endChecklistDrag } from './checklistReorder.svelte'
import { clearPageHistory } from './pageHistory'
import {
  applyRemoteAwarenessUpdate,
  cancelMentionReconcile,
  createCollaboration,
  destroyCollaboration,
  discardCollabUpdates,
  flushMentionReconcile,
  flushSocketCollabUpdates,
  republishCollaborationAwareness,
  scheduleMentionReconcile,
  sendLocalAwareness,
} from './pageCollaboration.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { pageSectionsState, sectionSaveTimers } from './pageSections.svelte'
import { pageTitleState } from './pageTitle.svelte'
import {
  referencesState,
  stopReferenceResolvers,
  stopReferenceValueSubscriptions,
  syncReferences,
} from './references.svelte'
import { stopTableSubscriptions } from './tableData.svelte'
import { closeViewSourceEditor } from './viewSource.svelte'

export {
  collaborationFor,
  destroyCollaboration,
  displayUsername,
  flushCollabUpdates,
  flushMentionReconcile,
  localCanvasDragOwner,
  MENTION_RECONCILE_DELAY,
  refreshCollaborationIdentity,
  reportCanvasDrag,
  reportCanvasPointer,
  reportCanvasSelection,
  reportCanvasView,
} from './pageCollaboration.svelte'

const disposedCrdts = new WeakSet<WasmCrdtDocument>()
let liveCrdt: WasmCrdtDocument | null = null
let activeDocumentId: DocumentId | null = null

function disposeCrdt(doc: WasmCrdtDocument | null): void {
  if (!doc || disposedCrdts.has(doc)) return
  disposedCrdts.add(doc)
  disposeCrdtChannel(doc)
  if (typeof doc.free === 'function') doc.free()
}

export function activePageCrdt(): WasmCrdtDocument | null {
  return liveCrdt && !disposedCrdts.has(liveCrdt) ? liveCrdt : null
}

function mergeInside(
  previous: Snapshot['inside'],
  next: Snapshot['inside'],
): Snapshot['inside'] {
  if (previous === next) return previous
  if (!previous || !next) return next
  const nextKeys = Object.keys(next)
  const prevKeys = Object.keys(previous)
  let changed = nextKeys.length !== prevKeys.length
  const merged: Record<string, CoreBlock[]> = {}
  for (const key of nextKeys) {
    const nextBlocks = next[key]
    if (!nextBlocks) continue
    const prevBlocks = previous[key]
    if (prevBlocks && sameValue(prevBlocks, nextBlocks)) {
      merged[key] = prevBlocks
    } else {
      merged[key] = nextBlocks
      changed = true
    }
  }
  return changed ? merged : previous
}

function createShallowSnapshot(initial: Snapshot): {
  snapshot: Snapshot
  update: (next: Snapshot) => void
} {
  let shape = $state.raw(initial.shape)
  let sections = $state.raw(initial.sections)
  let properties = $state.raw(initial.properties)
  let propertiesById = $state.raw(initial.propertiesById)
  let blocks = $state.raw(initial.blocks)
  let parents = $state.raw(initial.parents)
  let inside = $state.raw(initial.inside)
  const snapshot = {} as Snapshot
  Object.defineProperties(snapshot, {
    shape: {
      enumerable: true,
      get: () => shape,
      set: (value: Snapshot['shape']) => {
        shape = value
      },
    },
    sections: {
      enumerable: true,
      get: () => sections,
      set: (value: Snapshot['sections']) => {
        sections = value
      },
    },
    properties: {
      enumerable: true,
      get: () => properties,
      set: (value: Snapshot['properties']) => {
        properties = value
      },
    },
    propertiesById: {
      enumerable: true,
      get: () => propertiesById,
      set: (value: Snapshot['propertiesById']) => {
        propertiesById = value
      },
    },
    blocks: {
      enumerable: true,
      get: () => blocks,
      set: (value: Snapshot['blocks']) => {
        blocks = value
      },
    },
    parents: {
      enumerable: true,
      get: () => parents,
      set: (value: Snapshot['parents']) => {
        parents = value
      },
    },
    inside: {
      enumerable: true,
      get: () => inside,
      set: (value: Snapshot['inside']) => {
        inside = value
      },
    },
  })
  return {
    snapshot,
    update(next: Snapshot) {
      untrack(() => {
        if (!sameValue(shape, next.shape)) shape = next.shape
        if (!sameValue(sections, next.sections)) sections = next.sections
        if (!sameValue(properties, next.properties)) {
          properties = next.properties
        }
        if (!sameValue(propertiesById, next.propertiesById)) {
          propertiesById = next.propertiesById
        }
        if (!sameValue(blocks, next.blocks)) blocks = next.blocks
        if (!sameValue(parents, next.parents)) parents = next.parents
        const nextInside = mergeInside(inside, next.inside)
        if (nextInside !== inside) inside = nextInside
      })
    },
  }
}

class PageDocumentState {
  collabAwareness = $state.raw<Awareness | null>(null)
  awarenessUsers = $state<AwarenessPresence[]>([])
  focusedSections = $state.raw<Record<string, AwarenessPresence[]>>({})
  remoteCellFocus = $state.raw<Record<string, AwarenessPresence[]>>({})
  remotePointers = $state.raw<Record<string, AwarenessPointer[]>>({})

  remoteCanvasSelections = $state.raw<
    Record<string, AwarenessCanvasSelection[]>
  >({})

  remoteCanvasViews = $state.raw<Record<string, AwarenessCanvasView[]>>({})

  remoteCanvasDrags = $state.raw<Record<string, AwarenessCanvasDrag[]>>({})

  remoteFlowPointers = $state.raw<Record<string, AwarenessFlowPointer[]>>({})

  remoteFlowSelections = $state.raw<Record<string, AwarenessFlowSelection[]>>(
    {},
  )

  remoteFlowViews = $state.raw<Record<string, AwarenessFlowView[]>>({})
  remoteSelections = $state.raw<Record<string, AwarenessBlockSelection[]>>({})
  #crdt = $state.raw<WasmCrdtDocument | null>(null)
  get crdt(): WasmCrdtDocument | null {
    const current = this.#crdt
    return current && !disposedCrdts.has(current) ? current : null
  }
  set crdt(next: WasmCrdtDocument | null) {
    liveCrdt = next
    this.#crdt = next
  }
  socket: DocumentSocket | null = null

  readsById = $state(false)
  initialLoaded = $state(false)
  loadError = $state('')
  readonly #snapshotStore = createShallowSnapshot({
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  })
  snapshotVersion = $state(0)
  get snapshot(): Snapshot {
    return this.#snapshotStore.snapshot
  }
  set snapshot(next: Snapshot) {
    this.#snapshotStore.update(next)
    this.snapshotVersion += 1
  }
  newPropertyName = $state('')

  tracesVersion = $state(0)
}

export const pageDocumentState = new PageDocumentState()

let connectToken = 0

export function isCurrentConnectToken(token: number): boolean {
  return token === connectToken
}
let loadedToken = -1
let waitingForInitialToken = -1
let installingToken = -1

let earlyUpdates: Array<{ token: number; update: Uint8Array }> = []
let pendingReset: {
  token: number
  state: Uint8Array
  event: DocumentResetMessage | null
} | null = null
const incomingUpdateQueues = new Map<number, Promise<void>>()

function selectedPageFolderKey(id = routingState.selectedId): string | null {
  if (!id) return null
  const summary = documentSummary(id)
  const props = summary?.properties
  if (props?.content_type !== 'page') return null
  if (typeof props.parent === 'string' && props.parent.trim() !== '') return null
  const folder = typeof props.folder === 'string' ? props.folder.trim() : ''
  return folder === '' ? null : folder
}

function syncOpenPagePropertySchemaContext(): void {
  const crdt = pageDocumentState.crdt
  if (!crdt) return
  const folderKey = selectedPageFolderKey()
  if (!folderKey) {
    setPropertySchemaContext(crdt, null, 0)
    return
  }
  const version = effectiveSchemaVersionFor(
    folderKey,
    propertySchemasState.records,
  )
  setPropertySchemaContext(crdt, folderKey, version)
}

function staleSchemaPairs(
  pairs: ReadonlyArray<readonly [string, number]>,
): Array<[string, number]> {
  return pairs
    .filter(
      ([folderKey, version]) =>
        version >
        effectiveSchemaVersionFor(folderKey, propertySchemasState.records),
    )
    .map(([folderKey, version]) => [folderKey, version])
}

async function ensureParentSchemasForPairs(
  pairs: ReadonlyArray<readonly [string, number]>,
): Promise<void> {
  if (!connectionState.networkOnline) return
  for (const [folderKey, version] of pairs) {
    await ensureFolderPropertySchemaVersion(folderKey, version)
  }
}

function validateAndApplyIncomingUpdate(
  update: Uint8Array,
  event: DocumentEventMessage | null,
  token: number,
): void {
  if (token !== connectToken || loadedToken !== token || !pageDocumentState.crdt) {
    return
  }
  const crdt = pageDocumentState.crdt
  const pageFolder = selectedPageFolderKey()
  if (pageFolder) {
    const customEntries = customEffectiveEntries(
      resolvedSchemaForFolder(pageFolder),
    )
    if (customEntries.length > 0) {
      try {
        validateIncomingUpdateWithSchema(crdt, update, customEntries)
      } catch {
        if (connectionState.networkOnline) {
          void loadFolderPropertySchemas(true)
        }
        schedulePageMetaRefresh()
      }
    }
  }
  try {
    const structural = crdt.mergeTrustedUpdate(update)
    notifyCrdtExternalChange(crdt, 'remote')
    const tracesChanged = takeAutomationTracesChanged(crdt)
    if (event) {
      if (event.resync) {
        schedulePageMetaRefresh()
      } else {
        applySubscriptionActivity(event)
      }
    } else {
      schedulePageMetaRefresh()
    }
    if (tracesChanged) pageDocumentState.tracesVersion += 1
    if (structural || event?.resync) scheduleSnapshotRefresh()
    touchSelectedDocument()
    if (event?.resync) showNotice('Full state resynced.')
  } catch (error) {
    noticesState.editorError = errorText(error)
  }
}

function resetPage(
  state: Uint8Array,
  token: number,
  pageSocket: DocumentSocket,
  event: DocumentResetMessage | null = null,
): void {
  if (token !== connectToken) return
  incomingUpdateQueues.delete(token)
  discardCollabUpdates()
  cancelMentionReconcile()
  if (pageTitleState.titleSaveTimer) {
    clearTimeout(pageTitleState.titleSaveTimer)
    pageTitleState.titleSaveTimer = null
  }
  pageTitleState.titleEditing = false
  for (const timer of sectionSaveTimers.values()) clearTimeout(timer)
  sectionSaveTimers.clear()
  pageSectionsState.sectionDrafts.value = {}
  pageSectionsState.headingDrafts.value = {}
  pagePropertiesState.propertyDrafts.value = {}
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
  pagePropertiesState.propertyRenamePending = null
  pageDocumentState.newPropertyName = ''
  pagePropertiesState.newPropertyValue = ''
  checklistEntriesState.checklistDraft = null
  const focus = focusedBlock()
  let nextDocument: WasmCrdtDocument | null = null
  try {
    nextDocument = loadedCopy(state, routingState.selectedId ?? '')
    nextDocument.setActorId?.(
      authState.session?.user_id ?? authState.currentUserSummary?.id ?? null,
    )
    nextDocument.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    nextDocument.setAutomationUsers?.(JSON.stringify(automationUserNames()))
    nextDocument.setAutomationGroups?.(JSON.stringify(automationGroupMembers()))
    const previousCrdt: WasmCrdtDocument | null = activePageCrdt()
    const installedDocument = nextDocument
    pageDocumentState.crdt = installedDocument
    nextDocument = null
    if (previousCrdt && previousCrdt !== installedDocument) {
      disposeCrdt(previousCrdt)
    }
    syncOpenPagePropertySchemaContext()
    const stale = staleSchemaPairs(
      Object.entries(propertySchemaVersions(installedDocument)),
    )
    if (stale.length > 0) {
      void ensureParentSchemasForPairs(stale).then(() => {
        if (token === connectToken) syncOpenPagePropertySchemaContext()
      })
    }
    createCollaboration(installedDocument, token, pageSocket)
    refreshSnapshot()
    if (pageDocumentState.crdt) {
      takeAutomationTracesChanged(pageDocumentState.crdt)
    }
    pageDocumentState.tracesVersion += 1
    if (event?.actor_id) {
      applySubscriptionActivity(event)
    } else {
      schedulePageMetaRefresh()
    }
    touchSelectedDocument(event?.created_at ?? undefined)
  } catch (error) {
    disposeCrdt(nextDocument)
    noticesState.editorError = errorText(error)
  }
  pageTitleState.titleEditing =
    typeof document !== 'undefined' &&
    document.activeElement?.closest('.page-title-input') != null
  if (focus) void restoreFocusedBlock(focus, token)
}

function focusedBlock(): string | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || active === document.body) return null
  const anchor = window.getSelection()?.anchorNode ?? null
  const from =
    anchor instanceof Element
      ? anchor
      : anchor?.parentElement && active.contains(anchor.parentElement)
        ? anchor.parentElement
        : active
  const selector = (
    element: Element | null,
    attribute: string,
  ): string | null => {
    const value = element?.getAttribute(attribute)
    return value ? `[${attribute}="${CSS.escape(value)}"]` : null
  }
  return (
    selector(from.closest('[data-checklist-key]'), 'data-checklist-key') ??
    selector(from.closest('[data-page-section]'), 'data-page-section') ??
    selector(from.closest('[data-focus-key]'), 'data-focus-key') ??
    (active.closest('[data-page-root]') ? '[data-page-root]' : null)
  )
}

async function restoreFocusedBlock(
  selector: string,
  token: number,
): Promise<void> {
  let interrupted = false
  const interrupt = () => {
    interrupted = true
  }
  document.addEventListener('pointerdown', interrupt, {
    capture: true,
    once: true,
  })
  document.addEventListener('keydown', interrupt, { capture: true, once: true })
  try {
    await tick()
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (interrupted || token !== connectToken) return
      const active = document.activeElement
      if (active && active !== document.body) return
      const block = document.querySelector<HTMLElement>(selector)
      const editable = block?.isContentEditable
        ? block.closest<HTMLElement>('[contenteditable="true"]')
        :
          block?.querySelector<HTMLElement>(
            `[contenteditable="true"]:not(${BLOCK_CARET_SELECTOR})`,
          )
      if (block && editable) {
        editable.focus({ preventScroll: true })
        const range = document.createRange()
        range.selectNodeContents(editable.contains(block) ? block : editable)
        range.collapse(false)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        return
      }
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
  } finally {
    document.removeEventListener('pointerdown', interrupt, { capture: true })
    document.removeEventListener('keydown', interrupt, { capture: true })
  }
}

function makeHandlers(id: DocumentId, token: number) {
  const handlers = {
    canWrite: () => token === connectToken && accessState.pageCanWrite,
    onStatus(status: SocketStatus, detail?: string) {
      if (token !== connectToken) return
      const wasOffline =
        connectionState.connectionStatus === 'offline' ||
        connectionState.connectionStatus === 'closed' ||
        connectionState.connectionStatus === 'error'
      connectionState.connectionStatus = status
      connectionState.connectionDetail = detail ?? ''
      if (status === 'open') {
        connectionState.networkOnline = true
        void flushWorkspaceQueues()
        if (wasOffline) schedulePageMetaRefresh()
      }
    },
    onInitial(state: Uint8Array) {
      if (
        token !== connectToken ||
        loadedToken === token ||
        waitingForInitialToken === token ||
        installingToken === token
      ) {
        return
      }
      const pageSocket = pageDocumentState.socket
      if (!pageSocket) return
      void installLoadedDocument(id, token, pageSocket, state, handlers)
    },
    onUpdate(update: Uint8Array, event: DocumentEventMessage | null) {
      if (token !== connectToken) return
      if (loadedToken !== token || !activePageCrdt()) {
        earlyUpdates.push({ token, update })
        return
      }
      let paired: Array<[string, number]> = []
      try {
        paired = skimPropertySchemaVersions(update)
      } catch {}
      const stale = staleSchemaPairs(paired)
      const previous = incomingUpdateQueues.get(token)
      if (stale.length === 0 && !previous) {
        validateAndApplyIncomingUpdate(update, event, token)
        return
      }
      const next = (previous ?? Promise.resolve()).then(async () => {
        if (token !== connectToken) return
        if (stale.length > 0) {
          await ensureParentSchemasForPairs(stale)
          if (token !== connectToken) return
          syncOpenPagePropertySchemaContext()
        }
        validateAndApplyIncomingUpdate(update, event, token)
      })
      incomingUpdateQueues.set(token, next)
      void next.finally(() => {
        if (incomingUpdateQueues.get(token) === next) {
          incomingUpdateQueues.delete(token)
        }
      })
    },
    onReset(state: Uint8Array, event?: DocumentResetMessage | null) {
      if (token !== connectToken) return
      const pageSocket = pageDocumentState.socket
      if (loadedToken !== token || !activePageCrdt() || !pageSocket) {
        earlyUpdates = earlyUpdates.filter((early) => early.token !== token)
        pendingReset = { token, state, event: event ?? null }
        return
      }
      resetPage(state, token, pageSocket, event ?? null)
    },
    onSubscribed() {
      republishCollaborationAwareness(token)
    },
    onAwareness(update: Uint8Array) {
      applyRemoteAwarenessUpdate(token, update)
    },
    onAwarenessRequest() {
      sendLocalAwareness(token)
    },
    onError(message: string) {
      if (token !== connectToken) return
      noticesState.editorError = message
    },
  }
  return handlers
}

async function installLoadedDocument(
  id: DocumentId,
  token: number,
  nextSocket: DocumentSocket,
  loaded: Uint8Array,
  handlers: ReturnType<typeof makeHandlers>,
): Promise<void> {
  if (
    token !== connectToken ||
    loadedToken === token ||
    installingToken === token
  ) {
    return
  }
  installingToken = token
  let nextDocument: WasmCrdtDocument | null = null
  try {
    const reset = pendingReset?.token === token ? pendingReset : null
    pendingReset = null
    const initial = reset ? reset.state : loaded
    nextDocument = loadedCopy(initial, id)
    const summary = documentSummary(id)
    const deletedAt =
      summary?.deleted_at ?? documentsState.documentDeletedAt[id] ?? null
    if (summary) {
      documentsState.documentDeletedAt = {
        ...documentsState.documentDeletedAt,
        [id]: summary.deleted_at,
      }
    }
    const readAccess = canReadReference(id)
    const writeAccess = !deletedAt && canWriteReference(id)
    accessState.pageAccessCache = {
      ...accessState.pageAccessCache,
      [id]: { read: readAccess, write: writeAccess },
    }
    cacheJson('pageAccess', accessState.pageAccessCache)
    if (token !== connectToken) {
      disposeCrdt(nextDocument)
      nextDocument = null
      return
    }
    nextDocument.setActorId?.(
      authState.session?.user_id ?? authState.currentUserSummary?.id ?? null,
    )
    nextDocument.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    nextDocument.setAutomationUsers?.(JSON.stringify(automationUserNames()))
    nextDocument.setAutomationGroups?.(JSON.stringify(automationGroupMembers()))
    const previous: WasmCrdtDocument | null = activePageCrdt()
    const installedDocument = nextDocument
    pageDocumentState.crdt = installedDocument
    nextDocument = null
    if (previous && previous !== installedDocument) {
      disposeCrdt(previous)
    }
    syncOpenPagePropertySchemaContext()
    const stale = staleSchemaPairs(
      Object.entries(propertySchemaVersions(installedDocument)),
    )
    if (stale.length > 0) {
      await ensureParentSchemasForPairs(stale)
      if (token !== connectToken) return
      syncOpenPagePropertySchemaContext()
    }
    accessState.pageCanWrite =
      writeAccess &&
      !accessState.pageSchemaBlocked &&
      !accessState.pageSnapshotReadOnly
    createCollaboration(installedDocument, token, nextSocket)
    pageDocumentState.loadError = ''
    pageDocumentState.initialLoaded = true
    loadedToken = token
    for (const early of earlyUpdates.splice(0)) {
      if (early.token === token) handlers.onUpdate(early.update, null)
    }
    refreshSnapshot()
    if (pageDocumentState.crdt) {
      takeAutomationTracesChanged(pageDocumentState.crdt)
    }
    pageDocumentState.tracesVersion += 1
    if (reset) {
      if (reset.event?.actor_id) applySubscriptionActivity(reset.event)
      else schedulePageMetaRefresh()
      touchSelectedDocument(reset.event?.created_at ?? undefined)
    }
    recordOfflineAccess(id)
  } catch (error) {
    disposeCrdt(nextDocument)
    if (token !== connectToken) return
    const message = errorText(error)
    pageDocumentState.loadError = message
    noticesState.editorError = message
  } finally {
    if (installingToken === token) installingToken = -1
  }
}

export async function connectDocument(id: DocumentId): Promise<void> {
  flushMentionReconcile()
  destroyCollaboration()
  const previousId = activeDocumentId ?? routingState.selectedId
  const token = ++connectToken
  waitingForInitialToken = -1
  installingToken = -1
  if (documentsState.pageMetaRefreshTimer) {
    clearTimeout(documentsState.pageMetaRefreshTimer)
    documentsState.pageMetaRefreshTimer = null
  }
  if (pageTitleState.titleSaveTimer) {
    clearTimeout(pageTitleState.titleSaveTimer)
    pageTitleState.titleSaveTimer = null
  }
  for (const timer of sectionSaveTimers.values()) clearTimeout(timer)
  sectionSaveTimers.clear()
  pageSectionsState.sectionDrafts.value = {}
  pageSectionsState.headingDrafts.value = {}
  pagePropertiesState.propertyDrafts.value = {}
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
  pagePropertiesState.propertyRenamePending = null
  pageDocumentState.newPropertyName = ''
  pagePropertiesState.newPropertyValue = ''
  pagePropertiesState.newPropertyType = 'string'
  checklistEntriesState.checklistDraft = null
  stopReferenceValueSubscriptions()
  referencesState.richTextReferences = {}
  stopReferenceResolvers(true)
  pageDocumentState.socket?.close()
  pageDocumentState.socket = null
  if (
    previousId &&
    previousId !== id &&
    offlinePolicyFor(previousId) === 'excluded'
  ) {
    void forgetSyncedDocument(previousId)
  }
  const previousCrdt: WasmCrdtDocument | null = activePageCrdt()
  pageDocumentState.crdt = null
  disposeCrdt(previousCrdt)
  pageDocumentState.initialLoaded = false
  pageDocumentState.loadError = ''
  pageDocumentState.tracesVersion += 1
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  }
  clearNotices()
  pageTitleState.titleDraft.value = ''
  pageTitleState.titleEditing = false
  if (previousId !== id) {
    clearPageHistory()
    routingState.focusedSectionKey = null
    arrangeState.pageReorderMode = false
    arrangeState.arrangeActiveSection = null
    endChecklistDrag()
  }
  activeDocumentId = id
  routingState.selectedId = id
  connectionState.connectionStatus = 'connecting'
  connectionState.connectionDetail = ''
  documentsState.pageActivity = null
  documentsState.pageWriters = null
  accessState.pageSchemaBlocked = false
  accessState.pageSnapshotReadOnly = false
  accessState.pageCanWrite = cachedWriteAccess(id)
  void loadPageActivity(id)
  void loadPageWriters(id)

  const handlers = makeHandlers(id, token)
  earlyUpdates = []
  const nextSocket = new DocumentSocket(id, { kind: 'document' }, handlers)
  pageDocumentState.socket = nextSocket
  nextSocket.connect()

  waitingForInitialToken = token
  let loaded: Uint8Array
  try {
    loaded = await nextSocket.waitForInitial(30_000)
  } catch (error) {
    if (token !== connectToken) return
    const message = errorText(error)
    pageDocumentState.loadError = message
    noticesState.editorError = message
    return
  } finally {
    if (waitingForInitialToken === token) waitingForInitialToken = -1
  }
  await installLoadedDocument(id, token, nextSocket, loaded, handlers)
}

export async function loadReadOnlySnapshotDocument(
  id: DocumentId,
  bytes: Uint8Array,
): Promise<void> {
  flushMentionReconcile()
  destroyCollaboration()
  const token = ++connectToken
  waitingForInitialToken = -1
  installingToken = -1
  incomingUpdateQueues.clear()
  if (documentsState.pageMetaRefreshTimer) {
    clearTimeout(documentsState.pageMetaRefreshTimer)
    documentsState.pageMetaRefreshTimer = null
  }
  if (pageTitleState.titleSaveTimer) {
    clearTimeout(pageTitleState.titleSaveTimer)
    pageTitleState.titleSaveTimer = null
  }
  for (const timer of sectionSaveTimers.values()) clearTimeout(timer)
  sectionSaveTimers.clear()
  pageSectionsState.sectionDrafts.value = {}
  pageSectionsState.headingDrafts.value = {}
  pagePropertiesState.propertyDrafts.value = {}
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
  pagePropertiesState.propertyRenamePending = null
  pageDocumentState.newPropertyName = ''
  pagePropertiesState.newPropertyValue = ''
  pagePropertiesState.newPropertyType = 'string'
  checklistEntriesState.checklistDraft = null
  stopReferenceValueSubscriptions()
  referencesState.richTextReferences = {}
  stopReferenceResolvers(true)
  stopTableSubscriptions()
  closeViewSourceEditor(false)
  pageDocumentState.socket?.close()
  pageDocumentState.socket = null
  const previousCrdt: WasmCrdtDocument | null = activePageCrdt()
  pageDocumentState.crdt = null
  disposeCrdt(previousCrdt)
  clearPageHistory()
  routingState.focusedSectionKey = null
  arrangeState.pageReorderMode = false
  arrangeState.arrangeActiveSection = null
  endChecklistDrag()
  activeDocumentId = id
  routingState.selectedId = id
  accessState.pageSchemaBlocked = false
  accessState.pageSnapshotReadOnly = true
  accessState.pageCanWrite = false
  pageDocumentState.initialLoaded = false
  pageDocumentState.loadError = ''
  pageTitleState.titleDraft.value = ''
  pageTitleState.titleEditing = false
  clearNotices()

  let nextDocument: WasmCrdtDocument | null = null
  try {
    await initWasm()
    if (token !== connectToken) return
    nextDocument = loadedCopy(bytes, id)
    nextDocument.setActorId?.(
      authState.session?.user_id ?? authState.currentUserSummary?.id ?? null,
    )
    nextDocument.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    nextDocument.setAutomationUsers?.(JSON.stringify(automationUserNames()))
    nextDocument.setAutomationGroups?.(JSON.stringify(automationGroupMembers()))
    const installedDocument = nextDocument
    pageDocumentState.crdt = installedDocument
    nextDocument = null
    createCollaboration(installedDocument, token, null)
    pageDocumentState.loadError = ''
    pageDocumentState.initialLoaded = true
    loadedToken = token
    refreshSnapshot()
    pageDocumentState.tracesVersion += 1
  } catch (error) {
    disposeCrdt(nextDocument)
    if (token !== connectToken) return
    const message = errorText(error)
    pageDocumentState.loadError = message
    noticesState.editorError = message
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

function declareOpenPageFromRow(): void {
  const id = routingState.selectedId
  const crdt = pageDocumentState.crdt
  if (!id || !crdt || accessState.pageSnapshotReadOnly) return
  if (declareFromRow(crdt, id)) refreshSnapshot()
}

export function watchOpenPageRow(): void {
  const id = routingState.selectedId
  const summary = id ? documentSummary(id) : undefined
  void summary?.properties.content_type
  void summary?.properties.folder
  void summary?.properties.parent
  void pageDocumentState.initialLoaded
  void propertySchemasState.records
  untrack(() => {
    if (accessState.pageSnapshotReadOnly) return
    declareOpenPageFromRow()
    syncOpenPagePropertySchemaContext()
  })
}

export function refreshSnapshot(): void {
  if (snapshotRefreshFrame !== null) {
    cancelAnimationFrame(snapshotRefreshFrame)
    snapshotRefreshFrame = null
  }
  if (!pageDocumentState.crdt) {
    pageDocumentState.readsById = false
    pageDocumentState.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: null,
    }
    return
  }
  try {
    pageDocumentState.snapshot = parseSnapshot(pageDocumentState.crdt)
    pageDocumentState.readsById = readsPropertiesById(pageDocumentState.crdt)
  } catch (error) {
    noticesState.editorError = errorText(error)
    return
  }
  pageDocumentState.loadError = ''
  pageDocumentState.initialLoaded = true

  const storedProperties =
    pageDocumentState.snapshot.properties &&
    typeof pageDocumentState.snapshot.properties === 'object' &&
    !Array.isArray(pageDocumentState.snapshot.properties)
      ? (pageDocumentState.snapshot.properties as Record<string, unknown>)
      : {}
  const nextTitle =
    typeof storedProperties.title === 'string'
      ? storedProperties.title
      : typeof documentsState.selectedDocument?.properties.title === 'string'
        ? documentsState.selectedDocument.properties.title
        : ''
  if (!pageTitleState.titleEditing) pageTitleState.titleDraft.value = nextTitle

  if (routingState.selectedId && !accessState.pageSnapshotReadOnly) {
    const selectedId = routingState.selectedId
    const sidebarTitle = nextTitle.trim() || 'Untitled'
    if (documentsState.pageTitles[selectedId] !== sidebarTitle) {
      documentsState.pageTitles = {
        ...documentsState.pageTitles,
        [selectedId]: sidebarTitle,
      }
    }
    const existingDoc = documentsState.selectedDocument
    if (existingDoc && existingDoc.id === selectedId) {
      const mergedProperties: Record<string, unknown> = {}
      for (const key of STRUCTURAL_PROPERTY_KEYS) {
        if (key in existingDoc.properties) {
          mergedProperties[key] = existingDoc.properties[key]
        }
      }
      for (const [key, value] of Object.entries(storedProperties)) {
        if (!STRUCTURAL_PROPERTY_KEYS.has(key)) {
          mergedProperties[key] = value
        }
      }
      if (!sameValue(existingDoc.properties, mergedProperties)) {
        const updatedDoc = { ...existingDoc, properties: mergedProperties }
        documentsState.documents = documentsState.documents.map((document) =>
          document.id === selectedId ? updatedDoc : document,
        )
        if (documentsState.documentMetadata[selectedId]) {
          documentsState.documentMetadata = {
            ...documentsState.documentMetadata,
            [selectedId]: updatedDoc,
          }
        }
        void workspaceCoreUpdateDocumentProperties(
          selectedId,
          mergedProperties,
        ).catch(() => undefined)
      }
    }
  }

  if (!pageDocumentState.snapshot.shape) return
  syncReferences()
}

export function applySectionValues(entries: Array<[string, unknown]>): void {
  if (!pageDocumentState.crdt) return
  if (!requireLocalWrite()) return
  if (!pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return
  }
  noticesState.editorError = ''
  try {
    let changed = false
    for (const [section, value] of entries) {
      if (sameValue(pageDocumentState.snapshot.sections[section], value))
        continue
      const update = pageDocumentState.crdt.setSection(
        section,
        JSON.stringify(value),
      )
      if (update.length > 0) {
        sendPageUpdate(update)
        changed = true
      }
    }
    if (changed) {
      refreshSnapshot()
      touchSelectedDocument()
    }
  } catch (error) {
    noticesState.editorError = errorText(error)
  }
}

export interface PageBlocksWrite {
  sent: boolean
  refused: unknown
}

const PAGE_NOT_WRITABLE = new Error('The page cannot be written here')

export function writePageBlocksOutcome(
  write: (
    document: WasmCrdtDocument,
    made: (update: Uint8Array) => void,
  ) => void,
): PageBlocksWrite {
  const document = activePageCrdt()
  if (!document) return { sent: false, refused: PAGE_NOT_WRITABLE }
  if (!requireLocalWrite()) return { sent: false, refused: PAGE_NOT_WRITABLE }
  if (!pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return { sent: false, refused: PAGE_NOT_WRITABLE }
  }
  const updates: Uint8Array[] = []
  let refused: unknown = null
  document.setAutomationUsers?.(JSON.stringify(automationUserNames()))
  document.setAutomationGroups?.(JSON.stringify(automationGroupMembers()))
  try {
    write(document, (update) => {
      if (!addsNothing(update)) updates.push(update)
    })
  } catch (error) {
    refused = error
  }
  if (updates.length > 0) {
    if (typeof document.reconcileCommenters === 'function') {
      try {
        const reconciledCommenters = document.reconcileCommenters()
        if (!addsNothing(reconciledCommenters)) {
          updates.push(reconciledCommenters)
        }
      } catch (error) {
        refused ??= error
      }
    }
    sendPageUpdate(
      updates.length === 1
        ? (updates[0] as Uint8Array)
        : mergeUpdatesWasm(updates),
    )
    refreshSnapshot()
    touchSelectedDocument()
  }
  if (refused !== null) noticesState.editorError = errorText(refused)
  return { sent: updates.length > 0, refused }
}

export function writePageBlocks(
  write: (
    document: WasmCrdtDocument,
    made: (update: Uint8Array) => void,
  ) => void,
): boolean {
  return writePageBlocksOutcome(write).sent
}

export function sendPageUpdate(update: Uint8Array): void {
  if (update.length === 0) return
  const socket = pageDocumentState.socket
  if (socket) flushSocketCollabUpdates(socket)
  socket?.sendUpdate(update)
  if (pageDocumentState.crdt) {
    notifyCrdtExternalChange(pageDocumentState.crdt, 'local')
  }
  if (!addsNothing(update)) scheduleMentionReconcile(connectToken)
  reportPageAutomations()
}

export function sendPageTraceUpdate(update: Uint8Array): void {
  if (update.length === 0) return
  const socket = pageDocumentState.socket
  if (socket) flushSocketCollabUpdates(socket)
  socket?.sendUpdate(update)
  if (pageDocumentState.crdt) {
    takeAutomationTracesChanged(pageDocumentState.crdt)
  }
  pageDocumentState.tracesVersion += 1
}

export function reportPageAutomations(): void {
  const crdt = pageDocumentState.crdt
  if (crdt && takeAutomationTracesChanged(crdt)) {
    pageDocumentState.tracesVersion += 1
  }
  const pageId = routingState.selectedId
  if (pageId) announceAutomationRuns(pageId, crdt?.takeAutomationRuns())
  const changes = crdt?.takeLocalChanges()
  if (pageId && changes) reportLocalChanges(pageId, changes)
}

export function closeSelectedPage(expectedId?: DocumentId): void {
  if (expectedId !== undefined && activeDocumentId !== expectedId) return
  flushMentionReconcile()
  destroyCollaboration()
  const closedId = activeDocumentId ?? routingState.selectedId
  activeDocumentId = null
  pageDocumentState.socket?.close()
  pageDocumentState.socket = null
  connectToken += 1
  waitingForInitialToken = -1
  installingToken = -1
  incomingUpdateQueues.clear()
  if (closedId && offlinePolicyFor(closedId) === 'excluded') {
    void forgetSyncedDocument(closedId)
  }
  clearPageHistory()
  routingState.selectedId = null
  routingState.focusedSectionKey = null
  arrangeState.pageReorderMode = false
  arrangeState.arrangeActiveSection = null
  endChecklistDrag()
  const closedCrdt: WasmCrdtDocument | null = activePageCrdt()
  pageDocumentState.crdt = null
  disposeCrdt(closedCrdt)
  pageDocumentState.initialLoaded = false
  pageDocumentState.loadError = ''
  pageDocumentState.tracesVersion += 1
  documentsState.pageActivity = null
  documentsState.pageWriters = null
  accessState.pageSchemaBlocked = false
  accessState.pageSnapshotReadOnly = false
  accessState.pageCanWrite = true
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  }
  pageTitleState.titleDraft.value = ''
  pageSectionsState.sectionDrafts.value = {}
  pageSectionsState.headingDrafts.value = {}
  pagePropertiesState.propertyDrafts.value = {}
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
  pagePropertiesState.propertyRenamePending = null
  pageDocumentState.newPropertyName = ''
  pagePropertiesState.newPropertyValue = ''
  pagePropertiesState.newPropertyType = 'string'
  checklistEntriesState.checklistDraft = null
  stopReferenceValueSubscriptions()
  stopReferenceResolvers(true)
  stopTableSubscriptions()
  closeViewSourceEditor(false)
}
