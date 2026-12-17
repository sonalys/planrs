export type NotificationKind =
  | 'mention'
  | 'comment_reply'
  | 'recurring_task_due'
  | 'automation'

export type NotificationFilter = 'all' | 'unread' | NotificationKind

export type NotificationSource = 'server' | 'offline'

export type NotificationAction = {
  kind: 'redirect'
  document_id: string
  block_id?: string | null
  property?: string | null
  label?: string | null
}

export interface NotificationReadCursor {
  read_at: string
  notification_id?: string | null
}

export interface UserNotification {
  id: string
  kind: NotificationKind
  source: NotificationSource
  title: string
  body: string
  actor_id?: string | null
  document_id?: string | null
  action: NotificationAction
  dedup_key?: string | null
  created_at: string
  read_at?: string | null
}

export interface NotificationPage {
  items: UserNotification[]
  next_cursor: string | null
  read_cursor: NotificationReadCursor | null
}

const VALID_KINDS = new Set<NotificationKind>([
  'mention',
  'comment_reply',
  'recurring_task_due',
  'automation',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseNotificationAction(
  raw: unknown,
): NotificationAction | null {
  let candidate = raw
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate)
    } catch {
      return null
    }
  }
  if (!isRecord(candidate)) return null
  if (candidate.kind === 'redirect' && typeof candidate.document_id === 'string') {
    const docId = candidate.document_id.trim()
    if (!docId) return null
    const blockId =
      typeof candidate.block_id === 'string' && candidate.block_id.trim() !== ''
        ? candidate.block_id.trim()
        : null
    const property =
      typeof candidate.property === 'string' && candidate.property.trim() !== ''
        ? candidate.property.trim()
        : null
    const label =
      typeof candidate.label === 'string' && candidate.label.trim() !== ''
        ? candidate.label.trim()
        : null
    return {
      kind: 'redirect',
      document_id: docId,
      ...(blockId ? { block_id: blockId } : {}),
      ...(property ? { property } : {}),
      ...(label ? { label } : {}),
    }
  }
  return null
}

export function parseReadCursor(raw: unknown): NotificationReadCursor | null {
  if (!isRecord(raw)) return null
  const readAtRaw =
    typeof raw.read_at === 'string'
      ? raw.read_at
      : typeof raw.readAt === 'string'
        ? raw.readAt
        : null
  if (!readAtRaw || !Number.isFinite(Date.parse(readAtRaw))) return null
  const idRaw =
    typeof raw.notification_id === 'string'
      ? raw.notification_id
      : typeof raw.notificationId === 'string'
        ? raw.notificationId
        : null
  const notificationId = idRaw && idRaw.trim() !== '' ? idRaw.trim() : null
  return {
    read_at: readAtRaw,
    ...(notificationId ? { notification_id: notificationId } : {}),
  }
}

export function parseServerNotification(raw: unknown): UserNotification | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const kind = typeof raw.kind === 'string' ? (raw.kind as NotificationKind) : null
  const title = typeof raw.title === 'string' ? raw.title : ''
  const body = typeof raw.body === 'string' ? raw.body : ''
  const createdAt =
    typeof raw.created_at === 'string'
      ? raw.created_at
      : typeof raw.createdAt === 'string'
        ? raw.createdAt
        : ''
  if (!id || !kind || !VALID_KINDS.has(kind) || !title || !createdAt) {
    return null
  }
  const action = parseNotificationAction(raw.action ?? raw.action_json ?? raw.actionJson)
  if (!action) return null
  const actorId =
    typeof raw.actor_id === 'string'
      ? raw.actor_id
      : typeof raw.actorId === 'string'
        ? raw.actorId
        : null
  const documentId =
    typeof raw.document_id === 'string'
      ? raw.document_id
      : typeof raw.documentId === 'string'
        ? raw.documentId
        : null
  const dedupKey =
    typeof raw.dedup_key === 'string'
      ? raw.dedup_key
      : typeof raw.dedupKey === 'string'
        ? raw.dedupKey
        : null
  const readAt =
    typeof raw.read_at === 'string' && raw.read_at.trim() !== ''
      ? raw.read_at
      : typeof raw.readAt === 'string' && raw.readAt.trim() !== ''
        ? raw.readAt
        : null
  return {
    id,
    kind,
    source: raw.source === 'offline' ? 'offline' : 'server',
    title,
    body,
    actor_id: actorId,
    document_id: documentId,
    action,
    dedup_key: dedupKey,
    created_at: createdAt,
    ...(readAt ? { read_at: readAt } : {}),
  }
}

function timestampMs(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

export function compareNotificationDesc(
  a: UserNotification,
  b: UserNotification,
): number {
  const diff = timestampMs(b.created_at) - timestampMs(a.created_at)
  if (diff !== 0) return diff
  if (b.id > a.id) return 1
  if (b.id < a.id) return -1
  return 0
}

export function mergeReadCursors(
  a: NotificationReadCursor | null | undefined,
  b: NotificationReadCursor | null | undefined,
): NotificationReadCursor | null {
  if (!a) return b ? { ...b } : null
  if (!b) return { ...a }
  const aMs = timestampMs(a.read_at)
  const bMs = timestampMs(b.read_at)
  if (bMs > aMs) return { ...b }
  if (aMs > bMs) return { ...a }
  const aId = a.notification_id ?? null
  const bId = b.notification_id ?? null
  if (aId === null || bId === null) {
    return { read_at: a.read_at, notification_id: null }
  }
  if (bId > aId) return { read_at: a.read_at, notification_id: bId }
  return { read_at: a.read_at, notification_id: aId }
}

export function isNotificationRead(
  notification: Pick<UserNotification, 'id' | 'created_at' | 'read_at'>,
  cursor: NotificationReadCursor | null | undefined,
  readIds?: ReadonlySet<string> | null,
): boolean {
  if (notification.read_at) return true
  if (readIds?.has(notification.id)) return true
  if (!cursor) return false
  const itemMs = timestampMs(notification.created_at)
  const cursorMs = timestampMs(cursor.read_at)
  if (itemMs < cursorMs) return true
  if (itemMs > cursorMs) return false
  const cursorId = cursor.notification_id ?? null
  if (cursorId === null) return true
  return notification.id <= cursorId
}

export function cursorThroughAll(
  items: readonly UserNotification[],
  nowMs = Date.now(),
): NotificationReadCursor {
  let latestMs = nowMs
  for (const item of items) {
    const ms = timestampMs(item.created_at)
    if (ms > latestMs) latestMs = ms
  }
  return {
    read_at: new Date(latestMs).toISOString(),
    notification_id: null,
  }
}

export function mergeNotifications(
  serverItems: readonly UserNotification[],
  offlineItems: readonly UserNotification[],
): UserNotification[] {
  const byId = new Map<string, UserNotification>()
  const serverDedupKeys = new Set<string>()
  for (const item of serverItems) {
    byId.set(item.id, item)
    if (item.dedup_key) serverDedupKeys.add(item.dedup_key)
  }
  const seenOfflineDedup = new Set<string>()
  for (const item of offlineItems) {
    if (item.dedup_key) {
      if (serverDedupKeys.has(item.dedup_key)) continue
      if (seenOfflineDedup.has(item.dedup_key)) continue
      seenOfflineDedup.add(item.dedup_key)
    }
    if (!byId.has(item.id)) {
      byId.set(item.id, item)
    }
  }
  return [...byId.values()].sort(compareNotificationDesc)
}
