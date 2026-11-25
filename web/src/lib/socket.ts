import { CHUNK_SIZE, ChunkAssembler, chunkFrames } from './chunks'
import {
  cacheDocumentInitial,
  cacheDocumentUpdate,
  cacheLocalUpdate,
  newUpdateKey,
  readCachedState,
  readPendingUpdates,
  removePendingUpdates,
  snapshotFromState,
  type PendingUpdate,
} from './offline'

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
  id: number
  actor_id?: string
  resync: boolean
}

export interface SectionEventMessage {
  type: 'section_event'
  id: number
  section: string
  present: boolean
  value?: unknown
}

export interface SectionMessage {
  type: 'section'
  section: string
  present: boolean
  value?: unknown
}

export interface SubscribedMessage {
  type: 'subscribed'
  scope: string
}

export interface UpdateAckMessage {
  type: 'update_ack'
  id: number
}

export interface AwarenessMessage {
  type: 'awareness'
  update: string
}

export interface AwarenessRequestMessage {
  type: 'awareness_request'
}

export interface ErrorMessage {
  type: 'error'
  message: string
}

export type ServerMessage =
  | DocumentEventMessage
  | SectionEventMessage
  | SectionMessage
  | SubscribedMessage
  | UpdateAckMessage
  | AwarenessMessage
  | AwarenessRequestMessage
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
  onError?: (message: string) => void
}

interface Waiter<T> {
  resolve: (value: T) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function valueSummary(value: unknown): string {
  if (value === undefined) return '—'
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/** Avoid replaying the same pending queue from several sockets at once. */
const pendingFlushUntil = new Map<string, number>()
const PENDING_FLUSH_WINDOW = 4_000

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

function snapshotSection(
  snapshot: { sections: Record<string, unknown>; properties: Record<string, unknown> },
  section: string,
): { present: boolean; value: unknown } {
  if (section === 'properties') {
    return { present: true, value: snapshot.properties }
  }
  return {
    present: Object.prototype.hasOwnProperty.call(snapshot.sections, section),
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
    case 'error':
      return `error: ${message.message}`
  }
}

/**
 * A small client for the document WebSocket protocol. It owns the initial
 * state/delta distinction, YRSCHNK1 reassembly, subscription setup and the
 * request/response barrier used by the stress tests.
 */
export class DocumentSocket {
  private ws: WebSocket | null = null
  private readonly assembler = new ChunkAssembler()
  private pendingEvents: DocumentEventMessage[] = []
  private initialBytes: Uint8Array | null = null
  private initialWaiters: Waiter<Uint8Array>[] = []
  private sectionWaiters = new Map<string, Waiter<SectionMessage>[]>()
  private sentUpdates: Array<{ key: string; update: Uint8Array }> = []
  private incomingQueue: Promise<void> = Promise.resolve()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private offlineGraceTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectDelay = 1_000
  private closedByUser = false
  private offline = false
  private awaitingServerInitial = true
  private serverError = false
  private offlineLoad: Promise<void> | null = null
  private readonly onlineHandler = () => {
    if (!this.closedByUser) this.reconnectNow()
  }

  constructor(
    private readonly documentId: string,
    private readonly mode: SubscriptionMode,
    private readonly handlers: SocketHandlers = {},
  ) {}

  connect(): void {
    this.closedByUser = false
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineHandler)
      window.addEventListener('online', this.onlineHandler)
    }
    this.openSocket()
  }

  private openSocket(): void {
    if (this.closedByUser) return
    this.clearReconnect()
    this.clearOfflineGrace()
    this.serverError = false
    this.awaitingServerInitial = true
    this.handlers.onStatus?.('connecting')

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.log('info', 'browser is offline; using the local document cache')
      void this.useOfflineState()
      return
    }

    const protocol = location.protocol === 'https:' ? 'wss' : 'ws'
    const url = `${protocol}://${location.host}/ws/${encodeURIComponent(this.documentId)}`
    this.log('info', `connecting ${url}`)

    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch {
      void this.useOfflineState()
      this.scheduleReconnect()
      return
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    ws.onopen = () => {
      if (this.ws !== ws) return
      this.reconnectDelay = 1_000
      this.handlers.onStatus?.('open')
      this.log('info', 'socket open')
      // Render cached content quickly even if the server is slow. The real
      // state still replaces/merges as soon as it arrives.
      this.clearOfflineGrace()
      this.offlineGraceTimer = setTimeout(() => {
        this.offlineGraceTimer = null
        if (this.awaitingServerInitial) void this.useOfflineState()
      }, 1_200)
    }
    ws.onmessage = (event) => this.handleMessage(event)
    ws.onerror = () => {
      if (this.ws !== ws) return
      this.handlers.onStatus?.('error')
      this.log('error', 'WebSocket transport error')
    }
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      this.ws = null
      this.sentUpdates = []
      this.clearOfflineGrace()
      const detail = event.reason || `code ${event.code}`
      this.log('info', `socket closed (${event.code})`)
      if (this.serverError) {
        this.handlers.onStatus?.('closed', detail)
        this.failWaiters(new Error(detail))
        return
      }
      this.handlers.onStatus?.('closed', detail)
      void this.useOfflineState()
      this.scheduleReconnect()
    }
  }

  private clearReconnect(): void {
    if (!this.reconnectTimer) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private clearOfflineGrace(): void {
    if (!this.offlineGraceTimer) return
    clearTimeout(this.offlineGraceTimer)
    this.offlineGraceTimer = null
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer) return
    if (typeof navigator !== 'undefined' && !navigator.onLine) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15_000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.openSocket()
    }, delay)
  }

  private reconnectNow(): void {
    if (this.closedByUser || this.ws) return
    this.clearReconnect()
    this.reconnectDelay = 1_000
    this.openSocket()
  }

  private async useOfflineState(): Promise<void> {
    if (this.offline && this.initialBytes) {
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
          this.failWaiters(
            new Error('This page is not cached for offline use'),
          )
        }
        return
      }
      this.offline = true
      this.handlers.onStatus?.('offline')
      if (this.initialBytes) return
      this.initialBytes = state
      this.handlers.onInitial?.(state)
      for (const waiter of this.initialWaiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.resolve(state)
      }
      this.autoSubscribe()
    })()
    try {
      await this.offlineLoad
    } finally {
      this.offlineLoad = null
    }
  }

  close(): void {
    this.closedByUser = true
    this.clearReconnect()
    this.clearOfflineGrace()
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineHandler)
    }
    const ws = this.ws
    this.ws = null
    this.sentUpdates = []
    if (ws && ws.readyState === WebSocket.OPEN) ws.close()
    this.failWaiters(new Error('WebSocket closed by client'))
  }

  send(message: Record<string, unknown>): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    const text = JSON.stringify(message)
    ws.send(text)
    this.log('out', text.length > 240 ? `${text.slice(0, 240)}…` : text)
  }

  sendAwareness(update: Uint8Array): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(
      JSON.stringify({
        type: 'awareness',
        update: encodeBase64(update),
      }),
    )
    this.log('out', `awareness ${update.length} B`)
  }

  requestAwareness(): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({ type: 'awareness_request' }))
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
    void cacheLocalUpdate(this.documentId, key, update).catch((error) => {
      this.log(
        'error',
        `could not cache local update: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })

    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.offline = true
      this.handlers.onStatus?.('offline')
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        this.scheduleReconnect()
      }
      return
    }
    try {
      this.sendFrames(ws, update)
      this.sentUpdates.push({ key, update })
    } catch {
      this.offline = true
      this.handlers.onStatus?.('offline')
      this.scheduleReconnect()
    }
  }

  private sendFrames(ws: WebSocket, update: Uint8Array): void {
    const frames = chunkFrames(update)
    for (const frame of frames) {
      ws.send(frame as unknown as ArrayBuffer)
    }
    if (frames.length === 1) {
      this.log('out', `binary Yrs update ${update.length} B`)
    } else {
      this.log(
        'out',
        `binary Yrs update ${update.length} B in ${frames.length} YRSCHNK1 frames`,
      )
    }
  }

  private sendPending(pending: PendingUpdate[]): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    if (pending.length === 0) return
    if (this.handlers.canWrite && !this.handlers.canWrite()) return
    const now = Date.now()
    const until = pendingFlushUntil.get(this.documentId) ?? 0
    if (now < until) return
    pendingFlushUntil.set(this.documentId, now + PENDING_FLUSH_WINDOW)
    for (const entry of pending) {
      this.sendFrames(ws, entry.update)
      this.sentUpdates.push({ key: entry.key, update: entry.update })
    }
  }

  waitForInitial(timeoutMs = 20_000): Promise<Uint8Array> {
    if (this.initialBytes) return Promise.resolve(this.initialBytes)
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
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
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

  private handleMessage(event: MessageEvent): void {
    if (typeof event.data === 'string') {
      this.handleText(event.data)
      return
    }

    let frame: Uint8Array
    if (event.data instanceof ArrayBuffer) {
      frame = new Uint8Array(event.data)
    } else if (event.data instanceof Blob) {
      this.handlers.onError?.('Unexpected Blob WebSocket frame')
      return
    } else {
      this.handlers.onError?.('Unexpected WebSocket frame type')
      return
    }

    let update: Uint8Array | null
    try {
      update = this.assembler.push(frame)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.handlers.onError?.(message)
      this.log('error', message)
      return
    }
    if (!update) {
      this.log('in', `YRSCHNK1 frame ${frame.length} B`)
      return
    }

    this.incomingQueue = this.incomingQueue
      .catch(() => undefined)
      .then(() => this.processBinary(update))
  }

  private async processBinary(update: Uint8Array): Promise<void> {
    if (this.awaitingServerInitial) {
      this.awaitingServerInitial = false
      this.clearOfflineGrace()
      await this.handleServerInitial(update)
      return
    }
    const documentEvent = this.pendingEvents.shift() ?? null
    // Render first; IndexedDB persistence is best-effort and must not add a
    // disk round-trip to the collaborative update latency.
    this.handlers.onUpdate?.(update, documentEvent)
    this.log(
      'in',
      `binary Yrs update ${update.length} B${
        documentEvent ? ` for document_event #${documentEvent.id}` : ''
      }`,
    )
    void cacheDocumentUpdate(this.documentId, update).catch((error) => {
      this.log(
        'error',
        `could not cache server update: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })
  }

  private async handleServerInitial(serverState: Uint8Array): Promise<void> {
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

    this.offline = false
    this.handlers.onStatus?.('open')
    if (!this.initialBytes) {
      this.initialBytes = state
      this.log('in', `initial Yrs state ${serverState.length} B`)
      this.handlers.onInitial?.(state)
      for (const waiter of this.initialWaiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.resolve(state)
      }
      this.autoSubscribe()
      this.sendPending(pending)
      return
    }

    this.initialBytes = state
    this.log(
      'in',
      `server resync ${serverState.length} B with ${pending.length} pending update(s)`,
    )
    if (this.mode.kind === 'sections') {
      try {
        await this.emitSectionSnapshot(state)
      } catch (error) {
        this.log(
          'error',
          `could not read resynced sections: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    } else {
      this.handlers.onUpdate?.(state, null)
    }
    this.autoSubscribe()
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
        id: 0,
        section,
        present: entry.present,
        value: entry.value,
      })
    }
  }

  private async emitOfflineSubscription(): Promise<void> {
    if (this.mode.kind === 'sections') {
      if (!this.initialBytes) return
      await this.emitSectionSnapshot(this.initialBytes)
      return
    }
    this.handlers.onSubscribed?.(this.mode.kind)
  }

  private handleText(text: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.handlers.onError?.('Server sent invalid JSON')
      this.log('error', `invalid JSON: ${text.slice(0, 120)}`)
      return
    }
    if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
      this.handlers.onError?.('Server sent a message without a type')
      return
    }

    const message = parsed as ServerMessage
    this.log('in', serverSummary(message))
    switch (message.type) {
      case 'document_event':
        this.pendingEvents.push(message)
        break
      case 'section_event':
        this.handlers.onSectionEvent?.(message)
        break
      case 'section': {
        const waiters = this.sectionWaiters.get(message.section)
        const waiter = waiters?.shift()
        if (waiter) {
          clearTimeout(waiter.timer)
          waiter.resolve(message)
        }
        this.handlers.onSection?.(message)
        break
      }
      case 'subscribed':
        this.handlers.onSubscribed?.(message.scope)
        break
      case 'update_ack': {
        const sent = this.sentUpdates.shift()
        if (sent) {
          void removePendingUpdates(this.documentId, [sent.key]).catch(
            (error) => {
              this.log(
                'error',
                `could not clear a synced update: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              )
            },
          )
        }
        break
      }
      case 'awareness':
        try {
          this.handlers.onAwareness?.(decodeBase64(message.update))
        } catch (error) {
          this.log(
            'error',
            `invalid awareness update: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
        break
      case 'awareness_request':
        this.handlers.onAwarenessRequest?.()
        break
      case 'error':
        this.serverError = true
        this.handlers.onError?.(message.message)
        break
    }
  }

  private autoSubscribe(): void {
    if (this.mode.kind === 'sections' && this.mode.sections.length === 0) {
      this.handlers.onError?.('Section subscription needs at least one section')
      return
    }
    const ws = this.ws
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        if (this.mode.kind === 'document') {
          this.send({ type: 'subscribe_document' })
        } else if (this.mode.kind === 'sections') {
          this.send({ type: 'subscribe_sections', sections: this.mode.sections })
        }
      } catch {
        // The socket may have closed between the initial frame and subscribe.
        this.log('info', 'subscription skipped: socket is closed')
      }
      return
    }
    if (this.offline) {
      void this.emitOfflineSubscription().catch((error) => {
        this.log(
          'error',
          `could not emit offline sections: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
    }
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

export function parseSections(text: string): string[] {
  const seen = new Set<string>()
  const sections: string[] = []
  for (const part of text.split(',')) {
    const section = part.trim()
    if (section === '' || seen.has(section)) continue
    seen.add(section)
    sections.push(section)
  }
  return sections
}
