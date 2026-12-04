import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, readBlock, readBlocksInside, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  addPageBlocks,
  pageBlockRoots,
  removePageBlock,
  setPageBlocks,
} from '@/lib/collab/pageBlocks'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { newDocumentId, newSectionId } from '@/lib/models/ids'

/*
 * Requirements: a view of a checklist whose entries are blocks of its page
 * shows those entries, read from that page and live, read-only to everyone
 * (FR-CHECK-020, FR-CHECK-021, FR-CHECK-046, FR-SECTION-117); an entry that
 * points at a page shows that page's label and checked state, read by a
 * subscription of its own (FR-CHECK-062–065). A view is only a pointer: an
 * entry added to, removed from, or moved in the viewed checklist shows in the
 * view through the stream it already holds, and the checklist removed leaves
 * the view nothing to show but why (FR-SECTION-117, FR-SECTION-081).
 */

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
  /** When set, access is decided by the real model, not as readable. */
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
// The viewed page and the page an entry points at are readable; the test
// has no access snapshot for them. A test that sets `fake.access.real`
// decides access with the real model.
vi.mock('@/lib/models/referenceAccess', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/models/referenceAccess')>()
  return {
    ...original,
    referenceAccessKind: (...args: Parameters<typeof original.referenceAccessKind>) =>
      fake.access.real ? original.referenceAccessKind(...args) : 'readable',
  }
})
// A page's state read on its own never answers: an entry's values come
// from its subscription.
vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: () => new Promise(() => {}),
}))

const { pageDocumentState, refreshSnapshot } = await import(
  './pageDocument.svelte'
)
const { routingState } = await import('./routing.svelte')
const {
  accessState,
  checklistItemCanTick,
  checklistItemCanWrite,
  resetReferenceAccessOnChange,
} = await import('./access.svelte')
const { removeChecklistItem, saveChecklistLabel, toggleChecklist } = await import(
  './checklistItems.svelte'
)
const { handleChecklistReorderKeydown, indentChecklistItem } = await import(
  './checklistReorder.svelte'
)
const {
  checklistEntryEditorState,
  openEditChecklistEntryEditor,
  unpointChecklistEntryEditor,
} = await import('./checklistEntryEditor.svelte')
const { authState } = await import('./auth.svelte')
const { connectionState, workspace } = await import('./connection.svelte')
const { documentsState } = await import('./documents.svelte')
const { REDACTED_REFERENCE } = await import('@/lib/models/references')
const { retainViewSource } = await import('./viewSources.svelte')
const { resolveViewTarget } = await import('./viewSource.svelte')
const { pageSectionsState } = await import('./pageSections.svelte')
const {
  blockChecklistForSection,
  blockChecklistItems,
  setChecklistList,
  syncBlockChecklists,
} = await import('./blockChecklists.svelte')

const POINTED = newDocumentId()

/** The viewed page: a checklist block holding two entries. */
function sourcePage(): Y.Doc {
  const doc = new Y.Doc()
  doc.transact(() => {
    const roots = pageBlockRoots(doc)
    setPageBlocks(roots, [{ id: 'list', type: 'checklist' }])
    const entries = [
      { id: 'e1', fields: { checked: true, label: '<p>Buy milk</p>' } },
      { id: 'e2', page: { $ref: POINTED, label: 'title', done: 'done' } },
    ]
    for (const { id, page, fields } of entries) {
      roots.blocks.set(id, { id, type: 'entry', ...(page ? { page } : {}) })
      roots.parents.set(id, 'list')
      roots.order.push([id])
      for (const [name, value] of Object.entries(fields ?? {})) {
        roots.fields.set(`${id}|${name}`, value)
      }
    }
  })
  return doc
}

function socketOf(id: string, kind: string) {
  const socket = fake.sockets.find(
    (entry) => entry.documentId === id && entry.mode.kind === kind && !entry.closed,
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

/**
 * Open a page holding the checklist block `list` whose entries are
 * `entries`, as the device that holds it does.
 */
function openEntryPage(entries: Array<{ block: Record<string, unknown> }>): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(0, JSON.stringify({ id: 'list', type: 'checklist' }))
  document.addBlocks(JSON.stringify(entries.map(({ block }) => ({ block, parent: 'list' }))))
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = document
  pageDocumentState.socket = { sendUpdate: () => {} } as unknown as DocumentSocket
  refreshSnapshot()
  return document
}

describe('an entry whose page the device knows nothing of yet', () => {
  // FR-CHECK-064, FR-CHECK-065: access the device does not know is no
  // denial: the page is asked for, the entry shows as not loaded, and it is
  // decided again once the device knows.
  it('an entry whose page\'s access is not known yet', async () => {
    fake.access.real = true
    const unknown = newDocumentId()
    const me = newDocumentId()
    authState.session = { user_id: me, role: 'member' } as never
    // The member may read the page, once the device knows it is there.
    accessState.accessRelations = [
      { subject_id: me, object_type: 'document', object_id: unknown, relation: 'viewer' },
    ] as typeof accessState.accessRelations
    connectionState.networkOnline = true
    documentsState.documents = []
    accessState.accessControl = null
    accessState.hydratedDocuments = {}
    accessState.deniedReferenceIds = {}
    resetReferenceAccessOnChange()
    let answer: (found: { document: unknown; fromServer: boolean }) => void = () => {}
    const lookup = vi
      .spyOn(workspace, 'lookupDocument')
      .mockImplementation(() => new Promise((resolve) => (answer = resolve as typeof answer)))
    openEntryPage([
      { block: { id: 'e1', type: 'entry', page: { $ref: unknown, label: 'title', done: 'done' } } },
    ])
    const row = () => {
      const item = blockChecklistItems('list')[0]
      return { label: item?.label, loaded: item?.loaded }
    }

    syncBlockChecklists()
    // Asked for, not subscribed to, and not redacted.
    expect(lookup).toHaveBeenCalledWith(unknown)
    expect(fake.sockets.some((socket) => socket.documentId === unknown)).toBe(false)
    expect(row()).toEqual({ label: '', loaded: false })
    expect(row().label).not.toBe(REDACTED_REFERENCE)

    // The server says what it is: the device may read it, and the entry
    // reads it by a subscription of its own.
    answer({
      document: {
        id: unknown,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { content_type: 'page', title: 'Found' },
      },
      fromServer: true,
    })
    await vi.waitFor(() => expect(accessState.hydratedDocuments[unknown]).toBeDefined())
    syncBlockChecklists()
    socketOf(unknown, 'sections').handlers.onSectionEvent?.({
      section: 'properties',
      present: true,
      value: { title: 'Found', done: { type: 'boolean', value: false } },
    })
    await vi.waitFor(() => expect(row()).toEqual({ label: 'Found', loaded: true }))
    lookup.mockRestore()
    authState.session = null
    accessState.accessRelations = []
    accessState.hydratedDocuments = {}
  })
})

describe('a view of a checklist whose entries are blocks of its page', () => {
  // FR-CHECK-020, FR-CHECK-021, FR-CHECK-046, FR-SECTION-117
  it('shows the entries of the viewed page, live and read-only', async () => {
    const viewed = newDocumentId()
    const view = newSectionId()
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(
      0,
      JSON.stringify({ id: view, type: 'view', view: { $ref: viewed, block: 'list' } }),
    )
    routingState.selectedId = newDocumentId()
    pageDocumentState.crdt = document
    pageDocumentState.socket = { sendUpdate: () => {} } as unknown as DocumentSocket
    refreshSnapshot()

    const source = sourcePage()
    const release = retainViewSource(viewed)
    socketOf(viewed, 'stream').handlers.onInitial?.(Y.encodeStateAsUpdate(source))

    const rows = () =>
      blockChecklistItems(view).map((item) => ({
        id: item.targetId,
        label: item.label,
        done: item.done,
        loaded: item.loaded,
      }))
    expect(blockChecklistForSection(view)?.entries?.view).toBe(true)
    expect(rows()).toEqual([
      { id: 'e1', label: '<p>Buy milk</p>', done: true, loaded: true },
      { id: 'e2', label: '', done: false, loaded: false },
    ])

    // A change on the viewed page reaches the view without a reload.
    const updates: Uint8Array[] = []
    source.on('update', (update: Uint8Array) => updates.push(update))
    source.transact(() => {
      pageBlockRoots(source).fields.set('e1|label', '<p>Buy oat milk</p>')
      pageBlockRoots(source).fields.set('e1|checked', false)
    })
    for (const update of updates) {
      socketOf(viewed, 'stream').handlers.onUpdate?.(update, null)
    }
    expect(rows()[0]).toEqual({
      id: 'e1',
      label: '<p>Buy oat milk</p>',
      done: false,
      loaded: true,
    })

    // The entry that points at a page shows that page's values.
    syncBlockChecklists()
    socketOf(POINTED, 'sections').handlers.onSectionEvent?.({
      section: 'properties',
      present: true,
      value: { title: 'Pointed page', done: { type: 'boolean', value: true } },
    })
    await vi.waitFor(() =>
      expect(rows()[1]).toEqual({
        id: 'e2',
        label: 'Pointed page',
        done: true,
        loaded: true,
      }),
    )

    // Nothing is written through the view.
    expect(await setChecklistList(view, [])).toBe(false)
    expect(rows()).toHaveLength(2)
    release()
  })
})

/**
 * The open page holds one view of block `list` of a page streamed with
 * `sourcePage()`'s content, retained once. `change` makes a change on the
 * viewed page and sends it down that one stream, as the server would.
 */
function openView() {
  const viewed = newDocumentId()
  const view = newSectionId()
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(
    0,
    JSON.stringify({ id: view, type: 'view', view: { $ref: viewed, block: 'list' } }),
  )
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = document
  pageDocumentState.socket = { sendUpdate: () => {} } as unknown as DocumentSocket
  refreshSnapshot()

  const source = sourcePage()
  const release = retainViewSource(viewed)
  const stream = socketOf(viewed, 'stream')
  stream.handlers.onInitial?.(Y.encodeStateAsUpdate(source))

  const change = (make: (roots: ReturnType<typeof pageBlockRoots>) => void) => {
    const updates: Uint8Array[] = []
    const record = (update: Uint8Array) => updates.push(update)
    source.on('update', record)
    source.transact(() => make(pageBlockRoots(source)))
    source.off('update', record)
    for (const update of updates) stream.handlers.onUpdate?.(update, null)
  }
  const rows = () =>
    blockChecklistItems(view).map((item) => ({
      id: item.targetId,
      label: item.label,
    }))
  // Every change reached the view through the stream retained at the start.
  const streams = () =>
    fake.sockets.filter(
      (socket) => socket.documentId === viewed && socket.mode.kind === 'stream',
    )
  return { view, change, rows, streams, stream, release }
}

describe('a view of a checklist is a pointer to it', () => {
  // FR-SECTION-117
  it('shows an entry added to the viewed checklist, in its place', () => {
    const { view, change, rows, streams, stream, release } = openView()
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e2'])

    change((roots) =>
      addPageBlocks(roots, [
        {
          block: { id: 'e3', type: 'entry', label: '<p>Call Ana</p>' },
          parent: 'list',
          before: 'e2',
        },
      ]),
    )
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e3', 'e2'])
    expect(rows()[1]).toEqual({ id: 'e3', label: '<p>Call Ana</p>' })
    expect(blockChecklistForSection(view)?.entries?.view).toBe(true)
    expect(streams()).toEqual([stream])
    release()
  })

  // FR-SECTION-117
  it('drops an entry removed from the viewed checklist', () => {
    const { change, rows, streams, stream, release } = openView()
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e2'])

    change((roots) => removePageBlock(roots, 'e1'))
    expect(rows().map(({ id }) => id)).toEqual(['e2'])
    expect(streams()).toEqual([stream])
    release()
  })

  // FR-SECTION-117
  it('moves an entry moved in the viewed checklist', () => {
    const { change, rows, streams, stream, release } = openView()
    expect(rows().map(({ id }) => id)).toEqual(['e1', 'e2'])

    change((roots) => {
      roots.order.delete(roots.order.toArray().indexOf('e1'), 1)
      roots.order.push(['e1'])
    })
    expect(rows().map(({ id }) => id)).toEqual(['e2', 'e1'])
    expect(rows()[1]).toEqual({ id: 'e1', label: '<p>Buy milk</p>' })
    expect(streams()).toEqual([stream])
    release()
  })

  // FR-SECTION-117, FR-SECTION-081
  it('shows nothing but why once the viewed checklist is removed', () => {
    const { view, change, rows, streams, stream, release } = openView()
    // What the page's view block resolves, as the page body does.
    const target = () => {
      const config = pageSectionsState.pageSections.find(
        (section) => section.id === view,
      )?.view
      if (!config) throw new Error('the view block is not on the page')
      return resolveViewTarget(config)
    }
    expect(rows()).toHaveLength(2)
    expect(target().status).toBe('ready')

    change((roots) => removePageBlock(roots, 'list'))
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

describe('an entry pointing at a page the writer cannot change', () => {
  // FR-CHECK-078: removing, indenting, moving, or unpointing an entry block
  // writes only the open page; its tick and label are the pointed page's.
  it('an entry pointing at a page the writer cannot change', async () => {
    fake.access.real = true
    const readOnly = newDocumentId()
    const me = newDocumentId()
    authState.session = { user_id: me, role: 'member' } as never
    documentsState.documents = [
      {
        id: readOnly,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { content_type: 'page', title: 'Read only' },
      },
    ]
    accessState.accessRelations = [
      { subject_id: me, object_type: 'document', object_id: readOnly, relation: 'viewer' },
    ] as typeof accessState.accessRelations
    accessState.accessControl = null
    resetReferenceAccessOnChange()
    const document = openEntryPage([
      { block: { id: 'e1', type: 'entry', label: '<p>One</p>' } },
      { block: { id: 'e2', type: 'entry', page: { $ref: readOnly, label: 'title', done: 'done' } } },
      { block: { id: 'e3', type: 'entry', label: '<p>Three</p>' } },
    ])
    const row = (id: string) => {
      const item = blockChecklistItems('list').find((entry) => entry.targetId === id)
      if (!item) throw new Error(`no row for ${id}`)
      return item
    }
    const ids = () => readBlocksInside(document, 'list').map(({ id }) => id)

    expect(checklistItemCanWrite(row('e2'))).toBe(true)
    expect(checklistItemCanTick(row('e2'))).toBe(false)
    expect(checklistItemCanTick(row('e1'))).toBe(true)

    // Its tick and its label are the read-only page's: nothing is written.
    await toggleChecklist(row('e2'), 'list')
    await saveChecklistLabel(row('e2'), 'Renamed', 'list')
    expect(row('e2').done).toBe(false)
    expect(readBlock(document, 'e2')).toMatchObject({ checked: false, label: '' })

    // Indented, moved, and unpointed on the open page.
    await indentChecklistItem(row('e2'), 1, 'list')
    expect(readBlock(document, 'e2')?.indent).toBe(1)
    handleChecklistReorderKeydown(
      new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true }),
      row('e2').key,
      'list',
    )
    await vi.waitFor(() => expect(ids()).toEqual(['e1', 'e3', 'e2']))
    openEditChecklistEntryEditor(row('e2'))
    expect(checklistEntryEditorState.checklistEntryEditor?.entryBlock).toBe('e2')
    unpointChecklistEntryEditor()
    expect(readBlock(document, 'e2')?.page ?? null).toBeNull()

    // And removed.
    await removeChecklistItem(row('e2'), 'list')
    expect(ids()).toEqual(['e1', 'e3'])

    checklistEntryEditorState.checklistEntryEditor = null
    authState.session = null
    accessState.accessRelations = []
    documentsState.documents = []
  })
})
