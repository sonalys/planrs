import * as Y from 'yjs'
import { tryDocumentId } from '@/lib/models/ids'
import type { DocumentId } from '@/lib/models/ids'
import type { AccessRelation, Snapshot } from '@/lib/models/types'
import { ChunkAssembler, chunkFrames } from './chunks'
import { applyWorkspaceCoreUpdate } from './workspaceCore'
import {
  cacheDocumentInitial,
  cacheDocumentUpdate,
  cacheLocalUpdate,
  DOCUMENT_MUTATIONS_STORAGE_KEY,
  hasQueuedCreations,
  isUnsyncedDocument,
  newUpdateKey,
  readCachedState,
  readPendingUpdates,
  removePendingUpdates,
  snapshotFromState,
  type PendingUpdate,
} from './offline'
import { reportSessionEnded } from './sessionEnd'

export type SocketStatus =
  | 'connecting'
  | 'open'
  | 'closed'
  | 'error'
  | 'offline'

export type SubscriptionMode =
  | { kind: 'stream' }
  | { kind: 'document' }
  | { kind: 'sections'; sections: string[] }

export interface LogEntry {
  at: number
  direction: 'in' | 'out' | 'info' | 'error'
  text: string
}

export interface DocumentEventMessage {
  type: 'document_event'
  document_id: string
  id: number
  actor_id?: string
  /** Server timestamp of the persisted update; absent on a resync event. */
  created_at?: string
  resync: boolean
}

export interface SectionEventMessage {
  type: 'section_event'
  document_id: string
  id: number
  section: string
  present: boolean
  value?: unknown
}

export interface SectionMessage {
  type: 'section'
  document_id: string
  section: string
  present: boolean
  value?: unknown
}

export interface SubscribedMessage {
  type: 'subscribed'
  document_id: string
  scope: string
  last_event_id: number
  sections?: string[]
}

interface UpdateAckMessage {
  type: 'update_ack'
  document_id: string
  id: number
}

interface AwarenessMessage {
  type: 'awareness'
  document_id: string
  update: string
}

interface AwarenessRequestMessage {
  type: 'awareness_request'
  document_id: string
}

/**
 * Authoritative relation snapshot for this connection. Sent on connect and
 * whenever an admin changes a grant; it keeps the local WASM auth model in
 * sync without polling.
 */
interface AccessChangedMessage {
  type: 'access_changed'
  relations: AccessRelation[]
}

interface ErrorMessage {
  type: 'error'
  document_id?: string
  message: string
}

type ServerMessage =
  | DocumentEventMessage
  | SectionEventMessage
  | SectionMessage
  | SubscribedMessage
  | UpdateAckMessage
  | AwarenessMessage
  | AwarenessRequestMessage
  | AccessChangedMessage
  | ErrorMessage

export interface SocketHandlers {
  /** Optional write gate for subscriptions that must never replay updates. */
  canWrite?: () => boolean
  onStatus?: (status: SocketStatus, detail?: string) => void
  onLog?: (entry: LogEntry) => void
  onInitial?: (state: Uint8Array) => void
  onUpdate?: (update: Uint8Array, event: DocumentEventMessage | null) => void
  onSectionEvent?: (event: SectionEventMessage) => void
  onSection?: (message: SectionMessage) => void
  onSubscribed?: (scope: string) => void
  onAwareness?: (update: Uint8Array) => void
  onAwarenessRequest?: () => void
  onAccessChanged?: (relations: AccessRelation[]) => void
  onError?: (message: string) => void
}

interface Waiter<T> {
  resolve: (value: T) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const DOCUMENT_ID_BYTES = 16
const OFFLINE_GRACE_MS = 1_200
/**
 * Section subscribers power reference labels, checklists, and table cells.
 * They must render from cache promptly when the network is unreachable, even
 * if `navigator.onLine` still reports a connection.
 */
const SECTION_OFFLINE_GRACE_MS = 300
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000
/** The server closes the transport with this code when the session ended. */
const SESSION_ENDED_CLOSE_CODE = 4401
const SESSION_ENDED_DETAIL = 'session ended'

/** Avoid replaying the same pending queue from several sockets at once. */
const pendingFlushUntil = new Map<string, number>()
const PENDING_FLUSH_WINDOW = 4_000

/**
 * FR-SESSION-020: pending updates are the device owner's. They are sent only
 * once the app has confirmed that the signed-in account owns them, never
 * under whichever identity the transport happens to carry.
 */
let replayEnabled = false

/** The app enables pending replay after confirming the device owner. */
export function setReplayEnabled(enabled: boolean): void {
  replayEnabled = enabled
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize),
    )
  }
  return btoa(binary)
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function documentIdBytes(id: string): Uint8Array {
  const compact = id.replaceAll('-', '')
  if (compact.length !== 32) {
    throw new Error(`Invalid document id: ${id}`)
  }
  const bytes = new Uint8Array(DOCUMENT_ID_BYTES)
  for (let index = 0; index < DOCUMENT_ID_BYTES; index += 1) {
    bytes[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

function documentIdFromBytes(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  )
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
    16,
    20,
  )}-${hex.slice(20)}`
}

function modeKey(mode: SubscriptionMode): string {
  switch (mode.kind) {
    case 'stream':
      return 'stream'
    case 'document':
      return 'document'
    case 'sections':
      return `sections:${mode.sections.toSorted().join(',')}`
  }
}

function groupKey(documentId: string, mode: SubscriptionMode): string {
  return `${documentId}|${modeKey(mode)}`
}

function modePayload(mode: SubscriptionMode): Record<string, unknown> {
  switch (mode.kind) {
    case 'stream':
      return { kind: 'stream' }
    case 'document':
      return { kind: 'document' }
    case 'sections':
      return { kind: 'sections', sections: mode.sections }
  }
}

function valueSummary(value: unknown): string {
  if (value === undefined) return '—'
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

function snapshotSection(
  snapshot: { sections: Record<string, unknown>; properties: Record<string, unknown> },
  section: string,
): { present: boolean; value: unknown } {
  if (section === 'properties') {
    return { present: true, value: snapshot.properties }
  }
  return {
    present: Object.hasOwn(snapshot.sections, section),
    value: snapshot.sections[section],
  }
}

function serverSummary(message: ServerMessage): string {
  switch (message.type) {
    case 'document_event':
      return `document_event #${message.id}${message.resync ? ' resync' : ''}`
    case 'section_event':
      return `section_event #${message.id} ${message.section}=${
        message.present ? valueSummary(message.value) : 'removed'
      }`
    case 'section':
      return `section ${message.section}=${
        message.present ? valueSummary(message.value) : 'absent'
      }`
    case 'subscribed':
      return `subscribed ${message.scope}`
    case 'update_ack':
      return `update_ack #${message.id}`
    case 'awareness':
      return `awareness ${message.update.length} B`
    case 'awareness_request':
      return 'awareness_request'
    case 'access_changed':
      return `access_changed ${message.relations.length} relations`
    case 'error':
      return `error: ${message.message}`
  }
}

interface HubGroup {
  key: string
  documentId: string
  mode: SubscriptionMode
  sockets: Set<DocumentSocket>
  serverSubscribed: boolean
  /**
   * The server acknowledged this subscription and the document's state is
   * the next frame. Any other frame is an update.
   */
  stateDue: boolean
}

interface AckEntry {
  socket: DocumentSocket
  key: string
}

/**
 * What became of a local update handed to the hub: sent; held on this
 * device while a queued creation waits (FR-SYNC-011); or not sent because
 * the server cannot take it now.
 */
type UpdateSend = 'sent' | 'held' | 'offline'

/**
 * One physical WebSocket per tab. Logical `DocumentSocket`s subscribe to a
 * document with a mode; the hub refcounts identical subscriptions, routes
 * server frames by document, and keeps a small Yjs replica so late joiners get
 * the current state without a resubscribe.
 */
class DocumentHub {
  private ws: WebSocket | null = null
  private readonly groups = new Map<string, HubGroup>()
  private readonly assemblers = new Map<string, ChunkAssembler>()
  private readonly replica = new Map<string, Y.Doc>()
  private readonly sectionValues = new Map<
    string,
    Map<string, { present: boolean; value: unknown }>
  >()
  private readonly localSectionEpoch = new Map<string, number>()
  private readonly acks = new Map<string, AckEntry[]>()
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
  private readonly onlineHandler = () => this.reconnectNow()
  private readonly connectionHandlers = new Set<
    (status: SocketStatus, detail: string) => void
  >()
  private readonly accessHandlers = new Set<
    (relations: AccessRelation[]) => void
  >()
  private readonly localUpdates: BroadcastChannel | null =
    typeof BroadcastChannel === 'undefined'
      ? null
      : new BroadcastChannel('planrs-local-updates')

  constructor() {
    if (this.localUpdates) {
      this.localUpdates.onmessage = (event) => {
        const data = event.data as
          | { documentId?: unknown; update?: unknown }
          | null
        if (!data || typeof data.documentId !== 'string') return
        const update =
          data.update instanceof Uint8Array
            ? data.update
            : data.update instanceof ArrayBuffer
              ? new Uint8Array(data.update)
              : null
        if (!update) return
        void this.applyPeerUpdate(data.documentId, update)
      }
    }
    if (typeof window !== 'undefined') {
      // FR-SYNC-011: another tab replayed the last queued creation; send what
      // this tab held for it.
      window.addEventListener('storage', (event) => {
        if (event.key !== DOCUMENT_MUTATIONS_STORAGE_KEY) return
        if (!hasQueuedCreations()) void this.replayPendingContent()
      })
    }
  }

  /**
   * Register a connection-level access subscription. The server pushes a full
   * relation snapshot on connect and after each grant change, even when no
   * document is open.
   */
  registerAccessHandler(
    handler: (relations: AccessRelation[]) => void,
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

  private hasSubscribers(): boolean {
    return (
      this.groups.size > 0 ||
      this.accessHandlers.size > 0 ||
      this.connectionHandlers.size > 0
    )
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

  subscribe(socket: DocumentSocket, documentId: string, mode: SubscriptionMode): void {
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
      }
      this.groups.set(key, group)
    }
    const isNew = group.sockets.size === 0
    group.sockets.add(socket)
    if (isNew) {
      const hasActiveStream = [...this.groups.values()].some(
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
        if (
          mode.kind === 'stream' &&
          hasActiveStream &&
          this.replica.has(documentId)
        ) {
          this.replay(group, socket)
          socket.hubAdoptSubscription()
        } else {
          this.sendSubscribe(group)
        }
      }
    }
    // Serve late joiners from the in-memory replica/cache instead of forcing
    // another round trip.
    if (!isNew) {
      this.replay(group, socket)
      if (group.serverSubscribed) socket.hubAdoptSubscription()
    }
  }

  unsubscribe(socket: DocumentSocket, documentId: string, mode: SubscriptionMode): void {
    const key = groupKey(documentId, mode)
    const group = this.groups.get(key)
    if (!group) return
    group.sockets.delete(socket)
    if (group.sockets.size > 0) return
    this.groups.delete(key)
    const stillUsed = [...this.groups.values()].some(
      (candidate) => candidate.documentId === documentId,
    )
    if (!stillUsed) {
      this.assemblers.delete(documentId)
      this.replica.delete(documentId)
      this.sectionValues.delete(documentId)
      this.acks.delete(documentId)
    }
    if (this.ws?.readyState === WebSocket.OPEN && group.serverSubscribed) {
      this.sendJson({ type: 'unsubscribe', document_id: documentId, mode: modePayload(mode) })
    }
    const remaining = [...this.groups.values()].filter(
      (candidate) => candidate.documentId === documentId,
    )
    const hasBinarySubscription = remaining.some(
      (candidate) => candidate.serverSubscribed && candidate.mode.kind !== 'sections',
    )
    if (!hasBinarySubscription && this.ws?.readyState === WebSocket.OPEN) {
      const candidate = remaining.find((entry) => entry.mode.kind !== 'sections')
      if (candidate) this.sendSubscribe(candidate)
    }
    if (!this.hasSubscribers()) {
      this.closeSocket()
    }
  }

  sendCommand(documentId: string, message: Record<string, unknown>): void {
    this.sendJson({ ...message, document_id: documentId })
  }

  sendUpdate(
    socket: DocumentSocket,
    documentId: string,
    update: Uint8Array,
    key: string,
  ): UpdateSend {
    if (update.length === 0) return 'held'
    // Kept pending locally; replayed once the creation has been.
    if (isUnsyncedDocument(documentId)) return 'offline'
    // FR-SYNC-011: no content goes before a document it may name. Kept
    // pending, and replayed once every queued creation has been.
    if (hasQueuedCreations()) return 'held'
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.markOffline()
      return 'offline'
    }
    try {
      this.applyReplica(documentId, update)
      this.sendBinary(documentId, update)
      const list = this.acks.get(documentId) ?? []
      list.push({ socket, key })
      this.acks.set(documentId, list)
      return 'sent'
    } catch {
      this.markOffline()
      return 'offline'
    }
  }

  /**
   * FR-SYNC-011: once no creation waits, send what each open document held
   * meanwhile. One socket per document replays it; a socket not subscribed
   * yet replays when the server's state arrives.
   */
  replayPendingContent(): Promise<void> {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.resolve()
    const replays: Promise<void>[] = []
    const documents = new Set<string>()
    for (const group of this.groups.values()) {
      if (group.mode.kind === 'sections' || !group.serverSubscribed) continue
      if (!documents.has(group.documentId)) {
        documents.add(group.documentId)
        // Held updates never opened a replay window; one opened by an
        // earlier replay must not hold back the updates held since.
        pendingFlushUntil.delete(group.documentId)
      }
      for (const socket of group.sockets) replays.push(socket.hubReplayPending())
    }
    return Promise.allSettled(replays).then(() => undefined)
  }

  /**
   * Fan a local update out to the other logical sockets in this tab when no
   * server echo will arrive. Stream subscribers receive the incremental Yrs
   * update directly; section subscribers receive freshly projected section
   * values so cross-document references update immediately. The update is also
   * sent to other tabs so offline edits converge across windows.
   */
  broadcastLocalUpdate(
    source: DocumentSocket,
    documentId: string,
    update: Uint8Array,
    state: Uint8Array,
  ): void {
    this.fanOutUpdate(documentId, update, state, source)
    this.localUpdates?.postMessage({ documentId, update })
  }

  private async applyPeerUpdate(
    documentId: string,
    update: Uint8Array,
  ): Promise<void> {
    let state: Uint8Array
    try {
      state = await cacheDocumentUpdate(documentId, update)
    } catch {
      return
    }
    this.fanOutUpdate(documentId, update, state, null)
  }

  private fanOutUpdate(
    documentId: string,
    update: Uint8Array,
    state: Uint8Array,
    source: DocumentSocket | null,
  ): void {
    const replica = this.replica.get(documentId)
    if (replica) {
      Y.applyUpdate(replica, update, 'hub')
    } else {
      const document = new Y.Doc()
      Y.applyUpdate(document, state, 'hub')
      this.replica.set(documentId, document)
    }
    const id = tryDocumentId(documentId)
    if (id) void applyWorkspaceCoreUpdate(id, update)

    for (const group of this.groups.values()) {
      if (group.documentId !== documentId) continue
      if (group.mode.kind === 'sections') continue
      for (const socket of group.sockets) {
        if (socket === source || !socket.hasInitialState()) continue
        socket.hubBinary(documentId, update)
      }
    }

    const epoch = (this.localSectionEpoch.get(documentId) ?? 0) + 1
    this.localSectionEpoch.set(documentId, epoch)
    void this.emitLocalSections(documentId, state, source, epoch)
  }

  private async emitLocalSections(
    documentId: string,
    state: Uint8Array,
    source: DocumentSocket | null,
    epoch: number,
  ): Promise<void> {
    const groups = [...this.groups.values()].filter(
      (group) =>
        group.documentId === documentId &&
        group.mode.kind === 'sections' &&
        group.sockets.size > 0,
    )
    if (groups.length === 0) return

    let snapshot: Snapshot
    try {
      snapshot = await snapshotFromState(state)
    } catch {
      return
    }
    if (this.localSectionEpoch.get(documentId) !== epoch) return

    const values =
      this.sectionValues.get(documentId) ??
      new Map<string, { present: boolean; value: unknown }>()
    for (const group of groups) {
      if (group.mode.kind !== 'sections') continue
      for (const section of group.mode.sections) {
        const entry = snapshotSection(snapshot, section)
        values.set(section, entry)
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

  sendAwareness(documentId: string, update: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.sendJson({
      type: 'awareness',
      document_id: documentId,
      update: encodeBase64(update),
    })
  }

  requestAwareness(documentId: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.sendJson({ type: 'awareness_request', document_id: documentId })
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
    const protocol = location.protocol === 'https:' ? 'wss' : 'ws'
    const url = `${protocol}://${location.host}/api/ws`
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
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
      this.reconnectDelay = RECONNECT_BASE_MS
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
      this.ws = null
      this.connecting = false
      if (event.code === SESSION_ENDED_CLOSE_CODE) {
        // FR-AUTH-017: reconnecting with the same cookie is refused again.
        this.sessionEnded = true
        this.clearReconnect()
        this.forEachSocket((socket) =>
          socket.hubStatus('closed', SESSION_ENDED_DETAIL),
        )
        this.markOffline(SESSION_ENDED_DETAIL)
        reportSessionEnded()
        return
      }
      const detail = event.reason || `code ${event.code}`
      this.forEachSocket((socket) => socket.hubStatus('closed', detail))
      this.markOffline(detail)
      this.scheduleReconnect()
    }
  }

  private closeSocket(): void {
    this.clearReconnect()
    const ws = this.ws
    this.ws = null
    this.connecting = false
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
    for (const group of this.groups.values()) {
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
    this.sendJson({
      type: 'subscribe',
      document_id: group.documentId,
      mode: modePayload(group.mode),
    })
    group.serverSubscribed = true
  }

  private sendJson(message: Record<string, unknown>): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    const text = JSON.stringify(message)
    ws.send(text)
    this.forEachSocket((socket) =>
      socket.hubLog('out', text.length > 240 ? `${text.slice(0, 240)}…` : text),
    )
  }

  private sendBinary(documentId: string, update: Uint8Array): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    const prefix = documentIdBytes(documentId)
    const frames = chunkFrames(update)
    for (const frame of frames) {
      const payload = new Uint8Array(prefix.length + frame.length)
      payload.set(prefix, 0)
      payload.set(frame, prefix.length)
      ws.send(payload.buffer)
    }
    this.forEachSocket((socket) =>
      socket.hubLog(
        'out',
        `binary Yrs update ${update.length} B${
          frames.length > 1 ? ` in ${frames.length} YRSCHNK1 frames` : ''
        }`,
      ),
    )
  }

  private applyReplica(documentId: string, update: Uint8Array): void {
    let doc = this.replica.get(documentId)
    if (!doc) {
      doc = new Y.Doc()
      this.replica.set(documentId, doc)
    }
    Y.applyUpdate(doc, update, 'hub')
  }

  private replay(group: HubGroup, socket: DocumentSocket): void {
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
    if (typeof event.data === 'string') {
      this.handleText(event.data)
      return
    }
    let frame: Uint8Array
    if (event.data instanceof ArrayBuffer) {
      frame = new Uint8Array(event.data)
    } else {
      this.forEachSocket((socket) =>
        socket.hubError('Unexpected WebSocket frame type'),
      )
      return
    }
    if (frame.length < DOCUMENT_ID_BYTES) {
      this.forEachSocket((socket) =>
        socket.hubError('Binary frame is missing its document id'),
      )
      return
    }
    const documentId = documentIdFromBytes(frame.subarray(0, DOCUMENT_ID_BYTES))
    const payload = frame.subarray(DOCUMENT_ID_BYTES)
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
      for (const group of this.groups.values()) {
        if (group.documentId === documentId) group.stateDue = false
      }
      return
    }
    if (!update) {
      this.forEachSocket((socket) =>
        socket.hubLog('in', `YRSCHNK1 frame ${payload.length} B`),
      )
      return
    }
    const existingReplica = this.replica.get(documentId)
    // FR-COLLAB-016: with no state of this document here and none due, this
    // is an update relayed to a subscription that has ended. Nothing can
    // apply it, and it must not become what the next subscriber starts from.
    if (
      !existingReplica &&
      ![...this.groups.values()].some(
        (group) => group.documentId === documentId && group.stateDue,
      )
    ) {
      return
    }
    this.applyReplica(documentId, update)
    const replica = this.replica.get(documentId)
    const coreUpdate =
      existingReplica || !replica ? update : Y.encodeStateAsUpdate(replica)
    const id = tryDocumentId(documentId)
    if (id) void applyWorkspaceCoreUpdate(id, coreUpdate)
    for (const group of this.groups.values()) {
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
  }

  private handleText(text: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.forEachSocket((socket) => socket.hubError('Server sent invalid JSON'))
      return
    }
    if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
      this.forEachSocket((socket) =>
        socket.hubError('Server sent a message without a type'),
      )
      return
    }
    const message = parsed as ServerMessage
    this.forEachSocket((socket) => socket.hubLog('in', serverSummary(message)))
    switch (message.type) {
      case 'subscribed': {
        for (const group of this.groups.values()) {
          if (
            group.documentId === message.document_id &&
            group.mode.kind === message.scope &&
            group.mode.kind !== 'sections'
          ) {
            group.stateDue = true
          }
        }
        for (const socket of this.socketsForDocument(message.document_id)) {
          socket.hubSubscribed(message)
        }
        break
      }
      case 'section_event': {
        const values =
          this.sectionValues.get(message.document_id) ??
          new Map<string, { present: boolean; value: unknown }>()
        values.set(message.section, {
          present: message.present,
          value: message.value,
        })
        this.sectionValues.set(message.document_id, values)
        for (const group of this.groups.values()) {
          if (group.documentId !== message.document_id) continue
          if (group.mode.kind !== 'sections') continue
          if (!group.mode.sections.includes(message.section)) continue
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
        for (const group of this.groups.values()) {
          if (group.documentId !== message.document_id) continue
          if (group.mode.kind !== 'document') continue
          for (const socket of group.sockets) socket.hubDocumentEvent(message)
        }
        break
      }
      case 'update_ack': {
        const list = this.acks.get(message.document_id)
        const entry = list?.shift()
        if (entry) {
          void removePendingUpdates(message.document_id, [entry.key]).catch(
            (error) => {
              entry.socket.hubLog(
                'error',
                `could not clear a synced update: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              )
            },
          )
        }
        if (list && list.length === 0) this.acks.delete(message.document_id)
        break
      }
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
      case 'access_changed':
        for (const handler of this.accessHandlers) {
          handler(message.relations)
        }
        break
      case 'error': {
        const sockets = message.document_id
          ? this.socketsForDocument(message.document_id)
          : [...this.sockets()];
        const fatal = /forbidden|not found/i.test(message.message)
        for (const socket of sockets) socket.hubError(message.message)
        if (fatal && message.document_id) this.dropDocument(message.document_id)
        break
      }
    }
  }

  private dropDocument(documentId: string): void {
    for (const [key, group] of [...this.groups]) {
      if (group.documentId !== documentId) continue
      this.groups.delete(key)
      for (const socket of group.sockets) socket.hubFatal()
    }
    this.assemblers.delete(documentId)
    this.replica.delete(documentId)
    this.sectionValues.delete(documentId)
    this.acks.delete(documentId)
    if (this.groups.size === 0) this.closeSocket()
  }

  private socketsForDocument(documentId: string): DocumentSocket[] {
    const sockets = new Set<DocumentSocket>()
    for (const group of this.groups.values()) {
      if (group.documentId !== documentId) continue
      for (const socket of group.sockets) sockets.add(socket)
    }
    return [...sockets]
  }

  private sockets(): Iterable<DocumentSocket> {
    const sockets = new Set<DocumentSocket>()
    for (const group of this.groups.values()) {
      for (const socket of group.sockets) sockets.add(socket)
    }
    return sockets
  }

  private forEachSocket(action: (socket: DocumentSocket) => void): void {
    for (const socket of this.sockets()) action(socket)
  }
}

const hub = new DocumentHub()

/**
 * A logical subscription to one document. Many instances share the hub's
 * physical WebSocket, so a page, its metadata, checklist items, and reference
 * labels all use one connection.
 */
export class DocumentSocket {
  private initialBytes: Uint8Array | null = null
  private installingInitial = false
  private framesDuringInitial: Uint8Array[] = []
  private initialWaiters: Waiter<Uint8Array>[] = []
  private sectionWaiters = new Map<string, Waiter<SectionMessage>[]>()
  private pendingEvents: DocumentEventMessage[] = []
  private closedByUser = false
  private subscribed = false
  private awaitingResync = false
  private offlineLoad: Promise<void> | null = null
  private graceTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly documentId: DocumentId,
    private readonly mode: SubscriptionMode,
    private readonly handlers: SocketHandlers = {},
  ) {}

  connect(): void {
    this.closedByUser = false
    this.subscribed = false
    this.initialBytes = null
    const offline = hub.isOffline() || isUnsyncedDocument(this.documentId)
    hub.subscribe(this, this.documentId, this.mode)
    if (offline) {
      // Local-first: a socket created while the transport is known to be down
      // must render cached state immediately instead of waiting for a failed
      // connection attempt.
      void this.useOfflineState()
      return
    }
    this.hubStartGraceTimer()
  }

  close(): void {
    this.closedByUser = true
    this.clearGrace()
    hub.unsubscribe(this, this.documentId, this.mode)
    this.failWaiters(new Error('WebSocket closed by client'))
  }

  send(message: Record<string, unknown>): void {
    if (!this.subscribed) {
      throw new Error('Subscription is not ready')
    }
    hub.sendCommand(this.documentId, message)
    this.log('out', 'command sent')
  }

  sendAwareness(update: Uint8Array): void {
    if (!this.subscribed) return
    hub.sendAwareness(this.documentId, update)
    this.log('out', `awareness ${update.length} B`)
  }

  requestAwareness(): void {
    if (!this.subscribed) return
    hub.requestAwareness(this.documentId)
    this.log('out', 'awareness_request')
  }

  sendUpdate(update: Uint8Array): void {
    if (update.length === 0) {
      this.log('info', 'local update was empty; nothing sent')
      return
    }
    if (this.handlers.canWrite && !this.handlers.canWrite()) {
      this.log('info', 'local update ignored: read-only subscription')
      return
    }
    const key = newUpdateKey()
    const cached = cacheLocalUpdate(this.documentId, key, update).catch(
      (error) => {
        this.log(
          'error',
          `could not cache local update: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return null
      },
    )
    const sent = hub.sendUpdate(this, this.documentId, update, key)
    if (sent !== 'sent') {
      // Held while a creation waits (FR-SYNC-011) is not offline.
      if (sent === 'offline') this.handlers.onStatus?.('offline')
      // No server echo will arrive, so fan the update out to the tab's other
      // local subscribers (for example a reference label watching this
      // document) once the merged state is available.
      void cached.then((state) => {
        if (state) hub.broadcastLocalUpdate(this, this.documentId, update, state)
      })
    }
  }

  /** Whether this socket can consume incremental local updates. */
  hasInitialState(): boolean {
    return this.initialBytes !== null && !this.awaitingResync
  }

  waitForInitial(timeoutMs = 20_000): Promise<Uint8Array> {
    if (this.initialBytes) return Promise.resolve(this.initialBytes)
    if (this.subscribed && this.mode.kind === 'sections') {
      return Promise.resolve(new Uint8Array())
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const waiter: Waiter<Uint8Array> = {
        resolve: (bytes) => {
          clearTimeout(waiter.timer)
          this.initialWaiters = this.initialWaiters.filter((item) => item !== waiter)
          resolve(bytes)
        },
        reject: (error) => {
          clearTimeout(waiter.timer)
          this.initialWaiters = this.initialWaiters.filter((item) => item !== waiter)
          reject(error)
        },
        timer: setTimeout(() => {
          this.initialWaiters = this.initialWaiters.filter((item) => item !== waiter)
          reject(new Error('Timed out waiting for the initial document state'))
        }, timeoutMs),
      }
      this.initialWaiters.push(waiter)
    })
  }

  requestSection(section: string, timeoutMs = 20_000): Promise<SectionMessage> {
    if (!this.subscribed) {
      const state = this.initialBytes
        ? Promise.resolve(this.initialBytes)
        : readCachedState(this.documentId)
      return state
        .then((bytes) => {
          if (!bytes) {
            throw new Error('This page is not cached for offline use')
          }
          return snapshotFromState(bytes)
        })
        .then((snapshot) => {
          const entry = snapshotSection(snapshot, section)
          return {
            type: 'section' as const,
            document_id: this.documentId,
            section,
            present: entry.present,
            value: entry.value,
          }
        })
    }
    return new Promise<SectionMessage>((resolve, reject) => {
      const waiter: Waiter<SectionMessage> = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const list = this.sectionWaiters.get(section)
          if (list) {
            this.sectionWaiters.set(
              section,
              list.filter((item) => item !== waiter),
            )
          }
          reject(new Error(`Timed out waiting for get_section(${section})`))
        }, timeoutMs),
      }
      const list = this.sectionWaiters.get(section) ?? []
      list.push(waiter)
      this.sectionWaiters.set(section, list)
      try {
        this.send({ type: 'get_section', section })
      } catch (error) {
        clearTimeout(waiter.timer)
        this.sectionWaiters.set(
          section,
          (this.sectionWaiters.get(section) ?? []).filter((item) => item !== waiter),
        )
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  hubStatus(status: SocketStatus, detail?: string): void {
    if (this.closedByUser) return
    this.handlers.onStatus?.(status, detail)
  }

  hubStartGraceTimer(): void {
    if (this.closedByUser || this.initialBytes) return
    this.clearGrace()
    const delay =
      this.mode.kind === 'sections'
        ? SECTION_OFFLINE_GRACE_MS
        : OFFLINE_GRACE_MS
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null
      if (!this.initialBytes) void this.useOfflineState()
    }, delay)
  }

  hubOffline(): void {
    if (this.closedByUser) return
    void this.useOfflineState()
  }

  hubFatal(): void {
    if (this.closedByUser) return
    this.closedByUser = true
    this.clearGrace()
    this.failWaiters(new Error('The document is no longer available'))
    this.handlers.onStatus?.('closed', 'The document is no longer available')
  }

  hubSubscribed(message: SubscribedMessage): void {
    if (this.closedByUser) return
    this.subscribed = true
    this.clearGrace()
    this.handlers.onSubscribed?.(message.scope)
    if (this.mode.kind === 'sections' && !this.initialBytes) {
      for (const waiter of this.initialWaiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.resolve(new Uint8Array())
      }
    }
  }

  /**
   * Mark a socket as ready when it joined an already-active subscription and
   * therefore will not receive its own `subscribed` acknowledgement.
   */
  hubAdoptSubscription(): void {
    if (this.closedByUser || this.subscribed) return
    this.subscribed = true
    this.clearGrace()
    this.handlers.onSubscribed?.(
      this.mode.kind === 'sections' ? 'sections' : this.mode.kind,
    )
    if (this.mode.kind === 'sections' && !this.initialBytes) {
      for (const waiter of this.initialWaiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.resolve(new Uint8Array())
      }
    }
  }

  hubPreparingResync(): void {
    if (this.closedByUser) return
    // A reopened socket must wait for the new `subscribed` acknowledgement
    // before issuing document-scoped commands or awareness messages.
    this.subscribed = false
    if (this.initialBytes) this.awaitingResync = true
  }

  /**
   * The document's whole state: what the server sends right after it
   * acknowledges a subscription, or the hub's replica for a subscriber that
   * joins one already running.
   */
  hubState(state: Uint8Array): void {
    if (this.closedByUser) return
    if (this.mode.kind === 'sections') return
    // A subscriber that has a state takes another as an update on top of it.
    if (this.installingInitial || this.hasInitialState()) {
      this.hubBinary(this.documentId, state)
      return
    }
    this.awaitingResync = false
    this.installingInitial = true
    void this.handleServerInitial(state).finally(() => {
      this.installingInitial = false
      for (const frame of this.framesDuringInitial.splice(0)) {
        this.hubBinary(this.documentId, frame)
      }
    })
  }

  /** An update to the document, on top of the state this subscriber has. */
  hubBinary(_documentId: string, update: Uint8Array): void {
    if (this.closedByUser) return
    if (this.mode.kind === 'sections') return
    // FR-COLLAB-014: installing the first state is asynchronous. A frame that
    // arrives meanwhile is an update on top of it, not a second first state;
    // treating it as one would hand subscribers whichever frame resolved
    // first and drop the other.
    if (this.installingInitial) {
      this.framesDuringInitial.push(update)
      return
    }
    // FR-COLLAB-016: an update is not a state. Until this subscriber has
    // one there is nothing to apply it to, and the state it is waiting for
    // holds it already.
    if (!this.hasInitialState()) return
    const event = this.pendingEvents.shift() ?? null
    this.handlers.onUpdate?.(update, event)
    void cacheDocumentUpdate(this.documentId, update).catch((error) => {
      this.log(
        'error',
        `could not cache server update: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })
  }

  hubDocumentEvent(message: DocumentEventMessage): void {
    if (this.closedByUser) return
    this.pendingEvents.push(message)
  }

  hubSectionEvent(message: SectionEventMessage): void {
    if (this.closedByUser) return
    this.handlers.onSectionEvent?.(message)
  }

  hubSection(message: SectionMessage): void {
    if (this.closedByUser) return
    const waiters = this.sectionWaiters.get(message.section)
    const waiter = waiters?.shift()
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.resolve(message)
    }
    this.handlers.onSection?.(message)
  }

  hubAwareness(base64: string): void {
    if (this.closedByUser) return
    try {
      this.handlers.onAwareness?.(decodeBase64(base64))
    } catch (error) {
      this.log(
        'error',
        `invalid awareness update: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  hubAwarenessRequest(): void {
    if (this.closedByUser) return
    this.handlers.onAwarenessRequest?.()
  }

  hubError(message: string): void {
    if (this.closedByUser) return
    this.handlers.onError?.(message)
  }

  hubLog(direction: LogEntry['direction'], text: string): void {
    if (this.closedByUser) return
    this.handlers.onLog?.({ at: Date.now(), direction, text })
  }

  private async useOfflineState(): Promise<void> {
    if (this.initialBytes) {
      this.handlers.onStatus?.('offline')
      return
    }
    if (this.offlineLoad) return this.offlineLoad
    this.offlineLoad = (async () => {
      let state: Uint8Array | null = null
      try {
        state = await readCachedState(this.documentId)
      } catch {
        state = null
      }
      if (!state) {
        this.handlers.onStatus?.('offline')
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          this.failWaiters(new Error('This page is not cached for offline use'))
        }
        return
      }
      this.handlers.onStatus?.('offline')
      if (this.initialBytes) return
      this.initialBytes = state
      this.handlers.onInitial?.(state)
      for (const waiter of this.initialWaiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.resolve(state)
      }
      if (this.mode.kind === 'sections') {
        await this.emitSectionSnapshot(state)
      }
      this.sendPending(await readPendingUpdates(this.documentId))
    })()
    try {
      await this.offlineLoad
    } finally {
      this.offlineLoad = null
    }
  }

  private async handleServerInitial(serverState: Uint8Array): Promise<void> {
    this.clearGrace()
    const resync = this.initialBytes !== null
    let state = serverState
    let pending: PendingUpdate[] = []
    try {
      const cached = await cacheDocumentInitial(this.documentId, serverState)
      state = cached.state
      pending = cached.pending
    } catch (error) {
      this.log(
        'error',
        `could not merge the server state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    this.initialBytes = state
    if (!this.subscribed) {
      this.subscribed = true
      this.handlers.onSubscribed?.(
        this.mode.kind === 'sections' ? 'sections' : this.mode.kind,
      )
    }
    if (resync) {
      this.handlers.onUpdate?.(state, null)
    } else {
      this.handlers.onInitial?.(state)
    }
    for (const waiter of this.initialWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve(state)
    }
    if (this.mode.kind === 'sections') {
      await this.emitSectionSnapshot(state)
    }
    this.sendPending(pending)
  }

  private async emitSectionSnapshot(state: Uint8Array): Promise<void> {
    if (this.mode.kind !== 'sections') return
    const snapshot = await snapshotFromState(state)
    this.handlers.onSubscribed?.('sections')
    for (const section of this.mode.sections) {
      const entry = snapshotSection(snapshot, section)
      this.handlers.onSectionEvent?.({
        type: 'section_event',
        document_id: this.documentId,
        id: 0,
        section,
        present: entry.present,
        value: entry.value,
      })
    }
  }

  /**
   * Send this document's pending updates once the server has acknowledged the
   * subscription. A socket that joined an existing subscription is served
   * from the replica and never sees a server state, so it would not replay
   * them on its own. Resolves false when no acknowledgement came in time.
   */
  async replayPendingWhenSubscribed(timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (!this.subscribed) {
      if (this.closedByUser || Date.now() > deadline) return false
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    this.sendPending(await readPendingUpdates(this.documentId))
    return true
  }

  /**
   * FR-SYNC-011: send the updates held while a creation was queued, once the
   * server acknowledged this subscription and its state is installed.
   */
  async hubReplayPending(): Promise<void> {
    if (this.closedByUser || this.mode.kind === 'sections') return
    if (!this.subscribed || !this.hasInitialState()) return
    this.sendPending(await readPendingUpdates(this.documentId))
  }

  private sendPending(pending: PendingUpdate[]): void {
    if (pending.length === 0 || !replayEnabled) return
    if (this.handlers.canWrite && !this.handlers.canWrite()) return
    // Nothing can be sent yet; do not use up the replay window on it. While
    // any creation is queued nothing is (FR-SYNC-011): the flush that
    // replays it sends this afterwards (`replayPendingContent`).
    if (
      hub.isOffline() ||
      isUnsyncedDocument(this.documentId) ||
      hasQueuedCreations()
    ) {
      return
    }
    const now = Date.now()
    const until = pendingFlushUntil.get(this.documentId) ?? 0
    if (now < until) return
    pendingFlushUntil.set(this.documentId, now + PENDING_FLUSH_WINDOW)
    for (const entry of pending) {
      hub.sendUpdate(this, this.documentId, entry.update, entry.key)
    }
  }

  private clearGrace(): void {
    if (!this.graceTimer) return
    clearTimeout(this.graceTimer)
    this.graceTimer = null
  }

  private failWaiters(error: Error): void {
    for (const waiter of this.initialWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    for (const [section, waiters] of this.sectionWaiters) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        waiter.reject(error)
      }
      this.sectionWaiters.set(section, [])
    }
  }

  private log(direction: LogEntry['direction'], text: string): void {
    this.handlers.onLog?.({ at: Date.now(), direction, text })
  }
}

/**
 * Subscribe to authoritative access relation snapshots. The connection is kept
 * open even when no document socket is active, so grants and revocations reach
 * the WASM authorization model immediately.
 */
export function subscribeAccess(
  handler: (relations: AccessRelation[]) => void,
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

/**
 * Tell the transport that the app already knows the network is unavailable.
 * Sockets immediately serve their cached state while a reconnect stays
 * possible in the background.
 */
/** See `DocumentHub.documentSynced`. */
export function documentSynced(documentId: string): void {
  hub.documentSynced(documentId)
}

/** See `DocumentHub.replayPendingContent`. */
export function replayPendingContent(): Promise<void> {
  return hub.replayPendingContent()
}

export function markTransportOffline(): void {
  hub.markTransportOffline()
}

/** Tell the transport that app-level connectivity has returned. */
export function markTransportOnline(): void {
  hub.markTransportOnline()
}
