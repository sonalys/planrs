import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers, SubscriptionMode } from '@/lib/api/socket'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import type { ReferenceAnnotation } from '@/lib/models/types'

/*
 * Requirements: FR-CHECK-064, FR-CHECK-065. A linked checklist entry is judged
 * by its subscription's answer: refused by the server, it is redacted; not
 * answered while the network is offline, it is not available offline; not
 * answered yet while online, it keeps loading.
 */

/** Each subscription opened, by document: its handlers and first-answer waits. */
const subscriptions = new Map<
  string,
  Array<{ handlers: SocketHandlers; waits: number; closed: boolean }>
>()
/** Why a subscription's first answer does not come, by document. */
const initialFailures = new Map<string, Error>()
const fake = { readable: true }

vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    private readonly record: {
      handlers: SocketHandlers
      waits: number
      closed: boolean
    }
    constructor(
      readonly documentId: string,
      readonly mode: SubscriptionMode,
      readonly handlers: SocketHandlers,
    ) {
      this.record = { handlers, waits: 0, closed: false }
    }
    connect(): void {
      const list = subscriptions.get(this.documentId) ?? []
      list.push(this.record)
      subscriptions.set(this.documentId, list)
    }
    /** No answer comes: the wait times out, or fails as configured. */
    waitForInitial(): Promise<Uint8Array> {
      this.record.waits += 1
      return new Promise((_, reject) =>
        setTimeout(
          () =>
            reject(
              initialFailures.get(this.documentId) ??
                new Error('Timed out waiting for the initial document state'),
            ),
          0,
        ),
      )
    }
    close(): void {
      this.record.closed = true
    }
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})

vi.mock('./access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access.svelte')>()),
  canReadReference: () => fake.readable,
}))

const { linkedChecklistState, syncLinkedChecklistItemSockets } = await import(
  './linkedChecklist.svelte'
)
const { connectionState } = await import('./connection.svelte')
const { DOCUMENT_UNAVAILABLE } = await import('@/lib/api/socket')

function entryOf(id: DocumentId): ReferenceAnnotation {
  return { $ref: id, properties: { label: 'title', done: 'done' } }
}

function latest(id: DocumentId) {
  const list = subscriptions.get(id) ?? []
  return list[list.length - 1]
}

/** Deliver an entry's values, as its subscription does when it answers. */
function answer(id: DocumentId, title: string): void {
  latest(id)?.handlers.onSectionEvent?.({
    type: 'section_event',
    document_id: id,
    id: 1,
    section: 'properties',
    present: true,
    value: { title, done: false },
  })
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5))
}

afterEach(() => {
  syncLinkedChecklistItemSockets([])
  subscriptions.clear()
  initialFailures.clear()
  fake.readable = true
  connectionState.networkOnline = true
})

describe('linked checklist entries', () => {
  // FR-CHECK-064
  it('shows an entry unanswered while offline as not available offline, not redacted', async () => {
    connectionState.networkOnline = false
    const entry = newDocumentId()
    syncLinkedChecklistItemSockets([entryOf(entry)])

    await vi.waitFor(() =>
      expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBe(true),
    )
    expect(linkedChecklistState.linkedChecklistItemRedacted[entry]).toBeUndefined()
    expect(linkedChecklistState.linkedChecklistItemValues[entry]).toBeUndefined()
  })

  // FR-CHECK-064
  it('keeps an entry unanswered while online loading, and waits again', async () => {
    const entry = newDocumentId()
    syncLinkedChecklistItemSockets([entryOf(entry)])

    await vi.waitFor(() => expect(latest(entry)?.waits).toBeGreaterThanOrEqual(3))
    expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBeUndefined()
    expect(linkedChecklistState.linkedChecklistItemRedacted[entry]).toBeUndefined()
    expect(linkedChecklistState.linkedChecklistItemValues[entry]).toBeUndefined()
  })

  // FR-CHECK-065
  it('redacts an entry the server refuses, whatever the connection state', async () => {
    connectionState.networkOnline = false
    const dropped = newDocumentId()
    const refused = newDocumentId()
    const lost = newDocumentId()
    initialFailures.set(refused, new Error('Document not found'))
    syncLinkedChecklistItemSockets([entryOf(dropped), entryOf(refused), entryOf(lost)])
    latest(dropped)?.handlers.onStatus?.('closed', DOCUMENT_UNAVAILABLE)
    // A closed connection is not a refusal.
    latest(lost)?.handlers.onStatus?.('closed', '')

    await vi.waitFor(() =>
      expect(linkedChecklistState.linkedChecklistItemRedacted[refused]).toBe(true),
    )
    expect(linkedChecklistState.linkedChecklistItemRedacted[dropped]).toBe(true)
    expect(linkedChecklistState.linkedChecklistItemOffline[dropped]).toBeUndefined()
    expect(linkedChecklistState.linkedChecklistItemOffline[refused]).toBeUndefined()
    await vi.waitFor(() =>
      expect(linkedChecklistState.linkedChecklistItemOffline[lost]).toBe(true),
    )
    expect(linkedChecklistState.linkedChecklistItemRedacted[lost]).toBeUndefined()
  })

  it('redacts an entry the local access model denies, without subscribing', () => {
    fake.readable = false
    const entry = newDocumentId()
    syncLinkedChecklistItemSockets([entryOf(entry)])

    expect(linkedChecklistState.linkedChecklistItemRedacted[entry]).toBe(true)
    expect(subscriptions.has(entry)).toBe(false)
  })

  // FR-CHECK-064
  it('clears not available offline when the entry values arrive', async () => {
    connectionState.networkOnline = false
    const entry = newDocumentId()
    syncLinkedChecklistItemSockets([entryOf(entry)])
    await vi.waitFor(() =>
      expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBe(true),
    )

    answer(entry, 'Buy milk')

    expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBeUndefined()
    expect(linkedChecklistState.linkedChecklistItemValues[entry]).toEqual({
      properties: { title: 'Buy milk', done: false },
    })
  })

  // FR-CHECK-064
  it('keeps the offline subscription while offline and resolves the entry again online', async () => {
    connectionState.networkOnline = false
    const entry = newDocumentId()
    syncLinkedChecklistItemSockets([entryOf(entry)])
    await vi.waitFor(() =>
      expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBe(true),
    )

    syncLinkedChecklistItemSockets([entryOf(entry)])
    expect(subscriptions.get(entry)).toHaveLength(1)
    expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBe(true)

    connectionState.networkOnline = true
    syncLinkedChecklistItemSockets([entryOf(entry)])
    expect(subscriptions.get(entry)).toHaveLength(2)
    expect(subscriptions.get(entry)?.[0].closed).toBe(true)
    expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBeUndefined()
    await settle()
    expect(linkedChecklistState.linkedChecklistItemOffline[entry]).toBeUndefined()
  })
})
