/**
 * The server's side of the WebSocket wire format (FR-WS), for tests that
 * play the server: frames are built from messages in the shape the browser
 * decodes them into, and what the browser sent is read back into the same
 * shapes. `wire.test.ts` checks both against the shared vectors.
 */
import { documentIdBytes } from '@/lib/api/wire'

type Message = { type: string } & Record<string, unknown>

const SERVER_TAGS: Record<string, number> = {
  update: 1,
  awareness: 2,
  subscribed: 3,
  document_event: 4,
  section_event: 5,
  section: 6,
  update_ack: 7,
  update_rejected: 8,
  awareness_request: 9,
  access_changed: 10,
  error: 11,
}

const MODES = ['stream', 'document', 'sections'] as const

const encoder = new TextEncoder()
const decoder = new TextDecoder()

class Writer {
  private bytes = new Uint8Array(256)
  private length = 0

  private reserve(extra: number): void {
    if (this.length + extra <= this.bytes.length) return
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.length + extra))
    grown.set(this.bytes.subarray(0, this.length))
    this.bytes = grown
  }

  raw(bytes: Uint8Array): void {
    this.reserve(bytes.length)
    this.bytes.set(bytes, this.length)
    this.length += bytes.length
  }

  u8(value: number): void {
    this.raw(Uint8Array.of(value))
  }

  u32(value: number): void {
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setUint32(0, value, true)
    this.raw(bytes)
  }

  i64(value: number): void {
    const bytes = new Uint8Array(8)
    new DataView(bytes.buffer).setBigInt64(0, BigInt(value), true)
    this.raw(bytes)
  }

  id(value: unknown): void {
    this.raw(documentIdBytes(String(value)))
  }

  bytesField(value: Uint8Array): void {
    this.u32(value.length)
    this.raw(value)
  }

  str(value: unknown): void {
    this.bytesField(encoder.encode(String(value)))
  }

  opt<T>(value: T | null | undefined, write: (value: T) => void): void {
    if (value === undefined || value === null) {
      this.u8(0)
      return
    }
    this.u8(1)
    write(value)
  }

  finish(): Uint8Array {
    return this.bytes.slice(0, this.length)
  }
}

function base64Bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  return Uint8Array.from(atob(String(value)), (char) => char.charCodeAt(0))
}

/** A section's value; a present section without one is JSON null. */
function writeValue(writer: Writer, present: boolean, value: unknown): void {
  if (!present) {
    writer.u8(0)
    return
  }
  writer.u8(1)
  writer.str(JSON.stringify(value) ?? 'null')
}

/**
 * A frame holding `messages`, as the server writes it. `update` takes a
 * `payload` and `awareness` an `update`, as bytes or base64; a section's
 * value is sent when `present` is true (or, without `present`, when it has
 * one).
 */
export function encodeServerFrame(messages: ReadonlyArray<Message>): Uint8Array {
  const writer = new Writer()
  for (const message of messages) {
    const tag = SERVER_TAGS[message.type]
    if (tag === undefined) throw new Error(`No server message ${message.type}`)
    writer.u8(tag)
    switch (message.type) {
      case 'access_changed': {
        const relations = (message.relations ?? []) as Array<Record<string, unknown>>
        writer.u32(relations.length)
        for (const relation of relations) {
          writer.str(relation.subject_id)
          writer.str(relation.object_type)
          writer.str(relation.object_id)
          writer.str(relation.relation)
        }
        continue
      }
      case 'error':
        writer.opt(message.document_id, (id) => writer.id(id))
        writer.str(message.message ?? '')
        continue
    }
    writer.id(message.document_id)
    const present = (message.present ?? message.value !== undefined) as boolean
    switch (message.type) {
      case 'update':
        writer.bytesField(base64Bytes(message.payload))
        break
      case 'awareness':
        writer.bytesField(base64Bytes(message.update))
        break
      case 'subscribed': {
        const scope = MODES.indexOf(message.scope as (typeof MODES)[number])
        if (scope < 0) throw new Error(`No scope ${String(message.scope)}`)
        writer.u8(scope)
        writer.i64(Number(message.last_event_id ?? 0))
        writer.opt(message.sections as string[] | undefined, (sections) => {
          writer.u32(sections.length)
          for (const section of sections) writer.str(section)
        })
        break
      }
      case 'document_event':
        writer.i64(Number(message.id ?? 0))
        writer.opt(message.actor_id, (actor) => writer.id(actor))
        writer.opt(message.created_at, (time) => writer.str(time))
        writer.u8(message.resync ? 1 : 0)
        break
      case 'section_event':
        writer.i64(Number(message.id ?? 0))
        writer.str(message.section)
        writeValue(writer, present, message.value)
        break
      case 'section':
        writer.str(message.section)
        writeValue(writer, present, message.value)
        break
      case 'update_ack':
        writer.str(message.update_id)
        writer.i64(Number(message.id ?? 0))
        break
      case 'update_rejected':
        writer.opt(message.update_id, (id) => writer.str(id))
        writer.str(message.message ?? '')
        writer.u8(message.retry ? 1 : 0)
        break
      case 'awareness_request':
        break
    }
  }
  return writer.finish()
}

class Reader {
  private readonly view: DataView
  at = 0

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  get done(): boolean {
    return this.at >= this.bytes.length
  }

  u8(): number {
    if (this.at >= this.bytes.length) throw new Error('The frame ends early')
    return this.bytes[this.at++]
  }

  u32(): number {
    const value = this.view.getUint32(this.at, true)
    this.at += 4
    return value
  }

  id(): string {
    const hex = Array.from(this.bytes.subarray(this.at, this.at + 16), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    this.at += 16
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }

  bytesField(): Uint8Array {
    const length = this.u32()
    const bytes = this.bytes.slice(this.at, this.at + length)
    this.at += length
    return bytes
  }

  str(): string {
    return decoder.decode(this.bytesField())
  }

  mode(): Record<string, unknown> {
    const kind = MODES[this.u8()]
    if (kind !== 'sections') return { kind }
    const count = this.u32()
    const sections: string[] = []
    for (let index = 0; index < count; index += 1) sections.push(this.str())
    return { kind, sections }
  }
}

/**
 * The messages of a frame the browser sent, in its command shape: an update
 * as `{ type: 'update', document_id, payload }`, awareness as
 * `{ type: 'awareness', document_id, update }` with bytes.
 */
export function decodeClientFrame(frame: Uint8Array): Message[] {
  const reader = new Reader(frame)
  const messages: Message[] = []
  while (!reader.done) {
    const tag = reader.u8()
    const document_id = reader.id()
    switch (tag) {
      case 1:
        messages.push({ type: 'update', document_id, payload: reader.bytesField() })
        break
      case 2:
        messages.push({ type: 'awareness', document_id, update: reader.bytesField() })
        break
      case 3:
      case 4:
        messages.push({
          type: tag === 3 ? 'subscribe' : 'unsubscribe',
          document_id,
          mode: reader.mode(),
        })
        break
      case 5:
        messages.push({ type: 'awareness_request', document_id })
        break
      case 6:
        messages.push({ type: 'get_section', document_id, section: reader.str() })
        break
      case 7: {
        const section = reader.str()
        const value: unknown = JSON.parse(reader.str())
        messages.push({ type: 'set_section', document_id, operation: { section, value } })
        break
      }
      case 8: {
        const name = reader.str()
        const sections: unknown = JSON.parse(reader.str())
        messages.push({ type: 'define_shape', document_id, name, sections })
        break
      }
      default:
        throw new Error(`No client message ${tag}`)
    }
  }
  return messages
}

/** Bytes as an `ArrayBuffer` of their own, as a WebSocket delivers them. */
function frameBuffer(frame: Uint8Array): ArrayBuffer {
  return frame.slice().buffer
}

function idOf(bytes: Uint8Array): string {
  const hex = Array.from(bytes.subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A `message` event carrying `messages` in one frame, as the server sends them. */
export function serverFrameEvent(...messages: Message[]): MessageEvent {
  return new MessageEvent('message', { data: frameBuffer(encodeServerFrame(messages)) })
}

/**
 * A `message` event carrying one update message, from a document id
 * followed by the update or chunk.
 */
export function updateFrameEvent(frame: ArrayBuffer | Uint8Array): MessageEvent {
  const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame)
  return serverFrameEvent({
    type: 'update',
    document_id: idOf(bytes),
    payload: bytes.subarray(16),
  })
}

function sentFrames(sent: readonly unknown[]): Uint8Array[] {
  return sent.flatMap((data) => {
    if (data instanceof Uint8Array) return [data]
    if (data instanceof ArrayBuffer) return [new Uint8Array(data)]
    return []
  })
}

function sentMessages(sent: readonly unknown[]): Message[] {
  return sentFrames(sent).flatMap((frame) => decodeClientFrame(frame))
}

/** The messages a fake socket was sent, other than updates, in their JSON shape. */
export function sentCommands(sent: readonly unknown[]): Message[] {
  return sentMessages(sent).filter((message) => message.type !== 'update')
}

/**
 * The updates a fake socket was sent, each as its document id followed by
 * the update or chunk.
 */
export function sentUpdates(sent: readonly unknown[]): Uint8Array[] {
  return sentMessages(sent)
    .filter((message) => message.type === 'update')
    .map((message) => {
      const payload = message.payload as Uint8Array
      const bytes = new Uint8Array(16 + payload.length)
      bytes.set(documentIdBytes(String(message.document_id)))
      bytes.set(payload, 16)
      return bytes
    })
}
