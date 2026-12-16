import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { newDocumentId, newSectionId } from '@/lib/models/ids'

const fake = vi.hoisted(() => {
  interface Handlers {
    onInitial?: (state: Uint8Array) => void
    onUpdate?: (update: Uint8Array, event: null) => void
    onSectionEvent?: (event: {
      section: string
      present: boolean
      value: unknown
    }) => void
  }
  const sockets: FakeSocket[] = []

  const access = { real: false }
  class FakeSocket {
    closed = false
    constructor(
      readonly documentId: string,
      readonly mode: { kind: string },
      readonly handlers: Handlers,
    ) {
      sockets.push(this)
    }
    connect(): void {}
    close(): void {
      this.closed = true
    }
    sendUpdate(): void {}
    sendAwareness(): void {}
    send(): void {}
    waitForInitial(): Promise<Uint8Array> {
      return new Promise(() => {})
    }
  }
  return { sockets, FakeSocket, access }
})

vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  DocumentSocket: fake.FakeSocket,
}))
vi.mock('@/lib/models/page/referenceAccess', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/lib/models/page/referenceAccess')>()
  return {
    ...original,
    referenceAccessKind: (
      ...args: Parameters<typeof original.referenceAccessKind>
    ) =>
      fake.access.real ? original.referenceAccessKind(...args) : 'readable',
  }
})
vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: () => new Promise(() => {}),
}))

const { pageDocumentState, refreshSnapshot } = await import(
  './pageDocument.svelte'
)
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { retainViewSource } = await import('./viewSources.svelte')
const { resolveViewTarget } = await import('./viewSource.svelte')
const { pageSectionsState } = await import('./pageSections.svelte')
const { blockChecklistForSection, blockChecklistItems, setChecklistList } =
  await import('./blockChecklists.svelte')

const POINTED = newDocumentId()

function sourcePage(): WasmCrdtDocument {
  const doc = new WasmCrdtDocument()
  doc.setPageBlocks(JSON.stringify([{ id: 'list', type: 'checklist' }]))
  doc.addBlocks(
    JSON.stringify([
      {
        block: { id: 'e1', type: 'entry', checked: true, label: 'Buy milk' },
        parent: 'list',
        label: '<rich-text v="1"><p>Buy milk</p></rich-text>',
      },
      {
        block: {
          id: 'e2',
          type: 'entry',
          page: { $ref: POINTED, label: 'title', done: 'done' },
        },
        parent: 'list',
      },
    ]),
  )
  return doc
}

function socketOf(id: string, kind: string) {
  const socket = fake.sockets.find(
    (entry) =>
      entry.documentId === id && entry.mode.kind === kind && !entry.closed,
  )
  if (!socket) throw new Error(`no ${kind} socket for ${id}`)
  return socket
}

beforeAll(() => initWasm())

beforeEach(() => {
  fake.sockets.length = 0
  fake.access.real = false
  accessState.pageCanWrite = true
})

describe('a view of a checklist whose entries are blocks of its page', () => {
  it('shows the entries of the viewed page, live and read-only', async () => {
    const viewed = newDocumentId()
    const view = newSectionId()
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(
      0,
      JSON.stringify({
        id: view,
        type: 'view',
        view: { $ref: viewed, block: 'list' },
      }),
    )
    routingState.selectedId = newDocumentId()
    pageDocumentState.crdt = document
    pageDocumentState.socket = {
      sendUpdate: () => {},
    } as unknown as DocumentSocket
    refreshSnapshot()

    const source = sourcePage()
    const release = retainViewSource(viewed)
    socketOf(viewed, 'stream').handlers.onInitial?.(source.encodeState())

    const rows = () =>
      blockChecklistItems(view).map((item) => ({
        id: item.targetId,
        label: item.label,
        done: item.done,
        loaded: item.loaded,
      }))
    expect(blockChecklistForSection(view)?.entries?.view).toBe(true)
    expect(rows()).toEqual([
      { id: 'e1', label: 'Buy milk', done: true, loaded: true },
      { id: 'e2', label: '', done: false, loaded: true },
    ])
    const u1 = source.writeLabelContent(
      'e1',
      '<rich-text v="1"><p>Buy oat milk</p></rich-text>',
      null,
    )
    const u2 = source.setBlockFields('e1', JSON.stringify({ checked: false }))
    for (const update of [u1, u2]) {
      socketOf(viewed, 'stream').handlers.onUpdate?.(update, null)
    }
    expect(rows()[0]).toEqual({
      id: 'e1',
      label: 'Buy oat milk',
      done: false,
      loaded: true,
    })
    expect(fake.sockets.some((socket) => socket.documentId === POINTED)).toBe(
      false,
    )
    expect(rows()[1]).toEqual({
      id: 'e2',
      label: '',
      done: false,
      loaded: true,
    })
    expect(await setChecklistList(view, [])).toBe(false)
    expect(rows()).toHaveLength(2)
    release()
  })
})

function openView() {
  const viewed = newDocumentId()
  const view = newSectionId()
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(
    0,
    JSON.stringify({
      id: view,
      type: 'view',
      view: { $ref: viewed, block: 'list' },
    }),
  )
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = document
  pageDocumentState.socket = {
    sendUpdate: () => {},
  } as unknown as DocumentSocket
  refreshSnapshot()

  const source = sourcePage()
  const release = retainViewSource(viewed)
  const stream = socketOf(viewed, 'stream')
  stream.handlers.onInitial?.(source.encodeState())

  const change = (make: (doc: WasmCrdtDocument) => Uint8Array) => {
    const update = make(source)
    stream.handlers.onUpdate?.(update, null)
  }
  const rows = () =>
    blockChecklistItems(view).map((item) => ({
      id: item.targetId,
      label: item.label,
    }))
  const streams = () =>
    fake.sockets.filter(
      (socket) => socket.documentId === viewed && socket.mode.kind === 'stream',
    )
  return { view, change, rows, streams, stream, release }
}

describe('a view of a checklist is a pointer to it', () => {
  it('shows an entry added to the viewed checklist, in its place', () => {
    const { view, change, rows, streams, stream, release } = openView()
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e2'])

    change((doc) =>
      doc.addBlocks(
        JSON.stringify([
          {
            block: { id: 'e3', type: 'entry', label: 'Call Ana' },
            parent: 'list',
            before: 'e2',
          },
        ]),
      ),
    )
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e3', 'e2'])
    expect(rows()[1]).toEqual({ id: 'e3', label: 'Call Ana' })
    expect(blockChecklistForSection(view)?.entries?.view).toBe(true)
    expect(streams()).toEqual([stream])
    release()
  })
  it('drops an entry removed from the viewed checklist', () => {
    const { change, rows, streams, stream, release } = openView()
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e2'])

    change((doc) => doc.removeBlock('e1'))
    expect(rows().map(({ id }) => id)).toEqual(['e2'])
    expect(streams()).toEqual([stream])
    release()
  })
  it('moves an entry moved in the viewed checklist', () => {
    const { change, rows, streams, stream, release } = openView()
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e2'])

    change((doc) => doc.moveBlock('e1', null))
    expect(rows().map(({ id }) => id)).toEqual(['e2', 'e1'])
    expect(rows()[1]).toEqual({ id: 'e1', label: 'Buy milk' })
    expect(streams()).toEqual([stream])
    release()
  })
  it('shows nothing but why once the viewed checklist is removed', () => {
    const { view, change, rows, streams, stream, release } = openView()
    const target = () => {
      const config = pageSectionsState.pageSections.find(
        (section) => section.id === view,
      )?.view
      if (!config) throw new Error('the view block is not on the page')
      return resolveViewTarget(config)
    }
    expect(rows()).toHaveLength(2)
    expect(target().status).toBe('ready')

    change((doc) => doc.removeBlock('list'))
    expect(rows()).toEqual([])
    expect(blockChecklistForSection(view)).toBeNull()
    expect(target()).toEqual({
      status: 'error',
      message: expect.stringContaining(
        'The block this view shows was removed from',
      ),
    })
    expect(streams()).toEqual([stream])
    release()
  })
})
