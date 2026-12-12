import * as Y from 'yjs'
import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import type { AccessRelation, Snapshot } from '@/lib/models/types'
import { releaseUnloadGuard } from '@/lib/utils/unloadGuard'
import { CHUNK_SIZE, ChunkAssembler, chunkFrames } from './chunks'
import { isUnsyncedDocument, snapshotFromState } from './offline'
import { reportSessionEnded } from './sessionEnd'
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
  type SectionEventMessage,
  type ServerMessage,
  type SubscriptionMode,
} from './wire'
import { applyWorkspaceCoreUpdate } from './workspaceCore'

const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000
/** The server closes the transport with this code when the session ended. */
const SESSION_ENDED_CLOSE_CODE = 4401
const SESSION_ENDED_DETAIL = 'session ended'

const WIRE_MISMATCH_DETAIL = 'app update required'
/** FR-WS-003: when this tab last reloaded for a wire version mismatch. */
const WIRE_RELOAD_KEY = 'planrs.wireReloadAt'
const WIRE_RELOAD_WINDOW_MS = 60_000

let reloadApp: () => void = () => location.reload()

/** Tests replace the reload a wire version mismatch makes. */
export function setAppReload(reload: () => void): void {
  reloadApp = reload
}

/**
 * FR-WS-003: reload to load the version the server speaks, unless this tab
 * already did in the last minute; then it stays offline instead of
 * reloading in a loop.
 */
function reloadForWireMismatch(): void {
  try {
    const last = Number(sessionStorage.getItem(WIRE_RELOAD_KEY))
    if (Date.now() - last < WIRE_RELOAD_WINDOW_MS) return
    sessionStorage.setItem(WIRE_RELOAD_KEY, String(Date.now()))
  } catch {
    // Without session storage the next page could not tell it reloaded
    // already, and could reload in a loop: stay offline instead.
    return
  }
  releaseUnloadGuard()
  reloadApp()
}

let internalSocketFactory: ((id: DocumentId) => HubSocket) | null = null

/** Registered once by `documentSocket.ts` to keep transport acyclic. */
export function setInternalSocketFactory(
  factory: (id: DocumentId) => HubSocket,
): void {
  internalSocketFactory = factory
}

const NO_GROUPS: ReadonlySet<HubGroup> = new Set()

/**
 * The hub's groups by key, and by document. A page with thousands of
 * entries and rows has as many groups; finding one document's groups must
 * not scan all of them for every message (NFR-WS-004).
 */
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

  /** The groups of one document, live: copy it before deleting from it. */
  ofDocument(documentId: string): ReadonlySet<HubGroup> {
    return this.byDocument.get(documentId) ?? NO_GROUPS
  }
}

/**
 * One physical WebSocket per tab. Logical `DocumentSocket`s subscribe to a
 * document with a mode; the hub refcounts identical subscriptions, routes
 * server frames by document, and keeps a small Yjs replica so late joiners get
 * the current state without a resubscribe.
 */
class DocumentHub {
  private ws: WebSocket | null = null
  /**
   * FR-WS-013: messages held to go out together, the connection they were
   * made for, and whether their send is queued.
   */
  private outbox: ClientMessage[] = []
  private outboxSocket: WebSocket | null = null
  private outboxQueued = false
  private readonly groups = new GroupIndex()
  private readonly assemblers = new Map<string, ChunkAssembler>()
  private readonly replica = new Map<string, Y.Doc>()
  private readonly sectionValues = new Map<
    string,
    Map<string, { present: boolean; value: unknown }>
  >()
  private readonly localSectionEpoch = new Map<string, number>()
  /** FR-SYNC-039: a section projection from the replica is under way. */
  private readonly projecting = new Map<string, { again: boolean }>()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectDelay = RECONNECT_BASE_MS
  private connecting = false
  private connectionStatus: SocketStatus = 'offline'
  private connectionDetail = ''
  private offlineKnown = false
  /**
   * The server closed the transport because the session ended
   * (FR-AUTH-017). No reconnect is attempted until the next sign-in calls
   * `reconnect` (FR-SESSION-011).
   */
  private sessionEnded = false
  /**
   * FR-WS-003: the server speaks another wire version. Nothing reconnects
   * until the app is reloaded.
   */
  private wireMismatch = false
  private readonly onlineHandler = () => this.reconnectNow()
  private readonly connectionHandlers = new Set<
    (status: SocketStatus, detail: string) => void
  >()
  private readonly accessHandlers = new Set<
    (relations: AccessRelation[], meta?: { livePush: boolean }) => void
  >()
  /** Distinguishes the initial connection access snapshot from live pushes (DR-0103). */
  private receivedAccessSnapshotOnSocket = false
  /** Tracks unexpected socket drops so the first snapshot after reconnect refreshes private-doc visibility. */
  private reconnectedAccess = false
  private readonly replayController: SocketReplayController

  constructor() {
    this.replayController = new SocketReplayController({
      isOpen: () => this.ws?.readyState === WebSocket.OPEN,
      isOffline: () => this.offlineKnown,
      isSessionEnded: () => this.sessionEnded,
      markOffline: (detail) => this.markOffline(detail),
      sendBinary: (documentId, update) => this.sendBinary(documentId, update),
      sendSubscribe: (group) => this.sendSubscribe(group),
      applyReplicaIfPresent: (documentId, update) => {
        const replica = this.replica.get(documentId)
        if (replica) Y.applyUpdate(replica, update, 'hub')
      },
      hasLiveReplica: (documentId) => this.hasLiveReplica(documentId),
      hasBinaryGroup: (documentId) => this.hasBinaryGroup(documentId),
      groupsOfDocument: (documentId) => this.groups.ofDocument(documentId),
      allGroups: () => this.groups.values(),
      resetViews: (documentId, document) =>
        this.resetViews(documentId, document),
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

  /**
   * Register a connection-level access subscription. The server pushes a full
   * relation snapshot on connect and after each grant change, even when no
   * document is open.
   */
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

  /**
   * Observe the physical socket instead of a single document subscription.
   * The sidebar connection indicator uses this so it stays accurate when no
   * page is open or when a page subscription is replaced.
   */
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

  /**
   * Whether anything outside the hub needs the transport. Subscriptions the
   * hub opened itself (to rebuild or to replay a document) do not keep it
   * open; they end with it.
   */
  private hasSubscribers(): boolean {
    for (const group of this.groups.values()) {
      for (const socket of group.sockets) {
        if (!this.replayController.isOwned(socket)) return true
      }
    }
    return this.accessHandlers.size > 0 || this.connectionHandlers.size > 0
  }

  /** Whether the shared transport is known to be unusable right now. */
  isOffline(): boolean {
    return this.offlineKnown
  }

  /**
   * Reconnect after login/logout so the socket uses the new identity. This is
   * also the only way out of an ended session.
   */
  reconnect(): void {
    // A deliberate reconnect must wait for the server again; do not carry the
    // previous offline decision into the sockets created afterwards.
    this.offlineKnown = false
    this.sessionEnded = false
    this.reconnectedAccess = false
    this.closeSocket()
    if (this.hasSubscribers()) {
      this.ensureSocket()
    }
  }

  /**
   * Mark the transport unusable when the app layer has already established
   * that the network is down. Existing and future sockets fall back to the
   * local cache, and a later server frame still supersedes it.
   */
  markTransportOffline(detail = 'network unavailable'): void {
    this.markOffline(detail)
  }

  /**
   * Clear a previous offline decision once the app layer is online again. An
   * already-open transport should stop reporting itself as offline.
   */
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
        emitted: new Map(),
        unanswered: 0,
      }
      this.groups.set(key, group)
    }
    const isNew = group.sockets.size === 0
    group.sockets.add(socket)
    // FR-SYNC-039: a new sections group of a document the hub holds a live
    // replica of is served from that replica.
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
        // A stream subscriber can reuse an existing stream/document
        // subscription for the same document; replay the replica instead of
        // paying for another full state transfer.
        // While rolling back, the replica holds what is being discarded:
        // the rebuilt state reaches the new subscriber instead.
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
    // Serve late joiners from the in-memory replica/cache instead of forcing
    // another round trip.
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
    // The answers to updates already sent still arrive, naming them: their
    // entries stay until then (FR-COLLAB-018).
    if (!stillUsed) {
      this.assemblers.delete(documentId)
      this.dropReplica(documentId)
      this.sectionValues.delete(documentId)
      // FR-SYNC-037: the durable marker carries an unfinished rollback to
      // the next subscription of the document.
      this.replayController.clearRollback(documentId)
    } else if (!this.hasBinaryGroup(documentId)) {
      // No stream or document subscription keeps the replica in step any
      // more: the remaining sections groups take the server's values again.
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
    // FR-WS-013: a read goes with the step's other messages. A write carries
    // JSON, which may fail to encode: it is encoded now, so its caller hears
    // of that, after what is held (FR-WS-014).
    if (message.type === 'get_section') this.queueMessage(message)
    else this.sendMessage(message)
  }

  sendUpdate(
    socket: HubSocket,
    documentId: string,
    update: Uint8Array,
    key: string,
  ): UpdateSend {
    return this.replayController.sendUpdate(socket, documentId, update, key)
  }

  sendUnanswered(socket: HubSocket, documentId: string): void {
    this.replayController.sendUnanswered(socket, documentId)
  }

  hasUnsent(documentId: string): boolean {
    return this.replayController.hasUnsent(documentId)
  }

  /**
   * A subscriber installed the server's state merged with the device's
   * pending updates: the live replica takes them too, so the sections it
   * projects show them (FR-SYNC-039).
   */
  mergeLocalState(documentId: string, state: Uint8Array): void {
    const replica = this.replica.get(documentId)
    if (!replica) return
    Y.applyUpdate(replica, state, 'hub')
    if (this.hasLiveReplica(documentId)) this.projectSections(documentId)
  }

  /**
   * FR-SYNC-037: a subscriber installed the state of a document a rollback
   * had left without a copy. The replica is replaced with it, not merged.
   * Nothing more is refused: the refusal discarded what it had to, and the
   * member was told then.
   */
  rebuiltFromMarker(documentId: string, state: Uint8Array): void {
    if (!this.replica.has(documentId)) return
    const document = new Y.Doc()
    Y.applyUpdate(document, state, 'hub')
    this.replica.set(documentId, document)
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
    updates: ReadonlyArray<{ key: string; update: Uint8Array }>,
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

  /** The replica of a document goes, and the copies kept next to it. */
  private dropReplica(documentId: string): void {
    this.replica.delete(documentId)
    this.replayController.dropDocumentState(documentId)
  }

  /**
   * FR-SYNC-039: show a local update at once in every other view of the
   * document in this tab, whether or not it is sent, without waiting for
   * the server's echo (applying that echo again changes nothing). Stream
   * and document subscribers receive the update itself; sections
   * subscribers receive values projected from the live replica, or from the
   * device's merged copy once `cached` resolves when there is none.
   */
  localUpdate(
    source: HubSocket,
    documentId: string,
    update: Uint8Array,
    cached: Promise<Uint8Array | null>,
  ): void {
    this.fanOutUpdate(documentId, update, cached, source)
  }

  broadcastToPeers(documentId: string, update: Uint8Array, key: string): void {
    this.replayController.broadcastToPeers(documentId, update, key)
  }

  private fanOutUpdate(
    documentId: string,
    update: Uint8Array,
    cached: Promise<Uint8Array | null>,
    source: HubSocket | null,
  ): void {
    const replica = this.replica.get(documentId)
    if (replica) Y.applyUpdate(replica, update, 'hub')
    const id = tryDocumentId(documentId)
    if (id) void applyWorkspaceCoreUpdate(id, update)

    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId) continue
      if (group.mode.kind === 'sections') continue
      for (const socket of group.sockets) {
        if (socket !== source) socket.hubLocalUpdate(update)
      }
    }

    if (replica && this.hasLiveReplica(documentId)) {
      this.projectSections(documentId)
      return
    }
    const epoch = (this.localSectionEpoch.get(documentId) ?? 0) + 1
    this.localSectionEpoch.set(documentId, epoch)
    void cached.then((state) => {
      if (!state) return
      // A late joiner in this tab starts from the device's copy, which holds
      // the update, rather than waiting for the server.
      if (
        !this.replica.has(documentId) &&
        this.groups.ofDocument(documentId).size > 0
      ) {
        const document = new Y.Doc()
        Y.applyUpdate(document, state, 'hub')
        this.replica.set(documentId, document)
      }
      if (this.hasLiveReplica(documentId)) this.projectSections(documentId)
      else void this.emitLocalSections(documentId, state, source, epoch)
    })
  }

  /**
   * FR-SYNC-039: while a stream or document subscription keeps the hub's
   * replica of a document in step, the replica (the server's state plus
   * this device's unanswered edits) is what the document's sections
   * subscribers are shown.
   */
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

  /**
   * Project the live replica's sections to the document's sections groups,
   * sending each group only the values that changed. One projection runs at
   * a time per document; a request meanwhile runs it once more after.
   */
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
              Y.encodeStateAsUpdate(replica),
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

  /**
   * Give the document's sections groups their values from `snapshot`. With
   * `changedOnly`, a group is sent only the sections whose value differs
   * from the last one it was given.
   */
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

  /** FR-WS-006: the awareness bytes as they are, in a frame of their own. */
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
      // Subscribers read the local cache until the member signs in again.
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
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.markOffline()
      return
    }
    this.connecting = true
    this.setConnectionStatus('connecting')
    // FR-WS-001: the wire version this build speaks.
    const url = new URL('/api/ws', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('wire', String(WIRE_VERSION))
    let ws: WebSocket
    try {
      ws = new WebSocket(url.href)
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
      // FR-SYNC-035: nothing was sent on this connection yet, so every record
      // goes again when its document's state arrives, whatever an earlier
      // connection replayed.
      this.forgetInFlight()
      clearAllPendingFlushes()
      this.setConnectionStatus('open')
      this.forEachSocket((socket) => {
        socket.hubPreparingResync()
        socket.hubStatus('open')
        socket.hubStartGraceTimer()
      })
      for (const group of this.groups.values()) {
        // Nothing is due on a new transport until it acknowledges.
        group.stateDue = false
        this.sendSubscribe(group)
      }
    }
    ws.onmessage = (event) => this.handleMessage(event)
    ws.onerror = () => {
      if (this.ws !== ws) return
      this.setConnectionStatus('error')
      this.forEachSocket((socket) => socket.hubStatus('error'))
      // `onclose` can arrive much later on a flaky mobile connection. Let
      // subscribers read their local cache as soon as the transport errors.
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
        // FR-AUTH-017: reconnecting with the same cookie is refused again.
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
        // FR-WS-003: this build cannot talk to the server; reconnecting
        // would be refused again.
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
    this.replayController.forgetInFlight()
  }

  private closeSocket(): void {
    this.clearReconnect()
    const ws = this.ws
    this.ws = null
    this.connecting = false
    this.receivedAccessSnapshotOnSocket = false
    if (!this.hasSubscribers()) this.reconnectedAccess = false
    this.forgetInFlight()
    // What the hub opened itself ends with the transport.
    this.replayController.closeAllOwned()
    if (ws && ws.readyState === WebSocket.OPEN) ws.close()
    // Closing because nobody subscribes is not proof that the network is
    // down. Preserve the current offline decision for future sockets.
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

  /**
   * The server now knows a document that was created on this device: subscribe
   * its sockets for real, which also replays what was written to it meanwhile.
   */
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
    // DR-0022: the server answers "not found" for a document it has not been
    // told about yet, and that would close its sockets for good. They run on
    // the local copy until the creation is replayed.
    if (isUnsyncedDocument(group.documentId)) return
    this.queueMessage({
      type: 'subscribe',
      document_id: group.documentId,
      mode: group.mode,
      state_vector: this.replayController.heldStateVector(group),
    })
    group.serverSubscribed = true
    group.unanswered += 1
  }

  /**
   * FR-WS-013: held, and sent with every other message this synchronous step
   * makes, in one frame as far as the server's frame limit allows. Opening a
   * page subscribes to each of its entries and rows in one step, so they
   * travel together instead of one frame each (NFR-WS-004).
   */
  private queueMessage(message: ClientMessage): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    if (this.outboxSocket !== ws) {
      // Held for a connection that ended: the next one subscribes afresh.
      this.outbox = []
      this.outboxSocket = ws
    }
    // Encoded now as well (about 0.1 µs), so a message that cannot be
    // encoded fails its caller here instead of the step's other messages
    // when they are sent.
    encodeClientMessage(message)
    this.outbox.push(message)
    if (this.outboxQueued) return
    this.outboxQueued = true
    queueMicrotask(() => {
      this.outboxQueued = false
      this.flushOutbox()
    })
  }

  /** FR-WS-013, FR-WS-014: send what is held, in the order it was made. */
  private flushOutbox(): void {
    if (this.outbox.length === 0) return
    const messages = this.outbox
    this.outbox = []
    const ws = this.ws
    if (!ws || ws !== this.outboxSocket || ws.readyState !== WebSocket.OPEN) {
      return
    }
    // CHUNK_SIZE stays under the server's frame limit, one chunk and its head.
    sendClientMessages(ws, messages, CHUNK_SIZE)
  }

  /**
   * One message in a frame of its own (FR-WS-004), after what is held
   * (FR-WS-014).
   */
  private sendMessage(message: ClientMessage): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    this.flushOutbox()
    sendClientMessage(ws, message)
  }

  /**
   * FR-WS-007: in `YRSCHNK1` chunks when it is over one chunk, after what
   * is held (FR-WS-014).
   */
  private sendBinary(documentId: string, update: Uint8Array): void {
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
      })
    }
  }

  private applyReplica(documentId: string, update: Uint8Array): void {
    let doc = this.replica.get(documentId)
    if (!doc) {
      doc = new Y.Doc()
      this.replica.set(documentId, doc)
    }
    Y.applyUpdate(doc, update, 'hub')
  }

  private replayToLateJoiner(group: HubGroup, socket: HubSocket): void {
    // Deliver on a microtask: callers may be Svelte effects, and replaying
    // synchronously would let the subscriber's callbacks write state while the
    // effect is still tracking reads.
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
      socket.hubState(Y.encodeStateAsUpdate(doc))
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
    // FR-WS-004: in the order the frame holds them. A subscriber that fails
    // on one message must not cost the others, which share its frame (an
    // acknowledgement and the state it announces, FR-WS-008).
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

  /** An `update` message: a whole update, or one chunk of one. */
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
      // If that was the state, it is lost: the frame after it is not one.
      for (const group of this.groups.ofDocument(documentId)) {
        if (group.documentId === documentId) group.stateDue = false
      }
      return
    }
    if (!update) return
    // FR-COLLAB-023: a state that holds only what the subscription's state
    // vector lacked becomes the whole state before anything uses it.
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
        // Nothing of it is used: the server is asked for the whole state,
        // for every subscription of the document still waiting for one. One
        // that named no vector would otherwise take the next state for its
        // own, whichever subscription that state answers.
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

  /**
   * A complete document frame from the server, to the hub and subscribers.
   * `inConfirmed`: the confirmed copy holds it already.
   */
  private deliverFrame(
    documentId: string,
    update: Uint8Array,
    inConfirmed = false,
  ): void {
    const existingReplica = this.replica.get(documentId)
    // FR-COLLAB-016: with no state of this document here and none due, this
    // is an update relayed to a subscription that has ended. Nothing can
    // apply it, and it must not become what the next subscriber starts from.
    if (
      !existingReplica &&
      ![...this.groups.ofDocument(documentId)].some(
        (group) => group.documentId === documentId && group.stateDue,
      )
    ) {
      return
    }
    const isState = [...this.groups.ofDocument(documentId)].some(
      (group) =>
        group.documentId === documentId &&
        group.mode.kind !== 'sections' &&
        group.stateDue,
    )
    this.replayController.recordServerFrame(
      documentId,
      update,
      isState,
      inConfirmed,
    )
    this.applyReplica(documentId, update)
    const replica = this.replica.get(documentId)
    const coreUpdate =
      existingReplica || !replica ? update : Y.encodeStateAsUpdate(replica)
    const id = tryDocumentId(documentId)
    if (id) void applyWorkspaceCoreUpdate(id, coreUpdate)
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId) continue
      if (group.mode.kind === 'sections') continue
      // FR-COLLAB-016: only the frame that follows the acknowledgement is
      // the document's state. A frame before it is the tail of an earlier
      // subscription to the same document: an update, which that state
      // already holds.
      const state = group.stateDue
      group.stateDue = false
      for (const socket of group.sockets) {
        if (state) socket.hubState(update)
        else socket.hubBinary(documentId, update)
      }
    }
    // FR-SYNC-039: the sections of the document follow its replica.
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
          }
        }
        for (const socket of this.socketsForDocument(message.document_id)) {
          socket.hubSubscribed(message)
        }
        break
      }
      case 'section_event': {
        // FR-SYNC-039: the live replica holds this value and every edit of
        // this device the server has not answered yet; the server's value
        // may be from before one of them.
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
      case 'error': {
        const sockets = message.document_id
          ? this.socketsForDocument(message.document_id)
          : [...this.sockets()]
        const fatal = isDocumentRefused(message.message)
        // FR-SYNC-040: the answer to a subscribe still waiting for one; any
        // other error with a document answers a command.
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
          // FR-SYNC-040: the server will store none of what this device
          // still holds for a document it refuses to subscribe.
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

  /**
   * Every view of the document takes `document` as the replica's state,
   * replacing what it holds (FR-SYNC-037).
   */
  private resetViews(documentId: string, document: Y.Doc): void {
    const state = Y.encodeStateAsUpdate(document)
    this.replica.set(documentId, document)
    // The workspace core can only merge: it keeps what was discarded until
    // the next full load.
    const id = tryDocumentId(documentId)
    if (id) void applyWorkspaceCoreUpdate(id, state)
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId === documentId) group.emitted.clear()
    }
    // A projection still on its way holds the discarded edits.
    this.localSectionEpoch.set(
      documentId,
      (this.localSectionEpoch.get(documentId) ?? 0) + 1,
    )
    // Sections subscribers are sent their values from the state.
    for (const socket of this.socketsForDocument(documentId)) {
      socket.hubReset(state)
    }
  }

  private dropDocument(documentId: string): void {
    for (const group of [...this.groups.ofDocument(documentId)]) {
      this.groups.delete(group.key)
      for (const socket of group.sockets) socket.hubFatal()
    }
    this.assemblers.delete(documentId)
    this.dropReplica(documentId)
    this.sectionValues.delete(documentId)
    this.replayController.dropDocumentFatal(documentId)
    // The answers to the updates already sent still arrive, naming them.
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

/**
 * Subscribe to authoritative access relation snapshots. The connection is kept
 * open even when no document socket is active, so grants and revocations reach
 * the WASM authorization model immediately.
 */
export function subscribeAccess(
  handler: (relations: AccessRelation[], meta?: { livePush: boolean }) => void,
): () => void {
  return hub.registerAccessHandler(handler)
}

/** Observe the physical socket state, independent of any document subscription. */
export function subscribeConnectionStatus(
  handler: (status: SocketStatus, detail: string) => void,
): () => void {
  return hub.subscribeConnection(handler)
}

/**
 * Force a fresh authenticated connection (login, logout, public mode). This
 * also resumes a transport stopped because the session ended
 * (FR-SESSION-013).
 */
export function reconnectAccess(): void {
  hub.reconnect()
}

/** See `DocumentHub.documentSynced`. */
export function documentSynced(documentId: string): void {
  hub.documentSynced(documentId)
}

/** See `DocumentHub.replayPendingContent`. */
export function replayPendingContent(): Promise<void> {
  return hub.replayPendingContent()
}

/** See `DocumentHub.replayDeviceUpdates` (FR-SYNC-035). */
export function replayDevicePendingUpdates(): Promise<void> {
  return hub.replayDeviceUpdates()
}

/**
 * Send what was written to a document while no subscription held it, for
 * example while the server did not know it yet (DR-0022, FR-SYNC-035).
 */
export function syncPendingUpdates(id: DocumentId): Promise<void> {
  return hub.syncDocument(id)
}

/**
 * See `DocumentHub.discardUpdatesRequiring` (FR-SYNC-038). Resolves with
 * the keys of this tab's updates that were refused with the document, so
 * the one notice of the refusal can tell whether a writer claimed them.
 */
export function discardUpdatesRequiring(
  id: DocumentId,
  message: string,
): Promise<string[]> {
  return hub.discardUpdatesRequiring(id, message)
}

/**
 * Tell the transport that the app already knows the network is unavailable.
 * Sockets immediately serve their cached state while a reconnect stays
 * possible in the background.
 */
export function markTransportOffline(): void {
  hub.markTransportOffline()
}

/** Tell the transport that app-level connectivity has returned. */
export function markTransportOnline(): void {
  hub.markTransportOnline()
}
