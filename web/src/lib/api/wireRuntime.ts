/**
 * The field primitives of the WebSocket wire format (FR-WS, DR-0052):
 * little-endian integers, 16-byte ids, length-prefixed text and bytes. The
 * messages built from them are generated into `wire.ts` from
 * `src/controller/websocket.protocol`.
 */

const ID_BYTES = 16

const HEX = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, '0'),
)

/**
 * The few documents a tab works with recur in every frame: their id strings
 * are kept in a small table keyed by the id's bytes, so a recurring id costs
 * four comparisons instead of building a string.
 */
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

/** The 16 bytes of a document id, kept for the ids this tab sends to. */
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

/**
 * Section names, ids, and update ids are short ASCII: building them from
 * their bytes is faster than a `TextDecoder` call. Anything longer or not
 * ASCII goes through the decoder.
 */
const SHORT_ASCII = 32

/** Reads the fields of the messages of one frame. */
export class FrameReader {
  private readonly view: DataView
  private at = 0

  constructor(private readonly frame: Uint8Array) {
    this.view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  }

  get done(): boolean {
    return this.at >= this.frame.length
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

  bool(): boolean {
    return this.frame[this.take(1)] === 1
  }

  /** Whether an optional field follows. */
  present(): boolean {
    return this.frame[this.take(1)] === 1
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true)
  }

  /** An `i64` within ±2^53, exact as a number. */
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

  /** A view of the frame, not a copy. */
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

/** Writes the fields of messages into one frame. */
export class FrameWriter {
  private buffer: Uint8Array<ArrayBuffer>
  private view: DataView
  private at = 0

  /** `capacity` is a hint; the frame grows past it when it must. */
  constructor(capacity: number) {
    this.buffer = new Uint8Array(capacity)
    this.view = new DataView(this.buffer.buffer)
  }

  /**
   * Room for `length` more bytes, growing the frame when needed; returns
   * where they start. Call it before reading `buffer` or `view`, which it
   * may replace.
   */
  private reserve(length: number): number {
    const at = this.at
    if (at + length > this.buffer.length) {
      const grown = new Uint8Array(Math.max(this.buffer.length * 2, at + length))
      grown.set(this.buffer.subarray(0, at))
      this.buffer = grown
      this.view = new DataView(grown.buffer)
    }
    this.at = at + length
    return at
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
    this.view.setUint32(at, value, true)
  }

  i64(value: number): void {
    const at = this.reserve(8)
    this.view.setBigInt64(at, BigInt(value), true)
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
    // At most three bytes per UTF-16 code unit; the length is filled in
    // once the text is written.
    const start = this.reserve(4 + text.length * 3)
    const { written } = utf8Encoder.encodeInto(
      text,
      this.buffer.subarray(start + 4, this.at),
    )
    this.view.setUint32(start, written, true)
    this.at = start + 4 + written
  }

  json(value: unknown): void {
    this.str(JSON.stringify(value) ?? 'null')
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.subarray(0, this.at)
  }
}
