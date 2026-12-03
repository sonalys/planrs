/**
 * The browser's side of the WebSocket wire format (FR-WS, DR-0052): every
 * frame is binary and holds one or more tagged messages, laid out for the
 * time it takes to encode and decode them. The server's codec is
 * `src/controller/ws_protocol.rs`; both are checked against
 * `wire.vectors.json` (NFR-WS-001).
 */
import type { AccessRelation } from '@/lib/models/types'

/** The layout this build speaks; the server's `WIRE_VERSION` is the same. */
export const WIRE_VERSION = 1

/**
 * The server closes a connection that speaks another wire version with this
 * code (FR-WS-002).
 */
export const WIRE_MISMATCH_CLOSE_CODE = 4426

export type SubscriptionMode =
  | { kind: 'stream' }
  | { kind: 'document' }
  | { kind: 'sections'; sections: string[] }

interface UpdateMessage {
  type: 'update'
  document_id: string
  /** A Yrs update, or one `YRSCHNK1` chunk of one. */
  payload: Uint8Array
}

interface AwarenessMessage {
  type: 'awareness'
  document_id: string
  /** A Yjs awareness update. */
  update: Uint8Array
}

export interface SubscribedMessage {
  type: 'subscribed'
  document_id: string
  scope: SubscriptionMode['kind']
  last_event_id: number
  sections?: string[]
}

export interface DocumentEventMessage {
  type: 'document_event'
  document_id: string
  id: number
  actor_id?: string
  /** Server timestamp of the persisted update; absent on a resync event. */
  created_at?: string
  resync: boolean
}

export interface SectionEventMessage {
  type: 'section_event'
  document_id: string
  id: number
  section: string
  present: boolean
  value?: unknown
}

export interface SectionMessage {
  type: 'section'
  document_id: string
  section: string
  present: boolean
  value?: unknown
}

/**
 * FR-COLLAB-018: the answer to a binary update the server stored, naming it
 * by its update id (`updateId`).
 */
export interface UpdateAckMessage {
  type: 'update_ack'
  document_id: string
  update_id: string
  id: number
}

/**
 * FR-COLLAB-018: the answer to a binary update the server did not store.
 * `retry` is false only when the server will never store it as sent.
 * `update_id` is null only when no complete update reached the server: a
 * chunked transfer that broke off, or one over the size limit.
 */
export interface UpdateRejectedMessage {
  type: 'update_rejected'
  document_id: string
  update_id: string | null
  message: string
  retry: boolean
}

interface AwarenessRequestMessage {
  type: 'awareness_request'
  document_id: string
}

/**
 * Authoritative relation snapshot for this connection. Sent on connect and
 * whenever an admin changes a grant; it keeps the local WASM auth model in
 * sync without polling.
 */
interface AccessChangedMessage {
  type: 'access_changed'
  relations: AccessRelation[]
}

interface ErrorMessage {
  type: 'error'
  document_id?: string
  message: string
}

export type ServerMessage =
  | UpdateMessage
  | AwarenessMessage
  | SubscribedMessage
  | DocumentEventMessage
  | SectionEventMessage
  | SectionMessage
  | UpdateAckMessage
  | UpdateRejectedMessage
  | AwarenessRequestMessage
  | AccessChangedMessage
  | ErrorMessage

/** A command for one document, as the hub sends it. */
export type ClientMessage =
  | { type: 'subscribe'; document_id: string; mode: SubscriptionMode }
  | { type: 'unsubscribe'; document_id: string; mode: SubscriptionMode }
  | { type: 'awareness_request'; document_id: string }
  | { type: 'get_section'; document_id: string; section: string }
  | {
      type: 'set_section'
      document_id: string
      operation: { section: string; value: unknown }
    }
  | {
      type: 'define_shape'
      document_id: string
      name: string
      sections: Record<string, unknown>
    }

const CLIENT_UPDATE = 1
const CLIENT_AWARENESS = 2
const CLIENT_SUBSCRIBE = 3
const CLIENT_UNSUBSCRIBE = 4
const CLIENT_AWARENESS_REQUEST = 5
const CLIENT_GET_SECTION = 6
const CLIENT_SET_SECTION = 7
const CLIENT_DEFINE_SHAPE = 8

const SERVER_UPDATE = 1
const SERVER_AWARENESS = 2
const SERVER_SUBSCRIBED = 3
const SERVER_DOCUMENT_EVENT = 4
const SERVER_SECTION_EVENT = 5
const SERVER_SECTION = 6
const SERVER_UPDATE_ACK = 7
const SERVER_UPDATE_REJECTED = 8
const SERVER_AWARENESS_REQUEST = 9
const SERVER_ACCESS_CHANGED = 10
const SERVER_ERROR = 11

const MODES: ReadonlyArray<SubscriptionMode['kind']> = [
  'stream',
  'document',
  'sections',
]

const ID_BYTES = 16
/** Tag, document id, and length of a message that carries bytes. */
const BYTES_MESSAGE_HEAD = 1 + ID_BYTES + 4

// ---------------------------------------------------------------------------
// Document ids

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

// ---------------------------------------------------------------------------
// Reading frames from the server

const utf8Decoder = new TextDecoder()
/**
 * Section names, ids, and update ids are short ASCII: building them from
 * their bytes is faster than a `TextDecoder` call. Anything longer or not
 * ASCII goes through the decoder.
 */
const SHORT_ASCII = 32

class FrameReader {
  readonly view: DataView
  at = 0

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  get done(): boolean {
    return this.at >= this.bytes.length
  }

  private need(length: number): number {
    const at = this.at
    if (at + length > this.bytes.length) {
      throw new Error('The server sent a message that ends early')
    }
    this.at = at + length
    return at
  }

  u8(): number {
    return this.bytes[this.need(1)]
  }

  bool(): boolean {
    return this.bytes[this.need(1)] === 1
  }

  u32(): number {
    return this.view.getUint32(this.need(4), true)
  }

  /** An `i64` within ±2^53, exact as a number. */
  i64(): number {
    const at = this.need(8)
    return (
      this.view.getUint32(at, true) + this.view.getInt32(at + 4, true) * 4294967296
    )
  }

  id(): string {
    return idAt(this.bytes, this.view, this.need(ID_BYTES))
  }

  /** A view of the bytes, not a copy. */
  bytesField(): Uint8Array {
    const length = this.u32()
    const at = this.need(length)
    return this.bytes.subarray(at, at + length)
  }

  str(): string {
    const length = this.u32()
    const at = this.need(length)
    const bytes = this.bytes
    if (length <= SHORT_ASCII) {
      let text = ''
      for (let index = at; index < at + length; index += 1) {
        const byte = bytes[index]
        if (byte >= 0x80) return utf8Decoder.decode(bytes.subarray(at, at + length))
        text += String.fromCharCode(byte)
      }
      return text
    }
    return utf8Decoder.decode(bytes.subarray(at, at + length))
  }

  json(): unknown {
    return JSON.parse(this.str())
  }

  present(): boolean {
    return this.u8() === 1
  }

  strings(): string[] {
    const count = this.u32()
    const values: string[] = []
    for (let index = 0; index < count; index += 1) values.push(this.str())
    return values
  }

  message(): ServerMessage {
    const tag = this.u8()
    switch (tag) {
      case SERVER_ACCESS_CHANGED: {
        const count = this.u32()
        const relations: AccessRelation[] = []
        for (let index = 0; index < count; index += 1) {
          relations.push({
            subject_id: this.str(),
            object_type: this.str(),
            object_id: this.str(),
            relation: this.str(),
          } as AccessRelation)
        }
        return { type: 'access_changed', relations }
      }
      case SERVER_ERROR: {
        const document_id = this.present() ? this.id() : undefined
        return { type: 'error', document_id, message: this.str() }
      }
    }
    const document_id = this.id()
    switch (tag) {
      case SERVER_UPDATE:
        return { type: 'update', document_id, payload: this.bytesField() }
      case SERVER_AWARENESS:
        return { type: 'awareness', document_id, update: this.bytesField() }
      case SERVER_SUBSCRIBED: {
        const scope = MODES[this.u8()]
        if (scope === undefined) throw new Error('The server sent an unknown scope')
        const last_event_id = this.i64()
        const sections = this.present() ? this.strings() : undefined
        return { type: 'subscribed', document_id, scope, last_event_id, sections }
      }
      case SERVER_DOCUMENT_EVENT: {
        const id = this.i64()
        const actor_id = this.present() ? this.id() : undefined
        const created_at = this.present() ? this.str() : undefined
        return {
          type: 'document_event',
          document_id,
          id,
          actor_id,
          created_at,
          resync: this.bool(),
        }
      }
      case SERVER_SECTION_EVENT: {
        const id = this.i64()
        const section = this.str()
        const present = this.present()
        const value = present ? this.json() : undefined
        return { type: 'section_event', document_id, id, section, present, value }
      }
      case SERVER_SECTION: {
        const section = this.str()
        const present = this.present()
        const value = present ? this.json() : undefined
        return { type: 'section', document_id, section, present, value }
      }
      case SERVER_UPDATE_ACK: {
        const update_id = this.str()
        return { type: 'update_ack', document_id, update_id, id: this.i64() }
      }
      case SERVER_UPDATE_REJECTED: {
        const update_id = this.present() ? this.str() : null
        const message = this.str()
        return {
          type: 'update_rejected',
          document_id,
          update_id,
          message,
          retry: this.bool(),
        }
      }
      case SERVER_AWARENESS_REQUEST:
        return { type: 'awareness_request', document_id }
      default:
        throw new Error(`The server sent an unknown message ${tag}`)
    }
  }
}

/**
 * Every message of a frame from the server, in order (FR-WS-004). Bytes in
 * `update` and `awareness` messages are views of `frame`. Throws when the
 * frame cannot be read.
 */
export function decodeServerFrame(frame: Uint8Array): ServerMessage[] {
  const reader = new FrameReader(frame)
  const messages: ServerMessage[] = []
  while (!reader.done) messages.push(reader.message())
  return messages
}

// ---------------------------------------------------------------------------
// Writing messages to the server

const utf8Encoder = new TextEncoder()

class MessageWriter {
  private bytes: Uint8Array<ArrayBuffer>
  private view: DataView
  private at = 0

  /** `capacity` is an upper bound of what will be written. */
  constructor(capacity: number) {
    this.bytes = new Uint8Array(capacity)
    this.view = new DataView(this.bytes.buffer)
  }

  u8(value: number): void {
    this.bytes[this.at] = value
    this.at += 1
  }

  u32(value: number): void {
    this.view.setUint32(this.at, value, true)
    this.at += 4
  }

  id(documentId: string): void {
    this.bytes.set(documentIdBytes(documentId), this.at)
    this.at += ID_BYTES
  }

  bytesField(bytes: Uint8Array): void {
    this.u32(bytes.length)
    this.bytes.set(bytes, this.at)
    this.at += bytes.length
  }

  str(text: string): void {
    const start = this.at
    const { written } = utf8Encoder.encodeInto(
      text,
      this.bytes.subarray(start + 4),
    )
    this.view.setUint32(start, written, true)
    this.at = start + 4 + written
  }

  mode(mode: SubscriptionMode): void {
    if (mode.kind === 'stream') {
      this.u8(0)
    } else if (mode.kind === 'document') {
      this.u8(1)
    } else {
      this.u8(2)
      this.u32(mode.sections.length)
      for (const section of mode.sections) this.str(section)
    }
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.bytes.subarray(0, this.at)
  }
}

/** An upper bound of the bytes `text` takes as a `str` field. */
function strBound(text: string): number {
  return 4 + text.length * 3
}

function modeBound(mode: SubscriptionMode): number {
  if (mode.kind !== 'sections') return 1
  let bound = 5
  for (const section of mode.sections) bound += strBound(section)
  return bound
}

/** One command in a frame of its own (FR-WS-004). */
export function encodeClientMessage(message: ClientMessage): Uint8Array<ArrayBuffer> {
  const head = 1 + ID_BYTES
  switch (message.type) {
    case 'subscribe':
    case 'unsubscribe': {
      const writer = new MessageWriter(head + modeBound(message.mode))
      writer.u8(message.type === 'subscribe' ? CLIENT_SUBSCRIBE : CLIENT_UNSUBSCRIBE)
      writer.id(message.document_id)
      writer.mode(message.mode)
      return writer.finish()
    }
    case 'awareness_request': {
      const writer = new MessageWriter(head)
      writer.u8(CLIENT_AWARENESS_REQUEST)
      writer.id(message.document_id)
      return writer.finish()
    }
    case 'get_section': {
      const writer = new MessageWriter(head + strBound(message.section))
      writer.u8(CLIENT_GET_SECTION)
      writer.id(message.document_id)
      writer.str(message.section)
      return writer.finish()
    }
    case 'set_section': {
      const value = JSON.stringify(message.operation.value) ?? 'null'
      const writer = new MessageWriter(
        head + strBound(message.operation.section) + strBound(value),
      )
      writer.u8(CLIENT_SET_SECTION)
      writer.id(message.document_id)
      writer.str(message.operation.section)
      writer.str(value)
      return writer.finish()
    }
    case 'define_shape': {
      const sections = JSON.stringify(message.sections)
      const writer = new MessageWriter(
        head + strBound(message.name) + strBound(sections),
      )
      writer.u8(CLIENT_DEFINE_SHAPE)
      writer.id(message.document_id)
      writer.str(message.name)
      writer.str(sections)
      return writer.finish()
    }
  }
}

function bytesMessage(
  tag: number,
  documentId: string,
  bytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const writer = new MessageWriter(BYTES_MESSAGE_HEAD + bytes.length)
  writer.u8(tag)
  writer.id(documentId)
  writer.bytesField(bytes)
  return writer.finish()
}

/** A Yrs update, or one `YRSCHNK1` chunk of one, in a frame of its own. */
export function encodeUpdateMessage(
  documentId: string,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return bytesMessage(CLIENT_UPDATE, documentId, payload)
}

/** A Yjs awareness update in a frame of its own (FR-WS-006). */
export function encodeAwarenessMessage(
  documentId: string,
  update: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return bytesMessage(CLIENT_AWARENESS, documentId, update)
}
