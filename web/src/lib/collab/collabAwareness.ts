export interface AwarenessMetaClientState {
  clock: number
  lastUpdated: number
}

export interface AwarenessChanges {
  added: number[]
  updated: number[]
  removed: number[]
}

export interface AwarenessHost {
  clientID: number
  on?(event: 'destroy', listener: () => void): void
  off?(event: 'destroy', listener: () => void): void
}

type AwarenessListener = (changes: AwarenessChanges, origin: unknown) => void

const OUTDATED_TIMEOUT_MS = 30_000
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

class BinaryWriter {
  private buf: Uint8Array
  private len = 0

  constructor(initialCapacity = 128) {
    this.buf = new Uint8Array(initialCapacity)
  }

  private ensure(extra: number): void {
    const needed = this.len + extra
    if (needed <= this.buf.length) return
    let next = this.buf.length * 2
    while (next < needed) next *= 2
    const resized = new Uint8Array(next)
    resized.set(this.buf.subarray(0, this.len))
    this.buf = resized
  }

  writeVarUint(value: number): void {
    let num = Math.max(0, Math.floor(value))
    this.ensure(10)
    while (num > 0x7f) {
      this.buf[this.len] = 0x80 | (num % 0x80)
      this.len += 1
      num = Math.floor(num / 0x80)
    }
    this.buf[this.len] = num
    this.len += 1
  }

  writeVarString(text: string): void {
    const bytes = textEncoder.encode(text)
    this.writeVarUint(bytes.byteLength)
    this.ensure(bytes.byteLength)
    this.buf.set(bytes, this.len)
    this.len += bytes.byteLength
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len)
  }
}

class BinaryReader {
  private pos = 0

  constructor(private readonly buf: Uint8Array) {}

  readVarUint(): number {
    let num = 0
    let mult = 1
    while (this.pos < this.buf.length) {
      const byte = this.buf[this.pos] ?? 0
      this.pos += 1
      num += (byte & 0x7f) * mult
      if (byte < 0x80) return num
      mult *= 0x80
    }
    throw new Error('Unexpected end of awareness payload')
  }

  readVarString(): string {
    const length = this.readVarUint()
    const end = this.pos + length
    if (end > this.buf.length) {
      throw new Error('Truncated awareness string')
    }
    const slice = this.buf.subarray(this.pos, end)
    this.pos = end
    return textDecoder.decode(slice)
  }
}

export class Awareness {
  readonly doc: AwarenessHost
  readonly clientID: number
  readonly states = new Map<number, Record<string, unknown>>()
  readonly meta = new Map<number, AwarenessMetaClientState>()
  private readonly listeners = new Map<string, Set<AwarenessListener>>()
  private readonly checkInterval: ReturnType<typeof setInterval> | null
  private readonly destroyHandler: () => void

  constructor(doc: AwarenessHost) {
    this.doc = doc
    this.clientID = doc.clientID
    this.destroyHandler = () => {
      this.destroy()
    }
    doc.on?.('destroy', this.destroyHandler)
    this.checkInterval = setInterval(() => {
      const now = Date.now()
      const localMeta = this.meta.get(this.clientID)
      if (
        this.getLocalState() !== null &&
        localMeta &&
        OUTDATED_TIMEOUT_MS / 2 <= now - localMeta.lastUpdated
      ) {
        this.setLocalState(this.getLocalState())
      }
      const remove: number[] = []
      for (const [client, meta] of this.meta) {
        if (
          client !== this.clientID &&
          OUTDATED_TIMEOUT_MS <= now - meta.lastUpdated &&
          this.states.has(client)
        ) {
          remove.push(client)
        }
      }
      if (remove.length > 0) {
        removeAwarenessStates(this, remove, 'timeout')
      }
    }, Math.floor(OUTDATED_TIMEOUT_MS / 10))
    if (
      this.checkInterval &&
      typeof this.checkInterval === 'object' &&
      'unref' in this.checkInterval &&
      typeof this.checkInterval.unref === 'function'
    ) {
      this.checkInterval.unref()
    }
    this.setLocalState({})
  }

  on(event: string, listener: AwarenessListener): void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
  }

  off(event: string, listener: AwarenessListener): void {
    this.listeners.get(event)?.delete(listener)
  }

  emit(event: string, args: [AwarenessChanges, unknown]): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const listener of [...set]) {
      listener(args[0], args[1])
    }
  }

  destroy(): void {
    this.emit('destroy', [{ added: [], updated: [], removed: [] }, this])
    this.setLocalState(null)
    this.listeners.clear()
    this.doc.off?.('destroy', this.destroyHandler)
    if (this.checkInterval !== null) {
      clearInterval(this.checkInterval)
    }
  }

  getLocalState(): Record<string, unknown> | null {
    return this.states.get(this.clientID) ?? null
  }

  setLocalState(state: Record<string, unknown> | null): void {
    const clientID = this.clientID
    const currLocalMeta = this.meta.get(clientID)
    const clock = currLocalMeta === undefined ? 0 : currLocalMeta.clock + 1
    const prevState = this.states.get(clientID)
    if (state === null) {
      this.states.delete(clientID)
    } else {
      this.states.set(clientID, state)
    }
    this.meta.set(clientID, {
      clock,
      lastUpdated: Date.now(),
    })
    const added: number[] = []
    const updated: number[] = []
    const filteredUpdated: number[] = []
    const removed: number[] = []
    if (state === null) {
      removed.push(clientID)
    } else if (prevState === undefined) {
      added.push(clientID)
    } else {
      updated.push(clientID)
      if (JSON.stringify(prevState) !== JSON.stringify(state)) {
        filteredUpdated.push(clientID)
      }
    }
    if (added.length > 0 || filteredUpdated.length > 0 || removed.length > 0) {
      this.emit('change', [{ added, updated: filteredUpdated, removed }, 'local'])
    }
    this.emit('update', [{ added, updated, removed }, 'local'])
  }

  setLocalStateField(field: string, value: unknown): void {
    const state = this.getLocalState()
    if (state !== null) {
      this.setLocalState({
        ...state,
        [field]: value,
      })
    }
  }

  getStates(): Map<number, Record<string, unknown>> {
    return this.states
  }
}

export function removeAwarenessStates(
  awareness: Awareness,
  clients: number[],
  origin: unknown,
): void {
  const removed: number[] = []
  for (const clientID of clients) {
    if (!awareness.states.has(clientID)) continue
    awareness.states.delete(clientID)
    if (clientID === awareness.clientID) {
      const curMeta = awareness.meta.get(clientID)
      awareness.meta.set(clientID, {
        clock: (curMeta?.clock ?? 0) + 1,
        lastUpdated: Date.now(),
      })
    }
    removed.push(clientID)
  }
  if (removed.length > 0) {
    awareness.emit('change', [{ added: [], updated: [], removed }, origin])
    awareness.emit('update', [{ added: [], updated: [], removed }, origin])
  }
}

export function encodeAwarenessUpdate(
  awareness: Awareness,
  clients: number[],
  states: Map<number, Record<string, unknown>> = awareness.states,
): Uint8Array {
  const writer = new BinaryWriter()
  writer.writeVarUint(clients.length)
  for (const clientID of clients) {
    const state = states.get(clientID)
    const clock = awareness.meta.get(clientID)?.clock ?? 0
    writer.writeVarUint(clientID)
    writer.writeVarUint(clock)
    writer.writeVarString(state === undefined ? 'null' : JSON.stringify(state))
  }
  return writer.toUint8Array()
}

export function applyAwarenessUpdate(
  awareness: Awareness,
  update: Uint8Array,
  origin: unknown,
): void {
  const reader = new BinaryReader(update)
  const timestamp = Date.now()
  const added: number[] = []
  const updated: number[] = []
  const filteredUpdated: number[] = []
  const removed: number[] = []
  const count = reader.readVarUint()
  for (let i = 0; i < count; i += 1) {
    const clientID = reader.readVarUint()
    let clock = reader.readVarUint()
    const rawState = reader.readVarString()
    const state = JSON.parse(rawState) as Record<string, unknown> | null
    const clientMeta = awareness.meta.get(clientID)
    const prevState = awareness.states.get(clientID)
    const currClock = clientMeta === undefined ? 0 : clientMeta.clock
    if (
      currClock < clock ||
      (currClock === clock && state === null && awareness.states.has(clientID))
    ) {
      if (state === null) {
        if (clientID === awareness.clientID && awareness.getLocalState() !== null) {
          clock += 1
        } else {
          awareness.states.delete(clientID)
        }
      } else {
        awareness.states.set(clientID, state)
      }
      awareness.meta.set(clientID, {
        clock,
        lastUpdated: timestamp,
      })
      if (clientMeta === undefined && state !== null) {
        added.push(clientID)
      } else if (clientMeta !== undefined && state === null) {
        removed.push(clientID)
      } else if (state !== null) {
        if (JSON.stringify(state) !== JSON.stringify(prevState)) {
          filteredUpdated.push(clientID)
        }
        updated.push(clientID)
      }
    }
  }
  if (added.length > 0 || filteredUpdated.length > 0 || removed.length > 0) {
    awareness.emit('change', [{ added, updated: filteredUpdated, removed }, origin])
  }
  if (added.length > 0 || updated.length > 0 || removed.length > 0) {
    awareness.emit('update', [{ added, updated, removed }, origin])
  }
}
