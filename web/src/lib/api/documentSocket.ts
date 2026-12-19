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
  DocumentResetMessage,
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

const SECTION_OFFLINE_GRACE_MS = 300

export class DocumentSocket implements HubSocket {
  private initialBytes: Uint8Array | null = null
  private installingInitial = false

  private framesDuringInitial: Array<{ update: Uint8Array; local: boolean }> =
    []

  private resetGeneration = 0

  private dropped = false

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
      void this.useOfflineState().catch(() => {})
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

  sendUpdate(
    update: Uint8Array,
    options: { requires?: readonly string[] } = {},
  ): string | null {
    if (addsNothing(update)) return null
    if (this.handlers.canWrite && !this.handlers.canWrite()) return null
    if (this.dropped) return null
    if (hub.discardsWrites(this.documentId)) return null
    const key = newUpdateKey()
    trackLocalKey(key, this.documentId)
    const epoch = hub.currentEpoch(this.documentId)
    const requires = options.requires?.filter((id) => id !== this.documentId)
    const cached: Promise<boolean> = cacheLocalUpdate(
      this.documentId,
      key,
      update,
      requires,
      epoch,
    ).catch(() => false)
    hub.noteUnacked(this.documentId, [{ key, update, epoch }])
    hub.localUpdate(this, this.documentId, update, cached)
    const sent = hub.sendUpdate(this, this.documentId, update, key, epoch)
    if (sent === 'refused') return key
    if (sent !== 'sent') {
      if (sent === 'offline') this.handlers.onStatus?.('offline')
      void cached.then((applied) => {
        if (applied) hub.broadcastToPeers(this.documentId, update, key, epoch)
      })
    }
    return key
  }

  hasInitialState(): boolean {
    return this.initialBytes !== null && !this.awaitingResync
  }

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
      if (!this.initialBytes) void this.useOfflineState().catch(() => {})
    }, delay)
  }

  hubOffline(): void {
    if (this.closedByUser) return
    void this.useOfflineState().catch(() => {})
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
    this.subscribed = false
    if (this.initialBytes) this.awaitingResync = true
  }

  hubState(state: Uint8Array, epoch = 0, forceReset = false): void {
    if (this.closedByUser) return
    if (this.mode.kind === 'sections') return
    if (
      !forceReset &&
      (this.installingInitial ||
        (this.hasInitialState() && this.stateFromServer))
    ) {
      this.hubBinary(this.documentId, state)
      return
    }
    this.awaitingResync = false
    this.installingInitial = true
    void this.handleServerInitial(state, epoch, forceReset).finally(() => {
      this.installingInitial = false
      for (const frame of this.framesDuringInitial.splice(0)) {
        if (frame.local) this.hubLocalUpdate(frame.update)
        else this.hubBinary(this.documentId, frame.update)
      }
    })
  }

  hubLocalUpdate(update: Uint8Array): void {
    if (this.closedByUser || this.mode.kind === 'sections') return
    if (this.installingInitial) {
      this.framesDuringInitial.push({ update, local: true })
      return
    }
    if (!this.hasInitialState()) return
    this.handlers.onUpdate?.(update, null)
  }

  hubReset(state: Uint8Array, event: DocumentResetMessage | null = null): void {
    if (this.closedByUser) return
    this.resetGeneration += 1
    this.framesDuringInitial = []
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
    else if (this.handlers.onReset) this.handlers.onReset(state, event)
    else this.handlers.onUpdate?.(state, null)
    for (const waiter of this.initialWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve(state)
    }
  }

  hubBinary(_documentId: string, update: Uint8Array): void {
    if (this.closedByUser) return
    if (this.mode.kind === 'sections') return
    if (this.installingInitial) {
      this.framesDuringInitial.push({ update, local: false })
      return
    }
    if (!this.hasInitialState()) return
    const event = this.pendingEvents.shift() ?? null
    this.handlers.onUpdate?.(update, event)
    void cacheDocumentUpdate(this.documentId, update).catch(() => {})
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
    } catch {}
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
      this.sendPending(
        await readPendingUpdates(this.documentId).catch(() => []),
      )
    })()
    try {
      await this.offlineLoad
    } finally {
      this.offlineLoad = null
    }
  }

  private async handleServerInitial(
    serverState: Uint8Array,
    serverEpoch: number,
    forceReset: boolean,
  ): Promise<void> {
    this.clearGrace()
    const resync = this.initialBytes !== null
    const generation = this.resetGeneration
    let state = serverState
    let pending: PendingUpdate[] = []
    let reset = forceReset
    let discardedKeys: string[] = []
    try {
      const cached = await cacheDocumentInitial(
        this.documentId,
        serverState,
        serverEpoch,
      )
      state = cached.state
      pending = cached.pending
      reset = cached.reset || forceReset
      discardedKeys = cached.discardedKeys
      hub.noteEpoch(this.documentId, serverEpoch)
      if (discardedKeys.length > 0) {
        hub.noteEpochDiscarded(this.documentId, serverEpoch, discardedKeys)
      }
      if (reset) hub.rebuiltFromMarker(this.documentId, state)
      hub.stateInstalled(this.documentId)
      hub.noteUnacked(this.documentId, pending)
    } catch {}
    if (generation !== this.resetGeneration) return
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
      this.handlers.onReset(state, null)
    } else if (resync) {
      this.handlers.onUpdate?.(state, null)
    } else {
      this.handlers.onInitial?.(state)
    }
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

  async replayPendingWhenSubscribed(timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (!this.subscribed) {
      if (this.closedByUser || Date.now() > deadline) return false
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    this.sendPending(
        await readPendingUpdates(this.documentId).catch(() => []),
      )
    return true
  }

  async hubReplayPending(): Promise<void> {
    if (this.closedByUser || this.mode.kind === 'sections') return
    if (!this.subscribed || !this.hasInitialState()) return
    this.sendPending(
        await readPendingUpdates(this.documentId).catch(() => []),
      )
  }

  async hubReplayHeld(): Promise<void> {
    if (this.closedByUser || this.mode.kind === 'sections') return
    const all = await readPendingUpdates(this.documentId).catch(() => [])
    if (this.closedByUser) return
    clearPendingFlush(this.documentId)
    this.sendPending(all)
  }

  private sendPending(all: PendingUpdate[]): void {
    if (this.mode.kind !== 'sections') {
      hub.noteUnacked(this.documentId, all)
      hub.noteRecordsRead(this.documentId)
    }
    if (!hub.hasUnsent(this.documentId) || !isReplayEnabled()) return
    if (this.mode.kind === 'sections') return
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
