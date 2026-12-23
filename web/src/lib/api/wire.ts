import { FrameReader, type FrameSink, FrameWriter } from './wireRuntime'
import type { AccessRelation } from '@/lib/models/types'

export const WIRE_VERSION = 13

export const WIRE_MISMATCH_CLOSE_CODE = 4426

export type Scope = 'stream' | 'document' | 'sections'

export type SubscriptionMode =
  | { kind: 'stream' }
  | { kind: 'document' }
  | { kind: 'sections'; sections: Array<string> }

export interface SetSection {
  section: string
  value: unknown
}

export interface UpdateMessage {
  type: 'update'
  document_id: string
  payload: Uint8Array
}

export interface AwarenessMessage {
  type: 'awareness'
  document_id: string
  update: Uint8Array
}

export interface SubscribedMessage {
  type: 'subscribed'
  document_id: string
  scope: Scope
  last_event_id: number
  sections?: Array<string>
  since: boolean
  epoch: number
}

export interface DocumentEventMessage {
  type: 'document_event'
  document_id: string
  id: number
  actor_id?: string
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

export interface UpdateAckMessage {
  type: 'update_ack'
  document_id: string
  update_id: string
  id: number
}

export interface UpdateRejectedMessage {
  type: 'update_rejected'
  document_id: string
  update_id: string | null
  message: string
  retry: boolean
}

export interface AwarenessRequestMessage {
  type: 'awareness_request'
  document_id: string
}

export interface AccessChangedMessage {
  type: 'access_changed'
  relations: Array<AccessRelation>
}

export interface ErrorMessage {
  type: 'error'
  document_id?: string
  message: string
}

export interface NotificationsChangedMessage {
  type: 'notifications_changed'
  notification?: unknown
  read_cursor?: unknown
}

export interface DocumentResetMessage {
  type: 'document_reset'
  document_id: string
  id: number
  actor_id?: string
  created_at?: string
  epoch: number
}

export interface NotificationsSnapshotMessage {
  type: 'notifications_snapshot'
  items: Array<unknown>
  next_cursor?: string
  read_cursor?: unknown
}

export interface RecurringTasksChangedMessage {
  type: 'recurring_tasks_changed'
  checked_at_ms: number
  tasks: Array<unknown>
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
  | NotificationsChangedMessage
  | DocumentResetMessage
  | NotificationsSnapshotMessage
  | RecurringTasksChangedMessage

export type ClientMessage =
  | { type: 'update'; document_id: string; payload: Uint8Array; epoch: number }
  | { type: 'awareness'; document_id: string; update: Uint8Array }
  | {
      type: 'subscribe'
      document_id: string
      mode: SubscriptionMode
      state_vector: Uint8Array
      epoch: number
    }
  | { type: 'unsubscribe'; document_id: string; mode: SubscriptionMode }
  | { type: 'awareness_request'; document_id: string }
  | { type: 'get_section'; document_id: string; section: string }
  | { type: 'set_section'; document_id: string; operation: SetSection }
  | {
      type: 'define_shape'
      document_id: string
      name: string
      sections: unknown
    }
  | { type: 'refresh_notifications' }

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

function writeSubscriptionMode(w: FrameWriter, v: SubscriptionMode): void {
  switch (v.kind) {
    case 'stream': {
      w.u8(0)
      break
    }
    case 'document': {
      w.u8(1)
      break
    }
    case 'sections': {
      w.u8(2)
      w.u32(v.sections.length)
      for (const item1 of v.sections) {
        w.str(item1)
      }
      break
    }
  }
}

function readAccessRelation(r: FrameReader): AccessRelation {
  return {
    subject_id: r.str(),
    object_type: r.str(),
    object_id: r.str(),
    relation: r.str(),
  } as AccessRelation
}

function writeSetSection(w: FrameWriter, v: SetSection): void {
  w.str(v.section)
  w.json(v.value)
}

function readServerMessage(r: FrameReader): ServerMessage {
  const tag = r.u8()
  switch (tag) {
    case 1:
      return { type: 'update', document_id: r.id(), payload: r.bytes() }
    case 2:
      return { type: 'awareness', document_id: r.id(), update: r.bytes() }
    case 3:
      return {
        type: 'subscribed',
        document_id: r.id(),
        scope: readScope(r),
        last_event_id: r.i64(),
        sections: r.present() ? r.list(() => r.str()) : undefined,
        since: r.bool(),
        epoch: r.i64(),
      }
    case 4:
      return {
        type: 'document_event',
        document_id: r.id(),
        id: r.i64(),
        actor_id: r.present() ? r.id() : undefined,
        created_at: r.present() ? r.str() : undefined,
        resync: r.bool(),
      }
    case 5:
      return {
        type: 'section_event',
        document_id: r.id(),
        id: r.i64(),
        section: r.str(),
        present: r.bool(),
        value: r.present() ? r.json() : undefined,
      }
    case 6:
      return {
        type: 'section',
        document_id: r.id(),
        section: r.str(),
        present: r.bool(),
        value: r.present() ? r.json() : undefined,
      }
    case 7:
      return {
        type: 'update_ack',
        document_id: r.id(),
        update_id: r.str(),
        id: r.i64(),
      }
    case 8:
      return {
        type: 'update_rejected',
        document_id: r.id(),
        update_id: r.present() ? r.str() : null,
        message: r.str(),
        retry: r.bool(),
      }
    case 9:
      return { type: 'awareness_request', document_id: r.id() }
    case 10:
      return {
        type: 'access_changed',
        relations: r.list(() => readAccessRelation(r)),
      }
    case 11:
      return {
        type: 'error',
        document_id: r.present() ? r.id() : undefined,
        message: r.str(),
      }
    case 12:
      return {
        type: 'notifications_changed',
        notification: r.present() ? r.json() : undefined,
        read_cursor: r.present() ? r.json() : undefined,
      }
    case 13:
      return {
        type: 'document_reset',
        document_id: r.id(),
        id: r.i64(),
        actor_id: r.present() ? r.id() : undefined,
        created_at: r.present() ? r.str() : undefined,
        epoch: r.i64(),
      }
    case 14:
      return {
        type: 'notifications_snapshot',
        items: r.list(() => r.json()),
        next_cursor: r.present() ? r.str() : undefined,
        read_cursor: r.present() ? r.json() : undefined,
      }
    case 15:
      return {
        type: 'recurring_tasks_changed',
        checked_at_ms: r.i64(),
        tasks: r.list(() => r.json()),
      }
    default:
      throw new Error(`The server sent an unknown message ${tag}`)
  }
}

export function decodeServerFrame(frame: Uint8Array): ServerMessage[] {
  const r = new FrameReader(frame)
  const messages: ServerMessage[] = []
  while (!r.done) messages.push(readServerMessage(r))
  return messages
}

function capacityOf(message: ClientMessage): number {
  switch (message.type) {
    case 'update':
      return 64 + message.payload.length
    case 'awareness':
      return 64 + message.update.length
    case 'subscribe':
      return 64 + message.state_vector.length
    case 'get_section':
      return 64 + message.section.length * 3
    case 'define_shape':
      return 64 + message.name.length * 3
    default:
      return 64
  }
}

function writeClientMessage(w: FrameWriter, message: ClientMessage): void {
  switch (message.type) {
    case 'update':
      w.u8(1)
      w.id(message.document_id)
      w.bytes(message.payload)
      w.i64(message.epoch)
      break
    case 'awareness':
      w.u8(2)
      w.id(message.document_id)
      w.bytes(message.update)
      break
    case 'subscribe':
      w.u8(3)
      w.id(message.document_id)
      writeSubscriptionMode(w, message.mode)
      w.bytes(message.state_vector)
      w.i64(message.epoch)
      break
    case 'unsubscribe':
      w.u8(4)
      w.id(message.document_id)
      writeSubscriptionMode(w, message.mode)
      break
    case 'awareness_request':
      w.u8(5)
      w.id(message.document_id)
      break
    case 'get_section':
      w.u8(6)
      w.id(message.document_id)
      w.str(message.section)
      break
    case 'set_section':
      w.u8(7)
      w.id(message.document_id)
      writeSetSection(w, message.operation)
      break
    case 'define_shape':
      w.u8(8)
      w.id(message.document_id)
      w.str(message.name)
      w.json(message.sections)
      break
    case 'refresh_notifications':
      w.u8(9)
      break
  }
}

export function encodeClientMessage(
  message: ClientMessage,
): Uint8Array<ArrayBuffer> {
  const w = new FrameWriter(capacityOf(message))
  try {
    writeClientMessage(w, message)
  } catch (error) {
    w.discard()
    throw error
  }
  return w.finish()
}

export function sendClientMessage(
  socket: FrameSink,
  message: ClientMessage,
): void {
  const w = new FrameWriter(capacityOf(message))
  try {
    writeClientMessage(w, message)
  } catch (error) {
    w.discard()
    throw error
  }
  w.sendTo(socket)
}

export function sendClientMessages(
  socket: FrameSink,
  messages: readonly ClientMessage[],
  limit: number,
): void {
  if (messages.length === 0) return
  const w = new FrameWriter(Math.min(limit, 64 * messages.length))
  try {
    for (const message of messages) {
      const start = w.length
      writeClientMessage(w, message)
      if (start > 0 && w.length > limit) w.sendPrefixTo(socket, start)
    }
  } catch (error) {
    w.discard()
    throw error
  }
  w.sendTo(socket)
}
