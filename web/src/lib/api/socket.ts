import * as Y from 'yjs'
import { releaseUnloadGuard } from '@/lib/utils/unloadGuard'
import { tryDocumentId } from '@/lib/models/ids'
import type { DocumentId } from '@/lib/models/ids'
import type { AccessRelation, Snapshot } from '@/lib/models/types'
import {
  CHUNK_SIZE,
  ChunkAssembler,
  chunkFrames,
  MAX_UPDATE_SIZE,
} from './chunks'
import { applyWorkspaceCoreUpdate } from './workspaceCore'
import {
  cacheDocumentInitial,
  cacheDocumentUpdate,
  cacheLocalUpdate,
  discardForRollback,
  discardPendingFrom,
  DOCUMENT_MUTATIONS_STORAGE_KEY,
  findPendingRequiring,
  hasQueuedCreations,
  isUnsyncedDocument,
  newUpdateKey,
  noteRollback,
  pendingDocumentIds,
  readCachedState,
  readPendingUpdates,
  rebuildDocumentState,
  ROLLBACK_ALL,
  rollbackToConfirmed,
  removePendingUpdates,
  snapshotFromState,
  type PendingUpdate,
} from './offline'
import { reportSessionEnded } from './sessionEnd'
import { initWasm, isWasmLoaded, updateId as computeUpdateId } from './wasm'
import {
  type ClientMessage,
  type DocumentEventMessage,
  decodeServerFrame,
  encodeClientMessage,
  sendClientMessage,
  sendClientMessages,
  type SectionEventMessage,
  type SectionMessage,
  type ServerMessage,
  type SubscribedMessage,
  type SubscriptionMode,
  type UpdateAckMessage,
  type UpdateRejectedMessage,
  WIRE_MISMATCH_CLOSE_CODE,
  WIRE_VERSION,
} from './wire'

export type {
  DocumentEventMessage,
  SectionEventMessage,
  SectionMessage,
  SubscribedMessage,
  SubscriptionMode,
}

/**
 * A command a subscriber sends about its document; the hub adds the
 * document. Updates, awareness, and subscriptions go through the hub's own
 * paths, which track their answers.
 */
export type DocumentCommand =
  Extract<
    ClientMessage,
    { type: 'get_section' | 'set_section' | 'define_shape' }
  > extends infer Message
    ? Message extends ClientMessage
      ? Omit<Message, 'document_id'>
      : never
    : never

export type SocketStatus =
  | 'connecting'
  | 'open'
  | 'closed'
  | 'error'
  | 'offline'

export interface SocketHandlers {
  /** Optional write gate for subscriptions that must never replay updates. */
  canWrite?: () => boolean
  onStatus?: (status: SocketStatus, detail?: string) => void
  onInitial?: (state: Uint8Array) => void
  onUpdate?: (update: Uint8Array, event: DocumentEventMessage | null) => void
  /**
   * FR-SYNC-037: the device rolled the document back to the server's state
   * plus its remaining updates. Replace what is shown with `state`; merging
   * it cannot take the discarded edits out. Without this handler the state
   * arrives through `onUpdate`, which keeps them.
   */
  onReset?: (state: Uint8Array) => void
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

/** Avoid replaying the same pending queue from several sockets at once. */
const pendingFlushUntil = new Map<string, number>()
const PENDING_FLUSH_WINDOW = 4_000

/** FR-SYNC-036: a retryable refusal is sent again after this, doubling. */
const RETRY_BASE_MS = 2_000
const RETRY_MAX_MS = 30_000
/**
 * How long the hub keeps a subscription it opened itself to rebuild a
 * document nobody holds after a final refusal (FR-SYNC-037).
 */
const INTERNAL_SOCKET_MS = 20_000
/** FR-SYNC-035: documents nobody holds are replayed this many at a time. */
const DEVICE_REPLAY_CONCURRENCY = 3

/** What `onStatus` reports when the server dropped the document's sockets. */
export const DOCUMENT_UNAVAILABLE = 'The document is no longer available'

/**
 * FR-CHECK-065: whether an error refuses a document for good. That is the
 * server's answer that it is not readable or gone, or the hub dropping the
 * document after one (`DOCUMENT_UNAVAILABLE`). A connection that is down or
 * slow to answer, or a page not cached offline, is not.
 */
export function isDocumentRefused(message: string): boolean {
  return (
    message === DOCUMENT_UNAVAILABLE || /forbidden|not found/i.test(message)
  )
}

/**
 * The durable answer this tab saw for a local update (DR-0051): `stored` on
 * `update_ack`; `refused` on a final `update_rejected`, or when a rollback
 * discarded the update (FR-SYNC-037, FR-SYNC-038).
 */
export type UpdateOutcome = 'stored' | 'refused'

const outcomeWaiters = new Map<
  string,
  Array<(outcome: UpdateOutcome) => void>
>()
const settledOutcomes = new Map<string, UpdateOutcome>()
/** Answers nobody asked for yet are kept for a late `updateOutcome`. */
const SETTLED_OUTCOME_LIMIT = 2_000

/**
 * Resolves when this tab sees a durable answer for the update stored under
 * `key` (the key `DocumentSocket.sendUpdate` returns). An update sent again
 * after a reconnect keeps its key, so the promise outlives the connection.
 */
export function updateOutcome(key: string): Promise<UpdateOutcome> {
  const settled = settledOutcomes.get(key)
  if (settled) return Promise.resolve(settled)
  return new Promise((resolve) => {
    const waiters = outcomeWaiters.get(key) ?? []
    waiters.push(resolve)
    outcomeWaiters.set(key, waiters)
  })
}

/** The document of each update this tab stored that has no answer yet. */
const localKeys = new Map<string, string>()

function settleOutcome(key: string, outcome: UpdateOutcome): void {
  // The first durable answer is the update's fate.
  if (settledOutcomes.has(key)) return
  localKeys.delete(key)
  settledOutcomes.set(key, outcome)
  if (settledOutcomes.size > SETTLED_OUTCOME_LIMIT) {
    const oldest = settledOutcomes.keys().next().value
    if (oldest !== undefined) settledOutcomes.delete(oldest)
  }
  const waiters = outcomeWaiters.get(key)
  outcomeWaiters.delete(key)
  for (const resolve of waiters ?? []) resolve(outcome)
}

/** A document the device rolled back after the server refused its update. */
export interface UpdatesRefused {
  documentId: string
  message: string
  /** The updates of this tab that were refused with it (`updateOutcome`). */
  keys: string[]
}

const refusalListeners = new Set<(event: UpdatesRefused) => void>()

const rollbackListeners = new Set<(documentId: string) => void>()

/**
 * FR-SYNC-037: hear of every rollback of a document on this device, also one
 * another tab made and one nobody is told about. Whoever keeps a copy of
 * the document of its own lets go of it: it may hold what was discarded.
 * Returns the function that stops listening.
 */
export function onDocumentRolledBack(
  listener: (documentId: string) => void,
): () => void {
  rollbackListeners.add(listener)
  return () => {
    rollbackListeners.delete(listener)
  }
}

function tellRolledBack(documentId: string): void {
  for (const listener of rollbackListeners) listener(documentId)
}

const claimedRefusals = new Set<string>()
const CLAIMED_REFUSAL_LIMIT = 2_000

/**
 * FR-SYNC-037: a writer that tells the member itself what could not be
 * saved claims the refusal of its update, from the handler of its
 * `outcome`, so the app's generic notice does not repeat it.
 */
export function claimRefusal(key: string): void {
  claimedRefusals.add(key)
  if (claimedRefusals.size > CLAIMED_REFUSAL_LIMIT) {
    const oldest = claimedRefusals.values().next().value
    if (oldest !== undefined) claimedRefusals.delete(oldest)
  }
}

/** Whether a writer claimed the refusal of the update `key`. */
export function refusalClaimed(key: string): boolean {
  return claimedRefusals.has(key)
}

/**
 * FR-SYNC-037: hear once per rollback that changes to a document could not
 * be saved. Returns the function that stops listening.
 */
export function onUpdatesRefused(
  listener: (event: UpdatesRefused) => void,
): () => void {
  refusalListeners.add(listener)
  return () => {
    refusalListeners.delete(listener)
  }
}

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

/**
 * Whether an update adds and deletes nothing: no bytes, or the encoding of
 * an update with no items and no deletions, which the shared core returns
 * for a write that changes nothing (NFR-RELIABILITY-021).
 */
export function addsNothing(update: Uint8Array): boolean {
  return (
    update.length === 0 ||
    (update.length === 2 && update[0] === 0 && update[1] === 0)
  )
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

function snapshotSection(
  snapshot: {
    sections: Record<string, unknown>
    properties: Record<string, unknown>
  },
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
  /**
   * FR-COLLAB-023: while the state is due, whether it holds only what the
   * subscription's state vector lacked.
   */
  stateSince: boolean
  /**
   * For a `sections` group: the JSON of the last value each section was
   * given, so a projection sends only what changed.
   */
  emitted: Map<string, string>
  /**
   * Subscribes sent on this connection that the server has not answered
   * yet. An `error` for the document while one waits is that answer
   * (FR-SYNC-040); otherwise it answers a command.
   */
  unanswered: number
}

const NO_GROUPS: ReadonlySet<HubGroup> = new Set()

/** FR-COLLAB-023: a subscription that holds nothing of its document. */
const NO_STATE_VECTOR = new Uint8Array()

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

/** An update sent on this connection that awaits its answer. */
interface AckEntry {
  socket: DocumentSocket
  key: string
  /**
   * The update id the answer names it by (FR-COLLAB-018), or null while the
   * module that computes it is still loading; it is computed from `update`
   * when an answer arrives.
   */
  id: string | null
  /** Its bytes: an ack moves them into the confirmed state (FR-SYNC-037). */
  update: Uint8Array
  /** Sent in chunks: a transfer that may break off unnamed. */
  chunked: boolean
}

/** A document being rolled back to the server's state (FR-SYNC-037). */
interface Rollback {
  /** The refused update: it and every later one are discarded. */
  floor: string
  /** The server's fresh state arrived and is being installed. */
  installing: boolean
  /** Updates that arrived meanwhile, applied once it is. */
  frames: Uint8Array[]
}

/**
 * What became of a local update handed to the hub: sent; held on this
 * device while a queued creation waits (FR-SYNC-011); or not sent because
 * the server cannot take it now.
 */
type UpdateSend = 'sent' | 'held' | 'offline' | 'refused'

/** A Yjs document holding `state`. */
function documentFrom(state: Uint8Array): Y.Doc {
  const document = new Y.Doc()
  Y.applyUpdate(document, state, 'hub')
  return document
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
  /**
   * FR-SYNC-037: next to each live replica, the document as the server
   * stored it, as far as this tab knows: the state a subscription installed,
   * every update the server relayed since, and every update of this tab the
   * server acknowledged. A final refusal rebuilds the replica from it at once.
   */
  private readonly confirmed = new Map<string, Y.Doc>()
  /**
   * FR-SYNC-037: the updates of each document this tab knows to be stored
   * on the device and not answered yet, by key: what a rollback keeps on top
   * of the confirmed state when it is older than the refused update.
   */
  private readonly unacked = new Map<string, Map<string, Uint8Array>>()
  /**
   * FR-SYNC-043: documents whose stored updates a subscriber of this tab
   * read, so every older update of theirs is in `unacked`. A document let go
   * is read again by its next subscription.
   */
  private readonly recordsRead = new Set<string>()
  /** Documents whose stored updates are being read for a held update. */
  private readonly readingRecords = new Set<string>()
  private readonly sectionValues = new Map<
    string,
    Map<string, { present: boolean; value: unknown }>
  >()
  private readonly localSectionEpoch = new Map<string, number>()
  /**
   * FR-COLLAB-018: the updates sent on this connection that await their
   * answer, per document, in the order they were sent. An answer settles
   * the one its update id names. A connection that closes forgets them;
   * their records are sent again, with the same ids (FR-SYNC-035).
   */
  private readonly acks = new Map<string, AckEntry[]>()
  /** Answers waiting, in order, for the module that computes update ids. */
  private answersWaiting: Promise<void> | null = null
  /** In-flight updates a rollback discarded: their answer only settles them. */
  private readonly discardedInFlight = new Set<string>()
  private readonly rollbacks = new Map<string, Rollback>()
  /** FR-SYNC-036: a replay of the document's records after a retryable refusal. */
  private readonly retries = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | null; delay: number }
  >()
  /** Subscriptions the hub opened itself to rebuild a document (FR-SYNC-037). */
  private readonly internal = new Map<
    string,
    { socket: DocumentSocket; timer: ReturnType<typeof setTimeout> }
  >()
  /** FR-SYNC-039: a section projection from the replica is under way. */
  private readonly projecting = new Map<string, { again: boolean }>()
  /** Sockets the hub opened itself; they never keep the transport open. */
  private readonly owned = new Set<DocumentSocket>()
  /**
   * FR-SYNC-037: documents another tab rolled back while none of their
   * subscriptions was open here; nothing is written to them until a state
   * of theirs is installed.
   */
  private readonly awaitingReset = new Set<string>()
  /** FR-SYNC-035: the replay of documents nobody holds, while it runs. */
  private deviceReplay: Promise<void> | null = null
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
    (relations: AccessRelation[]) => void
  >()
  private readonly localUpdates: BroadcastChannel | null =
    typeof BroadcastChannel === 'undefined'
      ? null
      : new BroadcastChannel('planrs-local-updates')

  constructor() {
    if (this.localUpdates) {
      this.localUpdates.onmessage = (event) => {
        const data = event.data as {
          documentId?: unknown
          update?: unknown
          key?: unknown
          rollback?: unknown
          acked?: unknown
        } | null
        if (!data || typeof data.documentId !== 'string') return
        if (typeof data.rollback === 'string') {
          void this.applyPeerRollback(data.documentId, data.rollback)
          return
        }
        // Another tab's update was stored: it is no longer one to keep on
        // top of the confirmed state here.
        if (typeof data.acked === 'string') {
          this.forgetUnacked(data.documentId, [data.acked])
          return
        }
        // A typed array from another realm is not `instanceof` this one's.
        const update = ArrayBuffer.isView(data.update)
          ? new Uint8Array(
              data.update.buffer,
              data.update.byteOffset,
              data.update.byteLength,
            )
          : data.update instanceof ArrayBuffer
            ? new Uint8Array(data.update)
            : null
        if (!update) return
        void this.applyPeerUpdate(
          data.documentId,
          update,
          typeof data.key === 'string' ? data.key : null,
        )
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

  /**
   * Whether anything outside the hub needs the transport. Subscriptions the
   * hub opened itself (to rebuild or to replay a document) do not keep it
   * open; they end with it.
   */
  private hasSubscribers(): boolean {
    for (const group of this.groups.values()) {
      for (const socket of group.sockets) {
        if (!this.owned.has(socket)) return true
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
    socket: DocumentSocket,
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
          !this.rollbacks.has(documentId)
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
      if (!this.rollbacks.has(documentId)) this.replay(group, socket)
      if (group.serverSubscribed) socket.hubAdoptSubscription()
    }
  }

  unsubscribe(
    socket: DocumentSocket,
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
      this.rollbacks.delete(documentId)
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
    socket: DocumentSocket,
    documentId: string,
    update: Uint8Array,
    key: string,
  ): UpdateSend {
    if (addsNothing(update)) return 'held'
    if (this.refuseOversize(documentId, update, key)) return 'refused'
    // Kept pending locally; replayed once the creation has been.
    if (isUnsyncedDocument(documentId)) return 'offline'
    // FR-SYNC-011: no content goes before a document it may name. Kept
    // pending, and replayed once every queued creation has been.
    if (hasQueuedCreations()) return 'held'
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.markOffline()
      return 'offline'
    }
    // FR-SYNC-043: the server stores an update only after the ones it was
    // made next to, so it goes after every older unanswered update of its
    // document. Held, and sent oldest first by the document's next replay,
    // while the device's stored updates are unread, while a refused one
    // waits to be sent again, or while stored updates may not be sent.
    if (!this.recordsRead.has(documentId)) {
      // No replay may be on its way (a rollback can take the place of the
      // state that would have started one): read them now, and send.
      this.readRecords(socket, documentId)
      return 'held'
    }
    const older = this.unsent(documentId).filter(
      ([candidate]) => candidate.localeCompare(key) < 0,
    )
    if (older.length > 0) {
      if (!replayEnabled || this.retries.get(documentId)?.timer) return 'held'
      for (const [olderKey, olderUpdate] of older) {
        // A refused one is rolled back with every later update, this one too.
        const sent = this.transmit(socket, documentId, olderUpdate, olderKey)
        if (sent !== 'sent') return sent
      }
    }
    return this.transmit(socket, documentId, update, key)
  }

  /**
   * FR-SYNC-043: read the device's stored updates of the document, once at
   * a time, and send what is unanswered, oldest first.
   */
  private readRecords(socket: DocumentSocket, documentId: string): void {
    if (this.readingRecords.has(documentId)) return
    this.readingRecords.add(documentId)
    void socket
      .hubReplayHeld()
      .catch(() => undefined)
      .finally(() => this.readingRecords.delete(documentId))
  }

  /**
   * FR-SYNC-043: a replay sends the document's unanswered updates not sent
   * on this connection, oldest first, whether a subscriber read their
   * records or they are still being stored; it stops at one that cannot go.
   */
  sendUnanswered(socket: DocumentSocket, documentId: string): void {
    for (const [key, update] of this.unsent(documentId)) {
      if (this.transmit(socket, documentId, update, key) !== 'sent') return
    }
  }

  /** Whether the document has an unanswered update not sent on this connection. */
  hasUnsent(documentId: string): boolean {
    return this.unsent(documentId).length > 0
  }

  /**
   * The document's unanswered updates that do not await their answer on
   * this connection, oldest first (FR-SYNC-043).
   */
  private unsent(documentId: string): Array<[string, Uint8Array]> {
    const known = this.unacked.get(documentId)
    if (!known) return []
    const inFlight = new Set(
      (this.acks.get(documentId) ?? []).map((entry) => entry.key),
    )
    return [...known]
      .filter(([key, update]) => !addsNothing(update) && !inFlight.has(key))
      .toSorted(([left], [right]) => left.localeCompare(right))
  }

  /**
   * FR-COLLAB-018: the server would refuse it finally; it is refused here,
   * without sending it, and rolled back like any final refusal.
   */
  private refuseOversize(
    documentId: string,
    update: Uint8Array,
    key: string,
  ): boolean {
    if (update.length <= MAX_UPDATE_SIZE) return false
    void this.rollback(
      documentId,
      key,
      `This change is larger than the ${MAX_UPDATE_SIZE / (1024 * 1024)} MiB a document update may be`,
    )
    return true
  }

  /** Send one update the caller found may go now, and await its answer. */
  private transmit(
    socket: DocumentSocket,
    documentId: string,
    update: Uint8Array,
    key: string,
  ): 'sent' | 'offline' | 'refused' {
    if (this.refuseOversize(documentId, update, key)) return 'refused'
    try {
      // Keep a live replica in step; never start one from a lone update.
      const replica = this.replica.get(documentId)
      if (replica) Y.applyUpdate(replica, update, 'hub')
      this.sendBinary(documentId, update)
      const id = isWasmLoaded() ? computeUpdateId(update) : null
      const list = this.acks.get(documentId) ?? []
      list.push({
        socket,
        key,
        id,
        update,
        chunked: update.length > CHUNK_SIZE,
      })
      this.acks.set(documentId, list)
      return 'sent'
    } catch {
      this.markOffline()
      return 'offline'
    }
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

  /**
   * A subscriber installed a state of the document from the server: a
   * rollback another tab made of it is over (FR-SYNC-037).
   */
  stateInstalled(documentId: string): void {
    this.awaitingReset.delete(documentId)
  }

  /**
   * FR-SYNC-037: whether a local update to the document would be discarded:
   * this tab is rolling it back, or another tab did and no state of it has
   * been installed here since.
   */
  discardsWrites(documentId: string): boolean {
    return this.rollbacks.has(documentId) || this.awaitingReset.has(documentId)
  }

  /** The replica of a document goes, and the copies kept next to it. */
  private dropReplica(documentId: string): void {
    this.replica.delete(documentId)
    this.confirmed.delete(documentId)
    this.forgetRecords(documentId)
  }

  /**
   * FR-SYNC-043: a subscriber read the device's stored updates of the
   * document and noted them: every older update of it is known.
   */
  noteRecordsRead(documentId: string): void {
    this.recordsRead.add(documentId)
  }

  /** The unanswered updates of the document go; its records are read again. */
  private forgetRecords(documentId: string): void {
    this.unacked.delete(documentId)
    this.recordsRead.delete(documentId)
  }

  /**
   * FR-SYNC-037: updates of the document stored on the device that await
   * an answer, as this tab writes or reads them.
   */
  noteUnacked(
    documentId: string,
    updates: ReadonlyArray<{ key: string; update: Uint8Array }>,
  ): void {
    if (updates.length === 0) return
    const known = this.unacked.get(documentId) ?? new Map<string, Uint8Array>()
    for (const { key, update } of updates) known.set(key, update)
    this.unacked.set(documentId, known)
  }

  private forgetUnacked(documentId: string, keys: Iterable<string>): void {
    const known = this.unacked.get(documentId)
    if (!known) return
    for (const key of keys) known.delete(key)
    if (known.size === 0) this.unacked.delete(documentId)
  }

  /** Whether the update stored under `key` was sent and awaits its answer. */
  isInFlight(documentId: string, key: string): boolean {
    return (this.acks.get(documentId) ?? []).some((entry) => entry.key === key)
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
      for (const socket of group.sockets)
        replays.push(socket.hubReplayPending())
    }
    // FR-SYNC-035: and, in the background, what was held for documents no
    // view holds.
    void this.replayDeviceUpdates()
    return Promise.allSettled(replays).then(() => undefined)
  }

  /**
   * FR-SYNC-035: send the updates waiting on this device for documents no
   * stream or document subscription of this tab holds, through a
   * subscription of the hub's own for each, a few at a time. Not before the
   * owner is confirmed (FR-SESSION-020), after the session ended
   * (FR-SESSION-011), offline, or while a creation is queued (FR-SYNC-011);
   * never for a document the server does not know yet, or one whose
   * rollback waits for its state.
   */
  replayDeviceUpdates(): Promise<void> {
    if (this.deviceReplay) return this.deviceReplay
    const run = this.runDeviceReplay().finally(() => {
      this.deviceReplay = null
    })
    this.deviceReplay = run
    return run
  }

  private canReplayDevice(): boolean {
    return (
      replayEnabled &&
      !this.sessionEnded &&
      !this.offlineKnown &&
      this.ws?.readyState === WebSocket.OPEN &&
      !hasQueuedCreations()
    )
  }

  private async runDeviceReplay(): Promise<void> {
    if (!this.canReplayDevice()) return
    let ids: string[]
    try {
      ids = await pendingDocumentIds()
    } catch {
      return
    }
    const queue = ids.filter((id) => !this.hasBinaryGroup(id))
    const worker = async (): Promise<void> => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        if (!this.canReplayDevice()) return
        if (this.hasBinaryGroup(id) || isUnsyncedDocument(id)) continue
        // Rolled back elsewhere or in an earlier session: its subscription
        // installs the server's state in place of the dropped copy, clears
        // the marker, and sends what remains (FR-SYNC-037).
        if (this.rollbacks.has(id)) continue
        await this.syncDocument(id)
      }
    }
    await Promise.all(Array.from({ length: DEVICE_REPLAY_CONCURRENCY }, worker))
  }

  /**
   * Hold a subscription to the document until its pending updates are sent
   * and answered, or a few seconds passed; they go on the state's arrival.
   */
  async syncDocument(id: string): Promise<void> {
    const documentId = tryDocumentId(id)
    if (!documentId) return
    if ((await readPendingUpdates(id)).length === 0) return
    const socket = new DocumentSocket(documentId, { kind: 'stream' }, {})
    this.owned.add(socket)
    socket.connect()
    try {
      await socket.waitForInitial(15_000)
      if (!(await socket.replayPendingWhenSubscribed())) return
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if ((await readPendingUpdates(id)).length === 0) return
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    } catch {
      // Not available now: tried again on the next replay.
    } finally {
      this.owned.delete(socket)
      socket.close()
    }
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
    source: DocumentSocket,
    documentId: string,
    update: Uint8Array,
    cached: Promise<Uint8Array | null>,
  ): void {
    this.fanOutUpdate(documentId, update, cached, source)
  }

  /**
   * Send a local update no server echo will bring to the other tabs, so
   * offline edits converge across windows.
   */
  broadcastToPeers(documentId: string, update: Uint8Array, key: string): void {
    this.localUpdates?.postMessage({ documentId, update, key })
  }

  /**
   * Another tab's local update, not sent: shown here too. It is that tab's
   * unanswered update, so a rollback here keeps it when it is older than the
   * refused one (FR-SYNC-037).
   */
  private async applyPeerUpdate(
    documentId: string,
    update: Uint8Array,
    key: string | null,
  ): Promise<void> {
    if (key) this.noteUnacked(documentId, [{ key, update }])
    let state: Uint8Array | null
    try {
      state = await cacheDocumentUpdate(documentId, update)
    } catch {
      return
    }
    this.fanOutUpdate(documentId, update, Promise.resolve(state), null)
  }

  private fanOutUpdate(
    documentId: string,
    update: Uint8Array,
    cached: Promise<Uint8Array | null>,
    source: DocumentSocket | null,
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
    source: DocumentSocket | null,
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
    source: DocumentSocket | null,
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
      this.reconnectDelay = RECONNECT_BASE_MS
      // FR-SYNC-035: nothing was sent on this connection yet, so every record
      // goes again when its document's state arrives, whatever an earlier
      // connection replayed.
      this.forgetInFlight()
      pendingFlushUntil.clear()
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
      this.forgetInFlight()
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
      if (event.code === WIRE_MISMATCH_CLOSE_CODE) {
        // FR-WS-003: this build cannot talk to the server; reconnecting
        // would be refused again.
        this.wireMismatch = true
        this.clearReconnect()
        this.forEachSocket((socket) =>
          socket.hubStatus('closed', WIRE_MISMATCH_DETAIL),
        )
        this.markOffline(WIRE_MISMATCH_DETAIL)
        reloadForWireMismatch()
        return
      }
      const detail = event.reason || `code ${event.code}`
      this.forEachSocket((socket) => socket.hubStatus('closed', detail))
      this.markOffline(detail)
      this.scheduleReconnect()
    }
  }

  /**
   * FR-COLLAB-018, FR-SYNC-035: answers belong to the connection the updates
   * were sent on. When it ends, what still awaited an answer stays in the
   * pending queue and is sent again on the next subscription; an update a
   * rollback discarded meanwhile will never be answered, so it is refused.
   */
  private forgetInFlight(): void {
    for (const group of this.groups.values()) group.unanswered = 0
    this.acks.clear()
    for (const key of this.discardedInFlight) settleOutcome(key, 'refused')
    this.discardedInFlight.clear()
  }

  private closeSocket(): void {
    this.clearReconnect()
    const ws = this.ws
    this.ws = null
    this.connecting = false
    this.forgetInFlight()
    // What the hub opened itself ends with the transport.
    const owned = [...this.owned]
    this.owned.clear()
    for (const entry of this.internal.values()) clearTimeout(entry.timer)
    this.internal.clear()
    for (const socket of owned) socket.close()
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
      state_vector: this.heldStateVector(group),
    })
    group.serverSubscribed = true
    group.unanswered += 1
  }

  /**
   * FR-COLLAB-023: what this tab holds of the document as the server stored
   * it, so the server sends only the rest: the confirmed copy's state
   * vector. Empty for a `sections` group, without a confirmed copy, and for
   * a document being rolled back, whose next state replaces what it holds.
   */
  private heldStateVector(group: HubGroup): Uint8Array {
    if (group.mode.kind === 'sections') return NO_STATE_VECTOR
    if (this.discardsWrites(group.documentId)) return NO_STATE_VECTOR
    const confirmed = this.confirmed.get(group.documentId)
    return confirmed ? Y.encodeStateVector(confirmed) : NO_STATE_VECTOR
  }

  /**
   * FR-COLLAB-023: the document's whole state from a state that holds only
   * what the subscription's state vector lacked: applied to the confirmed
   * copy, which is the whole state then. Null when there is no copy to
   * apply it to, or applying it leaves dependencies missing; such a copy
   * is dropped, so nothing of it is used.
   */
  private completeState(
    documentId: string,
    update: Uint8Array,
  ): Uint8Array | null {
    const confirmed = this.confirmed.get(documentId)
    if (!confirmed) return null
    Y.applyUpdate(confirmed, update, 'hub')
    if (
      confirmed.store.pendingStructs !== null ||
      confirmed.store.pendingDs !== null
    ) {
      this.confirmed.delete(documentId)
      return null
    }
    return Y.encodeStateAsUpdate(confirmed)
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
      const whole = this.completeState(documentId, update)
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
    // FR-SYNC-037: the state the rollback asked for is installed in place of
    // what the subscribers hold; updates that follow it wait until it is.
    const rollback = this.rollbacks.get(documentId)
    if (rollback?.installing) {
      for (const group of this.groups.ofDocument(documentId)) {
        if (group.documentId === documentId) group.stateDue = false
      }
      rollback.frames.push(update)
      return
    }
    if (rollback) {
      const due = [...this.groups.ofDocument(documentId)].filter(
        (group) =>
          group.documentId === documentId &&
          group.mode.kind !== 'sections' &&
          group.stateDue,
      )
      if (due.length > 0) {
        for (const group of due) group.stateDue = false
        rollback.installing = true
        void this.installRollback(documentId, update)
        return
      }
    }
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
    // FR-SYNC-037: what the server sends is what it stored. A
    // subscription's state starts the confirmed copy afresh; any other
    // frame is added to it.
    const isState = [...this.groups.ofDocument(documentId)].some(
      (group) =>
        group.documentId === documentId &&
        group.mode.kind !== 'sections' &&
        group.stateDue,
    )
    // Merged, never replaced: the confirmed copy holds only what the server
    // stored, and an ack may have added an update the state predates.
    const confirmed = this.confirmed.get(documentId)
    if (confirmed) {
      if (!inConfirmed) Y.applyUpdate(confirmed, update, 'hub')
    } else if (isState) this.confirmed.set(documentId, documentFrom(update))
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
        this.receiveAnswer(message)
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
      case 'access_changed':
        for (const handler of this.accessHandlers) {
          handler(message.relations)
        }
        break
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
            void this.refuseDocument(message.document_id, message.message)
          }
        }
        break
      }
    }
  }

  /**
   * FR-COLLAB-018: an answer is matched by the id it names. While the module
   * that computes ids is loading, answers wait for it, in the order they
   * came.
   */
  private receiveAnswer(
    message: UpdateAckMessage | UpdateRejectedMessage,
  ): void {
    if (!this.answersWaiting && isWasmLoaded()) {
      this.handleAnswer(message)
      return
    }
    const waiting = (this.answersWaiting ?? initWasm()).then(
      () => this.handleAnswer(message),
      () => undefined,
    )
    this.answersWaiting = waiting
    void waiting.finally(() => {
      if (this.answersWaiting === waiting) this.answersWaiting = null
    })
  }

  private handleAnswer(
    message: UpdateAckMessage | UpdateRejectedMessage,
  ): void {
    const documentId = message.document_id
    if (message.type === 'update_ack') {
      const entry = this.takeAnswered(documentId, message.update_id)
      // An update this connection does not await: answered already, or
      // sent on an earlier connection.
      if (!entry) return
      const discarded = this.discardedInFlight.delete(entry.key)
      // FR-SYNC-037: stored, so part of the confirmed state from now on.
      const confirmed = this.confirmed.get(documentId)
      if (confirmed) Y.applyUpdate(confirmed, entry.update, 'hub')
      this.forgetUnacked(documentId, [entry.key])
      // The other tabs keep it on top of their confirmed state no more.
      this.localUpdates?.postMessage({ documentId, acked: entry.key })
      // FR-SYNC-037: a rollback took it out of every view and off the
      // device, but the server stored it (it did not build on the refused
      // update). It is the server's now, and no echo brings it back to this
      // connection: shown and kept like an update the server relays.
      if (discarded) this.restoreStored(documentId, entry.update)
      // The ack is the durable answer: settled now, before any rollback
      // still finishing could take the update for a discarded one.
      settleOutcome(entry.key, 'stored')
      void removePendingUpdates(documentId, [entry.key]).catch(() => {
        // A record left behind is sent again on replay and answered again:
        // applying an update twice changes nothing.
      })
      // The document syncs again: a later retry starts from the first wait.
      const retry = this.retries.get(documentId)
      if (retry && !retry.timer) this.retries.delete(documentId)
      return
    }
    if (message.update_id === null) {
      // No complete update reached the server. A final refusal of one (a
      // transfer over the size limit) settles the chunked update sent
      // first; any other break releases them to be sent again.
      if (message.retry) this.forgetBrokenTransfers(documentId)
      else this.refuseFirstTransfer(documentId, message.message)
      return
    }
    // The document's subscriptions stay open either way.
    const entry = this.takeAnswered(documentId, message.update_id)
    if (!entry) return
    // Already discarded by a rollback: nothing is left to keep or undo.
    if (this.discardedInFlight.delete(entry.key)) {
      settleOutcome(entry.key, 'refused')
      return
    }
    if (message.retry) {
      // FR-SYNC-036: kept, shown, and sent again later.
      this.scheduleRetry(documentId)
      return
    }
    void this.rollback(documentId, entry.key, message.message)
  }

  /**
   * The update of the document that awaits the answer naming `id`; the
   * first one sent, when several have the same id.
   */
  private takeAnswered(documentId: string, id: string): AckEntry | undefined {
    const list = this.acks.get(documentId)
    if (!list) return undefined
    for (const entry of list) {
      if (entry.id === null) entry.id = computeUpdateId(entry.update)
    }
    const index = list.findIndex((entry) => entry.id === id)
    if (index < 0) return undefined
    const [entry] = list.splice(index, 1)
    if (list.length === 0) this.acks.delete(documentId)
    return entry
  }

  /**
   * A chunked transfer of the document broke off, and the server could not
   * say which: no complete update reached it. The chunked updates awaiting
   * an answer are no longer in flight; their records stay and are sent
   * again (FR-SYNC-036).
   */
  private forgetBrokenTransfers(documentId: string): void {
    const list = this.acks.get(documentId)
    if (!list) return
    const kept = list.filter((entry) => !entry.chunked)
    for (const entry of list) {
      if (entry.chunked && this.discardedInFlight.delete(entry.key)) {
        settleOutcome(entry.key, 'refused')
      }
    }
    if (kept.length > 0) this.acks.set(documentId, kept)
    else this.acks.delete(documentId)
    this.scheduleRetry(documentId)
  }

  /**
   * A chunked transfer of the document was refused finally, unnamed: over
   * the size limit (FR-COLLAB-018). The first chunked update awaiting an
   * answer is the one; it is refused and rolled back.
   */
  private refuseFirstTransfer(documentId: string, message: string): void {
    const list = this.acks.get(documentId)
    const index = list?.findIndex((entry) => entry.chunked) ?? -1
    if (!list || index < 0) return
    const [entry] = list.splice(index, 1)
    if (list.length === 0) this.acks.delete(documentId)
    if (!entry) return
    if (this.discardedInFlight.delete(entry.key)) {
      settleOutcome(entry.key, 'refused')
      return
    }
    void this.rollback(documentId, entry.key, message)
  }

  /**
   * FR-SYNC-037: an update a rollback had discarded turned out stored: it
   * goes back into every view of the document and into the device's copy,
   * as an update the server relays would.
   */
  private restoreStored(documentId: string, update: Uint8Array): void {
    const cached = cacheDocumentUpdate(documentId, update).catch(() => null)
    this.fanOutUpdate(documentId, update, cached, null)
  }

  /**
   * FR-SYNC-036: send the document's records again later, even when the
   * connection stays up. The wait doubles while refusals keep coming.
   */
  private scheduleRetry(documentId: string): void {
    const existing = this.retries.get(documentId)
    if (existing?.timer) return
    const delay = existing
      ? Math.min(existing.delay * 2, RETRY_MAX_MS)
      : RETRY_BASE_MS
    const entry: {
      timer: ReturnType<typeof setTimeout> | null
      delay: number
    } = {
      timer: null,
      delay,
    }
    entry.timer = setTimeout(() => {
      entry.timer = null
      this.retryPending(documentId)
    }, delay)
    this.retries.set(documentId, entry)
  }

  private retryPending(documentId: string): void {
    // A reconnect, the owner's confirmation, or the end of the creation
    // queue sends the records anyway (FR-SYNC-011, FR-SESSION-020).
    if (!replayEnabled || this.offlineKnown) return
    if (this.ws?.readyState !== WebSocket.OPEN) return
    if (hasQueuedCreations() || isUnsyncedDocument(documentId)) return
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId || group.mode.kind === 'sections')
        continue
      if (!group.serverSubscribed) continue
      for (const socket of group.sockets) {
        if (!socket.canReplay()) continue
        pendingFlushUntil.delete(documentId)
        void socket.hubReplayPending()
        return
      }
    }
    // Nobody holds the document: its records go with its next subscription.
  }

  /**
   * FR-SYNC-037: the server will never store the update `key`. Discard it
   * and every later update of the document made on this device. With the
   * document's confirmed state at hand, every view is rebuilt from it at
   * once (`rollbackAtOnce`). Otherwise the device's copy is dropped behind a
   * durable marker, and the server is asked for the document's state to
   * rebuild every view from. A refusal of an update already discarded
   * changes nothing. Resolves once the records are discarded.
   */
  rollback(
    documentId: string,
    key: string,
    message: string,
    notify = true,
  ): Promise<string[]> {
    const existing = this.rollbacks.get(documentId)
    if (existing && key.localeCompare(existing.floor) >= 0) {
      return Promise.resolve(this.refuseDiscarded(documentId, [key]))
    }
    tellRolledBack(documentId)
    const confirmed = this.confirmed.get(documentId)
    if (!existing && confirmed && this.hasLiveReplica(documentId)) {
      return this.rollbackAtOnce(documentId, key, message, notify, confirmed)
    }
    if (existing) existing.floor = key
    else {
      this.rollbacks.set(documentId, {
        floor: key,
        installing: false,
        frames: [],
      })
    }
    this.forgetUnacked(
      documentId,
      [...(this.unacked.get(documentId)?.keys() ?? [])].filter(
        (candidate) => candidate.localeCompare(key) >= 0,
      ),
    )
    const refused = this.refuseDiscarded(documentId, [key])
    if (!existing) this.requestFreshState(documentId)
    return discardForRollback(documentId, key).then(
      (removed) => {
        refused.push(...this.refuseDiscarded(documentId, removed))
        refused.push(...this.refuseHeld(documentId, key))
        // FR-SYNC-037: the other tabs show the discarded edits too.
        this.localUpdates?.postMessage({ documentId, rollback: key })
        if (!existing && notify)
          this.notifyRefused(documentId, message, refused)
        return refused
      },
      () => refused,
    )
  }

  /**
   * FR-SYNC-037: undo a refused update in the frame its refusal arrives. The
   * replica becomes the confirmed state plus this tab's unanswered updates
   * older than the refused one, and every view of the document is reset to
   * it; nothing is asked of the server. On the device, one transaction
   * discards the refused and later records and stores the confirmed state
   * plus the records that remain as the device's copy.
   */
  private rollbackAtOnce(
    documentId: string,
    key: string,
    message: string,
    notify: boolean,
    confirmed: Y.Doc,
  ): Promise<string[]> {
    const known = this.unacked.get(documentId) ?? new Map<string, Uint8Array>()
    const later = [...known.keys()].filter(
      (candidate) => candidate.localeCompare(key) >= 0,
    )
    this.forgetUnacked(documentId, later)
    const kept = [
      ...(this.unacked.get(documentId) ?? new Map<string, Uint8Array>()),
    ].toSorted(([left], [right]) => left.localeCompare(right))
    const confirmedState = Y.encodeStateAsUpdate(confirmed)
    const rebuilt = documentFrom(confirmedState)
    for (const [, update] of kept) Y.applyUpdate(rebuilt, update, 'hub')
    // Before anything else can be written: what this tab made from the
    // refused update on is gone with it.
    const refused = [
      ...this.refuseDiscarded(documentId, [key, ...later]),
      ...this.refuseHeld(documentId, key),
    ]
    this.resetViews(documentId, rebuilt)
    return rollbackToConfirmed(documentId, key, confirmedState).then(
      ({ removed }) => {
        refused.push(...this.refuseDiscarded(documentId, removed))
        // FR-SYNC-037: the other tabs show the discarded edits too.
        this.localUpdates?.postMessage({ documentId, rollback: key })
        if (notify) this.notifyRefused(documentId, message, refused)
        this.replayRemaining(documentId)
        return refused
      },
      () => refused,
    )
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

  /** The updates that remain are still unanswered: send them again. */
  private replayRemaining(documentId: string): void {
    for (const group of this.groups.ofDocument(documentId)) {
      if (group.documentId !== documentId || group.mode.kind === 'sections')
        continue
      const socket = [...group.sockets].find((candidate) =>
        candidate.canReplay(),
      )
      if (!socket) continue
      pendingFlushUntil.delete(documentId)
      void socket.hubReplayPending()
      return
    }
  }

  private notifyRefused(
    documentId: string,
    message: string,
    keys: readonly string[],
  ): void {
    const event: UpdatesRefused = { documentId, message, keys: [...keys] }
    for (const listener of refusalListeners) listener(event)
  }

  /**
   * FR-SYNC-037: another tab rolled the document back from `floor`; its
   * records and the device's copy are gone already. This tab's views are
   * rebuilt from the server's state as well. Silently: the tab that got the
   * refusal tells the member.
   */
  private async applyPeerRollback(
    documentId: string,
    floor: string,
  ): Promise<void> {
    try {
      await noteRollback(documentId)
    } catch {
      return
    }
    tellRolledBack(documentId)
    this.refuseHeld(documentId, floor)
    this.forgetUnacked(
      documentId,
      [...(this.unacked.get(documentId)?.keys() ?? [])].filter(
        (candidate) => candidate.localeCompare(floor) >= 0,
      ),
    )
    if (this.groups.ofDocument(documentId).size === 0) {
      this.awaitingReset.add(documentId)
      return
    }
    const existing = this.rollbacks.get(documentId)
    if (existing) {
      if (floor.localeCompare(existing.floor) < 0) existing.floor = floor
      return
    }
    this.rollbacks.set(documentId, { floor, installing: false, frames: [] })
    this.requestFreshState(documentId)
  }

  /**
   * Settle discarded updates; one still awaiting its answer waits for it.
   * Returns the keys settled now.
   */
  private refuseDiscarded(
    documentId: string,
    keys: readonly string[],
  ): string[] {
    const settled: string[] = []
    for (const key of keys) {
      if (this.isInFlight(documentId, key)) this.discardedInFlight.add(key)
      else if (!settledOutcomes.has(key)) {
        settleOutcome(key, 'refused')
        settled.push(key)
      }
    }
    return settled
  }

  /**
   * Updates this tab made to the document from `floor` on that are gone
   * from the device without an answer: refused. Returns the keys settled.
   */
  private refuseHeld(documentId: string, floor: string): string[] {
    const keys: string[] = []
    for (const [key, document] of localKeys) {
      if (document === documentId && key.localeCompare(floor) >= 0)
        keys.push(key)
    }
    return this.refuseDiscarded(documentId, keys)
  }

  /**
   * Subscribe the document again: the server answers a repeated
   * subscription with the full state (FR-COLLAB-011). Without a stream or
   * document subscription, the hub opens one of its own for the state.
   */
  private requestFreshState(documentId: string): void {
    let binary: HubGroup | undefined
    for (const group of this.groups.ofDocument(documentId)) {
      if (
        group.documentId === documentId &&
        group.mode.kind !== 'sections' &&
        group.sockets.size > 0
      ) {
        binary = group
        if (group.serverSubscribed) break
      }
    }
    if (!binary) {
      this.openInternal(documentId)
      return
    }
    // A closed transport subscribes every group again when it opens.
    if (this.ws?.readyState === WebSocket.OPEN) this.sendSubscribe(binary)
  }

  /** Install the rebuilt state in place of what every subscriber holds. */
  private async installRollback(
    documentId: string,
    serverState: Uint8Array,
  ): Promise<void> {
    let state = serverState
    for (;;) {
      const rollback = this.rollbacks.get(documentId)
      if (!rollback) return
      const floor = rollback.floor
      try {
        state = (await rebuildDocumentState(documentId, serverState)).state
      } catch {
        // The server's state stands without the device's remaining updates.
      }
      // An earlier update was refused meanwhile: discard from it too.
      if (this.rollbacks.get(documentId)?.floor === floor) break
    }
    const rollback = this.rollbacks.get(documentId)
    if (!rollback) return
    this.rollbacks.delete(documentId)
    this.awaitingReset.delete(documentId)
    if (this.groups.ofDocument(documentId).size > 0) {
      // The server's state joins the confirmed copy. Merged, not replacing
      // it: an update acknowledged while the state was installed may be
      // newer than the state, and stays in the copy and in the views.
      let confirmed = this.confirmed.get(documentId)
      if (confirmed) Y.applyUpdate(confirmed, serverState, 'hub')
      else {
        confirmed = documentFrom(serverState)
        this.confirmed.set(documentId, confirmed)
      }
      const rebuilt = documentFrom(state)
      Y.applyUpdate(rebuilt, Y.encodeStateAsUpdate(confirmed), 'hub')
      this.resetViews(documentId, rebuilt)
      for (const frame of rollback.frames) this.deliverFrame(documentId, frame)
      this.replayRemaining(documentId)
    }
    this.closeInternal(documentId)
  }

  private openInternal(documentId: string): void {
    const existing = this.internal.get(documentId)
    if (existing) {
      clearTimeout(existing.timer)
      existing.timer = setTimeout(
        () => this.closeInternal(documentId),
        INTERNAL_SOCKET_MS,
      )
      return
    }
    const id = tryDocumentId(documentId)
    if (!id) return
    const socket = new DocumentSocket(id, { kind: 'stream' }, {})
    this.owned.add(socket)
    this.internal.set(documentId, {
      socket,
      timer: setTimeout(
        () => this.closeInternal(documentId),
        INTERNAL_SOCKET_MS,
      ),
    })
    socket.connect()
  }

  private closeInternal(documentId: string): void {
    const entry = this.internal.get(documentId)
    if (!entry) return
    this.internal.delete(documentId)
    clearTimeout(entry.timer)
    this.owned.delete(entry.socket)
    entry.socket.close()
  }

  /**
   * FR-SYNC-038: the server finally refused the creation of `id`. Every
   * update of this device that names it is discarded as finally refused,
   * with the rollback of its document. Resolves once they are discarded.
   */
  async discardUpdatesRequiring(
    id: string,
    message: string,
  ): Promise<string[]> {
    const dependent = await findPendingRequiring(id)
    const earliest = new Map<string, string>()
    for (const entry of dependent) {
      if (!earliest.has(entry.id)) earliest.set(entry.id, entry.key)
    }
    // The refused document's own updates go with it.
    const own = await discardPendingFrom(id, ROLLBACK_ALL)
    this.forgetRecords(id)
    const refused = [
      ...this.refuseDiscarded(id, own),
      ...this.refuseHeld(id, ROLLBACK_ALL),
    ]
    // One notice tells the member, naming the refused document; the
    // rollbacks it causes are not told one by one.
    const rolledBack = await Promise.all(
      [...earliest].map(([documentId, key]) =>
        this.rollback(documentId, key, message, false),
      ),
    )
    return [...refused, ...rolledBack.flat()]
  }

  /**
   * FR-SYNC-037: the server finally refused the document's subscription
   * (gone, in the trash, or no longer readable): every pending update of
   * it is finally refused. The member is told once, when there were some.
   */
  private async refuseDocument(
    documentId: string,
    message: string,
  ): Promise<void> {
    let removed: string[]
    try {
      if ((await readPendingUpdates(documentId)).length === 0) return
      // Its copy goes too, behind the marker: should the document come back,
      // it is taken as the server has it.
      removed = await discardForRollback(documentId, ROLLBACK_ALL)
    } catch {
      return
    }
    this.forgetRecords(documentId)
    const refused = [
      ...this.refuseDiscarded(documentId, removed),
      ...this.refuseHeld(documentId, ROLLBACK_ALL),
    ]
    this.localUpdates?.postMessage({ documentId, rollback: ROLLBACK_ALL })
    if (removed.length === 0) return
    this.notifyRefused(documentId, message, refused)
  }

  private dropDocument(documentId: string): void {
    for (const group of [...this.groups.ofDocument(documentId)]) {
      this.groups.delete(group.key)
      for (const socket of group.sockets) socket.hubFatal()
    }
    this.assemblers.delete(documentId)
    this.dropReplica(documentId)
    this.sectionValues.delete(documentId)
    this.rollbacks.delete(documentId)
    const internal = this.internal.get(documentId)
    if (internal) {
      clearTimeout(internal.timer)
      this.internal.delete(documentId)
      this.owned.delete(internal.socket)
    }
    // The answers to the updates already sent still arrive, naming them.
    if (this.groups.size === 0) this.closeSocket()
  }

  private socketsForDocument(documentId: string): DocumentSocket[] {
    const sockets = new Set<DocumentSocket>()
    for (const group of this.groups.ofDocument(documentId)) {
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
  /** Server frames, and local updates of this tab, that wait for the state. */
  private framesDuringInitial: Array<{ update: Uint8Array; local: boolean }> =
    []
  /** Bumped by a reset, so a state still being installed is dropped. */
  private resetGeneration = 0
  /** The hub dropped the document (`hubFatal`): nothing more is written. */
  private dropped = false
  /**
   * Whether the state this subscriber holds came from the server (or the
   * hub's replica of it), rather than from the device's cache.
   */
  private stateFromServer = false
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

  send(command: DocumentCommand): void {
    if (!this.subscribed) {
      throw new Error('Subscription is not ready')
    }
    hub.sendCommand(this.documentId, command)
  }

  sendAwareness(update: Uint8Array): void {
    if (!this.subscribed) return
    hub.sendAwareness(this.documentId, update)
  }

  requestAwareness(): void {
    if (!this.subscribed) return
    hub.requestAwareness(this.documentId)
  }

  /**
   * Store a local update in the pending queue, show it to the tab's other
   * subscribers of the document at once (FR-SYNC-039), and send it, or hold
   * it while a creation waits (FR-SYNC-011). `requires` names documents made
   * on this device that the update refers to (FR-SYNC-038). Returns the key
   * of the stored record, whose fate `updateOutcome` tells, or null when
   * nothing was stored.
   */
  sendUpdate(
    update: Uint8Array,
    options: { requires?: readonly string[] } = {},
  ): string | null {
    // Empty, or read-only: nothing to store.
    if (addsNothing(update)) return null
    if (this.handlers.canWrite && !this.handlers.canWrite()) return null
    // The server dropped the document: nothing written now can be stored.
    if (this.dropped) return null
    // FR-SYNC-037: an edit made while the document is being rebuilt from
    // the server is discarded with the refused one (DR-0051).
    if (hub.discardsWrites(this.documentId)) return null
    const key = newUpdateKey()
    localKeys.set(key, this.documentId)
    const requires = options.requires?.filter((id) => id !== this.documentId)
    const cached: Promise<Uint8Array | null> = cacheLocalUpdate(
      this.documentId,
      key,
      update,
      requires,
    ).catch(() => null)
    hub.noteUnacked(this.documentId, [{ key, update }])
    hub.localUpdate(this, this.documentId, update, cached)
    const sent = hub.sendUpdate(this, this.documentId, update, key)
    // Too large to be stored ever: refused and rolled back already.
    if (sent === 'refused') return key
    if (sent !== 'sent') {
      // Held while a creation waits (FR-SYNC-011) is not offline.
      if (sent === 'offline') this.handlers.onStatus?.('offline')
      // No server echo will bring it to the other tabs.
      void cached.then((state) => {
        if (state) hub.broadcastToPeers(this.documentId, update, key)
      })
    }
    return key
  }

  /** Whether this socket can consume incremental local updates. */
  hasInitialState(): boolean {
    return this.initialBytes !== null && !this.awaitingResync
  }

  /** Whether this socket may send its document's pending records now. */
  canReplay(): boolean {
    return (
      !this.closedByUser &&
      this.mode.kind !== 'sections' &&
      this.subscribed &&
      this.hasInitialState()
    )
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
          this.initialWaiters = this.initialWaiters.filter(
            (item) => item !== waiter,
          )
          resolve(bytes)
        },
        reject: (error) => {
          clearTimeout(waiter.timer)
          this.initialWaiters = this.initialWaiters.filter(
            (item) => item !== waiter,
          )
          reject(error)
        },
        timer: setTimeout(() => {
          this.initialWaiters = this.initialWaiters.filter(
            (item) => item !== waiter,
          )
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
          return snapshotFromState(bytes, this.documentId)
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
          (this.sectionWaiters.get(section) ?? []).filter(
            (item) => item !== waiter,
          ),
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
    this.dropped = true
    this.closedByUser = true
    this.clearGrace()
    this.failWaiters(new Error(DOCUMENT_UNAVAILABLE))
    this.handlers.onStatus?.('closed', DOCUMENT_UNAVAILABLE)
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
    // A subscriber that has a state from the server takes another as an
    // update on top of it. One that shows the device's copy takes the
    // server's state as a resync: merged with the pending updates, which it
    // then sends (FR-SYNC-035), as a reconnect does.
    if (
      this.installingInitial ||
      (this.hasInitialState() && this.stateFromServer)
    ) {
      this.hubBinary(this.documentId, state)
      return
    }
    this.awaitingResync = false
    this.installingInitial = true
    void this.handleServerInitial(state).finally(() => {
      this.installingInitial = false
      for (const frame of this.framesDuringInitial.splice(0)) {
        if (frame.local) this.hubLocalUpdate(frame.update)
        else this.hubBinary(this.documentId, frame.update)
      }
    })
  }

  /**
   * FR-SYNC-039: an update made in this tab through another socket of the
   * document. Unlike a server frame it has no `document_event` of its own,
   * and the device's copy holds it already.
   */
  hubLocalUpdate(update: Uint8Array): void {
    if (this.closedByUser || this.mode.kind === 'sections') return
    if (this.installingInitial) {
      this.framesDuringInitial.push({ update, local: true })
      return
    }
    // The state this subscriber waits for holds it: it is in the pending
    // queue, which that state is merged with.
    if (!this.hasInitialState()) return
    this.handlers.onUpdate?.(update, null)
  }

  /**
   * FR-SYNC-037: the document was rolled back to `state`, the server's state
   * plus the device's remaining updates. It replaces what this subscriber
   * holds instead of being merged into it.
   */
  hubReset(state: Uint8Array): void {
    if (this.closedByUser) return
    this.resetGeneration += 1
    this.framesDuringInitial = []
    // Announced updates of the discarded state will not come as frames.
    this.pendingEvents = []
    this.awaitingResync = false
    const first = this.initialBytes === null
    this.initialBytes = state
    this.stateFromServer = true
    if (this.mode.kind === 'sections') {
      void this.emitSectionSnapshot(state).catch(() => undefined)
      return
    }
    if (first) this.handlers.onInitial?.(state)
    else if (this.handlers.onReset) this.handlers.onReset(state)
    // A subscriber that can only merge keeps the discarded edits.
    else this.handlers.onUpdate?.(state, null)
    for (const waiter of this.initialWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve(state)
    }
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
      this.framesDuringInitial.push({ update, local: false })
      return
    }
    // FR-COLLAB-016: an update is not a state. Until this subscriber has
    // one there is nothing to apply it to, and the state it is waiting for
    // holds it already.
    if (!this.hasInitialState()) return
    const event = this.pendingEvents.shift() ?? null
    this.handlers.onUpdate?.(update, event)
    void cacheDocumentUpdate(this.documentId, update).catch(() => {
      // The cached copy catches up from the next state the server sends.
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

  hubAwareness(update: Uint8Array): void {
    if (this.closedByUser) return
    try {
      this.handlers.onAwareness?.(update)
    } catch {
      // An awareness update that cannot be applied is presence lost, not
      // document content.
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
      this.stateFromServer = false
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
    const generation = this.resetGeneration
    let state = serverState
    let pending: PendingUpdate[] = []
    let reset = false
    try {
      const cached = await cacheDocumentInitial(this.documentId, serverState)
      state = cached.state
      pending = cached.pending
      // FR-SYNC-037: a rollback left the document without a copy, maybe in
      // an earlier session: this state replaces, and is not merged into.
      reset = cached.reset
      if (reset) hub.rebuiltFromMarker(this.documentId, state)
      hub.stateInstalled(this.documentId)
      // FR-SYNC-037: what a rollback keeps on top of the confirmed state.
      hub.noteUnacked(this.documentId, pending)
    } catch {
      // Without the device copy, the server's state is installed as it is.
    }
    // A rollback replaced the state meanwhile (FR-SYNC-037).
    if (generation !== this.resetGeneration) return
    // FR-SYNC-039: the hub's replica holds this device's unanswered edits too.
    if (!reset) hub.mergeLocalState(this.documentId, state)
    this.initialBytes = state
    this.stateFromServer = true
    if (!this.subscribed) {
      this.subscribed = true
      this.handlers.onSubscribed?.(
        this.mode.kind === 'sections' ? 'sections' : this.mode.kind,
      )
    }
    if (resync && reset && this.handlers.onReset) {
      this.pendingEvents = []
      this.handlers.onReset(state)
    } else if (resync) {
      this.handlers.onUpdate?.(state, null)
    } else {
      this.handlers.onInitial?.(state)
    }
    // Installed: what waited for it applies now, so a subscriber told it
    // has the state takes the next update at once (FR-SYNC-039).
    this.installingInitial = false
    for (const frame of this.framesDuringInitial.splice(0)) {
      if (frame.local) this.hubLocalUpdate(frame.update)
      else this.hubBinary(this.documentId, frame.update)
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
    const snapshot = await snapshotFromState(state, this.documentId)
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

  /**
   * FR-SYNC-043: an update of this document waits for the device's stored
   * ones to be read. Read them and send what is unanswered, oldest first.
   */
  async hubReplayHeld(): Promise<void> {
    if (this.closedByUser || this.mode.kind === 'sections') return
    const all = await readPendingUpdates(this.documentId)
    if (this.closedByUser) return
    // Nothing of this document was replayed since its records were let go.
    pendingFlushUntil.delete(this.documentId)
    this.sendPending(all)
  }

  private sendPending(all: PendingUpdate[]): void {
    if (this.mode.kind !== 'sections') {
      hub.noteUnacked(this.documentId, all)
      hub.noteRecordsRead(this.documentId)
    }
    // One send per update and connection: an update awaiting its answer is
    // not sent again before that answer (FR-COLLAB-018). What the hub knows
    // goes, oldest first: an update made while the records were read, or
    // whose record is still being stored, too (FR-SYNC-043).
    if (!hub.hasUnsent(this.documentId) || !replayEnabled) return
    // Only a subscription that can carry writes replays them. Whether this
    // device still may write is the server's call, not this view's: an
    // update held through a loss of write access is sent anyway and settled
    // by its answer (FR-SYNC-035, FR-SYNC-037); skipping it would keep it on
    // the device, and on screen, forever.
    if (this.mode.kind === 'sections') return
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
    hub.sendUnanswered(this, this.documentId)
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

export function markTransportOffline(): void {
  hub.markTransportOffline()
}

/** Tell the transport that app-level connectivity has returned. */
export function markTransportOnline(): void {
  hub.markTransportOnline()
}
