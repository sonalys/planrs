import type { DocumentId } from '@/lib/models/ids'
import {
  cacheDocumentInitial,
  cacheDocumentUpdate,
  cacheLocalUpdate,
  hasQueuedCreations,
  isUnsyncedDocument,
  newUpdateKey,
  readCachedState,
  readPendingUpdates,
  snapshotFromState,
  type PendingUpdate,
} from './offline'
import {
  addsNothing,
  canFlushPending,
  clearPendingFlush,
  DOCUMENT_UNAVAILABLE,
  isReplayEnabled,
  markPendingFlushed,
  snapshotSection,
  trackLocalKey,
  type DocumentCommand,
  type HubSocket,
  type SocketHandlers,
  type SocketStatus,
} from './socketReplay'
import { hub, setInternalSocketFactory } from './socketTransport'
import type {
  DocumentEventMessage,
  SectionEventMessage,
  SectionMessage,
  SubscribedMessage,
  SubscriptionMode,
} from './wire'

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

/**
 * A logical subscription to one document. Many instances share the hub's
 * physical WebSocket, so a page, its metadata, checklist items, and reference
 * labels all use one connection.
 */
export class DocumentSocket implements HubSocket {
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
    trackLocalKey(key, this.documentId)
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
    clearPendingFlush(this.documentId)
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
    if (!hub.hasUnsent(this.documentId) || !isReplayEnabled()) return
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
    if (!canFlushPending(this.documentId, now)) return
    markPendingFlushed(this.documentId, now)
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

setInternalSocketFactory((id) => new DocumentSocket(id, { kind: 'stream' }, {}))
