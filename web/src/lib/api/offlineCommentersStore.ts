import { isDocumentId, type DocumentId } from '@/lib/models/ids'
import {
  COMMENTERS,
  COMMENTERS_BY_MEMBER,
  onDeviceDataClear,
  openDatabase,
} from './offlineDb'
import { WasmCrdtDocument } from './wasm'

interface CommentersRecord {
  id: string

  members: string[]

  since: Record<string, string>
}

export interface CommentedMembers {
  members: string[]
  seen: Record<string, string>
}

const commentersCache = new Map<string, CommentedMembers>()

onDeviceDataClear(() => {
  commentersCache.clear()
})

function commentedMembers(
  members: readonly string[],
  earlier?: CommentedMembers,
): CommentedMembers {
  const now = new Date().toISOString()
  const seen: Record<string, string> = {}
  for (const member of members) seen[member] = earlier?.seen[member] ?? now
  return { members: [...members], seen }
}

export function updateCommentersCache(
  id: string,
  members: readonly string[] | null,
): void {
  if (members === null) commentersCache.delete(id)
  else
    commentersCache.set(id, commentedMembers(members, commentersCache.get(id)))
}

export function deleteCommentersCache(id: string): void {
  commentersCache.delete(id)
}

export function peekCommentersCache(id: string): CommentedMembers | null {
  return commentersCache.get(id) ?? null
}

export function clearCommentersCacheEntry(
  id: string,
  expected: CommentedMembers,
): void {
  if (commentersCache.get(id) === expected) commentersCache.delete(id)
}

export function commentersOf(document: WasmCrdtDocument): string[] | null {
  try {
    const parsed: unknown = JSON.parse(document.commenters())
    if (!Array.isArray(parsed)) return null
    return parsed.filter(
      (member): member is string => typeof member === 'string',
    )
  } catch {
    return null
  }
}

export function commentersOfState(state: Uint8Array): string[] | null {
  let document: WasmCrdtDocument | null = null
  try {
    document = new WasmCrdtDocument()
    if (state.length > 0) document.loadSnapshot(state)
    return commentersOf(document)
  } catch {
    return null
  } finally {
    document?.free()
  }
}

export function projectCommenters(
  store: IDBObjectStore,
  id: string,
  commented: CommentedMembers,
): void {
  if (commented.members.length === 0) {
    store.delete(id)
    return
  }
  const current = store.get(id)
  current.onsuccess = () => {
    const stored = current.result as CommentersRecord | undefined
    if (
      stored &&
      stored.members.length === commented.members.length &&
      stored.members.every(
        (member, index) => member === commented.members[index],
      )
    ) {
      return
    }
    const now = new Date().toISOString()
    const since: Record<string, string> = {}
    for (const member of commented.members) {
      since[member] = stored?.since?.[member] ?? commented.seen[member] ?? now
    }
    const record: CommentersRecord = {
      id,
      members: [...commented.members],
      since,
    }
    store.put(record)
  }
}

export function replaceCommenters(
  store: IDBObjectStore,
  id: string,
  members: readonly string[] | null,
): void {
  if (members === null) store.delete(id)
  else projectCommenters(store, id, commentedMembers(members))
}

export interface CommentedDocument {
  id: DocumentId

  since: string
}

export async function readCommentedDocuments(
  member: string,
): Promise<CommentedDocument[]> {
  const inMemory = [...commentersCache]
  const found = new Map<string, string>()
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openDatabase()
      const records = await new Promise<CommentersRecord[]>(
        (resolve, reject) => {
          const transaction = db.transaction(COMMENTERS, 'readonly')
          const request = transaction
            .objectStore(COMMENTERS)
            .index(COMMENTERS_BY_MEMBER)
            .getAll(IDBKeyRange.only(member))
          request.onsuccess = () =>
            resolve(request.result as CommentersRecord[])
          request.onerror = () =>
            reject(request.error ?? new Error('Offline commenters read failed'))
        },
      )
      for (const record of records) {
        const since = record.since?.[member]
        if (typeof since === 'string') found.set(record.id, since)
      }
    } catch {}
  }
  for (const [id, commented] of inMemory) {
    if (!commented.members.includes(member)) {
      found.delete(id)
      continue
    }
    const seen = commented.seen[member]
    if (!found.has(id) && seen !== undefined) found.set(id, seen)
  }
  const documents: CommentedDocument[] = []
  for (const [id, since] of found) {
    if (isDocumentId(id)) documents.push({ id, since })
  }
  return documents.toSorted(
    (left, right) =>
      right.since.localeCompare(left.since) || right.id.localeCompare(left.id),
  )
}
