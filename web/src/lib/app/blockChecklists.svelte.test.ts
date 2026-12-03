import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers, SubscriptionMode } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'

/*
 * Requirements: NFR-WS-004. A checklist block reads each entry's label and
 * checked state from the entry's one live subscription, whose answer carries
 * them. It does not also read each entry's full state, which cost every
 * entry a subscription and an unsubscription of its own.
 */

/** Each subscription the block opened: its document and mode. */
const opened: Array<{ id: string; mode: SubscriptionMode }> = []
/** The documents whose full state was read. */
const read: string[] = []
const states = new Map<string, Uint8Array>()
/** Why reading a document's state fails, by document. */
const readFailures = new Map<string, Error>()
/** Why a subscription's first answer does not come, by document. */
const initialFailures = new Map<string, Error>()
const entryValues = new Map<string, Record<string, unknown>>()
/** Each subscription's handlers, by document. */
const handlersOf = new Map<string, SocketHandlers>()
/** The first entry of every list whose rows were built, once per build. */
const rowBuilds: string[] = []

vi.mock('@/lib/models/checklistView', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/models/checklistView')>()
  return {
    ...original,
    checklistViewItems: (...args: Parameters<typeof original.checklistViewItems>) => {
      rowBuilds.push(args[1][0]?.$ref ?? '')
      return original.checklistViewItems(...args)
    },
  }
})

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: async (id: DocumentId) => {
    read.push(id)
    const failure = readFailures.get(id)
    if (failure) throw failure
    const state = states.get(id)
    if (!state) throw new Error('Document not found')
    return state
  },
}))

vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    private answered: Promise<void> | null = null
    constructor(
      readonly documentId: string,
      readonly mode: SubscriptionMode,
      readonly handlers: SocketHandlers,
    ) {}
    connect(): void {
      opened.push({ id: this.documentId, mode: this.mode })
      handlersOf.set(this.documentId, this.handlers)
      // The acknowledgement and the section values share the answer.
      this.answered = new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
        const values = entryValues.get(this.documentId)
        if (!values || this.mode.kind !== 'sections') return
        for (const section of this.mode.sections) {
          const present = section === 'properties'
          this.handlers.onSectionEvent?.({
            type: 'section_event',
            document_id: this.documentId,
            id: 1,
            section,
            present,
            value: present ? values : undefined,
          })
        }
      })
    }
    async waitForInitial(): Promise<Uint8Array> {
      await this.answered
      const failure = initialFailures.get(this.documentId)
      if (failure) throw failure
      return new Uint8Array()
    }
    close(): void {}
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})

vi.mock('./access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access.svelte')>()),
  canReadReference: () => true,
}))

const {
  blockChecklistsState,
  blockChecklistKey,
  buildBlockChecklistItems,
  loadBlockChecklist,
  refreshBlockChecklistsOnNetworkChange,
} = await import('./blockChecklists.svelte')
const { connectionState } = await import('./connection.svelte')
const { DOCUMENT_UNAVAILABLE } = await import('@/lib/api/socket')
const { REDACTED_REFERENCE } = await import('@/lib/models/references')

/** Store a list document naming `entries`, and return its id. */
function storeList(entries: readonly DocumentId[]): DocumentId {
  const list = newDocumentId()
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify({ checklist: 'array' }))
  document.setSection(
    'checklist',
    JSON.stringify(
      entries.map(($ref) => ({ $ref, properties: { label: 'title', done: 'done' } })),
    ),
  )
  states.set(list, document.encodeState())
  document.free()
  return list
}

function rowsOf(list: DocumentId) {
  return (
    blockChecklistsState.blockChecklists[blockChecklistKey(list, 'checklist')]
      ?.items ?? []
  )
}

function rowOf(list: DocumentId, entry: DocumentId) {
  return rowsOf(list).find((item) => item.targetId === entry)
}

/** Deliver an entry's values, as its subscription does when it answers. */
function answer(entry: DocumentId, title: string): void {
  handlersOf.get(entry)?.onSectionEvent?.({
    type: 'section_event',
    document_id: entry,
    id: 3,
    section: 'properties',
    present: true,
    value: { title, done: { type: 'boolean', value: false } },
  })
}

/** Long enough for the once-per-frame refresh (FR-CHECK-062) to run. */
const frame = () => new Promise((resolve) => setTimeout(resolve, 150))

describe('opening a checklist block', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('reads its entries from their subscriptions, not one state each', async () => {
    const list = newDocumentId()
    const entries = Array.from({ length: 40 }, () => newDocumentId())
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify({ checklist: 'array' }))
    document.setSection(
      'checklist',
      JSON.stringify(
        entries.map(($ref) => ({ $ref, properties: { label: 'title', done: 'done' } })),
      ),
    )
    states.set(list, document.encodeState())
    document.free()
    entries.forEach((id, index) => {
      entryValues.set(id, {
        title: `Entry ${index + 1}`,
        done: { type: 'boolean', value: index % 2 === 0 },
      })
    })

    await loadBlockChecklist(newSectionId(), list, 'checklist')

    // The list is read once; no entry's state is.
    expect(read).toEqual([list])
    const entryModes = opened.filter(({ id }) => id !== list)
    expect(entryModes.map(({ id }) => id).toSorted()).toEqual(entries.toSorted())
    expect(entryModes.every(({ mode }) => mode.kind === 'sections')).toBe(true)
    const items =
      blockChecklistsState.blockChecklists[blockChecklistKey(list, 'checklist')]
        ?.items ?? []
    expect(items.map((item) => item.label)).toEqual(
      entries.map((_, index) => `Entry ${index + 1}`),
    )
    expect(items.map((item) => item.done)).toEqual(
      entries.map((_, index) => index % 2 === 0),
    )
    expect(items.every((item) => item.loaded)).toBe(true)
  })

  // FR-CHECK-062: values that arrive on separate turns are drawn together,
  // once per frame of the screen, instead of rebuilding every row for each.
  it('rebuilds its rows once for values that arrive one after another', async () => {
    const list = newDocumentId()
    const entries = Array.from({ length: 40 }, () => newDocumentId())
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify({ checklist: 'array' }))
    document.setSection(
      'checklist',
      JSON.stringify(entries.map(($ref) => ({ $ref, properties: { label: 'title', done: 'done' } }))),
    )
    states.set(list, document.encodeState())
    document.free()
    // Nothing answers on its own: the values come below, one turn each.
    for (const id of entries) entryValues.delete(id)
    await loadBlockChecklist(newSectionId(), list, 'checklist')
    expect(entries.every((id) => handlersOf.has(id))).toBe(true)

    rowBuilds.length = 0
    for (const [index, id] of entries.entries()) {
      handlersOf.get(id)?.onSectionEvent?.({
        type: 'section_event',
        document_id: id,
        id: 2,
        section: 'properties',
        present: true,
        value: { title: `Late ${index + 1}`, done: { type: 'boolean', value: true } },
      })
      await Promise.resolve()
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(rowBuilds.filter((first) => first === entries[0])).toHaveLength(1)
    const items =
      blockChecklistsState.blockChecklists[blockChecklistKey(list, 'checklist')]
        ?.items ?? []
    expect(items.map((item) => item.label)).toEqual(
      entries.map((_, index) => `Late ${index + 1}`),
    )
  })
})

/*
 * FR-CHECK-063–FR-CHECK-065: a connection that is down, or slow to answer,
 * is not a denial. An entry whose first answer does not come, and that the device
 * holds no copy of, shows as not available offline while the network is
 * offline and as not loaded otherwise; it is filled in when the connection
 * returns. Only the server refusing the entry's document redacts it.
 */
describe('checklist entries without a connection', () => {
  beforeAll(async () => {
    await initWasm()
  })

  afterEach(() => {
    connectionState.networkOnline = true
  })

  // FR-CHECK-064, FR-CHECK-065
  it('shows an entry unanswered offline as not available offline, and resolves it once back', async () => {
    const [timedOut, notCached, refused, answered, deniedLater] = Array.from(
      { length: 5 },
      () => newDocumentId(),
    )
    const list = storeList([timedOut, notCached, refused, answered, deniedLater])
    for (const id of [timedOut, deniedLater]) {
      initialFailures.set(
        id,
        new Error('Timed out waiting for the initial document state'),
      )
    }
    initialFailures.set(
      notCached,
      new Error('This page is not cached for offline use'),
    )
    initialFailures.set(refused, new Error(DOCUMENT_UNAVAILABLE))
    entryValues.set(answered, { title: 'Shown', done: { type: 'boolean', value: true } })
    connectionState.networkOnline = false

    await loadBlockChecklist(newSectionId(), list, 'checklist')

    for (const entry of [timedOut, notCached, deniedLater]) {
      const row = rowOf(list, entry)
      expect(row?.label).not.toBe(REDACTED_REFERENCE)
      expect(row?.loaded).toBe(false)
      // Shown as not available offline, not as a loading placeholder.
      expect(row?.offline).toBe(true)
    }
    expect(rowOf(list, refused)?.label).toBe(REDACTED_REFERENCE)
    expect(rowOf(list, refused)?.offline).toBeUndefined()
    expect(rowOf(list, answered)?.label).toBe('Shown')
    expect(rowOf(list, answered)?.offline).toBeUndefined()

    // The network is back: not loaded until the subscriptions answer.
    connectionState.networkOnline = true
    refreshBlockChecklistsOnNetworkChange()
    for (const entry of [timedOut, notCached, deniedLater]) {
      expect(rowOf(list, entry)?.offline).toBeUndefined()
      expect(rowOf(list, entry)?.loaded).toBe(false)
      expect(rowOf(list, entry)?.label).not.toBe(REDACTED_REFERENCE)
    }

    // The subscriptions answer: values when readable, redacted only when
    // the server refuses.
    answer(timedOut, 'Back')
    answer(notCached, 'Cached later')
    handlersOf.get(deniedLater)?.onError?.('forbidden')
    await frame()
    expect(rowOf(list, timedOut)?.label).toBe('Back')
    expect(rowOf(list, notCached)?.label).toBe('Cached later')
    expect(rowOf(list, deniedLater)?.label).toBe(REDACTED_REFERENCE)
    expect(rowsOf(list).every((row) => row.loaded)).toBe(true)
    expect(rowsOf(list).some((row) => row.offline)).toBe(false)
  })

  // FR-CHECK-064
  it('leaves an entry the server is slow to answer online not loaded, not offline or redacted', async () => {
    const slow = newDocumentId()
    const list = storeList([slow])
    initialFailures.set(
      slow,
      new Error('Timed out waiting for the initial document state'),
    )
    connectionState.networkOnline = true

    await loadBlockChecklist(newSectionId(), list, 'checklist')

    const row = rowOf(list, slow)
    expect(row?.loaded).toBe(false)
    expect(row?.offline).toBeUndefined()
    expect(row?.label).not.toBe(REDACTED_REFERENCE)

    // Going offline before it answers shows it as not available offline.
    connectionState.networkOnline = false
    refreshBlockChecklistsOnNetworkChange()
    expect(rowOf(list, slow)?.offline).toBe(true)
  })

  // FR-CHECK-063, FR-CHECK-065
  it('keeps shown entries through a closed connection and redacts a refused one', async () => {
    const entries = Array.from({ length: 3 }, () => newDocumentId())
    const list = storeList(entries)
    entries.forEach((id, index) => {
      entryValues.set(id, {
        title: `Entry ${index + 1}`,
        done: { type: 'boolean', value: false },
      })
    })
    await loadBlockChecklist(newSectionId(), list, 'checklist')
    expect(rowsOf(list).map((row) => row.label)).toEqual([
      'Entry 1',
      'Entry 2',
      'Entry 3',
    ])

    // The connection closes, as when the server restarts.
    for (const id of entries) handlersOf.get(id)?.onStatus?.('closed', 'code 1006')
    for (const id of entries) handlersOf.get(id)?.onStatus?.('offline')
    await frame()
    expect(rowsOf(list).map((row) => row.label)).toEqual([
      'Entry 1',
      'Entry 2',
      'Entry 3',
    ])

    // The server drops one entry's document, and refuses another.
    const [dropped, denied, kept] = entries
    if (!dropped || !denied || !kept) throw new Error('three entries expected')
    handlersOf.get(dropped)?.onStatus?.('closed', DOCUMENT_UNAVAILABLE)
    handlersOf.get(denied)?.onError?.('forbidden')
    await frame()
    expect(rowOf(list, dropped)?.label).toBe(REDACTED_REFERENCE)
    expect(rowOf(list, denied)?.label).toBe(REDACTED_REFERENCE)
    expect(rowOf(list, kept)?.label).toBe('Entry 3')
  })

  // FR-CHECK-064, FR-CHECK-065
  it('does not redact an entry whose state cannot be read offline', async () => {
    const [notCached, refused] = [newDocumentId(), newDocumentId()]
    readFailures.set(notCached, new Error('This page is not cached for offline use'))
    readFailures.set(refused, new Error(DOCUMENT_UNAVAILABLE))
    connectionState.networkOnline = false
    const annotations = [notCached, refused].map(($ref) => ({
      $ref,
      properties: { label: 'title', done: 'done' },
    }))

    // A block built from entries it has no subscriptions for yet reads them.
    const items = await buildBlockChecklistItems(
      newSectionId(),
      annotations,
      blockChecklistKey(newDocumentId(), 'checklist'),
    )

    const [first, second] = items
    expect(first?.label).not.toBe(REDACTED_REFERENCE)
    expect(first?.loaded).toBe(false)
    expect(first?.offline).toBe(true)
    expect(second?.label).toBe(REDACTED_REFERENCE)
  })
})
