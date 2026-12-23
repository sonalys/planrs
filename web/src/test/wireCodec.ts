import { FrameReader, FrameWriter } from '@/lib/api/wireRuntime'
import type {
  ClientMessage,
  Scope,
  ServerMessage,
  SetSection,
  SubscriptionMode,
} from '@/lib/api/wire'
import type { AccessRelation } from '@/lib/models/types'

function writeScope(w: FrameWriter, v: Scope): void {
  switch (v) {
    case 'stream':
      w.u8(0)
      break
    case 'document':
      w.u8(1)
      break
    case 'sections':
      w.u8(2)
      break
  }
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

function writeAccessRelation(w: FrameWriter, v: AccessRelation): void {
  w.str(v.subject_id)
  w.str(v.object_type)
  w.str(v.object_id)
  w.str(v.relation)
}

function readSetSection(r: FrameReader): SetSection {
  return { section: r.str(), value: r.json() }
}

function writeServerMessage(w: FrameWriter, message: ServerMessage): void {
  switch (message.type) {
    case 'update':
      w.u8(1)
      w.id(message.document_id)
      w.bytes(message.payload)
      break
    case 'awareness':
      w.u8(2)
      w.id(message.document_id)
      w.bytes(message.update)
      break
    case 'subscribed':
      w.u8(3)
      w.id(message.document_id)
      writeScope(w, message.scope)
      w.i64(message.last_event_id)
      {
        const value1 = message.sections
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.u32(value1.length)
          for (const item2 of value1) {
            w.str(item2)
          }
        }
      }
      w.bool(message.since)
      w.i64(message.epoch)
      break
    case 'document_event':
      w.u8(4)
      w.id(message.document_id)
      w.i64(message.id)
      {
        const value1 = message.actor_id
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.id(value1)
        }
      }
      {
        const value1 = message.created_at
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.str(value1)
        }
      }
      w.bool(message.resync)
      break
    case 'section_event':
      w.u8(5)
      w.id(message.document_id)
      w.i64(message.id)
      w.str(message.section)
      w.bool(message.present)
      {
        const value1 = message.value
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.json(value1)
        }
      }
      break
    case 'section':
      w.u8(6)
      w.id(message.document_id)
      w.str(message.section)
      w.bool(message.present)
      {
        const value1 = message.value
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.json(value1)
        }
      }
      break
    case 'update_ack':
      w.u8(7)
      w.id(message.document_id)
      w.str(message.update_id)
      w.i64(message.id)
      break
    case 'update_rejected':
      w.u8(8)
      w.id(message.document_id)
      {
        const value1 = message.update_id
        if (value1 === null) {
          w.u8(0)
        } else {
          w.u8(1)
          w.str(value1)
        }
      }
      w.str(message.message)
      w.bool(message.retry)
      break
    case 'awareness_request':
      w.u8(9)
      w.id(message.document_id)
      break
    case 'access_changed':
      w.u8(10)
      w.u32(message.relations.length)
      for (const item1 of message.relations) {
        writeAccessRelation(w, item1)
      }
      break
    case 'error':
      w.u8(11)
      {
        const value1 = message.document_id
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.id(value1)
        }
      }
      w.str(message.message)
      break
    case 'notifications_changed':
      w.u8(12)
      {
        const value1 = message.notification
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.json(value1)
        }
      }
      {
        const value1 = message.read_cursor
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.json(value1)
        }
      }
      break
    case 'document_reset':
      w.u8(13)
      w.id(message.document_id)
      w.i64(message.id)
      {
        const value1 = message.actor_id
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.id(value1)
        }
      }
      {
        const value1 = message.created_at
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.str(value1)
        }
      }
      w.i64(message.epoch)
      break
    case 'notifications_snapshot':
      w.u8(14)
      w.u32(message.items.length)
      for (const item1 of message.items) {
        w.json(item1)
      }
      {
        const value1 = message.next_cursor
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.str(value1)
        }
      }
      {
        const value1 = message.read_cursor
        if (value1 === undefined) {
          w.u8(0)
        } else {
          w.u8(1)
          w.json(value1)
        }
      }
      break
    case 'recurring_tasks_changed':
      w.u8(15)
      w.i64(message.checked_at_ms)
      w.u32(message.tasks.length)
      for (const item1 of message.tasks) {
        w.json(item1)
      }
      break
  }
}

export function encodeServerFrame(
  messages: readonly ServerMessage[],
): Uint8Array<ArrayBuffer> {
  const w = new FrameWriter(256)
  for (const message of messages) writeServerMessage(w, message)
  return w.finish()
}

function readClientMessage(r: FrameReader): ClientMessage {
  const tag = r.u8()
  switch (tag) {
    case 1:
      return {
        type: 'update',
        document_id: r.id(),
        payload: r.bytes(),
        epoch: r.i64(),
      }
    case 2:
      return { type: 'awareness', document_id: r.id(), update: r.bytes() }
    case 3:
      return {
        type: 'subscribe',
        document_id: r.id(),
        mode: readSubscriptionMode(r),
        state_vector: r.bytes(),
        epoch: r.i64(),
      }
    case 4:
      return {
        type: 'unsubscribe',
        document_id: r.id(),
        mode: readSubscriptionMode(r),
      }
    case 5:
      return { type: 'awareness_request', document_id: r.id() }
    case 6:
      return { type: 'get_section', document_id: r.id(), section: r.str() }
    case 7:
      return {
        type: 'set_section',
        document_id: r.id(),
        operation: readSetSection(r),
      }
    case 8:
      return {
        type: 'define_shape',
        document_id: r.id(),
        name: r.str(),
        sections: r.json(),
      }
    case 9:
      return { type: 'refresh_notifications' }
    default:
      throw new Error(`The browser sent an unknown message ${tag}`)
  }
}

export function decodeClientFrame(frame: Uint8Array): ClientMessage[] {
  const r = new FrameReader(frame)
  const messages: ClientMessage[] = []
  while (!r.done) messages.push(readClientMessage(r))
  return messages
}
