import { encodeClientMessage, type Scope, type SubscriptionMode } from './wire'
import { FrameReader, type FrameSink } from './wireRuntime'

const CHUNK_MAGIC = new Uint8Array([
  0x59, 0x52, 0x53, 0x43, 0x48, 0x4e, 0x4b, 0x31,
])
const CHUNK_HEADER_SIZE = 40

export interface SharedPort {
  postMessage(message: WorkerToTabMessage, transfer?: Transferable[]): void
}

export interface UnderlyingSocket extends FrameSink {
  readyState: number
  binaryType: string
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  close(): void
}

export type TabToWorkerMessage =
  | { type: 'connect'; url: string }
  | { type: 'reconnect'; url: string }
  | { type: 'frame'; data: ArrayBuffer }
  | { type: 'close' }
  | { type: 'pong' }

export type WorkerToTabMessage =
  | { type: 'open' }
  | { type: 'frame'; data: ArrayBuffer }
  | { type: 'error' }
  | { type: 'close'; code: number; reason: string }
  | { type: 'ping' }

type ClientSlice =
  | { type: 'update'; document_id: string; slice: Uint8Array }
  | { type: 'awareness'; document_id: string; slice: Uint8Array }
  | {
      type: 'subscribe'
      document_id: string
      mode: SubscriptionMode
      slice: Uint8Array
    }
  | {
      type: 'unsubscribe'
      document_id: string
      mode: SubscriptionMode
      slice: Uint8Array
    }
  | { type: 'awareness_request'; document_id: string; slice: Uint8Array }
  | { type: 'get_section'; document_id: string; section: string; slice: Uint8Array }
  | { type: 'other'; slice: Uint8Array }

type ServerSlice =
  | { type: 'update'; document_id: string; payload: Uint8Array; slice: Uint8Array }
  | { type: 'awareness'; document_id: string; slice: Uint8Array }
  | { type: 'subscribed'; document_id: string; scope: Scope; slice: Uint8Array }
  | { type: 'document_event'; document_id: string; slice: Uint8Array }
  | { type: 'section_event'; document_id: string; slice: Uint8Array }
  | { type: 'section'; document_id: string; section: string; slice: Uint8Array }
  | { type: 'update_ack'; document_id: string; slice: Uint8Array }
  | { type: 'update_rejected'; document_id: string; slice: Uint8Array }
  | { type: 'awareness_request'; document_id: string; slice: Uint8Array }
  | { type: 'access_changed'; slice: Uint8Array }
  | { type: 'notifications_changed'; slice: Uint8Array }
  | { type: 'notifications_snapshot'; slice: Uint8Array }
  | { type: 'recurring_tasks_changed'; slice: Uint8Array }
  | { type: 'document_reset'; document_id: string; slice: Uint8Array }
  | { type: 'error'; document_id?: string; message: string; slice: Uint8Array }

const SOCKET_CONNECTING = 0
const SOCKET_OPEN = 1
const MAX_CACHED_NOTIFICATION_DELTAS = 64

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

function scopeKey(documentId: string, scope: Scope): string {
  return `${documentId}|${scope}`
}

function sectionKey(documentId: string, section: string): string {
  return `${documentId}|${section}`
}

function endsChunkTransfer(payload: Uint8Array): boolean {
  if (payload.length < CHUNK_MAGIC.length) return true
  for (let index = 0; index < CHUNK_MAGIC.length; index += 1) {
    if (payload[index] !== CHUNK_MAGIC[index]) return true
  }
  if (payload.length < CHUNK_HEADER_SIZE) return true
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  )
  const index = view.getUint32(24, false)
  const chunkCount = view.getUint32(28, false)
  return index + 1 >= chunkCount
}

function copyBuffer(slice: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(slice.byteLength)
  copy.set(slice)
  return copy.buffer
}

function readSubscriptionMode(r: FrameReader): SubscriptionMode {
  const tag = r.u8()
  switch (tag) {
    case 0:
      return { kind: 'stream' }
    case 1:
      return { kind: 'document' }
    case 2:
      return { kind: 'sections', sections: r.list(() => r.str()) }
    default:
      throw new Error(`Unknown SubscriptionMode ${tag}`)
  }
}

function readScope(r: FrameReader): Scope {
  const tag = r.u8()
  switch (tag) {
    case 0:
      return 'stream'
    case 1:
      return 'document'
    case 2:
      return 'sections'
    default:
      throw new Error(`Unknown Scope ${tag}`)
  }
}

function decodeClientSlices(frame: Uint8Array): ClientSlice[] {
  const r = new FrameReader(frame)
  const slices: ClientSlice[] = []
  while (!r.done) {
    const start = r.offset
    const tag = r.u8()
    switch (tag) {
      case 1: {
        const document_id = r.id()
        r.bytes()
        r.i64()
        slices.push({
          type: 'update',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 2: {
        const document_id = r.id()
        r.bytes()
        slices.push({
          type: 'awareness',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 3: {
        const document_id = r.id()
        const mode = readSubscriptionMode(r)
        r.bytes()
        r.i64()
        slices.push({
          type: 'subscribe',
          document_id,
          mode,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 4: {
        const document_id = r.id()
        const mode = readSubscriptionMode(r)
        slices.push({
          type: 'unsubscribe',
          document_id,
          mode,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 5: {
        const document_id = r.id()
        slices.push({
          type: 'awareness_request',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 6: {
        const document_id = r.id()
        const section = r.str()
        slices.push({
          type: 'get_section',
          document_id,
          section,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 7: {
        r.id()
        r.str()
        r.str()
        slices.push({ type: 'other', slice: frame.subarray(start, r.offset) })
        break
      }
      case 8: {
        r.id()
        r.str()
        r.str()
        slices.push({ type: 'other', slice: frame.subarray(start, r.offset) })
        break
      }
      case 9: {
        slices.push({ type: 'other', slice: frame.subarray(start, r.offset) })
        break
      }
      default:
        throw new Error(`Unknown ClientMessage ${tag}`)
    }
  }
  return slices
}

function decodeServerSlices(frame: Uint8Array): ServerSlice[] {
  const r = new FrameReader(frame)
  const slices: ServerSlice[] = []
  while (!r.done) {
    const start = r.offset
    const tag = r.u8()
    switch (tag) {
      case 1: {
        const document_id = r.id()
        const payload = r.bytes()
        slices.push({
          type: 'update',
          document_id,
          payload,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 2: {
        const document_id = r.id()
        r.bytes()
        slices.push({
          type: 'awareness',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 3: {
        const document_id = r.id()
        const scope = readScope(r)
        r.i64()
        if (r.present()) r.list(() => r.str())
        r.bool()
        r.i64()
        slices.push({
          type: 'subscribed',
          document_id,
          scope,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 4: {
        const document_id = r.id()
        r.i64()
        if (r.present()) r.id()
        if (r.present()) r.str()
        r.bool()
        slices.push({
          type: 'document_event',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 5: {
        const document_id = r.id()
        r.i64()
        r.str()
        r.bool()
        if (r.present()) r.str()
        slices.push({
          type: 'section_event',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 6: {
        const document_id = r.id()
        const section = r.str()
        r.bool()
        if (r.present()) r.str()
        slices.push({
          type: 'section',
          document_id,
          section,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 7: {
        const document_id = r.id()
        r.str()
        r.i64()
        slices.push({
          type: 'update_ack',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 8: {
        const document_id = r.id()
        if (r.present()) r.str()
        r.str()
        r.bool()
        slices.push({
          type: 'update_rejected',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 9: {
        const document_id = r.id()
        slices.push({
          type: 'awareness_request',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 10: {
        r.list(() => {
          r.str()
          r.str()
          r.str()
          r.str()
        })
        slices.push({
          type: 'access_changed',
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 11: {
        const document_id = r.present() ? r.id() : undefined
        const message = r.str()
        slices.push({
          type: 'error',
          document_id,
          message,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 12: {
        if (r.present()) r.str()
        if (r.present()) r.str()
        slices.push({
          type: 'notifications_changed',
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 13: {
        const document_id = r.id()
        r.i64()
        if (r.present()) r.id()
        if (r.present()) r.str()
        r.i64()
        slices.push({
          type: 'document_reset',
          document_id,
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 14: {
        r.list(() => r.str())
        if (r.present()) r.str()
        if (r.present()) r.str()
        slices.push({
          type: 'notifications_snapshot',
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      case 15: {
        r.i64()
        r.list(() => r.str())
        slices.push({
          type: 'recurring_tasks_changed',
          slice: frame.subarray(start, r.offset),
        })
        break
      }
      default:
        throw new Error(`Unknown ServerMessage ${tag}`)
    }
  }
  return slices
}

interface PortState {
  id: number
  port: SharedPort
  active: boolean
  alive: boolean
  subscriptions: Map<string, { documentId: string; mode: SubscriptionMode }>
}

export class SharedWsMultiplexer {
  private nextPortId = 1
  private readonly ports = new Map<number, PortState>()
  private readonly groupPorts = new Map<string, Set<number>>()
  private readonly docPorts = new Map<string, Set<number>>()
  private readonly pendingSubscribes = new Map<string, number[]>()
  private readonly pendingInitialUpdate = new Map<
    string,
    Array<number | 'broadcast' | 'binary-broadcast'>
  >()
  private readonly pendingGetSections = new Map<string, number[]>()
  private ws: UnderlyingSocket | null = null
  private wsUrl: string | null = null
  private latestAccessFrame: ArrayBuffer | null = null
  private latestNotificationFrames: ArrayBuffer[] = []
  private notificationReplayOverflowed = false
  private latestRecurringTasksFrame: ArrayBuffer | null = null

  constructor(private readonly createSocket: (url: string) => UnderlyingSocket) {}

  attach(port: SharedPort): number {
    const id = this.nextPortId
    this.nextPortId += 1
    this.ports.set(id, {
      id,
      port,
      active: false,
      alive: true,
      subscriptions: new Map(),
    })
    return id
  }

  detach(portId: number): void {
    const entry = this.ports.get(portId)
    if (!entry) return
    this.deactivatePort(entry)
    this.ports.delete(portId)
    this.closeSocketIfIdle()
  }

  handleMessage(portId: number, message: TabToWorkerMessage): void {
    const entry = this.ports.get(portId)
    if (!entry) return
    entry.alive = true
    switch (message.type) {
      case 'connect':
        this.connectPort(entry, message.url, false)
        break
      case 'reconnect':
        this.connectPort(entry, message.url, true)
        break
      case 'frame':
        this.handleClientFrame(entry, new Uint8Array(message.data))
        break
      case 'close':
        this.deactivatePort(entry)
        this.closeSocketIfIdle()
        break
      case 'pong':
        break
    }
  }

  sweepDeadPorts(): void {
    for (const entry of [...this.ports.values()]) {
      if (!entry.alive) {
        if (entry.active) {
          this.postTo(entry, {
            type: 'close',
            code: 1006,
            reason: 'heartbeat timeout',
          })
        }
        this.detach(entry.id)
        continue
      }
      entry.alive = false
      this.postTo(entry, { type: 'ping' })
    }
  }

  private connectPort(
    entry: PortState,
    url: string,
    forceReconnect: boolean,
  ): void {
    entry.active = true
    if (forceReconnect) {
      this.resetSocket(url)
      return
    }
    if (this.ws && this.wsUrl === url && this.ws.readyState === SOCKET_OPEN) {
      this.postTo(entry, { type: 'open' })
      if (this.latestAccessFrame) {
        this.postFrame(entry, this.latestAccessFrame.slice(0))
      }
      if (this.notificationReplayOverflowed) {
        this.ws.send(encodeClientMessage({ type: 'refresh_notifications' }))
      } else {
        for (const frame of this.latestNotificationFrames) {
          this.postFrame(entry, frame.slice(0))
        }
        if (this.latestRecurringTasksFrame) {
          this.postFrame(entry, this.latestRecurringTasksFrame.slice(0))
        }
      }
      return
    }
    if (
      this.ws &&
      this.wsUrl === url &&
      this.ws.readyState === SOCKET_CONNECTING
    ) {
      return
    }
    this.resetSocket(url)
  }

  private resetSocket(url: string): void {
    const previous = this.ws
    this.ws = null
    this.wsUrl = null
    this.clearSocketState()
    if (previous) {
      previous.onopen = null
      previous.onmessage = null
      previous.onerror = null
      previous.onclose = null
      if (
        previous.readyState === SOCKET_OPEN ||
        previous.readyState === SOCKET_CONNECTING
      ) {
        previous.close()
      }
    }
    if (!this.hasActivePorts()) return
    let ws: UnderlyingSocket
    try {
      ws = this.createSocket(url)
    } catch {
      this.broadcastClose(1006, 'connection error')
      return
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.wsUrl = url
    ws.onopen = () => {
      if (this.ws !== ws) return
      for (const entry of this.ports.values()) {
        if (entry.active) this.postTo(entry, { type: 'open' })
      }
    }
    ws.onmessage = (event) => {
      if (this.ws !== ws) return
      if (!(event.data instanceof ArrayBuffer)) {
        for (const entry of this.ports.values()) {
          if (entry.active) this.postTo(entry, { type: 'error' })
        }
        return
      }
      this.handleServerFrame(new Uint8Array(event.data))
    }
    ws.onerror = () => {
      if (this.ws !== ws) return
      for (const entry of this.ports.values()) {
        if (entry.active) this.postTo(entry, { type: 'error' })
      }
    }
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      this.ws = null
      this.wsUrl = null
      this.clearSocketState()
      this.broadcastClose(event.code, event.reason)
    }
  }

  private clearSocketState(): void {
    this.latestAccessFrame = null
    this.latestNotificationFrames = []
    this.notificationReplayOverflowed = false
    this.latestRecurringTasksFrame = null
    this.groupPorts.clear()
    this.docPorts.clear()
    this.pendingSubscribes.clear()
    this.pendingInitialUpdate.clear()
    this.pendingGetSections.clear()
    for (const entry of this.ports.values()) {
      entry.subscriptions.clear()
    }
  }

  private broadcastClose(code: number, reason: string): void {
    for (const entry of this.ports.values()) {
      if (!entry.active) continue
      entry.active = false
      this.postTo(entry, { type: 'close', code, reason })
    }
  }

  private deactivatePort(entry: PortState): void {
    entry.active = false
    const toUnsubscribe: Array<{ documentId: string; mode: SubscriptionMode }> =
      []
    for (const [key, sub] of entry.subscriptions) {
      const removedLast = this.removeSubscription(entry.id, key, sub.documentId)
      if (removedLast) toUnsubscribe.push(sub)
    }
    entry.subscriptions.clear()
    this.purgePortFromQueues(entry.id)
    if (this.ws?.readyState === SOCKET_OPEN) {
      for (const sub of toUnsubscribe) {
        this.ws.send(
          encodeClientMessage({
            type: 'unsubscribe',
            document_id: sub.documentId,
            mode: sub.mode,
          }),
        )
      }
    }
  }

  private closeSocketIfIdle(): void {
    if (this.hasActivePorts()) return
    const ws = this.ws
    this.ws = null
    this.wsUrl = null
    this.clearSocketState()
    if (ws) {
      ws.onopen = null
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = null
      if (
        ws.readyState === SOCKET_OPEN ||
        ws.readyState === SOCKET_CONNECTING
      ) {
        ws.close()
      }
    }
  }

  private hasActivePorts(): boolean {
    for (const entry of this.ports.values()) {
      if (entry.active) return true
    }
    return false
  }

  private handleClientFrame(entry: PortState, frame: Uint8Array): void {
    const ws = this.ws
    if (!ws || ws.readyState !== SOCKET_OPEN) return
    let slices: ClientSlice[]
    try {
      slices = decodeClientSlices(frame)
    } catch {
      ws.send(frame.slice())
      return
    }
    for (const item of slices) {
      switch (item.type) {
        case 'subscribe': {
          const key = groupKey(item.document_id, item.mode)
          this.addSubscription(entry, key, item.document_id, item.mode)
          this.enqueue(
            this.pendingSubscribes,
            scopeKey(item.document_id, item.mode.kind),
            entry.id,
          )
          ws.send(item.slice.slice())
          break
        }
        case 'unsubscribe': {
          const key = groupKey(item.document_id, item.mode)
          entry.subscriptions.delete(key)
          if (this.removeSubscription(entry.id, key, item.document_id)) {
            ws.send(item.slice.slice())
          }
          break
        }
        case 'awareness': {
          ws.send(item.slice.slice())
          this.relayToSiblingDocPorts(
            entry.id,
            item.document_id,
            item.slice,
          )
          break
        }
        case 'awareness_request': {
          ws.send(item.slice.slice())
          const relay = new Uint8Array(item.slice.byteLength)
          relay.set(item.slice)
          relay[0] = 9
          this.relayToSiblingDocPorts(entry.id, item.document_id, relay)
          break
        }
        case 'get_section': {
          this.enqueue(
            this.pendingGetSections,
            sectionKey(item.document_id, item.section),
            entry.id,
          )
          ws.send(item.slice.slice())
          break
        }
        case 'update':
        case 'other':
          ws.send(item.slice.slice())
          break
      }
    }
  }

  private handleServerFrame(frame: Uint8Array): void {
    let slices: ServerSlice[]
    try {
      slices = decodeServerSlices(frame)
    } catch {
      for (const entry of this.ports.values()) {
        if (entry.active) this.postFrame(entry, copyBuffer(frame))
      }
      return
    }
    for (const item of slices) {
      switch (item.type) {
        case 'access_changed': {
          const buffer = copyBuffer(item.slice)
          this.latestAccessFrame = buffer.slice(0)
          for (const entry of this.ports.values()) {
            if (entry.active) this.postFrame(entry, buffer.slice(0))
          }
          break
        }
        case 'notifications_snapshot': {
          const buffer = copyBuffer(item.slice)
          this.latestNotificationFrames = [buffer.slice(0)]
          this.notificationReplayOverflowed = false
          for (const entry of this.ports.values()) {
            if (entry.active) this.postFrame(entry, buffer.slice(0))
          }
          break
        }
        case 'notifications_changed': {
          const buffer = copyBuffer(item.slice)
          if (this.latestNotificationFrames.length > 0) {
            if (
              this.latestNotificationFrames.length <=
              MAX_CACHED_NOTIFICATION_DELTAS
            ) {
              this.latestNotificationFrames.push(buffer.slice(0))
            } else {
              this.notificationReplayOverflowed = true
            }
          }
          for (const entry of this.ports.values()) {
            if (entry.active) this.postFrame(entry, buffer.slice(0))
          }
          break
        }
        case 'recurring_tasks_changed': {
          const buffer = copyBuffer(item.slice)
          this.latestRecurringTasksFrame = buffer.slice(0)
          for (const entry of this.ports.values()) {
            if (entry.active) this.postFrame(entry, buffer.slice(0))
          }
          break
        }
        case 'subscribed': {
          const ownerId = this.dequeue(
            this.pendingSubscribes,
            scopeKey(item.document_id, item.scope),
          )
          if (ownerId !== undefined) {
            if (item.scope !== 'sections') {
              this.enqueue(this.pendingInitialUpdate, item.document_id, ownerId)
            }
            const target = this.ports.get(ownerId)
            if (target?.active) this.postFrame(target, copyBuffer(item.slice))
          } else {
            this.sendToDocPorts(item.document_id, item.slice)
          }
          break
        }
        case 'update': {
          const waiting = this.pendingInitialUpdate.get(item.document_id)
          if (waiting && waiting.length > 0) {
            const targetId = waiting[0]
            if (endsChunkTransfer(item.payload)) {
              waiting.shift()
              if (waiting.length === 0) {
                this.pendingInitialUpdate.delete(item.document_id)
              }
            }
            if (targetId === 'binary-broadcast') {
              this.sendToBinaryDocPorts(item.document_id, item.slice)
            } else if (targetId === 'broadcast') {
              this.sendToDocPorts(item.document_id, item.slice)
            } else if (targetId !== undefined) {
              const target = this.ports.get(targetId)
              if (target?.active) this.postFrame(target, copyBuffer(item.slice))
            }
          } else {
            this.sendToDocPorts(item.document_id, item.slice)
          }
          break
        }
        case 'document_reset':
          this.enqueue(
            this.pendingInitialUpdate,
            item.document_id,
            'binary-broadcast',
          )
          this.sendToBinaryDocPorts(item.document_id, item.slice)
          break
        case 'document_event':
        case 'section_event':
        case 'awareness':
        case 'awareness_request':
          this.sendToDocPorts(item.document_id, item.slice)
          break
        case 'section': {
          const ownerId = this.dequeue(
            this.pendingGetSections,
            sectionKey(item.document_id, item.section),
          )
          if (ownerId !== undefined) {
            const target = this.ports.get(ownerId)
            if (target?.active) this.postFrame(target, copyBuffer(item.slice))
          } else {
            this.sendToDocPorts(item.document_id, item.slice)
          }
          break
        }
        case 'update_ack':
        case 'update_rejected': {
          for (const entry of this.ports.values()) {
            if (entry.active) this.postFrame(entry, copyBuffer(item.slice))
          }
          break
        }
        case 'error': {
          if (!item.document_id) {
            for (const entry of this.ports.values()) {
              if (entry.active) this.postFrame(entry, copyBuffer(item.slice))
            }
            break
          }
          const pendingOwner = this.dequeueAnyScope(item.document_id)
          if (pendingOwner !== undefined) {
            const target = this.ports.get(pendingOwner)
            if (target?.active) this.postFrame(target, copyBuffer(item.slice))
          } else {
            this.sendToDocPorts(item.document_id, item.slice)
          }
          break
        }
      }
    }
  }

  private addSubscription(
    entry: PortState,
    key: string,
    documentId: string,
    mode: SubscriptionMode,
  ): void {
    entry.subscriptions.set(key, { documentId, mode })
    let group = this.groupPorts.get(key)
    if (!group) {
      group = new Set()
      this.groupPorts.set(key, group)
    }
    group.add(entry.id)
    let doc = this.docPorts.get(documentId)
    if (!doc) {
      doc = new Set()
      this.docPorts.set(documentId, doc)
    }
    doc.add(entry.id)
  }

  private removeSubscription(
    portId: number,
    key: string,
    documentId: string,
  ): boolean {
    let removedLast = false
    const group = this.groupPorts.get(key)
    if (group) {
      group.delete(portId)
      if (group.size === 0) {
        this.groupPorts.delete(key)
        removedLast = true
      }
    }
    const entry = this.ports.get(portId)
    const stillOnDoc =
      entry !== undefined &&
      [...entry.subscriptions.values()].some(
        (sub) => sub.documentId === documentId,
      )
    if (!stillOnDoc) {
      const doc = this.docPorts.get(documentId)
      if (doc) {
        doc.delete(portId)
        if (doc.size === 0) this.docPorts.delete(documentId)
      }
    }
    return removedLast
  }

  private sendToDocPorts(documentId: string, slice: Uint8Array): void {
    const listeners = this.docPorts.get(documentId)
    if (!listeners) return
    for (const portId of listeners) {
      const entry = this.ports.get(portId)
      if (entry?.active) this.postFrame(entry, copyBuffer(slice))
    }
  }

  private sendToBinaryDocPorts(documentId: string, slice: Uint8Array): void {
    const listeners = this.docPorts.get(documentId)
    if (!listeners) return
    for (const portId of listeners) {
      const entry = this.ports.get(portId)
      if (!entry?.active) continue
      let hasBinary = false
      for (const sub of entry.subscriptions.values()) {
        if (sub.documentId === documentId && sub.mode.kind !== 'sections') {
          hasBinary = true
          break
        }
      }
      if (hasBinary) this.postFrame(entry, copyBuffer(slice))
    }
  }

  private relayToSiblingDocPorts(
    senderId: number,
    documentId: string,
    slice: Uint8Array,
  ): void {
    const listeners = this.docPorts.get(documentId)
    if (!listeners) return
    for (const portId of listeners) {
      if (portId === senderId) continue
      const entry = this.ports.get(portId)
      if (entry?.active) this.postFrame(entry, copyBuffer(slice))
    }
  }

  private enqueue<T>(map: Map<string, T[]>, key: string, item: T): void {
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(item)
  }

  private dequeue(map: Map<string, number[]>, key: string): number | undefined {
    const list = map.get(key)
    if (!list || list.length === 0) return undefined
    const next = list.shift()
    if (list.length === 0) map.delete(key)
    return next
  }

  private dequeueAnyScope(documentId: string): number | undefined {
    for (const scope of ['stream', 'document', 'sections'] as const) {
      const owner = this.dequeue(
        this.pendingSubscribes,
        scopeKey(documentId, scope),
      )
      if (owner !== undefined) return owner
    }
    return undefined
  }

  private purgePortFromQueues(portId: number): void {
    for (const map of [this.pendingSubscribes, this.pendingGetSections]) {
      for (const [key, list] of map) {
        for (let index = 0; index < list.length; index += 1) {
          if (list[index] === portId) list[index] = 0
        }
        map.set(key, list)
      }
    }
    for (const [key, list] of this.pendingInitialUpdate) {
      for (let index = 0; index < list.length; index += 1) {
        if (list[index] === portId) list[index] = 0
      }
      this.pendingInitialUpdate.set(key, list)
    }
  }

  private postFrame(entry: PortState, data: ArrayBuffer): void {
    this.postTo(entry, { type: 'frame', data }, [data])
  }

  private postTo(
    entry: PortState,
    message: WorkerToTabMessage,
    transfer?: Transferable[],
  ): void {
    try {
      if (transfer && transfer.length > 0) {
        entry.port.postMessage(message, transfer)
      } else {
        entry.port.postMessage(message)
      }
    } catch {
      this.detach(entry.id)
    }
  }
}
