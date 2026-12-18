import type { ServerMessage } from '@/lib/api/wire'
import { documentIdBytes } from '@/lib/api/wireRuntime'
import { decodeClientFrame, encodeServerFrame } from './wireCodec'

type Message = { type: string } & Record<string, unknown>

const DEFAULTS: Record<string, Record<string, unknown>> = {
  subscribed: { last_event_id: 0, since: false, epoch: 0 },
  document_event: { id: 0, resync: false },
  document_reset: { id: 0, epoch: 0 },
  section_event: { id: 0 },
  update_ack: { id: 0 },
  update_rejected: { update_id: null, message: '', retry: false },
  error: { message: '' },
  access_changed: { relations: [] },
}

function fromBase64(value: unknown): unknown {
  if (typeof value !== 'string') return value
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
}

function serverMessage(message: Message): ServerMessage {
  const full: Record<string, unknown> = {
    ...DEFAULTS[message.type],
    ...message,
  }
  if (
    (full.type === 'section_event' || full.type === 'section') &&
    full.present === undefined
  ) {
    full.present = full.value !== undefined
  }
  if (full.type === 'update') full.payload = fromBase64(full.payload)
  if (full.type === 'awareness') full.update = fromBase64(full.update)
  return full as unknown as ServerMessage
}

function idOf(bytes: Uint8Array): string {
  const hex = Array.from(bytes.subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function serverFrameEvent(...messages: Message[]): MessageEvent {
  const frame = encodeServerFrame(messages.map(serverMessage))
  return new MessageEvent('message', { data: frame.slice().buffer })
}

export function updateFrameEvent(
  frame: ArrayBuffer | Uint8Array,
): MessageEvent {
  const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame)
  return serverFrameEvent({
    type: 'update',
    document_id: idOf(bytes),
    payload: bytes.subarray(16),
  })
}

function sentMessages(sent: readonly unknown[]): Message[] {
  return sent.flatMap((data) => {
    if (data instanceof Uint8Array) return decodeClientFrame(data)
    if (data instanceof ArrayBuffer)
      return decodeClientFrame(new Uint8Array(data))
    return []
  }) as Message[]
}

export function sentCommands(sent: readonly unknown[]): Message[] {
  return sentMessages(sent).filter((message) => message.type !== 'update')
}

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
