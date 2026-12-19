import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import type { AccessRelation } from '@/lib/models/types'
import { CHUNK_SIZE, MAX_UPDATE_SIZE } from './chunks'
import {
  applyEpochReset,
  cacheDocumentUpdate,
  discardForRollback,
  discardPendingFrom,
  DOCUMENT_MUTATIONS_STORAGE_KEY,
  findPendingRequiring,
  hasQueuedCreations,
  isUnsyncedDocument,
  noteRollback,
  peekDocumentEpoch,
  pendingDocumentIds,
  readPendingUpdates,
  rebuildDocumentState,
  removePendingUpdates,
  ROLLBACK_ALL,
  rollbackToConfirmed,
} from './offline'
import { initWasm, isWasmLoaded, updateId as computeUpdateId } from './wasm'
import { YrsReplicaDoc } from './yrsReplica'
import type {
  ClientMessage,
  DocumentEventMessage,
  DocumentResetMessage,
  SectionEventMessage,
  SectionMessage,
  SubscribedMessage,
  SubscriptionMode,
  UpdateAckMessage,
  UpdateRejectedMessage,
} from './wire'

export type { DocumentEventMessage, DocumentResetMessage, SubscriptionMode }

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
  canWrite?: () => boolean
  onStatus?: (status: SocketStatus, detail?: string) => void
  onInitial?: (state: Uint8Array) => void
  onUpdate?: (update: Uint8Array, event: DocumentEventMessage | null) => void

  onReset?: (state: Uint8Array, event?: DocumentResetMessage | null) => void
  onSectionEvent?: (event: SectionEventMessage) => void
  onSection?: (message: SectionMessage) => void
  onSubscribed?: (scope: string) => void
  onAwareness?: (update: Uint8Array) => void
  onAwarenessRequest?: () => void
  onAccessChanged?: (relations: AccessRelation[]) => void
  onError?: (message: string) => void
}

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
  hubState(state: Uint8Array, epoch?: number, forceReset?: boolean): void
  hubLocalUpdate(update: Uint8Array): void
  hubReset(state: Uint8Array, event?: DocumentResetMessage | null): void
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

  stateDue: boolean

  stateSince: boolean

  stateEpoch: number

  emitted: Map<string, string>

  unanswered: number
}

export type UpdateSend = 'sent' | 'held' | 'offline' | 'refused'

export interface ReplayHost {
  isOpen(): boolean
  isOffline(): boolean
  isSessionEnded(): boolean
  markOffline(detail?: string): void
  sendBinary(documentId: string, update: Uint8Array, epoch: number): void
  sendSubscribe(group: HubGroup): void
  applyReplicaIfPresent(documentId: string, update: Uint8Array): void
  hasLiveReplica(documentId: string): boolean
  hasBinaryGroup(documentId: string): boolean
  groupsOfDocument(documentId: string): ReadonlySet<HubGroup>
  allGroups(): IterableIterator<HubGroup>
  resetViews(
    documentId: string,
    document: YrsReplicaDoc,
    event?: DocumentResetMessage | null,
  ): void
  deliverFrame(
    documentId: string,
    update: Uint8Array,
    inConfirmed?: boolean,
  ): void
  fanOutUpdate(
    documentId: string,
    update: Uint8Array,
    cached: Promise<boolean>,
    source: HubSocket | null,
  ): void
  createInternalSocket(documentId: DocumentId): HubSocket
}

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

const RETRY_BASE_MS = 2_000
const RETRY_MAX_MS = 30_000

const INTERNAL_SOCKET_MS = 20_000

const DEVICE_REPLAY_CONCURRENCY = 3

const NO_STATE_VECTOR = new Uint8Array()

export const DOCUMENT_UNAVAILABLE = 'The document is no longer available'

const SNAPSHOT_RESTORE_DISCARD_MESSAGE =
  'The document was restored to a snapshot; unsynced edits were discarded.'

export function isDocumentRefused(message: string): boolean {
  return (
    message === DOCUMENT_UNAVAILABLE || /forbidden|not found/i.test(message)
  )
}

export type UpdateOutcome = 'stored' | 'refused'

const outcomeWaiters = new Map<
  string,
  Array<(outcome: UpdateOutcome) => void>
>()
const settledOutcomes = new Map<string, UpdateOutcome>()

const SETTLED_OUTCOME_LIMIT = 2_000

export function updateOutcome(key: string): Promise<UpdateOutcome> {
  const settled = settledOutcomes.get(key)
  if (settled) return Promise.resolve(settled)
  return new Promise((resolve) => {
    const waiters = outcomeWaiters.get(key) ?? []
    waiters.push(resolve)
    outcomeWaiters.set(key, waiters)
  })
}

const localKeys = new Map<string, string>()

export function trackLocalKey(key: string, documentId: string): void {
  localKeys.set(key, documentId)
}

function settleOutcome(key: string, outcome: UpdateOutcome): void {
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

export interface UpdatesRefused {
  documentId: string
  message: string

  keys: string[]
}

const refusalListeners = new Set<(event: UpdatesRefused) => void>()

const rollbackListeners = new Set<(documentId: string) => void>()

const syncedUpdatesListeners = new Set<(documentId: DocumentId) => void>()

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
    } catch {}
  }
}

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

export function claimRefusal(key: string): void {
  claimedRefusals.add(key)
  if (claimedRefusals.size > CLAIMED_REFUSAL_LIMIT) {
    const oldest = claimedRefusals.values().next().value
    if (oldest !== undefined) claimedRefusals.delete(oldest)
  }
}

export function refusalClaimed(key: string): boolean {
  return claimedRefusals.has(key)
}

export function onUpdatesRefused(
  listener: (event: UpdatesRefused) => void,
): () => void {
  refusalListeners.add(listener)
  return () => {
    refusalListeners.delete(listener)
  }
}

let replayEnabled = false

export function setReplayEnabled(enabled: boolean): void {
  replayEnabled = enabled
}

export function isReplayEnabled(): boolean {
  return replayEnabled
}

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

function documentFrom(state: Uint8Array): YrsReplicaDoc {
  return new YrsReplicaDoc(state)
}

interface AckEntry {
  socket: HubSocket
  key: string

  id: string | null

  update: Uint8Array

  epoch: number

  chunked: boolean
}

interface UnackedEntry {
  update: Uint8Array
  epoch: number
}

interface Rollback {
  floor: string

  installing: boolean

  frames: Uint8Array[]
}

export class SocketReplayController {
  private readonly confirmed = new Map<string, YrsReplicaDoc>()

  private readonly confirmedEpoch = new Map<string, number>()

  private readonly unacked = new Map<string, Map<string, UnackedEntry>>()

  private readonly recordsRead = new Set<string>()

  private readonly readingRecords = new Set<string>()

  private readonly acks = new Map<string, AckEntry[]>()

  private answersWaiting: Promise<void> | null = null

  private readonly discardedInFlight = new Set<string>()
  private readonly rollbacks = new Map<string, Rollback>()

  private readonly retries = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | null; delay: number }
  >()

  private readonly internal = new Map<
    string,
    { socket: HubSocket; timer: ReturnType<typeof setTimeout> }
  >()

  private readonly owned = new Set<HubSocket>()

  private readonly awaitingReset = new Set<string>()

  private deviceReplay: Promise<void> | null = null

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
          epoch?: unknown
          rollback?: unknown
          epochReset?: unknown
          acked?: unknown
        } | null
        if (!data || typeof data.documentId !== 'string') return
        if (typeof data.epochReset === 'number') {
          void this.applyPeerEpochReset(data.documentId, data.epochReset)
          return
        }
        if (typeof data.rollback === 'string') {
          void this.applyPeerRollback(data.documentId, data.rollback)
          return
        }
        if (typeof data.acked === 'string') {
          this.forgetUnacked(data.documentId, [data.acked])
          return
        }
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
          typeof data.epoch === 'number' ? data.epoch : undefined,
        )
      }
    }
    if (typeof window !== 'undefined') {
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
    this.confirmed.get(documentId)?.free()
    this.confirmed.delete(documentId)
    this.confirmedEpoch.delete(documentId)
    this.forgetRecords(documentId)
    this.replayedDocuments.delete(documentId)
  }

  confirmedEpochFor(documentId: string): number | undefined {
    return this.confirmedEpoch.get(documentId)
  }

  heldEpoch(documentId: string): number {
    return this.confirmedEpoch.get(documentId) ?? peekDocumentEpoch(documentId)
  }

  currentEpoch(documentId: string): number {
    return this.confirmedEpoch.get(documentId) ?? peekDocumentEpoch(documentId)
  }

  noteEpoch(documentId: string, epoch: number): void {
    this.confirmedEpoch.set(documentId, epoch)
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
    epoch = this.currentEpoch(documentId),
  ): UpdateSend {
    if (addsNothing(update)) return 'held'
    if (this.refuseOversize(documentId, update, key)) return 'refused'
    if (isUnsyncedDocument(documentId)) return 'offline'
    if (hasQueuedCreations()) return 'held'
    if (!this.host.isOpen()) {
      this.host.markOffline()
      return 'offline'
    }
    if (!this.recordsRead.has(documentId)) {
      this.readRecords(socket, documentId)
      return 'held'
    }
    const older = this.unsent(documentId).filter(
      ([candidate]) => candidate.localeCompare(key) < 0,
    )
    if (older.length > 0) {
      if (!replayEnabled || this.retries.get(documentId)?.timer) return 'held'
      for (const [olderKey, olderEntry] of older) {
        const sent = this.transmit(
          socket,
          documentId,
          olderEntry.update,
          olderKey,
          olderEntry.epoch,
        )
        if (sent !== 'sent') return sent
        this.replayedDocuments.add(documentId)
      }
    }
    return this.transmit(socket, documentId, update, key, epoch)
  }

  private readRecords(socket: HubSocket, documentId: string): void {
    if (this.readingRecords.has(documentId)) return
    this.readingRecords.add(documentId)
    void socket
      .hubReplayHeld()
      .catch(() => undefined)
      .finally(() => this.readingRecords.delete(documentId))
  }

  sendUnanswered(socket: HubSocket, documentId: string): void {
    for (const [key, entry] of this.unsent(documentId)) {
      if (
        this.transmit(socket, documentId, entry.update, key, entry.epoch) !==
        'sent'
      ) {
        return
      }
      this.replayedDocuments.add(documentId)
    }
  }

  hasUnsent(documentId: string): boolean {
    return this.unsent(documentId).length > 0
  }

  private unsent(documentId: string): Array<[string, UnackedEntry]> {
    const known = this.unacked.get(documentId)
    if (!known) return []
    const inFlight = new Set(
      (this.acks.get(documentId) ?? []).map((entry) => entry.key),
    )
    return [...known]
      .filter(
        ([key, entry]) => !addsNothing(entry.update) && !inFlight.has(key),
      )
      .toSorted(([left], [right]) => left.localeCompare(right))
  }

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

  private transmit(
    socket: HubSocket,
    documentId: string,
    update: Uint8Array,
    key: string,
    epoch: number,
  ): 'sent' | 'offline' | 'refused' {
    if (this.refuseOversize(documentId, update, key)) return 'refused'
    try {
      this.host.applyReplicaIfPresent(documentId, update)
      this.host.sendBinary(documentId, update, epoch)
      const id = isWasmLoaded() ? computeUpdateId(update) : null
      const list = this.acks.get(documentId) ?? []
      list.push({
        socket,
        key,
        id,
        update,
        epoch,
        chunked: update.length > CHUNK_SIZE,
      })
      this.acks.set(documentId, list)
      return 'sent'
    } catch {
      this.host.markOffline()
      return 'offline'
    }
  }

  stateInstalled(documentId: string): void {
    this.awaitingReset.delete(documentId)
  }

  discardsWrites(documentId: string): boolean {
    return this.rollbacks.has(documentId) || this.awaitingReset.has(documentId)
  }

  noteRecordsRead(documentId: string): void {
    this.recordsRead.add(documentId)
  }

  private forgetRecords(documentId: string): void {
    this.unacked.delete(documentId)
    this.recordsRead.delete(documentId)
  }

  noteUnacked(
    documentId: string,
    updates: ReadonlyArray<{ key: string; update: Uint8Array; epoch?: number }>,
  ): void {
    if (updates.length === 0) return
    const fallbackEpoch = this.currentEpoch(documentId)
    const known = this.unacked.get(documentId) ?? new Map<string, UnackedEntry>()
    for (const { key, update, epoch } of updates) {
      known.set(key, { update, epoch: epoch ?? fallbackEpoch })
    }
    this.unacked.set(documentId, known)
  }

  private forgetUnacked(documentId: string, keys: Iterable<string>): void {
    const known = this.unacked.get(documentId)
    if (!known) return
    for (const key of keys) known.delete(key)
    if (known.size === 0) this.unacked.delete(documentId)
  }

  private isInFlight(documentId: string, key: string): boolean {
    return (this.acks.get(documentId) ?? []).some((entry) => entry.key === key)
  }

  heldStateVector(group: HubGroup): Uint8Array {
    if (group.mode.kind === 'sections') return NO_STATE_VECTOR
    if (this.discardsWrites(group.documentId)) return NO_STATE_VECTOR
    const confirmed = this.confirmed.get(group.documentId)
    return confirmed ? confirmed.encodeStateVector() : NO_STATE_VECTOR
  }

  completeState(documentId: string, update: Uint8Array): Uint8Array | null {
    const confirmed = this.confirmed.get(documentId)
    if (!confirmed) return null
    confirmed.applyUpdate(update)
    if (confirmed.hasMissingUpdates()) {
      confirmed.free()
      this.confirmed.delete(documentId)
      return null
    }
    return confirmed.encodeState()
  }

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

  recordServerFrame(
    documentId: string,
    update: Uint8Array,
    isState: boolean,
    inConfirmed: boolean,
    stateEpoch?: number,
  ): void {
    if (isState && stateEpoch !== undefined) {
      const previousEpoch = this.confirmedEpoch.get(documentId)
      this.confirmedEpoch.set(documentId, stateEpoch)
      if (previousEpoch !== undefined && previousEpoch !== stateEpoch) {
        this.confirmed.get(documentId)?.free()
        this.confirmed.set(documentId, documentFrom(update))
        this.discardStaleInMemory(documentId, stateEpoch)
        tellRolledBack(documentId)
        return
      }
    }
    const confirmed = this.confirmed.get(documentId)
    if (confirmed) {
      if (!inConfirmed) confirmed.applyUpdate(update)
    } else if (isState) {
      this.confirmed.set(documentId, documentFrom(update))
    }
  }

  private discardStaleInMemory(
    documentId: string,
    newEpoch: number,
  ): { staleKeys: string[]; settled: string[] } {
    const staleKeys: string[] = []
    const known = this.unacked.get(documentId)
    if (known) {
      for (const [key, entry] of known) {
        if (entry.epoch < newEpoch) staleKeys.push(key)
      }
      this.forgetUnacked(documentId, staleKeys)
    }
    for (const entry of this.acks.get(documentId) ?? []) {
      if (entry.epoch < newEpoch) {
        this.discardedInFlight.add(entry.key)
        if (!staleKeys.includes(entry.key)) staleKeys.push(entry.key)
      }
    }
    return {
      staleKeys,
      settled: this.refuseDiscarded(documentId, staleKeys),
    }
  }

  noteEpochDiscarded(
    documentId: string,
    newEpoch: number,
    discardedKeys: readonly string[],
  ): void {
    this.confirmedEpoch.set(documentId, newEpoch)
    this.forgetUnacked(documentId, discardedKeys)
    const inMemory = this.discardStaleInMemory(documentId, newEpoch)
    tellRolledBack(documentId)
    const refused = [
      ...inMemory.settled,
      ...this.refuseDiscarded(documentId, discardedKeys),
    ]
    this.localUpdates?.postMessage({ documentId, epochReset: newEpoch })
    if (inMemory.staleKeys.length > 0 || discardedKeys.length > 0) {
      this.notifyRefused(documentId, SNAPSHOT_RESTORE_DISCARD_MESSAGE, refused)
    }
  }

  handleDocumentReset(
    documentId: string,
    serverState: Uint8Array,
    reset: DocumentResetMessage,
  ): void {
    const epoch = reset.epoch
    this.rollbacks.delete(documentId)
    this.awaitingReset.delete(documentId)
    this.replayedDocuments.delete(documentId)
    this.confirmedEpoch.set(documentId, epoch)
    this.confirmed.get(documentId)?.free()
    this.confirmed.set(documentId, documentFrom(serverState))
    const inMemory = this.discardStaleInMemory(documentId, epoch)
    tellRolledBack(documentId)
    const kept = [...(this.unacked.get(documentId) ?? new Map<string, UnackedEntry>())]
      .filter(([, entry]) => entry.epoch >= epoch)
      .toSorted(([left], [right]) => left.localeCompare(right))
    const rebuilt = documentFrom(serverState)
    for (const [, entry] of kept) rebuilt.applyUpdate(entry.update)
    this.host.resetViews(documentId, rebuilt, reset)
    this.localUpdates?.postMessage({ documentId, epochReset: epoch })
    void applyEpochReset(documentId, serverState, epoch).then(
      ({ discardedKeys, pending }) => {
        const refused = [
          ...inMemory.settled,
          ...this.refuseDiscarded(documentId, discardedKeys),
        ]
        if (pending.length > 0) {
          this.noteUnacked(documentId, pending)
          this.replayRemaining(documentId)
        }
        if (inMemory.staleKeys.length > 0 || discardedKeys.length > 0) {
          this.notifyRefused(
            documentId,
            SNAPSHOT_RESTORE_DISCARD_MESSAGE,
            refused,
          )
        }
      },
      () => {
        if (inMemory.staleKeys.length > 0) {
          this.notifyRefused(
            documentId,
            SNAPSHOT_RESTORE_DISCARD_MESSAGE,
            inMemory.settled,
          )
        }
      },
    )
  }

  replayPendingContent(): Promise<void> {
    if (!this.host.isOpen()) return Promise.resolve()
    const replays: Promise<void>[] = []
    const documents = new Set<string>()
    for (const group of this.host.allGroups()) {
      if (group.mode.kind === 'sections' || !group.serverSubscribed) continue
      if (!documents.has(group.documentId)) {
        documents.add(group.documentId)
        pendingFlushUntil.delete(group.documentId)
      }
      for (const socket of group.sockets)
        replays.push(socket.hubReplayPending())
    }
    void this.replayDeviceUpdates()
    return Promise.allSettled(replays).then(() => undefined)
  }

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
        if (this.rollbacks.has(id)) continue
        await this.syncDocument(id)
      }
    }
    await Promise.all(Array.from({ length: DEVICE_REPLAY_CONCURRENCY }, worker))
  }

  async syncDocument(id: string): Promise<void> {
    const documentId = tryDocumentId(id)
    if (!documentId) return
    if ((await readPendingUpdates(id).catch(() => [])).length === 0) return
    const socket = this.host.createInternalSocket(documentId)
    this.owned.add(socket)
    socket.connect()
    try {
      await socket.waitForInitial(15_000)
      if (!(await socket.replayPendingWhenSubscribed())) return
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if ((await readPendingUpdates(id).catch(() => [])).length === 0) return
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    } catch {
    } finally {
      this.owned.delete(socket)
      socket.close()
    }
  }

  broadcastToPeers(
    documentId: string,
    update: Uint8Array,
    key: string,
    epoch = this.currentEpoch(documentId),
  ): void {
    this.localUpdates?.postMessage({ documentId, update, key, epoch })
  }

  private async applyPeerUpdate(
    documentId: string,
    update: Uint8Array,
    key: string | null,
    epoch?: number,
  ): Promise<void> {
    if (key) this.noteUnacked(documentId, [{ key, update, epoch }])
    let applied: boolean
    try {
      applied = await cacheDocumentUpdate(documentId, update)
    } catch {
      return
    }
    this.host.fanOutUpdate(documentId, update, Promise.resolve(applied), null)
  }

  private async applyPeerEpochReset(
    documentId: string,
    epoch: number,
  ): Promise<void> {
    const current = this.confirmedEpoch.get(documentId) ?? 0
    if (epoch > current) this.confirmedEpoch.set(documentId, epoch)
    this.discardStaleInMemory(documentId, epoch)
    tellRolledBack(documentId)
    if (this.host.groupsOfDocument(documentId).size === 0) {
      try {
        await noteRollback(documentId)
      } catch {}
    }
  }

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
      if (!entry) return
      const discarded = this.discardedInFlight.delete(entry.key)
      const currentEpoch = this.confirmedEpoch.get(documentId) ?? 0
      const sameEpoch = entry.epoch === currentEpoch
      const confirmed = this.confirmed.get(documentId)
      if (confirmed && sameEpoch) confirmed.applyUpdate(entry.update)
      this.forgetUnacked(documentId, [entry.key])
      this.localUpdates?.postMessage({ documentId, acked: entry.key })
      if (discarded && sameEpoch) this.restoreStored(documentId, entry.update)
      settleOutcome(entry.key, 'stored')
      void removePendingUpdates(documentId, [entry.key]).catch(() => {})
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
      if (message.retry) this.forgetBrokenTransfers(documentId)
      else this.refuseFirstTransfer(documentId, message.message)
      return
    }
    const entry = this.takeAnswered(documentId, message.update_id)
    if (!entry) return
    if (this.discardedInFlight.delete(entry.key)) {
      settleOutcome(entry.key, 'refused')
      return
    }
    if (message.retry) {
      this.scheduleRetry(documentId)
      return
    }
    void this.rollback(documentId, entry.key, message.message)
  }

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

  private restoreStored(documentId: string, update: Uint8Array): void {
    const cached = cacheDocumentUpdate(documentId, update).catch(() => false)
    this.host.fanOutUpdate(documentId, update, cached, null)
  }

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
  }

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
        this.localUpdates?.postMessage({ documentId, rollback: key })
        if (!existing && notify)
          this.notifyRefused(documentId, message, refused)
        return refused
      },
      () => refused,
    )
  }

  private rollbackAtOnce(
    documentId: string,
    key: string,
    message: string,
    notify: boolean,
    confirmed: YrsReplicaDoc,
  ): Promise<string[]> {
    const known = this.unacked.get(documentId) ?? new Map<string, UnackedEntry>()
    const later = [...known.keys()].filter(
      (candidate) => candidate.localeCompare(key) >= 0,
    )
    this.forgetUnacked(documentId, later)
    const kept = [
      ...(this.unacked.get(documentId) ?? new Map<string, UnackedEntry>()),
    ].toSorted(([left], [right]) => left.localeCompare(right))
    const confirmedState = confirmed.encodeState()
    const rebuilt = documentFrom(confirmedState)
    for (const [, entry] of kept) rebuilt.applyUpdate(entry.update)
    const refused = [
      ...this.refuseDiscarded(documentId, [key, ...later]),
      ...this.refuseHeld(documentId, key),
    ]
    this.host.resetViews(documentId, rebuilt)
    return rollbackToConfirmed(documentId, key, confirmedState).then(
      ({ removed }) => {
        refused.push(...this.refuseDiscarded(documentId, removed))
        this.localUpdates?.postMessage({ documentId, rollback: key })
        if (notify) this.notifyRefused(documentId, message, refused)
        this.replayRemaining(documentId)
        return refused
      },
      () => refused,
    )
  }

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

  private refuseHeld(documentId: string, floor: string): string[] {
    const keys: string[] = []
    for (const [key, document] of localKeys) {
      if (document === documentId && key.localeCompare(floor) >= 0)
        keys.push(key)
    }
    return this.refuseDiscarded(documentId, keys)
  }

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
    if (this.host.isOpen()) this.host.sendSubscribe(binary)
  }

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
      } catch {}
      if (this.rollbacks.get(documentId)?.floor === floor) break
    }
    const rollback = this.rollbacks.get(documentId)
    if (!rollback) return
    this.rollbacks.delete(documentId)
    this.awaitingReset.delete(documentId)
    if (this.host.groupsOfDocument(documentId).size > 0) {
      let confirmed = this.confirmed.get(documentId)
      if (confirmed) confirmed.applyUpdate(serverState)
      else {
        confirmed = documentFrom(serverState)
        this.confirmed.set(documentId, confirmed)
      }
      const rebuilt = documentFrom(state)
      rebuilt.applyUpdate(confirmed.encodeState())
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

  async discardUpdatesRequiring(
    id: string,
    message: string,
  ): Promise<string[]> {
    const dependent = await findPendingRequiring(id)
    const earliest = new Map<string, string>()
    for (const entry of dependent) {
      if (!earliest.has(entry.id)) earliest.set(entry.id, entry.key)
    }
    const own = await discardPendingFrom(id, ROLLBACK_ALL)
    this.forgetRecords(id)
    const refused = [
      ...this.refuseDiscarded(id, own),
      ...this.refuseHeld(id, ROLLBACK_ALL),
    ]
    const rolledBack = await Promise.all(
      [...earliest].map(([documentId, key]) =>
        this.rollback(documentId, key, message, false),
      ),
    )
    return [...refused, ...rolledBack.flat()]
  }

  async refuseDocument(documentId: string, message: string): Promise<void> {
    let removed: string[]
    try {
      if ((await readPendingUpdates(documentId).catch(() => [])).length === 0)
        return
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
