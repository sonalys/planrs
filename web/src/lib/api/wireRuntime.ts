const ID_BYTES = 16

const HEX = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, '0'),
)

const ID_CACHE_SLOTS = 256
const cachedIdWords = new Uint32Array(ID_CACHE_SLOTS * 4)
const cachedIds: Array<string | undefined> = new Array(ID_CACHE_SLOTS)

function idAt(bytes: Uint8Array, view: DataView, at: number): string {
  const a = view.getUint32(at, true)
  const b = view.getUint32(at + 4, true)
  const c = view.getUint32(at + 8, true)
  const d = view.getUint32(at + 12, true)
  const slot = (a ^ b ^ c ^ d ^ (d >>> 8)) & (ID_CACHE_SLOTS - 1)
  const base = slot * 4
  const cached = cachedIds[slot]
  if (
    cached !== undefined &&
    cachedIdWords[base] === a &&
    cachedIdWords[base + 1] === b &&
    cachedIdWords[base + 2] === c &&
    cachedIdWords[base + 3] === d
  ) {
    return cached
  }
  const id =
    HEX[bytes[at]] +
    HEX[bytes[at + 1]] +
    HEX[bytes[at + 2]] +
    HEX[bytes[at + 3]] +
    '-' +
    HEX[bytes[at + 4]] +
    HEX[bytes[at + 5]] +
    '-' +
    HEX[bytes[at + 6]] +
    HEX[bytes[at + 7]] +
    '-' +
    HEX[bytes[at + 8]] +
    HEX[bytes[at + 9]] +
    '-' +
    HEX[bytes[at + 10]] +
    HEX[bytes[at + 11]] +
    HEX[bytes[at + 12]] +
    HEX[bytes[at + 13]] +
    HEX[bytes[at + 14]] +
    HEX[bytes[at + 15]]
  cachedIdWords[base] = a
  cachedIdWords[base + 1] = b
  cachedIdWords[base + 2] = c
  cachedIdWords[base + 3] = d
  cachedIds[slot] = id
  return id
}

const ID_BYTES_CACHE_LIMIT = 4096
const idBytesCache = new Map<string, Uint8Array>()

export function documentIdBytes(id: string): Uint8Array {
  const cached = idBytesCache.get(id)
  if (cached) return cached
  const compact = id.replaceAll('-', '')
  if (compact.length !== 32 || !/^[0-9a-f]+$/i.test(compact)) {
    throw new Error(`Invalid document id: ${id}`)
  }
  const bytes = new Uint8Array(ID_BYTES)
  for (let index = 0; index < ID_BYTES; index += 1) {
    bytes[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16)
  }
  if (idBytesCache.size >= ID_BYTES_CACHE_LIMIT) idBytesCache.clear()
  idBytesCache.set(id, bytes)
  return bytes
}

const utf8Decoder = new TextDecoder()
const utf8Encoder = new TextEncoder()

const SHORT_ASCII = 32

export class FrameReader {
  private readonly view: DataView
  private at = 0

  constructor(private readonly frame: Uint8Array) {
    this.view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  }

  get done(): boolean {
    return this.at >= this.frame.length
  }

  get offset(): number {
    return this.at
  }

  private take(length: number): number {
    const at = this.at
    if (at + length > this.frame.length) {
      throw new Error('The message ends early')
    }
    this.at = at + length
    return at
  }

  u8(): number {
    return this.frame[this.take(1)]
  }

  private flag(): boolean {
    const byte = this.frame[this.take(1)]
    if (byte > 1) throw new Error(`${byte} is not a flag`)
    return byte === 1
  }

  bool(): boolean {
    return this.flag()
  }

  present(): boolean {
    return this.flag()
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true)
  }

  i64(): number {
    const at = this.take(8)
    return (
      this.view.getUint32(at, true) +
      this.view.getInt32(at + 4, true) * 4294967296
    )
  }

  id(): string {
    return idAt(this.frame, this.view, this.take(ID_BYTES))
  }

  bytes(): Uint8Array {
    const length = this.u32()
    const at = this.take(length)
    return this.frame.subarray(at, at + length)
  }

  str(): string {
    const length = this.u32()
    const at = this.take(length)
    const frame = this.frame
    if (length <= SHORT_ASCII) {
      let text = ''
      for (let index = at; index < at + length; index += 1) {
        const byte = frame[index]
        if (byte >= 0x80) {
          return utf8Decoder.decode(frame.subarray(at, at + length))
        }
        text += String.fromCharCode(byte)
      }
      return text
    }
    return utf8Decoder.decode(frame.subarray(at, at + length))
  }

  json(): unknown {
    return JSON.parse(this.str())
  }

  list<T>(read: () => T): T[] {
    const count = this.u32()
    const items: T[] = []
    for (let index = 0; index < count; index += 1) items.push(read())
    return items
  }
}

export interface FrameSink {
  send(frame: Uint8Array<ArrayBuffer>): void
}

let scratch = new Uint8Array(1024)
let scratchInUse = false

const SCRATCH_LIMIT = 64 * 1024

export class FrameWriter {
  private buffer: Uint8Array<ArrayBuffer>
  private readonly shared: boolean
  private at = 0

  constructor(capacity: number) {
    this.shared = !scratchInUse
    if (this.shared) {
      scratchInUse = true
      if (scratch.length < capacity) scratch = new Uint8Array(capacity)
      this.buffer = scratch
    } else {
      this.buffer = new Uint8Array(capacity)
    }
  }

  private reserve(length: number): number {
    const at = this.at
    if (at + length > this.buffer.length) {
      const grown = new Uint8Array(
        Math.max(this.buffer.length * 2, at + length),
      )
      grown.set(this.buffer.subarray(0, at))
      this.buffer = grown
    }
    this.at = at + length
    return at
  }

  private putU32(at: number, value: number): void {
    const buffer = this.buffer
    buffer[at] = value
    buffer[at + 1] = value >>> 8
    buffer[at + 2] = value >>> 16
    buffer[at + 3] = value >>> 24
  }

  u8(value: number): void {
    const at = this.reserve(1)
    this.buffer[at] = value
  }

  bool(value: boolean): void {
    const at = this.reserve(1)
    this.buffer[at] = value ? 1 : 0
  }

  u32(value: number): void {
    const at = this.reserve(4)
    this.putU32(at, value)
  }

  i64(value: number): void {
    const at = this.reserve(8)
    const high = Math.floor(value / 4294967296)
    this.putU32(at, value - high * 4294967296)
    this.putU32(at + 4, high >>> 0)
  }

  id(documentId: string): void {
    const at = this.reserve(ID_BYTES)
    this.buffer.set(documentIdBytes(documentId), at)
  }

  bytes(value: Uint8Array): void {
    this.u32(value.length)
    const at = this.reserve(value.length)
    this.buffer.set(value, at)
  }

  str(text: string): void {
    const length = text.length
    if (length <= SHORT_ASCII) {
      const start = this.reserve(4 + length)
      const buffer = this.buffer
      let index = 0
      for (; index < length; index += 1) {
        const code = text.charCodeAt(index)
        if (code >= 0x80) break
        buffer[start + 4 + index] = code
      }
      if (index === length) {
        this.putU32(start, length)
        return
      }
      this.at = start
    }
    const start = this.reserve(4 + length * 3)
    const { written } = utf8Encoder.encodeInto(
      text,
      this.buffer.subarray(start + 4, this.at),
    )
    this.putU32(start, written)
    this.at = start + 4 + written
  }

  json(value: unknown): void {
    const text = JSON.stringify(value)
    if (text === undefined) throw new Error('The value has no JSON text')
    this.str(text)
  }

  private released = false

  private release(): void {
    if (this.released) return
    this.released = true
    if (!this.shared) return
    if (this.buffer.length <= SCRATCH_LIMIT) scratch = this.buffer
    scratchInUse = false
  }

  discard(): void {
    this.release()
  }

  get length(): number {
    return this.at
  }

  sendPrefixTo(sink: FrameSink, end: number): void {
    try {
      sink.send(this.buffer.subarray(0, end))
    } catch (error) {
      this.release()
      throw error
    }
    this.buffer.copyWithin(0, end, this.at)
    this.at -= end
  }

  finish(): Uint8Array<ArrayBuffer> {
    const frame = this.buffer.slice(0, this.at)
    this.release()
    return frame
  }

  sendTo(sink: FrameSink): void {
    try {
      sink.send(this.buffer.subarray(0, this.at))
    } finally {
      this.release()
    }
  }
}
