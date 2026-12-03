import { describe, expect, it } from 'vitest'
import { decodeClientFrame, encodeServerFrame } from '@/test/wireCodec'
import vectorsText from './wire.vectors.json?raw'
import {
  type ClientMessage,
  decodeServerFrame,
  encodeClientMessage,
  sendClientMessages,
  type ServerMessage,
  WIRE_VERSION,
} from './wire'
import { documentIdBytes, FrameReader, FrameWriter } from './wireRuntime'

interface Vectors {
  version: number
  server: Array<{
    name: string
    hex: string
    messages: Array<Record<string, unknown>>
  }>
  client: Array<{ name: string; hex: string; message: Record<string, unknown> }>
}

const vectors = JSON.parse(vectorsText) as Vectors

/** The bytes fields of the protocol, which the vectors write in base64. */
const BYTES_FIELDS = ['payload', 'update', 'state_vector']

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function fromHex(text: string): Uint8Array {
  return Uint8Array.from(text.match(/../g) ?? [], (byte) =>
    Number.parseInt(byte, 16),
  )
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}

/** A decoded message as the vectors show it: bytes in base64. */
function asVector(message: object): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...message }
  for (const key of BYTES_FIELDS) {
    const value = copy[key]
    if (value instanceof Uint8Array) copy[key] = base64(value)
  }
  return copy
}

/** A vector's message as the codec takes it: bytes as bytes. */
function fromVector<T>(message: Record<string, unknown>): T {
  const copy: Record<string, unknown> = { ...message }
  for (const key of BYTES_FIELDS) {
    const value = copy[key]
    if (typeof value === 'string') {
      copy[key] = Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
    }
  }
  return copy as T
}

// FR-WS-004, FR-WS-006, NFR-WS-001
describe('wire format', () => {
  it('speaks the version of the shared vectors', () => {
    expect(WIRE_VERSION).toBe(vectors.version)
  })

  it.each(vectors.server.map((vector) => [vector.name, vector] as const))(
    'decodes the server frame %s',
    (_name, vector) => {
      const messages = decodeServerFrame(fromHex(vector.hex)).map(asVector)
      expect(messages).toEqual(vector.messages)
      // The tests' server writes the same bytes.
      const frame = encodeServerFrame(
        vector.messages.map((message) => fromVector<ServerMessage>(message)),
      )
      expect(hex(frame)).toBe(vector.hex)
    },
  )

  it.each(vectors.client.map((vector) => [vector.name, vector] as const))(
    'encodes the browser message %s',
    (_name, vector) => {
      const frame = encodeClientMessage(fromVector<ClientMessage>(vector.message))
      expect(hex(frame)).toBe(vector.hex)
      // The tests' server reads it back.
      expect(decodeClientFrame(frame).map(asVector)).toEqual([vector.message])
    },
  )

  it('refuses a frame that ends early or names an unknown message', () => {
    const update = fromHex(vectors.server[0].hex)
    expect(() =>
      decodeServerFrame(update.subarray(0, update.length - 1)),
    ).toThrow()
    const unknown = Uint8Array.of(
      99,
      ...documentIdBytes('019ad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40'),
    )
    expect(() => decodeServerFrame(unknown)).toThrow()
  })

  it('grows a frame past its capacity hint without losing a field', () => {
    const id = '019ad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40'
    const payload = Uint8Array.from({ length: 300 }, (_, index) => index % 251)
    const writer = new FrameWriter(1)
    writer.u8(7)
    writer.id(id)
    writer.bytes(payload)
    writer.u32(123_456)
    writer.i64(-(2 ** 40))
    writer.bool(true)
    writer.str('Café ☕'.repeat(40))
    const reader = new FrameReader(writer.finish())
    expect(reader.u8()).toBe(7)
    expect(reader.id()).toBe(id)
    expect(reader.bytes()).toEqual(payload)
    expect(reader.u32()).toBe(123_456)
    expect(reader.i64()).toBe(-(2 ** 40))
    expect(reader.bool()).toBe(true)
    expect(reader.str()).toBe('Café ☕'.repeat(40))
    expect(reader.done).toBe(true)
  })

  it('refuses a flag that is neither 0 nor 1, and a value with no JSON text', () => {
    const vector = vectors.server.find((entry) => entry.name === 'update_rejected')
    if (!vector) throw new Error('missing vector')
    const frame = fromHex(vector.hex)
    // `retry` is the last byte.
    frame[frame.length - 1] = 2
    expect(() => decodeServerFrame(frame)).toThrow()
    expect(() =>
      encodeClientMessage({
        type: 'set_section',
        document_id: '019ad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40',
        operation: { section: 'title', value: undefined },
      }),
    ).toThrow()
  })

  it('tells apart ids that share a slot of the id cache', () => {
    // Only the first byte of each word reaches the slot: these two differ
    // in the second byte, so they share one.
    const first = '019ad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40'
    const second = '01aad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40'
    const frames = [first, second].map((document_id) =>
      encodeServerFrame([{ type: 'awareness_request', document_id }]),
    )
    for (let round = 0; round < 3; round += 1) {
      expect(decodeServerFrame(frames[0])[0]).toMatchObject({ document_id: first })
      expect(decodeServerFrame(frames[1])[0]).toMatchObject({ document_id: second })
    }
  })

  it('reads ids and numbers the same from a cached id or a new one', () => {
    const vector = vectors.server.find((entry) => entry.name === 'document_event')
    if (!vector) throw new Error('missing vector')
    const frame = fromHex(vector.hex)
    // Twice: the second read takes the id from the cache.
    expect(decodeServerFrame(frame)).toEqual(decodeServerFrame(frame.slice()))
    expect(decodeServerFrame(frame)[0]).toMatchObject({ id: 2 ** 53 - 1 })
  })

  // FR-WS-013: messages sent together fill frames up to the limit, in order.
  it('sends messages in as few frames as fit the limit, in order', () => {
    const frames: Uint8Array[] = []
    const sink = { send: (frame: Uint8Array) => frames.push(frame.slice()) }
    const messages: ClientMessage[] = Array.from({ length: 100 }, (_, index) => ({
      type: 'subscribe',
      document_id: `019ad6c1-4f3e-7a10-9b2c-${String(index).padStart(12, '0')}`,
      mode: { kind: 'sections', sections: ['properties', 'label', 'done'] },
      state_vector: new Uint8Array(),
    }))
    const big: ClientMessage = {
      type: 'update',
      document_id: '019ad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40',
      payload: new Uint8Array(2_000),
    }
    const sent = [...messages.slice(0, 50), big, ...messages.slice(50)]
    sendClientMessages(sink, sent, 1_024)

    for (const frame of frames) {
      // Only a message over the limit has a frame over it, alone.
      if (frame.length > 1_024) expect(decodeClientFrame(frame)).toHaveLength(1)
    }
    expect(frames.flatMap((frame) => decodeClientFrame(frame))).toEqual(sent)
    const subscribeBytes = encodeClientMessage(messages[0]).length
    const perFrame = Math.floor(1_024 / subscribeBytes)
    // Full frames on both sides of the big message, and nothing wasted.
    expect(frames).toHaveLength(2 * Math.ceil(50 / perFrame) + 1)

    frames.length = 0
    sendClientMessages(sink, messages, 1 << 20)
    expect(frames).toHaveLength(1)
    sendClientMessages(sink, [], 1 << 20)
    expect(frames).toHaveLength(1)
  })
})
