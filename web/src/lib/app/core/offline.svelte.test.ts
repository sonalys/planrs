import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { canvasStoredValue } from '@/lib/models/canvas/canvas'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'

/*
 * Requirements: FR-SYNC-042, NFR-WS-004. The documents an open page links
 * to are downloaded for offline use a link level at a time: every document
 * of a level is requested in one step and released in one step, and the
 * documents they link to are requested only once the whole level arrived.
 * So a page with many checklist entries and table rows costs a request per
 * level, not one per document.
 */

/** What the downloads did, in order. */
const log: string[] = []
/** Each document's state, as the server would send it. */
const states = new Map<string, Uint8Array>()

vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    constructor(readonly documentId: string) {}
    connect(): void {
      log.push(`connect ${this.documentId}`)
    }
    async waitForInitial(): Promise<Uint8Array> {
      // The server answers once the step that subscribed has ended.
      await new Promise((resolve) => setTimeout(resolve, 0))
      log.push(`state ${this.documentId}`)
      const state = states.get(this.documentId)
      if (!state) throw new Error('Document not found')
      return state
    }
    close(): void {
      log.push(`close ${this.documentId}`)
    }
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})

const { connectionState } = await import('./connection.svelte')
const { offlineState, setOfflinePolicy, trackOfflineDependencies } =
  await import('./offline.svelte')
const { pageDocumentState } = await import('@/lib/app/page/pageDocument.svelte')
const { pageSectionsState } = await import('@/lib/app/page/pageSections.svelte')
const { referencesState } = await import('@/lib/app/page/references.svelte')
const { registerCoreLifecycle } = await import('./lifecycle')
const { routingState } = await import('./routing.svelte')
const { tableDataState } = await import('@/lib/app/page/tableData.svelte')

function stateOf(write: (document: WasmCrdtDocument) => void): Uint8Array {
  const document = new WasmCrdtDocument()
  try {
    write(document)
    return document.encodeState()
  } finally {
    document.free()
  }
}

/** The step each logged action happened in: actions between two states. */
function kinds(entries: readonly string[], ids: readonly DocumentId[]): string[] {
  return entries
    .filter((entry) => ids.some((id) => entry.endsWith(id)))
    .map((entry) => entry.split(' ')[0])
}

describe('offline download of a page and what it links to', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('requests every document of a link level together', async () => {
    const page = newDocumentId()
    const list = newDocumentId()
    const rows = [newDocumentId(), newDocumentId(), newDocumentId()]
    const entries = Array.from({ length: 5 }, () => newDocumentId())
    states.set(
      page,
      stateOf((document) => {
        document.setPageBlocks(
          JSON.stringify([
            { id: 'v', type: 'view', view: { $ref: list, block: 'b' } },
          ]),
        )
        document.setProperty(
          'related',
          JSON.stringify({
            type: 'list',
            item_type: 'reference',
            value: rows.map(($ref) => ({ $ref })),
          }),
        )
      }),
    )
    states.set(
      list,
      stateOf((document) => {
        document.defineShape('page', JSON.stringify({ checklist: 'array' }))
        document.setSection(
          'checklist',
          JSON.stringify(entries.map(($ref) => ({ $ref }))),
        )
      }),
    )
    for (const id of [...rows, ...entries]) {
      states.set(
        id,
        stateOf((document) => {
          document.setProperty('title', JSON.stringify('An entry'))
        }),
      )
    }
    connectionState.networkOnline = true

    setOfflinePolicy(page, 'pinned')
    await vi.waitFor(() => {
      for (const id of entries) expect(log).toContain(`close ${id}`)
    })

    const level = [list, ...rows]
    // The page alone, then its list and rows together, then the entries.
    expect(kinds(log, [page])).toEqual(['connect', 'state', 'close'])
    expect(kinds(log, level)).toEqual([
      ...level.map(() => 'connect'),
      ...level.map(() => 'state'),
      ...level.map(() => 'close'),
    ])
    expect(kinds(log, entries)).toEqual([
      ...entries.map(() => 'connect'),
      ...entries.map(() => 'state'),
      ...entries.map(() => 'close'),
    ])
    // A level is requested only once the one before it is released.
    const lastOf = (ids: readonly DocumentId[], kind: string) =>
      Math.max(...ids.map((id) => log.indexOf(`${kind} ${id}`)))
    const firstOf = (ids: readonly DocumentId[], kind: string) =>
      Math.min(...ids.map((id) => log.indexOf(`${kind} ${id}`)))
    expect(lastOf([page], 'close')).toBeLessThan(firstOf(level, 'connect'))
    expect(lastOf(level, 'close')).toBeLessThan(firstOf(entries, 'connect'))
  })

  // FR-SYNC-042: a level larger than a server batch goes 256 at a time.
  it('requests a large level a server batch at a time', async () => {
    const page = newDocumentId()
    const list = newDocumentId()
    const entries = Array.from({ length: 300 }, () => newDocumentId())
    states.set(
      page,
      stateOf((document) => {
        document.setPageBlocks(
          JSON.stringify([{ id: 'v', type: 'view', view: { $ref: list, block: 'b' } }]),
        )
      }),
    )
    states.set(
      list,
      stateOf((document) => {
        document.defineShape('page', JSON.stringify({ checklist: 'array' }))
        document.setSection('checklist', JSON.stringify(entries.map(($ref) => ({ $ref }))))
      }),
    )
    for (const id of entries) {
      states.set(id, stateOf((document) => document.setProperty('title', '"Entry"')))
    }
    const from = log.length

    setOfflinePolicy(page, 'pinned')
    // About a third of a second alone; the whole suite on a busy machine
    // can take longer than the default second to build 300 documents.
    await vi.waitFor(
      () => {
        for (const id of entries) expect(log).toContain(`close ${id}`)
      },
      { timeout: 5_000 },
    )

    const steps = log.slice(from).filter((entry) => entries.some((id) => entry.endsWith(id)))
    const first = entries.slice(0, 256)
    const rest = entries.slice(256)
    expect(steps.map((entry) => entry.split(' ')[0])).toEqual([
      ...first.map(() => 'connect'),
      ...first.map(() => 'state'),
      ...first.map(() => 'close'),
      ...rest.map(() => 'connect'),
      ...rest.map(() => 'state'),
      ...rest.map(() => 'close'),
    ])
  })

  // FR-SYNC-042, NFR-WS-004: large prefetch processing yields once the 50ms
  // main-thread budget elapses without splitting single-frame subscribe/close steps.
  it('yields to the main thread when prefetch processing exceeds the 50ms budget', async () => {
    const yieldSpy = vi.fn(() => Promise.resolve())
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'scheduler',
    )
    Object.defineProperty(globalThis, 'scheduler', {
      value: { yield: yieldSpy },
      configurable: true,
      writable: true,
    })
    let fakeNow = 0
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      fakeNow += 30
      return fakeNow
    })
    try {
      const page = newDocumentId()
      const list = newDocumentId()
      const entries = Array.from({ length: 4 }, () => newDocumentId())
      states.set(
        page,
        stateOf((document) => {
          document.setPageBlocks(
            JSON.stringify([
              { id: 'v', type: 'view', view: { $ref: list, block: 'b' } },
            ]),
          )
        }),
      )
      states.set(
        list,
        stateOf((document) => {
          document.defineShape('page', JSON.stringify({ checklist: 'array' }))
          document.setSection(
            'checklist',
            JSON.stringify(entries.map(($ref) => ({ $ref }))),
          )
        }),
      )
      for (const id of entries) {
        states.set(
          id,
          stateOf((document) => document.setProperty('title', '"Yield entry"')),
        )
      }
      const from = log.length

      setOfflinePolicy(page, 'pinned')
      await vi.waitFor(() => {
        for (const id of entries) expect(log).toContain(`close ${id}`)
      })

      expect(yieldSpy).toHaveBeenCalled()
      const steps = log
        .slice(from)
        .filter((entry) => entries.some((id) => entry.endsWith(id)))
      expect(steps.map((entry) => entry.split(' ')[0])).toEqual([
        ...entries.map(() => 'connect'),
        ...entries.map(() => 'state'),
        ...entries.map(() => 'close'),
      ])
    } finally {
      nowSpy.mockRestore()
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'scheduler', originalDescriptor)
      } else {
        delete (globalThis as { scheduler?: unknown }).scheduler
      }
    }
  })
})

describe('the documents the canvases of a page name', () => {
  // DR-0057, FR-CANVAS-187: the list of a checklist object and the source
  // of a view object stay available offline, as those of page blocks do.
  it('keeps what the block objects of its canvases name', () => {
    vi.useFakeTimers()
    const restoreLifecycle = registerCoreLifecycle({
      getOfflinePageInputs: () => ({
        snapshot: pageDocumentState.snapshot,
        richTextReferences: Object.values(referencesState.richTextReferences),
        blockLinks: pageSectionsState.pageAndCanvasSections.flatMap((section) =>
          section.type === 'view' && section.view
            ? [{ $ref: section.view.$ref }]
            : [],
        ),
        tableConfigs: tableDataState.tableConfigs,
        viewTableConfigs: tableDataState.viewTableConfigs,
      }),
    })
    try {
      connectionState.networkOnline = false
      routingState.selectedId = newDocumentId()
      const canvasId = newSectionId()
      const list = newDocumentId()
      const viewed = newDocumentId()
      const checklistObject = newSectionId()
      const viewObject = newSectionId()
      const shape = canvasStoredValue('shape', 'block')
      pageDocumentState.snapshot = {
        ...pageDocumentState.snapshot,
        blocks: [{ id: canvasId, type: 'canvas' }],
        inside: {
          [canvasId]: [
            {
              id: checklistObject,
              type: 'checklist',
              parent: canvasId,
              shape,
              block: { type: 'checklist', checklist: { $ref: list } },
            },
            {
              id: viewObject,
              type: 'canvas_object',
              parent: canvasId,
              shape,
              block: {
                type: 'view',
                view: { $ref: viewed, block: newSectionId() },
              },
            },
          ],
        },
      }
      const stop = trackOfflineDependencies()
      vi.advanceTimersByTime(200)
      stop()
      expect(offlineState.offlineDependencyIds).toEqual(
        expect.arrayContaining([viewed]),
      )
      // FR-CHECK-090: a list document an old checklist object names is
      // not read.
      expect(offlineState.offlineDependencyIds).not.toContain(list)
    } finally {
      restoreLifecycle()
      vi.useRealTimers()
    }
  })

  // FR-SYNC-045: Settings -> Offline hides default Rotate (`auto`) documents
  // while keeping explicitly pinned/excluded rules visible and preserving storage totals.
  it('filters default Rotate rows from offlineStorageRows while keeping pinned/excluded rules', () => {
    const pinnedId = newDocumentId()
    const excludedId = newDocumentId()
    const rotateId = newDocumentId()
    const prevPolicies = { ...offlineState.offlinePolicies }
    const prevRecent = [...offlineState.offlineRecent]
    try {
      offlineState.offlinePolicies = {
        [pinnedId]: 'pinned',
        [excludedId]: 'excluded',
        [rotateId]: 'auto',
      }
      offlineState.offlineRecent = [
        { id: rotateId, accessedAt: Date.now() },
        { id: pinnedId, accessedAt: Date.now() - 1000 },
      ]
      const ids = offlineState.offlineStorageRows.map((row) => row.id)
      expect(ids).toContain(pinnedId)
      expect(ids).toContain(excludedId)
      expect(ids).not.toContain(rotateId)
      expect(
        offlineState.offlineStorageRows.every((row) => row.policy !== 'auto'),
      ).toBe(true)
    } finally {
      offlineState.offlinePolicies = prevPolicies
      offlineState.offlineRecent = prevRecent
    }
  })
})
