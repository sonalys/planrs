import * as Y from 'yjs'
import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import type { AccessRelation } from '@/lib/models/types'
import { CHUNK_SIZE, MAX_UPDATE_SIZE } from './chunks'
import {
  cacheDocumentUpdate,
  discardForRollback,
  discardPendingFrom,
  DOCUMENT_MUTATIONS_STORAGE_KEY,
  findPendingRequiring,
  hasQueuedCreations,
  isUnsyncedDocument,
  noteRollback,
  pendingDocumentIds,
  readPendingUpdates,
  rebuildDocumentState,
  removePendingUpdates,
  ROLLBACK_ALL,
  rollbackToConfirmed,
} from './offline'
import { initWasm, isWasmLoaded, updateId as computeUpdateId } from './wasm'
import type {
  ClientMessage,
  DocumentEventMessage,
  SectionEventMessage,
  SectionMessage,
  SubscribedMessage,
  SubscriptionMode,
  UpdateAckMessage,
  UpdateRejectedMessage,
} from './wire'

export type {
  DocumentEventMessage,
  SectionEventMessage,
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

/** Internal contract between `DocumentHub` and `DocumentSocket`. */
export interface HubSocket {
  connect(): void
  close(): void
  canReplay(): boolean
  waitForInitial(timeoutMs?: number): Promise<Uint8Array>
  replayPendingWhenSubscribed(timeoutMs?: number): Promise<boolean>
  hubStatus(status: SocketStatus, detail?: string): void
  hubStartGraceTimer(): void
  hubOffline(): void
  hubFatal(): void
  hubSubscribed(message: SubscribedMessage): void
  hubAdoptSubscription(): void
  hubPreparingResync(): void
  hubState(state: Uint8Array): void
  hubLocalUpdate(update: Uint8Array): void
  hubReset(state: Uint8Array): void
  hubBinary(documentId: string, update: Uint8Array): void
  hubDocumentEvent(message: DocumentEventMessage): void
  hubSectionEvent(message: SectionEventMessage): void
  hubSection(message: SectionMessage): void
  hubAwareness(update: Uint8Array): void
  hubAwarenessRequest(): void
  hubError(message: string): void
  hubReplayPending(): Promise<void>
  hubReplayHeld(): Promise<void>
}

export interface HubGroup {
  key: string
  documentId: string
  mode: SubscriptionMode
  sockets: Set<HubSocket>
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

/**
 * What became of a local update handed to the hub: sent; held on this
 * device while a queued creation waits (FR-SYNC-011); or not sent because
 * the server cannot take it now.
 */
export type UpdateSend = 'sent' | 'held' | 'offline' | 'refused'

/** Transport callbacks used by `SocketReplayController`. */
export interface ReplayHost {
  isOpen(): boolean
  isOffline(): boolean
  isSessionEnded(): boolean
  markOffline(detail?: string): void
  sendBinary(documentId: string, update: Uint8Array): void
  sendSubscribe(group: HubGroup): void
  applyReplicaIfPresent(documentId: string, update: Uint8Array): void
  hasLiveReplica(documentId: string): boolean
  hasBinaryGroup(documentId: string): boolean
  groupsOfDocument(documentId: string): ReadonlySet<HubGroup>
  allGroups(): IterableIterator<HubGroup>
  resetViews(documentId: string, document: Y.Doc): void
  deliverFrame(
    documentId: string,
    update: Uint8Array,
    inConfirmed?: boolean,
  ): void
  fanOutUpdate(
    documentId: string,
    update: Uint8Array,
    cached: Promise<Uint8Array | null>,
    source: HubSocket | null,
  ): void
  createInternalSocket(documentId: DocumentId): HubSocket
}

/** Avoid replaying the same pending queue from several sockets at once. */
const pendingFlushUntil = new Map<string, number>()
const PENDING_FLUSH_WINDOW = 4_000

export function canFlushPending(documentId: string, now: number): boolean {
  const until = pendingFlushUntil.get(documentId) ?? 0
  return now >= until
}

export function markPendingFlushed(documentId: string, now: number): void {
  pendingFlushUntil.set(documentId, now + PENDING_FLUSH_WINDOW)
}

export function clearPendingFlush(documentId: string): void {
  pendingFlushUntil.delete(documentId)
}

export function clearAllPendingFlushes(): void {
  pendingFlushUntil.clear()
}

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

/** FR-COLLAB-023: a subscription that holds nothing of its document. */
const NO_STATE_VECTOR = new Uint8Array()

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

export function trackLocalKey(key: string, documentId: string): void {
  localKeys.set(key, documentId)
}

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

const syncedUpdatesListeners = new Set<(documentId: DocumentId) => void>()

/**
 * FR-IMAGE-063: hear when a document whose offline/queued CRDT updates were
 * replayed finishes receiving `update_ack` for every pending update, so its
 * referenced blobs can be verified and re-synced if the server cleaned them
 * up while offline.
 */
export function onDocumentUpdatesSynced(
  listener: (documentId: DocumentId) => void,
): () => void {
  syncedUpdatesListeners.add(listener)
  return () => {
    syncedUpdatesListeners.delete(listener)
  }
}

function tellDocumentUpdatesSynced(documentId: string): void {
  const id = tryDocumentId(documentId)
  if (!id) return
  for (const listener of syncedUpdatesListeners) {
    try {
      listener(id)
    } catch {
      // Blob reconciliation is advisory; never disrupt socket ack handling.
    }
  }
}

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

export function isReplayEnabled(): boolean {
  return replayEnabled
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

export function groupKey(documentId: string, mode: SubscriptionMode): string {
  return `${documentId}|${modeKey(mode)}`
}

export function snapshotSection(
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

/** A Yjs document holding `state`. */
function documentFrom(state: Uint8Array): Y.Doc {
  const document = new Y.Doc()
  Y.applyUpdate(document, state, 'hub')
  return document
}

/** An update sent on this connection that awaits its answer. */
interface AckEntry {
  socket: HubSocket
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
 * Durable update outcome tracking, refusal/rollback coordination, retry
 * backoff, cross-tab peer broadcasts, and background pending replay.
 */
export class SocketReplayController {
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
    { socket: HubSocket; timer: ReturnType<typeof setTimeout> }
  >()
  /** Sockets the hub opened itself; they never keep the transport open. */
  private readonly owned = new Set<HubSocket>()
  /**
   * FR-SYNC-037: documents another tab rolled back while none of their
   * subscriptions was open here; nothing is written to them until a state
   * of theirs is installed.
   */
  private readonly awaitingReset = new Set<string>()
  /** FR-SYNC-035: the replay of documents nobody holds, while it runs. */
  private deviceReplay: Promise<void> | null = null
  /**
   * FR-IMAGE-063: documents that replayed queued/offline updates and should
   * notify `onDocumentUpdatesSynced` once their last pending update acks.
   */
  private readonly replayedDocuments = new Set<string>()
  private readonly localUpdates: BroadcastChannel | null =
    typeof BroadcastChannel === 'undefined'
      ? null
      : new BroadcastChannel('planrs-local-updates')

  constructor(private readonly host: ReplayHost) {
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

  isOwned(socket: HubSocket): boolean {
    return this.owned.has(socket)
  }

  isRollingBack(documentId: string): boolean {
    return this.rollbacks.has(documentId)
  }

  clearRollback(documentId: string): void {
    this.rollbacks.delete(documentId)
  }

  dropDocumentState(documentId: string): void {
    this.confirmed.delete(documentId)
    this.forgetRecords(documentId)
    this.replayedDocuments.delete(documentId)
  }

  dropDocumentFatal(documentId: string): void {
    this.rollbacks.delete(documentId)
    this.replayedDocuments.delete(documentId)
    const internal = this.internal.get(documentId)
    if (internal) {
      clearTimeout(internal.timer)
      this.internal.delete(documentId)
      this.owned.delete(internal.socket)
    }
  }

  /**
   * FR-COLLAB-018, FR-SYNC-035: answers belong to the connection the updates
   * were sent on. When it ends, what still awaited an answer stays in the
   * pending queue and is sent again on the next subscription; an update a
   * rollback discarded meanwhile will never be answered, so it is refused.
   */
  forgetInFlight(): void {
    this.acks.clear()
    for (const key of this.discardedInFlight) settleOutcome(key, 'refused')
    this.discardedInFlight.clear()
  }

  closeAllOwned(): void {
    const owned = [...this.owned]
    this.owned.clear()
    for (const entry of this.internal.values()) clearTimeout(entry.timer)
    this.internal.clear()
    for (const socket of owned) socket.close()
  }

  sendUpdate(
    socket: HubSocket,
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
    if (!this.host.isOpen()) {
      this.host.markOffline()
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
        this.replayedDocuments.add(documentId)
      }
    }
    return this.transmit(socket, documentId, update, key)
  }

  /**
   * FR-SYNC-043: read the device's stored updates of the document, once at
   * a time, and send what is unanswered, oldest first.
   */
  private readRecords(socket: HubSocket, documentId: string): void {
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
  sendUnanswered(socket: HubSocket, documentId: string): void {
    for (const [key, update] of this.unsent(documentId)) {
      if (this.transmit(socket, documentId, update, key) !== 'sent') return
      this.replayedDocuments.add(documentId)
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
    socket: HubSocket,
    documentId: string,
    update: Uint8Array,
    key: string,
  ): 'sent' | 'offline' | 'refused' {
    if (this.refuseOversize(documentId, update, key)) return 'refused'
    try {
      // Keep a live replica in step; never start one from a lone update.
      this.host.applyReplicaIfPresent(documentId, update)
      this.host.sendBinary(documentId, update)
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
      this.host.markOffline()
      return 'offline'
    }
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
  private isInFlight(documentId: string, key: string): boolean {
    return (this.acks.get(documentId) ?? []).some((entry) => entry.key === key)
  }

  /**
   * FR-COLLAB-023: what this tab holds of the document as the server stored
   * it, so the server sends only the rest: the confirmed copy's state
   * vector. Empty for a `sections` group, without a confirmed copy, and for
   * a document being rolled back, whose next state replaces what it holds.
   */
  heldStateVector(group: HubGroup): Uint8Array {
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
  completeState(documentId: string, update: Uint8Array): Uint8Array | null {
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
   * FR-SYNC-037: the state the rollback asked for is installed in place of
   * what the subscribers hold; updates that follow it wait until it is.
   */
  interceptRollbackFrame(documentId: string, update: Uint8Array): boolean {
    const rollback = this.rollbacks.get(documentId)
    if (rollback?.installing) {
      for (const group of this.host.groupsOfDocument(documentId)) {
        if (group.documentId === documentId) group.stateDue = false
      }
      rollback.frames.push(update)
      return true
    }
    if (rollback) {
      const due = [...this.host.groupsOfDocument(documentId)].filter(
        (group) =>
          group.documentId === documentId &&
          group.mode.kind !== 'sections' &&
          group.stateDue,
      )
      if (due.length > 0) {
        for (const group of due) group.stateDue = false
        rollback.installing = true
        void this.installRollback(documentId, update)
        return true
      }
    }
    return false
  }

  /**
   * FR-SYNC-037: what the server sends is what it stored. A subscription's
   * state starts the confirmed copy afresh; any other frame is added to it.
   */
  recordServerFrame(
    documentId: string,
    update: Uint8Array,
    isState: boolean,
    inConfirmed: boolean,
  ): void {
    // Merged, never replaced: the confirmed copy holds only what the server
    // stored, and an ack may have added an update the state predates.
    const confirmed = this.confirmed.get(documentId)
    if (confirmed) {
      if (!inConfirmed) Y.applyUpdate(confirmed, update, 'hub')
    } else if (isState) {
      this.confirmed.set(documentId, documentFrom(update))
    }
  }

  /**
   * FR-SYNC-011: once no creation waits, send what each open document held
   * meanwhile. One socket per document replays it; a socket not subscribed
   * yet replays when the server's state arrives.
   */
  replayPendingContent(): Promise<void> {
    if (!this.host.isOpen()) return Promise.resolve()
    const replays: Promise<void>[] = []
    const documents = new Set<string>()
    for (const group of this.host.allGroups()) {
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
      !this.host.isSessionEnded() &&
      !this.host.isOffline() &&
      this.host.isOpen() &&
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
    const queue = ids.filter((id) => !this.host.hasBinaryGroup(id))
    const worker = async (): Promise<void> => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        if (!this.canReplayDevice()) return
        if (this.host.hasBinaryGroup(id) || isUnsyncedDocument(id)) continue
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
    const socket = this.host.createInternalSocket(documentId)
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
    this.host.fanOutUpdate(documentId, update, Promise.resolve(state), null)
  }

  /**
   * FR-COLLAB-018: an answer is matched by the id it names. While the module
   * that computes ids is loading, answers wait for it, in the order they
   * came.
   */
  receiveAnswer(message: UpdateAckMessage | UpdateRejectedMessage): void {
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
      if (
        this.replayedDocuments.has(documentId) &&
        !this.acks.has(documentId) &&
        !this.unacked.has(documentId)
      ) {
        this.replayedDocuments.delete(documentId)
        tellDocumentUpdatesSynced(documentId)
      }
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
    this.host.fanOutUpdate(documentId, update, cached, null)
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
    if (!replayEnabled || this.host.isOffline()) return
    if (!this.host.isOpen()) return
    if (hasQueuedCreations() || isUnsyncedDocument(documentId)) return
    for (const group of this.host.groupsOfDocument(documentId)) {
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
    this.replayedDocuments.delete(documentId)
    tellRolledBack(documentId)
    const confirmed = this.confirmed.get(documentId)
    if (!existing && confirmed && this.host.hasLiveReplica(documentId)) {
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
    this.host.resetViews(documentId, rebuilt)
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

  /** The updates that remain are still unanswered: send them again. */
  private replayRemaining(documentId: string): void {
    for (const group of this.host.groupsOfDocument(documentId)) {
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
    if (this.host.groupsOfDocument(documentId).size === 0) {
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
    for (const group of this.host.groupsOfDocument(documentId)) {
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
    if (this.host.isOpen()) this.host.sendSubscribe(binary)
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
    if (this.host.groupsOfDocument(documentId).size > 0) {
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
      this.host.resetViews(documentId, rebuilt)
      for (const frame of rollback.frames)
        this.host.deliverFrame(documentId, frame)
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
    const socket = this.host.createInternalSocket(id)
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
  async refuseDocument(documentId: string, message: string): Promise<void> {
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
}
