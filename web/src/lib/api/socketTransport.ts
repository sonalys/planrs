import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import type { AccessRelation, Snapshot } from '@/lib/models/types'
import { releaseUnloadGuard } from '@/lib/utils/unloadGuard'
import { CHUNK_SIZE, ChunkAssembler, chunkFrames } from './chunks'
import {
  isUnsyncedDocument,
  readCachedState,
  snapshotFromState,
} from './offline'
import { reportSessionEnded } from './sessionEnd'
import { openHubWebSocket, type HubWebSocket } from './sharedWebSocket'
import {
  clearAllPendingFlushes,
  groupKey,
  isDocumentRefused,
  snapshotSection,
  SocketReplayController,
  type DocumentCommand,
  type HubGroup,
  type HubSocket,
  type SocketStatus,
  type UpdateSend,
} from './socketReplay'
import {
  decodeServerFrame,
  encodeClientMessage,
  sendClientMessage,
  sendClientMessages,
  WIRE_MISMATCH_CLOSE_CODE,
  WIRE_VERSION,
  type ClientMessage,
  type DocumentResetMessage,
  type SectionEventMessage,
  type ServerMessage,
  type SubscriptionMode,
} from './wire'
import {
  applyWorkspaceCoreLiveUpdate,
  applyWorkspaceCoreUpdate,
} from './workspaceCore'
import { YrsReplicaDoc } from './yrsReplica'

const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000

const SESSION_ENDED_CLOSE_CODE = 4401
const SESSION_ENDED_DETAIL = 'session ended'

const WIRE_MISMATCH_DETAIL = 'app update required'

const WIRE_RELOAD_KEY = 'planrs.wireReloadAt'
const WIRE_RELOAD_WINDOW_MS = 60_000

let reloadApp: () => void = () => location.reload()

export function setAppReload(reload: () => void): void {
  reloadApp = reload
}

function reloadForWireMismatch(): void {
  try {
    const last = Number(sessionStorage.getItem(WIRE_RELOAD_KEY))
    if (Date.now() - last < WIRE_RELOAD_WINDOW_MS) return
    sessionStorage.setItem(WIRE_RELOAD_KEY, String(Date.now()))
  } catch {
    return
  }
  releaseUnloadGuard()
  reloadApp()
}

let internalSocketFactory: ((id: DocumentId) => HubSocket) | null = null

export function setInternalSocketFactory(
  factory: (id: DocumentId) => HubSocket,
): void {
  internalSocketFactory = factory
}

export interface NotificationLivePayload {
  notification?: unknown
  read_cursor?: unknown
  snapshot?: {
    items: unknown[]
    next_cursor?: string
    read_cursor?: unknown
  }
}

export interface RecurringTasksLivePayload {
  checked_at_ms: number
  tasks: unknown[]
}

const NO_GROUPS: ReadonlySet<HubGroup> = new Set()

class GroupIndex {
  private readonly byKey = new Map<string, HubGroup>()
  private readonly byDocument = new Map<string, Set<HubGroup>>()

  get size(): number {
    return this.byKey.size
  }

  get(key: string): HubGroup | undefined {
    return this.byKey.get(key)
  }

  set(key: string, group: HubGroup): void {
    this.delete(key)
    this.byKey.set(key, group)
    let groups = this.byDocument.get(group.documentId)
    if (!groups) {
      groups = new Set()
      this.byDocument.set(group.documentId, groups)
    }
    groups.add(group)
  }

  delete(key: string): void {
    const group = this.byKey.get(key)
    if (!group) return
    this.byKey.delete(key)
    const groups = this.byDocument.get(group.documentId)
    groups?.delete(group)
    if (groups?.size === 0) this.byDocument.delete(group.documentId)
  }

  values(): IterableIterator<HubGroup> {
    return this.byKey.values()
  }

  [Symbol.iterator](): IterableIterator<[string, HubGroup]> {
    return this.byKey[Symbol.iterator]()
  }

  ofDocument(documentId: string): ReadonlySet<HubGroup> {
    return this.byDocument.get(documentId) ?? NO_GROUPS
  }
}

class DocumentHub {
  private ws: HubWebSocket | null = null

  private outbox: ClientMessage[] = []
  private outboxSocket: HubWebSocket | null = null
  private outboxQueued = false
  private forceSharedReconnect = false
  private readonly groups = new GroupIndex()
  private readonly assemblers = new Map<string, ChunkAssembler>()
  private readonly pendingResets = new Map<string, DocumentResetMessage[]>()
  private readonly replica = new Map<string, YrsReplicaDoc>()
  private readonly sectionValues = new Map<
    string,
    Map<string, { present: boolean; value: unknown }>
  >()
  private readonly localSectionEpoch = new Map<string, number>()

  private readonly projecting = new Map<string, { again: boolean }>()
  private readonly coreIndexTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >()
  private readonly coreIndexStates = new Map<
    string,
    { id: DocumentId; state: Uint8Array | null; resetProperties: boolean }
  >()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectDelay = RECONNECT_BASE_MS
  private connecting = false
  private connectionStatus: SocketStatus = 'offline'
  private connectionDetail = ''
  private offlineKnown = false

  private sessionEnded = false

  private wireMismatch = false
  private readonly onlineHandler = () => this.reconnectNow()
  private readonly visibilityHandler = () => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      !this.ws &&
      this.reconnectTimer &&
      this.hasSubscribers()
    ) {
      this.reconnectNow()
    }
  }
  private readonly connectionHandlers = new Set<
    (status: SocketStatus, detail: string) => void
  >()
  private readonly accessHandlers = new Set<
    (relations: AccessRelation[], meta?: { livePush: boolean }) => void
  >()
  private readonly notificationHandlers = new Set<
    (payload: NotificationLivePayload) => void
  >()
  private readonly recurringTasksHandlers = new Set<
    (payload: RecurringTasksLivePayload) => void
  >()

  private receivedAccessSnapshotOnSocket = false

  private reconnectedAccess = false
  private readonly replayController: SocketReplayController

  constructor() {
    this.replayController = new SocketReplayController({
      isOpen: () => this.ws?.readyState === WebSocket.OPEN,
      isOffline: () => this.offlineKnown,
      isSessionEnded: () => this.sessionEnded,
      markOffline: (detail) => this.markOffline(detail),
      sendBinary: (documentId, update, epoch) =>
        this.sendBinary(documentId, update, epoch),
      sendSubscribe: (group) => this.sendSubscribe(group),
      applyReplicaIfPresent: (documentId, update) => {
        const replica = this.replica.get(documentId)
        if (replica) replica.applyUpdate(update)
      },
      hasLiveReplica: (documentId) => this.hasLiveReplica(documentId),
      hasBinaryGroup: (documentId) => this.hasBinaryGroup(documentId),
      groupsOfDocument: (documentId) => this.groups.ofDocument(documentId),
      allGroups: () => this.groups.values(),
      resetViews: (documentId, document, event) =>
        this.resetViews(documentId, document, event),
      deliverFrame: (documentId, update, inConfirmed) =>
        this.deliverFrame(documentId, update, inConfirmed),
      fanOutUpdate: (documentId, update, cached, source) =>
        this.fanOutUpdate(documentId, update, cached, source),
      createInternalSocket: (id) => {
        if (!internalSocketFactory) {
          throw new Error('DocumentSocket factory is not registered')
        }
        return internalSocketFactory(id)
      },
    })
  }

  registerAccessHandler(
    handler: (
      relations: AccessRelation[],
      meta?: { livePush: boolean },
    ) => void,
  ): () => void {
    this.accessHandlers.add(handler)
    this.ensureSocket()
    return () => {
      this.accessHandlers.delete(handler)
      if (!this.hasSubscribers()) {
        this.closeSocket()
      }
    }
  }

  registerNotificationHandler(
    handler: (payload: NotificationLivePayload) => void,
  ): () => void {
    this.notificationHandlers.add(handler)
    this.ensureSocket()
    return () => {
      this.notificationHandlers.delete(handler)
      if (!this.hasSubscribers()) {
        this.closeSocket()
      }
    }
  }

  registerRecurringTasksHandler(
    handler: (payload: RecurringTasksLivePayload) => void,
  ): () => void {
    this.recurringTasksHandlers.add(handler)
    this.ensureSocket()
    return () => {
      this.recurringTasksHandlers.delete(handler)
      if (!this.hasSubscribers()) {
        this.closeSocket()
      }
    }
  }

  requestNotificationsRefresh(): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    try {
      this.queueMessage({ type: 'refresh_notifications' })
      return true
    } catch {
      return false
    }
  }

  subscribeConnection(
    handler: (status: SocketStatus, detail: string) => void,
  ): () => void {
    this.connectionHandlers.add(handler)
    handler(this.connectionStatus, this.connectionDetail)
    this.ensureSocket()
    return () => {
      this.connectionHandlers.delete(handler)
      if (!this.hasSubscribers()) {
        this.closeSocket()
      }
    }
  }

  private setConnectionStatus(status: SocketStatus, detail = ''): void {
    if (status === this.connectionStatus && detail === this.connectionDetail) {
      return
    }
    this.connectionStatus = status
    this.connectionDetail = detail
    for (const handler of this.connectionHandlers) handler(status, detail)
  }

  private hasSubscribers(): boolean {
    for (const group of this.groups.values()) {
      for (const socket of group.sockets) {
        if (!this.replayController.isOwned(socket)) return true
      }
    }
    return (
      this.accessHandlers.size > 0 ||
      this.notificationHandlers.size > 0 ||
      this.recurringTasksHandlers.size > 0 ||
      this.connectionHandlers.size > 0
    )
  }

  isOffline(): boolean {
    return this.offlineKnown
  }

  reconnect(): void {
    this.offlineKnown = false
    this.sessionEnded = false
    this.reconnectedAccess = false
    this.forceSharedReconnect = true
    this.closeSocket()
    if (this.hasSubscribers()) {
      this.ensureSocket()
    }
  }

  markTransportOffline(detail = 'network unavailable'): void {
    this.markOffline(detail)
  }

  markTransportOnline(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.offlineKnown = false
      this.setConnectionStatus('open')
      return
    }
    if (this.hasSubscribers()) this.reconnectNow()
  }

  subscribe(
    socket: HubSocket,
    documentId: string,
    mode: SubscriptionMode,
  ): void {
    const key = groupKey(documentId, mode)
    let group = this.groups.get(key)
    if (!group) {
      group = {
        key,
        documentId,
        mode,
        sockets: new Set(),
        serverSubscribed: false,
        stateDue: false,
        stateSince: false,
        stateEpoch: 0,
        emitted: new Map(),
        unanswered: 0,
      }
      this.groups.set(key, group)
    }
    const isNew = group.sockets.size === 0
    group.sockets.add(socket)
    if (isNew && mode.kind === 'sections' && this.hasLiveReplica(documentId)) {
      this.projectSections(documentId)
    }
    if (isNew) {
      const hasActiveStream = [...this.groups.ofDocument(documentId)].some(
        (candidate) =>
          candidate !== group &&
          candidate.documentId === documentId &&
          candidate.mode.kind !== 'sections' &&
          candidate.sockets.size > 0,
      )
      this.ensureSocket()
      if (this.ws?.readyState === WebSocket.OPEN) {
        if (
          mode.kind === 'stream' &&
          hasActiveStream &&
          this.replica.has(documentId) &&
          !this.replayController.isRollingBack(documentId)
        ) {
          this.replayToLateJoiner(group, socket)
          socket.hubAdoptSubscription()
        } else {
          this.sendSubscribe(group)
        }
      }
    }
    if (!isNew) {
      if (!this.replayController.isRollingBack(documentId)) {
        this.replayToLateJoiner(group, socket)
      }
      if (group.serverSubscribed) socket.hubAdoptSubscription()
    }
  }

  unsubscribe(
    socket: HubSocket,
    documentId: string,
    mode: SubscriptionMode,
  ): void {
    const key = groupKey(documentId, mode)
    const group = this.groups.get(key)
    if (!group) return
    group.sockets.delete(socket)
    if (group.sockets.size > 0) return
    this.groups.delete(key)
    const stillUsed = this.groups.ofDocument(documentId).size > 0
    if (!stillUsed) {
      this.assemblers.delete(documentId)
      this.pendingResets.delete(documentId)
      this.dropReplica(documentId)
      this.sectionValues.delete(documentId)
      this.replayController.clearRollback(documentId)
    } else if (!this.hasBinaryGroup(documentId)) {
      this.dropReplica(documentId)
    }
    if (this.ws?.readyState === WebSocket.OPEN && group.serverSubscribed) {
      this.queueMessage({ type: 'unsubscribe', document_id: documentId, mode })
    }
    const remaining = [...this.groups.ofDocument(documentId)]
    const hasBinarySubscription = remaining.some(
      (candidate) =>
        candidate.serverSubscribed && candidate.mode.kind !== 'sections',
    )
    if (!hasBinarySubscription && this.ws?.readyState === WebSocket.OPEN) {
      const candidate = remaining.find(
        (entry) => entry.mode.kind !== 'sections',
      )
      if (candidate) this.sendSubscribe(candidate)
    }
    if (!this.hasSubscribers()) {
      this.closeSocket()
    }
  }

  sendCommand(documentId: string, command: DocumentCommand): void {
    const message = { ...command, document_id: documentId } as ClientMessage
    if (message.type === 'get_section') this.queueMessage(message)
    else this.sendMessage(message)
  }

  sendUpdate(
    socket: HubSocket,
    documentId: string,
    update: Uint8Array,
    key: string,
    epoch?: number,
  ): UpdateSend {
    return this.replayController.sendUpdate(
      socket,
      documentId,
      update,
      key,
      epoch,
    )
  }

  currentEpoch(documentId: string): number {
    return this.replayController.currentEpoch(documentId)
  }

  noteEpoch(documentId: string, epoch: number): void {
    this.replayController.noteEpoch(documentId, epoch)
  }

  noteEpochDiscarded(
    documentId: string,
    epoch: number,
    keys: readonly string[],
  ): void {
    this.replayController.noteEpochDiscarded(documentId, epoch, keys)
  }

  sendUnanswered(socket: HubSocket, documentId: string): void {
    this.replayController.sendUnanswered(socket, documentId)
  }

  hasUnsent(documentId: string): boolean {
    return this.replayController.hasUnsent(documentId)
  }

  mergeLocalState(documentId: string, state: Uint8Array): void {
    const replica = this.replica.get(documentId)
    if (!replica) return
    replica.applyUpdate(state)
    if (this.hasLiveReplica(documentId)) this.projectSections(documentId)
  }

  rebuiltFromMarker(documentId: string, state: Uint8Array): void {
    const previous = this.replica.get(documentId)
    if (!previous) return
    previous.free()
    this.replica.set(documentId, new YrsReplicaDoc(state))
    if (this.hasLiveReplica(documentId)) this.projectSections(documentId)
  }

  stateInstalled(documentId: string): void {
    this.replayController.stateInstalled(documentId)
  }

  discardsWrites(documentId: string): boolean {
    return this.replayController.discardsWrites(documentId)
  }

  noteRecordsRead(documentId: string): void {
    this.replayController.noteRecordsRead(documentId)
  }

  noteUnacked(
    documentId: string,
    updates: ReadonlyArray<{ key: string; update: Uint8Array; epoch?: number }>,
  ): void {
    this.replayController.noteUnacked(documentId, updates)
  }

  replayPendingContent(): Promise<void> {
    return this.replayController.replayPendingContent()
  }

  replayDeviceUpdates(): Promise<void> {
    return this.replayController.replayDeviceUpdates()
  }

  syncDocument(id: string): Promise<void> {
    return this.replayController.syncDocument(id)
  }

  discardUpdatesRequiring(id: string, message: string): Promise<string[]> {
    return this.replayController.discardUpdatesRequiring(id, message)
  }

  private flushCoreIndex(pending: {
    id: DocumentId
    state: Uint8Array | null
    resetProperties: boolean
  }): void {
    if (pending.state !== null) {
      void applyWorkspaceCoreUpdate(
        pending.id,
        pending.state,
        true,
        pending.resetProperties,
      )
      return
    }
    const replica = this.replica.get(pending.id)
    if (replica) {
      void applyWorkspaceCoreLiveUpdate(pending.id, () => replica.encodeState())
      return
    }
    void applyWorkspaceCoreLiveUpdate(pending.id)
  }

  private cancelCoreIndex(documentId: string, flush: boolean): void {
    const timer = this.coreIndexTimers.get(documentId)
    if (timer) {
      clearTimeout(timer)
      this.coreIndexTimers.delete(documentId)
    }
    const pending = this.coreIndexStates.get(documentId)
    this.coreIndexStates.delete(documentId)
    if (flush && pending) {
      this.flushCoreIndex(pending)
    }
  }

  private scheduleCoreIndex(
    documentId: string,
    state: Uint8Array | null,
    fullState: boolean,
    resetProperties = false,
  ): void {
    const id = tryDocumentId(documentId)
    if (!id) return
    const existing = this.coreIndexTimers.get(documentId)
    if (existing) clearTimeout(existing)
    if (!fullState && state !== null) {
      this.coreIndexTimers.delete(documentId)
      this.coreIndexStates.delete(documentId)
      void applyWorkspaceCoreUpdate(id, state, false, false)
      return
    }
    const previousReset =
      this.coreIndexStates.get(documentId)?.resetProperties ?? false
    this.coreIndexStates.set(documentId, {
      id,
      state,
      resetProperties: resetProperties || previousReset,
    })
    const timer = setTimeout(() => {
      this.coreIndexTimers.delete(documentId)
      const pending = this.coreIndexStates.get(documentId)
      this.coreIndexStates.delete(documentId)
      if (!pending) return
      this.flushCoreIndex(pending)
    }, 350)
    this.coreIndexTimers.set(documentId, timer)
  }

  private dropReplica(documentId: string): void {
    this.cancelCoreIndex(documentId, true)
    this.replica.get(documentId)?.free()
    this.replica.delete(documentId)
    this.replayController.dropDocumentState(documentId)
  }

  localUpdate(
    source: HubSocket,
    documentId: string,
    update: Uint8Array,
    cached: Promise<boolean>,
  ): void {
    this.fanOutUpdate(documentId, update, cached, source)
  }

  broadcastToPeers(
    documentId: string,
    update: Uint8Array,
    key: string,
    epoch?: number,
  ): void {
    this.replayController.broadcastToPeers(documentId, update, key, epoch)
  }

  private fanOutUpdate(
    documentId: string,
    update: Uint8Array,
    cached: Promise<boolean>,
    source: HubSocket | null,
  ): void {
    const replica = this.replica.get(documentId)
    if (replica) replica.applyUpdate(update)

    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId) continue
      if (group.mode.kind === 'sections') continue
      for (const socket of group.sockets) {
        if (socket !== source) socket.hubLocalUpdate(update)
      }
    }

    if (replica && this.hasLiveReplica(documentId)) {
      void cached.then((applied) => {
        if (applied) this.scheduleCoreIndex(documentId, null, true)
      })
      this.projectSections(documentId)
      return
    }
    const epoch = (this.localSectionEpoch.get(documentId) ?? 0) + 1
    this.localSectionEpoch.set(documentId, epoch)
    void cached.then(async (applied) => {
      if (!applied) return
      this.scheduleCoreIndex(documentId, null, true)
      const state = await readCachedState(documentId).catch(() => null)
      if (!state) return
      if (
        !this.replica.has(documentId) &&
        this.groups.ofDocument(documentId).size > 0
      ) {
        this.replica.set(documentId, new YrsReplicaDoc(state))
      }
      if (this.hasLiveReplica(documentId)) this.projectSections(documentId)
      else void this.emitLocalSections(documentId, state, source, epoch)
    })
  }

  private hasLiveReplica(documentId: string): boolean {
    return this.replica.has(documentId) && this.hasBinaryGroup(documentId)
  }

  private hasBinaryGroup(documentId: string): boolean {
    for (const group of this.groups.ofDocument(documentId)) {
      if (
        group.documentId === documentId &&
        group.mode.kind !== 'sections' &&
        group.sockets.size > 0
      ) {
        return true
      }
    }
    return false
  }

  private projectSections(documentId: string): void {
    const running = this.projecting.get(documentId)
    if (running) {
      running.again = true
      return
    }
    const run = { again: true }
    this.projecting.set(documentId, run)
    void (async () => {
      try {
        while (run.again) {
          run.again = false
          const replica = this.replica.get(documentId)
          if (!replica || !this.hasLiveReplica(documentId)) return
          if (!this.hasSectionsGroup(documentId)) return
          const epoch = (this.localSectionEpoch.get(documentId) ?? 0) + 1
          this.localSectionEpoch.set(documentId, epoch)
          let snapshot: Snapshot
          try {
            snapshot = await snapshotFromState(
              replica.encodeState(),
              documentId,
            )
          } catch {
            return
          }
          if (this.localSectionEpoch.get(documentId) !== epoch) {
            run.again = true
            continue
          }
          this.emitSnapshotSections(documentId, snapshot, null, true)
        }
      } finally {
        this.projecting.delete(documentId)
      }
    })()
  }

  private hasSectionsGroup(documentId: string): boolean {
    for (const group of this.groups.ofDocument(documentId)) {
      if (
        group.documentId === documentId &&
        group.mode.kind === 'sections' &&
        group.sockets.size > 0
      ) {
        return true
      }
    }
    return false
  }

  private emitSnapshotSections(
    documentId: string,
    snapshot: Snapshot,
    source: HubSocket | null,
    changedOnly: boolean,
  ): void {
    const values =
      this.sectionValues.get(documentId) ??
      new Map<string, { present: boolean; value: unknown }>()
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId) continue
      if (group.mode.kind !== 'sections' || group.sockets.size === 0) continue
      for (const section of group.mode.sections) {
        const entry = snapshotSection(snapshot, section)
        values.set(section, entry)
        const json = JSON.stringify(entry) ?? ''
        if (changedOnly && group.emitted.get(section) === json) continue
        group.emitted.set(section, json)
        const message: SectionEventMessage = {
          type: 'section_event',
          document_id: documentId,
          id: 0,
          section,
          present: entry.present,
          value: entry.value,
        }
        for (const socket of group.sockets) {
          if (socket === source) continue
          socket.hubSectionEvent(message)
        }
      }
    }
    this.sectionValues.set(documentId, values)
  }

  private async emitLocalSections(
    documentId: string,
    state: Uint8Array,
    source: HubSocket | null,
    epoch: number,
  ): Promise<void> {
    const groups = [...this.groups.ofDocument(documentId)].filter(
      (group) =>
        group.documentId === documentId &&
        group.mode.kind === 'sections' &&
        group.sockets.size > 0,
    )
    if (groups.length === 0) return

    let snapshot: Snapshot
    try {
      snapshot = await snapshotFromState(state, documentId)
    } catch {
      return
    }
    if (this.localSectionEpoch.get(documentId) !== epoch) return
    this.emitSnapshotSections(documentId, snapshot, source, false)
  }

  sendAwareness(documentId: string, update: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.sendMessage({ type: 'awareness', document_id: documentId, update })
  }

  requestAwareness(documentId: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.queueMessage({ type: 'awareness_request', document_id: documentId })
  }

  private ensureSocket(): void {
    if (this.ws || this.connecting || !this.hasSubscribers()) {
      return
    }
    if (this.sessionEnded) {
      this.markOffline(SESSION_ENDED_DETAIL)
      return
    }
    if (this.wireMismatch) {
      this.markOffline(WIRE_MISMATCH_DETAIL)
      return
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineHandler)
      window.addEventListener('online', this.onlineHandler)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      document.addEventListener('visibilitychange', this.visibilityHandler)
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.markOffline()
      return
    }
    this.connecting = true
    this.setConnectionStatus('connecting')
    const url = new URL('/api/ws', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('wire', String(WIRE_VERSION))
    const forceReconnect = this.forceSharedReconnect
    this.forceSharedReconnect = false
    let ws: HubWebSocket
    try {
      ws = openHubWebSocket(url.href, forceReconnect)
    } catch {
      this.connecting = false
      this.markOffline()
      this.scheduleReconnect()
      return
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.forEachSocket((socket) => socket.hubStatus('connecting'))
    ws.onopen = () => {
      if (this.ws !== ws) return
      this.connecting = false
      this.offlineKnown = false
      this.receivedAccessSnapshotOnSocket = false
      this.reconnectDelay = RECONNECT_BASE_MS
      this.forgetInFlight()
      clearAllPendingFlushes()
      this.setConnectionStatus('open')
      this.forEachSocket((socket) => {
        socket.hubPreparingResync()
        socket.hubStatus('open')
        socket.hubStartGraceTimer()
      })
      for (const group of this.groups.values()) {
        group.stateDue = false
        this.sendSubscribe(group)
      }
    }
    ws.onmessage = (event) => this.handleMessage(event)
    ws.onerror = () => {
      if (this.ws !== ws) return
      this.setConnectionStatus('error')
      this.forEachSocket((socket) => socket.hubStatus('error'))
      this.markOffline('connection error')
    }
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      const hadSnapshot = this.receivedAccessSnapshotOnSocket
      this.ws = null
      this.connecting = false
      this.receivedAccessSnapshotOnSocket = false
      this.forgetInFlight()
      if (event.code === SESSION_ENDED_CLOSE_CODE) {
        this.sessionEnded = true
        this.reconnectedAccess = false
        this.clearReconnect()
        this.forEachSocket((socket) =>
          socket.hubStatus('closed', SESSION_ENDED_DETAIL),
        )
        this.markOffline(SESSION_ENDED_DETAIL)
        reportSessionEnded()
        return
      }
      if (event.code === WIRE_MISMATCH_CLOSE_CODE) {
        this.wireMismatch = true
        this.reconnectedAccess = false
        this.clearReconnect()
        this.forEachSocket((socket) =>
          socket.hubStatus('closed', WIRE_MISMATCH_DETAIL),
        )
        this.markOffline(WIRE_MISMATCH_DETAIL)
        reloadForWireMismatch()
        return
      }
      if (hadSnapshot) this.reconnectedAccess = true
      const detail = event.reason || `code ${event.code}`
      this.forEachSocket((socket) => socket.hubStatus('closed', detail))
      this.markOffline(detail)
      this.scheduleReconnect()
    }
  }

  private forgetInFlight(): void {
    for (const group of this.groups.values()) group.unanswered = 0
    this.pendingResets.clear()
    this.replayController.forgetInFlight()
  }

  private closeSocket(): void {
    this.clearReconnect()
    const ws = this.ws
    this.ws = null
    this.connecting = false
    this.receivedAccessSnapshotOnSocket = false
    if (!this.hasSubscribers()) {
      this.reconnectedAccess = false
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.visibilityHandler)
      }
    }
    this.forgetInFlight()
    this.replayController.closeAllOwned()
    if (
      ws &&
      (ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING)
    ) {
      ws.close()
    }
    this.notifyOffline()
  }

  private markOffline(detail = ''): void {
    this.offlineKnown = true
    this.notifyOffline(detail)
  }

  private notifyOffline(detail = ''): void {
    this.setConnectionStatus('offline', detail)
    this.forEachSocket((socket) => socket.hubOffline())
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.hasSubscribers()) {
      return
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.ensureSocket()
    }, delay)
  }

  private reconnectNow(): void {
    if (this.ws || !this.hasSubscribers()) {
      return
    }
    this.clearReconnect()
    this.reconnectDelay = RECONNECT_BASE_MS
    this.ensureSocket()
  }

  private clearReconnect(): void {
    if (!this.reconnectTimer) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  documentSynced(documentId: string): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId) continue
      for (const socket of group.sockets) {
        socket.hubPreparingResync()
        socket.hubStartGraceTimer()
      }
      this.sendSubscribe(group)
    }
  }

  private sendSubscribe(group: HubGroup): void {
    if (isUnsyncedDocument(group.documentId)) return
    this.queueMessage({
      type: 'subscribe',
      document_id: group.documentId,
      mode: group.mode,
      state_vector: this.replayController.heldStateVector(group),
      epoch: this.replayController.heldEpoch(group.documentId),
    })
    group.serverSubscribed = true
    group.unanswered += 1
  }

  private queueMessage(message: ClientMessage): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    if (this.outboxSocket !== ws) {
      this.outbox = []
      this.outboxSocket = ws
    }
    encodeClientMessage(message)
    this.outbox.push(message)
    if (this.outboxQueued) return
    this.outboxQueued = true
    queueMicrotask(() => {
      this.outboxQueued = false
      this.flushOutbox()
    })
  }

  private flushOutbox(): void {
    if (this.outbox.length === 0) return
    const messages = this.outbox
    this.outbox = []
    const ws = this.ws
    if (!ws || ws !== this.outboxSocket || ws.readyState !== WebSocket.OPEN) {
      return
    }
    sendClientMessages(ws, messages, CHUNK_SIZE)
  }

  private sendMessage(message: ClientMessage): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    this.flushOutbox()
    sendClientMessage(ws, message)
  }

  private sendBinary(
    documentId: string,
    update: Uint8Array,
    epoch: number,
  ): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    this.flushOutbox()
    for (const payload of chunkFrames(update)) {
      sendClientMessage(ws, {
        type: 'update',
        document_id: documentId,
        payload,
        epoch,
      })
    }
  }

  private applyReplica(documentId: string, update: Uint8Array): void {
    let doc = this.replica.get(documentId)
    if (!doc) {
      doc = new YrsReplicaDoc()
      this.replica.set(documentId, doc)
    }
    doc.applyUpdate(update)
  }

  private replayToLateJoiner(group: HubGroup, socket: HubSocket): void {
    queueMicrotask(() => {
      if (group.mode.kind === 'sections') {
        const values = this.sectionValues.get(group.documentId)
        if (!values) return
        for (const section of group.mode.sections) {
          const entry = values.get(section)
          if (!entry) continue
          socket.hubSectionEvent({
            type: 'section_event',
            document_id: group.documentId,
            id: 0,
            section,
            present: entry.present,
            value: entry.value,
          })
        }
        return
      }
      const doc = this.replica.get(group.documentId)
      if (!doc) return
      socket.hubState(
        doc.encodeState(),
        this.replayController.currentEpoch(group.documentId),
        false,
      )
    })
  }

  private handleMessage(event: MessageEvent): void {
    if (!(event.data instanceof ArrayBuffer)) {
      this.forEachSocket((socket) =>
        socket.hubError('Unexpected WebSocket frame type'),
      )
      return
    }
    let messages: ServerMessage[]
    try {
      messages = decodeServerFrame(new Uint8Array(event.data))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.forEachSocket((socket) => socket.hubError(message))
      return
    }
    for (const message of messages) {
      try {
        if (message.type === 'update') {
          this.handleUpdate(message.document_id, message.payload)
        } else {
          this.handleServerMessage(message)
        }
      } catch (error) {
        console.error(`Could not handle a ${message.type} message`, error)
      }
    }
  }

  private handleUpdate(documentId: string, payload: Uint8Array): void {
    let assembler = this.assemblers.get(documentId)
    if (!assembler) {
      assembler = new ChunkAssembler()
      this.assemblers.set(documentId, assembler)
    }
    let update: Uint8Array | null
    try {
      update = assembler.push(payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.forEachSocket((socket) => socket.hubError(message))
      this.assemblers.delete(documentId)
      this.pendingResets.delete(documentId)
      for (const group of this.groups.ofDocument(documentId)) {
        if (group.documentId === documentId) group.stateDue = false
      }
      return
    }
    if (!update) return
    const resetQueue = this.pendingResets.get(documentId)
    const resetMessage = resetQueue?.shift()
    if (resetMessage !== undefined) {
      if (resetQueue && resetQueue.length === 0) {
        this.pendingResets.delete(documentId)
      }
      for (const group of this.groups.ofDocument(documentId)) {
        if (group.documentId === documentId) group.stateDue = false
      }
      this.replayController.handleDocumentReset(
        documentId,
        update,
        resetMessage,
      )
      return
    }
    let inConfirmed = false
    const partial = [...this.groups.ofDocument(documentId)].filter(
      (group) =>
        group.documentId === documentId &&
        group.mode.kind !== 'sections' &&
        group.stateDue &&
        group.stateSince,
    )
    if (partial.length > 0) {
      const whole = this.replayController.completeState(documentId, update)
      if (!whole) {
        const due = [...this.groups.ofDocument(documentId)].filter(
          (group) =>
            group.documentId === documentId &&
            group.mode.kind !== 'sections' &&
            group.stateDue,
        )
        for (const group of due) group.stateDue = false
        if (this.ws?.readyState === WebSocket.OPEN) {
          for (const group of due) this.sendSubscribe(group)
        }
        return
      }
      update = whole
      inConfirmed = true
    }
    if (this.replayController.interceptRollbackFrame(documentId, update)) return
    this.deliverFrame(documentId, update, inConfirmed)
  }

  private deliverFrame(
    documentId: string,
    update: Uint8Array,
    inConfirmed = false,
  ): void {
    const existingReplica = this.replica.get(documentId)
    if (
      !existingReplica &&
      ![...this.groups.ofDocument(documentId)].some(
        (group) => group.documentId === documentId && group.stateDue,
      )
    ) {
      return
    }
    const stateGroup = [...this.groups.ofDocument(documentId)].find(
      (group) =>
        group.documentId === documentId &&
        group.mode.kind !== 'sections' &&
        group.stateDue,
    )
    const isState = stateGroup !== undefined
    const stateEpoch = stateGroup?.stateEpoch
    const previousEpoch = this.replayController.confirmedEpochFor(documentId)
    const epochMismatch =
      isState &&
      stateEpoch !== undefined &&
      previousEpoch !== undefined &&
      previousEpoch !== stateEpoch
    this.replayController.recordServerFrame(
      documentId,
      update,
      isState,
      inConfirmed,
      stateEpoch,
    )
    if (epochMismatch) {
      this.replica.get(documentId)?.free()
      this.replica.set(documentId, new YrsReplicaDoc(update))
      this.sectionValues.delete(documentId)
      for (const group of this.groups.ofDocument(documentId)) {
        if (group.documentId === documentId) group.emitted.clear()
      }
      this.scheduleCoreIndex(documentId, update, true, true)
    } else {
      this.applyReplica(documentId, update)
    }
    if (!isState) {
      const replica = this.replica.get(documentId)
      if (replica) {
        this.scheduleCoreIndex(documentId, null, true)
      } else {
        this.scheduleCoreIndex(documentId, update, false)
      }
    }
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId) continue
      if (group.mode.kind === 'sections') continue
      const state = group.stateDue
      group.stateDue = false
      for (const socket of group.sockets) {
        if (state) socket.hubState(update, group.stateEpoch, epochMismatch)
        else socket.hubBinary(documentId, update)
      }
    }
    if (this.hasLiveReplica(documentId)) this.projectSections(documentId)
  }

  private handleServerMessage(
    message: Exclude<ServerMessage, { type: 'update' }>,
  ): void {
    switch (message.type) {
      case 'subscribed': {
        const answered = [...this.groups.ofDocument(message.document_id)].find(
          (group) =>
            group.documentId === message.document_id &&
            group.mode.kind === message.scope &&
            group.unanswered > 0,
        )
        if (answered) answered.unanswered -= 1
        for (const group of this.groups.ofDocument(message.document_id)) {
          if (
            group.documentId === message.document_id &&
            group.mode.kind === message.scope &&
            group.mode.kind !== 'sections'
          ) {
            group.stateDue = true
            group.stateSince = message.since
            group.stateEpoch = message.epoch
          }
        }
        for (const socket of this.socketsForDocument(message.document_id)) {
          socket.hubSubscribed(message)
        }
        break
      }
      case 'section_event': {
        if (this.hasLiveReplica(message.document_id)) break
        const values =
          this.sectionValues.get(message.document_id) ??
          new Map<string, { present: boolean; value: unknown }>()
        const entry = { present: message.present, value: message.value }
        values.set(message.section, entry)
        this.sectionValues.set(message.document_id, values)
        for (const group of this.groups.ofDocument(message.document_id)) {
          if (group.documentId !== message.document_id) continue
          if (group.mode.kind !== 'sections') continue
          if (!group.mode.sections.includes(message.section)) continue
          group.emitted.set(message.section, JSON.stringify(entry) ?? '')
          for (const socket of group.sockets) socket.hubSectionEvent(message)
        }
        break
      }
      case 'section': {
        for (const socket of this.socketsForDocument(message.document_id)) {
          socket.hubSection(message)
        }
        break
      }
      case 'document_event': {
        for (const group of this.groups.ofDocument(message.document_id)) {
          if (group.documentId !== message.document_id) continue
          if (group.mode.kind !== 'document') continue
          for (const socket of group.sockets) socket.hubDocumentEvent(message)
        }
        break
      }
      case 'document_reset': {
        const queue = this.pendingResets.get(message.document_id) ?? []
        queue.push(message)
        this.pendingResets.set(message.document_id, queue)
        break
      }
      case 'update_ack':
      case 'update_rejected':
        this.replayController.receiveAnswer(message)
        break
      case 'awareness':
        for (const socket of this.socketsForDocument(message.document_id)) {
          socket.hubAwareness(message.update)
        }
        break
      case 'awareness_request':
        for (const socket of this.socketsForDocument(message.document_id)) {
          socket.hubAwarenessRequest()
        }
        break
      case 'access_changed': {
        const livePush =
          this.receivedAccessSnapshotOnSocket || this.reconnectedAccess
        this.receivedAccessSnapshotOnSocket = true
        this.reconnectedAccess = false
        for (const handler of this.accessHandlers) {
          handler(message.relations, { livePush })
        }
        break
      }
      case 'notifications_changed': {
        for (const handler of this.notificationHandlers) {
          handler({
            notification: message.notification,
            read_cursor: message.read_cursor,
          })
        }
        break
      }
      case 'notifications_snapshot': {
        for (const handler of this.notificationHandlers) {
          handler({
            snapshot: {
              items: message.items,
              next_cursor: message.next_cursor,
              read_cursor: message.read_cursor,
            },
          })
        }
        break
      }
      case 'recurring_tasks_changed': {
        for (const handler of this.recurringTasksHandlers) {
          handler({
            checked_at_ms: message.checked_at_ms,
            tasks: message.tasks,
          })
        }
        break
      }
      case 'error': {
        const sockets = message.document_id
          ? this.socketsForDocument(message.document_id)
          : [...this.sockets()]
        const fatal = isDocumentRefused(message.message)
        const subscription = message.document_id
          ? [...this.groups.ofDocument(message.document_id)].find(
              (group) =>
                group.documentId === message.document_id &&
                group.unanswered > 0,
            )
          : undefined
        if (subscription) subscription.unanswered -= 1
        for (const socket of sockets) socket.hubError(message.message)
        if (fatal && message.document_id) {
          this.dropDocument(message.document_id)
          if (subscription) {
            void this.replayController.refuseDocument(
              message.document_id,
              message.message,
            )
          }
        }
        break
      }
    }
  }

  private resetViews(
    documentId: string,
    document: YrsReplicaDoc,
    event: DocumentResetMessage | null = null,
  ): void {
    const state = document.encodeState()
    const previous = this.replica.get(documentId)
    if (this.hasBinaryGroup(documentId)) {
      if (previous && previous !== document) previous.free()
      this.replica.set(documentId, document)
    } else {
      if (previous && previous !== document) previous.free()
      this.replica.delete(documentId)
      document.free()
    }
    this.scheduleCoreIndex(documentId, state, true, true)
    this.sectionValues.delete(documentId)
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId === documentId) group.emitted.clear()
    }
    const epoch = (this.localSectionEpoch.get(documentId) ?? 0) + 1
    this.localSectionEpoch.set(documentId, epoch)
    const binarySockets = new Set<HubSocket>()
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId || group.mode.kind === 'sections') {
        continue
      }
      for (const socket of group.sockets) binarySockets.add(socket)
    }
    for (const socket of binarySockets) {
      socket.hubReset(state, event)
    }
    if (this.hasSectionsGroup(documentId)) {
      if (this.hasLiveReplica(documentId)) this.projectSections(documentId)
      else void this.emitLocalSections(documentId, state, null, epoch)
    }
  }

  private dropDocument(documentId: string): void {
    this.cancelCoreIndex(documentId, false)
    for (const group of [...this.groups.ofDocument(documentId)]) {
      this.groups.delete(group.key)
      for (const socket of group.sockets) socket.hubFatal()
    }
    this.assemblers.delete(documentId)
    this.pendingResets.delete(documentId)
    this.dropReplica(documentId)
    this.sectionValues.delete(documentId)
    this.replayController.dropDocumentFatal(documentId)
    if (this.groups.size === 0) this.closeSocket()
  }

  private socketsForDocument(documentId: string): HubSocket[] {
    const sockets = new Set<HubSocket>()
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId) continue
      for (const socket of group.sockets) sockets.add(socket)
    }
    return [...sockets]
  }

  private sockets(): Iterable<HubSocket> {
    const sockets = new Set<HubSocket>()
    for (const group of this.groups.values()) {
      for (const socket of group.sockets) sockets.add(socket)
    }
    return sockets
  }

  private forEachSocket(action: (socket: HubSocket) => void): void {
    for (const socket of this.sockets()) action(socket)
  }
}

export const hub = new DocumentHub()

export function subscribeAccess(
  handler: (relations: AccessRelation[], meta?: { livePush: boolean }) => void,
): () => void {
  return hub.registerAccessHandler(handler)
}

export function subscribeNotifications(
  handler: (payload: NotificationLivePayload) => void,
): () => void {
  return hub.registerNotificationHandler(handler)
}

export function subscribeRecurringTasks(
  handler: (payload: RecurringTasksLivePayload) => void,
): () => void {
  return hub.registerRecurringTasksHandler(handler)
}

export function requestNotificationsRefresh(): boolean {
  return hub.requestNotificationsRefresh()
}

export function subscribeConnectionStatus(
  handler: (status: SocketStatus, detail: string) => void,
): () => void {
  return hub.subscribeConnection(handler)
}

export function reconnectAccess(): void {
  hub.reconnect()
}

export function documentSynced(documentId: string): void {
  hub.documentSynced(documentId)
}

export function replayPendingContent(): Promise<void> {
  return hub.replayPendingContent()
}

export function replayDevicePendingUpdates(): Promise<void> {
  return hub.replayDeviceUpdates()
}

export function syncPendingUpdates(id: DocumentId): Promise<void> {
  return hub.syncDocument(id)
}

export function discardUpdatesRequiring(
  id: DocumentId,
  message: string,
): Promise<string[]> {
  return hub.discardUpdatesRequiring(id, message)
}

export function markTransportOffline(): void {
  hub.markTransportOffline()
}

export function markTransportOnline(): void {
  hub.markTransportOnline()
}
