import { isDocumentId, type DocumentId } from '@/lib/models/ids'
import {
  MENTIONS,
  MENTIONS_BY_MEMBER,
  onDeviceDataClear,
  openDatabase,
} from './offlineDb'
import { WasmCrdtDocument } from './wasm'

/** FR-SYNC-044: whom a stored copy's register tags. */
interface MentionsRecord {
  /** The document. */
  id: string
  /** The members' ids, ascending. */
  members: string[]
  /** For each member, when this device first saw them tagged (ISO time). */
  since: Record<string, string>
}

/**
 * The members a copy held in memory tags, with when this page first saw
 * each tagged, until the copy is written (FR-SYNC-044).
 */
export interface TaggedMembers {
  members: string[]
  seen: Record<string, string>
}

/**
 * FR-SYNC-044: whom a copy in `stateCache` tags, while that copy waits to be
 * written; the write projects it. A copy read from the database, or one
 * whose members could not be read, has none and leaves its projection.
 */
const mentionsCache = new Map<string, TaggedMembers>()

onDeviceDataClear(() => {
  mentionsCache.clear()
})

function taggedMembers(
  members: readonly string[],
  earlier?: TaggedMembers,
): TaggedMembers {
  const now = new Date().toISOString()
  const seen: Record<string, string> = {}
  for (const member of members) seen[member] = earlier?.seen[member] ?? now
  return { members: [...members], seen }
}

export function updateMentionsCache(
  id: string,
  members: readonly string[] | null,
): void {
  if (members === null) mentionsCache.delete(id)
  else mentionsCache.set(id, taggedMembers(members, mentionsCache.get(id)))
}

export function deleteMentionsCache(id: string): void {
  mentionsCache.delete(id)
}

export function peekMentionsCache(id: string): TaggedMembers | null {
  return mentionsCache.get(id) ?? null
}

export function clearMentionsCacheEntry(
  id: string,
  expected: TaggedMembers,
): void {
  if (mentionsCache.get(id) === expected) mentionsCache.delete(id)
}

/** The members a copy's register tags, or null when they cannot be read. */
export function membersOf(document: WasmCrdtDocument): string[] | null {
  try {
    const parsed: unknown = JSON.parse(document.mentions())
    if (!Array.isArray(parsed)) return null
    return parsed.filter((member): member is string => typeof member === 'string')
  } catch {
    return null
  }
}

/** As `membersOf`, for an encoded state; needs the WASM module loaded. */
export function membersOfState(state: Uint8Array): string[] | null {
  let document: WasmCrdtDocument | null = null
  try {
    document = new WasmCrdtDocument()
    if (state.length > 0) document.loadSnapshot(state)
    return membersOf(document)
  } catch {
    return null
  } finally {
    document?.free()
  }
}

/**
 * FR-SYNC-044: inside the transaction that stores a copy, make its record
 * in `mentions` the members it tags. A member already recorded keeps when
 * the device first saw them tagged; a document that tags nobody has none.
 */
export function projectMentions(
  store: IDBObjectStore,
  id: string,
  tagged: TaggedMembers,
): void {
  if (tagged.members.length === 0) {
    store.delete(id)
    return
  }
  const current = store.get(id)
  current.onsuccess = () => {
    const stored = current.result as MentionsRecord | undefined
    if (
      stored &&
      stored.members.length === tagged.members.length &&
      stored.members.every((member, index) => member === tagged.members[index])
    ) {
      return
    }
    const now = new Date().toISOString()
    const since: Record<string, string> = {}
    for (const member of tagged.members) {
      since[member] = stored?.since?.[member] ?? tagged.seen[member] ?? now
    }
    const record: MentionsRecord = { id, members: [...tagged.members], since }
    store.put(record)
  }
}

/** As `projectMentions` for a replaced copy; null, unknown, removes it. */
export function replaceMentions(
  store: IDBObjectStore,
  id: string,
  members: readonly string[] | null,
): void {
  if (members === null) store.delete(id)
  else projectMentions(store, id, taggedMembers(members))
}

/** A document this device holds that tags a member (FR-SYNC-044). */
export interface TaggingDocument {
  id: DocumentId
  /** When this device first saw the member tagged in it (ISO time). */
  since: string
}

/**
 * FR-SYNC-044, FR-PROFILE-006: the documents whose copy on this device tags
 * `member`, most recently tagged first (then by id, descending). A copy
 * still waiting in memory to be written counts as it is now. Best-effort:
 * without the offline database only those in memory are found.
 */
export async function readTaggingDocuments(
  member: string,
): Promise<TaggingDocument[]> {
  // Read before the database: a copy written meanwhile is then still found.
  const inMemory = [...mentionsCache]
  const found = new Map<string, string>()
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openDatabase()
      const records = await new Promise<MentionsRecord[]>((resolve, reject) => {
        const transaction = db.transaction(MENTIONS, 'readonly')
        const request = transaction
          .objectStore(MENTIONS)
          .index(MENTIONS_BY_MEMBER)
          .getAll(IDBKeyRange.only(member))
        request.onsuccess = () => resolve(request.result as MentionsRecord[])
        request.onerror = () =>
          reject(request.error ?? new Error('Offline mentions read failed'))
      })
      for (const record of records) {
        const since = record.since?.[member]
        if (typeof since === 'string') found.set(record.id, since)
      }
    } catch {
      // Offline storage is best-effort; the list is then what memory holds.
    }
  }
  for (const [id, tagged] of inMemory) {
    if (!tagged.members.includes(member)) {
      found.delete(id)
      continue
    }
    const seen = tagged.seen[member]
    if (!found.has(id) && seen !== undefined) found.set(id, seen)
  }
  const documents: TaggingDocument[] = []
  for (const [id, since] of found) {
    if (isDocumentId(id)) documents.push({ id, since })
  }
  return documents.sort(
    (left, right) =>
      right.since.localeCompare(left.since) || right.id.localeCompare(left.id),
  )
}
