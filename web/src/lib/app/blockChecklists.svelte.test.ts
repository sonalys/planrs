import { beforeAll, describe, expect, it, vi } from 'vitest'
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

const { blockChecklistsState, blockChecklistKey, loadBlockChecklist } =
  await import('./blockChecklists.svelte')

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
