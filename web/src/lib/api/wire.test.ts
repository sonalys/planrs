import { describe, expect, it } from 'vitest'
import { decodeClientFrame, encodeServerFrame } from '@/test/wireFrames'
import vectorsText from './wire.vectors.json?raw'
import {
  type ClientMessage,
  decodeServerFrame,
  documentIdBytes,
  encodeAwarenessMessage,
  encodeClientMessage,
  encodeUpdateMessage,
  WIRE_VERSION,
} from './wire'

interface Vectors {
  version: number
  server: Array<{ name: string; hex: string; messages: Array<Record<string, unknown>> }>
  client: Array<{ name: string; hex: string; message: Record<string, unknown> }>
}

const vectors = JSON.parse(vectorsText) as Vectors

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function fromHex(text: string): Uint8Array {
  return Uint8Array.from(text.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16))
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
}

/** Bytes in base64, as the vectors write them. */
function asVector(message: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...message }
  for (const key of ['payload', 'update']) {
    const value = copy[key]
    if (value instanceof Uint8Array) copy[key] = base64(value)
  }
  return copy
}

// FR-WS-004, FR-WS-006, NFR-WS-001
describe('wire format', () => {
  it('speaks the version of the shared vectors', () => {
    expect(WIRE_VERSION).toBe(vectors.version)
  })

  it.each(vectors.server.map((vector) => [vector.name, vector] as const))(
    'decodes the server frame %s',
    (_name, vector) => {
      const messages = decodeServerFrame(fromHex(vector.hex)).map((message) =>
        asVector({ ...message }),
      )
      expect(messages).toEqual(vector.messages)
      // The tests' server writes the same bytes.
      expect(hex(encodeServerFrame(vector.messages as never))).toBe(vector.hex)
    },
  )

  it.each(vectors.client.map((vector) => [vector.name, vector] as const))(
    'encodes the browser message %s',
    (_name, vector) => {
      const message = vector.message
      const documentId = String(message.document_id)
      const frame =
        message.type === 'update'
          ? encodeUpdateMessage(documentId, fromBase64(String(message.payload)))
          : message.type === 'awareness'
            ? encodeAwarenessMessage(documentId, fromBase64(String(message.update)))
            : encodeClientMessage(message as unknown as ClientMessage)
      expect(hex(frame)).toBe(vector.hex)
      // The tests' server reads it back.
      expect(decodeClientFrame(frame).map(asVector)).toEqual([message])
    },
  )

  it('refuses a frame that ends early or names an unknown message', () => {
    const update = fromHex(vectors.server[0].hex)
    expect(() => decodeServerFrame(update.subarray(0, update.length - 1))).toThrow()
    expect(() => decodeServerFrame(Uint8Array.of(99, ...documentIdBytes(
      '019ad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40',
    )))).toThrow()
  })

  it('reads ids, numbers, and text the same from a cached id or a new one', () => {
    const vector = vectors.server.find((entry) => entry.name === 'document_event')
    if (!vector) throw new Error('missing vector')
    const frame = fromHex(vector.hex)
    // Twice: the second read takes the id from the cache.
    expect(decodeServerFrame(frame)).toEqual(decodeServerFrame(frame.slice()))
    expect(decodeServerFrame(frame)[0]).toMatchObject({ id: 2 ** 53 - 1 })
  })
})
